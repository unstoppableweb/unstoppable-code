import {
  customizeDiscoveryTabs,
  MARKETPLACE_TYPE_TABS,
  type MarketplaceTypeTab,
  type MarketplaceTypeTabId,
} from '@canopy/ui-shared/lib';

export function customizeHeaderTabs(
  agentsAvailable: boolean,
  filter: MarketplaceTypeTabId,
): readonly MarketplaceTypeTab[] {
  const tabs = customizeDiscoveryTabs(agentsAvailable);
  if (filter !== 'collection' && filter !== 'blueprint') return tabs;
  const kind = MARKETPLACE_TYPE_TABS.find((tab) => tab.id === filter);
  return kind ? [...tabs, kind] : tabs;
}
