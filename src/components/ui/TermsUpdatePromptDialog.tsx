import { useEffect, useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/Button';
import { Dialog } from '@/components/ui/Dialog';
import { formatEndpointHost } from '@/lib/dwn-gate';
import { useAuthStore } from '@/stores/auth-store';
import { type TermsRepairEntry, useTermsRepairStore } from '@/stores/terms-repair-store';
import { repairAcceptedTermsForEndpoint } from '@/enbox/registration-repair';

export function TermsUpdatePromptDialog() {
  const agent = useAuthStore((s) => s.agent);
  const activePrompt = useTermsRepairStore((s) => s.activePrompt);
  const declinedByEndpoint = useTermsRepairStore((s) => s.declinedByEndpoint);
  const acceptActive = useTermsRepairStore((s) => s.acceptActive);
  const declineActive = useTermsRepairStore((s) => s.declineActive);
  const reopenDeclined = useTermsRepairStore((s) => s.reopenDeclined);
  const [checked, setChecked] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [retryingEndpoint, setRetryingEndpoint] = useState<string | null>(null);

  useEffect(() => { setChecked(false); setSubmitting(false); }, [activePrompt?.endpoint, activePrompt?.termsHash]);

  const declinedList = Object.values(declinedByEndpoint);

  async function handleAccept() {
    if (!activePrompt || !checked || submitting) return;
    const current = activePrompt;
    setSubmitting(true);
    try {
      const unwaitedDids = acceptActive();
      if (agent && unwaitedDids.length > 0) {
        await repairAcceptedTermsForEndpoint(agent, { ...current, tenantDids: unwaitedDids });
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to resume sync after accepting terms.');
    } finally {
      setSubmitting(false);
    }
  }

  async function handleRetryFailed(entry: TermsRepairEntry) {
    if (!agent || retryingEndpoint !== null) return;
    setRetryingEndpoint(entry.endpoint);
    try {
      await repairAcceptedTermsForEndpoint(agent, entry);
      toast.success(`Resumed sync for ${formatEndpointHost(entry.endpoint)}`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to resume sync.');
    } finally {
      setRetryingEndpoint(null);
    }
  }

  return (
    <>
      <Dialog
        open={Boolean(activePrompt)}
        onClose={declineActive}
        title="Updated terms of service"
      >
        {activePrompt && (
          <div className="space-y-4">
            <p className="text-sm text-text-secondary">
              <span className="font-mono text-text-primary">{formatEndpointHost(activePrompt.endpoint)}</span>{' '}
              updated its terms of service. Accept the updated terms to resume syncing with this node.
            </p>
            <div className="max-h-48 overflow-y-auto whitespace-pre-wrap rounded-xl border border-border-default bg-surface-0 px-3 py-2.5 text-xs leading-relaxed text-text-secondary">
              {activePrompt.termsText}
            </div>
            <label className="flex cursor-pointer items-start gap-2.5 text-xs text-text-primary">
              <input
                type="checkbox"
                className="mt-0.5 size-4 accent-accent"
                checked={checked}
                disabled={submitting}
                onChange={(e) => setChecked(e.target.checked)}
              />
              <span>
                I have read and accept the updated terms of service for{' '}
                <span className="font-mono">{formatEndpointHost(activePrompt.endpoint)}</span>.
              </span>
            </label>
            <div className="flex justify-end gap-2">
              <Button type="button" variant="ghost" onClick={declineActive} disabled={submitting}>
                Decline
              </Button>
              <Button type="button" onClick={() => void handleAccept()} disabled={!checked} loading={submitting}>
                Accept &amp; resume sync
              </Button>
            </div>
          </div>
        )}
      </Dialog>

      {!activePrompt && declinedList.length > 0 && (
        <div
          role="status"
          className="fixed bottom-4 right-4 z-[var(--z-toast,50)] max-w-md rounded-2xl border border-warning/40 bg-surface-1 p-3.5 shadow-pop"
        >
          <div className="flex items-start gap-2.5">
            <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden="true" />
            <div className="min-w-0 flex-1 space-y-2 text-xs text-text-secondary">
              {declinedList.map((entry) => (
                <div key={entry.endpoint} className="space-y-1.5">
                  <p>
                    {entry.error
                      ? <>Sync is paused for <span className="font-mono text-text-primary">{formatEndpointHost(entry.endpoint)}</span> after accepting updated terms ({entry.error}).</>
                      : <>Sync is paused for <span className="font-mono text-text-primary">{formatEndpointHost(entry.endpoint)}</span> until you accept the updated terms of service.</>}
                  </p>
                  {entry.error ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      loading={retryingEndpoint === entry.endpoint}
                      disabled={retryingEndpoint !== null}
                      onClick={() => void handleRetryFailed(entry)}
                    >
                      Retry sync ({formatEndpointHost(entry.endpoint)})
                    </Button>
                  ) : (
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      onClick={() => reopenDeclined(entry.endpoint)}
                    >
                      Review terms ({formatEndpointHost(entry.endpoint)})
                    </Button>
                  )}
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </>
  );
}
