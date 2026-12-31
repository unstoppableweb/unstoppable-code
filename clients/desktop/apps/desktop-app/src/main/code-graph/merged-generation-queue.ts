import { randomUUID } from 'node:crypto';
import { CanopyClientError } from '@canopy/core-client';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  codeGraphQueueChangedError,
  codeGraphQueueOrderInvalidError,
  codeGraphQueueUnavailableError,
  createCodeGraphBuildQueueWorker,
  type CodeGraphBuildQueueWorker,
} from '@canopy/core-runtime/node/code-graph';
import {
  WORKER_CODE_GRAPH_QUEUE_MAX_ITEMS,
  type WorkerCodeGraphBuildCancelResult,
  type WorkerCodeGraphBuildQueue,
  type WorkerCodeGraphBuildQueueGetParams,
  type WorkerCodeGraphQueueItem,
} from '@canopy/protocol/canopy-core';
import {
  CODE_REVIEW_CHAT_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
} from '@canopy/desktop-shared/types';
import {
  getDaemonCodeGraphQueue,
  type DaemonCodeGraphQueueSession,
  type DaemonCodeGraphQueueSource,
} from '../canopy-runtime/daemon-code-graph-queue';
import { daemonUnreachableReason } from '../canopy-runtime/electron-daemon-connection';
import {
  cancelCodeGraphQueueItem,
  getCodeGraphBuildQueueStatus,
  reorderCodeGraphGenerationQueue,
  setCodeGraphGenerationQueueListener,
} from './build-runner';
import { connectDaemonCodeGraphQueue } from './daemon-code-graph-route';

/*
 * Electron main's generation queue (CAN-5628) is core-daemon's (CAN-9905):
 * `worker.codeGraph.buildQueue.get` on Electron main's code-graph session, or
 * the queue stream while one is open there. Plan-explore and code-review
 * placeholder workspaces still build in Electron main's scheduler (Ruling
 * 08:25 Q5) until L3's agent-host flip, so only their items are appended:
 * running items first, then queued ones, the daemon's before main's in each,
 * cut to 1,000. With no daemon the queue is unavailable; main's items alone
 * are never shown as the queue. The revision is main's counter: it moves
 * whenever either half's revision or the daemon connection changes, so a
 * restarted daemon whose revisions start again never takes a reorder made
 * against the queue before it. A reorder applies each host's items in the
 * requested order, daemon first; a later refusal after an earlier success
 * answers `queueChanged` and leaves the applied order in place.
 */

/** Electron main's own half: its scheduler's queue and controls. */
export interface LocalGenerationQueue {
  queue(): WorkerCodeGraphBuildQueue;
  reorder: CodeGraphBuildQueueWorker['reorder'];
  cancel: CodeGraphBuildQueueWorker['cancel'];
}

type QueueClient = DaemonCodeGraphQueueSession['client'];

/** A code-graph session's connection, which also answers the queue read. */
export type DaemonQueueClient = QueueClient & {
  query(
    name: 'worker.codeGraph.buildQueue.get',
    params: WorkerCodeGraphBuildQueueGetParams,
  ): Promise<WorkerCodeGraphBuildQueue>;
};

export interface MergedGenerationQueue {
  /** Throws `codeGraphQueueUnavailableError` with no daemon. */
  queue(): Promise<WorkerCodeGraphBuildQueue>;
  /** The items known without asking the daemon, for diagnostics. */
  knownItems(): readonly WorkerCodeGraphQueueItem[];
  /** Throws `codeGraphQueueChangedError` or `codeGraphQueueOrderInvalidError`. */
  reorder(
    expectedRevision: number,
    orderedQueueItemIds: readonly string[],
  ): Promise<WorkerCodeGraphBuildQueue>;
  /** Throws `codeGraphQueueItemNotFoundError` or `codeGraphQueueUnavailableError`. */
  cancel(queueItemId: string): Promise<WorkerCodeGraphBuildCancelResult>;
  /** Electron main's scheduler changed its queue. */
  noteLocalChange(): void;
  /** Called with the queue whenever its revision changes. */
  subscribe(listener: (queue: WorkerCodeGraphBuildQueue) => void): () => void;
}

type Host = 'local' | 'daemon';

interface DaemonHalf {
  readonly client: QueueClient;
  readonly queue: WorkerCodeGraphBuildQueue;
}

interface MergedView {
  readonly queue: WorkerCodeGraphBuildQueue;
  readonly local: WorkerCodeGraphBuildQueue;
  readonly daemon: DaemonHalf;
  readonly owner: ReadonlyMap<string, Host>;
  /** Queued ids not in the view, per host in host order, kept on reorder. */
  readonly cut: Readonly<Record<Host, readonly string[]>>;
}

const PLACEHOLDERS: ReadonlySet<string> = new Set([
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  CODE_REVIEW_CHAT_PROJECT_ID,
]);

const isPlaceholder = (item: WorkerCodeGraphQueueItem): boolean =>
  item.workspaceIds.some((id) => PLACEHOLDERS.has(id));

const isQueued = (item: WorkerCodeGraphQueueItem): boolean =>
  item.state === 'queued';

const queuedIds = (items: readonly WorkerCodeGraphQueueItem[]): string[] =>
  items.filter(isQueued).map((item) => item.queueItemId);

const sameOrder = (
  left: readonly string[],
  right: readonly string[],
): boolean =>
  left.length === right.length &&
  left.every((id, index) => id === right[index]);

/** A failed daemon call's refusal; a daemon that dropped answers `unreachable`. */
function daemonRefusal(
  error: unknown,
  client: QueueClient,
  unreachable: (error: unknown) => CanopyOperationError,
): unknown {
  if (daemonUnreachableReason(error) !== null || client.signal.aborted)
    return unreachable(error);
  return error instanceof CanopyClientError
    ? new CanopyOperationError(error.payload, error)
    : error;
}

const isUnavailable = (error: unknown): boolean =>
  error instanceof CanopyOperationError &&
  error.payload.code === 'worker.codeGraph.queueUnavailable';

export function createMergedGenerationQueue(input: {
  local: LocalGenerationQueue;
  daemon: DaemonCodeGraphQueueSource;
  /** Electron main's code-graph session; rejects when it can't be reached. */
  connect: () => Promise<DaemonQueueClient>;
}): MergedGenerationQueue {
  const listeners = new Set<(queue: WorkerCodeGraphBuildQueue) => void>();
  const epochs = new WeakMap<QueueClient, number>();
  let connections = 0;
  let revision = 0;
  let changeKey: string | null = null;
  let notifiedRevision: number | null = null;
  // The daemon's last answer while no stream is open on its connection.
  let answered: DaemonHalf | null = null;

  const epoch = (client: QueueClient): number => {
    let value = epochs.get(client);
    if (value === undefined) {
      value = connections += 1;
      epochs.set(client, value);
    }
    return value;
  };

  const streamed = (): DaemonHalf | null => {
    const client = input.daemon.client();
    const queue = input.daemon.current();
    return client === null || queue === null ? null : { client, queue };
  };

  const known = (): DaemonHalf | null =>
    streamed() ??
    (answered !== null && !answered.client.signal.aborted ? answered : null);

  const connect = async (): Promise<DaemonQueueClient> => {
    try {
      return await input.connect();
    } catch (error) {
      throw codeGraphQueueUnavailableError(error);
    }
  };

  /** The daemon's queue now: the open stream's, or asked on the session. */
  const read = async (): Promise<DaemonHalf> => {
    const open = streamed();
    if (open !== null) return open;
    const client = await connect();
    try {
      answered = {
        client,
        queue: await client.query('worker.codeGraph.buildQueue.get', {}),
      };
    } catch (error) {
      throw daemonRefusal(error, client, codeGraphQueueUnavailableError);
    }
    return answered;
  };

  const merge = (daemon: DaemonHalf): MergedView => {
    const local = input.local.queue();
    const key = `${epoch(daemon.client)}:${daemon.queue.revision}:${local.revision}`;
    if (key !== changeKey) {
      changeKey = key;
      revision += 1;
    }
    const shown = local.items.filter(isPlaceholder);
    const owner = new Map<string, Host>();
    for (const item of daemon.queue.items)
      owner.set(item.queueItemId, 'daemon');
    for (const item of shown) owner.set(item.queueItemId, 'local');
    const items = [
      ...daemon.queue.items.filter((item) => !isQueued(item)),
      ...shown.filter((item) => !isQueued(item)),
      ...daemon.queue.items.filter(isQueued),
      ...shown.filter(isQueued),
    ];
    const cut: Record<Host, string[]> = { local: [], daemon: [] };
    for (const item of items.slice(WORKER_CODE_GRAPH_QUEUE_MAX_ITEMS))
      if (isQueued(item))
        cut[owner.get(item.queueItemId) ?? 'local'].push(item.queueItemId);
    cut.local.push(
      ...queuedIds(local.items.filter((item) => !isPlaceholder(item))),
    );
    return {
      queue: {
        revision,
        items: items.slice(0, WORKER_CODE_GRAPH_QUEUE_MAX_ITEMS),
      },
      local,
      daemon,
      owner,
      cut,
    };
  };

  const publish = (): void => {
    const daemon = known();
    if (daemon === null) return;
    const { queue } = merge(daemon);
    if (queue.revision === notifiedRevision) return;
    notifiedRevision = queue.revision;
    for (const listener of Array.from(listeners)) {
      try {
        listener(queue);
      } catch {
        // A failing subscriber never stops delivery to the others.
      }
    }
  };

  const reorderDaemon = async (
    daemon: DaemonHalf,
    ordered: readonly string[],
  ): Promise<DaemonHalf> => {
    let queue: WorkerCodeGraphBuildQueue;
    try {
      queue = await daemon.client.instruction(
        'worker.codeGraph.buildQueue.update',
        {
          expectedRevision: daemon.queue.revision,
          orderedQueueItemIds: [...ordered],
        },
        { metadata: { idempotencyKey: randomUUID() } },
      );
    } catch (error) {
      if (
        error instanceof CanopyClientError &&
        (error.payload.code === 'worker.codeGraph.queueChanged' ||
          error.payload.code === 'worker.codeGraph.queueOrderInvalid')
      )
        throw codeGraphQueueChangedError();
      throw daemonRefusal(error, daemon.client, () =>
        codeGraphQueueChangedError(),
      );
    }
    const next = { client: daemon.client, queue };
    if (input.daemon.client() === daemon.client) input.daemon.note(queue);
    else answered = next;
    return next;
  };

  // A stream that attaches, moves or detaches replaces any earlier answer.
  input.daemon.subscribe(() => {
    answered = null;
    publish();
  });

  return {
    queue: async () => merge(await read()).queue,
    knownItems: () => {
      const daemon = known();
      return daemon === null
        ? input.local.queue().items.filter(isPlaceholder)
        : merge(daemon).queue.items;
    },
    async reorder(expectedRevision, orderedQueueItemIds) {
      let current: MergedView;
      try {
        current = merge(await read());
      } catch (error) {
        throw isUnavailable(error) ? codeGraphQueueChangedError() : error;
      }
      if (expectedRevision !== current.queue.revision)
        throw codeGraphQueueChangedError();
      const visible = queuedIds(current.queue.items);
      if (
        new Set(orderedQueueItemIds).size !== orderedQueueItemIds.length ||
        orderedQueueItemIds.length !== visible.length ||
        !visible.every((id) => orderedQueueItemIds.includes(id))
      )
        throw codeGraphQueueOrderInvalidError();
      const split: Record<Host, string[]> = { local: [], daemon: [] };
      for (const id of orderedQueueItemIds)
        split[current.owner.get(id) ?? 'local'].push(id);
      split.daemon.push(...current.cut.daemon);
      split.local.push(...current.cut.local);
      const daemon = sameOrder(
        split.daemon,
        queuedIds(current.daemon.queue.items),
      )
        ? current.daemon
        : await reorderDaemon(current.daemon, split.daemon);
      if (!sameOrder(split.local, queuedIds(current.local.items))) {
        const outcome = input.local.reorder(
          current.local.revision,
          split.local,
        );
        if (!outcome.ok)
          throw outcome.refusal === 'changed'
            ? codeGraphQueueChangedError(outcome.message)
            : codeGraphQueueOrderInvalidError(outcome.message);
      }
      return merge(daemon).queue;
    },
    async cancel(queueItemId) {
      // Main's own placeholder build cancels where it runs.
      if (
        input.local
          .queue()
          .items.some(
            (item) => item.queueItemId === queueItemId && isPlaceholder(item),
          )
      ) {
        const canceled = await input.local.cancel(queueItemId);
        if (canceled !== null) return canceled;
      }
      const client = input.daemon.client() ?? (await connect());
      try {
        return await client.instruction(
          'worker.codeGraph.build.cancel',
          { queueItemId },
          { metadata: { idempotencyKey: randomUUID() } },
        );
      } catch (error) {
        throw daemonRefusal(error, client, codeGraphQueueUnavailableError);
      }
    },
    noteLocalChange: publish,
    subscribe(listener): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

let desktop: MergedGenerationQueue | undefined;

/** Electron main's one queue, over the daemon session and its own scheduler. */
export function getDesktopGenerationQueue(): MergedGenerationQueue {
  if (desktop) return desktop;
  // Only the queue, reorder and cancel of the local half are used.
  const local = createCodeGraphBuildQueueWorker({
    queueStatus: getCodeGraphBuildQueueStatus,
    reorderQueue: reorderCodeGraphGenerationQueue,
    cancelQueueItem: cancelCodeGraphQueueItem,
    build: () => Promise.reject(codeGraphQueueUnavailableError()),
    cancelWorktree: () => Promise.reject(codeGraphQueueUnavailableError()),
  });
  const merged = createMergedGenerationQueue({
    local,
    daemon: getDaemonCodeGraphQueue(),
    connect: connectDaemonCodeGraphQueue,
  });
  setCodeGraphGenerationQueueListener(() => merged.noteLocalChange());
  desktop = merged;
  return merged;
}
