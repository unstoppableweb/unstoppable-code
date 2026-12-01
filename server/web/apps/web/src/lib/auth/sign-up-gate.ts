/**
 * Closed sign-up enforcement (CAN-7959).
 *
 * Under `CANOPY_SIGN_UP=closed` a new account needs an invite that
 * `redeemInvite` would accept for the address being created. Two layers ask:
 *
 * - the `/sign-up/email` before-hook (`admitEmailSignUp`), which decides
 *   before any lookup by address, so the 403 is the same whether or not the
 *   address has an account;
 * - the user create hook (`requireCreationInvite`), the backstop for every
 *   Better Auth creation path (email, social and OIDC callbacks, anonymous).
 */

import { hasRequestState } from '@better-auth/core/context';
import { APIError, getOAuthState } from 'better-auth/api';
import { SIGN_UP_CLOSED_CODE } from '@/lib/email-auth-contracts';
import { isValidInviteCode } from '@/lib/invite-code';
import { isInviteUsableForNewAccount } from '@/lib/invites/invite-usability';
import { emailAuthRequestState } from './email-auth-request-state';
import { isSignUpClosed } from './sign-up-policy';

const SIGN_UP_PATH = '/sign-up/email';

function signUpClosedError(status: 'FORBIDDEN' | 'BAD_REQUEST'): APIError {
  return new APIError(status, {
    code: SIGN_UP_CLOSED_CODE,
    message: 'Sign-up is closed',
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * Removes `inviteCode` from the request body itself and returns it. Better
 * Auth deep-merges a hook's rewritten body over the original, so leaving the
 * key out of the rewrite would not remove it.
 */
function takeInviteCode(body: unknown): unknown {
  if (!isRecord(body) || !('inviteCode' in body)) return undefined;
  const code = body.inviteCode;
  Reflect.deleteProperty(body, 'inviteCode');
  return code;
}

/**
 * `/sign-up/email` before-hook step: takes `inviteCode` off the body and keeps
 * it on the request state for the create hook. Closed mode without an invite
 * usable by the typed address answers 403 `SIGN_UP_CLOSED`.
 */
export async function admitEmailSignUp(body: unknown): Promise<void> {
  const inviteCode = takeInviteCode(body);
  if (
    isSignUpClosed() &&
    !(await isInviteUsableForNewAccount(
      inviteCode,
      isRecord(body) ? body.email : undefined,
    ))
  ) {
    throw signUpClosedError('FORBIDDEN');
  }
  if (isValidInviteCode(inviteCode)) {
    const state = await emailAuthRequestState.get();
    state.inviteCode = inviteCode;
  }
}

/**
 * The code the creating request carries: the sign-up body's, kept on the
 * request state, else the OAuth flow's `additionalData.inviteCode`.
 */
async function creationInviteCode(): Promise<unknown> {
  // Writes outside a Better Auth request (seed scripts, admin-created and
  // service accounts) have no request state, so no invite to read. Inside a
  // request, `getOAuthState()` answers null for non-OAuth paths; any other
  // failure surfaces instead of reading as a sign-up refusal.
  if (!(await hasRequestState())) return undefined;
  const state = await emailAuthRequestState.get();
  if (state.inviteCode) return state.inviteCode;
  const oauthState = await getOAuthState();
  const code: unknown = oauthState?.inviteCode;
  return code;
}

/**
 * User create hook step. A no-op unless sign-up is closed. Then guests are
 * refused, and anyone else needs an invite usable by the address being created
 * (for OAuth, the provider's address).
 *
 * `/sign-up/email` maps a 403 thrown here to its generic success response, so
 * on that path the refusal is a 400. Every other path redirects OAuth errors
 * with `error=SIGN_UP_CLOSED` or returns the 403 as is.
 */
export async function requireCreationInvite(
  user: Record<string, unknown>,
  context: { path?: string } | null | undefined,
): Promise<void> {
  if (!isSignUpClosed()) return;
  if (user.isAnonymous === true) throw signUpClosedError('FORBIDDEN');
  if (await isInviteUsableForNewAccount(await creationInviteCode(), user.email))
    return;
  throw signUpClosedError(
    context?.path === SIGN_UP_PATH ? 'BAD_REQUEST' : 'FORBIDDEN',
  );
}
