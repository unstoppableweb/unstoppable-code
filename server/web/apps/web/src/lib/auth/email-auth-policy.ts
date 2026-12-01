import { APIError } from 'better-auth/api';
import { isEmailPasswordAuthEnabledForAnonymous } from '@/lib/feature-flags/email-password-auth';

const DENIED = new Set([
  '/sign-in/email-otp',
  '/forget-password/email-otp',
  '/email-otp/send-verification-otp',
  '/email-otp/check-verification-otp',
  '/email-otp/request-email-change',
  '/email-otp/change-email',
  '/send-verification-email',
  '/verify-email',
  '/request-password-reset',
  '/reset-password',
]);
export const EMAIL_AUTH_PATHS = new Set([
  '/sign-up/email',
  '/sign-in/email',
  '/email-otp/verify-email',
  '/email-otp/request-password-reset',
  '/email-otp/reset-password',
]);

export function deniedEmailAuthPath(path: string): boolean {
  return (
    DENIED.has(path) ||
    path.startsWith('/reset-password/') ||
    path.startsWith('/forget-password/')
  );
}

/** Shared by HTTP hooks and direct auth.api callers; no request-presence bypass. */
export async function requireEmailAuthEnabled(): Promise<void> {
  if (!(await isEmailPasswordAuthEnabledForAnonymous())) {
    throw new APIError('NOT_FOUND', {
      code: 'EMAIL_AUTH_UNAVAILABLE',
      message: 'Not found',
    });
  }
}
