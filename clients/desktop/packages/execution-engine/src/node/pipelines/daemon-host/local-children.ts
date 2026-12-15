import { isDeepStrictEqual } from 'node:util';
import type { PipelineHostLaunch } from '@canopy/core-runtime/node/pipeline/host';
import type {
  Pipeline,
  PipelinePreferenceLocator,
} from '@canopy/execution-engine/types/pipeline';
import { classifyDaemonPipeline } from '../daemon-eligibility';
import { childPipelineAuthorization } from '../executor/child-pipeline-resolver';
import { loadExecutionState } from '../executor/execution-state';
import { MAX_NESTED_STEP_DEPTH } from '../executor/nesting-limit';
import type {
  ChildPipelineAdmissionRequest,
  ChildPipelineAdmission,
  ExecutionRuntime,
} from '../executor/types';
import { declaresOwnCapabilities } from './child-capabilities';

/**
 * Most children start recursively in the executor. For an explicit child
 * launch, never accept lineage or a fresh set of grants on the child's word.
 */
export async function admittedParent(
  { launch, params }: PipelineHostLaunch,
  dir: string,
  pipeline: Pipeline,
  preferenceLocator: PipelinePreferenceLocator | undefined,
): Promise<boolean> {
  const link = launch.parent;
  if (!link || link.depth >= MAX_NESTED_STEP_DEPTH || !params.owner)
    return false;
  const seen = new Set([params.executionId]);
  let id: string | undefined = link.parentExecutionId;
  while (id !== undefined) {
    if (seen.has(id) || seen.size > link.depth) return false;
    seen.add(id);
    const parent = await loadExecutionState(id, dir);
    if (
      !parent ||
      parent.id !== id ||
      parent.execution_context !== params.owner ||
      parent.project_id !== params.workspaceId ||
      parent.worktree_id !== params.worktreeId ||
      parent.cwd !== launch.cwd ||
      parent.status !== 'running'
    )
      return false;
    if (id === link.parentExecutionId) {
      const grants = parent.child_pipeline_authorizations;
      if (
        !grants ||
        !isDeepStrictEqual(grants, launch.childPipelineAuthorizations)
      )
        return false;
      const jobs = Object.entries(parent.jobs).filter(
        ([, job]) =>
          job.steps[link.parentStepId]?.child_execution_id ===
          params.executionId,
      );
      const current = jobs[0];
      if (!current || jobs.length !== 1) return false;
      const [jobId, job] = current;
      if (
        job.status !== 'running' ||
        job.steps[link.parentStepId]?.status !== 'running' ||
        (link.parentAttempt ?? 0) !== (job.retry_count ?? 0) ||
        (link.parentIteration ?? 1) !== (job.iteration_count ?? 1)
      )
        return false;
      const step = parent.job_definitions[jobId]?.steps.find(
        (s) => s.id === link.parentStepId,
      );
      if (step?.uses !== 'builtin/run-pipeline') return false;
      const pipelineRef = step.with?.pipeline;
      const pipelineYaml = step.with?.pipeline_yaml;
      const grant = childPipelineAuthorization(
        {
          cwd: parent.cwd,
          pipelineFileDir: parent.pipeline_file_dir,
          pipelineRef:
            typeof pipelineRef === 'string' ? pipelineRef : undefined,
          pipelineYaml:
            typeof pipelineYaml === 'string' ? pipelineYaml : undefined,
        },
        { pipelineId: params.pipelineId, pipeline, preferenceLocator },
      );
      if (
        !grants.some(
          (entry) =>
            entry.request === grant.request &&
            entry.identity === grant.identity &&
            entry.contentHash === grant.contentHash,
        )
      )
        return false;
    }
    id = parent.parent_execution_id;
  }
  return seen.size === link.depth + 1;
}

/** Resolution already checked the exact authorization. Reclassify the
 * resolved definition (or resume snapshot) without any cloud owner powers. */
export function admitLocalChild(
  request: ChildPipelineAdmissionRequest,
  runtime: ExecutionRuntime,
  repoPath: string,
): Promise<ChildPipelineAdmission> {
  if (
    request.depth >= MAX_NESTED_STEP_DEPTH ||
    declaresOwnCapabilities(request.pipeline) ||
    !classifyDaemonPipeline(
      request.pipeline,
      {
        runtime,
        repoPath: request.repoPath ?? repoPath,
      },
      { childPipelines: 'host' },
    ).eligible
  )
    throw new Error('The child workflow cannot run in the background service.');
  return Promise.resolve({});
}
