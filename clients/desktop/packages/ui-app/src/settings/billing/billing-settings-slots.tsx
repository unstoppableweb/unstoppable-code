'use client';

import {
  createContext,
  useContext,
  type ComponentType,
  type JSX,
  type ReactNode,
} from 'react';
import type {
  BillingTopUpIntent,
  SettingsPaymentOwner,
} from '@canopy/protocol/billing';
import type {
  BillingSummaryPaymentMethod,
  CreditsAutoTopUpSettings,
  PaymentMethodSummary,
} from '@canopy/protocol/settings/billing';

export type BillingSettingsIntentTarget =
  | { readonly kind: 'top-up'; readonly intent: BillingTopUpIntent }
  | { readonly kind: 'payment-method'; readonly requestId: string }
  | { readonly kind: 'auto-top-up'; readonly requestId: string };

export interface BillingIntentControllerSlotProps {
  readonly viewerId: string | null;
  readonly owner: SettingsPaymentOwner;
  readonly canManageBilling: boolean | null;
  readonly dataReady: boolean;
  readonly onTarget: (target: BillingSettingsIntentTarget) => void;
}

export interface CreditPoolSubscriptionSlotProps {
  readonly organizationId?: string;
  readonly onSignal: () => void;
  readonly onReconnect: () => void;
}

export interface PersonalPaymentMethodActionsSlotProps {
  readonly paymentMethod: BillingSummaryPaymentMethod | null;
  readonly onCardMutated: () => void;
  readonly openRequestId: string | null;
}

export interface OrganizationPaymentMethodActionsParts {
  readonly actions: ReactNode;
  readonly after: ReactNode;
}

export interface OrganizationPaymentMethodActionsSlotProps {
  readonly organizationId: string;
  readonly hasCard: boolean;
  readonly cardLabel: string | null;
  readonly onSaved: (summary: PaymentMethodSummary) => void;
  readonly onRemoved: () => void;
  readonly openRequestId: string | null;
  readonly children: (
    parts: OrganizationPaymentMethodActionsParts,
  ) => ReactNode;
}

export interface CreditsTopUpParts {
  readonly trigger: ReactNode;
}

export interface CreditsTopUpSlotProps {
  readonly owner: SettingsPaymentOwner;
  readonly creditPriceUsd?: number;
  readonly onToppedUp: () => void;
  readonly testIdPrefix: string;
  readonly variant: 'primary' | 'secondary';
  readonly intent: BillingTopUpIntent | null;
  readonly refreshSignal?: number;
  readonly children: (parts: CreditsTopUpParts) => ReactNode;
}

export interface AutoTopUpControlsSlotProps {
  readonly owner: SettingsPaymentOwner;
  readonly settings: CreditsAutoTopUpSettings;
  readonly monthlySpentUsd: number;
  readonly monthlyResetAt: string;
  readonly canManage: boolean;
  readonly onSaved: () => Promise<void>;
  readonly brandName: string;
  readonly orgVariant?: boolean;
  readonly testIdPrefix?: string;
  readonly openAdjustRequestId: string | null;
}

export interface BillingSettingsSlots {
  readonly publishableKey: string | null;
  readonly IntentController: ComponentType<BillingIntentControllerSlotProps>;
  readonly CreditPoolSubscription: ComponentType<CreditPoolSubscriptionSlotProps>;
  readonly PersonalPaymentMethodActions: ComponentType<PersonalPaymentMethodActionsSlotProps>;
  readonly OrganizationPaymentMethodActions: ComponentType<OrganizationPaymentMethodActionsSlotProps>;
  readonly CreditsTopUp: ComponentType<CreditsTopUpSlotProps>;
  readonly AutoTopUpControls: ComponentType<AutoTopUpControlsSlotProps>;
}

const BillingSettingsSlotsContext = createContext<BillingSettingsSlots | null>(
  null,
);

export function BillingSettingsSlotsProvider({
  slots,
  children,
}: {
  readonly slots: BillingSettingsSlots;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <BillingSettingsSlotsContext.Provider value={slots}>
      {children}
    </BillingSettingsSlotsContext.Provider>
  );
}

export function useBillingSettingsSlots(): BillingSettingsSlots | null {
  return useContext(BillingSettingsSlotsContext);
}
