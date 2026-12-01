// ---------------------------------------------------------------------------
// GENERATED FILE — DO NOT EDIT BY HAND.
//
// Regenerate with:   pnpm run web:routes:generate
// Drift-checked by:  pnpm run web:routes:check  (CI: "Web Owned Routes Drift")
//
// Derived from the `apps/web/src/app` route tree and `apps/web/public` by
// `scripts/web/generate-owned-routes.mjs`. Consumed by
// `apps/web/src/hosted/storefront/storefront-redirect.ts` to decide which request paths
// Canopy serves and which fall through to the e-commerce storefront.
//
// Adding a route is the normal Next workflow plus one regenerate. If you are
// reading this because CI failed, run the generate command and commit the diff.
// ---------------------------------------------------------------------------

/**
 * Top-level path segments Canopy owns along with everything beneath them.
 * Compared against `pathname.split('/')[1]`, so entries carry no slashes.
 *
 * EVERY ENTRY HERE IS A WHOLE-SUBTREE CLAIM, WITH NO EXCEPTIONS. On the shared
 * `unstoppable.ai` apex that is a claim against the e-commerce storefront, so a
 * segment Canopy owns only PART of must never appear in this list — its owned
 * pathnames are enumerated in `CANOPY_EXACT_OWNED` instead.
 *
 * `/products/*` is the worked example and the reason this note exists: Canopy
 * serves the generated `/products/<slug>` pages while every other product path
 * is the storefront's, so `products` is deliberately ABSENT here and each owned
 * slug is listed below. A consumer may read this list at face value.
 * See docs/web-reserved-paths.md.
 */
export const CANOPY_PREFIX_OWNED: readonly string[] = [
  '.well-known',
  '_next',
  'account',
  'admin',
  'api',
  'auth-complete',
  'blog',
  'brand',
  'chat',
  'desktop-auth',
  'digests',
  'download',
  'go',
  'installed-updates',
  'invite',
  'landing',
  'login',
  'organization',
  'pdf-worker',
  'pending',
  'plans',
  'portal',
  'privacy',
  'profile',
  'runs',
  'share',
  'slack',
  'store-badges',
  'support',
  'two-factor',
];

/**
 * Exact pathnames Canopy owns. Ownership stops at the path itself, so
 * `/terms` stays with Canopy while `/terms/dpa` falls to the storefront, and
 * `/products/teams` stays with Canopy while `/products/domainer-club` falls to
 * the storefront.
 *
 * Entries are not all depth 1: a segment split with the storefront contributes
 * its owned children here rather than a prefix entry above.
 */
export const CANOPY_EXACT_OWNED: readonly string[] = [
  '/',
  '/about',
  '/agent-agnostic-ide',
  '/agents-for-agencies',
  '/agents-for-customer-service',
  '/agents-for-designers',
  '/agents-for-developers',
  '/agents-for-marketers',
  '/agents-for-product-managers',
  '/agents-for-sales',
  '/agents-for-small-business',
  '/ai-automations',
  '/ai-forms',
  '/ai-landers',
  '/ai-logos',
  '/ai-outbound',
  '/ai-seo-articles',
  '/ai-site-builder',
  '/ai-social-media',
  '/bring-your-own-subscription',
  '/browser-automations',
  '/changelog',
  '/code',
  '/connectors',
  '/controls-and-governance',
  '/favicon.ico',
  '/icon.png',
  '/install.sh',
  '/llms.txt',
  '/mobile-app',
  '/mobile-app-hero.png',
  '/opengraph-image',
  '/parallel-agents',
  '/products/agent-agnostic-ide',
  '/products/agent-ide-vs-terminal',
  '/products/agents-for-agencies',
  '/products/agents-for-customer-service',
  '/products/agents-for-designers',
  '/products/agents-for-developers',
  '/products/agents-for-marketers',
  '/products/agents-for-product-managers',
  '/products/agents-for-sales',
  '/products/agents-for-small-business',
  '/products/ai-automations',
  '/products/ai-coding-setup',
  '/products/ai-crm',
  '/products/ai-forms',
  '/products/ai-landers',
  '/products/ai-logos',
  '/products/ai-outbound',
  '/products/ai-seo-articles',
  '/products/ai-site-builder',
  '/products/ai-social-media',
  '/products/blog-writing',
  '/products/bring-your-own-subscription',
  '/products/browser-automations',
  '/products/bug-investigation',
  '/products/code-factory',
  '/products/code-planning',
  '/products/code-review',
  '/products/connectors',
  '/products/controls-and-governance',
  '/products/dashboarding',
  '/products/financial-reports',
  '/products/lead-scraping',
  '/products/mobile-app',
  '/products/outbound-automation',
  '/products/parallel-agents',
  '/products/privacy',
  '/products/remote-control',
  '/products/seo-analysis',
  '/products/slides',
  '/products/socials-automation',
  '/products/spreadsheets',
  '/products/talk-to-your-data',
  '/products/teams',
  '/products/terminal',
  '/products/workflows',
  '/remote-control',
  '/robots.txt',
  '/sitemap.xml',
  '/teams',
  '/terminal',
  '/terms',
  '/work',
  '/workflows',
];
