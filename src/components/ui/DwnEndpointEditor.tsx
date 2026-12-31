import { useState } from 'react';
import { ChevronDown, Plus, X } from 'lucide-react';

import { getDwnEndpointValidationError } from '@/lib/dwn-endpoints';
import { cn } from '@/lib/utils';

import { Button } from './Button';

export interface DwnEndpointEditorProps {
  endpoints: string[];
  onChange: (endpoints: string[]) => void;
  className?: string;
}

export function DwnEndpointEditor({
  endpoints,
  onChange,
  className,
}: DwnEndpointEditorProps) {
  const validationError = getDwnEndpointValidationError(endpoints);

  function updateEndpoint(index: number, value: string): void {
    onChange(endpoints.map((endpoint, currentIndex) => currentIndex === index ? value : endpoint));
  }

  function removeEndpoint(index: number): void {
    onChange(endpoints.filter((_, currentIndex) => currentIndex !== index));
  }

  function addEndpoint(): void {
    onChange([...endpoints, '']);
  }

  return (
    <div className={cn('flex w-full flex-col gap-3', className)}>
      <div className="flex flex-col gap-2">
        {endpoints.map((endpoint, index) => (
          <div key={index} className="flex items-center gap-2">
            <input
              type="url"
              value={endpoint}
              onChange={(event) => updateEndpoint(index, event.target.value)}
              aria-label={`DWN endpoint ${index + 1}`}
              placeholder="https://dwn.example"
              autoComplete="url"
              className={cn(
                'min-h-11 min-w-0 flex-1 rounded-xl border border-border-default bg-field px-3.5 py-2 inset-shadow-field',
                'font-mono text-[13px] text-text-primary placeholder:text-text-ghost outline-none',
                'transition-[border-color,box-shadow] duration-[var(--duration-base)] hover:border-border-strong',
                'focus:border-accent focus:ring-4 focus:ring-accent/15',
              )}
            />
            <button
              type="button"
              onClick={() => removeEndpoint(index)}
              aria-label={`Remove DWN endpoint ${index + 1}`}
              title="Remove endpoint"
              className={cn(
                'inline-flex size-11 shrink-0 items-center justify-center rounded-xl text-text-tertiary transition-colors',
                'hover:bg-surface-2 hover:text-error focus:outline-none focus:ring-2 focus:ring-accent',
              )}
            >
              <X className="size-4" />
            </button>
          </div>
        ))}
      </div>

      <Button
        type="button"
        variant="secondary"
        size="sm"
        onClick={addEndpoint}
        className="self-start"
      >
        <Plus className="size-4" />
        Add endpoint
      </Button>

      {validationError && (
        <p className="text-sm text-error" role="alert">
          {validationError}
        </p>
      )}
    </div>
  );
}

export interface NetworkOptionsDisclosureProps {
  endpoints: string[];
  onChange: (endpoints: string[]) => void;
  defaultOpen?: boolean;
  className?: string;
}

/**
 * Collapsible "Network options" disclosure used during wallet onboarding
 * (standalone WelcomeScreen and inline connect ceremonies).
 */
export function NetworkOptionsDisclosure({
  endpoints,
  onChange,
  defaultOpen = false,
  className,
}: NetworkOptionsDisclosureProps) {
  const [open, setOpen] = useState(defaultOpen);
  const endpointsInvalid = getDwnEndpointValidationError(endpoints) !== null;

  return (
    <div className={cn('w-full', className)}>
      <button
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        className="mx-auto flex min-h-9 items-center gap-1 rounded-lg px-3 text-xs font-medium text-text-tertiary transition-colors hover:bg-surface-2 hover:text-text-secondary"
        aria-expanded={open}
      >
        Network options
        <ChevronDown
          className={cn('h-3.5 w-3.5 transition-transform', open && 'rotate-180')}
        />
      </button>
      {open && (
        <div className="surface-card mt-3 rounded-2xl border border-border-default bg-surface-1 p-4 text-left animate-[fadeIn_0.2s_ease-out]">
          <p className="mb-3 text-xs leading-relaxed text-text-tertiary">
            Your wallet syncs with these decentralised web nodes. DWN operators can observe
            your DID and traffic metadata.
          </p>
          <DwnEndpointEditor endpoints={endpoints} onChange={onChange} />
          {endpointsInvalid && (
            <p className="mt-2 text-xs text-error" role="alert">
              Fix the endpoint list to continue.
            </p>
          )}
        </div>
      )}
    </div>
  );
}
