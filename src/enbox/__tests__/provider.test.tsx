import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';
import { useState } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { EnboxAuthProvider, useEnboxAuth } from '../provider';
import {
  AUTO_LOCK_CHANGED_EVENT,
  AUTO_LOCK_STORAGE_KEY,
  SESSION_VAULT_PASSWORD_KEY,
  STORAGE_KEYS,
} from '@/lib/constants';
import { useAuthStore } from '@/stores/auth-store';

const TEST_PHRASE =
  'abandon ability able about above absent absorb abstract absurd abuse access accident';
const TEST_ENDPOINTS = ['https://dwn.example'];

const TEST_IDENTITY_SYNC_MODULES = vi.hoisted(() => [
  'https://identity.foundation/modules/profile',
  'https://identity.foundation/modules/connect',
]);

const authMocks = vi.hoisted(() => ({
  create: vi.fn(),
}));

const queryMocks = vi.hoisted(() => ({
  invalidateQueries: vi.fn(),
}));

vi.mock('@enbox/browser', () => ({
  AuthManager: {
    create: authMocks.create,
  },
}));

vi.mock('@tanstack/react-query', () => ({
  useQueryClient: () => queryMocks,
}));

vi.mock('../modules', () => ({
  IDENTITY_SYNC_MODULES: TEST_IDENTITY_SYNC_MODULES,
}));

function createAgent() {
  const agentDidUri = 'did:example:agent';
  return {
    agentDid: {
      uri: agentDidUri,
      metadata: { published: true },
      document: {
        service: [{
          id: `${agentDidUri}#dwn`,
          type: 'DecentralizedWebNode',
          serviceEndpoint: TEST_ENDPOINTS,
        }],
      },
    },
    identity: {
      list: vi.fn().mockResolvedValue([]),
      getDwnEndpoints: vi.fn().mockResolvedValue(TEST_ENDPOINTS),
    },
    rpc: {
      getServerInfo: vi.fn().mockRejectedValue(new Error('offline')),
    },
    sync: {
      hasActiveSubscriptions: false,
      startSync: vi.fn().mockResolvedValue(undefined),
      stopSync: vi.fn().mockResolvedValue(undefined),
      clear: vi.fn().mockResolvedValue(undefined),
    },
    dwn: {
      clearDelegateDecryptionKeys: vi.fn(),
    },
    vault: {
      isInitialized: vi.fn().mockResolvedValue(true),
      getPendingSetup: vi.fn().mockResolvedValue(undefined),
      lock: vi.fn().mockResolvedValue(undefined),
      _store: {
        clear: vi.fn().mockResolvedValue(undefined),
      },
    },
    secrets: {
      _store: {
        clear: vi.fn().mockResolvedValue(undefined),
      },
    },
  };
}

function createAuth(state: 'uninitialized' | 'locked' = 'uninitialized') {
  const agent = createAgent();
  let isLocked = state === 'locked';
  let isConnecting = false;
  const auth = {
    state,
    agent,
    vault: agent.vault,
    connect: vi.fn(),
    connectVault: vi.fn(async () => {
      isLocked = false;
      return { agent, recoveryPhrase: TEST_PHRASE };
    }),
    restoreFromPhrase: vi.fn(async () => {
      isLocked = false;
      return { agent };
    }),
    restoreSession: vi.fn(),
    lock: vi.fn(async () => {
      isLocked = true;
      isConnecting = false;
    }),
    shutdown: vi.fn(async () => {}),
    setLocked: (locked: boolean) => {
      isLocked = locked;
    },
    setConnecting: (connecting: boolean) => {
      isConnecting = connecting;
    },
  };
  Object.defineProperty(auth, 'isLocked', { get: () => isLocked });
  Object.defineProperty(auth, 'isConnecting', { get: () => isConnecting });
  return auth;
}

function ConnectButton() {
  const { connect } = useEnboxAuth();

  return (
    <button
      type="button"
      onClick={() => connect('1234', TEST_ENDPOINTS)}
    >
      Connect
    </button>
  );
}

function SafeConnectButton({ onSettled }: { onSettled?: () => void }) {
  const { connect } = useEnboxAuth();
  return (
    <button
      type="button"
      onClick={() => void connect('1234', TEST_ENDPOINTS).catch(() => {}).finally(onSettled)}
    >
      Connect safely
    </button>
  );
}

function ConcurrentAuthenticationButton() {
  const { connect, restore } = useEnboxAuth();
  return (
    <button
      type="button"
      onClick={() => {
        void connect('1234', TEST_ENDPOINTS).catch(() => {});
        void restore(TEST_PHRASE, '1234').catch(() => {});
      }}
    >
      Authenticate twice
    </button>
  );
}

function UnlockButton({ onSettled }: { onSettled?: () => void }) {
  const { unlock } = useEnboxAuth();
  return (
    <button
      type="button"
      onClick={() => void unlock('1234').catch(() => {}).finally(onSettled)}
    >
      Unlock
    </button>
  );
}

function LockThenUnlockButton() {
  const { lock, unlock } = useEnboxAuth();
  return (
    <button
      type="button"
      onClick={() => {
        lock();
        void unlock('1234').catch(() => {});
      }}
    >
      Lock then unlock
    </button>
  );
}

function LockingStatus() {
  const { isLocking } = useEnboxAuth();
  return <span>{isLocking ? 'wallet-locking' : 'wallet-lock-settled'}</span>;
}

function LockButton() {
  const { lock } = useEnboxAuth();
  return <button type="button" onClick={lock}>Lock now</button>;
}

function AuthStatus() {
  const { error, isLoading } = useEnboxAuth();
  return <span>{isLoading ? 'auth-loading' : error ?? 'auth-ready'}</span>;
}

function InitializationStatus() {
  const { error, retryInitialization } = useEnboxAuth();
  if (!error) return <span>initializing</span>;

  return (
    <div>
      <span>{error}</span>
      <button type="button" onClick={retryInitialization}>Retry initialization</button>
    </div>
  );
}

function RestoreButton({ dwnEndpoints }: { dwnEndpoints?: string[] }) {
  const { restore } = useEnboxAuth();

  return (
    <button
      type="button"
      onClick={() => restore(
        TEST_PHRASE,
        '1234',
        dwnEndpoints === undefined ? undefined : { dwnEndpoints },
      )}
    >
      Restore
    </button>
  );
}

function EndpointProbe() {
  const { dwnEndpoints } = useEnboxAuth();
  return <span>{dwnEndpoints.join(',')}</span>;
}

describe('EnboxAuthProvider restore flow', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    sessionStorage.clear();
    useAuthStore.setState({
      initialized: false,
      firstTime: false,
      agent: null,
    });
  });

  it('uses explicit vault connect for first-time setup', async () => {
    const user = userEvent.setup();
    const auth = createAuth();
    authMocks.create.mockResolvedValue(auth);

    render(
      <EnboxAuthProvider>
        <ConnectButton />
      </EnboxAuthProvider>,
    );

    await waitFor(() => expect(authMocks.create).toHaveBeenCalled());
    await user.click(screen.getByRole('button', { name: 'Connect' }));

    await waitFor(() => {
      expect(auth.connectVault).toHaveBeenCalledWith({
        password     : '1234',
        dwnEndpoints : TEST_ENDPOINTS,
      });
    });
    expect(auth.connect).not.toHaveBeenCalled();
    expect(JSON.parse(localStorage.getItem(STORAGE_KEYS.WALLET_DWN_ENDPOINTS)!)).toEqual({
      version: 1,
      endpoints: TEST_ENDPOINTS,
    });
  });

  it('allows initialization to be retried after manager creation fails', async () => {
    const user = userEvent.setup();
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const auth = createAuth();
    authMocks.create
      .mockRejectedValueOnce(new Error('Storage is unavailable'))
      .mockResolvedValueOnce(auth);

    render(
      <EnboxAuthProvider>
        <InitializationStatus />
      </EnboxAuthProvider>,
    );

    expect(await screen.findByText('Storage is unavailable')).toBeInTheDocument();
    expect(useAuthStore.getState().initialized).toBe(false);

    const retry = screen.getByRole('button', { name: 'Retry initialization' });
    await user.dblClick(retry);

    await waitFor(() => expect(useAuthStore.getState().initialized).toBe(true));
    expect(authMocks.create).toHaveBeenCalledTimes(2);
    expect(screen.getByText('initializing')).toBeInTheDocument();
    consoleError.mockRestore();
  });

  it('rejects a concurrent auth action without tearing down the active attempt', async () => {
    const user = userEvent.setup();
    const auth = createAuth();
    let releaseConnect!: () => void;
    auth.connectVault.mockImplementation(async () => {
      await new Promise<void>((resolve) => {
        releaseConnect = resolve;
      });
      return { agent: auth.agent, recoveryPhrase: TEST_PHRASE };
    });
    authMocks.create.mockResolvedValue(auth);
    sessionStorage.setItem(SESSION_VAULT_PASSWORD_KEY, 'preserved');

    render(
      <EnboxAuthProvider>
        <ConcurrentAuthenticationButton />
      </EnboxAuthProvider>,
    );

    await waitFor(() => expect(authMocks.create).toHaveBeenCalled());
    await user.click(screen.getByRole('button', { name: 'Authenticate twice' }));
    await waitFor(() => expect(auth.connectVault).toHaveBeenCalledOnce());

    expect(auth.restoreFromPhrase).not.toHaveBeenCalled();
    expect(auth.lock).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(SESSION_VAULT_PASSWORD_KEY)).toBe('preserved');

    releaseConnect();
    await waitFor(() => expect(useAuthStore.getState().agent).toBe(auth.agent));
    expect(sessionStorage.getItem(SESSION_VAULT_PASSWORD_KEY)).toBe('1234');
  });

  it('does not re-register the agent or identities when unlocking', async () => {
    const user = userEvent.setup();
    const auth = createAuth('locked');
    const ownerDid = 'did:dht:owner';
    const connectedDid = 'did:dht:connected-owner';
    const endpointsByDid: Record<string, string[]> = {
      [auth.agent.agentDid.uri] : ['https://agent.example/dwn'],
      [ownerDid]                : ['https://owner.example/dwn'],
      [connectedDid]            : ['https://connected.example/dwn'],
    };
    auth.agent.identity.list.mockResolvedValue([
      { did: { uri: ownerDid }, metadata: {} },
      { did: { uri: 'did:jwk:delegate' }, metadata: { connectedDid } },
    ]);
    auth.agent.identity.getDwnEndpoints.mockImplementation(
      async ({ didUri }: { didUri: string }) => endpointsByDid[didUri],
    );
    auth.restoreSession.mockImplementation(async () => {
      auth.setLocked(false);
      return { agent: auth.agent };
    });
    authMocks.create.mockResolvedValue(auth);

    render(
      <EnboxAuthProvider>
        <UnlockButton />
      </EnboxAuthProvider>,
    );

    await waitFor(() => expect(authMocks.create).toHaveBeenCalled());
    await user.click(screen.getByRole('button', { name: 'Unlock' }));

    await waitFor(() => expect(auth.restoreSession).toHaveBeenCalledOnce());
    expect(auth.agent.identity.list).not.toHaveBeenCalled();
    expect(auth.agent.identity.getDwnEndpoints).toHaveBeenCalledOnce();
    expect(auth.agent.identity.getDwnEndpoints).toHaveBeenCalledWith({
      didUri: auth.agent.agentDid.uri,
    });
  });

  it('finishes SDK locking before a new authentication can start', async () => {
    const user = userEvent.setup();
    const auth = createAuth();
    let finishLock!: () => void;
    auth.lock.mockImplementation(() => new Promise<void>((resolve) => {
      finishLock = () => {
        auth.setLocked(true);
        resolve();
      };
    }));
    auth.restoreSession.mockImplementation(async () => {
      auth.setLocked(false);
      return { agent: auth.agent };
    });
    authMocks.create.mockResolvedValue(auth);
    sessionStorage.setItem(SESSION_VAULT_PASSWORD_KEY, '1234');

    render(
      <EnboxAuthProvider>
        <LockThenUnlockButton />
        <LockingStatus />
      </EnboxAuthProvider>,
    );

    await waitFor(() => expect(useAuthStore.getState().initialized).toBe(true));
    useAuthStore.getState().setUnlocked(auth.agent);
    await user.click(screen.getByRole('button', { name: 'Lock then unlock' }));

    await waitFor(() => expect(auth.lock).toHaveBeenCalledOnce());
    expect(screen.getByText('wallet-locking')).toBeInTheDocument();
    expect(useAuthStore.getState().agent).toBeNull();
    expect(sessionStorage.getItem(SESSION_VAULT_PASSWORD_KEY)).toBeNull();
    expect(auth.restoreSession).not.toHaveBeenCalled();

    finishLock();

    await waitFor(() => expect(auth.restoreSession).toHaveBeenCalledOnce());
    expect(screen.getByText('wallet-lock-settled')).toBeInTheDocument();
    expect(useAuthStore.getState().agent).toBe(auth.agent);
  });

  it('fails closed when post-unlock endpoint resolution never settles', async () => {
    const auth = createAuth('locked');
    auth.restoreSession.mockImplementation(async () => {
      auth.setLocked(false);
      return { agent: auth.agent };
    });
    let resolveEndpoints!: (endpoints: string[]) => void;
    auth.agent.identity.getDwnEndpoints.mockReturnValue(new Promise((resolve) => {
      resolveEndpoints = resolve;
    }));
    authMocks.create.mockResolvedValue(auth);

    render(
      <EnboxAuthProvider>
        <UnlockButton />
        <AuthStatus />
      </EnboxAuthProvider>,
    );

    await waitFor(() => expect(authMocks.create).toHaveBeenCalledOnce());
    vi.useFakeTimers();
    fireEvent.click(screen.getByRole('button', { name: 'Unlock' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });

    expect(auth.lock).toHaveBeenCalledOnce();
    expect(useAuthStore.getState().agent).toBeNull();
    expect(sessionStorage.getItem(SESSION_VAULT_PASSWORD_KEY)).toBeNull();
    expect(screen.getByText(
      'Wallet initialization timed out while loading network settings. Try again.',
    )).toBeInTheDocument();
    await act(async () => {
      resolveEndpoints(TEST_ENDPOINTS);
      await Promise.resolve();
    });

    expect(useAuthStore.getState().agent).toBeNull();
    expect(sessionStorage.getItem(SESSION_VAULT_PASSWORD_KEY)).toBeNull();
    expect(queryMocks.invalidateQueries).not.toHaveBeenCalled();
  });

  it.each([false, true])('keeps the wallet locked after late endpoint finalization (automatic=%s)', async (automatic) => {
    const auth = createAuth('locked');
    const settled = vi.fn();
    const cachedEndpoints = ['https://previous.example/dwn'];
    const signedEndpoints = ['https://signed.example/dwn'];
    localStorage.setItem(STORAGE_KEYS.WALLET_DWN_ENDPOINTS, JSON.stringify({ version: 1, endpoints: cachedEndpoints }));
    if (automatic) sessionStorage.setItem(SESSION_VAULT_PASSWORD_KEY, '1234');
    auth.restoreSession.mockImplementation(async () => {
      auth.setLocked(false);
      return { agent: auth.agent };
    });
    let resolveEndpoints!: (endpoints: string[]) => void;
    auth.agent.identity.getDwnEndpoints.mockReturnValue(new Promise((resolve) => { resolveEndpoints = resolve; }));
    authMocks.create.mockResolvedValue(auth);
    render(
      <EnboxAuthProvider>
        <UnlockButton onSettled={settled} />
        <LockButton />
        <AuthStatus />
      </EnboxAuthProvider>,
    );
    await waitFor(() => expect(authMocks.create).toHaveBeenCalledOnce());
    if (!automatic) fireEvent.click(screen.getByRole('button', { name: 'Unlock' }));
    await waitFor(() => expect(auth.agent.identity.getDwnEndpoints).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByRole('button', { name: 'Lock now' }));
    await waitFor(() => expect(auth.lock).toHaveBeenCalledOnce());
    await act(async () => { resolveEndpoints(signedEndpoints); });
    await waitFor(() => expect(useAuthStore.getState().initialized).toBe(true));
    if (!automatic) await waitFor(() => expect(settled).toHaveBeenCalledOnce());
    expect(auth.isLocked).toBe(true);
    expect(useAuthStore.getState().agent).toBeNull();
    expect(sessionStorage.getItem(SESSION_VAULT_PASSWORD_KEY)).toBeNull();
    expect(JSON.parse(localStorage.getItem(STORAGE_KEYS.WALLET_DWN_ENDPOINTS)!)).toEqual({ version: 1, endpoints: cachedEndpoints });
    expect(queryMocks.invalidateQueries).not.toHaveBeenCalled();

    // Cancellation ends this attempt; a later explicit unlock still works.
    auth.agent.identity.getDwnEndpoints.mockResolvedValue(signedEndpoints);
    fireEvent.click(screen.getByRole('button', { name: 'Unlock' }));
    await waitFor(() => expect(useAuthStore.getState().agent).toBe(auth.agent));
  });

  it.each([false, true])('cancels session restore while SDK locking is pending (automatic=%s)', async (automatic) => {
    const auth = createAuth('locked');
    const settled = vi.fn();
    let finishRestore!: (session: { agent: typeof auth.agent }) => void;
    auth.restoreSession.mockReturnValue(new Promise((resolve) => {
      finishRestore = (session) => {
        auth.setLocked(false);
        resolve(session);
      };
    }));
    let finishLock!: () => void;
    let lockCalls = 0;
    auth.lock.mockImplementation(() => {
      lockCalls += 1;
      if (lockCalls === 1) {
        return new Promise<void>((resolve) => {
          finishLock = () => { auth.setLocked(true); resolve(); };
        });
      }
      auth.setLocked(true);
      return Promise.resolve();
    });
    if (automatic) sessionStorage.setItem(SESSION_VAULT_PASSWORD_KEY, '1234');
    authMocks.create.mockResolvedValue(auth);
    render(
      <EnboxAuthProvider>
        <UnlockButton onSettled={settled} />
        <LockButton />
      </EnboxAuthProvider>,
    );
    await waitFor(() => expect(authMocks.create).toHaveBeenCalledOnce());
    if (!automatic) fireEvent.click(screen.getByRole('button', { name: 'Unlock' }));
    await waitFor(() => expect(auth.restoreSession).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByRole('button', { name: 'Lock now' }));
    await waitFor(() => expect(auth.lock).toHaveBeenCalledOnce());
    await act(async () => { finishRestore({ agent: auth.agent }); });
    expect(auth.connectVault).not.toHaveBeenCalled();
    expect(auth.agent.identity.getDwnEndpoints).not.toHaveBeenCalled();
    await act(async () => { finishLock(); });
    if (!automatic) await waitFor(() => expect(settled).toHaveBeenCalledOnce());
    else await waitFor(() => expect(useAuthStore.getState().initialized).toBe(true));
    expect(auth.isLocked).toBe(true);
    expect(useAuthStore.getState().agent).toBeNull();
    expect(sessionStorage.getItem(SESSION_VAULT_PASSWORD_KEY)).toBeNull();
  });

  it('cancels session restore when its provider unmounts', async () => {
    const auth = createAuth('locked');
    const settled = vi.fn();
    let finishRestore!: (session: { agent: typeof auth.agent }) => void;
    auth.restoreSession.mockReturnValue(new Promise((resolve) => {
      finishRestore = (session) => {
        auth.setLocked(false);
        resolve(session);
      };
    }));
    authMocks.create.mockResolvedValue(auth);
    const view = render(<EnboxAuthProvider><UnlockButton onSettled={settled} /></EnboxAuthProvider>);
    await waitFor(() => expect(useAuthStore.getState().initialized).toBe(true));
    fireEvent.click(screen.getByRole('button', { name: 'Unlock' }));
    await waitFor(() => expect(auth.restoreSession).toHaveBeenCalledOnce());
    view.unmount();
    await act(async () => { finishRestore({ agent: auth.agent }); });
    await waitFor(() => expect(settled).toHaveBeenCalledOnce());
    expect(auth.shutdown).toHaveBeenCalledOnce();
    expect(auth.connectVault).not.toHaveBeenCalled();
    expect(auth.agent.identity.getDwnEndpoints).not.toHaveBeenCalled();
    expect(useAuthStore.getState().agent).toBeNull();
    expect(sessionStorage.getItem(SESSION_VAULT_PASSWORD_KEY)).toBeNull();
  });

  it('does not clear a replacement provider session after a stale rollback lock completes', async () => {
    const original = createAuth('locked');
    const replacement = createAuth('locked');
    const originalSettled = vi.fn();
    original.restoreSession.mockImplementation(async () => {
      original.setLocked(false);
      return { agent: original.agent };
    });
    original.agent.identity.getDwnEndpoints.mockRejectedValue(new Error('endpoint lookup failed'));
    let finishOriginalLock!: () => void;
    original.lock.mockImplementation(() => new Promise<void>((resolve) => {
      finishOriginalLock = () => { original.setLocked(true); resolve(); };
    }));
    replacement.restoreSession.mockImplementation(async () => {
      replacement.setLocked(false);
      return { agent: replacement.agent };
    });
    authMocks.create.mockResolvedValueOnce(original).mockResolvedValueOnce(replacement);
    const view = render(
      <EnboxAuthProvider key="original"><UnlockButton onSettled={originalSettled} /></EnboxAuthProvider>,
    );
    await waitFor(() => expect(useAuthStore.getState().initialized).toBe(true));
    fireEvent.click(screen.getByRole('button', { name: 'Unlock' }));
    await waitFor(() => expect(original.lock).toHaveBeenCalledOnce());

    view.rerender(<EnboxAuthProvider key="replacement"><UnlockButton /></EnboxAuthProvider>);
    await waitFor(() => expect(authMocks.create).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(useAuthStore.getState().initialized).toBe(true));
    fireEvent.click(screen.getByRole('button', { name: 'Unlock' }));
    await waitFor(() => expect(useAuthStore.getState().agent).toBe(replacement.agent));
    expect(sessionStorage.getItem(SESSION_VAULT_PASSWORD_KEY)).toBe('1234');

    await act(async () => { finishOriginalLock(); });
    await waitFor(() => expect(originalSettled).toHaveBeenCalledOnce());
    expect(useAuthStore.getState().agent).toBe(replacement.agent);
    expect(sessionStorage.getItem(SESSION_VAULT_PASSWORD_KEY)).toBe('1234');
    expect(replacement.lock).not.toHaveBeenCalled();
  });

  it('unlocks immediately from locally retained signed endpoints and refreshes them in the background', async () => {
    const retainedEndpoints = ['https://retained.example/dwn'];
    const refreshedEndpoints = ['https://refreshed.example/dwn'];
    const auth = createAuth('locked');
    const agentDidUri = auth.agent.agentDid.uri;
    Object.assign(auth.agent, {
      did: {
        cache: {
          getRetained: vi.fn().mockResolvedValue({
            didDocument: {
              id: agentDidUri,
              service: [{
                id: `${agentDidUri}#dwn`,
                type: 'DecentralizedWebNode',
                serviceEndpoint: retainedEndpoints,
              }],
            },
          }),
        },
      },
    });
    auth.restoreSession.mockImplementation(async () => {
      auth.setLocked(false);
      return { agent: auth.agent };
    });
    let resolveBackgroundRefresh!: (endpoints: string[]) => void;
    auth.agent.identity.getDwnEndpoints.mockReturnValue(new Promise((resolve) => {
      resolveBackgroundRefresh = resolve;
    }));
    authMocks.create.mockResolvedValue(auth);

    render(
      <EnboxAuthProvider>
        <UnlockButton />
        <EndpointProbe />
      </EnboxAuthProvider>,
    );

    await waitFor(() => expect(useAuthStore.getState().initialized).toBe(true));
    fireEvent.click(screen.getByRole('button', { name: 'Unlock' }));

    // Unlocked immediately from retained cache without waiting for getDwnEndpoints.
    await waitFor(() => expect(useAuthStore.getState().agent).toBe(auth.agent));
    expect(screen.getByText(retainedEndpoints[0])).toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem(STORAGE_KEYS.WALLET_DWN_ENDPOINTS)!)).toEqual({
      version: 1,
      endpoints: retainedEndpoints,
    });
    expect(auth.agent.identity.getDwnEndpoints).toHaveBeenCalledOnce();

    // Background refresh adopts updated endpoints once the resolver finishes.
    await act(async () => {
      resolveBackgroundRefresh(refreshedEndpoints);
    });
    await screen.findByText(refreshedEndpoints[0]);
    expect(JSON.parse(localStorage.getItem(STORAGE_KEYS.WALLET_DWN_ENDPOINTS)!)).toEqual({
      version: 1,
      endpoints: refreshedEndpoints,
    });
  });

  it('ignores a late background endpoint refresh after the wallet locks', async () => {
    const retainedEndpoints = ['https://retained.example/dwn'];
    const staleRefreshEndpoints = ['https://stale-refresh.example/dwn'];
    const auth = createAuth('locked');
    const agentDidUri = auth.agent.agentDid.uri;
    Object.assign(auth.agent, {
      did: {
        cache: {
          getRetained: vi.fn().mockResolvedValue({
            didDocument: {
              id: agentDidUri,
              service: [{
                id: `${agentDidUri}#dwn`,
                type: 'DecentralizedWebNode',
                serviceEndpoint: retainedEndpoints,
              }],
            },
          }),
        },
      },
    });
    auth.restoreSession.mockImplementation(async () => {
      auth.setLocked(false);
      return { agent: auth.agent };
    });
    let resolveBackgroundRefresh!: (endpoints: string[]) => void;
    auth.agent.identity.getDwnEndpoints.mockReturnValue(new Promise((resolve) => {
      resolveBackgroundRefresh = resolve;
    }));
    authMocks.create.mockResolvedValue(auth);

    render(
      <EnboxAuthProvider>
        <UnlockButton />
        <LockButton />
        <EndpointProbe />
      </EnboxAuthProvider>,
    );

    await waitFor(() => expect(useAuthStore.getState().initialized).toBe(true));
    fireEvent.click(screen.getByRole('button', { name: 'Unlock' }));
    await waitFor(() => expect(useAuthStore.getState().agent).toBe(auth.agent));

    fireEvent.click(screen.getByRole('button', { name: 'Lock now' }));
    await waitFor(() => expect(auth.lock).toHaveBeenCalledOnce());

    await act(async () => {
      resolveBackgroundRefresh(staleRefreshEndpoints);
      await Promise.resolve();
    });

    expect(screen.getByText(retainedEndpoints[0])).toBeInTheDocument();
  });

  it('bounds AuthManager.create, shuts down a late-resolving instance, and allows retrying', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const lateAuth = createAuth('locked');
    const recoveredAuth = createAuth('locked');
    let resolveStalledCreate!: (auth: ReturnType<typeof createAuth>) => void;
    authMocks.create
      .mockReturnValueOnce(new Promise((resolve) => {
        resolveStalledCreate = resolve;
      }))
      .mockResolvedValueOnce(recoveredAuth);
    vi.useFakeTimers();

    render(
      <EnboxAuthProvider>
        <InitializationStatus />
      </EnboxAuthProvider>,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });

    expect(screen.getByText(/Wallet initialization timed out/i)).toBeInTheDocument();
    expect(useAuthStore.getState().initialized).toBe(false);

    await act(async () => {
      resolveStalledCreate(lateAuth);
      await Promise.resolve();
    });
    expect(lateAuth.shutdown).toHaveBeenCalledOnce();

    fireEvent.click(screen.getByRole('button', { name: 'Retry initialization' }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(useAuthStore.getState().initialized).toBe(true);
    consoleError.mockRestore();
  });

  it('bounds restoreSession and rolls back auth.lock when a cross-tab lock stalls while connecting', async () => {
    const auth = createAuth('locked');
    auth.restoreSession.mockImplementation(() => {
      auth.setConnecting(true);
      return new Promise(() => {});
    });
    authMocks.create.mockResolvedValue(auth);

    render(
      <EnboxAuthProvider>
        <UnlockButton />
        <AuthStatus />
      </EnboxAuthProvider>,
    );

    await waitFor(() => expect(useAuthStore.getState().initialized).toBe(true));
    vi.useFakeTimers();
    fireEvent.click(screen.getByRole('button', { name: 'Unlock' }));

    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });

    expect(auth.lock).toHaveBeenCalledOnce();
    expect(screen.getByText(/Unlocking timed out/i)).toBeInTheDocument();
    expect(useAuthStore.getState().agent).toBeNull();
  });

  it('bounds auth.lock so a stalled lock does not permanently disable unlock', async () => {
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const auth = createAuth('locked');
    auth.lock.mockReturnValue(new Promise(() => {}));
    authMocks.create.mockResolvedValue(auth);

    render(
      <EnboxAuthProvider>
        <LockButton />
        <LockingStatus />
      </EnboxAuthProvider>,
    );

    await waitFor(() => expect(useAuthStore.getState().initialized).toBe(true));
    act(() => {
      useAuthStore.getState().setUnlocked(auth.agent);
    });
    vi.useFakeTimers();

    fireEvent.click(screen.getByRole('button', { name: 'Lock now' }));
    expect(screen.getByText('wallet-locking')).toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });

    expect(screen.getByText('wallet-lock-settled')).toBeInTheDocument();
    consoleWarn.mockRestore();
  });

  it('waits for an in-flight shutdown before creating a replacement AuthManager', async () => {
    const original = createAuth('locked');
    const replacement = createAuth('locked');
    let finishShutdown!: () => void;
    original.shutdown.mockReturnValue(new Promise<void>((resolve) => {
      finishShutdown = resolve;
    }));
    authMocks.create.mockResolvedValueOnce(original).mockResolvedValueOnce(replacement);

    const view = render(
      <EnboxAuthProvider key="first">
        <div />
      </EnboxAuthProvider>,
    );
    await waitFor(() => expect(useAuthStore.getState().initialized).toBe(true));

    view.rerender(
      <EnboxAuthProvider key="second">
        <div />
      </EnboxAuthProvider>,
    );

    await waitFor(() => expect(original.shutdown).toHaveBeenCalledOnce());
    expect(authMocks.create).toHaveBeenCalledTimes(1);

    await act(async () => {
      finishShutdown();
    });
    await waitFor(() => expect(authMocks.create).toHaveBeenCalledTimes(2));
  });

  it('applies updated auto-lock timeouts immediately while unlocked', async () => {
    localStorage.setItem(AUTO_LOCK_STORAGE_KEY, '0');
    const auth = createAuth('locked');
    authMocks.create.mockResolvedValue(auth);

    render(
      <EnboxAuthProvider>
        <div />
      </EnboxAuthProvider>,
    );

    await waitFor(() => expect(useAuthStore.getState().initialized).toBe(true));
    vi.useFakeTimers();
    act(() => {
      useAuthStore.getState().setUnlocked(auth.agent);
    });

    // Initially "Never" (0): advancing time does not lock.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(auth.lock).not.toHaveBeenCalled();

    // Updating the timeout while unlocked schedules lock immediately.
    localStorage.setItem(AUTO_LOCK_STORAGE_KEY, '5000');
    act(() => {
      window.dispatchEvent(new Event(AUTO_LOCK_CHANGED_EVENT));
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(auth.lock).toHaveBeenCalledOnce();
  });

  it('aborts stalled endpoint finalization immediately on lock so re-unlock is not blocked', async () => {
    const auth = createAuth('locked');
    auth.restoreSession.mockImplementation(async () => {
      auth.setLocked(false);
      return { agent: auth.agent };
    });
    auth.agent.identity.getDwnEndpoints
      .mockReturnValueOnce(new Promise(() => {}))
      .mockResolvedValueOnce(['https://dwn.example']);
    authMocks.create.mockResolvedValue(auth);

    render(
      <EnboxAuthProvider>
        <UnlockButton />
        <LockButton />
      </EnboxAuthProvider>,
    );

    await waitFor(() => expect(useAuthStore.getState().initialized).toBe(true));
    fireEvent.click(screen.getByRole('button', { name: 'Unlock' }));
    await waitFor(() => expect(auth.agent.identity.getDwnEndpoints).toHaveBeenCalledTimes(1));

    // Locking aborts the stalled getDwnEndpoints call immediately rather than
    // holding authenticationControllerRef for the full 10s finalization timeout.
    fireEvent.click(screen.getByRole('button', { name: 'Lock now' }));
    await waitFor(() => expect(auth.lock).toHaveBeenCalled());

    fireEvent.click(screen.getByRole('button', { name: 'Unlock' }));
    await waitFor(() => expect(useAuthStore.getState().agent).toBe(auth.agent));
  });

  it('prefers public getRetainedDwnEndpointStatus and does not let background refresh clobber adoptDwnEndpoints', async () => {
    const user = userEvent.setup();
    const auth = createAuth('locked');
    let resolveBackgroundRefresh!: (endpoints: string[]) => void;
    const backgroundRefresh = new Promise<string[]>((resolve) => {
      resolveBackgroundRefresh = resolve;
    });
    auth.agent.identity.getDwnEndpoints.mockReturnValueOnce(backgroundRefresh);
    Object.assign(auth.agent.identity, {
      getRetainedDwnEndpointStatus: vi.fn().mockResolvedValue({
        status: 'ready',
        endpoints: ['https://retained.example'],
      }),
    });
    auth.restoreSession.mockImplementation(async () => {
      auth.setLocked(false);
      return { agent: auth.agent };
    });
    authMocks.create.mockResolvedValue(auth);

    function AdoptButton() {
      const { adoptDwnEndpoints, dwnEndpoints } = useEnboxAuth();
      return (
        <div>
          <button type="button" onClick={() => adoptDwnEndpoints(['https://manual.example'])}>
            Adopt
          </button>
          <output data-testid="endpoints">{dwnEndpoints.join(',')}</output>
        </div>
      );
    }

    render(
      <EnboxAuthProvider>
        <UnlockButton />
        <AdoptButton />
      </EnboxAuthProvider>,
    );

    await waitFor(() => expect(useAuthStore.getState().initialized).toBe(true));
    await user.click(screen.getByRole('button', { name: 'Unlock' }));
    await waitFor(() => expect(screen.getByTestId('endpoints')).toHaveTextContent('https://retained.example'));

    await user.click(screen.getByRole('button', { name: 'Adopt' }));
    expect(screen.getByTestId('endpoints')).toHaveTextContent('https://manual.example');

    await act(async () => {
      resolveBackgroundRefresh(['https://stale-refresh.example']);
      await Promise.resolve();
    });
    expect(screen.getByTestId('endpoints')).toHaveTextContent('https://manual.example');
  });

  it('does not advance endpointsRevision when adoptDwnEndpoints rejects invalid input', async () => {
    const user = userEvent.setup();
    const auth = createAuth('locked');
    let resolveBackgroundRefresh!: (endpoints: string[]) => void;
    const backgroundRefresh = new Promise<string[]>((resolve) => {
      resolveBackgroundRefresh = resolve;
    });
    auth.agent.identity.getDwnEndpoints.mockReturnValueOnce(backgroundRefresh);
    Object.assign(auth.agent.identity, {
      getRetainedDwnEndpointStatus: vi.fn().mockResolvedValue({
        status    : 'ready',
        endpoints : ['https://retained.example'],
      }),
    });
    auth.restoreSession.mockImplementation(async () => {
      auth.setLocked(false);
      return { agent: auth.agent };
    });
    authMocks.create.mockResolvedValue(auth);

    let thrown: unknown;
    function InvalidAdoptButton() {
      const { adoptDwnEndpoints, dwnEndpoints } = useEnboxAuth();
      return (
        <div>
          <button
            type="button"
            onClick={() => {
              try {
                adoptDwnEndpoints(['not-a-valid-url']);
              } catch (err) {
                thrown = err;
              }
            }}
          >
            Adopt Invalid
          </button>
          <output data-testid="endpoints">{dwnEndpoints.join(',')}</output>
        </div>
      );
    }

    render(
      <EnboxAuthProvider>
        <UnlockButton />
        <InvalidAdoptButton />
      </EnboxAuthProvider>,
    );

    await waitFor(() => expect(useAuthStore.getState().initialized).toBe(true));
    await user.click(screen.getByRole('button', { name: 'Unlock' }));
    await waitFor(() => expect(screen.getByTestId('endpoints')).toHaveTextContent('https://retained.example'));

    await user.click(screen.getByRole('button', { name: 'Adopt Invalid' }));
    expect(thrown).toBeInstanceOf(Error);

    await act(async () => {
      resolveBackgroundRefresh(['https://fresh-refresh.example']);
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByTestId('endpoints')).toHaveTextContent('https://fresh-refresh.example'));
  });

  it('configures AuthManager to own live sync for every session flow', async () => {
    const auth = createAuth();
    authMocks.create.mockResolvedValue(auth);

    render(
      <EnboxAuthProvider>
        <div />
      </EnboxAuthProvider>,
    );

    await waitFor(() => {
      const [options] = authMocks.create.mock.calls[0];
      expect(options).toEqual(expect.objectContaining({
        identitySyncModules: TEST_IDENTITY_SYNC_MODULES,
        registration: expect.objectContaining({ persistTokens: true }),
        sync: 'live',
      }));
    });
  });

  it('does not start restored-session sync a second time in the provider', async () => {
    const user = userEvent.setup();
    const settled = vi.fn();
    const auth = createAuth('locked');
    auth.restoreSession.mockImplementation(async () => {
      auth.setLocked(false);
      return { agent: auth.agent };
    });
    authMocks.create.mockResolvedValue(auth);

    render(
      <EnboxAuthProvider>
        <UnlockButton onSettled={settled} />
      </EnboxAuthProvider>,
    );

    await waitFor(() => expect(authMocks.create).toHaveBeenCalled());
    await user.click(screen.getByRole('button', { name: 'Unlock' }));

    await waitFor(() => expect(settled).toHaveBeenCalledOnce());
    expect(useAuthStore.getState().agent).toBe(auth.agent);
    expect(auth.agent.sync.startSync).not.toHaveBeenCalled();
  });

  it('shuts down its AuthManager when unmounted', async () => {
    const auth = createAuth();
    authMocks.create.mockResolvedValue(auth);

    const view = render(
      <EnboxAuthProvider>
        <div />
      </EnboxAuthProvider>,
    );

    await waitFor(() => expect(useAuthStore.getState().initialized).toBe(true));
    useAuthStore.getState().setUnlocked(auth.agent);
    view.unmount();

    await waitFor(() => expect(auth.shutdown).toHaveBeenCalledOnce());
    expect(useAuthStore.getState()).toMatchObject({
      agent       : null,
      initialized : false,
    });
  });

  it('does not publish an agent after unmount during endpoint resolution', async () => {
    const user = userEvent.setup();
    const auth = createAuth();
    const settled = vi.fn();
    let resolveEndpoints!: (endpoints: string[]) => void;
    auth.agent.identity.getDwnEndpoints.mockReturnValue(new Promise((resolve) => {
      resolveEndpoints = resolve;
    }));
    authMocks.create.mockResolvedValue(auth);

    const view = render(
      <EnboxAuthProvider>
        <SafeConnectButton onSettled={settled} />
      </EnboxAuthProvider>,
    );

    await waitFor(() => expect(useAuthStore.getState().initialized).toBe(true));
    await user.click(screen.getByRole('button', { name: 'Connect safely' }));
    await waitFor(() => expect(auth.agent.identity.getDwnEndpoints).toHaveBeenCalledOnce());

    view.unmount();
    resolveEndpoints(TEST_ENDPOINTS);

    await waitFor(() => expect(settled).toHaveBeenCalledOnce());
    expect(auth.shutdown).toHaveBeenCalledOnce();
    expect(auth.lock).not.toHaveBeenCalled();
    expect(useAuthStore.getState()).toMatchObject({
      agent       : null,
      initialized : false,
    });
    expect(sessionStorage.getItem(SESSION_VAULT_PASSWORD_KEY)).toBeNull();
    expect(queryMocks.invalidateQueries).not.toHaveBeenCalled();
  });

  it('shuts down an AuthManager that finishes creating after unmount', async () => {
    const auth = createAuth();
    let resolveCreate!: (value: typeof auth) => void;
    authMocks.create.mockReturnValue(new Promise((resolve) => {
      resolveCreate = resolve;
    }));

    const view = render(
      <EnboxAuthProvider>
        <div />
      </EnboxAuthProvider>,
    );

    await waitFor(() => expect(authMocks.create).toHaveBeenCalledOnce());
    view.unmount();
    resolveCreate(auth);

    await waitFor(() => expect(auth.shutdown).toHaveBeenCalledOnce());
    expect(useAuthStore.getState().initialized).toBe(false);
  });

  it('shows the validated cache without treating it as endpoint authority', async () => {
    const cachedEndpoints = ['https://actor-a.example/dwn'];
    localStorage.setItem(STORAGE_KEYS.WALLET_DWN_ENDPOINTS, JSON.stringify({
      version: 1,
      endpoints: cachedEndpoints,
    }));
    const auth = createAuth();
    authMocks.create.mockResolvedValue(auth);

    render(
      <EnboxAuthProvider>
        <EndpointProbe />
      </EnboxAuthProvider>,
    );

    await waitFor(() => {
      expect(authMocks.create).toHaveBeenCalledOnce();
    });
    expect(authMocks.create.mock.calls[0][0]).not.toHaveProperty('dwnEndpoints');
    expect(screen.getByText(cachedEndpoints[0])).toBeInTheDocument();
  });

  it('replaces the cache with signed agent DID endpoints after session restore', async () => {
    const signedEndpoints = ['https://signed-agent.example/dwn'];
    const auth = createAuth('locked');
    auth.agent.agentDid.document.service[0].serviceEndpoint = ['https://portable-snapshot.example/dwn'];
    auth.agent.identity.getDwnEndpoints.mockResolvedValue(signedEndpoints);
    auth.restoreSession.mockResolvedValue({ agent: auth.agent });
    authMocks.create.mockResolvedValue(auth);
    sessionStorage.setItem(SESSION_VAULT_PASSWORD_KEY, '1234');
    localStorage.setItem(STORAGE_KEYS.WALLET_DWN_ENDPOINTS, JSON.stringify({
      version: 1,
      endpoints: ['https://tampered-cache.example/dwn'],
    }));

    render(
      <EnboxAuthProvider>
        <EndpointProbe />
      </EnboxAuthProvider>,
    );

    await screen.findByText(signedEndpoints[0]);
    expect(JSON.parse(localStorage.getItem(STORAGE_KEYS.WALLET_DWN_ENDPOINTS)!)).toEqual({
      version: 1,
      endpoints: signedEndpoints,
    });
  });

  it('relocks a vault unlocked by an incomplete automatic restore', async () => {
    const auth = createAuth('locked');
    auth.restoreSession.mockImplementation(async () => {
      auth.setLocked(false);
      return undefined;
    });
    authMocks.create.mockResolvedValue(auth);
    sessionStorage.setItem(SESSION_VAULT_PASSWORD_KEY, '1234');

    render(
      <EnboxAuthProvider>
        <div />
      </EnboxAuthProvider>,
    );

    await waitFor(() => expect(auth.lock).toHaveBeenCalledOnce());
    expect(auth.isLocked).toBe(true);
    expect(sessionStorage.getItem(SESSION_VAULT_PASSWORD_KEY)).toBeNull();
    expect(useAuthStore.getState().agent).toBeNull();
  });

  it('passes selected recovery endpoints to the SDK and retains signed agent defaults', async () => {
    const signedEndpoints = ['https://signed-agent.example/dwn'];
    const user = userEvent.setup();
    const auth = createAuth('locked');
    auth.agent.agentDid.document.service[0].serviceEndpoint = ['https://portable-snapshot.example/dwn'];
    auth.agent.identity.getDwnEndpoints.mockResolvedValue(signedEndpoints);
    authMocks.create.mockResolvedValue(auth);

    render(
      <EnboxAuthProvider>
        <RestoreButton dwnEndpoints={TEST_ENDPOINTS} />
        <EndpointProbe />
      </EnboxAuthProvider>,
    );

    await waitFor(() => expect(authMocks.create).toHaveBeenCalled());
    await user.click(screen.getByRole('button', { name: 'Restore' }));

    await screen.findByText(signedEndpoints[0]);
    expect(auth.restoreFromPhrase).toHaveBeenCalledWith(expect.objectContaining({
      dwnEndpoints: TEST_ENDPOINTS,
    }));
    expect(JSON.parse(localStorage.getItem(STORAGE_KEYS.WALLET_DWN_ENDPOINTS)!)).toEqual({
      version: 1,
      endpoints: signedEndpoints,
    });
  });

  it('rolls back an SDK session when the stored agent DID service is malformed', async () => {
    const user = userEvent.setup();
    const auth = createAuth();
    auth.agent.identity.getDwnEndpoints.mockRejectedValue(
      new Error('Agent DID does not contain a DWN service.'),
    );
    authMocks.create.mockResolvedValue(auth);

    render(
      <EnboxAuthProvider>
        <SafeConnectButton />
      </EnboxAuthProvider>,
    );

    await waitFor(() => expect(authMocks.create).toHaveBeenCalled());
    await user.click(screen.getByRole('button', { name: 'Connect safely' }));

    await waitFor(() => expect(auth.lock).toHaveBeenCalledOnce());
    expect(useAuthStore.getState().agent).toBeNull();
  });

  it('uses restoreFromPhrase instead of generic connect', async () => {
    const user = userEvent.setup();
    const auth = createAuth();
    authMocks.create.mockResolvedValue(auth);

    render(
      <EnboxAuthProvider>
        <RestoreButton />
      </EnboxAuthProvider>,
    );

    await waitFor(() => expect(authMocks.create).toHaveBeenCalled());
    await user.click(screen.getByRole('button', { name: 'Restore' }));

    await waitFor(() => {
      expect(auth.restoreFromPhrase).toHaveBeenCalledWith({
        password       : '1234',
        recoveryPhrase : TEST_PHRASE,
      });
    });
    expect(auth.connect).not.toHaveBeenCalled();
    expect(auth.connectVault).not.toHaveBeenCalled();
  });

  it('lets the SDK reset the local vault password for forgot-PIN phrase restore', async () => {
    const user = userEvent.setup();
    const auth = createAuth('locked');
    authMocks.create.mockResolvedValue(auth);
    localStorage.setItem('enbox:enbox:auth:previouslyConnected', 'true');

    render(
      <EnboxAuthProvider>
        <RestoreButton />
      </EnboxAuthProvider>,
    );

    await waitFor(() => expect(authMocks.create).toHaveBeenCalled());
    await user.click(screen.getByRole('button', { name: 'Restore' }));

    await waitFor(() => expect(auth.restoreFromPhrase).toHaveBeenCalled());
    expect(auth.agent.sync.stopSync).not.toHaveBeenCalled();
    expect(auth.agent.sync.clear).not.toHaveBeenCalled();
    expect(auth.agent.dwn.clearDelegateDecryptionKeys).not.toHaveBeenCalled();
    expect(auth.agent.vault.lock).not.toHaveBeenCalled();
    expect(auth.agent.vault._store.clear).not.toHaveBeenCalled();
    expect(auth.agent.secrets._store.clear).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(SESSION_VAULT_PASSWORD_KEY)).toBe('1234');
    expect(localStorage.getItem('enbox:enbox:auth:previouslyConnected')).toBe('true');
  });
});

describe('EnboxAuthProvider change PIN', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    sessionStorage.clear();
    useAuthStore.setState({ initialized: false, firstTime: false, agent: null });
  });

  function ChangePinProbe({ current, next }: { current: string; next: string }) {
    const { changePin, verifyPin } = useEnboxAuth();
    const [result, setResult] = useState('');
    return (
      <div>
        <button
          type="button"
          onClick={() => {
            changePin(current, next).then(() => setResult('changed'), (err: Error) => setResult(err.name));
          }}
        >
          Change PIN
        </button>
        <button type="button" onClick={() => setResult(String(verifyPin(current)))}>Verify PIN</button>
        <output>{result}</output>
      </div>
    );
  }

  async function connectedAuth(current: string, next: string) {
    const user = userEvent.setup();
    const auth = createAuth();
    Object.assign(auth.agent.vault, {
      changePassword : vi.fn().mockResolvedValue(undefined),
      isLocked       : vi.fn(() => false),
    });
    authMocks.create.mockResolvedValue(auth);
    render(
      <EnboxAuthProvider>
        <ConnectButton />
        <ChangePinProbe current={current} next={next} />
      </EnboxAuthProvider>,
    );
    await waitFor(() => expect(authMocks.create).toHaveBeenCalled());
    await user.click(screen.getByRole('button', { name: 'Connect' }));
    await waitFor(() => expect(useAuthStore.getState().agent).not.toBeNull());
    return { user, auth, vault: auth.agent.vault as unknown as { changePassword: ReturnType<typeof vi.fn> } };
  }

  it('re-wraps the vault with the new PIN and keeps the session on it', async () => {
    const { user, vault } = await connectedAuth('1234', '5678');
    await user.click(screen.getByRole('button', { name: 'Change PIN' }));

    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('changed'));
    expect(vault.changePassword).toHaveBeenCalledWith({ oldPassword: '1234', newPassword: '5678' });
    expect(sessionStorage.getItem(SESSION_VAULT_PASSWORD_KEY)).toBe('5678');
  });

  it('never hands a wrong current PIN to the vault, which would lock it', async () => {
    const { user, vault } = await connectedAuth('9999', '5678');
    await user.click(screen.getByRole('button', { name: 'Verify PIN' }));
    expect(screen.getByRole('status')).toHaveTextContent('false');

    await user.click(screen.getByRole('button', { name: 'Change PIN' }));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('IncorrectPinError'));
    expect(vault.changePassword).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(SESSION_VAULT_PASSWORD_KEY)).toBe('1234');
  });
});
