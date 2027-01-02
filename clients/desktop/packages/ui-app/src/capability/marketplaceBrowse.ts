import {
  curateMarketplaceBrowse,
  type MarketplaceKindFilter,
  type InstalledEntryStatusStates,
  type PipelineFilterValues,
  type PluginsDiscoverySectionId,
  type UnifiedPluginEntry,
} from '@canopy/ui-shared/lib';
import {
  bundledServerStandsBehindPlugin,
  searchUnifiedEntries,
  type RankedResults,
} from './unifiedPluginEntries';

export const MARKETPLACE_BROWSE_SECTION_LIMIT = 10;

export function listedAsItsPlugin(entry: UnifiedPluginEntry): boolean {
  return (
    entry.kind === 'app' &&
    entry.bundledBy !== undefined &&
    bundledServerStandsBehindPlugin(entry)
  );
}

export interface MarketplaceEntryFilter {
  readonly kindFilter: MarketplaceKindFilter | null;
  readonly pipelineFilters: PipelineFilterValues;
}

export function filterMarketplaceEntries(
  entries: readonly UnifiedPluginEntry[],
  { kindFilter, pipelineFilters }: MarketplaceEntryFilter,
): UnifiedPluginEntry[] {
  return entries.filter((entry) => {
    if (kindFilter !== null && entry.kind !== kindFilter) return false;
    if (entry.kind !== 'pipeline') return true;
    return pipelineMatchesFilters(entry, pipelineFilters);
  });
}

export function pipelineMatchesFilters(
  entry: UnifiedPluginEntry,
  filters: PipelineFilterValues,
): boolean {
  const facets = entry.pipeline;
  if (filters.source !== 'all' && facets?.source !== filters.source) {
    return false;
  }
  if (filters.scope !== 'all' && !facets?.scopes.includes(filters.scope)) {
    return false;
  }
  if (
    filters.trigger !== 'all' &&
    !facets?.triggerTypes.includes(filters.trigger)
  ) {
    return false;
  }
  return true;
}

export interface MarketplaceBrowseGroup {
  readonly id: PluginsDiscoverySectionId;
  readonly title: string;
  readonly entries: UnifiedPluginEntry[];
}

export function marketplaceEntryIsInstalled(
  entry: UnifiedPluginEntry,
  states?: InstalledEntryStatusStates,
): boolean {
  if (entry.state === 'installed' || entry.state === 'needs-auth') return true;
  const state = states?.[entry.id];
  return (
    state?.kind === 'ready' &&
    state.item.notices.some((notice) => notice.code === 'partial_removal')
  );
}

export function groupMarketplaceListings(
  entries: readonly UnifiedPluginEntry[],
  listings: readonly UnifiedPluginEntry[] = entries,
): UnifiedPluginEntry[] {
  const membersByGroup = new Map<string, Map<string, UnifiedPluginEntry>>();
  for (const entry of listings) {
    const group = entry.marketplaceGroup;
    if (!group) continue;
    const members =
      membersByGroup.get(group) ?? new Map<string, UnifiedPluginEntry>();
    members.set(entry.id, entry);
    membersByGroup.set(group, members);
  }
  const visibleIds = new Set(entries.map((entry) => entry.id));
  const shown = new Set<string>();
  return entries.flatMap((entry) => {
    const group = entry.marketplaceGroup;
    if (!group || !entry.marketplaceProvider) return [entry];
    const groupListings = [...(membersByGroup.get(group)?.values() ?? [])];
    const providers = new Set(
      groupListings.flatMap((listing) => listing.marketplaceProvider ?? []),
    );
    if (providers.size < 2) {
      const hasOtherProvider = entry.alsoAvailableFrom?.some(
        (alternative) => alternative.marketplaceVariant !== undefined,
      );
      return [
        entry.state === 'available' && hasOtherProvider
          ? { ...entry, marketplaceProviders: [entry.marketplaceProvider] }
          : entry,
      ];
    }
    if (shown.has(group)) return [];
    shown.add(group);
    const members = groupListings.filter((member) => visibleIds.has(member.id));
    const installedHarnesses = members.flatMap(
      (member) => member.installedHarnesses ?? [],
    );
    const pendingSignIns = members.reduce(
      (count, member) => count + (member.pendingSignIns ?? 0),
      0,
    );
    const bundledServerRows = new Map(
      members.flatMap((member) =>
        (member.bundledServerRows ?? []).map(
          (row) => [row.entryId, row] as const,
        ),
      ),
    );
    return [
      {
        ...entry,
        marketplaceProviders: [...providers].sort(),
        marketplaceListings: groupListings,
        ...(installedHarnesses.length > 0
          ? {
              installedHarnesses: {
                claude: installedHarnesses.some((status) => status.claude),
                codex: installedHarnesses.some((status) => status.codex),
              },
            }
          : {}),
        ...(pendingSignIns > 0 ? { pendingSignIns } : {}),
        ...(bundledServerRows.size > 0
          ? { bundledServerRows: [...bundledServerRows.values()] }
          : {}),
      },
    ];
  });
}

export function marketplaceBrowseEntries(
  entries: readonly UnifiedPluginEntry[],
  installedKeys: ReadonlySet<string> = new Set(),
  states?: InstalledEntryStatusStates,
  options: { readonly keepPluginProvided?: boolean } = {},
): UnifiedPluginEntry[] {
  return entries.filter(
    (entry) =>
      !installedKeys.has(entry.installedEntryId ?? entry.id) &&
      (entry.kind === 'blueprint' ||
        !marketplaceEntryIsInstalled(entry, states)) &&
      entry.installedEntryId === undefined &&
      (options.keepPluginProvided === true ||
        (entry.installedVia === undefined && !listedAsItsPlugin(entry))),
  );
}

export function buildMarketplaceBrowseGroups(
  results: RankedResults,
  options: {
    readonly suggestedNames?: readonly string[];
    readonly installedStatusStates?: InstalledEntryStatusStates;
  } = {},
): MarketplaceBrowseGroup[] {
  const available = marketplaceBrowseEntries(
    [
      ...results.installed.filter(
        (entry) =>
          (entry.kind === 'plugin' || entry.kind === 'app') &&
          !listedAsItsPlugin(entry),
      ),
      ...results.curatedPlugins,
      ...results.curatedApps,
      ...results.marketplace,
    ],
    new Set(),
    options.installedStatusStates,
  );
  const browse = curateMarketplaceBrowse(
    available,
    options.suggestedNames === undefined
      ? undefined
      : { suggestedNames: [...options.suggestedNames] },
  );
  const sections: MarketplaceBrowseGroup[] = [
    { id: 'suggested', title: 'Suggested', entries: browse.featured },
    ...browse.categories.map(
      ({ slug, title, entries }): MarketplaceBrowseGroup => ({
        id: `category-${slug}`,
        title,
        entries,
      }),
    ),
  ];
  const groupedById = new Map(
    groupMarketplaceListings(
      sections.flatMap(({ entries }) => entries),
      available,
    ).map((entry) => [entry.id, entry]),
  );
  return sections
    .map((section) => ({
      ...section,
      entries: section.entries.flatMap(
        (entry) => groupedById.get(entry.id) ?? [],
      ),
    }))
    .filter(
      (section) => section.id === 'suggested' || section.entries.length > 0,
    );
}

export function marketplaceResultEntries(
  results: RankedResults,
): UnifiedPluginEntry[] {
  return [
    ...results.installed,
    ...results.curatedPlugins,
    ...results.curatedApps,
    ...results.marketplace,
    ...results.sharedPlugins,
    ...results.skills,
    ...results.pipelines,
    ...results.automations,
    ...results.collections,
    ...results.agents,
    ...results.projectTemplates,
  ];
}

export function marketplaceCategoryPageEntries(
  group: MarketplaceBrowseGroup,
  query: string,
): UnifiedPluginEntry[] {
  if (query.trim() === '') return group.entries;
  return marketplaceResultEntries(
    searchUnifiedEntries(group.entries, query, null),
  );
}
