import {
  UNSTOPPABLE_FLAT_PRODUCT_SLUGS,
  UNSTOPPABLE_PRODUCT_SLUGS,
} from '@/content/unstoppable-product-slugs';
import type { WebBrandRuntime } from '@canopy/protocol/brand';
import { isAutomaticSsoEntry } from '@/lib/web-signin/entry-policy';

const PRODUCT_PATHS = new Set(
  UNSTOPPABLE_PRODUCT_SLUGS.map((slug) => `/products/${slug}`),
);
const FLAT_PRODUCTS = new Set<string>(UNSTOPPABLE_FLAT_PRODUCT_SLUGS);
const MARKETING_PAGES = new Set([
  '/',
  '/code',
  '/work',
  '/about',
  '/download',
  '/terms',
  '/privacy',
  '/changelog',
]);

/**
 * The brand's marketing apex and the hosts that serve it (CAN-7958): its
 * `web.marketing.canonicalOrigin`, and the brand's `web.hostnames` that are
 * that host or one of its subdomains. Null for a brand without a canonical
 * origin, which includes every brand while `CANOPY_WEB_MARKETING_SITE=off`
 * strips the marketing block.
 */
function marketingDomain(
  brand: WebBrandRuntime | null,
): { origin: string; apex: string; aliases: ReadonlySet<string> } | null {
  const origin = brand?.web.marketing?.canonicalOrigin;
  if (brand === null || origin === undefined) return null;
  const apex = new URL(origin).host;
  const aliases = new Set(
    brand.web.hostnames.filter((host) => host.endsWith(`.${apex}`)),
  );
  return { origin, apex, aliases };
}

/** Discovery must nominate the configured marketing host, not its serving alias. */
export function preferredMarketingOrigin(
  origin: URL,
  configuredOrigin: string,
  brand: WebBrandRuntime | null,
): URL {
  const domain = marketingDomain(brand);
  return domain !== null &&
    configuredOrigin === domain.origin &&
    (origin.host === domain.apex || domain.aliases.has(origin.host))
    ? new URL(domain.origin)
    : origin;
}

/** Closed marketing-only migration. Never widen this to the app/public-route allowlist. */
export function resolveRootMarketingRedirect(input: {
  requestHost: string | null;
  pathname: string;
  search: string;
  method: string;
  canonicalOrigin: string;
  /** The brand served on `requestHost`; see `resolveBrandFromHost`. */
  brand: WebBrandRuntime | null;
  signInMode?: string;
}): URL | null {
  const domain = marketingDomain(input.brand);
  if (
    domain === null ||
    input.canonicalOrigin !== domain.origin ||
    !domain.aliases.has(input.requestHost?.trim().toLowerCase() ?? '') ||
    !['GET', 'HEAD'].includes(input.method) ||
    /[\\\u0000-\u0020?#]/.test(input.pathname)
  )
    return null;
  const path = input.pathname.replace(/\/+$/, '') || '/';
  // Blog/support page ownership must not move their static assets. RSS is an
  // intentional public discovery endpoint, not an app or asset request.
  if (/\.[^/]+$/.test(path) && path !== '/blog/rss.xml') return null;
  if (
    path === '/' &&
    isAutomaticSsoEntry({
      requestHost: input.requestHost,
      mode: input.signInMode === 'oidc' ? 'oidc' : 'legacy-ud',
    })
  )
    return null;
  const canonicalPath =
    MARKETING_PAGES.has(path) ||
    PRODUCT_PATHS.has(path) ||
    path === '/blog' ||
    path.startsWith('/blog/') ||
    path === '/support' ||
    path.startsWith('/support/')
      ? path
      : FLAT_PRODUCTS.has(path.slice(1))
        ? `/products${path}`
        : null;
  if (canonicalPath === null) return null;
  const destination = new URL(canonicalPath, domain.origin);
  if (destination.pathname !== canonicalPath) return null;
  // Do not reparse URLSearchParams: preserve encoding, repeated keys, UTMs and gclid.
  destination.search = input.search;
  return destination;
}
