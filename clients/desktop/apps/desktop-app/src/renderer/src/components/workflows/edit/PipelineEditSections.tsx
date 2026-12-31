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
import { Notice } from '@canopy/ui-shared/components';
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

/**
 * A user workflow's History, read from main's provenance log whenever the
 * workflow (`refreshKey`) or its schedules change; `'loading'` until it is
 * read, and while no workflow is given. The renderer never supplies or
 * edits the log.
 */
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
  // Another workflow's History never stands in while this one is read.
  if (pipelineId === null) return 'loading';
  return typeof view === 'object' && view.pipelineId !== pipelineId
    ? 'loading'
    : view;
}

/** Project and schedule names as they are now, for History's wording. */
function useWorkflowHistoryNames(
  activities: AutomationsPageBodyApi['activities'],
): WorkflowHistoryNames {
  const projects = useProjectsStore((state) => state.projects);
  return useMemo(
    (): WorkflowHistoryNames => ({
      projectName: (projectId) => {
        const project = projects.find((entry) => entry.id === projectId);
        return project ? getWorkspaceDisplayName(project) : undefined;
      },
      scheduleName: (scheduleId) =>
        activities.find((activity) => activity.id === scheduleId)?.name,
    }),
    [activities, projects],
  );
}

export interface PipelineTriggerSectionProps {
  readonly pipeline: PipelineInfo;
  /** Every pipeline the Library lists, for the automation-to-pipeline match. */
  readonly pipelines: readonly PipelineInfo[];
  readonly automations: AutomationsPageBodyApi;
  /** This pipeline's shell target; an opened automation's Back returns here. */
  readonly returnTo: WorkflowEditTarget;
  /** The triggers the pipeline declares, unsaved edits included. */
  readonly triggerTypes: readonly PipelineTriggerType[] | undefined;
  /** Opens where the declared triggers are edited; absent when read-only. */
  readonly onEditTriggers?: () => void;
  /** A workflow page's schedules, in place of its automations (CAN-5782). */
  readonly schedules?: PipelineTriggerSchedules;
  /** A Workflow-only page's approval for its schedules (CAN-5782). */
  readonly workflowApproval?: PipelineTriggerWorkflowApproval;
  /** A saved workflow page's webhooks, beside its schedules. */
  readonly webhooks?: PipelineTriggerWebhooks;
}

/**
 * A pipeline's Trigger section (CAN-4072): what can start it. Its declared
 * triggers, the hooks in any project that run it, and the automations that
 * run it. Hook and automation rows open where each is configured; an opened
 * automation's Back returns to this section.
 */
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
  // BOTS-17: each schedule's "Added by", from the workflow's History. Only
  // this computer's own workflows keep one; until it is read, or when it
  // can't be, the rows show no line.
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
  /** A workflow page's schedule records, whose every run is listed. */
  readonly scheduleIds?: ReadonlySet<string>;
}

/**
 * A pipeline's Runs section (CAN-4072): the Workflows Runs feed narrowed to
 * this pipeline's runs and the automation runs that started them. Its search
 * and filters are its own, so the Runs tab keeps what it had.
 */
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
  // A run row's Open workflow asks for one of this page's runs (CAN-5782).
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
        // The Library is the page behind this shell, so Open in Library
        // would only reset its filters, and this is the workflow.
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

  // A requested run may be older than the shared hot window: read its
  // schedule's history a page at a time until it is listed. A failed page
  // ends the search, as running out of history does.
  const { loadMore } = feed;
  const feedBusy = feed.loading || feed.loadingMore;
  const historyLeft = feed.hasMore && !feed.loadMoreFailed;
  const requestedKey =
    requested === undefined ? undefined : automationRunKey(requested.runId);
  // Each page that lands changes `rows`, so the search goes on from there.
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
            {/* Older pages may still hold this pipeline's runs. */}
            {hasMore ? 'No recent runs' : 'No runs yet'}
          </p>
        }
      />
      {rowActions.dialogs}
    </div>
  );
}

export interface PipelineHistorySectionProps {
  /** A user workflow's ID; only those keep a History. */
  readonly pipelineId: string;
  /** The listed row; a new one (after any save) reads the History again. */
  readonly listed: PipelineInfo | undefined;
  /** The schedules, for their names; a reload reads the History again. */
  readonly activities: AutomationsPageBodyApi['activities'];
}

/**
 * A user workflow's History (BOTS-17, CAN-7409), under its runs: read from
 * main's provenance log whenever the workflow or its schedules change. The
 * renderer never supplies or edits the log.
 */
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
