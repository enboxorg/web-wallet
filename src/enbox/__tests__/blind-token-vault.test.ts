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
  tokenIdentityKey,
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

  it('persists pendingRedeem before POST and replays exact requestId+outputs to recover all 4 tokens even after handoff returns 410', async () => {
    const agent = createMemorySecretAgent('did:dht:agent');
    const { config, suite, rsaKeys } = backend;
    const grants = [
      { aud: 'dwn-cf-east', unit: STORAGE_UNIT_PRIMARY, count: 1 },
      { aud: 'dwn-cf-west', unit: STORAGE_UNIT_PRIMARY, count: 1 },
      { aud: 'dwn-cf-east', unit: STORAGE_UNIT_AGENT, count: 1 },
      { aud: 'dwn-cf-west', unit: STORAGE_UNIT_AGENT, count: 1 },
    ];
    let badKeyFirst503 = true;
    let handoffConsumed = false;
    let dropFirstResponse = true;
    let previewCalls = 0;
    const seenRedeems: Array<{ handoffId?: string; requestId?: string; outputs: Array<{ kid: string; blindedMsg: string }> }> = [];
    const cachedByReqId = new Map<string, string>();
    let pendingSnapshotBeforeFirstPost: Awaited<ReturnType<typeof loadBlindTokenVault>>['pendingRedeem'];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === `${DEFAULT_MINT_URL}/.well-known/mint-config.json`) return new Response(JSON.stringify(config), { status: 200 });
      if (url === `${DEFAULT_MINT_URL}/v1/handoff/handoff-drop-1`) {
        previewCalls += 1;
        if (handoffConsumed) return new Response(JSON.stringify({ code: 'HandoffExpiredOrUsed' }), { status: 410 });
        return new Response(JSON.stringify({ valid: true, scope: 'storage', grants, expiresAt: '2027-01-01T00:00:00.000Z' }), { status: 200 });
      }
      if (url === `${DEFAULT_MINT_URL}/v1/invites/redeem`) {
        const body = JSON.parse(String(init?.body)) as { handoffId?: string; code?: string; requestId?: string; outputs: Array<{ kid: string; blindedMsg: string }> };
        if (seenRedeems.length === 0) pendingSnapshotBeforeFirstPost = (await loadBlindTokenVault(agent)).pendingRedeem;
        seenRedeems.push(body);
        if (body.code === 'BAD-KEY') {
          if (badKeyFirst503) { badKeyFirst503 = false; return new Response(JSON.stringify({ code: 'UpstreamError' }), { status: 503 }); }
          return new Response(JSON.stringify({ code: 'InvalidOutputKey' }), { status: 400 });
        }
        if (body.code === 'RATE-LIMIT') return new Response(JSON.stringify({ code: 'RateLimited' }), { status: 429 });
        if (body.code === 'EXHAUSTED') return new Response(JSON.stringify({ code: 'ScopeExhausted' }), { status: 409 });
        const cached = body.requestId ? cachedByReqId.get(body.requestId) : undefined;
        if (cached) return new Response(cached, { status: 200 });
        handoffConsumed = true;
        const signatures = await Promise.all(body.outputs.map(async (out) => ({
          kid: out.kid,
          blindSig: toBase64Url(await suite.blindSign(rsaKeys.get(out.kid)!.privateKey, fromBase64Url(out.blindedMsg))),
        })));
        const payload = JSON.stringify({ epoch: '2026-Q4', scope: 'storage', signatures });
        if (body.requestId) cachedByReqId.set(body.requestId, payload);
        if (dropFirstResponse) {
          dropFirstResponse = false;
          throw new TypeError('network connection dropped');
        }
        return new Response(payload, { status: 200 });
      }
      if (url === `${DEFAULT_MINT_URL}/v1/invites/check`) {
        return new Response(JSON.stringify({ valid: true, scopes: { storage: { remainingUses: 1, grants } } }), { status: 200 });
      }
      return new Response('missing', { status: 404 });
    });

    const t0 = Date.parse('2026-11-01T12:00:00.000Z');
    await expect(redeemStorageGrant(agent, {
      handoffId: 'handoff-drop-1', ownerDid: 'did:dht:alice', nowMs: t0, fetchFn: fetchMock as unknown as typeof fetch,
    })).rejects.toThrow(/dropped/i);

    // Persisted BEFORE POST /v1/invites/redeem (with targetOwnerDid) and retained after dropped response.
    expect(pendingSnapshotBeforeFirstPost?.key).toBe('handoff:handoff-drop-1');
    expect(pendingSnapshotBeforeFirstPost?.targetOwnerDid).toBe('did:dht:alice');
    expect(pendingSnapshotBeforeFirstPost?.prepared).toHaveLength(4);
    expect(Date.parse(pendingSnapshotBeforeFirstPost!.expiresAt) - t0).toBe(10 * 60 * 1000);
    const savedPending = (await loadBlindTokenVault(agent)).pendingRedeem;
    expect(savedPending?.requestId).toBe(pendingSnapshotBeforeFirstPost?.requestId);
    expect(savedPending?.targetOwnerDid).toBe('did:dht:alice');
    // Profile-scoped summary hides Alice's pending handoff from Bob while surfacing it to Alice (and unscoped callers).
    expect((await getVaultSummary(agent, t0 + 1_000)).pendingHandoffId).toBe('handoff-drop-1');
    expect((await getVaultSummary(agent, t0 + 1_000, ['did:dht:alice', 'did:dht:agent'])).pendingHandoffId).toBe('handoff-drop-1');
    expect((await getVaultSummary(agent, t0 + 1_000, ['did:dht:bob', 'did:dht:agent'])).pendingHandoffId).toBeUndefined();

    // Retry while handoff preview would return 410: skips preview, replays exact requestId+outputs, atomically replaces pendingRedeem with 4 tokens.
    const putsBeforeRetry = agent.secrets.put.mock.calls.length;
    const recovered = await redeemStorageGrant(agent, {
      handoffId: 'handoff-drop-1', ownerDid: 'did:dht:alice', nowMs: t0 + 5_000, fetchFn: fetchMock as unknown as typeof fetch,
    });
    expect(previewCalls).toBe(1);
    expect(seenRedeems).toHaveLength(2);
    expect(seenRedeems[1]!.requestId).toBe(seenRedeems[0]!.requestId);
    expect(seenRedeems[1]!.outputs).toEqual(seenRedeems[0]!.outputs);
    expect(recovered.tokens).toHaveLength(4);
    expect(recovered.grants).toHaveLength(4);
    expect(agent.secrets.put.mock.calls.length - putsBeforeRetry).toBe(1);
    const afterVault = await loadBlindTokenVault(agent);
    expect(afterVault.pendingRedeem).toBeUndefined();
    expect((await getVaultSummary(agent, t0 + 5_000)).pendingHandoffId).toBeUndefined();
    expect(afterVault.tokens).toHaveLength(4);
    for (const token of recovered.tokens) {
      expect(await suite.verify(rsaKeys.get(token.kid)!.publicKey, fromBase64Url(token.sig), fromBase64Url(token.msg))).toBe(true);
    }

    // 429 and 5xx retain pendingRedeem; InvalidOutputKey (replay and fresh) and other 4xx (ScopeExhausted) clear it.
    await expect(redeemStorageGrant(agent, {
      code: 'RATE-LIMIT', nowMs: t0, fetchFn: fetchMock as unknown as typeof fetch,
    })).rejects.toThrow(/429/);
    expect((await loadBlindTokenVault(agent)).pendingRedeem?.key).toMatch(/^code:[0-9a-f]{64}$/);

    await expect(redeemStorageGrant(agent, {
      code: 'BAD-KEY', nowMs: t0, fetchFn: fetchMock as unknown as typeof fetch,
    })).rejects.toThrow(/503/);
    expect((await loadBlindTokenVault(agent)).pendingRedeem?.key).toMatch(/^code:[0-9a-f]{64}$/);

    // Replaying the saved pendingRedeem into 400 InvalidOutputKey clears it, as does a fresh InvalidOutputKey.
    await expect(redeemStorageGrant(agent, {
      code: 'BAD-KEY', nowMs: t0, fetchFn: fetchMock as unknown as typeof fetch,
    })).rejects.toThrow(/400/);
    expect((await loadBlindTokenVault(agent)).pendingRedeem).toBeUndefined();

    await expect(redeemStorageGrant(agent, {
      code: 'BAD-KEY', nowMs: t0, fetchFn: fetchMock as unknown as typeof fetch,
    })).rejects.toThrow(/400/);
    expect((await loadBlindTokenVault(agent)).pendingRedeem).toBeUndefined();

    await expect(redeemStorageGrant(agent, {
      code: 'EXHAUSTED', nowMs: t0, fetchFn: fetchMock as unknown as typeof fetch,
    })).rejects.toThrow(/409/);
    expect((await loadBlindTokenVault(agent)).pendingRedeem).toBeUndefined();

    // Unscoped pendingRedeem (e.g. onboarding before profile exists) remains visible to any profile.
    await saveBlindTokenVault(agent, {
      version: 2,
      tokens: [],
      pendingRedeem: {
        key: 'handoff:onboard-1', requestId: 'req-onboard',
        prepared: pendingSnapshotBeforeFirstPost!.prepared,
        expiresAt: new Date(t0 + 60_000).toISOString(),
      },
    });
    expect((await getVaultSummary(agent, t0 + 1_000, ['did:dht:bob', 'did:dht:agent'])).pendingHandoffId).toBe('onboard-1');
  }, 30_000);

  it('isolates multi-profile deposits so Bob cannot claim Alice failed East token on automatic or retry deposits', async () => {
    const agent = createMemorySecretAgent('did:dht:agent');
    const aliceDid = 'did:dht:alice';
    const bobDid = 'did:dht:bob';
    const { config, suite, rsaKeys, eastDescriptor, westDescriptor } = backend;
    const grants = [
      { aud: 'dwn-cf-east', unit: STORAGE_UNIT_PRIMARY, count: 1 },
      { aud: 'dwn-cf-west', unit: STORAGE_UNIT_PRIMARY, count: 1 },
      { aud: 'dwn-cf-east', unit: STORAGE_UNIT_AGENT, count: 1 },
      { aud: 'dwn-cf-west', unit: STORAGE_UNIT_AGENT, count: 1 },
    ];
    let eastFails = true;
    const deposits: Array<{ url: string; did: string; msg: string; kid: string }> = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === `${DEFAULT_MINT_URL}/.well-known/mint-config.json`) return new Response(JSON.stringify(config), { status: 200 });
      if (url === `${DEFAULT_MINT_URL}/v1/invites/check`) {
        return new Response(JSON.stringify({ valid: true, scopes: { storage: { remainingUses: 1, grants } } }), { status: 200 });
      }
      if (url === `${DEFAULT_MINT_URL}/v1/invites/redeem`) {
        const body = JSON.parse(String(init?.body)) as { outputs: Array<{ kid: string; blindedMsg: string }> };
        const signatures = await Promise.all(body.outputs.map(async (out) => ({
          kid: out.kid,
          blindSig: toBase64Url(await suite.blindSign(rsaKeys.get(out.kid)!.privateKey, fromBase64Url(out.blindedMsg))),
        })));
        return new Response(JSON.stringify({ epoch: '2026-Q4', scope: 'storage', signatures }), { status: 200 });
      }
      if (url === 'https://cf-east.dwn.enbox.id/registration') {
        if (eastFails) return new Response(JSON.stringify({ code: 'UpstreamError' }), { status: 503 });
        const body = JSON.parse(String(init?.body)) as { registrationData: { did: string }; blindTokens: Array<{ kid: string; msg: string }> };
        deposits.push({ url, did: body.registrationData.did, kid: body.blindTokens[0]!.kid, msg: body.blindTokens[0]!.msg });
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      if (url === 'https://cf-west.dwn.enbox.id/registration') {
        const body = JSON.parse(String(init?.body)) as { registrationData: { did: string }; blindTokens: Array<{ kid: string; msg: string }> };
        deposits.push({ url, did: body.registrationData.did, kid: body.blindTokens[0]!.kid, msg: body.blindTokens[0]!.msg });
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      return new Response('missing', { status: 404 });
    });

    const descriptorsByEndpoint = {
      'https://cf-east.dwn.enbox.id': eastDescriptor,
      'https://cf-west.dwn.enbox.id': westDescriptor,
    };
    const endpoints = ['https://cf-east.dwn.enbox.id', 'https://cf-west.dwn.enbox.id'];

    // 1. Alice redeems & deposits while East fails -> Alice's East 1gb is tagged targetDid=aliceDid, East 50mb tagged agentDid.
    const aliceRedeem = await redeemStorageGrant(agent, { code: 'INV-ALICE', fetchFn: fetchMock as unknown as typeof fetch });
    const aliceEast1gb = aliceRedeem.tokens.find((t) => t.aud === 'dwn-cf-east' && t.unit === STORAGE_UNIT_PRIMARY)!;
    const aliceDep = await depositStoredTokensForTargets(agent, {
      ownerDid: aliceDid, agentDid: 'did:dht:agent', endpoints,
      tokenIds: aliceRedeem.tokens.map(tokenIdentityKey), descriptorsByEndpoint, fetchFn: fetchMock as unknown as typeof fetch,
    });
    expect(aliceDep.failed).toHaveLength(2);
    const vaultAfterAlice = await loadBlindTokenVault(agent);
    expect(vaultAfterAlice.tokens.find((t) => t.msg === aliceEast1gb.msg)?.targetDid).toBe(aliceDid);
    expect(vaultAfterAlice.tokens.find((t) => t.unit === STORAGE_UNIT_AGENT)?.targetDid).toBe('did:dht:agent');

    // 2. East recovers. Bob redeems & auto-deposits ONLY Bob's newly redeemed tokenIds -> Alice's East token untouched!
    eastFails = false;
    const bobRedeem = await redeemStorageGrant(agent, { code: 'INV-BOB', fetchFn: fetchMock as unknown as typeof fetch });
    const bobDep = await depositStoredTokensForTargets(agent, {
      ownerDid: bobDid, agentDid: 'did:dht:agent', endpoints,
      tokenIds: bobRedeem.tokens.map(tokenIdentityKey), descriptorsByEndpoint, fetchFn: fetchMock as unknown as typeof fetch,
    });
    expect(bobDep.deposited).toHaveLength(4);
    expect(deposits.some((d) => d.did === bobDid && d.msg === aliceEast1gb.msg)).toBe(false);

    // 3. Bob clicks "Retry pending deposits" (no tokenIds) -> still cannot claim Alice's tagged East 1gb token!
    const bobRetry = await depositStoredTokensForTargets(agent, {
      ownerDid: bobDid, agentDid: 'did:dht:agent', endpoints, descriptorsByEndpoint, fetchFn: fetchMock as unknown as typeof fetch,
    });
    expect(bobRetry.deposited.some((d) => d.did === bobDid)).toBe(false);
    expect(deposits.some((d) => d.did === bobDid && d.msg === aliceEast1gb.msg)).toBe(false);
    expect((await getVaultSummary(agent, undefined, [bobDid, 'did:dht:agent'])).totalTokens).toBe(0);
    expect((await getVaultSummary(agent, undefined, [aliceDid, 'did:dht:agent'])).totalTokens).toBe(1);
    await expect(prepareRegistrationAttemptTokens(agent, {
      did: bobDid, endpoint: 'https://cf-east.dwn.enbox.id', descriptor: eastDescriptor,
    })).rejects.toThrow(/storage grant is required/i);

    // 4. Alice clicks "Retry pending deposits" -> claims her own tagged East 1gb token cleanly!
    const aliceRetry = await depositStoredTokensForTargets(agent, {
      ownerDid: aliceDid, agentDid: 'did:dht:agent', endpoints, descriptorsByEndpoint, fetchFn: fetchMock as unknown as typeof fetch,
    });
    expect(aliceRetry.deposited).toHaveLength(1);
    expect(aliceRetry.deposited[0]!.did).toBe(aliceDid);
    expect((await loadBlindTokenVault(agent)).tokens).toHaveLength(0);
  }, 30_000);
});
