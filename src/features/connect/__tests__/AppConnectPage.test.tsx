import { StrictMode } from 'react';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { QueryClient } from '@tanstack/react-query';
import { Effect } from 'effect';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { renderWithProviders } from '@/test-utils';
import AppConnectPage from '../AppConnectPage';
import { __resetDeepLinkSessionForTests, primeConnectDeepLink } from '../connect-deep-link';
import { POW_PROGRESS_DETAIL, SLOW_APPROVAL_HINT } from '../connect-progress';
import { PublishedIdentitySetupError } from '@/enbox/mutations/identity-mutations';
import { POW_REGISTRATION_STATUS } from '@/enbox/registration';
import { useAuthStore } from '@/stores/auth-store';
import { queryKeys } from '@/enbox/queries/query-keys';

/** The wallet approves for 7 days unless the owner picks another duration. */
const DEFAULT_APPROVAL_SECONDS = 7 * 24 * 60 * 60;

const HANDSHAKE_KEY = { kty: 'OKP', crv: 'X25519', x: 'wallet-epk-1' } as const;

const MOCK_VERIFICATION_GRID = [
  { id: 0, emoji: '🐶', label: 'Dog' },
  { id: 1, emoji: '🦊', label: 'Fox' },
  { id: 2, emoji: '🚀', label: 'Rocket' },
  { id: 3, emoji: '🎸', label: 'Guitar' },
  { id: 4, emoji: '🌵', label: 'Cactus' },
  { id: 5, emoji: '🍕', label: 'Pizza' },
  { id: 6, emoji: '🌙', label: 'Moon' },
  { id: 7, emoji: '🔔', label: 'Bell' },
  { id: 8, emoji: '🔑', label: 'Key' },
] as const;

function makeVerificationHandshake() {
  const targetIds = new Set([1, 2, 3]);
  let consumed = false;
  return {
    walletEpk: { ...HANDSHAKE_KEY },
    symbols: [
      MOCK_VERIFICATION_GRID[1],
      MOCK_VERIFICATION_GRID[2],
      MOCK_VERIFICATION_GRID[3],
    ] as const,
    grid: MOCK_VERIFICATION_GRID,
    verifySelection: (selectedIds: readonly number[]) => {
      if (consumed) return false;
      consumed = true;
      return selectedIds.length === 3 && new Set(selectedIds).size === 3 && selectedIds.every((id) => targetIds.has(id));
    },
  };
}

async function confirmMatchingSymbols(buttonName = 'Confirm') {
  fireEvent.click(await screen.findByRole('button', { name: 'Guitar' }));
  fireEvent.click(screen.getByRole('button', { name: 'Fox' }));
  fireEvent.click(screen.getByRole('button', { name: 'Rocket' }));
  const confirm = screen.getByRole('button', { name: buttonName, exact: true });
  expect(confirm).toBeEnabled();
  fireEvent.click(confirm);
}

const mocks = vi.hoisted(() => ({
  agent: {
    id: 'agent-1',
    identity: { getDwnEndpoints: vi.fn() },
  },
  ensureRegistrationForDids: vi.fn(),
  approveConnectRequest: vi.fn(),
  approveRedirectConnectRequest: vi.fn(),
  applyCrossDeviceGrants: vi.fn(),
  clearRelayVerificationHandshake: vi.fn(),
  denyConnectRequest: vi.fn(),
  fetchConnectRequest: vi.fn(),
  navigateToRedirectReturn: vi.fn(),
  startRelayVerificationHandshake: vi.fn(),
  verifyRedirectAppOrigin: vi.fn(),
  waitForRelayCompletion: vi.fn(),
  queryModuleSetupStatus: vi.fn(),
  scannerHasCamera: vi.fn(),
  scannerScanImage: vi.fn(),
  authState: { firstTime: false as boolean },
  connectVault: vi.fn(),
  autoCreateIdentity: vi.fn(),
  createPasskeyVault: vi.fn(),
  publishWalletEvent: vi.fn(),
  importDwnStorageTokens: vi.fn(),
  redeemStorageTokenForDid: vi.fn(),
  getVaultSummary: vi.fn(),
  allPermissions: [] as any[],
  allPermissionsPending: false,
  allPermissionsError: false,
  permissions: [] as any[],
  permissionsLoading: false,
  installedModules: undefined as Array<{ uri: string }> | undefined,
  installedModulesLoading: false,
  identitiesPending: false,
  identitiesError: false,
  identities: [
    {
      did: { uri: 'did:dht:alice' },
      metadata: { name: 'Alice' },
    },
  ] as any[],
  dwnEndpoints: ['https://dwn.example'],
}));

function returnApprovedRequest<T extends object>(_selectedDid: string, request: T): Promise<T> {
  return Promise.resolve(structuredClone(request));
}

vi.mock('@/enbox/hooks/use-agent', () => ({
  useAgent: () => mocks.agent,
}));

vi.mock('@/enbox/hooks/use-auth', () => ({
  useAuth: () => ({
    initialized: true,
    unlocked: !mocks.authState.firstTime,
    firstTime: mocks.authState.firstTime,
    agent: mocks.authState.firstTime ? null : mocks.agent,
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

vi.mock('@/enbox/hooks/use-identities', () => ({
  useIdentities: () => ({
    data      : mocks.identities,
    isPending : mocks.identitiesPending,
    isError   : mocks.identitiesError,
  }),
}));

vi.mock('@/enbox/hooks/use-all-permissions', () => ({
  useAllPermissions: () => ({
    data      : mocks.allPermissions,
    isPending : mocks.allPermissionsPending,
    isError   : mocks.allPermissionsError,
  }),
}));

vi.mock('@/enbox/hooks/use-permissions', () => ({
  usePermissions: (did: string) => ({
    data      : did ? mocks.permissions : [],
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

vi.mock('@/enbox/effect/wallet-events', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/enbox/effect/wallet-events')>(),
  publishWalletEvent: mocks.publishWalletEvent,
}));

vi.mock('../connect-kernel', async (importOriginal) => ({
  ...await importOriginal<typeof import('../connect-kernel')>(),
  approveConnectRequest: mocks.approveConnectRequest,
  approveRedirectConnectRequest: mocks.approveRedirectConnectRequest,
  clearRelayVerificationHandshake: mocks.clearRelayVerificationHandshake,
  denyConnectRequest: mocks.denyConnectRequest,
  fetchConnectRequest: mocks.fetchConnectRequest,
  navigateToRedirectReturn: mocks.navigateToRedirectReturn,
  startRelayVerificationHandshake: mocks.startRelayVerificationHandshake,
  verifyRedirectAppOrigin: mocks.verifyRedirectAppOrigin,
  waitForRelayCompletion: mocks.waitForRelayCompletion,
}));

vi.mock('../cross-device-grants', async (importOriginal) => ({
  ...await importOriginal<typeof import('../cross-device-grants')>(),
  applyCrossDeviceGrants: (...args: unknown[]) => mocks.applyCrossDeviceGrants(...args),
}));

vi.mock('../module-install', async (importOriginal) => ({
  ...await importOriginal<typeof import('../module-install')>(),
  queryModuleSetupStatus: mocks.queryModuleSetupStatus,
}));

vi.mock('@/enbox/blind-token-vault', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/enbox/blind-token-vault')>(),
  importDwnStorageTokens: mocks.importDwnStorageTokens,
  redeemStorageTokenForDid: mocks.redeemStorageTokenForDid,
  getVaultSummary: mocks.getVaultSummary,
}));

vi.mock('@/enbox/registration', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/enbox/registration')>(),
  ensureRegistrationForDids: mocks.ensureRegistrationForDids,
}));

vi.mock('qr-scanner', () => ({
  default: class MockScanner {
    static hasCamera = (...args: unknown[]) => mocks.scannerHasCamera(...args);
    static listCameras = vi.fn(async () => []);
    static scanImage = (...args: unknown[]) => mocks.scannerScanImage(...args);
    destroy() {}
    pause() {}
    async start() {}
    async hasFlash() { return false; }
    isFlashOn() { return false; }
    async toggleFlash() {}
    setCamera() {}
  },
}));

// 32 zero bytes, base64url-encoded — parseWalletConnectUri validates the
// fragment key is exactly 32 bytes, so the deep-link tests need a real one.
const ENCRYPTION_KEY_B64U = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const DEEP_LINK_FRAGMENT = `#request_uri=https%3A%2F%2Frelay.example%2Fconnect%2Fabc123.jwt&encryption_key=${ENCRYPTION_KEY_B64U}`;

const connectRequest = {
  clientDid      : 'did:jwk:cli-client',
  appName        : 'meshd',
  clientMetadata : { origin: 'meshd-cli' },
  delegateDid    : 'did:jwk:pre-supplied-delegate',
  reply          : { mode: 'direct_post', callbackUrl: 'https://relay.example/connect/callback' },
  state          : 'state-1',
  nonce          : 'nonce-1',
  responseKey    : { kty: 'OKP', crv: 'X25519', x: 'client-response-key' },
  supportedDidMethods: ['did:dht'],
  permissionRequests: [
    {
      moduleDefinition: {
        module  : 'https://example.com/modules/wireguard-mesh',
        published : false,
        types     : {},
        structure : {},
      },
      permissionScopes: [
        {
          interface : 'Records',
          method    : 'Read',
          module  : 'https://example.com/modules/wireguard-mesh',
        },
      ],
    },
  ],
};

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
      module  : 'https://example.com/modules/wireguard-mesh',
    },
    connectSession: {
      id        : `session-${ownerDid}`,
      createdAt : '2026-07-13T00:00:00.000Z',
      expiresAt : '2999-07-14T00:00:00.000Z',
      appName   : 'meshd',
      origin    : 'meshd-cli',
      transport : 'relay',
    },
    revoke: vi.fn(),
  };
}

function setPageUrl(search: string) {
  window.history.replaceState({}, '', `/connect/app${search}`);
}

describe('AppConnectPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    __resetDeepLinkSessionForTests();
    mocks.authState.firstTime = false;
    useAuthStore.setState({
      initialized: true,
      firstTime: false,
      agent: mocks.agent as never,
    });
    mocks.scannerHasCamera.mockResolvedValue(false);
    mocks.agent.identity.getDwnEndpoints.mockResolvedValue(['https://dwn.example']);
    mocks.queryModuleSetupStatus.mockResolvedValue('install');
    mocks.publishWalletEvent.mockReturnValue(Effect.void);
    mocks.startRelayVerificationHandshake.mockResolvedValue(makeVerificationHandshake());
    mocks.verifyRedirectAppOrigin.mockResolvedValue({ origin: 'https://app.example', verified: false });
    mocks.applyCrossDeviceGrants.mockResolvedValue({
      inheritedModules : [],
      fanOutSucceeded  : 0,
      fanOutFailed     : 0,
    });
    mocks.waitForRelayCompletion.mockResolvedValue(false);
    mocks.allPermissions = [];
    mocks.allPermissionsPending = false;
    mocks.allPermissionsError = false;
    mocks.permissions = [];
    mocks.permissionsLoading = false;
    mocks.installedModules = undefined;
    mocks.installedModulesLoading = false;
    mocks.identitiesPending = false;
    mocks.identitiesError = false;
    mocks.identities = [{
      did: { uri: 'did:dht:alice' },
      metadata: { name: 'Alice' },
    }];
    setPageUrl('');
  });

  it('shows the scanner when no deep-link parameters are present', async () => {
    renderWithProviders(<AppConnectPage />, { initialRoute: '/connect/app' });

    // No camera in the test environment, so the scanner falls back to the
    // image-upload UI — the point is that the scanning phase renders and no
    // connect request is fetched.
    expect(await screen.findByText(/No camera found/i)).toBeInTheDocument();
    expect(mocks.fetchConnectRequest).not.toHaveBeenCalled();
  });

  it('keeps the image fallback inside the viewfinder with the camera controls', async () => {
    mocks.scannerHasCamera.mockResolvedValue(true);
    renderWithProviders(<AppConnectPage />, { initialRoute: '/connect/app' });

    // The fallback sits in the same control bar as the flash toggle, so it is
    // on screen whenever the camera is, never below the fold.
    const controls = await screen.findByTestId('scanner-controls');
    expect(within(controls).getByRole('button', { name: 'Toggle flash' })).toBeInTheDocument();
    expect(within(controls).getByRole('button', { name: 'Scan from image' })).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Scan from image' })).toHaveLength(1);
    expect(screen.getByText('Scan the QR code shown by the app')).toBeInTheDocument();
    expect(screen.queryByText(/No camera found/i)).not.toBeInTheDocument();
  });

  it('offers sign-in without grant duration or module setup and does not publish a delegation event', async () => {
    const request = {
      ...connectRequest,
      requestType: 'authenticate', delegateDid: undefined,
      permissionRequests: [], nonce: 'n'.repeat(32), state: 's'.repeat(32),
      responseKey: { kty: 'OKP', crv: 'X25519', x: 'A'.repeat(43) },
      authentication: { version: 1, audience: 'https://relay.example/', challenge: 'c'.repeat(32) },
    };
    setPageUrl(DEEP_LINK_FRAGMENT);
    mocks.fetchConnectRequest.mockResolvedValue(request);
    mocks.approveConnectRequest.mockImplementation(returnApprovedRequest);
    renderWithProviders(<AppConnectPage />, { initialRoute: '/connect/app' });
    fireEvent.click(await screen.findByRole('button', { name: 'Sign in', exact: true }));
    expect(mocks.approveConnectRequest).not.toHaveBeenCalled();
    await confirmMatchingSymbols('Confirm sign-in');
    await waitFor(() => expect(mocks.approveConnectRequest).toHaveBeenCalledOnce());
    expect(mocks.queryModuleSetupStatus).not.toHaveBeenCalled();
    expect(mocks.publishWalletEvent).not.toHaveBeenCalled();
    expect(screen.queryByLabelText('Access duration')).not.toBeInTheDocument();
  });

  it.each(['authenticate', 'connect'] as const)('pins an authentication-bearing %s request to its second owned profile', async (requestType) => {
    mocks.identities.push({ did: { uri: 'did:dht:bob' }, metadata: { name: 'Bob' } });
    const request = {
      ...connectRequest, requestType, expectedProviderDid: 'did:dht:bob',
      ...(requestType === 'authenticate' ? { permissionRequests: [], delegateDid: undefined } : {}),
      nonce: 'n'.repeat(32), state: 's'.repeat(32),
      responseKey: { kty: 'OKP', crv: 'X25519', x: 'A'.repeat(43) },
      authentication: { version: 1, audience: 'https://relay.example/', challenge: 'c'.repeat(32) },
    };
    setPageUrl(DEEP_LINK_FRAGMENT);
    mocks.fetchConnectRequest.mockResolvedValue(request);
    mocks.approveConnectRequest.mockImplementation(returnApprovedRequest);
    renderWithProviders(<AppConnectPage />, { initialRoute: '/connect/app' });
    const approve = await screen.findByRole('button', { name: requestType === 'authenticate' ? 'Sign in' : 'Approve', exact: true });
    await waitFor(() => expect(approve).toBeEnabled());
    expect(screen.getByLabelText('Approve as profile')).toHaveValue('did:dht:bob');
    expect(screen.getByLabelText('Approve as profile')).toBeDisabled();
    expect(screen.queryByRole('option', { name: 'Alice' })).not.toBeInTheDocument();
    fireEvent.click(approve);
    await confirmMatchingSymbols(requestType === 'authenticate' ? 'Confirm sign-in' : 'Confirm');
    await waitFor(() => expect(mocks.approveConnectRequest).toHaveBeenCalledWith(
      'did:dht:bob', request, HANDSHAKE_KEY, expect.any(Number), mocks.agent, [],
      expect.objectContaining({ onProgress: expect.any(Function) }),
    ));
  });

  it.each([false, true])('blocks missing expected identity and never offers a new wallet (firstTime=%s)', async (firstTime) => {
    mocks.authState.firstTime = firstTime;
    if (firstTime) {
      mocks.identities = [];
      useAuthStore.setState({ firstTime: true, agent: null });
    }
    setPageUrl(DEEP_LINK_FRAGMENT);
    mocks.fetchConnectRequest.mockResolvedValue({
      ...connectRequest, requestType: 'authenticate', expectedProviderDid: 'did:dht:bob',
      permissionRequests: [], delegateDid: undefined, nonce: 'n'.repeat(32), state: 's'.repeat(32),
      responseKey: { kty: 'OKP', crv: 'X25519', x: 'A'.repeat(43) },
      authentication: { version: 1, audience: 'https://relay.example/', challenge: 'c'.repeat(32) },
    });
    renderWithProviders(<AppConnectPage />, { initialRoute: '/connect/app' });
    expect(await screen.findByText(/Restore the wallet that owns it/)).toBeInTheDocument();
    const approve = screen.getByRole('button', { name: 'Sign in', exact: true });
    expect(approve).toBeDisabled();
    fireEvent.click(approve);
    expect(screen.queryByRole('button', { name: 'Create wallet & connect' })).not.toBeInTheDocument();
    expect(mocks.approveConnectRequest).not.toHaveBeenCalled();
    expect(mocks.connectVault).not.toHaveBeenCalled();
    expect(mocks.autoCreateIdentity).not.toHaveBeenCalled();
  });

  it('fetches the connect request from request_uri + encryption_key in the URI fragment', async () => {
    setPageUrl(DEEP_LINK_FRAGMENT);
    mocks.fetchConnectRequest.mockResolvedValue(connectRequest);

    renderWithProviders(<AppConnectPage />, {
      initialRoute: `/connect/app${DEEP_LINK_FRAGMENT}`,
    });

    // Deep link goes straight to the consent UI...
    expect(await screen.findByRole('button', { name: 'Approve' })).toBeInTheDocument();
    // Relay requests are self-described: the reported name leads, flagged unverified.
    expect(screen.getByRole('heading', { name: 'meshd' })).toBeInTheDocument();
    expect(screen.getByText('Unverified app')).toBeInTheDocument();

    // ...via the same fetch path the scanner uses, with the fragment key
    // decoded to its 32 raw bytes.
    expect(mocks.fetchConnectRequest).toHaveBeenCalledTimes(1);
    expect(mocks.fetchConnectRequest).toHaveBeenCalledWith(
      'https://relay.example/connect/abc123.jwt',
      new Uint8Array(32),
    );
    expect(window.location.hash).toBe('');

    // The camera never starts for a link-initiated flow.
    expect(mocks.scannerHasCamera).not.toHaveBeenCalled();
  });

  it('puts the decision at the end of the request, clear of the mobile safe area', async () => {
    setPageUrl(DEEP_LINK_FRAGMENT);
    mocks.fetchConnectRequest.mockResolvedValue(connectRequest);

    renderWithProviders(<AppConnectPage standalone />, {
      initialRoute: `/connect/app${DEEP_LINK_FRAGMENT}`,
    });

    expect(await screen.findByRole('button', { name: 'Approve' })).toBeInTheDocument();
    // Not pinned: people scroll past what they're agreeing to before deciding.
    expect(screen.getByTestId('connect-action-area')).not.toHaveClass('sticky');
    expect(screen.getByTestId('connect-action-area')).toHaveClass('pb-[calc(1.5rem+env(safe-area-inset-bottom,0px))]');
  });

  it('scrubs an incomplete secret-bearing fragment before showing an error', async () => {
    setPageUrl(`#encryption_key=${ENCRYPTION_KEY_B64U}`);

    renderWithProviders(<AppConnectPage />, {
      initialRoute: `/connect/app#encryption_key=${ENCRYPTION_KEY_B64U}`,
    });

    expect(await screen.findByText(/missing request_uri or encryption_key/i)).toBeInTheDocument();
    expect(window.location.hash).toBe('');
    expect(mocks.fetchConnectRequest).not.toHaveBeenCalled();
  });

  it('runs pre-approval SAS verification and then the approval ceremony after a deep-link fetch', async () => {
    setPageUrl(DEEP_LINK_FRAGMENT);
    mocks.fetchConnectRequest.mockResolvedValue(connectRequest);
    mocks.approveConnectRequest.mockImplementation(returnApprovedRequest);

    renderWithProviders(<AppConnectPage />, { initialRoute: '/connect/app' });

    const approve = await screen.findByRole('button', { name: 'Approve' });
    await waitFor(() => expect(approve).toBeEnabled());
    expect(mocks.startRelayVerificationHandshake).toHaveBeenCalledWith(connectRequest);
    fireEvent.click(approve);

    // Clicking Approve moves to the pre-approval SAS grid without minting grants yet.
    expect(await screen.findByRole('heading', { name: 'Match the 3 symbols' })).toBeInTheDocument();
    expect(mocks.approveConnectRequest).not.toHaveBeenCalled();

    await confirmMatchingSymbols();

    await waitFor(() => {
      expect(mocks.approveConnectRequest).toHaveBeenCalledTimes(1);
    });
    expect(mocks.agent.identity.getDwnEndpoints).not.toHaveBeenCalled();
    // Module preparation is owned by the approval ceremony itself — the
    // wallet no longer runs a pre-approval step.
    expect(mocks.approveConnectRequest).toHaveBeenCalledWith(
      'did:dht:alice',
      connectRequest,
      HANDSHAKE_KEY,
      DEFAULT_APPROVAL_SECONDS,
      mocks.agent,
      [],
      expect.objectContaining({ onProgress: expect.any(Function) }),
    );
    expect(mocks.publishWalletEvent).toHaveBeenCalledWith({
      _tag         : 'connect.approved',
      origin       : 'meshd-cli',
      connectedDid : 'did:dht:alice',
    });

    // Connected phase is shown directly after pre-verified approval completes.
    expect(await screen.findByText('Connected!')).toBeInTheDocument();
    expect(screen.getByText('You can return to meshd now.')).toBeInTheDocument();
    expect(mocks.waitForRelayCompletion).toHaveBeenCalledWith(connectRequest);
  });

  it('fails closed without minting grants when the user picks non-matching verification symbols', async () => {
    setPageUrl(DEEP_LINK_FRAGMENT);
    mocks.fetchConnectRequest.mockResolvedValue(connectRequest);
    mocks.denyConnectRequest.mockResolvedValue(undefined);

    renderWithProviders(<AppConnectPage />, { initialRoute: '/connect/app' });

    const approve = await screen.findByRole('button', { name: 'Approve' });
    await waitFor(() => expect(approve).toBeEnabled());
    fireEvent.click(approve);

    // Pick 3 non-matching symbols (Dog, Cactus, Pizza).
    fireEvent.click(await screen.findByRole('button', { name: 'Dog' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cactus' }));
    fireEvent.click(screen.getByRole('button', { name: 'Pizza' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));

    expect(await screen.findByText(/symbols didn’t match/i)).toBeInTheDocument();
    expect(mocks.approveConnectRequest).not.toHaveBeenCalled();
    expect(mocks.denyConnectRequest).toHaveBeenCalledWith(
      'https://relay.example/connect/callback',
      'state-1',
    );
  });

  it('denies the request when the user cancels from the SAS verification grid', async () => {
    setPageUrl(DEEP_LINK_FRAGMENT);
    mocks.fetchConnectRequest.mockResolvedValue(connectRequest);
    mocks.denyConnectRequest.mockResolvedValue(undefined);

    renderWithProviders(<AppConnectPage />, { initialRoute: '/connect/app' });

    const approve = await screen.findByRole('button', { name: 'Approve' });
    await waitFor(() => expect(approve).toBeEnabled());
    fireEvent.click(approve);

    const cancel = await screen.findByRole('button', { name: 'Cancel', exact: true });
    fireEvent.click(cancel);

    expect(mocks.approveConnectRequest).not.toHaveBeenCalled();
    expect(mocks.denyConnectRequest).toHaveBeenCalledWith(
      'https://relay.example/connect/callback',
      'state-1',
    );
  });

  it('waits for an in-flight verification handshake and allows retrying a handshake failure', async () => {
    setPageUrl(DEEP_LINK_FRAGMENT);
    mocks.fetchConnectRequest.mockResolvedValue(connectRequest);
    mocks.approveConnectRequest.mockImplementation(returnApprovedRequest);
    let rejectHandshake: (err: Error) => void = () => undefined;
    mocks.startRelayVerificationHandshake
      .mockImplementationOnce(() => new Promise((_, reject) => { rejectHandshake = reject; }))
      .mockResolvedValueOnce(makeVerificationHandshake());

    renderWithProviders(<AppConnectPage />, { initialRoute: '/connect/app' });

    const approve = await screen.findByRole('button', { name: 'Approve' });
    await waitFor(() => expect(approve).toBeEnabled());
    fireEvent.click(approve);

    expect(await screen.findByText('Preparing verification...')).toBeInTheDocument();

    act(() => { rejectHandshake(new Error('Relay unreachable')); });
    expect(await screen.findByText('Relay unreachable')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Retry verification' }));
    expect(await screen.findByRole('heading', { name: 'Match the 3 symbols' })).toBeInTheDocument();
    expect(mocks.startRelayVerificationHandshake).toHaveBeenCalledTimes(2);
  });

  it('claims relay verification confirmation before starting the non-idempotent ceremony', async () => {
    setPageUrl(DEEP_LINK_FRAGMENT);
    mocks.fetchConnectRequest.mockResolvedValue(connectRequest);
    let releaseApproval: (request: typeof connectRequest) => void = () => undefined;
    mocks.approveConnectRequest.mockImplementation(
      () => new Promise<typeof connectRequest>((resolve) => { releaseApproval = resolve; }),
    );

    renderWithProviders(<AppConnectPage />, { initialRoute: '/connect/app' });

    const approve = await screen.findByRole('button', { name: 'Approve' });
    await waitFor(() => expect(approve).toBeEnabled());
    fireEvent.click(approve);

    fireEvent.click(await screen.findByRole('button', { name: 'Fox' }));
    fireEvent.click(screen.getByRole('button', { name: 'Rocket' }));
    fireEvent.click(screen.getByRole('button', { name: 'Guitar' }));
    const confirm = screen.getByRole('button', { name: 'Confirm' });
    // Re-enter the click handler before React can commit the phase change.
    let nestedClickSent = false;
    confirm.addEventListener('click', () => {
      if (nestedClickSent) return;
      nestedClickSent = true;
      confirm.click();
    }, { capture: true });
    fireEvent.click(confirm);

    await waitFor(() => expect(mocks.approveConnectRequest).toHaveBeenCalledTimes(1));
    releaseApproval(connectRequest);
    expect(await screen.findByText('Connected!')).toBeInTheDocument();
  });

  it('keeps a completed relay approval successful when freshness publication fails', async () => {
    setPageUrl(DEEP_LINK_FRAGMENT);
    mocks.fetchConnectRequest.mockResolvedValue(connectRequest);
    mocks.approveConnectRequest.mockImplementation(returnApprovedRequest);
    mocks.publishWalletEvent.mockReturnValue(Effect.fail(new Error('event bus unavailable')));

    renderWithProviders(<AppConnectPage />, { initialRoute: '/connect/app' });

    const approve = await screen.findByRole('button', { name: 'Approve' });
    await waitFor(() => expect(approve).toBeEnabled());
    fireEvent.click(approve);
    await confirmMatchingSymbols();

    expect(await screen.findByText('Connected!')).toBeInTheDocument();
    expect(mocks.publishWalletEvent).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/event bus unavailable/i)).not.toBeInTheDocument();
  });

  it('leaves the authorizing phase when the ceremony rejects without an Error', async () => {
    setPageUrl(DEEP_LINK_FRAGMENT);
    mocks.fetchConnectRequest.mockResolvedValue(connectRequest);
    mocks.approveConnectRequest.mockRejectedValue(undefined);

    renderWithProviders(<AppConnectPage />, { initialRoute: '/connect/app' });

    const approve = await screen.findByRole('button', { name: 'Approve' });
    await waitFor(() => expect(approve).toBeEnabled());
    fireEvent.click(approve);
    await confirmMatchingSymbols();

    expect(await screen.findByText('Failed to authorize connection.')).toBeInTheDocument();
    expect(screen.queryByText('Authorizing...')).not.toBeInTheDocument();
  });

  it('updates the connected screen copy when the app acknowledges completion', async () => {
    setPageUrl(DEEP_LINK_FRAGMENT);
    mocks.fetchConnectRequest.mockResolvedValue(connectRequest);
    mocks.approveConnectRequest.mockImplementation(returnApprovedRequest);
    let resolveCompletion: (completed: boolean) => void = () => undefined;
    mocks.waitForRelayCompletion.mockImplementation(
      () => new Promise<boolean>((resolve) => { resolveCompletion = resolve; }),
    );

    renderWithProviders(<AppConnectPage />, { initialRoute: '/connect/app' });

    const approve = await screen.findByRole('button', { name: 'Approve' });
    await waitFor(() => expect(approve).toBeEnabled());
    fireEvent.click(approve);
    await confirmMatchingSymbols();

    expect(await screen.findByText('Connected!')).toBeInTheDocument();
    expect(screen.getByText('You can return to meshd now.')).toBeInTheDocument();

    resolveCompletion(true);
    expect(await screen.findByText('The requesting application confirmed the connection.')).toBeInTheDocument();
  });

  it('does not start completion polling when approval settles after unmount', async () => {
    setPageUrl(DEEP_LINK_FRAGMENT);
    mocks.fetchConnectRequest.mockResolvedValue(connectRequest);
    let resolveApproval: (request: typeof connectRequest) => void = () => undefined;
    mocks.approveConnectRequest.mockImplementation(
      () => new Promise<typeof connectRequest>((resolve) => { resolveApproval = resolve; }),
    );

    const view = renderWithProviders(<AppConnectPage />, { initialRoute: '/connect/app' });
    const approve = await screen.findByRole('button', { name: 'Approve' });
    await waitFor(() => expect(approve).toBeEnabled());
    fireEvent.click(approve);
    await confirmMatchingSymbols();
    await waitFor(() => expect(mocks.approveConnectRequest).toHaveBeenCalledTimes(1));

    view.unmount();
    await act(async () => { resolveApproval(connectRequest); });

    expect(mocks.waitForRelayCompletion).not.toHaveBeenCalled();
  });

  it('uses the approved request snapshot for relay completion when the displayed request changes during approval', async () => {
    const request = structuredClone(connectRequest);
    const original = structuredClone(request);
    setPageUrl(DEEP_LINK_FRAGMENT);
    mocks.fetchConnectRequest.mockResolvedValue(request);
    mocks.approveConnectRequest.mockImplementation(async (_selectedDid: string, activeRequest: typeof request) => {
      const captured = structuredClone(activeRequest);
      activeRequest.state = 'changed-after-approval';
      activeRequest.reply.callbackUrl = 'https://other.example/callback';
      return captured;
    });
    renderWithProviders(<AppConnectPage />, { initialRoute: '/connect/app' });
    const approve = await screen.findByRole('button', { name: 'Approve' });
    await waitFor(() => expect(approve).toBeEnabled());
    fireEvent.click(approve);
    await confirmMatchingSymbols();
    await waitFor(() => expect(mocks.waitForRelayCompletion).toHaveBeenCalledWith(original));
    expect(mocks.waitForRelayCompletion.mock.calls[0][0]).not.toBe(request);
  });

  it('shows an error when the deep-link connect request cannot be fetched', async () => {
    setPageUrl(DEEP_LINK_FRAGMENT);
    mocks.fetchConnectRequest.mockRejectedValue(new Error('Request expired'));

    renderWithProviders(<AppConnectPage />, { initialRoute: '/connect/app' });

    expect(await screen.findByText('Request expired')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try Again' })).toBeInTheDocument();
  });

  it('leaves immediately while relay denial continues in the background', async () => {
    setPageUrl(DEEP_LINK_FRAGMENT);
    mocks.fetchConnectRequest.mockResolvedValue(connectRequest);
    mocks.denyConnectRequest.mockReturnValue(new Promise(() => {}));

    const view = renderWithProviders(<AppConnectPage />, { initialRoute: '/connect/app' });

    const deny = await screen.findByRole('button', { name: 'Deny' });
    fireEvent.click(deny);

    expect(mocks.denyConnectRequest).toHaveBeenCalledWith(
      'https://relay.example/connect/callback',
      'state-1',
    );
    expect(mocks.approveConnectRequest).not.toHaveBeenCalled();

    // The consumed deep-link ceremony is released synchronously even though
    // the relay never settles, so a later plain visit starts a fresh scan.
    view.unmount();
    renderWithProviders(<AppConnectPage />, { initialRoute: '/connect/app' });
    expect(await screen.findByText(/No camera found/i)).toBeInTheDocument();
  });

  it('defaults to 7 days even when the requester asks for longer', async () => {
    setPageUrl(DEEP_LINK_FRAGMENT);
    mocks.fetchConnectRequest.mockResolvedValue({
      ...connectRequest,
      requestedSessionTtlSeconds: 90 * 24 * 60 * 60,
    });

    renderWithProviders(<AppConnectPage />, { initialRoute: '/connect/app' });

    expect(await screen.findByText('Access lasts 7 days')).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: '7 days' })).toHaveAttribute('aria-checked', 'true');
    // Shorter and longer choices stay one tap away.
    expect(screen.getByRole('radio', { name: '1 hour' })).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByRole('radio', { name: '30 days' })).toHaveAttribute('aria-checked', 'false');
  });

  it('honors a shorter requested session lifetime during relay approval', async () => {
    const shortRequest = {
      ...connectRequest,
      requestedSessionTtlSeconds: 9 * 60,
    };
    setPageUrl(DEEP_LINK_FRAGMENT);
    mocks.fetchConnectRequest.mockResolvedValue(shortRequest);
    mocks.approveConnectRequest.mockImplementation(returnApprovedRequest);

    renderWithProviders(<AppConnectPage />, { initialRoute: '/connect/app' });

    expect(await screen.findByText('Access lasts 9 minutes')).toBeInTheDocument();
    expect(screen.queryByLabelText('Access duration')).not.toBeInTheDocument();
    const approve = screen.getByRole('button', { name: 'Approve' });
    await waitFor(() => expect(approve).toBeEnabled());
    fireEvent.click(approve);
    await confirmMatchingSymbols();

    await waitFor(() => expect(mocks.approveConnectRequest).toHaveBeenCalledWith(
      'did:dht:alice',
      shortRequest,
      HANDSHAKE_KEY,
      9 * 60,
      mocks.agent,
      [],
      expect.objectContaining({ onProgress: expect.any(Function) }),
    ));
  });

  it.each([
    ['7 days', 7 * 24 * 60 * 60],
    ['30 days', 30 * 24 * 60 * 60],
  ])('passes the wallet-selected %s duration to relay approval', async (label, seconds) => {
    setPageUrl(DEEP_LINK_FRAGMENT);
    mocks.fetchConnectRequest.mockResolvedValue(connectRequest);
    mocks.approveConnectRequest.mockImplementation(returnApprovedRequest);

    renderWithProviders(<AppConnectPage />, { initialRoute: '/connect/app' });

    fireEvent.click(within(await screen.findByRole('radiogroup', { name: 'Access duration' }))
      .getByRole('radio', { name: label }));
    expect(screen.getByText(`Access lasts ${label}`)).toBeInTheDocument();
    const approve = screen.getByRole('button', { name: 'Approve' });
    await waitFor(() => expect(approve).toBeEnabled());
    fireEvent.click(approve);
    await confirmMatchingSymbols();

    await waitFor(() => expect(mocks.approveConnectRequest).toHaveBeenCalledWith(
      'did:dht:alice',
      connectRequest,
      HANDSHAKE_KEY,
      seconds,
      mocks.agent,
      [],
      expect.objectContaining({ onProgress: expect.any(Function) }),
    ));
  });

  it('shows new access in a relay "refresh" for modules the delegate never had', async () => {
    const bills = 'https://example.com/modules/bills';
    const refreshRequest = {
      ...connectRequest,
      appName: 'Briand',
      requestType: 'refresh',
      permissionRequests: [
        ...connectRequest.permissionRequests,
        {
          moduleDefinition: { module: bills, published: false, types: { bill: {} }, structure: { bill: {} } },
          permissionScopes: [{ interface: 'Records', method: 'Read', module: bills }],
        },
      ],
    };
    mocks.identities = [{ did: { uri: 'did:dht:bob' }, metadata: { name: 'Bob' } }];
    mocks.allPermissions = [{
      ownerDid        : 'did:dht:bob',
      permissions     : [existingSessionGrant('did:dht:bob', connectRequest.delegateDid)],
      revokedGrantIds : [],
    }];
    mocks.fetchConnectRequest.mockResolvedValue(refreshRequest);
    setPageUrl(DEEP_LINK_FRAGMENT);

    renderWithProviders(<AppConnectPage />, { initialRoute: '/connect/app' });

    expect(await screen.findByRole('button', { name: 'Allow access' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Renew access' })).not.toBeInTheDocument();
    expect(screen.getByText(/wants to add Bills and renew its existing access/)).toBeInTheDocument();
    expect(within(screen.getByRole('region', { name: 'New access' })).getByRole('listitem', { name: 'Bills' })).toBeInTheDocument();
    expect(within(screen.getByRole('region', { name: 'Renewing existing access' })).getByRole('listitem', { name: 'Wireguard Mesh' }))
      .toBeInTheDocument();
  });

  it('renews a fully revoked session with the exact delegate owner', async () => {
    const refreshRequest = {
      ...connectRequest,
      requestType: 'refresh',
    };
    mocks.identities = [
      { did: { uri: 'did:dht:alice' }, metadata: { name: 'Alice' } },
      { did: { uri: 'did:dht:bob' }, metadata: { name: 'Bob' } },
    ];
    mocks.allPermissions = [
      { ownerDid: 'did:dht:alice', permissions: [], revokedGrantIds: [] },
      {
        ownerDid        : 'did:dht:bob',
        permissions     : [existingSessionGrant('did:dht:bob', connectRequest.delegateDid)],
        revokedGrantIds : ['grant-did:dht:bob'],
      },
    ];
    mocks.fetchConnectRequest.mockResolvedValue(refreshRequest);
    mocks.approveConnectRequest.mockImplementation(returnApprovedRequest);
    setPageUrl(DEEP_LINK_FRAGMENT);

    renderWithProviders(<AppConnectPage />, { initialRoute: '/connect/app' });

    const renew = await screen.findByRole('button', { name: 'Renew access' });
    expect(within(screen.getByRole('region', { name: 'Renewing as' })).getByText('Bob')).toBeInTheDocument();
    expect(screen.getByText('Revoked')).toBeVisible();
    expect(screen.getByText('Previous access was revoked.')).toBeVisible();
    expect(screen.queryByLabelText('Approve as profile')).not.toBeInTheDocument();
    expect(screen.getByRole('listitem', { name: 'Wireguard Mesh' })).toBeVisible();
    await waitFor(() => expect(renew).toBeEnabled());
    fireEvent.click(renew);
    await confirmMatchingSymbols();

    await waitFor(() => {
      expect(mocks.approveConnectRequest).toHaveBeenCalledWith(
        'did:dht:bob',
        refreshRequest,
        HANDSHAKE_KEY,
        DEFAULT_APPROVAL_SECONDS,
        mocks.agent,
        [],
        expect.objectContaining({ onProgress: expect.any(Function) }),
      );
    });
  });

  it('blocks relay renewal when the request names a different previous profile', async () => {
    const refreshRequest = {
      ...connectRequest,
      requestType         : 'refresh',
      expectedProviderDid : 'did:dht:bob',
    };
    mocks.allPermissions = [{
      ownerDid        : 'did:dht:alice',
      permissions     : [existingSessionGrant('did:dht:alice', connectRequest.delegateDid)],
      revokedGrantIds : [],
    }];
    mocks.fetchConnectRequest.mockResolvedValue(refreshRequest);
    setPageUrl(DEEP_LINK_FRAGMENT);

    renderWithProviders(<AppConnectPage />, { initialRoute: '/connect/app' });

    expect(await screen.findByText('Connection cannot be renewed')).toBeInTheDocument();
    expect(screen.getByText(/names a different profile than the one/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Renew access' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument();
    expect(mocks.approveConnectRequest).not.toHaveBeenCalled();
  });

  it('shows a lookup notice while the previous session is being checked', async () => {
    mocks.fetchConnectRequest.mockResolvedValue({
      ...connectRequest,
      requestType: 'refresh',
    });
    mocks.allPermissionsPending = true;
    setPageUrl(DEEP_LINK_FRAGMENT);

    renderWithProviders(<AppConnectPage />, { initialRoute: '/connect/app' });

    expect(await screen.findByText(/Checking the previous connection/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Renew access' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Approve as profile')).not.toBeInTheDocument();
    expect(mocks.approveConnectRequest).not.toHaveBeenCalled();
  });

  it.each([
    ['error', true, /could not verify the previous connection/i],
    ['not found', false, /does not exist in this wallet/i],
  ])('fails closed when refresh session lookup is %s', async (_label, error, message) => {
    mocks.fetchConnectRequest.mockResolvedValue({
      ...connectRequest,
      requestType: 'refresh',
    });
    mocks.allPermissionsError = error;
    setPageUrl(DEEP_LINK_FRAGMENT);

    renderWithProviders(<AppConnectPage />, { initialRoute: '/connect/app' });

    expect(await screen.findByText('Connection cannot be renewed')).toBeInTheDocument();
    expect(screen.getByText(message)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Renew access' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Approve as profile')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument();
    expect(mocks.approveConnectRequest).not.toHaveBeenCalled();
  });

  it('fails closed instead of waiting forever when a refresh reaches a fresh wallet', async () => {
    mocks.authState.firstTime = true;
    useAuthStore.setState({
      initialized : true,
      firstTime   : true,
      agent       : null,
    });
    mocks.identities = [];
    mocks.identitiesPending = true;
    mocks.allPermissionsError = true;
    mocks.fetchConnectRequest.mockResolvedValue({
      ...connectRequest,
      requestType: 'refresh',
    });
    setPageUrl(DEEP_LINK_FRAGMENT);

    renderWithProviders(<AppConnectPage />, { initialRoute: '/connect/app' });

    expect(await screen.findByText(/could not verify the previous connection/i)).toBeInTheDocument();
    expect(screen.queryByText(/Checking the previous connection/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Renew access' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument();
    expect(screen.queryByText(/we'll make one/i)).not.toBeInTheDocument();
  });

  it('rejects an invalid relay session lifetime before approval', async () => {
    setPageUrl(DEEP_LINK_FRAGMENT);
    mocks.fetchConnectRequest.mockResolvedValue({
      ...connectRequest,
      requestedSessionTtlSeconds: 0.5,
    });

    renderWithProviders(<AppConnectPage />, { initialRoute: '/connect/app' });

    expect(await screen.findByText(/invalid session lifetime/i)).toBeInTheDocument();
    expect(mocks.approveConnectRequest).not.toHaveBeenCalled();
  });

  it('rejects an invalid supplied delegate before module setup', async () => {
    setPageUrl(DEEP_LINK_FRAGMENT);
    mocks.fetchConnectRequest.mockResolvedValue({
      ...connectRequest,
      delegateDid: ' did:jwk:delegate',
    });

    renderWithProviders(<AppConnectPage />, { initialRoute: '/connect/app' });

    expect(await screen.findByText(/invalid delegate DID/i)).toBeInTheDocument();
    expect(mocks.approveConnectRequest).not.toHaveBeenCalled();
  });

  it('blocks approval when no identity uses a requester-supported DID method', async () => {
    setPageUrl(DEEP_LINK_FRAGMENT);
    mocks.fetchConnectRequest.mockResolvedValue({
      ...connectRequest,
      supportedDidMethods: ['did:jwk'],
    });

    renderWithProviders(<AppConnectPage />, { initialRoute: '/connect/app' });

    expect(await screen.findByText(/None of your profiles are supported/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled();
    expect(mocks.approveConnectRequest).not.toHaveBeenCalled();
  });

  it('blocks approval when module verification finds a conflict', async () => {
    setPageUrl(DEEP_LINK_FRAGMENT);
    mocks.fetchConnectRequest.mockResolvedValue(connectRequest);
    mocks.queryModuleSetupStatus.mockResolvedValue('conflict');

    renderWithProviders(<AppConnectPage />, { initialRoute: '/connect/app' });

    const approve = await screen.findByRole('button', { name: 'Approve' });
    expect(await screen.findByText('Module setup conflict')).toBeInTheDocument();
    expect(approve).toBeDisabled();
    expect(mocks.approveConnectRequest).not.toHaveBeenCalled();
  });

  it('replaces an overridable module only after opt-in, confirmation, and SAS verification', async () => {
    setPageUrl(DEEP_LINK_FRAGMENT);
    mocks.fetchConnectRequest.mockResolvedValue(connectRequest);
    mocks.queryModuleSetupStatus.mockResolvedValue('override');
    mocks.approveConnectRequest.mockImplementation(returnApprovedRequest);

    renderWithProviders(<AppConnectPage />, { initialRoute: '/connect/app' });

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
    await confirmMatchingSymbols();

    // Confirmation hands only the approved module URI to the agent ceremony.
    await waitFor(() => expect(mocks.approveConnectRequest).toHaveBeenCalledTimes(1));
    expect(mocks.approveConnectRequest).toHaveBeenCalledWith(
      'did:dht:alice',
      connectRequest,
      HANDSHAKE_KEY,
      expect.any(Number),
      mocks.agent,
      [connectRequest.permissionRequests[0].moduleDefinition.module],
      expect.objectContaining({ onProgress: expect.any(Function) }),
    );
    expect(await screen.findByText('Connected!')).toBeInTheDocument();
  });

  it('prepares an identical requested module only once', async () => {
    setPageUrl(DEEP_LINK_FRAGMENT);
    mocks.fetchConnectRequest.mockResolvedValue({
      ...connectRequest,
      permissionRequests: [
        connectRequest.permissionRequests[0],
        {
          ...connectRequest.permissionRequests[0],
          permissionScopes: [{
            interface : 'Records',
            method    : 'Write',
            module  : connectRequest.permissionRequests[0].moduleDefinition.module,
          }],
        },
      ],
    });
    mocks.approveConnectRequest.mockImplementation(returnApprovedRequest);

    renderWithProviders(<AppConnectPage />, { initialRoute: '/connect/app' });
    const approve = await screen.findByRole('button', { name: 'Approve' });
    await waitFor(() => expect(approve).toBeEnabled());
    fireEvent.click(approve);
    await confirmMatchingSymbols();

    await waitFor(() => expect(mocks.approveConnectRequest).toHaveBeenCalledTimes(1));
  });

  it('rejects mismatched permission scopes before module setup', async () => {
    setPageUrl(DEEP_LINK_FRAGMENT);
    mocks.fetchConnectRequest.mockResolvedValue({
      ...connectRequest,
      permissionRequests: [{
        ...connectRequest.permissionRequests[0],
        permissionScopes: [{
          interface : 'Records',
          method    : 'Read',
          module  : 'https://evil.example/module',
        }],
      }],
    });

    renderWithProviders(<AppConnectPage />, { initialRoute: '/connect/app' });
    expect(await screen.findByText(/permission scopes must match/i)).toBeInTheDocument();
    expect(mocks.approveConnectRequest).not.toHaveBeenCalled();
  });

  it('adopts the ceremony after a remount instead of falling back to the scanner', async () => {
    // The fragment is stripped on first parse and the relay pointer is
    // single-use, so a remount (e.g. AuthGate re-branching while inline
    // onboarding flips the auth store) must restore the fetched request —
    // never show the scanner or refetch the consumed pointer.
    setPageUrl(DEEP_LINK_FRAGMENT);
    mocks.fetchConnectRequest.mockResolvedValue(connectRequest);

    const view = renderWithProviders(<AppConnectPage />, {
      initialRoute: `/connect/app${DEEP_LINK_FRAGMENT}`,
    });
    expect(await screen.findByRole('button', { name: 'Approve' })).toBeInTheDocument();
    expect(window.location.hash).toBe('');
    view.unmount();

    // Remount with the fragment long gone.
    renderWithProviders(<AppConnectPage />, { initialRoute: '/connect/app' });

    expect(await screen.findByRole('button', { name: 'Approve' })).toBeInTheDocument();
    expect(screen.queryByText(/No camera found/i)).not.toBeInTheDocument();
    expect(mocks.fetchConnectRequest).toHaveBeenCalledTimes(1);
    expect(mocks.scannerHasCamera).not.toHaveBeenCalled();
  });

  it('adopts a session primed at boot, before the page ever mounts', async () => {
    // Returning-but-locked wallets sit on the unlock screen between the QR
    // scan and this page mounting. main.tsx primes the deep-link fetch at
    // boot so the single-use relay pointer is dereferenced immediately; the
    // page must adopt that session (fragment long gone) without refetching.
    setPageUrl(DEEP_LINK_FRAGMENT);
    mocks.fetchConnectRequest.mockResolvedValue(connectRequest);

    primeConnectDeepLink();
    expect(window.location.hash).toBe('');
    expect(mocks.fetchConnectRequest).toHaveBeenCalledTimes(1);

    renderWithProviders(<AppConnectPage />, { initialRoute: '/connect/app' });

    expect(await screen.findByRole('button', { name: 'Approve' })).toBeInTheDocument();
    expect(mocks.fetchConnectRequest).toHaveBeenCalledTimes(1);
    expect(mocks.scannerHasCamera).not.toHaveBeenCalled();
  });

  it('adopts a still-loading ceremony after a remount', async () => {
    setPageUrl(DEEP_LINK_FRAGMENT);
    let resolveFetch: (value: typeof connectRequest) => void = () => undefined;
    mocks.fetchConnectRequest.mockImplementation(
      () => new Promise((resolve) => { resolveFetch = resolve; }),
    );

    const view = renderWithProviders(<AppConnectPage />, {
      initialRoute: `/connect/app${DEEP_LINK_FRAGMENT}`,
    });
    expect(await screen.findByText(/Fetching connection request/i)).toBeInTheDocument();
    view.unmount();

    // Remount while the fetch is still in flight — the new instance waits
    // on the same promise and lands on the consent UI when it settles.
    renderWithProviders(<AppConnectPage />, { initialRoute: '/connect/app' });
    expect(await screen.findByText(/Fetching connection request/i)).toBeInTheDocument();

    resolveFetch(connectRequest);
    expect(await screen.findByRole('button', { name: 'Approve' })).toBeInTheDocument();
    expect(mocks.fetchConnectRequest).toHaveBeenCalledTimes(1);
  });

  it('releases the ceremony when the user denies, so the scanner returns', async () => {
    setPageUrl(DEEP_LINK_FRAGMENT);
    mocks.fetchConnectRequest.mockResolvedValue(connectRequest);
    mocks.denyConnectRequest.mockResolvedValue(undefined);

    const view = renderWithProviders(<AppConnectPage />, {
      initialRoute: `/connect/app${DEEP_LINK_FRAGMENT}`,
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Deny' }));
    await waitFor(() => expect(mocks.denyConnectRequest).toHaveBeenCalled());
    view.unmount();

    // A later plain visit is a fresh scan, not a stale ceremony.
    renderWithProviders(<AppConnectPage />, { initialRoute: '/connect/app' });
    expect(await screen.findByText(/No camera found/i)).toBeInTheDocument();
  });

  describe('deep-link arrival with no wallet (relay-path onboarding)', () => {
    let defaultFetchSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      defaultFetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
        new Response(JSON.stringify({ registrationRequirements: [] }), { status: 200 }),
      );
      mocks.createPasskeyVault.mockImplementation(
        async (activate) => activate('wrapped-vault-password'),
      );
      mocks.authState.firstTime = true;
      useAuthStore.setState({
        initialized: true,
        firstTime: true,
        agent: null,
      });
      mocks.fetchConnectRequest.mockResolvedValue(connectRequest);
      mocks.approveConnectRequest.mockImplementation(returnApprovedRequest);
      // connect() unlocks the vault: reflect that in the store so the
      // approve flow finds the live agent right after onboarding.
      mocks.connectVault.mockImplementation(async () => {
        useAuthStore.setState({ agent: mocks.agent as never, firstTime: false });
        return 'recovery phrase words';
      });
      mocks.autoCreateIdentity.mockResolvedValue({ did: { uri: 'did:dht:fresh' } });
    });

    afterEach(() => {
      defaultFetchSpy.mockRestore();
    });

    it('offers create-wallet-and-connect and requires SAS verification before approving with the new profile', async () => {
      setPageUrl(DEEP_LINK_FRAGMENT);
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      // Simulate AuthGate caching [] right when the vault unlocks before autoCreateIdentity finishes.
      queryClient.setQueryData(queryKeys.identities.all, []);
      const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
      renderWithProviders(<AppConnectPage standalone />, {
        initialRoute: `/connect/app${DEEP_LINK_FRAGMENT}`,
        queryClient,
      });

      const create = await screen.findByRole('button', { name: /create wallet & connect/i });
      expect(screen.getByText(/No wallet here yet/)).toBeInTheDocument();
      // The approve-as selector is replaced by the onboarding explainer.
      expect(screen.queryByLabelText('Approve as profile')).not.toBeInTheDocument();

      fireEvent.click(create);

      expect(await screen.findByRole('heading', { name: 'Match the 3 symbols' })).toBeInTheDocument();
      expect(mocks.approveConnectRequest).not.toHaveBeenCalled();

      await confirmMatchingSymbols();

      await waitFor(() => {
        expect(mocks.approveConnectRequest).toHaveBeenCalledWith(
          'did:dht:fresh',
          connectRequest,
          HANDSHAKE_KEY,
          DEFAULT_APPROVAL_SECONDS,
          mocks.agent,
          [],
          expect.objectContaining({ onProgress: expect.any(Function) }),
        );
      });
      expect(queryClient.getQueryData(queryKeys.identities.all)).toEqual([
        { did: { uri: 'did:dht:fresh' } },
      ]);
      expect(mocks.connectVault).toHaveBeenCalledWith('wrapped-vault-password', ['https://dwn.example']);
      expect(mocks.autoCreateIdentity).toHaveBeenCalledWith(
        mocks.agent,
        ['https://dwn.example'],
        expect.objectContaining({ serverInfoByEndpoint: { 'https://dwn.example': { registrationRequirements: [] } } }),
      );
      expect(mocks.createPasskeyVault).toHaveBeenCalledWith(expect.any(Function));
      expect(mocks.createPasskeyVault.mock.invocationCallOrder[0])
        .toBeLessThan(mocks.approveConnectRequest.mock.invocationCallOrder[0]);

      expect(await screen.findByText('Connected!')).toBeInTheDocument();
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.identities.permissions('did:dht:fresh') });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.identities.permissionHistory('did:dht:fresh') });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.identities.modules('did:dht:fresh') });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.identities.activity('did:dht:fresh') });
    });

    it('threads edited Network options through vault creation, agent registration, and identity creation', async () => {
      setPageUrl(DEEP_LINK_FRAGMENT);
      const agentWithRegistration = {
        ...mocks.agent,
        agentDid: { uri: 'did:dht:agent' },
        rpc: { getServerInfo: vi.fn() },
        sync: { refreshIdentityRouting: vi.fn(async () => {}) },
      };
      mocks.connectVault.mockImplementation(async () => {
        useAuthStore.setState({ agent: agentWithRegistration as never, firstTime: false });
        return 'recovery phrase words';
      });
      mocks.ensureRegistrationForDids.mockResolvedValue(undefined);
      vi.stubEnv('VITE_WALLET_ENV', 'dev');
      try {
        renderWithProviders(<AppConnectPage standalone />, {
          initialRoute: `/connect/app${DEEP_LINK_FRAGMENT}`,
        });

        const create = await screen.findByRole('button', { name: /create wallet & connect/i });
        expect(screen.getByText(/ephemeral and may be wiped/i)).toBeInTheDocument();

        const toggle = screen.getByRole('button', { name: /network options/i });
        expect(toggle).toHaveAttribute('aria-expanded', 'false');
        fireEvent.click(toggle);

        const input = screen.getByLabelText('DWN endpoint 1');
        fireEvent.change(input, { target: { value: 'http://remote.invalid' } });
        expect(create).toBeDisabled();

        fireEvent.change(input, { target: { value: 'https://dev.dwn.enbox.id/' } });
        await waitFor(() => expect(create).toBeEnabled());
        fireEvent.click(create);

        expect(await screen.findByRole('heading', { name: 'Match the 3 symbols' })).toBeInTheDocument();
        expect(mocks.connectVault).toHaveBeenCalledWith(
          'wrapped-vault-password',
          ['https://dev.dwn.enbox.id'],
        );
        expect(mocks.ensureRegistrationForDids).toHaveBeenCalledWith(
          agentWithRegistration,
          ['https://dev.dwn.enbox.id'],
          ['did:dht:agent'],
          expect.objectContaining({ serverInfoByEndpoint: { 'https://dev.dwn.enbox.id': { registrationRequirements: [] } } }),
        );
        expect(mocks.autoCreateIdentity).toHaveBeenCalledWith(
          agentWithRegistration,
          ['https://dev.dwn.enbox.id'],
          expect.objectContaining({ serverInfoByEndpoint: { 'https://dev.dwn.enbox.id': { registrationRequirements: [] } } }),
        );
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('leaves Authorizing with an error if the wallet locks before approval begins', async () => {
      mocks.autoCreateIdentity.mockImplementation(async () => {
        useAuthStore.setState({ agent: null });
        return { did: { uri: 'did:dht:fresh' } };
      });
      setPageUrl(DEEP_LINK_FRAGMENT);
      renderWithProviders(<AppConnectPage />, { initialRoute: `/connect/app${DEEP_LINK_FRAGMENT}` });

      fireEvent.click(await screen.findByRole('button', { name: /create wallet & connect/i }));

      expect(await screen.findByRole('alert')).toHaveTextContent(
        'The wallet locked before authorization could begin. Unlock it and try again.',
      );
      expect(mocks.approveConnectRequest).not.toHaveBeenCalled();
      expect(screen.queryByText('Authorizing...')).not.toBeInTheDocument();
    });

    it('does not offer onboarding when the requester rejects did:dht', async () => {
      mocks.fetchConnectRequest.mockResolvedValue({
        ...connectRequest,
        supportedDidMethods: ['did:jwk'],
      });
      setPageUrl(DEEP_LINK_FRAGMENT);
      renderWithProviders(<AppConnectPage />, { initialRoute: `/connect/app${DEEP_LINK_FRAGMENT}` });

      await screen.findByText(/None of your profiles are supported/i);
      expect(screen.queryByRole('button', { name: /create wallet & connect/i })).not.toBeInTheDocument();
    });

    it('auto-claims 4-token typed DWN ?st= handoff on QR onboarding (registering ownerDid 1 GiB + agentDid 50 MiB on East & West) without manual invite entry', async () => {
      defaultFetchSpy.mockRestore();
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
      const onboardingAgent = {
        ...mocks.agent,
        agentDid: { uri: 'did:dht:agent-new' },
        rpc: { getServerInfo: vi.fn() },
        sync: { refreshIdentityRouting: vi.fn(async () => {}) },
      };
      mocks.connectVault.mockImplementation(async () => {
        useAuthStore.setState({ agent: onboardingAgent as never, firstTime: false });
        return 'recovery phrase words';
      });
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

      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const url = String(input);
        if (url === 'https://cf-east.dwn.enbox.id/info' || url === 'https://cf-west.dwn.enbox.id/info') {
          const aud = url.includes('west') ? 'dwn-cf-west' : 'dwn-cf-east';
          return new Response(
            JSON.stringify({
              registrationRequirements: ['blind-token-v1'],
              blindToken: {
                audience: aud,
                issuerUrls: ['https://mint.enbox.id'],
                units: [
                  { unit: 'storage-1gb-1yr', bytes: 1024 ** 3, durationSeconds: 31_536_000 },
                  { unit: 'storage-50mb-1yr', bytes: 50 * 1024 * 1024, durationSeconds: 31_536_000 },
                ],
              },
            }),
            { status: 200 },
          );
        }
        if (url === 'https://private-api.briand.app/api/onboarding/storage-handoff/handoffToken123456' && (!init?.method || init.method === 'GET')) {
          return new Response(
            JSON.stringify({
              available: true,
              claimed: false,
              mintUrl: 'https://mint.enbox.id',
              tokenCount: 4,
              grants: sample4Grants,
              storageSummary: '1 GiB + 50 MiB sync per node (1 year)',
              expiresAt: '2026-12-01T00:00:00.000Z',
            }),
            { status: 200 },
          );
        }
        if (url === 'https://private-api.briand.app/api/onboarding/storage-handoff/handoffToken123456/claim' && init?.method === 'POST') {
          return new Response(
            JSON.stringify({
              mintUrl: 'https://mint.enbox.id',
              tokens: sample4Tokens,
            }),
            { status: 200 },
          );
        }
        if (url === 'https://private-api.briand.app/api/onboarding/storage-handoff/handoffToken123456/confirm' && init?.method === 'POST') {
          return new Response(JSON.stringify({ ok: true, confirmed: true }), { status: 200 });
        }
        return new Response('Not found', { status: 404 });
      });

      mocks.importDwnStorageTokens.mockResolvedValue({ addedCount: 4, addedByAudience: {}, summary: {} });
      try {
        setPageUrl(`?st=handoffToken123456${DEEP_LINK_FRAGMENT}`);
        renderWithProviders(<AppConnectPage />, {
          initialRoute: `/connect/app?st=handoffToken123456${DEEP_LINK_FRAGMENT}`,
        });

        expect(await screen.findByText('Starter cloud storage ready')).toBeInTheDocument();
        expect(screen.getByText('1 GiB/yr')).toBeInTheDocument();
        expect(screen.getByText(/1 GiB \+ 50 MiB sync per node \(1 year\)/i)).toBeInTheDocument();
        expect(window.location.search).toBe('');
        expect(screen.queryByPlaceholderText(/ENBOX-/i)).not.toBeInTheDocument();

        fireEvent.click(screen.getByRole('button', { name: /create wallet & connect/i }));

        await waitFor(() => {
          expect(mocks.importDwnStorageTokens).toHaveBeenCalledWith(onboardingAgent, expect.objectContaining({
            tokens: sample4Tokens,
            mintUrl: 'https://mint.enbox.id',
          }));
        });
        expect(mocks.ensureRegistrationForDids).toHaveBeenCalledWith(
          onboardingAgent,
          ['https://cf-east.dwn.enbox.id', 'https://cf-west.dwn.enbox.id'],
          ['did:dht:agent-new'],
          expect.objectContaining({ preferredStorageUnit: 'storage-50mb-1yr', strictStorageUnit: true }),
        );
        expect(mocks.autoCreateIdentity).toHaveBeenCalledWith(
          onboardingAgent,
          ['https://cf-east.dwn.enbox.id', 'https://cf-west.dwn.enbox.id'],
          expect.anything(),
        );
        expect(await screen.findByRole('heading', { name: 'Match the 3 symbols' })).toBeInTheDocument();
        await confirmMatchingSymbols();
        expect(await screen.findByText('Connected!')).toBeInTheDocument();
      } finally {
        mocks.dwnEndpoints = ['https://dwn.example'];
        fetchSpy.mockRestore();
      }
    });

    it('claims ?st= handoff on an existing unlocked wallet and applies East & West leases when approving', async () => {
      defaultFetchSpy.mockRestore();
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
      mocks.authState.firstTime = false;
      mocks.identities = [{ did: { uri: 'did:dht:alice' }, metadata: { name: 'Alice' } }];
      const existingAgent = {
        ...mocks.agent,
        agentDid: { uri: 'did:dht:agent-existing' },
        identity: { getDwnEndpoints: vi.fn(async () => ['https://cf-east.dwn.enbox.id', 'https://cf-west.dwn.enbox.id']) },
        sync: { refreshIdentityRouting: vi.fn(async () => {}) },
      };
      useAuthStore.setState({ initialized: true, firstTime: false, agent: existingAgent as never });
      mocks.importDwnStorageTokens.mockReset();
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
      mocks.redeemStorageTokenForDid.mockImplementation(async (_agent, params) => ({
        registration: { success: true },
        unit: params.preferredUnit ?? 'storage-1gb-1yr',
        grantedBytes: params.preferredUnit === 'storage-50mb-1yr' ? 50 * 1024 * 1024 : 1024 ** 3,
        durationSeconds: 31_536_000,
      }));

      let confirmCalled = false;
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const url = String(input);
        if (url === 'https://private-api.briand.app/api/onboarding/storage-handoff/existingHandoff1234' && (!init?.method || init.method === 'GET')) {
          return new Response(
            JSON.stringify({
              available: true,
              claimed: false,
              mintUrl: 'https://mint.enbox.id',
              tokenCount: 4,
              grants: sample4Grants,
              expiresAt: '2026-12-01T00:00:00.000Z',
            }),
            { status: 200 },
          );
        }
        if (url === 'https://private-api.briand.app/api/onboarding/storage-handoff/existingHandoff1234/claim' && init?.method === 'POST') {
          return new Response(
            JSON.stringify({ mintUrl: 'https://mint.enbox.id', tokens: sample4Tokens }),
            { status: 200 },
          );
        }
        if (url === 'https://private-api.briand.app/api/onboarding/storage-handoff/existingHandoff1234/confirm' && init?.method === 'POST') {
          confirmCalled = true;
          return new Response(JSON.stringify({ ok: true, confirmed: true }), { status: 200 });
        }
        if (url === 'https://cf-east.dwn.enbox.id/info' || url === 'https://cf-west.dwn.enbox.id/info') {
          const aud = url.includes('west') ? 'dwn-cf-west' : 'dwn-cf-east';
          return new Response(
            JSON.stringify({
              registrationRequirements: ['blind-token-v1'],
              blindToken: {
                audience: aud,
                issuerUrls: ['https://mint.enbox.id'],
                units: [
                  { unit: 'storage-1gb-1yr', bytes: 1024 ** 3, durationSeconds: 31_536_000 },
                  { unit: 'storage-50mb-1yr', bytes: 50 * 1024 * 1024, durationSeconds: 31_536_000 },
                ],
              },
            }),
            { status: 200 },
          );
        }
        return new Response('Not found', { status: 404 });
      });

      try {
        setPageUrl(`?st=existingHandoff1234${DEEP_LINK_FRAGMENT}`);
        renderWithProviders(<AppConnectPage />, {
          initialRoute: `/connect/app?st=existingHandoff1234${DEEP_LINK_FRAGMENT}`,
        });

        expect(await screen.findByText('Cloud storage ready to add')).toBeInTheDocument();
        expect(screen.getByText('1 GiB/yr')).toBeInTheDocument();

        fireEvent.click(screen.getByRole('button', { name: /approve/i }));
        expect(await screen.findByRole('heading', { name: 'Match the 3 symbols' })).toBeInTheDocument();
        await confirmMatchingSymbols();

        await waitFor(() => {
          expect(mocks.importDwnStorageTokens).toHaveBeenCalledWith(existingAgent, expect.objectContaining({
            mintUrl: 'https://mint.enbox.id',
            tokens: sample4Tokens,
          }));
        });
        expect(confirmCalled).toBe(true);
        expect(mocks.redeemStorageTokenForDid).toHaveBeenCalledWith(existingAgent, expect.objectContaining({
          did: 'did:dht:alice',
          endpoint: 'https://cf-east.dwn.enbox.id',
          preferredUnit: 'storage-1gb-1yr',
          strictUnit: true,
        }));
        expect(mocks.redeemStorageTokenForDid).toHaveBeenCalledWith(existingAgent, expect.objectContaining({
          did: 'did:dht:alice',
          endpoint: 'https://cf-west.dwn.enbox.id',
          preferredUnit: 'storage-1gb-1yr',
          strictUnit: true,
        }));
        expect(mocks.redeemStorageTokenForDid).toHaveBeenCalledWith(existingAgent, expect.objectContaining({
          did: 'did:dht:agent-existing',
          endpoint: 'https://cf-east.dwn.enbox.id',
          preferredUnit: 'storage-50mb-1yr',
          strictUnit: true,
        }));
        expect(await screen.findByText('Connected!')).toBeInTheDocument();
      } finally {
        fetchSpy.mockRestore();
      }
    });

    it('on existing-wallet ?st= connect, failed vault save does NOT call /confirm, blocks approval, keeps handoff retryable, and reconnect succeeds', async () => {
      defaultFetchSpy.mockRestore();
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
      const redirectRequest = {
        ...connectRequest,
        delegateDid: undefined,
        reply: {
          mode: 'redirect' as const,
          callbackUrl: 'https://relay.example/connect/callback',
          redirectUri: 'https://app.example/callback',
        },
      };
      mocks.fetchConnectRequest.mockResolvedValue(redirectRequest);
      mocks.approveRedirectConnectRequest.mockResolvedValue({
        request: redirectRequest,
        returnUrl: 'https://app.example/callback#response=ok',
      });
      mocks.authState.firstTime = false;
      mocks.identities = [{ did: { uri: 'did:dht:alice' }, metadata: { name: 'Alice' } }];
      const existingAgent = {
        ...mocks.agent,
        agentDid: { uri: 'did:dht:agent-existing' },
        identity: { getDwnEndpoints: vi.fn(async () => ['https://cf-east.dwn.enbox.id', 'https://cf-west.dwn.enbox.id']) },
        sync: { refreshIdentityRouting: vi.fn(async () => {}) },
      };
      useAuthStore.setState({ initialized: true, firstTime: false, agent: existingAgent as never });

      const events: string[] = [];
      let confirmCount = 0;
      mocks.importDwnStorageTokens.mockReset();
      mocks.importDwnStorageTokens
        .mockImplementationOnce(async () => {
          events.push('import:fail');
          throw new Error('Encrypted vault write error');
        })
        .mockImplementationOnce(async () => {
          events.push('import:ok');
          return { addedCount: 4, addedByAudience: {}, summary: {} };
        });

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

      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const url = String(input);
        if (url === 'https://private-api.briand.app/api/onboarding/storage-handoff/retryVault123456' && (!init?.method || init.method === 'GET')) {
          return new Response(
            JSON.stringify({
              available: true,
              claimed: confirmCount > 0,
              mintUrl: 'https://mint.enbox.id',
              tokenCount: 4,
              grants: sample4Grants,
              expiresAt: '2026-12-01T00:00:00.000Z',
            }),
            { status: 200 },
          );
        }
        if (url === 'https://private-api.briand.app/api/onboarding/storage-handoff/retryVault123456/claim' && init?.method === 'POST') {
          if (confirmCount > 0) return new Response('already confirmed', { status: 404 });
          events.push('claim');
          return new Response(
            JSON.stringify({ mintUrl: 'https://mint.enbox.id', tokens: sample4Tokens }),
            { status: 200 },
          );
        }
        if (url === 'https://private-api.briand.app/api/onboarding/storage-handoff/retryVault123456/confirm' && init?.method === 'POST') {
          confirmCount += 1;
          events.push('confirm');
          return new Response(JSON.stringify({ ok: true, confirmed: true }), { status: 200 });
        }
        if (url === 'https://cf-east.dwn.enbox.id/info' || url === 'https://cf-west.dwn.enbox.id/info') {
          const aud = url.includes('west') ? 'dwn-cf-west' : 'dwn-cf-east';
          return new Response(
            JSON.stringify({
              registrationRequirements: ['blind-token-v1'],
              blindToken: {
                audience: aud,
                issuerUrls: ['https://mint.enbox.id'],
                units: [
                  { unit: 'storage-1gb-1yr', bytes: 1024 ** 3, durationSeconds: 31_536_000 },
                  { unit: 'storage-50mb-1yr', bytes: 50 * 1024 * 1024, durationSeconds: 31_536_000 },
                ],
              },
            }),
            { status: 200 },
          );
        }
        return new Response('Not found', { status: 404 });
      });

      try {
        setPageUrl(`?st=retryVault123456${DEEP_LINK_FRAGMENT}`);
        renderWithProviders(<AppConnectPage />, {
          initialRoute: `/connect/app?st=retryVault123456${DEEP_LINK_FRAGMENT}`,
        });

        expect(await screen.findByText('Cloud storage ready to add')).toBeInTheDocument();

        // Attempt 1: vault save fails -> /confirm NOT called, approval aborted, error surfaced, handoff intact.
        fireEvent.click(screen.getByRole('button', { name: /approve/i }));
        expect(await screen.findByRole('alert')).toHaveTextContent(/Encrypted vault write error/i);
        expect(confirmCount).toBe(0);
        expect(mocks.approveRedirectConnectRequest).not.toHaveBeenCalled();
        expect(screen.getByText('Cloud storage ready to add')).toBeInTheDocument();

        // Attempt 2: retry Approve -> vault save succeeds -> /confirm called strictly AFTER vault import -> connects!
        fireEvent.click(screen.getByRole('button', { name: /approve/i }));
        expect(await screen.findByText('Connected!')).toBeInTheDocument();
        expect(confirmCount).toBe(1);
        expect(events).toEqual(['claim', 'import:fail', 'claim', 'import:ok', 'confirm']);
        expect(mocks.approveRedirectConnectRequest).toHaveBeenCalledTimes(1);
      } finally {
        fetchSpy.mockRestore();
      }
    });

    it('on existing-wallet ?st= connect when West DWN fails after East succeeds, calls /confirm after vault import and surfaces incomplete registration warning', async () => {
      defaultFetchSpy.mockRestore();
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
      mocks.authState.firstTime = false;
      mocks.identities = [{ did: { uri: 'did:dht:alice' }, metadata: { name: 'Alice' } }];
      const existingAgent = {
        ...mocks.agent,
        agentDid: { uri: 'did:dht:agent-existing' },
        identity: { getDwnEndpoints: vi.fn(async () => ['https://cf-east.dwn.enbox.id', 'https://cf-west.dwn.enbox.id']) },
        sync: { refreshIdentityRouting: vi.fn(async () => {}) },
      };
      useAuthStore.setState({ initialized: true, firstTime: false, agent: existingAgent as never });
      mocks.importDwnStorageTokens.mockReset();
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
          throw new Error('West DWN unavailable');
        }
        return {
          registration: { success: true },
          unit: params.preferredUnit ?? 'storage-1gb-1yr',
          grantedBytes: params.preferredUnit === 'storage-50mb-1yr' ? 50 * 1024 * 1024 : 1024 ** 3,
          durationSeconds: 31_536_000,
        };
      });

      let confirmCount = 0;
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const url = String(input);
        if (url === 'https://private-api.briand.app/api/onboarding/storage-handoff/westFail12345678' && (!init?.method || init.method === 'GET')) {
          return new Response(
            JSON.stringify({
              available: true,
              claimed: false,
              mintUrl: 'https://mint.enbox.id',
              tokenCount: 4,
              grants: sample4Grants,
              expiresAt: '2026-12-01T00:00:00.000Z',
            }),
            { status: 200 },
          );
        }
        if (url === 'https://private-api.briand.app/api/onboarding/storage-handoff/westFail12345678/claim' && init?.method === 'POST') {
          return new Response(JSON.stringify({ mintUrl: 'https://mint.enbox.id', tokens: sample4Tokens }), { status: 200 });
        }
        if (url === 'https://private-api.briand.app/api/onboarding/storage-handoff/westFail12345678/confirm' && init?.method === 'POST') {
          confirmCount += 1;
          return new Response(JSON.stringify({ ok: true, confirmed: true }), { status: 200 });
        }
        if (url === 'https://cf-east.dwn.enbox.id/info' || url === 'https://cf-west.dwn.enbox.id/info') {
          const aud = url.includes('west') ? 'dwn-cf-west' : 'dwn-cf-east';
          return new Response(
            JSON.stringify({
              registrationRequirements: ['blind-token-v1'],
              blindToken: {
                audience: aud,
                issuerUrls: ['https://mint.enbox.id'],
                units: [
                  { unit: 'storage-1gb-1yr', bytes: 1024 ** 3, durationSeconds: 31_536_000 },
                  { unit: 'storage-50mb-1yr', bytes: 50 * 1024 * 1024, durationSeconds: 31_536_000 },
                ],
              },
            }),
            { status: 200 },
          );
        }
        return new Response('Not found', { status: 404 });
      });

      try {
        setPageUrl(`?st=westFail12345678${DEEP_LINK_FRAGMENT}`);
        renderWithProviders(<AppConnectPage />, {
          initialRoute: `/connect/app?st=westFail12345678${DEEP_LINK_FRAGMENT}`,
        });

        expect(await screen.findByText('Cloud storage ready to add')).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: /approve/i }));
        expect(await screen.findByRole('heading', { name: 'Match the 3 symbols' })).toBeInTheDocument();
        await confirmMatchingSymbols();

        expect(await screen.findByText('Connected!')).toBeInTheDocument();
        expect(confirmCount).toBe(1);
        expect(screen.getByRole('status')).toHaveTextContent(/cf-west\.dwn\.enbox\.id/);
        expect(screen.getByRole('status')).toHaveTextContent(/Settings → Storage/i);
      } finally {
        fetchSpy.mockRestore();
      }
    });

    it('on direct_post ?st= connect, failed vault save aborts approval without /confirm and fresh reconnect succeeds', async () => {
      defaultFetchSpy.mockRestore();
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
      mocks.authState.firstTime = false;
      mocks.identities = [{ did: { uri: 'did:dht:alice' }, metadata: { name: 'Alice' } }];
      const existingAgent = {
        ...mocks.agent,
        agentDid: { uri: 'did:dht:agent-existing' },
        identity: { getDwnEndpoints: vi.fn(async () => ['https://cf-east.dwn.enbox.id', 'https://cf-west.dwn.enbox.id']) },
        sync: { refreshIdentityRouting: vi.fn(async () => {}) },
      };
      useAuthStore.setState({ initialized: true, firstTime: false, agent: existingAgent as never });

      let confirmCount = 0;
      mocks.importDwnStorageTokens.mockReset();
      mocks.importDwnStorageTokens
        .mockRejectedValueOnce(new Error('Disk full'))
        .mockResolvedValueOnce({ addedCount: 4, addedByAudience: {}, summary: {} });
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

      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const url = String(input);
        if (url === 'https://private-api.briand.app/api/onboarding/storage-handoff/directPostRetry12' && (!init?.method || init.method === 'GET')) {
          return new Response(JSON.stringify({
            available: true,
            claimed: confirmCount > 0,
            mintUrl: 'https://mint.enbox.id',
            tokenCount: 4,
            grants: sample4Grants,
            expiresAt: '2026-12-01T00:00:00.000Z',
          }), { status: 200 });
        }
        if (url === 'https://private-api.briand.app/api/onboarding/storage-handoff/directPostRetry12/claim' && init?.method === 'POST') {
          if (confirmCount > 0) return new Response('already confirmed', { status: 404 });
          return new Response(JSON.stringify({ mintUrl: 'https://mint.enbox.id', tokens: sample4Tokens }), { status: 200 });
        }
        if (url === 'https://private-api.briand.app/api/onboarding/storage-handoff/directPostRetry12/confirm' && init?.method === 'POST') {
          confirmCount += 1;
          return new Response(JSON.stringify({ ok: true, confirmed: true }), { status: 200 });
        }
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
        // Attempt 1: vault save fails -> aborts without /confirm and without calling approveConnectRequest.
        setPageUrl(`?st=directPostRetry12${DEEP_LINK_FRAGMENT}`);
        const { unmount } = renderWithProviders(<AppConnectPage />, {
          initialRoute: `/connect/app?st=directPostRetry12${DEEP_LINK_FRAGMENT}`,
        });
        expect(await screen.findByText('Cloud storage ready to add')).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: /approve/i }));
        expect(await screen.findByRole('heading', { name: 'Match the 3 symbols' })).toBeInTheDocument();
        await confirmMatchingSymbols();

        expect(await screen.findByRole('alert')).toHaveTextContent(/Disk full/i);
        expect(confirmCount).toBe(0);
        expect(mocks.approveConnectRequest).not.toHaveBeenCalled();
        unmount();

        // Attempt 2: reconnect with the same unconfirmed ?st= handoff -> succeeds and calls /confirm.
        __resetDeepLinkSessionForTests();
        mocks.startRelayVerificationHandshake.mockResolvedValue(makeVerificationHandshake());
        setPageUrl(`?st=directPostRetry12${DEEP_LINK_FRAGMENT}`);
        renderWithProviders(<AppConnectPage />, {
          initialRoute: `/connect/app?st=directPostRetry12${DEEP_LINK_FRAGMENT}`,
        });
        expect(await screen.findByText('Cloud storage ready to add')).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: /approve/i }));
        expect(await screen.findByRole('heading', { name: 'Match the 3 symbols' })).toBeInTheDocument();
        await confirmMatchingSymbols();

        expect(await screen.findByText('Connected!')).toBeInTheDocument();
        expect(confirmCount).toBe(1);
        expect(mocks.approveConnectRequest).toHaveBeenCalledTimes(1);
      } finally {
        fetchSpy.mockRestore();
      }
    });

    it('hides "Nothing else to fill in." when an invite code or ToS acceptance is required and shows it when neither is needed', async () => {
      defaultFetchSpy.mockRestore();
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
          return new Response('Relay node Terms v1', { status: 200 });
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
        setPageUrl(DEEP_LINK_FRAGMENT);
        const view = renderWithProviders(<AppConnectPage />, { initialRoute: `/connect/app${DEEP_LINK_FRAGMENT}` });
        expect(await screen.findByText(/Nothing else to fill in\./i)).toBeInTheDocument();
        view.unmount();

        mode = 'invite';
        setPageUrl(DEEP_LINK_FRAGMENT);
        const { unmount: unmountThirdParty } = renderWithProviders(<AppConnectPage />, { initialRoute: `/connect/app${DEEP_LINK_FRAGMENT}` });
        expect(await screen.findByPlaceholderText(/ENBOX-/i)).toBeInTheDocument();
        expect(screen.queryByText(/Nothing else to fill in/i)).not.toBeInTheDocument();
        expect(screen.getByText(/Enter your invite code above to activate cloud storage/i)).toBeInTheDocument();
        expect(screen.getByText(/Cloud storage for these nodes requires an invite code from their operator/i)).toBeInTheDocument();
        expect(screen.queryByText(/Enbox Cloud/i)).not.toBeInTheDocument();
        expect(screen.queryByText(/invite portal/i)).not.toBeInTheDocument();
        expect(screen.queryByRole('link', { name: /dev-wallet/i })).not.toBeInTheDocument();
        unmountThirdParty();

        mocks.dwnEndpoints = ['https://cf-east.dwn.enbox.id'];
        setPageUrl(DEEP_LINK_FRAGMENT);
        const utils = renderWithProviders(<AppConnectPage />, { initialRoute: `/connect/app${DEEP_LINK_FRAGMENT}` });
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

        mode = 'tos';
        setPageUrl(DEEP_LINK_FRAGMENT);
        renderWithProviders(<AppConnectPage />, { initialRoute: `/connect/app${DEEP_LINK_FRAGMENT}` });
        expect(await screen.findByText('Relay node Terms v1')).toBeInTheDocument();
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

    it('ignores stale Check responses when invite code is cleared or replaced mid-flight on relay onboarding', async () => {
      defaultFetchSpy.mockRestore();
      const pendingReleases: Array<() => void> = [];
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url = String(input);
        if (url === 'https://mint.enbox.id/v1/invites/info') {
          await new Promise<void>((resolve) => { pendingReleases.push(resolve); });
          return new Response(JSON.stringify({
            valid: true,
            template: 'dwn-storage-1gb-1yr',
            grants: [{ aud: 'dwn-example', unit: 'storage-1gb-1yr', count: 1 }],
            remainingUses: 1,
            expiresAt: null,
          }), { status: 200 });
        }
        return new Response(JSON.stringify({
          registrationRequirements: ['blind-token-v1'],
          blindToken: {
            audience: 'dwn-example', issuerUrls: ['https://mint.enbox.id'],
            units: [{ unit: 'storage-1gb-1yr', bytes: 1024 ** 3, durationSeconds: 31_536_000 }],
          },
        }), { status: 200 });
      });

      try {
        mocks.dwnEndpoints = ['https://cf-east.dwn.enbox.id'];
        setPageUrl(DEEP_LINK_FRAGMENT);
        renderWithProviders(<AppConnectPage />, { initialRoute: `/connect/app${DEEP_LINK_FRAGMENT}` });
        const input = await screen.findByPlaceholderText(/ENBOX-/i);

        fireEvent.change(input, { target: { value: 'ENBOX-OLD' } });
        fireEvent.click(screen.getByRole('button', { name: 'Check' }));
        fireEvent.change(input, { target: { value: '' } });
        await waitFor(() => expect(pendingReleases).toHaveLength(1));
        pendingReleases[0]!();
        await new Promise((resolve) => setTimeout(resolve, 30));
        expect(screen.queryByText(/Everything above is ready/i)).not.toBeInTheDocument();

        fireEvent.change(input, { target: { value: 'ENBOX-FIRST' } });
        fireEvent.click(screen.getByRole('button', { name: 'Check' }));
        fireEvent.change(input, { target: { value: 'ENBOX-DIFFERENT' } });
        await waitFor(() => expect(pendingReleases).toHaveLength(2));
        pendingReleases[1]!();
        await new Promise((resolve) => setTimeout(resolve, 30));
        expect(screen.queryByText(/Everything above is ready/i)).not.toBeInTheDocument();
        expect(screen.getByText(/Enter your invite code above to activate Enbox Cloud storage/i)).toBeInTheDocument();
      } finally {
        mocks.dwnEndpoints = ['https://dwn.example'];
        fetchSpy.mockRestore();
      }
    });
  });

  it('updates authorizing progress copy from onProgress callbacks', async () => {
    setPageUrl(DEEP_LINK_FRAGMENT);
    mocks.fetchConnectRequest.mockResolvedValue(connectRequest);
    let reportProgress: ((progress: { phase: string }) => void) | undefined;
    let releaseApproval: (request: typeof connectRequest) => void = () => undefined;
    mocks.approveConnectRequest.mockImplementation(
      (_did, _req, _handshakeKey, _ttl, _agent, _overrides, options) => {
        reportProgress = options?.onProgress;
        return new Promise<typeof connectRequest>((resolve) => { releaseApproval = resolve; });
      },
    );

    renderWithProviders(<AppConnectPage />, { initialRoute: '/connect/app' });
    const approve = await screen.findByRole('button', { name: 'Approve' });
    await waitFor(() => expect(approve).toBeEnabled());
    fireEvent.click(approve);
    await confirmMatchingSymbols();

    await waitFor(() => expect(reportProgress).toBeTypeOf('function'));
    expect(screen.getByText('Authorizing...')).toBeInTheDocument();

    act(() => { reportProgress?.({ phase: 'modules' }); });
    expect(screen.getByText('Setting up app data types...')).toBeInTheDocument();

    act(() => { reportProgress?.({ phase: 'permission-grants' }); });
    expect(screen.getByText('Creating permissions...')).toBeInTheDocument();

    act(() => { reportProgress?.({ phase: 'revocations' }); });
    expect(screen.getByText('Finalizing permissions...')).toBeInTheDocument();

    releaseApproval(connectRequest);
    expect(await screen.findByText('Connected!')).toBeInTheDocument();
  });

  it('shows a slow-storage hint when relay authorization takes longer than 5 seconds', async () => {
    setPageUrl(DEEP_LINK_FRAGMENT);
    mocks.fetchConnectRequest.mockResolvedValue(connectRequest);
    let releaseApproval: (request: typeof connectRequest) => void = () => undefined;
    mocks.approveConnectRequest.mockImplementation(
      () => new Promise<typeof connectRequest>((resolve) => { releaseApproval = resolve; }),
    );

    renderWithProviders(<AppConnectPage />, { initialRoute: '/connect/app' });
    const approve = await screen.findByRole('button', { name: 'Approve' });
    await waitFor(() => expect(approve).toBeEnabled());
    fireEvent.click(approve);

    fireEvent.click(await screen.findByRole('button', { name: 'Fox' }));
    fireEvent.click(screen.getByRole('button', { name: 'Rocket' }));
    fireEvent.click(screen.getByRole('button', { name: 'Guitar' }));
    const confirm = screen.getByRole('button', { name: 'Confirm' });

    vi.useFakeTimers();
    try {
      fireEvent.click(confirm);
      expect(screen.queryByText(SLOW_APPROVAL_HINT)).not.toBeInTheDocument();

      await act(async () => {
        vi.advanceTimersByTime(5_000);
      });
      expect(screen.getByText(SLOW_APPROVAL_HINT)).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }

    releaseApproval(connectRequest);
    expect(await screen.findByText('Connected!')).toBeInTheDocument();
  });

  describe('same-device mobile redirect connect flow', () => {
    const redirectRequest = {
      ...connectRequest,
      appName: 'Notes Mobile',
      delegateDid: undefined,
      reply: {
        mode: 'redirect' as const,
        callbackUrl: 'https://relay.example/connect/callback',
        redirectUri: 'https://notes.example/connect-callback',
      },
    };

    it('shows a neutral return target when unverified, skips SAS, approves, and redirects without triggering beforeunload', async () => {
      setPageUrl(DEEP_LINK_FRAGMENT);
      mocks.fetchConnectRequest.mockResolvedValue(redirectRequest);
      mocks.verifyRedirectAppOrigin.mockResolvedValue({ origin: 'https://notes.example', verified: false });
      mocks.approveRedirectConnectRequest.mockResolvedValue({
        request: redirectRequest,
        returnUrl: 'https://notes.example/connect-callback#enbox_state=state-1&enbox_key=secret-key',
      });
      let beforeUnloadBlocked: boolean | undefined;
      mocks.navigateToRedirectReturn.mockImplementation(() => {
        const event = new Event('beforeunload', { cancelable: true });
        window.dispatchEvent(event);
        beforeUnloadBlocked = event.defaultPrevented;
      });

      renderWithProviders(<AppConnectPage />, { initialRoute: '/connect/app' });

      const approve = await screen.findByRole('button', { name: 'Approve' });
      expect(screen.getByText('notes.example')).toBeInTheDocument();
      expect(screen.getByText('Unverified return target')).toBeInTheDocument();
      expect(screen.queryByText('Returns to verified app')).not.toBeInTheDocument();
      expect(mocks.startRelayVerificationHandshake).not.toHaveBeenCalled();

      await waitFor(() => expect(approve).toBeEnabled());
      fireEvent.click(approve);

      // Redirect mode approves directly without rendering the cross-device SAS grid.
      await waitFor(() => expect(mocks.approveRedirectConnectRequest).toHaveBeenCalledWith(
        'did:dht:alice',
        redirectRequest,
        DEFAULT_APPROVAL_SECONDS,
        mocks.agent,
        [],
        expect.objectContaining({ onProgress: expect.any(Function) }),
      ));
      expect(mocks.approveConnectRequest).not.toHaveBeenCalled();
      expect(mocks.navigateToRedirectReturn).toHaveBeenCalledWith(
        'https://notes.example/connect-callback#enbox_state=state-1&enbox_key=secret-key',
      );
      expect(beforeUnloadBlocked).toBe(false);
      expect(await screen.findByRole('button', { name: 'Return to Notes Mobile' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Done' })).toBeInTheDocument();
    });

    it('shows a manifest-verified return badge and tooltip only when /.well-known/enbox-app allowlists redirectUri', async () => {
      setPageUrl(DEEP_LINK_FRAGMENT);
      mocks.fetchConnectRequest.mockResolvedValue(redirectRequest);
      mocks.verifyRedirectAppOrigin.mockResolvedValue({ origin: 'https://notes.example', verified: true });

      renderWithProviders(<AppConnectPage />, { initialRoute: '/connect/app' });

      const badge = await screen.findByText('Returns to verified app');
      expect(badge).toBeInTheDocument();
      expect(badge).toHaveAttribute('title', expect.stringContaining('/.well-known/enbox-app'));
      expect(badge).toHaveAttribute('title', expect.stringContaining('Enbox connection returns'));
      expect(badge.getAttribute('title')).not.toContain('Your browser confirmed');
      expect(screen.getByText('notes.example')).toBeInTheDocument();
    });

    it('does not auto-redirect on deny when the redirect origin is unverified', async () => {
      setPageUrl(DEEP_LINK_FRAGMENT);
      mocks.fetchConnectRequest.mockResolvedValue(redirectRequest);
      mocks.verifyRedirectAppOrigin.mockResolvedValue({ origin: 'https://notes.example', verified: false });
      mocks.denyConnectRequest.mockResolvedValue(undefined);

      renderWithProviders(<AppConnectPage />, { initialRoute: '/connect/app' });

      fireEvent.click(await screen.findByRole('button', { name: 'Deny' }));
      expect(mocks.denyConnectRequest).toHaveBeenCalledWith(
        'https://relay.example/connect/callback',
        'state-1',
      );
      expect(mocks.navigateToRedirectReturn).not.toHaveBeenCalled();
    });

    it('redirects back with enbox_error=denied without triggering beforeunload when the user denies a verified redirect request', async () => {
      setPageUrl(DEEP_LINK_FRAGMENT);
      mocks.fetchConnectRequest.mockResolvedValue(redirectRequest);
      mocks.verifyRedirectAppOrigin.mockResolvedValue({ origin: 'https://notes.example', verified: true });
      mocks.denyConnectRequest.mockResolvedValue(undefined);
      let beforeUnloadBlocked: boolean | undefined;
      mocks.navigateToRedirectReturn.mockImplementation(() => {
        const event = new Event('beforeunload', { cancelable: true });
        window.dispatchEvent(event);
        beforeUnloadBlocked = event.defaultPrevented;
      });

      renderWithProviders(<AppConnectPage />, { initialRoute: '/connect/app' });

      expect(await screen.findByText('Returns to verified app')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Deny' }));
      expect(mocks.denyConnectRequest).toHaveBeenCalledWith(
        'https://relay.example/connect/callback',
        'state-1',
      );
      expect(mocks.navigateToRedirectReturn).toHaveBeenCalledWith(
        'https://notes.example/connect-callback#enbox_state=state-1&enbox_error=denied',
      );
      expect(beforeUnloadBlocked).toBe(false);
    });

    it('rejects redirect-mode requests scanned via QR code so cross-device SAS cannot be bypassed', async () => {
      mocks.scannerScanImage.mockResolvedValue({
        data: `enbox://connect${DEEP_LINK_FRAGMENT}`,
      });
      mocks.fetchConnectRequest.mockResolvedValue(redirectRequest);

      const { container } = renderWithProviders(<AppConnectPage />, { initialRoute: '/connect/app' });
      expect(await screen.findByText(/No camera found/i)).toBeInTheDocument();

      const input = container.querySelector('input[type="file"]') as HTMLInputElement;
      const file = new File(['qr-bytes'], 'qr.png', { type: 'image/png' });
      fireEvent.change(input, { target: { files: [file] } });

      expect(await screen.findByText(/opening the link directly on the same device/i)).toBeInTheDocument();
      expect(mocks.approveRedirectConnectRequest).not.toHaveBeenCalled();
    });

    it('shows Done instead of Try Again when a standalone or redirect ceremony fails', async () => {
      setPageUrl(DEEP_LINK_FRAGMENT);
      mocks.fetchConnectRequest.mockRejectedValue(new Error('Request expired'));

      renderWithProviders(<AppConnectPage standalone />, { initialRoute: '/connect/app' });

      expect(await screen.findByText('Request expired')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Done' })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Try Again' })).not.toBeInTheDocument();
    });

    it('rejects a brand-new redirect request that supplies a pre-existing delegateDid and renders Done (not Try Again) even for returning wallets', async () => {
      setPageUrl(DEEP_LINK_FRAGMENT);
      mocks.fetchConnectRequest.mockResolvedValue({
        ...redirectRequest,
        delegateDid: 'did:jwk:attacker-delegate',
      });

      renderWithProviders(<AppConnectPage />, { initialRoute: '/connect/app' });

      expect(await screen.findByText(/pre-existing delegate DID/i)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Done' })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Try Again' })).not.toBeInTheDocument();
      expect(mocks.approveRedirectConnectRequest).not.toHaveBeenCalled();
    });

    it('surfaces an inline alert and keeps Done available when manual redirect return throws', async () => {
      setPageUrl(DEEP_LINK_FRAGMENT);
      mocks.fetchConnectRequest.mockResolvedValue(redirectRequest);
      mocks.approveRedirectConnectRequest.mockResolvedValue({
        request: structuredClone(redirectRequest),
        returnUrl: 'https://notes.example/connect-callback#enbox_state=state-1&enbox_key=secret-key',
      });
      mocks.navigateToRedirectReturn.mockImplementation(() => {
        throw new Error('Navigation blocked');
      });

      renderWithProviders(<AppConnectPage standalone />, { initialRoute: '/connect/app' });

      const approve = await screen.findByRole('button', { name: 'Approve' });
      await waitFor(() => expect(approve).toBeEnabled());
      fireEvent.click(approve);

      const manualReturn = await screen.findByRole('button', { name: 'Return to Notes Mobile' });
      fireEvent.click(manualReturn);

      expect(await screen.findByRole('alert')).toHaveTextContent(/Could not open notes\.example automatically/i);
      expect(screen.getByRole('button', { name: 'Done' })).toBeInTheDocument();
      // Adopting the cloned completedRequest on approval must not re-fetch /.well-known/enbox-app.
      expect(mocks.verifyRedirectAppOrigin).toHaveBeenCalledTimes(1);
    });

    it('supports inline onboarding for a same-device redirect request without SAS', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
        new Response(JSON.stringify({ registrationRequirements: [] }), { status: 200 }),
      );
      try {
        mocks.createPasskeyVault.mockImplementation(
          async (activate) => activate('wrapped-vault-password'),
        );
        mocks.authState.firstTime = true;
        useAuthStore.setState({ initialized: true, firstTime: true, agent: null });
        mocks.connectVault.mockImplementation(async () => {
          useAuthStore.setState({ agent: mocks.agent as never, firstTime: false });
          return 'recovery phrase words';
        });
        mocks.autoCreateIdentity.mockResolvedValue({ did: { uri: 'did:dht:fresh-redirect' } });
        mocks.fetchConnectRequest.mockResolvedValue(redirectRequest);
        mocks.approveRedirectConnectRequest.mockResolvedValue({
          request: redirectRequest,
          returnUrl: 'https://notes.example/connect-callback#enbox_state=state-1&enbox_key=secret-key',
        });
        setPageUrl(DEEP_LINK_FRAGMENT);

        renderWithProviders(<AppConnectPage standalone />, { initialRoute: `/connect/app${DEEP_LINK_FRAGMENT}` });

        fireEvent.click(await screen.findByRole('button', { name: /create wallet & connect/i }));

        await waitFor(() => expect(mocks.approveRedirectConnectRequest).toHaveBeenCalledWith(
          'did:dht:fresh-redirect',
          redirectRequest,
          DEFAULT_APPROVAL_SECONDS,
          mocks.agent,
          [],
          expect.objectContaining({ onProgress: expect.any(Function) }),
        ));
        expect(mocks.navigateToRedirectReturn).toHaveBeenCalledWith(
          'https://notes.example/connect-callback#enbox_state=state-1&enbox_key=secret-key',
        );
      } finally {
        fetchSpy.mockRestore();
      }
    });

    it('reuses boot-primed origin verification once under StrictMode and preserves verified badge across onboarding retry', async () => {
      mocks.createPasskeyVault.mockRejectedValueOnce(new Error('Passkey cancelled'));
      mocks.authState.firstTime = true;
      useAuthStore.setState({ initialized: true, firstTime: true, agent: null });
      mocks.fetchConnectRequest.mockResolvedValue(redirectRequest);
      mocks.verifyRedirectAppOrigin.mockResolvedValue({
        origin: 'https://notes.example',
        verified: true,
      });
      setPageUrl(DEEP_LINK_FRAGMENT);
      primeConnectDeepLink();

      renderWithProviders(
        <StrictMode>
          <AppConnectPage standalone />
        </StrictMode>,
        { initialRoute: `/connect/app${DEEP_LINK_FRAGMENT}` },
      );

      expect(await screen.findByText('Returns to verified app')).toBeInTheDocument();
      expect(mocks.verifyRedirectAppOrigin).toHaveBeenCalledTimes(1);

      // Failed passkey onboarding transitions request -> authorizing -> request without
      // losing the verified badge or firing a duplicate manifest fetch.
      fireEvent.click(screen.getByRole('button', { name: /create wallet & connect/i }));
      expect(await screen.findByText('Returns to verified app')).toBeInTheDocument();
      expect(mocks.verifyRedirectAppOrigin).toHaveBeenCalledTimes(1);
    });

    it('supports authentication-only same-device redirect sign-in without SAS or delegation events', async () => {
      const authFragment = `#request_uri=${encodeURIComponent('https://notes.example/connect/authorize/req-auth.jwt')}&encryption_key=${'B'.repeat(42)}A`;
      const authRedirectRequest = {
        ...redirectRequest,
        requestType: 'authenticate' as const,
        permissionRequests: [],
        nonce: 'n'.repeat(32),
        state: 's'.repeat(32),
        responseKey: { kty: 'OKP', crv: 'X25519', x: 'A'.repeat(43) },
        authentication: {
          version: 1 as const,
          audience: 'https://notes.example/',
          challenge: 'c'.repeat(32),
        },
      };
      setPageUrl(authFragment);
      mocks.fetchConnectRequest.mockResolvedValue(authRedirectRequest);
      mocks.verifyRedirectAppOrigin.mockResolvedValue({
        origin: 'https://notes.example',
        verified: true,
      });
      mocks.approveRedirectConnectRequest.mockResolvedValue({
        request: authRedirectRequest,
        returnUrl: `https://notes.example/connect-callback#enbox_state=${'s'.repeat(32)}&enbox_key=auth-secret`,
      });

      renderWithProviders(<AppConnectPage standalone />, { initialRoute: `/connect/app${authFragment}` });

      const badge = await screen.findByText('Returns to verified app');
      expect(badge).toHaveAttribute('title', expect.stringContaining('Enbox sign-in returns'));
      const signInButton = await screen.findByRole('button', { name: 'Sign in', exact: true });
      await waitFor(() => expect(signInButton).toBeEnabled());
      fireEvent.click(signInButton);

      await waitFor(() => expect(mocks.approveRedirectConnectRequest).toHaveBeenCalledWith(
        'did:dht:alice',
        authRedirectRequest,
        DEFAULT_APPROVAL_SECONDS,
        mocks.agent,
        [],
        expect.objectContaining({ onProgress: expect.any(Function) }),
      ));
      expect(mocks.startRelayVerificationHandshake).not.toHaveBeenCalled();
      expect(mocks.navigateToRedirectReturn).toHaveBeenCalledWith(
        `https://notes.example/connect-callback#enbox_state=${'s'.repeat(32)}&enbox_key=auth-secret`,
      );
      expect(await screen.findByText('Signed in!')).toBeInTheDocument();
      expect(mocks.publishWalletEvent).not.toHaveBeenCalled();
    });

    it('offers cross-device inheritance when redirect origin is verified and omits it when unverified', async () => {
      mocks.permissions = [{
        id          : 'grant-places',
        grantor     : 'did:dht:alice',
        grantee     : 'did:jwk:desktop-device',
        dateGranted : '2026-11-20T00:00:00.000Z',
        dateExpires : '2999-01-01T00:00:00.000Z',
        scope       : {
          interface : 'Records',
          method    : 'Read',
          module    : 'https://enbox.id/modules/places/v1',
        },
        connectSession: {
          id        : 'session-desktop',
          createdAt : '2026-11-20T00:00:00.000Z',
          expiresAt : '2999-01-01T00:00:00.000Z',
          appName   : 'Notes Mobile',
          origin    : 'https://notes.example',
          transport : 'postMessage',
        },
        revoke: vi.fn(),
      }];

      setPageUrl(DEEP_LINK_FRAGMENT);
      mocks.fetchConnectRequest.mockResolvedValue(redirectRequest);
      mocks.verifyRedirectAppOrigin.mockResolvedValue({
        origin   : 'https://notes.example',
        verified : true,
      });
      mocks.approveRedirectConnectRequest.mockResolvedValue({
        request   : redirectRequest,
        returnUrl : 'https://notes.example/connect-callback#enbox_state=state-1&enbox_key=secret-key',
      });

      renderWithProviders(<AppConnectPage standalone />, { initialRoute: `/connect/app${DEEP_LINK_FRAGMENT}` });

      const checkbox = await screen.findByRole('checkbox', {
        name: /Also carry over 1 previously approved collection for notes\.example/i,
      });
      expect(checkbox).toBeChecked();

      const approve = await screen.findByRole('button', { name: 'Approve' });
      await waitFor(() => expect(approve).toBeEnabled());
      fireEvent.click(approve);

      await waitFor(() => expect(mocks.approveRedirectConnectRequest).toHaveBeenCalledWith(
        'did:dht:alice',
        redirectRequest,
        DEFAULT_APPROVAL_SECONDS,
        mocks.agent,
        [],
        expect.objectContaining({
          verifiedRedirectOrigin : 'https://notes.example',
          afterPrimaryApproval   : expect.any(Function),
        }),
      ));

      const options = mocks.approveRedirectConnectRequest.mock.calls[0][5];
      await options.afterPrimaryApproval({ delegateDid: 'did:jwk:new-mobile-device' });
      expect(mocks.applyCrossDeviceGrants).toHaveBeenCalledWith(expect.objectContaining({
        ownerDid                : 'did:dht:alice',
        verifiedOrigin          : 'https://notes.example',
        primaryDelegateDid      : 'did:jwk:new-mobile-device',
        approvedModuleOverrides : [],
        inheritance             : expect.objectContaining({
          modules: [expect.objectContaining({ moduleUri: 'https://enbox.id/modules/places/v1' })],
        }),
      }));
    });

    it('never offers cross-device inheritance for unverified direct_post QR requests', async () => {
      mocks.permissions = [{
        id          : 'grant-places',
        grantor     : 'did:dht:alice',
        grantee     : 'did:jwk:desktop-device',
        dateGranted : '2026-11-20T00:00:00.000Z',
        dateExpires : '2999-01-01T00:00:00.000Z',
        scope       : {
          interface : 'Records',
          method    : 'Read',
          module    : 'https://enbox.id/modules/places/v1',
        },
        connectSession: {
          id        : 'session-desktop',
          createdAt : '2026-11-20T00:00:00.000Z',
          expiresAt : '2999-01-01T00:00:00.000Z',
          appName   : 'Notes',
          origin    : 'https://app.example',
          transport : 'postMessage',
        },
        revoke: vi.fn(),
      }];

      setPageUrl(DEEP_LINK_FRAGMENT);
      mocks.fetchConnectRequest.mockResolvedValue(connectRequest);
      renderWithProviders(<AppConnectPage />, { initialRoute: `/connect/app${DEEP_LINK_FRAGMENT}` });

      await screen.findByRole('button', { name: 'Approve' });
      expect(screen.queryByRole('checkbox', { name: /previously approved/i })).not.toBeInTheDocument();
    });

    it('omits inheritance when unchecked on a verified redirect request', async () => {
      mocks.permissions = [
        {
          id          : 'grant-wireguard',
          grantor     : 'did:dht:alice',
          grantee     : 'did:jwk:desktop-device',
          dateGranted : '2026-11-20T00:00:00.000Z',
          dateExpires : '2999-01-01T00:00:00.000Z',
          scope       : {
            interface : 'Records',
            method    : 'Read',
            module    : 'https://example.com/modules/wireguard-mesh',
          },
          connectSession: {
            id        : 'session-desktop',
            createdAt : '2026-11-20T00:00:00.000Z',
            expiresAt : '2999-01-01T00:00:00.000Z',
            appName   : 'Notes Mobile',
            origin    : 'https://notes.example',
            transport : 'postMessage',
          },
          revoke: vi.fn(),
        },
        {
          id          : 'grant-places',
          grantor     : 'did:dht:alice',
          grantee     : 'did:jwk:desktop-device',
          dateGranted : '2026-11-20T00:00:00.000Z',
          dateExpires : '2999-01-01T00:00:00.000Z',
          scope       : {
            interface : 'Records',
            method    : 'Read',
            module    : 'https://enbox.id/modules/places/v1',
          },
          connectSession: {
            id        : 'session-desktop',
            createdAt : '2026-11-20T00:00:00.000Z',
            expiresAt : '2999-01-01T00:00:00.000Z',
            appName   : 'Notes Mobile',
            origin    : 'https://notes.example',
            transport : 'postMessage',
          },
          revoke: vi.fn(),
        },
      ];

      setPageUrl(DEEP_LINK_FRAGMENT);
      mocks.fetchConnectRequest.mockResolvedValue(redirectRequest);
      mocks.verifyRedirectAppOrigin.mockResolvedValue({ origin: 'https://notes.example', verified: true });
      mocks.approveRedirectConnectRequest.mockResolvedValue({
        request   : redirectRequest,
        returnUrl : 'https://notes.example/connect-callback#enbox_state=state-1&enbox_key=secret-key',
      });

      renderWithProviders(<AppConnectPage standalone />, { initialRoute: `/connect/app${DEEP_LINK_FRAGMENT}` });

      const checkbox = await screen.findByRole('checkbox', {
        name: /Also carry over 1 previously approved collection for notes\.example/i,
      });
      fireEvent.click(checkbox);
      expect(checkbox).not.toBeChecked();

      const approve = await screen.findByRole('button', { name: 'Approve' });
      await waitFor(() => expect(approve).toBeEnabled());
      fireEvent.click(approve);

      await waitFor(() => expect(mocks.approveRedirectConnectRequest).toHaveBeenCalledOnce());
      expect(mocks.approveRedirectConnectRequest.mock.calls[0][5]?.afterPrimaryApproval).toBeUndefined();
    });

    it('offers fan-out on verified redirect refresh and blocks it when redirect is unverified, cross-origin, or matched to a relay session', async () => {
      const refreshPermissions = [
        {
          id          : 'grant-req',
          grantor     : 'did:dht:alice',
          grantee     : 'did:jwk:mobile-delegate',
          dateGranted : '2026-11-20T00:00:00.000Z',
          dateExpires : '2999-01-01T00:00:00.000Z',
          scope       : { interface: 'Records', method: 'Read', module: 'https://enbox.id/modules/profile/v1' },
          connectSession: {
            id        : 'session-mobile',
            createdAt : '2026-11-20T00:00:00.000Z',
            expiresAt : '2999-01-01T00:00:00.000Z',
            appName   : 'Notes Mobile',
            origin    : 'https://notes.example',
            transport : 'postMessage',
          },
          revoke: vi.fn(),
        },
        {
          id          : 'grant-sibling',
          grantor     : 'did:dht:alice',
          grantee     : 'did:jwk:desktop-sibling',
          dateGranted : '2026-11-20T00:00:00.000Z',
          dateExpires : '2999-01-01T00:00:00.000Z',
          scope       : { interface: 'Records', method: 'Read', module: 'https://enbox.id/modules/profile/v1' },
          connectSession: {
            id        : 'session-desktop',
            createdAt : '2026-11-20T00:00:00.000Z',
            expiresAt : '2999-01-01T00:00:00.000Z',
            appName   : 'Notes',
            origin    : 'https://notes.example',
            transport : 'postMessage',
          },
          revoke: vi.fn(),
        },
      ];
      const refreshRedirectRequest = {
        ...redirectRequest,
        requestType : 'refresh' as const,
        delegateDid : 'did:jwk:mobile-delegate',
      };
      mocks.allPermissions = [{
        ownerDid        : 'did:dht:alice',
        permissions     : refreshPermissions,
        revokedGrantIds : [],
      }];
      mocks.permissions = refreshPermissions;

      // 1. Verified same-origin redirect refresh -> offers fan-out and invokes applyCrossDeviceGrants
      setPageUrl(DEEP_LINK_FRAGMENT);
      mocks.fetchConnectRequest.mockResolvedValue(refreshRedirectRequest);
      mocks.verifyRedirectAppOrigin.mockResolvedValue({ origin: 'https://notes.example', verified: true });
      mocks.approveRedirectConnectRequest.mockResolvedValue({
        request   : refreshRedirectRequest,
        returnUrl : 'https://notes.example/connect-callback#enbox_state=state-1&enbox_key=secret-key',
      });

      const { unmount: unmountVerified } = renderWithProviders(<AppConnectPage standalone />, { initialRoute: `/connect/app${DEEP_LINK_FRAGMENT}` });
      const fanOutCheckbox = await screen.findByRole('checkbox', {
        name: /Also approve on your 1 other active notes\.example device/i,
      });
      expect(fanOutCheckbox).toBeChecked();

      const allow = await screen.findByRole('button', { name: 'Allow access' });
      await waitFor(() => expect(allow).toBeEnabled());
      fireEvent.click(allow);
      await waitFor(() => expect(mocks.approveRedirectConnectRequest).toHaveBeenCalledOnce());
      const verifiedOptions = mocks.approveRedirectConnectRequest.mock.calls[0][5];
      expect(verifiedOptions?.verifiedRedirectOrigin).toBe('https://notes.example');
      expect(typeof verifiedOptions?.afterPrimaryApproval).toBe('function');

      await verifiedOptions.afterPrimaryApproval({ delegateDid: 'did:jwk:mobile-delegate' });
      expect(mocks.applyCrossDeviceGrants).toHaveBeenCalledWith(expect.objectContaining({
        ownerDid                : 'did:dht:alice',
        verifiedOrigin          : 'https://notes.example',
        primaryDelegateDid      : 'did:jwk:mobile-delegate',
        approvedModuleOverrides : [],
        fanOut                  : expect.objectContaining({
          targets: [expect.objectContaining({ delegateDid: 'did:jwk:desktop-sibling' })],
        }),
      }));
      unmountVerified();

      // 2. Unverified redirect refresh -> NEVER renders checkbox, attaches fan-out, or stamps verifiedRedirectOrigin
      vi.clearAllMocks();
      __resetDeepLinkSessionForTests();
      setPageUrl(DEEP_LINK_FRAGMENT);
      mocks.fetchConnectRequest.mockResolvedValue(refreshRedirectRequest);
      mocks.verifyRedirectAppOrigin.mockResolvedValue({ origin: 'https://notes.example', verified: false });
      mocks.approveRedirectConnectRequest.mockResolvedValue({
        request   : refreshRedirectRequest,
        returnUrl : 'https://notes.example/connect-callback#enbox_state=state-1&enbox_key=secret-key',
      });

      const { unmount: unmountUnverified } = renderWithProviders(<AppConnectPage standalone />, { initialRoute: `/connect/app${DEEP_LINK_FRAGMENT}` });
      const unverifiedAllow = await screen.findByRole('button', { name: 'Allow access' });
      await waitFor(() => expect(unverifiedAllow).toBeEnabled());
      expect(screen.queryByRole('checkbox', { name: /other active/i })).not.toBeInTheDocument();
      fireEvent.click(unverifiedAllow);
      await waitFor(() => expect(mocks.approveRedirectConnectRequest).toHaveBeenCalledOnce());
      expect(mocks.approveRedirectConnectRequest.mock.calls[0][5]?.afterPrimaryApproval).toBeUndefined();
      expect(mocks.approveRedirectConnectRequest.mock.calls[0][5]?.verifiedRedirectOrigin).toBeUndefined();
      unmountUnverified();

      // 3. Cross-origin verified redirect refresh -> NEVER renders fan-out checkbox, attaches fan-out, or stamps verifiedRedirectOrigin
      vi.clearAllMocks();
      __resetDeepLinkSessionForTests();
      const crossOriginRequest = {
        ...refreshRedirectRequest,
        reply: {
          ...refreshRedirectRequest.reply,
          redirectUri: 'https://other.example/connect-callback',
        },
      };
      setPageUrl(DEEP_LINK_FRAGMENT);
      mocks.fetchConnectRequest.mockResolvedValue(crossOriginRequest);
      mocks.verifyRedirectAppOrigin.mockResolvedValue({ origin: 'https://other.example', verified: true });
      mocks.approveRedirectConnectRequest.mockResolvedValue({
        request   : crossOriginRequest,
        returnUrl : 'https://other.example/connect-callback#enbox_state=state-1&enbox_key=secret-key',
      });

      const { unmount: unmountCrossOrigin } = renderWithProviders(<AppConnectPage standalone />, { initialRoute: `/connect/app${DEEP_LINK_FRAGMENT}` });
      const crossOriginAllow = await screen.findByRole('button', { name: 'Allow access' });
      await waitFor(() => expect(crossOriginAllow).toBeEnabled());
      expect(screen.queryByRole('checkbox', { name: /other active/i })).not.toBeInTheDocument();
      fireEvent.click(crossOriginAllow);
      await waitFor(() => expect(mocks.approveRedirectConnectRequest).toHaveBeenCalledOnce());
      expect(mocks.approveRedirectConnectRequest.mock.calls[0][5]?.afterPrimaryApproval).toBeUndefined();
      expect(mocks.approveRedirectConnectRequest.mock.calls[0][5]?.verifiedRedirectOrigin).toBeUndefined();
      unmountCrossOrigin();

      // 4. Verified redirect refresh of an unverified relay session -> NEVER promotes to postMessage or offers fan-out
      vi.clearAllMocks();
      __resetDeepLinkSessionForTests();
      mocks.allPermissions = [{
        ownerDid    : 'did:dht:alice',
        permissions : [
          {
            ...refreshPermissions[0],
            connectSession: { ...refreshPermissions[0].connectSession, transport: 'relay' },
          },
          refreshPermissions[1],
        ],
        revokedGrantIds: [],
      }];
      setPageUrl(DEEP_LINK_FRAGMENT);
      mocks.fetchConnectRequest.mockResolvedValue(refreshRedirectRequest);
      mocks.verifyRedirectAppOrigin.mockResolvedValue({ origin: 'https://notes.example', verified: true });
      mocks.approveRedirectConnectRequest.mockResolvedValue({
        request   : refreshRedirectRequest,
        returnUrl : 'https://notes.example/connect-callback#enbox_state=state-1&enbox_key=secret-key',
      });

      renderWithProviders(<AppConnectPage standalone />, { initialRoute: `/connect/app${DEEP_LINK_FRAGMENT}` });
      const relayRefreshAllow = await screen.findByRole('button', { name: 'Allow access' });
      await waitFor(() => expect(relayRefreshAllow).toBeEnabled());
      expect(screen.queryByRole('checkbox', { name: /other active/i })).not.toBeInTheDocument();
      fireEvent.click(relayRefreshAllow);
      await waitFor(() => expect(mocks.approveRedirectConnectRequest).toHaveBeenCalledOnce());
      expect(mocks.approveRedirectConnectRequest.mock.calls[0][5]?.afterPrimaryApproval).toBeUndefined();
      expect(mocks.approveRedirectConnectRequest.mock.calls[0][5]?.verifiedRedirectOrigin).toBeUndefined();
    });

    it('never offers cross-device fan-out for direct_post QR refreshes even when a verified-origin session exists', async () => {
      const qrRefreshRequest = {
        ...connectRequest,
        requestType : 'refresh' as const,
        delegateDid : 'did:jwk:desktop-device',
      };
      const verifiedSessions = [
        {
          id          : 'grant-desktop',
          grantor     : 'did:dht:alice',
          grantee     : 'did:jwk:desktop-device',
          dateGranted : '2026-11-20T00:00:00.000Z',
          dateExpires : '2999-01-01T00:00:00.000Z',
          scope       : { interface: 'Records', method: 'Read', module: 'https://enbox.id/modules/profile/v1' },
          connectSession: {
            id        : 'session-desktop',
            createdAt : '2026-11-20T00:00:00.000Z',
            expiresAt : '2999-01-01T00:00:00.000Z',
            appName   : 'Notes',
            origin    : 'https://notes.example',
            transport : 'postMessage',
          },
          revoke: vi.fn(),
        },
        {
          id          : 'grant-sibling',
          grantor     : 'did:dht:alice',
          grantee     : 'did:jwk:sibling-device',
          dateGranted : '2026-11-20T00:00:00.000Z',
          dateExpires : '2999-01-01T00:00:00.000Z',
          scope       : { interface: 'Records', method: 'Read', module: 'https://enbox.id/modules/profile/v1' },
          connectSession: {
            id        : 'session-sibling',
            createdAt : '2026-11-20T00:00:00.000Z',
            expiresAt : '2999-01-01T00:00:00.000Z',
            appName   : 'Notes',
            origin    : 'https://notes.example',
            transport : 'postMessage',
          },
          revoke: vi.fn(),
        },
      ];
      mocks.allPermissions = [{
        ownerDid        : 'did:dht:alice',
        permissions     : verifiedSessions,
        revokedGrantIds : [],
      }];
      mocks.permissions = verifiedSessions;

      setPageUrl(DEEP_LINK_FRAGMENT);
      mocks.fetchConnectRequest.mockResolvedValue(qrRefreshRequest);
      mocks.approveConnectRequest.mockImplementation(returnApprovedRequest);

      renderWithProviders(<AppConnectPage />, { initialRoute: `/connect/app${DEEP_LINK_FRAGMENT}` });

      const allow = await screen.findByRole('button', { name: 'Allow access' });
      await waitFor(() => expect(allow).toBeEnabled());
      expect(screen.queryByRole('checkbox', { name: /other active/i })).not.toBeInTheDocument();

      fireEvent.click(allow);
      await confirmMatchingSymbols();

      await waitFor(() => expect(mocks.approveConnectRequest).toHaveBeenCalledOnce());
      expect(mocks.approveConnectRequest.mock.calls[0][6]?.afterPrimaryApproval).toBeUndefined();
      expect(await screen.findByText('Connected!')).toBeInTheDocument();
    });

    it('keeps Approve disabled while manifest verification is pending on a redirect request', async () => {
      let resolveManifest!: (value: { origin: string; verified: boolean }) => void;
      mocks.verifyRedirectAppOrigin.mockImplementation(
        () => new Promise<{ origin: string; verified: boolean }>((resolve) => {
          resolveManifest = resolve;
        }),
      );

      setPageUrl(DEEP_LINK_FRAGMENT);
      mocks.fetchConnectRequest.mockResolvedValue(redirectRequest);

      renderWithProviders(<AppConnectPage standalone />, { initialRoute: `/connect/app${DEEP_LINK_FRAGMENT}` });

      const approve = await screen.findByRole('button', { name: 'Approve' });
      expect(approve).toBeDisabled();

      await act(async () => {
        resolveManifest({ origin: 'https://notes.example', verified: true });
      });

      await waitFor(() => expect(approve).toBeEnabled());
      expect(screen.getByText('Returns to verified app')).toBeInTheDocument();
    });
  });

  it('shows proof-of-work progress copy instead of the slow-storage hint and lets the user cancel during inline onboarding', async () => {
    mocks.authState.firstTime = true;
    mocks.identities = [];
    useAuthStore.setState({ initialized: true, firstTime: true, agent: null });
    setPageUrl(DEEP_LINK_FRAGMENT);
    mocks.fetchConnectRequest.mockResolvedValue(connectRequest);
    mocks.createPasskeyVault.mockReset();
    mocks.createPasskeyVault.mockImplementation(
      async (activate: (password: string) => Promise<void>) => activate('wrapped-vault-password'),
    );
    const agentWithRegistration = {
      ...mocks.agent,
      agentDid: { uri: 'did:dht:agent' },
      rpc: { getServerInfo: vi.fn() },
      sync: { refreshIdentityRouting: vi.fn(async () => {}) },
    };
    mocks.connectVault.mockImplementation(async () => {
      useAuthStore.setState({ agent: agentWithRegistration as never, firstTime: false });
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
      renderWithProviders(<AppConnectPage standalone />, {
        initialRoute: `/connect/app${DEEP_LINK_FRAGMENT}`,
      });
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
        expect(screen.getByText(/No profiles here yet/i)).toBeInTheDocument();
        expect(screen.queryByText(/None of your profiles are supported/i)).not.toBeInTheDocument();
        expect(mocks.autoCreateIdentity).not.toHaveBeenCalled();
        expect(mocks.approveConnectRequest).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('hides Cancel during relay starter-storage claim and vault creation, and still imports claimed tokens if aborted mid-claim', async () => {
    mocks.authState.firstTime = true;
    mocks.identities = [];
    useAuthStore.setState({ initialized: true, firstTime: true, agent: null });
    mocks.fetchConnectRequest.mockResolvedValue(connectRequest);
    mocks.createPasskeyVault.mockReset();
    mocks.createPasskeyVault.mockImplementation(
      async (activate: (password: string) => Promise<void>) => activate('wrapped-vault-password'),
    );
    const agentWithRegistration = {
      ...mocks.agent,
      agentDid: { uri: 'did:dht:agent' },
      rpc: { getServerInfo: vi.fn() },
      sync: { refreshIdentityRouting: vi.fn(async () => {}) },
    };
    mocks.connectVault.mockImplementation(async () => {
      useAuthStore.setState({ agent: agentWithRegistration as never, firstTime: false });
      return 'recovery phrase words';
    });
    mocks.importDwnStorageTokens.mockResolvedValue({ addedCount: 2, addedByAudience: {}, summary: {} });

    let releaseClaim!: (response: Response) => void;
    const claimPromise = new Promise<Response>((resolve) => {
      releaseClaim = resolve;
    });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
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
      if (url === 'https://private-api.briand.app/api/onboarding/storage-handoff/handoffToken123456' && (!init?.method || init.method === 'GET')) {
        return new Response(
          JSON.stringify({
            available: true,
            claimed: false,
            mintUrl: 'https://mint.enbox.id',
            tokenCount: 2,
            grants: [
              { aud: 'dwn-example', unit: 'storage-1gb-1yr', count: 1 },
              { aud: 'dwn-example', unit: 'storage-50mb-1yr', count: 1 },
            ],
            expiresAt: '2026-12-01T00:00:00.000Z',
          }),
          { status: 200 },
        );
      }
      if (url === 'https://private-api.briand.app/api/onboarding/storage-handoff/handoffToken123456/claim' && init?.method === 'POST') {
        return claimPromise;
      }
      return new Response('Not found', { status: 404 });
    });

    try {
      setPageUrl(`?st=handoffToken123456${DEEP_LINK_FRAGMENT}`);
      const view = renderWithProviders(<AppConnectPage standalone />, {
        initialRoute: `/connect/app?st=handoffToken123456${DEEP_LINK_FRAGMENT}`,
      });

      expect(await screen.findByText('Starter cloud storage ready')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: /create wallet & connect/i }));

      expect(await screen.findByText('Creating your wallet...')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument();

      view.unmount();
      releaseClaim(new Response(
        JSON.stringify({
          mintUrl: 'https://mint.enbox.id',
          tokens: [{ kid: 'dwn-example:storage-1gb-1yr:2026-Q4', msg: 'm1', sig: 's1' }],
        }),
        { status: 200 },
      ));

      await waitFor(() => {
        expect(mocks.importDwnStorageTokens).toHaveBeenCalledWith(agentWithRegistration, expect.objectContaining({
          tokens: [{ kid: 'dwn-example:storage-1gb-1yr:2026-Q4', msg: 'm1', sig: 's1' }],
          mintUrl: 'https://mint.enbox.id',
        }));
      });
      expect(mocks.ensureRegistrationForDids).not.toHaveBeenCalled();
      expect(mocks.autoCreateIdentity).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('upserts a published identity into the identities cache when PoW is cancelled during relay autoCreateIdentity', async () => {
    const publishedIdentity = { did: { uri: 'did:dht:published-relay' }, metadata: { name: 'River Otter' } };
    mocks.authState.firstTime = true;
    mocks.identities = [];
    useAuthStore.setState({ initialized: true, firstTime: true, agent: null });
    setPageUrl(DEEP_LINK_FRAGMENT);
    mocks.fetchConnectRequest.mockResolvedValue(connectRequest);
    mocks.createPasskeyVault.mockReset();
    mocks.createPasskeyVault.mockImplementation(
      async (activate: (password: string) => Promise<void>) => activate('wrapped-vault-password'),
    );
    const agentWithRegistration = {
      ...mocks.agent,
      agentDid: { uri: 'did:dht:agent' },
      rpc: { getServerInfo: vi.fn() },
      sync: { refreshIdentityRouting: vi.fn(async () => {}) },
    };
    mocks.connectVault.mockImplementation(async () => {
      useAuthStore.setState({ agent: agentWithRegistration as never, firstTime: false });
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
      renderWithProviders(<AppConnectPage standalone />, {
        initialRoute: `/connect/app${DEEP_LINK_FRAGMENT}`,
        queryClient,
      });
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

  it('skips expired or already-claimed ?st= handoffs on existing-wallet approval in both redirect and direct_post modes without infinite Approve loop', async () => {
    mocks.authState.firstTime = false;
    mocks.identities = [{ did: { uri: 'did:dht:alice' }, metadata: { name: 'Alice' } }];
    useAuthStore.setState({ initialized: true, firstTime: false, agent: mocks.agent as never });
    const redirectRequest = {
      ...connectRequest,
      delegateDid: undefined,
      reply: {
        mode: 'redirect' as const,
        callbackUrl: 'https://relay.example/connect/callback',
        redirectUri: 'https://app.example/callback',
      },
    };
    mocks.approveRedirectConnectRequest.mockResolvedValue({
      request: redirectRequest,
      returnUrl: 'https://app.example/callback#response=ok',
    });

    const claimCalls: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/claim') && init?.method === 'POST') {
        claimCalls.push(url);
        return new Response('Not found', { status: 404 });
      }
      if (url.includes('/api/onboarding/storage-handoff/')) {
        return new Response('Not found', { status: 404 });
      }
      return new Response(JSON.stringify({ registrationRequirements: [] }), { status: 200 });
    });

    try {
      // 1. Redirect mode with expired ?st= handoff: probe returns null, Approve skips /claim and connects cleanly.
      mocks.fetchConnectRequest.mockResolvedValue(redirectRequest);
      setPageUrl(`?st=expiredRedirect123${DEEP_LINK_FRAGMENT}`);
      const { unmount: unmountRedirect } = renderWithProviders(<AppConnectPage />, {
        initialRoute: `/connect/app?st=expiredRedirect123${DEEP_LINK_FRAGMENT}`,
      });
      const approveBtn = await screen.findByRole('button', { name: /approve/i });
      await waitFor(() => expect(approveBtn).toBeEnabled());
      await waitFor(() => expect(fetchSpy).toHaveBeenCalledWith(
        'https://private-api.briand.app/api/onboarding/storage-handoff/expiredRedirect123',
        expect.anything(),
      ));
      expect(screen.queryByText('Cloud storage ready to add')).not.toBeInTheDocument();
      fireEvent.click(approveBtn);
      expect(await screen.findByText('Connected!')).toBeInTheDocument();
      expect(claimCalls).toEqual([]);
      expect(mocks.approveRedirectConnectRequest).toHaveBeenCalledTimes(1);
      unmountRedirect();

      // 2. direct_post (QR) mode with already-claimed ?st= handoff: probes first, skips /claim, connects!
      __resetDeepLinkSessionForTests();
      mocks.fetchConnectRequest.mockResolvedValue(connectRequest);
      mocks.startRelayVerificationHandshake.mockImplementation(() => Promise.resolve(makeVerificationHandshake()));
      setPageUrl(`?st=claimedQrHandoff12${DEEP_LINK_FRAGMENT}`);
      renderWithProviders(<AppConnectPage />, {
        initialRoute: `/connect/app?st=claimedQrHandoff12${DEEP_LINK_FRAGMENT}`,
      });
      const qrApproveBtn = await screen.findByRole('button', { name: /approve/i });
      await waitFor(() => expect(qrApproveBtn).toBeEnabled());
      fireEvent.click(qrApproveBtn);
      expect(await screen.findByRole('heading', { name: 'Match the 3 symbols' })).toBeInTheDocument();
      await confirmMatchingSymbols();
      expect(await screen.findByText('Connected!')).toBeInTheDocument();
      expect(claimCalls).toEqual([]);
      expect(mocks.approveConnectRequest).toHaveBeenCalledTimes(1);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('clears stale remoteStarter probe cache when ?st= expires between probe and Approve so retry connects instead of looping 404', async () => {
    const sample2Grants = [
      { aud: 'dwn-cf-east', unit: 'storage-1gb-1yr', count: 1 },
      { aud: 'dwn-cf-east', unit: 'storage-50mb-1yr', count: 1 },
    ];
    mocks.authState.firstTime = false;
    mocks.identities = [{ did: { uri: 'did:dht:alice' }, metadata: { name: 'Alice' } }];
    useAuthStore.setState({ initialized: true, firstTime: false, agent: mocks.agent as never });
    const redirectRequest = {
      ...connectRequest,
      delegateDid: undefined,
      reply: {
        mode: 'redirect' as const,
        callbackUrl: 'https://relay.example/connect/callback',
        redirectUri: 'https://app.example/callback',
      },
    };
    mocks.fetchConnectRequest.mockResolvedValue(redirectRequest);
    mocks.approveRedirectConnectRequest.mockResolvedValue({
      request: redirectRequest,
      returnUrl: 'https://app.example/callback#response=ok',
    });

    let expiredMidSession = false;
    let claimAttempts = 0;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/api/onboarding/storage-handoff/midSessionExpire12') && (!init?.method || init.method === 'GET')) {
        if (expiredMidSession) return new Response('Not found', { status: 404 });
        return new Response(JSON.stringify({
          available: true,
          claimed: false,
          mintUrl: 'https://mint.enbox.id',
          tokenCount: 2,
          grants: sample2Grants,
          expiresAt: '2026-12-01T00:00:00.000Z',
        }), { status: 200 });
      }
      if (url.endsWith('/api/onboarding/storage-handoff/midSessionExpire12/claim') && init?.method === 'POST') {
        claimAttempts += 1;
        return new Response('Expired', { status: 404 });
      }
      return new Response('Not found', { status: 404 });
    });

    try {
      setPageUrl(`?st=midSessionExpire12${DEEP_LINK_FRAGMENT}`);
      renderWithProviders(<AppConnectPage />, {
        initialRoute: `/connect/app?st=midSessionExpire12${DEEP_LINK_FRAGMENT}`,
      });
      expect(await screen.findByText('Cloud storage ready to add')).toBeInTheDocument();

      // Handoff expires or is claimed in another tab BEFORE user taps Approve.
      expiredMidSession = true;
      const approve1 = screen.getByRole('button', { name: /approve/i });
      await waitFor(() => expect(approve1).toBeEnabled());
      fireEvent.click(approve1);

      // Returns to 'request', clears stale badge + probe cache cleanly.
      expect(await screen.findByRole('alert')).toHaveTextContent(/Could not claim your cloud storage handoff/i);
      expect(screen.queryByText('Cloud storage ready to add')).not.toBeInTheDocument();
      expect(claimAttempts).toBe(1);

      // Second Approve re-probes, sees null, skips /claim, and connects cleanly!
      const approve2 = screen.getByRole('button', { name: /approve/i });
      await waitFor(() => expect(approve2).toBeEnabled());
      fireEvent.click(approve2);
      expect(await screen.findByText('Connected!')).toBeInTheDocument();
      expect(claimAttempts).toBe(1);
      expect(mocks.approveRedirectConnectRequest).toHaveBeenCalledTimes(1);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('allows direct_post (QR) vault-import failure to retry in-place without wiping deep-link session, and resets ?st= state on Try Again / new QR scans', async () => {
    const sample4Grants = [
      { aud: 'dwn-cf-east', unit: 'storage-1gb-1yr', count: 1 },
      { aud: 'dwn-cf-east', unit: 'storage-50mb-1yr', count: 1 },
    ];
    const sample4Tokens = [
      { kid: 'dwn-cf-east:storage-1gb-1yr:2026-Q4', msg: 'm-e1', sig: 's-e1' },
      { kid: 'dwn-cf-east:storage-50mb-1yr:2026-Q4', msg: 'm-e50', sig: 's-e50' },
    ];
    mocks.authState.firstTime = false;
    mocks.identities = [{ did: { uri: 'did:dht:alice' }, metadata: { name: 'Alice' } }];
    const existingAgent = {
      ...mocks.agent,
      agentDid: { uri: 'did:dht:agent-existing' },
      identity: { getDwnEndpoints: vi.fn(async () => ['https://cf-east.dwn.enbox.id']) },
      sync: { refreshIdentityRouting: vi.fn(async () => {}) },
    };
    useAuthStore.setState({ initialized: true, firstTime: false, agent: existingAgent as never });
    mocks.fetchConnectRequest.mockResolvedValue(connectRequest);
    mocks.startRelayVerificationHandshake.mockImplementation(() => Promise.resolve(makeVerificationHandshake()));
    mocks.getVaultSummary.mockResolvedValue({
      mintUrl: 'https://mint.enbox.id',
      serviceTokensByAudience: {
        'dwn-cf-east': { audience: 'dwn-cf-east', count: 2, byUnit: { 'storage-1gb-1yr': 1, 'storage-50mb-1yr': 1 }, totalBytes: 1024 ** 3 + 50 * 1024 * 1024 },
      },
      serviceTokensByUnit: {
        'dwn-cf-east': { 'storage-1gb-1yr': 1, 'storage-50mb-1yr': 1 },
      },
      totalServiceTokenCount: 2,
      expiredServiceTokenCount: 0,
    });
    mocks.redeemStorageTokenForDid.mockResolvedValue({
      registration: { success: true },
      unit: 'storage-1gb-1yr',
      grantedBytes: 1024 ** 3,
      durationSeconds: 31_536_000,
    });

    let confirmCount = 0;
    const probedHandoffIds: string[] = [];
    const claimedHandoffIds: string[] = [];
    mocks.importDwnStorageTokens.mockReset();
    mocks.importDwnStorageTokens
      .mockRejectedValueOnce(new Error('IndexedDB busy'))
      .mockResolvedValue({ addedCount: 2, addedByAudience: {}, summary: {} });

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      const match = /\/api\/onboarding\/storage-handoff\/([^/]+)(\/claim|\/confirm)?$/.exec(url);
      if (match) {
        const [, id, suffix] = match;
        if (!suffix) {
          probedHandoffIds.push(id!);
          return new Response(JSON.stringify({
            available: true,
            claimed: false,
            mintUrl: 'https://mint.enbox.id',
            tokenCount: 2,
            grants: sample4Grants,
            expiresAt: '2026-12-01T00:00:00.000Z',
          }), { status: 200 });
        }
        if (suffix === '/claim') {
          claimedHandoffIds.push(id!);
          return new Response(JSON.stringify({ mintUrl: 'https://mint.enbox.id', tokens: sample4Tokens }), { status: 200 });
        }
        if (suffix === '/confirm') {
          confirmCount += 1;
          return new Response(JSON.stringify({ ok: true, confirmed: true }), { status: 200 });
        }
      }
      if (url === 'https://cf-east.dwn.enbox.id/info') {
        return new Response(JSON.stringify({
          registrationRequirements: ['blind-token-v1'],
          blindToken: {
            audience: 'dwn-cf-east',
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
      // Part 1: direct_post vault-import failure returns cleanly to 'request',
      // does NOT clear the memoized handshake (preventing 409 Conflict on ConnectRelayDO),
      // and succeeds on in-place retry reusing walletEpk1!
      mocks.startRelayVerificationHandshake.mockClear();
      mocks.clearRelayVerificationHandshake.mockClear();
      setPageUrl(`?st=inPlaceQrRetry123${DEEP_LINK_FRAGMENT}`);
      const { unmount: unmountInPlace } = renderWithProviders(<AppConnectPage />, {
        initialRoute: `/connect/app?st=inPlaceQrRetry123${DEEP_LINK_FRAGMENT}`,
      });
      expect(await screen.findByText('Cloud storage ready to add')).toBeInTheDocument();
      const approveInPlace1 = screen.getByRole('button', { name: /approve/i });
      await waitFor(() => expect(approveInPlace1).toBeEnabled());
      fireEvent.click(approveInPlace1);
      expect(await screen.findByRole('heading', { name: 'Match the 3 symbols' })).toBeInTheDocument();
      await confirmMatchingSymbols();

      // Returns cleanly to 'request' (NOT 'error'!) with error alert, handoff still ready,
      // and clearRelayVerificationHandshake NOT called before Phase 1 succeeded!
      expect(await screen.findByRole('alert')).toHaveTextContent(/IndexedDB busy/i);
      expect(screen.getByText('Cloud storage ready to add')).toBeInTheDocument();
      expect(confirmCount).toBe(0);
      expect(mocks.approveConnectRequest).not.toHaveBeenCalled();
      expect(mocks.clearRelayVerificationHandshake).not.toHaveBeenCalled();
      expect(mocks.startRelayVerificationHandshake).toHaveBeenCalledTimes(1);

      // Retry Approve in-place -> reuses already-verified walletEpk1 without re-posting
      // a new handshake (avoiding ConnectRelayDO 409 Conflict) -> connects!
      const approveInPlace2 = screen.getByRole('button', { name: /approve/i });
      await waitFor(() => expect(approveInPlace2).toBeEnabled());
      fireEvent.click(approveInPlace2);
      expect(await screen.findByText('Connected!')).toBeInTheDocument();
      expect(confirmCount).toBe(1);
      expect(mocks.startRelayVerificationHandshake).toHaveBeenCalledTimes(1);
      expect(mocks.clearRelayVerificationHandshake).toHaveBeenCalledTimes(1);
      expect(mocks.approveConnectRequest).toHaveBeenCalledWith(
        'did:dht:alice',
        connectRequest,
        HANDSHAKE_KEY,
        expect.any(Number),
        existingAgent,
        expect.any(Array),
        expect.any(Object),
      );
      unmountInPlace();

      // Part 2: Try Again (resetCeremonyForRetry) clears abandoned ?st= so a subsequent QR scan without ?st= does NOT claim it,
      // and a subsequent QR scan with a fresh ?st= DOES reset starterHandoffClaimedRef and claim it.
      __resetDeepLinkSessionForTests();
      probedHandoffIds.length = 0;
      claimedHandoffIds.length = 0;
      mocks.approveConnectRequest.mockClear();
      mocks.scannerHasCamera.mockResolvedValue(false);
      setPageUrl('');
      const { container, unmount: unmountSecondMount } = renderWithProviders(<AppConnectPage />, { initialRoute: '/connect/app' });

      // Scan QR #1 with ?st=abandonedToken1234 -> fetch fails -> error screen -> click Try Again.
      mocks.scannerScanImage.mockResolvedValueOnce({
        data: `https://wallet.enbox.id/connect/app?st=abandonedToken1234${DEEP_LINK_FRAGMENT}`,
      });
      mocks.fetchConnectRequest.mockRejectedValueOnce(new Error('Relay expired'));
      const fileInput1 = container.querySelector('input[type="file"]') as HTMLInputElement;
      fireEvent.change(fileInput1, { target: { files: [new File(['qr1'], 'qr1.png', { type: 'image/png' })] } });
      expect(await screen.findByText('Relay expired')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Try Again' }));

      // Scan QR #2 for an unrelated dApp WITHOUT ?st= -> must NOT claim abandonedToken1234!
      mocks.scannerScanImage.mockResolvedValueOnce({
        data: `https://wallet.enbox.id/connect/app${DEEP_LINK_FRAGMENT}`,
      });
      mocks.fetchConnectRequest.mockResolvedValueOnce(connectRequest);
      const fileInput2 = container.querySelector('input[type="file"]') as HTMLInputElement;
      fireEvent.change(fileInput2, { target: { files: [new File(['qr2'], 'qr2.png', { type: 'image/png' })] } });
      const approveQr2 = await screen.findByRole('button', { name: /approve/i });
      await waitFor(() => expect(approveQr2).toBeEnabled());
      expect(screen.queryByText('Cloud storage ready to add')).not.toBeInTheDocument();
      fireEvent.click(approveQr2);
      expect(await screen.findByRole('heading', { name: 'Match the 3 symbols' })).toBeInTheDocument();
      await confirmMatchingSymbols();
      expect(await screen.findByText('Connected!')).toBeInTheDocument();
      expect(claimedHandoffIds).toEqual([]);
      unmountSecondMount();
      // Also verify a second QR scan in the SAME mount with a NEW ?st= after an earlier claim
      // resets starterHandoffClaimedRef and claims the new token cleanly!
      mocks.approveConnectRequest.mockRejectedValueOnce(new Error('App closed relay'));
      mocks.scannerScanImage.mockResolvedValueOnce({
        data: `https://wallet.enbox.id/connect/app?st=firstClaimedInMount${DEEP_LINK_FRAGMENT}`,
      });
      mocks.fetchConnectRequest.mockResolvedValueOnce(connectRequest);
      const { container: thirdContainer, unmount: unmountThird } = renderWithProviders(<AppConnectPage />, { initialRoute: '/connect/app' });
      const freshInput = thirdContainer.querySelector('input[type="file"]') as HTMLInputElement;
      fireEvent.change(freshInput, { target: { files: [new File(['qr3'], 'qr3.png', { type: 'image/png' })] } });
      expect(await screen.findByText('Cloud storage ready to add')).toBeInTheDocument();
      const approveQr3 = screen.getByRole('button', { name: /approve/i });
      await waitFor(() => expect(approveQr3).toBeEnabled());
      fireEvent.click(approveQr3);
      expect(await screen.findByRole('heading', { name: 'Match the 3 symbols' })).toBeInTheDocument();
      await confirmMatchingSymbols();
      // Storage handoff #1 claimed (starterHandoffClaimedRef became true), then relay failed -> Try Again.
      expect(await screen.findByText('App closed relay')).toBeInTheDocument();
      expect(claimedHandoffIds).toEqual(['firstClaimedInMount']);

      fireEvent.click(screen.getByRole('button', { name: 'Try Again' }));
      mocks.approveConnectRequest.mockImplementationOnce(returnApprovedRequest);
      mocks.scannerScanImage.mockResolvedValueOnce({
        data: `https://wallet.enbox.id/connect/app?st=secondClaimedMount2${DEEP_LINK_FRAGMENT}`,
      });
      mocks.fetchConnectRequest.mockResolvedValueOnce(connectRequest);
      const retryInput = thirdContainer.querySelector('input[type="file"]') as HTMLInputElement;
      fireEvent.change(retryInput, { target: { files: [new File(['qr4'], 'qr4.png', { type: 'image/png' })] } });
      expect(await screen.findByText('Cloud storage ready to add')).toBeInTheDocument();
      const approveQr4 = screen.getByRole('button', { name: /approve/i });
      await waitFor(() => expect(approveQr4).toBeEnabled());
      fireEvent.click(approveQr4);
      expect(await screen.findByRole('heading', { name: 'Match the 3 symbols' })).toBeInTheDocument();
      await confirmMatchingSymbols();
      expect(await screen.findByText('Connected!')).toBeInTheDocument();
      expect(claimedHandoffIds).toEqual(['firstClaimedInMount', 'secondClaimedMount2']);
      unmountThird();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('recovers cleanly from new-wallet onboarding Case A (partial agentDid failure), Case A2 (post-connectVault import failure with 0 profiles), and Case B (non-cancel PublishedIdentitySetupError)', async () => {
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
    const redirectRequest = {
      ...connectRequest,
      delegateDid: undefined,
      reply: {
        mode: 'redirect' as const,
        callbackUrl: 'https://relay.example/connect/callback',
        redirectUri: 'https://app.example/callback',
      },
    };
    mocks.fetchConnectRequest.mockResolvedValue(redirectRequest);
    mocks.approveRedirectConnectRequest.mockResolvedValue({
      request: redirectRequest,
      returnUrl: 'https://app.example/callback#response=ok',
    });
    mocks.createPasskeyVault.mockReset();
    mocks.createPasskeyVault.mockImplementation(
      async (activate: (password: string) => Promise<void>) => activate('wrapped-vault-password'),
    );
    const onboardingAgent = {
      ...mocks.agent,
      agentDid: { uri: 'did:dht:agent-new' },
      rpc: { getServerInfo: vi.fn() },
      sync: { refreshIdentityRouting: vi.fn(async () => {}) },
    };
    mocks.connectVault.mockImplementation(async () => {
      useAuthStore.setState({ agent: onboardingAgent as never, firstTime: false });
      return 'recovery phrase words';
    });

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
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
      if (url.includes('/api/onboarding/storage-handoff/') && (!init?.method || init.method === 'GET')) {
        return new Response(JSON.stringify({
          available: true,
          claimed: false,
          mintUrl: 'https://mint.enbox.id',
          tokenCount: 4,
          grants: sample4Grants,
          expiresAt: '2026-12-01T00:00:00.000Z',
        }), { status: 200 });
      }
      if (url.endsWith('/claim') && init?.method === 'POST') {
        return new Response(JSON.stringify({ mintUrl: 'https://mint.enbox.id', tokens: sample4Tokens }), { status: 200 });
      }
      if (url.endsWith('/confirm') && init?.method === 'POST') {
        return new Response(JSON.stringify({ ok: true, confirmed: true }), { status: 200 });
      }
      return new Response('Not found', { status: 404 });
    });

    try {
      // Case A: agentDid blind-token registration fails on West -> still creates primary profile, connects, and shows storageLeaseWarning without auto-redirecting!
      mocks.authState.firstTime = true;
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
          cause: { failedRegistrations: [{ did: 'did:dht:agent-new', endpoint: 'https://cf-west.dwn.enbox.id' }] },
        }),
      );
      mocks.autoCreateIdentity.mockResolvedValueOnce({ did: { uri: 'did:dht:fresh-case-a' }, metadata: { name: 'Fresh' } });
      setPageUrl(`?st=caseAHandoff12345${DEEP_LINK_FRAGMENT}`);
      const { unmount: unmountCaseA } = renderWithProviders(<AppConnectPage />, {
        initialRoute: `/connect/app?st=caseAHandoff12345${DEEP_LINK_FRAGMENT}`,
      });
      expect(await screen.findByText('Starter cloud storage ready')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: /create wallet & connect/i }));
      expect(await screen.findByText('Connected!')).toBeInTheDocument();
      expect(mocks.autoCreateIdentity).toHaveBeenCalledTimes(1);
      expect(screen.getByRole('status')).toHaveTextContent(/cf-west\.dwn\.enbox\.id/);
      expect(screen.getByRole('status')).toHaveTextContent(/Settings → Storage/i);
      expect(mocks.navigateToRedirectReturn).not.toHaveBeenCalled();
      unmountCaseA();

      // Case A2: post-connectVault vault-import failure with 0 profiles -> NOT deadlocked on disabled Approve; retry via "Create profile & connect" succeeds!
      __resetDeepLinkSessionForTests();
      mocks.authState.firstTime = true;
      mocks.identities = [];
      useAuthStore.setState({ initialized: true, firstTime: true, agent: null });
      mocks.autoCreateIdentity.mockClear();
      mocks.approveRedirectConnectRequest.mockClear();
      mocks.ensureRegistrationForDids.mockResolvedValue(undefined);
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
        .mockRejectedValueOnce(new Error('Vault write interrupted'))
        .mockResolvedValueOnce({ addedCount: 4, addedByAudience: {}, summary: {} });
      mocks.autoCreateIdentity.mockResolvedValueOnce({ did: { uri: 'did:dht:fresh-case-a2' }, metadata: { name: 'Recovered' } });

      setPageUrl(`?st=caseA2Handoff1234${DEEP_LINK_FRAGMENT}`);
      const { unmount: unmountCaseA2 } = renderWithProviders(<AppConnectPage />, {
        initialRoute: `/connect/app?st=caseA2Handoff1234${DEEP_LINK_FRAGMENT}`,
      });
      expect(await screen.findByText('Starter cloud storage ready')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: /create wallet & connect/i }));

      expect(await screen.findByRole('alert')).toHaveTextContent(/Vault write interrupted/i);
      const retryProfileBtn = await screen.findByRole('button', { name: /create profile & connect/i });
      expect(retryProfileBtn).toBeEnabled();
      fireEvent.click(retryProfileBtn);

      expect(await screen.findByText('Connected!')).toBeInTheDocument();
      expect(mocks.autoCreateIdentity).toHaveBeenCalledTimes(1);
      expect(mocks.approveRedirectConnectRequest).toHaveBeenCalledTimes(1);
      unmountCaseA2();

      // Case B: non-cancel PublishedIdentitySetupError during autoCreateIdentity -> surfaces explicit Settings -> Storage / Finish registration guidance!
      __resetDeepLinkSessionForTests();
      mocks.authState.firstTime = true;
      mocks.identities = [];
      useAuthStore.setState({ initialized: true, firstTime: true, agent: null });
      mocks.importDwnStorageTokens.mockResolvedValue({ addedCount: 4, addedByAudience: {}, summary: {} });
      const publishedId = { did: { uri: 'did:dht:published-case-b' }, metadata: { name: 'Half Setup' } };
      mocks.autoCreateIdentity.mockRejectedValueOnce(
        new PublishedIdentitySetupError(publishedId, new Error('West 1 GiB registration failed (503)')),
      );

      setPageUrl(`?st=caseBHandoff12345${DEEP_LINK_FRAGMENT}`);
      renderWithProviders(<AppConnectPage />, {
        initialRoute: `/connect/app?st=caseBHandoff12345${DEEP_LINK_FRAGMENT}`,
      });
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

  it('clears blocking starter storage offer on Mint outage during existing-wallet connect (redirect and direct_post) without confirming handoff so tapping Approve again connects cleanly', async () => {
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
    mocks.authState.firstTime = false;
    mocks.identities = [{ did: { uri: 'did:dht:alice' }, metadata: { name: 'Alice' } }];
    useAuthStore.setState({ initialized: true, firstTime: false, agent: mocks.agent as never });
    const redirectRequest = {
      ...connectRequest,
      delegateDid: undefined,
      reply: {
        mode: 'redirect' as const,
        callbackUrl: 'https://relay.example/connect/callback',
        redirectUri: 'https://app.example/callback',
      },
    };
    mocks.approveRedirectConnectRequest.mockResolvedValue({
      request: redirectRequest,
      returnUrl: 'https://app.example/callback#response=ok',
    });

    let claimCalls = 0;
    let confirmCalls = 0;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      const match = /\/api\/onboarding\/storage-handoff\/([^/]+)(\/claim|\/confirm)?$/.exec(url);
      if (match) {
        const [, , suffix] = match;
        if (!suffix) {
          return new Response(JSON.stringify({
            available: true,
            claimed: false,
            mintUrl: 'https://mint.enbox.id',
            tokenCount: 2,
            grants: sample2Grants,
            expiresAt: '2026-12-01T00:00:00.000Z',
          }), { status: 200 });
        }
        if (suffix === '/claim') {
          claimCalls += 1;
          return new Response(JSON.stringify({ mintUrl: 'https://mint.enbox.id', tokens: sample2Tokens }), { status: 200 });
        }
        if (suffix === '/confirm') {
          confirmCalls += 1;
          return new Response(JSON.stringify({ ok: true, confirmed: true }), { status: 200 });
        }
      }
      return new Response('Not found', { status: 404 });
    });

    try {
      // 1. Redirect mode: Mint outage during import clears offer without confirming, and 2nd Approve connects!
      mocks.fetchConnectRequest.mockResolvedValue(redirectRequest);
      mocks.importDwnStorageTokens.mockReset();
      mocks.importDwnStorageTokens.mockRejectedValue(
        new MintVerificationError('Failed to fetch mint config (503): Service Unavailable', { status: 503 }),
      );
      setPageUrl(`?st=mintOutageRedir123${DEEP_LINK_FRAGMENT}`);
      const { unmount: unmountRedirect } = renderWithProviders(<AppConnectPage />, {
        initialRoute: `/connect/app?st=mintOutageRedir123${DEEP_LINK_FRAGMENT}`,
      });
      expect(await screen.findByText('Cloud storage ready to add')).toBeInTheDocument();

      const approve1 = screen.getByRole('button', { name: /approve/i });
      await waitFor(() => expect(approve1).toBeEnabled());
      fireEvent.click(approve1);

      expect(await screen.findByRole('alert')).toHaveTextContent(STARTER_STORAGE_VERIFICATION_UNAVAILABLE_NOTICE);
      expect(screen.queryByText('Cloud storage ready to add')).not.toBeInTheDocument();
      expect(claimCalls).toBe(1);
      expect(confirmCalls).toBe(0);
      expect(mocks.approveRedirectConnectRequest).not.toHaveBeenCalled();

      // Tap Approve again -> skips cleared offer cleanly and connects without confirming!
      const approve2 = screen.getByRole('button', { name: /approve/i });
      await waitFor(() => expect(approve2).toBeEnabled());
      fireEvent.click(approve2);
      expect(await screen.findByText('Connected!')).toBeInTheDocument();
      expect(claimCalls).toBe(1);
      expect(confirmCalls).toBe(0);
      expect(mocks.approveRedirectConnectRequest).toHaveBeenCalledTimes(1);
      unmountRedirect();

      // 2. direct_post (QR) mode: Mint outage clears offer while preserving verified SAS handshake -> 2nd Approve connects!
      __resetDeepLinkSessionForTests();
      claimCalls = 0;
      confirmCalls = 0;
      mocks.approveConnectRequest.mockClear();
      mocks.startRelayVerificationHandshake.mockClear();
      mocks.startRelayVerificationHandshake.mockImplementation(() => Promise.resolve(makeVerificationHandshake()));
      mocks.fetchConnectRequest.mockResolvedValue(connectRequest);
      setPageUrl(`?st=mintOutageQr12345${DEEP_LINK_FRAGMENT}`);
      renderWithProviders(<AppConnectPage />, {
        initialRoute: `/connect/app?st=mintOutageQr12345${DEEP_LINK_FRAGMENT}`,
      });
      expect(await screen.findByText('Cloud storage ready to add')).toBeInTheDocument();

      const qrApprove1 = screen.getByRole('button', { name: /approve/i });
      await waitFor(() => expect(qrApprove1).toBeEnabled());
      fireEvent.click(qrApprove1);
      expect(await screen.findByRole('heading', { name: 'Match the 3 symbols' })).toBeInTheDocument();
      await confirmMatchingSymbols();

      expect(await screen.findByRole('alert')).toHaveTextContent(STARTER_STORAGE_VERIFICATION_UNAVAILABLE_NOTICE);
      expect(screen.queryByText('Cloud storage ready to add')).not.toBeInTheDocument();
      expect(claimCalls).toBe(1);
      expect(confirmCalls).toBe(0);
      expect(mocks.approveConnectRequest).not.toHaveBeenCalled();

      const qrApprove2 = screen.getByRole('button', { name: /approve/i });
      await waitFor(() => expect(qrApprove2).toBeEnabled());
      fireEvent.click(qrApprove2);
      expect(await screen.findByText('Connected!')).toBeInTheDocument();
      expect(claimCalls).toBe(1);
      expect(confirmCalls).toBe(0);
      expect(mocks.approveConnectRequest).toHaveBeenCalledTimes(1);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
