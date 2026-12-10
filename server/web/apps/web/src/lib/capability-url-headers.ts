// ---------------------------------------------------------------------------
// Transport headers for capability-URL landers whose token must not leave the
// page.
//
// IMPORTANT: this module is imported by `next.config.ts`, which Next transpiles
// before the `@/*` path alias exists and which cannot import workspace
// packages. Keep it dependency-free. The literal prefixes below are pinned
// against their `@canopy/protocol` constants by
// `src/lib/__tests__/capability-url-headers.test.ts`.
// ---------------------------------------------------------------------------

/**
 * Path prefixes whose responses must carry `Referrer-Policy: no-referrer`.
 *
 * The shared-container link lander's URL is the bearer token itself. Without
 * this header, following any outbound link from the page (the download page
 * on another host, a profile avatar, an analytics beacon) could hand the full
 * URL to that destination in the `Referer` header.
 */
export const NO_REFERRER_PATH_PREFIXES: readonly string[] = [
  '/share/view',
  // Shared artifact pages (CAN-8017): the URL names a private artifact, and
  // links opened from its content must not carry it to the destination.
  '/share/artifacts',
  // Shared Bot pages (CAN-9526): an "Anyone with the link" Bot's id is the
  // link, so no request from its page may carry the page URL.
  '/portal/plugins/bots',
];

/**
 * Sign-in bounces that carry where to go next in `callbackURL`. When that
 * callback is one of the pages above, the bounce URL names the capability too
 * (`/login?callbackURL=/portal/plugins/bots/<id>`), so it gets the same header
 * (CAN-9526). Mirrors the `/login` and `/two-factor` bounces `isCapabilityUrl`
 * in `src/lib/sensitive-url.ts` reads; the golden pins the two together.
 */
export const NO_REFERRER_AUTH_BOUNCE_PATHS: readonly string[] = [
  '/login',
  '/two-factor',
];

/** One `next.config.ts` `headers()` entry. */
export interface CapabilityUrlHeaderRule {
  source: string;
  /** Next matches `value` as a regex anchored at both ends. */
  has?: Array<{ type: 'query'; key: string; value: string }>;
  headers: Array<{ key: string; value: string }>;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * The `callbackURL` values that name a {@link NO_REFERRER_PATH_PREFIXES} page,
 * relative or absolute. Deliberately broad: a match only withholds the
 * referrer.
 */
export const NO_REFERRER_CALLBACK_PATTERN = `.*(?:${NO_REFERRER_PATH_PREFIXES.map(
  escapeRegExp,
).join('|')})(?:[/?#].*)?`;

/**
 * The `headers()` rules `next.config.ts` returns: one per
 * {@link NO_REFERRER_PATH_PREFIXES} entry, then one per
 * {@link NO_REFERRER_AUTH_BOUNCE_PATHS} entry for a bounce whose `callbackURL`
 * names such a page. Kept here rather than inline so a test can assert the
 * shipped rules (`next.config.ts` itself is not loadable under Jest).
 */
export function buildNoReferrerHeaderRules(): CapabilityUrlHeaderRule[] {
  const headers = [{ key: 'Referrer-Policy', value: 'no-referrer' }];
  return [
    ...NO_REFERRER_PATH_PREFIXES.map((prefix) => ({
      source: `${prefix}/:path*`,
      headers,
    })),
    ...NO_REFERRER_AUTH_BOUNCE_PATHS.map((path) => ({
      source: path,
      has: [
        {
          type: 'query' as const,
          key: 'callbackURL',
          value: NO_REFERRER_CALLBACK_PATTERN,
        },
      ],
      headers,
    })),
  ];
}
