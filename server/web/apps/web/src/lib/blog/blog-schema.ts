import { z } from 'zod';
import type { MarkdownFaqEntry } from '@/lib/markdown-content/content-schema';

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const BLOG_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function isCalendarDate(value: string): boolean {
  if (!ISO_DATE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return (
    !Number.isNaN(parsed.valueOf()) &&
    parsed.toISOString().slice(0, 10) === value
  );
}

const blogDateSchema = z
  .string()
  .refine(isCalendarDate, 'must be a valid ISO date in YYYY-MM-DD form');

export const blogFrontmatterSchema = z
  .object({
    title: z.string().trim().min(1),
    seoTitle: z.string().trim().min(1).max(60).optional(),
    description: z.string().trim().min(1).max(160),
    date: blogDateSchema,
    updated: blogDateSchema.optional(),
    author: z.string().regex(BLOG_ID, 'must be a lowercase kebab-case id'),
    tags: z
      .array(z.string().regex(BLOG_ID, 'must be a lowercase kebab-case id'))
      .min(1)
      .refine(
        (tags) => new Set(tags).size === tags.length,
        'must not contain duplicates',
      ),
    keywords: z
      .array(z.string().trim().min(1).max(80))
      .min(1)
      .max(20)
      .refine(
        (keywords) =>
          new Set(
            keywords.map((keyword) =>
              keyword.toLowerCase().replace(/\s+/g, ' '),
            ),
          ).size === keywords.length,
        'must not contain duplicates',
      )
      .optional(),
    heroImage: z.string().startsWith('/blog/'),
    ogImage: z.string().startsWith('/blog/').optional(),
    draft: z.boolean().optional(),
  })
  .strict()
  .refine(({ date, updated }) => updated === undefined || updated >= date, {
    path: ['updated'],
    message: 'must not be earlier than date',
  });

export type BlogFrontmatter = Omit<
  z.infer<typeof blogFrontmatterSchema>,
  'keywords' | 'tags'
> & {
  readonly keywords?: readonly string[];
  readonly tags: readonly string[];
};

export type BlogFaqEntry = MarkdownFaqEntry;

export interface BlogPost extends BlogFrontmatter {
  slug: string;
  body: string;
  faq?: readonly BlogFaqEntry[];
}
