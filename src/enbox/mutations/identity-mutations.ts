/**
 * Identity CRUD mutation functions.
 *
 * These are pure async functions called by TanStack Query mutation hooks.
 * They interact with the Enbox SDK agent to create, update, delete, and
 * import/export identities.
 *
 * SYNC POLICY: We do NOT manually manage sync (stopSync/startSync).
 * The SDK manages sync automatically. We only:
 * - Set sync options for new identity DIDs
 * - Register DIDs as DWN tenants
 * - Install modules locally before writing records
 */

import type { Enbox } from '@enbox/browser';
import type { ServerInfo } from '@enbox/dwn-clients';

import { Effect } from 'effect';
import {
  ProfileModule,
  ConnectModule,
} from '@enbox/modules';

import type { EnboxAgent } from '../types';
import { installModulesEffect } from '../modules';
import { ensureIdentitySyncOptionsEffect } from '../identity-sync';
import { ensureRegistrationEffect, type RegistrationExecutionOptions } from '../registration';
import { getVaultSummary } from '../blind-token-vault';
import { fetchEndpointBlindTokenInfo, type MintConfigDocument, type ServerBlindTokenDescriptor } from '@/lib/blind-tokens';
import {
  BLIND_TOKEN_WITH_TOS_UNSUPPORTED_REASON,
  createTimeoutSignal,
  DEFAULT_GATE_TIMEOUT_MS,
  type EndpointTariffCost,
  evaluateCreditNeeds,
  parseDwnRegistrationCapabilities,
  resolveEndpointTariff,
  selectPreferredRegistrationMethod,
  validateBlindTokenDescriptor,
} from '@/lib/dwn-gate';
import { normalizeDwnEndpoints, WALLET_URL } from '@/lib/dwn-endpoints';
import { withPromiseTimeout } from '@/lib/promise-timeout';
import {
  DuplicateIdentityError,
  IdentityNotFoundError,
  IdentityPublishError,
  sdkError,
} from '../effect/errors';
import { withEnboxEffect } from '../effect/enbox-effect';
import { CurrentAgent, enboxLiveLayer } from '../effect/services';
import { runEnboxPromise } from '../effect/runtime';
import { normalizeProfileImageBlob } from '@/lib/profile-images';
import {
  validatePortableOwnerIdentity,
} from '@/features/connect/portable-owner-identity';
import { publishWalletEvent } from '../effect/wallet-events';

function assertDhtDidPublishedEffect(
  identity: any,
): Effect.Effect<void, IdentityPublishError> {
  const did = identity?.did?.uri;
  if (typeof did !== 'string' || !did.startsWith('did:dht:')) {
    return Effect.void;
  }

  if (identity?.did?.metadata?.published === false) {
    return Effect.fail(
      new IdentityPublishError({
        did,
        message: `Failed to publish DID ${did} to the DHT gateway`,
      }),
    );
  }

  return Effect.void;
}

function deleteLocalIdentityEffect(did: string) {
  return Effect.gen(function* () {
    const agent = yield* CurrentAgent;

    yield* Effect.tryPromise({
      try: () => agent.sync.removeIdentity(did),
      catch: sdkError('sync.removeIdentity'),
    }).pipe(Effect.catchAll(() => Effect.void));

    yield* Effect.tryPromise({
      try: () => agent.identity.delete({ didUri: did }),
      catch: sdkError('identity.delete'),
    });

    yield* Effect.tryPromise({
      try: () => agent.did.delete({ didUri: did, tenant: agent.agentDid.uri }),
      catch: sdkError('did.delete'),
    });
  });
}

function rollbackLocalIdentityEffect(did: string, cause: unknown) {
  return deleteLocalIdentityEffect(did).pipe(
    Effect.catchAll((rollbackCause) => Effect.fail(new AggregateError(
      [cause, rollbackCause],
      `Identity setup failed and local rollback was incomplete for ${did}.`,
    ))),
    Effect.flatMap(() => Effect.fail(cause)),
  );
}

function pushIdentityChangesBestEffortEffect(did: string, timeoutMs = 4_000) {
  return Effect.gen(function* () {
    const agent = yield* CurrentAgent;
    yield* Effect.tryPromise({
      try: () => withPromiseTimeout(
        () => agent.sync.sync('push', { did }),
        timeoutMs,
        () => new Error('Identity sync push timed out'),
      ),
      catch: (err) => err,
    }).pipe(Effect.catchAll(() => Effect.void));
  });
}

function createProfileApi(enbox: Enbox) {
  return enbox.using(ProfileModule);
}

type ProfileApi = ReturnType<typeof createProfileApi>;

function createWalletRecordBestEffortEffect(did: string, warningPrefix: string) {
  return withEnboxEffect(did, (enbox) => Effect.gen(function* () {
    const connect = enbox.using(ConnectModule);
    const { records: existingWallets } = yield* Effect.tryPromise({
      try: () => connect.records.query('wallet'),
      catch: sdkError('connect.wallet.query'),
    });

    if (existingWallets.length === 0) {
      yield* Effect.tryPromise({
        try: () =>
          connect.records.create('wallet', {
            data: { webWallets: [WALLET_URL] },
          }),
        catch: sdkError('connect.wallet.create'),
      });
    }
  })).pipe(
    Effect.catchAll((err) =>
      Effect.sync(() => {
        console.warn(warningPrefix, err);
      })
    ),
  );
}

function getIdentityEffect(did: string) {
  return Effect.gen(function* () {
    const agent = yield* CurrentAgent;
    return yield* Effect.tryPromise({
      try: async (): Promise<any> => agent.identity.get({ didUri: did }),
      catch: sdkError('identity.get'),
    });
  });
}

function getRequiredIdentityEffect(did: string) {
  return Effect.gen(function* () {
    const identity = yield* getIdentityEffect(did);
    if (!identity) {
      return yield* Effect.fail(
        new IdentityNotFoundError({
          did,
          message: 'Identity not found',
        }),
      );
    }
    return identity;
  });
}

async function readProfileImage(
  api: ProfileApi,
  contextId: string,
  kind: 'avatar' | 'hero',
) {
  const { records } = await api.records.query(`profile/${kind}`, {
    within: contextId,
  });
  return records[0];
}

function normalizeProfileImageEffect(image: Blob, label: string) {
  return Effect.try({
    try: () => normalizeProfileImageBlob(image, label),
    catch: (err) => err instanceof Error ? err : new Error(String(err)),
  });
}

function setProfileImageEffect(
  api: ProfileApi,
  contextId: string,
  kind: 'avatar' | 'hero',
  image: Blob,
  label: string,
) {
  return Effect.gen(function* () {
    const normalized = yield* normalizeProfileImageEffect(image, label);

    yield* Effect.tryPromise({
      try: () => api.records.set(`profile/${kind}`, {
        data   : normalized,
        within : contextId,
      }),
      catch: sdkError(`profile.${kind}.set`),
    });
  });
}

// ── Create identity ────────────────────────────────────────────────

export interface CreateIdentityParams {
  persona: string;
  displayName: string;
  tagline?: string;
  bio?: string;
  avatar?: Blob;
  hero?: Blob;
  dwnEndpoints: string[];
  storageBlocksPerEndpoint?: number;
  serverInfoByEndpoint?: Record<string, ServerInfo>;
  acceptedTermsHashesByEndpoint?: Record<string, string>;
  signal?: AbortSignal;
  onStatus?: (message: string) => void;
}

/** Validate gates (supported method, ToS hash, valid blindToken, credits) before identity.create. */
function preflightIdentityCreationGatesEffect(
  dwnEndpoints: readonly string[],
  params: Pick<CreateIdentityParams, 'serverInfoByEndpoint' | 'acceptedTermsHashesByEndpoint'>,
) {
  return Effect.gen(function* () {
    const agent = yield* CurrentAgent;
    const canFetch = typeof agent.rpc?.getServerInfo === 'function';
    if (!params.serverInfoByEndpoint && !canFetch) return params.serverInfoByEndpoint;

    const resolved: Record<string, ServerInfo> = { ...(params.serverInfoByEndpoint ?? {}) };
    const blindEndpoints: string[] = [];
    const blindDescriptors: Record<string, ServerBlindTokenDescriptor> = {};

    for (const ep of dwnEndpoints) {
      let info = resolved[ep];
      if (!info && canFetch) {
        info = yield* Effect.tryPromise({
          try: () => withPromiseTimeout(() => agent.rpc.getServerInfo(ep), DEFAULT_GATE_TIMEOUT_MS, () => new Error(`Timed out fetching /info from ${ep}.`)),
          catch: sdkError('identity.preflightServerInfo'),
        });
        resolved[ep] = info;
      }
      if (!info) continue;

      const caps = yield* Effect.try({ try: () => parseDwnRegistrationCapabilities(info), catch: sdkError('identity.preflightCapabilities') });
      if (!caps.isSupported) return yield* Effect.fail(new Error(caps.unsupportedReason ?? `Endpoint ${ep} is unsupported.`));
      const method = selectPreferredRegistrationMethod(caps);
      if (method === 'blind-token' && caps.requiresTermsOfService) return yield* Effect.fail(new Error(BLIND_TOKEN_WITH_TOS_UNSUPPORTED_REASON));
      if (caps.requiresTermsOfService && !params.acceptedTermsHashesByEndpoint?.[ep]) {
        return yield* Effect.fail(new Error(`Terms of service acceptance is required before registering with ${ep}.`));
      }
      if (method === 'blind-token') {
        let rawBlind: unknown = caps.blindToken;
        if (rawBlind === undefined) {
          const direct = yield* Effect.tryPromise({
            try: async () => {
              const timeout = createTimeoutSignal(DEFAULT_GATE_TIMEOUT_MS);
              try {
                return await fetchEndpointBlindTokenInfo(ep, {
                  forceRefresh: true,
                  fetchFn: (i, init) => fetch(i, { ...init, signal: init?.signal ?? timeout.signal }),
                });
              } finally {
                timeout.cleanup();
              }
            },
            catch: sdkError('identity.preflightBlindTokenInfo'),
          });
          rawBlind = direct.blindToken;
        }
        const validated = validateBlindTokenDescriptor(rawBlind, ep);
        if (!validated.ok) return yield* Effect.fail(new Error(validated.reason));
        resolved[ep] = { ...info, blindToken: validated.descriptor } as ServerInfo;
        blindEndpoints.push(ep);
        blindDescriptors[ep] = validated.descriptor;
      }
    }

    if (blindEndpoints.length > 0) {
      const summary = yield* Effect.tryPromise({ try: () => getVaultSummary(agent), catch: sdkError('identity.preflightVault') });
      const mintConfigs = new Map<string, { config: MintConfigDocument | null; error?: string }>();
      const blindTariffs: Record<string, EndpointTariffCost> = {};
      const unavailableTariffEndpoints: string[] = [];
      for (const ep of blindEndpoints) {
        const res = yield* Effect.tryPromise({
          try: () => resolveEndpointTariff(blindDescriptors[ep]!, { preferredMintUrl: summary?.mintUrl, mintConfigs }),
          catch: sdkError('identity.preflightTariff'),
        });
        if (res.status === 'unsupported') return yield* Effect.fail(new Error(res.reason));
        if (res.status === 'ok') blindTariffs[ep] = res.tariff;
        else unavailableTariffEndpoints.push(ep);
      }
      const needs = evaluateCreditNeeds(blindEndpoints, blindDescriptors, summary, {
        tariffs: blindTariffs,
        unavailableTariffEndpoints,
      });
      if (needs.incompatibleMintMessage) return yield* Effect.fail(new Error(needs.incompatibleMintMessage));
      if (needs.priceUnavailableMessage) return yield* Effect.fail(new Error(needs.priceUnavailableMessage));
      if (needs.shortfall > 0) {
        return yield* Effect.fail(new Error(
          `Insufficient credits: need ${needs.totalNeeded}, have ${needs.coveredCredits} to register with ${blindEndpoints.join(', ')}. Claim a storage invite or add credits first.`,
        ));
      }
    }
    return Object.keys(resolved).length > 0 ? resolved : undefined;
  });
}

/** A published identity whose recoverable local/remote setup still needs retrying. */
export class PublishedIdentitySetupError extends Error {
  public readonly publishedIdentity: any;

  public constructor(identity: any, cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    super(`Identity ${identity.did.uri} was published, but setup is incomplete: ${detail}`, {
      cause,
    });
    this.name = 'PublishedIdentitySetupError';
    this.publishedIdentity = identity;
  }
}

export async function createIdentity(
  agent: EnboxAgent,
  params: CreateIdentityParams,
) {
  return runEnboxPromise(
    createIdentityEffect(params).pipe(
      Effect.provide(enboxLiveLayer(agent)),
    ),
  );
}

export function createIdentityEffect(params: CreateIdentityParams) {
  return Effect.gen(function* () {
    const agent = yield* CurrentAgent;
    const dwnEndpoints = yield* Effect.try({
      try   : () => normalizeDwnEndpoints(params.dwnEndpoints),
      catch : sdkError('identity.validateDwnEndpoints'),
    });
    const resolvedServerInfo = yield* preflightIdentityCreationGatesEffect(dwnEndpoints, params);
    if (params.signal?.aborted) {
      return yield* Effect.fail(new DOMException('Registration cancelled.', 'AbortError'));
    }
    // 1. Create the DID + identity
    const identity = yield* Effect.tryPromise({
      try: () =>
        agent.identity.create({
          store: true,
          didMethod: 'dht',
          didOptions: {
            services: [
              {
                id: 'dwn',
                type: 'DecentralizedWebNode',
                serviceEndpoint: dwnEndpoints,
                enc: '#enc',
                sig: '#sig',
              },
            ],
            verificationMethods: [
              {
                algorithm: 'Ed25519',
                id: 'sig',
                purposes: ['assertionMethod', 'authentication'],
              },
              {
                algorithm: 'X25519',
                id: 'enc',
                purposes: ['keyAgreement'],
              },
            ],
          },
          metadata: { name: params.persona },
        }),
      catch: sdkError('identity.create'),
    });

    const did: string = identity.did.uri;
    yield* assertDhtDidPublishedEffect(identity).pipe(
      // A definitively unpublished DID is still rollback-safe. Once
      // publication succeeds, later setup failures must retain its only local
      // controller keys so the user can repair/retry the identity.
      Effect.catchAll((cause) => rollbackLocalIdentityEffect(did, cause)),
    );

    return yield* Effect.gen(function* () {
      // 2. Register identity as DWN tenant on remote endpoints.
      //    Must happen before sync registration — with live sync active,
      //    sync option setup hot-adds a subscription that requires the DID
      //    to be a recognised tenant on the remote DWN.
      const regOptions: RegistrationExecutionOptions = {
        ...(params.storageBlocksPerEndpoint ? { storageBlocksPerEndpoint: params.storageBlocksPerEndpoint } : {}),
        ...(resolvedServerInfo ? { serverInfoByEndpoint: resolvedServerInfo } : {}),
        ...(params.acceptedTermsHashesByEndpoint
          ? { acceptedTermsHashesByEndpoint: params.acceptedTermsHashesByEndpoint }
          : {}),
        ...(params.signal ? { signal: params.signal } : {}),
        ...(params.onStatus ? { onStatus: params.onStatus } : {}),
      };
      yield* Object.keys(regOptions).length > 0
        ? ensureRegistrationEffect(dwnEndpoints, [did], regOptions)
        : ensureRegistrationEffect(dwnEndpoints, [did]);
      params.onStatus?.('Setting up your profile...');

      // 3. Install modules locally before writing records. Remote propagation
      //    is handled by sync through replicated admission dependencies.
      yield* installModulesEffect(did);

      // 4. Register identity DID for sync after module bootstrap is complete.
      yield* ensureIdentitySyncOptionsEffect(did).pipe(
        Effect.catchAll(() => Effect.void),
      );

      // 5. Set profile social data
      return yield* withEnboxEffect(did, (enbox) => Effect.gen(function* () {
        const api = createProfileApi(enbox);
        const socialData = {
          displayName: params.displayName,
          ...(params.tagline && { tagline: params.tagline }),
          ...(params.bio && { bio: params.bio }),
        };

        const profileRecord = yield* Effect.tryPromise({
          try: () => api.records.set('profile', {
            data      : socialData,
            published : true,
          }),
          catch: sdkError('profile.set'),
        });
        const profileContextId = profileRecord.contextId;

        // 6. Set avatar if provided
        if (params.avatar) {
          yield* setProfileImageEffect(api, profileContextId, 'avatar', params.avatar, 'Avatar image');
        }

        // 7. Set hero if provided
        if (params.hero) {
          yield* setProfileImageEffect(api, profileContextId, 'hero', params.hero, 'Banner image');
        }

        // 8. Create wallet record
        yield* createWalletRecordBestEffortEffect(did, 'Failed to create wallet record:');

        // Push initial profile/avatar/hero immediately so connected apps (and
        // popups that close right after approval) see the new profile in real time.
        yield* pushIdentityChangesBestEffortEffect(did);

        yield* publishWalletEvent({ _tag: 'identity.created', did });
        yield* publishWalletEvent({
          _tag     : 'identity.profile.updated',
          did,
          avatar   : params.avatar !== undefined,
          hero     : params.hero !== undefined,
          metadata : true,
          timestamp: Date.now(),
        });

        return identity;
      }));
    }).pipe(
      Effect.mapError((cause) => new PublishedIdentitySetupError(identity, cause)),
    );
  });
}

// ── Update profile ─────────────────────────────────────────────────

export interface UpdateIdentityProfileParams {
  did: string;
  persona?: string;
  displayName: string;
  tagline?: string;
  bio?: string;
  avatar?: Blob | null;
  hero?: Blob | null;
}

export async function updateIdentityProfile(
  agent: EnboxAgent,
  params: UpdateIdentityProfileParams,
) {
  return runEnboxPromise(
    updateIdentityProfileEffect(params).pipe(
      Effect.provide(enboxLiveLayer(agent)),
    ),
  );
}

export function updateIdentityProfileEffect(params: UpdateIdentityProfileParams) {
  return Effect.gen(function* () {
    const agent = yield* CurrentAgent;

    const persona = params.persona?.trim();
    if (persona) {
      const liveIdentity = typeof agent.identity.get === 'function'
        ? yield* Effect.tryPromise({
          try: () => agent.identity.get({ didUri: params.did }),
          catch: sdkError('identity.get'),
        }).pipe(Effect.catchAll(() => Effect.succeed(undefined)))
        : undefined;
      if (liveIdentity?.metadata?.name !== persona) {
        yield* Effect.tryPromise({
          try: () =>
            agent.identity.setMetadataName({
              didUri: params.did,
              name: persona,
            }),
          catch: sdkError('identity.setMetadataName'),
        });
      }
    }

    return yield* withEnboxEffect(params.did, (enbox) => Effect.gen(function* () {
      const api = createProfileApi(enbox);
      const socialData = {
        displayName: params.displayName,
        ...(params.tagline !== undefined && { tagline: params.tagline }),
        ...(params.bio !== undefined && { bio: params.bio }),
      };

      const profileRecord = yield* Effect.tryPromise({
        try: () => api.records.set('profile', {
          data      : socialData,
          published : true,
        }),
        catch: sdkError('profile.set'),
      });

      const contextId = profileRecord.contextId;

      if (params.avatar !== undefined) {
        if (params.avatar) {
          yield* setProfileImageEffect(api, contextId, 'avatar', params.avatar, 'Avatar image');
        } else {
          const existing = yield* Effect.tryPromise({
            try: () => readProfileImage(api, contextId, 'avatar'),
            catch: sdkError('profile.avatar.get'),
          });
          if (existing) {
            yield* Effect.tryPromise({
              try: () => existing.delete(),
              catch: sdkError('profile.avatar.delete'),
            });
          }
        }
      }

      if (params.hero !== undefined) {
        if (params.hero) {
          yield* setProfileImageEffect(api, contextId, 'hero', params.hero, 'Banner image');
        } else {
          const existing = yield* Effect.tryPromise({
            try: () => readProfileImage(api, contextId, 'hero'),
            catch: sdkError('profile.hero.get'),
          });
          if (existing) {
            yield* Effect.tryPromise({
              try: () => existing.delete(),
              catch: sdkError('profile.hero.delete'),
            });
          }
        }
      }

      void agent.sync.sync('push', { did: params.did }).catch(() => {});

      yield* publishWalletEvent({
        _tag     : 'identity.profile.updated',
        did      : params.did,
        avatar   : params.avatar !== undefined,
        hero     : params.hero !== undefined,
        metadata : true,
        timestamp: Date.now(),
      });
    }));
  });
}

// ── Delete identity ────────────────────────────────────────────────

export async function deleteIdentity(agent: EnboxAgent, did: string) {
  return runEnboxPromise(
    deleteIdentityEffect(did).pipe(
      Effect.provide(enboxLiveLayer(agent)),
    ),
  );
}

export function deleteIdentityEffect(did: string) {
  return Effect.gen(function* () {
    const agent = yield* CurrentAgent;
    yield* getRequiredIdentityEffect(did);

    yield* Effect.tryPromise({
      try: () => agent.sync.removeIdentity(did),
      catch: sdkError('sync.removeIdentity'),
    }).pipe(Effect.catchAll(() => Effect.void));

    yield* Effect.tryPromise({
      try: () => agent.identity.delete({ didUri: did }),
      catch: sdkError('identity.delete'),
    });

    yield* Effect.tryPromise({
      try: () => agent.did.delete({ didUri: did, tenant: agent.agentDid.uri }),
      catch: sdkError('did.delete'),
    });

    yield* publishWalletEvent({ _tag: 'identity.deleted', did });
  });
}

// ── Export identity ────────────────────────────────────────────────

export async function exportIdentity(agent: EnboxAgent, did: string) {
  return runEnboxPromise(
    exportIdentityEffect(did).pipe(
      Effect.provide(enboxLiveLayer(agent)),
    ),
  );
}

export function exportIdentityEffect(did: string) {
  return Effect.gen(function* () {
    const identity = yield* getRequiredIdentityEffect(did);
    return yield* Effect.tryPromise({
      try: async () => identity.export(),
      catch: sdkError('identity.export'),
    });
  });
}

// ── Import identity ────────────────────────────────────────────────

export async function importIdentity(
  agent: EnboxAgent,
  portableIdentity: any,
) {
  return runEnboxPromise(
    importIdentityEffect(portableIdentity).pipe(
      Effect.provide(enboxLiveLayer(agent)),
    ),
  );
}

export function importIdentityEffect(
  portableIdentity: any,
) {
  return Effect.tryPromise({
    try: async () => validatePortableOwnerIdentity(portableIdentity),
    catch: sdkError('identity.validatePortableOwner'),
  }).pipe(
    Effect.flatMap((validatedIdentity) => Effect.gen(function* () {
      const agent = yield* CurrentAgent;
      if (yield* getIdentityEffect(validatedIdentity.did)) {
        return yield* Effect.fail(
          new DuplicateIdentityError({
            did: validatedIdentity.did,
            message: 'Identity already exists',
          }),
        );
      }

      const identity = yield* Effect.tryPromise({
        try: async (): Promise<any> => agent.identity.import({
          portableIdentity: validatedIdentity.portableIdentity,
        }),
        catch: sdkError('identity.import'),
      });
      const did = identity.did.uri;
      if (did !== validatedIdentity.did) {
        const mismatch = sdkError('identity.importDidMismatch')(
          new Error('Imported identity does not match the validated owner DID.'),
        );
        return yield* rollbackLocalIdentityEffect(did, mismatch);
      }

      // Import preserves the DID's existing remote tenant ownership. Re-registering
      // here could silently rebind a provider-auth account, so only prepare local state.
      yield* installModulesEffect(did).pipe(
        Effect.catchAll((cause) => rollbackLocalIdentityEffect(did, cause)),
      );

      // Register for sync
      yield* ensureIdentitySyncOptionsEffect(did).pipe(
        Effect.catchAll(() => Effect.void),
      );

      // Create wallet record
      yield* createWalletRecordBestEffortEffect(
        did,
        'Failed to create wallet record on import:',
      );

      yield* publishWalletEvent({ _tag: 'identity.imported', did });

      return identity;
    })),
  );
}

// ── Update DWN endpoints ───────────────────────────────────────────

export interface UpdateDwnEndpointsParams {
  did: string;
  endpoints: string[];
  serverInfoByEndpoint?: Record<string, ServerInfo>;
  acceptedTermsHashesByEndpoint?: Record<string, string>;
  signal?: AbortSignal;
  onStatus?: (message: string) => void;
}

export async function updateDwnEndpoints(
  agent: EnboxAgent,
  params: UpdateDwnEndpointsParams,
) {
  return runEnboxPromise(
    updateDwnEndpointsEffect(params).pipe(
      Effect.provide(enboxLiveLayer(agent)),
    ),
  );
}

export function updateDwnEndpointsEffect(params: UpdateDwnEndpointsParams) {
  return Effect.gen(function* () {
    const agent = yield* CurrentAgent;
    const endpoints = yield* Effect.try({
      try   : () => normalizeDwnEndpoints(params.endpoints),
      catch : sdkError('identity.validateDwnEndpoints'),
    });
    const regOptions: RegistrationExecutionOptions = {
      ...(params.serverInfoByEndpoint ? { serverInfoByEndpoint: params.serverInfoByEndpoint } : {}),
      ...(params.acceptedTermsHashesByEndpoint
        ? { acceptedTermsHashesByEndpoint: params.acceptedTermsHashesByEndpoint }
        : {}),
      ...(params.signal ? { signal: params.signal } : {}),
      ...(params.onStatus ? { onStatus: params.onStatus } : {}),
    };
    // Registration is idempotent and must complete before the DID document is
    // published. Do not subtract endpoints using an ordinary resolver-cache
    // read: a stale cached document could make a newly authoritative endpoint
    // look existing and leave the identity unregistered after publication.
    if (Object.keys(regOptions).length > 0) {
      yield* ensureRegistrationEffect(endpoints, [params.did], regOptions);
    } else {
      yield* ensureRegistrationEffect(endpoints, [params.did]);
    }
    yield* Effect.tryPromise({
      try: () =>
        agent.identity.setDwnEndpoints({
          didUri: params.did,
          endpoints,
        }),
      catch: sdkError('identity.setDwnEndpoints'),
    });
  });
}
