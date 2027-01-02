import { beforeAll, describe, expect, it, vi } from 'vitest';
import { RSABSSA } from '@cloudflare/blindrsa-ts';

import {
  DEFAULT_MINT_URL,
  formatKeyId,
  fromBase64Url,
  type MintConfigDocument,
  STORAGE_UNIT_AGENT,
  STORAGE_UNIT_PRIMARY,
  toBase64Url,
} from '@/lib/blind-tokens';
import { BLIND_TOKENS_SECRET_KEY, getVaultSummary, loadBlindTokenVault } from '@/enbox/blind-token-vault';
import {
  applyStorageHandoff,
  formatHandoffBadgeLabel,
  readStorageHandoffId,
  requestOpenerStorageHandoff,
  resolveStorageHandoffPreview,
  validateStorageHandoffId,
} from '../storage-handoff';

function createMemoryVaultAgent() {
  const store = new Map<string, Uint8Array>();
  return {
    agentDid: { uri: 'did:dht:agent' },
    secrets: {
      get: vi.fn(async (key: string) => store.get(key)),
      put: vi.fn(async (key: string, value: Uint8Array) => { store.set(key, value); }),
    },
    sync: { refreshIdentityRouting: vi.fn(async () => {}) },
    _store: store,
  };
}

describe('storage-handoff', () => {
  let config: MintConfigDocument;
  let rsaKeys: Map<string, CryptoKeyPair>;
  const suite = RSABSSA.SHA384.PSS.Randomized({ supportsRSARAW: false });

  beforeAll(async () => {
    rsaKeys = new Map();
    const keys = [];
    const specs = [
      { aud: 'dwn-cf-east', unit: STORAGE_UNIT_PRIMARY, epoch: '2026-Q4' },
      { aud: 'dwn-cf-west', unit: STORAGE_UNIT_PRIMARY, epoch: '2026-Q4' },
      { aud: 'dwn-cf-east', unit: STORAGE_UNIT_AGENT, epoch: '2026-Q4' },
      { aud: 'dwn-cf-west', unit: STORAGE_UNIT_AGENT, epoch: '2026-Q4' },
    ];
    for (const s of specs) {
      const kid = formatKeyId(s.aud, s.unit, s.epoch);
      const pair = await RSABSSA.SHA384.generateKey({ modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) });
      rsaKeys.set(kid, pair);
      const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
      keys.push({
        kty: 'RSA' as const, n: jwk.n!, e: jwk.e!, alg: 'PS384' as const, use: 'sig' as const,
        kid, aud: s.aud, unit: s.unit, epoch: s.epoch,
        notAfter: '2027-01-01T00:00:00.000Z', redeemBefore: '2028-01-01T00:00:00.000Z', active: true,
      });
    }
    config = {
      version: 2, issuer: DEFAULT_MINT_URL, suite: 'RSABSSA-SHA384-PSS-Randomized',
      units: specs.map(({ aud, unit }) => ({ aud, unit })), currentEpoch: '2026-Q4',
      keys, issuedAt: '2026-10-01T00:00:00.000Z',
    };
  }, 30_000);

  it('validates and reads URL-safe <= 64 char ?st=<handoffId> values', () => {
    expect(validateStorageHandoffId('abcDEF_0123-xyz')).toBe('abcDEF_0123-xyz');
    expect(validateStorageHandoffId('a'.repeat(64))).toBe('a'.repeat(64));
    expect(validateStorageHandoffId('a'.repeat(65))).toBeUndefined();
    expect(validateStorageHandoffId('has.dot')).toBeUndefined();
    expect(validateStorageHandoffId('has/slash')).toBeUndefined();
    expect(readStorageHandoffId('https://wallet.enbox.id/connect/app?st=handoff_24chars_valid#request_uri=abc')).toBe('handoff_24chars_valid');
    expect(readStorageHandoffId('?st=storage_123')).toBe('storage_123');
    expect(readStorageHandoffId('?other=1')).toBeUndefined();
    expect(formatHandoffBadgeLabel([{ aud: 'dwn-cf-east', unit: STORAGE_UNIT_PRIMARY, count: 1 }]))
      .toBe('Includes 1 GB cloud storage for 1 year');
  });

  it('requests { handoffId } from window.opener with origin/source check and 500ms timeout', async () => {
    const originalOpener = window.opener;
    try {
      // No opener -> null immediately
      Object.defineProperty(window, 'opener', { configurable: true, value: null });
      expect(await requestOpenerStorageHandoff('https://app.example')).toBeNull();

      // Valid opener reply
      const postMessage = vi.fn((payload: { type: string }, targetOrigin: string) => {
        expect(payload).toEqual({ type: 'enbox:get-storage-handoff' });
        expect(targetOrigin).toBe('https://app.example');
        window.dispatchEvent(new MessageEvent('message', {
          origin: 'https://evil.example',
          source: fakeOpener as unknown as Window,
          data: { type: 'enbox:storage-handoff', handoffId: 'wrong-origin' },
        }));
        window.dispatchEvent(new MessageEvent('message', {
          origin: 'https://app.example',
          source: fakeOpener as unknown as Window,
          data: { type: 'enbox:storage-handoff', handoffId: 'validHandoff_24chars' },
        }));
      });
      const fakeOpener = { postMessage };
      Object.defineProperty(window, 'opener', { configurable: true, value: fakeOpener });

      expect(await requestOpenerStorageHandoff('https://app.example', 200)).toBe('validHandoff_24chars');

      // Timeout when opener ignores message
      const silentOpener = { postMessage: vi.fn() };
      Object.defineProperty(window, 'opener', { configurable: true, value: silentOpener });
      expect(await requestOpenerStorageHandoff('https://app.example', 30)).toBeNull();
    } finally {
      Object.defineProperty(window, 'opener', { configurable: true, value: originalOpener });
    }
  });

  it('applies handoff from DEFAULT_MINT_URL (saving to vault first, depositing 1gb->ownerDid and 50mb->agentDid) and is non-fatal on 404/410', async () => {
    const vault = createMemoryVaultAgent();
    const grants = [
      { aud: 'dwn-cf-east', unit: STORAGE_UNIT_PRIMARY, count: 1 },
      { aud: 'dwn-cf-west', unit: STORAGE_UNIT_PRIMARY, count: 1 },
      { aud: 'dwn-cf-east', unit: STORAGE_UNIT_AGENT, count: 1 },
      { aud: 'dwn-cf-west', unit: STORAGE_UNIT_AGENT, count: 1 },
    ];
    const deposited: Array<{ url: string; did: string; kid: string }> = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === `${DEFAULT_MINT_URL}/.well-known/mint-config.json`) return new Response(JSON.stringify(config), { status: 200 });
      if (url === `${DEFAULT_MINT_URL}/v1/handoff/expired410`) return new Response(JSON.stringify({ code: 'HandoffExpiredOrUsed' }), { status: 410 });
      if (url === `${DEFAULT_MINT_URL}/v1/handoff/missing404`) return new Response(JSON.stringify({ code: 'HandoffNotFound' }), { status: 404 });
      if (url === `${DEFAULT_MINT_URL}/v1/handoff/validHandoff24`) {
        return new Response(JSON.stringify({ valid: true, scope: 'storage', grants, expiresAt: '2027-01-01T00:00:00.000Z' }), { status: 200 });
      }
      if (url === `${DEFAULT_MINT_URL}/v1/invites/redeem`) {
        const body = JSON.parse(String(init?.body)) as { handoffId?: string; outputs: Array<{ kid: string; blindedMsg: string }> };
        if (body.handoffId === 'expired410') return new Response(JSON.stringify({ code: 'HandoffExpiredOrUsed' }), { status: 410 });
        const signatures = await Promise.all(body.outputs.map(async (o) => ({
          kid: o.kid,
          blindSig: toBase64Url(await suite.blindSign(rsaKeys.get(o.kid)!.privateKey, fromBase64Url(o.blindedMsg))),
        })));
        return new Response(JSON.stringify({ epoch: '2026-Q4', scope: 'storage', signatures }), { status: 200 });
      }
      if (url === 'https://cf-east.dwn.enbox.id/info') {
        return new Response(JSON.stringify({
          registrationRequirements: ['blind-token-v1'],
          blindToken: { audience: 'dwn-cf-east', issuerUrls: [DEFAULT_MINT_URL], units: [], registrationUrl: 'https://cf-east.dwn.enbox.id/registration', quotaUrl: 'https://cf-east.dwn.enbox.id/registration/quota' },
        }), { status: 200 });
      }
      if (url === 'https://cf-west.dwn.enbox.id/info') {
        return new Response(JSON.stringify({
          registrationRequirements: ['blind-token-v1'],
          blindToken: { audience: 'dwn-cf-west', issuerUrls: [DEFAULT_MINT_URL], units: [], registrationUrl: 'https://cf-west.dwn.enbox.id/registration', quotaUrl: 'https://cf-west.dwn.enbox.id/registration/quota' },
        }), { status: 200 });
      }
      if (url.endsWith('/registration')) {
        const body = JSON.parse(String(init?.body)) as { registrationData: { did: string }; blindTokens: Array<{ kid: string }> };
        deposited.push({ url, did: body.registrationData.did, kid: body.blindTokens[0]!.kid });
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      return new Response('missing', { status: 404 });
    });

    expect(await resolveStorageHandoffPreview('missing404', { fetchFn: fetchMock as unknown as typeof fetch })).toBeNull();
    expect(await applyStorageHandoff({
      handoffId: 'expired410', ownerDid: 'did:dht:owner', agentDid: 'did:dht:agent',
      endpoints: ['https://cf-east.dwn.enbox.id'], vault, fetchFn: fetchMock as unknown as typeof fetch,
    })).toEqual({ status: 'unavailable' });

    const applied = await applyStorageHandoff({
      handoffId: 'validHandoff24',
      ownerDid: 'did:dht:owner',
      agentDid: 'did:dht:agent',
      endpoints: ['https://cf-east.dwn.enbox.id', 'https://cf-west.dwn.enbox.id'],
      vault,
      fetchFn: fetchMock as unknown as typeof fetch,
    });
    expect(applied.status).toBe('applied');
    if (applied.status === 'applied') {
      expect(applied.deposited).toHaveLength(4);
      expect(applied.remainingTokens).toBe(0);
    }
    expect(vault._store.has(BLIND_TOKENS_SECRET_KEY)).toBe(true);
    expect((await loadBlindTokenVault(vault)).tokens).toHaveLength(0);
    expect(deposited).toEqual([
      { url: 'https://cf-east.dwn.enbox.id/registration', did: 'did:dht:owner', kid: 'dwn-cf-east:storage-1gb-1yr:2026-Q4' },
      { url: 'https://cf-east.dwn.enbox.id/registration', did: 'did:dht:agent', kid: 'dwn-cf-east:storage-50mb-1yr:2026-Q4' },
      { url: 'https://cf-west.dwn.enbox.id/registration', did: 'did:dht:owner', kid: 'dwn-cf-west:storage-1gb-1yr:2026-Q4' },
      { url: 'https://cf-west.dwn.enbox.id/registration', did: 'did:dht:agent', kid: 'dwn-cf-west:storage-50mb-1yr:2026-Q4' },
    ]);

    // When Mint redeem fails transiently during applyStorageHandoff, pendingRedeem records ownerDid so Bob never sees Alice's handoff.
    const dropFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === `${DEFAULT_MINT_URL}/.well-known/mint-config.json`) return new Response(JSON.stringify(config), { status: 200 });
      if (url === `${DEFAULT_MINT_URL}/v1/handoff/droppedForAlice`) {
        return new Response(JSON.stringify({ valid: true, scope: 'storage', grants, expiresAt: '2027-01-01T00:00:00.000Z' }), { status: 200 });
      }
      if (url === `${DEFAULT_MINT_URL}/v1/invites/redeem`) return new Response(JSON.stringify({ code: 'UpstreamError' }), { status: 503 });
      return new Response('missing', { status: 404 });
    });
    await expect(applyStorageHandoff({
      handoffId: 'droppedForAlice', ownerDid: 'did:dht:alice', agentDid: 'did:dht:agent',
      endpoints: ['https://cf-east.dwn.enbox.id'], vault, fetchFn: dropFetch as unknown as typeof fetch,
    })).rejects.toThrow(/503/);
    expect((await loadBlindTokenVault(vault)).pendingRedeem?.targetOwnerDid).toBe('did:dht:alice');
    expect((await getVaultSummary(vault, Date.now(), ['did:dht:bob', 'did:dht:agent'])).pendingHandoffId).toBeUndefined();
    expect((await getVaultSummary(vault, Date.now(), ['did:dht:alice', 'did:dht:agent'])).pendingHandoffId).toBe('droppedForAlice');
  }, 30_000);
});
