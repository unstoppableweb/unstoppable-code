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

/**
 * The web's AI Credits purchase client: the same inline checkout capability
 * the web `CanopyClient` adapters report, supplied here because settings
 * pages and public composers have no `CanopyClient` of their own.
 */
const WEB_CREDITS_PURCHASE_CLIENT: CreditsPurchaseClient = {
  capabilities: WEB_INLINE_CHECKOUT_CAPABILITIES,
};

/**
 * How the web takes a purchase, from the same capabilities, for a surface
 * that renders outside this provider (the guest sign-in gate, which sits
 * above every surface's provider).
 */
export const WEB_CREDITS_PURCHASE_MODE: CreditsPurchaseMode =
  resolveCreditsPurchaseMode({
    inlineCheckout:
      WEB_CREDITS_PURCHASE_CLIENT.capabilities.inlineCheckout === true,
    handoff: false,
  }) ?? 'unavailable';

/**
 * The checkout sheet, loaded when a checkout first opens: card capture and
 * Stripe stay out of every settings route's first load. The web injects it
 * so the shared provider never references Stripe, which desktop must not
 * bundle.
 */
const LazyTopUpSheet = lazy(() =>
  import('@canopy/ui-app/billing').then((module) => ({
    default: module.TopUpSheet,
  })),
);

/**
 * The browser billing transport, loaded on its first call. This provider is
 * on every settings route's first load; the transport module is not.
 */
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

/**
 * The shared AI Credits purchase action for web surfaces, with the one
 * checkout sheet every purchase on them opens.
 */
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
