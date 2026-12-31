import { create } from 'zustand';
import type {
  NavigationMode,
  PreferencesData,
} from '@canopy/desktop-shared/types';

interface NavigationModeState {
  mode: NavigationMode;
  hydrated: boolean;
  hydrate: (preferences?: PreferencesData) => Promise<boolean>;
  setMode: (mode: NavigationMode) => Promise<void>;
}

let preferencesSyncSubscribed = false;
let hydrationPromise: Promise<boolean> | null = null;
let canonicalReadVersion = 0;
let mutationGeneration = 0;
let lastConfirmedMode: NavigationMode = 'code';

function applyCanonicalRead(
  set: (partial: Partial<NavigationModeState>) => void,
): void {
  if (typeof window.api?.loadPreferences !== 'function') return;
  const version = ++canonicalReadVersion;
  void Promise.resolve()
    .then(() => window.api.loadPreferences())
    .then((current) => {
      if (version !== canonicalReadVersion) return;
      lastConfirmedMode = current.navigationMode;
      set({ mode: current.navigationMode, hydrated: true });
    })
    .catch(() => {});
}

function ensurePreferencesSyncSubscription(
  set: (partial: Partial<NavigationModeState>) => void,
): void {
  if (
    preferencesSyncSubscribed ||
    typeof window.api?.onPreferencesSynced !== 'function'
  ) {
    return;
  }
  preferencesSyncSubscribed = true;
  window.api.onPreferencesSynced(() => {
    applyCanonicalRead(set);
  });
}

export const useNavigationModeStore = create<NavigationModeState>(
  (set, get) => ({
    mode: 'code',
    hydrated: false,
    hydrate: (preferences?: PreferencesData): Promise<boolean> => {
      ensurePreferencesSyncSubscription(set);
      if (preferences) {
        lastConfirmedMode = preferences.navigationMode;
        set({ mode: preferences.navigationMode, hydrated: true });
        return Promise.resolve(true);
      }
      if (get().hydrated) return Promise.resolve(true);
      if (hydrationPromise) return hydrationPromise;
      if (typeof window.api?.loadPreferences !== 'function') {
        return Promise.resolve(false);
      }
      const version = ++canonicalReadVersion;
      hydrationPromise = window.api
        .loadPreferences()
        .then((loaded) => {
          if (version === canonicalReadVersion) {
            lastConfirmedMode = loaded.navigationMode;
            set({ mode: loaded.navigationMode, hydrated: true });
          }
          return true;
        })
        .catch(() => false)
        .finally(() => {
          hydrationPromise = null;
        });
      return hydrationPromise;
    },
    setMode: async (mode: NavigationMode): Promise<void> => {
      ensurePreferencesSyncSubscription(set);
      if (get().mode === mode && get().hydrated) return;
      canonicalReadVersion += 1;
      const generation = ++mutationGeneration;
      set({ mode, hydrated: true });
      try {
        await window.api.savePreferences({ navigationMode: mode });
        if (generation === mutationGeneration) lastConfirmedMode = mode;
      } catch (error) {
        if (generation === mutationGeneration) {
          set({ mode: lastConfirmedMode });
        }
        applyCanonicalRead(set);
        throw error;
      }
    },
  }),
);

export function useNavigationMode(): NavigationMode {
  return useNavigationModeStore((state) => state.mode);
}
