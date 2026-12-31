import { sanitizeCallbackURL } from '@/lib/callback-url';

const MAX_INVITE_CODE_LENGTH = 64;

const INVITE_CODE_PATTERN = /^[A-Za-z0-9_-]+$/;

const INVITE_ACCEPT_PATH = /^\/invite\/([^/]+)\/accept$/;

export function isValidInviteCode(code: unknown): code is string {
  return (
    typeof code === 'string' &&
    code.length > 0 &&
    code.length <= MAX_INVITE_CODE_LENGTH &&
    INVITE_CODE_PATTERN.test(code)
  );
}

export function inviteCodeFromCallback(
  callbackURL: string | null | undefined,
): string | undefined {
  if (typeof callbackURL !== 'string') return undefined;
  const sanitized = sanitizeCallbackURL(callbackURL);
  if (sanitized !== callbackURL) return undefined;
  const code = INVITE_ACCEPT_PATH.exec(sanitized)?.[1];
  return isValidInviteCode(code) ? code : undefined;
}
