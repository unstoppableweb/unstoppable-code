// ---------------------------------------------------------------------------
// Primary-nav destinations for the marketing chrome, keyed by the brand that
// OWNS the marketing corpus.
//
// WHY THIS IS NOT A CONSTANT IN THE CHROME COMPONENT
//
// `unstoppable-landing-chrome.tsx` renders for any brand that declares
// `web.marketing`, and `hasMarketingSurface()` deliberately answers only "does
// this brand declare the marketing chrome destinations?" — it does NOT imply
// the brand owns the marketing copy corpus (see `@/lib/marketing-surface`).
// Every destination below, however, is a corpus-backed route: `/code`, `/work`,
// and `/products/<slug>` all resolve through
// `requireMarketingBrandForCurrentRequest()`, which 404s a brand with no
// corpus. Baking these ~30 links into the chrome as module constants therefore
// rendered a full primary nav in which every single link `notFound()`s for a
// chrome-only brand.
//
// So the nav is keyed on the same fact the destinations are: corpus ownership.
// A brand with no entry here gets the chrome (logo, download, sign in, footer)
// with no dead product nav, and the two conditions in
// `requireMarketingBrandForCurrentRequest()` stay independent rather than being
// collapsed into one.
//
// WHY NOT `unstoppable-product-pages.ts`
//
// That module materializes the whole ~48 KB copy corpus at module scope. The
// chrome is in the client bundle of every marketing, auth, and checkout route,
// so importing the corpus for two string arrays would drag all of it along —
// the same reason `unstoppable-product-slugs.ts` exists as a copy-free leaf.
//
// WHY NOT `brands/<id>/brand.json`
//
// `web.marketing` in the brand pack holds destinations a brand can retarget
// (its corporate links, socials, legacy origin). These are not retargetable:
// they are the table of contents of a copy corpus that lives in this directory,
// and a brand pack pointing them anywhere else would just be a 404 list. They
// belong beside the corpus they index, and
// `__tests__/unstoppable-marketing-nav.test.ts` pins every href against the
// slug lists so the nav cannot drift into a dead route.
// ---------------------------------------------------------------------------

/** One primary-nav destination: a labelled link with a one-line subtitle. */
export interface MarketingNavItem {
  label: string;
  subtitle: string;
  href: string;
}

/** A titled column of nav items inside a dropdown panel. */
export interface MarketingNavSection {
  heading: string;
  items: readonly MarketingNavItem[];
  /** Renders the column across two grid tracks. */
  spanTwo?: boolean;
  /** Lays the column's own items out in two sub-columns. */
  twoColumns?: boolean;
}

/** The two dropdown panels in the marketing header's primary nav. */
export interface MarketingNav {
  products: readonly MarketingNavSection[];
  useCases: readonly MarketingNavSection[];
}

const UNSTOPPABLE_PRODUCT_NAV_SECTIONS: readonly MarketingNavSection[] = [
  {
    heading: 'Products',
    items: [
      {
        label: 'Code',
        subtitle: 'Run agents in our agent IDE',
        href: '/code',
      },
      {
        label: 'Work',
        subtitle: 'A command center for every tool',
        href: '/work',
      },
      {
        label: 'Mobile app',
        subtitle: 'Direct work from anywhere',
        href: '/products/mobile-app',
      },
      {
        label: 'Website builder',
        subtitle: 'Build a custom site by prompt',
        href: '/products/ai-site-builder',
      },
    ],
  },
  {
    heading: 'Features',
    spanTwo: true,
    twoColumns: true,
    items: [
      {
        label: 'Bring your own subscription',
        subtitle: 'Use the plans you already pay for',
        href: '/products/bring-your-own-subscription',
      },
      {
        label: 'Connectors',
        subtitle: 'MCP, Linear, and GitHub built in',
        href: '/products/connectors',
      },
      {
        label: 'Browser automations',
        subtitle: 'Research and automate the web',
        href: '/products/browser-automations',
      },
      {
        label: 'Terminal',
        subtitle: 'Commands and output by the task',
        href: '/products/terminal',
      },
      {
        label: 'Agent IDE vs. terminals',
        subtitle: 'Keep the whole coding task together',
        href: '/products/agent-ide-vs-terminal',
      },
      {
        label: 'Remote control',
        subtitle: 'Keep work moving from your phone',
        href: '/products/remote-control',
      },
      {
        label: 'Parallelize easily',
        subtitle: 'Isolated worktrees for each task',
        href: '/products/parallel-agents',
      },
      {
        label: 'Controls and governance',
        subtitle: 'Track tokens, spend, and activity',
        href: '/products/controls-and-governance',
      },
      {
        label: 'For teams',
        subtitle: 'Governance, permissions, and cost',
        href: '/products/teams',
      },
      {
        label: 'Workflows',
        subtitle: 'Reusable multi-agent workflows',
        href: '/products/workflows',
      },
      {
        label: 'Code factory',
        subtitle: 'Build repeatable development workflows',
        href: '/products/code-factory',
      },
      {
        label: 'AI coding setup',
        subtitle: 'Shape project skills and instructions',
        href: '/products/ai-coding-setup',
      },
    ],
  },
] as const;

const UNSTOPPABLE_USE_CASE_NAV_SECTIONS: readonly MarketingNavSection[] = [
  {
    heading: 'Developers',
    items: [
      {
        label: 'For developers',
        subtitle: 'Run coding agents in parallel',
        href: '/products/agents-for-developers',
      },
      {
        label: 'Code review',
        subtitle: 'Review diffs, tests, and risks',
        href: '/products/code-review',
      },
      {
        label: 'Bug investigation',
        subtitle: 'Trace bugs in code and logs',
        href: '/products/bug-investigation',
      },
      {
        label: 'Remote control',
        subtitle: 'Unblock agents from anywhere',
        href: '/products/remote-control',
      },
      {
        label: 'Code planning',
        subtitle: 'Turn requests into plans',
        href: '/products/code-planning',
      },
    ],
  },
  {
    heading: 'Operations',
    items: [
      {
        label: 'For agencies',
        subtitle: 'Reuse your best client workflows',
        href: '/products/agents-for-agencies',
      },
      {
        label: 'For support teams',
        subtitle: 'Keep case context through handoffs',
        href: '/products/agents-for-customer-service',
      },
      {
        label: 'Talk to your data',
        subtitle: 'Query your connected data',
        href: '/products/talk-to-your-data',
      },
      {
        label: 'Spreadsheets',
        subtitle: 'Clean and analyze sheets',
        href: '/products/spreadsheets',
      },
      {
        label: 'Slides',
        subtitle: 'Create polished slides',
        href: '/products/slides',
      },
      {
        label: 'Financial reports',
        subtitle: 'Build recurring reports',
        href: '/products/financial-reports',
      },
    ],
  },
  {
    heading: 'Marketing',
    items: [
      {
        label: 'For marketing teams',
        subtitle: 'Keep campaign context connected',
        href: '/products/agents-for-marketers',
      },
      {
        label: 'Blog writing',
        subtitle: 'Research and draft posts',
        href: '/products/blog-writing',
      },
      {
        label: 'SEO analysis',
        subtitle: 'Find and rank content gaps',
        href: '/products/seo-analysis',
      },
      {
        label: 'Dashboarding',
        subtitle: 'Clarify campaign performance',
        href: '/products/dashboarding',
      },
      {
        label: 'Socials automation',
        subtitle: 'Draft and schedule socials',
        href: '/products/socials-automation',
      },
    ],
  },
  {
    heading: 'Sales',
    items: [
      {
        label: 'For sales teams',
        subtitle: 'Connect prospecting and follow-up',
        href: '/products/agents-for-sales',
      },
      {
        label: 'Outbound automation',
        subtitle: 'Research prospects and leads',
        href: '/products/outbound-automation',
      },
      {
        label: 'AI CRM',
        subtitle: 'Manage leads and follow-ups',
        href: '/products/ai-crm',
      },
      {
        label: 'Dashboarding',
        subtitle: 'Track workflows and next steps',
        href: '/products/dashboarding',
      },
      {
        label: 'Lead scraping',
        subtitle: 'Build qualified prospect lists',
        href: '/products/lead-scraping',
      },
    ],
  },
] as const;

/**
 * Primary-nav panels owned by a brand, keyed by brand id.
 *
 * The key set MUST match `MARKETING_CONTENT_BY_BRAND` in
 * `unstoppable-product-pages.ts` — the nav indexes that corpus and is only
 * reachable where the corpus is. The test pins the two together.
 */
const MARKETING_NAV_BY_BRAND: Readonly<
  Record<string, MarketingNav | undefined>
> = {
  'unstoppable-code': {
    products: UNSTOPPABLE_PRODUCT_NAV_SECTIONS,
    useCases: UNSTOPPABLE_USE_CASE_NAV_SECTIONS,
  },
};

/**
 * Resolve the primary-nav panels for a brand, or `undefined` when the brand
 * owns no marketing corpus (so the chrome renders no product nav rather than a
 * list of links that all 404).
 *
 * OWN keys only, for the same reason `getMarketingContent()` checks them: the
 * backing map is a plain object literal, so a bare index resolves inherited
 * `Object.prototype` members as a truthy "nav" and the chrome would render a
 * product menu for a brand that serves none of it.
 */
export function getMarketingNav(
  brandId: string | null | undefined,
): MarketingNav | undefined {
  if (brandId === null || brandId === undefined) return undefined;
  return Object.hasOwn(MARKETING_NAV_BY_BRAND, brandId)
    ? MARKETING_NAV_BY_BRAND[brandId]
    : undefined;
}
