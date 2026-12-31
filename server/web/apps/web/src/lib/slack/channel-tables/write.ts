import 'server-only';
import type { Prisma } from '../../../../generated/client';

export type SlackTx = Prisma.TransactionClient;

export const SLACK_WRITE_TRANSACTION = {
  maxWait: 5_000,
  timeout: 15_000,
} as const;

export const SLACK_WRITE_TRIES = 3;

export function isRetryableSlackWriteError(error: unknown): boolean {
  for (let current = error, depth = 0; current && depth < 6; depth += 1) {
    if (typeof current !== 'object') return false;
    if ('code' in current && current.code === 'P2034') return true;
    const text =
      'message' in current && typeof current.message === 'string'
        ? current.message
        : '';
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

export async function inSlackWrite<T>(
  run: (tx: SlackTx) => Promise<T>,
): Promise<T> {
  const { prisma } = await import('@/lib/prisma');
  return retrySlackWrite(() =>
    prisma.$transaction(run, SLACK_WRITE_TRANSACTION),
  );
}
