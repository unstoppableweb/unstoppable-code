// The id a worktree's chat panel uses before the worktree has a chat: its
// composer, queue and first send are keyed by it until a real chat exists.
// Hosts that render per-chat notices read the worktree back off it, so a
// chat-less worktree still gets its notices (REG-3022 C7).

const PROVISIONAL_CHAT_ID_PREFIX = 'pending-';

/** The provisional chat id of a worktree that has no chat yet. */
export function provisionalWorktreeChatId(worktreeLocalId: string): string {
  return `${PROVISIONAL_CHAT_ID_PREFIX}${worktreeLocalId}`;
}

/** The worktree a provisional chat id names, or null for a real chat id. */
export function worktreeLocalIdOfProvisionalChatId(
  chatId: string,
): string | null {
  return chatId.startsWith(PROVISIONAL_CHAT_ID_PREFIX)
    ? chatId.slice(PROVISIONAL_CHAT_ID_PREFIX.length)
    : null;
}
