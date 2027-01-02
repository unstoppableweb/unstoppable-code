import type {
  ExecutionState,
  JobResult,
  StepResult,
} from '@canopy/execution-engine/types/pipeline';
import { CHILD_STILL_RUNNING_TITLE } from './child-resume';
import { loadExecutionState } from './execution-state';
import { isKnownOrphanedExecution } from './owner-fence';

export class ChildPipelineRunningError extends Error {
  constructor() {
    super(`${CHILD_STILL_RUNNING_TITLE}. Retry once it has ended.`);
    this.name = 'ChildPipelineRunningError';
  }
}

function everyRunOfStep(job: JobResult, stepId: string): StepResult[] {
  const attempts = [job, ...(job.retry_history ?? [])];
  return attempts
    .flatMap((attempt) => [attempt, ...(attempt.iteration_history ?? [])])
    .flatMap(({ steps }) => steps[stepId] ?? []);
}

function retriedChildIds(
  before: ExecutionState,
  after: ExecutionState,
): Set<string> {
  const ids = new Set<string>();
  for (const [jobId, job] of Object.entries(before.jobs))
    for (const stepId of Object.keys(job.steps)) {
      const next = after.jobs[jobId]?.steps[stepId];
      if (next && next.status !== 'pending') continue;
      for (const step of everyRunOfStep(job, stepId))
        for (const childId of [
          step.child_execution_id,
          step.failed_child_execution_id,
        ])
          if (childId !== undefined) ids.add(childId);
    }
  return ids;
}

export async function refuseRetryBesideRunningChild(
  before: ExecutionState,
  after: ExecutionState,
  executionsDir: string,
): Promise<void> {
  for (const childId of retriedChildIds(before, after)) {
    const child = await loadExecutionState(childId, executionsDir).catch(
      () => null,
    );
    if (
      child?.parent_execution_id === before.id &&
      (child.status === 'pending' || child.status === 'running') &&
      !(await isKnownOrphanedExecution(child))
    )
      throw new ChildPipelineRunningError();
  }
}
