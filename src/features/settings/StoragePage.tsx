import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router';
import { Check, HardDrive, RefreshCw, Ticket } from 'lucide-react';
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
  BlindTokenHttpError, checkInviteCode, clearEndpointBlindTokenCache,
  type DwnQuotaResponse, type EndpointBlindTokenInfo, fetchEndpointBlindTokenInfo,
  fetchEndpointQuota, formatStorageGrantsSummary, type InviteCheckResponse,
  normalizeBaseUrl, previewStorageHandoff, type ServerBlindTokenDescriptor,
  type StorageHandoffPreview,
} from '@/lib/blind-tokens';
import {
  type BlindTokenVaultSummary, depositStoredTokensForTargets,
  getReusablePendingRegistrationEndpoints, getVaultSummary, redeemStorageGrant, tokenIdentityKey,
} from '@/enbox/blind-token-vault';
import { ensureRegistrationForDids } from '@/enbox/registration';
import { applyStorageHandoff, formatHandoffBadgeLabel, validateStorageHandoffId } from '@/features/connect/storage-handoff';

interface EndpointStatus { endpoint: string; loading: boolean; error?: string; info?: EndpointBlindTokenInfo; quota?: DwnQuotaResponse; }
interface HandoffState { handoffId: string; loading: boolean; applying?: boolean; preview?: StorageHandoffPreview; error?: string; }

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  const exp = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const scaled = bytes / 1024 ** exp;
  return `${scaled >= 10 || exp === 0 ? scaled.toFixed(0) : scaled.toFixed(1)} ${units[exp]}`;
}

function formatShortDate(iso: string | null | undefined): string {
  if (!iso) return 'Unknown';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

const truncateDid = (did: string) => (did.length <= 28 ? did : `${did.slice(0, 16)}...${did.slice(-8)}`);
const hostOf = (ep: string) => { try { return new URL(ep).host; } catch { return ep; } };

export default function StoragePage() {
  const agent = useAgent();
  const [searchParams, setSearchParams] = useSearchParams();
  const { data: identities, isLoading: identitiesLoading } = useIdentities();

  const [vaultSummary, setVaultSummary] = useState<BlindTokenVaultSummary | null>(null);
  const [retryingPending, setRetryingPending] = useState(false);
  const [inviteCode, setInviteCode] = useState('');
  const [invitePreview, setInvitePreview] = useState<InviteCheckResponse | null>(null);
  const [inviteBusy, setInviteBusy] = useState<'check' | 'redeem' | null>(null);
  const [inviteError, setInviteError] = useState<string | null>(null);

  const handledHandoffTokensRef = useRef<Set<string>>(new Set());
  const [handoffState, setHandoffState] = useState<HandoffState | null>(null);

  const identityOptions = useMemo(() => (identities ?? [])
    .map((id: any) => ({ value: String(id?.did?.uri ?? ''), label: `${id?.metadata?.name?.trim() || 'Profile'} (${truncateDid(String(id?.did?.uri ?? ''))})` }))
    .filter((item) => item.value.length > 0), [identities]);

  const [selectedDid, setSelectedDid] = useState('');
  useEffect(() => {
    if (identityOptions.length > 0 && (!selectedDid || !identityOptions.some((o) => o.value === selectedDid))) {
      setSelectedDid(identityOptions[0]!.value);
    }
  }, [identityOptions, selectedDid]);

  const agentDid = agent?.agentDid?.uri;
  const activeOwnerDid = selectedDid && selectedDid !== agentDid ? selectedDid : undefined;
  const { data: identityEndpoints, isLoading: endpointsLoading } = useDwnEndpoints(selectedDid);
  const activeEndpoints = useMemo(
    () => [...new Set((identityEndpoints?.length ? identityEndpoints : DEFAULT_DWN_ENDPOINTS).map(normalizeBaseUrl))],
    [identityEndpoints],
  );
  const activeEndpointsKey = activeEndpoints.join('|');

  const [endpointStates, setEndpointStates] = useState<Record<string, EndpointStatus>>({});
  const [pendingRegEndpoints, setPendingRegEndpoints] = useState<Set<string>>(() => new Set());
  const [resumingEndpoint, setResumingEndpoint] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const endpointGenRef = useRef(0);
  const prevDidRef = useRef(selectedDid);

  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);

  const loadVaultSummary = useCallback(async () => {
    const targetDids = [activeOwnerDid, agentDid].filter((d): d is string => Boolean(d));
    try { const s = await getVaultSummary(agent, Date.now(), targetDids); if (mountedRef.current) setVaultSummary(s); } catch { /* noop */ }
  }, [agent, activeOwnerDid, agentDid]);

  useEffect(() => { void loadVaultSummary(); }, [loadVaultSummary]);

  // Handle /storage?st=<handoffId> cleanly across StrictMode double-effects.
  useEffect(() => {
    const raw = searchParams.get('st');
    if (raw === null) return;
    const handoffId = validateStorageHandoffId(raw);
    const next = new URLSearchParams(searchParams);
    next.delete('st');
    setSearchParams(next, { replace: true });
    if (!handoffId) {
      setHandoffState({ handoffId: '', loading: false, error: 'This storage link is invalid.' });
      return;
    }
    if (handledHandoffTokensRef.current.has(handoffId)) return;
    handledHandoffTokensRef.current.add(handoffId);

    setHandoffState({ handoffId, loading: true });
    void previewStorageHandoff(handoffId)
      .then((preview) => { if (mountedRef.current) setHandoffState({ handoffId, loading: false, preview }); })
      .catch((err) => {
        if (!mountedRef.current) return;
        const expired = err instanceof BlindTokenHttpError && (err.status === 404 || err.status === 410);
        setHandoffState({
          handoffId, loading: false,
          error: expired ? 'This storage link has expired or was already used.' : (err instanceof Error ? err.message : 'Unable to check storage link.'),
        });
      });
  }, [searchParams, setSearchParams]);

  const refreshEndpoint = useCallback(async (ep: string, didUri: string, force = false, gen = endpointGenRef.current) => {
    if (!mountedRef.current || gen !== endpointGenRef.current) return;
    setEndpointStates((p) => ({ ...p, [ep]: { ...p[ep], endpoint: ep, loading: true, error: undefined } }));
    try {
      const info = await fetchEndpointBlindTokenInfo(ep, { forceRefresh: force });
      if (!mountedRef.current || gen !== endpointGenRef.current) return;
      const quota = info.blindToken
        ? await fetchEndpointQuota({ endpoint: ep, didUri, quotaUrl: info.blindToken.quotaUrl, agent })
        : undefined;
      if (!mountedRef.current || gen !== endpointGenRef.current) return;
      setEndpointStates((p) => ({ ...p, [ep]: { endpoint: ep, loading: false, info, quota } }));
    } catch (err) {
      if (!mountedRef.current || gen !== endpointGenRef.current) return;
      setEndpointStates((p) => ({ ...p, [ep]: { ...p[ep], endpoint: ep, loading: false, error: err instanceof Error ? err.message : 'Unable to reach endpoint' } }));
    }
  }, [agent]);

  const refreshAllEndpoints = useCallback((force = false) => {
    const gen = ++endpointGenRef.current;
    if (prevDidRef.current !== selectedDid) { prevDidRef.current = selectedDid; setEndpointStates({}); setPendingRegEndpoints(new Set()); }
    const eps = activeEndpointsKey.split('|').filter(Boolean);
    if (!selectedDid || eps.length === 0) return;
    void getReusablePendingRegistrationEndpoints(agent, selectedDid).then((pending) => {
      if (mountedRef.current && gen === endpointGenRef.current) setPendingRegEndpoints(pending);
    });
    if (force) clearEndpointBlindTokenCache();
    for (const ep of eps) void refreshEndpoint(ep, selectedDid, force, gen);
  }, [agent, selectedDid, activeEndpointsKey, refreshEndpoint]);

  useEffect(() => { refreshAllEndpoints(false); }, [refreshAllEndpoints]);

  async function reportDeposit(result: { deposited: { endpoint: string }[]; failed: { error: string }[]; remainingTokens: number }) {
    await loadVaultSummary();
    refreshAllEndpoints(false);
    if (result.deposited.length > 0 && result.failed.length === 0) {
      const n = new Set(result.deposited.map((d) => d.endpoint)).size;
      toast.success(`Added cloud storage across ${n} DWN node${n === 1 ? '' : 's'}`);
    } else if (result.failed.length > 0) {
      toast.warning(result.remainingTokens > 0 ? 'Storage grant saved to vault. Click Retry pending deposits to finish.' : result.failed[0]!.error);
    } else if (result.remainingTokens > 0) {
      toast.info('Storage grant saved to your vault. Create or select a profile on Enbox Cloud to deposit it.');
    }
  }

  async function handleApplyHandoff() {
    if (!handoffState?.handoffId || !handoffState.preview) return;
    setHandoffState((p) => (p ? { ...p, applying: true, error: undefined } : null));
    try {
      const result = await applyStorageHandoff({
        handoffId: handoffState.handoffId, ownerDid: activeOwnerDid, agentDid, endpoints: activeEndpoints, vault: agent,
      });
      if (!mountedRef.current) return;
      if (result.status === 'unavailable') {
        setHandoffState({ handoffId: handoffState.handoffId, loading: false, error: 'This storage link has expired or was already used.' });
        return;
      }
      setHandoffState(null);
      await reportDeposit(result);
    } catch (err) {
      if (!mountedRef.current) return;
      const msg = err instanceof Error ? err.message : 'Failed to apply storage grant';
      setHandoffState((p) => (p ? { ...p, applying: false, error: msg } : null));
      toast.error(msg);
      await loadVaultSummary();
    }
  }

  async function handleRetryPending() {
    setRetryingPending(true);
    try {
      const handoffIds = pendingHandoffId
        ? ((await redeemStorageGrant(agent, { handoffId: pendingHandoffId, ...(activeOwnerDid ? { ownerDid: activeOwnerDid } : {}) })).tokens ?? []).map(tokenIdentityKey)
        : undefined;
      const result = await depositStoredTokensForTargets(agent, {
        ownerDid: activeOwnerDid, agentDid, endpoints: activeEndpoints,
        ...(handoffIds && pendingCount === 0 ? { tokenIds: handoffIds } : {}),
      });
      if (result.deposited.length === 0 && result.alreadySpent > 0 && result.remainingTokens === 0) {
        toast.info('Removed already-applied storage tokens from your vault.');
        await loadVaultSummary();
        refreshAllEndpoints(false);
        return;
      }
      await reportDeposit(result);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to retry pending deposits');
      await loadVaultSummary();
    } finally { if (mountedRef.current) setRetryingPending(false); }
  }

  async function handleCheckInvite() {
    const code = inviteCode.trim();
    if (!code) { setInviteError('Enter an invite code first.'); return; }
    setInviteBusy('check'); setInviteError(null);
    try { setInvitePreview(await checkInviteCode(code)); }
    catch (err) { setInvitePreview(null); setInviteError(err instanceof Error ? err.message : 'Failed to check invite'); }
    finally { if (mountedRef.current) setInviteBusy(null); }
  }

  async function handleRedeemInvite(e: React.FormEvent) {
    e.preventDefault();
    const code = inviteCode.trim();
    if (!code) { setInviteError('Enter an invite code first.'); return; }
    setInviteBusy('redeem'); setInviteError(null);
    try {
      const redeemed = await redeemStorageGrant(agent, { code, ...(activeOwnerDid ? { ownerDid: activeOwnerDid } : {}) });
      setInviteCode(''); setInvitePreview(null);
      await reportDeposit(await depositStoredTokensForTargets(agent, {
        ownerDid: activeOwnerDid, agentDid, endpoints: activeEndpoints,
        tokenIds: (redeemed.tokens ?? []).map(tokenIdentityKey),
      }));
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to redeem storage invite';
      setInviteError(msg); toast.error(msg);
      await loadVaultSummary();
    } finally { if (mountedRef.current) setInviteBusy(null); }
  }

  async function handleResumeRegistration(ep: string, descriptor: ServerBlindTokenDescriptor) {
    const did = selectedDid;
    if (!did) return;
    setResumingEndpoint(ep);
    try {
      await ensureRegistrationForDids(agent, [ep], [did], {
        serverInfoByEndpoint: { [ep]: { registrationRequirements: ['blind-token-v1'], blindToken: descriptor } as never },
      });
      toast.success(`Resumed registration on ${hostOf(ep)}`);
      await agent.sync?.refreshIdentityRouting?.(did).catch(() => undefined);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to resume registration');
    } finally {
      await Promise.all([
        loadVaultSummary(),
        getReusablePendingRegistrationEndpoints(agent, did).then((p) => { if (mountedRef.current && prevDidRef.current === did) setPendingRegEndpoints(p); }),
        refreshEndpoint(ep, did, false, endpointGenRef.current),
      ]);
      if (mountedRef.current) setResumingEndpoint(null);
    }
  }

  const storageScope = invitePreview?.scopes?.storage;
  const inviteValid = Boolean(invitePreview?.valid && storageScope && storageScope.remainingUses > 0 && storageScope.grants.length > 0);
  const pendingCount = vaultSummary?.totalTokens ?? 0;
  const pendingHandoffId = vaultSummary?.pendingHandoffId;

  return (
    <div className="mx-auto w-full max-w-2xl space-y-5">
      <PageHeader title="Storage" description="Manage cloud DWN storage leases and redeem storage invites." backTo="/settings" className="pb-2" />

      {handoffState && (
        <Card padding="lg" className="space-y-3">
          {handoffState.loading ? <Loader message="Checking storage link..." className="min-h-16" /> : handoffState.preview ? (
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="space-y-1">
                <Badge tone="success" icon={<Check />}>{formatHandoffBadgeLabel(handoffState.preview.grants)}</Badge>
                <p className="text-xs text-text-tertiary">Ready to apply to your selected profile across Enbox Cloud DWN nodes.</p>
                {handoffState.error && <ErrorAlert message={handoffState.error} />}
              </div>
              <div className="flex items-center gap-2">
                <Button variant="ghost" size="sm" onClick={() => setHandoffState(null)} disabled={handoffState.applying}>Dismiss</Button>
                <Button size="sm" onClick={() => void handleApplyHandoff()} loading={Boolean(handoffState.applying)}>Apply storage</Button>
              </div>
            </div>
          ) : (
            <div className="flex items-center justify-between gap-3">
              <ErrorAlert message={handoffState.error ?? 'Storage link unavailable.'} />
              <Button variant="ghost" size="sm" onClick={() => setHandoffState(null)}>Dismiss</Button>
            </div>
          )}
        </Card>
      )}

      {(pendingCount > 0 || pendingHandoffId) && (
        <Card padding="lg" className="space-y-3">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <h2 className="text-base font-semibold text-text-primary">Pending storage deposits</h2>
              <p className="mt-0.5 text-sm text-text-tertiary">
                {pendingCount > 0
                  ? `${pendingCount} unspent storage grant${pendingCount === 1 ? '' : 's'} waiting in your encrypted vault.`
                  : 'An included storage grant is ready to finish redeeming and deposit.'}
              </p>
            </div>
            <Button variant="secondary" size="sm" onClick={() => void handleRetryPending()} loading={retryingPending}>
              <RefreshCw className="size-3.5" aria-hidden="true" />Retry pending deposits
            </Button>
          </div>
          {vaultSummary && (
            <div className="flex flex-wrap gap-1.5">
              {Object.entries(vaultSummary.byAudience).flatMap(([aud, units]) =>
                Object.entries(units).map(([unit, count]) => <Badge key={`${aud}:${unit}`} tone="info" variant="soft">{aud}: {count} × {unit}</Badge>),
              )}
            </div>
          )}
        </Card>
      )}

      <Card padding="lg" className="space-y-4">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
          <div className="flex items-start gap-3.5">
            <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-accent/10 text-accent ring-1 ring-inset ring-accent/15">
              <HardDrive className="size-5" aria-hidden="true" />
            </span>
            <div>
              <h2 className="text-base font-semibold text-text-primary">Cloud storage</h2>
              <p className="mt-0.5 text-sm text-text-tertiary">Per-profile DWN storage usage and lease expiry across your configured nodes.</p>
            </div>
          </div>
          <Button variant="ghost" size="sm" onClick={() => refreshAllEndpoints(true)} disabled={!selectedDid}>
            <RefreshCw className="size-3.5" aria-hidden="true" />Refresh status
          </Button>
        </div>

        {identitiesLoading ? <Loader message="Loading profiles..." className="min-h-20" />
          : identityOptions.length > 0 ? <Select label="Profile" value={selectedDid} onChange={(e) => setSelectedDid(e.target.value)} options={identityOptions} />
            : <p className="text-sm text-text-tertiary">Create a profile to view per-profile DWN storage.</p>}

        {selectedDid && (endpointsLoading ? <Loader message="Loading DWN endpoints..." className="min-h-20" /> : (
          <div className="space-y-3">
            {activeEndpoints.map((ep) => {
              const st = endpointStates[ep];
              const host = hostOf(ep);
              const desc = st?.info?.blindToken;
              const q = st?.quota;
              const hasPending = pendingRegEndpoints.has(normalizeDwnEndpoint(ep));
              const limit = q?.storage.limitBytes ?? 0;
              const used = q?.storage.usedBytes ?? 0;
              const pct = limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : 0;

              return (
                <div key={ep} className="space-y-3 rounded-xl border border-border-default bg-surface-2 p-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0">
                      <p className="truncate text-sm font-semibold text-text-primary">{host}</p>
                      <p className="truncate text-xs text-text-tertiary">{ep}</p>
                    </div>
                    {st?.loading ? <Badge tone="neutral">Checking</Badge>
                      : desc ? <Badge tone={q?.suspended ? 'danger' : 'accent'}>{q?.suspended ? 'Suspended' : desc.audience}</Badge>
                        : <Badge tone="neutral">Standard DWN</Badge>}
                  </div>
                  {st?.error && <ErrorAlert message={st.error} />}
                  {desc && q && (
                    <div className="space-y-2.5">
                      {!q.registered ? (
                        <p className="text-xs text-text-tertiary">Not registered on this DWN yet. Redeem a storage invite below to activate your lease.</p>
                      ) : limit > 0 ? (
                        <div className="space-y-1.5">
                          <div className="flex items-center justify-between text-xs">
                            <span className="text-text-secondary">{formatBytes(used)} of {formatBytes(limit)} used</span>
                            <span className="tabular-nums text-text-tertiary">{pct}%</span>
                          </div>
                          <div className="h-2 w-full overflow-hidden rounded-full bg-surface-3" role="progressbar" aria-label={`Storage usage for ${host}`} aria-valuemin={0} aria-valuemax={limit} aria-valuenow={used}>
                            <div className={pct >= 90 ? 'h-full bg-error transition-all' : 'h-full bg-accent transition-all'} style={{ width: `${pct}%` }} />
                          </div>
                        </div>
                      ) : (
                        <p className="text-xs text-text-tertiary">Used {formatBytes(used)} · {!q.quotaEnforced ? 'Unmetered' : '0 B lease capacity'}</p>
                      )}
                      {q.leases.length > 0 && (
                        <ul className="space-y-1.5 border-t border-border-subtle pt-2">
                          {q.leases.map((lease) => (
                            <li key={lease.leaseId} className="flex items-center justify-between gap-2 text-xs">
                              <span className="text-text-secondary">{formatBytes(lease.bytes)} · expires {formatShortDate(lease.expiresAt)}</span>
                              <Badge tone={lease.active ? 'success' : 'neutral'} size="sm">{lease.active ? 'Active' : 'Expired'}</Badge>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  )}
                  {!st?.loading && !st?.error && st?.info && !desc && <p className="text-xs text-text-tertiary">This endpoint does not advertise metered storage leases.</p>}
                  {desc && hasPending && (
                    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border-subtle pt-3">
                      <span className="text-xs text-text-tertiary">Initial registration is pending. Resume to complete your lease.</span>
                      <Button size="sm" variant="secondary" onClick={() => void handleResumeRegistration(ep, desc)} loading={resumingEndpoint === ep} disabled={resumingEndpoint !== null}>
                        Resume registration
                      </Button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        ))}
      </Card>

      <Card padding="lg" className="space-y-4">
        <div className="flex items-start gap-3.5">
          <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-accent/10 text-accent ring-1 ring-inset ring-accent/15">
            <Ticket className="size-5" aria-hidden="true" />
          </span>
          <div>
            <h2 className="text-base font-semibold text-text-primary">Add storage with invite code</h2>
            <p className="mt-0.5 text-sm text-text-tertiary">Redeem a blind storage invite and deposit leases to your active profile across Enbox Cloud DWNs.</p>
          </div>
        </div>
        <form onSubmit={handleRedeemInvite} className="space-y-3">
          <Input
            label="Invite code" placeholder="Paste invite code (e.g. ENBOX-...)" value={inviteCode}
            onChange={(e) => { setInviteCode(e.target.value); setInvitePreview(null); setInviteError(null); }}
            disabled={inviteBusy !== null} autoComplete="off"
          />
          {inviteError && <ErrorAlert message={inviteError} />}
          {invitePreview && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border-default bg-surface-2 px-3.5 py-2.5 text-sm">
              <div className="space-y-0.5">
                <p className="font-medium text-text-primary">{inviteValid && storageScope ? formatStorageGrantsSummary(storageScope.grants) : 'Storage invite unavailable'}</p>
                <p className="text-xs text-text-tertiary">
                  {storageScope ? `${storageScope.remainingUses} remaining use${storageScope.remainingUses === 1 ? '' : 's'}` : 'No storage scope available'}
                  {invitePreview.expiresAt ? ` · Expires ${formatShortDate(invitePreview.expiresAt)}` : ''}
                </p>
              </div>
              <Badge tone={inviteValid ? 'success' : 'danger'}>{inviteValid ? 'Valid' : 'Unavailable'}</Badge>
            </div>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" variant="secondary" onClick={() => void handleCheckInvite()} loading={inviteBusy === 'check'} disabled={inviteBusy !== null || !inviteCode.trim()}>Check invite</Button>
            <Button type="submit" variant="primary" loading={inviteBusy === 'redeem'} disabled={inviteBusy !== null || !inviteCode.trim()}>Add storage</Button>
          </div>
        </form>
      </Card>
    </div>
  );
}
