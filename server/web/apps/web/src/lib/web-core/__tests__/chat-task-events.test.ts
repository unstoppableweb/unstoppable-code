import type { CanopyStreamCursor } from '@canopy/protocol/canopy-core';
import {
  TASK_EVENTS_WINDOW_MS,
  WEB_CORE_CHAT_TASK_EVENT_HANDLERS,
  type TaskFeedSource,
} from '../chat-task-events';
import type { WebCoreStreamFrame } from '../operations';
import { webCoreTestSession } from './outcome';

const { open, frames } = WEB_CORE_CHAT_TASK_EVENT_HANDLERS;
const PROJECT = '00000000-0000-4000-8000-0000000000a1';
const TASK_A = '00000000-0000-4000-8000-0000000000b1';
const TASK_B = '00000000-0000-4000-8000-0000000000b2';

interface Row {
  readonly id: number;
  readonly userId: number;
  readonly worktreeId: string;
  readonly createdAt: Date;
}

/**
 * The feed as Postgres holds it: batch rows owned by a user, a NOTIFY on
 * every commit, and a clock. Rows may commit out of id order.
 */
class Feed implements TaskFeedSource {
  readonly rows: Row[] = [];
  clock = 1_000_000;
  private readonly wakers = new Set<() => void>();

  /**
   * A committed batch of `worktreeId`, as the feed trigger writes it: its
   * creation time is when its transaction started, `startedAgoMs` earlier.
   */
  commit(id: number, worktreeId: string, userId = 1, startedAgoMs = 0): void {
    this.commitUnannounced(id, worktreeId, userId, startedAgoMs);
    for (const wake of this.wakers) wake();
  }

  /** A commit whose NOTIFY no listener received (a listener reconnect). */
  commitUnannounced(
    id: number,
    worktreeId: string,
    userId = 1,
    startedAgoMs = 0,
  ): void {
    this.rows.push({
      id,
      userId,
      worktreeId,
      createdAt: new Date(this.clock - startedAgoMs),
    });
  }

  async bounds() {
    const ids = this.rows.map((row) => row.id);
    return {
      oldest: ids.length > 0 ? Math.min(...ids) : 0,
      newest: ids.length > 0 ? Math.max(...ids) : 0,
    };
  }

  async batches(
    userId: number,
    workspaceId: string | null,
    window: { after: number; exclude: readonly number[]; limit: number },
  ) {
    return this.rows
      .filter(
        (row) =>
          row.userId === userId &&
          (workspaceId === null || workspaceId === PROJECT) &&
          row.id > window.after &&
          !window.exclude.includes(row.id),
      )
      .sort((left, right) => left.id - right.id)
      .slice(0, window.limit)
      .map((row) => ({
        id: row.id,
        workspaceId: PROJECT,
        worktreeId: row.worktreeId,
        createdAt: row.createdAt,
      }));
  }

  watch() {
    let pending = false;
    let resolve: (() => void) | null = null;
    const wake = (): void => {
      pending = true;
      resolve?.();
    };
    this.wakers.add(wake);
    return {
      next: async (signal: AbortSignal) => {
        if (!pending && !signal.aborted)
          await new Promise<void>((done) => {
            resolve = done;
            signal.addEventListener('abort', () => done(), { once: true });
          });
        pending = false;
        resolve = null;
      },
      close: () => {
        this.wakers.delete(wake);
      },
    };
  }

  now(): number {
    return this.clock;
  }
}

type Item = Extract<WebCoreStreamFrame, { kind: 'item' }>;

/** One stream subscription for user 1 (unless given), pulled item by item. */
async function subscribe(
  feed: Feed,
  cursor: CanopyStreamCursor | null = null,
  userId = 1,
) {
  const params = { scope: 'all' as const, cursor };
  const start = await open(feed, params);
  const controller = new AbortController();
  const stream = frames(feed, {
    session: webCoreTestSession(userId),
    params,
    from: start.from,
    signal: controller.signal,
    ...(start.first === undefined ? {} : { first: start.first }),
  });
  const take = async (): Promise<Item> => {
    const next = await stream.next();
    if (next.done || next.value.kind !== 'item')
      throw new Error('The stream ended.');
    return next.value;
  };
  return {
    take,
    close: async () => {
      controller.abort();
      await stream.return(undefined);
    },
  };
}

/** Whether `promise` settles within a few event loop turns. */
async function settles(promise: Promise<unknown>): Promise<boolean> {
  let settled = false;
  void promise.then(
    () => (settled = true),
    () => (settled = true),
  );
  for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
  return settled;
}

describe('core.chat.task.events (CAN-4185)', () => {
  it('a chat created through the REST service yields a task item live', async () => {
    const feed = new Feed();
    feed.commit(10, TASK_A);
    const stream = await subscribe(feed);
    // A cursorless open first asks for a full list.
    expect((await stream.take()).item).toEqual({ kind: 'resync' });
    const pending = stream.take();
    expect(await settles(pending)).toBe(false);
    // The create's insert commits the new task's first batch.
    feed.commit(11, TASK_B);
    expect((await pending).item).toEqual({
      kind: 'task',
      workspaceId: PROJECT,
      worktreeId: TASK_B,
      batchId: '11',
    });
    await stream.close();
  });

  it("a followed task's send and stop yield items for that task", async () => {
    const feed = new Feed();
    feed.commit(10, TASK_A);
    const stream = await subscribe(feed);
    await stream.take();
    // A core.chat.events stream follows task B, so the send's and the stop's
    // Core changes fold into its feed.
    feed.commit(11, TASK_B);
    feed.commit(12, TASK_B);
    const sent = await stream.take();
    const stopped = await stream.take();
    expect([sent.item, stopped.item]).toEqual([
      { kind: 'task', workspaceId: PROJECT, worktreeId: TASK_B, batchId: '11' },
      { kind: 'task', workspaceId: PROJECT, worktreeId: TASK_B, batchId: '12' },
    ]);
    await stream.close();
  });

  it('a resume from a cursor yields no item twice', async () => {
    const feed = new Feed();
    feed.commit(10, TASK_A);
    const first = await subscribe(feed);
    await first.take();
    feed.commit(11, TASK_A);
    feed.commit(12, TASK_B);
    await first.take();
    const held = await first.take();
    await first.close();
    // Within the re-read window, as a quick reconnect is.
    feed.clock += 1_000;
    const resumed = await subscribe(feed, held.cursor);
    // Recent batches sit at or below the cursor, so it lists again first.
    const resync = await resumed.take();
    expect(resync.item).toEqual({ kind: 'resync' });
    const pending = resumed.take();
    expect(await settles(pending)).toBe(false);
    feed.commit(13, TASK_A);
    const next = await pending;
    expect(next.item).toMatchObject({ batchId: '13' });
    expect(next.cursor.sequence).toBeGreaterThan(resync.cursor.sequence);
    expect(await settles(resumed.take())).toBe(false);
    await resumed.close();
  });

  it('a late lower batch id inside the window is still delivered once', async () => {
    const feed = new Feed();
    feed.commit(10, TASK_A);
    const stream = await subscribe(feed);
    await stream.take();
    feed.commit(20, TASK_A);
    const newer = await stream.take();
    // Id 19 was taken first but commits after 20, still inside the window.
    feed.clock += TASK_EVENTS_WINDOW_MS - 1_000;
    feed.commit(19, TASK_B);
    const late = await stream.take();
    expect(late.item).toMatchObject({ worktreeId: TASK_B, batchId: '19' });
    // The pump only sends a cursor above the last one.
    expect(late.cursor.sequence).toBeGreaterThan(newer.cursor.sequence);
    feed.commit(21, TASK_A);
    const after = await stream.take();
    expect(after.item).toMatchObject({ batchId: '21' });
    expect(after.cursor.sequence).toBeGreaterThan(late.cursor.sequence);
    expect(await settles(stream.take())).toBe(false);
    await stream.close();
  });

  it('a late batch from a long transaction is delivered', async () => {
    const feed = new Feed();
    feed.commit(10, TASK_A);
    const stream = await subscribe(feed);
    await stream.take();
    feed.commit(20, TASK_A);
    await stream.take();
    // Id 19's transaction started a minute ago and commits just after 20.
    feed.commit(19, TASK_B, 1, 60_000);
    expect((await stream.take()).item).toMatchObject({ batchId: '19' });
    await stream.close();
  });

  it('a late batch whose wake was missed is read before the floor passes it', async () => {
    const feed = new Feed();
    feed.commit(10, TASK_A);
    const stream = await subscribe(feed);
    await stream.take();
    feed.commit(20, TASK_A);
    await stream.take();
    // Id 19 commits late inside the window, but its NOTIFY is lost.
    feed.clock += 1_000;
    feed.commitUnannounced(19, TASK_B);
    // The next wake comes after the window has passed id 20.
    feed.clock += TASK_EVENTS_WINDOW_MS;
    feed.commit(21, TASK_A);
    const items = [await stream.take(), await stream.take()];
    expect(items.map((each) => each.item)).toMatchObject([
      { batchId: '19' },
      { batchId: '21' },
    ]);
    await stream.close();
  });

  it('more late batches than one read holds are all delivered', async () => {
    const feed = new Feed();
    feed.commit(10, TASK_A);
    const stream = await subscribe(feed);
    await stream.take();
    feed.commit(500, TASK_A);
    await stream.take();
    // More late ids than a page commit inside the window, unannounced.
    feed.clock += 1_000;
    for (let id = 300; id <= 410; id += 1) feed.commitUnannounced(id, TASK_B);
    feed.clock += TASK_EVENTS_WINDOW_MS;
    feed.commit(501, TASK_A);
    const delivered: string[] = [];
    for (let index = 0; index < 112; index += 1) {
      const next = await stream.take();
      if (next.item && typeof next.item === 'object' && 'batchId' in next.item)
        delivered.push(String(next.item.batchId));
    }
    expect(delivered).toHaveLength(112);
    expect(delivered).toContain('410');
    expect(delivered.at(-1)).toBe('501');
    await stream.close();
  });

  it('a late batch committed after the opening resync is delivered', async () => {
    const feed = new Feed();
    feed.commit(10, TASK_A);
    feed.commit(20, TASK_A);
    const stream = await subscribe(feed);
    expect((await stream.take()).item).toEqual({ kind: 'resync' });
    // The client has re-listed; id 19 commits late, after that read.
    feed.commit(19, TASK_B);
    expect((await stream.take()).item).toMatchObject({ batchId: '19' });
    await stream.close();
  });

  it('a late batch sent but not acknowledged before a reconnect is not lost', async () => {
    const feed = new Feed();
    feed.commit(10, TASK_A);
    const first = await subscribe(feed);
    await first.take();
    feed.commit(20, TASK_A);
    const acknowledged = await first.take();
    feed.commit(19, TASK_B);
    expect((await first.take()).item).toMatchObject({ batchId: '19' });
    // The push stream drops before the client acknowledges batch 19.
    await first.close();
    const resumed = await subscribe(feed, acknowledged.cursor);
    // The resume cannot tell which late batches the client holds.
    const next = await resumed.take();
    expect(next.item).toEqual({ kind: 'resync' });
    expect(next.cursor.sequence).toBeGreaterThan(acknowledged.cursor.sequence);
    await resumed.close();
  });

  it('a resume after the window still lists again before later items', async () => {
    const feed = new Feed();
    feed.commit(10, TASK_A);
    const first = await subscribe(feed);
    await first.take();
    feed.commit(20, TASK_A);
    const acknowledged = await first.take();
    feed.commit(19, TASK_B);
    await first.take();
    await first.close();
    // The client reconnects long after batch 19 left the window, and the
    // pump restores the subscription without reopening it.
    feed.clock += 60_000;
    const resumed = await subscribe(feed, acknowledged.cursor);
    expect((await resumed.take()).item).toEqual({ kind: 'resync' });
    await resumed.close();
  });

  it("a repeated resume's resync is newer than the one before", async () => {
    const feed = new Feed();
    feed.commit(10, TASK_A);
    const first = await subscribe(feed);
    await first.take();
    feed.commit(20, TASK_A);
    const acknowledged = await first.take();
    await first.close();
    const resumed = await subscribe(feed, acknowledged.cursor);
    const resync = await resumed.take();
    await resumed.close();
    // The resync's acknowledgement is lost; batches commit meanwhile.
    feed.commitUnannounced(19, TASK_B);
    feed.commitUnannounced(30, TASK_A, 2);
    const again = await subscribe(feed, acknowledged.cursor);
    const next = await again.take();
    expect(next.item).toEqual({ kind: 'resync' });
    // The client holds the first resync, so it must not drop this one.
    expect(next.cursor.sequence).toBeGreaterThan(resync.cursor.sequence);
    await again.close();
  });

  it("another user's batches never appear", async () => {
    const feed = new Feed();
    feed.commit(10, TASK_A);
    const stream = await subscribe(feed);
    await stream.take();
    feed.commit(11, TASK_B, 2);
    feed.commit(12, TASK_A, 1);
    expect((await stream.take()).item).toMatchObject({ batchId: '12' });
    expect(await settles(stream.take())).toBe(false);
    await stream.close();
  });
});
