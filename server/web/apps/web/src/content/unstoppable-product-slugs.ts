// ---------------------------------------------------------------------------
// Copy-free leaf module: the Unstoppable marketing SLUG lists, and nothing
// else.
//
// WHY THIS IS SEPARATE FROM `unstoppable-product-pages.ts`
//
// `proxy.ts` runs on the edge for EVERY request. It needs exactly two things
// from the marketing corpus — which product slugs exist, and which of them also
// have a flat top-level compatibility route — to build its public-path set.
// Importing `getMarketingContent()` for that pulled the whole corpus into the
// request path: a ~48 KB copy JSON plus a ~1,000-line module that materializes
// every headline, feature, and FAQ for ~40 product pages at module scope. All
// of it landed in the proxy bundle and was evaluated per cold start purely to
// read two string arrays.
//
// So the arrays live here, with no JSON import, no `ProductPageDefinition`
// construction, and no copy of any kind. `unstoppable-product-pages.ts` imports
// them back, so these remain the SINGLE definition of each list rather than a
// parallel copy that can drift from the pages it describes.
//
// PINNED, NOT TRUSTED. Three consumers agree with these arrays and none of them
// can import a `.ts` module at their own load time or would notice silently:
//
//  * `scripts/web/generate-owned-routes.mjs` parses
//    `UNSTOPPABLE_FLAT_PRODUCT_SLUGS` out of this file (bare node, no TS loader)
//    to build its exact-only segment set. A slug missing there is not a 404 —
//    the generator emits the segment as PREFIX-owned, so Canopy silently claims
//    the entire `/<segment>/*` subtree of an apex it SHARES with the e-commerce
//    storefront. See `docs/web-reserved-paths.md`.
//  * `apps/web/src/app/(marketing)/<slug>/page.tsx` — the flat routes themselves.
//  * The page definitions in `unstoppable-product-pages.ts`.
//
// `apps/web/src/content/__tests__/unstoppable-product-slugs.test.ts` asserts all
// of those against these arrays, so adding a flat route without updating this
// file is a red test rather than a widened ownership claim.
// ---------------------------------------------------------------------------

/**
 * Every published Unstoppable AI product slug, served at `/products/<slug>`.
 *
 * Order matches the page-definition order in `unstoppable-product-pages.ts`;
 * every consumer treats this as a set, so the order is presentational only.
 */
export const UNSTOPPABLE_PRODUCT_SLUGS = [
  'bring-your-own-subscription',
  'browser-automations',
  'connectors',
  'parallel-agents',
  'remote-control',
  'terminal',
  'controls-and-governance',
  'agents-for-designers',
  'agents-for-marketers',
  'agents-for-product-managers',
  'agents-for-sales',
  'agents-for-small-business',
  'ai-automations',
  'ai-forms',
  'ai-landers',
  'ai-logos',
  'ai-outbound',
  'ai-seo-articles',
  'ai-social-media',
  'agents-for-agencies',
  'ai-site-builder',
  'mobile-app',
  'teams',
  'agent-agnostic-ide',
  'workflows',
  'code-review',
  'bug-investigation',
  'code-planning',
  'talk-to-your-data',
  'spreadsheets',
  'slides',
  'financial-reports',
  'blog-writing',
  'seo-analysis',
  'dashboarding',
  'socials-automation',
  'outbound-automation',
  'ai-crm',
  'lead-scraping',
  'agents-for-developers',
  'agents-for-customer-service',
  'privacy',
  'code-factory',
  'ai-coding-setup',
  'agent-ide-vs-terminal',
] as const;

/**
 * Product slugs that ALSO have a top-level compatibility route at `/<slug>`.
 *
 * Ownership of these stops at the exact path: `/teams` is Canopy's, `/teams/x`
 * belongs to the storefront. Adding an entry here without the matching
 * `apps/web/src/app/(marketing)/<slug>/` directory (or vice versa) fails the drift test in
 * `__tests__/unstoppable-product-slugs.test.ts`.
 */
export const UNSTOPPABLE_FLAT_PRODUCT_SLUGS = [
  'agent-agnostic-ide',
  'agents-for-agencies',
  'agents-for-designers',
  'agents-for-marketers',
  'agents-for-product-managers',
  'agents-for-sales',
  'agents-for-small-business',
  'ai-automations',
  'ai-forms',
  'ai-landers',
  'ai-logos',
  'ai-outbound',
  'ai-seo-articles',
  'ai-site-builder',
  'ai-social-media',
  'bring-your-own-subscription',
  'browser-automations',
  'connectors',
  'mobile-app',
  'parallel-agents',
  'workflows',
  'remote-control',
  'teams',
  'terminal',
  'controls-and-governance',
  'agents-for-developers',
  'agents-for-customer-service',
] as const;

/** A published Unstoppable AI product slug. */
export type UnstoppableProductSlug = (typeof UNSTOPPABLE_PRODUCT_SLUGS)[number];

/** A product slug that also has a flat top-level compatibility route. */
export type UnstoppableFlatProductSlug =
  (typeof UNSTOPPABLE_FLAT_PRODUCT_SLUGS)[number];

/**
 * The product whose hero offers store QR codes instead of a download CTA. One
 * constant so the route resolver and the hero cannot drift apart.
 */
export const MOBILE_APP_PRODUCT_SLUG =
  'mobile-app' satisfies UnstoppableFlatProductSlug;
