import {
  DwnPermissionsModule,
  executeConnectApproval,
  type ConnectSessionMetadata,
  type DwnModuleDefinition,
  type DwnPermissionGrant,
  type DwnPermissionScope,
} from '@enbox/agent';
import type { ConnectPermissionRequest, ConnectRequest } from '@enbox/connect';

import { fetchModules } from '@/enbox/queries/identity-queries';
import type { EnboxAgent } from '@/enbox/types';
import { buildPermissionSections } from '@/features/identities/tabs/permission-sessions';
import { isTrustedDappOrigin } from './connect-kernel';

export const MAX_CROSS_DEVICE_FANOUT_TARGETS = 10;
const CROSS_DEVICE_FANOUT_CONCURRENCY = 2;

type ScopeShape = DwnPermissionScope & {
  interface: string;
  method: string;
  module?: string;
  modulePath?: string;
  contextId?: string;
};

export interface InheritedModulePlan {
  moduleUri: string;
  scopes: DwnPermissionScope[];
}

export interface OriginGrantInheritancePlan {
  verifiedOrigin: string;
  modules: InheritedModulePlan[];
  sourceSessionCount: number;
}

export interface CrossDeviceFanOutTarget {
  delegateDid: string;
  session: ConnectSessionMetadata;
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

export function normalizeVerifiedOrigin(origin: string | undefined): string | undefined {
  if (!origin) return undefined;
  try {
    const parsed = new URL(origin);
    if (!isTrustedDappOrigin(parsed.origin)) return undefined;
    return parsed.origin;
  } catch {
    return undefined;
  }
}

export function isVerifiedOriginSession(session: ConnectSessionMetadata | undefined): boolean {
  return Boolean(
    session
    && session.transport === 'postMessage'
    && normalizeVerifiedOrigin(session.origin) !== undefined,
  );
}

function isSupportedConnectGrantScope(scope: unknown): scope is ScopeShape {
  if (!scope || typeof scope !== 'object') return false;
  const candidate = scope as Partial<ScopeShape>;
  if (typeof candidate.interface !== 'string' || typeof candidate.method !== 'string') return false;
  if (typeof candidate.module !== 'string' || candidate.module.length === 0) return false;
  if (candidate.module === DwnPermissionsModule.uri) return false;

  const method = candidate.method as string;
  if (
    candidate.interface === 'Records'
    && (method === 'Query' || method === 'Subscribe' || method === 'Count')
  ) {
    return false;
  }
  if (candidate.interface === 'Modules' && method === 'Configure') {
    return false;
  }
  return true;
}

function scopeCovers(granted: ScopeShape, requested: ScopeShape): boolean {
  if (granted.interface !== requested.interface || granted.method !== requested.method) return false;
  if (granted.module !== undefined && granted.module !== requested.module) return false;
  if (granted.modulePath !== undefined && granted.modulePath !== requested.modulePath) return false;
  if (granted.contextId !== undefined && granted.contextId !== requested.contextId) return false;
  return true;
}

function scopeKey(scope: ScopeShape): string {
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
): ScopeShape[] {
  const scopes: ScopeShape[] = [];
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
  now?: Date;
}): OriginGrantInheritancePlan {
  const normalizedOrigin = normalizeVerifiedOrigin(params.verifiedOrigin);
  if (!normalizedOrigin || !params.activePermissions?.length) {
    return { verifiedOrigin: normalizedOrigin ?? '', modules: [], sourceSessionCount: 0 };
  }

  const now = params.now ?? new Date();
  const nowMs = now.getTime();
  const matchingSessions = buildPermissionSections([...params.activePermissions], now)
    .activeSessions
    .filter((group) =>
      isVerifiedOriginSession(group.session)
      && normalizeVerifiedOrigin(group.session.origin) === normalizedOrigin,
    );

  if (matchingSessions.length === 0) {
    return { verifiedOrigin: normalizedOrigin, modules: [], sourceSessionCount: 0 };
  }

  const requestedScopes = params.requestedPermissions
    .flatMap((req) => req.permissionScopes)
    .filter(isSupportedConnectGrantScope);

  const dedupedByKey = new Map<string, ScopeShape>();
  for (const sessionGroup of matchingSessions) {
    for (const scope of activeGrantsForGroup(sessionGroup.grants, nowMs)) {
      if (requestedScopes.some((requested) => scopeCovers(requested, scope))) continue;
      const key = scopeKey(scope);
      if (!dedupedByKey.has(key)) {
        dedupedByKey.set(key, structuredClone(scope));
      }
    }
  }

  const byModule = new Map<string, DwnPermissionScope[]>();
  for (const scope of dedupedByKey.values()) {
    const moduleUri = scope.module!;
    const list = byModule.get(moduleUri) ?? [];
    list.push(scope);
    byModule.set(moduleUri, list);
  }

  const modules: InheritedModulePlan[] = [...byModule.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([moduleUri, scopes]) => ({ moduleUri, scopes }));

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
  now?: Date;
}): OriginGrantFanOutPlan {
  const normalizedOrigin = normalizeVerifiedOrigin(params.verifiedOrigin);
  if (!normalizedOrigin || !params.activePermissions?.length || !params.requestedPermissions.length) {
    return { verifiedOrigin: normalizedOrigin ?? '', targets: [], moduleUris: [] };
  }

  const now = params.now ?? new Date();
  const nowMs = now.getTime();
  const maxTargets = params.maxTargets ?? MAX_CROSS_DEVICE_FANOUT_TARGETS;

  const siblingSessions = buildPermissionSections([...params.activePermissions], now)
    .activeSessions
    .filter((group) =>
      group.grantee !== params.excludeDelegateDid
      && group.grantee.startsWith('did:')
      && isVerifiedOriginSession(group.session)
      && normalizeVerifiedOrigin(group.session.origin) === normalizedOrigin,
    )
    .slice(0, maxTargets);

  const targets: CrossDeviceFanOutTarget[] = [];
  const moduleUriSet = new Set<string>();

  for (const sibling of siblingSessions) {
    const heldScopes = activeGrantsForGroup(sibling.grants, nowMs);
    const missingPermissionRequests: ConnectPermissionRequest[] = [];

    for (const req of params.requestedPermissions) {
      const missingScopes = req.permissionScopes.filter((scope) =>
        isSupportedConnectGrantScope(scope)
        && !heldScopes.some((held) => scopeCovers(held, scope)),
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
  inheritance?: OriginGrantInheritancePlan;
  fanOut?: OriginGrantFanOutPlan;
  onProgress?: (label: string) => void;
}): Promise<CrossDeviceApplySummary> {
  const normalizedOrigin = normalizeVerifiedOrigin(params.verifiedOrigin);
  if (!normalizedOrigin) {
    return { inheritedModules: [], fanOutSucceeded: 0, fanOutFailed: 0 };
  }

  const inheritedModules: string[] = [];
  if (params.inheritance && params.inheritance.modules.length > 0) {
    params.onProgress?.('Syncing previously approved collections...');
    try {
      const installed = await fetchModules(params.agent, params.ownerDid);
      const definitionByUri = new Map<string, DwnModuleDefinition>(
        installed.map((entry) => [entry.uri, entry.definition as DwnModuleDefinition]),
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

      if (permissionRequests.length > 0) {
        await executeConnectApproval({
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
            delegateDid : params.primaryDelegateDid,
            permissionRequests,
          },
        });
        for (const req of permissionRequests) {
          inheritedModules.push(req.moduleDefinition.module);
        }
      }
    } catch (error) {
      console.warn('Cross-device grant inheritance failed (primary connect still succeeded):', error);
    }
  }

  let fanOutSucceeded = 0;
  let fanOutFailed = 0;
  const targets = params.fanOut?.targets ?? [];
  if (targets.length > 0) {
    params.onProgress?.('Updating your other active devices...');
    let cursor = 0;
    const workerCount = Math.min(CROSS_DEVICE_FANOUT_CONCURRENCY, targets.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        for (;;) {
          const index = cursor++;
          if (index >= targets.length) break;
          const target = targets[index];
          try {
            await executeConnectApproval({
              agent                     : params.agent,
              providerDid               : params.ownerDid,
              approvedSessionTtlSeconds : params.approvedSessionTtlSeconds,
              transport                 : 'postMessage',
              verifiedRequesterOrigin   : normalizedOrigin,
              request                   : {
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
  }

  return { inheritedModules, fanOutSucceeded, fanOutFailed };
}
