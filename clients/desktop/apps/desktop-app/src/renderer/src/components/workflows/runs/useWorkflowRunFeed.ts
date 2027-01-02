import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type {
  AppAdvisorWatcherSummary,
  ScheduledActivity,
  ScheduledActivityRun,
} from '@canopy/desktop-shared/types';
import type { ExecutionSummary } from '@canopy/execution-engine/types/pipeline';
import type { WorkerPipelineExecutionView } from '@canopy/protocol/canopy-core';
import { useBotIdentityDirectory } from '@canopy/ui-shared/components';
import {
  isSameWorkspaceContext,
  parseWorkspaceContext,
  type WorkspaceContext,
} from '@canopy/protocol/workspace-context';
import {
  countActiveWorkflowRuns,
  type WorkflowRunAction,
  type WorkflowRunRow,
} from '@canopy/ui-app/workflows';
import type { AutomationScope } from '@/hooks/useAutomationScope';
import {
  canRerunExecution,
  canResumeExecution,
  canRetryExecution,
  isTerminalExecutionStatus,
} from '@/lib/execution-actions';
import { getChatTabLabel } from '@/lib/chatTabLabel';
import { useCloudPipelineRuns } from '@/lib/workflows/cloud-runs';
import { getWorkspaceDisplayName } from '@/lib/workspaceDisplayName';
import {
  retainExecutionFeed,
  useExecutionFeedStore,
} from '@/lib/workflows/execution-feed';
import {
  activitiesWithRunHistory,
  buildWorkflowRunRows,
  loadOlderAutomationRuns,
  mergeAutomationRuns,
  type RunFeedInput,
} from '@/lib/workflows/run-feed';
import { useAppAdvisorWatchersStore } from '@/stores/appAdvisorWatchersStore';
import { useChatStore } from '@/stores/chatStore';
import { useProjectsStore } from '@/stores/projectsStore';
import { usePipelineCloudRuns } from '../../activity/pipelineRunOn';
import { resolveAutomationRunDestination } from '../../automations/resolveAutomationRunDestination';
import { watcherDestinationDisplay } from '../../watchers/watcherDisplay';

export interface WorkflowRunFeed {
  readonly rows: readonly WorkflowRunRow[];
  readonly activeCount: number;
  readonly executionsById: ReadonlyMap<string, ExecutionSummary>;
  readonly runsById: ReadonlyMap<string, ScheduledActivityRun>;
  readonly watchersById: ReadonlyMap<string, AppAdvisorWatcherSummary>;
  readonly cloudRunsById: ReadonlyMap<string, WorkerPipelineExecutionView>;
  readonly error: string | null;
  readonly cloudError: string | null;
  readonly loading: boolean;
  readonly hasMore: boolean;
  readonly cloudHasMore: boolean;
  readonly loadingMore: boolean;
  readonly loadMoreFailed: boolean;
  readonly loadMore: () => void;
  readonly automationRuns: readonly ScheduledActivityRun[];
}

interface RunFeedSources {
  readonly activities: readonly ScheduledActivity[];
  readonly recentRuns: readonly ScheduledActivityRun[];
  readonly scope: AutomationScope;
  readonly automationsLoading: boolean;
  readonly historyActivityId?: string;
  readonly workflowNames?: ReadonlyMap<string, string>;
  readonly predicates?: Pick<
    RunFeedInput,
    | 'activityInScope'
    | 'orphanRunInScope'
    | 'executionInScope'
    | 'watcherInScope'
  >;
}

export function useChatTabTitles(): Readonly<Record<string, string>> {
  return useChatStore(
    useShallow((state) => {
      const titles: Record<string, string> = {};
      for (const [key, chat] of Object.entries(state.worktreeChats)) {
        for (const tab of chat.tabs) {
          titles[`${key}/${tab.id}`] = getChatTabLabel(tab);
        }
      }
      return titles;
    }),
  );
}

export function unprojectedExecutionInContext(
  executionContext: string | undefined,
  context: WorkspaceContext | undefined,
  parse: (value: string) => WorkspaceContext | null = parseWorkspaceContext,
): boolean {
  if (context === undefined) return true;
  if (executionContext === undefined) return context.kind === 'personal';
  const owner = parse(executionContext);
  return owner !== null && isSameWorkspaceContext(owner, context);
}

export function executionRunActions(
  execution: ExecutionSummary,
): readonly WorkflowRunAction[] {
  const actions: WorkflowRunAction[] = [];
  if (canResumeExecution(execution)) actions.push('respond');
  const finished = isTerminalExecutionStatus(execution.status);
  if (!finished) actions.push('cancel');
  if (canRetryExecution(execution)) actions.push('retry');
  if (canRerunExecution(execution)) actions.push('rerun');
  if (finished) actions.push('hide');
  return actions;
}

export function useWorkflowRunFeed({
  activities,
  recentRuns,
  scope,
  automationsLoading,
  historyActivityId,
  workflowNames,
  predicates,
}: RunFeedSources): WorkflowRunFeed {
  useEffect(() => retainExecutionFeed(), []);
  const executions = useExecutionFeedStore((state) => state.executions);
  const error = useExecutionFeedStore((state) => state.error);
  const executionsLoaded = useExecutionFeedStore((state) => state.loaded);
  const executionsLoading = useExecutionFeedStore((state) => state.loading);
  const { activeWatchers, completedWatchers } = useAppAdvisorWatchersStore(
    useShallow((state) => ({
      activeWatchers: state.watchers,
      completedWatchers: state.completedWatchers,
    })),
  );
  const projects = useProjectsStore((state) => state.projects);
  const chatTitles = useChatTabTitles();
  const { pipelineCloudRuns } = usePipelineCloudRuns();
  const listsCloud = pipelineCloudRuns === true && predicates === undefined;
  const cloud = useCloudPipelineRuns(listsCloud);
  const cloudRuns = listsCloud ? cloud.state.runs : undefined;

  const [olderRuns, setOlderRuns] = useState<readonly ScheduledActivityRun[]>(
    [],
  );
  const cursorsRef = useRef<Map<string, string | null>>(new Map());
  const [exhausted, setExhausted] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const loadingMoreRef = useRef(false);
  const [loadMoreFailed, setLoadMoreFailed] = useState(false);

  const runs = useMemo(
    () => mergeAutomationRuns(recentRuns, olderRuns),
    [olderRuns, recentRuns],
  );
  const watchers = useMemo(() => {
    const seen = new Set<string>();
    return [...activeWatchers, ...completedWatchers].filter((watcher) => {
      if (seen.has(watcher.id)) return false;
      seen.add(watcher.id);
      return true;
    });
  }, [activeWatchers, completedWatchers]);

  const botDirectory = useBotIdentityDirectory();

  const rows = useMemo(() => {
    const projectsById = new Map(
      projects.map((project) => [project.id, project]),
    );
    const projectIdsInContext = new Set(
      scope.projectsInContext.map((project) => project.id),
    );
    const unownedInScope =
      scope.context === undefined || scope.context.kind === 'personal';
    const parsedOwners = new Map<string, WorkspaceContext | null>();
    const parseOwner = (value: string): WorkspaceContext | null => {
      const cached = parsedOwners.get(value);
      if (cached !== undefined) return cached;
      const parsed = parseWorkspaceContext(value);
      parsedOwners.set(value, parsed);
      return parsed;
    };
    const chatTitle = (
      projectId: string,
      worktreeId: string,
      chatId: string,
    ): string | undefined => chatTitles[`${projectId}/${worktreeId}/${chatId}`];
    return buildWorkflowRunRows({
      executions,
      executionsKnown: executionsLoaded && !executionsLoading && error === null,
      runs,
      activities,
      watchers,
      activityInScope: scope.inContext,
      orphanRunInScope: () => unownedInScope,
      executionInScope: (execution) =>
        execution.project_id === undefined ||
        !projectsById.has(execution.project_id)
          ? unprojectedExecutionInContext(
              execution.execution_context,
              scope.context,
              parseOwner,
            )
          : scope.context === undefined ||
            projectIdsInContext.has(execution.project_id),
      watcherInScope: scope.watcherInContext,
      cloudRuns,
      cloudRunInScope: (view) =>
        unprojectedExecutionInContext(
          view.execution.owner ?? undefined,
          scope.context,
          parseOwner,
        ),
      ...predicates,
      executionActions: executionRunActions,
      automationRunResult: (run) => {
        const destination = resolveAutomationRunDestination(run);
        return destination.kind === 'none'
          ? { available: false, reason: destination.reason }
          : { available: true };
      },
      automationRunOpensChat: (run) => {
        const { kind } = resolveAutomationRunDestination(run);
        return (
          kind === 'app-advisor-chat' ||
          kind === 'cowork-chat' ||
          kind === 'worktree-chat'
        );
      },
      names: {
        project: (projectId) => {
          const project = projectsById.get(projectId);
          return project ? getWorkspaceDisplayName(project) : undefined;
        },
        worktree: (projectId, worktreeId) => {
          const project = projectsById.get(projectId);
          if (!project || project.type === 'cowork') return undefined;
          return project.worktrees.find(
            (worktree) => worktree.uuid === worktreeId,
          )?.branchName;
        },
        chat: chatTitle,
        bot: (botId) => botDirectory?.get(botId)?.name,
        pipeline: (pipelineId) => workflowNames?.get(pipelineId),
        watcherDestination: (watcher) =>
          watcherDestinationDisplay(
            watcher.destination,
            chatTitle(
              watcher.destination.projectId,
              watcher.destination.worktreeId,
              watcher.destination.chatId,
            ),
            (botId) => botDirectory?.get(botId)?.name,
          ),
      },
    });
  }, [
    activities,
    botDirectory,
    chatTitles,
    cloudRuns,
    error,
    executions,
    executionsLoaded,
    executionsLoading,
    predicates,
    projects,
    runs,
    scope,
    watchers,
    workflowNames,
  ]);

  const candidates = useMemo(
    () =>
      activitiesWithRunHistory(
        runs,
        historyActivityId === undefined
          ? activities
          : activities.filter((activity) => activity.id === historyActivityId),
        scope.inContext,
      ),
    [activities, historyActivityId, runs, scope.inContext],
  );
  const candidatesRef = useRef(candidates);
  candidatesRef.current = candidates;

  const cloudStore = cloud.store;
  const cloudHasMore =
    cloudRuns !== undefined && cloud.state.nextCursor !== null;
  const loadMore = useCallback((): void => {
    if (cloudHasMore) void cloudStore?.loadMore();
    if (loadingMoreRef.current) return;
    const api = window.api?.automations;
    if (!api?.listRuns) {
      setExhausted(true);
      return;
    }
    const cursors = cursorsRef.current;
    const unfinished = (): ScheduledActivity[] =>
      candidatesRef.current.filter(
        (activity) => cursors.get(activity.id) !== null,
      );
    if (unfinished().length === 0) {
      setExhausted(true);
      return;
    }
    loadingMoreRef.current = true;
    setLoadingMore(true);
    void (async (): Promise<void> => {
      const { loaded, failed } = await loadOlderAutomationRuns({
        activities: candidates,
        cursors,
        listedRunIds: new Set(runs.map((run) => run.id)),
        listRuns: (request) => api.listRuns(request),
      });
      if (cursorsRef.current !== cursors) return;
      setOlderRuns((current) => mergeAutomationRuns(current, loaded));
      setLoadMoreFailed(failed);
      setExhausted(unfinished().length === 0);
      loadingMoreRef.current = false;
      setLoadingMore(false);
    })();
  }, [candidates, cloudHasMore, cloudStore, runs]);

  const contextKey =
    scope.context === undefined
      ? 'unscoped'
      : scope.context.kind === 'personal'
        ? 'personal'
        : scope.context.organizationId;
  const knownHistoryRef = useRef<ReadonlySet<string>>(new Set());
  useEffect(() => {
    const known = knownHistoryRef.current;
    if (candidates.some((activity) => !known.has(activity.id))) {
      setExhausted(false);
    }
    knownHistoryRef.current = new Set(
      candidates.map((activity) => activity.id),
    );
  }, [candidates]);

  useEffect(() => {
    cursorsRef.current = new Map();
    setOlderRuns([]);
    setExhausted(false);
    setLoadMoreFailed(false);
    loadingMoreRef.current = false;
    setLoadingMore(false);
  }, [contextKey]);

  return useMemo(
    () => ({
      rows,
      activeCount: countActiveWorkflowRuns(rows),
      executionsById: new Map(executions.map((entry) => [entry.id, entry])),
      runsById: new Map(runs.map((run) => [run.id, run])),
      watchersById: new Map(watchers.map((watcher) => [watcher.id, watcher])),
      cloudRunsById: new Map(
        (cloudRuns ?? []).map((view) => [view.execution.executionId, view]),
      ),
      error,
      cloudError:
        cloudRuns === undefined ? null : (cloud.state.error?.message ?? null),
      loading: !executionsLoaded || automationsLoading,
      hasMore: !exhausted && candidates.length > 0,
      cloudHasMore,
      loadingMore: loadingMore || cloud.state.loadingMore,
      loadMoreFailed,
      loadMore,
      automationRuns: runs,
    }),
    [
      automationsLoading,
      candidates,
      cloud.state.error,
      cloud.state.loadingMore,
      cloudHasMore,
      cloudRuns,
      error,
      executions,
      executionsLoaded,
      exhausted,
      loadMore,
      loadMoreFailed,
      loadingMore,
      rows,
      runs,
      watchers,
    ],
  );
}
