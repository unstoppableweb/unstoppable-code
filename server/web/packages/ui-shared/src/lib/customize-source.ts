import { createdByViewer } from './customize-row-copy';
import {
  customizeEntryMarketplaceSources,
  CUSTOMIZE_DISCOVERY_HARNESS_OPTIONS,
  customizeHarnessLabel,
  customizeWorksWithHarnesses,
  type CustomizeDiscoveryHarness,
} from './customize-discovery';
import type { InstalledItemStatus } from '@canopy/protocol/installed-items';
import {
  marketplaceEntryInTab,
  type MarketplaceTypeTabId,
} from './marketplace-type-tabs';
import type { UnifiedPluginEntry } from './unified-plugin-entry';

/**
 * Where a Customize item comes from. One value drives the row's second line,
 * its tooltip and the From filter, so the three can never disagree.
 */
export type CustomizeSource =
  | { readonly kind: 'you' }
  // Pushed by an organization: for all its projects when `projects` is empty.
  | {
      readonly kind: 'organization';
      readonly name?: string;
      readonly projects: readonly string[];
    }
  // The app's own name; "Built in" told nobody whose it was.
  | { readonly kind: 'app'; readonly name?: string }
  | {
      readonly kind: 'plugin' | 'person' | 'publisher';
      readonly name: string;
    };

export type CustomizeSourceKind = CustomizeSource['kind'];

/** Mode-tabbed Customize: what you have, what was suggested, what you can add. */
export type CustomizeMode = 'installed' | 'recommended' | 'available';

/**
 * Where the item came from: its maker, added or not. "You" is for what the
 * person made, or set up by hand with no maker named; who clicked Add is
 * not an origin. `undefined` when an item not added yet names nobody.
 */
export function customizeEntrySource(
  entry: UnifiedPluginEntry,
  appName?: string,
): CustomizeSource | undefined {
  if (entry.providedBy)
    return {
      kind: 'organization',
      projects: entry.providedBy.projects,
      ...(entry.providedBy.organizationName
        ? { name: entry.providedBy.organizationName }
        : {}),
    };
  const plugin = entry.installedVia?.name ?? entry.bundledBy?.name;
  if (plugin) return { kind: 'plugin', name: plugin };
  const publisher = entry.authorName?.trim() || entry.ownershipLabel?.trim();
  if (
    entry.builtIn === true ||
    entry.origin === 'built-in' ||
    // The app's own items that carry its name as their publisher. A
    // marketplace or a share sets that name itself, so it proves nothing.
    (appName !== undefined &&
      entry.origin !== 'marketplace' &&
      entry.origin !== 'shared' &&
      publisher?.toLowerCase() === appName.toLowerCase())
  )
    return { kind: 'app', ...(appName ? { name: appName } : {}) };
  if (createdByViewer(entry) && !entry.installedFrom) return { kind: 'you' };
  const person =
    entry.sharedSource?.sharedBy?.trim() ||
    entry.installedFrom?.sharedByName?.trim() ||
    entry.installedFrom?.ownerName?.trim();
  if (person) return { kind: 'person', name: person };
  if (publisher) return { kind: 'publisher', name: publisher };
  return entry.state !== 'available' ? { kind: 'you' } : undefined;
}

/** The one name line two shows. */
export function customizeSourceText(source: CustomizeSource): string {
  switch (source.kind) {
    case 'you':
      return 'You';
    case 'app':
      return source.name ?? 'Built in';
    case 'organization': {
      const org = source.name ?? 'Your organization';
      if (source.projects.length === 0) return org;
      return `${org} · ${source.projects.length === 1 ? source.projects[0] : `${source.projects.length} projects`}`;
    }
    case 'plugin':
      return `${source.name} plugin`;
    default:
      return source.name;
  }
}

/** The source's tooltip: the sentence the row has no room for. */
export function customizeSourceDetail(
  source: CustomizeSource,
  /** Not added yet: a teammate's name then recommends it. */
  adding = false,
): string | undefined {
  switch (source.kind) {
    case 'you':
      return undefined;
    case 'app':
      return `Comes with ${source.name ?? 'the app'}`;
    case 'organization':
      return `Provided by ${source.name ?? 'your organization'} for ${source.projects.length === 0 ? 'all projects' : source.projects.join(', ')}`;
    case 'plugin':
      return `Comes with the ${source.name} plugin`;
    case 'person':
      return adding
        ? `Recommended by ${source.name}`
        : `Shared by ${source.name}`;
    case 'publisher':
      return `Published by ${source.name}`;
  }
}

/** The From filter's choices on each tab. */
export function customizeSourceOptions(
  mode: CustomizeMode,
  appName?: string,
): readonly {
  readonly value: CustomizeSourceKind;
  readonly label: string;
}[] {
  return mode === 'installed'
    ? [
        { value: 'you', label: 'You' },
        { value: 'organization', label: 'Organization' },
        { value: 'person', label: 'Teammates' },
        { value: 'plugin', label: 'Plugins' },
        { value: 'app', label: appName ?? 'Built in' },
        { value: 'publisher', label: 'Publishers' },
      ]
    : [
        { value: 'person', label: 'Teammates' },
        { value: 'publisher', label: 'Publishers' },
      ];
}

/**
 * The harnesses an item is in: where it is installed once it is added, and
 * what it works with before that, or when no install record names a harness.
 *
 * shortcut: reads the item's own installs, not a linked copy's
 * (`customizeHarnessRows`); read those when a row should count them.
 */
function customizeEntryHarnesses(
  entry: UnifiedPluginEntry,
): CustomizeDiscoveryHarness[] {
  const all = CUSTOMIZE_DISCOVERY_HARNESS_OPTIONS.map(({ value }) => value);
  if (entry.state !== 'available') {
    const installed = new Set<string>([
      ...(entry.harnessRows ?? [])
        .filter((row) => row.installation === 'Installed')
        .map((row) => row.id),
      ...(entry.harnessInstalls?.installed ?? []),
      ...(entry.installedHarnesses?.claude ? ['claude'] : []),
      ...(entry.installedHarnesses?.codex ? ['codex'] : []),
    ]);
    const known = all.filter((harness) => installed.has(harness));
    if (known.length > 0) return known;
  }
  return customizeWorksWithHarnesses(entry);
}

/**
 * Harness coverage in words, said only when it is not every harness: a row
 * of five logos on every item told nobody anything.
 */
export function customizeHarnessNote(
  entry: UnifiedPluginEntry,
  /** The harnesses in use; every known harness when omitted or empty. */
  inUse?: readonly CustomizeDiscoveryHarness[],
): { readonly label: string; readonly detail?: string } | undefined {
  const all = CUSTOMIZE_DISCOVERY_HARNESS_OPTIONS.map(({ value }) => value);
  const base = inUse?.length ? all.filter((h) => inUse.includes(h)) : all;
  const has = customizeEntryHarnesses(entry);
  const covered = has.filter((harness) => base.includes(harness));
  if (has.length === 0 || covered.length === base.length) return undefined;
  if (has.length === 1)
    return { label: `${customizeHarnessLabel(has[0])} only` };
  const missing = base.filter((harness) => !has.includes(harness));
  if (missing.length === 1)
    return { label: `Not in ${customizeHarnessLabel(missing[0])}` };
  return {
    label: `${covered.length} of ${base.length} harnesses`,
    detail: `In ${has.map(customizeHarnessLabel).join(', ')}`,
  };
}

/**
 * The harnesses the installed items cover between them.
 *
 * shortcut: stands in for the harnesses the person has set up, which no
 * shared host port reports; read that list instead once one does.
 */
export function customizeHarnessesInUse(
  entries: readonly UnifiedPluginEntry[],
): CustomizeDiscoveryHarness[] {
  const used = new Set<CustomizeDiscoveryHarness>();
  for (const entry of entries)
    if (entry.state !== 'available')
      for (const harness of customizeEntryHarnesses(entry)) used.add(harness);
  return [...used];
}

/** One item an organization pushed to a project's chats. */
export interface OrganizationProvidedItem {
  readonly name: string;
  readonly organizationName?: string;
  /** The project it is for; absent when it is for all of them. */
  readonly project?: string;
  readonly ref:
    | {
        readonly kind: 'skill';
        readonly sourceId: string;
        readonly skillName: string;
      }
    | {
        readonly kind: 'plugin';
        readonly marketplaceId: string;
        readonly pluginName: string;
      };
}

/**
 * Whether the organization decides the row's status. It does when the item is
 * for every project, or when the person has no install of their own. An item
 * for some projects leaves the person's own status theirs to change.
 */
export function organizationLocksStatus(entry: UnifiedPluginEntry): boolean {
  const { providedBy } = entry;
  return (
    providedBy !== undefined &&
    (providedBy.projects.length === 0 || !providedBy.ownInstall)
  );
}

const providedKey = ({ ref }: OrganizationProvidedItem): string =>
  ref.kind === 'skill'
    ? `skill:${ref.sourceId}:${ref.skillName}`
    : `plugin:${ref.marketplaceId}:${ref.pluginName}`;

function entryProvidedKey({ ref }: UnifiedPluginEntry): string | undefined {
  if (ref.type === 'skill') return `skill:${ref.sourceId}:${ref.skillName}`;
  if (ref.type === 'marketplace-plugin')
    return `plugin:${ref.marketplaceId}:${ref.pluginName}`;
  return undefined;
}

/**
 * The list with what organizations pushed: a row that is already there is
 * marked, and an item with no row gets one. One row per item, however many
 * projects it is for.
 *
 * shortcut: skills and plugins only; an organization's connections stay on
 * the Recommended tab until a connection can be matched to its row here.
 */
export function withOrganizationProvided(
  entries: readonly UnifiedPluginEntry[],
  provided: readonly OrganizationProvidedItem[],
): readonly UnifiedPluginEntry[] {
  if (provided.length === 0) return entries;
  const byKey = new Map<
    string,
    { item: OrganizationProvidedItem; projects: Set<string>; all: boolean }
  >();
  for (const item of provided) {
    const key = providedKey(item);
    const group = byKey.get(key) ?? { item, projects: new Set(), all: false };
    if (item.project === undefined) group.all = true;
    else group.projects.add(item.project);
    byKey.set(key, group);
  }
  const mark = (
    group: NonNullable<ReturnType<typeof byKey.get>>,
    ownInstall: boolean,
  ): Pick<UnifiedPluginEntry, 'providedBy'> => ({
    providedBy: {
      ownInstall,
      projects: group.all ? [] : [...group.projects].sort(),
      ...(group.item.organizationName
        ? { organizationName: group.item.organizationName }
        : {}),
    },
  });
  const seen = new Set<string>();
  const marked = entries.map((entry) => {
    const key = entryProvidedKey(entry);
    const group = key === undefined ? undefined : byKey.get(key);
    if (key === undefined || group === undefined) return entry;
    seen.add(key);
    return {
      ...entry,
      // A catalog row the person never added is the organization's alone.
      ...mark(group, entry.state !== 'available'),
      state: 'installed' as const,
    };
  });
  const added = [...byKey]
    .filter(([key]) => !seen.has(key))
    .map(([key, group]): UnifiedPluginEntry => {
      const { ref, name } = group.item;
      const skill = ref.kind === 'skill';
      return {
        id: `organization:${key}`,
        kind: skill ? 'skill' : 'plugin',
        origin: 'shared',
        name,
        description: '',
        categories: [],
        components: {
          skills: skill ? 1 : 0,
          mcpServers: 0,
          commands: 0,
          agents: 0,
        },
        providerSupport: { claude: true, codex: true },
        state: 'installed',
        recommended: false,
        ref: skill
          ? { type: 'skill', sourceId: ref.sourceId, skillName: ref.skillName }
          : {
              type: 'marketplace-plugin',
              marketplaceId: ref.marketplaceId,
              pluginName: ref.pluginName,
            },
        ...mark(group, false),
      };
    });
  return [...marked, ...added];
}

/**
 * What the Filter menu has ticked. Each filter takes several choices: ticks
 * in one filter widen it, filters narrow each other, and none ticked is any.
 */
export interface CustomizePicks {
  readonly types: readonly MarketplaceTypeTabId[];
  readonly from: readonly CustomizeSourceKind[];
  readonly statuses: readonly InstalledItemStatus[];
  readonly sources: readonly string[];
}

export const NO_CUSTOMIZE_PICKS: CustomizePicks = {
  types: [],
  from: [],
  statuses: [],
  sources: [],
};

/** How many of the four filters have a tick. */
export function customizePicksCount(picks: CustomizePicks): number {
  return [picks.types, picks.from, picks.statuses, picks.sources].filter(
    (ticked) => ticked.length > 0,
  ).length;
}

/** `list` with `value` ticked, or unticked when it already was. */
export function toggledPick<T>(list: readonly T[], value: T): readonly T[] {
  return list.includes(value)
    ? list.filter((ticked) => ticked !== value)
    : [...list, value];
}

/**
 * Type, From and Marketplace, each read off the row itself, so a filter
 * never changes which rows exist. Status needs the status reads; the list
 * applies it.
 */
export function customizeEntryMatchesPicks(
  entry: UnifiedPluginEntry,
  picks: CustomizePicks,
  appName?: string,
): boolean {
  if (
    picks.types.length > 0 &&
    !picks.types.some(
      (type) =>
        marketplaceEntryInTab(entry, type) ||
        // A plugin that brings MCP servers is one of them too.
        (type === 'app' &&
          entry.kind === 'plugin' &&
          ((entry.bundledServers?.length ?? 0) > 0 ||
            entry.components.mcpServers > 0)),
    )
  )
    return false;
  if (picks.from.length > 0) {
    const kind = customizeEntrySource(entry, appName)?.kind;
    if (kind === undefined || !picks.from.includes(kind)) return false;
  }
  if (picks.sources.length > 0) {
    const sources = customizeEntryMarketplaceSources(entry);
    if (!picks.sources.some((source) => sources.includes(source))) return false;
  }
  return true;
}
