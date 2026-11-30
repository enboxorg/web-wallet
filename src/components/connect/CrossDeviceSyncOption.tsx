import { getModuleName } from '@/lib/module-names';

interface CrossDeviceSyncOptionProps {
  mode: 'inherit' | 'fanout';
  originDisplay: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  moduleUris?: readonly string[];
  deviceCount?: number;
}

function formatModuleList(moduleUris: readonly string[]): string {
  const names = [...new Set(moduleUris.map((uri) => getModuleName(uri)))];
  if (names.length === 0) return '';
  if (names.length <= 4) {
    return names.join(', ');
  }
  return `${names.slice(0, 4).join(', ')} and ${names.length - 4} more`;
}

export function CrossDeviceSyncOption({
  mode,
  originDisplay,
  checked,
  onChange,
  moduleUris = [],
  deviceCount = 0,
}: CrossDeviceSyncOptionProps) {
  if (mode === 'inherit') {
    const count = moduleUris.length;
    if (count === 0) return null;
    const summary = formatModuleList(moduleUris);

    return (
      <div className="surface-card rounded-xl border border-border-default bg-surface-1 px-3.5 py-3">
        <label className="flex cursor-pointer items-start gap-2.5 text-left">
          <input
            type="checkbox"
            className="mt-0.5 size-4 shrink-0 rounded border-border-default accent-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            checked={checked}
            onChange={(event) => onChange(event.target.checked)}
          />
          <span className="min-w-0 space-y-1">
            <span className="block text-sm font-medium leading-snug text-text-primary">
              Also carry over {count} previously approved {count === 1 ? 'collection' : 'collections'} for {originDisplay}
            </span>
            <span className="block text-xs leading-relaxed text-text-tertiary">
              {summary ? `${summary}. ` : ''}This device gets its own revocable keys.
            </span>
          </span>
        </label>
      </div>
    );
  }

  if (deviceCount <= 0) return null;

  return (
    <div className="surface-card rounded-xl border border-border-default bg-surface-1 px-3.5 py-3">
      <label className="flex cursor-pointer items-start gap-2.5 text-left">
        <input
          type="checkbox"
          className="mt-0.5 size-4 shrink-0 rounded border-border-default accent-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          checked={checked}
          onChange={(event) => onChange(event.target.checked)}
        />
        <span className="min-w-0 space-y-1">
          <span className="block text-sm font-medium leading-snug text-text-primary">
            Also approve on your {deviceCount} other active {originDisplay} {deviceCount === 1 ? 'device' : 'devices'}
          </span>
          <span className="block text-xs leading-relaxed text-text-tertiary">
            Your other signed-in devices will receive these permissions automatically, each with its own revocable keys.
          </span>
        </span>
      </label>
    </div>
  );
}
