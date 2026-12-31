import { createHash } from 'node:crypto';
import type {
  DaemonAgentParentTool,
  DaemonAgentParentToolCall,
} from '@canopy/core-runtime/node/agent/daemon-host-protocol';
import type { DynamicToolCallResponse } from '../../codex-runtime/generated/v2/DynamicToolCallResponse';
import type { DynamicToolSpec } from '../../codex-runtime/generated/v2/DynamicToolSpec';
import { DEFAULT_LIMITS } from '../../codex-runtime/host-tools';
import type { CodexHostToolPolicy } from '../../codex-runtime/thread-handle';
import { parentDynamicTools } from './parent-tools';

export interface CodexTurnHostTools {
  readonly tools: readonly DaemonAgentParentTool[];
  readonly timeoutMs: number;
  readonly limits?: { readonly calls: number; readonly argumentBytes: number };
  readonly instructions?: string;
  readonly planModeInstructions?: string;
  readonly inputPrefix?: string;
  call(
    call: DaemonAgentParentToolCall,
    signal: AbortSignal,
  ): Promise<DynamicToolCallResponse>;
}

export interface OpenCodexHostTools {
  readonly specs: readonly DynamicToolSpec[];
  readonly digest: string;
  readonly policy: CodexHostToolPolicy;
}

export function openCodexHostTools(
  host: CodexTurnHostTools,
): OpenCodexHostTools | null {
  const specs = parentDynamicTools(host.tools);
  if (!specs) return null;
  const { argumentBytes } = host.limits ?? DEFAULT_LIMITS;
  return {
    specs,
    digest: createHash('sha256').update(JSON.stringify(specs)).digest('hex'),
    policy: {
      allowedTools: host.tools.map(({ name }) => ({
        namespace: null,
        tool: name,
      })),
      authorize: (_call, signal) => Promise.resolve(!signal.aborted),
      execute: (call, signal) =>
        host.call(
          {
            threadId: call.threadId,
            turnId: call.turnId,
            callId: call.callId,
            namespace: call.namespace,
            tool: call.tool,
            arguments: call.arguments,
          },
          signal,
        ),
      timeoutMs: host.timeoutMs,
      ...(host.limits && {
        limits: () => ({ ...DEFAULT_LIMITS, argumentBytes }),
        maxCalls: host.limits.calls,
      }),
    },
  };
}

const fixedTimeout = ({ timeoutMs }: CodexHostToolPolicy): number =>
  typeof timeoutMs === 'number' ? timeoutMs : 0;

export function joinCodexToolPolicies(
  host: CodexHostToolPolicy | null,
  delegation: CodexHostToolPolicy | null,
): CodexHostToolPolicy | undefined {
  if (!host || !delegation) return host ?? delegation ?? undefined;
  const hosted = new Set(host.allowedTools.map(({ tool }) => tool));
  const ownerOf = ({ tool }: { readonly tool: string }): CodexHostToolPolicy =>
    hosted.has(tool) ? host : delegation;
  return {
    allowedTools: [...host.allowedTools, ...delegation.allowedTools],
    authorize: (call, signal) => ownerOf(call).authorize(call, signal),
    execute: (call, signal) => ownerOf(call).execute(call, signal),
    timeoutMs: Math.max(fixedTimeout(host), fixedTimeout(delegation)),
    limits: (tool) => ownerOf({ tool }).limits?.(tool),
    ...(host.maxCalls !== undefined && { maxCalls: host.maxCalls }),
  };
}
