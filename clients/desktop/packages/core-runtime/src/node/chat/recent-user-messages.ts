import type { PersistedChatMessage } from '@canopy/agent-transcript/chat-state/types';
import { isHumanAuthoredUserMessage } from '@canopy/agent-transcript/transcript-storage';
import {
  isMachineGeneratedMemoryText,
  isTrivialMemoryInput,
  MEMORY_CONTEXT_MAX_RECENT_MESSAGES,
} from '../memory/org-recall-query';

function visibleUserText(message: PersistedChatMessage): string {
  return message.blocks
    .flatMap((block) => (block.type === 'text' ? [block.text] : []))
    .join(' ')
    .trim();
}

export function recentUserMessageTexts(
  messages: readonly PersistedChatMessage[],
  currentUserMessageId: string,
): string[] {
  const newestFirst: string[] = [];
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message) continue;
    if (!isHumanAuthoredUserMessage(message)) continue;
    if (message.id === currentUserMessageId) continue;
    const text = visibleUserText(message);
    if (isTrivialMemoryInput(text) || isMachineGeneratedMemoryText(text))
      continue;
    newestFirst.push(text);
    if (newestFirst.length >= MEMORY_CONTEXT_MAX_RECENT_MESSAGES) break;
  }
  return newestFirst.reverse();
}
