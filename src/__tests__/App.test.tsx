import type { ReactNode } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';

import App from '../App';
import type { WalletRestoreOptions } from '@/enbox/types';
import { markJustOnboarded } from '@/lib/auto-identity';
import { PublishedIdentitySetupError } from '@/enbox/mutations/identity-mutations';
import { POW_REGISTRATION_STATUS } from '@/enbox/registration';
import { POW_PROGRESS_DETAIL } from '@/features/connect/connect-progress';
import { __resetDeepLinkSessionForTests } from '@/features/connect/connect-deep-link';
import { useAuthStore } from '@/stores/auth-store';

const mocks = vi.hoisted(() => ({
  authState: {
    initialized : true,
    unlocked    : false,
    firstTime   : false,
    agent       : null,
    dwnEndpoints: ['https://wallet-default.example/dwn'],
    error       : null as string | null,
  },
  connect: vi.fn(),
  unlock: vi.fn(),
  restore: vi.fn(),
  lock: vi.fn(),
  retryInitialization: vi.fn(),
  setPhrase: vi.fn(),
  createIdentity: vi.fn(),
  autoCreateIdentity: vi.fn(),
  applyOnboardingStorageFunding: vi.fn(),
  unlockWithStoredPasskey: vi.fn(),
  useSyncQueryInvalidation: vi.fn(),
  useIdentitySyncReconciliation: vi.fn(),
  useRegistrationRepair: vi.fn(),
  passkeyConfigured: false,
  passkeyController: null as AbortController | null,
}));

vi.mock('@/enbox/provider', () => ({
  EnboxAuthProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

vi.mock('@/enbox/hooks/use-auth', () => ({
  useAuth: () => ({
    ...mocks.authState,
    connect   : mocks.connect,
    unlock    : mocks.unlock,
    restore   : mocks.restore,
    lock      : mocks.lock,
    retryInitialization: mocks.retryInitialization,
    error     : mocks.authState.error,
    isLoading : false,
  }),
}));

vi.mock('@/enbox/hooks/use-identities', () => ({
  useIdentities: () => ({ data: [], isLoading: false }),
}));

vi.mock('@/enbox/hooks/use-identity-sync-reconciliation', () => ({
  useIdentitySyncReconciliation: mocks.useIdentitySyncReconciliation,
}));

vi.mock('@/enbox/hooks/use-registration-repair', () => ({
  useRegistrationRepair: mocks.useRegistrationRepair,
}));

vi.mock('@/enbox/hooks/use-sync-query-invalidation', () => ({
  useSyncQueryInvalidation: mocks.useSyncQueryInvalidation,
}));

vi.mock('@/enbox/hooks/use-identity-mutations', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/enbox/hooks/use-identity-mutations')>(),
  useCreateIdentity: () => ({ mutateAsync: mocks.createIdentity }),
}));

vi.mock('@/lib/passkeys', () => ({
  canUsePasskeyUnlock: () => true,
  hasStoredPasskeyCredential: () => mocks.passkeyConfigured,
  unlockWithStoredPasskey: mocks.unlockWithStoredPasskey,
}));

vi.mock('@/features/auth/SetupIdentityStep', () => ({
  SetupIdentityStep: ({
    onCreateIdentity,
  }: {
    onCreateIdentity: (params: { displayName: string; avatar: Blob; hero: Blob }) => Promise<void>;
  }) => (
    <button
      type="button"
      onClick={() => onCreateIdentity({
        displayName: 'Alice',
        avatar: new Blob(['avatar']),
        hero: new Blob(['hero']),
      })}
    >
      Create first identity
    </button>
  ),
}));

vi.mock('@/stores/backup-seed-store', () => ({
  useBackupSeedStore: (selector: (state: { phrase: string | null; setPhrase: (phrase: string) => void }) => unknown) =>
    selector({ phrase: null, setPhrase: mocks.setPhrase }),
}));

vi.mock('@/features/auth/UnlockScreen', () => ({
  UnlockScreen: ({
    onForgotPin,
    onUnlockWithPasskey,
    passkeyConfigured,
    passkeyAvailable,
  }: {
    onForgotPin: () => void;
    onUnlockWithPasskey?: (signal: AbortSignal) => Promise<void>;
    passkeyConfigured?: boolean;
    passkeyAvailable?: boolean;
  }) => (
    <section>
      <h1>Unlock Mock</h1>
      <button type="button" onClick={onForgotPin}>
        Forgot PIN
      </button>
      {passkeyConfigured && passkeyAvailable && (
        <>
          <button
            type="button"
            onClick={() => {
              const controller = new AbortController();
              mocks.passkeyController = controller;
              void onUnlockWithPasskey?.(controller.signal);
            }}
          >
            Unlock using passkey
          </button>
          <button type="button" onClick={() => mocks.passkeyController?.abort()}>
            Cancel passkey request
          </button>
        </>
      )}
    </section>
  ),
}));

vi.mock('@/features/auth/RestoreWalletPage', () => ({
  RestoreWalletPage: ({
    onRestore,
  }: {
    onRestore: (
      phrase: string,
      pin: string,
      options?: WalletRestoreOptions,
    ) => Promise<void>;
  }) => (
    <section>
      <h1>Restore Mock</h1>
      <button
        type="button"
        onClick={() => onRestore(
          'abandon ability able about above absent absorb abstract absurd abuse access accident',
          '1234',
        )}
      >
        Complete restore
      </button>
    </section>
  ),
}));

vi.mock('@/lib/auto-identity', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/auto-identity')>(),
  autoCreateIdentity: (...args: unknown[]) => mocks.autoCreateIdentity(...args),
}));

vi.mock('@/features/connect/starter-storage-handoff', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/features/connect/starter-storage-handoff')>(),
  applyOnboardingStorageFunding: (...args: unknown[]) => mocks.applyOnboardingStorageFunding(...args),
}));

vi.mock('@/features/auth/WelcomeScreen', () => ({
  WelcomeScreen: ({ onSetup }: { onSetup: (...args: unknown[]) => Promise<unknown> }) => (
    <button
      type="button"
      onClick={() => {
        markJustOnboarded();
        void onSetup('1234', ['https://tos.example'], undefined, {
          serverInfoByEndpoint: {
            'https://tos.example': { registrationRequirements: ['proof-of-work-sha256-v0', 'terms-of-service'] },
          },
          acceptedTermsHashesByEndpoint: { 'https://tos.example': 'hash-tos-v1' },
          blindEndpoints: [],
        }).catch(() => {});
      }}
    >
      Complete ToS setup
    </button>
  ),
}));

vi.mock('@/features/auth/SetupScreen', () => ({
  SetupScreen: ({ onSwitchToRestore }: { onSwitchToRestore: () => void }) => (
    <section>
      <h1>Setup Mock</h1>
      <button type="button" onClick={onSwitchToRestore}>
        Switch restore
      </button>
    </section>
  ),
}));

vi.mock('@/features/connect/DWebConnectPage', () => ({
  default: () => <h1>DWeb Connect Mock</h1>,
}));

vi.mock('@/features/connect/AppConnectPage', () => ({
  default: () => <h1>App Connect Mock</h1>,
}));

function renderApp(initialEntry = '/') {
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <App />
    </MemoryRouter>,
  );
}

describe('App auth restore flow', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.authState.initialized = true;
    mocks.authState.unlocked = false;
    mocks.authState.firstTime = false;
    mocks.authState.agent = null;
    mocks.authState.dwnEndpoints = ['https://wallet-default.example/dwn'];
    mocks.authState.error = null;
    mocks.passkeyConfigured = false;
    mocks.passkeyController = null;
    mocks.restore.mockResolvedValue(undefined);
    mocks.unlock.mockResolvedValue(undefined);
    mocks.unlockWithStoredPasskey.mockResolvedValue('vault-password');
    mocks.createIdentity.mockResolvedValue({ did: { uri: 'did:dht:alice' } });
    mocks.autoCreateIdentity.mockResolvedValue({ did: { uri: 'did:dht:auto' } });
    mocks.applyOnboardingStorageFunding.mockResolvedValue(undefined);
    useAuthStore.setState({ agent: null });
  });

  it('offers a retry when wallet initialization fails', async () => {
    const user = userEvent.setup();
    mocks.authState.initialized = false;
    mocks.authState.error = 'Storage is unavailable';

    renderApp();

    expect(screen.getByRole('heading', { name: 'Could not initialise wallet' })).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('Storage is unavailable');

    await user.click(screen.getByRole('button', { name: 'Try again' }));

    expect(mocks.retryInitialization).toHaveBeenCalledOnce();
  });

  it('clears forgot-PIN mode after successful phrase restore', async () => {
    const user = userEvent.setup();
    renderApp();

    await user.click(screen.getByRole('button', { name: 'Forgot PIN' }));
    expect(screen.getByRole('heading', { name: 'Restore Mock' })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Complete restore' }));

    await waitFor(() => {
      expect(mocks.restore).toHaveBeenCalledWith(
        'abandon ability able about above absent absorb abstract absurd abuse access accident',
        '1234',
        undefined,
      );
    });
    expect(screen.getByRole('heading', { name: 'Unlock Mock' })).toBeInTheDocument();
  });

  it('does not unlock after passkey cancellation while password retrieval is still pending', async () => {
    let finishPasswordRetrieval!: (password: string) => void;
    mocks.passkeyConfigured = true;
    mocks.unlockWithStoredPasskey.mockImplementation(() => new Promise((resolve) => {
      finishPasswordRetrieval = resolve;
    }));
    const user = userEvent.setup();
    renderApp();

    await user.click(screen.getByRole('button', { name: 'Unlock using passkey' }));
    await waitFor(() => expect(mocks.unlockWithStoredPasskey).toHaveBeenCalledOnce());
    await user.click(screen.getByRole('button', { name: 'Cancel passkey request' }));
    expect(mocks.passkeyController?.signal.aborted).toBe(true);

    await act(async () => finishPasswordRetrieval('vault-password'));

    expect(mocks.unlock).not.toHaveBeenCalled();
  });

  it('renders DWeb Connect before empty-wallet identity onboarding without mounting full-wallet background hooks', async () => {
    mocks.authState.unlocked = true;
    mocks.authState.agent = { agentDid: { uri: 'did:dht:agent' } } as never;

    renderApp('/dweb-connect');

    expect(await screen.findByRole('heading', { name: 'DWeb Connect Mock' })).toBeInTheDocument();
    expect(screen.queryByText(/new profile/i)).not.toBeInTheDocument();
    expect(mocks.useSyncQueryInvalidation).not.toHaveBeenCalled();
    expect(mocks.useIdentitySyncReconciliation).not.toHaveBeenCalled();
    expect(mocks.useRegistrationRepair).not.toHaveBeenCalled();
  });

  it('does not mount wallet background hooks while locked', () => {
    renderApp('/');

    expect(screen.getByRole('heading', { name: 'Unlock Mock' })).toBeInTheDocument();
    expect(mocks.useSyncQueryInvalidation).not.toHaveBeenCalled();
    expect(mocks.useIdentitySyncReconciliation).not.toHaveBeenCalled();
    expect(mocks.useRegistrationRepair).not.toHaveBeenCalled();
  });

  it('does not mount wallet background hooks for returning users on /connect/app', async () => {
    mocks.authState.unlocked = true;
    mocks.authState.agent = { agentDid: { uri: 'did:dht:agent' } } as never;

    renderApp('/connect/app');

    await waitFor(() => {
      expect(mocks.useSyncQueryInvalidation).not.toHaveBeenCalled();
      expect(mocks.useIdentitySyncReconciliation).not.toHaveBeenCalled();
      expect(mocks.useRegistrationRepair).not.toHaveBeenCalled();
    });
  });

  it('mounts wallet background hooks when unlocked in the wallet shell', async () => {
    mocks.authState.unlocked = true;
    mocks.authState.agent = { agentDid: { uri: 'did:dht:agent' } } as never;

    renderApp('/');

    expect(await screen.findByRole('button', { name: 'Create first identity' })).toBeInTheDocument();
    expect(mocks.useSyncQueryInvalidation).toHaveBeenCalled();
    expect(mocks.useIdentitySyncReconciliation).toHaveBeenCalled();
    expect(mocks.useRegistrationRepair).toHaveBeenCalled();
  });

  it('seeds the first identity with the wallet endpoint selection', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(JSON.stringify({ registrationRequirements: [] }), { status: 200 }),
    );
    try {
      const user = userEvent.setup();
      mocks.authState.unlocked = true;
      mocks.authState.agent = { agentDid: { uri: 'did:dht:agent' } } as never;

      renderApp();
      await user.click(screen.getByRole('button', { name: 'Create first identity' }));

      await waitFor(() => {
        expect(mocks.createIdentity).toHaveBeenCalledWith(expect.objectContaining({
          dwnEndpoints: ['https://wallet-default.example/dwn'],
        }));
      });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('holds finalizing loader during non-invite ToS setup so FirstIdentityGate receives accepted ToS hashes', async () => {
    const user = userEvent.setup();
    const mockAgent = { agentDid: { uri: 'did:dht:agent' } } as never;
    let releaseFunding!: () => void;
    mocks.authState.firstTime = true;
    mocks.authState.dwnEndpoints = ['https://tos.example'];
    mocks.connect.mockImplementation(async () => {
      mocks.authState.unlocked = true;
      mocks.authState.firstTime = false;
      mocks.authState.agent = mockAgent;
      useAuthStore.setState({ agent: mockAgent });
      return 'seed phrase';
    });
    mocks.applyOnboardingStorageFunding.mockImplementation(
      () => new Promise<undefined>((resolve) => { releaseFunding = () => resolve(undefined); }),
    );

    renderApp();
    await user.click(screen.getByRole('button', { name: 'Complete ToS setup' }));

    expect(await screen.findByText('Setting up your wallet...')).toBeInTheDocument();
    expect(mocks.autoCreateIdentity).not.toHaveBeenCalled();
    expect(mocks.useSyncQueryInvalidation).not.toHaveBeenCalled();

    await act(async () => { releaseFunding(); });

    await waitFor(() => {
      expect(mocks.autoCreateIdentity).toHaveBeenCalledWith(
        mockAgent,
        ['https://tos.example'],
        expect.objectContaining({
          acceptedTermsHashesByEndpoint: { 'https://tos.example': 'hash-tos-v1' },
        }),
      );
    });
  });

  it('persists the recovery phrase right after connect() even if post-connect funding/registration fails', async () => {
    const user = userEvent.setup();
    const mockAgent = { agentDid: { uri: 'did:dht:agent' } } as never;
    mocks.authState.firstTime = true;
    mocks.authState.dwnEndpoints = ['https://tos.example'];
    mocks.connect.mockImplementation(async () => {
      mocks.authState.unlocked = true;
      mocks.authState.firstTime = false;
      mocks.authState.agent = mockAgent;
      useAuthStore.setState({ agent: mockAgent });
      return 'my-seed-phrase-words';
    });
    mocks.applyOnboardingStorageFunding.mockRejectedValueOnce(new Error('503 temporary failure'));

    renderApp();
    await user.click(screen.getByRole('button', { name: 'Complete ToS setup' }));

    await waitFor(() => {
      expect(mocks.setPhrase).toHaveBeenCalledWith('my-seed-phrase-words');
    });
  });

  it('offers a Retry button on FirstIdentityGate when the configured DWN endpoint is unreachable', async () => {
    let online = false;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      if (!online) throw new Error('offline');
      return new Response(JSON.stringify({ registrationRequirements: [] }), { status: 200 });
    });
    try {
      const user = userEvent.setup();
      mocks.authState.unlocked = true;
      mocks.authState.agent = { agentDid: { uri: 'did:dht:agent' } } as never;

      renderApp();
      expect(await screen.findByRole('alert')).toHaveTextContent(/unable to reach wallet-default\.example/i);
      const retryBtn = screen.getByRole('button', { name: /^retry$/i });
      online = true;
      await user.click(retryBtn);

      await waitFor(() => {
        expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('shows PoW verification progress and lets the user cancel during standalone wallet setup', async () => {
    const user = userEvent.setup();
    const mockAgent = { agentDid: { uri: 'did:dht:agent' } } as never;
    let observedSignal: AbortSignal | undefined;

    mocks.authState.firstTime = true;
    mocks.authState.dwnEndpoints = ['https://tos.example'];
    mocks.connect.mockImplementation(async () => {
      mocks.authState.unlocked = true;
      mocks.authState.firstTime = false;
      mocks.authState.agent = mockAgent;
      useAuthStore.setState({ agent: mockAgent });
      return 'seed phrase';
    });
    mocks.applyOnboardingStorageFunding.mockImplementation((params: {
      signal?: AbortSignal;
      onStatus?: (message: string) => void;
    }) => {
      observedSignal = params.signal;
      params.onStatus?.(POW_REGISTRATION_STATUS);
      return new Promise<undefined>((_resolve, reject) => {
        params.signal?.addEventListener('abort', () => {
          reject(new DOMException('Registration cancelled.', 'AbortError'));
        }, { once: true });
      });
    });

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(JSON.stringify({ registrationRequirements: [] }), { status: 200 }),
    );
    try {
      renderApp();
      await user.click(screen.getByRole('button', { name: 'Complete ToS setup' }));

      expect(await screen.findByText(POW_REGISTRATION_STATUS)).toBeInTheDocument();
      expect(screen.getByText(POW_PROGRESS_DETAIL)).toBeInTheDocument();

      await user.click(screen.getByRole('button', { name: 'Cancel' }));

      expect(observedSignal?.aborted).toBe(true);
      // Cancelling clears auto-identity onboarding and drops cleanly into interactive profile setup.
      expect(await screen.findByRole('button', { name: 'Create first identity' })).toBeInTheDocument();
      expect(mocks.autoCreateIdentity).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('does not abort or restart auto-profile setup on ordinary parent rerender, and aborts on real unmount', async () => {
    const observedSignals: Array<AbortSignal | undefined> = [];
    mocks.authState.unlocked = true;
    mocks.authState.agent = { agentDid: { uri: 'did:dht:agent' } } as never;
    mocks.autoCreateIdentity.mockImplementation((_agent, _eps, opts?: { signal?: AbortSignal }) => {
      observedSignals.push(opts?.signal);
      return new Promise(() => {});
    });
    markJustOnboarded();

    const view = renderApp();
    await waitFor(() => expect(mocks.autoCreateIdentity).toHaveBeenCalledTimes(1));
    expect(observedSignals[0]?.aborted).toBe(false);
    // Cancel is hidden during non-PoW profile setup.
    expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument();

    // Ordinary parent rerender (including a fresh array instance with identical endpoints)
    // must NOT abort or restart the in-flight autoCreateIdentity attempt.
    mocks.authState.dwnEndpoints = ['https://wallet-default.example/dwn'];
    view.rerender(
      <MemoryRouter initialEntries={['/']}>
        <App />
      </MemoryRouter>,
    );
    expect(mocks.autoCreateIdentity).toHaveBeenCalledTimes(1);
    expect(observedSignals[0]?.aborted).toBe(false);

    // Real unmount aborts the in-flight setup signal cleanly.
    view.unmount();
    expect(observedSignals[0]?.aborted).toBe(true);
  });

  it('preserves a published identity when PoW is cancelled during FirstIdentityGate auto-setup instead of prompting duplicate profile creation', async () => {
    const user = userEvent.setup();
    const publishedIdentity = { did: { uri: 'did:dht:published-profile' }, metadata: { name: 'Sunny Fox' } };
    mocks.authState.unlocked = true;
    mocks.authState.agent = { agentDid: { uri: 'did:dht:agent' } } as never;
    mocks.autoCreateIdentity.mockImplementation((_agent, _eps, opts?: {
      signal?: AbortSignal;
      onStatus?: (message: string) => void;
    }) => {
      opts?.onStatus?.(POW_REGISTRATION_STATUS);
      return new Promise((_resolve, reject) => {
        opts?.signal?.addEventListener('abort', () => {
          reject(new PublishedIdentitySetupError(
            publishedIdentity,
            new DOMException('Registration cancelled.', 'AbortError'),
          ));
        }, { once: true });
      });
    });
    markJustOnboarded();

    renderApp();
    expect(await screen.findByText(POW_REGISTRATION_STATUS)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));

    // Leaves FirstIdentityGate without showing the duplicate-profile creation button.
    await waitFor(() => {
      expect(screen.queryByText(POW_REGISTRATION_STATUS)).not.toBeInTheDocument();
    });
    expect(screen.queryByRole('button', { name: 'Create first identity' })).not.toBeInTheDocument();
  });

  it('bypasses FirstIdentityGate on /connect/app with an active deep link when unlocked with 0 profiles so needsProfileSetup + ?st= is reachable', async () => {
    mocks.authState.unlocked = true;
    mocks.authState.firstTime = false;
    mocks.authState.agent = { agentDid: { uri: 'did:dht:agent-zero' } } as never;
    const originalUrl = window.location.href;
    const deepLinkHash = '#request_uri=https%3A%2F%2Frelay.example%2Fconnect%2Freq&encryption_key=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
    window.history.replaceState(null, '', `/connect/app?st=zeroProfileHandoff12${deepLinkHash}`);
    __resetDeepLinkSessionForTests();

    try {
      renderApp(`/connect/app?st=zeroProfileHandoff12${deepLinkHash}`);

      // Must NOT intercept with FirstIdentityGate — mounts AppConnectPage directly!
      expect(await screen.findByRole('heading', { name: 'App Connect Mock' })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Create first identity' })).not.toBeInTheDocument();
      expect(mocks.useSyncQueryInvalidation).not.toHaveBeenCalled();
    } finally {
      __resetDeepLinkSessionForTests();
      window.history.replaceState(null, '', originalUrl);
    }
  });
});
