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
  WorkflowsPanelKind,
  WorkflowsPanelMakerLine,
  WorkflowsPanelRowPlace,
  WorkflowsPanelTab as PanelTab,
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
  ListRowStatic,
  ProjectAvatarBadge,
  SearchField,
  SegmentedControl,
  TabBar,
  Tooltip,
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
import { FieldError } from '@canopy/ui-shared/primitives/Field';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { WORKFLOWS_TAB_LABELS } from '@canopy/ui-shared/lib';
import type { BotMonitor } from '@canopy/protocol/canopy-core/core';
import { useBotIdentityDirectory } from '@canopy/ui-shared';
import { WORKFLOW_RUN_STATUS_LABELS } from './workflow-run-model';
import { formatNextRun } from './workflow-time';
import {
  WORKFLOWS_PANEL_PENDING_LABELS,
  WorkflowsPanelRowActions,
} from './workflows-panel-row-actions';
import {
  useBotMonitorListing,
  type BotMonitorListing,
  type BotMonitorScope,
} from '../bots/bot-monitors-context';
import {
  BotMonitorListRow,
  BotMonitorsUncheckedNote,
} from '../bots/bot-monitor-listing';
import { BOT_MONITOR_LIST_COPY, BOT_SCHEDULES_COPY } from '../bots/bots-copy';
import {
  friendlyTimeZone,
  knowsTimeZone,
} from '../bots/schedules/friendly-time-zone';

type PanelTypeFilter = LibraryTypeFilter | 'monitors';

type PanelZone = string | null | undefined;

const PANEL_TABS: readonly PanelTab[] = ['runs', 'schedule', 'library'];

const PANEL_KINDS: readonly WorkflowsPanelKind[] = [
  'automation',
  'pipeline',
  'watcher',
];

const KIND_FILTERS: Readonly<
  Record<
    WorkflowsPanelKind,
    { readonly value: LibraryTypeFilter; readonly label: string }
  >
> = {
  automation: { value: 'automations', label: WORKFLOW_KIND_LABELS.automation },
  pipeline: { value: 'pipelines', label: WORKFLOW_KIND_LABELS.pipeline },
  watcher: { value: 'watchers', label: 'Watchers' },
};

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

function useBotName(botId: string | undefined): string | undefined {
  const identity = useBotIdentity(botId);
  if (botId === undefined) return undefined;
  return (
    identity?.name ??
    (botId === APP_ADVISOR_BOT_ID ? ORCHESTRATOR_LABEL : undefined)
  );
}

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
      <BotGlyph
        value={identity?.glyph ?? { kind: 'default' }}
        {...(identity === null ? {} : { botId: identity.botId })}
        size="xs"
      />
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

function TargetText({
  target,
}: {
  readonly target: WorkflowsPanelTarget;
}): JSX.Element {
  const botName = useBotName(target.kind === 'bot' ? target.botId : undefined);
  if (target.kind === 'several') return <span>Several places</span>;
  if (target.kind === 'bot') {
    return botName === undefined ? (
      <span>a Bot</span>
    ) : (
      <span className={REPLAY_MASK_CLASS}>{botName}</span>
    );
  }
  return target.name === undefined ? (
    <span>another project</span>
  ) : (
    <span className={REPLAY_MASK_CLASS}>{target.name}</span>
  );
}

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
      <BotGlyph
        value={identity?.glyph ?? { kind: 'default' }}
        {...(identity === null ? {} : { botId: identity.botId })}
        size="xs"
      />
    );
  return <>{fallback}</>;
}

const KIND_ICONS = {
  automation: <ScheduleIcon size="sm" aria-hidden="true" />,
  pipeline: <WorkflowIcon size="sm" aria-hidden="true" />,
  watcher: <WatcherEyeIcon size="sm" aria-hidden="true" />,
} as const;

function PanelRow({
  onOpen,
  ...row
}: {
  readonly onOpen: (() => void) | undefined;
  readonly 'data-testid': string;
  readonly title?: string;
  readonly icon: ReactNode;
  readonly description: ReactNode;
  readonly trailing?: ReactNode;
  readonly actions?: ReactNode;
  readonly children: ReactNode;
}): JSX.Element {
  return onOpen === undefined ? (
    <ListRowStatic {...row} actionsReveal={false} />
  ) : (
    <ListRow {...row} actionsReveal={false} onClick={onOpen} />
  );
}

function UpcomingSection({
  entries,
  now,
  zone,
  onOpen,
}: {
  entries: readonly UpcomingEntry[];
  now: Date;
  zone: PanelZone;
  onOpen: ((activityId: string) => void) | undefined;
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
            <PanelRow
              onOpen={onOpen && ((): void => onOpen(entry.activityId))}
              data-testid={`automations-panel-upcoming-${entry.key}`}
              {...exactTimeTitle(occursAt, zone)}
              icon={
                <TargetMark
                  target={entry.target}
                  fallback={KIND_ICONS.automation}
                />
              }
              description={
                <RowDetail
                  place={entry}
                  {...(typeof zone === 'string'
                    ? {
                        lead: formatNextRun(
                          entry.occursAt,
                          now.getTime(),
                          undefined,
                          zone,
                        ),
                      }
                    : {})}
                />
              }
              trailing={
                <span
                  className={entry.withinSoonWindow ? 'fg-primary' : undefined}
                >
                  {formatTimeUntil(now, occursAt)}
                </span>
              }
            >
              <span className="min-w-0 truncate">{entry.name}</span>
            </PanelRow>
          </li>
        );
      })}
    </ul>
  );
}

function libraryStatusNote(row: LibraryRow): ReactNode {
  if (row.reviewNeeded) return <span className="fg-warning">{row.status}</span>;
  if (row.kind === 'automation' && row.status === 'Disabled') return row.status;
  if (row.kind === 'watcher' && row.status !== '') return row.status;
  return undefined;
}

function LibraryRowItem({
  row,
  onOpen,
  onIntent,
}: {
  readonly row: LibraryRow;
  readonly onOpen: ((row: LibraryRow) => void) | undefined;
  readonly onIntent: (intent: WorkflowsPanelIntent) => void;
}): JSX.Element {
  const refusalId = useId();
  const controls = row.kind === 'automation' ? row.controls : undefined;
  const testId = `automations-panel-overview-${row.kind}-${row.id}`;
  const kindLabel = WORKFLOW_KIND_LABELS[row.kind];
  const lead =
    controls === undefined
      ? kindLabel
      : controls.pending !== undefined
        ? WORKFLOWS_PANEL_PENDING_LABELS[controls.pending]
        : row.trigger || kindLabel;
  return (
    <li>
      <PanelRow
        onOpen={onOpen && ((): void => onOpen(row))}
        data-testid={testId}
        {...(row.title ? { title: row.title } : {})}
        icon={
          <TargetMark target={row.target} fallback={KIND_ICONS[row.kind]} />
        }
        description={
          <RowDetail lead={lead} place={row} tail={libraryStatusNote(row)} />
        }
        {...(controls === undefined
          ? { trailing: row.trigger }
          : {
              actions: (
                <WorkflowsPanelRowActions
                  id={row.id}
                  name={row.name}
                  controls={controls}
                  onIntent={onIntent}
                />
              ),
            })}
      >
        <span className="min-w-0 truncate">{row.name}</span>
      </PanelRow>
      {controls?.refusal ? (
        <div className="px-3 pb-2">
          <FieldError id={refusalId} announce data-testid={`${testId}-refusal`}>
            {controls.refusal}
          </FieldError>
        </div>
      ) : null}
    </li>
  );
}

function OverviewSection({
  rows,
  kinds,
  libraryEmpty,
  monitors,
  typeFilter,
  onTypeFilterChange,
  search,
  onSearchChange,
  onOpen,
  onIntent,
}: {
  rows: LibraryRow[];
  kinds: readonly WorkflowsPanelKind[];
  libraryEmpty: boolean;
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
  onOpen: ((row: LibraryRow) => void) | undefined;
  onIntent: (intent: WorkflowsPanelIntent) => void;
}): JSX.Element {
  const filters: Array<{ value: PanelTypeFilter; label: string }> = [
    { value: 'all', label: 'All' },
    ...kinds.map((kind) => KIND_FILTERS[kind]),
    ...(monitors.listing.status === 'off'
      ? []
      : [{ value: 'monitors' as const, label: BOT_MONITOR_LIST_COPY.filter }]),
  ];
  const servesWatchers = kinds.includes('watcher');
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
      <div className="flex shrink-0 flex-wrap items-center gap-2 px-3 pb-2">
        {filters.length > 2 ? (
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
              width="control"
            />
          </div>
        ) : null}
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
          label={
            servesWatchers
              ? 'No workflows or watchers yet.'
              : 'No workflows yet.'
          }
          testId="automations-panel-library-empty"
        />
      ) : rows.length === 0 &&
        monitorRows.length === 0 &&
        !monitorsUnchecked ? (
        <EmptyRow
          label={
            monitors.listing.status === 'off'
              ? servesWatchers
                ? 'No workflows or watchers match.'
                : 'No workflows match.'
              : BOT_MONITOR_LIST_COPY.noMatch
          }
          testId="automations-panel-library-no-match"
        />
      ) : (
        <ul
          className="flex flex-col px-1"
          data-testid="automations-panel-overview-body"
          aria-label={servesWatchers ? 'Workflows and watchers' : 'Workflows'}
        >
          {rows.map((row) => (
            <LibraryRowItem
              key={row.key}
              row={row}
              onOpen={onOpen}
              onIntent={onIntent}
            />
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
  zone,
  onRetry,
  onOpen,
}: {
  rows: readonly WorkflowRunRow[];
  loading: boolean;
  error: string | null;
  zone: PanelZone;
  onRetry: () => void;
  onOpen: ((row: WorkflowRunRow) => void) | undefined;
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
        const at = row.startedAt ?? row.endedAt;
        return (
          <li key={row.key}>
            <PanelRow
              onOpen={onOpen && ((): void => onOpen(row))}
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
              trailing={at !== undefined ? formatRanAt(new Date(at), zone) : ''}
              {...(at !== undefined ? exactTimeTitle(new Date(at), zone) : {})}
            >
              <span className="min-w-0 truncate">{row.name}</span>
            </PanelRow>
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
  const servedKinds = snapshot?.kinds;
  const kinds = useMemo(
    () => PANEL_KINDS.filter((kind) => servedKinds?.includes(kind) !== false),
    [servedKinds],
  );
  const filterServed =
    pickedTypeFilter === 'monitors'
      ? botMonitors.listing.status !== 'off'
      : pickedTypeFilter === 'all' ||
        kinds.some((kind) => KIND_FILTERS[kind].value === pickedTypeFilter);
  const typeFilter: PanelTypeFilter = filterServed ? pickedTypeFilter : 'all';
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
  const rowsOpen = snapshot?.rowsOpen !== false;
  const openRuns = (id: string): void =>
    dispatch({ kind: 'activity', id }, true);
  const openCreate = (): void => dispatch({ kind: 'create' }, true);
  const openRunRow = (row: WorkflowRunRow): void =>
    dispatch({ kind: 'run', key: row.key }, row.kind !== 'watcher');
  const openLibraryRow = (row: LibraryRow): void =>
    dispatch({ kind: 'library', key: row.key }, row.kind !== 'watcher');
  const retryHydration = (): void => dispatch({ kind: 'retry' });
  const retryRuns = (): void => dispatch({ kind: 'retry-runs' });
  const loadErrors = snapshot?.loadErrors ?? [];
  const dataLoading = snapshot === null || snapshot.loading;
  const upcomingEntries = snapshot?.upcoming ?? [];
  const runRows = snapshot?.runs ?? [];
  const now = new Date(snapshot?.now ?? Date.now());
  const timeZone = snapshot?.timeZone;
  const zone: PanelZone =
    timeZone === undefined || knowsTimeZone(timeZone) ? timeZone : null;
  const servedTabs = PANEL_TABS.filter(
    (id) => snapshot?.tabs?.includes(id) !== false,
  );
  const runsServed = servedTabs.includes('runs');
  const isCowork = header?.hasWorktrees !== true;
  const worktreeLabel = header?.worktreeLabel ?? worktreeId;
  const botViews = header?.botViews === true;
  const scopeBotId =
    header?.workspace?.kind === 'bot' ? header.workspace.botId : undefined;
  const scopeBotName = useBotName(scopeBotId);
  const isEmpty =
    snapshot !== null &&
    upcomingEntries.length === 0 &&
    snapshot.library.length === 0 &&
    monitorCount === 0 &&
    (!runsServed ||
      (runRows.length === 0 &&
        !snapshot.runsLoading &&
        snapshot.runsError === null));

  const hasTabs = variant === 'full' && servedTabs.length > 1;
  const wantedTab = variant === 'full' ? pickedTab : PRESET_TABS[variant];
  const tab = servedTabs.includes(wantedTab)
    ? wantedTab
    : (servedTabs[0] ?? wantedTab);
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
  const tabItems: readonly TabBarItem<PanelTab>[] = servedTabs.map((id) => ({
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
                    <Button
                      variant="ghost"
                      size="sm"
                      iconOnly
                      iconShape="nested"
                      aria-pressed={worktreeOnly}
                      aria-label={worktreeToggleLabel}
                      onClick={(): void => setWorktreeOnly((prev) => !prev)}
                      data-testid="automations-panel-worktree-toggle"
                    >
                      <BranchIcon size="sm" aria-hidden="true" />
                    </Button>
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
                    zone={zone}
                    onOpen={rowsOpen ? openRuns : undefined}
                  />
                ) : tab === 'library' ? (
                  <OverviewSection
                    rows={overviewRows}
                    kinds={kinds}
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
                    onOpen={rowsOpen ? openLibraryRow : undefined}
                    onIntent={dispatch}
                  />
                ) : (
                  <RunsSection
                    rows={runRows}
                    loading={snapshot?.runsLoading ?? true}
                    error={snapshot?.runsError ?? null}
                    zone={zone}
                    onRetry={retryRuns}
                    onOpen={rowsOpen ? openRunRow : undefined}
                  />
                )}
                {timeZone !== undefined ? (
                  <p
                    className="px-3 py-2 text-xs fg-tertiary"
                    data-testid="automations-panel-time-zone"
                  >
                    {BOT_SCHEDULES_COPY.timeZone(friendlyTimeZone(timeZone))}
                  </p>
                ) : null}
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
});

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

function exactTimeTitle(
  at: Date,
  zone: PanelZone,
): { readonly title?: string } {
  if (zone === null) return {};
  return { title: at.toLocaleString(undefined, { timeZone: zone }) };
}

function formatRanAt(at: Date, zone: PanelZone): string {
  if (zone === null) return '';
  return at.toLocaleString(undefined, {
    timeZone: zone,
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}
