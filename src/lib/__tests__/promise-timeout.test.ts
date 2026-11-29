import { afterEach, describe, expect, it, vi } from 'vitest';

import { withPromiseTimeout } from '../promise-timeout';

describe('withPromiseTimeout', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns an operation that settles before its deadline', async () => {
    await expect(withPromiseTimeout(
      async () => 'ready',
      1_000,
      () => new Error('timed out'),
    )).resolves.toBe('ready');
  });

  it('rejects at the deadline when an operation never settles', async () => {
    vi.useFakeTimers();
    const result = withPromiseTimeout(
      () => new Promise<string>(() => {}),
      1_000,
      () => new Error('Wallet operation timed out.'),
    );
    const rejection = expect(result).rejects.toThrow('Wallet operation timed out.');

    await vi.advanceTimersByTimeAsync(1_000);

    await rejection;
  });

  it('invokes operation synchronously before returning and rejects on same-tick abort', async () => {
    const controller = new AbortController();
    const events: string[] = [];

    const result = withPromiseTimeout(
      () => {
        events.push('operation-started');
        return new Promise<string>(() => {});
      },
      1_000,
      () => new Error('timed out'),
      controller.signal,
    );

    expect(events).toEqual(['operation-started']);
    controller.abort(new Error('aborted immediately'));
    await expect(result).rejects.toThrow('aborted immediately');
  });

  it('does not invoke operation when signal is already aborted and catches synchronous throws', async () => {
    const controller = new AbortController();
    controller.abort(new Error('already aborted'));
    const operation = vi.fn(async () => 'never');

    await expect(withPromiseTimeout(
      operation,
      1_000,
      () => new Error('timed out'),
      controller.signal,
    )).rejects.toThrow('already aborted');
    expect(operation).not.toHaveBeenCalled();

    await expect(withPromiseTimeout(
      () => {
        throw new Error('sync boom');
      },
      1_000,
      () => new Error('timed out'),
    )).rejects.toThrow('sync boom');
  });
});
