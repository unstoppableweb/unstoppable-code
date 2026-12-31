import type Stripe from 'stripe';

export function stripeEventPaymentIntentId(
  event: Stripe.Event,
): string | undefined {
  const object = event.data.object;
  if (object.object === 'payment_intent') return object.id;
  if (object.object === 'refund' || object.object === 'dispute') {
    const reference = object.payment_intent;
    if (!reference) return undefined;
    return typeof reference === 'string' ? reference : reference.id;
  }
  return undefined;
}
