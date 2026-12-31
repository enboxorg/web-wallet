import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

import { getOnboardingDecisionHint } from '../onboarding-hint';
import { StarterStorageInviteBox } from '../StarterStorageInviteBox';

describe('StarterStorageInviteBox & onboarding hint copy', () => {
  it('renders invite-only coming-soon guidance with a safe dev-wallet.enbox.id link', () => {
    render(
      <StarterStorageInviteBox
        blindEndpointCount={2}
        inviteCode=""
        onInviteCodeChange={vi.fn()}
        preview={null}
        onPreviewChange={vi.fn()}
      />,
    );

    expect(
      screen.getByText(/invite-only during preview — an invite portal is coming soon/i),
    ).toBeInTheDocument();

    const devLink = screen.getByRole('link', { name: 'dev-wallet.enbox.id' });
    expect(devLink).toHaveAttribute('href', 'https://dev-wallet.enbox.id');
    expect(devLink).toHaveAttribute('target', '_blank');
    expect(devLink).toHaveAttribute('rel', 'noopener noreferrer');
  });

  it('omits "Nothing else to fill in." whenever an invite code, ToS acceptance, probe, or gate error is active', () => {
    const intro = 'New to Enbox? This sets up a wallet and profile on this device, then connects it to Tasks.';

    expect(getOnboardingDecisionHint({
      intro, needsInvite: false, needsTerms: false, isChecking: false, hasGateError: false,
    })).toBe(`${intro} Nothing else to fill in.`);

    const inviteHint = getOnboardingDecisionHint({
      intro, needsInvite: true, needsTerms: false, isChecking: false, hasGateError: false,
    });
    expect(inviteHint).not.toMatch(/Nothing else to fill in/i);
    expect(inviteHint).toMatch(/Enter your invite code/i);
    expect(inviteHint).toMatch(/Network options/i);

    const termsHint = getOnboardingDecisionHint({
      intro, needsInvite: false, needsTerms: true, isChecking: false, hasGateError: false,
    });
    expect(termsHint).not.toMatch(/Nothing else to fill in/i);
    expect(termsHint).toMatch(/Review and accept the node terms/i);

    const bothHint = getOnboardingDecisionHint({
      intro, needsInvite: true, needsTerms: true, isChecking: false, hasGateError: false,
    });
    expect(bothHint).not.toMatch(/Nothing else to fill in/i);
    expect(bothHint).toMatch(/invite code and accept the node terms/i);

    expect(getOnboardingDecisionHint({
      intro, needsInvite: false, needsTerms: false, isChecking: true, hasGateError: false,
    })).toBe(intro);

    expect(getOnboardingDecisionHint({
      intro, needsInvite: false, needsTerms: false, isChecking: false, hasGateError: true,
    })).toBe(intro);
  });
});
