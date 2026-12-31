export interface HomeTaskSendEvent {
  kind: 'chat' | 'pipeline';
  chatId?: string;
  acceptedTurn?: boolean;
  worktreeChat?: boolean;
}

type HomeTaskSendListener = (event: HomeTaskSendEvent) => void;

const listeners = new Set<HomeTaskSendListener>();

export function subscribeHomeTaskSends(
  listener: HomeTaskSendListener,
): () => void {
  listeners.add(listener);
  return (): void => {
    listeners.delete(listener);
  };
}

export function notifyHomeTaskSent(event: HomeTaskSendEvent): void {
  for (const listener of Array.from(listeners)) {
    listener(event);
  }
}

const acceptedWorktreeTurnListeners = new Set<() => void>();

export function subscribeAcceptedWorktreeTurns(
  listener: () => void,
): () => void {
  acceptedWorktreeTurnListeners.add(listener);
  return (): void => {
    acceptedWorktreeTurnListeners.delete(listener);
  };
}

export function notifyAcceptedWorktreeTurn(
  options: { readonly retry?: boolean } = {},
): void {
  if (options.retry) return;
  for (const listener of Array.from(acceptedWorktreeTurnListeners)) listener();
}
