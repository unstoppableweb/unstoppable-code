'use client';

import type { JSX, ReactNode } from 'react';
import {
  AI_CREDITS_CHECK_AGAIN_LABEL,
  AI_CREDITS_PROCESSING_MESSAGE,
  AI_CREDITS_PROCESSING_TITLE,
  AI_CREDITS_PURCHASE_LABEL,
  NoticeButton,
  OUT_OF_CREDITS_TITLE,
  ownKeyLimitMessage,
  retainedMessageCopy,
  SEND_FUNDING_CHECKOUT_CLOSED_MESSAGE,
  SEND_FUNDING_PURCHASE_UNAVAILABLE_MESSAGE,
  SEND_FUNDING_READ_FAILED_MESSAGE,
  SEND_FUNDING_READ_FAILED_TITLE,
} from '@canopy/ui-shared/components';
import { CreditsNotice, type CreditsNoticeOwner } from '@canopy/ui-app/credits';
import { ownKeyResetDayLabel } from '@/lib/cloud-client/send-funding';
import { recordPaidSendAction } from '@/lib/paid-send-telemetry';
import type { ModelCatalog } from '@canopy/protocol/models';
import type { SendFundingHoldView } from './send-funding-hold-store';
import { HeldSendProviderChoiceNotice } from './provider-choice/HeldSendProviderChoice';

/**
 * The notice beside a send the pre-send funding gate holds (CAN-7493): why it
 * waits, and how to send it. Web only; it renders the shared `CreditsNotice`
 * and adds no shared UI. Desktop has no pre-send gate: its notice follows a
 * refusal, and other providers can carry the chat.
 *
 * While the checkout is open the sheet is the call to action, so nothing
 * renders here.
 */
export function SendFundingNotice({
  hold,
  availableModels,
  onKeyConnected,
}: {
  readonly hold: SendFundingHoldView;
  /** The composer's catalog, for the provider list's model lines. */
  readonly availableModels?: ModelCatalog | undefined;
  /** A key connected from the provider list: refetch the catalog. */
  readonly onKeyConnected?: () => void;
}): JSX.Element | null {
  if (hold.status === 'checkout') return null;
  if (hold.status === 'choose-provider')
    return (
      <HeldSendProviderChoiceNotice
        hold={hold}
        availableModels={availableModels}
        onKeyConnected={onKeyConnected ?? (() => {})}
      />
    );
  const owner: CreditsNoticeOwner =
    hold.organizationId === undefined
      ? { kind: 'personal' }
      : {
          kind: 'organization',
          organizationId: hold.organizationId,
          canFund: hold.canPurchase,
          creditPool: true,
        };
  const checkAgain = (
    <NoticeButton
      data-testid="send-funding-check-again"
      onClick={hold.checkAgain}
    >
      {AI_CREDITS_CHECK_AGAIN_LABEL}
    </NoticeButton>
  );
  const buy = (
    <NoticeButton
      variant="primary"
      data-testid="send-funding-buy"
      onClick={hold.buy}
    >
      {AI_CREDITS_PURCHASE_LABEL}
    </NoticeButton>
  );
  const unavailable = hold.status === 'unavailable';
  const doorway = (): void =>
    recordPaidSendAction({
      name: 'paid_send:desktop_doorway',
      payload: { placement: unavailable ? 'unavailable' : 'notice' },
    });
  let message: ReactNode;
  let title: string | undefined;
  let offersBuy = false;
  switch (hold.status) {
    case 'failed':
      title = SEND_FUNDING_READ_FAILED_TITLE;
      message = SEND_FUNDING_READ_FAILED_MESSAGE;
      offersBuy = hold.canPurchase;
      break;
    case 'closed':
      message = SEND_FUNDING_CHECKOUT_CLOSED_MESSAGE;
      title = OUT_OF_CREDITS_TITLE;
      offersBuy = true;
      break;
    case 'waiting':
      title = AI_CREDITS_PROCESSING_TITLE;
      message = AI_CREDITS_PROCESSING_MESSAGE;
      break;
    case 'own-key-limit':
      // The one sentence the cap gets, with Buy credits as its only action.
      title = OUT_OF_CREDITS_TITLE;
      message = ownKeyLimitMessage(ownKeyResetDayLabel(hold.ownKeyResetsAt));
      offersBuy = hold.canPurchase;
      break;
    case 'unavailable':
      title = OUT_OF_CREDITS_TITLE;
      // An organization member asks an admin: the shared notice says so.
      message =
        hold.organizationId === undefined
          ? SEND_FUNDING_PURCHASE_UNAVAILABLE_MESSAGE
          : retainedMessageCopy('composer', { canBuy: false });
      break;
  }
  return (
    <div className="px-4 pb-2">
      <CreditsNotice
        condition={
          hold.status === 'own-key-limit' ? 'own_key_limit' : 'out_of_credits'
        }
        owner={owner}
        placement="composer"
        billingEnabled={hold.canPurchase}
        purchase={
          offersBuy
            ? { kind: 'host', mode: 'inline', control: buy }
            : { kind: 'elsewhere' }
        }
        {...(title === undefined ? {} : { title })}
        secondaryAction={checkAgain}
        desktopAlternative
        onDesktopAlternative={doorway}
        onDismiss={hold.dismiss}
        dismissTestId="send-funding-dismiss"
        data-testid={`send-funding-notice-${hold.status}`}
      >
        {message}
      </CreditsNotice>
    </div>
  );
}
