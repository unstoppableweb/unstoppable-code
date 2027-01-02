import type {
  DaemonAgentParentTool,
  DaemonAgentParentToolCall,
  DaemonAgentParentToolResponse,
} from '@canopy/core-runtime/node/agent/daemon-host-protocol';
import type { WorkerAgentTurnRunParams } from '@canopy/protocol/canopy-core';
import { wideParentDelegation } from './delegated-child-policy';

export interface DaemonClaudeDelegationPort {
  open(signal: AbortSignal): Promise<{
    readonly tools: readonly DaemonAgentParentTool[];
    readonly guidance: string | null;
  } | null>;
  call(
    call: DaemonAgentParentToolCall,
    signal: AbortSignal,
  ): Promise<DaemonAgentParentToolResponse>;
  ack(
    call: Pick<DaemonAgentParentToolCall, 'threadId' | 'turnId' | 'callId'>,
  ): void;
}

export interface DaemonClaudeDelegation {
  readonly tools: readonly DaemonAgentParentTool[];
  readonly guidance: string | null;
  call(
    tool: string,
    rawArgs: unknown,
    toolUseId: string,
    signal: AbortSignal,
  ): Promise<{ readonly text: string; readonly isError?: boolean }>;
}

export const DAEMON_CLAUDE_NATIVE_DELEGATION: readonly string[] = Object.freeze(
  [
    'Agent',
    'Task',
    'TaskOutput',
    'TaskStop',
    'SendMessage',
    'TeamCreate',
    'TeamDelete',
  ],
);

export async function openClaudeDelegation(
  port: DaemonClaudeDelegationPort | undefined,
  params: WorkerAgentTurnRunParams,
  signal: AbortSignal,
): Promise<DaemonClaudeDelegation | undefined> {
  if (!port || !wideParentDelegation(params)) return undefined;
  const opened = await port.open(signal).catch(() => null);
  if (!opened?.tools.length || signal.aborted) return undefined;
  const { turnRunId } = params;
  return {
    tools: opened.tools,
    guidance: opened.guidance,
    call: async (tool, rawArgs, toolUseId, callSignal) => {
      const call = {
        threadId: turnRunId,
        turnId: turnRunId,
        callId: toolUseId,
        namespace: null,
        tool,
        arguments: rawArgs,
      };
      const response = await port.call(call, callSignal);
      if (response.success && !callSignal.aborted) port.ack(call);
      return {
        text: response.contentItems.map((item) => item.text).join('\n'),
        ...(!response.success && { isError: true }),
      };
    },
  };
}

export function withDelegationGuidance<
  T extends { readonly systemPromptAppend: string | null },
>(instructions: T, delegation: DaemonClaudeDelegation | undefined): T {
  const texts = [instructions.systemPromptAppend, delegation?.guidance].filter(
    (text): text is string => !!text,
  );
  return delegation?.guidance
    ? { ...instructions, systemPromptAppend: texts.join('\n\n') }
    : instructions;
}

export function withoutNativeDelegation<
  T extends { disallowedTools?: string[] | undefined },
>(sdk: T, delegation: DaemonClaudeDelegation | undefined): T {
  return delegation
    ? {
        ...sdk,
        disallowedTools: [
          ...new Set([
            ...(sdk.disallowedTools ?? []),
            ...DAEMON_CLAUDE_NATIVE_DELEGATION,
          ]),
        ],
      }
    : sdk;
}
