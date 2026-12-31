import { beforeEach, describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const passkeyMocks = vi.hoisted(() => ({
  createPasskeyVault: vi.fn(),
  isPasskeyVaultUnsupportedError: vi.fn((_error: unknown) => false),
  markPinAuthMethod: vi.fn(),
}));

const blindEndpointMocks = vi.hoisted(() => ({
  blindEndpoints: [] as string[],
  resolveBlindEndpoints: vi.fn<() => Promise<string[]>>(),
}));

vi.mock('@/lib/passkeys', () => ({
  createPasskeyVault: passkeyMocks.createPasskeyVault,
  isPasskeyVaultUnsupportedError: passkeyMocks.isPasskeyVaultUnsupportedError,
  markPinAuthMethod: passkeyMocks.markPinAuthMethod,
}));

vi.mock('@/features/connect/use-blind-token-endpoints', () => ({
  useBlindTokenEndpoints: () => ({
    blindEndpoints: blindEndpointMocks.blindEndpoints,
    resolveBlindEndpoints: blindEndpointMocks.resolveBlindEndpoints,
  }),
}));

vi.mock('@/components/ui/EndpointHealth', () => ({
  EndpointHealth: ({ url }: { url: string }) => <span>{url}</span>,
}));

import { WelcomeScreen } from '../WelcomeScreen';
import { JUST_ONBOARDED_KEY } from '@/lib/auto-identity';

describe('WelcomeScreen', () => {
  const defaults = {
    onSetup: vi.fn().mockResolvedValue(undefined),
    isLoading: false,
    error: null,
  };

  function enterPin(digits: string) {
    const inputs = screen.getAllByRole('textbox');
    fireEvent.paste(inputs[0], {
      clipboardData: { getData: () => digits },
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    sessionStorage.clear();
    blindEndpointMocks.blindEndpoints = [];
    blindEndpointMocks.resolveBlindEndpoints.mockResolvedValue([]);
    passkeyMocks.createPasskeyVault.mockRejectedValue(
      new Error('Passkeys are not available on this device.'),
    );
    passkeyMocks.isPasskeyVaultUnsupportedError.mockReturnValue(true);
  });

  it('renders the one-tap create action', () => {
    render(<WelcomeScreen {...defaults} />);
    expect(screen.getByText('Own your identity')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /create my wallet/i })).toBeInTheDocument();
  });

  it('creates the vault with a passkey-wrapped password in one tap', async () => {
    passkeyMocks.isPasskeyVaultUnsupportedError.mockReturnValue(false);
    passkeyMocks.createPasskeyVault.mockImplementation(
      async (activate) => activate('wrapped-vault-password'),
    );
    const onSetup = vi.fn().mockResolvedValue('seed phrase words');
    render(<WelcomeScreen {...defaults} onSetup={onSetup} />);

    await userEvent.click(screen.getByRole('button', { name: /create my wallet/i }));

    await waitFor(() => {
      expect(onSetup).toHaveBeenCalledWith('wrapped-vault-password', expect.any(Array));
    });
    expect(passkeyMocks.createPasskeyVault).toHaveBeenCalledWith(expect.any(Function));
    // The just-onboarded flag drives automatic first-identity creation.
    expect(sessionStorage.getItem(JUST_ONBOARDED_KEY)).toBe('1');
  });

  it('falls back to PIN create + confirm when passkeys are unavailable', async () => {
    render(<WelcomeScreen {...defaults} />);

    await userEvent.click(screen.getByRole('button', { name: /create my wallet/i }));

    expect(await screen.findByText('Create a PIN')).toBeInTheDocument();
    enterPin('1234');

    expect(await screen.findByText('Confirm your PIN')).toBeInTheDocument();
    enterPin('1234');

    await waitFor(() => {
      expect(defaults.onSetup).toHaveBeenCalledWith('1234', expect.any(Array));
    });
    expect(passkeyMocks.markPinAuthMethod).toHaveBeenCalled();
  });

  it('rejects a mismatched PIN confirmation', async () => {
    render(<WelcomeScreen {...defaults} />);

    await userEvent.click(screen.getByRole('button', { name: /create my wallet/i }));
    expect(await screen.findByText('Create a PIN')).toBeInTheDocument();
    enterPin('1234');

    expect(await screen.findByText('Confirm your PIN')).toBeInTheDocument();
    enterPin('9999');

    expect(await screen.findByText(/PINs do not match/)).toBeInTheDocument();
    expect(defaults.onSetup).not.toHaveBeenCalled();
  });

  it('requires an invite code when default endpoints use blind-token registration', async () => {
    const cfEndpoints = ['https://cf-east.dwn.enbox.id', 'https://cf-west.dwn.enbox.id'];
    passkeyMocks.isPasskeyVaultUnsupportedError.mockReturnValue(false);
    blindEndpointMocks.blindEndpoints = cfEndpoints;
    blindEndpointMocks.resolveBlindEndpoints.mockResolvedValue(cfEndpoints);
    render(<WelcomeScreen {...defaults} />);

    await userEvent.click(screen.getByRole('button', { name: /create my wallet/i }));

    expect(await screen.findByRole('alert')).toHaveTextContent(/invite code/i);
    expect(defaults.onSetup).not.toHaveBeenCalled();
  });

  it('offers restore for returning users', async () => {
    const onSwitchToRestore = vi.fn();
    render(<WelcomeScreen {...defaults} onSwitchToRestore={onSwitchToRestore} />);

    await userEvent.click(screen.getByRole('button', { name: /i already have a wallet/i }));
    expect(onSwitchToRestore).toHaveBeenCalled();
  });

  it('shows the DEV badge and ephemeral-storage notice only on dev wallet builds', () => {
    const { rerender } = render(<WelcomeScreen {...defaults} />);
    expect(screen.queryByText('DEV')).not.toBeInTheDocument();
    expect(screen.queryByText(/ephemeral and may be wiped/i)).not.toBeInTheDocument();

    vi.stubEnv('VITE_WALLET_ENV', 'dev');
    try {
      rerender(<WelcomeScreen {...defaults} />);
      expect(screen.getByText('DEV')).toBeInTheDocument();
      expect(screen.getByText(/ephemeral and may be wiped/i)).toBeInTheDocument();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
