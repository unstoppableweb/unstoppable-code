import { useEffect } from 'react';
import { create } from 'zustand';
import { useShallow } from 'zustand/react/shallow';
import type { PreferencesData } from '@canopy/desktop-shared/types';
import { subscribePreferencesUpdated } from '@/lib/preferences-events';

export interface SplitPrGatingPreferences {
  splitPrEnabled: boolean;
  splitPrThresholdLines: number;
}

interface SplitPrPreferencesState extends SplitPrGatingPreferences {
  hasLoaded: boolean;
  load: () => Promise<void>;
}

let loadStarted = false;

export const useSplitPrPreferencesStore = create<SplitPrPreferencesState>(
  (set) => ({
    splitPrEnabled: false,
    splitPrThresholdLines: Number.MAX_SAFE_INTEGER,
    hasLoaded: false,
    load: async (): Promise<void> => {
      if (loadStarted) return;
      loadStarted = true;
      try {
        const prefs: PreferencesData = await window.api.loadPreferences();
        set({
          splitPrEnabled: prefs.splitPrEnabled,
          splitPrThresholdLines: prefs.splitPrThresholdLines,
          hasLoaded: true,
        });
      } catch {
        loadStarted = false;
      }
    },
  }),
);

subscribePreferencesUpdated((prefs) => {
  useSplitPrPreferencesStore.setState({
    splitPrEnabled: prefs.splitPrEnabled,
    splitPrThresholdLines: prefs.splitPrThresholdLines,
    hasLoaded: true,
  });
});

export function useSplitPrGatingPreferences(): SplitPrGatingPreferences {
  const load = useSplitPrPreferencesStore((s) => s.load);
  useEffect(() => {
    void load();
  }, [load]);
  return useSplitPrPreferencesStore(
    useShallow((s) => ({
      splitPrEnabled: s.splitPrEnabled,
      splitPrThresholdLines: s.splitPrThresholdLines,
    })),
  );
}
