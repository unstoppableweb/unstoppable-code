import type { CuratedPluginEntry } from '@canopy/protocol/plugin-catalog';
import { CURATED_PLUGIN_MARKETPLACE_ID } from '@canopy/protocol/plugins';
import type {
  RemoteControlMarketplacePluginRow,
  RemoteControlMarketplaceRow,
  RemoteControlMcpServerRow,
  RemoteControlPluginDetailResult,
} from '@canopy/protocol/remote-control/shell';
import type { AccountMcpConnection } from '@canopy/protocol/mcp-servers';
import type { InstalledItemSnapshot } from '@canopy/protocol/installed-items';
import {
  marketplacePluginTileListing,
  mergeAccountMcpInventory,
  pickerMcpServers,
  type UnifiedMarketplaceInput,
  type UnifiedMarketplacePluginInput,
} from '@canopy/ui-app/capability';
import type { UnifiedPluginEntry } from '@canopy/ui-shared';
import type { MarketplaceCatalogView } from '@/lib/marketplace/catalog-contract';
import type { SystemMarketplaceCatalog } from '@/lib/plugin-marketplaces/marketplace-catalog';
import {
  marketplacePackageGroup,
  officialMarketplaceProvider,
} from '@canopy/ui-shared/lib/unified-plugin-entry';
import {
  marketplaceComparisonPlugin,
  publicCatalogPluginLogoUrl,
} from '@/lib/marketplace/catalog-plugin-detail-model';
import { publicShareEntry } from './public-share-entries';

/**
 * The server catalog's public directory rows as Marketplace cards.
 *
 * A saved copy is matched on its kind-qualified identity, so a skill and a
 * pipeline that happen to share a UUID never light each other up. Saved copies
 * the current page of the public directory did not list are appended, once.
 */
export function catalogPublicEntries(
  view: Pick<
    MarketplaceCatalogView,
    'publicEntries' | 'installedEntries' | 'installedIds'
  >,
): UnifiedPluginEntry[] {
  const installedIds = new Set(view.installedIds);
  const entries = new Map<string, UnifiedPluginEntry>();
  for (const item of view.publicEntries) {
    const entry = publicShareEntry(item);
    entries.set(
      entry.id,
      installedIds.has(entry.id) ? { ...entry, state: 'installed' } : entry,
    );
  }
  for (const item of view.installedEntries) {
    const entry = publicShareEntry(item, 'installed');
    if (!entries.has(entry.id)) entries.set(entry.id, entry);
  }
  return [...entries.values()];
}

/**
 * A paired desktop's plugin row as projection input. The row's bundled MCP
 * servers feed the plugin-to-server join (CAN-3653) and its bundled skills
 * list under the plugin (CAN-4844); an older desktop omits them, and the row
 * then joins and lists nothing, as before.
 */
export function remoteControlPluginInput(
  row: RemoteControlMarketplacePluginRow,
): UnifiedMarketplacePluginInput {
  return {
    ...row,
    // Saved companion links come only as the projection's keys
    // (`companionKeys`, CAN-9832): a synced row never supplies a record.
    harnessInstalls: undefined,
    ...(row.harnessRows === undefined
      ? { compactInstallHint: row.installed }
      : {}),
    // The paired external install command targets Claude only.
    ...(officialMarketplaceProvider(row.marketplaceId)
      ? {
          browseInstallAvailable:
            officialMarketplaceProvider(row.marketplaceId) === 'Claude' &&
            row.externalSourceUrl?.startsWith('https://') === true,
        }
      : {}),
    ...(row.mcpServers ? { bundledMcpServers: row.mcpServers } : {}),
    ...(row.skills ? { bundledSkills: row.skills } : {}),
  };
}

/** A paired desktop's marketplace row as projection input. */
export function remoteControlMarketplaceInput(
  row: RemoteControlMarketplaceRow,
): UnifiedMarketplaceInput {
  return { ...row, plugins: row.plugins.map(remoteControlPluginInput) };
}

function cloudPlugin(
  plugin: SystemMarketplaceCatalog['plugins'][number],
): UnifiedMarketplacePluginInput {
  const logoUrl = publicCatalogPluginLogoUrl(plugin);
  return {
    ...marketplaceComparisonPlugin(plugin),
    // Cloud-only Browse entries can also open the paired install flow.
    ...(officialMarketplaceProvider(plugin.marketplaceId) === 'Codex'
      ? { browseInstallAvailable: false }
      : {}),
    ...(plugin.categories[0] ? { category: plugin.categories[0] } : {}),
    // Listing metadata, absent on rows ingested before it was captured. The
    // shared resolver still prefers a bundled mark over this catalog logo.
    ...(plugin.authorName ? { author: plugin.authorName } : {}),
    ...(plugin.homepage ? { homepage: plugin.homepage } : {}),
    ...(logoUrl ? { logoUrl } : {}),
    ...(plugin.details ? { details: plugin.details } : {}),
    bundledSkills: plugin.members.skills,
    // Names only: the public projection keeps endpoints off this listing, so
    // these never claim an installed row and only make the server searchable.
    ...(plugin.members.mcpServers.length > 0
      ? {
          bundledMcpServers: plugin.members.mcpServers.map((name) => ({
            name,
            type: 'http' as const,
          })),
        }
      : {}),
  };
}

export function catalogMarketplaceInputs(
  catalogs: readonly SystemMarketplaceCatalog[],
): UnifiedMarketplaceInput[] {
  return catalogs.map((catalog) => ({
    id: catalog.id,
    name: catalog.name,
    plugins: catalog.plugins.map(cloudPlugin),
    systemCatalog: true,
  }));
}

const listingKey = (marketplaceId: string, pluginName: string): string =>
  JSON.stringify([marketplaceId, pluginName.toLowerCase()]);

/**
 * The listing each installed plugin was added from, when it is listed under
 * another name (Carbone is listed as `carbone-skill` and installs as
 * `carbone`), keyed by marketplace and installed name. The computer records
 * the link (CAN-9996); an older one sends none.
 */
export function pluginListingNames(
  snapshot: InstalledItemSnapshot | null | undefined,
): ReadonlyMap<string, string> {
  const names = new Map<string, string>();
  for (const item of snapshot?.items ?? []) {
    if (item.target.kind !== 'plugin' || item.listingName === undefined)
      continue;
    names.set(
      listingKey(item.target.marketplaceId, item.target.pluginName),
      item.listingName,
    );
  }
  return names;
}

/**
 * Desktop marketplace rows merged with the cloud's public system catalogs at
 * PLUGIN identity (marketplace id + plugin name), not whole-marketplace
 * identity: the desktop row owns a plugin both report (its install state is
 * the account's truth), and a cloud plugin the desktop did not report stays
 * listed, so a partially synced marketplace never hides the rest of it. An
 * installed row also owns the listing it was added from (`listingNames`,
 * CAN-10033), unless the desktop still reports that listing itself.
 */
export function mergeCatalogMarketplaces(
  desktop: readonly UnifiedMarketplaceInput[],
  cloud: readonly UnifiedMarketplaceInput[],
  listingNames: ReadonlyMap<string, string> = new Map(),
): UnifiedMarketplaceInput[] {
  const cloudById = new Map(cloud.map((catalog) => [catalog.id, catalog]));
  const merged = desktop.map((marketplace): UnifiedMarketplaceInput => {
    const catalog = cloudById.get(marketplace.id);
    if (!catalog) return marketplace;
    cloudById.delete(marketplace.id);
    const cloudByKey = new Map(
      catalog.plugins.map((plugin) => [plugin.name, plugin]),
    );
    const desktopNames = new Set(
      marketplace.plugins.map((plugin) => plugin.name),
    );
    const cloudKeyFor = (pluginName: string): string => {
      const listing = listingNames.get(listingKey(marketplace.id, pluginName));
      return cloudByKey.has(pluginName) ||
        listing === undefined ||
        desktopNames.has(listing)
        ? pluginName
        : listing;
    };
    const plugins = marketplace.plugins.map((plugin) => {
      const key = cloudKeyFor(plugin.name);
      const cloudMatch = cloudByKey.get(key);
      if (!cloudMatch) return plugin;
      cloudByKey.delete(key);
      if (
        marketplace.curated ||
        marketplace.id === CURATED_PLUGIN_MARKETPLACE_ID
      )
        return plugin;
      const source =
        plugin.externalSourceUrl ??
        plugin.externalSource?.url ??
        plugin.marketplacePackageSourceUrl;
      const localGroup = marketplacePackageGroup(plugin.name, source);
      const catalogGroup = marketplacePackageGroup(
        cloudMatch.name,
        cloudMatch.externalSourceUrl,
      );
      if (localGroup && catalogGroup && localGroup !== catalogGroup)
        return plugin;
      // Description is display copy. Keep each listing's own source and version.
      return plugin.description
        ? plugin
        : { ...plugin, description: cloudMatch.description };
    });
    return {
      ...marketplace,
      plugins: [...plugins, ...cloudByKey.values()],
    };
  });
  return merged.concat([...cloudById.values()]);
}

/** The detail's current paired listing owns its source and version. */
export function pairedPluginListing(
  detail: Pick<
    RemoteControlPluginDetailResult,
    'marketplaceId' | 'marketplaceName' | 'plugin'
  >,
  synced: readonly RemoteControlMarketplaceRow[],
  catalog: readonly UnifiedMarketplaceInput[],
): UnifiedPluginEntry | undefined {
  const { marketplaceId, marketplaceName, plugin } = detail;
  const current = remoteControlPluginInput(plugin);
  const marketplaces = synced.map(remoteControlMarketplaceInput);
  const index = marketplaces.findIndex(
    (marketplace) => marketplace.id === marketplaceId,
  );
  const marketplace = index < 0 ? undefined : marketplaces[index];
  const currentMarketplace = {
    ...marketplace,
    id: marketplaceId,
    name: marketplaceName,
    plugins: [
      current,
      ...(marketplace?.plugins.filter(
        (listing) => listing.name !== current.name,
      ) ?? []),
    ],
  };
  if (index < 0) marketplaces.push(currentMarketplace);
  else marketplaces[index] = currentMarketplace;
  // The tile's row: its publisher and logo from every listing Customize
  // groups into it, as the list shows it.
  return marketplacePluginTileListing(
    mergeCatalogMarketplaces(marketplaces, catalog),
    { marketplaceId, pluginName: plugin.name },
  );
}

/** The other versions a paired detail links, from its paired listing. */
export function pairedPluginAlternatives(
  detail: Pick<
    RemoteControlPluginDetailResult,
    'marketplaceId' | 'marketplaceName' | 'plugin'
  >,
  synced: readonly RemoteControlMarketplaceRow[],
  catalog: readonly UnifiedMarketplaceInput[],
  /** New Customize is on: keep the synced copies the item's Add installs. */
  keepAddedCopies = false,
  listing: UnifiedPluginEntry | undefined = pairedPluginListing(
    detail,
    synced,
    catalog,
  ),
): UnifiedPluginEntry['alsoAvailableFrom'] {
  const alternatives = listing?.alsoAvailableFrom;
  const pairedIds = new Set(
    synced.flatMap((marketplace) =>
      marketplace.plugins.map(
        (listing) => `mkt:${marketplace.id}/${listing.name}`,
      ),
    ),
  );
  // A name alone cannot recommend a cloud or official provider listing. A
  // listing synced on the paired desktop that the item's one Add brings
  // along (official, or the same author) stays: the desktop installs it.
  return alternatives?.filter(
    (alternative) =>
      alternative.marketplaceVariant !== undefined ||
      (pairedIds.has(alternative.entryId) &&
        ((keepAddedCopies && alternative.addedWithItem === true) ||
          alternative.ref.type !== 'marketplace-plugin' ||
          alternative.official !== true)),
  );
}

/**
 * The Marketplace's MCP rows, composed as the desktop's MCP tab does. With
 * account connections loaded the account list is the authority for account
 * rows, so the device's copies of those drop; a row bound to a connection
 * still folds under it, and stays its own row when that connection is gone.
 * `null` means the connections are not known, so no device row is dropped.
 */
export function marketplaceMcpRows(
  deviceRows: RemoteControlMcpServerRow[],
  connections: AccountMcpConnection[] | null,
): RemoteControlMcpServerRow[] {
  if (connections === null) return deviceRows;
  return pickerMcpServers(
    mergeAccountMcpInventory(
      deviceRows.filter((row) => row.scope !== 'account'),
      connections,
    ),
  );
}

/** Curated plugins by key: the desktop projection wins, cloud-only ones stay. */
export function mergeCuratedPlugins(
  desktop: readonly CuratedPluginEntry[],
  cloud: readonly CuratedPluginEntry[],
): CuratedPluginEntry[] {
  const desktopKeys = new Set(desktop.map((plugin) => plugin.key));
  return [
    ...desktop,
    ...cloud.filter((plugin) => !desktopKeys.has(plugin.key)),
  ];
}
