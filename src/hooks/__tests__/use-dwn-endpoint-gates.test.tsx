import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { useDwnEndpointGates } from '../use-dwn-endpoint-gates';

describe('useDwnEndpointGates', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('evicts removed endpoints so re-adding probes fresh and supports inline Retry recovery', async () => {
    let callsA = 0;
    let bOnline = false;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url === 'https://a.example/info') {
        callsA += 1;
        return new Response(JSON.stringify({ registrationRequirements: [] }), { status: 200 });
      }
      if (url === 'https://b.example/info') {
        if (!bOnline) throw new Error('offline');
        return new Response(JSON.stringify({ registrationRequirements: ['proof-of-work-sha256-v0'] }), { status: 200 });
      }
      return new Response('missing', { status: 404 });
    });

    const { result, rerender } = renderHook(
      ({ endpoints }) => useDwnEndpointGates(endpoints),
      { initialProps: { endpoints: ['https://a.example', 'https://b.example'] } },
    );

    await waitFor(() => {
      expect(result.current.entries[0]?.status).toBe('ready');
      expect(result.current.entries[1]?.status).toBe('unreachable');
    });
    expect(callsA).toBe(1);
    expect(result.current.hasBlockingIssues).toBe(true);

    // Retry recovers b.example once online.
    bOnline = true;
    act(() => { result.current.retryEndpoint('https://b.example'); });
    await waitFor(() => expect(result.current.entries[1]?.status).toBe('ready'));
    expect(result.current.hasBlockingIssues).toBe(false);

    // Remove a.example -> evicts cache -> re-adding probes a.example fresh!
    rerender({ endpoints: ['https://b.example'] });
    rerender({ endpoints: ['https://a.example', 'https://b.example'] });
    await waitFor(() => expect(callsA).toBe(2));
  });

  it('aborts and marks resolveGates() stale when endpoints change or enabled becomes false mid-probe', async () => {
    let resolveSlow!: (res: Response) => void;
    let slowMode = false;
    vi.spyOn(globalThis, 'fetch').mockImplementation((_input, init) => {
      if (!slowMode) {
        return Promise.resolve(new Response(JSON.stringify({ registrationRequirements: [] }), { status: 200 }));
      }
      return new Promise<Response>((resolve, reject) => {
        resolveSlow = resolve;
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    });

    const { result, rerender } = renderHook(
      ({ endpoints, enabled }) => useDwnEndpointGates(endpoints, { enabled }),
      { initialProps: { endpoints: ['https://a.example'], enabled: true } },
    );
    await waitFor(() => expect(result.current.entries[0]?.status).toBe('ready'));

    // 1. Endpoints change mid-resolveGates -> stale: true
    slowMode = true;
    const p1 = result.current.resolveGates();
    rerender({ endpoints: ['https://other.example'], enabled: true });
    expect((await p1).stale).toBe(true);

    // 2. enabled flips false mid-resolveGates -> stale: true
    const p2 = result.current.resolveGates();
    rerender({ endpoints: ['https://other.example'], enabled: false });
    expect((await p2).stale).toBe(true);
    resolveSlow?.(new Response(JSON.stringify({ registrationRequirements: [] }), { status: 200 }));
  });

  it('aborts in-flight initial probes when resolveGates() starts and aborts resolveGates() on unmount', async () => {
    const signals: AbortSignal[] = [];
    let call = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation((_input, init) => {
      call += 1;
      if (init?.signal) signals.push(init.signal);
      if (call === 1) {
        return new Promise<Response>((_res, rej) => {
          init?.signal?.addEventListener('abort', () => rej(new Error('aborted')), { once: true });
        });
      }
      if (call === 2) {
        return Promise.resolve(new Response(JSON.stringify({ registrationRequirements: ['proof-of-work-sha256-v0'] }), { status: 200 }));
      }
      return new Promise<Response>((_res, rej) => {
        init?.signal?.addEventListener('abort', () => rej(new Error('aborted')), { once: true });
      });
    });

    const { result, unmount } = renderHook(() => useDwnEndpointGates(['https://a.example']));
    await waitFor(() => expect(signals).toHaveLength(1));

    const snap = await result.current.resolveGates();
    expect(signals[0]?.aborted).toBe(true);
    expect(snap.entries[0]?.kind).toBe('proof-of-work');

    const inflight = result.current.resolveGates();
    await waitFor(() => expect(signals).toHaveLength(3));
    unmount();
    expect(signals[2]?.aborted).toBe(true);
    expect((await inflight).stale).toBe(true);
  });
});
