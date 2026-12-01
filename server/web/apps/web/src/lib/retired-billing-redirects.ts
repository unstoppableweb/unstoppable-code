// ---------------------------------------------------------------------------
// Redirects for the retired plan pages (`/pricing`, `/subscribe`, `/checkout`).
//
// Subscription tiers are gone, and so are their pages. Shipped desktops still
// open `${base}/pricing`, and old emails, docs and bookmarks carry all three
// paths, so each one answers with a temporary redirect instead of a 404:
//
// - a request that carries a Better Auth session cookie goes to the AI credits
//   page (`/account/billing`), which applies its own auth handling;
// - every other request goes to the home page.
//
// `next.config.ts` loads this module at config time, so it imports nothing
// that needs the `@/` alias or a workspace package.
//
// Compatibility: remove these redirects once no shipped desktop older than the
// tier removal is live (see docs/web-reserved-paths.md).
// ---------------------------------------------------------------------------

import {
  BETTER_AUTH_SECURE_SESSION_COOKIE,
  BETTER_AUTH_SESSION_COOKIE,
} from './better-auth-session-cookies';

/** The retired plan paths. Each one owns its whole subtree. */
export const RETIRED_BILLING_PATHS: readonly string[] = [
  '/pricing',
  '/subscribe',
  '/checkout',
];

/** Where a visitor with a session cookie lands: the AI credits page. */
export const RETIRED_BILLING_SIGNED_IN_DESTINATION = '/account/billing';

/** Where a visitor without a session cookie lands. */
export const RETIRED_BILLING_SIGNED_OUT_DESTINATION = '/';

const SESSION_COOKIES: readonly string[] = [
  BETTER_AUTH_SESSION_COOKIE,
  BETTER_AUTH_SECURE_SESSION_COOKIE,
];

interface CookieCondition {
  type: 'cookie';
  key: string;
}

/** The subset of Next's redirect entry these routes use. */
export interface RetiredBillingRedirect {
  source: string;
  destination: string;
  permanent: false;
  has?: CookieCondition[];
}

/**
 * The redirect entries, in match order. Next applies the first entry that
 * matches, so for each path the cookie entries come before the unconditional
 * one.
 *
 * `/:path*` matches the bare path and every subpath. A trailing-slash form
 * (`/pricing/`) also gets Next's built-in trailing-slash 308 to the bare path.
 * Nothing here depends on whether that 308 runs before or after these entries:
 * either way the visitor ends on the same destination.
 *
 * Never `permanent`: the destination depends on session state, and browsers
 * cache a 308 indefinitely, which would pin a visitor to the first destination
 * they saw. Next keeps any query string, and the billing page ignores
 * parameters it does not recognize.
 */
export function retiredBillingRedirects(): RetiredBillingRedirect[] {
  return RETIRED_BILLING_PATHS.flatMap((path): RetiredBillingRedirect[] => {
    const source = `${path}/:path*`;
    return [
      ...SESSION_COOKIES.map(
        (key): RetiredBillingRedirect => ({
          source,
          has: [{ type: 'cookie', key }],
          destination: RETIRED_BILLING_SIGNED_IN_DESTINATION,
          permanent: false,
        }),
      ),
      {
        source,
        destination: RETIRED_BILLING_SIGNED_OUT_DESTINATION,
        permanent: false,
      },
    ];
  });
}
