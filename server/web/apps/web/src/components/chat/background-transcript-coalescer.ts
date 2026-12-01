/**
 * Publishes the background transcripts of a bootstrap fan-out together.
 *
 * Each transcript that lands can move its task in the rail, which is ordered
 * by last activity. The chats nobody is looking at load at low priority, a
 * few at a time, and their responses arrive tens to hundreds of milliseconds
 * apart, so publishing each one as it lands moved the rows several times in a
 * row. Arrivals within `windowMs` of the first pending one are published in
 * one go instead. The opened chat, and any chat the user opens meanwhile,
 * publishes at once (taking whatever is pending with it).
 */
export interface BackgroundTranscriptCoalescer {
  /** `publish` now when `immediate`, else with the batch it joins. */
  arrive(publish: () => void, immediate: boolean): void;
  /** Publish everything pending now. */
  flush(): void;
  /** Drop everything pending; nothing publishes afterwards. */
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
