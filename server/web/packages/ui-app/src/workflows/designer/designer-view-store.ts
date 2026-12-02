'use client';

import { create } from 'zustand';
import { useShallow } from 'zustand/shallow';
import type { TreeListView } from '@canopy/ui-shared/primitives';

export interface DesignerViewSnapshot {
  readonly version: 1;
  readonly view: TreeListView;
}

/** Host-owned persistence; the store never touches a browser API. */
export interface DesignerViewPersistence {
  /** A missing or failed read resolves to null ("not chosen"). */
  load(key: string): Promise<DesignerViewSnapshot | null>;
  /** Best-effort; may throw, and a throw never reverts the view. */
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

/** Reject malformed or unsupported persisted data. */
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
  } catch {
    // Persistence is host-owned; a rejected write must not break the view.
  }
}

/**
 * Starts hydration for key once (idempotent); a choice made before it finishes
 * wins. A rejected or throwing load counts as null.
 */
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

/**
 * Records an explicit choice in memory at once, then saves it best-effort
 * after hydration finishes (or immediately if no adapter is registered, in
 * which case nothing is saved).
 */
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

/**
 * Copies an explicit choice (made this visit, or loaded) between workflow
 * keys.
 */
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
  } catch {
    // A failed write never rolls back the copied in-memory choice.
  }
}

const NO_KEY_CHOICE: {
  readonly view: TreeListView | null;
  readonly hydrated: boolean;
} = { view: null, hydrated: true };

/** React hook for a key's explicit choice and hydration status. */
export function useDesignerViewChoice(key: string | null): {
  readonly view: TreeListView | null;
  readonly hydrated: boolean;
} {
  return useDesignerViewStore(
    useShallow(
      (
        state,
      ): {
        readonly view: TreeListView | null;
        readonly hydrated: boolean;
      } => {
        if (key === null) return NO_KEY_CHOICE;
        const selected = state.keys[key] ?? EMPTY_KEY_STATE;
        return {
          view: selected.view,
          hydrated: selected.hydrationStatus === 'ready',
        };
      },
    ),
  );
}

/**
 * The view to show for a key without a choice made this visit: its saved
 * choice, else the width default once hydrated. Null while either is still
 * unknown, so the host draws neither view rather than the wrong one first.
 * It returns a plain value, so finishing hydration with no change
 * re-renders nothing.
 */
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
