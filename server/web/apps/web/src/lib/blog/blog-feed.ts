import type { BlogAuthor } from '@/content/blog/authors';
import { blogCanonicalOrigin } from '@/lib/blog/blog-origin';
import { blogArticlePath } from '@/lib/blog/blog-paths';
import type { BlogPost } from '@/lib/blog/blog-schema';

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function authorName(
  authorId: string,
  authors: Readonly<Record<string, BlogAuthor>>,
): string {
  return Object.hasOwn(authors, authorId) ? authors[authorId].name : authorId;
}

export function shouldServeBlogFeed(options: {
  indexingEnabled: boolean;
  hasMarketingSurface: boolean;
}): boolean {
  return options.indexingEnabled && options.hasMarketingSurface;
}

export function buildBlogFeed(
  posts: readonly BlogPost[],
  authors: Readonly<Record<string, BlogAuthor>>,
  origin: string = blogCanonicalOrigin(),
): string {
  const blogUrl = `${origin}/blog`;
  const feedUrl = `${blogUrl}/rss.xml`;
  const items = posts
    .map((post) => {
      const url = `${origin}${blogArticlePath(post)}`;
      const categories = post.tags
        .map((tag) => `<category>${escapeXml(tag)}</category>`)
        .join('');
      return [
        '<item>',
        `<title>${escapeXml(post.title)}</title>`,
        `<link>${escapeXml(url)}</link>`,
        `<guid isPermaLink="true">${escapeXml(url)}</guid>`,
        `<pubDate>${new Date(`${post.date}T00:00:00.000Z`).toUTCString()}</pubDate>`,
        `<dc:creator>${escapeXml(authorName(post.author, authors))}</dc:creator>`,
        `<description>${escapeXml(post.description)}</description>`,
        categories,
        '</item>',
      ].join('');
    })
    .join('');

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:dc="http://purl.org/dc/elements/1.1/">',
    '<channel>',
    '<title>Unstoppable AI Blog</title>',
    `<link>${blogUrl}</link>`,
    '<description>Practical guidance for building and working with AI agents.</description>',
    `<atom:link href="${feedUrl}" rel="self" type="application/rss+xml"/>`,
    items,
    '</channel>',
    '</rss>',
  ].join('');
}
