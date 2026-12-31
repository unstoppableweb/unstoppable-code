'use client';

import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useSyncExternalStore,
  type JSX,
  type ReactNode,
} from 'react';
import { useStore } from 'zustand';
import type {
  AccountOrganizationSettingsClient,
  SettingsSelectionStorage,
} from '@canopy/app-core/settings';
import type {
  SettingsBootstrap,
  SettingsPageData,
  SettingsRoute,
} from '@canopy/protocol/settings';
import { CLIENT_STORE_DISPOSE } from '../client-store-lifecycle';
import {
  createSettingsStore,
  type SettingsStore,
  type SettingsStoreState,
} from './create-settings-store';

const SettingsStoreContext = createContext<SettingsStore | null>(null);

const storeRetainCounts = new WeakMap<SettingsStore, number>();

function retainSettingsStore(store: SettingsStore): () => void {
  storeRetainCounts.set(store, (storeRetainCounts.get(store) ?? 0) + 1);
  return (): void => {
    storeRetainCounts.set(store, (storeRetainCounts.get(store) ?? 1) - 1);
    queueMicrotask(() => {
      if ((storeRetainCounts.get(store) ?? 0) > 0) return;
      storeRetainCounts.delete(store);
      store[CLIENT_STORE_DISPOSE]?.();
    });
  };
}

export interface SettingsStoreProviderProps {
  readonly client: AccountOrganizationSettingsClient;
  readonly accountId: string | null;
  readonly storage?: SettingsSelectionStorage;
  readonly initialBootstraps?: Readonly<Record<string, SettingsBootstrap>>;
  readonly initialPages?: Readonly<Record<string, SettingsPageData>>;
  readonly initialRoute?: SettingsRoute | null;
  readonly children: ReactNode;
}

export function SettingsStoreProvider({
  client,
  accountId,
  storage,
  initialBootstraps,
  initialPages,
  initialRoute,
  children,
}: SettingsStoreProviderProps): JSX.Element {
  const store = useMemo(
    () =>
      createSettingsStore(client, {
        accountId,
        storage,
        initialBootstraps,
        initialPages,
        initialRoute,
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [client, accountId, storage],
  );
  useEffect(() => retainSettingsStore(store), [store]);
  return (
    <SettingsStoreContext.Provider value={store}>
      {children}
    </SettingsStoreContext.Provider>
  );
}

export function useOptionalSettingsStoreApi(): SettingsStore | null {
  return useContext(SettingsStoreContext);
}

const NO_STORE_SUBSCRIBE = (): (() => void) => () => undefined;

export function useOptionalSettingsStore<T>(
  selector: (state: SettingsStoreState) => T,
): T | undefined {
  const store = useContext(SettingsStoreContext);
  const read = (): T | undefined =>
    store === null ? undefined : selector(store.getState());
  return useSyncExternalStore(
    store === null ? NO_STORE_SUBSCRIBE : store.subscribe,
    read,
    read,
  );
}

export function useSettingsStoreApi(): SettingsStore {
  const store = useContext(SettingsStoreContext);
  if (store === null)
    throw new Error(
      'useSettingsStore must be used within a <SettingsStoreProvider>.',
    );
  return store;
}

export function useSettingsStore<T>(
  selector: (state: SettingsStoreState) => T,
): T {
  return useStore(useSettingsStoreApi(), selector);
}
