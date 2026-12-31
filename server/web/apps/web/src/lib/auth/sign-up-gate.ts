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

function takeInviteCode(body: unknown): unknown {
  if (!isRecord(body) || !('inviteCode' in body)) return undefined;
  const code = body.inviteCode;
  Reflect.deleteProperty(body, 'inviteCode');
  return code;
}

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

async function creationInviteCode(): Promise<unknown> {
  if (!(await hasRequestState())) return undefined;
  const state = await emailAuthRequestState.get();
  if (state.inviteCode) return state.inviteCode;
  const oauthState = await getOAuthState();
  const code: unknown = oauthState?.inviteCode;
  return code;
}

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
