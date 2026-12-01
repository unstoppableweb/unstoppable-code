// The `/login` credits notice: its query parameter and the handoff link that
// sets it (CAN-7493). The line it selects renders in `app/(auth)/login`.

import { AUTH_NAV_ROUTES } from '@/lib/account-api-contracts';
import { CALLBACK_URL_PARAM } from '@/lib/callback-url';
import { isSafeReturnPath } from '@/lib/safe-return-path';

/** The `/login` query parameter a handoff sets to explain why it sent you. */
export const LOGIN_NOTICE_PARAM = 'notice';

/**
 * Every notice the page knows. The parameter is untrusted, so it only selects
 * copy from this list and is never echoed into the page.
 */
export type LoginNotice = 'credits';

export function parseLoginNotice(raw: string | null): LoginNotice | null {
  return raw === 'credits' ? raw : null;
}

/**
 * `/login` for a signed-out send or Try it that will need AI Credits: it
 * opens on `mode` and shows the credits line. The return path rides as the
 * callback when it is a same-origin path, and is dropped otherwise.
 */
export function creditsLoginHref(
  returnPath: string,
  mode: 'signin' | 'signup',
): string {
  const params = new URLSearchParams();
  if (isSafeReturnPath(returnPath)) params.set(CALLBACK_URL_PARAM, returnPath);
  if (mode === 'signup') params.set('mode', 'signup');
  params.set(LOGIN_NOTICE_PARAM, 'credits');
  return `${AUTH_NAV_ROUTES.login}?${params.toString()}`;
}
