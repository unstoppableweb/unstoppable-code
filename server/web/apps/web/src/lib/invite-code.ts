/**
 * Invite code shape and the sign-up invite carrier (CAN-7959).
 *
 * Browser-safe: pure string logic, no server imports. The login UI reads the
 * code from its `callbackURL` and sends it with sign-up; the server re-checks
 * the code's shape and usability, so nothing here grants access by itself.
 */

import { sanitizeCallbackURL } from '@/lib/callback-url';

/** Matches `UserInvite.code @db.VarChar(64)`. */
const MAX_INVITE_CODE_LENGTH = 64;

/** The base64url alphabet `generateInviteCode` (`invite-service.ts`) emits. */
const INVITE_CODE_PATTERN = /^[A-Za-z0-9_-]+$/;

/** The path the invite lander sends a visitor back to after sign-in. */
const INVITE_ACCEPT_PATH = /^\/invite\/([^/]+)\/accept$/;

export function isValidInviteCode(code: unknown): code is string {
  return (
    typeof code === 'string' &&
    code.length > 0 &&
    code.length <= MAX_INVITE_CODE_LENGTH &&
    INVITE_CODE_PATTERN.test(code)
  );
}

/**
 * The invite code when the sanitized `callbackURL` is exactly
 * `/invite/<code>/accept`, otherwise `undefined`.
 *
 * Absolute and protocol-relative URLs sanitize to the fallback and so never
 * match. A query, fragment or trailing segment fails the exact match, and an
 * encoded character (`%2F` included) fails the code's character set, so the
 * code is never decoded.
 */
export function inviteCodeFromCallback(
  callbackURL: string | null | undefined,
): string | undefined {
  if (typeof callbackURL !== 'string') return undefined;
  const sanitized = sanitizeCallbackURL(callbackURL);
  if (sanitized !== callbackURL) return undefined;
  const code = INVITE_ACCEPT_PATH.exec(sanitized)?.[1];
  return isValidInviteCode(code) ? code : undefined;
}
