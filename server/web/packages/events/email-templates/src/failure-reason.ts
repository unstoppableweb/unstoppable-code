const NO_PAYMENT_METHOD_REASON = 'no payment method on file';

export const NO_PAYMENT_METHOD_PHRASE = 'No payment method is on file.';

export const GENERIC_DECLINE_PHRASE =
  'Your payment provider declined the charge.';

export function mapFailureReason(reason: string): string {
  return reason.trim().toLowerCase() === NO_PAYMENT_METHOD_REASON
    ? NO_PAYMENT_METHOD_PHRASE
    : GENERIC_DECLINE_PHRASE;
}
