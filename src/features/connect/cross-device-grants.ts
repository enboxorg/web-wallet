import type { QueryClient } from '@tanstack/react-query';
import {
  executeConnectApproval,
  type ConnectSessionMetadata,
  type DwnModuleDefinition,
  type DwnPermissionGrant,
  type DwnPermissionScope,
} from '@enbox/agent';
import type { ConnectPermissionRequest, ConnectRequest } from '@enbox/connect';

import { mergePermissionRequestsByModule } from '@/components/connect/connect-scope-display';
import { fetchModules } from '@/enbox/queries/identity-queries';
import { queryKeys } from '@/enbox/queries/query-keys';
import type { EnboxAgent } from '@/enbox/types';
import { buildPermissionSections } from '@/features/identities/tabs/permission-sessions';
import { isTrustedDappOrigin } from './connect-kernel';
import { scopeCovers } from './connect-refresh';
import {
  isSupportedConnectGrantScope,
  type ConnectGrantScopeShape,
} from './connect-request-preflight';
import { stripWalletManagedEncryptionKeys } from './module-install';

export const MAX_CROSS_DEVICE_FANOUT_TARGETS = 10;
export const CROSS_DEVICE_FANOUT_BUDGET_MS = 15_000;
const CROSS_DEVICE_FANOUT_CONCURRENCY = 2;

export interface InheritedModulePlan {
  moduleUri: string;
  scopes: DwnPermissionScope[];
  /** True when the current connect request already includes scopes on this module. */
  extendsRequested: boolean;
}

export interface OriginGrantInheritancePlan {
  verifiedOrigin: string;
  modules: InheritedModulePlan[];
  sourceSessionCount: number;
}

export interface CrossDeviceFanOutTarget {
  delegateDid: string;
  session: ConnectSessionMetadata;
  expiresAt: string;
  permissionRequests: ConnectPermissionRequest[];
}

export interface OriginGrantFanOutPlan {
  verifiedOrigin: string;
  targets: CrossDeviceFanOutTarget[];
  moduleUris: string[];
}

export interface CrossDeviceApplySummary {
  inheritedModules: string[];
  fanOutSucceeded: number;
  fanOutFailed: number;
}

type PrimaryConnectRequest = Pick<
  ConnectRequest,
  'appName' | 'appIcon' | 'applicationId' | 'clientMetadata'
>;

export function normalizeVerifiedOrigin(
  origin: string | undefined,
  options?: { allowLocalHttp?: boolean },
): string | undefined {
  if (!origin) return undefined;
  const allowLocalHttp = options?.allowLocalHttp ?? import.meta.env.DEV;
  try {
    const parsed = new URL(origin);
    if (!isTrustedDappOrigin(parsed.origin)) return undefined;
    if (!allowLocalHttp && parsed.protocol !== 'https:') return undefined;
    return parsed.origin;
  } catch {
    return undefined;
  }
}

export function isVerifiedOriginSession(
  session: ConnectSessionMetadata | undefined,
  options?: { allowLocalHttp?: boolean },
): boolean {
  return Boolean(
    session
    && session.transport === 'postMessage'
    && normalizeVerifiedOrigin(session.origin, options) !== undefined,
  );
}

function scopeKey(scope: ConnectGrantScopeShape): string {
  return JSON.stringify([
    scope.interface,
    scope.method,
    scope.module ?? null,
    scope.modulePath ?? null,
    scope.contextId ?? null,
  ]);
}

function activeGrantsForGroup(
  grants: readonly DwnPermissionGrant[],
  nowMs: number,
): ConnectGrantScopeShape[] {
  const scopes: ConnectGrantScopeShape[] = [];
  for (const grant of grants) {
    const expiresAt = Date.parse(grant.dateExpires);
    if (!Number.isFinite(expiresAt) || expiresAt <= nowMs) continue;
    if (isSupportedConnectGrantScope(grant.scope)) {
      scopes.push(grant.scope);
    }
  }
  return scopes;
}

/**
 * Finds previously approved, still-active permissions held by any verified-origin
 * session for `verifiedOrigin` on this owner DID that aren't already covered by
 * `requestedPermissions`, so a new browser/device session can inherit them.
 */
export function planOriginGrantInheritance(params: {
  verifiedOrigin: string | undefined;
  activePermissions: readonly DwnPermissionGrant[] | undefined;
  requestedPermissions: readonly ConnectPermissionRequest[];
  installedModuleUris?: ReadonlySet<string>;
  allowLocalHttp?: boolean;
  now?: Date;
}): OriginGrantInheritancePlan {
  const originOptions = params.allowLocalHttp === undefined
    ? undefined
    : { allowLocalHttp: params.allowLocalHttp };
  const normalizedOrigin = normalizeVerifiedOrigin(params.verifiedOrigin, originOptions);
  if (!normalizedOrigin || !params.activePermissions?.length) {
    return { verifiedOrigin: normalizedOrigin ?? '', modules: [], sourceSessionCount: 0 };
  }

  const now = params.now ?? new Date();
  const nowMs = now.getTime();
  const matchingSessions = buildPermissionSections([...params.activePermissions], now)
    .activeSessions
    .filter((group) =>
      isVerifiedOriginSession(group.session, originOptions)
      && normalizeVerifiedOrigin(group.session.origin, originOptions) === normalizedOrigin,
    );

  if (matchingSessions.length === 0) {
    return { verifiedOrigin: normalizedOrigin, modules: [], sourceSessionCount: 0 };
  }

  const requestedScopes = params.requestedPermissions
    .flatMap((req) => req.permissionScopes)
    .filter(isSupportedConnectGrantScope);
  const requestedModuleUrisWithScopes = new Set(
    params.requestedPermissions
      .filter((req) => req.permissionScopes.some(isSupportedConnectGrantScope))
      .map((req) => req.moduleDefinition.module),
  );

  const dedupedByKey = new Map<string, ConnectGrantScopeShape>();
  for (const sessionGroup of matchingSessions) {
    for (const scope of activeGrantsForGroup(sessionGroup.grants, nowMs)) {
      if (params.installedModuleUris !== undefined && (!scope.module || !params.installedModuleUris.has(scope.module))) {
        continue;
      }
      if (requestedScopes.some((requested) => scopeCovers(requested, scope))) continue;
      const key = scopeKey(scope);
      if (!dedupedByKey.has(key)) {
        dedupedByKey.set(key, structuredClone(scope));
      }
    }
  }

  // Drop narrower modulePath/contextId scopes already covered by a broader inherited grant.
  const candidates = [...dedupedByKey.values()];
  const minimalScopes = candidates.filter((scope) =>
    !candidates.some((other) => other !== scope && scopeCovers(other, scope)),
  );

  const byModule = new Map<string, DwnPermissionScope[]>();
  for (const scope of minimalScopes) {
    const moduleUri = scope.module!;
    const list = byModule.get(moduleUri) ?? [];
    list.push(scope);
    byModule.set(moduleUri, list);
  }

  const modules: InheritedModulePlan[] = [...byModule.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([moduleUri, scopes]) => ({
      moduleUri,
      scopes,
      extendsRequested: requestedModuleUrisWithScopes.has(moduleUri),
    }));

  return {
    verifiedOrigin     : normalizedOrigin,
    modules,
    sourceSessionCount : matchingSessions.length,
  };
}

/**
 * Finds other active verified-origin sessions of the same owner DID + verified origin
 * that are missing any of the scopes in `requestedPermissions`, capped to `maxTargets`
 * newest sessions so incremental approvals automatically reach sibling devices.
 */
export function planOriginGrantFanOut(params: {
  verifiedOrigin: string | undefined;
  activePermissions: readonly DwnPermissionGrant[] | undefined;
  excludeDelegateDid?: string;
  requestedPermissions: readonly ConnectPermissionRequest[];
  maxTargets?: number;
  allowLocalHttp?: boolean;
  now?: Date;
}): OriginGrantFanOutPlan {
  const originOptions = params.allowLocalHttp === undefined
    ? undefined
    : { allowLocalHttp: params.allowLocalHttp };
  const normalizedOrigin = normalizeVerifiedOrigin(params.verifiedOrigin, originOptions);
  const maxTargets = params.maxTargets ?? MAX_CROSS_DEVICE_FANOUT_TARGETS;
  if (!normalizedOrigin || !params.activePermissions?.length || !params.requestedPermissions.length || maxTargets <= 0) {
    return { verifiedOrigin: normalizedOrigin ?? '', targets: [], moduleUris: [] };
  }

  const now = params.now ?? new Date();
  const nowMs = now.getTime();

  const siblingSessions = buildPermissionSections([...params.activePermissions], now)
    .activeSessions
    .filter((group) =>
      group.grantee !== params.excludeDelegateDid
      && group.grantee.startsWith('did:')
      && isVerifiedOriginSession(group.session, originOptions)
      && normalizeVerifiedOrigin(group.session.origin, originOptions) === normalizedOrigin,
    );

  const mergedRequestedPermissions = mergePermissionRequestsByModule([...params.requestedPermissions]);
  const targets: CrossDeviceFanOutTarget[] = [];
  const moduleUriSet = new Set<string>();

  for (const sibling of siblingSessions) {
    if (targets.length >= maxTargets) break;

    const heldScopes = activeGrantsForGroup(sibling.grants, nowMs);
    const missingPermissionRequests: ConnectPermissionRequest[] = [];

    for (const req of mergedRequestedPermissions) {
      const missingByKey = new Map<string, ConnectGrantScopeShape>();
      for (const scope of req.permissionScopes) {
        if (!isSupportedConnectGrantScope(scope)) continue;
        if (heldScopes.some((held) => scopeCovers(held, scope))) continue;
        const key = scopeKey(scope);
        if (!missingByKey.has(key)) {
          missingByKey.set(key, scope);
        }
      }
      const missingCandidates = [...missingByKey.values()];
      const missingScopes = missingCandidates.filter((scope) =>
        !missingCandidates.some((other) => other !== scope && scopeCovers(other, scope)),
      );
      if (missingScopes.length > 0) {
        missingPermissionRequests.push({
          moduleDefinition : req.moduleDefinition,
          permissionScopes : missingScopes,
        });
        moduleUriSet.add(req.moduleDefinition.module);
      }
    }

    if (missingPermissionRequests.length > 0) {
      targets.push({
        delegateDid        : sibling.grantee,
        session            : sibling.session,
        expiresAt          : sibling.dateExpires,
        permissionRequests : missingPermissionRequests,
      });
    }
  }

  return {
    verifiedOrigin : normalizedOrigin,
    targets,
    moduleUris     : [...moduleUriSet],
  };
}

export function invalidateConnectApprovalQueries(
  queryClient: QueryClient | null | undefined,
  ownerDid: string,
): void {
  if (!queryClient || !ownerDid) return;
  void queryClient.invalidateQueries({ queryKey: queryKeys.identities.permissions(ownerDid) });
  void queryClient.invalidateQueries({ queryKey: queryKeys.identities.permissionHistory(ownerDid) });
  void queryClient.invalidateQueries({ queryKey: queryKeys.identities.modules(ownerDid) });
  void queryClient.invalidateQueries({ queryKey: queryKeys.identities.activity(ownerDid) });
}

/**
 * Executes best-effort grant inheritance (to `primaryDelegateDid`) and/or
 * sibling device fan-out directly against the owner's DWNs using separate
 * `executeConnectApproval` calls so each device keeps its own delegate DID,
 * X25519-wrapped `grantKey` records, and contextId-scoped revocation grants.
 */
export async function applyCrossDeviceGrants(params: {
  agent: EnboxAgent;
  ownerDid: string;
  verifiedOrigin: string;
  approvedSessionTtlSeconds: number;
  primaryDelegateDid: string;
  primaryRequest: PrimaryConnectRequest;
  approvedModuleOverrides?: readonly string[];
  inheritance?: OriginGrantInheritancePlan;
  fanOut?: OriginGrantFanOutPlan;
  fanOutBudgetMs?: number;
  allowLocalHttp?: boolean;
  now?: Date;
  onProgress?: (label: string) => void;
}): Promise<CrossDeviceApplySummary> {
  const originOptions = params.allowLocalHttp === undefined
    ? undefined
    : { allowLocalHttp: params.allowLocalHttp };
  const normalizedOrigin = normalizeVerifiedOrigin(params.verifiedOrigin, originOptions);
  if (!normalizedOrigin) {
    return { inheritedModules: [], fanOutSucceeded: 0, fanOutFailed: 0 };
  }

  const inheritedModules: string[] = [];
  if (params.inheritance && params.inheritance.modules.length > 0) {
    params.onProgress?.('Syncing previously approved collections...');
    try {
      const installed = await fetchModules(params.agent, params.ownerDid);
      const definitionByUri = new Map<string, DwnModuleDefinition>(
        installed.map((entry) => [
          entry.uri,
          stripWalletManagedEncryptionKeys(entry.definition as DwnModuleDefinition),
        ]),
      );

      const permissionRequests: ConnectPermissionRequest[] = [];
      for (const item of params.inheritance.modules) {
        const moduleDefinition = definitionByUri.get(item.moduleUri);
        if (!moduleDefinition) continue;
        permissionRequests.push({
          moduleDefinition : moduleDefinition as ConnectPermissionRequest['moduleDefinition'],
          permissionScopes : item.scopes as ConnectPermissionRequest['permissionScopes'],
        });
      }

      const approveInherited = (requestsToApprove: ConnectPermissionRequest[]) =>
        executeConnectApproval({
          agent                     : params.agent,
          providerDid               : params.ownerDid,
          approvedSessionTtlSeconds : params.approvedSessionTtlSeconds,
          transport                 : 'postMessage',
          verifiedRequesterOrigin   : normalizedOrigin,
          request                   : {
            appName       : params.primaryRequest.appName,
            appIcon       : params.primaryRequest.appIcon,
            applicationId : params.primaryRequest.applicationId,
            clientMetadata: {
              ...params.primaryRequest.clientMetadata,
              origin: normalizedOrigin,
            },
            delegateDid        : params.primaryDelegateDid,
            permissionRequests : requestsToApprove,
          },
        });

      if (permissionRequests.length > 0) {
        try {
          await approveInherited(permissionRequests);
          for (const req of permissionRequests) {
            inheritedModules.push(req.moduleDefinition.module);
          }
        } catch (batchError) {
          if (permissionRequests.length === 1) {
            throw batchError;
          }
          console.warn(
            'Batched cross-device grant inheritance failed; retrying per module:',
            batchError,
          );
          for (const req of permissionRequests) {
            try {
              await approveInherited([req]);
              inheritedModules.push(req.moduleDefinition.module);
            } catch (moduleError) {
              console.warn(
                `Cross-device grant inheritance failed for ${req.moduleDefinition.module}:`,
                moduleError,
              );
            }
          }
        }
      }
    } catch (error) {
      console.warn('Cross-device grant inheritance failed (primary connect still succeeded):', error);
    }
  }

  let fanOutSucceeded = 0;
  let fanOutFailed = 0;
  const targets = params.fanOut?.targets ?? [];
  const budgetMs = params.fanOutBudgetMs ?? CROSS_DEVICE_FANOUT_BUDGET_MS;
  if (targets.length > 0 && budgetMs > 0) {
    params.onProgress?.('Updating your other active devices...');
    let cursor = 0;
    let deadlineExceeded = false;
    const deadlineMs = Date.now() + budgetMs;
    const baseNowMs = params.now?.getTime();
    const workerCount = Math.min(CROSS_DEVICE_FANOUT_CONCURRENCY, targets.length);

    const workerPool = Promise.all(
      Array.from({ length: workerCount }, async () => {
        for (;;) {
          if (deadlineExceeded || Date.now() >= deadlineMs) break;
          const index = cursor++;
          if (index >= targets.length) break;
          const target = targets[index];

          const targetExpiresMs = Date.parse(target.expiresAt);
          const nowMs = baseNowMs ?? Date.now();
          const remainingSeconds = Number.isFinite(targetExpiresMs)
            ? Math.floor((targetExpiresMs - nowMs) / 1000)
            : params.approvedSessionTtlSeconds;
          if (remainingSeconds <= 0) continue;
          const targetTtlSeconds = Math.min(params.approvedSessionTtlSeconds, remainingSeconds);

          const targetModuleUris = new Set(
            target.permissionRequests.map((req) => req.moduleDefinition.module),
          );
          const targetOverrides = params.approvedModuleOverrides?.filter((uri) =>
            targetModuleUris.has(uri),
          );

          try {
            await executeConnectApproval({
              agent                     : params.agent,
              providerDid               : params.ownerDid,
              approvedSessionTtlSeconds : targetTtlSeconds,
              ...(targetOverrides && targetOverrides.length > 0
                ? { approvedModuleOverrides: targetOverrides }
                : {}),
              transport               : 'postMessage',
              verifiedRequesterOrigin : normalizedOrigin,
              request                 : {
                appName       : target.session.appName ?? params.primaryRequest.appName,
                appIcon       : target.session.appIcon ?? params.primaryRequest.appIcon,
                applicationId : target.session.applicationId ?? params.primaryRequest.applicationId,
                clientMetadata: {
                  origin    : normalizedOrigin,
                  userAgent : target.session.userAgent,
                  platform  : target.session.platform,
                  language  : target.session.language,
                  languages : target.session.languages,
                  timezone  : target.session.timezone,
                },
                delegateDid        : target.delegateDid,
                permissionRequests : target.permissionRequests,
              },
            });
            fanOutSucceeded += 1;
          } catch (error) {
            fanOutFailed += 1;
            console.warn(
              `Cross-device fan-out failed for sibling delegate ${target.delegateDid}:`,
              error,
            );
          }
        }
      }),
    );
    void workerPool.catch(() => {});

    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<'timeout'>((resolve) => {
      timeoutId = setTimeout(() => {
        deadlineExceeded = true;
        resolve('timeout');
      }, budgetMs);
    });

    try {
      const outcome = await Promise.race([
        workerPool.then(() => 'done' as const),
        timeoutPromise,
      ]);
      if (outcome === 'timeout') {
        console.warn(
          `Cross-device fan-out reached ${budgetMs}ms budget before finishing all sibling devices.`,
        );
      }
    } finally {
      if (timeoutId !== undefined) {
        clearTimeout(timeoutId);
      }
    }
  }

  return { inheritedModules, fanOutSucceeded, fanOutFailed };
}
