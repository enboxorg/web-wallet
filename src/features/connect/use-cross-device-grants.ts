import { useCallback, useEffect, useMemo, useState } from 'react';
import type { DwnPermissionGrant } from '@enbox/agent';
import type { ConnectPermissionRequest, ConnectRequest } from '@enbox/connect';

import type { CrossDeviceSyncOptionsProps } from '@/components/connect/CrossDeviceSyncOption';
import type { OwnerPermissionsResult } from '@/enbox/hooks/use-all-permissions';
import { useModules } from '@/enbox/hooks/use-modules';
import { usePermissions } from '@/enbox/hooks/use-permissions';
import type { EnboxAgent } from '@/enbox/types';
import type { ConnectRefreshDetection, RefreshAccessSplit } from './connect-refresh';
import {
  applyCrossDeviceGrants,
  isVerifiedOriginSession,
  normalizeVerifiedOrigin,
  planOriginGrantFanOut,
  planOriginGrantInheritance,
} from './cross-device-grants';

const EMPTY_PERMISSION_REQUESTS: ConnectPermissionRequest[] = [];

export interface UseCrossDeviceGrantsParams {
  canVerifyOrigin: boolean;
  candidateOrigin: string | undefined;
  originCheckPending?: boolean;
  fetchActivePermissions: boolean;
  isRefresh: boolean;
  refreshDetection: ConnectRefreshDetection;
  refreshSplit?: RefreshAccessSplit;
  allPermissionsData?: readonly OwnerPermissionsResult[];
  authenticationOnly: boolean;
  needsOnboarding: boolean;
  approvalDid: string;
  request: ConnectRequest | undefined;
  requestedPermissions: readonly ConnectPermissionRequest[];
}

export function useCrossDeviceGrants({
  canVerifyOrigin,
  candidateOrigin,
  originCheckPending = false,
  fetchActivePermissions,
  isRefresh,
  refreshDetection,
  refreshSplit,
  allPermissionsData,
  authenticationOnly,
  needsOnboarding,
  approvalDid,
  request,
  requestedPermissions,
}: UseCrossDeviceGrantsParams) {
  const [inheritExistingAccess, setInheritExistingAccess] = useState(true);
  const [syncToOtherDevices, setSyncToOtherDevices] = useState(true);

  useEffect(() => {
    setInheritExistingAccess(true);
    setSyncToOtherDevices(true);
  }, [approvalDid, request]);

  const verifiedOrigin = useMemo(() => {
    if (!canVerifyOrigin || !candidateOrigin) {
      return undefined;
    }
    const normalized = normalizeVerifiedOrigin(candidateOrigin);
    if (!normalized) return undefined;
    if (isRefresh) {
      if (refreshDetection.matchState !== 'matched') return undefined;
      const matchedSession = refreshDetection.matchedSession?.session;
      if (
        !isVerifiedOriginSession(matchedSession)
        || normalizeVerifiedOrigin(matchedSession?.origin) !== normalized
      ) {
        return undefined;
      }
    }
    return normalized;
  }, [canVerifyOrigin, candidateOrigin, isRefresh, refreshDetection]);

  const shouldQueryPermissions = request !== undefined
    && !authenticationOnly
    && !isRefresh
    && fetchActivePermissions;
  const {
    data: queriedPermissions,
    isLoading: queriedPermissionsLoading,
  } = usePermissions(
    shouldQueryPermissions ? approvalDid : '',
    { activeOnly: true },
  );

  const shouldQueryInstalledModules = request !== undefined
    && !isRefresh
    && !authenticationOnly
    && !needsOnboarding
    && Boolean(verifiedOrigin)
    && Boolean(approvalDid);
  const {
    data: installedModules,
    isLoading: installedModulesLoading,
  } = useModules(shouldQueryInstalledModules ? approvalDid : '');
  const installedModuleUris = useMemo(
    () => (installedModules ? new Set(installedModules.map((module) => module.uri)) : undefined),
    [installedModules],
  );

  // On refresh, `useAllPermissions` already loaded non-revoked grants for every
  // owner DID, so derive active permissions for `approvalDid` without issuing a
  // duplicate DWN query.
  const activePermissions = useMemo<DwnPermissionGrant[] | undefined>(() => {
    if (!isRefresh) return queriedPermissions;
    if (!approvalDid || !allPermissionsData) return undefined;
    const ownerEntry = allPermissionsData.find((entry) => entry.ownerDid === approvalDid);
    if (!ownerEntry) return undefined;
    const revokedIds = new Set(ownerEntry.revokedGrantIds);
    return ownerEntry.permissions.filter((grant) => !revokedIds.has(grant.id));
  }, [allPermissionsData, approvalDid, isRefresh, queriedPermissions]);

  const inheritancePlan = useMemo(() => {
    if (
      isRefresh
      || authenticationOnly
      || needsOnboarding
      || !verifiedOrigin
      || !approvalDid
    ) {
      return undefined;
    }
    return planOriginGrantInheritance({
      verifiedOrigin,
      activePermissions,
      requestedPermissions,
      installedModuleUris,
    });
  }, [
    activePermissions,
    approvalDid,
    authenticationOnly,
    installedModuleUris,
    isRefresh,
    needsOnboarding,
    requestedPermissions,
    verifiedOrigin,
  ]);

  const fanOutPlan = useMemo(() => {
    const fanOutRequests = isRefresh
      ? (refreshSplit?.added ?? EMPTY_PERMISSION_REQUESTS)
      : requestedPermissions;
    if (
      authenticationOnly
      || needsOnboarding
      || !verifiedOrigin
      || !approvalDid
      || !fanOutRequests.length
    ) {
      return undefined;
    }
    return planOriginGrantFanOut({
      verifiedOrigin,
      activePermissions,
      excludeDelegateDid   : isRefresh ? request?.delegateDid : undefined,
      requestedPermissions : fanOutRequests,
    });
  }, [
    activePermissions,
    approvalDid,
    authenticationOnly,
    isRefresh,
    needsOnboarding,
    refreshSplit,
    request?.delegateDid,
    requestedPermissions,
    verifiedOrigin,
  ]);

  const checkPending = !needsOnboarding && (
    originCheckPending
    || (canVerifyOrigin && !isRefresh && !authenticationOnly && fetchActivePermissions && Boolean(approvalDid) && queriedPermissionsLoading)
    || (shouldQueryInstalledModules && installedModulesLoading)
  );

  const originDisplay = !authenticationOnly && !needsOnboarding && approvalDid && verifiedOrigin
    ? verifiedOrigin.replace(/^https:\/\//i, '')
    : undefined;

  const buildAfterPrimaryApproval = useCallback((params: {
    agent: EnboxAgent;
    ownerDid: string;
    approvedSessionTtlSeconds: number;
    primaryRequest: ConnectRequest;
    approvedModuleOverrides: readonly string[];
    onProgress: (label: string) => void;
  }) => {
    if (params.primaryRequest.requestType === 'authenticate' || !verifiedOrigin) {
      return undefined;
    }
    const shouldInherit = inheritExistingAccess && (inheritancePlan?.modules.length ?? 0) > 0;
    const shouldFanOut = syncToOtherDevices && (fanOutPlan?.targets.length ?? 0) > 0;
    if (!shouldInherit && !shouldFanOut) {
      return undefined;
    }
    return async ({ delegateDid }: { delegateDid: string }) => {
      await applyCrossDeviceGrants({
        agent                     : params.agent,
        ownerDid                  : params.ownerDid,
        verifiedOrigin,
        approvedSessionTtlSeconds : params.approvedSessionTtlSeconds,
        primaryDelegateDid        : delegateDid,
        primaryRequest            : params.primaryRequest,
        approvedModuleOverrides   : params.approvedModuleOverrides,
        inheritance               : shouldInherit ? inheritancePlan : undefined,
        fanOut                    : shouldFanOut ? fanOutPlan : undefined,
        onProgress                : params.onProgress,
      });
    };
  }, [fanOutPlan, inheritExistingAccess, inheritancePlan, syncToOtherDevices, verifiedOrigin]);

  const optionsProps: CrossDeviceSyncOptionsProps = {
    originDisplay,
    inheritanceModules : inheritancePlan?.modules,
    inheritChecked     : inheritExistingAccess,
    onInheritChange    : setInheritExistingAccess,
    fanOutDeviceCount  : fanOutPlan?.targets.length ?? 0,
    fanOutModuleUris   : fanOutPlan?.moduleUris,
    fanOutChecked      : syncToOtherDevices,
    onFanOutChange     : setSyncToOtherDevices,
  };

  return {
    verifiedOrigin,
    activePermissions,
    checkPending,
    optionsProps,
    buildAfterPrimaryApproval,
  };
}
