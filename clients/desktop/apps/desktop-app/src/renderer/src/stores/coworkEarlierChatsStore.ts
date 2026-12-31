import { create } from 'zustand';

export interface CoworkEarlierChat {
  readonly id: string;
  readonly title: string;
  readonly lastMessageAt?: string;
  readonly pinned: boolean;
  readonly done: boolean;
}

export interface CoworkChatListSettings {
  readonly maxEntries: number;
}

interface CoworkChatListSettingsState {
  readonly byWorkspace: Readonly<Record<string, CoworkChatListSettings>>;
  readonly publish: (
    workspaceId: string,
    settings: CoworkChatListSettings,
  ) => void;
}

export const useCoworkChatListSettingsStore =
  create<CoworkChatListSettingsState>()((set, get) => ({
    byWorkspace: {},
    publish: (workspaceId, settings): void => {
      const current = get().byWorkspace[workspaceId];
      if (current !== undefined && current.maxEntries === settings.maxEntries)
        return;
      set((state) => ({
        byWorkspace: { ...state.byWorkspace, [workspaceId]: settings },
      }));
    },
  }));

export function useCoworkChatListSettings(
  workspaceId: string,
): CoworkChatListSettings | undefined {
  return useCoworkChatListSettingsStore(
    (state) => state.byWorkspace[workspaceId],
  );
}
