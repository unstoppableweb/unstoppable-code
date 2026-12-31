import type { MarketplaceTypeTabId } from '@canopy/ui-shared/lib';
import {
  marketplaceListPath,
  type MarketplaceTab,
} from '@/lib/marketplace/marketplace-params';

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

export const MARKETPLACE_SOURCES_PATH = '/portal/plugins/sources';

export function marketplaceSourcesPath(catalogQuery = ''): string {
  const query = catalogQuery.trim().slice(0, 100);
  return query
    ? `${MARKETPLACE_SOURCES_PATH}?${new URLSearchParams({ catalogQuery: query })}`
    : MARKETPLACE_SOURCES_PATH;
}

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

export function marketplaceTabForFilter(
  filter: MarketplaceTypeTabId,
): MarketplaceTab {
  return filter === 'sources' ? 'marketplace' : FILTER_TABS[filter];
}

export function marketplaceTabListsAccountMcp(
  filter: MarketplaceTypeTabId,
): boolean {
  return filter === 'all' || filter === 'app' || filter === 'plugin';
}

export function marketplaceTabPath(
  filter: MarketplaceTypeTabId,
  query: string,
): string {
  return filter === 'sources'
    ? marketplaceSourcesPath(query)
    : marketplaceListPath(marketplaceTabForFilter(filter), query, 1, {
        discover: true,
      });
}
