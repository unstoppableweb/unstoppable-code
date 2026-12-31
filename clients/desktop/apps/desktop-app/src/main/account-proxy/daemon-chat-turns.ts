import { validateId } from '@canopy/core-runtime/node/identifiers';
import { buildChatSessionKey } from '@canopy/core-runtime/node/agent/session';

export function turnChatSessionKey({
  workspaceId,
  worktreeId,
  chatId,
}: {
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}): string {
  validateId(workspaceId, 'workspaceId');
  validateId(worktreeId, 'worktreeId');
  validateId(chatId, 'chatId');
  return buildChatSessionKey(workspaceId, worktreeId, chatId);
}

interface HeldTurn {
  readonly chatKey: string;
}

const held = new Set<HeldTurn>();
const unknown = new Set<string>();
const listeners = new Set<() => void>();

function changed(): void {
  for (const listener of Array.from(listeners)) listener();
}

export function daemonChatTurnActive(chatKey: string): boolean {
  return (
    unknown.has(chatKey) ||
    Array.from(held).some((turn) => turn.chatKey === chatKey)
  );
}

export function holdDaemonChatTurn(chatKey: string): () => void {
  const turn: HeldTurn = { chatKey };
  held.add(turn);
  return () => {
    if (held.delete(turn)) changed();
  };
}

export function daemonChatTurnsUnknown(): void {
  for (const { chatKey } of Array.from(held)) unknown.add(chatKey);
  held.clear();
}

export function daemonChatTurnsKnown(): void {
  if (unknown.size === 0) return;
  unknown.clear();
  changed();
}

export function subscribeDaemonChatTurns(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function daemonChatTurnsOver(
  chatKey: string,
  limitMs: number,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted || !daemonChatTurnActive(chatKey))
    return Promise.resolve();
  return new Promise((resolve) => {
    const finish = (): void => {
      clearTimeout(timer);
      unsubscribe();
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, limitMs);
    const unsubscribe = subscribeDaemonChatTurns(() => {
      if (!daemonChatTurnActive(chatKey)) finish();
    });
    signal.addEventListener('abort', finish, { once: true });
  });
}
