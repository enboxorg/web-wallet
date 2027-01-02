import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router';
import { CheckCircle2, HardDrive, KeyRound, RefreshCw, Ticket } from 'lucide-react';
import { toast } from 'sonner';

import { PageHeader } from '@/components/ui/PageHeader';
import { Card } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Select } from '@/components/ui/Select';
import { Badge } from '@/components/ui/Badge';
import { ErrorAlert } from '@/components/ui/ErrorAlert';
import { Loader } from '@/components/ui/Loader';

import { useAgent } from '@/enbox/hooks/use-agent';
import { useIdentities } from '@/enbox/hooks/use-identities';
import { useDwnEndpoints } from '@/enbox/hooks/use-dwn-endpoints';
import { DEFAULT_DWN_ENDPOINTS, normalizeDwnEndpoint } from '@/lib/dwn-endpoints';
import {
  clearEndpointBlindTokenCache,
  DEFAULT_MINT_URL,
  type DwnQuotaResponse,
  type EndpointBlindTokenInfo,
  fetchEndpointBlindTokenInfo,
  fetchEndpointQuota,
  findNonDwnAudiences,
  formatStorageBytes,
  formatStorageUnitLabel,
  getHeldTokenCountForDid,
  grantsFromBlindTokens,
  type InvitePreview,
  isPrimaryProfileDid,
  isTokenAlreadySpentError,
  NON_DWN_INVITE_MESSAGE,
  NonDwnInviteError,
  normalizeBaseUrl,
  normalizeInviteGrants,
  preferredStorageUnitForDid,
  previewInvite,
  type ServerBlindTokenDescriptor,
  summarizeStorageGrants,
} from '@/lib/blind-tokens';
import {
  type BlindTokenVaultSummary,
  claimAndStoreInvite,
  getPendingInviteRedemption,
  getReusablePendingRegistrationEndpoints,
  getVaultSummary,
  pruneExpiredServiceTokens,
  redeemStorageTokenForDid,
  TokenAlreadySpentTopUpError,
} from '@/enbox/blind-token-vault';
import { validateBlindTokenDescriptor } from '@/lib/dwn-gate';
import { ensureRegistrationForDids } from '@/enbox/registration';
import {
  applyHeldStorageTokensToExistingWallet,
  claimAndApplyStarterStorageForExistingWallet,
  probeRemoteStarterStorage,
  type RemoteStarterStorageAvailability,
} from '@/features/connect/starter-storage-handoff';

interface EndpointStorageStatus {
  endpoint: string;
  loading: boolean;
  error?: string;
  info?: EndpointBlindTokenInfo;
  quota?: DwnQuotaResponse;
}

function formatShortDate(iso: string | null | undefined): string {
  if (!iso) return 'Unknown';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
}

function truncateDid(did: string): string {
  if (did.length <= 28) return did;
  return `${did.slice(0, 16)}...${did.slice(-8)}`;
}

function formatEndpointLabel(endpoint: string): string {
  try {
    return new URL(endpoint).host;
  } catch {
    return endpoint;
  }
}

function formatHeldUnits(byUnit: Readonly<Record<string, number>>): string {
  return Object.entries(byUnit)
    .filter(([, count]) => count > 0)
    .map(([unit, count]) => `${count} × ${formatStorageUnitLabel(unit)}`)
    .join(', ');
}

function isLeaseCurrentlyActive(lease: { active: boolean; expiresAt: string }): boolean {
  if (!lease.active) return false;
  const expiresMs = Date.parse(lease.expiresAt);
  return !Number.isFinite(expiresMs) || expiresMs > Date.now();
}

export default function StoragePage() {
  const agent = useAgent();
  const { data: identities, isLoading: identitiesLoading } = useIdentities();
  const [searchParams, setSearchParams] = useSearchParams();
  const urlHandoffToken = searchParams.get('st')?.trim() || null;

  const [vaultSummary, setVaultSummary] = useState<BlindTokenVaultSummary | null>(null);
  const [vaultLoading, setVaultLoading] = useState(true);
  const [vaultError, setVaultError] = useState<string | null>(null);
  const [cleaningExpired, setCleaningExpired] = useState(false);
  const [applyingAll, setApplyingAll] = useState(false);

  // Incoming ?st=<handoffId> handoff state
  const [handoffToken, setHandoffToken] = useState<string | null>(() => urlHandoffToken);
  const [remoteHandoff, setRemoteHandoff] = useState<RemoteStarterStorageAvailability | null>(null);
  const [handoffProbing, setHandoffProbing] = useState(false);
  const [handoffUnavailable, setHandoffUnavailable] = useState(false);
  const [handoffClaiming, setHandoffClaiming] = useState(false);
  const [handoffError, setHandoffError] = useState<string | null>(null);

  const [inviteCode, setInviteCode] = useState('');
  const [invitePreview, setInvitePreview] = useState<InvitePreview | null>(null);
  const [inviteBusy, setInviteBusy] = useState<'preview' | 'claim' | null>(null);
  const [inviteError, setInviteError] = useState<string | null>(null);
  const [nonDwnNotice, setNonDwnNotice] = useState<string | null>(null);

  const agentDidUri = agent?.agentDid?.uri ?? '';
  const identitiesReady = !identitiesLoading && identities !== undefined;

  // Keep real profile identities strictly separate from `agentDid` so automatic
  // bundle application never passes `agentDid` as the primary profile DID.
  const profileOptions = useMemo(() => {
    if (!identitiesReady) return [];
    return (identities ?? []).map((identity: any) => {
      const didUri: string = identity?.did?.uri ?? '';
      const name: string = identity?.metadata?.name?.trim() || 'Profile';
      return {
        value: didUri,
        label: `${name} (${truncateDid(didUri)})`,
      };
    }).filter((item) => item.value.length > 0 && item.value !== agentDidUri);
  }, [identities, identitiesReady, agentDidUri]);

  const identityOptions = useMemo(() => {
    if (!identitiesReady) return [];
    const items = [...profileOptions];
    if (agentDidUri) {
      items.push({
        value: agentDidUri,
        label: `Wallet sync identity (${truncateDid(agentDidUri)})`,
      });
    }
    return items;
  }, [profileOptions, identitiesReady, agentDidUri]);

  const [selectedDid, setSelectedDid] = useState('');
  useEffect(() => {
    // Wait until profile identities finish loading before binding `selectedDid`
    // so we never prematurely bind to `agentDid` while profiles are still loading.
    if (!identitiesReady || identityOptions.length === 0) return;
    if (!selectedDid || !identityOptions.some((opt) => opt.value === selectedDid)) {
      setSelectedDid(profileOptions[0]?.value ?? identityOptions[0]!.value);
    }
  }, [identitiesReady, identityOptions, profileOptions, selectedDid]);

  // Primary profile DID for automatic bundle application (`ownerDid`).
  // Never returns `agentDid` even while the user is inspecting sync identity leases.
  const primaryProfileDid = useMemo(() => {
    if (!identitiesReady) return '';
    if (selectedDid && profileOptions.some((opt) => opt.value === selectedDid)) {
      return selectedDid;
    }
    return profileOptions[0]?.value ?? '';
  }, [identitiesReady, selectedDid, profileOptions]);

  const { data: identityEndpoints, isLoading: endpointsLoading } = useDwnEndpoints(selectedDid);
  const { data: primaryProfileEndpoints } = useDwnEndpoints(primaryProfileDid);
  const { data: agentEndpointsData } = useDwnEndpoints(agentDidUri);
  const activeEndpoints = useMemo(() => {
    const list = identityEndpoints && identityEndpoints.length > 0
      ? identityEndpoints
      : DEFAULT_DWN_ENDPOINTS;
    return [...new Set(list.map(normalizeBaseUrl))];
  }, [identityEndpoints]);
  const ownerBundleEndpoints = useMemo(() => {
    if (!primaryProfileDid) return [];
    const list = primaryProfileEndpoints && primaryProfileEndpoints.length > 0
      ? primaryProfileEndpoints
      : DEFAULT_DWN_ENDPOINTS;
    return [...new Set(list.map(normalizeBaseUrl))];
  }, [primaryProfileDid, primaryProfileEndpoints]);
  const agentBundleEndpoints = useMemo(() => {
    if (!agentDidUri) return [];
    const list = agentEndpointsData && agentEndpointsData.length > 0
      ? agentEndpointsData
      : DEFAULT_DWN_ENDPOINTS;
    return [...new Set(list.map(normalizeBaseUrl))];
  }, [agentDidUri, agentEndpointsData]);
  const bundleEndpoints = useMemo(
    () => (ownerBundleEndpoints.length > 0 ? ownerBundleEndpoints : agentBundleEndpoints),
    [ownerBundleEndpoints, agentBundleEndpoints],
  );
  const activeEndpointsKey = activeEndpoints.join('|');

  const [endpointStates, setEndpointStates] = useState<Record<string, EndpointStorageStatus>>({});
  const [pendingRegEndpoints, setPendingRegEndpoints] = useState<Set<string>>(() => new Set());
  const [pendingOwnerEndpoints, setPendingOwnerEndpoints] = useState<Set<string>>(() => new Set());
  const [pendingAgentEndpoints, setPendingAgentEndpoints] = useState<Set<string>>(() => new Set());
  const [topUpEndpoint, setTopUpEndpoint] = useState<string | null>(null);
  const [resumingEndpoint, setResumingEndpoint] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const endpointGenRef = useRef(0);
  const prevDidRef = useRef(selectedDid);
  const handledHandoffTokensRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (
      urlHandoffToken
      && urlHandoffToken !== handoffToken
      && !handledHandoffTokensRef.current.has(urlHandoffToken)
    ) {
      setHandoffToken(urlHandoffToken);
    }
  }, [urlHandoffToken, handoffToken]);

  useEffect(() => {
    if (!handoffToken) {
      setRemoteHandoff(null);
      setHandoffUnavailable(false);
      setHandoffProbing(false);
      return;
    }
    const controller = new AbortController();
    setHandoffProbing(true);
    setHandoffUnavailable(false);
    setHandoffError(null);
    void probeRemoteStarterStorage(handoffToken, undefined, controller.signal)
      .then((found) => {
        if (controller.signal.aborted || !mountedRef.current) return;
        setRemoteHandoff(found);
        setHandoffUnavailable(!found);
      })
      .catch(() => {
        if (controller.signal.aborted || !mountedRef.current) return;
        setRemoteHandoff(null);
        setHandoffUnavailable(true);
      })
      .finally(() => {
        if (!controller.signal.aborted && mountedRef.current) {
          setHandoffProbing(false);
        }
      });
    return () => {
      controller.abort();
    };
  }, [handoffToken]);

  const clearHandoffQueryParam = useCallback(() => {
    if (!searchParams.has('st')) return;
    const next = new URLSearchParams(searchParams);
    next.delete('st');
    setSearchParams(next, { replace: true });
  }, [searchParams, setSearchParams]);

  const dismissHandoff = useCallback((tokenToDismiss: string | null) => {
    if (tokenToDismiss) {
      handledHandoffTokensRef.current.add(tokenToDismiss);
    }
    setHandoffToken(null);
    setRemoteHandoff(null);
    setHandoffUnavailable(false);
    setHandoffError(null);
    clearHandoffQueryParam();
  }, [clearHandoffQueryParam]);

  const loadVault = useCallback(async () => {
    setVaultLoading(true);
    setVaultError(null);
    try {
      const summary = await getVaultSummary(agent);
      if (!mountedRef.current) return;
      setVaultSummary(summary);
    } catch (err) {
      if (mountedRef.current) {
        setVaultError(err instanceof Error ? err.message : 'Failed to read storage token vault');
      }
    } finally {
      if (mountedRef.current) {
        setVaultLoading(false);
      }
    }
  }, [agent]);

  useEffect(() => {
    void loadVault();
  }, [loadVault]);

  const refreshEndpointStatus = useCallback(async (
    endpoint: string,
    didUri: string,
    forceInfoRefresh = false,
    generation = endpointGenRef.current,
  ) => {
    if (!mountedRef.current || generation !== endpointGenRef.current) return;
    setEndpointStates((prev) => ({
      ...prev,
      [endpoint]: {
        ...prev[endpoint],
        endpoint,
        loading: true,
        error: undefined,
      },
    }));

    try {
      const info = await fetchEndpointBlindTokenInfo(endpoint, { forceRefresh: forceInfoRefresh });
      if (!mountedRef.current || generation !== endpointGenRef.current) return;

      let validatedInfo = info;
      let quota: DwnQuotaResponse | undefined;
      if (info.blindToken) {
        const validated = validateBlindTokenDescriptor(info.blindToken, endpoint);
        if (!validated.ok) {
          setEndpointStates((prev) => ({
            ...prev,
            [endpoint]: {
              ...prev[endpoint],
              endpoint,
              loading: false,
              error: validated.reason,
            },
          }));
          return;
        }
        validatedInfo = { ...info, blindToken: validated.descriptor };
        quota = await fetchEndpointQuota({
          endpoint,
          didUri,
          quotaUrl: validated.descriptor.quotaUrl,
          agent,
        });
        if (!mountedRef.current || generation !== endpointGenRef.current) return;
      }

      setEndpointStates((prev) => ({
        ...prev,
        [endpoint]: {
          endpoint,
          loading: false,
          info: validatedInfo,
          quota,
        },
      }));
    } catch (err) {
      if (!mountedRef.current || generation !== endpointGenRef.current) return;
      setEndpointStates((prev) => ({
        ...prev,
        [endpoint]: {
          ...prev[endpoint],
          endpoint,
          loading: false,
          error: err instanceof Error ? err.message : 'Unable to reach endpoint',
        },
      }));
    }
  }, [agent]);

  const refreshAllEndpoints = useCallback((forceInfoRefresh = false) => {
    const gen = ++endpointGenRef.current;
    const didChanged = prevDidRef.current !== selectedDid;
    prevDidRef.current = selectedDid;
    if (didChanged) {
      setEndpointStates({});
      setPendingRegEndpoints(new Set());
    }

    const endpoints = activeEndpointsKey.split('|').filter(Boolean);
    if (!selectedDid || endpoints.length === 0) return;
    void getReusablePendingRegistrationEndpoints(agent, selectedDid).then((pending) => {
      if (mountedRef.current && gen === endpointGenRef.current) setPendingRegEndpoints(pending);
    });
    if (primaryProfileDid) {
      void getReusablePendingRegistrationEndpoints(agent, primaryProfileDid).then((pending) => {
        if (mountedRef.current && gen === endpointGenRef.current) setPendingOwnerEndpoints(pending);
      });
    } else {
      setPendingOwnerEndpoints(new Set());
    }
    if (agentDidUri) {
      void getReusablePendingRegistrationEndpoints(agent, agentDidUri).then((pending) => {
        if (mountedRef.current && gen === endpointGenRef.current) setPendingAgentEndpoints(pending);
      });
    } else {
      setPendingAgentEndpoints(new Set());
    }
    if (forceInfoRefresh) {
      clearEndpointBlindTokenCache();
    }
    for (const endpoint of endpoints) {
      void refreshEndpointStatus(endpoint, selectedDid, forceInfoRefresh, gen);
    }
  }, [agent, selectedDid, primaryProfileDid, agentDidUri, activeEndpointsKey, refreshEndpointStatus]);

  useEffect(() => {
    refreshAllEndpoints(false);
  }, [refreshAllEndpoints]);

  const descriptorsByEndpoint = useMemo(() => {
    const map: Record<string, ServerBlindTokenDescriptor> = {};
    for (const [ep, state] of Object.entries(endpointStates)) {
      if (state.info?.blindToken) {
        map[normalizeDwnEndpoint(ep)] = state.info.blindToken;
      }
    }
    return map;
  }, [endpointStates]);

  async function handleClaimHandoff() {
    const activeToken = handoffToken;
    if (!activeToken || !identitiesReady || (!primaryProfileDid && !agentDidUri)) return;
    setHandoffClaiming(true);
    setHandoffError(null);
    try {
      const result = await claimAndApplyStarterStorageForExistingWallet(agent, {
        handoffToken: activeToken,
        ownerDid: primaryProfileDid || undefined,
        dwnEndpoints: bundleEndpoints,
        ...(agentBundleEndpoints.length > 0 ? { agentDwnEndpoints: agentBundleEndpoints } : {}),
        descriptorsByEndpoint,
      });
      dismissHandoff(activeToken);
      await loadVault();
      refreshAllEndpoints(false);

      const appliedCount = result.applied.appliedOwner.length + result.applied.appliedAgent.length;
      const appliedNodeCount = new Set([
        ...result.applied.appliedOwner.map((e) => e.endpoint),
        ...result.applied.appliedAgent.map((e) => e.endpoint),
      ]).size;
      if (result.applied.errors.length > 0) {
        const msg = `Imported ${result.imported.addedCount} storage tokens, but some nodes could not be updated yet. Retry below.`;
        toast.error(msg);
      } else if (appliedCount > 0) {
        toast.success(`Claimed and applied cloud storage across ${appliedNodeCount} ${appliedNodeCount === 1 ? 'node' : 'nodes'}`);
      } else {
        toast.success(`Imported ${result.imported.addedCount} storage ${result.imported.addedCount === 1 ? 'token' : 'tokens'} into your wallet`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to claim incoming storage handoff';
      setHandoffError(msg);
      toast.error(msg);
    } finally {
      setHandoffClaiming(false);
    }
  }

  async function handleCleanExpiredTokens() {
    setCleaningExpired(true);
    setVaultError(null);
    try {
      const updated = await pruneExpiredServiceTokens(agent);
      setVaultSummary(updated);
      toast.success('Removed expired storage tokens');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to clean up expired tokens';
      setVaultError(msg);
      toast.error(msg);
    } finally {
      setCleaningExpired(false);
    }
  }

  async function handleApplyAllHeldTokens() {
    if (!identitiesReady || (!primaryProfileDid && !agentDidUri)) return;
    setApplyingAll(true);
    try {
      const result = await applyHeldStorageTokensToExistingWallet(agent, {
        ownerDid: primaryProfileDid || undefined,
        dwnEndpoints: bundleEndpoints,
        ...(agentBundleEndpoints.length > 0 ? { agentDwnEndpoints: agentBundleEndpoints } : {}),
        descriptorsByEndpoint,
      });
      await loadVault();
      refreshAllEndpoints(false);
      if (result.errors.length > 0) {
        toast.error(result.errors[0]!.message);
      } else if (result.appliedOwner.length > 0 || result.appliedAgent.length > 0) {
        const appliedNodeCount = new Set([
          ...result.appliedOwner.map((e) => e.endpoint),
          ...result.appliedAgent.map((e) => e.endpoint),
        ]).size;
        toast.success(`Applied storage leases across ${appliedNodeCount} ${appliedNodeCount === 1 ? 'node' : 'nodes'}`);
      } else {
        toast.info('No matching held storage tokens for these endpoints.');
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to apply held storage tokens';
      toast.error(msg);
    } finally {
      setApplyingAll(false);
    }
  }

  async function handlePreviewInvite() {
    const code = inviteCode.trim();
    if (!code) {
      setInviteError('Enter an invite code first.');
      return;
    }
    setInviteBusy('preview');
    setInviteError(null);
    setNonDwnNotice(null);
    try {
      const mintUrl = vaultSummary?.mintUrl || DEFAULT_MINT_URL;
      // Check for a matching saved prepared blind batch within Mint's 5-min
      // replay window before rejecting `valid: false` / `remainingUses: 0`.
      const pending = await getPendingInviteRedemption(agent, code, { mintUrl });
      if (pending) {
        const normalizedGrants = normalizeInviteGrants(pending.grants);
        const grants = normalizedGrants.length > 0
          ? normalizedGrants
          : grantsFromBlindTokens(pending.states.map((s) => ({ kid: s.kid })));
        const resumablePreview: InvitePreview = {
          valid: true,
          resumable: true,
          template: pending.template ?? null,
          ...(pending.label !== undefined ? { label: pending.label } : {}),
          grants,
          remainingUses: 0,
          expiresAt: null,
          checkedCode: code,
        };
        setInvitePreview(resumablePreview);
        if (findNonDwnAudiences(grants).length > 0) {
          setNonDwnNotice(NON_DWN_INVITE_MESSAGE);
        }
        return;
      }

      const preview = await previewInvite({
        mintUrl,
        inviteCode: code,
      });
      setInvitePreview(preview);
      if (preview.valid && preview.remainingUses > 0 && findNonDwnAudiences(preview.grants).length > 0) {
        setNonDwnNotice(NON_DWN_INVITE_MESSAGE);
      }
    } catch (err) {
      setInvitePreview(null);
      setInviteError(err instanceof Error ? err.message : 'Failed to check invite');
    } finally {
      setInviteBusy(null);
    }
  }

  async function handleClaimInvite(e: React.FormEvent) {
    e.preventDefault();
    const code = inviteCode.trim();
    if (!code) {
      setInviteError('Enter an invite code first.');
      return;
    }
    setInviteBusy('claim');
    setInviteError(null);
    setNonDwnNotice(null);
    try {
      const result = await claimAndStoreInvite(agent, {
        inviteCode: code,
        mintUrl: vaultSummary?.mintUrl || DEFAULT_MINT_URL,
      });
      setVaultSummary(result.summary);
      setInviteCode('');
      setInvitePreview(null);
      const summary = summarizeStorageGrants(result.grants);
      toast.success(`Redeemed ${summary.detailSummary} into your wallet`);
    } catch (err) {
      if (err instanceof NonDwnInviteError) {
        setNonDwnNotice(err.message);
        return;
      }
      const msg = err instanceof Error ? err.message : 'Failed to redeem storage invite';
      setInviteError(msg);
      toast.error(msg);
    } finally {
      setInviteBusy(null);
    }
  }

  async function handleResumeRegistration(endpoint: string, descriptor: ServerBlindTokenDescriptor) {
    const did = selectedDid;
    if (!did) return;
    setResumingEndpoint(endpoint);
    try {
      await ensureRegistrationForDids(agent, [endpoint], [did], {
        serverInfoByEndpoint: {
          [endpoint]: { registrationRequirements: ['blind-token-v1'], blindToken: descriptor } as never,
        },
        preferredStorageUnit: preferredStorageUnitForDid(did, agentDidUri),
        strictStorageUnit: true,
      });
      toast.success(`Resumed registration on ${formatEndpointLabel(endpoint)}`);
      await agent.sync?.refreshIdentityRouting?.(did).catch(() => undefined);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to resume registration';
      toast.error(msg);
    } finally {
      const gen = endpointGenRef.current;
      await Promise.all([
        loadVault(),
        getReusablePendingRegistrationEndpoints(agent, did).then((pending) => {
          if (mountedRef.current && gen === endpointGenRef.current && prevDidRef.current === did) {
            setPendingRegEndpoints(pending);
          }
        }),
        primaryProfileDid
          ? getReusablePendingRegistrationEndpoints(agent, primaryProfileDid).then((pending) => {
              if (mountedRef.current && gen === endpointGenRef.current) setPendingOwnerEndpoints(pending);
            })
          : Promise.resolve(),
        agentDidUri
          ? getReusablePendingRegistrationEndpoints(agent, agentDidUri).then((pending) => {
              if (mountedRef.current && gen === endpointGenRef.current) setPendingAgentEndpoints(pending);
            })
          : Promise.resolve(),
        refreshEndpointStatus(endpoint, did, false, gen),
      ]);
      setResumingEndpoint(null);
    }
  }

  async function handleAddStorage(endpoint: string, descriptor: ServerBlindTokenDescriptor) {
    if (!selectedDid) return;
    setTopUpEndpoint(endpoint);
    try {
      const res = await redeemStorageTokenForDid(agent, {
        did: selectedDid,
        endpoint,
        descriptor,
        preferredUnit: preferredStorageUnitForDid(selectedDid, agentDidUri),
        strictUnit: true,
      });
      toast.success(`Added ${formatStorageBytes(res.grantedBytes)} storage on ${formatEndpointLabel(endpoint)}`);
      await Promise.all([
        loadVault(),
        refreshEndpointStatus(endpoint, selectedDid, false),
      ]);
      await agent.sync?.refreshIdentityRouting?.(selectedDid).catch(() => undefined);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to add storage lease';
      if (err instanceof TokenAlreadySpentTopUpError || isTokenAlreadySpentError(err)) {
        toast.info(msg);
        await Promise.all([
          loadVault(),
          refreshEndpointStatus(endpoint, selectedDid, false),
        ]);
        await agent.sync?.refreshIdentityRouting?.(selectedDid).catch(() => undefined);
      } else {
        toast.error(msg);
        await loadVault();
      }
    } finally {
      setTopUpEndpoint(null);
    }
  }

  const totalTokenCount = vaultSummary?.totalServiceTokenCount ?? 0;
  const previewSummary = invitePreview ? summarizeStorageGrants(invitePreview.grants) : null;
  const previewHasNonDwn = Boolean(previewSummary?.hasNonDwnGrants);
  const canSubmitInvite =
    inviteBusy === null &&
    inviteCode.trim().length > 0 &&
    !previewHasNonDwn &&
    !nonDwnNotice;

  const hasApplicableTokens = useMemo(() => {
    if (!identitiesReady || (!primaryProfileDid && !agentDidUri)) return false;
    const hasPendingWork =
      (Boolean(primaryProfileDid) && pendingOwnerEndpoints.size > 0)
      || (Boolean(agentDidUri) && pendingAgentEndpoints.size > 0);
    if (hasPendingWork) return true;
    if (!vaultSummary) return false;

    const heldAudiences = new Set([
      ...Object.keys(vaultSummary.serviceTokensByUnit),
      ...Object.keys(vaultSummary.serviceTokensByAudience),
    ]);
    if (heldAudiences.size === 0) return false;

    const resolveCandidateAudiences = (endpoints: readonly string[]): Set<string> => {
      const allResolved = endpoints.length > 0 && endpoints.every((ep) => {
        const st = endpointStates[ep];
        return Boolean(st) && !st.loading && !st.error && Boolean(st.info);
      });
      if (!allResolved) return heldAudiences;
      return new Set(
        endpoints
          .map((ep) => endpointStates[ep]?.info?.blindToken?.audience)
          .filter((aud): aud is string => Boolean(aud)),
      );
    };

    if (primaryProfileDid) {
      for (const aud of resolveCandidateAudiences(ownerBundleEndpoints)) {
        if (getHeldTokenCountForDid(vaultSummary, aud, primaryProfileDid, agentDidUri) > 0) {
          return true;
        }
      }
    }
    if (agentDidUri) {
      for (const aud of resolveCandidateAudiences(agentBundleEndpoints)) {
        if (getHeldTokenCountForDid(vaultSummary, aud, agentDidUri, agentDidUri) > 0) {
          return true;
        }
      }
    }
    return false;
  }, [
    identitiesReady,
    vaultSummary,
    ownerBundleEndpoints,
    agentBundleEndpoints,
    endpointStates,
    primaryProfileDid,
    agentDidUri,
    pendingOwnerEndpoints,
    pendingAgentEndpoints,
  ]);

  return (
    <div className="mx-auto w-full max-w-2xl space-y-5">
      <PageHeader
        title="Storage"
        description="Redeem storage invites and manage cloud DWN storage leases."
        backTo="/settings"
        className="pb-2"
      />

      {/* Incoming ?st=<handoffId> handoff card */}
      {handoffToken && (
        <Card padding="lg" className="space-y-3 border-accent/30 bg-accent/[0.04]">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="flex items-start gap-3">
              <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-accent/15 text-accent ring-1 ring-inset ring-accent/20">
                <CheckCircle2 className="size-5" aria-hidden="true" />
              </span>
              <div>
                <h2 className="text-base font-semibold text-text-primary">Incoming cloud storage</h2>
                {handoffProbing ? (
                  <p className="mt-0.5 text-sm text-text-tertiary">Checking incoming storage handoff…</p>
                ) : remoteHandoff ? (
                  <>
                    <p className="mt-0.5 text-sm text-text-secondary">
                      {remoteHandoff.summary.detailSummary}
                    </p>
                    {remoteHandoff.expiresAt && (
                      <p className="mt-0.5 text-xs text-text-tertiary">
                        Expires {formatShortDate(remoteHandoff.expiresAt)}
                      </p>
                    )}
                  </>
                ) : handoffUnavailable ? (
                  <p className="mt-0.5 text-sm text-text-tertiary">
                    This storage handoff link has expired or was already claimed.
                  </p>
                ) : null}
              </div>
            </div>
            {remoteHandoff && (
              <Badge tone="success">{remoteHandoff.summary.shortBadge}</Badge>
            )}
          </div>

          {handoffError && <ErrorAlert message={handoffError} />}

          <div className="flex flex-wrap items-center gap-2">
            {remoteHandoff && (
              <Button
                variant="primary"
                size="sm"
                onClick={() => void handleClaimHandoff()}
                loading={handoffClaiming}
                disabled={!identitiesReady || (!primaryProfileDid && !agentDidUri) || handoffClaiming}
              >
                Claim &amp; apply storage
              </Button>
            )}
            <Button
              variant="ghost"
              size="sm"
              disabled={handoffClaiming}
              onClick={() => dismissHandoff(handoffToken)}
            >
              Dismiss
            </Button>
          </div>
        </Card>
      )}

      {/* Section 1: Storage Token Vault */}
      <Card padding="lg" className="space-y-4">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
          <div className="flex items-start gap-3.5">
            <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-accent/10 text-accent ring-1 ring-inset ring-accent/15">
              <KeyRound className="size-5" aria-hidden="true" />
            </span>
            <div>
              <h2 className="text-base font-semibold text-text-primary">Storage token vault</h2>
              <p className="mt-0.5 text-sm text-text-tertiary">
                Unlinkable blind DWN storage tokens stored encrypted in this wallet ({formatEndpointLabel(vaultSummary?.mintUrl || DEFAULT_MINT_URL)}).
              </p>
            </div>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {hasApplicableTokens && (
              <Button
                variant="primary"
                size="sm"
                onClick={() => void handleApplyAllHeldTokens()}
                loading={applyingAll}
                disabled={!identitiesReady || (!primaryProfileDid && !agentDidUri) || applyingAll || topUpEndpoint !== null}
              >
                Apply to all nodes
              </Button>
            )}
            {(vaultSummary?.expiredServiceTokenCount ?? 0) > 0 && (
              <Button
                variant="secondary"
                size="sm"
                onClick={() => void handleCleanExpiredTokens()}
                loading={cleaningExpired}
                disabled={vaultLoading || cleaningExpired}
              >
                Clean up expired
              </Button>
            )}
          </div>
        </div>

        {vaultError && <ErrorAlert message={vaultError} />}

        {vaultLoading && !vaultSummary ? (
          <Loader message="Reading encrypted vault..." className="min-h-24" />
        ) : (
          <div className="space-y-3 rounded-xl border border-border-subtle bg-surface-2 p-4">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <span className="text-lg font-semibold tracking-tight tabular-nums text-text-primary">
                {totalTokenCount === 0
                  ? 'No unapplied storage tokens'
                  : `${totalTokenCount} ready storage ${totalTokenCount === 1 ? 'token' : 'tokens'}`}
              </span>
              <Badge tone={totalTokenCount > 0 ? 'success' : 'neutral'}>
                {totalTokenCount > 0 ? 'Ready' : 'Empty'}
              </Badge>
            </div>

            {vaultSummary && totalTokenCount > 0 && (
              <div className="space-y-1.5" aria-label="Held DWN storage tokens">
                {Object.values(vaultSummary.serviceTokensByAudience).map((entry) => (
                  <div
                    key={entry.audience}
                    className="flex flex-wrap items-center justify-between gap-2 text-xs"
                  >
                    <Badge tone="info" variant="soft">
                      {entry.audience}
                    </Badge>
                    <span className="text-text-secondary">
                      {formatHeldUnits(entry.byUnit)}
                    </span>
                  </div>
                ))}
              </div>
            )}

            {vaultSummary && vaultSummary.expiredServiceTokenCount > 0 && (
              <p className="text-xs text-warning">
                {vaultSummary.expiredServiceTokenCount} expired storage {vaultSummary.expiredServiceTokenCount === 1 ? 'token' : 'tokens'} skipped. Use Clean up expired to remove them.
              </p>
            )}
          </div>
        )}
      </Card>

      {/* Section 2: Redeem Storage Invite */}
      <Card padding="lg" className="space-y-4">
        <div className="flex items-start gap-3.5">
          <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-accent/10 text-accent ring-1 ring-inset ring-accent/15">
            <Ticket className="size-5" aria-hidden="true" />
          </span>
          <div>
            <h2 className="text-base font-semibold text-text-primary">Redeem storage invite</h2>
            <p className="mt-0.5 text-sm text-text-tertiary">
              Redeem a DWN storage invite directly into blind storage tokens without revealing which identity will use them.
            </p>
            <p className="mt-1.5 text-xs leading-relaxed text-text-tertiary">
              {(() => {
                let isEnboxCloudMint = false;
                try {
                  const host = new URL(vaultSummary?.mintUrl || DEFAULT_MINT_URL).hostname.toLowerCase();
                  isEnboxCloudMint = host === 'mint.enbox.id' || host.endsWith('.mint.enbox.id');
                } catch {
                  isEnboxCloudMint = false;
                }
                return isEnboxCloudMint
                  ? 'Managed Enbox Cloud storage is invite-only during preview — an invite portal is coming soon.'
                  : 'Cloud storage for this mint requires an invite code from its operator.';
              })()}{' '}
              For free, no-invite development, use{' '}
              <a
                href="https://dev-wallet.enbox.id"
                target="_blank"
                rel="noopener noreferrer"
                className="font-medium text-accent underline underline-offset-2 hover:text-accent/80"
              >
                dev-wallet.enbox.id
              </a>{' '}
              or point your profile&apos;s DWN endpoints at your own DWN.
            </p>
          </div>
        </div>

        <form onSubmit={handleClaimInvite} className="space-y-3">
          <Input
            label="Invite code"
            placeholder="Paste storage invite code (e.g. ENBOX-...)"
            value={inviteCode}
            onChange={(e) => {
              setInviteCode(e.target.value);
              setInvitePreview(null);
              setInviteError(null);
              setNonDwnNotice(null);
            }}
            disabled={inviteBusy !== null}
            autoComplete="off"
          />

          {inviteError && <ErrorAlert message={inviteError} />}

          {nonDwnNotice && (
            <div
              role="status"
              className="rounded-xl border border-warning/30 bg-warning/[0.06] px-3.5 py-2.5 text-sm text-text-secondary"
            >
              {nonDwnNotice}
            </div>
          )}

          {invitePreview && !nonDwnNotice && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border-default bg-surface-2 px-3.5 py-2.5 text-sm">
              <div className="space-y-0.5">
                <p className="font-medium text-text-primary">
                  {invitePreview.valid && (invitePreview.remainingUses > 0 || invitePreview.resumable) && previewSummary
                    ? previewSummary.detailSummary
                    : 'Invite unavailable'}
                </p>
                <p className="text-xs text-text-tertiary">
                  {invitePreview.resumable
                    ? 'Previous interrupted redemption ready to resume.'
                    : `${invitePreview.remainingUses} remaining use${invitePreview.remainingUses === 1 ? '' : 's'}${invitePreview.expiresAt ? ` · Expires ${formatShortDate(invitePreview.expiresAt)}` : ''}`}
                </p>
              </div>
              <Badge
                tone={
                  invitePreview.resumable
                    ? 'warning'
                    : invitePreview.valid && invitePreview.remainingUses > 0
                      ? 'success'
                      : 'danger'
                }
              >
                {invitePreview.resumable
                  ? 'Resume ready'
                  : invitePreview.valid && invitePreview.remainingUses > 0
                    ? 'Valid'
                    : 'Exhausted'}
              </Badge>
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="secondary"
              onClick={() => void handlePreviewInvite()}
              loading={inviteBusy === 'preview'}
              disabled={inviteBusy !== null || inviteCode.trim().length === 0}
            >
              Check invite
            </Button>
            <Button
              type="submit"
              variant="primary"
              loading={inviteBusy === 'claim'}
              disabled={!canSubmitInvite}
            >
              {invitePreview?.resumable ? 'Resume redemption' : 'Redeem invite'}
            </Button>
          </div>
        </form>
      </Card>

      {/* Section 3: Cloud Storage Leases */}
      <Card padding="lg" className="space-y-4">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
          <div className="flex items-start gap-3.5">
            <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-accent/10 text-accent ring-1 ring-inset ring-accent/15">
              <HardDrive className="size-5" aria-hidden="true" />
            </span>
            <div>
              <h2 className="text-base font-semibold text-text-primary">Cloud storage leases</h2>
              <p className="mt-0.5 text-sm text-text-tertiary">
                Authenticated via DID-PoP. Redeeming another storage token stacks an additive lease on your DWN node.
              </p>
            </div>
          </div>

          <Button
            variant="ghost"
            size="sm"
            onClick={() => refreshAllEndpoints(true)}
            disabled={!selectedDid}
            className="shrink-0"
          >
            <RefreshCw className="size-3.5" aria-hidden="true" />
            Refresh status
          </Button>
        </div>

        {!identitiesReady ? (
          <Loader message="Loading profiles..." className="min-h-20" />
        ) : (
          <Select
            label="Profile"
            value={selectedDid}
            onChange={(e) => setSelectedDid(e.target.value)}
            options={identityOptions}
          />
        )}

        {endpointsLoading ? (
          <Loader message="Loading DWN endpoints..." className="min-h-20" />
        ) : (
          <div className="space-y-3">
            {activeEndpoints.map((endpoint) => {
              const state = endpointStates[endpoint];
              const hostLabel = formatEndpointLabel(endpoint);
              const descriptor = state?.info?.blindToken;
              const quota = state?.quota;

              const heldSummary = descriptor
                ? vaultSummary?.serviceTokensByAudience[descriptor.audience]
                : undefined;
              const requiredUnitForSelected = preferredStorageUnitForDid(selectedDid, agentDidUri);
              const heldForSelectedRole = descriptor
                ? getHeldTokenCountForDid(vaultSummary, descriptor.audience, selectedDid, agentDidUri)
                : 0;
              const hasPendingRegistration = pendingRegEndpoints.has(normalizeDwnEndpoint(endpoint));
              const canTopUp = Boolean(descriptor) && !hasPendingRegistration && heldForSelectedRole > 0;

              const limitBytes = quota?.storage.limitBytes ?? 0;
              const usedBytes = quota?.storage.usedBytes ?? 0;
              const pct = limitBytes > 0 ? Math.min(100, Math.round((usedBytes / limitBytes) * 100)) : 0;

              return (
                <div
                  key={endpoint}
                  className="space-y-3 rounded-xl border border-border-default bg-surface-2 p-4"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0">
                      <p className="truncate text-sm font-semibold text-text-primary">{hostLabel}</p>
                      <p className="truncate text-xs text-text-tertiary">{endpoint}</p>
                    </div>
                    {state?.loading ? (
                      <Badge tone="neutral">Checking</Badge>
                    ) : descriptor ? (
                      <Badge tone={quota?.suspended ? 'danger' : 'accent'}>
                        {quota?.suspended ? 'Suspended' : descriptor.audience}
                      </Badge>
                    ) : (
                      <Badge tone="neutral">Standard DWN</Badge>
                    )}
                  </div>

                  {state?.error && <ErrorAlert message={state.error} />}

                  {descriptor && quota && (
                    <div className="space-y-2.5">
                      {!quota.registered ? (
                        <p className="text-xs text-text-tertiary">
                          Not registered on this DWN yet. Add storage to initialize your tenant lease.
                        </p>
                      ) : limitBytes > 0 ? (
                        <div className="space-y-1.5">
                          <div className="flex items-center justify-between text-xs">
                            <span className="text-text-secondary">
                              {formatStorageBytes(usedBytes)} of {formatStorageBytes(limitBytes)} used
                            </span>
                            <span className="tabular-nums text-text-tertiary">
                              {pct}% · {quota.quotaEnforced ? 'Enforced' : 'Transition mode'}
                            </span>
                          </div>
                          <div
                            className="h-2 w-full overflow-hidden rounded-full bg-surface-3"
                            role="progressbar"
                            aria-label={`Storage usage for ${hostLabel}`}
                            aria-valuemin={0}
                            aria-valuemax={limitBytes}
                            aria-valuenow={usedBytes}
                          >
                            <div
                              className={pct >= 90 ? 'h-full bg-error transition-all' : 'h-full bg-accent transition-all'}
                              style={{ width: `${pct}%` }}
                            />
                          </div>
                        </div>
                      ) : (
                        <p className="text-xs text-text-tertiary">
                          Used {formatStorageBytes(usedBytes)} · {!quota.quotaEnforced ? 'Unmetered during open-auth transition' : '0 B lease capacity'}
                        </p>
                      )}

                      {quota.leases.length > 0 && (
                        <ul className="space-y-1.5 border-t border-border-subtle pt-2" aria-label={`Storage leases for ${hostLabel}`}>
                          {quota.leases.map((lease) => {
                            const active = isLeaseCurrentlyActive(lease);
                            return (
                              <li
                                key={lease.leaseId}
                                className="flex items-center justify-between gap-2 text-xs"
                              >
                                <span className="text-text-secondary">
                                  {formatStorageBytes(lease.bytes)} · expires {formatShortDate(lease.expiresAt)}
                                </span>
                                <Badge tone={active ? 'success' : 'neutral'} size="sm">
                                  {active ? 'Active' : 'Expired'}
                                </Badge>
                              </li>
                            );
                          })}
                        </ul>
                      )}
                    </div>
                  )}

                  {!state?.loading && !state?.error && state?.info && !descriptor && (
                    <p className="text-xs text-text-tertiary">
                      This endpoint does not advertise blind-token storage metering.
                    </p>
                  )}

                  {descriptor && (
                    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border-subtle pt-3">
                      <span className="text-xs text-text-tertiary">
                        {hasPendingRegistration
                          ? 'Initial registration is pending. Resume registration to reconcile your reserved token before adding another lease.'
                          : heldForSelectedRole > 0
                            ? `Ready: ${formatHeldUnits({ [requiredUnitForSelected]: heldForSelectedRole })}`
                            : heldSummary
                              ? (isPrimaryProfileDid(selectedDid, agentDidUri)
                                ? 'Only sync storage tokens are held for this node. Redeem a storage invite above to add profile capacity.'
                                : 'No sync storage tokens held for this node.')
                              : 'Redeem a storage invite above to add capacity.'}
                      </span>
                      <div className="flex flex-wrap items-center gap-2">
                        {hasPendingRegistration && (
                          <Button
                            size="sm"
                            variant="secondary"
                            onClick={() => void handleResumeRegistration(endpoint, descriptor)}
                            loading={resumingEndpoint === endpoint}
                            disabled={resumingEndpoint !== null || topUpEndpoint !== null}
                          >
                            Resume registration
                          </Button>
                        )}
                        <Button
                          size="sm"
                          onClick={() => void handleAddStorage(endpoint, descriptor)}
                          loading={topUpEndpoint === endpoint}
                          disabled={!canTopUp || topUpEndpoint !== null || resumingEndpoint !== null || applyingAll}
                        >
                          Add storage
                        </Button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </Card>
    </div>
  );
}
