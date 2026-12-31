import { create } from 'zustand';
import type {
  ChatTabPluginSelections,
  PreferencesLoadResult,
} from '@canopy/desktop-shared/types';
import { emptyPluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';

interface GlobalPluginDefaultsState {
  selections: ChatTabPluginSelections;
  hydrated: boolean;
  loadInFlight: boolean;
  hydrate: (preferences?: PreferencesLoadResult) => Promise<boolean>;
}

let preferencesSyncSubscribed = false;
let hydrationPromise: Promise<boolean> | null = null;

function heldSelections(
  current: GlobalPluginDefaultsState,
  preferences: PreferencesLoadResult,
): ChatTabPluginSelections {
  const selections =
    preferences.globalPluginSelections ?? emptyPluginSelections();
  return current.hydrated &&
    JSON.stringify(current.selections) === JSON.stringify(selections)
    ? current.selections
    : selections;
}

export const useGlobalPluginDefaultsStore = create<GlobalPluginDefaultsState>(
  (set, get) => {
    const acceptPreferences = (preferences: PreferencesLoadResult): boolean => {
      if (preferences.__error || preferences.__preferencesUnconfirmed) {
        set({ hydrated: false });
        return false;
      }
      set({
        selections: heldSelections(get(), preferences),
        hydrated: true,
      });
      return true;
    };
    return {
      selections: emptyPluginSelections(),
      hydrated: false,
      loadInFlight: false,
      hydrate: (preferences?: PreferencesLoadResult): Promise<boolean> => {
        if (
          !preferencesSyncSubscribed &&
          typeof window.api?.onPreferencesSynced === 'function'
        ) {
          preferencesSyncSubscribed = true;
          window.api.onPreferencesSynced((preferences) => {
            acceptPreferences(preferences);
          });
        }
        if (preferences) return Promise.resolve(acceptPreferences(preferences));
        if (get().hydrated) return Promise.resolve(true);
        if (hydrationPromise) return hydrationPromise;
        if (typeof window.api?.loadPreferences !== 'function') {
          return Promise.resolve(false);
        }
        set({ loadInFlight: true });
        hydrationPromise = window.api
          .loadPreferences()
          .then(acceptPreferences)
          .catch(() => {
            return false;
          })
          .finally(() => {
            hydrationPromise = null;
            set({ loadInFlight: false });
          });
        return hydrationPromise;
      },
    };
  },
);
