import { beforeAll, describe, expect, it, vi } from 'vitest';
import { RSABSSA } from '@cloudflare/blindrsa-ts';

import {
  assertStorageUnitAllowedForDid,
  BlindTokenHttpError,
  buildDidPopHeader,
  checkInviteCode,
  DEFAULT_MINT_URL,
  fetchEndpointBlindTokenInfo,
  fetchEndpointQuota,
  fetchMintConfig,
  formatKeyId,
  formatStorageGrantsSummary,
  fromBase64Url,
  getCanonicalAudienceForEndpoint,
  getCanonicalEndpointForAudience,
  isCanonicalEndpointAudienceMatch,
  isStorageUnitAllowedForDid,
  isTokenAlreadySpentError,
  type MintConfigDocument,
  parseKeyId,
  previewStorageHandoff,
  redeemStorageGrantFromMint,
  STORAGE_UNIT_AGENT,
  STORAGE_UNIT_PRIMARY,
  toBase64Url,
  validateStorageInviteCode,
} from '../blind-tokens';

async function makeMintV2Fixture() {
  const rsaKeys = new Map<string, CryptoKeyPair>();
  const keys = [];
  const specs = [
    { aud: 'dwn-cf-east', unit: STORAGE_UNIT_PRIMARY, epoch: '2026-Q4' },
    { aud: 'dwn-cf-west', unit: STORAGE_UNIT_PRIMARY, epoch: '2026-Q4' },
    { aud: 'dwn-cf-east', unit: STORAGE_UNIT_AGENT, epoch: '2026-Q4' },
    { aud: 'dwn-cf-west', unit: STORAGE_UNIT_AGENT, epoch: '2026-Q4' },
  ];

  for (const spec of specs) {
    const kid = formatKeyId(spec.aud, spec.unit, spec.epoch);
    const pair = await RSABSSA.SHA384.generateKey({
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
    });
    rsaKeys.set(kid, pair);
    const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
    keys.push({
      kty: 'RSA' as const,
      n: jwk.n!,
      e: jwk.e!,
      alg: 'PS384' as const,
      use: 'sig' as const,
      kid,
      aud: spec.aud,
      unit: spec.unit,
      epoch: spec.epoch,
      notAfter: '2027-01-01T00:00:00.000Z',
      redeemBefore: '2028-01-01T00:00:00.000Z',
      active: true,
    });
  }

  const config: MintConfigDocument = {
    version: 2,
    issuer: DEFAULT_MINT_URL,
    suite: 'RSABSSA-SHA384-PSS-Randomized',
    units: specs.map(({ aud, unit }) => ({ aud, unit })),
    currentEpoch: '2026-Q4',
    keys,
    issuedAt: '2026-10-01T00:00:00.000Z',
  };

  return { config, rsaKeys };
}

describe('blind-tokens (Mint v2)', () => {
  let fixture: Awaited<ReturnType<typeof makeMintV2Fixture>>;

  beforeAll(async () => {
    fixture = await makeMintV2Fixture();
  }, 30_000);

  it('parses/formats key IDs and enforces strict canonical host and role-unit binding', () => {
    const kid = formatKeyId('dwn-cf-east', STORAGE_UNIT_PRIMARY, '2026-Q4');
    expect(parseKeyId(kid)).toEqual({
      kid, aud: 'dwn-cf-east', unit: STORAGE_UNIT_PRIMARY, epoch: '2026-Q4',
    });
    expect(parseKeyId('invalid-kid')).toBeNull();

    // Canonical host <-> audience binding
    expect(getCanonicalAudienceForEndpoint('https://cf-east.dwn.enbox.id')).toBe('dwn-cf-east');
    expect(getCanonicalAudienceForEndpoint('https://cf-west.dwn.enbox.id')).toBe('dwn-cf-west');
    expect(getCanonicalEndpointForAudience('dwn-cf-east')).toBe('https://cf-east.dwn.enbox.id');
    expect(isCanonicalEndpointAudienceMatch('https://cf-east.dwn.enbox.id', 'dwn-cf-east')).toBe(true);
    expect(isCanonicalEndpointAudienceMatch('https://cf-west.dwn.enbox.id', 'dwn-cf-west')).toBe(true);
    expect(isCanonicalEndpointAudienceMatch('https://cf-east.dwn.enbox.id', 'dwn-cf-west')).toBe(false);
    expect(isCanonicalEndpointAudienceMatch('https://evil.example', 'dwn-cf-east')).toBe(false);

    // Strict role-unit binding: 1gb ONLY to profile ownerDid (!== agentDid); 50mb ONLY to agentDid
    const agentDid = 'did:dht:agent';
    const ownerDid = 'did:dht:profile-owner';
    expect(isStorageUnitAllowedForDid(STORAGE_UNIT_PRIMARY, ownerDid, agentDid)).toBe(true);
    expect(isStorageUnitAllowedForDid(STORAGE_UNIT_PRIMARY, agentDid, agentDid)).toBe(false);
    expect(isStorageUnitAllowedForDid(STORAGE_UNIT_AGENT, agentDid, agentDid)).toBe(true);
    expect(isStorageUnitAllowedForDid(STORAGE_UNIT_AGENT, ownerDid, agentDid)).toBe(false);
    expect(() => assertStorageUnitAllowedForDid(STORAGE_UNIT_PRIMARY, agentDid, agentDid)).toThrow(/never the agent DID/i);
    expect(() => assertStorageUnitAllowedForDid(STORAGE_UNIT_AGENT, ownerDid, agentDid)).toThrow(/wallet agent DID/i);

    expect(isTokenAlreadySpentError(new BlindTokenHttpError('spent', { status: 409, code: 'TokenAlreadySpent', detail: 'spent' }))).toBe(true);
    expect(isTokenAlreadySpentError(new BlindTokenHttpError('pending', { status: 409, code: 'TokenReservationPending', detail: 'pending' }))).toBe(false);
  });

  it('checks invites, previews handoffs, and redeems storage grants via RSABSSA against DEFAULT_MINT_URL', async () => {
    const { config, rsaKeys } = fixture;
    const suite = RSABSSA.SHA384.PSS.Randomized({ supportsRSARAW: false });
    const grants = [
      { aud: 'dwn-cf-east', unit: STORAGE_UNIT_PRIMARY, count: 1 },
      { aud: 'dwn-cf-west', unit: STORAGE_UNIT_PRIMARY, count: 1 },
      { aud: 'dwn-cf-east', unit: STORAGE_UNIT_AGENT, count: 1 },
      { aud: 'dwn-cf-west', unit: STORAGE_UNIT_AGENT, count: 1 },
    ];
    const redeemPayloads: Array<Record<string, unknown>> = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === `${DEFAULT_MINT_URL}/.well-known/mint-config.json`) {
        return new Response(JSON.stringify(config), { status: 200 });
      }
      if (url === `${DEFAULT_MINT_URL}/v1/invites/check`) {
        return new Response(JSON.stringify({
          valid: true, template: 'early-access', expiresAt: null,
          scopes: { storage: { remainingUses: 1, grants } },
        }), { status: 200 });
      }
      if (url === `${DEFAULT_MINT_URL}/v1/handoff/handoff-abc123`) {
        return new Response(JSON.stringify({
          valid: true, scope: 'storage', grants, expiresAt: '2027-01-01T00:00:00.000Z',
        }), { status: 200 });
      }
      if (url === `${DEFAULT_MINT_URL}/v1/invites/redeem`) {
        const body = JSON.parse(String(init?.body)) as {
          code?: string; handoffId?: string; scope: string; requestId?: string;
          outputs: Array<{ kid: string; blindedMsg: string }>;
        };
        redeemPayloads.push(body);
        const signatures = await Promise.all(body.outputs.map(async (out) => {
          const kp = rsaKeys.get(out.kid)!;
          const blindSig = await suite.blindSign(kp.privateKey, fromBase64Url(out.blindedMsg));
          return { kid: out.kid, blindSig: toBase64Url(blindSig) };
        }));
        return new Response(JSON.stringify({ epoch: '2026-Q4', scope: 'storage', signatures }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    });

    const loaded = await fetchMintConfig({ fetchFn: fetchMock as unknown as typeof fetch });
    expect(loaded.version).toBe(2);

    const check = await checkInviteCode('ENBOX-123', { fetchFn: fetchMock as unknown as typeof fetch });
    expect(check.valid).toBe(true);
    expect(check.checkedCode).toBe('ENBOX-123');
    expect(formatStorageGrantsSummary(check.scopes.storage!.grants)).toBe('1 GB cloud storage for 1 year');

    const validated = await validateStorageInviteCode({
      code: 'ENBOX-123',
      requiredAudiences: ['dwn-cf-east', 'dwn-cf-west'],
      cachedPreview: check,
      fetchFn: fetchMock as unknown as typeof fetch,
    });
    expect(validated.code).toBe('ENBOX-123');

    const preview = await previewStorageHandoff('handoff-abc123', { fetchFn: fetchMock as unknown as typeof fetch });
    expect(preview.grants).toHaveLength(4);

    // Redeem by invite code
    const byCode = await redeemStorageGrantFromMint({
      code: 'ENBOX-123',
      requestId: 'req-code-1',
      fetchFn: fetchMock as unknown as typeof fetch,
    });
    expect(byCode.tokens).toHaveLength(4);
    expect(redeemPayloads[0]).toMatchObject({ code: 'ENBOX-123', scope: 'storage', requestId: 'req-code-1' });

    // Redeem by handoffId
    const byHandoff = await redeemStorageGrantFromMint({
      handoffId: 'handoff-abc123',
      requestId: 'req-handoff-1',
      fetchFn: fetchMock as unknown as typeof fetch,
    });
    expect(byHandoff.tokens).toHaveLength(4);
    expect(redeemPayloads[1]).toMatchObject({ handoffId: 'handoff-abc123', scope: 'storage', requestId: 'req-handoff-1' });

    // Verify finalized RSABSSA signatures locally against issuer public keys.
    for (const token of [...byCode.tokens, ...byHandoff.tokens]) {
      const kp = rsaKeys.get(token.kid)!;
      expect(await suite.verify(kp.publicKey, fromBase64Url(token.sig), fromBase64Url(token.msg))).toBe(true);
    }
  }, 30_000);

  it('builds valid DID-PoP Authorization headers and fetches endpoint quota and /info', async () => {
    const didUri = 'did:dht:alice123';
    const agent = {
      agentDid: { uri: 'did:dht:agent' },
      identity: {
        get: vi.fn(async () => ({
          did: {
            getSigner: async () => ({
              algorithm: 'EdDSA', keyId: '#sig-0', sign: async () => new Uint8Array([1, 2, 3, 4]),
            }),
          },
        })),
      },
    };

    const header = await buildDidPopHeader({
      didUri, audience: 'https://cf-east.dwn.enbox.id/', agent, nowMs: 1_700_000_000_000,
    });
    expect(header.startsWith('DID-PoP ')).toBe(true);
    const [hdrB64, payB64] = header.slice('DID-PoP '.length).split('.');
    expect(JSON.parse(new TextDecoder().decode(fromBase64Url(hdrB64!)))).toEqual({
      alg: 'EdDSA', kid: 'did:dht:alice123#sig-0', typ: 'dwn-pop+jwt',
    });
    expect(JSON.parse(new TextDecoder().decode(fromBase64Url(payB64!)))).toMatchObject({
      iss: didUri, sub: didUri, aud: 'https://cf-east.dwn.enbox.id', scope: 'registration.quota',
    });

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === 'https://cf-east.dwn.enbox.id/registration/quota') {
        return new Response(JSON.stringify({
          did: didUri, registered: true, suspended: false, quotaEnforced: true,
          storage: { usedBytes: 1024, limitBytes: 1073741824, remainingBytes: 1073740800, messageCount: 1, maxMessages: 0 },
          leases: [],
        }), { status: 200 });
      }
      if (url === 'https://cf-east.dwn.enbox.id/info') {
        return new Response(JSON.stringify({
          registrationRequirements: ['blind-token-v1'],
          blindToken: {
            audience: 'dwn-cf-east', issuerUrls: [DEFAULT_MINT_URL], units: [],
            registrationUrl: 'https://cf-east.dwn.enbox.id/registration',
            quotaUrl: 'https://cf-east.dwn.enbox.id/registration/quota',
          },
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ code: 'NotFound', message: 'missing' }), { status: 404 });
    });

    const quota = await fetchEndpointQuota({
      endpoint: 'https://cf-east.dwn.enbox.id', didUri, agent, fetchFn: fetchMock as unknown as typeof fetch,
    });
    expect(quota.storage.limitBytes).toBe(1073741824);

    const info = await fetchEndpointBlindTokenInfo('https://cf-east.dwn.enbox.id/', {
      fetchFn: fetchMock as unknown as typeof fetch,
    });
    expect(info.blindToken?.audience).toBe('dwn-cf-east');

    await expect(fetchEndpointQuota({
      endpoint: 'https://cf-east.dwn.enbox.id', didUri, quotaUrl: 'https://evil.example/quota',
      agent, fetchFn: fetchMock as unknown as typeof fetch,
    })).rejects.toThrow(/origin/i);
  });
});
