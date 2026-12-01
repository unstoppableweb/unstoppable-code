/**
 * The scheduler's per-job lock (CAN-7962): a session-level Postgres advisory
 * lock on one dedicated `pg` client. See docs/web-scheduled-jobs.md.
 *
 * - The two-integer form, `pg_try_advisory_lock(7962, hashtext(key))` with
 *   the key `canopy_scheduler_job_<id>`. That key space doesn't overlap the
 *   single-`bigint` locks the memory worker takes, and 7962 is not a class id
 *   another two-integer lock uses (the space notifications take 3615 and
 *   3616).
 * - The lock belongs to the client's session, so the client needs a direct
 *   Postgres session. It does not work through a transaction-mode pooler.
 * - On a connection error the client is dropped and the next use reconnects.
 *   Postgres releases that session's locks, so a release for a lock taken on
 *   an earlier connection is skipped.
 *
 * It stops two schedulers running one job at the same moment. It does not
 * stop a second scheduler repeating a slot the first has finished, so the
 * supported topology is one scheduler replica.
 */
import { safeErrorMeta } from '@canopy/backend-logging';
import { Client } from 'pg';
import type {
  SchedulerLockAttempt,
  SchedulerLockPort,
  SchedulerLogger,
} from './runner';

/** The first key of the scheduler's two-integer advisory locks. */
export const SCHEDULER_LOCK_CLASS_ID = 7962;

/** The string hashed into a job's lock key. */
export function schedulerLockKey(jobId: string): string {
  return `canopy_scheduler_job_${jobId}`;
}

const TRY_LOCK = `SELECT pg_try_advisory_lock(${SCHEDULER_LOCK_CLASS_ID}, hashtext($1)) AS acquired`;
const UNLOCK = `SELECT pg_advisory_unlock(${SCHEDULER_LOCK_CLASS_ID}, hashtext($1)) AS released`;

export interface PgSchedulerLock extends SchedulerLockPort {
  /** Opens the connection now, so startup fails on an unreachable database. */
  connect(): Promise<void>;
  /** Ends the connection; Postgres releases any lock still held. */
  close(): Promise<void>;
}

export interface PgSchedulerLockOptions {
  connectionString: string;
  logger: SchedulerLogger;
}

export function createPgSchedulerLock(
  options: PgSchedulerLockOptions,
): PgSchedulerLock {
  const { logger } = options;
  let client: Client | undefined;
  let connecting: Promise<Client> | undefined;
  let generation = 0;
  let closed = false;
  // One query at a time: jobs that fire on the same minute share the client,
  // and `pg` deprecates overlapping queries on one client.
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(task: () => Promise<T>): Promise<T> => {
    const next = queue.then(task, task);
    queue = next.catch(() => undefined);
    return next;
  };

  const drop = (dropped: Client): void => {
    if (client !== dropped) return;
    client = undefined;
    dropped.end().catch(() => undefined);
  };

  const open = (): Promise<Client> => {
    if (closed) return Promise.reject(new Error('Scheduler lock is closed'));
    if (client !== undefined) return Promise.resolve(client);
    connecting ??= (async (): Promise<Client> => {
      const next = new Client({ connectionString: options.connectionString });
      next.on('error', (error: Error) => {
        logger.warn('scheduler.lock_connection_lost', safeErrorMeta(error));
        drop(next);
      });
      try {
        await next.connect();
      } catch (error) {
        await next.end().catch(() => undefined);
        throw error;
      }
      generation += 1;
      client = next;
      return next;
    })().finally(() => {
      connecting = undefined;
    });
    return connecting;
  };

  return {
    async connect(): Promise<void> {
      await open();
    },
    async close(): Promise<void> {
      closed = true;
      const current = client ?? (await connecting?.catch(() => undefined));
      client = undefined;
      if (current !== undefined) await current.end();
    },
    async tryAcquire(jobId: string): Promise<SchedulerLockAttempt> {
      let session: Client;
      try {
        session = await open();
      } catch (error) {
        return { status: 'unavailable', error };
      }
      const takenOn = generation;
      const key = schedulerLockKey(jobId);
      let acquired: boolean;
      try {
        const result = await serial(() =>
          session.query<{ acquired: boolean }>(TRY_LOCK, [key]),
        );
        acquired = result.rows[0]?.acquired === true;
      } catch (error) {
        drop(session);
        return { status: 'unavailable', error };
      }
      if (!acquired) return { status: 'held' };
      return {
        status: 'acquired',
        release: async (): Promise<void> => {
          // A lock taken on an earlier connection died with its session.
          if (takenOn !== generation || client !== session) return;
          try {
            await serial(() => session.query(UNLOCK, [key]));
          } catch (error) {
            drop(session);
            throw error;
          }
        },
      };
    },
  };
}
