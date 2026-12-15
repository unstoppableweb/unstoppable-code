import type { MetadataRoute } from 'next';

// ---------------------------------------------------------------------------
// Search-engine indexing policy for anonymous web surfaces.
//
// IMPORTANT: this module is imported by `next.config.ts`, which Next transpiles
// before the `@/*` path alias exists. Keep it dependency-free — no `@/…`
// imports, and no runtime dependency beyond the type-only `next` import above.
// Adding one breaks the entire web build with an opaque resolution error.
//
// Canopy serves two very different kinds of anonymous page:
//
//   1. PUBLISHED pages the author deliberately made discoverable — marketing,
//      legal, and opt-in public profiles (`/profile/<username>` and the
//      plan/pipeline artifacts published onto them). These SHOULD be indexed.
//
//   2. CAPABILITY URLs — "anyone with the link" shares. `/s/skills/<uuid>`
//      (link sharing predates public profiles) and `/invite/<code>` are
//      unguessable, but a user who clicks "share" is choosing to hand a link to
//      specific people, NOT to publish to the open web. These MUST NOT be
//      indexed.
//
// Anthropic's July 2026 incident is the failure mode this module exists to
// prevent: their `/share/*` pages carried no noindex directive and were absent
// from robots.txt, so ~600 shared conversations (resumes, wallet setup, patient
// names) were crawled and served in Google/Bing results. The share feature
// worked as designed; discoverability was the leak.
//
// CAN-2361 REVERSAL (deliberate product decision, Brady/Sergii 2026-08-19):
// the public Skill, Plugin, Pipeline, Agent, and Workspace Template landers are
// now PUBLISHED
// lead-magnet pages and must be indexable. No conversation/run content has ever
// lived under those routes (shared runs are a separate authenticated surface),
// so lifting the `/share` blanket does not re-open the incident class above.
// PR #2811 extends that decision with an indexable `/share` SEO directory that
// intentionally enumerates newest public-share snapshots whether or not they
// were separately published on a public profile (Brady/Sergii, 2026-08-31).
// Any future `/share/<new-vertical>` inherits indexability and must make its own
// call at review time. This also retires the earlier "KNOWN ASYMMETRY" note:
// profile-published skills resolve to `/share/skills/<uuid>`, which is now
// indexable like the profile itself.
//
// Three deliberate choices below:
//
// * Capability paths are NOT `Disallow`ed for general search crawlers. A
//   `noindex` directive only takes effect if the crawler is allowed to fetch
//   the page and read it. Disallowing in robots.txt suppresses the fetch, so
//   Google can still index a URL-only entry it discovered from an inbound link
//   and never learns it was told not to. Allow the crawl, serve `noindex`.
//   (See `NOINDEX_PATH_PREFIXES` / `X_ROBOTS_TAG_NOINDEX`.)
//
// * AI TRAINING/INDEX crawlers ARE `Disallow`ed on those paths. They do not
//   power a "remove my page from results" flow, so the noindex-visibility
//   tradeoff above does not apply and a hard crawl block is strictly better.
//   User-triggered fetchers are deliberately NOT in that list — see
//   `AI_TRAINING_CRAWLER_USER_AGENTS`.
//
// * Link-unfurl bots are allowed even when the deployment is otherwise fully
//   disallowed, so share previews stay testable outside production. See
//   `LINK_UNFURL_USER_AGENTS`.
// ---------------------------------------------------------------------------

/**
 * Path prefixes whose responses must carry `X-Robots-Tag: noindex`. Wired into
 * `next.config.ts` `headers()` so the directive rides on EVERY response under
 * the prefix — HTML, route handlers, and non-HTML assets alike — instead of
 * depending on a `<meta name="robots">` tag the page happened to render.
 *
 * Pages under these prefixes should ALSO pass `index: false, follow: false` to
 * `buildBrandMetadata()`; the header is the backstop for the case where
 * `generateMetadata()` throws, times out, or is skipped.
 */
export const NOINDEX_PATH_PREFIXES: readonly string[] = [
  // `/share` is deliberately ABSENT since CAN-2361: skill/pipeline share
  // landers are indexable lead-magnet pages (see the reversal note in the
  // module header). `src/lib/__tests__/robots-policy.test.ts` pins the
  // absence so a well-meaning revert fails a test instead of silently
  // deindexing the published landers.
  //
  // The pre-CAN-2232 share prefix. `next.config.ts` 308s it to `/share/skills`,
  // but a crawler that fetches the old URL directly must still be told noindex
  // before it ever follows the redirect.
  //
  // CUTOVER NOTE: config `headers()` are applied BEFORE middleware, so once the
  // apex is armed this stamps `noindex, nofollow` onto the storefront-bound
  // 301s for the rest of `/s/*` (the storefront's site search) too, and
  // `nofollow` discourages crawlers from following and consolidating those
  // redirects. Storefront search URLs are almost certainly noindex anyway, but
  // narrow this entry to `LEGACY_SKILL_SHARE_PATH_PREFIX` at cutover so the
  // ceded paths are not affected.
  '/s',
  // Organization invite landers. The code is a 128-bit `randomBytes(16)`
  // base64url token; indexing one would publish a redeemable invite.
  '/invite',
  // Work Digests are capability URLs containing complete user/org reports.
  // Keep the rest of `/share` indexable for published skill/pipeline landers.
  '/share/digests',
  // Shared-container link landers. The token is a bearer capability that
  // turns into a grant on first open; it is handed to specific people, never
  // published. Pinned against `SHARED_CONTAINER_LINK_PATH_PREFIX` by
  // `robots-policy.test.ts` (this module cannot import workspace packages).
  '/share/view',
  // Shared artifact pages (CAN-8017). Team and organization artifacts are
  // private content, and a public one is handed out, not published. Pinned
  // against `sharedArtifactSharePath` by a scratch test only (this module
  // cannot import workspace packages); the AI crawler `/share/` disallow
  // already covers it.
  '/share/artifacts',
  // Shared Bot pages (CAN-9526). An "Anyone with the link" Bot is handed
  // out, not published, and team or organization Bots are private. Both the
  // page and its pre-CAN-10095 path, which redirects to it.
  '/portal/bots',
  '/portal/plugins/bots',
  // JSON APIs are never a search result. Cheap belt-and-braces.
  '/api',
];

/**
 * Value served in the `X-Robots-Tag` response header for
 * {@link NOINDEX_PATH_PREFIXES}.
 *
 * `noarchive` is included so no crawler serves a cached copy of a share page
 * after the author unshares it — deindexing is worthless if the cache survives.
 */
export const X_ROBOTS_TAG_NOINDEX = 'noindex, nofollow, noarchive';

/** One `next.config.ts` `headers()` entry. */
export interface NoindexHeaderRule {
  source: string;
  headers: Array<{ key: string; value: string }>;
}

/**
 * The `headers()` rules `next.config.ts` returns, one per
 * {@link NOINDEX_PATH_PREFIXES} entry.
 *
 * This lives here rather than inline in `next.config.ts` so it is testable:
 * `next.config.ts` uses `import.meta.url`, which Jest's CJS transform cannot
 * load, so a test can never import the config to assert the derived sources.
 * Keeping the mapping in this module closes the gap between the pinned prefix
 * list and the rules actually shipped.
 *
 * `${prefix}/:path*` compiles to `^/s(?:/(...))?(?:/)?$`, which matches the
 * bare prefix, nested paths, and trailing-slash forms.
 */
export function buildNoindexHeaderRules(): NoindexHeaderRule[] {
  return NOINDEX_PATH_PREFIXES.map((prefix) => ({
    source: `${prefix}/:path*`,
    headers: [{ key: 'X-Robots-Tag', value: X_ROBOTS_TAG_NOINDEX }],
  }));
}

/**
 * Bots that crawl broadly to build an AI training corpus or an answer index.
 * Unlike Googlebot they publish no deindex mechanism, so the noindex-visibility
 * tradeoff does not apply and capability URLs are blocked from fetching
 * outright.
 *
 * Deliberately EXCLUDES user-triggered fetchers (`ChatGPT-User`, `Claude-User`,
 * `Perplexity-User`): those retrieve a single URL because a human pasted it,
 * build no index, and retain nothing. Blocking them would break a legitimate
 * recipient flow — someone who was handed a share link asking an assistant to
 * read it — without preventing any of the harm this module targets.
 */
const AI_TRAINING_CRAWLER_USER_AGENTS: readonly string[] = [
  'GPTBot',
  'OAI-SearchBot',
  'ClaudeBot',
  'anthropic-ai',
  'PerplexityBot',
  'CCBot',
  'Google-Extended',
  'Applebot-Extended',
  'Bytespider',
  'meta-externalagent',
];

/** Path patterns AI training/index crawlers are blocked from fetching. */
const AI_CRAWLER_DISALLOW: readonly string[] = [
  '/share/',
  '/portal/plugins/',
  // Shared Bot pages (CAN-10095); the old Bot path is under `/portal/plugins/`.
  '/portal/bots/',
  // Legacy share prefix, kept alongside the new one for the same reason it is
  // kept in NOINDEX_PATH_PREFIXES: the redirect is only honored if the crawler
  // is willing to fetch, and these crawlers must not fetch either shape.
  '/s/',
  '/invite/',
  '/api/',
];

/**
 * Link-preview bots. They fetch a single URL to render an unfurl card, build no
 * index, and surface nothing that was not already pasted into the conversation.
 *
 * They are allowed even on a fully-disallowed deployment because staging is
 * where branded unfurls get validated — `/opengraph-image` carries a dedicated
 * `proxy.ts` exemption written for exactly these user agents, and a blanket
 * `Disallow: /` would silently make that untestable outside production.
 */
const LINK_UNFURL_USER_AGENTS: readonly string[] = [
  'Slackbot-LinkExpanding',
  'Twitterbot',
  'facebookexternalhit',
  'LinkedInBot',
  'Discordbot',
  'TelegramBot',
  'WhatsApp',
  'iMessageBot',
];

/**
 * Whether this deployment may appear in search results at all.
 *
 * Fail-closed on purpose: staging, preview, and local hosts are real,
 * publicly-resolvable brand hostnames (each brand's staging entry in
 * `brands/<id>/brand.json` `web.hostnames`), so anything but an explicit
 * production opt-in is treated as "do not index". Production sets
 * `CANOPY_WEB_SEARCH_INDEXING=true` via Helm `extraEnv`.
 */
export function isSearchIndexingEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return env.CANOPY_WEB_SEARCH_INDEXING === 'true';
}

/**
 * Path of the generated sitemap, relative to the request origin. Matches the
 * route Next derives from `app/sitemap.ts`, and the `proxy.ts`
 * `ASSET_EXACT_GUARDS` entry that keeps it reachable anonymously.
 */
export const SITEMAP_PATH = '/sitemap.xml';

export interface BuildRobotsPolicyOptions {
  /** Result of {@link isSearchIndexingEnabled} for the running deployment. */
  indexingEnabled: boolean;
  /**
   * Absolute public origin that served this request, used to build the
   * `Sitemap:` line. Robots.txt requires an absolute sitemap URL, and Canopy
   * serves several brand hostnames from one deployment, so the origin has to
   * come from the request rather than a baked-in constant. Resolved by
   * `app/robots.ts` through the same `getRequestOrigin()` helper `app/sitemap.ts`
   * uses, so both routes agree on the host they are publishing.
   */
  origin: URL;
}

/**
 * A single robots.txt group. Narrower than Next's `MetadataRoute.Robots` rule
 * union (which makes `userAgent` required in one variant and optional in the
 * other) so callers and tests can read fields off a rule without narrowing.
 */
export interface RobotsPolicyRule {
  userAgent: string | string[];
  allow?: string | string[];
  disallow?: string | string[];
}

/** {@link MetadataRoute.Robots} narrowed to the rule shape this module emits. */
export interface RobotsPolicy extends MetadataRoute.Robots {
  rules: RobotsPolicyRule[];
}

/**
 * Pure robots.txt policy builder. Takes an already-resolved flag (no
 * `process.env` or `headers()` access) so it unit-tests without mocking Next
 * internals, per the apps/web service-layer standard.
 */
export function buildRobotsPolicy({
  indexingEnabled,
  origin,
}: BuildRobotsPolicyOptions): RobotsPolicy {
  if (!indexingEnabled) {
    // Non-production deployment: block every indexing crawler, but keep
    // link-unfurl bots working so share previews stay testable on staging.
    //
    // NO `Sitemap:` line here on purpose. `app/sitemap.ts` fails closed on the
    // same flag and serves an empty sitemap off-production, but advertising the
    // URL anyway would invite crawlers to fetch a staging host we just told to
    // stay out — and would republish every marketing URL the moment someone
    // relaxed that route's gate. Absent is the fail-closed default.
    return {
      rules: [
        { userAgent: '*', disallow: '/' },
        { userAgent: [...LINK_UNFURL_USER_AGENTS], allow: '/' },
      ],
    };
  }

  return {
    rules: [
      {
        userAgent: '*',
        // `/share/` and `/invite/` are intentionally absent from `disallow` — see
        // the module header. They are kept crawlable so the `noindex` header
        // in `next.config.ts` is actually read and honored.
        allow: '/',
        disallow: ['/api/'],
      },
      {
        userAgent: [...AI_TRAINING_CRAWLER_USER_AGENTS],
        disallow: [...AI_CRAWLER_DISALLOW],
      },
    ],
    // Next does NOT emit this automatically from the presence of
    // `app/sitemap.ts`; without it the generated robots.txt has no `Sitemap:`
    // line and the sitemap is discoverable only by accident.
    sitemap: new URL(SITEMAP_PATH, origin).toString(),
  };
}
