import { RSABSSA } from '@cloudflare/blindrsa-ts';

export const DEFAULT_MINT_URL = 'https://mint.enbox.id';
export const RSA_MODULUS_BYTES = 256;
export const RAW_TOKEN_BYTES = 32;
export const PREPARED_MSG_BYTES = 64;
export const RSA_PSS_SALT_LENGTH = 48;
export const KID_REGEX = /^([a-z0-9-]+):([a-z0-9-]+):(\d{4}-Q[1-4])$/;
export const STORAGE_UNIT_1GB_1YR = 'storage-1gb-1yr';
export const STORAGE_UNIT_50MB_1YR = 'storage-50mb-1yr';
export const PENDING_INVITE_REPLAY_WINDOW_MS = 5 * 60 * 1000;
export const SECONDS_PER_YEAR = 365 * 24 * 60 * 60;
export const NON_DWN_INVITE_MESSAGE =
  'This invite includes app-specific benefits — redeem it directly in the app that issued it.';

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

export interface InviteGrantItem {
  aud: string;
  unit: string;
  count: number;
}

export interface InviteTemplateDefinition {
  id?: string;
  label?: string;
  description?: string;
  grants: InviteGrantItem[];
}

export interface MintConfigDocument {
  version: 2;
  issuer: string;
  suite: 'RSABSSA-SHA384-PSS-Randomized';
  units: MintUnitSpec[];
  templates: Record<string, InviteTemplateDefinition | InviteGrantItem[]> | InviteTemplateDefinition[];
  currentEpoch: string;
  keys: BlindIssuerJwk[];
  issuedAt: string;
}

export interface InvitePreview {
  valid: boolean;
  template: string | null;
  label?: string | null;
  grants: InviteGrantItem[];
  remainingUses: number;
  expiresAt: string | null;
  /** Normalized (trimmed) invite code that this preview was validated against. */
  checkedCode?: string;
  /**
   * True when a matching prepared blind batch is persisted in the vault within
   * Mint's 5-minute idempotency window, allowing recovery even if `/info` now
   * reports `valid: false` / `remainingUses: 0`.
   */
  resumable?: boolean;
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

export interface SerializedPreparedBlindState {
  kid: string;
  preparedMsg: string;
  blindedMsg: string;
  inv: string;
}

export interface PendingInviteRedemption {
  inviteCodeHash: string;
  mintUrl: string;
  grants: InviteGrantItem[];
  template?: string | null;
  label?: string | null;
  createdAt: string;
  attemptedAt?: string;
  states: SerializedPreparedBlindState[];
}

export interface PendingInvitePersistence {
  load(inviteCodeHash: string): Promise<PendingInviteRedemption | null>;
  save(record: PendingInviteRedemption): Promise<void>;
  clear(inviteCodeHash: string): Promise<void>;
}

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

export interface StorageGrantsSummary {
  dwnGrants: InviteGrantItem[];
  nonDwnAudiences: string[];
  hasNonDwnGrants: boolean;
  audiences: string[];
  nodeCount: number;
  totalTokenCount: number;
  primaryBytesPerNode: number;
  syncBytesPerNode: number;
  durationLabel: string;
  shortBadge: string;
  detailSummary: string;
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

export class InsufficientStorageTokensError extends Error {
  readonly audience?: string;

  constructor(message?: string, audience?: string) {
    super(message ?? 'Storage invite tokens are required to register with this DWN.');
    this.name = 'InsufficientStorageTokensError';
    this.audience = audience;
  }
}

export class NonDwnInviteError extends Error {
  readonly nonDwnAudiences: string[];

  constructor(nonDwnAudiences: string[], message = NON_DWN_INVITE_MESSAGE) {
    super(message);
    this.name = 'NonDwnInviteError';
    this.nonDwnAudiences = nonDwnAudiences;
  }
}

const LOCAL_SERVICE_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

const KNOWN_STORAGE_UNIT_BYTES: Record<string, number> = {
  [STORAGE_UNIT_1GB_1YR]: 1024 ** 3,
  [STORAGE_UNIT_50MB_1YR]: 50 * 1024 * 1024,
};

const STORAGE_UNIT_PATTERN = /^storage-(\d+)(kb|mb|gb|tb)-(\d+)(yr|d)$/i;

export function isDwnAudience(aud: string): boolean {
  return typeof aud === 'string' && aud.startsWith('dwn-');
}

export function isDwnStorageToken(token: Pick<BlindToken, 'kid'>): boolean {
  const parsed = parseKeyId(token.kid);
  return parsed !== null && isDwnAudience(parsed.aud);
}

/**
 * Returns true when `did` represents a user profile identity rather than the
 * wallet's internal sync identity (`agentDid`).
 */
export function isPrimaryProfileDid(
  did: string | null | undefined,
  agentDid: string | null | undefined,
): boolean {
  return Boolean(did) && (!agentDid || did !== agentDid);
}

/**
 * Single source of truth for strict role-to-storage-unit policy:
 * - Wallet sync identity (`did === agentDid`): strictly `storage-50mb-1yr`.
 * - User profile identities (`did !== agentDid`): strictly `storage-1gb-1yr`.
 */
export function preferredStorageUnitForDid(
  did: string | null | undefined,
  agentDid: string | null | undefined,
): string {
  return Boolean(did) && Boolean(agentDid) && did === agentDid
    ? STORAGE_UNIT_50MB_1YR
    : STORAGE_UNIT_1GB_1YR;
}

/**
 * Counts unspent held storage tokens in `summary` for `audience` matching the
 * strict storage unit for `did` (`50 MiB` for `agentDid`, `1 GiB` for user profiles).
 */
export function getHeldTokenCountForDid(
  summary: {
    serviceTokensByUnit?: Readonly<Record<string, Readonly<Record<string, number>>>>;
    serviceTokensByAudience?: Readonly<Record<string, { byUnit: Readonly<Record<string, number>> }>>;
  } | null | undefined,
  audience: string,
  did: string | null | undefined,
  agentDid: string | null | undefined,
): number {
  if (!summary || !audience) return 0;
  const unit = preferredStorageUnitForDid(did, agentDid);
  return (
    summary.serviceTokensByUnit?.[audience]?.[unit]
    ?? summary.serviceTokensByAudience?.[audience]?.byUnit[unit]
    ?? 0
  );
}

/**
 * Returns true ONLY for a definitive committed-spend 409 (`TokenAlreadySpent`),
 * never for a temporary 60s `TokenReservationPending` reservation.
 */
export function isTokenAlreadySpentError(error: unknown): boolean {
  if (!(error instanceof BlindTokenHttpError) || error.status !== 409) {
    return false;
  }
  if (error.code === 'TokenReservationPending') {
    return false;
  }
  if (error.code === 'TokenAlreadySpent') {
    return true;
  }
  return !error.code && /already\s+spent/i.test(error.detail);
}

/**
 * Returns true when a DWN responds with HTTP 409 indicating a temporary
 * in-flight reservation (`TokenReservationPending`) rather than a committed spend.
 */
export function isTokenReservationPendingError(error: unknown): boolean {
  if (!(error instanceof BlindTokenHttpError) || error.status !== 409) {
    return false;
  }
  return error.code === 'TokenReservationPending'
    || (!isTokenAlreadySpentError(error) && /reserv/i.test(error.detail));
}

const PERMANENT_TOKEN_REJECTION_CODES = new Set([
  'InvalidSignature',
  'TokenExpired',
  'UnknownKeyId',
  'InvalidKeyId',
  'MalformedToken',
  'InvalidAudience',
  'InvalidUnit',
  'InvalidToken',
  'InvalidBlindToken',
  'ExpiredToken',
  'UnknownKey',
]);

const PERMANENT_TOKEN_REJECTION_DETAIL_REGEX =
  /invalid\s+signature|signature\s+verification\s+failed|token\s+expired|signing\s+key.*expired|unknown\s+key|signing\s+key.*not\s+found|malformed\s+token|invalid\s+key\s+id|invalid\s+(token|audience|unit)|token\s+(msg|sig)\s+must\s+be/i;

/**
 * Classifies errors where a submitted blind storage token itself is permanently
 * unusable (invalid signature, expired key, unknown key, malformed token, or
 * definitive `409 TokenAlreadySpent`) and should be removed from the vault.
 *
 * NEVER returns true for transient `5xx`, `429`, `408`, network errors,
 * `409 TokenReservationPending`, or non-token client errors (e.g. `InvalidDid`,
 * `TenantSuspended`).
 */
export function isPermanentTokenRejectionError(error: unknown): boolean {
  if (!(error instanceof BlindTokenHttpError)) {
    return false;
  }
  if (error.status === 409) {
    return isTokenAlreadySpentError(error);
  }
  if (error.status === 400 || error.status === 401 || error.status === 403) {
    if (error.code) {
      return PERMANENT_TOKEN_REJECTION_CODES.has(error.code);
    }
    return PERMANENT_TOKEN_REJECTION_DETAIL_REGEX.test(error.detail);
  }
  return false;
}

export function isPendingInviteRedemptionExpired(
  record: Pick<PendingInviteRedemption, 'createdAt' | 'attemptedAt'>,
  nowMs: number = Date.now(),
  maxAgeMs: number = PENDING_INVITE_REPLAY_WINDOW_MS,
): boolean {
  const refIso = record.attemptedAt ?? record.createdAt;
  const refMs = Date.parse(refIso);
  return !Number.isFinite(refMs) || nowMs - refMs > maxAgeMs;
}

export function getStorageUnitBytes(unit: string): number {
  const known = KNOWN_STORAGE_UNIT_BYTES[unit];
  if (known !== undefined) return known;
  const match = STORAGE_UNIT_PATTERN.exec(unit.trim());
  if (!match) return 0;
  const amount = Number.parseInt(match[1]!, 10);
  if (!Number.isFinite(amount) || amount <= 0) return 0;
  switch (match[2]!.toLowerCase()) {
    case 'kb': return amount * 1024;
    case 'mb': return amount * 1024 ** 2;
    case 'gb': return amount * 1024 ** 3;
    case 'tb': return amount * 1024 ** 4;
    default: return 0;
  }
}

export function getStorageUnitDurationSeconds(unit: string): number {
  const match = STORAGE_UNIT_PATTERN.exec(unit.trim());
  if (!match) return SECONDS_PER_YEAR;
  const amount = Number.parseInt(match[3]!, 10);
  if (!Number.isFinite(amount) || amount <= 0) return SECONDS_PER_YEAR;
  return match[4]!.toLowerCase() === 'yr' ? amount * SECONDS_PER_YEAR : amount * 86_400;
}

export function formatStorageBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  const exp = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const scaled = bytes / 1024 ** exp;
  const isWhole = Math.abs(scaled - Math.round(scaled)) < 0.05;
  return `${isWhole || scaled >= 10 || exp === 0 ? Math.round(scaled).toString() : scaled.toFixed(1)} ${units[exp]}`;
}

export function formatStorageDuration(durationSeconds: number): string {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) return '1 year';
  const days = Math.round(durationSeconds / 86_400);
  if (days >= 365 && days % 365 <= 2) {
    const years = Math.max(1, Math.round(days / 365));
    return years === 1 ? '1 year' : `${years} years`;
  }
  return days === 1 ? '1 day' : `${days} days`;
}

export function formatStorageUnitLabel(unitOrSpec: string | StorageLeaseUnitSpec): string {
  if (typeof unitOrSpec === 'string') {
    const bytes = getStorageUnitBytes(unitOrSpec);
    if (bytes <= 0) return unitOrSpec;
    return `${formatStorageBytes(bytes)} (${formatStorageDuration(getStorageUnitDurationSeconds(unitOrSpec))})`;
  }
  return `${formatStorageBytes(unitOrSpec.bytes)} (${formatStorageDuration(unitOrSpec.durationSeconds)})`;
}

export function normalizeInviteGrants(raw: unknown): InviteGrantItem[] {
  if (!Array.isArray(raw)) return [];
  const grants: InviteGrantItem[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const candidate = item as Partial<InviteGrantItem>;
    const aud = typeof candidate.aud === 'string' ? candidate.aud.trim() : '';
    const unit = typeof candidate.unit === 'string' ? candidate.unit.trim() : '';
    const count = candidate.count;
    if (!aud || !unit || typeof count !== 'number' || !Number.isInteger(count) || count <= 0) {
      continue;
    }
    grants.push({ aud, unit, count });
  }
  return grants;
}

export function findNonDwnAudiences(grants: readonly InviteGrantItem[]): string[] {
  const seen = new Set<string>();
  for (const grant of grants) {
    if (!isDwnAudience(grant.aud)) {
      seen.add(grant.aud);
    }
  }
  return [...seen];
}

export function grantsFromBlindTokens(tokens: readonly Pick<BlindToken, 'kid'>[]): InviteGrantItem[] {
  const counts = new Map<string, InviteGrantItem>();
  for (const token of tokens) {
    const parsed = parseKeyId(token.kid);
    if (!parsed) continue;
    const key = `${parsed.aud}:${parsed.unit}`;
    const existing = counts.get(key);
    if (existing) {
      existing.count += 1;
    } else {
      counts.set(key, { aud: parsed.aud, unit: parsed.unit, count: 1 });
    }
  }
  return [...counts.values()];
}

export function expandGrants(grants: readonly InviteGrantItem[]): Array<{ aud: string; unit: string }> {
  const expanded: Array<{ aud: string; unit: string }> = [];
  for (const grant of grants) {
    if (!Number.isInteger(grant.count) || grant.count <= 0) {
      throw new Error(`Invalid grant count for ${grant.aud}:${grant.unit}: ${grant.count}`);
    }
    for (let i = 0; i < grant.count; i += 1) {
      expanded.push({ aud: grant.aud, unit: grant.unit });
    }
  }
  return expanded;
}

export function summarizeStorageGrants(grants: readonly InviteGrantItem[]): StorageGrantsSummary {
  const dwnGrants = grants.filter((g) => isDwnAudience(g.aud) && g.count > 0);
  const nonDwnAudiences = findNonDwnAudiences(grants);
  const byAudience = new Map<string, Array<{ unit: string; bytes: number; durationSeconds: number }>>();
  let totalTokenCount = 0;

  for (const grant of dwnGrants) {
    totalTokenCount += grant.count;
    const list = byAudience.get(grant.aud) ?? [];
    const bytes = getStorageUnitBytes(grant.unit);
    const durationSeconds = getStorageUnitDurationSeconds(grant.unit);
    for (let i = 0; i < grant.count; i += 1) {
      list.push({ unit: grant.unit, bytes, durationSeconds });
    }
    byAudience.set(grant.aud, list);
  }

  const audiences = [...byAudience.keys()];
  const nodeCount = audiences.length;

  let primaryBytesPerNode = 0;
  let syncBytesPerNode = 0;
  let durationSeconds = SECONDS_PER_YEAR;

  if (nodeCount > 0) {
    const perNodeSummaries = audiences.map((aud) => {
      const items = [...(byAudience.get(aud) ?? [])].sort((a, b) => b.bytes - a.bytes);
      const primary = items[0];
      const sync = items.length > 1 ? items[items.length - 1] : undefined;
      const primaryTotal = items.length >= 2 && items[0]!.unit !== items[items.length - 1]!.unit
        ? items.slice(0, -1).reduce((sum, item) => sum + item.bytes, 0)
        : items.reduce((sum, item) => sum + item.bytes, 0);
      const syncTotal = items.length >= 2 && items[0]!.unit !== items[items.length - 1]!.unit
        ? (sync?.bytes ?? 0)
        : 0;
      return {
        primaryBytes: primaryTotal,
        syncBytes: syncTotal,
        durationSeconds: primary?.durationSeconds ?? SECONDS_PER_YEAR,
      };
    });

    primaryBytesPerNode = Math.min(...perNodeSummaries.map((s) => s.primaryBytes));
    syncBytesPerNode = Math.min(...perNodeSummaries.map((s) => s.syncBytes));
    durationSeconds = perNodeSummaries[0]?.durationSeconds ?? SECONDS_PER_YEAR;
  }

  const durationLabel = formatStorageDuration(durationSeconds);
  const shortDuration = durationLabel === '1 year' ? 'yr' : durationLabel;
  const shortBadge = primaryBytesPerNode > 0
    ? `${formatStorageBytes(primaryBytesPerNode)}/${shortDuration}`
    : `${totalTokenCount} storage ${totalTokenCount === 1 ? 'token' : 'tokens'}`;

  let detailSummary: string;
  if (primaryBytesPerNode > 0 && syncBytesPerNode > 0) {
    detailSummary = `${formatStorageBytes(primaryBytesPerNode)} + ${formatStorageBytes(syncBytesPerNode)} sync per node (${durationLabel})`;
  } else if (primaryBytesPerNode > 0) {
    detailSummary = `${formatStorageBytes(primaryBytesPerNode)} per node (${durationLabel})`;
  } else {
    detailSummary = `${totalTokenCount} storage ${totalTokenCount === 1 ? 'token' : 'tokens'}`;
  }

  return {
    dwnGrants,
    nonDwnAudiences,
    hasNonDwnGrants: nonDwnAudiences.length > 0,
    audiences,
    nodeCount,
    totalTokenCount,
    primaryBytesPerNode,
    syncBytesPerNode,
    durationLabel,
    shortBadge,
    detailSummary,
  };
}

export function normalizeBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

export function validateBlindTokenServiceUrl(
  url: string,
  label = 'Service URL',
  options?: { allowQuery?: boolean },
): string {
  const trimmed = url.trim();
  if (trimmed.length === 0) {
    throw new Error(`${label} cannot be empty`);
  }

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

  if (parsed.protocol !== 'https:' && !isDevLoopback) {
    throw new Error(`${label} must use HTTPS`);
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new Error(`${label} cannot contain credentials`);
  }
  if (parsed.hash !== '') {
    throw new Error(`${label} cannot contain a URL fragment`);
  }
  if (!options?.allowQuery && parsed.search !== '') {
    throw new Error(`${label} cannot contain a query string`);
  }

  if (options?.allowQuery && parsed.search !== '') {
    return parsed.toString();
  }
  return normalizeBaseUrl(parsed.toString());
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
  if (!trimmedCandidate) {
    return `${normalizedEndpoint}${defaultPath}`;
  }

  const validatedCandidate = validateBlindTokenServiceUrl(trimmedCandidate, label, {
    allowQuery: true,
  });
  const targetOrigin = new URL(validatedCandidate).origin;
  if (targetOrigin !== endpointOrigin) {
    throw new Error(
      `${label} origin (${targetOrigin}) must match DWN endpoint origin (${endpointOrigin})`,
    );
  }
  return validatedCandidate;
}

export function isMintAcceptedByDescriptor(
  mintUrl: string,
  descriptor: ServerBlindTokenDescriptor,
): boolean {
  const issuerUrls = descriptor.issuerUrls.map((u) => u.trim()).filter(Boolean);
  if (issuerUrls.length === 0) {
    return true;
  }

  let normalizedMint: string;
  try {
    normalizedMint = validateBlindTokenServiceUrl(mintUrl, 'Mint URL');
  } catch {
    return false;
  }

  return issuerUrls.some((candidate) => {
    try {
      return validateBlindTokenServiceUrl(candidate, 'Mint URL') === normalizedMint;
    } catch {
      return false;
    }
  });
}

export function getTrustedMintUrlsFromDescriptors(
  descriptors?: Readonly<Record<string, ServerBlindTokenDescriptor>> | readonly ServerBlindTokenDescriptor[],
): string[] {
  const urls = new Set<string>();
  const list = !descriptors
    ? []
    : Array.isArray(descriptors)
      ? descriptors
      : Object.values(descriptors);
  for (const desc of list) {
    for (const issuerUrl of desc.issuerUrls ?? []) {
      try {
        urls.add(validateBlindTokenServiceUrl(issuerUrl, 'Mint URL'));
      } catch {
        // Ignore invalid issuer URLs
      }
    }
  }
  return urls.size > 0 ? [...urls] : [DEFAULT_MINT_URL];
}

function normalizeTrustedMintAllowlist(trustedMintUrls?: readonly string[]): string[] {
  const source = trustedMintUrls && trustedMintUrls.length > 0
    ? trustedMintUrls
    : [DEFAULT_MINT_URL];
  const normalized = new Set<string>();
  for (const entry of source) {
    if (typeof entry !== 'string' || !entry.trim()) continue;
    normalized.add(validateBlindTokenServiceUrl(entry, 'Trusted Mint URL'));
  }
  if (normalized.size === 0) {
    normalized.add(validateBlindTokenServiceUrl(DEFAULT_MINT_URL, 'Mint URL'));
  }
  return [...normalized];
}

export function isTrustedMintUrl(
  candidateMintUrl: string,
  trustedMintUrls?: readonly string[],
): boolean {
  try {
    const normalizedCandidate = validateBlindTokenServiceUrl(candidateMintUrl, 'Mint URL');
    const allowlist = normalizeTrustedMintAllowlist(trustedMintUrls);
    return allowlist.includes(normalizedCandidate);
  } catch {
    return false;
  }
}

export function assertTrustedMintUrl(
  candidateMintUrl: string,
  trustedMintUrls?: readonly string[],
): string {
  const normalizedCandidate = validateBlindTokenServiceUrl(candidateMintUrl, 'Mint URL');
  const allowlist = normalizeTrustedMintAllowlist(trustedMintUrls);
  if (!allowlist.includes(normalizedCandidate)) {
    throw new Error(
      `Untrusted storage mint URL (${normalizedCandidate}). Only configured trusted mint issuers are allowed.`,
    );
  }
  return normalizedCandidate;
}

export function resolveMintUrl(issuerUrls?: readonly string[], preferred?: string): string {
  const normalizedIssuers = (issuerUrls ?? [])
    .map((u) => u.trim())
    .filter(Boolean)
    .map((u) => validateBlindTokenServiceUrl(u, 'Mint URL'));

  const trimmedPreferred = preferred?.trim();
  const normalizedPreferred = trimmedPreferred
    ? validateBlindTokenServiceUrl(trimmedPreferred, 'Mint URL')
    : undefined;

  if (normalizedIssuers.length > 0) {
    if (normalizedPreferred && normalizedIssuers.includes(normalizedPreferred)) {
      return normalizedPreferred;
    }
    return normalizedIssuers[0]!;
  }

  return normalizedPreferred ?? DEFAULT_MINT_URL;
}

const BASE64URL_REGEX = /^[A-Za-z0-9_-]*$/;

export function toBase64Url(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.byteLength));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function fromBase64Url(input: string): Uint8Array {
  if (typeof input !== 'string' || !BASE64URL_REGEX.test(input)) {
    throw new Error('Invalid base64url encoding');
  }
  if (input.length % 4 === 1) {
    throw new Error('Invalid base64url length');
  }

  const padded = input.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (input.length % 4)) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export async function hashInviteCode(inviteCode: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(inviteCode.trim()));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

export function formatKeyId(aud: string, unit: string, epoch: string): string {
  const kid = `${aud}:${unit}:${epoch}`;
  if (!KID_REGEX.test(kid)) {
    throw new Error(`Invalid key ID components: ${kid}`);
  }
  return kid;
}

export function parseKeyId(kid: string): ParsedKeyId | null {
  if (typeof kid !== 'string') {
    return null;
  }
  const match = KID_REGEX.exec(kid);
  if (!match) {
    return null;
  }
  return {
    kid,
    aud: match[1]!,
    unit: match[2]!,
    epoch: match[3]!,
  };
}

export function serializePreparedBlindState(state: PreparedBlindState): SerializedPreparedBlindState {
  return {
    kid: state.kid,
    preparedMsg: toBase64Url(state.preparedMsg),
    blindedMsg: toBase64Url(state.blindedMsg),
    inv: toBase64Url(state.inv),
  };
}

export function deserializePreparedBlindState(raw: SerializedPreparedBlindState): PreparedBlindState {
  if (!parseKeyId(raw.kid)) {
    throw new Error(`Invalid persisted key ID: ${raw.kid}`);
  }
  return {
    kid: raw.kid,
    preparedMsg: fromBase64Url(raw.preparedMsg),
    blindedMsg: fromBase64Url(raw.blindedMsg),
    inv: fromBase64Url(raw.inv),
  };
}

export async function importPublicIssuerKey(jwk: BlindIssuerJwk): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'jwk',
    {
      kty: jwk.kty,
      n: jwk.n,
      e: jwk.e,
      alg: jwk.alg,
      ext: true,
    },
    { name: 'RSA-PSS', hash: 'SHA-384' },
    true,
    ['verify'],
  );
}

export async function createBlindedToken(
  publicKey: CryptoKey,
  kid: string,
): Promise<{ state: PreparedBlindState; request: BlindedRequestItem }> {
  if (!parseKeyId(kid)) {
    throw new Error(`Invalid key ID: ${kid}`);
  }
  const suite = RSABSSA.SHA384.PSS.Randomized({ supportsRSARAW: false });
  const raw = crypto.getRandomValues(new Uint8Array(RAW_TOKEN_BYTES));
  const preparedMsg = suite.prepare(raw);
  const { blindedMsg, inv } = await suite.blind(publicKey, preparedMsg);

  return {
    state: {
      kid,
      preparedMsg,
      blindedMsg,
      inv,
    },
    request: {
      kid,
      blindedMsg: toBase64Url(blindedMsg),
    },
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
  return {
    kid: state.kid,
    msg: toBase64Url(state.preparedMsg),
    sig: toBase64Url(sig),
  };
}

export type BlindTokenVerificationResult =
  | { valid: true; jwk: BlindIssuerJwk; parsedKid: ParsedKeyId }
  | { valid: false; code: string; reason: string };

/**
 * Cryptographically verifies an unblinded Mint v2 RSABSSA token against a
 * trusted Mint config JWKS using WebCrypto RSA-PSS SHA-384 (`saltLength: 48`),
 * enforcing key ID format, DWN audience/unit validity, key metadata matching,
 * and `redeemBefore` expiry.
 */
export async function verifyBlindTokenSignature(
  token: BlindToken,
  config: MintConfigDocument,
  options?: {
    requireDwnAudience?: boolean;
    nowMs?: number;
    keyCache?: Map<string, CryptoKey>;
  },
): Promise<BlindTokenVerificationResult> {
  if (
    !token
    || typeof token.kid !== 'string'
    || typeof token.msg !== 'string'
    || typeof token.sig !== 'string'
    || !token.kid
    || !token.msg
    || !token.sig
  ) {
    return { valid: false, code: 'MalformedToken', reason: 'Token must contain kid, msg, and sig strings' };
  }

  const parsedKid = parseKeyId(token.kid);
  if (!parsedKid) {
    return { valid: false, code: 'InvalidKeyId', reason: `Invalid key ID format: ${token.kid}` };
  }

  const requireDwnAudience = options?.requireDwnAudience ?? true;
  if (requireDwnAudience) {
    if (!isDwnAudience(parsedKid.aud)) {
      return {
        valid: false,
        code: 'InvalidAudience',
        reason: `Token audience ${parsedKid.aud} is not a DWN storage audience`,
      };
    }
    if (getStorageUnitBytes(parsedKid.unit) <= 0) {
      return {
        valid: false,
        code: 'InvalidUnit',
        reason: `Token unit ${parsedKid.unit} is not a valid DWN storage unit`,
      };
    }
  }

  let msgBytes: Uint8Array;
  let sigBytes: Uint8Array;
  try {
    msgBytes = fromBase64Url(token.msg);
    sigBytes = fromBase64Url(token.sig);
  } catch (err) {
    return {
      valid: false,
      code: 'MalformedToken',
      reason: err instanceof Error ? err.message : 'Invalid base64url token encoding',
    };
  }

  if (msgBytes.byteLength !== PREPARED_MSG_BYTES) {
    return {
      valid: false,
      code: 'MalformedToken',
      reason: `Token msg must be ${PREPARED_MSG_BYTES} bytes, received ${msgBytes.byteLength}`,
    };
  }
  if (sigBytes.byteLength !== RSA_MODULUS_BYTES) {
    return {
      valid: false,
      code: 'MalformedToken',
      reason: `Token sig must be ${RSA_MODULUS_BYTES} bytes, received ${sigBytes.byteLength}`,
    };
  }

  const jwk = config.keys.find((entry) => entry.kid === parsedKid.kid);
  if (!jwk) {
    return {
      valid: false,
      code: 'UnknownKeyId',
      reason: `Signing key ${parsedKid.kid} was not found in trusted mint JWKS`,
    };
  }

  if (
    jwk.kty !== 'RSA'
    || jwk.alg !== 'PS384'
    || jwk.use !== 'sig'
    || jwk.kid !== parsedKid.kid
    || jwk.aud !== parsedKid.aud
    || jwk.unit !== parsedKid.unit
    || jwk.epoch !== parsedKid.epoch
  ) {
    return {
      valid: false,
      code: 'InvalidIssuerKey',
      reason: `Issuer JWK metadata mismatch for ${parsedKid.kid}`,
    };
  }

  const redeemBeforeMs = Date.parse(jwk.redeemBefore);
  const nowMs = options?.nowMs ?? Date.now();
  if (!Number.isFinite(redeemBeforeMs) || nowMs >= redeemBeforeMs) {
    return {
      valid: false,
      code: 'TokenExpired',
      reason: `Signing key ${parsedKid.kid} expired on ${jwk.redeemBefore}`,
    };
  }

  let publicKey = options?.keyCache?.get(jwk.kid);
  if (!publicKey) {
    try {
      publicKey = await importPublicIssuerKey(jwk);
      options?.keyCache?.set(jwk.kid, publicKey);
    } catch {
      return {
        valid: false,
        code: 'InvalidIssuerKey',
        reason: `Failed to import RSA public key for ${parsedKid.kid}`,
      };
    }
  }

  let verified = false;
  try {
    verified = await crypto.subtle.verify(
      { name: 'RSA-PSS', saltLength: RSA_PSS_SALT_LENGTH },
      publicKey,
      sigBytes.slice().buffer,
      msgBytes.slice().buffer,
    );
  } catch {
    verified = false;
  }

  if (!verified) {
    return {
      valid: false,
      code: 'InvalidSignature',
      reason: `Blind RSA signature verification failed for ${parsedKid.kid}`,
    };
  }

  return { valid: true, jwk, parsedKid };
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

export function isValidMintConfigV2(raw: unknown): raw is MintConfigDocument {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const candidate = raw as Partial<MintConfigDocument>;
  return (
    candidate.version === 2 &&
    typeof candidate.issuer === 'string' &&
    Array.isArray(candidate.units) &&
    Array.isArray(candidate.keys) &&
    typeof candidate.currentEpoch === 'string'
  );
}

export async function fetchMintConfig(
  mintUrl: string = DEFAULT_MINT_URL,
  fetchFn: typeof fetch = fetch,
  signal?: AbortSignal,
  options?: { cache?: RequestCache },
): Promise<MintConfigDocument> {
  const validatedMintUrl = validateBlindTokenServiceUrl(mintUrl, 'Mint URL');
  const init: RequestInit = {};
  if (signal) init.signal = signal;
  if (options?.cache) init.cache = options.cache;
  const url = `${validatedMintUrl}/.well-known/mint-config.json`;
  const res = await raceAbort(
    Object.keys(init).length > 0 ? fetchFn(url, init) : fetchFn(url),
    signal,
  );
  if (!res.ok) {
    const err = await readErrorPayload(res, signal);
    throw new BlindTokenHttpError(
      `Failed to fetch mint config (${res.status}): ${err.detail}`,
      { status: res.status, code: err.code, detail: err.detail },
    );
  }
  const parsed = await raceAbort(res.json(), signal);
  if (!isValidMintConfigV2(parsed)) {
    throw new Error('Mint config is invalid or uses an unsupported version (expected Mint v2).');
  }
  return parsed;
}

export async function previewInvite(params: {
  mintUrl?: string;
  inviteCode: string;
  fetchFn?: typeof fetch;
  signal?: AbortSignal;
}): Promise<InvitePreview> {
  const fetchFn = params.fetchFn ?? fetch;
  const mintUrl = resolveMintUrl(undefined, params.mintUrl);
  const res = await raceAbort(
    fetchFn(`${mintUrl}/v1/invites/info`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ inviteCode: params.inviteCode.trim() }),
      ...(params.signal ? { signal: params.signal } : {}),
    }),
    params.signal,
  );
  if (!res.ok) {
    const err = await readErrorPayload(res, params.signal);
    throw new BlindTokenHttpError(
      `Invite check failed (${res.status}): ${err.detail}`,
      { status: res.status, code: err.code, detail: err.detail },
    );
  }
  const raw = (await raceAbort(res.json(), params.signal)) as Partial<InvitePreview> | null;
  return {
    valid: Boolean(raw?.valid),
    template: typeof raw?.template === 'string' ? raw.template : null,
    ...(typeof raw?.label === 'string' ? { label: raw.label } : {}),
    grants: normalizeInviteGrants(raw?.grants),
    remainingUses: typeof raw?.remainingUses === 'number' && Number.isFinite(raw.remainingUses) ? raw.remainingUses : 0,
    expiresAt: typeof raw?.expiresAt === 'string' ? raw.expiresAt : null,
  };
}

function findActiveKeyForGrant(
  config: MintConfigDocument,
  aud: string,
  unit: string,
  nowMs: number = Date.now(),
): BlindIssuerJwk | undefined {
  const currentKid = formatKeyId(aud, unit, config.currentEpoch);
  const exact = config.keys.find(
    (entry) =>
      entry.kid === currentKid &&
      entry.active &&
      (!entry.notAfter || Date.parse(entry.notAfter) > nowMs),
  );
  if (exact) return exact;
  return config.keys.find(
    (entry) =>
      entry.aud === aud &&
      entry.unit === unit &&
      entry.active &&
      (!entry.notAfter || Date.parse(entry.notAfter) > nowMs),
  );
}

export function hasActiveKeysForGrants(
  config: MintConfigDocument,
  grants: readonly InviteGrantItem[],
  nowMs: number = Date.now(),
): boolean {
  return grants.every((grant) => findActiveKeyForGrant(config, grant.aud, grant.unit, nowMs) !== undefined);
}

export async function prepareTypedBlindRequests(
  grants: readonly InviteGrantItem[],
  config: MintConfigDocument,
  nowMs: number = Date.now(),
): Promise<{ states: PreparedBlindState[]; requests: BlindedRequestItem[] }> {
  const expanded = expandGrants(grants);
  if (expanded.length === 0) {
    throw new Error('Invite contains no token grants to redeem');
  }

  // Verify ALL grants have active signing keys BEFORE blinding any output.
  const jwkByPair = new Map<string, BlindIssuerJwk>();
  for (const spec of expanded) {
    const pairKey = `${spec.aud}:${spec.unit}`;
    if (!jwkByPair.has(pairKey)) {
      const jwk = findActiveKeyForGrant(config, spec.aud, spec.unit, nowMs);
      if (!jwk) {
        throw new Error(`Mint config does not contain an active signing key for ${spec.aud}:${spec.unit}`);
      }
      jwkByPair.set(pairKey, jwk);
    }
  }

  const keyCache = new Map<string, CryptoKey>();
  const states: PreparedBlindState[] = [];
  const requests: BlindedRequestItem[] = [];

  for (const spec of expanded) {
    const jwk = jwkByPair.get(`${spec.aud}:${spec.unit}`)!;
    let publicKey = keyCache.get(jwk.kid);
    if (!publicKey) {
      publicKey = await importPublicIssuerKey(jwk);
      keyCache.set(jwk.kid, publicKey);
    }
    const { state, request } = await createBlindedToken(publicKey, jwk.kid);
    states.push(state);
    requests.push(request);
  }

  return { states, requests };
}

function isInvalidOutputKeyError(error: unknown): boolean {
  if (!(error instanceof BlindTokenHttpError)) return false;
  return (
    error.status === 400 &&
    (error.code === 'InvalidOutputKey' || /InvalidOutputKey|inactive|expired/i.test(error.detail))
  );
}

function isExhaustedAfterRetryError(error: unknown): boolean {
  if (!(error instanceof BlindTokenHttpError)) return false;
  return (
    error.status === 409 ||
    (error.status === 400 &&
      (error.code === 'InviteExhausted' ||
        error.code === 'InviteAlreadyUsed' ||
        /exhausted|already\s+used|no\s+remaining\s+uses/i.test(error.detail)))
  );
}

function isDefinitiveInviteRejectionError(error: unknown): boolean {
  if (!(error instanceof BlindTokenHttpError)) return false;
  if (
    error.status === 403
    || error.status === 404
    || error.status === 409
    || error.status === 410
  ) {
    return true;
  }
  return (
    error.status === 400
    && (
      error.code === 'InviteExhausted'
      || error.code === 'InviteAlreadyUsed'
      || error.code === 'InviteExpired'
      || error.code === 'InviteDisabled'
      || error.code === 'InviteNotFound'
      || /exhausted|already\s+used|no\s+remaining\s+uses|disabled|expired|not\s+found/i.test(error.detail)
    )
  );
}

export async function redeemPreparedTypedInvite(params: {
  mintUrl?: string;
  inviteCode: string;
  states: readonly PreparedBlindState[];
  config: MintConfigDocument;
  fetchFn?: typeof fetch;
  signal?: AbortSignal;
}): Promise<{ tokens: BlindToken[]; config: MintConfigDocument }> {
  const fetchFn = params.fetchFn ?? fetch;
  const mintUrl = resolveMintUrl(undefined, params.mintUrl);
  const inviteCode = params.inviteCode.trim();
  const outputs: BlindedRequestItem[] = params.states.map((s) => ({
    kid: s.kid,
    blindedMsg: toBase64Url(s.blindedMsg),
  }));

  const res = await raceAbort(
    fetchFn(`${mintUrl}/v1/invites/redeem`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ inviteCode, outputs }),
      ...(params.signal ? { signal: params.signal } : {}),
    }),
    params.signal,
  );
  if (!res.ok) {
    const err = await readErrorPayload(res, params.signal);
    throw new BlindTokenHttpError(
      `Invite redemption failed (${res.status}): ${err.detail}`,
      { status: res.status, code: err.code, detail: err.detail },
    );
  }

  const body = (await raceAbort(res.json(), params.signal)) as { signatures?: BlindSignatureItem[] };
  const signatures = Array.isArray(body?.signatures) ? body.signatures : [];
  if (signatures.length !== params.states.length) {
    throw new Error(`Expected ${params.states.length} blind signatures, received ${signatures.length}`);
  }

  let activeConfig = params.config;
  const missingKey = params.states.some((s) => !activeConfig.keys.some((k) => k.kid === s.kid));
  if (missingKey) {
    activeConfig = await fetchMintConfig(mintUrl, fetchFn, params.signal, { cache: 'no-store' });
  }

  const jwkByKid = new Map(activeConfig.keys.map((k) => [k.kid, k]));
  const keyCache = new Map<string, CryptoKey>();
  const tokens: BlindToken[] = [];

  for (let i = 0; i < params.states.length; i += 1) {
    const state = params.states[i]!;
    const sigItem = signatures[i]!;
    if (sigItem.kid !== state.kid) {
      throw new Error(`Signature kid mismatch at index ${i}: expected ${state.kid}, got ${sigItem.kid}`);
    }
    let publicKey = keyCache.get(state.kid);
    if (!publicKey) {
      const jwk = jwkByKid.get(state.kid);
      if (!jwk) {
        throw new Error(`Mint config does not contain public key for ${state.kid}`);
      }
      publicKey = await importPublicIssuerKey(jwk);
      keyCache.set(state.kid, publicKey);
    }
    tokens.push(await finalizeBlindToken(publicKey, state, sigItem.blindSig));
  }

  return { tokens, config: activeConfig };
}

export async function claimTypedInvite(params: {
  mintUrl?: string;
  inviteCode: string;
  grants?: readonly InviteGrantItem[];
  template?: string | null;
  label?: string | null;
  config?: MintConfigDocument;
  fetchFn?: typeof fetch;
  signal?: AbortSignal;
  requireDwnOnly?: boolean;
  persistence?: PendingInvitePersistence;
  keepPendingUntilCommitted?: boolean;
  nowMs?: number;
}): Promise<{
  tokens: BlindToken[];
  grants: InviteGrantItem[];
  template: string | null;
  label?: string | null;
  config: MintConfigDocument;
  inviteCodeHash: string;
}> {
  const fetchFn = params.fetchFn ?? fetch;
  const mintUrl = resolveMintUrl(undefined, params.mintUrl);
  const inviteCode = params.inviteCode.trim();
  if (!inviteCode) {
    throw new Error('Enter an invite code first.');
  }
  const requireDwnOnly = params.requireDwnOnly ?? true;
  const nowMs = params.nowMs ?? Date.now();
  const inviteCodeHash = await hashInviteCode(inviteCode);

  const persisted = params.persistence ? await params.persistence.load(inviteCodeHash) : null;
  let matchingPersisted: PendingInviteRedemption | null = null;
  if (persisted && normalizeBaseUrl(persisted.mintUrl) === mintUrl) {
    if (isPendingInviteRedemptionExpired(persisted, nowMs)) {
      await params.persistence?.clear(inviteCodeHash);
    } else {
      matchingPersisted = persisted;
    }
  }

  let grants: InviteGrantItem[];
  let template: string | null = params.template ?? matchingPersisted?.template ?? null;
  let label: string | null | undefined = params.label ?? matchingPersisted?.label;

  if (matchingPersisted) {
    grants = normalizeInviteGrants(matchingPersisted.grants);
    if (grants.length === 0) {
      grants = grantsFromBlindTokens(matchingPersisted.states.map((s) => ({ kid: s.kid })));
    }
  } else if (params.grants && params.grants.length > 0) {
    grants = normalizeInviteGrants(params.grants);
  } else {
    const preview = await previewInvite({ mintUrl, inviteCode, fetchFn, signal: params.signal });
    if (!preview.valid || preview.remainingUses <= 0) {
      throw new Error('Invite is invalid, exhausted, or expired.');
    }
    grants = preview.grants;
    template = preview.template;
    label = preview.label;
  }

  if (grants.length === 0) {
    throw new Error('Invite contains no storage grants.');
  }

  if (requireDwnOnly) {
    const nonDwnAudiences = findNonDwnAudiences(grants);
    if (nonDwnAudiences.length > 0) {
      throw new NonDwnInviteError(nonDwnAudiences);
    }
  }

  let config = params.config ?? (await fetchMintConfig(mintUrl, fetchFn, params.signal));

  const prepareAndPersistFresh = async (freshConfig: MintConfigDocument): Promise<PreparedBlindState[]> => {
    const { states } = await prepareTypedBlindRequests(grants, freshConfig, nowMs);
    if (params.persistence) {
      await params.persistence.save({
        inviteCodeHash,
        mintUrl,
        grants,
        template,
        ...(label !== undefined ? { label } : {}),
        createdAt: new Date(nowMs).toISOString(),
        attemptedAt: new Date(nowMs).toISOString(),
        states: states.map(serializePreparedBlindState),
      });
    }
    return states;
  };

  let states: PreparedBlindState[];
  let reusedPersisted = false;

  if (matchingPersisted && matchingPersisted.states.length > 0) {
    states = matchingPersisted.states.map(deserializePreparedBlindState);
    reusedPersisted = true;
  } else {
    if (!hasActiveKeysForGrants(config, grants, nowMs)) {
      config = await fetchMintConfig(mintUrl, fetchFn, params.signal, { cache: 'no-store' });
    }
    states = await prepareAndPersistFresh(config);
  }

  try {
    const redeemed = await redeemPreparedTypedInvite({
      mintUrl,
      inviteCode,
      states,
      config,
      fetchFn,
      signal: params.signal,
    });
    if (params.persistence && !params.keepPendingUntilCommitted) {
      await params.persistence.clear(inviteCodeHash);
    }
    return {
      tokens: redeemed.tokens,
      grants,
      template,
      ...(label !== undefined ? { label } : {}),
      config: redeemed.config,
      inviteCodeHash,
    };
  } catch (err) {
    // 400 InvalidOutputKey is checked AFTER server redeemIdempotency, so the invite
    // has NOT been consumed — refetch mint-config.json with no-store, re-blind once, and retry.
    if (isInvalidOutputKeyError(err)) {
      const freshConfig = await fetchMintConfig(mintUrl, fetchFn, params.signal, { cache: 'no-store' });
      const freshStates = await prepareAndPersistFresh(freshConfig);
      try {
        const retried = await redeemPreparedTypedInvite({
          mintUrl,
          inviteCode,
          states: freshStates,
          config: freshConfig,
          fetchFn,
          signal: params.signal,
        });
        if (params.persistence && !params.keepPendingUntilCommitted) {
          await params.persistence.clear(inviteCodeHash);
        }
        return {
          tokens: retried.tokens,
          grants,
          template,
          ...(label !== undefined ? { label } : {}),
          config: retried.config,
          inviteCodeHash,
        };
      } catch (retryErr) {
        if (isDefinitiveInviteRejectionError(retryErr)) {
          await params.persistence?.clear(inviteCodeHash);
        }
        throw retryErr;
      }
    }

    if (reusedPersisted && matchingPersisted?.attemptedAt && isExhaustedAfterRetryError(err)) {
      await params.persistence?.clear(inviteCodeHash);
      throw new BlindTokenHttpError(
        'This invite appears to have been redeemed during a previous interrupted attempt and its 5-minute retry window has expired. Check your storage or contact the invite issuer for a replacement.',
        {
          status: err instanceof BlindTokenHttpError ? err.status : 409,
          code: err instanceof BlindTokenHttpError ? err.code : 'InviteRetryExpired',
          detail: err instanceof BlindTokenHttpError ? err.detail : 'Retry window expired',
        },
      );
    }

    if (isDefinitiveInviteRejectionError(err)) {
      await params.persistence?.clear(inviteCodeHash);
    }

    throw err;
  }
}

export interface EndpointBlindTokenInfo {
  endpoint: string;
  registrationRequirements: string[];
  blindToken?: ServerBlindTokenDescriptor;
}

const INFO_CACHE_TTL_MS = 60_000;
const endpointInfoCache = new Map<string, { fetchedAt: number; info: EndpointBlindTokenInfo }>();

export function clearEndpointBlindTokenCache(endpoint?: string): void {
  if (endpoint) {
    endpointInfoCache.delete(normalizeBaseUrl(endpoint));
  } else {
    endpointInfoCache.clear();
  }
}

/**
 * Reads `GET <endpoint>/info` directly so `blindToken` is preserved even when
 * `@enbox/dwn-clients`'s `ServerInfo` mapper omits extension fields.
 */
export async function fetchEndpointBlindTokenInfo(
  endpoint: string,
  options?: { fetchFn?: typeof fetch; forceRefresh?: boolean; nowMs?: number },
): Promise<EndpointBlindTokenInfo> {
  const normalized = validateBlindTokenServiceUrl(endpoint, 'DWN endpoint');
  const nowMs = options?.nowMs ?? Date.now();
  const useCache = !options?.fetchFn && !options?.forceRefresh;

  if (useCache) {
    const cached = endpointInfoCache.get(normalized);
    if (cached && nowMs - cached.fetchedAt < INFO_CACHE_TTL_MS) {
      return cached.info;
    }
  }

  const fetchFn = options?.fetchFn ?? fetch;
  const res = await fetchFn(`${normalized}/info`);
  if (!res.ok) {
    const err = await readErrorPayload(res);
    throw new BlindTokenHttpError(
      `Failed to fetch server info (${res.status}): ${err.detail}`,
      { status: res.status, code: err.code, detail: err.detail },
    );
  }

  const body = (await res.json()) as {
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

  if (!options?.fetchFn) {
    endpointInfoCache.set(normalized, { fetchedAt: nowMs, info });
  }

  return info;
}

export async function postBlindTokenRegistration(params: {
  registrationUrl: string;
  did: string;
  blindTokens: readonly BlindToken[];
  fetchFn?: typeof fetch;
  signal?: AbortSignal;
}): Promise<DwnRegistrationBlindTokenResult> {
  const registrationUrl = validateBlindTokenServiceUrl(params.registrationUrl, 'registrationUrl', {
    allowQuery: true,
  });
  const fetchFn = params.fetchFn ?? fetch;
  const res = await raceAbort(
    fetchFn(registrationUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        registrationData: { did: params.did },
        blindTokens: params.blindTokens,
      }),
      ...(params.signal ? { signal: params.signal } : {}),
    }),
    params.signal,
  );
  if (!res.ok) {
    const err = await readErrorPayload(res, params.signal);
    throw new BlindTokenHttpError(
      `DWN blind-token registration failed (${res.status}): ${err.detail}`,
      { status: res.status, code: err.code, detail: err.detail },
    );
  }
  return (await raceAbort(res.json(), params.signal)) as DwnRegistrationBlindTokenResult;
}

async function resolveDidSigner(agent: DidPopAgentLike, didUri: string): Promise<DidSignerLike> {
  if (didUri === agent.agentDid?.uri && typeof agent.agentDid.getSigner === 'function') {
    return agent.agentDid.getSigner();
  }
  const identity = await agent.identity?.get?.({ didUri });
  if (typeof identity?.did?.getSigner === 'function') {
    return identity.did.getSigner();
  }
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
  const signer =
    params.signer ??
    (params.agent ? await resolveDidSigner(params.agent, params.didUri) : undefined);
  if (!signer) {
    throw new Error(`No signer or agent provided for DID ${params.didUri}`);
  }

  const rawKeyId = signer.keyId || '';
  const kid = rawKeyId.startsWith('#')
    ? `${params.didUri}${rawKeyId}`
    : rawKeyId.includes('#')
      ? rawKeyId
      : `${params.didUri}#${rawKeyId || '0'}`;

  const encoder = new TextEncoder();
  const headerB64 = toBase64Url(
    encoder.encode(
      JSON.stringify({
        alg: signer.algorithm || 'EdDSA',
        kid,
        typ: 'dwn-pop+jwt',
      }),
    ),
  );

  const iat = Math.floor((params.nowMs ?? Date.now()) / 1000);
  const ttl = Math.min(300, Math.max(1, params.lifetimeSeconds ?? 120));
  const payloadB64 = toBase64Url(
    encoder.encode(
      JSON.stringify({
        iss: params.didUri,
        sub: params.didUri,
        aud: normalizeBaseUrl(params.audience),
        scope: params.scope ?? 'registration.quota',
        iat,
        exp: iat + ttl,
      }),
    ),
  );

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
  const url = resolveSameOriginEndpointUrl(
    endpoint,
    params.quotaUrl,
    '/registration/quota',
    'quotaUrl',
  );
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
    throw new BlindTokenHttpError(
      `Failed to fetch storage quota (${res.status}): ${err.detail}`,
      { status: res.status, code: err.code, detail: err.detail },
    );
  }
  return (await raceAbort(res.json(), params.signal)) as DwnQuotaResponse;
}
