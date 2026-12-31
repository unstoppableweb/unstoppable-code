import { create } from 'zustand';
import type { ResourceMonitorSnapshot } from '@canopy/desktop-shared/types';
import { extractIpcErrorMessage } from '@/lib/errors';

export const RESOURCE_HISTORY_MS = 120_000;

interface ResourceSample {
  time: number;
  cpuPercent: number;
  memoryRssBytes: number;
}

interface ResourceMonitorState {
  history: readonly ResourceSample[];
  initialized: boolean;
  loading: boolean;
  snapshot: ResourceMonitorSnapshot | null;
  error: string | null;
  initialize: () => Promise<void>;
  dispose: () => void;
}

function nextHistory(
  history: readonly ResourceSample[],
  snapshot: ResourceMonitorSnapshot,
): ResourceSample[] {
  const time = Date.parse(snapshot.sampledAt);
  if (!Number.isFinite(time) || snapshot.error) return [];

  const { cpuPercent, memoryRssBytes } = snapshot;
  const sample = { time, cpuPercent, memoryRssBytes };
  const latest = history[history.length - 1];
  if (!latest || time < latest.time) return [sample];

  const cutoff = time - RESOURCE_HISTORY_MS;
  let first = 0;
  while (first + 1 < history.length && history[first + 1].time <= cutoff) {
    first += 1;
  }
  const end = latest.time === time ? history.length - 1 : history.length;
  const retained = history.slice(first, end);
  retained.push(sample);
  return retained;
}

function applySnapshot(
  snapshot: ResourceMonitorSnapshot,
): (state: ResourceMonitorState) => Partial<ResourceMonitorState> {
  return (state) => ({
    initialized: true,
    loading: false,
    snapshot,
    history: nextHistory(state.history, snapshot),
    error: snapshot.error ?? null,
  });
}

let initializePromise: Promise<void> | null = null;
let unsubscribe: (() => void) | null = null;
let lifecycleVersion = 0;

function disposeResourceMonitorSubscription(): void {
  lifecycleVersion += 1;
  if (unsubscribe) {
    unsubscribe();
    unsubscribe = null;
  }
  initializePromise = null;
}

export const useResourceMonitorStore = create<ResourceMonitorState>(
  (set, get) => ({
    initialized: false,
    loading: true,
    snapshot: null,
    history: [],
    error: null,
    initialize: async (): Promise<void> => {
      if (get().initialized) {
        return;
      }
      if (initializePromise) {
        return initializePromise;
      }

      const version = lifecycleVersion;
      const currentPromise = (async (): Promise<void> => {
        if (!unsubscribe) {
          unsubscribe = window.api.onResourceMonitorSnapshot(
            (snapshot: ResourceMonitorSnapshot): void => {
              if (version !== lifecycleVersion) {
                return;
              }
              set(applySnapshot(snapshot));
            },
          );
        }

        try {
          const snapshot = await window.api.getResourceMonitorSnapshot();
          if (version !== lifecycleVersion || get().initialized) {
            return;
          }
          set(applySnapshot(snapshot));
        } catch (error: unknown) {
          if (version !== lifecycleVersion || get().initialized) {
            return;
          }
          set({
            initialized: true,
            loading: false,
            error: extractIpcErrorMessage(error),
          });
        }
      })();
      initializePromise = currentPromise;

      try {
        await currentPromise;
      } finally {
        if (initializePromise === currentPromise) {
          initializePromise = null;
        }
      }
    },
    dispose: (): void => {
      disposeResourceMonitorSubscription();
      set(() => ({
        initialized: false,
        loading: true,
        snapshot: null,
        history: [],
        error: null,
      }));
    },
  }),
);
