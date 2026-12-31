'use client';

import { ACCOUNT_MCP_CONNECTIONS_CHANGED_EVENT } from '@/lib/remote-control/cloud-mcp-service';
import { subscribeMcpConnectionCompletions } from '@/lib/remote-control/mcp-sign-in-page-state';
import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from 'react';
import { usePathname } from 'next/navigation';
import type { RecommendedConnectorsClient } from '@canopy/app-core/client';
import { releaseRecommendedConnectorsCache } from '@canopy/ui-app/capability';
import { MARKETPLACE_PUBLIC_PATH } from '@canopy/protocol/marketplace';
import {
  createWebCoreRecommendedConnectorsClient,
  webCoreServesRecommendedConnectors,
  type WebCoreConnection,
} from '@/lib/web-core-client/web-core-connection';
import { useWebCoreConnection } from './chat/use-web-core-connection';

export interface RecommendedConnectorsSession {
  readonly accountKey: string;
  readonly authGeneration: string;
}

const unavailable = (): null => null;

const RECOMMENDATIONS_ROUTES: ReadonlySet<string> = new Set([
  MARKETPLACE_PUBLIC_PATH,
  '/portal/plugins/mcp',
]);

export const McpRouteWebCoreContext = createContext<
  WebCoreConnection | null | undefined
>(undefined);

export function useMcpRouteWebCore(): WebCoreConnection | null | undefined {
  return useContext(McpRouteWebCoreContext);
}

class ClientLease {
  private active = false;

  activate(): void {
    this.active = true;
  }

  release(): void {
    this.active = false;
  }

  isActive(): boolean {
    return this.active;
  }
}
const unsubscribe = (): void => {};

class PendingRequests {
  private count = 0;
  private readonly listeners = new Set<() => void>();

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return (): void => {
      this.listeners.delete(listener);
    };
  };

  readonly isPending = (): boolean => this.count > 0;

  track<T>(request: Promise<T>): Promise<T> {
    this.change(1);
    const settle = (): void => {
      setTimeout(() => this.change(-1), 0);
    };
    request.then(settle, settle);
    return request;
  }

  private change(by: number): void {
    const was = this.isPending();
    this.count += by;
    if (was !== this.isPending())
      for (const listener of this.listeners) listener();
  }
}
const idle = (): boolean => false;

export function useAccountRecommendedConnectors(
  session: RecommendedConnectorsSession | undefined,
): {
  readonly client: RecommendedConnectorsClient | undefined;
  readonly connection: WebCoreConnection | null | undefined;
} {
  const pathname = usePathname();
  const [pending] = useState(() => new PendingRequests());
  const writing = useSyncExternalStore(
    pending.subscribe,
    pending.isPending,
    idle,
  );
  const enabled =
    session !== undefined && (RECOMMENDATIONS_ROUTES.has(pathname) || writing);
  const connection = useWebCoreConnection({
    enabled,
    accountKey: session?.accountKey,
    authGeneration: session?.authGeneration,
  });
  const subscribe = useCallback(
    (listener: () => void): (() => void) =>
      connection?.subscribe(listener) ?? unsubscribe,
    [connection],
  );
  const getAvailableGeneration = useCallback(
    (): number | null =>
      connection !== null && webCoreServesRecommendedConnectors(connection)
        ? connection.getSnapshot().generation
        : null,
    [connection],
  );
  const generation = useSyncExternalStore(
    subscribe,
    getAvailableGeneration,
    unavailable,
  );
  const current = useMemo(():
    | {
        readonly port: RecommendedConnectorsClient;
        readonly lease: ClientLease;
      }
    | undefined => {
    if (connection === null || generation === null) return undefined;
    const lease = new ClientLease();
    const inner = createWebCoreRecommendedConnectorsClient(
      connection,
      (): boolean => lease.isActive(),
    );
    const changeListeners = new Set<() => void>();
    const notifyAfter = <T>(write: Promise<T>): Promise<T> =>
      write.then((value) => {
        for (const listener of [...changeListeners]) listener();
        return value;
      });
    const port: RecommendedConnectorsClient = {
      list: (filter) => pending.track(inner.list(filter)),
      onChange: (listener) => {
        changeListeners.add(listener);
        window.addEventListener(
          ACCOUNT_MCP_CONNECTIONS_CHANGED_EVENT,
          listener,
        );
        const stopCompletions = subscribeMcpConnectionCompletions(listener);
        return (): void => {
          changeListeners.delete(listener);
          window.removeEventListener(
            ACCOUNT_MCP_CONNECTIONS_CHANGED_EVENT,
            listener,
          );
          stopCompletions();
        };
      },
      dismiss: (request) => pending.track(notifyAfter(inner.dismiss(request))),
      ...(inner.useHere === undefined
        ? {}
        : {
            useHere: (
              request: Parameters<NonNullable<typeof inner.useHere>>[0],
            ) =>
              pending.track(
                notifyAfter(
                  inner.useHere?.(request) ??
                    Promise.reject(new Error('Use here is unavailable')),
                ),
              ),
          }),
    };
    return { port, lease };
  }, [connection, generation, pending]);
  useLayoutEffect((): (() => void) => {
    if (current === undefined) return (): void => {};
    current.lease.activate();
    return (): void => {
      current.lease.release();
      releaseRecommendedConnectorsCache(current.port);
    };
  }, [current]);
  return {
    client: current?.port,
    connection: enabled ? connection : undefined,
  };
}
