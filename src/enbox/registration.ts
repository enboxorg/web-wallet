/**
 * DWN tenant registration logic.
 *
 * Registration is a topology lifecycle operation: it runs when a DID is first
 * created, when a new endpoint is added, or when sync confirms that a remote
 * lost the tenant registration. Session restore and identity import preserve
 * existing remote ownership and must not register implicitly.
 *
 * Supports provider-auth-v0, proof-of-work-sha256-v0, and blind-token-v1.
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
  finalizePendingRegistration,
  MAX_TOKENS_PER_ATTEMPT,
  prepareRegistrationAttemptTokens,
} from './blind-token-vault';
import {
  BlindTokenHttpError,
  type DwnQuotaResponse,
  fetchEndpointBlindTokenInfo,
  fetchEndpointQuota,
  InsufficientStorageTokensError,
  isPermanentTokenRejectionError,
  isTokenAlreadySpentError,
  postBlindTokenRegistration,
  preferredStorageUnitForDid,
  resolveSameOriginEndpointUrl,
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
import { annotateOperation } from './effect/observability';
import { runEnboxPromise } from './effect/runtime';
import { runRegistrationSingleFlight } from './effect/keyed-single-flight';

export { MAX_TOKENS_PER_ATTEMPT };
export const DEFAULT_PAID_REGISTRATION_TIMEOUT_MS = 15_000;
export const DEFAULT_POW_REGISTRATION_TIMEOUT_MS = 120_000;
export const POW_REGISTRATION_STATUS = 'Completing server proof-of-work verification...';
const DEFAULT_QUOTA_RETRY_DELAYS_MS = [150, 300] as const;
const DEFAULT_POST_RETRY_DELAYS_MS = [200] as const;

export interface RegistrationExecutionOptions {
  /** Preferred typed storage unit (e.g. `'storage-50mb-1yr'` for agentDid sync). */
  preferredStorageUnit?: string;
  /** When true, require `preferredStorageUnit` strictly without falling back to larger tokens. */
  strictStorageUnit?: boolean;
  serverInfoByEndpoint?: Record<string, ServerInfo>;
  acceptedTermsHashesByEndpoint?: Record<string, string>;
  preferBlindToken?: boolean;
  quotaTimeoutMs?: number;
  paidTimeoutMs?: number;
  powTimeoutMs?: number;
  quotaRetryDelaysMs?: readonly number[];
  registrationRetryDelaysMs?: readonly number[];
  signal?: AbortSignal;
  onStatus?: (message: string) => void;
}

export type BlindTokenTenantQuotaStatus =
  | { state: 'unregistered' }
  | { state: 'registered'; quota: DwnQuotaResponse; lowStorage: boolean }
  | { state: 'suspended'; quota: DwnQuotaResponse }
  | { state: 'unknown'; error: unknown };

export function createRegistrationAbortError(message = 'Registration cancelled.'): Error {
  return new DOMException(message, 'AbortError');
}

export function throwIfRegistrationAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw createRegistrationAbortError();
}

function createRegistrationCancelledError(
  endpoint?: string,
  did?: string,
  cause?: unknown,
): DwnRegistrationError {
  return new DwnRegistrationError({
    operation: 'tenant.register',
    endpoint,
    did,
    cause: cause ?? createRegistrationAbortError(),
    message: 'Registration cancelled.',
  });
}

function isCancelledDwnError(error: unknown): boolean {
  return error instanceof DwnRegistrationError && error.message === 'Registration cancelled.';
}

export function isRegistrationCancelledError(error: unknown): boolean {
  if (error instanceof DwnRegistrationError) return error.message === 'Registration cancelled.';
  if (error instanceof Error && /timed out/i.test(error.message)) return false;
  if (error instanceof DOMException && error.name === 'AbortError') return true;
  if (error instanceof Error) {
    if (error.name === 'AbortError') return true;
    const cause = (error as { cause?: unknown }).cause;
    if (cause !== undefined && cause !== error && isRegistrationCancelledError(cause)) return true;
  }
  return false;
}

function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    void promise.catch(() => {});
    return Promise.reject(createRegistrationAbortError());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(createRegistrationAbortError());
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener('abort', onAbort); resolve(value); },
      (error) => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isTransientBlindTokenError(error: unknown): boolean {
  if (error instanceof BlindTokenHttpError) {
    return error.status >= 500 || error.status === 429 || error.status === 408;
  }
  return true;
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function formatUnknownQuotaError(endpoint: string, error: unknown): string {
  const detail = error instanceof BlindTokenHttpError
    ? error.detail
    : error instanceof Error && error.message
      ? error.message
      : undefined;
  return detail
    ? `Could not verify existing registration status on ${endpoint}: ${detail}. No storage token was spent.`
    : `Could not verify existing registration status on ${endpoint}. No storage token was spent.`;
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
  retryDelaysMs?: readonly number[];
  signal?: AbortSignal;
}): Promise<BlindTokenTenantQuotaStatus> {
  const retryDelays = params.retryDelaysMs ?? DEFAULT_QUOTA_RETRY_DELAYS_MS;
  const timeoutMs = params.timeoutMs ?? DEFAULT_GATE_TIMEOUT_MS;
  let lastError: unknown;

  for (let attempt = 0; attempt <= retryDelays.length; attempt += 1) {
    if (attempt > 0) {
      await sleepAbortable(retryDelays[attempt - 1]!, params.signal);
      if (params.signal?.aborted) return { state: 'unknown', error: lastError ?? params.signal.reason };
    }
    const timeout = createTimeoutSignal(timeoutMs, params.signal);
    try {
      const raw = await fetchEndpointQuota({
        endpoint: params.endpoint,
        didUri: params.did,
        quotaUrl: params.descriptor.quotaUrl,
        agent: params.agent,
        fetchFn: params.fetchFn,
        signal: timeout.signal,
      });
      const quota = parseValidatedQuotaResponse(raw, params.did);
      if (!quota) return { state: 'unknown', error: new Error(`Malformed quota response from ${params.endpoint}.`) };
      if (quota.suspended) return { state: 'suspended', quota };
      if (!quota.registered) return { state: 'unregistered' };
      const lowStorage = quota.quotaEnforced && quota.storage.remainingBytes !== null && quota.storage.remainingBytes <= 0;
      return { state: 'registered', quota, lowStorage };
    } catch (error) {
      if (isDocumentedUnregisteredError(error)) return { state: 'unregistered' };
      lastError = error;
      if (params.signal?.aborted || !isTransientBlindTokenError(error)) {
        return { state: 'unknown', error };
      }
    } finally {
      timeout.cleanup();
    }
  }

  return { state: 'unknown', error: lastError };
}

async function resolveValidatedBlindTokenDescriptor(
  dwnEndpoint: string,
  inlineBlindToken: unknown,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<ServerBlindTokenDescriptor> {
  if (inlineBlindToken !== undefined) {
    const validated = validateBlindTokenDescriptor(inlineBlindToken, dwnEndpoint);
    if (!validated.ok) throw new Error(validated.reason);
    return validated.descriptor;
  }
  const timeout = createTimeoutSignal(timeoutMs, signal);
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
  const quotaTimeoutMs = options?.quotaTimeoutMs ?? DEFAULT_GATE_TIMEOUT_MS;
  const paidTimeoutMs = options?.paidTimeoutMs ?? DEFAULT_PAID_REGISTRATION_TIMEOUT_MS;
  const quotaRetryDelaysMs = options?.quotaRetryDelaysMs ?? DEFAULT_QUOTA_RETRY_DELAYS_MS;
  const postRetryDelaysMs = options?.registrationRetryDelaysMs ?? DEFAULT_POST_RETRY_DELAYS_MS;
  const preferredUnit = options?.preferredStorageUnit ?? preferredStorageUnitForDid(did, agent.agentDid?.uri);
  const strictUnit = options?.strictStorageUnit ?? true;

  throwIfRegistrationAborted(options?.signal);

  await runRegistrationSingleFlight(agent, did, dwnEndpoint, async () => {
    throwIfRegistrationAborted(options?.signal);
    const descriptor = await resolveValidatedBlindTokenDescriptor(dwnEndpoint, inlineBlindToken, quotaTimeoutMs, options?.signal);
    const status = await checkBlindTokenTenantStatus({
      agent, endpoint: dwnEndpoint, did, descriptor,
      timeoutMs: quotaTimeoutMs, retryDelaysMs: quotaRetryDelaysMs, signal: options?.signal,
    });
    throwIfRegistrationAborted(options?.signal);
    if (status.state === 'registered') {
      await finalizePendingRegistration(agent, did, dwnEndpoint, 'spent');
      return;
    }
    if (status.state === 'suspended') throw new Error(`Account is suspended on ${dwnEndpoint}. No storage token was spent.`);
    if (status.state === 'unknown') throw new Error(formatUnknownQuotaError(dwnEndpoint, status.error));

    const registrationUrl = resolveSameOriginEndpointUrl(
      dwnEndpoint, descriptor.registrationUrl, '/registration', 'registrationUrl',
    );
    const deadline = createTimeoutSignal(paidTimeoutMs, options?.signal);
    try {
      const seenTokenKeys = new Set<string>();
      let attemptedTokens = 0;
      let lastPermanentError: unknown = null;

      while (!deadline.signal.aborted && attemptedTokens < MAX_TOKENS_PER_ATTEMPT) {
        let prepared: Awaited<ReturnType<typeof prepareRegistrationAttemptTokens>>;
        try {
          prepared = await prepareRegistrationAttemptTokens(agent, {
            did,
            endpoint: dwnEndpoint,
            descriptor,
            preferredUnit,
            strictUnit,
          });
        } catch (prepError) {
          if (lastPermanentError && prepError instanceof InsufficientStorageTokensError) {
            throw lastPermanentError;
          }
          throw prepError;
        }

        const batchKey = prepared.tokens.map((t) => `${t.kid}:${t.msg}`).join('|');
        if (seenTokenKeys.has(batchKey)) {
          prepared.releaseInFlight();
          if (lastPermanentError) throw lastPermanentError;
          throw new InsufficientStorageTokensError(
            `Storage tokens are required to register with ${dwnEndpoint}.`,
            descriptor.audience,
          );
        }
        seenTokenKeys.add(batchKey);
        attemptedTokens += 1;

        const blindTokens = prepared.tokens.map(({ kid, msg, sig }) => ({ kid, msg, sig }));
        let hadAmbiguousAttempt = false;
        let retryWithNextToken = false;

        for (let attempt = 0; attempt <= postRetryDelaysMs.length; attempt += 1) {
          try {
            await postBlindTokenRegistration({ registrationUrl, did, blindTokens, signal: deadline.signal });
            await finalizePendingRegistration(agent, did, dwnEndpoint, 'spent');
            return;
          } catch (error) {
            // Timeout after submission is always ambiguous — never repeat payment after timeout.
            if (deadline.signal.aborted) {
              prepared.releaseInFlight();
              throw error;
            }
            if (error instanceof BlindTokenHttpError && error.status === 409) {
              const reconciled = await checkBlindTokenTenantStatus({
                agent, endpoint: dwnEndpoint, did, descriptor,
                timeoutMs: quotaTimeoutMs, retryDelaysMs: [], signal: deadline.signal,
              });
              if (reconciled.state === 'registered') {
                await finalizePendingRegistration(agent, did, dwnEndpoint, 'spent');
                return;
              }
              if (reconciled.state === 'unregistered' && isTokenAlreadySpentError(error)) {
                await finalizePendingRegistration(agent, did, dwnEndpoint, 'spent');
                lastPermanentError = error;
                retryWithNextToken = true;
                break;
              }
              // Temporary cf-dwn reservation (TokenReservationPending) or unknown quota: preserve pending record for safe retry.
              prepared.releaseInFlight();
              throw new Error(`Storage token is temporarily reserved or unresolved on ${dwnEndpoint}: ${error.detail}. Retry shortly.`);
            }
            if (isPermanentTokenRejectionError(error)) {
              if (hadAmbiguousAttempt) {
                const reconciled = await checkBlindTokenTenantStatus({
                  agent, endpoint: dwnEndpoint, did, descriptor,
                  timeoutMs: quotaTimeoutMs, retryDelaysMs: [], signal: deadline.signal,
                });
                if (reconciled.state === 'registered') {
                  await finalizePendingRegistration(agent, did, dwnEndpoint, 'spent');
                  return;
                }
                if (reconciled.state !== 'unregistered') {
                  prepared.releaseInFlight();
                  throw error;
                }
              }
              await finalizePendingRegistration(agent, did, dwnEndpoint, 'spent');
              lastPermanentError = error;
              retryWithNextToken = true;
              break;
            }
            if (!isTransientBlindTokenError(error)) {
              if (!hadAmbiguousAttempt) await finalizePendingRegistration(agent, did, dwnEndpoint, 'release');
              else prepared.releaseInFlight();
              throw error;
            }

            hadAmbiguousAttempt = true;
            // Reconcile read-only quota before resending the exact same token.
            const reconciled = await checkBlindTokenTenantStatus({
              agent, endpoint: dwnEndpoint, did, descriptor,
              timeoutMs: quotaTimeoutMs, retryDelaysMs: [], signal: deadline.signal,
            });
            if (reconciled.state === 'registered') {
              await finalizePendingRegistration(agent, did, dwnEndpoint, 'spent');
              return;
            }
            if (reconciled.state === 'suspended') {
              prepared.releaseInFlight();
              throw new Error(`Account is suspended on ${dwnEndpoint}.`);
            }
            if (attempt < postRetryDelaysMs.length && !deadline.signal.aborted) {
              await sleepAbortable(postRetryDelaysMs[attempt]!, deadline.signal);
              if (!deadline.signal.aborted) continue;
            }
            prepared.releaseInFlight();
            throw error;
          }
        }

        if (!retryWithNextToken) {
          return;
        }
      }

      if (lastPermanentError) throw lastPermanentError;
      throwIfRegistrationAborted(deadline.signal);
    } finally {
      deadline.cleanup();
    }
  }, JSON.stringify(['blind-token', preferredUnit ?? null, Boolean(strictUnit)]));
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

    if (options?.signal?.aborted) {
      return yield* Effect.fail(createRegistrationCancelledError(dwnEndpoint, did));
    }

    if (method === 'blind-token') {
      options?.onStatus?.('Registering with storage server...');
      yield* Effect.tryPromise({
        try: () => executeBlindTokenRegistration(agent, dwnEndpoint, did, capabilities.blindToken, options),
        catch: (cause) =>
          options?.signal?.aborted || isCancelledDwnError(cause)
            ? createRegistrationCancelledError(dwnEndpoint, did, cause)
            : registrationError('tenant.registerWithBlindToken', dwnEndpoint, did)(cause),
      });
      return updated;
    }

    if (method === 'provider-auth') {
      options?.onStatus?.('Registering with storage server...');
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

    options?.onStatus?.(POW_REGISTRATION_STATUS);
    const powTimeoutMs = typeof options?.powTimeoutMs === 'number'
      && Number.isFinite(options.powTimeoutMs)
      && options.powTimeoutMs > 0
      ? options.powTimeoutMs
      : DEFAULT_POW_REGISTRATION_TIMEOUT_MS;
    const decisionKey = options?.signal
      ? null
      : JSON.stringify(['proof-of-work', acceptedTermsHash ?? null, powTimeoutMs]);

    yield* annotateOperation(
      'tenant.register',
      Effect.tryPromise({
        try: async (effectSignal) => {
          const runPow = async (): Promise<void> => {
            throwIfRegistrationAborted(options?.signal);
            const deadline = createTimeoutSignal(powTimeoutMs, effectSignal, options?.signal);
            try {
              const powOptions = {
                serverInfo,
                requireTermsOfService: capabilities.requiresTermsOfService,
                ...(acceptedTermsHash ? { termsOfServiceHash: acceptedTermsHash } : {}),
                signal: deadline.signal,
              };
              await DwnRegistrar.registerTenant(dwnEndpoint, did, powOptions);
            } catch (error) {
              throwIfRegistrationAborted(options?.signal);
              if (deadline.didTimeout()) {
                const durationLabel = powTimeoutMs >= 1_000
                  ? `${Math.round(powTimeoutMs / 1_000)}s`
                  : `${powTimeoutMs}ms`;
                throw new Error(
                  `Proof-of-work registration with ${dwnEndpoint} timed out after ${durationLabel}.`,
                  { cause: new DOMException(`Timed out after ${powTimeoutMs}ms`, 'TimeoutError') },
                );
              }
              throw error;
            } finally {
              deadline.cleanup();
            }
          };

          return raceWithAbort(
            runRegistrationSingleFlight(agent, did, dwnEndpoint, runPow, decisionKey),
            options?.signal,
          );
        },
        catch: (cause) =>
          options?.signal?.aborted || isCancelledDwnError(cause)
            ? createRegistrationCancelledError(dwnEndpoint, did, cause)
            : registrationError('tenant.register', dwnEndpoint, did)(cause),
      }),
      { endpoint: dwnEndpoint, did },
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

    if (options?.signal?.aborted) {
      return yield* Effect.fail(createRegistrationCancelledError());
    }

    let tokens = yield* tokenStore.get;

    for (const endpoint of endpointsToRegister) {
      if (options?.signal?.aborted) {
        yield* tokenStore.set(tokens);
        return yield* Effect.fail(createRegistrationCancelledError(endpoint));
      }
      const normalized = normalizeDwnEndpoint(endpoint);
      const providedServerInfo =
        options?.serverInfoByEndpoint?.[normalized] ?? options?.serverInfoByEndpoint?.[endpoint];
      const serverInfo = providedServerInfo ?? (yield* withNetworkPolicy(
        'serverInfo.get',
        Effect.tryPromise({
          try: async (): Promise<ServerInfo> => raceWithAbort(agent.rpc.getServerInfo(endpoint), options?.signal),
          catch: (cause) =>
            options?.signal?.aborted || isCancelledDwnError(cause)
              ? createRegistrationCancelledError(endpoint, undefined, cause)
              : registrationError('serverInfo.get', endpoint)(cause),
        }),
        () => registrationTimeout('serverInfo.get', endpoint),
      ).pipe(
        Effect.catchAll((err) => {
          if (options?.signal?.aborted || isCancelledDwnError(err)) {
            return tokenStore.set(tokens).pipe(
              Effect.andThen(Effect.fail(createRegistrationCancelledError(endpoint, undefined, err))),
            );
          }
          return Effect.sync(() => {
            console.warn(`Could not reach DWN endpoint ${endpoint} for registration:`, err);
            failures.push(err);
            for (const did of didsToRegister) {
              failedRegistrations.push({ did, endpoint });
            }
            return undefined;
          });
        }),
      ));

      if (!serverInfo) continue;

      for (const did of didsToRegister) {
        if (options?.signal?.aborted) {
          yield* tokenStore.set(tokens);
          return yield* Effect.fail(createRegistrationCancelledError(endpoint, did));
        }
        const registration = yield* registerDidWithEndpointEffect(endpoint, did, serverInfo, tokens, options).pipe(
          Effect.map((updatedTokens) => ({ updatedTokens, succeeded: true as const })),
          Effect.catchAll((err) => {
            if (options?.signal?.aborted || isCancelledDwnError(err)) {
              return tokenStore.set(tokens).pipe(
                Effect.andThen(Effect.fail(createRegistrationCancelledError(endpoint, did, err))),
              );
            }
            return Effect.sync(() => {
              console.warn(`DWN registration of ${did} with ${endpoint} failed:`, err);
              failures.push(err);
              failedRegistrations.push({ did, endpoint });
              return { updatedTokens: tokens, succeeded: false as const };
            });
          }),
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
