import type { InstalledItemStatus } from '@canopy/protocol/installed-items';
import {
  customizeDiscoveryIdentity,
  withCopiesIdentity,
} from './customizeCopyIdentity';
import {
  alwaysAvailableReason,
  BUNDLED_SKILL_FOOTNOTE,
  customizeDiscoveryEntryMatches,
  customizeDiscoveryFiltersForTab,
  customizeDiscoveryNeedsAttention,
  customizeEntryIsCopyOfSharedWithViewer,
  customizeEntrySharedWithViewer,
  customizeSkillMatch,
  customizeSkillMatchHint,
  customizeTabListsWorkflows,
  type CustomizeDefaultHarness,
  type CustomizeDiscoveryFilters,
  type CustomizeSkillMatch,
  DEFAULT_CUSTOMIZE_HARNESS,
  DEFAULT_CUSTOMIZE_DISCOVERY_FILTERS,
  DEFAULT_PIPELINE_FILTERS,
  entryHasInstalledStatus,
  isBundledSkill,
  isPluginServerResult,
  marketplaceEntryInTab,
  mergeEntryHarnessInstalls,
  pipelineFiltersActive,
  rankCustomizeByRelevance,
  rankCustomizeSearch,
  customizeMatchTier,
  type MarketplaceCatalogTabId,
  type MarketplaceTypeTabId,
  type PipelineFilterValues,
  type UnifiedPluginEntry,
  type InstalledEntryStatusState,
  type InstalledEntryStatusStates,
  type InstalledStatusFilterValue,
  organizationLocksStatus,
} from '@canopy/ui-shared/lib';
import { MODEL_PRESET_LABEL_PLURAL } from '@canopy/ui-shared/lib/model-preset-labels';
import {
  buildMarketplaceBrowseGroups,
  groupMarketplaceListings,
  listedAsItsPlugin,
  MARKETPLACE_BROWSE_SECTION_LIMIT,
  marketplaceResultEntries,
  marketplaceBrowseEntries,
  marketplaceEntryIsInstalled,
  pipelineMatchesFilters,
} from './marketplaceBrowse';
import { searchUnifiedEntries } from './unifiedPluginEntries';
import { mergeCustomizeIntegrations } from './customizeIntegrationRows';

export const CUSTOMIZE_INSTALLED_PREVIEW_LIMIT = 8;

export type CustomizeInventoryState =
  | 'loading'
  | 'ready'
  | 'unavailable'
  | 'error';
export type CustomizeSectionId =
  | 'updates'
  | 'installed'
  | 'shared-by-me'
  | 'browse'
  | 'results';

export interface CustomizeBrowseGroup {
  readonly id: string;
  readonly title: string;
  readonly entries: readonly UnifiedPluginEntry[];
  readonly previewLimit?: number;
}

export interface CustomizeSectionModel {
  readonly id: CustomizeSectionId;
  readonly domId: `customize-section-${CustomizeSectionId}`;
  readonly title: string;
  readonly entries: readonly UnifiedPluginEntry[];
  readonly count: number;
  readonly showEntryTypes: boolean;
  readonly previewLimit?: number;
  readonly groups?: readonly CustomizeBrowseGroup[];
  readonly installedResultIds?: ReadonlySet<string>;
  readonly inventoryState?: CustomizeInventoryState;
  readonly emptyReason?: 'search' | 'pipeline-filters';
  readonly installedFootnote?: string;
  readonly footnote?: string;
}

export type CustomizeUpdateKind = 'skill' | 'automation' | 'collection';
export const WORKFLOW_INSTALLED_FOOTNOTE =
  'Pipelines run when you start them or their trigger fires. Scheduled workflows run on their schedule.';

export interface CustomizeTabModelInput {
  readonly tab: MarketplaceCatalogTabId;
  readonly entries: readonly UnifiedPluginEntry[];
  readonly query?: string;
  readonly searchMatchedEntryIds?: readonly string[];
  readonly installedInventory: CustomizeInventoryState;
  readonly ownershipAvailable?: boolean;
  readonly supportedUpdateKinds?: readonly CustomizeUpdateKind[];
  readonly pipelineFilters?: PipelineFilterValues;
  readonly pipelineCategory?: string | null;
  readonly installedExpanded?: boolean;
  readonly keepInstalledVisible?: boolean;
  readonly installedStatusFilter?: InstalledStatusFilterValue;
  readonly installedStatusStates?: InstalledEntryStatusStates;
  readonly installedStatusSnapshot?: InstalledStatusMembership;
  readonly suggestedNames?: readonly string[];
  readonly agentsAvailable?: boolean;
  readonly projectTemplatesAvailable?: boolean;
  readonly mcpSharedEntryIds?: ReadonlySet<string>;
  readonly discoveryFilters?: CustomizeDiscoveryFilters;
  readonly sharedWithMeOnly?: boolean;
  readonly defaultHarness?: CustomizeDefaultHarness;
}

export interface CustomizeTabModel {
  readonly sections: readonly CustomizeSectionModel[];
  readonly resultCount: number;
  readonly searchActive: boolean;
  readonly batchableUpdates: readonly UnifiedPluginEntry[];
  readonly showUpdateAll: boolean;
  readonly updateEntryIds: readonly string[];
  readonly skillMatches: ReadonlyMap<string, CustomizeSkillMatch>;
}

export function customizeTabHasInstalledStatuses(
  tab: MarketplaceTypeTabId,
): boolean {
  switch (tab) {
    case 'all':
    case 'plugin':
    case 'app':
    case 'skill':
    case 'collection':
      return true;
    case 'workflow':
    case 'agent':
    case 'sources':
    case 'blueprint':
      return false;
  }
}

function customizeTabUpdateKinds(
  tab: MarketplaceTypeTabId,
): readonly CustomizeUpdateKind[] {
  switch (tab) {
    case 'all':
      return ['skill', 'automation', 'collection'];
    case 'skill':
      return ['skill'];
    case 'collection':
      return ['collection'];
    case 'plugin':
    case 'app':
    case 'workflow':
    case 'agent':
    case 'sources':
    case 'blueprint':
      return [];
  }
}

export function customizeTabOffersUpdateFilter(
  tab: MarketplaceTypeTabId,
  supportedUpdateKinds: readonly CustomizeUpdateKind[] | undefined,
): boolean {
  return (
    customizeTabHasInstalledStatuses(tab) &&
    customizeTabUpdateKinds(tab).some((kind) =>
      supportedUpdateKinds?.includes(kind),
    )
  );
}

export function effectiveInstalledStatusFilter(
  tab: MarketplaceTypeTabId,
  filter: InstalledStatusFilterValue | undefined,
  supportedUpdateKinds: readonly CustomizeUpdateKind[] | undefined,
): InstalledStatusFilterValue | undefined {
  if (filter === undefined || !customizeTabHasInstalledStatuses(tab))
    return undefined;
  if (
    filter === 'update-available' &&
    !customizeTabOffersUpdateFilter(tab, supportedUpdateKinds)
  )
    return undefined;
  return filter;
}

function surfacedUpdate(
  entry: UnifiedPluginEntry,
  supportedUpdateKinds: readonly CustomizeUpdateKind[] | undefined,
): boolean {
  return (
    entry.updateAvailable === true &&
    ((entry.kind === 'skill' &&
      entry.ref.type === 'skill' &&
      !entry.builtIn &&
      !entry.custom &&
      supportedUpdateKinds?.includes('skill') === true) ||
      (entry.kind === 'automation' &&
        entry.ref.type === 'automation' &&
        supportedUpdateKinds?.includes('automation') === true) ||
      (entry.kind === 'collection' &&
        entry.ref.type === 'local-collection' &&
        supportedUpdateKinds?.includes('collection') === true))
  );
}

export function entryHasUpdate(
  entry: UnifiedPluginEntry,
  supportedUpdateKinds: readonly CustomizeUpdateKind[] | undefined,
): boolean {
  return (
    surfacedUpdate(entry, supportedUpdateKinds) ||
    entry.shareUpdateAvailable === true
  );
}

export type InstalledStatusMembership = Readonly<Record<string, boolean>>;

export interface InstalledStatusSnapshot {
  readonly key: string;
  readonly scope: string;
  readonly members: InstalledStatusMembership;
}

export const NO_INSTALLED_STATUS_MEMBERS: InstalledStatusMembership =
  Object.freeze({});

export const EMPTY_INSTALLED_STATUS_SNAPSHOT: InstalledStatusSnapshot = {
  key: '',
  scope: '',
  members: NO_INSTALLED_STATUS_MEMBERS,
};

export function installedStatusEntryId(
  entry: Pick<UnifiedPluginEntry, 'id' | 'installedEntryId'>,
): string {
  return entry.installedEntryId ?? entry.id;
}

function installedStatusState(
  entry: UnifiedPluginEntry,
  states: InstalledEntryStatusStates | undefined,
): InstalledEntryStatusState | undefined {
  return (
    states?.[statusEntryIdOf(entry)] ??
    (followsItsPlugin(entry) ? undefined : states?.[entry.id])
  );
}

function followsItsPlugin(
  entry: UnifiedPluginEntry,
): entry is UnifiedPluginEntry & { bundledBy: { entryId: string } } {
  return isBundledSkill(entry) || isPluginServerResult(entry);
}

export function statusEntryIdOf(entry: UnifiedPluginEntry): string {
  return followsItsPlugin(entry)
    ? entry.bundledBy.entryId
    : installedStatusEntryId(entry);
}

export function installedStatusMatches(
  entry: UnifiedPluginEntry,
  filter: InstalledStatusFilterValue,
  state: InstalledEntryStatusState | undefined,
  supportedUpdateKinds: readonly CustomizeUpdateKind[] | undefined,
): boolean {
  if (filter === 'update-available')
    return entryHasUpdate(entry, supportedUpdateKinds);
  if (state?.kind === 'ready')
    return (
      state.item.status === filter ||
      (filter === 'active' && state.item.status === null)
    );
  if (state?.kind === 'fixed') return state.status === filter;
  if (state?.kind === 'read-only') return false;
  if (state === undefined && alwaysAvailableReason(entry) !== undefined)
    return filter === 'available';
  return (
    state !== undefined ||
    followsItsPlugin(entry) ||
    entryHasInstalledStatus(entry)
  );
}

function installedStatusMember(
  entry: UnifiedPluginEntry,
  filter: InstalledStatusFilterValue,
  states: InstalledEntryStatusStates | undefined,
  snapshot: InstalledStatusMembership | undefined,
  supportedUpdateKinds: readonly CustomizeUpdateKind[] | undefined,
): boolean {
  const state = installedStatusState(entry, states);
  if (filter === 'update-available')
    return (
      snapshot?.[installedStatusEntryId(entry)] === true ||
      installedStatusMatches(entry, filter, state, supportedUpdateKinds)
    );
  const pinned =
    state?.kind === 'fixed' || state?.kind === 'read-only'
      ? undefined
      : snapshot?.[installedStatusEntryId(entry)];
  return (
    pinned ?? installedStatusMatches(entry, filter, state, supportedUpdateKinds)
  );
}

export function extendInstalledStatusSnapshot(
  snapshot: InstalledStatusMembership,
  filter: InstalledStatusFilterValue,
  entries: readonly UnifiedPluginEntry[],
  states: InstalledEntryStatusStates | undefined,
  supportedUpdateKinds: readonly CustomizeUpdateKind[] | undefined,
): InstalledStatusMembership {
  let next: Record<string, boolean> | undefined;
  for (const entry of entries) {
    const key = installedStatusEntryId(entry);
    const state = installedStatusState(entry, states);
    if (filter === 'update-available') {
      if (
        (next ?? snapshot)[key] === true ||
        !installedStatusMatches(entry, filter, state, supportedUpdateKinds)
      )
        continue;
      next ??= { ...snapshot };
      next[key] = true;
      continue;
    }
    if (state?.kind !== 'ready' || key in (next ?? snapshot)) continue;
    next ??= { ...snapshot };
    next[key] = installedStatusMatches(
      entry,
      filter,
      state,
      supportedUpdateKinds,
    );
  }
  return next ?? snapshot;
}

function unique(entries: readonly UnifiedPluginEntry[]): UnifiedPluginEntry[] {
  return [...new Map(entries.map((entry) => [entry.id, entry])).values()];
}

function pluginServerResults(
  entries: readonly UnifiedPluginEntry[],
): UnifiedPluginEntry[] {
  const listed = new Map(
    entries
      .filter((entry) => entry.kind === 'app')
      .map((entry) => [entry.id, entry]),
  );
  const results: UnifiedPluginEntry[] = [];
  for (const plugin of entries) {
    if (plugin.kind !== 'plugin') continue;
    const emitted = new Set<string>();
    for (const server of plugin.bundledServers ?? []) {
      if (emitted.has(server.key)) continue;
      emitted.add(server.key);
      const represented =
        server.entryId === undefined ? undefined : listed.get(server.entryId);
      const provider = represented?.bundledBy ?? represented?.installedVia;
      if (
        represented !== undefined &&
        (provider === undefined || provider.entryId === plugin.id)
      )
        continue;
      results.push({
        id: `plugin-server:${encodeURIComponent(plugin.id)}:${encodeURIComponent(server.key)}`,
        kind: 'app',
        origin: plugin.origin,
        name: server.name,
        description: '',
        logoUrl: plugin.logoUrl,
        bundledLogo: plugin.bundledLogo,
        brandMark: plugin.brandMark,
        categories: [],
        authorName: plugin.authorName,
        typeLabel: 'MCP server',
        sourceLabel: plugin.sourceLabel,
        ownershipLabel: plugin.ownershipLabel,
        availabilityLabel: plugin.availabilityLabel,
        components: { skills: 0, mcpServers: 0, commands: 0, agents: 0 },
        providerSupport: plugin.providerSupport,
        state: plugin.state === 'available' ? 'available' : 'installed',
        recommended: false,
        bundledBy: { entryId: plugin.id, name: plugin.name },
        pluginServerResult: true,
        ref: plugin.ref,
      });
    }
  }
  return results;
}

const BROWSE_TITLES: Record<MarketplaceCatalogTabId, string> = {
  all: 'Browse',
  plugin: 'Browse plugins',
  app: 'Browse MCP servers',
  skill: 'Browse skills',
  workflow: 'Browse workflows',
  collection: 'Shared with you',
  agent: 'Shared with you',
  blueprint: 'Browse project templates',
};

export const INSTALLED_FOOTNOTES: Partial<
  Record<MarketplaceCatalogTabId, string>
> = {
  app: "Servers that come with a plugin are listed on the plugin's page.",
  workflow: WORKFLOW_INSTALLED_FOOTNOTE,
  collection:
    'Adding a collection adds everything in it. Removing it keeps what you already use.',
};

function isInstalled(entry: UnifiedPluginEntry): boolean {
  return entry.state === 'installed' || entry.state === 'needs-auth';
}

function allBrowseGroups(
  entries: UnifiedPluginEntry[],
  searchActive: boolean,
  suggestedNames?: readonly string[],
): CustomizeBrowseGroup[] {
  const plugins = entries.filter(
    (entry) => entry.kind === 'plugin' || entry.kind === 'app',
  );
  const otherGroups: CustomizeBrowseGroup[] = [
    {
      id: 'shared-plugins',
      title: 'Shared plugins',
      entries: plugins.filter((entry) => entry.origin === 'shared'),
    },
    {
      id: 'skills',
      title: 'Skills',
      entries: entries.filter((entry) => entry.kind === 'skill'),
    },
    {
      id: 'workflows',
      title: 'Workflows',
      entries: entries.filter(
        (entry) => entry.kind === 'pipeline' || entry.kind === 'automation',
      ),
    },
    {
      id: 'collections',
      title: 'Collections',
      entries: entries.filter((entry) => entry.kind === 'collection'),
    },
    {
      id: 'agents',
      title: MODEL_PRESET_LABEL_PLURAL,
      entries: entries.filter((entry) => entry.kind === 'agent'),
    },
    {
      id: 'project-templates',
      title: 'Project templates',
      entries: entries.filter((entry) => entry.kind === 'blueprint'),
    },
  ];
  if (searchActive) {
    return [
      {
        id: 'plugins-and-mcp',
        title: 'Plugins and MCP servers',
        entries: groupMarketplaceListings(plugins),
      },
      ...otherGroups.slice(1),
    ].filter((group) => group.entries.length > 0);
  }
  const curated = buildMarketplaceBrowseGroups(
    searchUnifiedEntries(
      plugins.filter((entry) => entry.origin !== 'shared'),
      '',
      null,
    ),
    { suggestedNames },
  ).map((group) => ({
    ...group,
    previewLimit: MARKETPLACE_BROWSE_SECTION_LIMIT,
  }));
  return [...curated, ...otherGroups].filter(
    (group) => group.entries.length > 0,
  );
}

export function customizeFoldsSingleKeyPlugins(input: {
  readonly discovery: boolean;
  readonly tab: MarketplaceTypeTabId;
  readonly query?: string;
}): boolean {
  if (!input.discovery) return true;
  if (input.tab === 'app') return false;
  return !(input.tab === 'all' && (input.query?.trim() ?? '') !== '');
}

export function customizeEntryHasAnyStatus(
  entry: UnifiedPluginEntry,
  statuses: readonly InstalledItemStatus[],
  states: InstalledEntryStatusStates | undefined,
): boolean {
  if (organizationLocksStatus(entry)) return statuses.includes('active');
  return statuses.some((status) =>
    installedStatusMember(entry, status, states, undefined, undefined),
  );
}

export function buildCustomizeTabModel(
  input: CustomizeTabModelInput,
): CustomizeTabModel {
  const query = input.query?.trim() ?? '';
  const searchActive = query !== '';
  const keepPluginProvided = searchActive && input.tab === 'app';
  const discoveryFilters = input.discoveryFilters;
  const discovery = discoveryFilters !== undefined;
  const splitSearchResults = discovery && searchActive && input.tab === 'all';
  const splitMcpCopies =
    splitSearchResults || (discovery && input.tab === 'app');
  const hasUpdate = (entry: UnifiedPluginEntry): boolean =>
    entryHasUpdate(entry, input.supportedUpdateKinds);
  const statusFilter = effectiveInstalledStatusFilter(
    input.tab,
    input.installedStatusFilter,
    input.supportedUpdateKinds,
  );
  const matchesStatus = (entry: UnifiedPluginEntry): boolean =>
    statusFilter === undefined ||
    installedStatusMember(
      entry,
      statusFilter,
      input.installedStatusStates,
      input.installedStatusSnapshot,
      input.supportedUpdateKinds,
    );
  const discoveryStatusOnly =
    splitSearchResults && discoveryFilters.status !== 'any'
      ? {
          ...DEFAULT_CUSTOMIZE_DISCOVERY_FILTERS,
          status: discoveryFilters.status,
        }
      : undefined;
  const tabInputEntries =
    input.tab === 'all' && !customizeTabListsWorkflows(input.tab, discovery)
      ? input.entries.filter(
          (entry) => !marketplaceEntryInTab(entry, 'workflow'),
        )
      : input.entries;
  const searchEntries = splitSearchResults
    ? tabInputEntries.flatMap((entry): UnifiedPluginEntry[] =>
        entry.marketplaceListings?.length
          ? entry.marketplaceListings.map((listing) => ({
              ...listing,
              marketplaceListings: undefined,
              marketplaceProviders: undefined,
            }))
          : [entry],
      )
    : tabInputEntries;
  const projectedCandidates = unique(
    discovery
      ? searchEntries.map((entry) =>
          customizeDiscoveryIdentity(
            splitMcpCopies &&
              entry.ref.type === 'curated-mcp' &&
              entry.installedVia !== undefined
              ? { ...entry, installedVia: undefined }
              : entry,
          ),
        )
      : searchEntries,
  );
  const typedMatchTier = (entry: UnifiedPluginEntry): number => {
    const suffix =
      entry.kind === 'plugin'
        ? 'plugin'
        : entry.kind === 'app'
          ? 'mcp'
          : undefined;
    if (!suffix || !query.toLowerCase().endsWith(` ${suffix}`)) return 7;
    const name = query.slice(0, -(suffix.length + 1));
    const tier = customizeMatchTier(entry, name);
    return tier <= 2 ? tier : 7;
  };
  const allSearchFilters = splitSearchResults
    ? customizeDiscoveryFiltersForTab(discoveryFilters, input.tab)
    : undefined;
  const catalogMcps =
    allSearchFilters === undefined
      ? []
      : projectedCandidates.filter(
          (entry) =>
            entry.ref.type === 'curated-mcp' &&
            entry.integrationKey !== undefined &&
            customizeDiscoveryEntryMatches(
              entry,
              allSearchFilters,
              marketplaceEntryIsInstalled(entry, input.installedStatusStates),
              hasUpdate(entry),
            ),
        );
  const catalogQueryMatches = new Set(
    marketplaceResultEntries(searchUnifiedEntries(catalogMcps, query, null))
      .map(({ id }) => id)
      .concat(input.searchMatchedEntryIds ?? []),
  );
  const catalogMcpKeys = new Set(
    catalogMcps.flatMap((entry) =>
      entry.integrationKey !== undefined &&
      (catalogQueryMatches.has(entry.id) || typedMatchTier(entry) < 7)
        ? [entry.integrationKey]
        : [],
    ),
  );
  const candidates =
    splitSearchResults && discoveryFilters.status === 'any'
      ? projectedCandidates.filter(
          (entry) =>
            entry.ref.type !== 'provider-connector' ||
            entry.integrationKey === undefined ||
            !catalogMcpKeys.has(entry.integrationKey),
        )
      : projectedCandidates;
  const pluginIntegrationKeys = new Set(
    candidates.flatMap((entry) =>
      entry.kind === 'plugin' && entry.integrationKey !== undefined
        ? [entry.integrationKey]
        : [],
    ),
  );
  const searchedOnItsOwn = (entry: UnifiedPluginEntry): boolean =>
    keepPluginProvided &&
    (entry.integrationKey === undefined ||
      !pluginIntegrationKeys.has(entry.integrationKey));
  const pluginIds = new Set(
    candidates.flatMap((entry) => (entry.kind === 'plugin' ? [entry.id] : [])),
  );
  const behindPlugin =
    splitMcpCopies && input.tab === 'app'
      ? candidates.filter(
          (entry) =>
            entry.kind === 'app' &&
            listedAsItsPlugin(entry) &&
            entry.bundledBy !== undefined &&
            pluginIds.has(entry.bundledBy.entryId) &&
            !searchedOnItsOwn(entry),
        )
      : [];
  const behindPluginOf = (
    copies: readonly UnifiedPluginEntry[],
  ): UnifiedPluginEntry[] =>
    behindPlugin.filter((server) =>
      copies.some(
        (copy) =>
          copy.kind === 'plugin' && copy.id === server.bundledBy?.entryId,
      ),
    );
  const matchingCopies = splitSearchResults
    ? candidates.filter((entry) => {
        if (entry.kind !== 'app') return true;
        if (listedAsItsPlugin(entry)) return false;
        if (!statusFilter && !discoveryStatusOnly) return true;
        const installed = marketplaceEntryIsInstalled(
          entry,
          input.installedStatusStates,
        );
        return (
          (!statusFilter || (installed && matchesStatus(entry))) &&
          (!discoveryStatusOnly ||
            customizeDiscoveryEntryMatches(
              entry,
              discoveryStatusOnly,
              installed,
              hasUpdate(entry),
            ))
        );
      })
    : splitMcpCopies
      ? candidates.filter(
          (entry) =>
            entry.kind !== 'app' ||
            !listedAsItsPlugin(entry) ||
            searchedOnItsOwn(entry),
        )
      : candidates;
  const mergedRows = discovery
    ? mergeCustomizeIntegrations(
        matchingCopies,
        input.defaultHarness ?? DEFAULT_CUSTOMIZE_HARNESS,
        input.installedStatusStates,
        splitMcpCopies,
        discovery && input.tab === 'app',
        splitSearchResults,
      )
    : undefined;
  const integrationRows =
    mergedRows && behindPlugin.length > 0
      ? {
          ...mergedRows,
          rows: mergedRows.rows.map((row) => {
            const servers = behindPluginOf(
              mergedRows.membersOf.get(row.id) ?? [row],
            ).flatMap((server) =>
              server.harnessInstalls !== undefined &&
              marketplaceEntryIsInstalled(server, input.installedStatusStates)
                ? [server.harnessInstalls]
                : [],
            );
            const harnessInstalls = mergeEntryHarnessInstalls([
              ...(row.harnessInstalls !== undefined
                ? [row.harnessInstalls]
                : []),
              ...servers,
            ]);
            return servers.length > 0 && harnessInstalls !== undefined
              ? { ...row, harnessInstalls }
              : row;
          }),
        }
      : mergedRows;
  const skillAliases = new Map<string, UnifiedPluginEntry[]>();
  if (splitSearchResults) {
    const standaloneSkillIds = new Set(
      candidates
        .filter((entry) => entry.ref.type === 'skill')
        .map(({ id }) => id),
    );
    for (const entry of candidates) {
      const installId = entry.installedEntryId;
      if (
        entry.ref.type !== 'shared-skill' ||
        !installId ||
        !standaloneSkillIds.has(installId)
      )
        continue;
      const aliases = skillAliases.get(installId);
      if (aliases) aliases.push(entry);
      else skillAliases.set(installId, [entry]);
    }
  }
  const foldedSkillIds = new Set(
    [...skillAliases.values()].flatMap((aliases) =>
      aliases.map(({ id }) => id),
    ),
  );
  const rowCandidates = (integrationRows?.rows ?? candidates).filter(
    (entry) => !foldedSkillIds.has(entry.id),
  );
  const membersOf = (
    entry: UnifiedPluginEntry,
  ): readonly UnifiedPluginEntry[] => {
    const aliases = skillAliases.get(entry.id);
    return aliases
      ? [entry, ...aliases]
      : (integrationRows?.membersOf.get(entry.id) ?? [entry]);
  };
  const bundledSkillNames = new Map<string, string[]>();
  for (const entry of candidates) {
    if (!isBundledSkill(entry)) continue;
    const names = bundledSkillNames.get(entry.bundledBy.entryId) ?? [];
    names.push(entry.name);
    bundledSkillNames.set(entry.bundledBy.entryId, names);
  }
  const copySkillNames = (entry: UnifiedPluginEntry): readonly string[] => [
    ...(bundledSkillNames.get(entry.id) ?? []),
    ...(entry.bundledSkillNames ?? []),
    ...(entry.marketplaceListings ?? []).flatMap((listing) =>
      listing.id === entry.id
        ? []
        : [
            ...(bundledSkillNames.get(listing.id) ?? []),
            ...(listing.bundledSkillNames ?? []),
          ],
    ),
  ];
  const skillNamesOf = (entry: UnifiedPluginEntry): readonly string[] => [
    ...new Set(membersOf(entry).flatMap(copySkillNames)),
  ];
  const standsForPlugin = (entry: UnifiedPluginEntry): boolean =>
    membersOf(entry).some(
      (copy) =>
        copy.kind === 'plugin' || copy.integration?.plugin !== undefined,
    );
  const skillMatchOf = (
    entry: UnifiedPluginEntry,
  ): CustomizeSkillMatch | undefined =>
    discovery && searchActive && standsForPlugin(entry)
      ? customizeSkillMatch(skillNamesOf(entry), query)
      : undefined;
  const bundledServerNamesOf = (entry: UnifiedPluginEntry): readonly string[] =>
    membersOf(entry).flatMap((copy) =>
      copy.kind === 'plugin'
        ? (copy.bundledServers ?? []).map((server) => server.name)
        : [],
    );
  const includesServer = (entry: UnifiedPluginEntry): boolean =>
    membersOf(entry).some(
      (copy) =>
        copy.kind === 'plugin' &&
        ((copy.bundledServers?.length ?? 0) > 0 ||
          copy.components.mcpServers > 0),
    );
  const serverMatchOf = (entry: UnifiedPluginEntry): boolean =>
    discovery &&
    searchActive &&
    input.tab === 'app' &&
    customizeSkillMatch(bundledServerNamesOf(entry), query) !== undefined;
  const inTab = (entry: UnifiedPluginEntry): boolean =>
    membersOf(entry).some((copy) => marketplaceEntryInTab(copy, input.tab)) ||
    (discovery && input.tab === 'app' && includesServer(entry)) ||
    (discovery &&
      input.tab === 'skill' &&
      standsForPlugin(entry) &&
      (membersOf(entry).some((copy) => bundledSkillNames.has(copy.id)) ||
        skillMatchOf(entry) !== undefined));
  const sharedWithMeOnly = discovery && input.sharedWithMeOnly === true;
  const tabDiscoveryFilters =
    discoveryFilters &&
    customizeDiscoveryFiltersForTab(discoveryFilters, input.tab);
  const appliedDiscoveryFilters =
    tabDiscoveryFilters && sharedWithMeOnly
      ? { ...tabDiscoveryFilters, agents: true }
      : tabDiscoveryFilters;
  const sharedWithMeInstallIds = new Set(
    sharedWithMeOnly
      ? candidates.flatMap((entry) =>
          customizeEntrySharedWithViewer(entry) &&
          entry.installedEntryId !== undefined
            ? [entry.installedEntryId]
            : [],
        )
      : [],
  );
  const discoveryFilterMatches = (
    entry: UnifiedPluginEntry,
    filters: CustomizeDiscoveryFilters,
  ): boolean => {
    const installed = marketplaceEntryIsInstalled(
      entry,
      isBundledSkill(entry) ? undefined : input.installedStatusStates,
    );
    const members = membersOf(entry);
    const copies = [...members, ...behindPluginOf(members)];
    if (copies.length < 2)
      return customizeDiscoveryEntryMatches(
        entry,
        filters,
        installed,
        hasUpdate(entry),
      );
    return (
      customizeDiscoveryEntryMatches(
        entry,
        { ...filters, source: null, harnesses: [] },
        installed,
        hasUpdate(entry),
      ) &&
      copies.some((copy) =>
        customizeDiscoveryEntryMatches(
          copy,
          { ...filters, status: 'any' },
          installed,
        ),
      )
    );
  };
  const matchesDiscovery = (entry: UnifiedPluginEntry): boolean =>
    appliedDiscoveryFilters === undefined ||
    (discoveryFilterMatches(entry, appliedDiscoveryFilters) &&
      (!sharedWithMeOnly ||
        customizeEntrySharedWithViewer(entry) ||
        customizeEntryIsCopyOfSharedWithViewer(entry) ||
        sharedWithMeInstallIds.has(entry.id)));
  const tabEntries = (
    keepPluginProvided
      ? [
          ...rowCandidates,
          ...(discovery ? [] : pluginServerResults(candidates)),
        ]
      : rowCandidates
  ).filter(
    (entry) =>
      (keepPluginProvided || !listedAsItsPlugin(entry)) &&
      !(discovery && isBundledSkill(entry)) &&
      inTab(entry) &&
      (entry.kind !== 'agent' || input.agentsAvailable === true) &&
      (entry.kind !== 'blueprint' ||
        input.projectTemplatesAvailable === true) &&
      matchesDiscovery(entry),
  );
  const matchIds = (rows: UnifiedPluginEntry[]): Set<string> | null => {
    if (!searchActive) return null;
    const copies = rows.flatMap((row) => membersOf(row));
    const matched = new Set(
      marketplaceResultEntries(
        searchUnifiedEntries([...copies, ...behindPlugin], query, null),
      )
        .map((entry) => entry.id)
        .concat(input.searchMatchedEntryIds ?? []),
    );
    const ownersMatchedBehindPlugin = new Set(
      behindPlugin.flatMap((entry) =>
        matched.has(entry.id) && entry.bundledBy !== undefined
          ? [entry.bundledBy.entryId]
          : [],
      ),
    );
    return new Set(
      rows.flatMap((row) =>
        matched.has(row.id) ||
        membersOf(row).some(
          (copy) =>
            matched.has(copy.id) ||
            (splitSearchResults && typedMatchTier(copy) < 7) ||
            (copy.kind === 'plugin' && ownersMatchedBehindPlugin.has(copy.id)),
        ) ||
        skillMatchOf(row) !== undefined ||
        serverMatchOf(row)
          ? [row.id]
          : [],
      ),
    );
  };
  const matches = matchIds(tabEntries);
  const matchedGroups = new Set(
    matches === null || splitSearchResults
      ? []
      : tabEntries.flatMap((entry) =>
          entry.marketplaceGroup && matches.has(entry.id)
            ? [entry.marketplaceGroup]
            : [],
        ),
  );
  const entries = tabEntries.filter(
    (entry) =>
      matches === null ||
      matches.has(entry.id) ||
      (entry.marketplaceGroup !== undefined &&
        matchedGroups.has(entry.marketplaceGroup)),
  );
  const sections: CustomizeSectionModel[] = [];
  function section(
    id: CustomizeSectionId,
    title: string,
    rows: readonly UnifiedPluginEntry[],
    extras: Partial<CustomizeSectionModel> = {},
  ): void {
    sections.push({
      id,
      domId: `customize-section-${id}`,
      title,
      entries: discovery
        ? rows.map((row) =>
            row.marketplaceListings?.length
              ? withCopiesIdentity(row, row.marketplaceListings)
              : row,
          )
        : rows,
      count: rows.length,
      showEntryTypes: input.tab === 'all',
      ...extras,
    });
  }
  function canonicalInstallsOf(
    rows: readonly UnifiedPluginEntry[],
  ): Map<string, UnifiedPluginEntry> {
    const result = new Map<string, UnifiedPluginEntry>();
    for (const entry of rows) {
      if (
        entry.kind === 'blueprint' ||
        !marketplaceEntryIsInstalled(
          entry,
          isBundledSkill(entry) ? undefined : input.installedStatusStates,
        )
      )
        continue;
      const key = installedStatusEntryId(entry);
      if (!result.has(key) || entry.id === key) result.set(key, entry);
    }
    return result;
  }
  const canonicalInstalls = canonicalInstallsOf(entries);
  const allInstalled = [...canonicalInstalls.values()];
  const installedWorkflowFilters =
    discovery && input.tab === 'workflow' && input.pipelineFilters !== undefined
      ? input.pipelineFilters
      : undefined;
  const eligibleInstalled = allInstalled
    .filter(matchesStatus)
    .filter(
      (entry) =>
        installedWorkflowFilters === undefined ||
        entry.kind !== 'pipeline' ||
        pipelineMatchesFilters(entry, installedWorkflowFilters),
    );
  const groupedInstalled = splitSearchResults
    ? eligibleInstalled
    : groupMarketplaceListings(eligibleInstalled, entries);
  const needsAttention = (entry: UnifiedPluginEntry): boolean =>
    hasUpdate(entry) || customizeDiscoveryNeedsAttention(entry);
  const installed =
    !discovery || splitSearchResults
      ? groupedInstalled
      : searchActive
        ? rankCustomizeSearch(groupedInstalled, query, skillNamesOf, {
            keepOrder: true,
          })
        : [
            ...groupedInstalled.filter(needsAttention),
            ...groupedInstalled.filter((entry) => !needsAttention(entry)),
          ];
  const updates = installed.filter((entry) =>
    surfacedUpdate(entry, input.supportedUpdateKinds),
  );
  if (updates.length && !discovery) section('updates', 'Updates', updates);
  const notInstalledOnly =
    discovery && appliedDiscoveryFilters?.status === 'available';
  if (
    input.tab !== 'blueprint' &&
    !notInstalledOnly &&
    (installed.length ||
      input.installedInventory !== 'ready' ||
      input.keepInstalledVisible ||
      (input.tab === 'collection' && !searchActive) ||
      statusFilter)
  ) {
    const previewLimit =
      input.tab === 'all' && !searchActive && !input.installedExpanded
        ? CUSTOMIZE_INSTALLED_PREVIEW_LIMIT
        : undefined;
    const visibleInstalled =
      previewLimit === undefined ? installed : installed.slice(0, previewLimit);
    section(
      'installed',
      input.tab === 'collection' && !discovery
        ? 'Added'
        : input.tab === 'agent' && !discovery
          ? 'Your model presets'
          : 'Installed',
      installed,
      {
        inventoryState: input.installedInventory,
        ...(INSTALLED_FOOTNOTES[input.tab] &&
        !(discovery && input.tab === 'app')
          ? { footnote: INSTALLED_FOOTNOTES[input.tab] }
          : {}),
        ...(visibleInstalled.some(isBundledSkill)
          ? { installedFootnote: BUNDLED_SKILL_FOOTNOTE }
          : {}),
        ...(previewLimit !== undefined ? { previewLimit } : {}),
      },
    );
  }
  const ownedByViewer = (entry: UnifiedPluginEntry): boolean =>
    entry.origin === 'shared' &&
    entry.isShared !== false &&
    entry.ownedByViewer === true;
  const mcpOwned = (): UnifiedPluginEntry[] => {
    const eligible = candidates.filter(
      (entry) =>
        entry.kind === 'plugin' &&
        ownedByViewer(entry) &&
        input.mcpSharedEntryIds?.has(entry.id) === true &&
        matchesDiscovery(entry),
    );
    const shareMatches = matchIds(eligible);
    return eligible.filter(
      (entry) =>
        (shareMatches === null || shareMatches.has(entry.id)) &&
        matchesStatus(entry),
    );
  };
  const owned =
    !input.ownershipAvailable || discovery
      ? []
      : input.tab === 'app'
        ? mcpOwned()
        : entries.filter(
            (entry) =>
              ownedByViewer(entry) &&
              entry.kind !== 'app' &&
              matchesStatus(entry),
          );
  if (owned.length)
    section(
      'shared-by-me',
      'Shared by me',
      owned,
      input.tab === 'app' ? { showEntryTypes: true } : {},
    );
  if (!statusFilter) {
    const filters = input.pipelineFilters ?? DEFAULT_PIPELINE_FILTERS;
    const category = input.pipelineCategory?.trim().toLowerCase();
    const installedKeys = searchActive
      ? canonicalInstallsOf(tabEntries)
      : canonicalInstalls;
    const installedCollectionShares = entries.filter(
      (entry) =>
        !discovery &&
        entry.ref.type === 'shared-collection' &&
        entry.origin === 'shared' &&
        isInstalled(entry) &&
        !(input.ownershipAvailable && ownedByViewer(entry)),
    );
    const browse = marketplaceBrowseEntries(
      entries,
      new Set(installedKeys.keys()),
      undefined,
      { keepPluginProvided },
    )
      .concat(installedCollectionShares)
      .filter(
        (entry) =>
          !isBundledSkill(entry) &&
          ['curated', 'marketplace', 'shared'].includes(entry.origin) &&
          (entry.origin !== 'shared' || entry.isShared !== false) &&
          (entry.kind !== 'pipeline' ||
            (pipelineMatchesFilters(entry, filters) &&
              (!category ||
                entry.categories.some(
                  (value) => value.toLowerCase() === category,
                )))),
      );
    const allGroups =
      input.tab === 'all' && !splitSearchResults
        ? allBrowseGroups(browse, searchActive, input.suggestedNames)
        : undefined;
    const groups = discovery ? undefined : allGroups;
    const browseOrder = allGroups
      ? unique(allGroups.flatMap((group) => group.entries))
      : splitSearchResults
        ? browse
        : groupMarketplaceListings(browse);
    const browseEntries =
      discovery && searchActive && !splitSearchResults
        ? rankCustomizeByRelevance(browseOrder, query, skillNamesOf)
        : browseOrder;
    if (
      browseEntries.length ||
      (input.tab === 'workflow' &&
        (searchActive || pipelineFiltersActive(filters) || !!category))
    ) {
      section(
        'browse',
        discovery ? 'Browse' : BROWSE_TITLES[input.tab],
        browseEntries,
        {
          ...(groups ? { groups } : {}),
          ...(!browseEntries.length
            ? { emptyReason: searchActive ? 'search' : 'pipeline-filters' }
            : {}),
        },
      );
    }
  }
  const batchableUpdates = updates.filter((entry) => entry.kind === 'skill');
  if (splitSearchResults) {
    const browse = sections.find((item) => item.id === 'browse');
    const installedSection = sections.find((item) => item.id === 'installed');
    const results = (installedSection?.entries ?? [])
      .concat(browse?.entries ?? [])
      .map((entry) => ({
        entry,
        tier: Math.min(
          ...membersOf(entry).map((copy) =>
            Math.min(
              customizeMatchTier(copy, query, copySkillNames(copy)),
              typedMatchTier(copy),
            ),
          ),
        ),
      }))
      .sort(
        (a, b) =>
          a.tier - b.tier ||
          Number(b.entry.accountProxyMcp === true) -
            Number(a.entry.accountProxyMcp === true) ||
          Number(b.entry.recommended) - Number(a.entry.recommended),
      )
      .map(({ entry }) => entry);
    sections.length = 0;
    if (results.length > 0)
      section('results', 'Search results', results, {
        installedResultIds: new Set(
          installedSection?.entries.map(({ id }) => id),
        ),
      });
    if (installedSection && installedSection.inventoryState !== 'ready')
      sections.push({ ...installedSection, entries: [], count: 0 });
  }
  if (discovery) {
    const companyMarked = (entry: UnifiedPluginEntry): boolean =>
      entry.ref.type === 'curated-mcp' &&
      entry.curatedManagedConnection === true;
    sections.forEach((item, index) => {
      const preferred = item.entries.filter(companyMarked);
      if (preferred.length === 0) return;
      sections[index] = {
        ...item,
        entries: preferred.concat(
          item.entries.filter((entry) => !companyMarked(entry)),
        ),
      };
    });
  }
  const skillMatches = new Map<string, CustomizeSkillMatch>();
  for (const row of sections.flatMap((section) => section.entries)) {
    const match = skillMatchOf(row);
    const hint = match && customizeSkillMatchHint(row, match, query);
    if (hint) skillMatches.set(row.id, hint);
  }
  return {
    sections,
    resultCount: new Set(
      sections.flatMap((section) =>
        section.entries.map(installedStatusEntryId),
      ),
    ).size,
    searchActive,
    batchableUpdates,
    showUpdateAll: batchableUpdates.length > 1,
    updateEntryIds: updates.map((entry) => entry.id),
    skillMatches,
  };
}
