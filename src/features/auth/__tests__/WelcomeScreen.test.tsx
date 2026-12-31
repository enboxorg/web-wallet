import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const passkeyMocks = vi.hoisted(() => ({
  createPasskeyVault: vi.fn(),
  isPasskeyVaultUnsupportedError: vi.fn((_error: unknown) => false),
  markPinAuthMethod: vi.fn(),
}));

vi.mock('@/lib/passkeys', () => ({
  createPasskeyVault: passkeyMocks.createPasskeyVault,
  isPasskeyVaultUnsupportedError: passkeyMocks.isPasskeyVaultUnsupportedError,
  markPinAuthMethod: passkeyMocks.markPinAuthMethod,
}));

import { WelcomeScreen } from '../WelcomeScreen';
import { JUST_ONBOARDED_KEY } from '@/lib/auto-identity';
import { sha256Hex } from '@/lib/dwn-gate';

const validBlind = (aud: string, issuer = 'https://mint.enbox.id') => ({
  registrationRequirements: ['blind-token-v1'],
  blindToken: {
    audience: aud,
    issuerUrls: [issuer],
    units: [{ unit: 'storage-50mb-1yr', bytes: 50 * 1024 * 1024, durationSeconds: 31_536_000 }],
  },
});

function mockFetchByRoute(handlers: Record<string, () => Response | Promise<Response>>) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const handler = handlers[String(input)];
    return handler ? handler() : new Response(JSON.stringify({ registrationRequirements: [] }), { status: 200 });
  });
}

describe('WelcomeScreen', () => {
  const defaults = { onSetup: vi.fn().mockResolvedValue(undefined), isLoading: false, error: null };

  function enterPin(digits: string) {
    fireEvent.paste(screen.getAllByRole('textbox')[0], { clipboardData: { getData: () => digits } });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    sessionStorage.clear();
    mockFetchByRoute({});
    passkeyMocks.createPasskeyVault.mockRejectedValue(new Error('Passkeys are not available on this device.'));
    passkeyMocks.isPasskeyVaultUnsupportedError.mockReturnValue(true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('creates the vault with passkey or PIN fallback and sets just-onboarded flag', async () => {
    passkeyMocks.isPasskeyVaultUnsupportedError.mockReturnValue(false);
    passkeyMocks.createPasskeyVault.mockImplementation(async (activate) => activate('wrapped-vault-password'));
    const onSetup = vi.fn().mockResolvedValue('seed phrase words');
    const { unmount } = render(<WelcomeScreen {...defaults} onSetup={onSetup} />);

    await userEvent.click(screen.getByRole('button', { name: /create my wallet/i }));
    await waitFor(() => expect(onSetup).toHaveBeenCalledWith('wrapped-vault-password', expect.any(Array), undefined, expect.anything()));
    expect(sessionStorage.getItem(JUST_ONBOARDED_KEY)).toBe('1');
    unmount();

    passkeyMocks.isPasskeyVaultUnsupportedError.mockReturnValue(true);
    passkeyMocks.createPasskeyVault.mockRejectedValue(new Error('no passkeys'));
    render(<WelcomeScreen {...defaults} />);
    await userEvent.click(screen.getByRole('button', { name: /create my wallet/i }));
    expect(await screen.findByText('Create a PIN')).toBeInTheDocument();
    enterPin('1234');
    expect(await screen.findByText('Confirm your PIN')).toBeInTheDocument();
    enterPin('1234');
    await waitFor(() => expect(defaults.onSetup).toHaveBeenCalledWith('1234', expect.any(Array), undefined, expect.anything()));
    expect(passkeyMocks.markPinAuthMethod).toHaveBeenCalled();
  });

  it('requires an invite code for valid blind-token endpoints and rejects missing metadata, mint outage, or incompatible mints up front', async () => {
    vi.restoreAllMocks();
    const mintConfig = {
      version: 1, issuer: 'https://mint.enbox.id', suite: 'RSABSSA-SHA384-PSS-Randomized', creditValueUsdCents: 25,
      mintDenominations: [{ unit: 'c1', credits: 1 }],
      tariffs: [
        { aud: 'dwn-cf-east', unit: 'storage-50mb-1yr', credits: 1 },
        { aud: 'dwn-cf-west', unit: 'storage-50mb-1yr', credits: 1 },
      ],
      currentEpoch: '2026-Q4', issuedAt: '2026-10-01T00:00:00.000Z',
      keys: [
        { kty: 'RSA', n: 'n', e: 'AQAB', alg: 'PS384', use: 'sig', kid: 'dwn-cf-east:storage-50mb-1yr:2026-Q4', aud: 'dwn-cf-east', unit: 'storage-50mb-1yr', epoch: '2026-Q4', notAfter: '2027-01-01T00:00:00.000Z', redeemBefore: '2028-01-01T00:00:00.000Z', active: true },
        { kty: 'RSA', n: 'n', e: 'AQAB', alg: 'PS384', use: 'sig', kid: 'dwn-cf-west:storage-50mb-1yr:2026-Q4', aud: 'dwn-cf-west', unit: 'storage-50mb-1yr', epoch: '2026-Q4', notAfter: '2027-01-01T00:00:00.000Z', redeemBefore: '2028-01-01T00:00:00.000Z', active: true },
      ],
    };
    mockFetchByRoute({
      'https://cf-east.dwn.enbox.id/info': () => new Response(JSON.stringify(validBlind('dwn-cf-east')), { status: 200 }),
      'https://cf-west.dwn.enbox.id/info': () => new Response(JSON.stringify(validBlind('dwn-cf-west')), { status: 200 }),
      'https://mint.enbox.id/.well-known/mint-config.json': () => new Response(JSON.stringify(mintConfig), { status: 200 }),
    });
    passkeyMocks.isPasskeyVaultUnsupportedError.mockReturnValue(false);
    const { unmount } = render(<WelcomeScreen {...defaults} />);
    await userEvent.click(screen.getByRole('button', { name: /create my wallet/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/invite code/i);
    expect(defaults.onSetup).not.toHaveBeenCalled();
    unmount();

    // High #2: Mint 503 outage blocks submit with pricing-unavailable alert + Retry button, hiding invite box.
    vi.restoreAllMocks();
    mockFetchByRoute({
      'https://cf-east.dwn.enbox.id/info': () => new Response(JSON.stringify(validBlind('dwn-cf-east')), { status: 200 }),
      'https://cf-west.dwn.enbox.id/info': () => new Response(JSON.stringify(validBlind('dwn-cf-west')), { status: 200 }),
      'https://mint.enbox.id/.well-known/mint-config.json': () => new Response('outage', { status: 503 }),
    });
    const utils = render(<WelcomeScreen {...defaults} />);
    expect(await screen.findByRole('alert')).toHaveTextContent(/Unable to verify storage pricing/i);
    expect(screen.getByRole('button', { name: /^retry$/i })).toBeInTheDocument();
    expect(screen.queryByPlaceholderText(/ENBOX-/i)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /create my wallet/i })).toBeDisabled();
    utils.unmount();

    // Missing blindToken metadata -> visible alert outside collapsed Network options, no invite box, button disabled.
    vi.restoreAllMocks();
    mockFetchByRoute({
      'https://cf-east.dwn.enbox.id/info': () => new Response(JSON.stringify({ registrationRequirements: ['blind-token-v1'] }), { status: 200 }),
    });
    const view = render(<WelcomeScreen {...defaults} />);
    expect(await screen.findByRole('alert')).toHaveTextContent(/blindToken metadata/i);
    expect(screen.queryByPlaceholderText(/ENBOX-/i)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /create my wallet/i })).toBeDisabled();
    view.unmount();

    // Incompatible mint -> visible alert, no invite box, button disabled.
    vi.restoreAllMocks();
    mockFetchByRoute({
      'https://cf-east.dwn.enbox.id/info': () => new Response(JSON.stringify(validBlind('dwn-other', 'https://other-mint.example')), { status: 200 }),
    });
    render(<WelcomeScreen {...defaults} />);
    expect(await screen.findByRole('alert')).toHaveTextContent(/does not accept storage credits from mint\.enbox\.id/i);
    expect(screen.queryByPlaceholderText(/ENBOX-/i)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /create my wallet/i })).toBeDisabled();
  });

  it('requires ToS acceptance, re-prompts when terms change before submit, and forwards accepted hash', async () => {
    vi.restoreAllMocks();
    let terms = 'Terms v1';
    mockFetchByRoute({
      'https://cf-east.dwn.enbox.id/info': () => new Response(JSON.stringify({ registrationRequirements: ['proof-of-work-sha256-v0', 'terms-of-service'] }), { status: 200 }),
      'https://cf-east.dwn.enbox.id/registration/terms-of-service': () => new Response(terms, { status: 200 }),
    });
    passkeyMocks.isPasskeyVaultUnsupportedError.mockReturnValue(false);
    passkeyMocks.createPasskeyVault.mockImplementation(async (activate) => activate('wrapped-vault-password'));
    const onSetup = vi.fn().mockResolvedValue(undefined);
    render(<WelcomeScreen {...defaults} onSetup={onSetup} />);

    const checkbox = await screen.findByRole('checkbox', { name: /accept the terms of service for cf-east/i });
    const createBtn = screen.getByRole('button', { name: /create my wallet/i });
    expect(createBtn).toBeDisabled();
    await userEvent.click(checkbox);
    expect(createBtn).toBeEnabled();

    terms = 'Terms v2';
    await userEvent.click(createBtn);
    expect(await screen.findByText(/terms of service changed/i)).toBeInTheDocument();
    expect(onSetup).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole('checkbox', { name: /accept the terms of service for cf-east/i }));
    await userEvent.click(createBtn);
    const hashV2 = await sha256Hex('Terms v2');
    await waitFor(() => expect(onSetup).toHaveBeenCalledWith(
      'wrapped-vault-password',
      ['https://cf-east.dwn.enbox.id', 'https://cf-west.dwn.enbox.id'],
      undefined,
      expect.objectContaining({ acceptedTermsHashesByEndpoint: { 'https://cf-east.dwn.enbox.id': hashV2 } }),
    ));
  });

  it('shows the DEV badge and ephemeral-storage notice only on dev wallet builds', () => {
    const { rerender } = render(<WelcomeScreen {...defaults} />);
    expect(screen.queryByText('DEV')).not.toBeInTheDocument();
    vi.stubEnv('VITE_WALLET_ENV', 'dev');
    rerender(<WelcomeScreen {...defaults} />);
    expect(screen.getByText('DEV')).toBeInTheDocument();
    expect(screen.getByText(/ephemeral and may be wiped/i)).toBeInTheDocument();
  });
});
