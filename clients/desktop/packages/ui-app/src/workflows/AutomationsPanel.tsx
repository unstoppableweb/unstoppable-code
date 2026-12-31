'use client';

import {
  memo,
  useId,
  useMemo,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import type { AutomationsPanelVariant } from '@canopy/protocol/panels';
import { ORCHESTRATOR_LABEL, WORKTREE_UNIT_LABEL } from '@canopy/protocol';
import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import type {
  WorkflowsPanelBotView,
  WorkflowsPanelScope,
  WorkflowsPanelIntent,
  WorkflowsPanelMakerLine,
  WorkflowsPanelRowPlace,
  WorkflowsPanelTarget,
  WorkflowsPanelUpcomingEntry as UpcomingEntry,
  WorkflowsPanelLibraryRow as LibraryRow,
  WorkflowsPanelRunRow as WorkflowRunRow,
  WorkflowsPanelRunStatus as WorkflowRunStatus,
  WorkflowsPanelTypeFilter as LibraryTypeFilter,
  WorkflowsPanelWorkspace,
} from '@canopy/app-core';
import { useCanopyClient, useWorkflowsPanelFeed } from '@canopy/app-state';
import {
  Surface,
  BotGlyph,
  Button,
  Notice,
  NoticeButton,
  ListRow,
  ProjectAvatarBadge,
  SearchField,
  SegmentedControl,
  TabBar,
  Tooltip,
  ControlButton,
  EmptyState,
  useBotIdentity,
  type TabBarItem,
} from '@canopy/ui-shared/components';
import {
  BranchIcon,
  BulletListIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  CircleStopIcon,
  CircleXIcon,
  PlayCircleIcon,
  PlusIcon,
  ScheduleIcon,
  WatcherEyeIcon,
  WorkflowIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { WORKFLOW_KIND_LABELS } from '@canopy/ui-shared/lib/workflow-labels';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { WORKFLOWS_TAB_LABELS } from '@canopy/ui-shared/lib';
import type { BotMonitor } from '@canopy/protocol/canopy-core/core';
import { useBotIdentityDirectory } from '@canopy/ui-shared';
import { WORKFLOW_RUN_STATUS_LABELS } from './workflow-run-model';
import {
  useBotMonitorListing,
  type BotMonitorListing,
  type BotMonitorScope,
} from '../bots/bot-monitors-context';
import {
  BotMonitorListRow,
  BotMonitorsUncheckedNote,
} from '../bots/bot-monitor-listing';
import { BOT_MONITOR_LIST_COPY } from '../bots/bots-copy';

/** The Library's type filter: the host's kinds, and Bot monitors (CAN-8332). */
type PanelTypeFilter = LibraryTypeFilter | 'monitors';

/** The panel's tabs, in the Workflows page's order (Runs | Schedule | Library). */
type PanelTab = 'runs' | 'schedule' | 'library';

const PANEL_TABS: readonly PanelTab[] = ['runs', 'schedule', 'library'];

/** Same labels and icons as the Workflows page's tab bar. */
const PANEL_TAB_LABELS: Readonly<Record<PanelTab, string>> = {
  runs: WORKFLOWS_TAB_LABELS.workflows,
  schedule: WORKFLOWS_TAB_LABELS['workflows-schedule'],
  library: WORKFLOWS_TAB_LABELS['workflows-library'],
};

const PANEL_TAB_ICONS: Readonly<Record<PanelTab, JSX.Element>> = {
  runs: <PlayCircleIcon size="sm" />,
  schedule: <ScheduleIcon size="sm" />,
  library: <BulletListIcon size="sm" />,
};

/** A one-list preset shows that list alone, with no tab bar. */
const PRESET_TABS: Readonly<
  Record<Exclude<AutomationsPanelVariant, 'full'>, PanelTab>
> = {
  upcoming: 'schedule',
  overview: 'library',
  completed: 'runs',
};

export interface AutomationsPanelProps {
  readonly panelId: string;
  readonly variant: AutomationsPanelVariant;
  readonly projectId: string;
  readonly worktreeId: string;
  /** Host presentation intent, e.g. focus the main window after popout navigation. */
  readonly onNavigate?: () => void;
}

function EmptyRow({
  label,
  testId,
}: {
  label: string;
  testId: string;
}): JSX.Element {
  return (
    <div className="px-3 py-3 text-xs fg-secondary" data-testid={testId}>
      <span>{label}</span>
    </div>
  );
}

/** A Bot's display name: the directory's, the built-in Bot's, or "a Bot". */
function useBotName(botId: string | undefined): string | undefined {
  const identity = useBotIdentity(botId);
  if (botId === undefined) return undefined;
  return (
    identity?.name ??
    (botId === APP_ADVISOR_BOT_ID ? ORCHESTRATOR_LABEL : undefined)
  );
}

/** The header's mark: the project's avatar, or the Bot's glyph. */
function ScopeMark({
  workspace,
}: {
  readonly workspace: WorkflowsPanelWorkspace;
}): JSX.Element {
  const identity = useBotIdentity(
    workspace.kind === 'bot' ? workspace.botId : undefined,
  );
  if (workspace.kind === 'bot')
    return (
      <BotGlyph value={identity?.glyph ?? { kind: 'default' }} size="xs" />
    );
  return (
    <ProjectAvatarBadge
      kind={workspace.badge}
      size="sm"
      {...(workspace.color !== undefined ? { color: workspace.color } : {})}
      {...(workspace.temporary ? { temporary: true } : {})}
      testIdSuffix="-automations-panel"
    />
  );
}

/** A row's target, named: a Bot, a project, or several places. */
function TargetText({
  target,
}: {
  readonly target: WorkflowsPanelTarget;
}): JSX.Element {
  const botName = useBotName(target.kind === 'bot' ? target.botId : undefined);
  if (target.kind === 'several') return <span>Several places</span>;
  if (target.kind === 'bot') {
    // An unnamed Bot reads as the Library reads it. A Bot's name is
    // user-authored, so session replay masks it.
    return botName === undefined ? (
      <span>a Bot</span>
    ) : (
      <span className={REPLAY_MASK_CLASS}>{botName}</span>
    );
  }
  // A project's title is user-authored, so session replay masks it.
  return target.name === undefined ? (
    <span>another project</span>
  ) : (
    <span className={REPLAY_MASK_CLASS}>{target.name}</span>
  );
}

/** "Made by …" or "Added by …", worded as the Library words it (BOTS-17). */
function MakerText({
  maker,
}: {
  readonly maker: WorkflowsPanelMakerLine;
}): JSX.Element {
  const by = maker.by;
  const botName = useBotName(by.kind === 'bot' ? by.botId : undefined);
  let who: ReactNode;
  if (by.kind === 'you') who = 'you';
  else if (by.kind === 'bot')
    who =
      botName === undefined ? (
        'a Bot'
      ) : (
        <span className={REPLAY_MASK_CLASS}>{botName}</span>
      );
  else if (by.projectName === undefined) who = 'an agent';
  else
    who = (
      <>
        an agent in <span className={REPLAY_MASK_CLASS}>{by.projectName}</span>
      </>
    );
  return (
    <span data-testid="automations-panel-row-maker">
      {maker.line === 'made' ? 'Made by' : 'Added by'} {who}
    </span>
  );
}

/**
 * The one detail line every row shares (BOTS-19): what the row is, where it
 * runs when that is not this workspace, and who made it, joined by dots.
 */
function RowDetail({
  lead,
  place,
  tail,
}: {
  readonly lead?: ReactNode;
  readonly place: WorkflowsPanelRowPlace;
  readonly tail?: ReactNode;
}): JSX.Element | null {
  const parts: Array<{ key: string; node: ReactNode }> = [];
  if (lead !== undefined) parts.push({ key: 'lead', node: lead });
  if (place.target !== undefined)
    parts.push({
      key: 'target',
      node: (
        <span data-testid="automations-panel-row-target">
          <TargetText target={place.target} />
        </span>
      ),
    });
  if (place.maker !== undefined)
    parts.push({ key: 'maker', node: <MakerText maker={place.maker} /> });
  if (tail !== undefined) parts.push({ key: 'tail', node: tail });
  if (parts.length === 0) return null;
  return (
    <span className="block min-w-0 truncate">
      {parts.map((part, index) => (
        <span key={part.key}>
          {index > 0 ? ' · ' : null}
          {part.node}
        </span>
      ))}
    </span>
  );
}

/** The leading mark of a Schedule or Library row: its Bot, or its kind. */
function TargetMark({
  target,
  fallback,
}: {
  readonly target: WorkflowsPanelTarget | undefined;
  readonly fallback: ReactNode;
}): JSX.Element {
  const identity = useBotIdentity(
    target?.kind === 'bot' ? target.botId : undefined,
  );
  if (target?.kind === 'bot')
    return (
      <BotGlyph value={identity?.glyph ?? { kind: 'default' }} size="xs" />
    );
  return <>{fallback}</>;
}

const KIND_ICONS = {
  automation: <ScheduleIcon size="sm" aria-hidden="true" />,
  pipeline: <WorkflowIcon size="sm" aria-hidden="true" />,
  watcher: <WatcherEyeIcon size="sm" aria-hidden="true" />,
} as const;

function UpcomingSection({
  entries,
  now,
  onOpen,
}: {
  entries: readonly UpcomingEntry[];
  now: Date;
  onOpen: (activityId: string) => void;
}): JSX.Element {
  if (entries.length === 0) {
    return (
      <EmptyRow
        label="No scheduled runs coming up."
        testId="automations-panel-schedule-empty"
      />
    );
  }
  return (
    <ul
      className="flex flex-col px-1"
      data-testid="automations-panel-upcoming-list"
      aria-label="Scheduled runs"
    >
      {entries.map((entry) => {
        const occursAt = new Date(entry.occursAt);
        return (
          <li key={entry.key}>
            <ListRow
              onClick={(): void => onOpen(entry.activityId)}
              data-testid={`automations-panel-upcoming-${entry.key}`}
              title={occursAt.toLocaleString()}
              icon={
                <TargetMark
                  target={entry.target}
                  fallback={KIND_ICONS.automation}
                />
              }
              description={<RowDetail place={entry} />}
              trailing={
                <span
                  className={entry.withinSoonWindow ? 'fg-primary' : undefined}
                >
                  {formatTimeUntil(now, occursAt)}
                </span>
              }
            >
              <span className="min-w-0 truncate">{entry.name}</span>
            </ListRow>
          </li>
        );
      })}
    </ul>
  );
}

/** A Library row's status note: only what needs the person's eye. */
function libraryStatusNote(row: LibraryRow): ReactNode {
  if (row.reviewNeeded) return <span className="fg-warning">{row.status}</span>;
  if (row.kind === 'automation' && row.status === 'Disabled') return row.status;
  if (row.kind === 'watcher' && row.status !== '') return row.status;
  return undefined;
}

function OverviewSection({
  rows,
  libraryEmpty,
  monitors,
  typeFilter,
  onTypeFilterChange,
  search,
  onSearchChange,
  onOpen,
}: {
  rows: LibraryRow[];
  /** The scope has no workflow, watcher or monitor at all, before any filter. */
  libraryEmpty: boolean;
  /** The scope's Bot monitors, listed after its watchers (CAN-8332). */
  monitors: {
    readonly listing: BotMonitorListing;
    readonly rows: readonly BotMonitor[];
    readonly stop: ReturnType<typeof useBotMonitorListing>['stop'];
    readonly openTask: ReturnType<typeof useBotMonitorListing>['openTask'];
  };
  typeFilter: PanelTypeFilter;
  onTypeFilterChange: (filter: PanelTypeFilter) => void;
  search: string;
  onSearchChange: (value: string) => void;
  onOpen: (row: LibraryRow) => void;
}): JSX.Element {
  const filters: Array<{ value: PanelTypeFilter; label: string }> = [
    { value: 'all', label: 'All' },
    { value: 'automations', label: WORKFLOW_KIND_LABELS.automation },
    { value: 'pipelines', label: WORKFLOW_KIND_LABELS.pipeline },
    { value: 'watchers', label: 'Watchers' },
    // Only while this window lists Bot monitors (Bots on).
    ...(monitors.listing.status === 'off'
      ? []
      : [{ value: 'monitors' as const, label: BOT_MONITOR_LIST_COPY.filter }]),
  ];
  const showMonitors = typeFilter === 'all' || typeFilter === 'monitors';
  const monitorsUnchecked =
    showMonitors && monitors.listing.status === 'failed';
  const stopMonitor = monitors.stop;
  const monitorRows =
    showMonitors && stopMonitor !== null
      ? monitors.rows.map((monitor) => (
          <li
            key={`monitor:${monitor.botId}:${monitor.projectId}:${monitor.taskId}`}
          >
            <BotMonitorListRow
              monitor={monitor}
              onStop={stopMonitor}
              onOpenTask={monitors.openTask}
            />
          </li>
        ))
      : [];
  return (
    <div className="flex min-h-0 flex-col">
      {/* A narrow panel cannot fit the type filter beside the search: the
          search wraps to its own line, and the filter scrolls inside its
          own strip rather than covering the search. */}
      <div className="flex shrink-0 flex-wrap items-center gap-2 px-3 pb-2">
        <div
          className="min-w-0 max-w-full overflow-x-auto overflow-y-hidden"
          data-testid="automations-panel-filter-strip"
        >
          <SegmentedControl
            value={typeFilter}
            options={filters.map((filter) => ({
              value: filter.value,
              label: filter.label,
              dataTestId: `automations-panel-filter-${filter.value}`,
            }))}
            onChange={onTypeFilterChange}
            label="Library type filter"
            // At its full width inside the strip, so the track never
            // clamps under its own segments.
            width="control"
          />
        </div>
        <SearchField
          value={search}
          onValueChange={onSearchChange}
          placeholder="Filter by name"
          aria-label="Filter by name"
          data-testid="automations-panel-search"
          className="min-w-40 flex-1"
        />
      </div>
      {libraryEmpty ? (
        <EmptyRow
          label="No workflows or watchers yet."
          testId="automations-panel-library-empty"
        />
      ) : rows.length === 0 &&
        monitorRows.length === 0 &&
        !monitorsUnchecked ? (
        <EmptyRow
          label={
            monitors.listing.status === 'off'
              ? 'No workflows or watchers match.'
              : BOT_MONITOR_LIST_COPY.noMatch
          }
          testId="automations-panel-library-no-match"
        />
      ) : (
        <ul
          className="flex flex-col px-1"
          data-testid="automations-panel-overview-body"
          aria-label="Workflows and watchers"
        >
          {rows.map((row) => (
            <li key={row.key}>
              <ListRow
                onClick={(): void => onOpen(row)}
                data-testid={`automations-panel-overview-${row.kind}-${row.id}`}
                {...(row.title ? { title: row.title } : {})}
                icon={
                  <TargetMark
                    target={row.target}
                    fallback={KIND_ICONS[row.kind]}
                  />
                }
                description={
                  <RowDetail
                    lead={WORKFLOW_KIND_LABELS[row.kind]}
                    place={row}
                    tail={libraryStatusNote(row)}
                  />
                }
                trailing={row.trigger}
              >
                <span className="min-w-0 truncate">{row.name}</span>
              </ListRow>
            </li>
          ))}
          {monitorRows}
          {monitorsUnchecked ? (
            <li>
              <BotMonitorsUncheckedNote />
            </li>
          ) : null}
        </ul>
      )}
    </div>
  );
}

/** The result glyph that leads a Runs row, colored by how the run stands. */
function RunResultMark({
  status,
}: {
  readonly status: WorkflowRunStatus;
}): JSX.Element {
  switch (status) {
    case 'failure':
    case 'delivery-failed':
      return (
        <CircleXIcon size="sm" className="fg-destructive" aria-hidden="true" />
      );
    case 'skipped':
    case 'canceled':
    case 'missed':
      return (
        <CircleStopIcon size="sm" className="fg-tertiary" aria-hidden="true" />
      );
    case 'queued':
    case 'running':
    case 'waiting':
    case 'watching':
      return (
        <CircleDashedIcon size="sm" className="fg-info" aria-hidden="true" />
      );
    case 'success':
    case 'fired':
      return (
        <CircleCheckIcon size="sm" className="fg-success" aria-hidden="true" />
      );
  }
}

function RunsSection({
  rows,
  loading,
  error,
  onRetry,
  onOpen,
}: {
  rows: readonly WorkflowRunRow[];
  /** The run history has not loaded yet; an empty list says nothing. */
  loading: boolean;
  /** The run history could not be listed. */
  error: string | null;
  onRetry: () => void;
  onOpen: (row: WorkflowRunRow) => void;
}): JSX.Element {
  if (error !== null) {
    return (
      <div className="p-3">
        <Notice
          errorSource="automations-panel-runs-error"
          intent="destructive"
          data-testid="automations-panel-runs-error"
          title="Couldn't load workflow runs."
          actions={
            <NoticeButton
              variant="primary"
              data-testid="automations-panel-runs-retry"
              onClick={onRetry}
            >
              Try again
            </NoticeButton>
          }
        >
          {error}
        </Notice>
      </div>
    );
  }
  if (rows.length === 0 && loading) {
    return (
      <div
        data-testid="automations-panel-runs-loading"
        className="px-3 py-3 text-xs fg-secondary"
      >
        Loading runs…
      </div>
    );
  }
  if (rows.length === 0) {
    return (
      <EmptyRow
        label="No workflow runs or watcher fires yet."
        testId="automations-panel-runs-empty"
      />
    );
  }
  return (
    <ul
      className="flex flex-col px-1"
      data-testid="automations-panel-completed-body"
      aria-label="Workflow runs"
    >
      {rows.map((row) => {
        // The feed sorts by when a run started, as the page does.
        const at = row.startedAt ?? row.endedAt;
        return (
          <li key={row.key}>
            <ListRow
              onClick={(): void => onOpen(row)}
              data-testid={`automations-panel-completed-${row.key}`}
              icon={<RunResultMark status={row.status} />}
              description={
                <RowDetail
                  lead={
                    <span data-testid="automations-panel-run-status">
                      {WORKFLOW_RUN_STATUS_LABELS[row.status]}
                    </span>
                  }
                  place={row}
                />
              }
              trailing={at !== undefined ? formatRanAt(new Date(at)) : ''}
              {...(at !== undefined
                ? { title: new Date(at).toLocaleString() }
                : {})}
            >
              <span className="min-w-0 truncate">{row.name}</span>
            </ListRow>
          </li>
        );
      })}
    </ul>
  );
}

const BOT_VIEW_OPTIONS: ReadonlyArray<{
  readonly value: WorkflowsPanelBotView;
  readonly label: string;
  readonly dataTestId: string;
}> = [
  {
    value: 'runs-in',
    label: 'Runs in this Bot',
    dataTestId: 'automations-panel-bot-view-runs-in',
  },
  {
    value: 'made-by',
    label: 'Made by this Bot',
    dataTestId: 'automations-panel-bot-view-made-by',
  },
];

/** Shared workspace panel. Hosts supply their data and navigation through the client. */
export const AutomationsPanel = memo(function AutomationsPanel({
  panelId,
  variant,
  projectId,
  worktreeId,
  onNavigate,
}: AutomationsPanelProps): JSX.Element {
  const client = useCanopyClient();
  const [worktreeOnly, setWorktreeOnly] = useState(true);
  const [botView, setBotView] = useState<WorkflowsPanelBotView>('runs-in');
  // Runs first, like the Workflows page. The pick lasts the panel's lifetime.
  const [pickedTab, setPickedTab] = useState<PanelTab>('runs');
  const tabIdPrefix = useId();
  const [pickedTypeFilter, setTypeFilter] = useState<PanelTypeFilter>('all');
  const [search, setSearch] = useState('');
  const scope: WorkflowsPanelScope = {
    panelId,
    projectId,
    worktreeId,
    worktreeOnly,
    botView,
  };
  const { available, header, snapshot } = useWorkflowsPanelFeed(scope);
  // A Bot workspace lists that Bot's monitors in every project; a project
  // lists every live Bot's monitors of its tasks (CAN-8332).
  const monitorBotId =
    header?.workspace?.kind === 'bot' ? header.workspace.botId : undefined;
  const headerLoaded = header !== null;
  const monitorScope = useMemo(
    (): BotMonitorScope | null =>
      !headerLoaded
        ? null
        : monitorBotId !== undefined
          ? { botId: monitorBotId }
          : { projectId },
    [headerLoaded, monitorBotId, projectId],
  );
  const botMonitors = useBotMonitorListing(monitorScope);
  // The Monitors filter shows only while Bots lists monitors; once Bots
  // turns off, a picked Monitors falls back to All.
  const typeFilter: PanelTypeFilter =
    pickedTypeFilter === 'monitors' && botMonitors.listing.status === 'off'
      ? 'all'
      : pickedTypeFilter;
  const overviewRows = useMemo(() => {
    const needle = search.trim().toLowerCase();
    if (typeFilter === 'monitors') return [];
    return (snapshot?.library ?? []).filter(
      (row) =>
        (typeFilter === 'all' ||
          row.kind ===
            (typeFilter === 'automations'
              ? 'automation'
              : typeFilter === 'pipelines'
                ? 'pipeline'
                : 'watcher')) &&
        row.searchName.toLowerCase().includes(needle),
    );
  }, [snapshot, typeFilter, search]);
  const botDirectory = useBotIdentityDirectory();
  const monitorRows = useMemo((): readonly BotMonitor[] => {
    if (botMonitors.listing.status !== 'ready') return [];
    const needle = search.trim().toLowerCase();
    return botMonitors.listing.monitors.filter((monitor) =>
      `${monitor.title ?? ''} ${botDirectory?.get(monitor.botId)?.name ?? ''}`
        .toLowerCase()
        .includes(needle),
    );
  }, [botMonitors.listing, botDirectory, search]);
  const monitorCount =
    botMonitors.listing.status === 'ready'
      ? botMonitors.listing.monitors.length
      : botMonitors.listing.status === 'failed'
        ? 1
        : 0;
  const dispatch = (intent: WorkflowsPanelIntent, navigate = false): void => {
    client.workflowsPanel?.dispatch(scope, intent);
    if (navigate) onNavigate?.();
  };
  const openRuns = (id: string): void =>
    dispatch({ kind: 'activity', id }, true);
  const openCreate = (): void => dispatch({ kind: 'create' }, true);
  const openRunRow = (row: WorkflowRunRow): void =>
    dispatch({ kind: 'run', key: row.key }, row.kind !== 'watcher');
  const retryHydration = (): void => dispatch({ kind: 'retry' });
  const retryRuns = (): void => dispatch({ kind: 'retry-runs' });
  const loadErrors = snapshot?.loadErrors ?? [];
  const dataLoading = snapshot === null || snapshot.loading;
  const upcomingEntries = snapshot?.upcoming ?? [];
  const runRows = snapshot?.runs ?? [];
  const now = new Date(snapshot?.now ?? Date.now());
  const isCowork = header?.hasWorktrees !== true;
  const worktreeLabel = header?.worktreeLabel ?? worktreeId;
  const botViews = header?.botViews === true;
  const scopeBotId =
    header?.workspace?.kind === 'bot' ? header.workspace.botId : undefined;
  const scopeBotName = useBotName(scopeBotId);
  // Nothing at all in this scope: no workflow, schedule, watcher or run, and
  // nothing still loading or failed that could change that.
  const isEmpty =
    snapshot !== null &&
    upcomingEntries.length === 0 &&
    snapshot.library.length === 0 &&
    monitorCount === 0 &&
    runRows.length === 0 &&
    !snapshot.runsLoading &&
    snapshot.runsError === null;

  const hasTabs = variant === 'full';
  const tab = variant === 'full' ? pickedTab : PRESET_TABS[variant];
  const tabElementId = (id: PanelTab): string => `${tabIdPrefix}-tab-${id}`;
  const tabPanelId = `${tabIdPrefix}-tab-panel`;
  const showTabs =
    hasTabs && loadErrors.length === 0 && !dataLoading && !isEmpty;
  const tabCounts: Readonly<Record<PanelTab, number>> = {
    runs: runRows.length,
    schedule: upcomingEntries.length,
    library:
      (snapshot?.library.length ?? 0) +
      (botMonitors.listing.status === 'ready'
        ? botMonitors.listing.monitors.length
        : 0),
  };
  const tabItems: readonly TabBarItem<PanelTab>[] = PANEL_TABS.map((id) => ({
    id,
    label: PANEL_TAB_LABELS[id],
    icon: PANEL_TAB_ICONS[id],
    count: tabCounts[id],
    dataTestId: `automations-panel-tab-${id}`,
    countTestId: `automations-panel-tab-count-${id}`,
    tabId: tabElementId(id),
  }));

  const worktreeToggleLabel = worktreeOnly
    ? `Showing workflows for this ${WORKTREE_UNIT_LABEL.toLowerCase()} only — click to show the whole project`
    : `Showing all project workflows — click to show only this ${WORKTREE_UNIT_LABEL.toLowerCase()}`;

  return (
    <div
      data-testid="automations-panel"
      data-variant={variant}
      className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden"
    >
      {!available ? (
        <EmptyState
          testId="automations-panel-unavailable"
          title="Workflows aren't available in this workspace yet"
        />
      ) : (
        <>
          <Surface
            variant="section"
            boundary={showTabs ? 'none' : 'bottom'}
            className="shrink-0"
          >
            <div className="flex shrink-0 items-center justify-between gap-2 px-3 py-2">
              <div
                className="flex min-w-0 items-center gap-2 text-xs fg-secondary"
                data-testid="automations-panel-scope"
              >
                {header?.workspace !== undefined ? (
                  <span
                    className="inline-flex shrink-0"
                    data-testid="automations-panel-scope-mark"
                    data-scope-kind={header.workspace.kind}
                  >
                    <ScopeMark workspace={header.workspace} />
                  </span>
                ) : null}
                <span className="min-w-0 truncate">
                  {/* A Bot's name and a project's title are user-authored. */}
                  <span className={REPLAY_MASK_CLASS}>
                    {scopeBotName ?? header?.workspaceLabel ?? projectId}
                  </span>
                  {!isCowork && worktreeOnly ? (
                    <span className="fg-secondary"> · {worktreeLabel}</span>
                  ) : null}
                </span>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                {!isCowork && (
                  <Tooltip label={worktreeToggleLabel} delay="long">
                    <ControlButton
                      presentation="icon-toggle"
                      appearance={{ pressed: worktreeOnly }}
                      aria-pressed={worktreeOnly}
                      aria-label={worktreeToggleLabel}
                      onClick={(): void => setWorktreeOnly((prev) => !prev)}
                      data-testid="automations-panel-worktree-toggle"
                    >
                      {<BranchIcon size="sm" aria-hidden="true" />}
                    </ControlButton>
                  </Tooltip>
                )}
                {header?.canCreate && (
                  <Tooltip label="New workflow">
                    <Button
                      variant="ghost"
                      size="compact"
                      iconOnly
                      aria-label="New workflow"
                      onClick={openCreate}
                      data-testid="automations-panel-add"
                    >
                      <PlusIcon size="sm" aria-hidden="true" />
                    </Button>
                  </Tooltip>
                )}
              </div>
            </div>
            {botViews ? (
              <div
                className="flex shrink-0 px-3 pb-2"
                data-testid="automations-panel-bot-view"
              >
                <SegmentedControl
                  value={botView}
                  options={BOT_VIEW_OPTIONS}
                  onChange={setBotView}
                  label="Which workflows of this Bot"
                  width="fill"
                />
              </div>
            ) : null}
            {showTabs ? (
              <div className="flex px-3">
                <TabBar
                  items={tabItems}
                  value={tab}
                  onChange={setPickedTab}
                  label="Workflows"
                  panelId={tabPanelId}
                  scrollable
                  dataTestId="automations-panel-tabs"
                  className="min-w-0 flex-1"
                />
              </div>
            ) : null}
          </Surface>
          <div className="min-h-0 flex-1 overflow-y-auto">
            {loadErrors.length > 0 ? (
              <div className="shrink-0 p-3">
                <Notice
                  errorSource="automations-panel-load-error"
                  intent="destructive"
                  data-testid="automations-panel-load-error"
                  className=""
                  title="Couldn't load workflows."
                  actions={
                    <NoticeButton
                      variant="primary"
                      data-testid="automations-panel-retry"
                      onClick={retryHydration}
                    >
                      Try again
                    </NoticeButton>
                  }
                >
                  {loadErrors.join(' ')}
                </Notice>
              </div>
            ) : dataLoading ? (
              <div
                data-testid="automations-panel-loading"
                className="flex h-full min-h-24 items-center justify-center px-3 py-6 text-xs fg-secondary"
              >
                Loading workflows…
              </div>
            ) : isEmpty ? (
              <EmptyState
                testId="automations-panel-empty"
                icon={<WorkflowIcon size="md" aria-hidden="true" />}
                title={
                  botViews && botView === 'made-by'
                    ? 'This Bot hasn’t made any workflows yet'
                    : 'No workflows here yet'
                }
                subtitle={
                  header?.canCreate
                    ? 'A workflow runs on a schedule or when something happens. Create one, or ask an agent to make one.'
                    : 'A workflow runs on a schedule or when something happens. Ask an agent to make one.'
                }
                action={
                  header?.canCreate ? (
                    <Button
                      variant="secondary"
                      size="compact"
                      leadingIcon
                      onClick={openCreate}
                      data-testid="automations-panel-empty-add"
                    >
                      <PlusIcon size="sm" aria-hidden="true" />
                      New workflow
                    </Button>
                  ) : undefined
                }
              />
            ) : (
              <div
                {...(hasTabs
                  ? {
                      role: 'tabpanel',
                      id: tabPanelId,
                      'aria-labelledby': tabElementId(tab),
                    }
                  : {})}
                data-testid="automations-panel-tab-panel"
                data-tab={tab}
                className="pt-1"
              >
                {tab === 'schedule' ? (
                  <UpcomingSection
                    entries={upcomingEntries}
                    now={now}
                    onOpen={openRuns}
                  />
                ) : tab === 'library' ? (
                  <OverviewSection
                    rows={overviewRows}
                    libraryEmpty={
                      (snapshot?.library.length ?? 0) + monitorCount === 0
                    }
                    monitors={{
                      listing: botMonitors.listing,
                      rows: monitorRows,
                      stop: botMonitors.stop,
                      openTask: botMonitors.openTask,
                    }}
                    typeFilter={typeFilter}
                    onTypeFilterChange={setTypeFilter}
                    search={search}
                    onSearchChange={setSearch}
                    onOpen={(row): void =>
                      dispatch(
                        { kind: 'library', key: row.key },
                        row.kind !== 'watcher',
                      )
                    }
                  />
                ) : (
                  <RunsSection
                    rows={runRows}
                    loading={snapshot?.runsLoading ?? true}
                    error={snapshot?.runsError ?? null}
                    onRetry={retryRuns}
                    onOpen={openRunRow}
                  />
                )}
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
});

/** Same minute-rounded Schedule labels as the desktop panel. */
function formatTimeUntil(now: Date, occursAt: Date): string {
  const deltaMs = occursAt.getTime() - now.getTime();
  if (deltaMs <= 30_000) return 'now';
  const minutes = Math.round(deltaMs / 60_000);
  if (minutes < 60) return `in ${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    const remainder = minutes % 60;
    return remainder > 0 ? `in ${hours}h ${remainder}m` : `in ${hours}h`;
  }
  return `in ${Math.floor(hours / 24)}d`;
}

/** When a run ran, short enough for a row's trailing slot. */
function formatRanAt(at: Date): string {
  return at.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}
