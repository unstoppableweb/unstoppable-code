import type {
  ProductFaq,
  ProductPageDefinition,
} from '@/content/unstoppable-product-pages';
import { faqItems } from '@/components/unstoppable-comparison-data';

/**
 * Homepage hero, metadata, and social-image copy. The hero and social previews
 * share the headline and subtitle; metadata describes the free-app offer.
 * Identity comes from the resolved brand runtime.
 */
import type { WebBrandRuntime } from '@canopy/protocol/brand';
import { sourceRepositoryFor } from '@/lib/marketing-surface';

export const LANDING_HEADLINE = 'Agents for teams and power users';

export const HOMEPAGE_HERO_HEADLINE_LINES = [
  'All your coding agents. ',
  'One calm workspace.',
] as const;

export const HOME_HERO_SUBTITLE =
  'Hand off tasks to Claude Code, Codex, Cursor, and more. Pick the best model for each job. Step in only when they need you. Use the subscriptions you already have.';

export const HOMEPAGE_TITLE = 'Run Claude, Codex & Cursor in an agent IDE';

/** Homepage and Code share the approved title, without a second brand suffix. */
export function homepageTitleForBrand(brand: WebBrandRuntime): string {
  return `${brand.web.title} | ${HOMEPAGE_TITLE}`;
}

/** Exact approved homepage description, shared with search and social metadata. */
export const HOMEPAGE_SHARE_DESCRIPTION =
  'All your coding agents. One calm workspace. Run Claude Code, Codex, and Cursor in parallel worktrees with a built-in browser, scheduled pipelines, multi-agent review, and a mobile app. Completely free.';

const HOMEPAGE_FREE_CLAIM = 'Completely free.';
const HOMEPAGE_OPEN_SOURCE_CLAIM = 'Free and open source.';

/**
 * Homepage description for a brand. A brand that declares a public client
 * source repository swaps the trailing free claim for an open-source one.
 */
export function homepageShareDescriptionForBrand(
  brand: WebBrandRuntime,
): string {
  if (sourceRepositoryFor(brand) === null) return HOMEPAGE_SHARE_DESCRIPTION;
  return `${HOMEPAGE_SHARE_DESCRIPTION.slice(0, -HOMEPAGE_FREE_CLAIM.length)}${HOMEPAGE_OPEN_SOURCE_CLAIM}`;
}

export const HOMEPAGE_KEYWORDS = [
  'Claude Code GUI',
  'Codex',
  'Cursor',
  'parallel coding agents',
  'multi-agent workflows',
  'git worktrees',
] as const;

const HOMEPAGE_OPEN_SOURCE_KEYWORDS = [
  'open source AI IDE',
  'open source agent IDE',
  'open source coding agent',
] as const;

/** Homepage and Code search keywords, leading with open source when declared. */
export function homepageKeywordsForBrand(brand: WebBrandRuntime): string[] {
  return sourceRepositoryFor(brand) === null
    ? [...HOMEPAGE_KEYWORDS]
    : [...HOMEPAGE_OPEN_SOURCE_KEYWORDS, ...HOMEPAGE_KEYWORDS];
}

export const SOCIAL_IMAGE_HEADLINE = HOMEPAGE_HERO_HEADLINE_LINES.join('');
export const SOCIAL_IMAGE_BODY = HOME_HERO_SUBTITLE;

/**
 * Company that owns the product across every brand. The footer copyright and
 * legal pages always credit the operating company, not the per-brand `author`
 * field, so whitelabel brands still attribute ownership correctly.
 */
export const COPYRIGHT_HOLDER = 'Unstoppable Domains';

/**
 * Full legal entity name used in the Terms of Service and Privacy Policy.
 * Distinct from {@link COPYRIGHT_HOLDER} because legal copy references the
 * incorporated entity.
 */
export const LEGAL_ENTITY = 'Unstoppable Domains, Inc.';

/** The same visible product FAQ is used by the template and its route schema. */
export function productPageFaqs(
  page: ProductPageDefinition,
  productName = 'this workspace',
): ProductFaq[] {
  if (page.bodyVariant === 'homepage') return [...faqItems(productName)];
  return page.faqs.length
    ? page.faqs
    : [
        {
          question: `How does ${page.eyebrow} work in Unstoppable?`,
          answer: page.subtitle,
        },
        {
          question: 'Can I use my existing AI subscriptions?',
          answer:
            'Yes. Unstoppable is built around bring-your-own-subscription workflows, with first-class Claude Code and Codex support plus the ability to run other CLI agents.',
        },
      ];
}
