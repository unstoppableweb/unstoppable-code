import { resolveReplayLocation } from '@canopy/execution-engine/node/pipelines/executor/replay-location';
import { buildPipelineSecretBindings } from '../execution-secrets/bindings';
import {
  executionSecretUnavailableError,
  type RedeemedExecutionSecrets,
} from '@canopy/core-runtime/node/execution-secrets';
import { authorizePipelineReplay } from './pipeline-replay-authorization';
import { assertWorkflowRunNotHeldNow } from '../automations/schedule-fail-closed-hold';
import { pipelineSpeedError } from './codex-speed';
import { randomUUID } from 'node:crypto';
import { access, stat } from 'node:fs/promises';
import type {
  OperationOrigin,
  WorkerPipelineControlOutcome,
  WorkerPipelineExecutionResumeParams,
} from '@canopy/protocol/canopy-core';
import type { BrowserWindow } from 'electron';
import {
  loadExecutionState,
  type ExecutionOptions,
  type ExecutionState,
} from '@canopy/execution-engine/node/pipelines/executor';
import type { PipelineScalar } from '@canopy/execution-engine/types/pipeline';
import { resolveEnvironmentForRuntime } from '@canopy/desktop-shared/lib/user-environment';
import { readPreferencesFile } from '../lib/preferences-store';
import { resolveWorktreeCwd } from '../lib/resolve-worktree';
import { readEnvironmentConfig } from '../lib/user-environment-store';
import { isClaudePipelineWorkerTurnedOff } from '../lib/claude-tui-workers';
import { getResourceMonitorService } from '../resource-monitor';
import { guardStoredBotPath } from '../bots/bot-entry-guard';
import { holdSplitStartsForWorkflowControl } from '../services/split-lock-service';
import { buildPipelinePreferenceEnv } from './preference-env';
import {
  getActiveExecutionHandle,
  hasActiveExecution,
  releaseExecutionReservation,
  reserveExecution,
  trackExecution,
} from './pipeline-execution-registry';
import { buildPipelineBaseBranchEnv } from './worktree-base-branch-env';
import { cancelPendingTransientRetryTimer } from './transient-error-retry-scheduler';
import { latchNativeQuotaFromResumedReasons } from './pipeline-quota-latch';
import {
  controlPipelineThroughLocalWorker,
  followExecutionHandle,
  remoteControlBrings,
} from './pipeline-worker-dispatch';
import {
  pipelineExecutorControls,
  readStoredPipelineExecution,
} from './pipeline-worker-host';

export interface ResumePipelineExecutionFromMainRequest {
  executionId: string;
  statusReasonIds?: string[];
  inputAnswers?: Record<string, PipelineScalar>;
  pauseResponses?: ExecutionOptions['pauseResponses'];
  inputs?: ExecutionOptions['inputs'];
  repoPath?: string;
  cwd?: string;
  env?: Record<string, string>;
  allowStaleNoop?: boolean;
  replayQuotaLatch?: boolean;
  transientRetryOwnToken?: number;
  initiationSource: 'user' | 'automation' | 'portal';
  origin?: OperationOrigin;
  persistInitiationSource?: boolean;
  keepsStarter?: true;
  portalCommandId?: string;
  getWindow: () => BrowserWindow | null;
  onEvent?: ExecutionOptions['onEvent'];
  onStepOutput?: ExecutionOptions['onStepOutput'];
}

export type ResumePipelineExecutionFromMainResult =
  | { status: 'started'; state: ExecutionState }
  | { status: 'stale-noop'; state: ExecutionState }
  | { status: 'already-running'; state: ExecutionState };

const STATUS_REASON_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

async function exists(target: string, directory = false): Promise<boolean> {
  try {
    if (directory) return (await stat(target)).isDirectory();
    await access(target);
    return true;
  } catch {
    return false;
  }
}

async function resolveStoredCwd(state: ExecutionState): Promise<string> {
  if (state.target?.scope === 'directory') {
    if (await exists(state.target.path, true)) return state.target.path;
    throw new Error(
      `Directory target path does not exist: ${state.target.path}`,
    );
  }
  if (state.target?.scope === 'worktree') {
    if (await exists(state.target.path, true)) return state.target.path;
    throw new Error(
      `Worktree target "${state.target.workspace_id}/${state.target.worktree_id}" no longer exists`,
    );
  }
  if (state.project_id && state.worktree_id) {
    try {
      const cwd = resolveWorktreeCwd(state.project_id, state.worktree_id);
      if (await exists(cwd)) return cwd;
    } catch {
      if (state.scope === 'worktree') {
        throw new Error(
          `Worktree target "${state.project_id}/${state.worktree_id}" no longer exists`,
        );
      }
    }
  }
  return state.cwd;
}

export async function currentPipelineControlEnv(
  state: ExecutionState,
  own: {
    readonly cwd?: string;
    readonly env?: Readonly<Record<string, string>>;
  } = {},
): Promise<{ env: Record<string, string>; claudeWorkerStrictMcp: boolean }> {
  const runtime = await runtimeEnvironment(state.project_id);
  const preferences = await readPreferencesFile();
  return {
    claudeWorkerStrictMcp: isClaudePipelineWorkerTurnedOff(preferences),
    env: {
      ...runtime.env,
      ...(await buildPipelinePreferenceEnv(preferences, state.project_id)),
      ...(await buildPipelineBaseBranchEnv({
        cwd: own.cwd ?? state.cwd,
        projectId: state.project_id,
        worktreeId: state.worktree_id,
      })),
      ...own.env,
    },
  };
}

async function runtimeEnvironment(workspaceId?: string): Promise<{
  env: Record<string, string>;
}> {
  try {
    const { data } = await readEnvironmentConfig();
    const resolved = resolveEnvironmentForRuntime(data, {
      runtime: 'pipeline',
      ...(workspaceId ? { workspaceId } : {}),
    });
    return {
      env: resolved.publicApplied,
    };
  } catch {
    throw executionSecretUnavailableError();
  }
}

const RESUME_OUTCOMES = {
  started: 'started',
  'stale-noop': 'stale_noop',
  'already-running': 'already_running',
} as const satisfies Record<
  ResumePipelineExecutionFromMainResult['status'],
  WorkerPipelineControlOutcome
>;

function resumeStatusOf(
  outcome: WorkerPipelineControlOutcome,
): ResumePipelineExecutionFromMainResult['status'] {
  if (outcome === 'stale_noop') return 'stale-noop';
  if (outcome === 'already_running') return 'already-running';
  return 'started';
}

export async function resumePipelineExecutionFromMain(
  request: ResumePipelineExecutionFromMainRequest,
): Promise<ResumePipelineExecutionFromMainResult> {
  validateStatusReasonIds(request.statusReasonIds);
  const params: WorkerPipelineExecutionResumeParams = {
    requestId: request.portalCommandId ?? randomUUID(),
    executionId: request.executionId,
    ...(request.statusReasonIds
      ? { statusReasonIds: request.statusReasonIds }
      : {}),
    ...(request.pauseResponses?.length
      ? {
          pauseResponses: request.pauseResponses.map((response) => ({
            ...(response.checkpoint_id !== undefined
              ? { checkpointId: response.checkpoint_id }
              : {}),
            jobId: response.job_id,
            stepId: response.step_id,
            ...(response.answers ? { answers: response.answers } : {}),
          })),
        }
      : {}),
    ...(request.allowStaleNoop ? { allowStaleNoop: true } : {}),
    initiationSource: request.initiationSource,
    ...(request.persistInitiationSource
      ? { persistInitiationSource: true }
      : {}),
  };
  const state = await readStoredPipelineExecution(request.executionId);
  const keepsStarter = canKeepStarter(state) && request.keepsStarter;
  if (request.replayQuotaLatch !== false)
    await latchNativeQuotaFromResumedReasons(
      state?.status_reasons,
      request.statusReasonIds,
      state?.project_id,
    );
  const secretBindings = await buildPipelineSecretBindings({
    workspaceId: state?.project_id,
  });
  cancelPendingTransientRetryTimer(
    request.executionId,
    request.transientRetryOwnToken,
  );
  const settled = await controlPipelineThroughLocalWorker(
    { operation: 'worker.pipeline.execution.resume', params },
    async (control, _signal, secrets) => {
      if (control.operation !== 'worker.pipeline.execution.resume')
        throw new Error('Unexpected workflow control.');
      const command = control.params;
      const result = await resumeOnLocalWorker(
        {
          ...request,
          statusReasonIds: command.statusReasonIds,
          pauseResponses: command.pauseResponses?.map((response) => ({
            ...(response.checkpointId !== undefined
              ? { checkpoint_id: response.checkpointId }
              : {}),
            job_id: response.jobId,
            step_id: response.stepId,
            ...(response.answers ? { answers: response.answers } : {}),
          })),
          allowStaleNoop: command.allowStaleNoop,
          initiationSource: command.initiationSource,
          persistInitiationSource: command.persistInitiationSource,
        },
        secrets,
      );
      return { outcome: RESUME_OUTCOMES[result.status], state: result.state };
    },
    request.origin ??
      (request.initiationSource === 'automation' ? 'automation' : 'client'),
    secretBindings,
    {
      ...remoteControlBrings(request),
      ...(request.cwd && { cwd: request.cwd }),
      ...(request.repoPath && { repoPath: request.repoPath }),
      ...(request.inputs && { inputs: request.inputs }),
      ...(request.inputAnswers && { inputAnswers: request.inputAnswers }),
      ...(request.env && { env: request.env }),
      ...(keepsStarter && { keepsStarter }),
    },
  );
  return { status: resumeStatusOf(settled.outcome), state: settled.state };
}

export function canKeepStarter(state: ExecutionState | null): boolean {
  return (
    state?.initiator?.kind === 'automation' &&
    (Boolean(state.initiator.startedWithoutAgent) ||
      state.parent_execution_id !== undefined)
  );
}

function validateStatusReasonIds(statusReasonIds: string[] | undefined): void {
  if (statusReasonIds) {
    if (statusReasonIds.length === 0) {
      throw new Error('statusReasonIds must contain at least one reason ID');
    }
    if (new Set(statusReasonIds).size !== statusReasonIds.length) {
      throw new Error('statusReasonIds must not contain duplicate reason IDs');
    }
    if (
      statusReasonIds.some(
        (reasonId) => !STATUS_REASON_ID_PATTERN.test(reasonId),
      )
    ) {
      throw new Error('statusReasonIds contains a malformed reason ID');
    }
  }
}

function holdResumeSplitStarts(state: ExecutionState): () => void {
  const { project_id: projectId, worktree_id: worktreeId } = state;
  if ((state.scope ?? 'worktree') !== 'worktree' || !projectId || !worktreeId)
    return () => undefined;
  return holdSplitStartsForWorkflowControl(
    projectId,
    worktreeId,
    'resuming a workflow execution',
  );
}

async function resumeOnLocalWorker(
  request: ResumePipelineExecutionFromMainRequest,
  secrets: RedeemedExecutionSecrets,
): Promise<ResumePipelineExecutionFromMainResult> {
  const { createElectronExecutionRuntime } =
    await import('./execution-runtime');
  const runtime = createElectronExecutionRuntime(request.getWindow);
  runtime.resourceMonitor = getResourceMonitorService();
  const storedState = await loadExecutionState(
    request.executionId,
    runtime.executionsDir,
  );
  const state = storedState
    ? await resolveReplayLocation(storedState, runtime)
    : null;
  if (!state) throw new Error(`Execution "${request.executionId}" not found`);
  const speedError = pipelineSpeedError(state.model_config);
  if (speedError) throw new Error(speedError);
  const continuationInitiationSource = request.persistInitiationSource
    ? request.initiationSource
    : state.initiation_source;

  if (hasActiveExecution(request.executionId)) {
    const active = getActiveExecutionHandle(request.executionId);
    if (active?.resumePaused) {
      const activeState = active.getState();
      const activeSpeedError = pipelineSpeedError(activeState.model_config);
      if (activeSpeedError) throw new Error(activeSpeedError);
      const hasPauseResponses = (request.pauseResponses?.length ?? 0) > 0;
      let activeReasonIds =
        request.statusReasonIds ??
        (hasPauseResponses
          ? []
          : activeState.status_reasons
              .filter((reason) => reason.kind !== 'input_required')
              .map((reason) => reason.id));
      if (request.allowStaleNoop && request.statusReasonIds) {
        const currentIds = new Set(
          activeState.status_reasons.map((reason) => reason.id),
        );
        if (activeState.shutdown_checkpoint) {
          currentIds.add(activeState.shutdown_checkpoint.id);
        }
        activeReasonIds = activeReasonIds.filter((id) => currentIds.has(id));
        if (activeReasonIds.length === 0 && !hasPauseResponses) {
          return { status: 'stale-noop', state: activeState };
        }
      }
      if (activeReasonIds.length === 0 && !hasPauseResponses) {
        return { status: 'already-running', state: activeState };
      }
      holdResumeSplitStarts(activeState)();
      const authorization = await authorizePipelineReplay(activeState);
      const resumedJobIds = new Set<string>();
      for (const reasonId of activeReasonIds) {
        const reason = activeState.status_reasons.find(
          (candidate) => candidate.id === reasonId,
        );
        if (reason) resumedJobIds.add(reason.source.job_id);
      }
      for (const response of request.pauseResponses ?? []) {
        resumedJobIds.add(response.job_id);
      }
      const resumedJobsSettledOrPaused = (
        candidateState: ExecutionState,
      ): boolean =>
        resumedJobIds.size > 0 &&
        Array.from(resumedJobIds).every((jobId) => {
          const jobStatus = candidateState.jobs[jobId]?.status;
          if (
            jobStatus === 'success' ||
            jobStatus === 'failure' ||
            jobStatus === 'cancelled' ||
            jobStatus === 'skipped'
          ) {
            return true;
          }
          return (
            candidateState.pending_pauses?.some(
              (checkpoint) => checkpoint.job_id === jobId,
            ) === true ||
            candidateState.status_reasons.some(
              (reason) => reason.source.job_id === jobId,
            )
          );
        });
      let observerDisposer: (() => void) | undefined;
      let observersRemoved = false;
      const removeObservers = (): void => {
        if (observersRemoved) return;
        observersRemoved = true;
        observerDisposer?.();
      };
      if (request.onEvent || request.onStepOutput) {
        if (!active.addObservers) {
          throw new Error(
            `Execution "${request.executionId}" cannot attach resume observers`,
          );
        }
        const onEvent: NonNullable<ExecutionOptions['onEvent']> = (event) => {
          try {
            request.onEvent?.(event);
          } finally {
            if (
              event.state.status === 'success' ||
              event.state.status === 'failure' ||
              event.state.status === 'cancelled' ||
              resumedJobsSettledOrPaused(event.state) ||
              (resumedJobIds.size === 0 && event.type === 'execution.paused')
            ) {
              removeObservers();
            }
          }
        };
        observerDisposer = active.addObservers({
          onEvent,
          onStepOutput: request.onStepOutput,
        });
      }
      try {
        const admitStart = (): void =>
          assertWorkflowRunNotHeldNow(
            activeState.pipeline_id,
            activeState.initiator,
          );
        admitStart();
        const resumedState = await active.resumePaused(
          activeReasonIds,
          request.pauseResponses,
          continuationInitiationSource,
          request.portalCommandId,
          {
            ...(authorization ?? {}),
            admitStart,
            ...(request.keepsStarter && { keepsStarter: true }),
          },
        );
        if (
          resumedState.status === 'success' ||
          resumedState.status === 'failure' ||
          resumedState.status === 'cancelled' ||
          resumedJobsSettledOrPaused(resumedState)
        ) {
          removeObservers();
        }
        return { status: 'started', state: resumedState };
      } catch (error) {
        removeObservers();
        throw error;
      }
    }
    return { status: 'already-running', state: active?.getState() ?? state };
  }
  let selectedReasonIds = request.statusReasonIds;
  if (request.allowStaleNoop && request.statusReasonIds?.length) {
    const activeIds = new Set(state.status_reasons.map((reason) => reason.id));
    if (state.shutdown_checkpoint) {
      activeIds.add(state.shutdown_checkpoint.id);
    }
    selectedReasonIds = request.statusReasonIds.filter((id) =>
      activeIds.has(id),
    );
    if (selectedReasonIds.length === 0) {
      return { status: 'stale-noop', state };
    }
  }
  if (
    request.allowStaleNoop &&
    (state.status === 'success' ||
      state.status === 'failure' ||
      state.status === 'cancelled')
  ) {
    return { status: 'stale-noop', state };
  }

  const releaseSplitStarts = holdResumeSplitStarts(state);
  let resource: { release(): void };
  try {
    resource = getResourceMonitorService().reservePipelineExecutionStart(
      request.executionId,
    );
  } catch (error) {
    releaseSplitStarts();
    throw error;
  }
  let ownsExecutionReservation = false;
  try {
    reserveExecution(request.executionId);
    ownsExecutionReservation = true;
    const preferences = await readPreferencesFile();
    const cwd = await guardStoredBotPath(
      request.cwd ?? (await resolveStoredCwd(state)),
    );
    const baseBranchEnv = await buildPipelineBaseBranchEnv({
      cwd,
      projectId: state.project_id,
      worktreeId: state.worktree_id,
    });
    const runtimeEnv = await runtimeEnvironment(state.project_id);
    const authorization = await authorizePipelineReplay(state);
    const preferenceEnv = await buildPipelinePreferenceEnv(
      preferences,
      state.project_id,
    );
    const admitStart = (): void =>
      assertWorkflowRunNotHeldNow(state.pipeline_id, state.initiator);
    admitStart();
    const handle = await pipelineExecutorControls.resume(request.executionId, {
      ...authorization,
      admitStart,
      cwd,
      statusReasonIds: selectedReasonIds,
      inputAnswers: request.inputAnswers,
      ...(request.keepsStarter && { keepsStarter: true }),
      pauseResponses: request.pauseResponses,
      inputs: request.inputs,
      repoPath: request.repoPath,
      initiationSource: continuationInitiationSource,
      ...(request.portalCommandId
        ? { portalCommandId: request.portalCommandId }
        : {}),
      claudeWorkerStrictMcp: isClaudePipelineWorkerTurnedOff(preferences),
      env: {
        ...runtimeEnv.env,
        ...preferenceEnv,
        ...baseBranchEnv,
        ...(request.env ?? {}),
      },
      secretEnv: Object.keys(secrets.env).length ? secrets.env : undefined,
      runtime,
      onEvent: request.onEvent,
      onStepOutput: request.onStepOutput,
    });
    trackExecution(handle);
    followExecutionHandle(handle);
    ownsExecutionReservation = false;
    return { status: 'started', state: handle.getState() };
  } catch (error) {
    if (ownsExecutionReservation) {
      releaseExecutionReservation(request.executionId);
    }
    throw error;
  } finally {
    releaseSplitStarts();
    resource.release();
  }
}
