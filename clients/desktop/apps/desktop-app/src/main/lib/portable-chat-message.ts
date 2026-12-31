import type { PersistedChatMessage } from '@canopy/desktop-shared/types';
import { readAntigravityVerification } from '@canopy/protocol/session-recovery';

/** Portable chats can show manual instructions. Only the source has the account link. */
export function portableChatMessage(
  message: PersistedChatMessage,
): PersistedChatMessage {
  if (
    !Array.isArray(message.blocks) ||
    !message.blocks.some(
      (block) =>
        block?.type === 'text' && block.antigravityVerification !== undefined,
    )
  )
    return message;
  return {
    ...message,
    blocks: message.blocks.map((block) => {
      if (block?.type !== 'text' || block.antigravityVerification === undefined)
        return block;
      const { antigravityVerification, ...portable } = block;
      return readAntigravityVerification(antigravityVerification)
        ? { ...portable, antigravityVerification: {} }
        : portable;
    }),
  };
}
