import { entryIdForSelection } from '@canopy/desktop-shared/lib/capability-entry-id';
import { recordedListingName } from '@canopy/desktop-shared/lib/plugin-listing-name';
import type { MarketplaceInfo } from '@canopy/execution-engine/types/plugins';
import { unifiedEntryIdForRef } from '@canopy/ui-app/capability';
import type { UnifiedPluginEntry } from '@canopy/ui-shared/lib/unified-plugin-entry';

export interface OpenEntryPosition {
  readonly rowId: string;
  readonly listingId: string;
}

export function recordedListingIds(
  marketplaces: readonly MarketplaceInfo[],
): ReadonlyMap<string, string> {
  const listings = new Map<string, string>();
  for (const marketplace of marketplaces) {
    for (const plugin of marketplace.plugins) {
      const listingName = recordedListingName(plugin);
      if (listingName === undefined) continue;
      const entryId = (pluginName: string): string =>
        entryIdForSelection(
          { kind: 'plugin', marketplaceId: marketplace.id, pluginName },
          marketplaces,
        );
      listings.set(entryId(plugin.name), entryId(listingName));
    }
  }
  return listings;
}

type EntryRow = Pick<UnifiedPluginEntry, 'id' | 'integration'>;

function localServerEntryId(
  serverId: string,
  configId?: string,
): string | null {
  return unifiedEntryIdForRef({ type: 'local-mcp', serverId, configId });
}

function holdsServer(row: EntryRow, openedId: string): boolean {
  return (
    row.integration?.connections.some(
      ({ binding, serverId, configId }) =>
        binding !== 'provider' &&
        (localServerEntryId(serverId) === openedId ||
          localServerEntryId(serverId, configId) === openedId),
    ) ?? false
  );
}

function holdsDeviceServer(row: EntryRow, rowId: string): boolean {
  return (
    row.integration?.connections.some(
      ({ binding, serverId }) =>
        binding === 'device' && localServerEntryId(serverId) === rowId,
    ) ?? false
  );
}

export function followOpenEntry<Row extends EntryRow>(
  rows: readonly Row[],
  listings: ReadonlyMap<string, string>,
  openedId: string,
  last: OpenEntryPosition | null = null,
): { readonly row: Row; readonly listingId: string } | null {
  const listingOf = (row: Row): string => listings.get(row.id) ?? row.id;
  if (last === null) {
    const row =
      rows.find((candidate) => candidate.id === openedId) ??
      rows.find((candidate) => listingOf(candidate) === openedId) ??
      rows.find((candidate) => holdsServer(candidate, openedId));
    return row ? { row, listingId: listingOf(row) } : null;
  }
  const { rowId, listingId } = last;
  const sameListing = rows.filter((row) => listingOf(row) === listingId);
  const row =
    sameListing.find((candidate) => candidate.id === rowId) ??
    sameListing.find((candidate) => listings.has(candidate.id)) ??
    sameListing[0] ??
    rows.find(
      (candidate) => candidate.id === rowId && !listings.has(candidate.id),
    );
  if (row) return { row, listingId };
  const holder = rows.find((candidate) => holdsDeviceServer(candidate, rowId));
  return holder ? { row: holder, listingId: listingOf(holder) } : null;
}
