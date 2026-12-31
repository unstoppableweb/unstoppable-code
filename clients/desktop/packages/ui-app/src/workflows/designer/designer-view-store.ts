'use client';

import { create } from 'zustand';
import type { TreeListView } from '@canopy/ui-shared/primitives';

export interface DesignerViewSnapshot {
  readonly version: 1;
  readonly view: TreeListView;
}

export interface DesignerViewPersistence {
  load(key: string): Promise<DesignerViewSnapshot | null>;
  save(key: string, snapshot: DesignerViewSnapshot): void;
}

type HydrationStatus = 'idle' | 'loading' | 'ready';

interface DesignerViewKeyState {
  readonly view: TreeListView | null;
  readonly hydrationStatus: HydrationStatus;
  readonly chosenRevision: number;
}

interface DesignerViewStoreState {
  readonly keys: Readonly<Record<string, DesignerViewKeyState>>;
}

const EMPTY_KEY_STATE: DesignerViewKeyState = {
  view: null,
  hydrationStatus: 'idle',
  chosenRevision: 0,
};

const useDesignerViewStore = create<DesignerViewStoreState>(() => ({
  keys: {},
}));
const persistenceByScope = new Map<string, DesignerViewPersistence>();
const hydrationByScope = new Map<string, Promise<void>>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isTreeListView(value: unknown): value is TreeListView {
  return value === 'tree' || value === 'list';
}

export function sanitizeDesignerViewSnapshot(
  value: unknown,
): DesignerViewSnapshot | null {
  if (!isRecord(value) || value.version !== 1 || !isTreeListView(value.view)) {
    return null;
  }
  return { version: 1, view: value.view };
}

function saveIfReady(key: string, state: DesignerViewKeyState): void {
  if (state.hydrationStatus !== 'ready' || state.view === null) return;
  const adapter = persistenceByScope.get(key);
  if (!adapter) return;
  try {
    adapter.save(key, { version: 1, view: state.view });
  } catch {}
}

export function hydrateDesignerView(
  key: string,
  adapter?: DesignerViewPersistence,
): Promise<void> {
  if (adapter) persistenceByScope.set(key, adapter);
  const existing = hydrationByScope.get(key);
  if (existing) return existing;

  const registeredAdapter = persistenceByScope.get(key);
  let resolveHydration: (() => void) | undefined;
  const hydration = new Promise<void>((resolve) => {
    resolveHydration = resolve;
  });
  hydrationByScope.set(key, hydration);
  const current = useDesignerViewStore.getState().keys[key] ?? EMPTY_KEY_STATE;
  useDesignerViewStore.setState((state) => ({
    keys: {
      ...state.keys,
      [key]: {
        ...current,
        hydrationStatus: registeredAdapter ? 'loading' : 'ready',
      },
    },
  }));

  const finish = (snapshot: DesignerViewSnapshot | null): void => {
    let merged: DesignerViewKeyState | undefined;
    useDesignerViewStore.setState((state) => {
      const latest = state.keys[key] ?? EMPTY_KEY_STATE;
      merged = {
        ...latest,
        view:
          latest.chosenRevision > 0 ? latest.view : (snapshot?.view ?? null),
        hydrationStatus: 'ready',
      };
      return { keys: { ...state.keys, [key]: merged } };
    });
    if (merged) saveIfReady(key, merged);
    resolveHydration?.();
  };

  if (!registeredAdapter) {
    finish(null);
    return hydration;
  }

  try {
    void registeredAdapter
      .load(key)
      .then((loaded) => finish(sanitizeDesignerViewSnapshot(loaded)))
      .catch(() => finish(null));
  } catch {
    finish(null);
  }
  return hydration;
}

export function chooseDesignerView(key: string, view: TreeListView): void {
  let updated: DesignerViewKeyState | undefined;
  useDesignerViewStore.setState((state) => {
    const current = state.keys[key] ?? EMPTY_KEY_STATE;
    updated = {
      ...current,
      view,
      chosenRevision: current.chosenRevision + 1,
    };
    return { keys: { ...state.keys, [key]: updated } };
  });
  if (updated) saveIfReady(key, updated);
}

export function copyDesignerViewChoice(
  fromKey: string,
  toKey: string,
  adapter?: DesignerViewPersistence,
): void {
  const view = useDesignerViewStore.getState().keys[fromKey]?.view;
  if (view === undefined || view === null) return;
  if (adapter) persistenceByScope.set(toKey, adapter);
  const current =
    useDesignerViewStore.getState().keys[toKey] ?? EMPTY_KEY_STATE;
  const copied: DesignerViewKeyState = {
    ...current,
    view,
    chosenRevision: current.chosenRevision + 1,
  };
  useDesignerViewStore.setState((state) => ({
    keys: { ...state.keys, [toKey]: copied },
  }));

  const registeredAdapter = persistenceByScope.get(toKey);
  if (!registeredAdapter) return;
  try {
    registeredAdapter.save(toKey, { version: 1, view });
  } catch {}
}

export function useDesignerShownView(
  key: string | null,
  widthDefault: TreeListView | null,
): TreeListView | null {
  return useDesignerViewStore((state): TreeListView | null => {
    if (key === null) return widthDefault;
    const selected = state.keys[key] ?? EMPTY_KEY_STATE;
    if (selected.view !== null) return selected.view;
    return selected.hydrationStatus === 'ready' ? widthDefault : null;
  });
}
