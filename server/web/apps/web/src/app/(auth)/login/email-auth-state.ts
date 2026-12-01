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

/**
 * Browser state for the `/login` email steps. Only the pending address, the
 * flow, and when resend unlocks survive a reload; passwords and codes stay in
 * component memory (docs/web-email-password-auth.md).
 */

export type EmailAuthMode = 'signin' | 'signup' | 'forgot';

export type EmailAuthStep =
  | EmailAuthMode
  | 'verify'
  | 'reset'
  /** Email ownership proven; sign in again to continue. */
  | 'verified';

export type PendingEmailFlow = 'verify' | 'reset';

export interface PendingEmailAuth {
  readonly email: string;
  readonly flow: PendingEmailFlow;
  /** Epoch milliseconds when "Resend code" unlocks. */
  readonly resendAvailableAt: number;
  /** Epoch milliseconds the record was written. */
  readonly savedAt: number;
}

export const EMAIL_AUTH_PENDING_STORAGE_KEY = 'canopy.email_auth_pending';

/** Codes are valid for 10 minutes, so an older pending step is stale. */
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
  } catch {
    // Unavailable storage only loses the step across a reload.
  }
}

export function clearPendingEmailAuth(): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.removeItem(EMAIL_AUTH_PENDING_STORAGE_KEY);
  } catch {
    // Best-effort cleanup.
  }
}

/** What a failed Better Auth call tells the email steps. */
export interface EmailAuthFailure {
  readonly status?: number;
  readonly code?: string;
  /** Seconds from `Retry-After` or `X-Retry-After`, when the server sent one. */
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

/**
 * Email auth is off: name the configured provider buttons as the way in
 * (CAN-7959). With none configured there is nothing to point at, so the copy
 * stops at the state.
 */
export function emailAuthUnavailableCopy(
  socialProviders: readonly SocialProviderId[],
): string {
  const state = "Email sign-in isn't available right now.";
  if (socialProviders.length === 0) return state;
  const names = socialProviders.map((provider) => AUTH_SOURCE_LABELS[provider]);
  const last = names.at(-1);
  const list =
    names.length === 1 || last === undefined
      ? names.join('')
      : `${names.slice(0, -1).join(', ')} or ${last}`;
  return `${state} Continue with ${list}.`;
}

/** A synchronous transport (SMTP) couldn't send the code (CAN-7959). */
export const EMAIL_DELIVERY_UNAVAILABLE_ERROR =
  "We couldn't send the code. Try again.";

/** Sign-up is closed and this visit carries no invite (CAN-7959). */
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

/**
 * Local copy for a failure. Never renders server text. Matches on the code,
 * never the HTTP status, except for the rate limit and the flag gate's 404.
 * `socialProviders` are the provider buttons the page offers, named when
 * email auth turns out to be off.
 */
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
  // The flag gate answers 404 for every email endpoint while email auth is off.
  if (failure.status === 404) return emailAuthUnavailableCopy(socialProviders);
  return EMAIL_AUTH_GENERIC_ERROR;
}

/** The send failed on a synchronous transport; the account exists. */
export function isDeliveryFailure(failure: EmailAuthFailure): boolean {
  return failure.code === 'EMAIL_DELIVERY_UNAVAILABLE';
}

/** Whether a failure means the code must be replaced before retrying. */
export function needsNewCode(failure: EmailAuthFailure): boolean {
  return failure.code === 'OTP_EXPIRED' || failure.code === 'TOO_MANY_ATTEMPTS';
}
