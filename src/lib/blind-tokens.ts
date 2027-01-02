import { RSABSSA } from '@cloudflare/blindrsa-ts';

export const DEFAULT_MINT_URL = 'https://mint.enbox.id';
export const STORAGE_UNIT_PRIMARY = 'storage-1gb-1yr';
export const STORAGE_UNIT_AGENT = 'storage-50mb-1yr';
export const RSA_MODULUS_BYTES = 256;
export const RAW_TOKEN_BYTES = 32;
export const KID_REGEX = /^([a-z0-9-]+):([a-z0-9-]+):(\d{4}-Q[1-4])$/;

const CANONICAL_AUDIENCE_BY_HOST: Readonly<Record<string, string>> = {
  'cf-east.dwn.enbox.id': 'dwn-cf-east',
  'cf-west.dwn.enbox.id': 'dwn-cf-west',
};

const CANONICAL_HOST_BY_AUDIENCE: Readonly<Record<string, string>> = {
  'dwn-cf-east': 'cf-east.dwn.enbox.id',
  'dwn-cf-west': 'cf-west.dwn.enbox.id',
};

export interface ParsedKeyId {
  kid: string;
  aud: string;
  unit: string;
  epoch: string;
}

export interface BlindIssuerJwk {
  kty: 'RSA';
  n: string;
  e: string;
  alg: 'PS384';
  use: 'sig';
  kid: string;
  aud: string;
  unit: string;
  epoch: string;
  notAfter: string;
  redeemBefore: string;
  active: boolean;
}

export interface MintUnitSpec {
  aud: string;
  unit: string;
  description?: string;
}

export interface MintConfigDocument {
  version: 2;
  issuer: string;
  suite: 'RSABSSA-SHA384-PSS-Randomized';
  units: MintUnitSpec[];
  currentEpoch: string;
  keys: BlindIssuerJwk[];
  issuedAt: string;
}

export interface InviteGrantSpec {
  aud: string;
  unit: string;
  count: number;
}

export interface InviteScopeSummary {
  remainingUses: number;
  grants: InviteGrantSpec[];
}

export interface InviteCheckResponse {
  valid: boolean;
  template?: string;
  expiresAt?: string | null;
  scopes: {
    storage?: InviteScopeSummary;
    [scope: string]: InviteScopeSummary | undefined;
  };
  /** Normalized (trimmed) invite code that this check was validated against. */
  checkedCode?: string;
}

export interface StorageHandoffPreview {
  valid: true;
  scope: 'storage';
  grants: InviteGrantSpec[];
  expiresAt: string;
}

export interface BlindedRequestItem {
  kid: string;
  blindedMsg: string;
}

export interface BlindSignatureItem {
  kid: string;
  blindSig: string;
}

export interface BlindToken {
  kid: string;
  msg: string;
  sig: string;
}

export interface PreparedBlindState {
  kid: string;
  preparedMsg: Uint8Array;
  blindedMsg: Uint8Array;
  inv: Uint8Array;
}

export interface SerializedPreparedBlindState { kid: string; preparedMsg: string; blindedMsg: string; inv: string; }

export interface StorageLeaseUnitSpec {
  unit: string;
  bytes: number;
  durationSeconds: number;
}

export interface ServerBlindTokenDescriptor {
  audience: string;
  issuerUrls: string[];
  units: StorageLeaseUnitSpec[];
  registrationUrl: string;
  quotaUrl: string;
}

export interface DwnStorageLease {
  leaseId: string;
  bytes: number;
  expiresAt: string;
  active: boolean;
}

export interface DwnQuotaResponse {
  did: string;
  registered: boolean;
  suspended: boolean;
  quotaEnforced: boolean;
  storage: {
    usedBytes: number;
    limitBytes: number;
    remainingBytes: number | null;
    messageCount: number;
    maxMessages: number;
  };
  leases: DwnStorageLease[];
}

export interface DwnRegistrationBlindTokenResult {
  success: boolean;
  grantedBytes?: number;
  totalStorageBytes?: number;
  activeLeases?: number;
}

export interface DidSignerLike {
  algorithm: string;
  keyId: string;
  sign(params: { data: Uint8Array }): Promise<Uint8Array>;
}

export interface DidPopAgentLike {
  agentDid?: {
    uri: string;
    getSigner?: () => Promise<DidSignerLike>;
  };
  identity?: {
    get?: (params: { didUri: string }) => Promise<{
      did?: { getSigner?: () => Promise<DidSignerLike> };
    } | undefined>;
  };
}

export class BlindTokenHttpError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly detail: string;

  constructor(message: string, options: { status: number; code?: string; detail: string }) {
    super(message);
    this.name = 'BlindTokenHttpError';
    this.status = options.status;
    this.code = options.code;
    this.detail = options.detail;
  }
}

const LOCAL_SERVICE_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const BASE64URL_REGEX = /^[A-Za-z0-9_-]*$/;

export function normalizeBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

export function validateBlindTokenServiceUrl(
  url: string,
  label = 'Service URL',
  options?: { allowQuery?: boolean },
): string {
  const trimmed = url.trim();
  if (trimmed.length === 0) throw new Error(`${label} cannot be empty`);

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`${label} must be a valid absolute URL`);
  }

  const isDevLoopback =
    Boolean(import.meta.env?.DEV) &&
    parsed.protocol === 'http:' &&
    LOCAL_SERVICE_HOSTS.has(parsed.hostname);

  if (parsed.protocol !== 'https:' && !isDevLoopback) throw new Error(`${label} must use HTTPS`);
  if (parsed.username !== '' || parsed.password !== '') throw new Error(`${label} cannot contain credentials`);
  if (parsed.hash !== '') throw new Error(`${label} cannot contain a URL fragment`);
  if (!options?.allowQuery && parsed.search !== '') throw new Error(`${label} cannot contain a query string`);

  return options?.allowQuery && parsed.search !== ''
    ? parsed.toString()
    : normalizeBaseUrl(parsed.toString());
}

export function resolveSameOriginEndpointUrl(
  endpoint: string,
  candidateUrl: string | undefined,
  defaultPath: string,
  label: string,
): string {
  const normalizedEndpoint = validateBlindTokenServiceUrl(endpoint, 'DWN endpoint');
  const endpointOrigin = new URL(normalizedEndpoint).origin;
  const trimmedCandidate = candidateUrl?.trim();
  if (!trimmedCandidate) return `${normalizedEndpoint}${defaultPath}`;

  const validatedCandidate = validateBlindTokenServiceUrl(trimmedCandidate, label, { allowQuery: true });
  const targetOrigin = new URL(validatedCandidate).origin;
  if (targetOrigin !== endpointOrigin) {
    throw new Error(`${label} origin (${targetOrigin}) must match DWN endpoint origin (${endpointOrigin})`);
  }
  return validatedCandidate;
}

/** Strict canonical host <-> audience binding for Enbox Cloud DWNs. */
export function getCanonicalAudienceForEndpoint(endpoint: string): string | null {
  try {
    return CANONICAL_AUDIENCE_BY_HOST[new URL(endpoint).hostname.toLowerCase()] ?? null;
  } catch {
    return null;
  }
}

export function getCanonicalEndpointForAudience(audience: string): string | null {
  const host = CANONICAL_HOST_BY_AUDIENCE[audience];
  return host ? `https://${host}` : null;
}

export function isCanonicalEndpointAudienceMatch(endpoint: string, audience: string): boolean {
  const expectedAudience = getCanonicalAudienceForEndpoint(endpoint);
  const expectedHost = CANONICAL_HOST_BY_AUDIENCE[audience];
  if (!expectedAudience || !expectedHost) return false;
  return expectedAudience === audience && new URL(endpoint).hostname.toLowerCase() === expectedHost;
}

export function isCanonicalAudienceClaimValid(endpoint: string, audience: string): boolean {
  const expectedAudience = getCanonicalAudienceForEndpoint(endpoint);
  const expectedHost = CANONICAL_HOST_BY_AUDIENCE[audience];
  if (expectedAudience !== null) return audience === expectedAudience;
  if (expectedHost !== undefined) return false;
  return true;
}

export function isDefaultMintAcceptedByDescriptor(descriptor: ServerBlindTokenDescriptor): boolean {
  return descriptor.issuerUrls.some((candidate) => {
    try {
      return validateBlindTokenServiceUrl(candidate, 'Mint URL') === DEFAULT_MINT_URL;
    } catch {
      return false;
    }
  });
}

/** Strict role-unit binding: 1 GB ONLY to profile `ownerDid !== agentDid`, 50 MB ONLY to `agentDid`. */
export function getRequiredStorageUnitForDid(targetDid: string, agentDid?: string): string {
  return agentDid && targetDid === agentDid ? STORAGE_UNIT_AGENT : STORAGE_UNIT_PRIMARY;
}

export function isStorageUnitAllowedForDid(unit: string, targetDid: string, agentDid?: string): boolean {
  if (!targetDid) return false;
  if (unit === STORAGE_UNIT_PRIMARY) return Boolean(agentDid ? targetDid !== agentDid : true);
  if (unit === STORAGE_UNIT_AGENT) return Boolean(agentDid && targetDid === agentDid);
  return false;
}

export function assertStorageUnitAllowedForDid(unit: string, targetDid: string, agentDid?: string): void {
  if (unit === STORAGE_UNIT_PRIMARY) {
    if (!targetDid || (agentDid && targetDid === agentDid)) {
      throw new Error(`${STORAGE_UNIT_PRIMARY} can only be deposited to a profile DID, never the agent DID.`);
    }
    return;
  }
  if (unit === STORAGE_UNIT_AGENT) {
    if (!agentDid || targetDid !== agentDid) {
      throw new Error(`${STORAGE_UNIT_AGENT} can only be deposited to the wallet agent DID.`);
    }
    return;
  }
  throw new Error(`Unsupported storage unit: ${unit}`);
}

export function isTokenAlreadySpentError(error: unknown): boolean {
  return error instanceof BlindTokenHttpError
    && error.status === 409
    && (error.code === 'TokenAlreadySpent' || /already\s+spent/i.test(error.detail));
}

export function toBase64Url(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, Math.min(i + chunkSize, bytes.byteLength)));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function fromBase64Url(input: string): Uint8Array {
  if (typeof input !== 'string' || !BASE64URL_REGEX.test(input)) throw new Error('Invalid base64url encoding');
  if (input.length % 4 === 1) throw new Error('Invalid base64url length');

  const padded = input.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (input.length % 4)) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

export function formatKeyId(aud: string, unit: string, epoch: string): string {
  const kid = `${aud}:${unit}:${epoch}`;
  if (!KID_REGEX.test(kid)) throw new Error(`Invalid key ID components: ${kid}`);
  return kid;
}

export function parseKeyId(kid: string): ParsedKeyId | null {
  if (typeof kid !== 'string') return null;
  const match = KID_REGEX.exec(kid);
  return match ? { kid, aud: match[1]!, unit: match[2]!, epoch: match[3]! } : null;
}

export async function importPublicIssuerKey(jwk: BlindIssuerJwk): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'jwk',
    { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: jwk.alg, ext: true },
    { name: 'RSA-PSS', hash: 'SHA-384' },
    true,
    ['verify'],
  );
}

export async function createBlindedToken(
  publicKey: CryptoKey,
  kid: string,
): Promise<{ state: PreparedBlindState; request: BlindedRequestItem }> {
  if (!parseKeyId(kid)) throw new Error(`Invalid key ID: ${kid}`);
  const suite = RSABSSA.SHA384.PSS.Randomized({ supportsRSARAW: false });
  const raw = crypto.getRandomValues(new Uint8Array(RAW_TOKEN_BYTES));
  const preparedMsg = suite.prepare(raw);
  const { blindedMsg, inv } = await suite.blind(publicKey, preparedMsg);
  return {
    state: { kid, preparedMsg, blindedMsg, inv },
    request: { kid, blindedMsg: toBase64Url(blindedMsg) },
  };
}

export async function finalizeBlindToken(
  publicKey: CryptoKey,
  state: PreparedBlindState,
  blindSigBase64Url: string,
): Promise<BlindToken> {
  const blindSig = fromBase64Url(blindSigBase64Url);
  if (blindSig.byteLength !== RSA_MODULUS_BYTES) {
    throw new Error(`blindSig must be ${RSA_MODULUS_BYTES} bytes, received ${blindSig.byteLength}`);
  }
  const suite = RSABSSA.SHA384.PSS.Randomized({ supportsRSARAW: false });
  const sig = await suite.finalize(publicKey, state.preparedMsg, blindSig, state.inv);
  return { kid: state.kid, msg: toBase64Url(state.preparedMsg), sig: toBase64Url(sig) };
}

function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    void promise.catch(() => {});
    return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (v) => { signal.removeEventListener('abort', onAbort); resolve(v); },
      (e) => { signal.removeEventListener('abort', onAbort); reject(e); },
    );
  });
}

async function readErrorPayload(res: Response, signal?: AbortSignal): Promise<{ code?: string; detail: string }> {
  const text = typeof res.text === 'function' ? await raceAbort(res.text(), signal) : '';
  try {
    const parsed = JSON.parse(text) as { message?: string; detail?: string; code?: string };
    return {
      code: typeof parsed.code === 'string' ? parsed.code : undefined,
      detail: parsed.detail || parsed.message || parsed.code || text || `HTTP ${res.status}`,
    };
  } catch {
    return { detail: text || `HTTP ${res.status}` };
  }
}

export async function fetchMintConfig(
  options?: { fetchFn?: typeof fetch; signal?: AbortSignal },
): Promise<MintConfigDocument> {
  const fetchFn = options?.fetchFn ?? fetch;
  const signal = options?.signal;
  const res = await raceAbort(
    signal
      ? fetchFn(`${DEFAULT_MINT_URL}/.well-known/mint-config.json`, { signal })
      : fetchFn(`${DEFAULT_MINT_URL}/.well-known/mint-config.json`),
    signal,
  );
  if (!res.ok) {
    const err = await readErrorPayload(res, signal);
    throw new BlindTokenHttpError(`Failed to fetch mint config (${res.status}): ${err.detail}`, {
      status: res.status, code: err.code, detail: err.detail,
    });
  }
  const config = (await raceAbort(res.json(), signal)) as Partial<MintConfigDocument>;
  if (config?.version !== 2 || !Array.isArray(config.keys) || typeof config.currentEpoch !== 'string') {
    throw new Error('Mint config is invalid or unsupported (expected version 2).');
  }
  return config as MintConfigDocument;
}

export async function checkInviteCode(
  code: string,
  options?: { fetchFn?: typeof fetch; signal?: AbortSignal },
): Promise<InviteCheckResponse> {
  const trimmed = code.trim();
  const fetchFn = options?.fetchFn ?? fetch;
  const signal = options?.signal;
  const res = await raceAbort(
    fetchFn(`${DEFAULT_MINT_URL}/v1/invites/check`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: trimmed }),
      ...(signal ? { signal } : {}),
    }),
    signal,
  );
  if (!res.ok) {
    const err = await readErrorPayload(res, signal);
    throw new BlindTokenHttpError(`Invite check failed (${res.status}): ${err.detail}`, {
      status: res.status, code: err.code, detail: err.detail,
    });
  }
  const body = (await raceAbort(res.json(), signal)) as InviteCheckResponse;
  return { ...body, checkedCode: trimmed };
}

export async function previewStorageHandoff(
  handoffId: string,
  options?: { fetchFn?: typeof fetch; signal?: AbortSignal },
): Promise<StorageHandoffPreview> {
  const trimmed = handoffId.trim();
  const fetchFn = options?.fetchFn ?? fetch;
  const signal = options?.signal;
  const res = await raceAbort(
    fetchFn(`${DEFAULT_MINT_URL}/v1/handoff/${encodeURIComponent(trimmed)}`, {
      ...(signal ? { signal } : {}),
    }),
    signal,
  );
  if (!res.ok) {
    const err = await readErrorPayload(res, signal);
    throw new BlindTokenHttpError(`Storage handoff preview failed (${res.status}): ${err.detail}`, {
      status: res.status, code: err.code, detail: err.detail,
    });
  }
  const body = (await raceAbort(res.json(), signal)) as Partial<StorageHandoffPreview>;
  if (body?.valid !== true || body.scope !== 'storage' || !Array.isArray(body.grants) || body.grants.length === 0) {
    throw new Error('Storage handoff response is invalid.');
  }
  return body as StorageHandoffPreview;
}

async function getIssuerKey(
  config: MintConfigDocument, kid: string, activeOnly: boolean, cache: Map<string, CryptoKey>,
): Promise<CryptoKey> {
  const cached = cache.get(kid);
  if (cached) return cached;
  const jwk = config.keys.find((entry) => entry.kid === kid && (!activeOnly || entry.active));
  if (!jwk) throw new Error(`Mint config does not contain ${activeOnly ? 'an active' : 'a'} signing key for ${kid}`);
  const key = await importPublicIssuerKey(jwk);
  cache.set(kid, key);
  return key;
}

export async function redeemStorageGrantFromMint(
  params: ({ code: string } | { handoffId: string }) & {
    grants?: readonly InviteGrantSpec[];
    requestId?: string;
    prepared?: readonly SerializedPreparedBlindState[];
    onPrepared?: (prepared: SerializedPreparedBlindState[], requestId: string) => Promise<void>;
    onRedeemHttpError?: (err: BlindTokenHttpError) => Promise<void>;
    config?: MintConfigDocument;
    fetchFn?: typeof fetch;
    signal?: AbortSignal;
  },
): Promise<{ tokens: BlindToken[]; epoch: string; grants: InviteGrantSpec[]; config: MintConfigDocument }> {
  const fetchFn = params.fetchFn ?? fetch;
  const signal = params.signal;
  const keyCache = new Map<string, CryptoKey>();
  let config = params.config;
  let grants: InviteGrantSpec[] | undefined;
  let prepared: SerializedPreparedBlindState[];
  const requestId = params.requestId ?? crypto.randomUUID();

  if (params.prepared?.length) {
    prepared = [...params.prepared];
  } else {
    config ??= await fetchMintConfig({ fetchFn, signal });
    if (params.grants?.length) grants = [...params.grants];
    else if ('handoffId' in params) grants = (await previewStorageHandoff(params.handoffId, { fetchFn, signal })).grants;
    else {
      const checked = await checkInviteCode(params.code, { fetchFn, signal });
      const s = checked.scopes?.storage;
      if (!checked.valid || !s || s.remainingUses <= 0 || s.grants.length === 0) {
        throw new Error('This storage invite code is invalid, already used, or expired.');
      }
      grants = s.grants;
    }
    prepared = [];
    for (const grant of grants) {
      if (!Number.isInteger(grant.count) || grant.count <= 0) throw new Error(`Invalid storage grant count for ${grant.aud}:${grant.unit}`);
      const kid = formatKeyId(grant.aud, grant.unit, config.currentEpoch);
      const publicKey = await getIssuerKey(config, kid, true, keyCache);
      for (let i = 0; i < grant.count; i += 1) {
        const { state, request } = await createBlindedToken(publicKey, kid);
        prepared.push({ kid, preparedMsg: toBase64Url(state.preparedMsg), blindedMsg: request.blindedMsg, inv: toBase64Url(state.inv) });
      }
    }
    if (prepared.length === 0) throw new Error('No storage grants available to redeem.');
    await params.onPrepared?.(prepared, requestId);
  }

  const outputs = prepared.map(({ kid, blindedMsg }) => ({ kid, blindedMsg }));
  const payload = 'handoffId' in params
    ? { handoffId: params.handoffId.trim(), scope: 'storage' as const, outputs, requestId }
    : { code: params.code.trim(), scope: 'storage' as const, outputs, requestId };

  const res = await raceAbort(
    fetchFn(`${DEFAULT_MINT_URL}/v1/invites/redeem`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload), ...(signal ? { signal } : {}),
    }),
    signal,
  );
  if (!res.ok) {
    const err = await readErrorPayload(res, signal);
    const httpErr = new BlindTokenHttpError(`Storage grant redemption failed (${res.status}): ${err.detail}`, {
      status: res.status, code: err.code, detail: err.detail,
    });
    await params.onRedeemHttpError?.(httpErr);
    throw httpErr;
  }

  const body = (await raceAbort(res.json(), signal)) as { epoch?: string; signatures: BlindSignatureItem[] };
  if (!Array.isArray(body.signatures) || body.signatures.length !== prepared.length) {
    throw new Error(`Expected ${prepared.length} blind signatures, received ${body.signatures?.length ?? 0}`);
  }
  const resolvedConfig = config ?? (await fetchMintConfig({ fetchFn, signal }));
  const grantMap = new Map<string, InviteGrantSpec>();
  const tokens: BlindToken[] = [];
  for (let i = 0; i < prepared.length; i += 1) {
    const item = prepared[i]!;
    const sigItem = body.signatures[i]!;
    if (sigItem.kid !== item.kid) throw new Error(`Signature kid mismatch at index ${i}: expected ${item.kid}, got ${sigItem.kid}`);
    const p = parseKeyId(item.kid);
    if (p) grantMap.set(`${p.aud}:${p.unit}`, { aud: p.aud, unit: p.unit, count: (grantMap.get(`${p.aud}:${p.unit}`)?.count ?? 0) + 1 });
    const publicKey = await getIssuerKey(resolvedConfig, item.kid, false, keyCache);
    tokens.push(await finalizeBlindToken(publicKey, {
      kid: item.kid, preparedMsg: fromBase64Url(item.preparedMsg),
      blindedMsg: fromBase64Url(item.blindedMsg), inv: fromBase64Url(item.inv),
    }, sigItem.blindSig));
  }
  return { tokens, epoch: body.epoch ?? resolvedConfig.currentEpoch, grants: grants ?? [...grantMap.values()], config: resolvedConfig };
}

export function doesStorageGrantsCoverAudiences(
  grants: readonly InviteGrantSpec[],
  requiredAudiences?: readonly string[],
): boolean {
  if (!requiredAudiences || requiredAudiences.length === 0) return grants.length > 0;
  return requiredAudiences.every((aud) =>
    grants.some((g) => g.aud === aud && g.unit === STORAGE_UNIT_PRIMARY && g.count > 0),
  );
}

export function isMatchingValidInviteCheck(
  preview: InviteCheckResponse | null | undefined,
  code: string,
  requiredAudiences?: readonly string[],
): boolean {
  const trimmed = code.trim();
  const storage = preview?.scopes?.storage;
  if (!trimmed || !preview?.valid || !storage || storage.remainingUses <= 0 || preview.checkedCode !== trimmed) {
    return false;
  }
  return doesStorageGrantsCoverAudiences(storage.grants, requiredAudiences);
}

export async function validateStorageInviteCode(params: {
  code: string;
  requiredAudiences?: readonly string[];
  cachedPreview?: InviteCheckResponse | null;
  fetchFn?: typeof fetch;
  signal?: AbortSignal;
}): Promise<{ code: string; preview: InviteCheckResponse }> {
  const trimmed = params.code.trim();
  if (!trimmed) throw new Error('Enter an Enbox Cloud storage invite code first.');
  if (isMatchingValidInviteCheck(params.cachedPreview, trimmed, params.requiredAudiences)) {
    return { code: trimmed, preview: params.cachedPreview! };
  }
  const preview = await checkInviteCode(trimmed, { fetchFn: params.fetchFn, signal: params.signal });
  const storage = preview.scopes?.storage;
  if (!preview.valid || !storage || storage.remainingUses <= 0 || storage.grants.length === 0) {
    throw new Error('This storage invite code is invalid, already used, or expired.');
  }
  if (!doesStorageGrantsCoverAudiences(storage.grants, params.requiredAudiences)) {
    throw new Error('This invite code does not include storage for all selected cloud DWN nodes.');
  }
  return { code: trimmed, preview };
}

export function formatStorageGrantsSummary(grants: readonly InviteGrantSpec[]): string {
  if (grants.some((g) => g.unit === STORAGE_UNIT_PRIMARY)) return '1 GB cloud storage for 1 year';
  if (grants.some((g) => g.unit === STORAGE_UNIT_AGENT)) return '50 MB sync storage for 1 year';
  return 'Cloud storage';
}

export interface EndpointBlindTokenInfo {
  endpoint: string;
  registrationRequirements: string[];
  blindToken?: ServerBlindTokenDescriptor;
}

const INFO_CACHE_TTL_MS = 60_000;
const endpointInfoCache = new Map<string, { fetchedAt: number; info: EndpointBlindTokenInfo }>();

export function clearEndpointBlindTokenCache(endpoint?: string): void {
  if (endpoint) endpointInfoCache.delete(normalizeBaseUrl(endpoint));
  else endpointInfoCache.clear();
}

export async function fetchEndpointBlindTokenInfo(
  endpoint: string,
  options?: { fetchFn?: typeof fetch; forceRefresh?: boolean; nowMs?: number; signal?: AbortSignal },
): Promise<EndpointBlindTokenInfo> {
  const normalized = validateBlindTokenServiceUrl(endpoint, 'DWN endpoint');
  const nowMs = options?.nowMs ?? Date.now();
  if (!options?.fetchFn && !options?.forceRefresh) {
    const cached = endpointInfoCache.get(normalized);
    if (cached && nowMs - cached.fetchedAt < INFO_CACHE_TTL_MS) return cached.info;
  }

  const fetchFn = options?.fetchFn ?? fetch;
  const res = await raceAbort(
    options?.signal ? fetchFn(`${normalized}/info`, { signal: options.signal }) : fetchFn(`${normalized}/info`),
    options?.signal,
  );
  if (!res.ok) {
    const err = await readErrorPayload(res, options?.signal);
    throw new BlindTokenHttpError(`Failed to fetch server info (${res.status}): ${err.detail}`, {
      status: res.status, code: err.code, detail: err.detail,
    });
  }

  const body = (await raceAbort(res.json(), options?.signal)) as {
    registrationRequirements?: unknown;
    blindToken?: ServerBlindTokenDescriptor;
  };
  const info: EndpointBlindTokenInfo = {
    endpoint: normalized,
    registrationRequirements: Array.isArray(body.registrationRequirements)
      ? body.registrationRequirements.filter((item): item is string => typeof item === 'string')
      : [],
    blindToken: body.blindToken,
  };
  if (!options?.fetchFn) endpointInfoCache.set(normalized, { fetchedAt: nowMs, info });
  return info;
}

export async function postBlindTokenRegistration(params: {
  registrationUrl: string;
  did: string;
  blindTokens: readonly BlindToken[];
  fetchFn?: typeof fetch;
  signal?: AbortSignal;
}): Promise<DwnRegistrationBlindTokenResult> {
  const registrationUrl = validateBlindTokenServiceUrl(params.registrationUrl, 'registrationUrl', { allowQuery: true });
  const fetchFn = params.fetchFn ?? fetch;
  const res = await raceAbort(
    fetchFn(registrationUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ registrationData: { did: params.did }, blindTokens: params.blindTokens }),
      ...(params.signal ? { signal: params.signal } : {}),
    }),
    params.signal,
  );
  if (!res.ok) {
    const err = await readErrorPayload(res, params.signal);
    throw new BlindTokenHttpError(`DWN blind-token registration failed (${res.status}): ${err.detail}`, {
      status: res.status, code: err.code, detail: err.detail,
    });
  }
  return (await raceAbort(res.json(), params.signal)) as DwnRegistrationBlindTokenResult;
}

async function resolveDidSigner(agent: DidPopAgentLike, didUri: string): Promise<DidSignerLike> {
  if (didUri === agent.agentDid?.uri && typeof agent.agentDid.getSigner === 'function') {
    return agent.agentDid.getSigner();
  }
  const identity = await agent.identity?.get?.({ didUri });
  if (typeof identity?.did?.getSigner === 'function') return identity.did.getSigner();
  throw new Error(`No signing key available for DID ${didUri}`);
}

export async function buildDidPopHeader(params: {
  didUri: string;
  audience: string;
  scope?: string;
  signer?: DidSignerLike;
  agent?: DidPopAgentLike;
  lifetimeSeconds?: number;
  nowMs?: number;
}): Promise<string> {
  const signer = params.signer ?? (params.agent ? await resolveDidSigner(params.agent, params.didUri) : undefined);
  if (!signer) throw new Error(`No signer or agent provided for DID ${params.didUri}`);

  const rawKeyId = signer.keyId || '';
  const kid = rawKeyId.startsWith('#')
    ? `${params.didUri}${rawKeyId}`
    : rawKeyId.includes('#') ? rawKeyId : `${params.didUri}#${rawKeyId || '0'}`;

  const encoder = new TextEncoder();
  const headerB64 = toBase64Url(encoder.encode(JSON.stringify({
    alg: signer.algorithm || 'EdDSA', kid, typ: 'dwn-pop+jwt',
  })));
  const iat = Math.floor((params.nowMs ?? Date.now()) / 1000);
  const ttl = Math.min(300, Math.max(1, params.lifetimeSeconds ?? 120));
  const payloadB64 = toBase64Url(encoder.encode(JSON.stringify({
    iss: params.didUri,
    sub: params.didUri,
    aud: normalizeBaseUrl(params.audience),
    scope: params.scope ?? 'registration.quota',
    iat,
    exp: iat + ttl,
  })));

  const signingInput = `${headerB64}.${payloadB64}`;
  const sig = await signer.sign({ data: encoder.encode(signingInput) });
  return `DID-PoP ${signingInput}.${toBase64Url(sig)}`;
}

export async function fetchEndpointQuota(params: {
  endpoint: string;
  didUri: string;
  quotaUrl?: string;
  signer?: DidSignerLike;
  agent?: DidPopAgentLike;
  fetchFn?: typeof fetch;
  nowMs?: number;
  signal?: AbortSignal;
}): Promise<DwnQuotaResponse> {
  const fetchFn = params.fetchFn ?? fetch;
  const endpoint = validateBlindTokenServiceUrl(params.endpoint, 'DWN endpoint');
  const url = resolveSameOriginEndpointUrl(endpoint, params.quotaUrl, '/registration/quota', 'quotaUrl');
  const authHeader = await buildDidPopHeader({
    didUri: params.didUri,
    audience: endpoint,
    scope: 'registration.quota',
    signer: params.signer,
    agent: params.agent,
    nowMs: params.nowMs,
  });

  const res = await raceAbort(
    fetchFn(url, {
      method: 'GET',
      headers: { authorization: authHeader },
      ...(params.signal ? { signal: params.signal } : {}),
    }),
    params.signal,
  );
  if (!res.ok) {
    const err = await readErrorPayload(res, params.signal);
    throw new BlindTokenHttpError(`Failed to fetch storage quota (${res.status}): ${err.detail}`, {
      status: res.status, code: err.code, detail: err.detail,
    });
  }
  return (await raceAbort(res.json(), params.signal)) as DwnQuotaResponse;
}
