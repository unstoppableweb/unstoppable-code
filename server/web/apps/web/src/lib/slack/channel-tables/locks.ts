// ---------------------------------------------------------------------------
// The advisory locks Slack's writes take (CAN-9008), and the retry of a
// write transaction Postgres aborted to break a deadlock.
//
// Every write to one event's rows (the event, its dispatch row and its
// tracked updates) takes that event's lock first, in either table set, and
// so does the backfill for each event in a batch, so those writers take
// turns. A bulk write that only touches dispatch columns (a wake, a stop)
// takes no event lock: it copies only the dispatch rows it updated, which it
// already holds. Copies read their source `FOR NO KEY UPDATE`, which doesn't
// conflict with the `KEY SHARE` a child row's insert takes on its parent.
// What can still deadlock (the flag flipping, or a copied parent another
// transaction is inserting at that moment) is rare, writes nothing, and runs
// again.
// ---------------------------------------------------------------------------

import { Prisma } from '../../../../generated/client';

/** Distinct advisory lock class for Slack rows (Slack's links use 760_601–760_602). */
const LOCK_CLASS_SLACK_ROW = 760_610;

/** Takes one row key's transaction-scoped advisory lock. */
export async function lockSlackRow(
  tx: { $executeRaw(query: Prisma.Sql): Promise<number> },
  lock: string,
): Promise<void> {
  await tx.$executeRaw(
    Prisma.sql`SELECT pg_advisory_xact_lock(${LOCK_CLASS_SLACK_ROW}::int4, hashtext(${lock}))`,
  );
}

/**
 * Takes several row keys' locks in the order of the lock values themselves
 * (`hashtext`), so two takers never take two of them in opposite orders.
 */
export async function lockSlackRows(
  tx: {
    $executeRaw(query: Prisma.Sql): Promise<number>;
    $queryRaw<T = unknown>(query: Prisma.Sql): Promise<T>;
  },
  locks: readonly string[],
): Promise<void> {
  if (locks.length === 0) return;
  const hashes = await tx.$queryRaw<{ h: number }[]>(Prisma.sql`
    SELECT DISTINCT hashtext(key) AS h
      FROM unnest(${[...locks]}::text[]) AS key
     ORDER BY h
  `);
  for (const { h } of hashes) {
    await tx.$executeRaw(
      Prisma.sql`SELECT pg_advisory_xact_lock(${LOCK_CLASS_SLACK_ROW}::int4, ${h}::int4)`,
    );
  }
}

/** The lock key of one event and everything recorded for it. */
export function slackEventLock(key: {
  readonly teamId: string;
  readonly appId: string;
  readonly eventId: string;
}): string {
  return `event:${key.teamId}:${key.appId}:${key.eventId}`;
}

/** The lock key of one sender's setup notice. */
export function slackNoticeLock(key: {
  readonly teamId: string;
  readonly appId: string;
  readonly slackUserId: string;
}): string {
  return `notice:${key.teamId}:${key.appId}:${key.slackUserId}`;
}

/**
 * Whether Postgres aborted the transaction to break a deadlock or a
 * serialization failure: the transaction wrote nothing, so it can run again.
 */
export function isRetryableSlackWriteError(error: unknown): boolean {
  for (let current = error, depth = 0; current && depth < 6; depth += 1) {
    if (typeof current !== 'object') return false;
    if ('code' in current && current.code === 'P2034') return true;
    const text =
      'message' in current && typeof current.message === 'string'
        ? current.message
        : '';
    // Prisma's raw-query errors read "Code: `40P01`. Message: ...".
    if (
      /Code: `(40P01|40001)`|deadlock detected|could not serialize access/i.test(
        text,
      )
    ) {
      return true;
    }
    if ('originalCode' in current) {
      const code = String(current.originalCode);
      if (code === '40P01' || code === '40001') return true;
    }
    current =
      'cause' in current
        ? current.cause
        : 'meta' in current &&
            typeof current.meta === 'object' &&
            current.meta !== null &&
            'driverAdapterError' in current.meta
          ? current.meta.driverAdapterError
          : undefined;
  }
  return false;
}

/**
 * Runs `attempt` again, up to `tries` times, while it fails retryably, after
 * a short jittered pause that grows with each try.
 */
export async function retrySlackWrite<T>(
  attempt: () => Promise<T>,
  tries = 3,
  sleep: (ms: number) => Promise<void> = (ms) =>
    new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<T> {
  for (let tried = 1; ; tried += 1) {
    try {
      return await attempt();
    } catch (error) {
      if (tried >= tries || !isRetryableSlackWriteError(error)) throw error;
      await sleep(Math.round((10 + Math.random() * 40) * tried));
    }
  }
}
