import { useEffect, useState } from 'react';
import { useChatStore } from '@canopy/app-state';
import type { CloudChatThread } from '@canopy/app-state/core-cowork';
import { useWebCoreCloudChatThread } from '@/components/chat/web-core-cloud-chat-thread';
import { useWorktreeFilesShown } from './panels/worktree-files-shown';

/**
 * A cloud chat pane's web core thread, live while the pane shows. A hidden
 * pane stays bound and live while its turn runs and its worktree's Explorer is
 * shown, so the Explorer still gets the turn's files signal (CAN-9502); idle
 * hidden chats, and hidden chats with no Explorer shown, stay unbound.
 *
 * A cloud chat's summary carries no `turnActive`: its running turn is the
 * chat store's thread, which the send raises and the turn's terminal timer
 * lowers.
 * A connection drop closes every thread and hands its status back to the
 * host's idle; the turn it saw run stays marked interrupted, so a hidden pane
 * rebinds after the reconnect and the next thread settles it (CAN-10266).
 * shortcut: a turn started elsewhere while this pane is hidden isn't seen;
 * the Explorer catches up at turn end, as before.
 */
export function useCloudChatLive(
  chatId: string,
  paneVisible: boolean,
  worktree: {
    readonly workspaceLocalId: string | undefined;
    readonly worktreeLocalId: string | undefined;
  },
): CloudChatThread | null {
  const filesShown = useWorktreeFilesShown(
    worktree.workspaceLocalId,
    worktree.worktreeLocalId,
  );
  // A retryable read failure sets the status to 'error' but keeps the turn
  // active, so the turn's own flag counts as running too, as does a turn a
  // reconnect interrupted.
  const running = useChatStore((state) => {
    const thread = state.threads[chatId];
    return (
      thread?.turnActive === true ||
      thread?.status === 'streaming' ||
      thread?.turnInterrupted === true
    );
  });
  // A chat the web core refused as not found keeps its turn flag but never
  // progresses again: it no longer holds a hidden pane. The refusal is keyed
  // to the scope it was bound under, so a chat that rebinds under its
  // promoted task root in the same panel holds again.
  const scope = [
    chatId,
    worktree.workspaceLocalId,
    worktree.worktreeLocalId,
  ].join('\n');
  const [goneScope, setGoneScope] = useState<string | null>(null);
  const live = paneVisible || (running && goneScope !== scope && filesShown);
  // Switching from the chat to its Explorer hides the pane a render before
  // the Explorer reports itself shown, so the chat stays bound one task past
  // `live`: that switch keeps both the thread's pin and its stream, and a
  // real hide releases them a task later. Unmounting releases at once.
  const [held, setHeld] = useState(live);
  if (live && !held) setHeld(true);
  const bound = live || held;
  useEffect(() => {
    if (live || !held) return;
    const timer = setTimeout(() => setHeld(false), 0);
    return (): void => clearTimeout(timer);
  }, [live, held]);
  const thread = useWebCoreCloudChatThread(chatId, bound);
  useEffect(
    () => thread?.subscribeNotFound(() => setGoneScope(scope)),
    [thread, scope],
  );
  useEffect(() => {
    if (thread === null || !bound) return;
    thread.setLive(true);
    return (): void => thread.setLive(false);
  }, [thread, bound]);
  return thread;
}
