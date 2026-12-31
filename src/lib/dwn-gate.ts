/**
 * DWN endpoint gate probing, capability parsing, and blind-token validation.
 * TODO: replace `parseDwnRegistrationCapabilities` and `selectPreferredRegistrationMethod`
 * with imports from `@enbox/dwn-clients` once enbox#2015 publishes to npm.
 */

import type { ServerInfo } from '@enbox/dwn-clients';
import type { BadgeTone } from '@/components/ui/Badge';
import {
  DEFAULT_MINT_URL, isMintAcceptedByDescriptor, resolveSameOriginEndpointUrl,
  type ServerBlindTokenDescriptor, type StorageLeaseUnitSpec, validateBlindTokenServiceUrl,
} from '@/lib/blind-tokens';
import { normalizeDwnEndpoint } from '@/lib/dwn-endpoints';

export const DEFAULT_GATE_TIMEOUT_MS = 10_000;
export const DEV_DWN_ENDPOINT = 'https://dev.dwn.enbox.id';
export const BLIND_TOKEN_WITH_TOS_UNSUPPORTED_REASON =
  'Blind-token registration combined with terms-of-service is not supported.';

export type DwnRegistrationMethod = 'provider-auth' | 'proof-of-work' | 'blind-token';
export type EndpointGateKind = 'open' | 'proof-of-work' | 'blind-token' | 'provider-auth' | 'unsupported';

export interface DwnRegistrationCapabilities {
  readonly methods: readonly DwnRegistrationMethod[];
  readonly requiresTermsOfService: boolean;
  readonly hasNoAdvertisedRequirements: boolean;
  readonly unknownRequirements: readonly string[];
  readonly isSupported: boolean;
  readonly unsupportedReason?: string;
  readonly providerAuth?: { authorizeUrl: string; tokenUrl: string; refreshUrl?: string };
  readonly blindToken?: unknown;
}

export interface EndpointProbeResult {
  readonly raw: string;
  readonly normalized?: string;
  readonly status: 'invalid' | 'checking' | 'ready' | 'unreachable';
  readonly kind?: EndpointGateKind;
  readonly serverInfo?: ServerInfo;
  readonly capabilities?: DwnRegistrationCapabilities;
  readonly blindDescriptor?: ServerBlindTokenDescriptor;
  readonly requiresTermsOfService: boolean;
  readonly termsText?: string;
  readonly termsHash?: string;
  readonly unsupportedReason?: string;
  readonly error?: string;
}

export interface CreditVaultLike {
  readonly mintUrl: string;
  readonly totalCredits: number;
  readonly serviceTokenCounts: Readonly<Record<string, { count: number; totalCredits: number }>>;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isHttpUrl = (v: unknown): v is string => {
  if (typeof v !== 'string' || !v.trim()) return false;
  try { const p = new URL(v); return p.protocol === 'https:' || p.protocol === 'http:'; } catch { return false; }
};
export const formatEndpointHost = (endpoint: string): string => {
  try { return new URL(endpoint).host; } catch { return endpoint; }
};

export function createTimeoutSignal(timeoutMs: number, externalSignal?: AbortSignal) {
  const controller = new AbortController();
  const onAbort = (): void => controller.abort(externalSignal?.reason);
  if (externalSignal?.aborted) controller.abort(externalSignal.reason);
  else externalSignal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(new DOMException(`Timed out after ${timeoutMs}ms`, 'TimeoutError')), timeoutMs);
  return {
    signal: controller.signal,
    cleanup: () => { clearTimeout(timer); externalSignal?.removeEventListener('abort', onAbort); },
  };
}

export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

export function parseDwnRegistrationCapabilities(info: unknown): DwnRegistrationCapabilities {
  if (!isObj(info) || !Array.isArray(info.registrationRequirements)) {
    throw new TypeError('Invalid DWN server /info: registrationRequirements must be an array.');
  }
  const reqs = info.registrationRequirements.map((item) => {
    if (typeof item !== 'string' || !item.trim()) throw new TypeError('Invalid DWN server /info: empty requirement.');
    return item;
  });
  if (reqs.length === 0) {
    return { methods: [], requiresTermsOfService: false, hasNoAdvertisedRequirements: true, unknownRequirements: [], isSupported: true };
  }
  const methods: DwnRegistrationMethod[] = [];
  const unknownRequirements: string[] = [];
  let requiresTermsOfService = false;
  let providerAuth: DwnRegistrationCapabilities['providerAuth'];
  let providerAuthReason: string | undefined;
  const addMethod = (m: DwnRegistrationMethod) => { if (!methods.includes(m)) methods.push(m); };

  for (const req of reqs) {
    if (req === 'terms-of-service') requiresTermsOfService = true;
    else if (req === 'proof-of-work-sha256-v0') addMethod('proof-of-work');
    else if (req === 'blind-token-v1') addMethod('blind-token');
    else if (req === 'provider-auth-v0') {
      const raw = info.providerAuth;
      if (isObj(raw) && isHttpUrl(raw.authorizeUrl) && isHttpUrl(raw.tokenUrl) && (raw.refreshUrl === undefined || isHttpUrl(raw.refreshUrl))) {
        providerAuth = { authorizeUrl: raw.authorizeUrl, tokenUrl: raw.tokenUrl, ...(raw.refreshUrl ? { refreshUrl: raw.refreshUrl } : {}) };
        addMethod('provider-auth');
      } else providerAuthReason = 'Server advertises provider-auth-v0 without valid providerAuth URLs.';
    } else if (!unknownRequirements.includes(req)) unknownRequirements.push(req);
  }
  const isSupported = methods.length > 0;
  const unsupportedReason = isSupported ? undefined : providerAuthReason ?? (unknownRequirements.length > 0
    ? `Unsupported registration requirements: ${unknownRequirements.join(', ')}.`
    : 'Server requires terms-of-service without a supported registration method.');
  return {
    methods, requiresTermsOfService, hasNoAdvertisedRequirements: false, unknownRequirements, isSupported,
    ...(unsupportedReason ? { unsupportedReason } : {}), ...(providerAuth ? { providerAuth } : {}),
    ...(info.blindToken !== undefined ? { blindToken: info.blindToken } : {}),
  };
}

export function selectPreferredRegistrationMethod(
  capabilities: DwnRegistrationCapabilities,
  options?: { preferBlindToken?: boolean },
): DwnRegistrationMethod | undefined {
  if (!capabilities.isSupported || !capabilities.methods.length) return undefined;
  if (options?.preferBlindToken && capabilities.methods.includes('blind-token')) return 'blind-token';
  return (['provider-auth', 'proof-of-work', 'blind-token'] as const).find((m) => capabilities.methods.includes(m));
}

export function validateBlindTokenDescriptor(
  raw: unknown,
  endpoint?: string,
): { ok: true; descriptor: ServerBlindTokenDescriptor } | { ok: false; reason: string } {
  if (!isObj(raw)) return { ok: false, reason: 'Server advertises blind-token-v1 without blindToken metadata.' };
  const audience = typeof raw.audience === 'string' ? raw.audience.trim() : '';
  if (!audience) return { ok: false, reason: 'Server blindToken metadata is missing audience.' };
  if (!Array.isArray(raw.issuerUrls) || !raw.issuerUrls.length) return { ok: false, reason: 'Server blindToken metadata is missing issuerUrls.' };
  if (!Array.isArray(raw.units) || !raw.units.length) return { ok: false, reason: 'Server blindToken metadata is missing storage units.' };
  try {
    const issuerUrls = raw.issuerUrls.map((u) => {
      if (typeof u !== 'string') throw new Error('Invalid mint issuer URL.');
      return validateBlindTokenServiceUrl(u, 'Mint issuer URL');
    });
    const units: StorageLeaseUnitSpec[] = raw.units.map((u) => {
      if (!isObj(u) || typeof u.unit !== 'string' || !u.unit.trim() || typeof u.bytes !== 'number' || !Number.isFinite(u.bytes) || u.bytes <= 0 || typeof u.durationSeconds !== 'number' || !Number.isFinite(u.durationSeconds) || u.durationSeconds <= 0) {
        throw new Error('Server blindToken metadata contains an invalid storage unit.');
      }
      return { unit: u.unit.trim(), bytes: u.bytes, durationSeconds: u.durationSeconds };
    });
    const rawReg = typeof raw.registrationUrl === 'string' ? raw.registrationUrl.trim() : '';
    const rawQuota = typeof raw.quotaUrl === 'string' ? raw.quotaUrl.trim() : '';
    const base = endpoint ? validateBlindTokenServiceUrl(endpoint, 'DWN endpoint') : undefined;
    const registrationUrl = base ? resolveSameOriginEndpointUrl(base, rawReg || undefined, '/registration', 'registrationUrl') : (rawReg ? validateBlindTokenServiceUrl(rawReg, 'registrationUrl') : '');
    const quotaUrl = base ? resolveSameOriginEndpointUrl(base, rawQuota || undefined, '/registration/quota', 'quotaUrl') : (rawQuota ? validateBlindTokenServiceUrl(rawQuota, 'quotaUrl') : '');
    return { ok: true, descriptor: { audience, issuerUrls, units, registrationUrl, quotaUrl } };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : 'Invalid blindToken metadata.' };
  }
}

export async function probeDwnEndpoint(
  raw: string,
  options?: { signal?: AbortSignal; fetchFn?: typeof fetch; timeoutMs?: number },
): Promise<EndpointProbeResult> {
  const endpoint = normalizeDwnEndpoint(raw);
  const fetchFn = options?.fetchFn ?? fetch;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_GATE_TIMEOUT_MS;
  const fail = (status: 'unreachable' | 'ready', msg: string, extra?: Partial<EndpointProbeResult>): EndpointProbeResult => ({
    raw, normalized: endpoint, status, requiresTermsOfService: false,
    ...(status === 'unreachable' ? { error: msg } : { kind: 'unsupported', unsupportedReason: msg }),
    ...extra,
  });

  const infoT = createTimeoutSignal(timeoutMs, options?.signal);
  let payload: unknown;
  try {
    const res = await fetchFn(`${endpoint}/info`, { method: 'GET', headers: { accept: 'application/json' }, signal: infoT.signal });
    if (!res.ok) return fail('unreachable', `HTTP ${res.status} for /info.`);
    try { payload = await res.json(); }
    catch (err) { return infoT.signal.aborted ? fail('unreachable', err instanceof Error ? err.message : 'Timed out reading /info.') : fail('ready', 'Invalid JSON for /info.'); }
  } catch (err) { return fail('unreachable', err instanceof Error ? err.message : 'Unable to reach endpoint.'); }
  finally { infoT.cleanup(); }

  let capabilities: DwnRegistrationCapabilities;
  try { capabilities = parseDwnRegistrationCapabilities(payload); }
  catch (err) { return fail('ready', err instanceof Error ? err.message : 'Invalid /info metadata.'); }

  const serverInfo = payload as ServerInfo;
  if (!capabilities.isSupported) return fail('ready', capabilities.unsupportedReason ?? 'Unsupported registration.', { serverInfo, capabilities, requiresTermsOfService: capabilities.requiresTermsOfService });

  const method = selectPreferredRegistrationMethod(capabilities);
  if (!method) return { raw, normalized: endpoint, status: 'ready', kind: 'open', serverInfo, capabilities, requiresTermsOfService: false };
  if (method === 'blind-token') {
    if (capabilities.requiresTermsOfService) return fail('ready', BLIND_TOKEN_WITH_TOS_UNSUPPORTED_REASON, { serverInfo, capabilities, requiresTermsOfService: true });
    const v = validateBlindTokenDescriptor(capabilities.blindToken, endpoint);
    if (!v.ok) return fail('ready', v.reason, { serverInfo, capabilities });
    return { raw, normalized: endpoint, status: 'ready', kind: 'blind-token', serverInfo: { ...serverInfo, blindToken: v.descriptor } as ServerInfo, capabilities, blindDescriptor: v.descriptor, requiresTermsOfService: false };
  }

  let terms: { termsText: string; termsHash: string } | undefined;
  if (capabilities.requiresTermsOfService) {
    const tosT = createTimeoutSignal(timeoutMs, options?.signal);
    try {
      const tosRes = await fetchFn(`${endpoint}/registration/terms-of-service`, { method: 'GET', signal: tosT.signal });
      if (!tosRes.ok) return fail('unreachable', `HTTP ${tosRes.status} for terms of service.`, { requiresTermsOfService: true });
      const text = await tosRes.text();
      if (!text.trim()) return fail('unreachable', 'Empty terms of service.', { requiresTermsOfService: true });
      terms = { termsText: text, termsHash: await sha256Hex(text) };
    } catch (err) { return fail('unreachable', err instanceof Error ? err.message : 'Unable to fetch terms of service.', { requiresTermsOfService: true }); }
    finally { tosT.cleanup(); }
  }
  return { raw, normalized: endpoint, status: 'ready', kind: method, serverInfo, capabilities, requiresTermsOfService: capabilities.requiresTermsOfService, ...terms };
}

export function evaluateCreditNeeds(
  creditEndpoints: readonly string[],
  descriptors: Readonly<Record<string, ServerBlindTokenDescriptor>>,
  vault: CreditVaultLike | null,
  inviteMintUrl: string = DEFAULT_MINT_URL,
) {
  const totalNeeded = creditEndpoints.length;
  if (totalNeeded === 0) return { totalNeeded: 0, coveredCredits: 0, shortfall: 0, incompatibleMintMessage: null as string | null };
  const service = new Map(Object.entries(vault?.serviceTokenCounts ?? {}).map(([a, i]) => [a, Math.max(0, i.totalCredits)]));
  let fromService = 0; let mintEligible = 0;
  const badHosts: string[] = [];
  for (const ep of creditEndpoints) {
    const desc = descriptors[ep];
    const aud = desc?.audience;
    const held = aud ? (service.get(aud) ?? 0) : 0;
    if (held > 0 && aud) { service.set(aud, held - 1); fromService += 1; continue; }
    if (!desc || !vault?.mintUrl || isMintAcceptedByDescriptor(vault.mintUrl, desc)) mintEligible += 1;
    if (desc && !isMintAcceptedByDescriptor(inviteMintUrl, desc)) badHosts.push(formatEndpointHost(ep));
  }
  const coveredCredits = fromService + Math.min(mintEligible, Math.max(0, vault?.totalCredits ?? 0));
  const shortfall = Math.max(0, totalNeeded - coveredCredits);
  const vMint = vault?.mintUrl?.trim().replace(/\/+$/, '');
  const incompatibleMintMessage = shortfall > 0 && badHosts.length > 0
    ? `${badHosts.join(', ')} does not accept storage credits from ${formatEndpointHost(inviteMintUrl)}. Remove it or switch to a compatible node.`
    : shortfall > 0 && vault && vault.totalCredits > 0 && vMint && vMint !== inviteMintUrl.trim().replace(/\/+$/, '')
      ? `Your vault holds credits from ${formatEndpointHost(vault.mintUrl)}, which cannot be combined with ${formatEndpointHost(inviteMintUrl)} invites.`
      : null;
  return { totalNeeded, coveredCredits, shortfall: incompatibleMintMessage ? 0 : shortfall, incompatibleMintMessage };
}

export function getEndpointBadges(entry: EndpointProbeResult): Array<{ label: string; tone: BadgeTone; title?: string }> {
  if (entry.status === 'invalid') return [];
  if (entry.status === 'checking') return [{ label: 'Checking…', tone: 'neutral' }];
  if (entry.status === 'unreachable') return [{ label: 'Unreachable', tone: 'danger', title: entry.error }];
  if (entry.kind === 'unsupported') return [{ label: 'Unsupported', tone: 'danger', title: entry.unsupportedReason }];
  const primary = entry.kind === 'open' ? { label: 'Open', tone: 'neutral' as const }
    : entry.kind === 'proof-of-work' ? { label: 'Free', tone: 'success' as const }
      : entry.kind === 'provider-auth' ? (entry.normalized === DEV_DWN_ENDPOINT ? { label: 'Free', tone: 'success' as const } : { label: 'Provider sign-in', tone: 'info' as const })
        : entry.kind === 'blind-token' ? { label: 'Invite / credits', tone: 'warning' as const } : undefined;
  return [...(primary ? [primary] : []), ...(entry.requiresTermsOfService ? [{ label: '+ Terms', tone: 'warning' as const }] : [])];
}
