import { cache, type JSX } from 'react';
import type { Metadata } from 'next';
import Image from 'next/image';
import { notFound } from 'next/navigation';
import { ArticleBody } from '@/components/blog/article-body';
import { ArticleShare } from '@/components/blog/article-share';
import { AuthorByline } from '@/components/blog/author-byline';
import { JsonLd } from '@/components/blog/json-ld';
import { TagFilter } from '@/components/blog/tag-filter';
import { UnstoppableMarketingShell } from '@/components/unstoppable-marketing-shell';
import articleStyles from '@/components/blog/article-page.module.css';
import { BLOG_AUTHORS } from '@/content/blog/authors';
import { findPublishedBlogPost } from '@/lib/blog/blog-corpus';
import {
  buildBlogBreadcrumbJsonLd,
  buildBlogFaqJsonLd,
  buildBlogPostingJsonLd,
} from '@/lib/blog/blog-jsonld';
import { buildBlogMetadata } from '@/lib/blog/blog-metadata';
import {
  blogCanonicalUrl,
  resolveBlogAuthor,
} from '@/lib/blog/blog-presentation';
import { blogArticlePath, primaryBlogCategory } from '@/lib/blog/blog-paths';
import type { BlogPost } from '@/lib/blog/blog-schema';
import { resolveMarketingChromeFlags } from '@/lib/marketing-chrome-flags';
import { getRequestOrigin } from '@/lib/request-origin';
import { requireMarketingBrandForCurrentRequest } from '@/lib/unstoppable-marketing-brand';

interface BlogArticleParams {
  params: Promise<{ category: string; slug: string }>;
}

// cache() dedupes the corpus lookup between generateMetadata and the page body
// within a single request.
const loadBlogPost = cache(
  (category: string, slug: string): BlogPost | undefined => {
    const post = findPublishedBlogPost(slug);
    return post !== undefined && primaryBlogCategory(post) === category
      ? post
      : undefined;
  },
);

export async function generateMetadata({
  params,
}: BlogArticleParams): Promise<Metadata> {
  const [{ category, slug }, brand, origin] = await Promise.all([
    params,
    requireMarketingBrandForCurrentRequest(),
    getRequestOrigin(),
  ]);
  const post = loadBlogPost(category, slug);
  if (post === undefined) {
    return buildBlogMetadata({
      brand,
      follow: false,
      index: false,
      origin,
      path: '/blog',
      title: 'Blog',
    });
  }
  const author = resolveBlogAuthor(post.author, BLOG_AUTHORS);
  return buildBlogMetadata({
    authors: author === undefined ? undefined : [author.url],
    brand,
    description: post.description,
    images: [blogCanonicalUrl(post.ogImage ?? post.heroImage)],
    // Deliberately NOT falling back to `tags`: a kebab id like `ai-agents` is
    // noise as a keyword phrase.
    keywords: post.keywords,
    modifiedTime: post.updated,
    openGraphType: 'article',
    origin,
    path: blogArticlePath(post),
    publishedTime: post.date,
    tags: post.tags,
    // The keyword-bearing SEO title goes in the two places crawlers read a
    // *title* (`<title>` and, via `composedTitle`, `og:title`/`twitter:title`).
    // The editorial headline stays in the places they read an *entity name*:
    // `<h1>`, JSON-LD `headline`, the breadcrumb, RSS, and the share button.
    title: post.seoTitle ?? post.title,
  });
}

/** `/blog/categories/<primary-tag>/article/<slug>` — a published article. */
export default async function BlogArticlePage({
  params,
}: BlogArticleParams): Promise<JSX.Element> {
  const [{ category, slug }, , { autoActivateSignups, pendingSession }] =
    await Promise.all([
      params,
      requireMarketingBrandForCurrentRequest(),
      resolveMarketingChromeFlags(),
    ]);
  const post = loadBlogPost(category, slug);
  if (post === undefined) notFound();
  const author = resolveBlogAuthor(post.author, BLOG_AUTHORS);
  const articleUrl = blogCanonicalUrl(blogArticlePath(post));
  const faqJsonLd = buildBlogFaqJsonLd(post);
  return (
    <UnstoppableMarketingShell
      autoActivateSignups={autoActivateSignups}
      pendingSession={pendingSession}
    >
      <article
        className={articleStyles.articlePage}
        data-testid={`blog-article-${post.slug}`}
      >
        {author !== undefined && (
          <JsonLd
            testId="blog-posting-jsonld"
            value={buildBlogPostingJsonLd(post, author)}
          />
        )}
        <JsonLd
          testId="blog-breadcrumb-jsonld"
          value={buildBlogBreadcrumbJsonLd(post)}
        />
        {faqJsonLd !== undefined && (
          <JsonLd testId="blog-faq-jsonld" value={faqJsonLd} />
        )}
        <nav aria-label="Breadcrumb">
          {/* Keep this escape hatch independent of client-router state. */}
          <a
            className={articleStyles.backLink}
            data-testid="blog-back-link"
            href="/blog"
          >
            ← Back to blog posts
          </a>
        </nav>
        <Image
          alt=""
          className={articleStyles.heroImage}
          data-testid="blog-article-hero"
          height={720}
          priority
          src={post.heroImage}
          width={1280}
        />
        <div className={articleStyles.tagRow} data-testid="blog-article-tags">
          <TagFilter tags={post.tags} />
        </div>
        <div className={articleStyles.contentGrid}>
          <header
            className={articleStyles.articleHeader}
            data-testid="blog-article-header"
          >
            <h1 className={articleStyles.articleTitle}>{post.title}</h1>
            <p className={articleStyles.articleDescription}>
              {post.description}
            </p>
            <div className={articleStyles.byline}>
              <AuthorByline
                author={author}
                authorId={post.author}
                date={post.date}
                showBio
                updated={post.updated}
              />
            </div>
          </header>
          <ArticleShare title={post.title} url={articleUrl} />
          <div className={articleStyles.articleBody}>
            <ArticleBody body={post.body} />
          </div>
        </div>
      </article>
    </UnstoppableMarketingShell>
  );
}
