import { describe, expect, it, vi } from 'vitest';
import type { ServerInfo } from '@enbox/dwn-clients';

import {
  BLIND_TOKEN_WITH_TOS_UNSUPPORTED_REASON,
  DEV_DWN_ENDPOINT,
  evaluateStorageTokenNeeds,
  getEndpointBadges,
  isBlindTokenAudienceAllowedForEndpoint,
  parseDwnRegistrationCapabilities,
  probeDwnEndpoint,
  selectPreferredRegistrationMethod,
  sha256Hex,
  validateBlindTokenDescriptor,
} from '../dwn-gate';

const validBlindToken = {
  audience: 'dwn-cf-east',
  issuerUrls: ['https://mint.enbox.id'],
  units: [
    { unit: 'storage-1gb-1yr', bytes: 1024 ** 3, durationSeconds: 31_536_000 },
    { unit: 'storage-50mb-1yr', bytes: 50 * 1024 * 1024, durationSeconds: 31_536_000 },
  ],
};

function serverInfo(overrides: Partial<ServerInfo> = {}): ServerInfo {
  return {
    maxFileSize: 1024, registrationRequirements: [], server: '@enbox/dwn-server',
    sdkVersion: '0.5.3', url: 'https://dwn.example', version: '0.1.0', webSocketSupport: true,
    ...overrides,
  };
}

describe('dwn-gate', () => {
  it('parses capabilities, enforces non-blind precedence, and rejects malformed /info', () => {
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
    ]) {
      expect(validateBlindTokenDescriptor(bad, 'https://cf-east.dwn.enbox.id').ok).toBe(false);
    }
  });

  it('binds known Enbox Cloud DWN audiences to canonical hosts and rejects hostile custom servers', async () => {
    const westBlindToken = { ...validBlindToken, audience: 'dwn-cf-west' };

    // Canonical hosts succeed.
    expect(validateBlindTokenDescriptor(validBlindToken, 'https://cf-east.dwn.enbox.id').ok).toBe(true);
    expect(validateBlindTokenDescriptor(westBlindToken, 'https://cf-west.dwn.enbox.id').ok).toBe(true);

    // Hostile custom server advertising known Enbox Cloud audiences is rejected.
    const hostileEast = validateBlindTokenDescriptor(validBlindToken, 'https://custom-node.example');
    expect(hostileEast.ok).toBe(false);
    if (!hostileEast.ok) {
      expect(hostileEast.reason).toMatch(/not authorized for blind-token audience dwn-cf-east/i);
    }
    expect(validateBlindTokenDescriptor(westBlindToken, 'https://custom-node.example').ok).toBe(false);

    // Cross-region mismatch, subdomain suffix spoofing, and non-default ports are rejected.
    expect(validateBlindTokenDescriptor(validBlindToken, 'https://cf-west.dwn.enbox.id').ok).toBe(false);
    expect(validateBlindTokenDescriptor(westBlindToken, 'https://cf-east.dwn.enbox.id').ok).toBe(false);
    expect(validateBlindTokenDescriptor(validBlindToken, 'https://cf-east.dwn.enbox.id.evil.example').ok).toBe(false);
    expect(validateBlindTokenDescriptor(validBlindToken, 'https://cf-east.dwn.enbox.id:8443').ok).toBe(false);

    // Loopback hosts are allowed ONLY in non-prod dev/test mode, never in prod.
    expect(isBlindTokenAudienceAllowedForEndpoint('dwn-cf-east', 'http://localhost:8787', { allowDevLoopback: true })).toBe(true);
    expect(isBlindTokenAudienceAllowedForEndpoint('dwn-cf-east', 'http://127.0.0.1:8787', { allowDevLoopback: true })).toBe(true);
    expect(isBlindTokenAudienceAllowedForEndpoint('dwn-cf-west', 'http://[::1]:8787', { allowDevLoopback: true })).toBe(true);
    expect(isBlindTokenAudienceAllowedForEndpoint('dwn-cf-east', 'http://localhost:8787', { allowDevLoopback: false })).toBe(false);
    expect(isBlindTokenAudienceAllowedForEndpoint('dwn-cf-east', 'https://localhost:8787', { allowDevLoopback: false })).toBe(false);
    expect(validateBlindTokenDescriptor(validBlindToken, 'http://localhost:8787', { allowDevLoopback: false }).ok).toBe(false);

    // Custom non-Enbox audiences on custom hosts remain allowed.
    expect(validateBlindTokenDescriptor(
      { ...validBlindToken, audience: 'dwn-custom-node' },
      'https://custom-node.example',
    ).ok).toBe(true);

    // probeDwnEndpoint marks a hostile custom server advertising dwn-cf-east as unsupported.
    const hostileFetch = vi.fn(async () =>
      new Response(JSON.stringify({ registrationRequirements: ['blind-token-v1'], blindToken: validBlindToken }), { status: 200 }),
    );
    const probed = await probeDwnEndpoint('https://custom-node.example', { fetchFn: hostileFetch as unknown as typeof fetch });
    expect(probed.status).toBe('ready');
    expect(probed.kind).toBe('unsupported');
    expect(probed.unsupportedReason).toMatch(/not authorized for blind-token audience dwn-cf-east/i);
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

  it('evaluates held typed DWN storage tokens, blocks incompatible mints, and renders clean row badges', () => {
    const east = { ...validBlindToken, registrationUrl: 'https://east.example/registration', quotaUrl: 'https://east.example/registration/quota' };
    const west = { ...validBlindToken, audience: 'dwn-cf-west', registrationUrl: 'https://west.example/registration', quotaUrl: 'https://west.example/registration/quota' };
    const other = { ...east, issuerUrls: ['https://other-mint.example'] };

    // Vault holds 1 east token, missing west token
    expect(evaluateStorageTokenNeeds(['https://east.example', 'https://west.example'], { 'https://east.example': east, 'https://west.example': west }, {
      mintUrl: 'https://mint.enbox.id',
      serviceTokensByUnit: { 'dwn-cf-east': { 'storage-1gb-1yr': 1 } },
    })).toEqual({
      totalEndpoints: 2,
      coveredEndpoints: ['https://east.example'],
      missingEndpoints: ['https://west.example'],
      missingAudiences: ['dwn-cf-west'],
      needsInvite: true,
      incompatibleMintMessage: null,
    });

    // Vault holds 50 MiB sync token on West — MUST NOT satisfy a user profile's 1 GiB storage need!
    expect(evaluateStorageTokenNeeds(['https://east.example', 'https://west.example'], { 'https://east.example': east, 'https://west.example': west }, {
      mintUrl: 'https://mint.enbox.id',
      serviceTokensByUnit: {
        'dwn-cf-east': { 'storage-1gb-1yr': 1 },
        'dwn-cf-west': { 'storage-50mb-1yr': 1 },
      },
    })).toEqual({
      totalEndpoints: 2,
      coveredEndpoints: ['https://east.example'],
      missingEndpoints: ['https://west.example'],
      missingAudiences: ['dwn-cf-west'],
      needsInvite: true,
      incompatibleMintMessage: null,
    });

    // Vault covers both East and West directly when both hold 1 GiB profile tokens
    expect(evaluateStorageTokenNeeds(['https://east.example', 'https://west.example'], { 'https://east.example': east, 'https://west.example': west }, {
      mintUrl: 'https://mint.enbox.id',
      serviceTokensByUnit: {
        'dwn-cf-east': { 'storage-1gb-1yr': 1 },
        'dwn-cf-west': { 'storage-1gb-1yr': 1 },
      },
    })).toEqual({
      totalEndpoints: 2,
      coveredEndpoints: ['https://east.example', 'https://west.example'],
      missingEndpoints: [],
      missingAudiences: [],
      needsInvite: false,
      incompatibleMintMessage: null,
    });

    // Sync identity evaluation (`requiredUnit: 'storage-50mb-1yr'`) accepts 50 MiB and rejects 1 GiB
    expect(evaluateStorageTokenNeeds(['https://east.example', 'https://west.example'], { 'https://east.example': east, 'https://west.example': west }, {
      mintUrl: 'https://mint.enbox.id',
      serviceTokensByUnit: {
        'dwn-cf-east': { 'storage-1gb-1yr': 1 },
        'dwn-cf-west': { 'storage-50mb-1yr': 1 },
      },
    }, { requiredUnit: 'storage-50mb-1yr' })).toEqual({
      totalEndpoints: 2,
      coveredEndpoints: ['https://west.example'],
      missingEndpoints: ['https://east.example'],
      missingAudiences: ['dwn-cf-east'],
      needsInvite: true,
      incompatibleMintMessage: null,
    });

    // Incompatible mint blocked when missing tokens
    const incompatible = evaluateStorageTokenNeeds(['https://other.example'], { 'https://other.example': other }, null);
    expect(incompatible.needsInvite).toBe(false);
    expect(incompatible.incompatibleMintMessage).toMatch(/does not accept storage tokens from mint\.enbox\.id/i);

    expect(getEndpointBadges({ raw: DEV_DWN_ENDPOINT, normalized: DEV_DWN_ENDPOINT, status: 'ready', kind: 'provider-auth', requiresTermsOfService: false }).map((b) => b.label)).toEqual(['Free']);
    expect(getEndpointBadges({ raw: 'https://other.example', normalized: 'https://other.example', status: 'ready', kind: 'provider-auth', requiresTermsOfService: false }).map((b) => b.label)).toEqual(['Provider sign-in']);
    expect(getEndpointBadges({ raw: 'https://open.example', normalized: 'https://open.example', status: 'ready', kind: 'open', requiresTermsOfService: false }).map((b) => b.label)).toEqual(['No signup method advertised']);
    expect(getEndpointBadges({ raw: 'https://paid.example', normalized: 'https://paid.example', status: 'ready', kind: 'blind-token', requiresTermsOfService: false }).map((b) => b.label)).toEqual(['Storage invite']);
    expect(getEndpointBadges({
      raw: 'https://mixed.example', normalized: 'https://mixed.example', status: 'ready', kind: 'proof-of-work',
      requiresTermsOfService: false,
      capabilities: { methods: ['proof-of-work'], requiresTermsOfService: false, hasNoAdvertisedRequirements: false, unknownRequirements: ['future-gate-v2'], isSupported: true },
    }).map((b) => b.label)).toEqual(['Free (PoW)', 'Extra requirements']);
  });
});
