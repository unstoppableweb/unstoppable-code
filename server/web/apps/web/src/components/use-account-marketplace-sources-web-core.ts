'use client';

import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { usePathname } from 'next/navigation';
import type { AccountMarketplaceSourcesWebCore } from '@/lib/canopy-client/account-canopy-client';
import {
  webCoreSettled,
  type WebCoreConnection,
} from '@/lib/web-core-client/web-core-connection';
import { useWebCoreConnection } from './chat/use-web-core-connection';
import { MARKETPLACE_SOURCES_PATH } from './remote-control/plugins/marketplace-tabs';
import type { RecommendedConnectorsSession } from './use-account-recommended-connectors';

const ONLINE_WAIT_MS = 5_000;

class PendingWrites {
  private count = 0;
  private readonly listeners = new Set<() => void>();

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return (): void => {
      this.listeners.delete(listener);
    };
  };

  readonly isPending = (): boolean => this.count > 0;

  readonly hold = async <T>(write: () => Promise<T>): Promise<T> => {
    this.change(1);
    try {
      return await write();
    } finally {
      this.change(-1);
    }
  };

  private change(by: number): void {
    const was = this.isPending();
    this.count += by;
    if (was !== this.isPending())
      for (const listener of this.listeners) listener();
  }
}
const idle = (): boolean => false;

export function useAccountMarketplaceSourcesWebCore(
  session: RecommendedConnectorsSession | undefined,
): AccountMarketplaceSourcesWebCore {
  const pathname = usePathname();
  const [writes] = useState(() => new PendingWrites());
  const writing = useSyncExternalStore(
    writes.subscribe,
    writes.isPending,
    idle,
  );
  const enabled =
    session !== undefined &&
    (writing ||
      pathname === MARKETPLACE_SOURCES_PATH ||
      pathname.startsWith(`${MARKETPLACE_SOURCES_PATH}/`));
  const connection = useWebCoreConnection({
    enabled,
    accountKey: session?.accountKey,
    authGeneration: session?.authGeneration,
  });
  const open =
    connection !== null && connection.getSnapshot().state !== 'closed'
      ? connection
      : null;
  const latest = useRef<{
    enabled: boolean;
    connection: WebCoreConnection | null;
    readyBy: number;
  }>({ enabled: false, connection: null, readyBy: 0 });
  const waiting = useRef(new Set<() => void>());
  useLayoutEffect(() => {
    const previous = latest.current;
    const started =
      enabled && (!previous.enabled || open !== previous.connection);
    latest.current = {
      enabled,
      connection: open,
      readyBy: started ? Date.now() + ONLINE_WAIT_MS : previous.readyBy,
    };
    if (!enabled || open !== null) {
      for (const wake of waiting.current) wake();
      waiting.current.clear();
    }
  }, [enabled, open]);
  useLayoutEffect(
    () => () => {
      latest.current = { enabled: false, connection: null, readyBy: 0 };
      for (const wake of waiting.current) wake();
      waiting.current.clear();
    },
    [],
  );
  const read = useCallback(async (): Promise<WebCoreConnection | null> => {
    let current = latest.current;
    while (current.enabled && current.connection === null) {
      const remaining = current.readyBy - Date.now();
      if (remaining <= 0) return null;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, remaining);
        waiting.current.add(() => {
          clearTimeout(timer);
          resolve();
        });
      });
      current = latest.current;
    }
    const target = current.connection;
    if (target === null) return null;
    const remaining = current.readyBy - Date.now();
    if (remaining > 0 && !webCoreSettled(target.getSnapshot())) {
      const cleanup: (() => void)[] = [];
      try {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, remaining);
          cleanup.push(() => clearTimeout(timer));
          cleanup.push(
            target.subscribe(() => {
              if (webCoreSettled(target.getSnapshot())) resolve();
            }),
          );
        });
      } finally {
        for (const undo of cleanup) undo();
      }
    }
    return target.getSnapshot().state === 'online' ? target : null;
  }, []);
  return useMemo(
    () => ({ connection: read, hold: writes.hold }),
    [read, writes],
  );
}
