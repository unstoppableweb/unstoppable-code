import type { JSX } from 'react';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { SupportArticleList } from '@/components/support/support-article-list';
import { SupportContactCta } from '@/components/support/support-contact-cta';
import { SupportBreadcrumb } from '@/components/support/support-breadcrumb';
import { SupportSearchForm } from '@/components/support/support-search-form';
import { UnstoppableMarketingShell } from '@/components/unstoppable-marketing-shell';
import marketingStyles from '@/components/unstoppable-marketing-pages.module.css';
import styles from '@/components/support/support-pages.module.css';
import type { SupportCategory } from '@/content/support/categories';
import { resolveMarketingChromeFlags } from '@/lib/marketing-chrome-flags';
import { getRequestOrigin } from '@/lib/request-origin';
import { publishedSupportArticlesByCategory } from '@/lib/support/support-corpus';
import { buildSupportMetadata } from '@/lib/support/support-metadata';
import { supportContactEmail } from '@/lib/support/support-origin';
import {
  SUPPORT_INDEX_PATH,
  supportCategoryPath,
} from '@/lib/support/support-paths';
import { resolveSupportCategory } from '@/lib/support/support-registry';
import type { SupportArticle } from '@/lib/support/support-schema';
import { requireMarketingBrandForCurrentRequest } from '@/lib/unstoppable-marketing-brand';

interface SupportCategoryParams {
  params: Promise<{ category: string }>;
}

interface LoadedSupportCategory {
  category: SupportCategory;
  articles: SupportArticle[];
}

/**
 * A category exists only when it is registered and has a published article.
 * `resolveSupportCategory` uses `Object.hasOwn`, so `constructor` and
 * `__proto__` 404 instead of resolving through the prototype.
 */
function loadSupportCategory(id: string): LoadedSupportCategory | undefined {
  const category = resolveSupportCategory(id);
  if (category === undefined) return undefined;
  const articles = publishedSupportArticlesByCategory(id);
  return articles.length === 0 ? undefined : { articles, category };
}

export async function generateMetadata({
  params,
}: SupportCategoryParams): Promise<Metadata> {
  const [{ category: id }, brand, origin] = await Promise.all([
    params,
    requireMarketingBrandForCurrentRequest(),
    getRequestOrigin(),
  ]);
  const loaded = loadSupportCategory(id);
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
  return buildSupportMetadata({
    brand,
    description: loaded.category.description,
    origin,
    path: supportCategoryPath(id),
    title: `${loaded.category.title} · Support`,
  });
}

/** `/support/<category>` — every published article in one category. */
export default async function SupportCategoryPage({
  params,
}: SupportCategoryParams): Promise<JSX.Element> {
  const [{ category: id }, brand, { autoActivateSignups, pendingSession }] =
    await Promise.all([
      params,
      requireMarketingBrandForCurrentRequest(),
      resolveMarketingChromeFlags(),
    ]);
  const loaded = loadSupportCategory(id);
  if (loaded === undefined) notFound();
  const { articles, category } = loaded;
  return (
    <UnstoppableMarketingShell
      autoActivateSignups={autoActivateSignups}
      pendingSession={pendingSession}
    >
      <div
        className={marketingStyles.pageHero}
        data-testid={`support-category-${id}`}
      >
        <SupportBreadcrumb />
        <h1 className={marketingStyles.heroHeading}>{category.title}</h1>
        <p className={`${styles.lead ?? ''} text-m leading-relaxed`}>
          {category.description}
        </p>
        <SupportSearchForm />
        <section
          aria-label={`${category.title} articles`}
          className={styles.section}
        >
          <SupportArticleList
            articles={articles}
            testId="support-category-article-list"
          />
        </section>
        <SupportContactCta email={supportContactEmail(brand)} />
      </div>
    </UnstoppableMarketingShell>
  );
}
