import type { BlogPost } from '@/lib/blog/blog-schema';

export const BLOG_CATEGORY_INDEX_PATH = '/blog/categories';

/**
 * The first frontmatter tag is the post's historical e-commerce category.
 *
 * Tags remain ordered in the compiled corpus so imported posts can preserve
 * their original canonical category without adding a second taxonomy field.
 */
export function primaryBlogCategory(
  post: Pick<BlogPost, 'slug' | 'tags'>,
): string {
  const category = post.tags[0];
  if (category === undefined) {
    throw new Error(`Blog post "${post.slug}" must have a primary category.`);
  }
  return category;
}

export function blogCategoryPath(category: string): string {
  return `${BLOG_CATEGORY_INDEX_PATH}/${category}`;
}

/** Historical e-commerce article URL retained as the canonical shape. */
export function blogArticlePath(post: Pick<BlogPost, 'slug' | 'tags'>): string {
  return `${blogCategoryPath(primaryBlogCategory(post))}/article/${post.slug}`;
}
