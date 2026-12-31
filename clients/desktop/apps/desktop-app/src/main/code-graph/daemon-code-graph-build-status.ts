import type { CanopyClientStreamHandle } from '@canopy/core-client';
import type { CodeGraphBuildStatusChangedEvent } from '@canopy/desktop-shared/types';
import type { WorkerCodeGraphEventsItem } from '@canopy/protocol/canopy-core';
import type { CodeGraphBuildStatus } from './build-runner';

/*
 * The daemon's code graph build status in Electron main's windows (CAN-9073).
 * It rides the code-graph session Electron main already holds and never
 * opens, leases or starts one (CAN-5690's rule). While that session is live
 * it follows `worker.codeGraph.events` on its connection; a daemon that
 * refuses the stream (an older build) is not asked again on that connection.
 * A stream the daemon ends, as it does when a lease ends, is opened again on
 * the same connection once a lease is next active.
 *
 * A worktree shows as building while either host builds it, and idle only
 * when both are idle: a daemon idle is not sent while Electron main's own
 * build of that worktree runs, since that build sends its own idle. Main's
 * own statuses still reach windows
 * through its existing broadcast, so when main goes idle on a worktree the
 * daemon is building, this source sends building again in the same tick.
 * When the stream ends, worktrees the daemon last reported building go idle
 * unless main is building them, so main's status stands alone.
 *
 * This module imports types only: Electron main's host (its windows and its
 * build runner) is installed by the code-graph route, so the daemon access
 * module can close the source without loading the build runner.
 */

/** The stream the source opens, on a daemon session's connection. */
interface StatusClient {
  readonly signal: AbortSignal;
  openStream(
    name: 'worker.codeGraph.events',
    params: { cursor: null },
  ): Promise<CanopyClientStreamHandle<WorkerCodeGraphEventsItem, unknown>>;
}
export interface DaemonCodeGraphBuildStatusSession {
  readonly client: StatusClient;
  readonly lease: { readonly state: string };
}
export interface DaemonCodeGraphBuildStatusSource {
  /** Notes a live session; never opens one. */
  observe(session: DaemonCodeGraphBuildStatusSession): void;
  /** Follows an observed session again once it is live, as after its lease reconnects. */
  reattach(): void;
  /** Whether the attached daemon last reported this worktree building. */
  isBuilding(key: string): boolean;
  close(): void;
}

export interface DaemonCodeGraphBuildStatusHost {
  /** Whether Electron main's own build of this worktree runs and will send its own idle. */
  isMainBuilding(key: string): boolean;
  /** Sees each of main's statuses right after its broadcast; returns the removal. */
  observeMain(
    observer: (key: string, status: CodeGraphBuildStatus) => void,
  ): () => void;
  send(event: CodeGraphBuildStatusChangedEvent): void;
  /**
   * Each time a daemon session's lease is active on its adopted client, as
   * after a reconnect; returns the removal.
   */
  onLeaseActive(listener: () => void): () => void;
}

export function createDaemonCodeGraphBuildStatusSource(
  host: DaemonCodeGraphBuildStatusHost,
): DaemonCodeGraphBuildStatusSource {
  const sessions = new Set<DaemonCodeGraphBuildStatusSession>();
  // Connections whose daemon refused the stream: not asked again.
  const refused = new WeakSet<StatusClient>();
  // Connections whose stream ended, as when the daemon ends a lease: asked
  // again once a lease is next active, so an ending daemon is not looped on.
  let ended = new WeakSet<StatusClient>();
  // Worktrees the attached daemon last reported building, by build key.
  const building = new Map<string, CodeGraphBuildStatusChangedEvent>();
  let attached: { client: StatusClient; close(): void } | null = null;
  let opening: StatusClient | null = null;
  let closed = false;
  let stopObservingMain: (() => void) | null = null;
  const stopFollowingLeases = host.onLeaseActive(() => {
    ended = new WeakSet<StatusClient>();
    ensure();
  });

  /** Main's idle on a worktree the daemon still builds: building again. */
  const onMainStatus = (key: string, status: CodeGraphBuildStatus): void => {
    if (status !== 'idle') return;
    const event = building.get(key);
    if (event !== undefined) host.send(event);
  };

  /** Main is observed only while the daemon reports something building. */
  const syncMainObserver = (): void => {
    if (building.size > 0 && stopObservingMain === null) {
      stopObservingMain = host.observeMain(onMainStatus);
    } else if (building.size === 0 && stopObservingMain !== null) {
      stopObservingMain();
      stopObservingMain = null;
    }
  };

  const keyOf = (event: CodeGraphBuildStatusChangedEvent): string =>
    `${event.projectId}/${event.worktreeId}`;

  const take = (item: WorkerCodeGraphEventsItem): void => {
    const event: CodeGraphBuildStatusChangedEvent = {
      projectId: item.workspaceId,
      worktreeId: item.worktreeId,
      status: item.status,
    };
    const key = keyOf(event);
    if (event.status === 'building') {
      building.set(key, event);
      syncMainObserver();
      host.send(event);
      return;
    }
    building.delete(key);
    syncMainObserver();
    if (!host.isMainBuilding(key)) host.send(event);
  };

  /** Ends the daemon half: what it left building goes idle, unless main builds it. */
  const forget = (): void => {
    const left = Array.from(building.values());
    building.clear();
    syncMainObserver();
    for (const event of left) {
      if (!host.isMainBuilding(keyOf(event)))
        host.send({ ...event, status: 'idle' });
    }
  };

  const liveClient = (
    session: DaemonCodeGraphBuildStatusSession,
  ): StatusClient | null => {
    try {
      const { state } = session.lease;
      if (state === 'failed' || state === 'released') {
        sessions.delete(session);
        return null;
      }
      if (state !== 'active') return null;
      const { client } = session;
      return client.signal.aborted || refused.has(client) || ended.has(client)
        ? null
        : client;
    } catch {
      sessions.delete(session);
      return null;
    }
  };

  const detach = (client: StatusClient): void => {
    if (attached?.client !== client) return;
    const current = attached;
    attached = null;
    current.close();
    forget();
    ensure();
  };

  const open = (client: StatusClient): void => {
    opening = client;
    void client.openStream('worker.codeGraph.events', { cursor: null }).then(
      (handle) => {
        opening = null;
        if (closed || client.signal.aborted) {
          handle.close();
          if (!closed) ensure();
          return;
        }
        // A dropped connection ends the stream without an end frame.
        const lost = (): void => detach(client);
        client.signal.addEventListener('abort', lost, { once: true });
        let unsubscribe = (): void => undefined;
        attached = {
          client,
          close: (): void => {
            client.signal.removeEventListener('abort', lost);
            unsubscribe();
            handle.close();
          },
        };
        unsubscribe = handle.onFrame((frame) => {
          if (attached?.client !== client) return;
          if (frame.kind === 'item') {
            take(frame.item);
            return;
          }
          ended.add(client);
          detach(client);
        });
      },
      () => {
        opening = null;
        if (!client.signal.aborted) refused.add(client);
        ensure();
      },
    );
  };

  function ensure(): void {
    if (closed || opening) return;
    if (attached) {
      if (!attached.client.signal.aborted) return;
      detach(attached.client);
    }
    for (const session of Array.from(sessions)) {
      const client = liveClient(session);
      if (!client) continue;
      open(client);
      return;
    }
  }

  return {
    observe(session): void {
      if (closed) return;
      sessions.add(session);
      ensure();
    },
    reattach: (): void => ensure(),
    isBuilding: (key): boolean => building.has(key),
    close(): void {
      closed = true;
      stopFollowingLeases();
      sessions.clear();
      const current = attached;
      attached = null;
      current?.close();
      building.clear();
      syncMainObserver();
    },
  };
}

let source: DaemonCodeGraphBuildStatusSource | undefined;

/** Electron main's one source, created with the first host installed. */
export function installDaemonCodeGraphBuildStatusHost(
  host: DaemonCodeGraphBuildStatusHost,
): DaemonCodeGraphBuildStatusSource {
  source ??= createDaemonCodeGraphBuildStatusSource(host);
  return source;
}

/** Whether the daemon is building this worktree, as its status stream last said (CAN-9905). */
export function isDaemonCodeGraphBuilding(key: string): boolean {
  return source?.isBuilding(key) === true;
}

/** Closes Electron main's source at shutdown; nothing to close before a host is installed. */
export function closeDaemonCodeGraphBuildStatus(): void {
  source?.close();
}
