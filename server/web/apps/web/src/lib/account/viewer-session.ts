import { cache } from 'react';
import { headers } from 'next/headers';
import { unstable_rethrow } from 'next/navigation';
import { auth } from '@/lib/auth';
import { excludeServiceAccountSession } from '@/lib/account/auth-gate-service';
import { loggerFor } from '@/lib/logger';

const log = loggerFor('viewer-session');

export type ViewerSession = Awaited<ReturnType<typeof auth.api.getSession>>;

/**
 * Reads the viewer's session the way every public page needs it:
 *
 * 1. Cookie-cached read first (the common, no-DB path).
 * 2. A single cookie-cache-bypassing re-read when the cached session is not yet
 *    `ACTIVE`. Without it a just-activated user still reads as `PENDING` and
 *    gets signed-out-shaped chrome.
 * 3. `excludeServiceAccountSession`, so a service account is treated as
 *    signed out rather than as a human viewer.
 */
export async function readViewerSession(
  requestHeaders: Headers,
): Promise<ViewerSession> {
  const cachedSession = await auth.api.getSession({ headers: requestHeaders });
  return excludeServiceAccountSession(
    cachedSession && cachedSession.user.status !== 'ACTIVE'
      ? await auth.api.getSession({
          headers: requestHeaders,
          query: { disableCookieCache: true },
        })
      : cachedSession,
  );
}

/**
 * Request-deduped viewer session for the public profile surfaces.
 *
 * Within those surfaces it is the source of truth for "who is looking at this
 * page": the chrome ({@link PublicPageShell}) and the profile CTA both read it,
 * so they cannot disagree — previously each caller re-ran the cached-then-fresh
 * dance itself and the agreement was enforced only by comments.
 *
 * The marketing funnel no longer resolves the session inline. `app/(marketing)/page.tsx`,
 * `pricing/page.tsx`, `download/page.tsx`, `subscribe/page.tsx`,
 * `invite/[code]/page.tsx`, the `(auth)` layout, and the marketing landings now
 * share {@link readViewerSession} through
 * `lib/marketing-chrome-flags.ts`, which applies its own fail-soft wrapper for
 * the same reason this one does. They deliberately do NOT use this `cache()`-
 * wrapped export: it takes no arguments (see below), while those callers
 * already hold the request `Headers` and several need the session object for
 * their own branching. Sharing the READ while each surface owns its failure
 * policy is the split, not one function for everything.
 *
 * The `(protected)` routes are intentionally excluded — those should fail hard
 * rather than degrade.
 *
 * Takes no arguments on purpose. A zero-argument `cache()` always hits, so the
 * dedupe is unconditional; keying on the `Headers` instance instead would make
 * it depend on `headers()` returning a referentially stable object across
 * callers, which is an undocumented Next internal that could silently start
 * costing two session reads (and, for a non-`ACTIVE` viewer, two
 * cookie-cache-bypassing DB round trips).
 *
 * Fails soft to `null` — i.e. "render as signed out". These are public pages
 * with no `error.tsx` boundary, so letting an auth or DB blip escape would turn
 * a shareable page into a 500. Degrading is strictly safer than throwing: a
 * `null` session only ever removes signed-in chrome, it never grants access.
 * The fallback lives here rather than in one caller's try/catch because
 * `cache()` replays a memoized *rejection* to every other caller, so guarding a
 * single consumer would leave the rest still throwing on the same failure.
 */
export const resolveViewerSession: () => Promise<ViewerSession> = cache(
  async (): Promise<ViewerSession> => {
    try {
      return await readViewerSession(await headers());
    } catch (error) {
      // Next control-flow signals (redirect/notFound/dynamic-usage bailouts)
      // are thrown by design for the framework to catch.
      unstable_rethrow(error);
      log.warn(
        'Failed to resolve the viewer session; rendering as signed out',
        {
          error,
        },
      );
      return null;
    }
  },
);
