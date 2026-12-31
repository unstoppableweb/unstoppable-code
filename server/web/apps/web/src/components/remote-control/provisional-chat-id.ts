const PROVISIONAL_CHAT_ID_PREFIX = 'pending-';

export function provisionalWorktreeChatId(worktreeLocalId: string): string {
  return `${PROVISIONAL_CHAT_ID_PREFIX}${worktreeLocalId}`;
}

export function worktreeLocalIdOfProvisionalChatId(
  chatId: string,
): string | null {
  return chatId.startsWith(PROVISIONAL_CHAT_ID_PREFIX)
    ? chatId.slice(PROVISIONAL_CHAT_ID_PREFIX.length)
    : null;
}
