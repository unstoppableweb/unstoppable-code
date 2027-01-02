import type {
  ChatCancelRequest,
  ChatCancelResult,
} from '@canopy/desktop-shared/types';

export async function stopChatTurnExactly(
  request: ChatCancelRequest,
  userMessageId: string,
): Promise<ChatCancelResult | null> {
  const { stopChatForUser } = await import('../ipc/chat');
  return stopChatForUser(request, userMessageId);
}
