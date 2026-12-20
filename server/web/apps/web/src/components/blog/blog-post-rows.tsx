import { EmptyStateRow } from '@canopy/ui-shared/primitives/StatusBlocks';
import Link from 'next/link';
import type { JSX } from 'react';
import { blogPostKind, blogPostKindInfo } from '@/lib/blog/blog-kinds';
import { blogArticlePath } from '@/lib/blog/blog-paths';
import { formatBlogShortDate } from '@/lib/blog/blog-presentation';
import type { BlogPost } from '@/lib/blog/blog-schema';
import styles from '@/components/blog/blog-lander.module.css';

export interface BlogPostRowsProps {
  posts: readonly BlogPost[];
}

/** The dense newest-first list: date, title and summary, kind. */
export function BlogPostRows({ posts }: BlogPostRowsProps): JSX.Element {
  if (posts.length === 0) {
    return (
      <EmptyStateRow
        testId="blog-article-list-empty"
        title="No posts yet. Check back soon."
      />
    );
  }
  return (
    <ol
      className={styles.rows}
      data-post-count={posts.length}
      data-testid="blog-article-list"
    >
      {posts.map((post) => (
        <li
          className={styles.row}
          data-testid={`blog-post-row-${post.slug}`}
          key={post.slug}
        >
          <time className={styles.rowDate} dateTime={post.date}>
            {formatBlogShortDate(post.date)}
          </time>
          <Link className={styles.rowLink} href={blogArticlePath(post)}>
            <span className={styles.rowTitle}>{post.title}</span>
            <span className={styles.rowDescription}>{post.description}</span>
          </Link>
          <span className={styles.rowKind}>
            {blogPostKindInfo(blogPostKind(post)).singular}
          </span>
        </li>
      ))}
    </ol>
  );
}
