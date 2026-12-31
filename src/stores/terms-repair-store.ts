import { create } from 'zustand';
import type { ServerInfo } from '@enbox/dwn-clients';

export interface TermsRepairEntry {
  readonly endpoint: string;
  readonly termsText: string;
  readonly termsHash: string;
  readonly serverInfo: ServerInfo;
  readonly tenantDids: readonly string[];
}

type Waiter = { tenantDid: string; resolve: (acceptedHash: string | null) => void };
const waitersByKey = new Map<string, Waiter[]>();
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
  requestAcceptance: (params: Omit<TermsRepairEntry, 'tenantDids'> & { tenantDid: string }) => Promise<string | null>;
  acceptActive: () => string[];
  declineActive: () => void;
  reopenDeclined: (endpoint: string) => TermsRepairEntry | null;
  clearDeclined: (endpoint: string) => void;
  reset: () => void;
}

const mergeDid = (list: readonly string[], did: string) => (list.includes(did) ? list : [...list, did]);

export const useTermsRepairStore = create<TermsRepairState>((set, get) => ({
  activePrompt: null,
  queue: [],
  declinedByEndpoint: {},

  requestAcceptance({ endpoint, termsText, termsHash, serverInfo, tenantDid }) {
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

  reopenDeclined(endpoint) {
    const { activePrompt, queue, declinedByEndpoint } = get();
    const declined = declinedByEndpoint[endpoint];
    if (!declined) return null;
    const nextDeclined = { ...declinedByEndpoint };
    delete nextDeclined[endpoint];
    if (!activePrompt) set({ activePrompt: declined, declinedByEndpoint: nextDeclined });
    else set({ queue: [...queue, declined], declinedByEndpoint: nextDeclined });
    return declined;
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
    set({ activePrompt: null, queue: [], declinedByEndpoint: {} });
  },
}));
