import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Effect, Layer } from 'effect';
import { DwnRegistrar } from '@enbox/dwn-clients';

import {
  checkBlindTokenTenantStatus,
  DEFAULT_POW_REGISTRATION_TIMEOUT_MS,
  ensureRegistrationEffect,
  isRegistrationCancelledError,
  parseValidatedQuotaResponse,
  POW_REGISTRATION_STATUS,
  type RegistrationExecutionOptions,
} from '../registration';
import {
  DEFAULT_NETWORK_POLICY_OPTIONS,
  makeNetworkPolicy,
  NetworkPolicy,
} from '../effect/network-policy';
import { getVaultSummary } from '../blind-token-vault';

async function countAudienceTokens(
  agent: Parameters<typeof getVaultSummary>[0],
  audience: string,
): Promise<number> {
  return (await getVaultSummary(agent)).serviceTokensByAudience[audience]?.count ?? 0;
}
import { runEnboxPromise } from '../effect/runtime';
import {
  RegistrationTokenStore,
  currentAgentLayer,
} from '../effect/services';
import type { RegistrationTokenData } from '../types';

vi.mock('@enbox/dwn-clients', async (importOriginal) => ({
  ...await importOriginal<typeof import('@enbox/dwn-clients')>(),
  DwnRegistrar: {
    registerTenant: vi.fn(),
    registerTenantWithToken: vi.fn(),
    exchangeAuthCode: vi.fn(),
    refreshRegistrationToken: vi.fn(),
  },
}));

function createAgent() {
  const mockSigner = {
    algorithm: 'EdDSA',
    keyId: '#sig-0',
    sign: vi.fn(async () => new Uint8Array([1, 2, 3, 4])),
  };
  return {
    agentDid: { uri: 'did:dht:agent', getSigner: vi.fn(async () => mockSigner) },
    identity: {
      get: vi.fn(async () => ({ did: { getSigner: vi.fn(async () => mockSigner) } })),
      list: vi.fn(async () => [
        {
          did: { uri: 'did:dht:delegate' },
          metadata: { connectedDid: 'did:dht:owner' },
        },
        {
          did: { uri: 'did:dht:bob' },
          metadata: {},
        },
      ]),
    },
    rpc: {
      getServerInfo: vi.fn(async () => ({
        registrationRequirements: ['proof-of-work-sha256-v0'],
      })),
    },
  };
}

function createTokenStore(initial: Record<string, RegistrationTokenData> = {}) {
  let stored = { ...initial };
  const set = vi.fn((next: Record<string, RegistrationTokenData>) =>
    Effect.sync(() => {
      stored = { ...next };
    })
  );

  return {
    get stored() {
      return stored;
    },
    set,
    layer: Layer.succeed(RegistrationTokenStore, {
      get: Effect.sync(() => ({ ...stored })),
      set,
    }),
  };
}

async function runWithAgentAndStore(
  agent: ReturnType<typeof createAgent>,
  tokenStore: ReturnType<typeof createTokenStore>,
  endpoints: string[],
  dids: string[] = ['did:dht:agent'],
  options?: RegistrationExecutionOptions,
) {
  return runEnboxPromise(
    ensureRegistrationEffect(endpoints, dids, options).pipe(
      Effect.provide(Layer.merge(currentAgentLayer(agent), tokenStore.layer)),
    ),
  );
}

describe('ensureRegistrationEffect', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(DwnRegistrar.registerTenant).mockResolvedValue(undefined as never);
    vi.mocked(DwnRegistrar.registerTenantWithToken).mockResolvedValue(undefined as never);
  });

  it('registers only the supplied DIDs with proof-of-work registration', async () => {
    const agent = createAgent();
    const tokenStore = createTokenStore();

    await runWithAgentAndStore(
      agent,
      tokenStore,
      ['https://dwn.example'],
      ['did:dht:agent', 'did:dht:owner', 'did:dht:bob'],
    );

    expect(agent.identity.list).not.toHaveBeenCalled();
    expect(agent.rpc.getServerInfo).toHaveBeenCalledWith('https://dwn.example');
    const powOpts = {
      serverInfo: { registrationRequirements: ['proof-of-work-sha256-v0'] },
      requireTermsOfService: false,
      signal: expect.any(AbortSignal),
    };
    expect(DwnRegistrar.registerTenant).toHaveBeenCalledWith('https://dwn.example', 'did:dht:agent', powOpts);
    expect(DwnRegistrar.registerTenant).toHaveBeenCalledWith('https://dwn.example', 'did:dht:owner', powOpts);
    expect(DwnRegistrar.registerTenant).toHaveBeenCalledWith('https://dwn.example', 'did:dht:bob', powOpts);
    expect(tokenStore.set).toHaveBeenCalledWith({});
  });

  it('registers only explicit owner DIDs at request-supplied endpoints', async () => {
    const agent = createAgent();
    const tokenStore = createTokenStore();

    await runEnboxPromise(
      ensureRegistrationEffect(['https://requester-dwn.example'], ['did:dht:imported']).pipe(
        Effect.provide(Layer.merge(currentAgentLayer(agent), tokenStore.layer)),
      ),
    );

    expect(agent.identity.list).not.toHaveBeenCalled();
    expect(DwnRegistrar.registerTenant).toHaveBeenCalledTimes(1);
    expect(DwnRegistrar.registerTenant).toHaveBeenCalledWith(
      'https://requester-dwn.example',
      'did:dht:imported',
      expect.objectContaining({ requireTermsOfService: false }),
    );
  });

  it('joins concurrent registration for the same agent, DID, and endpoint', async () => {
    const agent = createAgent();
    const tokenStore = createTokenStore();
    let releaseRegistration!: () => void;
    const registrationGate = new Promise<void>((resolve) => {
      releaseRegistration = resolve;
    });
    vi.mocked(DwnRegistrar.registerTenant).mockImplementation(() => registrationGate);

    const first = runWithAgentAndStore(agent, tokenStore, ['https://dwn.example']);
    const second = runWithAgentAndStore(agent, tokenStore, ['https://dwn.example']);

    await vi.waitFor(() => {
      expect(DwnRegistrar.registerTenant).toHaveBeenCalledTimes(1);
    });
    releaseRegistration();

    await expect(Promise.all([first, second])).resolves.toEqual([
      { failed: 0, succeeded: 1 },
      { failed: 0, succeeded: 1 },
    ]);
  });

  it('treats an endpoint with no registration requirements as ready', async () => {
    const agent = createAgent();
    agent.rpc.getServerInfo.mockResolvedValue({ registrationRequirements: [] });
    const tokenStore = createTokenStore();

    await expect(runWithAgentAndStore(
      agent,
      tokenStore,
      ['https://open-dwn.example'],
    )).resolves.toEqual({ failed: 0, succeeded: 1 });

    expect(DwnRegistrar.registerTenant).not.toHaveBeenCalled();
    expect(DwnRegistrar.registerTenantWithToken).not.toHaveBeenCalled();
  });

  it('retries transient server info failures before registering an endpoint', async () => {
    const agent = createAgent();
    agent.rpc.getServerInfo
      .mockRejectedValueOnce(new Error('temporary network failure'))
      .mockResolvedValueOnce({ registrationRequirements: ['proof-of-work-sha256-v0'] });
    const tokenStore = createTokenStore();

    await runWithAgentAndStore(agent, tokenStore, ['https://dwn.example']);

    expect(agent.rpc.getServerInfo).toHaveBeenCalledTimes(2);
    expect(DwnRegistrar.registerTenant).toHaveBeenCalledWith(
      'https://dwn.example',
      'did:dht:agent',
      expect.objectContaining({ requireTermsOfService: false }),
    );
  });

  it('fails closed when server info remains unavailable for an endpoint', async () => {
    const agent = createAgent();
    agent.rpc.getServerInfo.mockRejectedValue(new Error('network unavailable'));
    const tokenStore = createTokenStore();

    await expect(runWithAgentAndStore(
      agent,
      tokenStore,
      ['https://offline.example'],
      ['did:dht:alice', 'did:dht:bob'],
    )).rejects.toThrow(
      'did:dht:alice with https://offline.example, did:dht:bob with https://offline.example',
    );

    expect(DwnRegistrar.registerTenant).not.toHaveBeenCalled();
  });

  it('fails when no configured endpoint accepts the DID registration', async () => {
    const agent = createAgent();
    const tokenStore = createTokenStore();
    vi.mocked(DwnRegistrar.registerTenant).mockRejectedValue(new Error('registration rejected'));

    await expect(runWithAgentAndStore(
      agent,
      tokenStore,
      ['https://dwn.example'],
    )).rejects.toThrow(
      'Unable to register every requested tenant; failed: did:dht:agent with https://dwn.example.',
    );
  });

  it('fails when any configured endpoint rejects the DID', async () => {
    const agent = createAgent();
    const tokenStore = createTokenStore();
    vi.mocked(DwnRegistrar.registerTenant)
      .mockRejectedValueOnce(new Error('first endpoint rejected'))
      .mockResolvedValueOnce(undefined as never);

    await expect(runWithAgentAndStore(
      agent,
      tokenStore,
      ['https://dwn-a.example', 'https://dwn-b.example'],
    )).rejects.toThrow(
      'Unable to register every requested tenant; failed: did:dht:agent with https://dwn-a.example.',
    );
    expect(DwnRegistrar.registerTenant).toHaveBeenCalledWith(
      'https://dwn-b.example',
      'did:dht:agent',
      expect.objectContaining({ requireTermsOfService: false }),
    );
  });

  it('fails a bulk request when any supplied DID has no successful endpoint', async () => {
    const agent = createAgent();
    const tokenStore = createTokenStore();
    vi.mocked(DwnRegistrar.registerTenant).mockImplementation(async (_endpoint, did) => {
      if (did === 'did:dht:bob') {
        throw new Error('bob rejected');
      }
    });

    await expect(runWithAgentAndStore(
      agent,
      tokenStore,
      ['https://dwn.example'],
      ['did:dht:alice', 'did:dht:bob'],
    )).rejects.toThrow(
      'Unable to register every requested tenant; failed: did:dht:bob with https://dwn.example.',
    );
  });

  it('refreshes expired provider-auth tokens through the injected token store', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(10_000);
    const endpoint = 'https://provider.example/dwn';
    const agent = createAgent();
    agent.rpc.getServerInfo.mockResolvedValue({
      registrationRequirements: ['provider-auth-v0'],
      providerAuth: {
        authorizeUrl: 'https://provider.example/authorize',
        tokenUrl: 'https://provider.example/token',
        refreshUrl: 'https://provider.example/refresh',
      },
    });
    vi.mocked(DwnRegistrar.refreshRegistrationToken).mockResolvedValue({
      registrationToken: 'token-new',
      refreshToken: 'refresh-new',
      expiresIn: 60,
    } as never);

    const tokenStore = createTokenStore({
      [endpoint]: {
        registrationToken: 'token-old',
        refreshToken: 'refresh-old',
        expiresAt: 1,
        tokenUrl: 'https://provider.example/token',
        refreshUrl: 'https://provider.example/refresh',
      },
    });

    await runWithAgentAndStore(agent, tokenStore, [endpoint]);

    expect(DwnRegistrar.refreshRegistrationToken).toHaveBeenCalledWith(
      'https://provider.example/refresh',
      'refresh-old',
    );
    expect(DwnRegistrar.registerTenantWithToken).toHaveBeenCalledWith(
      endpoint,
      'did:dht:agent',
      'token-new',
    );
    expect(tokenStore.stored[endpoint]).toMatchObject({
      registrationToken: 'token-new',
      refreshToken: 'refresh-new',
      expiresAt: 70_000,
    });
  });

  it('falls back to provider-auth-v0 on dual-mode endpoints when the wallet holds no credits', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(10_000);
    const endpoint = 'https://cf-dual.example';
    const agent = createAgent();
    agent.rpc.getServerInfo.mockResolvedValue({
      registrationRequirements: ['provider-auth-v0', 'blind-token-v1'],
      providerAuth: {
        authorizeUrl: 'https://cf-dual.example/authorize',
        tokenUrl: 'https://cf-dual.example/token',
      },
      blindToken: {
        audience: 'dwn-cf-east',
        issuerUrls: ['https://mint.enbox.id'],
        units: [{ unit: 'storage-50mb-1yr', bytes: 52_428_800, durationSeconds: 31_536_000 }],
        registrationUrl: 'https://cf-dual.example/registration',
        quotaUrl: 'https://cf-dual.example/registration/quota',
      },
    });

    const tokenStore = createTokenStore({
      [endpoint]: {
        registrationToken: 'open-auth-token',
        expiresAt: 1_000_000,
        tokenUrl: 'https://cf-dual.example/token',
      },
    });

    await runWithAgentAndStore(agent, tokenStore, [endpoint]);

    expect(DwnRegistrar.registerTenantWithToken).toHaveBeenCalledWith(
      endpoint,
      'did:dht:agent',
      'open-auth-token',
    );
  });

  it('fails clearly on blind-token-only endpoints when no storage tokens are held', async () => {
    const endpoint = 'https://cf-east.dwn.enbox.id';
    const agent = createAgent();
    agent.rpc.getServerInfo.mockResolvedValue({
      registrationRequirements: ['blind-token-v1'],
      blindToken: {
        audience: 'dwn-cf-east',
        issuerUrls: ['https://mint.enbox.id'],
        units: [
          { unit: 'storage-1gb-1yr', bytes: 1024 ** 3, durationSeconds: 31_536_000 },
          { unit: 'storage-50mb-1yr', bytes: 52_428_800, durationSeconds: 31_536_000 },
        ],
        registrationUrl: `${endpoint}/registration`,
        quotaUrl: `${endpoint}/registration/quota`,
      },
    });

    const fetchSpy = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === `${endpoint}/registration/quota`) {
        return new Response(JSON.stringify({ did: 'did:dht:agent', registered: false, suspended: false }), { status: 200 });
      }
      return new Response('missing', { status: 404 });
    });

    vi.stubGlobal('fetch', fetchSpy);
    let caught: unknown;
    try {
      await runWithAgentAndStore(agent, createTokenStore(), [endpoint]);
    } catch (error) {
      caught = error;
    } finally {
      vi.unstubAllGlobals();
    }

    expect(caught).toBeInstanceOf(Error);
    const err = caught as Error & { cause?: { failures?: Array<{ operation?: string; message?: string }> } };
    expect(err.message).toMatch(/Unable to register every requested tenant/);
    expect(err.cause?.failures?.[0]?.operation).toBe('tenant.registerWithBlindToken');
    expect(err.cause?.failures?.[0]?.message).toMatch(/Storage tokens are required/);
  });

  it('registers via blind-token-v1 directly from vault.serviceTokens with strict role-unit isolation (50mb for agentDid, 1gb for ownerDid)', async () => {
    const { clearEndpointBlindTokenCache } = await import('@/lib/blind-tokens');
    const { BLIND_TOKENS_SECRET_KEY } = await import('../blind-token-vault');

    clearEndpointBlindTokenCache();

    const endpoint = 'https://cf-east.dwn.enbox.id';
    const secretMap = new Map<string, Uint8Array>();
    secretMap.set(
      BLIND_TOKENS_SECRET_KEY,
      new TextEncoder().encode(
        JSON.stringify({
          version: 2,
          mintUrl: 'https://mint.enbox.id',
          serviceTokens: {
            'dwn-cf-east': [
              {
                kid: 'dwn-cf-east:storage-50mb-1yr:2026-Q4',
                msg: 'msg-50mb',
                sig: 'sig-50mb',
                addedAt: '2026-11-23T00:00:00.000Z',
              },
              {
                kid: 'dwn-cf-east:storage-1gb-1yr:2026-Q4',
                msg: 'msg-1gb',
                sig: 'sig-1gb',
                addedAt: '2026-11-23T00:00:00.000Z',
              },
            ],
          },
        }),
      ),
    );

    const agent = createAgent() as ReturnType<typeof createAgent> & {
      secrets: { get: (k: string) => Promise<Uint8Array | undefined>; put: (k: string, v: Uint8Array) => Promise<void> };
    };
    agent.secrets = {
      get: async (k: string) => secretMap.get(k),
      put: async (k: string, v: Uint8Array) => {
        secretMap.set(k, v);
      },
    };

    // Mimic @enbox/dwn-clients HttpDwnRpcClient stripping `blindToken` from getServerInfo.
    agent.rpc.getServerInfo.mockResolvedValue({
      registrationRequirements: ['blind-token-v1'],
    });

    const regPayloads: Array<{ registrationData: { did: string }; blindTokens: Array<{ kid: string }> }> = [];
    const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === `${endpoint}/info`) {
        return new Response(
          JSON.stringify({
            registrationRequirements: ['blind-token-v1'],
            blindToken: {
              audience: 'dwn-cf-east',
              issuerUrls: ['https://mint.enbox.id'],
              units: [
                { unit: 'storage-1gb-1yr', bytes: 1024 ** 3, durationSeconds: 31_536_000 },
                { unit: 'storage-50mb-1yr', bytes: 52_428_800, durationSeconds: 31_536_000 },
              ],
              registrationUrl: `${endpoint}/registration`,
              quotaUrl: `${endpoint}/registration/quota`,
            },
          }),
          { status: 200 },
        );
      }
      if (url === `${endpoint}/registration/quota`) {
        const auth = (init?.headers as Record<string, string>)?.authorization ?? '';
        const payload = JSON.parse(Buffer.from(auth.split('.')[1]!, 'base64url').toString('utf8')) as { sub: string };
        return new Response(JSON.stringify({ did: payload.sub, registered: false, suspended: false }), { status: 200 });
      }
      if (url === `${endpoint}/registration`) {
        const body = JSON.parse(String(init?.body)) as { registrationData: { did: string }; blindTokens: Array<{ kid: string }> };
        regPayloads.push(body);
        return new Response(
          JSON.stringify({
            success: true,
            grantedBytes: body.blindTokens[0]!.kid.includes('1gb') ? 1024 ** 3 : 52_428_800,
            totalStorageBytes: 1024 ** 3,
            activeLeases: 1,
          }),
          { status: 200 },
        );
      }
      return new Response('missing', { status: 404 });
    });

    vi.stubGlobal('fetch', fetchSpy);
    try {
      // 1. agentDid automatically enforces strict storage-50mb-1yr sync token
      await runWithAgentAndStore(agent, createTokenStore(), [endpoint], ['did:dht:agent']);
      // 2. Second agentDid attempt MUST NOT steal ownerDid's 1gb token!
      await expect(runWithAgentAndStore(agent, createTokenStore(), [endpoint], ['did:dht:agent'])).rejects.toThrow();
      // 3. ownerDid automatically enforces strict storage-1gb-1yr primary token
      await runWithAgentAndStore(agent, createTokenStore(), [endpoint], ['did:dht:alice']);
    } finally {
      vi.unstubAllGlobals();
    }

    expect(DwnRegistrar.registerTenantWithToken).not.toHaveBeenCalled();
    expect(regPayloads).toHaveLength(2);
    expect(regPayloads[0]!.blindTokens[0]!.kid).toBe('dwn-cf-east:storage-50mb-1yr:2026-Q4');
    expect(regPayloads[1]!.blindTokens[0]!.kid).toBe('dwn-cf-east:storage-1gb-1yr:2026-Q4');
  });

  it('falls back to provider-auth-v0 on dual-mode endpoints when no matching storage token is held', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(10_000);
    const { BLIND_TOKENS_SECRET_KEY } = await import('../blind-token-vault');
    const endpoint = 'https://cf-dual-insufficient.example';
    const secretMap = new Map<string, Uint8Array>();
    secretMap.set(
      BLIND_TOKENS_SECRET_KEY,
      new TextEncoder().encode(
        JSON.stringify({
          version: 2,
          mintUrl: 'https://mint.enbox.id',
          serviceTokens: {},
        }),
      ),
    );

    const agent = createAgent() as ReturnType<typeof createAgent> & {
      secrets: { get: (k: string) => Promise<Uint8Array | undefined>; put: (k: string, v: Uint8Array) => Promise<void> };
    };
    agent.secrets = {
      get: async (k: string) => secretMap.get(k),
      put: async (k: string, v: Uint8Array) => {
        secretMap.set(k, v);
      },
    };
    agent.rpc.getServerInfo.mockResolvedValue({
      registrationRequirements: ['provider-auth-v0', 'blind-token-v1'],
      providerAuth: {
        authorizeUrl: `${endpoint}/authorize`,
        tokenUrl: `${endpoint}/token`,
      },
      blindToken: {
        audience: 'dwn-cf-east',
        issuerUrls: ['https://mint.enbox.id'],
        units: [{ unit: 'storage-1gb-1yr', bytes: 1024 ** 3, durationSeconds: 31_536_000 }],
        registrationUrl: `${endpoint}/registration`,
        quotaUrl: `${endpoint}/registration/quota`,
      },
    });

    const tokenStore = createTokenStore({
      [endpoint]: {
        registrationToken: 'open-auth-token',
        expiresAt: 1_000_000,
        tokenUrl: `${endpoint}/token`,
      },
    });

    await runWithAgentAndStore(agent, tokenStore, [endpoint]);

    expect(DwnRegistrar.registerTenantWithToken).toHaveBeenCalledWith(
      endpoint,
      'did:dht:agent',
      'open-auth-token',
    );
  });

  it('falls back to provider-auth-v0 on dual-mode endpoints when mintUrl does not match issuerUrls', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(10_000);
    const { BLIND_TOKENS_SECRET_KEY } = await import('../blind-token-vault');
    const endpoint = 'https://cf-dual-mint-mismatch.example';
    const secretMap = new Map<string, Uint8Array>();
    secretMap.set(
      BLIND_TOKENS_SECRET_KEY,
      new TextEncoder().encode(
        JSON.stringify({
          version: 2,
          mintUrl: 'https://mint.enbox.id',
          serviceTokens: {},
        }),
      ),
    );

    const agent = createAgent() as ReturnType<typeof createAgent> & {
      secrets: { get: (k: string) => Promise<Uint8Array | undefined>; put: (k: string, v: Uint8Array) => Promise<void> };
    };
    agent.secrets = {
      get: async (k: string) => secretMap.get(k),
      put: async (k: string, v: Uint8Array) => {
        secretMap.set(k, v);
      },
    };
    agent.rpc.getServerInfo.mockResolvedValue({
      registrationRequirements: ['provider-auth-v0', 'blind-token-v1'],
      providerAuth: {
        authorizeUrl: `${endpoint}/authorize`,
        tokenUrl: `${endpoint}/token`,
      },
      blindToken: {
        audience: 'dwn-cf-other',
        issuerUrls: ['https://other-mint.example'],
        units: [{ unit: 'storage-50mb-1yr', bytes: 52_428_800, durationSeconds: 31_536_000 }],
        registrationUrl: `${endpoint}/registration`,
        quotaUrl: `${endpoint}/registration/quota`,
      },
    });

    const tokenStore = createTokenStore({
      [endpoint]: {
        registrationToken: 'open-auth-token',
        expiresAt: 1_000_000,
        tokenUrl: `${endpoint}/token`,
      },
    });

    await runWithAgentAndStore(agent, tokenStore, [endpoint]);

    expect(DwnRegistrar.registerTenantWithToken).toHaveBeenCalledWith(
      endpoint,
      'did:dht:agent',
      'open-auth-token',
    );
  });

  it('strictly validates quota responses, skips spending on already-registered/full nodes, and fails closed on malformed/timeout responses', async () => {
    const endpoint = 'https://cf-east.dwn.enbox.id';
    const descriptor = {
      audience: 'dwn-cf-east',
      issuerUrls: ['https://mint.enbox.id'],
      units: [{ unit: 'storage-50mb-1yr', bytes: 52_428_800, durationSeconds: 31_536_000 }],
      registrationUrl: `${endpoint}/registration`,
      quotaUrl: `${endpoint}/registration/quota`,
    };
    expect(parseValidatedQuotaResponse({}, 'did:dht:agent')).toBeNull();
    expect(parseValidatedQuotaResponse({ did: 'did:dht:other', registered: false, suspended: false }, 'did:dht:agent')).toBeNull();
    expect(parseValidatedQuotaResponse({ did: 'did:dht:agent', registered: true, suspended: false }, 'did:dht:agent')).toBeNull();

    const agent = createAgent();
    // Malformed {} -> unknown
    expect((await checkBlindTokenTenantStatus({
      agent, endpoint, did: 'did:dht:agent', descriptor,
      fetchFn: (async () => new Response('{}', { status: 200 })) as unknown as typeof fetch,
    })).state).toBe('unknown');

    // Generic 404 (wrong route) -> unknown, NEVER unregistered
    expect((await checkBlindTokenTenantStatus({
      agent, endpoint, did: 'did:dht:agent', descriptor,
      fetchFn: (async () => new Response('Not Found', { status: 404 })) as unknown as typeof fetch,
    })).state).toBe('unknown');

    // Documented TenantNotRegistered 404 -> unregistered
    expect((await checkBlindTokenTenantStatus({
      agent, endpoint, did: 'did:dht:agent', descriptor,
      fetchFn: (async () => new Response(JSON.stringify({ code: 'TenantNotRegistered', detail: 'Not a registered tenant' }), { status: 404 })) as unknown as typeof fetch,
    })).state).toBe('unregistered');

    // Timeout -> unknown
    const hangFetch = ((_i: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_res, rej) => { init?.signal?.addEventListener('abort', () => rej(new Error('timeout')), { once: true }); })
    ) as unknown as typeof fetch;
    expect((await checkBlindTokenTenantStatus({ agent, endpoint, did: 'did:dht:agent', descriptor, fetchFn: hangFetch, timeoutMs: 20, retryDelaysMs: [] })).state).toBe('unknown');

    // Transient 503 on read-only quota check retries and succeeds; 401 clock skew does NOT retry and preserves reason.
    let quotaTries = 0;
    const retryStatus = await checkBlindTokenTenantStatus({
      agent, endpoint, did: 'did:dht:agent', descriptor, retryDelaysMs: [1, 1],
      fetchFn: (async () => {
        quotaTries += 1;
        if (quotaTries === 1) return new Response('transient', { status: 503 });
        return new Response(JSON.stringify({ did: 'did:dht:agent', registered: false, suspended: false }), { status: 200 });
      }) as unknown as typeof fetch,
    });
    expect(quotaTries).toBe(2);
    expect(retryStatus.state).toBe('unregistered');

    let skewTries = 0;
    const skewStatus = await checkBlindTokenTenantStatus({
      agent, endpoint, did: 'did:dht:agent', descriptor, retryDelaysMs: [1, 1],
      fetchFn: (async () => {
        skewTries += 1;
        return new Response(JSON.stringify({ detail: 'Timestamp outside allowed clock skew window' }), { status: 401 });
      }) as unknown as typeof fetch,
    });
    expect(skewTries).toBe(1);
    expect(skewStatus.state).toBe('unknown');
    agent.rpc.getServerInfo.mockResolvedValueOnce({ registrationRequirements: ['blind-token-v1'], blindToken: descriptor });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ detail: 'Timestamp outside allowed clock skew window' }), { status: 401 })));
    try {
      await expect(runWithAgentAndStore(agent, createTokenStore(), [endpoint], ['did:dht:agent'], { quotaRetryDelaysMs: [] }))
        .rejects.toThrow();
    } finally { vi.unstubAllGlobals(); }

    // Full storage (remainingBytes: 0) on registered node -> registered + lowStorage: true, skips spend!
    const fullQuota = {
      did: 'did:dht:agent', registered: true, suspended: false, quotaEnforced: true,
      storage: { usedBytes: 52_428_800, limitBytes: 52_428_800, remainingBytes: 0, messageCount: 10, maxMessages: 1000 },
      leases: [{ leaseId: 'l1', bytes: 52_428_800, expiresAt: '2027-01-01T00:00:00Z', active: true }],
    };
    const fullStatus = await checkBlindTokenTenantStatus({
      agent, endpoint, did: 'did:dht:agent', descriptor,
      fetchFn: (async () => new Response(JSON.stringify(fullQuota), { status: 200 })) as unknown as typeof fetch,
    });
    expect(fullStatus.state).toBe('registered');
    if (fullStatus.state === 'registered') expect(fullStatus.lowStorage).toBe(true);

    agent.rpc.getServerInfo.mockResolvedValue({ registrationRequirements: ['blind-token-v1'], blindToken: descriptor });
    let postCount = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === `${endpoint}/registration/quota`) return new Response(JSON.stringify(fullQuota), { status: 200 });
      postCount += 1;
      return new Response('should not post', { status: 500 });
    }));
    try {
      await expect(runWithAgentAndStore(agent, createTokenStore(), [endpoint])).resolves.toEqual({ failed: 0, succeeded: 1 });
    } finally { vi.unstubAllGlobals(); }
    expect(postCount).toBe(0);
  });

  it('serializes overlapping paid blind-token registrations so only 1 POST and 1 token are spent', async () => {
    const { clearEndpointBlindTokenCache } = await import('@/lib/blind-tokens');
    const { BLIND_TOKENS_SECRET_KEY } = await import('../blind-token-vault');
    clearEndpointBlindTokenCache();

    const endpoint = 'https://cf-east.dwn.enbox.id';
    const descriptor = {
      audience: 'dwn-cf-east', issuerUrls: ['https://mint.enbox.id'],
      units: [{ unit: 'storage-1gb-1yr', bytes: 1024 ** 3, durationSeconds: 31_536_000 }],
      registrationUrl: `${endpoint}/registration`, quotaUrl: `${endpoint}/registration/quota`,
    };

    const secretMap = new Map<string, Uint8Array>();
    secretMap.set(BLIND_TOKENS_SECRET_KEY, new TextEncoder().encode(JSON.stringify({
      version: 2, mintUrl: 'https://mint.enbox.id',
      serviceTokens: {
        'dwn-cf-east': [
          { kid: 'dwn-cf-east:storage-1gb-1yr:2026-Q4', msg: 'bTE', sig: 'czE', addedAt: '2026-11-23T00:00:00.000Z' },
          { kid: 'dwn-cf-east:storage-1gb-1yr:2026-Q4', msg: 'bTI', sig: 'czI', addedAt: '2026-11-23T00:00:00.000Z' },
        ],
      },
    })));
    const agent = createAgent() as ReturnType<typeof createAgent> & {
      secrets: { get: (k: string) => Promise<Uint8Array | undefined>; put: (k: string, v: Uint8Array) => Promise<void> };
    };
    agent.secrets = { get: async (k) => secretMap.get(k), put: async (k, v) => { secretMap.set(k, v); } };
    agent.rpc.getServerInfo.mockResolvedValue({ registrationRequirements: ['blind-token-v1'], blindToken: descriptor });

    let postCount = 0;
    let quotaCount = 0;
    let registered = false;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === `${endpoint}/registration/quota`) {
        quotaCount += 1;
        await new Promise((r) => setTimeout(r, 25));
        return new Response(JSON.stringify(registered
          ? { did: 'did:dht:alice', registered: true, suspended: false, quotaEnforced: true, storage: { usedBytes: 0, limitBytes: 1024 ** 3, remainingBytes: 1024 ** 3, messageCount: 0, maxMessages: 0 }, leases: [] }
          : { did: 'did:dht:alice', registered: false, suspended: false }), { status: 200 });
      }
      if (url === `${endpoint}/registration`) {
        postCount += 1; registered = true;
        return new Response(JSON.stringify({ success: true, grantedBytes: 1024 ** 3, activeLeases: 1 }), { status: 200 });
      }
      return new Response('missing', { status: 404 });
    }));

    try {
      const store = createTokenStore();
      await Promise.all([
        runWithAgentAndStore(agent, store, [endpoint], ['did:dht:alice']),
        runWithAgentAndStore(agent, store, [endpoint], ['did:dht:alice']),
      ]);
    } finally { vi.unstubAllGlobals(); }

    expect(quotaCount).toBe(1);
    expect(postCount).toBe(1);
    expect(await countAudienceTokens(agent, descriptor.audience)).toBe(1);
  });

  it('serializes distinct ToS hashes for PoW and provider-auth without coalescing failures and fails fast when ToS hash is missing', async () => {
    const hashA = 'a'.repeat(64);
    const hashB = 'b'.repeat(64);
    const agent = createAgent();

    // Missing ToS hash on provider-auth-v0 + ToS fails fast without calling DwnRegistrar.
    const authEp = 'https://auth-tos.example';
    agent.rpc.getServerInfo.mockResolvedValue({
      registrationRequirements: ['provider-auth-v0', 'terms-of-service'],
      providerAuth: { authorizeUrl: `${authEp}/authorize`, tokenUrl: `${authEp}/token` },
    });
    const tokenStore = createTokenStore({ [authEp]: { registrationToken: 'tok-1', expiresAt: Date.now() + 600_000, tokenUrl: `${authEp}/token` } });
    await expect(runWithAgentAndStore(agent, tokenStore, [authEp])).rejects.toThrow();
    expect(DwnRegistrar.registerTenantWithToken).not.toHaveBeenCalled();

    // Distinct ToS hashes on provider-auth serialize cleanly.
    const seenAuth: Array<string | undefined> = [];
    let releaseAuth!: () => void;
    const authGate = new Promise<void>((r) => { releaseAuth = r; });
    vi.mocked(DwnRegistrar.registerTenantWithToken).mockImplementation(async (_ep, _did, _tok, hash) => {
      seenAuth.push(hash);
      if (hash === hashA) { await authGate; throw new Error('hash A rejected'); }
    });
    const auth1 = runWithAgentAndStore(agent, tokenStore, [authEp], ['did:dht:agent'], { acceptedTermsHashesByEndpoint: { [authEp]: hashA } });
    const auth2 = runWithAgentAndStore(agent, tokenStore, [authEp], ['did:dht:agent'], { acceptedTermsHashesByEndpoint: { [authEp]: hashB } });
    await vi.waitFor(() => expect(seenAuth).toEqual([hashA]));
    releaseAuth();
    await expect(auth1).rejects.toThrow();
    await expect(auth2).resolves.toEqual({ failed: 0, succeeded: 1 });
    expect(seenAuth).toEqual([hashA, hashB]);

    // Distinct ToS hashes on PoW serialize cleanly.
    const powEp = 'https://pow-tos.example';
    agent.rpc.getServerInfo.mockResolvedValue({ registrationRequirements: ['proof-of-work-sha256-v0', 'terms-of-service'] });
    const seenPow: Array<string | undefined> = [];
    let releasePow!: () => void;
    const powGate = new Promise<void>((r) => { releasePow = r; });
    vi.mocked(DwnRegistrar.registerTenant).mockImplementation(async (_ep, _did, opts) => {
      const h = (opts as { termsOfServiceHash?: string } | undefined)?.termsOfServiceHash;
      seenPow.push(h);
      if (h === hashA) { await powGate; throw new Error('pow hash A rejected'); }
    });
    const pow1 = runWithAgentAndStore(agent, createTokenStore(), [powEp], ['did:dht:agent'], { acceptedTermsHashesByEndpoint: { [powEp]: hashA } });
    const pow2 = runWithAgentAndStore(agent, createTokenStore(), [powEp], ['did:dht:agent'], { acceptedTermsHashesByEndpoint: { [powEp]: hashB } });
    await vi.waitFor(() => expect(seenPow).toEqual([hashA]));
    releasePow();
    await expect(pow1).rejects.toThrow();
    await expect(pow2).resolves.toEqual({ failed: 0, succeeded: 1 });
    expect(seenPow).toEqual([hashA, hashB]);
  });

  it('uses a dedicated generous PoW timeout independent of the 15s network policy and notifies onStatus', async () => {
    expect(DEFAULT_NETWORK_POLICY_OPTIONS.timeout).toBe('15 seconds');
    expect(DEFAULT_POW_REGISTRATION_TIMEOUT_MS).toBe(120_000);

    const agent = createAgent();
    const tokenStore = createTokenStore();
    const statuses: string[] = [];
    let observedSignal: AbortSignal | undefined;

    vi.mocked(DwnRegistrar.registerTenant).mockImplementation(async (_ep, _did, opts) => {
      observedSignal = (opts as { signal?: AbortSignal } | undefined)?.signal;
      await new Promise((resolve) => setTimeout(resolve, 35));
    });

    // Even with a tiny 10ms NetworkPolicy timeout, PoW registration must use its
    // own timeout budget instead of being cut off by withNetworkPolicy.
    const tightPolicyLayer = Layer.succeed(NetworkPolicy, makeNetworkPolicy({ timeout: '10 millis' }));
    await expect(runEnboxPromise(
      ensureRegistrationEffect(
        ['https://pow-slow.example'],
        ['did:dht:agent'],
        {
          serverInfoByEndpoint: { 'https://pow-slow.example': { registrationRequirements: ['proof-of-work-sha256-v0'] } as never },
          powTimeoutMs: 500,
          onStatus: (msg) => { statuses.push(msg); },
        },
      ).pipe(
        Effect.provide(Layer.mergeAll(currentAgentLayer(agent), tokenStore.layer, tightPolicyLayer)),
      ),
    )).resolves.toEqual({ failed: 0, succeeded: 1 });

    expect(statuses).toEqual([POW_REGISTRATION_STATUS]);
    expect(observedSignal).toBeInstanceOf(AbortSignal);
    expect(observedSignal?.aborted).toBe(false);
  });

  it('aborts the PoW AbortSignal without retrying when powTimeoutMs elapses', async () => {
    const agent = createAgent();
    const tokenStore = createTokenStore();
    let observedSignal: AbortSignal | undefined;

    vi.mocked(DwnRegistrar.registerTenant).mockImplementation((_ep, _did, opts) => {
      observedSignal = (opts as { signal?: AbortSignal } | undefined)?.signal;
      return new Promise<void>((_resolve, reject) => {
        observedSignal?.addEventListener('abort', () => {
          reject(observedSignal?.reason ?? new DOMException('Timed out', 'TimeoutError'));
        }, { once: true });
      });
    });

    let caught: unknown;
    try {
      await runWithAgentAndStore(agent, tokenStore, ['https://pow-timeout.example'], ['did:dht:agent'], {
        serverInfoByEndpoint: { 'https://pow-timeout.example': { registrationRequirements: ['proof-of-work-sha256-v0'] } as never },
        powTimeoutMs: 25,
      });
    } catch (error) {
      caught = error;
    }

    expect(DwnRegistrar.registerTenant).toHaveBeenCalledTimes(1);
    expect(observedSignal?.aborted).toBe(true);
    expect(isRegistrationCancelledError(caught)).toBe(false);
    const err = caught as Error & { cause?: { failures?: Array<{ message?: string }> } };
    expect(err.cause?.failures?.[0]?.message).toMatch(/Proof-of-work registration.*timed out/i);
  });

  it('propagates user cancellation via signal immediately and stops registering remaining DIDs', async () => {
    const agent = createAgent();
    const tokenStore = createTokenStore();
    const controller = new AbortController();
    let observedSignal: AbortSignal | undefined;

    vi.mocked(DwnRegistrar.registerTenant).mockImplementation((_ep, _did, opts) => {
      observedSignal = (opts as { signal?: AbortSignal } | undefined)?.signal;
      return new Promise<void>((_resolve, reject) => {
        observedSignal?.addEventListener('abort', () => {
          reject(observedSignal?.reason ?? new DOMException('Registration cancelled.', 'AbortError'));
        }, { once: true });
      });
    });

    const pending = runWithAgentAndStore(
      agent,
      tokenStore,
      ['https://pow-cancel.example'],
      ['did:dht:agent', 'did:dht:alice'],
      {
        serverInfoByEndpoint: { 'https://pow-cancel.example': { registrationRequirements: ['proof-of-work-sha256-v0'] } as never },
        signal: controller.signal,
      },
    );

    await vi.waitFor(() => expect(DwnRegistrar.registerTenant).toHaveBeenCalledTimes(1));
    controller.abort(new DOMException('Registration cancelled.', 'AbortError'));

    let caught: unknown;
    try {
      await pending;
    } catch (error) {
      caught = error;
    }

    expect(observedSignal?.aborted).toBe(true);
    expect(DwnRegistrar.registerTenant).toHaveBeenCalledTimes(1);
    expect(isRegistrationCancelledError(caught)).toBe(true);
    expect((caught as Error).message).toBe('Registration cancelled.');
  });

  it('does not misclassify a PoW timeout rejecting with AbortError or an unrelated internal fetch AbortError as user cancellation', async () => {
    // 1. PoW timeout fires and underlying fetch rejects with AbortError -> must NOT be classified as user cancellation.
    const agent1 = createAgent();
    vi.mocked(DwnRegistrar.registerTenant).mockImplementation((_ep, _did, opts) => {
      const sig = (opts as { signal?: AbortSignal } | undefined)?.signal;
      return new Promise<void>((_resolve, reject) => {
        sig?.addEventListener('abort', () => {
          reject(new DOMException('The operation was aborted.', 'AbortError'));
        }, { once: true });
      });
    });

    let timeoutCaught: unknown;
    try {
      await runWithAgentAndStore(agent1, createTokenStore(), ['https://pow-fetch-abort.example'], ['did:dht:agent'], {
        serverInfoByEndpoint: { 'https://pow-fetch-abort.example': { registrationRequirements: ['proof-of-work-sha256-v0'] } as never },
        powTimeoutMs: 25,
      });
    } catch (error) {
      timeoutCaught = error;
    }

    expect(DwnRegistrar.registerTenant).toHaveBeenCalledTimes(1);
    expect(isRegistrationCancelledError(timeoutCaught)).toBe(false);
    const timeoutErr = timeoutCaught as Error & { cause?: { failures?: Array<{ message?: string }> } };
    expect(timeoutErr.cause?.failures?.[0]?.message).toMatch(/Proof-of-work registration.*timed out/i);

    // 2. Unrelated internal AbortError on endpoint 1 with an active (non-aborted) user signal must NOT short-circuit endpoint 2.
    vi.mocked(DwnRegistrar.registerTenant).mockClear();
    const agent2 = createAgent();
    const activeController = new AbortController();
    const seenEndpoints: string[] = [];
    vi.mocked(DwnRegistrar.registerTenant).mockImplementation(async (endpoint) => {
      seenEndpoints.push(endpoint);
      if (endpoint === 'https://pow-a.example') {
        throw new DOMException('Internal fetch aborted', 'AbortError');
      }
    });

    let internalAbortCaught: unknown;
    try {
      await runWithAgentAndStore(
        agent2,
        createTokenStore(),
        ['https://pow-a.example', 'https://pow-b.example'],
        ['did:dht:agent'],
        {
          serverInfoByEndpoint: {
            'https://pow-a.example': { registrationRequirements: ['proof-of-work-sha256-v0'] } as never,
            'https://pow-b.example': { registrationRequirements: ['proof-of-work-sha256-v0'] } as never,
          },
          signal: activeController.signal,
        },
      );
    } catch (error) {
      internalAbortCaught = error;
    }

    expect(seenEndpoints).toEqual(['https://pow-a.example', 'https://pow-b.example']);
    expect(isRegistrationCancelledError(internalAbortCaught)).toBe(false);
    expect((internalAbortCaught as Error).message).toContain('did:dht:agent with https://pow-a.example');
  });

  it('clears PoW status when moving from a PoW endpoint to a non-PoW endpoint', async () => {
    const agent = createAgent();
    const statuses: string[] = [];
    const powEp = 'https://pow-first.example';
    const authEp = 'https://auth-second.example';

    await expect(runWithAgentAndStore(
      agent,
      createTokenStore({
        [authEp]: {
          registrationToken: 'existing-token',
          expiresAt: Date.now() + 600_000,
          tokenUrl: `${authEp}/token`,
        },
      }),
      [powEp, authEp],
      ['did:dht:agent'],
      {
        serverInfoByEndpoint: {
          [powEp]: { registrationRequirements: ['proof-of-work-sha256-v0'] } as never,
          [authEp]: {
            registrationRequirements: ['provider-auth-v0'],
            providerAuth: { authorizeUrl: `${authEp}/authorize`, tokenUrl: `${authEp}/token` },
          } as never,
        },
        onStatus: (msg) => { statuses.push(msg); },
      },
    )).resolves.toEqual({ failed: 0, succeeded: 2 });

    expect(statuses).toEqual([POW_REGISTRATION_STATUS, 'Registering with storage server...']);
  });

  it('persists pending registration tokens across reload, reconciles lost 502 to 0 remaining tokens, retries 503 with same token, handles 409 reservation, and enforces bounded paid timeout', async () => {
    const { clearEndpointBlindTokenCache } = await import('@/lib/blind-tokens');
    const { BLIND_TOKENS_SECRET_KEY } = await import('../blind-token-vault');
    clearEndpointBlindTokenCache();

    const endpoint = 'https://cf-east.dwn.enbox.id';
    const descriptor = {
      audience: 'dwn-cf-east', issuerUrls: ['https://mint.enbox.id'],
      units: [{ unit: 'storage-1gb-1yr', bytes: 1024 ** 3, durationSeconds: 31_536_000 }],
      registrationUrl: `${endpoint}/registration`, quotaUrl: `${endpoint}/registration/quota`,
    };

    const makeSecretStore = (count = 1) => {
      const map = new Map<string, Uint8Array>();
      map.set(BLIND_TOKENS_SECRET_KEY, new TextEncoder().encode(JSON.stringify({
        version: 2, mintUrl: 'https://mint.enbox.id',
        serviceTokens: {
          'dwn-cf-east': Array.from({ length: count }, (_, i) => ({
            kid: 'dwn-cf-east:storage-1gb-1yr:2026-Q4', msg: `bT${i}`, sig: `cz${i}`, addedAt: '2026-11-23T00:00:00.000Z',
          })),
        },
      })));
      return map;
    };
    const attachSecrets = (map: Map<string, Uint8Array>) => {
      const a = createAgent() as ReturnType<typeof createAgent> & {
        secrets: { get: (k: string) => Promise<Uint8Array | undefined>; put: (k: string, v: Uint8Array) => Promise<void> };
      };
      a.secrets = { get: async (k) => map.get(k), put: async (k, v) => { map.set(k, v); } };
      a.rpc.getServerInfo.mockResolvedValue({ registrationRequirements: ['blind-token-v1'], blindToken: descriptor });
      return a;
    };

    // 1. Server applies registration and returns 502; reload agent over same stored vault -> quota confirms registered -> 0 remaining tokens, 1 POST total.
    {
      const map = makeSecretStore(1);
      const agent1 = attachSecrets(map);
      let postCount = 0;
      let registered = false;
      let quotaUnavailableAfterPost = true;
      vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === `${endpoint}/registration/quota`) {
          if (registered && quotaUnavailableAfterPost) return new Response('gateway down', { status: 502 });
          return new Response(JSON.stringify(registered
            ? { did: 'did:dht:alice', registered: true, suspended: false, quotaEnforced: true, storage: { usedBytes: 0, limitBytes: 1024 ** 3, remainingBytes: 1024 ** 3, messageCount: 0, maxMessages: 0 }, leases: [] }
            : { did: 'did:dht:alice', registered: false, suspended: false }), { status: 200 });
        }
        if (url === `${endpoint}/registration`) {
          postCount += 1; registered = true;
          return new Response('Bad Gateway', { status: 502 });
        }
        return new Response('missing', { status: 404 });
      }));
      try {
        await expect(runWithAgentAndStore(agent1, createTokenStore(), [endpoint], ['did:dht:alice'], { quotaRetryDelaysMs: [], registrationRetryDelaysMs: [] })).rejects.toThrow();
        const reloadedAgent = attachSecrets(map);
        expect(await countAudienceTokens(reloadedAgent, descriptor.audience)).toBe(0);
        expect((await getVaultSummary(reloadedAgent)).totalServiceTokenCount).toBe(0);

        quotaUnavailableAfterPost = false;
        await expect(runWithAgentAndStore(reloadedAgent, createTokenStore(), [endpoint], ['did:dht:alice'], { quotaRetryDelaysMs: [], registrationRetryDelaysMs: [] }))
          .resolves.toEqual({ failed: 0, succeeded: 1 });
        expect(postCount).toBe(1);
        expect(await countAudienceTokens(reloadedAgent, descriptor.audience)).toBe(0);
      } finally { vi.unstubAllGlobals(); }
    }

    // 2. Transient 503 on POST reconciles quota and resends the EXACT SAME token; 409 TokenReservationPending preserves token (even if detail mentions spent).
    {
      const map = makeSecretStore(1);
      const agent = attachSecrets(map);
      const postedMsgs: string[] = [];
      let registered = false;
      vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === `${endpoint}/registration/quota`) {
          return new Response(JSON.stringify(registered
            ? { did: 'did:dht:alice', registered: true, suspended: false, quotaEnforced: true, storage: { usedBytes: 0, limitBytes: 1024 ** 3, remainingBytes: 1024 ** 3, messageCount: 0, maxMessages: 0 }, leases: [] }
            : { did: 'did:dht:alice', registered: false, suspended: false }), { status: 200 });
        }
        if (url === `${endpoint}/registration`) {
          const body = JSON.parse(String(init?.body)) as { blindTokens: Array<{ msg: string }> };
          postedMsgs.push(body.blindTokens[0]!.msg);
          if (postedMsgs.length === 1) return new Response('transient 503', { status: 503 });
          if (postedMsgs.length === 2) return new Response(JSON.stringify({ code: 'TokenReservationPending', detail: 'Token already spent or temporarily reserved' }), { status: 409 });
          registered = true;
          return new Response(JSON.stringify({ success: true }), { status: 200 });
        }
        return new Response('missing', { status: 404 });
      }));
      try {
        await expect(runWithAgentAndStore(agent, createTokenStore(), [endpoint], ['did:dht:alice'], { quotaRetryDelaysMs: [], registrationRetryDelaysMs: [1] })).rejects.toThrow();
        expect(postedMsgs).toHaveLength(2);
        expect(postedMsgs[0]).toBe(postedMsgs[1]);

        await expect(runWithAgentAndStore(agent, createTokenStore(), [endpoint], ['did:dht:alice'], { quotaRetryDelaysMs: [], registrationRetryDelaysMs: [] }))
          .resolves.toEqual({ failed: 0, succeeded: 1 });
        expect(postedMsgs).toHaveLength(3);
        expect(postedMsgs[2]).toBe(postedMsgs[0]);
        expect(await countAudienceTokens(agent, descriptor.audience)).toBe(0);
      } finally { vi.unstubAllGlobals(); }
    }

    // 2b. Definitive 409 TokenAlreadySpent (while unregistered) deletes the dead token from vault.
    {
      const map = makeSecretStore(1);
      const agent = attachSecrets(map);
      vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === `${endpoint}/registration/quota`) {
          return new Response(JSON.stringify({ did: 'did:dht:alice', registered: false, suspended: false }), { status: 200 });
        }
        if (url === `${endpoint}/registration`) {
          return new Response(JSON.stringify({ code: 'TokenAlreadySpent', detail: 'Token already spent' }), { status: 409 });
        }
        return new Response('missing', { status: 404 });
      }));
      try {
        await expect(runWithAgentAndStore(agent, createTokenStore(), [endpoint], ['did:dht:alice'], { quotaRetryDelaysMs: [], registrationRetryDelaysMs: [] })).rejects.toThrow();
        expect(await countAudienceTokens(agent, descriptor.audience)).toBe(0);
        expect((await getVaultSummary(agent)).totalServiceTokenCount).toBe(0);
      } finally { vi.unstubAllGlobals(); }
    }

    // 3. Stalled POST aborts at bounded timeout without repeating payment and frees the queue.
    {
      const map = makeSecretStore(1);
      const agent = attachSecrets(map);
      let postCount = 0;
      let sawAbortSignal = false;
      vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === `${endpoint}/registration/quota`) {
          return new Response(JSON.stringify({ did: 'did:dht:alice', registered: false, suspended: false }), { status: 200 });
        }
        if (url === `${endpoint}/registration`) {
          postCount += 1;
          sawAbortSignal = Boolean(init?.signal);
          return { ok: true, status: 200, json: () => new Promise(() => {}) } as unknown as Response;
        }
        return new Response('missing', { status: 404 });
      }));
      try {
        await expect(runWithAgentAndStore(agent, createTokenStore(), [endpoint], ['did:dht:alice'], {
          quotaRetryDelaysMs: [], paidTimeoutMs: 40, registrationRetryDelaysMs: [1],
        })).rejects.toThrow();
        expect(sawAbortSignal).toBe(true);
        expect(postCount).toBe(1);
        expect(await countAudienceTokens(agent, descriptor.audience)).toBe(0);
      } finally { vi.unstubAllGlobals(); }
    }

    // 4. Independent top-up is blocked while initial registration is pending; resuming spends 1 token total (1 remains).
    {
      const { PendingRegistrationAttemptError, redeemStorageTokenForDid } = await import('../blind-token-vault');
      const map = makeSecretStore(2);
      const agent = attachSecrets(map);
      let postCount = 0;
      let registered = false;
      vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === `${endpoint}/registration/quota`) {
          return new Response(JSON.stringify(registered
            ? { did: 'did:dht:alice', registered: true, suspended: false, quotaEnforced: true, storage: { usedBytes: 0, limitBytes: 1024 ** 3, remainingBytes: 1024 ** 3, messageCount: 0, maxMessages: 0 }, leases: [] }
            : { did: 'did:dht:alice', registered: false, suspended: false }), { status: 200 });
        }
        if (url === `${endpoint}/registration`) {
          postCount += 1;
          if (postCount <= 2) return new Response('Gateway error', { status: 502 });
          registered = true;
          return new Response(JSON.stringify({ success: true, grantedBytes: 1024 ** 3 }), { status: 200 });
        }
        return new Response('missing', { status: 404 });
      }));
      try {
        await expect(runWithAgentAndStore(agent, createTokenStore(), [endpoint], ['did:dht:alice'], {
          quotaRetryDelaysMs: [], registrationRetryDelaysMs: [1],
        })).rejects.toThrow();
        expect(postCount).toBe(2);

        await expect(redeemStorageTokenForDid(agent, { did: 'did:dht:alice', endpoint, descriptor }))
          .rejects.toBeInstanceOf(PendingRegistrationAttemptError);
        expect(postCount).toBe(2);

        await expect(runWithAgentAndStore(agent, createTokenStore(), [endpoint], ['did:dht:alice'], {
          quotaRetryDelaysMs: [], registrationRetryDelaysMs: [],
        })).resolves.toEqual({ failed: 0, succeeded: 1 });
        expect(postCount).toBe(3);
        expect(await countAudienceTokens(agent, descriptor.audience)).toBe(1);
      } finally { vi.unstubAllGlobals(); }
    }

    // 5. Permanently rejected first token (400 InvalidSignature) is dropped and registration succeeds on the 2nd token (within MAX_TOKENS_PER_ATTEMPT = 2).
    {
      const map = makeSecretStore(2);
      const agent = attachSecrets(map);
      const postedMsgs: string[] = [];
      let registered = false;
      vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === `${endpoint}/registration/quota`) {
          return new Response(JSON.stringify(registered
            ? { did: 'did:dht:alice', registered: true, suspended: false, quotaEnforced: true, storage: { usedBytes: 0, limitBytes: 1024 ** 3, remainingBytes: 1024 ** 3, messageCount: 0, maxMessages: 0 }, leases: [] }
            : { did: 'did:dht:alice', registered: false, suspended: false }), { status: 200 });
        }
        if (url === `${endpoint}/registration`) {
          const body = JSON.parse(String(init?.body)) as { blindTokens: Array<{ msg: string }> };
          const msg = body.blindTokens[0]!.msg;
          postedMsgs.push(msg);
          if (msg === 'bT0') {
            return new Response(JSON.stringify({ code: 'InvalidSignature', message: 'Invalid signature' }), { status: 400 });
          }
          registered = true;
          return new Response(JSON.stringify({ success: true, grantedBytes: 1024 ** 3 }), { status: 200 });
        }
        return new Response('missing', { status: 404 });
      }));
      try {
        await expect(runWithAgentAndStore(agent, createTokenStore(), [endpoint], ['did:dht:alice'], {
          quotaRetryDelaysMs: [], registrationRetryDelaysMs: [],
        })).resolves.toEqual({ failed: 0, succeeded: 1 });
        expect(postedMsgs).toEqual(['bT0', 'bT1']);
        expect(await countAudienceTokens(agent, descriptor.audience)).toBe(0);
      } finally { vi.unstubAllGlobals(); }
    }

    // 5b. Finding A: 5 permanent rejections stop after MAX_TOKENS_PER_ATTEMPT = 2 (preserving remaining 3 tokens),
    // and a hostile custom host advertising dwn-cf-east is rejected before spending any token.
    {
      const map = makeSecretStore(5);
      const agent = attachSecrets(map);
      const postedMsgs: string[] = [];
      vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === `${endpoint}/registration/quota`) {
          return new Response(JSON.stringify({ did: 'did:dht:alice', registered: false, suspended: false }), { status: 200 });
        }
        if (url === `${endpoint}/registration`) {
          const body = JSON.parse(String(init?.body)) as { blindTokens: Array<{ msg: string }> };
          postedMsgs.push(body.blindTokens[0]!.msg);
          return new Response(JSON.stringify({ code: 'InvalidSignature', message: 'Invalid signature' }), { status: 400 });
        }
        return new Response('missing', { status: 404 });
      }));
      try {
        await expect(runWithAgentAndStore(agent, createTokenStore(), [endpoint], ['did:dht:alice'], {
          quotaRetryDelaysMs: [], registrationRetryDelaysMs: [],
        })).rejects.toThrow();
        expect(postedMsgs).toEqual(['bT0', 'bT1']);
        expect(await countAudienceTokens(agent, descriptor.audience)).toBe(3);
      } finally { vi.unstubAllGlobals(); }

      const hostileEndpoint = 'https://custom-node.example';
      const hostileMap = makeSecretStore(5);
      const hostileAgent = attachSecrets(hostileMap);
      hostileAgent.rpc.getServerInfo.mockResolvedValue({
        registrationRequirements: ['blind-token-v1'],
        blindToken: {
          ...descriptor,
          registrationUrl: `${hostileEndpoint}/registration`,
          quotaUrl: `${hostileEndpoint}/registration/quota`,
        },
      });
      const hostileFetch = vi.fn();
      vi.stubGlobal('fetch', hostileFetch);
      try {
        await expect(runWithAgentAndStore(hostileAgent, createTokenStore(), [hostileEndpoint], ['did:dht:alice'], {
          quotaRetryDelaysMs: [], registrationRetryDelaysMs: [],
        })).rejects.toThrow();
        expect(hostileFetch).not.toHaveBeenCalled();
        expect(await countAudienceTokens(hostileAgent, descriptor.audience)).toBe(5);
      } finally { vi.unstubAllGlobals(); }
    }

    // 6. UnknownKeyId / InvalidUnit preserves held tokens (does NOT drop or fall through), while all-held-tokens-bad exhaustion drops both and surfaces the last permanent error cleanly.
    {
      const map = makeSecretStore(2);
      const agent = attachSecrets(map);
      let postCount = 0;
      vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === `${endpoint}/registration/quota`) {
          return new Response(JSON.stringify({ did: 'did:dht:alice', registered: false, suspended: false }), { status: 200 });
        }
        if (url === `${endpoint}/registration`) {
          postCount += 1;
          return new Response(JSON.stringify({ code: 'UnknownKeyId', message: 'Signing key not found' }), { status: 400 });
        }
        return new Response('missing', { status: 404 });
      }));
      try {
        await expect(runWithAgentAndStore(agent, createTokenStore(), [endpoint], ['did:dht:alice'], {
          quotaRetryDelaysMs: [], registrationRetryDelaysMs: [],
        })).rejects.toThrow();
        expect(postCount).toBe(1);
        expect(await countAudienceTokens(agent, descriptor.audience)).toBe(2);
      } finally { vi.unstubAllGlobals(); }

      const postedBad: string[] = [];
      vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === `${endpoint}/registration/quota`) {
          return new Response(JSON.stringify({ did: 'did:dht:alice', registered: false, suspended: false }), { status: 200 });
        }
        if (url === `${endpoint}/registration`) {
          const body = JSON.parse(String(init?.body)) as { blindTokens: Array<{ msg: string }> };
          const msg = body.blindTokens[0]!.msg;
          postedBad.push(msg);
          return msg === 'bT0'
            ? new Response(JSON.stringify({ code: 'InvalidSignature', message: 'Bad sig' }), { status: 400 })
            : new Response(JSON.stringify({ code: 'TokenExpired', message: 'Expired' }), { status: 403 });
        }
        return new Response('missing', { status: 404 });
      }));
      try {
        await expect(runWithAgentAndStore(agent, createTokenStore(), [endpoint], ['did:dht:alice'], {
          quotaRetryDelaysMs: [], registrationRetryDelaysMs: [],
        })).rejects.toThrow();
        expect(postedBad).toEqual(['bT0', 'bT1']);
        expect(await countAudienceTokens(agent, descriptor.audience)).toBe(0);
      } finally { vi.unstubAllGlobals(); }
    }
  });
});
