import { formatEndpointHost } from '@/lib/dwn-gate';
import type { TermsRequirement } from '@/hooks/use-dwn-endpoint-gates';

export interface TermsOfServiceBoxProps {
  termsEndpoints: readonly TermsRequirement[];
  acceptedHashes: Readonly<Record<string, string>>;
  onToggle: (endpoint: string, hash: string, accepted: boolean) => void;
  disabled?: boolean;
}

export function TermsOfServiceBox({
  termsEndpoints, acceptedHashes, onToggle, disabled = false,
}: TermsOfServiceBoxProps) {
  if (termsEndpoints.length === 0) return null;
  return (
    <div className="w-full space-y-3 rounded-2xl border border-border-default bg-surface-1 p-4 text-left">
      <p className="text-sm font-medium text-text-primary">Terms of service required</p>
      {termsEndpoints.map((item) => {
        const host = formatEndpointHost(item.endpoint);
        return (
          <div key={item.endpoint} className="space-y-2 border-t border-border-subtle pt-3 first:border-t-0 first:pt-0">
            <p className="font-mono text-xs font-medium text-text-secondary">{host}</p>
            <div className="max-h-32 overflow-y-auto whitespace-pre-wrap rounded-xl border border-border-subtle bg-surface-2 p-3 text-xs leading-relaxed text-text-secondary" aria-label={`Terms of service for ${host}`}>
              {item.text}
            </div>
            <label className="flex cursor-pointer items-start gap-2.5 text-xs leading-relaxed text-text-primary">
              <input
                type="checkbox"
                checked={acceptedHashes[item.endpoint] === item.hash}
                disabled={disabled}
                onChange={(e) => onToggle(item.endpoint, item.hash, e.target.checked)}
                className="mt-0.5 size-4 rounded border-border-default accent-accent"
              />
              <span>I accept the terms of service for {host}</span>
            </label>
          </div>
        );
      })}
    </div>
  );
}
