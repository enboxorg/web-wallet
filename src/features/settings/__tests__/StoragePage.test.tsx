import { StrictMode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';

const mocks = vi.hoisted(() => ({
  agent: {
    agentDid: { uri: 'did:dht:agent' },
    secrets: { get: vi.fn(), put: vi.fn() },
    sync: { refreshIdentityRouting: vi.fn().mockResolvedValue(undefined) },
  },
  identities: [{ did: { uri: 'did:dht:owner1' }, metadata: { name: 'Personal' } }],
  endpoints: ['https://cf-east.dwn.enbox.id', 'https://cf-west.dwn.enbox.id'],
  getVaultSummary: vi.fn(),
  getReusablePendingRegistrationEndpoints: vi.fn(),
  fetchEndpointBlindTokenInfo: vi.fn(),
  fetchEndpointQuota: vi.fn(),
  checkInviteCode: vi.fn(),
  previewStorageHandoff: vi.fn(),
  redeemStorageGrant: vi.fn(),
  depositStoredTokensForTargets: vi.fn(),
  applyStorageHandoff: vi.fn(),
  ensureRegistrationForDids: vi.fn(),
}));

vi.mock('@/enbox/hooks/use-agent', () => ({ useAgent: () => mocks.agent }));
vi.mock('@/enbox/hooks/use-identities', () => ({
  useIdentities: () => ({ data: mocks.identities, isLoading: false }),
}));
vi.mock('@/enbox/hooks/use-dwn-endpoints', () => ({
  useDwnEndpoints: () => ({ data: mocks.endpoints, isLoading: false }),
}));
vi.mock('@/lib/blind-tokens', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/blind-tokens')>(),
  fetchEndpointBlindTokenInfo: mocks.fetchEndpointBlindTokenInfo,
  fetchEndpointQuota: mocks.fetchEndpointQuota,
  checkInviteCode: mocks.checkInviteCode,
  previewStorageHandoff: mocks.previewStorageHandoff,
}));
vi.mock('@/enbox/blind-token-vault', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/enbox/blind-token-vault')>(),
  getVaultSummary: mocks.getVaultSummary,
  getReusablePendingRegistrationEndpoints: mocks.getReusablePendingRegistrationEndpoints,
  redeemStorageGrant: mocks.redeemStorageGrant,
  depositStoredTokensForTargets: mocks.depositStoredTokensForTargets,
}));
vi.mock('@/enbox/registration', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/enbox/registration')>(),
  ensureRegistrationForDids: mocks.ensureRegistrationForDids,
}));
vi.mock('@/features/connect/storage-handoff', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/features/connect/storage-handoff')>(),
  applyStorageHandoff: mocks.applyStorageHandoff,
}));

import { summarizeBlindTokenVault } from '@/enbox/blind-token-vault';
import StoragePage from '../StoragePage';

function LocationDisplay() {
  const loc = useLocation();
  return <div data-testid="loc-search">{loc.search}</div>;
}

function renderStorage(initialEntry = '/storage', strict = false) {
  const tree = (
    <MemoryRouter initialEntries={[initialEntry]}>
      <Routes>
        <Route path="/storage" element={<><StoragePage /><LocationDisplay /></>} />
      </Routes>
    </MemoryRouter>
  );
  return render(strict ? <StrictMode>{tree}</StrictMode> : tree);
}

describe('StoragePage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.identities = [{ did: { uri: 'did:dht:owner1' }, metadata: { name: 'Personal' } }];
    mocks.getVaultSummary.mockResolvedValue({ totalTokens: 0, expiredTokenCount: 0, byAudience: {} });
    mocks.getReusablePendingRegistrationEndpoints.mockResolvedValue(new Set());
    mocks.fetchEndpointBlindTokenInfo.mockImplementation(async (endpoint: string) => ({
      endpoint,
      registrationRequirements: ['blind-token-v1'],
      blindToken: {
        audience: endpoint.includes('east') ? 'dwn-cf-east' : 'dwn-cf-west',
        issuerUrls: ['https://mint.enbox.id'],
        units: [{ unit: 'storage-1gb-1yr', bytes: 1024 ** 3, durationSeconds: 31_536_000 }],
        registrationUrl: `${endpoint}/registration`,
        quotaUrl: `${endpoint}/registration/quota`,
      },
    }));
    mocks.fetchEndpointQuota.mockResolvedValue({
      did: 'did:dht:owner1',
      registered: true,
      suspended: false,
      quotaEnforced: true,
      storage: { usedBytes: 100 * 1024 ** 2, limitBytes: 1024 ** 3, remainingBytes: 924 * 1024 ** 2, messageCount: 10, maxMessages: 0 },
      leases: [{ leaseId: 'lease-1', bytes: 1024 ** 3, expiresAt: '2027-10-01T00:00:00.000Z', active: true }],
    });
  });

  it('shows per-profile DWN storage usage/limit and lease expiry with zero dollars or credits', async () => {
    renderStorage();
    expect(screen.getByRole('heading', { name: 'Storage' })).toBeInTheDocument();
    await waitFor(() => expect(screen.getAllByText(/100 MiB of 1\.0 GiB used/i)).toHaveLength(2));
    expect(screen.getAllByText(/Active/i).length).toBeGreaterThanOrEqual(2);
    expect(document.body.textContent).not.toMatch(/\$/);
    expect(document.body.textContent).not.toMatch(/\bcredits?\b/i);
  });

  it('redeems an invite code (scope: storage) and deposits to active profile ownerDid + agentDid', async () => {
    const user = userEvent.setup();
    mocks.checkInviteCode.mockResolvedValue({
      valid: true, checkedCode: 'ENBOX-STORAGE-1', expiresAt: null,
      scopes: { storage: { remainingUses: 1, grants: [{ aud: 'dwn-cf-east', unit: 'storage-1gb-1yr', count: 1 }] } },
    });
    mocks.redeemStorageGrant.mockResolvedValue({
      tokens: [{ kid: 'dwn-cf-east:storage-1gb-1yr:2026-Q4', msg: 'm1', sig: 's1', aud: 'dwn-cf-east', unit: 'storage-1gb-1yr', addedAt: '2026-11-01T00:00:00.000Z' }],
      grants: [],
      summary: { totalTokens: 2, expiredTokenCount: 0, byAudience: {} },
    });
    mocks.depositStoredTokensForTargets.mockResolvedValue({
      deposited: [{ endpoint: 'https://cf-east.dwn.enbox.id', did: 'did:dht:owner1', unit: 'storage-1gb-1yr', count: 1, registration: { success: true } }],
      alreadySpent: 0, failed: [], remainingTokens: 0,
    });

    renderStorage();
    await user.type(screen.getByLabelText('Invite code'), 'ENBOX-STORAGE-1');
    await user.click(screen.getByRole('button', { name: 'Check invite' }));
    expect(await screen.findByText('1 GB cloud storage for 1 year')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Add storage' }));
    await waitFor(() => expect(mocks.redeemStorageGrant).toHaveBeenCalledWith(mocks.agent, { code: 'ENBOX-STORAGE-1', ownerDid: 'did:dht:owner1' }));
    expect(mocks.depositStoredTokensForTargets).toHaveBeenCalledWith(mocks.agent, {
      ownerDid: 'did:dht:owner1',
      agentDid: 'did:dht:agent',
      endpoints: ['https://cf-east.dwn.enbox.id', 'https://cf-west.dwn.enbox.id'],
      tokenIds: ['dwn-cf-east:storage-1gb-1yr:2026-Q4:m1'],
    });
  });

  it('shows Retry pending deposits when vault holds unspent tokens', async () => {
    const user = userEvent.setup();
    mocks.getVaultSummary.mockResolvedValue({
      totalTokens: 2, expiredTokenCount: 0,
      byAudience: { 'dwn-cf-east': { 'storage-1gb-1yr': 1 }, 'dwn-cf-west': { 'storage-1gb-1yr': 1 } },
    });
    mocks.depositStoredTokensForTargets.mockResolvedValue({
      deposited: [{ endpoint: 'https://cf-east.dwn.enbox.id', did: 'did:dht:owner1', unit: 'storage-1gb-1yr', count: 1, registration: { success: true } }],
      alreadySpent: 0, failed: [], remainingTokens: 0,
    });

    renderStorage();
    const retryBtn = await screen.findByRole('button', { name: /retry pending deposits/i });
    await user.click(retryBtn);
    await waitFor(() => expect(mocks.depositStoredTokensForTargets).toHaveBeenCalledWith(mocks.agent, {
      ownerDid: 'did:dht:owner1',
      agentDid: 'did:dht:agent',
      endpoints: ['https://cf-east.dwn.enbox.id', 'https://cf-west.dwn.enbox.id'],
    }));
  });

  it('surfaces an unexpired handoff pendingRedeem even with 0 tokens and replays + deposits it on Retry', async () => {
    const user = userEvent.setup();
    mocks.getVaultSummary.mockResolvedValue({
      totalTokens: 0, expiredTokenCount: 0, byAudience: {}, pendingHandoffId: 'handoffDropped24',
    });
    mocks.redeemStorageGrant.mockResolvedValue({
      tokens: [{ kid: 'dwn-cf-east:storage-1gb-1yr:2026-Q4', msg: 'm-replay', sig: 's1', aud: 'dwn-cf-east', unit: 'storage-1gb-1yr', addedAt: '2026-11-01T00:00:00.000Z' }],
      grants: [],
      summary: { totalTokens: 1, expiredTokenCount: 0, byAudience: {} },
    });
    mocks.depositStoredTokensForTargets.mockResolvedValue({
      deposited: [{ endpoint: 'https://cf-east.dwn.enbox.id', did: 'did:dht:owner1', unit: 'storage-1gb-1yr', count: 1, registration: { success: true } }],
      alreadySpent: 0, failed: [], remainingTokens: 0,
    });

    renderStorage();
    expect(await screen.findByText(/included storage grant is ready to finish redeeming/i)).toBeInTheDocument();
    await waitFor(() => expect(mocks.getVaultSummary).toHaveBeenCalledWith(mocks.agent, expect.any(Number), ['did:dht:owner1', 'did:dht:agent']));

    await user.click(screen.getByRole('button', { name: /retry pending deposits/i }));
    await waitFor(() => expect(mocks.redeemStorageGrant).toHaveBeenCalledWith(mocks.agent, { handoffId: 'handoffDropped24', ownerDid: 'did:dht:owner1' }));
    expect(mocks.depositStoredTokensForTargets).toHaveBeenCalledWith(mocks.agent, {
      ownerDid: 'did:dht:owner1',
      agentDid: 'did:dht:agent',
      endpoints: ['https://cf-east.dwn.enbox.id', 'https://cf-west.dwn.enbox.id'],
      tokenIds: ['dwn-cf-east:storage-1gb-1yr:2026-Q4:m-replay'],
    });
  });

  it('hides Alice targetOwnerDid pending handoff from Bob so Bob cannot see or trigger Retry', async () => {
    const user = userEvent.setup();
    mocks.identities = [
      { did: { uri: 'did:dht:alice' }, metadata: { name: 'Alice' } },
      { did: { uri: 'did:dht:bob' }, metadata: { name: 'Bob' } },
    ];
    const vault = {
      version: 2 as const,
      tokens: [],
      pendingRedeem: {
        key: 'handoff:aliceOnly24', requestId: 'req-alice', targetOwnerDid: 'did:dht:alice',
        prepared: [{ kid: 'dwn-cf-east:storage-1gb-1yr:2026-Q4', preparedMsg: 'a', blindedMsg: 'b', inv: 'c' }],
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
    };
    mocks.getVaultSummary.mockImplementation(async (_agent, nowMs, targetDids) =>
      summarizeBlindTokenVault(vault, nowMs, targetDids));

    renderStorage();
    expect(await screen.findByRole('button', { name: /retry pending deposits/i })).toBeInTheDocument();

    await user.selectOptions(screen.getByLabelText('Profile'), 'did:dht:bob');
    await waitFor(() => expect(screen.queryByRole('button', { name: /retry pending deposits/i })).not.toBeInTheDocument());
    expect(mocks.redeemStorageGrant).not.toHaveBeenCalled();
  });

  it('handles /storage?st=<handoffId> cleanly under StrictMode, strips ?st= from URL, previews and applies handoff', async () => {
    const user = userEvent.setup();
    mocks.previewStorageHandoff.mockResolvedValue({
      valid: true, scope: 'storage',
      grants: [{ aud: 'dwn-cf-east', unit: 'storage-1gb-1yr', count: 1 }],
      expiresAt: '2027-01-01T00:00:00.000Z',
    });
    mocks.applyStorageHandoff.mockResolvedValue({
      status: 'applied', grants: [{ aud: 'dwn-cf-east', unit: 'storage-1gb-1yr', count: 1 }],
      deposited: [{ endpoint: 'https://cf-east.dwn.enbox.id', did: 'did:dht:owner1', unit: 'storage-1gb-1yr', count: 1, registration: { success: true } }],
      alreadySpent: 0, failed: [], remainingTokens: 0,
    });

    renderStorage('/storage?st=handoffStrictMode24', true);
    expect(await screen.findByText('Includes 1 GB cloud storage for 1 year')).toBeInTheDocument();
    expect(mocks.previewStorageHandoff).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('loc-search').textContent).toBe('');

    await user.click(screen.getByRole('button', { name: 'Apply storage' }));
    await waitFor(() => expect(mocks.applyStorageHandoff).toHaveBeenCalledWith({
      handoffId: 'handoffStrictMode24',
      ownerDid: 'did:dht:owner1',
      agentDid: 'did:dht:agent',
      endpoints: ['https://cf-east.dwn.enbox.id', 'https://cf-west.dwn.enbox.id'],
      vault: mocks.agent,
    }));
  });
});
