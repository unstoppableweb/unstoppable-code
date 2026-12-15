import type { PluginInfo } from '@canopy/execution-engine/types/plugins';

/**
 * The marketplace listing an installed plugin was added from, when it is
 * listed under another name (CAN-9920, CAN-9996). An installed row takes its
 * manifest's name, so only its provenance names the listing. Uninstall keeps
 * that name on the row's Claude facet until a refresh renames the row
 * (CAN-9993).
 */
export function recordedListingName(
  plugin: Pick<PluginInfo, 'name' | 'provenance' | 'facets'>,
): string | undefined {
  const listingName =
    plugin.provenance?.marketplaceEntryName ?? plugin.facets.claude?.name;
  return listingName === plugin.name ? undefined : listingName;
}
