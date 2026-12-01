import type { z } from 'zod';
import { WORKER_PIPELINE_QUERY_DEFINITIONS } from '@canopy/protocol/canopy-core';
import type { WebCoreSession } from '@/lib/web-core/connections';
import { callWebCoreOperation } from '@/lib/web-core/in-process';
import type { ToolServiceOutcome } from '../../define-tool';
import type { ManagedHostRoute } from '../../host-tool';
import type {
  HostPipelineRunGetInput,
  HostPipelineRunGetResult,
} from '../../host-wire/task-chat';
import type { ToolError } from '../../tool-errors';
import type { ServerAuthorizedToolContext } from '../../types';
import {
  RUN_NOT_FOUND,
  cloudPipelineSession,
  cloudRunNotFound,
  cloudRunReachable,
  cloudRunToolError,
  projectCloudRun,
} from './cloud-pipeline-runs';
import { authorityReadMetadata } from './common';

const GET = 'worker.pipeline.execution.get';

type CloudRunRead =
  | {
      ok: true;
      session: WebCoreSession;
      view: z.output<
        (typeof WORKER_PIPELINE_QUERY_DEFINITIONS)[typeof GET]['result']
      >;
    }
  | { ok: false; error: ToolError };

/**
 * One cloud run with its detail through `worker.pipeline.execution.get`,
 * once this connection may reach its owner at `access`.
 */
export async function readCloudRun(
  context: ServerAuthorizedToolContext,
  runId: string,
  access: 'read' | 'write',
): Promise<CloudRunRead> {
  const opened = await cloudPipelineSession(context);
  if (!opened.ok) return opened;
  try {
    const view = await callWebCoreOperation(
      opened.session,
      GET,
      { executionId: runId, detail: true },
      WORKER_PIPELINE_QUERY_DEFINITIONS[GET].result,
    );
    if (!(await cloudRunReachable(context, view.execution.owner, access)))
      return cloudRunNotFound();
    return { ok: true, session: opened.session, view };
  } catch (error) {
    return {
      ok: false,
      error: cloudRunToolError(error, {
        notFound: RUN_NOT_FOUND,
        keyed: false,
      }),
    };
  }
}

async function pipelineRunGet(
  input: HostPipelineRunGetInput,
  context: ServerAuthorizedToolContext,
): Promise<ToolServiceOutcome<HostPipelineRunGetResult>> {
  const read = await readCloudRun(context, input.runId, 'read');
  if (!read.ok) return read;
  return {
    ok: true,
    output: {
      host: 'linux-managed',
      run: projectCloudRun(read.view.execution, read.view.detail),
      ...authorityReadMetadata(new Date()),
    },
    text: `Read pipeline run ${input.runId}.`,
  };
}

/** Reads a cloud run through the web core. */
export const managedPipelineRunGetRoute: ManagedHostRoute<
  HostPipelineRunGetInput,
  HostPipelineRunGetResult
> = { managed: pipelineRunGet };
