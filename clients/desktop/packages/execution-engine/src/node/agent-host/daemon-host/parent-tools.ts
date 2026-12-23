import { createHash, randomUUID } from 'node:crypto';
import type {
  DaemonAgentHostServingReply,
  DaemonAgentHostTurnToolResult,
  DaemonAgentHostTurnToolsReply,
  DaemonAgentParentTool,
  DaemonAgentParentToolCall,
  DaemonAgentParentToolResponse,
} from '@canopy/core-runtime/node/agent/daemon-host-protocol';
import type { DynamicToolSpec } from '../../codex-runtime/generated/v2/DynamicToolSpec';
import { isJsonValue } from '../../codex-runtime/rollout-seed';
import type { CodexHostToolPolicy } from '../../codex-runtime/thread-handle';

/*
 * CAN-9909 B5a: a serving host's end of a parent turn's delegation tools.
 * The Codex thread runs here; the delegation parent and its broker live in
 * the daemon. A harness asks for the run's tools once, before it starts the
 * thread, and sends each tool call to the daemon. Every request is bounded
 * in time and ends with its turn: an unanswered open means no tools, an
 * unanswered call a failed tool result, never a wait past the turn.
 */

/** How long the daemon may take to open a parent's tools. */
export const DAEMON_PARENT_TOOLS_OPEN_TIMEOUT_MS = 15_000;
/** How long one delegation tool call may wait for the daemon. */
export const DAEMON_PARENT_TOOL_CALL_TIMEOUT_MS = 120_000;

/** What a harness uses to reach its run's delegation parent in the daemon. */
export interface DaemonTurnDelegationPort {
  /** The run's tools and guidance; null when the daemon offers none. */
  open(signal: AbortSignal): Promise<{
    readonly tools: readonly DaemonAgentParentTool[];
    readonly guidance: string | null;
  } | null>;
  call(
    call: DaemonAgentParentToolCall,
    signal: AbortSignal,
  ): Promise<DaemonAgentParentToolResponse>;
  /** The provider took a successful result. */
  ack(
    call: Pick<DaemonAgentParentToolCall, 'threadId' | 'turnId' | 'callId'>,
  ): void;
}

type Answer =
  | Pick<DaemonAgentHostTurnToolsReply, 'kind' | 'tools' | 'guidance'>
  | Pick<DaemonAgentHostTurnToolResult, 'kind' | 'response'>;

function failed(text: string): DaemonAgentParentToolResponse {
  return { contentItems: [{ type: 'inputText', text }], success: false };
}

/** One serving host's pending parent tool requests, keyed by request id. */
export class DaemonParentToolRequests {
  private readonly pending = new Map<
    string,
    { readonly turnRunId: string; settle(answer: Answer | null): void }
  >();

  constructor(
    private readonly post: (reply: DaemonAgentHostServingReply) => void,
    private readonly timeouts: {
      readonly openMs?: number;
      readonly callMs?: number;
    } = {},
  ) {}

  get size(): number {
    return this.pending.size;
  }

  /** Settles a request with the daemon's answer; a stray one changes nothing. */
  settle(
    message:
      | Omit<DaemonAgentHostTurnToolsReply, 'protocol'>
      | Omit<DaemonAgentHostTurnToolResult, 'protocol'>,
  ): void {
    const entry = this.pending.get(message.requestId);
    if (entry?.turnRunId !== message.turnRunId) return;
    entry.settle(
      message.kind === 'turn.tools'
        ? {
            kind: message.kind,
            tools: message.tools,
            guidance: message.guidance,
          }
        : { kind: message.kind, response: message.response },
    );
  }

  private request(
    turnRunId: string,
    reply: (requestId: string) => DaemonAgentHostServingReply,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<Answer | null> {
    if (signal.aborted) return Promise.resolve(null);
    const requestId = randomUUID();
    return new Promise((resolve) => {
      const settle = (answer: Answer | null): void => {
        if (!this.pending.delete(requestId)) return;
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        resolve(answer);
      };
      const onAbort = (): void => settle(null);
      const timer = setTimeout(() => settle(null), timeoutMs);
      timer.unref?.();
      this.pending.set(requestId, { turnRunId, settle });
      signal.addEventListener('abort', onAbort, { once: true });
      this.post(reply(requestId));
    });
  }

  /** The port of one run; its requests end with `turnSignal`. */
  port(turnRunId: string, turnSignal: AbortSignal): DaemonTurnDelegationPort {
    return {
      open: async (signal) => {
        const answer = await this.request(
          turnRunId,
          (requestId) => ({ kind: 'turn.tools.open', turnRunId, requestId }),
          this.timeouts.openMs ?? DAEMON_PARENT_TOOLS_OPEN_TIMEOUT_MS,
          AbortSignal.any([turnSignal, signal]),
        );
        return answer?.kind === 'turn.tools' && answer.tools?.length
          ? { tools: answer.tools, guidance: answer.guidance }
          : null;
      },
      call: async (call, signal) => {
        const answer = await this.request(
          turnRunId,
          (requestId) => ({
            kind: 'turn.tool.call',
            turnRunId,
            requestId,
            call,
          }),
          this.timeouts.callMs ?? DAEMON_PARENT_TOOL_CALL_TIMEOUT_MS,
          AbortSignal.any([turnSignal, signal]),
        );
        return answer?.kind === 'turn.tool.result'
          ? answer.response
          : failed('The delegation tool call did not complete.');
      },
      ack: (call) => {
        if (turnSignal.aborted) return;
        this.post({
          kind: 'turn.tool.ack',
          turnRunId,
          call: {
            threadId: call.threadId,
            turnId: call.turnId,
            callId: call.callId,
          },
        });
      },
    };
  }
}

/** The daemon's tools as Codex dynamic tools; null when any is not JSON. */
export function parentDynamicTools(
  tools: readonly DaemonAgentParentTool[],
): DynamicToolSpec[] | null {
  const specs: DynamicToolSpec[] = [];
  for (const tool of tools) {
    if (!isJsonValue(tool.inputSchema)) return null;
    specs.push({
      type: 'function',
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
      deferLoading: false,
    });
  }
  return specs;
}

/**
 * A delegating thread's capability snapshot: no roots or servers, and the
 * daemon's delegation tool family, whose calls the daemon answers. It names
 * the family rather than one tool set, so a thread started under one
 * delegation mode resumes under another (or with Subagents off) instead of
 * failing every later turn of its chat.
 */
export const PARENT_DELEGATION_CAPABILITY_SNAPSHOT_ID = createHash('sha256')
  .update(
    JSON.stringify({
      roots: [],
      mcpServers: {},
      dynamicTools: 'canopy.daemon-parent-delegation.v1',
    }),
  )
  .digest('hex');

/**
 * The turn's host tool policy over the advertised tools. The daemon is the
 * approval authority: it answers each call, refusing any its rules would not
 * admit without a prompt, before its broker sees it. A successful result is
 * acknowledged once the host hands it back.
 */
export function parentToolPolicy(
  tools: readonly DynamicToolSpec[],
  port: DaemonTurnDelegationPort,
): CodexHostToolPolicy {
  return {
    allowedTools: tools.map((tool) => ({ namespace: null, tool: tool.name })),
    authorize: (_call, signal) => Promise.resolve(!signal.aborted),
    execute: async (call, signal) => {
      const response = await port.call(
        {
          threadId: call.threadId,
          turnId: call.turnId,
          callId: call.callId,
          namespace: call.namespace,
          tool: call.tool,
          arguments: call.arguments,
        },
        signal,
      );
      if (response.success && !signal.aborted) port.ack(call);
      return {
        contentItems: response.contentItems.map((item) => ({ ...item })),
        success: response.success,
      };
    },
    timeoutMs: DAEMON_PARENT_TOOL_CALL_TIMEOUT_MS + 5_000,
  };
}
