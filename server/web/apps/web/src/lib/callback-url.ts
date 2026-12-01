/**
 * Shared `callbackURL` transport rule (Transport plan — Contract C).
 *
 * The post-auth redirect target travels as a query-string value through several
 * channels: the proxy/middleware, the `/login` and `/two-factor` pages, and the
 * backend `/auth-complete` route. Every one of them MUST sanitize the value with
 * the identical rule so the contract cannot drift between frontend and backend.
 *
 * This module is intentionally isomorphic — pure string logic with no Node-only
 * or browser-only dependencies — so it can be imported from server route
 * handlers, middleware, and client components alike.
 */

import { safeReturnPath } from '@/lib/safe-return-path';

/** Query-string key carrying the post-auth redirect target (Contract C). */
export const CALLBACK_URL_PARAM = 'callbackURL';

/**
 * Sanitize a `callbackURL` query value into a safe internal redirect target.
 *
 * Only same-origin relative paths are honored, by the shared rule in
 * {@link safeReturnPath}: one leading `/`, no `\` anywhere, no control
 * characters, and the path must re-parse to the same origin. Anything else —
 * absolute URLs, external origins, or missing values — falls back to `/chat`.
 *
 * This keeps an internal round-trip (e.g. a desktop OAuth `/desktop-auth?...`
 * callback, the `/auth-complete` → `/two-factor` 2FA gate, or a `/chat/<id>`
 * deep link opened while signed out) intact through sign-in while refusing
 * open-redirect targets.
 */
export function sanitizeCallbackURL(raw: string | null): string {
  return safeReturnPath(raw, '/chat');
}

/**
 * Where a now-ACTIVE user parked on `/pending` should be sent.
 *
 * Two surfaces answer this question and must answer it identically: the
 * protected layout (which runs first and redirects) and `pending/page.tsx`
 * (which re-reads the session live and so has to decide again). Because the
 * layout wins, the page's copy of the rule is unreachable for ACTIVE users —
 * which is exactly the condition under which two implementations drift without
 * a test noticing. One helper, one rule.
 *
 * A REPEATED `callbackURL` is treated as no intent at all: the value carries a
 * single destination, and two of them means there is no single thing the
 * visitor was waiting to get back to. Both call sites reach this function with
 * the raw parameter in whatever shape their surface produces — a string, a
 * `string[]` from Next's `searchParams`, or `null`/`undefined` when absent.
 */
export function resolveActivatedPendingTarget(
  raw: string | string[] | null | undefined,
): string {
  if (typeof raw !== 'string') return '/chat';
  return sanitizeCallbackURL(raw);
}
