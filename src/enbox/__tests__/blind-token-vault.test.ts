import { beforeAll, describe, expect, it, vi } from 'vitest';
import { RSABSSA } from '@cloudflare/blindrsa-ts';

import {
  formatKeyId,
  fromBase64Url,
  MAX_EXCHANGE_INPUTS,
  type MintConfigDocument,
  parseKeyId,
  type ServerBlindTokenDescriptor,
  toBase64Url,
} from '@/lib/blind-tokens';
import {
  BLIND_TOKENS_SECRET_KEY,
  claimAndStoreInvite,
  countAvailableCreditsForEndpoint,
  getVaultSummary,
  hasCreditsForEndpoint,
  importMintCredits,
  loadBlindTokenVault,
  redeemStorageBlockForDid,
  refreshMintCredits,
  saveBlindTokenVault,
} from '../blind-token-vault';

function createMemorySecretAgent() {
  const store = new Map<string, Uint8Array>();
  return {
    agentDid: { uri: 'did:dht:agent' },
    secrets: {
      get: vi.fn(async (key: string) => store.get(key)),
      put: vi.fn(async (key: string, value: Uint8Array) => {
        store.set(key, value);
      }),
    },
    _store: store,
  };
}

async function makeBackendMock() {
  const rsaKeys = new Map<string, CryptoKeyPair>();
  const keys = [];
  const specs = [
    { aud: 'mint', unit: 'c1', epoch: '2026-Q4' },
    { aud: 'mint', unit: 'c4', epoch: '2026-Q4' },
    { aud: 'mint', unit: 'c16', epoch: '2026-Q4' },
    { aud: 'dwn-cf-east', unit: 'storage-50mb-1yr', epoch: '2026-Q4' },
    { aud: 'dwn-cf-west', unit: 'storage-50mb-1yr', epoch: '2026-Q4' },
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
    version: 1,
    issuer: 'https://mint.enbox.id',
    suite: 'RSABSSA-SHA384-PSS-Randomized',
    creditValueUsdCents: 25,
    mintDenominations: [
      { unit: 'c1', credits: 1 },
      { unit: 'c4', credits: 4 },
      { unit: 'c16', credits: 16 },
    ],
    tariffs: [
      { aud: 'dwn-cf-east', unit: 'storage-50mb-1yr', credits: 1 },
      { aud: 'dwn-cf-west', unit: 'storage-50mb-1yr', credits: 1 },
    ],
    currentEpoch: '2026-Q4',
    keys,
    issuedAt: '2026-10-01T00:00:00.000Z',
  };

  const suite = RSABSSA.SHA384.PSS.Randomized({ supportsRSARAW: false });
  const eastDescriptor: ServerBlindTokenDescriptor = {
    audience: 'dwn-cf-east',
    issuerUrls: ['https://mint.enbox.id'],
    units: [{ unit: 'storage-50mb-1yr', bytes: 50 * 1024 * 1024, durationSeconds: 31_536_000 }],
    registrationUrl: 'https://cf-east.dwn.enbox.id/registration',
    quotaUrl: 'https://cf-east.dwn.enbox.id/registration/quota',
  };
  const westDescriptor: ServerBlindTokenDescriptor = {
    audience: 'dwn-cf-west',
    issuerUrls: ['https://mint.enbox.id'],
    units: [{ unit: 'storage-50mb-1yr', bytes: 50 * 1024 * 1024, durationSeconds: 31_536_000 }],
    registrationUrl: 'https://cf-west.dwn.enbox.id/registration',
    quotaUrl: 'https://cf-west.dwn.enbox.id/registration/quota',
  };

  return { config, rsaKeys, suite, eastDescriptor, westDescriptor };
}

describe('blind-token-vault', () => {
  let backend: Awaited<ReturnType<typeof makeBackendMock>>;

  beforeAll(async () => {
    backend = await makeBackendMock();
  }, 30_000);

  it('returns false from hasCreditsForEndpoint when agent.secrets is absent', async () => {
    const bareAgent = { agentDid: { uri: 'did:dht:agent' } };
    expect(
      await hasCreditsForEndpoint(bareAgent, {
        audience: 'dwn-cf-east',
        issuerUrls: ['https://mint.enbox.id'],
        units: [],
        registrationUrl: 'https://cf-east.dwn.enbox.id/registration',
        quotaUrl: 'https://cf-east.dwn.enbox.id/registration/quota',
      }),
    ).toBe(false);
  });

  it('claims invite credits, swaps on DWN registration, retains service tokens across 503, and clears 409', async () => {
    const agent = createMemorySecretAgent();
    const { config, suite, rsaKeys, eastDescriptor } = backend;
    let dwnMode: 'ok' | 'fail503' | 'conflict409' = 'fail503';
    let exchangeCalls = 0;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/.well-known/mint-config.json')) {
        return new Response(JSON.stringify(config), { status: 200 });
      }
      if (url.endsWith('/v1/invites/info')) {
        return new Response(
          JSON.stringify({ valid: true, credits: 4, remainingUses: 1, expiresAt: null }),
          { status: 200 },
        );
      }
      if (url.endsWith('/v1/invites/redeem') || url.endsWith('/v1/exchange')) {
        if (url.endsWith('/v1/exchange')) exchangeCalls += 1;
        const body = JSON.parse(String(init?.body)) as {
          outputs: Array<{ kid: string; blindedMsg: string }>;
        };
        const signatures = await Promise.all(
          body.outputs.map(async (out) => {
            const kp = rsaKeys.get(out.kid)!;
            const blindSig = await suite.blindSign(kp.privateKey, fromBase64Url(out.blindedMsg));
            return { kid: out.kid, blindSig: toBase64Url(blindSig) };
          }),
        );
        return new Response(JSON.stringify({ signatures }), { status: 200 });
      }
      if (url === 'https://cf-east.dwn.enbox.id/registration') {
        if (dwnMode === 'fail503') {
          return new Response(JSON.stringify({ code: 'UpstreamError', message: 'try again' }), { status: 503 });
        }
        if (dwnMode === 'conflict409') {
          return new Response(JSON.stringify({ code: 'TokenAlreadySpent', message: 'spent' }), { status: 409 });
        }
        return new Response(
          JSON.stringify({
            success: true,
            grantedBytes: 50 * 1024 * 1024,
            totalStorageBytes: 50 * 1024 * 1024,
            activeLeases: 1,
          }),
          { status: 200 },
        );
      }
      return new Response('missing', { status: 404 });
    });

    const claimed = await claimAndStoreInvite(agent, {
      inviteCode: 'INV-4',
      fetchFn: fetchMock as unknown as typeof fetch,
    });
    expect(claimed.addedCredits).toBe(4);
    expect(claimed.summary.totalCredits).toBe(4);
    expect(agent._store.has(BLIND_TOKENS_SECRET_KEY)).toBe(true);
    expect(await hasCreditsForEndpoint(agent, eastDescriptor)).toBe(true);

    // Attempt 1 fails with 503: swaps c4 -> dwn-cf-east + 3xc1 change, retains unspent dwn-cf-east token.
    await expect(
      redeemStorageBlockForDid(agent, {
        did: 'did:dht:alice',
        endpoint: 'https://cf-east.dwn.enbox.id',
        descriptor: eastDescriptor,
        fetchFn: fetchMock as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/503/);

    expect(exchangeCalls).toBe(1);
    const after503 = await loadBlindTokenVault(agent);
    expect(after503.mintCredits.map((t) => parseKeyId(t.kid)?.unit)).toEqual(['c1', 'c1', 'c1']);
    expect(after503.serviceTokens['dwn-cf-east']).toHaveLength(1);

    // Retry succeeds on 200 OK WITHOUT another exchange call and removes the spent service token.
    dwnMode = 'ok';
    const registered = await redeemStorageBlockForDid(agent, {
      did: 'did:dht:alice',
      endpoint: 'https://cf-east.dwn.enbox.id',
      descriptor: eastDescriptor,
      fetchFn: fetchMock as unknown as typeof fetch,
    });
    expect(registered.grantedBytes).toBe(50 * 1024 * 1024);
    expect(exchangeCalls).toBe(1);

    const after200 = await getVaultSummary(agent);
    expect(after200.totalCredits).toBe(3);
    expect(after200.totalServiceTokenCount).toBe(0);

    // 409 TokenAlreadySpent removes the dead service token cleanly after failed submit.
    dwnMode = 'conflict409';
    await expect(
      redeemStorageBlockForDid(agent, {
        did: 'did:dht:alice',
        endpoint: 'https://cf-east.dwn.enbox.id',
        descriptor: eastDescriptor,
        fetchFn: fetchMock as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/409/);
    const after409 = await getVaultSummary(agent);
    expect(after409.totalCredits).toBe(2);
    expect(after409.totalServiceTokenCount).toBe(0);
  }, 30_000);

  it('serializes concurrent multi-endpoint registrations and supports refreshing credits', async () => {
    const agent = createMemorySecretAgent();
    const { config, suite, rsaKeys, eastDescriptor, westDescriptor } = backend;
    const exchangeInputsSeen = new Set<string>();

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/.well-known/mint-config.json')) {
        return new Response(JSON.stringify(config), { status: 200 });
      }
      if (url.endsWith('/v1/invites/info')) {
        return new Response(
          JSON.stringify({ valid: true, credits: 4, remainingUses: 1, expiresAt: null }),
          { status: 200 },
        );
      }
      if (url.endsWith('/v1/invites/redeem') || url.endsWith('/v1/exchange')) {
        const body = JSON.parse(String(init?.body)) as {
          inputs?: Array<{ kid: string; msg: string }>;
          outputs: Array<{ kid: string; blindedMsg: string }>;
        };
        if (url.endsWith('/v1/exchange') && body.inputs) {
          for (const inp of body.inputs) {
            if (exchangeInputsSeen.has(inp.msg)) {
              return new Response(JSON.stringify({ code: 'TokenAlreadySpent' }), { status: 409 });
            }
            exchangeInputsSeen.add(inp.msg);
          }
        }
        const signatures = await Promise.all(
          body.outputs.map(async (out) => {
            const kp = rsaKeys.get(out.kid)!;
            const blindSig = await suite.blindSign(kp.privateKey, fromBase64Url(out.blindedMsg));
            return { kid: out.kid, blindSig: toBase64Url(blindSig) };
          }),
        );
        return new Response(JSON.stringify({ signatures }), { status: 200 });
      }
      if (url.endsWith('/registration')) {
        return new Response(
          JSON.stringify({
            success: true,
            grantedBytes: 50 * 1024 * 1024,
            totalStorageBytes: 50 * 1024 * 1024,
            activeLeases: 1,
          }),
          { status: 200 },
        );
      }
      return new Response('missing', { status: 404 });
    });

    await claimAndStoreInvite(agent, {
      inviteCode: 'INV-CONCURRENT',
      fetchFn: fetchMock as unknown as typeof fetch,
    });

    // Register East and West simultaneously against one c4 credit note.
    const [eastRes, westRes] = await Promise.all([
      redeemStorageBlockForDid(agent, {
        did: 'did:dht:alice',
        endpoint: 'https://cf-east.dwn.enbox.id',
        descriptor: eastDescriptor,
        fetchFn: fetchMock as unknown as typeof fetch,
      }),
      redeemStorageBlockForDid(agent, {
        did: 'did:dht:alice',
        endpoint: 'https://cf-west.dwn.enbox.id',
        descriptor: westDescriptor,
        fetchFn: fetchMock as unknown as typeof fetch,
      }),
    ]);

    expect(eastRes.registration.success).toBe(true);
    expect(westRes.registration.success).toBe(true);

    const summary = await refreshMintCredits(agent, {
      fetchFn: fetchMock as unknown as typeof fetch,
    });
    expect(summary.totalCredits).toBe(2);
    expect(summary.denominations).toEqual([
      { unit: 'c1', count: 2, creditsPerToken: 1, totalCredits: 2 },
    ]);
  }, 30_000);

  it('rejects cross-origin registrationUrl without swapping or spending credits', async () => {
    const agent = createMemorySecretAgent();
    await saveBlindTokenVault(agent, {
      version: 1,
      mintUrl: 'https://mint.enbox.id',
      mintCredits: [
        {
          kid: 'mint:c4:2026-Q4',
          msg: 'note-1',
          sig: 'sig-1',
          credits: 4,
          addedAt: '2026-11-23T00:00:00.000Z',
        },
      ],
      serviceTokens: {},
    });

    const fetchSpy = vi.fn();
    await expect(
      redeemStorageBlockForDid(agent, {
        did: 'did:dht:alice',
        endpoint: 'https://cf-east.dwn.enbox.id',
        descriptor: {
          ...backend.eastDescriptor,
          registrationUrl: 'https://attacker.example/steal-token',
        },
        fetchFn: fetchSpy as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/origin/i);

    expect(fetchSpy).not.toHaveBeenCalled();
    expect((await getVaultSummary(agent)).totalCredits).toBe(4);
  });

  it('checks issuerUrls compatibility in hasCreditsForEndpoint', async () => {
    const agent = createMemorySecretAgent();
    await saveBlindTokenVault(agent, {
      version: 1,
      mintUrl: 'https://mint.enbox.id',
      mintCredits: [
        {
          kid: 'mint:c1:2026-Q4',
          msg: 'note-1',
          sig: 'sig-1',
          credits: 1,
          addedAt: '2026-11-23T00:00:00.000Z',
        },
      ],
      serviceTokens: {},
    });

    expect(await hasCreditsForEndpoint(agent, backend.eastDescriptor)).toBe(true);
    expect(
      await hasCreditsForEndpoint(agent, {
        ...backend.eastDescriptor,
        issuerUrls: ['https://other-mint.example'],
      }),
    ).toBe(false);

    // An already-minted service token for the audience remains spendable even if issuerUrls changed.
    await saveBlindTokenVault(agent, {
      version: 1,
      mintUrl: 'https://mint.enbox.id',
      mintCredits: [],
      serviceTokens: {
        'dwn-cf-east': [
          {
            kid: 'dwn-cf-east:storage-50mb-1yr:2026-Q4',
            msg: 'svc-1',
            sig: 'sig-1',
            credits: 1,
            addedAt: '2026-11-23T00:00:00.000Z',
          },
        ],
      },
    });
    expect(
      await hasCreditsForEndpoint(agent, {
        ...backend.eastDescriptor,
        issuerUrls: ['https://other-mint.example'],
      }),
    ).toBe(true);
  });

  it('batches refreshMintCredits over MAX_EXCHANGE_INPUTS and cleans up expired-only vaults', async () => {
    const agent = createMemorySecretAgent();
    const { config, suite, rsaKeys } = backend;
    const batchSizes: number[] = [];

    const initialNotes = [
      ...Array.from({ length: 31 }, (_, i) => ({
        kid: 'mint:c1:2026-Q4',
        msg: `c1-a-${i}`,
        sig: 'sig',
        credits: 1,
        addedAt: '2026-11-23T00:00:00.000Z',
        redeemBefore: '2028-01-01T00:00:00.000Z',
      })),
      {
        kid: 'mint:c4:2026-Q4',
        msg: 'c4-mid',
        sig: 'sig',
        credits: 4,
        addedAt: '2026-11-23T00:00:00.000Z',
        redeemBefore: '2028-01-01T00:00:00.000Z',
      },
      {
        kid: 'mint:c1:2026-Q4',
        msg: 'c1-tail',
        sig: 'sig',
        credits: 1,
        addedAt: '2026-11-23T00:00:00.000Z',
        redeemBefore: '2028-01-01T00:00:00.000Z',
      },
    ];

    await saveBlindTokenVault(agent, {
      version: 1,
      mintUrl: 'https://mint.enbox.id',
      mintCredits: initialNotes,
      serviceTokens: {},
    });

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/.well-known/mint-config.json')) {
        return new Response(JSON.stringify(config), { status: 200 });
      }
      if (url.endsWith('/v1/exchange')) {
        const body = JSON.parse(String(init?.body)) as {
          inputs: Array<{ kid: string }>;
          outputs: Array<{ kid: string; blindedMsg: string }>;
        };
        batchSizes.push(body.inputs.length);
        const signatures = await Promise.all(
          body.outputs.map(async (out) => {
            const kp = rsaKeys.get(out.kid)!;
            const blindSig = await suite.blindSign(kp.privateKey, fromBase64Url(out.blindedMsg));
            return { kid: out.kid, blindSig: toBase64Url(blindSig) };
          }),
        );
        return new Response(JSON.stringify({ signatures }), { status: 200 });
      }
      return new Response('missing', { status: 404 });
    });

    const consolidated = await refreshMintCredits(agent, {
      fetchFn: fetchMock as unknown as typeof fetch,
      nowMs: Date.parse('2026-11-24T00:00:00.000Z'),
    });

    expect(batchSizes.every((size) => size <= MAX_EXCHANGE_INPUTS)).toBe(true);
    expect(batchSizes).toEqual([32, 1, 6]);
    expect(consolidated.totalCredits).toBe(36);
    expect(consolidated.mintTokenCount).toBe(3);
    expect(consolidated.denominations).toEqual([
      { unit: 'c16', count: 2, creditsPerToken: 16, totalCredits: 32 },
      { unit: 'c4', count: 1, creditsPerToken: 4, totalCredits: 4 },
    ]);

    // Expired-only notes should be pruned locally without hitting /v1/exchange.
    await saveBlindTokenVault(agent, {
      version: 1,
      mintUrl: 'https://mint.enbox.id',
      mintCredits: [
        {
          kid: 'mint:c1:2026-Q1',
          msg: 'expired-1',
          sig: 'sig',
          credits: 1,
          addedAt: '2026-01-01T00:00:00.000Z',
          redeemBefore: '2026-06-01T00:00:00.000Z',
        },
      ],
      serviceTokens: {},
    });
    const fetchNoop = vi.fn();
    const pruned = await refreshMintCredits(agent, {
      fetchFn: fetchNoop as unknown as typeof fetch,
      nowMs: Date.parse('2026-11-24T00:00:00.000Z'),
    });
    expect(fetchNoop).not.toHaveBeenCalled();
    expect(pruned.totalCredits).toBe(0);
    expect(pruned.expiredMintTokenCount).toBe(0);
  }, 30_000);

  it('imports aud=mint tokens idempotently, guards against mint switches, and redeems multiple storage blocks on cf-east and cf-west', async () => {
    const agent = createMemorySecretAgent();
    const { config, suite, rsaKeys, eastDescriptor, westDescriptor } = backend;
    const seenRegistrationCounts: number[] = [];

    const signMintToken = async (unit: 'c4' | 'c1') => {
      const kid = formatKeyId('mint', unit, '2026-Q4');
      const kp = rsaKeys.get(kid)!;
      const msg = crypto.getRandomValues(new Uint8Array(32));
      const blindReq = await suite.blind(kp.publicKey, msg);
      const blindSig = await suite.blindSign(kp.privateKey, blindReq.blindedMsg);
      const sig = await suite.finalize(kp.publicKey, msg, blindSig, blindReq.inv);
      return { kid, msg: toBase64Url(msg), sig: toBase64Url(sig) };
    };

    const starterTokens = [await signMintToken('c4'), await signMintToken('c1')];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/.well-known/mint-config.json')) {
        return new Response(JSON.stringify(config), { status: 200 });
      }
      if (url.endsWith('/v1/exchange')) {
        const body = JSON.parse(String(init?.body)) as {
          outputs: Array<{ kid: string; blindedMsg: string }>;
        };
        const signatures = await Promise.all(
          body.outputs.map(async (out) => {
            const kp = rsaKeys.get(out.kid)!;
            const blindSig = await suite.blindSign(kp.privateKey, fromBase64Url(out.blindedMsg));
            return { kid: out.kid, blindSig: toBase64Url(blindSig) };
          }),
        );
        return new Response(JSON.stringify({ signatures }), { status: 200 });
      }
      if (url.endsWith('/registration')) {
        const body = JSON.parse(String(init?.body)) as { blindTokens?: unknown[] };
        const count = Array.isArray(body.blindTokens) ? body.blindTokens.length : 1;
        seenRegistrationCounts.push(count);
        return new Response(
          JSON.stringify({
            success: true,
            grantedBytes: count * 50 * 1024 * 1024,
            totalStorageBytes: count * 50 * 1024 * 1024,
            activeLeases: 1,
          }),
          { status: 200 },
        );
      }
      return new Response('missing', { status: 404 });
    });

    const firstImport = await importMintCredits(agent, {
      tokens: starterTokens,
      fetchFn: fetchMock as unknown as typeof fetch,
    });
    expect(firstImport.addedCredits).toBe(5);
    expect(await countAvailableCreditsForEndpoint(agent, eastDescriptor)).toBe(5);

    // Re-importing the exact same tokens is a no-op
    const duplicateImport = await importMintCredits(agent, {
      tokens: starterTokens,
      fetchFn: fetchMock as unknown as typeof fetch,
    });
    expect(duplicateImport.addedCredits).toBe(0);

    // Importing from a different mint while active credits exist must fail rather than relabeling notes.
    await expect(
      importMintCredits(agent, {
        tokens: starterTokens,
        mintUrl: 'https://other-mint.example',
        fetchFn: fetchMock as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/belong to https:\/\/mint\.enbox\.id/i);

    const eastRes = await redeemStorageBlockForDid(agent, {
      did: 'did:dht:alice',
      endpoint: 'https://cf-east.dwn.enbox.id',
      descriptor: eastDescriptor,
      count: 2,
      fetchFn: fetchMock as unknown as typeof fetch,
    });
    expect(eastRes.grantedBytes).toBe(2 * 50 * 1024 * 1024);
    expect(await countAvailableCreditsForEndpoint(agent, westDescriptor)).toBe(3);

    const westRes = await redeemStorageBlockForDid(agent, {
      did: 'did:dht:alice',
      endpoint: 'https://cf-west.dwn.enbox.id',
      descriptor: westDescriptor,
      count: 2,
      fetchFn: fetchMock as unknown as typeof fetch,
    });
    expect(westRes.grantedBytes).toBe(2 * 50 * 1024 * 1024);
    expect(seenRegistrationCounts).toEqual([2, 2]);

    const finalSummary = await getVaultSummary(agent);
    expect(finalSummary.totalCredits).toBe(1);
  }, 30_000);
});
