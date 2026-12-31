import { create } from 'zustand';

interface BotsListFocusState {
  readonly focusBotId: string | null;
  readonly focus: (botId: string | null) => void;
  readonly archiveBotId: string | null;
  readonly requestArchive: (botId: string | null) => void;
  readonly focusRequest: number;
}

export const useBotsListFocusStore = create<BotsListFocusState>((set) => ({
  focusBotId: null,
  focus: (botId): void =>
    set((state) => ({
      focusBotId: botId,
      focusRequest: state.focusRequest + (botId === null ? 0 : 1),
    })),
  archiveBotId: null,
  requestArchive: (botId): void =>
    set((state) => ({
      archiveBotId: botId,
      focusRequest: state.focusRequest + (botId === null ? 0 : 1),
    })),
  focusRequest: 0,
}));
