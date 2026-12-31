import { useState, type JSX } from 'react';
import {
  Badge,
  CustomizeInstalledRow,
  Dot,
  FilterDropdown,
  FilterMenuButton,
  TabBar,
  pageFilter,
  Tooltip,
  type FilterOption,
} from '@canopy/ui-shared/components';
import { ArrowUpRightIcon } from '@canopy/ui-shared/icons/AppIcons';
import { Button } from '@canopy/ui-shared/primitives/Button';
import { SearchField } from '@canopy/ui-shared/primitives/SearchField';
import { SettingsSelect } from '@canopy/ui-shared/primitives/SettingsSelect';
import { CUSTOMIZE_ROW_GRID_CLASS } from '@canopy/ui-shared/lib/customize-grid';
import type { UnifiedPluginEntry } from '@canopy/ui-shared/lib/unified-plugin-entry';
import { LAB_MCP, labEntry } from './componentsLabCustomize';

/**
 * Prototype, not shipped UI: Customize split into Installed, Recommended and
 * Available, each one flat list. Every entry is made up. Each item has one
 * source (`LabSource`); its name rides in `authorName`, the row's publisher
 * line, because the entry has no source field yet.
 */

type Mode = 'installed' | 'recommended' | 'available';
type Kind = 'plugin' | 'app' | 'skill' | 'agent';
type Owner = 'you' | 'org' | 'teammate' | 'app' | 'marketplace' | 'other';
type Project = 'canopy' | 'web-portal';

type Status = 'active' | 'available' | 'disabled';

/**
 * Where an item comes from: the one fact the row's second line, its lock,
 * the lock's reason and the From filter all read. `publisher` is for an item
 * not added yet, which has a maker and no owner.
 */
type LabSource =
  | { readonly kind: 'you' | 'app' }
  | {
      readonly kind: 'person' | 'org' | 'plugin' | 'publisher';
      readonly name: string;
    }
  | { readonly kind: 'project'; readonly name: Project };

/** The second line: a name, with no verb before it. */
function sourceText(source: LabSource): string {
  switch (source.kind) {
    case 'you':
      return 'You';
    case 'app':
      return 'Built in';
    case 'project':
      return `${source.name} project`;
    case 'plugin':
      return `${source.name} plugin`;
    default:
      return source.name;
  }
}

/** Why the person cannot change an item from this source; none when they can. */
function sourceLock(source: LabSource): string | undefined {
  switch (source.kind) {
    case 'org':
      return 'Ask an admin to change it';
    case 'project':
      return 'Change it in the repo';
    case 'plugin':
      return `Change the ${source.name} plugin's status instead`;
    default:
      return undefined;
  }
}

/**
 * The sentence the source's one name stands for, shown on hover. An item not
 * added yet is recommended by its source; "You" needs no sentence.
 */
function sourceDetail(source: LabSource, adding: boolean): string | undefined {
  switch (source.kind) {
    case 'you':
      return undefined;
    case 'app':
      return 'Comes with the app';
    case 'project':
      return `Lives in the ${source.name} repo`;
    case 'plugin':
      return `Comes with the ${source.name} plugin`;
    case 'publisher':
      return `Published by ${source.name}`;
    case 'org':
      return adding
        ? `Recommended by ${source.name}`
        : `Installed by ${source.name}`;
    case 'person':
      return adding
        ? `Recommended by ${source.name}`
        : `Shared by ${source.name}`;
  }
}

function ownerOf(source: LabSource): Owner {
  switch (source.kind) {
    case 'you':
    case 'org':
    case 'app':
      return source.kind;
    case 'person':
      return 'teammate';
    case 'publisher':
      return 'marketplace';
    default:
      return 'other';
  }
}

interface LabInstance {
  readonly name: string;
  /** The projects that use this copy. */
  readonly projects: readonly Project[];
}

interface LabItem {
  readonly entry: UnifiedPluginEntry;
  readonly source: LabSource;
  /** The person's own setting; absent on an item not added yet. */
  readonly status?: Status;
  /** The harnesses that have it, or could; every harness when absent. */
  readonly harnesses?: readonly Harness[];
  readonly signIn?: boolean;
  readonly update?: boolean;
  /** Who the person shared their own item with: an account or a team. */
  readonly sharedWith?: string;
  /**
   * The separately set-up copies of one item, when it has more than one.
   * Today only an MCP server has them (one per account); the list reads
   * nothing MCP-specific from them, so a plugin or skill could carry them.
   */
  readonly instances?: readonly LabInstance[];
}

const noop = (): void => undefined;
const SKILL = { kind: 'skill', typeLabel: 'Skill' } as const;
type Harness = 'claude' | 'codex' | 'cursor' | 'copilot' | 'opencode';

/** The harnesses this made-up person has set up. */
const HARNESS_OPTIONS: readonly FilterOption<Harness>[] = [
  { value: 'claude', label: 'Claude Code' },
  { value: 'codex', label: 'Codex' },
  { value: 'cursor', label: 'Cursor' },
  { value: 'copilot', label: 'Copilot' },
  { value: 'opencode', label: 'OpenCode' },
];
const ALL_HARNESSES = HARNESS_OPTIONS.map(({ value }) => value);

function harnessLabel(harness: Harness): string {
  return (
    HARNESS_OPTIONS.find(({ value }) => value === harness)?.label ?? harness
  );
}

/**
 * Which harnesses have an item, said only when it is not all of them: the
 * one it is in, the one it is missing from, or a count.
 */
function harnessNote(harnesses: readonly Harness[]): string | undefined {
  const [only] = harnesses;
  if (harnesses.length === ALL_HARNESSES.length) return undefined;
  if (harnesses.length === 1 && only !== undefined)
    return `${harnessLabel(only)} only`;
  const missing = ALL_HARNESSES.filter((value) => !harnesses.includes(value));
  const [gap] = missing;
  return missing.length === 1 && gap !== undefined
    ? `Not in ${harnessLabel(gap)}`
    : `${String(harnesses.length)} of ${String(ALL_HARNESSES.length)} harnesses`;
}

/** Which harnesses a count stands for; the other notes already name theirs. */
function harnessDetail(harnesses: readonly Harness[]): string | undefined {
  return harnessNote(harnesses)?.endsWith('harnesses')
    ? `In ${harnesses.map(harnessLabel).join(', ')}`
    : undefined;
}

/** No harness data, so the row draws no harness logos. */
const NO_HARNESS_CHIPS = {
  harnessRows: undefined,
  harnessCompatibility: { version: 1, rulesVersion: 1, harnesses: {} },
} as const;

const YOU: LabSource = { kind: 'you' };
const ACME: LabSource = { kind: 'org', name: 'Acme' };

const STATUS_COPY: Readonly<
  Record<Status, { readonly label: string; readonly description: string }>
> = {
  active: { label: 'Always on', description: 'Added to new chats by default' },
  available: {
    label: 'On demand',
    description: 'Left out of new chats until you or an agent call it',
  },
  disabled: {
    label: 'Disabled',
    description: 'Off everywhere until you turn it back on',
  },
};

/**
 * A row's status choices for the scope on screen. A plugin has no On demand:
 * Claude Code loads every enabled plugin, so the status could not keep one
 * out. A project chooses only between Always on and On demand; Disabled is
 * for every project.
 */
function statusOptions(
  entry: UnifiedPluginEntry,
  project: Project | null,
): { value: Status; label: string; description: string }[] {
  const copy: typeof STATUS_COPY =
    project === null
      ? STATUS_COPY
      : {
          ...STATUS_COPY,
          active: {
            label: 'Always on',
            description: `Added to new chats in ${project}`,
          },
          available: {
            label: 'On demand',
            description: `Left out of new chats in ${project} until you or an agent call it`,
          },
        };
  return (['active', 'available', 'disabled'] as const)
    .filter((value) => value !== 'available' || entry.kind !== 'plugin')
    .filter((value) => value !== 'disabled' || project === null)
    .map((value) => ({ value, ...copy[value] }));
}

/** What a project sets for itself, over the person's own setting. */
const PROJECT_SETTINGS: Readonly<Record<string, Status>> = {
  'canopy:lab-tile-src-terraform': 'active',
};

function installed(
  id: string,
  name: string,
  source: LabSource,
  status: Status,
  fields: Partial<UnifiedPluginEntry> = {},
  marks: Pick<
    LabItem,
    'signIn' | 'update' | 'instances' | 'harnesses' | 'sharedWith'
  > = {},
): LabItem {
  return {
    entry: labEntry(id, { name, ...fields }),
    source,
    status,
    ...marks,
  };
}

function available(
  id: string,
  name: string,
  source: LabSource,
  fields: Partial<UnifiedPluginEntry> = {},
  harnesses?: readonly Harness[],
): LabItem {
  return {
    entry: labEntry(id, { name, state: 'available', ...fields }),
    source,
    ...(harnesses ? { harnesses } : {}),
  };
}

function publisher(name: string): LabSource {
  return { kind: 'publisher', name };
}

function withSkills(skills: number): UnifiedPluginEntry['components'] {
  return { skills, mcpServers: 0, commands: 0, agents: 0 };
}

/**
 * What adding an item involves, in place of its kind: a server asks for a
 * login and a plugin brings skills with it. A skill needs no hint.
 */
function addHint(entry: UnifiedPluginEntry): string | undefined {
  if (entry.kind === 'app') return 'Login needed';
  const { skills } = entry.components;
  return entry.kind === 'plugin' && skills > 0
    ? `Includes ${String(skills)} skills`
    : undefined;
}

const CONNECTED = { ...LAB_MCP, connection: { status: 'connected' } } as const;

// Alphabetical: an item that needs something says so on its own row and
// keeps its place.
const INSTALLED: readonly LabItem[] = [
  installed('src-acme-review', 'Acme code review', ACME, 'active', SKILL),
  // Set up in Codex's own config: still the person's, and the line says it
  // is Codex only.
  installed('src-context7', 'Context7', YOU, 'active', CONNECTED, {
    harnesses: ['codex'],
  }),
  installed(
    'src-datadog',
    'Datadog',
    YOU,
    'active',
    {},
    {
      harnesses: ['claude', 'codex', 'copilot'],
    },
  ),
  installed(
    'src-figma',
    'Figma',
    YOU,
    'active',
    { version: '2.1.0' },
    {
      harnesses: ['claude', 'codex', 'copilot', 'opencode'],
    },
  ),
  installed('src-gh-helper', 'gh-helper', YOU, 'active', SKILL, {
    harnesses: ['claude'],
  }),
  installed('src-incident', 'Incident lead', ACME, 'active', {
    kind: 'agent',
    typeLabel: 'Agent',
  }),
  installed(
    'src-linear',
    'Linear',
    YOU,
    'active',
    { ...CONNECTED, ref: { type: 'curated-mcp', key: 'linear' } },
    {
      instances: [
        { name: 'Acme workspace', projects: ['canopy'] },
        { name: 'Client workspace', projects: ['web-portal'] },
      ],
    },
  ),
  installed(
    'src-linear-triage',
    'Linear triage',
    { kind: 'plugin', name: 'Linear' },
    'active',
    SKILL,
  ),
  installed(
    'src-notion',
    'Notion',
    YOU,
    'available',
    {
      ...LAB_MCP,
      ref: { type: 'curated-mcp', key: 'notion' },
    },
    { signIn: true },
  ),
  installed(
    'src-playwright',
    'Playwright',
    { kind: 'project', name: 'web-portal' },
    'active',
    CONNECTED,
    { harnesses: ['claude'] },
  ),
  installed(
    'src-release-notes',
    'release-notes',
    { kind: 'project', name: 'canopy' },
    'active',
    SKILL,
    { harnesses: ['claude'] },
  ),
  installed('src-review', 'Review changes', { kind: 'app' }, 'active', SKILL),
  installed(
    'src-sentry',
    'Sentry',
    YOU,
    'active',
    { version: '1.4.0', latestVersion: '1.5.0', updateAvailable: true },
    { update: true },
  ),
  installed('src-slack', 'Slack', YOU, 'active', {
    ...CONNECTED,
    ref: { type: 'curated-mcp', key: 'slack' },
  }),
  installed(
    'src-standup',
    'Standup summary',
    { kind: 'person', name: 'Alex Rivera' },
    'available',
    SKILL,
  ),
  // On demand for the person; canopy turns it on (`PROJECT_SETTINGS`).
  installed('src-terraform', 'Terraform plan', YOU, 'available', SKILL, {
    sharedWith: 'Web team',
  }),
  installed('src-my-skill', 'Write changelog', YOU, 'disabled', SKILL),
];

// Someone picked these for you; the line names who.
const RECOMMENDED: readonly LabItem[] = [
  available(
    'br-design',
    'Design review kit',
    { kind: 'person', name: 'Web team' },
    { components: withSkills(5) },
  ),
  available('br-github', 'GitHub', ACME, LAB_MCP),
  available('br-runbook', 'Incident runbook', ACME, SKILL),
  available('br-pagerduty', 'PagerDuty', ACME, LAB_MCP),
  available(
    'br-pr-desc',
    'PR descriptions',
    { kind: 'person', name: 'Priya Shah' },
    SKILL,
  ),
];

// Everything you can add; the line names who publishes it. Recommended items
// are here too, so a search of this tab never misses one.
const AVAILABLE: readonly LabItem[] = [
  ...RECOMMENDED,
  available('br-jira', 'Jira', publisher('Atlassian'), LAB_MCP),
  available('br-pdf', 'PDF tools', publisher('Anthropic'), SKILL),
  available('br-posthog', 'PostHog', publisher('PostHog'), {
    components: withSkills(4),
  }),
  available('br-stripe', 'Stripe', publisher('Stripe'), {
    components: withSkills(3),
  }),
  available(
    'br-vercel',
    'Vercel',
    publisher('Vercel'),
    { components: withSkills(2) },
    ['codex'],
  ),
].sort((a, b) => a.entry.name.localeCompare(b.entry.name));

const LISTS: Readonly<Record<Mode, readonly LabItem[]>> = {
  installed: INSTALLED,
  recommended: RECOMMENDED,
  available: AVAILABLE,
};

const KIND_OPTIONS: readonly FilterOption<Kind>[] = [
  { value: 'plugin', label: 'Plugins' },
  { value: 'app', label: 'MCP servers' },
  { value: 'skill', label: 'Skills' },
  { value: 'agent', label: 'Agents' },
];

// A project's own items and a plugin's parts show under Anyone; the project
// switch covers the first, and nobody filters for the second.
const OWNER_OPTIONS: Readonly<Record<Mode, readonly FilterOption<Owner>[]>> = {
  // Who controls it.
  installed: [
    { value: 'you', label: 'You' },
    { value: 'org', label: 'Acme' },
    { value: 'teammate', label: 'Teammates' },
    { value: 'app', label: 'Built in' },
  ],
  // Who suggested it.
  recommended: [
    { value: 'org', label: 'Acme' },
    { value: 'teammate', label: 'Teammates' },
  ],
  // Where it is published.
  available: [
    { value: 'org', label: 'Acme' },
    { value: 'teammate', label: 'Teammates' },
    { value: 'marketplace', label: 'Marketplaces' },
  ],
};

const SHARING_OPTIONS: readonly FilterOption<'mine'>[] = [
  { value: 'mine', label: 'Shared by you' },
];

type StatusFilter = Status | 'attention';

const STATUS_FILTER_OPTIONS: readonly FilterOption<StatusFilter>[] = [
  { value: 'attention', label: 'Needs attention' },
  { value: 'active', label: STATUS_COPY.active.label },
  { value: 'available', label: STATUS_COPY.available.label },
  { value: 'disabled', label: STATUS_COPY.disabled.label },
];

const PROJECT_OPTIONS: readonly FilterOption<Project>[] = [
  { value: 'canopy', label: 'canopy' },
  { value: 'web-portal', label: 'web-portal' },
];

interface LabFilters {
  readonly kind: Kind | null;
  readonly owner: Owner | null;
  readonly project: Project | null;
  readonly harness: Harness | null;
  readonly query: string;
}

function matches(
  { entry, source, harnesses = ALL_HARNESSES }: LabItem,
  { kind, owner, project, harness, query }: LabFilters,
): boolean {
  return (
    (kind === null || entry.kind === kind) &&
    (owner === null || ownerOf(source) === owner) &&
    (harness === null || harnesses.includes(harness)) &&
    // A project shows its own items and everything that applies everywhere.
    (project === null ||
      source.kind !== 'project' ||
      source.name === project) &&
    `${entry.name} ${sourceText(source)}`
      .toLowerCase()
      .includes(query.trim().toLowerCase())
  );
}

/** Prototype: Customize as Installed, Recommended and Available. */
export function CustomizeSourcesPrototypeSpecimen(): JSX.Element {
  const [mode, setMode] = useState<Mode>('installed');
  const [kind, setKind] = useState<Kind | null>(null);
  const [owner, setOwner] = useState<Owner | null>(null);
  const [project, setProject] = useState<Project | null>(null);
  const [harness, setHarness] = useState<Harness | null>(null);
  const [statusFilter, setStatusFilter] = useState<StatusFilter | null>(null);
  const [sharedOnly, setSharedOnly] = useState(false);
  // What clears each cue: a log-in fixes a problem, and opening
  // Recommended marks its items seen. Removal is on the detail page.
  const [loggedIn, setLoggedIn] = useState<ReadonlySet<string>>(new Set());
  const [seenRecommended, setSeenRecommended] = useState(false);
  const needsLogIn = (item: LabItem): boolean =>
    item.signIn === true && !loggedIn.has(item.entry.id);
  const [query, setQuery] = useState('');
  // Settings by scope and entry id: `all:<id>` is the person's own, and
  // `<project>:<id>` is that project's.
  const [statuses, setStatuses] =
    useState<Readonly<Record<string, Status>>>(PROJECT_SETTINGS);
  const scope = project ?? 'all';
  const control = ({
    entry,
    source,
    status,
  }: LabItem): {
    readonly value: Status;
    readonly lockReason?: string;
    /** The project sets something other than the person's own setting. */
    readonly setForProject: boolean;
  } => {
    const own = statuses[`all:${entry.id}`] ?? status ?? 'active';
    const value = statuses[`${scope}:${entry.id}`] ?? own;
    const lockReason =
      sourceLock(source) ??
      (project === null
        ? undefined
        : own === 'disabled'
          ? 'Disabled for every project. Change it under All projects.'
          : entry.kind === 'plugin'
            ? 'A plugin is on or off for every project. Change it under All projects.'
            : undefined);
    return {
      value,
      ...(lockReason !== undefined ? { lockReason } : {}),
      setForProject: project !== null && value !== own,
    };
  };
  const items = LISTS[mode].filter(
    (item) =>
      matches(item, { kind, owner, project, harness, query }) &&
      (!sharedOnly || item.sharedWith !== undefined) &&
      (statusFilter === null ||
        (statusFilter === 'attention'
          ? needsLogIn(item) || item.update === true
          : // An item not added yet has no status to match.
            item.status !== undefined && control(item).value === statusFilter)),
  );
  // A problem is something the person can fix; a disabled item has none.
  const hasProblem = INSTALLED.some(
    (item) => needsLogIn(item) && control(item).value !== 'disabled',
  );
  const filters = [
    pageFilter<Kind>({
      key: 'type',
      groupIcon: null,
      title: 'Type',
      anyLabel: 'Any type',
      options: KIND_OPTIONS,
      selected: kind === null ? [] : [kind],
      onToggle: (value): void => setKind(value === kind ? null : value),
      onClear: (): void => setKind(null),
      testId: 'lab-customize-sources-type',
    }),
    pageFilter<Owner>({
      key: 'from',
      groupIcon: null,
      title: 'From',
      anyLabel: 'Anyone',
      options: OWNER_OPTIONS[mode],
      selected: owner === null ? [] : [owner],
      onToggle: (value): void => setOwner(value === owner ? null : value),
      onClear: (): void => setOwner(null),
      testId: 'lab-customize-sources-owner',
    }),
    pageFilter<Harness>({
      key: 'harness',
      groupIcon: null,
      title: 'Harness',
      anyLabel: 'Any harness',
      options: HARNESS_OPTIONS,
      selected: harness === null ? [] : [harness],
      onToggle: (value): void => setHarness(value === harness ? null : value),
      onClear: (): void => setHarness(null),
      testId: 'lab-customize-sources-harness',
    }),
    // Only an installed item has a status or a share of the person's own.
    ...(mode === 'installed'
      ? [
          pageFilter<StatusFilter>({
            key: 'status',
            groupIcon: null,
            title: 'Status',
            anyLabel: 'Any status',
            options: STATUS_FILTER_OPTIONS,
            selected: statusFilter === null ? [] : [statusFilter],
            onToggle: (value): void =>
              setStatusFilter(value === statusFilter ? null : value),
            onClear: (): void => setStatusFilter(null),
            testId: 'lab-customize-sources-status',
          }),
          pageFilter<'mine'>({
            key: 'sharing',
            groupIcon: null,
            title: 'Sharing',
            anyLabel: 'Shared or not',
            options: SHARING_OPTIONS,
            selected: sharedOnly ? ['mine'] : [],
            onToggle: (): void => setSharedOnly((current) => !current),
            onClear: (): void => setSharedOnly(false),
            testId: 'lab-customize-sources-sharing',
          }),
        ]
      : []),
  ];
  const instanceNote = (
    instances: readonly LabInstance[],
    inProject: Project,
  ): string =>
    instances.find((instance) => instance.projects.includes(inProject))?.name ??
    'No account for this project';
  const rowStatus = (
    entry: UnifiedPluginEntry,
    { value, lockReason, setForProject }: ReturnType<typeof control>,
  ): JSX.Element => (
    <span className="flex shrink-0 items-center gap-2">
      {setForProject && (
        <span className="text-xs fg-tertiary">Set for {project}</span>
      )}
      {/* A locked item keeps the control, disabled, and says why on hover. */}
      <Tooltip
        label={lockReason}
        clamp={false}
        disabled={lockReason === undefined}
      >
        <span className="flex shrink-0">
          <SettingsSelect<Status>
            aria-label={`Status for ${entry.name}`}
            appearance="quiet"
            // A locked row keeps every choice, so its value always has a label.
            options={statusOptions(
              entry,
              lockReason === undefined ? project : null,
            )}
            disabled={lockReason !== undefined}
            value={value}
            onValueChange={(next): void =>
              setStatuses((current) => ({
                ...current,
                [`${scope}:${entry.id}`]: next,
              }))
            }
          />
        </span>
      </Tooltip>
    </span>
  );
  return (
    <div className="@container mx-auto flex w-full max-w-5xl flex-col gap-6">
      <TabBar<Mode>
        label="Customize"
        value={mode}
        onChange={(next): void => {
          setMode(next);
          if (next === 'recommended') setSeenRecommended(true);
          // These three mean something else, or nothing, on another tab.
          setOwner(null);
          setStatusFilter(null);
          setSharedOnly(false);
        }}
        items={[
          {
            id: 'installed',
            label: 'Installed',
            count: INSTALLED.length,
            // Orange: waiting on the person. The sidebar's Customize dot
            // would follow this one alone.
            ...(hasProblem
              ? { icon: <Dot tone="attention" label="Needs attention" /> }
              : {}),
          },
          {
            id: 'recommended',
            label: 'Recommended',
            count: RECOMMENDED.length,
            // Blue: something new to read, gone once the tab is opened.
            ...(!seenRecommended
              ? { icon: <Dot tone="unread" label="New recommendations" /> }
              : {}),
          },
          { id: 'available', label: 'Available' },
        ]}
      />
      <div className="flex flex-wrap items-center gap-2">
        <div className="min-w-48 flex-1">
          <SearchField
            value={query}
            onValueChange={setQuery}
            aria-label="Search Customize"
          />
        </div>
        {/* One Filter menu on every tab, with no row icons: none of these
            filters needs one to be told apart. The project switch stays out
            because it changes what each row's status means. */}
        <FilterMenuButton
          testId="lab-customize-sources-filter"
          groups={filters.map((filter) => filter.group)}
          onClearAll={(): void => {
            setKind(null);
            setOwner(null);
            setHarness(null);
            setStatusFilter(null);
            setSharedOnly(false);
          }}
        />
        <FilterDropdown<Project>
          title="Project"
          label={project ?? 'All projects'}
          anyLabel="All projects"
          options={PROJECT_OPTIONS}
          selected={project === null ? [] : [project]}
          onToggle={(value): void =>
            setProject(value === project ? null : value)
          }
          onClear={(): void => setProject(null)}
          pill
          testId="lab-customize-sources-project"
        />
      </div>
      {items.length === 0 ? (
        <p className="text-s fg-tertiary">Nothing matches.</p>
      ) : (
        <ul className={CUSTOMIZE_ROW_GRID_CLASS}>
          {items.map((item) => {
            const { entry, source, update, instances } = item;
            const signIn = needsLogIn(item);
            const adding = item.status === undefined;
            // After the source, the line carries what the list would
            // otherwise need a kind label for: what Add involves, or the
            // copy a project uses.
            const shared =
              item.sharedWith === undefined
                ? undefined
                : `Shared with ${item.sharedWith}`;
            const note = update
              ? `${entry.latestVersion ?? 'New version'} available`
              : adding
                ? addHint(entry)
                : instances !== undefined && project !== null
                  ? instanceNote(instances, project)
                  : undefined;
            return (
              <CustomizeInstalledRow
                key={entry.id}
                entry={{
                  ...entry,
                  ...NO_HARNESS_CHIPS,
                  authorName: [
                    sourceText(source),
                    harnessNote(item.harnesses ?? ALL_HARNESSES),
                    shared,
                    note,
                  ]
                    .filter(Boolean)
                    .join(' · '),
                }}
                sectionId={mode}
                sourceTooltip={[
                  sourceDetail(source, adding),
                  harnessDetail(item.harnesses ?? ALL_HARNESSES),
                ]
                  .filter(Boolean)
                  .join(' · ')}
                {...(signIn
                  ? { metaExtra: <Badge tone="warning">Signed out</Badge> }
                  : {})}
                onSelect={noop}
                discovery
                dimmed={!adding && control(item).value === 'disabled'}
                {...(adding
                  ? {
                      actions: (
                        <Button
                          variant="secondary"
                          size="compact"
                          aria-label={`Add ${entry.name}`}
                          onClick={noop}
                        >
                          Add
                        </Button>
                      ),
                    }
                  : instances !== undefined && project === null
                    ? {
                        // Each copy has its own setting, so the row opens the
                        // item's page instead of offering one.
                        status: (
                          <Button
                            variant="ghost"
                            size="compact"
                            aria-label={`Open ${entry.name}: ${String(instances.length)} accounts`}
                            onClick={noop}
                          >
                            {instances.length} accounts
                            <ArrowUpRightIcon size="sm" aria-hidden />
                          </Button>
                        ),
                      }
                    : { status: rowStatus(entry, control(item)) })}
                // What the row needs from the person sits beside its status,
                // so every row keeps two lines. Line 2 says what is wrong;
                // the button stays plain.
                {...(signIn || update
                  ? {
                      inlineAction: (
                        <Button
                          variant="secondary"
                          size="compact"
                          aria-label={
                            signIn
                              ? `Log in to ${entry.name}`
                              : `Update ${entry.name}`
                          }
                          onClick={(): void => {
                            if (signIn)
                              setLoggedIn(new Set([...loggedIn, entry.id]));
                          }}
                        >
                          {signIn ? 'Log in' : 'Update'}
                        </Button>
                      ),
                    }
                  : {})}
              />
            );
          })}
        </ul>
      )}
    </div>
  );
}
