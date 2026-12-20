import Image from 'next/image';
import Link from 'next/link';
import type { JSX } from 'react';
import { BlogHero, BlogSearchBox } from '@/components/blog/blog-hero';
import { BlogPagination } from '@/components/blog/blog-pagination';
import { BlogPostRows } from '@/components/blog/blog-post-rows';
import { JsonLd } from '@/components/blog/json-ld';
import { BLOG_AUTHORS } from '@/content/blog/authors';
import type { BlogPostPage } from '@/lib/blog/blog-corpus';
import { buildBlogJsonLd } from '@/lib/blog/blog-jsonld';
import {
  blogKindCounts,
  blogPostKindInfo,
  blogPostsOfKind,
} from '@/lib/blog/blog-kinds';
import { blogArticlePath } from '@/lib/blog/blog-paths';
import {
  formatBlogDate,
  resolveBlogAuthor,
} from '@/lib/blog/blog-presentation';
import { blogSearchHref } from '@/lib/blog/blog-search';
import type { BlogPost } from '@/lib/blog/blog-schema';
import marketingStyles from '@/components/unstoppable-marketing-pages.module.css';
import styles from '@/components/blog/blog-lander.module.css';

export {
  BLOG_INDEX_DESCRIPTION,
  BLOG_INDEX_TITLE,
} from '@/components/blog/blog-hero';

/** Guides beside the lead story, and product update cards. */
const FEATURED_SIDE_COUNT = 3;
const PRODUCT_UPDATE_COUNT = 4;

const GUIDES = blogPostKindInfo('guide');
const PRODUCT_UPDATES = blogPostKindInfo('product-update');

function FeaturedGuides({
  guides,
}: {
  guides: readonly BlogPost[];
}): JSX.Element | null {
  const [lead, ...rest] = guides;
  if (lead === undefined) return null;
  const author = resolveBlogAuthor(lead.author, BLOG_AUTHORS);
  const leadPath = blogArticlePath(lead);
  return (
    <section
      aria-label="Latest guides"
      className={styles.featured}
      data-testid="blog-featured-guides"
    >
      <article className={styles.leadStory}>
        <Link aria-hidden href={leadPath} tabIndex={-1}>
          <Image
            alt=""
            className={styles.leadImage}
            height={630}
            priority
            sizes="(max-width: 900px) 100vw, 720px"
            src={lead.heroImage}
            width={1200}
          />
        </Link>
        <span className={styles.kindLabel}>{GUIDES.singular}</span>
        <h2 className={styles.leadTitle}>
          <Link href={leadPath}>{lead.title}</Link>
        </h2>
        <p className={styles.leadDescription}>{lead.description}</p>
        <p className={styles.meta}>
          {author !== undefined && `${author.name} · `}
          <time dateTime={lead.date}>{formatBlogDate(lead.date)}</time>
        </p>
      </article>
      <div className={styles.sideList}>
        <p className={styles.sideLabel}>More guides</p>
        {rest.slice(0, FEATURED_SIDE_COUNT).map((post) => (
          <Link
            className={styles.sideItem}
            href={blogArticlePath(post)}
            key={post.slug}
          >
            <Image
              alt=""
              className={styles.thumb}
              height={630}
              sizes="112px"
              src={post.heroImage}
              width={1200}
            />
            <span className={styles.sideText}>
              <span className={styles.sideTitle}>{post.title}</span>
              <time className={styles.meta} dateTime={post.date}>
                {formatBlogDate(post.date)}
              </time>
            </span>
          </Link>
        ))}
        <Link
          className={styles.moreLink}
          href={blogSearchHref({ kindParam: GUIDES.param, query: '' })}
        >
          All guides →
        </Link>
      </div>
    </section>
  );
}

function ProductUpdates({
  posts,
}: {
  posts: readonly BlogPost[];
}): JSX.Element | null {
  if (posts.length === 0) return null;
  return (
    <section
      aria-labelledby="blog-product-updates-heading"
      className={styles.section}
      data-testid="blog-product-updates"
    >
      <div className={styles.sectionHead}>
        <div>
          <h2 className={styles.sectionTitle} id="blog-product-updates-heading">
            {PRODUCT_UPDATES.label}
          </h2>
          <p className={styles.sectionSub}>New features and how to use them.</p>
        </div>
        <Link
          className={styles.moreLink}
          href={blogSearchHref({ kindParam: PRODUCT_UPDATES.param, query: '' })}
        >
          All product updates →
        </Link>
      </div>
      <div className={styles.cards}>
        {posts.map((post) => (
          <Link
            className={styles.card}
            href={blogArticlePath(post)}
            key={post.slug}
          >
            <Image
              alt=""
              className={styles.cardImage}
              height={630}
              sizes="(max-width: 900px) 50vw, 300px"
              src={post.heroImage}
              width={1200}
            />
            <span className={styles.cardTitle}>{post.title}</span>
            <time className={styles.meta} dateTime={post.date}>
              {formatBlogDate(post.date)}
            </time>
          </Link>
        ))}
      </div>
    </section>
  );
}

export interface BlogIndexProps {
  /** Current page slice, produced by `paginateBlogPosts`. */
  postPage: BlogPostPage;
  /** Full published corpus, newest first. */
  allPosts: readonly BlogPost[];
}

/**
 * `/blog` and `/blog/page/<n>`. Page 1 is the lander: hero, featured guides,
 * product updates, then the newest posts. Later pages keep the search box
 * and the post list.
 */
export function BlogIndex({ allPosts, postPage }: BlogIndexProps): JSX.Element {
  const isFirstPage = postPage.page === 1;
  return (
    <div className={marketingStyles.pageHero} data-testid="blog-index">
      <JsonLd testId="blog-index-jsonld" value={buildBlogJsonLd(allPosts)} />
      {isFirstPage ? (
        <BlogHero
          kindCounts={blogKindCounts(allPosts)}
          postCount={allPosts.length}
        />
      ) : (
        <header>
          <span className={marketingStyles.eyebrow}>Blog</span>
          <h1 className="sr-only">{`Blog, page ${postPage.page}`}</h1>
          <BlogSearchBox />
        </header>
      )}
      {isFirstPage && (
        <>
          <FeaturedGuides
            guides={blogPostsOfKind(allPosts, 'guide').slice(
              0,
              FEATURED_SIDE_COUNT + 1,
            )}
          />
          <ProductUpdates
            posts={blogPostsOfKind(allPosts, 'product-update').slice(
              0,
              PRODUCT_UPDATE_COUNT,
            )}
          />
        </>
      )}
      <section
        aria-labelledby="blog-all-posts-heading"
        className={styles.section}
      >
        <div className={styles.sectionHead}>
          <h2 className={styles.sectionTitle} id="blog-all-posts-heading">
            All posts
          </h2>
          <Link className={styles.moreLink} href="/blog/rss.xml">
            RSS feed
          </Link>
        </div>
        <BlogPostRows posts={postPage.items} />
        <BlogPagination page={postPage.page} pageCount={postPage.pageCount} />
      </section>
    </div>
  );
}
