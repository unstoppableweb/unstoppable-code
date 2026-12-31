import {
  inheritStorageAdmission,
  outsideStorageAdmission,
} from '@canopy/execution-engine/node/lib/storage-admission';
import { outsideW5LockFreeStep } from '@canopy/core-runtime/node/w5/repository-locks';

type Settled<T extends readonly unknown[]> = {
  -readonly [K in keyof T]: Awaited<T[K]>;
};

type SettledEach<T extends readonly unknown[]> = {
  -readonly [K in keyof T]: PromiseSettledResult<Awaited<T[K]>>;
};

const pending = new Map<Promise<unknown>, Promise<unknown>>();

export function settleAll<T extends readonly unknown[] | []>(
  values: T,
): Promise<Settled<T>>;
export function settleAll<T>(
  values: Iterable<T | PromiseLike<T>>,
): Promise<Awaited<T>[]>;
export async function settleAll(values: Iterable<unknown>): Promise<unknown[]> {
  let failure: { reason: unknown } | undefined;
  let iteration: { error: unknown } | undefined;
  const branches: Promise<unknown>[] = [];
  try {
    Array.from(values, (value) =>
      branches.push(
        Promise.resolve(value).catch((reason: unknown) => {
          failure ??= { reason };
          return undefined;
        }),
      ),
    );
  } catch (error) {
    iteration = { error };
  }
  const results = await Promise.all(branches);
  if (iteration) throw iteration.error;
  if (failure) throw failure.reason;
  return results;
}

export function settleEach<T extends readonly unknown[] | []>(
  values: T,
): Promise<SettledEach<T>>;
export function settleEach<T>(
  values: Iterable<T | PromiseLike<T>>,
): Promise<PromiseSettledResult<Awaited<T>>[]>;
export async function settleEach(
  values: Iterable<unknown>,
): Promise<PromiseSettledResult<unknown>[]> {
  const branches: Promise<PromiseSettledResult<unknown>>[] = [];
  try {
    Array.from(values, (value) =>
      branches.push(
        Promise.resolve(value).then(
          (fulfilled): PromiseFulfilledResult<unknown> => ({
            status: 'fulfilled',
            value: fulfilled,
          }),
          (reason: unknown): PromiseRejectedResult => ({
            status: 'rejected',
            reason,
          }),
        ),
      ),
    );
  } catch (error) {
    await Promise.all(branches);
    throw error;
  }
  return Promise.all(branches);
}

export function trackDetachedWork(start: () => PromiseLike<unknown>): void {
  const begun: { work?: Promise<unknown> } = {};
  const admitted = inheritStorageAdmission(() => {
    begun.work = Promise.resolve(outsideW5LockFreeStep(start));
    return begun.work;
  });
  const started = begun.work ?? admitted;
  if (pending.has(started)) {
    if (admitted !== started) void admitted.catch(() => undefined);
    return;
  }
  pending.set(started, admitted);
  void admitted.finally(() => pending.delete(started));
}

export function detachedWorkCallback(
  start: () => PromiseLike<unknown> | undefined,
): () => void {
  return (): void =>
    outsideStorageAdmission(() =>
      outsideW5LockFreeStep(() => {
        const work = start();
        if (work) trackDetachedWork(() => work);
      }),
    );
}

export async function settleDetachedWork(): Promise<void> {
  while (pending.size > 0) await Promise.allSettled(pending.values());
}
