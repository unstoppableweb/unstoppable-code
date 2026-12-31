import { AUTH_NAV_ROUTES } from '@/lib/account-api-contracts';
import { CALLBACK_URL_PARAM } from '@/lib/callback-url';
import { isSafeReturnPath } from '@/lib/safe-return-path';

export const LOGIN_NOTICE_PARAM = 'notice';

export type LoginNotice = 'credits';

export function parseLoginNotice(raw: string | null): LoginNotice | null {
  return raw === 'credits' ? raw : null;
}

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
