import {
  ReviewPublishPayloadSchema,
  WORKER_PIPELINE_OWNER_AGENT_ACTION_NOT_SENT_TEXT,
  WORKER_PIPELINE_OWNER_AGENT_ACTION_OUTCOME_UNKNOWN_TEXT,
  type WorkerPipelineOwnerAgentActionToolKey,
} from '@canopy/protocol/canopy-core';
import { redactStructuredValue } from '@canopy/protocol/value-redaction';
import { isRecord } from '../lib/type-guards';
import { CANOPY_INJECTED_TOOL_REGISTRY } from '../../lib/canopy-injected-tools';
import type { JsonValue } from '../codex-runtime/generated/serde_json/JsonValue';
import type { DynamicToolCallResponse } from '../codex-runtime/generated/v2/DynamicToolCallResponse';
import type { DynamicToolSpec } from '../codex-runtime/generated/v2/DynamicToolSpec';
import type { CodexHostToolPolicy } from '../codex-runtime/thread-handle';
import type { LedgerToolsMcpExtraTools } from './mcp-route';

export interface PipelineAgentActionResult {
  readonly text: string;
  readonly isError?: boolean;
}

export interface PipelineAgentActionToolsHandle {
  readonly definitions: readonly {
    readonly key: WorkerPipelineOwnerAgentActionToolKey;
    readonly description: string;
    readonly inputSchema: JsonValue;
  }[];
  call(
    key: WorkerPipelineOwnerAgentActionToolKey,
    args: unknown,
    invocationId: string,
    signal: AbortSignal,
  ): Promise<PipelineAgentActionResult>;
}

export const AGENT_ACTION_NOT_SENT: PipelineAgentActionResult = {
  text: WORKER_PIPELINE_OWNER_AGENT_ACTION_NOT_SENT_TEXT,
  isError: true,
};

export const AGENT_ACTION_OUTCOME_UNKNOWN: PipelineAgentActionResult = {
  text: WORKER_PIPELINE_OWNER_AGENT_ACTION_OUTCOME_UNKNOWN_TEXT,
  isError: true,
};

export function agentActionLostAnswer(
  key: WorkerPipelineOwnerAgentActionToolKey,
): PipelineAgentActionResult {
  return key === 'dispatch_action'
    ? AGENT_ACTION_OUTCOME_UNKNOWN
    : AGENT_ACTION_NOT_SENT;
}

const REVIEW_TEXT_FIELDS = new Set(
  Object.keys(ReviewPublishPayloadSchema.shape),
);

export function maskAgentActionReviews(
  handle: PipelineAgentActionToolsHandle,
  secretValues: () => readonly string[],
): PipelineAgentActionToolsHandle {
  const masked = (args: unknown): unknown =>
    isRecord(args) && isRecord(args.action)
      ? {
          ...args,
          action: Object.fromEntries(
            Object.entries(args.action).map(([field, value]) => [
              field,
              REVIEW_TEXT_FIELDS.has(field)
                ? redactStructuredValue(value, secretValues())
                : value,
            ]),
          ),
        }
      : args;
  return {
    definitions: handle.definitions,
    call: (key, args, invocationId, signal) =>
      handle.call(key, masked(args), invocationId, signal),
  };
}

export function agentActionMcpTools(
  handle: PipelineAgentActionToolsHandle,
): LedgerToolsMcpExtraTools {
  const tools = handle.definitions.map((definition) => ({
    key: definition.key,
    name: CANOPY_INJECTED_TOOL_REGISTRY[definition.key].displayName,
    claudeToolName:
      CANOPY_INJECTED_TOOL_REGISTRY[definition.key].claudeToolName,
    description: definition.description,
    inputSchema: definition.inputSchema,
  }));
  return {
    tools,
    call: (name, args, context) => {
      const tool = tools.find((candidate) => candidate.name === name);
      return tool === undefined
        ? Promise.resolve(AGENT_ACTION_NOT_SENT)
        : handle.call(tool.key, args, context.invocationId, context.signal);
    },
  };
}

export function mergeAgentActionCodexTools(
  ledger: {
    readonly specs: DynamicToolSpec[];
    readonly policy: (threadId: string) => CodexHostToolPolicy;
  },
  handle: PipelineAgentActionToolsHandle,
  isLive: () => boolean,
): {
  readonly specs: DynamicToolSpec[];
  readonly policy: (threadId: string) => CodexHostToolPolicy;
} {
  const actionSpecs: DynamicToolSpec[] = handle.definitions.map(
    (definition) => ({
      type: 'function',
      name: CANOPY_INJECTED_TOOL_REGISTRY[definition.key].codexToolName,
      description: definition.description,
      inputSchema: definition.inputSchema,
    }),
  );
  const keyOf = (
    name: string,
  ): WorkerPipelineOwnerAgentActionToolKey | undefined =>
    handle.definitions.find(
      (definition) =>
        CANOPY_INJECTED_TOOL_REGISTRY[definition.key].codexToolName === name,
    )?.key;
  return {
    specs: [...ledger.specs, ...actionSpecs],
    policy: (threadId): CodexHostToolPolicy => {
      const ledgerPolicy = ledger.policy(threadId);
      const ownCall = (call: {
        readonly threadId: string;
        readonly namespace: string | null;
      }): boolean => call.threadId === threadId && call.namespace === null;
      return {
        allowedTools: [
          ...ledgerPolicy.allowedTools,
          ...actionSpecs.map(({ name }) => ({ namespace: null, tool: name })),
        ],
        authorize: async (call, signal): Promise<boolean> => {
          const key = keyOf(call.tool);
          if (key === undefined) return ledgerPolicy.authorize(call, signal);
          return !signal.aborted && ownCall(call) && isLive();
        },
        execute: async (call, signal): Promise<DynamicToolCallResponse> => {
          const key = keyOf(call.tool);
          if (key === undefined) return ledgerPolicy.execute(call, signal);
          const result =
            signal.aborted || !ownCall(call) || !isLive()
              ? AGENT_ACTION_NOT_SENT
              : await handle.call(
                  key,
                  call.arguments,
                  `codex-${call.callId}`,
                  signal,
                );
          return {
            success: result.isError !== true,
            contentItems: [{ type: 'inputText', text: result.text }],
          };
        },
        ...(ledgerPolicy.timeoutMs === undefined
          ? {}
          : { timeoutMs: ledgerPolicy.timeoutMs }),
      };
    },
  };
}
