import {
  customizeDiscoveryTabs,
  MARKETPLACE_TYPE_TABS,
  type MarketplaceTypeTab,
  type MarketplaceTypeTabId,
} from '@canopy/ui-shared/lib';

/**
 * Customize's header tabs (CAN-6809) for the list on screen. Collections and
 * Project templates have no tab there, but their old routes still serve their
 * own paged list (CAN-9812). On one, the header adds that kind's tab, so it
 * names the list on screen, All leads back, and All's Only collections
 * control stays off it.
 */
export function customizeHeaderTabs(
  agentsAvailable: boolean,
  filter: MarketplaceTypeTabId,
): readonly MarketplaceTypeTab[] {
  const tabs = customizeDiscoveryTabs(agentsAvailable);
  if (filter !== 'collection' && filter !== 'blueprint') return tabs;
  const kind = MARKETPLACE_TYPE_TABS.find((tab) => tab.id === filter);
  return kind ? [...tabs, kind] : tabs;
}
