import { useEffect, useMemo, useState, type JSX } from 'react';
import type {
  PipelineInfo,
  PipelineTriggerType,
} from '@canopy/execution-engine/types/pipeline';
import {
  EMPTY_WORKFLOW_RUN_FILTERS,
  PipelineTriggers,
  type PipelineTriggerWebhooks,
  type PipelineTriggerSchedules,
  type PipelineTriggerWorkflowApproval,
  type WorkflowRunFilters,
  WorkflowHistory,
  workflowHistoryModel,
  type WorkflowHistoryNames,
  type WorkflowHistoryState,
  workflowScheduleAddedBy,
} from '@canopy/ui-app/workflows';
import type { WorkflowHistoryView } from '@canopy/protocol/pipelines';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { Notice, useBotIdentityDirectory } from '@canopy/ui-shared/components';
import { useExecutionFeedStore } from '@/lib/workflows/execution-feed';
import { automationRunKey } from '@/lib/workflows/run-feed';
import {
  automationsRunningPipeline,
  hooksRunningPipeline,
  pipelineStartKinds,
  runsForPipeline,
} from '@/lib/workflows/pipeline-automations';
import type { WorkflowEditTarget } from '@/lib/workflows/edit-target';
import { useNavigationStore } from '@/stores/navigationStore';
import { useProjectsStore } from '@/stores/projectsStore';
import { getWorkspaceDisplayName } from '@/lib/workspaceDisplayName';
import type { AutomationsPageBodyApi } from '../../pages/AutomationsPage';
import {
  useAutomationRunHighlight,
  useRequestedAutomationRun,
} from '../runs/useAutomationRunFocus';
import { useWorkflowRunFeed } from '../runs/useWorkflowRunFeed';
import { openAutomationRunDestination } from '../../automations/resolveAutomationRunDestination';
import {
  useWorkflowRunRowActions,
  WorkflowRunsList,
} from '../runs/WorkflowRunsList';

type WorkflowHistoryRead = WorkflowHistoryView | 'loading' | 'error';

function useWorkflowHistoryView(
  pipelineId: string | null,
  refreshKey: unknown,
  activities: AutomationsPageBodyApi['activities'],
): WorkflowHistoryRead {
  const [view, setView] = useState<WorkflowHistoryRead>('loading');
  useEffect(() => {
    if (pipelineId === null) return undefined;
    let current = true;
    void window.pipelines.history(pipelineId).then(
      (result) => {
        if (!current) return;
        if (result.success && result.data) setView(result.data);
        else if (result.success)
          setView({ pipelineId, entries: [], dropped: 0 });
        else setView('error');
      },
      (error: unknown) => {
        reportClientAppError(error);
        if (current) setView('error');
      },
    );
    return (): void => {
      current = false;
    };
  }, [pipelineId, refreshKey, activities]);
  if (pipelineId === null) return 'loading';
  return typeof view === 'object' && view.pipelineId !== pipelineId
    ? 'loading'
    : view;
}

function useWorkflowHistoryNames(
  activities: AutomationsPageBodyApi['activities'],
): WorkflowHistoryNames {
  const projects = useProjectsStore((state) => state.projects);
  const botDirectory = useBotIdentityDirectory();
  return useMemo(
    (): WorkflowHistoryNames => ({
      botName: (botId) => botDirectory?.get(botId)?.name,
      projectName: (projectId) => {
        const project = projects.find((entry) => entry.id === projectId);
        return project ? getWorkspaceDisplayName(project) : undefined;
      },
      scheduleName: (scheduleId) =>
        activities.find((activity) => activity.id === scheduleId)?.name,
    }),
    [activities, botDirectory, projects],
  );
}

export interface PipelineTriggerSectionProps {
  readonly pipeline: PipelineInfo;
  readonly pipelines: readonly PipelineInfo[];
  readonly automations: AutomationsPageBodyApi;
  readonly returnTo: WorkflowEditTarget;
  readonly triggerTypes: readonly PipelineTriggerType[] | undefined;
  readonly onEditTriggers?: () => void;
  readonly schedules?: PipelineTriggerSchedules;
  readonly workflowApproval?: PipelineTriggerWorkflowApproval;
  readonly webhooks?: PipelineTriggerWebhooks;
}

export function PipelineTriggerSection({
  pipeline,
  pipelines,
  automations,
  returnTo,
  triggerTypes,
  onEditTriggers,
  schedules,
  workflowApproval,
  webhooks,
}: PipelineTriggerSectionProps): JSX.Element {
  const projects = useProjectsStore((state) => state.projects);
  const hooks = useMemo(
    () => hooksRunningPipeline(projects, pipeline),
    [pipeline, projects],
  );
  const history = useWorkflowHistoryView(
    schedules !== undefined && pipeline.source === 'user' ? pipeline.id : null,
    pipeline,
    automations.activities,
  );
  const names = useWorkflowHistoryNames(automations.activities);
  const scheduleRows = useMemo(() => {
    if (schedules === undefined) return undefined;
    if (typeof history !== 'object') return schedules;
    return {
      ...schedules,
      rows: schedules.rows.map((row) => {
        const addedBy = workflowScheduleAddedBy(history, row.key, names);
        return addedBy === undefined ? row : { ...row, addedBy };
      }),
    };
  }, [history, names, schedules]);
  const automationRows = useMemo(
    () =>
      automationsRunningPipeline(automations.activities, pipeline, {
        pipelines,
      }).map((row) => ({
        key: row.activity.id,
        name: row.activity.name,
        scheduleText: row.scheduleText,
        enabled: row.enabled,
      })),
    [automations.activities, pipeline, pipelines],
  );
  return (
    <PipelineTriggers
      starts={pipelineStartKinds(triggerTypes)}
      hooks={hooks}
      automations={automationRows}
      onOpenHook={(row): void => {
        const hook = hooks.find((entry) => entry.key === row.key);
        if (!hook) return;
        useNavigationStore.getState().openWorkspaceSettings({
          workspaceId: hook.projectId,
          initialTab: 'hooks',
        });
      }}
      onOpenAutomation={(row): void =>
        useNavigationStore.getState().openAutomationEdit({
          activityId: row.key,
          returnTo: { ...returnTo, section: 'trigger' },
        })
      }
      {...(onEditTriggers ? { onEditStarts: onEditTriggers } : {})}
      {...(scheduleRows ? { schedules: scheduleRows } : {})}
      {...(workflowApproval ? { workflowApproval } : {})}
      {...(webhooks ? { webhooks } : {})}
    />
  );
}

export interface PipelineRunsSectionProps {
  readonly pipeline: PipelineInfo;
  readonly pipelines: readonly PipelineInfo[];
  readonly automations: AutomationsPageBodyApi;
  readonly scheduleIds?: ReadonlySet<string>;
}

export function PipelineRunsSection({
  pipeline,
  pipelines,
  automations,
  scheduleIds,
}: PipelineRunsSectionProps): JSX.Element {
  const workflowNames = useMemo(
    () => new Map(pipelines.map((entry) => [entry.id, entry.name])),
    [pipelines],
  );
  const requested = useRequestedAutomationRun(
    (activityId) => scheduleIds?.has(activityId) === true,
  );
  const feed = useWorkflowRunFeed({
    activities: automations.activities,
    recentRuns: automations.recentRuns,
    scope: automations.scope,
    automationsLoading: automations.loading,
    ...(requested ? { historyActivityId: requested.activityId } : {}),
    workflowNames,
  });
  const executions = useExecutionFeedStore((state) => state.executions);
  const rows = useMemo(
    () =>
      runsForPipeline(feed.rows, pipeline, {
        pipelines,
        activities: automations.activities,
        executions,
        ...(scheduleIds ? { scheduleIds } : {}),
      }).map((row) =>
        row.actions.includes('open-library') ||
        row.actions.includes('open-workflow')
          ? {
              ...row,
              actions: row.actions.filter(
                (action) =>
                  action !== 'open-library' && action !== 'open-workflow',
              ),
            }
          : row,
      ),
    [
      automations.activities,
      executions,
      feed.rows,
      pipeline,
      pipelines,
      scheduleIds,
    ],
  );
  const [query, setQuery] = useState('');
  const [filters, setFilters] = useState<WorkflowRunFilters>(
    EMPTY_WORKFLOW_RUN_FILTERS,
  );
  const rowActions = useWorkflowRunRowActions(feed);
  const hasMore =
    feed.hasMore && (filters.kind === null || filters.kind === 'automation');

  const { loadMore } = feed;
  const feedBusy = feed.loading || feed.loadingMore;
  const historyLeft = feed.hasMore && !feed.loadMoreFailed;
  const requestedKey =
    requested === undefined ? undefined : automationRunKey(requested.runId);
  useEffect(() => {
    if (requestedKey === undefined || feedBusy || !historyLeft) return;
    if (rows.some((row) => row.key === requestedKey)) return;
    loadMore();
  }, [feedBusy, historyLeft, loadMore, requestedKey, rows]);
  const { highlightedKey, setSectionRef } = useAutomationRunHighlight({
    runId: requested?.runId,
    rows,
    feedBusy,
    hasMore: historyLeft,
    dialogAnchorRef: rowActions.dialogAnchorRef,
  });

  return (
    <div
      ref={setSectionRef}
      className="flex flex-col gap-4"
      data-testid="pipeline-runs-section"
    >
      {feed.error !== null && (
        <Notice
          errorSource="workflows-runs-error-pipeline-edit-sections"
          intent="destructive"
          data-testid="workflows-runs-error"
        >
          Workflow runs could not be loaded. Scheduled runs are still listed.
        </Notice>
      )}
      {rowActions.actionFeedback}
      <WorkflowRunsList
        rows={rows}
        loading={feed.loading}
        query={query}
        onQueryChange={setQuery}
        filters={filters}
        onFiltersChange={setFilters}
        kinds={['pipeline', 'automation']}
        onOpen={rowActions.openRow}
        onAction={rowActions.handleAction}
        busyKeys={rowActions.busyKeys}
        hasMore={hasMore}
        loadingMore={feed.loadingMore}
        onLoadMore={feed.loadMore}
        highlightKey={highlightedKey}
        emptyState={
          <p className="text-s fg-tertiary" data-testid="workflow-edit-no-runs">
            {hasMore ? 'No recent runs' : 'No runs yet'}
          </p>
        }
      />
      {rowActions.dialogs}
    </div>
  );
}

export interface PipelineHistorySectionProps {
  readonly pipelineId: string;
  readonly listed: PipelineInfo | undefined;
  readonly activities: AutomationsPageBodyApi['activities'];
}

export function PipelineHistorySection({
  pipelineId,
  listed,
  activities,
}: PipelineHistorySectionProps): JSX.Element {
  const view = useWorkflowHistoryView(pipelineId, listed, activities);
  const names = useWorkflowHistoryNames(activities);
  const [openError, setOpenError] = useState<string | null>(null);
  const state = useMemo((): WorkflowHistoryState => {
    if (view === 'loading') return { kind: 'loading' };
    if (view === 'error') return { kind: 'error' };
    return {
      kind: 'ready',
      model: workflowHistoryModel(view, names, Date.now()),
    };
  }, [names, view]);
  return (
    <div className="flex flex-col gap-2 pt-8">
      <WorkflowHistory
        state={state}
        onOpenChat={(chat): void => {
          setOpenError(null);
          void openAutomationRunDestination(
            isBotProjectId(chat.projectId)
              ? { kind: 'app-advisor-chat', chatId: chat.chatId }
              : {
                  kind: 'worktree-chat',
                  projectId: chat.projectId,
                  worktreeId: chat.worktreeId,
                  chatId: chat.chatId,
                },
          ).then((result) => {
            if (!result.ok) setOpenError(result.error);
          });
        }}
      />
      {openError !== null ? (
        <Notice
          intent="destructive"
          errorSource="workflow-history-open-chat"
          data-testid="workflow-history-open-error"
        >
          {openError}
        </Notice>
      ) : null}
    </div>
  );
}
