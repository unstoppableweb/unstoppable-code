'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import type { BillingTopUpIntent } from '@canopy/protocol/billing';
import {
  AI_CREDITS_PURCHASE_LABEL,
  Button,
} from '@canopy/ui-shared/components';
import {
  useCreditsPurchase,
  type CreditsCheckoutHandle,
  type CreditsCheckoutOptions,
} from '@canopy/ui-app/credits';
import {
  BillingSettingsSlotsProvider,
  type AutoTopUpControlsSlotProps,
  type BillingIntentControllerSlotProps,
  type BillingSettingsSlots,
  type CreditPoolSubscriptionSlotProps,
  type CreditsTopUpSlotProps,
} from '@canopy/ui-app/settings/billing/billing-settings-slots';
import { PaymentMethodActions } from '@/components/billing/account-payment-method-actions';
import { AutoTopUpControls } from '@/components/billing/auto-top-up-controls';
import { updateAutoTopUp } from '@/components/billing/team-billing-api';
import { TeamPaymentMethodActions } from '@/components/billing/team-payment-method-actions';
import { useBillingIntentController } from '@/components/billing/use-billing-intent-controller';
import { useGuestGate } from '@/components/guest-gate';
import { useStripePublishableKey } from '@/components/stripe-publishable-key-provider';
import { fetchOwnerModelLibraryAccess } from '@/lib/cloud/model-library-access-client';
import {
  useCreditPoolSubscription,
  useUserCreditPoolSubscription,
} from '@/lib/realtime/credit-pool-subscription';

function WebBillingIntentController({
  viewerId,
  owner,
  canManageBilling,
  dataReady,
  onTarget,
}: BillingIntentControllerSlotProps): null {
  const { target } = useBillingIntentController({
    enabled: true,
    viewerId,
    owner,
    canManageBilling,
    dataReady,
  });
  const onTargetRef = useRef(onTarget);
  useEffect(() => {
    onTargetRef.current = onTarget;
  }, [onTarget]);
  useEffect(() => {
    if (target !== null) onTargetRef.current(target);
  }, [target]);
  return null;
}

function UserCreditPoolSubscription({
  onSignal,
  onReconnect,
}: CreditPoolSubscriptionSlotProps): null {
  useUserCreditPoolSubscription({ onSignal, onReconnect });
  return null;
}

function OrganizationCreditPoolSubscription({
  organizationId,
  onSignal,
  onReconnect,
}: CreditPoolSubscriptionSlotProps & { organizationId: string }): null {
  useCreditPoolSubscription({ orgId: organizationId, onSignal, onReconnect });
  return null;
}

function WebCreditPoolSubscription(
  props: CreditPoolSubscriptionSlotProps,
): JSX.Element {
  return props.organizationId === undefined ? (
    <UserCreditPoolSubscription {...props} />
  ) : (
    <OrganizationCreditPoolSubscription
      {...props}
      organizationId={props.organizationId}
    />
  );
}

function WebCreditsTopUp({
  owner,
  creditPriceUsd,
  onToppedUp,
  testIdPrefix,
  variant,
  intent: queryIntent,
  refreshSignal,
  children,
}: CreditsTopUpSlotProps): JSX.Element {
  const guestGate = useGuestGate();
  const { start } = useCreditsPurchase(owner);
  const orgId =
    owner.kind === 'organization' ? owner.organizationId : undefined;
  const fetchAccess = useCallback(
    () => fetchOwnerModelLibraryAccess(orgId),
    [orgId],
  );
  const onToppedUpRef = useRef(onToppedUp);
  const queryIntentRef = useRef(queryIntent);
  useEffect(() => {
    onToppedUpRef.current = onToppedUp;
    queryIntentRef.current = queryIntent;
  });
  const live = useMemo<CreditsCheckoutOptions>(
    () => ({
      accountKey: guestGate.accountKey,
      creditPriceUsd,
      testIdPrefix,
      refreshSignal,
      fetchAccess,
      onPaid: () => onToppedUpRef.current(),
      onComplete: () => onToppedUpRef.current(),
    }),
    [
      creditPriceUsd,
      fetchAccess,
      guestGate.accountKey,
      refreshSignal,
      testIdPrefix,
    ],
  );
  const liveRef = useRef(live);
  const sheetRef = useRef<CreditsCheckoutHandle | null>(null);
  useEffect(() => {
    liveRef.current = live;
    sheetRef.current?.update(live);
  }, [live]);

  const [openedByButton, setOpenedByButton] = useState(false);
  const [closedIntent, setClosedIntent] = useState<BillingTopUpIntent | null>(
    null,
  );
  const intent =
    queryIntent !== null && queryIntent !== closedIntent && !openedByButton
      ? queryIntent
      : null;
  useEffect(() => {
    if (intent === null) return undefined;
    const begun = start(
      { kind: 'top-up', reason: intent.reason, source: intent.source },
      {
        ...liveRef.current,
        intent,
        onClose: () => setClosedIntent(intent),
      },
    );
    if (begun.mode !== 'inline') return undefined;
    sheetRef.current = begun.checkout;
    return (): void => begun.checkout.close();
  }, [intent, start]);

  const openFromButton = (): void => {
    setClosedIntent(queryIntent);
    const begun = start(
      { kind: 'top-up', reason: 'credits' },
      {
        ...liveRef.current,
        onClose: () => {
          setClosedIntent(queryIntentRef.current);
          setOpenedByButton(false);
        },
      },
    );
    if (begun.mode !== 'inline') return;
    sheetRef.current = begun.checkout;
    setOpenedByButton(true);
  };

  return (
    <>
      {children({
        trigger: (
          <Button
            size="compact"
            variant={variant}
            onClick={openFromButton}
            data-testid={`${testIdPrefix}credits-top-up-button`}
          >
            {AI_CREDITS_PURCHASE_LABEL}
          </Button>
        ),
      })}
    </>
  );
}

function WebAutoTopUpControls({
  owner,
  onSaved,
  ...props
}: AutoTopUpControlsSlotProps): JSX.Element {
  const orgId =
    owner.kind === 'organization' ? owner.organizationId : undefined;
  return (
    <AutoTopUpControls
      {...props}
      save={async (input) => {
        await updateAutoTopUp(orgId, input);
        await onSaved();
      }}
    />
  );
}

export function WebBillingSettingsSlotsProvider({
  children,
}: {
  readonly children: ReactNode;
}): JSX.Element {
  const publishableKey = useStripePublishableKey();
  const slots = useMemo<BillingSettingsSlots>(
    () => ({
      publishableKey,
      IntentController: WebBillingIntentController,
      CreditPoolSubscription: WebCreditPoolSubscription,
      PersonalPaymentMethodActions: PaymentMethodActions,
      OrganizationPaymentMethodActions: TeamPaymentMethodActions,
      CreditsTopUp: WebCreditsTopUp,
      AutoTopUpControls: WebAutoTopUpControls,
    }),
    [publishableKey],
  );
  return (
    <BillingSettingsSlotsProvider slots={slots}>
      {children}
    </BillingSettingsSlotsProvider>
  );
}
