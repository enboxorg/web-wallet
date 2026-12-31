import { beforeEach, describe, expect, it, vi } from 'vitest';

import { isHostedBuildEnvironment, validateHostedBuildEnv } from '../../../vite.config';
import { STORAGE_KEYS } from '../constants';
import {
  DEFAULT_DWN_ENDPOINTS,
  getConfiguredDwnEndpoints,
  isDevWallet,
  normalizeDwnEndpoints,
  normalizeWalletOrigin,
  PROD_WALLET_URL,
  setConfiguredDwnEndpoints,
} from '../dwn-endpoints';

describe('DWN endpoint configuration', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('returns a defensive copy of the build defaults when no cache exists', () => {
    const endpoints = getConfiguredDwnEndpoints();
    endpoints.push('https://mutated.example');

    expect(getConfiguredDwnEndpoints()).toEqual(DEFAULT_DWN_ENDPOINTS);
  });

  it('normalizes and persists a versioned endpoint cache', () => {
    expect(setConfiguredDwnEndpoints([' https://DWN.Example/path/ '])).toEqual([
      'https://dwn.example/path',
    ]);
    expect(getConfiguredDwnEndpoints()).toEqual(['https://dwn.example/path']);
    expect(JSON.parse(localStorage.getItem(STORAGE_KEYS.WALLET_DWN_ENDPOINTS)!)).toEqual({
      version: 1,
      endpoints: ['https://dwn.example/path'],
    });
  });

  it.each([
    'not-json',
    JSON.stringify({ version: 2, endpoints: ['https://dwn.example'] }),
    JSON.stringify({ version: 1, endpoints: [] }),
    JSON.stringify({ version: 1, endpoints: ['https://dwn.example', 'https://DWN.example/'] }),
    JSON.stringify({ version: 1, endpoints: ['http://remote.example'] }),
  ])('falls back when the cached value is malformed or unsafe', (serialized) => {
    localStorage.setItem(STORAGE_KEYS.WALLET_DWN_ENDPOINTS, serialized);
    expect(getConfiguredDwnEndpoints()).toEqual(DEFAULT_DWN_ENDPOINTS);
  });

  it('rejects unsafe and ambiguous endpoint lists at the operation boundary', () => {
    expect(() => normalizeDwnEndpoints([])).toThrow('at least one');
    expect(() => normalizeDwnEndpoints(['https://user@dwn.example'])).toThrow('credentials');
    expect(() => normalizeDwnEndpoints(['https://dwn.example', 'https://DWN.example/'])).toThrow('unique');
  });

  it('rejects query strings and fragments in routing base URLs', () => {
    expect(() => normalizeDwnEndpoints([
      'https://dwn.example/rpc?tenant=alice',
    ])).toThrow('query strings or fragments');
    expect(() => normalizeDwnEndpoints([
      'https://dwn.example/rpc#route',
    ])).toThrow('query strings or fragments');
  });

  it('accepts endpoint lists without an arbitrary count limit while rejecting remote HTTP', () => {
    const endpoints = [
      'https://legacy.example/dwn',
      ...Array.from({ length: 4 }, (_, index) => `https://dwn-${index}.example`),
    ];

    expect(normalizeDwnEndpoints(endpoints)).toEqual(endpoints);
    expect(() => normalizeDwnEndpoints(['http://legacy.example/dwn'])).toThrow('HTTPS');
  });

  it('keeps the normalized result in the caller when cache storage is unavailable', () => {
    const storage = globalThis.localStorage;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal('localStorage', {
      getItem: vi.fn(() => null),
      setItem: vi.fn(() => { throw new Error('blocked'); }),
    });

    try {
      expect(setConfiguredDwnEndpoints(['https://custom.example/'])).toEqual([
        'https://custom.example',
      ]);
      expect(warn).toHaveBeenCalledOnce();
    } finally {
      vi.stubGlobal('localStorage', storage);
      warn.mockRestore();
    }
  });

  it('uses Cloudflare hosted defaults when the build override is invalid', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubEnv(
      'VITE_DWN_ENDPOINTS',
      'https://duplicate.example,https://DUPLICATE.example/',
    );
    vi.resetModules();

    try {
      const endpoints = await import('../dwn-endpoints');
      expect(endpoints.DEFAULT_DWN_ENDPOINTS).toEqual([
        'https://cf-east.dwn.enbox.id',
        'https://cf-west.dwn.enbox.id',
      ]);
      expect(endpoints.getConfiguredDwnEndpoints()).toEqual(endpoints.DEFAULT_DWN_ENDPOINTS);
      expect(warn).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
      warn.mockRestore();
    }
  });

  it('reads canonical WALLET_URL from explicit VITE_WALLET_URL and never derives it from theme or .pages.dev', async () => {
    for (const [theme, walletUrl, expected] of [
      ['orange', 'https://wallet.enbox.id', 'https://wallet.enbox.id'],
      ['', 'https://dev-wallet.enbox.id/', 'https://dev-wallet.enbox.id'],
      ['blue', 'https://custom-wallet.example/', 'https://custom-wallet.example'],
    ] as const) {
      vi.stubEnv('VITE_PRODUCT_THEME', theme);
      vi.stubEnv('VITE_WALLET_URL', walletUrl);
      vi.stubEnv('VITE_DWN_ENDPOINTS', '');
      vi.resetModules();

      try {
        const endpoints = await import('../dwn-endpoints');
        expect(endpoints.DEFAULT_DWN_ENDPOINTS).toEqual([
          'https://cf-east.dwn.enbox.id',
          'https://cf-west.dwn.enbox.id',
        ]);
        expect(endpoints.WALLET_URL).toBe(expected);
        expect(endpoints.WALLET_URL).not.toContain('.pages.dev');
      } finally {
        vi.unstubAllEnvs();
        vi.resetModules();
      }
    }
  });

  it('falls back to location.origin or http://localhost:5174 in local dev builds without VITE_WALLET_URL', async () => {
    vi.stubEnv('VITE_WALLET_URL', '');
    vi.stubEnv('VITE_PRODUCT_THEME', '');
    vi.resetModules();

    try {
      const endpoints = await import('../dwn-endpoints');
      expect(endpoints.WALLET_URL).toBe(window.location.origin);
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }

    const originalLocation = globalThis.location;
    vi.stubGlobal('location', undefined);
    vi.stubEnv('VITE_WALLET_URL', '');
    vi.resetModules();
    try {
      const endpoints = await import('../dwn-endpoints');
      expect(endpoints.WALLET_URL).toBe('http://localhost:5174');
    } finally {
      vi.stubGlobal('location', originalLocation);
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });

  it('validates canonical HTTPS wallet origins and rejects .pages.dev or non-origin URLs', () => {
    expect(normalizeWalletOrigin('https://dev-wallet.enbox.id/')).toBe('https://dev-wallet.enbox.id');
    expect(normalizeWalletOrigin('https://wallet.enbox.id')).toBe(PROD_WALLET_URL);
    expect(() => normalizeWalletOrigin('')).toThrow('cannot be empty');
    expect(() => normalizeWalletOrigin('http://wallet.enbox.id')).toThrow('HTTPS');
    expect(() => normalizeWalletOrigin('https://enbox-wallet.pages.dev')).toThrow('.pages.dev');
    expect(() => normalizeWalletOrigin('https://blue-enbox-wallet.pages.dev')).toThrow('.pages.dev');
    expect(() => normalizeWalletOrigin('https://wallet.enbox.id/path')).toThrow('origin');
    expect(() => normalizeWalletOrigin('https://user@wallet.enbox.id')).toThrow('credentials');
  });

  it('warns and falls back when VITE_WALLET_URL is invalid', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubEnv('VITE_WALLET_URL', 'https://enbox-wallet.pages.dev');
    vi.resetModules();

    try {
      const endpoints = await import('../dwn-endpoints');
      expect(endpoints.WALLET_URL).not.toContain('.pages.dev');
      expect(warn).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
      warn.mockRestore();
    }
  });

  it('reports isDevWallet() only when VITE_WALLET_ENV is dev', () => {
    expect(isDevWallet()).toBe(false);
    vi.stubEnv('VITE_WALLET_ENV', 'prod');
    expect(isDevWallet()).toBe(false);
    vi.stubEnv('VITE_WALLET_ENV', 'dev');
    expect(isDevWallet()).toBe(true);
    vi.unstubAllEnvs();
  });

  it('falls back to Cloudflare DWNs when build override is invalid on themed builds', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubEnv('VITE_PRODUCT_THEME', 'orange');
    vi.stubEnv('VITE_DWN_ENDPOINTS', 'http://insecure.example');
    vi.resetModules();

    try {
      const endpoints = await import('../dwn-endpoints');
      expect(endpoints.DEFAULT_DWN_ENDPOINTS).toEqual([
        'https://cf-east.dwn.enbox.id',
        'https://cf-west.dwn.enbox.id',
      ]);
      expect(warn).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
      warn.mockRestore();
    }
  });

  it('allows explicit VITE_DWN_ENDPOINTS override', async () => {
    vi.stubEnv('VITE_PRODUCT_THEME', 'orange');
    vi.stubEnv('VITE_WALLET_URL', 'https://wallet.enbox.id');
    vi.stubEnv('VITE_DWN_ENDPOINTS', 'https://custom-cf.example/');
    vi.resetModules();

    try {
      const endpoints = await import('../dwn-endpoints');
      expect(endpoints.DEFAULT_DWN_ENDPOINTS).toEqual(['https://custom-cf.example']);
      expect(endpoints.WALLET_URL).toBe('https://wallet.enbox.id');
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });
});

describe('validateHostedBuildEnv (vite.config.ts)', () => {
  const validProd = {
    VITE_WALLET_ENV: 'prod',
    VITE_WALLET_URL: 'https://wallet.enbox.id',
    VITE_CONNECT_SERVER_URL: 'https://cf-east.dwn.enbox.id/connect',
    VITE_DWN_ENDPOINTS: 'https://cf-east.dwn.enbox.id,https://cf-west.dwn.enbox.id',
  };

  const validDev = {
    VITE_WALLET_ENV: 'dev',
    VITE_WALLET_URL: 'https://dev-wallet.enbox.id',
    VITE_CONNECT_SERVER_URL: 'https://dev.dwn.enbox.id/connect',
    VITE_DWN_ENDPOINTS: 'https://dev.dwn.enbox.id',
  };

  it('accepts valid prod, production, and dev hosted configurations', () => {
    expect(validateHostedBuildEnv(validProd)).toEqual({
      walletEnv: 'prod',
      walletUrl: 'https://wallet.enbox.id',
      connectServerUrl: 'https://cf-east.dwn.enbox.id/connect',
      dwnEndpoints: ['https://cf-east.dwn.enbox.id', 'https://cf-west.dwn.enbox.id'],
    });
    expect(validateHostedBuildEnv({ ...validProd, VITE_WALLET_ENV: 'production' })).toEqual({
      walletEnv: 'prod',
      walletUrl: 'https://wallet.enbox.id',
      connectServerUrl: 'https://cf-east.dwn.enbox.id/connect',
      dwnEndpoints: ['https://cf-east.dwn.enbox.id', 'https://cf-west.dwn.enbox.id'],
    });
    expect(validateHostedBuildEnv(validDev)).toEqual({
      walletEnv: 'dev',
      walletUrl: 'https://dev-wallet.enbox.id',
      connectServerUrl: 'https://dev.dwn.enbox.id/connect',
      dwnEndpoints: ['https://dev.dwn.enbox.id'],
    });
  });

  it('allows local builds without VITE_WALLET_ENV but fails CI/CF Pages production builds when missing', () => {
    expect(isHostedBuildEnvironment({})).toBe(false);
    expect(isHostedBuildEnvironment({ CI: 'true' })).toBe(true);
    expect(isHostedBuildEnvironment({ CI: '1' })).toBe(true);
    expect(isHostedBuildEnvironment({ GITHUB_ACTIONS: 'true' })).toBe(true);
    expect(isHostedBuildEnvironment({ CF_PAGES: '1' })).toBe(true);

    expect(validateHostedBuildEnv({})).toEqual({
      connectServerUrl: 'https://cf-east.dwn.enbox.id/connect',
    });
    expect(() =>
      validateHostedBuildEnv({}, { requireHostedEnv: isHostedBuildEnvironment({ CF_PAGES: '1' }) }),
    ).toThrow(/VITE_WALLET_ENV .* required/);
    expect(() =>
      validateHostedBuildEnv({}, { requireHostedEnv: isHostedBuildEnvironment({ CI: '1' }) }),
    ).toThrow(/VITE_WALLET_ENV .* required/);
  });

  it.each([
    ['unknown VITE_WALLET_ENV', { ...validDev, VITE_WALLET_ENV: 'staging' }, /Invalid VITE_WALLET_ENV/],
    ['missing VITE_WALLET_URL', { ...validDev, VITE_WALLET_URL: '' }, /VITE_WALLET_URL is required/],
    ['.pages.dev VITE_WALLET_URL', { ...validDev, VITE_WALLET_URL: 'https://enbox-wallet.pages.dev' }, /\.pages\.dev/],
    ['HTTP VITE_WALLET_URL', { ...validDev, VITE_WALLET_URL: 'http://dev-wallet.enbox.id' }, /must use HTTPS/],
    ['misspelled dev wallet hostname', { ...validDev, VITE_WALLET_URL: 'https://dev-walet.enbox.id' }, /requires VITE_WALLET_URL="https:\/\/dev-wallet\.enbox\.id"/],
    ['missing VITE_CONNECT_SERVER_URL', { ...validDev, VITE_CONNECT_SERVER_URL: '' }, /VITE_CONNECT_SERVER_URL is required/],
    ['wrong dev relay path', { ...validDev, VITE_CONNECT_SERVER_URL: 'https://dev.dwn.enbox.id/relay' }, /requires VITE_CONNECT_SERVER_URL="https:\/\/dev\.dwn\.enbox\.id\/connect"/],
    ['wrong prod relay path', { ...validProd, VITE_CONNECT_SERVER_URL: 'https://cf-east.dwn.enbox.id' }, /requires VITE_CONNECT_SERVER_URL="https:\/\/cf-east\.dwn\.enbox\.id\/connect"/],
    ['missing VITE_DWN_ENDPOINTS', { ...validDev, VITE_DWN_ENDPOINTS: '' }, /VITE_DWN_ENDPOINTS is required/],
    ['misspelled dev DWN host', { ...validDev, VITE_DWN_ENDPOINTS: 'https://dev-typo.dwn.enbox.id' }, /requires VITE_DWN_ENDPOINTS="https:\/\/dev\.dwn\.enbox\.id"/],
    ['incomplete prod DWN endpoints', { ...validProd, VITE_DWN_ENDPOINTS: 'https://cf-east.dwn.enbox.id' }, /requires VITE_DWN_ENDPOINTS=/],
    ['duplicate VITE_DWN_ENDPOINTS', { ...validProd, VITE_DWN_ENDPOINTS: 'https://cf-east.dwn.enbox.id,https://cf-east.dwn.enbox.id/' }, /duplicate/i],
    ['dev targeting prod wallet', { ...validDev, VITE_WALLET_URL: 'https://wallet.enbox.id' }, /requires VITE_WALLET_URL="https:\/\/dev-wallet\.enbox\.id"/],
    ['dev targeting prod relay', { ...validDev, VITE_CONNECT_SERVER_URL: 'https://cf-east.dwn.enbox.id/connect' }, /requires VITE_CONNECT_SERVER_URL="https:\/\/dev\.dwn\.enbox\.id\/connect"/],
    ['dev targeting prod DWN', { ...validDev, VITE_DWN_ENDPOINTS: 'https://cf-east.dwn.enbox.id' }, /requires VITE_DWN_ENDPOINTS="https:\/\/dev\.dwn\.enbox\.id"/],
    ['prod targeting dev wallet', { ...validProd, VITE_WALLET_URL: 'https://dev-wallet.enbox.id' }, /requires VITE_WALLET_URL="https:\/\/wallet\.enbox\.id"/],
    ['prod targeting dev relay', { ...validProd, VITE_CONNECT_SERVER_URL: 'https://dev.dwn.enbox.id/connect' }, /requires VITE_CONNECT_SERVER_URL="https:\/\/cf-east\.dwn\.enbox\.id\/connect"/],
    ['prod targeting dev DWN', { ...validProd, VITE_DWN_ENDPOINTS: 'https://dev.dwn.enbox.id' }, /requires VITE_DWN_ENDPOINTS=/],
  ])('fails fast on %s', (_label, env, expectedError) => {
    expect(() => validateHostedBuildEnv(env)).toThrow(expectedError);
  });
});
