'use client';

import { useEffect, useState } from 'react';
import {
  BILLING_PAYMENT_MODAL_PARAM,
  parseBillingPaymentModalIntent,
  stripBillingPaymentModalIntentParams,
  type BillingPaymentModalIntent,
} from '@canopy/protocol/billing';

export interface TakenBillingPaymentModalIntent {
  readonly intent: BillingPaymentModalIntent | null;
  readonly strippedUrl: string | null;
}

export function takeBillingPaymentModalIntent(
  href: string,
): TakenBillingPaymentModalIntent {
  const url = new URL(href);
  if (!url.searchParams.has(BILLING_PAYMENT_MODAL_PARAM)) {
    return { intent: null, strippedUrl: null };
  }
  return {
    intent: parseBillingPaymentModalIntent(url.searchParams),
    strippedUrl: stripBillingPaymentModalIntentParams(url.href),
  };
}

export function useBillingPaymentModalIntent(
  enabled: boolean,
): BillingPaymentModalIntent | null {
  const [intent, setIntent] = useState<BillingPaymentModalIntent | null>(null);
  useEffect(() => {
    if (!enabled) return;
    const taken = takeBillingPaymentModalIntent(window.location.href);
    if (taken.strippedUrl !== null) {
      window.history.replaceState(window.history.state, '', taken.strippedUrl);
    }
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (taken.intent !== null) setIntent(taken.intent);
  }, [enabled]);
  return intent;
}
