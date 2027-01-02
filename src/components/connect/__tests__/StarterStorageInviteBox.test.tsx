import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

import type { InviteCheckResponse } from '@/lib/blind-tokens';
import { areAllEnboxCloudEndpoints, hasEnboxCloudEndpoint, isEnboxCloudEndpoint } from '@/lib/dwn-gate';
import { getOnboardingDecisionHint } from '../onboarding-hint';
import { StarterStorageInviteBox, StarterStorageOnboardingSection } from '../StarterStorageInviteBox';

const STORAGE_GRANTS = [
  { aud: 'dwn-cf-east', unit: 'storage-1gb-1yr', count: 1 },
  { aud: 'dwn-cf-west', unit: 'storage-1gb-1yr', count: 1 },
];

function StatefulInviteBox(props: {
  requiredAudiences?: readonly string[];
  blindEndpoints?: readonly string[];
  inConnectFlow?: boolean;
}) {
  const [inviteCode, setInviteCode] = useState('');
  const [preview, setPreview] = useState<InviteCheckResponse | null>(null);
  return (
    <StarterStorageInviteBox
      requiredAudiences={props.requiredAudiences}
      blindEndpoints={props.blindEndpoints}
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
  });

  it('renders Enbox Cloud invite guidance and verified 1 GB badge without credits or dollars', () => {
    render(
      <StarterStorageInviteBox
        requiredAudiences={['dwn-cf-east', 'dwn-cf-west']}
        blindEndpoints={['https://cf-east.dwn.enbox.id', 'https://cf-west.dwn.enbox.id']}
        inviteCode="ENBOX-GOOD"
        onInviteCodeChange={vi.fn()}
        preview={{
          valid: true, checkedCode: 'ENBOX-GOOD', expiresAt: null,
          scopes: { storage: { remainingUses: 1, grants: STORAGE_GRANTS } },
        }}
        onPreviewChange={vi.fn()}
      />,
    );

    expect(screen.getByText('Enbox Cloud storage invite')).toBeInTheDocument();
    expect(screen.getByText('1 GB cloud storage for 1 year')).toBeInTheDocument();
    expect(screen.getByText(/invite-only during preview/i)).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/\bcredits?\b|\$/i);

    const devLink = screen.getByRole('link', { name: 'dev-wallet.enbox.id' });
    expect(devLink).toHaveAttribute('href', 'https://dev-wallet.enbox.id');
  });

  it('shows concise Includes 1 GB cloud storage for 1 year badge when handoffPreview is valid', () => {
    render(
      <StarterStorageOnboardingSection
        blindEndpoints={['https://cf-east.dwn.enbox.id', 'https://cf-west.dwn.enbox.id']}
        handoffPreview={{ valid: true, scope: 'storage', grants: STORAGE_GRANTS, expiresAt: '2027-01-01T00:00:00.000Z' }}
        inviteCode=""
        onInviteCodeChange={vi.fn()}
        preview={null}
        onPreviewChange={vi.fn()}
      />,
    );
    expect(screen.getByText('Includes 1 GB cloud storage for 1 year')).toBeInTheDocument();
    expect(screen.queryByLabelText('Storage invite code')).not.toBeInTheDocument();
  });

  it('omits dev-wallet.enbox.id link inside connect flows and uses generic copy for third-party endpoints', () => {
    render(
      <StarterStorageInviteBox
        blindEndpoints={['https://paid.example.com']}
        inConnectFlow
        inviteCode=""
        onInviteCodeChange={vi.fn()}
        preview={null}
        onPreviewChange={vi.fn()}
      />,
    );
    expect(screen.getByText('Storage invite')).toBeInTheDocument();
    expect(screen.getByText(/switch endpoints in Network options/i)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /dev-wallet/i })).not.toBeInTheDocument();
  });

  it('ignores stale Check responses when the input is cleared or replaced while in flight', async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let releaseSecond!: () => void;
    const secondGate = new Promise<void>((resolve) => { releaseSecond = resolve; });
    let calls = 0;

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      calls += 1;
      await (calls === 1 ? firstGate : secondGate);
      return new Response(JSON.stringify({
        valid: true, expiresAt: null,
        scopes: { storage: { remainingUses: 1, grants: STORAGE_GRANTS } },
      }), { status: 200 });
    });

    try {
      render(
        <StatefulInviteBox
          requiredAudiences={['dwn-cf-east', 'dwn-cf-west']}
          blindEndpoints={['https://cf-east.dwn.enbox.id', 'https://cf-west.dwn.enbox.id']}
        />,
      );
      const input = screen.getByLabelText('Storage invite code');

      fireEvent.change(input, { target: { value: 'ENBOX-OLD' } });
      fireEvent.click(screen.getByRole('button', { name: 'Check' }));
      fireEvent.change(input, { target: { value: '' } });
      releaseFirst();
      await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
      await new Promise((r) => setTimeout(r, 20));
      expect(screen.queryByText('1 GB cloud storage for 1 year')).not.toBeInTheDocument();

      fireEvent.change(input, { target: { value: 'ENBOX-FIRST' } });
      fireEvent.click(screen.getByRole('button', { name: 'Check' }));
      fireEvent.change(input, { target: { value: 'ENBOX-DIFFERENT' } });
      releaseSecond();
      await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(2));
      await new Promise((r) => setTimeout(r, 20));
      expect(screen.queryByText('1 GB cloud storage for 1 year')).not.toBeInTheDocument();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('updates onboarding decision hint cleanly across all states without credit wording', () => {
    const intro = 'New to Enbox? This sets up a wallet and profile on this device, then connects it to Tasks.';
    expect(getOnboardingDecisionHint({ intro, needsInvite: false, needsTerms: false, isChecking: false, hasGateError: false }))
      .toBe(`${intro} Nothing else to fill in.`);
    expect(getOnboardingDecisionHint({ intro, needsInvite: true, needsTerms: false, isEnboxCloudCredit: true, isChecking: false, hasGateError: false }))
      .toMatch(/Enter your invite code above to activate Enbox Cloud storage/i);
    expect(getOnboardingDecisionHint({ intro, needsInvite: true, needsTerms: false, isEnboxCloudCredit: false, isChecking: false, hasGateError: false }))
      .toMatch(/Enter your invite code above to activate cloud storage/i);
    expect(getOnboardingDecisionHint({ intro, needsInvite: false, hasValidatedInvite: true, needsTerms: false, isChecking: false, hasGateError: false }))
      .toBe('Everything above is ready — create your wallet to continue.');
  });
});
