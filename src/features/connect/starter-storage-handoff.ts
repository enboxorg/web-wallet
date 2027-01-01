import type { ServerInfo } from '@enbox/dwn-clients';

import {
  type BlindToken,
  DEFAULT_MINT_URL,
  fetchEndpointBlindTokenInfo,
  findNonDwnAudiences,
  type InviteGrantItem,
  type InvitePreview,
  isDwnAudience,
  NonDwnInviteError,
  normalizeInviteGrants,
  parseKeyId,
  previewInvite,
  type ServerBlindTokenDescriptor,
  STORAGE_UNIT_50MB_1YR,
  type StorageGrantsSummary,
  summarizeStorageGrants,
} from '@/lib/blind-tokens';
import {
  evaluateStorageTokenNeeds,
  parseDwnRegistrationCapabilities,
  probeDwnEndpoint,
  selectPreferredRegistrationMethod,
  validateBlindTokenDescriptor,
} from '@/lib/dwn-gate';
import { DEFAULT_DWN_ENDPOINTS, normalizeDwnEndpoint } from '@/lib/dwn-endpoints';
import {
  type BlindTokenVaultSummary,
  claimAndStoreInvite,
  getReusablePendingRegistrationEndpoints,
  getVaultSummary,
  importDwnStorageTokens,
  redeemStorageTokenForDid,
} from '@/enbox/blind-token-vault';
import {
  ensureRegistrationForDids,
  throwIfRegistrationAborted,
  type RegistrationExecutionOptions,
} from '@/enbox/registration';
import type { EnboxAgent } from '@/enbox/types';

export interface OpenerStarterStorageAvailability {
  mintUrl?: string;
  grants: InviteGrantItem[];
  summary: StorageGrantsSummary;
}

export interface StarterStorageClaimResult {
  mintUrl: string;
  tokens: BlindToken[];
}

export interface RemoteStarterStorageAvailability {
  handoffId: string;
  apiBase: string;
  mintUrl: string;
  grants: InviteGrantItem[];
  tokenCount: number;
  summary: StorageGrantsSummary;
  expiresAt: string;
}

export type OnboardingStorageFundingInput =
  | { source: 'none' }
  | { source: 'tokens'; claim: StarterStorageClaimResult }
  | { source: 'invite'; inviteCode: string };

export const DEFAULT_STARTER_HANDOFF_API_BASE = 'https://private-api.briand.app';
export const ALLOWED_STARTER_HANDOFF_ORIGINS = new Set([
  'https://private-api.briand.app',
]);
const HANDOFF_ID_PATTERN = /^[A-Za-z0-9_-]{12,64}$/;

function decodeBase64Url(input: string): string | null {
  try {
    const normalized = input.replace(/-/g, '+').replace(/_/g, '/');
    const pad = normalized.length % 4 === 0 ? '' : '='.repeat(4 - (normalized.length % 4));
    const binary = atob(normalized + pad);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  } catch {
    return null;
  }
}

function isAllowedStarterHandoffApiOrigin(origin: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.origin !== origin) return false;
  if (ALLOWED_STARTER_HANDOFF_ORIGINS.has(origin)) return true;
  const localHost = typeof window === 'undefined'
    || ['localhost', '127.0.0.1', '[::1]'].includes(window.location.hostname);
  if (localHost && parsed.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)) {
    return true;
  }
  return false;
}

export function parseStarterClaimPayload(data: Record<string, unknown> | null | undefined): StarterStorageClaimResult {
  const mintUrl = typeof data?.mintUrl === 'string' && data.mintUrl.trim()
    ? data.mintUrl.trim()
    : DEFAULT_MINT_URL;
  const rawTokens = Array.isArray(data?.tokens) ? data.tokens : [];

  const validTokens: BlindToken[] = [];
  for (const item of rawTokens) {
    if (!item || typeof item !== 'object') continue;
    const t = item as Partial<BlindToken>;
    const parsed = typeof t.kid === 'string' ? parseKeyId(t.kid) : null;
    if (
      parsed &&
      isDwnAudience(parsed.aud) &&
      typeof t.msg === 'string' &&
      t.msg.length > 0 &&
      typeof t.sig === 'string' &&
      t.sig.length > 0
    ) {
      validTokens.push({ kid: t.kid!, msg: t.msg, sig: t.sig });
    }
  }

  if (validTokens.length === 0) {
    throw new Error('No valid DWN storage tokens were received from the handoff.');
  }

  return {
    mintUrl,
    tokens: validTokens,
  };
}

export function parseStarterHandoffToken(
  token: string,
): { handoffId: string; apiBase: string } | null {
  const trimmed = token.trim();
  if (!trimmed) return null;
  const parts = trimmed.split('.');
  if (parts.length > 2) return null;
  const [handoffId, encodedOrigin] = parts;
  if (!handoffId || !HANDOFF_ID_PATTERN.test(handoffId)) return null;
  if (!encodedOrigin) {
    return { handoffId, apiBase: DEFAULT_STARTER_HANDOFF_API_BASE };
  }
  const decoded = decodeBase64Url(encodedOrigin);
  if (!decoded || !isAllowedStarterHandoffApiOrigin(decoded)) return null;
  return { handoffId, apiBase: decoded };
}

function inviteGrantsCoverDescriptors(
  grants: readonly InviteGrantItem[],
  descriptors?: Readonly<Record<string, ServerBlindTokenDescriptor>>,
  endpoints?: readonly string[],
): boolean {
  if (!descriptors) return grants.some((g) => isDwnAudience(g.aud) && g.count > 0);
  const targetEndpoints = endpoints ?? Object.keys(descriptors);
  if (targetEndpoints.length === 0) return grants.some((g) => isDwnAudience(g.aud) && g.count > 0);

  const remaining = new Map<string, Map<string, number>>();
  for (const grant of grants) {
    if (!isDwnAudience(grant.aud) || grant.count <= 0) continue;
    const byUnit = remaining.get(grant.aud) ?? new Map<string, number>();
    byUnit.set(grant.unit, (byUnit.get(grant.unit) ?? 0) + grant.count);
    remaining.set(grant.aud, byUnit);
  }

  for (const ep of targetEndpoints) {
    const desc = descriptors[ep];
    if (!desc) continue;
    const byUnit = remaining.get(desc.audience);
    if (!byUnit) return false;
    const supported = desc.units.map((u) => u.unit);
    const matchedUnit = supported.length > 0
      ? supported.find((u) => (byUnit.get(u) ?? 0) > 0)
      : [...byUnit.entries()].find(([, c]) => c > 0)?.[0];
    if (!matchedUnit) return false;
    byUnit.set(matchedUnit, (byUnit.get(matchedUnit) ?? 1) - 1);
  }

  return true;
}

/**
 * Returns true only when `preview` was validated against the exact normalized
 * `inviteCode`, is valid with remaining uses, contains strictly DWN grants,
 * and covers every required endpoint descriptor.
 */
export function isMatchingValidInvitePreview(
  preview: InvitePreview | null | undefined,
  inviteCode: string,
  options?: {
    blindDescriptors?: Readonly<Record<string, ServerBlindTokenDescriptor>>;
    requiredEndpoints?: readonly string[];
  },
): boolean {
  const trimmed = inviteCode.trim();
  if (!trimmed || !preview?.valid || preview.remainingUses <= 0) {
    return false;
  }
  if (preview.checkedCode !== trimmed) {
    return false;
  }
  if (preview.grants.length === 0 || findNonDwnAudiences(preview.grants).length > 0) {
    return false;
  }
  return inviteGrantsCoverDescriptors(
    preview.grants,
    options?.blindDescriptors,
    options?.requiredEndpoints,
  );
}

/**
 * Validates a manual storage invite code against the configured blind-token
 * endpoints, refusing to accept invites that include non-DWN app benefits.
 */
export async function validateStarterInviteCode(params: {
  inviteCode: string;
  blindDescriptors?: Readonly<Record<string, ServerBlindTokenDescriptor>>;
  requiredEndpoints?: readonly string[];
  cachedPreview?: InvitePreview | null;
  mintUrl?: string;
  fetchFn?: typeof fetch;
}): Promise<{ inviteCode: string; preview: InvitePreview }> {
  const trimmed = params.inviteCode.trim();
  if (!trimmed) {
    throw new Error('Enter an Enbox cloud storage invite code first.');
  }
  if (
    isMatchingValidInvitePreview(params.cachedPreview, trimmed, {
      blindDescriptors: params.blindDescriptors,
      requiredEndpoints: params.requiredEndpoints,
    })
  ) {
    return { inviteCode: trimmed, preview: params.cachedPreview! };
  }
  const preview = await previewInvite({
    mintUrl: params.mintUrl ?? DEFAULT_MINT_URL,
    inviteCode: trimmed,
    fetchFn: params.fetchFn,
  });
  if (!preview.valid || preview.remainingUses <= 0) {
    throw new Error('This storage invite code is invalid, already used, or expired.');
  }
  const nonDwn = findNonDwnAudiences(preview.grants);
  if (nonDwn.length > 0) {
    throw new NonDwnInviteError(nonDwn);
  }
  if (!inviteGrantsCoverDescriptors(preview.grants, params.blindDescriptors, params.requiredEndpoints)) {
    throw new Error('This storage invite does not include storage tokens for all selected cloud nodes.');
  }
  return { inviteCode: trimmed, preview: { ...preview, checkedCode: trimmed } };
}

/** Check shared vault tokens and claim `inviteCode` only when endpoints lack matching held DWN tokens. */
export async function claimInviteForMissingEndpoints(params: {
  agent: EnboxAgent;
  blindEndpoints: readonly string[];
  blindDescriptors: Readonly<Record<string, ServerBlindTokenDescriptor>>;
  inviteCode: string;
  cachedPreview: InvitePreview | null;
  fallbackSummary?: BlindTokenVaultSummary | null;
}): Promise<{ summary: BlindTokenVaultSummary | null; claimed: boolean }> {
  const summary = await getVaultSummary(params.agent).catch(() => params.fallbackSummary ?? null);
  const needed = evaluateStorageTokenNeeds(params.blindEndpoints, params.blindDescriptors, summary);
  if (needed.incompatibleMintMessage) throw new Error(needed.incompatibleMintMessage);
  if (!needed.needsInvite) return { summary, claimed: false };
  const validated = await validateStarterInviteCode({
    inviteCode: params.inviteCode,
    blindDescriptors: params.blindDescriptors,
    requiredEndpoints: needed.missingEndpoints,
    cachedPreview: params.cachedPreview,
  });
  const claimed = await claimAndStoreInvite(params.agent, {
    mintUrl: DEFAULT_MINT_URL,
    inviteCode: validated.inviteCode,
  });
  return { summary: claimed.summary, claimed: true };
}

function identifyBlindEndpoints(
  dwnEndpoints: readonly string[],
  blindEndpoints?: readonly string[],
  serverInfoByEndpoint?: Record<string, ServerInfo>,
): Set<string> {
  if (blindEndpoints !== undefined) return new Set(blindEndpoints.map(normalizeDwnEndpoint));
  const paid = new Set<string>();
  for (const ep of dwnEndpoints) {
    const normalized = normalizeDwnEndpoint(ep);
    const info = serverInfoByEndpoint?.[normalized] ?? serverInfoByEndpoint?.[ep];
    if (!info) continue;
    try {
      if (selectPreferredRegistrationMethod(parseDwnRegistrationCapabilities(info)) === 'blind-token') {
        paid.add(normalized);
      }
    } catch { /* ignore */ }
  }
  return paid;
}

async function resolveEndpointAudience(
  endpoint: string,
  serverInfoByEndpoint?: Record<string, ServerInfo>,
  fetchFn?: typeof fetch,
): Promise<string | undefined> {
  const normalized = normalizeDwnEndpoint(endpoint);
  const info = serverInfoByEndpoint?.[normalized] ?? serverInfoByEndpoint?.[endpoint];
  const inlineAud = (info as { blindToken?: { audience?: string } } | undefined)?.blindToken?.audience;
  if (typeof inlineAud === 'string' && inlineAud.trim()) return inlineAud.trim();
  try {
    const fetched = await fetchEndpointBlindTokenInfo(normalized, { fetchFn });
    return fetched.blindToken?.audience;
  } catch {
    return undefined;
  }
}

/**
 * Register the wallet sync identity (`agentDid`) after vault creation & token import.
 * - On free/PoW/provider-auth endpoints: always registers `agentDid`.
 * - On blind-token endpoints: redeems a companion `storage-50mb-1yr` token for `agentDid`
 *   when the vault holds at least one spare token for `ownerDid` (e.g. `1gb` + `50mb`),
 *   keeping cross-device vault sync working cleanly without ever consuming `ownerDid`'s `1gb` token!
 */
export async function registerAgentDidForOnboarding(params: {
  agent: EnboxAgent;
  dwnEndpoints: string[];
  blindEndpoints?: readonly string[];
  serverInfoByEndpoint?: Record<string, ServerInfo>;
  acceptedTermsHashesByEndpoint?: Record<string, string>;
  fetchFn?: typeof fetch;
  signal?: AbortSignal;
  onStatus?: (message: string) => void;
}): Promise<void> {
  const {
    agent,
    dwnEndpoints,
    blindEndpoints,
    serverInfoByEndpoint,
    acceptedTermsHashesByEndpoint,
    fetchFn,
    signal,
    onStatus,
  } = params;
  if (dwnEndpoints.length === 0 || !agent.agentDid?.uri || typeof agent.rpc?.getServerInfo !== 'function') return;

  const baseOptions: RegistrationExecutionOptions = {
    ...(serverInfoByEndpoint ? { serverInfoByEndpoint } : {}),
    ...(acceptedTermsHashesByEndpoint ? { acceptedTermsHashesByEndpoint } : {}),
    ...(signal ? { signal } : {}),
    ...(onStatus ? { onStatus } : {}),
  };

  const register = async (eps: string[], extra?: RegistrationExecutionOptions) => {
    if (eps.length === 0) return;
    const opts = { ...baseOptions, ...extra };
    await (Object.keys(opts).length > 0
      ? ensureRegistrationForDids(agent, eps, [agent.agentDid.uri], opts)
      : ensureRegistrationForDids(agent, eps, [agent.agentDid.uri]));
    await agent.sync?.refreshIdentityRouting?.(agent.agentDid.uri).catch(() => {});
  };

  const paidSet = identifyBlindEndpoints(dwnEndpoints, blindEndpoints, serverInfoByEndpoint);
  if (paidSet.size === 0) {
    await register(dwnEndpoints);
    return;
  }

  const freeEndpoints = dwnEndpoints.filter((ep) => !paidSet.has(normalizeDwnEndpoint(ep)));
  if (freeEndpoints.length > 0) {
    await register(freeEndpoints);
  }

  const paidEndpoints = dwnEndpoints.filter((ep) => paidSet.has(normalizeDwnEndpoint(ep)));
  const summary = await getVaultSummary(agent).catch(() => null);
  if (!summary) return;

  const syncEligibleEndpoints: string[] = [];
  for (const ep of paidEndpoints) {
    const audience = await resolveEndpointAudience(ep, serverInfoByEndpoint, fetchFn);
    if (!audience) continue;
    const audSummary = summary.serviceTokensByAudience[audience];
    const syncTokenCount = audSummary?.byUnit[STORAGE_UNIT_50MB_1YR] ?? 0;
    // Spend a 50 MiB sync token for agentDid only when at least one other token
    // (typically storage-1gb-1yr) remains for the primary ownerDid identity!
    if (audSummary && audSummary.count >= 2 && syncTokenCount >= 1) {
      syncEligibleEndpoints.push(ep);
    }
  }

  if (syncEligibleEndpoints.length > 0) {
    await register(syncEligibleEndpoints, {
      preferredStorageUnit: STORAGE_UNIT_50MB_1YR,
      strictStorageUnit: true,
    });
  }
}

/** Imports or claims typed DWN storage tokens and registers the agent sync DID. */
export async function applyOnboardingStorageFunding(params: {
  agent: EnboxAgent;
  dwnEndpoints: string[];
  blindEndpoints?: readonly string[];
  funding: OnboardingStorageFundingInput;
  serverInfoByEndpoint?: Record<string, ServerInfo>;
  acceptedTermsHashesByEndpoint?: Record<string, string>;
  fetchFn?: typeof fetch;
  signal?: AbortSignal;
  onStatus?: (message: string) => void;
}): Promise<void> {
  const { agent, blindEndpoints, funding, onStatus, signal, fetchFn } = params;

  if (funding.source === 'tokens') {
    // Always persist already-claimed DWN storage tokens into the vault before
    // honoring cancellation so single-use starter tokens are never discarded.
    onStatus?.('Importing cloud storage tokens...');
    await importDwnStorageTokens(agent, {
      tokens: funding.claim.tokens,
      mintUrl: funding.claim.mintUrl || DEFAULT_MINT_URL,
      fetchFn,
    });
    throwIfRegistrationAborted(signal);
  } else if (funding.source === 'invite' && (blindEndpoints === undefined || blindEndpoints.length > 0)) {
    throwIfRegistrationAborted(signal);
    onStatus?.('Redeeming storage invite...');
    await claimAndStoreInvite(agent, {
      mintUrl: DEFAULT_MINT_URL,
      inviteCode: funding.inviteCode,
      fetchFn,
      signal,
    });
    throwIfRegistrationAborted(signal);
  } else {
    throwIfRegistrationAborted(signal);
  }

  await registerAgentDidForOnboarding(params);
}

export interface AppliedLeaseEntry {
  endpoint: string;
  did: string;
  unit: string;
  grantedBytes: number;
}

export interface ApplyExistingWalletStorageResult {
  appliedOwner: AppliedLeaseEntry[];
  appliedAgent: AppliedLeaseEntry[];
  errors: Array<{ endpoint: string; did: string; message: string }>;
}

/**
 * Applies held DWN storage tokens in `vault.serviceTokens` to an existing unlocked
 * wallet's profile (`ownerDid`, preferring `storage-1gb-1yr` then `storage-50mb-1yr`)
 * and wallet sync identity (`agentDid`, redeeming companion `storage-50mb-1yr` tokens)
 * across all matching blind-token endpoints (e.g. East & West).
 */
export async function applyHeldStorageTokensToExistingWallet(
  agent: EnboxAgent,
  params: {
    ownerDid: string;
    dwnEndpoints?: readonly string[];
    descriptorsByEndpoint?: Readonly<Record<string, ServerBlindTokenDescriptor>>;
    fetchFn?: typeof fetch;
    signal?: AbortSignal;
    onStatus?: (message: string) => void;
  },
): Promise<ApplyExistingWalletStorageResult> {
  const { ownerDid, fetchFn, signal, onStatus } = params;
  const rawEndpoints = params.dwnEndpoints && params.dwnEndpoints.length > 0
    ? params.dwnEndpoints
    : DEFAULT_DWN_ENDPOINTS;
  const endpoints = [...new Set(rawEndpoints.map(normalizeDwnEndpoint))];
  const agentDid = agent.agentDid?.uri;

  const appliedOwner: AppliedLeaseEntry[] = [];
  const appliedAgent: AppliedLeaseEntry[] = [];
  const errors: Array<{ endpoint: string; did: string; message: string }> = [];

  const pendingOwnerEndpoints = await getReusablePendingRegistrationEndpoints(agent, ownerDid);
  const pendingAgentEndpoints = agentDid && agentDid !== ownerDid
    ? await getReusablePendingRegistrationEndpoints(agent, agentDid)
    : new Set<string>();

  for (const endpoint of endpoints) {
    throwIfRegistrationAborted(signal);
    let descriptor = params.descriptorsByEndpoint?.[endpoint];
    if (!descriptor) {
      try {
        const info = await fetchEndpointBlindTokenInfo(endpoint, { fetchFn });
        if (info.blindToken) {
          const validated = validateBlindTokenDescriptor(info.blindToken, endpoint);
          if (validated.ok) descriptor = validated.descriptor;
        }
      } catch {
        continue;
      }
    }
    if (!descriptor) continue;

    // 1. Apply primary storage token (1 GiB preferred, fallback 50 MiB) to ownerDid.
    const summaryBeforeOwner = await getVaultSummary(agent).catch(() => null);
    const heldForAud = summaryBeforeOwner?.serviceTokensByAudience[descriptor.audience];
    if (pendingOwnerEndpoints.has(endpoint)) {
      try {
        onStatus?.('Completing cloud storage registration...');
        await ensureRegistrationForDids(agent, [endpoint], [ownerDid], {
          serverInfoByEndpoint: {
            [endpoint]: { registrationRequirements: ['blind-token-v1'], blindToken: descriptor } as never,
          },
          signal,
        });
      } catch (err) {
        errors.push({
          endpoint,
          did: ownerDid,
          message: err instanceof Error ? err.message : 'Failed to complete pending registration',
        });
      }
    } else if (heldForAud && heldForAud.count > 0) {
      try {
        onStatus?.('Applying cloud storage lease...');
        const redeemed = await redeemStorageTokenForDid(agent, {
          did: ownerDid,
          endpoint,
          descriptor,
          fetchFn,
          signal,
        });
        appliedOwner.push({
          endpoint,
          did: ownerDid,
          unit: redeemed.unit,
          grantedBytes: redeemed.grantedBytes,
        });
      } catch (err) {
        errors.push({
          endpoint,
          did: ownerDid,
          message: err instanceof Error ? err.message : 'Failed to apply storage lease',
        });
      }
    }

    // 2. Apply companion 50 MiB sync storage token to agentDid if still held.
    if (agentDid && agentDid !== ownerDid && !pendingAgentEndpoints.has(endpoint)) {
      const summaryBeforeAgent = await getVaultSummary(agent).catch(() => null);
      const syncCount = summaryBeforeAgent?.serviceTokensByUnit[descriptor.audience]?.[STORAGE_UNIT_50MB_1YR] ?? 0;
      if (syncCount > 0) {
        try {
          const redeemed = await redeemStorageTokenForDid(agent, {
            did: agentDid,
            endpoint,
            descriptor,
            preferredUnit: STORAGE_UNIT_50MB_1YR,
            strictUnit: true,
            fetchFn,
            signal,
          });
          appliedAgent.push({
            endpoint,
            did: agentDid,
            unit: redeemed.unit,
            grantedBytes: redeemed.grantedBytes,
          });
        } catch (err) {
          errors.push({
            endpoint,
            did: agentDid,
            message: err instanceof Error ? err.message : 'Failed to apply sync storage lease',
          });
        }
      }
    }
  }

  if (appliedOwner.length > 0) {
    await agent.sync?.refreshIdentityRouting?.(ownerDid).catch(() => {});
  }
  if (appliedAgent.length > 0 && agentDid) {
    await agent.sync?.refreshIdentityRouting?.(agentDid).catch(() => {});
  }

  return { appliedOwner, appliedAgent, errors };
}

/** Imports an already-claimed starter storage bundle and applies leases for an existing unlocked wallet. */
export async function applyStarterClaimToExistingWallet(
  agent: EnboxAgent,
  params: {
    claim: StarterStorageClaimResult;
    ownerDid: string;
    dwnEndpoints?: readonly string[];
    descriptorsByEndpoint?: Readonly<Record<string, ServerBlindTokenDescriptor>>;
    fetchFn?: typeof fetch;
    signal?: AbortSignal;
    onStatus?: (message: string) => void;
  },
): Promise<{
  imported: Awaited<ReturnType<typeof importDwnStorageTokens>>;
  applied: ApplyExistingWalletStorageResult;
}> {
  params.onStatus?.('Importing cloud storage tokens...');
  const imported = await importDwnStorageTokens(agent, {
    tokens: params.claim.tokens,
    mintUrl: params.claim.mintUrl || DEFAULT_MINT_URL,
    fetchFn: params.fetchFn,
  });
  const applied = await applyHeldStorageTokensToExistingWallet(agent, {
    ownerDid: params.ownerDid,
    dwnEndpoints: params.dwnEndpoints,
    descriptorsByEndpoint: params.descriptorsByEndpoint,
    fetchFn: params.fetchFn,
    signal: params.signal,
    onStatus: params.onStatus,
  });
  return { imported, applied };
}

/** Claims a `?st=<handoffId>` handoff, imports tokens into `vault.serviceTokens`, and applies leases on an existing unlocked wallet. */
export async function claimAndApplyStarterStorageForExistingWallet(
  agent: EnboxAgent,
  params: {
    handoffToken: string;
    ownerDid: string;
    dwnEndpoints?: readonly string[];
    descriptorsByEndpoint?: Readonly<Record<string, ServerBlindTokenDescriptor>>;
    fetchFn?: typeof fetch;
    signal?: AbortSignal;
    onStatus?: (message: string) => void;
  },
): Promise<{
  claim: StarterStorageClaimResult;
  imported: Awaited<ReturnType<typeof importDwnStorageTokens>>;
  applied: ApplyExistingWalletStorageResult;
}> {
  params.onStatus?.('Claiming cloud storage handoff...');
  const claim = await claimRemoteStarterStorage(params.handoffToken, params.fetchFn);
  const { imported, applied } = await applyStarterClaimToExistingWallet(agent, {
    claim,
    ownerDid: params.ownerDid,
    dwnEndpoints: params.dwnEndpoints,
    descriptorsByEndpoint: params.descriptorsByEndpoint,
    fetchFn: params.fetchFn,
    signal: params.signal,
    onStatus: params.onStatus,
  });
  return { claim, imported, applied };
}

/**
 * Queries `/info` on each configured endpoint and returns the subset that
 * requires `blind-token-v1` (without a non-blind method taking precedence).
 * Fails soft per endpoint when unreachable or un-mocked in unit tests.
 */
export async function detectBlindTokenEndpoints(
  endpoints: readonly string[],
  fetchFn?: typeof fetch,
  signal?: AbortSignal,
): Promise<string[]> {
  if (!Array.isArray(endpoints) || endpoints.length === 0 || signal?.aborted) return [];
  const checks = await Promise.all(
    endpoints.map(async (endpoint) => {
      try {
        const result = await probeDwnEndpoint(endpoint, { fetchFn, signal });
        return result.status === 'ready' && result.kind === 'blind-token' ? endpoint : null;
      } catch {
        return null;
      }
    }),
  );
  return checks.filter((item): item is string => item !== null);
}

function isValidTargetOrigin(origin: string): boolean {
  try {
    const parsed = new URL(origin);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

export function probeOpenerStarterStorage(
  targetOrigin: string,
  blindTokenEndpoints: number,
  timeoutMs = 1500,
  signal?: AbortSignal,
): Promise<OpenerStarterStorageAvailability | null> {
  if (
    signal?.aborted
    || typeof window === 'undefined'
    || !window.opener
    || !targetOrigin
    || !isValidTargetOrigin(targetOrigin)
    || blindTokenEndpoints <= 0
  ) {
    return Promise.resolve(null);
  }

  return new Promise((resolve) => {
    const requestId = `probe-${Math.random().toString(36).slice(2)}-${Date.now()}`;
    let settled = false;

    const timer = globalThis.setTimeout(() => {
      cleanup();
      resolve(null);
    }, timeoutMs);

    function onAbort() {
      cleanup();
      resolve(null);
    }

    function cleanup() {
      if (settled) return;
      settled = true;
      globalThis.clearTimeout(timer);
      if (typeof window !== 'undefined') {
        window.removeEventListener('message', onMessage);
      }
      signal?.removeEventListener('abort', onAbort);
    }

    function onMessage(event: MessageEvent) {
      if (typeof window === 'undefined' || event.source !== window.opener || event.origin !== targetOrigin) return;
      const data = event.data as Record<string, unknown> | null;
      if (!data || data.requestId !== requestId) return;
      if (data.type !== 'enbox:starter-storage-available') return;
      const grants = normalizeInviteGrants(data.grants);
      cleanup();
      if (grants.length === 0 || findNonDwnAudiences(grants).length > 0) {
        resolve(null);
        return;
      }
      resolve({
        ...(typeof data.mintUrl === 'string' && data.mintUrl.trim() ? { mintUrl: data.mintUrl.trim() } : {}),
        grants,
        summary: summarizeStorageGrants(grants),
      });
    }

    signal?.addEventListener('abort', onAbort, { once: true });
    window.addEventListener('message', onMessage);
    try {
      window.opener.postMessage(
        {
          type: 'enbox:check-starter-storage',
          requestId,
          blindTokenEndpoints,
        },
        targetOrigin,
      );
    } catch {
      cleanup();
      resolve(null);
    }
  });
}

export function claimOpenerStarterStorage(
  targetOrigin: string,
  blindTokenEndpoints: number,
  timeoutMs = 20_000,
  signal?: AbortSignal,
): Promise<StarterStorageClaimResult> {
  if (signal?.aborted) {
    return Promise.reject(new Error('Starter storage claim was cancelled.'));
  }
  if (
    typeof window === 'undefined'
    || !window.opener
    || !targetOrigin
    || !isValidTargetOrigin(targetOrigin)
  ) {
    return Promise.reject(new Error('Parent app window is unavailable for starter storage tokens.'));
  }

  return new Promise((resolve, reject) => {
    const requestId = `claim-${Math.random().toString(36).slice(2)}-${Date.now()}`;
    let settled = false;

    const timer = globalThis.setTimeout(() => {
      cleanup();
      reject(new Error('Timed out waiting for starter storage tokens from the app.'));
    }, timeoutMs);

    function onAbort() {
      cleanup();
      reject(new Error('Starter storage claim was cancelled.'));
    }

    function cleanup() {
      if (settled) return;
      settled = true;
      globalThis.clearTimeout(timer);
      if (typeof window !== 'undefined') {
        window.removeEventListener('message', onMessage);
      }
      signal?.removeEventListener('abort', onAbort);
    }

    function onMessage(event: MessageEvent) {
      if (typeof window === 'undefined' || event.source !== window.opener || event.origin !== targetOrigin) return;
      const data = event.data as Record<string, unknown> | null;
      if (!data || data.requestId !== requestId) return;

      if (data.type === 'enbox:starter-storage-error') {
        cleanup();
        reject(new Error(typeof data.error === 'string' && data.error ? data.error : 'Failed to claim starter storage tokens.'));
        return;
      }

      if (data.type !== 'enbox:starter-storage-tokens') return;
      cleanup();
      try {
        resolve(parseStarterClaimPayload(data));
      } catch (err) {
        reject(err instanceof Error ? err : new Error('No valid DWN storage tokens were received from the app.'));
      }
    }

    signal?.addEventListener('abort', onAbort, { once: true });
    window.addEventListener('message', onMessage);
    try {
      window.opener.postMessage(
        {
          type: 'enbox:claim-starter-storage',
          requestId,
          blindTokenEndpoints,
        },
        targetOrigin,
      );
    } catch (err) {
      cleanup();
      reject(err instanceof Error ? err : new Error('Failed to request starter storage tokens.'));
    }
  });
}

export async function probeRemoteStarterStorage(
  token: string,
  fetchFn: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<RemoteStarterStorageAvailability | null> {
  const parsed = parseStarterHandoffToken(token);
  if (!parsed || signal?.aborted) return null;
  try {
    const response = await fetchFn(
      `${parsed.apiBase}/api/onboarding/storage-handoff/${encodeURIComponent(parsed.handoffId)}`,
      { signal },
    );
    if (!response.ok) return null;
    const data = await response.json() as Record<string, unknown> | null;
    if (!data || data.available !== true || data.claimed === true) return null;
    const grants = normalizeInviteGrants(data.grants);
    if (grants.length === 0 || findNonDwnAudiences(grants).length > 0) return null;
    const summary = summarizeStorageGrants(grants);
    const mintUrl = typeof data.mintUrl === 'string' && data.mintUrl.trim()
      ? data.mintUrl.trim()
      : DEFAULT_MINT_URL;
    const tokenCount = typeof data.tokenCount === 'number' && Number.isInteger(data.tokenCount) && data.tokenCount > 0
      ? data.tokenCount
      : summary.totalTokenCount;
    const expiresAt = typeof data.expiresAt === 'string' ? data.expiresAt : '';
    return {
      handoffId: parsed.handoffId,
      apiBase: parsed.apiBase,
      mintUrl,
      grants,
      tokenCount,
      summary,
      expiresAt,
    };
  } catch {
    return null;
  }
}

export async function claimRemoteStarterStorage(
  token: string,
  fetchFn: typeof fetch = fetch,
): Promise<StarterStorageClaimResult> {
  const parsed = parseStarterHandoffToken(token);
  if (!parsed) {
    throw new Error('Starter storage handoff link is invalid.');
  }
  const response = await fetchFn(
    `${parsed.apiBase}/api/onboarding/storage-handoff/${encodeURIComponent(parsed.handoffId)}/claim`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    },
  );
  if (!response.ok) {
    throw new Error('Starter storage handoff expired or is no longer available. Enter your storage invite code instead.');
  }
  const data = await response.json() as Record<string, unknown> | null;
  return parseStarterClaimPayload(data);
}
