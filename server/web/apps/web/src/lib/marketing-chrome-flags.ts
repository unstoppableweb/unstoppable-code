import { headers } from 'next/headers';
import { unstable_rethrow } from 'next/navigation';
import { auth } from '@/lib/auth';
import { readViewerSession } from '@/lib/account/viewer-session';
import { loggerFor } from '@/lib/logger';
import { isAutoActivateSignupsEnabled } from '@/lib/feature-flags/auto-activate-signups';
import { isSignedOutComposerEnabledForAnonymous } from '@/lib/feature-flags/signed-out-composer';
import { AUTH_NAV_ROUTES, CHAT_PAGE } from '@/lib/account-api-contracts';
import { CALLBACK_URL_PARAM } from '@/lib/callback-url';

const log = loggerFor('marketing-chrome-flags');

/**
 * Everything the public marketing chrome needs about the CURRENT VIEWER.
 *
 * `LandingHeader` / `LandingFooter` render two viewer-dependent things: the
 * primary CTA ("Try it free" vs "Request access" vs "Request status") and the
 * sign-in destination. Both are wrong when they are guessed rather than
 * resolved.
 */
export interface MarketingChromeFlags {
  /** Whether sign-ups self-activate, i.e. whether there is a trial to offer. */
  autoActivateSignups: boolean;
  /** Viewer is signed in but still awaiting approval. */
  pendingSession: boolean;
  /** Viewer has a non-guest ACTIVE browser account session. */
  signedIn: boolean;
}

/**
 * The viewer session shape these helpers key on.
 *
 * Derived from `auth.api.getSession` rather than restated, so a Better Auth
 * upgrade that changes the session shape is a type error here rather than a
 * silent drift between this module and the routes that consume it.
 */
export type MarketingViewerSession = Awaited<
  ReturnType<typeof auth.api.getSession>
> | null;

/** Resolve a crawlable destination without the flag-off /chat redirect hop. */
export async function resolveMarketingChatHref(
  session: MarketingViewerSession,
): Promise<string> {
  if (session !== null) return CHAT_PAGE;
  try {
    if (await isSignedOutComposerEnabledForAnonymous()) return CHAT_PAGE;
  } catch (error) {
    unstable_rethrow(error);
    log.warn('Marketing guest entry unavailable; linking to sign in');
  }
  return `${AUTH_NAV_ROUTES.login}?${new URLSearchParams({ [CALLBACK_URL_PARAM]: CHAT_PAGE }).toString()}`;
}

/**
 * The viewer session for a public marketing surface.
 *
 * Delegates to {@link readViewerSession}, which owns the cached-read →
 * non-ACTIVE `disableCookieCache` re-read → `excludeServiceAccountSession`
 * sequence. This module deliberately does NOT reimplement that: an identical
 * copy lived here briefly and was the thing two review rounds kept finding,
 * because a Better Auth session-shape or cache-semantics change then has two
 * edit sites instead of one.
 *
 * What this module owns instead is the FAILURE POLICY (see
 * {@link resolveMarketingChromeFlags}). `lib/account/viewer-session.ts` exports
 * a `cache()`-wrapped `resolveViewerSession` for the profile surfaces, but it
 * takes no arguments by design, while these callers already hold the request
 * `Headers` and several need the session object for their own branching.
 * Sharing the read while each surface owns its failure policy is the split.
 *
 * Exported because several routes need the resolved session OBJECT, not just
 * the derived chrome flags: `app/invite/[code]/page.tsx` branches on ACTIVE /
 * INACTIVE / wrong-email, and `app/(marketing)/page.tsx` and `app/(marketing)/download/page.tsx` each
 * branch on the viewer's status too.
 */
export async function resolveMarketingViewerSession(
  currentHeaders: Headers,
): Promise<MarketingViewerSession> {
  return readViewerSession(currentHeaders);
}

/**
 * Resolve the marketing chrome's viewer-dependent inputs for one request.
 *
 * WHY THE MARKETING LANDINGS READ THE SESSION AT ALL. `/code`, `/work`, and the
 * ~40 product routes render the same public chrome as `/` and `/download`, but
 * used to resolve it without ever looking at the viewer. A PENDING viewer then
 * got "Try it free" → `/download` and a sign-in link here, while `app/(marketing)/page.tsx`
 * gave that same viewer "Request status" → `/pending` in the same session.
 *
 * COST. Anonymous traffic — the overwhelming majority of marketing-page
 * traffic — pays nothing beyond a cookie-absent `getSession`, which
 * short-circuits before any database work and skips the freshness re-read.
 *
 * These routes already await `headers()` for brand resolution, so they were
 * dynamic either way; no caching boundary changes.
 */
export async function resolveMarketingChromeFlags(options?: {
  viewerSession: MarketingViewerSession;
}): Promise<MarketingChromeFlags> {
  try {
    // Routes that also need the session may reuse the same filtered read for
    // chrome and page content rather than querying it twice.
    const session = options
      ? options.viewerSession
      : await resolveMarketingViewerSession(await headers());
    const signedIn =
      session?.user.status === 'ACTIVE' && session.user.isAnonymous !== true;
    const autoActivateSignups = await isAutoActivateSignupsEnabled();
    return {
      autoActivateSignups,
      pendingSession: session?.user.status === 'PENDING',
      signedIn,
    };
  } catch (error) {
    // Next control-flow signals (redirect/notFound/dynamic-usage bailouts) are
    // thrown by design for the framework to catch.
    unstable_rethrow(error);
    // FAIL SOFT, BECAUSE THIS GATES THE LOGIN PAGE.
    //
    // The `(auth)` layout renders through this, and `apps/web/src/app` has no
    // `error.tsx` boundary anywhere — so letting an auth or database blip
    // escape would turn `/login` into a 500. That is the one page that must
    // still render when auth state is degraded, and it is reachable while
    // signed in: `proxy.ts` only bounces a signed-in visitor off `/login` when
    // `callbackURL` is absent, which is exactly the desktop-pairing flow.
    //
    // Degrading is strictly safer than throwing: these flags only ever REMOVE
    // chrome (a trial CTA). The same reasoning is written up on
    // `resolveViewerSession`.
    log.warn('Failed to resolve marketing chrome flags; rendering anonymous', {
      error,
    });
    return {
      autoActivateSignups: false,
      pendingSession: false,
      signedIn: false,
    };
  }
}
