/**
 * Final confirmation before the wallet replaces one or more installed module
 * definitions during a connect approval override. The opt-in checkbox in
 * {@link PermissionDisplay} unlocks approval; this dialog is the last gate,
 * spelling out exactly which modules will be replaced before the owner
 * reconfigure runs.
 */
import { RefreshCw } from 'lucide-react';
import type { DwnModuleDefinition } from '@enbox/agent';

import { Dialog } from '@/components/ui/Dialog';
import { Button } from '@/components/ui/Button';
import { ModuleUri } from '@/components/modules/ModuleUri';
import { describeModule } from '@/lib/module-names';

interface ModuleOverrideConfirmDialogProps {
  open: boolean;
  /** URIs of the modules that will be replaced. */
  modules: string[];
  /** Installed owner module definitions keyed by module URI. */
  installedModuleDefinitions?: Record<string, DwnModuleDefinition>;
  onConfirm: () => void;
  onCancel: () => void;
}

export function ModuleOverrideConfirmDialog({
  open,
  modules,
  installedModuleDefinitions,
  onConfirm,
  onCancel,
}: ModuleOverrideConfirmDialogProps) {
  const many = modules.length > 1;

  return (
    <Dialog open={open} onClose={onCancel} title="Replace installed module setup?">
      <div className="space-y-4">
        <p className="text-sm leading-relaxed text-text-secondary">
          The wallet will replace {many ? 'these installed module definitions' : 'this installed module definition'} with
          the app&apos;s version on this profile and its DWN endpoints before connecting. This change is
          kept even if the connection does not finish.
        </p>

        <ul className="space-y-2">
          {modules.map((uri) => (
            <li key={uri} className="rounded-xl border border-border-default bg-surface-2 px-3.5 py-2.5">
              <p className="text-sm font-medium text-text-primary">
                {describeModule(uri, installedModuleDefinitions?.[uri]).name}
              </p>
              <ModuleUri uri={uri} className="mt-0.5" />
            </li>
          ))}
        </ul>

        <div className="flex flex-col gap-2 sm:flex-row-reverse">
          <Button className="w-full sm:flex-1" onClick={onConfirm}>
            <RefreshCw className="h-4 w-4" />
            Replace &amp; connect
          </Button>
          <Button variant="secondary" className="w-full sm:flex-1" onClick={onCancel}>
            Cancel
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
