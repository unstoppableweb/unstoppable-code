import { createHash } from 'node:crypto';
import * as path from 'node:path';
import type {
  ExecutionState,
  PipelineHostActionCaller,
} from '@canopy/execution-engine/node/pipelines/executor/types';
import { PipelineHostRefusal } from '@canopy/execution-engine/pipelines/host-actions';
import { readStoredPipelineExecution } from './pipeline-worker-host';

export const UPLOAD_WAITING_MESSAGE =
  "An upload needs your answer on the Bot's page. The run continues after you answer.";

const PARENTS_MAX = 32;

function untraceable(): PipelineHostRefusal {
  return new PipelineHostRefusal(
    'target_not_ready',
    "The app couldn't trace which workflow started this one, so it can't tell whether the step already ran. Nothing ran.",
  );
}

export function callOf(
  parent: ExecutionState,
  childId: string,
): readonly [string, string] | undefined {
  for (const [jobId, job] of Object.entries(parent.jobs))
    for (const [stepId, step] of Object.entries(job.steps))
      if (step.child_execution_id === childId) return [jobId, stepId];
  return undefined;
}

export async function browserStepHistoryDir(
  artifactsDir: string,
  caller: PipelineHostActionCaller,
): Promise<string> {
  const trail: unknown[] = [
    [caller.jobId, caller.childId ?? null, caller.stepId, caller.iteration],
  ];
  let run = await readStoredPipelineExecution(caller.executionId);
  if (run === null) throw untraceable();
  for (let depth = 0; run.parent_execution_id !== undefined; depth++) {
    const parent = await readStoredPipelineExecution(run.parent_execution_id);
    const call = parent === null ? undefined : callOf(parent, run.id);
    if (parent === null || call === undefined || depth >= PARENTS_MAX)
      throw untraceable();
    trail.push([
      ...call,
      run.parent_step_id ?? null,
      run.parent_iteration ?? 1,
    ]);
    run = parent;
  }
  const place = createHash('sha256')
    .update(JSON.stringify(trail))
    .digest('hex');
  return path.join(
    path.resolve(artifactsDir, '../../..'),
    run.id,
    'host',
    `browser-${place}`,
  );
}
