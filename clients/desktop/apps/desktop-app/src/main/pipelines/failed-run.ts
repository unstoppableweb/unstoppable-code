import { MAX_NESTED_STEP_DEPTH } from '@canopy/execution-engine/node/pipelines/executor/nesting-limit';
import type { ExecutionState } from '@canopy/execution-engine/types/pipeline';

const RUN_PIPELINE_STEP = 'builtin/run-pipeline';

export async function findFailedRun(
  state: ExecutionState,
  load: (executionId: string) => Promise<ExecutionState | null>,
  isCause: (state: ExecutionState) => boolean,
  depth = 0,
): Promise<ExecutionState | undefined> {
  if (isCause(state)) return state;
  if (state.status !== 'failure' || depth >= MAX_NESTED_STEP_DEPTH)
    return undefined;
  for (const [jobId, job] of Object.entries(state.jobs))
    for (const [stepId, step] of Object.entries(job.steps)) {
      const childId =
        step.failed_child_execution_id ??
        (state.job_definitions[jobId]?.steps.find(({ id }) => id === stepId)
          ?.uses === RUN_PIPELINE_STEP
          ? step.child_execution_id
          : undefined);
      if (
        childId === undefined ||
        (job.conclusion ?? job.status) !== 'failure' ||
        step.status !== 'failure' ||
        (step.conclusion ?? 'failure') !== 'failure'
      )
        continue;
      const child = await load(childId);
      const cause = child
        ? await findFailedRun(child, load, isCause, depth + 1)
        : undefined;
      if (cause) return cause;
    }
  return undefined;
}
