import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  type JSX,
  type ReactNode,
} from 'react';
import type { CanopyCapabilities, CanopyClient } from '@canopy/app-core';
import {
  CLIENT_STORE_ACTIVATE,
  CLIENT_STORE_DISPOSE,
  type ClientStore,
} from './client-store-lifecycle';

interface ClientStoreRegistry {
  get<TState>(
    key: symbol,
    factory: (client: CanopyClient) => ClientStore<TState>,
  ): ClientStore<TState>;
  retain(): () => void;
  dispose(): void;
}

interface ClientStoreLifecycle {
  [CLIENT_STORE_DISPOSE]?: () => void;
}

function hasClientStoreLifecycle(
  value: unknown,
): value is ClientStoreLifecycle {
  return typeof value === 'function';
}

function createClientStoreRegistry(client: CanopyClient): ClientStoreRegistry {
  const stores = new Map<symbol, unknown>();
  let lifecycleGeneration = 0;
  const dispose = (): void => {
    stores.forEach((value) => {
      if (hasClientStoreLifecycle(value)) {
        value[CLIENT_STORE_DISPOSE]?.();
      }
    });
    stores.clear();
  };
  return {
    get<TState>(
      key: symbol,
      factory: (client: CanopyClient) => ClientStore<TState>,
    ): ClientStore<TState> {
      const existing = stores.get(key);
      if (existing !== undefined) {
        return existing as ClientStore<TState>;
      }
      const store = factory(client);
      stores.set(key, store);
      return store;
    },
    retain(): () => void {
      lifecycleGeneration += 1;
      stores.forEach((value) => {
        (value as ClientStore<unknown>)[CLIENT_STORE_ACTIVATE]?.();
      });
      return (): void => {
        const releaseGeneration = ++lifecycleGeneration;
        queueMicrotask(() => {
          if (lifecycleGeneration === releaseGeneration) dispose();
        });
      };
    },
    dispose,
  };
}

interface CanopyClientContextValue {
  readonly client: CanopyClient;
  readonly stores: ClientStoreRegistry;
}

const CanopyClientContext = createContext<CanopyClientContextValue | null>(
  null,
);

export interface CanopyClientProviderProps {
  readonly client: CanopyClient;
  readonly children: ReactNode;
}

export function CanopyClientProvider({
  client,
  children,
}: CanopyClientProviderProps): JSX.Element {
  const value = useMemo<CanopyClientContextValue>(
    () => ({ client, stores: createClientStoreRegistry(client) }),
    [client],
  );
  useEffect(() => value.stores.retain(), [value]);
  return (
    <CanopyClientContext.Provider value={value}>
      {children}
    </CanopyClientContext.Provider>
  );
}

export function useOptionalCanopyClient(): CanopyClient | null {
  return useContext(CanopyClientContext)?.client ?? null;
}

export function useCanopyClient(): CanopyClient {
  const ctx = useContext(CanopyClientContext);
  if (!ctx) {
    throw new Error(
      'useCanopyClient must be used within a <CanopyClientProvider>.',
    );
  }
  return ctx.client;
}

export function useCanopyClientStore<TState>(
  key: symbol,
  factory: (client: CanopyClient) => ClientStore<TState>,
): ClientStore<TState> {
  const ctx = useContext(CanopyClientContext);
  const store = ctx?.stores.get(key, factory) ?? null;
  useEffect(() => {
    store?.[CLIENT_STORE_ACTIVATE]?.();
  }, [store]);
  if (!ctx || !store) {
    throw new Error(
      'useCanopyClientStore must be used within a <CanopyClientProvider>.',
    );
  }
  return store;
}

export function useCapabilities(): CanopyCapabilities {
  return useCanopyClient().capabilities;
}

export function useWorkspaceCapabilities(localId: string): CanopyCapabilities {
  const client = useCanopyClient();
  return client.capabilitiesFor?.(localId) ?? client.capabilities;
}
