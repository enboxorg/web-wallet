import { Suspense, useState, useCallback, useEffect, useMemo, useRef } from 'react';
import { Routes, Route, useLocation } from 'react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Toaster, toast } from 'sonner';

import { EnboxAuthProvider } from '@/enbox/provider';
import type { WalletRestoreOptions } from '@/enbox/types';
import { useAuth } from '@/enbox/hooks/use-auth';
import { useIdentities } from '@/enbox/hooks/use-identities';
import { useIdentitySyncReconciliation } from '@/enbox/hooks/use-identity-sync-reconciliation';
import { upsertIdentityInCache, useCreateIdentity } from '@/enbox/hooks/use-identity-mutations';
import { PublishedIdentitySetupError } from '@/enbox/mutations/identity-mutations';
import { useRegistrationRepair } from '@/enbox/hooks/use-registration-repair';
import { useSyncQueryInvalidation } from '@/enbox/hooks/use-sync-query-invalidation';
import { useBackupSeedStore } from '@/stores/backup-seed-store';
import { useAuthStore } from '@/stores/auth-store';
import { queryKeys } from '@/enbox/queries/query-keys';
import {
  autoCreateIdentity,
  clearJustOnboarded,
  consumeJustOnboarded,
  consumePendingRegistrationContext,
  setPendingRegistrationContext,
} from '@/lib/auto-identity';
import {
  applyOnboardingStorageFunding,
  claimInviteForMissingEndpoints,
  detectBlindTokenEndpoints,
  formatIncompleteProfileSetupWarning,
} from '@/features/connect/starter-storage-handoff';
import {
  createRegistrationAbortError,
  isRegistrationCancelledError,
  POW_REGISTRATION_STATUS,
  throwIfRegistrationAborted,
} from '@/enbox/registration';
import { POW_PROGRESS_DETAIL } from '@/features/connect/connect-progress';
import { getVaultSummary, type BlindTokenVaultSummary } from '@/enbox/blind-token-vault';
import type { InvitePreview } from '@/lib/blind-tokens';
import { evaluateStorageTokenNeeds } from '@/lib/dwn-gate';
import { useDwnEndpointGates } from '@/hooks/use-dwn-endpoint-gates';
import { TermsOfServiceBox } from '@/components/ui/TermsOfServiceBox';
import { TermsUpdatePromptDialog } from '@/components/ui/TermsUpdatePromptDialog';
import { StarterStorageInviteBox } from '@/components/connect/StarterStorageInviteBox';
import {
  canUsePasskeyUnlock,
  hasStoredPasskeyCredential,
  unlockWithStoredPasskey,
} from '@/lib/passkeys';

import { describeAuthError } from '@/lib/auth-errors';
import { Loader } from '@/components/ui/Loader';
import { Button } from '@/components/ui/Button';
import { ErrorAlert } from '@/components/ui/ErrorAlert';
import { ErrorBoundary } from '@/components/ui/ErrorBoundary';
import { AppShell } from '@/components/layout/AppShell';
import { AuthLayout } from '@/components/layout/AuthLayout';
import { DragDropOverlay } from '@/components/layout/DragDropOverlay';
import { UnlockScreen } from '@/features/auth/UnlockScreen';
import { WelcomeScreen, type WelcomeSetupRegistrationContext } from '@/features/auth/WelcomeScreen';
import { SetupIdentityStep } from '@/features/auth/SetupIdentityStep';
import { RestoreWalletPage } from '@/features/auth/RestoreWalletPage';
import { sidebarItems, bottomTabItems } from '@/nav-items';
import { routes } from '@/routes';
import DWebConnectPage from '@/features/connect/DWebConnectPage';
import AppConnectPage from '@/features/connect/AppConnectPage';
import { hasActiveConnectDeepLink } from '@/features/connect/connect-deep-link';
import { EnboxLogo } from '@/features/auth/EnboxLogo';
import { ConsentBrandBar } from '@/components/connect/ConsentLayout';

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 30_000,
      retry: 1,
      // Wallet queries read local IndexedDB DWN stores and receive reactive
      // invalidations from useSyncQueryInvalidation and WalletEventBus.
      // Refetching on window focus triggers redundant DWN/permission/DID
      // storms whenever the user returns from a passkey dialog or switches tabs.
      refetchOnWindowFocus: false,
    },
  },
});

/**
 * Shown when the wallet is unlocked but has no identities.
 *
 * Fresh onboarding (the tab just created its vault) crafts the first
 * identity automatically — generated name, avatar, and banner — so the
 * happy path stays at a single tap. Returning users who deleted all
 * their identities get the interactive creation card instead.
 */
function FirstIdentityGate({ onDone }: { onDone: () => void }) {
  const { agent, dwnEndpoints } = useAuth();
  const createIdentity = useCreateIdentity();
  const [isCreating, setIsCreating] = useState(false);
  const [autoMode, setAutoMode] = useState(() => consumeJustOnboarded());
  const [autoStatusMessage, setAutoStatusMessage] = useState('Setting up your profile...');
  const [vaultSummary, setVaultSummary] = useState<BlindTokenVaultSummary | null>(null);
  const [inviteCode, setInviteCode] = useState('');
  const [invitePreview, setInvitePreview] = useState<InvitePreview | null>(null);
  const autoAbortRef = useRef<AbortController | null>(null);
  const onDoneRef = useRef(onDone);
  onDoneRef.current = onDone;
  const dwnEndpointsRef = useRef(dwnEndpoints);
  dwnEndpointsRef.current = dwnEndpoints;
  const dwnEndpointsKey = dwnEndpoints.join('\0');

  const seed = agent?.agentDid?.uri ?? 'default-seed';
  const gates = useDwnEndpointGates(dwnEndpoints, { enabled: !autoMode });

  useEffect(() => {
    if (autoMode || !agent || gates.blindEndpoints.length === 0) return;
    let cancelled = false;
    void getVaultSummary(agent).then((s) => { if (!cancelled) setVaultSummary(s); }).catch(() => { if (!cancelled) setVaultSummary(null); });
    return () => { cancelled = true; };
  }, [autoMode, agent, gates.blindEndpoints.length]);

  const storageNeeds = useMemo(
    () => evaluateStorageTokenNeeds(gates.blindEndpoints, gates.blindDescriptors, vaultSummary),
    [gates.blindEndpoints, gates.blindDescriptors, vaultSummary],
  );

  // Zero-click path: craft the identity silently right after onboarding.
  useEffect(() => {
    if (!autoMode || !agent) return;
    let active = true;
    const abortController = new AbortController();
    autoAbortRef.current = abortController;
    const pendingCtx = consumePendingRegistrationContext();
    const opts = {
      ...(pendingCtx?.serverInfoByEndpoint ? { serverInfoByEndpoint: pendingCtx.serverInfoByEndpoint } : {}),
      ...(pendingCtx?.acceptedTermsHashesByEndpoint ? { acceptedTermsHashesByEndpoint: pendingCtx.acceptedTermsHashesByEndpoint } : {}),
      signal: abortController.signal,
      onStatus: setAutoStatusMessage,
    };
    autoCreateIdentity(agent, dwnEndpointsRef.current, opts)
      .then(() => {
        if (!active) return;
        queryClient.invalidateQueries({ queryKey: queryKeys.identities.all });
        onDoneRef.current();
      })
      .catch((err) => {
        if (!active) return;
        if (err instanceof PublishedIdentitySetupError && err.publishedIdentity) {
          upsertIdentityInCache(queryClient, err.publishedIdentity);
          if (isRegistrationCancelledError(err)) {
            toast.info('Your profile was saved locally, but server verification was cancelled. Open Edit profile and click Finish registration to retry.');
          } else {
            console.warn('Auto identity setup incomplete after publication:', err);
            toast.error(formatIncompleteProfileSetupWarning());
          }
          onDoneRef.current();
          return;
        }
        if (isRegistrationCancelledError(err)) {
          toast.info('Profile setup cancelled — you can create your profile below.');
        } else {
          console.warn('Auto identity creation failed:', err);
          toast.error('We could not set up your profile automatically — create it below.');
        }
        setAutoMode(false);
      })
      .finally(() => {
        if (autoAbortRef.current === abortController) autoAbortRef.current = null;
        if (!active) return;
        clearJustOnboarded();
      });
    return () => {
      active = false;
      abortController.abort(createRegistrationAbortError());
      if (autoAbortRef.current === abortController) autoAbortRef.current = null;
    };
  }, [autoMode, agent, dwnEndpointsKey]);

  const handleCreate = useCallback(
    async (params: { displayName: string; avatar: Blob; hero: Blob }) => {
      setIsCreating(true);
      try {
        const verified = await gates.verifyForSubmit();
        if (!verified.ok) throw new Error(verified.message);
        const { snapshot } = verified;
        if (snapshot.blindEndpoints.length > 0 && agent) {
          const funded = await claimInviteForMissingEndpoints({
            agent, blindEndpoints: snapshot.blindEndpoints, blindDescriptors: snapshot.blindDescriptors,
            inviteCode, cachedPreview: invitePreview, fallbackSummary: vaultSummary,
          });
          setVaultSummary(funded.summary);
          if (funded.claimed) { setInviteCode(''); setInvitePreview(null); }
        }
        await createIdentity.mutateAsync({
          persona: params.displayName, displayName: params.displayName,
          avatar: params.avatar, hero: params.hero,
          dwnEndpoints: snapshot.confirmedEndpoints, ...verified.registrationOptions,
        });
        onDone();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : 'Failed to create profile');
        setIsCreating(false);
      }
    },
    [agent, createIdentity, gates, inviteCode, invitePreview, onDone, vaultSummary],
  );

  if (autoMode) {
    return (
      <Loader
        message={autoStatusMessage}
        detail={autoStatusMessage === POW_REGISTRATION_STATUS ? POW_PROGRESS_DETAIL : undefined}
        action={autoStatusMessage === POW_REGISTRATION_STATUS ? (
          <Button
            variant="secondary"
            size="sm"
            onClick={() => autoAbortRef.current?.abort(createRegistrationAbortError())}
          >
            Cancel
          </Button>
        ) : undefined}
        fullScreen
      />
    );
  }
  const storageBlock = storageNeeds.incompatibleMintMessage;
  const gateAlert = gates.blockingMessage ?? storageBlock;
  const retryableEntries = gates.entries.filter((e) => e.status === 'unreachable');

  return (
    <AuthLayout width="md">
      <div className="flex w-full flex-col items-center gap-4">
        {gateAlert && (
          <div className="flex w-full max-w-sm flex-col items-center gap-2 text-center">
            <p className="text-sm text-error" role="alert">{gateAlert}</p>
            {retryableEntries.length > 0 && (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={isCreating}
                onClick={() => retryableEntries.forEach((e) => gates.retryEndpoint(e.raw))}
              >
                Retry
              </Button>
            )}
          </div>
        )}
        <div className="w-full max-w-sm">
          <TermsOfServiceBox
            termsEndpoints={gates.termsEndpoints}
            acceptedHashes={gates.acceptedTerms}
            disabled={isCreating}
            onToggle={gates.toggleTerms}
          />
        </div>
        {!storageBlock && storageNeeds.needsInvite && (
          <div className="w-full max-w-sm">
            <StarterStorageInviteBox
              blindEndpointCount={storageNeeds.missingEndpoints.length}
              blindEndpoints={storageNeeds.missingEndpoints}
              blindDescriptors={gates.blindDescriptors}
              inviteCode={inviteCode}
              onInviteCodeChange={setInviteCode}
              preview={invitePreview}
              onPreviewChange={setInvitePreview}
            />
          </div>
        )}
        <SetupIdentityStep seed={seed} onCreateIdentity={handleCreate} onSkip={onDone} isLoading={isCreating} />
      </div>
    </AuthLayout>
  );
}

/**
 * Full-wallet background services: local DWN / sync query invalidation,
 * owner identity sync reconciliation, and remote tenant registration repair.
 *
 * Mounted ONLY when rendering the unlocked wallet shell (including first-time
 * identity hydration), never while locked or during transient connect
 * ceremonies (/dweb-connect popups or standalone /connect/app deep links)
 * where background subscriptions and cross-tab sync mutations would contend
 * with approval writes and trigger mid-ceremony permission refetches.
 */
function WalletBackgroundServices({
  identities,
  adoptDwnEndpoints,
}: {
  identities: unknown[] | undefined;
  adoptDwnEndpoints: (endpoints: string[]) => void;
}) {
  useSyncQueryInvalidation(identities, adoptDwnEndpoints);
  useIdentitySyncReconciliation(identities);
  useRegistrationRepair();
  return <TermsUpdatePromptDialog />;
}

/**
 * AuthGate — decides what to render based on auth + identity state.
 *
 * Flow:
 * 1. Not initialized → Loader
 * 2. First time → WelcomeScreen (one-tap passkey setup, PIN fallback) or RestoreWalletPage
 * 3. Returning user, locked → UnlockScreen
 * 4. Unlocked, no identities → FirstIdentityGate (auto after onboarding)
 * 5. Unlocked, has identities → App shell with routes
 */
function AuthGate() {
  const location = useLocation();
  const {
    initialized,
    unlocked,
    firstTime,
    connect,
    unlock,
    lock,
    restore,
    retryInitialization,
    adoptDwnEndpoints,
    error,
    isLoading,
    isLocking,
  } = useAuth();
  const setPhrase = useBackupSeedStore((s) => s.setPhrase);
  const needsBackup = useBackupSeedStore((s) => !!s.phrase);

  // Keyboard shortcut: Cmd/Ctrl+L to lock wallet
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'l') {
        e.preventDefault();
        if (unlocked) lock();
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [unlocked, lock]);

  const [showRestore, setShowRestore] = useState(false);
  const [forgotPin, setForgotPin] = useState(false);
  const [setupFinalizingMessage, setSetupFinalizingMessage] = useState<string | null>(null);
  const setupAbortRef = useRef<AbortController | null>(null);

  useEffect(() => () => {
    setupAbortRef.current?.abort(createRegistrationAbortError());
  }, []);
  // Allow user to skip identity creation and go straight to the app
  const [identitySkipped, setIdentitySkipped] = useState(false);
  const [authUiError, setAuthUiError] = useState<string | null>(null);
  const passkeyConfigured = !unlocked && !firstTime && hasStoredPasskeyCredential();
  const passkeyAvailable = passkeyConfigured && canUsePasskeyUnlock();

  // Latched once a relay approval starts before onboarding. Creating the
  // wallet inside the approval flips `firstTime` (and adds the profile)
  // mid-ceremony, and if the gate re-branched on those store changes it
  // would unmount the approval — killing the in-flight approve and
  // orphaning the single-use request pointer (the exact "create wallet →
  // profile screen → scanner" dead end). Cleared whenever the route leaves
  // /connect/app (deny and Done both navigate home).
  const relayCeremonyActiveRef = useRef(false);
  // Latched when an already-unlocked 0-profile wallet arrives at /connect/app
  // with an active connect deep link so FirstIdentityGate does not intercept
  // AppConnectPage's inline needsProfileSetup + ?st= recovery flow.
  const zeroProfileConnectCeremonyRef = useRef(false);

  // Only query identities when unlocked
  const { data: identities, isLoading: identitiesLoading } = useIdentities();

  // Compute backup-needed badge for nav items (must be before early returns)
  const sidebarWithBadges = useMemo(() =>
    sidebarItems.map(item =>
      item.path === '/settings/backup' ? { ...item, badge: needsBackup } : item
    ), [needsBackup]);

  const bottomTabsWithBadges = useMemo(() =>
    bottomTabItems.map(item =>
      item.path === '/settings' ? { ...item, badge: needsBackup } : item
    ), [needsBackup]);

  const handleSetup = useCallback(
    async (pin: string, dwnEndpoints: string[], inviteCode?: string, registrationContext?: WelcomeSetupRegistrationContext) => {
      setAuthUiError(null);
      const abortController = new AbortController();
      setupAbortRef.current = abortController;
      setSetupFinalizingMessage(inviteCode ? 'Applying storage invite...' : 'Setting up your wallet...');
      try {
        const recoveryPhrase = await connect(pin, dwnEndpoints);
        if (recoveryPhrase) setPhrase(recoveryPhrase);
        throwIfRegistrationAborted(abortController.signal);
        const liveAgent = useAuthStore.getState().agent;
        if (inviteCode && !liveAgent) {
          throw new Error('Wallet was created, but applying your storage invite requires an unlocked agent.');
        }
        if (liveAgent) {
          const blindEndpoints = registrationContext?.blindEndpoints ?? await detectBlindTokenEndpoints(dwnEndpoints, undefined, abortController.signal);
          throwIfRegistrationAborted(abortController.signal);
          const fundingResult = await applyOnboardingStorageFunding({
            agent: liveAgent, dwnEndpoints, blindEndpoints,
            funding: inviteCode ? { source: 'invite', inviteCode } : { source: 'none' },
            ...(registrationContext?.serverInfoByEndpoint ? { serverInfoByEndpoint: registrationContext.serverInfoByEndpoint } : {}),
            ...(registrationContext?.acceptedTermsHashesByEndpoint ? { acceptedTermsHashesByEndpoint: registrationContext.acceptedTermsHashesByEndpoint } : {}),
            signal: abortController.signal,
            onStatus: setSetupFinalizingMessage,
          });
          if (fundingResult?.storageLeaseWarning) {
            toast.warning(fundingResult.storageLeaseWarning);
          }
          setPendingRegistrationContext(registrationContext ?? null);
        } else {
          setPendingRegistrationContext(null);
        }
        return recoveryPhrase;
      } catch (err) {
        if (isRegistrationCancelledError(err)) {
          clearJustOnboarded();
          toast.info('Server verification cancelled.');
        } else if (inviteCode || useAuthStore.getState().agent !== null) {
          toast.error(err instanceof Error ? err.message : (inviteCode ? 'Failed to apply storage invite.' : 'Failed to finish wallet setup.'));
        }
        throw err;
      } finally {
        if (setupAbortRef.current === abortController) setupAbortRef.current = null;
        setSetupFinalizingMessage(null);
      }
    },
    [connect, setPhrase],
  );

  const handleUnlock = useCallback(
    async (pin: string) => {
      setAuthUiError(null);
      await unlock(pin);
    },
    [unlock],
  );

  const handlePasskeyUnlock = useCallback(async (signal: AbortSignal) => {
    setAuthUiError(null);
    try {
      const password = await unlockWithStoredPasskey(signal);
      if (signal.aborted) return;
      await unlock(password);
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') return;
      const message = err instanceof Error ? err.message : 'Passkey unlock failed';
      setAuthUiError(message);
    }
  }, [unlock]);

  const handleFirstIdentityDone = useCallback(() => {
    setIdentitySkipped(true);
  }, []);

  const handleRestore = useCallback(
    async (phrase: string, pin: string, options?: WalletRestoreOptions) => {
      setAuthUiError(null);
      await restore(phrase, pin, options);
      setForgotPin(false);
      setShowRestore(false);
    },
    [restore],
  );

  // Still initialising the AuthManager
  if (!initialized) {
    if (error) {
      return (
        <AuthLayout>
          <div className="flex w-full flex-col gap-6">
            <div className="flex flex-col items-center gap-8 text-center">
              <EnboxLogo />
              <div>
                <h1 className="text-2xl font-semibold tracking-tight text-text-primary">
                  Could not initialise wallet
                </h1>
                <p className="mt-2 text-[15px] leading-relaxed text-text-secondary">
                  The wallet could not finish starting. You can safely try again.
                </p>
              </div>
            </div>
            <ErrorAlert message={error} />
            <Button type="button" onClick={retryInitialization} className="w-full">
              Try again
            </Button>
          </div>
        </AuthLayout>
      );
    }
    return <Loader message="Initialising wallet..." fullScreen />;
  }

  // DWeb Connect renders without the app shell when the wallet is
  // unlocked, or when there is no wallet yet — in which case the page
  // runs one-tap onboarding inline and lands on the connect request.
  // Returning-but-locked users still unlock first (the branch below).
  if (location.pathname === '/dweb-connect' && (unlocked || firstTime)) {
    return (
      <div className="ambient ambient-hero min-h-dvh">
        <Suspense fallback={<Loader message="Loading..." />}>
          <DWebConnectPage />
        </Suspense>
      </div>
    );
  }

  // Relay deep links (QR scans / dapp hand-offs) get the same treatment:
  // a fresh phone that scanned a dapp's code lands directly on the
  // approval screen and can create its wallet inline. Only bypass the
  // shell when a sealed request pointer actually arrived — boot priming
  // claims the URL fragment into a module session before React renders,
  // so the gate checks the session, not the (already scrubbed) fragment.
  // Plain visits to /connect/app keep the normal welcome/unlock flow.
  // Once the ceremony starts it stays latched until the route changes:
  // inline onboarding flips `firstTime` mid-flow and the approval must
  // keep rendering in this exact tree position (no unmount).
  if (location.pathname !== '/connect/app') {
    relayCeremonyActiveRef.current = false;
    zeroProfileConnectCeremonyRef.current = false;
  }
  if (
    location.pathname === '/connect/app'
    && (relayCeremonyActiveRef.current || (firstTime && hasActiveConnectDeepLink()))
  ) {
    relayCeremonyActiveRef.current = true;
    // A proper phone screen: brand pinned on top (stays visible however
    // far the permissions scroll), dynamic-viewport height so the mobile
    // browser chrome never hides the actions, safe-area padding for
    // notches and home indicators.
    return (
      <div className="ambient ambient-hero flex min-h-dvh flex-col">
        <header className="sticky top-0 z-30 border-b border-border-subtle bg-surface-glass pb-3 backdrop-blur-[var(--glass-blur)] backdrop-saturate-[var(--glass-saturate)] pt-[max(1rem,env(safe-area-inset-top))]">
          <ConsentBrandBar />
        </header>
        <main className="flex flex-1 flex-col">
          <Suspense fallback={<Loader message="Loading..." />}>
            <AppConnectPage standalone />
          </Suspense>
        </main>
      </div>
    );
  }

  // Wallet is locked — show setup or unlock screen
  if (!unlocked) {
    if (forgotPin) {
      return (
        <RestoreWalletPage
          onRestore={handleRestore}
          isLoading={isLoading}
          error={describeAuthError(authUiError ?? error)}
          onBack={() => setForgotPin(false)}
          allowEndpointSelection={false}
        />
      );
    }
    if (firstTime) {
      if (showRestore) {
        return (
          <RestoreWalletPage
            onRestore={handleRestore}
            isLoading={isLoading}
            error={describeAuthError(authUiError ?? error)}
            onBack={() => setShowRestore(false)}
          />
        );
      }
      return (
        <WelcomeScreen
          onSetup={handleSetup}
          onSwitchToRestore={() => setShowRestore(true)}
          isLoading={isLoading}
          error={describeAuthError(authUiError ?? error)}
        />
      );
    }
    return (
      <UnlockScreen
        onUnlock={handleUnlock}
        onUnlockWithPasskey={handlePasskeyUnlock}
        onForgotPin={() => setForgotPin(true)}
        error={describeAuthError(authUiError ?? error, passkeyConfigured ? 'passkey' : 'pin')}
        isLoading={isLoading}
        isLocking={isLocking}
        passkeyConfigured={passkeyConfigured}
        passkeyAvailable={passkeyAvailable}
      />
    );
  }

  if (setupFinalizingMessage) {
    return (
      <Loader
        message={setupFinalizingMessage}
        detail={setupFinalizingMessage === POW_REGISTRATION_STATUS ? POW_PROGRESS_DETAIL : undefined}
        action={setupFinalizingMessage === POW_REGISTRATION_STATUS ? (
          <Button
            variant="secondary"
            size="sm"
            onClick={() => setupAbortRef.current?.abort(createRegistrationAbortError())}
          >
            Cancel
          </Button>
        ) : undefined}
        fullScreen
      />
    );
  }

  const mountBackgroundServices = location.pathname !== '/connect/app';

  // Unlocked but still loading identity list — show loader briefly
  if (identitiesLoading) {
    return (
      <>
        {mountBackgroundServices && (
          <WalletBackgroundServices identities={identities} adoptDwnEndpoints={adoptDwnEndpoints} />
        )}
        <Loader message="Loading your profiles..." fullScreen />
      </>
    );
  }

  // Unlocked with no identities — show full-screen identity creation
  // This covers both first-time onboarding AND returning users with
  // no identities (e.g. after deleting all, or after a restore that
  // didn't recover any). When arriving on /connect/app with an active
  // connect deep link (e.g. reload/reconnect after post-connectVault
  // onboarding failure), bypass FirstIdentityGate so AppConnectPage can
  // run its inline profile setup + ?st= storage handoff flow directly.
  const hasIdentities = identities && identities.length > 0;
  const bypassFirstIdentityGateForConnectDeepLink =
    location.pathname === '/connect/app'
    && (zeroProfileConnectCeremonyRef.current || hasActiveConnectDeepLink());
  if (bypassFirstIdentityGateForConnectDeepLink) {
    zeroProfileConnectCeremonyRef.current = true;
  }
  if (!hasIdentities && !identitySkipped && !bypassFirstIdentityGateForConnectDeepLink) {
    return (
      <>
        {mountBackgroundServices && (
          <WalletBackgroundServices identities={identities} adoptDwnEndpoints={adoptDwnEndpoints} />
        )}
        <FirstIdentityGate
          onDone={handleFirstIdentityDone}
        />
      </>
    );
  }

  // Wallet is unlocked with identities — render the app
  return (
    <>
      {mountBackgroundServices && (
        <WalletBackgroundServices identities={identities} adoptDwnEndpoints={adoptDwnEndpoints} />
      )}
      <DragDropOverlay />
      <AppShell sidebarItems={sidebarWithBadges} bottomTabItems={bottomTabsWithBadges}>
        <AnimatedRoutes />
      </AppShell>
    </>
  );
}

/** Renders routes with a fade-in animation on route changes. */
function AnimatedRoutes() {
  const location = useLocation();
  // Use first path segment as key so sub-routes don't re-trigger the animation
  const routeKey = location.pathname.split('/').slice(0, 2).join('/');

  return (
    <Suspense fallback={<Loader message="Loading..." />}>
      {/* A flex column so a page can take the full height of the shell. */}
      <div key={routeKey} className="flex flex-1 flex-col animate-[fadeIn_0.2s_ease-out]">
        <Routes>
          {routes.map((route) => (
            <Route
              key={route.path ?? 'index'}
              index={route.index}
              path={route.path}
              element={route.element}
            />
          ))}
        </Routes>
      </div>
    </Suspense>
  );
}

export default function App() {
  return (
    <ErrorBoundary>
    <QueryClientProvider client={queryClient}>
      <EnboxAuthProvider>
        <AuthGate />
        <Toaster
          position="bottom-right"
          toastOptions={{
            style: {
              background: 'var(--surface-2)',
              backgroundImage: 'var(--sheen)',
              color: 'var(--text-primary)',
              border: '1px solid var(--border-default)',
              borderRadius: 'var(--radius-xl)',
              boxShadow: 'var(--edge-highlight), var(--shadow-pop)',
              fontFamily: 'var(--font-sans)',
            },
          }}
        />
      </EnboxAuthProvider>
    </QueryClientProvider>
    </ErrorBoundary>
  );
}
