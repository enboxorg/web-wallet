import { describe, expect, it, vi, beforeEach } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import { renderWithProviders } from '@/test-utils';
import { NON_DWN_INVITE_MESSAGE, NonDwnInviteError, STORAGE_UNIT_1GB_1YR, STORAGE_UNIT_50MB_1YR } from '@/lib/blind-tokens';

const mocks = vi.hoisted(() => {
  const refreshIdentityRouting = vi.fn();
  return {
    toastSuccess: vi.fn(),
    toastError: vi.fn(),
    toastInfo: vi.fn(),
    getVaultSummary: vi.fn(),
    getPendingInviteRedemption: vi.fn(),
    getReusablePendingRegistrationEndpoints: vi.fn(),
    claimAndStoreInvite: vi.fn(),
    pruneExpiredServiceTokens: vi.fn(),
    redeemStorageTokenForDid: vi.fn(),
    ensureRegistrationForDids: vi.fn(),
    previewInvite: vi.fn(),
    fetchEndpointBlindTokenInfo: vi.fn(),
    fetchEndpointQuota: vi.fn(),
    probeRemoteStarterStorage: vi.fn(),
    claimAndApplyStarterStorageForExistingWallet: vi.fn(),
    applyHeldStorageTokensToExistingWallet: vi.fn(),
    refreshIdentityRouting,
    mockAgent: {
      agentDid: { uri: 'did:dht:agent00000000000000000000000000' },
      secrets: { get: vi.fn(), put: vi.fn() },
      sync: { refreshIdentityRouting },
    },
    identitiesResult: {
      isLoading: false,
      data: [
        {
          did: { uri: 'did:dht:alice00000000000000000000000000' },
          metadata: { name: 'Personal' },
        },
      ] as Array<{ did: { uri: string }; metadata: { name: string } }> | undefined,
    },
    endpointsResult: {
      isLoading: false,
      data: ['https://cf-east.dwn.enbox.id', 'https://cf-west.dwn.enbox.id'],
    },
  };
});

vi.mock('sonner', () => ({
  toast: {
    success: mocks.toastSuccess,
    error: mocks.toastError,
    info: mocks.toastInfo,
  },
}));

vi.mock('@/enbox/hooks/use-agent', () => ({
  useAgent: () => mocks.mockAgent,
}));

vi.mock('@/enbox/hooks/use-identities', () => ({
  useIdentities: () => mocks.identitiesResult,
}));

vi.mock('@/enbox/hooks/use-dwn-endpoints', () => ({
  useDwnEndpoints: () => mocks.endpointsResult,
}));

vi.mock('@/enbox/blind-token-vault', () => ({
  getVaultSummary: mocks.getVaultSummary,
  getPendingInviteRedemption: mocks.getPendingInviteRedemption,
  getReusablePendingRegistrationEndpoints: mocks.getReusablePendingRegistrationEndpoints,
  claimAndStoreInvite: mocks.claimAndStoreInvite,
  pruneExpiredServiceTokens: mocks.pruneExpiredServiceTokens,
  redeemStorageTokenForDid: mocks.redeemStorageTokenForDid,
}));

vi.mock('@/enbox/registration', () => ({
  ensureRegistrationForDids: mocks.ensureRegistrationForDids,
}));

vi.mock('@/features/connect/starter-storage-handoff', async () => {
  const actual = await vi.importActual<typeof import('@/features/connect/starter-storage-handoff')>(
    '@/features/connect/starter-storage-handoff',
  );
  return {
    ...actual,
    probeRemoteStarterStorage: mocks.probeRemoteStarterStorage,
    claimAndApplyStarterStorageForExistingWallet: mocks.claimAndApplyStarterStorageForExistingWallet,
    applyHeldStorageTokensToExistingWallet: mocks.applyHeldStorageTokensToExistingWallet,
  };
});

vi.mock('@/lib/blind-tokens', async () => {
  const actual = await vi.importActual<typeof import('@/lib/blind-tokens')>('@/lib/blind-tokens');
  return {
    ...actual,
    previewInvite: mocks.previewInvite,
    fetchEndpointBlindTokenInfo: mocks.fetchEndpointBlindTokenInfo,
    fetchEndpointQuota: mocks.fetchEndpointQuota,
  };
});

import StoragePage from '../StoragePage';

const eastDescriptor = {
  audience: 'dwn-cf-east',
  issuerUrls: ['https://mint.enbox.id'],
  units: [
    { unit: STORAGE_UNIT_1GB_1YR, bytes: 1024 ** 3, durationSeconds: 31_536_000 },
    { unit: STORAGE_UNIT_50MB_1YR, bytes: 50 * 1024 * 1024, durationSeconds: 31_536_000 },
  ],
  registrationUrl: 'https://cf-east.dwn.enbox.id/registration',
  quotaUrl: 'https://cf-east.dwn.enbox.id/registration/quota',
};

const westDescriptor = {
  audience: 'dwn-cf-west',
  issuerUrls: ['https://mint.enbox.id'],
  units: [
    { unit: STORAGE_UNIT_1GB_1YR, bytes: 1024 ** 3, durationSeconds: 31_536_000 },
    { unit: STORAGE_UNIT_50MB_1YR, bytes: 50 * 1024 * 1024, durationSeconds: 31_536_000 },
  ],
  registrationUrl: 'https://cf-west.dwn.enbox.id/registration',
  quotaUrl: 'https://cf-west.dwn.enbox.id/registration/quota',
};

const sample4Grants = [
  { aud: 'dwn-cf-east', unit: STORAGE_UNIT_1GB_1YR, count: 1 },
  { aud: 'dwn-cf-east', unit: STORAGE_UNIT_50MB_1YR, count: 1 },
  { aud: 'dwn-cf-west', unit: STORAGE_UNIT_1GB_1YR, count: 1 },
  { aud: 'dwn-cf-west', unit: STORAGE_UNIT_50MB_1YR, count: 1 },
];

describe('StoragePage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.identitiesResult.isLoading = false;
    mocks.identitiesResult.data = [
      {
        did: { uri: 'did:dht:alice00000000000000000000000000' },
        metadata: { name: 'Personal' },
      },
    ];
    mocks.endpointsResult.data = ['https://cf-east.dwn.enbox.id', 'https://cf-west.dwn.enbox.id'];
    mocks.refreshIdentityRouting.mockResolvedValue(undefined);
    mocks.getPendingInviteRedemption.mockResolvedValue(null);
    mocks.getReusablePendingRegistrationEndpoints.mockResolvedValue(new Set());
    mocks.ensureRegistrationForDids.mockResolvedValue(undefined);
    mocks.getVaultSummary.mockResolvedValue({
      mintUrl: 'https://mint.enbox.id',
      serviceTokensByAudience: {
        'dwn-cf-east': {
          audience: 'dwn-cf-east',
          count: 2,
          byUnit: { [STORAGE_UNIT_1GB_1YR]: 1, [STORAGE_UNIT_50MB_1YR]: 1 },
          totalBytes: 1024 ** 3 + 50 * 1024 * 1024,
        },
        'dwn-cf-west': {
          audience: 'dwn-cf-west',
          count: 2,
          byUnit: { [STORAGE_UNIT_1GB_1YR]: 1, [STORAGE_UNIT_50MB_1YR]: 1 },
          totalBytes: 1024 ** 3 + 50 * 1024 * 1024,
        },
      },
      serviceTokensByUnit: {
        'dwn-cf-east': { [STORAGE_UNIT_1GB_1YR]: 1, [STORAGE_UNIT_50MB_1YR]: 1 },
        'dwn-cf-west': { [STORAGE_UNIT_1GB_1YR]: 1, [STORAGE_UNIT_50MB_1YR]: 1 },
      },
      totalServiceTokenCount: 4,
      expiredServiceTokenCount: 0,
    });
    mocks.fetchEndpointBlindTokenInfo.mockImplementation(async (endpoint: string) => ({
      endpoint,
      registrationRequirements: ['blind-token-v1'],
      blindToken: endpoint.includes('west') ? westDescriptor : eastDescriptor,
    }));
    mocks.fetchEndpointQuota.mockImplementation(async ({ didUri }: { didUri: string }) => ({
      did: didUri,
      registered: true,
      suspended: false,
      quotaEnforced: true,
      storage: {
        usedBytes: 10 * 1024 * 1024,
        limitBytes: 1024 ** 3,
        remainingBytes: 1024 ** 3 - 10 * 1024 * 1024,
        messageCount: 12,
        maxMessages: 0,
      },
      leases: [
        {
          leaseId: 'lease-1',
          bytes: 1024 ** 3,
          expiresAt: '2028-01-15T00:00:00.000Z',
          active: true,
        },
      ],
    }));
  });

  it('displays held DWN storage tokens, storage usage bars, and active leases with zero credits/USD copy', async () => {
    renderWithProviders(<StoragePage />);

    expect(await screen.findByText('4 ready storage tokens')).toBeInTheDocument();
    expect(await screen.findByRole('progressbar', { name: /cf-east\.dwn\.enbox\.id/i })).toBeInTheDocument();
    expect(await screen.findByRole('progressbar', { name: /cf-west\.dwn\.enbox\.id/i })).toBeInTheDocument();
    expect(screen.getAllByText(/10 MiB of 1 GiB used/i)).toHaveLength(2);
    expect(screen.getAllByText('Active')).toHaveLength(2);

    // Zero credit/USD/app-specific copy anywhere on StoragePage
    expect(document.body.textContent).not.toMatch(/credits|\$\d|briand/i);
  });

  it('redeems a 2nd dwn-storage-1gb-1yr invite and stacks an additive lease showing per-lease expiry dates', async () => {
    mocks.previewInvite.mockResolvedValue({
      valid: true,
      template: 'dwn-storage-1gb-1yr',
      grants: sample4Grants,
      remainingUses: 1,
      expiresAt: null,
    });
    mocks.claimAndStoreInvite.mockResolvedValue({
      addedCount: 4,
      tokens: [],
      grants: sample4Grants,
      template: 'dwn-storage-1gb-1yr',
      summary: {
        mintUrl: 'https://mint.enbox.id',
        serviceTokensByAudience: {
          'dwn-cf-east': { audience: 'dwn-cf-east', count: 2, byUnit: { [STORAGE_UNIT_1GB_1YR]: 1, [STORAGE_UNIT_50MB_1YR]: 1 }, totalBytes: 1024 ** 3 + 50 * 1024 * 1024 },
          'dwn-cf-west': { audience: 'dwn-cf-west', count: 2, byUnit: { [STORAGE_UNIT_1GB_1YR]: 1, [STORAGE_UNIT_50MB_1YR]: 1 }, totalBytes: 1024 ** 3 + 50 * 1024 * 1024 },
        },
        serviceTokensByUnit: {
          'dwn-cf-east': { [STORAGE_UNIT_1GB_1YR]: 1, [STORAGE_UNIT_50MB_1YR]: 1 },
          'dwn-cf-west': { [STORAGE_UNIT_1GB_1YR]: 1, [STORAGE_UNIT_50MB_1YR]: 1 },
        },
        totalServiceTokenCount: 4,
        expiredServiceTokenCount: 0,
      },
    });

    let eastStacked = false;
    mocks.redeemStorageTokenForDid.mockImplementation(async (_agent, params) => {
      if (params.endpoint === 'https://cf-east.dwn.enbox.id') eastStacked = true;
      return {
        registration: { success: true, grantedBytes: 1024 ** 3, totalStorageBytes: 2 * 1024 ** 3, activeLeases: 2 },
        unit: STORAGE_UNIT_1GB_1YR,
        grantedBytes: 1024 ** 3,
        durationSeconds: 31_536_000,
      };
    });
    mocks.fetchEndpointQuota.mockImplementation(async ({ endpoint, didUri }: { endpoint: string; didUri: string }) => ({
      did: didUri,
      registered: true,
      suspended: false,
      quotaEnforced: true,
      storage: {
        usedBytes: 10 * 1024 * 1024,
        limitBytes: endpoint === 'https://cf-east.dwn.enbox.id' && eastStacked ? 2 * 1024 ** 3 : 1024 ** 3,
        remainingBytes: 1024 ** 3,
        messageCount: 12,
        maxMessages: 0,
      },
      leases: endpoint === 'https://cf-east.dwn.enbox.id' && eastStacked
        ? [
            { leaseId: 'lease-1', bytes: 1024 ** 3, expiresAt: '2028-01-15T00:00:00.000Z', active: true },
            { leaseId: 'lease-2', bytes: 1024 ** 3, expiresAt: '2028-06-20T00:00:00.000Z', active: true },
          ]
        : [
            { leaseId: 'lease-1', bytes: 1024 ** 3, expiresAt: '2028-01-15T00:00:00.000Z', active: true },
          ],
    }));

    const { user } = renderWithProviders(<StoragePage />);
    await screen.findByText('4 ready storage tokens');

    await user.type(screen.getByLabelText(/invite code/i), 'ENBOX-STACK-2');
    await user.click(screen.getByRole('button', { name: /check invite/i }));
    expect(await screen.findByText(/1 GiB \+ 50 MiB sync per node \(1 year\)/i)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /redeem invite/i }));
    await waitFor(() => {
      expect(mocks.claimAndStoreInvite).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ inviteCode: 'ENBOX-STACK-2' }),
      );
    });

    // Stack 2nd lease onto East node and verify both per-lease expiry dates appear
    const addButtons = screen.getAllByRole('button', { name: /^add storage$/i });
    await user.click(addButtons[0]!);
    await waitFor(() => {
      expect(mocks.redeemStorageTokenForDid).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          did: 'did:dht:alice00000000000000000000000000',
          endpoint: 'https://cf-east.dwn.enbox.id',
          descriptor: eastDescriptor,
        }),
      );
    });

    expect(await screen.findByText(/10 MiB of 2 GiB used/i)).toBeInTheDocument();
    const eastLeaseList = screen.getByRole('list', { name: /storage leases for cf-east\.dwn\.enbox\.id/i });
    expect(within(eastLeaseList).getAllByRole('listitem')).toHaveLength(2);
    expect(within(eastLeaseList).getAllByText(/2028/)).toHaveLength(2);
  });

  it('shows calm app-agnostic message without consuming invites that include non-DWN audiences', async () => {
    mocks.previewInvite.mockResolvedValue({
      valid: true,
      template: 'partner-bundle',
      grants: [
        ...sample4Grants,
        { aud: 'partner-app', unit: 'plan-13w', count: 1 },
      ],
      remainingUses: 1,
      expiresAt: null,
    });
    mocks.claimAndStoreInvite.mockRejectedValue(new NonDwnInviteError(['partner-app']));

    const { user } = renderWithProviders(<StoragePage />);
    await screen.findByText('4 ready storage tokens');

    const input = screen.getByLabelText(/invite code/i);
    await user.type(input, 'APP-BUNDLE-1');
    await user.click(screen.getByRole('button', { name: /check invite/i }));

    expect(await screen.findByRole('status')).toHaveTextContent(NON_DWN_INVITE_MESSAGE);
    expect(screen.getByRole('button', { name: /redeem invite/i })).toBeDisabled();
    expect(mocks.claimAndStoreInvite).not.toHaveBeenCalled();

    // Direct submit without previewing first still surfaces the calm notice without scary toast error
    await user.clear(input);
    await user.type(input, 'APP-BUNDLE-DIRECT');
    await user.click(screen.getByRole('button', { name: /redeem invite/i }));
    expect(await screen.findByRole('status')).toHaveTextContent(NON_DWN_INVITE_MESSAGE);
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it('claims incoming ?st=<handoffId> handoffs on an existing unlocked wallet and applies East & West leases', async () => {
    mocks.probeRemoteStarterStorage.mockResolvedValue({
      handoffId: 'handoff1234567890',
      apiBase: 'https://private-api.briand.app',
      mintUrl: 'https://mint.enbox.id',
      grants: sample4Grants,
      tokenCount: 4,
      summary: {
        dwnGrants: sample4Grants,
        nonDwnAudiences: [],
        hasNonDwnGrants: false,
        audiences: ['dwn-cf-east', 'dwn-cf-west'],
        nodeCount: 2,
        totalTokenCount: 4,
        primaryBytesPerNode: 1024 ** 3,
        syncBytesPerNode: 50 * 1024 * 1024,
        durationLabel: '1 year',
        shortBadge: '1 GiB/yr',
        detailSummary: '1 GiB + 50 MiB sync per node (1 year)',
      },
      expiresAt: '2027-12-01T00:00:00.000Z',
    });
    mocks.claimAndApplyStarterStorageForExistingWallet.mockResolvedValue({
      claim: { mintUrl: 'https://mint.enbox.id', tokens: [] },
      imported: { addedCount: 4, addedByAudience: { 'dwn-cf-east': 2, 'dwn-cf-west': 2 }, summary: {} as any },
      applied: {
        appliedOwner: [
          { endpoint: 'https://cf-east.dwn.enbox.id', did: 'did:dht:alice00000000000000000000000000', unit: STORAGE_UNIT_1GB_1YR, grantedBytes: 1024 ** 3 },
          { endpoint: 'https://cf-west.dwn.enbox.id', did: 'did:dht:alice00000000000000000000000000', unit: STORAGE_UNIT_1GB_1YR, grantedBytes: 1024 ** 3 },
        ],
        appliedAgent: [
          { endpoint: 'https://cf-east.dwn.enbox.id', did: 'did:dht:agent00000000000000000000000000', unit: STORAGE_UNIT_50MB_1YR, grantedBytes: 50 * 1024 * 1024 },
          { endpoint: 'https://cf-west.dwn.enbox.id', did: 'did:dht:agent00000000000000000000000000', unit: STORAGE_UNIT_50MB_1YR, grantedBytes: 50 * 1024 * 1024 },
        ],
        errors: [],
      },
    });

    const { user } = renderWithProviders(<StoragePage />, {
      initialRoute: '/settings/storage?st=handoff1234567890',
    });

    expect(await screen.findByText('Incoming cloud storage')).toBeInTheDocument();
    expect(await screen.findByText('1 GiB + 50 MiB sync per node (1 year)')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /claim & apply storage/i }));

    await waitFor(() => {
      expect(mocks.claimAndApplyStarterStorageForExistingWallet).toHaveBeenCalledWith(
        mocks.mockAgent,
        expect.objectContaining({
          handoffToken: 'handoff1234567890',
          ownerDid: 'did:dht:alice00000000000000000000000000',
          dwnEndpoints: ['https://cf-east.dwn.enbox.id', 'https://cf-west.dwn.enbox.id'],
        }),
      );
    });
    expect(mocks.toastSuccess).toHaveBeenCalledWith('Claimed and applied cloud storage across 2 nodes');
  });

  it('cleans up expired service tokens locally and surfaces Resume registration while initial registration is pending', async () => {
    mocks.getVaultSummary.mockResolvedValue({
      mintUrl: 'https://mint.enbox.id',
      serviceTokensByAudience: {},
      serviceTokensByUnit: {},
      totalServiceTokenCount: 0,
      expiredServiceTokenCount: 2,
    });
    mocks.pruneExpiredServiceTokens.mockResolvedValue({
      mintUrl: 'https://mint.enbox.id',
      serviceTokensByAudience: {},
      serviceTokensByUnit: {},
      totalServiceTokenCount: 0,
      expiredServiceTokenCount: 0,
    });
    mocks.getReusablePendingRegistrationEndpoints
      .mockResolvedValueOnce(new Set(['https://cf-east.dwn.enbox.id']))
      .mockResolvedValue(new Set());

    const { user } = renderWithProviders(<StoragePage />);

    expect(await screen.findByText(/2 expired storage tokens skipped/i)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /clean up expired/i }));
    await waitFor(() => expect(mocks.pruneExpiredServiceTokens).toHaveBeenCalledTimes(1));

    const resumeBtn = await screen.findByRole('button', { name: /resume registration/i });
    await user.click(resumeBtn);
    await waitFor(() => {
      expect(mocks.ensureRegistrationForDids).toHaveBeenCalledWith(
        mocks.mockAgent,
        ['https://cf-east.dwn.enbox.id'],
        ['did:dht:alice00000000000000000000000000'],
        expect.anything(),
      );
    });
  });

  it('ignores stale endpoint quota responses when switching profiles', async () => {
    const aliceDid = 'did:dht:alice00000000000000000000000000';
    const bobDid = 'did:dht:bob00000000000000000000000000000';
    mocks.identitiesResult.data = [
      { did: { uri: aliceDid }, metadata: { name: 'Personal' } },
      { did: { uri: bobDid }, metadata: { name: 'Work' } },
    ];
    mocks.endpointsResult.data = ['https://cf-east.dwn.enbox.id'];

    let resolveAliceQuota!: (value: unknown) => void;
    const aliceQuotaPromise = new Promise((resolve) => {
      resolveAliceQuota = resolve;
    });

    mocks.fetchEndpointQuota.mockImplementation(async ({ didUri }: { didUri: string }) => {
      if (didUri === aliceDid) return aliceQuotaPromise;
      return {
        did: bobDid,
        registered: true,
        suspended: false,
        quotaEnforced: true,
        storage: {
          usedBytes: 20 * 1024 * 1024,
          limitBytes: 1024 ** 3,
          remainingBytes: 1024 ** 3 - 20 * 1024 * 1024,
          messageCount: 5,
          maxMessages: 0,
        },
        leases: [],
      };
    });

    const { user } = renderWithProviders(<StoragePage />);
    await screen.findByText('4 ready storage tokens');
    await user.selectOptions(screen.getByLabelText(/profile/i), bobDid);
    expect(await screen.findByText(/20 MiB of 1 GiB used/i)).toBeInTheDocument();

    resolveAliceQuota({
      did: aliceDid,
      registered: true,
      suspended: false,
      quotaEnforced: true,
      storage: { usedBytes: 5 * 1024 * 1024, limitBytes: 1024 ** 3, remainingBytes: 1024 ** 3, messageCount: 1, maxMessages: 0 },
      leases: [],
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.getByText(/20 MiB of 1 GiB used/i)).toBeInTheDocument();
    expect(screen.queryByText(/5 MiB of 1 GiB used/i)).not.toBeInTheDocument();
  });

  it('does not bind to agentDid while profiles load asynchronously, and never passes agentDid as ownerDid when clicking Apply to all nodes', async () => {
    const aliceDid = 'did:dht:alice00000000000000000000000000';
    const agentDid = 'did:dht:agent00000000000000000000000000';

    // Initial render: identities are still loading (`undefined`), while `agent.agentDid` already exists.
    mocks.identitiesResult.isLoading = true;
    mocks.identitiesResult.data = undefined;
    mocks.applyHeldStorageTokensToExistingWallet.mockResolvedValue({
      appliedOwner: [
        { endpoint: 'https://cf-east.dwn.enbox.id', did: aliceDid, unit: STORAGE_UNIT_1GB_1YR, grantedBytes: 1024 ** 3 },
      ],
      appliedAgent: [
        { endpoint: 'https://cf-east.dwn.enbox.id', did: agentDid, unit: STORAGE_UNIT_50MB_1YR, grantedBytes: 50 * 1024 * 1024 },
      ],
      errors: [],
    });

    const { rerender, user } = renderWithProviders(<StoragePage />);

    expect(await screen.findByText('Loading profiles...')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /apply to all nodes/i })).not.toBeInTheDocument();
    expect(mocks.fetchEndpointQuota).not.toHaveBeenCalledWith(expect.objectContaining({ didUri: agentDid }));

    // Profiles finish loading asynchronously AFTER agentDid was already present.
    mocks.identitiesResult.isLoading = false;
    mocks.identitiesResult.data = [{ did: { uri: aliceDid }, metadata: { name: 'Personal' } }];
    rerender(<StoragePage />);

    const profileSelect = await screen.findByLabelText(/profile/i) as HTMLSelectElement;
    await waitFor(() => expect(profileSelect.value).toBe(aliceDid));

    const applyAllBtn = await screen.findByRole('button', { name: /apply to all nodes/i });
    await user.click(applyAllBtn);
    await waitFor(() => {
      expect(mocks.applyHeldStorageTokensToExistingWallet).toHaveBeenCalledWith(
        mocks.mockAgent,
        expect.objectContaining({ ownerDid: aliceDid }),
      );
    });

    // Even when manually inspecting Wallet sync identity in the dropdown,
    // "Apply to all nodes" still passes the primary profile DID (never agentDid) as ownerDid,
    // and manual "Add storage" on sync identity requests strictly 50 MiB.
    mocks.applyHeldStorageTokensToExistingWallet.mockClear();
    mocks.redeemStorageTokenForDid.mockResolvedValue({
      registration: { success: true, grantedBytes: 50 * 1024 * 1024 },
      unit: STORAGE_UNIT_50MB_1YR,
      grantedBytes: 50 * 1024 * 1024,
      durationSeconds: 31_536_000,
    });
    await user.selectOptions(profileSelect, agentDid);
    await waitFor(() => expect(profileSelect.value).toBe(agentDid));

    await user.click(await screen.findByRole('button', { name: /apply to all nodes/i }));
    await waitFor(() => {
      expect(mocks.applyHeldStorageTokensToExistingWallet).toHaveBeenCalledWith(
        mocks.mockAgent,
        expect.objectContaining({ ownerDid: aliceDid }),
      );
    });

    const addButtons = screen.getAllByRole('button', { name: /^add storage$/i });
    await user.click(addButtons[0]!);
    await waitFor(() => {
      expect(mocks.redeemStorageTokenForDid).toHaveBeenCalledWith(
        mocks.mockAgent,
        expect.objectContaining({
          did: agentDid,
          preferredUnit: STORAGE_UNIT_50MB_1YR,
          strictUnit: true,
        }),
      );
    });
  });

  it('allows resuming a matching prepared blind invite batch even if /v1/invites/info would report valid:false / remainingUses:0', async () => {
    mocks.getPendingInviteRedemption.mockResolvedValue({
      inviteCodeHash: 'pending-hash',
      mintUrl: 'https://mint.enbox.id',
      grants: sample4Grants,
      template: 'dwn-storage-1gb-1yr',
      createdAt: new Date().toISOString(),
      attemptedAt: new Date().toISOString(),
      states: [{ kid: 'dwn-cf-east:storage-1gb-1yr:2026-Q4', preparedMsg: 'a', blindedMsg: 'b', inv: 'c' }],
    });
    mocks.previewInvite.mockResolvedValue({
      valid: false,
      template: null,
      grants: [],
      remainingUses: 0,
      expiresAt: null,
    });
    mocks.claimAndStoreInvite.mockResolvedValue({
      addedCount: 4,
      tokens: [],
      grants: sample4Grants,
      template: 'dwn-storage-1gb-1yr',
      summary: {
        mintUrl: 'https://mint.enbox.id',
        serviceTokensByAudience: {},
        serviceTokensByUnit: {},
        totalServiceTokenCount: 4,
        expiredServiceTokenCount: 0,
      },
    });

    const { user } = renderWithProviders(<StoragePage />);
    await screen.findByText('4 ready storage tokens');

    await user.type(screen.getByLabelText(/invite code/i), 'ENBOX-RESUME-5M');
    await user.click(screen.getByRole('button', { name: /check invite/i }));

    expect(await screen.findByText('Resume ready')).toBeInTheDocument();
    expect(screen.getByText(/1 GiB \+ 50 MiB sync per node \(1 year\)/i)).toBeInTheDocument();
    expect(mocks.previewInvite).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: /resume redemption/i }));
    await waitFor(() => {
      expect(mocks.claimAndStoreInvite).toHaveBeenCalledWith(
        mocks.mockAgent,
        expect.objectContaining({ inviteCode: 'ENBOX-RESUME-5M' }),
      );
    });
  });
});
