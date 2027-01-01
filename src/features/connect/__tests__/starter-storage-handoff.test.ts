import { describe, it, expect, vi, afterEach } from 'vitest';

import {
  applyOnboardingStorageFunding,
  claimOpenerStarterCredits,
  claimRemoteStarterCredits,
  computeInitialStorageBlocks,
  detectBlindTokenEndpoints,
  isMatchingValidInvitePreview,
  parseStarterHandoffToken,
  probeOpenerStarterCredits,
  probeRemoteStarterCredits,
  registerAgentDidForOnboarding,
  validateStarterInviteCode,
} from '../starter-storage-handoff';
import { ensureRegistrationForDids } from '@/enbox/registration';
import { importMintCredits } from '@/enbox/blind-token-vault';

vi.mock('@/enbox/registration', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/enbox/registration')>(),
  ensureRegistrationForDids: vi.fn(async () => {}),
}));

vi.mock('@/enbox/blind-token-vault', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/enbox/blind-token-vault')>(),
  importMintCredits: vi.fn(async () => ({ addedCredits: 2 })),
  claimAndStoreInvite: vi.fn(async () => ({
    addedCredits: 2,
    tokens: [],
    summary: {
      mintUrl: 'https://mint.enbox.id', totalCredits: 2, mintTokenCount: 2,
      expiredMintTokenCount: 0, denominations: [], serviceTokenCounts: {}, totalServiceTokenCount: 0,
    },
  })),
}));

describe('starter-storage-handoff', () => {
  const originalOpener = window.opener;

  afterEach(() => {
    Object.defineProperty(window, 'opener', {
      configurable: true,
      writable: true,
      value: originalOpener,
    });
    vi.restoreAllMocks();
  });

  it('computes initial storage blocks per endpoint bounded to starter limits', () => {
    expect(computeInitialStorageBlocks(20, 2)).toBe(10);
    expect(computeInitialStorageBlocks(40, 2)).toBe(10);
    expect(computeInitialStorageBlocks(4, 2)).toBe(2);
    expect(computeInitialStorageBlocks(1, 2)).toBe(1);
    expect(computeInitialStorageBlocks(0, 2)).toBe(1);
    expect(computeInitialStorageBlocks(20, 0)).toBe(1);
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
              units: [{ unit: 'storage-50mb-1yr', bytes: 50 * 1024 * 1024, durationSeconds: 31536000 }],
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

  it('probes opener for starter storage credits and ignores untrusted origins', async () => {
    const postMessage = vi.fn((payload: { requestId: string }, targetOrigin: string) => {
      expect(targetOrigin).toBe('https://briand.app');
      // Wrong origin should be ignored
      window.dispatchEvent(
        new MessageEvent('message', {
          origin: 'https://evil.example',
          source: window.opener,
          data: {
            type: 'enbox:starter-storage-credits-available',
            requestId: payload.requestId,
            credits: 99,
            blocksPerEndpoint: 99,
            storageMbPerNode: 9999,
          },
        }),
      );
      // Matching origin should resolve
      window.dispatchEvent(
        new MessageEvent('message', {
          origin: 'https://briand.app',
          source: window.opener,
          data: {
            type: 'enbox:starter-storage-credits-available',
            requestId: payload.requestId,
            credits: 20,
            blocksPerEndpoint: 10,
            storageMbPerNode: 500,
          },
        }),
      );
    });

    Object.defineProperty(window, 'opener', {
      configurable: true,
      writable: true,
      value: { postMessage },
    });

    const availability = await probeOpenerStarterCredits('https://briand.app', 2, 500);
    expect(availability).toEqual({
      credits: 20,
      blocksPerEndpoint: 10,
      storageMbPerNode: 500,
    });
  });

  it('claims aud=mint tokens from opener and surfaces opener errors', async () => {
    const postMessage = vi.fn((payload: { requestId: string }, targetOrigin: string) => {
      expect(targetOrigin).toBe('https://briand.app');
      window.dispatchEvent(
        new MessageEvent('message', {
          origin: 'https://briand.app',
          source: window.opener,
          data: {
            type: 'enbox:starter-storage-credits',
            requestId: payload.requestId,
            mintUrl: 'https://mint.enbox.id',
            blocksPerEndpoint: 10,
            tokens: [
              // Invalid aud should be filtered out
              { kid: 'dwn-cf-east:storage-50mb-1yr:2026-Q4', msg: 'bad', sig: 'sig0' },
              // Valid aud=mint tokens
              { kid: 'mint:c16:2026-Q4', msg: 'm16', sig: 'sig16' },
              { kid: 'mint:c4:2026-Q4', msg: 'm4', sig: 'sig4' },
            ],
          },
        }),
      );
    });

    Object.defineProperty(window, 'opener', {
      configurable: true,
      writable: true,
      value: { postMessage },
    });

    const claimed = await claimOpenerStarterCredits('https://briand.app', 2, 500);
    expect(claimed).toEqual({
      mintUrl: 'https://mint.enbox.id',
      blocksPerEndpoint: 10,
      tokens: [
        { kid: 'mint:c16:2026-Q4', msg: 'm16', sig: 'sig16' },
        { kid: 'mint:c4:2026-Q4', msg: 'm4', sig: 'sig4' },
      ],
    });

    // Error response
    postMessage.mockImplementationOnce((payload: { requestId: string }) => {
      window.dispatchEvent(
        new MessageEvent('message', {
          origin: 'https://briand.app',
          source: window.opener,
          data: {
            type: 'enbox:starter-storage-credits-error',
            requestId: payload.requestId,
            error: 'Invite already spent',
          },
        }),
      );
    });

    await expect(claimOpenerStarterCredits('https://briand.app', 2, 500)).rejects.toThrow(
      'Invite already spent',
    );
  });

  it('registers agentDid with 1 starter block on multi-block blind invites and reserves remainder for identity', async () => {
    const refreshIdentityRouting = vi.fn(async () => {});
    const agent = {
      agentDid: { uri: 'did:dht:agent123' },
      rpc: { getServerInfo: vi.fn() },
      sync: { refreshIdentityRouting },
    } as any;

    const remainingBlocks = await registerAgentDidForOnboarding({
      agent,
      dwnEndpoints: ['https://cf-east.dwn.enbox.id', 'https://cf-west.dwn.enbox.id'],
      blindEndpointsCount: 2,
      totalBlocksPerEndpoint: 10,
    });

    expect(ensureRegistrationForDids).toHaveBeenCalledWith(
      agent,
      ['https://cf-east.dwn.enbox.id', 'https://cf-west.dwn.enbox.id'],
      ['did:dht:agent123'],
      { storageBlocksPerEndpoint: 1 },
    );
    expect(refreshIdentityRouting).toHaveBeenCalledWith('did:dht:agent123');
    expect(remainingBlocks).toBe(9);
  });

  it('skips agentDid registration on 1-block blind invites and registers directly on legacy nodes', async () => {
    vi.mocked(ensureRegistrationForDids).mockClear();
    const refreshIdentityRouting = vi.fn(async () => {});
    const agent = {
      agentDid: { uri: 'did:dht:agent456' },
      rpc: { getServerInfo: vi.fn() },
      sync: { refreshIdentityRouting },
    } as any;

    const minBlocks = await registerAgentDidForOnboarding({
      agent,
      dwnEndpoints: ['https://cf-east.dwn.enbox.id', 'https://cf-west.dwn.enbox.id'],
      blindEndpointsCount: 2,
      totalBlocksPerEndpoint: 1,
    });
    expect(ensureRegistrationForDids).not.toHaveBeenCalled();
    expect(refreshIdentityRouting).not.toHaveBeenCalled();
    expect(minBlocks).toBe(1);

    const legacyResult = await registerAgentDidForOnboarding({
      agent,
      dwnEndpoints: ['https://enbox-dwn.fly.dev'],
      blindEndpointsCount: 0,
    });
    expect(ensureRegistrationForDids).toHaveBeenCalledWith(
      agent,
      ['https://enbox-dwn.fly.dev'],
      ['did:dht:agent456'],
    );
    expect(refreshIdentityRouting).toHaveBeenCalledWith('did:dht:agent456');
    expect(legacyResult).toBeUndefined();
  });

  it('registers agentDid on free endpoints during mixed paid+free 1-block onboarding (including stripped serverInfo)', async () => {
    vi.mocked(ensureRegistrationForDids).mockClear();
    const refreshIdentityRouting = vi.fn(async () => {});
    const agent = {
      agentDid: { uri: 'did:dht:agent789' },
      rpc: { getServerInfo: vi.fn() },
      sync: { refreshIdentityRouting },
    } as any;

    const remaining = await registerAgentDidForOnboarding({
      agent,
      dwnEndpoints: ['https://cf-east.dwn.enbox.id', 'https://dev.dwn.enbox.id'],
      blindEndpointsCount: 1,
      blindEndpoints: ['https://cf-east.dwn.enbox.id'],
      totalBlocksPerEndpoint: 1,
    });
    expect(ensureRegistrationForDids).toHaveBeenCalledWith(agent, ['https://dev.dwn.enbox.id'], ['did:dht:agent789']);
    expect(remaining).toBe(1);

    vi.mocked(ensureRegistrationForDids).mockClear();
    await registerAgentDidForOnboarding({
      agent,
      dwnEndpoints: ['https://cf-east.dwn.enbox.id', 'https://dev.dwn.enbox.id'],
      blindEndpointsCount: 1,
      totalBlocksPerEndpoint: 1,
      serverInfoByEndpoint: {
        'https://cf-east.dwn.enbox.id': { registrationRequirements: ['blind-token-v1'] } as any,
        'https://dev.dwn.enbox.id': { registrationRequirements: ['proof-of-work-sha256-v0'] } as any,
      },
    });
    expect(ensureRegistrationForDids).toHaveBeenCalledTimes(1);
    expect(ensureRegistrationForDids).toHaveBeenCalledWith(
      agent,
      ['https://dev.dwn.enbox.id'],
      ['did:dht:agent789'],
      expect.objectContaining({ serverInfoByEndpoint: expect.anything() }),
    );
  });

  it('parses, probes, and claims remote starter storage credit handoff tokens safely', async () => {
    expect(parseStarterHandoffToken('abcdefghijklmnop')).toEqual({
      handoffId: 'abcdefghijklmnop',
      apiBase: 'https://api.briand.app',
    });

    const privateEncoded = 'aHR0cHM6Ly9wcml2YXRlLWFwaS5icmlhbmQuYXBw'; // https://private-api.briand.app
    expect(parseStarterHandoffToken(`abcdefghijklmnop.${privateEncoded}`)).toEqual({
      handoffId: 'abcdefghijklmnop',
      apiBase: 'https://private-api.briand.app',
    });

    const localEncoded = 'aHR0cDovLzEyNy4wLjAuMTo4Nzg3'; // http://127.0.0.1:8787
    expect(parseStarterHandoffToken(`abcdefghijklmnop.${localEncoded}`)).toEqual({
      handoffId: 'abcdefghijklmnop',
      apiBase: 'http://127.0.0.1:8787',
    });

    const evilEncoded = 'aHR0cHM6Ly9ldmlsLmV4YW1wbGU'; // https://evil.example
    expect(parseStarterHandoffToken(`abcdefghijklmnop.${evilEncoded}`)).toBeNull();
    expect(parseStarterHandoffToken('bad')).toBeNull();

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === 'https://api.briand.app/api/onboarding/storage-handoff/abcdefghijklmnop' && (!init?.method || init.method === 'GET')) {
        return new Response(
          JSON.stringify({
            available: true,
            claimed: false,
            credits: 4,
            blocksPerEndpoint: 2,
            storageMbPerNode: 100,
            expiresAt: '2026-12-01T00:00:00.000Z',
          }),
          { status: 200 },
        );
      }
      if (url === 'https://api.briand.app/api/onboarding/storage-handoff/abcdefghijklmnop/claim' && init?.method === 'POST') {
        return new Response(
          JSON.stringify({
            mintUrl: 'https://mint.enbox.id',
            blocksPerEndpoint: 2,
            tokens: [
              { kid: 'mint:c16:2026-Q4', msg: 'm1', sig: 's1' },
              { kid: 'gateway:bad', msg: 'm2', sig: 's2' },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response('Not found', { status: 404 });
    });

    const probed = await probeRemoteStarterCredits('abcdefghijklmnop', fetchMock as unknown as typeof fetch);
    expect(probed).toEqual({
      handoffId: 'abcdefghijklmnop',
      apiBase: 'https://api.briand.app',
      credits: 4,
      blocksPerEndpoint: 2,
      storageMbPerNode: 100,
      expiresAt: '2026-12-01T00:00:00.000Z',
    });

    const claimed = await claimRemoteStarterCredits('abcdefghijklmnop', fetchMock as unknown as typeof fetch);
    expect(claimed).toEqual({
      mintUrl: 'https://mint.enbox.id',
      blocksPerEndpoint: 2,
      tokens: [{ kid: 'mint:c16:2026-Q4', msg: 'm1', sig: 's1' }],
    });

    const privateFetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (
        url === 'https://private-api.briand.app/api/onboarding/storage-handoff/abcdefghijklmnop'
        && (!init?.method || init.method === 'GET')
      ) {
        return new Response(
          JSON.stringify({
            available: true,
            claimed: false,
            credits: 4,
            blocksPerEndpoint: 2,
            storageMbPerNode: 100,
            expiresAt: '2026-12-01T00:00:00.000Z',
          }),
          { status: 200 },
        );
      }
      if (
        url === 'https://private-api.briand.app/api/onboarding/storage-handoff/abcdefghijklmnop/claim'
        && init?.method === 'POST'
      ) {
        return new Response(
          JSON.stringify({
            mintUrl: 'https://mint.enbox.id',
            blocksPerEndpoint: 2,
            tokens: [{ kid: 'mint:c16:2026-Q4', msg: 'm3', sig: 's3' }],
          }),
          { status: 200 },
        );
      }
      return new Response('Not found', { status: 404 });
    });

    const privateToken = `abcdefghijklmnop.${privateEncoded}`;
    expect(await probeRemoteStarterCredits(privateToken, privateFetchMock as unknown as typeof fetch)).toEqual({
      handoffId: 'abcdefghijklmnop',
      apiBase: 'https://private-api.briand.app',
      credits: 4,
      blocksPerEndpoint: 2,
      storageMbPerNode: 100,
      expiresAt: '2026-12-01T00:00:00.000Z',
    });
    expect(await claimRemoteStarterCredits(privateToken, privateFetchMock as unknown as typeof fetch)).toEqual({
      mintUrl: 'https://mint.enbox.id',
      blocksPerEndpoint: 2,
      tokens: [{ kid: 'mint:c16:2026-Q4', msg: 'm3', sig: 's3' }],
    });
  });

  it('validates starter invite codes, reuses sufficient cached previews, and rejects underfunded invites', async () => {
    await expect(
      validateStarterInviteCode({ inviteCode: '   ', blindEndpointsCount: 2 }),
    ).rejects.toThrow(/2 credits minimum/i);

    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ valid: true, credits: 1, remainingUses: 1, expiresAt: null }), { status: 200 }),
    );
    await expect(
      validateStarterInviteCode({
        inviteCode: 'ENBOX-SMALL',
        blindEndpointsCount: 2,
        fetchFn: fetchMock as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/has 1 credit, but 2 are needed/i);

    const cached = { valid: true, credits: 4, remainingUses: 1, expiresAt: null, checkedCode: 'ENBOX-GOOD' };
    const validated = await validateStarterInviteCode({
      inviteCode: ' ENBOX-GOOD ',
      blindEndpointsCount: 2,
      cachedPreview: cached,
      fetchFn: fetchMock as unknown as typeof fetch,
    });
    expect(validated).toEqual({ inviteCode: 'ENBOX-GOOD', preview: cached });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Must NOT reuse a cached preview bound to a different code or missing checkedCode.
    const invalidFetch = vi.fn(async () =>
      new Response(JSON.stringify({ valid: false, credits: 0, remainingUses: 0, expiresAt: null }), { status: 200 }),
    );
    await expect(
      validateStarterInviteCode({
        inviteCode: 'ENBOX-DIFFERENT',
        blindEndpointsCount: 2,
        cachedPreview: cached,
        fetchFn: invalidFetch as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/invalid, already used, or expired/i);
    expect(invalidFetch).toHaveBeenCalledTimes(1);

    const freshFetch = vi.fn(async () =>
      new Response(JSON.stringify({ valid: true, credits: 2, remainingUses: 1, expiresAt: null }), { status: 200 }),
    );
    const freshValidated = await validateStarterInviteCode({
      inviteCode: ' ENBOX-FRESH ',
      blindEndpointsCount: 2,
      cachedPreview: { valid: true, credits: 4, remainingUses: 1, expiresAt: null },
      fetchFn: freshFetch as unknown as typeof fetch,
    });
    expect(freshFetch).toHaveBeenCalledTimes(1);
    expect(freshValidated).toEqual({
      inviteCode: 'ENBOX-FRESH',
      preview: { valid: true, credits: 2, remainingUses: 1, expiresAt: null, checkedCode: 'ENBOX-FRESH' },
    });

    expect(isMatchingValidInvitePreview(cached, ' ENBOX-GOOD ', 2)).toBe(true);
    expect(isMatchingValidInvitePreview(cached, 'ENBOX-OTHER', 2)).toBe(false);
    expect(isMatchingValidInvitePreview(cached, '   ', 2)).toBe(false);
    expect(isMatchingValidInvitePreview({ valid: true, credits: 4, remainingUses: 1, expiresAt: null }, 'ENBOX-GOOD', 2)).toBe(false);
    expect(isMatchingValidInvitePreview(cached, 'ENBOX-GOOD', 5)).toBe(false);
  });

  it('uses tariff-aware creditsPerBlockRound when splitting agent vs primary identity blocks', async () => {
    vi.mocked(ensureRegistrationForDids).mockClear();
    const agent = {
      agentDid: { uri: 'did:dht:agent-tariff' },
      rpc: { getServerInfo: vi.fn() },
      sync: { refreshIdentityRouting: vi.fn(async () => {}) },
    } as never;

    // 2 credits claimed for a single 2-credit-tariff paid endpoint -> 1 block total -> reserves paid credit for primary identity!
    const remainingBlocks = await applyOnboardingStorageFunding({
      agent,
      dwnEndpoints: ['https://expensive.example', 'https://free.example'],
      blindEndpointsCount: 1,
      blindEndpoints: ['https://expensive.example'],
      creditsPerBlockRound: 2,
      funding: { source: 'invite', inviteCode: 'ENBOX-2CR' },
    });

    expect(remainingBlocks).toBe(1);
    expect(ensureRegistrationForDids).toHaveBeenCalledTimes(1);
    expect(ensureRegistrationForDids).toHaveBeenCalledWith(agent, ['https://free.example'], ['did:dht:agent-tariff']);
  });

  it('persists claimed starter tokens via importMintCredits before honoring an already-aborted signal', async () => {
    vi.mocked(ensureRegistrationForDids).mockClear();
    vi.mocked(importMintCredits).mockClear();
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
      blindEndpointsCount: 1,
      blindEndpoints: ['https://cf-east.dwn.enbox.id'],
      funding: {
        source: 'tokens',
        claim: {
          mintUrl: 'https://mint.enbox.id',
          blocksPerEndpoint: 2,
          tokens: [{ kid: 'mint:c16:2026-Q4', msg: 'm1', sig: 's1' }],
        },
      },
      signal: controller.signal,
    })).rejects.toThrow('Registration cancelled.');

    expect(importMintCredits).toHaveBeenCalledWith(agent, {
      tokens: [{ kid: 'mint:c16:2026-Q4', msg: 'm1', sig: 's1' }],
      mintUrl: 'https://mint.enbox.id',
    });
    expect(ensureRegistrationForDids).not.toHaveBeenCalled();
  });
});
