import {
  AUTH_SOURCE_LABELS,
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  type SocialProviderId,
} from '@/lib/account-api-contracts';
import {
  PASSWORD_COMPROMISED_MESSAGE,
  type EmailAuthErrorCode,
} from '@/lib/email-auth-contracts';

export type EmailAuthMode = 'signin' | 'signup' | 'forgot';

export type EmailAuthStep = EmailAuthMode | 'verify' | 'reset' | 'verified';

export type PendingEmailFlow = 'verify' | 'reset';

export interface PendingEmailAuth {
  readonly email: string;
  readonly flow: PendingEmailFlow;
  readonly resendAvailableAt: number;
  readonly savedAt: number;
}

export const EMAIL_AUTH_PENDING_STORAGE_KEY = 'canopy.email_auth_pending';

export const PENDING_EMAIL_AUTH_TTL_MS = 10 * 60 * 1000;

export const RESEND_COOLDOWN_SECONDS = 60;

export const EMAIL_CODE_LENGTH = 6;

export function parseEmailAuthMode(raw: string | null): EmailAuthMode {
  return raw === 'signup' || raw === 'forgot' ? raw : 'signin';
}

function isPendingEmailAuth(value: unknown): value is PendingEmailAuth {
  return (
    typeof value === 'object' &&
    value !== null &&
    'email' in value &&
    typeof value.email === 'string' &&
    value.email.length > 0 &&
    'flow' in value &&
    (value.flow === 'verify' || value.flow === 'reset') &&
    'resendAvailableAt' in value &&
    typeof value.resendAvailableAt === 'number' &&
    'savedAt' in value &&
    typeof value.savedAt === 'number'
  );
}

export function readPendingEmailAuth(
  now: number = Date.now(),
): PendingEmailAuth | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.sessionStorage.getItem(EMAIL_AUTH_PENDING_STORAGE_KEY);
    if (raw === null) return null;
    const parsed: unknown = JSON.parse(raw);
    if (
      !isPendingEmailAuth(parsed) ||
      now - parsed.savedAt > PENDING_EMAIL_AUTH_TTL_MS ||
      parsed.savedAt > now
    ) {
      window.sessionStorage.removeItem(EMAIL_AUTH_PENDING_STORAGE_KEY);
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function writePendingEmailAuth(pending: PendingEmailAuth): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.setItem(
      EMAIL_AUTH_PENDING_STORAGE_KEY,
      JSON.stringify(pending),
    );
  } catch {}
}

export function clearPendingEmailAuth(): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.removeItem(EMAIL_AUTH_PENDING_STORAGE_KEY);
  } catch {}
}

export interface EmailAuthFailure {
  readonly status?: number;
  readonly code?: string;
  readonly retryAfterSeconds?: number;
}

export function parseRetryAfter(headers: Headers): number | undefined {
  const raw = headers.get('retry-after') ?? headers.get('x-retry-after');
  if (raw === null) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds > 0) return Math.ceil(seconds);
  const date = Date.parse(raw);
  if (Number.isNaN(date)) return undefined;
  const delta = Math.ceil((date - Date.now()) / 1000);
  return delta > 0 ? delta : undefined;
}

export const WRONG_CREDENTIALS_ERROR =
  "That email and password don't match. Try again or reset your password.";

export function emailAuthUnavailableCopy(
  socialProviders: readonly SocialProviderId[],
): string {
  const state = "Email login isn't available right now.";
  if (socialProviders.length === 0) return state;
  const names = socialProviders.map((provider) => AUTH_SOURCE_LABELS[provider]);
  const last = names.at(-1);
  const list =
    names.length === 1 || last === undefined
      ? names.join('')
      : `${names.slice(0, -1).join(', ')} or ${last}`;
  return `${state} Continue with ${list}.`;
}

export const EMAIL_DELIVERY_UNAVAILABLE_ERROR =
  "We couldn't send the code. Try again.";

export const SIGN_UP_CLOSED_ERROR =
  'Sign-up is by invitation. Ask an admin for an invite link.';

export const EMAIL_AUTH_GENERIC_ERROR = 'Something went wrong. Try again.';

function waitCopy(seconds: number | undefined): string {
  if (seconds === undefined) return 'Wait a few minutes and try again.';
  if (seconds < 60) return `Try again in ${seconds} seconds.`;
  const minutes = Math.ceil(seconds / 60);
  return `Try again in ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}.`;
}

const KNOWN_ERROR_COPY: Partial<Record<EmailAuthErrorCode, string>> = {
  INVALID_EMAIL_OR_PASSWORD: WRONG_CREDENTIALS_ERROR,
  INVALID_OTP: "That code isn't right. Check it and try again.",
  OTP_EXPIRED: 'That code has expired. Request a new one.',
  TOO_MANY_ATTEMPTS: 'Too many incorrect codes. Request a new one.',
  PASSWORD_TOO_SHORT: `Use at least ${PASSWORD_MIN_LENGTH} characters.`,
  PASSWORD_TOO_LONG: `Use ${PASSWORD_MAX_LENGTH} characters or fewer.`,
  PASSWORD_COMPROMISED: PASSWORD_COMPROMISED_MESSAGE,
  EMAIL_DELIVERY_UNAVAILABLE: EMAIL_DELIVERY_UNAVAILABLE_ERROR,
  SIGN_UP_CLOSED: SIGN_UP_CLOSED_ERROR,
};

function isKnownCode(code: string): code is keyof typeof KNOWN_ERROR_COPY {
  return Object.prototype.hasOwnProperty.call(KNOWN_ERROR_COPY, code);
}

export function emailAuthErrorCopy(
  failure: EmailAuthFailure,
  socialProviders: readonly SocialProviderId[],
): string {
  if (failure.status === 429 || failure.code === 'RATE_LIMITED') {
    return `Too many attempts. ${waitCopy(failure.retryAfterSeconds)}`;
  }
  if (failure.code === 'EMAIL_AUTH_UNAVAILABLE') {
    return emailAuthUnavailableCopy(socialProviders);
  }
  if (failure.code !== undefined && isKnownCode(failure.code)) {
    return KNOWN_ERROR_COPY[failure.code] ?? EMAIL_AUTH_GENERIC_ERROR;
  }
  if (failure.status === 404) return emailAuthUnavailableCopy(socialProviders);
  return EMAIL_AUTH_GENERIC_ERROR;
}

export function isDeliveryFailure(failure: EmailAuthFailure): boolean {
  return failure.code === 'EMAIL_DELIVERY_UNAVAILABLE';
}

export function needsNewCode(failure: EmailAuthFailure): boolean {
  return failure.code === 'OTP_EXPIRED' || failure.code === 'TOO_MANY_ATTEMPTS';
}
