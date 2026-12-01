// A gate must never be re-entered from a task that already holds one of its
// slots. Waiting on the same gate from inside that task can self-deadlock.

const DEFAULT_DB_QUERY_CONCURRENCY = 6;

export interface ConcurrencyGate {
  run<T>(task: () => Promise<T>): Promise<T>;
}

export function createConcurrencyGate(limit: number): ConcurrencyGate {
  const concurrency = Math.max(1, Math.floor(limit));
  const waiters: Array<() => void> = [];
  let active = 0;

  const acquire = async (): Promise<void> => {
    if (active < concurrency) {
      active += 1;
      return;
    }

    await new Promise<void>((resolve) => {
      waiters.push(resolve);
    });
  };

  const release = (): void => {
    const next = waiters.shift();
    if (next) {
      next();
      return;
    }
    active -= 1;
  };

  return {
    async run<T>(task: () => Promise<T>): Promise<T> {
      await acquire();
      try {
        return await task();
      } finally {
        release();
      }
    },
  };
}

/** Default bound for database query fan-out, read fresh for each caller. */
export function defaultQueryConcurrency(): number {
  const configured = Number(process.env.CANOPY_DB_QUERY_CONCURRENCY);
  return Number.isFinite(configured) && configured > 0
    ? Math.max(1, Math.floor(configured))
    : DEFAULT_DB_QUERY_CONCURRENCY;
}

/** Pass-through gate for callers that intentionally do not bound work. */
export const UNBOUNDED_GATE: ConcurrencyGate = {
  run<T>(task: () => Promise<T>): Promise<T> {
    return task();
  },
};
