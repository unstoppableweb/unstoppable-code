import { create } from 'zustand';
import { useAppAdvisorWatchersStore } from './appAdvisorWatchersStore';

export interface WatcherModalTarget {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

interface WatcherModalStore {
  target: WatcherModalTarget | null;
  open: (target: WatcherModalTarget) => void;
  close: () => void;
}

export const useWatcherModalStore = create<WatcherModalStore>((set, get) => ({
  target: null,
  open: (target): void => {
    const current = get().target;
    const watchersStore = useAppAdvisorWatchersStore.getState();
    if (
      current &&
      (current.projectId !== target.projectId ||
        current.worktreeId !== target.worktreeId ||
        current.chatId !== target.chatId)
    ) {
      watchersStore.releaseChatFiring({ scope: 'worktree', ...current });
    }
    watchersStore.holdChatFiring({ scope: 'worktree', ...target });
    set({ target });
  },
  close: (): void => {
    const current = get().target;
    if (current) {
      useAppAdvisorWatchersStore
        .getState()
        .releaseChatFiring({ scope: 'worktree', ...current });
    }
    set({ target: null });
  },
}));
