export function createPacedFreshRead<T>(
  read: () => Promise<T>,
  options: { readonly minGapMs: number; readonly maxGapMs: number },
): () => Promise<T> {
  let running: Promise<void> | null = null;
  let waiting: Promise<T> | null = null;
  let nextAllowedAt = 0;

  const start = (): Promise<T> => {
    const startedAt = performance.now();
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
