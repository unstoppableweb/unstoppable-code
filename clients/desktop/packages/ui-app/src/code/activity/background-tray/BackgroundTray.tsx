'use client';

import { ControlButton } from '@canopy/ui-shared/components';
import {
  BackgroundTrayGroupLabel,
  BackgroundTrayKindMark,
} from '@canopy/ui-shared/components';
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import type { BackgroundTask } from '@canopy/protocol/background-tasks';
import {
  AgentStateGlyph,
  Button,
  ComposerDrawerSection,
  Count,
  Dot,
  OverlayScrollArea,
  SubagentViewTreeAction,
  Tooltip,
  type DotTone,
  type SubagentChatTarget,
} from '@canopy/ui-shared/components';
import { PipelineIcon } from '@canopy/ui-shared/icons';
import {
  AgentIcon,
  ChevronDownIcon,
  ChevronTopMediumIcon,
  GitHubIcon,
  GitPullRequestIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { isTerminalBackgroundProcessStatus } from '@canopy/ui-shared/lib';
import {
  REPLAY_BLOCK_CLASS,
  REPLAY_MASK_CLASS,
} from '@canopy/ui-shared/lib/replay-privacy';
import type { BackgroundTaskHostActions } from '../background-tasks-section';
import {
  setComposerWorkDrawerOpenKind,
  useComposerWorkDrawerOpenKind,
} from '../../composer-work-drawer-open';
import { BackgroundTaskDetailModal } from '../BackgroundTaskDetailModal';
import { StopAllBackgroundWorkControl } from '../../agent-activity/StopAllBackgroundWorkControl';
import { StopAllDelegatesControl } from '../../agent-activity/StopAllDelegatesControl';
import { AgentRow, type BackgroundTrayAgent } from './AgentRow';
import { GROUP_LABEL_PX, useDrawerClock } from './drawer-layout';
import { runCornerDot, summarizeDrawer } from './drawer-summary';
import { DrawerRow } from './DrawerRow';
import { DRAWER_ROW_LIST_CLASS } from './drawer-presentation';
import {
  RUN_STATUS_LABELS,
  RunRow,
  type BackgroundTrayRun,
  type BackgroundTrayRunKind,
} from './RunRow';
import { TASK_KIND_GLYPHS, TaskRow } from './TaskRow';
import {
  WatcherRow,
  type BackgroundTrayWatcher,
  type DeleteBackgroundTrayWatcher,
} from './WatcherRow';
import {
  BotMonitorRow,
  BotMonitorsUncheckedRow,
  botMonitorRowKey,
  botMonitorTrayRowCount,
  type BackgroundTrayBotMonitors,
} from './BotMonitorRow';
export type {
  BackgroundTrayWatcher,
  DeleteBackgroundTrayWatcher,
} from './WatcherRow';
export type { BackgroundTrayBotMonitors } from './BotMonitorRow';
import {
  CompletedWorkDialog,
  CompletedWorkTrigger,
} from './CompletedWorkDialog';
import {
  ComposerWorkDrawer,
  type ComposerWorkDrawerSections,
  type ComposerWorkExtraKind,
} from '../../ComposerWorkDrawer';

export type {
  BackgroundTrayRun,
  BackgroundTrayRunDag,
  BackgroundTrayRunKind,
  BackgroundTrayRunStatus,
} from './RunRow';

export interface BackgroundTrayProps {
  readonly chatId: string;
  readonly tasks: readonly BackgroundTask[];
  readonly taskActions?: BackgroundTaskHostActions;
  readonly agents?: readonly BackgroundTrayAgent[];
  readonly unlistedDelegations?: number;
  readonly runs?: readonly BackgroundTrayRun[];
  readonly watchers?: readonly BackgroundTrayWatcher[];
  readonly onDeleteWatcher?: DeleteBackgroundTrayWatcher;
  readonly botMonitors?: BackgroundTrayBotMonitors;
  readonly onOpenAgent?: (target: SubagentChatTarget) => void;
  readonly onStopAgent?: (agent: BackgroundTrayAgent) => Promise<boolean>;
  readonly onViewTree?: () => void;
  readonly onStopAllDelegations?: () => Promise<boolean>;
  readonly onStopAllBackgroundWork?: () => Promise<boolean>;
  readonly onStopRun?: (runId: string) => void;
  readonly onRespondRun?: (runId: string) => void;
  readonly onResumeRun?: (runId: string) => void;
  readonly onDismissRun?: (runId: string) => void;
  readonly onOpenRun?: (runId: string) => void;
  readonly onOpenGitHubRun?: (runId: string) => void;
  readonly onRunJobClick?: (runId: string, jobId: string) => void;
  readonly renderRunWatcher?: (run: BackgroundTrayRun) => ReactNode;
  readonly presentation?: 'drawer' | 'tab' | 'grouped';
  readonly composerQueue?: {
    readonly count: number;
    readonly panel: ReactNode;
    readonly waitingForBackgroundWork?: boolean;
  };
  readonly composerExtraKinds?: readonly ComposerWorkExtraKind[];
  readonly renderWithDetails?: (
    list: ReactNode,
    details: ReactNode,
    sections: ComposerWorkDrawerSections,
  ) => ReactNode;
}

const KIND_ORDER: readonly BackgroundTask['kind'][] = [
  'agent',
  'bash',
  'workflow',
  'task',
];

const KIND_LABELS: Record<BackgroundTask['kind'], string> = {
  agent: 'Agents',
  bash: 'Commands',
  workflow: 'Workflows',
  task: 'Tasks',
};

const RUN_KIND_LABELS: Record<BackgroundTrayRunKind, string> = {
  pipeline: 'Pipeline runs',
  github: 'GitHub runs',
  'github-pr': 'Pull requests',
};

const DOT_TONES = {
  'needs-input': 'attention',
  failed: 'danger',
  cancelled: 'filter',
  completed: 'filter',
  succeeded: 'unread',
} as const satisfies Record<string, DotTone>;

const DOT_LABELS = {
  'needs-input': 'Needs input',
  failed: 'A run failed',
  cancelled: 'A run was cancelled',
  completed: 'Runs finished',
  succeeded: 'Runs finished',
} as const;

type TrayGroup = 'needs-you' | 'running' | 'watching' | 'finished';

const NO_AGENTS: readonly BackgroundTrayAgent[] = [];

function unlistedDelegatesLabel(count: number, listed: number): string {
  const noun = count === 1 ? 'delegate' : 'delegates';
  return listed > 0 ? `${count} more ${noun}` : `${count} ${noun}`;
}

const GROUP_LABELS: Record<TrayGroup, string> = {
  'needs-you': 'Needs you',
  running: 'Running',
  watching: 'Watching',
  finished: 'Finished',
};

export function BackgroundTray({
  chatId,
  tasks,
  taskActions,
  agents = NO_AGENTS,
  unlistedDelegations = 0,
  runs = [],
  watchers = [],
  onDeleteWatcher,
  botMonitors,
  onOpenAgent,
  onStopAgent,
  onViewTree,
  onStopAllDelegations,
  onStopAllBackgroundWork,
  onStopRun,
  onRespondRun,
  onResumeRun,
  onDismissRun,
  onOpenRun,
  onOpenGitHubRun,
  onRunJobClick,
  renderRunWatcher,
  presentation = 'drawer',
  composerQueue,
  composerExtraKinds,
  renderWithDetails,
}: BackgroundTrayProps): JSX.Element | null {
  const grouped = presentation === 'grouped';
  const tab = presentation === 'tab' || grouped;
  const [cardExpanded, setCardExpanded] = useState(false);
  const sharedOpenKind = useComposerWorkDrawerOpenKind();
  const expandedState = tab ? cardExpanded : sharedOpenKind === 'running';
  const setExpanded = (next: boolean): void => {
    if (tab) setCardExpanded(next);
    else setComposerWorkDrawerOpenKind(next ? 'running' : null);
  };
  const expanded = grouped ? expandedState : tab || expandedState;
  const [inspectedKey, setInspectedKey] = useState<string | null>(null);
  const [completedInspectedKeys, setCompletedInspectedKeys] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const [completedChatId, setCompletedChatId] = useState<string | null>(null);
  const completedRestoreFocusRef = useRef<HTMLElement | null>(null);
  const [detailTaskId, setDetailTaskId] = useState<string | null>(null);
  const listId = useId();
  const toggleRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const [listVisible, setListVisible] = useState(false);
  const setListRef = useCallback((node: HTMLDivElement | null): void => {
    listRef.current = node;
    setListVisible(node !== null);
  }, []);
  const now = useDrawerClock(
    tasks.length + agents.length + runs.length > 0 &&
      expanded &&
      listVisible &&
      (!renderWithDetails || expandedState),
  );
  const agentTaskIds = new Set(agents.map((agent) => agent.taskId));
  const live = tasks.filter(
    (task) =>
      !isTerminalBackgroundProcessStatus(task.status) &&
      !agentTaskIds.has(task.id),
  );
  const detailTask =
    detailTaskId === null
      ? null
      : (tasks.find((task) => task.id === detailTaskId) ?? null);
  const onSelectedTaskChange = taskActions?.onSelectedTaskChange;
  useEffect(() => {
    if (detailTaskId !== null && detailTask === null) {
      setDetailTaskId(null);
      onSelectedTaskChange?.(null);
    }
  }, [detailTask, detailTaskId, onSelectedTaskChange]);

  const {
    text: workSummary,
    running,
    approvalAgents,
    runningAgents,
    needsInputRuns,
    unavailableRuns,
    pausedRuns,
    runningRuns,
    finishedRuns,
    dot,
    labelled,
  } = summarizeDrawer(live, agents, runs, unlistedDelegations);
  const watchingCount = watchers.length + botMonitorTrayRowCount(botMonitors);
  const summary = [
    workSummary,
    watchingCount > 0 ? `${watchingCount} watching` : null,
  ]
    .filter(Boolean)
    .join(' · ');
  const completedRuns = finishedRuns.filter((run) => run.kind !== 'github-pr');
  if (
    completedChatId !== null &&
    (completedChatId !== chatId || completedRuns.length === 0)
  )
    setCompletedChatId(null);
  const openDetail = taskActions?.getDetail
    ? (task: BackgroundTask): void => {
        setDetailTaskId(task.id);
        onSelectedTaskChange?.(task);
      }
    : undefined;
  const closeDetail = (): void => {
    setDetailTaskId(null);
    onSelectedTaskChange?.(null);
  };
  const detailModal = detailTask && (
    <BackgroundTaskDetailModal
      task={detailTask}
      actions={taskActions}
      onClose={closeDetail}
    />
  );
  const renderSurface = (surface: ReactNode): JSX.Element => (
    <>
      {renderWithDetails ? (
        renderWithDetails(surface, detailModal, groupedSections)
      ) : (
        <>
          {surface}
          {detailModal}
        </>
      )}
      {tab && completedModal}
    </>
  );
  const topInset = tab ? 0 : labelled ? GROUP_LABEL_PX : 0;
  const openKey =
    inspectedKey !== null &&
    (live.some((task) => `task:${task.id}` === inspectedKey) ||
      agents.some((agent) => `agent:${agent.id}` === inspectedKey) ||
      runs.some((run) => `run:${run.id}` === inspectedKey) ||
      watchers.some((watcher) => `watcher:${watcher.id}` === inspectedKey))
      ? inspectedKey
      : null;
  if (inspectedKey !== null && openKey === null) setInspectedKey(null);
  const toggleRow = (key: string): void =>
    setInspectedKey((current) => (current === key ? null : key));
  const agentRow = (agent: BackgroundTrayAgent): JSX.Element => (
    <AgentRow
      key={agent.id}
      agent={agent}
      task={tasks.find((task) => task.id === agent.taskId)}
      taskActions={taskActions}
      now={now}
      open={openKey === `agent:${agent.id}`}
      onToggle={(): void => toggleRow(`agent:${agent.id}`)}
      onOpen={onOpenAgent}
      onStop={onStopAgent}
      listRef={listRef}
      topInset={topInset}
    />
  );
  const delegateIds = agents.flatMap((agent) =>
    agent.kind === 'delegate' ? [agent.id] : [],
  );
  const delegates = delegateIds.length;
  const stoppableIds = [
    ...live.flatMap((task) =>
      task.canStop && taskActions?.stopTarget?.(task) ? [task.id] : [],
    ),
    ...agents.flatMap((agent) => {
      const task = tasks.find((candidate) => candidate.id === agent.taskId);
      return task !== undefined &&
        !isTerminalBackgroundProcessStatus(task.status) &&
        task.canStop &&
        taskActions?.stopTarget?.(task)
        ? [task.id]
        : [];
    }),
  ];

  const renderRunRow = (
    run: BackgroundTrayRun,
    open: boolean,
    onToggle: (key: string) => void,
    closeCompletedHistory = false,
  ): JSX.Element => {
    const openRun =
      run.kind === 'pipeline' ? onOpenRun : (onOpenGitHubRun ?? onOpenRun);
    return (
      <RunRow
        key={run.id}
        run={run}
        now={now}
        open={open}
        onToggle={(): void => onToggle(`run:${run.id}`)}
        onStop={onStopRun}
        onRespond={onRespondRun}
        onResume={onResumeRun}
        onDismiss={onDismissRun}
        onOpen={
          closeCompletedHistory && openRun
            ? (runId): void => {
                setCompletedChatId(null);
                openRun(runId);
              }
            : openRun
        }
        onJobClick={
          closeCompletedHistory && onRunJobClick
            ? (runId, jobId): void => {
                setCompletedChatId(null);
                onRunJobClick(runId, jobId);
              }
            : onRunJobClick
        }
        renderWatcher={renderRunWatcher}
        listRef={listRef}
        topInset={topInset}
      />
    );
  };
  const runRow = (run: BackgroundTrayRun): JSX.Element =>
    renderRunRow(run, openKey === `run:${run.id}`, toggleRow);
  const toggleCompletedRow = (key: string): void =>
    setCompletedInspectedKeys((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  const executionRows: ReactNode[] = [
    ...runningAgents.map(agentRow),
    ...(unlistedDelegations > 0
      ? [
          <DrawerRow
            key="unlisted-delegates"
            rowKey="unlisted-delegates"
            testId="background-tray-unlisted-delegates"
            glyph={<AgentIcon size={14} aria-hidden="true" />}
            name={unlistedDelegatesLabel(unlistedDelegations, delegates)}
            listRef={listRef}
            topInset={topInset}
          />,
        ]
      : []),
    ...live.map((task) => (
      <TaskRow
        key={task.id}
        task={task}
        actions={taskActions}
        now={now}
        open={openKey === `task:${task.id}`}
        onToggle={(): void => toggleRow(`task:${task.id}`)}
        onOpenDetail={openDetail}
        listRef={listRef}
        topInset={topInset}
      />
    )),
    ...runningRuns.filter((run) => run.kind === 'pipeline').map(runRow),
  ];
  const watcherRows = watchers.map((watcher) => (
    <WatcherRow
      key={`${chatId}:${watcher.id}`}
      watcher={watcher}
      open={openKey === `watcher:${watcher.id}`}
      onToggle={(): void => toggleRow(`watcher:${watcher.id}`)}
      onDelete={onDeleteWatcher}
      listRef={listRef}
    />
  ));
  if (botMonitors?.status === 'failed')
    watcherRows.push(
      <BotMonitorsUncheckedRow
        key={`${chatId}:bot-monitors`}
        listRef={listRef}
      />,
    );
  else if (botMonitors)
    for (const monitor of botMonitors.monitors)
      watcherRows.push(
        <BotMonitorRow
          key={`${chatId}:${botMonitorRowKey(monitor)}`}
          monitor={monitor}
          onStop={botMonitors.onStop}
          {...(botMonitors.onOpenTask
            ? { onOpenTask: botMonitors.onOpenTask }
            : {})}
          listRef={listRef}
        />,
      );
  const groups: ReadonlyArray<{ group: TrayGroup; rows: ReactNode[] }> = [
    {
      group: 'needs-you' as const,
      rows: [
        ...approvalAgents.map(agentRow),
        ...needsInputRuns.map(runRow),
        ...pausedRuns.map(runRow),
        ...unavailableRuns.map(runRow),
      ],
    },
    {
      group: 'running' as const,
      rows: [
        ...executionRows,
        ...runningRuns.filter((run) => run.kind !== 'pipeline').map(runRow),
      ],
    },
    { group: 'watching' as const, rows: watcherRows },
    { group: 'finished' as const, rows: finishedRuns.map(runRow) },
  ].filter(({ rows }) => rows.length > 0);
  const toggle = (): void => setExpanded(!expandedState);
  const onKeyDownCapture = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (tab || event.key !== 'Escape' || !expanded || detailTask !== null)
      return;
    event.preventDefault();
    event.stopPropagation();
    setExpanded(false);
    toggleRef.current?.focus();
  };

  const viewTree = agents.length > 0 && onViewTree && (
    <SubagentViewTreeAction
      onClick={onViewTree}
      appearance={tab ? 'section' : 'default'}
      dataTestId="background-tray-view-tree"
    />
  );
  const stopAll = delegateIds.length >= 2 && onStopAllDelegations && (
    <StopAllDelegatesControl
      key={chatId}
      appearance={tab ? 'section' : 'default'}
      liveDelegationIds={delegateIds}
      onStopAll={onStopAllDelegations}
      testId="background-tray-stop-all"
    />
  );
  const stopAllWork = stoppableIds.length >= 2 && onStopAllBackgroundWork && (
    <StopAllBackgroundWorkControl
      key={chatId}
      appearance={tab ? 'section' : 'default'}
      liveTaskIds={stoppableIds}
      onStopAll={onStopAllBackgroundWork}
    />
  );
  const watchingRuns = runningRuns.filter((run) => run.kind === 'github');
  const pullRequests = runs.filter((run) => run.kind === 'github-pr');
  const completedModal = (
    <CompletedWorkDialog
      count={completedRuns.length}
      shown={completedChatId === chatId}
      expandedKeys={completedInspectedKeys}
      restoreFocusRef={completedRestoreFocusRef}
      onClose={(): void => setCompletedChatId(null)}
    >
      {completedRuns.map((run) =>
        renderRunRow(
          run,
          completedInspectedKeys.has(`run:${run.id}`),
          toggleCompletedRow,
          true,
        ),
      )}
    </CompletedWorkDialog>
  );
  const groupedSections: ComposerWorkDrawerSections = {
    viewportRef: setListRef,
    onExpandedChange: setCardExpanded,
    needsYou:
      needsInputRuns.length +
        pausedRuns.length +
        unavailableRuns.length +
        approvalAgents.length >
      0 ? (
        <ul className={DRAWER_ROW_LIST_CLASS}>
          {groups.find(({ group }) => group === 'needs-you')?.rows}
        </ul>
      ) : null,
    running:
      executionRows.length > 0 ? (
        <ul className={DRAWER_ROW_LIST_CLASS}>{executionRows}</ul>
      ) : null,
    watching:
      watchingRuns.length + watchingCount > 0 ? (
        <ul className={DRAWER_ROW_LIST_CLASS}>
          {watchingRuns.map(runRow)}
          {watcherRows}
        </ul>
      ) : null,
    pullRequests:
      pullRequests.length > 0 ? (
        <ul className={DRAWER_ROW_LIST_CLASS}>{pullRequests.map(runRow)}</ul>
      ) : null,
    completed:
      completedRuns.length > 0 ? (
        <CompletedWorkTrigger
          count={completedRuns.length}
          restoreFocusRef={completedRestoreFocusRef}
          onOpen={(): void => {
            setCompletedInspectedKeys(new Set());
            setCompletedChatId(chatId);
          }}
        />
      ) : null,
    controls: (
      <span className="inline-flex items-center gap-0">
        {viewTree}
        {stopAll}
        {stopAllWork}
      </span>
    ),
  };
  const counts = backgroundTrayCounts({
    tasks,
    agents,
    runs,
    watchers,
    botMonitors,
    unlistedDelegations,
  });
  if (grouped)
    return renderSurface(
      <ComposerWorkDrawer
        queuedCount={composerQueue?.count ?? 0}
        queuedWaitingForBackgroundWork={composerQueue?.waitingForBackgroundWork}
        queuedPanel={composerQueue?.panel}
        background={{
          count: counts.items,
          needsYou: counts.needsYou,
          running: counts.running,
          watching: counts.watching,
          pullRequests: counts.pullRequests,
          sections: groupedSections,
          viewportRef: setListRef,
          onExpandedChange: setCardExpanded,
        }}
        {...(composerExtraKinds ? { extraKinds: composerExtraKinds } : {})}
      />,
    );
  const list = (
    <div className={tab ? 'contents' : 'pt-1'}>
      <OverlayScrollArea
        className={
          tab
            ? '[--background-drawer-list-max:min(16.75rem,35vh)]'
            : '[--background-drawer-list-max:min(22rem,45vh)]'
        }
        viewportClassName="max-h-[var(--background-drawer-list-max)] overflow-x-hidden"
        viewportRef={setListRef}
        viewportProps={{
          id: listId,
          'data-testid': 'background-tray-rows',
        }}
        edgeFadeSize={tab ? 6 : 16}
        edgeFadeTopSize={tab ? 16 : undefined}
        edgeFadeBottomInset={tab ? 2 : undefined}
        edgeFadeTopInset={topInset}
      >
        <div className={tab ? 'flex flex-col gap-2 pb-1' : 'flex flex-col'}>
          {tab && (viewTree || stopAll || stopAllWork) && (
            <div className="flex h-9 items-center justify-end pr-1">
              {viewTree}
              {stopAll}
              {stopAllWork}
            </div>
          )}
          {groups.map(({ group, rows }) => (
            <section
              key={group}
              aria-label={GROUP_LABELS[group]}
              className="flex flex-col"
              data-tray-group={group}
            >
              {(labelled || group === 'watching') && (
                <BackgroundTrayGroupLabel>
                  {GROUP_LABELS[group]}
                </BackgroundTrayGroupLabel>
              )}
              <ul className="flex flex-col">{rows}</ul>
            </section>
          ))}
        </div>
      </OverlayScrollArea>
    </div>
  );

  if (tab) {
    return renderSurface(
      summary !== '' ? (
        <div
          className="flex min-w-0 flex-col"
          data-testid="background-tray"
          data-expanded
          data-presentation="tab"
        >
          {list}
        </div>
      ) : null,
    );
  }

  return renderSurface(
    summary !== '' ? (
      <ComposerDrawerSection>
        <div
          className="flex min-w-0 flex-col text-s"
          data-testid="background-tray"
          data-expanded={expanded}
          data-chat-cancel-shortcut-ignore={expanded ? 'true' : undefined}
          onKeyDownCapture={onKeyDownCapture}
        >
          <div className="flex h-7 min-w-0 items-center gap-1">
            <ControlButton
              presentation="section-heading-toggle"
              appearance={{ placement: 'bar' }}
              aria-expanded={expanded}
              aria-controls={expanded ? listId : undefined}
              onClick={toggle}
              data-testid="background-tray-header"
            >
              <span className="flex h-7 w-4 shrink-0 items-center justify-center">
                {dot === null ? (
                  <AgentStateGlyph
                    state="background"
                    backgroundTasks={running}
                  />
                ) : (
                  <Dot
                    tone={DOT_TONES[dot]}
                    size="large"
                    label={DOT_LABELS[dot]}
                    data-testid="background-tray-dot"
                  />
                )}
              </span>
              <span
                className="min-w-0 truncate fg-secondary"
                data-testid="background-tray-summary"
              >
                {summary}
              </span>
            </ControlButton>
            {expanded ? (
              <>
                {viewTree}
                {stopAll}
                {stopAllWork}
              </>
            ) : (
              <CollapsedKinds
                live={live}
                agents={agents}
                unlistedDelegations={unlistedDelegations}
                runs={runs}
              />
            )}
            <Button
              type="button"
              variant="ghost"
              size="compact"
              iconOnly
              aria-expanded={expanded}
              aria-controls={expanded ? listId : undefined}
              aria-label={
                expanded ? 'Hide background work' : 'Show background work'
              }
              ref={toggleRef}
              onClick={toggle}
              data-testid="background-tray-toggle"
              data-chevron={expanded ? 'down' : 'up'}
            >
              {expanded ? (
                <ChevronDownIcon size={14} aria-hidden="true" />
              ) : (
                <ChevronTopMediumIcon size={14} aria-hidden="true" />
              )}
            </Button>
          </div>
          {expanded && list}
        </div>
      </ComposerDrawerSection>
    ) : null,
  );
}

export interface BackgroundTrayCounts {
  readonly items: number;
  readonly needsYou: number;
  readonly running: number;
  readonly watching: number;
  readonly pullRequests: number;
}

export function backgroundTrayCounts({
  tasks,
  agents = NO_AGENTS,
  runs = [],
  watchers = [],
  botMonitors,
  unlistedDelegations = 0,
}: Pick<
  BackgroundTrayProps,
  | 'tasks'
  | 'agents'
  | 'runs'
  | 'watchers'
  | 'botMonitors'
  | 'unlistedDelegations'
>): BackgroundTrayCounts {
  const watching = watchers.length + botMonitorTrayRowCount(botMonitors);
  const agentTaskIds = new Set(agents.map((agent) => agent.taskId));
  const live = tasks.filter(
    (task) =>
      !isTerminalBackgroundProcessStatus(task.status) &&
      !agentTaskIds.has(task.id),
  );
  const summary = summarizeDrawer(live, agents, runs, unlistedDelegations);
  return {
    items:
      live.length +
      agents.length +
      (unlistedDelegations > 0 ? 1 : 0) +
      runs.length +
      watching,
    needsYou:
      summary.approvalAgents.length +
      summary.needsInputRuns.length +
      summary.pausedRuns.length +
      summary.unavailableRuns.length,
    running:
      summary.running -
      summary.runningRuns.filter((run) => run.kind !== 'pipeline').length,
    watching:
      summary.runningRuns.filter((run) => run.kind === 'github').length +
      watching,
    pullRequests: runs.filter((run) => run.kind === 'github-pr').length,
  };
}

function CollapsedKinds({
  live,
  agents,
  unlistedDelegations,
  runs,
}: {
  readonly live: readonly BackgroundTask[];
  readonly agents: readonly BackgroundTrayAgent[];
  readonly unlistedDelegations: number;
  readonly runs: readonly BackgroundTrayRun[];
}): JSX.Element {
  const kinds = KIND_ORDER.flatMap((kind) => {
    const titles = [
      ...(kind === 'agent' ? agents : []),
      ...live.filter((task) => task.kind === kind),
    ].map((item) => ({ id: item.id, title: item.title }));
    const unlisted = kind === 'agent' ? unlistedDelegations : 0;
    return titles.length + unlisted === 0
      ? []
      : [{ kind, count: titles.length + unlisted, titles, unlisted }];
  });
  return (
    <>
      {kinds.map(({ kind, count, titles, unlisted }) => (
        <Tooltip
          key={kind}
          label={
            <span className="flex flex-col gap-0.5">
              <span className="font-medium">{KIND_LABELS[kind]}</span>
              {titles.map((item) => (
                <span key={item.id} className={REPLAY_BLOCK_CLASS}>
                  {item.title}
                </span>
              ))}
              {unlisted > 0 && (
                <span>{unlistedDelegatesLabel(unlisted, titles.length)}</span>
              )}
            </span>
          }
        >
          <BackgroundTrayKindMark
            aria-label={`${KIND_LABELS[kind]}: ${count}`}
            role="img"
            data-testid={`background-tray-kind-${kind}`}
          >
            {TASK_KIND_GLYPHS[kind]}
            {count > 1 && <Count value={count} aria-hidden />}
          </BackgroundTrayKindMark>
        </Tooltip>
      ))}
      {(['pipeline', 'github', 'github-pr'] as const).map((kind) => {
        const ofKind = runs.filter((run) => run.kind === kind);
        if (ofKind.length === 0) return null;
        const runDot = runCornerDot(ofKind);
        return (
          <Tooltip
            key={kind}
            label={
              <span className="flex flex-col gap-0.5">
                <span className="font-medium">{RUN_KIND_LABELS[kind]}</span>
                {ofKind.map((run) => (
                  <span key={run.id}>
                    <span className={REPLAY_MASK_CLASS}>{run.name}</span>
                    {`: ${run.statusLabel ?? RUN_STATUS_LABELS[run.status]}`}
                  </span>
                ))}
              </span>
            }
          >
            <BackgroundTrayKindMark
              anchored
              aria-label={`${RUN_KIND_LABELS[kind]}: ${ofKind.length}`}
              role="img"
              data-testid={`background-tray-kind-${kind}`}
              data-dot={runDot ?? undefined}
            >
              {kind === 'github-pr' ? (
                <GitPullRequestIcon size={14} aria-hidden="true" />
              ) : kind === 'github' ? (
                <GitHubIcon size={14} aria-hidden="true" />
              ) : (
                <PipelineIcon size="sm" aria-hidden="true" />
              )}
              {ofKind.length > 1 && <Count value={ofKind.length} aria-hidden />}
              {runDot !== null && (
                <Dot
                  tone={runDot === 'failed' ? 'danger' : 'attention'}
                  className="absolute right-0.5 top-0.5"
                />
              )}
            </BackgroundTrayKindMark>
          </Tooltip>
        );
      })}
    </>
  );
}
