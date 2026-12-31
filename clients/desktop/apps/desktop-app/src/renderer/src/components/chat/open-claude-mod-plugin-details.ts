import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import type { ClaudeModPluginDetailsTarget } from '@canopy/protocol/claude-mods';
import type { MarketplaceInfo } from '@canopy/execution-engine/types/plugins';
import { entryIdForSelection } from '@/lib/relatedCapabilities';
import { useNavigationStore } from '@/stores/navigationStore';

export function openClaudeModPluginDetails(
  details: ClaudeModPluginDetailsTarget,
): void {
  void (async (): Promise<void> => {
    let marketplaces: readonly MarketplaceInfo[] = [];
    try {
      const result = await window.plugins.loadMarketplaces();
      if (result.success && result.data) {
        marketplaces = result.data.marketplaces;
      }
    } catch (error) {
      reportClientAppError(error);
    }
    useNavigationStore.getState().openPluginsNavigation({
      kind: 'entry-detail',
      entryId: entryIdForSelection(
        {
          kind: 'plugin',
          marketplaceId: details.marketplaceId,
          pluginName: details.pluginName,
        },
        marketplaces,
      ),
    });
  })();
}
