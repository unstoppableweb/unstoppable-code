import { BLOG_POSTS } from '@/content/blog/generated/posts';
import {
  BLOG_CATEGORY_INDEX_PATH,
  blogArticlePath,
  blogCategoryPath,
} from '@/lib/blog/blog-paths';
import type { BlogPost } from '@/lib/blog/blog-schema';

export const BLOG_PAGE_SIZE = 10;

export interface BlogPostPage {
  items: readonly BlogPost[];
  page: number;
  pageCount: number;
  total: number;
}

function newestFirst(left: BlogPost, right: BlogPost): number {
  return (
    right.date.localeCompare(left.date) || left.slug.localeCompare(right.slug)
  );
}

export function publishedBlogPosts(
  posts: readonly BlogPost[] = BLOG_POSTS,
): BlogPost[] {
  return posts.filter((post) => post.draft !== true).sort(newestFirst);
}

export function findPublishedBlogPost(
  slug: string,
  posts: readonly BlogPost[] = BLOG_POSTS,
): BlogPost | undefined {
  const bySlug = Object.fromEntries(
    publishedBlogPosts(posts).map((post) => [post.slug, post]),
  );
  return Object.hasOwn(bySlug, slug) ? bySlug[slug] : undefined;
}

function postsForIndexValue(
  key: 'author' | 'tags',
  value: string,
  posts: readonly BlogPost[],
): BlogPost[] {
  const index: Record<string, BlogPost[]> = Object.create(null);
  for (const post of publishedBlogPosts(posts)) {
    const values = key === 'author' ? [post.author] : post.tags;
    for (const candidate of values) {
      (index[candidate] ??= []).push(post);
    }
  }
  return Object.hasOwn(index, value) ? index[value] : [];
}

export function publishedBlogPostsByTag(
  tag: string,
  posts: readonly BlogPost[] = BLOG_POSTS,
): BlogPost[] {
  return postsForIndexValue('tags', tag, posts);
}

export function publishedBlogPostsByAuthor(
  author: string,
  posts: readonly BlogPost[] = BLOG_POSTS,
): BlogPost[] {
  return postsForIndexValue('author', author, posts);
}

export function paginateBlogPosts(
  posts: readonly BlogPost[],
  page: number,
  pageSize = BLOG_PAGE_SIZE,
): BlogPostPage | undefined {
  if (
    !Number.isSafeInteger(page) ||
    page < 1 ||
    !Number.isSafeInteger(pageSize) ||
    pageSize < 1
  ) {
    return undefined;
  }
  const pageCount = Math.max(1, Math.ceil(posts.length / pageSize));
  if (page > pageCount) return undefined;
  const start = (page - 1) * pageSize;
  return {
    items: posts.slice(start, start + pageSize),
    page,
    pageCount,
    total: posts.length,
  };
}

export function blogSitemapPaths(
  posts: readonly BlogPost[] = BLOG_POSTS,
  pageSize = BLOG_PAGE_SIZE,
): string[] {
  const published = publishedBlogPosts(posts);
  const paths = ['/blog', BLOG_CATEGORY_INDEX_PATH];
  const pageCount = Math.max(1, Math.ceil(published.length / pageSize));
  for (let page = 2; page <= pageCount; page += 1) {
    paths.push(`/blog/page/${page}`);
  }
  paths.push(...published.map(blogArticlePath));
  paths.push(
    ...[...new Set(published.flatMap(({ tags }) => tags))]
      .sort()
      .map(blogCategoryPath),
  );
  paths.push(
    ...[...new Set(published.map(({ author }) => author))]
      .sort()
      .map((author) => `/blog/authors/${author}`),
  );
  return paths;
}
