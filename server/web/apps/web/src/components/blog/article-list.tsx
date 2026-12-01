import type { JSX } from 'react';
import { ArticleCard } from '@/components/blog/article-card';
import type { BlogPost } from '@/lib/blog/blog-schema';

export interface ArticleListProps {
  posts: readonly BlogPost[];
  /** Copy shown when the list is empty (no posts yet, or all drafts). */
  emptyMessage?: string;
}

export function ArticleList({
  emptyMessage = 'No posts yet. Check back soon.',
  posts,
}: ArticleListProps): JSX.Element {
  if (posts.length === 0) {
    return (
      <p className="fg-secondary" data-testid="blog-article-list-empty">
        {emptyMessage}
      </p>
    );
  }
  return (
    <div
      className="grid gap-6 md:grid-cols-2"
      data-testid="blog-article-list"
      data-post-count={posts.length}
    >
      {posts.map((post) => (
        <ArticleCard key={post.slug} post={post} />
      ))}
    </div>
  );
}
