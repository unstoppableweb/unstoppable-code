'use client';

import { useEffect, useState } from 'react';
import {
  BILLING_PAYMENT_MODAL_PARAM,
  parseBillingPaymentModalIntent,
  stripBillingPaymentModalIntentParams,
  type BillingPaymentModalIntent,
} from '@canopy/protocol/billing';

export interface TakenBillingPaymentModalIntent {
  /** The intent, or `null` when the link carried none or a malformed one. */
  readonly intent: BillingPaymentModalIntent | null;
  /** The URL without the intent, or `null` when there was nothing to remove. */
  readonly strippedUrl: string | null;
}

/**
 * Read a payment modal intent out of a URL and say what the URL is without it.
 *
 * The intent keys are removed whenever the link claims one (`paymentModal`
 * present), valid or not: a malformed, repeated, or conflicting parameter
 * opens nothing, and leaving it in the bar would only have the next reload
 * try it again. Every other parameter, and the hash, is kept.
 */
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

/**
 * The payment modal intent this page was opened with, consumed exactly once:
 * it is read after mount, taken out of the address bar in the same step, and
 * never read again, so a reload or a copied link does not reopen the modal.
 *
 * An intent only opens a modal. It never authorizes or submits a payment.
 * Billing pages arbitrate this and the top-up intent through
 * `useBillingIntentController`; use this hook directly only on a page that
 * has no top-up intent.
 */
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
    // Reading the address bar is the external-system read effects are for,
    // and it is one-shot: the parameters are gone once it has run.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (taken.intent !== null) setIntent(taken.intent);
  }, [enabled]);
  return intent;
}
