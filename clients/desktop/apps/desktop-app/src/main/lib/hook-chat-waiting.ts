import {
  daemonHostsChatWork,
  readSavedHookChats,
} from '../canopy-runtime/daemon-chat-work';

interface HookChatWorktree {
  readonly projectId: string;
  readonly worktreeId: string;
}

interface WaitingHookChatQueue {
  readonly waiting: () => readonly HookChatWorktree[];
  readonly tookOver: (operationId: string) => boolean;
}

let queue: WaitingHookChatQueue | undefined;

export function registerWaitingHookChats(next: WaitingHookChatQueue): void {
  queue = next;
}

export async function hasWaitingHookChat({
  projectId,
  worktreeId,
}: HookChatWorktree): Promise<boolean> {
  const here = (chat: HookChatWorktree): boolean =>
    chat.projectId === projectId && chat.worktreeId === worktreeId;
  if (!daemonHostsChatWork()) return false;
  const left = (await readSavedHookChats()).filter(
    ({ operationId }) => queue?.tookOver(operationId) !== true,
  );
  return left.some(here) || queue?.waiting().some(here) === true;
}
