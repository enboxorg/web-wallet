import { useState } from 'react';
import { CheckCircle2, Ticket } from 'lucide-react';

import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { DEFAULT_MINT_URL, type InvitePreview, previewInvite } from '@/lib/blind-tokens';
import { computeInitialStorageBlocks } from '@/features/connect/starter-storage-handoff';
import { cn } from '@/lib/utils';

export interface StarterStorageInviteBoxProps {
  blindEndpointCount: number;
  inviteCode: string;
  onInviteCodeChange: (code: string) => void;
  preview: InvitePreview | null;
  onPreviewChange: (preview: InvitePreview | null) => void;
  compact?: boolean;
  hint?: string;
}

export function StarterStorageInviteBox({
  blindEndpointCount,
  inviteCode,
  onInviteCodeChange,
  preview,
  onPreviewChange,
  compact = false,
  hint,
}: StarterStorageInviteBoxProps) {
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleCheck() {
    const trimmed = inviteCode.trim();
    if (!trimmed) {
      setError('Enter a storage invite code first.');
      return;
    }
    setChecking(true);
    setError(null);
    try {
      const res = await previewInvite({ mintUrl: DEFAULT_MINT_URL, inviteCode: trimmed });
      if (!res.valid || res.remainingUses <= 0) {
        onPreviewChange(null);
        setError('This invite code is invalid, already used, or expired.');
        return;
      }
      if (res.credits < blindEndpointCount) {
        onPreviewChange(null);
        setError(`Needs at least ${blindEndpointCount} credits to register all Enbox Nodes (this invite has ${res.credits}).`);
        return;
      }
      onPreviewChange(res);
    } catch (err) {
      onPreviewChange(null);
      setError(err instanceof Error ? err.message : 'Could not verify invite code.');
    } finally {
      setChecking(false);
    }
  }

  const blocksPerNode = preview?.valid ? computeInitialStorageBlocks(preview.credits, blindEndpointCount) : 0;
  const storageMbPerNode = blocksPerNode * 50;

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
          <span>Enbox Node storage invite</span>
        </div>
        {preview?.valid && (
          <Badge tone="success" icon={<CheckCircle2 />}>
            {preview.credits} cr · {storageMbPerNode} MiB/yr
          </Badge>
        )}
      </div>

      <p className="mt-1 text-xs leading-relaxed text-text-tertiary">
        {hint ?? `Cloud Enbox Nodes require storage credits (${blindEndpointCount} credit min, 50 MiB/yr per credit).`}
      </p>

      <div className="mt-2.5 flex items-center gap-2">
        <input
          type="text"
          value={inviteCode}
          onChange={(e) => {
            onInviteCodeChange(e.target.value);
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

      {error && (
        <p className="mt-2 text-xs text-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
