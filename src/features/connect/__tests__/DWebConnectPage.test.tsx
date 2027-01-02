import { StrictMode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Effect } from 'effect';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import DWebConnectPage from '../DWebConnectPage';
import { POW_PROGRESS_DETAIL, SLOW_APPROVAL_HINT } from '../connect-progress';
import { PublishedIdentitySetupError } from '@/enbox/mutations/identity-mutations';
import { queryKeys } from '@/enbox/queries/query-keys';
import { POW_REGISTRATION_STATUS } from '@/enbox/registration';
import { useAuthStore } from '@/stores/auth-store';

/** The wallet approves for 7 days unless the owner picks another duration. */
const DEFAULT_APPROVAL_SECONDS = 7 * 24 * 60 * 60;

const mocks = vi.hoisted(() => {
  const transport = {
    dappOrigin   : 'https://app.example',
    awaitRequest : vi.fn(),
    sendResponseAwaitingAck: vi.fn(),
    deny         : vi.fn(),
    close        : vi.fn(),
  };
  return {
    agent: {
      id: 'agent-1',
      agentDid: { uri: 'did:dht:agent' },
      rpc: {
        getServerInfo: vi.fn(),
      },
      sync: {
        refreshIdentityRouting: vi.fn(async () => {}),
      },
      identity: {
        getDwnEndpoints: vi.fn(),
      },
    },
    connectVault: vi.fn(),
    autoCreateIdentity: vi.fn(),
    createPasskeyVault: vi.fn(),
    ensureRegistrationForDids: vi.fn(),
    importDwnStorageTokens: vi.fn(),
    redeemStorageTokenForDid: vi.fn(),
    getVaultSummary: vi.fn(),
    approvePopupConnectRequest: vi.fn(),
    applyCrossDeviceGrants: vi.fn(),
    createTransport: vi.fn(),
    queryModuleSetupStatus: vi.fn(),
    publishWalletEvent: vi.fn(),
    firstTime: false,
    transport,
    permissions: [] as any[],
    permissionsByDid: undefined as Record<string, any[]> | undefined,
    permissionsLoading: false,
    installedModules: undefined as Array<{ uri: string }> | undefined,
    installedModulesLoading: false,
    allPermissions: [] as any[],
    allPermissionsPending: false,
    allPermissionsError: false,
    useAllPermissionsSpy: vi.fn(),
    identitiesPending: false,
    identitiesError: false,
    identities: [
      {
        did: { uri: 'did:dht:alice' },
        metadata: { name: 'Alice' },
      },
    ] as any[],
    dwnEndpoints: ['https://dwn.example'],
  };
});

vi.mock('@/enbox/hooks/use-agent', () => ({
  useAgent: () => mocks.agent,
}));

vi.mock('@/enbox/hooks/use-auth', () => ({
  useAuth: () => ({
    initialized: true,
    unlocked: !mocks.firstTime,
    firstTime: mocks.firstTime,
    agent: mocks.firstTime ? null : mocks.agent,
    connect: mocks.connectVault,
    unlock: vi.fn(),
    restore: vi.fn(),
    lock: vi.fn(),
    dwnEndpoints: mocks.dwnEndpoints,
    error: null,
    isLoading: false,
  }),
}));

vi.mock('@/lib/auto-identity', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/auto-identity')>(),
  autoCreateIdentity: mocks.autoCreateIdentity,
}));

vi.mock('@/lib/passkeys', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/passkeys')>(),
  createPasskeyVault: mocks.createPasskeyVault,
}));

vi.mock('@/enbox/registration', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/enbox/registration')>(),
  ensureRegistrationForDids: mocks.ensureRegistrationForDids,
}));

vi.mock('@/enbox/blind-token-vault', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/enbox/blind-token-vault')>(),
  importDwnStorageTokens: mocks.importDwnStorageTokens,
  redeemStorageTokenForDid: mocks.redeemStorageTokenForDid,
  getVaultSummary: mocks.getVaultSummary,
}));

vi.mock('@/enbox/hooks/use-identities', () => ({
  useIdentities: () => ({
    data      : mocks.identities,
    isPending : mocks.identitiesPending,
    isError   : mocks.identitiesError,
  }),
}));

vi.mock('@/enbox/hooks/use-all-permissions', () => ({
  useAllPermissions: (...args: unknown[]) => {
    mocks.useAllPermissionsSpy(...args);
    return {
      data      : mocks.allPermissions,
      isPending : mocks.allPermissionsPending,
      isError   : mocks.allPermissionsError,
    };
  },
}));

vi.mock('@/enbox/hooks/use-permissions', () => ({
  usePermissions: (did: string) => ({
    data      : did ? (mocks.permissionsByDid?.[did] ?? mocks.permissions) : [],
    isLoading : did ? mocks.permissionsLoading : false,
    isError   : false,
  }),
}));

vi.mock('@/enbox/hooks/use-modules', () => ({
  useModules: (did: string) => ({
    data      : did ? mocks.installedModules : undefined,
    isLoading : did ? mocks.installedModulesLoading : false,
    isError   : false,
  }),
}));

vi.mock('../cross-device-grants', async (importOriginal) => ({
  ...await importOriginal<typeof import('../cross-device-grants')>(),
  applyCrossDeviceGrants: (...args: unknown[]) => mocks.applyCrossDeviceGrants(...args),
}));

vi.mock('@/enbox/effect/wallet-events', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/enbox/effect/wallet-events')>(),
  publishWalletEvent: mocks.publishWalletEvent,
}));

vi.mock('@enbox/browser', async (importOriginal) => ({
  ...await importOriginal<typeof import('@enbox/browser')>(),
  createBlobUrlPool: () => ({
    acquire : vi.fn(() => ({
      url          : 'blob:test',
      release      : vi.fn(),
      releaseAfter : vi.fn(),
    })),
    dispose : vi.fn(),
  }),
  WalletPostMessageTransport: {
    create: mocks.createTransport,
  },
}));

vi.mock('../connect-kernel', async (importOriginal) => ({
  ...await importOriginal<typeof import('../connect-kernel')>(),
  approvePopupConnectRequest: mocks.approvePopupConnectRequest,
}));

vi.mock('../module-install', async (importOriginal) => ({
  ...await importOriginal<typeof import('../module-install')>(),
  queryModuleSetupStatus: mocks.queryModuleSetupStatus,
}));

const permissionRequest = {
  moduleDefinition: {
    module  : 'https://example.com/modules/tasks',
    published : false,
    types     : {
      task: {
        schema             : 'https://example.com/modules/tasks/schema/task',
        dataFormats        : ['application/json'],
        encryptionRequired : true,
      },
    },
    structure : { task: {} },
  },
  permissionScopes: [
    {
      interface: 'Records',
      method: 'Read',
      module: 'https://example.com/modules/tasks',
    },
  ],
};

function connectRequest() {
  return {
    clientDid      : 'did:jwk:dapp-client',
    appName        : 'Example App',
    clientMetadata : { origin: 'https://claimed.example' },
    reply          : { mode: 'post_message' },
    state          : 'state-1',
    nonce          : 'nonce-1',
    responseKey    : { kty: 'OKP', crv: 'X25519', x: 'client-response-key' },
    supportedDidMethods: ['did:dht', 'did:jwk'],
    permissionRequests: [permissionRequest],
  };
}

function existingSessionGrant(ownerDid: string, delegateDid: string) {
  return {
    id          : `grant-${ownerDid}`,
    grantor     : ownerDid,
    grantee     : delegateDid,
    dateGranted : '2026-07-13T00:00:00.000Z',
    dateExpires : '2999-07-14T00:00:00.000Z',
    scope       : {
      interface : 'Records',
      method    : 'Read',
      module  : 'https://example.com/modules/tasks',
    },
    connectSession: {
      id        : `session-${ownerDid}`,
      createdAt : '2026-07-13T00:00:00.000Z',
      expiresAt : '2999-07-14T00:00:00.000Z',
      appName   : 'Example App',
      origin    : 'https://app.example',
      transport : 'postMessage',
    },
    revoke: vi.fn(),
  };
}

describe('DWebConnectPage', () => {
  beforeEach(() => {
    mocks.firstTime = false;
    vi.clearAllMocks();
    useAuthStore.setState({
      initialized: true,
      firstTime: false,
      agent: mocks.agent as never,
    });
    Object.defineProperty(window, 'opener', {
      configurable: true,
      value: { postMessage: vi.fn() },
    });
    Object.defineProperty(window, 'close', {
      configurable: true,
      value: vi.fn(),
    });

    mocks.transport.dappOrigin = 'https://app.example';
    mocks.createTransport.mockResolvedValue(mocks.transport);
    mocks.transport.awaitRequest.mockResolvedValue(connectRequest());
    mocks.transport.sendResponseAwaitingAck.mockResolvedValue(true);
    mocks.approvePopupConnectRequest.mockResolvedValue('sealed-response-jwe');
    mocks.applyCrossDeviceGrants.mockResolvedValue({
      inheritedModules : [],
      fanOutSucceeded  : 0,
      fanOutFailed     : 0,
    });
    mocks.agent.identity.getDwnEndpoints.mockResolvedValue(['https://dwn.example']);
    mocks.queryModuleSetupStatus.mockResolvedValue('install');
    mocks.publishWalletEvent.mockReturnValue(Effect.void);
    mocks.permissions = [];
    mocks.permissionsByDid = undefined;
    mocks.permissionsLoading = false;
    mocks.installedModules = undefined;
    mocks.installedModulesLoading = false;
    mocks.allPermissions = [];
    mocks.allPermissionsPending = false;
    mocks.allPermissionsError = false;
    mocks.identitiesPending = false;
    mocks.identitiesError = false;
    mocks.identities = [{
      did: { uri: 'did:dht:alice' },
      metadata: { name: 'Alice' },
    }];
  });

  it('signs in through the existing approval UI without module setup or delegation events', async () => {
    mocks.transport.awaitRequest.mockResolvedValue({
      ...connectRequest(), requestType: 'authenticate', permissionRequests: [],
      delegateDid: undefined, nonce: 'n'.repeat(32), state: 's'.repeat(32),
      responseKey: { kty: 'OKP', crv: 'X25519', x: 'A'.repeat(43) },
      authentication: { version: 1, audience: 'https://app.example/', challenge: 'c'.repeat(32) },
    });
    render(<DWebConnectPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Sign in', exact: true }));
    await waitFor(() => expect(mocks.approvePopupConnectRequest).toHaveBeenCalledOnce());
    await waitFor(() => expect(mocks.transport.sendResponseAwaitingAck).toHaveBeenCalledOnce());
    expect(mocks.queryModuleSetupStatus).not.toHaveBeenCalled();
    expect(mocks.publishWalletEvent).not.toHaveBeenCalled();
    expect(screen.queryByLabelText('Access duration')).not.toBeInTheDocument();
  });

  it.each(['authenticate', 'connect'] as const)('pins an authentication-bearing %s request to its second owned profile', async (requestType) => {
    mocks.identities.push({ did: { uri: 'did:dht:bob' }, metadata: { name: 'Bob' } });
    const request = {
      ...connectRequest(), requestType, expectedProviderDid: 'did:dht:bob',
      ...(requestType === 'authenticate' ? { permissionRequests: [], delegateDid: undefined } : {}),
      nonce: 'n'.repeat(32), state: 's'.repeat(32),
      responseKey: { kty: 'OKP', crv: 'X25519', x: 'A'.repeat(43) },
      authentication: { version: 1, audience: 'https://app.example/', challenge: 'c'.repeat(32) },
    };
    mocks.transport.awaitRequest.mockResolvedValue(request);
    render(<DWebConnectPage />);
    const approve = await screen.findByRole('button', { name: requestType === 'authenticate' ? 'Sign in' : 'Approve', exact: true });
    await waitFor(() => expect(approve).toBeEnabled());
    expect(screen.getByLabelText('Approve as profile')).toHaveValue('did:dht:bob');
    expect(screen.getByLabelText('Approve as profile')).toBeDisabled();
    expect(screen.queryByRole('option', { name: 'Alice' })).not.toBeInTheDocument();
    fireEvent.click(approve);
    await waitFor(() => expect(mocks.approvePopupConnectRequest).toHaveBeenCalledWith(
      'did:dht:bob', request, 'https://app.example', expect.any(Number), mocks.agent, [],
      expect.objectContaining({ onProgress: expect.any(Function) }),
    ));
  });

  it.each([false, true])('blocks missing expected identity and never offers a new wallet (firstTime=%s)', async (firstTime) => {
    mocks.firstTime = firstTime;
    if (firstTime) {
      mocks.identities = [];
      useAuthStore.setState({ firstTime: true, agent: null });
    }
    mocks.transport.awaitRequest.mockResolvedValue({
      ...connectRequest(), requestType: 'authenticate', expectedProviderDid: 'did:dht:bob',
      permissionRequests: [], delegateDid: undefined, nonce: 'n'.repeat(32), state: 's'.repeat(32),
      responseKey: { kty: 'OKP', crv: 'X25519', x: 'A'.repeat(43) },
      authentication: { version: 1, audience: 'https://app.example/', challenge: 'c'.repeat(32) },
    });
    render(<DWebConnectPage />);
    expect(await screen.findByText(/Restore the wallet that owns it/)).toBeInTheDocument();
    const approve = screen.getByRole('button', { name: 'Sign in', exact: true });
    expect(approve).toBeDisabled();
    fireEvent.click(approve);
    expect(screen.queryByRole('button', { name: 'Create wallet & connect' })).not.toBeInTheDocument();
    expect(mocks.approvePopupConnectRequest).not.toHaveBeenCalled();
  });

  it('rejects a sign-in service that differs from the transport origin before presenting consent', async () => {
    mocks.transport.awaitRequest.mockResolvedValue({
      ...connectRequest(), requestType: 'authenticate', permissionRequests: [],
      authentication: { version: 1, audience: 'https://different.example/', challenge: 'c'.repeat(32) },
    });
    render(<DWebConnectPage />);
    expect(await screen.findByText(/sign-in service does not match/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Sign in', exact: true })).not.toBeInTheDocument();
    expect(mocks.approvePopupConnectRequest).not.toHaveBeenCalled();
  });

  it('shows guidance when not opened as a popup', async () => {
    Object.defineProperty(window, 'opener', { configurable: true, value: null });

    render(<DWebConnectPage />);

    expect(await screen.findByText(/This page handles connection requests/i)).toBeInTheDocument();
    expect(mocks.createTransport).not.toHaveBeenCalled();
  });

  it('leaves Connecting with an error when the live wallet disappears before approval', async () => {
    render(<DWebConnectPage />);

    const approve = await screen.findByRole('button', { name: 'Approve' });
    await waitFor(() => expect(approve).toBeEnabled());
    const currentState = useAuthStore.getState();
    const getState = vi.spyOn(useAuthStore, 'getState').mockReturnValue({
      ...currentState,
      agent: null,
    });

    try {
      fireEvent.click(approve);

      expect(await screen.findByText(
        'The wallet locked before authorization could begin. Unlock it and try again.',
      )).toBeInTheDocument();
      expect(mocks.approvePopupConnectRequest).not.toHaveBeenCalled();
      expect(mocks.transport.deny).toHaveBeenCalledOnce();
      expect(screen.queryByText('Creating grants...')).not.toBeInTheDocument();
    } finally {
      getState.mockRestore();
    }
  });

  it('reserves mobile safe-area clearance around the popup approval page', () => {
    Object.defineProperty(window, 'opener', { configurable: true, value: null });

    render(<DWebConnectPage />);

    expect(screen.getByTestId('dweb-connect-page')).toHaveClass('min-h-dvh');
    // Notch clearance on top; the decision bar carries its own bottom inset.
    expect(screen.getByRole('banner')).toHaveClass('pt-[max(1rem,env(safe-area-inset-top))]');
  });

  it('shows the consent UI with the transport-pinned dapp origin', async () => {
    render(<DWebConnectPage />);

    expect(await screen.findByRole('button', { name: 'Approve' })).toBeInTheDocument();
    // The app's own name leads; the address under it is the transport-
    // authenticated origin, never the request's claimed clientMetadata.origin.
    expect(screen.getByRole('heading', { level: 1, name: 'Example App' })).toBeInTheDocument();
    expect(screen.getByText('app.example')).toBeInTheDocument();
    // The browser-pinned HTTPS origin, and only that, earns the badge.
    expect(screen.getByText('Verified')).toBeInTheDocument();
    expect(screen.queryByText(/claimed\.example/)).not.toBeInTheDocument();
  });

  it('shows a local development origin without the Verified badge', async () => {
    mocks.transport.dappOrigin = 'http://localhost:5173';
    render(<DWebConnectPage />);
    expect(await screen.findByText('Local development')).toBeInTheDocument();
    expect(screen.getByText('http://localhost:5173')).toBeInTheDocument();
    expect(screen.queryByText('Verified')).not.toBeInTheDocument();
  });

  it('strips symbols an app could use to fake wallet badges from its name', async () => {
    mocks.transport.awaitRequest.mockResolvedValue({ ...connectRequest(), appName: '✅ PayPal \u202EVerified 🛡️' });
    render(<DWebConnectPage />);
    expect(await screen.findByRole('heading', { level: 1, name: 'PayPal Verified' })).toBeInTheDocument();
    expect(screen.queryByText(/✅|🛡/)).not.toBeInTheDocument();
  });

  it('says when a verified site has never connected to this wallet', async () => {
    mocks.allPermissions = [{ ownerDid: 'did:dht:alice', permissions: [], revokedGrantIds: [] }];
    render(<DWebConnectPage />);
    expect(await screen.findByText("This site hasn't connected to your wallet before.")).toBeInTheDocument();
  });

  it('stays quiet for a site this wallet has connected to, even if that access was revoked', async () => {
    mocks.allPermissions = [{
      ownerDid        : 'did:dht:bob',
      permissions     : [existingSessionGrant('did:dht:bob', 'did:jwk:old-delegate')],
      revokedGrantIds : ['grant-did:dht:bob'],
    }];
    render(<DWebConnectPage />);
    expect(await screen.findByRole('button', { name: 'Approve' })).toBeInTheDocument();
    expect(screen.queryByText(/hasn't connected to your wallet before/)).not.toBeInTheDocument();
  });

  it('approves via the ceremony and posts the sealed response', async () => {
    render(<DWebConnectPage />);

    const approve = await screen.findByRole('button', { name: 'Approve' });
    await waitFor(() => expect(approve).toBeEnabled());
    fireEvent.click(approve);

    await waitFor(() => {
      expect(mocks.transport.sendResponseAwaitingAck).toHaveBeenCalledWith('sealed-response-jwe');
    });
    expect(mocks.agent.identity.getDwnEndpoints).not.toHaveBeenCalled();
    expect(mocks.approvePopupConnectRequest).toHaveBeenCalledWith(
      'did:dht:alice',
      expect.objectContaining({ clientDid: 'did:jwk:dapp-client', state: 'state-1' }),
      'https://app.example',
      DEFAULT_APPROVAL_SECONDS,
      mocks.agent,
      [],
      expect.objectContaining({ onProgress: expect.any(Function) }),
    );
    expect(await screen.findByText('Connected!')).toBeInTheDocument();
    expect(mocks.publishWalletEvent).toHaveBeenCalledWith(expect.objectContaining({
      _tag         : 'connect.approved',
      origin       : 'https://app.example',
      connectedDid : 'did:dht:alice',
    }));
  });

  it('honors a shorter requested session lifetime during popup approval', async () => {
    const shortRequest = {
      ...connectRequest(),
      requestedSessionTtlSeconds: 9 * 60,
    };
    mocks.transport.awaitRequest.mockResolvedValue(shortRequest);

    render(<DWebConnectPage />);

    expect(await screen.findByText('Access lasts 9 minutes')).toBeInTheDocument();
    expect(screen.queryByLabelText('Access duration')).not.toBeInTheDocument();
    const approve = screen.getByRole('button', { name: 'Approve' });
    await waitFor(() => expect(approve).toBeEnabled());
    fireEvent.click(approve);

    await waitFor(() => expect(mocks.approvePopupConnectRequest).toHaveBeenCalledWith(
      'did:dht:alice',
      shortRequest,
      'https://app.example',
      9 * 60,
      mocks.agent,
      [],
      expect.objectContaining({ onProgress: expect.any(Function) }),
    ));
  });

  it.each([
    ['7 days', 7 * 24 * 60 * 60],
    ['30 days', 30 * 24 * 60 * 60],
  ])('passes the wallet-selected %s duration to popup approval', async (label, seconds) => {
    render(<DWebConnectPage />);

    fireEvent.click(within(await screen.findByRole('radiogroup', { name: 'Access duration' }))
      .getByRole('radio', { name: label }));
    expect(screen.getByText(`Access lasts ${label}`)).toBeInTheDocument();
    const approve = screen.getByRole('button', { name: 'Approve' });
    await waitFor(() => expect(approve).toBeEnabled());
    fireEvent.click(approve);

    await waitFor(() => expect(mocks.approvePopupConnectRequest).toHaveBeenCalledWith(
      'did:dht:alice',
      expect.objectContaining({ clientDid: 'did:jwk:dapp-client', state: 'state-1' }),
      'https://app.example',
      seconds,
      mocks.agent,
      [],
      expect.objectContaining({ onProgress: expect.any(Function) }),
    ));
  });

  it('replaces an overridable module only after opt-in and confirmation', async () => {
    mocks.queryModuleSetupStatus.mockResolvedValue('override');

    render(<DWebConnectPage />);

    const approve = await screen.findByRole('button', { name: 'Approve' });
    // The override opt-in appears and approval stays blocked until it is ticked.
    const checkbox = await screen.findByRole('checkbox');
    expect(approve).toBeDisabled();

    fireEvent.click(checkbox);
    await waitFor(() => expect(approve).toBeEnabled());

    // Approving opens the confirmation dialog rather than connecting immediately.
    fireEvent.click(approve);
    const confirm = await screen.findByRole('button', { name: /replace & connect/i });
    fireEvent.click(confirm);

    // Confirmation hands only the approved module URI to the agent ceremony.
    await waitFor(() => expect(mocks.approvePopupConnectRequest).toHaveBeenCalledWith(
      'did:dht:alice',
      expect.objectContaining({ permissionRequests: [permissionRequest] }),
      'https://app.example',
      expect.any(Number),
      mocks.agent,
      [permissionRequest.moduleDefinition.module],
      expect.objectContaining({ onProgress: expect.any(Function) }),
    ));

    await waitFor(() => expect(mocks.transport.sendResponseAwaitingAck).toHaveBeenCalledWith('sealed-response-jwe'));
    expect(await screen.findByText('Connected!')).toBeInTheDocument();
  });

  it('keeps a manual close fallback when the app does not acknowledge', async () => {
    mocks.transport.sendResponseAwaitingAck.mockResolvedValue(false);

    render(<DWebConnectPage />);

    const approve = await screen.findByRole('button', { name: 'Approve' });
    await waitFor(() => expect(approve).toBeEnabled());
    fireEvent.click(approve);

    expect(await screen.findByText('Connection response sent')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument();
    expect(screen.queryByText('Connected!')).not.toBeInTheDocument();
    expect(mocks.transport.deny).not.toHaveBeenCalled();
  });

  it('does not report or deny a response when acknowledgement delivery rejects', async () => {
    mocks.transport.sendResponseAwaitingAck.mockRejectedValue(new Error('postMessage failed'));

    render(<DWebConnectPage />);

    const approve = await screen.findByRole('button', { name: 'Approve' });
    await waitFor(() => expect(approve).toBeEnabled());
    fireEvent.click(approve);

    expect(await screen.findByText('postMessage failed')).toBeInTheDocument();
    expect(screen.queryByText('Connection response sent')).not.toBeInTheDocument();
    expect(mocks.transport.deny).not.toHaveBeenCalled();
    expect(mocks.publishWalletEvent).not.toHaveBeenCalled();
  });

  it('claims approval before starting the non-idempotent ceremony', async () => {
    let releaseApproval: (value: string) => void = () => {};
    mocks.approvePopupConnectRequest.mockImplementation(
      () => new Promise<string>((resolve) => { releaseApproval = resolve; }),
    );

    render(<DWebConnectPage />);

    const approve = await screen.findByRole('button', { name: 'Approve' });
    await waitFor(() => expect(approve).toBeEnabled());
    // Re-enter the click handler before React can commit the phase change.
    // A state-only guard would start the ceremony twice in this window.
    let nestedClickSent = false;
    approve.addEventListener('click', () => {
      if (nestedClickSent) return;
      nestedClickSent = true;
      approve.click();
    }, { capture: true });
    fireEvent.click(approve);

    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
    });

    releaseApproval('sealed-response-jwe');

    await waitFor(() => {
      expect(mocks.transport.sendResponseAwaitingAck).toHaveBeenCalledTimes(1);
    });
    expect(mocks.approvePopupConnectRequest).toHaveBeenCalledTimes(1);
  });

  it('denies through the transport and closes the popup', async () => {
    render(<DWebConnectPage />);

    const deny = await screen.findByRole('button', { name: 'Deny' });
    fireEvent.click(deny);

    expect(mocks.transport.deny).toHaveBeenCalledTimes(1);
    expect(mocks.approvePopupConnectRequest).not.toHaveBeenCalled();
    expect(window.close).toHaveBeenCalled();
    expect(mocks.publishWalletEvent).toHaveBeenCalledWith(expect.objectContaining({
      _tag   : 'connect.denied',
      origin : 'https://app.example',
    }));
  });

  it('denies and shows an error when the ceremony fails', async () => {
    mocks.approvePopupConnectRequest.mockRejectedValue(
      new Error('Could not send permission grant to any DWN endpoint.'),
    );

    render(<DWebConnectPage />);

    const approve = await screen.findByRole('button', { name: 'Approve' });
    await waitFor(() => expect(approve).toBeEnabled());
    fireEvent.click(approve);

    expect(await screen.findByText(/Couldn’t save the approval to any of this profile’s sync servers/i)).toBeInTheDocument();
    expect(mocks.transport.deny).toHaveBeenCalledTimes(1);
    expect(mocks.transport.sendResponseAwaitingAck).not.toHaveBeenCalled();
  });

  it('denies and shows an error when the request fails wallet preflight', async () => {
    mocks.transport.awaitRequest.mockResolvedValue({
      ...connectRequest(),
      permissionRequests: [{
        ...permissionRequest,
        permissionScopes: [{
          interface : 'Modules',
          method    : 'Configure',
          module  : 'https://example.com/modules/tasks',
        }],
      }],
    });

    render(<DWebConnectPage />);

    expect(await screen.findByText(/Modules\.Configure cannot be delegated/i)).toBeInTheDocument();
    expect(mocks.transport.deny).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
  });

  it('shows when the app already has an active connect session', async () => {
    mocks.permissions = [{
      id          : 'grant-existing',
      grantee     : 'did:jwk:existing',
      dateGranted : '2026-06-23T00:00:00.000Z',
      dateExpires : '2999-06-24T00:00:00.000Z',
      scope       : {
        interface : 'Records',
        method    : 'Read',
        module  : 'https://example.com/modules/tasks',
      },
      connectSession: {
        id        : 'session-existing',
        createdAt : '2026-06-23T00:00:00.000Z',
        expiresAt : '2999-06-24T00:00:00.000Z',
        appName   : 'Example App',
        origin    : 'https://app.example',
        transport : 'postMessage',
      },
      revoke: vi.fn(),
    }];

    render(<DWebConnectPage />);

    expect(await screen.findByText(/already has 1 active session/i)).toBeInTheDocument();
  });

  it('renews a fully revoked popup session with the exact delegate owner', async () => {
    const delegateDid = 'did:jwk:existing-delegate';
    const refreshRequest = {
      ...connectRequest(),
      requestType: 'refresh',
      delegateDid,
      permissionRequests: [{
        ...permissionRequest,
        moduleDefinition: {
          ...permissionRequest.moduleDefinition,
          types: { task: { schema: 'https://example.com/modules/tasks/schema/task' } },
        },
      }],
    };
    mocks.identities = [
      { did: { uri: 'did:dht:alice' }, metadata: { name: 'Alice' } },
      { did: { uri: 'did:dht:bob' }, metadata: { name: 'Bob' } },
    ];
    mocks.allPermissions = [
      { ownerDid: 'did:dht:alice', permissions: [], revokedGrantIds: [] },
      {
        ownerDid        : 'did:dht:bob',
        permissions     : [existingSessionGrant('did:dht:bob', delegateDid)],
        revokedGrantIds : ['grant-did:dht:bob'],
      },
    ];
    mocks.transport.awaitRequest.mockResolvedValue(refreshRequest);

    render(<DWebConnectPage />);

    const renew = await screen.findByRole('button', { name: 'Renew access' });
    expect(within(screen.getByRole('region', { name: 'Renewing as' })).getByText('Bob')).toBeInTheDocument();
    expect(screen.getByText('Revoked')).toBeVisible();
    expect(screen.getByText('Previous access was revoked.')).toBeVisible();
    expect(screen.queryByLabelText('Approve as profile')).not.toBeInTheDocument();
    expect(screen.getByRole('listitem', { name: 'Tasks' })).toBeVisible();
    await waitFor(() => expect(renew).toBeEnabled());
    fireEvent.click(renew);

    await waitFor(() => {
      expect(mocks.approvePopupConnectRequest).toHaveBeenCalledWith(
        'did:dht:bob',
        refreshRequest,
        'https://app.example',
        DEFAULT_APPROVAL_SECONDS,
        mocks.agent,
        [],
        expect.objectContaining({ onProgress: expect.any(Function) }),
      );
    });
  });

  it('treats a "refresh" that asks for a module the delegate never had as new access', async () => {
    const delegateDid = 'did:jwk:existing-delegate';
    const bills = 'https://example.com/modules/bills';
    const refreshRequest = {
      ...connectRequest(),
      requestType: 'refresh',
      delegateDid,
      permissionRequests: [
        permissionRequest,
        {
          moduleDefinition: { module: bills, published: false, types: { bill: {} }, structure: { bill: {} } },
          permissionScopes: [
            { interface: 'Records', method: 'Read', module: bills },
            { interface: 'Records', method: 'Write', module: bills },
          ],
        },
      ],
    };
    mocks.identities = [{ did: { uri: 'did:dht:bob' }, metadata: { name: 'Bob' } }];
    mocks.allPermissions = [{
      ownerDid        : 'did:dht:bob',
      permissions     : [existingSessionGrant('did:dht:bob', delegateDid)],
      revokedGrantIds : [],
    }];
    mocks.transport.awaitRequest.mockResolvedValue(refreshRequest);

    render(<DWebConnectPage />);

    // The wallet compares against the delegate's real grants, not the request's claim.
    const allow = await screen.findByRole('button', { name: 'Allow access' });
    expect(screen.queryByRole('button', { name: 'Renew access' })).not.toBeInTheDocument();
    expect(screen.getByText(/wants to add Bills and renew its existing access/)).toBeInTheDocument();
    expect(within(screen.getByRole('region', { name: 'Approving as' })).getByText('Bob')).toBeInTheDocument();

    // New access is listed first, then what is being renewed.
    const headings = screen.getAllByRole('heading', { level: 2 }).map((heading) => heading.textContent);
    expect(headings.indexOf('New access')).toBeGreaterThanOrEqual(0);
    expect(headings.indexOf('New access')).toBeLessThan(headings.indexOf('Renewing existing access'));
    const newAccess = screen.getByRole('region', { name: 'New access' });
    expect(within(newAccess).getByRole('listitem', { name: 'Bills' })).toBeInTheDocument();
    expect(within(newAccess).queryByRole('listitem', { name: 'Tasks' })).not.toBeInTheDocument();
    const renewed = screen.getByRole('region', { name: 'Renewing existing access' });
    expect(within(renewed).getByRole('listitem', { name: 'Tasks' })).toBeInTheDocument();

    await waitFor(() => expect(allow).toBeEnabled());
  });

  it('calls out a widened scope on a module the delegate already had', async () => {
    const delegateDid = 'did:jwk:existing-delegate';
    const tasks = 'https://example.com/modules/tasks';
    mocks.identities = [{ did: { uri: 'did:dht:bob' }, metadata: { name: 'Bob' } }];
    mocks.allPermissions = [{
      ownerDid        : 'did:dht:bob',
      permissions     : [existingSessionGrant('did:dht:bob', delegateDid)],
      revokedGrantIds : [],
    }];
    mocks.transport.awaitRequest.mockResolvedValue({
      ...connectRequest(),
      requestType: 'refresh',
      delegateDid,
      permissionRequests: [{
        ...permissionRequest,
        permissionScopes: [
          { interface: 'Records', method: 'Read', module: tasks },
          { interface: 'Records', method: 'Delete', module: tasks },
        ],
      }],
    });

    render(<DWebConnectPage />);

    expect(await screen.findByRole('button', { name: 'Allow access' })).toBeInTheDocument();
    expect(screen.getByText(/wants to add Tasks/)).toBeInTheDocument();
    const newAccess = screen.getByRole('region', { name: 'New access' });
    expect(within(within(newAccess).getByRole('listitem', { name: 'Tasks' })).getByText('Delete')).toBeInTheDocument();
    const renewed = screen.getByRole('region', { name: 'Renewing existing access' });
    expect(within(within(renewed).getByRole('listitem', { name: 'Tasks' })).queryByText('Delete')).not.toBeInTheDocument();
  });

  it('blocks popup renewal when the request names a different previous profile', async () => {
    const delegateDid = 'did:jwk:existing-delegate';
    mocks.allPermissions = [{
      ownerDid        : 'did:dht:alice',
      permissions     : [existingSessionGrant('did:dht:alice', delegateDid)],
      revokedGrantIds : [],
    }];
    mocks.transport.awaitRequest.mockResolvedValue({
      ...connectRequest(),
      requestType         : 'refresh',
      delegateDid,
      expectedProviderDid : 'did:dht:bob',
    });

    render(<DWebConnectPage />);

    expect(await screen.findByText('Connection cannot be renewed')).toBeInTheDocument();
    expect(screen.getByText(/names a different profile than the one/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Renew access' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Approve as profile')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(mocks.transport.deny).toHaveBeenCalled();
    expect(mocks.approvePopupConnectRequest).not.toHaveBeenCalled();
  });

  it('blocks popup renewal when the delegate has no local session match', async () => {
    mocks.transport.awaitRequest.mockResolvedValue({
      ...connectRequest(),
      requestType: 'refresh',
      delegateDid: 'did:jwk:missing-delegate',
    });

    render(<DWebConnectPage />);

    expect(await screen.findByText('Connection cannot be renewed')).toBeInTheDocument();
    expect(screen.getByText(/does not exist in this wallet/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Renew access' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Approve as profile')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(mocks.transport.deny).toHaveBeenCalled();
    expect(mocks.approvePopupConnectRequest).not.toHaveBeenCalled();
  });

  it('fails closed instead of waiting forever when a refresh reaches a locked wallet', async () => {
    useAuthStore.setState({
      initialized : true,
      firstTime   : true,
      agent       : null,
    });
    mocks.identities = [];
    mocks.identitiesPending = true;
    mocks.allPermissionsError = true;
    mocks.transport.awaitRequest.mockResolvedValue({
      ...connectRequest(),
      requestType : 'refresh',
      delegateDid : 'did:jwk:existing-delegate',
    });

    render(<DWebConnectPage />);

    expect(await screen.findByText(/could not verify the previous connection/i)).toBeInTheDocument();
    expect(screen.queryByText(/Checking the previous connection/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Renew access' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument();
    expect(screen.queryByText(/we'll make one/i)).not.toBeInTheDocument();
  });

  it('creates the transport once across strict-mode remounts', async () => {
    // StrictMode double-invokes effects — without the ref guard the page
    // would create two transports and emit two `loaded` beacons.
    render(<StrictMode><DWebConnectPage /></StrictMode>);

    await screen.findByRole('button', { name: 'Approve' });
    expect(mocks.createTransport).toHaveBeenCalledTimes(1);
  });

  it('rejects a hostile session lifetime at arrival and denies without crashing', async () => {
    mocks.transport.awaitRequest.mockResolvedValue({
      ...connectRequest(),
      requestedSessionTtlSeconds: 0,
    });

    render(<DWebConnectPage />);

    expect(await screen.findByText(/invalid session lifetime/i)).toBeInTheDocument();
    expect(mocks.transport.deny).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
  });

  it('refuses to converse with an untrusted dapp origin', async () => {
    mocks.transport.dappOrigin = 'http://evil.example';

    render(<DWebConnectPage />);

    expect(await screen.findByText(/untrusted origin/i)).toBeInTheDocument();
    // The wallet never posts anything back to the untrusted origin.
    expect(mocks.transport.close).toHaveBeenCalled();
    expect(mocks.transport.deny).not.toHaveBeenCalled();
    expect(mocks.transport.awaitRequest).not.toHaveBeenCalled();
  });

  it('hides identities the requester does not support', async () => {
    mocks.transport.awaitRequest.mockResolvedValue({
      ...connectRequest(),
      supportedDidMethods: ['did:jwk'],
    });

    render(<DWebConnectPage />);

    // Alice is did:dht — filtered out, so approval is impossible.
    expect(await screen.findByText(/No profiles here yet/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled();
  });

  it('keeps the delivered success when event publication fails', async () => {
    mocks.publishWalletEvent.mockReturnValue(Effect.fail(new Error('analytics down')));

    render(<DWebConnectPage />);

    const approve = await screen.findByRole('button', { name: 'Approve' });
    await waitFor(() => expect(approve).toBeEnabled());
    fireEvent.click(approve);

    await waitFor(() => {
      expect(mocks.transport.sendResponseAwaitingAck).toHaveBeenCalledWith('sealed-response-jwe');
    });
    // The response was delivered; a failed analytics event must not replace
    // the success screen with an error.
    expect(await screen.findByText('Connected!')).toBeInTheDocument();
  });

  it('skips revocation queries for non-refresh popup connects and enables them for refresh', async () => {
    const view = render(<DWebConnectPage />);
    expect(await screen.findByRole('button', { name: 'Approve' })).toBeInTheDocument();

    // First render waits for connectRequest -> disabled.
    expect(mocks.useAllPermissionsSpy).toHaveBeenCalledWith(
      ['did:dht:alice'],
      false,
      { includeRevocations: false },
    );
    // Once a non-refresh request arrives, only grant history is queried.
    expect(mocks.useAllPermissionsSpy).toHaveBeenLastCalledWith(
      ['did:dht:alice'],
      true,
      { includeRevocations: false },
    );

    view.unmount();
    mocks.useAllPermissionsSpy.mockClear();
    mocks.transport.awaitRequest.mockResolvedValue({
      ...connectRequest(),
      requestType : 'refresh',
      delegateDid : 'did:jwk:existing-delegate',
    });
    mocks.allPermissions = [{
      ownerDid        : 'did:dht:alice',
      permissions     : [existingSessionGrant('did:dht:alice', 'did:jwk:existing-delegate')],
      revokedGrantIds : [],
    }];

    render(<DWebConnectPage />);
    expect(await screen.findByRole('button', { name: 'Renew access' })).toBeInTheDocument();
    expect(mocks.useAllPermissionsSpy).toHaveBeenLastCalledWith(
      ['did:dht:alice'],
      true,
      { includeRevocations: true },
    );
  });

  it('updates approval progress copy from onProgress callbacks', async () => {
    let reportProgress: ((progress: { phase: string }) => void) | undefined;
    let releaseApproval: (value: string) => void = () => {};
    mocks.approvePopupConnectRequest.mockImplementation(
      (_did, _req, _origin, _ttl, _agent, _overrides, options) => {
        reportProgress = options?.onProgress;
        return new Promise<string>((resolve) => { releaseApproval = resolve; });
      },
    );

    render(<DWebConnectPage />);
    const approve = await screen.findByRole('button', { name: 'Approve' });
    await waitFor(() => expect(approve).toBeEnabled());
    fireEvent.click(approve);

    await waitFor(() => expect(reportProgress).toBeTypeOf('function'));
    expect(screen.getByText('Authorizing...')).toBeInTheDocument();

    act(() => { reportProgress?.({ phase: 'modules' }); });
    expect(screen.getByText('Setting up app data types...')).toBeInTheDocument();

    act(() => { reportProgress?.({ phase: 'permission-grants' }); });
    expect(screen.getByText('Creating permissions...')).toBeInTheDocument();

    act(() => { reportProgress?.({ phase: 'grant-keys' }); });
    expect(screen.getByText('Securing encrypted access...')).toBeInTheDocument();

    act(() => { reportProgress?.({ phase: 'revocations' }); });
    expect(screen.getByText('Finalizing permissions...')).toBeInTheDocument();

    releaseApproval('sealed-response-jwe');
    expect(await screen.findByText('Connected!')).toBeInTheDocument();
  });

  it('shows a slow-storage hint when popup approval takes longer than 5 seconds', async () => {
    let releaseApproval: (value: string) => void = () => {};
    mocks.approvePopupConnectRequest.mockImplementation(
      () => new Promise<string>((resolve) => { releaseApproval = resolve; }),
    );

    render(<DWebConnectPage />);
    const approve = await screen.findByRole('button', { name: 'Approve' });
    await waitFor(() => expect(approve).toBeEnabled());

    vi.useFakeTimers();
    try {
      fireEvent.click(approve);
      expect(screen.queryByText(SLOW_APPROVAL_HINT)).not.toBeInTheDocument();

      await act(async () => {
        vi.advanceTimersByTime(5_000);
      });
      expect(screen.getByText(SLOW_APPROVAL_HINT)).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }

    releaseApproval('sealed-response-jwe');
    expect(await screen.findByText('Connected!')).toBeInTheDocument();
  });

  it('offers opt-out cross-device inheritance for previously approved collections and passes afterPrimaryApproval when kept checked', async () => {
    const extraGrant = {
      ...existingSessionGrant('did:dht:alice', 'did:jwk:dev-a'),
      id    : 'grant-notes',
      scope : {
        interface : 'Records',
        method    : 'Read',
        module    : 'https://example.com/modules/notes',
      },
    };
    mocks.permissions = [extraGrant];

    render(<DWebConnectPage />);

    const checkbox = await screen.findByRole('checkbox', {
      name: /Also carry over 1 previously approved collection for app\.example/i,
    });
    expect(checkbox).toBeChecked();
    expect(screen.getByText('Notes')).toBeInTheDocument();
    expect(screen.getByText('example.com/modules/notes')).toBeInTheDocument();

    const approve = await screen.findByRole('button', { name: 'Approve' });
    await waitFor(() => expect(approve).toBeEnabled());
    fireEvent.click(approve);

    await waitFor(() => expect(mocks.approvePopupConnectRequest).toHaveBeenCalledOnce());
    const options = mocks.approvePopupConnectRequest.mock.calls[0][6];
    expect(typeof options?.afterPrimaryApproval).toBe('function');

    await options.afterPrimaryApproval({ delegateDid: 'did:jwk:minted' });
    expect(mocks.applyCrossDeviceGrants).toHaveBeenCalledWith(expect.objectContaining({
      ownerDid                : 'did:dht:alice',
      verifiedOrigin          : 'https://app.example',
      primaryDelegateDid      : 'did:jwk:minted',
      approvedModuleOverrides : [],
      inheritance             : expect.objectContaining({
        modules: [expect.objectContaining({ moduleUri: 'https://example.com/modules/notes' })],
      }),
    }));
  });

  it('omits cross-device inheritance when the owner unchecks the option before approving', async () => {
    const baseGrant = existingSessionGrant('did:dht:alice', 'did:jwk:dev-a');
    const extraGrant = {
      ...baseGrant,
      id    : 'grant-notes',
      scope : {
        interface : 'Records',
        method    : 'Read',
        module    : 'https://example.com/modules/notes',
      },
    };
    // dev-a already holds the requested tasks scope, so fan-out does not apply —
    // only the inheritance checkbox controls afterPrimaryApproval.
    mocks.permissions = [baseGrant, extraGrant];

    render(<DWebConnectPage />);

    const checkbox = await screen.findByRole('checkbox', {
      name: /Also carry over 1 previously approved collection for app\.example/i,
    });
    fireEvent.click(checkbox);
    expect(checkbox).not.toBeChecked();

    const approve = await screen.findByRole('button', { name: 'Approve' });
    await waitFor(() => expect(approve).toBeEnabled());
    fireEvent.click(approve);

    await waitFor(() => expect(mocks.approvePopupConnectRequest).toHaveBeenCalledOnce());
    const options = mocks.approvePopupConnectRequest.mock.calls[0][6];
    expect(options?.afterPrimaryApproval).toBeUndefined();
  });

  it('offers opt-out fan-out on refresh when adding a new scope and invokes applyCrossDeviceGrants with targets', async () => {
    mocks.transport.awaitRequest.mockResolvedValue({
      ...connectRequest(),
      requestType : 'refresh',
      delegateDid : 'did:jwk:requesting-device',
    });
    mocks.allPermissions = [{
      ownerDid        : 'did:dht:alice',
      permissions     : [
        // Requesting device does not yet hold Tasks, whereas sibling does not hold Tasks either
        {
          ...existingSessionGrant('did:dht:alice', 'did:jwk:requesting-device'),
          id    : 'grant-base',
          scope : { interface: 'Records', method: 'Read', module: 'https://example.com/modules/profile' },
        },
        {
          ...existingSessionGrant('did:dht:alice', 'did:jwk:sibling-device'),
          id    : 'grant-sibling',
          scope : { interface: 'Records', method: 'Read', module: 'https://example.com/modules/profile' },
        },
      ],
      revokedGrantIds : [],
    }];
    mocks.permissions = mocks.allPermissions[0].permissions;

    render(<DWebConnectPage />);

    const fanOutCheckbox = await screen.findByRole('checkbox', {
      name: /Also approve on your 1 other active app\.example device/i,
    });
    expect(fanOutCheckbox).toBeChecked();

    const allow = await screen.findByRole('button', { name: 'Allow access' });
    await waitFor(() => expect(allow).toBeEnabled());
    fireEvent.click(allow);

    await waitFor(() => expect(mocks.approvePopupConnectRequest).toHaveBeenCalledOnce());
    const options = mocks.approvePopupConnectRequest.mock.calls[0][6];
    expect(typeof options?.afterPrimaryApproval).toBe('function');

    await options.afterPrimaryApproval({ delegateDid: 'did:jwk:requesting-device' });
    expect(mocks.applyCrossDeviceGrants).toHaveBeenCalledWith(expect.objectContaining({
      ownerDid           : 'did:dht:alice',
      verifiedOrigin     : 'https://app.example',
      primaryDelegateDid : 'did:jwk:requesting-device',
      fanOut             : expect.objectContaining({
        targets: [expect.objectContaining({ delegateDid: 'did:jwk:sibling-device' })],
      }),
    }));
  });

  it('does not offer fan-out on a pure renewal refresh without added scopes', async () => {
    mocks.transport.awaitRequest.mockResolvedValue({
      ...connectRequest(),
      requestType : 'refresh',
      delegateDid : 'did:jwk:requesting-device',
    });
    mocks.allPermissions = [{
      ownerDid        : 'did:dht:alice',
      permissions     : [
        // Requesting device already holds Tasks Read (pure renewal); sibling only has Profile
        existingSessionGrant('did:dht:alice', 'did:jwk:requesting-device'),
        {
          ...existingSessionGrant('did:dht:alice', 'did:jwk:sibling-device'),
          id    : 'grant-sibling',
          scope : { interface: 'Records', method: 'Read', module: 'https://example.com/modules/profile' },
        },
      ],
      revokedGrantIds : [],
    }];
    mocks.permissions = mocks.allPermissions[0].permissions;

    render(<DWebConnectPage />);

    const renew = await screen.findByRole('button', { name: 'Renew access' });
    await waitFor(() => expect(renew).toBeEnabled());
    expect(screen.queryByRole('checkbox', { name: /other active/i })).not.toBeInTheDocument();

    fireEvent.click(renew);
    await waitFor(() => expect(mocks.approvePopupConnectRequest).toHaveBeenCalledOnce());
    expect(mocks.approvePopupConnectRequest.mock.calls[0][6]?.afterPrimaryApproval).toBeUndefined();
  });

  it('keeps Approve disabled while active permissions for cross-device sync are loading', async () => {
    mocks.permissionsLoading = true;
    const view = render(<DWebConnectPage />);

    const approve = await screen.findByRole('button', { name: 'Approve' });
    expect(approve).toBeDisabled();

    mocks.permissionsLoading = false;
    view.rerender(<DWebConnectPage />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Approve' })).toBeEnabled());
  });

  it('supports simultaneous inheritance and fan-out while toggling one option independently', async () => {
    mocks.permissions = [
      {
        ...existingSessionGrant('did:dht:alice', 'did:jwk:dev-a'),
        id    : 'grant-notes',
        scope : { interface: 'Records', method: 'Read', module: 'https://example.com/modules/notes' },
      },
    ];

    render(<DWebConnectPage />);

    const inheritBox = await screen.findByRole('checkbox', {
      name: /Also carry over 1 previously approved collection for app\.example/i,
    });
    const fanOutBox = await screen.findByRole('checkbox', {
      name: /Also approve on your 1 other active app\.example device/i,
    });
    expect(inheritBox).toBeChecked();
    expect(fanOutBox).toBeChecked();

    // Uncheck fan-out only — inheritance must remain active on approval.
    fireEvent.click(fanOutBox);
    expect(inheritBox).toBeChecked();
    expect(fanOutBox).not.toBeChecked();

    const approve = await screen.findByRole('button', { name: 'Approve' });
    await waitFor(() => expect(approve).toBeEnabled());
    fireEvent.click(approve);

    await waitFor(() => expect(mocks.approvePopupConnectRequest).toHaveBeenCalledOnce());
    const options = mocks.approvePopupConnectRequest.mock.calls[0][6];
    expect(typeof options?.afterPrimaryApproval).toBe('function');

    await options.afterPrimaryApproval({ delegateDid: 'did:jwk:new-device' });
    expect(mocks.applyCrossDeviceGrants).toHaveBeenCalledWith(expect.objectContaining({
      inheritance : expect.objectContaining({
        modules: [expect.objectContaining({ moduleUri: 'https://example.com/modules/notes' })],
      }),
      fanOut      : undefined,
    }));
  });

  it('resets unchecked cross-device options when switching the selected profile', async () => {
    mocks.identities = [
      { did: { uri: 'did:dht:alice' }, metadata: { name: 'Alice' } },
      { did: { uri: 'did:dht:bob' }, metadata: { name: 'Bob' } },
    ];
    mocks.permissionsByDid = {
      'did:dht:alice': [{
        ...existingSessionGrant('did:dht:alice', 'did:jwk:alice-dev'),
        id    : 'grant-alice-notes',
        scope : { interface: 'Records', method: 'Read', module: 'https://example.com/modules/notes' },
      }],
      'did:dht:bob': [{
        ...existingSessionGrant('did:dht:bob', 'did:jwk:bob-dev'),
        id    : 'grant-bob-places',
        scope : { interface: 'Records', method: 'Read', module: 'https://example.com/modules/places' },
      }],
    };

    render(<DWebConnectPage />);

    const inheritBox = await screen.findByRole('checkbox', {
      name: /Also carry over 1 previously approved collection for app\.example/i,
    });
    const fanOutBox = await screen.findByRole('checkbox', {
      name: /Also approve on your 1 other active app\.example device/i,
    });
    fireEvent.click(inheritBox);
    fireEvent.click(fanOutBox);
    expect(inheritBox).not.toBeChecked();
    expect(fanOutBox).not.toBeChecked();

    fireEvent.change(screen.getByLabelText('Approve as profile'), {
      target: { value: 'did:dht:bob' },
    });

    await waitFor(() => {
      expect(screen.getByText('example.com/modules/places')).toBeInTheDocument();
    });
    expect(screen.getByRole('checkbox', {
      name: /Also carry over 1 previously approved collection for app\.example/i,
    })).toBeChecked();
    expect(screen.getByRole('checkbox', {
      name: /Also approve on your 1 other active app\.example device/i,
    })).toBeChecked();
  });

  it('does not offer fan-out on popup refresh when the matched session used unverified relay transport', async () => {
    mocks.transport.awaitRequest.mockResolvedValue({
      ...connectRequest(),
      requestType : 'refresh',
      delegateDid : 'did:jwk:relay-device',
    });
    const relayGrant = {
      ...existingSessionGrant('did:dht:alice', 'did:jwk:relay-device'),
      id             : 'grant-relay',
      scope          : { interface: 'Records', method: 'Read', module: 'https://example.com/modules/profile' },
      connectSession : {
        ...existingSessionGrant('did:dht:alice', 'did:jwk:relay-device').connectSession,
        transport: 'relay',
      },
    };
    const verifiedSibling = {
      ...existingSessionGrant('did:dht:alice', 'did:jwk:verified-sibling'),
      id    : 'grant-sibling',
      scope : { interface: 'Records', method: 'Read', module: 'https://example.com/modules/profile' },
    };
    mocks.allPermissions = [{
      ownerDid        : 'did:dht:alice',
      permissions     : [relayGrant, verifiedSibling],
      revokedGrantIds : [],
    }];

    render(<DWebConnectPage />);

    const allow = await screen.findByRole('button', { name: 'Allow access' });
    await waitFor(() => expect(allow).toBeEnabled());
    expect(screen.queryByRole('checkbox', { name: /other active/i })).not.toBeInTheDocument();

    fireEvent.click(allow);
    await waitFor(() => expect(mocks.approvePopupConnectRequest).toHaveBeenCalledOnce());
    expect(mocks.approvePopupConnectRequest.mock.calls[0][6]?.afterPrimaryApproval).toBeUndefined();
  });

  it('threads edited popup Network options through vault creation, agent registration, and identity creation', async () => {
    mocks.firstTime = true;
    useAuthStore.setState({ initialized: true, firstTime: true, agent: null });
    mocks.createPasskeyVault.mockImplementation(
      async (activate: (password: string) => Promise<void>) => activate('wrapped-vault-password'),
    );
    mocks.connectVault.mockImplementation(async () => {
      useAuthStore.setState({ agent: mocks.agent as never, firstTime: false });
      return 'recovery phrase words';
    });
    mocks.ensureRegistrationForDids.mockResolvedValue(undefined);
    mocks.autoCreateIdentity.mockResolvedValue({ did: { uri: 'did:dht:fresh' } });

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(JSON.stringify({ registrationRequirements: [] }), { status: 200 }),
    );
    vi.stubEnv('VITE_WALLET_ENV', 'dev');
    try {
      render(<DWebConnectPage />);

      expect(await screen.findByText('DEV')).toBeInTheDocument();
      expect(screen.getByText(/ephemeral and may be wiped/i)).toBeInTheDocument();

      const toggle = screen.getByRole('button', { name: /network options/i });
      expect(toggle).toHaveAttribute('aria-expanded', 'false');
      fireEvent.click(toggle);
      expect(toggle).toHaveAttribute('aria-expanded', 'true');

      const input = screen.getByLabelText('DWN endpoint 1');
      expect(input).toHaveValue('https://dwn.example');

      // Invalid URL disables submission.
      fireEvent.change(input, { target: { value: 'not-a-url' } });
      const createBtn = screen.getByRole('button', { name: /create wallet & connect/i });
      expect(createBtn).toBeDisabled();

      // Edited valid endpoint re-enables and flows end to end.
      fireEvent.change(input, { target: { value: 'https://dev.dwn.enbox.id/' } });
      await waitFor(() => expect(createBtn).toBeEnabled());
      fireEvent.click(createBtn);

      await waitFor(() => {
        expect(mocks.connectVault).toHaveBeenCalledWith(
          'wrapped-vault-password',
          ['https://dev.dwn.enbox.id'],
        );
      });
      await waitFor(() => {
        expect(mocks.ensureRegistrationForDids).toHaveBeenCalledWith(
          mocks.agent,
          ['https://dev.dwn.enbox.id'],
          ['did:dht:agent'],
          expect.objectContaining({
            serverInfoByEndpoint: { 'https://dev.dwn.enbox.id': { registrationRequirements: [] } },
          }),
        );
      });
      await waitFor(() => {
        expect(mocks.autoCreateIdentity).toHaveBeenCalledWith(
          mocks.agent,
          ['https://dev.dwn.enbox.id'],
          expect.objectContaining({
            serverInfoByEndpoint: { 'https://dev.dwn.enbox.id': { registrationRequirements: [] } },
          }),
        );
      });
      await waitFor(() => {
        expect(mocks.approvePopupConnectRequest).toHaveBeenCalledWith(
          'did:dht:fresh',
          expect.anything(),
          'https://app.example',
          DEFAULT_APPROVAL_SECONDS,
          mocks.agent,
          [],
          expect.anything(),
        );
      });
    } finally {
      fetchSpy.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it('hides "Nothing else to fill in." when an invite code or ToS acceptance is required and shows it when neither is needed', async () => {
    mocks.firstTime = true;
    useAuthStore.setState({ initialized: true, firstTime: true, agent: null });

    let mode: 'free' | 'invite' | 'tos' = 'free';
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url === 'https://mint.enbox.id/v1/invites/info') {
        return new Response(JSON.stringify({
          valid: true,
          template: 'dwn-storage-1gb-1yr',
          grants: [{ aud: 'dwn-example', unit: 'storage-1gb-1yr', count: 1 }],
          remainingUses: 1,
          expiresAt: null,
        }), { status: 200 });
      }
      if (url.endsWith('/registration/terms-of-service')) {
        return new Response('Popup node Terms v1', { status: 200 });
      }
      if (mode === 'invite') {
        return new Response(JSON.stringify({
          registrationRequirements: ['blind-token-v1'],
          blindToken: {
            audience: 'dwn-example', issuerUrls: ['https://mint.enbox.id'],
            units: [{ unit: 'storage-1gb-1yr', bytes: 1024 ** 3, durationSeconds: 31_536_000 }],
          },
        }), { status: 200 });
      }
      if (mode === 'tos') {
        return new Response(JSON.stringify({
          registrationRequirements: ['proof-of-work-sha256-v0', 'terms-of-service'],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ registrationRequirements: [] }), { status: 200 });
    });

    try {
      // 1. Free / no requirements -> shows "Nothing else to fill in."
      const view = render(<DWebConnectPage />);
      expect(await screen.findByText(/Nothing else to fill in\./i)).toBeInTheDocument();
      view.unmount();

      // 2. Third-party blind-token node -> generic cloud storage wording (no Enbox Cloud / invite portal / credit copy).
      mode = 'invite';
      const { unmount: unmountThirdParty } = render(<DWebConnectPage />);
      expect(await screen.findByPlaceholderText(/ENBOX-/i)).toBeInTheDocument();
      expect(screen.queryByText(/Nothing else to fill in/i)).not.toBeInTheDocument();
      expect(screen.getByText(/Enter your invite code above to activate cloud storage/i)).toBeInTheDocument();
      expect(screen.getByText(/Cloud storage for these nodes requires an invite code from their operator/i)).toBeInTheDocument();
      expect(screen.queryByText(/Enbox Cloud/i)).not.toBeInTheDocument();
      expect(screen.queryByText(/invite portal/i)).not.toBeInTheDocument();
      expect(screen.queryByRole('link', { name: /dev-wallet/i })).not.toBeInTheDocument();
      unmountThirdParty();

      // 3. Enbox Cloud blind-token node -> Enbox Cloud + invite portal wording, no new-tab link, and updates hint once validated.
      mocks.dwnEndpoints = ['https://cf-east.dwn.enbox.id'];
      const utils = render(<DWebConnectPage />);
      const inviteInput = await screen.findByPlaceholderText(/ENBOX-/i);
      expect(screen.queryByText(/Nothing else to fill in/i)).not.toBeInTheDocument();
      expect(screen.getByText(/Enter your invite code above to activate Enbox Cloud storage/i)).toBeInTheDocument();
      expect(screen.getByText(/invite portal is coming soon/i)).toBeInTheDocument();
      expect(screen.getByText(/switch endpoints in Network options or return to the app and choose Enbox Dev/i)).toBeInTheDocument();
      expect(screen.queryByRole('link', { name: /dev-wallet/i })).not.toBeInTheDocument();

      fireEvent.change(inviteInput, { target: { value: 'ENBOX-GOOD-CODE' } });
      fireEvent.click(screen.getByRole('button', { name: 'Check' }));
      expect(await screen.findByText(/Everything above is ready — create your wallet to continue\./i)).toBeInTheDocument();
      expect(screen.queryByText(/Enter your invite code above/i)).not.toBeInTheDocument();
      utils.unmount();
      mocks.dwnEndpoints = ['https://dwn.example'];

      // 4. ToS required -> hides "Nothing else to fill in.", and updates hint once accepted.
      mode = 'tos';
      render(<DWebConnectPage />);
      expect(await screen.findByText('Popup node Terms v1')).toBeInTheDocument();
      expect(screen.queryByText(/Nothing else to fill in/i)).not.toBeInTheDocument();
      expect(screen.getByText(/Review and accept the node terms above, then create your wallet\./i)).toBeInTheDocument();

      for (const box of screen.getAllByRole('checkbox')) {
        fireEvent.click(box);
      }
      expect(await screen.findByText(/Everything above is ready — create your wallet to continue\./i)).toBeInTheDocument();
      expect(screen.queryByText(/Review and accept the node terms above/i)).not.toBeInTheDocument();
    } finally {
      mocks.dwnEndpoints = ['https://dwn.example'];
      fetchSpy.mockRestore();
    }
  });

  it('ignores stale Check responses when invite code is cleared or changed mid-flight and omits credit copy on third-party nodes', async () => {
    mocks.firstTime = true;
    useAuthStore.setState({ initialized: true, firstTime: true, agent: null });

    const pendingReleases: Array<() => void> = [];
    let thirdPartyUnit = false;

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      const unit = thirdPartyUnit ? 'storage-120mb-1yr' : 'storage-1gb-1yr';
      const bytes = thirdPartyUnit ? 120 * 1024 * 1024 : 1024 ** 3;
      if (url === 'https://mint.enbox.id/v1/invites/info') {
        if (!thirdPartyUnit) {
          await new Promise<void>((resolve) => { pendingReleases.push(resolve); });
        }
        return new Response(JSON.stringify({
          valid: true,
          template: 'custom',
          grants: [{ aud: 'dwn-example', unit, count: 1 }],
          remainingUses: 1,
          expiresAt: null,
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        registrationRequirements: ['blind-token-v1'],
        blindToken: {
          audience: 'dwn-example', issuerUrls: ['https://mint.enbox.id'],
          units: [{ unit, bytes, durationSeconds: 31_536_000 }],
        },
      }), { status: 200 });
    });

    try {
      mocks.dwnEndpoints = ['https://cf-east.dwn.enbox.id'];
      const view = render(<DWebConnectPage />);
      const input = await screen.findByPlaceholderText(/ENBOX-/i);

      fireEvent.change(input, { target: { value: 'ENBOX-OLD' } });
      fireEvent.click(screen.getByRole('button', { name: 'Check' }));
      fireEvent.change(input, { target: { value: '' } });
      await waitFor(() => expect(pendingReleases).toHaveLength(1));
      pendingReleases[0]!();
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(screen.queryByText(/Everything above is ready/i)).not.toBeInTheDocument();
      expect(screen.getByText(/Enter your invite code above to activate Enbox Cloud storage/i)).toBeInTheDocument();

      fireEvent.change(input, { target: { value: 'ENBOX-FIRST' } });
      fireEvent.click(screen.getByRole('button', { name: 'Check' }));
      fireEvent.change(input, { target: { value: 'ENBOX-DIFFERENT' } });
      await waitFor(() => expect(pendingReleases).toHaveLength(2));
      pendingReleases[1]!();
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(screen.queryByText(/Everything above is ready/i)).not.toBeInTheDocument();
      expect(screen.getByText(/Enter your invite code above to activate Enbox Cloud storage/i)).toBeInTheDocument();
      view.unmount();

      // Third-party DWN derives capacity directly from token unit with zero credit copy.
      thirdPartyUnit = true;
      mocks.dwnEndpoints = ['https://paid.example.com'];
      render(<DWebConnectPage />);
      const thirdPartyInput = await screen.findByPlaceholderText(/ENBOX-/i);
      fireEvent.change(thirdPartyInput, { target: { value: 'TEST-CUSTOM-CODE' } });
      fireEvent.click(screen.getByRole('button', { name: 'Check' }));
      expect(await screen.findByText('120 MiB/yr')).toBeInTheDocument();
      expect(screen.getByText('These DWN endpoints require a storage invite across 1 node.')).toBeInTheDocument();
      expect(screen.queryByText(/credit/i)).not.toBeInTheDocument();
    } finally {
      mocks.dwnEndpoints = ['https://dwn.example'];
      fetchSpy.mockRestore();
    }
  });

  it('shows proof-of-work progress copy instead of the slow-storage hint and lets the user cancel', async () => {
    mocks.firstTime = true;
    useAuthStore.setState({ initialized: true, firstTime: true, agent: null });
    mocks.createPasskeyVault.mockImplementation(
      async (activate: (password: string) => Promise<void>) => activate('wrapped-vault-password'),
    );
    mocks.connectVault.mockImplementation(async () => {
      useAuthStore.setState({ agent: mocks.agent as never, firstTime: false });
      return 'recovery phrase words';
    });

    let observedSignal: AbortSignal | undefined;
    mocks.ensureRegistrationForDids.mockImplementation((_agent, _eps, _dids, options) => {
      observedSignal = options?.signal;
      options?.onStatus?.(POW_REGISTRATION_STATUS);
      return new Promise<void>((_resolve, reject) => {
        options?.signal?.addEventListener('abort', () => {
          reject(new DOMException('Registration cancelled.', 'AbortError'));
        }, { once: true });
      });
    });

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(JSON.stringify({ registrationRequirements: ['proof-of-work-sha256-v0'] }), { status: 200 }),
    );
    try {
      render(<DWebConnectPage />);
      const createBtn = await screen.findByRole('button', { name: /create wallet & connect/i });
      await waitFor(() => expect(fetchSpy).toHaveBeenCalled());
      await waitFor(() => expect(createBtn).toBeEnabled());

      vi.useFakeTimers();
      try {
        fireEvent.click(createBtn);
        await act(async () => {
          await vi.advanceTimersByTimeAsync(0);
        });

        expect(screen.getByText(POW_REGISTRATION_STATUS)).toBeInTheDocument();
        expect(screen.getByText(POW_PROGRESS_DETAIL)).toBeInTheDocument();

        // Even past the 5s slow-storage threshold, PoW shows active PoW copy rather than "waiting on your storage server".
        await act(async () => {
          await vi.advanceTimersByTimeAsync(6_000);
        });
        expect(screen.queryByText(SLOW_APPROVAL_HINT)).not.toBeInTheDocument();
        expect(screen.getByText(POW_PROGRESS_DETAIL)).toBeInTheDocument();

        fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
        await act(async () => {
          await vi.advanceTimersByTimeAsync(0);
        });

        expect(observedSignal?.aborted).toBe(true);
        expect(screen.getByText('Server verification cancelled.')).toBeInTheDocument();
        expect(mocks.autoCreateIdentity).not.toHaveBeenCalled();
        expect(mocks.approvePopupConnectRequest).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('hides Cancel during popup vault creation and opener storage claim, and still imports claimed tokens if aborted mid-claim', async () => {
    mocks.firstTime = true;
    useAuthStore.setState({ initialized: true, firstTime: true, agent: null });
    mocks.createPasskeyVault.mockReset();
    mocks.createPasskeyVault.mockImplementation(
      async (activate: (password: string) => Promise<void>) => activate('wrapped-vault-password'),
    );
    let releaseVault!: () => void;
    mocks.connectVault.mockImplementation(async () => {
      await new Promise<void>((resolve) => { releaseVault = resolve; });
      useAuthStore.setState({ agent: mocks.agent as never, firstTime: false });
      return 'recovery phrase words';
    });
    mocks.importDwnStorageTokens.mockResolvedValue({ addedCount: 2, addedByAudience: {}, summary: {} });

    let claimRequestId: string | undefined;
    const openerMock = {
      postMessage: vi.fn((data: Record<string, unknown>) => {
        if (data.type === 'enbox:check-starter-storage') {
          queueMicrotask(() => {
            window.dispatchEvent(new MessageEvent('message', {
              source: openerMock as unknown as MessageEventSource,
              origin: 'https://app.example',
              data: {
                type: 'enbox:starter-storage-available',
                requestId: data.requestId,
                mintUrl: 'https://mint.enbox.id',
                grants: [
                  { aud: 'dwn-example', unit: 'storage-1gb-1yr', count: 1 },
                  { aud: 'dwn-example', unit: 'storage-50mb-1yr', count: 1 },
                ],
              },
            }));
          });
        } else if (data.type === 'enbox:claim-starter-storage') {
          claimRequestId = String(data.requestId);
        }
      }),
    };
    Object.defineProperty(window, 'opener', {
      configurable: true,
      value: openerMock,
    });

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url === 'https://dwn.example/info') {
        return new Response(
          JSON.stringify({
            registrationRequirements: ['blind-token-v1'],
            blindToken: {
              audience: 'dwn-example',
              issuerUrls: ['https://mint.enbox.id'],
              units: [{ unit: 'storage-1gb-1yr', bytes: 1024 ** 3, durationSeconds: 31_536_000 }],
            },
          }),
          { status: 200 },
        );
      }
      return new Response('Not found', { status: 404 });
    });

    try {
      const view = render(<DWebConnectPage />);
      expect(await screen.findByText('Starter cloud storage ready')).toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: /create wallet & connect/i }));

      // During vault creation, Cancel must NOT be offered.
      expect(await screen.findByText('Creating your wallet...')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument();

      releaseVault();

      // During opener storage claim, Cancel must NOT be offered.
      expect(await screen.findByText('Importing cloud storage tokens...')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument();
      await waitFor(() => expect(claimRequestId).toBeDefined());

      // Even if unmount aborts onboarding while the opener claim is in flight,
      // once the opener delivers starter tokens they MUST still be imported into the vault.
      view.unmount();
      window.dispatchEvent(new MessageEvent('message', {
        source: openerMock as unknown as MessageEventSource,
        origin: 'https://app.example',
        data: {
          type: 'enbox:starter-storage-tokens',
          requestId: claimRequestId,
          mintUrl: 'https://mint.enbox.id',
          tokens: [{ kid: 'dwn-example:storage-1gb-1yr:2026-Q4', msg: 'm1', sig: 's1' }],
        },
      }));

      await waitFor(() => {
        expect(mocks.importDwnStorageTokens).toHaveBeenCalledWith(mocks.agent, expect.objectContaining({
          tokens: [{ kid: 'dwn-example:storage-1gb-1yr:2026-Q4', msg: 'm1', sig: 's1' }],
          mintUrl: 'https://mint.enbox.id',
        }));
      });
      await waitFor(() => {
        expect(openerMock.postMessage).toHaveBeenCalledWith(
          { type: 'enbox:starter-storage-confirmed', requestId: claimRequestId },
          'https://app.example',
        );
      });
      expect(mocks.ensureRegistrationForDids).not.toHaveBeenCalled();
      expect(mocks.autoCreateIdentity).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('on existing-wallet popup connect, failed vault save does NOT post enbox:starter-storage-confirmed, blocks approval, keeps handoff retryable, and retry succeeds', async () => {
    const sample4Grants = [
      { aud: 'dwn-cf-east', unit: 'storage-1gb-1yr', count: 1 },
      { aud: 'dwn-cf-east', unit: 'storage-50mb-1yr', count: 1 },
      { aud: 'dwn-cf-west', unit: 'storage-1gb-1yr', count: 1 },
      { aud: 'dwn-cf-west', unit: 'storage-50mb-1yr', count: 1 },
    ];
    const sample4Tokens = [
      { kid: 'dwn-cf-east:storage-1gb-1yr:2026-Q4', msg: 'm-e1', sig: 's-e1' },
      { kid: 'dwn-cf-east:storage-50mb-1yr:2026-Q4', msg: 'm-e50', sig: 's-e50' },
      { kid: 'dwn-cf-west:storage-1gb-1yr:2026-Q4', msg: 'm-w1', sig: 's-w1' },
      { kid: 'dwn-cf-west:storage-50mb-1yr:2026-Q4', msg: 'm-w50', sig: 's-w50' },
    ];
    mocks.agent.identity.getDwnEndpoints.mockResolvedValue([
      'https://cf-east.dwn.enbox.id',
      'https://cf-west.dwn.enbox.id',
    ]);
    mocks.getVaultSummary.mockResolvedValue({
      mintUrl: 'https://mint.enbox.id',
      serviceTokensByAudience: {
        'dwn-cf-east': { audience: 'dwn-cf-east', count: 2, byUnit: { 'storage-1gb-1yr': 1, 'storage-50mb-1yr': 1 }, totalBytes: 1024 ** 3 + 50 * 1024 * 1024 },
        'dwn-cf-west': { audience: 'dwn-cf-west', count: 2, byUnit: { 'storage-1gb-1yr': 1, 'storage-50mb-1yr': 1 }, totalBytes: 1024 ** 3 + 50 * 1024 * 1024 },
      },
      serviceTokensByUnit: {
        'dwn-cf-east': { 'storage-1gb-1yr': 1, 'storage-50mb-1yr': 1 },
        'dwn-cf-west': { 'storage-1gb-1yr': 1, 'storage-50mb-1yr': 1 },
      },
      totalServiceTokenCount: 4,
      expiredServiceTokenCount: 0,
    });
    mocks.redeemStorageTokenForDid.mockImplementation(async (_agent, params) => ({
      registration: { success: true },
      unit: params.preferredUnit ?? 'storage-1gb-1yr',
      grantedBytes: params.preferredUnit === 'storage-50mb-1yr' ? 50 * 1024 * 1024 : 1024 ** 3,
      durationSeconds: 31_536_000,
    }));

    const events: string[] = [];
    const confirmedRequestIds: string[] = [];
    let latestClaimRequestId = '';
    const openerMock = {
      postMessage: vi.fn((data: Record<string, unknown>) => {
        if (data.type === 'enbox:check-starter-storage') {
          queueMicrotask(() => {
            window.dispatchEvent(new MessageEvent('message', {
              source: openerMock as unknown as MessageEventSource,
              origin: 'https://app.example',
              data: {
                type: 'enbox:starter-storage-available',
                requestId: data.requestId,
                mintUrl: 'https://mint.enbox.id',
                grants: sample4Grants,
              },
            }));
          });
        } else if (data.type === 'enbox:claim-starter-storage') {
          latestClaimRequestId = String(data.requestId);
          events.push('claim');
          queueMicrotask(() => {
            window.dispatchEvent(new MessageEvent('message', {
              source: openerMock as unknown as MessageEventSource,
              origin: 'https://app.example',
              data: {
                type: 'enbox:starter-storage-tokens',
                requestId: data.requestId,
                mintUrl: 'https://mint.enbox.id',
                tokens: sample4Tokens,
              },
            }));
          });
        } else if (data.type === 'enbox:starter-storage-confirmed') {
          events.push('confirmed');
          confirmedRequestIds.push(String(data.requestId));
        }
      }),
    };
    Object.defineProperty(window, 'opener', { configurable: true, value: openerMock });

    mocks.importDwnStorageTokens
      .mockImplementationOnce(async () => {
        events.push('import:fail');
        throw new Error('Vault storage quota exceeded');
      })
      .mockImplementationOnce(async () => {
        events.push('import:ok');
        return { addedCount: 4, addedByAudience: {}, summary: {} };
      });

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url === 'https://cf-east.dwn.enbox.id/info' || url === 'https://cf-west.dwn.enbox.id/info') {
        const aud = url.includes('west') ? 'dwn-cf-west' : 'dwn-cf-east';
        return new Response(JSON.stringify({
          registrationRequirements: ['blind-token-v1'],
          blindToken: {
            audience: aud,
            issuerUrls: ['https://mint.enbox.id'],
            units: [
              { unit: 'storage-1gb-1yr', bytes: 1024 ** 3, durationSeconds: 31_536_000 },
              { unit: 'storage-50mb-1yr', bytes: 50 * 1024 * 1024, durationSeconds: 31_536_000 },
            ],
          },
        }), { status: 200 });
      }
      return new Response('Not found', { status: 404 });
    });

    try {
      render(<DWebConnectPage />);
      expect(await screen.findByText('Cloud storage ready to add')).toBeInTheDocument();

      // Attempt 1: vault save fails -> no confirm posted, approval NOT sent, error shown, handoff stays retryable.
      fireEvent.click(screen.getByRole('button', { name: /approve/i }));
      expect(await screen.findByRole('alert')).toHaveTextContent(/Vault storage quota exceeded/i);
      expect(confirmedRequestIds).toEqual([]);
      expect(mocks.approvePopupConnectRequest).not.toHaveBeenCalled();
      expect(screen.getByText('Cloud storage ready to add')).toBeInTheDocument();

      // Attempt 2: retry Approve -> vault save succeeds -> enbox:starter-storage-confirmed posted strictly AFTER import -> connects!
      fireEvent.click(screen.getByRole('button', { name: /approve/i }));
      expect(await screen.findByText('Connected!')).toBeInTheDocument();
      expect(confirmedRequestIds).toEqual([latestClaimRequestId]);
      expect(events).toEqual(['claim', 'import:fail', 'claim', 'import:ok', 'confirmed']);
      expect(mocks.approvePopupConnectRequest).toHaveBeenCalledTimes(1);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('on existing-wallet popup connect when West DWN fails after East succeeds, posts enbox:starter-storage-confirmed and surfaces incomplete registration warning', async () => {
    const sample4Grants = [
      { aud: 'dwn-cf-east', unit: 'storage-1gb-1yr', count: 1 },
      { aud: 'dwn-cf-east', unit: 'storage-50mb-1yr', count: 1 },
      { aud: 'dwn-cf-west', unit: 'storage-1gb-1yr', count: 1 },
      { aud: 'dwn-cf-west', unit: 'storage-50mb-1yr', count: 1 },
    ];
    const sample4Tokens = [
      { kid: 'dwn-cf-east:storage-1gb-1yr:2026-Q4', msg: 'm-e1', sig: 's-e1' },
      { kid: 'dwn-cf-east:storage-50mb-1yr:2026-Q4', msg: 'm-e50', sig: 's-e50' },
      { kid: 'dwn-cf-west:storage-1gb-1yr:2026-Q4', msg: 'm-w1', sig: 's-w1' },
      { kid: 'dwn-cf-west:storage-50mb-1yr:2026-Q4', msg: 'm-w50', sig: 's-w50' },
    ];
    mocks.agent.identity.getDwnEndpoints.mockResolvedValue([
      'https://cf-east.dwn.enbox.id',
      'https://cf-west.dwn.enbox.id',
    ]);
    mocks.importDwnStorageTokens.mockResolvedValue({ addedCount: 4, addedByAudience: {}, summary: {} });
    mocks.getVaultSummary.mockResolvedValue({
      mintUrl: 'https://mint.enbox.id',
      serviceTokensByAudience: {
        'dwn-cf-east': { audience: 'dwn-cf-east', count: 2, byUnit: { 'storage-1gb-1yr': 1, 'storage-50mb-1yr': 1 }, totalBytes: 1024 ** 3 + 50 * 1024 * 1024 },
        'dwn-cf-west': { audience: 'dwn-cf-west', count: 2, byUnit: { 'storage-1gb-1yr': 1, 'storage-50mb-1yr': 1 }, totalBytes: 1024 ** 3 + 50 * 1024 * 1024 },
      },
      serviceTokensByUnit: {
        'dwn-cf-east': { 'storage-1gb-1yr': 1, 'storage-50mb-1yr': 1 },
        'dwn-cf-west': { 'storage-1gb-1yr': 1, 'storage-50mb-1yr': 1 },
      },
      totalServiceTokenCount: 4,
      expiredServiceTokenCount: 0,
    });
    mocks.redeemStorageTokenForDid.mockImplementation(async (_agent, params) => {
      if (params.endpoint === 'https://cf-west.dwn.enbox.id') {
        throw new Error('West DWN 503');
      }
      return {
        registration: { success: true },
        unit: params.preferredUnit ?? 'storage-1gb-1yr',
        grantedBytes: params.preferredUnit === 'storage-50mb-1yr' ? 50 * 1024 * 1024 : 1024 ** 3,
        durationSeconds: 31_536_000,
      };
    });

    const confirmedRequestIds: string[] = [];
    const openerMock = {
      postMessage: vi.fn((data: Record<string, unknown>) => {
        if (data.type === 'enbox:check-starter-storage') {
          queueMicrotask(() => {
            window.dispatchEvent(new MessageEvent('message', {
              source: openerMock as unknown as MessageEventSource,
              origin: 'https://app.example',
              data: {
                type: 'enbox:starter-storage-available',
                requestId: data.requestId,
                mintUrl: 'https://mint.enbox.id',
                grants: sample4Grants,
              },
            }));
          });
        } else if (data.type === 'enbox:claim-starter-storage') {
          queueMicrotask(() => {
            window.dispatchEvent(new MessageEvent('message', {
              source: openerMock as unknown as MessageEventSource,
              origin: 'https://app.example',
              data: {
                type: 'enbox:starter-storage-tokens',
                requestId: data.requestId,
                mintUrl: 'https://mint.enbox.id',
                tokens: sample4Tokens,
              },
            }));
          });
        } else if (data.type === 'enbox:starter-storage-confirmed') {
          confirmedRequestIds.push(String(data.requestId));
        }
      }),
    };
    Object.defineProperty(window, 'opener', { configurable: true, value: openerMock });

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url === 'https://cf-east.dwn.enbox.id/info' || url === 'https://cf-west.dwn.enbox.id/info') {
        const aud = url.includes('west') ? 'dwn-cf-west' : 'dwn-cf-east';
        return new Response(JSON.stringify({
          registrationRequirements: ['blind-token-v1'],
          blindToken: {
            audience: aud,
            issuerUrls: ['https://mint.enbox.id'],
            units: [
              { unit: 'storage-1gb-1yr', bytes: 1024 ** 3, durationSeconds: 31_536_000 },
              { unit: 'storage-50mb-1yr', bytes: 50 * 1024 * 1024, durationSeconds: 31_536_000 },
            ],
          },
        }), { status: 200 });
      }
      return new Response('Not found', { status: 404 });
    });

    try {
      render(<DWebConnectPage />);
      expect(await screen.findByText('Cloud storage ready to add')).toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: /approve/i }));
      expect(await screen.findByText('Connected!')).toBeInTheDocument();
      expect(confirmedRequestIds).toHaveLength(1);
      expect(screen.getByRole('status')).toHaveTextContent(/cf-west\.dwn\.enbox\.id/);
      expect(screen.getByRole('status')).toHaveTextContent(/Settings → Storage/i);
      // Manual Close button stays visible when a storage warning is present (no silent auto-close).
      expect(screen.getByRole('button', { name: /^close$/i })).toBeInTheDocument();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('upserts a published identity into the identities cache when PoW is cancelled during popup autoCreateIdentity', async () => {
    const publishedIdentity = { did: { uri: 'did:dht:published-popup' }, metadata: { name: 'Cedar Wren' } };
    mocks.firstTime = true;
    useAuthStore.setState({ initialized: true, firstTime: true, agent: null });
    mocks.createPasskeyVault.mockReset();
    mocks.createPasskeyVault.mockImplementation(
      async (activate: (password: string) => Promise<void>) => activate('wrapped-vault-password'),
    );
    mocks.connectVault.mockImplementation(async () => {
      useAuthStore.setState({ agent: mocks.agent as never, firstTime: false });
      return 'recovery phrase words';
    });
    mocks.ensureRegistrationForDids.mockResolvedValue(undefined);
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

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(JSON.stringify({ registrationRequirements: ['proof-of-work-sha256-v0'] }), { status: 200 }),
    );
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(queryKeys.identities.all, []);
    try {
      render(
        <QueryClientProvider client={queryClient}>
          <DWebConnectPage />
        </QueryClientProvider>,
      );
      const createBtn = await screen.findByRole('button', { name: /create wallet & connect/i });
      await waitFor(() => expect(fetchSpy).toHaveBeenCalled());
      await waitFor(() => expect(createBtn).toBeEnabled());

      fireEvent.click(createBtn);
      expect(await screen.findByText(POW_REGISTRATION_STATUS)).toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(await screen.findByText(/Your profile was saved locally/i)).toBeInTheDocument();
      expect(queryClient.getQueryData(queryKeys.identities.all)).toEqual([publishedIdentity]);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('recovers cleanly in popup onboarding on Case A (partial agentDid failure), Case A2 (post-connectVault import failure with 0 profiles), and Case B (non-cancel PublishedIdentitySetupError)', async () => {
    const sample4Grants = [
      { aud: 'dwn-cf-east', unit: 'storage-1gb-1yr', count: 1 },
      { aud: 'dwn-cf-east', unit: 'storage-50mb-1yr', count: 1 },
      { aud: 'dwn-cf-west', unit: 'storage-1gb-1yr', count: 1 },
      { aud: 'dwn-cf-west', unit: 'storage-50mb-1yr', count: 1 },
    ];
    const sample4Tokens = [
      { kid: 'dwn-cf-east:storage-1gb-1yr:2026-Q4', msg: 'm-e1', sig: 's-e1' },
      { kid: 'dwn-cf-east:storage-50mb-1yr:2026-Q4', msg: 'm-e50', sig: 's-e50' },
      { kid: 'dwn-cf-west:storage-1gb-1yr:2026-Q4', msg: 'm-w1', sig: 's-w1' },
      { kid: 'dwn-cf-west:storage-50mb-1yr:2026-Q4', msg: 'm-w50', sig: 's-w50' },
    ];
    mocks.dwnEndpoints = ['https://cf-east.dwn.enbox.id', 'https://cf-west.dwn.enbox.id'];
    mocks.createPasskeyVault.mockReset();
    mocks.createPasskeyVault.mockImplementation(
      async (activate: (password: string) => Promise<void>) => activate('wrapped-vault-password'),
    );
    const onboardingAgent = {
      ...mocks.agent,
      agentDid: { uri: 'did:dht:agent-popup-new' },
      rpc: { getServerInfo: vi.fn() },
      sync: { refreshIdentityRouting: vi.fn(async () => {}) },
    };
    mocks.connectVault.mockImplementation(async () => {
      useAuthStore.setState({ agent: onboardingAgent as never, firstTime: false });
      return 'recovery phrase words';
    });

    const confirmedIds: string[] = [];
    const openerMock = {
      postMessage: vi.fn((data: Record<string, unknown>) => {
        if (data.type === 'enbox:check-starter-storage') {
          queueMicrotask(() => {
            window.dispatchEvent(new MessageEvent('message', {
              source: openerMock as unknown as MessageEventSource,
              origin: 'https://app.example',
              data: {
                type: 'enbox:starter-storage-available',
                requestId: data.requestId,
                mintUrl: 'https://mint.enbox.id',
                grants: sample4Grants,
              },
            }));
          });
        } else if (data.type === 'enbox:claim-starter-storage') {
          queueMicrotask(() => {
            window.dispatchEvent(new MessageEvent('message', {
              source: openerMock as unknown as MessageEventSource,
              origin: 'https://app.example',
              data: {
                type: 'enbox:starter-storage-tokens',
                requestId: data.requestId,
                mintUrl: 'https://mint.enbox.id',
                tokens: sample4Tokens,
              },
            }));
          });
        } else if (data.type === 'enbox:starter-storage-confirmed') {
          confirmedIds.push(String(data.requestId));
        }
      }),
    };
    Object.defineProperty(window, 'opener', { configurable: true, value: openerMock });

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url === 'https://cf-east.dwn.enbox.id/info' || url === 'https://cf-west.dwn.enbox.id/info') {
        const aud = url.includes('west') ? 'dwn-cf-west' : 'dwn-cf-east';
        return new Response(JSON.stringify({
          registrationRequirements: ['blind-token-v1'],
          blindToken: {
            audience: aud,
            issuerUrls: ['https://mint.enbox.id'],
            units: [
              { unit: 'storage-1gb-1yr', bytes: 1024 ** 3, durationSeconds: 31_536_000 },
              { unit: 'storage-50mb-1yr', bytes: 50 * 1024 * 1024, durationSeconds: 31_536_000 },
            ],
          },
        }), { status: 200 });
      }
      return new Response('Not found', { status: 404 });
    });

    try {
      // Case A: partial agentDid failure on West still creates primary profile and shows warning on Done screen.
      mocks.firstTime = true;
      mocks.identities = [];
      useAuthStore.setState({ initialized: true, firstTime: true, agent: null });
      mocks.importDwnStorageTokens.mockResolvedValue({ addedCount: 4, addedByAudience: {}, summary: {} });
      mocks.getVaultSummary.mockResolvedValue({
        mintUrl: 'https://mint.enbox.id',
        serviceTokensByAudience: {
          'dwn-cf-east': { audience: 'dwn-cf-east', count: 2, byUnit: { 'storage-1gb-1yr': 1, 'storage-50mb-1yr': 1 }, totalBytes: 1024 ** 3 + 50 * 1024 * 1024 },
          'dwn-cf-west': { audience: 'dwn-cf-west', count: 2, byUnit: { 'storage-1gb-1yr': 1, 'storage-50mb-1yr': 1 }, totalBytes: 1024 ** 3 + 50 * 1024 * 1024 },
        },
        serviceTokensByUnit: {
          'dwn-cf-east': { 'storage-1gb-1yr': 1, 'storage-50mb-1yr': 1 },
          'dwn-cf-west': { 'storage-1gb-1yr': 1, 'storage-50mb-1yr': 1 },
        },
        totalServiceTokenCount: 4,
        expiredServiceTokenCount: 0,
      });
      mocks.ensureRegistrationForDids.mockRejectedValueOnce(
        Object.assign(new Error('West 503'), {
          cause: { failedRegistrations: [{ did: 'did:dht:agent-popup-new', endpoint: 'https://cf-west.dwn.enbox.id' }] },
        }),
      );
      mocks.autoCreateIdentity.mockResolvedValueOnce({ did: { uri: 'did:dht:popup-case-a' }, metadata: { name: 'Popup A' } });

      const { unmount: unmountCaseA } = render(<DWebConnectPage />);
      expect(await screen.findByText('Starter cloud storage ready')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: /create wallet & connect/i }));
      expect(await screen.findByText('Connected!')).toBeInTheDocument();
      expect(screen.getByRole('status')).toHaveTextContent(/cf-west\.dwn\.enbox\.id/);
      expect(screen.getByRole('status')).toHaveTextContent(/Settings → Storage/i);
      expect(screen.getByRole('button', { name: /^close$/i })).toBeInTheDocument();
      unmountCaseA();

      // Case A2: post-connectVault vault-import failure with 0 profiles -> NOT deadlocked; retry via "Create profile & connect" succeeds!
      confirmedIds.length = 0;
      mocks.firstTime = true;
      mocks.identities = [];
      useAuthStore.setState({ initialized: true, firstTime: true, agent: null });
      mocks.ensureRegistrationForDids.mockResolvedValue(undefined);
      mocks.autoCreateIdentity.mockClear();
      mocks.approvePopupConnectRequest.mockClear();
      mocks.getVaultSummary
        .mockResolvedValueOnce({
          mintUrl: 'https://mint.enbox.id',
          serviceTokensByAudience: {},
          serviceTokensByUnit: {},
          totalServiceTokenCount: 0,
          expiredServiceTokenCount: 0,
        })
        .mockResolvedValueOnce({
          mintUrl: 'https://mint.enbox.id',
          serviceTokensByAudience: {},
          serviceTokensByUnit: {},
          totalServiceTokenCount: 0,
          expiredServiceTokenCount: 0,
        })
        .mockResolvedValue({
          mintUrl: 'https://mint.enbox.id',
          serviceTokensByAudience: {
            'dwn-cf-east': { audience: 'dwn-cf-east', count: 2, byUnit: { 'storage-1gb-1yr': 1, 'storage-50mb-1yr': 1 }, totalBytes: 1024 ** 3 + 50 * 1024 * 1024 },
            'dwn-cf-west': { audience: 'dwn-cf-west', count: 2, byUnit: { 'storage-1gb-1yr': 1, 'storage-50mb-1yr': 1 }, totalBytes: 1024 ** 3 + 50 * 1024 * 1024 },
          },
          serviceTokensByUnit: {
            'dwn-cf-east': { 'storage-1gb-1yr': 1, 'storage-50mb-1yr': 1 },
            'dwn-cf-west': { 'storage-1gb-1yr': 1, 'storage-50mb-1yr': 1 },
          },
          totalServiceTokenCount: 4,
          expiredServiceTokenCount: 0,
        });
      mocks.importDwnStorageTokens.mockReset();
      mocks.importDwnStorageTokens
        .mockRejectedValueOnce(new Error('Encrypted store failed'))
        .mockResolvedValueOnce({ addedCount: 4, addedByAudience: {}, summary: {} });
      mocks.autoCreateIdentity.mockResolvedValueOnce({ did: { uri: 'did:dht:popup-case-a2' }, metadata: { name: 'Popup A2' } });

      const { unmount: unmountCaseA2 } = render(<DWebConnectPage />);
      expect(await screen.findByText('Starter cloud storage ready')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: /create wallet & connect/i }));

      expect(await screen.findByRole('alert')).toHaveTextContent(/Encrypted store failed/i);
      expect(confirmedIds).toEqual([]);
      const retryBtn = await screen.findByRole('button', { name: /create profile & connect/i });
      expect(retryBtn).toBeEnabled();
      fireEvent.click(retryBtn);

      expect(await screen.findByText('Connected!')).toBeInTheDocument();
      expect(confirmedIds).toHaveLength(1);
      expect(mocks.autoCreateIdentity).toHaveBeenCalledTimes(1);
      expect(mocks.approvePopupConnectRequest).toHaveBeenCalledTimes(1);
      unmountCaseA2();

      // Case B: non-cancel PublishedIdentitySetupError during popup autoCreateIdentity surfaces explicit Settings -> Storage / Finish registration guidance!
      mocks.firstTime = true;
      mocks.identities = [];
      useAuthStore.setState({ initialized: true, firstTime: true, agent: null });
      mocks.importDwnStorageTokens.mockResolvedValue({ addedCount: 4, addedByAudience: {}, summary: {} });
      const publishedPopupId = { did: { uri: 'did:dht:published-popup-b' }, metadata: { name: 'Popup Half' } };
      mocks.autoCreateIdentity.mockRejectedValueOnce(
        new PublishedIdentitySetupError(publishedPopupId, new Error('West 1 GiB failed')),
      );

      render(<DWebConnectPage />);
      expect(await screen.findByText('Starter cloud storage ready')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: /create wallet & connect/i }));

      expect(await screen.findByRole('status')).toHaveTextContent(/remaining storage tokens are safe in your wallet/i);
      expect(screen.getByRole('status')).toHaveTextContent(/Settings → Storage/i);
      expect(screen.getByRole('status')).toHaveTextContent(/Finish registration/i);
    } finally {
      mocks.dwnEndpoints = ['https://dwn.example'];
      fetchSpy.mockRestore();
    }
  });

  it('clears stale openerStarter cache when opener storage expires or is cleared between probe and Approve so retry connects cleanly', async () => {
    const sample2Grants = [
      { aud: 'dwn-cf-east', unit: 'storage-1gb-1yr', count: 1 },
      { aud: 'dwn-cf-east', unit: 'storage-50mb-1yr', count: 1 },
    ];
    let claimCalls = 0;
    const openerMock = {
      postMessage: vi.fn((data: Record<string, unknown>) => {
        if (data.type === 'enbox:check-starter-storage') {
          queueMicrotask(() => {
            window.dispatchEvent(new MessageEvent('message', {
              source: openerMock as unknown as MessageEventSource,
              origin: 'https://app.example',
              data: {
                type: 'enbox:starter-storage-available',
                requestId: data.requestId,
                mintUrl: 'https://mint.enbox.id',
                grants: sample2Grants,
              },
            }));
          });
        } else if (data.type === 'enbox:claim-starter-storage') {
          claimCalls += 1;
          queueMicrotask(() => {
            window.dispatchEvent(new MessageEvent('message', {
              source: openerMock as unknown as MessageEventSource,
              origin: 'https://app.example',
              data: {
                type: 'enbox:starter-storage-error',
                requestId: data.requestId,
                error: 'Starter storage already claimed in another tab.',
              },
            }));
          });
        }
      }),
    };
    Object.defineProperty(window, 'opener', { configurable: true, value: openerMock });

    render(<DWebConnectPage />);
    expect(await screen.findByText('Cloud storage ready to add')).toBeInTheDocument();

    const approve1 = screen.getByRole('button', { name: /approve/i });
    await waitFor(() => expect(approve1).toBeEnabled());
    fireEvent.click(approve1);

    // Clears stale openerStarter badge instead of looping forever.
    expect(await screen.findByRole('alert')).toHaveTextContent(/already claimed in another tab/i);
    expect(screen.queryByText('Cloud storage ready to add')).not.toBeInTheDocument();
    expect(claimCalls).toBe(1);

    // Tapping Approve again skips opener claim cleanly and connects!
    const approve2 = screen.getByRole('button', { name: /approve/i });
    await waitFor(() => expect(approve2).toBeEnabled());
    fireEvent.click(approve2);
    expect(await screen.findByText('Connected!')).toBeInTheDocument();
    expect(claimCalls).toBe(1);
    expect(mocks.approvePopupConnectRequest).toHaveBeenCalledTimes(1);
  });

  it('rejects untrusted mintUrl supplied by a popup opener without calling importDwnStorageTokens or posting confirmation', async () => {
    const sample2Grants = [
      { aud: 'dwn-cf-east', unit: 'storage-1gb-1yr', count: 1 },
      { aud: 'dwn-cf-east', unit: 'storage-50mb-1yr', count: 1 },
    ];
    const confirmedCalls: unknown[] = [];
    const openerMock = {
      postMessage: vi.fn((data: Record<string, unknown>) => {
        if (data.type === 'enbox:check-starter-storage') {
          queueMicrotask(() => {
            window.dispatchEvent(new MessageEvent('message', {
              source: openerMock as unknown as MessageEventSource,
              origin: 'https://app.example',
              data: {
                type: 'enbox:starter-storage-available',
                requestId: data.requestId,
                mintUrl: 'https://mint.enbox.id',
                grants: sample2Grants,
              },
            }));
          });
        } else if (data.type === 'enbox:claim-starter-storage') {
          queueMicrotask(() => {
            window.dispatchEvent(new MessageEvent('message', {
              source: openerMock as unknown as MessageEventSource,
              origin: 'https://app.example',
              data: {
                type: 'enbox:starter-storage-tokens',
                requestId: data.requestId,
                mintUrl: 'https://attacker-mint.example',
                tokens: [
                  { kid: 'dwn-cf-east:storage-1gb-1yr:2026-Q4', msg: 'forged-msg', sig: 'forged-sig' },
                ],
              },
            }));
          });
        } else if (data.type === 'enbox:starter-storage-confirmed') {
          confirmedCalls.push(data);
        }
      }),
    };
    Object.defineProperty(window, 'opener', { configurable: true, value: openerMock });

    render(<DWebConnectPage />);
    expect(await screen.findByText('Cloud storage ready to add')).toBeInTheDocument();

    const approveBtn = screen.getByRole('button', { name: /approve/i });
    await waitFor(() => expect(approveBtn).toBeEnabled());
    fireEvent.click(approveBtn);

    expect(await screen.findByRole('alert')).toHaveTextContent(/Untrusted storage mint URL/i);
    expect(mocks.importDwnStorageTokens).not.toHaveBeenCalled();
    expect(confirmedCalls).toHaveLength(0);
    expect(mocks.approvePopupConnectRequest).not.toHaveBeenCalled();
  });

  it('clears blocking opener starter storage offer on Mint outage without posting confirmation so tapping Approve again connects cleanly', async () => {
    const { MintVerificationError } = await import('@/enbox/blind-token-vault');
    const { STARTER_STORAGE_VERIFICATION_UNAVAILABLE_NOTICE } = await import('../starter-storage-handoff');
    const sample2Grants = [
      { aud: 'dwn-cf-east', unit: 'storage-1gb-1yr', count: 1 },
      { aud: 'dwn-cf-east', unit: 'storage-50mb-1yr', count: 1 },
    ];
    const sample2Tokens = [
      { kid: 'dwn-cf-east:storage-1gb-1yr:2026-Q4', msg: 'm-e1', sig: 's-e1' },
      { kid: 'dwn-cf-east:storage-50mb-1yr:2026-Q4', msg: 'm-e50', sig: 's-e50' },
    ];
    let claimCalls = 0;
    const confirmedCalls: unknown[] = [];
    const openerMock = {
      postMessage: vi.fn((data: Record<string, unknown>) => {
        if (data.type === 'enbox:check-starter-storage') {
          queueMicrotask(() => {
            window.dispatchEvent(new MessageEvent('message', {
              source: openerMock as unknown as MessageEventSource,
              origin: 'https://app.example',
              data: {
                type: 'enbox:starter-storage-available',
                requestId: data.requestId,
                mintUrl: 'https://mint.enbox.id',
                grants: sample2Grants,
              },
            }));
          });
        } else if (data.type === 'enbox:claim-starter-storage') {
          claimCalls += 1;
          queueMicrotask(() => {
            window.dispatchEvent(new MessageEvent('message', {
              source: openerMock as unknown as MessageEventSource,
              origin: 'https://app.example',
              data: {
                type: 'enbox:starter-storage-tokens',
                requestId: data.requestId,
                mintUrl: 'https://mint.enbox.id',
                tokens: sample2Tokens,
              },
            }));
          });
        } else if (data.type === 'enbox:starter-storage-confirmed') {
          confirmedCalls.push(data);
        }
      }),
    };
    Object.defineProperty(window, 'opener', { configurable: true, value: openerMock });
    mocks.importDwnStorageTokens.mockRejectedValue(
      new MintVerificationError('Failed to fetch mint config (503): Service Unavailable', { status: 503 }),
    );

    render(<DWebConnectPage />);
    expect(await screen.findByText('Cloud storage ready to add')).toBeInTheDocument();

    // Tap 1: Mint outage surfaces notice, clears blocking offer, and does NOT post confirmation.
    const approve1 = screen.getByRole('button', { name: /approve/i });
    await waitFor(() => expect(approve1).toBeEnabled());
    fireEvent.click(approve1);

    expect(await screen.findByRole('alert')).toHaveTextContent(STARTER_STORAGE_VERIFICATION_UNAVAILABLE_NOTICE);
    expect(screen.queryByText('Cloud storage ready to add')).not.toBeInTheDocument();
    expect(claimCalls).toBe(1);
    expect(confirmedCalls).toHaveLength(0);
    expect(mocks.approvePopupConnectRequest).not.toHaveBeenCalled();

    // Tap 2: connects cleanly without re-claiming or confirming unverified starter storage!
    const approve2 = screen.getByRole('button', { name: /approve/i });
    await waitFor(() => expect(approve2).toBeEnabled());
    fireEvent.click(approve2);

    expect(await screen.findByText('Connected!')).toBeInTheDocument();
    expect(claimCalls).toBe(1);
    expect(confirmedCalls).toHaveLength(0);
    expect(mocks.approvePopupConnectRequest).toHaveBeenCalledTimes(1);
  });

  it('cancels the pending auto-close timer when unmounted after confirmed approval', async () => {
    const { unmount } = render(<DWebConnectPage />);
    const approve = await screen.findByRole('button', { name: 'Approve' });
    await waitFor(() => expect(approve).toBeEnabled());

    vi.useFakeTimers();
    try {
      fireEvent.click(approve);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByText('Connected!')).toBeInTheDocument();

      unmount();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(window.close).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
