import {
  CanopyClientError,
  type CanopyClientQueryOptions,
  type CanopyClientStreamHandle,
} from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import type {
  CoreExecutionStatus,
  CoreExecutionStatusEventsItem,
  CoreExecutionStatusGetResult,
} from '@canopy/protocol/canopy-core';
import type { ElectronDaemonSession } from './electron-daemon-connection';
import type { ElectronDaemonClient } from './electron-daemon-host';

/*
 * The daemon's execution status for Electron main's resource monitor and
 * desktop dispatcher (CAN-5690, CAN-9907 R208). It rides the daemon sessions
 * Electron main's migrated consumers already hold and never opens, leases or
 * starts one, so it never keeps a daemon alive. While a session is live it
 * follows `core.execution.status.events` on that connection and serves
 * on-demand `core.execution.status.get` reads on macOS, Linux, and Windows.
 * A daemon that does not serve the stream or query (an older build, or one
 * without execution hosts) refuses it, and that connection is not asked again;
 * neither is one whose stream ended. With no session or status the status is
 * null and the monitor reports Electron main's accounting alone. A dropped
 * connection moves to another observed session at once; the resource monitor
 * asks again at each of its samples, so a session whose lease reconnects is
 * followed once it is live.
 */

const STATUS_GET = 'core.execution.status.get';
const STATUS_EVENTS = 'core.execution.status.events';

/**
 * Platforms where Electron main routes on-demand `core.execution.status.get`
 * reads to an observed live `core-daemon` session (CAN-9907 R208).
 */
export const DAEMON_EXECUTION_STATUS_READ_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

/**
 * Bound on an on-demand `core.execution.status.get` query so a stalled daemon
 * never hangs `resource-monitor:get-snapshot` or dispatcher reads.
 */
export const DAEMON_EXECUTION_STATUS_READ_TIMEOUT_MS = 2_000;

/** The stream and query the source calls on a daemon session's connection. */
interface StatusClient {
  readonly signal: AbortSignal;
  readonly manifest?: Pick<ElectronDaemonClient['manifest'], 'has'>;
  query(
    name: typeof STATUS_GET,
    params: Record<string, never>,
    options?: CanopyClientQueryOptions,
  ): Promise<CoreExecutionStatusGetResult>;
  openStream(
    name: typeof STATUS_EVENTS,
    params: { cursor: null },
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

export interface DaemonExecutionStatusSourceOptions {
  /** The host's platform; defaults to this host's. */
  readonly platform?: PlatformOperatingSystem | null;
  /** Platforms where `core.execution.status.get` reads route to the daemon. */
  readonly platforms?: Readonly<Record<PlatformOperatingSystem, boolean>>;
  /** Bound on each `core.execution.status.get` read in milliseconds. */
  readonly readTimeoutMs?: number;
}

export interface DaemonExecutionStatusSource {
  /** Notes a live session; never opens one. */
  observe(session: DaemonExecutionStatusSession): void;
  /**
   * Follows an observed session again once it is live, such as after its
   * lease adopted a replacement connection. Reads only local state.
   */
  reattach(): void;
  /** The daemon's last status while its stream is open or read, otherwise null. */
  current(): CoreExecutionStatus | null;
  /**
   * Reads a fresh `core.execution.status.get` status from an observed live
   * daemon session without ever opening, leasing, or starting one. Updates
   * `current()` and notifies subscribers on success; returns the last known
   * status (or null) without throwing when no session can answer.
   */
  read(options?: {
    readonly signal?: AbortSignal;
  }): Promise<CoreExecutionStatus | null>;
  subscribe(listener: DaemonExecutionStatusListener): () => void;
  close(): void;
}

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

export function createDaemonExecutionStatusSource(
  options: DaemonExecutionStatusSourceOptions = {},
): DaemonExecutionStatusSource {
  const platform =
    options.platform === undefined ? hostPlatform() : options.platform;
  const platforms = options.platforms ?? DAEMON_EXECUTION_STATUS_READ_PLATFORMS;
  const readSelected = platform !== null && platforms[platform] === true;
  const readTimeoutMs =
    options.readTimeoutMs ?? DAEMON_EXECUTION_STATUS_READ_TIMEOUT_MS;
  const sessions = new Set<DaemonExecutionStatusSession>();
  const listeners = new Set<DaemonExecutionStatusListener>();
  // Connections whose daemon refused or ended the stream.
  const settled = new WeakSet<StatusClient>();
  // Connections whose daemon lacks or refused core.execution.status.get.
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
      } catch {
        // A failing listener never stops delivery to the others.
      }
    }
  };

  /** Whether a session currently holds an active lease; forgets ended ones. */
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

  /** Reads the session's current client, forgetting an ended session on throw. */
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

  /** The session's live connection, or null; forgets an ended session. */
  const liveClient = (
    session: DaemonExecutionStatusSession,
  ): StatusClient | null => {
    if (!isSessionLeaseActive(session)) return null;
    const client = currentSessionClient(session);
    if (!client) return null;
    return client.signal.aborted || settled.has(client) ? null : client;
  };

  /**
   * Drops the stream on `client` and removes its listeners. Never opens a
   * stream itself; callers that should follow another session call ensure().
   */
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
    void client.openStream(STATUS_EVENTS, { cursor: null }).then(
      (handle) => {
        opening = null;
        if (closed || client.signal.aborted || attached) {
          handle.close();
          if (!closed) ensure();
          return;
        }
        // A dropped connection ends the stream without an end frame.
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
          // The end frame settles this connection even while its lease is
          // reconnecting or replaced, so subscribers see the stream end once.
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
      // A subscriber notified by detach may have closed the source or
      // re-entered ensure(); never open a second stream behind it.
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

    // Never start a new daemon read while an earlier one is still unresolved on
    // a live, active connection; coalesce onto it instead of stacking requests.
    if (inFlightRead) {
      const canCoalesce =
        !inFlightRead.client.signal.aborted &&
        isSessionLeaseActive(inFlightRead.session) &&
        currentSessionClient(inFlightRead.session) === inFlightRead.client;
      if (canCoalesce) {
        return waitForInFlightRead(
          inFlightRead.waiters,
          readOptions?.signal,
          readTimeoutMs,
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
    // Only aborted on source.close(), lease replacement, or connection drop;
    // wire deadlineAt bounds daemon work so timed-out waiters never stack.
    const lifecycleController = new AbortController();
    const onClientAbort = (): void => lifecycleController.abort();
    client.signal.addEventListener('abort', onClientAbort, { once: true });
    const deadlineAt = new Date(Date.now() + readTimeoutMs).toISOString();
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
      readTimeoutMs,
      () => status,
    );

    void (async (): Promise<void> => {
      let resolved: CoreExecutionStatus | null = status;
      try {
        const result = await client.query(
          STATUS_GET,
          {},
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

/** Electron main's one source, shared by the daemon access and the monitor. */
export function getDaemonExecutionStatus(): DaemonExecutionStatusSource {
  source ??= createDaemonExecutionStatusSource();
  return source;
}
