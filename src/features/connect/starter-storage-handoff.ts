import {
  type BlindToken,
  DEFAULT_MINT_URL,
  fetchEndpointBlindTokenInfo,
  type InvitePreview,
  parseKeyId,
  previewInvite,
} from '@/lib/blind-tokens';
import { claimAndStoreInvite, importMintCredits } from '@/enbox/blind-token-vault';
import { ensureRegistrationForDids } from '@/enbox/registration';
import type { EnboxAgent } from '@/enbox/types';

export interface OpenerStarterAvailability {
  credits: number;
  blocksPerEndpoint: number;
  storageMbPerNode: number;
}

export interface OpenerStarterClaimResult {
  mintUrl: string;
  tokens: BlindToken[];
  blocksPerEndpoint: number;
}

export interface RemoteStarterAvailability {
  handoffId: string;
  apiBase: string;
  credits: number;
  blocksPerEndpoint: number;
  storageMbPerNode: number;
  expiresAt: string;
}

export type OnboardingStorageFundingInput =
  | { source: 'none' }
  | { source: 'tokens'; claim: OpenerStarterClaimResult }
  | { source: 'invite'; inviteCode: string };

const DEFAULT_STARTER_HANDOFF_API_BASE = 'https://api.briand.app';
const ALLOWED_STARTER_HANDOFF_ORIGINS = new Set([
  'https://api.briand.app',
  'https://private-api.briand.app',
  'https://briand-api.fly.dev',
]);
const HANDOFF_ID_PATTERN = /^[A-Za-z0-9_-]{12,64}$/;
const STARTER_MAX_BLOCKS_PER_ENDPOINT = 10;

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

function parseStarterClaimPayload(data: Record<string, unknown> | null | undefined): OpenerStarterClaimResult {
  const mintUrl = typeof data?.mintUrl === 'string' ? data.mintUrl : '';
  const rawTokens = Array.isArray(data?.tokens) ? data.tokens : [];
  const rawBlocks = Number(data?.blocksPerEndpoint);

  const validTokens: BlindToken[] = [];
  for (const item of rawTokens) {
    if (!item || typeof item !== 'object') continue;
    const t = item as Partial<BlindToken>;
    const parsed = typeof t.kid === 'string' ? parseKeyId(t.kid) : null;
    if (parsed?.aud === 'mint' && typeof t.msg === 'string' && typeof t.sig === 'string') {
      validTokens.push({ kid: t.kid!, msg: t.msg, sig: t.sig });
    }
  }

  if (validTokens.length === 0) {
    throw new Error('No valid starter storage credits were received from the app.');
  }

  const blocksPerEndpoint = Number.isFinite(rawBlocks) && rawBlocks > 0
    ? Math.min(STARTER_MAX_BLOCKS_PER_ENDPOINT, Math.floor(rawBlocks))
    : 1;

  return {
    mintUrl,
    tokens: validTokens,
    blocksPerEndpoint,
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

export function computeInitialStorageBlocks(totalCredits: number, blindEndpointsCount: number): number {
  if (!Number.isFinite(totalCredits) || totalCredits <= 0 || !Number.isFinite(blindEndpointsCount) || blindEndpointsCount <= 0) {
    return 1;
  }
  return Math.min(STARTER_MAX_BLOCKS_PER_ENDPOINT, Math.max(1, Math.floor(totalCredits / blindEndpointsCount)));
}

/**
 * Validates a manual storage invite code against the configured blind-token
 * endpoint count, reusing an already-verified preview when still sufficient.
 */
export async function validateStarterInviteCode(params: {
  inviteCode: string;
  blindEndpointsCount: number;
  cachedPreview?: InvitePreview | null;
  fetchFn?: typeof fetch;
}): Promise<{ inviteCode: string; preview: InvitePreview }> {
  const trimmed = params.inviteCode.trim();
  if (!trimmed) {
    throw new Error(
      `Enter an Enbox Node storage invite code first (${params.blindEndpointsCount} credits minimum for cloud nodes).`,
    );
  }
  if (
    params.cachedPreview?.valid
    && params.cachedPreview.remainingUses > 0
    && params.cachedPreview.credits >= params.blindEndpointsCount
  ) {
    return { inviteCode: trimmed, preview: params.cachedPreview };
  }
  const preview = await previewInvite({
    mintUrl: DEFAULT_MINT_URL,
    inviteCode: trimmed,
    fetchFn: params.fetchFn,
  });
  if (!preview.valid || preview.remainingUses <= 0) {
    throw new Error('This storage invite code is invalid, already used, or expired.');
  }
  if (preview.credits < params.blindEndpointsCount) {
    throw new Error(
      `This invite has ${preview.credits} credit${preview.credits === 1 ? '' : 's'}, but ${params.blindEndpointsCount} are needed for your cloud Enbox Nodes.`,
    );
  }
  return { inviteCode: trimmed, preview };
}

/**
 * Register the agent/vault DID after vault creation & credit import so blind-token-v1
 * DWNs have storage tokens in the vault first. When 2+ blocks per node are available
 * (e.g. Starter Pack), dedicate 1 block/node to the vault/sync DID and leave the rest
 * for the primary identity DID; on minimal 1-block invites, skip agent registration so
 * the full allocation goes to the user's primary identity.
 */
export async function registerAgentDidForOnboarding(params: {
  agent: EnboxAgent;
  dwnEndpoints: string[];
  blindEndpointsCount: number;
  totalBlocksPerEndpoint?: number;
}): Promise<number | undefined> {
  const { agent, dwnEndpoints, blindEndpointsCount, totalBlocksPerEndpoint } = params;
  if (
    dwnEndpoints.length === 0
    || !agent.agentDid?.uri
    || typeof agent.rpc?.getServerInfo !== 'function'
  ) {
    return totalBlocksPerEndpoint;
  }

  if (blindEndpointsCount === 0) {
    await ensureRegistrationForDids(agent, dwnEndpoints, [agent.agentDid.uri]);
    await agent.sync?.refreshIdentityRouting?.(agent.agentDid.uri).catch(() => {});
    return totalBlocksPerEndpoint;
  }

  if (totalBlocksPerEndpoint && totalBlocksPerEndpoint >= 2) {
    await ensureRegistrationForDids(agent, dwnEndpoints, [agent.agentDid.uri], {
      storageBlocksPerEndpoint: 1,
    });
    await agent.sync?.refreshIdentityRouting?.(agent.agentDid.uri).catch(() => {});
    return totalBlocksPerEndpoint - 1;
  }

  return totalBlocksPerEndpoint;
}

/**
 * Stores onboarding storage credits (either pre-claimed universal Mint tokens or
 * a manual invite code) into the newly unlocked vault and registers the agent DID,
 * returning the remaining storage blocks per endpoint for the primary identity DID.
 */
export async function applyOnboardingStorageFunding(params: {
  agent: EnboxAgent;
  dwnEndpoints: string[];
  blindEndpointsCount: number;
  funding: OnboardingStorageFundingInput;
  onStatus?: (message: string) => void;
}): Promise<number | undefined> {
  const { agent, dwnEndpoints, blindEndpointsCount, funding, onStatus } = params;
  let totalBlocksPerEndpoint: number | undefined;

  if (funding.source === 'tokens') {
    onStatus?.('Adding storage credits...');
    await importMintCredits(agent, {
      tokens: funding.claim.tokens,
      mintUrl: funding.claim.mintUrl || DEFAULT_MINT_URL,
    });
    totalBlocksPerEndpoint = funding.claim.blocksPerEndpoint;
  } else if (funding.source === 'invite' && blindEndpointsCount > 0) {
    onStatus?.('Redeeming storage invite...');
    const redeemed = await claimAndStoreInvite(agent, {
      mintUrl: DEFAULT_MINT_URL,
      inviteCode: funding.inviteCode,
    });
    totalBlocksPerEndpoint = computeInitialStorageBlocks(
      redeemed.addedCredits,
      Math.max(1, blindEndpointsCount),
    );
  }

  return registerAgentDidForOnboarding({
    agent,
    dwnEndpoints,
    blindEndpointsCount,
    totalBlocksPerEndpoint,
  });
}

/**
 * Queries `/info` on each configured endpoint and returns the subset that
 * requires `blind-token-v1` (without provider-auth fallback).
 * Fails soft per endpoint when unreachable or un-mocked in unit tests.
 */
export async function detectBlindTokenEndpoints(
  endpoints: readonly string[],
  fetchFn?: typeof fetch,
  signal?: AbortSignal,
): Promise<string[]> {
  if (!Array.isArray(endpoints) || endpoints.length === 0 || signal?.aborted) return [];
  const baseFetch = fetchFn ?? fetch;
  const effectiveFetch: typeof fetch | undefined = signal
    ? (input, init) => baseFetch(input, { ...init, signal: init?.signal ?? signal })
    : fetchFn;
  const checks = await Promise.all(
    endpoints.map(async (endpoint) => {
      try {
        const info = await fetchEndpointBlindTokenInfo(
          endpoint,
          effectiveFetch ? { fetchFn: effectiveFetch } : undefined,
        );
        const requiresBlind = info.registrationRequirements.includes('blind-token-v1');
        const hasProviderAuth = info.registrationRequirements.includes('provider-auth-v0');
        return requiresBlind && !hasProviderAuth ? endpoint : null;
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

export function probeOpenerStarterCredits(
  targetOrigin: string,
  blindTokenEndpoints: number,
  timeoutMs = 1500,
): Promise<OpenerStarterAvailability | null> {
  if (
    typeof window === 'undefined'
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

    const timer = window.setTimeout(() => {
      cleanup();
      resolve(null);
    }, timeoutMs);

    function cleanup() {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      window.removeEventListener('message', onMessage);
    }

    function onMessage(event: MessageEvent) {
      if (event.source !== window.opener || event.origin !== targetOrigin) return;
      const data = event.data as Record<string, unknown> | null;
      if (!data || data.requestId !== requestId) return;
      if (data.type !== 'enbox:starter-storage-credits-available') return;
      const credits = Number(data.credits);
      const blocksPerEndpoint = Number(data.blocksPerEndpoint);
      const storageMbPerNode = Number(data.storageMbPerNode);
      cleanup();
      if (!Number.isFinite(credits) || credits <= 0) {
        resolve(null);
        return;
      }
      resolve({
        credits,
        blocksPerEndpoint: Number.isFinite(blocksPerEndpoint) && blocksPerEndpoint > 0 ? blocksPerEndpoint : 1,
        storageMbPerNode: Number.isFinite(storageMbPerNode) && storageMbPerNode > 0 ? storageMbPerNode : 50,
      });
    }

    window.addEventListener('message', onMessage);
    try {
      window.opener.postMessage(
        {
          type: 'enbox:check-starter-storage-credits',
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

export function claimOpenerStarterCredits(
  targetOrigin: string,
  blindTokenEndpoints: number,
  timeoutMs = 20_000,
): Promise<OpenerStarterClaimResult> {
  if (
    typeof window === 'undefined'
    || !window.opener
    || !targetOrigin
    || !isValidTargetOrigin(targetOrigin)
  ) {
    return Promise.reject(new Error('Parent app window is unavailable for starter storage credits.'));
  }

  return new Promise((resolve, reject) => {
    const requestId = `claim-${Math.random().toString(36).slice(2)}-${Date.now()}`;
    let settled = false;

    const timer = window.setTimeout(() => {
      cleanup();
      reject(new Error('Timed out waiting for starter storage credits from the app.'));
    }, timeoutMs);

    function cleanup() {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      window.removeEventListener('message', onMessage);
    }

    function onMessage(event: MessageEvent) {
      if (event.source !== window.opener || event.origin !== targetOrigin) return;
      const data = event.data as Record<string, unknown> | null;
      if (!data || data.requestId !== requestId) return;

      if (data.type === 'enbox:starter-storage-credits-error') {
        cleanup();
        reject(new Error(typeof data.error === 'string' && data.error ? data.error : 'Failed to claim starter storage credits.'));
        return;
      }

      if (data.type !== 'enbox:starter-storage-credits') return;
      cleanup();
      try {
        resolve(parseStarterClaimPayload(data));
      } catch (err) {
        reject(err instanceof Error ? err : new Error('No valid starter storage credits were received from the app.'));
      }
    }

    window.addEventListener('message', onMessage);
    try {
      window.opener.postMessage(
        {
          type: 'enbox:claim-starter-storage-credits',
          requestId,
          blindTokenEndpoints,
        },
        targetOrigin,
      );
    } catch (err) {
      cleanup();
      reject(err instanceof Error ? err : new Error('Failed to request starter storage credits.'));
    }
  });
}

export async function probeRemoteStarterCredits(
  token: string,
  fetchFn: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<RemoteStarterAvailability | null> {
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
    const credits = Number(data.credits);
    const blocksPerEndpoint = Number(data.blocksPerEndpoint);
    const storageMbPerNode = Number(data.storageMbPerNode);
    const expiresAt = typeof data.expiresAt === 'string' ? data.expiresAt : '';
    if (!Number.isFinite(credits) || credits <= 0) return null;
    return {
      handoffId: parsed.handoffId,
      apiBase: parsed.apiBase,
      credits,
      blocksPerEndpoint: Number.isFinite(blocksPerEndpoint) && blocksPerEndpoint > 0 ? blocksPerEndpoint : 1,
      storageMbPerNode: Number.isFinite(storageMbPerNode) && storageMbPerNode > 0 ? storageMbPerNode : 50,
      expiresAt,
    };
  } catch {
    return null;
  }
}

export async function claimRemoteStarterCredits(
  token: string,
  fetchFn: typeof fetch = fetch,
): Promise<OpenerStarterClaimResult> {
  const parsed = parseStarterHandoffToken(token);
  if (!parsed) {
    throw new Error('Starter storage credit link is invalid.');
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
    throw new Error('Starter storage credits expired or are no longer available. Enter your invite code instead.');
  }
  const data = await response.json() as Record<string, unknown> | null;
  return parseStarterClaimPayload(data);
}
