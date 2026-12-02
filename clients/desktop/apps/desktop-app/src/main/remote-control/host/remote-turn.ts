import { isTerminalRemotePending } from './terminal-input-origin';

/**
 * Whether a chat's running turn is another computer's, so it may not use
 * this computer's host-only actions (CAN-8335). The turn's own inputs decide,
 * from the saved transcript (`ChatStateService.turnHasRemoteInput`), so a
 * later send from this computer never makes a remote turn read local, and a
 * restart keeps the answer. A Claude terminal's prompt is decided as the
 * terminal submits it, from who wrote its input; a remote decision that
 * failed to commit still reads remote. A failed read refuses.
 */
export async function isRemoteTurn(chat: {
  projectId: string;
  worktreeId: string;
  chatId: string;
}): Promise<boolean> {
  if (isTerminalRemotePending(chat.chatId)) return true;
  try {
    const { getChatStateService } =
      await import('../../services/chat-state-service');
    return await getChatStateService().turnHasRemoteInput(chat);
  } catch {
    return true;
  }
}
