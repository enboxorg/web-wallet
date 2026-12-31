import { normalizeDwnEndpoint } from '@/lib/dwn-endpoints';

type FlightOperation<T> = () => Promise<T>;

export interface KeyedSingleFlight {
  run<T>(scope: object, key: string, operation: FlightOperation<T>): Promise<T>;
}

/** Join concurrent promise operations that address the same scoped resource. */
export function makeKeyedSingleFlight(): KeyedSingleFlight {
  const flightsByScope = new WeakMap<object, Map<string, Promise<unknown>>>();
  return {
    run<T>(scope: object, key: string, operation: FlightOperation<T>): Promise<T> {
      let flights = flightsByScope.get(scope);
      if (!flights) {
        flights = new Map();
        flightsByScope.set(scope, flights);
      }
      const current = flights.get(key);
      if (current) return current as Promise<T>;
      const flight = Promise.resolve().then(operation);
      flights.set(key, flight);
      const cleanup = (): void => { if (flights.get(key) === flight) flights.delete(key); };
      void flight.then(cleanup, cleanup);
      return flight;
    },
  };
}

interface PairQueueEntry { decisionKey: string | null; promise: Promise<unknown>; settled: Promise<void>; }
const registrationQueues = new WeakMap<object, Map<string, PairQueueEntry[]>>();

/**
 * Serialize tenant registration per `(agent, did, endpoint)`:
 * coalesces matching `decisionKey` calls and serializes distinct decisions with error isolation.
 */
export function runRegistrationSingleFlight<T>(
  agent: object,
  did: string,
  endpoint: string,
  operation: FlightOperation<T>,
  decisionKey: string | null = 'default',
): Promise<T> {
  let queues = registrationQueues.get(agent);
  if (!queues) { queues = new Map(); registrationQueues.set(agent, queues); }
  let normalizedEndpoint: string;
  try { normalizedEndpoint = normalizeDwnEndpoint(endpoint); } catch { normalizedEndpoint = endpoint.trim().replace(/\/+$/, ''); }
  const pairKey = JSON.stringify([did, normalizedEndpoint]);
  const queue = queues.get(pairKey) ?? [];
  const tail = queue[queue.length - 1];
  if (tail && decisionKey !== null && tail.decisionKey === decisionKey) {
    return tail.promise as Promise<T>;
  }
  const promise = (tail ? tail.settled : Promise.resolve()).then(operation);
  const settled = promise.then(() => undefined, () => undefined);
  const entry: PairQueueEntry = { decisionKey, promise, settled };
  queue.push(entry);
  queues.set(pairKey, queue);
  void settled.then(() => {
    const active = queues!.get(pairKey);
    if (!active) return;
    const idx = active.indexOf(entry);
    if (idx !== -1) active.splice(idx, 1);
    if (active.length === 0) queues!.delete(pairKey);
  });
  return promise;
}
