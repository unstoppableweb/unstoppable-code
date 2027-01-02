import type { PersistedChatMessage, UsageLimitedChatItem } from '../types';

import { toolFileDetail } from '@canopy/core-runtime/voice';
export { toolFileDetail };

function hasSuccessfulResult(
  messages: readonly PersistedChatMessage[],
  promptIndex: number,
  invocationIndex: number,
  invocationBlockIndex: number,
  toolUseId: string,
): boolean {
  if (typeof toolUseId !== 'string' || !toolUseId.trim()) return false;
  let invocations = 0;
  let result:
    | Extract<PersistedChatMessage['blocks'][number], { type: 'tool_result' }>
    | undefined;
  let resultSignature: string | undefined;
  for (let index = promptIndex + 1; index < messages.length; index += 1) {
    const blocks = messages[index].blocks;
    for (let blockIndex = 0; blockIndex < blocks.length; blockIndex += 1) {
      const block = blocks[blockIndex];
      if (block.type === 'tool_use' && block.toolUseId === toolUseId) {
        invocations += 1;
        if (invocations > 1) return false;
      }
      if (
        block.type !== 'tool_result' ||
        block.toolUseId !== toolUseId ||
        index < invocationIndex ||
        (index === invocationIndex && blockIndex <= invocationBlockIndex)
      )
        continue;
      if (block.isError !== false) return false;
      if (result) {
        resultSignature ??= JSON.stringify(result);
        if (JSON.stringify(block) !== resultSignature) return false;
      } else result = block;
    }
  }
  return invocations === 1 && result !== undefined;
}

export function describeLastAgentStep(
  messages: readonly PersistedChatMessage[],
  worktreePath?: string,
): UsageLimitedChatItem['lastStep'] {
  let promptIndex = -1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (
      message.role === 'user' &&
      (message.blocks.length === 0 ||
        !message.blocks.every((block) => block.type === 'tool_result'))
    ) {
      promptIndex = index;
      break;
    }
  }
  if (promptIndex < 0) return undefined;
  for (let index = messages.length - 1; index > promptIndex; index -= 1) {
    const blocks = messages[index].blocks;
    for (let blockIndex = blocks.length - 1; blockIndex >= 0; blockIndex -= 1) {
      const block = blocks[blockIndex];
      if (block.type !== 'tool_use') continue;
      const toolName = (block.display?.toolName.trim() || block.toolName)
        .replace(/\s+/g, ' ')
        .trim();
      if (!toolName) return undefined;
      const detail = toolFileDetail(
        block.display?.input ?? block.input,
        worktreePath,
      );
      const finished = hasSuccessfulResult(
        messages,
        promptIndex,
        index,
        blockIndex,
        block.toolUseId,
      );
      return {
        toolName,
        ...(detail ? { detail } : {}),
        ...(finished ? { finished: true } : {}),
      };
    }
  }
  return undefined;
}
