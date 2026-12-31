'use client';
import { type JSX } from 'react';
import { CreditsNotice, type CreditsNoticeOwner } from '@canopy/ui-app/credits';
import {
  LoadingSpinner,
  Notice,
  NoticeButton,
} from '@canopy/ui-shared/components';
import { useGuestGate } from '@/components/guest-gate';
import { BUY_CREDITS_SIGN_IN_PROMPT } from '@/components/chat/CloudCreditRecoveryNotice';
import type { TerminalRecoveryView } from './use-terminal-recovery';

export function RemoteControlTerminalStatus({
  view,
  creditsOwner,
}: {
  view: TerminalRecoveryView;
  creditsOwner: CreditsNoticeOwner;
}): JSX.Element {
  const guestGate = useGuestGate();
  const tier =
    view.buyCredits || view.kind === 'insufficient-balance'
      ? 'secondary'
      : 'primary';
  const action = view.action ? (
    <NoticeButton
      variant={tier}
      data-testid={`remote-control-terminal-${view.action.kind}`}
      data-action-tier={tier}
      disabled={view.action.disabled}
      onClick={view.action.onSelect}
    >
      {view.action.label}
    </NoticeButton>
  ) : null;
  const icon = view.busy ? (
    <LoadingSpinner decorative dataTestId="remote-control-terminal-spinner" />
  ) : undefined;
  if (view.kind === 'insufficient-balance') {
    return (
      <CreditsNotice
        condition="out_of_credits"
        owner={creditsOwner}
        placement="terminal"
        viewer={guestGate.isGuest ? 'guest' : 'signed-in'}
        billingEnabled={view.buyCredits}
        purchase={{
          kind: 'shared',
          testId: 'remote-control-terminal-buy-credits',
          onSignIn: (): void => {
            guestGate.interceptSignIn(BUY_CREDITS_SIGN_IN_PROMPT);
          },
          checkout: { accountKey: guestGate.accountKey },
        }}
        {...(action === null ? {} : { secondaryAction: action })}
        {...(icon === undefined ? {} : { icon })}
        data-testid={`remote-control-terminal-${view.kind}`}
      >
        {view.copy}
      </CreditsNotice>
    );
  }
  return (
    <Notice
      errorSource="portal-terminal-recovery"
      data-testid={`remote-control-terminal-${view.kind}`}
      intent={view.intent}
      icon={icon}
      actions={action ?? undefined}
    >
      {view.copy}
    </Notice>
  );
}
