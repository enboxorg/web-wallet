import { beforeAll, describe, expect, it, vi } from 'vitest';
import { RSABSSA } from '@cloudflare/blindrsa-ts';

import {
  BlindTokenHttpError,
  formatKeyId,
  fromBase64Url,
  InsufficientStorageTokensError,
  type MintConfigDocument,
  NON_DWN_INVITE_MESSAGE,
  NonDwnInviteError,
  type ServerBlindTokenDescriptor,
  STORAGE_UNIT_1GB_1YR,
  STORAGE_UNIT_50MB_1YR,
  toBase64Url,
} from '@/lib/blind-tokens';
import {
  BLIND_TOKENS_SECRET_KEY,
  claimAndStoreInvite,
  getPendingInviteRedemption,
  getVaultSummary,
  importDwnStorageTokens,
  isMintVerificationOrOutageError,
  loadBlindTokenVault,
  MAX_TOKENS_PER_ATTEMPT,
  MintVerificationError,
  PENDING_INVITE_REPLAY_WINDOW_MS,
  pruneExpiredServiceTokens,
  redeemStorageTokenForDid,
  saveBlindTokenVault,
  TOKEN_ALREADY_SPENT_TOP_UP_MESSAGE,
  TokenAlreadySpentTopUpError,
} from '../blind-token-vault';

async function countAudienceTokens(
  agent: Parameters<typeof getVaultSummary>[0],
  audience: string,
): Promise<number> {
  const summary = await getVaultSummary(agent);
  return summary.serviceTokensByAudience[audience]?.count ?? 0;
}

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
    { aud: 'dwn-cf-east', unit: STORAGE_UNIT_1GB_1YR, epoch: '2026-Q4' },
    { aud: 'dwn-cf-east', unit: STORAGE_UNIT_50MB_1YR, epoch: '2026-Q4' },
    { aud: 'dwn-cf-west', unit: STORAGE_UNIT_1GB_1YR, epoch: '2026-Q4' },
    { aud: 'dwn-cf-west', unit: STORAGE_UNIT_50MB_1YR, epoch: '2026-Q4' },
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
      notAfter: '2028-01-01T00:00:00.000Z',
      redeemBefore: '2029-01-01T00:00:00.000Z',
      active: true,
    });
  }

  const config: MintConfigDocument = {
    version: 2,
    issuer: 'https://mint.enbox.id',
    suite: 'RSABSSA-SHA384-PSS-Randomized',
    units: specs.map(({ aud, unit }) => ({ aud, unit })),
    templates: {
      'dwn-storage-1gb-1yr': {
        grants: specs.map(({ aud, unit }) => ({ aud, unit, count: 1 })),
      },
    },
    currentEpoch: '2026-Q4',
    keys,
    issuedAt: '2026-10-01T00:00:00.000Z',
  };

  const suite = RSABSSA.SHA384.PSS.Randomized({ supportsRSARAW: false });
  const eastDescriptor: ServerBlindTokenDescriptor = {
    audience: 'dwn-cf-east',
    issuerUrls: ['https://mint.enbox.id'],
    units: [
      { unit: STORAGE_UNIT_1GB_1YR, bytes: 1024 ** 3, durationSeconds: 31_536_000 },
      { unit: STORAGE_UNIT_50MB_1YR, bytes: 50 * 1024 * 1024, durationSeconds: 31_536_000 },
    ],
    registrationUrl: 'https://cf-east.dwn.enbox.id/registration',
    quotaUrl: 'https://cf-east.dwn.enbox.id/registration/quota',
  };
  const westDescriptor: ServerBlindTokenDescriptor = {
    audience: 'dwn-cf-west',
    issuerUrls: ['https://mint.enbox.id'],
    units: [
      { unit: STORAGE_UNIT_1GB_1YR, bytes: 1024 ** 3, durationSeconds: 31_536_000 },
      { unit: STORAGE_UNIT_50MB_1YR, bytes: 50 * 1024 * 1024, durationSeconds: 31_536_000 },
    ],
    registrationUrl: 'https://cf-west.dwn.enbox.id/registration',
    quotaUrl: 'https://cf-west.dwn.enbox.id/registration/quota',
  };

  return { config, rsaKeys, suite, eastDescriptor, westDescriptor };
}

describe('blind-token-vault (Mint v2 typed DWN tokens)', () => {
  let backend: Awaited<ReturnType<typeof makeBackendMock>>;

  beforeAll(async () => {
    backend = await makeBackendMock();
  }, 30_000);

  it('returns an empty summary from getVaultSummary when agent.secrets is absent', async () => {
    const bareAgent = { agentDid: { uri: 'did:dht:agent' } };
    const summary = await getVaultSummary(bareAgent);
    expect(summary.totalServiceTokenCount).toBe(0);
    expect(summary.serviceTokensByAudience).toEqual({});
  });

  it('claims a 4-token dwn-storage-1gb-1yr invite in 1 RT, prefers 1gb for ownerDid and 50mb for agentDid, retains on 503, and clears 409', async () => {
    const agent = createMemorySecretAgent();
    const { config, suite, rsaKeys, eastDescriptor } = backend;
    let dwnMode: 'ok' | 'fail503' | 'conflict409' = 'fail503';
    const seenKids: string[] = [];

    const grants = [
      { aud: 'dwn-cf-east', unit: STORAGE_UNIT_1GB_1YR, count: 1 },
      { aud: 'dwn-cf-east', unit: STORAGE_UNIT_50MB_1YR, count: 1 },
      { aud: 'dwn-cf-west', unit: STORAGE_UNIT_1GB_1YR, count: 1 },
      { aud: 'dwn-cf-west', unit: STORAGE_UNIT_50MB_1YR, count: 1 },
    ];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/.well-known/mint-config.json')) {
        return new Response(JSON.stringify(config), { status: 200 });
      }
      if (url.endsWith('/v1/invites/info')) {
        return new Response(
          JSON.stringify({ valid: true, template: 'dwn-storage-1gb-1yr', grants, remainingUses: 1, expiresAt: null }),
          { status: 200 },
        );
      }
      if (url.endsWith('/v1/invites/redeem')) {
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
        const body = JSON.parse(String(init?.body)) as { blindTokens: Array<{ kid: string }> };
        seenKids.push(body.blindTokens[0]!.kid);
        if (dwnMode === 'fail503') {
          return new Response(JSON.stringify({ code: 'UpstreamError', message: 'try again' }), { status: 503 });
        }
        if (dwnMode === 'conflict409') {
          return new Response(JSON.stringify({ code: 'TokenAlreadySpent', message: 'spent' }), { status: 409 });
        }
        const is1Gb = body.blindTokens[0]!.kid.includes(STORAGE_UNIT_1GB_1YR);
        return new Response(
          JSON.stringify({
            success: true,
            grantedBytes: is1Gb ? 1024 ** 3 : 50 * 1024 * 1024,
            totalStorageBytes: is1Gb ? 1024 ** 3 : 50 * 1024 * 1024,
            activeLeases: 1,
          }),
          { status: 200 },
        );
      }
      return new Response('missing', { status: 404 });
    });

    const claimed = await claimAndStoreInvite(agent, {
      inviteCode: 'INV-STORAGE-1GB',
      fetchFn: fetchMock as unknown as typeof fetch,
    });
    expect(claimed.addedCount).toBe(4);
    expect(claimed.summary.totalServiceTokenCount).toBe(4);
    expect(agent._store.has(BLIND_TOKENS_SECRET_KEY)).toBe(true);
    expect(await countAudienceTokens(agent, eastDescriptor.audience)).toBe(2);

    // Pending invite redemption state must be wiped atomically after saving unblinded tokens.
    const savedVault = await loadBlindTokenVault(agent);
    expect(savedVault.pendingInviteRedemptions).toBeUndefined();

    // Attempt 1 fails with 503: selects storage-1gb-1yr first, retains token for safe retry.
    await expect(
      redeemStorageTokenForDid(agent, {
        did: 'did:dht:alice',
        endpoint: 'https://cf-east.dwn.enbox.id',
        descriptor: eastDescriptor,
        fetchFn: fetchMock as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/503/);
    expect(seenKids[0]).toBe('dwn-cf-east:storage-1gb-1yr:2026-Q4');
    expect(await countAudienceTokens(agent, eastDescriptor.audience)).toBe(2);

    // Retry succeeds on 200 OK with storage-1gb-1yr and removes only the spent 1gb token.
    dwnMode = 'ok';
    const ownerRes = await redeemStorageTokenForDid(agent, {
      did: 'did:dht:alice',
      endpoint: 'https://cf-east.dwn.enbox.id',
      descriptor: eastDescriptor,
      fetchFn: fetchMock as unknown as typeof fetch,
    });
    expect(ownerRes.unit).toBe(STORAGE_UNIT_1GB_1YR);
    expect(ownerRes.grantedBytes).toBe(1024 ** 3);
    expect(await countAudienceTokens(agent, eastDescriptor.audience)).toBe(1);

    // Remaining token is storage-50mb-1yr -> 409 TokenAlreadySpent removes dead token cleanly with clear error.
    dwnMode = 'conflict409';
    await expect(
      redeemStorageTokenForDid(agent, {
        did: 'did:dht:agent',
        endpoint: 'https://cf-east.dwn.enbox.id',
        descriptor: eastDescriptor,
        preferredUnit: STORAGE_UNIT_50MB_1YR,
        strictUnit: true,
        fetchFn: fetchMock as unknown as typeof fetch,
      }),
    ).rejects.toThrow(TokenAlreadySpentTopUpError);
    expect(await countAudienceTokens(agent, eastDescriptor.audience)).toBe(0);
  }, 30_000);

  it('persists PreparedBlindState inside encrypted vault across dropped redeem and replays identical outputs on retry', async () => {
    const agent = createMemorySecretAgent();
    const { config, suite, rsaKeys } = backend;
    const grants = [
      { aud: 'dwn-cf-east', unit: STORAGE_UNIT_1GB_1YR, count: 1 },
      { aud: 'dwn-cf-west', unit: STORAGE_UNIT_1GB_1YR, count: 1 },
    ];
    let firstOutputs: string | null = null;
    let calls = 0;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/.well-known/mint-config.json')) {
        return new Response(JSON.stringify(config), { status: 200 });
      }
      if (url.endsWith('/v1/invites/info')) {
        return new Response(
          JSON.stringify({ valid: true, template: 'dwn-storage-1gb-1yr', grants, remainingUses: 1, expiresAt: null }),
          { status: 200 },
        );
      }
      if (url.endsWith('/v1/invites/redeem')) {
        calls += 1;
        const body = JSON.parse(String(init?.body)) as {
          outputs: Array<{ kid: string; blindedMsg: string }>;
        };
        if (calls === 1) {
          firstOutputs = JSON.stringify(body.outputs);
          throw new Error('socket closed');
        }
        expect(JSON.stringify(body.outputs)).toBe(firstOutputs);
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

    await expect(
      claimAndStoreInvite(agent, {
        inviteCode: 'INV-RETRY-VAULT',
        fetchFn: fetchMock as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/socket closed/);

    const midVault = await loadBlindTokenVault(agent);
    expect(Object.keys(midVault.pendingInviteRedemptions ?? {})).toHaveLength(1);

    const recovered = await claimAndStoreInvite(agent, {
      inviteCode: 'INV-RETRY-VAULT',
      fetchFn: fetchMock as unknown as typeof fetch,
    });
    expect(recovered.addedCount).toBe(2);
    const finalVault = await loadBlindTokenVault(agent);
    expect(finalVault.pendingInviteRedemptions).toBeUndefined();
  }, 30_000);

  it('refuses non-DWN app bundle invites in claimAndStoreInvite without consuming the invite', async () => {
    const agent = createMemorySecretAgent();
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/v1/invites/info')) {
        return new Response(
          JSON.stringify({
            valid: true,
            template: 'partner-bundle',
            grants: [
              { aud: 'dwn-cf-east', unit: STORAGE_UNIT_1GB_1YR, count: 1 },
              { aud: 'partner-app', unit: 'plan-13w', count: 1 },
            ],
            remainingUses: 1,
            expiresAt: null,
          }),
          { status: 200 },
        );
      }
      throw new Error(`Should not call ${String(input)}`);
    });

    await expect(
      claimAndStoreInvite(agent, {
        inviteCode: 'APP-BUNDLE',
        fetchFn: fetchMock as unknown as typeof fetch,
      }),
    ).rejects.toThrow(new NonDwnInviteError(['partner-app'], NON_DWN_INVITE_MESSAGE));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('imports typed DWN tokens idempotently, rejects aud=mint tokens, and redeems 1gb for ownerDid and 50mb for agentDid on East and West', async () => {
    const agent = createMemorySecretAgent();
    const { config, suite, rsaKeys, eastDescriptor, westDescriptor } = backend;

    const signToken = async (aud: string, unit: string) => {
      const kid = formatKeyId(aud, unit, '2026-Q4');
      const kp = rsaKeys.get(kid)!;
      const msg = suite.prepare(crypto.getRandomValues(new Uint8Array(32)));
      const blindReq = await suite.blind(kp.publicKey, msg);
      const blindSig = await suite.blindSign(kp.privateKey, blindReq.blindedMsg);
      const sig = await suite.finalize(kp.publicKey, msg, blindSig, blindReq.inv);
      return { kid, msg: toBase64Url(msg), sig: toBase64Url(sig) };
    };

    // Must reject legacy aud=mint tokens cleanly.
    await expect(
      importDwnStorageTokens(agent, {
        tokens: [{ kid: 'mint:c16:2026-Q4', msg: 'm', sig: 's' }],
      }),
    ).rejects.toThrow(/invalid DWN storage token/i);

    const bundle = [
      await signToken('dwn-cf-east', STORAGE_UNIT_1GB_1YR),
      await signToken('dwn-cf-east', STORAGE_UNIT_50MB_1YR),
      await signToken('dwn-cf-west', STORAGE_UNIT_1GB_1YR),
      await signToken('dwn-cf-west', STORAGE_UNIT_50MB_1YR),
    ];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/.well-known/mint-config.json')) {
        return new Response(JSON.stringify(config), { status: 200 });
      }
      if (url.endsWith('/registration')) {
        const body = JSON.parse(String(init?.body)) as { blindTokens: Array<{ kid: string }> };
        const is1Gb = body.blindTokens[0]!.kid.includes(STORAGE_UNIT_1GB_1YR);
        return new Response(
          JSON.stringify({
            success: true,
            grantedBytes: is1Gb ? 1024 ** 3 : 50 * 1024 * 1024,
            totalStorageBytes: is1Gb ? 1024 ** 3 : 50 * 1024 * 1024,
            activeLeases: 1,
          }),
          { status: 200 },
        );
      }
      return new Response('missing', { status: 404 });
    });

    const first = await importDwnStorageTokens(agent, {
      tokens: bundle,
      mintUrl: 'https://mint.enbox.id',
      fetchFn: fetchMock as unknown as typeof fetch,
    });
    expect(first.addedCount).toBe(4);

    // Re-importing identical tokens is a no-op
    const dup = await importDwnStorageTokens(agent, {
      tokens: bundle,
      mintUrl: 'https://mint.enbox.id',
      fetchFn: fetchMock as unknown as typeof fetch,
    });
    expect(dup.addedCount).toBe(0);

    // agentDid spends strict 50mb sync tokens on East & West
    const agentEast = await redeemStorageTokenForDid(agent, {
      did: 'did:dht:agent',
      endpoint: 'https://cf-east.dwn.enbox.id',
      descriptor: eastDescriptor,
      preferredUnit: STORAGE_UNIT_50MB_1YR,
      strictUnit: true,
      fetchFn: fetchMock as unknown as typeof fetch,
    });
    expect(agentEast.unit).toBe(STORAGE_UNIT_50MB_1YR);

    const agentWest = await redeemStorageTokenForDid(agent, {
      did: 'did:dht:agent',
      endpoint: 'https://cf-west.dwn.enbox.id',
      descriptor: westDescriptor,
      preferredUnit: STORAGE_UNIT_50MB_1YR,
      strictUnit: true,
      fetchFn: fetchMock as unknown as typeof fetch,
    });
    expect(agentWest.unit).toBe(STORAGE_UNIT_50MB_1YR);

    // ownerDid spends 1gb tokens on East & West
    const [ownerEast, ownerWest] = await Promise.all([
      redeemStorageTokenForDid(agent, {
        did: 'did:dht:alice',
        endpoint: 'https://cf-east.dwn.enbox.id',
        descriptor: eastDescriptor,
        fetchFn: fetchMock as unknown as typeof fetch,
      }),
      redeemStorageTokenForDid(agent, {
        did: 'did:dht:alice',
        endpoint: 'https://cf-west.dwn.enbox.id',
        descriptor: westDescriptor,
        fetchFn: fetchMock as unknown as typeof fetch,
      }),
    ]);
    expect(ownerEast.unit).toBe(STORAGE_UNIT_1GB_1YR);
    expect(ownerWest.unit).toBe(STORAGE_UNIT_1GB_1YR);
    expect((await getVaultSummary(agent)).totalServiceTokenCount).toBe(0);

    // Strict role-unit isolation: when only a storage-50mb-1yr token is held,
    // ownerDid MUST NOT steal agentDid's 50 MiB sync token, while agentDid spends it cleanly.
    const syncOnly50mb = await signToken('dwn-cf-east', STORAGE_UNIT_50MB_1YR);
    await importDwnStorageTokens(agent, {
      tokens: [syncOnly50mb],
      mintUrl: 'https://mint.enbox.id',
      fetchFn: fetchMock as unknown as typeof fetch,
    });
    await expect(
      redeemStorageTokenForDid(agent, {
        did: 'did:dht:alice',
        endpoint: 'https://cf-east.dwn.enbox.id',
        descriptor: eastDescriptor,
        fetchFn: fetchMock as unknown as typeof fetch,
      }),
    ).rejects.toBeInstanceOf(InsufficientStorageTokensError);
    expect((await getVaultSummary(agent)).totalServiceTokenCount).toBe(1);

    const agentRetry = await redeemStorageTokenForDid(agent, {
      did: 'did:dht:agent',
      endpoint: 'https://cf-east.dwn.enbox.id',
      descriptor: eastDescriptor,
      fetchFn: fetchMock as unknown as typeof fetch,
    });
    expect(agentRetry.unit).toBe(STORAGE_UNIT_50MB_1YR);
    expect(agentRetry.grantedBytes).toBe(50 * 1024 * 1024);
    expect((await getVaultSummary(agent)).totalServiceTokenCount).toBe(0);

    // And agentDid MUST NOT steal a user profile's 1 GiB token when no 50 MiB token is held.
    const primaryOnly1gb = await signToken('dwn-cf-east', STORAGE_UNIT_1GB_1YR);
    await importDwnStorageTokens(agent, {
      tokens: [primaryOnly1gb],
      mintUrl: 'https://mint.enbox.id',
      fetchFn: fetchMock as unknown as typeof fetch,
    });
    await expect(
      redeemStorageTokenForDid(agent, {
        did: 'did:dht:agent',
        endpoint: 'https://cf-east.dwn.enbox.id',
        descriptor: eastDescriptor,
        fetchFn: fetchMock as unknown as typeof fetch,
      }),
    ).rejects.toBeInstanceOf(InsufficientStorageTokensError);
    expect((await getVaultSummary(agent)).totalServiceTokenCount).toBe(1);
  }, 30_000);

  it('rejects cross-origin registrationUrl without spending tokens and prunes expired service tokens locally', async () => {
    const agent = createMemorySecretAgent();
    await saveBlindTokenVault(agent, {
      version: 2,
      mintUrl: 'https://mint.enbox.id',
      serviceTokens: {
        'dwn-cf-east': [
          {
            kid: 'dwn-cf-east:storage-1gb-1yr:2026-Q4',
            msg: 'active-1',
            sig: 'sig-1',
            addedAt: '2026-11-23T00:00:00.000Z',
            redeemBefore: '2029-01-01T00:00:00.000Z',
          },
          {
            kid: 'dwn-cf-east:storage-50mb-1yr:2026-Q1',
            msg: 'expired-1',
            sig: 'sig-2',
            addedAt: '2026-01-01T00:00:00.000Z',
            redeemBefore: '2026-06-01T00:00:00.000Z',
          },
        ],
      },
    });

    const fetchSpy = vi.fn();
    await expect(
      redeemStorageTokenForDid(agent, {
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

    const beforePrune = await getVaultSummary(agent, Date.parse('2026-11-24T00:00:00.000Z'));
    expect(beforePrune.totalServiceTokenCount).toBe(1);
    expect(beforePrune.expiredServiceTokenCount).toBe(1);

    const pruned = await pruneExpiredServiceTokens(agent, Date.parse('2026-11-24T00:00:00.000Z'));
    expect(pruned.totalServiceTokenCount).toBe(1);
    expect(pruned.expiredServiceTokenCount).toBe(0);
  });

  it('uses a clean-slate v2 secret namespace so existing wallets with a leftover v1 blind-token secret initialize and import/redeem cleanly', async () => {
    expect(BLIND_TOKENS_SECRET_KEY).toBe('enbox:blind-tokens:v2');
    const agent = createMemorySecretAgent();
    const { config, suite, rsaKeys, eastDescriptor } = backend;

    // Seed a legacy v1 blind-token vault under the old secret key.
    agent._store.set(
      'enbox:blind-tokens:v1',
      new TextEncoder().encode(
        JSON.stringify({
          version: 1,
          mintUrl: 'https://mint.enbox.id',
          mintCredits: [
            {
              kid: 'mint:c16:2026-Q3',
              msg: 'legacy-msg',
              sig: 'legacy-sig',
              addedAt: '2026-07-01T00:00:00.000Z',
              redeemBefore: '2027-07-01T00:00:00.000Z',
            },
          ],
          serviceTokens: {},
        }),
      ),
    );

    // Existing wallet initializes an empty v2 vault cleanly without throwing.
    const initialSummary = await getVaultSummary(agent);
    expect(initialSummary.totalServiceTokenCount).toBe(0);
    expect(initialSummary.serviceTokensByAudience).toEqual({});

    // Importing typed v2 DWN storage tokens writes to v2 namespace and succeeds.
    const kid = formatKeyId('dwn-cf-east', STORAGE_UNIT_1GB_1YR, '2026-Q4');
    const kp = rsaKeys.get(kid)!;
    const msg = suite.prepare(crypto.getRandomValues(new Uint8Array(32)));
    const blindReq = await suite.blind(kp.publicKey, msg);
    const blindSig = await suite.blindSign(kp.privateKey, blindReq.blindedMsg);
    const sig = await suite.finalize(kp.publicKey, msg, blindSig, blindReq.inv);

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/.well-known/mint-config.json')) {
        return new Response(JSON.stringify(config), { status: 200 });
      }
      if (url.endsWith('/registration')) {
        return new Response(
          JSON.stringify({
            success: true,
            grantedBytes: 1024 ** 3,
            totalStorageBytes: 1024 ** 3,
            activeLeases: 1,
          }),
          { status: 200 },
        );
      }
      return new Response('missing', { status: 404 });
    });

    const imported = await importDwnStorageTokens(agent, {
      tokens: [{ kid, msg: toBase64Url(msg), sig: toBase64Url(sig) }],
      mintUrl: 'https://mint.enbox.id',
      fetchFn: fetchMock as unknown as typeof fetch,
    });
    expect(imported.addedCount).toBe(1);
    expect(agent._store.has('enbox:blind-tokens:v2')).toBe(true);

    const redeemed = await redeemStorageTokenForDid(agent, {
      did: 'did:dht:existing-wallet',
      endpoint: 'https://cf-east.dwn.enbox.id',
      descriptor: eastDescriptor,
      fetchFn: fetchMock as unknown as typeof fetch,
    });
    expect(redeemed.unit).toBe(STORAGE_UNIT_1GB_1YR);
    expect(redeemed.grantedBytes).toBe(1024 ** 3);
    expect((await getVaultSummary(agent)).totalServiceTokenCount).toBe(0);
  });

  it('finds a matching prepared blind batch via getPendingInviteRedemption within 5 minutes and rejects unrelated or expired batches', async () => {
    const agent = createMemorySecretAgent();
    const { config } = backend;
    const nowMs = Date.parse('2026-10-15T12:00:00.000Z');

    const interruptedFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/.well-known/mint-config.json')) {
        return new Response(JSON.stringify(config), { status: 200 });
      }
      if (url.endsWith('/v1/invites/info')) {
        return new Response(JSON.stringify({
          valid: true,
          template: 'dwn-storage-1gb-1yr',
          grants: [
            { aud: 'dwn-cf-east', unit: STORAGE_UNIT_1GB_1YR, count: 1 },
            { aud: 'dwn-cf-west', unit: STORAGE_UNIT_1GB_1YR, count: 1 },
          ],
          remainingUses: 1,
          expiresAt: null,
        }), { status: 200 });
      }
      if (url.endsWith('/v1/invites/redeem')) {
        throw new Error('response dropped after Mint commit');
      }
      return new Response('missing', { status: 404 });
    });

    await expect(claimAndStoreInvite(agent, {
      inviteCode: 'ENBOX-RECOVER-ME',
      mintUrl: 'https://mint.enbox.id',
      fetchFn: interruptedFetch as unknown as typeof fetch,
      nowMs,
    })).rejects.toThrow('response dropped after Mint commit');

    // Within 5-minute replay window: matches the exact invite code
    const found = await getPendingInviteRedemption(agent, '  ENBOX-RECOVER-ME  ', {
      mintUrl: 'https://mint.enbox.id',
      nowMs: nowMs + 60_000,
    });
    expect(found).not.toBeNull();
    expect(found?.states).toHaveLength(2);

    // Different invite code: returns null
    expect(await getPendingInviteRedemption(agent, 'ENBOX-DIFFERENT', {
      mintUrl: 'https://mint.enbox.id',
      nowMs: nowMs + 60_000,
    })).toBeNull();

    // Past 5-minute replay window: returns null
    expect(await getPendingInviteRedemption(agent, 'ENBOX-RECOVER-ME', {
      mintUrl: 'https://mint.enbox.id',
      nowMs: nowMs + PENDING_INVITE_REPLAY_WINDOW_MS + 1_000,
    })).toBeNull();
  });

  it('retains vault token on 409 TokenReservationPending for retry, and deletes ONLY on 409 TokenAlreadySpent', async () => {
    const agent = createMemorySecretAgent();
    await saveBlindTokenVault(agent, {
      version: 2,
      mintUrl: 'https://mint.enbox.id',
      serviceTokens: {
        'dwn-cf-east': [
          {
            kid: 'dwn-cf-east:storage-1gb-1yr:2026-Q4',
            msg: 'msg-res-1',
            sig: 'sig-res-1',
            addedAt: '2026-11-23T00:00:00.000Z',
          },
          {
            kid: 'dwn-cf-east:storage-1gb-1yr:2026-Q4',
            msg: 'msg-res-2',
            sig: 'sig-res-2',
            addedAt: '2026-11-23T00:00:00.000Z',
          },
        ],
      },
    });

    let mode: 'pending' | 'ok' | 'spent' = 'pending';
    const fetchMock = vi.fn(async () => {
      if (mode === 'pending') {
        return new Response(
          JSON.stringify({ code: 'TokenReservationPending', detail: 'Token already spent or temporarily reserved' }),
          { status: 409 },
        );
      }
      if (mode === 'spent') {
        return new Response(
          JSON.stringify({ code: 'TokenAlreadySpent', detail: 'Token already spent' }),
          { status: 409 },
        );
      }
      return new Response(JSON.stringify({ success: true, grantedBytes: 1024 ** 3 }), { status: 200 });
    });

    // 409 TokenReservationPending keeps BOTH tokens intact and clears in-flight lock.
    await expect(
      redeemStorageTokenForDid(agent, {
        did: 'did:dht:alice',
        endpoint: 'https://cf-east.dwn.enbox.id',
        descriptor: backend.eastDescriptor,
        fetchFn: fetchMock as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({ status: 409, code: 'TokenReservationPending' });
    expect(await countAudienceTokens(agent, backend.eastDescriptor.audience)).toBe(2);

    // Retry immediately succeeds once reservation clears.
    mode = 'ok';
    const retried = await redeemStorageTokenForDid(agent, {
      did: 'did:dht:alice',
      endpoint: 'https://cf-east.dwn.enbox.id',
      descriptor: backend.eastDescriptor,
      fetchFn: fetchMock as unknown as typeof fetch,
    });
    expect(retried.grantedBytes).toBe(1024 ** 3);
    expect(await countAudienceTokens(agent, backend.eastDescriptor.audience)).toBe(1);

    // 409 TokenAlreadySpent deletes the spent token cleanly.
    mode = 'spent';
    await expect(
      redeemStorageTokenForDid(agent, {
        did: 'did:dht:alice',
        endpoint: 'https://cf-east.dwn.enbox.id',
        descriptor: backend.eastDescriptor,
        fetchFn: fetchMock as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({ status: 409, code: 'TokenAlreadySpent' });
    expect(await countAudienceTokens(agent, backend.eastDescriptor.audience)).toBe(0);
  });

  it('clears pendingInviteRedemptions on definitive 4xx rejection and prunes expired >5m batches on claimAndStoreInvite load', async () => {
    const agent = createMemorySecretAgent();
    const { config } = backend;
    const grants = [{ aud: 'dwn-cf-east', unit: STORAGE_UNIT_1GB_1YR, count: 1 }];
    const t0 = Date.parse('2026-10-15T12:00:00.000Z');

    // 1. Definitive 403 InviteDisabled on first attempt clears pending state so UI never shows "Resume ready".
    const disabledFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/.well-known/mint-config.json')) return new Response(JSON.stringify(config), { status: 200 });
      if (url.endsWith('/v1/invites/info')) {
        return new Response(JSON.stringify({ valid: true, template: 'dwn-storage-1gb-1yr', grants, remainingUses: 1, expiresAt: null }), { status: 200 });
      }
      if (url.endsWith('/v1/invites/redeem')) {
        return new Response(JSON.stringify({ code: 'InviteDisabled', message: 'Disabled' }), { status: 403 });
      }
      return new Response('missing', { status: 404 });
    });

    await expect(
      claimAndStoreInvite(agent, {
        inviteCode: 'ENBOX-DISABLED',
        mintUrl: 'https://mint.enbox.id',
        fetchFn: disabledFetch as unknown as typeof fetch,
        nowMs: t0,
      }),
    ).rejects.toMatchObject({ status: 403, code: 'InviteDisabled' });
    expect(await getPendingInviteRedemption(agent, 'ENBOX-DISABLED', { mintUrl: 'https://mint.enbox.id', nowMs: t0 })).toBeNull();
    expect((await loadBlindTokenVault(agent)).pendingInviteRedemptions).toBeUndefined();

    // 2. Expired (>5 min) pending entry in vault is pruned by persistence.load() and never replayed.
    const dropFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/.well-known/mint-config.json')) return new Response(JSON.stringify(config), { status: 200 });
      if (url.endsWith('/v1/invites/info')) {
        return new Response(JSON.stringify({ valid: true, template: 'dwn-storage-1gb-1yr', grants, remainingUses: 1, expiresAt: null }), { status: 200 });
      }
      if (url.endsWith('/v1/invites/redeem')) throw new Error('dropped');
      return new Response('missing', { status: 404 });
    });

    await expect(
      claimAndStoreInvite(agent, {
        inviteCode: 'ENBOX-STALE-VAULT',
        mintUrl: 'https://mint.enbox.id',
        fetchFn: dropFetch as unknown as typeof fetch,
        nowMs: t0,
      }),
    ).rejects.toThrow(/dropped/);
    expect(Object.keys((await loadBlindTokenVault(agent)).pendingInviteRedemptions ?? {})).toHaveLength(1);

    // After 5 min, /v1/invites/info returns valid:false -> persistence.load() prunes the stale batch instead of replaying it!
    const exhaustedInfoFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/v1/invites/info')) {
        return new Response(JSON.stringify({ valid: false, template: null, grants: [], remainingUses: 0, expiresAt: null }), { status: 200 });
      }
      throw new Error(`Unexpected call: ${url}`);
    });
    await expect(
      claimAndStoreInvite(agent, {
        inviteCode: 'ENBOX-STALE-VAULT',
        mintUrl: 'https://mint.enbox.id',
        fetchFn: exhaustedInfoFetch as unknown as typeof fetch,
        nowMs: t0 + PENDING_INVITE_REPLAY_WINDOW_MS + 1_000,
      }),
    ).rejects.toThrow(/invalid, exhausted, or expired/i);
    expect((await loadBlindTokenVault(agent)).pendingInviteRedemptions).toBeUndefined();
  });

  it('rejects untrusted mintUrl, forged RSABSSA signatures, and failed JWKS fetches without modifying vault.mintUrl or serviceTokens', async () => {
    const agent = createMemorySecretAgent();
    const { config, suite, rsaKeys } = backend;
    const kid = formatKeyId('dwn-cf-east', STORAGE_UNIT_1GB_1YR, '2026-Q4');
    const kp = rsaKeys.get(kid)!;

    const makeValidToken = async () => {
      const msg = suite.prepare(crypto.getRandomValues(new Uint8Array(32)));
      const { blindedMsg, inv } = await suite.blind(kp.publicKey, msg);
      const blindSig = await suite.blindSign(kp.privateKey, blindedMsg);
      const sig = await suite.finalize(kp.publicKey, msg, blindSig, inv);
      return { kid, msg: toBase64Url(msg), sig: toBase64Url(sig) };
    };

    const validToken = await makeValidToken();

    // 1. Untrusted mintUrl rejected BEFORE fetch or vault write; vault.mintUrl stays DEFAULT_MINT_URL.
    const spyFetch = vi.fn(async () => new Response(JSON.stringify(config), { status: 200 }));
    await expect(
      importDwnStorageTokens(agent, {
        tokens: [validToken],
        mintUrl: 'https://attacker-mint.example',
        fetchFn: spyFetch as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/Untrusted storage mint URL/i);
    expect(spyFetch).not.toHaveBeenCalled();
    expect(agent._store.has(BLIND_TOKENS_SECRET_KEY)).toBe(false);
    expect((await loadBlindTokenVault(agent)).mintUrl).toBe('https://mint.enbox.id');

    // 2. Failed Mint JWKS fetch (HTTP 503 and network outage) fails closed with MintVerificationError,
    // while local vault write failure stays distinguishable as a retryable vault error.
    const failFetch = vi.fn(async () => new Response('upstream error', { status: 503 }));
    const outageErr = await importDwnStorageTokens(agent, {
      tokens: [validToken],
      mintUrl: 'https://mint.enbox.id',
      fetchFn: failFetch as unknown as typeof fetch,
    }).catch((e) => e);
    expect(outageErr).toBeInstanceOf(MintVerificationError);
    expect(String(outageErr?.message)).toMatch(/503/);
    expect(isMintVerificationOrOutageError(outageErr)).toBe(true);
    expect(agent._store.has(BLIND_TOKENS_SECRET_KEY)).toBe(false);

    const netErr = await importDwnStorageTokens(agent, {
      tokens: [validToken],
      mintUrl: 'https://mint.enbox.id',
      fetchFn: vi.fn(async () => { throw new TypeError('Failed to fetch'); }) as unknown as typeof fetch,
    }).catch((e) => e);
    expect(netErr).toBeInstanceOf(MintVerificationError);
    expect(isMintVerificationOrOutageError(netErr)).toBe(true);

    const failingVaultAgent = createMemorySecretAgent();
    failingVaultAgent.secrets.put.mockRejectedValueOnce(new Error('IndexedDB busy'));
    const vaultErr = await importDwnStorageTokens(failingVaultAgent, {
      tokens: [validToken],
      mintUrl: 'https://mint.enbox.id',
      fetchFn: vi.fn(async () => new Response(JSON.stringify(config), { status: 200 })) as unknown as typeof fetch,
      nowMs: Date.parse('2026-11-01T00:00:00.000Z'),
    }).catch((e) => e);
    expect(vaultErr).not.toBeInstanceOf(MintVerificationError);
    expect(isMintVerificationOrOutageError(vaultErr)).toBe(false);

    // 3. Forged / invalid RSABSSA signature rejected (even when paired with a valid token in the same batch).
    const badSig = fromBase64Url(validToken.sig);
    badSig[0] = (badSig[0]! ^ 0xff) & 0xff;
    const forgedToken = { ...validToken, sig: toBase64Url(badSig) };
    const okConfigFetch = vi.fn(async () => new Response(JSON.stringify(config), { status: 200 }));
    await expect(
      importDwnStorageTokens(agent, {
        tokens: [validToken, forgedToken],
        mintUrl: 'https://mint.enbox.id',
        fetchFn: okConfigFetch as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/InvalidSignature/);
    expect(agent._store.has(BLIND_TOKENS_SECRET_KEY)).toBe(false);

    // 4. Expired redeemBefore rejected before writing to vault.
    await expect(
      importDwnStorageTokens(agent, {
        tokens: [validToken],
        mintUrl: 'https://mint.enbox.id',
        fetchFn: okConfigFetch as unknown as typeof fetch,
        nowMs: Date.parse('2029-01-01T00:00:00.000Z'),
      }),
    ).rejects.toThrow(/TokenExpired/);
    expect(agent._store.has(BLIND_TOKENS_SECRET_KEY)).toBe(false);

    // 5. Missing kid in cached JWKS triggers a single no-store refresh and succeeds once key is present.
    const seenCaches: Array<RequestCache | undefined> = [];
    const staleThenFreshFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      seenCaches.push(init?.cache);
      if (init?.cache === 'no-store') {
        return new Response(JSON.stringify(config), { status: 200 });
      }
      return new Response(
        JSON.stringify({ ...config, keys: config.keys.filter((k) => k.kid !== kid) }),
        { status: 200 },
      );
    });
    const refreshed = await importDwnStorageTokens(agent, {
      tokens: [validToken],
      mintUrl: 'https://mint.enbox.id',
      fetchFn: staleThenFreshFetch as unknown as typeof fetch,
      nowMs: Date.parse('2026-11-01T00:00:00.000Z'),
    });
    expect(seenCaches).toEqual([undefined, 'no-store']);
    expect(refreshed.addedCount).toBe(1);
    expect((await loadBlindTokenVault(agent)).mintUrl).toBe('https://mint.enbox.id');

    // 6. Explicit caller-supplied trustedMintUrls allows a verified custom mint issuer and still rejects others.
    const customAgent = createMemorySecretAgent();
    const customConfig: MintConfigDocument = { ...config, issuer: 'https://custom-mint.example' };
    const customFetch = vi.fn(async () => new Response(JSON.stringify(customConfig), { status: 200 }));
    const customImported = await importDwnStorageTokens(customAgent, {
      tokens: [validToken],
      mintUrl: 'https://custom-mint.example',
      trustedMintUrls: ['https://custom-mint.example'],
      fetchFn: customFetch as unknown as typeof fetch,
      nowMs: Date.parse('2026-11-01T00:00:00.000Z'),
    });
    expect(customImported.addedCount).toBe(1);
    expect((await loadBlindTokenVault(customAgent)).mintUrl).toBe('https://custom-mint.example');

    // 7. Mint config issuer mismatch is rejected before writing anything to vault.
    const mismatchAgent = createMemorySecretAgent();
    const mismatchFetch = vi.fn(async () =>
      new Response(JSON.stringify({ ...config, issuer: 'https://other-mint.example' }), { status: 200 }),
    );
    await expect(
      importDwnStorageTokens(mismatchAgent, {
        tokens: [validToken],
        mintUrl: 'https://mint.enbox.id',
        fetchFn: mismatchFetch as unknown as typeof fetch,
        nowMs: Date.parse('2026-11-01T00:00:00.000Z'),
      }),
    ).rejects.toThrow(/Mint config issuer/i);
    expect(mismatchAgent._store.has(BLIND_TOKENS_SECRET_KEY)).toBe(false);

    // 8. Non-canonical base64url msg is rejected before saving to vault.
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const lastIdx = alphabet.indexOf(validToken.msg[validToken.msg.length - 1]!);
    const nonCanonicalToken = {
      ...validToken,
      msg: `${validToken.msg.slice(0, -1)}${alphabet[lastIdx ^ 1]!}`,
    };
    const nonCanonAgent = createMemorySecretAgent();
    await expect(
      importDwnStorageTokens(nonCanonAgent, {
        tokens: [nonCanonicalToken],
        mintUrl: 'https://mint.enbox.id',
        fetchFn: okConfigFetch as unknown as typeof fetch,
        nowMs: Date.parse('2026-11-01T00:00:00.000Z'),
      }),
    ).rejects.toThrow(/MalformedToken.*Non-canonical base64url/i);
    expect(nonCanonAgent._store.has(BLIND_TOKENS_SECRET_KEY)).toBe(false);

    // 9. Oversized import (>32 tokens) is rejected before fetching or verifying, and exact duplicates are deduped BEFORE RSA-PSS verification.
    const oversizedAgent = createMemorySecretAgent();
    const neverFetch = vi.fn();
    await expect(
      importDwnStorageTokens(oversizedAgent, {
        tokens: Array.from({ length: 33 }, () => validToken),
        mintUrl: 'https://mint.enbox.id',
        fetchFn: neverFetch as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/more than 32/i);
    expect(neverFetch).not.toHaveBeenCalled();

    const dedupAgent = createMemorySecretAgent();
    const verifySpy = vi.spyOn(crypto.subtle, 'verify');
    try {
      const deduped = await importDwnStorageTokens(dedupAgent, {
        tokens: [validToken, validToken, validToken, validToken],
        mintUrl: 'https://mint.enbox.id',
        fetchFn: okConfigFetch as unknown as typeof fetch,
        nowMs: Date.parse('2026-11-01T00:00:00.000Z'),
      });
      expect(deduped.addedCount).toBe(1);
      expect(verifySpy).toHaveBeenCalledTimes(1);
    } finally {
      verifySpy.mockRestore();
    }
  }, 30_000);

  it('caps permanent-rejection fall-through at MAX_TOKENS_PER_ATTEMPT = 2, rejects hostile hosts, and preserves tokens on transient/lag errors', async () => {
    expect(MAX_TOKENS_PER_ATTEMPT).toBe(2);
    const agent = createMemorySecretAgent();
    await saveBlindTokenVault(agent, {
      version: 2,
      mintUrl: 'https://mint.enbox.id',
      serviceTokens: {
        'dwn-cf-east': [
          {
            kid: 'dwn-cf-east:storage-1gb-1yr:2026-Q4',
            msg: 'bad-sig-msg',
            sig: 'bad-sig',
            addedAt: '2026-11-23T00:00:00.000Z',
          },
          {
            kid: 'dwn-cf-east:storage-1gb-1yr:2026-Q4',
            msg: 'good-token-msg',
            sig: 'good-sig',
            addedAt: '2026-11-23T00:00:00.000Z',
          },
        ],
      },
    });

    // Hostile custom server claiming dwn-cf-east is rejected BEFORE sending any token.
    const hostileFetch = vi.fn();
    await expect(
      redeemStorageTokenForDid(agent, {
        did: 'did:dht:alice',
        endpoint: 'https://custom-node.example',
        descriptor: {
          ...backend.eastDescriptor,
          registrationUrl: 'https://custom-node.example/registration',
          quotaUrl: 'https://custom-node.example/registration/quota',
        },
        fetchFn: hostileFetch as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/not authorized for blind-token audience dwn-cf-east/i);
    expect(hostileFetch).not.toHaveBeenCalled();
    expect(await countAudienceTokens(agent, backend.eastDescriptor.audience)).toBe(2);

    // Bounded non-spent permanent rejection (InvalidSignature -> good token) succeeds within MAX_TOKENS_PER_ATTEMPT.
    const attemptedMsgs: string[] = [];
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { blindTokens: Array<{ msg: string }> };
      const msg = body.blindTokens[0]!.msg;
      attemptedMsgs.push(msg);
      if (msg === 'bad-sig-msg') {
        return new Response(JSON.stringify({ code: 'InvalidSignature', message: 'Signature invalid' }), { status: 400 });
      }
      return new Response(JSON.stringify({ success: true, grantedBytes: 1024 ** 3 }), { status: 200 });
    });

    const result = await redeemStorageTokenForDid(agent, {
      did: 'did:dht:alice',
      endpoint: 'https://cf-east.dwn.enbox.id',
      descriptor: backend.eastDescriptor,
      fetchFn: fetchMock as unknown as typeof fetch,
    });

    expect(result.grantedBytes).toBe(1024 ** 3);
    expect(attemptedMsgs).toEqual(['bad-sig-msg', 'good-token-msg']);
    expect(await countAudienceTokens(agent, backend.eastDescriptor.audience)).toBe(0);

    // 5 permanent rejections from a non-hostile server MUST stop after MAX_TOKENS_PER_ATTEMPT = 2,
    // preserving the remaining 3 tokens untouched in the vault.
    await saveBlindTokenVault(agent, {
      version: 2,
      mintUrl: 'https://mint.enbox.id',
      serviceTokens: {
        'dwn-cf-east': Array.from({ length: 5 }, (_, idx) => ({
          kid: 'dwn-cf-east:storage-1gb-1yr:2026-Q4',
          msg: `tok-${idx + 1}`,
          sig: `sig-${idx + 1}`,
          addedAt: '2026-11-23T00:00:00.000Z',
        })),
      },
    });
    const cappedMsgs: string[] = [];
    const fiveBadFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { blindTokens: Array<{ msg: string }> };
      cappedMsgs.push(body.blindTokens[0]!.msg);
      return new Response(JSON.stringify({ code: 'InvalidSignature', message: 'Bad sig' }), { status: 400 });
    });
    await expect(
      redeemStorageTokenForDid(agent, {
        did: 'did:dht:alice',
        endpoint: 'https://cf-east.dwn.enbox.id',
        descriptor: backend.eastDescriptor,
        fetchFn: fiveBadFetch as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({ status: 400, code: 'InvalidSignature' });
    expect(cappedMsgs).toEqual(['tok-1', 'tok-2']);
    expect(await countAudienceTokens(agent, backend.eastDescriptor.audience)).toBe(3);
    const remainingAfterCap = (await loadBlindTokenVault(agent)).serviceTokens['dwn-cf-east']?.map((t) => t.msg);
    expect(remainingAfterCap).toEqual(['tok-3', 'tok-4', 'tok-5']);

    // Transient 503 and 409 TokenReservationPending preserve tokens and do NOT fall through.
    await saveBlindTokenVault(agent, {
      version: 2,
      mintUrl: 'https://mint.enbox.id',
      serviceTokens: {
        'dwn-cf-east': [
          {
            kid: 'dwn-cf-east:storage-1gb-1yr:2026-Q4',
            msg: 'token-1',
            sig: 'sig-1',
            addedAt: '2026-11-23T00:00:00.000Z',
          },
          {
            kid: 'dwn-cf-east:storage-1gb-1yr:2026-Q4',
            msg: 'token-2',
            sig: 'sig-2',
            addedAt: '2026-11-23T00:00:00.000Z',
          },
        ],
      },
    });
    const fetch503 = vi.fn(async () => new Response('unavailable', { status: 503 }));
    await expect(
      redeemStorageTokenForDid(agent, {
        did: 'did:dht:alice',
        endpoint: 'https://cf-east.dwn.enbox.id',
        descriptor: backend.eastDescriptor,
        fetchFn: fetch503 as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({ status: 503 });
    expect(fetch503).toHaveBeenCalledTimes(1);
    expect(await countAudienceTokens(agent, backend.eastDescriptor.audience)).toBe(2);

    const fetchPending = vi.fn(async () =>
      new Response(JSON.stringify({ code: 'TokenReservationPending', message: 'reserved' }), { status: 409 }),
    );
    await expect(
      redeemStorageTokenForDid(agent, {
        did: 'did:dht:alice',
        endpoint: 'https://cf-east.dwn.enbox.id',
        descriptor: backend.eastDescriptor,
        fetchFn: fetchPending as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({ status: 409, code: 'TokenReservationPending' });
    expect(fetchPending).toHaveBeenCalledTimes(1);
    expect(await countAudienceTokens(agent, backend.eastDescriptor.audience)).toBe(2);

    // Server-side JWKS/config lag (UnknownKeyId, InvalidAudience, InvalidUnit) MUST preserve tokens and NOT delete or fall through.
    for (const code of ['UnknownKeyId', 'InvalidAudience', 'InvalidUnit'] as const) {
      const lagFetch = vi.fn(async () =>
        new Response(JSON.stringify({ code, message: `Transient ${code}` }), { status: 400 }),
      );
      await expect(
        redeemStorageTokenForDid(agent, {
          did: 'did:dht:alice',
          endpoint: 'https://cf-east.dwn.enbox.id',
          descriptor: backend.eastDescriptor,
          fetchFn: lagFetch as unknown as typeof fetch,
        }),
      ).rejects.toMatchObject({ status: 400, code });
      expect(lagFetch).toHaveBeenCalledTimes(1);
      expect(await countAudienceTokens(agent, backend.eastDescriptor.audience)).toBe(2);
    }

    // All-held-tokens-bad exhaustion (within cap) drops both permanently rejected tokens and rethrows the last permanent error cleanly.
    let badCalls = 0;
    const allBadFetch = vi.fn(async () => {
      badCalls += 1;
      return badCalls === 1
        ? new Response(JSON.stringify({ code: 'InvalidSignature', message: 'Bad sig' }), { status: 400 })
        : new Response(JSON.stringify({ code: 'TokenExpired', message: 'Expired' }), { status: 403 });
    });
    await expect(
      redeemStorageTokenForDid(agent, {
        did: 'did:dht:alice',
        endpoint: 'https://cf-east.dwn.enbox.id',
        descriptor: backend.eastDescriptor,
        fetchFn: allBadFetch as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({ status: 403, code: 'TokenExpired' });
    expect(allBadFetch).toHaveBeenCalledTimes(2);
    expect(await countAudienceTokens(agent, backend.eastDescriptor.audience)).toBe(0);
  });

  it('stops immediately on 409 TokenAlreadySpent during 2-token top-up retry after dropped response so token B is never auto-spent', async () => {
    const agent = createMemorySecretAgent();
    const t0 = Date.parse('2026-11-24T12:00:00.000Z');
    await saveBlindTokenVault(agent, {
      version: 2,
      mintUrl: 'https://mint.enbox.id',
      serviceTokens: {
        'dwn-cf-east': [
          {
            kid: 'dwn-cf-east:storage-1gb-1yr:2026-Q4',
            msg: 'token-A',
            sig: 'sig-A',
            addedAt: '2026-11-23T00:00:00.000Z',
          },
          {
            kid: 'dwn-cf-east:storage-1gb-1yr:2026-Q4',
            msg: 'token-B',
            sig: 'sig-B',
            addedAt: '2026-11-23T00:00:00.000Z',
          },
        ],
      },
    });

    const spentOnServer = new Set<string>();
    const requestSequence: string[] = [];
    let appliedLeases = 0;

    const serverFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { blindTokens: Array<{ msg: string }> };
      const msg = body.blindTokens[0]!.msg;
      requestSequence.push(msg);

      if (spentOnServer.has(msg)) {
        // Past the 5-minute replay receipt window -> definitive 409 TokenAlreadySpent.
        return new Response(
          JSON.stringify({ code: 'TokenAlreadySpent', detail: 'Token already spent' }),
          { status: 409 },
        );
      }

      // First request applies token A on the server, then drops the network response!
      spentOnServer.add(msg);
      appliedLeases += 1;
      if (msg === 'token-A') {
        throw new Error('network response dropped');
      }

      return new Response(
        JSON.stringify({ success: true, grantedBytes: 1024 ** 3, activeLeases: appliedLeases }),
        { status: 200 },
      );
    });

    // Attempt 1 (t0): sends A -> server applies A and drops the response -> both tokens retained.
    await expect(
      redeemStorageTokenForDid(agent, {
        did: 'did:dht:alice',
        endpoint: 'https://cf-east.dwn.enbox.id',
        descriptor: backend.eastDescriptor,
        fetchFn: serverFetch as unknown as typeof fetch,
        nowMs: t0,
      }),
    ).rejects.toThrow(/network response dropped/);
    expect(appliedLeases).toBe(1);
    expect(await countAudienceTokens(agent, backend.eastDescriptor.audience)).toBe(2);

    // Attempt 2 (t0 + 6 minutes, past 5m receipt window): sends A -> 409 TokenAlreadySpent ->
    // removes ONLY A, STOPS without sending B, throws TokenAlreadySpentTopUpError, keeps B in vault!
    const retryErr = await redeemStorageTokenForDid(agent, {
      did: 'did:dht:alice',
      endpoint: 'https://cf-east.dwn.enbox.id',
      descriptor: backend.eastDescriptor,
      fetchFn: serverFetch as unknown as typeof fetch,
      nowMs: t0 + 6 * 60 * 1000,
    }).catch((e) => e);

    expect(retryErr).toBeInstanceOf(TokenAlreadySpentTopUpError);
    expect(retryErr).toMatchObject({
      status: 409,
      code: 'TokenAlreadySpent',
      message: TOKEN_ALREADY_SPENT_TOP_UP_MESSAGE,
    });
    expect(requestSequence).toEqual(['token-A', 'token-A']);
    expect(appliedLeases).toBe(1);
    const remaining = (await loadBlindTokenVault(agent)).serviceTokens['dwn-cf-east']?.map((t) => t.msg);
    expect(remaining).toEqual(['token-B']);

    // Explicit subsequent user top-up action CAN still spend Token B cleanly.
    const explicitSecond = await redeemStorageTokenForDid(agent, {
      did: 'did:dht:alice',
      endpoint: 'https://cf-east.dwn.enbox.id',
      descriptor: backend.eastDescriptor,
      fetchFn: serverFetch as unknown as typeof fetch,
      nowMs: t0 + 7 * 60 * 1000,
    });
    expect(explicitSecond.grantedBytes).toBe(1024 ** 3);
    expect(requestSequence).toEqual(['token-A', 'token-A', 'token-B']);
    expect(appliedLeases).toBe(2);
    expect(await countAudienceTokens(agent, backend.eastDescriptor.audience)).toBe(0);
  });

  it('classifies only MintVerificationError and BlindTokenHttpError as Mint outages, not local DOMException AbortErrors', async () => {
    expect(isMintVerificationOrOutageError(new DOMException('Transaction aborted', 'AbortError'))).toBe(false);
    expect(isMintVerificationOrOutageError(new DOMException('Request timed out', 'TimeoutError'))).toBe(false);
    expect(isMintVerificationOrOutageError(new Error('Failed to fetch'))).toBe(false);
    expect(
      isMintVerificationOrOutageError(
        new MintVerificationError('Failed to fetch mint config (503)', { code: 'MintConfigFetchFailed', status: 503 }),
      ),
    ).toBe(true);
    expect(
      isMintVerificationOrOutageError(
        new BlindTokenHttpError('Mint unavailable', { status: 503, code: 'UpstreamError', detail: 'Service Unavailable' }),
      ),
    ).toBe(true);

    // End-to-end verification through importDwnStorageTokens:
    // - fetchMintConfig AbortError is wrapped in MintVerificationError -> true
    // - local IndexedDB vault put AbortError stays unwrapped -> false
    const { config, suite, rsaKeys } = backend;
    const kid = formatKeyId('dwn-cf-east', STORAGE_UNIT_1GB_1YR, '2026-Q4');
    const kp = rsaKeys.get(kid)!;
    const msg = suite.prepare(crypto.getRandomValues(new Uint8Array(32)));
    const { blindedMsg, inv } = await suite.blind(kp.publicKey, msg);
    const blindSig = await suite.blindSign(kp.privateKey, blindedMsg);
    const sig = await suite.finalize(kp.publicKey, msg, blindSig, inv);
    const validToken = { kid, msg: toBase64Url(msg), sig: toBase64Url(sig) };

    const mintAbortAgent = createMemorySecretAgent();
    const mintAbortErr = await importDwnStorageTokens(mintAbortAgent, {
      tokens: [validToken],
      mintUrl: 'https://mint.enbox.id',
      fetchFn: vi.fn(async () => {
        throw new DOMException('The operation was aborted.', 'AbortError');
      }) as unknown as typeof fetch,
    }).catch((e) => e);
    expect(mintAbortErr).toBeInstanceOf(MintVerificationError);
    expect(isMintVerificationOrOutageError(mintAbortErr)).toBe(true);

    const idbAbortAgent = createMemorySecretAgent();
    idbAbortAgent.secrets.put.mockRejectedValueOnce(new DOMException('Transaction aborted', 'AbortError'));
    const idbAbortErr = await importDwnStorageTokens(idbAbortAgent, {
      tokens: [validToken],
      mintUrl: 'https://mint.enbox.id',
      fetchFn: vi.fn(async () => new Response(JSON.stringify(config), { status: 200 })) as unknown as typeof fetch,
      nowMs: Date.parse('2026-11-01T00:00:00.000Z'),
    }).catch((e) => e);
    expect(idbAbortErr).toBeInstanceOf(DOMException);
    expect(isMintVerificationOrOutageError(idbAbortErr)).toBe(false);
  });
});
