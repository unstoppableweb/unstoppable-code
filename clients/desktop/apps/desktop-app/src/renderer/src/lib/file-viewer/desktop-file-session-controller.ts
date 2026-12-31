import { useSyncExternalStore } from 'react';
import type { StoreApi } from 'zustand';
import {
  fileViewerKey,
  type FileViewerSession,
  type FileViewerState,
} from '@canopy/app-state';
import type { RemoteControlFileReadPayload } from '@canopy/protocol/remote-control/shell';

export const AUTO_SAVE_DEBOUNCE_MS = 1200;

export interface DesktopFileSessionControllerAttachOptions {
  onSaveCommitted: (request: RemoteControlFileReadPayload) => void;
}

export interface DesktopFileSessionController {
  attachStore(
    store: StoreApi<FileViewerState>,
    options: DesktopFileSessionControllerAttachOptions,
  ): () => void;

  registerTab(tabId: string, request: RemoteControlFileReadPayload): string;
  getFileKey(tabId: string): string | null;
  getSession(tabId: string): FileViewerSession | undefined;
  hasSession(tabId: string): boolean;
  isDirty(tabId: string): boolean;
  dirtyTabIds(): string[];
  matches(tabId: string, key: string): boolean;

  saveTab(tabId: string): Promise<boolean>;
  refreshTab(tabId: string): void;
  discardTab(tabId: string): void;
  releaseTab(tabId: string): void;

  setAutoSaveEnabled(enabled: boolean): void;

  subscribe(listener: () => void): () => void;
  getRevision(): number;
  dispose(): void;
}

interface TabRegistration {
  key: string;
  request: RemoteControlFileReadPayload;
}

export function createDesktopFileSessionController(): DesktopFileSessionController {
  let store: StoreApi<FileViewerState> | null = null;
  let onSaveCommitted:
    | ((request: RemoteControlFileReadPayload) => void)
    | null = null;
  let unsubscribeStore: (() => void) | null = null;
  let autoSaveEnabled = false;

  const registry = new Map<string, TabRegistration>();
  const keyRefs = new Map<string, Set<string>>();
  const autoSaveTimers = new Map<string, ReturnType<typeof setTimeout>>();

  let revision = 0;
  const listeners = new Set<() => void>();
  const notify = (): void => {
    revision += 1;
    listeners.forEach((listener) => listener());
  };

  const cancelTimer = (key: string): void => {
    const timer = autoSaveTimers.get(key);
    if (timer !== undefined) {
      clearTimeout(timer);
      autoSaveTimers.delete(key);
    }
  };

  const scheduleTimer = (key: string): void => {
    cancelTimer(key);
    const timer = setTimeout(() => {
      autoSaveTimers.delete(key);
      void store?.getState().saveFile(key, { origin: 'autosave' });
    }, AUTO_SAVE_DEBOUNCE_MS);
    autoSaveTimers.set(key, timer);
  };

  const addKeyRef = (key: string, tabId: string): void => {
    let refs = keyRefs.get(key);
    if (!refs) {
      refs = new Set<string>();
      keyRefs.set(key, refs);
    }
    refs.add(tabId);
  };

  const releaseKeyRef = (key: string, tabId: string): void => {
    const refs = keyRefs.get(key);
    if (!refs) return;
    refs.delete(tabId);
    if (refs.size === 0) {
      keyRefs.delete(key);
      cancelTimer(key);
      store?.getState().closeFile(key);
    }
  };

  const getFileKey = (tabId: string): string | null =>
    registry.get(tabId)?.key ?? null;

  const getSession = (tabId: string): FileViewerSession | undefined => {
    const key = getFileKey(tabId);
    if (!key || !store) return undefined;
    return store.getState().files[key];
  };

  const handleStoreChange = (
    next: FileViewerState,
    prev: FileViewerState,
  ): void => {
    let changed = false;
    for (const key of Array.from(keyRefs.keys())) {
      const nextSession = next.files[key];
      const prevSession = prev.files[key];
      if (nextSession === prevSession) {
        continue;
      }
      changed = true;
      if (!nextSession) {
        cancelTimer(key);
        continue;
      }
      if (
        prevSession?.status === 'saving' &&
        nextSession.status === 'idle' &&
        nextSession.preview !== prevSession.preview
      ) {
        onSaveCommitted?.(nextSession.request);
      }
      const contentChanged = prevSession?.content !== nextSession.content;
      const enteredSaving =
        prevSession?.status !== 'saving' && nextSession.status === 'saving';
      const conflictPending = nextSession.saveConflict != null;
      const conflictResolved =
        (prevSession?.saveConflict != null && !conflictPending) ||
        (nextSession.overlapResolvedRevision ?? 0) >
          (prevSession?.overlapResolvedRevision ?? 0);
      const savedSuccessfully =
        prevSession?.status === 'saving' &&
        nextSession.status === 'idle' &&
        !conflictPending;
      if (enteredSaving || conflictPending) {
        cancelTimer(key);
      }
      if (
        !conflictPending &&
        (contentChanged || savedSuccessfully || conflictResolved)
      ) {
        if (nextSession.dirty && autoSaveEnabled) {
          scheduleTimer(key);
        } else if (!nextSession.dirty) {
          cancelTimer(key);
        }
      }
    }
    if (changed) {
      notify();
    }
  };

  return {
    attachStore(nextStore, options): () => void {
      store = nextStore;
      onSaveCommitted = options.onSaveCommitted;
      unsubscribeStore = nextStore.subscribe(handleStoreChange);
      notify();
      return (): void => {
        unsubscribeStore?.();
        unsubscribeStore = null;
        store = null;
        onSaveCommitted = null;
        for (const key of Array.from(autoSaveTimers.keys())) {
          cancelTimer(key);
        }
        notify();
      };
    },

    registerTab(tabId, request): string {
      const key = fileViewerKey(request);
      const existing = registry.get(tabId);
      if (existing && existing.key === key) {
        existing.request = request;
        return key;
      }
      if (existing) {
        if (getSession(tabId)?.dirty === true) return existing.key;
        releaseKeyRef(existing.key, tabId);
      }
      registry.set(tabId, { key, request });
      addKeyRef(key, tabId);
      notify();
      return key;
    },

    getFileKey,
    getSession,

    hasSession(tabId): boolean {
      return getSession(tabId) !== undefined;
    },

    isDirty(tabId): boolean {
      return getSession(tabId)?.dirty === true;
    },

    dirtyTabIds(): string[] {
      return Array.from(registry.keys()).filter(
        (tabId) => getSession(tabId)?.dirty === true,
      );
    },

    matches(tabId, key): boolean {
      return getFileKey(tabId) === key;
    },

    saveTab(tabId): Promise<boolean> {
      const key = getFileKey(tabId);
      if (!key || !store) {
        return Promise.resolve(false);
      }
      return store.getState().saveFile(key);
    },

    refreshTab(tabId): void {
      const key = getFileKey(tabId);
      if (!key || !store) return;
      void store.getState().refreshFile(key);
    },

    discardTab(tabId): void {
      const key = getFileKey(tabId);
      if (!key || !store) return;
      cancelTimer(key);
      store.getState().discardEdits(key);
    },

    releaseTab(tabId): void {
      const entry = registry.get(tabId);
      if (!entry) return;
      registry.delete(tabId);
      releaseKeyRef(entry.key, tabId);
      notify();
    },

    setAutoSaveEnabled(enabled): void {
      if (enabled === autoSaveEnabled) return;
      autoSaveEnabled = enabled;
      if (enabled) {
        const files = store?.getState().files;
        if (files) {
          for (const key of Array.from(keyRefs.keys())) {
            if (files[key]?.dirty && files[key]?.saveConflict == null) {
              scheduleTimer(key);
            }
          }
        }
      } else {
        for (const key of Array.from(autoSaveTimers.keys())) {
          cancelTimer(key);
        }
      }
    },

    subscribe(listener): () => void {
      listeners.add(listener);
      return (): void => {
        listeners.delete(listener);
      };
    },

    getRevision(): number {
      return revision;
    },

    dispose(): void {
      unsubscribeStore?.();
      unsubscribeStore = null;
      store = null;
      onSaveCommitted = null;
      for (const key of Array.from(autoSaveTimers.keys())) {
        cancelTimer(key);
      }
      registry.clear();
      keyRefs.clear();
      listeners.clear();
    },
  };
}

export const desktopFileSessionController =
  createDesktopFileSessionController();

const subscribeController = (listener: () => void): (() => void) =>
  desktopFileSessionController.subscribe(listener);
const getControllerRevision = (): number =>
  desktopFileSessionController.getRevision();

export function useDesktopFileSessionRevision(): number {
  return useSyncExternalStore(
    subscribeController,
    getControllerRevision,
    getControllerRevision,
  );
}

export function useDesktopFileTabSession(
  tabId: string,
  expectedKey?: string,
): FileViewerSession | undefined {
  return useSyncExternalStore(
    subscribeController,
    () => {
      const session = desktopFileSessionController.getSession(tabId);
      if (expectedKey && session && session.key !== expectedKey) {
        return undefined;
      }
      return session;
    },
    () => undefined,
  );
}

export function useDesktopFileTabDirty(tabId: string): boolean {
  return useSyncExternalStore(
    subscribeController,
    () => desktopFileSessionController.isDirty(tabId),
    () => false,
  );
}
