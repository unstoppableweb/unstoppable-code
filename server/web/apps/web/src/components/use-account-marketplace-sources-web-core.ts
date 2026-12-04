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

// shortcut: a connection that keeps retrying is waited for this long before a
// read takes the routes; upgrade if the web core gains a readiness signal.
const ONLINE_WAIT_MS = 5_000;

/** Updates and Removes in flight: leaving the pages keeps the connection for them. */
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

  /** Settled or failed, a write releases the connection. */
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

/**
 * The marketplace sources pages' web core connection (CAN-6924), open there
 * and while an Update or Remove started there is in flight, only for a
 * signed-in account; an account or auth change closes it at once. The account
 * client reads it through `connection`, so a reconnect doesn't rebuild the
 * client. The page's first read starts before the connection does, and on
 * returning the previous one is closed: a read waits for this page's
 * connection to come online, and takes the routes once it ends or the wait
 * that its start set runs out.
 */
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
  // The hook hands back the connection it closed until it opens the next one.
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
    // One wait per connection start, shared by every read until it ends.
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
      // Online, ended or out of time: one cleanup either way.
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
