import type { CustomizeInventoryState } from '@canopy/ui-app/capability';
import type { MarketplaceCatalogTabId } from '@canopy/ui-shared/lib';
import type { SyncedDesktopInventory } from '@/lib/desktop-inventory/synced-inventory-client';

/** A device record alone is not evidence that its inventory was synced. */
export function syncedCustomizeInventoryState(
  inventory: SyncedDesktopInventory,
  tab: MarketplaceCatalogTabId,
): CustomizeInventoryState {
  if (!inventory.device) return 'unavailable';
  switch (tab) {
    case 'plugin':
      return inventory.marketplaces ? 'ready' : 'unavailable';
    case 'app':
      return inventory.mcpServers ? 'ready' : 'unavailable';
    case 'skill':
      return inventory.skills ? 'ready' : 'unavailable';
    case 'collection':
      return inventory.collections ? 'ready' : 'unavailable';
    case 'workflow':
      return inventory.pipelines.length > 0 ? 'ready' : 'unavailable';
    case 'agent':
      return 'unavailable';
    case 'blueprint':
      return 'ready';
    case 'all':
      return inventory.marketplaces &&
        inventory.skills &&
        inventory.mcpServers &&
        inventory.collections
        ? 'ready'
        : 'unavailable';
  }
}
