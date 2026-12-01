// Reading the consent cookie off an incoming request.
//
// Structurally typed rather than bound to `NextRequest` so route handlers,
// middleware, and unit tests all share one reader — and so this module stays
// free of `next/headers`, which is `server-only` and would poison any consumer
// that is not strictly server-side.

import {
  cookiePreferencesName,
  parseCookiePreferences,
  type CookiePreferences,
} from '@/lib/cookie-consent/preferences';

/** The slice of `NextRequest['cookies']` this reader needs. */
export interface RequestCookieReader {
  get(name: string): { value: string } | undefined;
}

/**
 * The brand-scoped decision carried by this request, or `null` for undecided.
 *
 * Fails closed on a throwing cookie store: a request whose consent cannot be
 * read is treated as undecided, never as accepted.
 */
export function readRequestCookiePreferences(
  brandId: string,
  cookies: RequestCookieReader,
): CookiePreferences | null {
  try {
    const decoded = cookies.get(cookiePreferencesName(brandId))?.value;
    // Next's RequestCookies decodes the Cookie header once before exposing
    // `.value`, while the shared parser intentionally accepts the raw encoded
    // wire representation used by `document.cookie`. Re-encode exactly once
    // so server and browser paths validate the same bytes and a double-encoded
    // value cannot gain consent only on the server.
    return parseCookiePreferences(
      decoded === undefined ? undefined : encodeURIComponent(decoded),
    );
  } catch {
    return null;
  }
}
