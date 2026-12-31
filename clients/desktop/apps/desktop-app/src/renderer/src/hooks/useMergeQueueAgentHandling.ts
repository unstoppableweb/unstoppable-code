import { useEffect } from 'react';
import { create } from 'zustand';
import type { PreferencesData } from '@canopy/desktop-shared/types';
import {
  DEFAULT_MERGE_QUEUE_AGENT_HANDLING,
  isMergeQueueAgentHandling,
  type MergeQueueAgentHandling,
} from '@canopy/desktop-shared/types/github';
import { subscribePreferencesUpdated } from '@/lib/preferences-events';

interface MergeQueueAgentHandlingState {
  handling: MergeQueueAgentHandling;
  load: () => Promise<void>;
}

let loadStarted = false;

function handlingFrom(prefs: PreferencesData): MergeQueueAgentHandling {
  return isMergeQueueAgentHandling(prefs.mergeQueueAgentHandling)
    ? prefs.mergeQueueAgentHandling
    : DEFAULT_MERGE_QUEUE_AGENT_HANDLING;
}

export const useMergeQueueAgentHandlingStore =
  create<MergeQueueAgentHandlingState>((set) => ({
    handling: DEFAULT_MERGE_QUEUE_AGENT_HANDLING,
    load: async (): Promise<void> => {
      if (loadStarted) return;
      loadStarted = true;
      try {
        const prefs: PreferencesData = await window.api.loadPreferences();
        set({ handling: handlingFrom(prefs) });
      } catch {
        loadStarted = false;
      }
    },
  }));

subscribePreferencesUpdated((prefs) => {
  useMergeQueueAgentHandlingStore.setState({ handling: handlingFrom(prefs) });
});

export function useMergeQueueAgentHandling(): MergeQueueAgentHandling {
  const load = useMergeQueueAgentHandlingStore((state) => state.load);
  useEffect(() => {
    void load();
  }, [load]);
  return useMergeQueueAgentHandlingStore((state) => state.handling);
}
