import type { MarketplaceTypeTabId } from '@canopy/ui-shared/lib';
import {
  marketplaceListPath,
  type MarketplaceTab,
} from '@/lib/marketplace/marketplace-params';

/**
 * URL tab segment → unified type tab. The internal kind is `blueprint`; the
 * URL uses the user-facing name. Shared by the server route (which seeds the
 * tab) and the client list (which navigates between them).
 */
export const MARKETPLACE_TAB_FILTERS: Readonly<
  Record<MarketplaceTab, MarketplaceTypeTabId>
> = {
  marketplace: 'all',
  plugins: 'plugin',
  skills: 'skill',
  mcp: 'app',
  pipelines: 'workflow',
  workflows: 'workflow',
  automations: 'workflow',
  collections: 'collection',
  agents: 'agent',
  'project-templates': 'blueprint',
};

/** Account-only source management; not a public catalog tab or URL segment. */
export const MARKETPLACE_SOURCES_PATH = '/portal/plugins/sources';

/** Preserve catalog search as navigation context, never a source filter. */
export function marketplaceSourcesPath(catalogQuery = ''): string {
  const query = catalogQuery.trim().slice(0, 100);
  return query
    ? `${MARKETPLACE_SOURCES_PATH}?${new URLSearchParams({ catalogQuery: query })}`
    : MARKETPLACE_SOURCES_PATH;
}

/** Detail route for one source. Opaque ids are always encoded. */
export function marketplaceSourceDetailPath(
  sourceId: string,
  catalogQuery = '',
): string {
  const listPath = marketplaceSourcesPath(catalogQuery);
  const suffix = listPath.slice(MARKETPLACE_SOURCES_PATH.length);
  return `${MARKETPLACE_SOURCES_PATH}/${encodeURIComponent(sourceId)}${suffix}`;
}

const FILTER_TABS: Readonly<
  Record<Exclude<MarketplaceTypeTabId, 'sources'>, MarketplaceTab>
> = {
  all: 'marketplace',
  plugin: 'plugins',
  skill: 'skills',
  app: 'mcp',
  workflow: 'workflows',
  collection: 'collections',
  agent: 'agents',
  blueprint: 'project-templates',
};

/**
 * The catalog route a tab is served from. `sources` has no catalog page, so
 * a search or page link built from it stays on All.
 */
export function marketplaceTabForFilter(
  filter: MarketplaceTypeTabId,
): MarketplaceTab {
  return filter === 'sources' ? 'marketplace' : FILTER_TABS[filter];
}

/**
 * Whether a tab lists the account's MCP connections, so New Customize's first
 * load waits for their read there. All and MCP servers list them, and Plugins
 * lists the integration rows they join (CAN-6811); Skills, Agents, Workflows
 * and the other tabs never do, so they render without that wait.
 */
export function marketplaceTabListsAccountMcp(
  filter: MarketplaceTypeTabId,
): boolean {
  return filter === 'all' || filter === 'app' || filter === 'plugin';
}

/**
 * Where a type tab navigates. Sources drop catalog paging and retain search
 * only as return context, without filtering the source inventory.
 */
export function marketplaceTabPath(
  filter: MarketplaceTypeTabId,
  query: string,
): string {
  return filter === 'sources'
    ? marketplaceSourcesPath(query)
    : marketplaceListPath(marketplaceTabForFilter(filter), query, 1, {
        // The Marketplace header always lists discovery.
        discover: true,
      });
}
