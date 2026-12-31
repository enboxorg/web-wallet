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
import { TermsOfServiceBox } from '@/components/ui/TermsOfServiceBox';
import { StarterStorageInviteBox } from '@/components/connect/StarterStorageInviteBox';
import { PIN_LENGTH } from '@/lib/constants';
import {
  getConfiguredDwnEndpoints,
  isDevWallet,
} from '@/lib/dwn-endpoints';
import { markJustOnboarded, type PendingRegistrationContext } from '@/lib/auto-identity';
import type { InvitePreview } from '@/lib/blind-tokens';
import { validateStarterInviteCode } from '@/features/connect/starter-storage-handoff';
import { useDwnEndpointGates } from '@/hooks/use-dwn-endpoint-gates';
import {
  createPasskeyVault,
  isPasskeyVaultUnsupportedError,
  markPinAuthMethod,
} from '@/lib/passkeys';
import { AuthLayout } from '@/components/layout/AuthLayout';
import { EnboxLogo } from './EnboxLogo';

export interface WelcomeSetupRegistrationContext extends PendingRegistrationContext {
  blindEndpoints?: string[];
  creditsPerBlockRound?: number;
}

export interface WelcomeScreenProps {
  onSetup: (
    password: string,
    dwnEndpoints: string[],
    inviteCode?: string,
    registrationContext?: WelcomeSetupRegistrationContext,
  ) => Promise<string | undefined>;
  isLoading: boolean;
  error: string | null;
  onSwitchToRestore?: () => void;
}

type Step = 'welcome' | 'pin-create' | 'pin-confirm';

interface VerifiedWelcomeSetup {
  endpoints: string[];
  inviteCode?: string;
  context?: WelcomeSetupRegistrationContext;
}

export function WelcomeScreen({ onSetup, isLoading, error, onSwitchToRestore }: WelcomeScreenProps) {
  const [step, setStep] = useState<Step>('welcome');
  const [pin, setPin] = useState('');
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [dwnEndpoints, setDwnEndpoints] = useState<string[]>(getConfiguredDwnEndpoints);
  const [inviteCode, setInviteCode] = useState('');
  const [invitePreview, setInvitePreview] = useState<InvitePreview | null>(null);

  const gates = useDwnEndpointGates(dwnEndpoints);

  const prepareSetup = useCallback(async (): Promise<VerifiedWelcomeSetup> => {
    const verified = await gates.verifyForSubmit();
    if (!verified.ok) throw new Error(verified.message);
    const { snapshot } = verified;
    if (snapshot.incompatibleMintMessage) throw new Error(snapshot.incompatibleMintMessage);
    if (snapshot.priceUnavailableMessage) throw new Error(snapshot.priceUnavailableMessage);

    let resolvedInvite: string | undefined;
    if (snapshot.creditEndpoints.length > 0) {
      try {
        const validated = await validateStarterInviteCode({
          inviteCode,
          blindEndpointsCount: snapshot.requiredCredits,
          cachedPreview: invitePreview,
        });
        setInvitePreview(validated.preview);
        resolvedInvite = validated.inviteCode;
      } catch (err) {
        setInvitePreview(null);
        throw err;
      }
    }

    const hasContext = Boolean(verified.registrationOptions) || snapshot.creditEndpoints.length > 0;
    return {
      endpoints: snapshot.confirmedEndpoints,
      inviteCode: resolvedInvite,
      context: hasContext
        ? { ...verified.registrationOptions, blindEndpoints: snapshot.creditEndpoints, creditsPerBlockRound: snapshot.requiredCredits }
        : undefined,
    };
  }, [gates, inviteCode, invitePreview]);

  const finishSetup = useCallback(
    async (password: string, viaPasskey: boolean, verified: VerifiedWelcomeSetup) => {
      setStatusMessage(
        verified.inviteCode ? 'Creating your wallet and applying invite...' : 'Creating your wallet...',
      );
      markJustOnboarded();
      if (verified.context) {
        await onSetup(password, verified.endpoints, verified.inviteCode, verified.context);
      } else if (verified.inviteCode) {
        await onSetup(password, verified.endpoints, verified.inviteCode);
      } else {
        await onSetup(password, verified.endpoints);
      }
      if (!viaPasskey) {
        markPinAuthMethod();
      }
    },
    [onSetup],
  );

  /** Happy path: one tap → passkey → vault. */
  const handleCreate = useCallback(async () => {
    if (busy || isLoading) return;
    setLocalError(null);
    setBusy(true);
    try {
      const verified = await prepareSetup();
      await createPasskeyVault((password) => finishSetup(password, true, verified));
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
  }, [busy, isLoading, prepareSetup, finishSetup]);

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
        const verified = await prepareSetup();
        await finishSetup(pin, false, verified);
      } catch (err) {
        setStatusMessage(null);
        setLocalError(err instanceof Error ? err.message : 'Failed to create wallet');
        setStep('welcome');
        setPin('');
      } finally {
        setBusy(false);
      }
    },
    [pin, prepareSetup, finishSetup],
  );

  const displayedError = localError ?? error;
  const creditBlock = gates.incompatibleMintMessage ?? gates.priceUnavailableMessage;
  const gateAlert = gates.blockingMessage ?? creditBlock;
  const working = busy || isLoading;
  const submitDisabled = gates.hasBlockingIssues || Boolean(creditBlock) || gates.unacceptedTerms;
  const retryableEntries = gates.entries.filter((e) => e.status === 'unreachable' || e.blindTariffStatus === 'unavailable');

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

            {gateAlert && (
              <div className="flex w-full flex-col items-center gap-2 text-center">
                <p className="text-sm text-error" role="alert">
                  {gateAlert}
                </p>
                {gates.priceUnavailableMessage && retryableEntries.length > 0 && (
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    disabled={working}
                    onClick={() => retryableEntries.forEach((e) => gates.retryEndpoint(e.raw))}
                  >
                    Retry
                  </Button>
                )}
              </div>
            )}

            <TermsOfServiceBox
              termsEndpoints={gates.termsEndpoints}
              acceptedHashes={gates.acceptedTerms}
              disabled={working}
              onToggle={(ep, hash, acc) => { setLocalError(null); gates.toggleTerms(ep, hash, acc); }}
            />

            {!creditBlock && gates.creditEndpoints.length > 0 && (
              <StarterStorageInviteBox
                blindEndpointCount={gates.requiredCredits}
                creditEndpoints={gates.creditEndpoints}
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
                disabled={submitDisabled}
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
              gateEntries={gates.entries}
              onRetryEndpoint={gates.retryEndpoint}
              disabled={working}
              onChange={(next) => { setDwnEndpoints(next); setLocalError(null); }}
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
