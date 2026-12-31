/**
 * DWN tenant registration logic.
 *
 * Registration is a topology lifecycle operation: it runs when a DID is first
 * created, when a new endpoint is added, or when sync confirms that a remote
 * lost the tenant registration. Session restore and identity import preserve
 * existing remote ownership and must not register implicitly.
 *
 * Supports the provider-auth-v0 flow (authorize → token exchange) and
 * falls back to proof-of-work registration.
 */

import { Effect } from 'effect';
import { DwnRegistrar } from '@enbox/dwn-clients';
import type { ServerInfo } from '@enbox/dwn-clients';

import type { EnboxAgent, RegistrationTokenData } from './types';
import {
  CurrentAgent,
  RegistrationTokenStore,
  enboxLiveLayer,
} from './effect/services';
import {
  DwnRegistrationError,
  registrationError,
} from './effect/errors';
import {
  countAvailableCreditsForEndpoint,
  redeemStorageBlockForDid,
} from './blind-token-vault';
import {
  BlindTokenHttpError,
  type DwnQuotaResponse,
  fetchEndpointBlindTokenInfo,
  fetchEndpointQuota,
  type ServerBlindTokenDescriptor,
} from '@/lib/blind-tokens';
import {
  BLIND_TOKEN_WITH_TOS_UNSUPPORTED_REASON,
  createTimeoutSignal,
  DEFAULT_GATE_TIMEOUT_MS,
  parseDwnRegistrationCapabilities,
  selectPreferredRegistrationMethod,
  validateBlindTokenDescriptor,
} from '@/lib/dwn-gate';
import { normalizeDwnEndpoint } from '@/lib/dwn-endpoints';
import { fetchWithEffectSignal, withNetworkPolicy } from './effect/network-policy';
import { runEnboxPromise } from './effect/runtime';
import { runRegistrationSingleFlight } from './effect/keyed-single-flight';

export interface RegistrationExecutionOptions {
  storageBlocksPerEndpoint?: number;
  serverInfoByEndpoint?: Record<string, ServerInfo>;
  acceptedTermsHashesByEndpoint?: Record<string, string>;
  preferBlindToken?: boolean;
  quotaTimeoutMs?: number;
}

export type BlindTokenTenantQuotaStatus =
  | { state: 'unregistered' }
  | { state: 'registered'; quota: DwnQuotaResponse; lowStorage: boolean }
  | { state: 'suspended'; quota: DwnQuotaResponse }
  | { state: 'unknown'; error: unknown };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseValidatedQuotaResponse(raw: unknown, expectedDid: string): DwnQuotaResponse | null {
  if (!isPlainObject(raw) || raw.did !== expectedDid || typeof raw.registered !== 'boolean' || typeof raw.suspended !== 'boolean') {
    return null;
  }
  if (raw.registered) {
    if (typeof raw.quotaEnforced !== 'boolean' || !isPlainObject(raw.storage) || !Array.isArray(raw.leases)) return null;
    const { usedBytes, limitBytes, remainingBytes } = raw.storage;
    if (
      typeof usedBytes !== 'number' || !Number.isFinite(usedBytes)
      || typeof limitBytes !== 'number' || !Number.isFinite(limitBytes)
      || (remainingBytes !== null && (typeof remainingBytes !== 'number' || !Number.isFinite(remainingBytes)))
    ) return null;
  }
  return raw as unknown as DwnQuotaResponse;
}

export function isDocumentedUnregisteredError(error: unknown): boolean {
  if (!(error instanceof BlindTokenHttpError)) return false;
  return (error.status === 401 && /not a registered tenant/i.test(error.detail))
    || (error.status === 404 && (error.code === 'TenantNotRegistered' || /not a registered tenant/i.test(error.detail)));
}

export async function checkBlindTokenTenantStatus(params: {
  agent: EnboxAgent;
  endpoint: string;
  did: string;
  descriptor: ServerBlindTokenDescriptor;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}): Promise<BlindTokenTenantQuotaStatus> {
  const baseFetch = params.fetchFn ?? fetch;
  const timeout = createTimeoutSignal(params.timeoutMs ?? DEFAULT_GATE_TIMEOUT_MS);
  const timedFetch: typeof fetch = (input, init) => baseFetch(input, { ...init, signal: init?.signal ?? timeout.signal });
  try {
    const raw = await fetchEndpointQuota({
      endpoint: params.endpoint, didUri: params.did, quotaUrl: params.descriptor.quotaUrl,
      agent: params.agent, fetchFn: timedFetch,
    });
    const quota = parseValidatedQuotaResponse(raw, params.did);
    if (!quota) return { state: 'unknown', error: new Error(`Malformed quota response from ${params.endpoint}.`) };
    if (quota.suspended) return { state: 'suspended', quota };
    if (!quota.registered) return { state: 'unregistered' };
    const lowStorage = quota.quotaEnforced && quota.storage.remainingBytes !== null && quota.storage.remainingBytes <= 0;
    return { state: 'registered', quota, lowStorage };
  } catch (error) {
    return isDocumentedUnregisteredError(error) ? { state: 'unregistered' } : { state: 'unknown', error };
  } finally {
    timeout.cleanup();
  }
}

async function resolveValidatedBlindTokenDescriptor(
  dwnEndpoint: string,
  inlineBlindToken: unknown,
  timeoutMs: number,
): Promise<ServerBlindTokenDescriptor> {
  if (inlineBlindToken !== undefined) {
    const validated = validateBlindTokenDescriptor(inlineBlindToken, dwnEndpoint);
    if (!validated.ok) throw new Error(validated.reason);
    return validated.descriptor;
  }
  const timeout = createTimeoutSignal(timeoutMs);
  try {
    const info = await fetchEndpointBlindTokenInfo(dwnEndpoint, {
      forceRefresh: true,
      fetchFn: (input, init) => fetch(input, { ...init, signal: init?.signal ?? timeout.signal }),
    });
    const validated = validateBlindTokenDescriptor(info.blindToken, dwnEndpoint);
    if (!validated.ok) throw new Error(validated.reason);
    return validated.descriptor;
  } finally {
    timeout.cleanup();
  }
}

async function executeBlindTokenRegistration(
  agent: EnboxAgent,
  dwnEndpoint: string,
  did: string,
  inlineBlindToken: unknown,
  options?: RegistrationExecutionOptions,
): Promise<void> {
  const timeoutMs = options?.quotaTimeoutMs ?? DEFAULT_GATE_TIMEOUT_MS;
  const requestedBlocks = Math.max(1, Math.min(32, options?.storageBlocksPerEndpoint ?? 1));
  await runRegistrationSingleFlight(agent, did, dwnEndpoint, async () => {
    const descriptor = await resolveValidatedBlindTokenDescriptor(dwnEndpoint, inlineBlindToken, timeoutMs);
    const status = await checkBlindTokenTenantStatus({ agent, endpoint: dwnEndpoint, did, descriptor, timeoutMs });
    if (status.state === 'registered') return;
    if (status.state === 'suspended') throw new Error(`Account is suspended on ${dwnEndpoint}. No storage credit was spent.`);
    if (status.state === 'unknown') {
      throw new Error(`Could not verify existing registration status on ${dwnEndpoint}. No storage credit was spent; retry once reachable.`);
    }
    const availableCredits = await countAvailableCreditsForEndpoint(agent, descriptor);
    if (availableCredits <= 0) {
      throw new Error(`Storage credits are required to register with ${dwnEndpoint}. Open Settings -> Credits & Storage to claim an invite code.`);
    }
    await redeemStorageBlockForDid(agent, {
      did, endpoint: dwnEndpoint, descriptor, count: Math.max(1, Math.min(requestedBlocks, availableCredits)),
    });
  }, JSON.stringify(['blind-token', requestedBlocks]));
}

function isTokenExpired(token: RegistrationTokenData): boolean {
  if (!token.expiresAt) return false;
  return Date.now() >= token.expiresAt - 60_000;
}

function registrationTimeout(operation: string, endpoint?: string, did?: string) {
  return registrationError(operation, endpoint, did)(new Error(`${operation} timed out`));
}

// ── Provider-auth flow ─────────────────────────────────────────────

function obtainProviderAuthTokenEffect(
  dwnEndpoint: string,
  providerAuth: NonNullable<ServerInfo['providerAuth']>,
) {
  return Effect.gen(function* () {
    const state = yield* Effect.sync(() => crypto.randomUUID());
    const separator = providerAuth.authorizeUrl.includes('?') ? '&' : '?';
    const authorizeUrl =
      `${providerAuth.authorizeUrl}${separator}` +
      `redirect_uri=${encodeURIComponent(dwnEndpoint)}` +
      `&state=${encodeURIComponent(state)}`;

    const authResponse = yield* withNetworkPolicy(
      'providerAuth.authorize',
      Effect.tryPromise({
        try: async (signal) => {
          const res = await fetchWithEffectSignal(signal, authorizeUrl);
          if (!res.ok) {
            throw new Error(`Provider auth authorize failed (${res.status}): ${await res.text()}`);
          }
          return res.json() as Promise<{ code: string; state: string }>;
        },
        catch: registrationError('providerAuth.authorize', dwnEndpoint),
      }),
      () => registrationTimeout('providerAuth.authorize', dwnEndpoint),
    );

    if (authResponse.state !== state) {
      return yield* Effect.fail(
        new DwnRegistrationError({
          operation: 'providerAuth.authorize',
          endpoint: dwnEndpoint,
          cause: authResponse,
          message: 'Provider auth state mismatch - possible CSRF',
        }),
      );
    }

    const tokenResponse = yield* withNetworkPolicy(
      'providerAuth.exchangeCode',
      Effect.tryPromise({
        try: () =>
          DwnRegistrar.exchangeAuthCode(
            providerAuth.tokenUrl,
            authResponse.code,
            dwnEndpoint,
          ),
        catch: registrationError('providerAuth.exchangeCode', dwnEndpoint),
      }),
      () => registrationTimeout('providerAuth.exchangeCode', dwnEndpoint),
    );

    return {
      registrationToken: tokenResponse.registrationToken,
      refreshToken: tokenResponse.refreshToken,
      expiresAt: tokenResponse.expiresIn != null
        ? Date.now() + tokenResponse.expiresIn * 1000
        : undefined,
      refreshUrl: providerAuth.refreshUrl,
    } satisfies RegistrationTokenData;
  });
}

function ensureValidTokenEffect(
  dwnEndpoint: string,
  providerAuth: NonNullable<ServerInfo['providerAuth']>,
  tokens: Record<string, RegistrationTokenData>,
) {
  return Effect.gen(function* () {
    let tokenData = tokens[dwnEndpoint];

    if (tokenData) {
      if (isTokenExpired(tokenData) && tokenData.refreshUrl && tokenData.refreshToken) {
        const refreshed = yield* withNetworkPolicy(
          'providerAuth.refreshToken',
          Effect.tryPromise({
            try: () =>
              DwnRegistrar.refreshRegistrationToken(
                tokenData.refreshUrl!,
                tokenData.refreshToken!,
              ),
            catch: registrationError('providerAuth.refreshToken', dwnEndpoint),
          }),
          () => registrationTimeout('providerAuth.refreshToken', dwnEndpoint),
        );
        tokenData = {
          ...tokenData,
          registrationToken: refreshed.registrationToken,
          refreshToken: refreshed.refreshToken ?? tokenData.refreshToken,
          expiresAt: refreshed.expiresIn
            ? Date.now() + refreshed.expiresIn * 1000
            : tokenData.expiresAt,
        };
      } else if (isTokenExpired(tokenData)) {
        tokenData = yield* obtainProviderAuthTokenEffect(dwnEndpoint, providerAuth);
      }
    } else {
      tokenData = yield* obtainProviderAuthTokenEffect(dwnEndpoint, providerAuth);
    }

    return {
      ...tokens,
      [dwnEndpoint]: tokenData,
    };
  });
}

// ── Public API ─────────────────────────────────────────────────────

function registerDidWithEndpointEffect(
  dwnEndpoint: string,
  did: string,
  serverInfo: ServerInfo,
  tokens: Record<string, RegistrationTokenData>,
  options?: RegistrationExecutionOptions,
) {
  return Effect.gen(function* () {
    const agent = yield* CurrentAgent;
    let updated = { ...tokens };

    const capabilities = yield* Effect.try({
      try: () => parseDwnRegistrationCapabilities(serverInfo),
      catch: registrationError('tenant.parseCapabilities', dwnEndpoint, did),
    });
    if (capabilities.hasNoAdvertisedRequirements) return updated;
    if (!capabilities.isSupported) {
      return yield* Effect.fail(new DwnRegistrationError({
        operation: 'tenant.register', endpoint: dwnEndpoint, did, cause: undefined,
        message: capabilities.unsupportedReason ?? `Endpoint ${dwnEndpoint} uses an unsupported registration method.`,
      }));
    }

    const method = selectPreferredRegistrationMethod(capabilities, { preferBlindToken: options?.preferBlindToken });
    if (!method) return updated;
    if (method === 'blind-token' && capabilities.requiresTermsOfService) {
      return yield* Effect.fail(new DwnRegistrationError({
        operation: 'tenant.registerWithBlindToken', endpoint: dwnEndpoint, did, cause: undefined,
        message: BLIND_TOKEN_WITH_TOS_UNSUPPORTED_REASON,
      }));
    }

    const acceptedTermsHash =
      options?.acceptedTermsHashesByEndpoint?.[normalizeDwnEndpoint(dwnEndpoint)]
      ?? options?.acceptedTermsHashesByEndpoint?.[dwnEndpoint];
    if (capabilities.requiresTermsOfService && !acceptedTermsHash) {
      return yield* Effect.fail(new DwnRegistrationError({
        operation: 'tenant.register', endpoint: dwnEndpoint, did, cause: undefined,
        message: `Terms of service acceptance is required before registering with ${dwnEndpoint}.`,
      }));
    }

    if (method === 'blind-token') {
      // Paid blind-token redemptions must NEVER blind-retry through withNetworkPolicy.
      yield* Effect.tryPromise({
        try: () => executeBlindTokenRegistration(agent, dwnEndpoint, did, capabilities.blindToken, options),
        catch: registrationError('tenant.registerWithBlindToken', dwnEndpoint, did),
      });
      return updated;
    }

    if (method === 'provider-auth') {
      updated = yield* ensureValidTokenEffect(dwnEndpoint, capabilities.providerAuth!, updated);
      yield* withNetworkPolicy(
        'tenant.registerWithToken',
        Effect.tryPromise({
          try: () => runRegistrationSingleFlight(
            agent, did, dwnEndpoint,
            () => DwnRegistrar.registerTenantWithToken(
              dwnEndpoint, did, updated[dwnEndpoint].registrationToken,
              ...(acceptedTermsHash ? [acceptedTermsHash] : []),
            ),
            JSON.stringify(['provider-auth', acceptedTermsHash ?? null]),
          ),
          catch: registrationError('tenant.registerWithToken', dwnEndpoint, did),
        }),
        () => registrationTimeout('tenant.registerWithToken', dwnEndpoint, did),
      );
      return updated;
    }

    // TODO: drop cast once @enbox/dwn-clients publishes enbox#2015.
    const powOptions = {
      serverInfo,
      requireTermsOfService: capabilities.requiresTermsOfService,
      ...(acceptedTermsHash ? { termsOfServiceHash: acceptedTermsHash } : {}),
    };
    yield* withNetworkPolicy(
      'tenant.register',
      Effect.tryPromise({
        try: () => runRegistrationSingleFlight(
          agent, did, dwnEndpoint,
          () => (DwnRegistrar.registerTenant as (e: string, d: string, o?: typeof powOptions) => Promise<void>)(dwnEndpoint, did, powOptions),
          JSON.stringify(['proof-of-work', acceptedTermsHash ?? null]),
        ),
        catch: registrationError('tenant.register', dwnEndpoint, did),
      }),
      () => registrationTimeout('tenant.register', dwnEndpoint, did),
    );
    return updated;
  });
}

/** Register every specified owner DID at every request-supplied endpoint. */
export async function ensureRegistrationForDids(
  agent: EnboxAgent,
  dwnEndpoints: string[],
  dids: string[],
  options?: RegistrationExecutionOptions,
): Promise<void> {
  await runEnboxPromise(
    ensureRegistrationEffect(dwnEndpoints, dids, options).pipe(
      Effect.provide(enboxLiveLayer(agent)),
    ),
  );
}

export function ensureRegistrationEffect(
  dwnEndpoints: string[],
  dids: string[],
  options?: RegistrationExecutionOptions,
) {
  return Effect.gen(function* () {
    const agent = yield* CurrentAgent;
    const tokenStore = yield* RegistrationTokenStore;

    const didsToRegister = new Set(dids);
    const endpointsToRegister = new Set(dwnEndpoints);
    const failures: unknown[] = [];
    const failedRegistrations: Array<{ did: string; endpoint: string }> = [];
    let successfulRegistrations = 0;

    if (didsToRegister.size > 0 && endpointsToRegister.size === 0) {
      return yield* Effect.fail(
        new DwnRegistrationError({
          operation: 'tenant.register',
          cause: { dids: [...didsToRegister] },
          message: 'Unable to register DIDs without a configured DWN endpoint.',
        }),
      );
    }

    let tokens = yield* tokenStore.get;

    for (const endpoint of endpointsToRegister) {
      const normalized = normalizeDwnEndpoint(endpoint);
      const providedServerInfo =
        options?.serverInfoByEndpoint?.[normalized] ?? options?.serverInfoByEndpoint?.[endpoint];
      const serverInfo = providedServerInfo ?? (yield* withNetworkPolicy(
        'serverInfo.get',
        Effect.tryPromise({
          try: async (): Promise<ServerInfo> => agent.rpc.getServerInfo(endpoint),
          catch: registrationError('serverInfo.get', endpoint),
        }),
        () => registrationTimeout('serverInfo.get', endpoint),
      ).pipe(
        Effect.catchAll((err) =>
          Effect.sync(() => {
            console.warn(`Could not reach DWN endpoint ${endpoint} for registration:`, err);
            failures.push(err);
            for (const did of didsToRegister) {
              failedRegistrations.push({ did, endpoint });
            }
            return undefined;
          })
        ),
      ));

      if (!serverInfo) continue;

      for (const did of didsToRegister) {
        const registration = yield* registerDidWithEndpointEffect(endpoint, did, serverInfo, tokens, options).pipe(
          Effect.map((updatedTokens) => ({ updatedTokens, succeeded: true as const })),
          Effect.catchAll((err) =>
            Effect.sync(() => {
              console.warn(`DWN registration of ${did} with ${endpoint} failed:`, err);
              failures.push(err);
              failedRegistrations.push({ did, endpoint });
              return { updatedTokens: tokens, succeeded: false as const };
            })
          ),
        );
        tokens = registration.updatedTokens;
        if (registration.succeeded) {
          successfulRegistrations += 1;
        }
      }
    }

    yield* tokenStore.set(tokens);
    if (failedRegistrations.length > 0) {
      const failedPairs = failedRegistrations
        .map(({ did, endpoint }) => `${did} with ${endpoint}`)
        .join(', ');
      return yield* Effect.fail(
        new DwnRegistrationError({
          operation: 'tenant.register',
          cause: { failedRegistrations, failures },
          message: `Unable to register every requested tenant; failed: ${failedPairs}.`,
        }),
      );
    }

    return {
      failed: 0,
      succeeded: successfulRegistrations,
    };
  });
}
