import { setTimeout as delay } from 'node:timers/promises';
import { reportMainAppError } from '@canopy/desktop-instrumentation/node';
import type { ExecutionState } from '@canopy/execution-engine/node/pipelines/executor';
import { callOf } from './browser-step-history';
import { getActiveExecutionHandle } from './pipeline-execution-registry';
import { isPipelineReplayRefused } from './pipeline-replay-authorization';
import { resumePipelineExecutionFromMain } from './pipeline-resume-service';
import {
  isPipelineCancelAsked,
  isPipelineCancelRequested,
  readStoredPipelineExecution,
} from './pipeline-worker-host';

const RESUME_POLL_MS = 500;
const RESUME_POLL_MAX_MS = 10_000;
const PARENTS_MAX = 32;

export interface BrowserStepPlace {
  readonly executionId: string;
  readonly jobId: string;
  readonly attempt?: number;
  readonly pauseId: string | null;
}

export type PausedBrowserStep =
  | { readonly kind: 'ended' }
  | { readonly kind: 'not_paused' }
  | {
      readonly kind: 'paused';
      readonly executionId: string;
      readonly statusReasonId: string;
      readonly canContinue: boolean;
    };

const ENDED: ReadonlySet<string> = new Set([
  'success',
  'failure',
  'cancelled',
  'skipped',
]);

async function readGoingOn(
  executionId: string,
): Promise<ExecutionState | null> {
  if (await isPipelineCancelRequested(executionId)) return null;
  const state = await readStoredPipelineExecution(executionId);
  return state?.status === 'paused' ||
    state?.status === 'running' ||
    state?.status === 'pending'
    ? state
    : null;
}

function isCalling(parent: ExecutionState, childId: string): boolean {
  const call = callOf(parent, childId);
  if (call === undefined) return false;
  const [jobId, stepId] = call;
  const job = parent.jobs[jobId];
  return (
    job !== undefined &&
    !ENDED.has(job.status) &&
    !ENDED.has(job.steps[stepId]?.status ?? '')
  );
}

function pauseReason(
  state: ExecutionState,
  place: BrowserStepPlace,
): ExecutionState['status_reasons'][number] | undefined {
  return state.status_reasons.find(({ id }) => id === place.pauseId);
}

async function runsGoingOn(
  place: BrowserStepPlace,
): Promise<{ own: ExecutionState; parents: ExecutionState[] } | null> {
  const own = await readGoingOn(place.executionId);
  const job = own?.jobs[place.jobId];
  if (own === null || job === undefined || ENDED.has(job.status)) return null;
  if (place.attempt !== undefined && place.attempt !== (job.retry_count ?? 0))
    return null;
  const parents: ExecutionState[] = [];
  let child = own;
  while (child.parent_execution_id !== undefined) {
    const parent =
      parents.length < PARENTS_MAX
        ? await readGoingOn(child.parent_execution_id)
        : null;
    if (parent === null || !isCalling(parent, child.id)) return null;
    parents.push(parent);
    child = parent;
  }
  return { own, parents };
}

export async function browserStepRunState(
  place: BrowserStepPlace,
  noteRuns: (executionIds: readonly string[]) => void,
): Promise<'stopping' | 'paused' | 'going'> {
  const runs = await runsGoingOn(place);
  if (runs === null) return 'stopping';
  const lineage = [runs.own.id, ...runs.parents.map(({ id }) => id)];
  noteRuns(lineage);
  if (lineage.some(isPipelineCancelAsked)) return 'stopping';
  return pauseReason(runs.own, place) === undefined ? 'going' : 'paused';
}

export async function canBrowserStepWait(
  place: BrowserStepPlace,
): Promise<boolean> {
  const runs = await runsGoingOn(place);
  if (runs === null) return false;
  const top = runs.parents[runs.parents.length - 1] ?? runs.own;
  return !(await isPipelineReplayRefused(top));
}

export async function findPausedBrowserStep(
  place: BrowserStepPlace,
): Promise<PausedBrowserStep> {
  const runs = await runsGoingOn(place);
  if (runs === null) return { kind: 'ended' };
  let state = runs.own;
  let reason = pauseReason(state, place);
  for (const parent of runs.parents) {
    const child = state;
    const childReason = reason;
    state = parent;
    reason =
      childReason &&
      parent.status_reasons.find(
        (candidate) =>
          candidate.source.child_execution_id === child.id &&
          candidate.source.child_reason_id === childReason.id,
      );
  }
  if (reason === undefined) return { kind: 'not_paused' };
  return {
    kind: 'paused',
    executionId: state.id,
    statusReasonId: reason.id,
    canContinue:
      state.status === 'paused' ||
      getActiveExecutionHandle(state.id)?.resumePaused !== undefined,
  };
}

export async function resumePausedBrowserStep(input: {
  readonly place: () => BrowserStepPlace;
  readonly pausedAlready: boolean;
  readonly done: () => boolean;
}): Promise<'done' | 'ended'> {
  let wait = RESUME_POLL_MS;
  let reported = false;
  while (!input.done()) {
    try {
      const paused = await findPausedBrowserStep(input.place());
      if (
        paused.kind === 'ended' ||
        (paused.kind === 'not_paused' && input.pausedAlready)
      )
        return 'ended';
      if (paused.kind === 'paused' && paused.canContinue && !input.done())
        await resumePipelineExecutionFromMain({
          executionId: paused.executionId,
          statusReasonIds: [paused.statusReasonId],
          allowStaleNoop: true,
          initiationSource: 'automation',
          keepsStarter: true,
          getWindow: () => null,
        });
    } catch (error) {
      if (!reported)
        reportMainAppError(error, { source: 'workflow_browser_step_resume' });
      reported = true;
    }
    await delay(wait);
    wait = Math.min(wait * 1.2, RESUME_POLL_MAX_MS);
  }
  return 'done';
}
