// ---------------------------------------------------------------------------
// The transaction every Slack write runs in, and its bounded retry.
// ---------------------------------------------------------------------------

import 'server-only';
import type { Prisma } from '../../../../generated/client';

/** A Slack write's transaction client. */
export type SlackTx = Prisma.TransactionClient;

/** Shared by every Slack write transaction. */
export const SLACK_WRITE_TRANSACTION = {
  maxWait: 5_000,
  timeout: 15_000,
} as const;

/** How many times a Slack transaction runs in all when Postgres aborts it. */
export const SLACK_WRITE_TRIES = 3;

/**
 * Whether Postgres aborted the transaction to break a deadlock (`40P01`) or a
 * serialization failure (`40001`): it wrote nothing, so it can run again.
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
 * Runs a whole Slack transaction again, up to `SLACK_WRITE_TRIES` times in
 * all, while Postgres aborts it as deadlocked or unserializable, after a short
 * jittered pause that grows with each try. Any other error, including a
 * refusal the transaction throws on purpose, is thrown at once. Callers pass
 * transactions that only touch the database, so a rerun is safe.
 */
export async function retrySlackWrite<T>(
  attempt: () => Promise<T>,
  sleep: (ms: number) => Promise<void> = (ms) =>
    new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<T> {
  for (let tried = 1; ; tried += 1) {
    try {
      return await attempt();
    } catch (error) {
      if (tried >= SLACK_WRITE_TRIES || !isRetryableSlackWriteError(error))
        throw error;
      await sleep(Math.round((10 + Math.random() * 40) * tried));
    }
  }
}

/** Runs one Slack write in a transaction, with `retrySlackWrite`. */
export async function inSlackWrite<T>(
  run: (tx: SlackTx) => Promise<T>,
): Promise<T> {
  const { prisma } = await import('@/lib/prisma');
  return retrySlackWrite(() =>
    prisma.$transaction(run, SLACK_WRITE_TRANSACTION),
  );
}
