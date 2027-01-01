import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

import {
  hashInviteCode,
  type InvitePreview,
  NON_DWN_INVITE_MESSAGE,
  STORAGE_UNIT_1GB_1YR,
  STORAGE_UNIT_50MB_1YR,
} from '@/lib/blind-tokens';
import { BLIND_TOKENS_SECRET_KEY } from '@/enbox/blind-token-vault';
import { useAuthStore } from '@/stores/auth-store';
import { areAllEnboxCloudEndpoints, hasEnboxCloudEndpoint, isEnboxCloudEndpoint } from '@/lib/dwn-gate';
import { getOnboardingDecisionHint } from '../onboarding-hint';
import { StarterStorageInviteBox } from '../StarterStorageInviteBox';

const sample4Grants = [
  { aud: 'dwn-cf-east', unit: STORAGE_UNIT_1GB_1YR, count: 1 },
  { aud: 'dwn-cf-east', unit: STORAGE_UNIT_50MB_1YR, count: 1 },
  { aud: 'dwn-cf-west', unit: STORAGE_UNIT_1GB_1YR, count: 1 },
  { aud: 'dwn-cf-west', unit: STORAGE_UNIT_50MB_1YR, count: 1 },
];

function StatefulInviteBox(props: {
  blindEndpointCount: number;
  blindEndpoints?: readonly string[];
  inConnectFlow?: boolean;
}) {
  const [inviteCode, setInviteCode] = useState('');
  const [preview, setPreview] = useState<InvitePreview | null>(null);
  return (
    <StarterStorageInviteBox
      blindEndpointCount={props.blindEndpointCount}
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
    expect(areAllEnboxCloudEndpoints(['https://paid.example.com'])).toBe(false);
    expect(areAllEnboxCloudEndpoints([])).toBe(false);
  });

  it('derives unit-based storage summary without credit copy and shows safe dev-wallet link outside connect flows', () => {
    render(
      <StarterStorageInviteBox
        blindEndpointCount={2}
        blindEndpoints={['https://cf-east.dwn.enbox.id', 'https://cf-west.dwn.enbox.id']}
        inviteCode="ENBOX-GOOD"
        onInviteCodeChange={vi.fn()}
        preview={{
          valid: true,
          template: 'dwn-storage-1gb-1yr',
          grants: sample4Grants,
          remainingUses: 1,
          expiresAt: null,
          checkedCode: 'ENBOX-GOOD',
        }}
        onPreviewChange={vi.fn()}
      />,
    );

    expect(screen.getByText('Enbox Cloud storage invite')).toBeInTheDocument();
    expect(screen.getByText('1 GiB/yr')).toBeInTheDocument();
    expect(screen.getByText('1 GiB + 50 MiB sync per node (1 year)')).toBeInTheDocument();
    expect(
      screen.getByText(/invite-only during preview — an invite portal is coming soon/i),
    ).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/\bcr\b|credit/i);

    const devLink = screen.getByRole('link', { name: 'dev-wallet.enbox.id' });
    expect(devLink).toHaveAttribute('href', 'https://dev-wallet.enbox.id');
    expect(devLink).toHaveAttribute('target', '_blank');
    expect(devLink).toHaveAttribute('rel', 'noopener noreferrer');
  });

  it('omits the new-tab dev-wallet.enbox.id link inside connect flows and directs users to Network options or Enbox Dev', () => {
    render(
      <StarterStorageInviteBox
        blindEndpointCount={2}
        blindEndpoints={['https://cf-east.dwn.enbox.id']}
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

  it('uses generic cloud storage invite copy without Enbox Cloud or credit claims for third-party nodes', () => {
    render(
      <StarterStorageInviteBox
        blindEndpointCount={1}
        blindEndpoints={['https://paid.example.com']}
        inConnectFlow
        inviteCode="THIRD-PARTY-1"
        onInviteCodeChange={vi.fn()}
        preview={{
          valid: true,
          template: 'custom-storage',
          grants: [{ aud: 'dwn-custom', unit: STORAGE_UNIT_1GB_1YR, count: 1 }],
          remainingUses: 1,
          expiresAt: null,
          checkedCode: 'THIRD-PARTY-1',
        }}
        onPreviewChange={vi.fn()}
      />,
    );

    expect(screen.getByText('Cloud storage invite')).toBeInTheDocument();
    expect(screen.getByText('These DWN endpoints require a storage invite across 1 node.')).toBeInTheDocument();
    expect(screen.getByText('1 GiB/yr')).toBeInTheDocument();
    expect(
      screen.getByText(/Cloud storage for these nodes requires an invite code from their operator/i),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Enbox Cloud/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/invite portal/i)).not.toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/credit/i);
  });

  it('surfaces the calm app-agnostic message when checking a non-DWN app invite', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          valid: true,
          template: 'app-bundle',
          grants: [...sample4Grants, { aud: 'partner-app', unit: 'plan-13w', count: 1 }],
          remainingUses: 1,
          expiresAt: null,
        }),
        { status: 200 },
      ),
    );
    try {
      render(
        <StatefulInviteBox
          blindEndpointCount={2}
          blindEndpoints={['https://cf-east.dwn.enbox.id', 'https://cf-west.dwn.enbox.id']}
        />,
      );
      fireEvent.change(screen.getByLabelText('Storage invite code'), { target: { value: 'APP-BUNDLE' } });
      fireEvent.click(screen.getByRole('button', { name: 'Check' }));
      expect(await screen.findByRole('alert')).toHaveTextContent(NON_DWN_INVITE_MESSAGE);
    } finally {
      fetchSpy.mockRestore();
    }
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
        JSON.stringify({ valid: true, template: 'dwn-storage-1gb-1yr', grants: sample4Grants, remainingUses: 1, expiresAt: null }),
        { status: 200 },
      );
    });

    try {
      render(
        <StatefulInviteBox
          blindEndpointCount={2}
          blindEndpoints={['https://cf-east.dwn.enbox.id', 'https://cf-west.dwn.enbox.id']}
        />,
      );

      const input = screen.getByLabelText('Storage invite code');

      fireEvent.change(input, { target: { value: 'ENBOX-OLD' } });
      fireEvent.click(screen.getByRole('button', { name: 'Check' }));
      fireEvent.change(input, { target: { value: '' } });
      releaseFirst();
      await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(screen.queryByText('1 GiB/yr')).not.toBeInTheDocument();

      fireEvent.change(input, { target: { value: 'ENBOX-FIRST' } });
      fireEvent.click(screen.getByRole('button', { name: 'Check' }));
      fireEvent.change(input, { target: { value: 'ENBOX-DIFFERENT' } });
      releaseSecond();
      await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(2));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(screen.queryByText('1 GiB/yr')).not.toBeInTheDocument();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('does not show a verified badge when preview checkedCode does not match the current input', () => {
    render(
      <StarterStorageInviteBox
        blindEndpointCount={2}
        blindEndpoints={['https://cf-east.dwn.enbox.id']}
        inviteCode="ENBOX-NEW"
        onInviteCodeChange={vi.fn()}
        preview={{ valid: true, template: 'dwn-storage-1gb-1yr', grants: sample4Grants, remainingUses: 1, expiresAt: null, checkedCode: 'ENBOX-OLD' }}
        onPreviewChange={vi.fn()}
      />,
    );
    expect(screen.queryByText('1 GiB/yr')).not.toBeInTheDocument();
  });

  it('allows Check in StarterStorageInviteBox to resume a matching prepared blind batch even when /v1/invites/info reports exhausted', async () => {
    const code = 'ENBOX-BOX-RESUME';
    const hash = await hashInviteCode(code);
    const vaultPayload = new TextEncoder().encode(JSON.stringify({
      version: 2,
      mintUrl: 'https://mint.enbox.id',
      serviceTokens: {},
      pendingInviteRedemptions: {
        [hash]: {
          inviteCodeHash: hash,
          mintUrl: 'https://mint.enbox.id',
          grants: sample4Grants,
          template: 'dwn-storage-1gb-1yr',
          createdAt: new Date().toISOString(),
          attemptedAt: new Date().toISOString(),
          states: [{ kid: 'dwn-cf-east:storage-1gb-1yr:2026-Q4', preparedMsg: 'a', blindedMsg: 'b', inv: 'c' }],
        },
      },
    }));
    const prevAgent = useAuthStore.getState().agent;
    useAuthStore.setState({
      agent: {
        agentDid: { uri: 'did:dht:agent-box' },
        secrets: {
          get: vi.fn(async (key: string) => (key === BLIND_TOKENS_SECRET_KEY ? vaultPayload : undefined)),
          put: vi.fn(async () => {}),
        },
      } as never,
    });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ valid: false, template: null, grants: [], remainingUses: 0, expiresAt: null }), { status: 200 }),
    );
    try {
      render(
        <StatefulInviteBox
          blindEndpointCount={2}
          blindEndpoints={['https://cf-east.dwn.enbox.id', 'https://cf-west.dwn.enbox.id']}
        />,
      );
      fireEvent.change(screen.getByLabelText('Storage invite code'), { target: { value: code } });
      fireEvent.click(screen.getByRole('button', { name: 'Check' }));

      expect(await screen.findByText('1 GiB/yr')).toBeInTheDocument();
      expect(screen.getByText(/previous redemption ready to resume/i)).toBeInTheDocument();
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      useAuthStore.setState({ agent: prevAgent });
      fetchSpy.mockRestore();
    }
  });

  it('updates onboarding decision hint cleanly across free, invite, ToS, third-party, completed, checking, and error states', () => {
    const intro = 'New to Enbox? This sets up a wallet and profile on this device, then connects it to Tasks.';

    expect(getOnboardingDecisionHint({
      intro, needsInvite: false, needsTerms: false, isChecking: false, hasGateError: false,
    })).toBe(`${intro} Nothing else to fill in.`);

    const enboxInviteHint = getOnboardingDecisionHint({
      intro, needsInvite: true, needsTerms: false, isEnboxCloudStorage: true, isChecking: false, hasGateError: false,
    });
    expect(enboxInviteHint).not.toMatch(/Nothing else to fill in/i);
    expect(enboxInviteHint).toMatch(/Enter your invite code above to activate Enbox Cloud storage/i);
    expect(enboxInviteHint).toMatch(/Network options/i);

    const thirdPartyInviteHint = getOnboardingDecisionHint({
      intro, needsInvite: true, needsTerms: false, isEnboxCloudStorage: false, isChecking: false, hasGateError: false,
    });
    expect(thirdPartyInviteHint).not.toMatch(/Enbox Cloud|credit/i);
    expect(thirdPartyInviteHint).toMatch(/Enter your invite code above to activate cloud storage/i);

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
      intro, needsInvite: true, needsTerms: true, isEnboxCloudStorage: true, isChecking: false, hasGateError: false,
    });
    expect(bothEnboxHint).toMatch(/invite code and accept the node terms above to activate Enbox Cloud storage/i);

    const bothThirdPartyHint = getOnboardingDecisionHint({
      intro, needsInvite: true, needsTerms: true, isEnboxCloudStorage: false, isChecking: false, hasGateError: false,
    });
    expect(bothThirdPartyHint).not.toMatch(/Enbox Cloud|credit/i);
    expect(bothThirdPartyHint).toMatch(/invite code and accept the node terms above to activate cloud storage/i);

    expect(getOnboardingDecisionHint({
      intro, needsInvite: false, needsTerms: false, isChecking: true, hasGateError: false,
    })).toBe(intro);

    expect(getOnboardingDecisionHint({
      intro, needsInvite: false, needsTerms: false, isChecking: false, hasGateError: true,
    })).toBe(intro);
  });
});
