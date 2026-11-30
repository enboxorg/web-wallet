import { type ReactNode, useId } from 'react';
import {
  getSortedPermissionActions,
  visibleActions,
} from '@/components/connect/connect-scope-display';
import type { InheritedModulePlan } from '@/features/connect/cross-device-grants';
import { getModuleName, parseModuleUri } from '@/lib/module-names';

type CrossDeviceSyncOptionBaseProps = {
  originDisplay: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
};

export type CrossDeviceSyncOptionProps = CrossDeviceSyncOptionBaseProps & (
  | {
    mode: 'inherit';
    inheritedModules: readonly InheritedModulePlan[];
  }
  | {
    mode: 'fanout';
    moduleUris: readonly string[];
    deviceCount: number;
  }
);

export interface CrossDeviceSyncOptionsProps {
  originDisplay?: string;
  inheritanceModules?: readonly InheritedModulePlan[];
  inheritChecked: boolean;
  onInheritChange: (checked: boolean) => void;
  fanOutDeviceCount?: number;
  fanOutModuleUris?: readonly string[];
  fanOutChecked: boolean;
  onFanOutChange: (checked: boolean) => void;
}

const MAX_LISTED_ITEMS = 4;

function deduplicateInheritedModules(
  inheritedModules: readonly InheritedModulePlan[],
): InheritedModulePlan[] {
  const byUri = new Map<string, InheritedModulePlan>();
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

function CheckboxOptionCard({
  checked,
  onChange,
  label,
  children,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: string;
  children: ReactNode;
}) {
  const checkboxId = useId();
  const detailsId = useId();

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
            {label}
          </label>
          <div id={detailsId} className="space-y-1.5 text-xs leading-relaxed text-text-tertiary">
            {children}
          </div>
        </div>
      </div>
    </div>
  );
}

export function CrossDeviceSyncOption(props: CrossDeviceSyncOptionProps) {
  const { originDisplay, checked, onChange } = props;

  if (props.mode === 'inherit') {
    const items = deduplicateInheritedModules(props.inheritedModules);
    const count = items.length;
    if (count === 0) return null;

    const visibleItems = items.slice(0, MAX_LISTED_ITEMS);
    const remainingCount = count - visibleItems.length;
    const includesRead = items.some((item) =>
      item.scopes.some((scope) => scope.interface === 'Records' && scope.method === 'Read'),
    );

    return (
      <CheckboxOptionCard
        checked={checked}
        onChange={onChange}
        label={`Also carry over ${count} previously approved ${count === 1 ? 'collection' : 'collections'} for ${originDisplay}`}
      >
        <ul className="space-y-1">
          {visibleItems.map((item) => {
            const name = getModuleName(item.moduleUri);
            const { shortUri } = parseModuleUri(item.moduleUri);
            const actionsLabel = visibleActions(getSortedPermissionActions(item.scopes))
              .map((action) => action.label)
              .join(', ');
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
        {remainingCount > 0 && <p>and {remainingCount} more</p>}
        <p>
          {includesRead
            ? 'Includes decryption keys where encrypted. This device gets its own revocable keys.'
            : 'This device gets its own revocable keys.'}
        </p>
      </CheckboxOptionCard>
    );
  }

  if (props.deviceCount <= 0) return null;
  const fanOutSummary = formatFanOutModuleSummary(props.moduleUris);

  return (
    <CheckboxOptionCard
      checked={checked}
      onChange={onChange}
      label={`Also approve on your ${props.deviceCount} other active ${originDisplay} ${props.deviceCount === 1 ? 'device' : 'devices'}`}
    >
      <p>
        {fanOutSummary ? `${fanOutSummary}. ` : ''}
        Your other signed-in devices will receive these permissions automatically, each with its own revocable keys.
      </p>
    </CheckboxOptionCard>
  );
}

export function CrossDeviceSyncOptions({
  originDisplay,
  inheritanceModules,
  inheritChecked,
  onInheritChange,
  fanOutDeviceCount = 0,
  fanOutModuleUris = [],
  fanOutChecked,
  onFanOutChange,
}: CrossDeviceSyncOptionsProps) {
  if (!originDisplay) return null;

  return (
    <>
      {inheritanceModules && inheritanceModules.length > 0 && (
        <CrossDeviceSyncOption
          mode="inherit"
          originDisplay={originDisplay}
          inheritedModules={inheritanceModules}
          checked={inheritChecked}
          onChange={onInheritChange}
        />
      )}
      {fanOutDeviceCount > 0 && (
        <CrossDeviceSyncOption
          mode="fanout"
          originDisplay={originDisplay}
          deviceCount={fanOutDeviceCount}
          moduleUris={fanOutModuleUris}
          checked={fanOutChecked}
          onChange={onFanOutChange}
        />
      )}
    </>
  );
}
