import { installedItemKey } from '@canopy/protocol/installed-items';
import {
  parseHarnessCompatibility,
  type HarnessCompatibility,
  type MarketplaceInfo,
  type PluginInfo,
} from '@canopy/protocol/plugins';
import {
  pluginInfoHarnessRows,
  type PluginHarnessId,
} from '@canopy/plugin-interop/harness-support';
import { pluginHarnessCompatibility } from '@canopy/plugin-interop/harness-compatibility';
import type { SelectedOfficialCodexListing } from '@canopy/execution-engine/types/plugins';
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

export function loadedHarnessCompatibility(
  plugin: Pick<PluginInfo, 'facets' | 'harnessCompatibility'>,
  rating: HarnessCompatibility | undefined = plugin.harnessCompatibility,
): HarnessCompatibility | undefined {
  const valid = parseHarnessCompatibility(rating);
  return pluginHarnessCompatibility({
    facets: plugin.facets,
    ...(valid ? { harnessCompatibility: valid } : {}),
  });
}

export function projectDesktopMarketplaceInventory(
  marketplaces: readonly MarketplaceInfo[],
  state: InstalledItemSnapshotState,
  harnesses?: readonly PluginHarnessId[],
  canAddOfficialCodex = false,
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
    const browseInstallAvailable =
      provider === 'Claude'
        ? pluginNeedsInstall(plugin) &&
          Boolean(plugin.externalSource?.url?.trim())
        : !installed &&
          officialCodexListing(canAddOfficialCodex, marketplace, plugin) !==
            undefined;
    return { ...plugin, installed, browseInstallAvailable };
  }
}

export function officialCodexListing(
  canAddOfficialCodex: boolean,
  marketplace: MarketplaceInfo,
  plugin: PluginInfo,
): SelectedOfficialCodexListing | undefined {
  const facet = plugin.facets.codex;
  const { marketplacePath, marketplaceName } =
    marketplace.providerStatus?.codex ?? {};
  if (
    !canAddOfficialCodex ||
    !CODEX_OFFICIAL_CATALOG_IDS.has(marketplace.id) ||
    marketplaceName !== marketplace.id ||
    plugin.marketplaceId !== marketplace.id ||
    plugin.externalSource ||
    plugin.facets.claude ||
    facet?.mode !== 'native' ||
    !facet.name ||
    !marketplacePath ||
    (facet.marketplacePath ?? marketplacePath) !== marketplacePath
  )
    return undefined;
  return { marketplacePath, marketplaceName, pluginName: facet.name };
}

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
