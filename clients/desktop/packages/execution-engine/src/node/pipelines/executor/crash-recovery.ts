import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type {
  ExecutionState,
  PipelinePauseResponse,
  PipelineStatusReason,
} from '@canopy/execution-engine/types/pipeline';
import {
  isExecutionCancellationRequested,
  loadExecutionState,
  loadExecutionStateRevision,
  readEndingChildren,
  requestExecutionCancellation,
  saveExecutionStateIfUnchanged,
} from './execution-state';
import { isWaitingForActionChild } from './action-progress';
import { answersToPendingPauses } from './child-resume';
import { refreshAllJobGroups } from '@canopy/execution-engine/node/pipelines/executor/job-scheduler';
import {
  cancelRecoveredExecutionState,
  findPendingInputs,
  isKnownOrphanedExecution,
  syncPendingPauseForJob,
} from './pipeline-executor';
import { sortPauseCheckpoints } from './pause-checkpoints';
import {
  buildAgentRecoveryStepResult,
  buildNestedPipelineOutputs,
  childInputPause,
} from './step-runner';
import { pauseInterruptedExecution } from '@canopy/execution-engine/node/pipelines/executor/shutdown-recovery';
import { pipelineOwnerFields } from '@canopy/execution-engine/node/pipelines/executor/owner-fence';

function stampRecoveringLease(state: ExecutionState): ExecutionState {
  const epoch = pipelineOwnerFields().owner_lease_epoch;
  if (epoch !== undefined) state.owner_lease_epoch = epoch;
  return state;
}

function isTerminalExecutionStatus(
  status: ExecutionState['status'],
): status is 'success' | 'failure' | 'cancelled' {
  return status === 'success' || status === 'failure' || status === 'cancelled';
}

export interface PipelineRecoveryFailure {
  readonly executionId: string;
  readonly code: string | null;
  readonly name: string;
}

const FAILURE_IDENTIFIER = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

function describeFailure(error: unknown): {
  code: string | null;
  name: string;
} {
  if (typeof error !== 'object' || error === null)
    return { code: null, name: 'Error' };
  const code: unknown = Reflect.get(error, 'code');
  const name: unknown = Reflect.get(error, 'name');
  return {
    code:
      typeof code === 'string' && FAILURE_IDENTIFIER.test(code) ? code : null,
    name:
      typeof name === 'string' && FAILURE_IDENTIFIER.test(name)
        ? name
        : 'Error',
  };
}

async function unfinishedChildren(
  state: ExecutionState,
  executionsDir: string,
): Promise<string[]> {
  const named = new Set(await readEndingChildren(state.id, executionsDir));
  for (const job of Object.values(state.jobs))
    for (const step of Object.values(job.steps))
      if (
        step.child_execution_id &&
        !['success', 'failure', 'skipped'].includes(step.status)
      )
        named.add(step.child_execution_id);
  const unfinished: string[] = [];
  for (const childId of named) {
    const child = await loadExecutionState(childId, executionsDir);
    if (
      child?.parent_execution_id === state.id &&
      !isTerminalExecutionStatus(child.status)
    )
      unfinished.push(childId);
  }
  return unfinished;
}

function isAnsweredReason(
  { kind, source }: PipelineStatusReason,
  answers: readonly PipelinePauseResponse[],
): boolean {
  return (
    kind === 'input_required' &&
    answers.some(
      (answer) =>
        answer.job_id === source.job_id && answer.step_id === source.step_id,
    )
  );
}

function isNewChildReason(
  { status_reasons }: ExecutionState,
  { source }: PipelineStatusReason,
): boolean {
  return !status_reasons.some(
    (existing) =>
      existing.source.child_execution_id === source.child_execution_id &&
      existing.source.child_reason_id === source.child_reason_id,
  );
}

export async function recoverOrphanedPipelineExecutions(
  executionIds: readonly string[],
  executionsDir: string,
  onFailure?: (executionId: string, error: unknown) => void,
  onCancelled?: (state: ExecutionState) => Promise<void>,
): Promise<PipelineRecoveryFailure[]> {
  const errors: PipelineRecoveryFailure[] = [];
  const recovered = new Map<string, ExecutionState | null>();
  const visiting = new Set<string>();
  const recover = async (
    id: string,
    cancelFromParent = false,
  ): Promise<ExecutionState | null> => {
    const cancelRecovered =
      cancelFromParent && recovered.get(id)?.status === 'paused';
    if (recovered.has(id) && !cancelRecovered) return recovered.get(id) ?? null;
    if (visiting.has(id))
      throw new Error(`Cyclic child execution reference: ${id}`);
    visiting.add(id);
    try {
      let settleCancellation = cancelFromParent;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const loaded = await loadExecutionStateRevision(id, executionsDir);
        const state = loaded?.state ?? null;
        const expectedRevision = loaded?.revision;
        if (
          state?.status === 'paused' &&
          !settleCancellation &&
          (await isKnownOrphanedExecution(state)) &&
          (await isExecutionCancellationRequested(id, executionsDir))
        )
          settleCancellation = true;
        if (
          !state ||
          (!['pending', 'running'].includes(state.status) &&
            !(settleCancellation && state.status === 'paused')) ||
          (state.status !== 'paused' &&
            !(await isKnownOrphanedExecution(state)))
        ) {
          recovered.set(id, state);
          return state;
        }
        if (await isExecutionCancellationRequested(id, executionsDir)) {
          const children = await unfinishedChildren(state, executionsDir);
          for (const childId of children) {
            await requestExecutionCancellation(childId, executionsDir);
            const child = await recover(childId, true);
            if (child && ['running', 'pending'].includes(child.status)) {
              throw new Error(
                `Child execution ${child.id} still has a live or unknown owner`,
              );
            }
          }
          const cancelled = stampRecoveringLease(
            cancelRecoveredExecutionState(state),
          );
          if (onCancelled)
            await requestExecutionCancellation(id, executionsDir, children);
          const installed = await saveExecutionStateIfUnchanged(
            cancelled,
            executionsDir,
            expectedRevision,
            {
              ...(!onCancelled && { cancellation: 'clear_after' as const }),
              durable: true,
            },
          );
          if (!installed) {
            settleCancellation = true;
            continue;
          }
          recovered.set(id, cancelled);
          await onCancelled?.(cancelled);
          return cancelled;
        }
        if (state.status === 'paused' && !cancelFromParent) {
          recovered.set(id, state);
          return state;
        }
        const interrupted = new Set<string>();
        for (const [jobId, job] of Object.entries(state.jobs)) {
          if (
            ['success', 'failure', 'cancelled', 'skipped', 'paused'].includes(
              job.status,
            )
          )
            continue;
          interrupted.add(jobId);
          for (const [stepId, step] of Object.entries(job.steps)) {
            if (step.status !== 'running') continue;
            const definition = state.job_definitions[jobId]?.steps.find(
              (candidate) => candidate.id === stepId,
            );
            if (step.child_execution_id) {
              const child = await recover(step.child_execution_id);
              if (child && ['running', 'pending'].includes(child.status)) {
                throw new Error(
                  `Child execution ${child.id} still has a live or unknown owner`,
                );
              }
              const answers =
                child?.status === 'paused'
                  ? answersToPendingPauses(child, step.child_pause_responses)
                  : [];
              if (child?.status === 'paused') {
                const reasons = child.status_reasons
                  .filter((reason) => !isAnsweredReason(reason, answers))
                  .map((reason) => ({
                    ...reason,
                    id: randomUUID(),
                    source: {
                      job_id: jobId,
                      step_id: stepId,
                      attempt: job.retry_count ?? 0,
                      iteration: Math.max(1, job.iteration_count ?? 1),
                      child_execution_id: child.id,
                      child_reason_id: reason.id,
                    },
                  }));
                if (child.shutdown_checkpoint)
                  reasons.push({
                    id: randomUUID(),
                    kind: 'app_shutdown',
                    code: 'app_shutdown',
                    detected_at: child.shutdown_checkpoint.detected_at,
                    source: {
                      job_id: jobId,
                      step_id: stepId,
                      attempt: job.retry_count ?? 0,
                      iteration: Math.max(1, job.iteration_count ?? 1),
                      child_execution_id: child.id,
                      child_reason_id: child.shutdown_checkpoint.id,
                    },
                  });
                state.status_reasons.push(
                  ...reasons.filter((reason) =>
                    isNewChildReason(state, reason),
                  ),
                );
                const needsResume = reasons.some(
                  ({ kind }) =>
                    answers.length === 0 || kind !== 'input_required',
                );
                if (needsResume) {
                  step.status = 'paused';
                  step.pause_reasons = reasons;
                  job.status = 'paused';
                  if (answers.length === 0) {
                    Object.assign(step, childInputPause(child));
                    syncPendingPauseForJob(state, jobId);
                  }
                  continue;
                }
              }
              if (step.action_progress) {
                if (isWaitingForActionChild(step.action_progress))
                  delete step.log_format_hint;
                continue;
              }
              if (answers.length > 0) continue;
              if (child && isTerminalExecutionStatus(child.status)) {
                const status = child.status;
                Object.assign(step, {
                  status,
                  conclusion: status,
                  outcome: status,
                  completed_at: child.completed_at,
                  outputs: buildNestedPipelineOutputs(child),
                });
                if (
                  status === 'cancelled' ||
                  (status === 'failure' && !definition?.continue_on_error)
                ) {
                  Object.assign(job, {
                    status,
                    conclusion: status,
                    outcome: status,
                    completed_at: child.completed_at,
                  });
                  interrupted.delete(jobId);
                }
                continue;
              }
              step.log_format_hint = 'agent';
            }
            if (
              definition?.uses === 'builtin/run-pipeline' &&
              !step.child_execution_id &&
              !step.child_start_pending
            )
              step.log_format_hint = 'agent';
            if (
              definition &&
              ['builtin/agent-prompt', 'builtin/agent-resume'].includes(
                definition.uses ?? '',
              )
            ) {
              step.log_format_hint = 'agent';
              delete step.agent_recovery;
              const result = step.log_file
                ? await buildAgentRecoveryStepResult({
                    result: {
                      ...step,
                      status: 'cancelled',
                      conclusion: 'cancelled',
                      outcome: 'cancelled',
                      log_file: step.log_file,
                    },
                    step: definition,
                    tempDir: join(executionsDir, id),
                    executionDir: join(executionsDir, id),
                    attempt: job.retry_count ?? 0,
                    iteration: Math.max(1, job.iteration_count ?? 1),
                    jobId,
                    stepId,
                    model: step.agent_model,
                    shutdown: true,
                    crashed: true,
                  })
                : null;
              if (result?.pause_reason) {
                if (result.agent_recovery) {
                  result.agent_recovery.provider =
                    step.agent_provider ?? result.agent_recovery.provider;
                  result.agent_recovery.harness =
                    step.agent_harness ?? result.agent_recovery.harness;
                  result.pause_reason.provider = result.agent_recovery.provider;
                  result.pause_reason.agent_harness =
                    result.agent_recovery.harness;
                }
                Object.assign(step, result);
                state.status_reasons.push(result.pause_reason);
                job.status = 'paused';
              }
            }
          }
        }
        pauseInterruptedExecution(state, interrupted);
        sortPauseCheckpoints(state);
        const pendingInputs = findPendingInputs(state);
        state.pending_input =
          pendingInputs.length === 1 ? pendingInputs[0] : undefined;
        refreshAllJobGroups(state);
        if (
          !state.status_reasons.length &&
          !state.pending_pauses.length &&
          Object.values(state.job_groups).every((job) =>
            ['success', 'failure', 'cancelled', 'skipped'].includes(job.status),
          )
        ) {
          state.status = Object.values(state.jobs).some(
            (job) => job.status === 'failure',
          )
            ? 'failure'
            : Object.values(state.jobs).some(
                  (job) => job.status === 'cancelled',
                )
              ? 'cancelled'
              : 'success';
          state.completed_at = new Date().toISOString();
          delete state.shutdown_checkpoint;
        }
        if (
          !(await saveExecutionStateIfUnchanged(
            stampRecoveringLease(state),
            executionsDir,
            expectedRevision,
          ))
        )
          continue;
        recovered.set(id, state);
        return state;
      }
      throw new Error(`Execution ${id} kept changing during recovery`);
    } finally {
      visiting.delete(id);
    }
  };
  for (const id of executionIds) {
    try {
      await recover(id);
    } catch (error) {
      errors.push({ executionId: id, ...describeFailure(error) });
      try {
        onFailure?.(id, error);
      } catch {}
    }
  }
  return errors;
}
