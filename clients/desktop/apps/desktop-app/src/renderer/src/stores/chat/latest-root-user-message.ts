import { isRootUserTurnBoundary } from '@canopy/agent-transcript/lib/turn-boundary';
import type { ChatMessage } from './types';

export function latestRootUserMessageId(
  messages: readonly ChatMessage[],
): string | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message && isRootUserTurnBoundary(message)) return message.id;
  }
  return undefined;
}
