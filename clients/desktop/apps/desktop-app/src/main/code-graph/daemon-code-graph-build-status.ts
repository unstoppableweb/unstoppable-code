import type { CanopyClientStreamHandle } from '@canopy/core-client';
import type { CodeGraphBuildStatusChangedEvent } from '@canopy/desktop-shared/types';
import type { WorkerCodeGraphEventsItem } from '@canopy/protocol/canopy-core';
import type { CodeGraphBuildStatus } from './build-runner';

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
  observe(session: DaemonCodeGraphBuildStatusSession): void;
  isBuilding(key: string): boolean;
  close(): void;
}

export interface DaemonCodeGraphBuildStatusHost {
  isMainBuilding(key: string): boolean;
  observeMain(
    observer: (key: string, status: CodeGraphBuildStatus) => void,
  ): () => void;
  send(event: CodeGraphBuildStatusChangedEvent): void;
  onLeaseActive(listener: () => void): () => void;
}

export function createDaemonCodeGraphBuildStatusSource(
  host: DaemonCodeGraphBuildStatusHost,
): DaemonCodeGraphBuildStatusSource {
  const sessions = new Set<DaemonCodeGraphBuildStatusSession>();
  const refused = new WeakSet<StatusClient>();
  let ended = new WeakSet<StatusClient>();
  const building = new Map<string, CodeGraphBuildStatusChangedEvent>();
  let attached: { client: StatusClient; close(): void } | null = null;
  let opening: StatusClient | null = null;
  let closed = false;
  let stopObservingMain: (() => void) | null = null;
  const stopFollowingLeases = host.onLeaseActive(() => {
    ended = new WeakSet<StatusClient>();
    ensure();
  });

  const onMainStatus = (key: string, status: CodeGraphBuildStatus): void => {
    if (status !== 'idle') return;
    const event = building.get(key);
    if (event !== undefined) host.send(event);
  };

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

export function installDaemonCodeGraphBuildStatusHost(
  host: DaemonCodeGraphBuildStatusHost,
): DaemonCodeGraphBuildStatusSource {
  source ??= createDaemonCodeGraphBuildStatusSource(host);
  return source;
}

export function isDaemonCodeGraphBuilding(key: string): boolean {
  return source?.isBuilding(key) === true;
}

export function closeDaemonCodeGraphBuildStatus(): void {
  source?.close();
}
