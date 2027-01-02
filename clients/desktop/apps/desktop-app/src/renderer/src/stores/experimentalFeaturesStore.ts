import { useEffect } from 'react';
import { create } from 'zustand';
import { EARLY_ACCESS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import {
  ensureLabsExperimentsSubscription,
  isLabsExperimentEnabled,
  useLabsExperimentsStore,
} from './labsExperimentsStore';

interface ExperimentalFeaturesState {
  enabled: boolean;
  hydrated: boolean;
}

export const useExperimentalFeaturesStore = create<ExperimentalFeaturesState>(
  () => ({
    enabled: false,
    hydrated: false,
  }),
);

let unsubscribeLabs: (() => void) | null = null;

function project(): void {
  const labs = useLabsExperimentsStore.getState();
  const current = useExperimentalFeaturesStore.getState();
  const enabled =
    labs.snapshot === null
      ? current.enabled
      : isLabsExperimentEnabled(labs.snapshot, EARLY_ACCESS_EXPERIMENT_ID);
  const hydrated = current.hydrated || labs.hydrated;
  if (current.enabled === enabled && current.hydrated === hydrated) return;
  useExperimentalFeaturesStore.setState({ enabled, hydrated });
}

export function ensureExperimentalFeaturesSubscription(): void {
  if (unsubscribeLabs !== null) return;
  unsubscribeLabs = useLabsExperimentsStore.subscribe(project);
  ensureLabsExperimentsSubscription();
  project();
}

export function whenExperimentalFeaturesHydrated(): Promise<void> {
  ensureExperimentalFeaturesSubscription();
  if (useExperimentalFeaturesStore.getState().hydrated)
    return Promise.resolve();
  return new Promise((resolve) => {
    const unsubscribe = useExperimentalFeaturesStore.subscribe((state) => {
      if (!state.hydrated) return;
      unsubscribe();
      resolve();
    });
  });
}

export function useExperimentalFeaturesEnabled(): boolean {
  const enabled = useExperimentalFeaturesStore((state) => state.enabled);
  useEffect(() => {
    ensureExperimentalFeaturesSubscription();
  }, []);
  return enabled;
}
