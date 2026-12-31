import 'server-only';
import { createHash } from 'node:crypto';
import {
  AgentPortError,
  agentActionIdempotencyKey,
  type AgentActionCall,
  type AgentPipelineRunRejectionReason,
  type AgentPipelineRunResult,
  type AgentPipelinesPort,
  type PipelineRunAction,
} from '@canopy/agent-actions';
import {
  CLOUD_PIPELINE_RUN_TARGET_ID,
  CloudPipelineRunStartParamsSchema,
  type CanopyErrorPayload,
} from '@canopy/protocol/canopy-core';
import { serializeWorkspaceContext } from '@canopy/protocol/workspace-context';
import { loggerFor } from '@/lib/logger';
import type { startWebCoreCloudRun } from '@/lib/web-core/cloud-pipeline-runs';
import type { CloudRunAgentChat } from '@/lib/web-core/cloud-run-agent-chat';
import { cloudRunExecution } from '@/lib/web-core/cloud-run-projection';
import type { CloudRunStartResult } from '@/lib/web-core/cloud-run-service';
import type { WebCoreSession } from '@/lib/web-core/connections';
import type { servedWebCoreOperation } from '@/lib/web-core/in-process';
import { WebCoreError } from '@/lib/web-core/operations';
import type { WebAgentActionHost } from './host-context';

const log = loggerFor('agent-actions');

const START = 'core.pipeline.execution.start';

export interface WebPipelinesPortDeps {
  readonly session: (host: WebAgentActionHost) => Promise<WebCoreSession>;
  readonly start: typeof startWebCoreCloudRun;
  readonly served: typeof servedWebCoreOperation;
}

const DEFAULT_DEPS: WebPipelinesPortDeps = {
  session: async (host) =>
    (await import('./agent-core-session')).webAgentCoreSession(host),
  start: async (session, params, trusted) =>
    (await import('@/lib/web-core/cloud-pipeline-runs')).startWebCoreCloudRun(
      session,
      params,
      trusted,
    ),
  served: async (session, method) =>
    (await import('@/lib/web-core/in-process')).servedWebCoreOperation(
      session,
      method,
    ),
};

function rejected(
  reason: AgentPipelineRunRejectionReason,
  message: string,
): AgentPipelineRunResult {
  return { status: 'rejected', reason, message };
}

export function runOwner(
  host: WebAgentActionHost,
  session: WebCoreSession,
): string {
  return projectRunOwner(
    host.chat.workspaceOwnerOrganization?.externalId ?? null,
    session,
  );
}

export function projectRunOwner(
  ownerOrganizationExternalId: string | null,
  session: WebCoreSession,
): string {
  return projectOwnerContext(
    ownerOrganizationExternalId,
    session.user.personalOrganizationExternalId ?? null,
  );
}

export function projectOwnerContext(
  ownerOrganizationExternalId: string | null,
  personalOrganizationExternalId: string | null,
): string {
  const organizationId = ownerOrganizationExternalId?.toLowerCase() ?? null;
  const personal = personalOrganizationExternalId?.toLowerCase() ?? null;
  return serializeWorkspaceContext(
    organizationId === null || organizationId === personal
      ? { kind: 'personal' }
      : { kind: 'organization', organizationId },
  );
}

export function agentChat(
  call: AgentActionCall<WebAgentActionHost>,
): CloudRunAgentChat {
  const { host } = call;
  return {
    projectId: host.scope.workspaceId,
    worktreeId: host.scope.worktreeId,
    chatId: host.scope.chatId,
  };
}

function startKey(
  action: PipelineRunAction,
  call: AgentActionCall<WebAgentActionHost>,
): string {
  const key = agentActionIdempotencyKey(action.type, call, action);
  return `agent-action:${createHash('sha256').update(key).digest('hex')}`;
}

function startedResult(
  started: CloudRunStartResult,
  owner: string,
): AgentPipelineRunResult {
  const execution = cloudRunExecution(started.operation, null);
  return {
    status: 'started',
    execution: {
      executionId: execution.executionId,
      pipelineId: execution.pipelineId,
      pipelineName: execution.name,
      executionStatus: started.admission,
      executionScope: 'global',
      owner,
      eventName: 'dispatch',
      startedAt: execution.startedAt,
      location: 'cloud',
    },
  };
}

function refusal(payload: CanopyErrorPayload): AgentPipelineRunResult {
  const reason =
    typeof payload.details === 'object' &&
    payload.details !== null &&
    !Array.isArray(payload.details)
      ? payload.details.reason
      : undefined;
  switch (payload.kind) {
    case 'not_found':
      return rejected('not_found', payload.message);
    case 'permission_denied':
      return reason === 'access-removed'
        ? rejected('owner_unavailable', payload.message)
        : rejected('not_found', 'No workflow you can run has this id.');
    case 'capability_unavailable':
      return payload.code === 'core.pipeline.sourceUnavailable'
        ? rejected('invalid_target', payload.message)
        : rejected('execution_failed', payload.message);
    case 'unavailable':
    case 'deadline_exceeded':
    case 'resource_exhausted':
      throw new AgentPortError('surface_unavailable', payload.message, true);
    default:
      return rejected('execution_failed', payload.message);
  }
}

export function createWebPipelinesPort(
  deps: WebPipelinesPortDeps = DEFAULT_DEPS,
): AgentPipelinesPort<WebAgentActionHost> {
  return {
    history() {
      return Promise.reject(
        new AgentPortError(
          'unsupported_action',
          'Workflow history is not available in a cloud chat.',
        ),
      );
    },
    async run(action, call) {
      if (action.scope !== 'global')
        return rejected(
          'unsupported_scope',
          'Workflows started from a cloud chat run in the cloud with no project: set scope "global".',
        );
      if (action.runOn === 'local')
        return rejected(
          'invalid_target',
          'A cloud chat has no computer to run on. Omit runOn to run in the cloud.',
        );
      const session = await deps.session(call.host);
      const owner = runOwner(call.host, session);
      const params = CloudPipelineRunStartParamsSchema.safeParse({
        scope: { targetId: CLOUD_PIPELINE_RUN_TARGET_ID },
        definitionId: action.pipelineId,
        owner,
        ...(action.inputs === undefined ? {} : { inputs: action.inputs }),
        eventName: 'dispatch',
      });
      if (!params.success)
        return rejected(
          'invalid_target',
          'The workflow id or its inputs are not valid for a cloud run.',
        );
      try {
        await deps.served(session, START);
        const started = await deps.start(
          session,
          { ...params.data, _meta: { idempotencyKey: startKey(action, call) } },
          { agent: agentChat(call) },
        );
        log.info('cloud_chat_pipeline_run_started', {
          chatId: call.host.chat.chatId,
          operationId: started.operation.record.operationId,
          replayed: started.replayed,
        });
        return startedResult(started, owner);
      } catch (error) {
        if (error instanceof WebCoreError) return refusal(error.payload);
        throw error;
      }
    },
  };
}
