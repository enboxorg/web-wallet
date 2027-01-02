import {
  BlindTokenHttpError, formatStorageGrantsSummary, type InviteGrantSpec,
  previewStorageHandoff, type ServerBlindTokenDescriptor, type StorageHandoffPreview,
} from '@/lib/blind-tokens';
import {
  type BlindTokenVaultAgent, depositStoredTokensForTargets,
  type DepositTargetsResult, redeemStorageGrant, tokenIdentityKey,
} from '@/enbox/blind-token-vault';

export const STORAGE_HANDOFF_RETRY_NOTICE =
  "Included storage couldn't be applied automatically — retry in Settings → Storage.";

const HANDOFF_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export function validateStorageHandoffId(raw: string | null | undefined): string | undefined {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  return trimmed && HANDOFF_ID_PATTERN.test(trimmed) ? trimmed : undefined;
}

/** Extracts a URL-safe `?st=<handoffId>` (<= 64 chars) from a URL or search string. */
export function readStorageHandoffId(urlOrSearch?: string): string | undefined {
  try {
    const raw = urlOrSearch ?? (typeof window !== 'undefined' ? window.location.search : '');
    if (!raw) return undefined;
    if (raw.startsWith('?')) return validateStorageHandoffId(new URLSearchParams(raw).get('st'));
    const base = typeof window !== 'undefined' ? window.location.origin : 'https://wallet.enbox.id';
    return validateStorageHandoffId(new URL(raw, base).searchParams.get('st'));
  } catch {
    return undefined;
  }
}

export const formatHandoffBadgeLabel = (grants: readonly InviteGrantSpec[]): string =>
  `Includes ${formatStorageGrantsSummary(grants)}`;

/** Request `{ handoffId }` from `window.opener` (500ms timeout; no-op without opener). */
export function requestOpenerStorageHandoff(targetOrigin: string, timeoutMs = 500): Promise<string | null> {
  if (typeof window === 'undefined' || !window.opener || !targetOrigin) return Promise.resolve(null);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      window.removeEventListener('message', onMessage);
      resolve(value);
    };
    const onMessage = (event: MessageEvent) => {
      if (event.source !== window.opener || event.origin !== targetOrigin) return;
      const data = event.data as { type?: unknown; handoffId?: unknown } | null;
      if (data?.type !== 'enbox:storage-handoff') return;
      finish(validateStorageHandoffId(typeof data.handoffId === 'string' ? data.handoffId : null) ?? null);
    };
    const timer = window.setTimeout(() => finish(null), timeoutMs);
    window.addEventListener('message', onMessage);
    try { window.opener.postMessage({ type: 'enbox:get-storage-handoff' }, targetOrigin); }
    catch { finish(null); }
  });
}

/** Non-fatal preview of `?st=<handoffId>` against `DEFAULT_MINT_URL`. */
export async function resolveStorageHandoffPreview(
  handoffId: string,
  options?: { fetchFn?: typeof fetch; signal?: AbortSignal },
): Promise<StorageHandoffPreview | null> {
  const validId = validateStorageHandoffId(handoffId);
  if (!validId || options?.signal?.aborted) return null;
  try { return await previewStorageHandoff(validId, options); }
  catch { return null; }
}

export type ApplyStorageHandoffResult =
  | { status: 'unavailable' }
  | ({ status: 'applied'; grants: InviteGrantSpec[]; unappliedTokens?: number } & DepositTargetsResult);

export const isStorageHandoffIncomplete = (result: ApplyStorageHandoffResult | null): boolean =>
  !result || (result.status === 'applied' && (result.failed.length > 0 || (result.unappliedTokens ?? 0) > 0));

/** Redeems `handoffId` from `DEFAULT_MINT_URL` (saving to vault first) and deposits to ownerDid/agentDid. */
export async function applyStorageHandoff(params: {
  handoffId: string;
  ownerDid?: string;
  agentDid?: string;
  endpoints: readonly string[];
  vault: BlindTokenVaultAgent;
  descriptorsByEndpoint?: Readonly<Record<string, ServerBlindTokenDescriptor>>;
  fetchFn?: typeof fetch;
  signal?: AbortSignal;
}): Promise<ApplyStorageHandoffResult> {
  const validId = validateStorageHandoffId(params.handoffId);
  if (!validId) return { status: 'unavailable' };

  let redeemed: Awaited<ReturnType<typeof redeemStorageGrant>>;
  try {
    redeemed = await redeemStorageGrant(params.vault, {
      handoffId: validId, ...(params.ownerDid ? { ownerDid: params.ownerDid } : {}), fetchFn: params.fetchFn, signal: params.signal,
    });
  } catch (err) {
    if (err instanceof BlindTokenHttpError && (err.status === 404 || err.status === 410)) {
      return { status: 'unavailable' };
    }
    throw err;
  }

  const redeemedTokens = redeemed.tokens ?? [];
  const deposit = await depositStoredTokensForTargets(params.vault, {
    ownerDid: params.ownerDid, agentDid: params.agentDid, endpoints: params.endpoints,
    tokenIds: redeemedTokens.map(tokenIdentityKey),
    descriptorsByEndpoint: params.descriptorsByEndpoint, fetchFn: params.fetchFn, signal: params.signal,
  });
  const unappliedTokens = Math.max(0, redeemedTokens.length - deposit.deposited.length - deposit.alreadySpent);
  return { status: 'applied', grants: redeemed.grants, unappliedTokens, ...deposit };
}
