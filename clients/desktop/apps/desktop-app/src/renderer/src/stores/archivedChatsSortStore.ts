import { create } from 'zustand';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  DEFAULT_ARCHIVED_CHAT_SORT,
  isArchivedChatSort,
  type ArchivedChatSort,
} from '@canopy/ui-shared/lib';

export const ARCHIVED_CHATS_SORT_STORAGE_KEY = 'canopy.archivedChats.sort';

function readSort(): ArchivedChatSort {
  try {
    const raw = window.localStorage.getItem(ARCHIVED_CHATS_SORT_STORAGE_KEY);
    return isArchivedChatSort(raw) ? raw : DEFAULT_ARCHIVED_CHAT_SORT;
  } catch (error) {
    reportClientAppError(error);
    return DEFAULT_ARCHIVED_CHAT_SORT;
  }
}

function writeSort(sort: ArchivedChatSort): void {
  try {
    window.localStorage.setItem(ARCHIVED_CHATS_SORT_STORAGE_KEY, sort);
  } catch (error) {
    reportClientAppError(error);
  }
}

interface ArchivedChatsSortState {
  readonly sort: ArchivedChatSort;
  readonly setSort: (sort: ArchivedChatSort) => void;
}

export const useArchivedChatsSortStore = create<ArchivedChatsSortState>(
  (set) => ({
    sort: readSort(),
    setSort: (sort): void => {
      writeSort(sort);
      set({ sort });
    },
  }),
);
