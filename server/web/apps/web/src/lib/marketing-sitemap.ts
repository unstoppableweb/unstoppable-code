import {
  marketplaceListPath,
  type MarketplaceTab,
} from '@/lib/marketplace/marketplace-params';
import type { MetadataRoute } from 'next';
import type { WebBrandRuntime } from '@canopy/protocol/brand';
import type { MarketingContent } from '@/content/unstoppable-product-pages';
import { blogCanonicalOrigin } from '@/lib/blog/blog-origin';
import { supportCanonicalOrigin } from '@/lib/support/support-origin';
import { preferredMarketingOrigin } from '@/lib/marketing-domain';
import { appCanonicalUrl } from '@/lib/seo/site-origin';

// ---------------------------------------------------------------------------
// Pure `/sitemap.xml` body builder for the brand-owned marketing surface.
//
// Split out of `app/sitemap.ts` for the same reason `robots-policy.ts` is split
// out of `app/robots.ts`: the route file resolves the request brand through
// `headers()`, which cannot be unit-tested without mocking Next internals, so
// the decision about WHICH URLs ship lives here where it is directly testable.
//
// OWNERSHIP IS NOT OPTIONAL HERE. The `unstoppable.ai` apex is shared with the
// e-commerce storefront (`docs/web-reserved-paths.md`), so every path emitted
// below must be one Canopy actually serves. Emitting a storefront path would
// publish a sitemap entry that 301s off-site. That is why the slug lists come
// from `MarketingContent` — the same manifest that drives the owned-route
// generator, the proxy allowlist, and the routes themselves — instead of a
// hand-typed list that can drift into claiming a ceded segment.
// ---------------------------------------------------------------------------

/** Eligible public catalog entry before canonical-origin resolution. */
interface MarketingSitemapPath {
  path: string;
  priority: number;
  changeFrequency: 'weekly' | 'monthly';
}

/** Request-resolved facts the path list depends on. */
export interface MarketingSitemapOptions {
  /** Publish the changelog only when anonymous visitors can read it. */
  releaseNotesEnabled?: boolean;
  /** Canonical blog paths computed by the blog corpus service. */
  blogPaths: readonly string[];
  /** Canonical support paths computed by the support corpus service. */
  supportPaths?: readonly string[];
}

/**
 * Canopy-owned public catalog paths — CANONICAL URLs ONLY.
 *
 * Shared with llms.txt. App-scoped Marketplace paths remain discoverable there,
 * but buildMarketingSitemap excludes them from the root marketing XML rather
 * than nominating noncanonical copies or assuming cross-host sitemap authority.
 *
 * THE FLAT COMPATIBILITY ROUTES ARE DELIBERATELY ABSENT. Canopy serves each
 * product page at two real, indexable, Canopy-owned URLs: `/products/<slug>`
 * and the flat `/<slug>`. They are not equals. Every flat route declares
 * `/products/<slug>` as its `rel=canonical`
 * (`components/unstoppable-product-route.tsx`), which is a request to drop the
 * flat URL from the index and consolidate its signals onto the canonical one.
 * A sitemap is a set of index nominations, so nominating both halves of a
 * canonical pair asks for exactly what the canonical tag asks against.
 *
 * The discovery argument does not rescue them either, because there is nothing
 * to discover: the flat routes exist for inbound links of an already-shipped
 * shape, so the URLs are by definition already in circulation, and no Canopy
 * surface links to them — the primary nav
 * (`content/unstoppable-marketing-nav.ts`) and every internal link use
 * `/products/<slug>`. Emitting them bought a duplicate nomination for URLs that
 * are already reachable, and paid for it in split signals and crawl budget.
 *
 * They remain fully served and fully indexable; they are simply not advertised.
 * `docs/web-reserved-paths.md` records the same rule from the ownership side:
 * "Navigation and metadata use `/products/<slug>` as canonical so the
 * compatibility route does not split search signals."
 *
 * `/download` ships here unconditionally: it renders for every brand and every
 * visitor. `/about` is corpus-gated like the
 * `/code` and `/work` landings above, so reaching this builder with resolved
 * `MarketingContent` is the condition that makes it eligible. `/terms` and
 * `/privacy` are Canopy-owned (`lib/generated/owned-routes.ts`), anonymously
 * reachable (`PUBLIC_EXACT_PATHS` in `lib/routes/public-routes.ts`), indexable
 * (absent from
 * `NOINDEX_PATH_PREFIXES`), and unconditional, so they need no
 * `MarketingSitemapOptions` switch. Everything else Canopy serves is either
 * authenticated, a capability URL, or `noindex` (`robots-policy.ts`), so it has
 * no business in a sitemap.
 */
export const MARKETPLACE_SITEMAP_TABS = [
  'marketplace',
  'skills',
  'plugins',
  'workflows',
  'collections',
  'agents',
  'project-templates',
] as const satisfies readonly MarketplaceTab[];

export function marketingSitemapPaths(
  content: MarketingContent,
  options: MarketingSitemapOptions,
): MarketingSitemapPath[] {
  const entries: MarketingSitemapPath[] = [
    { path: '/', priority: 1, changeFrequency: 'weekly' },
    { path: '/code', priority: 0.9, changeFrequency: 'weekly' },
    { path: '/work', priority: 0.9, changeFrequency: 'weekly' },
    { path: '/about', priority: 0.7, changeFrequency: 'monthly' },
    // Conversion surfaces, ranked with the landings rather than the product
    // pages: both are public (`PUBLIC_EXACT_PATHS` in
    // `lib/routes/public-routes.ts`), indexable, Canopy-owned, and the
    // highest-intent destinations on the marketing site.
    { path: '/download', priority: 0.9, changeFrequency: 'weekly' },

    // The public Marketplace (CAN-2989): its landing and the seven kind tabs
    // that list deliberately public shares. Individual details are discovered
    // by following the server-rendered links. Search (`?q=`) and paged URLs are
    // never listed, and neither is the account-only MCP servers tab.
    ...MARKETPLACE_SITEMAP_TABS.map(
      (tab): MarketingSitemapPath => ({
        path: marketplaceListPath(tab),
        priority: tab === 'marketplace' ? 0.8 : 0.6,
        changeFrequency: 'weekly',
      }),
    ),
    // Legal pages. Indexable and worth nominating — "<brand> terms" and
    // "<brand> privacy" are real queries, and a policy page that is not in the
    // index is one a reviewer cannot find — but ranked well below the
    // conversion surfaces they sit behind, and reported as changing on legal
    // review rather than on release cadence.
    { path: '/terms', priority: 0.3, changeFrequency: 'monthly' },
    { path: '/privacy', priority: 0.3, changeFrequency: 'monthly' },
  ];

  if (options.releaseNotesEnabled) {
    entries.push({
      path: '/changelog',
      priority: 0.6,
      changeFrequency: 'weekly',
    });
  }

  for (const slug of content.productSlugs) {
    entries.push({
      path: `/products/${slug}`,
      priority: 0.8,
      changeFrequency: 'monthly',
    });
  }

  for (const path of options.blogPaths) {
    entries.push({
      path,
      priority: path === '/blog' ? 0.8 : 0.7,
      changeFrequency: 'weekly',
    });
  }

  for (const path of options.supportPaths ?? []) {
    entries.push({
      path,
      priority: path === '/support' ? 0.8 : 0.7,
      changeFrequency: 'weekly',
    });
  }

  return entries;
}

function isAppMarketplacePath(path: string): boolean {
  return path.startsWith('/portal/plugins/');
}

// Sitemap-only curation from the growth review. Keep these articles served,
// indexable, and available in llms.txt; do not exclude their whole categories.
const OMITTED_SUPPORT_SITEMAP_PATHS: ReadonlySet<string> = new Set([
  '/support/troubleshooting/contact-support',
  '/support/accounts-and-billing/sign-in-to-your-account',
]);

/** Resolve canonical destinations shared by the sitemap and text catalog. */
export function marketingUrl(
  path: string,
  origin: URL,
  blogOrigin: string,
  brand: WebBrandRuntime,
): string {
  if (isAppMarketplacePath(path)) return appCanonicalUrl(path);
  return new URL(
    path,
    path === '/blog' || path.startsWith('/blog/')
      ? blogOrigin
      : path === '/support' || path.startsWith('/support/')
        ? supportCanonicalOrigin(brand, origin)
        : preferredMarketingOrigin(origin, blogOrigin, brand),
  ).toString();
}

/** Resolve the marketing paths into absolute-URL sitemap entries. */
export interface BuildMarketingSitemapOptions extends MarketingSitemapOptions {
  /** The served brand; its canonical marketing origin governs its aliases. */
  brand: WebBrandRuntime;
}

export function buildMarketingSitemap(
  content: MarketingContent,
  origin: URL,
  options: BuildMarketingSitemapOptions,
): MetadataRoute.Sitemap {
  // The configured production marketing origin also governs its serving aliases.
  // Other deployments retain their existing request/blog/support origin policy.
  const blogOrigin = blogCanonicalOrigin();
  return marketingSitemapPaths(content, options)
    .filter(
      ({ path }) =>
        !isAppMarketplacePath(path) && !OMITTED_SUPPORT_SITEMAP_PATHS.has(path),
    )
    .map(({ path, priority, changeFrequency }) => ({
      url: marketingUrl(path, origin, blogOrigin, options.brand),
      changeFrequency,
      priority,
    }));
}
