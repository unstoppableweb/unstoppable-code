import { create } from 'zustand';

/** A chat the sidebar's list cap leaves off, listed on the More page. */
export interface CoworkEarlierChat {
  readonly id: string;
  readonly title: string;
  /** ISO time of the last message, for the row's date. */
  readonly lastMessageAt?: string;
  /** Pinned to the top of its project; its menu then offers Unpin. */
  readonly pinned: boolean;
  /** Marked done; its menu then offers Mark active. */
  readonly done: boolean;
}

/** The cap a chat project's sidebar list applies. */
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

/**
 * The sidebar caps a chat project's list and sends the rest to its More page,
 * the same page as its archived and deleted chats, so one More row covers
 * both. The sidebar row publishes its cap; the More page builds the same
 * list from the stores (entries, the project's sort mode, groups) with
 * `useCoworkChatList` and lists what the cap leaves off as Earlier chats. It
 * reads neither the row's result nor a copy of its sort mode, so it stays
 * right while the row is unmounted, a rolled-back sort change included.
 */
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
