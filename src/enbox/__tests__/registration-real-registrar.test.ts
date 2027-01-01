/**
 * Real-registrar tests (NO vi.mock of @enbox/dwn-clients) exercising the
 * published DwnRegistrar over mocked HTTP for PoW-only, PoW + ToS, and
 * provider-auth + ToS registration.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Effect, Layer } from 'effect';

import {
  ensureRegistrationEffect,
  isRegistrationCancelledError,
  POW_REGISTRATION_STATUS,
  type RegistrationExecutionOptions,
} from '../registration';
import { runEnboxPromise } from '../effect/runtime';
import { RegistrationTokenStore, currentAgentLayer } from '../effect/services';
import type { RegistrationTokenData } from '../types';
import { sha256Hex } from '@/lib/dwn-gate';

function createAgent(serverInfo: Record<string, unknown>) {
  return {
    agentDid: { uri: 'did:dht:real-registrar-agent' },
    rpc: { getServerInfo: vi.fn(async () => serverInfo) },
  };
}

function runRealRegistration(
  serverInfo: Record<string, unknown>,
  endpoint: string,
  options?: RegistrationExecutionOptions,
  initialTokens: Record<string, RegistrationTokenData> = {},
) {
  const agent = createAgent(serverInfo);
  const storeLayer = Layer.succeed(RegistrationTokenStore, {
    get: Effect.sync(() => ({ ...initialTokens })),
    set: () => Effect.void,
  });
  return runEnboxPromise(
    ensureRegistrationEffect([endpoint], ['did:dht:real-registrar-agent'], options).pipe(
      Effect.provide(Layer.merge(currentAgentLayer(agent as never), storeLayer)),
    ),
  );
}

describe('ensureRegistrationEffect with real @enbox/dwn-clients DwnRegistrar', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('completes PoW-only registration without fetching /registration/terms-of-service', async () => {
    const endpoint = 'https://pow-only.example';
    let tosFetched = false;
    let postedBody: Record<string, unknown> | undefined;

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === `${endpoint}/registration/terms-of-service`) {
        tosFetched = true;
        return new Response('Not Found', { status: 404 });
      }
      if (url === `${endpoint}/registration/proof-of-work`) {
        return new Response(JSON.stringify({
          challengeNonce: '00112233445566778899aabbccddeeff',
          maximumAllowedHashValue: 'f'.repeat(64),
        }), { status: 200 });
      }
      if (url === `${endpoint}/registration` && init?.method === 'POST') {
        postedBody = JSON.parse(String(init.body)) as Record<string, unknown>;
        return new Response(null, { status: 200 });
      }
      return new Response('missing', { status: 404 });
    }));

    const serverInfo = { registrationRequirements: ['proof-of-work-sha256-v0'] };
    await expect(runRealRegistration(serverInfo, endpoint, { serverInfoByEndpoint: { [endpoint]: serverInfo as never } }))
      .resolves.toEqual({ failed: 0, succeeded: 1 });

    expect(tosFetched).toBe(false);
    expect((postedBody?.registrationData as Record<string, unknown>)?.did).toBe('did:dht:real-registrar-agent');
    expect((postedBody?.registrationData as Record<string, unknown>)?.termsOfServiceHash).toBeUndefined();
  });

  it('sends exact accepted termsOfServiceHash during PoW + ToS registration without re-fetching terms', async () => {
    const endpoint = 'https://pow-tos-real.example';
    const acceptedHash = await sha256Hex('Real registrar Terms v1');
    let tosFetched = false;
    let postedBody: Record<string, unknown> | undefined;

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === `${endpoint}/registration/terms-of-service`) {
        tosFetched = true;
        return new Response('Should not re-fetch', { status: 200 });
      }
      if (url === `${endpoint}/registration/proof-of-work`) {
        return new Response(JSON.stringify({
          challengeNonce: 'aabbccddeeff00112233445566778899',
          maximumAllowedHashValue: 'f'.repeat(64),
        }), { status: 200 });
      }
      if (url === `${endpoint}/registration` && init?.method === 'POST') {
        postedBody = JSON.parse(String(init.body)) as Record<string, unknown>;
        return new Response(null, { status: 200 });
      }
      return new Response('missing', { status: 404 });
    }));

    const serverInfo = { registrationRequirements: ['proof-of-work-sha256-v0', 'terms-of-service'] };
    await expect(runRealRegistration(serverInfo, endpoint, {
      serverInfoByEndpoint: { [endpoint]: serverInfo as never },
      acceptedTermsHashesByEndpoint: { [endpoint]: acceptedHash },
    })).resolves.toEqual({ failed: 0, succeeded: 1 });

    expect(tosFetched).toBe(false);
    expect((postedBody?.registrationData as Record<string, unknown>)?.termsOfServiceHash).toBe(acceptedHash);
  });

  it('sends exact accepted termsOfServiceHash during provider-auth + ToS registration', async () => {
    const endpoint = 'https://provider-tos-real.example';
    const acceptedHash = await sha256Hex('Provider auth Terms v1');
    let postedBody: Record<string, unknown> | undefined;

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === `${endpoint}/registration` && init?.method === 'POST') {
        postedBody = JSON.parse(String(init.body)) as Record<string, unknown>;
        return new Response(null, { status: 200 });
      }
      return new Response('missing', { status: 404 });
    }));

    const serverInfo = {
      registrationRequirements: ['provider-auth-v0', 'terms-of-service'],
      providerAuth: { authorizeUrl: `${endpoint}/authorize`, tokenUrl: `${endpoint}/token` },
    };
    await expect(runRealRegistration(
      serverInfo,
      endpoint,
      {
        serverInfoByEndpoint: { [endpoint]: serverInfo as never },
        acceptedTermsHashesByEndpoint: { [endpoint]: acceptedHash },
      },
      { [endpoint]: { registrationToken: 'prov-token-123', expiresAt: Date.now() + 600_000, tokenUrl: `${endpoint}/token` } },
    )).resolves.toEqual({ failed: 0, succeeded: 1 });

    expect(postedBody?.providerAuth).toEqual({ registrationToken: 'prov-token-123' });
    expect((postedBody?.registrationData as Record<string, unknown>)?.termsOfServiceHash).toBe(acceptedHash);
  });

  it('aborts real DwnRegistrar proof-of-work solving immediately on user cancellation and reports PoW status', async () => {
    const endpoint = 'https://pow-cancel-real.example';
    let postCount = 0;
    const statuses: string[] = [];
    const controller = new AbortController();

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === `${endpoint}/registration/proof-of-work`) {
        // Cancel shortly after the solver starts working on an impossible hash target.
        setTimeout(() => controller.abort(new DOMException('Registration cancelled.', 'AbortError')), 15);
        return new Response(JSON.stringify({
          challengeNonce: '00112233445566778899aabbccddeeff',
          maximumAllowedHashValue: '0'.repeat(64),
        }), { status: 200 });
      }
      if (url === `${endpoint}/registration` && init?.method === 'POST') {
        postCount += 1;
        return new Response(null, { status: 200 });
      }
      return new Response('missing', { status: 404 });
    }));

    const serverInfo = { registrationRequirements: ['proof-of-work-sha256-v0'] };
    let caught: unknown;
    try {
      await runRealRegistration(serverInfo, endpoint, {
        serverInfoByEndpoint: { [endpoint]: serverInfo as never },
        signal: controller.signal,
        onStatus: (msg) => { statuses.push(msg); },
      });
    } catch (error) {
      caught = error;
    }

    expect(isRegistrationCancelledError(caught)).toBe(true);
    expect(statuses).toEqual([POW_REGISTRATION_STATUS]);
    expect(postCount).toBe(0);
  });

  it('aborts real DwnRegistrar proof-of-work solving when powTimeoutMs expires without retrying', async () => {
    const endpoint = 'https://pow-timeout-real.example';
    let challengeFetches = 0;
    let postCount = 0;

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === `${endpoint}/registration/proof-of-work`) {
        challengeFetches += 1;
        return new Response(JSON.stringify({
          challengeNonce: '00112233445566778899aabbccddeeff',
          maximumAllowedHashValue: '0'.repeat(64),
        }), { status: 200 });
      }
      if (url === `${endpoint}/registration` && init?.method === 'POST') {
        postCount += 1;
        return new Response(null, { status: 200 });
      }
      return new Response('missing', { status: 404 });
    }));

    const serverInfo = { registrationRequirements: ['proof-of-work-sha256-v0'] };
    let caught: unknown;
    try {
      await runRealRegistration(serverInfo, endpoint, {
        serverInfoByEndpoint: { [endpoint]: serverInfo as never },
        powTimeoutMs: 25,
      });
    } catch (error) {
      caught = error;
    }

    expect(isRegistrationCancelledError(caught)).toBe(false);
    expect(challengeFetches).toBe(1);
    expect(postCount).toBe(0);
    const err = caught as Error & { cause?: { failures?: Array<{ message?: string }> } };
    expect(err.cause?.failures?.[0]?.message).toMatch(/Proof-of-work registration.*timed out/i);
  });
});
