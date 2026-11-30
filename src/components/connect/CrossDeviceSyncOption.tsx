import { useId } from 'react';
import { getModuleName, parseModuleUri } from '@/lib/module-names';

export interface CrossDeviceInheritedModuleItem {
  moduleUri: string;
  actions: readonly string[];
  extendsRequested?: boolean;
}

interface CrossDeviceSyncOptionProps {
  mode: 'inherit' | 'fanout';
  originDisplay: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  inheritedModules?: readonly CrossDeviceInheritedModuleItem[];
  moduleUris?: readonly string[];
  deviceCount?: number;
}

const MAX_LISTED_ITEMS = 4;

function deduplicateInheritedModules(
  inheritedModules: readonly CrossDeviceInheritedModuleItem[],
): CrossDeviceInheritedModuleItem[] {
  const byUri = new Map<string, CrossDeviceInheritedModuleItem>();
  for (const item of inheritedModules) {
    if (!byUri.has(item.moduleUri)) {
      byUri.set(item.moduleUri, item);
    }
  }
  return [...byUri.values()];
}

function formatFanOutModuleSummary(moduleUris: readonly string[]): string {
  const uniqueUris = [...new Set(moduleUris)];
  if (uniqueUris.length === 0) return '';

  const baseNames = uniqueUris.map((uri) => getModuleName(uri));
  const countsByName = new Map<string, number>();
  for (const name of baseNames) {
    countsByName.set(name, (countsByName.get(name) ?? 0) + 1);
  }

  const labels = uniqueUris.map((uri, index) => {
    const name = baseNames[index];
    if ((countsByName.get(name) ?? 0) <= 1) return name;
    const { host, shortUri } = parseModuleUri(uri);
    return `${name} (${host ?? shortUri})`;
  });

  if (labels.length <= MAX_LISTED_ITEMS) {
    return labels.join(', ');
  }
  return `${labels.slice(0, MAX_LISTED_ITEMS).join(', ')} and ${labels.length - MAX_LISTED_ITEMS} more`;
}

export function CrossDeviceSyncOption({
  mode,
  originDisplay,
  checked,
  onChange,
  inheritedModules = [],
  moduleUris = [],
  deviceCount = 0,
}: CrossDeviceSyncOptionProps) {
  const checkboxId = useId();
  const detailsId = useId();

  if (mode === 'inherit') {
    const items = deduplicateInheritedModules(
      inheritedModules.length > 0
        ? inheritedModules
        : moduleUris.map((moduleUri) => ({ moduleUri, actions: [] })),
    );
    const count = items.length;
    if (count === 0) return null;

    const visibleItems = items.slice(0, MAX_LISTED_ITEMS);
    const remainingCount = count - visibleItems.length;
    const includesRead = items.some((item) => item.actions.includes('Read'));

    return (
      <div className="surface-card rounded-xl border border-border-default bg-surface-1 px-3.5 py-3">
        <div className="flex items-start gap-2.5 text-left">
          <input
            id={checkboxId}
            type="checkbox"
            aria-describedby={detailsId}
            className="mt-0.5 size-4 shrink-0 cursor-pointer rounded border-border-default accent-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            checked={checked}
            onChange={(event) => onChange(event.target.checked)}
          />
          <div className="min-w-0 flex-1 space-y-1.5">
            <label
              htmlFor={checkboxId}
              className="block cursor-pointer text-sm font-medium leading-snug text-text-primary"
            >
              Also carry over {count} previously approved {count === 1 ? 'collection' : 'collections'} for {originDisplay}
            </label>
            <div id={detailsId} className="space-y-1.5 text-xs leading-relaxed text-text-tertiary">
              <ul className="space-y-1">
                {visibleItems.map((item) => {
                  const name = getModuleName(item.moduleUri);
                  const { shortUri } = parseModuleUri(item.moduleUri);
                  const uniqueActions = [...new Set(item.actions)];
                  const actionsLabel = uniqueActions.join(', ');
                  return (
                    <li key={item.moduleUri} className="min-w-0">
                      <span className="font-medium text-text-secondary">{name}</span>
                      {' · '}
                      <span className="break-all font-mono text-[11px]" title={item.moduleUri}>
                        {shortUri}
                      </span>
                      {actionsLabel && (
                        <>
                          {' — '}
                          <span className="text-text-secondary">
                            {item.extendsRequested ? `Additional access: ${actionsLabel}` : actionsLabel}
                          </span>
                        </>
                      )}
                    </li>
                  );
                })}
              </ul>
              {remainingCount > 0 && (
                <p>and {remainingCount} more</p>
              )}
              <p>
                {includesRead
                  ? 'Includes decryption keys where encrypted. This device gets its own revocable keys.'
                  : 'This device gets its own revocable keys.'}
              </p>
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (deviceCount <= 0) return null;
  const fanOutSummary = formatFanOutModuleSummary(moduleUris);

  return (
    <div className="surface-card rounded-xl border border-border-default bg-surface-1 px-3.5 py-3">
      <div className="flex items-start gap-2.5 text-left">
        <input
          id={checkboxId}
          type="checkbox"
          aria-describedby={detailsId}
          className="mt-0.5 size-4 shrink-0 cursor-pointer rounded border-border-default accent-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          checked={checked}
          onChange={(event) => onChange(event.target.checked)}
        />
        <div className="min-w-0 flex-1 space-y-1">
          <label
            htmlFor={checkboxId}
            className="block cursor-pointer text-sm font-medium leading-snug text-text-primary"
          >
            Also approve on your {deviceCount} other active {originDisplay} {deviceCount === 1 ? 'device' : 'devices'}
          </label>
          <p id={detailsId} className="text-xs leading-relaxed text-text-tertiary">
            {fanOutSummary ? `${fanOutSummary}. ` : ''}
            Your other signed-in devices will receive these permissions automatically, each with its own revocable keys.
          </p>
        </div>
      </div>
    </div>
  );
}
