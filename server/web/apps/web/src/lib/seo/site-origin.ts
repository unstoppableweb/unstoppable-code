/** Trusted deployment origin shared by public SEO, including historical blog URLs. */
const LOCAL_DEV_ORIGIN = 'http://localhost:3000';

/**
 * Origin of a configured URL string, or `null` when the value is missing or
 * malformed. Malformed configuration must never throw at module scope — a typo
 * in one optional env var should not take the whole marketing surface down.
 *
 * `new URL()` alone is not enough to deliver that guarantee. It only throws
 * when there is no parseable scheme; a value that parses into an *opaque*
 * origin resolves `.origin` to the literal string `'null'`, which is truthy
 * and would be returned as a usable origin:
 *
 * - `new URL('localhost:3000').origin` -> `'null'` (a host:port with the
 *   scheme omitted — by far the likeliest typo for this variable)
 * - `new URL('app.unstoppable.ai:443').origin` -> `'null'`
 * - `new URL('foo://bar').origin` -> `'null'`
 *
 * Downstream, `blogCanonicalUrl()` and `absoluteBlogUrl()` would then call
 * `new URL(path, 'null')`, which throws `TypeError: Invalid URL` inside
 * `generateMetadata()` and the page body — 500ing `/blog`, every article,
 * every category archive, and `/sitemap.xml`. So the scheme is checked
 * explicitly and opaque origins are rejected, which is what actually makes a
 * malformed value fall through to the next candidate.
 */
function originOf(configured: string | undefined): string | null {
  if (!configured) {
    return null;
  }
  try {
    const url = new URL(configured);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return null;
    }
    // Opaque origins serialize as the literal string 'null'.
    return url.origin === 'null' ? null : url.origin;
  } catch {
    return null;
  }
}

/**
 * Resolution order:
 *
 * 1. `CANOPY_WEB_BLOG_CANONICAL_ORIGIN` — optional, non-secret, and **set
 *    explicitly per deployed environment**, not only when the blog's public
 *    host diverges from the app's. See `docs/web-secrets-and-config.md` § Blog
 *    canonical origin.
 * 2. The `BETTER_AUTH_URL` **origin** (path and query stripped). This is the
 *    fallback safety net, not the expected source: the deployment
 *    configuration does not set `BETTER_AUTH_URL` alongside it, so an origin
 *    resolved through it is not verifiable from that configuration, and an
 *    auth-host move would silently repoint every canonical, `og:url`,
 *    `og:image`, RSS link, JSON-LD `url`, and blog sitemap entry. That is
 *    exactly why (1) is declared explicitly.
 * 3. The local dev origin, so unit tests and `npm run dev:web` produce usable
 *    absolute URLs without any environment at all.
 */
export function siteCanonicalOrigin(): string {
  return (
    originOf(process.env.CANOPY_WEB_BLOG_CANONICAL_ORIGIN) ??
    originOf(process.env.BETTER_AUTH_URL) ??
    LOCAL_DEV_ORIGIN
  );
}

export type CanonicalScope = 'marketing' | 'app';

/** App/auth URLs must never inherit the independently deployed marketing host. */
export function appCanonicalOrigin(): string {
  return originOf(process.env.BETTER_AUTH_URL) ?? LOCAL_DEV_ORIGIN;
}

/** Only a site-relative pathname can contribute to a canonical URL. */
function canonicalUrl(path: string, origin: string): string {
  if (
    !path.startsWith('/') ||
    path.startsWith('//') ||
    /[\\\u0000-\u0020]/.test(path)
  ) {
    throw new Error('Expected a site-relative canonical path');
  }
  const url = new URL(path, origin);
  url.search = '';
  url.hash = '';
  url.pathname = url.pathname.replace(/\/+$/, '') || '/';
  return url.toString();
}

export function siteCanonicalUrl(path: string): string {
  return canonicalUrl(path, siteCanonicalOrigin());
}

export function appCanonicalUrl(path: string, origin?: URL): string {
  return canonicalUrl(path, origin?.origin ?? appCanonicalOrigin());
}
