'use client';

import { useEffect, useState } from 'react';
import type { ExternalAgentsClient } from '@canopy/app-core';

interface DisposableStore {
  readonly getState: () => {
    readonly load: () => Promise<void>;
    readonly dispose: () => void;
  };
}

interface MountedStore<TStore> {
  readonly client: ExternalAgentsClient;
  readonly key: string;
  readonly store: TStore;
}

export function useMountedStore<TStore extends DisposableStore>(
  client: ExternalAgentsClient,
  key: string,
  create: (client: ExternalAgentsClient, key: string) => TStore,
): TStore | null {
  const [mounted, setMounted] = useState<MountedStore<TStore> | null>(null);

  useEffect(() => {
    const store = create(client, key);
    setMounted({ client, key, store });
    void store.getState().load();
    return (): void => store.getState().dispose();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, key]);

  return mounted !== null && mounted.client === client && mounted.key === key
    ? mounted.store
    : null;
}
