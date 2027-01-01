import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

import type { InvitePreview } from '@/lib/blind-tokens';
import { areAllEnboxCloudEndpoints, hasEnboxCloudEndpoint, isEnboxCloudEndpoint } from '@/lib/dwn-gate';
import { getOnboardingDecisionHint } from '../onboarding-hint';
import { StarterStorageInviteBox } from '../StarterStorageInviteBox';

function StatefulInviteBox(props: {
  blindEndpointCount: number;
  creditEndpoints?: readonly string[];
  inConnectFlow?: boolean;
}) {
  const [inviteCode, setInviteCode] = useState('');
  const [preview, setPreview] = useState<InvitePreview | null>(null);
  return (
    <StarterStorageInviteBox
      blindEndpointCount={props.blindEndpointCount}
      creditEndpoints={props.creditEndpoints}
      inConnectFlow={props.inConnectFlow}
      inviteCode={inviteCode}
      onInviteCodeChange={setInviteCode}
      preview={preview}
      onPreviewChange={setPreview}
    />
  );
}

describe('StarterStorageInviteBox & onboarding hint copy', () => {
  it('distinguishes Enbox Cloud DWN endpoints from dev and third-party endpoints', () => {
    expect(isEnboxCloudEndpoint('https://cf-east.dwn.enbox.id')).toBe(true);
    expect(isEnboxCloudEndpoint('https://cf-west.dwn.enbox.id')).toBe(true);
    expect(isEnboxCloudEndpoint('https://dwn.enbox.id')).toBe(true);
    expect(isEnboxCloudEndpoint('https://dev.dwn.enbox.id')).toBe(false);
    expect(isEnboxCloudEndpoint('https://paid.example.com')).toBe(false);
    expect(isEnboxCloudEndpoint('https://dwn.enbox.id.attacker.example')).toBe(false);
    expect(isEnboxCloudEndpoint('not-a-url')).toBe(false);

    expect(hasEnboxCloudEndpoint(['https://paid.example.com'])).toBe(false);
    expect(hasEnboxCloudEndpoint(['https://paid.example.com', 'https://cf-east.dwn.enbox.id'])).toBe(true);

    expect(areAllEnboxCloudEndpoints(['https://cf-east.dwn.enbox.id', 'https://cf-west.dwn.enbox.id'])).toBe(true);
    expect(areAllEnboxCloudEndpoints(['https://cf-east.dwn.enbox.id', 'https://paid.example.com'])).toBe(false);
    expect(areAllEnboxCloudEndpoints(['https://paid.example.com'])).toBe(false);
    expect(areAllEnboxCloudEndpoints([])).toBe(false);
  });

  it('renders Enbox Cloud invite-portal coming-soon guidance with a safe dev-wallet.enbox.id link outside connect flows', () => {
    render(
      <StarterStorageInviteBox
        blindEndpointCount={2}
        creditEndpoints={['https://cf-east.dwn.enbox.id', 'https://cf-west.dwn.enbox.id']}
        inviteCode="ENBOX-GOOD"
        onInviteCodeChange={vi.fn()}
        preview={{ valid: true, credits: 2, remainingUses: 1, expiresAt: null, checkedCode: 'ENBOX-GOOD' }}
        onPreviewChange={vi.fn()}
      />,
    );

    expect(screen.getByText('Enbox Cloud storage invite')).toBeInTheDocument();
    expect(screen.getByText(/2 credit min, 50 MiB\/yr per credit/i)).toBeInTheDocument();
    expect(screen.getByText('2 cr · 50 MiB/yr')).toBeInTheDocument();
    expect(
      screen.getByText(/invite-only during preview — an invite portal is coming soon/i),
    ).toBeInTheDocument();

    const devLink = screen.getByRole('link', { name: 'dev-wallet.enbox.id' });
    expect(devLink).toHaveAttribute('href', 'https://dev-wallet.enbox.id');
    expect(devLink).toHaveAttribute('target', '_blank');
    expect(devLink).toHaveAttribute('rel', 'noopener noreferrer');
  });

  it('omits the new-tab dev-wallet.enbox.id link inside connect flows and directs users to Network options or Enbox Dev', () => {
    render(
      <StarterStorageInviteBox
        blindEndpointCount={2}
        creditEndpoints={['https://cf-east.dwn.enbox.id']}
        inConnectFlow
        inviteCode=""
        onInviteCodeChange={vi.fn()}
        preview={null}
        onPreviewChange={vi.fn()}
      />,
    );

    expect(
      screen.getByText(/invite-only during preview — an invite portal is coming soon/i),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/switch endpoints in Network options or return to the app and choose Enbox Dev/i),
    ).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /dev-wallet/i })).not.toBeInTheDocument();
  });

  it('uses generic credit copy without Enbox Cloud, invite-portal, or 50 MiB claims for third-party and mixed credit nodes', () => {
    const view = render(
      <StarterStorageInviteBox
        blindEndpointCount={2}
        creditEndpoints={['https://paid.example.com']}
        inConnectFlow
        inviteCode="THIRD-PARTY-2CR"
        onInviteCodeChange={vi.fn()}
        preview={{ valid: true, credits: 2, remainingUses: 1, expiresAt: null, checkedCode: 'THIRD-PARTY-2CR' }}
        onPreviewChange={vi.fn()}
      />,
    );

    expect(screen.getByText('Storage credit invite')).toBeInTheDocument();
    expect(screen.getByText('These DWN endpoints require storage credits (2 credit min).')).toBeInTheDocument();
    expect(screen.getByText('2 credits')).toBeInTheDocument();
    expect(
      screen.getByText(/Storage credits for these nodes require an invite code from their operator/i),
    ).toBeInTheDocument();
    expect(screen.queryByText(/50 MiB/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Enbox Cloud/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/invite portal/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /dev-wallet/i })).not.toBeInTheDocument();
    view.unmount();

    // Mixed Enbox Cloud + third-party nodes must also omit hardcoded 50 MiB/yr claims.
    render(
      <StarterStorageInviteBox
        blindEndpointCount={3}
        creditEndpoints={['https://cf-east.dwn.enbox.id', 'https://paid.example.com']}
        inviteCode="MIXED-3CR"
        onInviteCodeChange={vi.fn()}
        preview={{ valid: true, credits: 3, remainingUses: 1, expiresAt: null, checkedCode: 'MIXED-3CR' }}
        onPreviewChange={vi.fn()}
      />,
    );
    expect(screen.getByText('These DWN endpoints require storage credits (3 credit min).')).toBeInTheDocument();
    expect(screen.getByText('3 credits')).toBeInTheDocument();
    expect(screen.queryByText(/50 MiB/i)).not.toBeInTheDocument();
  });

  it('ignores stale Check responses when the input is cleared or replaced while validation is in flight', async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let releaseSecond!: () => void;
    const secondGate = new Promise<void>((resolve) => { releaseSecond = resolve; });
    let calls = 0;

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      calls += 1;
      if (calls === 1) {
        await firstGate;
      } else {
        await secondGate;
      }
      return new Response(
        JSON.stringify({ valid: true, credits: 2, remainingUses: 1, expiresAt: null }),
        { status: 200 },
      );
    });

    try {
      render(
        <StatefulInviteBox
          blindEndpointCount={2}
          creditEndpoints={['https://cf-east.dwn.enbox.id', 'https://cf-west.dwn.enbox.id']}
        />,
      );

      const input = screen.getByLabelText('Storage invite code');

      // (a) Clear input while Check is pending -> stale response must be ignored.
      fireEvent.change(input, { target: { value: 'ENBOX-OLD' } });
      fireEvent.click(screen.getByRole('button', { name: 'Check' }));
      fireEvent.change(input, { target: { value: '' } });
      releaseFirst();
      await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(screen.queryByText(/2 cr ·/i)).not.toBeInTheDocument();

      // (b) Replace input with a different code while Check is pending -> stale response must be ignored.
      fireEvent.change(input, { target: { value: 'ENBOX-FIRST' } });
      fireEvent.click(screen.getByRole('button', { name: 'Check' }));
      fireEvent.change(input, { target: { value: 'ENBOX-DIFFERENT' } });
      releaseSecond();
      await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(2));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(screen.queryByText(/2 cr ·/i)).not.toBeInTheDocument();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('does not show a verified badge when preview checkedCode does not match the current input', () => {
    render(
      <StarterStorageInviteBox
        blindEndpointCount={2}
        creditEndpoints={['https://cf-east.dwn.enbox.id']}
        inviteCode="ENBOX-NEW"
        onInviteCodeChange={vi.fn()}
        preview={{ valid: true, credits: 2, remainingUses: 1, expiresAt: null, checkedCode: 'ENBOX-OLD' }}
        onPreviewChange={vi.fn()}
      />,
    );
    expect(screen.queryByText(/2 cr ·/i)).not.toBeInTheDocument();
  });

  it('updates onboarding decision hint cleanly across free, invite, ToS, third-party, completed, checking, and error states', () => {
    const intro = 'New to Enbox? This sets up a wallet and profile on this device, then connects it to Tasks.';

    expect(getOnboardingDecisionHint({
      intro, needsInvite: false, needsTerms: false, isChecking: false, hasGateError: false,
    })).toBe(`${intro} Nothing else to fill in.`);

    const enboxInviteHint = getOnboardingDecisionHint({
      intro, needsInvite: true, needsTerms: false, isEnboxCloudCredit: true, isChecking: false, hasGateError: false,
    });
    expect(enboxInviteHint).not.toMatch(/Nothing else to fill in/i);
    expect(enboxInviteHint).toMatch(/Enter your invite code above to activate Enbox Cloud storage/i);
    expect(enboxInviteHint).toMatch(/Network options/i);

    const thirdPartyInviteHint = getOnboardingDecisionHint({
      intro, needsInvite: true, needsTerms: false, isEnboxCloudCredit: false, isChecking: false, hasGateError: false,
    });
    expect(thirdPartyInviteHint).not.toMatch(/Enbox Cloud/i);
    expect(thirdPartyInviteHint).toMatch(/Enter your invite code above to activate storage credits/i);

    const validatedInviteHint = getOnboardingDecisionHint({
      intro, needsInvite: false, hasValidatedInvite: true, needsTerms: false, isChecking: false, hasGateError: false,
    });
    expect(validatedInviteHint).toBe('Everything above is ready — create your wallet to continue.');

    const termsHint = getOnboardingDecisionHint({
      intro, needsInvite: false, needsTerms: true, isChecking: false, hasGateError: false,
    });
    expect(termsHint).not.toMatch(/Nothing else to fill in/i);
    expect(termsHint).toMatch(/Review and accept the node terms/i);

    const acceptedTermsHint = getOnboardingDecisionHint({
      intro, needsInvite: false, needsTerms: false, hasAcceptedTerms: true, isChecking: false, hasGateError: false,
    });
    expect(acceptedTermsHint).toBe('Everything above is ready — create your wallet to continue.');

    const bothEnboxHint = getOnboardingDecisionHint({
      intro, needsInvite: true, needsTerms: true, isEnboxCloudCredit: true, isChecking: false, hasGateError: false,
    });
    expect(bothEnboxHint).toMatch(/invite code and accept the node terms above to activate Enbox Cloud storage/i);

    const bothThirdPartyHint = getOnboardingDecisionHint({
      intro, needsInvite: true, needsTerms: true, isEnboxCloudCredit: false, isChecking: false, hasGateError: false,
    });
    expect(bothThirdPartyHint).not.toMatch(/Enbox Cloud/i);
    expect(bothThirdPartyHint).toMatch(/invite code and accept the node terms above to activate storage credits/i);

    expect(getOnboardingDecisionHint({
      intro, needsInvite: false, needsTerms: false, isChecking: true, hasGateError: false,
    })).toBe(intro);

    expect(getOnboardingDecisionHint({
      intro, needsInvite: false, needsTerms: false, isChecking: false, hasGateError: true,
    })).toBe(intro);
  });
});
