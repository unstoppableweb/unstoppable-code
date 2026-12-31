import { join } from 'node:path';
import {
  CoreRemoteControlHostNameFileSchema,
  type CoreRemoteControlHostNameFile,
} from '@canopy/protocol/canopy-core';
import { remoteControlHostName } from './pairing-proof';
import {
  createRemoteControlFileStore,
  type RemoteControlFileStore,
  type RemoteControlFileStoreOptions,
} from './store';

interface SavedComputerName {
  readonly name: string | null;
  readonly readable: boolean;
}

export interface RemoteControlComputerName {
  readonly shown: () => string;
  readonly hostName: () => string;
  readonly read: () => Promise<SavedComputerName>;
  readonly write: (name: string | null) => Promise<void>;
  readonly onChange: (listener: () => void) => () => void;
}

export function createRemoteControlComputerNameStore(
  options: RemoteControlFileStoreOptions,
): RemoteControlFileStore<CoreRemoteControlHostNameFile> {
  return createRemoteControlFileStore(options, {
    name: join('remote-control', 'name.json'),
    empty: { version: 1, name: null },
    everyPlatform: true,
    check: (value) =>
      CoreRemoteControlHostNameFileSchema.safeParse(value).data ?? null,
  });
}

export function createRemoteControlComputerName(
  store: RemoteControlFileStore<CoreRemoteControlHostNameFile>,
): RemoteControlComputerName {
  const listeners = new Set<() => void>();
  let saved: SavedComputerName = { name: null, readable: true };
  const shown = (): string => saved.name ?? remoteControlHostName();
  const read = async (): Promise<SavedComputerName> => {
    const before = saved;
    saved = await store.read().then(
      ({ name }) => ({ name, readable: true }),
      () => ({ name: null, readable: false }),
    );
    if (saved.name !== before.name || saved.readable !== before.readable)
      for (const listener of Array.from(listeners)) listener();
    return saved;
  };
  return {
    shown,
    hostName: remoteControlHostName,
    read,
    write: async (name) => {
      try {
        await store.write({ version: 1, name });
      } finally {
        await read();
      }
    },
    onChange: (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}
