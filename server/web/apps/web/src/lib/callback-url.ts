import { safeReturnPath } from '@/lib/safe-return-path';

export const CALLBACK_URL_PARAM = 'callbackURL';

export function sanitizeCallbackURL(raw: string | null): string {
  return safeReturnPath(raw, '/chat');
}

export function resolveActivatedPendingTarget(
  raw: string | string[] | null | undefined,
): string {
  if (typeof raw !== 'string') return '/chat';
  return sanitizeCallbackURL(raw);
}
