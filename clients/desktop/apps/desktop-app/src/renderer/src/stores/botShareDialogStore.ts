import { create } from 'zustand';

interface BotShareDialogState {
  hostCount: number;
  botId: string | null;
  registerHost: () => () => void;
  open: (botId: string) => boolean;
  close: () => void;
}

export const useBotShareDialogStore = create<BotShareDialogState>(
  (set, get) => ({
    hostCount: 0,
    botId: null,
    registerHost: (): (() => void) => {
      set((state) => ({ hostCount: state.hostCount + 1 }));
      return (): void =>
        set((state) => ({ hostCount: Math.max(0, state.hostCount - 1) }));
    },
    open: (botId): boolean => {
      if (get().hostCount === 0) return false;
      set({ botId });
      return true;
    },
    close: (): void => set({ botId: null }),
  }),
);
