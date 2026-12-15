import { entryIdForSelection } from '@canopy/desktop-shared/lib/capability-entry-id';
import { recordedListingName } from '@canopy/desktop-shared/lib/plugin-listing-name';
import type { MarketplaceInfo } from '@canopy/execution-engine/types/plugins';

/** What an open detail page last showed. */
export interface OpenEntryPosition {
  readonly rowId: string;
  /** The listing that row was added from; its own id when none is recorded. */
  readonly listingId: string;
}

/**
 * The listing each installed plugin was added from, by the plugin's entry id.
 * Only a row whose recorded listing name differs is here.
 */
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

/**
 * The row a detail page opened on `openedId` shows. Add can rename a plugin's
 * row and Uninstall renames it back, so an open page follows its listing
 * through the recorded link (CAN-9920), never a similar name.
 */
export function followOpenEntry<Row extends { readonly id: string }>(
  rows: readonly Row[],
  listings: ReadonlyMap<string, string>,
  openedId: string,
  last: OpenEntryPosition | null = null,
): { readonly row: Row; readonly listingId: string } | null {
  const listingOf = (row: Row): string => listings.get(row.id) ?? row.id;
  if (last === null) {
    const row =
      rows.find((candidate) => candidate.id === openedId) ??
      rows.find((candidate) => listingOf(candidate) === openedId);
    return row ? { row, listingId: listingOf(row) } : null;
  }
  const { rowId, listingId } = last;
  const sameListing = rows.filter((row) => listingOf(row) === listingId);
  const row =
    sameListing.find((candidate) => candidate.id === rowId) ??
    sameListing.find((candidate) => listings.has(candidate.id)) ??
    sameListing[0] ??
    // A row uninstalled before that name was kept has no link until a refresh.
    rows.find(
      (candidate) => candidate.id === rowId && !listings.has(candidate.id),
    );
  return row ? { row, listingId } : null;
}
