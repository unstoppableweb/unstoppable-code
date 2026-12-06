// ---------------------------------------------------------------------------
// Copies Slack's existing rows into the channel tables (CAN-9008): every row
// written before the dual-write reached it, by an older build during the
// rolling deploy or before it. Operator-only; see
// `scripts/slack-channel-tables.md`.
//
// - Batched: each batch is one short transaction over at most `batchSize`
//   source rows, read `FOR NO KEY UPDATE` by the same mirror statements the live
//   writes use, so a batch and a live write of the same row take turns and
//   the copy always carries the row's latest state.
// - Idempotent: a copy is an upsert by Slack's own keys, so a rerun, or a
//   live write's own mirror, writes the same values. An open follow-up
//   window, a pending task result, a tracked row and a live dispatch or
//   reply claim (token and lease) are columns of the copied rows, so they
//   survive as they are.
// - Resumable: batches walk each table by id and report their cursor; a run
//   can start a table after an id.
// - Also removes copies whose source is gone (rows an older build swept
//   without mirroring), so the verification reads equal afterwards.
// ---------------------------------------------------------------------------

import { Prisma } from '../../../../generated/client';
import { idsFilter } from './filters';
import { lockSlackRows, retrySlackWrite, slackEventLock } from './locks';
import {
  countMirroredAttemptsGone,
  countMirroredOrphans,
  deleteMirroredEventsGone,
  deleteMirroredNoticesGone,
  mirrorDispatches,
  mirrorEvents,
  mirrorLinks,
  mirrorNotices,
  mirrorUserLinkAttempts,
  type SlackMirrorDb,
  type SlackTableSet,
} from './mirror-sql';

/** A batch's transaction: the mirror's statements and a key read. */
export interface SlackBackfillTx extends SlackMirrorDb {
  $queryRaw<T = unknown>(query: Prisma.Sql): Promise<T>;
}

/** What the backfill needs: reads, and one transaction per batch. */
export interface SlackBackfillDb {
  $queryRaw<T = unknown>(query: Prisma.Sql): Promise<T>;
  $transaction<T>(
    fn: (tx: SlackBackfillTx) => Promise<T>,
    options?: { readonly maxWait?: number; readonly timeout?: number },
  ): Promise<T>;
}

export const SLACK_BACKFILL_STEPS = [
  'links',
  'events',
  'dispatches',
  'notices',
  'attempts',
  'orphans',
] as const;

export type SlackBackfillStep = (typeof SLACK_BACKFILL_STEPS)[number];

export interface SlackBackfillOptions {
  /** The set copied from; `slack` until the flag flips. */
  readonly from: SlackTableSet;
  readonly batchSize: number;
  /** Only these steps, in the fixed order; all by default. */
  readonly steps?: readonly SlackBackfillStep[];
  /** Start the first step after this source id (resume). */
  readonly afterId?: bigint;
  /**
   * The most rows the `attempts` and `orphans` steps may each delete from
   * the set that isn't `from`. A step that would delete more refuses before
   * deleting anything: on a healthy dual-written database there is next to
   * nothing to delete, so a large count means the direction is wrong (the
   * copies would be deleting the authority's rows).
   */
  readonly maxDeletes: number;
  /** Pause between batches, to bound the load. */
  readonly pauseMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly onBatch?: (progress: SlackBackfillProgress) => void;
}

export interface SlackBackfillProgress {
  readonly step: SlackBackfillStep;
  readonly rows: number;
  /** The last source id copied: resume with `afterId`. */
  readonly cursor: string | null;
}

/** A deleting step that would remove more rows than `maxDeletes` allows. */
export class SlackBackfillRefusal extends Error {
  constructor(
    readonly step: 'attempts' | 'orphans',
    readonly wouldDelete: number,
    readonly maxDeletes: number,
  ) {
    super(
      `slack backfill ${step} would delete ${wouldDelete} rows (max ${maxDeletes})`,
    );
    this.name = 'SlackBackfillRefusal';
  }
}

async function guardDeletes(
  db: SlackBackfillDb,
  step: 'attempts' | 'orphans',
  options: SlackBackfillOptions,
): Promise<void> {
  const max = options.maxDeletes;
  const wouldDelete =
    step === 'attempts'
      ? await countMirroredAttemptsGone(db, options.from)
      : await countMirroredOrphans(db, options.from);
  if (wouldDelete > max) throw new SlackBackfillRefusal(step, wouldDelete, max);
}

export interface SlackBackfillResult {
  readonly copied: { readonly [S in SlackBackfillStep]: number };
}

/** Bounded by the mirror's own statements; generous for one batch. */
const BATCH_TRANSACTION = { maxWait: 10_000, timeout: 120_000 } as const;

const SOURCE_TABLE: {
  readonly [S in 'links' | 'events' | 'dispatches' | 'notices']: {
    readonly [F in SlackTableSet]: string;
  };
} = {
  links: { slack: 'slack_account_links', channel: 'channel_account_links' },
  events: { slack: 'slack_events', channel: 'channel_events' },
  dispatches: {
    slack: 'slack_mention_dispatches',
    channel: 'channel_dispatches',
  },
  notices: { slack: 'slack_setup_notices', channel: 'channel_setup_notices' },
};

async function nextIds(
  db: SlackBackfillDb,
  table: string,
  from: SlackTableSet,
  after: bigint,
  limit: number,
): Promise<bigint[]> {
  const slackOnly =
    from === 'channel' ? Prisma.sql`AND "channel" = 'slack'` : Prisma.empty;
  const rows = await db.$queryRaw<{ id: bigint }[]>(Prisma.sql`
    SELECT "id"::bigint AS "id" FROM ${Prisma.raw(`"${table}"`)}
     WHERE "id" > ${after} ${slackOnly}
     ORDER BY "id" LIMIT ${limit}
  `);
  return rows.map((row) => row.id);
}

/**
 * One batch in its own transaction. A batch and a live bulk write (a wake,
 * a stop) can each lock several rows and meet in opposite orders; Postgres
 * then aborts one, which wrote nothing, and the batch runs again.
 */
function inBatch<T>(
  db: SlackBackfillDb,
  fn: (tx: SlackBackfillTx) => Promise<T>,
  options: { readonly maxWait?: number; readonly timeout?: number },
): Promise<T> {
  return retrySlackWrite(() => db.$transaction(fn, options), 5);
}

async function eventKeysOf(
  tx: SlackBackfillTx,
  table: string,
  from: SlackTableSet,
  ids: readonly bigint[],
): Promise<{ teamId: string; appId: string; eventId: string }[]> {
  const columns =
    from === 'slack'
      ? Prisma.sql`"team_id" AS "team", "app_id" AS "app", "event_id" AS "event"`
      : Prisma.sql`split_part("realm", ':', 1) AS "team",
                   split_part("realm", ':', 2) AS "app", "event_key" AS "event"`;
  const rows = await tx.$queryRaw<
    { team: string; app: string; event: string }[]
  >(
    Prisma.sql`SELECT ${columns} FROM ${Prisma.raw(`"${table}"`)}
                WHERE "id" = ANY(${ids.map(String)}::bigint[])`,
  );
  return rows.map((row) => ({
    teamId: row.team,
    appId: row.app,
    eventId: row.event,
  }));
}

async function copyById(
  db: SlackBackfillDb,
  step: 'links' | 'events' | 'dispatches' | 'notices',
  options: SlackBackfillOptions,
  after: bigint,
): Promise<number> {
  const mirror = {
    links: mirrorLinks,
    events: mirrorEvents,
    dispatches: mirrorDispatches,
    notices: mirrorNotices,
  }[step];
  let cursor = after;
  let total = 0;
  for (;;) {
    const ids = await nextIds(
      db,
      SOURCE_TABLE[step][options.from],
      options.from,
      cursor,
      options.batchSize,
    );
    if (ids.length === 0) return total;
    await inBatch(
      db,
      async (tx) => {
        // A batch of events or dispatch rows takes each event's lock first, in
        // a fixed order, as every live write of an event's rows does: the two
        // then take turns instead of waiting on each other's row locks.
        if (step === 'events' || step === 'dispatches') {
          const keys = await eventKeysOf(
            tx,
            SOURCE_TABLE[step][options.from],
            options.from,
            ids,
          );
          await lockSlackRows(tx, keys.map(slackEventLock));
        }
        await mirror(tx, options.from, idsFilter(ids));
      },
      BATCH_TRANSACTION,
    );
    total += ids.length;
    cursor = ids[ids.length - 1] ?? cursor;
    options.onBatch?.({ step, rows: ids.length, cursor: cursor.toString() });
    await pause(options);
  }
}

async function copyAttempts(
  db: SlackBackfillDb,
  options: SlackBackfillOptions,
): Promise<number> {
  // Attempts and intents live minutes; each account's are made equal at
  // once, copies and deletions together.
  const users = await db.$queryRaw<{ user_id: number }[]>(Prisma.sql`
    SELECT "user_id" FROM "slack_link_attempts"
    UNION SELECT "user_id" FROM "slack_connect_intents"
    UNION SELECT "user_id" FROM "channel_link_attempts"
     WHERE "channel" = 'slack'
    ORDER BY "user_id"
  `);
  let total = 0;
  for (let i = 0; i < users.length; i += options.batchSize) {
    const batch = users.slice(i, i + options.batchSize);
    await inBatch(
      db,
      async (tx) => {
        for (const { user_id: userId } of batch) {
          await mirrorUserLinkAttempts(tx, options.from, userId);
        }
      },
      BATCH_TRANSACTION,
    );
    total += batch.length;
    options.onBatch?.({
      step: 'attempts',
      rows: batch.length,
      cursor: String(batch[batch.length - 1]?.user_id ?? ''),
    });
    await pause(options);
  }
  return total;
}

async function removeOrphans(
  db: SlackBackfillDb,
  options: SlackBackfillOptions,
): Promise<number> {
  // Every copy whose source is gone, whatever its age.
  const everything = new Date(Date.now() + 24 * 60 * 60_000);
  let total = 0;
  for (const remove of [deleteMirroredEventsGone, deleteMirroredNoticesGone]) {
    for (;;) {
      const removed = await inBatch(
        db,
        async (tx) =>
          countingDb(tx, (counted) =>
            remove(counted, options.from, everything, options.batchSize),
          ),
        BATCH_TRANSACTION,
      );
      total += removed;
      options.onBatch?.({ step: 'orphans', rows: removed, cursor: null });
      if (removed < options.batchSize) break;
      await pause(options);
    }
  }
  return total;
}

/** Runs `fn` over a client that sums the rows its statements changed. */
async function countingDb(
  tx: SlackMirrorDb,
  fn: (db: SlackMirrorDb) => Promise<void>,
): Promise<number> {
  let changed = 0;
  await fn({
    $executeRaw: async (query) => {
      const count = await tx.$executeRaw(query);
      changed += count;
      return count;
    },
  });
  return changed;
}

async function pause(options: SlackBackfillOptions): Promise<void> {
  if (options.pauseMs !== undefined && options.pauseMs > 0) {
    await (options.sleep ?? defaultSleep)(options.pauseMs);
  }
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Runs the backfill's steps in order. */
export async function backfillSlackChannelTables(
  db: SlackBackfillDb,
  options: SlackBackfillOptions,
): Promise<SlackBackfillResult> {
  const steps = SLACK_BACKFILL_STEPS.filter(
    (step) => options.steps === undefined || options.steps.includes(step),
  );
  const copied = {
    links: 0,
    events: 0,
    dispatches: 0,
    notices: 0,
    attempts: 0,
    orphans: 0,
  };
  let first = true;
  for (const step of steps) {
    const after = first ? (options.afterId ?? BigInt(0)) : BigInt(0);
    first = false;
    switch (step) {
      case 'links':
      case 'events':
      case 'dispatches':
      case 'notices':
        copied[step] = await copyById(db, step, options, after);
        break;
      case 'attempts':
        await guardDeletes(db, 'attempts', options);
        copied.attempts = await copyAttempts(db, options);
        break;
      case 'orphans':
        await guardDeletes(db, 'orphans', options);
        copied.orphans = await removeOrphans(db, options);
        break;
    }
  }
  return { copied };
}
