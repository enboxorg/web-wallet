import {
  assertStorageUnitAllowedForDid,
  type BlindToken,
  type DidPopAgentLike,
  type DwnRegistrationBlindTokenResult,
  fetchEndpointBlindTokenInfo,
  getCanonicalAudienceForEndpoint,
  getRequiredStorageUnitForDid,
  type InviteGrantSpec,
  isCanonicalEndpointAudienceMatch,
  isTokenAlreadySpentError,
  type MintConfigDocument,
  parseKeyId,
  postBlindTokenRegistration,
  redeemStorageGrantFromMint,
  resolveSameOriginEndpointUrl,
  type SerializedPreparedBlindState,
  type ServerBlindTokenDescriptor,
  STORAGE_UNIT_AGENT,
  STORAGE_UNIT_PRIMARY,
} from '@/lib/blind-tokens';
import { normalizeDwnEndpoint } from '@/lib/dwn-endpoints';

export const BLIND_TOKENS_SECRET_KEY = 'enbox:blind-tokens:v2';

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
  aud: string;
  unit: string;
  addedAt: string;
  notAfter?: string;
  redeemBefore?: string;
  targetDid?: string;
}

export interface PendingRedeemRecord { key: string; requestId: string; prepared: SerializedPreparedBlindState[]; expiresAt: string; targetOwnerDid?: string; }

export interface BlindTokenVaultData {
  version: 2;
  tokens: StoredBlindToken[];
  pendingRegistrations?: PendingRegistrationAttempt[];
  pendingRedeem?: PendingRedeemRecord;
}

export interface BlindTokenVaultSummary {
  totalTokens: number;
  expiredTokenCount: number;
  byAudience: Record<string, Record<string, number>>;
  pendingHandoffId?: string;
}

export interface BlindTokenVaultAgent extends DidPopAgentLike {
  secrets?: {
    get(key: string): Promise<Uint8Array | undefined>;
    put(key: string, value: Uint8Array): Promise<void>;
  };
  sync?: {
    refreshIdentityRouting?: (did: string) => Promise<unknown>;
  };
}

export interface DepositTargetsResult {
  deposited: Array<{
    endpoint: string;
    did: string;
    unit: string;
    count: number;
    registration: DwnRegistrationBlindTokenResult;
  }>;
  alreadySpent: number;
  failed: Array<{ endpoint: string; did: string; unit: string; error: string }>;
  remainingTokens: number;
}

const PENDING_REDEEM_TTL_MS = 10 * 60 * 1000;
const vaultLocks = new WeakMap<object, Promise<unknown>>();
const inFlightTokens = new WeakMap<object, Set<string>>();

async function pendingRedeemKey(params: { code: string } | { handoffId: string }): Promise<string> {
  if ('handoffId' in params) return `handoff:${params.handoffId.trim()}`;
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(params.code.trim())));
  return `code:${Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

export function tokenIdentityKey(token: Pick<BlindToken, 'kid' | 'msg'>): string {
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
  vaultLocks.set(agent, next.then(() => undefined, () => undefined));
  return next;
}

function hasEncryptedSecrets(agent: BlindTokenVaultAgent | null | undefined): boolean {
  return typeof agent?.secrets?.get === 'function' && typeof agent?.secrets?.put === 'function';
}

function createEmptyVault(): BlindTokenVaultData {
  return { version: 2, tokens: [] };
}

function isTokenExpired(token: Pick<StoredBlindToken, 'redeemBefore'>, nowMs: number): boolean {
  if (!token.redeemBefore) return false;
  const expiresMs = Date.parse(token.redeemBefore);
  return Number.isFinite(expiresMs) && expiresMs <= nowMs;
}

function getPendingTokenIds(vault: BlindTokenVaultData): Set<string> {
  const ids = new Set<string>();
  for (const attempt of vault.pendingRegistrations ?? []) {
    for (const id of attempt.tokenIds) ids.add(id);
  }
  return ids;
}

function normalizeStoredToken(raw: unknown): StoredBlindToken | null {
  if (!raw || typeof raw !== 'object') return null;
  const c = raw as Partial<StoredBlindToken>;
  if (typeof c.kid !== 'string' || typeof c.msg !== 'string' || typeof c.sig !== 'string') return null;
  const parsed = parseKeyId(c.kid);
  const aud = typeof c.aud === 'string' && c.aud ? c.aud : parsed?.aud;
  const unit = typeof c.unit === 'string' && c.unit ? c.unit : parsed?.unit;
  if (!aud || !unit) return null;
  return {
    kid: c.kid,
    msg: c.msg,
    sig: c.sig,
    aud,
    unit,
    addedAt: typeof c.addedAt === 'string' ? c.addedAt : new Date().toISOString(),
    ...(typeof c.notAfter === 'string' ? { notAfter: c.notAfter } : {}),
    ...(typeof c.redeemBefore === 'string' ? { redeemBefore: c.redeemBefore } : {}),
    ...(typeof c.targetDid === 'string' && c.targetDid ? { targetDid: c.targetDid } : {}),
  };
}

function normalizePendingRedeem(raw: unknown): PendingRedeemRecord | null {
  const c = raw && typeof raw === 'object' ? (raw as Partial<PendingRedeemRecord>) : null;
  if (typeof c?.key !== 'string' || !c.key || typeof c.requestId !== 'string' || !c.requestId
    || typeof c.expiresAt !== 'string' || !Number.isFinite(Date.parse(c.expiresAt)) || !Array.isArray(c.prepared)) return null;
  const prepared = c.prepared.filter((i): i is SerializedPreparedBlindState =>
    Boolean(i && [i.kid, i.preparedMsg, i.blindedMsg, i.inv].every((v) => typeof v === 'string' && v.length > 0)),
  );
  return prepared.length > 0 ? {
    key: c.key, requestId: c.requestId, prepared, expiresAt: c.expiresAt,
    ...(typeof c.targetOwnerDid === 'string' && c.targetOwnerDid ? { targetOwnerDid: c.targetOwnerDid } : {}),
  } : null;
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

function parseVaultBytes(bytes: Uint8Array | undefined): BlindTokenVaultData {
  if (!bytes || bytes.byteLength === 0) return createEmptyVault();
  const parsed = JSON.parse(new TextDecoder().decode(bytes)) as Partial<BlindTokenVaultData>;
  if (parsed.version !== 2) return createEmptyVault();
  const tokens = Array.isArray(parsed.tokens)
    ? parsed.tokens.map(normalizeStoredToken).filter((t): t is StoredBlindToken => t !== null)
    : [];
  const pendingRegistrations = Array.isArray(parsed.pendingRegistrations)
    ? parsed.pendingRegistrations.map(normalizePendingAttempt).filter((a): a is PendingRegistrationAttempt => a !== null)
    : [];
  const pendingRedeem = normalizePendingRedeem(parsed.pendingRedeem);
  return {
    version: 2, tokens,
    ...(pendingRegistrations.length > 0 ? { pendingRegistrations } : {}),
    ...(pendingRedeem ? { pendingRedeem } : {}),
  };
}

function enrichTokensWithConfig(
  tokens: readonly BlindToken[],
  config: MintConfigDocument,
  addedAt: string = new Date().toISOString(),
): StoredBlindToken[] {
  const keyMap = new Map(config.keys.map((k) => [k.kid, k]));
  return tokens.map((token) => {
    const parsed = parseKeyId(token.kid);
    const keyMeta = keyMap.get(token.kid);
    if (!parsed) throw new Error(`Invalid token key ID: ${token.kid}`);
    return {
      ...token,
      aud: parsed.aud,
      unit: parsed.unit,
      addedAt,
      ...(keyMeta ? { notAfter: keyMeta.notAfter, redeemBefore: keyMeta.redeemBefore } : {}),
    };
  });
}

export async function loadBlindTokenVault(agent: BlindTokenVaultAgent): Promise<BlindTokenVaultData> {
  if (!hasEncryptedSecrets(agent)) return createEmptyVault();
  return parseVaultBytes(await agent.secrets!.get(BLIND_TOKENS_SECRET_KEY));
}

export async function saveBlindTokenVault(
  agent: BlindTokenVaultAgent,
  vault: BlindTokenVaultData,
): Promise<void> {
  if (!hasEncryptedSecrets(agent)) {
    throw new Error('Encrypted agent secrets store is unavailable for storage tokens');
  }
  await agent.secrets!.put(BLIND_TOKENS_SECRET_KEY, new TextEncoder().encode(JSON.stringify(vault)));
}

export function summarizeBlindTokenVault(
  vault: BlindTokenVaultData,
  nowMs: number = Date.now(),
  targetDids?: readonly string[],
): BlindTokenVaultSummary {
  const pendingIds = getPendingTokenIds(vault);
  const byAudience: Record<string, Record<string, number>> = {};
  let totalTokens = 0;
  let expiredTokenCount = 0;

  for (const token of vault.tokens) {
    if (isTokenExpired(token, nowMs)) {
      expiredTokenCount += 1;
      continue;
    }
    if (pendingIds.has(tokenIdentityKey(token))) continue;
    if (targetDids && token.targetDid && !targetDids.includes(token.targetDid)) continue;
    totalTokens += 1;
    byAudience[token.aud] ??= {};
    byAudience[token.aud]![token.unit] = (byAudience[token.aud]![token.unit] ?? 0) + 1;
  }
  const pr = vault.pendingRedeem;
  const pendingHandoffId = pr && pr.key.startsWith('handoff:') && Date.parse(pr.expiresAt) > nowMs
    && (!targetDids || !pr.targetOwnerDid || targetDids.includes(pr.targetOwnerDid))
    ? pr.key.slice('handoff:'.length)
    : undefined;
  return { totalTokens, expiredTokenCount, byAudience, ...(pendingHandoffId ? { pendingHandoffId } : {}) };
}

export async function getVaultSummary(
  agent: BlindTokenVaultAgent,
  nowMs: number = Date.now(),
  targetDids?: readonly string[],
): Promise<BlindTokenVaultSummary> {
  return summarizeBlindTokenVault(await loadBlindTokenVault(agent), nowMs, targetDids);
}

export async function redeemStorageGrant(
  agent: BlindTokenVaultAgent,
  params: ({ code: string } | { handoffId: string }) & {
    grants?: readonly InviteGrantSpec[]; requestId?: string; config?: MintConfigDocument;
    ownerDid?: string; fetchFn?: typeof fetch; signal?: AbortSignal; nowMs?: number;
  },
): Promise<{ tokens: StoredBlindToken[]; grants: InviteGrantSpec[]; summary: BlindTokenVaultSummary }> {
  if (!hasEncryptedSecrets(agent)) throw new Error('Unlock your wallet before redeeming a storage grant.');
  const nowMs = params.nowMs ?? Date.now();
  const key = await pendingRedeemKey(params);
  const targetOwnerDid = params.ownerDid && params.ownerDid !== agent.agentDid?.uri ? params.ownerDid : undefined;
  const existing = (await loadBlindTokenVault(agent)).pendingRedeem;
  const reusable = existing && existing.key === key && Date.parse(existing.expiresAt) > nowMs ? existing : undefined;
  let activeRequestId = reusable?.requestId;

  const redeemed = await redeemStorageGrantFromMint({
    ...params,
    ...(reusable ? { prepared: reusable.prepared, requestId: reusable.requestId } : {}),
    onPrepared: async (prepared, requestId) => {
      activeRequestId = requestId;
      const pendingRedeem: PendingRedeemRecord = {
        key, requestId, prepared, expiresAt: new Date(nowMs + PENDING_REDEEM_TTL_MS).toISOString(),
        ...(targetOwnerDid ? { targetOwnerDid } : {}),
      };
      await withVaultLock(agent, async () => saveBlindTokenVault(agent, { ...(await loadBlindTokenVault(agent)), version: 2, pendingRedeem }));
    },
    onRedeemHttpError: async (err) => {
      if (err.status < 400 || err.status >= 500 || err.status === 429) return;
      await withVaultLock(agent, async () => {
        const { pendingRedeem, ...rest } = await loadBlindTokenVault(agent);
        if (pendingRedeem?.requestId === activeRequestId) await saveBlindTokenVault(agent, { ...rest, version: 2 });
      });
    },
  });
  const enriched = enrichTokensWithConfig(redeemed.tokens, redeemed.config);

  const summary = await withVaultLock(agent, async () => {
    const vault = await loadBlindTokenVault(agent);
    const existingKeys = new Set(vault.tokens.map(tokenIdentityKey));
    const { pendingRedeem: cur, ...rest } = vault;
    const nextVault: BlindTokenVaultData = {
      ...rest, version: 2,
      tokens: [...vault.tokens, ...enriched.filter((t) => !existingKeys.has(tokenIdentityKey(t)))],
      ...(cur && cur.requestId !== activeRequestId ? { pendingRedeem: cur } : {}),
    };
    await saveBlindTokenVault(agent, nextVault);
    return summarizeBlindTokenVault(nextVault, nowMs);
  });
  return { tokens: enriched, grants: redeemed.grants, summary };
}

async function tagTokensTargetDid(
  agent: BlindTokenVaultAgent,
  resolveDid: (token: StoredBlindToken, pendingIds: Set<string>) => string | undefined,
): Promise<void> {
  if (!hasEncryptedSecrets(agent)) return;
  await withVaultLock(agent, async () => {
    const vault = await loadBlindTokenVault(agent);
    const pendingIds = getPendingTokenIds(vault);
    let changed = false;
    const tokens = vault.tokens.map((t) => {
      const next = resolveDid(t, pendingIds);
      return next && t.targetDid !== next ? ((changed = true), { ...t, targetDid: next }) : t;
    });
    if (changed) await saveBlindTokenVault(agent, { ...vault, tokens });
  });
}

/** Check vault storage tokens and redeem `inviteCode` only when a blind-token shortfall remains. */
export async function removeVaultTokens(
  agent: BlindTokenVaultAgent,
  tokensToRemove: readonly Pick<BlindToken, 'kid' | 'msg'>[],
): Promise<void> {
  const inFlight = getInFlightSet(agent);
  for (const token of tokensToRemove) inFlight.delete(tokenIdentityKey(token));
  if (!hasEncryptedSecrets(agent) || tokensToRemove.length === 0) return;

  const removeKeys = new Set(tokensToRemove.map(tokenIdentityKey));
  await withVaultLock(agent, async () => {
    const vault = await loadBlindTokenVault(agent);
    const remaining = vault.tokens.filter((t) => !removeKeys.has(tokenIdentityKey(t)));
    if (remaining.length !== vault.tokens.length) {
      await saveBlindTokenVault(agent, { ...vault, tokens: remaining });
    }
  });
}

/**
 * Deposit matching unspent tokens from the vault across canonical DWN endpoints:
 * - `storage-1gb-1yr` ONLY to `ownerDid` (`ownerDid !== agentDid`)
 * - `storage-50mb-1yr` ONLY to `agentDid`
 * - `409 TokenAlreadySpent` removes the token from the vault and stops retrying it.
 */
export async function depositStoredTokensForTargets(
  agent: BlindTokenVaultAgent,
  params: {
    ownerDid?: string;
    agentDid?: string;
    endpoints: readonly string[];
    tokenIds?: readonly string[];
    descriptorsByEndpoint?: Readonly<Record<string, ServerBlindTokenDescriptor>>;
    fetchFn?: typeof fetch;
    signal?: AbortSignal;
    nowMs?: number;
  },
): Promise<DepositTargetsResult> {
  const deposited: DepositTargetsResult['deposited'] = [];
  const failed: DepositTargetsResult['failed'] = [];
  let alreadySpent = 0;
  const nowMs = params.nowMs ?? Date.now();
  const agentDid = params.agentDid ?? agent.agentDid?.uri;
  const ownerDid = params.ownerDid && params.ownerDid !== agentDid ? params.ownerDid : undefined;
  const allowedIds = params.tokenIds !== undefined ? new Set(params.tokenIds) : null;
  const inFlight = getInFlightSet(agent);

  const normalizedEndpoints = [...new Set(params.endpoints.map(normalizeDwnEndpoint))];
  const refreshedDids = new Set<string>();

  for (const endpoint of normalizedEndpoints) {
    let descriptor = params.descriptorsByEndpoint?.[endpoint];
    if (!descriptor) {
      try {
        const info = await fetchEndpointBlindTokenInfo(endpoint, {
          fetchFn: params.fetchFn,
          signal: params.signal,
        });
        descriptor = info.blindToken;
      } catch (err) {
        const failedAud = getCanonicalAudienceForEndpoint(endpoint);
        if (failedAud) {
          await tagTokensTargetDid(agent, (t, pendingIds) => {
            const k = tokenIdentityKey(t);
            if (t.aud !== failedAud || t.targetDid || isTokenExpired(t, nowMs) || pendingIds.has(k) || inFlight.has(k) || (allowedIds && !allowedIds.has(k))) return undefined;
            return t.unit === STORAGE_UNIT_PRIMARY ? ownerDid : t.unit === STORAGE_UNIT_AGENT ? agentDid : undefined;
          }).catch(() => undefined);
        }
        failed.push({
          endpoint,
          did: ownerDid ?? agentDid ?? '',
          unit: '',
          error: err instanceof Error ? err.message : `Unable to reach ${endpoint}`,
        });
        continue;
      }
    }
    if (!descriptor || !isCanonicalEndpointAudienceMatch(endpoint, descriptor.audience)) continue;

    const registrationUrl = resolveSameOriginEndpointUrl(
      endpoint,
      descriptor.registrationUrl,
      '/registration',
      'registrationUrl',
    );

    const targets: Array<{ did: string; unit: string }> = [];
    if (ownerDid) targets.push({ did: ownerDid, unit: STORAGE_UNIT_PRIMARY });
    if (agentDid) targets.push({ did: agentDid, unit: STORAGE_UNIT_AGENT });

    for (const { did, unit } of targets) {
      assertStorageUnitAllowedForDid(unit, did, agentDid);

      const claimed = await withVaultLock(agent, async () => {
        const vault = await loadBlindTokenVault(agent);
        const pendingIds = getPendingTokenIds(vault);
        const matches = vault.tokens.filter((t) => {
          const key = tokenIdentityKey(t);
          return (
            t.aud === descriptor!.audience && t.unit === unit
            && (!allowedIds || allowedIds.has(key)) && (!t.targetDid || t.targetDid === did)
            && !isTokenExpired(t, nowMs) && !pendingIds.has(key) && !inFlight.has(key)
          );
        });
        for (const token of matches) inFlight.add(tokenIdentityKey(token));
        return matches;
      });
      if (claimed.length === 0) continue;

      // Deposit one token at a time so an already-spent token never poisons a valid sibling token.
      for (const token of claimed) {
        try {
          const registration = await postBlindTokenRegistration({
            registrationUrl,
            did,
            blindTokens: [{ kid: token.kid, msg: token.msg, sig: token.sig }],
            fetchFn: params.fetchFn,
            signal: params.signal,
          });
          await removeVaultTokens(agent, [token]);
          deposited.push({ endpoint, did, unit, count: 1, registration });
          refreshedDids.add(did);
        } catch (err) {
          if (isTokenAlreadySpentError(err)) {
            await removeVaultTokens(agent, [token]);
            alreadySpent += 1;
          } else {
            const failedKey = tokenIdentityKey(token);
            try { await tagTokensTargetDid(agent, (t) => (tokenIdentityKey(t) === failedKey ? did : undefined)); }
            finally { inFlight.delete(failedKey); }
            failed.push({
              endpoint,
              did,
              unit,
              error: err instanceof Error ? err.message : 'Storage deposit failed',
            });
          }
        }
      }
    }
  }

  for (const did of refreshedDids) {
    await agent.sync?.refreshIdentityRouting?.(did).catch(() => undefined);
  }

  const remainingSummary = await getVaultSummary(agent, nowMs);
  return { deposited, alreadySpent, failed, remainingTokens: remainingSummary.totalTokens };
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
    const validKeys = new Set(vault.tokens.filter((t) => !isTokenExpired(t, nowMs)).map(tokenIdentityKey));
    for (const attempt of vault.pendingRegistrations ?? []) {
      if (attempt.did === did && attempt.tokenIds.length > 0 && attempt.tokenIds.every((id) => validKeys.has(id))) {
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
    const spentIds = new Set<string>();
    for (const attempt of matching) {
      for (const id of attempt.tokenIds) {
        inFlight.delete(id);
        if (outcome === 'spent') spentIds.add(id);
      }
    }
    const nextTokens = spentIds.size > 0
      ? vault.tokens.filter((t) => !spentIds.has(tokenIdentityKey(t)))
      : vault.tokens;
    const { pendingRegistrations: _pending, ...rest } = vault;
    await saveBlindTokenVault(agent, {
      ...rest, version: 2, tokens: nextTokens,
      ...(remainingPending.length > 0 ? { pendingRegistrations: remainingPending } : {}),
    });
    return true;
  });
}

/**
 * Prepare a single role-bound storage token for initial tenant registration and persist
 * a pending record BEFORE `POST /registration` so ambiguous responses reconcile cleanly.
 */
export async function prepareRegistrationAttemptTokens(
  agent: BlindTokenVaultAgent,
  params: {
    did: string;
    endpoint: string;
    descriptor: ServerBlindTokenDescriptor;
    nowMs?: number;
  },
): Promise<{ tokens: StoredBlindToken[]; releaseInFlight: () => void }> {
  const normalized = normalizeDwnEndpoint(params.endpoint);
  if (!isCanonicalEndpointAudienceMatch(normalized, params.descriptor.audience)) {
    throw new Error(`Endpoint ${normalized} does not match canonical storage audience ${params.descriptor.audience}.`);
  }
  const requiredUnit = getRequiredStorageUnitForDid(params.did, agent.agentDid?.uri);
  assertStorageUnitAllowedForDid(requiredUnit, params.did, agent.agentDid?.uri);

  const nowMs = params.nowMs ?? Date.now();
  const inFlight = getInFlightSet(agent);

  const tokens = await withVaultLock(agent, async () => {
    const vault = await loadBlindTokenVault(agent);
    const byKey = new Map(vault.tokens.filter((t) => !isTokenExpired(t, nowMs)).map((t) => [tokenIdentityKey(t), t]));

    // 1. Reuse an existing pending attempt for this exact (did, endpoint) if still valid.
    const existingPending = (vault.pendingRegistrations ?? []).find(
      (a) => a.did === params.did && a.endpoint === normalized,
    );
    if (existingPending) {
      const matched = existingPending.tokenIds
        .map((id) => byKey.get(id))
        .filter((t): t is StoredBlindToken => Boolean(t && t.aud === params.descriptor.audience && t.unit === requiredUnit));
      if (matched.length === existingPending.tokenIds.length && matched.length > 0) {
        for (const t of matched) inFlight.add(tokenIdentityKey(t));
        return matched;
      }
    }

    // 2. Otherwise select 1 unspent, non-pending, non-in-flight token matching (audience, requiredUnit).
    const pendingIds = getPendingTokenIds(vault);
    const candidate = vault.tokens.find((t) => {
      const key = tokenIdentityKey(t);
      return (
        t.aud === params.descriptor.audience && t.unit === requiredUnit
        && (!t.targetDid || t.targetDid === params.did)
        && !isTokenExpired(t, nowMs) && !pendingIds.has(key) && !inFlight.has(key)
      );
    });
    if (!candidate) {
      throw new Error(
        `A storage grant is required to register with ${normalized}. Open Settings -> Storage to redeem an invite code.`,
      );
    }

    const tokenId = tokenIdentityKey(candidate);
    const nextPending: PendingRegistrationAttempt[] = [
      ...(vault.pendingRegistrations ?? []).filter((a) => !(a.did === params.did && a.endpoint === normalized)),
      {
        did: params.did,
        endpoint: normalized,
        audience: params.descriptor.audience,
        tokenIds: [tokenId],
        createdAt: new Date(nowMs).toISOString(),
      },
    ];
    await saveBlindTokenVault(agent, { ...vault, version: 2, tokens: vault.tokens, pendingRegistrations: nextPending });
    inFlight.add(tokenId);
    return [candidate];
  });

  return {
    tokens,
    releaseInFlight: () => {
      for (const token of tokens) inFlight.delete(tokenIdentityKey(token));
    },
  };
}
