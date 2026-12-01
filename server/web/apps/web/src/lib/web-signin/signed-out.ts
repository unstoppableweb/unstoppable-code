/** The `signedOut` login parameter for a sign-out the server confirmed. */
export const CONFIRMED_SIGN_OUT = '1';
/**
 * The `signedOut` login parameter for a sign-out the server didn't confirm in
 * time; the login page finishes it (CAN-6370).
 */
export const UNCONFIRMED_SIGN_OUT = 'unconfirmed';

/**
 * Whether a login request comes from a sign-out, confirmed or not. Single
 * sign-on entry never starts an automatic sign-in from one.
 */
export function isSignedOutLanding(value: unknown): boolean {
  return value === CONFIRMED_SIGN_OUT || value === UNCONFIRMED_SIGN_OUT;
}
