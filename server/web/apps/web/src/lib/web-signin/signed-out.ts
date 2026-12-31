export const CONFIRMED_SIGN_OUT = '1';
export const UNCONFIRMED_SIGN_OUT = 'unconfirmed';

export function isSignedOutLanding(value: unknown): boolean {
  return value === CONFIRMED_SIGN_OUT || value === UNCONFIRMED_SIGN_OUT;
}
