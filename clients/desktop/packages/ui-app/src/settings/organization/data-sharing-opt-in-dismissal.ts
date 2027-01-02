'use client';

import { useCallback, useSyncExternalStore } from 'react';
import type { DataSharingOptInFeature } from '@canopy/protocol';

export interface DataSharingOptInDismissalStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface DataSharingOptInStorageEvent {
  key: string | null;
}

export interface DataSharingOptInDismissalEventTarget {
  addEventListener(
    type: 'storage',
    listener: (event: DataSharingOptInStorageEvent) => void,
  ): void;
  removeEventListener(
    type: 'storage',
    listener: (event: DataSharingOptInStorageEvent) => void,
  ): void;
}

export interface DataSharingOptInDismissalIdentity {
  viewerUserId: string;
  organizationId: string;
  feature: DataSharingOptInFeature;
}

export const DATA_SHARING_OPT_IN_DISMISSED_KEY_PREFIX =
  'canopy:data-sharing-opt-in:dismissed:v1';

const DISMISSED_MARKER = '1';

export function dataSharingOptInDismissedKey(
  identity: DataSharingOptInDismissalIdentity,
): string {
  return [
    DATA_SHARING_OPT_IN_DISMISSED_KEY_PREFIX,
    identity.viewerUserId.toLowerCase(),
    identity.organizationId.toLowerCase(),
    identity.feature,
  ].join(':');
}

export interface DataSharingOptInDismissalStore {
  isDismissed: (identity: DataSharingOptInDismissalIdentity) => boolean;
  dismiss: (identity: DataSharingOptInDismissalIdentity) => void;
  restore: (identity: DataSharingOptInDismissalIdentity) => void;
  subscribe: (listener: () => void) => () => void;
  getSnapshot: (identity: DataSharingOptInDismissalIdentity) => boolean;
  getServerSnapshot: () => boolean;
}

interface DismissalStoreOptions {
  getStorage: () => DataSharingOptInDismissalStorage | null;
  getEventTarget: () => DataSharingOptInDismissalEventTarget | null;
}

export function createDataSharingOptInDismissalStore({
  getStorage,
  getEventTarget,
}: DismissalStoreOptions): DataSharingOptInDismissalStore {
  const listeners = new Set<() => void>();
  const snapshots = new Map<string, boolean>();
  let attachedTarget: DataSharingOptInDismissalEventTarget | null = null;

  const notify = (): void => {
    for (const listener of listeners) listener();
  };

  const readDurable = (key: string): boolean => {
    let storage: DataSharingOptInDismissalStorage | null;
    try {
      storage = getStorage();
    } catch {
      return false;
    }
    if (!storage) return false;
    try {
      return storage.getItem(key) === DISMISSED_MARKER;
    } catch {
      return false;
    }
  };

  const read = readDurable;

  const invalidate = (key: string | null): void => {
    if (key === null) {
      snapshots.clear();
    } else {
      snapshots.delete(key);
    }
    notify();
  };

  const handleStorageEvent = (event: DataSharingOptInStorageEvent): void => {
    if (event.key === null) {
      invalidate(null);
      return;
    }
    if (event.key.startsWith(`${DATA_SHARING_OPT_IN_DISMISSED_KEY_PREFIX}:`)) {
      invalidate(event.key);
    }
  };

  const write = (
    identity: DataSharingOptInDismissalIdentity,
    dismissed: boolean,
  ): void => {
    const key = dataSharingOptInDismissedKey(identity);
    try {
      const storage = getStorage();
      if (storage) {
        if (dismissed) {
          storage.setItem(key, DISMISSED_MARKER);
        } else {
          storage.removeItem(key);
        }
      }
    } catch {}
    invalidate(key);
  };

  return {
    isDismissed: (identity): boolean =>
      read(dataSharingOptInDismissedKey(identity)),
    dismiss: (identity): void => {
      write(identity, true);
    },
    restore: (identity): void => {
      write(identity, false);
    },
    subscribe: (listener): (() => void) => {
      listeners.add(listener);
      if (attachedTarget === null) {
        try {
          attachedTarget = getEventTarget();
          attachedTarget?.addEventListener('storage', handleStorageEvent);
        } catch {
          attachedTarget = null;
        }
      }
      return (): void => {
        listeners.delete(listener);
        if (listeners.size === 0 && attachedTarget !== null) {
          attachedTarget.removeEventListener('storage', handleStorageEvent);
          attachedTarget = null;
        }
      };
    },
    getSnapshot: (identity): boolean => {
      const key = dataSharingOptInDismissedKey(identity);
      const cached = snapshots.get(key);
      if (cached !== undefined) return cached;
      const value = read(key);
      snapshots.set(key, value);
      return value;
    },
    getServerSnapshot: (): boolean => false,
  };
}

function browserStorage(): DataSharingOptInDismissalStorage | null {
  if (typeof window === 'undefined') return null;
  return window.localStorage;
}

function browserEventTarget(): DataSharingOptInDismissalEventTarget | null {
  if (typeof window === 'undefined') return null;
  return window;
}

export const dataSharingOptInDismissalStore: DataSharingOptInDismissalStore =
  createDataSharingOptInDismissalStore({
    getStorage: browserStorage,
    getEventTarget: browserEventTarget,
  });

export function useDataSharingOptInDismissal(
  identity: DataSharingOptInDismissalIdentity,
  store: DataSharingOptInDismissalStore = dataSharingOptInDismissalStore,
): { dismissed: boolean; dismiss: () => void } {
  const { viewerUserId, organizationId, feature } = identity;
  const getSnapshot = useCallback(
    (): boolean => store.getSnapshot({ viewerUserId, organizationId, feature }),
    [store, viewerUserId, organizationId, feature],
  );
  const dismissed = useSyncExternalStore(
    store.subscribe,
    getSnapshot,
    store.getServerSnapshot,
  );
  const dismiss = useCallback((): void => {
    store.dismiss({ viewerUserId, organizationId, feature });
  }, [store, viewerUserId, organizationId, feature]);
  return { dismissed, dismiss };
}
