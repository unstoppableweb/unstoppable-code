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
  | 'EMAIL_DELIVERY_UNAVAILABLE'
  | 'SIGN_UP_CLOSED';

export const EMAIL_DELIVERY_UNAVAILABLE_CODE = 'EMAIL_DELIVERY_UNAVAILABLE';
export const SIGN_UP_CLOSED_CODE = 'SIGN_UP_CLOSED';

export function isSignUpClosedRefusal(
  errors: string | readonly string[] | undefined,
): boolean {
  if (errors === undefined) return false;
  if (typeof errors === 'string') return errors === SIGN_UP_CLOSED_CODE;
  return errors.includes(SIGN_UP_CLOSED_CODE);
}
