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
});
