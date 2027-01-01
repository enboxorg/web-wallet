export interface OnboardingDecisionHintParams {
  intro: string;
  needsInvite: boolean;
  hasValidatedInvite?: boolean;
  needsTerms: boolean;
  hasAcceptedTerms?: boolean;
  isEnboxCloudStorage?: boolean;
  isChecking: boolean;
  hasGateError: boolean;
}

export function getOnboardingDecisionHint({
  intro,
  needsInvite,
  hasValidatedInvite = false,
  needsTerms,
  hasAcceptedTerms = false,
  isEnboxCloudStorage = true,
  isChecking,
  hasGateError,
}: OnboardingDecisionHintParams): string {
  if (hasGateError || isChecking) return intro;
  const storageTarget = isEnboxCloudStorage ? 'Enbox Cloud storage' : 'cloud storage';
  if (needsInvite && needsTerms) {
    return `Enter your invite code and accept the node terms above to activate ${storageTarget}, or switch to a free dev or self-hosted DWN in Network options.`;
  }
  if (needsInvite) {
    return `Enter your invite code above to activate ${storageTarget}, or switch to a free dev or self-hosted DWN in Network options.`;
  }
  if (needsTerms) {
    return 'Review and accept the node terms above, then create your wallet.';
  }
  if (hasValidatedInvite || hasAcceptedTerms) {
    return 'Everything above is ready — create your wallet to continue.';
  }
  return `${intro} Nothing else to fill in.`;
}
