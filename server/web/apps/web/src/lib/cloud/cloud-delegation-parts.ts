// ---------------------------------------------------------------------------
// A cloud chat's Delegate Task calls as managed delegation cards (CAN-6303).
//
// A cloud agent starts a delegate through the agent actions server's
// `DelegateTask` tool, so its transcript holds an MCP tool call whose result
// is the delegation's first snapshot (`{ ok: true, value: snapshot }`). Once
// that result arrives the call renders as the shared managed card, the same
// part desktop's transcript carries, so the card, the background tray and
// the Subagents panel all read it. Live state comes later from the web core
// (`core.managedDelegation.list`); this projection only reads the call.
// ---------------------------------------------------------------------------

import { CORE_MANAGED_DELEGATION_QUERY_DEFINITIONS } from '@canopy/protocol/canopy-core';
import {
  DELEGATION_TRANSCRIPT_CHAT_STREAM,
  isAgentDelegationCardData,
  isAgentDelegationSnapshotValue,
  type AgentDelegationCardData,
  type AgentDelegationSnapshot,
} from '@canopy/protocol/delegation';
import type { RemoteControlChatPart } from '@canopy/protocol/remote-control/shell';

const SNAPSHOT =
  CORE_MANAGED_DELEGATION_QUERY_DEFINITIONS['core.managedDelegation.get']
    .result;

/**
 * The card's parent harness label. A cloud tool call doesn't say which
 * harness made it, and the card only shows the label, so it names where the
 * parent runs instead of guessing a harness.
 */
export const CLOUD_DELEGATION_PARENT_HARNESS = 'Cloud chat';

/** The agent actions tool name, bare or MCP-namespaced (`mcp__<server>__`). */
export function isDelegateTaskToolName(toolName: string): boolean {
  return (
    toolName === 'DelegateTask' ||
    (toolName.startsWith('mcp__') && toolName.endsWith('__DelegateTask'))
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * The tool result's text: the agent actions server answers one text block,
 * which a harness reports either as that text or as its MCP content list.
 */
function resultText(output: string): string {
  const parsed = parseJson(output);
  if (!Array.isArray(parsed)) return output;
  const texts = parsed.flatMap((item) =>
    isRecord(item) && item.type === 'text' && typeof item.text === 'string'
      ? [item.text]
      : [],
  );
  return texts.length === 1 ? (texts[0] ?? output) : output;
}

/** The delegation a successful Delegate Task result started, if it did. */
export function delegateTaskResultSnapshot(
  output: string,
): AgentDelegationSnapshot | undefined {
  const answer = parseJson(resultText(output));
  if (!isRecord(answer) || answer.ok !== true) return undefined;
  const value: unknown = answer.value;
  return SNAPSHOT.safeParse(value).success &&
    isAgentDelegationSnapshotValue(value)
    ? value
    : undefined;
}

/** The task the call asked for, in Claude or Codex field names. */
function delegateTaskRequest(input: string): {
  readonly description: string;
  readonly prompt: string;
} {
  const parsed = parseJson(input);
  const fields = isRecord(parsed) ? parsed : {};
  const text = (...names: readonly string[]): string => {
    for (const name of names) {
      const value = fields[name];
      if (typeof value === 'string' && value.trim().length > 0) return value;
    }
    return '';
  };
  return {
    description: text('description', 'task_name', 'name'),
    prompt: text('prompt', 'message'),
  };
}

/**
 * The managed card for a Delegate Task call whose result started a
 * delegation; undefined for any other call, an error, or a result not yet
 * in. Cloud delegates are always background work: the parent's turn goes
 * on while they run.
 */
export function cloudDelegationPart(call: {
  readonly toolCallId?: string;
  readonly toolName: string;
  readonly input: string;
  readonly result?: { readonly output: string; readonly isError: boolean };
}): RemoteControlChatPart | undefined {
  if (
    !isDelegateTaskToolName(call.toolName) ||
    call.result === undefined ||
    call.result.isError
  )
    return undefined;
  const snapshot = delegateTaskResultSnapshot(call.result.output);
  if (snapshot === undefined) return undefined;
  const card: AgentDelegationCardData = {
    ...snapshot,
    ...delegateTaskRequest(call.input),
    parentHarnessId: CLOUD_DELEGATION_PARENT_HARNESS,
    executionMode: 'background',
    // The child is a chat of its own, read page by page (CAN-6303).
    transcriptStore: DELEGATION_TRANSCRIPT_CHAT_STREAM,
  };
  if (!isAgentDelegationCardData(card)) return undefined;
  return {
    kind: 'agent',
    data: {
      ...(call.toolCallId ? { toolUseId: call.toolCallId } : {}),
      delegation: card,
    },
  };
}

/**
 * A projected `tool_use` part as its managed card, for transcripts projected
 * elsewhere (the web core thread's persisted rows); the part itself for any
 * other part.
 */
export function withCloudDelegationCard(
  part: RemoteControlChatPart,
): RemoteControlChatPart {
  if (part.kind !== 'tool_use' || !isRecord(part.data)) return part;
  const { toolUseId, toolName, input, result } = part.data;
  if (
    typeof toolName !== 'string' ||
    !isRecord(result) ||
    typeof result.output !== 'string' ||
    typeof result.isError !== 'boolean'
  )
    return part;
  return (
    cloudDelegationPart({
      ...(typeof toolUseId === 'string' && toolUseId !== ''
        ? { toolCallId: toolUseId }
        : {}),
      toolName,
      input: typeof input === 'string' ? input : JSON.stringify(input ?? {}),
      result: { output: result.output, isError: result.isError },
    }) ?? part
  );
}
