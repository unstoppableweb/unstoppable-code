import { useEffect, useMemo } from 'react';
import { create } from 'zustand';
import {
  hiddenLabsSidebarKeys,
  LABS_EXPERIMENTS,
  labsOwnedSidebarKeys,
  withRegisteredLabsOwnership,
  type LabsExperimentsSnapshot,
} from '@canopy/desktop-shared/lib/labs-experiments';

export const LABS_EXPERIMENT_SAVE_ERROR =
  'Could not save this setting. Try again.';

interface LabsExperimentsState {
  snapshot: LabsExperimentsSnapshot | null;
  hydrated: boolean;
  pending: Readonly<Record<string, boolean>>;
  errors: Readonly<Record<string, string>>;
}

export const useLabsExperimentsStore = create<LabsExperimentsState>(() => ({
  snapshot: null,
  hydrated: false,
  pending: {},
  errors: {},
}));

let unsubscribeSnapshot: (() => void) | null = null;
let subscriptionGeneration = 0;
let nextSaveToken = 0;
const saveTokens = new Map<string, number>();

function isNewer(
  next: LabsExperimentsSnapshot,
  current: LabsExperimentsSnapshot | null,
): boolean {
  if (current === null) return true;
  if (next.generation !== current.generation)
    return next.generation > current.generation;
  return next.revision > current.revision;
}

export function applyLabsExperimentsSnapshot(
  snapshot: LabsExperimentsSnapshot,
): void {
  const current = useLabsExperimentsStore.getState();
  if (!isNewer(snapshot, current.snapshot)) {
    if (!current.hydrated) useLabsExperimentsStore.setState({ hydrated: true });
    return;
  }
  const scopeChanged =
    current.snapshot !== null &&
    (current.snapshot.generation !== snapshot.generation ||
      current.snapshot.scope !== snapshot.scope);
  if (scopeChanged) saveTokens.clear();
  useLabsExperimentsStore.setState({
    snapshot: withRegisteredLabsOwnership(snapshot),
    hydrated: true,
    ...(scopeChanged ? { pending: {}, errors: {} } : {}),
  });
}

function withoutKey<T>(
  record: Readonly<Record<string, T>>,
  key: string,
): Record<string, T> {
  const next = { ...record };
  delete next[key];
  return next;
}

export function ensureLabsExperimentsSubscription(): void {
  if (unsubscribeSnapshot !== null) return;
  const generation = ++subscriptionGeneration;
  const accept = (snapshot: LabsExperimentsSnapshot): void => {
    if (generation === subscriptionGeneration)
      applyLabsExperimentsSnapshot(snapshot);
  };
  const api = typeof window !== 'undefined' ? window.api : undefined;
  const experiments = api?.experiments;
  if (typeof experiments?.getSnapshot !== 'function') {
    unsubscribeSnapshot = (): void => undefined;
    useLabsExperimentsStore.setState({ hydrated: true });
    return;
  }
  unsubscribeSnapshot = (): void => undefined;
  try {
    if (typeof experiments.onSnapshotChanged === 'function')
      unsubscribeSnapshot = experiments.onSnapshotChanged(accept);
  } catch {
    useLabsExperimentsStore.setState({ hydrated: true });
    return;
  }
  void Promise.resolve()
    .then(() => experiments.getSnapshot())
    .then(accept)
    .catch(() => {
      if (generation === subscriptionGeneration)
        useLabsExperimentsStore.setState({ hydrated: true });
    });
}

export function whenLabsExperimentsHydrated(): Promise<void> {
  ensureLabsExperimentsSubscription();
  if (useLabsExperimentsStore.getState().hydrated) return Promise.resolve();
  return new Promise((resolve) => {
    const unsubscribe = useLabsExperimentsStore.subscribe((state) => {
      if (!state.hydrated) return;
      unsubscribe();
      resolve();
    });
  });
}

export async function setLabsExperimentChoice(
  experimentId: string,
  enabled: boolean,
): Promise<void> {
  const state = useLabsExperimentsStore.getState();
  if (
    !state.snapshot?.ready ||
    Object.prototype.hasOwnProperty.call(state.pending, experimentId)
  )
    return;
  const experiments = window.api?.experiments;
  const token = ++nextSaveToken;
  saveTokens.set(experimentId, token);
  useLabsExperimentsStore.setState({
    pending: { ...state.pending, [experimentId]: enabled },
    errors: withoutKey(state.errors, experimentId),
  });
  const current = (): boolean => saveTokens.get(experimentId) === token;
  try {
    if (typeof experiments?.setChoice !== 'function')
      throw new Error('Experiments are unavailable.');
    const snapshot = await experiments.setChoice({ experimentId, enabled });
    if (!current()) return;
    saveTokens.delete(experimentId);
    applyLabsExperimentsSnapshot(snapshot);
    useLabsExperimentsStore.setState((latest) => ({
      pending: withoutKey(latest.pending, experimentId),
    }));
  } catch {
    if (!current()) return;
    saveTokens.delete(experimentId);
    useLabsExperimentsStore.setState((latest) => ({
      pending: withoutKey(latest.pending, experimentId),
      errors: { ...latest.errors, [experimentId]: LABS_EXPERIMENT_SAVE_ERROR },
    }));
  }
}

export function isLabsExperimentEnabled(
  snapshot: LabsExperimentsSnapshot | null,
  experimentId: string,
): boolean {
  if (!snapshot?.ready) return false;
  return (
    snapshot.experiments.find((entry) => entry.id === experimentId)?.enabled ===
    true
  );
}

export function isLabsExperimentKnownOff(
  snapshot: LabsExperimentsSnapshot | null,
  experimentId: string,
): boolean {
  return (
    snapshot?.ready === true && !isLabsExperimentEnabled(snapshot, experimentId)
  );
}

export function useLabsExperimentEnabled(experimentId: string): boolean {
  const enabled = useLabsExperimentsStore((state) =>
    isLabsExperimentEnabled(state.snapshot, experimentId),
  );
  useEffect(() => {
    ensureLabsExperimentsSubscription();
  }, []);
  return enabled;
}

export function useLabsExperimentKnownOff(experimentId: string): boolean {
  const knownOff = useLabsExperimentsStore((state) =>
    isLabsExperimentKnownOff(state.snapshot, experimentId),
  );
  useEffect(() => {
    ensureLabsExperimentsSubscription();
  }, []);
  return knownOff;
}

export function useLabsHiddenSidebarKeys(): readonly string[] {
  useEffect(() => {
    ensureLabsExperimentsSubscription();
  }, []);
  const key = useLabsExperimentsStore((state) =>
    hiddenLabsSidebarKeys(
      state.snapshot,
      state.snapshot?.experiments ?? LABS_EXPERIMENTS,
    ).join('|'),
  );
  return useMemo(() => (key ? key.split('|') : []), [key]);
}

export function useLabsOwnedSidebarKeys(): readonly string[] {
  useEffect(() => {
    ensureLabsExperimentsSubscription();
  }, []);
  const key = useLabsExperimentsStore((state) =>
    labsOwnedSidebarKeys(state.snapshot?.experiments ?? LABS_EXPERIMENTS).join(
      '|',
    ),
  );
  return useMemo(() => (key ? key.split('|') : []), [key]);
}

export function getLabsFeatureEnabled(id: string): boolean {
  return isLabsExperimentEnabled(
    useLabsExperimentsStore.getState().snapshot,
    id,
  );
}

export function subscribeLabsFeature(
  id: string,
  listener: (enabled: boolean, previous: boolean) => void,
): () => void {
  ensureLabsExperimentsSubscription();
  return useLabsExperimentsStore.subscribe((state, previous) => {
    const enabled = isLabsExperimentEnabled(state.snapshot, id);
    const wasEnabled = isLabsExperimentEnabled(previous.snapshot, id);
    if (enabled !== wasEnabled) listener(enabled, wasEnabled);
  });
}
