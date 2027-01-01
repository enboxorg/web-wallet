import type { ServerInfo } from '@enbox/dwn-clients';

import {
  assertTrustedMintUrl,
  type BlindToken,
  DEFAULT_MINT_URL,
  fetchEndpointBlindTokenInfo,
  findNonDwnAudiences,
  getHeldTokenCountForDid,
  getStorageUnitBytes,
  grantsFromBlindTokens,
  type InviteGrantItem,
  type InvitePreview,
  isDwnAudience,
  isPrimaryProfileDid,
  isTrustedMintUrl,
  NonDwnInviteError,
  normalizeInviteGrants,
  parseKeyId,
  preferredStorageUnitForDid,
  previewInvite,
  type ServerBlindTokenDescriptor,
  STORAGE_UNIT_1GB_1YR,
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
  type BlindTokenVaultAgent,
  type BlindTokenVaultSummary,
  claimAndStoreInvite,
  getPendingInviteRedemption,
  getReusablePendingRegistrationEndpoints,
  getVaultSummary,
  importDwnStorageTokens,
  redeemStorageTokenForDid,
} from '@/enbox/blind-token-vault';
import {
  ensureRegistrationForDids,
  isRegistrationCancelledError,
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

export interface OpenerStarterStorageClaimResult extends StarterStorageClaimResult {
  requestId: string;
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
  | {
      source: 'tokens';
      claim: StarterStorageClaimResult;
      /**
       * Invoked strictly AFTER durable `importDwnStorageTokens` succeeds.
       * Failures are swallowed (fail-soft) so post-save confirmation hiccups
       * never roll back saved vault tokens.
       */
      onAfterDurableImport?: () => Promise<boolean | void> | boolean | void;
    }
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

export function parseStarterClaimPayload(
  data: Record<string, unknown> | null | undefined,
  options?: { trustedMintUrls?: readonly string[] },
): StarterStorageClaimResult {
  const rawMintUrl = typeof data?.mintUrl === 'string' && data.mintUrl.trim()
    ? data.mintUrl.trim()
    : DEFAULT_MINT_URL;
  const mintUrl = assertTrustedMintUrl(rawMintUrl, options?.trustedMintUrls);
  const rawTokens = Array.isArray(data?.tokens) ? data.tokens : [];

  const validTokens: BlindToken[] = [];
  for (const item of rawTokens) {
    if (!item || typeof item !== 'object') continue;
    const t = item as Partial<BlindToken>;
    const parsed = typeof t.kid === 'string' ? parseKeyId(t.kid) : null;
    if (
      parsed &&
      isDwnAudience(parsed.aud) &&
      getStorageUnitBytes(parsed.unit) > 0 &&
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
    let matchedUnit: string | undefined;
    if (supported.includes(STORAGE_UNIT_1GB_1YR)) {
      matchedUnit = (byUnit.get(STORAGE_UNIT_1GB_1YR) ?? 0) > 0 ? STORAGE_UNIT_1GB_1YR : undefined;
    } else if (supported.length > 0) {
      const nonSyncSupported = supported.filter((u) => u !== STORAGE_UNIT_50MB_1YR);
      matchedUnit = nonSyncSupported.find((u) => (byUnit.get(u) ?? 0) > 0);
    } else {
      matchedUnit = [...byUnit.entries()].find(([u, c]) => u !== STORAGE_UNIT_50MB_1YR && c > 0)?.[0];
    }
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
  if (!trimmed || !preview?.valid || (preview.remainingUses <= 0 && !preview.resumable)) {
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
 * When `agent` is provided and a matching prepared blind batch is saved in the
 * vault within Mint's 5-minute replay window, allows resuming it cleanly even
 * if `/v1/invites/info` now reports zero remaining uses.
 */
export async function validateStarterInviteCode(params: {
  inviteCode: string;
  blindDescriptors?: Readonly<Record<string, ServerBlindTokenDescriptor>>;
  requiredEndpoints?: readonly string[];
  cachedPreview?: InvitePreview | null;
  mintUrl?: string;
  fetchFn?: typeof fetch;
  agent?: BlindTokenVaultAgent | null;
  nowMs?: number;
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

  const resolvedMintUrl = params.mintUrl ?? DEFAULT_MINT_URL;
  if (params.agent) {
    const pending = await getPendingInviteRedemption(params.agent, trimmed, {
      mintUrl: resolvedMintUrl,
      nowMs: params.nowMs,
    });
    if (pending) {
      const normalized = normalizeInviteGrants(pending.grants);
      const grants = normalized.length > 0
        ? normalized
        : grantsFromBlindTokens(pending.states.map((s) => ({ kid: s.kid })));
      const nonDwn = findNonDwnAudiences(grants);
      if (nonDwn.length > 0) {
        throw new NonDwnInviteError(nonDwn);
      }
      if (!inviteGrantsCoverDescriptors(grants, params.blindDescriptors, params.requiredEndpoints)) {
        throw new Error('This storage invite does not include storage tokens for all selected cloud nodes.');
      }
      return {
        inviteCode: trimmed,
        preview: {
          valid: true,
          resumable: true,
          template: pending.template ?? null,
          ...(pending.label !== undefined ? { label: pending.label } : {}),
          grants,
          remainingUses: 0,
          expiresAt: null,
          checkedCode: trimmed,
        },
      };
    }
  }

  const preview = await previewInvite({
    mintUrl: resolvedMintUrl,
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
    agent: params.agent,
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

export interface OnboardingStorageFundingResult {
  agentRegistrationErrors: Array<{ endpoint: string; did: string; message: string }>;
  storageLeaseWarning?: string;
}

function extractAgentRegistrationErrors(
  err: unknown,
  fallbackEndpoints: readonly string[],
  agentDid: string,
): Array<{ endpoint: string; did: string; message: string }> {
  const message = err instanceof Error ? err.message : 'Failed to register sync storage lease';
  const cause = (err as { cause?: unknown } | null)?.cause as
    | { failedRegistrations?: Array<{ did?: string; endpoint?: string }> }
    | undefined;
  if (Array.isArray(cause?.failedRegistrations) && cause.failedRegistrations.length > 0) {
    const parsed = cause.failedRegistrations
      .filter((item): item is { did: string; endpoint: string } =>
        typeof item?.endpoint === 'string' && typeof item?.did === 'string',
      )
      .map((item) => ({ endpoint: item.endpoint, did: item.did, message }));
    if (parsed.length > 0) return parsed;
  }
  return fallbackEndpoints.map((endpoint) => ({
    endpoint,
    did: agentDid,
    message,
  }));
}

/**
 * Register the wallet sync identity (`agentDid`) after vault creation & token import.
 * - On free/PoW/provider-auth endpoints: always registers `agentDid`.
 * - On blind-token endpoints: redeems a companion `storage-50mb-1yr` token for `agentDid`
 *   when the vault also holds a primary `storage-1gb-1yr` token for `ownerDid`, keeping
 *   cross-device vault sync working cleanly without ever consuming `ownerDid`'s `1gb` token.
 *   Non-cancel blind-token failures on one or both nodes are returned as a warning rather
 *   than aborting onboarding so primary profile creation still proceeds.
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
}): Promise<OnboardingStorageFundingResult> {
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
  if (dwnEndpoints.length === 0 || !agent.agentDid?.uri || typeof agent.rpc?.getServerInfo !== 'function') {
    return { agentRegistrationErrors: [] };
  }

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
    return { agentRegistrationErrors: [] };
  }

  const freeEndpoints = dwnEndpoints.filter((ep) => !paidSet.has(normalizeDwnEndpoint(ep)));
  if (freeEndpoints.length > 0) {
    await register(freeEndpoints);
  }

  const paidEndpoints = dwnEndpoints.filter((ep) => paidSet.has(normalizeDwnEndpoint(ep)));
  const summary = await getVaultSummary(agent).catch(() => null);
  if (!summary) return { agentRegistrationErrors: [] };

  const agentDid = agent.agentDid.uri;
  const syncEligibleEndpoints: string[] = [];
  for (const ep of paidEndpoints) {
    const audience = await resolveEndpointAudience(ep, serverInfoByEndpoint, fetchFn);
    if (!audience) continue;
    const syncTokenCount = getHeldTokenCountForDid(summary, audience, agentDid, agentDid);
    const primaryTokenCount = getHeldTokenCountForDid(summary, audience, undefined, agentDid);
    // Spend a 50 MiB sync token for agentDid only when at least one 1 GiB primary
    // token is also held for the primary ownerDid identity.
    if (primaryTokenCount >= 1 && syncTokenCount >= 1) {
      syncEligibleEndpoints.push(ep);
    }
  }

  if (syncEligibleEndpoints.length > 0) {
    try {
      await register(syncEligibleEndpoints, {
        preferredStorageUnit: preferredStorageUnitForDid(agentDid, agentDid),
        strictStorageUnit: true,
      });
    } catch (err) {
      if (signal?.aborted || isRegistrationCancelledError(err)) {
        throw err;
      }
      await agent.sync?.refreshIdentityRouting?.(agentDid).catch(() => {});
      const agentRegistrationErrors = extractAgentRegistrationErrors(err, syncEligibleEndpoints, agentDid);
      return {
        agentRegistrationErrors,
        storageLeaseWarning: formatIncompleteStorageLeaseWarning(agentRegistrationErrors),
      };
    }
  }

  return { agentRegistrationErrors: [] };
}

/**
 * Phase 1 durable import: persists claimed DWN storage tokens into the encrypted
 * wallet vault and invokes `onAfterDurableImport` (e.g. relay `/confirm` or opener
 * `enbox:starter-storage-confirmed`) STRICTLY AFTER `importDwnStorageTokens` succeeds.
 * Never confirms if vault persistence fails; post-save confirmation errors fail soft.
 */
export async function importStarterClaimToVault(
  agent: EnboxAgent,
  params: {
    claim: StarterStorageClaimResult;
    trustedMintUrls?: readonly string[];
    fetchFn?: typeof fetch;
    onStatus?: (message: string) => void;
    onAfterDurableImport?: () => Promise<boolean | void> | boolean | void;
  },
): Promise<{
  imported: Awaited<ReturnType<typeof importDwnStorageTokens>>;
  confirmed: boolean;
}> {
  params.onStatus?.('Importing cloud storage tokens...');
  const imported = await importDwnStorageTokens(agent, {
    tokens: params.claim.tokens,
    mintUrl: params.claim.mintUrl || DEFAULT_MINT_URL,
    ...(params.trustedMintUrls ? { trustedMintUrls: params.trustedMintUrls } : {}),
    fetchFn: params.fetchFn,
  });

  let confirmed = false;
  if (params.onAfterDurableImport) {
    try {
      const result = await params.onAfterDurableImport();
      confirmed = result !== false;
    } catch {
      confirmed = false;
    }
  }

  return { imported, confirmed };
}

/**
 * Phase 1 for `?st=<handoffId>` remote handoffs: reads the handoff bundle, durably
 * imports tokens into the encrypted wallet vault, and ONLY AFTER vault persistence
 * succeeds sends `POST /api/onboarding/storage-handoff/:id/confirm` (fail-soft).
 */
export async function claimAndImportRemoteStarterStorage(
  agent: EnboxAgent,
  params: {
    handoffToken: string;
    fetchFn?: typeof fetch;
    onStatus?: (message: string) => void;
  },
): Promise<{
  claim: StarterStorageClaimResult;
  imported: Awaited<ReturnType<typeof importDwnStorageTokens>>;
  confirmed: boolean;
}> {
  params.onStatus?.('Claiming cloud storage handoff...');
  const claim = await claimRemoteStarterStorage(params.handoffToken, params.fetchFn);
  const { imported, confirmed } = await importStarterClaimToVault(agent, {
    claim,
    fetchFn: params.fetchFn,
    onStatus: params.onStatus,
    onAfterDurableImport: () => confirmRemoteStarterStorage(params.handoffToken, params.fetchFn),
  });
  return { claim, imported, confirmed };
}

/** Formats a clear, app-agnostic warning when durable vault import succeeded but one or more DWN leases failed. */
export function formatIncompleteStorageLeaseWarning(
  errors: ReadonlyArray<{ endpoint: string; did: string; message: string }>,
): string {
  const hosts = [...new Set(errors.map((entry) => {
    try {
      return new URL(entry.endpoint).host;
    } catch {
      return entry.endpoint;
    }
  }).filter(Boolean))];
  const nodePart = hosts.length > 0 ? ` on ${hosts.join(', ')}` : '';
  return `Your storage tokens were saved in your wallet, but activating storage${nodePart} did not finish. Open Settings → Storage in Enbox Wallet to finish applying them.`;
}

/**
 * Formats clear, app-agnostic guidance when a profile DID was published locally
 * during onboarding but remote registration/setup did not finish on all nodes.
 */
export function formatIncompleteProfileSetupWarning(): string {
  return 'Your profile was saved locally and any remaining storage tokens are safe in your wallet, but remote setup did not finish. Open Settings → Storage or Edit profile → Finish registration in Enbox Wallet to finish activating storage before connecting.';
}

/** Imports or claims typed DWN storage tokens and registers the agent sync DID. */
export async function applyOnboardingStorageFunding(params: {
  agent: EnboxAgent;
  dwnEndpoints: string[];
  blindEndpoints?: readonly string[];
  funding: OnboardingStorageFundingInput;
  trustedMintUrls?: readonly string[];
  serverInfoByEndpoint?: Record<string, ServerInfo>;
  acceptedTermsHashesByEndpoint?: Record<string, string>;
  fetchFn?: typeof fetch;
  signal?: AbortSignal;
  onStatus?: (message: string) => void;
}): Promise<OnboardingStorageFundingResult> {
  const { agent, blindEndpoints, funding, trustedMintUrls, onStatus, signal, fetchFn } = params;

  if (funding.source === 'tokens') {
    // Always persist already-claimed DWN storage tokens into the vault (and confirm
    // strictly after durable save) before honoring cancellation so starter tokens
    // are never discarded.
    await importStarterClaimToVault(agent, {
      claim: funding.claim,
      ...(trustedMintUrls ? { trustedMintUrls } : {}),
      fetchFn,
      onStatus,
      onAfterDurableImport: funding.onAfterDurableImport,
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

  return registerAgentDidForOnboarding(params);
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

function getUnitBytesForDescriptor(
  descriptor: ServerBlindTokenDescriptor,
  unit: string,
): number {
  return descriptor.units.find((u) => u.unit === unit)?.bytes ?? getStorageUnitBytes(unit);
}

/**
 * Phase 2: Applies held DWN storage tokens in `vault.serviceTokens` to an existing
 * unlocked wallet's primary profile (`ownerDid`, strictly `storage-1gb-1yr`, never
 * consuming `storage-50mb-1yr` and never applying `1 GiB` to `agentDid`) and wallet
 * sync identity (`agentDid`, strictly `storage-50mb-1yr`) across all matching
 * blind-token endpoints (e.g. East & West). Already-completed roles are skipped
 * cleanly on retry.
 */
export async function applyHeldStorageTokensToExistingWallet(
  agent: EnboxAgent,
  params: {
    ownerDid?: string;
    dwnEndpoints?: readonly string[];
    /**
     * Optional separate endpoint list for `agentDid` sync leases (when the
     * primary profile uses custom DWNs different from `agentDid`). Defaults to
     * `dwnEndpoints` when omitted.
     */
    agentDwnEndpoints?: readonly string[];
    descriptorsByEndpoint?: Readonly<Record<string, ServerBlindTokenDescriptor>>;
    fetchFn?: typeof fetch;
    signal?: AbortSignal;
    onStatus?: (message: string) => void;
  },
): Promise<ApplyExistingWalletStorageResult> {
  const { fetchFn, signal, onStatus } = params;
  const rawOwnerEndpoints = params.dwnEndpoints && params.dwnEndpoints.length > 0
    ? params.dwnEndpoints
    : DEFAULT_DWN_ENDPOINTS;
  const ownerEndpoints = [...new Set(rawOwnerEndpoints.map(normalizeDwnEndpoint))];
  const rawAgentEndpoints = params.agentDwnEndpoints && params.agentDwnEndpoints.length > 0
    ? params.agentDwnEndpoints
    : ownerEndpoints;
  const agentEndpoints = [...new Set(rawAgentEndpoints.map(normalizeDwnEndpoint))];
  const ownerEndpointSet = new Set(ownerEndpoints);
  const agentEndpointSet = new Set(agentEndpoints);
  const endpoints = [...new Set([...ownerEndpoints, ...agentEndpoints])];
  const agentDid = agent.agentDid?.uri;
  const primaryOwnerDid = isPrimaryProfileDid(params.ownerDid, agentDid) ? params.ownerDid : undefined;
  const ownerUnit = preferredStorageUnitForDid(primaryOwnerDid, agentDid);
  const agentUnit = preferredStorageUnitForDid(agentDid, agentDid);

  const appliedOwner: AppliedLeaseEntry[] = [];
  const appliedAgent: AppliedLeaseEntry[] = [];
  const errors: Array<{ endpoint: string; did: string; message: string }> = [];

  const pendingOwnerEndpoints = primaryOwnerDid
    ? await getReusablePendingRegistrationEndpoints(agent, primaryOwnerDid)
    : new Set<string>();
  const pendingAgentEndpoints = agentDid
    ? await getReusablePendingRegistrationEndpoints(agent, agentDid)
    : new Set<string>();

  for (const endpoint of endpoints) {
    throwIfRegistrationAborted(signal);
    const appliesToOwner = Boolean(primaryOwnerDid) && ownerEndpointSet.has(endpoint);
    const appliesToAgent = Boolean(agentDid) && agentEndpointSet.has(endpoint);
    if (!appliesToOwner && !appliesToAgent) continue;

    let descriptor = params.descriptorsByEndpoint?.[endpoint];
    if (!descriptor) {
      try {
        const info = await fetchEndpointBlindTokenInfo(endpoint, { fetchFn });
        if (info.blindToken) {
          const validated = validateBlindTokenDescriptor(info.blindToken, endpoint);
          if (validated.ok) descriptor = validated.descriptor;
        }
      } catch (err) {
        const summaryOnError = await getVaultSummary(agent).catch(() => null);
        if (
          (summaryOnError?.totalServiceTokenCount ?? 0) > 0
          || (appliesToOwner && pendingOwnerEndpoints.has(endpoint))
          || (appliesToAgent && pendingAgentEndpoints.has(endpoint))
        ) {
          errors.push({
            endpoint,
            did: (appliesToOwner ? primaryOwnerDid : undefined) ?? agentDid ?? '',
            message: err instanceof Error ? err.message : 'Unable to reach storage endpoint',
          });
        }
        continue;
      }
    }
    if (!descriptor) continue;

    // 1. Primary profile (`ownerDid`, strictly !== `agentDid`): strictly 1 GiB unit.
    // Never fall back to consuming a 50 MiB sync token for the primary profile.
    if (appliesToOwner && primaryOwnerDid) {
      if (pendingOwnerEndpoints.has(endpoint)) {
        try {
          onStatus?.('Completing cloud storage registration...');
          await ensureRegistrationForDids(agent, [endpoint], [primaryOwnerDid], {
            serverInfoByEndpoint: {
              [endpoint]: { registrationRequirements: ['blind-token-v1'], blindToken: descriptor } as never,
            },
            preferredStorageUnit: ownerUnit,
            strictStorageUnit: true,
            signal,
          });
          appliedOwner.push({
            endpoint,
            did: primaryOwnerDid,
            unit: ownerUnit,
            grantedBytes: getUnitBytesForDescriptor(descriptor, ownerUnit),
          });
        } catch (err) {
          errors.push({
            endpoint,
            did: primaryOwnerDid,
            message: err instanceof Error ? err.message : 'Failed to complete pending registration',
          });
        }
      } else {
        const summaryBeforeOwner = await getVaultSummary(agent).catch(() => null);
        const owner1GbCount = getHeldTokenCountForDid(summaryBeforeOwner, descriptor.audience, primaryOwnerDid, agentDid);
        if (owner1GbCount > 0) {
          try {
            onStatus?.('Applying cloud storage lease...');
            const redeemed = await redeemStorageTokenForDid(agent, {
              did: primaryOwnerDid,
              endpoint,
              descriptor,
              preferredUnit: ownerUnit,
              strictUnit: true,
              fetchFn,
              signal,
            });
            appliedOwner.push({
              endpoint,
              did: primaryOwnerDid,
              unit: redeemed.unit,
              grantedBytes: redeemed.grantedBytes,
            });
          } catch (err) {
            errors.push({
              endpoint,
              did: primaryOwnerDid,
              message: err instanceof Error ? err.message : 'Failed to apply storage lease',
            });
          }
        }
      }
    }

    // 2. Sync identity (`agentDid`): strictly 50 MiB sync unit (both pending and held).
    if (appliesToAgent && agentDid) {
      if (pendingAgentEndpoints.has(endpoint)) {
        try {
          onStatus?.('Completing sync storage registration...');
          await ensureRegistrationForDids(agent, [endpoint], [agentDid], {
            serverInfoByEndpoint: {
              [endpoint]: { registrationRequirements: ['blind-token-v1'], blindToken: descriptor } as never,
            },
            preferredStorageUnit: agentUnit,
            strictStorageUnit: true,
            signal,
          });
          appliedAgent.push({
            endpoint,
            did: agentDid,
            unit: agentUnit,
            grantedBytes: getUnitBytesForDescriptor(descriptor, agentUnit),
          });
        } catch (err) {
          errors.push({
            endpoint,
            did: agentDid,
            message: err instanceof Error ? err.message : 'Failed to complete pending sync registration',
          });
        }
      } else {
        const summaryBeforeAgent = await getVaultSummary(agent).catch(() => null);
        const syncCount = getHeldTokenCountForDid(summaryBeforeAgent, descriptor.audience, agentDid, agentDid);
        if (syncCount > 0) {
          try {
            const redeemed = await redeemStorageTokenForDid(agent, {
              did: agentDid,
              endpoint,
              descriptor,
              preferredUnit: agentUnit,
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
  }

  if (appliedOwner.length > 0 && primaryOwnerDid) {
    await agent.sync?.refreshIdentityRouting?.(primaryOwnerDid).catch(() => {});
  }
  if (appliedAgent.length > 0 && agentDid) {
    await agent.sync?.refreshIdentityRouting?.(agentDid).catch(() => {});
  }

  return { appliedOwner, appliedAgent, errors };
}

/**
 * Claims a `?st=<handoffId>` handoff, durably imports tokens into `vault.serviceTokens`,
 * confirms with the relay ONLY after durable vault save, and then applies leases on an
 * existing unlocked wallet.
 */
export async function claimAndApplyStarterStorageForExistingWallet(
  agent: EnboxAgent,
  params: {
    handoffToken: string;
    ownerDid?: string;
    dwnEndpoints?: readonly string[];
    agentDwnEndpoints?: readonly string[];
    descriptorsByEndpoint?: Readonly<Record<string, ServerBlindTokenDescriptor>>;
    fetchFn?: typeof fetch;
    signal?: AbortSignal;
    onStatus?: (message: string) => void;
  },
): Promise<{
  claim: StarterStorageClaimResult;
  imported: Awaited<ReturnType<typeof importDwnStorageTokens>>;
  confirmed: boolean;
  applied: ApplyExistingWalletStorageResult;
}> {
  const { claim, imported, confirmed } = await claimAndImportRemoteStarterStorage(agent, {
    handoffToken: params.handoffToken,
    fetchFn: params.fetchFn,
    onStatus: params.onStatus,
  });
  const applied = await applyHeldStorageTokensToExistingWallet(agent, {
    ownerDid: params.ownerDid,
    dwnEndpoints: params.dwnEndpoints,
    agentDwnEndpoints: params.agentDwnEndpoints,
    descriptorsByEndpoint: params.descriptorsByEndpoint,
    fetchFn: params.fetchFn,
    signal: params.signal,
    onStatus: params.onStatus,
  });
  return { claim, imported, confirmed, applied };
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
      const rawMintUrl = typeof data.mintUrl === 'string' && data.mintUrl.trim()
        ? data.mintUrl.trim()
        : undefined;
      if (rawMintUrl && !isTrustedMintUrl(rawMintUrl)) {
        resolve(null);
        return;
      }
      resolve({
        ...(rawMintUrl ? { mintUrl: assertTrustedMintUrl(rawMintUrl) } : {}),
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
): Promise<OpenerStarterStorageClaimResult> {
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
        resolve({ ...parseStarterClaimPayload(data), requestId });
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

/**
 * Notifies the opener app that the claimed DWN storage tokens have been durably
 * imported into the encrypted wallet vault. Fails soft if the opener is gone.
 */
export function confirmOpenerStarterStorage(
  targetOrigin: string,
  requestId: string,
): boolean {
  if (
    typeof window === 'undefined'
    || !window.opener
    || !targetOrigin
    || !isValidTargetOrigin(targetOrigin)
    || !requestId
  ) {
    return false;
  }
  try {
    window.opener.postMessage(
      {
        type: 'enbox:starter-storage-confirmed',
        requestId,
      },
      targetOrigin,
    );
    return true;
  } catch {
    return false;
  }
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
    const rawMintUrl = typeof data.mintUrl === 'string' && data.mintUrl.trim()
      ? data.mintUrl.trim()
      : DEFAULT_MINT_URL;
    if (!isTrustedMintUrl(rawMintUrl)) return null;
    const mintUrl = assertTrustedMintUrl(rawMintUrl);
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

/**
 * Confirms durable vault import for a `?st=<handoffId>` handoff with the relay.
 * Retries once on transient network or 5xx/408/429 responses and fails soft so
 * a post-save confirmation hiccup never rolls back saved vault tokens.
 */
export async function confirmRemoteStarterStorage(
  token: string,
  fetchFn: typeof fetch = fetch,
): Promise<boolean> {
  const parsed = parseStarterHandoffToken(token);
  if (!parsed) return false;
  const url = `${parsed.apiBase}/api/onboarding/storage-handoff/${encodeURIComponent(parsed.handoffId)}/confirm`;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const response = await fetchFn(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      if (response.ok) return true;
      if (response.status < 500 && response.status !== 408 && response.status !== 429) {
        return false;
      }
    } catch {
      // Retry once on transient network failure, then fail soft.
    }
  }
  return false;
}
