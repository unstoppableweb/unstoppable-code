import { create } from 'zustand';

export interface WebCoreFastModeState {
  readonly byChat: Readonly<Record<string, boolean>>;
}

export const useWebCoreFastModeStore = create<WebCoreFastModeState>(() => ({
  byChat: {},
}));

export function setWebCoreFastMode(chatId: string, on: boolean): void {
  useWebCoreFastModeStore.setState((state) => ({
    byChat: { ...state.byChat, [chatId]: on },
  }));
}
