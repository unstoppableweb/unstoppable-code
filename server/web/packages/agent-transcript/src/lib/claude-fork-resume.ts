import type {
  ClaudeForkToolResult,
  PersistedChatMessage,
} from '../chat-state/types';
import { isRootUserTurnBoundary } from './turn-boundary';

const MAX_FORK_TOOL_RESULTS = 256;
const MAX_TOOL_USE_ID_CHARS = 512;
const CLAUDE_CHAIN_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function hasUnansweredToolUse(
  messages: readonly PersistedChatMessage[],
  anchorIndex: number,
): boolean {
  const open = new Set<string>();
  for (let index = 0; index <= anchorIndex; index += 1) {
    const message = messages[index];
    if (message?.parentToolUseId) continue;
    for (const block of message?.blocks ?? []) {
      if (block.type === 'tool_use') open.add(block.toolUseId);
      else if (block.type === 'tool_result') open.delete(block.toolUseId);
    }
  }
  return open.size > 0;
}

const FORK_TOOL_RESULT =
  'This is the independent forked chat. The source chat continues separately.';
const FORK_SIBLING_TOOL_RESULT =
  'Not run in this fork; the call belongs to the source chat.';
const FORK_TOOL_NAME =
  /(?:^|__)(?:Start(?:Forked|Branched)Agent|start_(?:forked|branched)_agent)$/;

export interface ClaudeForkResume {
  readonly resumeAt: string;
  readonly toolResults: ClaudeForkToolResult[] | null;
}

export function resolveClaudeForkResume(
  messages: readonly PersistedChatMessage[],
  atMessageId: string | undefined,
): ClaudeForkResume | undefined {
  const start =
    atMessageId === undefined
      ? messages.length - 1
      : messages.findIndex(({ id }) => id === atMessageId);
  const anchorIndex = messages
    .slice(0, start + 1)
    .map(({ claudeUuid }) => CLAUDE_CHAIN_UUID_PATTERN.test(claudeUuid ?? ''))
    .lastIndexOf(true);
  const anchor = messages[anchorIndex];
  const resumeAt = anchor?.claudeUuid;
  if (!anchor || resumeAt === undefined) return undefined;
  const turnStart = Math.max(
    0,
    messages
      .slice(0, anchorIndex + 1)
      .map((message) => isRootUserTurnBoundary(message))
      .lastIndexOf(true),
  );
  if (turnStart > 0 && hasUnansweredToolUse(messages, turnStart - 1))
    return undefined;
  const closedByFork = new Set(
    messages
      .slice(turnStart)
      .flatMap(({ parentToolUseId, blocks }) =>
        parentToolUseId
          ? []
          : blocks.flatMap((block) =>
              block.type === 'tool_result' &&
              block.interruption?.reason === 'fork'
                ? [block.toolUseId]
                : [],
            ),
      ),
  );
  const open = new Map<string, string>();
  for (const { parentToolUseId, blocks } of messages.slice(
    turnStart,
    anchorIndex + 1,
  )) {
    if (parentToolUseId) continue;
    for (const block of blocks) {
      if (block.type === 'tool_use') open.set(block.toolUseId, block.toolName);
      else if (
        block.type === 'tool_result' &&
        block.interruption?.reason !== 'fork'
      )
        open.delete(block.toolUseId);
    }
  }
  if (open.size === 0) return { resumeAt, toolResults: null };
  if (
    open.size > MAX_FORK_TOOL_RESULTS ||
    [...open.keys()].some((id) => id.length > MAX_TOOL_USE_ID_CHARS) ||
    anchor.role !== 'assistant' ||
    anchor.parentToolUseId ||
    !anchor.blocks.some(
      (block) => block.type === 'tool_use' && open.has(block.toolUseId),
    ) ||
    ![...open.keys()].every((id) => closedByFork.has(id))
  )
    return undefined;
  return {
    resumeAt,
    toolResults: [...open].map(([toolUseId, toolName]) => ({
      toolUseId,
      content: FORK_TOOL_NAME.test(toolName)
        ? FORK_TOOL_RESULT
        : FORK_SIBLING_TOOL_RESULT,
    })),
  };
}
