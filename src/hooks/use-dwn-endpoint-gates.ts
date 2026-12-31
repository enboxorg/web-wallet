import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ServerInfo } from '@enbox/dwn-clients';
import type { ServerBlindTokenDescriptor } from '@/lib/blind-tokens';
import { getDwnEndpointValidationError, normalizeDwnEndpoint } from '@/lib/dwn-endpoints';
import {
  evaluateCreditNeeds, formatEndpointHost, probeDwnEndpoint,
  type EndpointProbeResult, type EndpointTariffCost,
} from '@/lib/dwn-gate';

export interface TermsRequirement { readonly endpoint: string; readonly text: string; readonly hash: string; }

const tryNormalize = (raw: string): string | undefined => {
  if (!raw.trim()) return undefined;
  try { return normalizeDwnEndpoint(raw); } catch { return undefined; }
};

function summarizeGates(endpoints: readonly string[], cache: Readonly<Record<string, EndpointProbeResult>>, active: boolean, stale = false) {
  const entries: EndpointProbeResult[] = endpoints.map((raw) => {
    const normalized = tryNormalize(raw);
    if (!normalized) return { raw, status: 'invalid', requiresTermsOfService: false };
    return cache[normalized] ? { ...cache[normalized]!, raw } : { raw, normalized, status: 'checking', requiresTermsOfService: false };
  });

  const seen = new Set<string>();
  const creditEndpoints: string[] = [];
  const termsEndpoints: TermsRequirement[] = [];
  const serverInfoByEndpoint: Record<string, ServerInfo> = {};
  const blindDescriptors: Record<string, ServerBlindTokenDescriptor> = {};
  const blindTariffs: Record<string, EndpointTariffCost> = {};
  const unavailableTariffEndpoints: string[] = [];
  const confirmedEndpoints: string[] = [];

  for (const e of entries) {
    if (e.status !== 'ready' || !e.normalized || seen.has(e.normalized)) continue;
    seen.add(e.normalized);
    if (e.serverInfo) serverInfoByEndpoint[e.normalized] = e.serverInfo;
    if (e.kind !== 'unsupported') confirmedEndpoints.push(e.normalized);
    if (e.kind === 'blind-token') {
      creditEndpoints.push(e.normalized);
      if (e.blindDescriptor) blindDescriptors[e.normalized] = e.blindDescriptor;
      if (e.blindTariff) blindTariffs[e.normalized] = e.blindTariff;
      else if (e.blindTariffStatus === 'unavailable') unavailableTariffEndpoints.push(e.normalized);
    }
    if (e.requiresTermsOfService && e.termsText && e.termsHash && e.kind !== 'unsupported') {
      termsEndpoints.push({ endpoint: e.normalized, text: e.termsText, hash: e.termsHash });
    }
  }

  const unsupported = active ? entries.find((e) => e.kind === 'unsupported') : undefined;
  const unreachable = active ? entries.find((e) => e.status === 'unreachable') : undefined;
  const blockingMessage = (active ? getDwnEndpointValidationError(endpoints) : null)
    ?? (unsupported ? `${formatEndpointHost(unsupported.normalized ?? unsupported.raw)}: ${unsupported.unsupportedReason ?? 'Unsupported registration method.'}`
      : unreachable ? `Unable to reach ${formatEndpointHost(unreachable.normalized ?? unreachable.raw)}. Click Retry or remove the endpoint.` : null);
  const emptyVaultNeeds = evaluateCreditNeeds(creditEndpoints, blindDescriptors, null, {
    tariffs: blindTariffs,
    unavailableTariffEndpoints,
  });

  return {
    stale, entries, isChecking: active && entries.some((e) => e.status === 'checking'),
    hasBlockingIssues: Boolean(blockingMessage), blockingMessage, creditEndpoints,
    requiredCredits: emptyVaultNeeds.totalNeeded,
    incompatibleMintMessage: active ? emptyVaultNeeds.incompatibleMintMessage : null,
    priceUnavailableMessage: active ? emptyVaultNeeds.priceUnavailableMessage : null,
    unavailableTariffEndpoints,
    termsEndpoints, serverInfoByEndpoint, blindDescriptors, blindTariffs, confirmedEndpoints,
  };
}

export type GateSnapshot = ReturnType<typeof summarizeGates>;

export function useDwnEndpointGates(endpoints: readonly string[], options?: { enabled?: boolean; active?: boolean }) {
  const enabled = options?.enabled ?? true;
  const active = options?.active ?? enabled;
  const endpointsKey = endpoints.join('\0');
  const [cache, setCache] = useState<Record<string, EndpointProbeResult>>({});
  const [acceptedTerms, setAcceptedTerms] = useState<Record<string, string>>({});
  const [retryTick, setRetryTick] = useState(0);
  const refs = useRef({
    cache, acceptedTerms, endpointsKey, enabled,
    probeAbort: null as AbortController | null,
    resolveAbort: null as AbortController | null,
  });
  useLayoutEffect(() => {
    refs.current.cache = cache;
    refs.current.acceptedTerms = acceptedTerms;
    refs.current.endpointsKey = endpointsKey;
    refs.current.enabled = enabled;
  }, [cache, acceptedTerms, endpointsKey, enabled]);

  useEffect(() => {
    const state = refs.current;
    return () => { state.probeAbort?.abort(); state.resolveAbort?.abort(); };
  }, []);

  useEffect(() => {
    const state = refs.current;
    state.probeAbort?.abort();
    state.probeAbort = null;
    state.resolveAbort?.abort();
    state.resolveAbort = null;
    const current = new Set(endpoints.map(tryNormalize).filter((u): u is string => Boolean(u)));
    setCache((prev) => {
      const next: Record<string, EndpointProbeResult> = {};
      let changed = false;
      for (const [url, res] of Object.entries(prev)) { if (enabled && current.has(url)) next[url] = res; else changed = true; }
      return changed ? next : prev;
    });
    if (!enabled || current.size === 0) return;
    const toProbe = [...current].filter((url) => !state.cache[url]);
    if (toProbe.length === 0) return;
    const controller = new AbortController();
    state.probeAbort = controller;
    for (const url of toProbe) {
      void probeDwnEndpoint(url, { signal: controller.signal }).then((res) => {
        if (!controller.signal.aborted) setCache((prev) => ({ ...prev, [url]: res }));
      });
    }
    return () => { controller.abort(); if (state.probeAbort === controller) state.probeAbort = null; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, endpointsKey, retryTick]);

  const retryEndpoint = useCallback((rawUrl: string) => {
    const normalized = tryNormalize(rawUrl);
    if (!normalized) return;
    setCache((prev) => { if (!(normalized in prev)) return prev; const next = { ...prev }; delete next[normalized]; return next; });
    setRetryTick((n) => n + 1);
  }, []);

  const toggleTerms = useCallback((endpoint: string, hash: string, accepted: boolean) => {
    setAcceptedTerms((prev) => { const next = { ...prev }; if (accepted) next[endpoint] = hash; else delete next[endpoint]; return next; });
  }, []);

  const resolveGates = useCallback(async (): Promise<GateSnapshot> => {
    const submittedKey = refs.current.endpointsKey;
    if (!refs.current.enabled) return summarizeGates(endpoints, {}, active, true);
    if (getDwnEndpointValidationError(endpoints)) return summarizeGates(endpoints, refs.current.cache, true, false);
    refs.current.probeAbort?.abort();
    refs.current.probeAbort = null;
    refs.current.resolveAbort?.abort();
    const controller = new AbortController();
    refs.current.resolveAbort = controller;
    const urls = [...new Set(endpoints.map(tryNormalize).filter((u): u is string => Boolean(u)))];
    const probed = await Promise.all(urls.map(async (u) => [u, await probeDwnEndpoint(u, { signal: controller.signal })] as const));
    if (controller.signal.aborted || !refs.current.enabled || refs.current.endpointsKey !== submittedKey) {
      return summarizeGates(endpoints, {}, active, true);
    }
    const freshCache = Object.fromEntries(probed);
    setCache(freshCache);
    return summarizeGates(endpoints, freshCache, true, false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [endpointsKey, active]);

  const verifyForSubmit = useCallback(async () => {
    const snapshot = await resolveGates();
    if (snapshot.stale) return { ok: false as const, message: 'DWN endpoints changed while verifying availability. Review the current list and try again.' };
    if (snapshot.hasBlockingIssues) return { ok: false as const, message: snapshot.blockingMessage ?? 'DWN endpoints are not ready.' };
    const acceptedTermsHashesByEndpoint: Record<string, string> = {};
    for (const item of snapshot.termsEndpoints) {
      const prev = refs.current.acceptedTerms[item.endpoint];
      if (prev !== item.hash) {
        return {
          ok: false as const,
          message: prev !== undefined
            ? `Terms of service changed for ${formatEndpointHost(item.endpoint)}. Review and accept the updated terms.`
            : `Review and accept the terms of service for ${formatEndpointHost(item.endpoint)} before continuing.`,
        };
      }
      acceptedTermsHashesByEndpoint[item.endpoint] = item.hash;
    }
    const registrationOptions = {
      ...(Object.keys(snapshot.serverInfoByEndpoint).length > 0 ? { serverInfoByEndpoint: snapshot.serverInfoByEndpoint } : {}),
      ...(Object.keys(acceptedTermsHashesByEndpoint).length > 0 ? { acceptedTermsHashesByEndpoint } : {}),
    };
    return { ok: true as const, snapshot, acceptedTermsHashesByEndpoint, ...(Object.keys(registrationOptions).length > 0 ? { registrationOptions } : {}) };
  }, [resolveGates]);

  const summary = useMemo(() => summarizeGates(endpoints, cache, active), [endpointsKey, cache, active]); // eslint-disable-line react-hooks/exhaustive-deps
  const unacceptedTerms = active && summary.termsEndpoints.some((item) => acceptedTerms[item.endpoint] !== item.hash);
  return { ...summary, acceptedTerms, unacceptedTerms, toggleTerms, retryEndpoint, resolveGates, verifyForSubmit };
}
