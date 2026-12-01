import { z } from 'zod';
import type { MarkdownFaqEntry } from '@/lib/markdown-content/content-schema';

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const SUPPORT_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function isCalendarDate(value: string): boolean {
  if (!ISO_DATE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return (
    !Number.isNaN(parsed.valueOf()) &&
    parsed.toISOString().slice(0, 10) === value
  );
}

const supportDateSchema = z
  .string()
  .refine(isCalendarDate, 'must be a valid ISO date in YYYY-MM-DD form');

const supportIdSchema = z
  .string()
  .regex(SUPPORT_ID, 'must be a lowercase kebab-case id');

export const supportFrontmatterSchema = z
  .object({
    title: z.string().trim().min(1),
    seoTitle: z.string().trim().min(1).max(60).optional(),
    description: z.string().trim().min(1).max(160),
    date: supportDateSchema,
    updated: supportDateSchema.optional(),
    author: supportIdSchema,
    category: supportIdSchema,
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
    /**
     * Optional article artwork under the article's own
     * `/support/<category>/<slug>/` directory. Rendered above the body and used
     * as the share image, so it follows the blog's 1200x630 hero budget.
     */
    heroImage: z.string().startsWith('/support/').optional(),
    draft: z.boolean().optional(),
  })
  .strict()
  .refine(({ date, updated }) => updated === undefined || updated >= date, {
    path: ['updated'],
    message: 'must not be earlier than date',
  });

export type SupportFrontmatter = Omit<
  z.infer<typeof supportFrontmatterSchema>,
  'keywords'
> & {
  readonly keywords?: readonly string[];
};

export interface SupportArticle extends SupportFrontmatter {
  slug: string;
  body: string;
  faq?: readonly MarkdownFaqEntry[];
}
