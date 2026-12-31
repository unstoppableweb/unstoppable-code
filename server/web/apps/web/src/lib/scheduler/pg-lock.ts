import { safeErrorMeta } from '@canopy/backend-logging';
import { Client } from 'pg';
import type {
  SchedulerLockAttempt,
  SchedulerLockPort,
  SchedulerLogger,
} from './runner';

export const SCHEDULER_LOCK_CLASS_ID = 7962;

export function schedulerLockKey(jobId: string): string {
  return `canopy_scheduler_job_${jobId}`;
}

const TRY_LOCK = `SELECT pg_try_advisory_lock(${SCHEDULER_LOCK_CLASS_ID}, hashtext($1)) AS acquired`;
const UNLOCK = `SELECT pg_advisory_unlock(${SCHEDULER_LOCK_CLASS_ID}, hashtext($1)) AS released`;

export interface PgSchedulerLock extends SchedulerLockPort {
  connect(): Promise<void>;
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
