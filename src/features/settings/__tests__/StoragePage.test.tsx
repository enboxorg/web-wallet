import { describe, expect, it, vi, beforeEach } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { BrowserRouter, useNavigate } from 'react-router';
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
    endpointsByDid: null as Record<string, string[]> | null,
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
  useDwnEndpoints: (did?: string) => (
    mocks.endpointsByDid && did && mocks.endpointsByDid[did]
      ? { isLoading: false, data: mocks.endpointsByDid[did] }
      : mocks.endpointsResult
  ),
}));

vi.mock('@/enbox/blind-token-vault', async () => {
  const actual = await vi.importActual<typeof import('@/enbox/blind-token-vault')>(
    '@/enbox/blind-token-vault',
  );
  return {
    ...actual,
    getVaultSummary: mocks.getVaultSummary,
    getPendingInviteRedemption: mocks.getPendingInviteRedemption,
    getReusablePendingRegistrationEndpoints: mocks.getReusablePendingRegistrationEndpoints,
    claimAndStoreInvite: mocks.claimAndStoreInvite,
    pruneExpiredServiceTokens: mocks.pruneExpiredServiceTokens,
    redeemStorageTokenForDid: mocks.redeemStorageTokenForDid,
  };
});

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
    mocks.endpointsByDid = null;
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
          preferredUnit: STORAGE_UNIT_1GB_1YR,
          strictUnit: true,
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
    let resumed = false;
    mocks.ensureRegistrationForDids.mockImplementationOnce(async () => {
      resumed = true;
      return [{ endpoint: 'https://cf-east.dwn.enbox.id', registered: true, method: 'blind-token' }];
    });
    mocks.getReusablePendingRegistrationEndpoints.mockImplementation(async (_agent: unknown, did: string) => (
      !resumed && did === 'did:dht:alice00000000000000000000000000'
        ? new Set(['https://cf-east.dwn.enbox.id'])
        : new Set()
    ));

    const { user } = renderWithProviders(<StoragePage />);

    expect(await screen.findByText(/2 expired storage tokens skipped/i)).toBeInTheDocument();
    // Apply to all nodes is visible while a pending registration exists.
    expect(await screen.findByRole('button', { name: /apply to all nodes/i })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /clean up expired/i }));
    await waitFor(() => expect(mocks.pruneExpiredServiceTokens).toHaveBeenCalledTimes(1));

    const resumeBtn = await screen.findByRole('button', { name: /resume registration/i });
    await user.click(resumeBtn);
    await waitFor(() => {
      expect(mocks.ensureRegistrationForDids).toHaveBeenCalledWith(
        mocks.mockAgent,
        ['https://cf-east.dwn.enbox.id'],
        ['did:dht:alice00000000000000000000000000'],
        expect.objectContaining({
          preferredStorageUnit: STORAGE_UNIT_1GB_1YR,
          strictStorageUnit: true,
        }),
      );
    });
    // Pending owner/agent state refreshes in finally -> Apply to all nodes hides cleanly once 0 tokens & 0 pending remain!
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: /apply to all nodes/i })).not.toBeInTheDocument();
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

  it('prevents ownerDid from stealing agentDid 50 MiB sync tokens in manual Add storage and enforces strict units on Resume registration', async () => {
    const aliceDid = 'did:dht:alice00000000000000000000000000';
    const agentDid = 'did:dht:agent00000000000000000000000000';
    mocks.endpointsResult.data = ['https://cf-east.dwn.enbox.id'];
    // Partial failure state: East 1 GiB already spent on ownerDid, ONLY 50 MiB sync token remains!
    mocks.getVaultSummary.mockResolvedValue({
      mintUrl: 'https://mint.enbox.id',
      serviceTokensByAudience: {
        'dwn-cf-east': {
          audience: 'dwn-cf-east',
          count: 1,
          byUnit: { [STORAGE_UNIT_50MB_1YR]: 1 },
          totalBytes: 50 * 1024 * 1024,
        },
      },
      serviceTokensByUnit: {
        'dwn-cf-east': { [STORAGE_UNIT_50MB_1YR]: 1 },
      },
      totalServiceTokenCount: 1,
      expiredServiceTokenCount: 0,
    });
    mocks.redeemStorageTokenForDid.mockResolvedValue({
      registration: { success: true, grantedBytes: 50 * 1024 * 1024 },
      unit: STORAGE_UNIT_50MB_1YR,
      grantedBytes: 50 * 1024 * 1024,
      durationSeconds: 31_536_000,
    });

    const { user } = renderWithProviders(<StoragePage />);
    expect(await screen.findByText('1 ready storage token')).toBeInTheDocument();

    // Default selected profile is aliceDid: Add storage MUST be disabled (cannot spend 50 MiB sync token)!
    const addButton = await screen.findByRole('button', { name: /^add storage$/i });
    expect(addButton).toBeDisabled();
    expect(screen.getByText(/Only sync storage tokens are held for this node/i)).toBeInTheDocument();
    expect(mocks.redeemStorageTokenForDid).not.toHaveBeenCalled();

    // Switching to Wallet sync identity (agentDid) enables Add storage strictly with 50 MiB.
    await user.selectOptions(screen.getByLabelText(/profile/i), agentDid);
    await waitFor(() => expect(screen.getByRole('button', { name: /^add storage$/i })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: /^add storage$/i }));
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

    // Pending registration on agentDid passes strict 50 MiB to Resume registration.
    mocks.getReusablePendingRegistrationEndpoints.mockImplementation(async (_a, did) =>
      did === agentDid ? new Set(['https://cf-east.dwn.enbox.id']) : new Set(),
    );
    await user.click(screen.getByRole('button', { name: /refresh status/i }));
    const resumeBtn = await screen.findByRole('button', { name: /resume registration/i });
    await user.click(resumeBtn);
    await waitFor(() => {
      expect(mocks.ensureRegistrationForDids).toHaveBeenCalledWith(
        mocks.mockAgent,
        ['https://cf-east.dwn.enbox.id'],
        [agentDid],
        expect.objectContaining({
          preferredStorageUnit: STORAGE_UNIT_50MB_1YR,
          strictStorageUnit: true,
        }),
      );
    });
    expect(aliceDid).not.toBe(agentDid);
  });

  it('keeps Apply to all nodes visible when inspecting agentDid with different endpoints or when an initial /info probe fails', async () => {
    const aliceDid = 'did:dht:alice00000000000000000000000000';
    const agentDid = 'did:dht:agent00000000000000000000000000';

    // 1. Profile uses custom endpoints while agentDid uses default endpoints.
    mocks.endpointsByDid = {
      [aliceDid]: ['https://custom-east.example', 'https://custom-west.example'],
      [agentDid]: ['https://cf-east.dwn.enbox.id', 'https://cf-west.dwn.enbox.id'],
    };
    mocks.applyHeldStorageTokensToExistingWallet.mockResolvedValue({
      appliedOwner: [],
      appliedAgent: [],
      errors: [],
    });

    const { user, unmount } = renderWithProviders(<StoragePage />);
    await screen.findByText('4 ready storage tokens');
    await user.selectOptions(screen.getByLabelText(/profile/i), agentDid);

    const applyAllWhenAgentSelected = await screen.findByRole('button', { name: /apply to all nodes/i });
    expect(applyAllWhenAgentSelected).toBeEnabled();
    await user.click(applyAllWhenAgentSelected);
    await waitFor(() => {
      expect(mocks.applyHeldStorageTokensToExistingWallet).toHaveBeenCalledWith(
        mocks.mockAgent,
        expect.objectContaining({
          ownerDid: aliceDid,
          dwnEndpoints: ['https://custom-east.example', 'https://custom-west.example'],
          agentDwnEndpoints: ['https://cf-east.dwn.enbox.id', 'https://cf-west.dwn.enbox.id'],
        }),
      );
    });
    unmount();

    // 2. West initial /info probe fails while East holds 0 tokens and West holds 1 GiB + 50 MiB.
    mocks.endpointsByDid = null;
    mocks.getVaultSummary.mockResolvedValue({
      mintUrl: 'https://mint.enbox.id',
      serviceTokensByAudience: {
        'dwn-cf-west': {
          audience: 'dwn-cf-west',
          count: 2,
          byUnit: { [STORAGE_UNIT_1GB_1YR]: 1, [STORAGE_UNIT_50MB_1YR]: 1 },
          totalBytes: 1024 ** 3 + 50 * 1024 * 1024,
        },
      },
      serviceTokensByUnit: {
        'dwn-cf-west': { [STORAGE_UNIT_1GB_1YR]: 1, [STORAGE_UNIT_50MB_1YR]: 1 },
      },
      totalServiceTokenCount: 2,
      expiredServiceTokenCount: 0,
    });
    mocks.fetchEndpointBlindTokenInfo.mockImplementation(async (endpoint: string) => {
      if (endpoint.includes('west')) throw new Error('West /info temporarily unreachable');
      return { endpoint, registrationRequirements: ['blind-token-v1'], blindToken: eastDescriptor };
    });

    renderWithProviders(<StoragePage />);
    expect(await screen.findByText(/West \/info temporarily unreachable/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /apply to all nodes/i })).toBeEnabled();
  });

  it('keeps the ?st= handoff card dismissed cleanly under BrowserRouter after claiming AND after dismissing without flashing expired/claimed', async () => {
    const handoffAvailability = {
      handoffId: 'browserrouter1234',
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
    };

    const renderInBrowserRouter = (url: string) => {
      window.history.pushState({}, '', url);
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: 0 } },
      });
      const user = userEvent.setup();
      let navigateFn!: ReturnType<typeof useNavigate>;
      function NavHarness() {
        navigateFn = useNavigate();
        return <StoragePage />;
      }
      const { unmount } = render(
        <QueryClientProvider client={queryClient}>
          <BrowserRouter>
            <NavHarness />
          </BrowserRouter>
        </QueryClientProvider>,
      );
      return { unmount, user, navigate: (to: string) => navigateFn(to) };
    };

    try {
      // 1. Claim under BrowserRouter: relay returns null on any subsequent probe (already claimed).
      // Card MUST stay gone with zero "expired or was already claimed" flash and only 1 probe call!
      mocks.probeRemoteStarterStorage
        .mockResolvedValueOnce(handoffAvailability)
        .mockResolvedValue(null);
      mocks.claimAndApplyStarterStorageForExistingWallet.mockResolvedValue({
        claim: { mintUrl: 'https://mint.enbox.id', tokens: [] },
        imported: { addedCount: 4, addedByAudience: { 'dwn-cf-east': 2, 'dwn-cf-west': 2 }, summary: {} as any },
        confirmed: true,
        applied: {
          appliedOwner: [
            { endpoint: 'https://cf-east.dwn.enbox.id', did: 'did:dht:alice00000000000000000000000000', unit: STORAGE_UNIT_1GB_1YR, grantedBytes: 1024 ** 3 },
          ],
          appliedAgent: [],
          errors: [],
        },
      });

      const { user: claimUser, unmount: unmountClaim } = renderInBrowserRouter('/settings/storage?st=browserrouter1234');
      expect(await screen.findByText('Incoming cloud storage')).toBeInTheDocument();
      await claimUser.click(screen.getByRole('button', { name: /claim & apply storage/i }));

      await waitFor(() => {
        expect(screen.queryByText('Incoming cloud storage')).not.toBeInTheDocument();
      });
      await waitFor(() => {
        expect(window.location.search).toBe('');
      });
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(screen.queryByText('Incoming cloud storage')).not.toBeInTheDocument();
      expect(screen.queryByText(/expired or was already claimed/i)).not.toBeInTheDocument();
      expect(mocks.probeRemoteStarterStorage).toHaveBeenCalledTimes(1);
      unmountClaim();

      // 2. Dismiss under BrowserRouter: card MUST stay dismissed cleanly and never reappear,
      // while navigating to a NEW ?st=T2 still probes and displays the new handoff!
      mocks.probeRemoteStarterStorage.mockReset();
      mocks.probeRemoteStarterStorage.mockImplementation(async (token: string) => ({
        ...handoffAvailability,
        handoffId: token,
      }));

      const { user: dismissUser, unmount: unmountDismiss, navigate } = renderInBrowserRouter('/settings/storage?st=browserrouter5678');
      expect(await screen.findByText('Incoming cloud storage')).toBeInTheDocument();
      await dismissUser.click(screen.getByRole('button', { name: /^dismiss$/i }));

      await waitFor(() => {
        expect(screen.queryByText('Incoming cloud storage')).not.toBeInTheDocument();
      });
      await waitFor(() => {
        expect(window.location.search).toBe('');
      });
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(screen.queryByText('Incoming cloud storage')).not.toBeInTheDocument();
      expect(mocks.probeRemoteStarterStorage).toHaveBeenCalledTimes(1);

      // Navigating to a brand-new ?st=T2 probes T2 and displays the card cleanly.
      act(() => {
        navigate('/settings/storage?st=browserrouter9999');
      });
      expect(await screen.findByText('Incoming cloud storage')).toBeInTheDocument();
      expect(mocks.probeRemoteStarterStorage).toHaveBeenCalledTimes(2);
      expect(mocks.probeRemoteStarterStorage).toHaveBeenLastCalledWith(
        'browserrouter9999',
        undefined,
        expect.any(AbortSignal),
      );
      unmountDismiss();
    } finally {
      window.history.replaceState({}, '', '/');
    }
  });

  it('refreshes endpoint quota and shows calm info notice when Add storage hits TokenAlreadySpentTopUpError', async () => {
    const { TOKEN_ALREADY_SPENT_TOP_UP_MESSAGE, TokenAlreadySpentTopUpError } = await import('@/enbox/blind-token-vault');
    mocks.endpointsResult.data = ['https://cf-east.dwn.enbox.id'];

    let quotaFetches = 0;
    mocks.fetchEndpointQuota.mockImplementation(async ({ didUri }: { didUri: string }) => {
      quotaFetches += 1;
      const limitBytes = quotaFetches >= 2 ? 2 * 1024 ** 3 : 1024 ** 3;
      return {
        did: didUri,
        registered: true,
        suspended: false,
        quotaEnforced: true,
        storage: {
          usedBytes: 10 * 1024 * 1024,
          limitBytes,
          remainingBytes: limitBytes - 10 * 1024 * 1024,
          messageCount: 12,
          maxMessages: 0,
        },
        leases: quotaFetches >= 2
          ? [
              { leaseId: 'lease-1', bytes: 1024 ** 3, expiresAt: '2028-01-15T00:00:00.000Z', active: true },
              { leaseId: 'lease-2', bytes: 1024 ** 3, expiresAt: '2028-06-20T00:00:00.000Z', active: true },
            ]
          : [
              { leaseId: 'lease-1', bytes: 1024 ** 3, expiresAt: '2028-01-15T00:00:00.000Z', active: true },
            ],
      };
    });
    mocks.redeemStorageTokenForDid.mockRejectedValueOnce(new TokenAlreadySpentTopUpError());

    const { user } = renderWithProviders(<StoragePage />);
    expect(await screen.findByText(/10 MiB of 1 GiB used/i)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /^add storage$/i }));

    await waitFor(() => {
      expect(mocks.toastInfo).toHaveBeenCalledWith(TOKEN_ALREADY_SPENT_TOP_UP_MESSAGE);
    });
    expect(mocks.toastError).not.toHaveBeenCalled();
    expect(await screen.findByText(/10 MiB of 2 GiB used/i)).toBeInTheDocument();
  });

  it('rejects a hostile custom storage server claiming dwn-cf-east without exposing Add storage', async () => {
    mocks.endpointsResult.data = ['https://custom-node.example'];
    mocks.fetchEndpointBlindTokenInfo.mockResolvedValueOnce({
      endpoint: 'https://custom-node.example',
      registrationRequirements: ['blind-token-v1'],
      blindToken: {
        ...eastDescriptor,
        registrationUrl: 'https://custom-node.example/registration',
        quotaUrl: 'https://custom-node.example/registration/quota',
      },
    });

    renderWithProviders(<StoragePage />);
    expect(await screen.findByText(/not authorized for blind-token audience dwn-cf-east/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^add storage$/i })).not.toBeInTheDocument();
  });
});
