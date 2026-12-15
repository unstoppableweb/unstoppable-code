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
  // link, so no request from its page may carry the page URL. The old path
  // (before CAN-10095) only redirects here; its rule stays in case a page is
  // ever served there again.
  '/portal/bots',
  '/portal/plugins/bots',
];

/**
 * Sign-in bounces that carry where to go next in `callbackURL`. When that
 * callback is one of the pages above, the bounce URL names the capability too
 * (`/login?callbackURL=/portal/bots/<id>`), so it gets the same header
 * (CAN-9526). `isSecretUrl` in `src/lib/sensitive-url.ts` reads the same
 * bounces; the golden pins the two together.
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
 * A path separator inside a `callbackURL` value at any nesting depth. Next
 * decodes the value once, so a bounce nested inside another bounce
 * (`/login?callbackURL=%2Ftwo-factor%3FcallbackURL%3D%252Fportal%252Fbots…`)
 * still has its inner separators percent-encoded, once more per hop (CAN-9647).
 * A backslash counts too: the URL parser reads it as `/`.
 */
const NESTED_SEPARATOR = '(?:[/\\\\]|%(?:25)*(?:2[fF]|5[cC]))';
/** What may end a capability prefix, at any nesting depth: a separator, `?` or `#`. */
const NESTED_PREFIX_END = `(?:${NESTED_SEPARATOR}|\\?|%(?:25)*3[fF]|#|%(?:25)*23)`;
/** Any characters, line breaks included (Next compiles the value without flags). */
const ANY_TEXT = '[\\s\\S]*';

/**
 * The `callbackURL` values that name a {@link NO_REFERRER_PATH_PREFIXES} page,
 * relative or absolute, directly or through further sign-in bounces nested at
 * any depth. Deliberately broad: a match only withholds the referrer.
 */
export const NO_REFERRER_CALLBACK_PATTERN = `${ANY_TEXT}(?:${NO_REFERRER_PATH_PREFIXES.map(
  (prefix) => prefix.split('/').map(escapeRegExp).join(NESTED_SEPARATOR),
).join('|')})(?:${NESTED_PREFIX_END}${ANY_TEXT})?`;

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
