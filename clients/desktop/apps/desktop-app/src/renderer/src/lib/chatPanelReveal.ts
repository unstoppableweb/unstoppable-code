export interface ChatPanelRevealTarget {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

type Listener = (target: ChatPanelRevealTarget) => void;

const listeners = new Set<Listener>();

const PENDING_REVEAL_TTL_MS = 5_000;
let pendingReveal: (ChatPanelRevealTarget & { at: number }) | null = null;

export function requestChatPanelReveal(
  projectId: string,
  worktreeId: string,
  chatId: string,
): void {
  pendingReveal = { projectId, worktreeId, chatId, at: Date.now() };
  listeners.forEach((listener) => {
    listener({ projectId, worktreeId, chatId });
  });
}

export function subscribeChatPanelReveal(listener: Listener): () => void {
  listeners.add(listener);
  return (): void => {
    listeners.delete(listener);
  };
}

export function consumeChatPanelReveal(target: ChatPanelRevealTarget): boolean {
  if (
    pendingReveal !== null &&
    Date.now() - pendingReveal.at > PENDING_REVEAL_TTL_MS
  )
    pendingReveal = null;
  if (
    pendingReveal?.projectId !== target.projectId ||
    pendingReveal.worktreeId !== target.worktreeId ||
    pendingReveal.chatId !== target.chatId
  )
    return false;
  pendingReveal = null;
  return true;
}
