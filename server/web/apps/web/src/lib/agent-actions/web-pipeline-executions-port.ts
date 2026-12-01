// ---------------------------------------------------------------------------
// The cloud chat pipeline executions port (CAN-6339, plan CP-41): a cloud
// chat lists, reads and controls the cloud runs its task started, through
// the web core's `worker.pipeline.execution.*` operations (CAN-6214), in
// process as the chat owner's web core session.
//
// As desktop scopes a chat's execution actions to its task's runs and the
// global runs it started, a cloud chat reaches only the runs whose agent
// initiator is its own project and task. Any other run, including one the
// owner may not read, is `not_found`, so a chat never learns that another
// run exists. Every control is keyed by the tool call, so a redelivered call
// is answered by the web core's receipt instead of applying twice.
// ---------------------------------------------------------------------------

import 'server-only';
import { createHash } from 'node:crypto';
import type { ZodType, z } from 'zod';
import {
  AgentPortError,
  CLOUD_RUN_CHAIN_UNSUPPORTED,
  CLOUD_RUN_MATRIX_RETRY_UNSUPPORTED,
  CLOUD_RUN_RETRY_UNSUPPORTED,
  CLOUD_RUN_VARIANT_CANCEL_UNSUPPORTED,
  agentActionIdempotencyKey,
  agentActionResult,
  cancelCloudRun,
  getCloudRun,
  listCloudRuns,
  resumeCloudRun,
  type AgentActionCall,
  type AgentPipelineExecutionsPort,
  type CloudRunAccess,
  type PipelineExecutionAction,
} from '@canopy/agent-actions';
import type { WorkerPipelineExecutionDetail } from '@canopy/protocol/canopy-core';
import type { WebCoreSession } from '@/lib/web-core/connections';
import { WebCoreError } from '@/lib/web-core/operations';
import type { WebAgentActionHost } from './host-context';
import { runOwner } from './web-pipelines-port';

/** What the port runs on; tests replace it. */
export interface WebPipelineExecutionsPortDeps {
  readonly session: (host: WebAgentActionHost) => Promise<WebCoreSession>;
  readonly call: <Result extends ZodType>(
    session: WebCoreSession,
    method: string,
    params: unknown,
    result: Result,
  ) => Promise<z.output<Result>>;
}

// Loaded lazily, as the pipelines port loads them: the web core's handlers
// load the whole server graph.
const DEFAULT_DEPS: WebPipelineExecutionsPortDeps = {
  session: async (host) =>
    (await import('./agent-core-session')).webAgentCoreSession(host),
  call: async (session, method, params, result) =>
    (await import('@/lib/web-core/in-process')).callWebCoreOperation(
      session,
      method,
      params,
      result,
    ),
};

type Call = AgentActionCall<WebAgentActionHost>;

/** Whether the calling chat's task started this run. */
function startedByCaller(
  detail: WorkerPipelineExecutionDetail | undefined,
  call: Call,
): boolean {
  const initiator = detail?.initiation.initiator;
  return (
    initiator?.kind === 'agent' &&
    initiator.chat.projectId === call.host.scope.workspaceId &&
    initiator.chat.worktreeId === call.host.scope.worktreeId
  );
}

/** The control's key, one per tool call; hashed to fit the key's length. */
function controlKey(action: PipelineExecutionAction, call: Call): string {
  const key = agentActionIdempotencyKey(action.type, call, action);
  return `agent-action:${createHash('sha256').update(key).digest('hex')}`;
}

/**
 * The cloud `AgentPipelineExecutionsPort`, over the shared cloud run calls
 * (`@canopy/agent-actions`). `pipeline.execution_chain` (a plan_ready
 * follow-up) and the task-scoped list alias are not offered: cloud runs have
 * no task or plan file.
 */
export function createWebPipelineExecutionsPort(
  deps: WebPipelineExecutionsPortDeps = DEFAULT_DEPS,
): AgentPipelineExecutionsPort<WebAgentActionHost> {
  /** The chat owner's web core session, reaching the runs its task started. */
  async function access(call: Call): Promise<CloudRunAccess> {
    const session = await deps.session(call.host);
    return {
      call: (method, params, result) =>
        deps.call(session, method, params, result),
      payloadOf: (error) =>
        error instanceof WebCoreError ? error.payload : null,
      owner: runOwner(call.host, session),
      reaches: (view) => startedByCaller(view.detail, call),
      notFoundMessage: (executionId) =>
        `No workflow run this chat started has the id ${executionId}.`,
    };
  }

  return {
    async list(action, call) {
      if (action.type === 'pipeline.execution_list' && action.runOn === 'local')
        throw new AgentPortError(
          'invalid_target',
          'A cloud chat has no computer to run on. Omit runOn to list the workflow runs it started.',
        );
      const body = await listCloudRuns(await access(call), action);
      return agentActionResult(call, action.type, {
        scope: {
          projectId: call.host.scope.workspaceId,
          worktreeId: call.host.scope.worktreeId,
        },
        ...body,
      });
    },

    async get(action, call) {
      return agentActionResult(
        call,
        action.type,
        await getCloudRun(await access(call), action.executionId),
      );
    },

    async cancel(action, call) {
      return agentActionResult(
        call,
        action.type,
        await cancelCloudRun(
          await access(call),
          action.executionId,
          controlKey(action, call),
        ),
      );
    },

    async resume(action, call) {
      return agentActionResult(
        call,
        action.type,
        await resumeCloudRun(
          await access(call),
          action.executionId,
          {
            ...(action.statusReasonIds === undefined
              ? {}
              : { statusReasonIds: action.statusReasonIds }),
            ...(action.pauseResponses === undefined
              ? {}
              : { pauseResponses: action.pauseResponses }),
          },
          controlKey(action, call),
        ),
      );
    },

    // A live cloud run has no failed work the executor retries in place,
    // and one that ended runs again only as a new run (pipeline.run).
    retry: () =>
      Promise.reject(
        new AgentPortError('unsupported_action', CLOUD_RUN_RETRY_UNSUPPORTED),
      ),

    retryMatrixJob: () =>
      Promise.reject(
        new AgentPortError(
          'unsupported_action',
          CLOUD_RUN_MATRIX_RETRY_UNSUPPORTED,
        ),
      ),

    cancelMatrixVariant: () =>
      Promise.reject(
        new AgentPortError(
          'unsupported_action',
          CLOUD_RUN_VARIANT_CANCEL_UNSUPPORTED,
        ),
      ),

    chain: () =>
      Promise.reject(
        new AgentPortError('unsupported_action', CLOUD_RUN_CHAIN_UNSUPPORTED),
      ),
  };
}
