import { useContext, useEffect, useMemo, useRef, useState } from 'react';
import { QueryClientContext } from '@tanstack/react-query';
import { Globe, Check, AlertCircle, Fingerprint } from 'lucide-react';
import { WalletPostMessageTransport } from '@enbox/browser';
import type { ConnectPermissionRequest, ConnectRequest } from '@enbox/connect';

import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { ErrorAlert } from '@/components/ui/ErrorAlert';
import { Loader } from '@/components/ui/Loader';
import { NetworkOptionsDisclosure } from '@/components/ui/DwnEndpointEditor';
import { TermsOfServiceBox } from '@/components/ui/TermsOfServiceBox';
import { getOnboardingDecisionHint } from '@/components/connect/onboarding-hint';
import { StarterStorageOnboardingSection } from '@/components/connect/StarterStorageInviteBox';
import {
  ConsentBrandBar,
  ConsentDecisionBar,
  ConsentNotice,
  ConsentOnboardingIntro,
  ConsentOutcome,
  ConsentPinSetup,
  ConsentProfilePicker,
  ConsentRequester,
} from '@/components/connect/ConsentLayout';
import {
  PermissionDisplay,
} from '@/components/connect/PermissionDisplay';
import { AuthenticationDisplay } from '@/components/connect/AuthenticationDisplay';
import { RenewSessionDisplay } from '@/components/connect/RenewSessionDisplay';
import { RefreshUnavailableDisplay } from '@/components/connect/RefreshUnavailableDisplay';
import { ModuleOverrideConfirmDialog } from '@/components/connect/ModuleOverrideConfirmDialog';
import { CrossDeviceSyncOptions } from '@/components/connect/CrossDeviceSyncOption';
import { useAuth } from '@/enbox/hooks/use-auth';
import { useAuthStore } from '@/stores/auth-store';
import { useBackupSeedStore } from '@/stores/backup-seed-store';
import { useIdentities } from '@/enbox/hooks/use-identities';
import { upsertIdentityInCache } from '@/enbox/hooks/use-identity-mutations';
import { PublishedIdentitySetupError } from '@/enbox/mutations/identity-mutations';
import { useAllPermissions } from '@/enbox/hooks/use-all-permissions';
import { truncateDid } from '@/lib/utils';
import {
  isDevWallet,
  normalizeDwnEndpoints,
} from '@/lib/dwn-endpoints';
import { autoCreateIdentity } from '@/lib/auto-identity';
import {
  createPasskeyVault,
  isPasskeyVaultUnsupportedError,
  markPinAuthMethod,
} from '@/lib/passkeys';
import { runEnboxPromise } from '@/enbox/effect/runtime';
import { publishWalletEvent } from '@/enbox/effect/wallet-events';
import { approvePopupConnectRequest, assertConnectAuthenticationOrigin, isTrustedDappOrigin } from './connect-kernel';
import { invalidateConnectApprovalQueries } from './cross-device-grants';
import { useCrossDeviceGrants } from './use-cross-device-grants';
import {
  isDidSupportedByRequest,
  preflightConnectRequest,
  validateConnectPermissionSemantics,
} from './connect-request-preflight';
import { findMatchingActiveConnectSessions, hasConnectedBefore } from './existing-connect-sessions';
import { sanitizeDisplayText } from '@/lib/display-text';
import {
  detectConnectRefresh,
  refreshAddsAccess,
  refreshRequestSummary,
  splitRefreshAccess,
} from './connect-refresh';
import {
  CONNECT_SESSION_APPROVAL_DEFAULT_TTL_SECONDS,
  resolveConnectSessionApprovalDurationSeconds,
} from './connect-session-duration';
import {
  getOverridableModules,
  moduleSetupAllowsApproval,
  useModuleSetupInspection,
} from './use-module-setup-statuses';
import { claimConnectDecision, requireConnectApprovalContext, resetConnectDecision } from './connect-decision';
import { getConnectErrorMessage } from './connect-error';
import {
  formatConnectApprovalPhase,
  POW_PROGRESS_DETAIL,
  SLOW_APPROVAL_HINT,
  useSlowOperationHint,
} from './connect-progress';
import {
  createRegistrationAbortError,
  isRegistrationCancelledError,
  POW_REGISTRATION_STATUS,
  throwIfRegistrationAborted,
} from '@/enbox/registration';
import type { InvitePreview } from '@/lib/blind-tokens';
import {
  applyHeldStorageTokensToExistingWallet,
  applyOnboardingStorageFunding,
  claimOpenerStarterStorage,
  confirmOpenerStarterStorage,
  formatIncompleteProfileSetupWarning,
  formatIncompleteStorageLeaseWarning,
  importStarterClaimToVault,
  isMatchingValidInvitePreview,
  probeOpenerStarterStorage,
  STARTER_STORAGE_VERIFICATION_UNAVAILABLE_NOTICE,
  validateStarterInviteCode,
  type OpenerStarterStorageAvailability,
} from './starter-storage-handoff';
import {
  getVaultSummary,
  isMintVerificationOrOutageError,
  type BlindTokenVaultSummary,
} from '@/enbox/blind-token-vault';
import { useDwnEndpointGates } from '@/hooks/use-dwn-endpoint-gates';
import { evaluateStorageTokenNeeds, hasEnboxCloudEndpoint } from '@/lib/dwn-gate';

type Phase = 'waiting' | 'request' | 'connecting' | 'done' | 'error' | 'not-popup';

const EMPTY_PERMISSION_REQUESTS: ConnectPermissionRequest[] = [];

/** Inline onboarding sub-state while there is no wallet yet. */
type OnboardStep = 'idle' | 'pin-create' | 'pin-confirm';

export default function DWebConnectPage() {
  // Nullable on purpose: this page renders before onboarding too.
  const agent = useAuthStore((s) => s.agent);
  const queryClient = useContext(QueryClientContext);
  const { firstTime, connect: connectVault, dwnEndpoints: defaultDwnEndpoints } = useAuth();
  const setBackupPhrase = useBackupSeedStore((s) => s.setPhrase);
  const {
    data: identities,
    isPending: identitiesPending,
    isError: identitiesError,
  } = useIdentities();

  const [phase, setPhase] = useState<Phase>('waiting');
  const transportRef = useRef<WalletPostMessageTransport>();
  const transportStartedRef = useRef(false);
  const decisionStartedRef = useRef(false);
  const approvalCompletedRef = useRef(false);
  const [connectRequest, setConnectRequest] = useState<ConnectRequest>();
  const [sessionDurationSeconds, setSessionDurationSeconds] = useState(
    CONNECT_SESSION_APPROVAL_DEFAULT_TTL_SECONDS,
  );
  const [origin, setOrigin] = useState('');
  const [selectedDid, setSelectedDid] = useState('');
  const [statusMessage, setStatusMessage] = useState('');
  const [connectionConfirmed, setConnectionConfirmed] = useState(false);
  const [errorMessage, setErrorMessage] = useState('');
  const [moduleSetupRetryKey, setModuleSetupRetryKey] = useState(0);
  // Owner opt-in to replace a custom module installed with a different
  // definition, plus the final confirmation gate before the reconfigure runs.
  const [overrideAcknowledged, setOverrideAcknowledged] = useState(false);
  const [showOverrideConfirm, setShowOverrideConfirm] = useState(false);

  // Inline onboarding state (no wallet yet)
  const [onboardStep, setOnboardStep] = useState<OnboardStep>('idle');
  const [onboardPin, setOnboardPin] = useState('');
  const [onboardPinError, setOnboardPinError] = useState<string | null>(null);
  const [onboardError, setOnboardError] = useState<string | null>(null);
  const [onboardBusy, setOnboardBusy] = useState(false);
  const onboardAbortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  const autoCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const openerStarterClaimedRef = useRef(false);
  const onboardingLeaseWarningRef = useRef<string | null>(null);
  const [openerStarter, setOpenerStarter] = useState<OpenerStarterStorageAvailability | null>(null);
  const [openerProbeCheckedKey, setOpenerProbeCheckedKey] = useState<string | null>(null);
  const [setupVaultSummary, setSetupVaultSummary] = useState<BlindTokenVaultSummary | null>(null);
  const [storageImportError, setStorageImportError] = useState<string | null>(null);
  const [storageLeaseWarning, setStorageLeaseWarning] = useState<string | null>(null);
  const [starterInviteCode, setStarterInviteCode] = useState('');
  const [starterInvitePreview, setStarterInvitePreview] = useState<InvitePreview | null>(null);
  const [onboardDwnEndpoints, setOnboardDwnEndpoints] = useState<string[]>(() => [...defaultDwnEndpoints]);

  const isPopup = useMemo(() => !!window.opener, []);
  const permissions = connectRequest?.permissionRequests ?? EMPTY_PERMISSION_REQUESTS;
  const appName = connectRequest?.appName;
  // What the app calls itself, made safe to display; the raw value is only
  // used to match earlier sessions.
  const displayAppName = sanitizeDisplayText(appName) || undefined;
  const isRefresh = connectRequest?.requestType === 'refresh';
  const authenticationOnly = connectRequest?.requestType === 'authenticate';
  const authentication = connectRequest?.authentication;
  const expectedAuthenticationDid = authentication !== undefined && !isRefresh
    ? connectRequest?.expectedProviderDid : undefined;

  const needsOnboarding = firstTime && !agent;

  // Build identity options, limited to DID methods the requester supports.
  const identityOptions = useMemo<Array<{ value: string; label: string }>>(() =>
    (identities ?? [])
      .filter((identity: any) => expectedAuthenticationDid === undefined
        || (identity.did.uri === expectedAuthenticationDid && identity.metadata?.connectedDid === undefined))
      .filter((id: any) =>
        connectRequest === undefined
        || isDidSupportedByRequest(id.did.uri, connectRequest.supportedDidMethods)
      )
      .map((id: any) => ({
        value: id.did.uri as string,
        label: id.metadata?.name ?? truncateDid(id.did.uri),
      })),
  [identities, expectedAuthenticationDid, connectRequest]);
  const ownerDids = useMemo<string[]>(() =>
    (identities ?? []).map((identity: any) => identity.did.uri as string),
  [identities]);
  // Refresh detection needs active + history grants for revocation diffing
  // (and stays enabled even without an agent so refreshes fail closed);
  // non-refresh requests only check whether this origin has connected before,
  // which needs grant history alone and avoids N+1 revocation RecordsRead calls.
  const shouldInspectAllPermissions = connectRequest !== undefined && (isRefresh || !needsOnboarding);
  const allPermissions = useAllPermissions(
    ownerDids,
    shouldInspectAllPermissions,
    { includeRevocations: isRefresh },
  );
  const refreshDetection = detectConnectRefresh(connectRequest, allPermissions.data);
  // A refresh is only a renewal for scopes this delegate actually held; the
  // request's own claim decides nothing about its contents.
  const refreshSplit = isRefresh && refreshDetection.matchState === 'matched'
    ? splitRefreshAccess(permissions, refreshDetection.matchedSession?.grants ?? [])
    : undefined;
  const refreshOwnerOption = identityOptions.find((option) =>
    option.value === refreshDetection.pinnedOwnerDid
  );
  const refreshLookupError = isRefresh && (identitiesError || allPermissions.isError);
  const refreshLookupPending = isRefresh
    && !refreshLookupError
    && (identitiesPending || allPermissions.isPending);
  const refreshReady = isRefresh
    && !refreshLookupPending
    && !refreshLookupError
    && refreshDetection.matchState === 'matched'
    && refreshOwnerOption !== undefined;
  // A refresh that cannot map to a renewable session in this wallet must not
  // present as an approval screen — it is an error with a close affordance.
  const refreshUnavailable = isRefresh
    && !refreshLookupPending
    && (refreshLookupError
      || refreshDetection.matchState !== 'matched'
      || refreshOwnerOption === undefined);
  const authenticationOwnerOption = agent !== null && !identitiesPending && !identitiesError
    ? identityOptions.find((option) => option.value === expectedAuthenticationDid) : undefined;
  const nonRefreshApprovalDid = expectedAuthenticationDid === undefined
    ? selectedDid : authenticationOwnerOption?.value ?? '';
  const approvalDid = isRefresh
    ? (refreshReady ? refreshDetection.pinnedOwnerDid ?? '' : '')
    : nonRefreshApprovalDid;
  const crossDevice = useCrossDeviceGrants({
    canVerifyOrigin        : true,
    candidateOrigin        : origin,
    fetchActivePermissions : true,
    isRefresh,
    refreshDetection,
    refreshSplit,
    allPermissionsData     : allPermissions.data,
    authenticationOnly,
    needsOnboarding,
    approvalDid,
    request                : connectRequest,
    requestedPermissions   : permissions,
  });

  // Auto-select first identity
  useEffect(() => {
    if (isRefresh || expectedAuthenticationDid !== undefined) return;
    if (identityOptions.length === 0) {
      if (selectedDid !== '') setSelectedDid('');
      return;
    }

    const selectedExists = identityOptions.some((option) => option.value === selectedDid);
    if (!selectedDid || !selectedExists) {
      setSelectedDid(identityOptions[0].value);
    }
  }, [expectedAuthenticationDid, identityOptions, isRefresh, selectedDid]);

  // A definition-override opt-in is profile-specific: clear it whenever the
  // approving profile changes so the choice is made against the profile whose
  // installed modules were actually checked.
  useEffect(() => {
    setOverrideAcknowledged(false);
    setShowOverrideConfirm(false);
  }, [approvalDid, connectRequest]);

  // Abort any in-flight onboarding registration and cancel pending auto-close if the popup unmounts.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      onboardAbortRef.current?.abort(createRegistrationAbortError());
      if (autoCloseTimerRef.current !== null) {
        clearTimeout(autoCloseTimerRef.current);
        autoCloseTimerRef.current = null;
      }
    };
  }, []);

  // Not opened as a popup
  useEffect(() => {
    if (!isPopup) { setPhase('not-popup'); }
  }, [isPopup]);

  // Create the wallet transport and await the sealed request. The transport
  // pins the dapp origin (from an option, `document.referrer`, or a verified
  // `enbox-connect-hello` handshake when `Referrer-Policy: no-referrer` strips
  // `document.referrer` — never `'*'`), emits the `loaded` beacon, and opens
  // the request via the kernel — ECDH-ES decryption against its ephemeral key,
  // `apv` origin binding value-checked against this wallet's origin, JWT
  // verification, and shape assertion.
  //
  // The ref guards against React strict mode's double-invoked effects: the
  // transport (and its beacon) is created once per popup lifetime, so the
  // dapp never sees two beacons and the request listener is never torn down
  // mid-handshake.
  useEffect(() => {
    if (!isPopup || transportStartedRef.current) { return; }
    transportStartedRef.current = true;

    (async () => {
      try {
        const transport = await WalletPostMessageTransport.create();
        transportRef.current = transport;

        // Wallet policy: only converse with HTTPS (or local development)
        // dapp origins. The transport pins the origin; the wallet decides
        // whether that origin is acceptable at all.
        if (!isTrustedDappOrigin(transport.dappOrigin)) {
          // Do not converse with the untrusted origin at all — close the
          // transport and drop it so the failure path below sends nothing.
          transport.close();
          transportRef.current = undefined;
          throw new Error('This connection request comes from an untrusted origin.');
        }

        const request = await transport.awaitRequest();
        assertConnectAuthenticationOrigin(request, transport.dappOrigin);
        // Full request preflight — the same wallet policy the relay path
        // applies: scope allow-list and dry-run validators, session TTL
        // bounds, delegate DID canonicality, and supported DID methods.
        await validateConnectPermissionSemantics(preflightConnectRequest(request));

        setConnectRequest(request);
        setSessionDurationSeconds(
          resolveConnectSessionApprovalDurationSeconds(request.requestedSessionTtlSeconds),
        );
        setOrigin(transport.dappOrigin);
        setPhase('request');
      } catch (error) {
        // Signal the dapp so it stops waiting, then surface the error.
        approvalCompletedRef.current = true;
        try {
          transportRef.current?.deny();
        } catch {
          // The transport may never have been created — nothing to signal.
        }
        setErrorMessage(getConnectErrorMessage(error, 'Failed to process connection request.'));
        setPhase('error');
      }
    })();
  }, [isPopup]);

  // ── Approve flow ──────────────────────────────────────────────

  async function handleApprove(overrideDid?: string) {
    // Read the agent from the store, not the render closure — the
    // create-wallet-and-connect path calls this right after onboarding,
    // before this component re-renders with the fresh agent.
    const candidateAgent = useAuthStore.getState().agent;
    const candidateDid = overrideDid ?? approvalDid;
    const transport = transportRef.current;
    if (approvalCompletedRef.current) { return; }
    if (!claimConnectDecision(decisionStartedRef)) { return; }

    setStorageImportError(null);
    let leaseWarning: string | null = onboardingLeaseWarningRef.current;
    setStorageLeaseWarning(leaseWarning);
    setPhase('connecting');

    try {
      const {
        agent: liveAgent,
        request: activeRequest,
        selectedDid: approveAsDid,
      } = requireConnectApprovalContext(candidateAgent, connectRequest, candidateDid);
      if (!transport) {
        throw new Error('The app connection closed before authorization could begin. Start again from the app.');
      }

      if (!isDidSupportedByRequest(approveAsDid, activeRequest.supportedDidMethods)) {
        throw new Error('This profile uses an ID type the app does not support.');
      }

      // Phase 1 (durable vault import + `enbox:starter-storage-confirmed`) and
      // Phase 2 (apply DWN leases) for opener starter storage on existing wallets.
      // Never mark claimed or continue connecting if Phase 1 fails.
      if (openerStarter && origin && !openerStarterClaimedRef.current && !isRefresh) {
        openerStarterClaimedRef.current = true;
        let claim: Awaited<ReturnType<typeof claimOpenerStarterStorage>>;
        try {
          setStatusMessage('Claiming cloud storage tokens...');
          claim = await claimOpenerStarterStorage(origin, openerStarter.summary.nodeCount || 2);
        } catch (claimErr) {
          openerStarterClaimedRef.current = false;
          resetConnectDecision(decisionStartedRef);
          // Opener cleared/claimed storage between probe and Approve: clear
          // cached availability so a subsequent Approve falls through cleanly.
          setOpenerStarter(null);
          setOpenerProbeCheckedKey(null);
          const detail = claimErr instanceof Error ? claimErr.message : 'opener handoff unavailable';
          setStorageImportError(
            `Could not claim your cloud storage tokens (${detail}). Try approving again to continue connecting.`,
          );
          setStatusMessage('');
          setPhase('request');
          return;
        }

        try {
          await importStarterClaimToVault(liveAgent, {
            claim,
            onStatus: setStatusMessage,
            onAfterDurableImport: () => {
              confirmOpenerStarterStorage(origin, claim.requestId);
            },
          });
        } catch (storageErr) {
          openerStarterClaimedRef.current = false;
          resetConnectDecision(decisionStartedRef);
          const isVerificationOrOutage = isMintVerificationOrOutageError(storageErr);
          const detail = storageErr instanceof Error ? storageErr.message : 'vault write failed';
          if (isVerificationOrOutage) {
            setOpenerStarter(null);
            setStorageImportError(STARTER_STORAGE_VERIFICATION_UNAVAILABLE_NOTICE);
          } else {
            setStorageImportError(
              `Could not save your cloud storage tokens into your wallet (${detail}). Your storage was not claimed — try approving again or close and reconnect.`,
            );
          }
          setStatusMessage('');
          setPhase('request');
          return;
        }

        setOpenerStarter(null);

        // Phase 2: apply held tokens to East & West. Partial node failures keep
        // remaining unspent tokens safely in Wallet's vault without rolling back
        // the already-confirmed import, and surface a clear warning to the user.
        try {
          const profileEndpoints = await liveAgent.identity
            .getDwnEndpoints({ didUri: approveAsDid })
            .catch(() => defaultDwnEndpoints);
          const applied = await applyHeldStorageTokensToExistingWallet(liveAgent, {
            ownerDid: approveAsDid,
            dwnEndpoints: profileEndpoints.length > 0 ? profileEndpoints : defaultDwnEndpoints,
            onStatus: setStatusMessage,
          });
          if (applied.errors.length > 0) {
            leaseWarning = formatIncompleteStorageLeaseWarning(applied.errors);
            setStorageLeaseWarning(leaseWarning);
          }
        } catch (leaseErr) {
          console.warn('Failed to apply saved opener storage leases during popup connect:', leaseErr);
          leaseWarning = formatIncompleteStorageLeaseWarning([
            {
              endpoint: 'your cloud storage nodes',
              did: approveAsDid,
              message: leaseErr instanceof Error ? leaseErr.message : 'Failed to apply storage lease',
            },
          ]);
          setStorageLeaseWarning(leaseWarning);
        }
      }

      // The agent ceremony owns module preparation end to end:
      // install, explicitly approved definition replacement, encryption
      // upgrades, and fail-closed remote verification across reachable owner
      // endpoints. It then creates and delivers the grants, grant keys, and
      // session revocation grants, and returns the sealed response for the
      // transport to post back.
      const overrides = overrideAcknowledged ? overridableModules : [];
      const afterPrimaryApproval = crossDevice.buildAfterPrimaryApproval({
        agent                     : liveAgent,
        ownerDid                  : approveAsDid,
        approvedSessionTtlSeconds : sessionDurationSeconds,
        primaryRequest            : activeRequest,
        approvedModuleOverrides   : overrides,
        onProgress                : (label) => setStatusMessage(label),
      });

      setStatusMessage(
        activeRequest.requestType === 'authenticate' ? 'Confirming sign-in...' : 'Authorizing...',
      );
      const idToken = await approvePopupConnectRequest(
        approveAsDid,
        activeRequest,
        transport.dappOrigin,
        sessionDurationSeconds,
        liveAgent,
        overrides,
        {
          onProgress: ({ phase: approvalPhase }) => {
            setStatusMessage(formatConnectApprovalPhase(approvalPhase));
          },
          ...(afterPrimaryApproval === undefined ? {} : { afterPrimaryApproval }),
        },
      );

      setStatusMessage(activeRequest.requestType === 'authenticate' ? 'Returning sign-in confirmation...' : 'Returning grants...');
      // Sending the approved response is the point of no return: an absent
      // acknowledgement is an unconfirmed delivery, never a denial. Keep the
      // channel open briefly so updated dapps can confirm they opened it.
      approvalCompletedRef.current = true;
      const acknowledgement = transport.sendResponseAwaitingAck(idToken);

      setStatusMessage('Waiting for the app to confirm...');
      const confirmed = await acknowledgement;
      setConnectionConfirmed(confirmed);
      setPhase('done');

      // Event publication is secondary to delivery and must never replace a
      // delivered success with an error screen.
      try {
        if (activeRequest.requestType !== 'authenticate') {
          invalidateConnectApprovalQueries(queryClient, approveAsDid);
          void runEnboxPromise(publishWalletEvent({
            _tag         : 'connect.approved',
            origin,
            connectedDid : approveAsDid,
          })).catch((err: unknown) => console.warn('DWeb connect approval event failed:', err));
        }
      } catch (err) {
        console.warn('DWeb connect approval event failed:', err);
      }

      // Only an acknowledged response without pending storage warnings is safe
      // to auto-close. Keep the popup open if a DWN lease needs attention.
      if (confirmed && !leaseWarning && mountedRef.current) {
        if (autoCloseTimerRef.current !== null) {
          clearTimeout(autoCloseTimerRef.current);
        }
        autoCloseTimerRef.current = setTimeout(() => {
          autoCloseTimerRef.current = null;
          if (typeof window !== 'undefined') {
            window.close();
          }
        }, 3000);
      }
    } catch (err) {
      console.error('DWeb connect error:', err);
      setErrorMessage(getConnectErrorMessage(err, 'Failed to authorize connection.'));
      const shouldDeny = !approvalCompletedRef.current;
      approvalCompletedRef.current = true;
      if (shouldDeny) {
        try {
          transport?.deny();
        } catch {
          // Best-effort — the dapp times out if the deny cannot be delivered.
        }
      }
      setPhase('error');
    }
  }

  // ── Inline onboarding: create wallet, identity, then connect ──
  //
  // NOTE: these handlers are deliberately NOT memoized — they must close
  // over the freshest request state, which arrives via the transport
  // after first render.

  type OnboardingFundingBase = {
    endpoints: string[];
    blindEndpoints: string[];
    registrationOptions?: { serverInfoByEndpoint?: Record<string, any>; acceptedTermsHashesByEndpoint?: Record<string, string> };
  };

  type OnboardingFunding = OnboardingFundingBase & (
    | { source: 'none'; blindEndpointsCount: 0 }
    | { source: 'opener'; blindEndpointsCount: number }
    | { source: 'manual'; inviteCode: string; blindEndpointsCount: number }
  );

  async function ensureOnboardingFundingReady(): Promise<OnboardingFunding> {
    normalizeDwnEndpoints(onboardDwnEndpoints);
    const verified = await onboardGates.verifyForSubmit();
    if (!verified.ok) throw new Error(verified.message);
    const { snapshot, registrationOptions } = verified;
    const base: OnboardingFundingBase = {
      endpoints: snapshot.confirmedEndpoints,
      blindEndpoints: snapshot.blindEndpoints,
      registrationOptions,
    };
    const resolvedBlindEndpoints = snapshot.blindEndpoints;
    if (resolvedBlindEndpoints.length === 0) return { ...base, source: 'none', blindEndpointsCount: 0 };

    const existingAgent = useAuthStore.getState().agent;
    if (existingAgent) {
      const existingSummary = await getVaultSummary(existingAgent).catch(() => setupVaultSummary);
      setSetupVaultSummary(existingSummary);
      const existingNeeds = evaluateStorageTokenNeeds(
        resolvedBlindEndpoints,
        snapshot.blindDescriptors,
        existingSummary,
      );
      if (existingNeeds.incompatibleMintMessage) throw new Error(existingNeeds.incompatibleMintMessage);
      if (!existingNeeds.needsInvite) return { ...base, source: 'none', blindEndpointsCount: 0 };
    }

    let resolvedOpenerStarter = openerStarter;
    const probeKey = `${origin}|${resolvedBlindEndpoints.length}`;
    if (!resolvedOpenerStarter && origin && openerProbeCheckedKey !== probeKey) {
      resolvedOpenerStarter = await probeOpenerStarterStorage(origin, resolvedBlindEndpoints.length);
      setOpenerStarter(resolvedOpenerStarter);
      setOpenerProbeCheckedKey(probeKey);
    }
    if (resolvedOpenerStarter && origin) return { ...base, source: 'opener', blindEndpointsCount: resolvedBlindEndpoints.length };
    if (snapshot.incompatibleMintMessage) throw new Error(snapshot.incompatibleMintMessage);
    try {
      const validated = await validateStarterInviteCode({
        inviteCode: starterInviteCode,
        blindDescriptors: snapshot.blindDescriptors,
        requiredEndpoints: snapshot.blindEndpoints,
        cachedPreview: starterInvitePreview,
        agent: existingAgent,
      });
      setStarterInvitePreview(validated.preview);
      return { ...base, source: 'manual', inviteCode: validated.inviteCode, blindEndpointsCount: resolvedBlindEndpoints.length };
    } catch (err) { setStarterInvitePreview(null); throw err; }
  }

  async function finishSetupWithAgent(
    liveAgent: NonNullable<typeof agent>,
    funding: OnboardingFunding,
    abortController: AbortController,
  ) {
    const targetEndpoints = normalizeDwnEndpoints(funding.endpoints);
    let storageFunding: Parameters<typeof applyOnboardingStorageFunding>[0]['funding'] = { source: 'none' };
    if (funding.source === 'opener') {
      setStatusMessage('Importing cloud storage tokens...');
      let claim: Awaited<ReturnType<typeof claimOpenerStarterStorage>>;
      try {
        claim = await claimOpenerStarterStorage(origin, funding.blindEndpointsCount);
      } catch (err) {
        setOpenerStarter(null);
        setOpenerProbeCheckedKey(null);
        throw err;
      }
      storageFunding = {
        source: 'tokens',
        claim,
        onAfterDurableImport: () => {
          openerStarterClaimedRef.current = true;
          setOpenerStarter(null);
          confirmOpenerStarterStorage(origin, claim.requestId);
        },
      };
    } else if (funding.source === 'manual') {
      storageFunding = { source: 'invite', inviteCode: funding.inviteCode };
    }
    // Do not abort between claimOpenerStarterStorage and applyOnboardingStorageFunding:
    // applyOnboardingStorageFunding persists any claimed tokens into the vault
    // first, then honors abortController.signal before tenant registration.

    const fundingResult = await applyOnboardingStorageFunding({
      agent: liveAgent, dwnEndpoints: targetEndpoints,
      blindEndpoints: funding.blindEndpoints,
      funding: storageFunding, ...funding.registrationOptions,
      signal: abortController.signal,
      onStatus: setStatusMessage,
    });
    if (fundingResult?.storageLeaseWarning) {
      onboardingLeaseWarningRef.current = fundingResult.storageLeaseWarning;
      setStorageLeaseWarning(fundingResult.storageLeaseWarning);
    }
    throwIfRegistrationAborted(abortController.signal);

    setStatusMessage('Setting up your profile...');
    const identityOpts = {
      ...funding.registrationOptions,
      signal: abortController.signal,
      onStatus: setStatusMessage,
    };
    const identity = await autoCreateIdentity(liveAgent, targetEndpoints, identityOpts);
    throwIfRegistrationAborted(abortController.signal);
    const createdDid = identity.did.uri;
    // Standalone/popup onboarding runs without <WalletBackgroundServices>, so
    // update the identities cache immediately to prevent a stale empty [] read.
    if (queryClient) upsertIdentityInCache(queryClient, identity);
    setSelectedDid(createdDid);
    return createdDid;
  }

  async function completeOnboardingAndConnect(
    vaultPassword: string,
    viaPasskey: boolean,
    funding: OnboardingFunding,
  ) {
    const targetEndpoints = normalizeDwnEndpoints(funding.endpoints);
    const abortController = new AbortController();
    onboardAbortRef.current = abortController;
    onboardingLeaseWarningRef.current = null;
    setStorageLeaseWarning(null);
    setPhase('connecting');
    setStatusMessage('Creating your wallet...');

    let createdDid: string;
    try {
      const recoveryPhrase = await connectVault(vaultPassword, targetEndpoints);
      if (!viaPasskey) {
        markPinAuthMethod();
      }
      if (recoveryPhrase) {
        setBackupPhrase(recoveryPhrase);
      }
      throwIfRegistrationAborted(abortController.signal);

      const liveAgent = useAuthStore.getState().agent;
      if (!liveAgent) {
        throw new Error('Wallet was created but could not be unlocked.');
      }

      createdDid = await finishSetupWithAgent(liveAgent, funding, abortController);
    } finally {
      if (onboardAbortRef.current === abortController) {
        onboardAbortRef.current = null;
      }
    }

    await handleApprove(createdDid);
  }

  function handleCancelOnboarding() {
    onboardAbortRef.current?.abort(createRegistrationAbortError());
  }

  function recordPublishedIdentityOnError(err: unknown): boolean {
    if (!(err instanceof PublishedIdentitySetupError) || !err.publishedIdentity) return false;
    if (queryClient) upsertIdentityInCache(queryClient, err.publishedIdentity);
    const publishedDid = (err.publishedIdentity as { did?: { uri?: string } }).did?.uri;
    if (publishedDid) setSelectedDid(publishedDid);
    return true;
  }

  function handleOnboardingSetupError(err: unknown, options?: { isPinFlow?: boolean; defaultMessage?: string }) {
    setPhase('request');
    setStatusMessage('');
    const savedLocally = recordPublishedIdentityOnError(err);
    if (isRegistrationCancelledError(err)) {
      setOnboardError(
        savedLocally
          ? 'Server verification cancelled. Your profile was saved locally — open Edit profile and click Finish registration before connecting.'
          : useAuthStore.getState().agent ? 'Server verification cancelled.' : null,
      );
      if (options?.isPinFlow) {
        setOnboardStep('idle');
        setOnboardPin('');
      }
      return;
    }
    if (savedLocally) {
      const warning = formatIncompleteProfileSetupWarning();
      onboardingLeaseWarningRef.current = warning;
      setStorageLeaseWarning(warning);
      setOnboardError(getConnectErrorMessage(err, 'Failed to finish profile setup'));
      if (options?.isPinFlow) {
        setOnboardStep('idle');
        setOnboardPin('');
      }
      return;
    }
    const message = getConnectErrorMessage(err, options?.defaultMessage ?? 'Failed to create wallet');
    setOnboardError(!options?.isPinFlow && /cancelled/i.test(message) ? null : message);
    if (options?.isPinFlow) {
      setOnboardStep(useAuthStore.getState().agent ? 'idle' : 'pin-create');
      setOnboardPin('');
    }
  }

  async function handleCompleteProfileSetupAndConnect() {
    if (onboardBusy) return;
    setOnboardError(null);
    setOnboardBusy(true);
    const abortController = new AbortController();
    onboardAbortRef.current = abortController;
    onboardingLeaseWarningRef.current = null;
    setStorageLeaseWarning(null);
    let createdDid: string;
    try {
      const liveAgent = useAuthStore.getState().agent;
      if (!liveAgent) {
        throw new Error('Unlock your wallet before setting up a profile.');
      }
      const funding = await ensureOnboardingFundingReady();
      setPhase('connecting');
      setStatusMessage('Setting up your profile...');
      createdDid = await finishSetupWithAgent(liveAgent, funding, abortController);
    } catch (err) {
      handleOnboardingSetupError(err, { defaultMessage: 'Failed to finish profile setup' });
      return;
    } finally {
      if (onboardAbortRef.current === abortController) {
        onboardAbortRef.current = null;
      }
      setOnboardBusy(false);
    }

    await handleApprove(createdDid);
  }

  async function handleCreateWalletAndConnect() {
    if (onboardBusy) return;
    setOnboardError(null);
    setOnboardBusy(true);
    try {
      const funding = await ensureOnboardingFundingReady();
      await createPasskeyVault(
        (password) => completeOnboardingAndConnect(password, true, funding),
      );
    } catch (err) {
      if (isPasskeyVaultUnsupportedError(err)) {
        setPhase('request');
        setStatusMessage('');
        setOnboardStep('pin-create');
        return;
      }
      handleOnboardingSetupError(err);
    } finally {
      setOnboardBusy(false);
    }
  }

  function handleOnboardPinCreated(value: string) {
    setOnboardPin(value);
    setOnboardPinError(null);
    setOnboardStep('pin-confirm');
  }

  async function handleOnboardPinConfirmed(value: string) {
    if (value !== onboardPin) {
      setOnboardPinError('PINs do not match. Try again.');
      return;
    }
    setOnboardPinError(null);
    setOnboardBusy(true);
    try {
      const funding = await ensureOnboardingFundingReady();
      await completeOnboardingAndConnect(onboardPin, false, funding);
    } catch (err) {
      handleOnboardingSetupError(err, { isPinFlow: true });
    } finally {
      setOnboardBusy(false);
    }
  }

  function handleDeny() {
    if (!claimConnectDecision(decisionStartedRef)) return;

    if (approvalCompletedRef.current) {
      window.close();
      return;
    }
    approvalCompletedRef.current = true;
    try {
      transportRef.current?.deny();
      runEnboxPromise(publishWalletEvent({
        _tag: 'connect.denied',
        origin,
      })).catch((err: unknown) => {
        console.warn('DWeb connect deny event failed:', err);
      });
    } catch {
      // Best-effort — close regardless.
    }
    window.close();
  }

  function handleErrorAction() {
    // The transport and the relay request pointer are single-use: once the
    // handshake has failed there is nothing to retry inside this popup.
    window.close();
  }

  // ── Derived display values ────────────────────────────────────

  const existingSessions = useMemo(() =>
    findMatchingActiveConnectSessions(crossDevice.activePermissions, { origin, appName }),
  [crossDevice.activePermissions, origin, appName]);
  const slowConnectHint = useSlowOperationHint(phase === 'connecting');
  // Auto-created identities are did:dht — only offer inline onboarding or
  // 0-profile setup recovery when the requester accepts that method.
  const canCreateInitialProfile = !isRefresh
    && expectedAuthenticationDid === undefined
    && (connectRequest === undefined
      || connectRequest.supportedDidMethods.includes('did:dht'));
  const onboardingSupported = canCreateInitialProfile && needsOnboarding;
  const needsProfileSetup = canCreateInitialProfile
    && !needsOnboarding
    && Boolean(agent)
    && !identitiesPending
    && !identitiesError
    && (identities?.length ?? 0) === 0;
  const showSetupFlow = onboardingSupported || needsProfileSetup;

  const onboardGates = useDwnEndpointGates(onboardDwnEndpoints, { enabled: showSetupFlow });
  const blindEndpoints = onboardGates.blindEndpoints;
  useEffect(() => {
    if (!needsProfileSetup || !agent || blindEndpoints.length === 0) {
      setSetupVaultSummary(null);
      return;
    }
    let cancelled = false;
    void getVaultSummary(agent)
      .then((summary) => { if (!cancelled) setSetupVaultSummary(summary); })
      .catch(() => { if (!cancelled) setSetupVaultSummary(null); });
    return () => { cancelled = true; };
  }, [needsProfileSetup, agent, blindEndpoints.length]);

  const setupStorageNeeds = useMemo(
    () => needsProfileSetup
      ? evaluateStorageTokenNeeds(blindEndpoints, onboardGates.blindDescriptors, setupVaultSummary)
      : null,
    [needsProfileSetup, blindEndpoints, onboardGates.blindDescriptors, setupVaultSummary],
  );
  const setupNeedsExternalFunding = !needsProfileSetup
    || (setupStorageNeeds?.needsInvite ?? blindEndpoints.length > 0);
  const manualIncompatibleMint = !openerStarter && setupNeedsExternalFunding
    ? onboardGates.incompatibleMintMessage
    : null;
  const storageBlock = manualIncompatibleMint;
  const onboardGateAlert = onboardGates.blockingMessage ?? storageBlock;
  const onboardSubmitDisabled =
    onboardGates.hasBlockingIssues || Boolean(storageBlock) || onboardGates.unacceptedTerms;
  const hasExistingUnlockedWallet = !needsOnboarding && Boolean(agent);
  const openerProbeEndpointCount = showSetupFlow
    ? blindEndpoints.length
    : (hasExistingUnlockedWallet && !isRefresh ? Math.max(1, defaultDwnEndpoints.length) : 0);

  useEffect(() => {
    if (!origin || openerProbeEndpointCount <= 0) {
      setOpenerStarter((prev) => (prev === null ? prev : null));
      setOpenerProbeCheckedKey(null);
      return;
    }
    let cancelled = false;
    const controller = new AbortController();
    const probeKey = `${origin}|${openerProbeEndpointCount}`;
    setOpenerStarter(null);
    void probeOpenerStarterStorage(origin, openerProbeEndpointCount, undefined, controller.signal).then((avail) => {
      if (!cancelled) {
        setOpenerStarter(avail);
        setOpenerProbeCheckedKey(probeKey);
      }
    });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [origin, openerProbeEndpointCount]);
  const checkedModuleSetup = useModuleSetupInspection(
    approvalDid,
    agent as NonNullable<typeof agent>,
    agent ? permissions : EMPTY_PERMISSION_REQUESTS,
    moduleSetupRetryKey,
  );
  // Before a profile exists nothing is installed locally, so every
  // requested module will be added during approval.
  const noProfileYet = needsOnboarding || needsProfileSetup;
  const moduleSetupStatuses = useMemo(() =>
    noProfileYet
      ? Object.fromEntries(permissions.map((permission) => [
        permission.moduleDefinition.module,
        'install' as const,
      ]))
      : checkedModuleSetup.statuses,
  [checkedModuleSetup.statuses, noProfileYet, permissions]);
  const installedModuleDefinitions = useMemo(
    () => (noProfileYet ? {} : checkedModuleSetup.installedDefinitions),
    [checkedModuleSetup.installedDefinitions, noProfileYet],
  );
  const overridableModules = getOverridableModules(moduleSetupStatuses);
  const moduleSetupReady = moduleSetupAllowsApproval(
    permissions,
    moduleSetupStatuses,
    overrideAcknowledged ? new Set(overridableModules) : new Set(),
  );
  const requesterLabel = origin || 'Unknown origin';
  const hasDataAccess = permissions.some((permission) => permission.permissionScopes.length > 0);
  const requestSummary = authenticationOnly
    ? 'is asking you to sign in with your profile'
    : isRefresh
      ? refreshRequestSummary(refreshSplit, { moduleSetupStatuses, installedModuleDefinitions })
      : hasDataAccess ? 'wants to connect to your profile' : 'wants to connect';
  // The verified address as people read it in a browser bar: no "https://".
  const originDisplay = origin ? origin.replace(/^https:\/\//i, '') : 'Unknown website';
  // Said only once the history has loaded, and never for a refresh. If the
  // lookup is wrong it errs towards "first time", which only adds caution.
  const firstConnection = !isRefresh
    && origin !== ''
    && (needsOnboarding || (!identitiesPending && !identitiesError))
    && !allPermissions.isPending
    && !allPermissions.isError
    && !hasConnectedBefore(allPermissions.data, origin);
  const showRequest = phase === 'request' && !refreshUnavailable && !(isRefresh && refreshLookupPending);

  // ── Render ────────────────────────────────────────────────────

  return (
    <div
      className="mx-auto flex min-h-dvh w-full max-w-md flex-col px-5 sm:px-6"
      data-testid="dweb-connect-page"
    >
      <header className="pt-[max(1rem,env(safe-area-inset-top))] pb-3">
        <ConsentBrandBar />
      </header>

      {/* Not a popup */}
      {phase === 'not-popup' && (
        <ConsentOutcome
          icon={<Globe />}
          title="Nothing to approve here"
          message={(
            <>
              <p>This page handles connection requests from apps.</p>
              <p className="mt-1 text-xs text-text-tertiary">
                It should be opened automatically when an app requests access. If your browser
                opened this tab without keeping a link to the app, return to the app tab and try again.
              </p>
            </>
          )}
        />
      )}

      {/* Waiting */}
      {phase === 'waiting' && <Loader message="Waiting for connection request..." className="flex-1" />}

      {/* Connecting */}
      {phase === 'connecting' && (
        <Loader
          message={statusMessage}
          detail={statusMessage === POW_REGISTRATION_STATUS
            ? POW_PROGRESS_DETAIL
            : slowConnectHint ? SLOW_APPROVAL_HINT : undefined}
          action={statusMessage === POW_REGISTRATION_STATUS ? (
            <Button variant="secondary" size="sm" onClick={handleCancelOnboarding}>
              Cancel
            </Button>
          ) : undefined}
          className="flex-1"
        />
      )}

      {/* Done */}
      {phase === 'done' && (
        <div className="flex flex-1 flex-col gap-4">
          {storageLeaseWarning && (
            <ConsentNotice tone="warning" role="status">
              {storageLeaseWarning}
            </ConsentNotice>
          )}
          <ConsentOutcome
            tone="success"
            icon={<Check />}
            title={connectionConfirmed ? (authenticationOnly ? 'Signed in!' : 'Connected!') : 'Connection response sent'}
            message={storageLeaseWarning
              ? 'Your connection succeeded, but cloud storage setup needs attention in Settings → Storage before closing.'
              : connectionConfirmed
                ? 'This window will close automatically.'
                : 'Return to the app to finish, then close this window.'}
            action={(!connectionConfirmed || Boolean(storageLeaseWarning)) && (
              <Button variant="secondary" className="w-full" onClick={() => window.close()}>
                Close
              </Button>
            )}
          />
        </div>
      )}

      {/* Error */}
      {phase === 'error' && (
        <div className="flex flex-1 flex-col gap-4">
          {storageLeaseWarning && (
            <ConsentNotice tone="warning" role="status">
              {storageLeaseWarning}
            </ConsentNotice>
          )}
          <ConsentOutcome
            tone="error"
            icon={<AlertCircle />}
            title="Couldn't complete the request"
            message={<p className="text-error">{errorMessage}</p>}
            action={(
              <Button variant="secondary" className="w-full" onClick={handleErrorAction}>
                Close
              </Button>
            )}
          />
        </div>
      )}

      {/* Connect request UI */}
      {phase === 'request' && isRefresh && refreshLookupPending && (
        <Loader message="Checking the previous connection..." className="flex-1" />
      )}

      {phase === 'request' && refreshUnavailable && (
        <div className="flex flex-1 flex-col gap-6 pb-[calc(1.5rem+env(safe-area-inset-bottom,0px))]">
          <RefreshUnavailableDisplay
            appName={displayAppName ?? origin ?? 'This app'}
            detection={refreshDetection}
            lookupError={refreshLookupError}
            ownerSupported={refreshOwnerOption !== undefined}
          />
          <Button variant="secondary" onClick={handleDeny}>
            Close
          </Button>
        </div>
      )}

      {showRequest && (
        <div className="flex flex-1 flex-col animate-[fadeIn_0.3s_ease-out]">
          <div className="flex-1 space-y-6 pt-2 pb-6">
            <ConsentRequester
              title={displayAppName ?? originDisplay}
              titleHint={displayAppName ? `${displayAppName} (name provided by the app)` : origin}
              identifier={originDisplay}
              iconOrigin={origin || undefined}
              seed={origin || requesterLabel}
              // "Verified" only for HTTPS. The transport also accepts
              // http://localhost for development, which isn't a checked site.
              trust={origin.startsWith('https://') ? 'verified-origin' : 'local-origin'}
              trustLabel={origin.startsWith('https://') ? 'Verified' : 'Local development'}
              summary={requestSummary}
              footnote={firstConnection && <p>This site hasn&apos;t connected to your wallet before.</p>}
            />

            {authentication && (
              <AuthenticationDisplay
                audience={authentication.audience}
                authenticationOnly={authenticationOnly}
              />
            )}

            {isRefresh ? (
              <RenewSessionDisplay
                appName={displayAppName ?? 'this app'}
                permissions={permissions}
                detection={refreshDetection}
                lookupPending={refreshLookupPending}
                lookupError={refreshLookupError}
                ownerLabel={refreshOwnerOption?.label}
                ownerSupported={refreshOwnerOption !== undefined}
                moduleSetupStatuses={moduleSetupStatuses}
                installedModuleDefinitions={installedModuleDefinitions}
                requesterLabel={requesterLabel}
                sessionDurationSeconds={sessionDurationSeconds}
                requestedSessionTtlSeconds={connectRequest?.requestedSessionTtlSeconds}
                onSessionDurationSecondsChange={setSessionDurationSeconds}
                onRetryModuleSetup={() => setModuleSetupRetryKey((key) => key + 1)}
                split={refreshSplit}
              />
            ) : (
              <>
                {/* Identity section */}
                {expectedAuthenticationDid !== undefined && authenticationOwnerOption === undefined ? (
                  <ConsentNotice tone="warning" role="status">
                    {identitiesPending && !needsOnboarding
                      ? 'Checking for the profile required by this sign-in…'
                      : 'This sign-in requires an existing profile. Restore the wallet that owns it, or open the correct wallet, then try again.'}
                  </ConsentNotice>
                ) : showSetupFlow ? (
                  <div className="space-y-3">
                    {onboardingSupported ? (
                      <ConsentOnboardingIntro>
                        We&apos;ll set up your Enbox wallet and a fresh profile on this device,
                        then connect it to {displayAppName ?? requesterLabel}. You can customise
                        your profile any time.
                      </ConsentOnboardingIntro>
                    ) : (
                      <ConsentNotice tone="warning">
                        No profiles here yet. Finish setting up your profile below to connect to {displayAppName ?? requesterLabel}.
                      </ConsentNotice>
                    )}
                    {isDevWallet() && (
                      <ConsentNotice tone="warning" role="status">
                        Development wallet: data stored on the free dev DWN is ephemeral and may be wiped.
                      </ConsentNotice>
                    )}
                    {onboardGateAlert && (
                      <p className="text-sm text-error" role="alert">
                        {onboardGateAlert}
                      </p>
                    )}
                    <TermsOfServiceBox
                      termsEndpoints={onboardGates.termsEndpoints}
                      acceptedHashes={onboardGates.acceptedTerms}
                      disabled={onboardBusy}
                      onToggle={(ep, hash, acc) => { setOnboardError(null); onboardGates.toggleTerms(ep, hash, acc); }}
                    />
                    {!storageBlock && setupNeedsExternalFunding && (
                      <StarterStorageOnboardingSection
                        blindEndpointCount={blindEndpoints.length}
                        blindEndpoints={blindEndpoints}
                        blindDescriptors={onboardGates.blindDescriptors}
                        inConnectFlow
                        starterStorageSummary={openerStarter?.summary}
                        appLabel={displayAppName ?? requesterLabel}
                        inviteCode={starterInviteCode}
                        onInviteCodeChange={(code) => {
                          setStarterInviteCode(code);
                          setOnboardError(null);
                        }}
                        preview={starterInvitePreview}
                        onPreviewChange={setStarterInvitePreview}
                      />
                    )}
                    <NetworkOptionsDisclosure
                      endpoints={onboardDwnEndpoints}
                      gateEntries={onboardGates.entries}
                      onRetryEndpoint={onboardGates.retryEndpoint}
                      disabled={onboardBusy}
                      onChange={(next) => { setOnboardDwnEndpoints(next); setOnboardError(null); }}
                    />
                  </div>
                ) : identityOptions.length > 0 ? (
                  <div className="space-y-3">
                    <ConsentProfilePicker
                      id="dweb-connect-identity"
                      heading={authenticationOnly ? 'Sign in as' : 'Approve as'}
                      options={identityOptions}
                      value={nonRefreshApprovalDid}
                      disabled={expectedAuthenticationDid !== undefined}
                      onChange={setSelectedDid}
                    />
                    {hasExistingUnlockedWallet && openerStarter && (
                      <div className="rounded-2xl border border-border-default bg-surface-1 p-3.5 text-left">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-semibold text-text-primary">
                            Cloud storage ready to add
                          </span>
                          <Badge tone="success" icon={<Check />}>
                            {openerStarter.summary.shortBadge}
                          </Badge>
                        </div>
                        <p className="mt-1 text-xs leading-relaxed text-text-tertiary">
                          {openerStarter.summary.detailSummary} — will be imported and applied when you approve.
                        </p>
                      </div>
                    )}
                  </div>
                ) : (
                  <ConsentNotice tone="warning">
                    No profiles here yet. Close this window, create a profile first, then try again.
                  </ConsentNotice>
                )}

                {!authenticationOnly && (
                  <PermissionDisplay
                    permissions={permissions}
                    moduleSetupStatuses={moduleSetupStatuses}
                    installedModuleDefinitions={installedModuleDefinitions}
                    existingSessionCount={existingSessions.length}
                    requesterLabel={requesterLabel}
                    sessionDurationSeconds={sessionDurationSeconds}
                    requestedSessionTtlSeconds={connectRequest?.requestedSessionTtlSeconds}
                    onSessionDurationSecondsChange={setSessionDurationSeconds}
                    onRetryModuleSetup={() => setModuleSetupRetryKey((key) => key + 1)}
                    overrideAcknowledged={overrideAcknowledged}
                    onOverrideAcknowledgedChange={setOverrideAcknowledged}
                  />
                )}

                <ModuleOverrideConfirmDialog
                  open={showOverrideConfirm}
                  modules={overridableModules}
                  installedModuleDefinitions={installedModuleDefinitions}
                  onConfirm={() => {
                    setShowOverrideConfirm(false);
                    void handleApprove();
                  }}
                  onCancel={() => setShowOverrideConfirm(false)}
                />
              </>
            )}

            <CrossDeviceSyncOptions {...crossDevice.optionsProps} />

            {storageLeaseWarning && (
              <ConsentNotice tone="warning" role="status">
                {storageLeaseWarning}
              </ConsentNotice>
            )}

            {storageImportError && <ErrorAlert message={storageImportError} />}

            {onboardError && (
              <p className="text-center text-sm text-error" role="alert">
                {onboardError}
              </p>
            )}
          </div>

          {/* Actions */}
          {onboardingSupported && onboardStep !== 'idle' ? (
            <div className="pb-[calc(1.5rem+env(safe-area-inset-bottom,0px))]">
              <ConsentPinSetup
                step={onboardStep}
                error={onboardPinError}
                busy={onboardBusy}
                onComplete={onboardStep === 'pin-create' ? handleOnboardPinCreated : handleOnboardPinConfirmed}
                onBack={() => {
                  setOnboardPin('');
                  setOnboardPinError(null);
                  setOnboardStep(onboardStep === 'pin-confirm' ? 'pin-create' : 'idle');
                }}
              />
            </div>
          ) : (
            <ConsentDecisionBar
              onDeny={handleDeny}
              denyDisabled={onboardBusy}
              primary={onboardingSupported ? (
                <Button
                  className="min-w-0 flex-[2]"
                  onClick={handleCreateWalletAndConnect}
                  loading={onboardBusy}
                  disabled={onboardSubmitDisabled}
                >
                  <Fingerprint className="size-4" />
                  Create wallet & connect
                </Button>
              ) : needsProfileSetup ? (
                <Button
                  className="min-w-0 flex-[2]"
                  onClick={() => void handleCompleteProfileSetupAndConnect()}
                  loading={onboardBusy}
                  disabled={onboardSubmitDisabled}
                >
                  <Check className="size-4" />
                  Create profile &amp; connect
                </Button>
              ) : (
                <Button
                  className="min-w-0 flex-[2]"
                  onClick={() =>
                    overridableModules.length > 0 && !isRefresh
                      ? setShowOverrideConfirm(true)
                      : handleApprove()
                  }
                  disabled={!approvalDid || !moduleSetupReady || crossDevice.checkPending || (isRefresh && !refreshReady)}
                >
                  <Check className="size-4" />
                  {isRefresh
                    ? refreshAddsAccess(refreshSplit) ? 'Allow access' : 'Renew access'
                    : authenticationOnly ? 'Sign in' : 'Approve'}
                </Button>
              )}
              hint={showSetupFlow && (() => {
                const manualInviteRequired = blindEndpoints.length > 0 && setupNeedsExternalFunding && !openerStarter;
                const hasValidatedInvite = manualInviteRequired
                  && isMatchingValidInvitePreview(
                    starterInvitePreview,
                    starterInviteCode,
                    {
                      blindDescriptors: onboardGates.blindDescriptors,
                      requiredEndpoints: blindEndpoints,
                    },
                  );
                return getOnboardingDecisionHint({
                  intro: onboardingSupported
                    ? `New to Enbox? This sets up a wallet and profile on this device, then connects it to ${displayAppName ?? requesterLabel}.`
                    : `Finish setting up a profile on this device, then connect it to ${displayAppName ?? requesterLabel}.`,
                  needsInvite: manualInviteRequired && !hasValidatedInvite,
                  hasValidatedInvite,
                  needsTerms: onboardGates.unacceptedTerms,
                  hasAcceptedTerms: onboardGates.termsEndpoints.length > 0 && !onboardGates.unacceptedTerms,
                  isEnboxCloudStorage: hasEnboxCloudEndpoint(blindEndpoints),
                  isChecking: onboardGates.isChecking,
                  hasGateError: Boolean(onboardGateAlert),
                });
              })()}
            />
          )}
        </div>
      )}
    </div>
  );
}
