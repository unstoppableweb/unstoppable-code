import type { PersistedChatMessage } from '../types';

const CLAUDE_CHAIN_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isClaudeChainUuid(value: unknown): value is string {
  return typeof value === 'string' && CLAUDE_CHAIN_UUID_PATTERN.test(value);
}

export function resolveClaudeForkResumePoint(
  messages: readonly PersistedChatMessage[],
  atMessageId: string | undefined,
): string | undefined {
  let start = messages.length - 1;
  if (atMessageId !== undefined) {
    start = messages.findIndex((message) => message.id === atMessageId);
    if (start < 0) return undefined;
  }
  for (let index = start; index >= 0; index -= 1) {
    const candidate = messages[index];
    const claudeUuid = candidate?.claudeUuid;
    if (!isClaudeChainUuid(claudeUuid)) continue;
    if (hasUnansweredToolUse(messages, index)) return undefined;
    return claudeUuid;
  }
  return undefined;
}

function hasUnansweredToolUse(
  messages: readonly PersistedChatMessage[],
  anchorIndex: number,
): boolean {
  const openToolUseIds = new Set<string>();
  for (let index = 0; index <= anchorIndex; index += 1) {
    const message = messages[index];
    if (message?.parentToolUseId) continue;
    for (const block of message?.blocks ?? []) {
      if (block.type === 'tool_use') {
        openToolUseIds.add(block.toolUseId);
      } else if (block.type === 'tool_result') {
        openToolUseIds.delete(block.toolUseId);
      }
    }
  }
  return openToolUseIds.size > 0;
}
