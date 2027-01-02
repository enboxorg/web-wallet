import { describe, expect, it, vi } from 'vitest';
import type { ServerInfo } from '@enbox/dwn-clients';

import {
  BLIND_TOKEN_WITH_TOS_UNSUPPORTED_REASON,
  DEV_DWN_ENDPOINT,
  evaluateStorageNeeds,
  getEndpointBadges,
  parseDwnRegistrationCapabilities,
  probeDwnEndpoint,
  selectPreferredRegistrationMethod,
  sha256Hex,
  validateBlindTokenDescriptor,
} from '../dwn-gate';

const validBlindToken = {
  audience: 'dwn-cf-east',
  issuerUrls: ['https://mint.enbox.id'],
  units: [{ unit: 'storage-1gb-1yr', bytes: 1024 ** 3, durationSeconds: 31_536_000 }],
};

function serverInfo(overrides: Partial<ServerInfo> = {}): ServerInfo {
  return {
    maxFileSize: 1024, registrationRequirements: [], server: '@enbox/dwn-server',
    sdkVersion: '0.5.3', url: 'https://dwn.example', version: '0.1.0', webSocketSupport: true,
    ...overrides,
  };
}

describe('dwn-gate', () => {
  it('parses capabilities, enforces non-credit precedence, and rejects malformed /info', () => {
    expect(parseDwnRegistrationCapabilities(serverInfo()).hasNoAdvertisedRequirements).toBe(true);

    const dual = parseDwnRegistrationCapabilities(serverInfo({
      registrationRequirements: ['blind-token-v1', 'provider-auth-v0'],
      providerAuth: { authorizeUrl: 'https://dwn.example/auth', tokenUrl: 'https://dwn.example/token' },
    }));
    expect(selectPreferredRegistrationMethod(dual)).toBe('provider-auth');
    expect(selectPreferredRegistrationMethod(dual, { preferBlindToken: true })).toBe('blind-token');

    const powDual = parseDwnRegistrationCapabilities(serverInfo({
      registrationRequirements: ['blind-token-v1', 'proof-of-work-sha256-v0'],
    }));
    expect(selectPreferredRegistrationMethod(powDual)).toBe('proof-of-work');

    const emptyRefresh = parseDwnRegistrationCapabilities(serverInfo({
      registrationRequirements: ['provider-auth-v0'],
      providerAuth: { authorizeUrl: 'https://dwn.example/auth', tokenUrl: 'https://dwn.example/token', refreshUrl: '' },
    }));
    expect(emptyRefresh.isSupported).toBe(true);
    expect(emptyRefresh.providerAuth).toEqual({ authorizeUrl: 'https://dwn.example/auth', tokenUrl: 'https://dwn.example/token' });

    expect(parseDwnRegistrationCapabilities(serverInfo({ registrationRequirements: ['terms-of-service'] })).isSupported).toBe(false);
    expect(parseDwnRegistrationCapabilities(serverInfo({ registrationRequirements: ['unknown-v9'] })).isSupported).toBe(false);
    expect(() => parseDwnRegistrationCapabilities({})).toThrow(TypeError);
  });

  it('validates blindToken descriptors strictly and resolves omitted URLs to same-origin defaults', () => {
    const ok = validateBlindTokenDescriptor(validBlindToken, 'https://cf-east.dwn.enbox.id');
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.descriptor.registrationUrl).toBe('https://cf-east.dwn.enbox.id/registration');
      expect(ok.descriptor.quotaUrl).toBe('https://cf-east.dwn.enbox.id/registration/quota');
    }

    for (const bad of [
      undefined,
      { ...validBlindToken, audience: ' ' },
      { ...validBlindToken, issuerUrls: [] },
      { ...validBlindToken, issuerUrls: ['http://evil.example'] },
      { ...validBlindToken, units: [] },
      { ...validBlindToken, units: [{ unit: 'u', bytes: 0, durationSeconds: 10 }] },
      { ...validBlindToken, quotaUrl: 'https://evil.example/registration/quota' },
      { ...validBlindToken, audience: 'dwn-cf-west' },
    ]) {
      expect(validateBlindTokenDescriptor(bad, 'https://cf-east.dwn.enbox.id').ok).toBe(false);
    }
    // Spoofed non-canonical host claiming dwn-cf-east is rejected
    expect(validateBlindTokenDescriptor(validBlindToken, 'https://evil.example').ok).toBe(false);
  });

  it('probes /info and /registration/terms-of-service, rejecting blind-token+ToS and invalid metadata', async () => {
    const hash = await sha256Hex('Terms v1');
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === 'https://pow-tos.example/info') {
        return new Response(JSON.stringify({ registrationRequirements: ['proof-of-work-sha256-v0', 'terms-of-service'] }), { status: 200 });
      }
      if (url === 'https://pow-tos.example/registration/terms-of-service') {
        return new Response('Terms v1', { status: 200 });
      }
      if (url === 'https://blind-tos.example/info') {
        return new Response(JSON.stringify({ registrationRequirements: ['blind-token-v1', 'terms-of-service'], blindToken: validBlindToken }), { status: 200 });
      }
      if (url === 'https://blind-nometa.example/info') {
        return new Response(JSON.stringify({ registrationRequirements: ['blind-token-v1'] }), { status: 200 });
      }
      if (url === 'https://bad-json.example/info') {
        return new Response('<html>oops</html>', { status: 200 });
      }
      return new Response('missing', { status: 503 });
    });

    const powTos = await probeDwnEndpoint('https://pow-tos.example', { fetchFn: fetchMock as unknown as typeof fetch });
    expect(powTos.status).toBe('ready');
    expect(powTos.kind).toBe('proof-of-work');
    expect(powTos.termsHash).toBe(hash);
    expect(getEndpointBadges(powTos).map((b) => b.label)).toEqual(['Free (PoW)', '+ Terms']);

    const blindTos = await probeDwnEndpoint('https://blind-tos.example', { fetchFn: fetchMock as unknown as typeof fetch });
    expect(blindTos.kind).toBe('unsupported');
    expect(blindTos.unsupportedReason).toBe(BLIND_TOKEN_WITH_TOS_UNSUPPORTED_REASON);

    const noMeta = await probeDwnEndpoint('https://blind-nometa.example', { fetchFn: fetchMock as unknown as typeof fetch });
    expect(noMeta.kind).toBe('unsupported');
    expect(noMeta.unsupportedReason).toMatch(/blindToken metadata/i);

    const badJson = await probeDwnEndpoint('https://bad-json.example', { fetchFn: fetchMock as unknown as typeof fetch });
    expect(badJson.kind).toBe('unsupported');

    const down = await probeDwnEndpoint('https://down.example', { fetchFn: fetchMock as unknown as typeof fetch });
    expect(down.status).toBe('unreachable');
  });

  it('treats /info, body-read, and ToS timeouts as unreachable (never unsupported)', async () => {
    const hangingFetch = vi.fn((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_res, rej) => {
        init?.signal?.addEventListener('abort', () => rej(init.signal?.reason ?? new Error('aborted')), { once: true });
      }),
    );

    const infoTimeout = await probeDwnEndpoint('https://hang.example', { fetchFn: hangingFetch as unknown as typeof fetch, timeoutMs: 20 });
    expect(infoTimeout.status).toBe('unreachable');

    const bodyHangFetch = vi.fn((_input: RequestInfo | URL, init?: RequestInit) =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: () => new Promise((_res, rej) => {
          init?.signal?.addEventListener('abort', () => rej(init.signal?.reason ?? new Error('aborted')), { once: true });
        }),
      } as unknown as Response),
    );
    const bodyTimeout = await probeDwnEndpoint('https://hang-body.example', { fetchFn: bodyHangFetch as unknown as typeof fetch, timeoutMs: 20 });
    expect(bodyTimeout.status).toBe('unreachable');

    const tosHangFetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/info')) {
        return Promise.resolve(new Response(JSON.stringify({ registrationRequirements: ['proof-of-work-sha256-v0', 'terms-of-service'] }), { status: 200 }));
      }
      return new Promise<Response>((_res, rej) => {
        init?.signal?.addEventListener('abort', () => rej(init.signal?.reason ?? new Error('aborted')), { once: true });
      });
    });
    const tosTimeout = await probeDwnEndpoint('https://hang-tos.example', { fetchFn: tosHangFetch as unknown as typeof fetch, timeoutMs: 20 });
    expect(tosTimeout.status).toBe('unreachable');
  });

  it('evaluates storage grant needs, enforces canonical host/mint compatibility, and renders clean row badges', () => {
    const east = { ...validBlindToken, registrationUrl: 'https://cf-east.dwn.enbox.id/registration', quotaUrl: 'https://cf-east.dwn.enbox.id/registration/quota' };
    const west = { ...validBlindToken, audience: 'dwn-cf-west', registrationUrl: 'https://cf-west.dwn.enbox.id/registration', quotaUrl: 'https://cf-west.dwn.enbox.id/registration/quota' };
    const other = { ...east, audience: 'dwn-other', issuerUrls: ['https://other-mint.example'] };

    expect(evaluateStorageNeeds(
      ['https://cf-east.dwn.enbox.id', 'https://cf-west.dwn.enbox.id'],
      { 'https://cf-east.dwn.enbox.id': east, 'https://cf-west.dwn.enbox.id': west },
      { totalTokens: 1, byAudience: { 'dwn-cf-east': { 'storage-1gb-1yr': 1 } } },
    )).toEqual({
      totalNeeded: 2,
      coveredCount: 1,
      missingEndpoints: ['https://cf-west.dwn.enbox.id'],
      missingAudiences: ['dwn-cf-west'],
      incompatibleMintMessage: null,
    });

    // 50mb agent tokens must not satisfy primary profile ownerDid storage requirement
    expect(evaluateStorageNeeds(
      ['https://cf-east.dwn.enbox.id'],
      { 'https://cf-east.dwn.enbox.id': east },
      { totalTokens: 1, byAudience: { 'dwn-cf-east': { 'storage-50mb-1yr': 1 } } },
    ).missingAudiences).toEqual(['dwn-cf-east']);

    const incompatible = evaluateStorageNeeds(['https://other.example'], { 'https://other.example': other }, null);
    expect(incompatible.missingEndpoints).toEqual([]);
    expect(incompatible.incompatibleMintMessage).toMatch(/does not accept storage grants from mint\.enbox\.id/i);

    expect(getEndpointBadges({ raw: DEV_DWN_ENDPOINT, normalized: DEV_DWN_ENDPOINT, status: 'ready', kind: 'provider-auth', requiresTermsOfService: false }).map((b) => b.label)).toEqual(['Free']);
    expect(getEndpointBadges({ raw: 'https://other.example', normalized: 'https://other.example', status: 'ready', kind: 'provider-auth', requiresTermsOfService: false }).map((b) => b.label)).toEqual(['Provider sign-in']);
    expect(getEndpointBadges({ raw: 'https://open.example', normalized: 'https://open.example', status: 'ready', kind: 'open', requiresTermsOfService: false }).map((b) => b.label)).toEqual(['No signup method advertised']);
    expect(getEndpointBadges({ raw: 'https://paid.example', normalized: 'https://paid.example', status: 'ready', kind: 'blind-token', requiresTermsOfService: false }).map((b) => b.label)).toEqual(['Invite required']);
    expect(getEndpointBadges({
      raw: 'https://mixed.example', normalized: 'https://mixed.example', status: 'ready', kind: 'proof-of-work',
      requiresTermsOfService: false,
      capabilities: { methods: ['proof-of-work'], requiresTermsOfService: false, hasNoAdvertisedRequirements: false, unknownRequirements: ['future-gate-v2'], isSupported: true },
    }).map((b) => b.label)).toEqual(['Free (PoW)', 'Extra requirements']);
  });
});
