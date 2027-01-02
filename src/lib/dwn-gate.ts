/**
 * DWN endpoint gate probing and typed blind-token requirement evaluation.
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
  DEFAULT_MINT_URL,
  isMintAcceptedByDescriptor,
  resolveSameOriginEndpointUrl,
  type ServerBlindTokenDescriptor,
  STORAGE_UNIT_1GB_1YR,
  type StorageLeaseUnitSpec,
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

export interface StorageVaultLike {
  readonly mintUrl: string;
  readonly serviceTokensByUnit?: Readonly<Record<string, Readonly<Record<string, number>>>>;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Canonical host bindings for known Enbox Cloud DWN audiences.
 * Prevents untrusted or custom storage servers from claiming Enbox Cloud
 * audiences and harvesting matching blind tokens from the wallet vault.
 */
export const KNOWN_BLIND_TOKEN_AUDIENCE_HOSTS: Readonly<Record<string, readonly string[]>> = {
  'dwn-cf-east': ['cf-east.dwn.enbox.id'],
  'dwn-cf-west': ['cf-west.dwn.enbox.id'],
};

export function isBlindTokenAudienceAllowedForEndpoint(
  audience: string,
  endpoint: string,
  options?: { allowDevLoopback?: boolean },
): boolean {
  const expectedHosts = KNOWN_BLIND_TOKEN_AUDIENCE_HOSTS[audience.trim().toLowerCase()];
  if (!expectedHosts) return true;
  let parsed: URL;
  try {
    parsed = new URL(validateBlindTokenServiceUrl(endpoint, 'DWN endpoint'));
  } catch {
    return false;
  }
  if (parsed.protocol === 'https:' && expectedHosts.includes(parsed.host.toLowerCase())) {
    return true;
  }
  const allowLoopback = options?.allowDevLoopback ?? Boolean(import.meta.env?.DEV);
  if (allowLoopback && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    return true;
  }
  return false;
}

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
  options?: { allowDevLoopback?: boolean },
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
    const hostTarget = base ?? (registrationUrl || quotaUrl || undefined);
    const expectedHosts = KNOWN_BLIND_TOKEN_AUDIENCE_HOSTS[audience.toLowerCase()];
    if (expectedHosts && hostTarget && !isBlindTokenAudienceAllowedForEndpoint(audience, hostTarget, options)) {
      return {
        ok: false,
        reason: `Endpoint ${formatEndpointHost(hostTarget)} is not authorized for blind-token audience ${audience} (expected ${expectedHosts.join(', ')}).`,
      };
    }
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
    return {
      raw, normalized: endpoint, status: 'ready', kind: 'blind-token',
      serverInfo: { ...serverInfo, blindToken: v.descriptor } as ServerInfo,
      capabilities, blindDescriptor: v.descriptor,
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

export interface StorageTokenNeedsResult {
  readonly totalEndpoints: number;
  readonly coveredEndpoints: string[];
  readonly missingEndpoints: string[];
  readonly missingAudiences: string[];
  readonly needsInvite: boolean;
  readonly incompatibleMintMessage: string | null;
}

export function evaluateStorageTokenNeeds(
  blindEndpoints: readonly string[],
  descriptors: Readonly<Record<string, ServerBlindTokenDescriptor>>,
  vault: StorageVaultLike | null,
  options?: { inviteMintUrl?: string; requiredUnit?: string },
): StorageTokenNeedsResult {
  const inviteMintUrl = options?.inviteMintUrl ?? DEFAULT_MINT_URL;
  const requiredUnit = options?.requiredUnit ?? STORAGE_UNIT_1GB_1YR;
  if (blindEndpoints.length === 0) {
    return {
      totalEndpoints: 0,
      coveredEndpoints: [],
      missingEndpoints: [],
      missingAudiences: [],
      needsInvite: false,
      incompatibleMintMessage: null,
    };
  }

  const byUnit = new Map<string, Map<string, number>>();
  for (const [aud, units] of Object.entries(vault?.serviceTokensByUnit ?? {})) {
    byUnit.set(aud, new Map(Object.entries(units).map(([u, count]) => [u, Math.max(0, count)])));
  }

  const coveredEndpoints: string[] = [];
  const missingEndpoints: string[] = [];
  const missingAudiences: string[] = [];
  const badHosts: string[] = [];

  for (const ep of blindEndpoints) {
    const desc = descriptors[ep];
    const aud = desc?.audience;
    let covered = false;
    if (aud) {
      const audUnits = byUnit.get(aud);
      if (audUnits) {
        const descriptorSupportsRequired =
          !desc?.units?.length || desc.units.some((u) => u.unit === requiredUnit);
        if (descriptorSupportsRequired && (audUnits.get(requiredUnit) ?? 0) > 0) {
          audUnits.set(requiredUnit, (audUnits.get(requiredUnit) ?? 1) - 1);
          covered = true;
        }
      }
    }

    if (covered) {
      coveredEndpoints.push(ep);
      continue;
    }

    missingEndpoints.push(ep);
    if (aud && !missingAudiences.includes(aud)) {
      missingAudiences.push(aud);
    }
    if (desc && !isMintAcceptedByDescriptor(inviteMintUrl, desc)) {
      badHosts.push(formatEndpointHost(ep));
    }
  }

  const incompatibleMintMessage = missingEndpoints.length > 0 && badHosts.length > 0
    ? `${badHosts.join(', ')} does not accept storage tokens from ${formatEndpointHost(inviteMintUrl)}. Remove it or switch to a compatible node.`
    : null;

  return {
    totalEndpoints: blindEndpoints.length,
    coveredEndpoints,
    missingEndpoints,
    missingAudiences,
    needsInvite: !incompatibleMintMessage && missingEndpoints.length > 0,
    incompatibleMintMessage,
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
        : entry.kind === 'blind-token' ? { label: 'Storage invite', tone: 'warning' as const } : undefined;
  const unknown = entry.capabilities?.unknownRequirements ?? [];
  return [
    ...(primary ? [primary] : []),
    ...(entry.requiresTermsOfService ? [{ label: '+ Terms', tone: 'warning' as const }] : []),
    ...(unknown.length > 0 ? [{ label: 'Extra requirements', tone: 'warning' as const, title: `Unrecognized requirements: ${unknown.join(', ')}` }] : []),
  ];
}
