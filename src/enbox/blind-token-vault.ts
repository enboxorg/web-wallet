import {
  type BlindToken,
  BlindTokenHttpError,
  chooseStorageUnit,
  claimInvite,
  decomposeCredits,
  DEFAULT_MINT_URL,
  type DidPopAgentLike,
  type DwnRegistrationBlindTokenResult,
  exchangeTokens,
  fetchMintConfig,
  InsufficientCreditsError,
  isMintAcceptedByDescriptor,
  MAX_EXCHANGE_INPUTS,
  type MintConfigDocument,
  parseKeyId,
  postBlindTokenRegistration,
  resolveMintUrl,
  resolveSameOriginEndpointUrl,
  selectMintInputs,
  type ServerBlindTokenDescriptor,
  validateBlindTokenServiceUrl,
} from '@/lib/blind-tokens';

import { normalizeDwnEndpoint } from '@/lib/dwn-endpoints';

export const BLIND_TOKENS_SECRET_KEY = 'enbox:blind-tokens:v1';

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
  credits: number;
  addedAt: string;
  notAfter?: string;
  redeemBefore?: string;
}

export interface BlindTokenVaultData {
  version: 1;
  mintUrl: string;
  mintCredits: StoredBlindToken[];
  serviceTokens: Record<string, StoredBlindToken[]>;
  pendingRegistrations?: PendingRegistrationAttempt[];
}

export interface VaultDenominationSummary {
  unit: string;
  count: number;
  creditsPerToken: number;
  totalCredits: number;
}

export interface BlindTokenVaultSummary {
  mintUrl: string;
  totalCredits: number;
  mintTokenCount: number;
  expiredMintTokenCount: number;
  denominations: VaultDenominationSummary[];
  serviceTokenCounts: Record<string, { count: number; totalCredits: number }>;
  serviceTokensByUnit?: Record<string, Record<string, number>>;
  totalServiceTokenCount: number;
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
    version: 1,
    mintUrl: resolveMintUrl(undefined, mintUrl),
    mintCredits: [],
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
    typeof candidate.sig !== 'string' ||
    typeof candidate.credits !== 'number' ||
    !Number.isFinite(candidate.credits) ||
    candidate.credits <= 0
  ) {
    return null;
  }
  return {
    kid: candidate.kid,
    msg: candidate.msg,
    sig: candidate.sig,
    credits: candidate.credits,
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

function parseVaultBytes(bytes: Uint8Array | undefined): BlindTokenVaultData {
  if (!bytes || bytes.byteLength === 0) {
    return createEmptyVault();
  }
  const decoded = new TextDecoder().decode(bytes);
  const parsed = JSON.parse(decoded) as Partial<BlindTokenVaultData>;
  if (parsed.version !== 1) {
    throw new Error(`Unsupported blind-token vault version: ${String(parsed.version)}`);
  }
  const mintCredits = Array.isArray(parsed.mintCredits)
    ? parsed.mintCredits.map(normalizeStoredToken).filter((t): t is StoredBlindToken => t !== null)
    : [];

  const serviceTokens: Record<string, StoredBlindToken[]> = {};
  if (parsed.serviceTokens && typeof parsed.serviceTokens === 'object') {
    for (const [aud, list] of Object.entries(parsed.serviceTokens)) {
      if (!Array.isArray(list)) continue;
      const validList = list.map(normalizeStoredToken).filter((t): t is StoredBlindToken => t !== null);
      if (validList.length > 0) {
        serviceTokens[aud] = validList;
      }
    }
  }

  const pendingRegistrations = Array.isArray(parsed.pendingRegistrations)
    ? parsed.pendingRegistrations.map(normalizePendingAttempt).filter((a): a is PendingRegistrationAttempt => a !== null)
    : [];

  let mintUrl = DEFAULT_MINT_URL;
  if (typeof parsed.mintUrl === 'string' && parsed.mintUrl.trim().length > 0) {
    try {
      mintUrl = resolveMintUrl(undefined, parsed.mintUrl);
    } catch {
      mintUrl = DEFAULT_MINT_URL;
    }
  }

  return {
    version: 1,
    mintUrl,
    mintCredits,
    serviceTokens,
    ...(pendingRegistrations.length > 0 ? { pendingRegistrations } : {}),
  };
}

function enrichTokensWithConfig(
  tokens: readonly BlindToken[],
  config: MintConfigDocument,
  addedAt: string = new Date().toISOString(),
): StoredBlindToken[] {
  const keyMap = new Map(config.keys.map((k) => [k.kid, k]));
  const denomMap = new Map(config.mintDenominations.map((d) => [d.unit, d.credits]));
  const tariffMap = new Map(config.tariffs.map((t) => [`${t.aud}:${t.unit}`, t.credits]));

  return tokens.map((token) => {
    const parsed = parseKeyId(token.kid);
    const keyMeta = keyMap.get(token.kid);
    const credits =
      parsed?.aud === 'mint'
        ? (denomMap.get(parsed.unit) ?? 1)
        : parsed
          ? (tariffMap.get(`${parsed.aud}:${parsed.unit}`) ?? 1)
          : 1;

    return {
      ...token,
      credits,
      addedAt,
      ...(keyMeta ? { notAfter: keyMeta.notAfter, redeemBefore: keyMeta.redeemBefore } : {}),
    };
  });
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

export function addMintCredits(
  vault: BlindTokenVaultData,
  tokens: readonly StoredBlindToken[],
  mintUrl?: string,
): BlindTokenVaultData {
  return {
    ...vault,
    mintUrl: mintUrl ? resolveMintUrl(undefined, mintUrl) : vault.mintUrl,
    mintCredits: [...vault.mintCredits, ...tokens],
  };
}

export function summarizeBlindTokenVault(
  vault: BlindTokenVaultData,
  nowMs: number = Date.now(),
): BlindTokenVaultSummary {
  const byUnit = new Map<string, VaultDenominationSummary>();
  let totalCredits = 0;
  let mintTokenCount = 0;
  let expiredMintTokenCount = 0;

  for (const token of vault.mintCredits) {
    if (isTokenExpired(token, nowMs)) {
      expiredMintTokenCount += 1;
      continue;
    }
    mintTokenCount += 1;
    totalCredits += token.credits;
    const unit = parseKeyId(token.kid)?.unit ?? `c${token.credits}`;
    const existing = byUnit.get(unit);
    if (existing) {
      existing.count += 1;
      existing.totalCredits += token.credits;
    } else {
      byUnit.set(unit, {
        unit,
        count: 1,
        creditsPerToken: token.credits,
        totalCredits: token.credits,
      });
    }
  }

  const denominations = [...byUnit.values()].sort((a, b) => b.creditsPerToken - a.creditsPerToken);
  const pendingIds = getPendingTokenIds(vault);
  const serviceTokenCounts: Record<string, { count: number; totalCredits: number }> = {};
  const serviceTokensByUnit: Record<string, Record<string, number>> = {};
  let totalServiceTokenCount = 0;

  for (const [aud, list] of Object.entries(vault.serviceTokens)) {
    const activeList = list.filter((t) => !isTokenExpired(t, nowMs) && !pendingIds.has(tokenIdentityKey(t)));
    if (activeList.length === 0) continue;
    serviceTokenCounts[aud] = {
      count: activeList.length,
      totalCredits: activeList.reduce((sum, t) => sum + t.credits, 0),
    };
    const byUnitCounts: Record<string, number> = {};
    for (const token of activeList) {
      const unit = parseKeyId(token.kid)?.unit;
      if (unit) byUnitCounts[unit] = (byUnitCounts[unit] ?? 0) + 1;
    }
    if (Object.keys(byUnitCounts).length > 0) serviceTokensByUnit[aud] = byUnitCounts;
    totalServiceTokenCount += activeList.length;
  }

  return {
    mintUrl: vault.mintUrl,
    totalCredits,
    mintTokenCount,
    expiredMintTokenCount,
    denominations,
    serviceTokenCounts,
    serviceTokensByUnit,
    totalServiceTokenCount,
  };
}

export async function getVaultSummary(
  agent: BlindTokenVaultAgent,
  nowMs: number = Date.now(),
): Promise<BlindTokenVaultSummary> {
  const vault = await loadBlindTokenVault(agent);
  return summarizeBlindTokenVault(vault, nowMs);
}

export async function countAvailableCreditsForEndpoint(
  agent: BlindTokenVaultAgent | null | undefined,
  descriptor?: ServerBlindTokenDescriptor,
  nowMs: number = Date.now(),
): Promise<number> {
  if (!agent || !hasEncryptedSecrets(agent) || !descriptor) {
    return 0;
  }

  try {
    const vault = await loadBlindTokenVault(agent);
    const inFlight = getInFlightSet(agent);
    const pendingIds = getPendingTokenIds(vault);
    const supportedUnits = new Set(descriptor.units.map((u) => u.unit));
    const heldService = vault.serviceTokens[descriptor.audience] ?? [];
    let total = 0;

    for (const token of heldService) {
      const key = tokenIdentityKey(token);
      if (isTokenExpired(token, nowMs) || inFlight.has(key) || pendingIds.has(key)) {
        continue;
      }
      const parsed = parseKeyId(token.kid);
      if (parsed !== null && (supportedUnits.size === 0 || supportedUnits.has(parsed.unit))) {
        total += token.credits;
      }
    }

    if (isMintAcceptedByDescriptor(vault.mintUrl, descriptor)) {
      for (const token of vault.mintCredits) {
        if (!isTokenExpired(token, nowMs)) {
          total += token.credits;
        }
      }
    }

    return total;
  } catch {
    return 0;
  }
}

export async function hasCreditsForEndpoint(
  agent: BlindTokenVaultAgent | null | undefined,
  descriptor?: ServerBlindTokenDescriptor,
  nowMs: number = Date.now(),
): Promise<boolean> {
  return (await countAvailableCreditsForEndpoint(agent, descriptor, nowMs)) > 0;
}

export async function importMintCredits(
  agent: BlindTokenVaultAgent,
  params: {
    tokens: readonly BlindToken[];
    mintUrl?: string;
    fetchFn?: typeof fetch;
  },
): Promise<{
  addedCredits: number;
  summary: BlindTokenVaultSummary;
}> {
  if (!hasEncryptedSecrets(agent)) {
    throw new Error('Unlock your wallet before importing storage credits');
  }
  if (!Array.isArray(params.tokens) || params.tokens.length === 0) {
    throw new Error('At least one storage token is required');
  }
  for (const tok of params.tokens) {
    const parsed = parseKeyId(tok?.kid ?? '');
    if (!parsed || parsed.aud !== 'mint' || typeof tok.msg !== 'string' || typeof tok.sig !== 'string') {
      throw new Error('Received an invalid universal Mint storage token');
    }
  }

  return withVaultLock(agent, async () => {
    const nowMs = Date.now();
    const vault = await loadBlindTokenVault(agent);
    const mintUrl = resolveMintUrl(undefined, params.mintUrl || vault.mintUrl);
    const hasActiveCredits = vault.mintCredits.some((t) => !isTokenExpired(t, nowMs));
    if (
      hasActiveCredits &&
      validateBlindTokenServiceUrl(vault.mintUrl, 'Mint URL') !== mintUrl
    ) {
      throw new Error(
        `Held credits belong to ${vault.mintUrl}, not ${mintUrl}. Spend or clear existing credits before switching mints.`,
      );
    }
    const config = await fetchMintConfig(mintUrl, params.fetchFn);
    const enriched = enrichTokensWithConfig(params.tokens, config);
    const existingKeys = new Set(vault.mintCredits.map(tokenIdentityKey));
    const fresh = enriched.filter((t) => !existingKeys.has(tokenIdentityKey(t)));
    const addedCredits = fresh.reduce((sum, t) => sum + t.credits, 0);
    const updated = addMintCredits(vault, fresh, mintUrl);
    await saveBlindTokenVault(agent, updated);
    return {
      addedCredits,
      summary: summarizeBlindTokenVault(updated),
    };
  });
}

export async function claimAndStoreInvite(
  agent: BlindTokenVaultAgent,
  params: {
    inviteCode: string;
    mintUrl?: string;
    fetchFn?: typeof fetch;
  },
): Promise<{
  addedCredits: number;
  tokens: StoredBlindToken[];
  summary: BlindTokenVaultSummary;
}> {
  if (!hasEncryptedSecrets(agent)) {
    throw new Error('Unlock your wallet before claiming invite credits');
  }

  return withVaultLock(agent, async () => {
    const vault = await loadBlindTokenVault(agent);
    const mintUrl = resolveMintUrl(undefined, params.mintUrl || vault.mintUrl);
    const result = await claimInvite({
      mintUrl,
      inviteCode: params.inviteCode,
      fetchFn: params.fetchFn,
    });
    const stored = enrichTokensWithConfig(result.tokens, result.config);
    const updated = addMintCredits(vault, stored, mintUrl);
    await saveBlindTokenVault(agent, updated);
    return {
      addedCredits: result.credits,
      tokens: stored,
      summary: summarizeBlindTokenVault(updated),
    };
  });
}

export async function refreshMintCredits(
  agent: BlindTokenVaultAgent,
  params?: {
    mintUrl?: string;
    fetchFn?: typeof fetch;
    nowMs?: number;
  },
): Promise<BlindTokenVaultSummary> {
  if (!hasEncryptedSecrets(agent)) {
    throw new Error('Unlock your wallet before refreshing credits');
  }

  return withVaultLock(agent, async () => {
    const nowMs = params?.nowMs ?? Date.now();
    const vault = await loadBlindTokenVault(agent);
    const mintUrl = resolveMintUrl(undefined, params?.mintUrl || vault.mintUrl);
    const fetchFn = params?.fetchFn ?? fetch;

    const validMint = vault.mintCredits.filter((t) => !isTokenExpired(t, nowMs));
    const prunedExpiredService: Record<string, StoredBlindToken[]> = {};
    for (const [aud, list] of Object.entries(vault.serviceTokens)) {
      const validList = list.filter((t) => !isTokenExpired(t, nowMs));
      if (validList.length > 0) {
        prunedExpiredService[aud] = validList;
      }
    }

    if (validMint.length === 0) {
      const cleaned: BlindTokenVaultData = {
        ...vault,
        mintUrl,
        mintCredits: [],
        serviceTokens: prunedExpiredService,
      };
      await saveBlindTokenVault(agent, cleaned);
      return summarizeBlindTokenVault(cleaned, nowMs);
    }

    const config = await fetchMintConfig(mintUrl, fetchFn);
    const saveProgress = async (mintCredits: StoredBlindToken[]): Promise<BlindTokenVaultData> => {
      const snapshot: BlindTokenVaultData = {
        version: 1,
        mintUrl,
        mintCredits,
        serviceTokens: prunedExpiredService,
        ...(vault.pendingRegistrations?.length ? { pendingRegistrations: vault.pendingRegistrations } : {}),
      };
      await saveBlindTokenVault(agent, snapshot);
      return snapshot;
    };

    const exchangeBatch = async (
      batch: readonly StoredBlindToken[],
      remaining: readonly StoredBlindToken[],
      accumulated: readonly StoredBlindToken[],
    ): Promise<{ refreshedBatch: StoredBlindToken[]; snapshot: BlindTokenVaultData }> => {
      const { change } = await exchangeTokens({
        mintUrl,
        inputs: batch,
        targetOutputs: [],
        config,
        fetchFn,
      });
      const refreshedBatch = enrichTokensWithConfig(change, config);
      const snapshot = await saveProgress([...remaining, ...accumulated, ...refreshedBatch]);
      return { refreshedBatch, snapshot };
    };

    // Pass 1: exchange active mint credits in batches of at most MAX_EXCHANGE_INPUTS,
    // saving after each batch so transient failures never lose unspent change.
    let pending = [...validMint];
    let refreshed: StoredBlindToken[] = [];
    let latestVault: BlindTokenVaultData = {
      version: 1,
      mintUrl,
      mintCredits: validMint,
      serviceTokens: prunedExpiredService,
      ...(vault.pendingRegistrations?.length ? { pendingRegistrations: vault.pendingRegistrations } : {}),
    };

    while (pending.length > 0) {
      const batch = pending.slice(0, MAX_EXCHANGE_INPUTS);
      const rest = pending.slice(batch.length);
      const { refreshedBatch, snapshot } = await exchangeBatch(batch, rest, refreshed);
      refreshed = [...refreshed, ...refreshedBatch];
      pending = rest;
      latestVault = snapshot;
    }

    // Pass 2: consolidate across batch boundaries when multiple batches were exchanged.
    while (refreshed.length > MAX_EXCHANGE_INPUTS) {
      const prevCount = refreshed.length;
      let unconsumed = [...refreshed];
      let nextRound: StoredBlindToken[] = [];
      while (unconsumed.length >= 2) {
        const batch = unconsumed.slice(0, MAX_EXCHANGE_INPUTS);
        const rest = unconsumed.slice(batch.length);
        const { refreshedBatch, snapshot } = await exchangeBatch(batch, rest, nextRound);
        nextRound = [...nextRound, ...refreshedBatch];
        unconsumed = rest;
        latestVault = snapshot;
      }
      refreshed = [...unconsumed, ...nextRound];
      if (refreshed.length >= prevCount) {
        break;
      }
    }

    if (validMint.length > MAX_EXCHANGE_INPUTS && refreshed.length > 1) {
      const totalCredits = refreshed.reduce((sum, t) => sum + t.credits, 0);
      const optimalCount = decomposeCredits(totalCredits, config.mintDenominations).length;
      if (optimalCount < refreshed.length) {
        const { snapshot } = await exchangeBatch(refreshed, [], []);
        latestVault = snapshot;
      }
    }

    return summarizeBlindTokenVault(latestVault, nowMs);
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

export async function acquireServiceTokens(
  agent: BlindTokenVaultAgent,
  params: {
    audience: string;
    unit: string;
    count?: number;
    mintUrl?: string;
    config?: MintConfigDocument;
    fetchFn?: typeof fetch;
    signal?: AbortSignal;
    nowMs?: number;
  },
): Promise<{
  tokens: StoredBlindToken[];
  releaseInFlight: () => void;
  markSpent: () => Promise<void>;
}> {
  if (!hasEncryptedSecrets(agent)) {
    throw new Error('Encrypted agent secrets store is unavailable');
  }
  const count = params.count ?? 1;
  if (!Number.isInteger(count) || count <= 0) {
    throw new Error(`Token count must be a positive integer, received ${count}`);
  }

  const inFlight = getInFlightSet(agent);

  const tokens = await withVaultLock(agent, async () => {
    const nowMs = params.nowMs ?? Date.now();
    const vault = await loadBlindTokenVault(agent);
    const pendingIds = getPendingTokenIds(vault);
    const existingBucket = vault.serviceTokens[params.audience] ?? [];

    const reused: StoredBlindToken[] = [];
    for (const token of existingBucket) {
      if (reused.length >= count) break;
      if (isTokenExpired(token, nowMs)) continue;
      const key = tokenIdentityKey(token);
      if (inFlight.has(key) || pendingIds.has(key)) continue;
      const parsed = parseKeyId(token.kid);
      if (parsed?.unit === params.unit) {
        reused.push(token);
      }
    }

    const needed = count - reused.length;
    let acquired: StoredBlindToken[] = [...reused];

    if (needed > 0) {
      const fetchFn = params.fetchFn ?? fetch;
      const mintUrl = resolveMintUrl(undefined, params.mintUrl || vault.mintUrl);
      const config = params.config ?? (await fetchMintConfig(mintUrl, fetchFn, params.signal));
      const tariff = config.tariffs.find((t) => t.aud === params.audience && t.unit === params.unit);
      if (!tariff) {
        throw new Error(`No mint tariff found for ${params.audience}:${params.unit}`);
      }

      const validMint = vault.mintCredits.filter((t) => !isTokenExpired(t, nowMs));
      if (
        validMint.length > 0 &&
        validateBlindTokenServiceUrl(vault.mintUrl, 'Mint URL') !== mintUrl
      ) {
        throw new InsufficientCreditsError(
          tariff.credits * needed,
          0,
          `Held credits belong to ${vault.mintUrl}, not ${mintUrl}`,
        );
      }
      const selectedInputs = selectMintInputs(
        validMint,
        tariff.credits * needed,
        config.mintDenominations,
      );

      const { tokens: mintedTarget, change } = await exchangeTokens({
        mintUrl,
        inputs: selectedInputs,
        targetOutputs: [{ aud: params.audience, unit: params.unit, count: needed }],
        config,
        fetchFn,
        signal: params.signal,
      });

      const consumedKeys = new Set(selectedInputs.map(tokenIdentityKey));
      const remainingMint = validMint.filter((t) => !consumedKeys.has(tokenIdentityKey(t)));
      const storedChange = enrichTokensWithConfig(change, config);
      const storedTarget = enrichTokensWithConfig(mintedTarget, config);

      const nextBucket = [
        ...existingBucket.filter((t) => !isTokenExpired(t, nowMs)),
        ...storedTarget,
      ];

      await saveBlindTokenVault(agent, {
        ...vault,
        version: 1,
        mintUrl,
        mintCredits: [...remainingMint, ...storedChange],
        serviceTokens: {
          ...vault.serviceTokens,
          [params.audience]: nextBucket,
        },
      });

      acquired = [...reused, ...storedTarget];
    }

    for (const token of acquired) {
      inFlight.add(tokenIdentityKey(token));
    }
    return acquired;
  });

  return {
    tokens,
    releaseInFlight: () => {
      for (const token of tokens) {
        inFlight.delete(tokenIdentityKey(token));
      }
    },
    markSpent: () => markServiceTokensSpent(agent, params.audience, tokens),
  };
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
 * Prepare service tokens for initial tenant registration and persist a minimal pending
 * record BEFORE `POST /registration` so ambiguous responses reconcile across reloads.
 * Reuses persisted tokens when retrying an unresolved unregistered attempt.
 */
export async function prepareRegistrationAttemptTokens(
  agent: BlindTokenVaultAgent,
  params: {
    did: string;
    endpoint: string;
    descriptor: ServerBlindTokenDescriptor;
    requestedBlocks: number;
    fetchFn?: typeof fetch;
    signal?: AbortSignal;
    nowMs?: number;
  },
): Promise<{
  tokens: StoredBlindToken[];
  releaseInFlight: () => void;
}> {
  const normalized = normalizeDwnEndpoint(params.endpoint);
  const fetchFn = params.fetchFn ?? fetch;
  const nowMs = params.nowMs ?? Date.now();
  const inFlight = getInFlightSet(agent);

  // 1. Reuse persisted pending tokens for this exact (did, endpoint) if still valid.
  const reused = await withVaultLock(agent, async () => {
    const vault = await loadBlindTokenVault(agent);
    const pending = (vault.pendingRegistrations ?? []).find((a) => a.did === params.did && a.endpoint === normalized);
    if (!pending) return null;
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
    return null;
  });
  if (reused) {
    return {
      tokens: reused,
      releaseInFlight: () => { for (const t of reused) inFlight.delete(tokenIdentityKey(t)); },
    };
  }

  // 2. Otherwise fail fast if vault holds 0 credits, then acquire at the endpoint's real mint tariff.
  const vault = await loadBlindTokenVault(agent);
  const pendingIds = getPendingTokenIds(vault);
  const supportedUnits = new Set(params.descriptor.units.map((u) => u.unit));
  const heldByUnit = new Map<string, number>();
  for (const t of vault.serviceTokens[params.descriptor.audience] ?? []) {
    const key = tokenIdentityKey(t);
    const parsed = parseKeyId(t.kid);
    if (
      !isTokenExpired(t, nowMs) && !inFlight.has(key) && !pendingIds.has(key)
      && parsed !== null && (supportedUnits.size === 0 || supportedUnits.has(parsed.unit))
    ) {
      heldByUnit.set(parsed.unit, (heldByUnit.get(parsed.unit) ?? 0) + 1);
    }
  }
  const availableMintCredits = isMintAcceptedByDescriptor(vault.mintUrl, params.descriptor)
    ? vault.mintCredits.filter((t) => !isTokenExpired(t, nowMs)).reduce((sum, t) => sum + t.credits, 0)
    : 0;
  if (heldByUnit.size === 0 && availableMintCredits <= 0) {
    throw new InsufficientCreditsError(
      1,
      0,
      `Storage credits are required to register with ${normalized}. Open Settings -> Credits & Storage to claim an invite code.`,
    );
  }

  let mintUrl: string | undefined;
  let config: MintConfigDocument | undefined;
  let selectedUnit: string;
  let count: number;
  try {
    mintUrl = resolveMintUrl(params.descriptor.issuerUrls, vault.mintUrl);
    config = await fetchMintConfig(mintUrl, fetchFn, params.signal);
    const { tariff } = chooseStorageUnit(config, params.descriptor);
    const matchingHeldBlocks = heldByUnit.get(tariff.unit) ?? 0;
    const affordableBlocks = matchingHeldBlocks + Math.floor(availableMintCredits / tariff.credits);
    if (affordableBlocks <= 0) {
      throw new InsufficientCreditsError(
        tariff.credits,
        availableMintCredits,
        `Storage credits are required to register with ${normalized}. Open Settings -> Credits & Storage to claim an invite code.`,
      );
    }
    selectedUnit = tariff.unit;
    count = Math.max(1, Math.min(params.requestedBlocks, affordableBlocks));
  } catch (err) {
    if (config !== undefined || params.signal?.aborted) throw err;
    const fallbackUnit = params.descriptor.units.map((u) => u.unit).find((u) => (heldByUnit.get(u) ?? 0) > 0);
    if (!fallbackUnit) throw err;
    selectedUnit = fallbackUnit;
    count = Math.max(1, Math.min(params.requestedBlocks, heldByUnit.get(fallbackUnit)!));
  }

  const acquired = await acquireServiceTokens(agent, {
    audience: params.descriptor.audience,
    unit: selectedUnit,
    count,
    mintUrl,
    config,
    fetchFn,
    signal: params.signal,
    nowMs,
  });

  const tokenIds = acquired.tokens.map(tokenIdentityKey);
  try {
    await withVaultLock(agent, async () => {
      const latest = await loadBlindTokenVault(agent);
      const nextPending = [
        ...(latest.pendingRegistrations ?? []).filter((a) => !(a.did === params.did && a.endpoint === normalized)),
        { did: params.did, endpoint: normalized, audience: params.descriptor.audience, tokenIds, createdAt: new Date(nowMs).toISOString() },
      ];
      await saveBlindTokenVault(agent, { ...latest, pendingRegistrations: nextPending });
    });
  } catch (err) {
    acquired.releaseInFlight();
    throw err;
  }

  return { tokens: acquired.tokens, releaseInFlight: acquired.releaseInFlight };
}

export async function redeemStorageBlockForDid(
  agent: BlindTokenVaultAgent,
  params: {
    did: string;
    endpoint: string;
    descriptor: ServerBlindTokenDescriptor;
    count?: number;
    fetchFn?: typeof fetch;
    signal?: AbortSignal;
  },
): Promise<{
  registration: DwnRegistrationBlindTokenResult;
  unit: string;
  grantedBytes: number;
  durationSeconds: number;
}> {
  const normalized = normalizeDwnEndpoint(params.endpoint);
  const reusablePending = await getReusablePendingRegistrationEndpoints(agent, params.did);
  if (reusablePending.has(normalized)) {
    throw new PendingRegistrationAttemptError(
      `Initial registration for ${normalized} is still pending. Resume registration to reconcile or resend your reserved credit before adding another storage block.`,
    );
  }

  const registrationUrl = resolveSameOriginEndpointUrl(
    params.endpoint,
    params.descriptor.registrationUrl,
    '/registration',
    'registrationUrl',
  );
  const fetchFn = params.fetchFn ?? fetch;
  const vault = await loadBlindTokenVault(agent);
  const mintUrl = resolveMintUrl(params.descriptor.issuerUrls, vault.mintUrl);
  const config = await fetchMintConfig(mintUrl, fetchFn, params.signal);
  const { tariff, unitSpec } = chooseStorageUnit(config, params.descriptor);
  const count = params.count ?? 1;

  const acquired = await acquireServiceTokens(agent, {
    audience: params.descriptor.audience,
    unit: tariff.unit,
    count,
    mintUrl,
    config,
    fetchFn,
    signal: params.signal,
  });

  try {
    const registration = await postBlindTokenRegistration({
      registrationUrl,
      did: params.did,
      blindTokens: acquired.tokens.map(({ kid, msg, sig }) => ({ kid, msg, sig })),
      fetchFn,
      signal: params.signal,
    });

    await acquired.markSpent();

    return {
      registration,
      unit: unitSpec.unit,
      grantedBytes: registration.grantedBytes ?? unitSpec.bytes * count,
      durationSeconds: unitSpec.durationSeconds,
    };
  } catch (error) {
    // Only discard already-spent service tokens on 409 TokenAlreadySpent.
    // Transient 5xx/network failures retain unspent serviceTokens for safe retry.
    if (error instanceof BlindTokenHttpError && error.status === 409) {
      await acquired.markSpent();
    } else {
      acquired.releaseInFlight();
    }
    throw error;
  }
}
