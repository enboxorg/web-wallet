import { createElement } from 'react';
import type { SyncEvent } from '@enbox/agent';

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { sha256Hex } from '@/lib/dwn-gate';
import { useAuthStore } from '@/stores/auth-store';
import { useTermsRepairStore } from '@/stores/terms-repair-store';
import { TermsUpdatePromptDialog } from '@/components/ui/TermsUpdatePromptDialog';
import {
  isRepairableRegistrationFailure,
  repairRegistrationFromSyncEvent,
} from '../registration-repair';

const mocks = vi.hoisted(() => ({
  ensureRegistrationForDids: vi.fn(),
}));

vi.mock('../registration', () => ({
  ensureRegistrationForDids: mocks.ensureRegistrationForDids,
}));

function repairFailedEvent(
  error: string,
  overrides: Partial<SyncEvent> = {},
): SyncEvent {
  return {
    type           : 'repair:failed',
    tenantDid      : 'did:dht:alice',
    remoteEndpoint : 'https://DWN.example/',
    attempt        : 1,
    error,
    ...overrides,
  } as SyncEvent;
}

function createAgent() {
  const calls: string[] = [];
  return {
    calls,
    sync: {
      refreshIdentityRouting: vi.fn(async () => {
        calls.push('sync:refresh-routing');
      }),
    },
  };
}

describe('registration repair', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useTermsRepairStore.getState().reset();
    useAuthStore.setState({ agent: null });
    mocks.ensureRegistrationForDids.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    useTermsRepairStore.getState().reset();
  });

  it.each([
    'SyncDurableFeedReconciler: MessagesQuery failed: 401 Not a registered tenant.',
    'SyncEngineLevel: MessagesSubscribe failed: 401 Agreed terms-of-service is outdated.',
  ])('recognizes a definitive registration rejection: %s', (error) => {
    expect(isRepairableRegistrationFailure(error)).toBe(true);
  });

  it.each([
    'SyncEngineLevel: MessagesSubscribe failed: 401 Tenant is suspended.',
    'SyncEngineLevel: MessagesSubscribe failed: 401 Unauthorized.',
    'Not a registered tenant.',
    '401 Not a registered tenant. Retrying after a transport failure.',
    'WebSocket connection closed unexpectedly',
  ])('rejects a non-repairable sync failure: %s', (error) => {
    expect(isRepairableRegistrationFailure(error)).toBe(false);
  });

  it('registers the rejected DID at only that endpoint and rebuilds its existing sync scope', async () => {
    const agent = createAgent();
    mocks.ensureRegistrationForDids.mockImplementation(async () => {
      agent.calls.push('tenant:register');
    });

    await expect(repairRegistrationFromSyncEvent(
      agent,
      repairFailedEvent('MessagesQuery failed: 401 Not a registered tenant.'),
    )).resolves.toBe(true);

    expect(mocks.ensureRegistrationForDids).toHaveBeenCalledWith(
      agent,
      ['https://dwn.example'],
      ['did:dht:alice'],
    );
    expect(agent.sync.refreshIdentityRouting).toHaveBeenCalledWith('did:dht:alice');
    expect(agent.calls).toEqual([
      'tenant:register',
      'sync:refresh-routing',
    ]);
  });

  it('coalesces concurrent failures from the same DID and endpoint', async () => {
    const agent = createAgent();
    let releaseRegistration!: () => void;
    const registrationGate = new Promise<void>((resolve) => {
      releaseRegistration = resolve;
    });
    mocks.ensureRegistrationForDids.mockImplementation(() => registrationGate);
    const event = repairFailedEvent('MessagesQuery failed: 401 Not a registered tenant.');

    const first = repairRegistrationFromSyncEvent(agent, event);
    const second = repairRegistrationFromSyncEvent(agent, {
      ...event,
      module: 'https://example.com/other-module',
    });

    await vi.waitFor(() => {
      expect(mocks.ensureRegistrationForDids).toHaveBeenCalledOnce();
    });
    releaseRegistration();

    await expect(Promise.all([first, second])).resolves.toEqual([true, true]);
    expect(agent.sync.refreshIdentityRouting).toHaveBeenCalledOnce();
  });

  it('lets the sync engine serialize routing refreshes for different endpoints', async () => {
    const agent = createAgent();
    let releaseFirstRegistration!: () => void;
    const firstRegistrationGate = new Promise<void>((resolve) => {
      releaseFirstRegistration = resolve;
    });
    mocks.ensureRegistrationForDids
      .mockImplementationOnce(() => firstRegistrationGate)
      .mockResolvedValueOnce(undefined);

    const first = repairRegistrationFromSyncEvent(
      agent,
      repairFailedEvent('MessagesQuery failed: 401 Not a registered tenant.'),
    );
    const second = repairRegistrationFromSyncEvent(
      agent,
      repairFailedEvent(
        'MessagesQuery failed: 401 Not a registered tenant.',
        { remoteEndpoint: 'https://dwn-b.example' },
      ),
    );

    await vi.waitFor(() => {
      expect(mocks.ensureRegistrationForDids).toHaveBeenCalledTimes(2);
    });
    releaseFirstRegistration();

    await expect(Promise.all([first, second])).resolves.toEqual([true, true]);
    expect(mocks.ensureRegistrationForDids).toHaveBeenNthCalledWith(
      2,
      agent,
      ['https://dwn-b.example'],
      ['did:dht:alice'],
    );
    expect(agent.sync.refreshIdentityRouting).toHaveBeenCalledTimes(2);
  });

  it('does not disturb sync when the tenant registration repair fails', async () => {
    const agent = createAgent();
    mocks.ensureRegistrationForDids.mockRejectedValue(new Error('registration rejected'));

    await expect(repairRegistrationFromSyncEvent(
      agent,
      repairFailedEvent('MessagesQuery failed: 401 Not a registered tenant.'),
    )).rejects.toThrow('registration rejected');

    expect(agent.sync.refreshIdentityRouting).not.toHaveBeenCalled();
  });

  it('ignores suspended tenants without sending a registration request', async () => {
    const agent = createAgent();

    await expect(repairRegistrationFromSyncEvent(
      agent,
      repairFailedEvent('MessagesQuery failed: 401 Tenant is suspended.'),
    )).resolves.toBe(false);

    expect(mocks.ensureRegistrationForDids).not.toHaveBeenCalled();
    expect(agent.sync.refreshIdentityRouting).not.toHaveBeenCalled();
  });

  it('prompts once per (endpoint, termsHash) on outdated ToS for PoW and provider-auth, retries with accepted hash, and supports decline -> reopen recovery', async () => {
    const powEp = 'https://pow-updated.example';
    const provEp = 'https://prov-updated.example';
    const powTerms = 'Updated PoW Terms v2';
    const provTerms = 'Updated Provider Terms v2';
    const powHash = await sha256Hex(powTerms);
    const provHash = await sha256Hex(provTerms);

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url === `${powEp}/info`) return new Response(JSON.stringify({ registrationRequirements: ['proof-of-work-sha256-v0', 'terms-of-service'] }), { status: 200 });
      if (url === `${powEp}/registration/terms-of-service`) return new Response(powTerms, { status: 200 });
      if (url === `${provEp}/info`) {
        return new Response(JSON.stringify({
          registrationRequirements: ['provider-auth-v0', 'terms-of-service'],
          providerAuth: { authorizeUrl: `${provEp}/auth`, tokenUrl: `${provEp}/token` },
        }), { status: 200 });
      }
      if (url === `${provEp}/registration/terms-of-service`) return new Response(provTerms, { status: 200 });
      return new Response('missing', { status: 404 });
    });

    const agent = createAgent();
    useAuthStore.setState({ agent: agent as never });
    render(createElement(TermsUpdatePromptDialog));

    // 1. PoW outdated ToS -> prompts once across two DIDs on same endpoint, accepts, retries with exact hash, refreshes routing.
    const r1 = repairRegistrationFromSyncEvent(
      agent,
      repairFailedEvent('MessagesSubscribe failed: 401 Agreed terms-of-service is outdated.', { remoteEndpoint: powEp, tenantDid: 'did:dht:alice' }),
    );
    const r2 = repairRegistrationFromSyncEvent(
      agent,
      repairFailedEvent('MessagesSubscribe failed: 401 Agreed terms-of-service is outdated.', { remoteEndpoint: powEp, tenantDid: 'did:dht:bob' }),
    );

    expect(await screen.findByText(powTerms)).toBeInTheDocument();
    const acceptBtn = screen.getByRole('button', { name: /accept & resume sync/i });
    expect(acceptBtn).toBeDisabled();
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(acceptBtn);

    await expect(Promise.all([r1, r2])).resolves.toEqual([true, true]);
    expect(mocks.ensureRegistrationForDids).toHaveBeenCalledWith(
      agent, [powEp], ['did:dht:alice'],
      expect.objectContaining({ acceptedTermsHashesByEndpoint: { [powEp]: powHash } }),
    );
    expect(mocks.ensureRegistrationForDids).toHaveBeenCalledWith(
      agent, [powEp], ['did:dht:bob'],
      expect.objectContaining({ acceptedTermsHashesByEndpoint: { [powEp]: powHash } }),
    );
    expect(agent.sync.refreshIdentityRouting).toHaveBeenCalledWith('did:dht:alice');
    expect(agent.sync.refreshIdentityRouting).toHaveBeenCalledWith('did:dht:bob');

    // 2. Provider-auth outdated ToS -> decline pauses cleanly without re-prompting, shows paused banner, and reopen + accept resumes sync!
    mocks.ensureRegistrationForDids.mockClear();
    agent.sync.refreshIdentityRouting.mockClear();
    const declinedRun = repairRegistrationFromSyncEvent(
      agent,
      repairFailedEvent('MessagesSubscribe failed: 401 Agreed terms-of-service is outdated.', { remoteEndpoint: provEp, tenantDid: 'did:dht:alice' }),
    );
    expect(await screen.findByText(provTerms)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^decline$/i }));
    await expect(declinedRun).resolves.toBe(false);
    expect(mocks.ensureRegistrationForDids).not.toHaveBeenCalled();
    expect(agent.sync.refreshIdentityRouting).not.toHaveBeenCalled();

    // Repeat event for same (endpoint, termsHash) does NOT re-open modal automatically.
    await expect(repairRegistrationFromSyncEvent(
      agent,
      repairFailedEvent('MessagesSubscribe failed: 401 Agreed terms-of-service is outdated.', { remoteEndpoint: provEp, tenantDid: 'did:dht:alice' }),
    )).resolves.toBe(false);
    expect(useTermsRepairStore.getState().activePrompt).toBeNull();
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    // Paused banner allows reopening and accepting later — even if another DID races in while reopened, BOTH get repaired!
    fireEvent.click(await screen.findByRole('button', { name: /review terms/i }));
    expect(await screen.findByText(provTerms)).toBeInTheDocument();
    const racingBob = repairRegistrationFromSyncEvent(
      agent,
      repairFailedEvent('MessagesSubscribe failed: 401 Agreed terms-of-service is outdated.', { remoteEndpoint: provEp, tenantDid: 'did:dht:bob' }),
    );
    await waitFor(() => {
      expect(useTermsRepairStore.getState().activePrompt?.tenantDids).toContain('did:dht:bob');
    });
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: /accept & resume sync/i }));
    await expect(racingBob).resolves.toBe(true);
    await waitFor(() => {
      expect(agent.sync.refreshIdentityRouting).toHaveBeenCalledWith('did:dht:alice');
    });
    expect(mocks.ensureRegistrationForDids).toHaveBeenCalledWith(
      agent, [provEp], ['did:dht:alice'],
      expect.objectContaining({ acceptedTermsHashesByEndpoint: { [provEp]: provHash } }),
    );
    expect(mocks.ensureRegistrationForDids).toHaveBeenCalledWith(
      agent, [provEp], ['did:dht:bob'],
      expect.objectContaining({ acceptedTermsHashesByEndpoint: { [provEp]: provHash } }),
    );
    expect(agent.sync.refreshIdentityRouting).toHaveBeenCalledWith('did:dht:bob');
  });
});
