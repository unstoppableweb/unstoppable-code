import { resolveClientAppError } from '@canopy/desktop-instrumentation/client';
import { toAppError } from '@canopy/protocol/app-errors';
import { inlineFailure } from '@/lib/inline-app-error';
import type { ComposerWorkDrawerSections } from '@canopy/ui-app';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import { useShallow } from 'zustand/shallow';
import { botIdForProjectId } from '@canopy/protocol/chat-targets';
import { useBackgroundTrayBotMonitors } from '@canopy/ui-app/bots';
import {
  BackgroundTray,
  backgroundTrayCounts,
  githubBackgroundTrayRun,
  githubPullRequestBackgroundTrayRun,
  pipelineBackgroundTrayRun,
  type BackgroundTrayAgent,
  type BackgroundTrayCounts,
  type BackgroundTrayRun,
  type BackgroundTrayRunStatus,
  type BackgroundTrayWatcher,
} from '@canopy/ui-app';
import type {
  AppAdvisorWatcherSummary,
  BackgroundProcess,
  GitHubPullRequestWatchProgress,
  GitHubWorkflowRunArtifactReceiptV1,
  PipelineRunArtifactReceiptV1,
} from '@canopy/desktop-shared/types';
import type { ExecutionState } from '@canopy/execution-engine/types/pipeline';
import type { PipelineRunRowState } from '@/lib/pipelineRunRowState';
import { useActivityStore } from '@/stores/activityStore';
import {
  retainAppAdvisorWatchersBridge,
  useAppAdvisorWatchersStore,
} from '@/stores/appAdvisorWatchersStore';
import {
  chatDelegationKey,
  useDelegationActivityStore,
} from '@/stores/delegationActivityStore';
import {
  chatBackgroundRunKey,
  chatBackgroundWorkKey,
  dismissChatBackgroundRun,
  markChatBackgroundRunsSeenLive,
  publishChatBackgroundPullRequests,
  publishChatBackgroundRuns,
  useChatBackgroundWorkStore,
  type ChatBackgroundPullRequest,
  type ChatBackgroundRunReceipt,
} from '@/stores/chatBackgroundWorkStore';
import {
  isExecutionRecordMissing,
  usePipelineRunsStore,
} from '@/stores/pipelineRunsStore';
import { usePipelineExecutionSummaryInterest } from '@/stores/pipelineDetailCoordinator';
import {
  chatFailurePlace,
  failureDetails,
  raiseActionFailure,
  type ActionFailureInput,
} from '@/stores/actionFailureStore';
import { gitActionFailureRaiser } from '@/stores/githubStore';
import { openPipelineExecutionFromUi } from '@/lib/panels/open-pipeline-execution';
import { detectChatStoreSurface } from '@/stores/chat/surface';
import { backgroundProcessToTask } from '@/lib/background-tasks';
import { WatcherManagementButton } from '@/components/watchers/WatcherManagementButton';
import {
  watchersForPipelineExecution,
  watchersForSubscriberDestination,
} from '@/components/watchers/watcherFilters';
import {
  triggerTitle,
  watcherTargetDisplay,
  watcherOwnerDelegateDisplay,
  localWatcherProgressLabel,
} from '@/components/watchers/watcherDisplay';
import { useBackgroundTaskActions } from '../activity/useBackgroundTaskActions';
import { reportBackgroundProcessSelection } from '@/lib/current-ui-state/backgroundProcessesUiState';
import { useSubagentEntryActionsValue } from '@/components/subagents/subagent-entry-actions';
import { useScopeCapabilities } from '@/hooks/useScopeCapabilities';
import {
  isFollowingWatcher,
  refreshGitHubWorkflowRunReceipt,
} from './agent-artifact-projection';
import { openAgentArtifactNavigation } from './agent-artifact-navigation';
import {
  requestManagedDelegationStop,
  requestManagedDelegationStopAll,
} from './managed-delegation-stop';

const EMPTY_PROCESSES: readonly BackgroundProcess[] = [];
const EMPTY_AGENTS: readonly BackgroundTrayAgent[] = [];
const EMPTY_RUNS: Readonly<Record<string, ChatBackgroundRunReceipt>> = {};
const EMPTY_PULL_REQUESTS: Readonly<Record<string, ChatBackgroundPullRequest>> =
  {};

export interface ChatBackgroundTrayProps {
  readonly target: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly chatId: string;
  };
  readonly children?: (
    tray: ReactNode,
    counts: BackgroundTrayCounts,
    sections: ComposerWorkDrawerSections,
  ) => ReactNode;
}

function raiseRunFailure(
  target: ChatBackgroundTrayProps['target'],
  failure: ActionFailureInput,
): void {
  raiseActionFailure(chatFailurePlace(target), failure);
}

function openOnGitHub(
  url: string,
  target: ChatBackgroundTrayProps['target'],
): void {
  const raiseFailure = gitActionFailureRaiser(
    target.projectId,
    target.worktreeId,
  );
  void window.api.browser.openLink({ url }).catch((error: unknown): void => {
    const appError = toAppError(resolveClientAppError(error));
    if (appError)
      raiseFailure(inlineFailure(appError, "Couldn't open GitHub."));
  });
}

interface WatchedPullRequest {
  readonly watcherId: string;
  readonly active: boolean;
  readonly pr: GitHubPullRequestWatchProgress;
}

function watchedPullRequests(
  summaries: readonly AppAdvisorWatcherSummary[],
  target: ChatBackgroundTrayProps['target'],
): ReadonlyMap<string, WatchedPullRequest> {
  const rows = new Map<string, WatchedPullRequest>();
  for (const watcher of summaries) {
    if (
      watcher.trigger !== 'github_pull_requests_changed' ||
      watcher.destination.projectId !== target.projectId ||
      watcher.destination.worktreeId !== target.worktreeId ||
      watcher.destination.chatId !== target.chatId
    )
      continue;
    const active = isFollowingWatcher(watcher);
    for (const pr of watcher.githubPullRequestProgress?.pullRequests ?? []) {
      const key = `github-pr:${pr.repository}#${pr.number}`;
      const held = rows.get(key);
      const newer =
        held === undefined ||
        held.pr.observedAt.localeCompare(pr.observedAt) < 0;
      rows.set(key, {
        ...(newer ? { watcherId: watcher.id, pr } : held),
        active: active || (held?.active ?? false),
      });
    }
  }
  return rows;
}

function isLiveStatus(status: BackgroundTrayRunStatus): boolean {
  return (
    status === 'running' || status === 'needs-input' || status === 'paused'
  );
}

export function ChatBackgroundTray({
  target,
  children,
}: ChatBackgroundTrayProps): JSX.Element | null {
  const { projectId, worktreeId, chatId } = target;
  const chatKey = chatBackgroundWorkKey(projectId, worktreeId, chatId);
  const botMonitors = useBackgroundTrayBotMonitors(
    botIdForProjectId(projectId),
  );
  const processes = useActivityStore(
    useShallow((state): readonly BackgroundProcess[] => {
      const all = state.bgProcesses[`${projectId}/${worktreeId}`];
      return all === undefined
        ? EMPTY_PROCESSES
        : all.filter((process) => process.chatId === chatId);
    }),
  );
  const publishedAgents = useChatBackgroundWorkStore(
    (state) => state.agentsByChat[chatKey] ?? EMPTY_AGENTS,
  );
  const agentLive = useChatBackgroundWorkStore((state) => state.agentLive);
  const agents = useMemo(
    () =>
      publishedAgents.map((agent): BackgroundTrayAgent => {
        const live = agentLive[`${chatKey}\0${agent.id}`];
        if (live === undefined) return agent;
        return {
          ...agent,
          status: live.status,
          ...(live.steps.length === 0 ? {} : { steps: live.steps }),
        };
      }),
    [agentLive, chatKey, publishedAgents],
  );
  const liveDelegations = useDelegationActivityStore((state) => {
    const entry =
      state.byChat[chatDelegationKey(projectId, worktreeId, chatId)];
    return entry === undefined ? 0 : entry.live + entry.queued;
  });
  const unlistedDelegations = Math.max(
    0,
    liveDelegations -
      agents.filter((agent) => agent.kind === 'delegate').length,
  );
  const receipts = useChatBackgroundWorkStore(
    (state) => state.byChat[chatKey] ?? EMPTY_RUNS,
  );
  const { pipelineReceipts, githubReceipts } = useMemo(() => {
    const all = Object.values(receipts);
    return {
      pipelineReceipts: all.filter(
        (receipt): receipt is PipelineRunArtifactReceiptV1 =>
          receipt.kind === 'pipeline_run',
      ),
      githubReceipts: all.filter(
        (receipt): receipt is GitHubWorkflowRunArtifactReceiptV1 =>
          receipt.kind === 'github_workflow_run',
      ),
    };
  }, [receipts]);
  const executionIds = useMemo(
    () => pipelineReceipts.map((receipt) => receipt.executionId),
    [pipelineReceipts],
  );
  usePipelineExecutionSummaryInterest(executionIds);
  const states = usePipelineRunsStore(
    useShallow((state) =>
      executionIds.map(
        (id): ExecutionState | PipelineRunRowState | undefined =>
          state.statesById[id] ?? state.rowStatesById[id],
      ),
    ),
  );
  const summaryStatuses = usePipelineRunsStore(
    useShallow((state) =>
      executionIds.map(
        (id) => state.summaries.find((summary) => summary.id === id)?.status,
      ),
    ),
  );
  const missing = usePipelineRunsStore(
    useShallow((state) =>
      executionIds.map((id) => isExecutionRecordMissing(state, id)),
    ),
  );
  const unloadedKey = executionIds
    .filter((_, index) => states[index] === undefined && !missing[index])
    .join('\0');
  const lookups = useRef(
    new Map<string, { cancel: () => void; recover: () => void }>(),
  );
  const [unavailable, setUnavailable] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  useEffect(() => {
    const active = lookups.current;
    const recover = (): void => {
      for (const lookup of active.values()) lookup.recover();
    };
    window.addEventListener('focus', recover);
    window.addEventListener('online', recover);
    return (): void => {
      window.removeEventListener('focus', recover);
      window.removeEventListener('online', recover);
      for (const lookup of active.values()) lookup.cancel();
      active.clear();
    };
  }, []);
  useEffect(() => {
    const active = lookups.current;
    const ids = new Set(unloadedKey ? unloadedKey.split('\0') : []);
    for (const [id, lookup] of active) {
      if (ids.has(id)) continue;
      lookup.cancel();
      active.delete(id);
    }
    setUnavailable((previous) =>
      Array.from(previous).every((id) => ids.has(id))
        ? previous
        : new Set(Array.from(previous).filter((id) => ids.has(id))),
    );
    for (const id of ids) {
      if (active.has(id)) continue;
      let timer: number | undefined;
      let disposed = false;
      let pending = false;
      let requested = false;
      let failed = false;
      active.set(id, {
        cancel(): void {
          disposed = true;
          window.clearTimeout(timer);
        },
        recover(): void {
          if (!failed || timer !== undefined) return;
          if (pending) requested = true;
          else void load();
        },
      });
      async function load(): Promise<void> {
        pending = true;
        requested = false;
        const row = await usePipelineRunsStore
          .getState()
          .loadExecutionRowState(id);
        pending = false;
        if (
          disposed ||
          row !== null ||
          isExecutionRecordMissing(usePipelineRunsStore.getState(), id)
        ) {
          failed = false;
          return;
        }
        if (!failed) {
          failed = true;
          timer = window.setTimeout((): void => {
            timer = undefined;
            void load();
          }, 2000);
        } else {
          setUnavailable((previous) =>
            previous.has(id) ? previous : new Set(previous).add(id),
          );
          if (requested) void load();
        }
      }
      void load();
    }
  }, [unloadedKey]);
  useEffect(() => retainAppAdvisorWatchersBridge(), []);
  const { watchers, completedWatchers } = useAppAdvisorWatchersStore(
    useShallow((state) => ({
      watchers: state.watchers,
      completedWatchers: state.completedWatchers,
    })),
  );
  const chatWatchers = useMemo(
    (): BackgroundTrayWatcher[] =>
      watchersForSubscriberDestination(watchers, target).flatMap((watcher) => {
        const status = watcher.waiting ? 'waiting' : watcher.status;
        if (status === 'firing' || status === 'fired') return [];
        const display = watcherTargetDisplay(watcher.target);
        const progress = localWatcherProgressLabel(watcher);
        return [
          {
            id: watcher.id,
            name: watcher.label || display.title,
            watching: display.title,
            trigger: triggerTitle(watcher.trigger),
            status,
            details: [
              ...(display.subtitle
                ? [{ label: 'Context', value: display.subtitle }]
                : []),
              ...display.details,
              ...(watcher.ownerDelegate
                ? [
                    {
                      label: 'Helper agent',
                      value: watcherOwnerDelegateDisplay(watcher.ownerDelegate)
                        .name,
                    },
                  ]
                : []),
              ...(progress
                ? [
                    {
                      label: 'Progress',
                      value: progress,
                    },
                  ]
                : []),
            ],
            followUpInstruction: watcher.followUpInstruction,
            deliveryError: watcher.deliveryError,
          },
        ];
      }),
    [watchers, target],
  );
  const deleteWatcher = useCallback(
    (watcherId: string, notifySubscriber: boolean) =>
      useAppAdvisorWatchersStore
        .getState()
        .deleteWatcher(watcherId, { notifySubscriber }),
    [],
  );
  const liveGitHubReceipts = useMemo(
    () =>
      githubReceipts.map((receipt) =>
        refreshGitHubWorkflowRunReceipt(receipt, [
          ...watchers,
          ...completedWatchers,
        ]),
      ),
    [completedWatchers, githubReceipts, watchers],
  );
  useEffect(() => {
    publishChatBackgroundRuns(chatKey, liveGitHubReceipts);
  }, [chatKey, liveGitHubReceipts]);
  const watchedNow = useMemo(
    () =>
      watchedPullRequests([...watchers, ...completedWatchers], {
        projectId,
        worktreeId,
        chatId,
      }),
    [chatId, completedWatchers, projectId, watchers, worktreeId],
  );
  useEffect(() => {
    publishChatBackgroundPullRequests(chatKey, watchedNow);
  }, [chatKey, watchedNow]);
  const heldPullRequests = useChatBackgroundWorkStore(
    (state) => state.pullRequestsByChat[chatKey] ?? EMPTY_PULL_REQUESTS,
  );
  const pullRequests = useMemo(() => {
    const merged = new Map<string, WatchedPullRequest>(
      Object.entries(heldPullRequests).map(([key, held]) => [
        key,
        { ...held, active: false },
      ]),
    );
    for (const [key, now] of Array.from(watchedNow)) {
      const held = merged.get(key);
      merged.set(
        key,
        held === undefined || held.pr.observedAt <= now.pr.observedAt
          ? now
          : { ...held, active: now.active },
      );
    }
    return merged;
  }, [heldPullRequests, watchedNow]);
  const { seenLive, dismissed } = useChatBackgroundWorkStore(
    useShallow((state) => ({
      seenLive: state.seenLive,
      dismissed: state.dismissed,
    })),
  );
  const candidates = [
    ...pipelineReceipts.flatMap((receipt, index): BackgroundTrayRun[] => {
      const state = states[index];
      const known = state?.status ?? summaryStatuses[index];
      if (known === undefined) {
        if (missing[index] || !unavailable.has(receipt.executionId)) return [];
        return [
          {
            id: receipt.dedupeKey,
            kind: 'pipeline',
            name: receipt.pipelineName,
            status: 'unavailable',
            startedAt: null,
            dag: null,
            question: null,
            repository: null,
          },
        ];
      }
      return [
        pipelineBackgroundTrayRun(receipt.dedupeKey, receipt, known, state),
      ];
    }),
    ...liveGitHubReceipts.flatMap((receipt): BackgroundTrayRun[] => {
      const run = githubBackgroundTrayRun(receipt.dedupeKey, receipt);
      const watched = [...watchers, ...completedWatchers].some(
        (watcher) =>
          watcher.id === receipt.watcherId && isFollowingWatcher(watcher),
      );
      return run.status === 'running' && !watched ? [] : [run];
    }),
    ...Array.from(pullRequests).flatMap(
      ([key, { active, pr }]): BackgroundTrayRun[] => {
        const run = githubPullRequestBackgroundTrayRun(key, pr);
        return run.status === 'running' && !active ? [] : [run];
      },
    ),
  ];
  const liveRunKey = candidates
    .filter((run) => isLiveStatus(run.status))
    .map((run) => run.id)
    .join('\0');
  useEffect(() => {
    if (liveRunKey !== '') {
      markChatBackgroundRunsSeenLive(chatKey, liveRunKey.split('\0'));
    }
  }, [chatKey, liveRunKey]);
  const runs = candidates.filter((run) => {
    if (run.status === 'unavailable' || isLiveStatus(run.status)) return true;
    const key = chatBackgroundRunKey(chatKey, run.id);
    return seenLive[key] === true && dismissed[key] !== true;
  });

  const tasks = useMemo(
    () => processes.map(backgroundProcessToTask),
    [processes],
  );
  const reportSelectedProcess = useCallback(
    (selectedTaskId: string | null): void =>
      reportBackgroundProcessSelection({
        projectId,
        worktreeId,
        processes,
        selectedTaskId,
      }),
    [processes, projectId, worktreeId],
  );
  const taskActions = useBackgroundTaskActions({
    projectId,
    worktreeId,
    processes,
    onSelectedTaskIdChange: reportSelectedProcess,
  });
  const { delegationStop } = useScopeCapabilities({ projectId });
  const stopAll = useCallback(
    (): Promise<boolean> =>
      requestManagedDelegationStopAll({ projectId, worktreeId, chatId }),
    [chatId, projectId, worktreeId],
  );
  const stopAgent = useCallback(
    (agent: BackgroundTrayAgent): Promise<boolean> =>
      agent.kind === 'delegate' && agent.target !== null
        ? requestManagedDelegationStop(
            { projectId, worktreeId, chatId },
            agent.target.id,
          )
        : Promise.resolve(false),
    [chatId, projectId, worktreeId],
  );
  const subagentActions = useSubagentEntryActionsValue(
    { projectId, worktreeId },
    chatId,
    true,
  );
  const pipelineReceipt = useCallback(
    (runKey: string): PipelineRunArtifactReceiptV1 | null => {
      const receipt = receipts[runKey];
      return receipt?.kind === 'pipeline_run' ? receipt : null;
    },
    [receipts],
  );
  const stopRun = useCallback(
    async (runKey: string): Promise<void> => {
      const receipt = pipelineReceipt(runKey);
      if (receipt === null) return;
      const report = (
        reason: Pick<ActionFailureInput, 'caught' | 'details'>,
      ): void =>
        raiseRunFailure(
          { projectId, worktreeId, chatId },
          {
            source: 'chat-run-stop',
            message: "Couldn't stop this run.",
            ...reason,
            retry: () => stopRun(runKey),
          },
        );
      await window.pipelines.cancelExecution(receipt.executionId).then(
        (result) => {
          if (!result.success) report({ details: result.error });
        },
        (error: unknown) => report(failureDetails(error)),
      );
    },
    [chatId, pipelineReceipt, projectId, worktreeId],
  );
  const openRun = useCallback(
    (runKey: string): void => {
      const pullRequest = pullRequests.get(runKey);
      if (pullRequest !== undefined) {
        openOnGitHub(pullRequest.pr.url, target);
        return;
      }
      const receipt = receipts[runKey];
      if (receipt === undefined) return;
      if (receipt.kind === 'github_workflow_run') {
        void openAgentArtifactNavigation(
          receipt.navigationTarget,
          chatFailurePlace(target),
        );
        return;
      }
      const owner = {
        projectId: receipt.projectId,
        worktreeId: receipt.worktreeId,
      };
      if (detectChatStoreSurface() === 'main') {
        void openPipelineExecutionFromUi({
          executionId: receipt.executionId,
          owner,
          origin: {
            chatTabId: chatId,
            ownerKey: `${projectId}/${worktreeId}`,
          },
        });
        return;
      }
      void openAgentArtifactNavigation({
        kind: 'pipeline_execution',
        executionId: receipt.executionId,
        ...owner,
      });
    },
    [chatId, projectId, pullRequests, receipts, worktreeId, target],
  );
  const openRunJob = useCallback(
    (runKey: string, jobId: string): void => {
      const receipt = liveGitHubReceipts.find(
        (item) => item.dedupeKey === runKey,
      );
      if (receipt === undefined) {
        openRun(runKey);
        return;
      }
      const job = receipt.jobs?.find((item) => item.jobId === jobId);
      if (job === undefined) return;
      openOnGitHub(job.htmlUrl, target);
    },
    [liveGitHubReceipts, openRun, target],
  );
  const renderRunWatcher = useCallback(
    (run: BackgroundTrayRun): JSX.Element | null => {
      const pullRequest = pullRequests.get(run.id);
      if (pullRequest !== undefined) {
        const { repository, number } = pullRequest.pr;
        const following = watchers.filter(
          (watcher) =>
            watcher.status === 'active' &&
            watcher.target.kind === 'github_pull_requests' &&
            watcher.destination.projectId === projectId &&
            watcher.destination.worktreeId === worktreeId &&
            watcher.destination.chatId === chatId &&
            watcher.target.items.some(
              (item) =>
                item.repository === repository && item.number === number,
            ),
        );
        return following.length === 0 ? null : (
          <WatcherManagementButton
            appearance="drawer"
            watchers={following}
            modalTitle="Pull request watchers"
            modalEmptyMessage="No active watchers for this pull request."
            ariaLabel="Manage pull request watchers"
            dataTestId={`background-tray-run-watchers-pr-${pullRequest.pr.number}`}
          />
        );
      }
      const receipt = receipts[run.id];
      if (receipt === undefined) return null;
      const matching =
        receipt.kind === 'pipeline_run'
          ? watchersForPipelineExecution(watchers, {
              projectId: receipt.projectId,
              worktreeId: receipt.worktreeId,
              executionId: receipt.executionId,
              pipelineId: receipt.pipelineId,
            })
          : watchers.filter((watcher) => watcher.id === receipt.watcherId);
      if (matching.length === 0) return null;
      return receipt.kind === 'pipeline_run' ? (
        <WatcherManagementButton
          appearance="drawer"
          watchers={matching}
          modalTitle="Pipeline watchers"
          modalEmptyMessage="No active watchers for this pipeline."
          ariaLabel="Manage pipeline watchers"
          dataTestId={`background-tray-run-watchers-${receipt.executionId}`}
        />
      ) : (
        <WatcherManagementButton
          appearance="drawer"
          watchers={matching}
          modalTitle="GitHub workflow watchers"
          modalEmptyMessage="No active watchers for this workflow run."
          ariaLabel="Manage GitHub workflow watchers"
          dataTestId={`background-tray-run-watchers-${receipt.runId}`}
        />
      );
    },
    [chatId, projectId, pullRequests, receipts, watchers, worktreeId],
  );
  const resumeRun = useCallback(
    async (runKey: string): Promise<void> => {
      const receipt = pipelineReceipt(runKey);
      if (receipt === null) return;
      const report = (
        reason: Pick<ActionFailureInput, 'caught' | 'details'>,
      ): void =>
        raiseRunFailure(
          { projectId, worktreeId, chatId },
          {
            source: 'chat-run-resume',
            message: "Couldn't resume this run.",
            ...reason,
            retry: () => resumeRun(runKey),
          },
        );
      await usePipelineRunsStore
        .getState()
        .resumeExecution(receipt.executionId)
        .then(
          (result) => {
            if (!result.success) report({ details: result.error });
          },
          (error: unknown) => report(failureDetails(error)),
        );
    },
    [chatId, pipelineReceipt, projectId, worktreeId],
  );
  const dismissRun = useCallback(
    (runKey: string): void => dismissChatBackgroundRun(chatKey, runKey),
    [chatKey],
  );

  return (
    <BackgroundTray
      renderWithDetails={
        children
          ? (panel, details, sections): ReactNode => (
              <>
                {children(
                  panel,
                  backgroundTrayCounts({
                    tasks,
                    agents,
                    runs,
                    watchers: chatWatchers,
                    botMonitors,
                    unlistedDelegations,
                  }),
                  sections,
                )}
                {details}
              </>
            )
          : undefined
      }
      presentation={children ? 'tab' : 'drawer'}
      chatId={chatId}
      tasks={tasks}
      taskActions={taskActions}
      agents={agents}
      unlistedDelegations={unlistedDelegations}
      runs={runs}
      watchers={chatWatchers}
      onDeleteWatcher={deleteWatcher}
      {...(botMonitors ? { botMonitors } : {})}
      onOpenAgent={subagentActions?.openSubagentChat}
      {...(delegationStop === true
        ? { onStopAgent: stopAgent, onStopAllDelegations: stopAll }
        : {})}
      onViewTree={subagentActions?.viewTree}
      onStopRun={stopRun}
      onRespondRun={openRun}
      onResumeRun={resumeRun}
      onDismissRun={dismissRun}
      onOpenRun={openRun}
      onRunJobClick={openRunJob}
      renderRunWatcher={renderRunWatcher}
    />
  );
}
