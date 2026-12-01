/**
 * Display mapping for the untrusted `reason` field on the failure payloads.
 *
 * Raw provider / Stripe failure reasons must never render. The renderer maps
 * the one known reason token to a specific safe phrase and collapses everything
 * else (including unrecognized codes) to a generic decline phrase.
 */

/** The single recognized reason token (compared trimmed + case-insensitively). */
const NO_PAYMENT_METHOD_REASON = 'no payment method on file';

/** Safe phrase for the "no payment method on file" reason. */
export const NO_PAYMENT_METHOD_PHRASE = 'No payment method is on file.';

/** Safe phrase for every other (unrecognized) provider failure. */
export const GENERIC_DECLINE_PHRASE =
  'Your payment provider declined the charge.';

/**
 * Map an untrusted failure `reason` to a recipient-safe phrase. Never returns
 * the raw reason.
 */
export function mapFailureReason(reason: string): string {
  return reason.trim().toLowerCase() === NO_PAYMENT_METHOD_REASON
    ? NO_PAYMENT_METHOD_PHRASE
    : GENERIC_DECLINE_PHRASE;
}
