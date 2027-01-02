import type { PluginInfo } from '@canopy/execution-engine/types/plugins';

export function recordedListingName(
  plugin: Pick<PluginInfo, 'name' | 'provenance' | 'facets'>,
): string | undefined {
  const listingName =
    plugin.provenance?.marketplaceEntryName ?? plugin.facets.claude?.name;
  return listingName === plugin.name ? undefined : listingName;
}
