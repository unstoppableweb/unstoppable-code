import { useEffect } from 'react';
import type { RunCommentsUpdatedEvent } from '@canopy/desktop-shared/types';
import { maybeFireOsNotification } from '@/lib/osNotifications';
import { useChatStore } from '@/stores/chatStore';
import { openRunComments } from '@/stores/runCommentsStore';

export function useRunCommentUpdates(): void {
  useEffect(() => {
    const api = window.api?.runs;
    if (!api?.onCommentsUpdated) {
      return;
    }
    return api.onCommentsUpdated((event: RunCommentsUpdatedEvent): void => {
      const { projectId, worktreeId, chatId } = event;
      const store = useChatStore.getState();
      const tab = store.worktreeChats[`${projectId}/${worktreeId}`]?.tabs.find(
        (t) => t.id === chatId,
      );
      const sharedRun = tab && tab.kind !== 'file' ? tab.sharedRun : undefined;
      if (!tab || !sharedRun) {
        return;
      }
      const chatTitle = tab.title;

      void store.setSharedRun(projectId, worktreeId, chatId, {
        ...sharedRun,
        commentRevision: event.commentRevision,
        unreadCommentCount: event.unreadCommentCount,
      });

      if (event.ownCommentsOnly || event.unreadCommentCount <= 0) {
        return;
      }

      const count = event.unreadCommentCount;
      maybeFireOsNotification({
        category: 'Run Comment',
        title: 'New comment on your shared run',
        body:
          count === 1
            ? `1 new comment on “${chatTitle}”`
            : `${count} new comments on “${chatTitle}”`,
        projectId,
        worktreeId,
        chatId,
        onClick: (): void => {
          openRunComments({ projectId, worktreeId, chatId, title: chatTitle });
        },
      });
    });
  }, []);
}
