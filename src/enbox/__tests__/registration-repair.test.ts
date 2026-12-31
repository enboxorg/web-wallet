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

  it('retains affected DIDs with visible Retry sync recovery on immediate or partial post-acceptance failure', async () => {
    const ep = 'https://fail-after-accept.example';
    const termsText = 'Retryable Terms v2';
    const termsHash = await sha256Hex(termsText);

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url === `${ep}/info`) return new Response(JSON.stringify({ registrationRequirements: ['proof-of-work-sha256-v0', 'terms-of-service'] }), { status: 200 });
      if (url === `${ep}/registration/terms-of-service`) return new Response(termsText, { status: 200 });
      return new Response('missing', { status: 404 });
    });

    const agent = createAgent();
    useAuthStore.setState({ agent: agent as never });
    render(createElement(TermsUpdatePromptDialog));

    // 1. Immediate single-DID failure after acceptance keeps paused Retry sync banner and recovers on click.
    mocks.ensureRegistrationForDids.mockRejectedValueOnce(new Error('node temporarily down'));
    const singleRun = repairRegistrationFromSyncEvent(
      agent,
      repairFailedEvent('401 Agreed terms-of-service is outdated.', { remoteEndpoint: ep, tenantDid: 'did:dht:alice' }),
    );
    expect(await screen.findByText(termsText)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: /accept & resume sync/i }));
    await expect(singleRun).rejects.toThrow('node temporarily down');

    expect(useTermsRepairStore.getState().declinedByEndpoint[ep]?.tenantDids).toEqual(['did:dht:alice']);
    const retryBtn = await screen.findByRole('button', { name: /retry sync/i });
    fireEvent.click(retryBtn);
    await waitFor(() => {
      expect(agent.sync.refreshIdentityRouting).toHaveBeenCalledWith('did:dht:alice');
    });
    expect(useTermsRepairStore.getState().declinedByEndpoint[ep]).toBeUndefined();

    // 2. Partial failure in a 2-DID group (alice succeeds, bob fails) retains ONLY bob and retries ONLY bob.
    mocks.ensureRegistrationForDids.mockClear();
    agent.sync.refreshIdentityRouting.mockClear();
    let bobFailOnce = true;
    mocks.ensureRegistrationForDids.mockImplementation(async (_a, _eps, dids: string[]) => {
      if (dids.includes('did:dht:bob') && bobFailOnce) {
        bobFailOnce = false;
        throw new Error('bob register failed');
      }
    });

    const rAlice = repairRegistrationFromSyncEvent(
      agent,
      repairFailedEvent('401 Agreed terms-of-service is outdated.', { remoteEndpoint: ep, tenantDid: 'did:dht:alice' }),
    );
    const rBob = repairRegistrationFromSyncEvent(
      agent,
      repairFailedEvent('401 Agreed terms-of-service is outdated.', { remoteEndpoint: ep, tenantDid: 'did:dht:bob' }),
    );
    expect(await screen.findByText(termsText)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: /accept & resume sync/i }));
    await expect(rAlice).resolves.toBe(true);
    await expect(rBob).rejects.toThrow('bob register failed');

    expect(useTermsRepairStore.getState().declinedByEndpoint[ep]?.tenantDids).toEqual(['did:dht:bob']);
    mocks.ensureRegistrationForDids.mockClear();
    agent.sync.refreshIdentityRouting.mockClear();
    fireEvent.click(await screen.findByRole('button', { name: /retry sync/i }));
    await waitFor(() => {
      expect(agent.sync.refreshIdentityRouting).toHaveBeenCalledWith('did:dht:bob');
    });
    expect(mocks.ensureRegistrationForDids).toHaveBeenCalledTimes(1);
    expect(mocks.ensureRegistrationForDids).toHaveBeenCalledWith(
      agent, [ep], ['did:dht:bob'],
      expect.objectContaining({ acceptedTermsHashesByEndpoint: { [ep]: termsHash } }),
    );
    expect(useTermsRepairStore.getState().declinedByEndpoint[ep]).toBeUndefined();
  });

  it('reuses active batch acceptance for delayed overlapping repairs in both orders, but re-prompts on changed terms hash', async () => {
    const ep = 'https://overlap-batch.example';
    const store = () => useTermsRepairStore.getState();

    // Test both response orders: [first='alice', delayed='bob'] and [first='bob', delayed='alice'].
    for (const [firstDid, secondDid] of [['did:dht:alice', 'did:dht:bob'], ['did:dht:bob', 'did:dht:alice']] as const) {
      vi.restoreAllMocks();
      mocks.ensureRegistrationForDids.mockClear();
      store().reset();
      const agent = createAgent();
      let releaseSecond!: () => void;
      const holdSecond = new Promise<void>((resolve) => { releaseSecond = resolve; });
      let termsCalls = 0;

      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        if (String(input).endsWith('/info')) {
          return new Response(JSON.stringify({ registrationRequirements: ['proof-of-work-sha256-v0', 'terms-of-service'] }), { status: 200 });
        }
        termsCalls += 1;
        if (termsCalls === 2) await holdSecond;
        return new Response('Identical Batch Terms', { status: 200 });
      });

      const first = repairRegistrationFromSyncEvent(
        agent,
        repairFailedEvent('401 Agreed terms-of-service is outdated.', { remoteEndpoint: ep, tenantDid: firstDid }),
      );
      await waitFor(() => expect(store().activePrompt).not.toBeNull());

      const second = repairRegistrationFromSyncEvent(
        agent,
        repairFailedEvent('401 Agreed terms-of-service is outdated.', { remoteEndpoint: ep, tenantDid: secondDid }),
      );
      await waitFor(() => expect(termsCalls).toBe(2));

      // Accept and complete first DID BEFORE releasing the delayed second DID's identical terms response.
      store().acceptActive();
      await expect(first).resolves.toBe(true);

      releaseSecond();
      await expect(second).resolves.toBe(true);
      expect(store().activePrompt).toBeNull();
      expect(agent.sync.refreshIdentityRouting).toHaveBeenCalledWith(firstDid);
      expect(agent.sync.refreshIdentityRouting).toHaveBeenCalledWith(secondDid);
    }

    // Changed terms hash during an active batch MUST still open a fresh prompt!
    vi.restoreAllMocks();
    mocks.ensureRegistrationForDids.mockClear();
    store().reset();
    const agent = createAgent();
    let releaseChanged!: () => void;
    const holdChanged = new Promise<void>((resolve) => { releaseChanged = resolve; });
    let termsCalls = 0;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      if (String(input).endsWith('/info')) {
        return new Response(JSON.stringify({ registrationRequirements: ['proof-of-work-sha256-v0', 'terms-of-service'] }), { status: 200 });
      }
      termsCalls += 1;
      if (termsCalls === 2) {
        await holdChanged;
        return new Response('Newer Terms v3', { status: 200 });
      }
      return new Response('Older Terms v2', { status: 200 });
    });

    const first = repairRegistrationFromSyncEvent(
      agent,
      repairFailedEvent('401 Agreed terms-of-service is outdated.', { remoteEndpoint: ep, tenantDid: 'did:dht:alice' }),
    );
    await waitFor(() => expect(store().activePrompt?.termsText).toBe('Older Terms v2'));
    const second = repairRegistrationFromSyncEvent(
      agent,
      repairFailedEvent('401 Agreed terms-of-service is outdated.', { remoteEndpoint: ep, tenantDid: 'did:dht:bob' }),
    );
    await waitFor(() => expect(termsCalls).toBe(2));

    store().acceptActive();
    await expect(first).resolves.toBe(true);

    releaseChanged();
    await waitFor(() => expect(store().activePrompt?.termsText).toBe('Newer Terms v3'));
    store().acceptActive();
    await expect(second).resolves.toBe(true);
    const hashV3 = await sha256Hex('Newer Terms v3');
    expect(mocks.ensureRegistrationForDids).toHaveBeenCalledWith(
      agent, [ep], ['did:dht:bob'],
      expect.objectContaining({ acceptedTermsHashesByEndpoint: { [ep]: hashV3 } }),
    );
  });
});
