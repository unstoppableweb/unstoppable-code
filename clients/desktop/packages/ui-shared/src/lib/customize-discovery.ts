import type { UnifiedPluginEntry } from './unified-plugin-entry';
import {
  MARKETPLACE_TYPE_TABS,
  type MarketplaceTypeTab,
  type MarketplaceTypeTabId,
} from './marketplace-type-tabs';

export type CustomizeDiscoveryTabId =
  | 'all'
  | 'plugin'
  | 'app'
  | 'skill'
  | 'agent'
  | 'workflow';

const DISCOVERY_TAB_IDS: readonly CustomizeDiscoveryTabId[] = [
  'all',
  'plugin',
  'app',
  'skill',
  'agent',
  'workflow',
];

export function isCustomizeDiscoveryTab(
  tab: MarketplaceTypeTabId,
): tab is CustomizeDiscoveryTabId {
  return DISCOVERY_TAB_IDS.some((candidate) => candidate === tab);
}

export const CUSTOMIZE_DISCOVERY_TABS: readonly MarketplaceTypeTab[] =
  DISCOVERY_TAB_IDS.flatMap((id) => {
    const tab = MARKETPLACE_TYPE_TABS.find((candidate) => candidate.id === id);
    return tab ? [tab] : [];
  });

export function customizeDiscoveryTabs(
  agentsAvailable: boolean,
): readonly MarketplaceTypeTab[] {
  return agentsAvailable
    ? CUSTOMIZE_DISCOVERY_TABS
    : CUSTOMIZE_DISCOVERY_TABS.filter((tab) => tab.id !== 'agent');
}

export function customizeTabListsWorkflows(
  tab: MarketplaceTypeTabId,
  discoveryEnabled: boolean,
): boolean {
  return tab === 'workflow' || (tab === 'all' && !discoveryEnabled);
}

export type CustomizeDiscoveryStatus =
  | 'any'
  | 'installed'
  | 'available'
  | 'attention';

export type CustomizeDiscoveryHarness =
  | 'claude'
  | 'codex'
  | 'cursor'
  | 'copilot'
  | 'opencode';

export const CUSTOMIZE_DISCOVERY_HARNESS_OPTIONS: readonly {
  readonly value: CustomizeDiscoveryHarness;
  readonly label: string;
}[] = [
  { value: 'claude', label: 'Claude Code' },
  { value: 'codex', label: 'Codex' },
  { value: 'cursor', label: 'Cursor' },
  { value: 'copilot', label: 'Copilot' },
  { value: 'opencode', label: 'OpenCode' },
];

export type CustomizeDefaultHarness = 'claude' | 'codex';

export const DEFAULT_CUSTOMIZE_HARNESS: CustomizeDefaultHarness = 'claude';

export function customizeIntegrationInstalledLabel(
  entry: Pick<UnifiedPluginEntry, 'integrationCopies'>,
): { readonly label: string; readonly moreLabel?: string } | undefined {
  const installed = entry.integrationCopies?.installed;
  if (installed === undefined) return undefined;
  const harness = CUSTOMIZE_DISCOVERY_HARNESS_OPTIONS.find(
    (option) => option.value === installed.harness,
  )?.label;
  return {
    label: harness ? `Installed for ${harness}` : 'Installed',
    ...(installed.moreCount > 0
      ? { moreLabel: `+${installed.moreCount} more` }
      : {}),
  };
}

export function customizeHarnessLabel(harness: string): string {
  return (
    CUSTOMIZE_DISCOVERY_HARNESS_OPTIONS.find(
      (option) => option.value === harness,
    )?.label ?? harness
  );
}

export function customizeHarnessRetryLabel(harness: string): string {
  return `Try again for ${customizeHarnessLabel(harness)}`;
}

export interface CustomizeHarnessInstallWarning {
  readonly label: string;
  readonly instruction?: string;
  readonly blockedDetail: string;
}

export function customizeHarnessInstallWarning(
  failures: readonly {
    readonly harness: string;
    readonly reason: string;
    readonly outsideChange?: 'changed' | 'removed';
  }[],
  canRetry: boolean,
): CustomizeHarnessInstallWarning | undefined {
  if (failures.length === 0) return undefined;
  const names = failures.map((failure) =>
    customizeHarnessLabel(failure.harness),
  );
  const list =
    names.length === 1
      ? names[0]
      : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
  const blockedDetail = failures
    .map((failure) =>
      failures.length === 1
        ? failure.reason
        : `${customizeHarnessLabel(failure.harness)}: ${failure.reason}`,
    )
    .map((reason) => (/[.!?]$/.test(reason) ? reason : `${reason}.`))
    .join(' ');
  const outside = failures.every(
    (failure) => failure.outsideChange !== undefined,
  );
  return {
    label: outside
      ? `Changed outside the app for ${list}`
      : `Couldn't install for ${list}`,
    ...(canRetry
      ? {
          instruction: `Select ${failures.length === 1 ? customizeHarnessRetryLabel(failures[0].harness) : 'Try again'} in the row menu.`,
        }
      : {}),
    blockedDetail,
  };
}

export interface CustomizeDiscoveryFilters {
  readonly status: CustomizeDiscoveryStatus;
  readonly collections: boolean;
  readonly agents: boolean;
  readonly source: string | null;
  readonly harnesses: readonly CustomizeDiscoveryHarness[];
}

export const DEFAULT_CUSTOMIZE_DISCOVERY_FILTERS: CustomizeDiscoveryFilters =
  Object.freeze({
    status: 'any',
    collections: false,
    agents: false,
    source: null,
    harnesses: Object.freeze([]),
  });

export function customizeDiscoveryFilterCount(
  filters: CustomizeDiscoveryFilters,
): number {
  return (
    (filters.status !== 'any' ? 1 : 0) +
    (filters.collections ? 1 : 0) +
    (filters.source !== null ? 1 : 0) +
    (filters.harnesses.length > 0 ? 1 : 0)
  );
}

export function customizeDiscoveryFiltersForTab(
  filters: CustomizeDiscoveryFilters,
  tab: string,
): CustomizeDiscoveryFilters {
  const withAgents = tab === 'agent' ? { ...filters, agents: true } : filters;
  const withCollections =
    tab !== 'all' && withAgents.collections
      ? { ...withAgents, collections: false }
      : withAgents;
  return tab === 'workflow' && withCollections.source !== null
    ? { ...withCollections, source: null }
    : withCollections;
}

export interface CustomizeDiscoveryLanding {
  readonly tab: CustomizeDiscoveryTabId | 'sources';
  readonly filters?: Partial<CustomizeDiscoveryFilters>;
}

export function customizeDiscoveryLanding(
  tab: MarketplaceTypeTabId,
): CustomizeDiscoveryLanding {
  switch (tab) {
    case 'collection':
      return { tab: 'all', filters: { collections: true } };
    case 'agent':
      return { tab: 'all', filters: { agents: true } };
    case 'blueprint':
      return { tab: 'all' };
    case 'sources':
      return { tab: 'sources' };
    default:
      return { tab };
  }
}

export function customizeDiscoveryFiltersForLanding(
  current: CustomizeDiscoveryFilters,
  landing: CustomizeDiscoveryLanding,
): CustomizeDiscoveryFilters {
  return landing.filters ? { ...current, ...landing.filters } : current;
}

export function customizeDiscoveryNeedsAttention(
  entry: UnifiedPluginEntry,
): boolean {
  if (entry.state === 'needs-auth') return true;
  if ((entry.pendingSignIns ?? 0) > 0) return true;
  if ((entry.harnessInstalls?.failed.length ?? 0) > 0) return true;
  const connection = entry.aggregateConnection ?? entry.connection;
  return (
    connection !== undefined &&
    connection.disabled !== true &&
    (connection.status === 'auth_required' ||
      connection.status === 'unreachable')
  );
}

export const WORKS_WITH_LEVELS: ReadonlySet<string> = new Set([
  'native',
  'full',
  'partial',
]);

function publishedHarnesses(
  entry: Pick<UnifiedPluginEntry, 'providerSupport'>,
): ReadonlySet<CustomizeDiscoveryHarness> {
  const harnesses = new Set<CustomizeDiscoveryHarness>();
  if (entry.providerSupport.claude) harnesses.add('claude');
  if (entry.providerSupport.codex) harnesses.add('codex');
  return harnesses;
}

function listingWorksWith(
  entry: Pick<UnifiedPluginEntry, 'providerSupport' | 'harnessCompatibility'>,
): ReadonlySet<CustomizeDiscoveryHarness> {
  const compatibility = entry.harnessCompatibility?.harnesses;
  if (compatibility === undefined) return publishedHarnesses(entry);
  const harnesses = new Set<CustomizeDiscoveryHarness>();
  for (const { value } of CUSTOMIZE_DISCOVERY_HARNESS_OPTIONS) {
    const result = compatibility[value];
    if (result !== undefined && WORKS_WITH_LEVELS.has(result.level))
      harnesses.add(value);
  }
  return harnesses;
}

type WorksWithEntry = Pick<
  UnifiedPluginEntry,
  | 'providerSupport'
  | 'harnessCompatibility'
  | 'marketplaceListings'
  | 'chatGptAppStandIn'
>;

export function customizeWorksWithHarnesses(
  entry: WorksWithEntry,
): CustomizeDiscoveryHarness[] {
  const harnesses = new Set<CustomizeDiscoveryHarness>();
  for (const listing of [entry, ...(entry.marketplaceListings ?? [])])
    for (const harness of listingWorksWith(listing)) harnesses.add(harness);
  for (const harness of entry.chatGptAppStandIn?.harnesses ?? [])
    harnesses.add(harness);
  return CUSTOMIZE_DISCOVERY_HARNESS_OPTIONS.map(({ value }) => value).filter(
    (harness) => harnesses.has(harness),
  );
}

export const CUSTOMIZE_WORKS_WITH_CHIP_LIMIT = 3;

export function customizeWorksWithChips(entry: WorksWithEntry): {
  readonly shown: readonly CustomizeDiscoveryHarness[];
  readonly more: readonly CustomizeDiscoveryHarness[];
} {
  const harnesses = customizeWorksWithHarnesses(entry);
  return {
    shown: harnesses.slice(0, CUSTOMIZE_WORKS_WITH_CHIP_LIMIT),
    more: harnesses.slice(CUSTOMIZE_WORKS_WITH_CHIP_LIMIT),
  };
}

export function customizeWorksWithChipLabel(
  entry: Pick<UnifiedPluginEntry, 'chatGptAppStandIn'>,
  harness: CustomizeDiscoveryHarness,
  harnessName: string,
): string {
  const standIn = entry.chatGptAppStandIn;
  return standIn !== undefined && standIn.harnesses.includes(harness)
    ? `${harnessName}: uses the ${standIn.name} MCP server version`
    : `${harnessName}: works natively`;
}

export function customizeDiscoveryWorksWith(
  entry: UnifiedPluginEntry,
  harness: CustomizeDiscoveryHarness,
): boolean {
  return customizeWorksWithHarnesses(entry).includes(harness);
}

export function customizeDiscoveryEntryMatches(
  entry: UnifiedPluginEntry,
  filters: CustomizeDiscoveryFilters,
  installed: boolean,
  hasUpdate = false,
): boolean {
  if (filters.collections && entry.kind !== 'collection') return false;
  if (!installed && entry.kind === 'agent' && !filters.agents) return false;
  switch (filters.status) {
    case 'installed':
      if (!installed) return false;
      break;
    case 'available':
      if (installed) return false;
      break;
    case 'attention':
      if (!installed || !(hasUpdate || customizeDiscoveryNeedsAttention(entry)))
        return false;
      break;
    case 'any':
      break;
  }
  if (
    filters.source !== null &&
    !customizeEntryMarketplaceSources(entry).includes(filters.source)
  )
    return false;
  if (
    filters.harnesses.length > 0 &&
    !filters.harnesses.some((harness) =>
      customizeDiscoveryWorksWith(entry, harness),
    )
  )
    return false;
  return true;
}

export function customizeEntryMarketplaceSources(
  entry: Pick<UnifiedPluginEntry, 'marketplaceSourceName'> & {
    readonly marketplaceListings?: readonly Pick<
      UnifiedPluginEntry,
      'marketplaceSourceName'
    >[];
  },
): string[] {
  const names = new Set<string>();
  for (const listing of [entry, ...(entry.marketplaceListings ?? [])]) {
    const name = listing.marketplaceSourceName?.trim();
    if (name) names.add(name);
  }
  return [...names];
}

export function customizeDiscoverySourceOptions(
  entries: readonly UnifiedPluginEntry[],
): string[] {
  const labels = new Set<string>();
  for (const entry of entries)
    for (const name of customizeEntryMarketplaceSources(entry))
      labels.add(name);
  return [...labels].sort((left, right) =>
    left.localeCompare(right, undefined, { sensitivity: 'base' }),
  );
}

export function customizeEntrySharedWithViewer(
  entry: UnifiedPluginEntry,
): boolean {
  return (
    entry.origin === 'shared' &&
    entry.isShared !== false &&
    entry.ownedByViewer !== true
  );
}

export function customizeEntryIsCopyOfSharedWithViewer(
  entry: UnifiedPluginEntry,
): boolean {
  return (
    entry.origin !== 'shared' &&
    (entry.copyOfSharedWithViewer !== undefined ||
      entry.installedFrom !== undefined)
  );
}

export interface CustomizeSharedWithMeShare {
  readonly id: string;
  readonly sharedSince?: string;
}

export function customizeSharedWithMeShares(
  entries: readonly UnifiedPluginEntry[],
): CustomizeSharedWithMeShare[] {
  const shares = new Map<string, CustomizeSharedWithMeShare>();
  for (const entry of entries) {
    if (customizeEntrySharedWithViewer(entry)) {
      shares.set(entry.id, {
        id: entry.id,
        ...(entry.sharedSince !== undefined
          ? { sharedSince: entry.sharedSince }
          : {}),
      });
      continue;
    }
    const copy = entry.copyOfSharedWithViewer;
    if (copy !== undefined && entry.origin !== 'shared')
      shares.set(copy.shareEntryId, {
        id: copy.shareEntryId,
        sharedSince: copy.sharedSince,
      });
  }
  return [...shares.values()];
}

function sharedSinceMs(share: CustomizeSharedWithMeShare): number | undefined {
  if (share.sharedSince === undefined) return undefined;
  const value = Date.parse(share.sharedSince);
  return Number.isFinite(value) ? value : undefined;
}

export function customizeSharedWithMeNewCount(
  shares: readonly CustomizeSharedWithMeShare[],
  lastSeenMs: number | null,
): number {
  const seen = new Set<string>();
  let count = 0;
  for (const share of shares) {
    if (seen.has(share.id)) continue;
    seen.add(share.id);
    if (lastSeenMs === null) {
      count += 1;
      continue;
    }
    const since = sharedSinceMs(share);
    if (since !== undefined && since > lastSeenMs) count += 1;
  }
  return count;
}

export function customizeSharedWithMeSeenMarker(
  shares: readonly CustomizeSharedWithMeShare[],
  nowMs: number,
): number {
  let marker = nowMs;
  for (const share of shares) {
    const since = sharedSinceMs(share);
    if (since !== undefined && since > marker) marker = since;
  }
  return marker;
}

function relevanceText(value: string): string {
  return value.trim().toLowerCase().replace(/[-_]+/g, ' ');
}

function customizeSkillNameMatches(skillName: string, query: string): boolean {
  const needle = relevanceText(query);
  return needle !== '' && relevanceText(skillName).includes(needle);
}

const CUSTOMIZE_SKILL_MATCH_LIMIT = 3;

export interface CustomizeSkillMatch {
  readonly names: readonly string[];
  readonly moreCount: number;
}

export function customizeSkillMatch(
  skillNames: readonly string[],
  query: string,
): CustomizeSkillMatch | undefined {
  const all = [...new Set(skillNames)];
  const names = all
    .filter((name) => customizeSkillNameMatches(name, query))
    .slice(0, CUSTOMIZE_SKILL_MATCH_LIMIT);
  if (names.length === 0) return undefined;
  return { names, moreCount: all.length - names.length };
}

export function customizeSkillMatchHint(
  row: Pick<UnifiedPluginEntry, 'name' | 'authorName' | 'description'>,
  match: CustomizeSkillMatch,
  query: string,
): CustomizeSkillMatch | undefined {
  const needle = relevanceText(query);
  if (needle === '') return undefined;
  const rowMatches = [row.name, row.authorName, row.description].some(
    (text) => text !== undefined && relevanceText(text).includes(needle),
  );
  if (rowMatches) return undefined;
  const own = relevanceText(row.name).replace(/\s+/g, '');
  const names = match.names.filter(
    (name) => relevanceText(name).replace(/\s+/g, '') !== own,
  );
  return names.length === 0 ? undefined : { ...match, names };
}

function searchWords(value: string | undefined): string {
  return (value ?? '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

export function customizeMatchTier(
  entry: Pick<
    UnifiedPluginEntry,
    'name' | 'description' | 'authorName' | 'categories'
  > & {
    readonly marketplaceListings?: readonly Pick<
      UnifiedPluginEntry,
      'name' | 'description' | 'authorName' | 'categories'
    >[];
  },
  query: string,
  skillNames: readonly string[] = [],
): number {
  const needle = searchWords(query);
  if (needle === '') return 7;
  const compactNeedle = needle.replace(/ /g, '');
  const tierOf = (
    item: Pick<
      UnifiedPluginEntry,
      'name' | 'description' | 'authorName' | 'categories'
    >,
  ): number => {
    const name = searchWords(item.name);
    if (name.replace(/ /g, '') === compactNeedle) return 1;
    if (name.startsWith(needle) || ` ${name} `.includes(` ${needle} `))
      return 2;
    if (searchWords(item.authorName).replace(/ /g, '') === compactNeedle)
      return 3;
    if (name.includes(needle) || name.replace(/ /g, '').includes(compactNeedle))
      return 4;
    if (
      searchWords(item.description).includes(needle) ||
      (item.categories ?? []).some((category) =>
        searchWords(category).includes(needle),
      )
    )
      return 5;
    return 7;
  };
  const direct = Math.min(
    tierOf(entry),
    ...(entry.marketplaceListings ?? []).map(tierOf),
  );
  if (direct < 7) return direct;
  return skillNames.some((name) => customizeSkillNameMatches(name, query))
    ? 6
    : 7;
}

export function rankCustomizeSearch<T extends UnifiedPluginEntry>(
  entries: readonly T[],
  query: string,
  skillNamesOf: (entry: T) => readonly string[] = () => [],
  options: { readonly keepOrder?: boolean } = {},
): T[] {
  if (searchWords(query) === '') return [...entries];
  return entries
    .map((entry, index) => ({
      entry,
      index,
      tier: customizeMatchTier(entry, query, skillNamesOf(entry)),
      recommended: entry.recommended === true ? 0 : 1,
    }))
    .sort(
      (left, right) =>
        left.tier - right.tier ||
        left.recommended - right.recommended ||
        (options.keepOrder === true ? left.index - right.index : 0) ||
        left.entry.name.localeCompare(right.entry.name) ||
        left.index - right.index,
    )
    .map(({ entry }) => entry);
}

export function rankCustomizeByRelevance<T extends UnifiedPluginEntry>(
  entries: readonly T[],
  query: string,
  skillNamesOf: (entry: T) => readonly string[] = () => [],
): T[] {
  return rankCustomizeSearch(entries, query, skillNamesOf);
}
