import { create } from 'zustand';

interface StartingTurnState {
  readonly byChat: Readonly<Record<string, true>>;
  readonly set: (key: string, starting: boolean) => void;
  readonly clear: () => void;
}

export const useWebCoreStartingTurnStore = create<StartingTurnState>((set) => ({
  byChat: {},
  set: (key, starting): void =>
    set((state) => {
      if ((state.byChat[key] === true) === starting) return state;
      const byChat = { ...state.byChat };
      if (starting) byChat[key] = true;
      else delete byChat[key];
      return { byChat };
    }),
  clear: (): void => set({ byChat: {} }),
}));
