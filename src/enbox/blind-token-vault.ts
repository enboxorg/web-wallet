import {
  assertTrustedMintUrl,
  type BlindToken,
  BlindTokenHttpError,
  claimTypedInvite,
  DEFAULT_MINT_URL,
  type DidPopAgentLike,
  type DwnRegistrationBlindTokenResult,
  fetchMintConfig,
  getStorageUnitBytes,
  getStorageUnitDurationSeconds,
  hashInviteCode,
  InsufficientStorageTokensError,
  type InviteGrantItem,
  isDwnAudience,
  isPendingInviteRedemptionExpired,
  isPermanentTokenRejectionError,
  isTokenAlreadySpentError,
  MAX_IMPORT_BLIND_TOKENS,
  MAX_TOKENS_PER_ATTEMPT,
  type MintConfigDocument,
  normalizeBaseUrl,
  normalizeInviteGrants,
  parseKeyId,
  PENDING_INVITE_REPLAY_WINDOW_MS,
  type PendingInvitePersistence,
  type PendingInviteRedemption,
  postBlindTokenRegistration,
  preferredStorageUnitForDid,
  resolveMintUrl,
  resolveSameOriginEndpointUrl,
  type SerializedPreparedBlindState,
  type ServerBlindTokenDescriptor,
  validateBlindTokenServiceUrl,
  verifyBlindTokenSignature,
} from '@/lib/blind-tokens';
import {
  formatEndpointHost,
  isBlindTokenAudienceAllowedForEndpoint,
  KNOWN_BLIND_TOKEN_AUDIENCE_HOSTS,
} from '@/lib/dwn-gate';

import { normalizeDwnEndpoint } from '@/lib/dwn-endpoints';

export const BLIND_TOKENS_SECRET_KEY = 'enbox:blind-tokens:v2';
export { MAX_TOKENS_PER_ATTEMPT, PENDING_INVITE_REPLAY_WINDOW_MS };

export const TOKEN_ALREADY_SPENT_TOP_UP_MESSAGE =
  'That storage token was already applied. Refreshing your storage quota — check it below before adding more.';

export class TokenAlreadySpentTopUpError extends BlindTokenHttpError {
  constructor(cause?: BlindTokenHttpError) {
    super(TOKEN_ALREADY_SPENT_TOP_UP_MESSAGE, {
      status: cause?.status ?? 409,
      code: cause?.code ?? 'TokenAlreadySpent',
      detail: cause?.detail ?? 'Token already spent',
    });
    this.name = 'TokenAlreadySpentTopUpError';
  }
}

export class MintVerificationError extends Error {
  readonly code?: string;
  readonly status?: number;

  constructor(message: string, options?: { code?: string; status?: number; cause?: unknown }) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'MintVerificationError';
    this.code = options?.code;
    this.status = options?.status;
  }
}

const MINT_VERIFICATION_ERROR_PATTERN =
  /mint config|unverified DWN storage token|untrusted storage mint|failed to fetch|networkerror|network error|load failed|mint.*(unavailable|unreachable|down|timed out|timeout)/i;

/**
 * Returns true when an import failure came from Mint availability, config
 * fetching, issuer trust, or token signature verification rather than local
 * encrypted vault I/O (which stays retryable in place).
 */
export function isMintVerificationOrOutageError(error: unknown): boolean {
  if (error instanceof MintVerificationError || error instanceof BlindTokenHttpError) {
    return true;
  }
  if (error instanceof DOMException && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
    return true;
  }
  if (error instanceof Error) {
    return MINT_VERIFICATION_ERROR_PATTERN.test(error.message);
  }
  return false;
}

export class PendingRegistrationAttemptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PendingRegistrationAttemptError';
  }
}

export interface PendingRegistrationAttempt {
  did: string;
  endpoint: string;
  audience: string;
  tokenIds: string[];
  createdAt: string;
}

export interface StoredBlindToken extends BlindToken {
  addedAt: string;
  notAfter?: string;
  redeemBefore?: string;
}

export interface BlindTokenVaultData {
  version: 2;
  mintUrl: string;
  serviceTokens: Record<string, StoredBlindToken[]>;
  pendingRegistrations?: PendingRegistrationAttempt[];
  pendingInviteRedemptions?: Record<string, PendingInviteRedemption>;
}

export interface VaultAudienceTokenSummary {
  audience: string;
  count: number;
  byUnit: Record<string, number>;
  totalBytes: number;
}

export interface BlindTokenVaultSummary {
  mintUrl: string;
  serviceTokensByAudience: Record<string, VaultAudienceTokenSummary>;
  serviceTokensByUnit: Record<string, Record<string, number>>;
  totalServiceTokenCount: number;
  expiredServiceTokenCount: number;
}

export interface BlindTokenVaultAgent extends DidPopAgentLike {
  secrets?: {
    get(key: string): Promise<Uint8Array | undefined>;
    put(key: string, value: Uint8Array): Promise<void>;
  };
}

const vaultLocks = new WeakMap<object, Promise<unknown>>();
const inFlightTokens = new WeakMap<object, Set<string>>();

function tokenIdentityKey(token: Pick<BlindToken, 'kid' | 'msg'>): string {
  return `${token.kid}:${token.msg}`;
}

function getInFlightSet(agent: object): Set<string> {
  let set = inFlightTokens.get(agent);
  if (!set) {
    set = new Set<string>();
    inFlightTokens.set(agent, set);
  }
  return set;
}

function withVaultLock<T>(agent: BlindTokenVaultAgent, work: () => Promise<T>): Promise<T> {
  const previous = vaultLocks.get(agent) ?? Promise.resolve();
  const next = previous.then(work, work);
  const settled = next.then(
    () => undefined,
    () => undefined,
  );
  vaultLocks.set(agent, settled);
  return next;
}

function hasEncryptedSecrets(agent: BlindTokenVaultAgent | null | undefined): boolean {
  return typeof agent?.secrets?.get === 'function' && typeof agent?.secrets?.put === 'function';
}

function createEmptyVault(mintUrl?: string): BlindTokenVaultData {
  return {
    version: 2,
    mintUrl: resolveMintUrl(undefined, mintUrl),
    serviceTokens: {},
  };
}

function isTokenExpired(token: Pick<StoredBlindToken, 'redeemBefore'>, nowMs: number): boolean {
  if (!token.redeemBefore) {
    return false;
  }
  const expiresMs = Date.parse(token.redeemBefore);
  return Number.isFinite(expiresMs) && expiresMs <= nowMs;
}

function normalizeStoredToken(raw: unknown): StoredBlindToken | null {
  if (!raw || typeof raw !== 'object') return null;
  const candidate = raw as Partial<StoredBlindToken>;
  if (
    typeof candidate.kid !== 'string' ||
    typeof candidate.msg !== 'string' ||
    typeof candidate.sig !== 'string'
  ) {
    return null;
  }
  const parsed = parseKeyId(candidate.kid);
  if (!parsed || !isDwnAudience(parsed.aud)) {
    return null;
  }
  return {
    kid: candidate.kid,
    msg: candidate.msg,
    sig: candidate.sig,
    addedAt: typeof candidate.addedAt === 'string' ? candidate.addedAt : new Date().toISOString(),
    ...(typeof candidate.notAfter === 'string' ? { notAfter: candidate.notAfter } : {}),
    ...(typeof candidate.redeemBefore === 'string' ? { redeemBefore: candidate.redeemBefore } : {}),
  };
}

function getPendingTokenIds(vault: BlindTokenVaultData): Set<string> {
  const ids = new Set<string>();
  for (const attempt of vault.pendingRegistrations ?? []) {
    for (const id of attempt.tokenIds) ids.add(id);
  }
  return ids;
}

function normalizePendingAttempt(raw: unknown): PendingRegistrationAttempt | null {
  if (!raw || typeof raw !== 'object') return null;
  const c = raw as Partial<PendingRegistrationAttempt>;
  if (
    typeof c.did !== 'string' || !c.did
    || typeof c.endpoint !== 'string' || !c.endpoint
    || typeof c.audience !== 'string' || !c.audience
    || !Array.isArray(c.tokenIds)
  ) return null;
  const tokenIds = c.tokenIds.filter((id): id is string => typeof id === 'string' && id.length > 0);
  if (tokenIds.length === 0) return null;
  return {
    did: c.did,
    endpoint: c.endpoint,
    audience: c.audience,
    tokenIds,
    createdAt: typeof c.createdAt === 'string' ? c.createdAt : new Date().toISOString(),
  };
}

function normalizeSerializedState(raw: unknown): SerializedPreparedBlindState | null {
  if (!raw || typeof raw !== 'object') return null;
  const s = raw as Partial<SerializedPreparedBlindState>;
  if (
    typeof s.kid !== 'string' || !parseKeyId(s.kid)
    || typeof s.preparedMsg !== 'string' || !s.preparedMsg
    || typeof s.blindedMsg !== 'string' || !s.blindedMsg
    || typeof s.inv !== 'string' || !s.inv
  ) return null;
  return {
    kid: s.kid,
    preparedMsg: s.preparedMsg,
    blindedMsg: s.blindedMsg,
    inv: s.inv,
  };
}

function normalizePendingInviteRedemption(raw: unknown): PendingInviteRedemption | null {
  if (!raw || typeof raw !== 'object') return null;
  const c = raw as Partial<PendingInviteRedemption>;
  if (
    typeof c.inviteCodeHash !== 'string' || !c.inviteCodeHash
    || typeof c.mintUrl !== 'string' || !c.mintUrl
    || !Array.isArray(c.states)
  ) return null;
  const states = c.states
    .map(normalizeSerializedState)
    .filter((s): s is SerializedPreparedBlindState => s !== null);
  if (states.length === 0) return null;
  return {
    inviteCodeHash: c.inviteCodeHash,
    mintUrl: c.mintUrl,
    grants: normalizeInviteGrants(c.grants),
    ...(typeof c.template === 'string' || c.template === null ? { template: c.template } : {}),
    ...(typeof c.label === 'string' || c.label === null ? { label: c.label } : {}),
    createdAt: typeof c.createdAt === 'string' ? c.createdAt : new Date().toISOString(),
    ...(typeof c.attemptedAt === 'string' ? { attemptedAt: c.attemptedAt } : {}),
    states,
  };
}

function parseVaultBytes(bytes: Uint8Array | undefined): BlindTokenVaultData {
  if (!bytes || bytes.byteLength === 0) {
    return createEmptyVault();
  }
  const decoded = new TextDecoder().decode(bytes);
  const parsed = JSON.parse(decoded) as Partial<BlindTokenVaultData>;
  if (parsed.version !== 2) {
    throw new Error(`Unsupported blind-token vault version: ${String(parsed.version)}`);
  }

  const serviceTokens: Record<string, StoredBlindToken[]> = {};
  if (parsed.serviceTokens && typeof parsed.serviceTokens === 'object') {
    for (const [aud, list] of Object.entries(parsed.serviceTokens)) {
      if (!isDwnAudience(aud) || !Array.isArray(list)) continue;
      const validList = list.map(normalizeStoredToken).filter((t): t is StoredBlindToken => t !== null);
      if (validList.length > 0) {
        serviceTokens[aud] = validList;
      }
    }
  }

  const pendingRegistrations = Array.isArray(parsed.pendingRegistrations)
    ? parsed.pendingRegistrations.map(normalizePendingAttempt).filter((a): a is PendingRegistrationAttempt => a !== null)
    : [];

  const pendingInviteRedemptions: Record<string, PendingInviteRedemption> = {};
  if (parsed.pendingInviteRedemptions && typeof parsed.pendingInviteRedemptions === 'object') {
    for (const [hash, entry] of Object.entries(parsed.pendingInviteRedemptions)) {
      const normalized = normalizePendingInviteRedemption(entry);
      if (normalized) {
        pendingInviteRedemptions[hash] = normalized;
      }
    }
  }

  let mintUrl = DEFAULT_MINT_URL;
  if (typeof parsed.mintUrl === 'string' && parsed.mintUrl.trim().length > 0) {
    try {
      mintUrl = resolveMintUrl(undefined, parsed.mintUrl);
    } catch {
      mintUrl = DEFAULT_MINT_URL;
    }
  }

  return {
    version: 2,
    mintUrl,
    serviceTokens,
    ...(pendingRegistrations.length > 0 ? { pendingRegistrations } : {}),
    ...(Object.keys(pendingInviteRedemptions).length > 0 ? { pendingInviteRedemptions } : {}),
  };
}

function enrichTokensWithConfig(
  tokens: readonly BlindToken[],
  config?: MintConfigDocument | null,
  addedAt: string = new Date().toISOString(),
): StoredBlindToken[] {
  const keyMap = new Map((config?.keys ?? []).map((k) => [k.kid, k]));
  return tokens.map((token) => {
    const keyMeta = keyMap.get(token.kid);
    return {
      kid: token.kid,
      msg: token.msg,
      sig: token.sig,
      addedAt,
      ...(keyMeta ? { notAfter: keyMeta.notAfter, redeemBefore: keyMeta.redeemBefore } : {}),
    };
  });
}

function mergeServiceTokensIntoVault(
  vault: BlindTokenVaultData,
  incoming: readonly StoredBlindToken[],
  mintUrl?: string,
): { updated: BlindTokenVaultData; addedCount: number; addedByAudience: Record<string, number> } {
  const nextServiceTokens: Record<string, StoredBlindToken[]> = {};
  for (const [aud, list] of Object.entries(vault.serviceTokens)) {
    nextServiceTokens[aud] = [...list];
  }

  let addedCount = 0;
  const addedByAudience: Record<string, number> = {};

  for (const token of incoming) {
    const parsed = parseKeyId(token.kid);
    if (!parsed || !isDwnAudience(parsed.aud)) continue;
    const bucket = nextServiceTokens[parsed.aud] ?? [];
    const key = tokenIdentityKey(token);
    if (bucket.some((existing) => tokenIdentityKey(existing) === key)) {
      continue;
    }
    bucket.push(token);
    nextServiceTokens[parsed.aud] = bucket;
    addedCount += 1;
    addedByAudience[parsed.aud] = (addedByAudience[parsed.aud] ?? 0) + 1;
  }

  const updated: BlindTokenVaultData = {
    ...vault,
    version: 2,
    mintUrl: mintUrl ? resolveMintUrl(undefined, mintUrl) : vault.mintUrl,
    serviceTokens: nextServiceTokens,
  };
  return { updated, addedCount, addedByAudience };
}

export async function loadBlindTokenVault(agent: BlindTokenVaultAgent): Promise<BlindTokenVaultData> {
  if (!hasEncryptedSecrets(agent)) {
    return createEmptyVault();
  }
  const bytes = await agent.secrets!.get(BLIND_TOKENS_SECRET_KEY);
  return parseVaultBytes(bytes);
}

export async function saveBlindTokenVault(
  agent: BlindTokenVaultAgent,
  vault: BlindTokenVaultData,
): Promise<void> {
  if (!hasEncryptedSecrets(agent)) {
    throw new Error('Encrypted agent secrets store is unavailable for blind tokens');
  }
  const encoded = new TextEncoder().encode(JSON.stringify(vault));
  await agent.secrets!.put(BLIND_TOKENS_SECRET_KEY, encoded);
}

export function summarizeBlindTokenVault(
  vault: BlindTokenVaultData,
  nowMs: number = Date.now(),
): BlindTokenVaultSummary {
  const pendingIds = getPendingTokenIds(vault);
  const serviceTokensByAudience: Record<string, VaultAudienceTokenSummary> = {};
  const serviceTokensByUnit: Record<string, Record<string, number>> = {};
  let totalServiceTokenCount = 0;
  let expiredServiceTokenCount = 0;

  for (const [aud, list] of Object.entries(vault.serviceTokens)) {
    if (!isDwnAudience(aud)) continue;
    const activeList: StoredBlindToken[] = [];
    for (const token of list) {
      if (isTokenExpired(token, nowMs)) {
        expiredServiceTokenCount += 1;
        continue;
      }
      if (pendingIds.has(tokenIdentityKey(token))) continue;
      activeList.push(token);
    }
    if (activeList.length === 0) continue;

    const byUnit: Record<string, number> = {};
    let totalBytes = 0;
    for (const token of activeList) {
      const unit = parseKeyId(token.kid)?.unit;
      if (!unit) continue;
      byUnit[unit] = (byUnit[unit] ?? 0) + 1;
      totalBytes += getStorageUnitBytes(unit);
    }
    serviceTokensByAudience[aud] = {
      audience: aud,
      count: activeList.length,
      byUnit,
      totalBytes,
    };
    serviceTokensByUnit[aud] = byUnit;
    totalServiceTokenCount += activeList.length;
  }

  return {
    mintUrl: vault.mintUrl,
    serviceTokensByAudience,
    serviceTokensByUnit,
    totalServiceTokenCount,
    expiredServiceTokenCount,
  };
}

export async function getVaultSummary(
  agent: BlindTokenVaultAgent,
  nowMs: number = Date.now(),
): Promise<BlindTokenVaultSummary> {
  const vault = await loadBlindTokenVault(agent);
  return summarizeBlindTokenVault(vault, nowMs);
}

/**
 * Returns a matching prepared blind-redemption batch saved in the vault within
 * Mint's 5-minute replay window, or `null` if none exists or the window expired.
 */
export async function getPendingInviteRedemption(
  agent: BlindTokenVaultAgent | null | undefined,
  inviteCode: string,
  options?: {
    mintUrl?: string;
    nowMs?: number;
    maxAgeMs?: number;
  },
): Promise<PendingInviteRedemption | null> {
  const trimmed = inviteCode.trim();
  if (!agent || !hasEncryptedSecrets(agent) || !trimmed) {
    return null;
  }
  try {
    const vault = await loadBlindTokenVault(agent);
    const mintUrl = resolveMintUrl(undefined, options?.mintUrl || vault.mintUrl);
    const inviteCodeHash = await hashInviteCode(trimmed);
    const entry = vault.pendingInviteRedemptions?.[inviteCodeHash];
    if (!entry || entry.states.length === 0) {
      return null;
    }
    if (normalizeBaseUrl(entry.mintUrl) !== mintUrl) {
      return null;
    }
    const nowMs = options?.nowMs ?? Date.now();
    const maxAgeMs = options?.maxAgeMs ?? PENDING_INVITE_REPLAY_WINDOW_MS;
    if (isPendingInviteRedemptionExpired(entry, nowMs, maxAgeMs)) {
      return null;
    }
    return entry;
  } catch {
    return null;
  }
}

/**
 * Selects the best available DWN token in `bucket` matching `descriptor.units`.
 * By default selects the largest capacity unit (e.g. `storage-1gb-1yr`), falling back
 * to smaller units (e.g. `storage-50mb-1yr`) only when no larger token is present.
 * When `preferredUnit` is provided, selects that exact unit (or falls back when `!strictUnit`).
 */
export function selectBestHeldToken(
  bucket: readonly StoredBlindToken[],
  descriptor: ServerBlindTokenDescriptor,
  options?: {
    preferredUnit?: string;
    strictUnit?: boolean;
    nowMs?: number;
    excludedKeys?: ReadonlySet<string>;
  },
): { token: StoredBlindToken; unit: string; bytes: number; durationSeconds: number } | null {
  const nowMs = options?.nowMs ?? Date.now();
  const excludedKeys = options?.excludedKeys;
  const specByUnit = new Map(descriptor.units.map((u) => [u.unit, u]));
  const hasDescriptorUnits = specByUnit.size > 0;

  const eligible: Array<{
    token: StoredBlindToken;
    unit: string;
    bytes: number;
    durationSeconds: number;
  }> = [];

  for (const token of bucket) {
    if (isTokenExpired(token, nowMs)) continue;
    const key = tokenIdentityKey(token);
    if (excludedKeys?.has(key)) continue;
    const parsed = parseKeyId(token.kid);
    if (!parsed || parsed.aud !== descriptor.audience) continue;
    if (hasDescriptorUnits && !specByUnit.has(parsed.unit)) continue;
    const spec = specByUnit.get(parsed.unit);
    eligible.push({
      token,
      unit: parsed.unit,
      bytes: spec?.bytes ?? getStorageUnitBytes(parsed.unit),
      durationSeconds: spec?.durationSeconds ?? getStorageUnitDurationSeconds(parsed.unit),
    });
  }

  if (eligible.length === 0) return null;

  if (options?.preferredUnit) {
    const exact = eligible.find((entry) => entry.unit === options.preferredUnit);
    if (exact) return exact;
    if (options.strictUnit) return null;
  }

  eligible.sort((a, b) => b.bytes - a.bytes);
  return eligible[0] ?? null;
}

export async function importDwnStorageTokens(
  agent: BlindTokenVaultAgent,
  params: {
    tokens: readonly BlindToken[];
    mintUrl?: string;
    /**
     * Explicit allowlist of trusted Mint issuer URLs (e.g. derived from verified
     * DWN endpoint descriptors). Defaults strictly to `[DEFAULT_MINT_URL]`.
     */
    trustedMintUrls?: readonly string[];
    fetchFn?: typeof fetch;
    signal?: AbortSignal;
    nowMs?: number;
  },
): Promise<{
  addedCount: number;
  addedByAudience: Record<string, number>;
  summary: BlindTokenVaultSummary;
}> {
  if (!hasEncryptedSecrets(agent)) {
    throw new Error('Unlock your wallet before importing storage tokens');
  }
  if (!Array.isArray(params.tokens) || params.tokens.length === 0) {
    throw new Error('At least one DWN storage token is required');
  }
  if (params.tokens.length > MAX_IMPORT_BLIND_TOKENS) {
    throw new Error(`Cannot import more than ${MAX_IMPORT_BLIND_TOKENS} DWN storage tokens at once`);
  }
  const uniqueTokens: BlindToken[] = [];
  const seenTokens = new Set<string>();
  for (const tok of params.tokens) {
    const parsed = parseKeyId(tok?.kid ?? '');
    if (
      !parsed
      || !isDwnAudience(parsed.aud)
      || getStorageUnitBytes(parsed.unit) <= 0
      || typeof tok.msg !== 'string'
      || !tok.msg
      || typeof tok.sig !== 'string'
      || !tok.sig
    ) {
      throw new Error('Received an invalid DWN storage token');
    }
    const dedupKey = `${tok.kid}:${tok.msg}:${tok.sig}`;
    if (seenTokens.has(dedupKey)) continue;
    seenTokens.add(dedupKey);
    uniqueTokens.push({ kid: tok.kid, msg: tok.msg, sig: tok.sig });
  }

  return withVaultLock(agent, async () => {
    const vault = await loadBlindTokenVault(agent);
    const candidateMintUrl = params.mintUrl?.trim() ? params.mintUrl : vault.mintUrl;
    let mintUrl: string;
    try {
      mintUrl = assertTrustedMintUrl(candidateMintUrl, params.trustedMintUrls);
    } catch (err) {
      throw new MintVerificationError(
        err instanceof Error ? err.message : 'Untrusted storage mint URL.',
        { code: 'UntrustedMintUrl', cause: err },
      );
    }
    const hasExistingTokens = Object.values(vault.serviceTokens).some((list) => list.length > 0);
    if (
      hasExistingTokens &&
      validateBlindTokenServiceUrl(vault.mintUrl, 'Mint URL') !== mintUrl
    ) {
      throw new MintVerificationError(
        `Held storage tokens belong to ${vault.mintUrl}, not ${mintUrl}. Spend or clear existing tokens before switching mints.`,
        { code: 'MintMismatch' },
      );
    }

    const fetchTrustedMintConfig = async (cache?: RequestCache): Promise<MintConfigDocument> => {
      let fetched: MintConfigDocument;
      try {
        fetched = await fetchMintConfig(
          mintUrl,
          params.fetchFn,
          params.signal,
          cache ? { cache } : undefined,
        );
      } catch (err) {
        const detail = err instanceof Error ? err.message : 'Failed to fetch mint config';
        throw new MintVerificationError(detail, {
          code: err instanceof BlindTokenHttpError ? err.code : 'MintConfigFetchFailed',
          status: err instanceof BlindTokenHttpError ? err.status : undefined,
          cause: err,
        });
      }
      if (validateBlindTokenServiceUrl(fetched.issuer, 'Mint config issuer') !== mintUrl) {
        throw new MintVerificationError(
          `Mint config issuer (${fetched.issuer}) does not match trusted mint (${mintUrl}).`,
          { code: 'MintIssuerMismatch' },
        );
      }
      return fetched;
    };

    let config = await fetchTrustedMintConfig();
    if (uniqueTokens.some((tok) => !config.keys.some((k) => k.kid === tok.kid))) {
      config = await fetchTrustedMintConfig('no-store');
    }

    const nowMs = params.nowMs ?? Date.now();
    const keyCache = new Map<string, CryptoKey>();
    for (const tok of uniqueTokens) {
      const verification = await verifyBlindTokenSignature(tok, config, {
        requireDwnAudience: true,
        nowMs,
        keyCache,
      });
      if (!verification.valid) {
        throw new MintVerificationError(
          `Refused to import unverified DWN storage token (${verification.code}): ${verification.reason}`,
          { code: verification.code },
        );
      }
    }

    const enriched = enrichTokensWithConfig(uniqueTokens, config, new Date(nowMs).toISOString());
    const { updated, addedCount, addedByAudience } = mergeServiceTokensIntoVault(vault, enriched, mintUrl);
    await saveBlindTokenVault(agent, updated);
    return {
      addedCount,
      addedByAudience,
      summary: summarizeBlindTokenVault(updated, nowMs),
    };
  });
}

export async function claimAndStoreInvite(
  agent: BlindTokenVaultAgent,
  params: {
    inviteCode: string;
    mintUrl?: string;
    fetchFn?: typeof fetch;
    signal?: AbortSignal;
    nowMs?: number;
  },
): Promise<{
  addedCount: number;
  tokens: StoredBlindToken[];
  grants: InviteGrantItem[];
  template: string | null;
  label?: string | null;
  summary: BlindTokenVaultSummary;
}> {
  if (!hasEncryptedSecrets(agent)) {
    throw new Error('Unlock your wallet before claiming a storage invite');
  }

  return withVaultLock(agent, async () => {
    const initialVault = await loadBlindTokenVault(agent);
    const mintUrl = resolveMintUrl(undefined, params.mintUrl || initialVault.mintUrl);
    const nowMs = params.nowMs ?? Date.now();

    const persistence: PendingInvitePersistence = {
      async load(inviteCodeHash: string): Promise<PendingInviteRedemption | null> {
        const current = await loadBlindTokenVault(agent);
        const entry = current.pendingInviteRedemptions?.[inviteCodeHash] ?? null;
        if (!entry) return null;
        if (isPendingInviteRedemptionExpired(entry, nowMs)) {
          const nextPending = { ...current.pendingInviteRedemptions };
          delete nextPending[inviteCodeHash];
          await saveBlindTokenVault(agent, {
            ...current,
            pendingInviteRedemptions: Object.keys(nextPending).length > 0 ? nextPending : undefined,
          });
          return null;
        }
        return entry;
      },
      async save(record: PendingInviteRedemption): Promise<void> {
        const current = await loadBlindTokenVault(agent);
        const nextPending = {
          ...(current.pendingInviteRedemptions ?? {}),
          [record.inviteCodeHash]: record,
        };
        await saveBlindTokenVault(agent, {
          ...current,
          pendingInviteRedemptions: nextPending,
        });
      },
      async clear(inviteCodeHash: string): Promise<void> {
        const current = await loadBlindTokenVault(agent);
        if (!current.pendingInviteRedemptions?.[inviteCodeHash]) return;
        const nextPending = { ...current.pendingInviteRedemptions };
        delete nextPending[inviteCodeHash];
        await saveBlindTokenVault(agent, {
          ...current,
          pendingInviteRedemptions: Object.keys(nextPending).length > 0 ? nextPending : undefined,
        });
      },
    };

    const result = await claimTypedInvite({
      mintUrl,
      inviteCode: params.inviteCode,
      fetchFn: params.fetchFn,
      signal: params.signal,
      requireDwnOnly: true,
      persistence,
      keepPendingUntilCommitted: true,
      nowMs,
    });

    const latestVault = await loadBlindTokenVault(agent);
    const stored = enrichTokensWithConfig(result.tokens, result.config, new Date(nowMs).toISOString());
    const { updated, addedCount } = mergeServiceTokensIntoVault(latestVault, stored, mintUrl);

    // Atomically wipe persisted blinding state (`inv`) only AFTER unblinded tokens are saved.
    const nextPending = { ...(updated.pendingInviteRedemptions ?? {}) };
    delete nextPending[result.inviteCodeHash];
    const committed: BlindTokenVaultData = {
      ...updated,
      ...(Object.keys(nextPending).length > 0
        ? { pendingInviteRedemptions: nextPending }
        : { pendingInviteRedemptions: undefined }),
    };

    await saveBlindTokenVault(agent, committed);
    return {
      addedCount,
      tokens: stored,
      grants: result.grants,
      template: result.template,
      ...(result.label !== undefined ? { label: result.label } : {}),
      summary: summarizeBlindTokenVault(committed, nowMs),
    };
  });
}

export async function pruneExpiredServiceTokens(
  agent: BlindTokenVaultAgent,
  nowMs: number = Date.now(),
): Promise<BlindTokenVaultSummary> {
  if (!hasEncryptedSecrets(agent)) {
    throw new Error('Unlock your wallet before managing storage tokens');
  }
  return withVaultLock(agent, async () => {
    const vault = await loadBlindTokenVault(agent);
    const cleanedService: Record<string, StoredBlindToken[]> = {};
    for (const [aud, list] of Object.entries(vault.serviceTokens)) {
      const validList = list.filter((t) => !isTokenExpired(t, nowMs));
      if (validList.length > 0) {
        cleanedService[aud] = validList;
      }
    }
    const updated: BlindTokenVaultData = {
      ...vault,
      serviceTokens: cleanedService,
    };
    await saveBlindTokenVault(agent, updated);
    return summarizeBlindTokenVault(updated, nowMs);
  });
}

export async function markServiceTokensSpent(
  agent: BlindTokenVaultAgent,
  audience: string,
  spentTokens: readonly Pick<BlindToken, 'kid' | 'msg'>[],
): Promise<void> {
  const inFlight = getInFlightSet(agent);
  for (const token of spentTokens) {
    inFlight.delete(tokenIdentityKey(token));
  }

  if (!hasEncryptedSecrets(agent) || spentTokens.length === 0) {
    return;
  }

  const spentKeys = new Set(spentTokens.map(tokenIdentityKey));
  await withVaultLock(agent, async () => {
    const vault = await loadBlindTokenVault(agent);
    const existing = vault.serviceTokens[audience];
    if (!existing || existing.length === 0) {
      return;
    }
    const remaining = existing.filter((token) => !spentKeys.has(tokenIdentityKey(token)));
    const nextServiceTokens = { ...vault.serviceTokens };
    if (remaining.length > 0) {
      nextServiceTokens[audience] = remaining;
    } else {
      delete nextServiceTokens[audience];
    }
    await saveBlindTokenVault(agent, {
      ...vault,
      serviceTokens: nextServiceTokens,
    });
  });
}

/** Return normalized endpoints with a persisted, unexpired pending registration attempt reusable by `did`. */
export async function getReusablePendingRegistrationEndpoints(
  agent: BlindTokenVaultAgent | null | undefined,
  did: string,
  nowMs: number = Date.now(),
): Promise<Set<string>> {
  const endpoints = new Set<string>();
  if (!agent || !hasEncryptedSecrets(agent) || !did) return endpoints;
  try {
    const vault = await loadBlindTokenVault(agent);
    for (const attempt of vault.pendingRegistrations ?? []) {
      if (attempt.did !== did || attempt.tokenIds.length === 0) continue;
      const validKeys = new Set(
        (vault.serviceTokens[attempt.audience] ?? [])
          .filter((t) => !isTokenExpired(t, nowMs))
          .map(tokenIdentityKey),
      );
      if (attempt.tokenIds.every((id) => validKeys.has(id))) {
        endpoints.add(normalizeDwnEndpoint(attempt.endpoint));
      }
    }
  } catch { /* ignore */ }
  return endpoints;
}

/** Resolve and clear a persisted initial-registration pending record (spent or released). */
export async function finalizePendingRegistration(
  agent: BlindTokenVaultAgent,
  did: string,
  endpoint: string,
  outcome: 'spent' | 'release',
): Promise<boolean> {
  if (!hasEncryptedSecrets(agent)) return false;
  const normalized = normalizeDwnEndpoint(endpoint);
  const inFlight = getInFlightSet(agent);
  return withVaultLock(agent, async () => {
    const vault = await loadBlindTokenVault(agent);
    const matching = (vault.pendingRegistrations ?? []).filter((a) => a.did === did && a.endpoint === normalized);
    if (matching.length === 0) return false;
    const remainingPending = (vault.pendingRegistrations ?? []).filter((a) => !(a.did === did && a.endpoint === normalized));
    const nextServiceTokens = { ...vault.serviceTokens };
    for (const attempt of matching) {
      const idSet = new Set(attempt.tokenIds);
      for (const id of idSet) inFlight.delete(id);
      if (outcome === 'spent') {
        const bucket = nextServiceTokens[attempt.audience];
        if (bucket) {
          const kept = bucket.filter((t) => !idSet.has(tokenIdentityKey(t)));
          if (kept.length > 0) nextServiceTokens[attempt.audience] = kept;
          else delete nextServiceTokens[attempt.audience];
        }
      }
    }
    await saveBlindTokenVault(agent, {
      ...vault,
      serviceTokens: nextServiceTokens,
      ...(remainingPending.length > 0 ? { pendingRegistrations: remainingPending } : { pendingRegistrations: undefined }),
    });
    return true;
  });
}

/**
 * Prepare a typed DWN storage token for initial tenant registration and persist a minimal
 * pending record BEFORE `POST /registration` so ambiguous responses reconcile across reloads.
 * Reuses persisted tokens when retrying an unresolved unregistered attempt.
 */
export async function prepareRegistrationAttemptTokens(
  agent: BlindTokenVaultAgent,
  params: {
    did: string;
    endpoint: string;
    descriptor: ServerBlindTokenDescriptor;
    preferredUnit?: string;
    strictUnit?: boolean;
    nowMs?: number;
  },
): Promise<{
  tokens: StoredBlindToken[];
  releaseInFlight: () => void;
}> {
  const normalized = normalizeDwnEndpoint(params.endpoint);
  const nowMs = params.nowMs ?? Date.now();
  const inFlight = getInFlightSet(agent);

  const selected = await withVaultLock(agent, async () => {
    const vault = await loadBlindTokenVault(agent);

    // 1. Reuse persisted pending tokens for this exact (did, endpoint) if still valid.
    const pending = (vault.pendingRegistrations ?? []).find((a) => a.did === params.did && a.endpoint === normalized);
    if (pending) {
      const bucket = vault.serviceTokens[pending.audience] ?? [];
      const byKey = new Map(bucket.filter((t) => !isTokenExpired(t, nowMs)).map((t) => [tokenIdentityKey(t), t]));
      const matched = pending.tokenIds.map((id) => byKey.get(id)).filter((t): t is StoredBlindToken => Boolean(t));
      if (matched.length === pending.tokenIds.length && matched.length > 0) {
        for (const t of matched) inFlight.add(tokenIdentityKey(t));
        return matched;
      }
      const remainingPending = (vault.pendingRegistrations ?? []).filter((a) => a !== pending);
      await saveBlindTokenVault(agent, {
        ...vault,
        ...(remainingPending.length > 0 ? { pendingRegistrations: remainingPending } : { pendingRegistrations: undefined }),
      });
    }

    // 2. Select directly from held typed DWN tokens in vault.serviceTokens.
    const pendingIds = getPendingTokenIds(vault);
    const excluded = new Set<string>([...inFlight, ...pendingIds]);
    const bucket = vault.serviceTokens[params.descriptor.audience] ?? [];
    const preferredUnit = params.preferredUnit ?? preferredStorageUnitForDid(params.did, agent.agentDid?.uri);
    const strictUnit = params.strictUnit ?? true;
    const chosen = selectBestHeldToken(bucket, params.descriptor, {
      preferredUnit,
      strictUnit,
      nowMs,
      excludedKeys: excluded,
    });

    if (!chosen) {
      throw new InsufficientStorageTokensError(
        `Storage tokens are required to register with ${normalized}. Open Settings -> Storage to redeem a storage invite code.`,
        params.descriptor.audience,
      );
    }

    const tokenKey = tokenIdentityKey(chosen.token);
    const nextPending = [
      ...(vault.pendingRegistrations ?? []).filter((a) => !(a.did === params.did && a.endpoint === normalized)),
      {
        did: params.did,
        endpoint: normalized,
        audience: params.descriptor.audience,
        tokenIds: [tokenKey],
        createdAt: new Date(nowMs).toISOString(),
      },
    ];
    await saveBlindTokenVault(agent, { ...vault, pendingRegistrations: nextPending });
    inFlight.add(tokenKey);
    return [chosen.token];
  });

  return {
    tokens: selected,
    releaseInFlight: () => {
      for (const t of selected) inFlight.delete(tokenIdentityKey(t));
    },
  };
}

/**
 * Redeem a held typed DWN storage token directly against `POST /registration`
 * (works for both new leases and stacking additive leases on already-registered tenants).
 */
export async function redeemStorageTokenForDid(
  agent: BlindTokenVaultAgent,
  params: {
    did: string;
    endpoint: string;
    descriptor: ServerBlindTokenDescriptor;
    preferredUnit?: string;
    strictUnit?: boolean;
    fetchFn?: typeof fetch;
    signal?: AbortSignal;
    nowMs?: number;
  },
): Promise<{
  registration: DwnRegistrationBlindTokenResult;
  unit: string;
  grantedBytes: number;
  durationSeconds: number;
}> {
  if (!hasEncryptedSecrets(agent)) {
    throw new Error('Encrypted agent secrets store is unavailable');
  }
  const normalized = normalizeDwnEndpoint(params.endpoint);
  const expectedHosts = KNOWN_BLIND_TOKEN_AUDIENCE_HOSTS[params.descriptor.audience.trim().toLowerCase()];
  if (expectedHosts && !isBlindTokenAudienceAllowedForEndpoint(params.descriptor.audience, normalized)) {
    throw new Error(
      `Endpoint ${formatEndpointHost(normalized)} is not authorized for blind-token audience ${params.descriptor.audience} (expected ${expectedHosts.join(', ')}).`,
    );
  }
  const nowMs = params.nowMs ?? Date.now();
  const reusablePending = await getReusablePendingRegistrationEndpoints(agent, params.did, nowMs);
  if (reusablePending.has(normalized)) {
    throw new PendingRegistrationAttemptError(
      `Initial registration for ${normalized} is still pending. Resume registration to reconcile or resend your reserved storage token before adding another lease.`,
    );
  }

  const registrationUrl = resolveSameOriginEndpointUrl(
    params.endpoint,
    params.descriptor.registrationUrl,
    '/registration',
    'registrationUrl',
  );
  const fetchFn = params.fetchFn ?? fetch;
  const inFlight = getInFlightSet(agent);
  const triedKeys = new Set<string>();
  let attemptedTokens = 0;
  let lastPermanentError: unknown = null;

  while (attemptedTokens < MAX_TOKENS_PER_ATTEMPT) {
    const chosen = await withVaultLock(agent, async () => {
      const vault = await loadBlindTokenVault(agent);
      const pendingIds = getPendingTokenIds(vault);
      const excluded = new Set<string>([...inFlight, ...pendingIds, ...triedKeys]);
      const bucket = vault.serviceTokens[params.descriptor.audience] ?? [];
      const preferredUnit = params.preferredUnit ?? preferredStorageUnitForDid(params.did, agent.agentDid?.uri);
      const strictUnit = params.strictUnit ?? true;
      const match = selectBestHeldToken(bucket, params.descriptor, {
        preferredUnit,
        strictUnit,
        nowMs,
        excludedKeys: excluded,
      });
      if (!match) {
        return null;
      }
      const key = tokenIdentityKey(match.token);
      inFlight.add(key);
      triedKeys.add(key);
      return match;
    });

    if (!chosen) {
      if (lastPermanentError) {
        throw lastPermanentError;
      }
      throw new InsufficientStorageTokensError(
        `No matching storage token held for ${normalized}. Redeem a storage invite first.`,
        params.descriptor.audience,
      );
    }
    attemptedTokens += 1;

    try {
      const registration = await postBlindTokenRegistration({
        registrationUrl,
        did: params.did,
        blindTokens: [{ kid: chosen.token.kid, msg: chosen.token.msg, sig: chosen.token.sig }],
        fetchFn,
        signal: params.signal,
      });

      await markServiceTokensSpent(agent, params.descriptor.audience, [chosen.token]);

      return {
        registration,
        unit: chosen.unit,
        grantedBytes: registration.grantedBytes ?? chosen.bytes,
        durationSeconds: chosen.durationSeconds,
      };
    } catch (error) {
      // On definitive 409 TokenAlreadySpent during an existing-tenant top-up,
      // STOP immediately: remove ONLY that spent token and never auto-spend a
      // second held token (a prior dropped response may already have applied it).
      if (isTokenAlreadySpentError(error)) {
        await markServiceTokensSpent(agent, params.descriptor.audience, [chosen.token]);
        throw new TokenAlreadySpentTopUpError(error instanceof BlindTokenHttpError ? error : undefined);
      }

      // Bounded fall-through (capped at MAX_TOKENS_PER_ATTEMPT) strictly for
      // non-spent token-intrinsic rejections (InvalidSignature, TokenExpired,
      // ExpiredToken, MalformedToken, InvalidKeyId). Transient 5xx/429/network
      // errors and temporary 409 TokenReservationPending retain the token.
      if (isPermanentTokenRejectionError(error)) {
        await markServiceTokensSpent(agent, params.descriptor.audience, [chosen.token]);
        lastPermanentError = error;
        continue;
      }
      inFlight.delete(tokenIdentityKey(chosen.token));
      throw error;
    }
  }

  throw lastPermanentError ?? new InsufficientStorageTokensError(
    `No matching storage token held for ${normalized}. Redeem a storage invite first.`,
    params.descriptor.audience,
  );
}
