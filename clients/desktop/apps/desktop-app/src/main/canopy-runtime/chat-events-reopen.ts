const REOPEN_MIN_MS = 100;
const REOPEN_MAX_MS = 5_000;

export type OnReconnected = (listener: () => void) => Promise<() => void>;

export function untilAnyAborted(
  signals: readonly AbortSignal[],
): Promise<void> {
  return new Promise((resolve) => {
    const settle = (): void => {
      for (const signal of signals) signal.removeEventListener('abort', settle);
      resolve();
    };
    if (signals.some(({ aborted }) => aborted)) {
      settle();
      return;
    }
    for (const signal of signals)
      signal.addEventListener('abort', settle, { once: true });
  });
}

export function reopenDelayMs(attempt: number, servedMs: number): number {
  return Math.max(
    REOPEN_MIN_MS,
    Math.min(REOPEN_MIN_MS * 2 ** attempt, REOPEN_MAX_MS) - servedMs,
  );
}

export async function pauseBeforeReopen(
  signal: AbortSignal,
  delayMs: number,
  onReconnected?: OnReconnected,
): Promise<void> {
  const startedAt = performance.now();
  const paused = new AbortController();
  const finishAfter = (ms: number): ReturnType<typeof setTimeout> =>
    setTimeout(
      () => paused.abort(),
      Math.max(0, startedAt + ms - performance.now()),
    );
  let timer = finishAfter(delayMs);
  let stopListening: (() => void) | undefined;
  try {
    stopListening = await onReconnected?.(() => {
      clearTimeout(timer);
      timer = finishAfter(REOPEN_MIN_MS);
    });
    await untilAnyAborted([signal, paused.signal]);
  } finally {
    clearTimeout(timer);
    stopListening?.();
  }
}
