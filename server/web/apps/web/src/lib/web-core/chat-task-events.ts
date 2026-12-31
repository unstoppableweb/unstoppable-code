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

export const TASK_EVENTS_CURSOR_EPOCH = 'web-core-task-events-1';
export const TASK_EVENTS_SLOTS = 1024;
export const TASK_EVENTS_WINDOW_MS = 5_000;
const OPENING_LATE_IDS = 1_000;
const MAX_IN_FLIGHT = 256;
const PAGE = 100;

export interface TaskFeedSource {
  bounds(): Promise<{ oldest: number; newest: number }>;
  batches(
    userId: number,
    workspaceId: string | null,
    window: {
      readonly after: number;
      readonly exclude: readonly number[];
      readonly limit: number;
    },
  ): Promise<readonly VisibleTaskBatch[]>;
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
  const sent = new Set<number>();
  const seen: { readonly at: number; readonly newest: number }[] = [];
  let floor = 0;
  const read = () =>
    source.batches(userId, workspaceId, {
      after: floor,
      exclude: [...sent],
      limit: PAGE,
    });
  const watch = source.watch();
  try {
    const { newest } = await source.bounds();
    if (context.first === undefined) high = Math.max(high, newest);
    floor = Math.max(0, Math.min(high, newest) - OPENING_LATE_IDS);
    seen.push({ at: source.now(), newest });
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
    isRealtimeStreamEnabled,
  ),
};
