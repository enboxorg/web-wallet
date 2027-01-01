/**
 * DWN endpoint gate probing, tariff evaluation, and blind-token validation.
 */

import {
  parseDwnRegistrationCapabilities,
  selectPreferredRegistrationMethod,
  type DwnRegistrationCapabilities,
  type DwnRegistrationMethod,
  type ServerInfo,
} from '@enbox/dwn-clients';
import type { BadgeTone } from '@/components/ui/Badge';
import {
  chooseStorageUnit,
  DEFAULT_MINT_URL,
  isMintAcceptedByDescriptor,
  type MintConfigDocument,
  resolveMintUrl,
  resolveSameOriginEndpointUrl,
  type ServerBlindTokenDescriptor,
  type StorageLeaseUnitSpec,
  UnsupportedStorageTariffError,
  validateBlindTokenServiceUrl,
} from '@/lib/blind-tokens';
import { normalizeDwnEndpoint } from '@/lib/dwn-endpoints';

export {
  parseDwnRegistrationCapabilities,
  selectPreferredRegistrationMethod,
  type DwnRegistrationCapabilities,
  type DwnRegistrationMethod,
};

export const DEFAULT_GATE_TIMEOUT_MS = 10_000;
export const DEV_DWN_ENDPOINT = 'https://dev.dwn.enbox.id';
export const BLIND_TOKEN_WITH_TOS_UNSUPPORTED_REASON =
  'Blind-token registration combined with terms-of-service is not supported.';

export type EndpointGateKind = 'open' | 'proof-of-work' | 'blind-token' | 'provider-auth' | 'unsupported';

export interface EndpointTariffCost {
  readonly unit: string;
  readonly creditsPerBlock: number;
  readonly mintUrl: string;
}

export interface EndpointProbeResult {
  readonly raw: string;
  readonly normalized?: string;
  readonly status: 'invalid' | 'checking' | 'ready' | 'unreachable';
  readonly kind?: EndpointGateKind;
  readonly serverInfo?: ServerInfo;
  readonly capabilities?: DwnRegistrationCapabilities;
  readonly blindDescriptor?: ServerBlindTokenDescriptor;
  readonly blindTariff?: EndpointTariffCost;
  readonly blindTariffStatus?: 'verified' | 'unavailable';
  readonly blindTariffError?: string;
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
  readonly serviceTokensByUnit?: Readonly<Record<string, Readonly<Record<string, number>>>>;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isValidMintConfig = (v: unknown): v is MintConfigDocument =>
  isObj(v) && Array.isArray(v.tariffs) && Array.isArray(v.keys) && typeof v.currentEpoch === 'string';

export const formatEndpointHost = (endpoint: string): string => {
  try { return new URL(endpoint).host; } catch { return endpoint; }
};

export function isEnboxCloudEndpoint(endpoint: string): boolean {
  try {
    const host = new URL(endpoint).hostname.toLowerCase();
    return host !== 'dev.dwn.enbox.id' && (host === 'dwn.enbox.id' || host.endsWith('.dwn.enbox.id'));
  } catch {
    return false;
  }
}

export function hasEnboxCloudEndpoint(endpoints: readonly string[]): boolean {
  return endpoints.some(isEnboxCloudEndpoint);
}

export function areAllEnboxCloudEndpoints(endpoints: readonly string[]): boolean {
  return endpoints.length > 0 && endpoints.every(isEnboxCloudEndpoint);
}

export function createTimeoutSignal(timeoutMs: number, ...externalSignals: Array<AbortSignal | undefined>) {
  const controller = new AbortController();
  const alreadyAborted = externalSignals.find((signal) => signal?.aborted);
  if (alreadyAborted) {
    controller.abort(alreadyAborted.reason);
    return {
      signal: controller.signal,
      didTimeout: () => false,
      cleanup: () => {},
    };
  }

  let timedOut = false;
  const listeners: Array<{ signal: AbortSignal; handler: () => void }> = [];
  for (const signal of externalSignals) {
    if (!signal) continue;
    const handler = (): void => { controller.abort(signal.reason); };
    signal.addEventListener('abort', handler, { once: true });
    listeners.push({ signal, handler });
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new DOMException(`Timed out after ${timeoutMs}ms`, 'TimeoutError'));
  }, timeoutMs);

  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      for (const { signal, handler } of listeners) {
        signal.removeEventListener('abort', handler);
      }
    },
  };
}

export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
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

export async function resolveEndpointTariff(
  descriptor: ServerBlindTokenDescriptor,
  options?: {
    preferredMintUrl?: string;
    fetchFn?: typeof fetch;
    timeoutMs?: number;
    signal?: AbortSignal;
    mintConfigs?: Map<string, { config: MintConfigDocument | null; error?: string }>;
  },
): Promise<{ status: 'ok'; tariff: EndpointTariffCost } | { status: 'unsupported'; reason: string } | { status: 'unavailable'; reason: string }> {
  let mintUrl: string;
  try { mintUrl = resolveMintUrl(descriptor.issuerUrls, options?.preferredMintUrl); }
  catch (err) { return { status: 'unavailable', reason: err instanceof Error ? err.message : 'Unable to determine mint URL.' }; }

  let entry = options?.mintConfigs?.get(mintUrl);
  if (entry === undefined) {
    const fetchFn = options?.fetchFn ?? fetch;
    const timeout = createTimeoutSignal(options?.timeoutMs ?? DEFAULT_GATE_TIMEOUT_MS, options?.signal);
    try {
      const res = await fetchFn(`${mintUrl}/.well-known/mint-config.json`, { method: 'GET', headers: { accept: 'application/json' }, signal: timeout.signal });
      if (!res.ok) {
        entry = { config: null, error: `HTTP ${res.status} loading mint pricing from ${formatEndpointHost(mintUrl)}.` };
      } else {
        const parsed = await res.json().catch(() => null);
        entry = isValidMintConfig(parsed)
          ? { config: parsed }
          : { config: null, error: `Invalid mint pricing response from ${formatEndpointHost(mintUrl)}.` };
      }
    } catch (err) {
      entry = { config: null, error: err instanceof Error ? err.message : `Unable to reach ${formatEndpointHost(mintUrl)}.` };
    } finally { timeout.cleanup(); }
    options?.mintConfigs?.set(mintUrl, entry);
  }
  if (!entry.config) return { status: 'unavailable', reason: entry.error ?? `Unable to verify storage pricing from ${formatEndpointHost(mintUrl)}.` };
  try {
    const { tariff } = chooseStorageUnit(entry.config, descriptor);
    return { status: 'ok', tariff: { unit: tariff.unit, creditsPerBlock: tariff.credits, mintUrl } };
  } catch (err) {
    if (err instanceof UnsupportedStorageTariffError) return { status: 'unsupported', reason: err.message };
    return { status: 'unavailable', reason: err instanceof Error ? err.message : 'Unable to resolve storage tariff.' };
  }
}

export async function probeDwnEndpoint(
  raw: string,
  options?: { signal?: AbortSignal; fetchFn?: typeof fetch; timeoutMs?: number; preferredMintUrl?: string },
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
    const tariffRes = await resolveEndpointTariff(v.descriptor, { preferredMintUrl: options?.preferredMintUrl, fetchFn, timeoutMs, signal: options?.signal });
    if (tariffRes.status === 'unsupported') return fail('ready', tariffRes.reason, { serverInfo, capabilities, blindDescriptor: v.descriptor });
    return {
      raw, normalized: endpoint, status: 'ready', kind: 'blind-token',
      serverInfo: { ...serverInfo, blindToken: v.descriptor } as ServerInfo,
      capabilities, blindDescriptor: v.descriptor,
      ...(tariffRes.status === 'ok'
        ? { blindTariff: tariffRes.tariff, blindTariffStatus: 'verified' as const }
        : { blindTariffStatus: 'unavailable' as const, blindTariffError: tariffRes.reason }),
      requiresTermsOfService: false,
    };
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
  options?: string | {
    inviteMintUrl?: string;
    tariffs?: Readonly<Record<string, EndpointTariffCost>>;
    unavailableTariffEndpoints?: ReadonlySet<string> | readonly string[];
  },
) {
  const inviteMintUrl = typeof options === 'string' ? options : (options?.inviteMintUrl ?? DEFAULT_MINT_URL);
  const tariffs = typeof options === 'string' ? undefined : options?.tariffs;
  const unavailableSet = typeof options === 'string' || !options?.unavailableTariffEndpoints
    ? new Set<string>()
    : new Set(options.unavailableTariffEndpoints);
  if (creditEndpoints.length === 0) {
    return {
      totalNeeded: 0, coveredCredits: 0, shortfall: 0,
      incompatibleMintMessage: null as string | null,
      priceUnavailableMessage: null as string | null,
      creditsPerEndpoint: {} as Record<string, number>,
    };
  }

  const byUnit = new Map<string, Map<string, number>>();
  for (const [aud, units] of Object.entries(vault?.serviceTokensByUnit ?? {})) {
    byUnit.set(aud, new Map(Object.entries(units).map(([u, count]) => [u, Math.max(0, count)])));
  }
  const hasUnitMap = vault?.serviceTokensByUnit !== undefined;
  const legacyService = new Map(Object.entries(vault?.serviceTokenCounts ?? {}).map(([a, i]) => [a, Math.max(0, i.count)]));

  let totalNeeded = 0;
  let fromServiceCredits = 0;
  let mintEligibleCredits = 0;
  const creditsPerEndpoint: Record<string, number> = {};
  const badHosts: string[] = [];
  const unpricedHosts: string[] = [];

  for (const ep of creditEndpoints) {
    const desc = descriptors[ep];
    const tariff = tariffs?.[ep];
    const priceUnavailable = !tariff && unavailableSet.has(ep);
    const cost = Math.max(1, tariff?.creditsPerBlock ?? 1);

    const aud = desc?.audience;
    const selectedUnit = tariff?.unit ?? (desc?.units.length === 1 ? desc.units[0]!.unit : undefined);
    let coveredByService = false;
    if (aud && hasUnitMap) {
      const audUnits = byUnit.get(aud);
      if (audUnits) {
        const candidateUnit = selectedUnit
          ? (audUnits.get(selectedUnit) ?? 0) > 0 ? selectedUnit : undefined
          : desc?.units.map((u) => u.unit).find((u) => (audUnits.get(u) ?? 0) > 0);
        if (candidateUnit) {
          audUnits.set(candidateUnit, (audUnits.get(candidateUnit) ?? 1) - 1);
          coveredByService = true;
        }
      }
    } else if (aud && !hasUnitMap) {
      const held = legacyService.get(aud) ?? 0;
      if (held > 0) {
        legacyService.set(aud, held - 1);
        coveredByService = true;
      }
    }

    if (coveredByService) {
      creditsPerEndpoint[ep] = cost;
      totalNeeded += cost;
      fromServiceCredits += cost;
      continue;
    }
    if (desc && !isMintAcceptedByDescriptor(inviteMintUrl, desc)) badHosts.push(formatEndpointHost(ep));
    if (priceUnavailable) {
      unpricedHosts.push(formatEndpointHost(ep));
      continue;
    }
    creditsPerEndpoint[ep] = cost;
    totalNeeded += cost;
    if (!desc || !vault?.mintUrl || isMintAcceptedByDescriptor(vault.mintUrl, desc)) mintEligibleCredits += cost;
  }

  const coveredCredits = fromServiceCredits + Math.min(mintEligibleCredits, Math.max(0, vault?.totalCredits ?? 0));
  const shortfall = Math.max(0, totalNeeded - coveredCredits);
  const vMint = vault?.mintUrl?.trim().replace(/\/+$/, '');
  const incompatibleMintMessage = (shortfall > 0 || unpricedHosts.length > 0) && badHosts.length > 0
    ? `${badHosts.join(', ')} does not accept storage credits from ${formatEndpointHost(inviteMintUrl)}. Remove it or switch to a compatible node.`
    : shortfall > 0 && vault && vault.totalCredits > 0 && vMint && vMint !== inviteMintUrl.trim().replace(/\/+$/, '')
      ? `Your vault holds credits from ${formatEndpointHost(vault.mintUrl)}, which cannot be combined with ${formatEndpointHost(inviteMintUrl)} invites.`
      : null;
  const priceUnavailableMessage = !incompatibleMintMessage && unpricedHosts.length > 0
    ? `Unable to verify storage pricing for ${unpricedHosts.join(', ')}. Click Retry once the mint is reachable.`
    : null;
  return {
    totalNeeded,
    coveredCredits,
    shortfall: incompatibleMintMessage || priceUnavailableMessage ? 0 : shortfall,
    incompatibleMintMessage,
    priceUnavailableMessage,
    creditsPerEndpoint,
  };
}

export function getEndpointBadges(entry: EndpointProbeResult): Array<{ label: string; tone: BadgeTone; title?: string }> {
  if (entry.status === 'invalid') return [];
  if (entry.status === 'checking') return [{ label: 'Checking…', tone: 'neutral' }];
  if (entry.status === 'unreachable') return [{ label: 'Unreachable', tone: 'danger', title: entry.error }];
  if (entry.kind === 'unsupported') return [{ label: 'Unsupported', tone: 'danger', title: entry.unsupportedReason }];
  const primary = entry.kind === 'open' ? { label: 'No signup method advertised', tone: 'neutral' as const }
    : entry.kind === 'proof-of-work' ? { label: 'Free (PoW)', tone: 'success' as const }
      : entry.kind === 'provider-auth' ? (entry.normalized === DEV_DWN_ENDPOINT ? { label: 'Free', tone: 'success' as const } : { label: 'Provider sign-in', tone: 'info' as const })
        : entry.kind === 'blind-token' ? { label: 'Invite / credits', tone: 'warning' as const } : undefined;
  const unknown = entry.capabilities?.unknownRequirements ?? [];
  return [
    ...(primary ? [primary] : []),
    ...(entry.kind === 'blind-token' && entry.blindTariffStatus === 'unavailable'
      ? [{ label: 'Pricing unavailable', tone: 'warning' as const, title: entry.blindTariffError }]
      : []),
    ...(entry.requiresTermsOfService ? [{ label: '+ Terms', tone: 'warning' as const }] : []),
    ...(unknown.length > 0 ? [{ label: 'Extra requirements', tone: 'warning' as const, title: `Unrecognized requirements: ${unknown.join(', ')}` }] : []),
  ];
}
