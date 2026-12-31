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

/**
 * How this app's sessions load the plugin, for Works with's support labels:
 * the rating one Add checks, read from the same facets. `rating` is the
 * listing's own, with a manifest preview's results when one was read.
 */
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

/** A checkout can provide content before the provider owns an installation. */
export function projectDesktopMarketplaceInventory(
  marketplaces: readonly MarketplaceInfo[],
  state: InstalledItemSnapshotState,
  /**
   * New Customize: the offered harnesses. Each plugin then carries its
   * harness rows, read as its plugin page reads them, for the tile chips.
   */
  harnesses?: readonly PluginHarnessId[],
  /** The host's `officialCodexPluginAdd`. */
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
    // The existing external install action stages a Claude facet only; Codex
    // itself installs its own listing.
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

/**
 * The official Codex listing an Add of this row names, or undefined where Add
 * isn't offered (CAN-7546). Tiles offer and the page sends this one value;
 * main checks it against Codex's own list before anything is installed.
 */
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
