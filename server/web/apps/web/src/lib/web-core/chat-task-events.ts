// ---------------------------------------------------------------------------
// `core.chat.task.events` over the cloud chat change feed (CAN-4185).
//
// One item per committed batch of any chat in a cowork task the caller can
// see, as `core.workspace.list` lists its projects: an invalidation signal
// naming the task, which the client re-reads with `core.chat.task.list`. A
// cursorless open yields one `resync` first, and a cursor older than the
// retained batches asks the client to list again.
//
// Batch ids are one global bigserial, so they can commit out of order. An
// id is taken by the feed trigger at commit, so a late one lands within
// moments of the ids around it, however long its transaction ran. Each wake
// reads the ids above a floor, skipping those this stream already sent: the
// floor is the newest id the stream saw at least a few seconds earlier (never
// above the highest it sent), so a late commit is still delivered once on a
// live stream. The pump only sends a cursor above the last one, so a cursor
// is the batch id scaled by `SLOTS`, and a late batch takes the next free
// sequence below the next id.
// A resume (the pump restoring a subscription from its acknowledged cursor)
// cannot tell which late batches the client already holds, nor whether
// batches after the cursor were pruned since, so it always yields a `resync`
// first, above every late sequence that band is likely to have used.
// ---------------------------------------------------------------------------

import 'server-only';
import {
  CORE_CHAT_TASK_STREAM_DEFINITIONS,
  type CanopyStreamCursor,
} from '@canopy/protocol/canopy-core';
import type { z } from 'zod';
import { isRealtimeStreamEnabled } from '@/lib/realtime/route-support';
import type { VisibleTaskBatch } from '@/lib/web-core/chat-feed';
import type { WebCoreSession } from '@/lib/web-core/connections';
import {
  defineWebCoreStream,
  refuse,
  type WebCoreDomainOperation,
  type WebCoreError,
  type WebCoreStreamFrame,
  type WebCoreStreamStart,
} from '@/lib/web-core/operations';

const EVENTS = CORE_CHAT_TASK_STREAM_DEFINITIONS['core.chat.task.events'];
type EventsParams = z.output<typeof EVENTS.params>;
type Item = Extract<WebCoreStreamFrame, { readonly kind: 'item' }>;

/** Its own epoch: a `core.chat.events` revision is not a batch position. */
export const TASK_EVENTS_CURSOR_EPOCH = 'web-core-task-events-1';
/** Sequences per batch id: room for late batches below the next id. */
export const TASK_EVENTS_SLOTS = 1024;
/** How long after the stream sees an id a lower one may still commit. */
export const TASK_EVENTS_WINDOW_MS = 5_000;
/** Ids below the newest that may still be committing when a stream starts. */
const OPENING_LATE_IDS = 1_000;
const MAX_IN_FLIGHT = 256;
const PAGE = 100;

export interface TaskFeedSource {
  /** The oldest and newest retained batch ids; 0 when none is retained. */
  bounds(): Promise<{ oldest: number; newest: number }>;
  /**
   * Up to `limit` batches of the tasks `userId` can see (in `workspaceId`
   * when set) with an id after `after` and not in `exclude`, in id order.
   */
  batches(
    userId: number,
    workspaceId: string | null,
    window: {
      readonly after: number;
      readonly exclude: readonly number[];
      readonly limit: number;
    },
  ): Promise<readonly VisibleTaskBatch[]>;
  /** Wakes `next` on any task's next committed batch (or a poll). */
  watch(): { next(signal: AbortSignal): Promise<void>; close(): void };
  now(): number;
}

const at = (sequence: number): CanopyStreamCursor => ({
  daemonEpoch: TASK_EVENTS_CURSOR_EPOCH,
  sequence,
});

const relist = (message: string): WebCoreError =>
  refuse('failed_precondition', message, {
    code: 'core.chat.snapshotRequired',
    retry: { kind: 'after_refresh', resource: 'core.chat.task.list' },
  });

const workspaceOf = (scope: EventsParams['scope']): string | null =>
  scope === 'all' ? null : scope.workspaceId.toLowerCase();

async function open(
  source: TaskFeedSource,
  params: EventsParams,
): Promise<WebCoreStreamStart> {
  const { oldest, newest } = await source.bounds();
  const cursor = params.cursor ?? null;
  if (cursor === null) {
    const from = at(newest * TASK_EVENTS_SLOTS);
    const occurredAt = new Date(source.now()).toISOString();
    return {
      from,
      acceptedCursor: null,
      maxInFlight: MAX_IN_FLIGHT,
      first: {
        kind: 'item',
        cursor: at(from.sequence + 1),
        itemId: `resync:${String(newest)}`,
        occurredAt,
        item: { kind: 'resync' },
      },
    };
  }
  const high = Math.floor(cursor.sequence / TASK_EVENTS_SLOTS);
  if (
    cursor.daemonEpoch !== TASK_EVENTS_CURSOR_EPOCH ||
    high > newest ||
    // A gap before the oldest retained batch may hold pruned ones.
    (oldest > 0 && high < oldest - 1)
  )
    throw relist('The cursor is not a retained position of this stream.');
  return { from: cursor, acceptedCursor: cursor, maxInFlight: MAX_IN_FLIGHT };
}

async function* frames(
  source: TaskFeedSource,
  context: {
    readonly session: WebCoreSession;
    readonly params: unknown;
    readonly from: CanopyStreamCursor;
    readonly signal: AbortSignal;
    readonly first?: Item;
  },
): AsyncGenerator<WebCoreStreamFrame> {
  const stored = EVENTS.params.safeParse(context.params);
  if (!stored.success)
    throw refuse('internal', 'The subscription params are unreadable.');
  const userId = context.session.user.id;
  const workspaceId = workspaceOf(stored.data.scope);
  let last = context.first?.cursor.sequence ?? context.from.sequence;
  let high = Math.floor(last / TASK_EVENTS_SLOTS);
  /** Ids above the floor sent (or held before this stream started). */
  const sent = new Set<number>();
  /** The newest id, as each wake saw it. */
  const seen: { readonly at: number; readonly newest: number }[] = [];
  let floor = 0;
  const read = () =>
    source.batches(userId, workspaceId, {
      after: floor,
      exclude: [...sent],
      limit: PAGE,
    });
  // Registered before the first read, so no commit in between is missed.
  const watch = source.watch();
  try {
    const { newest } = await source.bounds();
    // A resume lists again from the newest id, so its resync lands above any
    // an earlier resume sent from the same acknowledgement.
    if (context.first === undefined) high = Math.max(high, newest);
    floor = Math.max(0, Math.min(high, newest) - OPENING_LATE_IDS);
    seen.push({ at: source.now(), newest });
    // What is visible at or below the cursor: the client lists again on the
    // opening resync, or on the one a resume yields here. Both are sent only
    // after this read, so the list covers every batch it holds.
    for (;;) {
      const held = (await read()).filter((batch) => batch.id <= high);
      if (held.length === 0) break;
      for (const batch of held) sent.add(batch.id);
    }
    if (context.first !== undefined) yield context.first;
    else {
      const sequence = Math.max(
        last + 1,
        high * TASK_EVENTS_SLOTS + TASK_EVENTS_SLOTS / 2,
      );
      if (Math.floor(sequence / TASK_EVENTS_SLOTS) !== high) {
        yield end(relist('Too many late changes to place.'));
        return;
      }
      last = sequence;
      yield {
        kind: 'item',
        cursor: at(sequence),
        itemId: `resync:${String(sequence)}`,
        occurredAt: new Date(source.now()).toISOString(),
        item: { kind: 'resync' },
      };
    }
    while (!context.signal.aborted) {
      // Read before the floor moves, so a batch that committed while the
      // stream waited is read even when its wake was missed.
      const now = source.now();
      const newest = (await source.bounds()).newest;
      const batches = await read();
      for (const batch of batches) {
        if (sent.has(batch.id)) continue;
        const sequence =
          batch.id > high ? batch.id * TASK_EVENTS_SLOTS : last + 1;
        if (
          !Number.isSafeInteger(sequence) ||
          (batch.id <= high &&
            Math.floor(sequence / TASK_EVENTS_SLOTS) !== high)
        ) {
          yield end(relist('Too many late changes to place.'));
          return;
        }
        high = Math.max(high, batch.id);
        last = sequence;
        sent.add(batch.id);
        yield {
          kind: 'item',
          cursor: at(sequence),
          itemId: `task:${String(batch.id)}`,
          occurredAt: batch.createdAt.toISOString(),
          item: {
            kind: 'task',
            workspaceId: batch.workspaceId,
            worktreeId: batch.worktreeId,
            batchId: String(batch.id),
          },
        };
      }
      seen.push({ at: now, newest });
      // A full page may leave late batches above the floor unread.
      if (batches.length === PAGE) continue;
      while ((seen[1]?.at ?? now) <= now - TASK_EVENTS_WINDOW_MS) seen.shift();
      const settled = seen[0];
      if (settled !== undefined && settled.at <= now - TASK_EVENTS_WINDOW_MS)
        floor = Math.max(floor, Math.min(settled.newest, high));
      for (const id of sent) if (id <= floor) sent.delete(id);
      await watch.next(context.signal);
    }
  } finally {
    watch.close();
  }
}

function end(error: WebCoreError): WebCoreStreamFrame {
  return { kind: 'end', outcome: 'error', error: error.payload };
}

export const WEB_CORE_CHAT_TASK_EVENT_HANDLERS = { open, frames };

/** The cloud chats' feed, with Prisma loaded only when a stream runs. */
const CLOUD_TASK_FEED: TaskFeedSource = {
  bounds: async () =>
    (await import('@/lib/web-core/chat-feed')).batchIdBounds(),
  batches: async (userId, workspaceId, window) =>
    (await import('@/lib/web-core/chat-feed')).visibleTaskBatches(
      userId,
      workspaceId,
      window,
    ),
  watch() {
    // Synchronous registration; the listener module loads with the watcher.
    let watcher: ReturnType<TaskFeedSource['watch']> | null = null;
    const loaded = import('@/lib/web-core/chat-feed').then((feed) => {
      watcher = feed.watchEveryTask();
      return watcher;
    });
    return {
      next: async (signal) => (await loaded).next(signal),
      close: () => {
        if (watcher) watcher.close();
        else void loaded.then((late) => late.close());
      },
    };
  },
  now: () => Date.now(),
};

export const WEB_CORE_CHAT_TASK_EVENT_OPERATIONS: Readonly<
  Record<string, WebCoreDomainOperation>
> = {
  'core.chat.task.events': defineWebCoreStream(
    'core.chat.task.events',
    EVENTS,
    ({ params }) => open(CLOUD_TASK_FEED, params),
    (context) => frames(CLOUD_TASK_FEED, context),
    // Items reach the client only over the connection's push stream.
    isRealtimeStreamEnabled,
  ),
};
