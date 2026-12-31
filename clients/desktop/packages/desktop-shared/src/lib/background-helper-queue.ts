import type {
  BackgroundHelperPriority,
  HelperQueue,
} from '@canopy/core-runtime/node/agent/helpers';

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

export interface BackgroundHelperQueueCapacity {
  readonly slots: () => number;
  readonly lanes: Readonly<Partial<Record<BackgroundHelperPriority, string>>>;
}

export class BackgroundHelperQueue implements HelperQueue {
  private nextSequence = 0;
  private drainScheduled = false;
  private readonly running = new Set<PendingBackgroundHelperTask>();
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
    private readonly capacity: BackgroundHelperQueueCapacity = {
      slots: (): number => 1,
      lanes: {},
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
        if (this.pending.length === 0 && this.drainTimer !== null) {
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

  resetForTests(): void {
    if (this.drainTimer !== null) clearTimeout(this.drainTimer);
    for (const entry of this.pending.splice(0, this.pending.length)) {
      entry.cleanup();
    }
    this.nextSequence = 0;
    this.drainScheduled = false;
    this.running.clear();
    this.shuttingDown = false;
    this.drainTimer = null;
    this.delays = { initialMs: 0, interTaskMs: 0 };
  }

  private scheduleDrain(delayMs = 0): void {
    if (this.shuttingDown || this.drainScheduled || !this.hasRunnableTask())
      return;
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

  private mayRun(entry: PendingBackgroundHelperTask): boolean {
    const lane = this.capacity.lanes[entry.priority];
    if (lane === undefined) return true;
    for (const { priority } of this.running)
      if (this.capacity.lanes[priority] === lane) return false;
    return true;
  }

  private hasRunnableTask(): boolean {
    return (
      this.running.size < this.capacity.slots() &&
      this.pending.some((entry) => this.mayRun(entry))
    );
  }

  private takeRunnableTask(): PendingBackgroundHelperTask | undefined {
    if (this.running.size >= this.capacity.slots()) return undefined;
    this.pending.sort(
      (left, right) =>
        left.priority - right.priority || left.sequence - right.sequence,
    );
    for (;;) {
      const index = this.pending.findIndex((entry) => this.mayRun(entry));
      if (index === -1) return undefined;
      const [entry] = this.pending.splice(index, 1);
      if (entry === undefined) return undefined;
      entry.cleanup();
      if (!entry.signal?.aborted) return entry;
      entry.reject(abortedHelperError(entry.signal));
    }
  }

  private async drain(): Promise<void> {
    if (this.shuttingDown) return;
    const entry = this.takeRunnableTask();
    if (!entry) return;
    this.running.add(entry);
    this.scheduleDrain(this.delays.interTaskMs);
    try {
      await entry.run();
    } finally {
      this.running.delete(entry);
      this.scheduleDrain(this.delays.interTaskMs);
    }
  }
}
