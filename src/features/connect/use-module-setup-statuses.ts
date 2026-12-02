import { useEffect, useMemo, useState } from 'react';
import type { DwnModuleDefinition } from '@enbox/agent';
import type { ConnectPermissionRequest } from '@enbox/connect';
import { authoredModuleDefinitionsEqual } from '@enbox/dwn-sdk-js';

import { withPromiseTimeout } from '@/lib/promise-timeout';
import {
  getRequestedModuleDefinitionsConflictMessage,
  queryModuleSetupStatus,
  type ModuleSetupStatus,
} from './module-install';

type ModuleSetupAgent = Parameters<typeof queryModuleSetupStatus>[1];

const MODULE_SETUP_CHECK_TIMEOUT_MS = 10_000;

export type ModuleSetupStatusMap = Record<string, ModuleSetupStatus>;
export type InstalledModuleDefinitionMap = Record<string, DwnModuleDefinition>;

export interface ModuleSetupInspectionResult {
  statuses: ModuleSetupStatusMap;
  installedDefinitions: InstalledModuleDefinitionMap;
}

function collectModuleDefinitions(permissions: ConnectPermissionRequest[]) {
  const byModule = new Map<string, ConnectPermissionRequest['moduleDefinition']>();
  const conflicts = new Set<string>();
  const usedUris = new Set(permissions.flatMap(permission => Object.values(permission.moduleDefinition.uses ?? {})));
  const grantedUris = new Set(permissions.filter(permission => permission.permissionScopes.length > 0)
    .map(permission => permission.moduleDefinition.module));
  const inferredProviderUris = new Set(permissions.filter(permission => permission.permissionScopes.length === 0
    && usedUris.has(permission.moduleDefinition.module) && !grantedUris.has(permission.moduleDefinition.module))
    .map(permission => permission.moduleDefinition.module));

  for (const permission of permissions) {
    const definition = permission.moduleDefinition;
    if (getRequestedModuleDefinitionsConflictMessage([definition]) !== undefined) {
      conflicts.add(definition.module);
    }

    const existing = byModule.get(definition.module);
    if (existing && !authoredModuleDefinitionsEqual(existing, definition, { includeMetadata: true })) {
      conflicts.add(definition.module);
    } else if (existing === undefined) {
      byModule.set(definition.module, definition);
    }
  }

  return { definitions: [...byModule.values()], conflicts, inferredProviderUris };
}

export function moduleSetupAllowsApproval(
  permissions: ConnectPermissionRequest[],
  statuses: ModuleSetupStatusMap,
  overriddenModules: ReadonlySet<string> = new Set(),
): boolean {
  return [...new Set(permissions.map((permission) => permission.moduleDefinition.module))]
    .every((module) =>
      statuses[module] === 'configured'
      || statuses[module] === 'install'
      || statuses[module] === 'upgrade'
      // An 'override' conflict only clears approval once the owner has explicitly
      // opted into replacing the installed definition for that module.
      || (statuses[module] === 'override' && overriddenModules.has(module))
    );
}

/**
 * Module URIs whose setup resolved to an overridable definition conflict —
 * a non-canonical module installed with a different definition. These are the
 * modules the owner may choose to reconfigure (replace) during approval.
 */
export function getOverridableModules(statuses: ModuleSetupStatusMap): string[] {
  return Object.entries(statuses)
    .filter(([, status]) => status === 'override')
    .map(([module]) => module);
}

const EMPTY_INSTALLED_DEFINITIONS: InstalledModuleDefinitionMap = {};

export function useModuleSetupInspection(
  selectedDid: string,
  agent: ModuleSetupAgent,
  permissions: ConnectPermissionRequest[],
  retryKey = 0,
): ModuleSetupInspectionResult {
  const collectedModules = useMemo(() =>
    collectModuleDefinitions(permissions),
  [permissions]);
  const { definitions: moduleDefinitions, conflicts, inferredProviderUris } = collectedModules;
  const statusKey = useMemo(() => JSON.stringify([
    selectedDid,
    moduleDefinitions,
    [...conflicts].sort(),
    [...inferredProviderUris].sort(),
  ]), [conflicts, inferredProviderUris, moduleDefinitions, selectedDid]);
  const pendingStatuses = useMemo(() => Object.fromEntries(
    moduleDefinitions.map((definition) => [
      definition.module,
      conflicts.has(definition.module) ? 'conflict' as const : 'checking' as const,
    ]),
  ), [conflicts, moduleDefinitions]);
  const [resolved, setResolved] = useState<{
    key: string;
    statuses: ModuleSetupStatusMap;
    installedDefinitions: InstalledModuleDefinitionMap;
  }>({ key: '', statuses: {}, installedDefinitions: EMPTY_INSTALLED_DEFINITIONS });

  useEffect(() => {
    if (!selectedDid || moduleDefinitions.length === 0) {
      setResolved({ key: statusKey, statuses: {}, installedDefinitions: EMPTY_INSTALLED_DEFINITIONS });
      return;
    }

    let cancelled = false;
    setResolved({ key: statusKey, statuses: pendingStatuses, installedDefinitions: EMPTY_INSTALLED_DEFINITIONS });

    void Promise.all(
      moduleDefinitions
        .filter((definition) => !conflicts.has(definition.module))
        .map(async (definition) => {
          let installedDefinition: DwnModuleDefinition | undefined;
          try {
            const status = await withPromiseTimeout(
              () => queryModuleSetupStatus(selectedDid, agent, definition, {
                reuseInstalledDefinition: inferredProviderUris.has(definition.module),
                onInstalledDefinition   : (installed) => { installedDefinition = installed; },
              }),
              MODULE_SETUP_CHECK_TIMEOUT_MS,
              () => new Error('Module setup check timed out.'),
            );
            return [definition.module, status, installedDefinition] as const;
          } catch (err) {
            console.warn(`Could not check module setup for ${definition.module}:`, err);
            return [definition.module, 'unavailable' as const, undefined] as const;
          }
        }),
    ).then((entries) => {
      if (!cancelled) {
        const statuses: ModuleSetupStatusMap = { ...pendingStatuses };
        const installedDefinitions: InstalledModuleDefinitionMap = {};
        for (const [uri, status, installed] of entries) {
          statuses[uri] = status;
          if (installed !== undefined) {
            installedDefinitions[uri] = installed;
          }
        }
        setResolved({ key: statusKey, statuses, installedDefinitions });
      }
    });

    return () => {
      cancelled = true;
    };
  }, [agent, conflicts, inferredProviderUris, pendingStatuses, moduleDefinitions, retryKey, selectedDid, statusKey]);

  if (!selectedDid || moduleDefinitions.length === 0) {
    return { statuses: {}, installedDefinitions: EMPTY_INSTALLED_DEFINITIONS };
  }
  return resolved.key === statusKey
    ? { statuses: resolved.statuses, installedDefinitions: resolved.installedDefinitions }
    : { statuses: pendingStatuses, installedDefinitions: EMPTY_INSTALLED_DEFINITIONS };
}

export function useModuleSetupStatuses(
  selectedDid: string,
  agent: ModuleSetupAgent,
  permissions: ConnectPermissionRequest[],
  retryKey = 0,
): ModuleSetupStatusMap {
  return useModuleSetupInspection(selectedDid, agent, permissions, retryKey).statuses;
}
