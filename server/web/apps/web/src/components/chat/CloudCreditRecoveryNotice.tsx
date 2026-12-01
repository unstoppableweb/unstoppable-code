'use client';

import { useEffect, useRef, useState, type JSX } from 'react';
import { buildBillingTopUpIntentPath } from '@canopy/protocol/billing';
import type { SettingsPaymentHandoffIntent } from '@canopy/protocol/settings/payment-handoff';
import {
  AI_CREDITS_GUEST_PURCHASE_LABEL,
  OUT_OF_CREDITS_TITLE,
  ownKeyLimitMessage,
  retainedMessageCopy,
} from '@canopy/ui-shared/components';
import {
  CreditsNotice,
  creditsNoticePaymentOwner,
  useCreditsPurchase,
  type CreditsCheckoutHandle,
  type CreditsNoticeOwner,
} from '@canopy/ui-app/credits';
import { useGuestGate } from '@/components/guest-gate';
import { ownKeyResetDayLabel } from '@/lib/cloud-client/send-funding';
import { recordPaidSendAction } from '@/lib/paid-send-telemetry';
import {
  cloudPromptOwner,
  useCloudProviderChoice,
  type CloudProviderChoiceInput,
} from './provider-choice/useCloudProviderChoice';
import type { OwnSourceModel } from './provider-choice/web-own-sources';
import type { CloudCreditRecoveryNotice as Recovery } from './use-cloud-workspaces';

/** A refused move onto an own key's model (CAN-7502). */
export const MOVE_MODEL_FAILED = "Couldn't switch the model.";

/** Where every out-of-credits recovery sends the user to buy credits. */
const CLOUD_BILLING_PATH = '/account/billing';
/** The guest's sign-in prompt before buying credits. */
export const BUY_CREDITS_SIGN_IN_PROMPT = {
  title: AI_CREDITS_GUEST_PURCHASE_LABEL,
  body: 'Sign in and this chat comes with you. You can buy credits after signing in.',
  callbackUrl: buildBillingTopUpIntentPath(CLOUD_BILLING_PATH, {
    reason: 'credits',
    source: 'banner',
  }),
} as const;

interface CloudCreditRecoveryNoticeProps {
  readonly recovery: Recovery;
  readonly onDismiss: () => void;
  /**
   * A checkout completed: re-read whether the wallet is funded. Only that
   * recheck lifts a hold; completing checkout does not send.
   */
  readonly onFundingChanged: () => void;
  /**
   * The person's own keys and gateway, offered where the host can move the
   * work onto their model (CAN-7502). Without it, the notice is as before.
   */
  readonly ownSources?: Pick<
    CloudProviderChoiceInput,
    'catalog' | 'chatModel' | 'modelLabel' | 'onKeyConnected'
  > & {
    /**
     * Moves the work onto a row's model; resolves false when the move was
     * refused, which the notice then says. What sends next is the host's:
     * a New Task draft sends at once, a chat's composer draft on Send, and
     * a queued row on its Retry.
     */
    readonly moveToModel: (model: OwnSourceModel) => Promise<boolean>;
  };
}

export function CloudCreditRecoveryNotice({
  recovery,
  onDismiss,
  onFundingChanged,
  ownSources,
}: CloudCreditRecoveryNoticeProps): JSX.Element {
  const guestGate = useGuestGate();
  // An organization's workspace runs on its pool (CAN-3463): a member who
  // can't fund it asks its admin.
  const owner: CreditsNoticeOwner =
    recovery.organizationId === undefined
      ? { kind: 'personal' }
      : {
          kind: 'organization',
          organizationId: recovery.organizationId,
          canFund: recovery.canPurchase,
          creditPool: true,
        };
  // Read when the checkout reports, so it re-reads with the current handler.
  const onFundingChangedRef = useRef(onFundingChanged);
  useEffect(() => {
    onFundingChangedRef.current = onFundingChanged;
  }, [onFundingChanged]);
  // The checkout belongs to this account, owner and offer: it closes when
  // any of them changes, as it did when this notice rendered it.
  const checkoutRef = useRef<CreditsCheckoutHandle | null>(null);
  const offerKey = `${guestGate.accountKey ?? ''}|${
    recovery.organizationId ?? 'personal'
  }|${String(recovery.canPurchase && !guestGate.isGuest)}`;
  useEffect(
    () => (): void => {
      checkoutRef.current?.close();
      checkoutRef.current = null;
    },
    [offerKey],
  );
  const intent: SettingsPaymentHandoffIntent = {
    kind: 'top-up',
    reason: 'credits',
    source: 'banner',
    chatId: recovery.chatId,
  };
  // CAN-4766: chat recovery never offers free daily credits.
  const openGuestRecovery = (): void => {
    guestGate.interceptSignIn(
      BUY_CREDITS_SIGN_IN_PROMPT,
      recovery.guestDraft,
      recovery.surface === 'new-task'
        ? { kind: 'new-task' }
        : { kind: 'chat', chatId: recovery.chatId },
    );
  };

  // The credits row's purchase: the same inline checkout the notice's own
  // button started, for the same wallet.
  const paymentOwner = creditsNoticePaymentOwner(owner);
  const purchase = useCreditsPurchase(paymentOwner);
  // The own-key compute cap (CAN-7502): only credits can pay for compute
  // now, so it keeps its single Buy credits and offers no provider choice.
  const ownKeyLimit = recovery.ownKeyLimit;
  const condition =
    ownKeyLimit !== undefined
      ? 'own_key_limit'
      : recovery.origin === 'queue'
        ? 'queued_held'
        : 'out_of_credits';
  // The error belongs to the refusal it was shown for: a new one starts clean.
  const [moveErrorState, setMoveErrorState] = useState<{
    readonly recovery: Recovery;
    readonly text: string;
  } | null>(null);
  const moveError =
    moveErrorState?.recovery === recovery ? moveErrorState.text : null;
  const providerChoice = useCloudProviderChoice({
    condition,
    viewer: guestGate.isGuest ? 'guest' : 'signed-in',
    owner: cloudPromptOwner(owner),
    billingEnabled: recovery.canPurchase,
    // Without a wallet to pay (an organization whose id is missing), a
    // signed-in viewer can't start a purchase, as `CreditsNotice` reads it.
    purchaseMode: paymentOwner === null ? 'unavailable' : purchase.mode,
    onBuy: (): void => {
      const begun = purchase.start(intent, {
        accountKey: guestGate.accountKey,
        onComplete: () => onFundingChangedRef.current(),
      });
      checkoutRef.current = begun.mode === 'inline' ? begun.checkout : null;
    },
    onSignInToBuy: openGuestRecovery,
    // A key can't fund this work unless the own-key allowance can pay;
    // offering one then would only refuse again.
    ...(recovery.ownSourcesCanFund === true && ownSources !== undefined
      ? {
          catalog: ownSources.catalog,
          ...(ownSources.chatModel !== undefined
            ? { chatModel: ownSources.chatModel }
            : {}),
          ...(ownSources.modelLabel !== undefined
            ? { modelLabel: ownSources.modelLabel }
            : {}),
          ...(ownSources.onKeyConnected !== undefined
            ? { onKeyConnected: ownSources.onKeyConnected }
            : {}),
          onUseModel: (model: OwnSourceModel): void => {
            setMoveErrorState(null);
            void ownSources.moveToModel(model).then(
              (moved) => {
                if (!moved)
                  setMoveErrorState({ recovery, text: MOVE_MODEL_FAILED });
              },
              () => setMoveErrorState({ recovery, text: MOVE_MODEL_FAILED }),
            );
          },
        }
      : {}),
  });
  // Provider choice (CAN-6860) only where a row other than credits can be
  // used. Otherwise the notice offers its own purchase: Buy credits for a
  // viewer who can buy for this owner (a guest signs in first), and the
  // ask-an-admin line for an organization member who can't.
  const offerProviderChoice =
    ownKeyLimit === undefined && providerChoice.available;
  const creditsPrimary = providerChoice.choices.current?.creditsPrompt?.primary;
  const canBuy =
    !offerProviderChoice &&
    (creditsPrimary === 'buy' || creditsPrimary === 'sign-in');
  // Without a purchase on the notice, the line only says the message is safe.
  // A held queued message takes `CreditsNotice`'s own line, which knows the
  // notice's button and audience.
  const messageCopy =
    ownKeyLimit !== undefined
      ? ownKeyLimitMessage(ownKeyResetDayLabel(ownKeyLimit.resetsAt))
      : recovery.origin === 'queue'
        ? undefined
        : retainedMessageCopy(recovery.origin, { canBuy });

  return (
    <div className="px-4 pb-2">
      <CreditsNotice
        condition={condition}
        owner={owner}
        placement="composer"
        viewer={guestGate.isGuest ? 'guest' : 'signed-in'}
        // The recovery read's `canPurchase` is the billing flag and, for an
        // organization, whether this user funds its pool.
        billingEnabled={recovery.canPurchase}
        purchase={{
          kind: 'shared',
          testId: 'cloud-credit-recovery-buy',
          onSignIn: openGuestRecovery,
          intent,
          checkout: {
            accountKey: guestGate.accountKey,
            onComplete: () => onFundingChangedRef.current(),
          },
          onStart: (begun): void => {
            checkoutRef.current =
              begun.mode === 'inline' ? begun.checkout : null;
          },
        }}
        {...(offerProviderChoice
          ? {
              providerChoice: providerChoice.notice(
                'cloud-credit-recovery-provider-choice',
              ),
            }
          : {})}
        // A cloud chat's work could run on the desktop app instead.
        desktopAlternative
        onDesktopAlternative={(): void =>
          recordPaidSendAction({
            name: 'paid_send:desktop_doorway',
            payload: { placement: 'notice' },
          })
        }
        {...(moveError === null ? {} : { detail: moveError })}
        data-testid="cloud-credit-recovery"
        title={OUT_OF_CREDITS_TITLE}
        onDismiss={onDismiss}
        dismissTestId="cloud-credit-recovery-dismiss"
      >
        {messageCopy}
      </CreditsNotice>
      {providerChoice.dialog}
      {providerChoice.gatewayDialog}
    </div>
  );
}
