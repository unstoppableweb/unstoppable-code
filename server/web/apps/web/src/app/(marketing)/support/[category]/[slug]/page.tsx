import { cache, type JSX } from 'react';
import type { Metadata } from 'next';
import Image from 'next/image';
import Link from 'next/link';
import { notFound, permanentRedirect } from 'next/navigation';
import { ArticleBody } from '@/components/blog/article-body';
import { JsonLd } from '@/components/blog/json-ld';
import { SupportContactCta } from '@/components/support/support-contact-cta';
import { SupportBreadcrumb } from '@/components/support/support-breadcrumb';
import { UnstoppableMarketingShell } from '@/components/unstoppable-marketing-shell';
import styles from '@/components/support/support-pages.module.css';
import type { SupportCategory } from '@/content/support/categories';
import { formatBlogDate } from '@/lib/blog/blog-presentation';
import { resolveMarketingChromeFlags } from '@/lib/marketing-chrome-flags';
import { getRequestOrigin } from '@/lib/request-origin';
import {
  findPublishedSupportArticle,
  findPublishedSupportArticleBySlug,
} from '@/lib/support/support-corpus';
import {
  buildSupportArticleJsonLd,
  buildSupportBreadcrumbJsonLd,
  buildSupportFaqJsonLd,
} from '@/lib/support/support-jsonld';
import { buildSupportMetadata } from '@/lib/support/support-metadata';
import {
  supportCanonicalOrigin,
  supportContactEmail,
} from '@/lib/support/support-origin';
import {
  SUPPORT_INDEX_PATH,
  supportArticlePath,
  supportCategoryPath,
} from '@/lib/support/support-paths';
import {
  resolveSupportAuthor,
  resolveSupportCategory,
  supportCanonicalUrl,
} from '@/lib/support/support-registry';
import type { SupportArticle } from '@/lib/support/support-schema';
import { requireMarketingBrandForCurrentRequest } from '@/lib/unstoppable-marketing-brand';

interface SupportArticleParams {
  params: Promise<{ category: string; slug: string }>;
}

interface LoadedSupportArticle {
  article: SupportArticle;
  category: SupportCategory;
}

// cache() dedupes the corpus lookup between generateMetadata and the page body
// within a single request.
const loadSupportArticle = cache(
  (categoryId: string, slug: string): LoadedSupportArticle | undefined => {
    const article = findPublishedSupportArticle(categoryId, slug);
    if (article === undefined) return undefined;
    const category = resolveSupportCategory(article.category);
    return category === undefined ? undefined : { article, category };
  },
);

export async function generateMetadata({
  params,
}: SupportArticleParams): Promise<Metadata> {
  const [{ category, slug }, brand, origin] = await Promise.all([
    params,
    requireMarketingBrandForCurrentRequest(),
    getRequestOrigin(),
  ]);
  const loaded = loadSupportArticle(category, slug);
  if (loaded === undefined) {
    return buildSupportMetadata({
      brand,
      follow: false,
      index: false,
      origin,
      path: SUPPORT_INDEX_PATH,
      title: 'Support',
    });
  }
  const { article } = loaded;
  const author = resolveSupportAuthor(article.author);
  return buildSupportMetadata({
    authors: author === undefined ? undefined : [author.url],
    brand,
    description: article.description,
    images:
      article.heroImage === undefined
        ? undefined
        : [
            supportCanonicalUrl(
              article.heroImage,
              supportCanonicalOrigin(brand, origin),
            ),
          ],
    keywords: article.keywords,
    modifiedTime: article.updated ?? article.date,
    openGraphType: 'article',
    origin,
    path: supportArticlePath(article),
    publishedTime: article.date,
    // Same split as the blog: the SEO title drives `<title>`/`og:title`, the
    // editorial title stays on the `<h1>`, JSON-LD, and breadcrumb.
    title: article.seoTitle ?? article.title,
  });
}

/** `/support/<category>/<slug>` — one published support article. */
export default async function SupportArticlePage({
  params,
}: SupportArticleParams): Promise<JSX.Element> {
  const [
    { category: categoryId, slug },
    brand,
    { autoActivateSignups, pendingSession },
    requestOrigin,
  ] = await Promise.all([
    params,
    requireMarketingBrandForCurrentRequest(),
    resolveMarketingChromeFlags(),
    getRequestOrigin(),
  ]);
  const supportOrigin = supportCanonicalOrigin(brand, requestOrigin);
  const loaded = loadSupportArticle(categoryId, slug);
  if (loaded === undefined) {
    // An article that moved to another category keeps its old URL working.
    // Slugs are unique across categories (the generator enforces it), so any
    // category segment with a published slug redirects to its canonical URL.
    const moved = findPublishedSupportArticleBySlug(slug);
    if (moved !== undefined) permanentRedirect(supportArticlePath(moved));
    notFound();
  }
  const { article, category } = loaded;
  const author = resolveSupportAuthor(article.author);
  const lastUpdated = article.updated ?? article.date;
  const faqJsonLd = buildSupportFaqJsonLd(article);
  const categoryPath = supportCategoryPath(article.category);
  return (
    <UnstoppableMarketingShell
      autoActivateSignups={autoActivateSignups}
      pendingSession={pendingSession}
    >
      <article
        className={styles.articlePage}
        data-testid={`support-article-${article.category}-${article.slug}`}
      >
        {author !== undefined && (
          <JsonLd
            testId="support-article-jsonld"
            value={buildSupportArticleJsonLd(article, author, supportOrigin)}
          />
        )}
        <JsonLd
          testId="support-breadcrumb-jsonld"
          value={buildSupportBreadcrumbJsonLd(article, category, supportOrigin)}
        />
        {faqJsonLd !== undefined && (
          <JsonLd testId="support-faq-jsonld" value={faqJsonLd} />
        )}
        <SupportBreadcrumb
          trail={[{ href: categoryPath, label: category.title }]}
        />
        <header data-testid="support-article-header">
          <h1
            className={`${styles.articleTitle ?? ''} text-3xl font-medium leading-tight sm:text-4xl`}
          >
            {article.title}
          </h1>
          <p
            className={`${styles.articleMeta ?? ''} text-s`}
            data-testid="support-article-meta"
          >
            {'Last updated '}
            <time dateTime={lastUpdated}>{formatBlogDate(lastUpdated)}</time>
            {author !== undefined && <span>{` · ${author.name}`}</span>}
          </p>
        </header>
        {article.heroImage !== undefined && (
          <Image
            alt=""
            className={styles.articleHero}
            data-testid="support-article-hero"
            height={630}
            priority
            src={article.heroImage}
            width={1200}
          />
        )}
        <div className={styles.articleBody}>
          <ArticleBody body={article.body} testId="support-article-body" />
        </div>
        <footer className={styles.articleFooter}>
          <Link
            className={`${styles.breadcrumbLink ?? ''} font-medium`}
            data-testid="support-article-category-link"
            href={categoryPath}
          >
            {`More in ${category.title}`}
          </Link>
        </footer>
        <SupportContactCta
          email={supportContactEmail(brand)}
          hideMoreLink={
            article.category === 'troubleshooting' &&
            article.slug === 'contact-support'
          }
        />
      </article>
    </UnstoppableMarketingShell>
  );
}
