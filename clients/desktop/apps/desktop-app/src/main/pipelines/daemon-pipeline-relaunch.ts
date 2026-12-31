import { isAbsolute } from 'node:path';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { admitsRuntimeCommitPreference } from '@canopy/execution-engine/node/pipelines/daemon-eligibility';
import { WORKER_PIPELINE_LAUNCH_EVENT_TEXT_MAX_BYTES } from '@canopy/protocol/canopy-core';
import type {
  ExecutionOptions,
  ExecutionRuntime,
} from '@canopy/execution-engine/node/pipelines/executor/types';
import {
  childRunLineage,
  keepsSavedChildGrants,
} from '@canopy/execution-engine/node/pipelines/executor/child-run-lineage';
import { relativeToExecutionsDir } from '@canopy/execution-engine/node/pipelines/executor/execution-state';
import { resolveReplayLocation } from '@canopy/execution-engine/node/pipelines/executor/replay-location';
import { savedPipeline } from '@canopy/execution-engine/node/pipelines/executor/saved-pipeline';
import { loadPipelinePackageExecutionOverlay } from '@canopy/execution-engine/node/pipelines/package-runtime';
import type { ExecutionState } from '@canopy/execution-engine/types/pipeline';
import { resumedRun } from './daemon-pipeline-child-steps';
import {
  buildDaemonPipelineLaunch,
  type DaemonPipelineIneligibleReason,
  type DaemonPipelineLaunch,
} from './daemon-pipeline-route';
import { pipelineSpeedError } from './codex-speed';
import {
  isClaudeRecoveryStep,
  mayHoldTerminalCheckpoint,
} from './daemon-pipeline-worker-control';

export interface DaemonPipelineRelaunchRequest {
  readonly runtime: ExecutionRuntime;
  readonly env: Readonly<Record<string, string>>;
  readonly repoPath?: string;
  readonly inputs?: ExecutionOptions['inputs'];
  readonly claudeWorkerStrictMcp: boolean;
  readonly ranInDaemon?: boolean;
  readonly signal?: AbortSignal;
  readonly authorization?: Pick<
    ExecutionOptions,
    'executionContext' | 'childPipelineAuthorizations'
  >;
}

function planEditedInPlace(
  { event_data: stored }: ExecutionState,
  executionsDir: string,
): string | undefined {
  const file = stored?.plan_ready?.plan_path ?? stored?.task_ready?.plan_path;
  return file && relativeToExecutionsDir(executionsDir, file) === null
    ? file
    : undefined;
}

function fitsLaunch(text: string): boolean {
  return Buffer.byteLength(text) <= WORKER_PIPELINE_LAUNCH_EVENT_TEXT_MAX_BYTES;
}

function savedTaskFile(
  { event_data: stored }: ExecutionState,
  executionsDir: string,
): string | undefined {
  const file = stored?.task_ready?.task_path;
  return file &&
    (!isAbsolute(file) || relativeToExecutionsDir(executionsDir, file) !== null)
    ? file
    : undefined;
}

function savedEvent(
  state: ExecutionState,
  planFile: string | undefined,
  executionsDir: string,
): Pick<ExecutionOptions, 'eventName' | 'eventData' | 'planId'> | null {
  const {
    event_name: eventName,
    event_data: stored,
    rerun_context: kept,
  } = state;
  if (eventName === 'plan_ready') {
    const text = kept?.event_data?.plan_ready?.plan_text;
    const file = stored?.plan_ready?.plan_path;
    return {
      eventName,
      eventData: {
        plan_ready:
          text && planFile === undefined && fitsLaunch(text)
            ? { plan_text: text }
            : { plan_path: file },
      },
      planId: state.planId,
    };
  }
  if (eventName === 'task_ready') {
    const { task_text: text, plan_text: planText } =
      kept?.event_data?.task_ready ?? {};
    const task =
      text && fitsLaunch(text)
        ? { task_text: text }
        : { task_path: savedTaskFile(state, executionsDir) };
    if (!task.task_text && !task.task_path) return null;
    const plan =
      planText !== undefined && !fitsLaunch(planText)
        ? stored?.task_ready?.plan_path
        : planFile;
    return {
      eventName,
      eventData: {
        task_ready: {
          ...task,
          ...(plan === undefined
            ? { plan_text: planText }
            : { plan_path: plan }),
        },
      },
    };
  }
  return state.planId ? { planId: state.planId } : {};
}

export type SavedRunLaunch =
  | { readonly ok: true; readonly launch: DaemonPipelineLaunch }
  | {
      readonly ok: false;
      readonly reason:
        | DaemonPipelineIneligibleReason
        | 'child_run'
        | 'launch_failed';
    };

export type SavedRunKeptReason =
  | Extract<SavedRunLaunch, { ok: false }>['reason']
  | 'model_speed'
  | 'no_owner'
  | 'shared_retry';

function mayContinueTerminalMode(state: ExecutionState): boolean {
  return Object.values(state.jobs).some((job) =>
    Object.values(job.steps).some(
      (step) =>
        step.agentTerminalMode === true ||
        (step.agentTerminalMode !== false && isClaudeRecoveryStep(step)),
    ),
  );
}

export function savedRunKeptInApp(
  state: ExecutionState,
  failedOnlyRetry: boolean,
): SavedRunKeptReason | null {
  if (
    state.parent_execution_id !== undefined &&
    state.nesting_depth === undefined
  )
    return 'child_run';
  if (state.execution_context === undefined) return 'no_owner';
  const scope = state.scope ?? state.target?.scope ?? 'worktree';
  if (scope === 'worktree' && !(state.project_id && state.worktree_id))
    return 'scope';
  if (failedOnlyRetry && state.shared_pipeline_source !== undefined)
    return 'shared_retry';
  if (mayContinueTerminalMode(state)) return 'terminal_mode';
  return pipelineSpeedError(state.model_config) === undefined
    ? null
    : 'model_speed';
}

export async function buildSavedRunLaunch(
  stored: ExecutionState,
  request: DaemonPipelineRelaunchRequest,
): Promise<SavedRunLaunch> {
  try {
    return await buildRelaunch(stored, request, true);
  } catch (error) {
    if (request.signal?.aborted) throw error;
    return { ok: false, reason: 'launch_failed' };
  }
}

export async function buildDaemonPipelineRelaunch(
  stored: ExecutionState,
  request: DaemonPipelineRelaunchRequest,
): Promise<DaemonPipelineLaunch | null> {
  const built = await buildRelaunch(stored, request);
  if (!built.ok) return null;
  const { runtimeModels, modelProviders } = built.launch.pipelineLaunch;
  return runtimeModels === undefined ||
    admitsRuntimeCommitPreference(request.env, modelProviders !== undefined)
    ? built.launch
    : null;
}

function copiedTriggerFile(
  { event_data: event }: ExecutionState,
  planFile: string | undefined,
): boolean {
  const { plan_ready: plan, task_ready: task } = event ?? {};
  return (
    Boolean(task?.task_path) ||
    (planFile === undefined && Boolean(plan?.plan_path ?? task?.plan_path))
  );
}

async function buildRelaunch(
  stored: ExecutionState,
  request: DaemonPipelineRelaunchRequest,
  appStartedRun = false,
): Promise<SavedRunLaunch> {
  const { runtime, claudeWorkerStrictMcp } = request;
  const lineage =
    stored.parent_execution_id === undefined
      ? undefined
      : await childRunLineage(stored, runtime.executionsDir);
  if (
    lineage === null ||
    (lineage &&
      !keepsSavedChildGrants(
        stored,
        request.authorization?.childPipelineAuthorizations,
      ))
  )
    return { ok: false, reason: 'child_run' };
  if (mayHoldTerminalCheckpoint(stored, request.ranInDaemon === true))
    return { ok: false, reason: 'terminal_mode' };
  const state = await resolveReplayLocation(stored, runtime);
  const { target, pipeline_package_snapshot: packaged } = state;
  const packageOverlay = await loadPipelinePackageExecutionOverlay(packaged);
  const planFile = planEditedInPlace(state, runtime.executionsDir);
  const event = savedEvent(state, planFile, runtime.executionsDir);
  if (event === null) return { ok: false, reason: 'trigger' };
  try {
    const built = await buildDaemonPipelineLaunch(
      savedPipeline(state),
      {
        ...event,
        executionContext: state.execution_context,
        ...request.authorization,
        runtime,
        pipelineId: state.pipeline_id,
        executionId: state.id,
        cwd: target && target.scope !== 'global' ? target.path : state.cwd,
        repoPath: request.repoPath ?? state.repo_path,
        scope: state.scope ?? target?.scope,
        target,
        executionCheckoutRoot: state.execution_checkout_root,
        projectId: state.project_id,
        worktreeId: state.worktree_id,
        pipelineFileDir: state.pipeline_file_dir,
        pipelineSource: state.pipeline_source,
        assetPaths: state.pipeline_assets?.asset_paths,
        pipelineDataDir: state.pipeline_assets?.pipeline_data_dir,
        assetsDir: state.pipeline_assets?.assets_dir,
        env: { ...request.env },
        modelConfig: state.model_config,
        modelAliasPreferences: state.model_alias_preferences,
        pluginCollectionPreferences: state.plugin_collection_preferences,
        botModeOrigins: state.bot_mode_origins,
        claudeWorkerStrictMcp,
      },
      request.signal,
      {
        inputs: { ...state.inputs, ...request.inputs },
        run: resumedRun(state, request.inputs),
        ...(lineage && { depth: lineage.depth }),
        copiedTriggerFile: appStartedRun && copiedTriggerFile(state, planFile),
        pluginCollections: state.resolved_plugin_collections,
        ...(packaged &&
          packageOverlay && {
            package: { overlay: packageOverlay, bindings: packaged.bindings },
          }),
      },
    );
    if (!built.ok) return built;
    const { planPath, ownerBound } = built.launch.pipelineLaunch;
    if (planFile !== undefined && planFile !== planPath)
      return { ok: false, reason: 'trigger' };
    return lineage && ownerBound ? { ok: false, reason: 'child_run' } : built;
  } catch (error) {
    if (
      error instanceof CanopyOperationError &&
      error.payload.code === 'worker.pipeline.launchRefused'
    )
      return { ok: false, reason: 'launch_failed' };
    throw error;
  }
}
