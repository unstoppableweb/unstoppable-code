import { ORCHESTRATOR_LABEL } from '@canopy/protocol';
import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import type { PipelineTriggerType } from '@canopy/protocol/pipelines';
import type { CanopyCapabilities } from '@canopy/app-core';
import { isFeatureSurfaceAvailable } from '@canopy/app-core/gating';
import type { WorkflowLastRun } from '@canopy/ui-shared/lib';

export type WorkflowLibraryKind = 'automation' | 'pipeline';

export type WorkflowTriggerKind =
  | 'schedule'
  | 'once'
  | 'manual'
  | 'plan-approved'
  | 'task-ready'
  | 'workflow';

export const WORKFLOW_TRIGGER_KINDS: readonly WorkflowTriggerKind[] = [
  'schedule',
  'once',
  'manual',
  'plan-approved',
  'task-ready',
  'workflow',
];

export const WORKFLOW_TRIGGER_LABELS: Readonly<
  Record<WorkflowTriggerKind, string>
> = {
  schedule: 'Schedule',
  once: 'One time',
  manual: 'Manual',
  'plan-approved': 'Plan approved',
  'task-ready': 'Task ready',
  workflow: 'Workflow',
};

export type WorkflowStepGlyph =
  | 'gate'
  | 'advisor'
  | 'chat'
  | 'message'
  | 'agent'
  | 'script'
  | 'input'
  | 'pipeline'
  | 'step';

export const WORKFLOW_STEP_LABELS: Readonly<Record<WorkflowStepGlyph, string>> =
  {
    gate: 'Only if',
    advisor: `Ask ${ORCHESTRATOR_LABEL}`,
    chat: 'Start chat',
    message: 'Send message',
    agent: 'Ask an agent',
    script: 'Run script',
    input: 'Ask for input',
    pipeline: 'Run a workflow',
    step: 'Step',
  };

export type WorkflowLibrarySource = 'mine' | 'project' | 'built-in' | 'shared';

export const WORKFLOW_LIBRARY_SOURCES: readonly WorkflowLibrarySource[] = [
  'mine',
  'project',
  'built-in',
  'shared',
];

export const WORKFLOW_LIBRARY_SOURCE_LABELS: Readonly<
  Record<WorkflowLibrarySource, string>
> = {
  mine: 'Yours',
  project: 'From project',
  'built-in': 'Built-in',
  shared: 'Shared',
};

export type WorkflowLibraryAction =
  | 'toggle'
  | 'run'
  | 'add'
  | 'edit'
  | 'open-workflow'
  | 'view-runs'
  | 'duplicate'
  | 'share'
  | 'copy-link'
  | 'delete';

export const WORKFLOW_LIBRARY_ACTION_LABELS: Readonly<
  Record<WorkflowLibraryAction, string>
> = {
  toggle: 'Turn on or off',
  run: 'Run',
  add: 'Add',
  edit: 'Edit',
  'open-workflow': 'Open workflow',
  'view-runs': 'View runs',
  duplicate: 'Duplicate',
  share: 'Share…',
  'copy-link': 'Copy link',
  delete: 'Delete',
};

export const WORKFLOW_ROW_MENU_LABELS = {
  edit: WORKFLOW_LIBRARY_ACTION_LABELS.edit,
  viewRuns: WORKFLOW_LIBRARY_ACTION_LABELS['view-runs'],
  runNow: 'Run now',
  share: WORKFLOW_LIBRARY_ACTION_LABELS.share,
  delete: 'Delete…',
} as const;

export const WORKFLOW_RUN_UNAVAILABLE_HERE = 'Cannot be started from here';

export const WORKFLOW_MANAGE_UNAVAILABLE_REASON =
  'Available in the desktop app';

export const WORKFLOW_RUN_STARTED_TOAST = 'Pipeline started.';

const LIBRARY_MENU_ORDER: readonly WorkflowLibraryAction[] = [
  'edit',
  'open-workflow',
  'view-runs',
  'duplicate',
  'share',
  'copy-link',
  'delete',
];

export const WORKFLOW_NO_PROJECT = '__none__';

export type WorkflowLibraryRunsIn =
  | { readonly kind: 'bot'; readonly botId: string; readonly name?: string }
  | {
      readonly kind: 'project';
      readonly projectId: string;
      readonly name?: string;
    }
  | { readonly kind: 'several' }
  | { readonly kind: 'none' };

export type WorkflowLibraryMaker =
  | { readonly kind: 'you' }
  | {
      readonly kind: 'agent';
      readonly projectId?: string;
      readonly projectName?: string;
    }
  | { readonly kind: 'bot'; readonly botId: string; readonly name?: string };

export type WorkflowLibraryChanger = Exclude<
  WorkflowLibraryMaker,
  { readonly kind: 'you' }
>;

export type WorkflowLibraryMakerFilter = 'you' | 'agents' | 'bots';

export const WORKFLOW_LIBRARY_MAKER_FILTERS: readonly WorkflowLibraryMakerFilter[] =
  ['you', 'agents', 'bots'];

export const WORKFLOW_LIBRARY_MAKER_LABELS: Readonly<
  Record<WorkflowLibraryMakerFilter, string>
> = {
  you: 'You',
  agents: 'Agents',
  bots: 'Bots',
};

function makerFilterOf(
  maker: WorkflowLibraryMaker | undefined,
): WorkflowLibraryMakerFilter | undefined {
  if (maker === undefined) return undefined;
  if (maker.kind === 'you') return 'you';
  return maker.kind === 'agent' ? 'agents' : 'bots';
}

export interface WorkflowLibraryRow {
  readonly key: string;
  readonly kind: WorkflowLibraryKind;
  readonly name: string;
  readonly triggers: readonly WorkflowTriggerKind[];
  readonly triggerText: string;
  readonly steps: readonly WorkflowStepGlyph[];
  readonly summary: string;
  readonly description?: string;
  readonly runsWorkflow?: string;
  readonly searchText?: string;
  readonly source: WorkflowLibrarySource;
  readonly sourceLabel?: string;
  readonly sourceIsPerson?: boolean;
  readonly sourceDetail?: string;
  readonly attention?: string;
  readonly failing?: true;
  readonly lastRun?: WorkflowLastRun;
  readonly nextRunAt?: number;
  readonly waitingLabel?: string;
  readonly waitingTone?: 'attention';
  readonly changedAt?: number;
  readonly enabled?: boolean;
  readonly scheduleCounts?: { readonly on: number; readonly total: number };
  readonly projectId?: string;
  readonly scheduleProjectIds?: readonly string[];
  readonly projectName?: string;
  readonly installable?: boolean;
  readonly installing?: boolean;
  readonly actions: readonly WorkflowLibraryAction[];
  readonly runUnavailableLabel?: string;
  readonly askBotId?: string;
  readonly runsIn?: WorkflowLibraryRunsIn;
  readonly madeBy?: WorkflowLibraryMaker;
  readonly changedBy?: WorkflowLibraryChanger;
  readonly addedBy?: WorkflowLibraryMaker;
}

export type WorkflowLibraryStatusFilter =
  | 'on'
  | 'off'
  | 'attention'
  | 'running';

export const WORKFLOW_LIBRARY_STATUS_FILTERS: readonly WorkflowLibraryStatusFilter[] =
  ['on', 'off', 'attention', 'running'];

export const WORKFLOW_LIBRARY_STATUS_LABELS: Readonly<
  Record<WorkflowLibraryStatusFilter, string>
> = {
  on: 'On',
  off: 'Off',
  attention: 'Needs attention',
  running: 'Running',
};

export interface WorkflowLibraryFilters {
  readonly query: string;
  readonly triggers: readonly WorkflowTriggerKind[];
  readonly status: WorkflowLibraryStatusFilter | null;
  readonly project: string | null;
  readonly source: WorkflowLibrarySource | null;
  readonly madeBy: WorkflowLibraryMakerFilter | null;
  readonly bot: string | null;
}

export const EMPTY_WORKFLOW_LIBRARY_FILTERS: WorkflowLibraryFilters = {
  query: '',
  triggers: [],
  status: null,
  project: null,
  source: null,
  madeBy: null,
  bot: null,
};

export function workflowLibraryFiltersActive(
  filters: WorkflowLibraryFilters,
): boolean {
  return (
    filters.query.trim() !== '' ||
    filters.triggers.length > 0 ||
    filters.status !== null ||
    filters.project !== null ||
    filters.source !== null ||
    filters.madeBy !== null ||
    filters.bot !== null
  );
}

export function countActiveLibraryFacets(
  filters: WorkflowLibraryFilters,
): number {
  return [
    filters.triggers.length > 0,
    filters.status !== null,
    filters.project !== null,
    filters.source !== null,
    filters.madeBy !== null,
    filters.bot !== null,
  ].filter(Boolean).length;
}

export function describeClearLibraryFilters(
  filters: WorkflowLibraryFilters,
): string {
  const query = filters.query.trim() !== '';
  const facets = countActiveLibraryFacets(filters) > 0;
  if (query && facets) return 'Clear search and filters';
  return query ? 'Clear search' : 'Clear filters';
}

export type WorkflowLibrarySort =
  | 'recently-run'
  | 'next-run'
  | 'name'
  | 'recently-changed';

export const WORKFLOW_LIBRARY_SORTS: readonly WorkflowLibrarySort[] = [
  'recently-run',
  'next-run',
  'name',
  'recently-changed',
];

export const WORKFLOW_LIBRARY_SORT_LABELS: Readonly<
  Record<WorkflowLibrarySort, string>
> = {
  'recently-run': 'Recently run',
  'next-run': 'Next run',
  name: 'Name',
  'recently-changed': 'Recently changed',
};

export type WorkflowLibraryProjectScope =
  | { readonly kind: 'no-worktree' }
  | {
      readonly kind: 'worktree';
      readonly projectName: string;
      readonly worktreeName: string;
      readonly hasProjectPipelines: boolean;
    };

export const WORKFLOW_LIBRARY_NO_WORKTREE_SCOPE =
  'Project pipelines appear after you select a worktree.';

export function describeOtherWorktreePipelines(
  count: number,
  complete = true,
): string {
  const noun =
    count === 1
      ? '1 project pipeline in another worktree of'
      : `${String(count)} project pipelines in other worktrees of`;
  return complete ? noun : `At least ${noun}`;
}

function matchesStatus(
  row: WorkflowLibraryRow,
  status: WorkflowLibraryStatusFilter,
): boolean {
  switch (status) {
    case 'on':
      return row.enabled === true;
    case 'off':
      return row.enabled === false;
    case 'attention':
      return row.attention !== undefined;
    case 'running':
      return row.lastRun?.state === 'running';
  }
}

function rowProjects(row: WorkflowLibraryRow): readonly string[] {
  return row.scheduleProjectIds ?? [row.projectId ?? WORKFLOW_NO_PROJECT];
}

function matchesProject(row: WorkflowLibraryRow, project: string): boolean {
  return rowProjects(row).includes(project);
}

function matchesQuery(row: WorkflowLibraryRow, query: string): boolean {
  const terms = query.trim().toLowerCase().split(/\s+/);
  const text = [
    row.name,
    row.triggerText,
    row.summary,
    row.searchText ?? '',
    row.description ?? '',
    row.sourceLabel ?? '',
    row.sourceDetail ?? '',
    row.projectName ?? '',
  ]
    .join('\n')
    .toLowerCase();
  return terms.every((term) => text.includes(term));
}

function runsInBotId(row: WorkflowLibraryRow): string | undefined {
  return row.runsIn?.kind === 'bot' ? row.runsIn.botId : undefined;
}

export function filterLibraryRows(
  rows: readonly WorkflowLibraryRow[],
  filters: WorkflowLibraryFilters,
): readonly WorkflowLibraryRow[] {
  return rows.filter((row) => {
    if (
      filters.triggers.length > 0 &&
      !row.triggers.some((trigger) => filters.triggers.includes(trigger))
    ) {
      return false;
    }
    if (filters.status !== null && !matchesStatus(row, filters.status)) {
      return false;
    }
    if (filters.project !== null && !matchesProject(row, filters.project)) {
      return false;
    }
    if (filters.source !== null && row.source !== filters.source) return false;
    if (filters.madeBy !== null && makerFilterOf(row.madeBy) !== filters.madeBy)
      return false;
    if (filters.bot !== null && runsInBotId(row) !== filters.bot) return false;
    return filters.query.trim() === '' || matchesQuery(row, filters.query);
  });
}

export interface WorkflowLibraryFacetCounts {
  readonly triggers: Readonly<Record<WorkflowTriggerKind, number>>;
  readonly statuses: Readonly<Record<WorkflowLibraryStatusFilter, number>>;
  readonly sources: Readonly<Record<WorkflowLibrarySource, number>>;
  readonly makers: Readonly<Record<WorkflowLibraryMakerFilter, number>>;
  readonly projects: Readonly<Record<string, number>>;
  readonly bots: Readonly<Record<string, number>>;
}

export function countLibraryFacets(
  rows: readonly WorkflowLibraryRow[],
): WorkflowLibraryFacetCounts {
  const triggers: Record<WorkflowTriggerKind, number> = {
    schedule: 0,
    once: 0,
    manual: 0,
    'plan-approved': 0,
    'task-ready': 0,
    workflow: 0,
  };
  const statuses: Record<WorkflowLibraryStatusFilter, number> = {
    on: 0,
    off: 0,
    attention: 0,
    running: 0,
  };
  const sources: Record<WorkflowLibrarySource, number> = {
    mine: 0,
    project: 0,
    'built-in': 0,
    shared: 0,
  };
  const makers: Record<WorkflowLibraryMakerFilter, number> = {
    you: 0,
    agents: 0,
    bots: 0,
  };
  const projects: Record<string, number> = {};
  const bots: Record<string, number> = {};
  for (const row of rows) {
    const botId = runsInBotId(row);
    if (botId !== undefined) bots[botId] = (bots[botId] ?? 0) + 1;
    for (const trigger of new Set(row.triggers)) triggers[trigger] += 1;
    for (const status of WORKFLOW_LIBRARY_STATUS_FILTERS) {
      if (matchesStatus(row, status)) statuses[status] += 1;
    }
    sources[row.source] += 1;
    const maker = makerFilterOf(row.madeBy);
    if (maker !== undefined) makers[maker] += 1;
    for (const project of new Set(rowProjects(row))) {
      projects[project] = (projects[project] ?? 0) + 1;
    }
  }
  return { triggers, statuses, sources, makers, projects, bots };
}

function compareNames(a: WorkflowLibraryRow, b: WorkflowLibraryRow): number {
  const byName = a.name.localeCompare(b.name);
  return byName !== 0 ? byName : a.key.localeCompare(b.key);
}

function compareNewestFirst(
  a: WorkflowLibraryRow,
  b: WorkflowLibraryRow,
  value: (row: WorkflowLibraryRow) => number | undefined,
): number {
  const valueA = value(a);
  const valueB = value(b);
  if (valueA === undefined && valueB === undefined) return compareNames(a, b);
  if (valueA === undefined) return 1;
  if (valueB === undefined) return -1;
  return valueA !== valueB ? valueB - valueA : compareNames(a, b);
}

export function sortLibraryRows(
  rows: readonly WorkflowLibraryRow[],
  sort: WorkflowLibrarySort,
): readonly WorkflowLibraryRow[] {
  const sorted = [...rows];
  switch (sort) {
    case 'recently-run':
      return sorted.sort((a, b) =>
        compareNewestFirst(a, b, (row) =>
          row.lastRun === undefined
            ? undefined
            : (row.lastRun.at ?? Number.POSITIVE_INFINITY),
        ),
      );
    case 'next-run':
      return sorted.sort((a, b) => {
        if (a.nextRunAt === undefined && b.nextRunAt === undefined) {
          return compareNames(a, b);
        }
        if (a.nextRunAt === undefined) return 1;
        if (b.nextRunAt === undefined) return -1;
        return a.nextRunAt !== b.nextRunAt
          ? a.nextRunAt - b.nextRunAt
          : compareNames(a, b);
      });
    case 'name':
      return sorted.sort(compareNames);
    case 'recently-changed':
      return sorted.sort((a, b) =>
        compareNewestFirst(a, b, (row) => row.changedAt),
      );
  }
}

export const RUNS_LIBRARY_PREVIEW_LIMIT = 3;

export function selectRunsLibraryPreview(
  rows: readonly WorkflowLibraryRow[],
  sort: WorkflowLibrarySort,
  limit: number = RUNS_LIBRARY_PREVIEW_LIMIT,
): readonly WorkflowLibraryRow[] {
  const sorted = sortLibraryRows(
    rows.filter((row) => row.installable !== true),
    sort,
  );
  return [
    ...sorted.filter((row) => row.source !== 'built-in'),
    ...sorted.filter((row) => row.source === 'built-in'),
  ].slice(0, limit);
}

export type WorkflowLibraryGroupKind =
  | 'not-added'
  | 'not-scheduled'
  | 'bot'
  | 'project'
  | 'several'
  | 'other-schedules';

export type WorkflowLibraryFixedGroupKind = Exclude<
  WorkflowLibraryGroupKind,
  'bot' | 'project'
>;

export type WorkflowLibraryGroup =
  | {
      readonly kind: 'bot';
      readonly key: string;
      readonly botId: string;
      readonly name?: string;
    }
  | {
      readonly kind: 'project';
      readonly key: string;
      readonly projectId: string;
      readonly name: string;
    }
  | { readonly kind: WorkflowLibraryFixedGroupKind; readonly key: string };

export const WORKFLOW_LIBRARY_GROUP_LABELS: Readonly<
  Record<WorkflowLibraryFixedGroupKind, string>
> = {
  several: 'Several places',
  'other-schedules': 'Other schedules',
  'not-scheduled': 'Not scheduled',
  'not-added': 'Shared, not added',
};

export const WORKFLOW_LIBRARY_UNNAMED_BOT_LABEL = 'A Bot';

const FIXED_GROUP_ORDER: readonly WorkflowLibraryFixedGroupKind[] = [
  'several',
  'other-schedules',
  'not-scheduled',
  'not-added',
];

export const WORKFLOW_LIBRARY_GROUP_ROW_LIMIT = 10;
export const WORKFLOW_LIBRARY_LONE_GROUP_ROW_LIMIT = 25;
export const WORKFLOW_LIBRARY_GROUP_REVEAL_STEP = 25;

export function libraryRowHasSchedule(row: WorkflowLibraryRow): boolean {
  return (
    row.triggers.includes('schedule') ||
    row.triggers.includes('once') ||
    row.scheduleCounts !== undefined
  );
}

function fixedGroup(kind: WorkflowLibraryFixedGroupKind): WorkflowLibraryGroup {
  return { kind, key: kind };
}

export function libraryGroupOfRunsIn(
  runsIn: WorkflowLibraryRunsIn | undefined,
): WorkflowLibraryGroup {
  if (runsIn?.kind === 'bot') {
    return {
      kind: 'bot',
      key: `bot:${runsIn.botId}`,
      botId: runsIn.botId,
      ...(runsIn.name !== undefined ? { name: runsIn.name } : {}),
    };
  }
  if (runsIn?.kind === 'project' && runsIn.name !== undefined) {
    return {
      kind: 'project',
      key: `project:${runsIn.projectId}`,
      projectId: runsIn.projectId,
      name: runsIn.name,
    };
  }
  if (runsIn?.kind === 'several') return fixedGroup('several');
  return fixedGroup('other-schedules');
}

export function libraryGroupOf(row: WorkflowLibraryRow): WorkflowLibraryGroup {
  if (row.installable === true) return fixedGroup('not-added');
  if (!libraryRowHasSchedule(row)) return fixedGroup('not-scheduled');
  return libraryGroupOfRunsIn(row.runsIn);
}

export interface WorkflowLibraryGroupRows<Row = WorkflowLibraryRow> {
  readonly group: WorkflowLibraryGroup;
  readonly rows: readonly Row[];
}

export function groupByLibraryGroup<Row>(
  items: readonly Row[],
  groupOf: (item: Row) => WorkflowLibraryGroup,
): readonly WorkflowLibraryGroupRows<Row>[] {
  const placed = new Map<
    string,
    { group: WorkflowLibraryGroup; rows: Row[] }
  >();
  for (const item of items) {
    const group = groupOf(item);
    const known = placed.get(group.key);
    if (known) known.rows.push(item);
    else placed.set(group.key, { group, rows: [item] });
  }
  const all = [...placed.values()];
  const places = all.filter(
    ({ group }) => group.kind === 'bot' || group.kind === 'project',
  );
  const fixed = FIXED_GROUP_ORDER.flatMap((kind) =>
    all.filter(({ group }) => group.kind === kind),
  );
  return [...places, ...fixed];
}

export function groupLibraryRows(
  sortedRows: readonly WorkflowLibraryRow[],
): readonly WorkflowLibraryGroupRows[] {
  return groupByLibraryGroup(sortedRows, libraryGroupOf);
}

export function libraryGroupRowLimit(groupCount: number): number {
  return groupCount <= 1
    ? WORKFLOW_LIBRARY_LONE_GROUP_ROW_LIMIT
    : WORKFLOW_LIBRARY_GROUP_ROW_LIMIT;
}

export type WorkflowLibraryDetailFragment =
  | { readonly kind: 'ask'; readonly botId: string }
  | { readonly kind: 'runs'; readonly workflow: string }
  | { readonly kind: 'summary'; readonly text: string }
  | { readonly kind: 'description'; readonly text: string }
  | { readonly kind: 'gate' }
  | {
      readonly kind: 'source';
      readonly label: string;
      readonly isPerson: boolean;
      readonly detail?: string;
    }
  | {
      readonly kind: 'maker';
      readonly line: 'made' | 'changed' | 'added';
      readonly maker: WorkflowLibraryMaker;
    };

export const WORKFLOW_LIBRARY_GATE_TEXT = 'Only if its If command passes';

export function describeUnselectableLibraryRow(
  row: WorkflowLibraryRow,
): string {
  if (row.scheduleCounts !== undefined)
    return `Has ${String(row.scheduleCounts.total)} schedules. Switch them on its page.`;
  if (row.installable === true) return 'Not added yet';
  return "Can't be turned on or off";
}

function sameName(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

function askedBotId(row: WorkflowLibraryRow): string | undefined {
  if (row.askBotId !== undefined) return row.askBotId;
  const steps = row.steps.filter((step) => step !== 'gate');
  return steps.length === 1 && steps[0] === 'advisor'
    ? APP_ADVISOR_BOT_ID
    : undefined;
}

function whatItDoes(
  row: WorkflowLibraryRow,
  group: WorkflowLibraryGroup,
): WorkflowLibraryDetailFragment | undefined {
  const botId = askedBotId(row);
  if (botId !== undefined) {
    return group.kind === 'bot' && group.botId === botId
      ? undefined
      : { kind: 'ask', botId };
  }
  if (row.runsWorkflow !== undefined) {
    return sameName(row.runsWorkflow, row.name)
      ? undefined
      : { kind: 'runs', workflow: row.runsWorkflow };
  }
  if (!libraryRowHasSchedule(row) && row.description) {
    return { kind: 'description', text: row.description };
  }
  return row.summary ? { kind: 'summary', text: row.summary } : undefined;
}

export function describeLibraryRowDetail(
  row: WorkflowLibraryRow,
  group: WorkflowLibraryGroup,
): readonly WorkflowLibraryDetailFragment[] {
  const what = whatItDoes(row, group);
  const gate: WorkflowLibraryDetailFragment | undefined =
    row.steps[0] === 'gate' ? { kind: 'gate' } : undefined;
  const source: WorkflowLibraryDetailFragment | undefined = row.sourceLabel
    ? {
        kind: 'source',
        label: row.sourceLabel,
        isPerson: row.sourceIsPerson === true,
        ...(row.sourceDetail ? { detail: row.sourceDetail } : {}),
      }
    : undefined;
  const madeByGroup =
    row.madeBy?.kind === 'bot' &&
    group.kind === 'bot' &&
    group.botId === row.madeBy.botId;
  const makers: WorkflowLibraryDetailFragment[] = [];
  if (row.madeBy && !madeByGroup)
    makers.push({ kind: 'maker', line: 'made', maker: row.madeBy });
  if (row.changedBy)
    makers.push({ kind: 'maker', line: 'changed', maker: row.changedBy });
  if (row.addedBy)
    makers.push({ kind: 'maker', line: 'added', maker: row.addedBy });
  const ordered = libraryRowHasSchedule(row)
    ? [what, gate, source]
    : [source, what, gate];
  return [
    ...ordered.filter(
      (fragment): fragment is WorkflowLibraryDetailFragment =>
        fragment !== undefined,
    ),
    ...makers,
  ];
}

export function truncateStepChain(
  steps: readonly WorkflowStepGlyph[],
  limit = 3,
): { readonly shown: readonly WorkflowStepGlyph[]; readonly more: number } {
  const shown = steps.slice(0, limit);
  return { shown, more: steps.length - shown.length };
}

const PIPELINE_TRIGGER_PHRASES: Readonly<
  Record<'plan-approved' | 'task-ready', string>
> = {
  'plan-approved': 'a plan is approved',
  'task-ready': 'a task is ready',
};

export function describePipelineTriggers(
  triggers: readonly WorkflowTriggerKind[],
): string {
  const events: string[] = [];
  if (triggers.includes('plan-approved')) {
    events.push(PIPELINE_TRIGGER_PHRASES['plan-approved']);
  }
  if (triggers.includes('task-ready')) {
    events.push(PIPELINE_TRIGGER_PHRASES['task-ready']);
  }
  const starts = [
    ...(triggers.includes('manual') ? ['Manual'] : []),
    ...(triggers.includes('workflow')
      ? [WORKFLOW_TRIGGER_LABELS.workflow]
      : []),
  ].join(', ');
  if (events.length === 0) return starts || 'Manual';
  const phrase = events.join(' or ');
  return starts ? `${starts}, or when ${phrase}` : `When ${phrase}`;
}

export function pipelineTriggerKinds(
  types: readonly PipelineTriggerType[],
): readonly WorkflowTriggerKind[] {
  const triggers: WorkflowTriggerKind[] = [];
  if (types.includes('dispatch')) triggers.push('manual');
  if (types.includes('plan_ready')) triggers.push('plan-approved');
  if (types.includes('task_ready')) triggers.push('task-ready');
  if (types.includes('workflow')) triggers.push('workflow');
  return triggers.length === 0 ? ['manual'] : triggers;
}

export function describeStepCount(count: number): string {
  return `${String(count)} ${count === 1 ? 'step' : 'steps'}`;
}

export function describeRunUnavailable(
  triggers: readonly WorkflowTriggerKind[],
): string {
  const events: string[] = [];
  if (triggers.includes('plan-approved')) events.push('an approved plan');
  if (triggers.includes('task-ready')) events.push('a new task');
  return events.length === 0
    ? WORKFLOW_RUN_UNAVAILABLE_HERE
    : `Starts from ${events.join(' or ')}`;
}

const TRIGGER_FILTER_PHRASES: Readonly<Record<WorkflowTriggerKind, string>> = {
  schedule: 'a schedule',
  once: 'a one-time trigger',
  manual: 'a manual trigger',
  'plan-approved': 'a plan-approved trigger',
  'task-ready': 'a task-ready trigger',
  workflow: 'a Workflow trigger',
};

export function describeNoLibraryMatches(
  filters: WorkflowLibraryFilters,
): string {
  const query = filters.query.trim();
  const parts: string[] = ['No workflows match'];
  if (query !== '') parts.push(`"${query}"`);
  const trigger =
    filters.triggers.length === 1 ? filters.triggers[0] : undefined;
  if (trigger !== undefined) {
    parts.push(`with ${TRIGGER_FILTER_PHRASES[trigger]}`);
  }
  const others =
    filters.triggers.length > 1 ||
    filters.status !== null ||
    filters.project !== null ||
    filters.source !== null ||
    filters.madeBy !== null;
  if (query === '' && trigger === undefined) parts.push('these filters');
  else if (others) parts.push('and these filters');
  return parts.join(' ');
}

export function menuWorkflowLibraryActions(
  actions: readonly WorkflowLibraryAction[],
): readonly WorkflowLibraryAction[] {
  return LIBRARY_MENU_ORDER.filter((action) => actions.includes(action));
}

export function availableWorkflowTriggerKinds(
  capabilities: CanopyCapabilities,
): readonly WorkflowTriggerKind[] {
  if (isFeatureSurfaceAvailable(capabilities, 'workflow-automations')) {
    return WORKFLOW_TRIGGER_KINDS;
  }
  return WORKFLOW_TRIGGER_KINDS.filter(
    (trigger) => trigger !== 'schedule' && trigger !== 'once',
  );
}

export function withoutAutomationOwnedPipelines<
  T extends { id: string; source?: string },
>(pipelines: readonly T[], ownedIds: ReadonlySet<string>): T[] {
  return pipelines.filter(
    (pipeline) => pipeline.source !== 'user' || !ownedIds.has(pipeline.id),
  );
}
