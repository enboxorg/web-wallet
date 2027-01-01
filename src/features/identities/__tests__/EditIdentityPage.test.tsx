import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient } from '@tanstack/react-query';

import { fireEvent, screen, waitFor } from '@testing-library/react';

import { createMockIdentity, createMockProfile } from '@/__mocks__/enbox-mocks';
import { queryKeys } from '@/enbox/queries/query-keys';
import { POW_REGISTRATION_STATUS } from '@/enbox/registration';
import { POW_PROGRESS_DETAIL } from '@/features/connect/connect-progress';
import { sha256Hex } from '@/lib/dwn-gate';
import { useAuthStore } from '@/stores/auth-store';
import { renderWithProviders } from '@/test-utils';

const testDid = 'did:dht:editable123';

const mocks = vi.hoisted(() => ({
  activeDid                 : 'did:dht:editable123',
  updateProfile             : vi.fn(),
  updateEndpoints           : vi.fn(),
  ensureRegistrationForDids : vi.fn(),
  reconcileIdentitySync     : vi.fn(),
  navigate                  : vi.fn(),
  identities                : [] as any[],
  profile                   : undefined as any,
  endpoints                 : ['https://dwn.example'] as string[],
  getVaultSummary           : vi.fn(),
  claimAndStoreInvite       : vi.fn(),
}));

vi.mock('react-router', async () => {
  const actual = await vi.importActual('react-router');
  return {
    ...actual,
    useParams: () => ({ did: encodeURIComponent(mocks.activeDid) }),
    useNavigate: () => mocks.navigate,
  };
});

vi.mock('@/enbox/hooks/use-identities', () => ({
  useIdentities: () => ({
    data: mocks.identities,
    isLoading: false,
  }),
}));

vi.mock('@/enbox/hooks/use-profile', () => ({
  useProfile: () => ({
    data: mocks.profile,
    isLoading: false,
  }),
}));

vi.mock('@/enbox/hooks/use-dwn-endpoints', () => ({
  useDwnEndpoints: () => ({
    data: mocks.endpoints,
    isLoading: false,
  }),
}));

vi.mock('@/enbox/hooks/use-identity-mutations', () => ({
  useUpdateIdentityProfile: () => ({
    mutateAsync: mocks.updateProfile,
    isPending: false,
  }),
  useUpdateDwnEndpoints: () => ({
    mutateAsync: mocks.updateEndpoints,
    isPending: false,
  }),
}));

vi.mock('@/enbox/blind-token-vault', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/enbox/blind-token-vault')>(),
  getVaultSummary: (...args: unknown[]) => mocks.getVaultSummary(...args),
  claimAndStoreInvite: (...args: unknown[]) => mocks.claimAndStoreInvite(...args),
}));

vi.mock('@/enbox/registration', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/enbox/registration')>(),
  ensureRegistrationForDids: (...args: unknown[]) => mocks.ensureRegistrationForDids(...args),
}));

vi.mock('@/enbox/identity-sync', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/enbox/identity-sync')>(),
  reconcileIdentitySync: (...args: unknown[]) => mocks.reconcileIdentitySync(...args),
}));

import EditIdentityPage from '../EditIdentityPage';

describe('EditIdentityPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.activeDid = testDid;
    mocks.updateProfile.mockResolvedValue(undefined);
    mocks.updateEndpoints.mockResolvedValue(undefined);
    mocks.ensureRegistrationForDids.mockResolvedValue(undefined);
    mocks.reconcileIdentitySync.mockResolvedValue({ changedDids: [], failedDids: [] });
    mocks.identities = [createMockIdentity({ did: testDid, name: 'Personal' })];
    mocks.profile = createMockProfile({
      did: testDid,
      displayName: 'Editable User',
      tagline: 'Original tagline',
      bio: 'Original bio',
    });
    mocks.endpoints = ['https://dwn.example'];
    mocks.getVaultSummary.mockResolvedValue({
      mintUrl: 'https://mint.enbox.id', totalCredits: 0, mintTokenCount: 0,
      expiredMintTokenCount: 0, denominations: [], serviceTokenCounts: {}, totalServiceTokenCount: 0,
    });
    const mockSigner = { algorithm: 'EdDSA', keyId: '#sig-0', sign: vi.fn(async () => new Uint8Array([1, 2, 3, 4])) };
    useAuthStore.setState({
      agent: {
        agentDid: { uri: 'did:dht:agent', getSigner: vi.fn(async () => mockSigner) },
        identity: { get: vi.fn(async () => ({ did: { getSigner: vi.fn(async () => mockSigner) } })) },
      } as never,
    });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(JSON.stringify({ registrationRequirements: [] }), { status: 200 }),
    );
  });

  afterEach(() => { vi.restoreAllMocks(); });

  it('renders inside the app MemoryRouter without a data-router blocker', () => {
    renderWithProviders(<EditIdentityPage />, {
      initialRoute: `/identity/${encodeURIComponent(testDid)}/edit`,
    });

    expect(screen.getByRole('heading', { name: /edit profile/i })).toBeInTheDocument();
    expect(screen.getByDisplayValue('Editable User')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /save changes/i })).toBeInTheDocument();
  });

  it('persists persona changes when edited and trims whitespace', async () => {
    renderWithProviders(<EditIdentityPage />, {
      initialRoute: `/identity/${encodeURIComponent(testDid)}/edit`,
    });

    fireEvent.change(screen.getByLabelText(/persona/i), {
      target: { value: '  Work  ' },
    });
    fireEvent.click(screen.getByRole('button', { name: /save changes/i }));

    await waitFor(() => {
      expect(mocks.updateProfile).toHaveBeenCalledWith({
        did         : testDid,
        persona     : 'Work',
        displayName : 'Editable User',
        tagline     : 'Original tagline',
        bio         : 'Original bio',
        avatar      : undefined,
        hero        : undefined,
      });
    });
  });

  it('omits persona on save when unchanged or blank to avoid no-op metadata errors', async () => {
    renderWithProviders(<EditIdentityPage />, {
      initialRoute: `/identity/${encodeURIComponent(testDid)}/edit`,
    });

    fireEvent.change(screen.getByLabelText(/display name/i), {
      target: { value: 'Renamed User' },
    });
    fireEvent.click(screen.getByRole('button', { name: /save changes/i }));

    await waitFor(() => {
      expect(mocks.updateProfile).toHaveBeenCalledWith({
        did         : testDid,
        displayName : 'Renamed User',
        tagline     : 'Original tagline',
        bio         : 'Original bio',
        avatar      : undefined,
        hero        : undefined,
      });
    });
    expect(mocks.updateProfile.mock.calls[0][0]).not.toHaveProperty('persona');
  });

  it('does not overwrite unsaved form edits when background sync refetches profile or identity data', () => {
    const view = renderWithProviders(<EditIdentityPage />, {
      initialRoute: `/identity/${encodeURIComponent(testDid)}/edit`,
    });

    fireEvent.change(screen.getByLabelText(/display name/i), {
      target: { value: 'Draft Name' },
    });
    fireEvent.change(screen.getByLabelText(/persona/i), {
      target: { value: 'Draft Persona' },
    });
    fireEvent.change(screen.getByLabelText(/tagline/i), {
      target: { value: 'Draft Tagline' },
    });
    fireEvent.change(screen.getByLabelText(/bio/i), {
      target: { value: 'Draft Bio' },
    });

    // Simulate background query invalidation returning fresh object references.
    mocks.identities = [createMockIdentity({ did: testDid, name: 'Personal' })];
    mocks.profile = createMockProfile({
      did: testDid,
      displayName: 'Editable User',
      tagline: 'Original tagline',
      bio: 'Original bio',
    });
    view.rerender(<EditIdentityPage />);

    expect(screen.getByLabelText(/display name/i)).toHaveValue('Draft Name');
    expect(screen.getByLabelText(/persona/i)).toHaveValue('Draft Persona');
    expect(screen.getByLabelText(/tagline/i)).toHaveValue('Draft Tagline');
    expect(screen.getByLabelText(/bio/i)).toHaveValue('Draft Bio');
  });

  it('hydrates untouched fields when profile sync finishes without clobbering edited persona', () => {
    mocks.profile = createMockProfile({
      did: testDid,
      displayName: '',
      tagline: undefined,
      bio: undefined,
      hasProfileRecord: false,
    });
    const view = renderWithProviders(<EditIdentityPage />, {
      initialRoute: `/identity/${encodeURIComponent(testDid)}/edit`,
    });

    fireEvent.change(screen.getByLabelText(/persona/i), {
      target: { value: 'Work' },
    });

    mocks.profile = createMockProfile({
      did: testDid,
      displayName: 'Synced Name',
      tagline: 'Synced Tagline',
      bio: 'Synced Bio',
      hasProfileRecord: true,
    });
    view.rerender(<EditIdentityPage />);

    expect(screen.getByLabelText(/persona/i)).toHaveValue('Work');
    expect(screen.getByLabelText(/display name/i)).toHaveValue('Synced Name');
    expect(screen.getByLabelText(/tagline/i)).toHaveValue('Synced Tagline');
    expect(screen.getByLabelText(/bio/i)).toHaveValue('Synced Bio');
  });

  it('blocks saving with an inline error when clearing an existing persona and resets drafts on DID switch', async () => {
    const view = renderWithProviders(<EditIdentityPage />, {
      initialRoute: `/identity/${encodeURIComponent(testDid)}/edit`,
    });

    fireEvent.change(screen.getByLabelText(/persona/i), {
      target: { value: '   ' },
    });
    fireEvent.click(screen.getByRole('button', { name: /save changes/i }));

    expect(await screen.findByText('Persona name cannot be empty.')).toBeInTheDocument();
    expect(mocks.updateProfile).not.toHaveBeenCalled();

    const otherDid = 'did:dht:second456';
    mocks.activeDid = otherDid;
    mocks.identities = [
      createMockIdentity({ did: testDid, name: 'Personal' }),
      createMockIdentity({ did: otherDid, name: 'Gaming' }),
    ];
    mocks.profile = createMockProfile({
      did: otherDid,
      displayName: 'Second User',
      tagline: 'Second tagline',
      bio: 'Second bio',
    });
    view.rerender(<EditIdentityPage />);

    expect(screen.getByLabelText(/persona/i)).toHaveValue('Gaming');
    expect(screen.getByLabelText(/display name/i)).toHaveValue('Second User');
    expect(screen.queryByText('Persona name cannot be empty.')).not.toBeInTheDocument();
  });

  it('clears profile drafts after profile save so retrying a failed endpoint update does not re-save profile', async () => {
    mocks.updateProfile.mockImplementationOnce(async () => {
      mocks.profile = createMockProfile({
        ...mocks.profile,
        displayName: 'Updated Name',
      });
    });
    mocks.updateEndpoints
      .mockRejectedValueOnce(new Error('DHT publish failed'))
      .mockResolvedValueOnce(undefined);

    const view = renderWithProviders(<EditIdentityPage />, {
      initialRoute: `/identity/${encodeURIComponent(testDid)}/edit`,
    });

    fireEvent.change(screen.getByLabelText(/display name/i), {
      target: { value: 'Updated Name' },
    });
    fireEvent.click(screen.getByRole('button', { name: /add endpoint/i }));
    fireEvent.change(screen.getByLabelText('DWN endpoint 2'), { target: { value: 'https://dwn2.example' } });

    // First submit: profile succeeds (updating cached profile before resolving), endpoints fail.
    fireEvent.click(screen.getByRole('button', { name: /save changes/i }));
    await waitFor(() => expect(mocks.updateProfile).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mocks.updateEndpoints).toHaveBeenCalledTimes(1));
    view.rerender(<EditIdentityPage />);
    expect(screen.getByLabelText(/display name/i)).toHaveValue('Updated Name');

    // Retry submit: only updateEndpoints runs; updateProfile is not called a second time.
    fireEvent.click(screen.getByRole('button', { name: /save changes/i }));
    await waitFor(() => expect(mocks.updateEndpoints).toHaveBeenCalledTimes(2));
    expect(mocks.updateProfile).toHaveBeenCalledTimes(1);
  });

  it('checks authenticated quota before shortfall: re-adding registered/full node needs 0 invite, unknown quota aborts cleanly', async () => {
    vi.restoreAllMocks();
    let quotaMode: 'registered-full' | 'unknown' = 'registered-full';
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url === 'https://cf-east.dwn.enbox.id/info') {
        return new Response(JSON.stringify({
          registrationRequirements: ['blind-token-v1'],
          blindToken: {
            audience: 'dwn-cf-east', issuerUrls: ['https://mint.enbox.id'],
            units: [{ unit: 'storage-50mb-1yr', bytes: 52_428_800, durationSeconds: 31_536_000 }],
          },
        }), { status: 200 });
      }
      if (url === 'https://cf-east.dwn.enbox.id/registration/quota') {
        if (quotaMode === 'unknown') return new Response('{}', { status: 200 });
        return new Response(JSON.stringify({
          did: testDid, registered: true, suspended: false, quotaEnforced: true,
          storage: { usedBytes: 52_428_800, limitBytes: 52_428_800, remainingBytes: 0, messageCount: 5, maxMessages: 1000 },
          leases: [{ leaseId: 'l1', bytes: 52_428_800, expiresAt: '2027-01-01T00:00:00Z', active: true }],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ registrationRequirements: [] }), { status: 200 });
    });

    const { unmount } = renderWithProviders(<EditIdentityPage />, { initialRoute: `/identity/${encodeURIComponent(testDid)}/edit` });
    fireEvent.click(screen.getByRole('button', { name: /add endpoint/i }));
    fireEvent.change(screen.getByLabelText('DWN endpoint 2'), { target: { value: 'https://cf-east.dwn.enbox.id' } });

    expect(await screen.findByText(/Storage is full on/i)).toBeInTheDocument();
    expect(screen.queryByPlaceholderText(/ENBOX-/i)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /save changes/i }));
    await waitFor(() => expect(mocks.updateEndpoints).toHaveBeenCalledWith(expect.objectContaining({
      did: testDid, endpoints: ['https://dwn.example', 'https://cf-east.dwn.enbox.id'],
    })));
    expect(mocks.claimAndStoreInvite).not.toHaveBeenCalled();
    unmount();

    // Unknown quota fails closed on save with 0 invites claimed.
    mocks.updateEndpoints.mockClear();
    quotaMode = 'unknown';
    renderWithProviders(<EditIdentityPage />, { initialRoute: `/identity/${encodeURIComponent(testDid)}/edit` });
    fireEvent.click(screen.getByRole('button', { name: /add endpoint/i }));
    fireEvent.change(screen.getByLabelText('DWN endpoint 2'), { target: { value: 'https://cf-east.dwn.enbox.id' } });
    expect(await screen.findByText('Storage invite')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /save changes/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/Could not verify existing registration status/i);
    expect(mocks.claimAndStoreInvite).not.toHaveBeenCalled();
    expect(mocks.updateEndpoints).not.toHaveBeenCalled();
  });

  it('rejects missing blindToken metadata and incompatible mints up front on EditIdentityPage', async () => {
    vi.restoreAllMocks();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url === 'https://nometa.example/info') {
        return new Response(JSON.stringify({ registrationRequirements: ['blind-token-v1'] }), { status: 200 });
      }
      if (url === 'https://other-mint-node.example/info') {
        return new Response(JSON.stringify({
          registrationRequirements: ['blind-token-v1'],
          blindToken: {
            audience: 'dwn-other', issuerUrls: ['https://other-mint.example'],
            units: [{ unit: 'storage-50mb-1yr', bytes: 52_428_800, durationSeconds: 31_536_000 }],
          },
        }), { status: 200 });
      }
      if (url === 'https://other-mint-node.example/registration/quota') {
        return new Response(JSON.stringify({ did: testDid, registered: false, suspended: false }), { status: 200 });
      }
      return new Response(JSON.stringify({ registrationRequirements: [] }), { status: 200 });
    });

    renderWithProviders(<EditIdentityPage />, { initialRoute: `/identity/${encodeURIComponent(testDid)}/edit` });
    fireEvent.change(screen.getByLabelText('DWN endpoint 1'), { target: { value: 'https://nometa.example' } });
    expect(await screen.findByRole('alert')).toHaveTextContent(/blindToken metadata/i);
    expect(screen.getByRole('button', { name: /save changes/i })).toBeDisabled();

    fireEvent.change(screen.getByLabelText('DWN endpoint 1'), { target: { value: 'https://other-mint-node.example' } });
    expect(await screen.findByRole('alert')).toHaveTextContent(/does not accept storage tokens from mint\.enbox\.id/i);
    expect(screen.queryByPlaceholderText(/ENBOX-/i)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /save changes/i })).toBeDisabled();
  });

  it('reuses a persisted pending registration token on Edit retry without demanding a second invite, while other DIDs still see 0 credits', async () => {
    vi.restoreAllMocks();
    const { BLIND_TOKENS_SECRET_KEY } = await import('@/enbox/blind-token-vault');
    const paidEp = 'https://cf-east.dwn.enbox.id';
    const vaultBytes = new TextEncoder().encode(JSON.stringify({
      version: 2,
      mintUrl: 'https://mint.enbox.id',
      serviceTokens: {
        'dwn-cf-east': [{
          kid: 'dwn-cf-east:storage-1gb-1yr:2026-Q4', msg: 'm-pending', sig: 's-pending',
          addedAt: '2026-11-23T00:00:00.000Z',
        }],
      },
      pendingRegistrations: [{
        did: testDid,
        endpoint: paidEp,
        audience: 'dwn-cf-east',
        tokenIds: ['dwn-cf-east:storage-1gb-1yr:2026-Q4:m-pending'],
        createdAt: '2026-11-23T00:00:00.000Z',
      }],
    }));
    const mockSigner = { algorithm: 'EdDSA', keyId: '#sig-0', sign: vi.fn(async () => new Uint8Array([1, 2, 3, 4])) };
    const secrets = { get: vi.fn(async (k: string) => (k === BLIND_TOKENS_SECRET_KEY ? vaultBytes : undefined)), put: vi.fn(async () => {}) };
    useAuthStore.setState({
      agent: {
        agentDid: { uri: 'did:dht:agent', getSigner: vi.fn(async () => mockSigner) },
        identity: { get: vi.fn(async () => ({ did: { getSigner: vi.fn(async () => mockSigner) } })) },
        secrets,
      } as never,
    });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url === `${paidEp}/info`) {
        return new Response(JSON.stringify({
          registrationRequirements: ['blind-token-v1'],
          blindToken: {
            audience: 'dwn-cf-east', issuerUrls: ['https://mint.enbox.id'],
            units: [{ unit: 'storage-1gb-1yr', bytes: 1024 ** 3, durationSeconds: 31_536_000 }],
          },
        }), { status: 200 });
      }
      if (url === `${paidEp}/registration/quota`) {
        return new Response(JSON.stringify({ did: mocks.activeDid, registered: false, suspended: false }), { status: 200 });
      }
      return new Response(JSON.stringify({ registrationRequirements: [] }), { status: 200 });
    });

    // 1. Same DID retrying the failed paid endpoint: NO invite box, save proceeds directly to updateEndpoints.
    const { unmount } = renderWithProviders(<EditIdentityPage />, { initialRoute: `/identity/${encodeURIComponent(testDid)}/edit` });
    fireEvent.click(screen.getByRole('button', { name: /add endpoint/i }));
    fireEvent.change(screen.getByLabelText('DWN endpoint 2'), { target: { value: paidEp } });
    expect(await screen.findByText('Storage invite')).toBeInTheDocument();
    expect(screen.queryByPlaceholderText(/ENBOX-/i)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /save changes/i }));
    await waitFor(() => expect(mocks.updateEndpoints).toHaveBeenCalledWith(expect.objectContaining({
      did: testDid, endpoints: ['https://dwn.example', paidEp],
    })));
    expect(mocks.claimAndStoreInvite).not.toHaveBeenCalled();
    unmount();

    // 2. Different DID cannot reuse testDid's pending token: sees 0 tokens and invite box is shown.
    mocks.updateEndpoints.mockClear();
    mocks.activeDid = 'did:dht:other-did';
    mocks.identities = [createMockIdentity({ did: 'did:dht:other-did', name: 'Other' })];
    mocks.profile = createMockProfile({ did: 'did:dht:other-did', displayName: 'Other User' });
    renderWithProviders(<EditIdentityPage />, { initialRoute: `/identity/${encodeURIComponent('did:dht:other-did')}/edit` });
    fireEvent.click(screen.getByRole('button', { name: /add endpoint/i }));
    fireEvent.change(screen.getByLabelText('DWN endpoint 2'), { target: { value: paidEp } });
    expect(await screen.findByPlaceholderText(/ENBOX-/i)).toBeInTheDocument();
  });

  it('retries server registration with unchanged endpoints via Finish registration and supports PoW progress + cancel', async () => {
    vi.restoreAllMocks();
    const refreshIdentityRouting = vi.fn(async () => {});
    const ensureIdentityOptions = vi.fn(async () => false);
    const mockSigner = { algorithm: 'EdDSA', keyId: '#sig-0', sign: vi.fn(async () => new Uint8Array([1, 2, 3, 4])) };
    const agent = {
      agentDid: { uri: 'did:dht:agent', getSigner: vi.fn(async () => mockSigner) },
      identity: { get: vi.fn(async () => ({ did: { getSigner: vi.fn(async () => mockSigner) } })) },
      sync: { refreshIdentityRouting, ensureIdentityOptions },
    };
    useAuthStore.setState({ agent: agent as never });

    vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(JSON.stringify({ registrationRequirements: ['proof-of-work-sha256-v0'] }), { status: 200 }),
    );

    let observedSignal: AbortSignal | undefined;
    mocks.ensureRegistrationForDids.mockImplementationOnce((_agent, _eps, _dids, options) => {
      observedSignal = options?.signal;
      options?.onStatus?.(POW_REGISTRATION_STATUS);
      return new Promise<void>((_resolve, reject) => {
        options?.signal?.addEventListener('abort', () => {
          reject(new DOMException('Registration cancelled.', 'AbortError'));
        }, { once: true });
      });
    });

    renderWithProviders(<EditIdentityPage />, {
      initialRoute: `/identity/${encodeURIComponent(testDid)}/edit`,
    });

    const finishBtn = await screen.findByRole('button', { name: /finish registration/i });
    await waitFor(() => expect(finishBtn).toBeEnabled());

    // 1. First click starts PoW, shows PoW progress + Cancel verification, and cancelling aborts immediately.
    fireEvent.click(finishBtn);
    expect(await screen.findByText(POW_REGISTRATION_STATUS)).toBeInTheDocument();
    expect(screen.getByText(POW_PROGRESS_DETAIL)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /cancel verification/i }));
    expect(observedSignal?.aborted).toBe(true);
    expect(await screen.findByText('Server verification cancelled.')).toBeInTheDocument();
    expect(mocks.updateEndpoints).not.toHaveBeenCalled();

    // 2. Retrying Finish registration succeeds without modifying endpoints or republishing the DID document.
    mocks.ensureRegistrationForDids.mockResolvedValueOnce(undefined);
    fireEvent.click(finishBtn);

    await waitFor(() => {
      expect(mocks.ensureRegistrationForDids).toHaveBeenLastCalledWith(
        agent,
        ['https://dwn.example'],
        [testDid],
        expect.objectContaining({
          serverInfoByEndpoint: { 'https://dwn.example': { registrationRequirements: ['proof-of-work-sha256-v0'] } },
          signal: expect.any(AbortSignal),
          onStatus: expect.any(Function),
        }),
      );
    });
    await waitFor(() => expect(mocks.reconcileIdentitySync).toHaveBeenCalledWith(agent, [mocks.identities[0]]));
    await waitFor(() => expect(refreshIdentityRouting).toHaveBeenCalledWith(testDid));
    expect(mocks.updateEndpoints).not.toHaveBeenCalled();
    expect(mocks.updateProfile).not.toHaveBeenCalled();
  });

  it('blocks Finish registration until Terms of Service are accepted, then passes acceptedTermsHashesByEndpoint', async () => {
    vi.restoreAllMocks();
    const termsText = 'Test DWN Terms of Service v2';
    const expectedHash = await sha256Hex(termsText);

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url === 'https://dwn.example/info') {
        return new Response(JSON.stringify({
          registrationRequirements: ['proof-of-work-sha256-v0', 'terms-of-service'],
        }), { status: 200 });
      }
      if (url === 'https://dwn.example/registration/terms-of-service') {
        return new Response(termsText, { status: 200 });
      }
      return new Response('missing', { status: 404 });
    });

    renderWithProviders(<EditIdentityPage />, {
      initialRoute: `/identity/${encodeURIComponent(testDid)}/edit`,
    });

    expect(await screen.findByText(termsText)).toBeInTheDocument();
    const finishBtn = screen.getByRole('button', { name: /finish registration/i });
    expect(finishBtn).toBeDisabled();

    // Editing display name on an already-registered profile is still allowed via Save Changes.
    expect(screen.getByRole('button', { name: /save changes/i })).toBeEnabled();

    // Checking the ToS checkbox enables Finish registration and passes the exact accepted hash.
    fireEvent.click(screen.getByRole('checkbox'));
    await waitFor(() => expect(finishBtn).toBeEnabled());

    fireEvent.click(finishBtn);
    await waitFor(() => {
      expect(mocks.ensureRegistrationForDids).toHaveBeenCalledWith(
        expect.anything(),
        ['https://dwn.example'],
        [testDid],
        expect.objectContaining({
          serverInfoByEndpoint: {
            'https://dwn.example': {
              registrationRequirements: ['proof-of-work-sha256-v0', 'terms-of-service'],
            },
          },
          acceptedTermsHashesByEndpoint: { 'https://dwn.example': expectedHash },
          signal: expect.any(AbortSignal),
          onStatus: expect.any(Function),
        }),
      );
    });
    expect(mocks.updateEndpoints).not.toHaveBeenCalled();
  });

  it('refreshes quotaByEndpoint and invalidates modules after paid Finish registration so no false invite shortfall appears', async () => {
    vi.restoreAllMocks();
    const paidEp = 'https://cf-east.dwn.enbox.id';
    mocks.endpoints = [paidEp];
    let registered = false;
    let remainingTokens = 1;
    let quotaFetchesAfterRegister = 0;
    mocks.getVaultSummary.mockImplementation(async () => ({
      mintUrl: 'https://mint.enbox.id',
      serviceTokensByAudience: remainingTokens > 0
        ? { 'dwn-cf-east': { audience: 'dwn-cf-east', count: remainingTokens, byUnit: { 'storage-1gb-1yr': remainingTokens }, totalBytes: 1024 ** 3 } }
        : {},
      serviceTokensByUnit: remainingTokens > 0 ? { 'dwn-cf-east': { 'storage-1gb-1yr': remainingTokens } } : {},
      totalServiceTokenCount: remainingTokens,
      expiredServiceTokenCount: 0,
    }));
    mocks.ensureRegistrationForDids.mockImplementationOnce(async () => {
      registered = true;
      remainingTokens = 0;
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url === `${paidEp}/info`) {
        return new Response(JSON.stringify({
          registrationRequirements: ['blind-token-v1'],
          blindToken: {
            audience: 'dwn-cf-east', issuerUrls: ['https://mint.enbox.id'],
            units: [{ unit: 'storage-1gb-1yr', bytes: 1024 ** 3, durationSeconds: 31_536_000 }],
          },
        }), { status: 200 });
      }
      if (url === `${paidEp}/registration/quota`) {
        if (registered) quotaFetchesAfterRegister += 1;
        return new Response(JSON.stringify(registered
          ? {
            did: testDid, registered: true, suspended: false, quotaEnforced: true,
            storage: { usedBytes: 0, limitBytes: 52_428_800, remainingBytes: 52_428_800, messageCount: 0, maxMessages: 1000 },
            leases: [{ leaseId: 'l1', bytes: 52_428_800, expiresAt: '2027-01-01T00:00:00Z', active: true }],
          }
          : { did: testDid, registered: false, suspended: false }), { status: 200 });
      }
      return new Response('missing', { status: 404 });
    });

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    renderWithProviders(<EditIdentityPage />, {
      initialRoute: `/identity/${encodeURIComponent(testDid)}/edit`,
      queryClient,
    });

    const finishBtn = await screen.findByRole('button', { name: /finish registration/i });
    await waitFor(() => expect(finishBtn).toBeEnabled());
    expect(screen.queryByPlaceholderText(/ENBOX-/i)).not.toBeInTheDocument();

    fireEvent.click(finishBtn);
    await waitFor(() => expect(mocks.ensureRegistrationForDids).toHaveBeenCalledTimes(1));
    await waitFor(() => {
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.identities.modules(testDid) });
    });

    // Wait for finally's refreshVaultAndPendingState to re-fetch quota with registered: true & 0 remaining credits.
    await waitFor(() => expect(quotaFetchesAfterRegister).toBeGreaterThanOrEqual(1));
    expect(screen.queryByPlaceholderText(/ENBOX-/i)).not.toBeInTheDocument();
    expect(mocks.ensureRegistrationForDids).toHaveBeenCalledWith(
      expect.anything(),
      [paidEp],
      [testDid],
      expect.objectContaining({
        preferredStorageUnit: 'storage-1gb-1yr',
        strictStorageUnit: true,
      }),
    );
  });

  it('requires a storage invite on EditIdentityPage when vault holds only 50 MiB sync tokens for an unregistered profile endpoint', async () => {
    vi.restoreAllMocks();
    const paidEp = 'https://cf-east.dwn.enbox.id';
    mocks.endpoints = [paidEp];
    mocks.getVaultSummary.mockResolvedValue({
      mintUrl: 'https://mint.enbox.id',
      serviceTokensByAudience: {
        'dwn-cf-east': {
          audience: 'dwn-cf-east',
          count: 1,
          byUnit: { 'storage-50mb-1yr': 1 },
          totalBytes: 50 * 1024 * 1024,
        },
      },
      serviceTokensByUnit: {
        'dwn-cf-east': { 'storage-50mb-1yr': 1 },
      },
      totalServiceTokenCount: 1,
      expiredServiceTokenCount: 0,
    });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url === `${paidEp}/info`) {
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
      if (url === `${paidEp}/registration/quota`) {
        return new Response(JSON.stringify({ did: testDid, registered: false, suspended: false }), { status: 200 });
      }
      return new Response('missing', { status: 404 });
    });

    renderWithProviders(<EditIdentityPage />, {
      initialRoute: `/identity/${encodeURIComponent(testDid)}/edit`,
    });
    expect(await screen.findByPlaceholderText(/ENBOX-/i)).toBeInTheDocument();
  });
});
