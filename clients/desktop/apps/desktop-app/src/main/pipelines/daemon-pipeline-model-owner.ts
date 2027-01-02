import type { WorkerPipelineHostRequest } from '@canopy/protocol/canopy-core';
import type { ExecutionState } from '@canopy/execution-engine/types/pipeline';
import {
  DAEMON_PIPELINE_NOT_STARTED_HERE_MESSAGE,
  setDaemonPipelineOwnerRequestHandler,
  type DaemonPipelineOwnerAnswer,
} from './daemon-pipeline-owner';
import {
  PipelineOwnerRunContext,
  pipelineOwnerFailure,
  type PipelineOwnerRun,
} from './pipeline-owner-requests';

const contexts = new Map<string, PipelineOwnerRunContext>();

async function answer(
  request: WorkerPipelineHostRequest,
  signal: AbortSignal,
): Promise<DaemonPipelineOwnerAnswer> {
  const context = contexts.get(request.executionId);
  if (!context)
    return {
      result: pipelineOwnerFailure(DAEMON_PIPELINE_NOT_STARTED_HERE_MESSAGE),
    };
  const { result, values } = await context.apply(request, signal);
  return values
    ? { result, execution: { pipelineOwnerValues: values } }
    : { result };
}

export function attachDaemonPipelineOwnerRun(
  run: PipelineOwnerRun,
): (finalState: ExecutionState | null) => Promise<void> {
  setDaemonPipelineOwnerRequestHandler(answer);
  const context = new PipelineOwnerRunContext(run);
  contexts.set(run.executionId, context);
  let detached = false;
  return async (finalState) => {
    if (detached) return;
    detached = true;
    if (contexts.get(run.executionId) === context)
      contexts.delete(run.executionId);
    await context.close(finalState);
  };
}
