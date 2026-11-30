import { useCallback, useEffect, useState } from 'react';

import { detectBlindTokenEndpoints } from './starter-storage-handoff';

function stringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

/**
 * Queries `/info` on the configured DWN endpoints while onboarding is active
 * and caches the subset requiring `blind-token-v1` (without provider-auth).
 * Exposes `resolveBlindEndpoints()` so fast user clicks before the initial
 * probe completes still wait for authoritative detection.
 */
export function useBlindTokenEndpoints(
  endpoints: readonly string[],
  enabled = true,
) {
  const [blindEndpoints, setBlindEndpoints] = useState<string[]>([]);
  const [checkedKey, setCheckedKey] = useState<string | null>(null);

  const endpointsKey = endpoints.join('|');

  useEffect(() => {
    if (!enabled) {
      setBlindEndpoints((prev) => (prev.length === 0 ? prev : []));
      setCheckedKey(null);
      return;
    }
    const controller = new AbortController();
    void detectBlindTokenEndpoints(endpoints, undefined, controller.signal).then((found) => {
      if (!controller.signal.aborted) {
        setBlindEndpoints((prev) => (stringArraysEqual(prev, found) ? prev : found));
        setCheckedKey(endpointsKey);
      }
    });
    return () => { controller.abort(); };
    // endpointsKey tracks endpoint values without looping on fresh array references.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, endpointsKey]);

  const resolveBlindEndpoints = useCallback(async (): Promise<string[]> => {
    if (checkedKey === endpointsKey) {
      return blindEndpoints;
    }
    const found = await detectBlindTokenEndpoints(endpoints);
    setBlindEndpoints((prev) => (stringArraysEqual(prev, found) ? prev : found));
    setCheckedKey(endpointsKey);
    return found;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [blindEndpoints, checkedKey, endpointsKey]);

  return { blindEndpoints, resolveBlindEndpoints };
}
