export type BillingServiceErrorCode =
  | 'subscription_complimentary'
  | 'subscription_billing_stopped';

export class BillingServiceError extends Error {
  constructor(
    public readonly status: number,
    message: string,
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
