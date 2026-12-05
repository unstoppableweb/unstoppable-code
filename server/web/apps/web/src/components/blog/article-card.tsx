import Image from 'next/image';
import Link from 'next/link';
import type { JSX } from 'react';
import { TagFilter } from '@/components/blog/tag-filter';
import { BLOG_AUTHORS } from '@/content/blog/authors';
import { blogArticlePath } from '@/lib/blog/blog-paths';
import type { BlogPost } from '@/lib/blog/blog-schema';
import {
  formatBlogDate,
  resolveBlogAuthor,
} from '@/lib/blog/blog-presentation';
import { Surface } from '@canopy/ui-shared/primitives/Surface';

export interface ArticleCardProps {
  post: BlogPost;
}

/** Index/archive teaser for one published post. */
export function ArticleCard({ post }: ArticleCardProps): JSX.Element {
  const author = resolveBlogAuthor(post.author, BLOG_AUTHORS);
  const articlePath = blogArticlePath(post);
  return (
    <Surface
      as="article"
      variant="base"
      corner="16"
      padding="default"
      gap="item"
      data-testid={`blog-article-card-${post.slug}`}
    >
      <Link
        aria-hidden
        className="block overflow-hidden rounded-md"
        href={articlePath}
        tabIndex={-1}
      >
        <Image
          alt=""
          className="h-auto w-full"
          height={540}
          src={post.heroImage}
          width={960}
        />
      </Link>
      <h2 className="m-0 text-xl font-medium">
        <Link className="fg-primary no-underline" href={articlePath}>
          {post.title}
        </Link>
      </h2>
      <p className="fg-secondary m-0">{post.description}</p>
      <p className="fg-tertiary m-0 text-s">
        {author !== undefined && <span>{author.name} · </span>}
        <time dateTime={post.date}>{formatBlogDate(post.date)}</time>
      </p>
      <TagFilter tags={post.tags} testId={`blog-card-tags-${post.slug}`} />
    </Surface>
  );
}
