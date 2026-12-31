import type { CanopyClientStreamHandle } from '@canopy/core-client';
import type {
  WorkerCodeGraphBuildCancelParams,
  WorkerCodeGraphBuildCancelResult,
  WorkerCodeGraphBuildQueue,
  WorkerCodeGraphBuildQueueEventsItem,
  WorkerCodeGraphBuildQueueUpdateParams,
} from '@canopy/protocol/canopy-core';

interface QueueClient {
  readonly signal: AbortSignal;
  openStream(
    name: 'worker.codeGraph.buildQueue.events',
    params: { cursor: null },
  ): Promise<
    CanopyClientStreamHandle<WorkerCodeGraphBuildQueueEventsItem, unknown>
  >;
  instruction(
    name: 'worker.codeGraph.buildQueue.update',
    params: WorkerCodeGraphBuildQueueUpdateParams,
    options: { metadata: { idempotencyKey: string } },
  ): Promise<WorkerCodeGraphBuildQueue>;
  instruction(
    name: 'worker.codeGraph.build.cancel',
    params: WorkerCodeGraphBuildCancelParams,
    options: { metadata: { idempotencyKey: string } },
  ): Promise<WorkerCodeGraphBuildCancelResult>;
}
export interface DaemonCodeGraphQueueSession {
  readonly client: QueueClient;
  readonly lease: { readonly state: string };
}
export interface DaemonCodeGraphQueueSource {
  observe(session: DaemonCodeGraphQueueSession): void;
  current(): WorkerCodeGraphBuildQueue | null;
  client(): QueueClient | null;
  note(queue: WorkerCodeGraphBuildQueue): void;
  subscribe(listener: () => void): () => void;
  reattach(): void;
  followLeases(subscribe: (listener: () => void) => () => void): void;
  close(): void;
}

export function createDaemonCodeGraphQueueSource(): DaemonCodeGraphQueueSource {
  const sessions = new Set<DaemonCodeGraphQueueSession>();
  const listeners = new Set<() => void>();
  const refused = new WeakSet<QueueClient>();
  let ended = new WeakSet<QueueClient>();
  let attached: { client: QueueClient; close(): void } | null = null;
  let opening: QueueClient | null = null;
  let queue: WorkerCodeGraphBuildQueue | null = null;
  let closed = false;
  let unfollow: (() => void) | null = null;

  const notify = (): void => {
    for (const listener of Array.from(listeners)) {
      try {
        listener();
      } catch {}
    }
  };

  const take = (next: WorkerCodeGraphBuildQueue): void => {
    if (queue !== null && next.revision <= queue.revision) return;
    queue = next;
    notify();
  };

  const liveClient = (
    session: DaemonCodeGraphQueueSession,
  ): QueueClient | null => {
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

  const detach = (client: QueueClient): void => {
    if (attached?.client !== client) return;
    const current = attached;
    attached = null;
    current.close();
    queue = null;
    notify();
    ensure();
  };

  const open = (client: QueueClient): void => {
    opening = client;
    void client
      .openStream('worker.codeGraph.buildQueue.events', { cursor: null })
      .then(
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
          queue = null;
          unsubscribe = handle.onFrame((frame) => {
            if (attached?.client !== client) return;
            if (frame.kind === 'item') {
              take(frame.item.queue);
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

  const reattach = (): void => {
    if (closed) return;
    ended = new WeakSet<QueueClient>();
    ensure();
  };

  return {
    observe(session): void {
      if (closed) return;
      sessions.add(session);
      ensure();
    },
    current: () => (attached === null ? null : queue),
    client: () => attached?.client ?? null,
    note(next): void {
      if (attached === null) return;
      take(next);
    },
    subscribe(listener): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    reattach,
    followLeases(subscribe): void {
      if (closed || unfollow) return;
      unfollow = subscribe(() => reattach());
    },
    close(): void {
      unfollow?.();
      unfollow = null;
      closed = true;
      sessions.clear();
      const current = attached;
      attached = null;
      current?.close();
      queue = null;
      listeners.clear();
    },
  };
}

let source: DaemonCodeGraphQueueSource | undefined;

export function getDaemonCodeGraphQueue(): DaemonCodeGraphQueueSource {
  source ??= createDaemonCodeGraphQueueSource();
  return source;
}
