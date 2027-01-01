import { useState, useEffect, useMemo, useRef, type FormEvent } from 'react';
import { useParams, useNavigate, Link } from 'react-router';
import { useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, RefreshCw, UserX } from 'lucide-react';
import { toast } from 'sonner';

import { useIdentities } from '@/enbox/hooks/use-identities';
import { useProfile } from '@/enbox/hooks/use-profile';
import { useDwnEndpoints } from '@/enbox/hooks/use-dwn-endpoints';
import { useBlobUrl } from '@/enbox/hooks/use-blob-url';
import { useUpdateIdentityProfile, useUpdateDwnEndpoints } from '@/enbox/hooks/use-identity-mutations';
import { queryKeys } from '@/enbox/queries/query-keys';
import { reconcileIdentitySync } from '@/enbox/identity-sync';
import { useAuthStore } from '@/stores/auth-store';
import { useTermsRepairStore } from '@/stores/terms-repair-store';
import {
  getReusablePendingRegistrationEndpoints,
  getVaultSummary,
  type BlindTokenVaultSummary,
} from '@/enbox/blind-token-vault';
import {
  checkBlindTokenTenantStatus,
  createRegistrationAbortError,
  ensureRegistrationForDids,
  formatUnknownQuotaError,
  isRegistrationCancelledError,
  POW_REGISTRATION_STATUS,
  throwIfRegistrationAborted,
  type BlindTokenTenantQuotaStatus,
} from '@/enbox/registration';
import { type InvitePreview, preferredStorageUnitForDid } from '@/lib/blind-tokens';
import { evaluateStorageTokenNeeds, formatEndpointHost, hasEnboxCloudEndpoint } from '@/lib/dwn-gate';
import { type GateSnapshot, useDwnEndpointGates } from '@/hooks/use-dwn-endpoint-gates';
import { POW_PROGRESS_DETAIL } from '@/features/connect/connect-progress';
import { claimInviteForMissingEndpoints } from '@/features/connect/starter-storage-handoff';

import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Input } from '@/components/ui/Input';
import { Textarea } from '@/components/ui/Textarea';
import { DwnEndpointEditor } from '@/components/ui/DwnEndpointEditor';
import { TermsOfServiceBox } from '@/components/ui/TermsOfServiceBox';
import { StarterStorageInviteBox } from '@/components/connect/StarterStorageInviteBox';
import { AvatarUpload } from '@/components/ui/AvatarUpload';
import { BannerUpload } from '@/components/ui/BannerUpload';
import { Loader } from '@/components/ui/Loader';
import { PageHeader } from '@/components/ui/PageHeader';

export default function EditIdentityPage() {
  const { did: rawDid } = useParams<{ did: string }>();
  const did = rawDid ? decodeURIComponent(rawDid) : '';

  return <EditIdentityForm key={did} did={did} />;
}

function EditIdentityForm({ did }: { did: string }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const agent = useAuthStore((s) => s.agent);

  const { data: identities, isLoading: identitiesLoading } = useIdentities();
  const { data: profile, isLoading: profileLoading } = useProfile(did);
  const { data: currentEndpoints, isLoading: endpointsLoading } = useDwnEndpoints(did);
  const updateProfile = useUpdateIdentityProfile();
  const updateEndpoints = useUpdateDwnEndpoints();
  const detailsPath = `/identity/${encodeURIComponent(did)}`;

  const identity = useMemo(
    () => identities?.find((id: any) => id.did.uri === did),
    [identities, did],
  );

  // Nullable draft overrides: untouched fields stay live-hydrated as profile
  // sync completes, while edited fields are never clobbered by background
  // refetches. Switching DIDs remounts this form via `key={did}`.
  const [personaDraft, setPersonaDraft] = useState<string | null>(null);
  const [personaError, setPersonaError] = useState<string | undefined>(undefined);
  const [displayNameDraft, setDisplayNameDraft] = useState<string | null>(null);
  const [taglineDraft, setTaglineDraft] = useState<string | null>(null);
  const [bioDraft, setBioDraft] = useState<string | null>(null);
  const [dwnEndpointsDraft, setDwnEndpointsDraft] = useState<string[] | null>(null);
  const [vaultSummary, setVaultSummary] = useState<BlindTokenVaultSummary | null>(null);
  const [reusablePendingEndpoints, setReusablePendingEndpoints] = useState<Set<string>>(() => new Set());
  const [quotaByEndpoint, setQuotaByEndpoint] = useState<Record<string, BlindTokenTenantQuotaStatus>>({});
  const [inviteCode, setInviteCode] = useState('');
  const [invitePreview, setInvitePreview] = useState<InvitePreview | null>(null);
  const [savingEndpoints, setSavingEndpoints] = useState(false);
  const [registering, setRegistering] = useState(false);
  const [registrationStatus, setRegistrationStatus] = useState<string | null>(null);
  const registrationAbortRef = useRef<AbortController | null>(null);
  const [endpointError, setEndpointError] = useState<string | null>(null);

  useEffect(() => () => {
    registrationAbortRef.current?.abort(createRegistrationAbortError());
  }, []);

  const serverPersona = identity?.metadata?.name ?? '';
  const serverDisplayName = profile?.displayName ?? '';
  const serverTagline = profile?.tagline ?? '';
  const serverBio = profile?.bio ?? '';
  const serverEndpoints = useMemo(() => currentEndpoints ?? [], [currentEndpoints]);

  const persona = personaDraft ?? serverPersona;
  const displayName = displayNameDraft ?? serverDisplayName;
  const tagline = taglineDraft ?? serverTagline;
  const bio = bioDraft ?? serverBio;
  const dwnEndpoints = dwnEndpointsDraft ?? serverEndpoints;
  const endpointsChanged = JSON.stringify(dwnEndpoints) !== JSON.stringify(serverEndpoints);
  const isBusy = updateProfile.isPending || updateEndpoints.isPending || savingEndpoints || registering;

  const gates = useDwnEndpointGates(dwnEndpoints);
  const blindEndpointsKey = gates.blindEndpoints.join('|');

  const checkQuotas = (eps: readonly string[], descriptors: typeof gates.blindDescriptors) =>
    Promise.all(eps.map(async (ep) => [
      ep,
      descriptors[ep] && agent
        ? await checkBlindTokenTenantStatus({ agent, endpoint: ep, did, descriptor: descriptors[ep]! })
        : ({ state: 'unknown', error: new Error('Missing blindToken metadata.') } as BlindTokenTenantQuotaStatus),
    ] as const));

  useEffect(() => {
    if (!agent || gates.blindEndpoints.length === 0) { setQuotaByEndpoint({}); setReusablePendingEndpoints(new Set()); return; }
    let cancelled = false;
    void Promise.all([
      getVaultSummary(agent).catch(() => null),
      getReusablePendingRegistrationEndpoints(agent, did),
      checkQuotas(gates.blindEndpoints, gates.blindDescriptors),
    ]).then(([summary, reusable, statuses]) => {
      if (!cancelled) {
        setVaultSummary(summary);
        setReusablePendingEndpoints(reusable);
        setQuotaByEndpoint(Object.fromEntries(statuses));
      }
    });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agent, did, blindEndpointsKey]);

  const unregisteredBlindEndpoints = useMemo(
    () => gates.blindEndpoints.filter((ep) => quotaByEndpoint[ep]?.state === 'unregistered' && !reusablePendingEndpoints.has(ep)),
    [gates.blindEndpoints, quotaByEndpoint, reusablePendingEndpoints],
  );
  const lowStorageEndpoints = useMemo(() => gates.blindEndpoints.filter((ep) => { const s = quotaByEndpoint[ep]; return s?.state === 'registered' && s.lowStorage; }), [gates.blindEndpoints, quotaByEndpoint]);
  const storageNeeds = useMemo(
    () => evaluateStorageTokenNeeds(unregisteredBlindEndpoints, gates.blindDescriptors, vaultSummary, {
      requiredUnit: preferredStorageUnitForDid(did, agent?.agentDid?.uri),
    }),
    [unregisteredBlindEndpoints, gates.blindDescriptors, vaultSummary, did, agent?.agentDid?.uri],
  );
  const storageBlock = storageNeeds.incompatibleMintMessage;

  // Avatar state
  const [avatarFile, setAvatarFile] = useState<File | null>(null);
  const [avatarChanged, setAvatarChanged] = useState(false);

  // Hero/banner state
  const [heroFile, setHeroFile] = useState<File | null>(null);
  const [heroChanged, setHeroChanged] = useState(false);
  const avatarFileUrl = useBlobUrl(avatarFile);
  const heroFileUrl = useBlobUrl(heroFile);
  const avatarPreview = avatarChanged ? avatarFileUrl : profile?.avatarUrl;
  const heroPreview = heroChanged ? heroFileUrl : profile?.heroUrl;

  // Track whether the form has unsaved changes
  const isDirty = useMemo(() => {
    if (!profile) return false;
    return (
      displayName !== serverDisplayName ||
      persona !== serverPersona ||
      tagline !== serverTagline ||
      bio !== serverBio ||
      avatarChanged ||
      heroChanged ||
      JSON.stringify(dwnEndpoints) !== JSON.stringify(serverEndpoints)
    );
  }, [
    displayName,
    serverDisplayName,
    persona,
    serverPersona,
    tagline,
    serverTagline,
    bio,
    serverBio,
    avatarChanged,
    heroChanged,
    dwnEndpoints,
    serverEndpoints,
    profile,
  ]);

  // Warn on browser back / tab close / URL navigation
  useEffect(() => {
    if (!isDirty) return;
    const handler = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [isDirty]);

  function handleAvatarUpload(file: File) {
    setAvatarFile(file);
    setAvatarChanged(true);
  }

  function handleHeroUpload(file: File) {
    setHeroFile(file);
    setHeroChanged(true);
  }

  function handleHeroClear() {
    setHeroFile(null);
    setHeroChanged(true);
  }

  function refreshVaultAndPendingState(
    blindEndpoints: readonly string[] = gates.blindEndpoints,
    blindDescriptors: typeof gates.blindDescriptors = gates.blindDescriptors,
  ) {
    if (!agent) return;
    void Promise.all([
      getVaultSummary(agent).catch(() => null),
      getReusablePendingRegistrationEndpoints(agent, did),
      blindEndpoints.length > 0
        ? checkQuotas(blindEndpoints, blindDescriptors)
        : Promise.resolve(null),
    ]).then(([summary, reusable, statuses]) => {
      setVaultSummary(summary);
      setReusablePendingEndpoints(reusable);
      if (statuses) setQuotaByEndpoint(Object.fromEntries(statuses));
    });
  }

  async function ensureStorageFundingForSubmit(snapshot: GateSnapshot): Promise<boolean> {
    if (snapshot.blindEndpoints.length === 0 || !agent) return true;
    const [reusable, statuses] = await Promise.all([
      getReusablePendingRegistrationEndpoints(agent, did),
      checkQuotas(snapshot.blindEndpoints, snapshot.blindDescriptors),
    ]);
    setReusablePendingEndpoints(reusable);
    setQuotaByEndpoint(Object.fromEntries(statuses));
    const blocked = statuses.find(([, s]) => s.state === 'suspended' || s.state === 'unknown');
    if (blocked) {
      const msg = blocked[1].state === 'suspended'
        ? `Account is suspended on ${blocked[0]}. No storage token or invite was spent.`
        : formatUnknownQuotaError(blocked[0], blocked[1].state === 'unknown' ? blocked[1].error : undefined);
      setEndpointError(msg);
      toast.error(msg);
      return false;
    }
    const unregistered = statuses
      .filter(([ep, s]) => s.state === 'unregistered' && !reusable.has(ep))
      .map(([ep]) => ep);
    if (unregistered.length > 0) {
      const funded = await claimInviteForMissingEndpoints({
        agent, blindEndpoints: unregistered, blindDescriptors: snapshot.blindDescriptors,
        inviteCode, cachedPreview: invitePreview, fallbackSummary: vaultSummary,
      });
      setVaultSummary(funded.summary);
      if (funded.claimed) { setInviteCode(''); setInvitePreview(null); }
    }
    return true;
  }

  async function handleFinishRegistration() {
    if (!agent || isBusy || endpointsChanged || serverEndpoints.length === 0) return;

    setEndpointError(null);
    setRegistering(true);
    const abortController = new AbortController();
    registrationAbortRef.current = abortController;
    setRegistrationStatus('Checking server requirements...');

    let verifiedSnapshot: GateSnapshot | undefined;
    try {
      const verified = await gates.verifyForSubmit();
      throwIfRegistrationAborted(abortController.signal);
      if (!verified.ok) {
        setEndpointError(verified.message);
        toast.error(verified.message);
        return;
      }
      const { snapshot } = verified;
      verifiedSnapshot = snapshot;
      if (snapshot.confirmedEndpoints.length === 0) {
        const msg = 'No reachable DWN endpoints configured for this profile.';
        setEndpointError(msg);
        toast.error(msg);
        return;
      }

      const fundedOk = await ensureStorageFundingForSubmit(snapshot);
      throwIfRegistrationAborted(abortController.signal);
      if (!fundedOk) return;

      setRegistrationStatus('Registering with storage server...');
      await ensureRegistrationForDids(agent, snapshot.confirmedEndpoints, [did], {
        ...verified.registrationOptions,
        preferredStorageUnit: preferredStorageUnitForDid(did, agent.agentDid?.uri),
        strictStorageUnit: true,
        signal: abortController.signal,
        onStatus: setRegistrationStatus,
      });

      if (identity && typeof agent.sync?.ensureIdentityOptions === 'function') {
        await reconcileIdentitySync(agent, [identity]).catch(() => {});
      }
      await agent.sync?.refreshIdentityRouting?.(did).catch(() => {});

      const termsRepairStore = useTermsRepairStore.getState();
      for (const endpoint of snapshot.confirmedEndpoints) {
        termsRepairStore.recordRepairSuccess(endpoint, did);
      }

      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.identities.syncStatus(did) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.identities.dwnEndpoints(did) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.identities.profile(did) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.identities.modules(did) }),
      ]);

      toast.success('Server registration complete');
    } catch (err) {
      if (isRegistrationCancelledError(err)) {
        setEndpointError('Server verification cancelled.');
        toast.info('Server verification cancelled.');
        return;
      }
      const msg = err instanceof Error ? err.message : 'Failed to finish server registration';
      setEndpointError(msg);
      toast.error(msg);
    } finally {
      if (registrationAbortRef.current === abortController) {
        registrationAbortRef.current = null;
      }
      setRegistrationStatus(null);
      setRegistering(false);
      refreshVaultAndPendingState(verifiedSnapshot?.blindEndpoints, verifiedSnapshot?.blindDescriptors);
    }
  }

  function handleCancelRegistration() {
    registrationAbortRef.current?.abort(createRegistrationAbortError());
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (isBusy) return;

    const trimmedPersona = persona.trim();
    if (serverPersona !== '' && trimmedPersona === '') {
      setPersonaError('Persona name cannot be empty.');
      return;
    }
    setPersonaError(undefined);

    try {
      // AgentIdentityApi.setMetadataName rejects empty or unchanged names.
      const nextPersona = trimmedPersona && trimmedPersona !== serverPersona
        ? trimmedPersona
        : undefined;
      const profileChanged =
        nextPersona !== undefined ||
        displayName !== serverDisplayName ||
        tagline !== serverTagline ||
        bio !== serverBio ||
        avatarChanged ||
        heroChanged;

      // Skip redundant profile/media writes when only endpoints changed (for
      // example, retrying after profile saved and endpoint publishing failed).
      if (profileChanged || !endpointsChanged) {
        await updateProfile.mutateAsync({
          did,
          ...(nextPersona ? { persona: nextPersona } : {}),
          displayName,
          tagline: tagline || undefined,
          bio: bio || undefined,
          avatar: avatarChanged ? (avatarFile ?? null) : undefined,
          hero: heroChanged ? (heroFile ?? null) : undefined,
        });
        setPersonaDraft(null);
        setDisplayNameDraft(null);
        setTaglineDraft(null);
        setBioDraft(null);
        setAvatarFile(null);
        setAvatarChanged(false);
        setHeroFile(null);
        setHeroChanged(false);
      }

      if (endpointsChanged) {
        setSavingEndpoints(true);
        setEndpointError(null);
        try {
          const verified = await gates.verifyForSubmit();
          if (!verified.ok) { setEndpointError(verified.message); toast.error(verified.message); return; }
          const { snapshot } = verified;
          if (!(await ensureStorageFundingForSubmit(snapshot))) return;
          await updateEndpoints.mutateAsync({ did, endpoints: snapshot.confirmedEndpoints, ...verified.registrationOptions });
        } finally {
          refreshVaultAndPendingState();
          setSavingEndpoints(false);
        }
      }

      toast.success('Profile updated');
      navigate(detailsPath);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to update profile';
      setEndpointError(msg);
      toast.error(msg);
    }
  }

  function confirmDiscardChanges(): boolean {
    if (!isDirty) return true;
    return window.confirm('You have unsaved changes. Discard them and leave?');
  }

  function handleCancel() {
    if (confirmDiscardChanges()) {
      navigate(detailsPath);
    }
  }

  if (identitiesLoading || profileLoading || endpointsLoading) {
    return <Loader message="Loading profile..." />;
  }

  if (!identity && !identitiesLoading) {
    return (
      <div className="flex min-h-[50vh] flex-col items-center justify-center gap-2 text-center">
        <span className="surface-card mb-3 flex size-16 items-center justify-center rounded-[20px] border border-border-default bg-surface-2 text-text-secondary">
          <UserX className="size-7" aria-hidden="true" />
        </span>
        <h1 className="text-2xl font-semibold tracking-tight text-text-primary">Profile not found</h1>
        <p className="mb-4 max-w-sm text-[15px] leading-relaxed text-text-secondary">
          This identity may have been deleted or the DID is invalid.
        </p>
        <Link to="/">
          <Button>Go to profiles</Button>
        </Link>
      </div>
    );
  }

  return (
    <div className="mx-auto w-full max-w-3xl space-y-7">
      <PageHeader
        title="Edit profile"
        description="Update how you appear to apps and people."
        backTo={detailsPath}
        onBack={confirmDiscardChanges}
      />

      <form onSubmit={handleSubmit} className="space-y-8">
        <section aria-label="Profile images">
          <BannerUpload
            src={heroPreview}
            onUpload={handleHeroUpload}
            onClear={handleHeroClear}
            onError={(message) => toast.error(message)}
          />

          {/* Avatar overlapping the banner */}
          <div className="relative z-10 -mt-12 ml-5 sm:ml-7">
            <AvatarUpload
              src={avatarPreview}
              name={displayName}
              onUpload={handleAvatarUpload}
              onError={(message) => toast.error(message)}
              size="xl"
            />
          </div>
        </section>

        <section className="space-y-3">
          <h2 className="eyebrow px-1">Details</h2>
          <Card padding="lg" className="space-y-5">
            <div className="grid gap-5 sm:grid-cols-2">
              <Input
                label="Display name"
                hint="Public. Apps and people see this name."
                value={displayName}
                onChange={(e) => setDisplayNameDraft(e.target.value)}
                placeholder="How others see you"
                required
              />
              <Input
                label="Persona"
                hint="Private. Only you see it, to tell your profiles apart."
                value={persona}
                onChange={(e) => {
                  setPersonaDraft(e.target.value);
                  if (personaError) setPersonaError(undefined);
                }}
                error={personaError}
                placeholder="e.g. Personal, Work, Gaming"
              />
            </div>

            <Input
              label="Tagline"
              value={tagline}
              onChange={(e) => setTaglineDraft(e.target.value)}
              placeholder="A short one-liner about this profile"
            />

            <Textarea
              label="Bio"
              value={bio}
              onChange={(e) => setBioDraft(e.target.value)}
              placeholder="Tell the world a bit more..."
              rows={4}
            />
          </Card>
        </section>

        {/* DWN Endpoints */}
        <section className="space-y-3">
          <h2 className="eyebrow px-1">Advanced</h2>
          <Card padding="lg" className="space-y-4">
            <p className="text-xs leading-relaxed text-text-tertiary">
              Updating endpoints registers this profile on the new nodes and updates its DID document. Existing records are not automatically migrated.
            </p>
            <DwnEndpointEditor endpoints={dwnEndpoints} gateEntries={gates.entries} onRetryEndpoint={gates.retryEndpoint} disabled={isBusy} onChange={(next) => { setDwnEndpointsDraft(next); setEndpointError(null); }} />
            {lowStorageEndpoints.length > 0 && (
              <div role="status" className="flex items-start gap-2.5 rounded-xl border border-warning/30 bg-warning/[0.06] px-3.5 py-2.5 text-xs text-text-secondary">
                <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden="true" />
                <p>Storage is full on <span className="font-mono text-text-primary">{lowStorageEndpoints.map(formatEndpointHost).join(', ')}</span>. Saving keeps this registered node without re-charging; manage storage in Settings -&gt; Storage.</p>
              </div>
            )}
            {(gates.blockingMessage ?? storageBlock) && (
              <p className="text-sm text-error" role="alert">{gates.blockingMessage ?? storageBlock}</p>
            )}
            <TermsOfServiceBox termsEndpoints={gates.termsEndpoints} acceptedHashes={gates.acceptedTerms} disabled={isBusy} onToggle={(ep, hash, acc) => { setEndpointError(null); gates.toggleTerms(ep, hash, acc); }} />
            {!storageBlock && storageNeeds.needsInvite && (
              <StarterStorageInviteBox
                blindEndpointCount={storageNeeds.missingEndpoints.length}
                blindEndpoints={storageNeeds.missingEndpoints}
                blindDescriptors={gates.blindDescriptors}
                hint={`Registering these ${hasEnboxCloudEndpoint(storageNeeds.missingEndpoints) ? 'cloud' : 'DWN'} nodes requires a storage invite for ${storageNeeds.missingEndpoints.length} ${storageNeeds.missingEndpoints.length === 1 ? 'node' : 'nodes'}.`}
                inviteCode={inviteCode}
                onInviteCodeChange={(code) => { setInviteCode(code); setEndpointError(null); }}
                preview={invitePreview}
                onPreviewChange={setInvitePreview}
              />
            )}
            {registering && registrationStatus && (
              <div
                role="status"
                className="flex flex-col gap-2.5 rounded-xl border border-border-default bg-surface-2/70 px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="space-y-0.5">
                  <p className="text-sm font-medium text-text-primary">{registrationStatus}</p>
                  {registrationStatus === POW_REGISTRATION_STATUS && (
                    <p className="text-xs leading-relaxed text-text-tertiary">{POW_PROGRESS_DETAIL}</p>
                  )}
                </div>
                {registrationStatus === POW_REGISTRATION_STATUS && (
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={handleCancelRegistration}
                    className="shrink-0"
                  >
                    Cancel verification
                  </Button>
                )}
              </div>
            )}
            {!endpointsChanged && serverEndpoints.length > 0 && (
              <div className="flex flex-col gap-2 border-t border-border-subtle pt-3 sm:flex-row sm:items-center sm:justify-between">
                <p className="text-xs leading-relaxed text-text-tertiary">
                  Interrupted or missing server registration? Retry registration for this profile&apos;s current endpoints without changing its DID document.
                </p>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  loading={registering}
                  disabled={isBusy || gates.isChecking || gates.hasBlockingIssues || Boolean(storageBlock) || gates.unacceptedTerms}
                  onClick={() => { void handleFinishRegistration(); }}
                  className="shrink-0"
                >
                  <RefreshCw className="size-3.5" aria-hidden="true" />
                  Finish registration
                </Button>
              </div>
            )}
            {endpointError && <p className="text-sm text-error" role="alert">{endpointError}</p>}
          </Card>
        </section>

        <div className="flex flex-col-reverse gap-3 sm:flex-row sm:items-center sm:justify-end">
          <Button type="button" variant="ghost" className="w-full sm:w-auto" onClick={handleCancel}>
            Cancel
          </Button>
          <Button
            type="submit"
            loading={updateProfile.isPending || updateEndpoints.isPending || savingEndpoints}
            disabled={isBusy || (endpointsChanged && (gates.hasBlockingIssues || Boolean(storageBlock) || gates.unacceptedTerms))}
            className="w-full sm:w-auto"
          >
            Save Changes
          </Button>
        </div>
      </form>

    </div>
  );
}
