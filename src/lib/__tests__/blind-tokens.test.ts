import { beforeAll, describe, expect, it, vi } from 'vitest';
import { RSABSSA } from '@cloudflare/blindrsa-ts';

import {
  assertTrustedMintUrl,
  BlindTokenHttpError,
  buildDidPopHeader,
  claimTypedInvite,
  fetchEndpointBlindTokenInfo,
  fetchEndpointQuota,
  fetchMintConfig,
  formatKeyId,
  fromBase64Url,
  getHeldTokenCountForDid,
  isPermanentTokenRejectionError,
  isPrimaryProfileDid,
  isTokenAlreadySpentError,
  isTokenReservationPendingError,
  isTrustedMintUrl,
  type MintConfigDocument,
  NON_DWN_INVITE_MESSAGE,
  NonDwnInviteError,
  parseKeyId,
  PENDING_INVITE_REPLAY_WINDOW_MS,
  type PendingInvitePersistence,
  type PendingInviteRedemption,
  postBlindTokenRegistration,
  preferredStorageUnitForDid,
  resolveMintUrl,
  STORAGE_UNIT_1GB_1YR,
  STORAGE_UNIT_50MB_1YR,
  summarizeStorageGrants,
  toBase64Url,
  verifyBlindTokenSignature,
} from '../blind-tokens';

async function makeMintFixture(epoch = '2026-Q4') {
  const rsaKeys = new Map<string, CryptoKeyPair>();
  const keys = [];
  const specs = [
    { aud: 'dwn-cf-east', unit: STORAGE_UNIT_1GB_1YR, epoch },
    { aud: 'dwn-cf-east', unit: STORAGE_UNIT_50MB_1YR, epoch },
    { aud: 'dwn-cf-west', unit: STORAGE_UNIT_1GB_1YR, epoch },
    { aud: 'dwn-cf-west', unit: STORAGE_UNIT_50MB_1YR, epoch },
    { aud: 'briand', unit: 'plan-13w', epoch },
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
        grants: [
          { aud: 'dwn-cf-east', unit: STORAGE_UNIT_1GB_1YR, count: 1 },
          { aud: 'dwn-cf-east', unit: STORAGE_UNIT_50MB_1YR, count: 1 },
          { aud: 'dwn-cf-west', unit: STORAGE_UNIT_1GB_1YR, count: 1 },
          { aud: 'dwn-cf-west', unit: STORAGE_UNIT_50MB_1YR, count: 1 },
        ],
      },
    },
    currentEpoch: epoch,
    keys,
    issuedAt: '2026-10-01T00:00:00.000Z',
  };

  return { config, rsaKeys };
}

function createMemoryPersistence(): PendingInvitePersistence & { map: Map<string, PendingInviteRedemption> } {
  const map = new Map<string, PendingInviteRedemption>();
  return {
    map,
    async load(hash) {
      return map.get(hash) ?? null;
    },
    async save(record) {
      map.set(record.inviteCodeHash, structuredClone(record));
    },
    async clear(hash) {
      map.delete(hash);
    },
  };
}

describe('blind-tokens (Mint v2)', () => {
  let fixtureQ4: Awaited<ReturnType<typeof makeMintFixture>>;
  let fixtureQ1: Awaited<ReturnType<typeof makeMintFixture>>;

  beforeAll(async () => {
    fixtureQ4 = await makeMintFixture('2026-Q4');
    fixtureQ1 = await makeMintFixture('2027-Q1');
  }, 30_000);

  it('parses key IDs and derives human-readable storage grant summaries from token units', () => {
    const kid = formatKeyId('dwn-cf-east', STORAGE_UNIT_1GB_1YR, '2026-Q4');
    expect(kid).toBe('dwn-cf-east:storage-1gb-1yr:2026-Q4');
    expect(parseKeyId(kid)).toEqual({
      kid,
      aud: 'dwn-cf-east',
      unit: STORAGE_UNIT_1GB_1YR,
      epoch: '2026-Q4',
    });
    expect(parseKeyId('invalid-kid')).toBeNull();

    const summary = summarizeStorageGrants([
      { aud: 'dwn-cf-east', unit: STORAGE_UNIT_1GB_1YR, count: 1 },
      { aud: 'dwn-cf-east', unit: STORAGE_UNIT_50MB_1YR, count: 1 },
      { aud: 'dwn-cf-west', unit: STORAGE_UNIT_1GB_1YR, count: 1 },
      { aud: 'dwn-cf-west', unit: STORAGE_UNIT_50MB_1YR, count: 1 },
    ]);
    expect(summary.hasNonDwnGrants).toBe(false);
    expect(summary.nodeCount).toBe(2);
    expect(summary.totalTokenCount).toBe(4);
    expect(summary.shortBadge).toBe('1 GiB/yr');
    expect(summary.detailSummary).toBe('1 GiB + 50 MiB sync per node (1 year)');
  });

  it('redeems a 4-token dwn-storage-1gb-1yr invite in 1 RT and verifies finalized RSABSSA signatures', async () => {
    const { config, rsaKeys } = fixtureQ4;
    const suite = RSABSSA.SHA384.PSS.Randomized({ supportsRSARAW: false });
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
      return new Response('not found', { status: 404 });
    });

    const claimed = await claimTypedInvite({
      mintUrl: 'https://mint.enbox.id',
      inviteCode: 'STORAGE-1GB-CODE',
      fetchFn: fetchMock as unknown as typeof fetch,
    });

    expect(claimed.tokens).toHaveLength(4);
    expect(claimed.tokens.map((t) => t.kid)).toEqual([
      'dwn-cf-east:storage-1gb-1yr:2026-Q4',
      'dwn-cf-east:storage-50mb-1yr:2026-Q4',
      'dwn-cf-west:storage-1gb-1yr:2026-Q4',
      'dwn-cf-west:storage-50mb-1yr:2026-Q4',
    ]);

    for (const token of claimed.tokens) {
      const kp = rsaKeys.get(token.kid)!;
      const valid = await suite.verify(
        kp.publicKey,
        fromBase64Url(token.sig),
        fromBase64Url(token.msg),
      );
      expect(valid).toBe(true);
    }
  }, 30_000);

  it('persists PreparedBlindState before redeem so dropped responses resend identical outputs and replay even across quarter rollover', async () => {
    const suite = RSABSSA.SHA384.PSS.Randomized({ supportsRSARAW: false });
    const persistence = createMemoryPersistence();
    const grants = [
      { aud: 'dwn-cf-east', unit: STORAGE_UNIT_1GB_1YR, count: 1 },
      { aud: 'dwn-cf-west', unit: STORAGE_UNIT_1GB_1YR, count: 1 },
    ];

    let firstOutputsJson: string | null = null;
    let savedReplaySignatures: Array<{ kid: string; blindSig: string }> | null = null;
    let rolledOver = false;
    let redeemAttempts = 0;

    const rolloverConfig: MintConfigDocument = {
      ...fixtureQ1.config,
      keys: [
        ...fixtureQ4.config.keys.map((k) => ({ ...k, active: false })),
        ...fixtureQ1.config.keys,
      ],
    };

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/.well-known/mint-config.json')) {
        return new Response(JSON.stringify(rolledOver ? rolloverConfig : fixtureQ4.config), { status: 200 });
      }
      if (url.endsWith('/v1/invites/info')) {
        return new Response(
          JSON.stringify({ valid: true, template: 'dwn-storage-1gb-1yr', grants, remainingUses: 1, expiresAt: null }),
          { status: 200 },
        );
      }
      if (url.endsWith('/v1/invites/redeem')) {
        redeemAttempts += 1;
        const body = JSON.parse(String(init?.body)) as {
          outputs: Array<{ kid: string; blindedMsg: string }>;
        };
        const serialized = JSON.stringify(body.outputs);
        if (redeemAttempts === 1) {
          firstOutputsJson = serialized;
          // Server actually signed & cached idempotency receipt, then response dropped!
          savedReplaySignatures = await Promise.all(
            body.outputs.map(async (out) => {
              const kp = fixtureQ4.rsaKeys.get(out.kid)!;
              const blindSig = await suite.blindSign(kp.privateKey, fromBase64Url(out.blindedMsg));
              return { kid: out.kid, blindSig: toBase64Url(blindSig) };
            }),
          );
          throw new Error('Network connection reset');
        }
        // Retry must send IDENTICAL outputs and receive the cached Q4 signatures even after Q1 rollover!
        expect(serialized).toBe(firstOutputsJson);
        return new Response(JSON.stringify({ signatures: savedReplaySignatures }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    });

    await expect(
      claimTypedInvite({
        mintUrl: 'https://mint.enbox.id',
        inviteCode: 'DROPPED-CODE',
        persistence,
        fetchFn: fetchMock as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/Network connection reset/);

    // PreparedBlindState must remain persisted until unblinded tokens are obtained.
    expect(persistence.map.size).toBe(1);

    // Quarter rolls over before retry!
    rolledOver = true;
    const retried = await claimTypedInvite({
      mintUrl: 'https://mint.enbox.id',
      inviteCode: 'DROPPED-CODE',
      persistence,
      fetchFn: fetchMock as unknown as typeof fetch,
    });

    expect(retried.tokens).toHaveLength(2);
    expect(retried.tokens.every((t) => parseKeyId(t.kid)?.epoch === '2026-Q4')).toBe(true);
    // Persisted blinding state (`inv`) wiped cleanly once unblinded.
    expect(persistence.map.size).toBe(0);
    for (const token of retried.tokens) {
      const kp = fixtureQ4.rsaKeys.get(token.kid)!;
      expect(await suite.verify(kp.publicKey, fromBase64Url(token.sig), fromBase64Url(token.msg))).toBe(true);
    }
  }, 30_000);

  it('refetches mint-config.json with cache: no-store and re-blinds once on 400 InvalidOutputKey at quarter rollover', async () => {
    const suite = RSABSSA.SHA384.PSS.Randomized({ supportsRSARAW: false });
    const grants = [{ aud: 'dwn-cf-east', unit: STORAGE_UNIT_1GB_1YR, count: 1 }];
    const configCaches: Array<RequestCache | undefined> = [];
    let redeemCalls = 0;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/.well-known/mint-config.json')) {
        configCaches.push(init?.cache);
        // First fetch returns stale Q4 config; no-store refetch returns fresh Q1 config!
        return new Response(
          JSON.stringify(init?.cache === 'no-store' ? fixtureQ1.config : fixtureQ4.config),
          { status: 200 },
        );
      }
      if (url.endsWith('/v1/invites/info')) {
        return new Response(
          JSON.stringify({ valid: true, template: 'dwn-storage-1gb-1yr', grants, remainingUses: 1, expiresAt: null }),
          { status: 200 },
        );
      }
      if (url.endsWith('/v1/invites/redeem')) {
        redeemCalls += 1;
        const body = JSON.parse(String(init?.body)) as {
          outputs: Array<{ kid: string; blindedMsg: string }>;
        };
        if (body.outputs.some((o) => parseKeyId(o.kid)?.epoch === '2026-Q4')) {
          return new Response(
            JSON.stringify({ code: 'InvalidOutputKey', message: 'Key 2026-Q4 is inactive' }),
            { status: 400 },
          );
        }
        const signatures = await Promise.all(
          body.outputs.map(async (out) => {
            const kp = fixtureQ1.rsaKeys.get(out.kid)!;
            const blindSig = await suite.blindSign(kp.privateKey, fromBase64Url(out.blindedMsg));
            return { kid: out.kid, blindSig: toBase64Url(blindSig) };
          }),
        );
        return new Response(JSON.stringify({ signatures }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    });

    const claimed = await claimTypedInvite({
      mintUrl: 'https://mint.enbox.id',
      inviteCode: 'ROLLOVER-CODE',
      fetchFn: fetchMock as unknown as typeof fetch,
    });

    expect(redeemCalls).toBe(2);
    expect(configCaches).toEqual([undefined, 'no-store']);
    expect(claimed.tokens[0]!.kid).toBe('dwn-cf-east:storage-1gb-1yr:2027-Q1');
  }, 30_000);

  it('surfaces a clear reissue/support message and clears pending state when retrying after the 5-minute idempotency window expires', async () => {
    const persistence = createMemoryPersistence();
    const grants = [{ aud: 'dwn-cf-east', unit: STORAGE_UNIT_1GB_1YR, count: 1 }];
    let attempt = 0;

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/.well-known/mint-config.json')) {
        return new Response(JSON.stringify(fixtureQ4.config), { status: 200 });
      }
      if (url.endsWith('/v1/invites/info')) {
        return new Response(
          JSON.stringify({ valid: true, template: 'dwn-storage-1gb-1yr', grants, remainingUses: 1, expiresAt: null }),
          { status: 200 },
        );
      }
      if (url.endsWith('/v1/invites/redeem')) {
        attempt += 1;
        if (attempt === 1) throw new Error('offline');
        return new Response(
          JSON.stringify({ code: 'InviteExhausted', message: 'Invite has no remaining uses' }),
          { status: 409 },
        );
      }
      return new Response('not found', { status: 404 });
    });

    await expect(
      claimTypedInvite({
        mintUrl: 'https://mint.enbox.id',
        inviteCode: 'EXPIRED-RETRY-CODE',
        persistence,
        fetchFn: fetchMock as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/offline/);
    expect(persistence.map.size).toBe(1);

    await expect(
      claimTypedInvite({
        mintUrl: 'https://mint.enbox.id',
        inviteCode: 'EXPIRED-RETRY-CODE',
        persistence,
        fetchFn: fetchMock as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/5-minute retry window has expired/i);
    expect(persistence.map.size).toBe(0);
  }, 30_000);

  it('refuses to consume invites containing non-dwn audiences (e.g. app bundles) without calling /v1/invites/redeem', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/v1/invites/info')) {
        return new Response(
          JSON.stringify({
            valid: true,
            template: 'app-bundle',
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
      throw new Error(`Unexpected request to ${url}`);
    });

    await expect(
      claimTypedInvite({
        mintUrl: 'https://mint.enbox.id',
        inviteCode: 'APP-BUNDLE-CODE',
        fetchFn: fetchMock as unknown as typeof fetch,
      }),
    ).rejects.toThrow(new NonDwnInviteError(['partner-app'], NON_DWN_INVITE_MESSAGE));

    // Confirm /v1/invites/redeem was NEVER called!
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]![0])).toContain('/v1/invites/info');
  });

  it('enforces trusted Mint allowlist and verifies RSABSSA RSA-PSS SHA-384 token signatures', async () => {
    // Default trusted Mint allowlist strictly matches DEFAULT_MINT_URL (normalized origin).
    expect(isTrustedMintUrl('https://mint.enbox.id')).toBe(true);
    expect(isTrustedMintUrl('https://MINT.ENBOX.ID/')).toBe(true);
    expect(isTrustedMintUrl('https://mint.enbox.id:443/')).toBe(true);
    expect(isTrustedMintUrl('https://evil-mint.example')).toBe(false);
    expect(isTrustedMintUrl('https://mint.enbox.id/injected-path')).toBe(false);
    expect(isTrustedMintUrl('http://mint.enbox.id')).toBe(false);
    expect(() => assertTrustedMintUrl('https://evil-mint.example')).toThrow(/Untrusted storage mint URL/i);

    // Malformed entries in trustedMintUrls are skipped without invalidating valid entries.
    const mixedAllowlist = ['not-a-url', 'http://insecure.example', 'https://custom-mint.example/'];
    expect(isTrustedMintUrl('https://custom-mint.example', mixedAllowlist)).toBe(true);
    expect(assertTrustedMintUrl('https://custom-mint.example/', mixedAllowlist)).toBe('https://custom-mint.example');
    expect(() => assertTrustedMintUrl('https://evil-mint.example', mixedAllowlist)).toThrow(/Untrusted storage mint URL/i);

    // Genuine RSABSSA token verifies cleanly via WebCrypto RSA-PSS SHA-384 (saltLength: 48).
    const suite = RSABSSA.SHA384.PSS.Randomized({ supportsRSARAW: false });
    const kid = formatKeyId('dwn-cf-east', STORAGE_UNIT_1GB_1YR, '2026-Q4');
    const kp = fixtureQ4.rsaKeys.get(kid)!;
    const preparedMsg = suite.prepare(crypto.getRandomValues(new Uint8Array(32)));
    const { blindedMsg, inv } = await suite.blind(kp.publicKey, preparedMsg);
    const blindSig = await suite.blindSign(kp.privateKey, blindedMsg);
    const sig = await suite.finalize(kp.publicKey, preparedMsg, blindSig, inv);
    const validToken = { kid, msg: toBase64Url(preparedMsg), sig: toBase64Url(sig) };

    const validRes = await verifyBlindTokenSignature(validToken, fixtureQ4.config, {
      nowMs: Date.parse('2026-11-01T00:00:00.000Z'),
    });
    expect(validRes.valid).toBe(true);

    // Non-canonical base64url (non-zero trailing unused bits on 64-byte / 86-char msg) is rejected.
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const lastIdx = alphabet.indexOf(validToken.msg[validToken.msg.length - 1]!);
    const nonCanonicalChar = alphabet[lastIdx ^ 1]!;
    const nonCanonicalMsg = `${validToken.msg.slice(0, -1)}${nonCanonicalChar}`;
    expect(() => fromBase64Url(nonCanonicalMsg)).toThrow(/Non-canonical base64url/i);
    const nonCanonicalRes = await verifyBlindTokenSignature(
      { ...validToken, msg: nonCanonicalMsg },
      fixtureQ4.config,
      { nowMs: Date.parse('2026-11-01T00:00:00.000Z') },
    );
    expect(nonCanonicalRes).toMatchObject({ valid: false, code: 'MalformedToken' });

    // Tampered signature rejected.
    const badSigBytes = sig.slice();
    badSigBytes[0] = (badSigBytes[0]! ^ 0xff) & 0xff;
    const forgedSig = await verifyBlindTokenSignature(
      { ...validToken, sig: toBase64Url(badSigBytes) },
      fixtureQ4.config,
      { nowMs: Date.parse('2026-11-01T00:00:00.000Z') },
    );
    expect(forgedSig).toMatchObject({ valid: false, code: 'InvalidSignature' });

    // Tampered message rejected.
    const badMsgBytes = preparedMsg.slice();
    badMsgBytes[0] = (badMsgBytes[0]! ^ 0xff) & 0xff;
    const forgedMsg = await verifyBlindTokenSignature(
      { ...validToken, msg: toBase64Url(badMsgBytes) },
      fixtureQ4.config,
      { nowMs: Date.parse('2026-11-01T00:00:00.000Z') },
    );
    expect(forgedMsg).toMatchObject({ valid: false, code: 'InvalidSignature' });

    // Expired redeemBefore rejected.
    const expired = await verifyBlindTokenSignature(validToken, fixtureQ4.config, {
      nowMs: Date.parse('2029-01-01T00:00:00.000Z'),
    });
    expect(expired).toMatchObject({ valid: false, code: 'TokenExpired' });

    // Unknown kid rejected.
    const unknownKid = await verifyBlindTokenSignature(
      { ...validToken, kid: formatKeyId('dwn-cf-east', STORAGE_UNIT_1GB_1YR, '2027-Q1') },
      fixtureQ4.config,
      { nowMs: Date.parse('2026-11-01T00:00:00.000Z') },
    );
    expect(unknownKid).toMatchObject({ valid: false, code: 'UnknownKeyId' });

    // Non-DWN audience rejected.
    const nonDwn = await verifyBlindTokenSignature(
      { ...validToken, kid: formatKeyId('briand', 'plan-13w', '2026-Q4') },
      fixtureQ4.config,
      { nowMs: Date.parse('2026-11-01T00:00:00.000Z') },
    );
    expect(nonDwn).toMatchObject({ valid: false, code: 'InvalidAudience' });

    // Malformed byte lengths rejected.
    const shortMsg = await verifyBlindTokenSignature(
      { ...validToken, msg: toBase64Url(new Uint8Array(32)) },
      fixtureQ4.config,
    );
    expect(shortMsg).toMatchObject({ valid: false, code: 'MalformedToken' });
  });

  it('classifies permanent token rejection errors without misclassifying JWKS/config lag, transient, or non-token errors', () => {
    expect(isPermanentTokenRejectionError(new BlindTokenHttpError('bad sig', { status: 400, code: 'InvalidSignature', detail: 'bad sig' }))).toBe(true);
    expect(isPermanentTokenRejectionError(new BlindTokenHttpError('expired', { status: 401, code: 'TokenExpired', detail: 'expired' }))).toBe(true);
    expect(isPermanentTokenRejectionError(new BlindTokenHttpError('expired2', { status: 403, code: 'ExpiredToken', detail: 'expired' }))).toBe(true);
    expect(isPermanentTokenRejectionError(new BlindTokenHttpError('malformed', { status: 400, code: 'MalformedToken', detail: 'malformed' }))).toBe(true);
    expect(isPermanentTokenRejectionError(new BlindTokenHttpError('bad kid', { status: 400, code: 'InvalidKeyId', detail: 'invalid key id' }))).toBe(true);
    expect(isPermanentTokenRejectionError(new BlindTokenHttpError('detail only', { status: 400, detail: 'Blind RSA signature verification failed' }))).toBe(true);
    expect(isPermanentTokenRejectionError(new BlindTokenHttpError('spent', { status: 409, code: 'TokenAlreadySpent', detail: 'Token already spent' }))).toBe(true);

    // Must NEVER drop healthy paid tokens on server JWKS lag / rolling-deploy skew.
    expect(isPermanentTokenRejectionError(new BlindTokenHttpError('unknown kid', { status: 400, code: 'UnknownKeyId', detail: 'Signing key not found' }))).toBe(false);
    expect(isPermanentTokenRejectionError(new BlindTokenHttpError('unknown key', { status: 403, code: 'UnknownKey', detail: 'Unknown key' }))).toBe(false);
    expect(isPermanentTokenRejectionError(new BlindTokenHttpError('wrong aud', { status: 400, code: 'InvalidAudience', detail: 'Invalid audience' }))).toBe(false);
    expect(isPermanentTokenRejectionError(new BlindTokenHttpError('wrong unit', { status: 400, code: 'InvalidUnit', detail: 'Invalid unit' }))).toBe(false);
    expect(isPermanentTokenRejectionError(new BlindTokenHttpError('detail unknown', { status: 400, detail: 'Signing key dwn-cf-east:storage-1gb-1yr:2027-Q1 not found' }))).toBe(false);
    expect(isPermanentTokenRejectionError(new BlindTokenHttpError('detail unit', { status: 400, detail: 'Invalid unit storage-1gb-1yr' }))).toBe(false);

    // Must NEVER drop tokens on transient errors, reservation pending, or non-token client errors.
    expect(isPermanentTokenRejectionError(new BlindTokenHttpError('reserved', { status: 409, code: 'TokenReservationPending', detail: 'reserved' }))).toBe(false);
    expect(isPermanentTokenRejectionError(new BlindTokenHttpError('upstream', { status: 503, code: 'IssuerUnavailable', detail: 'down' }))).toBe(false);
    expect(isPermanentTokenRejectionError(new BlindTokenHttpError('rate limit', { status: 429, detail: 'slow down' }))).toBe(false);
    expect(isPermanentTokenRejectionError(new BlindTokenHttpError('bad did', { status: 400, code: 'InvalidDid', detail: 'Missing or invalid did' }))).toBe(false);
    expect(isPermanentTokenRejectionError(new BlindTokenHttpError('suspended', { status: 403, code: 'TenantSuspended', detail: 'suspended' }))).toBe(false);
    expect(isPermanentTokenRejectionError(new Error('network reset'))).toBe(false);
  });

  it('builds valid DID-PoP Authorization headers and fetches endpoint quota and /info', async () => {
    const didUri = 'did:dht:alice123';
    const signMock = vi.fn(async () => new Uint8Array([1, 2, 3, 4]));
    const agent = {
      agentDid: { uri: 'did:dht:agent' },
      identity: {
        get: vi.fn(async () => ({
          did: {
            getSigner: async () => ({
              algorithm: 'EdDSA',
              keyId: '#sig-0',
              sign: signMock,
            }),
          },
        })),
      },
    };

    const header = await buildDidPopHeader({
      didUri,
      audience: 'https://cf-east.dwn.enbox.id/',
      agent,
      nowMs: 1_700_000_000_000,
    });

    expect(header.startsWith('DID-PoP ')).toBe(true);
    const jwt = header.slice('DID-PoP '.length);
    const [hdrB64, payB64, sigB64] = jwt.split('.');
    const parsedHdr = JSON.parse(new TextDecoder().decode(fromBase64Url(hdrB64!)));
    const parsedPay = JSON.parse(new TextDecoder().decode(fromBase64Url(payB64!)));
    expect(parsedHdr).toEqual({ alg: 'EdDSA', kid: 'did:dht:alice123#sig-0', typ: 'dwn-pop+jwt' });
    expect(parsedPay).toEqual({
      iss: didUri,
      sub: didUri,
      aud: 'https://cf-east.dwn.enbox.id',
      scope: 'registration.quota',
      iat: 1_700_000_000,
      exp: 1_700_000_120,
    });
    expect(fromBase64Url(sigB64!)).toEqual(new Uint8Array([1, 2, 3, 4]));

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === 'https://cf-east.dwn.enbox.id/registration/quota') {
        expect((init?.headers as Record<string, string>).authorization).toContain('DID-PoP ');
        return new Response(
          JSON.stringify({
            did: didUri,
            registered: true,
            suspended: false,
            quotaEnforced: true,
            storage: {
              usedBytes: 1024,
              limitBytes: 1024 ** 3,
              remainingBytes: 1024 ** 3 - 1024,
              messageCount: 1,
              maxMessages: 0,
            },
            leases: [],
          }),
          { status: 200 },
        );
      }
      if (url === 'https://cf-east.dwn.enbox.id/info') {
        return new Response(
          JSON.stringify({
            registrationRequirements: ['blind-token-v1'],
            blindToken: {
              audience: 'dwn-cf-east',
              issuerUrls: ['https://mint.enbox.id'],
              units: [],
              registrationUrl: 'https://cf-east.dwn.enbox.id/registration',
              quotaUrl: 'https://cf-east.dwn.enbox.id/registration/quota',
            },
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ code: 'NotFound', message: 'missing' }), { status: 404 });
    });

    const quota = await fetchEndpointQuota({
      endpoint: 'https://cf-east.dwn.enbox.id',
      didUri,
      agent,
      fetchFn: fetchMock as unknown as typeof fetch,
    });
    expect(quota.storage.limitBytes).toBe(1024 ** 3);

    const info = await fetchEndpointBlindTokenInfo('https://cf-east.dwn.enbox.id/', {
      fetchFn: fetchMock as unknown as typeof fetch,
    });
    expect(info.blindToken?.audience).toBe('dwn-cf-east');

    await expect(
      fetchEndpointQuota({
        endpoint: 'https://cf-east.dwn.enbox.id',
        didUri,
        quotaUrl: 'https://cf-east.dwn.enbox.id/missing',
        agent,
        fetchFn: fetchMock as unknown as typeof fetch,
      }),
    ).rejects.toBeInstanceOf(BlindTokenHttpError);
  });

  it('validates service URLs, blocks cross-origin quotaUrl, and resolves issuerUrls cleanly', async () => {
    const fetchSpy = vi.fn();

    expect(resolveMintUrl(['https://mint-b.example/'], 'https://mint.enbox.id')).toBe(
      'https://mint-b.example',
    );
    expect(
      resolveMintUrl(['https://mint-a.example', 'https://mint-b.example/'], 'https://mint-b.example'),
    ).toBe('https://mint-b.example');
    expect(() => resolveMintUrl(undefined, 'http://mint.enbox.id')).toThrow(/HTTPS/);
    expect(() => resolveMintUrl(undefined, 'https://user:pass@mint.enbox.id')).toThrow(/credentials/);

    await expect(fetchMintConfig('http://mint.enbox.id', fetchSpy as unknown as typeof fetch)).rejects.toThrow(/HTTPS/);
    await expect(
      fetchEndpointBlindTokenInfo('http://remote-dwn.example', { fetchFn: fetchSpy as unknown as typeof fetch }),
    ).rejects.toThrow(/HTTPS/);
    await expect(
      postBlindTokenRegistration({
        registrationUrl: 'http://remote-dwn.example/registration',
        did: 'did:dht:alice',
        blindTokens: [],
        fetchFn: fetchSpy as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/HTTPS/);
    await expect(
      fetchEndpointQuota({
        endpoint: 'https://cf-east.dwn.enbox.id',
        didUri: 'did:dht:alice',
        quotaUrl: 'https://attacker.example/steal-pop',
        signer: { algorithm: 'EdDSA', keyId: '#0', sign: vi.fn(async () => new Uint8Array(4)) },
        fetchFn: fetchSpy as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/origin/i);

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('enforces unified strict role-to-unit helpers and distinguishes TokenReservationPending from TokenAlreadySpent', () => {
    const agentDid = 'did:dht:agent-sync';
    const profileDid = 'did:dht:alice-profile';

    expect(isPrimaryProfileDid(profileDid, agentDid)).toBe(true);
    expect(isPrimaryProfileDid(agentDid, agentDid)).toBe(false);
    expect(isPrimaryProfileDid('', agentDid)).toBe(false);

    expect(preferredStorageUnitForDid(agentDid, agentDid)).toBe(STORAGE_UNIT_50MB_1YR);
    expect(preferredStorageUnitForDid(profileDid, agentDid)).toBe(STORAGE_UNIT_1GB_1YR);
    expect(preferredStorageUnitForDid(undefined, agentDid)).toBe(STORAGE_UNIT_1GB_1YR);

    const summary = {
      serviceTokensByUnit: {
        'dwn-cf-east': { [STORAGE_UNIT_50MB_1YR]: 2 },
        'dwn-cf-west': { [STORAGE_UNIT_1GB_1YR]: 1, [STORAGE_UNIT_50MB_1YR]: 1 },
      },
    };
    expect(getHeldTokenCountForDid(summary, 'dwn-cf-east', profileDid, agentDid)).toBe(0);
    expect(getHeldTokenCountForDid(summary, 'dwn-cf-east', agentDid, agentDid)).toBe(2);
    expect(getHeldTokenCountForDid(summary, 'dwn-cf-west', profileDid, agentDid)).toBe(1);
    expect(getHeldTokenCountForDid(summary, 'dwn-cf-west', agentDid, agentDid)).toBe(1);

    const spentErr = new BlindTokenHttpError('spent', { status: 409, code: 'TokenAlreadySpent', detail: 'Token already spent' });
    const pendingErr = new BlindTokenHttpError('pending', { status: 409, code: 'TokenReservationPending', detail: 'Token already spent or reserved' });
    expect(isTokenAlreadySpentError(spentErr)).toBe(true);
    expect(isTokenReservationPendingError(spentErr)).toBe(false);
    expect(isTokenAlreadySpentError(pendingErr)).toBe(false);
    expect(isTokenReservationPendingError(pendingErr)).toBe(true);
  });

  it('clears pendingInviteRedemptions on definitive 4xx rejections (403/404/409/410) on first attempt and retry, and prunes expired >5m batches without replaying', async () => {
    const grants = [{ aud: 'dwn-cf-east', unit: STORAGE_UNIT_1GB_1YR, count: 1 }];

    // 1. First-attempt definitive 4xx rejections clear persistence immediately.
    for (const [status, code] of [
      [403, 'InviteDisabled'],
      [404, 'InviteNotFound'],
      [409, 'InviteExhausted'],
      [410, 'InviteExpired'],
    ] as const) {
      const persistence = createMemoryPersistence();
      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/.well-known/mint-config.json')) return new Response(JSON.stringify(fixtureQ4.config), { status: 200 });
        if (url.endsWith('/v1/invites/info')) {
          return new Response(JSON.stringify({ valid: true, template: 'dwn-storage-1gb-1yr', grants, remainingUses: 1, expiresAt: null }), { status: 200 });
        }
        if (url.endsWith('/v1/invites/redeem')) {
          return new Response(JSON.stringify({ code, message: `Rejected ${code}` }), { status });
        }
        return new Response('missing', { status: 404 });
      });

      await expect(
        claimTypedInvite({
          mintUrl: 'https://mint.enbox.id',
          inviteCode: `FIRST-${code}`,
          persistence,
          fetchFn: fetchMock as unknown as typeof fetch,
        }),
      ).rejects.toMatchObject({ status, code });
      expect(persistence.map.size).toBe(0);
    }

    // 2. Retry definitive 403/404/410 rejections also clear persistence cleanly.
    for (const [status, code] of [
      [403, 'InviteDisabled'],
      [404, 'InviteNotFound'],
      [410, 'InviteExpired'],
    ] as const) {
      const persistence = createMemoryPersistence();
      let calls = 0;
      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/.well-known/mint-config.json')) return new Response(JSON.stringify(fixtureQ4.config), { status: 200 });
        if (url.endsWith('/v1/invites/info')) {
          return new Response(JSON.stringify({ valid: true, template: 'dwn-storage-1gb-1yr', grants, remainingUses: 1, expiresAt: null }), { status: 200 });
        }
        if (url.endsWith('/v1/invites/redeem')) {
          calls += 1;
          if (calls === 1) throw new Error('network reset');
          return new Response(JSON.stringify({ code, message: `Retry ${code}` }), { status });
        }
        return new Response('missing', { status: 404 });
      });

      await expect(
        claimTypedInvite({
          mintUrl: 'https://mint.enbox.id',
          inviteCode: `RETRY-${code}`,
          persistence,
          fetchFn: fetchMock as unknown as typeof fetch,
        }),
      ).rejects.toThrow(/network reset/);
      expect(persistence.map.size).toBe(1);

      await expect(
        claimTypedInvite({
          mintUrl: 'https://mint.enbox.id',
          inviteCode: `RETRY-${code}`,
          persistence,
          fetchFn: fetchMock as unknown as typeof fetch,
        }),
      ).rejects.toMatchObject({ status, code });
      expect(persistence.map.size).toBe(0);
    }

    // 3. Expired (>5 min) persisted pending batch is pruned and NOT replayed.
    const persistence = createMemoryPersistence();
    const t0 = Date.parse('2026-10-15T12:00:00.000Z');
    let firstBlinded: string | null = null;
    let redeemCalls = 0;
    const suite = RSABSSA.SHA384.PSS.Randomized({ supportsRSARAW: false });
    const ttlFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/.well-known/mint-config.json')) return new Response(JSON.stringify(fixtureQ4.config), { status: 200 });
      if (url.endsWith('/v1/invites/info')) {
        return new Response(JSON.stringify({ valid: true, template: 'dwn-storage-1gb-1yr', grants, remainingUses: 1, expiresAt: null }), { status: 200 });
      }
      if (url.endsWith('/v1/invites/redeem')) {
        redeemCalls += 1;
        const body = JSON.parse(String(init?.body)) as { outputs: Array<{ kid: string; blindedMsg: string }> };
        if (redeemCalls === 1) {
          firstBlinded = body.outputs[0]!.blindedMsg;
          throw new Error('dropped');
        }
        // Must NOT replay the stale expired blinded output after 5 min!
        expect(body.outputs[0]!.blindedMsg).not.toBe(firstBlinded);
        const kp = fixtureQ4.rsaKeys.get(body.outputs[0]!.kid)!;
        const blindSig = await suite.blindSign(kp.privateKey, fromBase64Url(body.outputs[0]!.blindedMsg));
        return new Response(JSON.stringify({ signatures: [{ kid: body.outputs[0]!.kid, blindSig: toBase64Url(blindSig) }] }), { status: 200 });
      }
      return new Response('missing', { status: 404 });
    });

    await expect(
      claimTypedInvite({
        mintUrl: 'https://mint.enbox.id',
        inviteCode: 'EXPIRED-TTL-BATCH',
        persistence,
        fetchFn: ttlFetch as unknown as typeof fetch,
        nowMs: t0,
      }),
    ).rejects.toThrow(/dropped/);
    expect(persistence.map.size).toBe(1);

    const freshClaim = await claimTypedInvite({
      mintUrl: 'https://mint.enbox.id',
      inviteCode: 'EXPIRED-TTL-BATCH',
      persistence,
      fetchFn: ttlFetch as unknown as typeof fetch,
      nowMs: t0 + PENDING_INVITE_REPLAY_WINDOW_MS + 1_000,
    });
    expect(freshClaim.tokens).toHaveLength(1);
    expect(persistence.map.size).toBe(0);
  }, 30_000);
});
