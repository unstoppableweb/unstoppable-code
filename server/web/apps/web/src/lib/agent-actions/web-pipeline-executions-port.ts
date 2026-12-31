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

export interface WebPipelineExecutionsPortDeps {
  readonly session: (host: WebAgentActionHost) => Promise<WebCoreSession>;
  readonly call: <Result extends ZodType>(
    session: WebCoreSession,
    method: string,
    params: unknown,
    result: Result,
  ) => Promise<z.output<Result>>;
}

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

function controlKey(action: PipelineExecutionAction, call: Call): string {
  const key = agentActionIdempotencyKey(action.type, call, action);
  return `agent-action:${createHash('sha256').update(key).digest('hex')}`;
}

export function createWebPipelineExecutionsPort(
  deps: WebPipelineExecutionsPortDeps = DEFAULT_DEPS,
): AgentPipelineExecutionsPort<WebAgentActionHost> {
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
