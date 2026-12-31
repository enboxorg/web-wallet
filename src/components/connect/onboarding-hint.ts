export interface OnboardingDecisionHintParams {
  intro: string;
  needsInvite: boolean;
  needsTerms: boolean;
  isChecking: boolean;
  hasGateError: boolean;
}

export function getOnboardingDecisionHint({
  intro,
  needsInvite,
  needsTerms,
  isChecking,
  hasGateError,
}: OnboardingDecisionHintParams): string {
  if (hasGateError || isChecking) return intro;
  if (needsInvite && needsTerms) {
    return 'Enter your invite code and accept the node terms above to activate Enbox Cloud storage, or switch to a free dev or self-hosted DWN in Network options.';
  }
  if (needsInvite) {
    return 'Enter your invite code above to activate Enbox Cloud storage, or switch to a free dev or self-hosted DWN in Network options.';
  }
  if (needsTerms) {
    return 'Review and accept the node terms above, then create your wallet.';
  }
  return `${intro} Nothing else to fill in.`;
}
