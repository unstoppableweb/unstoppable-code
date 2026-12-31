import type { ChatMessage } from '@/stores/chatStore';

export function computeRevertedUserMessageIds(
  messages: ChatMessage[],
): Set<string> {
  const reverted = new Set<string>();
  const indexById = new Map<string, number>();
  for (let i = 0; i < messages.length; i += 1) {
    indexById.set(messages[i].id, i);
  }

  for (let markerIndex = 0; markerIndex < messages.length; markerIndex += 1) {
    const message = messages[markerIndex];
    if (message.role !== 'system' || message.blocks.length !== 1) continue;
    const block = message.blocks[0];
    if (block.type !== 'revert_info') continue;

    const startIndex = indexById.get(block.revertedFromMessageId);
    if (startIndex === undefined) continue;

    for (let i = startIndex; i < markerIndex; i += 1) {
      const candidate = messages[i];
      if (candidate.role === 'user') {
        reverted.add(candidate.id);
      }
      const block = candidate.blocks[0];
      if (
        block?.type === 'turn_timer' &&
        block.turnId !== undefined &&
        block.spawnedBy !== undefined
      ) {
        reverted.add(`${candidate.id}:wake`);
      }
    }
  }

  return reverted;
}
