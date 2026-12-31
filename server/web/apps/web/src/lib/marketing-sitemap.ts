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

interface MarketingSitemapPath {
  path: string;
  priority: number;
  changeFrequency: 'weekly' | 'monthly';
}

export interface MarketingSitemapOptions {
  blogPaths: readonly string[];
  supportPaths?: readonly string[];
}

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
    { path: '/download', priority: 0.9, changeFrequency: 'weekly' },

    ...MARKETPLACE_SITEMAP_TABS.map((tab): MarketingSitemapPath => ({
      path: marketplaceListPath(tab),
      priority: tab === 'marketplace' ? 0.8 : 0.6,
      changeFrequency: 'weekly',
    })),
    { path: '/terms', priority: 0.3, changeFrequency: 'monthly' },
    { path: '/privacy', priority: 0.3, changeFrequency: 'monthly' },
  ];

  entries.push({
    path: '/changelog',
    priority: 0.6,
    changeFrequency: 'weekly',
  });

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

const OMITTED_SUPPORT_SITEMAP_PATHS: ReadonlySet<string> = new Set([
  '/support/troubleshooting/contact-support',
  '/support/accounts-and-billing/sign-in-to-your-account',
]);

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

export interface BuildMarketingSitemapOptions extends MarketingSitemapOptions {
  brand: WebBrandRuntime;
}

export function buildMarketingSitemap(
  content: MarketingContent,
  origin: URL,
  options: BuildMarketingSitemapOptions,
): MetadataRoute.Sitemap {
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
