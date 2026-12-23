// Browser-safe public-route definitions shared by the auth proxy and marketing
// tag gate. Keep this a pure constants leaf so client code never imports proxy.ts.

import {
  MARKETPLACE_PUBLIC_SHARE_PREFIXES,
  LEGACY_BLUEPRINT_SHARE_PATH_PREFIX,
  LEGACY_PORTAL_AUTOMATION_DETAIL_PATH_PREFIX,
  LEGACY_PORTAL_BOT_SHARE_PATH_PREFIX,
  LEGACY_PUBLIC_AGENT_SHARE_PATH_PREFIX,
  LEGACY_PUBLIC_AUTOMATION_SHARE_PATH_PREFIX,
  LEGACY_PUBLIC_COLLECTION_SHARE_PATH_PREFIX,
  LEGACY_PUBLIC_PIPELINE_SHARE_PATH_PREFIX,
  LEGACY_PUBLIC_PLUGIN_SHARE_PATH_PREFIX,
  LEGACY_PUBLIC_SKILL_SHARE_PATH_PREFIX,
  LEGACY_PUBLIC_WORKSPACE_TEMPLATE_SHARE_PATH_PREFIX,
  LEGACY_WORKSPACE_TEMPLATE_SHARE_PATH_PREFIX,
  LEGACY_SKILL_SHARE_PATH_PREFIX,
  DIGEST_SHARE_PATH_PREFIX,
  SHARED_CONTAINER_LINK_PATH_PREFIX,
  LIVE_COLLABORATION_JOIN_PATH_PREFIX,
} from '@canopy/protocol';
import { REMOTE_CONTROL_PAIRING_PATH } from '@canopy/protocol/remote-control/pairing-link';
import { sharedArtifactSharePath } from '@canopy/protocol/shared-artifacts';
// Deliberately the copy-free LEAF module, not `getMarketingContent()`. This
// file runs on every request; importing the corpus accessor pulled a ~48 KB copy
// JSON and ~40 fully materialized `ProductPageDefinition` objects into the proxy
// bundle and evaluated them on the request path, purely to read the two slug
// arrays used below. See the header of `unstoppable-product-slugs.ts`.
import {
  UNSTOPPABLE_FLAT_PRODUCT_SLUGS,
  UNSTOPPABLE_PRODUCT_SLUGS,
} from '@/content/unstoppable-product-slugs';
import { isSafeReturnPath } from '@/lib/safe-return-path';
import {
  MARKETPLACE_TABS,
  marketplaceListPath,
} from '@/lib/marketplace/marketplace-params';

const MARKETPLACE_LIST_PATHS = new Set([
  ...MARKETPLACE_TABS.map((tab) => marketplaceListPath(tab)),
  LEGACY_PORTAL_AUTOMATION_DETAIL_PATH_PREFIX,
]);
// The legacy workflow and Bot detail prefixes stay anonymous so an old link is
// never bounced to `/login` before `next.config.ts` redirects it (CAN-7533,
// CAN-10095).
const MARKETPLACE_SHARE_PREFIXES = [
  ...Object.values(MARKETPLACE_PUBLIC_SHARE_PREFIXES),
  LEGACY_PORTAL_AUTOMATION_DETAIL_PATH_PREFIX,
  LEGACY_PORTAL_BOT_SHARE_PATH_PREFIX,
].map((prefix) => `${prefix}/`);

/**
 * Prepared admission contract for the coherent public-shell integration.
 * Exact list/detail shapes only; install resume and future nested actions stay
 * account-required. Admission never substitutes for service authorization.
 */
export function isPublicMarketplacePath(rawPath: string): boolean {
  if (!isSafeReturnPath(rawPath)) return false;
  const pathname = rawPath.split(/[?#]/, 1)[0]!.replace(/\/$/, '');
  // The legacy portal entry only redirects to /chat; no nested portal page
  // inherits this admission.
  if (
    pathname === '/portal' ||
    pathname === '/portal/plugins' ||
    MARKETPLACE_LIST_PATHS.has(pathname)
  )
    return true;
  if (
    MARKETPLACE_SHARE_PREFIXES.some(
      (prefix) =>
        pathname.startsWith(prefix) &&
        /^[^/]+$/.test(pathname.slice(prefix.length)),
    )
  )
    return true;
  return /^\/portal\/plugins\/marketplace\/[^/]+\/[^/]+$/.test(pathname);
}

/**
 * `/share/artifacts`, derived from the protocol's page builder so the
 * admission can't drift from the links the product hands out. The shared
 * artifacts module is dependency-free, so this leaf stays free of Zod.
 */
const SHARED_ARTIFACT_SHARE_PATH_PREFIX = sharedArtifactSharePath('').replace(
  /\/$/,
  '',
);

/**
 * `/<share prefix>/<shareId>` with no nested segments.
 *
 * The seven Marketplace kinds are listed by their LEGACY `/share/...` prefixes
 * (CAN-2989): their canonical detail routes are admitted by
 * {@link isPublicMarketplacePath}, and `next.config.ts` permanently redirects
 * the legacy shape there. Keeping the legacy shape anonymous here means an old
 * link is never bounced to `/login`, whether or not the config redirect runs
 * first. Digest, shared-container and shared artifact links still live under
 * `/share`.
 */
export const PUBLIC_SHARE_LANDER_PATTERN = new RegExp(
  `^(?:${[
    LEGACY_PUBLIC_SKILL_SHARE_PATH_PREFIX,
    LEGACY_SKILL_SHARE_PATH_PREFIX,
    LEGACY_PUBLIC_PIPELINE_SHARE_PATH_PREFIX,
    LEGACY_PUBLIC_PLUGIN_SHARE_PATH_PREFIX,
    DIGEST_SHARE_PATH_PREFIX,
    LEGACY_PUBLIC_AGENT_SHARE_PATH_PREFIX,
    LEGACY_PUBLIC_AUTOMATION_SHARE_PATH_PREFIX,
    LEGACY_PUBLIC_COLLECTION_SHARE_PATH_PREFIX,
    LEGACY_PUBLIC_WORKSPACE_TEMPLATE_SHARE_PATH_PREFIX,
    LEGACY_BLUEPRINT_SHARE_PATH_PREFIX,
    LEGACY_WORKSPACE_TEMPLATE_SHARE_PATH_PREFIX,
    // Shared-container "anyone with the link" lander. The page itself reads
    // the optional session and redacts organization-only links, so anonymous
    // visitors must reach it rather than be bounced to /login.
    SHARED_CONTAINER_LINK_PATH_PREFIX,
    // Live collaboration's Join (CAN-10741): the invite email's button. The
    // page reads nothing about the share and only hands it to the desktop
    // app, so a person signed in only there isn't sent to /login first.
    LIVE_COLLABORATION_JOIN_PATH_PREFIX,
    // Shared artifact page (CAN-8017). Public artifacts are viewed signed
    // out; the page reads the optional session and answers team and
    // organization artifacts with a sign-in panel, so anonymous visitors must
    // reach it. One segment only here: a site artifact's page addresses
    // (CAN-8079) have their own anchored pattern below.
    SHARED_ARTIFACT_SHARE_PATH_PREFIX,
  ]
    .map((prefix) => prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|')})/[^/]+$`,
);

/** One raw path segment: no `.`/`..` (plain or `%2e`), no encoded `/` or `\`. */
const SITE_PAGE_SEGMENT =
  '(?!(?:\\.|%2[eE])+(?:/|$))(?:[^/%]|%(?!2[fF]|5[cC])[0-9a-fA-F]{2})+';

/**
 * `/share/artifacts/<uuid>/<page path>`: a site artifact's page (CAN-8079).
 * One to 16 segments after the artifact id, the last ending in lower-case
 * `.html`, matched on the raw path and bounded in length. Like the base link
 * it only makes the page shell public: the content route still enforces the
 * audience, and the viewer shows nothing about a private site's pages until
 * the viewer has access. The route's own path normalizer is stricter, so a
 * path this admits but the route refuses is a 404, never wider access.
 */
export const PUBLIC_SHARED_ARTIFACT_SITE_PAGE_PATTERN = new RegExp(
  `^(?=[\\s\\S]{0,2048}$)${SHARED_ARTIFACT_SHARE_PATH_PREFIX.replace(
    /[.*+?^${}()|[\]\\]/g,
    '\\$&',
  )}/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}(?:/${SITE_PAGE_SEGMENT}){0,15}/(?=[^/]*\\.html$)${SITE_PAGE_SEGMENT}$`,
);

/** Every route under the Unstoppable-only public blog is anonymous. */
export const PUBLIC_BLOG_PATTERN = /^\/blog\/.+$/;
/** Every route under the public support markdown silo is anonymous. */
export const PUBLIC_SUPPORT_PATTERN = /^\/support\/.+$/;

/**
 * `/go/<key>` — Growth smart links (GRO-224). One segment only. Every key is
 * anonymous, including an unregistered one: the route answers it with the safe
 * website fallback rather than a sign-in page. The literal mirrors
 * `SMART_LINK_PATH_PREFIX` (kept out of this leaf's import budget); the test
 * beside this file pins the two together.
 */
export const PUBLIC_SMART_LINK_PATTERN = /^\/go\/[^/]+$/;

/**
 * `/invite/<code>` — the one-segment invite lander, which an invitee opens
 * before they have an account.
 *
 * Deliberately one segment only: the nested `/invite/<code>/accept` route keeps
 * the default login redirect, because accepting an invite mutates state and
 * requires a session.
 */
export const PUBLIC_INVITE_LANDER_PATTERN = /^\/invite\/[^/]+$/;

/**
 * Exact-match public routes the auth proxy must never bounce to /login.
 * Every entry is a page designed for anonymous access:
 *
 * - `/` — dual-purpose root: the page branches on session and renders the
 *   public landing for anonymous visitors.
 * - `/terms`, `/privacy` — legal pages must be reachable by signed-out users,
 *   crawlers, and the footer links surfaced on every page.
 * - `/download` — the anonymous desktop-download surface; the installer
 *   artifacts and the `/api/download` resolver are already public.
 * - `/changelog` — the release-notes destination, with its own rollout gate
 *   returning 404 for disabled viewers. Nested paths are not part of this
 *   admission or ownership claim.
 *
 * `/pricing`, `/subscribe` and `/checkout` are not listed: `next.config.ts`
 * redirects them before the proxy runs.
 */
export const PUBLIC_EXACT_PATHS: ReadonlySet<string> = new Set([
  '/',
  // The pre-CAN-2989 public directory. `next.config.ts` permanently redirects
  // it to the Marketplace; it stays anonymous so an old link is never bounced
  // to `/login` first.
  '/share',
  '/code',
  '/work',
  '/about',
  '/terms',
  '/privacy',
  '/download',
  '/download/started',
  '/changelog',
  '/blog',
  '/support',
  // Bulk-mail unsubscribe. The recipient reads the digest in a mail client, so
  // they are almost always signed out, and an RFC 8058 one-click POST from a
  // mail provider carries no session cookie by construction — a /login bounce
  // makes the link non-functional for its entire audience. The HMAC token in
  // the query string is the capability; the route verifies it before mutating
  // anything, and `GET` renders a confirmation page without verifying so the
  // endpoint is not a signature oracle. Exact-match only: every other
  // /digests/* path still requires a session.
  '/digests/unsubscribe',
  // Shared item update email unsubscribe, for the same reasons: recipients
  // are usually signed out and a one-click POST carries no cookie. The token
  // is minted per recipient and verified before anything changes, and `GET`
  // renders without verifying. Exact-match only.
  '/installed-updates/unsubscribe',
  // Remote Control QR pairing hand-off (CAN-2938). A phone's camera opens it,
  // usually signed out; a /login bounce here would run before the page could
  // move the pairing code out of the URL fragment, which does not survive
  // sign-in. The page holds no data: it stashes the code in the tab and sends
  // the visitor to `/chat?pair=1`, through sign-in when needed. Exact-match
  // only: every other /portal/* path still requires a session.
  REMOTE_CONTROL_PAIRING_PATH,
  // "Add to Slack" lander. The install is not tied to an account, so a
  // /login bounce would only get in the way. Its callback is under /api.
  '/slack',
  ...UNSTOPPABLE_FLAT_PRODUCT_SLUGS.map((slug) => `/${slug}`),
  ...UNSTOPPABLE_PRODUCT_SLUGS.map((slug) => `/products/${slug}`),
]);
