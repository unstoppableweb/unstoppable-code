import { useEffect, useState } from 'react';
import { useChatStore } from '@canopy/app-state';
import type { CloudChatThread } from '@canopy/app-state/core-cowork';
import { useWebCoreCloudChatThread } from '@/components/chat/web-core-cloud-chat-thread';
import { useWorktreeFilesShown } from './panels/worktree-files-shown';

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
  const running = useChatStore((state) => {
    const thread = state.threads[chatId];
    return (
      thread?.turnActive === true ||
      thread?.status === 'streaming' ||
      thread?.turnInterrupted === true
    );
  });
  const scope = [
    chatId,
    worktree.workspaceLocalId,
    worktree.worktreeLocalId,
  ].join('\n');
  const [goneScope, setGoneScope] = useState<string | null>(null);
  const live = paneVisible || (running && goneScope !== scope && filesShown);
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
