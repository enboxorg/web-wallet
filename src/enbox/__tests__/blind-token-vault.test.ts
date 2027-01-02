import { beforeAll, describe, expect, it, vi } from 'vitest';
import { RSABSSA } from '@cloudflare/blindrsa-ts';

import {
  DEFAULT_MINT_URL,
  formatKeyId,
  fromBase64Url,
  type MintConfigDocument,
  type ServerBlindTokenDescriptor,
  STORAGE_UNIT_AGENT,
  STORAGE_UNIT_PRIMARY,
  toBase64Url,
} from '@/lib/blind-tokens';
import {
  BLIND_TOKENS_SECRET_KEY,
  depositStoredTokensForTargets,
  finalizePendingRegistration,
  getReusablePendingRegistrationEndpoints,
  getVaultSummary,
  loadBlindTokenVault,
  prepareRegistrationAttemptTokens,
  redeemStorageGrant,
  saveBlindTokenVault,
} from '../blind-token-vault';

function createMemorySecretAgent(agentDid = 'did:dht:agent') {
  const store = new Map<string, Uint8Array>();
  return {
    agentDid: { uri: agentDid },
    secrets: {
      get: vi.fn(async (key: string) => store.get(key)),
      put: vi.fn(async (key: string, value: Uint8Array) => { store.set(key, value); }),
    },
    sync: { refreshIdentityRouting: vi.fn(async () => {}) },
    _store: store,
  };
}

async function makeMintBackend() {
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
    const pair = await RSABSSA.SHA384.generateKey({ modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) });
    rsaKeys.set(kid, pair);
    const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
    keys.push({
      kty: 'RSA' as const, n: jwk.n!, e: jwk.e!, alg: 'PS384' as const, use: 'sig' as const,
      kid, aud: spec.aud, unit: spec.unit, epoch: spec.epoch,
      notAfter: '2027-01-01T00:00:00.000Z', redeemBefore: '2028-01-01T00:00:00.000Z', active: true,
    });
  }
  const config: MintConfigDocument = {
    version: 2, issuer: DEFAULT_MINT_URL, suite: 'RSABSSA-SHA384-PSS-Randomized',
    units: specs.map(({ aud, unit }) => ({ aud, unit })), currentEpoch: '2026-Q4',
    keys, issuedAt: '2026-10-01T00:00:00.000Z',
  };
  const suite = RSABSSA.SHA384.PSS.Randomized({ supportsRSARAW: false });
  const eastDescriptor: ServerBlindTokenDescriptor = {
    audience: 'dwn-cf-east', issuerUrls: [DEFAULT_MINT_URL],
    units: [
      { unit: STORAGE_UNIT_PRIMARY, bytes: 1024 ** 3, durationSeconds: 31_536_000 },
      { unit: STORAGE_UNIT_AGENT, bytes: 50 * 1024 ** 2, durationSeconds: 31_536_000 },
    ],
    registrationUrl: 'https://cf-east.dwn.enbox.id/registration',
    quotaUrl: 'https://cf-east.dwn.enbox.id/registration/quota',
  };
  const westDescriptor: ServerBlindTokenDescriptor = {
    audience: 'dwn-cf-west', issuerUrls: [DEFAULT_MINT_URL],
    units: eastDescriptor.units,
    registrationUrl: 'https://cf-west.dwn.enbox.id/registration',
    quotaUrl: 'https://cf-west.dwn.enbox.id/registration/quota',
  };
  return { config, rsaKeys, suite, eastDescriptor, westDescriptor };
}

describe('blind-token-vault (v2)', () => {
  let backend: Awaited<ReturnType<typeof makeMintBackend>>;

  beforeAll(async () => {
    backend = await makeMintBackend();
  }, 30_000);

  it('redeems storage grant into enbox:blind-tokens:v2, deposits 1gb->ownerDid and 50mb->agentDid, retains on 503, removes on 409 TokenAlreadySpent', async () => {
    const agent = createMemorySecretAgent('did:dht:agent');
    const ownerDid = 'did:dht:owner-profile';
    const { config, suite, rsaKeys, eastDescriptor, westDescriptor } = backend;
    const grants = [
      { aud: 'dwn-cf-east', unit: STORAGE_UNIT_PRIMARY, count: 1 },
      { aud: 'dwn-cf-west', unit: STORAGE_UNIT_PRIMARY, count: 1 },
      { aud: 'dwn-cf-east', unit: STORAGE_UNIT_AGENT, count: 1 },
      { aud: 'dwn-cf-west', unit: STORAGE_UNIT_AGENT, count: 1 },
    ];
    let eastMode: 'fail503' | 'ok' | 'alreadySpent409' = 'fail503';
    const deposits: Array<{ url: string; did: string; kid: string }> = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === `${DEFAULT_MINT_URL}/.well-known/mint-config.json`) return new Response(JSON.stringify(config), { status: 200 });
      if (url === `${DEFAULT_MINT_URL}/v1/invites/check`) {
        return new Response(JSON.stringify({ valid: true, scopes: { storage: { remainingUses: 1, grants } } }), { status: 200 });
      }
      if (url === `${DEFAULT_MINT_URL}/v1/invites/redeem`) {
        const body = JSON.parse(String(init?.body)) as { outputs: Array<{ kid: string; blindedMsg: string }> };
        const signatures = await Promise.all(body.outputs.map(async (out) => {
          const kp = rsaKeys.get(out.kid)!;
          return { kid: out.kid, blindSig: toBase64Url(await suite.blindSign(kp.privateKey, fromBase64Url(out.blindedMsg))) };
        }));
        return new Response(JSON.stringify({ epoch: '2026-Q4', scope: 'storage', signatures }), { status: 200 });
      }
      if (url === 'https://cf-east.dwn.enbox.id/registration') {
        const body = JSON.parse(String(init?.body)) as { registrationData: { did: string }; blindTokens: Array<{ kid: string }> };
        if (eastMode === 'fail503') return new Response(JSON.stringify({ code: 'UpstreamError' }), { status: 503 });
        if (eastMode === 'alreadySpent409') return new Response(JSON.stringify({ code: 'TokenAlreadySpent', message: 'already spent' }), { status: 409 });
        deposits.push({ url, did: body.registrationData.did, kid: body.blindTokens[0]!.kid });
        return new Response(JSON.stringify({ success: true, grantedBytes: 1024 ** 3 }), { status: 200 });
      }
      if (url === 'https://cf-west.dwn.enbox.id/registration') {
        const body = JSON.parse(String(init?.body)) as { registrationData: { did: string }; blindTokens: Array<{ kid: string }> };
        deposits.push({ url, did: body.registrationData.did, kid: body.blindTokens[0]!.kid });
        return new Response(JSON.stringify({ success: true, grantedBytes: 1024 ** 3 }), { status: 200 });
      }
      return new Response('missing', { status: 404 });
    });

    const redeemed = await redeemStorageGrant(agent, {
      code: 'INV-EARLY', fetchFn: fetchMock as unknown as typeof fetch,
    });
    expect(BLIND_TOKENS_SECRET_KEY).toBe('enbox:blind-tokens:v2');
    expect(agent._store.has('enbox:blind-tokens:v2')).toBe(true);
    expect(redeemed.summary.totalTokens).toBe(4);

    // Attempt 1: cf-east fails 503 -> west tokens succeed, east tokens stay unspent in vault!
    const first = await depositStoredTokensForTargets(agent, {
      ownerDid,
      agentDid: 'did:dht:agent',
      endpoints: ['https://cf-east.dwn.enbox.id', 'https://cf-west.dwn.enbox.id'],
      descriptorsByEndpoint: {
        'https://cf-east.dwn.enbox.id': eastDescriptor,
        'https://cf-west.dwn.enbox.id': westDescriptor,
      },
      fetchFn: fetchMock as unknown as typeof fetch,
    });
    expect(first.deposited).toHaveLength(2);
    expect(first.failed).toHaveLength(2);
    expect(first.remainingTokens).toBe(2);
    expect(deposits).toEqual([
      { url: 'https://cf-west.dwn.enbox.id/registration', did: ownerDid, kid: 'dwn-cf-west:storage-1gb-1yr:2026-Q4' },
      { url: 'https://cf-west.dwn.enbox.id/registration', did: 'did:dht:agent', kid: 'dwn-cf-west:storage-50mb-1yr:2026-Q4' },
    ]);

    // Attempt 2: cf-east returns 409 TokenAlreadySpent -> removes tokens from vault and stops retrying them!
    eastMode = 'alreadySpent409';
    const second = await depositStoredTokensForTargets(agent, {
      ownerDid,
      agentDid: 'did:dht:agent',
      endpoints: ['https://cf-east.dwn.enbox.id'],
      descriptorsByEndpoint: { 'https://cf-east.dwn.enbox.id': eastDescriptor },
      fetchFn: fetchMock as unknown as typeof fetch,
    });
    expect(second.alreadySpent).toBe(2);
    expect(second.remainingTokens).toBe(0);
    expect((await loadBlindTokenVault(agent)).tokens).toHaveLength(0);
  }, 30_000);

  it('never deposits storage-1gb-1yr to agentDid and rejects non-canonical endpoint audiences', async () => {
    const agent = createMemorySecretAgent('did:dht:agent');
    await saveBlindTokenVault(agent, {
      version: 2,
      tokens: [
        { kid: 'dwn-cf-east:storage-1gb-1yr:2026-Q4', msg: 'm1', sig: 's1', aud: 'dwn-cf-east', unit: STORAGE_UNIT_PRIMARY, addedAt: '2026-11-01T00:00:00.000Z' },
      ],
    });
    const fetchSpy = vi.fn();

    // Passing agentDid as ownerDid must NOT deposit 1gb to agentDid!
    const res = await depositStoredTokensForTargets(agent, {
      ownerDid: 'did:dht:agent',
      agentDid: 'did:dht:agent',
      endpoints: ['https://cf-east.dwn.enbox.id'],
      descriptorsByEndpoint: { 'https://cf-east.dwn.enbox.id': backend.eastDescriptor },
      fetchFn: fetchSpy as unknown as typeof fetch,
    });
    expect(res.deposited).toHaveLength(0);
    expect(res.remainingTokens).toBe(1);
    expect(fetchSpy).not.toHaveBeenCalled();

    // Spoofed endpoint claiming dwn-cf-east is skipped/rejected!
    const spoofed = await depositStoredTokensForTargets(agent, {
      ownerDid: 'did:dht:owner',
      agentDid: 'did:dht:agent',
      endpoints: ['https://evil.example'],
      descriptorsByEndpoint: {
        'https://evil.example': { ...backend.eastDescriptor, registrationUrl: 'https://evil.example/registration', quotaUrl: 'https://evil.example/registration/quota' },
      },
      fetchFn: fetchSpy as unknown as typeof fetch,
    });
    expect(spoofed.deposited).toHaveLength(0);
    expect(fetchSpy).not.toHaveBeenCalled();

    await expect(prepareRegistrationAttemptTokens(agent, {
      did: 'did:dht:owner',
      endpoint: 'https://evil.example',
      descriptor: { ...backend.eastDescriptor, registrationUrl: 'https://evil.example/registration', quotaUrl: 'https://evil.example/registration/quota' },
    })).rejects.toThrow(/canonical/i);

    // Agent DID cannot consume 1gb token during initial registration!
    await expect(prepareRegistrationAttemptTokens(agent, {
      did: 'did:dht:agent',
      endpoint: 'https://cf-east.dwn.enbox.id',
      descriptor: backend.eastDescriptor,
    })).rejects.toThrow(/storage grant is required/i);

    // Owner DID CAN consume 1gb token, persists pending attempt, and finalizes cleanly!
    const prepared = await prepareRegistrationAttemptTokens(agent, {
      did: 'did:dht:owner',
      endpoint: 'https://cf-east.dwn.enbox.id',
      descriptor: backend.eastDescriptor,
    });
    expect(prepared.tokens).toHaveLength(1);
    expect((await getReusablePendingRegistrationEndpoints(agent, 'did:dht:owner')).has('https://cf-east.dwn.enbox.id')).toBe(true);
    expect((await getVaultSummary(agent)).totalTokens).toBe(0); // reserved as pending

    await finalizePendingRegistration(agent, 'did:dht:owner', 'https://cf-east.dwn.enbox.id', 'spent');
    expect((await loadBlindTokenVault(agent)).tokens).toHaveLength(0);
  });
});
