import { create } from 'zustand';
import type { ServerInfo } from '@enbox/dwn-clients';

export interface TermsRepairEntry {
  readonly endpoint: string;
  readonly termsText: string;
  readonly termsHash: string;
  readonly serverInfo: ServerInfo;
  readonly tenantDids: readonly string[];
  readonly error?: string;
}

type Waiter = { tenantDid: string; resolve: (acceptedHash: string | null) => void };
const waitersByKey = new Map<string, Waiter[]>();
const activeBatchCountByEndpoint = new Map<string, number>();
const batchAcceptedHashByEndpoint = new Map<string, string>();
const keyFor = (endpoint: string, hash: string) => `${endpoint}\0${hash}`;

function resolveWaiters(endpoint: string, hash: string, value: string | null): Set<string> {
  const key = keyFor(endpoint, hash);
  const waiters = waitersByKey.get(key);
  const waitedDids = new Set<string>();
  if (!waiters || waiters.length === 0) return waitedDids;
  waitersByKey.delete(key);
  for (const waiter of waiters) {
    waitedDids.add(waiter.tenantDid);
    waiter.resolve(value);
  }
  return waitedDids;
}

interface TermsRepairState {
  activePrompt: TermsRepairEntry | null;
  queue: TermsRepairEntry[];
  declinedByEndpoint: Record<string, TermsRepairEntry>;
  beginRepairBatch: (endpoint: string) => void;
  endRepairBatch: (endpoint: string) => void;
  requestAcceptance: (params: Omit<TermsRepairEntry, 'tenantDids' | 'error'> & { tenantDid: string }) => Promise<string | null>;
  acceptActive: () => string[];
  declineActive: () => void;
  recordRepairFailure: (params: Omit<TermsRepairEntry, 'tenantDids'> & { tenantDid: string; error: string }) => void;
  recordRepairSuccess: (endpoint: string, tenantDid: string) => void;
  reopenDeclined: (endpoint: string) => TermsRepairEntry | null;
  clearDeclined: (endpoint: string) => void;
  reset: () => void;
}

const mergeDid = (list: readonly string[], did: string) => (list.includes(did) ? list : [...list, did]);

export const useTermsRepairStore = create<TermsRepairState>((set, get) => ({
  activePrompt: null,
  queue: [],
  declinedByEndpoint: {},

  beginRepairBatch(endpoint) {
    activeBatchCountByEndpoint.set(endpoint, (activeBatchCountByEndpoint.get(endpoint) ?? 0) + 1);
  },

  endRepairBatch(endpoint) {
    const next = (activeBatchCountByEndpoint.get(endpoint) ?? 0) - 1;
    if (next <= 0) {
      activeBatchCountByEndpoint.delete(endpoint);
      batchAcceptedHashByEndpoint.delete(endpoint);
    } else {
      activeBatchCountByEndpoint.set(endpoint, next);
    }
  },

  requestAcceptance({ endpoint, termsText, termsHash, serverInfo, tenantDid }) {
    // Reuse acceptance for identical terms within the same overlapping repair batch.
    if ((activeBatchCountByEndpoint.get(endpoint) ?? 0) > 0 && batchAcceptedHashByEndpoint.get(endpoint) === termsHash) {
      return Promise.resolve(termsHash);
    }

    const state = get();
    const declined = state.declinedByEndpoint[endpoint];
    if (declined?.termsHash === termsHash) {
      set({
        declinedByEndpoint: {
          ...state.declinedByEndpoint,
          [endpoint]: { ...declined, tenantDids: mergeDid(declined.tenantDids, tenantDid) },
        },
      });
      return Promise.resolve(null);
    }

    const key = keyFor(endpoint, termsHash);
    const promise = new Promise<string | null>((resolve) => {
      const existing = waitersByKey.get(key);
      if (existing) existing.push({ tenantDid, resolve });
      else waitersByKey.set(key, [{ tenantDid, resolve }]);
    });

    if (state.activePrompt?.endpoint === endpoint && state.activePrompt.termsHash === termsHash) {
      set({ activePrompt: { ...state.activePrompt, tenantDids: mergeDid(state.activePrompt.tenantDids, tenantDid) } });
      return promise;
    }
    const queuedIdx = state.queue.findIndex((item) => item.endpoint === endpoint && item.termsHash === termsHash);
    if (queuedIdx >= 0) {
      const nextQueue = [...state.queue];
      nextQueue[queuedIdx] = { ...nextQueue[queuedIdx]!, tenantDids: mergeDid(nextQueue[queuedIdx]!.tenantDids, tenantDid) };
      set({ queue: nextQueue });
      return promise;
    }

    const entry: TermsRepairEntry = { endpoint, termsText, termsHash, serverInfo, tenantDids: [tenantDid] };
    const nextDeclined = { ...state.declinedByEndpoint };
    delete nextDeclined[endpoint];
    if (!state.activePrompt) {
      set({ activePrompt: entry, declinedByEndpoint: nextDeclined });
    } else {
      set({ queue: [...state.queue, entry], declinedByEndpoint: nextDeclined });
    }
    return promise;
  },

  acceptActive() {
    const { activePrompt, queue } = get();
    if (!activePrompt) return [];
    if ((activeBatchCountByEndpoint.get(activePrompt.endpoint) ?? 0) > 0) {
      batchAcceptedHashByEndpoint.set(activePrompt.endpoint, activePrompt.termsHash);
    }
    const [next, ...rest] = queue;
    set({ activePrompt: next ?? null, queue: rest });
    const waitedDids = resolveWaiters(activePrompt.endpoint, activePrompt.termsHash, activePrompt.termsHash);
    return activePrompt.tenantDids.filter((did) => !waitedDids.has(did));
  },

  declineActive() {
    const { activePrompt, queue, declinedByEndpoint } = get();
    if (!activePrompt) return;
    const [next, ...rest] = queue;
    set({
      activePrompt: next ?? null,
      queue: rest,
      declinedByEndpoint: { ...declinedByEndpoint, [activePrompt.endpoint]: activePrompt },
    });
    resolveWaiters(activePrompt.endpoint, activePrompt.termsHash, null);
  },

  recordRepairFailure({ endpoint, termsText, termsHash, serverInfo, tenantDid, error }) {
    const { declinedByEndpoint } = get();
    const existing = declinedByEndpoint[endpoint];
    const tenantDids = existing?.termsHash === termsHash
      ? mergeDid(existing.tenantDids, tenantDid)
      : [tenantDid];
    set({
      declinedByEndpoint: {
        ...declinedByEndpoint,
        [endpoint]: { endpoint, termsText, termsHash, serverInfo, tenantDids, error },
      },
    });
  },

  recordRepairSuccess(endpoint, tenantDid) {
    const { declinedByEndpoint } = get();
    const existing = declinedByEndpoint[endpoint];
    if (!existing) return;
    const remaining = existing.tenantDids.filter((d) => d !== tenantDid);
    const next = { ...declinedByEndpoint };
    if (remaining.length > 0) next[endpoint] = { ...existing, tenantDids: remaining };
    else delete next[endpoint];
    set({ declinedByEndpoint: next });
  },

  reopenDeclined(endpoint) {
    const { activePrompt, queue, declinedByEndpoint } = get();
    const declined = declinedByEndpoint[endpoint];
    if (!declined) return null;
    const nextDeclined = { ...declinedByEndpoint };
    delete nextDeclined[endpoint];
    const entry: TermsRepairEntry = {
      endpoint: declined.endpoint,
      termsText: declined.termsText,
      termsHash: declined.termsHash,
      serverInfo: declined.serverInfo,
      tenantDids: declined.tenantDids,
    };
    if (!activePrompt) set({ activePrompt: entry, declinedByEndpoint: nextDeclined });
    else set({ queue: [...queue, entry], declinedByEndpoint: nextDeclined });
    return entry;
  },

  clearDeclined(endpoint) {
    const { declinedByEndpoint } = get();
    if (!(endpoint in declinedByEndpoint)) return;
    const next = { ...declinedByEndpoint };
    delete next[endpoint];
    set({ declinedByEndpoint: next });
  },

  reset() {
    for (const waiters of waitersByKey.values()) {
      for (const waiter of waiters) waiter.resolve(null);
    }
    waitersByKey.clear();
    activeBatchCountByEndpoint.clear();
    batchAcceptedHashByEndpoint.clear();
    set({ activePrompt: null, queue: [], declinedByEndpoint: {} });
  },
}));
