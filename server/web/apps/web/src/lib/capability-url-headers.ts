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
];

/** One `next.config.ts` `headers()` entry. */
export interface CapabilityUrlHeaderRule {
  source: string;
  headers: Array<{ key: string; value: string }>;
}

/**
 * The `headers()` rules `next.config.ts` returns, one per
 * {@link NO_REFERRER_PATH_PREFIXES} entry. Kept here rather than inline so a
 * test can assert the shipped rules (`next.config.ts` itself is not loadable
 * under Jest).
 */
export function buildNoReferrerHeaderRules(): CapabilityUrlHeaderRule[] {
  return NO_REFERRER_PATH_PREFIXES.map((prefix) => ({
    source: `${prefix}/:path*`,
    headers: [{ key: 'Referrer-Policy', value: 'no-referrer' }],
  }));
}
