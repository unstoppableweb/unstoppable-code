import { create } from 'zustand';

export interface PendingUnsavedFileClose {
  tabId: string;
  fileKey: string;
  projectId: string;
  worktreeId: string;
  title: string;
  filePath: string;
}

interface FileTabUiState {
  autoSaveEnabled: boolean;
  preferencesLoaded: boolean;
  preferencesLoading: boolean;
  pendingUnsavedClose: PendingUnsavedFileClose | null;
  fileTreeVisibleByTabId: Record<string, boolean>;
  fileTreeModeByTabId: Record<string, 'file' | 'diff'>;
  fileTreeListViewByTabId: Record<string, boolean>;
  setFileTreeListView: (tabId: string, listView: boolean) => void;
  initializeFileTreeMode: (tabId: string, mode: 'file' | 'diff') => void;
  setFileTreeMode: (tabId: string, mode: 'file' | 'diff') => void;
  fileTreeDirectoryPathByTabId: Record<string, string>;
  fileTreeRevealedPathByTabId: Record<string, string>;
  loadPreferences: () => Promise<void>;
  setAutoSaveEnabled: (enabled: boolean) => void;
  requestUnsavedClose: (request: PendingUnsavedFileClose) => void;
  clearPendingUnsavedClose: () => void;
  setFileTreeVisible: (tabId: string, visible: boolean) => void;
  openDirectoryInFileTree: (tabId: string, directoryPath: string) => void;
  markFileTreeRevealed: (tabId: string, filePath: string) => void;
}

export function resolveFileTreeVisible(
  overrides: Record<string, boolean>,
  tabId: string,
  tabIsEmpty: boolean,
): boolean {
  return overrides[tabId] ?? tabIsEmpty;
}

export const useFileTabUiStore = create<FileTabUiState>((set, get) => ({
  autoSaveEnabled: false,
  preferencesLoaded: false,
  preferencesLoading: false,
  pendingUnsavedClose: null,
  fileTreeVisibleByTabId: {},
  fileTreeModeByTabId: {},
  fileTreeListViewByTabId: {},
  setFileTreeListView: (tabId, listView): void => {
    set((state) => ({
      fileTreeListViewByTabId: {
        ...state.fileTreeListViewByTabId,
        [tabId]: listView,
      },
    }));
  },
  initializeFileTreeMode: (tabId, mode): void => {
    if (get().fileTreeModeByTabId[tabId] === undefined)
      get().setFileTreeMode(tabId, mode);
  },
  setFileTreeMode: (tabId, mode): void => {
    set((state) =>
      state.fileTreeModeByTabId[tabId] === mode
        ? state
        : {
            fileTreeModeByTabId: {
              ...state.fileTreeModeByTabId,
              [tabId]: mode,
            },
          },
    );
  },
  fileTreeDirectoryPathByTabId: {},
  fileTreeRevealedPathByTabId: {},

  loadPreferences: async (): Promise<void> => {
    if (get().preferencesLoaded || get().preferencesLoading) return;
    set({ preferencesLoading: true });
    const beforeHydration = get().autoSaveEnabled;
    try {
      const prefs = await window.api.loadPreferences();
      set(
        get().autoSaveEnabled === beforeHydration
          ? {
              autoSaveEnabled: !!prefs.fileAutoSave,
              preferencesLoaded: true,
              preferencesLoading: false,
            }
          : { preferencesLoaded: true, preferencesLoading: false },
      );
    } catch {
      set({ preferencesLoaded: true, preferencesLoading: false });
    }
  },

  setAutoSaveEnabled: (enabled: boolean): void => {
    if (enabled === get().autoSaveEnabled) return;
    set({ autoSaveEnabled: enabled });
  },

  requestUnsavedClose: (request: PendingUnsavedFileClose): void => {
    set({ pendingUnsavedClose: request });
  },

  clearPendingUnsavedClose: (): void => {
    set({ pendingUnsavedClose: null });
  },

  setFileTreeVisible: (tabId: string, visible: boolean): void => {
    set((state) =>
      state.fileTreeVisibleByTabId[tabId] === visible
        ? state
        : {
            fileTreeVisibleByTabId: {
              ...state.fileTreeVisibleByTabId,
              [tabId]: visible,
            },
          },
    );
  },

  openDirectoryInFileTree: (tabId: string, directoryPath: string): void => {
    set((state) => ({
      fileTreeVisibleByTabId: {
        ...state.fileTreeVisibleByTabId,
        [tabId]: true,
      },
      fileTreeDirectoryPathByTabId: {
        ...state.fileTreeDirectoryPathByTabId,
        [tabId]: directoryPath,
      },
    }));
  },

  markFileTreeRevealed: (tabId: string, filePath: string): void => {
    set((state) =>
      state.fileTreeRevealedPathByTabId[tabId] === filePath
        ? state
        : {
            fileTreeRevealedPathByTabId: {
              ...state.fileTreeRevealedPathByTabId,
              [tabId]: filePath,
            },
          },
    );
  },
}));
