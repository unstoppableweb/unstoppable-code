/**
 * One costly read, kept fresh and paced: every caller gets a read that started
 * after its request, and a read starts no sooner than the previous one took
 * (at least `minGapMs`, at most `maxGapMs`) after it settled, so back-to-back
 * requests hold main to about half its time in the read instead of all of
 * it. The cap keeps one pathologically slow read from holding every caller
 * back as long again.
 *
 * Contract:
 * - At most one read runs and one waits. Every call made before the waiting
 *   read starts joins it, so it serves them all with one read that began
 *   after each of their requests.
 * - A call with no read running or waiting, and the gap already over, starts
 *   a read at once.
 * - A rejection reaches every caller joined to that read and paces the next
 *   one like a result does.
 * - The waiting read starts from a continuation the first waiter registered,
 *   so it runs in that caller's async-local context, as `coalesce-fresh.ts`
 *   documents for its queued build.
 *
 * Unlike `coalesce-fresh.ts` this serves one read, not one per key: keyed
 * callers share it.
 */
export function createPacedFreshRead<T>(
  read: () => Promise<T>,
  options: { readonly minGapMs: number; readonly maxGapMs: number },
): () => Promise<T> {
  let running: Promise<void> | null = null;
  let waiting: Promise<T> | null = null;
  let nextAllowedAt = 0;

  const start = (): Promise<T> => {
    const startedAt = performance.now();
    // An async wrapper starts `read` synchronously and turns a synchronous
    // throw into a rejection.
    const result = (async (): Promise<T> => read())();
    const settled = (): void => {
      const finishedAt = performance.now();
      nextAllowedAt =
        finishedAt +
        Math.min(
          options.maxGapMs,
          Math.max(options.minGapMs, finishedAt - startedAt),
        );
      running = null;
    };
    running = result.then(settled, settled);
    return result;
  };

  // Always asynchronous, so `waiting` is assigned before it is cleared.
  const startWhenAllowed = (): Promise<T> =>
    new Promise<void>((resolve) => {
      setTimeout(resolve, Math.max(0, nextAllowedAt - performance.now()));
    }).then(() => {
      waiting = null;
      return start();
    });

  return () => {
    if (waiting) return waiting;
    if (running) {
      waiting = running.then(startWhenAllowed);
      return waiting;
    }
    if (performance.now() < nextAllowedAt) {
      waiting = startWhenAllowed();
      return waiting;
    }
    return start();
  };
}
