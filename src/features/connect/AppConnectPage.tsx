import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { useQueryClient } from '@tanstack/react-query';
import Scanner from 'qr-scanner';
import {
  CameraOff,
  Check,
  Zap,
  ZapOff,
  ImageUp,
  SwitchCamera,
  Fingerprint,
} from 'lucide-react';
import {
  parseWalletConnectUri,
  type ConnectRequest,
  type ConnectVerificationHandshake,
} from '@enbox/connect';
import type { Jwk } from '@enbox/crypto';

import {
  clearDeepLinkSession,
  extractStarterHandoffToken,
  getDeepLinkStarterToken,
  hasActiveConnectDeepLink,
  primeConnectDeepLink,
  type DeepLinkOutcome,
} from './connect-deep-link';

import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Loader } from '@/components/ui/Loader';
import { ErrorAlert } from '@/components/ui/ErrorAlert';
import { NetworkOptionsDisclosure } from '@/components/ui/DwnEndpointEditor';
import { TermsOfServiceBox } from '@/components/ui/TermsOfServiceBox';
import { getOnboardingDecisionHint } from '@/components/connect/onboarding-hint';
import { StarterStorageOnboardingSection } from '@/components/connect/StarterStorageInviteBox';
import {
  PermissionDisplay,
} from '@/components/connect/PermissionDisplay';
import { AuthenticationDisplay } from '@/components/connect/AuthenticationDisplay';
import { RenewSessionDisplay } from '@/components/connect/RenewSessionDisplay';
import { RefreshUnavailableDisplay } from '@/components/connect/RefreshUnavailableDisplay';
import { ModuleOverrideConfirmDialog } from '@/components/connect/ModuleOverrideConfirmDialog';
import { VerificationEmojiGrid } from '@/components/connect/VerificationEmojiGrid';
import { CrossDeviceSyncOptions } from '@/components/connect/CrossDeviceSyncOption';
import {
  ConsentDecisionBar,
  ConsentNotice,
  ConsentOnboardingIntro,
  ConsentOutcome,
  ConsentPinSetup,
  ConsentProfilePicker,
  ConsentRequester,
} from '@/components/connect/ConsentLayout';
import {
  getOverridableModules,
  moduleSetupAllowsApproval,
  useModuleSetupInspection,
} from './use-module-setup-statuses';
import {
  approveConnectRequest,
  approveRedirectConnectRequest,
  buildRedirectDenialUrl,
  clearRelayVerificationHandshake,
  denyConnectRequest,
  fetchConnectRequest,
  getRelayCallbackUrl,
  navigateToRedirectReturn,
  startRelayVerificationHandshake,
  verifyRedirectAppOrigin,
  waitForRelayCompletion,
  type ConnectApprovalOptions,
} from './connect-kernel';
import {
  invalidateConnectApprovalQueries,
  isVerifiedOriginSession,
  normalizeVerifiedOrigin,
} from './cross-device-grants';
import { useCrossDeviceGrants } from './use-cross-device-grants';
import { useAuth } from '@/enbox/hooks/use-auth';
import { useAuthStore } from '@/stores/auth-store';
import { useBackupSeedStore } from '@/stores/backup-seed-store';
import { useIdentities } from '@/enbox/hooks/use-identities';
import { upsertIdentityInCache } from '@/enbox/hooks/use-identity-mutations';
import { PublishedIdentitySetupError } from '@/enbox/mutations/identity-mutations';
import { useAllPermissions } from '@/enbox/hooks/use-all-permissions';
import { runEnboxPromise } from '@/enbox/effect/runtime';
import { publishWalletEvent } from '@/enbox/effect/wallet-events';
import { cn, truncateDid } from '@/lib/utils';
import {
  isDevWallet,
  normalizeDwnEndpoints,
} from '@/lib/dwn-endpoints';
import { evaluateStorageTokenNeeds, hasEnboxCloudEndpoint } from '@/lib/dwn-gate';
import {
  getVaultSummary,
  isMintVerificationOrOutageError,
  type BlindTokenVaultSummary,
} from '@/enbox/blind-token-vault';
import { sanitizeDisplayText } from '@/lib/display-text';
import { autoCreateIdentity } from '@/lib/auto-identity';
import {
  createPasskeyVault,
  isPasskeyVaultUnsupportedError,
  markPinAuthMethod,
} from '@/lib/passkeys';
import {
  isDidSupportedByRequest,
  preflightConnectRequest,
  validateConnectPermissionSemantics,
} from './connect-request-preflight';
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
  claimRemoteStarterStorage,
  confirmRemoteStarterStorage,
  formatIncompleteProfileSetupWarning,
  formatIncompleteStorageLeaseWarning,
  importStarterClaimToVault,
  isMatchingValidInvitePreview,
  probeRemoteStarterStorage,
  STARTER_STORAGE_VERIFICATION_UNAVAILABLE_NOTICE,
  validateStarterInviteCode,
  type RemoteStarterStorageAvailability,
} from './starter-storage-handoff';
import { useDwnEndpointGates } from '@/hooks/use-dwn-endpoint-gates';

type Phase = 'loading' | 'scanning' | 'request' | 'verify' | 'authorizing' | 'connected' | 'error';

const EMPTY_PERMISSION_REQUESTS: ConnectRequest['permissionRequests'] = [];

/** Inline onboarding sub-state while there is no wallet yet. */
type OnboardStep = 'idle' | 'pin-create' | 'pin-confirm';

export default function AppConnectPage({ standalone = false }: { standalone?: boolean } = {}) {
  // Nullable on purpose: with a connect deep link this page renders
  // before onboarding too.
  const agent = useAuthStore((s) => s.agent);
  const queryClient = useQueryClient();
  const { firstTime, connect: connectVault, dwnEndpoints: defaultDwnEndpoints } = useAuth();
  const setBackupPhrase = useBackupSeedStore((s) => s.setPhrase);
  const navigate = useNavigate();
  const {
    data: identities,
    isPending: identitiesPending,
    isError: identitiesError,
  } = useIdentities();

  const videoRef = useRef<HTMLVideoElement>(null);
  const scannerRef = useRef<Scanner>();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const processConnectUriRef = useRef(processConnectUri);
  const mountedRef = useRef(true);
  const relayCompletionIdRef = useRef(0);
  const decisionStartedRef = useRef(false);
  const allowUnloadRef = useRef(false);
  const primedOriginVerificationRef = useRef<{
    request: ConnectRequest;
    promise: Promise<{ origin: string; verified: boolean } | undefined>;
  }>();
  processConnectUriRef.current = processConnectUri;

  // Start in 'loading' when the URL carries deep-link connect parameters —
  // or when a deep-link session is already in flight (boot priming or a
  // remount) — so the camera never starts for a link-initiated flow.
  const [phase, setPhase] = useState<Phase>(() => (
    hasActiveConnectDeepLink() ? 'loading' : 'scanning'
  ));
  const [isDeepLinkCeremony, setIsDeepLinkCeremony] = useState(() => hasActiveConnectDeepLink());
  const [failedReplyMode, setFailedReplyMode] = useState<ConnectRequest['reply']['mode']>();
  const [redirectReturnError, setRedirectReturnError] = useState<string | null>(null);
  const [cameraReady, setCameraReady] = useState(false);
  // 'none': the device has no camera; 'unavailable': it has one we couldn't start (often permission).
  const [cameraError, setCameraError] = useState<false | 'none' | 'unavailable'>(false);
  const [cameras, setCameras] = useState<Scanner.Camera[]>([]);
  const [selectedCamera, setSelectedCamera] = useState('environment');
  const [hasFlash, setHasFlash] = useState(false);
  const [flashOn, setFlashOn] = useState(false);

  const [connectionRequest, setConnectionRequest] = useState<ConnectRequest>();
  const [sessionDurationSeconds, setSessionDurationSeconds] = useState(
    CONNECT_SESSION_APPROVAL_DEFAULT_TTL_SECONDS,
  );
  const [selectedDid, setSelectedDid] = useState('');
  const [pendingApprovalDid, setPendingApprovalDid] = useState<string>();
  const [statusMessage, setStatusMessage] = useState('Authorizing...');
  const [verificationHandshake, setVerificationHandshake] = useState<ConnectVerificationHandshake>();
  const [handshakeError, setHandshakeError] = useState<string | null>(null);
  const [handshakeRetryKey, setHandshakeRetryKey] = useState(0);
  const [redirectOriginVerified, setRedirectOriginVerified] = useState(false);
  const [redirectOriginCheckPending, setRedirectOriginCheckPending] = useState(false);
  const [redirectReturnUrl, setRedirectReturnUrl] = useState<string>();
  const [relayConfirmed, setRelayConfirmed] = useState(false);
  const [errorMessage, setErrorMessage] = useState('');
  const [moduleSetupRetryKey, setModuleSetupRetryKey] = useState(0);
  // Owner opt-in to replace a custom module installed with a different
  // definition, plus the final confirmation gate before the reconfigure runs.
  const [overrideAcknowledged, setOverrideAcknowledged] = useState(false);
  const [showOverrideConfirm, setShowOverrideConfirm] = useState(false);

  // Inline onboarding state (no wallet yet — deep-link arrivals only)
  const [onboardStep, setOnboardStep] = useState<OnboardStep>('idle');
  const [onboardPin, setOnboardPin] = useState('');
  const [onboardPinError, setOnboardPinError] = useState<string | null>(null);
  const [onboardError, setOnboardError] = useState<string | null>(null);
  const [onboardBusy, setOnboardBusy] = useState(false);
  const onboardAbortRef = useRef<AbortController | null>(null);
  const starterHandoffClaimedRef = useRef(false);
  const skippedStarterHandoffTokenRef = useRef<string | null>(null);
  const onboardingLeaseWarningRef = useRef<string | null>(null);
  // Preserves the verified ephemeral X25519 handshake key for the active
  // direct_post request across retryable Phase 1 storage-import failures so
  // retrying Approve reuses the relay's first-write-wins walletEpk1 without
  // re-posting a new key (409 Conflict) or re-invoking single-use verifySelection.
  const verifiedHandshakeRef = useRef<{ request: ConnectRequest; walletEpk: Jwk } | null>(null);
  const [starterHandoffToken, setStarterHandoffToken] = useState<string | undefined>(() => getDeepLinkStarterToken());
  const [remoteStarter, setRemoteStarter] = useState<RemoteStarterStorageAvailability | null>(null);
  const [remoteProbeCheckedToken, setRemoteProbeCheckedToken] = useState<string | null>(null);
  const [setupVaultSummary, setSetupVaultSummary] = useState<BlindTokenVaultSummary | null>(null);
  const [storageImportError, setStorageImportError] = useState<string | null>(null);
  const [storageLeaseWarning, setStorageLeaseWarning] = useState<string | null>(null);
  const [starterInviteCode, setStarterInviteCode] = useState('');
  const [starterInvitePreview, setStarterInvitePreview] = useState<InvitePreview | null>(null);
  const [onboardDwnEndpoints, setOnboardDwnEndpoints] = useState<string[]>(() => [...defaultDwnEndpoints]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      // Completion polling is best-effort and has its own timeout budget.
      // The mounted + generation guards prevent late approval/poll results
      // from changing an unmounted or manually dismissed ceremony.
      mountedRef.current = false;
      relayCompletionIdRef.current += 1;
      onboardAbortRef.current?.abort(createRegistrationAbortError());
    };
  }, []);

  const permissionRequests = connectionRequest?.permissionRequests ?? EMPTY_PERMISSION_REQUESTS;
  const needsOnboarding = firstTime && !agent;
  const isRedirectReply = connectionRequest?.reply.mode === 'redirect';
  const redirectTargetOrigin = useMemo(() => {
    if (!connectionRequest || connectionRequest.reply.mode !== 'redirect') return undefined;
    try {
      return new URL(connectionRequest.reply.redirectUri).origin;
    } catch {
      return undefined;
    }
  }, [connectionRequest]);
  const redirectOriginDisplay = redirectTargetOrigin
    ? redirectTargetOrigin.replace(/^https:\/\//i, '')
    : undefined;
  const isRefresh = connectionRequest?.requestType === 'refresh';
  const authenticationOnly = connectionRequest?.requestType === 'authenticate';
  const authentication = connectionRequest?.authentication;
  const expectedAuthenticationDid = authentication !== undefined && !isRefresh
    ? connectionRequest?.expectedProviderDid : undefined;

  // Build identity options for the selector and validate that a matched
  // refresh owner still uses a DID method accepted by the requester.
  const identityOptions = useMemo<Array<{ value: string; label: string }>>(() =>
    (identities ?? [])
      .filter((identity: any) => expectedAuthenticationDid === undefined
        || (identity.did.uri === expectedAuthenticationDid && identity.metadata?.connectedDid === undefined))
      .filter((identity: any) =>
        connectionRequest === undefined
        || isDidSupportedByRequest(identity.did.uri, connectionRequest.supportedDidMethods)
      )
      .map((identity: any) => ({
        value: identity.did.uri as string,
        label: identity.metadata?.name ?? truncateDid(identity.did.uri),
      })),
  [identities, expectedAuthenticationDid, connectionRequest]);
  const ownerDids = useMemo<string[]>(() =>
    (identities ?? []).map((identity: any) => identity.did.uri as string),
  [identities]);
  const allPermissions = useAllPermissions(ownerDids, isRefresh);
  const slowAuthHint = useSlowOperationHint(phase === 'authorizing');
  const refreshDetection = detectConnectRefresh(connectionRequest, allPermissions.data);
  // A refresh is only a renewal for scopes this delegate actually held; the
  // request's own claim decides nothing about its contents.
  const refreshSplit = isRefresh && refreshDetection.matchState === 'matched' && connectionRequest
    ? splitRefreshAccess(connectionRequest.permissionRequests, refreshDetection.matchedSession?.grants ?? [])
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
    canVerifyOrigin        : isRedirectReply && redirectOriginVerified,
    candidateOrigin        : redirectTargetOrigin,
    originCheckPending     : isRedirectReply && redirectOriginCheckPending,
    fetchActivePermissions : isRedirectReply,
    isRefresh,
    refreshDetection,
    refreshSplit,
    allPermissionsData     : allPermissions.data,
    authenticationOnly,
    needsOnboarding,
    approvalDid,
    request                : connectionRequest,
    requestedPermissions   : permissionRequests,
  });

  // Auto-created profiles use did:dht — only offer inline onboarding or
  // 0-profile setup recovery when the requester accepts that method.
  const canCreateInitialProfile = !isRefresh
    && expectedAuthenticationDid === undefined
    && (connectionRequest === undefined
      || connectionRequest.supportedDidMethods.includes('did:dht'));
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
  const activeRemoteStarter = starterHandoffToken && remoteProbeCheckedToken === starterHandoffToken
    ? remoteStarter
    : null;
  const manualIncompatibleMint = !activeRemoteStarter && setupNeedsExternalFunding
    ? onboardGates.incompatibleMintMessage
    : null;
  const storageBlock = manualIncompatibleMint;
  const onboardGateAlert = onboardGates.blockingMessage ?? storageBlock;
  const onboardSubmitDisabled =
    onboardGates.hasBlockingIssues || Boolean(storageBlock) || onboardGates.unacceptedTerms;

  const hasExistingUnlockedWallet = !needsOnboarding && Boolean(agent);
  const shouldProbeRemoteStarter = Boolean(starterHandoffToken) && (
    (showSetupFlow && blindEndpoints.length > 0)
    || (hasExistingUnlockedWallet && !isRefresh)
  );

  useEffect(() => {
    if (!shouldProbeRemoteStarter || !starterHandoffToken) {
      setRemoteStarter(null);
      setRemoteProbeCheckedToken(null);
      return;
    }
    const controller = new AbortController();
    void probeRemoteStarterStorage(starterHandoffToken, undefined, controller.signal)
      .then((found) => {
        if (!controller.signal.aborted && skippedStarterHandoffTokenRef.current !== starterHandoffToken) {
          setRemoteStarter(found);
          setRemoteProbeCheckedToken(starterHandoffToken);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted && skippedStarterHandoffTokenRef.current !== starterHandoffToken) {
          setRemoteStarter(null);
          setRemoteProbeCheckedToken(starterHandoffToken);
        }
      });
    return () => { controller.abort(); };
  }, [shouldProbeRemoteStarter, starterHandoffToken]);
  const checkedModuleSetup = useModuleSetupInspection(
    approvalDid,
    agent as NonNullable<typeof agent>,
    agent ? permissionRequests : EMPTY_PERMISSION_REQUESTS,
    moduleSetupRetryKey,
  );
  // Before a profile exists nothing is installed locally, so every
  // requested module will be added during approval.
  const noProfileYet = needsOnboarding || needsProfileSetup;
  const moduleSetupStatuses = noProfileYet
    ? Object.fromEntries(permissionRequests.map((permission) => [
      permission.moduleDefinition.module,
      'install' as const,
    ]))
    : checkedModuleSetup.statuses;
  const installedModuleDefinitions = noProfileYet
    ? {}
    : checkedModuleSetup.installedDefinitions;
  const overridableModules = getOverridableModules(moduleSetupStatuses);
  const moduleSetupReady = moduleSetupAllowsApproval(
    permissionRequests,
    moduleSetupStatuses,
    overrideAcknowledged ? new Set(overridableModules) : new Set(),
  );

  // Auto-select first identity
  useEffect(() => {
    if (isRefresh || expectedAuthenticationDid !== undefined) return;
    const selectedExists = identityOptions.some((option: { value: string }) => option.value === selectedDid);
    if (identityOptions.length === 0) {
      if (selectedDid !== '') setSelectedDid('');
      return;
    }
    if (identityOptions.length > 0 && !selectedExists) {
      setSelectedDid(identityOptions[0].value);
    }
  }, [expectedAuthenticationDid, identityOptions, isRefresh, selectedDid]);

  // A definition-override opt-in is profile- and request-specific: clear it
  // whenever the approving profile or active request changes.
  useEffect(() => {
    setOverrideAcknowledged(false);
    setShowOverrideConfirm(false);
  }, [approvalDid, connectionRequest]);

  // Navigation guard during connect flow
  useEffect(() => {
    if (phase !== 'request' && phase !== 'verify' && phase !== 'authorizing') return;
    const handler = (e: BeforeUnloadEvent) => {
      if (allowUnloadRef.current) return;
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [phase]);

  // Publish the wallet's ephemeral X25519 SAS handshake key as soon as a
  // cross-device `direct_post` relayed request is ready to review so the
  // requesting app can display the 3 verification symbols while the user
  // reviews permissions. Same-device `redirect` requests authenticate return
  // delivery via a 256-bit fragment secret instead of cross-device SAS.
  const shouldPrepareVerificationHandshake = Boolean(
    connectionRequest
    && connectionRequest.reply.mode === 'direct_post'
    && (phase === 'request' || phase === 'verify')
    && !refreshUnavailable
    && !(isRefresh && refreshLookupPending)
    && (Boolean(approvalDid) || showSetupFlow || Boolean(pendingApprovalDid)),
  );

  useEffect(() => {
    if (
      !shouldPrepareVerificationHandshake
      || !connectionRequest
      || verifiedHandshakeRef.current?.request === connectionRequest
    ) {
      return;
    }
    let cancelled = false;
    setHandshakeError(null);

    void startRelayVerificationHandshake(connectionRequest).then(
      (handshake) => {
        if (cancelled) return;
        setVerificationHandshake(handshake);
        setHandshakeError(null);
      },
      (err: unknown) => {
        if (cancelled) return;
        console.error('Verification handshake error:', err);
        setHandshakeError(
          getConnectErrorMessage(err, 'Failed to prepare verification symbols.'),
        );
      },
    );

    return () => { cancelled = true; };
  }, [shouldPrepareVerificationHandshake, connectionRequest, handshakeRetryKey]);

  // For same-device `redirect` requests, adopt the manifest verification started
  // at deep-link priming (or start it here if not primed) so verified apps settle
  // even if the user taps Deny right after unlocking. Keyed to `connectionRequest`
  // (not `phase`) so StrictMode remounts and inline-onboarding retries reuse the
  // same primed promise without flickering or re-fetching.
  useEffect(() => {
    if (!isRedirectReply || !connectionRequest || redirectReturnUrl !== undefined) {
      setRedirectOriginCheckPending(false);
      return;
    }
    let cancelled = false;
    setRedirectOriginVerified(false);
    setRedirectOriginCheckPending(true);
    const primed = primedOriginVerificationRef.current?.request === connectionRequest
      ? primedOriginVerificationRef.current.promise
      : undefined;
    const verificationPromise = primed ?? verifyRedirectAppOrigin(connectionRequest);
    if (primed === undefined) {
      primedOriginVerificationRef.current = {
        request: connectionRequest,
        promise: verificationPromise,
      };
    }

    void verificationPromise.then(
      (result) => {
        if (cancelled) return;
        setRedirectOriginVerified(result?.verified === true);
        setRedirectOriginCheckPending(false);
      },
      () => {
        if (cancelled) return;
        setRedirectOriginVerified(false);
        setRedirectOriginCheckPending(false);
      },
    );

    return () => { cancelled = true; };
  }, [isRedirectReply, connectionRequest, redirectReturnUrl]);

  // NOTE: useBlocker is not available with <BrowserRouter> — it requires
  // createBrowserRouter (data router). The beforeunload handler above is
  // the navigation guard we can use without a data router.

  // Each phase is a new screen: reset the scroll so a user who tapped an
  // action at the bottom of a long consent list isn't left staring at the
  // empty bottom half of the next (much shorter) state.
  useEffect(() => {
    try {
      window.scrollTo(0, 0);
    } catch { /* non-browser test environments */ }
  }, [phase]);

  // ── Camera setup ────────────────────────────────────────────────

  const handleScanResult = useCallback(async (result: Scanner.ScanResult) => {
    scannerRef.current?.pause();
    await processConnectUriRef.current(result.data);
  }, []);

  useEffect(() => {
    if (phase !== 'scanning' || !videoRef.current) return;

    // If a previous scanner is still attached (e.g. React strict mode
    // double-mount), destroy it first to release the camera.
    if (scannerRef.current) {
      scannerRef.current.destroy();
      scannerRef.current = undefined;
    }

    let cancelled = false;
    const videoEl = videoRef.current;

    // Ensure attributes required for inline playback on iOS Safari.
    // qr-scanner sets these in its constructor, but React may re-render
    // the element between construction and start().
    videoEl.setAttribute('playsinline', '');
    videoEl.setAttribute('muted', '');
    videoEl.muted = true;

    (async () => {
      try {
        const hasCamera = await Scanner.hasCamera();
        if (cancelled) return;
        if (!hasCamera) {
          setCameraError('none');
          return;
        }

        const scanner = new Scanner(videoEl, handleScanResult, {
          preferredCamera       : 'environment',
          highlightScanRegion   : false,
          highlightCodeOutline  : false,
          maxScansPerSecond     : 5,
          // Use the library's default return type (detailed scan result).
          returnDetailedScanResult: true,
        });
        if (cancelled) {
          scanner.destroy();
          return;
        }
        scannerRef.current = scanner;

        // List cameras (passing true requests labels, which needs permission).
        const cameraList = await Scanner.listCameras(true);
        if (cancelled) { scanner.destroy(); scannerRef.current = undefined; return; }

        setCameras([...cameraList, { id: 'environment', label: 'Environment' }]);

        await scanner.start();
        if (cancelled) { scanner.destroy(); scannerRef.current = undefined; return; }

        setHasFlash(await scanner.hasFlash());
        setCameraReady(true);
      } catch (err) {
        console.warn('[wallet] Camera init failed:', err);
        if (!cancelled) setCameraError('unavailable');
      }
    })();

    return () => {
      cancelled = true;
      if (scannerRef.current) {
        scannerRef.current.destroy();
        scannerRef.current = undefined;
      }
    };
  }, [phase, handleScanResult]);

  // ── QR from file ─────────────────────────────────────────────────

  async function handleFileUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const result = await Scanner.scanImage(file, { returnDetailedScanResult: true });
      await processConnectUri(result.data);
    } catch {
      setErrorMessage('Could not read QR code from file.');
      setPhase('error');
    }
  }

  // ── Connect flow ─────────────────────────────────────────────────

  function performRedirectNavigation(returnUrl: string) {
    // Release the beforeunload guard synchronously so the intentional redirect
    // back to the app never triggers the browser's "Leave site?" prompt.
    allowUnloadRef.current = true;
    try {
      navigateToRedirectReturn(returnUrl);
    } catch (err) {
      allowUnloadRef.current = false;
      throw err;
    }
  }

  function adoptConnectRequest(
    request: ConnectRequest,
    originVerification?: Promise<{ origin: string; verified: boolean } | undefined>,
  ) {
    allowUnloadRef.current = false;
    primedOriginVerificationRef.current = originVerification === undefined
      ? undefined
      : { request, promise: originVerification };
    verifiedHandshakeRef.current = null;
    setFailedReplyMode(undefined);
    setRedirectReturnError(null);
    onboardingLeaseWarningRef.current = null;
    setStorageImportError(null);
    setStorageLeaseWarning(null);
    setVerificationHandshake(undefined);
    setHandshakeError(null);
    setRedirectOriginVerified(false);
    setRedirectOriginCheckPending(request.reply.mode === 'redirect');
    setRedirectReturnUrl(undefined);
    setPendingApprovalDid(undefined);
    setRelayConfirmed(false);
    setConnectionRequest(request);
    setSessionDurationSeconds(
      resolveConnectSessionApprovalDurationSeconds(request.requestedSessionTtlSeconds),
    );
    setPhase('request');
  }

  function resetCeremonyForRetry() {
    allowUnloadRef.current = false;
    primedOriginVerificationRef.current = undefined;
    relayCompletionIdRef.current += 1;
    if (connectionRequest) {
      clearRelayVerificationHandshake(connectionRequest);
    }
    verifiedHandshakeRef.current = null;
    clearDeepLinkSession();
    resetConnectDecision(decisionStartedRef);
    starterHandoffClaimedRef.current = false;
    skippedStarterHandoffTokenRef.current = null;
    onboardingLeaseWarningRef.current = null;
    setStarterHandoffToken(undefined);
    setRemoteStarter(null);
    setRemoteProbeCheckedToken(null);
    setIsDeepLinkCeremony(false);
    setFailedReplyMode(undefined);
    setRedirectReturnError(null);
    setStorageImportError(null);
    setStorageLeaseWarning(null);
    setOnboardError(null);
    setConnectionRequest(undefined);
    setVerificationHandshake(undefined);
    setHandshakeError(null);
    setRedirectOriginVerified(false);
    setRedirectOriginCheckPending(false);
    setRedirectReturnUrl(undefined);
    setPendingApprovalDid(undefined);
    setRelayConfirmed(false);
    setOverrideAcknowledged(false);
    setShowOverrideConfirm(false);
    setPhase('scanning');
    setErrorMessage('');
  }

  async function processConnectParams(requestUri: string, encryptionKey: Uint8Array) {
    try {
      const request = await fetchConnectRequest(requestUri, encryptionKey);
      // Same-device `redirect` requests rely on the wallet returning directly
      // to the requesting app's browser tab via a fragment secret rather than
      // cross-device SAS verification. Never accept them via the QR scanner or
      // uploaded screenshots, which would bypass cross-device SAS.
      if (request.reply.mode !== 'direct_post') {
        throw new Error('This connection code requires opening the link directly on the same device.');
      }
      const preflight = preflightConnectRequest(request);
      await validateConnectPermissionSemantics(preflight);
      adoptConnectRequest(request);
    } catch (err) {
      console.error('Connect flow error:', err);
      setErrorMessage(getConnectErrorMessage(err, 'Failed to process connection request.'));
      setPhase('error');
    }
  }

  async function processConnectUri(uri: string) {
    try {
      const token = extractStarterHandoffToken(uri);
      if (connectionRequest) {
        clearRelayVerificationHandshake(connectionRequest);
      }
      verifiedHandshakeRef.current = null;
      starterHandoffClaimedRef.current = false;
      skippedStarterHandoffTokenRef.current = null;
      onboardingLeaseWarningRef.current = null;
      setStarterHandoffToken(token);
      setRemoteStarter(null);
      setRemoteProbeCheckedToken(null);
      const parsed = parseWalletConnectUri(uri);
      if (!parsed) {
        throw new Error('Invalid connection URI: missing request_uri or encryption_key');
      }

      await processConnectParams(parsed.requestUri, parsed.encryptionKey);
    } catch (err) {
      console.error('Connect flow error:', err);
      setErrorMessage(getConnectErrorMessage(err, 'Failed to process connection request.'));
      setPhase('error');
    }
  }

  // Deep-link flow: when the page is opened with `request_uri` +
  // `encryption_key` in the URI fragment (QR scans / dapp hand-offs), the
  // sealed request is fetched by `primeConnectDeepLink()` — normally at app
  // boot, before any unlock ceremony, so the single-use relay pointer is
  // dereferenced within moments of the scan; priming here is the fallback
  // for in-app navigations. The module-level session guards against
  // double-fetching under React strict mode's double-invoked effects (the
  // relay pointer is one-time-use) AND lets a remounted instance adopt the
  // ceremony after the fragment has been stripped — inline onboarding
  // flips the auth store mid-flow, and any AuthGate re-branching must not
  // strand the user on the scanner.
  useEffect(() => {
    let cancelled = false;
    const adopt = (outcome: DeepLinkOutcome): void => {
      if (cancelled) return;
      setIsDeepLinkCeremony(true);
      const deepLinkToken = session?.starterHandoffToken ?? getDeepLinkStarterToken();
      if (deepLinkToken) {
        setStarterHandoffToken((prev) => prev ?? deepLinkToken);
      }
      if ('request' in outcome) {
        adoptConnectRequest(outcome.request, outcome.redirectOriginVerification);
      } else {
        setFailedReplyMode(outcome.replyMode);
        setErrorMessage(outcome.error);
        setPhase('error');
      }
    };

    const session = primeConnectDeepLink();
    if (session === undefined) return;

    if (session.settled !== undefined) {
      adopt(session.settled);
    } else {
      void session.promise.then(adopt);
    }

    return () => { cancelled = true; };
  }, []);

  function handleApproveAction(overrideDid?: string) {
    if (connectionRequest?.reply.mode === 'redirect') {
      void handleRedirectApprove(overrideDid);
      return;
    }
    handleBeginVerification(overrideDid);
  }

  async function runRelayApproval(
    params:
      | { mode: 'redirect'; candidateDid: string }
      | { mode: 'direct_post'; candidateDid: string; handshakeKey: Jwk },
  ) {
    // Read the agent from the store, not the render closure — the
    // create-wallet-and-connect path calls this right after onboarding,
    // before this component re-renders with the fresh agent.
    const candidateAgent = useAuthStore.getState().agent;

    setStorageImportError(null);
    let leaseWarning: string | null = onboardingLeaseWarningRef.current;
    setStorageLeaseWarning(leaseWarning);
    setPhase('authorizing');
    try {
      const {
        agent: liveAgent,
        request: activeRequest,
        selectedDid: approveAsDid,
      } = requireConnectApprovalContext(candidateAgent, connectionRequest, params.candidateDid);

      if (!isDidSupportedByRequest(approveAsDid, activeRequest.supportedDidMethods)) {
        throw new Error('This profile uses an ID type the app does not support.');
      }

      // Phase 1 (durable vault import + relay /confirm) and Phase 2 (apply DWN
      // leases) for incoming `?st=<handoffId>` handoffs on existing wallets.
      // Only claim when the handoff is actually available (matching onboarding
      // and DWebConnectPage), and never mark claimed or continue if Phase 1 fails.
      if (starterHandoffToken && !starterHandoffClaimedRef.current && !isRefresh) {
        let resolvedRemoteStarter = remoteProbeCheckedToken === starterHandoffToken
          ? remoteStarter
          : null;
        if (!resolvedRemoteStarter && remoteProbeCheckedToken !== starterHandoffToken) {
          resolvedRemoteStarter = await probeRemoteStarterStorage(starterHandoffToken);
          if (mountedRef.current) {
            setRemoteStarter(resolvedRemoteStarter);
            setRemoteProbeCheckedToken(starterHandoffToken);
          }
        }

        if (!resolvedRemoteStarter) {
          if (mountedRef.current) {
            setStarterHandoffToken(undefined);
          }
        } else {
          starterHandoffClaimedRef.current = true;
          let claimedBundle: Awaited<ReturnType<typeof claimRemoteStarterStorage>>;
          try {
            setStatusMessage('Claiming cloud storage handoff...');
            claimedBundle = await claimRemoteStarterStorage(starterHandoffToken);
          } catch (claimErr) {
            starterHandoffClaimedRef.current = false;
            resetConnectDecision(decisionStartedRef);
            const detail = claimErr instanceof Error ? claimErr.message : 'handoff unavailable';
            const msg = `Could not claim your cloud storage handoff (${detail}). Try approving again to continue connecting.`;
            if (mountedRef.current) {
              // Clear cached probe state so mid-session expiry / cross-tab claims
              // re-probe and fall through cleanly instead of looping 404 forever.
              setRemoteStarter(null);
              setRemoteProbeCheckedToken(null);
              setStorageImportError(msg);
              setStatusMessage('Authorizing...');
              setPhase('request');
            }
            return;
          }

          try {
            await importStarterClaimToVault(liveAgent, {
              claim: claimedBundle,
              onStatus: setStatusMessage,
              onAfterDurableImport: () => confirmRemoteStarterStorage(starterHandoffToken),
            });
          } catch (storageErr) {
            starterHandoffClaimedRef.current = false;
            resetConnectDecision(decisionStartedRef);
            const isVerificationOrOutage = isMintVerificationOrOutageError(storageErr);
            const detail = storageErr instanceof Error ? storageErr.message : 'vault write failed';
            const msg = isVerificationOrOutage
              ? STARTER_STORAGE_VERIFICATION_UNAVAILABLE_NOTICE
              : `Could not save your cloud storage tokens into your wallet (${detail}). Your storage was not claimed — try approving again or reconnect.`;
            if (isVerificationOrOutage) {
              skippedStarterHandoffTokenRef.current = starterHandoffToken;
            }
            if (mountedRef.current) {
              if (isVerificationOrOutage) {
                setRemoteStarter(null);
                setRemoteProbeCheckedToken(starterHandoffToken);
              }
              setStorageImportError(msg);
              setStatusMessage('Authorizing...');
              setPhase('request');
            }
            return;
          }

          if (mountedRef.current) {
            setRemoteStarter(null);
            setStarterHandoffToken(undefined);
          }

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
              if (mountedRef.current) setStorageLeaseWarning(leaseWarning);
            }
          } catch (leaseErr) {
            console.warn('Failed to apply saved storage leases during connect:', leaseErr);
            leaseWarning = formatIncompleteStorageLeaseWarning([
              {
                endpoint: 'your cloud storage nodes',
                did: approveAsDid,
                message: leaseErr instanceof Error ? leaseErr.message : 'Failed to apply storage lease',
              },
            ]);
            if (mountedRef.current) setStorageLeaseWarning(leaseWarning);
          }
        }
      }

      setStatusMessage(
        activeRequest.requestType === 'authenticate' ? 'Confirming sign-in...' : 'Authorizing...',
      );
      const overrides = overrideAcknowledged ? overridableModules : [];
      const afterPrimaryApproval = params.mode === 'redirect'
        ? crossDevice.buildAfterPrimaryApproval({
          agent                     : liveAgent,
          ownerDid                  : approveAsDid,
          approvedSessionTtlSeconds : sessionDurationSeconds,
          primaryRequest            : activeRequest,
          approvedModuleOverrides   : overrides,
          onProgress                : (label) => setStatusMessage(label),
        })
        : undefined;
      const matchedSession = refreshDetection.matchedSession?.session;
      const matchedRefreshOriginVerified = !isRefresh
        || (
          refreshDetection.matchState === 'matched'
          && isVerifiedOriginSession(matchedSession, { allowLocalHttp: true })
          && normalizeVerifiedOrigin(matchedSession?.origin, { allowLocalHttp: true })
            === redirectTargetOrigin
        );
      const verifiedRedirectOrigin = params.mode === 'redirect'
        && redirectOriginVerified
        && redirectTargetOrigin
        && matchedRefreshOriginVerified
        ? redirectTargetOrigin
        : undefined;
      const approvalOptions: ConnectApprovalOptions = {
        onProgress: ({ phase: approvalPhase }) => {
          setStatusMessage(formatConnectApprovalPhase(approvalPhase));
        },
        ...(verifiedRedirectOrigin === undefined ? {} : { verifiedRedirectOrigin }),
        ...(afterPrimaryApproval === undefined ? {} : { afterPrimaryApproval }),
      };

      // The agent ceremony owns module preparation end to end: install,
      // explicitly approved definition replacement, encryption upgrades, and
      // fail-closed remote verification across reachable owner endpoints. It
      // then creates and delivers the grants, grant keys, and session
      // revocation grants, and posts the sealed response to the relay callback.
      let completedRequest: ConnectRequest;
      let returnUrl: string | undefined;
      if (params.mode === 'redirect') {
        const result = await approveRedirectConnectRequest(
          approveAsDid,
          activeRequest,
          sessionDurationSeconds,
          liveAgent,
          overrides,
          approvalOptions,
        );
        completedRequest = result.request;
        returnUrl = result.returnUrl;
      } else {
        // Phase 1 succeeded (or was skipped); release cached single-use SAS
        // handshake state now that we are committing the relay approval.
        clearRelayVerificationHandshake(activeRequest);
        verifiedHandshakeRef.current = null;
        completedRequest = await approveConnectRequest(
          approveAsDid,
          activeRequest,
          params.handshakeKey,
          sessionDurationSeconds,
          liveAgent,
          overrides,
          { onProgress: approvalOptions.onProgress },
        );
      }

      // Permission-query freshness is secondary to a completed approval. The
      // same event is emitted by the popup flow, while local DWN subscriptions
      // remain an additional best-effort invalidation path.
      try {
        if (completedRequest.requestType !== 'authenticate') {
          invalidateConnectApprovalQueries(queryClient, approveAsDid);
          void runEnboxPromise(publishWalletEvent({
            _tag         : 'connect.approved',
            origin       : (params.mode === 'redirect' ? redirectTargetOrigin : undefined)
              ?? completedRequest.clientMetadata?.origin
              ?? completedRequest.appName,
            connectedDid : approveAsDid,
          })).catch((err: unknown) => console.warn('Relay connect approval event failed:', err));
        }
      } catch (err) {
        console.warn('Relay connect approval event failed:', err);
      }

      clearDeepLinkSession();
      if (!mountedRef.current) return;
      setConnectionRequest(completedRequest);
      if (returnUrl !== undefined) {
        setRedirectReturnUrl(returnUrl);
        setPhase('connected');
        // Keep the user on the Connected screen when a DWN lease could not be
        // applied so they see the warning and can open Settings → Storage.
        if (!leaseWarning) {
          try {
            performRedirectNavigation(returnUrl);
          } catch {
            // Keep the manual Return button visible if automatic navigation is blocked.
          }
        }
        return;
      }

      setRelayConfirmed(false);
      setPhase('connected');

      // Poll the relay's observational completion marker in the background so
      // the Connected screen updates once the app opens the response.
      const completionId = ++relayCompletionIdRef.current;
      try {
        void waitForRelayCompletion(completedRequest).then((completed) => {
          if (
            !completed
            || !mountedRef.current
            || relayCompletionIdRef.current !== completionId
          ) return;
          setRelayConfirmed(true);
        }).catch(() => {
          // Unsupported/older relays and transient polling failures keep the
          // completed screen intact.
        });
      } catch {
        // Ignore synchronous helper failures.
      }
    } catch (err) {
      console.error('Authorization error:', err);
      if (connectionRequest) {
        clearRelayVerificationHandshake(connectionRequest);
      }
      verifiedHandshakeRef.current = null;
      clearDeepLinkSession();
      if (!mountedRef.current) return;
      setVerificationHandshake(undefined);
      setPendingApprovalDid(undefined);
      setErrorMessage(getConnectErrorMessage(err, 'Failed to authorize connection.'));
      setPhase('error');
    }
  }

  async function handleRedirectApprove(overrideDid?: string) {
    if (!claimConnectDecision(decisionStartedRef)) return;
    await runRelayApproval({
      mode: 'redirect',
      candidateDid: overrideDid ?? approvalDid,
    });
  }

  function handleBeginVerification(overrideDid?: string) {
    // Read the agent from the store, not the render closure — the
    // create-wallet-and-connect path calls this right after onboarding,
    // before this component re-renders with the fresh agent.
    const candidateAgent = useAuthStore.getState().agent;
    const candidateDid = overrideDid ?? approvalDid;
    try {
      const {
        request: activeRequest,
        selectedDid: approveAsDid,
      } = requireConnectApprovalContext(candidateAgent, connectionRequest, candidateDid);

      if (!isDidSupportedByRequest(approveAsDid, activeRequest.supportedDidMethods)) {
        throw new Error('This profile uses an ID type the app does not support.');
      }

      // If SAS symbols were already verified for this exact request (e.g. retrying
      // after a recoverable Phase 1 storage-import error), reuse the verified
      // first-write-wins walletEpk directly instead of re-posting a new handshake.
      if (verifiedHandshakeRef.current?.request === activeRequest) {
        if (!claimConnectDecision(decisionStartedRef)) return;
        const verifiedEpk = verifiedHandshakeRef.current.walletEpk;
        void runRelayApproval({
          mode: 'direct_post',
          candidateDid: approveAsDid,
          handshakeKey: verifiedEpk,
        });
        return;
      }

      setPendingApprovalDid(approveAsDid);
      setPhase('verify');
    } catch (err) {
      console.error('Authorization error:', err);
      if (!mountedRef.current) return;
      setErrorMessage(getConnectErrorMessage(err, 'Failed to authorize connection.'));
      setPhase('error');
    }
  }

  async function handleVerifySelection(selectedIds: readonly number[]) {
    if (!verificationHandshake) return;
    if (!claimConnectDecision(decisionStartedRef)) return;

    const matched = verificationHandshake.verifySelection(selectedIds);

    if (!matched) {
      if (connectionRequest) {
        clearRelayVerificationHandshake(connectionRequest);
        try {
          void denyConnectRequest(
            getRelayCallbackUrl(connectionRequest),
            connectionRequest.state,
          ).catch(() => {
            // Best-effort — the dapp will stop polling on denial or timeout.
          });
        } catch {
          // A synchronous transport failure is also best-effort.
        }
      }
      verifiedHandshakeRef.current = null;
      relayCompletionIdRef.current += 1;
      clearDeepLinkSession();
      setVerificationHandshake(undefined);
      setPendingApprovalDid(undefined);
      setErrorMessage(
        'Those symbols didn’t match, so the connection was cancelled for your safety. Start a new connection from the app to try again.',
      );
      setPhase('error');
      return;
    }

    // Keep the memoized handshake key until Phase 1 succeeds or the ceremony
    // terminates so an in-place retry after a Phase 1 storage failure reuses
    // the relay's first-write-wins walletEpk without hitting 409 Conflict.
    if (connectionRequest) {
      verifiedHandshakeRef.current = {
        request: connectionRequest,
        walletEpk: verificationHandshake.walletEpk,
      };
    }

    await runRelayApproval({
      mode: 'direct_post',
      candidateDid: pendingApprovalDid ?? approvalDid,
      handshakeKey: verificationHandshake.walletEpk,
    });
  }

  // ── Inline onboarding: create wallet, profile, then approve ──
  //
  // NOTE: these handlers are deliberately NOT memoized — they must close
  // over the freshest request state, which arrives via the deep link
  // after first render.

  type AppOnboardingFundingBase = {
    endpoints: string[];
    blindEndpoints: string[];
    registrationOptions?: { serverInfoByEndpoint?: Record<string, any>; acceptedTermsHashesByEndpoint?: Record<string, string> };
  };

  type AppOnboardingFunding = AppOnboardingFundingBase & (
    | { source: 'none'; blindEndpointsCount: 0 }
    | { source: 'remote'; token: string; blindEndpointsCount: number }
    | { source: 'manual'; inviteCode: string; blindEndpointsCount: number }
  );

  async function ensureOnboardingFundingReady(): Promise<AppOnboardingFunding> {
    normalizeDwnEndpoints(onboardDwnEndpoints);
    const verified = await onboardGates.verifyForSubmit();
    if (!verified.ok) throw new Error(verified.message);
    const { snapshot, registrationOptions } = verified;
    const base: AppOnboardingFundingBase = {
      endpoints: snapshot.confirmedEndpoints,
      blindEndpoints: snapshot.blindEndpoints,
      registrationOptions,
    };
    const resolvedBlindEndpoints = snapshot.blindEndpoints;
    if (resolvedBlindEndpoints.length === 0) return { ...base, source: 'none', blindEndpointsCount: 0 };

    const existingAgent = useAuthStore.getState().agent;
    if (existingAgent) {
      const existingSummary = await getVaultSummary(existingAgent).catch(() => setupVaultSummary);
      if (mountedRef.current) setSetupVaultSummary(existingSummary);
      const existingNeeds = evaluateStorageTokenNeeds(
        resolvedBlindEndpoints,
        snapshot.blindDescriptors,
        existingSummary,
      );
      if (existingNeeds.incompatibleMintMessage) throw new Error(existingNeeds.incompatibleMintMessage);
      if (!existingNeeds.needsInvite) return { ...base, source: 'none', blindEndpointsCount: 0 };
    }

    let resolvedRemoteStarter = starterHandoffToken && remoteProbeCheckedToken === starterHandoffToken
      ? remoteStarter
      : null;
    if (!resolvedRemoteStarter && starterHandoffToken && remoteProbeCheckedToken !== starterHandoffToken) {
      resolvedRemoteStarter = await probeRemoteStarterStorage(starterHandoffToken);
      if (mountedRef.current) {
        setRemoteStarter(resolvedRemoteStarter);
        setRemoteProbeCheckedToken(starterHandoffToken);
      }
    }
    if (resolvedRemoteStarter && starterHandoffToken) return { ...base, source: 'remote', token: starterHandoffToken, blindEndpointsCount: resolvedBlindEndpoints.length };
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
    funding: AppOnboardingFunding,
    abortController: AbortController,
    preClaimed?: {
      remoteClaim: Awaited<ReturnType<typeof claimRemoteStarterStorage>>;
      remoteToken: string;
    },
  ) {
    const targetEndpoints = normalizeDwnEndpoints(funding.endpoints);
    let remoteClaim = preClaimed?.remoteClaim;
    let remoteToken = preClaimed?.remoteToken;
    if (!remoteClaim && funding.source === 'remote') {
      remoteToken = funding.token;
      try {
        remoteClaim = await claimRemoteStarterStorage(funding.token);
      } catch (err) {
        if (mountedRef.current) {
          setRemoteStarter(null);
          setRemoteProbeCheckedToken(null);
        }
        throw err;
      }
    }

    const fundingResult = await applyOnboardingStorageFunding({
      agent: liveAgent, dwnEndpoints: targetEndpoints,
      blindEndpoints: funding.blindEndpoints,
      funding: remoteClaim
        ? {
            source: 'tokens',
            claim: remoteClaim,
            onAfterDurableImport: async () => {
              starterHandoffClaimedRef.current = true;
              if (mountedRef.current) {
                setRemoteStarter(null);
                setStarterHandoffToken(undefined);
              }
              if (remoteToken) {
                await confirmRemoteStarterStorage(remoteToken);
              }
            },
          }
        : funding.source === 'manual' ? { source: 'invite', inviteCode: funding.inviteCode } : { source: 'none' },
      ...funding.registrationOptions,
      signal: abortController.signal,
      onStatus: setStatusMessage,
    });
    if (fundingResult?.storageLeaseWarning) {
      onboardingLeaseWarningRef.current = fundingResult.storageLeaseWarning;
      if (mountedRef.current) setStorageLeaseWarning(fundingResult.storageLeaseWarning);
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
    // Standalone onboarding runs without <WalletBackgroundServices>, so update
    // the identities cache immediately to prevent AuthGate from reading a stale
    // empty [] and redirecting into FirstIdentityGate after the ceremony.
    upsertIdentityInCache(queryClient, identity);
    setSelectedDid(createdDid);
    return createdDid;
  }

  async function completeOnboardingAndConnect(
    vaultPassword: string,
    viaPasskey: boolean,
    funding: AppOnboardingFunding,
  ) {
    const targetEndpoints = normalizeDwnEndpoints(funding.endpoints);
    const abortController = new AbortController();
    onboardAbortRef.current = abortController;
    onboardingLeaseWarningRef.current = null;
    setStorageLeaseWarning(null);
    setPhase('authorizing');
    setStatusMessage('Creating your wallet...');

    let createdDid: string;
    try {
      let preClaimed: {
        remoteClaim: Awaited<ReturnType<typeof claimRemoteStarterStorage>>;
        remoteToken: string;
      } | undefined;
      if (funding.source === 'remote') {
        try {
          const remoteClaim = await claimRemoteStarterStorage(funding.token);
          preClaimed = { remoteClaim, remoteToken: funding.token };
        } catch (err) {
          if (mountedRef.current) {
            setRemoteStarter(null);
            setRemoteProbeCheckedToken(null);
          }
          throw err;
        }
      }
      // Once starter storage tokens have been fetched, finish creating the vault
      // and durably importing them before honoring cancellation. Confirmation
      // (`POST /confirm`) fires strictly AFTER `importDwnStorageTokens` succeeds.
      if (!preClaimed) throwIfRegistrationAborted(abortController.signal);

      const recoveryPhrase = await connectVault(vaultPassword, targetEndpoints);
      if (!viaPasskey) {
        markPinAuthMethod();
      }
      if (recoveryPhrase) {
        setBackupPhrase(recoveryPhrase);
      }
      if (!preClaimed) throwIfRegistrationAborted(abortController.signal);

      const liveAgent = useAuthStore.getState().agent;
      if (!liveAgent) {
        throw new Error('Wallet was created but could not be unlocked.');
      }

      createdDid = await finishSetupWithAgent(liveAgent, funding, abortController, preClaimed);
    } finally {
      if (onboardAbortRef.current === abortController) {
        onboardAbortRef.current = null;
      }
    }

    if (connectionRequest?.reply.mode === 'redirect') {
      await handleRedirectApprove(createdDid);
      return;
    }
    handleBeginVerification(createdDid);
  }

  function handleCancelOnboarding() {
    onboardAbortRef.current?.abort(createRegistrationAbortError());
  }

  function recordPublishedIdentityOnError(err: unknown): boolean {
    if (!(err instanceof PublishedIdentitySetupError) || !err.publishedIdentity) return false;
    upsertIdentityInCache(queryClient, err.publishedIdentity);
    const publishedDid = (err.publishedIdentity as { did?: { uri?: string } }).did?.uri;
    if (publishedDid) setSelectedDid(publishedDid);
    return true;
  }

  function handleOnboardingSetupError(err: unknown, options?: { isPinFlow?: boolean; defaultMessage?: string }) {
    setPhase('request');
    setStatusMessage('Authorizing...');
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
      setPhase('authorizing');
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

    if (connectionRequest?.reply.mode === 'redirect') {
      await handleRedirectApprove(createdDid);
      return;
    }
    handleBeginVerification(createdDid);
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
        setStatusMessage('Authorizing...');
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

    // Submit a denial response to the relay so the dapp stops polling
    // instead of timing out after 5 minutes. Delivery is best-effort and must
    // not hold the wallet on the consent screen when the relay is slow.
    if (connectionRequest) {
      clearRelayVerificationHandshake(connectionRequest);
      try {
        void denyConnectRequest(
          getRelayCallbackUrl(connectionRequest),
          connectionRequest.state,
        ).catch(() => {
          // Best-effort — the dapp will eventually time out if delivery fails.
        });
      } catch {
        // A synchronous transport failure is also best-effort.
      }
    }
    verifiedHandshakeRef.current = null;
    relayCompletionIdRef.current += 1;
    clearDeepLinkSession();
    // Only auto-redirect back on denial when the return origin verified its
    // `/.well-known/enbox-app` manifest; otherwise stay in the wallet so an
    // untrusted requester cannot abuse Deny/Close as an open redirector.
    if (connectionRequest?.reply.mode === 'redirect' && redirectOriginVerified) {
      try {
        const denialUrl = buildRedirectDenialUrl(connectionRequest);
        if (denialUrl !== undefined) {
          performRedirectNavigation(denialUrl);
          return;
        }
      } catch {
        // Fall back to home if redirect URI validation or navigation fails.
      }
    }
    navigate('/', { replace: true });
  }

  function finishRelayCeremony() {
    relayCompletionIdRef.current += 1;
    clearDeepLinkSession();
    navigate('/', { replace: true });
  }

  function handleCameraSwitch() {
    if (cameras.length < 2) return;
    const currentIdx = cameras.findIndex((c) => c.id === selectedCamera);
    const nextIdx = (currentIdx + 1) % cameras.length;
    const nextCamera = cameras[nextIdx];
    scannerRef.current?.setCamera(nextCamera.id);
    setSelectedCamera(nextCamera.id);
  }

  async function toggleFlash() {
    await scannerRef.current?.toggleFlash();
    setFlashOn(scannerRef.current?.isFlashOn() ?? false);
  }

  // Relay requests carry no transport-verified origin: everything about the
  // requester is self-reported except the signing client DID.
  const requesterLabel = connectionRequest?.clientDid
    ? truncateDid(connectionRequest.clientDid)
    : 'Unknown requester';
  // Everything about a relay requester is self-reported; its name is shown
  // only after removing anything that could pass for wallet UI.
  const displayAppName = sanitizeDisplayText(connectionRequest?.appName) || undefined;
  const requesterTitle = displayAppName ?? 'Unknown app';
  const reportedOrigin = sanitizeDisplayText(connectionRequest?.clientMetadata?.origin, 120) || undefined;
  // Access sections name the requester the way the header does (never the
  // ephemeral client DID), for both new connections and renewals.
  const accessRequesterLabel = displayAppName ?? 'this app';
  const hasDataAccess = permissionRequests.some((permission) => permission.permissionScopes.length > 0);
  const requestSummary = authenticationOnly
    ? 'is asking you to sign in with your profile'
    : isRefresh
      ? refreshRequestSummary(refreshSplit, { moduleSetupStatuses, installedModuleDefinitions })
      : hasDataAccess ? 'wants to connect to your profile' : 'wants to connect';

  const isVerifiedHttpsRedirect =
    isRedirectReply && redirectOriginVerified && Boolean(redirectTargetOrigin?.startsWith('https://'));
  const isVerifiedLocalRedirect = isRedirectReply && redirectOriginVerified && !isVerifiedHttpsRedirect;
  const requesterTrust = isVerifiedHttpsRedirect
    ? {
      iconOrigin : redirectTargetOrigin,
      trust      : 'verified-origin' as const,
      trustLabel : 'Returns to verified app',
      trustTitle : redirectOriginDisplay
        ? `${redirectOriginDisplay} confirmed via /.well-known/enbox-app that it accepts ${authenticationOnly ? 'Enbox sign-in returns' : 'Enbox connection returns'} at this address. The app name is self-reported.`
        : undefined,
    }
    : isVerifiedLocalRedirect
      ? {
        iconOrigin : undefined,
        trust      : 'local-origin' as const,
        trustLabel : 'Local development',
        trustTitle : undefined,
      }
      : {
        iconOrigin : undefined,
        trust      : 'reported' as const,
        trustLabel : isRedirectReply ? 'Unverified return target' : 'Unverified app',
        trustTitle : undefined,
      };

  // ── Render ───────────────────────────────────────────────────────

  // On phones the live viewfinder is the page: it fills whatever height is
  // left (in the shell, from under the app bar to the tab bar), so its
  // controls are always on screen.
  const viewfinderFills = phase === 'scanning' && !cameraError;

  return (
    // In the shell, the negative margins cancel the content gutter so the
    // camera can go full-bleed. Standalone (the bare ceremony layout) has
    // no gutter to cancel — the page is a flex column filling the screen.
    <div
      className={cn(
        standalone ? 'flex flex-1 flex-col' : '-mx-[var(--content-gutter)] -mt-6 lg:mx-0 lg:mt-0',
        // In the shell, also cancel its bottom padding so the camera meets the tab bar.
        viewfinderFills && !standalone && '-mb-10 flex flex-1 flex-col lg:mb-0 lg:block lg:flex-none',
      )}
    >
      {/* ─── Scanning phase ─────────────────────────────────────── */}
      {phase === 'scanning' && (
        <div className={cn('animate-[fadeIn_0.3s_ease-out]', viewfinderFills && 'flex flex-1 flex-col lg:block')}>
          {cameraError ? (
            <div className="mx-auto flex max-w-md flex-col items-center gap-4 px-6 py-16 text-center">
              <span className="surface-card flex size-16 items-center justify-center rounded-[20px] border border-border-default bg-surface-2 text-text-secondary">
                <CameraOff className="size-7" aria-hidden="true" />
              </span>
              <div className="space-y-2">
                <h1 className="text-2xl font-semibold tracking-tight text-text-primary">Connect an app</h1>
                <p className="text-[15px] leading-relaxed text-text-secondary">
                  When an app offers to connect with Enbox, it shows a QR code. Scan it to choose
                  which profile to use and what the app can access.
                </p>
              </div>
              <p className="text-sm leading-relaxed text-text-tertiary">
                {cameraError === 'none'
                  ? 'No camera found on this device. Upload a screenshot or photo of the code instead.'
                  : 'Couldn’t start the camera. Allow camera access in your browser, or upload an image of the code instead.'}
              </p>
              <Button onClick={() => fileInputRef.current?.click()}>
                <ImageUp className="h-4 w-4" aria-hidden="true" />
                Upload QR code image
              </Button>
            </div>
          ) : (
            <div className="flex flex-1 flex-col items-center">
              {/* Desktop gets a title like every other page; on phones the
                  camera is the page. */}
              <div className="mb-7 hidden w-full lg:block">
                <h1 className="text-[2rem] font-semibold leading-10 tracking-[-0.025em] text-text-primary">Connect an app</h1>
                <p className="mt-1.5 max-w-xl text-[15px] leading-relaxed text-text-tertiary">
                  Scan the QR code an app shows you to choose which profile it gets and what it can access.
                </p>
              </div>

              {/* Camera viewfinder: full-bleed on phones, a framed stage on desktop.
                  Clipped, so the dimming around the target never spills onto the page. */}
              <div
                className="relative min-h-[22rem] w-full flex-1 overflow-hidden bg-black lg:min-h-[min(70vh,40rem)] lg:flex-none lg:rounded-3xl lg:border lg:border-border-default lg:shadow-raised"
              >
                <video
                  ref={videoRef}
                  playsInline
                  muted
                  className="absolute inset-0 h-full w-full object-cover"
                />

                {/* Loading state */}
                {!cameraReady && (
                  <div className="absolute inset-0 z-20 flex items-center justify-center">
                    <Loader message="Starting camera..." />
                  </div>
                )}

                {/* Scan target: dimmed surround, corner brackets, a sweeping line. */}
                <div className="pointer-events-none absolute inset-0 z-10" aria-hidden="true">
                  <div className="absolute left-1/2 top-1/2 size-56 -translate-x-1/2 -translate-y-1/2 rounded-[1.75rem] shadow-[0_0_0_9999px_rgba(0,0,0,0.5)]">
                    <span className="absolute -left-0.5 -top-0.5 size-9 rounded-tl-[1.75rem] border-l-[3px] border-t-[3px] border-white" />
                    <span className="absolute -right-0.5 -top-0.5 size-9 rounded-tr-[1.75rem] border-r-[3px] border-t-[3px] border-white" />
                    <span className="absolute -bottom-0.5 -left-0.5 size-9 rounded-bl-[1.75rem] border-b-[3px] border-l-[3px] border-white" />
                    <span className="absolute -bottom-0.5 -right-0.5 size-9 rounded-br-[1.75rem] border-b-[3px] border-r-[3px] border-white" />
                    {cameraReady && (
                      <span className="absolute inset-x-4 top-4 h-0.5 rounded-full bg-accent shadow-[0_0_16px_2px_rgba(var(--accent-rgb),0.8)] [--scan-travel:11.875rem] animate-[scan-sweep_2.6s_ease-in-out_infinite]" />
                    )}
                  </div>
                </div>

                {/* Instruction, riding the top of the stage */}
                <div className="pointer-events-none absolute inset-x-0 top-5 z-20 flex justify-center px-4">
                  <span className="inline-flex items-center rounded-full bg-black/55 px-4 py-2 text-sm font-medium text-white ring-1 ring-inset ring-white/15 backdrop-blur-md">
                    Scan the QR code shown by the app
                  </span>
                </div>

                {/* Floating camera controls: flash, the image fallback, camera switch. */}
                <div
                  data-testid="scanner-controls"
                  className="absolute inset-x-4 bottom-5 z-20 grid grid-cols-[2.75rem_1fr_2.75rem] items-center gap-3"
                >
                  <button
                    type="button"
                    disabled={!hasFlash}
                    onClick={toggleFlash}
                    className="flex min-h-[44px] min-w-[44px] items-center justify-center rounded-full bg-black/55 text-white ring-1 ring-inset ring-white/15 backdrop-blur-md transition-colors hover:bg-black/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white disabled:opacity-40"
                    aria-label="Toggle flash"
                  >
                    {flashOn ? <Zap className="h-5 w-5" /> : <ZapOff className="h-5 w-5" />}
                  </button>

                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    className="inline-flex min-h-[44px] items-center gap-2 justify-self-center rounded-full bg-black/55 px-4 text-sm font-medium text-white ring-1 ring-inset ring-white/15 backdrop-blur-md transition-colors hover:bg-black/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
                  >
                    <ImageUp className="size-4 shrink-0" aria-hidden="true" />
                    Scan from image
                  </button>

                  {cameras.length > 1 && (
                    <button
                      type="button"
                      onClick={handleCameraSwitch}
                      className="flex min-h-[44px] min-w-[44px] items-center justify-center rounded-full bg-black/55 text-white ring-1 ring-inset ring-white/15 backdrop-blur-md transition-colors hover:bg-black/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
                      aria-label="Switch camera"
                    >
                      <SwitchCamera className="h-5 w-5" />
                    </button>
                  )}
                </div>
              </div>
            </div>
          )}

          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            onChange={handleFileUpload}
            hidden
          />
        </div>
      )}

      {/* ─── Loading phase (deep link) ──────────────────────────── */}
      {/* Transient states center in the available viewport (with a small
          upward bias for the header) instead of hugging the top. */}
      {phase === 'loading' && (
        <div className={`animate-[fadeIn_0.3s_ease-out] px-6 lg:px-0 flex flex-col justify-center ${standalone ? 'flex-1 pb-24' : 'min-h-[55vh]'}`}>
          <Loader message="Fetching connection request..." />
        </div>
      )}

      {/* ─── Authorizing phase ──────────────────────────────────── */}
      {phase === 'authorizing' && (
        <div className={`animate-[fadeIn_0.3s_ease-out] px-6 lg:px-0 flex flex-col justify-center ${standalone ? 'flex-1 pb-24' : 'min-h-[55vh]'}`}>
          <Loader
            message={statusMessage}
            detail={statusMessage === POW_REGISTRATION_STATUS
              ? POW_PROGRESS_DETAIL
              : slowAuthHint ? SLOW_APPROVAL_HINT : undefined}
            action={statusMessage === POW_REGISTRATION_STATUS ? (
              <Button variant="secondary" size="sm" onClick={handleCancelOnboarding}>
                Cancel
              </Button>
            ) : undefined}
          />
        </div>
      )}

      {/* ─── Error phase ────────────────────────────────────────── */}
      {phase === 'error' && (
        <div className={`animate-[fadeIn_0.3s_ease-out] px-6 py-8 lg:px-0 space-y-4 max-w-lg mx-auto w-full ${standalone ? 'flex-1 flex flex-col justify-center pb-24' : ''}`}>
          <ErrorAlert message={errorMessage} />
          {storageLeaseWarning && (
            <ConsentNotice tone="warning" role="status">
              {storageLeaseWarning}
            </ConsentNotice>
          )}
          {isRedirectReply || failedReplyMode === 'redirect' || standalone ? (
            <Button
              variant="secondary"
              className="w-full min-h-[44px]"
              onClick={finishRelayCeremony}
            >
              Done
            </Button>
          ) : (
            <div className="flex gap-3">
              {isDeepLinkCeremony && (
                <Button
                  variant="secondary"
                  className="min-w-0 flex-1 min-h-[44px]"
                  onClick={finishRelayCeremony}
                >
                  Done
                </Button>
              )}
              <Button
                variant="secondary"
                className="min-w-0 flex-1 min-h-[44px]"
                onClick={resetCeremonyForRetry}
              >
                Try Again
              </Button>
            </div>
          )}
        </div>
      )}

      {/* ─── Refresh lookup / unavailable states ────────────────── */}
      {phase === 'request' && connectionRequest && isRefresh && refreshLookupPending && (
        <div className={`animate-[fadeIn_0.3s_ease-out] px-6 lg:px-0 flex flex-col justify-center ${standalone ? 'flex-1 pb-24' : 'min-h-[55vh]'}`}>
          <Loader message="Checking the previous connection..." />
        </div>
      )}

      {phase === 'request' && connectionRequest && refreshUnavailable && (
        <div className={`animate-[fadeIn_0.3s_ease-out] px-6 py-8 lg:px-0 max-w-lg mx-auto w-full flex flex-col gap-6 ${standalone ? 'flex-1 justify-center pb-24' : ''}`}>
          <RefreshUnavailableDisplay
            appName={displayAppName ?? 'This app'}
            detection={refreshDetection}
            lookupError={refreshLookupError}
            ownerSupported={refreshOwnerOption !== undefined}
          />
          <Button
            variant="secondary"
            className="w-full min-h-[44px]"
            onClick={handleDeny}
          >
            Close
          </Button>
        </div>
      )}

      {/* ─── Request phase ──────────────────────────────────────── */}
      {/* The consent content scrolls; the decision stays in a sticky bar at
          the bottom so it is always one thumb-reach away. */}
      {phase === 'request' && connectionRequest && !refreshUnavailable && !(isRefresh && refreshLookupPending) && (
        <div className={`flex flex-col animate-[fadeIn_0.3s_ease-out] ${standalone ? 'flex-1' : ''}`}>
          <div className={`mx-auto w-full max-w-lg space-y-6 px-5 pt-6 pb-6 sm:px-6 lg:px-0 ${standalone ? 'flex-1' : ''}`}>
            <ConsentRequester
              title={requesterTitle}
              titleHint={connectionRequest.clientDid}
              identifier={isRedirectReply ? redirectOriginDisplay : undefined}
              iconOrigin={requesterTrust.iconOrigin}
              seed={redirectTargetOrigin ?? connectionRequest.clientMetadata?.origin ?? connectionRequest.appName ?? connectionRequest.clientDid}
              trust={requesterTrust.trust}
              trustLabel={requesterTrust.trustLabel}
              trustTitle={requesterTrust.trustTitle}
              details={(
                <p className="break-all">
                  {!isRedirectReply && reportedOrigin && (
                    <>Says it&apos;s <span className="font-mono">{reportedOrigin}</span> · </>
                  )}
                  Signed by <span className="font-mono" title={connectionRequest.clientDid}>{requesterLabel}</span>
                </p>
              )}
              summary={requestSummary}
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
                permissions={connectionRequest.permissionRequests}
                detection={refreshDetection}
                lookupPending={refreshLookupPending}
                lookupError={refreshLookupError}
                ownerLabel={refreshOwnerOption?.label}
                ownerSupported={refreshOwnerOption !== undefined}
                moduleSetupStatuses={moduleSetupStatuses}
                installedModuleDefinitions={installedModuleDefinitions}
                requesterLabel={accessRequesterLabel}
                sessionDurationSeconds={sessionDurationSeconds}
                requestedSessionTtlSeconds={connectionRequest.requestedSessionTtlSeconds}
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
                        We&apos;ll set up your wallet and a fresh profile on this phone, then
                        connect it to {displayAppName ?? 'the app'}. You can
                        customise your profile any time.
                      </ConsentOnboardingIntro>
                    ) : (
                      <ConsentNotice tone="warning">
                        No profiles here yet. Finish setting up your profile below to connect to {displayAppName ?? 'the app'}.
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
                        starterStorageSummary={activeRemoteStarter?.summary}
                        appLabel={displayAppName ?? 'app'}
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
                      id="app-connect-identity"
                      heading={authenticationOnly ? 'Sign in as' : 'Approve as'}
                      options={identityOptions}
                      value={nonRefreshApprovalDid}
                      disabled={expectedAuthenticationDid !== undefined}
                      onChange={setSelectedDid}
                    />
                    {hasExistingUnlockedWallet && activeRemoteStarter && (
                      <div className="rounded-2xl border border-border-default bg-surface-1 p-3.5 text-left">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-semibold text-text-primary">
                            Cloud storage ready to add
                          </span>
                          <Badge tone="success" icon={<Check />}>
                            {activeRemoteStarter.summary.shortBadge}
                          </Badge>
                        </div>
                        <p className="mt-1 text-xs leading-relaxed text-text-tertiary">
                          {activeRemoteStarter.summary.detailSummary} — will be imported and applied when you approve.
                        </p>
                      </div>
                    )}
                  </div>
                ) : !needsOnboarding && (identities?.length ?? 0) === 0 ? (
                  <ConsentNotice tone="warning">
                    No profiles here yet. Create a profile first, then try again.
                  </ConsentNotice>
                ) : (
                  <ConsentNotice tone="warning">
                    None of your profiles are supported by this app&apos;s request.
                  </ConsentNotice>
                )}

                {!authenticationOnly && (
                  <PermissionDisplay
                    permissions={connectionRequest.permissionRequests}
                    moduleSetupStatuses={moduleSetupStatuses}
                    installedModuleDefinitions={installedModuleDefinitions}
                    requesterLabel={accessRequesterLabel}
                    sessionDurationSeconds={sessionDurationSeconds}
                    requestedSessionTtlSeconds={connectionRequest.requestedSessionTtlSeconds}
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
                    handleApproveAction();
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

          {/* The PIN card stays in flow (its autofocus pulls it into view). */}
          {onboardingSupported && onboardStep !== 'idle' ? (
            <div className="mx-auto w-full max-w-lg px-5 pb-[calc(1.5rem+env(safe-area-inset-bottom,0px))] sm:px-6 lg:px-0">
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
              className="px-5 sm:px-6"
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
                      : handleApproveAction()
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
                const manualInviteRequired = blindEndpoints.length > 0 && setupNeedsExternalFunding && !activeRemoteStarter;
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
                    ? `New here? This sets up a wallet and profile on this phone, then connects it to ${displayAppName ?? 'the app'}.`
                    : `Finish setting up a profile on this phone, then connect it to ${displayAppName ?? 'the app'}.`,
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

      {/* ─── SAS verification phase ─────────────────────────────── */}
      {phase === 'verify' && connectionRequest && (
        <div className={`animate-[fadeIn_0.3s_ease-out] px-5 py-8 sm:px-6 lg:px-0 max-w-lg mx-auto w-full ${standalone ? 'flex-1 flex flex-col justify-center pb-24' : ''}`}>
          {verificationHandshake ? (
            <VerificationEmojiGrid
              key={verificationHandshake.walletEpk.x}
              grid={verificationHandshake.grid}
              appName={displayAppName}
              authenticationOnly={authenticationOnly}
              onConfirm={handleVerifySelection}
              onCancel={handleDeny}
            />
          ) : handshakeError ? (
            <div className="space-y-4">
              <ErrorAlert message={handshakeError} />
              <div className="flex gap-3">
                <Button
                  variant="secondary"
                  className="min-w-0 flex-1 min-h-[44px]"
                  onClick={handleDeny}
                >
                  Cancel
                </Button>
                <Button
                  className="min-w-0 flex-[2] min-h-[44px]"
                  onClick={() => {
                    setHandshakeError(null);
                    setHandshakeRetryKey((key) => key + 1);
                  }}
                >
                  Retry verification
                </Button>
              </div>
            </div>
          ) : (
            <div className="space-y-4 py-12">
              <Loader message="Preparing verification..." />
              <div className="flex justify-center">
                <Button
                  variant="secondary"
                  className="min-h-[44px] min-w-[140px]"
                  onClick={handleDeny}
                >
                  Cancel
                </Button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* ─── Confirmed phase ──────────────────────────────────── */}
      {phase === 'connected' && (
        <div className={`mx-auto w-full max-w-lg px-6 lg:px-0 animate-[fadeIn_0.3s_ease-out] ${standalone ? 'flex flex-1 flex-col pb-24' : ''}`}>
          {storageLeaseWarning && (
            <div className="pt-6">
              <ConsentNotice tone="warning" role="status">
                {storageLeaseWarning}
              </ConsentNotice>
            </div>
          )}
          <ConsentOutcome
            tone="success"
            icon={<Check />}
            title={authenticationOnly ? 'Signed in!' : 'Connected!'}
            message={
              redirectReturnUrl
                ? (storageLeaseWarning
                  ? `You can return to ${displayAppName ?? redirectOriginDisplay ?? 'the app'} now, or open Settings → Storage in Enbox Wallet to finish applying storage.`
                  : `Returning to ${displayAppName ?? redirectOriginDisplay ?? 'the app'}...`)
                : relayConfirmed
                  ? 'The requesting application confirmed the connection.'
                  : `You can return to ${displayAppName ?? 'the app'} now.`
            }
            action={redirectReturnUrl ? (
              <div className="w-full space-y-2.5">
                {redirectReturnError && (
                  <p className="text-center text-sm text-error" role="alert">
                    {redirectReturnError}
                  </p>
                )}
                <Button
                  className="w-full"
                  onClick={() => {
                    try {
                      setRedirectReturnError(null);
                      performRedirectNavigation(redirectReturnUrl);
                    } catch {
                      setRedirectReturnError(
                        `Could not open ${redirectOriginDisplay ?? 'the app'} automatically. Switch back to the app tab or tap Done.`,
                      );
                    }
                  }}
                >
                  Return to {displayAppName ?? redirectOriginDisplay ?? 'the app'}
                </Button>
                <Button
                  variant="secondary"
                  className="w-full"
                  onClick={finishRelayCeremony}
                >
                  Done
                </Button>
              </div>
            ) : (
              <Button className="w-full" onClick={finishRelayCeremony}>
                Done
              </Button>
            )}
          />
        </div>
      )}

    </div>
  );
}
