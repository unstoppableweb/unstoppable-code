import type { WebBrandRuntime } from '@canopy/protocol/brand';
import type { MarketingContent } from '@/content/unstoppable-product-pages';
import { CUSTOMIZE_LABEL } from '@canopy/protocol/ui-labels';
import { blogSitemapPaths, publishedBlogPosts } from '@/lib/blog/blog-corpus';
import { blogArticlePath } from '@/lib/blog/blog-paths';
import type { BlogPost } from '@/lib/blog/blog-schema';
import {
  MARKETPLACE_SITEMAP_TABS,
  marketingSitemapPaths,
  marketingUrl,
} from '@/lib/marketing-sitemap';
import { marketplaceListPath } from '@/lib/marketplace/marketplace-params';
import {
  publishedSupportArticles,
  supportSitemapPaths,
} from '@/lib/support/support-corpus';
import { supportArticlePath } from '@/lib/support/support-paths';
import type { SupportArticle } from '@/lib/support/support-schema';

export const LLMS_TXT_BLOG_POST_LIMIT = 10;

interface LlmsTxtOptions {
  /** The served brand; its canonical marketing origin governs its aliases. */
  brand: WebBrandRuntime;
  brandName: string;
  summary: string;
  content: MarketingContent;
  origin: URL;
  blogOrigin: string;
  releaseNotesEnabled: boolean;
  blogPosts: readonly BlogPost[];
  supportArticles: readonly SupportArticle[];
  /** Public client source; adds an external Product line when declared. */
  sourceRepository?: { url: string; license: string } | null;
}

interface CatalogLink {
  path: string;
  title: string;
  description: string;
}

function plainText(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function markdownText(value: string): string {
  // Escaping ASCII punctuation also prevents HTML/entity and Markdown injection.
  return plainText(value).replace(/[!-/:-@\[-`{-~]/g, '\\$&');
}

function markdownDestination(url: string): string {
  // URL has already serialized whitespace and HTML delimiters. Preserve existing
  // percent escapes and encode only Markdown's destination delimiters.
  return url.replaceAll('(', '%28').replaceAll(')', '%29');
}

/** Pure, deterministic catalog of eligible public pages and discovery resources. */
export function buildLlmsTxt(options: LlmsTxtOptions): string {
  const {
    content,
    origin,
    blogOrigin,
    blogPosts,
    supportArticles,
    releaseNotesEnabled,
  } = options;
  const eligible = new Set(
    marketingSitemapPaths(content, {
      releaseNotesEnabled,
      blogPaths: blogSitemapPaths(blogPosts),
      supportPaths: supportSitemapPaths(supportArticles),
    }).map(({ path }) => path),
  );
  const seen = new Set<string>();
  const sections = [
    `# ${markdownText(options.brandName)}\n\n> ${markdownText(options.summary)}`,
  ];

  function section(
    title: string,
    links: readonly CatalogLink[],
    externalLines: readonly string[] = [],
  ): void {
    const lines: string[] = [];
    for (const link of links) {
      if (
        !eligible.has(link.path) &&
        link.path !== '/blog/rss.xml' &&
        link.path !== '/sitemap.xml'
      )
        continue;
      const url = markdownDestination(
        marketingUrl(link.path, origin, blogOrigin, options.brand),
      );
      if (seen.has(url)) continue;
      seen.add(url);
      const label = plainText(link.title) || 'Page';
      const description = plainText(link.description) || 'Public information.';
      lines.push(
        `- [${markdownText(label)}](${url}): ${markdownText(description)}`,
      );
    }
    lines.push(...externalLines);
    if (lines.length > 0) sections.push(`## ${title}\n\n${lines.join('\n')}`);
  }

  // The repository is off-site, so it bypasses the sitemap eligibility check.
  const sourceRepository = options.sourceRepository;
  const sourceRepositoryLines = sourceRepository
    ? [
        `- [Source code](${markdownDestination(sourceRepository.url)}): ${markdownText(
          `The desktop and mobile apps are open source under the ${sourceRepository.license} license.`,
        )}`,
      ]
    : [];
  section(
    'Product',
    [
      { path: '/', title: options.brandName, description: options.summary },
      {
        path: '/code',
        title: 'Code',
        description: 'AI tools for software development.',
      },
      {
        path: '/work',
        title: 'Work',
        description: 'AI tools for everyday work.',
      },
      {
        path: '/download',
        title: 'Download',
        description: 'Get the app for your device.',
      },
      {
        path: '/about',
        title: 'About',
        description: 'Learn about the product and company.',
      },
    ],
    sourceRepositoryLines,
  );
  section(
    'Features',
    content.productSlugs.map((slug) => ({
      path: `/products/${slug}`,
      title: content.productPages[slug]?.seoTitle ?? slug,
      description:
        content.productPages[slug]?.seoDescription ??
        'Product features and capabilities.',
    })),
  );
  const articles = publishedSupportArticles(supportArticles);
  if (articles.length > 0)
    section('Docs & support', [
      {
        path: '/support',
        title: 'Support',
        description: 'Guides and answers to common questions.',
      },
      ...articles.map((article) => ({
        path: supportArticlePath(article),
        title: article.title,
        description: article.description,
      })),
    ]);
  section(
    CUSTOMIZE_LABEL,
    MARKETPLACE_SITEMAP_TABS.map((tab) => ({
      path: marketplaceListPath(tab),
      title:
        tab === 'marketplace'
          ? CUSTOMIZE_LABEL
          : tab === 'project-templates'
            ? 'Project templates'
            : tab[0].toUpperCase() + tab.slice(1),
      description:
        tab === 'marketplace'
          ? 'Browse public tools and resources.'
          : `Browse public ${tab.replaceAll('-', ' ')}.`,
    })),
  );
  section('Blog', [
    {
      path: '/blog',
      title: 'Blog',
      description: 'Articles and product updates.',
    },
    ...publishedBlogPosts(blogPosts)
      .slice(0, LLMS_TXT_BLOG_POST_LIMIT)
      .map((post) => ({
        path: blogArticlePath(post),
        title: post.title,
        description: post.description,
      })),
  ]);
  section('Optional', [
    {
      path: '/changelog',
      title: 'Changelog',
      description: 'Published release notes.',
    },
    { path: '/terms', title: 'Terms', description: 'Terms of service.' },
    { path: '/privacy', title: 'Privacy', description: 'Privacy policy.' },
    {
      path: '/blog/rss.xml',
      title: 'RSS feed',
      description: 'Subscribe to published blog articles.',
    },
    {
      path: '/sitemap.xml',
      title: 'Sitemap',
      description: 'All indexable public pages.',
    },
  ]);
  return `${sections.join('\n\n')}\n`;
}
