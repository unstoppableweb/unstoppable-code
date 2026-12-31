import type { BlogAuthor } from '@/content/blog/authors';
import { blogCanonicalOrigin } from '@/lib/blog/blog-origin';
import { blogArticlePath } from '@/lib/blog/blog-paths';
import type { BlogPost } from '@/lib/blog/blog-schema';
import {
  buildMarkdownFaqJsonLd,
  serializeMarkdownJsonLd,
} from '@/lib/markdown-content/content-jsonld';

function absoluteBlogUrl(path: string, origin: string): string {
  return new URL(path, origin).toString();
}

export function buildBlogPostingJsonLd(
  post: BlogPost,
  author: BlogAuthor,
  origin = blogCanonicalOrigin(),
) {
  const canonical = absoluteBlogUrl(blogArticlePath(post), origin);
  return {
    '@context': 'https://schema.org',
    '@type': 'BlogPosting',
    headline: post.title,
    description: post.description,
    datePublished: post.date,
    ...(post.updated ? { dateModified: post.updated } : {}),
    image: absoluteBlogUrl(post.ogImage ?? post.heroImage, origin),
    ...(post.keywords !== undefined && post.keywords.length > 0
      ? { keywords: [...post.keywords] }
      : {}),
    mainEntityOfPage: canonical,
    url: canonical,
    author: {
      '@type': 'Person',
      name: author.name,
      jobTitle: author.title,
      ...(author.bio === undefined ? {} : { description: author.bio }),
      image: absoluteBlogUrl(author.avatar, origin),
      url: author.url,
      sameAs: [...author.sameAs],
    },
  };
}

export function buildBlogFaqJsonLd(post: BlogPost) {
  return buildMarkdownFaqJsonLd(post);
}

export function buildBlogBreadcrumbJsonLd(
  post: BlogPost,
  origin = blogCanonicalOrigin(),
) {
  return {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: [
      {
        '@type': 'ListItem',
        position: 1,
        name: 'Blog',
        item: absoluteBlogUrl('/blog', origin),
      },
      {
        '@type': 'ListItem',
        position: 2,
        name: post.title,
        item: absoluteBlogUrl(blogArticlePath(post), origin),
      },
    ],
  };
}

export function buildBlogJsonLd(
  posts: readonly BlogPost[],
  origin = blogCanonicalOrigin(),
) {
  return {
    '@context': 'https://schema.org',
    '@type': 'Blog',
    name: 'Unstoppable AI Blog',
    description: 'Practical guidance for building and working with AI agents.',
    url: absoluteBlogUrl('/blog', origin),
    blogPost: posts.map((post) => ({
      '@type': 'BlogPosting',
      headline: post.title,
      url: absoluteBlogUrl(blogArticlePath(post), origin),
    })),
  };
}

export function serializeJsonLd(value: unknown): string {
  return serializeMarkdownJsonLd(value);
}
