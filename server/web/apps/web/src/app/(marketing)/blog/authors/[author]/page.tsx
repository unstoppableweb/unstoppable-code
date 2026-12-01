import type { JSX } from 'react';
import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { ArticleList } from '@/components/blog/article-list';
import { MarketingPhotoAvatar } from '@/components/marketing-photo-avatar';
import { UnstoppableMarketingShell } from '@/components/unstoppable-marketing-shell';
import marketingStyles from '@/components/unstoppable-marketing-pages.module.css';
import { BLOG_AUTHORS } from '@/content/blog/authors';
import { publishedBlogPostsByAuthor } from '@/lib/blog/blog-corpus';
import { buildBlogMetadata } from '@/lib/blog/blog-metadata';
import { resolveBlogAuthor } from '@/lib/blog/blog-presentation';
import { resolveMarketingChromeFlags } from '@/lib/marketing-chrome-flags';
import { getRequestOrigin } from '@/lib/request-origin';
import { requireMarketingBrandForCurrentRequest } from '@/lib/unstoppable-marketing-brand';
import { RouteJsonLd } from '@/components/seo/json-ld';
import { buildProfilePageJsonLd } from '@/lib/seo/structured-data';

interface BlogAuthorParams {
  params: Promise<{ author: string }>;
}

export async function generateMetadata({
  params,
}: BlogAuthorParams): Promise<Metadata> {
  const [{ author: authorId }, brand, origin] = await Promise.all([
    params,
    requireMarketingBrandForCurrentRequest(),
    getRequestOrigin(),
  ]);
  const author = resolveBlogAuthor(authorId, BLOG_AUTHORS);
  const posts = publishedBlogPostsByAuthor(authorId);
  if (author === undefined || posts.length === 0) {
    return buildBlogMetadata({
      brand,
      follow: false,
      index: false,
      origin,
      path: '/blog',
      title: 'Blog',
    });
  }
  return buildBlogMetadata({
    brand,
    description: author.bio,
    origin,
    path: `/blog/authors/${authorId}`,
    title: author.name,
  });
}

/**
 * `/blog/authors/<id>` — author archive.
 *
 * Requires BOTH a registry entry and at least one published post. A registry
 * entry alone would publish an empty, indexable page for someone who has not
 * shipped a post yet.
 */
export default async function BlogAuthorArchivePage({
  params,
}: BlogAuthorParams): Promise<JSX.Element> {
  const [{ author: authorId }, , { autoActivateSignups, pendingSession }] =
    await Promise.all([
      params,
      requireMarketingBrandForCurrentRequest(),
      resolveMarketingChromeFlags(),
    ]);
  const author = resolveBlogAuthor(authorId, BLOG_AUTHORS);
  const posts = publishedBlogPostsByAuthor(authorId);
  if (author === undefined || posts.length === 0) notFound();
  return (
    <UnstoppableMarketingShell
      autoActivateSignups={autoActivateSignups}
      pendingSession={pendingSession}
    >
      <RouteJsonLd
        entities={[
          buildProfilePageJsonLd({
            eligible: true,
            canonicalPath: `/blog/authors/${encodeURIComponent(authorId)}`,
            name: author.name,
            bio: author.bio,
            imageUrl: author.avatar,
          }),
        ]}
      />
      <div
        className={marketingStyles.pageHero}
        data-testid={`blog-author-archive-${authorId}`}
      >
        <div className="flex flex-col gap-8">
          <header className="flex flex-col gap-4">
            <div>
              <span className={marketingStyles.eyebrow}>Author</span>
              <div className="flex items-center gap-4">
                <MarketingPhotoAvatar
                  name={author.name}
                  src={author.avatar}
                  size="2xl"
                />
                <h1 className={marketingStyles.heroHeading}>{author.name}</h1>
              </div>
            </div>
            <div className="flex flex-col gap-2">
              <p className="fg-secondary max-w-2xl text-lg">{author.title}</p>
              {author.bio !== undefined && (
                <p className="fg-secondary max-w-2xl">{author.bio}</p>
              )}
            </div>
          </header>
          <div className="flex flex-col gap-8">
            <ArticleList posts={posts} />
            <p className="fg-secondary m-0 text-s">
              <Link className="fg-accent no-underline" href="/blog">
                ← All posts
              </Link>
            </p>
          </div>
        </div>
      </div>
    </UnstoppableMarketingShell>
  );
}
