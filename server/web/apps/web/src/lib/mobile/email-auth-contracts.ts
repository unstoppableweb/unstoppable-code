/** Stable wire contracts shared with browser/mobile consumers. */
export type MobileEmailSignInResult =
  | { code: string }
  | { two_factor_required: true; challenge: string }
  | { verification_required: true }
  | {
      error:
        | 'INVALID_CREDENTIALS'
        | 'EMAIL_AUTH_UNAVAILABLE'
        | 'RATE_LIMITED'
        | 'INVALID_REQUEST'
        | 'AUTH_UNAVAILABLE';
    };

export interface MobileEmailSignInBody {
  email: string;
  password: string;
  code_challenge: string;
  code_challenge_method: 'S256';
}
