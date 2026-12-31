import { useEffect, useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/Button';
import { Dialog } from '@/components/ui/Dialog';
import { formatEndpointHost } from '@/lib/dwn-gate';
import { useAuthStore } from '@/stores/auth-store';
import { useTermsRepairStore } from '@/stores/terms-repair-store';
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
      useTermsRepairStore.setState((s) => ({ declinedByEndpoint: { ...s.declinedByEndpoint, [current.endpoint]: current } }));
      toast.error(err instanceof Error ? err.message : 'Failed to resume sync after accepting terms.');
    } finally {
      setSubmitting(false);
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
              <p>
                Sync is paused for{' '}
                <span className="font-mono text-text-primary">
                  {declinedList.map((d) => formatEndpointHost(d.endpoint)).join(', ')}
                </span>{' '}
                until you accept the updated terms of service.
              </p>
              <div className="flex flex-wrap gap-2">
                {declinedList.map((entry) => (
                  <Button
                    key={entry.endpoint}
                    type="button"
                    size="sm"
                    variant="secondary"
                    onClick={() => reopenDeclined(entry.endpoint)}
                  >
                    Review terms ({formatEndpointHost(entry.endpoint)})
                  </Button>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
