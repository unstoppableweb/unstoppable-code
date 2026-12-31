'use client';

import { lazy, useMemo, type JSX, type ReactNode } from 'react';
import type { BillingClient } from '@canopy/app-core';
import {
  resolveCreditsPurchaseMode,
  type CreditsPurchaseMode,
} from '@canopy/app-state/billing/credits';
import {
  CreditsPurchaseProvider,
  type CreditsCheckoutHost,
  type CreditsPurchaseClient,
} from '@canopy/ui-app/credits';
import { useBrand } from '@/components/brand-provider';
import { useStripePublishableKey } from '@/components/stripe-publishable-key-provider';
import { useTopUpFeePercent } from '@/components/top-up-fee-provider';
import { WEB_INLINE_CHECKOUT_CAPABILITIES } from '@/lib/canopy-client/web-capabilities';

const WEB_CREDITS_PURCHASE_CLIENT: CreditsPurchaseClient = {
  capabilities: WEB_INLINE_CHECKOUT_CAPABILITIES,
};

export const WEB_CREDITS_PURCHASE_MODE: CreditsPurchaseMode =
  resolveCreditsPurchaseMode({
    inlineCheckout:
      WEB_CREDITS_PURCHASE_CLIENT.capabilities.inlineCheckout === true,
    handoff: false,
  }) ?? 'unavailable';

const LazyTopUpSheet = lazy(() =>
  import('@canopy/ui-app/billing').then((module) => ({
    default: module.TopUpSheet,
  })),
);

function lazyBrowserBillingClient(feePercent: number): BillingClient {
  const load = async (): Promise<BillingClient> =>
    (
      await import('@/lib/canopy-client/account-canopy-client')
    ).createBrowserBillingClient(feePercent);
  return {
    createSetupIntent: async (input) => (await load()).createSetupIntent(input),
    confirmPaymentMethod: async (setupIntentId, input) =>
      (await load()).confirmPaymentMethod(setupIntentId, input),
    topUp: async (input) => (await load()).topUp(input),
    getFeePercent: async () => (await load()).getFeePercent(),
  };
}

export function WebCreditsPurchaseProvider({
  children,
}: {
  readonly children: ReactNode;
}): JSX.Element {
  const brand = useBrand();
  const feePercent = useTopUpFeePercent();
  const publishableKey = useStripePublishableKey();
  const checkout = useMemo<CreditsCheckoutHost>(
    () => ({
      billing: lazyBrowserBillingClient(feePercent),
      feePercent,
      appName: brand.displayName,
      deepLinkScheme: brand.internalName,
      publishableKey,
      Sheet: LazyTopUpSheet,
    }),
    [brand.displayName, brand.internalName, feePercent, publishableKey],
  );
  return (
    <CreditsPurchaseProvider
      client={WEB_CREDITS_PURCHASE_CLIENT}
      checkout={checkout}
    >
      {children}
    </CreditsPurchaseProvider>
  );
}
