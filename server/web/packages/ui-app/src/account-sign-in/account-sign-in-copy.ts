import type { DesktopSignInErrorCode } from '@canopy/protocol/canopy-server/desktop-sign-in';
import {
  PASSWORD_COMPROMISED_ERROR,
  PASSWORD_MIN_LENGTH,
} from '@canopy/protocol/settings/account';

// Copy for the in-app account screen (CAN-10018). Wording matches the web
// login page's email steps and two-factor page where the same step exists, so
// the two surfaces read the same (docs/ux-writing.md).

export const ACCOUNT_SIGN_IN_LOG_IN = 'Log in';
export const ACCOUNT_SIGN_IN_PASSWORD_HINT = `Use at least ${PASSWORD_MIN_LENGTH} characters.`;
export const ACCOUNT_SIGN_IN_SIGNUP_NEXT =
  'If this address needs verification, check your email for a 6-digit code.';
export const ACCOUNT_SIGN_IN_UNVERIFIED_NEXT =
  "Your email isn't verified yet. Check your email for a 6-digit code.";
export const ACCOUNT_SIGN_IN_RESEND_NOTICE =
  'If a new code was due, we emailed it. It can take a minute to arrive.';
export const ACCOUNT_SIGN_IN_VERIFIED_NOTICE =
  'Your email is verified. Log in to continue.';
export const ACCOUNT_SIGN_IN_RESET_DONE_NOTICE =
  'Your password is reset. Log in to continue.';
export const ACCOUNT_SIGN_IN_NO_METHOD_TITLE = 'No login method is set up';
export const ACCOUNT_SIGN_IN_NO_METHOD_BODY = 'Ask your admin to set one up.';
export const ACCOUNT_SIGN_IN_TWO_FACTOR_HINT =
  'Enter the 6-digit code from your authenticator app or one backup code.';

function waitCopy(seconds: number | undefined): string {
  if (seconds === undefined) return 'Wait a few minutes and try again.';
  if (seconds < 60) return `Try again in ${seconds} seconds.`;
  const minutes = Math.ceil(seconds / 60);
  return `Try again in ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}.`;
}

/**
 * Local copy for a server refusal. Never renders server text. `null` means
 * the outcome needs no message (the person backed out at the provider).
 */
export function accountSignInErrorCopy(
  error: DesktopSignInErrorCode,
  retryAfterSeconds?: number,
): string | null {
  switch (error) {
    case 'access_denied':
      return null;
    case 'provider_error':
      return "The login provider couldn't log you in. Try again.";
    case 'provider_unavailable':
      return "This login method isn't available. Choose another.";
    case 'signup_closed':
      return 'Sign-up is by invitation. Ask an admin for an invite link.';
    case 'account_pending':
      return "Your account doesn't have access yet.";
    case 'account_inactive':
      return 'This account is deactivated. Ask an admin to restore it.';
    case 'flow_expired':
      return 'This login expired. Start again.';
    case 'invalid_flow':
      return "We couldn't confirm this login started here. Start again.";
    case 'invalid_credentials':
      return "That email and password don't match. Try again or reset your password.";
    case 'verification_required':
      return ACCOUNT_SIGN_IN_UNVERIFIED_NEXT;
    case 'invalid_code':
      return "That code isn't right. Check it and try again.";
    case 'code_expired':
      return 'That code has expired. Request a new one.';
    case 'password_rejected':
      return `${ACCOUNT_SIGN_IN_PASSWORD_HINT} ${PASSWORD_COMPROMISED_ERROR}`;
    case 'email_delivery_unavailable':
      return "We couldn't send the code. Try again.";
    case 'email_auth_unavailable':
      return "Email login isn't available right now.";
    case 'rate_limited':
      return `Too many attempts. ${waitCopy(retryAfterSeconds)}`;
    case 'failed':
      return 'Something went wrong. Try again.';
  }
}
