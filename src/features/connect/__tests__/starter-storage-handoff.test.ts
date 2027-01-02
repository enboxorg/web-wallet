import { describe, it, expect, vi, afterEach } from 'vitest';

import {
  ALLOWED_STARTER_HANDOFF_ORIGINS,
  applyHeldStorageTokensToExistingWallet,
  applyOnboardingStorageFunding,
  claimAndApplyStarterStorageForExistingWallet,
  claimOpenerStarterStorage,
  claimRemoteStarterStorage,
  confirmOpenerStarterStorage,
  confirmRemoteStarterStorage,
  DEFAULT_STARTER_HANDOFF_API_BASE,
  detectBlindTokenEndpoints,
  formatIncompleteStorageLeaseWarning,
  isMatchingValidInvitePreview,
  parseStarterClaimPayload,
  parseStarterHandoffToken,
  probeOpenerStarterStorage,
  probeRemoteStarterStorage,
  registerAgentDidForOnboarding,
  validateStarterInviteCode,
} from '../starter-storage-handoff';
import {
  NON_DWN_INVITE_MESSAGE,
  NonDwnInviteError,
  STORAGE_UNIT_1GB_1YR,
  STORAGE_UNIT_50MB_1YR,
} from '@/lib/blind-tokens';
import { ensureRegistrationForDids } from '@/enbox/registration';
import {
  getPendingInviteRedemption,
  getReusablePendingRegistrationEndpoints,
  getVaultSummary,
  importDwnStorageTokens,
  redeemStorageTokenForDid,
} from '@/enbox/blind-token-vault';

vi.mock('@/enbox/registration', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/enbox/registration')>(),
  ensureRegistrationForDids: vi.fn(async () => {}),
}));

vi.mock('@/enbox/blind-token-vault', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/enbox/blind-token-vault')>(),
  importDwnStorageTokens: vi.fn(async () => ({
    addedCount: 4,
    addedByAudience: { 'dwn-cf-east': 2, 'dwn-cf-west': 2 },
    summary: {
      mintUrl: 'https://mint.enbox.id',
      serviceTokensByAudience: {
        'dwn-cf-east': { audience: 'dwn-cf-east', count: 2, byUnit: { 'storage-1gb-1yr': 1, 'storage-50mb-1yr': 1 }, totalBytes: 1024 ** 3 + 50 * 1024 * 1024 },
        'dwn-cf-west': { audience: 'dwn-cf-west', count: 2, byUnit: { 'storage-1gb-1yr': 1, 'storage-50mb-1yr': 1 }, totalBytes: 1024 ** 3 + 50 * 1024 * 1024 },
      },
      serviceTokensByUnit: {
        'dwn-cf-east': { 'storage-1gb-1yr': 1, 'storage-50mb-1yr': 1 },
        'dwn-cf-west': { 'storage-1gb-1yr': 1, 'storage-50mb-1yr': 1 },
      },
      totalServiceTokenCount: 4,
      expiredServiceTokenCount: 0,
    },
  })),
  claimAndStoreInvite: vi.fn(async () => ({
    addedCount: 4,
    tokens: [],
    grants: [],
    template: 'dwn-storage-1gb-1yr',
    summary: {
      mintUrl: 'https://mint.enbox.id',
      serviceTokensByAudience: {},
      serviceTokensByUnit: {},
      totalServiceTokenCount: 4,
      expiredServiceTokenCount: 0,
    },
  })),
  getVaultSummary: vi.fn(async () => ({
    mintUrl: 'https://mint.enbox.id',
    serviceTokensByAudience: {
      'dwn-cf-east': { audience: 'dwn-cf-east', count: 2, byUnit: { 'storage-1gb-1yr': 1, 'storage-50mb-1yr': 1 }, totalBytes: 1024 ** 3 + 50 * 1024 * 1024 },
      'dwn-cf-west': { audience: 'dwn-cf-west', count: 2, byUnit: { 'storage-1gb-1yr': 1, 'storage-50mb-1yr': 1 }, totalBytes: 1024 ** 3 + 50 * 1024 * 1024 },
    },
    serviceTokensByUnit: {
      'dwn-cf-east': { 'storage-1gb-1yr': 1, 'storage-50mb-1yr': 1 },
      'dwn-cf-west': { 'storage-1gb-1yr': 1, 'storage-50mb-1yr': 1 },
    },
    totalServiceTokenCount: 4,
    expiredServiceTokenCount: 0,
  })),
  getPendingInviteRedemption: vi.fn(async () => null),
  getReusablePendingRegistrationEndpoints: vi.fn(async () => new Set<string>()),
  redeemStorageTokenForDid: vi.fn(async (_agent, params) => ({
    registration: { success: true, grantedBytes: params.preferredUnit === STORAGE_UNIT_50MB_1YR ? 50 * 1024 * 1024 : 1024 ** 3 },
    unit: params.preferredUnit ?? STORAGE_UNIT_1GB_1YR,
    grantedBytes: params.preferredUnit === STORAGE_UNIT_50MB_1YR ? 50 * 1024 * 1024 : 1024 ** 3,
    durationSeconds: 31_536_000,
  })),
}));

const sample4Grants = [
  { aud: 'dwn-cf-east', unit: STORAGE_UNIT_1GB_1YR, count: 1 },
  { aud: 'dwn-cf-east', unit: STORAGE_UNIT_50MB_1YR, count: 1 },
  { aud: 'dwn-cf-west', unit: STORAGE_UNIT_1GB_1YR, count: 1 },
  { aud: 'dwn-cf-west', unit: STORAGE_UNIT_50MB_1YR, count: 1 },
];

const sample4Tokens = [
  { kid: 'dwn-cf-east:storage-1gb-1yr:2026-Q4', msg: 'm-e-1g', sig: 's-e-1g' },
  { kid: 'dwn-cf-east:storage-50mb-1yr:2026-Q4', msg: 'm-e-50m', sig: 's-e-50m' },
  { kid: 'dwn-cf-west:storage-1gb-1yr:2026-Q4', msg: 'm-w-1g', sig: 's-w-1g' },
  { kid: 'dwn-cf-west:storage-50mb-1yr:2026-Q4', msg: 'm-w-50m', sig: 's-w-50m' },
];

describe('starter-storage-handoff', () => {
  const originalOpener = window.opener;

  afterEach(() => {
    Object.defineProperty(window, 'opener', {
      configurable: true,
      writable: true,
      value: originalOpener,
    });
    vi.clearAllMocks();
  });

  it('defaults and restricts remote starter handoff origins strictly to https://private-api.briand.app (rejecting api.briand.app and briand-api.fly.dev)', () => {
    expect(DEFAULT_STARTER_HANDOFF_API_BASE).toBe('https://private-api.briand.app');
    expect([...ALLOWED_STARTER_HANDOFF_ORIGINS]).toEqual(['https://private-api.briand.app']);

    expect(parseStarterHandoffToken('abcdefghijklmnop')).toEqual({
      handoffId: 'abcdefghijklmnop',
      apiBase: 'https://private-api.briand.app',
    });

    const privateEncoded = 'aHR0cHM6Ly9wcml2YXRlLWFwaS5icmlhbmQuYXBw'; // https://private-api.briand.app
    expect(parseStarterHandoffToken(`abcdefghijklmnop.${privateEncoded}`)).toEqual({
      handoffId: 'abcdefghijklmnop',
      apiBase: 'https://private-api.briand.app',
    });

    const oldApiEncoded = 'aHR0cHM6Ly9hcGkuYnJpYW5kLmFwcA'; // https://api.briand.app
    expect(parseStarterHandoffToken(`abcdefghijklmnop.${oldApiEncoded}`)).toBeNull();

    const flyEncoded = 'aHR0cHM6Ly9icmlhbmQtYXBpLmZseS5kZXY'; // https://briand-api.fly.dev
    expect(parseStarterHandoffToken(`abcdefghijklmnop.${flyEncoded}`)).toBeNull();

    const localEncoded = 'aHR0cDovLzEyNy4wLjAuMTo4Nzg3'; // http://127.0.0.1:8787
    expect(parseStarterHandoffToken(`abcdefghijklmnop.${localEncoded}`)).toEqual({
      handoffId: 'abcdefghijklmnop',
      apiBase: 'http://127.0.0.1:8787',
    });

    const evilEncoded = 'aHR0cHM6Ly9ldmlsLmV4YW1wbGU'; // https://evil.example
    expect(parseStarterHandoffToken(`abcdefghijklmnop.${evilEncoded}`)).toBeNull();
    expect(parseStarterHandoffToken('bad')).toBeNull();
  });

  it('detects blind-token-v1 endpoints without provider-auth and fails soft on offline hosts', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === 'https://cf-east.dwn.enbox.id/info') {
        return new Response(
          JSON.stringify({
            registrationRequirements: ['blind-token-v1'],
            blindToken: {
              audience: 'dwn-cf-east',
              issuerUrls: ['https://mint.enbox.id'],
              units: [{ unit: STORAGE_UNIT_1GB_1YR, bytes: 1024 ** 3, durationSeconds: 31_536_000 }],
            },
          }),
          { status: 200 },
        );
      }
      if (url === 'https://hybrid.dwn.example/info') {
        return new Response(
          JSON.stringify({
            registrationRequirements: ['provider-auth-v0', 'blind-token-v1'],
          }),
          { status: 200 },
        );
      }
      throw new Error('network down');
    });

    const detected = await detectBlindTokenEndpoints(
      [
        'https://cf-east.dwn.enbox.id',
        'https://hybrid.dwn.example',
        'https://offline.dwn.example',
      ],
      fetchMock as unknown as typeof fetch,
    );

    expect(detected).toEqual(['https://cf-east.dwn.enbox.id']);
  });

  it('probes and claims 4-token typed DWN handoffs from private-api.briand.app and rejects aud=mint tokens', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === 'https://private-api.briand.app/api/onboarding/storage-handoff/abcdefghijklmnop' && (!init?.method || init.method === 'GET')) {
        return new Response(
          JSON.stringify({
            available: true,
            claimed: false,
            mintUrl: 'https://mint.enbox.id',
            tokenCount: 4,
            grants: sample4Grants,
            storageSummary: '1 GiB + 50 MiB sync per node (1 year)',
            expiresAt: '2026-12-01T00:00:00.000Z',
          }),
          { status: 200 },
        );
      }
      if (url === 'https://private-api.briand.app/api/onboarding/storage-handoff/abcdefghijklmnop/claim' && init?.method === 'POST') {
        return new Response(
          JSON.stringify({
            mintUrl: 'https://mint.enbox.id',
            tokens: [
              ...sample4Tokens,
              // Legacy aud=mint and non-dwn tokens must be filtered out strictly
              { kid: 'mint:c16:2026-Q4', msg: 'legacy', sig: 'sig' },
              { kid: 'briand:plan-13w:2026-Q4', msg: 'app', sig: 'sig' },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response('Not found', { status: 404 });
    });

    const probed = await probeRemoteStarterStorage('abcdefghijklmnop', fetchMock as unknown as typeof fetch);
    expect(probed).toMatchObject({
      handoffId: 'abcdefghijklmnop',
      apiBase: 'https://private-api.briand.app',
      mintUrl: 'https://mint.enbox.id',
      tokenCount: 4,
      expiresAt: '2026-12-01T00:00:00.000Z',
    });
    expect(probed?.summary.shortBadge).toBe('1 GiB/yr');
    expect(probed?.summary.detailSummary).toBe('1 GiB + 50 MiB sync per node (1 year)');

    const claimed = await claimRemoteStarterStorage('abcdefghijklmnop', fetchMock as unknown as typeof fetch);
    expect(claimed).toEqual({
      mintUrl: 'https://mint.enbox.id',
      tokens: sample4Tokens,
    });
  });

  it('probes opener for typed DWN storage grants, ignores untrusted origins, and claims strictly dwn-* tokens', async () => {
    const postMessage = vi.fn((payload: { requestId: string; type: string }, targetOrigin: string) => {
      expect(targetOrigin).toBe('https://app.example');
      if (payload.type === 'enbox:check-starter-storage') {
        // Untrusted origin ignored
        window.dispatchEvent(
          new MessageEvent('message', {
            origin: 'https://evil.example',
            source: window.opener,
            data: { type: 'enbox:starter-storage-available', requestId: payload.requestId, grants: sample4Grants },
          }),
        );
        window.dispatchEvent(
          new MessageEvent('message', {
            origin: 'https://app.example',
            source: window.opener,
            data: {
              type: 'enbox:starter-storage-available',
              requestId: payload.requestId,
              mintUrl: 'https://mint.enbox.id',
              grants: sample4Grants,
            },
          }),
        );
      } else if (payload.type === 'enbox:claim-starter-storage') {
        window.dispatchEvent(
          new MessageEvent('message', {
            origin: 'https://app.example',
            source: window.opener,
            data: {
              type: 'enbox:starter-storage-tokens',
              requestId: payload.requestId,
              mintUrl: 'https://mint.enbox.id',
              tokens: [
                { kid: 'mint:c16:2026-Q4', msg: 'bad', sig: 'sig0' },
                ...sample4Tokens,
              ],
            },
          }),
        );
      }
    });

    Object.defineProperty(window, 'opener', {
      configurable: true,
      writable: true,
      value: { postMessage },
    });

    const availability = await probeOpenerStarterStorage('https://app.example', 2, 500);
    expect(availability?.summary.shortBadge).toBe('1 GiB/yr');
    expect(availability?.summary.detailSummary).toBe('1 GiB + 50 MiB sync per node (1 year)');

    const claimed = await claimOpenerStarterStorage('https://app.example', 2, 500);
    expect(claimed).toEqual({
      mintUrl: 'https://mint.enbox.id',
      tokens: sample4Tokens,
      requestId: expect.any(String),
    });
    expect(claimed.requestId.length).toBeGreaterThan(0);

    expect(confirmOpenerStarterStorage('https://app.example', claimed.requestId)).toBe(true);
    expect(postMessage).toHaveBeenLastCalledWith(
      {
        type: 'enbox:starter-storage-confirmed',
        requestId: claimed.requestId,
      },
      'https://app.example',
    );
  });

  it('registers agentDid with strict storage-50mb-1yr on East and West when 1gb+50mb tokens are held, leaving 1gb for ownerDid', async () => {
    const refreshIdentityRouting = vi.fn(async () => {});
    const agent = {
      agentDid: { uri: 'did:dht:agent123' },
      rpc: { getServerInfo: vi.fn() },
      sync: { refreshIdentityRouting },
    } as any;

    await registerAgentDidForOnboarding({
      agent,
      dwnEndpoints: ['https://cf-east.dwn.enbox.id', 'https://cf-west.dwn.enbox.id'],
      blindEndpoints: ['https://cf-east.dwn.enbox.id', 'https://cf-west.dwn.enbox.id'],
      serverInfoByEndpoint: {
        'https://cf-east.dwn.enbox.id': { registrationRequirements: ['blind-token-v1'], blindToken: { audience: 'dwn-cf-east' } } as any,
        'https://cf-west.dwn.enbox.id': { registrationRequirements: ['blind-token-v1'], blindToken: { audience: 'dwn-cf-west' } } as any,
      },
    });

    expect(ensureRegistrationForDids).toHaveBeenCalledWith(
      agent,
      ['https://cf-east.dwn.enbox.id', 'https://cf-west.dwn.enbox.id'],
      ['did:dht:agent123'],
      expect.objectContaining({
        preferredStorageUnit: STORAGE_UNIT_50MB_1YR,
        strictStorageUnit: true,
      }),
    );
    expect(refreshIdentityRouting).toHaveBeenCalledWith('did:dht:agent123');
  });

  it('reserves single-token endpoints for ownerDid while still registering agentDid on free endpoints', async () => {
    vi.mocked(getVaultSummary).mockResolvedValueOnce({
      mintUrl: 'https://mint.enbox.id',
      serviceTokensByAudience: {
        'dwn-cf-east': { audience: 'dwn-cf-east', count: 1, byUnit: { 'storage-50mb-1yr': 1 }, totalBytes: 50 * 1024 * 1024 },
      },
      serviceTokensByUnit: {
        'dwn-cf-east': { 'storage-50mb-1yr': 1 },
      },
      totalServiceTokenCount: 1,
      expiredServiceTokenCount: 0,
    });
    const refreshIdentityRouting = vi.fn(async () => {});
    const agent = {
      agentDid: { uri: 'did:dht:agent456' },
      rpc: { getServerInfo: vi.fn() },
      sync: { refreshIdentityRouting },
    } as any;

    await registerAgentDidForOnboarding({
      agent,
      dwnEndpoints: ['https://cf-east.dwn.enbox.id', 'https://dev.dwn.enbox.id'],
      blindEndpoints: ['https://cf-east.dwn.enbox.id'],
      serverInfoByEndpoint: {
        'https://cf-east.dwn.enbox.id': { registrationRequirements: ['blind-token-v1'], blindToken: { audience: 'dwn-cf-east' } } as any,
        'https://dev.dwn.enbox.id': { registrationRequirements: ['proof-of-work-sha256-v0'] } as any,
      },
    });

    expect(ensureRegistrationForDids).toHaveBeenCalledTimes(1);
    expect(ensureRegistrationForDids).toHaveBeenCalledWith(
      agent,
      ['https://dev.dwn.enbox.id'],
      ['did:dht:agent456'],
      expect.anything(),
    );
  });

  it('claims ?st= handoff for an existing unlocked wallet, imports tokens, and applies ownerDid (1 GiB) + agentDid (50 MiB) on East & West', async () => {
    const refreshIdentityRouting = vi.fn(async () => {});
    const agent = {
      agentDid: { uri: 'did:dht:agent-existing' },
      sync: { refreshIdentityRouting },
    } as any;

    const events: string[] = [];
    vi.mocked(importDwnStorageTokens).mockImplementationOnce(async () => {
      events.push('importDwnStorageTokens');
      return {
        addedCount: 4,
        addedByAudience: { 'dwn-cf-east': 2, 'dwn-cf-west': 2 },
        summary: {
          mintUrl: 'https://mint.enbox.id',
          serviceTokensByAudience: {
            'dwn-cf-east': { audience: 'dwn-cf-east', count: 2, byUnit: { 'storage-1gb-1yr': 1, 'storage-50mb-1yr': 1 }, totalBytes: 1024 ** 3 + 50 * 1024 * 1024 },
            'dwn-cf-west': { audience: 'dwn-cf-west', count: 2, byUnit: { 'storage-1gb-1yr': 1, 'storage-50mb-1yr': 1 }, totalBytes: 1024 ** 3 + 50 * 1024 * 1024 },
          },
          serviceTokensByUnit: {
            'dwn-cf-east': { 'storage-1gb-1yr': 1, 'storage-50mb-1yr': 1 },
            'dwn-cf-west': { 'storage-1gb-1yr': 1, 'storage-50mb-1yr': 1 },
          },
          totalServiceTokenCount: 4,
          expiredServiceTokenCount: 0,
        },
      };
    });

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === 'https://private-api.briand.app/api/onboarding/storage-handoff/existing12345678/claim' && init?.method === 'POST') {
        events.push('POST /claim');
        return new Response(
          JSON.stringify({ mintUrl: 'https://mint.enbox.id', tokens: sample4Tokens }),
          { status: 200 },
        );
      }
      if (url === 'https://private-api.briand.app/api/onboarding/storage-handoff/existing12345678/confirm' && init?.method === 'POST') {
        events.push('POST /confirm');
        expect(init.body).toBe('{}');
        return new Response(JSON.stringify({ ok: true, confirmed: true }), { status: 200 });
      }
      if (url === 'https://cf-east.dwn.enbox.id/info') {
        return new Response(
          JSON.stringify({
            registrationRequirements: ['blind-token-v1'],
            blindToken: {
              audience: 'dwn-cf-east',
              issuerUrls: ['https://mint.enbox.id'],
              units: [
                { unit: STORAGE_UNIT_1GB_1YR, bytes: 1024 ** 3, durationSeconds: 31_536_000 },
                { unit: STORAGE_UNIT_50MB_1YR, bytes: 50 * 1024 * 1024, durationSeconds: 31_536_000 },
              ],
            },
          }),
          { status: 200 },
        );
      }
      if (url === 'https://cf-west.dwn.enbox.id/info') {
        return new Response(
          JSON.stringify({
            registrationRequirements: ['blind-token-v1'],
            blindToken: {
              audience: 'dwn-cf-west',
              issuerUrls: ['https://mint.enbox.id'],
              units: [
                { unit: STORAGE_UNIT_1GB_1YR, bytes: 1024 ** 3, durationSeconds: 31_536_000 },
                { unit: STORAGE_UNIT_50MB_1YR, bytes: 50 * 1024 * 1024, durationSeconds: 31_536_000 },
              ],
            },
          }),
          { status: 200 },
        );
      }
      return new Response('not found', { status: 404 });
    });

    const result = await claimAndApplyStarterStorageForExistingWallet(agent, {
      handoffToken: 'existing12345678',
      ownerDid: 'did:dht:owner-existing',
      dwnEndpoints: ['https://cf-east.dwn.enbox.id', 'https://cf-west.dwn.enbox.id'],
      fetchFn: fetchMock as unknown as typeof fetch,
    });

    expect(result.confirmed).toBe(true);
    expect(events).toEqual(['POST /claim', 'importDwnStorageTokens', 'POST /confirm']);
    expect(importDwnStorageTokens).toHaveBeenCalledWith(agent, expect.objectContaining({
      mintUrl: 'https://mint.enbox.id',
      tokens: sample4Tokens,
    }));
    expect(result.applied.appliedOwner).toHaveLength(2);
    expect(result.applied.appliedAgent).toHaveLength(2);
    expect(redeemStorageTokenForDid).toHaveBeenCalledWith(agent, expect.objectContaining({
      did: 'did:dht:owner-existing',
      endpoint: 'https://cf-east.dwn.enbox.id',
      preferredUnit: STORAGE_UNIT_1GB_1YR,
      strictUnit: true,
    }));
    expect(redeemStorageTokenForDid).toHaveBeenCalledWith(agent, expect.objectContaining({
      did: 'did:dht:agent-existing',
      endpoint: 'https://cf-east.dwn.enbox.id',
      preferredUnit: STORAGE_UNIT_50MB_1YR,
      strictUnit: true,
    }));
    expect(refreshIdentityRouting).toHaveBeenCalledWith('did:dht:owner-existing');
    expect(refreshIdentityRouting).toHaveBeenCalledWith('did:dht:agent-existing');
  });

  it('confirmRemoteStarterStorage retries once on transient 5xx/network errors and fails soft after durable import', async () => {
    let attempts = 0;
    const transientFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      attempts += 1;
      expect(init?.method).toBe('POST');
      expect(init?.body).toBe('{}');
      if (attempts === 1) return new Response('upstream busy', { status: 503 });
      return new Response(JSON.stringify({ ok: true, confirmed: true }), { status: 200 });
    });
    expect(await confirmRemoteStarterStorage('abcdefghijklmnop', transientFetch as unknown as typeof fetch)).toBe(true);
    expect(attempts).toBe(2);

    const networkFailFetch = vi.fn(async () => {
      throw new Error('offline');
    });
    expect(await confirmRemoteStarterStorage('abcdefghijklmnop', networkFailFetch as unknown as typeof fetch)).toBe(false);
    expect(networkFailFetch).toHaveBeenCalledTimes(2);

    const notFoundFetch = vi.fn(async () => new Response('missing', { status: 404 }));
    expect(await confirmRemoteStarterStorage('abcdefghijklmnop', notFoundFetch as unknown as typeof fetch)).toBe(false);
    expect(notFoundFetch).toHaveBeenCalledTimes(1);
  });

  it('does NOT call /confirm when durable vault import fails, and DOES call /confirm when West lease fails after East succeeds', async () => {
    const agent = {
      agentDid: { uri: 'did:dht:agent-confirm-test' },
      sync: { refreshIdentityRouting: vi.fn(async () => {}) },
    } as any;

    const confirmCalls: string[] = [];
    const makeFetch = () => vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/claim') && init?.method === 'POST') {
        return new Response(JSON.stringify({ mintUrl: 'https://mint.enbox.id', tokens: sample4Tokens }), { status: 200 });
      }
      if (url.endsWith('/confirm') && init?.method === 'POST') {
        confirmCalls.push(url);
        return new Response(JSON.stringify({ ok: true, confirmed: true }), { status: 200 });
      }
      if (url === 'https://cf-east.dwn.enbox.id/info' || url === 'https://cf-west.dwn.enbox.id/info') {
        const aud = url.includes('west') ? 'dwn-cf-west' : 'dwn-cf-east';
        return new Response(JSON.stringify({
          registrationRequirements: ['blind-token-v1'],
          blindToken: {
            audience: aud,
            issuerUrls: ['https://mint.enbox.id'],
            units: [
              { unit: STORAGE_UNIT_1GB_1YR, bytes: 1024 ** 3, durationSeconds: 31_536_000 },
              { unit: STORAGE_UNIT_50MB_1YR, bytes: 50 * 1024 * 1024, durationSeconds: 31_536_000 },
            ],
          },
        }), { status: 200 });
      }
      return new Response('missing', { status: 404 });
    });

    // 1. Vault import throws -> /confirm MUST NOT be called.
    vi.mocked(importDwnStorageTokens).mockRejectedValueOnce(new Error('IndexedDB write failed'));
    await expect(claimAndApplyStarterStorageForExistingWallet(agent, {
      handoffToken: 'failvault1234567',
      ownerDid: 'did:dht:owner-confirm',
      dwnEndpoints: ['https://cf-east.dwn.enbox.id', 'https://cf-west.dwn.enbox.id'],
      fetchFn: makeFetch() as unknown as typeof fetch,
    })).rejects.toThrow('IndexedDB write failed');
    expect(confirmCalls).toEqual([]);
    expect(redeemStorageTokenForDid).not.toHaveBeenCalled();

    // 2. Vault import succeeds, East succeeds, West fails -> /confirm IS called and West error is surfaced.
    vi.mocked(redeemStorageTokenForDid).mockImplementation(async (_a, params) => {
      if (params.endpoint === 'https://cf-west.dwn.enbox.id') {
        throw new Error('West node 503');
      }
      return {
        registration: { success: true, grantedBytes: params.preferredUnit === STORAGE_UNIT_50MB_1YR ? 50 * 1024 * 1024 : 1024 ** 3 },
        unit: params.preferredUnit ?? STORAGE_UNIT_1GB_1YR,
        grantedBytes: params.preferredUnit === STORAGE_UNIT_50MB_1YR ? 50 * 1024 * 1024 : 1024 ** 3,
        durationSeconds: 31_536_000,
      };
    });
    const partial = await claimAndApplyStarterStorageForExistingWallet(agent, {
      handoffToken: 'westfail12345678',
      ownerDid: 'did:dht:owner-confirm',
      dwnEndpoints: ['https://cf-east.dwn.enbox.id', 'https://cf-west.dwn.enbox.id'],
      fetchFn: makeFetch() as unknown as typeof fetch,
    });
    expect(confirmCalls).toEqual(['https://private-api.briand.app/api/onboarding/storage-handoff/westfail12345678/confirm']);
    expect(partial.confirmed).toBe(true);
    expect(partial.applied.appliedOwner.map((e) => e.endpoint)).toEqual(['https://cf-east.dwn.enbox.id']);
    expect(partial.applied.errors.some((e) => e.endpoint === 'https://cf-west.dwn.enbox.id')).toBe(true);
    const warning = formatIncompleteStorageLeaseWarning(partial.applied.errors);
    expect(warning).toMatch(/cf-west\.dwn\.enbox\.id/);
    expect(warning).toMatch(/Settings → Storage/i);
  });

  it('on retry after only the 50 MiB sync lease failed, strictly applies 50 MiB to agentDid and NEVER consumes it for ownerDid', async () => {
    const refreshIdentityRouting = vi.fn(async () => {});
    const agent = {
      agentDid: { uri: 'did:dht:agent-retry-sync' },
      sync: { refreshIdentityRouting },
    } as any;

    // Only the 50 MiB sync token remains for dwn-cf-east (1 GiB was already applied to ownerDid).
    vi.mocked(getVaultSummary).mockResolvedValue({
      mintUrl: 'https://mint.enbox.id',
      serviceTokensByAudience: {
        'dwn-cf-east': {
          audience: 'dwn-cf-east',
          count: 1,
          byUnit: { [STORAGE_UNIT_50MB_1YR]: 1 },
          totalBytes: 50 * 1024 * 1024,
        },
      },
      serviceTokensByUnit: {
        'dwn-cf-east': { [STORAGE_UNIT_50MB_1YR]: 1 },
      },
      totalServiceTokenCount: 1,
      expiredServiceTokenCount: 0,
    });

    const eastDescriptor = {
      audience: 'dwn-cf-east',
      issuerUrls: ['https://mint.enbox.id'],
      units: [
        { unit: STORAGE_UNIT_1GB_1YR, bytes: 1024 ** 3, durationSeconds: 31_536_000 },
        { unit: STORAGE_UNIT_50MB_1YR, bytes: 50 * 1024 * 1024, durationSeconds: 31_536_000 },
      ],
      registrationUrl: 'https://cf-east.dwn.enbox.id/registration',
      quotaUrl: 'https://cf-east.dwn.enbox.id/registration/quota',
    };

    const result = await applyHeldStorageTokensToExistingWallet(agent, {
      ownerDid: 'did:dht:owner-primary',
      dwnEndpoints: ['https://cf-east.dwn.enbox.id'],
      descriptorsByEndpoint: { 'https://cf-east.dwn.enbox.id': eastDescriptor },
    });

    expect(result.errors).toEqual([]);
    expect(result.appliedOwner).toEqual([]);
    expect(result.appliedAgent).toHaveLength(1);
    expect(result.appliedAgent[0]).toMatchObject({
      endpoint: 'https://cf-east.dwn.enbox.id',
      did: 'did:dht:agent-retry-sync',
      unit: STORAGE_UNIT_50MB_1YR,
    });
    expect(redeemStorageTokenForDid).toHaveBeenCalledTimes(1);
    expect(redeemStorageTokenForDid).toHaveBeenCalledWith(agent, expect.objectContaining({
      did: 'did:dht:agent-retry-sync',
      preferredUnit: STORAGE_UNIT_50MB_1YR,
      strictUnit: true,
    }));
    expect(refreshIdentityRouting).toHaveBeenCalledTimes(1);
    expect(refreshIdentityRouting).toHaveBeenCalledWith('did:dht:agent-retry-sync');
  });

  it('never applies 1 GiB primary tokens to agentDid even if ownerDid equals agentDid, and resumes pending agent sync registrations strictly with 50 MiB', async () => {
    const agent = {
      agentDid: { uri: 'did:dht:agent-only' },
      sync: { refreshIdentityRouting: vi.fn(async () => {}) },
    } as any;

    vi.mocked(getReusablePendingRegistrationEndpoints).mockImplementation(async (_a, did) =>
      did === 'did:dht:agent-only' ? new Set(['https://cf-east.dwn.enbox.id']) : new Set(),
    );

    const eastDescriptor = {
      audience: 'dwn-cf-east',
      issuerUrls: ['https://mint.enbox.id'],
      units: [
        { unit: STORAGE_UNIT_1GB_1YR, bytes: 1024 ** 3, durationSeconds: 31_536_000 },
        { unit: STORAGE_UNIT_50MB_1YR, bytes: 50 * 1024 * 1024, durationSeconds: 31_536_000 },
      ],
      registrationUrl: 'https://cf-east.dwn.enbox.id/registration',
      quotaUrl: 'https://cf-east.dwn.enbox.id/registration/quota',
    };

    const result = await applyHeldStorageTokensToExistingWallet(agent, {
      ownerDid: 'did:dht:agent-only',
      dwnEndpoints: ['https://cf-east.dwn.enbox.id'],
      descriptorsByEndpoint: { 'https://cf-east.dwn.enbox.id': eastDescriptor },
    });

    expect(result.appliedOwner).toEqual([]);
    expect(result.appliedAgent).toHaveLength(1);
    expect(redeemStorageTokenForDid).not.toHaveBeenCalled();
    expect(ensureRegistrationForDids).toHaveBeenCalledWith(
      agent,
      ['https://cf-east.dwn.enbox.id'],
      ['did:dht:agent-only'],
      expect.objectContaining({
        preferredStorageUnit: STORAGE_UNIT_50MB_1YR,
        strictStorageUnit: true,
      }),
    );
  });

  it('allows validateStarterInviteCode to resume a matching prepared blind batch when /v1/invites/info would report valid:false / remainingUses:0', async () => {
    const descriptors = {
      'https://cf-east.dwn.enbox.id': {
        audience: 'dwn-cf-east',
        issuerUrls: ['https://mint.enbox.id'],
        units: [{ unit: STORAGE_UNIT_1GB_1YR, bytes: 1024 ** 3, durationSeconds: 31_536_000 }],
        registrationUrl: 'https://cf-east.dwn.enbox.id/registration',
        quotaUrl: 'https://cf-east.dwn.enbox.id/registration/quota',
      },
      'https://cf-west.dwn.enbox.id': {
        audience: 'dwn-cf-west',
        issuerUrls: ['https://mint.enbox.id'],
        units: [{ unit: STORAGE_UNIT_1GB_1YR, bytes: 1024 ** 3, durationSeconds: 31_536_000 }],
        registrationUrl: 'https://cf-west.dwn.enbox.id/registration',
        quotaUrl: 'https://cf-west.dwn.enbox.id/registration/quota',
      },
    };
    const fakeAgent = { agentDid: { uri: 'did:dht:agent' }, secrets: { get: vi.fn(), put: vi.fn() } } as any;
    vi.mocked(getPendingInviteRedemption).mockResolvedValueOnce({
      inviteCodeHash: 'hash-resume',
      mintUrl: 'https://mint.enbox.id',
      grants: sample4Grants,
      template: 'dwn-storage-1gb-1yr',
      createdAt: new Date().toISOString(),
      attemptedAt: new Date().toISOString(),
      states: [{ kid: 'dwn-cf-east:storage-1gb-1yr:2026-Q4', preparedMsg: 'a', blindedMsg: 'b', inv: 'c' }],
    });

    const exhaustedFetch = vi.fn(async () =>
      new Response(JSON.stringify({ valid: false, template: null, grants: [], remainingUses: 0, expiresAt: null }), { status: 200 }),
    );

    const validated = await validateStarterInviteCode({
      inviteCode: 'ENBOX-DROPPED-200',
      blindDescriptors: descriptors,
      agent: fakeAgent,
      fetchFn: exhaustedFetch as unknown as typeof fetch,
    });
    expect(validated.preview.valid).toBe(true);
    expect(validated.preview.resumable).toBe(true);
    expect(isMatchingValidInvitePreview(validated.preview, 'ENBOX-DROPPED-200', { blindDescriptors: descriptors })).toBe(true);
    expect(exhaustedFetch).not.toHaveBeenCalled();

    // Unrelated exhausted code (no matching prepared batch) is still rejected!
    await expect(
      validateStarterInviteCode({
        inviteCode: 'ENBOX-OTHER-EXHAUSTED',
        blindDescriptors: descriptors,
        agent: fakeAgent,
        fetchFn: exhaustedFetch as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/invalid, already used, or expired/i);
  });

  it('validates starter invite codes, rejects non-DWN app invites with calm message, and checks audience coverage', async () => {
    const descriptors = {
      'https://cf-east.dwn.enbox.id': {
        audience: 'dwn-cf-east',
        issuerUrls: ['https://mint.enbox.id'],
        units: [{ unit: STORAGE_UNIT_1GB_1YR, bytes: 1024 ** 3, durationSeconds: 31_536_000 }],
        registrationUrl: 'https://cf-east.dwn.enbox.id/registration',
        quotaUrl: 'https://cf-east.dwn.enbox.id/registration/quota',
      },
      'https://cf-west.dwn.enbox.id': {
        audience: 'dwn-cf-west',
        issuerUrls: ['https://mint.enbox.id'],
        units: [{ unit: STORAGE_UNIT_1GB_1YR, bytes: 1024 ** 3, durationSeconds: 31_536_000 }],
        registrationUrl: 'https://cf-west.dwn.enbox.id/registration',
        quotaUrl: 'https://cf-west.dwn.enbox.id/registration/quota',
      },
    };

    // Non-DWN invite rejected with calm app-agnostic message
    const bundleFetch = vi.fn(async () =>
      new Response(JSON.stringify({
        valid: true,
        template: 'partner-bundle',
        grants: [...sample4Grants, { aud: 'partner-app', unit: 'plan-13w', count: 1 }],
        remainingUses: 1,
        expiresAt: null,
      }), { status: 200 }),
    );
    await expect(
      validateStarterInviteCode({
        inviteCode: 'APP-BUNDLE',
        blindDescriptors: descriptors,
        fetchFn: bundleFetch as unknown as typeof fetch,
      }),
    ).rejects.toThrow(new NonDwnInviteError(['partner-app'], NON_DWN_INVITE_MESSAGE));

    // Missing West coverage rejected
    const partialFetch = vi.fn(async () =>
      new Response(JSON.stringify({
        valid: true,
        template: 'east-only',
        grants: [{ aud: 'dwn-cf-east', unit: STORAGE_UNIT_1GB_1YR, count: 1 }],
        remainingUses: 1,
        expiresAt: null,
      }), { status: 200 }),
    );
    await expect(
      validateStarterInviteCode({
        inviteCode: 'EAST-ONLY',
        blindDescriptors: descriptors,
        fetchFn: partialFetch as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/does not include storage tokens for all selected cloud nodes/i);

    // Matching valid cached preview reused
    const cached = {
      valid: true,
      template: 'dwn-storage-1gb-1yr',
      grants: sample4Grants,
      remainingUses: 1,
      expiresAt: null,
      checkedCode: 'ENBOX-GOOD',
    };
    expect(isMatchingValidInvitePreview(cached, ' ENBOX-GOOD ', { blindDescriptors: descriptors })).toBe(true);
    expect(isMatchingValidInvitePreview(cached, 'ENBOX-OTHER', { blindDescriptors: descriptors })).toBe(false);
  });

  it('persists claimed starter tokens via importDwnStorageTokens before honoring an already-aborted signal', async () => {
    const agent = {
      agentDid: { uri: 'did:dht:agent-abort-tokens' },
      rpc: { getServerInfo: vi.fn() },
      sync: { refreshIdentityRouting: vi.fn(async () => {}) },
    } as never;
    const controller = new AbortController();
    controller.abort(new DOMException('Registration cancelled.', 'AbortError'));

    await expect(applyOnboardingStorageFunding({
      agent,
      dwnEndpoints: ['https://cf-east.dwn.enbox.id'],
      blindEndpoints: ['https://cf-east.dwn.enbox.id'],
      funding: {
        source: 'tokens',
        claim: {
          mintUrl: 'https://mint.enbox.id',
          tokens: sample4Tokens,
        },
      },
      signal: controller.signal,
    })).rejects.toThrow('Registration cancelled.');

    expect(importDwnStorageTokens).toHaveBeenCalledWith(agent, expect.objectContaining({
      tokens: sample4Tokens,
      mintUrl: 'https://mint.enbox.id',
    }));
    expect(ensureRegistrationForDids).not.toHaveBeenCalled();
  });

  it('does NOT abort onboarding when registerAgentDidForOnboarding fails on blind-token nodes, returning a storageLeaseWarning instead', async () => {
    const refreshIdentityRouting = vi.fn(async () => {});
    const agent = {
      agentDid: { uri: 'did:dht:agent-partial-fail' },
      rpc: { getServerInfo: vi.fn() },
      sync: { refreshIdentityRouting },
    } as any;

    // Simulate East 50 MiB OK / West 50 MiB failure with structured DwnRegistrationError-like cause.
    vi.mocked(getVaultSummary).mockResolvedValueOnce({
      mintUrl: 'https://mint.enbox.id',
      serviceTokensByAudience: {
        'dwn-cf-east': { audience: 'dwn-cf-east', count: 2, byUnit: { 'storage-1gb-1yr': 1, 'storage-50mb-1yr': 1 }, totalBytes: 1024 ** 3 + 50 * 1024 * 1024 },
        'dwn-cf-west': { audience: 'dwn-cf-west', count: 2, byUnit: { 'storage-1gb-1yr': 1, 'storage-50mb-1yr': 1 }, totalBytes: 1024 ** 3 + 50 * 1024 * 1024 },
      },
      serviceTokensByUnit: {
        'dwn-cf-east': { 'storage-1gb-1yr': 1, 'storage-50mb-1yr': 1 },
        'dwn-cf-west': { 'storage-1gb-1yr': 1, 'storage-50mb-1yr': 1 },
      },
      totalServiceTokenCount: 4,
      expiredServiceTokenCount: 0,
    });
    const partialErr = Object.assign(
      new Error('Unable to register every requested tenant; failed: did:dht:agent-partial-fail with https://cf-west.dwn.enbox.id.'),
      {
        cause: {
          failedRegistrations: [{ did: 'did:dht:agent-partial-fail', endpoint: 'https://cf-west.dwn.enbox.id' }],
          failures: [new Error('West 503')],
        },
      },
    );
    vi.mocked(ensureRegistrationForDids).mockRejectedValueOnce(partialErr);

    const result = await applyOnboardingStorageFunding({
      agent,
      dwnEndpoints: ['https://cf-east.dwn.enbox.id', 'https://cf-west.dwn.enbox.id'],
      blindEndpoints: ['https://cf-east.dwn.enbox.id', 'https://cf-west.dwn.enbox.id'],
      funding: {
        source: 'tokens',
        claim: { mintUrl: 'https://mint.enbox.id', tokens: sample4Tokens },
      },
      serverInfoByEndpoint: {
        'https://cf-east.dwn.enbox.id': { registrationRequirements: ['blind-token-v1'], blindToken: { audience: 'dwn-cf-east' } } as any,
        'https://cf-west.dwn.enbox.id': { registrationRequirements: ['blind-token-v1'], blindToken: { audience: 'dwn-cf-west' } } as any,
      },
    });

    expect(importDwnStorageTokens).toHaveBeenCalledTimes(1);
    expect(refreshIdentityRouting).toHaveBeenCalledWith('did:dht:agent-partial-fail');
    expect(result.agentRegistrationErrors).toHaveLength(1);
    expect(result.agentRegistrationErrors[0]?.endpoint).toBe('https://cf-west.dwn.enbox.id');
    expect(result.storageLeaseWarning).toMatch(/cf-west\.dwn\.enbox\.id/);
    expect(result.storageLeaseWarning).toMatch(/Settings → Storage/i);
  });

  it('rejects 50 MiB-only invites for primary profiles in validateStarterInviteCode', async () => {
    const descriptors = {
      'https://cf-east.dwn.enbox.id': {
        audience: 'dwn-cf-east',
        issuerUrls: ['https://mint.enbox.id'],
        units: [
          { unit: STORAGE_UNIT_1GB_1YR, bytes: 1024 ** 3, durationSeconds: 31_536_000 },
          { unit: STORAGE_UNIT_50MB_1YR, bytes: 50 * 1024 * 1024, durationSeconds: 31_536_000 },
        ],
        registrationUrl: 'https://cf-east.dwn.enbox.id/registration',
        quotaUrl: 'https://cf-east.dwn.enbox.id/registration/quota',
      },
    };
    const syncOnlyFetch = vi.fn(async () =>
      new Response(JSON.stringify({
        valid: true,
        template: 'sync-only',
        grants: [{ aud: 'dwn-cf-east', unit: STORAGE_UNIT_50MB_1YR, count: 1 }],
        remainingUses: 1,
        expiresAt: null,
      }), { status: 200 }),
    );
    await expect(
      validateStarterInviteCode({
        inviteCode: 'SYNC-ONLY-CODE',
        blindDescriptors: descriptors,
        fetchFn: syncOnlyFetch as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/does not include storage tokens for all selected cloud nodes/i);
  });

  it('supports separate owner dwnEndpoints and agentDwnEndpoints without registering ownerDid on agent-only nodes', async () => {
    const refreshIdentityRouting = vi.fn(async () => {});
    const agent = {
      agentDid: { uri: 'did:dht:agent-separate' },
      sync: { refreshIdentityRouting },
    } as any;

    vi.mocked(getVaultSummary).mockResolvedValue({
      mintUrl: 'https://mint.enbox.id',
      serviceTokensByAudience: {
        'dwn-cf-east': {
          audience: 'dwn-cf-east',
          count: 2,
          byUnit: { [STORAGE_UNIT_1GB_1YR]: 1, [STORAGE_UNIT_50MB_1YR]: 1 },
          totalBytes: 1024 ** 3 + 50 * 1024 * 1024,
        },
      },
      serviceTokensByUnit: {
        'dwn-cf-east': { [STORAGE_UNIT_1GB_1YR]: 1, [STORAGE_UNIT_50MB_1YR]: 1 },
      },
      totalServiceTokenCount: 2,
      expiredServiceTokenCount: 0,
    });

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === 'https://custom.dwn.example/info') {
        return new Response(JSON.stringify({ registrationRequirements: [] }), { status: 200 });
      }
      if (url === 'https://cf-east.dwn.enbox.id/info') {
        return new Response(JSON.stringify({
          registrationRequirements: ['blind-token-v1'],
          blindToken: {
            audience: 'dwn-cf-east',
            issuerUrls: ['https://mint.enbox.id'],
            units: [
              { unit: STORAGE_UNIT_1GB_1YR, bytes: 1024 ** 3, durationSeconds: 31_536_000 },
              { unit: STORAGE_UNIT_50MB_1YR, bytes: 50 * 1024 * 1024, durationSeconds: 31_536_000 },
            ],
          },
        }), { status: 200 });
      }
      return new Response('missing', { status: 404 });
    });

    const result = await applyHeldStorageTokensToExistingWallet(agent, {
      ownerDid: 'did:dht:owner-custom-node',
      dwnEndpoints: ['https://custom.dwn.example'],
      agentDwnEndpoints: ['https://cf-east.dwn.enbox.id'],
      fetchFn: fetchMock as unknown as typeof fetch,
    });

    expect(result.errors).toEqual([]);
    expect(result.appliedOwner).toEqual([]);
    expect(result.appliedAgent).toHaveLength(1);
    expect(result.appliedAgent[0]).toMatchObject({
      endpoint: 'https://cf-east.dwn.enbox.id',
      did: 'did:dht:agent-separate',
      unit: STORAGE_UNIT_50MB_1YR,
    });
    expect(redeemStorageTokenForDid).toHaveBeenCalledTimes(1);
    expect(redeemStorageTokenForDid).toHaveBeenCalledWith(agent, expect.objectContaining({
      did: 'did:dht:agent-separate',
      endpoint: 'https://cf-east.dwn.enbox.id',
      preferredUnit: STORAGE_UNIT_50MB_1YR,
      strictUnit: true,
    }));
  });

  it('rejects untrusted mintUrl in parseStarterClaimPayload, opener probe/claim, and remote probe', async () => {
    expect(() =>
      parseStarterClaimPayload({
        mintUrl: 'https://evil-mint.example',
        tokens: sample4Tokens,
      }),
    ).toThrow(/Untrusted storage mint URL/i);

    const untrustedOpener = {
      postMessage: vi.fn((payload: { requestId: string; type: string }) => {
        if (payload.type === 'enbox:check-starter-storage') {
          window.dispatchEvent(
            new MessageEvent('message', {
              origin: 'https://evil.example',
              source: window.opener,
              data: {
                type: 'enbox:starter-storage-available',
                requestId: payload.requestId,
                mintUrl: 'https://evil-mint.example',
                grants: sample4Grants,
              },
            }),
          );
        } else if (payload.type === 'enbox:claim-starter-storage') {
          window.dispatchEvent(
            new MessageEvent('message', {
              origin: 'https://evil.example',
              source: window.opener,
              data: {
                type: 'enbox:starter-storage-tokens',
                requestId: payload.requestId,
                mintUrl: 'https://evil-mint.example',
                tokens: sample4Tokens,
              },
            }),
          );
        }
      }),
    };
    Object.defineProperty(window, 'opener', {
      configurable: true,
      writable: true,
      value: untrustedOpener,
    });

    expect(await probeOpenerStarterStorage('https://evil.example', 2, 500)).toBeNull();
    await expect(claimOpenerStarterStorage('https://evil.example', 2, 500)).rejects.toThrow(/Untrusted storage mint URL/i);

    const badRemoteFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          available: true,
          claimed: false,
          mintUrl: 'https://evil-mint.example',
          tokenCount: 4,
          grants: sample4Grants,
        }),
        { status: 200 },
      ),
    );
    expect(await probeRemoteStarterStorage('abcdefghijklmnop', badRemoteFetch as unknown as typeof fetch)).toBeNull();

    // Caps imported handoff payload at 32 tokens and deduplicates identical tokens.
    expect(() =>
      parseStarterClaimPayload({
        mintUrl: 'https://mint.enbox.id',
        tokens: Array.from({ length: 33 }, () => sample4Tokens[0]!),
      }),
    ).toThrow(/too many storage tokens/i);

    const dedupedPayload = parseStarterClaimPayload({
      mintUrl: 'https://mint.enbox.id',
      tokens: [sample4Tokens[0]!, sample4Tokens[0]!, sample4Tokens[1]!],
    });
    expect(dedupedPayload.tokens).toEqual([sample4Tokens[0]!, sample4Tokens[1]!]);

    // Rejects non-canonical base64url encoded origin suffix in handoff token.
    // "https://api.briand.app" canonical base64url ends in 'A'; 'B' has a non-zero trailing bit.
    expect(parseStarterHandoffToken('abcdefghijklmnop.aHR0cHM6Ly9hcGkuYnJpYW5kLmFwcB')).toBeNull();
  });
});
