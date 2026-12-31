/**
 * WelcomeScreen — one-tap wallet creation.
 *
 * The happy path is a single tap: "Create my wallet" runs the passkey
 * ceremony, derives a random vault password wrapped by the passkey,
 * and connects the vault. Devices without passkey support fall back
 * to a 4-digit PIN (create + confirm). DWN endpoints stay on sensible
 * defaults behind a "Network options" disclosure.
 *
 * Replaces the multi-step SetupScreen (security method → PIN → confirm
 * → endpoints) with a zero-decision default.
 */

import { useCallback, useState } from 'react';
import { Fingerprint, ShieldCheck } from 'lucide-react';

import { Button } from '@/components/ui/Button';
import { PinInput } from '@/components/ui/PinInput';
import { Loader } from '@/components/ui/Loader';
import { NetworkOptionsDisclosure } from '@/components/ui/DwnEndpointEditor';
import { StarterStorageInviteBox } from '@/components/connect/StarterStorageInviteBox';
import { PIN_LENGTH } from '@/lib/constants';
import {
  getConfiguredDwnEndpoints,
  getDwnEndpointValidationError,
  isDevWallet,
} from '@/lib/dwn-endpoints';
import { markJustOnboarded } from '@/lib/auto-identity';
import type { InvitePreview } from '@/lib/blind-tokens';
import { validateStarterInviteCode } from '@/features/connect/starter-storage-handoff';
import { useBlindTokenEndpoints } from '@/features/connect/use-blind-token-endpoints';
import {
  createPasskeyVault,
  isPasskeyVaultUnsupportedError,
  markPinAuthMethod,
} from '@/lib/passkeys';
import { AuthLayout } from '@/components/layout/AuthLayout';
import { EnboxLogo } from './EnboxLogo';

export interface WelcomeScreenProps {
  onSetup: (password: string, dwnEndpoints: string[], inviteCode?: string) => Promise<string | undefined>;
  isLoading: boolean;
  error: string | null;
  onSwitchToRestore?: () => void;
}

type Step = 'welcome' | 'pin-create' | 'pin-confirm';

export function WelcomeScreen({ onSetup, isLoading, error, onSwitchToRestore }: WelcomeScreenProps) {
  const [step, setStep] = useState<Step>('welcome');
  const [pin, setPin] = useState('');
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [dwnEndpoints, setDwnEndpoints] = useState<string[]>(getConfiguredDwnEndpoints);
  const { blindEndpoints, resolveBlindEndpoints } = useBlindTokenEndpoints(dwnEndpoints);
  const [inviteCode, setInviteCode] = useState('');
  const [invitePreview, setInvitePreview] = useState<InvitePreview | null>(null);

  const endpointsInvalid = getDwnEndpointValidationError(dwnEndpoints) !== null;

  const ensureInviteReady = useCallback(async (): Promise<string | undefined> => {
    const resolvedBlindEndpoints = await resolveBlindEndpoints();
    if (resolvedBlindEndpoints.length === 0) return undefined;
    try {
      const validated = await validateStarterInviteCode({
        inviteCode,
        blindEndpointsCount: resolvedBlindEndpoints.length,
        cachedPreview: invitePreview,
      });
      setInvitePreview(validated.preview);
      return validated.inviteCode;
    } catch (err) {
      setInvitePreview(null);
      throw err;
    }
  }, [inviteCode, invitePreview, resolveBlindEndpoints]);

  const finishSetup = useCallback(
    async (password: string, viaPasskey: boolean, resolvedInvite?: string) => {
      setStatusMessage(
        resolvedInvite ? 'Creating your wallet and applying invite...' : 'Creating your wallet...',
      );
      markJustOnboarded();
      await (resolvedInvite ? onSetup(password, dwnEndpoints, resolvedInvite) : onSetup(password, dwnEndpoints));
      if (!viaPasskey) {
        markPinAuthMethod();
      }
    },
    [onSetup, dwnEndpoints],
  );

  /** Happy path: one tap → passkey → vault. */
  const handleCreate = useCallback(async () => {
    if (busy || isLoading) return;
    setLocalError(null);
    setBusy(true);
    try {
      const resolvedInvite = await ensureInviteReady();
      await createPasskeyVault((password) => finishSetup(password, true, resolvedInvite));
    } catch (err) {
      setStatusMessage(null);
      if (isPasskeyVaultUnsupportedError(err)) {
        // Passkey provider can't wrap the vault — fall back to PIN
        setStep('pin-create');
        return;
      }
      const message = err instanceof Error ? err.message : 'Failed to create wallet';
      // A cancelled passkey prompt isn't an error worth shouting about
      setLocalError(/cancelled/i.test(message) ? null : message);
    } finally {
      setBusy(false);
    }
  }, [busy, isLoading, ensureInviteReady, finishSetup]);

  const handlePinCreated = useCallback((value: string) => {
    setPin(value);
    setConfirmError(null);
    setStep('pin-confirm');
  }, []);

  const handlePinConfirmed = useCallback(
    async (value: string) => {
      if (value !== pin) {
        setConfirmError('PINs do not match. Try again.');
        return;
      }
      setConfirmError(null);
      setBusy(true);
      try {
        const resolvedInvite = await ensureInviteReady();
        await finishSetup(pin, false, resolvedInvite);
      } catch (err) {
        setStatusMessage(null);
        setLocalError(err instanceof Error ? err.message : 'Failed to create wallet');
        setStep('pin-create');
        setPin('');
      } finally {
        setBusy(false);
      }
    },
    [pin, ensureInviteReady, finishSetup],
  );

  const displayedError = localError ?? error;
  const working = busy || isLoading;

  return (
    <AuthLayout>
      <div className="flex w-full flex-col items-center gap-9">
        <EnboxLogo halo />

        {working && statusMessage ? (
          <Loader message={statusMessage} className="relative" />
        ) : step === 'welcome' ? (
          <div className="relative flex w-full flex-col items-center gap-7">
            <div className="flex flex-col items-center gap-3 text-center">
              <h1 className="bg-gradient-to-b from-text-primary to-text-secondary bg-clip-text text-[2rem] font-semibold leading-tight tracking-[-0.03em] text-transparent sm:text-[2.5rem]">
                Own your identity
              </h1>
              <p className="max-w-xs text-balance text-[15px] leading-relaxed text-text-secondary">
                One profile for all your apps, kept on your device.
              </p>
            </div>

            {isDevWallet() && (
              <p
                role="note"
                className="w-full rounded-xl border border-warning/30 bg-warning/[0.06] px-3.5 py-2.5 text-center text-xs leading-relaxed text-text-secondary"
              >
                Development wallet: data stored on the free dev DWN is ephemeral and may be wiped.
              </p>
            )}

            {blindEndpoints.length > 0 && (
              <StarterStorageInviteBox
                blindEndpointCount={blindEndpoints.length}
                inviteCode={inviteCode}
                onInviteCodeChange={(code) => {
                  setInviteCode(code);
                  setLocalError(null);
                }}
                preview={invitePreview}
                onPreviewChange={setInvitePreview}
              />
            )}

            <div className="flex w-full flex-col gap-3">
              <Button
                onClick={handleCreate}
                loading={working}
                disabled={endpointsInvalid}
                size="lg"
                className="w-full"
                autoFocus
              >
                <Fingerprint className="h-5 w-5 shrink-0" />
                Create my wallet
              </Button>
              {onSwitchToRestore && (
                <Button variant="ghost" onClick={onSwitchToRestore} disabled={working} className="w-full">
                  I already have a wallet
                </Button>
              )}
            </div>

            {displayedError && (
              <p className="max-w-xs text-center text-sm text-error" role="alert">
                {displayedError}
              </p>
            )}

            {/* Advanced: DWN endpoint selection, collapsed by default */}
            <NetworkOptionsDisclosure
              endpoints={dwnEndpoints}
              onChange={setDwnEndpoints}
            />
          </div>
        ) : (
          <div className="relative flex w-full flex-col items-center gap-7">
            <div className="flex flex-col items-center gap-2 text-center">
              <div className="flex items-center gap-2 text-accent">
                <ShieldCheck size={20} />
                <h1 className="text-2xl font-semibold tracking-tight text-text-primary">
                  {step === 'pin-create' ? 'Create a PIN' : 'Confirm your PIN'}
                </h1>
              </div>
              <p className="max-w-xs text-[15px] leading-relaxed text-text-secondary">
                {step === 'pin-create'
                  ? 'Passkeys are unavailable here, so secure your wallet with a PIN instead.'
                  : 'Enter your PIN again to confirm.'}
              </p>
            </div>

            <PinInput
              key={step}
              length={PIN_LENGTH}
              onComplete={step === 'pin-create' ? handlePinCreated : handlePinConfirmed}
              error={step === 'pin-confirm' && !!confirmError}
              disabled={working}
              autoFocus
            />

            {(confirmError ?? displayedError) && (
              <p className="max-w-xs text-center text-sm text-error" role="alert">
                {confirmError ?? displayedError}
              </p>
            )}

            <Button
              variant="ghost"
              onClick={() => {
                setPin('');
                setConfirmError(null);
                setStep(step === 'pin-confirm' ? 'pin-create' : 'welcome');
              }}
              disabled={working}
            >
              Back
            </Button>
          </div>
        )}
      </div>
    </AuthLayout>
  );
}
