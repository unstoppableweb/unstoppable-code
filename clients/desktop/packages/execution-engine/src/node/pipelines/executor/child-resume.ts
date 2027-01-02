import { randomUUID } from 'node:crypto';
import type {
  ExecutionState,
  PauseInputRequest,
  PipelinePauseResponse,
  PipelineStatusReason,
  PipelineStatusReasonSource,
  StepResult,
} from '@canopy/execution-engine/types/pipeline';
import { claimSawStopRequest, loadExecutionClaim } from './execution-state';
import { isKnownOrphanedExecution } from './owner-fence';
import { resolveReplayLocation } from './replay-location';
import type { RunStepOptions } from './step-runner';
import type { ResolvePipelineTargetResult } from './types';

export interface SavedChildResume {
  readonly kind: 'resume';
  readonly claim: string;
  readonly state: ExecutionState;
  readonly statusReasonIds: string[];
  readonly pauseResponses: PipelinePauseResponse[];
}

export interface SavedChildWait {
  readonly kind: 'wait';
  readonly request: PauseInputRequest;
}

export type SavedChildDecision =
  | SavedChildResume
  | { readonly kind: 'outcome'; readonly child: ExecutionState }
  | SavedChildWait;

function waitFor(title: string, message: string): SavedChildWait {
  return { kind: 'wait', request: { title, message, fields: [] } };
}

export const CHILD_STILL_RUNNING_TITLE = 'The child workflow is still running';

const RUNNING = waitFor(
  CHILD_STILL_RUNNING_TITLE,
  'The child workflow of this step is still running on its own. Continue once it has ended.',
);
const UNREADABLE = waitFor(
  'The child workflow can’t continue',
  'The saved run of the child workflow is missing or damaged. Nothing was started again. Restore it and continue, or cancel this run.',
);
const FOREIGN = waitFor(
  'The child workflow can’t continue',
  'The saved child workflow run doesn’t belong to this step. Nothing was started again. Restore the right one and continue, or cancel this run.',
);
const UNANSWERED = waitFor(
  'The child workflow is waiting',
  'The child workflow is paused for an answer that can’t be given here. Answer it in the child workflow, then continue.',
);
const STOPPING = waitFor(
  'The child workflow was asked to stop',
  'The child workflow of this step was asked to stop, so it was not continued. Cancel or continue the child workflow itself, then continue.',
);
export const CHILD_KEPT_CHANGING = waitFor(
  'The child workflow kept changing',
  'The child workflow run kept changing while this step tried to continue it. Nothing was started again. Continue to try again.',
);

function isLive({ status }: ExecutionState): boolean {
  return status === 'pending' || status === 'running';
}

function stepOf(
  options: RunStepOptions,
): Omit<PipelineStatusReasonSource, 'child_execution_id' | 'child_reason_id'> {
  return {
    job_id: options.jobId,
    step_id: options.parentStepId ?? options.step.id,
    attempt: options.attempt ?? 0,
    iteration: options.iteration ?? 1,
  };
}

export function childPauseReasons(
  child: ExecutionState,
  options: RunStepOptions,
): PipelineStatusReason[] | undefined {
  if (child.status !== 'paused') return undefined;
  const source = { ...stepOf(options), child_execution_id: child.id };
  const reasons: PipelineStatusReason[] = child.status_reasons.map(
    (reason) => ({
      ...reason,
      id: randomUUID(),
      source: { ...source, child_reason_id: reason.id },
    }),
  );
  const checkpoint = child.shutdown_checkpoint;
  if (checkpoint)
    reasons.push({
      id: randomUUID(),
      kind: 'app_shutdown',
      code: 'app_shutdown',
      detected_at: checkpoint.detected_at,
      source: { ...source, child_reason_id: checkpoint.id },
    });
  return reasons;
}

export function waitingStep(
  request: PauseInputRequest,
  options: RunStepOptions,
): Partial<StepResult> {
  return {
    child_execution_id: options.resumeChildExecutionId,
    pause_requested: true,
    input_request: request,
    pause_reasons: [
      {
        id: randomUUID(),
        kind: 'input_required',
        code: 'input_requested',
        detected_at: new Date().toISOString(),
        source: stepOf(options),
      },
    ],
  };
}

export function runsElsewhere({
  runtime,
  step,
}: Pick<RunStepOptions, 'runtime' | 'step'>): boolean {
  const { target } = step;
  return (
    runtime.delegateChildPipeline !== undefined &&
    (target?.scope === 'worktree' ||
      target?.scope === 'global' ||
      (target?.scope === 'directory' && target.path !== undefined))
  );
}

export function keepStoppedChild(
  result: StepResult,
  before: StepResult | undefined,
): StepResult {
  const childId = before?.child_execution_id;
  if (
    result.status !== 'cancelled' ||
    childId === undefined ||
    (result.child_execution_id !== undefined &&
      result.child_execution_id !== childId)
  )
    return result;
  return {
    ...result,
    child_execution_id: childId,
    ...(before?.selected_child_reason_ids && {
      selected_child_reason_ids: before.selected_child_reason_ids,
    }),
    ...(before?.child_pause_responses && {
      child_pause_responses: before.child_pause_responses,
    }),
  };
}

export function answersToPendingPauses(
  child: ExecutionState,
  responses: readonly PipelinePauseResponse[] | undefined,
): PipelinePauseResponse[] {
  return (responses ?? []).filter((response) =>
    child.pending_pauses.some(
      (pause) =>
        pause.id === response.checkpoint_id &&
        pause.job_id === response.job_id &&
        pause.step_id === response.step_id,
    ),
  );
}

export async function decideSavedChild(
  options: RunStepOptions,
): Promise<SavedChildDecision | undefined> {
  const childExecutionId = options.resumeChildExecutionId;
  if (childExecutionId === undefined || runsElsewhere(options))
    return undefined;
  const { executionsDir } = options.runtime;
  const read = (): ReturnType<typeof loadExecutionClaim> =>
    loadExecutionClaim(childExecutionId, executionsDir).catch(() => null);
  let loaded = await read();
  if (!loaded) return UNREADABLE;
  let child = loaded.state;
  const step = stepOf(options);
  if (
    child.parent_execution_id !== options.executionId ||
    child.parent_step_id !== step.step_id ||
    (child.parent_attempt ?? 0) !== step.attempt ||
    (child.parent_iteration ?? 1) !== step.iteration
  )
    return FOREIGN;
  if (isLive(child)) {
    if (!(await isKnownOrphanedExecution(child))) return RUNNING;
    const { recoverOrphanedPipelineExecutions } =
      await import('./crash-recovery');
    await recoverOrphanedPipelineExecutions([childExecutionId], executionsDir);
    loaded = await read();
    if (!loaded) return UNREADABLE;
    child = loaded.state;
    if (isLive(child)) return RUNNING;
  }
  if (child.status !== 'paused') return { kind: 'outcome', child };
  const reasonIds = new Set(child.status_reasons.map(({ id }) => id));
  if (child.shutdown_checkpoint) reasonIds.add(child.shutdown_checkpoint.id);
  const { pending_pauses: pauses } = child;
  const statusReasonIds = (options.resumeChildReasonIds ?? []).filter((id) =>
    reasonIds.has(id),
  );
  const pauseResponses = answersToPendingPauses(
    child,
    options.resumeChildPauseResponses,
  );
  const answered = statusReasonIds.length > 0 || pauseResponses.length > 0;
  if (!answered && reasonIds.size > 0) return { kind: 'outcome', child };
  if (!answered && pauses.length > 0) return UNANSWERED;
  if (claimSawStopRequest(loaded.claim)) return STOPPING;
  return {
    kind: 'resume',
    claim: loaded.claim,
    state: child,
    statusReasonIds,
    pauseResponses,
  };
}

export async function savedChildPlace(
  child: ExecutionState,
  named: ResolvePipelineTargetResult,
  runtime: RunStepOptions['runtime'],
): Promise<{
  readonly place: ResolvePipelineTargetResult;
  readonly elsewhere: boolean;
}> {
  const located = await resolveReplayLocation(child, runtime);
  const { target } = located;
  if (!target) return { place: named, elsewhere: false };
  const place: ResolvePipelineTargetResult = {
    cwd: target.scope === 'global' ? named.cwd : target.path,
    scope: located.scope ?? target.scope,
    target,
    ...(located.project_id !== undefined && { projectId: located.project_id }),
    ...(located.worktree_id !== undefined && {
      worktreeId: located.worktree_id,
    }),
    ...(located.repo_path !== undefined && { repoPath: located.repo_path }),
  };
  return {
    place,
    elsewhere:
      place.cwd !== named.cwd ||
      place.scope !== named.scope ||
      place.projectId !== named.projectId ||
      place.worktreeId !== named.worktreeId,
  };
}
