export interface BackgroundTranscriptCoalescer {
  arrive(publish: () => void, immediate: boolean): void;
  flush(): void;
  dispose(): void;
}

export const BACKGROUND_TRANSCRIPT_WINDOW_MS = 250;

export function createBackgroundTranscriptCoalescer({
  windowMs = BACKGROUND_TRANSCRIPT_WINDOW_MS,
  schedule = (run, delayMs) => {
    const timer = setTimeout(run, delayMs);
    return () => clearTimeout(timer);
  },
}: {
  readonly windowMs?: number;
  readonly schedule?: (run: () => void, delayMs: number) => () => void;
} = {}): BackgroundTranscriptCoalescer {
  let pending: (() => void)[] = [];
  let cancelTimer: (() => void) | null = null;
  let disposed = false;

  const flush = (): void => {
    cancelTimer?.();
    cancelTimer = null;
    const batch = pending;
    pending = [];
    for (const publish of batch) publish();
  };

  return {
    arrive(publish, immediate): void {
      if (disposed) return;
      if (immediate) {
        flush();
        publish();
        return;
      }
      pending.push(publish);
      cancelTimer ??= schedule(flush, windowMs);
    },
    flush(): void {
      if (!disposed) flush();
    },
    dispose(): void {
      disposed = true;
      cancelTimer?.();
      cancelTimer = null;
      pending = [];
    },
  };
}
