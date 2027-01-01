import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Check, CheckCircle2, Ticket } from 'lucide-react';

import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import {
  type InvitePreview,
  type ServerBlindTokenDescriptor,
  type StorageGrantsSummary,
  summarizeStorageGrants,
} from '@/lib/blind-tokens';
import { hasEnboxCloudEndpoint } from '@/lib/dwn-gate';
import {
  isMatchingValidInvitePreview,
  validateStarterInviteCode,
} from '@/features/connect/starter-storage-handoff';
import { useAuthStore } from '@/stores/auth-store';
import { cn } from '@/lib/utils';

export interface StarterStorageInviteBoxProps {
  blindEndpointCount: number;
  blindEndpoints?: readonly string[];
  blindDescriptors?: Readonly<Record<string, ServerBlindTokenDescriptor>>;
  inConnectFlow?: boolean;
  inviteCode: string;
  onInviteCodeChange: (code: string) => void;
  preview: InvitePreview | null;
  onPreviewChange: (preview: InvitePreview | null) => void;
  compact?: boolean;
  hint?: string;
}

export function StarterStorageInviteBox({
  blindEndpointCount,
  blindEndpoints,
  blindDescriptors,
  inConnectFlow = false,
  inviteCode,
  onInviteCodeChange,
  preview,
  onPreviewChange,
  compact = false,
  hint,
}: StarterStorageInviteBoxProps) {
  const agent = useAuthStore((s) => s.agent);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestSeqRef = useRef(0);
  const latestCodeRef = useRef(inviteCode.trim());
  const mountedRef = useRef(true);

  useLayoutEffect(() => {
    latestCodeRef.current = inviteCode.trim();
  }, [inviteCode]);

  useEffect(() => {
    mountedRef.current = true;
    const reqRef = requestSeqRef;
    return () => {
      mountedRef.current = false;
      reqRef.current += 1;
    };
  }, []);

  const isEnboxCloud = blindEndpoints === undefined ? true : hasEnboxCloudEndpoint(blindEndpoints);

  async function handleCheck() {
    const checkedCode = inviteCode.trim();
    if (!checkedCode) {
      setError('Enter a storage invite code first.');
      return;
    }
    const reqSeq = ++requestSeqRef.current;
    setChecking(true);
    setError(null);
    try {
      const validated = await validateStarterInviteCode({
        inviteCode: checkedCode,
        blindDescriptors,
        requiredEndpoints: blindEndpoints,
        agent,
      });
      if (!mountedRef.current || reqSeq !== requestSeqRef.current || latestCodeRef.current !== checkedCode) {
        return;
      }
      onPreviewChange(validated.preview);
    } catch (err) {
      if (!mountedRef.current || reqSeq !== requestSeqRef.current || latestCodeRef.current !== checkedCode) {
        return;
      }
      onPreviewChange(null);
      setError(err instanceof Error ? err.message : 'Could not verify invite code.');
    } finally {
      if (mountedRef.current && reqSeq === requestSeqRef.current) {
        setChecking(false);
      }
    }
  }

  const activePreview = isMatchingValidInvitePreview(preview, inviteCode, {
    blindDescriptors,
    requiredEndpoints: blindEndpoints,
  })
    ? preview
    : null;
  const grantSummary = activePreview ? summarizeStorageGrants(activePreview.grants) : null;

  return (
    <div
      className={cn(
        'w-full rounded-2xl border border-border-default bg-surface-1 text-left',
        compact ? 'p-3.5' : 'p-4',
      )}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-center gap-2 text-xs font-semibold text-text-primary">
          <Ticket className="size-3.5 text-accent" aria-hidden="true" />
          <span>{isEnboxCloud ? 'Enbox Cloud storage invite' : 'Cloud storage invite'}</span>
        </div>
        {grantSummary && (
          <Badge tone="success" icon={<CheckCircle2 />}>
            {grantSummary.shortBadge}
          </Badge>
        )}
      </div>

      <p className="mt-1 text-xs leading-relaxed text-text-tertiary">
        {hint ?? (isEnboxCloud
          ? `Enbox Cloud storage requires a storage invite across ${blindEndpointCount} cloud ${blindEndpointCount === 1 ? 'node' : 'nodes'}.`
          : `These DWN endpoints require a storage invite across ${blindEndpointCount} ${blindEndpointCount === 1 ? 'node' : 'nodes'}.`)}
      </p>

      {grantSummary && (
        <p className="mt-1.5 text-xs font-medium text-text-secondary">
          {grantSummary.detailSummary}
          {activePreview?.resumable ? ' — previous redemption ready to resume.' : ''}
        </p>
      )}

      <div className="mt-2.5 flex items-center gap-2">
        <input
          type="text"
          value={inviteCode}
          onChange={(e) => {
            const nextCode = e.target.value;
            requestSeqRef.current += 1;
            latestCodeRef.current = nextCode.trim();
            setChecking(false);
            onInviteCodeChange(nextCode);
            onPreviewChange(null);
            setError(null);
          }}
          aria-label="Storage invite code"
          placeholder="ENBOX-XXXX-XXXX"
          autoComplete="off"
          spellCheck={false}
          className={cn(
            'min-h-10 min-w-0 flex-1 rounded-xl border border-border-default bg-field px-3 py-1.5 inset-shadow-field',
            'font-mono text-[13px] text-text-primary placeholder:text-text-ghost outline-none',
            'transition-[border-color,box-shadow] duration-[var(--duration-base)] hover:border-border-strong',
            'focus:border-accent focus:ring-4 focus:ring-accent/15',
          )}
        />
        <Button
          type="button"
          variant="secondary"
          size="sm"
          loading={checking}
          disabled={!inviteCode.trim()}
          onClick={() => void handleCheck()}
        >
          Check
        </Button>
      </div>

      <p className="mt-2.5 text-xs leading-relaxed text-text-tertiary">
        {isEnboxCloud
          ? 'Managed Enbox Cloud storage is invite-only during preview — an invite portal is coming soon.'
          : 'Cloud storage for these nodes requires an invite code from their operator.'}{' '}
        {inConnectFlow ? (
          'For free, no-invite development, switch endpoints in Network options or return to the app and choose Enbox Dev.'
        ) : (
          <>
            For free, no-invite development, use{' '}
            <a
              href="https://dev-wallet.enbox.id"
              target="_blank"
              rel="noopener noreferrer"
              className="font-medium text-accent underline underline-offset-2 hover:text-accent/80"
            >
              dev-wallet.enbox.id
            </a>{' '}
            or point your DWN endpoints at your own DWN.
          </>
        )}
      </p>

      {error && (
        <p className="mt-2 text-xs text-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

export interface StarterStorageOnboardingSectionProps {
  blindEndpointCount: number;
  blindEndpoints?: readonly string[];
  blindDescriptors?: Readonly<Record<string, ServerBlindTokenDescriptor>>;
  inConnectFlow?: boolean;
  starterStorageSummary?: StorageGrantsSummary | null;
  appLabel: string;
  inviteCode: string;
  onInviteCodeChange: (code: string) => void;
  preview: InvitePreview | null;
  onPreviewChange: (preview: InvitePreview | null) => void;
}

/**
 * Renders either the automatic starter-storage readiness card (when the
 * requesting app supplies typed DWN storage tokens) or the compact manual invite input.
 */
export function StarterStorageOnboardingSection({
  blindEndpointCount,
  blindEndpoints,
  blindDescriptors,
  inConnectFlow = false,
  starterStorageSummary,
  appLabel,
  inviteCode,
  onInviteCodeChange,
  preview,
  onPreviewChange,
}: StarterStorageOnboardingSectionProps) {
  if (blindEndpointCount <= 0) {
    return null;
  }
  if (starterStorageSummary) {
    return (
      <div className="rounded-2xl border border-border-default bg-surface-1 p-3.5 text-left">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-semibold text-text-primary">
            Starter cloud storage ready
          </span>
          <Badge tone="success" icon={<Check />}>
            {starterStorageSummary.shortBadge}
          </Badge>
        </div>
        <p className="mt-1 text-xs leading-relaxed text-text-tertiary">
          {starterStorageSummary.detailSummary} — included with your {appLabel} invite across {blindEndpointCount} cloud Enbox {blindEndpointCount === 1 ? 'Node' : 'Nodes'}.
        </p>
      </div>
    );
  }
  return (
    <StarterStorageInviteBox
      compact
      blindEndpointCount={blindEndpointCount}
      blindEndpoints={blindEndpoints}
      blindDescriptors={blindDescriptors}
      inConnectFlow={inConnectFlow}
      inviteCode={inviteCode}
      onInviteCodeChange={onInviteCodeChange}
      preview={preview}
      onPreviewChange={onPreviewChange}
    />
  );
}
