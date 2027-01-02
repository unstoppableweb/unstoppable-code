import {
  CanopyClientError,
  type CanopyClientQueryOptions,
  type CanopyClientStreamHandle,
} from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  CORE_EXECUTION_CHAT_TURNS_REVISION,
  type CoreExecutionStatus,
  type CoreExecutionStatusEventsItem,
  type CoreExecutionStatusGetResult,
} from '@canopy/protocol/canopy-core';
import type { ElectronDaemonSession } from './electron-daemon-connection';
import type { ElectronDaemonClient } from './electron-daemon-host';

const STATUS_GET = 'core.execution.status.get';
const STATUS_EVENTS = 'core.execution.status.events';

export const DAEMON_EXECUTION_STATUS_READ_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

export const DAEMON_EXECUTION_STATUS_READ_TIMEOUT_MS = 2_000;

interface StatusClient {
  readonly signal: AbortSignal;
  readonly manifest?: Pick<
    ElectronDaemonClient['manifest'],
    'has' | 'schemaRevisions'
  >;
  query(
    name: typeof STATUS_GET,
    params: { chatTurns?: true },
    options?: CanopyClientQueryOptions,
  ): Promise<CoreExecutionStatusGetResult>;
  openStream(
    name: typeof STATUS_EVENTS,
    params: { cursor: null; chatTurns?: true },
  ): Promise<
    Pick<
      CanopyClientStreamHandle<CoreExecutionStatusEventsItem, unknown>,
      'close' | 'onFrame'
    >
  >;
}
export interface DaemonExecutionStatusSession {
  readonly client: StatusClient;
  readonly lease: Pick<
    ElectronDaemonSession<ElectronDaemonClient>['lease'],
    'state'
  >;
}

export type DaemonExecutionStatusListener = (
  status: CoreExecutionStatus | null,
) => void;

export interface DaemonExecutionStatusSource {
  observe(session: DaemonExecutionStatusSession): void;
  reattach(): void;
  current(): CoreExecutionStatus | null;
  read(options?: {
    readonly signal?: AbortSignal;
  }): Promise<CoreExecutionStatus | null>;
  subscribe(listener: DaemonExecutionStatusListener): () => void;
  close(): void;
}

const asksForChatTurns = (
  { manifest }: Pick<StatusClient, 'manifest'>,
  name: typeof STATUS_GET | typeof STATUS_EVENTS,
): { readonly chatTurns?: true } =>
  (manifest?.schemaRevisions?.get(name) ?? 1) >=
  CORE_EXECUTION_CHAT_TURNS_REVISION
    ? { chatTurns: true }
    : {};

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

function isPermanentReadRefusal(error: unknown): boolean {
  if (!(error instanceof CanopyClientError)) return false;
  return (
    error.payload.kind === 'capability_unavailable' ||
    error.payload.kind === 'not_found' ||
    error.payload.kind === 'permission_denied'
  );
}

function waitForInFlightRead(
  waiters: Set<(value: CoreExecutionStatus | null) => void>,
  signal: AbortSignal | undefined,
  timeoutMs: number,
  fallback: () => CoreExecutionStatus | null,
): Promise<CoreExecutionStatus | null> {
  if (signal?.aborted) return Promise.resolve(fallback());
  return new Promise<CoreExecutionStatus | null>((resolve) => {
    let settled = false;
    const finish = (value: CoreExecutionStatus | null): void => {
      if (settled) return;
      settled = true;
      waiters.delete(finish);
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(value);
    };
    const onAbort = (): void => finish(fallback());
    const timer = setTimeout(() => finish(fallback()), timeoutMs);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
    waiters.add(finish);
  });
}

export function createDaemonExecutionStatusSource(): DaemonExecutionStatusSource {
  const platform = hostPlatform();
  const readSelected =
    platform !== null &&
    DAEMON_EXECUTION_STATUS_READ_PLATFORMS[platform] === true;
  const sessions = new Set<DaemonExecutionStatusSession>();
  const listeners = new Set<DaemonExecutionStatusListener>();
  const settled = new WeakSet<StatusClient>();
  const readSettled = new WeakSet<StatusClient>();
  let attached: {
    session: DaemonExecutionStatusSession;
    client: StatusClient;
    close(): void;
  } | null = null;
  let opening: StatusClient | null = null;
  let inFlightRead: {
    readonly session: DaemonExecutionStatusSession;
    readonly client: StatusClient;
    readonly token: symbol;
    readonly abort: () => void;
    readonly waiters: Set<(value: CoreExecutionStatus | null) => void>;
    readonly settle: (value: CoreExecutionStatus | null) => void;
  } | null = null;
  let status: CoreExecutionStatus | null = null;
  let closed = false;

  const publish = (next: CoreExecutionStatus | null): void => {
    if (next === null && status === null) return;
    status = next;
    for (const listener of Array.from(listeners)) {
      try {
        listener(next);
      } catch {}
    }
  };

  const isSessionLeaseActive = (
    session: DaemonExecutionStatusSession,
  ): boolean => {
    try {
      const { state } = session.lease;
      if (state === 'failed' || state === 'released') {
        sessions.delete(session);
        return false;
      }
      return state === 'active';
    } catch {
      sessions.delete(session);
      return false;
    }
  };

  const currentSessionClient = (
    session: DaemonExecutionStatusSession,
  ): StatusClient | null => {
    try {
      return session.client;
    } catch {
      sessions.delete(session);
      return null;
    }
  };

  const liveClient = (
    session: DaemonExecutionStatusSession,
  ): StatusClient | null => {
    if (!isSessionLeaseActive(session)) return null;
    const client = currentSessionClient(session);
    if (!client) return null;
    return client.signal.aborted || settled.has(client) ? null : client;
  };

  const detach = (client: StatusClient): boolean => {
    if (attached?.client !== client) return false;
    const current = attached;
    attached = null;
    current.close();
    publish(null);
    return true;
  };

  const open = (
    session: DaemonExecutionStatusSession,
    client: StatusClient,
  ): void => {
    opening = client;
    void client
      .openStream(STATUS_EVENTS, {
        cursor: null,
        ...asksForChatTurns(client, STATUS_EVENTS),
      })
      .then(
        (handle) => {
          opening = null;
          if (closed || client.signal.aborted || attached) {
            handle.close();
            if (!closed) ensure();
            return;
          }
          const lost = (): void => {
            if (detach(client)) ensure();
          };
          client.signal.addEventListener('abort', lost, { once: true });
          let unsubscribe = (): void => undefined;
          attached = {
            session,
            client,
            close: (): void => {
              client.signal.removeEventListener('abort', lost);
              unsubscribe();
              handle.close();
            },
          };
          unsubscribe = handle.onFrame((frame) => {
            if (attached?.client !== client) return;
            if (frame.kind !== 'item') {
              settled.add(client);
              if (detach(client)) ensure();
              return;
            }
            if (
              !isSessionLeaseActive(session) ||
              currentSessionClient(session) !== client
            ) {
              return;
            }
            publish(frame.item.status);
          });
        },
        () => {
          opening = null;
          if (!client.signal.aborted) settled.add(client);
          ensure();
        },
      );
  };

  function ensure(): void {
    if (closed || opening) return;
    if (attached) {
      if (
        !attached.client.signal.aborted &&
        isSessionLeaseActive(attached.session) &&
        currentSessionClient(attached.session) === attached.client
      ) {
        return;
      }
      detach(attached.client);
      if (closed || opening || attached) return;
    }
    for (const session of Array.from(sessions)) {
      const client = liveClient(session);
      if (!client) continue;
      open(session, client);
      return;
    }
  }

  const supportsStatusGet = (client: StatusClient): boolean => {
    if (readSettled.has(client)) return false;
    if (client.manifest && !client.manifest.has('operations', STATUS_GET)) {
      readSettled.add(client);
      return false;
    }
    return true;
  };

  const liveSessionForRead = (): {
    readonly session: DaemonExecutionStatusSession;
    readonly client: StatusClient;
  } | null => {
    if (
      attached &&
      isSessionLeaseActive(attached.session) &&
      currentSessionClient(attached.session) === attached.client &&
      !attached.client.signal.aborted &&
      supportsStatusGet(attached.client)
    ) {
      return { session: attached.session, client: attached.client };
    }
    for (const session of Array.from(sessions)) {
      if (!isSessionLeaseActive(session)) continue;
      const client = currentSessionClient(session);
      if (!client || client.signal.aborted || !supportsStatusGet(client)) {
        continue;
      }
      return { session, client };
    }
    return null;
  };

  const read = (readOptions?: {
    readonly signal?: AbortSignal;
  }): Promise<CoreExecutionStatus | null> => {
    if (closed || !readSelected || readOptions?.signal?.aborted) {
      return Promise.resolve(status);
    }
    const live = liveSessionForRead();
    if (!live) return Promise.resolve(status);

    if (inFlightRead) {
      const canCoalesce =
        !inFlightRead.client.signal.aborted &&
        isSessionLeaseActive(inFlightRead.session) &&
        currentSessionClient(inFlightRead.session) === inFlightRead.client;
      if (canCoalesce) {
        return waitForInFlightRead(
          inFlightRead.waiters,
          readOptions?.signal,
          DAEMON_EXECUTION_STATUS_READ_TIMEOUT_MS,
          () => status,
        );
      }
      const stale = inFlightRead;
      inFlightRead = null;
      stale.abort();
      stale.settle(status);
    }

    const { session, client } = live;
    const token = Symbol('execution-status-read');
    const lifecycleController = new AbortController();
    const onClientAbort = (): void => lifecycleController.abort();
    client.signal.addEventListener('abort', onClientAbort, { once: true });
    const deadlineAt = new Date(
      Date.now() + DAEMON_EXECUTION_STATUS_READ_TIMEOUT_MS,
    ).toISOString();
    const waiters = new Set<(value: CoreExecutionStatus | null) => void>();
    const settle = (value: CoreExecutionStatus | null): void => {
      const pending = Array.from(waiters);
      waiters.clear();
      for (const notify of pending) {
        notify(value);
      }
    };

    inFlightRead = {
      session,
      client,
      token,
      abort: (): void => lifecycleController.abort(),
      waiters,
      settle,
    };

    const waiter = waitForInFlightRead(
      waiters,
      readOptions?.signal,
      DAEMON_EXECUTION_STATUS_READ_TIMEOUT_MS,
      () => status,
    );

    void (async (): Promise<void> => {
      let resolved: CoreExecutionStatus | null = status;
      try {
        const result = await client.query(
          STATUS_GET,
          asksForChatTurns(client, STATUS_GET),
          {
            metadata: { deadlineAt },
            signal: lifecycleController.signal,
          },
        );
        if (
          !closed &&
          !client.signal.aborted &&
          isSessionLeaseActive(session) &&
          currentSessionClient(session) === client
        ) {
          publish(result.status);
          resolved = result.status;
        } else {
          resolved = status;
        }
      } catch (error) {
        if (
          !closed &&
          !client.signal.aborted &&
          !lifecycleController.signal.aborted &&
          isPermanentReadRefusal(error)
        ) {
          readSettled.add(client);
        }
        resolved = status;
      } finally {
        client.signal.removeEventListener('abort', onClientAbort);
        if (inFlightRead?.token === token) {
          inFlightRead = null;
        }
        settle(resolved);
      }
    })();

    return waiter;
  };

  return {
    observe(session): void {
      if (closed) return;
      for (const earlier of Array.from(sessions)) liveClient(earlier);
      sessions.add(session);
      ensure();
    },
    reattach: (): void => ensure(),
    current: () => status,
    read,
    subscribe(listener): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    close(): void {
      closed = true;
      sessions.clear();
      const pendingRead = inFlightRead;
      inFlightRead = null;
      const current = attached;
      attached = null;
      current?.close();
      status = null;
      pendingRead?.abort();
      pendingRead?.settle(null);
      listeners.clear();
    },
  };
}

let source: DaemonExecutionStatusSource | undefined;

export function getDaemonExecutionStatus(): DaemonExecutionStatusSource {
  source ??= createDaemonExecutionStatusSource();
  return source;
}
