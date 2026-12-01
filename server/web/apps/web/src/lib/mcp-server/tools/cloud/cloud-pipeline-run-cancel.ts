import { WORKER_PIPELINE_INSTRUCTION_DEFINITIONS } from '@canopy/protocol/canopy-core';
import { callWebCoreOperation } from '@/lib/web-core/in-process';
import type { ToolServiceOutcome } from '../../define-tool';
import type { ManagedHostRoute } from '../../host-tool';
import {
  hostPipelineRunCancelResultSchema,
  type HostPipelineRunCancelInput,
  type HostPipelineRunCancelResult,
} from '../../host-wire/task-chat';
import {
  toolErrorResult,
  toolSuccessResult,
  type McpToolResult,
} from '../../tool-errors';
import type {
  ServerAuthorizedToolContext,
  ToolPrepareResult,
} from '../../types';
import { name } from '../remote/projection';
import {
  RUN_NOT_FOUND,
  cloudRunKey,
  cloudRunToolError,
  projectCloudRun,
} from './cloud-pipeline-runs';
import { readCloudRun } from './cloud-pipeline-run-get';

const CANCEL = 'worker.pipeline.execution.cancel';

async function cancelCloudRun(
  input: HostPipelineRunCancelInput,
  context: ServerAuthorizedToolContext,
): Promise<ToolServiceOutcome<HostPipelineRunCancelResult>> {
  const read = await readCloudRun(context, input.runId, 'write');
  if (!read.ok) return read;
  try {
    const cancelled = await callWebCoreOperation(
      read.session,
      CANCEL,
      {
        executionId: input.runId,
        _meta: { idempotencyKey: cloudRunKey(context, input.idempotencyKey) },
      },
      WORKER_PIPELINE_INSTRUCTION_DEFINITIONS[CANCEL].result,
    );
    return {
      ok: true,
      output: {
        host: 'linux-managed',
        run: projectCloudRun(cancelled.execution),
      },
      text:
        cancelled.execution.status === 'cancelled'
          ? 'Stopped the run.'
          : 'Requested a stop for the run; it stops after its current step acknowledges.',
    };
  } catch (error) {
    return {
      ok: false,
      error: cloudRunToolError(error, { notFound: RUN_NOT_FOUND, keyed: true }),
    };
  }
}

async function prepareCloudRunCancel(
  input: HostPipelineRunCancelInput,
  context: ServerAuthorizedToolContext,
): Promise<ToolPrepareResult> {
  const read = await readCloudRun(context, input.runId, 'write');
  if (!read.ok) return read;
  return {
    ok: true,
    resolvedTargets: [
      {
        resourceKind: 'pipeline_run',
        displayName: name(read.view.execution.name, 'Pipeline run', 200),
      },
    ],
  };
}

/**
 * The outcome of a confirmed stop whose result was not saved: asking again
 * under the same key replays the recorded stop, or requests the stop the
 * person confirmed.
 */
async function reconcileCloudRunCancel(
  input: HostPipelineRunCancelInput,
  context: ServerAuthorizedToolContext,
): Promise<McpToolResult | null> {
  const outcome = await cancelCloudRun(input, context);
  if (!outcome.ok) return toolErrorResult(outcome.error);
  const checked = hostPipelineRunCancelResultSchema.safeParse(outcome.output);
  return checked.success ? toolSuccessResult(checked.data, outcome.text) : null;
}

/** Stops a cloud run through `worker.pipeline.execution.cancel`. */
export const managedPipelineRunCancelRoute: ManagedHostRoute<
  HostPipelineRunCancelInput,
  HostPipelineRunCancelResult
> = {
  managed: cancelCloudRun,
  managedPrepare: prepareCloudRunCancel,
  managedReconcile: reconcileCloudRunCancel,
};
