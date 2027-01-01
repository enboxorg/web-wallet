import { describe, expect, it, vi, beforeEach } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import { renderWithProviders } from '@/test-utils';

const mocks = vi.hoisted(() => {
  const refreshIdentityRouting = vi.fn();
  return {
    toastSuccess: vi.fn(),
    toastError: vi.fn(),
    getVaultSummary: vi.fn(),
    getReusablePendingRegistrationEndpoints: vi.fn(),
    claimAndStoreInvite: vi.fn(),
    refreshMintCredits: vi.fn(),
    redeemStorageBlockForDid: vi.fn(),
    ensureRegistrationForDids: vi.fn(),
    fetchMintConfig: vi.fn(),
    previewInvite: vi.fn(),
    fetchEndpointBlindTokenInfo: vi.fn(),
    fetchEndpointQuota: vi.fn(),
    refreshIdentityRouting,
    mockAgent: {
      agentDid: { uri: 'did:dht:agent' },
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
      ],
    },
    endpointsResult: {
      isLoading: false,
      data: ['https://cf-east.dwn.enbox.id'],
    },
  };
});

vi.mock('sonner', () => ({
  toast: {
    success: mocks.toastSuccess,
    error: mocks.toastError,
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
  getReusablePendingRegistrationEndpoints: mocks.getReusablePendingRegistrationEndpoints,
  claimAndStoreInvite: mocks.claimAndStoreInvite,
  refreshMintCredits: mocks.refreshMintCredits,
  redeemStorageBlockForDid: mocks.redeemStorageBlockForDid,
}));

vi.mock('@/enbox/registration', () => ({
  ensureRegistrationForDids: mocks.ensureRegistrationForDids,
}));

vi.mock('@/lib/blind-tokens', async () => {
  const actual = await vi.importActual<typeof import('@/lib/blind-tokens')>('@/lib/blind-tokens');
  return {
    ...actual,
    fetchMintConfig: mocks.fetchMintConfig,
    previewInvite: mocks.previewInvite,
    fetchEndpointBlindTokenInfo: mocks.fetchEndpointBlindTokenInfo,
    fetchEndpointQuota: mocks.fetchEndpointQuota,
  };
});

import CreditsPage from '../CreditsPage';

const sampleDescriptor = {
  audience: 'dwn-cf-east',
  issuerUrls: ['https://mint.enbox.id'],
  units: [{ unit: 'storage-50mb-1yr', bytes: 50 * 1024 * 1024, durationSeconds: 31_536_000 }],
  registrationUrl: 'https://cf-east.dwn.enbox.id/registration',
  quotaUrl: 'https://cf-east.dwn.enbox.id/registration/quota',
};

describe('CreditsPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.identitiesResult.data = [
      {
        did: { uri: 'did:dht:alice00000000000000000000000000' },
        metadata: { name: 'Personal' },
      },
    ];
    mocks.refreshIdentityRouting.mockResolvedValue(undefined);
    mocks.getReusablePendingRegistrationEndpoints.mockResolvedValue(new Set());
    mocks.ensureRegistrationForDids.mockResolvedValue(undefined);
    mocks.getVaultSummary.mockResolvedValue({
      mintUrl: 'https://mint.enbox.id',
      totalCredits: 5,
      mintTokenCount: 2,
      expiredMintTokenCount: 0,
      denominations: [
        { unit: 'c4', count: 1, creditsPerToken: 4, totalCredits: 4 },
        { unit: 'c1', count: 1, creditsPerToken: 1, totalCredits: 1 },
      ],
      serviceTokenCounts: {},
      totalServiceTokenCount: 0,
    });
    mocks.fetchMintConfig.mockResolvedValue({
      version: 1,
      issuer: 'https://mint.enbox.id',
      suite: 'RSABSSA-SHA384-PSS-Randomized',
      creditValueUsdCents: 25,
      mintDenominations: [
        { unit: 'c1', credits: 1 },
        { unit: 'c4', credits: 4 },
      ],
      tariffs: [{ aud: 'dwn-cf-east', unit: 'storage-50mb-1yr', credits: 1 }],
      currentEpoch: '2026-Q4',
      keys: [
        {
          kty: 'RSA',
          n: 'n',
          e: 'AQAB',
          alg: 'PS384',
          use: 'sig',
          kid: 'dwn-cf-east:storage-50mb-1yr:2026-Q4',
          aud: 'dwn-cf-east',
          unit: 'storage-50mb-1yr',
          epoch: '2026-Q4',
          notAfter: '2027-01-01T00:00:00.000Z',
          redeemBefore: '2028-01-01T00:00:00.000Z',
          active: true,
        },
      ],
      issuedAt: '2026-10-01T00:00:00.000Z',
    });
    mocks.fetchEndpointBlindTokenInfo.mockResolvedValue({
      endpoint: 'https://cf-east.dwn.enbox.id',
      registrationRequirements: ['blind-token-v1'],
      blindToken: sampleDescriptor,
    });
    mocks.fetchEndpointQuota.mockResolvedValue({
      did: 'did:dht:alice00000000000000000000000000',
      registered: true,
      suspended: false,
      quotaEnforced: true,
      storage: {
        usedBytes: 10 * 1024 * 1024,
        limitBytes: 50 * 1024 * 1024,
        remainingBytes: 40 * 1024 * 1024,
        messageCount: 12,
        maxMessages: 0,
      },
      leases: [
        {
          leaseId: 'lease-1',
          bytes: 50 * 1024 * 1024,
          expiresAt: '2027-11-01T00:00:00.000Z',
          active: true,
        },
      ],
    });
  });

  it('displays vault balance, storage quota bar, and active leases', async () => {
    renderWithProviders(<CreditsPage />);

    expect(await screen.findByText('5 credits')).toBeInTheDocument();
    expect(screen.getByText('1 × c4 (4 cr)')).toBeInTheDocument();
    expect(await screen.findByRole('progressbar', { name: /cf-east\.dwn\.enbox\.id/i })).toBeInTheDocument();
    expect(screen.getByText(/10 MiB of 50 MiB used/i)).toBeInTheDocument();
    expect(screen.getByText('Active')).toBeInTheDocument();
  });

  it('previews and claims an invite code into the credit vault', async () => {
    mocks.previewInvite.mockResolvedValue({
      valid: true,
      credits: 16,
      remainingUses: 1,
      expiresAt: null,
    });
    mocks.claimAndStoreInvite.mockResolvedValue({
      addedCredits: 16,
      tokens: [],
      summary: {
        mintUrl: 'https://mint.enbox.id',
        totalCredits: 21,
        mintTokenCount: 3,
        expiredMintTokenCount: 0,
        denominations: [{ unit: 'c16', count: 1, creditsPerToken: 16, totalCredits: 16 }],
        serviceTokenCounts: {},
        totalServiceTokenCount: 0,
      },
    });

    const { user } = renderWithProviders(<CreditsPage />);
    await screen.findByText('5 credits');

    const input = screen.getByLabelText(/invite code/i);
    await user.type(input, 'ENBOX-ALPHA');
    await user.click(screen.getByRole('button', { name: /check invite/i }));

    expect(await screen.findByText(/16 credits \(\$4\.00\)/i)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /claim credits/i }));
    await waitFor(() => {
      expect(mocks.claimAndStoreInvite).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ inviteCode: 'ENBOX-ALPHA' }),
      );
    });
    expect(await screen.findByText('21 credits')).toBeInTheDocument();
  });

  it('adds a storage block and refreshes credits', async () => {
    mocks.redeemStorageBlockForDid.mockResolvedValue({
      registration: { success: true, grantedBytes: 50 * 1024 * 1024, activeLeases: 2 },
      unit: 'storage-50mb-1yr',
      grantedBytes: 50 * 1024 * 1024,
      durationSeconds: 31_536_000,
    });
    mocks.refreshMintCredits.mockResolvedValue({
      mintUrl: 'https://mint.enbox.id',
      totalCredits: 5,
      mintTokenCount: 2,
      expiredMintTokenCount: 0,
      denominations: [],
      serviceTokenCounts: {},
      totalServiceTokenCount: 0,
    });

    const { user } = renderWithProviders(<CreditsPage />);
    const addBtn = await screen.findByRole('button', { name: /add storage block/i });
    await waitFor(() => expect(addBtn).toBeEnabled());

    await user.click(addBtn);
    await waitFor(() => {
      expect(mocks.redeemStorageBlockForDid).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          did: 'did:dht:alice00000000000000000000000000',
          endpoint: 'https://cf-east.dwn.enbox.id',
          descriptor: sampleDescriptor,
        }),
      );
    });

    await user.click(screen.getByRole('button', { name: /refresh credits/i }));
    await waitFor(() => {
      expect(mocks.refreshMintCredits).toHaveBeenCalledTimes(1);
    });
  });

  it('enables Refresh credits when only expired notes exist and shows cleanup toast', async () => {
    mocks.getVaultSummary.mockResolvedValue({
      mintUrl: 'https://mint.enbox.id',
      totalCredits: 0,
      mintTokenCount: 0,
      expiredMintTokenCount: 2,
      denominations: [],
      serviceTokenCounts: {},
      totalServiceTokenCount: 0,
    });
    mocks.refreshMintCredits.mockResolvedValue({
      mintUrl: 'https://mint.enbox.id',
      totalCredits: 0,
      mintTokenCount: 0,
      expiredMintTokenCount: 0,
      denominations: [],
      serviceTokenCounts: {},
      totalServiceTokenCount: 0,
    });

    const { user } = renderWithProviders(<CreditsPage />);
    expect(await screen.findByText(/2 expired notes skipped/i)).toBeInTheDocument();

    const refreshBtn = screen.getByRole('button', { name: /refresh credits/i });
    expect(refreshBtn).toBeEnabled();

    await user.click(refreshBtn);
    await waitFor(() => {
      expect(mocks.refreshMintCredits).toHaveBeenCalledTimes(1);
    });
    expect(mocks.toastSuccess).toHaveBeenCalledWith('Cleaned up expired credit notes');
  });

  it('ignores stale endpoint quota responses when switching profiles', async () => {
    const aliceDid = 'did:dht:alice00000000000000000000000000';
    const bobDid = 'did:dht:bob00000000000000000000000000000';
    mocks.identitiesResult.data = [
      { did: { uri: aliceDid }, metadata: { name: 'Personal' } },
      { did: { uri: bobDid }, metadata: { name: 'Work' } },
    ];

    let resolveAliceQuota!: (value: unknown) => void;
    const aliceQuotaPromise = new Promise((resolve) => {
      resolveAliceQuota = resolve;
    });

    mocks.fetchEndpointQuota.mockImplementation(async ({ didUri }: { didUri: string }) => {
      if (didUri === aliceDid) {
        return aliceQuotaPromise;
      }
      return {
        did: bobDid,
        registered: true,
        suspended: false,
        quotaEnforced: true,
        storage: {
          usedBytes: 20 * 1024 * 1024,
          limitBytes: 50 * 1024 * 1024,
          remainingBytes: 30 * 1024 * 1024,
          messageCount: 5,
          maxMessages: 0,
        },
        leases: [],
      };
    });

    const { user } = renderWithProviders(<CreditsPage />);
    await screen.findByText('5 credits');

    await waitFor(() => {
      expect(mocks.fetchEndpointQuota).toHaveBeenCalledWith(
        expect.objectContaining({ didUri: aliceDid }),
      );
    });

    await user.selectOptions(screen.getByLabelText(/profile/i), bobDid);
    expect(await screen.findByText(/20 MiB of 50 MiB used/i)).toBeInTheDocument();

    resolveAliceQuota({
      did: aliceDid,
      registered: true,
      suspended: false,
      quotaEnforced: true,
      storage: {
        usedBytes: 5 * 1024 * 1024,
        limitBytes: 50 * 1024 * 1024,
        remainingBytes: 45 * 1024 * 1024,
        messageCount: 1,
        maxMessages: 0,
      },
      leases: [],
    });

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.getByText(/20 MiB of 50 MiB used/i)).toBeInTheDocument();
    expect(screen.queryByText(/5 MiB of 50 MiB used/i)).not.toBeInTheDocument();
  });

  it('shows unavailable tariff and disables top-up when mintConfig has no matching tariff', async () => {
    mocks.fetchMintConfig.mockResolvedValue({
      version: 1,
      issuer: 'https://mint.enbox.id',
      suite: 'RSABSSA-SHA384-PSS-Randomized',
      creditValueUsdCents: 25,
      mintDenominations: [{ unit: 'c1', credits: 1 }],
      tariffs: [],
      currentEpoch: '2026-Q4',
      keys: [],
      issuedAt: '2026-10-01T00:00:00.000Z',
    });

    renderWithProviders(<CreditsPage />);

    expect(await screen.findByText('No active storage tariff')).toBeInTheDocument();
    const addBtn = screen.getByRole('button', { name: /add storage block/i });
    expect(addBtn).toBeDisabled();
  });

  it('disables Add storage block and surfaces Resume registration while initial registration is pending', async () => {
    mocks.getReusablePendingRegistrationEndpoints
      .mockResolvedValueOnce(new Set(['https://cf-east.dwn.enbox.id']))
      .mockResolvedValue(new Set());

    const { user } = renderWithProviders(<CreditsPage />);

    const resumeBtn = await screen.findByRole('button', { name: /resume registration/i });
    expect(screen.getByRole('button', { name: /add storage block/i })).toBeDisabled();

    await user.click(resumeBtn);

    await waitFor(() => {
      expect(mocks.ensureRegistrationForDids).toHaveBeenCalledWith(
        mocks.mockAgent,
        ['https://cf-east.dwn.enbox.id'],
        ['did:dht:alice00000000000000000000000000'],
        expect.objectContaining({
          serverInfoByEndpoint: expect.objectContaining({
            'https://cf-east.dwn.enbox.id': expect.objectContaining({
              registrationRequirements: ['blind-token-v1'],
            }),
          }),
        }),
      );
    });
    expect(mocks.redeemStorageBlockForDid).not.toHaveBeenCalled();
    expect(mocks.refreshIdentityRouting).toHaveBeenCalledWith('did:dht:alice00000000000000000000000000');
  });

  it('shows invite-only coming-soon guidance for Enbox Cloud mint and generic operator guidance for third-party mints', async () => {
    const view = renderWithProviders(<CreditsPage />);

    expect(
      await screen.findByText(/invite-only during preview — an invite portal is coming soon/i),
    ).toBeInTheDocument();

    const devLink = screen.getByRole('link', { name: 'dev-wallet.enbox.id' });
    expect(devLink).toHaveAttribute('href', 'https://dev-wallet.enbox.id');
    expect(devLink).toHaveAttribute('target', '_blank');
    expect(devLink).toHaveAttribute('rel', 'noopener noreferrer');
    view.unmount();

    mocks.getVaultSummary.mockResolvedValue({
      mintUrl: 'https://mint.example.com',
      totalCredits: 0,
      mintTokenCount: 0,
      expiredMintTokenCount: 0,
      denominations: [],
      serviceTokenCounts: {},
      totalServiceTokenCount: 0,
    });
    renderWithProviders(<CreditsPage />);

    expect(
      await screen.findByText(/Storage credits for this mint require an invite code from its operator/i),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Enbox Cloud/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/invite portal/i)).not.toBeInTheDocument();
  });
});
