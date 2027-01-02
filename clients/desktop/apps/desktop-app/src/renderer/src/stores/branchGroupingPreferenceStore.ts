import { create } from 'zustand';

interface BranchGroupingPreferenceState {
  enabled: boolean;
  loadEnabled: () => Promise<void>;
  setEnabled: (enabled: boolean) => void;
}

export const useBranchGroupingPreferenceStore =
  create<BranchGroupingPreferenceState>((set) => ({
    enabled: true,

    loadEnabled: async (): Promise<void> => {
      try {
        const prefs = await window.api.loadPreferences();
        set({ enabled: prefs.groupChildBranchesWithBase ?? true });
      } catch {}
    },

    setEnabled: (enabled: boolean): void => {
      set({ enabled });
    },
  }));
