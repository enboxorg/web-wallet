/**
 * Zero-click first identity creation.
 *
 * Right after the vault is created we craft an identity from the agent
 * DID seed — generated friendly name, avatar, and banner — so onboarding
 * lands the user in a fully usable wallet without another decision.
 * Everything is editable later from the identity page.
 */

import type { ServerInfo } from '@enbox/dwn-clients';

import { createIdentity } from '@/enbox/mutations/identity-mutations';
import type { EnboxAgent } from '@/enbox/types';
import { generateAvatar, generateBanner, generateName } from './identity-generators';

export interface PendingRegistrationContext {
  serverInfoByEndpoint?: Record<string, ServerInfo>;
  acceptedTermsHashesByEndpoint?: Record<string, string>;
}

/** Session flag: this tab just ran first-time onboarding. */
export const JUST_ONBOARDED_KEY = 'enbox:justOnboarded';

/** Session value: starter storage blocks per blind-token DWN node during onboarding. */
export const STARTER_STORAGE_BLOCKS_KEY = 'enbox:starterStorageBlocks';

export function markJustOnboarded(): void {
  justOnboardedCache = true;
  try {
    sessionStorage.setItem(JUST_ONBOARDED_KEY, '1');
  } catch {
    /* noop — falls back to interactive identity creation */
  }
}

/**
 * Cached in module scope so React StrictMode double-mounts (which would
 * otherwise consume the sessionStorage flag on the throwaway mount) still
 * see a stable answer. Cleared explicitly once auto-creation has run.
 */
let justOnboardedCache: boolean | null = null;
let pendingStarterStorageBlocksCache: number | null = null;
let pendingRegistrationContextCache: PendingRegistrationContext | null = null;

export function setPendingRegistrationContext(context: PendingRegistrationContext | null): void {
  pendingRegistrationContextCache = context;
}

export function consumePendingRegistrationContext(): PendingRegistrationContext | undefined {
  const ctx = pendingRegistrationContextCache ?? undefined;
  pendingRegistrationContextCache = null;
  return ctx;
}

export function setPendingInitialStorageBlocks(blocks: number): void {
  const normalized = Number.isFinite(blocks) && blocks > 0 ? Math.floor(blocks) : 0;
  pendingStarterStorageBlocksCache = normalized > 0 ? normalized : null;
  try {
    if (normalized > 0) {
      sessionStorage.setItem(STARTER_STORAGE_BLOCKS_KEY, String(normalized));
    } else {
      sessionStorage.removeItem(STARTER_STORAGE_BLOCKS_KEY);
    }
  } catch {
    /* noop */
  }
}

export function consumePendingInitialStorageBlocks(): number | undefined {
  if (pendingStarterStorageBlocksCache === null) {
    try {
      const raw = sessionStorage.getItem(STARTER_STORAGE_BLOCKS_KEY);
      if (raw) {
        sessionStorage.removeItem(STARTER_STORAGE_BLOCKS_KEY);
        const parsed = Number.parseInt(raw, 10);
        pendingStarterStorageBlocksCache = Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
      } else {
        pendingStarterStorageBlocksCache = 0;
      }
    } catch {
      pendingStarterStorageBlocksCache = 0;
    }
  }
  return pendingStarterStorageBlocksCache > 0 ? pendingStarterStorageBlocksCache : undefined;
}

export function consumeJustOnboarded(): boolean {
  if (justOnboardedCache === null) {
    try {
      justOnboardedCache = sessionStorage.getItem(JUST_ONBOARDED_KEY) === '1';
      if (justOnboardedCache) sessionStorage.removeItem(JUST_ONBOARDED_KEY);
    } catch {
      justOnboardedCache = false;
    }
  }
  return justOnboardedCache;
}

export function clearJustOnboarded(): void {
  justOnboardedCache = false;
  pendingStarterStorageBlocksCache = null;
  pendingRegistrationContextCache = null;
}

export async function autoCreateIdentity(
  agent: EnboxAgent,
  dwnEndpoints: string[],
  options?: {
    storageBlocksPerEndpoint?: number;
    serverInfoByEndpoint?: Record<string, ServerInfo>;
    acceptedTermsHashesByEndpoint?: Record<string, string>;
    signal?: AbortSignal;
    onStatus?: (message: string) => void;
  },
) {
  const seed = agent.agentDid.uri;
  const displayName = generateName(seed);
  const [avatar, hero] = await Promise.all([generateAvatar(seed), generateBanner(seed)]);

  return createIdentity(agent, {
    persona: displayName,
    displayName,
    avatar,
    hero,
    dwnEndpoints,
    ...(options?.storageBlocksPerEndpoint ? { storageBlocksPerEndpoint: options.storageBlocksPerEndpoint } : {}),
    ...(options?.serverInfoByEndpoint ? { serverInfoByEndpoint: options.serverInfoByEndpoint } : {}),
    ...(options?.acceptedTermsHashesByEndpoint
      ? { acceptedTermsHashesByEndpoint: options.acceptedTermsHashesByEndpoint }
      : {}),
    ...(options?.signal ? { signal: options.signal } : {}),
    ...(options?.onStatus ? { onStatus: options.onStatus } : {}),
  });
}
