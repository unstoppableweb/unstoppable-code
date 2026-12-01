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
    /**
     * Optional document/OpenGraph title. Falls back to `title`. Rendered as
     * `<seoTitle> · <siteName>`, so the cap here is on this field alone, not on
     * the composed title tag.
     *
     * The composed length cannot be validated here: `siteName` is
     * `brand.web.title`, resolved per brand at request time, so this module has
     * no way to know the suffix at parse time. The cap is therefore sized to
     * the part the author controls — search results truncate a title around 60
     * characters, so 60 keeps the author's own words visible and lets only the
     * brand suffix fall off the end, which is the intended behavior. The
     * earlier 70 silently spent that budget and then some on a suffix the
     * author could not see.
     */
    seoTitle: z.string().trim().min(1).max(60).optional(),
    /**
     * Metadata and OpenGraph description. Capped where search results start
     * truncating, so the framework catches an over-long one rather than
     * shipping a snippet that cuts mid-clause.
     */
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
    /**
     * Prose keyword phrases (`ai coding agents`), NOT kebab-case ids, and NOT
     * allowlisted the way `tags` are.
     *
     * Deduped on a normalized form — lowercased with internal whitespace
     * collapsed — because a doc export routinely yields both `AI SEO` and
     * `ai seo`, and a copy-paste out of a table just as routinely yields
     * `ai  seo` with a double space. Comparing raw strings would let both
     * variants through as distinct keywords.
     */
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
  /**
   * Q&A pairs lifted out of the body's `## Frequently Asked Questions` section
   * by the generator, used to emit `FAQPage` JSON-LD.
   *
   * Derived, not authored: it is deliberately absent from
   * `blogFrontmatterSchema`, so an author writes each question once in the
   * Markdown a reader sees rather than maintaining a parallel copy in
   * frontmatter that can silently drift from the rendered text. Google requires
   * the marked-up Q&A to match the visible page, which a duplicated list makes
   * easy to violate.
   */
  faq?: readonly BlogFaqEntry[];
}
