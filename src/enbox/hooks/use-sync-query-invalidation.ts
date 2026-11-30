import type { DwnSubscriptionMessage } from '@enbox/dwn-clients';
import type { SyncEvent, SyncMessageDescriptor } from '@enbox/agent';

import {
  isServiceConfigNoticeDelivery,
  normalizeSyncModules,
  ServiceConfigModuleDefinition,
  syncRegistrationCoversModule,
} from '@enbox/agent';
import { useEffect, useMemo } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Enbox } from '@enbox/browser';
import { PermissionsModule } from '@enbox/dwn-sdk-js';
import { ConnectDefinition, ProfileDefinition } from '@enbox/modules';
import { Effect, Stream } from 'effect';

import { useAuthStore } from '@/stores/auth-store';

import { getIdentitySyncTargets } from '../identity-sync';
import { queryKeys } from '../queries/query-keys';
import { interruptEnboxFork, runEnboxFork } from '../effect/runtime';
import {
  getWalletEventCursor,
  WalletEventBus,
  type WalletEvent,
} from '../effect/wallet-events';

const INVALIDATION_DEBOUNCE_MS = 250;
const RESUME_PULL_COOLDOWN_MS = 5_000;

type PendingInvalidations = {
  identities: boolean;
  activity: Set<string>;
  permissions: Set<string>;
  profiles: Set<string>;
  modules: Set<string>;
};

function createPendingInvalidations(): PendingInvalidations {
  return {
    identities  : false,
    activity    : new Set(),
    permissions : new Set(),
    profiles    : new Set(),
    modules     : new Set(),
  };
}

function invalidateWalletEventQueries(
  event: WalletEvent,
  queryClient: ReturnType<typeof useQueryClient>,
): void {
  switch (event._tag) {
    case 'identity.created':
    case 'identity.imported':
    case 'identity.deleted':
      queryClient.invalidateQueries({ queryKey: queryKeys.identities.all });
      break;

    case 'identity.profile.updated':
      queryClient.invalidateQueries({ queryKey: queryKeys.identities.profile(event.did) });
      queryClient.invalidateQueries({ queryKey: queryKeys.identities.all, exact: true });
      break;

    case 'connect.approved':
      queryClient.invalidateQueries({ queryKey: queryKeys.identities.permissions(event.connectedDid) });
      queryClient.invalidateQueries({ queryKey: queryKeys.identities.permissionHistory(event.connectedDid) });
      break;

    case 'connect.denied':
      break;
  }
}

function queueIdentityDescriptor(
  descriptor: Pick<SyncMessageDescriptor, 'interface' | 'module'>,
  did: string,
  pending: PendingInvalidations,
): void {
  if (descriptor.module === ServiceConfigModuleDefinition.module) {
    return;
  }
  pending.activity.add(did);

  if (descriptor.interface === 'Modules') {
    pending.modules.add(did);
  }

  if (descriptor.module === PermissionsModule.uri) {
    pending.permissions.add(did);
  }

  switch (descriptor.module) {
    case ProfileDefinition.module:
      pending.profiles.add(did);
      pending.identities = true;
      break;

    case ConnectDefinition.module:
      pending.permissions.add(did);
      break;
  }
}

/**
 * Keep React Query caches aligned with local DWN writes, sync-applied messages,
 * and cross-tab changes. Message subscriptions are module-scoped for
 * delegated identities because delegated MessagesSubscribe grants are scoped
 * to exactly one module.
 */
export function useSyncQueryInvalidation(
  identities: unknown[] | undefined,
  onAgentDwnEndpoints?: (endpoints: string[]) => void,
): void {
  const agent = useAuthStore((state) => state.agent);
  const queryClient = useQueryClient();
  const identityTargetKey = useMemo(() => {
    const targets = getIdentitySyncTargets(identities ?? []).map(
      ({ connectedDid, delegateDid }) => [connectedDid, delegateDid ?? null] as const,
    );
    return JSON.stringify(
      targets.sort(([left], [right]) => left.localeCompare(right)),
    );
  }, [identities]);

  useEffect(() => {
    const cursor = getWalletEventCursor();
    const fiber = runEnboxFork(
      Effect.flatMap(WalletEventBus, (bus) =>
        bus.streamSince(cursor).pipe(
          Stream.runForEach((event) =>
            Effect.sync(() => invalidateWalletEventQueries(event, queryClient))
          ),
        )
      ),
    );

    return () => interruptEnboxFork(fiber);
  }, [queryClient]);

  useEffect(() => {
    if (!agent) {
      return;
    }
    const currentAgent = agent;

    const pending = createPendingInvalidations();
    const dwnRefreshRequested = new Set<string>();
    const dwnRefreshes = new Map<string, Promise<void>>();
    const enboxFacades: Enbox[] = [];
    const messageSubscriptions: Array<{ close: () => Promise<void> }> = [];
    const removeListeners: Array<() => void> = [];
    let cancelled = false;
    let flushTimer: ReturnType<typeof setTimeout> | undefined;

    function flush(): void {
      flushTimer = undefined;

      if (pending.identities) {
        queryClient.invalidateQueries({ queryKey: queryKeys.identities.all, exact: true });
        pending.identities = false;
      }

      const invalidations = [
        [pending.activity, queryKeys.identities.activity],
        [pending.permissions, queryKeys.identities.permissions],
        [pending.profiles, queryKeys.identities.profile],
        [pending.modules, queryKeys.identities.modules],
      ] as const;

      for (const [dids, queryKey] of invalidations) {
        for (const did of dids) {
          queryClient.invalidateQueries({ queryKey: queryKey(did) });
          if (queryKey === queryKeys.identities.permissions) {
            queryClient.invalidateQueries({ queryKey: queryKeys.identities.permissionHistory(did) });
          }
        }
        dids.clear();
      }
    }

    function scheduleFlush(): void {
      if (flushTimer === undefined) {
        flushTimer = setTimeout(flush, INVALIDATION_DEBOUNCE_MS);
      }
    }

    async function refreshDwnRouting(did: string): Promise<void> {
      const status = await currentAgent.identity.getDwnEndpointStatus({
        didUri  : did,
        refresh : true,
      });
      if (cancelled || dwnRefreshRequested.has(did)) {
        return;
      }

      queryClient.invalidateQueries({ queryKey: queryKeys.identities.dwnEndpoints(did) });
      if (status.status === 'resolution-failed') {
        return;
      }
      if (status.status === 'ready' && did === currentAgent.agentDid.uri) {
        try {
          onAgentDwnEndpoints?.(status.endpoints);
        } catch (error) {
          console.warn('Unable to adopt the refreshed wallet DWN endpoints:', error);
        }
      }

      if (cancelled || dwnRefreshRequested.has(did)) {
        return;
      }
      await currentAgent.sync.refreshIdentityRouting(did);
    }

    function requestDwnRoutingRefresh(did: string): void {
      dwnRefreshRequested.add(did);
      if (dwnRefreshes.has(did)) {
        return;
      }

      const refresh = (async (): Promise<void> => {
        while (!cancelled && dwnRefreshRequested.delete(did)) {
          try {
            await refreshDwnRouting(did);
          } catch (error) {
            if (!cancelled) {
              console.warn(`Unable to refresh DWN routing for ${did}:`, error);
            }
          }
        }
      })().finally(() => {
        dwnRefreshes.delete(did);
        if (!cancelled && dwnRefreshRequested.has(did)) {
          requestDwnRoutingRefresh(did);
        }
      });
      dwnRefreshes.set(did, refresh);
    }

    async function includeAgentDwnWakes(did: string): Promise<void> {
      try {
        const options = await currentAgent.sync.getIdentityOptions(did);
        if (cancelled
          || options === undefined
          || syncRegistrationCoversModule(options, ServiceConfigModuleDefinition.module)) {
          return;
        }
        await currentAgent.sync.ensureIdentityOptions({
          did,
          options: {
            ...options,
            modules: normalizeSyncModules([
              ...options.modules,
              ServiceConfigModuleDefinition.module,
            ]),
          },
        });
      } catch (error) {
        if (!cancelled) {
          console.warn(`Unable to enable DWN endpoint wakes for ${did}:`, error);
        }
      }
    }

    async function openSubscription(
      enbox: Enbox,
      did: string | undefined,
      module?: string,
    ): Promise<void> {
      try {
        // The subscription handler must be supplied at dispatch time — the old
        // MessagesLiveQuery buffered dispatches until a listener attached, and
        // that buffering is gone, so a late handler would drop catch-up events.
        const { status, subscription } = await enbox.dwn.messages.subscribe({
          ...(module === undefined ? {} : { filters: [{ module }] }),
          subscriptionHandler: (message: DwnSubscriptionMessage): void => {
            if (cancelled) {
              return;
            }
            if (message.type === 'event') {
              if (did === undefined) {
                pending.identities = true;
              } else {
                queueIdentityDescriptor(
                  message.event.message.descriptor as SyncMessageDescriptor,
                  did,
                  pending,
                );
              }
              scheduleFlush();
              return;
            }
            if (message.type === 'error') {
              console.warn(
                `Message subscription ended for ${did ?? 'the agent DID'}${module ? ` (${module})` : ''}:`,
                message.error,
              );
            }
          },
        });

        if (cancelled) {
          await subscription?.close();
          return;
        }

        if (!subscription || status.code >= 300) {
          console.warn(
            `Message subscription failed for ${did ?? 'the agent DID'}${module ? ` (${module})` : ''}: ${status.code} ${status.detail}`,
          );
          return;
        }

        messageSubscriptions.push(subscription);
      } catch (error) {
        if (!cancelled) {
          console.warn(
            `Unable to subscribe to messages for ${did ?? 'the agent DID'}${module ? ` (${module})` : ''}:`,
            error,
          );
        }
      }
    }

    async function subscribeIdentity(did: string, delegateDid?: string): Promise<void> {
      const syncOptions = await currentAgent.sync.getIdentityOptions(did);
      if (cancelled || (delegateDid !== undefined && syncOptions === undefined)) {
        return;
      }
      const enbox = new Enbox({
        agent: currentAgent,
        connectedDid: did,
        ...(syncOptions?.delegateDid && { delegateDid: syncOptions.delegateDid }),
      });
      enboxFacades.push(enbox);

      if (!syncOptions?.delegateDid) {
        await openSubscription(enbox, did);
        return;
      }

      if (syncOptions.modules === 'all') {
        await openSubscription(enbox, did);
      } else {
        await Promise.all(
          syncOptions.modules.map((module) => openSubscription(enbox, did, module)),
        );
      }
    }

    const identityTargets = JSON.parse(identityTargetKey) as Array<[string, string | null]>;
    const identityDids = identityTargets
      .map(([connectedDid]) => connectedDid);
    const identityDidSet = new Set(identityDids);
    const agentDid = agent.agentDid?.uri;
    removeListeners.push(agent.sync.on((event: SyncEvent): void => {
      const isAgentDid = event.tenantDid === agentDid;
      if (!isAgentDid && !identityDidSet.has(event.tenantDid)) {
        return;
      }
      if (isServiceConfigNoticeDelivery(event, event.tenantDid)) {
        requestDwnRoutingRefresh(event.tenantDid);
        return;
      }
      if (isAgentDid) {
        if (event.type === 'identity:registration-change') {
          void includeAgentDwnWakes(event.tenantDid);
        }
        if (event.type === 'delivery:applied') {
          pending.identities = true;
          scheduleFlush();
        }
        return;
      }
      if (event.type === 'identity:registration-change') {
        queryClient.invalidateQueries({
          queryKey: queryKeys.identities.dwnEndpoints(event.tenantDid),
        });
        return;
      }
      if (event.type === 'delivery:applied') {
        queueIdentityDescriptor(event.descriptor, event.tenantDid, pending);
        scheduleFlush();
      }
    }));

    if (typeof agentDid === 'string' && agentDid.length > 0) {
      void includeAgentDwnWakes(agentDid);
    }

    if (typeof window !== 'undefined' && typeof currentAgent.sync?.sync === 'function') {
      let lastResumePullAt = 0;
      const pullOnResume = (): void => {
        if (cancelled) {
          return;
        }
        const now = Date.now();
        if (now - lastResumePullAt < RESUME_PULL_COOLDOWN_MS) {
          return;
        }
        lastResumePullAt = now;
        void currentAgent.sync.sync('pull').catch(() => {});
      };
      const onVisibilityChange = (): void => {
        if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
          pullOnResume();
        }
      };
      window.addEventListener('focus', pullOnResume);
      document?.addEventListener('visibilitychange', onVisibilityChange);
      removeListeners.push(() => {
        window.removeEventListener('focus', pullOnResume);
        document?.removeEventListener('visibilitychange', onVisibilityChange);
      });
    }

    const subscriptions = identityTargets.map(
      ([did, delegateDid]) => subscribeIdentity(did, delegateDid ?? undefined),
    );
    if (typeof agentDid === 'string' && agentDid.length > 0) {
      const enbox = new Enbox({ agent, connectedDid: agentDid });
      enboxFacades.push(enbox);
      subscriptions.push(openSubscription(enbox, undefined));
    }
    void Promise.all(subscriptions).catch((error) => {
      if (!cancelled) {
        console.warn('Unable to establish one or more message subscriptions:', error);
      }
    });

    return () => {
      cancelled = true;
      for (const removeListener of removeListeners) {
        removeListener();
      }
      for (const subscription of messageSubscriptions) {
        void subscription.close().catch((error) => {
          console.warn('Unable to close message subscription:', error);
        });
      }
      for (const enbox of enboxFacades) {
        enbox.close();
      }
      if (flushTimer !== undefined) {
        clearTimeout(flushTimer);
      }
    };
  }, [agent, identityTargetKey, onAgentDwnEndpoints, queryClient]);
}
