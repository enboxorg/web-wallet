/**
 * Zero-click first identity creation and onboarding storage funding.
 *
 * Right after the vault is created we craft an identity from the agent
 * DID seed — generated friendly name, avatar, and banner — so onboarding
 * lands the user in a fully usable wallet without another decision.
 * Everything is editable later from the identity page.
 */

import type { ServerInfo } from '@enbox/dwn-clients';

import {
  type BlindTokenVaultAgent,
  type BlindTokenVaultSummary,
  depositStoredTokensForTargets,
  getVaultSummary,
  redeemStorageGrant,
  tokenIdentityKey,
} from '@/enbox/blind-token-vault';
import { createIdentity } from '@/enbox/mutations/identity-mutations';
import {
  ensureRegistrationForDids,
  type RegistrationExecutionOptions,
  throwIfRegistrationAborted,
} from '@/enbox/registration';
import type { EnboxAgent } from '@/enbox/types';
import {
  BlindTokenHttpError,
  type InviteCheckResponse,
  type ServerBlindTokenDescriptor,
  validateStorageInviteCode,
} from '@/lib/blind-tokens';
import { normalizeDwnEndpoint } from '@/lib/dwn-endpoints';
import {
  evaluateStorageNeeds,
  parseDwnRegistrationCapabilities,
  selectPreferredRegistrationMethod,
  validateBlindTokenDescriptor,
} from '@/lib/dwn-gate';
import { generateAvatar, generateBanner, generateName } from './identity-generators';

export interface PendingRegistrationContext {
  serverInfoByEndpoint?: Record<string, ServerInfo>;
  acceptedTermsHashesByEndpoint?: Record<string, string>;
}

export type OnboardingStorageFundingInput =
  | { source: 'none' }
  | { source: 'handoff'; handoffId: string }
  | { source: 'invite'; inviteCode: string };

/** Session flag: this tab just ran first-time onboarding. */
export const JUST_ONBOARDED_KEY = 'enbox:justOnboarded';

export function markJustOnboarded(): void {
  justOnboardedCache = true;
  try { sessionStorage.setItem(JUST_ONBOARDED_KEY, '1'); } catch { /* noop */ }
}

let justOnboardedCache: boolean | null = null;
let pendingRegistrationContextCache: PendingRegistrationContext | null = null;

export function setPendingRegistrationContext(context: PendingRegistrationContext | null): void {
  pendingRegistrationContextCache = context;
}

export function consumePendingRegistrationContext(): PendingRegistrationContext | undefined {
  return pendingRegistrationContextCache ?? undefined;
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
  pendingRegistrationContextCache = null;
}

/** Check vault coverage for blind-token endpoints and redeem an invite code when tokens are missing. */
export async function redeemInviteForShortfall(params: {
  agent: BlindTokenVaultAgent;
  blindEndpoints: readonly string[];
  blindDescriptors: Readonly<Record<string, ServerBlindTokenDescriptor>>;
  inviteCode: string;
  cachedPreview: InviteCheckResponse | null;
  fallbackSummary?: BlindTokenVaultSummary | null;
}): Promise<{ summary: BlindTokenVaultSummary | null; redeemed: boolean }> {
  const summary = await getVaultSummary(params.agent).catch(() => params.fallbackSummary ?? null);
  const needed = evaluateStorageNeeds(params.blindEndpoints, params.blindDescriptors, summary);
  if (needed.incompatibleMintMessage) throw new Error(needed.incompatibleMintMessage);
  if (needed.missingAudiences.length === 0) return { summary, redeemed: false };
  const validated = await validateStorageInviteCode({
    code: params.inviteCode,
    requiredAudiences: needed.missingAudiences,
    cachedPreview: params.cachedPreview,
  });
  const redeemed = await redeemStorageGrant(params.agent, { code: validated.code });
  return { summary: redeemed.summary, redeemed: true };
}

/** Redeem onboarding storage grant (handoff or invite) into vault and register/fund `agentDid`. */
export async function applyOnboardingStorageFunding(params: {
  agent: EnboxAgent;
  dwnEndpoints: string[];
  blindEndpoints?: readonly string[];
  funding: OnboardingStorageFundingInput;
  serverInfoByEndpoint?: Record<string, ServerInfo>;
  acceptedTermsHashesByEndpoint?: Record<string, string>;
  signal?: AbortSignal;
  onStatus?: (message: string) => void;
}): Promise<void> {
  const { agent, dwnEndpoints, funding, serverInfoByEndpoint, acceptedTermsHashesByEndpoint, signal, onStatus } = params;

  let redeemedTokenIds: string[] | undefined;
  if (funding.source === 'handoff') {
    onStatus?.('Applying included cloud storage...');
    try {
      const redeemed = await redeemStorageGrant(agent, { handoffId: funding.handoffId, signal });
      redeemedTokenIds = (redeemed.tokens ?? []).map(tokenIdentityKey);
    } catch (err) {
      if (err instanceof BlindTokenHttpError && (err.status === 404 || err.status === 410)) {
        if ((params.blindEndpoints?.length ?? 0) > 0) {
          throw new Error('Included storage link expired or was already used. Enter an invite code instead.');
        }
      } else {
        throw err;
      }
    }
    throwIfRegistrationAborted(signal);
  } else if (funding.source === 'invite' && (params.blindEndpoints?.length ?? 0) > 0) {
    throwIfRegistrationAborted(signal);
    onStatus?.('Redeeming storage invite...');
    const redeemed = await redeemStorageGrant(agent, { code: funding.inviteCode, signal });
    redeemedTokenIds = (redeemed.tokens ?? []).map(tokenIdentityKey);
    throwIfRegistrationAborted(signal);
  } else {
    throwIfRegistrationAborted(signal);
  }

  if (dwnEndpoints.length === 0 || !agent.agentDid?.uri || typeof agent.rpc?.getServerInfo !== 'function') return;

  const paidSet = new Set<string>(params.blindEndpoints ?? []);
  const descriptorsByEndpoint: Record<string, ServerBlindTokenDescriptor> = {};
  for (const ep of dwnEndpoints) {
    const info = serverInfoByEndpoint?.[ep];
    if (!info) continue;
    try {
      const caps = parseDwnRegistrationCapabilities(info);
      if (selectPreferredRegistrationMethod(caps) === 'blind-token') {
        if (params.blindEndpoints === undefined) paidSet.add(ep);
        const v = validateBlindTokenDescriptor(caps.blindToken, ep);
        if (v.ok) descriptorsByEndpoint[normalizeDwnEndpoint(ep)] = v.descriptor;
      }
    } catch { /* ignore */ }
  }

  const freeEndpoints = dwnEndpoints.filter((ep) => !paidSet.has(ep));
  const paidEndpoints = dwnEndpoints.filter((ep) => paidSet.has(ep));

  if (freeEndpoints.length > 0) {
    const opts: RegistrationExecutionOptions = {
      ...(serverInfoByEndpoint ? { serverInfoByEndpoint } : {}),
      ...(acceptedTermsHashesByEndpoint ? { acceptedTermsHashesByEndpoint } : {}),
      ...(signal ? { signal } : {}),
      ...(onStatus ? { onStatus } : {}),
    };
    await (Object.keys(opts).length > 0
      ? ensureRegistrationForDids(agent, freeEndpoints, [agent.agentDid.uri], opts)
      : ensureRegistrationForDids(agent, freeEndpoints, [agent.agentDid.uri]));
    await agent.sync?.refreshIdentityRouting?.(agent.agentDid.uri).catch(() => {});
  }

  if (paidEndpoints.length > 0) {
    // Deposits ONLY storage-50mb-1yr to agentDid; storage-1gb-1yr stays in vault for profile ownerDid.
    await depositStoredTokensForTargets(agent, {
      agentDid: agent.agentDid.uri,
      endpoints: paidEndpoints,
      ...(redeemedTokenIds ? { tokenIds: redeemedTokenIds } : {}),
      descriptorsByEndpoint,
      signal,
    }).catch(() => undefined);
  }
}

export async function autoCreateIdentity(
  agent: EnboxAgent,
  dwnEndpoints: string[],
  options?: {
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
    ...(options?.serverInfoByEndpoint ? { serverInfoByEndpoint: options.serverInfoByEndpoint } : {}),
    ...(options?.acceptedTermsHashesByEndpoint
      ? { acceptedTermsHashesByEndpoint: options.acceptedTermsHashesByEndpoint }
      : {}),
    ...(options?.signal ? { signal: options.signal } : {}),
    ...(options?.onStatus ? { onStatus: options.onStatus } : {}),
  });
}
