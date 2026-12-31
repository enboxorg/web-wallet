import { describe, expect, it, vi } from 'vitest';

import { makeKeyedSingleFlight, runRegistrationSingleFlight } from '../keyed-single-flight';

describe('KeyedSingleFlight', () => {
  it('shares one in-flight operation with callers using the same scope and key', async () => {
    const singleFlight = makeKeyedSingleFlight();
    const scope = {};
    let release!: (value: string) => void;
    const gate = new Promise<string>((resolve) => {
      release = resolve;
    });
    const operation = vi.fn(async () => gate);

    const first = singleFlight.run(scope, 'identity', operation);
    const second = singleFlight.run(scope, 'identity', operation);

    expect(operation).not.toHaveBeenCalled();
    release('ready');

    await expect(Promise.all([first, second])).resolves.toEqual(['ready', 'ready']);
    expect(operation).toHaveBeenCalledTimes(1);

    await expect(singleFlight.run(scope, 'identity', operation)).resolves.toBe('ready');
    expect(operation).toHaveBeenCalledTimes(2);
  });

  it('does not coalesce different keys or different agent scopes', async () => {
    const singleFlight = makeKeyedSingleFlight();
    const firstScope = {};
    const secondScope = {};
    const operation = vi.fn(async () => 'ready');

    await Promise.all([
      singleFlight.run(firstScope, 'alice', operation),
      singleFlight.run(firstScope, 'bob', operation),
      singleFlight.run(secondScope, 'alice', operation),
    ]);

    expect(operation).toHaveBeenCalledTimes(3);
  });

  it('evicts a failed operation so a later retry starts fresh work', async () => {
    const singleFlight = makeKeyedSingleFlight();
    const scope = {};
    const operation = vi.fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce('ready');

    const first = singleFlight.run(scope, 'identity', operation);
    const joined = singleFlight.run(scope, 'identity', operation);
    await expect(Promise.all([first, joined])).rejects.toThrow('offline');

    await expect(singleFlight.run(scope, 'identity', operation)).resolves.toBe('ready');
    expect(operation).toHaveBeenCalledTimes(2);
  });

  it('coalesces matching registration decisions and serializes distinct decisions with error isolation', async () => {
    const agent = {};
    const order: string[] = [];
    let releaseFirst!: () => void;
    const gate = new Promise<void>((r) => { releaseFirst = r; });

    const opA = vi.fn(async () => { order.push('A-start'); await gate; order.push('A-fail'); throw new Error('A failed'); });
    const opB = vi.fn(async () => { order.push('B-start'); return 'B-ok'; });

    const p1 = runRegistrationSingleFlight(agent, 'did:dht:alice', 'https://DWN.EXAMPLE:443/', opA, 'pow:hashA');
    const p2 = runRegistrationSingleFlight(agent, 'did:dht:alice', 'https://dwn.example', opA, 'pow:hashA');
    const p3 = runRegistrationSingleFlight(agent, 'did:dht:alice', 'https://dwn.example', opB, 'pow:hashB');

    await Promise.resolve();
    expect(order).toEqual(['A-start']);
    releaseFirst();

    await expect(p1).rejects.toThrow('A failed');
    await expect(p2).rejects.toThrow('A failed');
    await expect(p3).resolves.toBe('B-ok');
    expect(opA).toHaveBeenCalledTimes(1);
    expect(opB).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['A-start', 'A-fail', 'B-start']);
  });
});
