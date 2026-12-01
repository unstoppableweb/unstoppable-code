// ---------------------------------------------------------------------------
// The cloud chat pipelines port (CAN-6339, plan CP-41): `pipeline.run` from a
// cloud chat starts a cloud run through `core.pipeline.execution.start`.
//
// A cloud chat has no computer and its task has no pipeline executor, so
// every run it starts runs in the cloud, with no project (scope "global"),
// as desktop's cloud runs do (CAN-6187). The run belongs to the calling
// chat's project's saved owner, never one the payload names, and records
// the calling chat as its agent initiator and `agent_origin`.
//
// The start runs in process as the chat owner's web core session
// (`agent-core-session.ts`), behind the dispatcher's grant and availability
// gates, so the `canopy-cloud-pipelines` rollout flag and the run service's
// owner, definition, model and admission checks all apply unchanged.
// ---------------------------------------------------------------------------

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

/** What the port runs on; tests replace it. */
export interface WebPipelinesPortDeps {
  readonly session: (host: WebAgentActionHost) => Promise<WebCoreSession>;
  /** Starts the run once the start operation's gates passed. */
  readonly start: typeof startWebCoreCloudRun;
  readonly served: typeof servedWebCoreOperation;
}

// Loaded lazily: the web core's handlers and the account reads load the
// whole server graph, which the agent-actions surface does not need until a
// run starts.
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

/**
 * The run owner: the calling chat's project's saved owner. A project owned
 * by the owner's personal organization runs as Personal, as desktop's
 * workspace context reads it.
 */
export function runOwner(
  host: WebAgentActionHost,
  session: WebCoreSession,
): string {
  return projectRunOwner(
    host.chat.workspaceOwnerOrganization?.externalId ?? null,
    session,
  );
}

/**
 * The run owner of a project owned by `ownerOrganizationExternalId` (none
 * for a Personal project), as `session`'s user reads it.
 */
export function projectRunOwner(
  ownerOrganizationExternalId: string | null,
  session: WebCoreSession,
): string {
  return projectOwnerContext(
    ownerOrganizationExternalId,
    session.user.personalOrganizationExternalId ?? null,
  );
}

/**
 * A project's owner as a workspace context (`personal` or `org:<id>`): a
 * project owned by no organization, or by the person's own personal
 * organization, is Personal.
 */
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

/** The calling chat as the run's agent chat address. */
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

/**
 * The start's key: one per tool call, as the family keys its receipt, so a
 * redelivered call is answered with the run the web core recorded. Hashed,
 * since the call's ids may exceed the key's length.
 */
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

/** The reason a refused start reports, from the web core's refusal. */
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
      // A definition the owner may not use reads as missing, as on desktop.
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

/**
 * The cloud `AgentPipelinesPort`: a run where the calling chat's task is
 * (`scope` omitted) or on this computer (`runOn: 'local'`) is refused, since
 * cloud chats start runs only in the cloud with no project.
 */
export function createWebPipelinesPort(
  deps: WebPipelinesPortDeps = DEFAULT_DEPS,
): AgentPipelinesPort<WebAgentActionHost> {
  return {
    // A cloud chat keeps no local workflow history; its capabilities never
    // offer pipeline.history, so this only answers a direct port call.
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
