import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { sha256Hex } from '@/lib/dwn-gate';
import { useAuthStore } from '@/stores/auth-store';
import CreateIdentityPage from '../CreateIdentityPage';

const mocks = vi.hoisted(() => ({
  dwnEndpoints: ['https://actor-a.example/dwn'],
  mutateAsync: vi.fn(),
  getVaultSummary: vi.fn(),
}));

vi.mock('@/enbox/hooks/use-auth', () => ({ useAuth: () => ({ dwnEndpoints: mocks.dwnEndpoints }) }));
vi.mock('@/enbox/hooks/use-identity-mutations', () => ({
  useCreateIdentity: () => ({ error: null, isPending: false, mutateAsync: mocks.mutateAsync }),
}));
vi.mock('@/enbox/blind-token-vault', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/enbox/blind-token-vault')>(),
  getVaultSummary: (...args: unknown[]) => mocks.getVaultSummary(...args),
}));
vi.mock('@/lib/identity-generators', () => ({
  generateName: () => 'Test Identity',
  generateAvatar: async () => new Blob(['avatar'], { type: 'image/png' }),
  generateBanner: async () => new Blob(['banner'], { type: 'image/png' }),
}));
vi.mock('@/components/ui/AvatarUpload', () => ({ AvatarUpload: () => <div /> }));
vi.mock('@/components/ui/BannerUpload', () => ({ BannerUpload: () => <div /> }));

describe('CreateIdentityPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.dwnEndpoints = ['https://actor-a.example/dwn'];
    mocks.mutateAsync.mockResolvedValue({ did: { uri: 'did:dht:created' } });
    mocks.getVaultSummary.mockResolvedValue({
      mintUrl: 'https://mint.enbox.id',
      serviceTokensByAudience: {},
      serviceTokensByUnit: {},
      totalServiceTokenCount: 0,
      expiredServiceTokenCount: 0,
    });
    useAuthStore.setState({ agent: { agentDid: { uri: 'did:dht:agent' } } as never });
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:preview');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(JSON.stringify({ registrationRequirements: [] }), { status: 200 }),
    );
  });

  afterEach(() => { vi.restoreAllMocks(); });

  it('starts a new identity with the wallet DWN defaults', async () => {
    render(<MemoryRouter><CreateIdentityPage /></MemoryRouter>);
    expect(await screen.findByDisplayValue('https://actor-a.example/dwn')).toBeInTheDocument();
  });

  it('requires ToS acceptance before creating and forwards validated serverInfo + ToS hash', async () => {
    vi.restoreAllMocks();
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:preview');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const hash = await sha256Hex('Terms v1');
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      if (String(input).endsWith('/terms-of-service')) return new Response('Terms v1', { status: 200 });
      return new Response(JSON.stringify({ registrationRequirements: ['proof-of-work-sha256-v0', 'terms-of-service'] }), { status: 200 });
    });

    render(<MemoryRouter><CreateIdentityPage /></MemoryRouter>);
    const checkbox = await screen.findByRole('checkbox', { name: /accept the terms of service/i });
    const btn = screen.getByRole('button', { name: /create profile/i });
    expect(btn).toBeDisabled();
    fireEvent.click(checkbox);
    fireEvent.click(btn);

    await waitFor(() => expect(mocks.mutateAsync).toHaveBeenCalledWith(expect.objectContaining({
      dwnEndpoints: ['https://actor-a.example/dwn'],
      acceptedTermsHashesByEndpoint: { 'https://actor-a.example/dwn': hash },
    })));
  });

  it('blocks incompatible-mint endpoints instead of demanding an invite', async () => {
    vi.restoreAllMocks();
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:preview');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(JSON.stringify({
      registrationRequirements: ['blind-token-v1'],
      blindToken: {
        audience: 'dwn-other', issuerUrls: ['https://other-mint.example'],
        units: [{ unit: 'storage-50mb-1yr', bytes: 50 * 1024 * 1024, durationSeconds: 31_536_000 }],
      },
    }), { status: 200 }));

    render(<MemoryRouter><CreateIdentityPage /></MemoryRouter>);
    expect(await screen.findByRole('alert')).toHaveTextContent(/does not accept storage tokens from mint\.enbox\.id/i);
    expect(screen.queryByPlaceholderText(/ENBOX-/i)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /create profile/i })).toBeDisabled();
  });

  it('shows validation error and disables submit when all DWN endpoints are removed', async () => {
    render(<MemoryRouter><CreateIdentityPage /></MemoryRouter>);
    await screen.findByDisplayValue('https://actor-a.example/dwn');
    fireEvent.click(screen.getByRole('button', { name: /remove dwn endpoint 1/i }));

    expect(await screen.findByRole('alert')).toHaveTextContent(/add at least one dwn endpoint/i);
    expect(screen.getByRole('button', { name: /create profile/i })).toBeDisabled();
  });

  it('requires a storage invite for a new profile even when vault holds unspent 50 MiB sync tokens', async () => {
    vi.restoreAllMocks();
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:preview');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    mocks.dwnEndpoints = ['https://cf-east.dwn.enbox.id'];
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
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(JSON.stringify({
      registrationRequirements: ['blind-token-v1'],
      blindToken: {
        audience: 'dwn-cf-east',
        issuerUrls: ['https://mint.enbox.id'],
        units: [
          { unit: 'storage-1gb-1yr', bytes: 1024 ** 3, durationSeconds: 31_536_000 },
          { unit: 'storage-50mb-1yr', bytes: 50 * 1024 * 1024, durationSeconds: 31_536_000 },
        ],
      },
    }), { status: 200 }));

    render(<MemoryRouter><CreateIdentityPage /></MemoryRouter>);
    // 50 MiB sync token must NOT satisfy Profile 2's 1 GiB storage need -> invite input is required!
    expect(await screen.findByPlaceholderText(/ENBOX-/i)).toBeInTheDocument();
  });
});
