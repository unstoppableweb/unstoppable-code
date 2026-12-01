/**
 * Post-login redirect-target plumbing for the 2FA gate (Frontend plan — Phases
 * B & C).
 *
 * Credential sign-in for a 2FA user triggers a full-page reload to
 * `/two-factor` (the Better Auth `twoFactorPage` behavior). That reload discards
 * React state, so the login page stashes the sanitized `callbackURL` in
 * `sessionStorage` *before* sign-in and the `/two-factor` page reads it back
 * after verifying the code.
 *
 * The social/OAuth path does NOT rely on this: the backend `/auth-complete`
 * route forwards the target as `/two-factor?callbackURL=...` in the query
 * string, which {@link resolveTwoFactorCallback} prefers over the stash.
 */

import { sanitizeCallbackURL } from '@/lib/callback-url';

/**
 * `sessionStorage` key holding the post-login redirect target across the 2FA
 * full-page reload. Namespaced to avoid colliding with unrelated app state.
 */
export const TWO_FACTOR_CALLBACK_STORAGE_KEY = 'canopy.two_factor_callback_url';

/** Persist the sanitized post-login redirect target before a credential sign-in. */
export function stashTwoFactorCallback(callbackURL: string): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.setItem(TWO_FACTOR_CALLBACK_STORAGE_KEY, callbackURL);
  } catch {
    // sessionStorage can throw (private mode / disabled storage); the redirect
    // simply falls back to `/chat`.
  }
}

/** Read the stashed redirect target, or `null` when none was stored. */
export function readTwoFactorCallback(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.sessionStorage.getItem(TWO_FACTOR_CALLBACK_STORAGE_KEY);
  } catch {
    return null;
  }
}

/** Remove the stashed redirect target once it has been consumed. */
export function clearTwoFactorCallback(): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.removeItem(TWO_FACTOR_CALLBACK_STORAGE_KEY);
  } catch {
    // Best-effort cleanup; ignore storage errors.
  }
}

/**
 * Resolve the post-2FA redirect target.
 *
 * Prefers the query-string `callbackURL` (set by the backend `/auth-complete`
 * redirect on the social path), falling back to the value stashed in
 * `sessionStorage` before an email sign-in, then `/chat`. The result is always
 * run through {@link sanitizeCallbackURL} so an attacker-controlled value can
 * never become an open redirect.
 */
export function resolveTwoFactorCallback(
  rawQueryCallback: string | null,
): string {
  if (rawQueryCallback) return sanitizeCallbackURL(rawQueryCallback);
  return sanitizeCallbackURL(readTwoFactorCallback());
}
