/** Browser-safe authentication error vocabulary; contains no server imports. */
import { PASSWORD_COMPROMISED_ERROR } from '@canopy/protocol/settings/account';

export const PASSWORD_COMPROMISED_MESSAGE = PASSWORD_COMPROMISED_ERROR;

export type EmailAuthErrorCode =
  | 'INVALID_EMAIL_OR_PASSWORD'
  | 'EMAIL_NOT_VERIFIED'
  | 'INVALID_OTP'
  | 'OTP_EXPIRED'
  | 'TOO_MANY_ATTEMPTS'
  | 'RATE_LIMITED'
  | 'PASSWORD_TOO_SHORT'
  | 'PASSWORD_TOO_LONG'
  | 'PASSWORD_COMPROMISED'
  | 'EMAIL_AUTH_UNAVAILABLE'
  // CAN-7959: a synchronous transport (SMTP) could not send the code. The
  // account exists; the client moves to the verify step and offers Resend.
  | 'EMAIL_DELIVERY_UNAVAILABLE'
  // CAN-7959: sign-up is closed and the request carried no usable invite.
  | 'SIGN_UP_CLOSED';

export const EMAIL_DELIVERY_UNAVAILABLE_CODE = 'EMAIL_DELIVERY_UNAVAILABLE';
export const SIGN_UP_CLOSED_CODE = 'SIGN_UP_CLOSED';

/**
 * Closed sign-up's refusal of a new OAuth or SSO account. Better Auth appends
 * its `error` to the failure URL's own `error=oauth`, so the code is one of
 * several values (CAN-7959). Takes the `error` query value as Next.js hands
 * it to a page (one string, several, or none) or as `getAll` returns it.
 * Client-safe: no server imports.
 */
export function isSignUpClosedRefusal(
  errors: string | readonly string[] | undefined,
): boolean {
  if (errors === undefined) return false;
  if (typeof errors === 'string') return errors === SIGN_UP_CLOSED_CODE;
  return errors.includes(SIGN_UP_CLOSED_CODE);
}
