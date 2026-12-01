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

/**
 * The terminal panel's one recovery notice, above the terminal output. It has
 * at most one primary action, kept mounted and disabled while its operation
 * runs; a spinner marks progress. Out of credits is the shared AI Credits
 * notice: buying credits is the primary action and Wake the secondary retry.
 */
export function RemoteControlTerminalStatus({
  view,
  creditsOwner,
}: {
  view: TerminalRecoveryView;
  /** Who pays for this project's sandbox, for the out-of-credits notice. */
  creditsOwner: CreditsNoticeOwner;
}): JSX.Element {
  const guestGate = useGuestGate();
  // Out of credits, Wake is only a retry: it fails until the wallet is
  // funded, so it never leads, even when no purchase is offered (an org
  // member whose admin funds the pool).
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
      // Recorded exception (CAN-6860): the cloud terminal keeps its own
      // "Buy credits" and passes no `providerChoice`; a terminal session
      // can't move to another provider.
      <CreditsNotice
        condition="out_of_credits"
        owner={creditsOwner}
        placement="terminal"
        viewer={guestGate.isGuest ? 'guest' : 'signed-in'}
        // `buyCredits` is the billing flag for this owner, read with it.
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
