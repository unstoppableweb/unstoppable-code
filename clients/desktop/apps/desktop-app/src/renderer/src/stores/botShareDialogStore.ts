import { create } from 'zustand';

/**
 * The Bot whose Share dialog is open (CAN-9525). The row menu and the
 * `sharing.open_dialog` agent action ask here; the mounted
 * `BotShareDialogHost` renders the dialog. Opening only shows the dialog:
 * nothing is shared until the person confirms in it.
 */
interface BotShareDialogState {
  /** Mounted hosts; an agent's request is refused while there is none. */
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
