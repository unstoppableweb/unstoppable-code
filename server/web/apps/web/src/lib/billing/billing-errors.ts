// ---------------------------------------------------------------------------
// Billing service error (CAN-1026 / T7).
//
// A single typed error carrying an HTTP status code, mirroring
// `LedgerServiceError`. The Stripe-facing service layer throws this for the
// domain failures it can detect (unknown owner, unconfigured Stripe, a Stripe
// response missing the expected field). The route layer maps it to an HTTP
// response via `billingErrorResponse` in `route-support.ts`.
// ---------------------------------------------------------------------------

/**
 * Machine-readable reasons a `BillingServiceError` may name, for boundaries
 * that must tell two same-status failures apart.
 *
 * Deliberately a CLOSED union rather than `string`. The external billing
 * boundary honors this code over its own status→code table, so a free-form
 * field would be a general escape hatch onto the external money API: a
 * `new BillingServiceError(400, msg, 'validation')` could emit an HTTP status /
 * contract-code pairing `docs/external-billing-api.md` does not define. Every
 * member here must be a documented external code, and adding one is a
 * deliberate contract change — not something a caller can do by typing a new
 * string literal.
 */
export type BillingServiceErrorCode =
  | 'subscription_complimentary'
  | 'subscription_billing_stopped';

export class BillingServiceError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    /**
     * Optional machine-readable reason, for boundaries that must tell two
     * same-status failures apart. The external billing boundary
     * (`assertExternalSubscribeAllowed`) re-types every `409` out of
     * `assertSubscribeAllowed` into one external contract code; without a
     * discriminator here it cannot distinguish the pending-cancel lockout from
     * the complimentary-plan lockout and would label both
     * `subscription_canceling`. Optional and unset by default, so every
     * existing throw site and every existing consumer is unchanged.
     */
    public readonly code?: BillingServiceErrorCode,
  ) {
    super(message);
    this.name = 'BillingServiceError';
  }
}

export interface StripeErrorShape {
  type?: string;
  code?: string;
  declineCode?: string;
  requestId?: string;
  message?: string;
  paymentIntentId?: string | null;
}

/**
 * Narrow an unknown thrown value to the Stripe error shape without `as`. Log
 * only `type`, `code`, `declineCode` and `requestId`; `message` can carry
 * customer data.
 */
export function asStripeErrorShape(error: unknown): StripeErrorShape | null {
  if (typeof error !== 'object' || error === null) {
    return null;
  }
  const shape: StripeErrorShape = {};
  if ('type' in error && typeof error.type === 'string') {
    shape.type = error.type;
  }
  if ('code' in error && typeof error.code === 'string') {
    shape.code = error.code;
  }
  if ('decline_code' in error && typeof error.decline_code === 'string') {
    shape.declineCode = error.decline_code;
  }
  if ('requestId' in error && typeof error.requestId === 'string') {
    shape.requestId = error.requestId;
  }
  if ('message' in error && typeof error.message === 'string') {
    shape.message = error.message;
  }
  if ('payment_intent' in error) {
    const paymentIntent = error.payment_intent;
    if (typeof paymentIntent === 'string' && paymentIntent.trim().length > 0) {
      shape.paymentIntentId = paymentIntent;
    } else if (
      typeof paymentIntent === 'object' &&
      paymentIntent !== null &&
      'id' in paymentIntent &&
      typeof paymentIntent.id === 'string' &&
      paymentIntent.id.trim().length > 0
    ) {
      shape.paymentIntentId = paymentIntent.id;
    } else {
      shape.paymentIntentId = null;
    }
  }
  return shape;
}

/** Only the closed diagnostic fields, and only for Stripe-like failures. */
export function stripeErrorLogFields(error: unknown) {
  const shape = asStripeErrorShape(error);
  if (
    !shape ||
    !(
      shape.type?.startsWith('Stripe') ||
      shape.requestId !== undefined ||
      shape.declineCode !== undefined
    )
  ) {
    return {};
  }
  return {
    stripeErrorType: shape.type,
    stripeErrorCode: shape.code,
    ...(shape.declineCode ? { stripeDeclineCode: shape.declineCode } : {}),
    stripeRequestId: shape.requestId,
  };
}
