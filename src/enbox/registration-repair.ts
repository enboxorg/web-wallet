import type { SyncEvent } from '@enbox/agent';

import { normalizeDwnEndpoints } from '@/lib/dwn-endpoints';
import { probeDwnEndpoint } from '@/lib/dwn-gate';
import { type TermsRepairEntry, useTermsRepairStore } from '@/stores/terms-repair-store';

import type { EnboxAgent } from './types';
import { makeKeyedSingleFlight } from './effect/keyed-single-flight';
import { ensureRegistrationForDids } from './registration';

const OUTDATED_TERMS_DETAIL = 'Agreed terms-of-service is outdated.';
const REPAIRABLE_REGISTRATION_DETAILS = [
  'Not a registered tenant.',
  OUTDATED_TERMS_DETAIL,
] as const;

const registrationRepairFlights = makeKeyedSingleFlight();

export function isOutdatedTermsFailure(error: string): boolean {
  const normalizedError = error.trim();
  return /(?:^|\D)401(?:\D|$)/.test(normalizedError) && normalizedError.endsWith(OUTDATED_TERMS_DETAIL);
}

/**
 * Match only the server's definitive registration failures. A suspended
 * tenant, generic 401, or transport failure must remain a visible failure and
 * must never trigger an account-affecting registration request.
 */
export function isRepairableRegistrationFailure(error: string): boolean {
  const normalizedError = error.trim();
  if (!/(?:^|\D)401(?:\D|$)/.test(normalizedError)) {
    return false;
  }

  return REPAIRABLE_REGISTRATION_DETAILS.some((detail) =>
    normalizedError.endsWith(detail)
  );
}

/** Complete registration + routing refresh after the user accepts updated terms for a paused endpoint. */
export async function repairAcceptedTermsForEndpoint(
  agent: EnboxAgent,
  entry: TermsRepairEntry,
): Promise<void> {
  const store = useTermsRepairStore.getState();
  let firstError: unknown;
  for (const tenantDid of entry.tenantDids) {
    const repairKey = JSON.stringify([tenantDid, entry.endpoint]);
    try {
      await registrationRepairFlights.run(agent, repairKey, async (): Promise<void> => {
        await ensureRegistrationForDids(agent, [entry.endpoint], [tenantDid], {
          serverInfoByEndpoint: { [entry.endpoint]: entry.serverInfo },
          acceptedTermsHashesByEndpoint: { [entry.endpoint]: entry.termsHash },
        });
        await agent.sync.refreshIdentityRouting(tenantDid);
      });
      store.recordRepairSuccess(entry.endpoint, tenantDid);
    } catch (err) {
      firstError ??= err;
      store.recordRepairFailure({
        endpoint: entry.endpoint,
        termsText: entry.termsText,
        termsHash: entry.termsHash,
        serverInfo: entry.serverInfo,
        tenantDid,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  if (firstError !== undefined) throw firstError;
}

/**
 * Repair a remote tenant registration only after sync receives a definitive
 * server rejection. For outdated terms-of-service rejections, groups overlapping
 * repairs per endpoint for the lifetime of the active batch, prompts once per
 * `(endpoint, termsHash)`, retains failed DIDs on post-acceptance failure for
 * visible recovery, and refreshes routing on success (covering PoW and provider-auth).
 */
export async function repairRegistrationFromSyncEvent(
  agent: EnboxAgent,
  event: SyncEvent,
): Promise<boolean> {
  if (event.type !== 'repair:failed' || !isRepairableRegistrationFailure(event.error)) {
    return false;
  }

  const [endpoint] = normalizeDwnEndpoints([event.remoteEndpoint]);
  const repairKey = JSON.stringify([event.tenantDid, endpoint]);
  return registrationRepairFlights.run(agent, repairKey, async (): Promise<boolean> => {
    if (isOutdatedTermsFailure(event.error)) {
      const store = useTermsRepairStore.getState();
      store.beginRepairBatch(endpoint);
      try {
        const probed = await probeDwnEndpoint(endpoint);
        if (probed.status !== 'ready' || !probed.serverInfo || probed.kind === 'unsupported') {
          throw new Error(probed.unsupportedReason ?? probed.error ?? `Unable to fetch updated terms of service for ${endpoint}.`);
        }
        if (!probed.termsText || !probed.termsHash) {
          throw new Error(`Endpoint ${endpoint} reported outdated terms of service but did not advertise terms text.`);
        }
        const acceptedHash = await store.requestAcceptance({
          endpoint,
          termsText: probed.termsText,
          termsHash: probed.termsHash,
          serverInfo: probed.serverInfo,
          tenantDid: event.tenantDid,
        });
        if (!acceptedHash) {
          return false;
        }
        try {
          await ensureRegistrationForDids(agent, [endpoint], [event.tenantDid], {
            serverInfoByEndpoint: { [endpoint]: probed.serverInfo },
            acceptedTermsHashesByEndpoint: { [endpoint]: acceptedHash },
          });
          await agent.sync.refreshIdentityRouting(event.tenantDid);
          store.recordRepairSuccess(endpoint, event.tenantDid);
          return true;
        } catch (err) {
          store.recordRepairFailure({
            endpoint,
            termsText: probed.termsText,
            termsHash: acceptedHash,
            serverInfo: probed.serverInfo,
            tenantDid: event.tenantDid,
            error: err instanceof Error ? err.message : String(err),
          });
          throw err;
        }
      } finally {
        store.endRepairBatch(endpoint);
      }
    }

    await ensureRegistrationForDids(agent, [endpoint], [event.tenantDid]);
    await agent.sync.refreshIdentityRouting(event.tenantDid);
    return true;
  });
}
