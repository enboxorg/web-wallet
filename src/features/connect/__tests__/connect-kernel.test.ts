import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Effect } from 'effect';

import {
  approveConnectRequest,
  approveConnectRequestEffect,
  approvePopupConnectRequest,
  approveRedirectConnectRequest,
  buildRedirectDenialUrl,
  denyConnectRequest,
  fetchConnectRequest,
  fetchConnectRequestEffect,
  getRedirectReturnTarget,
  getRelayCallbackUrl,
  isTrustedDappOrigin,
  navigateToRedirectReturn,
  startRelayVerificationHandshake,
  startRelayVerificationHandshakeEffect,
  verifyRedirectAppOrigin,
  waitForRelayCompletion,
} from '../connect-kernel';
import { NetworkPolicy, makeNetworkPolicy } from '@/enbox/effect/network-policy';
import { runEnboxPromise } from '@/enbox/effect/runtime';
import { currentAgentLayer } from '@/enbox/effect/services';

const mocks = vi.hoisted(() => ({
  executeConnectApproval: vi.fn(),
  executeConnectAuthentication: vi.fn(),
  openRequest: vi.fn(),
  sealApprovedResponse: vi.fn(),
  sealAuthenticationResponse: vi.fn(),
  assertValidRedirectUri: vi.fn(),
  buildRedirectReturnUri: vi.fn(),
  createConnectVerificationHandshake: vi.fn(),
  fetchConnectAppManifest: vi.fn(),
  generateRedirectResponseSecret: vi.fn(),
  isRedirectUriVerifiedInManifest: vi.fn(),
  pollRelayComplete: vi.fn(),
  postRelayHandshake: vi.fn(),
  postRelayResponse: vi.fn(),
}));

vi.mock('@enbox/agent', () => ({
  executeConnectApproval: mocks.executeConnectApproval,
  executeConnectAuthentication: mocks.executeConnectAuthentication,
}));

vi.mock('@enbox/connect', () => ({
  assertX25519PublicJwk: (key: unknown) => {
    const jwk = key as Record<string, unknown> | null | undefined;
    if (
      !jwk || typeof jwk !== 'object'
      || jwk.kty !== 'OKP' || jwk.crv !== 'X25519'
      || typeof jwk.x !== 'string' || jwk.x.length === 0
      || jwk.d !== undefined
    ) {
      throw new Error('Connect: handshakeKey must be a public X25519 OKP JWK.');
    }
  },
  CONNECT_DENIED_TOKEN: 'DENIED',
  ConnectProvider: {
    openRequest: mocks.openRequest,
    sealApprovedResponse: mocks.sealApprovedResponse,
    sealAuthenticationResponse: mocks.sealAuthenticationResponse,
  },
  assertValidRedirectUri: mocks.assertValidRedirectUri,
  buildRedirectReturnUri: mocks.buildRedirectReturnUri,
  createConnectVerificationHandshake: mocks.createConnectVerificationHandshake,
  fetchConnectAppManifest: mocks.fetchConnectAppManifest,
  generateRedirectResponseSecret: mocks.generateRedirectResponseSecret,
  isRedirectUriVerifiedInManifest: mocks.isRedirectUriVerifiedInManifest,
  pollRelayComplete: mocks.pollRelayComplete,
  postRelayHandshake: mocks.postRelayHandshake,
  postRelayResponse: mocks.postRelayResponse,
}));

const REQUEST_KEY = new Uint8Array(32);
const HANDSHAKE_KEY = { kty: 'OKP', crv: 'X25519', x: 'wallet-epk' } as const;
const REDIRECT_SECRET = new Uint8Array(32).fill(7);

function connectRequest(overrides: Record<string, unknown> = {}) {
  return {
    clientDid : 'did:jwk:client',
    appName   : 'Example App',
    clientMetadata: { origin: 'https://claimed.example' },
    reply     : { mode: 'direct_post', callbackUrl: 'https://relay.example/connect/callback' },
    state     : 'state-1',
    nonce     : 'nonce-1',
    responseKey: { kty: 'OKP', crv: 'X25519', x: 'response-key' },
    supportedDidMethods: ['did:dht'],
    permissionRequests: [],
    ...overrides,
  } as any;
}

describe('connect-kernel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      value: vi.fn(async () => new Response('sealed-request-jwe')),
    });
    mocks.openRequest.mockResolvedValue(connectRequest());
    mocks.executeConnectApproval.mockResolvedValue({
      delegateDid: 'did:jwk:delegate',
      delegateGrants: [],
      sessionRevocations: [],
      responseSigner: { uri: 'did:jwk:delegate' },
    });
    mocks.sealApprovedResponse.mockResolvedValue('sealed-response-jwe');
    mocks.executeConnectAuthentication.mockResolvedValue({
      authenticationProof: 'owner-proof', responseSigner: { uri: 'did:jwk:ephemeral' },
    });
    mocks.sealAuthenticationResponse.mockResolvedValue('sealed-authentication-jwe');
    mocks.createConnectVerificationHandshake.mockResolvedValue({
      walletEpk: { ...HANDSHAKE_KEY },
      symbols: [
        { id: 1, emoji: '🦊', label: 'Fox' },
        { id: 2, emoji: '🚀', label: 'Rocket' },
        { id: 3, emoji: '🎸', label: 'Guitar' },
      ],
      grid: [],
      verifySelection: () => true,
    });
    mocks.assertValidRedirectUri.mockImplementation((uri: string): void => {
      const parsed = new URL(uri);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        throw new Error('redirectUri must use HTTPS or localhost HTTP');
      }
      if (parsed.search !== '') throw new Error('redirectUri must not contain query parameters');
      if (parsed.hash !== '') throw new Error('redirectUri must not contain a fragment');
      if (parsed.username !== '' || parsed.password !== '') {
        throw new Error('redirectUri must not contain credentials');
      }
    });
    mocks.generateRedirectResponseSecret.mockReturnValue(REDIRECT_SECRET);
    mocks.buildRedirectReturnUri.mockImplementation(
      ({ redirectUri, state, error }: { redirectUri: string; state: string; error?: string }) =>
        error
          ? `${redirectUri}#enbox_state=${state}&enbox_error=${error}`
          : `${redirectUri}#enbox_state=${state}&enbox_key=secret-b64u`,
    );
    mocks.fetchConnectAppManifest.mockResolvedValue(undefined);
    mocks.isRedirectUriVerifiedInManifest.mockReturnValue(false);
    mocks.pollRelayComplete.mockResolvedValue(false);
    mocks.postRelayHandshake.mockResolvedValue(undefined);
    mocks.postRelayResponse.mockResolvedValue(undefined);
  });

  it.each(['relay', 'popup'] as const)('preserves installation-only provider requests through %s approval', async (transport) => {
    const provider = { module: 'https://example.test/modules/core', published: false, types: { workspace: {} }, structure: { workspace: {} } };
    const consumer = {
      module: 'https://example.test/modules/comments', published: false,
      uses: { core: provider.module }, types: { comment: {} },
      structure: { workspace: { $ref: 'core:workspace', comment: {} } },
    };
    const request = connectRequest({
      permissionRequests: [
        { moduleDefinition: provider, permissionScopes: [] },
        { moduleDefinition: consumer, permissionScopes: [{ interface: 'Records', method: 'Read', module: consumer.module }] },
      ],
      ...(transport === 'popup' ? { reply: { mode: 'post_message' } } : {}),
    });
    const original = structuredClone(request);
    if (transport === 'relay') {
      await approveConnectRequest('did:dht:owner', request, { ...HANDSHAKE_KEY }, 3600, {} as any);
    } else {
      await approvePopupConnectRequest('did:dht:owner', request, 'https://app.example', 3600, {} as any);
    }
    const approved = mocks.executeConnectApproval.mock.calls[0][0];
    expect(approved.request).toEqual(original);
    expect(approved.request.permissionRequests[0].permissionScopes).toEqual([]);
    expect(approved.approvedModuleOverrides).toEqual([]);
    expect(request).toEqual(original);
  });

  it('rejects invalid or private-bearing handshakeKey before executing DWN approval mutations', async () => {
    const request = connectRequest();
    await expect(approveConnectRequest(
      'did:dht:owner',
      request,
      { ...HANDSHAKE_KEY, d: 'private-material' } as any,
      3600,
      {} as any,
    )).rejects.toThrow('X25519');
    expect(mocks.executeConnectApproval).not.toHaveBeenCalled();
  });

  describe('fetchConnectRequest', () => {
    it('requires an authentication request to be hosted by its audience origin', async () => {
      mocks.openRequest.mockResolvedValue(connectRequest({
        requestType: 'authenticate',
        authentication: { version: 1, audience: 'https://auth.example/', challenge: 'c'.repeat(32) },
      }));
      await expect(fetchConnectRequest('https://relay.example/request', REQUEST_KEY))
        .rejects.toThrow('sign-in service does not match');
      expect(mocks.executeConnectAuthentication).not.toHaveBeenCalled();
    });
    it('fetches, opens, and validates a relayed request', async () => {
      await expect(fetchConnectRequest('https://relay.example/request', REQUEST_KEY))
        .resolves.toEqual(expect.objectContaining({ clientDid: 'did:jwk:client' }));

      expect(fetch).toHaveBeenCalledWith(
        new URL('https://relay.example/request'),
        expect.objectContaining({ redirect: 'error' }),
      );
      expect(mocks.openRequest).toHaveBeenCalledWith({
        jwe: 'sealed-request-jwe',
        decryption: { mode: 'dir', requestKey: REQUEST_KEY },
      });
    });

    it('aborts the single-use relay claim when its deadline expires', async () => {
      let requestSignal: AbortSignal | undefined;
      vi.mocked(fetch).mockImplementation((_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          requestSignal = init?.signal as AbortSignal;
          requestSignal.addEventListener(
            'abort',
            () => reject(new DOMException('The operation was aborted', 'AbortError')),
            { once: true },
          );
        }));

      const effect = fetchConnectRequestEffect(
        'https://relay.example/request',
        REQUEST_KEY,
      ).pipe(
        Effect.provideService(NetworkPolicy, NetworkPolicy.of(makeNetworkPolicy({
          retryTimes: 0,
          timeout: '1 millis',
        }))),
      );

      await expect(runEnboxPromise(effect)).rejects.toThrow('timed out');
      expect(requestSignal?.aborted).toBe(true);
      expect(fetch).toHaveBeenCalledOnce();
    });

    it('does not retry a failed single-use relay claim', async () => {
      vi.mocked(fetch).mockRejectedValue(new TypeError('Failed to fetch'));

      await expect(fetchConnectRequest('https://relay.example/request', REQUEST_KEY))
        .rejects.toThrow('Failed to fetch');

      expect(fetch).toHaveBeenCalledOnce();
    });

    it('rejects unsafe request URLs before fetching', async () => {
      await expect(fetchConnectRequest('http://remote.example/request', REQUEST_KEY))
        .rejects.toThrow('Connect request URI must use HTTPS');
      await expect(fetchConnectRequest('https://user:pw@relay.example/request', REQUEST_KEY))
        .rejects.toThrow('Connect request URI must use HTTPS');
      await expect(fetchConnectRequest('https://relay.example/request#fragment', REQUEST_KEY))
        .rejects.toThrow('Connect request URI must use HTTPS');
      expect(fetch).not.toHaveBeenCalled();
    });

    it('maps a consumed or expired single-use pointer to actionable copy', async () => {
      // 404/410 on the relay pointer is definitive (single-use, TTL-bound):
      // the message must be user-actionable and must NOT contain the
      // retryable-error keywords (fetch/network/timeout/status codes) the
      // network policy matches on, or the wallet would retry a dead pointer.
      vi.mocked(fetch).mockResolvedValue(new Response('missing', { status: 404 }));
      await expect(fetchConnectRequest('https://relay.example/missing', REQUEST_KEY))
        .rejects.toThrow('This connection code was already used or has expired');

      vi.mocked(fetch).mockResolvedValue(new Response('gone', { status: 410 }));
      await expect(fetchConnectRequest('https://relay.example/gone', REQUEST_KEY))
        .rejects.toThrow('This connection code was already used or has expired');
    });

    it('rejects failed and oversized relay responses', async () => {
      vi.mocked(fetch).mockResolvedValue(new Response('oops', { status: 500 }));
      await expect(fetchConnectRequest('https://relay.example/broken', REQUEST_KEY))
        .rejects.toThrow('Connect request fetch failed (500)');

      vi.mocked(fetch).mockResolvedValue(new Response('', {
        headers: { 'content-length': '2000001' },
      }));
      await expect(fetchConnectRequest('https://relay.example/large', REQUEST_KEY))
        .rejects.toThrow('response is too large');
    });

    it('caps streamed relay responses that declare no content length', async () => {
      const chunk = new Uint8Array(1_000_000);
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(chunk);
          controller.enqueue(chunk);
          controller.enqueue(chunk);
          controller.close();
        },
      });
      vi.mocked(fetch).mockResolvedValue(new Response(stream));

      await expect(fetchConnectRequest('https://relay.example/streamed', REQUEST_KEY))
        .rejects.toThrow('response is too large');
    });

    it('rejects opened requests that do not use the relay reply mode', async () => {
      mocks.openRequest.mockResolvedValue(connectRequest({ reply: { mode: 'post_message' } }));
      await expect(fetchConnectRequest('https://relay.example/request', REQUEST_KEY))
        .rejects.toThrow('does not use the relay reply mode');
    });

    it('rejects unsafe callback URLs in opened requests', async () => {
      mocks.openRequest.mockResolvedValue(connectRequest({
        reply: { mode: 'direct_post', callbackUrl: 'http://remote.example/callback' },
      }));
      await expect(fetchConnectRequest('https://relay.example/request', REQUEST_KEY))
        .rejects.toThrow('Connect callback URL must use HTTPS');
    });
  });

  describe('getRelayCallbackUrl', () => {
    it('returns the validated callback for direct_post and redirect replies', () => {
      expect(getRelayCallbackUrl(connectRequest())).toBe('https://relay.example/connect/callback');
      expect(getRelayCallbackUrl(connectRequest({
        reply: {
          mode: 'redirect',
          callbackUrl: 'https://relay.example/connect/callback',
          redirectUri: 'https://app.example/callback',
        },
      }))).toBe('https://relay.example/connect/callback');
    });

    it('rejects redirect replies with invalid redirect URIs', () => {
      expect(() => getRelayCallbackUrl(connectRequest({
        reply: {
          mode: 'redirect',
          callbackUrl: 'https://relay.example/connect/callback',
          redirectUri: 'https://app.example/callback?foo=bar',
        },
      }))).toThrow(/query/i);
    });

    it('throws for post_message replies', () => {
      expect(() => getRelayCallbackUrl(connectRequest({ reply: { mode: 'post_message' } })))
        .toThrow('does not use the relay reply mode');
    });
  });

  describe('redirect helpers and approveRedirectConnectRequest', () => {
    function redirectRequest(overrides: Record<string, unknown> = {}) {
      return connectRequest({
        reply: {
          mode: 'redirect',
          callbackUrl: 'https://relay.example/connect/callback',
          redirectUri: 'https://app.example/callback',
        },
        ...overrides,
      });
    }

    it('returns the redirect return target and denial URL only for redirect requests', () => {
      expect(getRedirectReturnTarget(connectRequest())).toBeUndefined();
      expect(buildRedirectDenialUrl(connectRequest())).toBeUndefined();

      const req = redirectRequest();
      expect(getRedirectReturnTarget(req)).toBe('https://app.example/callback');
      expect(buildRedirectDenialUrl(req)).toBe('https://app.example/callback#enbox_state=state-1&enbox_error=denied');
    });

    it('verifies redirect origin via /.well-known/enbox-app without throwing on lookup errors', async () => {
      const req = redirectRequest();
      mocks.fetchConnectAppManifest.mockResolvedValueOnce({ redirectUris: ['https://app.example/callback'] });
      mocks.isRedirectUriVerifiedInManifest.mockReturnValueOnce(true);

      await expect(verifyRedirectAppOrigin(req)).resolves.toEqual({
        origin: 'https://app.example',
        verified: true,
      });
      expect(mocks.fetchConnectAppManifest).toHaveBeenCalledWith('https://app.example');

      mocks.fetchConnectAppManifest.mockRejectedValueOnce(new Error('network error'));
      await expect(verifyRedirectAppOrigin(req)).resolves.toEqual({
        origin: 'https://app.example',
        verified: false,
      });
    });

    it('rejects authenticated redirect requests whose redirectUri origin differs from request_uri', async () => {
      mocks.openRequest.mockResolvedValue(redirectRequest({
        requestType: 'authenticate',
        authentication: { version: 1, audience: 'https://auth.example/', challenge: 'c'.repeat(32) },
        reply: {
          mode: 'redirect',
          callbackUrl: 'https://auth.example/connect/callback',
          redirectUri: 'https://other.example/callback',
        },
      }));

      await expect(fetchConnectRequest('https://auth.example/request', REQUEST_KEY))
        .rejects.toThrow('redirect destination does not match');
    });

    it('refuses SAS verification handshake for redirect requests', async () => {
      mocks.openRequest.mockResolvedValue(redirectRequest());
      const fetched = await fetchConnectRequest('https://relay.example/request', REQUEST_KEY);
      await expect(startRelayVerificationHandshake(fetched))
        .rejects.toThrow('only used for direct_post');
    });

    it('approves, seals with a 256-bit responseSecret, posts to callback, and builds the fragment returnUrl', async () => {
      const agent = { id: 'agent-1' } as any;
      const req = redirectRequest();
      const result = await approveRedirectConnectRequest('did:dht:alice', req, 3_600, agent);

      expect(result.request).toEqual(req);
      expect(result.returnUrl).toBe('https://app.example/callback#enbox_state=state-1&enbox_key=secret-b64u');
      expect(mocks.sealApprovedResponse).toHaveBeenCalledWith(expect.objectContaining({
        request: req,
        providerDid: 'did:dht:alice',
        responseSecret: REDIRECT_SECRET,
      }));
      expect(mocks.sealApprovedResponse.mock.calls[0][0].handshakeKey).toBeUndefined();
      expect(mocks.postRelayResponse).toHaveBeenCalledWith(expect.objectContaining({
        callbackUrl: 'https://relay.example/connect/callback',
        state: 'state-1',
        idToken: 'sealed-response-jwe',
      }));
    });

    it('rejects brand-new pre-supplied delegateDid on redirect approval while allowing refresh', async () => {
      const agent = { id: 'agent-1' } as any;
      await expect(
        approveRedirectConnectRequest(
          'did:dht:alice',
          redirectRequest({ delegateDid: 'did:jwk:pre-supplied' }),
          3_600,
          agent,
        ),
      ).rejects.toThrow('pre-existing delegate DID');
      expect(mocks.executeConnectApproval).not.toHaveBeenCalled();

      await expect(
        approveRedirectConnectRequest(
          'did:dht:alice',
          redirectRequest({ requestType: 'refresh', delegateDid: 'did:jwk:existing' }),
          3_600,
          agent,
        ),
      ).resolves.toMatchObject({ returnUrl: expect.stringContaining('#enbox_state=state-1') });
    });

    it('refuses redirect requests in direct_post approveConnectRequest before running mutations', async () => {
      await expect(
        approveConnectRequest(
          'did:dht:alice',
          redirectRequest(),
          { ...HANDSHAKE_KEY },
          3_600,
          { id: 'agent-1' } as any,
        ),
      ).rejects.toThrow('direct_post');
      expect(mocks.executeConnectApproval).not.toHaveBeenCalled();

      await expect(
        approveRedirectConnectRequest(
          'did:dht:alice',
          redirectRequest({ state: '' }),
          3_600,
          { id: 'agent-1' } as any,
        ),
      ).rejects.toThrow('state');
      expect(mocks.executeConnectApproval).not.toHaveBeenCalled();
    });

    it('returns undefined instead of throwing when verifyRedirectAppOrigin receives an invalid redirect URI', async () => {
      await expect(verifyRedirectAppOrigin(redirectRequest({
        reply: {
          mode: 'redirect',
          callbackUrl: 'https://relay.example/connect/callback',
          redirectUri: 'https://app.example/callback?bad=query',
        },
      }))).resolves.toBeUndefined();
      expect(mocks.fetchConnectAppManifest).not.toHaveBeenCalled();
    });

    it('stamps verifiedRequesterOrigin and postMessage transport when verifiedRedirectOrigin is supplied, and runs afterPrimaryApproval before postRelayResponse', async () => {
      const callOrder: string[] = [];
      mocks.executeConnectApproval.mockImplementation(async () => {
        callOrder.push('executeConnectApproval');
        return {
          delegateDid        : 'did:jwk:redirect-delegate',
          delegateGrants     : ['grant-1'],
          sessionRevocations : [],
          responseSigner     : { did: 'did:jwk:signer' },
        };
      });
      mocks.sealApprovedResponse.mockImplementation(async () => {
        callOrder.push('sealApprovedResponse');
        return 'sealed-response-jwe';
      });
      mocks.postRelayResponse.mockImplementation(async () => {
        callOrder.push('postRelayResponse');
      });

      const afterPrimaryApproval = vi.fn(async ({ delegateDid }: { delegateDid: string }) => {
        callOrder.push(`afterPrimaryApproval:${delegateDid}`);
      });

      const agent = { id: 'agent-1' } as any;
      const req = redirectRequest();
      await approveRedirectConnectRequest(
        'did:dht:alice',
        req,
        3_600,
        agent,
        [],
        {
          verifiedRedirectOrigin: 'https://app.example',
          afterPrimaryApproval,
        },
      );

      expect(mocks.executeConnectApproval).toHaveBeenCalledWith(expect.objectContaining({
        providerDid             : 'did:dht:alice',
        transport               : 'postMessage',
        verifiedRequesterOrigin : 'https://app.example',
      }));
      expect(afterPrimaryApproval).toHaveBeenCalledWith({ delegateDid: 'did:jwk:redirect-delegate' });
      expect(callOrder).toEqual([
        'executeConnectApproval',
        'afterPrimaryApproval:did:jwk:redirect-delegate',
        'sealApprovedResponse',
        'postRelayResponse',
      ]);
    });

    it('rejects a mismatched verifiedRedirectOrigin before executing the ceremony', async () => {
      await expect(
        approveRedirectConnectRequest(
          'did:dht:alice',
          redirectRequest(),
          3_600,
          { id: 'agent-1' } as any,
          [],
          { verifiedRedirectOrigin: 'https://other.example' },
        ),
      ).rejects.toThrow('verified redirect origin');
      expect(mocks.executeConnectApproval).not.toHaveBeenCalled();
    });

    it('rejects a mismatched verifiedRedirectOrigin on an authenticated redirect request before executing the ceremony', async () => {
      const authRedirectReq = redirectRequest({
        authentication: {
          version   : 1,
          audience  : 'https://app.example/',
          challenge : 'c'.repeat(32),
        },
        reply: {
          mode        : 'redirect',
          callbackUrl : 'https://relay.example/connect/callback',
          redirectUri : 'https://app.example/callback',
        },
      });
      mocks.openRequest.mockResolvedValue(authRedirectReq);
      const fetched = await fetchConnectRequest('https://app.example/request/one', REQUEST_KEY);

      await expect(
        approveRedirectConnectRequest(
          'did:dht:alice',
          fetched,
          3_600,
          { id: 'agent-1' } as any,
          [],
          { verifiedRedirectOrigin: 'https://other.example' },
        ),
      ).rejects.toThrow('verified redirect origin');
      expect(mocks.executeConnectApproval).not.toHaveBeenCalled();
    });

    it('still seals and posts the primary redirect approval if afterPrimaryApproval throws', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        await expect(
          approveRedirectConnectRequest(
            'did:dht:alice',
            redirectRequest(),
            3_600,
            { id: 'agent-1' } as any,
            [],
            {
              verifiedRedirectOrigin : 'https://app.example',
              afterPrimaryApproval   : async () => {
                throw new Error('Unexpected cross-device crash');
              },
            },
          ),
        ).resolves.toBeDefined();

        expect(mocks.sealApprovedResponse).toHaveBeenCalledOnce();
        expect(mocks.postRelayResponse).toHaveBeenCalledOnce();
        expect(warnSpy).toHaveBeenCalled();
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('navigates with window.location.replace for trusted return URLs and rejects unsafe schemes or queries', () => {
      const replace = vi.fn();
      const originalLocation = window.location;
      Object.defineProperty(window, 'location', {
        configurable: true,
        value: { ...originalLocation, replace },
      });
      try {
        navigateToRedirectReturn('https://app.example/callback#enbox_state=state-1&enbox_key=secret');
        expect(replace).toHaveBeenCalledWith('https://app.example/callback#enbox_state=state-1&enbox_key=secret');

        navigateToRedirectReturn('http://localhost:5173/callback#enbox_state=state-1&enbox_error=denied');
        expect(replace).toHaveBeenCalledWith('http://localhost:5173/callback#enbox_state=state-1&enbox_error=denied');

        expect(() => navigateToRedirectReturn('javascript:alert(1)#enbox_state=1')).toThrow();
        expect(() => navigateToRedirectReturn('http://remote.example/callback#enbox_state=1')).toThrow(/HTTPS/i);
        expect(() => navigateToRedirectReturn('https://app.example/callback?foo=bar#enbox_state=1')).toThrow(/query/i);
        expect(replace).toHaveBeenCalledTimes(2);
      } finally {
        Object.defineProperty(window, 'location', {
          configurable: true,
          value: originalLocation,
        });
      }
    });
  });

  describe('startRelayVerificationHandshake', () => {
    it('creates a SAS handshake from the fetched raw JWE and publishes walletEpk', async () => {
      const fetched = await fetchConnectRequest('https://relay.example/request', REQUEST_KEY);
      const handshake = await startRelayVerificationHandshake(fetched);

      expect(handshake.walletEpk).toEqual(HANDSHAKE_KEY);
      expect(mocks.createConnectVerificationHandshake).toHaveBeenCalledWith({
        request: fetched,
        requestJwe: 'sealed-request-jwe',
      });
      expect(mocks.postRelayHandshake).toHaveBeenCalledWith(expect.objectContaining({
        callbackUrl: 'https://relay.example/connect/callback',
        state: 'state-1',
        walletEpk: HANDSHAKE_KEY,
        fetchFn: expect.any(Function),
      }));
    });

    it('deduplicates repeated calls for the same fetched request', async () => {
      const fetched = await fetchConnectRequest('https://relay.example/request', REQUEST_KEY);
      const [first, second] = await Promise.all([
        startRelayVerificationHandshake(fetched),
        startRelayVerificationHandshake(fetched),
      ]);

      expect(first).toBe(second);
      expect(mocks.createConnectVerificationHandshake).toHaveBeenCalledTimes(1);
      expect(mocks.postRelayHandshake).toHaveBeenCalledTimes(1);
    });

    it('reuses the same walletEpk when retrying after a transient publish failure', async () => {
      const fetched = await fetchConnectRequest('https://relay.example/request', REQUEST_KEY);
      mocks.postRelayHandshake
        .mockRejectedValueOnce(new Error('503 Service Unavailable'))
        .mockResolvedValueOnce(undefined);

      // Run with retryTimes: 0 so the first call rejects and the explicit
      // second call exercises reuse of the memoized handshake key.
      const firstAttempt = startRelayVerificationHandshakeEffect(fetched).pipe(
        Effect.provideService(NetworkPolicy, NetworkPolicy.of(makeNetworkPolicy({ retryTimes: 0 }))),
      );
      await expect(runEnboxPromise(firstAttempt)).rejects.toThrow('503');

      const handshake = await startRelayVerificationHandshake(fetched);
      expect(handshake.walletEpk).toEqual(HANDSHAKE_KEY);
      expect(mocks.createConnectVerificationHandshake).toHaveBeenCalledTimes(1);
      expect(mocks.postRelayHandshake).toHaveBeenCalledTimes(2);
      expect(mocks.postRelayHandshake.mock.calls[0][0].walletEpk)
        .toEqual(mocks.postRelayHandshake.mock.calls[1][0].walletEpk);
    });

    it('rejects requests without a fetched raw JWE', async () => {
      const unfetched = connectRequest();
      await expect(startRelayVerificationHandshake(unfetched))
        .rejects.toThrow('fresh relayed connection request');
      expect(mocks.createConnectVerificationHandshake).not.toHaveBeenCalled();
      expect(mocks.postRelayHandshake).not.toHaveBeenCalled();
    });
  });

  describe('approveConnectRequest', () => {
    it.each(['authenticate', 'connect'] as const)('keeps one relay consent snapshot through asynchronous %s approval, sealing and completion', async (requestType) => {
      const request = connectRequest({ requestType,
        authentication: { version: 1, audience: 'https://auth.example/', challenge: 'c'.repeat(32) },
      });
      mocks.openRequest.mockResolvedValue(request);
      const fetched = await fetchConnectRequest('https://auth.example/request/one', REQUEST_KEY);
      const original = structuredClone(fetched);
      const handshakeKey = { ...HANDSHAKE_KEY };
      const overrides = ['https://example.test/original-module'];
      let release!: () => void;
      const pending = new Promise<void>(resolve => { release = resolve; });
      let entered!: () => void;
      const started = new Promise<void>(resolve => { entered = resolve; });
      const execute = requestType === 'authenticate' ? mocks.executeConnectAuthentication : mocks.executeConnectApproval;
      execute.mockImplementationOnce(async () => {
        entered(); await pending;
        return { authenticationProof: 'proof-for-original-request', responseSigner: {} };
      });
      const result = approveConnectRequest('did:dht:owner', fetched, handshakeKey, 3600, {} as any, overrides);
      await started;
      fetched.state = 'mutated-state'; fetched.nonce = 'mutated-nonce';
      fetched.authentication!.challenge = 'z'.repeat(32);
      fetched.reply = { mode: 'direct_post', callbackUrl: 'https://other.example/callback' };
      fetched.responseKey.x = 'mutated-public-key'; overrides.push('https://other.example/module');
      (handshakeKey as { x: string }).x = 'mutated-wallet-epk';
      release();
      const completed = await result;
      expect(completed).toEqual(original);
      expect(completed).not.toBe(fetched);
      const seal = requestType === 'authenticate' ? mocks.sealAuthenticationResponse : mocks.sealApprovedResponse;
      expect(seal).toHaveBeenCalledWith(expect.objectContaining({
        request: original,
        handshakeKey: HANDSHAKE_KEY,
      }));
      expect(execute).toHaveBeenCalledWith(expect.objectContaining({ request: original, verifiedRequesterOrigin: 'https://auth.example' }));
      if (requestType === 'connect') {
        expect(execute).toHaveBeenCalledWith(expect.objectContaining({ approvedModuleOverrides: ['https://example.test/original-module'] }));
      }
      expect(mocks.postRelayResponse).toHaveBeenCalledWith(expect.objectContaining({ state: original.state, callbackUrl: original.reply.callbackUrl }));
      await waitForRelayCompletion(completed);
      expect(mocks.pollRelayComplete).toHaveBeenCalledWith({ callbackUrl: original.reply.callbackUrl, state: original.state });
    });

    it('keeps invalid relay context in the Effect and Promise failure channels', async () => {
      const request = connectRequest({ requestType: 'authenticate',
        authentication: { version: 1, audience: 'https://auth.example/', challenge: 'c'.repeat(32) } });
      expect(() => approveConnectRequestEffect('did:dht:owner', request, { ...HANDSHAKE_KEY }, 3600)).not.toThrow();
      let rejected!: Promise<unknown>;
      expect(() => { rejected = approveConnectRequest('did:dht:owner', request, { ...HANDSHAKE_KEY }, 3600, {} as any); }).not.toThrow();
      await expect(rejected).rejects.toThrow('fresh request from the authentication service');
      expect(mocks.executeConnectAuthentication).not.toHaveBeenCalled();
    });

    it('authenticates a fetched request without running the DWN grant ceremony', async () => {
      mocks.openRequest.mockResolvedValue(connectRequest({
        requestType: 'authenticate',
        authentication: { version: 1, audience: 'https://auth.example/', challenge: 'c'.repeat(32) },
      }));
      const request = await fetchConnectRequest('https://auth.example/request/one', REQUEST_KEY);
      const agent = { id: 'agent-1' } as any;
      await approveConnectRequest('did:dht:owner', request, { ...HANDSHAKE_KEY }, 3600, agent);
      expect(mocks.executeConnectApproval).not.toHaveBeenCalled();
      expect(mocks.executeConnectAuthentication).toHaveBeenCalledWith({
        agent, providerDid: 'did:dht:owner', request, verifiedRequesterOrigin: 'https://auth.example',
      });
      expect(mocks.sealAuthenticationResponse).toHaveBeenCalledWith(expect.objectContaining({
        request, handshakeKey: HANDSHAKE_KEY, approval: expect.objectContaining({ authenticationProof: 'owner-proof' }),
      }));
      expect(mocks.postRelayResponse).toHaveBeenCalledWith(expect.objectContaining({
        idToken: 'sealed-authentication-jwe', state: request.state,
      }));
    });

    it('refuses authentication when the verified relay request context was lost', async () => {
      const request = connectRequest({
        requestType: 'authenticate',
        authentication: { version: 1, audience: 'https://auth.example/', challenge: 'c'.repeat(32) },
      });
      await expect(approveConnectRequest('did:dht:owner', request, { ...HANDSHAKE_KEY }, 3600, {} as any))
        .rejects.toThrow('fresh request from the authentication service');
      expect(mocks.executeConnectApproval).not.toHaveBeenCalled();
      expect(mocks.executeConnectAuthentication).not.toHaveBeenCalled();
      expect(mocks.postRelayResponse).not.toHaveBeenCalled();
    });
    it('runs the ceremony, binds the handshake key, and posts to the callback', async () => {
      const agent = { id: 'agent-1' } as any;
      const request = connectRequest({ requestedSessionTtlSeconds: 86_400 });
      const originalRequest = structuredClone(request);

      await approveConnectRequest(
        'did:dht:alice',
        request,
        { ...HANDSHAKE_KEY },
        3_600,
        agent,
        ['https://example.com/modules/tasks'],
      );

      expect(mocks.executeConnectApproval).toHaveBeenCalledWith({
        agent,
        approvedModuleOverrides : ['https://example.com/modules/tasks'],
        approvedSessionTtlSeconds : 3_600,
        providerDid               : 'did:dht:alice',
        request,
        transport                 : 'relay',
      });
      expect(mocks.sealApprovedResponse).toHaveBeenCalledWith({
        request,
        providerDid  : 'did:dht:alice',
        approval     : expect.objectContaining({ delegateDid: 'did:jwk:delegate' }),
        signer       : { uri: 'did:jwk:delegate' },
        handshakeKey : HANDSHAKE_KEY,
      });
      expect(mocks.postRelayResponse).toHaveBeenCalledWith(expect.objectContaining({
        callbackUrl : 'https://relay.example/connect/callback',
        state       : 'state-1',
        idToken     : 'sealed-response-jwe',
        fetchFn     : expect.any(Function),
      }));
      // Seal happens before delivery, after the ceremony.
      expect(request).toEqual(originalRequest);
      expect(mocks.sealApprovedResponse.mock.calls[0][0].request).toEqual(request);
      expect(mocks.sealApprovedResponse.mock.calls[0][0].request).not.toBe(request);
      expect(mocks.executeConnectApproval.mock.invocationCallOrder[0])
        .toBeLessThan(mocks.sealApprovedResponse.mock.invocationCallOrder[0]);
      expect(mocks.sealApprovedResponse.mock.invocationCallOrder[0])
        .toBeLessThan(mocks.postRelayResponse.mock.invocationCallOrder[0]);
    });

    it('never retries the non-idempotent ceremony, even on network-shaped failures', async () => {
      mocks.executeConnectApproval.mockRejectedValue(
        new Error('failed to fetch: network timeout contacting DWN'),
      );

      await expect(
        approveConnectRequest(
          'did:dht:alice',
          connectRequest(),
          { ...HANDSHAKE_KEY },
          3_600,
          { id: 'agent-1' } as any,
        ),
      ).rejects.toThrow('network timeout');

      // A retrying policy around the ceremony would invoke it more than once.
      expect(mocks.executeConnectApproval).toHaveBeenCalledTimes(1);
      expect(mocks.postRelayResponse).not.toHaveBeenCalled();
    });

    it('aborts callback delivery when its deadline expires', async () => {
      let deliverySignal: AbortSignal | undefined;
      vi.mocked(fetch).mockImplementation((_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          deliverySignal = init?.signal as AbortSignal;
          deliverySignal.addEventListener(
            'abort',
            () => reject(new DOMException('The operation was aborted', 'AbortError')),
            { once: true },
          );
        }));
      mocks.postRelayResponse.mockImplementation(async ({ callbackUrl, fetchFn }) => {
        await fetchFn(callbackUrl, { method: 'POST' });
      });
      const agent = { id: 'agent-1' } as any;

      const effect = approveConnectRequestEffect(
        'did:dht:alice',
        connectRequest(),
        { ...HANDSHAKE_KEY },
        3_600,
      ).pipe(
        Effect.provide(currentAgentLayer(agent)),
        Effect.provideService(NetworkPolicy, NetworkPolicy.of(makeNetworkPolicy({
          retryTimes: 0,
          timeout: '1 millis',
        }))),
      );

      await expect(runEnboxPromise(effect)).rejects.toThrow('timed out');
      expect(deliverySignal?.aborted).toBe(true);
      expect(mocks.executeConnectApproval).toHaveBeenCalledOnce();
      expect(mocks.postRelayResponse).toHaveBeenCalledOnce();
    });

    it('validates the callback URL before running the ceremony', async () => {
      const request = connectRequest({
        reply: { mode: 'direct_post', callbackUrl: 'http://remote.example/callback' },
      });

      await expect(
        approveConnectRequest(
          'did:dht:alice',
          request,
          { ...HANDSHAKE_KEY },
          3_600,
          { id: 'agent-1' } as any,
        ),
      ).rejects.toThrow('Connect callback URL must use HTTPS');
      expect(mocks.executeConnectApproval).not.toHaveBeenCalled();
    });

    it('forwards onProgress to executeConnectApproval when provided', async () => {
      const onProgress = vi.fn();
      const agent = { id: 'agent-1' } as any;
      const request = connectRequest();

      await approveConnectRequest(
        'did:dht:alice',
        request,
        { ...HANDSHAKE_KEY },
        3_600,
        agent,
        [],
        { onProgress },
      );

      expect(mocks.executeConnectApproval).toHaveBeenCalledWith(expect.objectContaining({
        agent,
        providerDid: 'did:dht:alice',
        onProgress,
      }));
    });
  });

  describe('waitForRelayCompletion', () => {
    it('polls the callback completion marker with the request state', async () => {
      mocks.pollRelayComplete.mockResolvedValue(true);
      const request = connectRequest();

      await expect(waitForRelayCompletion(request)).resolves.toBe(true);
      expect(mocks.pollRelayComplete).toHaveBeenCalledWith({
        callbackUrl : 'https://relay.example/connect/callback',
        state       : 'state-1',
      });
    });
  });

  describe('approvePopupConnectRequest', () => {
    it.each(['authenticate', 'connect'] as const)('keeps the original popup request and approval options across asynchronous %s approval', async (requestType) => {
      const request = connectRequest({ requestType, reply: { mode: 'post_message' },
        authentication: { version: 1, audience: 'https://app.example/', challenge: 'c'.repeat(32) } });
      const original = structuredClone(request);
      const overrides = ['https://example.test/original-module'];
      let release!: () => void;
      const pending = new Promise<void>(resolve => { release = resolve; });
      let entered!: () => void;
      const started = new Promise<void>(resolve => { entered = resolve; });
      const execute = requestType === 'authenticate' ? mocks.executeConnectAuthentication : mocks.executeConnectApproval;
      execute.mockImplementationOnce(async () => {
        entered(); await pending;
        return { authenticationProof: 'proof-for-original-request', responseSigner: {} };
      });
      const result = approvePopupConnectRequest('did:dht:owner', request, 'https://app.example', 3600, {} as any, overrides);
      await started;
      request.state = 'mutated-state'; request.authentication.audience = 'https://other.example/';
      request.responseKey.x = 'mutated-public-key'; overrides.push('https://other.example/module');
      release(); await result;
      const seal = requestType === 'authenticate' ? mocks.sealAuthenticationResponse : mocks.sealApprovedResponse;
      expect(seal).toHaveBeenCalledWith(expect.objectContaining({ request: original }));
      expect(execute).toHaveBeenCalledWith(expect.objectContaining({ request: original, verifiedRequesterOrigin: 'https://app.example' }));
      if (requestType === 'connect') {
        expect(execute).toHaveBeenCalledWith(expect.objectContaining({ approvedModuleOverrides: ['https://example.test/original-module'] }));
      }
    });

    it('uses the verified popup origin and signs only an authentication response', async () => {
      const request = connectRequest({
        requestType: 'authenticate', reply: { mode: 'post_message' },
        authentication: { version: 1, audience: 'https://app.example/', challenge: 'c'.repeat(32) },
      });
      await expect(approvePopupConnectRequest('did:dht:owner', request, 'https://app.example', 3600, {} as any))
        .resolves.toBe('sealed-authentication-jwe');
      expect(mocks.executeConnectApproval).not.toHaveBeenCalled();
      expect(mocks.executeConnectAuthentication).toHaveBeenCalledWith(expect.objectContaining({
        request, verifiedRequesterOrigin: 'https://app.example',
      }));
    });

    it('rejects a sign-in audience outside the verified popup origin before approving', async () => {
      const request = connectRequest({
        requestType: 'authenticate', reply: { mode: 'post_message' },
        authentication: { version: 1, audience: 'https://other.example/', challenge: 'c'.repeat(32) },
      });
      await expect(approvePopupConnectRequest('did:dht:owner', request, 'https://app.example', 3600, {} as any))
        .rejects.toThrow('sign-in service does not match');
      expect(mocks.executeConnectApproval).not.toHaveBeenCalled();
      expect(mocks.executeConnectAuthentication).not.toHaveBeenCalled();
    });

    it('preserves the wire request for combined proof binding while passing verified origin separately', async () => {
      const request = connectRequest({
        reply: { mode: 'post_message' },
        authentication: { version: 1, audience: 'https://app.example/', challenge: 'c'.repeat(32) },
      });
      const original = structuredClone(request);
      await approvePopupConnectRequest('did:dht:owner', request, 'https://app.example', 3600, {} as any);
      expect(mocks.executeConnectApproval).toHaveBeenCalledWith(expect.objectContaining({
        request: original, verifiedRequesterOrigin: 'https://app.example',
      }));
      expect(request).toEqual(original);
      expect(mocks.executeConnectAuthentication).not.toHaveBeenCalled();
    });
    it('passes the transport origin separately for permission-only approval and seals the original request', async () => {
      const agent = { id: 'agent-1' } as any;
      const request = connectRequest({ reply: { mode: 'post_message' } });
      const originalRequest = structuredClone(request);

      await expect(
        approvePopupConnectRequest(
          'did:dht:alice',
          request,
          'https://app.example',
          604_800,
          agent,
          ['https://example.com/modules/tasks'],
        ),
      ).resolves.toBe('sealed-response-jwe');

      expect(mocks.executeConnectApproval).toHaveBeenCalledWith({
        agent,
        approvedModuleOverrides : ['https://example.com/modules/tasks'],
        approvedSessionTtlSeconds : 604_800,
        providerDid               : 'did:dht:alice',
        request                   : originalRequest,
        verifiedRequesterOrigin   : 'https://app.example',
        transport                 : 'postMessage',
      });
      expect(mocks.executeConnectApproval.mock.calls[0][0].request)
        .not.toHaveProperty('requestedSessionTtlSeconds');
      const sealArgs = mocks.sealApprovedResponse.mock.calls[0][0];
      expect(sealArgs.request).toEqual(request);
      expect(sealArgs.request).not.toBe(request);
      expect(sealArgs.handshakeKey).toBeUndefined();
      expect(request).toEqual(originalRequest);
    });

    it('never retries the popup ceremony', async () => {
      mocks.executeConnectApproval.mockRejectedValue(new Error('fetch failed: ECONNRESET'));

      await expect(
        approvePopupConnectRequest(
          'did:dht:alice',
          connectRequest({ reply: { mode: 'post_message' } }),
          'https://app.example',
          3_600,
          { id: 'agent-1' } as any,
        ),
      ).rejects.toThrow('ECONNRESET');
      expect(mocks.executeConnectApproval).toHaveBeenCalledTimes(1);
    });

    it('forwards onProgress to executeConnectApproval for popup requests', async () => {
      const onProgress = vi.fn();
      const agent = { id: 'agent-1' } as any;
      const request = connectRequest({ reply: { mode: 'post_message' } });

      await approvePopupConnectRequest(
        'did:dht:alice',
        request,
        'https://app.example',
        3_600,
        agent,
        [],
        { onProgress },
      );

      expect(mocks.executeConnectApproval).toHaveBeenCalledWith(expect.objectContaining({
        agent,
        providerDid: 'did:dht:alice',
        verifiedRequesterOrigin: 'https://app.example',
        onProgress,
      }));
    });

    it('still seals and returns the primary popup approval if afterPrimaryApproval throws', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        await expect(
          approvePopupConnectRequest(
            'did:dht:alice',
            connectRequest({ reply: { mode: 'post_message' } }),
            'https://app.example',
            3_600,
            { id: 'agent-1' } as any,
            [],
            {
              afterPrimaryApproval: async () => {
                throw new Error('Unexpected cross-device crash');
              },
            },
          ),
        ).resolves.toBe('sealed-response-jwe');
        expect(mocks.sealApprovedResponse).toHaveBeenCalledOnce();
        expect(warnSpy).toHaveBeenCalled();
      } finally {
        warnSpy.mockRestore();
      }
    });
  });

  describe('denyConnectRequest', () => {
    it('posts the deny token to a validated callback', async () => {
      await denyConnectRequest('https://relay.example/connect/callback', 'state-1');

      expect(mocks.postRelayResponse).toHaveBeenCalledWith(expect.objectContaining({
        callbackUrl : 'https://relay.example/connect/callback',
        state       : 'state-1',
        idToken     : 'DENIED',
        fetchFn     : expect.any(Function),
      }));
    });

    it('refuses unsafe callback URLs without posting', async () => {
      await expect(denyConnectRequest('http://remote.example/callback', 'state-1'))
        .rejects.toThrow('Connect callback URL must use HTTPS');
      expect(mocks.postRelayResponse).not.toHaveBeenCalled();
    });
  });

  describe('isTrustedDappOrigin', () => {
    it('accepts HTTPS and local development origins', () => {
      expect(isTrustedDappOrigin('https://app.example')).toBe(true);
      expect(isTrustedDappOrigin('http://localhost:5173')).toBe(true);
      expect(isTrustedDappOrigin('http://127.0.0.1:8080')).toBe(true);
      expect(isTrustedDappOrigin('http://[::1]:5173')).toBe(true);
    });

    it('rejects everything else', () => {
      expect(isTrustedDappOrigin('http://remote.example')).toBe(false);
      expect(isTrustedDappOrigin('null')).toBe(false);
      expect(isTrustedDappOrigin('')).toBe(false);
      expect(isTrustedDappOrigin('https://app.example/path')).toBe(false);
      expect(isTrustedDappOrigin('not-a-url')).toBe(false);
    });
  });
});
