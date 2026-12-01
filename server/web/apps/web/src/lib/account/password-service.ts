import { notifyPasswordChanged } from '@/lib/auth/email-otp-delivery';
import { SET_PASSWORD_ERROR } from '@/lib/account-api-contracts';
import { auth } from '@/lib/auth';
import { assertPasswordNotBreached } from '@/lib/auth/breached-password';

export type SetAccountPasswordResult =
  | { status: 'set' }
  | { status: 'invalid'; error: string };

function isApiErrorWithCode(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'body' in error &&
    typeof error.body === 'object' &&
    error.body !== null &&
    'code' in error.body &&
    error.body.code === code
  );
}

export async function setAccountPassword(input: {
  newPassword: string;
  headers: Headers;
}): Promise<SetAccountPasswordResult> {
  try {
    await assertPasswordNotBreached(input.newPassword);
    await auth.api.setPassword({
      body: { newPassword: input.newPassword },
      headers: input.headers,
    });
  } catch (error) {
    if (isApiErrorWithCode(error, 'PASSWORD_COMPROMISED')) {
      return { status: 'invalid', error: 'PASSWORD_COMPROMISED' };
    }
    if (
      isApiErrorWithCode(error, 'PASSWORD_ALREADY_SET') ||
      isApiErrorWithCode(error, 'PASSWORD_TOO_SHORT') ||
      isApiErrorWithCode(error, 'PASSWORD_TOO_LONG')
    ) {
      return { status: 'invalid', error: SET_PASSWORD_ERROR };
    }

    throw error;
  }

  const session = await auth.api
    .getSession({ headers: input.headers, query: { disableCookieCache: true } })
    .catch(() => null);
  if (session) await notifyPasswordChanged(Number(session.user.id));
  return { status: 'set' };
}
