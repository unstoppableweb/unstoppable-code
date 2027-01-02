import { randomUUID } from 'node:crypto';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  CORE_AGENT_DEFERRED_TOOLS_GRANTS,
  DeferredToolsJsonObjectSchema,
  DeferredToolsSelectionsJsonSchema,
  type CanopyCallerDescriptor,
  type DeferredToolsRecipient,
  type DeferredToolsReport,
  type DeferredToolsSession,
} from '@canopy/protocol/canopy-core';
import {
  loadDeferredToolsSchema,
  searchDeferredToolsSchema,
} from '../deferred-tools/definitions';
import {
  deferredToolsUnavailable,
  executeLoadDeferredTools,
  executeSearchDeferredTools,
  type DeferredToolsExecutionResult,
  type DeferredToolsExecutorRuntime,
} from '../deferred-tools/executor';
import { withLoadingTurn } from '../deferred-tools/reload-coordinator';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import { activeAgentCoreOperations } from './active-agent-core-operations';

const AGENT_DEFERRED_TOOLS_CALLER: CanopyCallerDescriptor = {
  principalId: 'desktop-agent-deferred-tools',
  clientInstanceId: 'desktop-main',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'mcp',
  grants: [
    CORE_AGENT_DEFERRED_TOOLS_GRANTS.search,
    CORE_AGENT_DEFERRED_TOOLS_GRANTS.load,
  ],
};

function plainJson(value: object): unknown {
  return JSON.parse(JSON.stringify(value));
}

function recipientOf(
  runtime: DeferredToolsExecutorRuntime,
): DeferredToolsRecipient {
  return {
    workspaceId: runtime.scope.projectId,
    worktreeId: runtime.scope.worktreeId,
    chatId: runtime.scope.chatId,
  };
}

function sessionOf(
  runtime: DeferredToolsExecutorRuntime,
): DeferredToolsSession {
  return {
    ...(runtime.providerType ? { providerType: runtime.providerType } : {}),
    ...(runtime.interfaceMode ? { interfaceMode: runtime.interfaceMode } : {}),
    ...(runtime.assistantMode ? { assistantMode: runtime.assistantMode } : {}),
    ...(runtime.pluginSelections
      ? {
          pluginSelections: DeferredToolsSelectionsJsonSchema.parse(
            plainJson(runtime.pluginSelections),
          ),
        }
      : {}),
  };
}

function toolResult(report: DeferredToolsReport): DeferredToolsExecutionResult {
  return report.accepted
    ? { text: report.report }
    : { text: report.report, isError: true };
}

function refusedLoad(error: unknown): DeferredToolsReport {
  if (
    error instanceof CanopyOperationError &&
    error.payload.kind === 'failed_precondition'
  )
    return { accepted: false, report: error.payload.message };
  throw error;
}

const FROM_THE_NEXT_MESSAGE =
  "Saved, but not available in this turn: the enabled items below will be there from the person's next message. This turn does not stop or resume for them. Continue with the tools you have, and tell the person if the task needs these.";

export async function searchDeferredToolsThroughCore(
  rawArgs: unknown,
  runtime: DeferredToolsExecutorRuntime,
  call: { signal?: AbortSignal } = {},
): Promise<DeferredToolsExecutionResult> {
  if (runtime.reloadSink) return executeSearchDeferredTools(rawArgs, runtime);
  if (runtime.allowed === false) return deferredToolsUnavailable();
  const parsed = searchDeferredToolsSchema.safeParse(rawArgs);
  if (!parsed.success)
    return {
      text: 'Invalid arguments for SearchDeferredTools.',
      isError: true,
    };
  return toolResult(
    await activeAgentCoreOperations('deferredTools').query(
      'core.agent.deferredTools.search',
      {
        recipient: recipientOf(runtime),
        session: sessionOf(runtime),
        input: DeferredToolsJsonObjectSchema.parse(plainJson(parsed.data)),
      },
      {
        caller: AGENT_DEFERRED_TOOLS_CALLER,
        ...(call.signal ? { signal: call.signal } : {}),
      },
    ),
  );
}

export async function loadDeferredToolsThroughCore(
  rawArgs: unknown,
  runtime: DeferredToolsExecutorRuntime,
  call: {
    toolUseId?: string;
    invocationId?: string;
    signal?: AbortSignal;
  } = {},
): Promise<DeferredToolsExecutionResult> {
  if (runtime.reloadSink)
    return executeLoadDeferredTools(rawArgs, runtime, {
      ...(call.toolUseId ? { toolUseId: call.toolUseId } : {}),
    });
  if (runtime.allowed === false) return deferredToolsUnavailable();
  const parsed = loadDeferredToolsSchema.safeParse(rawArgs);
  if (!parsed.success)
    return { text: 'Invalid arguments for LoadDeferredTools.', isError: true };
  const idempotencyKey = `agent-deferred-load:${runtime.scope.chatId}:${call.invocationId ?? randomUUID()}:${call.toolUseId ?? ''}`;
  const { result: report, savedForNextMessage } = await withLoadingTurn(
    runtime.scope,
    call.toolUseId,
    () =>
      activeAgentCoreOperations('deferredTools')
        .instruction(
          'core.agent.deferredTools.load',
          {
            recipient: recipientOf(runtime),
            session: sessionOf(runtime),
            input: DeferredToolsJsonObjectSchema.parse(plainJson(parsed.data)),
            ...(call.toolUseId ? { toolCallId: call.toolUseId } : {}),
            _meta: { idempotencyKey },
          },
          {
            caller: AGENT_DEFERRED_TOOLS_CALLER,
            metadata: { idempotencyKey },
            ...(call.signal ? { signal: call.signal } : {}),
          },
        )
        .catch(refusedLoad),
  );
  const result = toolResult(report);
  return savedForNextMessage && !result.isError
    ? { text: `${FROM_THE_NEXT_MESSAGE}\n${result.text}` }
    : result;
}
