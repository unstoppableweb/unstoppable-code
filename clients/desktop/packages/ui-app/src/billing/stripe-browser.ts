import type { Stripe as StripeJs } from '@stripe/stripe-js';
import { loadStripe } from '@stripe/stripe-js/pure';

let cached: { key: string; promise: Promise<StripeJs | null> } | null = null;

export function getBrowserStripe(
  publishableKey: string,
): Promise<StripeJs | null> {
  if (cached && cached.key === publishableKey) {
    return cached.promise;
  }
  cached = { key: publishableKey, promise: loadStripe(publishableKey) };
  return cached.promise;
}

export function resetBrowserStripeForTests(): void {
  cached = null;
}
