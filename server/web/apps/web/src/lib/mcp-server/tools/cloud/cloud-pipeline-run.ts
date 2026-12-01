import type { z } from 'zod';
import {
  CLOUD_PIPELINE_RUN_TARGET_ID,
  CORE_PIPELINE_CLOUD_RUN_INSTRUCTION_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import type { WebCoreSession } from '@/lib/web-core/connections';
import {
  callWebCoreOperation,
  servedWebCoreOperation,
} from '@/lib/web-core/in-process';
import type { ToolServiceOutcome } from '../../define-tool';
import type { ManagedHostRoute } from '../../host-tool';
import { creditCeilingRefusal } from '../../limits/connection-limits';
import {
  hostPipelineRunResultSchema,
  type HostPipelineRunInput,
  type HostPipelineRunResult,
} from '../../host-wire/task-chat';
import {
  toolError,
  toolErrorResult,
  toolSuccessResult,
  type McpToolResult,
  type ToolError,
} from '../../tool-errors';
import type {
  ServerAuthorizedToolContext,
  ToolPrepareResult,
} from '../../types';
import { name } from '../remote/projection';
import {
  cloudPipelineSession,
  cloudRunKey,
  cloudRunOwner,
  cloudRunToolError,
  projectCloudRun,
} from './cloud-pipeline-runs';
import { readCloudRun } from './cloud-pipeline-run-get';

const START = 'core.pipeline.execution.start';
const PIPELINE_NOT_FOUND = 'This pipeline was not found.';

/** Whether the web core already recorded a start under this call's key. */
async function cloudRunRecorded(
  context: ServerAuthorizedToolContext,
  session: WebCoreSession,
  idempotencyKey: string,
): Promise<boolean> {
  const { WEB_CORE_PIPELINE_RUN_KIND, findWebCoreOperationByReceipt } =
    await import('@/lib/web-core/run-records');
  return (
    (await findWebCoreOperationByReceipt({
      caller: session.principalId,
      kind: WEB_CORE_PIPELINE_RUN_KIND,
      idempotencyKey: cloudRunKey(context, idempotencyKey),
    })) !== null
  );
}

/**
 * A run spends credits, and a configured ceiling cannot be reserved yet, so
 * it refuses new work. A start already recorded under the key replays, so
 * its caller can still find the run after a ceiling was set.
 */
async function ceilingRefusal(
  context: ServerAuthorizedToolContext,
  session: WebCoreSession,
  idempotencyKey: string,
): Promise<ToolError | null> {
  const ceiling = creditCeilingRefusal(context);
  if (ceiling === null) return null;
  return (await cloudRunRecorded(context, session, idempotencyKey))
    ? null
    : ceiling;
}

async function startCloudRun(
  input: HostPipelineRunInput,
  context: ServerAuthorizedToolContext,
): Promise<ToolServiceOutcome<HostPipelineRunResult>> {
  const owner = await cloudRunOwner(context, input.organizationId, 'write');
  if (!owner.ok) return owner;
  const opened = await cloudPipelineSession(context);
  if (!opened.ok) return opened;
  const ceiling = await ceilingRefusal(
    context,
    opened.session,
    input.idempotencyKey,
  );
  if (ceiling !== null) return { ok: false, error: ceiling };
  let started: z.output<
    (typeof CORE_PIPELINE_CLOUD_RUN_INSTRUCTION_DEFINITIONS)[typeof START]['result']
  >;
  try {
    started = await callWebCoreOperation(
      opened.session,
      START,
      {
        scope: { targetId: CLOUD_PIPELINE_RUN_TARGET_ID },
        definitionId: input.pipelineId,
        owner: owner.owner,
        ...(input.inputs === undefined ? {} : { inputs: input.inputs }),
        _meta: { idempotencyKey: cloudRunKey(context, input.idempotencyKey) },
      },
      CORE_PIPELINE_CLOUD_RUN_INSTRUCTION_DEFINITIONS[START].result,
    );
  } catch (error) {
    return {
      ok: false,
      error: cloudRunToolError(error, {
        notFound: PIPELINE_NOT_FOUND,
        keyed: true,
      }),
    };
  }
  const read = await readCloudRun(
    context,
    started.operation.operationId,
    'read',
  );
  if (!read.ok)
    return {
      ok: false,
      error: toolError(
        'host_outcome_unknown',
        'The run started, but it could not be read. Read it with pipeline_run_get.',
        { details: { run_id: started.operation.operationId } },
      ),
    };
  return {
    ok: true,
    output: {
      host: 'linux-managed',
      run: projectCloudRun(read.view.execution, read.view.detail),
      admission: started.admission,
      statusReason: started.statusReason,
      replayed: started.replayed,
    },
    text: started.replayed
      ? 'This idempotency key already started this run.'
      : started.admission === 'waiting'
        ? 'Queued the run; it starts when a slot frees up.'
        : 'Started the run.',
  };
}

/**
 * The pipeline the confirmation names, once the start is served for this
 * owner: its rollout flag and grants. The web core serves no definition read
 * for a cloud run, so the confirmation names the pipeline by its ID, and the
 * start itself reads the definition under its owner policy.
 */
async function prepareCloudRun(
  input: HostPipelineRunInput,
  context: ServerAuthorizedToolContext,
): Promise<ToolPrepareResult> {
  const authorized = await authorizeCloudRunCollection(input, context);
  if (!authorized.ok) return authorized;
  const opened = await cloudPipelineSession(context);
  if (!opened.ok) return opened;
  const ceiling = await ceilingRefusal(
    context,
    opened.session,
    input.idempotencyKey,
  );
  if (ceiling !== null) return { ok: false, error: ceiling };
  return {
    ok: true,
    resolvedTargets: [
      {
        resourceKind: 'pipeline',
        displayName: name(input.pipelineId, 'Pipeline', 200),
      },
    ],
  };
}

/**
 * Whether this connection may still act for the run owner and reach the
 * start. A recorded outcome is collected under this alone, so a start whose
 * definition has since been deleted, or a ceiling set since, still answers.
 */
async function authorizeCloudRunCollection(
  input: HostPipelineRunInput,
  context: ServerAuthorizedToolContext,
): Promise<{ ok: true } | { ok: false; error: ToolError }> {
  const owner = await cloudRunOwner(context, input.organizationId, 'write');
  if (!owner.ok) return owner;
  const opened = await cloudPipelineSession(context);
  if (!opened.ok) return opened;
  try {
    await servedWebCoreOperation(opened.session, START);
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      error: cloudRunToolError(error, {
        notFound: PIPELINE_NOT_FOUND,
        keyed: false,
      }),
    };
  }
}

/**
 * The outcome of a confirmed start whose result was not saved. Only a start
 * the web core recorded under this key answers, by replaying it; without a
 * record the outcome stays unknown and nothing starts.
 */
async function reconcileCloudRun(
  input: HostPipelineRunInput,
  context: ServerAuthorizedToolContext,
): Promise<McpToolResult | null> {
  const opened = await cloudPipelineSession(context);
  if (!opened.ok) return null;
  if (!(await cloudRunRecorded(context, opened.session, input.idempotencyKey)))
    return null;
  const outcome = await startCloudRun(input, context);
  if (!outcome.ok) return toolErrorResult(outcome.error);
  const checked = hostPipelineRunResultSchema.safeParse(outcome.output);
  return checked.success ? toolSuccessResult(checked.data, outcome.text) : null;
}

/** Starts a cloud run through `core.pipeline.execution.start`. */
export const managedPipelineRunRoute: ManagedHostRoute<
  HostPipelineRunInput,
  HostPipelineRunResult
> = {
  managed: startCloudRun,
  managedPrepare: prepareCloudRun,
  managedAuthorizeCollection: authorizeCloudRunCollection,
  managedReconcile: reconcileCloudRun,
};
