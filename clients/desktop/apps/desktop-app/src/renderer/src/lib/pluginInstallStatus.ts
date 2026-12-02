import { installedItemKey } from '@canopy/protocol/installed-items';
import {
  parseHarnessCompatibility,
  type MarketplaceInfo,
  type PluginInfo,
} from '@canopy/protocol/plugins';
import {
  pluginInfoHarnessRows,
  type PluginHarnessId,
} from '@canopy/plugin-interop/harness-support';
import type { UnifiedMarketplaceInput } from '@canopy/ui-app/capability';
import type { InstalledItemSnapshotState } from '@canopy/ui-shared/lib';
import { pluginNeedsInstall } from '@canopy/ui-shared/lib/plugin-install-status';
import {
  CODEX_OFFICIAL_CATALOG_IDS,
  officialMarketplaceProvider,
} from '@canopy/ui-shared/lib/unified-plugin-entry';

export {
  pluginNeedsInstall,
  countPluginsNeedingInstall,
} from '@canopy/ui-shared/lib/plugin-install-status';

/** A checkout can provide content before the provider owns an installation. */
export function projectDesktopMarketplaceInventory(
  marketplaces: readonly MarketplaceInfo[],
  state: InstalledItemSnapshotState,
  /**
   * New Customize: the offered harnesses. Each plugin then carries its
   * harness rows, read as its plugin page reads them, for the tile chips.
   */
  harnesses?: readonly PluginHarnessId[],
): UnifiedMarketplaceInput[] {
  const owned = new Set<string>();
  if (state.kind === 'ready') {
    for (const { target, status, removable, notices } of state.snapshot.items) {
      if (
        target.kind === 'plugin' &&
        status !== null &&
        (removable ||
          notices.some((notice) => notice.code === 'partial_removal'))
      )
        owned.add(installedItemKey(target));
    }
  }
  return marketplaces.map((marketplace) => ({
    ...marketplace,
    plugins: marketplace.plugins.map((listed) => {
      const plugin = withoutStaleListingStatus(
        marketplace,
        listed,
        harnesses !== undefined,
      );
      return {
        ...project(marketplace, plugin),
        ...(harnesses
          ? {
              harnessRows: pluginInfoHarnessRows(
                plugin,
                harnesses,
                true,
                // A listing with cached content isn't installed for a harness:
                // only an install status or a recorded install says so.
                false,
                pluginNeedsInstall(plugin),
                parseHarnessCompatibility(plugin.harnessCompatibility),
              ),
            }
          : {}),
      };
    }),
  }));
  function project(
    marketplace: MarketplaceInfo,
    plugin: MarketplaceInfo['plugins'][number],
  ): UnifiedMarketplaceInput['plugins'][number] {
    // Every catalog a refresh reads a Codex status from is Codex official,
    // the signed-out one included (CAN-8488).
    const provider = officialMarketplaceProvider(marketplace.id);
    if (!provider) return { ...plugin, installed: !pluginNeedsInstall(plugin) };
    const harness = provider === 'Claude' ? 'claude' : 'codex';
    const otherHarness = harness === 'claude' ? 'codex' : 'claude';
    const cachePath =
      plugin.facets[harness]?.cachePath ??
      (plugin.facets[otherHarness] ? undefined : plugin.cachePath);
    const installed =
      plugin.globalInstallStatus?.[harness]?.installed === true ||
      Boolean(cachePath) ||
      owned.has(
        installedItemKey({
          kind: 'plugin',
          marketplaceId: marketplace.id,
          pluginName: plugin.name,
        }),
      );
    // The existing external install action stages a Claude facet only.
    // Package identity alone cannot authorize a Codex install through it.
    const browseInstallAvailable =
      provider === 'Claude' &&
      pluginNeedsInstall(plugin) &&
      Boolean(plugin.externalSource?.url?.trim());
    return { ...plugin, installed, browseInstallAvailable };
  }
}

/**
 * A Codex-official row's install status comes only from a New Customize
 * refresh, which can answer after New Customize is turned off, and the cached
 * row keeps it. Off, every reader of a row (the inventory, the plugin page)
 * reads it as it was before that refresh.
 */
export function withoutStaleListingStatus(
  marketplace: Pick<MarketplaceInfo, 'id'>,
  plugin: PluginInfo,
  customizeOn: boolean,
): PluginInfo {
  if (
    customizeOn ||
    !plugin.globalInstallStatus ||
    !CODEX_OFFICIAL_CATALOG_IDS.has(marketplace.id)
  )
    return plugin;
  const unread = { ...plugin };
  delete unread.globalInstallStatus;
  return unread;
}
