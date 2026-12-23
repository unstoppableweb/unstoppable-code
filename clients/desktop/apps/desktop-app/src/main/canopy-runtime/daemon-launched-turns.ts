/**
 * CAN-9909: the chat turns this app launched on the core daemon, one per
 * chat (the daemon admits one accepted attempt per chat), with the model
 * the launch intent named. A delegated child is routed to the daemon only
 * when its parent is the chat's daemon-launched turn on that same model, as
 * the daemon's subagent admission requires; every other child stays on its
 * runner's existing path. Memory only: after a restart no parent is known,
 * so children route to their existing path.
 */
const MAX_CHATS = 512;

interface LaunchedTurn {
  readonly messageId: string;
  readonly selectedModelId: string | null;
}

const launched = new Map<string, LaunchedTurn>();

interface ChatScope {
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

const keyOf = ({ workspaceId, worktreeId, chatId }: ChatScope): string =>
  JSON.stringify([workspaceId, worktreeId, chatId]);

export function recordDaemonLaunchedTurn(
  scope: ChatScope,
  turn: LaunchedTurn,
): void {
  const key = keyOf(scope);
  launched.delete(key);
  launched.set(key, turn);
  while (launched.size > MAX_CHATS) {
    const [oldest] = launched.keys();
    if (oldest === undefined) break;
    launched.delete(oldest);
  }
}

/** The launch model of this chat's daemon turn for this message; undefined when it was not one. */
export function daemonLaunchedTurnModel(
  scope: ChatScope,
  messageId: string,
): string | null | undefined {
  const turn = launched.get(keyOf(scope));
  return turn?.messageId === messageId ? turn.selectedModelId : undefined;
}

/** Test seam: forget every launched turn. */
export function resetDaemonLaunchedTurns(): void {
  launched.clear();
}
