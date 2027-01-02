import { useEffect } from 'react';
import { useChatStore } from '@/stores/chatStore';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';

export function useStandaloneChatEventSubscriptions(): void {
  useEffect(() => {
    const unsubscribe = window.api.standaloneChat.onMetaUpdated((event) => {
      const standaloneStore = useStandaloneChatStore.getState();
      if (standaloneStore.activeChatProjectId === event.projectId) {
        void standaloneStore.refreshWorkEntries(event.projectId);
      } else {
        void standaloneStore.loadSidebarProjectEntries(event.projectId);
      }

      if (event.chatId) {
        void useChatStore
          .getState()
          .syncPersistedTabModel(event.projectId, event.chatId);
      }
    });

    return unsubscribe;
  }, []);
}
