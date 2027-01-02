const createdChatIds = new Set<string>();

export function noteChatCreatedInSession(chatId: string): void {
  createdChatIds.add(chatId);
}

export interface ChatCreationInSession {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly confirmation: Promise<boolean>;
}

const creations = new Map<string, ChatCreationInSession>();
const listeners = new Set<(creation: ChatCreationInSession) => void>();

export function noteChatCreationOutcomeInSession(
  creation: ChatCreationInSession,
): void {
  if (!createdChatIds.has(creation.chatId)) return;
  creations.set(creation.chatId, creation);
  listeners.forEach((listener) => listener(creation));
}

export function subscribeChatCreationsInSession(
  listener: (creation: ChatCreationInSession) => void,
): () => void {
  listeners.add(listener);
  creations.forEach(listener);
  return (): void => {
    listeners.delete(listener);
  };
}
