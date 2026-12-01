import {
  agentActionError,
  agentActionIdempotencyKey,
  agentActionResult,
  agentActionToolResult,
  portErrorResponse,
  runIdempotentWrite,
  type AgentWritePreparation,
} from '../../action-support';
import type {
  AgentPipelineHistory,
  AgentPipelineHistoryActor,
  AgentPipelineHistoryChat,
  AgentPipelineHistoryLog,
  AgentPipelineRunRejectionReason,
  AgentPipelineRunResult,
  AgentPipelinesPort,
} from '../../port/pipelines-port';
import type { AgentActionReceiptStore } from '../../receipts';
import type { AgentActionErrorCode, AgentJson } from '../../response';
import type { AgentActionHostCapabilities } from '../../surface/capabilities';
import {
  defineAgentActionFamily,
  type AgentActionCall,
  type AgentActionDispatchOutput,
  type AgentActionFamily,
} from '../../surface/family';
import type { AgentActionToolResult } from '../../tools/definition';
import {
  PIPELINES_ACTION_TYPES,
  pipelinesActionSchema,
  type PipelineHistoryAction,
} from './actions';
import {
  cloudPipelinesDispatchJsonSchema,
  pipelineRunsCloudOnly,
  pipelinesActionCatalogFor,
  pipelinesDispatchJsonSchema,
} from './catalog';

export {
  APP_ADVISOR_PIPELINE_RUN_TARGET_MESSAGE,
  appAdvisorPipelineRunActionSchema,
  CLOUD_PIPELINE_TYPES,
  GLOBAL_PIPELINE_RUN_MODE_MESSAGE,
  GLOBAL_PIPELINE_RUN_TARGET_MESSAGE,
  GLOBAL_PIPELINE_RUN_WATCHERS_MESSAGE,
  PIPELINE_RUN_MAX_WATCHERS,
  PIPELINE_RUN_MODES,
  PIPELINES_ACTION_TYPES,
  pipelineHistoryActionSchema,
  pipelineRunActionSchema,
  pipelineRunWatcherSchema,
  pipelinesActionSchema,
  type AppAdvisorPipelineRunAction,
  type PipelineHistoryAction,
  type PipelineRunAction,
  type PipelinesAction,
  type PipelinesActionType,
  type PipelineRunLocation,
  type PipelineRunWatcher,
} from './actions';
export {
  appAdvisorPipelinesActionCatalog,
  pipelinesActionCatalog,
  pipelinesActionCatalogFor,
  pipelinesDispatchJsonSchema,
} from './catalog';

const REJECTION_CODES: Readonly<
  Record<AgentPipelineRunRejectionReason, AgentActionErrorCode>
> = {
  not_found: 'not_found',
  invalid_target: 'invalid_target',
  unsupported_scope: 'invalid_target',
  owner_unavailable: 'authorization_conflict',
  unsupported_watchers: 'invalid_payload',
  execution_failed: 'execution_failed',
};

function runResultJson(
  result: Extract<AgentPipelineRunResult, { status: 'started' }>,
): AgentJson {
  const { execution } = result;
  return {
    status: 'started',
    execution: {
      executionId: execution.executionId,
      pipelineId: execution.pipelineId,
      pipelineName: execution.pipelineName,
      executionStatus: execution.executionStatus,
      executionScope: execution.executionScope,
      owner: execution.owner ?? null,
      projectId: execution.projectId ?? null,
      worktreeId: execution.worktreeId ?? null,
      eventName: execution.eventName,
      startedAt: execution.startedAt,
      ...(execution.location !== undefined
        ? { location: execution.location }
        : {}),
    },
    ...(result.agentArtifacts !== undefined
      ? { agentArtifacts: result.agentArtifacts }
      : {}),
    ...(result.inlineWatcherSetup !== undefined
      ? { inlineWatcherSetup: result.inlineWatcherSetup }
      : {}),
  };
}

/** The one answer for a workflow the caller can't read, seen or not. */
export function pipelineHistoryNotFoundMessage(pipelineId: string): string {
  return `Workflow ${pipelineId} was not found.`;
}

/**
 * The actor's chat, only when the port supplied one. A chat the reader may
 * not read is absent, never an empty object, and so is a delegate's ID.
 */
function historyChatJson(chat: AgentPipelineHistoryChat | undefined): {
  chat?: AgentJson;
} {
  return chat !== undefined ? { chat: { ...chat } } : {};
}

function historyActorJson(actor: AgentPipelineHistoryActor): AgentJson {
  switch (actor.kind) {
    case 'person':
      return { kind: 'person' };
    case 'bot':
      return {
        kind: 'bot',
        botId: actor.botId,
        ...(actor.name !== undefined ? { name: actor.name } : {}),
        ...historyChatJson(actor.chat),
      };
    case 'agent':
      return {
        kind: 'agent',
        ...historyChatJson(actor.chat),
        ...(actor.chat !== undefined && actor.agentId !== undefined
          ? { agentId: actor.agentId }
          : {}),
      };
    case 'workflow_assistant':
      return { kind: 'workflow_assistant', ...historyChatJson(actor.chat) };
    case 'web_mcp':
      return { kind: 'web_mcp', clientName: actor.clientName };
    case 'system':
      return { kind: 'system', reason: actor.reason };
  }
}

function historyLogJson(log: AgentPipelineHistoryLog): AgentJson {
  return {
    events: log.events.map((event) => ({
      change: event.change,
      actor: historyActorJson(event.actor),
      via: event.via,
      at: event.at,
      ...(event.pipelineId !== undefined
        ? { pipelineId: event.pipelineId }
        : {}),
      ...(event.previousPipelineId !== undefined
        ? { previousPipelineId: event.previousPipelineId }
        : {}),
    })),
    dropped: log.dropped,
  };
}

function historyJson(history: AgentPipelineHistory): AgentJson {
  return {
    pipelineId: history.pipelineId,
    madeBy: history.madeBy ? historyActorJson(history.madeBy) : null,
    workflow: historyLogJson(history.workflow),
    schedules: history.schedules.map((schedule) => ({
      scheduleId: schedule.scheduleId,
      removed: schedule.removed,
      log: historyLogJson(schedule.log),
    })),
  };
}

/**
 * `pipeline.history`: a read with no receipt and no limit. The family
 * builds the result from the port's projected fields only, so nothing else
 * the host holds reaches the caller.
 */
async function pipelineHistoryResponse<H>(
  port: AgentPipelinesPort<H>,
  action: PipelineHistoryAction,
  call: AgentActionCall<H>,
): Promise<AgentActionDispatchOutput> {
  const result = await port.history(action, call);
  if (result.status === 'not_found')
    return agentActionError(
      call,
      'not_found',
      pipelineHistoryNotFoundMessage(action.pipelineId),
    );
  return agentActionResult(call, action.type, historyJson(result.history));
}

/**
 * A start that did not run: the attempt is abandoned instead of recorded, so
 * a rejection can be retried and an uncertain key stays uncertain.
 */
class PipelineRunRejected extends Error {
  constructor(readonly response: AgentActionToolResult) {
    super('pipeline.run rejected');
    this.name = 'PipelineRunRejected';
  }
}

const UNCERTAIN_RUN_MESSAGE =
  'An earlier attempt of this call may have started the run. Check the Runs list, and use a new call to start another.';

function pipelineRunResponse(
  call: AgentActionCall<unknown>,
  result: AgentPipelineRunResult,
): AgentActionToolResult {
  if (result.status === 'rejected') {
    return agentActionToolResult(
      agentActionError(call, REJECTION_CODES[result.reason], result.message, {
        result: { status: 'rejected', reason: result.reason },
      }),
    );
  }
  return agentActionToolResult(
    agentActionResult(call, 'pipeline.run', runResultJson(result)),
  );
}

/**
 * `pipeline.run`: start one pipeline run where the calling chat is, or with
 * `scope: 'global'` in a scratch folder with no project. The payload never
 * names a project, task, or owner; the host takes them from the call. A
 * global run accepts only a dispatch with no task inputs or watchers, which
 * the schema refuses before the port runs. Repeated delivery of one tool
 * call returns its recorded run; a rejection is not recorded, and a call
 * whose earlier attempt may have started a run refuses instead of starting
 * another. A new tool call starts a new run. Runs
 * are not counted against the agent action limits. A host that starts runs
 * only in the cloud (`pipelineRunLocations`) advertises the cloud row.
 */
export function createPipelinesActionFamily<H>(options: {
  port: AgentPipelinesPort<H>;
  receipts: AgentActionReceiptStore<H>;
  capabilities?: Pick<AgentActionHostCapabilities, 'pipelineRunLocations'>;
}): AgentActionFamily<H> {
  const capabilities = options.capabilities ?? {};
  return defineAgentActionFamily({
    id: 'pipelines',
    types: PIPELINES_ACTION_TYPES,
    actionSchema: pipelinesActionSchema,
    supportedTypes: () => PIPELINES_ACTION_TYPES,
    catalog: () => pipelinesActionCatalogFor(capabilities),
    dispatchJsonSchema: pipelineRunsCloudOnly(capabilities)
      ? cloudPipelinesDispatchJsonSchema
      : pipelinesDispatchJsonSchema,
    dispatch: async (action, call): Promise<AgentActionDispatchOutput> => {
      if (action.type === 'pipeline.history') {
        try {
          return await pipelineHistoryResponse(options.port, action, call);
        } catch (error) {
          return portErrorResponse(call, action.type, error);
        }
      }
      try {
        return await runIdempotentWrite({
          receipts: options.receipts,
          limits: null,
          kind: 'pipeline.run',
          call,
          idempotencyKey: agentActionIdempotencyKey(action.type, call, action),
          payload: action,
          prepare: (): Promise<AgentWritePreparation> =>
            Promise.resolve({
              ok: true,
              parentDepth: 0,
              write: async (attempt): Promise<AgentActionToolResult> => {
                // An earlier attempt may have started a run; never start
                // another under the same call.
                if (attempt.uncertain)
                  throw new PipelineRunRejected(
                    agentActionToolResult(
                      agentActionError(
                        call,
                        'execution_failed',
                        UNCERTAIN_RUN_MESSAGE,
                      ),
                    ),
                  );
                const result = await options.port.run(action, call);
                const response = pipelineRunResponse(call, result);
                if (result.status === 'rejected')
                  throw new PipelineRunRejected(response);
                return response;
              },
            }),
        });
      } catch (error) {
        if (error instanceof PipelineRunRejected) return error.response;
        return portErrorResponse(call, action.type, error);
      }
    },
  });
}
