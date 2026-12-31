import { useState, useCallback } from 'react';
import { KeyRound, ShieldCheck } from 'lucide-react';
import { DwnEndpointEditor } from '@/components/ui/DwnEndpointEditor';
import { TermsOfServiceBox } from '@/components/ui/TermsOfServiceBox';
import { PinInput } from '@/components/ui/PinInput';
import { SeedPhraseInput } from '@/components/ui/SeedPhraseInput';
import { Button } from '@/components/ui/Button';
import { Loader } from '@/components/ui/Loader';
import { StepIndicator } from '@/components/ui/StepIndicator';
import { PIN_LENGTH } from '@/lib/constants';
import { getConfiguredDwnEndpoints } from '@/lib/dwn-endpoints';
import { useDwnEndpointGates } from '@/hooks/use-dwn-endpoint-gates';
import {
  canCreatePasskeyVault,
  isPasskeyVaultUnsupportedError,
  markPinAuthMethod,
  replacePasskeyVault,
  type WalletAuthMethod,
} from '@/lib/passkeys';
import type { WalletRestoreOptions } from '@/enbox/types';
import { AuthLayout } from '@/components/layout/AuthLayout';
import { EnboxLogo } from './EnboxLogo';

export interface RestoreWalletPageProps {
  onRestore: (
    phrase: string,
    password: string,
    options?: WalletRestoreOptions,
  ) => Promise<void>;
  isLoading: boolean;
  error: string | null;
  onBack?: () => void;
  allowEndpointSelection?: boolean;
}

type Step = 'phrase' | 'endpoints' | 'security-method' | 'create-pin' | 'confirm-pin';

export function RestoreWalletPage({
  onRestore,
  isLoading,
  error,
  onBack,
  allowEndpointSelection = true,
}: RestoreWalletPageProps) {
  const [passkeyAvailable, setPasskeyAvailable] = useState(canCreatePasskeyVault);
  const [step, setStep] = useState<Step>('phrase');
  const [authMethod, setAuthMethod] = useState<WalletAuthMethod>(
    passkeyAvailable ? 'passkey' : 'pin',
  );
  const [phrase, setPhrase] = useState('');
  const [dwnEndpoints, setDwnEndpoints] = useState<string[]>(getConfiguredDwnEndpoints);
  const [isEndpointOverrideEnabled, setIsEndpointOverrideEnabled] = useState(false);
  const [verifyingEndpoints, setVerifyingEndpoints] = useState(false);
  const [confirmedOverride, setConfirmedOverride] = useState<
    Pick<WalletRestoreOptions, 'dwnEndpoints' | 'serverInfoByEndpoint' | 'acceptedTermsHashesByEndpoint'> | undefined
  >(undefined);
  const [pin, setPin] = useState('');
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const [localLoading, setLocalLoading] = useState(false);

  const gates = useDwnEndpointGates(dwnEndpoints, {
    enabled: step === 'endpoints' && isEndpointOverrideEnabled,
  });

  const handlePhraseSubmit = useCallback((value: string) => {
    setPhrase(value);
    setLocalError(null);
    setStep(allowEndpointSelection
      ? 'endpoints'
      : passkeyAvailable ? 'security-method' : 'create-pin');
  }, [allowEndpointSelection, passkeyAvailable]);

  const handleEndpointsContinue = useCallback(async () => {
    if (!isEndpointOverrideEnabled) {
      setConfirmedOverride(undefined);
      setLocalError(null);
      setStep(passkeyAvailable ? 'security-method' : 'create-pin');
      return;
    }
    setVerifyingEndpoints(true);
    setLocalError(null);
    try {
      const verified = await gates.verifyForSubmit();
      if (!verified.ok) { setLocalError(verified.message); return; }
      setConfirmedOverride({ dwnEndpoints: verified.snapshot.confirmedEndpoints, ...verified.registrationOptions });
      setStep(passkeyAvailable ? 'security-method' : 'create-pin');
    } finally {
      setVerifyingEndpoints(false);
    }
  }, [gates, isEndpointOverrideEnabled, passkeyAvailable]);

  const handlePinCreated = useCallback((value: string) => {
    setAuthMethod('pin');
    setPin(value);
    setStep('confirm-pin');
  }, []);

  const handlePinConfirmed = useCallback(
    async (value: string) => {
      if (value !== pin) {
        setConfirmError('PINs do not match. Try again.');
        return;
      }
      setConfirmError(null);
      setLocalError(null);
      try {
        await onRestore(
          phrase,
          pin,
          isEndpointOverrideEnabled ? (confirmedOverride ?? { dwnEndpoints }) : undefined,
        );
        markPinAuthMethod();
      } catch (err) {
        setLocalError(err instanceof Error ? err.message : 'Failed to restore wallet');
      }
    },
    [confirmedOverride, dwnEndpoints, isEndpointOverrideEnabled, pin, phrase, onRestore],
  );

  const handleUsePasskey = useCallback(async () => {
    setAuthMethod('passkey');
    setPin('');
    setConfirmError(null);
    setLocalError(null);
    setLocalLoading(true);
    try {
      await replacePasskeyVault(
        (password, onVaultPasswordCommitted) => onRestore(
          phrase,
          password,
          {
            ...(isEndpointOverrideEnabled ? (confirmedOverride ?? { dwnEndpoints }) : {}),
            onVaultPasswordCommitted,
          },
        ),
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to restore wallet';
      setLocalError(message);
      if (isPasskeyVaultUnsupportedError(err)) {
        setPasskeyAvailable(false);
        setAuthMethod('pin');
        setPin('');
        setStep('create-pin');
      }
    } finally {
      setLocalLoading(false);
    }
  }, [confirmedOverride, dwnEndpoints, isEndpointOverrideEnabled, onRestore, phrase]);

  const handleUsePin = useCallback(() => {
    setAuthMethod('pin');
    setPin('');
    setConfirmError(null);
    setLocalError(null);
    setStep('create-pin');
  }, []);

  const handleBack = useCallback(() => {
    setConfirmError(null);
    setLocalError(null);
    if (step === 'phrase' && onBack) {
      onBack();
    } else if (step === 'endpoints') {
      setStep('phrase');
    } else if (step === 'security-method') {
      setStep(allowEndpointSelection ? 'endpoints' : 'phrase');
    } else if (step === 'create-pin') {
      setPin('');
      setStep(passkeyAvailable
        ? 'security-method'
        : allowEndpointSelection ? 'endpoints' : 'phrase');
    } else if (step === 'confirm-pin') {
      setPin('');
      setStep('create-pin');
    }
  }, [allowEndpointSelection, passkeyAvailable, step, onBack]);

  if (isLoading && !localLoading) {
    return <Loader message="Restoring your wallet..." fullScreen />;
  }

  const progress = getStepProgress(step, authMethod, passkeyAvailable, allowEndpointSelection);
  const displayedError = localError ?? error;

  return (
    <AuthLayout align="start">
      <div className="flex w-full flex-col items-center gap-8">
        <EnboxLogo size="sm" />

        <StepIndicator current={progress.current} total={progress.total} />

        {step === 'phrase' && (
          <div className="flex flex-col items-center gap-6 w-full">
            <div className="flex flex-col items-center gap-2">
              <h1 className="text-2xl font-semibold tracking-tight text-text-primary">
                Restore your wallet
              </h1>
              <p className="text-sm text-text-secondary text-center">
                Enter your recovery phrase to restore your wallet and the profiles
                that synced from it.
              </p>
            </div>

            <SeedPhraseInput onSubmit={handlePhraseSubmit} />

            {onBack && (
              <Button variant="ghost" onClick={onBack}>
                Back
              </Button>
            )}
          </div>
        )}

        {step === 'endpoints' && (
          <div className="flex w-full flex-col items-center gap-6">
            <div className="flex flex-col items-center gap-2 text-center">
              <h1 className="text-2xl font-semibold tracking-tight text-text-primary">
                Recovery servers
              </h1>
              <p className="text-sm text-text-secondary">
                By default, recovery uses the sync servers recorded with your wallet. Only change them if you know your data is elsewhere.
              </p>
            </div>

            {isEndpointOverrideEnabled ? (
              <div className="flex w-full flex-col gap-3">
                <p className="text-sm text-text-secondary">
                  These endpoints will deliberately replace the endpoints discovered during recovery.
                </p>
                <DwnEndpointEditor
                  endpoints={dwnEndpoints}
                  gateEntries={gates.entries}
                  onRetryEndpoint={gates.retryEndpoint}
                  disabled={verifyingEndpoints}
                  onChange={(next) => { setDwnEndpoints(next); setConfirmedOverride(undefined); setLocalError(null); }}
                />
                {gates.blockingMessage && <p className="text-sm text-error" role="alert">{gates.blockingMessage}</p>}
                <TermsOfServiceBox
                  termsEndpoints={gates.termsEndpoints}
                  acceptedHashes={gates.acceptedTerms}
                  disabled={verifyingEndpoints}
                  onToggle={(ep, hash, acc) => { setLocalError(null); gates.toggleTerms(ep, hash, acc); }}
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={verifyingEndpoints}
                  onClick={() => {
                    setIsEndpointOverrideEnabled(false);
                    setConfirmedOverride(undefined);
                    setLocalError(null);
                  }}
                  className="self-start"
                >
                  Use endpoints from DID document
                </Button>
              </div>
            ) : (
              <Button
                type="button"
                variant="secondary"
                onClick={() => setIsEndpointOverrideEnabled(true)}
              >
                Enter replacement endpoints
              </Button>
            )}

            {localError && (
              <p className="text-sm text-error" role="alert">
                {localError}
              </p>
            )}

            <div className="flex gap-3">
              <Button variant="ghost" onClick={handleBack} disabled={verifyingEndpoints}>
                Back
              </Button>
              <Button
                onClick={() => void handleEndpointsContinue()}
                loading={verifyingEndpoints}
                disabled={isEndpointOverrideEnabled && (gates.hasBlockingIssues || gates.unacceptedTerms)}
              >
                Continue
              </Button>
            </div>
          </div>
        )}

        {step === 'security-method' && (
          <div className="flex w-full flex-col items-center gap-6">
            <div className="flex flex-col items-center gap-2 text-center">
              <h1 className="text-2xl font-semibold tracking-tight text-text-primary">
                Secure Wallet
              </h1>
              <p className="text-sm text-text-secondary">
                Choose how to unlock this restored wallet
              </p>
            </div>

            <div className="flex w-full flex-col gap-3">
              <Button
                onClick={handleUsePasskey}
                loading={localLoading || isLoading}
                disabled={localLoading || isLoading}
                className="w-full justify-start text-left"
                size="lg"
                autoFocus
              >
                <KeyRound className="h-5 w-5 shrink-0" />
                <span className="flex min-w-0 flex-col items-start">
                  <span>Use passkey</span>
                  <span className="text-xs font-normal opacity-80">
                    Recommended for this device
                  </span>
                </span>
              </Button>
              <Button
                variant="secondary"
                onClick={handleUsePin}
                disabled={localLoading || isLoading}
                className="w-full justify-start text-left"
                size="lg"
              >
                <ShieldCheck className="h-5 w-5 shrink-0" />
                <span className="flex min-w-0 flex-col items-start">
                  <span>Use PIN instead</span>
                  <span className="text-xs font-normal text-text-tertiary">
                    Enter a 4 digit PIN to unlock
                  </span>
                </span>
              </Button>
            </div>

            {displayedError && (
              <p className="text-sm text-error" role="alert">
                {displayedError}
              </p>
            )}

            <Button variant="ghost" onClick={handleBack} disabled={localLoading || isLoading}>
              Back
            </Button>
          </div>
        )}

        {step === 'create-pin' && (
          <div className="flex flex-col items-center gap-6">
            <div className="flex flex-col items-center gap-2">
              <h1 className="text-2xl font-semibold tracking-tight text-text-primary">
                Create PIN
              </h1>
              <p className="text-sm text-text-secondary">
                Create a PIN to secure your restored wallet
              </p>
            </div>

            <PinInput
              length={PIN_LENGTH}
              onComplete={handlePinCreated}
              autoFocus
            />

            {localError && (
              <p className="max-w-xs text-center text-sm text-error" role="alert">
                {localError}
              </p>
            )}

            <Button variant="ghost" onClick={handleBack}>
              Back
            </Button>
          </div>
        )}

        {step === 'confirm-pin' && (
          <div className="flex flex-col items-center gap-6">
            <div className="flex flex-col items-center gap-2">
              <h1 className="text-2xl font-semibold tracking-tight text-text-primary">
                Confirm PIN
              </h1>
              <p className="text-sm text-text-secondary">
                Enter your PIN again to confirm
              </p>
            </div>

            <PinInput
              length={PIN_LENGTH}
              onComplete={handlePinConfirmed}
              error={!!confirmError}
              autoFocus
            />

            {confirmError && (
              <p className="text-sm text-error" role="alert">
                {confirmError}
              </p>
            )}

            {displayedError && (
              <p className="text-sm text-error" role="alert">
                {displayedError}
              </p>
            )}

            <Button variant="ghost" onClick={handleBack}>
              Back
            </Button>
          </div>
        )}
      </div>
    </AuthLayout>
  );
}

function getStepProgress(
  step: Step,
  authMethod: WalletAuthMethod,
  passkeyAvailable: boolean,
  allowEndpointSelection: boolean,
): { current: number; total: number } {
  const prefix: Step[] = allowEndpointSelection ? ['phrase', 'endpoints'] : ['phrase'];
  let visibleSteps: Step[];
  if (!passkeyAvailable) {
    visibleSteps = [...prefix, 'create-pin', 'confirm-pin'];
  } else if (authMethod === 'passkey') {
    visibleSteps = [...prefix, 'security-method'];
  } else {
    visibleSteps = [...prefix, 'security-method', 'create-pin', 'confirm-pin'];
  }
  return {
    current: Math.max(0, visibleSteps.indexOf(step)),
    total: visibleSteps.length,
  };
}
