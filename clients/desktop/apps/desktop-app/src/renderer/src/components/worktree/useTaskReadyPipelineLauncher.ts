import {
  useCallback,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react';
import {
  WORKSPACE_ROOT_REPO_ID,
  WORKSPACE_ROOT_REPO_NAME,
} from '@canopy/desktop-shared/types';
import type {
  PipelineData,
  PipelineInfo,
  PipelineLookupRequest,
} from '@canopy/execution-engine/types/pipeline';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { loadDisabledPipelineIdsBestEffort } from '@/lib/pipelineEnablement';
import type { PipelineExecutionScope } from '@canopy/protocol/pipelines';
import type {
  PipelineRepoChoice,
  PipelinePluginCollectionRunContext,
} from '@/components/activity/PipelineTriggerModal';
import type { PipelineWatcherSelection } from '@/components/activity/usePipelineRunWatcher';
import { extractIpcErrorMessage } from '@/lib/errors';
import { useChatStore } from '@/stores/chatStore';
import { useProjectsStore } from '@/stores/projectsStore';
import { useNavigationStore } from '@/stores/navigationStore';
import { usePipelineRunsStore } from '@/stores/pipelineRunsStore';
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';

export type TaskReadyPipelineLaunchTarget =
  | { kind: 'new-worktree'; baseWorktreeId?: string; baseBranch?: string }
  | { kind: 'branch'; branchName: string }
  | { kind: 'worktree'; worktreeId: string }
  | { kind: 'cowork' };

export interface TaskReadyPipelineLaunchContext {
  workspaceId: string;
  taskText: string;
  cwd: string;
  repoChoices: PipelineRepoChoice[];
  target: TaskReadyPipelineLaunchTarget;
  executionScope: PipelineExecutionScope;
  initialPipeline?: TaskReadyPipelinePick;
  purpose?: 'attach';
  review?: TaskReadyPipelineInsertion;
}

export type TaskReadyPipelineLaunchOutcome =
  | 'dispatched'
  | 'review'
  | 'unresolved';

export interface TaskReadyPipelinePick {
  readonly id: string;
  readonly source: PipelineInfo['source'];
}

export interface TaskReadyPipelineLaunchOptions {
  initialPipeline?: TaskReadyPipelinePick;
  purpose?: 'attach';
  review?: TaskReadyPipelineInsertion;
}

export interface TaskReadyPipelineInsertion extends TaskReadyPipelinePick {
  readonly pipeline: PipelineData;
  readonly inputs: Record<string, string> | undefined;
  readonly selectedRepoId: string | undefined;
  readonly pluginCollectionContext: PipelinePluginCollectionRunContext;
  readonly watcherSelection: PipelineWatcherSelection | null;
}

export interface UseTaskReadyPipelineLauncherResult {
  ctx: TaskReadyPipelineLaunchContext | null;
  running: boolean;
  runError: string | null;
  watcherSelection: PipelineWatcherSelection | null;
  setWatcherSelection: Dispatch<
    SetStateAction<PipelineWatcherSelection | null>
  >;
  open: (
    workspaceId: string,
    taskText: string,
    target: TaskReadyPipelineLaunchTarget,
    options?: TaskReadyPipelineLaunchOptions,
  ) => Promise<boolean>;
  close: () => void;
  run: (
    pipelineId: string,
    pipeline: PipelineData,
    inputs: Record<string, string> | undefined,
    selectedRepoId: string | undefined,
    pluginCollectionContext: PipelinePluginCollectionRunContext,
  ) => Promise<boolean>;
  launch: (
    workspaceId: string,
    taskText: string,
    target: TaskReadyPipelineLaunchTarget,
    insertion: TaskReadyPipelineInsertion,
    targetChanged: boolean,
  ) => Promise<TaskReadyPipelineLaunchOutcome>;
}

function currentDefinitionLookup(
  insertion: TaskReadyPipelineInsertion,
  cwd: string,
): PipelineLookupRequest | null {
  const info = insertion.pipeline.info;
  switch (info.source) {
    case 'project':
      return info.filePath
        ? { id: info.id, cwd, filePath: info.filePath }
        : null;
    case 'shared':
      return info.remoteId
        ? { source: 'shared', remoteId: info.remoteId }
        : null;
    default:
      return { id: info.id, source: info.source };
  }
}

async function readCurrentDefinition(
  insertion: TaskReadyPipelineInsertion,
  cwd: string,
): Promise<PipelineData | null> {
  const lookup = currentDefinitionLookup(insertion, cwd);
  if (lookup === null) return null;
  try {
    const result = await window.pipelines.get(lookup);
    return result.success && result.data ? result.data : null;
  } catch (error: unknown) {
    reportClientAppError(error);
    return null;
  }
}

function isSameDefinition(a: PipelineData, b: PipelineData): boolean {
  return (
    a.info.source === b.info.source &&
    JSON.stringify(a.content) === JSON.stringify(b.content)
  );
}

export function useTaskReadyPipelineLauncher(): UseTaskReadyPipelineLauncherResult {
  const projects = useProjectsStore((state) => state.projects);
  const [ctx, setCtx] = useState<TaskReadyPipelineLaunchContext | null>(null);
  const openGenerationRef = useRef(0);
  const [running, setRunning] = useState(false);
  const [runError, setRunError] = useState<string | null>(null);
  const [watcherSelection, setWatcherSelection] =
    useState<PipelineWatcherSelection | null>(null);

  const resolveContext = useCallback(
    async (
      workspaceId: string,
      taskText: string,
      target: TaskReadyPipelineLaunchTarget,
      options: TaskReadyPipelineLaunchOptions,
    ): Promise<TaskReadyPipelineLaunchContext | null> => {
      const launchOptions = {
        ...(options.initialPipeline === undefined
          ? {}
          : { initialPipeline: options.initialPipeline }),
        ...(options.purpose === undefined ? {} : { purpose: options.purpose }),
      };
      const workspace = projects.find((p) => p.id === workspaceId);
      if (!workspace) return null;

      if (target.kind === 'cowork') {
        if (workspace.type !== 'cowork') return null;
        let cwd: string;
        try {
          cwd = await window.api.homeGetCoworkRoot({ workspaceId });
        } catch {
          return null;
        }
        if (!cwd) return null;
        return {
          workspaceId,
          taskText,
          cwd,
          repoChoices: [],
          target,
          executionScope: 'directory',
          ...launchOptions,
        };
      }

      if (workspace.type === 'cowork') return null;

      if (target.kind === 'worktree') {
        const worktreeExists = workspace.worktrees.some(
          (worktree) => worktree.uuid === target.worktreeId,
        );
        if (!worktreeExists) return null;
        let cwd: string;
        try {
          cwd = await window.api.getWorktreePath({
            projectId: workspaceId,
            worktreeId: target.worktreeId,
          });
        } catch {
          return null;
        }
        if (!cwd) return null;
        return {
          workspaceId,
          taskText,
          cwd,
          repoChoices: [],
          target,
          executionScope: 'worktree',
          ...launchOptions,
        };
      }

      let cwd: string | undefined;
      const repoChoices: PipelineRepoChoice[] = [];
      if (workspace.type === 'single-repo') {
        cwd = workspace.repoPath;
      } else if (workspace.type === 'multi-repo') {
        cwd = workspace.sourceRepoPath;
        if (workspace.sourceRepoPath) {
          repoChoices.push({
            repoId: WORKSPACE_ROOT_REPO_ID,
            repoName: WORKSPACE_ROOT_REPO_NAME,
          });
        }
        for (const repo of workspace.repos) {
          repoChoices.push({ repoId: repo.id, repoName: repo.name });
        }
      }
      if (!cwd) return null;
      return {
        workspaceId,
        taskText,
        cwd,
        repoChoices,
        target,
        executionScope: 'worktree',
        ...launchOptions,
      };
    },
    [projects],
  );

  const open = useCallback(
    async (
      workspaceId: string,
      taskText: string,
      target: TaskReadyPipelineLaunchTarget,
      options: TaskReadyPipelineLaunchOptions = {},
    ): Promise<boolean> => {
      const generation = ++openGenerationRef.current;
      const resolved = await resolveContext(
        workspaceId,
        taskText,
        target,
        options,
      );
      if (resolved === null || generation !== openGenerationRef.current)
        return false;
      setRunError(null);
      setCtx(
        options.review === undefined
          ? resolved
          : { ...resolved, review: options.review },
      );
      return true;
    },
    [resolveContext],
  );

  const close = useCallback((): void => {
    if (running) return;
    setCtx(null);
    setRunError(null);
    setWatcherSelection(null);
  }, [running]);

  const runImmediately = useCallback(
    async (
      cwd: string,
      target: Extract<
        TaskReadyPipelineLaunchTarget,
        { kind: 'worktree' | 'cowork' }
      >,
      workspaceId: string,
      taskText: string,
      pipelineId: string,
      pipeline: PipelineData,
      inputs: Record<string, string> | undefined,
      pluginCollectionContext: PipelinePluginCollectionRunContext,
      watcher: PipelineWatcherSelection | null,
      checkedDefinition: boolean,
    ): Promise<boolean> => {
      try {
        const result = await window.pipelines.execute(pipeline.content, {
          cwd,
          pipelineFilePath:
            pipeline.info.source === 'project'
              ? pipeline.info.filePath
              : undefined,
          repoPath: pipeline.info.source === 'project' ? cwd : undefined,
          pipelineId,
          projectId: workspaceId,
          ...(target.kind === 'worktree'
            ? { worktreeId: target.worktreeId }
            : {}),
          eventName: 'task_ready',
          eventData: { task_ready: { task_text: taskText } },
          ...(inputs && Object.keys(inputs).length > 0 ? { inputs } : {}),
          ...(checkedDefinition ? { requireSentDefinition: true } : {}),
          ...(watcher
            ? {
                appAdvisorPipelineWatchers: [
                  {
                    destination: watcher.destination,
                    watcher: watcher.followUpInstruction
                      ? { followUpInstruction: watcher.followUpInstruction }
                      : {},
                  },
                ],
              }
            : {}),
          pluginCollectionPreferences: pluginCollectionContext.preferences,
          modelConfig: pluginCollectionContext.modelConfig,
          ...(pluginCollectionContext.modelAliasPreferences
            ? {
                modelAliasPreferences:
                  pluginCollectionContext.modelAliasPreferences,
              }
            : {}),
          ...(pluginCollectionContext.pipelinePreferenceLocator
            ? {
                pipelinePreferenceLocator:
                  pluginCollectionContext.pipelinePreferenceLocator,
              }
            : {}),
          ...(pipeline.info.source === 'shared' &&
          pipeline.info.serverId &&
          pipeline.info.remoteId
            ? {
                sharedPipeline: {
                  serverId: pipeline.info.serverId,
                  remoteId: pipeline.info.remoteId,
                },
              }
            : {}),
        });

        if (!result.success) {
          setRunning(false);
          setRunError(result.error ?? 'Workflow execution failed');
          return false;
        }

        if (target.kind === 'worktree') {
          useChatStore
            .getState()
            .selectWorktree(workspaceId, target.worktreeId);
        }
        useNavigationStore
          .getState()
          .navigate(target.kind === 'cowork' ? 'workflows-library' : 'main');

        setRunning(false);
        setCtx(null);
        setWatcherSelection(null);
        return true;
      } catch (err: unknown) {
        setRunning(false);
        setRunError(extractIpcErrorMessage(err));
        return false;
      }
    },
    [],
  );

  const runInContext = useCallback(
    async (
      ctx: TaskReadyPipelineLaunchContext,
      watcher: PipelineWatcherSelection | null,
      pipelineId: string,
      pipeline: PipelineData,
      inputs: Record<string, string> | undefined,
      selectedRepoId: string | undefined,
      pluginCollectionContext: PipelinePluginCollectionRunContext,
      checkedDefinition = false,
    ): Promise<boolean> => {
      setRunning(true);
      setRunError(null);

      if (ctx.target.kind === 'worktree' || ctx.target.kind === 'cowork') {
        return runImmediately(
          ctx.cwd,
          ctx.target,
          ctx.workspaceId,
          ctx.taskText,
          pipelineId,
          pipeline,
          inputs,
          pluginCollectionContext,
          watcher,
          checkedDefinition,
        );
      }

      const target = ctx.target;

      try {
        const created = await useProjectsStore
          .getState()
          .createWorktree(ctx.workspaceId, {
            suppressStartPage: true,
            ...(target.kind === 'branch'
              ? { existingBranch: target.branchName }
              : {}),
            ...(target.kind === 'new-worktree' && target.baseWorktreeId
              ? { baseWorktreeId: target.baseWorktreeId }
              : {}),
            ...(target.kind === 'new-worktree' && target.baseBranch
              ? { baseBranch: target.baseBranch }
              : {}),
            onRegistered: () => useNavigationStore.getState().navigate('main'),
          });
        if (!created) {
          setRunning(false);
          setRunError('Failed to create worktree');
          return false;
        }
        if (target.kind === 'new-worktree') {
          useProjectsStore
            .getState()
            .enqueuePendingTaskBranchNaming(
              ctx.workspaceId,
              created.id,
              ctx.taskText,
            );
        }

        usePipelineRunsStore.getState().enqueuePendingExecution({
          projectId: ctx.workspaceId,
          worktreeId: created.id,
          pipelineId,
          pipelineContent: pipeline.content,
          ...(selectedRepoId ? { selectedRepoId } : {}),
          eventName: 'task_ready',
          eventData: { task_ready: { task_text: ctx.taskText } },
          ...(inputs && Object.keys(inputs).length > 0 ? { inputs } : {}),
          ...(checkedDefinition ? { requireSentDefinition: true } : {}),
          pluginCollectionPreferences: pluginCollectionContext.preferences,
          modelConfig: pluginCollectionContext.modelConfig,
          ...(pluginCollectionContext.modelAliasPreferences
            ? {
                modelAliasPreferences:
                  pluginCollectionContext.modelAliasPreferences,
              }
            : {}),
          ...(pluginCollectionContext.pipelinePreferenceLocator
            ? {
                pipelinePreferenceLocator:
                  pluginCollectionContext.pipelinePreferenceLocator,
              }
            : {}),
          ...(pipeline.info.source === 'shared' &&
          pipeline.info.serverId &&
          pipeline.info.remoteId
            ? {
                sharedPipeline: {
                  serverId: pipeline.info.serverId,
                  remoteId: pipeline.info.remoteId,
                },
              }
            : {}),
          pipelineName: pipeline.info.name,
          taskText: ctx.taskText,
          ...(watcher
            ? {
                watcherDestination: watcher.destination,
                ...(watcher.followUpInstruction
                  ? {
                      watcherFollowUpInstruction: watcher.followUpInstruction,
                    }
                  : {}),
              }
            : {}),
        });

        setRunning(false);
        setCtx(null);
        setWatcherSelection(null);
        return true;
      } catch (err: unknown) {
        setRunning(false);
        setRunError(
          err instanceof Error ? err.message : 'Failed to execute workflow',
        );
        return false;
      }
    },
    [runImmediately],
  );

  const run = useCallback(
    async (
      pipelineId: string,
      pipeline: PipelineData,
      inputs: Record<string, string> | undefined,
      selectedRepoId: string | undefined,
      pluginCollectionContext: PipelinePluginCollectionRunContext,
    ): Promise<boolean> =>
      ctx === null
        ? false
        : runInContext(
            ctx,
            watcherSelection,
            pipelineId,
            pipeline,
            inputs,
            selectedRepoId,
            pluginCollectionContext,
          ),
    [ctx, watcherSelection, runInContext],
  );

  const launch = useCallback(
    async (
      workspaceId: string,
      taskText: string,
      target: TaskReadyPipelineLaunchTarget,
      insertion: TaskReadyPipelineInsertion,
      targetChanged: boolean,
    ): Promise<TaskReadyPipelineLaunchOutcome> => {
      const generation = ++openGenerationRef.current;
      const accountEpoch = useWorkspaceContextStore.getState().accountEpoch;
      const isCurrent = (): boolean =>
        generation === openGenerationRef.current &&
        accountEpoch === useWorkspaceContextStore.getState().accountEpoch;
      const resolved = await resolveContext(workspaceId, taskText, target, {
        initialPipeline: { id: insertion.id, source: insertion.source },
      });
      if (resolved === null || !isCurrent()) return 'unresolved';
      const review = (): TaskReadyPipelineLaunchOutcome => {
        setCtx({ ...resolved, review: insertion });
        return 'review';
      };
      const [current, disabledIds] = await Promise.all([
        targetChanged
          ? Promise.resolve(null)
          : readCurrentDefinition(insertion, resolved.cwd),
        loadDisabledPipelineIdsBestEffort(),
      ]);
      if (!isCurrent()) return 'unresolved';
      if (
        current === null ||
        disabledIds.has(insertion.id) ||
        !isSameDefinition(current, insertion.pipeline)
      ) {
        setRunError(null);
        return review();
      }
      const dispatched = await runInContext(
        resolved,
        insertion.watcherSelection,
        insertion.id,
        current,
        insertion.inputs,
        insertion.selectedRepoId,
        insertion.pluginCollectionContext,
        true,
      );
      if (dispatched) return 'dispatched';
      return isCurrent() ? review() : 'unresolved';
    },
    [resolveContext, runInContext],
  );

  return {
    ctx,
    running,
    runError,
    watcherSelection,
    setWatcherSelection,
    open,
    close,
    run,
    launch,
  };
}
