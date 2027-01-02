const revisions = new Map<string, number>();

export const chatDraftRevision = (chatId: string): number =>
  revisions.get(chatId) ?? 0;

export function noteChatDraftChanged(chatId: string): void {
  revisions.set(chatId, chatDraftRevision(chatId) + 1);
}
