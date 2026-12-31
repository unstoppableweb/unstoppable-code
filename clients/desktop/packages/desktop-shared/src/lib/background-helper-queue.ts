import type {
  BackgroundHelperPriority,
  HelperQueue,
} from '@canopy/core-runtime/node/agent/helpers';

// A short macrotask gap prevents a queue of completed helpers from turning
// into a continuous child-process spawn train. It is deliberately unrelated
// to foreground agent state: helpers keep progressing while agents run.
export const DEFAULT_BACKGROUND_HELPER_INITIAL_DELAY_MS = 1_000;
export const DEFAULT_BACKGROUND_HELPER_INTER_TASK_DELAY_MS = 500;

export const BACKGROUND_HELPER_QUEUE_SHUTDOWN_MESSAGE =
  'Background helper queue is shutting down';
export const BACKGROUND_HELPER_QUEUE_ABORTED_MESSAGE =
  'Background helper task was aborted';

function abortedHelperError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  const error = new Error(BACKGROUND_HELPER_QUEUE_ABORTED_MESSAGE);
  error.name = 'AbortError';
  return error;
}

interface PendingBackgroundHelperTask {
  priority: BackgroundHelperPriority;
  sequence: number;
  signal?: AbortSignal;
  cleanup: () => void;
  run: () => Promise<void>;
  reject: (error: Error) => void;
}

/**
 * Runs background LLM helpers one at a time. Pending work is priority
 * ordered, while an already-running helper is allowed to finish. Pending
 * entries whose `signal` aborts before they start are dropped immediately so
 * cleanup callers never wait behind unrelated queued tasks. Foreground
 * agents do not gate this queue and are never enqueued into it. Each host
 * process owns one instance.
 */
export class BackgroundHelperQueue implements HelperQueue {
  private nextSequence = 0;
  private drainScheduled = false;
  private taskRunning = false;
  private shuttingDown = false;
  private drainTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly pending: PendingBackgroundHelperTask[] = [];
  private readonly shutdownError = new Error(
    BACKGROUND_HELPER_QUEUE_SHUTDOWN_MESSAGE,
  );

  constructor(
    private delays: { initialMs: number; interTaskMs: number } = {
      initialMs: DEFAULT_BACKGROUND_HELPER_INITIAL_DELAY_MS,
      interTaskMs: DEFAULT_BACKGROUND_HELPER_INTER_TASK_DELAY_MS,
    },
  ) {}

  enqueue<T>(options: {
    priority: BackgroundHelperPriority;
    task: () => Promise<T>;
    signal?: AbortSignal;
  }): Promise<T> {
    if (this.shuttingDown) return Promise.reject(this.shutdownError);
    if (options.signal?.aborted) {
      return Promise.reject(abortedHelperError(options.signal));
    }
    const promise = new Promise<T>((resolve, reject) => {
      const signal = options.signal;
      const onAbort = (): void => {
        const index = this.pending.indexOf(entry);
        if (index === -1) return;
        this.pending.splice(index, 1);
        entry.cleanup();
        if (
          this.pending.length === 0 &&
          !this.taskRunning &&
          this.drainTimer !== null
        ) {
          clearTimeout(this.drainTimer);
          this.drainTimer = null;
          this.drainScheduled = false;
        }
        reject(
          signal
            ? abortedHelperError(signal)
            : new Error(BACKGROUND_HELPER_QUEUE_ABORTED_MESSAGE),
        );
      };
      const cleanup = (): void => {
        signal?.removeEventListener('abort', onAbort);
      };
      const entry: PendingBackgroundHelperTask = {
        priority: options.priority,
        sequence: this.nextSequence++,
        ...(signal ? { signal } : {}),
        cleanup,
        reject,
        run: async (): Promise<void> => {
          try {
            resolve(await options.task());
          } catch (error) {
            reject(
              error instanceof Error
                ? error
                : Object.assign(new Error(String(error)), { cause: error }),
            );
          }
        },
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.pending.push(entry);
    });
    this.scheduleDrain(this.delays.initialMs);
    return promise;
  }

  /**
   * Permanently stops the queue during teardown. Already-running work is
   * left for the provider/session cleanup sweep, while queued work is
   * rejected so callers do not retain promises that never settle.
   */
  shutdown(): void {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    if (this.drainTimer !== null) {
      clearTimeout(this.drainTimer);
      this.drainTimer = null;
    }
    this.drainScheduled = false;
    for (const entry of this.pending.splice(0, this.pending.length)) {
      entry.cleanup();
      entry.reject(this.shutdownError);
    }
  }

  /** Test support: clears all state and switches to zero delays. */
  resetForTests(): void {
    if (this.drainTimer !== null) clearTimeout(this.drainTimer);
    for (const entry of this.pending.splice(0, this.pending.length)) {
      entry.cleanup();
    }
    this.nextSequence = 0;
    this.drainScheduled = false;
    this.taskRunning = false;
    this.shuttingDown = false;
    this.drainTimer = null;
    // Test callers need deterministic promise flushing, not wall-clock waits.
    this.delays = { initialMs: 0, interTaskMs: 0 };
  }

  private scheduleDrain(delayMs = 0): void {
    if (this.shuttingDown || this.drainScheduled || this.taskRunning) return;
    this.drainScheduled = true;
    const start = (): void => {
      this.drainScheduled = false;
      this.drainTimer = null;
      if (this.shuttingDown) return;
      void this.drain();
    };
    if (delayMs > 0) {
      this.drainTimer = setTimeout(start, delayMs);
    } else {
      queueMicrotask(start);
    }
  }

  private async drain(): Promise<void> {
    if (this.shuttingDown || this.taskRunning) return;
    this.pending.sort(
      (left, right) =>
        left.priority - right.priority || left.sequence - right.sequence,
    );
    let entry: PendingBackgroundHelperTask | undefined;
    while ((entry = this.pending.shift()) !== undefined) {
      entry.cleanup();
      if (entry.signal?.aborted) {
        entry.reject(abortedHelperError(entry.signal));
        continue;
      }
      break;
    }
    if (!entry) return;
    this.taskRunning = true;
    try {
      await entry.run();
    } finally {
      this.taskRunning = false;
      if (!this.shuttingDown && this.pending.length > 0) {
        this.scheduleDrain(this.delays.interTaskMs);
      }
    }
  }
}
