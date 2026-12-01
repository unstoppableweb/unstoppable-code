import type {
  ProductFeature,
  ProductPageDefinition,
} from './unstoppable-product-pages';
import type { UnstoppableProductSlug } from './unstoppable-product-slugs';
import {
  HOME_FEATURE_ORDER,
  type HomeFeatureId,
} from './unstoppable-home-feature-order';

/**
 * Keep the distinct product explanation ahead of the complete homepage story.
 * These are original feature indexes, so copy and its art stay paired even
 * when generic benefits and overlapping long-form panels are omitted.
 */
const PRODUCT_PANEL_INDEXES = {
  'bring-your-own-subscription': [0, 2],
  'browser-automations': [0],
  connectors: [0],
  'parallel-agents': [0],
  'remote-control': [],
  terminal: [],
  'controls-and-governance': [0, 1],
  'agents-for-designers': [0, 1, 2],
  'agents-for-marketers': [0, 1, 3],
  'agents-for-product-managers': [0, 2],
  'agents-for-sales': [0, 2, 4],
  'agents-for-small-business': [0, 1, 2],
  'ai-automations': [0, 2],
  'ai-forms': [0, 1],
  'ai-landers': [2, 3],
  'ai-logos': [0],
  'ai-outbound': [0, 3, 4],
  'ai-seo-articles': [0, 2],
  'ai-social-media': [0, 1, 2],
  'agents-for-agencies': [0, 1, 3],
  'ai-site-builder': [0, 1, 3],
  'mobile-app': [],
  teams: [0, 1],
  'agent-agnostic-ide': [1],
  workflows: [],
  'code-review': [0, 1],
  'bug-investigation': [0, 3],
  'code-planning': [0, 2],
  'talk-to-your-data': [1, 2],
  spreadsheets: [0, 1],
  slides: [1, 2],
  'financial-reports': [1, 2],
  'blog-writing': [1, 2],
  'seo-analysis': [0, 2],
  dashboarding: [1, 2],
  'socials-automation': [1, 3],
  'outbound-automation': [1, 2],
  'ai-crm': [0, 2],
  'lead-scraping': [1, 3],
  'agents-for-developers': [5],
  'agents-for-customer-service': [0, 1],
  privacy: [],
  'code-factory': [],
  'ai-coding-setup': [],
  'agent-ide-vs-terminal': [],
} as const satisfies Record<UnstoppableProductSlug, readonly number[]>;

const panelIndexesBySlug: Readonly<
  Record<string, readonly number[] | undefined>
> = PRODUCT_PANEL_INDEXES;

const leadingHomeFeatures: Readonly<
  Record<string, readonly HomeFeatureId[] | undefined>
> = {
  'bring-your-own-subscription': ['import'],
  connectors: ['import'],
  teams: ['memory'],
  'mobile-app': ['mobile'],
  privacy: ['privacy'],
  'remote-control': ['mobile'],
  'ai-coding-setup': ['tools', 'ship'],
  'parallel-agents': ['tools'],
  'agent-ide-vs-terminal': ['tools'],
};

/** Lead with focused proof, then include every remaining homepage row once. */
export function productHomeFeatureOrder(
  page: ProductPageDefinition,
): readonly HomeFeatureId[] | undefined {
  if (page.slug === 'code-factory' || page.slug === 'workflows') {
    const leading: readonly HomeFeatureId[] =
      page.slug === 'workflows'
        ? ['review', 'ship', 'import']
        : ['ship', 'review'];
    return [
      ...leading,
      ...HOME_FEATURE_ORDER.filter((id) => !leading.includes(id)),
    ];
  }
  const leading = Object.hasOwn(leadingHomeFeatures, page.slug)
    ? leadingHomeFeatures[page.slug]
    : undefined;
  if (!leading) return undefined;
  // Keep the requested prefix, then inherit the current default without duplicates.
  return [
    ...leading,
    ...HOME_FEATURE_ORDER.filter((id) => !leading.includes(id)),
  ];
}

export function productFeaturePanels(page: ProductPageDefinition): readonly {
  feature: ProductFeature;
  sourceIndex: number;
}[] {
  const indexes =
    panelIndexesBySlug[page.slug] ?? page.features.map((_, index) => index);
  return indexes.map((sourceIndex) => {
    const feature = page.features[sourceIndex];
    if (!feature) {
      throw new Error(`Missing product panel ${page.slug}[${sourceIndex}]`);
    }
    return { feature, sourceIndex };
  });
}
