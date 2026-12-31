import { addAbortListener } from 'node:events';

export const MAX_WATCHDOG_TIMEOUT_MS = 2_147_483_647;

export type PreparationStepResult<T> =
  | { readonly status: 'resolved'; readonly value: T }
  | { readonly status: 'aborted' };

export type WorkerWatchdogReason = 'startup_timeout' | 'timeout';

export interface PreparationStepOptions<T> {
  readonly onLateResolve?: (value: T) => Promise<void> | void;
}

function normalizeError(error: unknown): Error {
  try {
    if (error instanceof Error) return error;
    return new Error(String(error));
  } catch {
    return new Error('Operation rejected with a non-stringifiable value.');
  }
}

function validateTimeoutMs(value: number, name: string): number {
  if (!Number.isFinite(value) || value < 0 || value > MAX_WATCHDOG_TIMEOUT_MS) {
    throw new RangeError(
      `${name} must be a finite number in [0, ${MAX_WATCHDOG_TIMEOUT_MS}].`,
    );
  }
  return value;
}

function invokeObserver(
  callback: () => Promise<void> | void,
  onError?: (error: unknown) => void,
): void {
  try {
    void Promise.resolve(callback()).catch((error: unknown) => {
      onError?.(error);
    });
  } catch (error: unknown) {
    onError?.(error);
  }
}

/**
 * Races an uncooperative preparation await (such as a stalled `resolveCwd`
 * call that ignores `AbortSignal`) against `signal`. When `signal` aborts
 * first, the step settles immediately with `{ status: 'aborted' }`; if the
 * underlying promise later resolves, `onLateResolve` cleans up any acquired
 * resource, and a late rejection never becomes an unhandled rejection.
 */
export function awaitPreparationStep<T>(
  work: Promise<T>,
  signal: AbortSignal,
  options?: PreparationStepOptions<T>,
): Promise<PreparationStepResult<T>> {
  const handleLateResolve = (value: T): void => {
    if (!options?.onLateResolve) return;
    invokeObserver(() => options.onLateResolve?.(value));
  };

  if (signal.aborted) {
    work.then(handleLateResolve, () => undefined);
    return Promise.resolve({ status: 'aborted' });
  }

  return new Promise<PreparationStepResult<T>>((resolve, reject) => {
    let settled = false;
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      resolve({ status: 'aborted' });
    };
    const abortSub = addAbortListener(signal, onAbort);
    work.then(
      (value) => {
        abortSub[Symbol.dispose]();
        if (settled || signal.aborted) {
          handleLateResolve(value);
          if (!settled) {
            settled = true;
            resolve({ status: 'aborted' });
          }
          return;
        }
        settled = true;
        resolve({ status: 'resolved', value });
      },
      (error: unknown) => {
        abortSub[Symbol.dispose]();
        if (settled || signal.aborted) {
          if (!settled) {
            settled = true;
            resolve({ status: 'aborted' });
          }
          return;
        }
        settled = true;
        reject(normalizeError(error));
      },
    );
  });
}

export interface WorkerWatchdogOptions {
  readonly startupTimeoutMs?: number;
  readonly runTimeoutMs?: number;
  readonly isStarted?: () => boolean;
  readonly onTimeout?: (reason: WorkerWatchdogReason) => Promise<void> | void;
}

export interface WorkerSlotLease {
  readonly signal: AbortSignal;
  readonly watchdogReason: () => WorkerWatchdogReason | undefined;
  readonly isReleased: () => boolean;
  readonly armWatchdogs: (options: WorkerWatchdogOptions) => void;
  readonly clearWatchdogs: () => void;
  readonly cancel: () => void;
  /** Releases the execution slot at most once; returns true iff this call released it. */
  readonly release: () => boolean;
}

export interface WorkerSlotControllerOptions<TItem> {
  readonly defaultConcurrencyLimit?: number;
  readonly maxQueued?: number;
  /**
   * Optional upper bound on tracked executions (including executions that
   * called `lease.release()` early while still unwinding teardown). Defaults
   * to `2 * concurrencyLimit` so early slot release cannot accumulate
   * unbounded tracked executions.
   */
  readonly maxTrackedExecutions?: number;
  /**
   * Optional bounded cancellation drain delay (ms). When omitted, a cancelled
   * or timed-out execution remains charged until its teardown settles. When
   * set, an execution that stalls past this drain window releases its slot and
   * unblocks `close()` once while still observing late settlement.
   */
  readonly cancelDrainTimeoutMs?: number;
  readonly concurrencyLimit?: () => Promise<number> | number;
  readonly isCancelled?: (item: TItem) => boolean;
  readonly onQueuedCancelled?: (item: TItem) => Promise<void> | void;
  readonly onExecutionError?: (
    item: TItem,
    error: unknown,
  ) => Promise<void> | void;
  readonly onDrainTimeout?: (item: TItem) => Promise<void> | void;
  readonly execute: (
    item: TItem,
    lease: WorkerSlotLease,
  ) => Promise<void> | void;
}

const DEFAULT_CONCURRENCY_LIMIT = 4;

interface QueuedEntry<TItem> {
  readonly item: TItem;
  cancelled: boolean;
}

interface ActiveExecution<TItem> {
  readonly item: TItem;
  readonly lease: WorkerSlotLease;
  readonly drainPromise: Promise<void>;
  readonly cancelForClose: (drainMs: number | undefined) => void;
}

/**
 * Serializes queue-pump concurrency-limit reads (discarding superseded reads),
 * keeps process-owning executions charged until teardown finishes (with
 * optional bounded cancellation drain), and guarantees every admitted run
 * releases its `activeCount` slot exactly once across normal completion,
 * watchdog timeout, cancel, and sync/async throws (CAN-9909).
 */
export class WorkerSlotController<TItem> {
  private readonly defaultLimit: number;
  private readonly maxQueued: number | undefined;
  private readonly maxTrackedExecutions: number | undefined;
  private readonly cancelDrainTimeoutMs: number | undefined;
  private readonly queue: QueuedEntry<TItem>[] = [];
  private readonly activeExecutions = new Set<ActiveExecution<TItem>>();
  private activeCountValue = 0;
  private pumpScheduled = false;
  private pumpInFlight = false;
  private pumpPending = false;
  private pumpGeneration = 0;
  private closed = false;

  public constructor(
    private readonly options: WorkerSlotControllerOptions<TItem>,
  ) {
    if (options.defaultConcurrencyLimit !== undefined) {
      if (
        !Number.isFinite(options.defaultConcurrencyLimit) ||
        options.defaultConcurrencyLimit < 1
      ) {
        throw new RangeError(
          'defaultConcurrencyLimit must be a finite number >= 1.',
        );
      }
      this.defaultLimit = Math.floor(options.defaultConcurrencyLimit);
    } else {
      this.defaultLimit = DEFAULT_CONCURRENCY_LIMIT;
    }

    if (options.maxQueued !== undefined) {
      if (!Number.isFinite(options.maxQueued) || options.maxQueued < 0) {
        throw new RangeError('maxQueued must be a finite non-negative number.');
      }
      this.maxQueued = Math.floor(options.maxQueued);
    }

    if (options.maxTrackedExecutions !== undefined) {
      if (
        !Number.isFinite(options.maxTrackedExecutions) ||
        options.maxTrackedExecutions < 1
      ) {
        throw new RangeError(
          'maxTrackedExecutions must be a finite number >= 1.',
        );
      }
      this.maxTrackedExecutions = Math.floor(options.maxTrackedExecutions);
    }

    if (options.cancelDrainTimeoutMs !== undefined) {
      this.cancelDrainTimeoutMs = validateTimeoutMs(
        options.cancelDrainTimeoutMs,
        'cancelDrainTimeoutMs',
      );
    }
  }

  public get activeCount(): number {
    return this.activeCountValue;
  }

  public get trackedExecutionCount(): number {
    return this.activeExecutions.size;
  }

  public get queuedCount(): number {
    return this.queue.length;
  }

  public get isClosed(): boolean {
    return this.closed;
  }

  public enqueue(item: TItem): boolean {
    if (this.closed) return false;
    if (this.maxQueued !== undefined && this.queue.length >= this.maxQueued) {
      return false;
    }
    this.queue.push({ item, cancelled: false });
    this.schedulePump();
    return true;
  }

  public schedulePump(): void {
    if (this.closed) return;
    if (this.pumpInFlight) {
      this.pumpGeneration += 1;
      this.pumpPending = true;
      return;
    }
    if (this.pumpScheduled) return;
    this.pumpScheduled = true;
    void Promise.resolve().then(() => {
      this.pumpScheduled = false;
      void this.pumpLoop();
    });
  }

  public async close(options?: {
    readonly drainTimeoutMs?: number;
  }): Promise<void> {
    const drainMs =
      options?.drainTimeoutMs !== undefined
        ? validateTimeoutMs(options.drainTimeoutMs, 'drainTimeoutMs')
        : this.cancelDrainTimeoutMs;
    this.closed = true;
    const queued = this.queue.splice(0, this.queue.length);
    for (const entry of queued) {
      entry.cancelled = true;
      this.notifyQueuedCancelled(entry.item);
    }
    const active = [...this.activeExecutions];
    for (const entry of active) {
      entry.cancelForClose(drainMs);
    }
    await Promise.allSettled(active.map((entry) => entry.drainPromise));
  }

  private notifyQueuedCancelled(item: TItem): void {
    if (!this.options.onQueuedCancelled) return;
    invokeObserver(() => this.options.onQueuedCancelled?.(item));
  }

  private notifyExecutionError(item: TItem, error: unknown): void {
    if (!this.options.onExecutionError) return;
    invokeObserver(() => this.options.onExecutionError?.(item, error));
  }

  private async readConcurrencyLimit(): Promise<number> {
    try {
      const configured = await this.options.concurrencyLimit?.();
      if (
        typeof configured === 'number' &&
        Number.isFinite(configured) &&
        configured >= 1
      ) {
        return Math.floor(configured);
      }
    } catch {
      // Keep default concurrency limit on policy read failure.
    }
    return this.defaultLimit;
  }

  private isItemCancelled(item: TItem): boolean {
    if (!this.options.isCancelled) return false;
    try {
      return this.options.isCancelled(item);
    } catch {
      // Fail closed on predicate error rather than executing a cancelled item.
      return true;
    }
  }

  private isQueuedItemCancelled(entry: QueuedEntry<TItem>): boolean {
    if (entry.cancelled) return true;
    return this.isItemCancelled(entry.item);
  }

  private async pumpLoop(): Promise<void> {
    if (this.closed || this.pumpInFlight) return;
    this.pumpInFlight = true;
    let verifiedHead: QueuedEntry<TItem> | undefined;
    let invalidatedReads = 0;
    try {
      do {
        this.pumpPending = false;
        if (this.closed || this.queue.length === 0) break;
        const readGen = this.pumpGeneration;
        const limit = await this.readConcurrencyLimit();
        if (this.closed) break;
        // Discard a superseded limit read before admitting any worker.
        if (this.pumpGeneration !== readGen) {
          this.pumpPending = true;
          invalidatedReads += 1;
          if (invalidatedReads >= 4) {
            invalidatedReads = 0;
            await new Promise<void>((resolve) => {
              setImmediate(resolve);
            });
          }
          continue;
        }
        invalidatedReads = 0;
        const maxTracked =
          this.maxTrackedExecutions ??
          (limit <= Number.MAX_SAFE_INTEGER / 2
            ? limit * 2
            : Number.MAX_SAFE_INTEGER);
        let refreshedHeadForRead = false;
        while (
          !this.closed &&
          this.pumpGeneration === readGen &&
          this.activeCountValue < limit &&
          this.activeExecutions.size < maxTracked &&
          this.queue.length > 0
        ) {
          const next = this.queue[0];
          if (!next) break;
          if (next === verifiedHead) {
            verifiedHead = undefined;
            if (next.cancelled || this.closed) {
              break;
            }
          } else {
            verifiedHead = undefined;
            const cancelled = this.isQueuedItemCancelled(next);
            if (next.cancelled || this.closed) {
              break;
            }
            if (cancelled) {
              if (this.queue[0] === next) {
                this.queue.shift();
              }
              next.cancelled = true;
              this.notifyQueuedCancelled(next.item);
              continue;
            }
            if (this.pumpGeneration !== readGen) {
              // Carry this head check across the fresh policy read so a
              // predicate that always calls schedulePump() cannot spin forever.
              verifiedHead = next;
              refreshedHeadForRead = true;
              this.pumpPending = true;
              break;
            }
          }
          if (this.queue[0] === next) {
            this.queue.shift();
          }
          this.admit(next.item);
        }
        if (!refreshedHeadForRead) {
          verifiedHead = undefined;
        }
      } while (!this.closed && this.pumpPending && this.queue.length > 0);
    } finally {
      this.pumpInFlight = false;
      if (!this.closed && this.pumpPending && this.queue.length > 0) {
        this.pumpPending = false;
        this.schedulePump();
      }
    }
  }

  private admit(item: TItem): void {
    const abortController = new AbortController();
    let released = false;
    let drained = false;
    let reason: WorkerWatchdogReason | undefined;
    let startupTimer: ReturnType<typeof setTimeout> | undefined;
    let runTimer: ReturnType<typeof setTimeout> | undefined;
    let watchdogGeneration = 0;
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    let drainDeadlineMs: number | undefined;
    const entryRef: { current: ActiveExecution<TItem> | undefined } = {
      current: undefined,
    };
    let resolveDrain!: () => void;
    const drainPromise = new Promise<void>((resolve) => {
      resolveDrain = resolve;
    });

    const clearWatchdogs = (): void => {
      watchdogGeneration += 1;
      if (startupTimer !== undefined) {
        clearTimeout(startupTimer);
        startupTimer = undefined;
      }
      if (runTimer !== undefined) {
        clearTimeout(runTimer);
        runTimer = undefined;
      }
    };

    const clearDrainTimer = (): void => {
      if (drainTimer !== undefined) {
        clearTimeout(drainTimer);
        drainTimer = undefined;
      }
    };

    const finishDrain = (notifyPump = false): void => {
      if (drained) return;
      drained = true;
      drainDeadlineMs = undefined;
      clearDrainTimer();
      let removed = false;
      if (entryRef.current !== undefined) {
        removed = this.activeExecutions.delete(entryRef.current);
      }
      if (removed && notifyPump) {
        this.schedulePump();
      }
      resolveDrain();
    };

    const release = (): boolean => {
      if (released) return false;
      released = true;
      clearWatchdogs();
      this.activeCountValue = Math.max(0, this.activeCountValue - 1);
      this.schedulePump();
      return true;
    };

    const startBoundedDrain = (timeoutMs: number): void => {
      if (drained) return;
      const targetDeadline = performance.now() + timeoutMs;
      if (drainDeadlineMs !== undefined && drainDeadlineMs <= targetDeadline) {
        return;
      }
      clearDrainTimer();
      drainDeadlineMs = targetDeadline;
      drainTimer = setTimeout(() => {
        drainTimer = undefined;
        drainDeadlineMs = undefined;
        if (drained) return;
        if (this.options.onDrainTimeout) {
          invokeObserver(() => this.options.onDrainTimeout?.(item));
        }
        const releasedNow = release();
        finishDrain(!releasedNow);
      }, timeoutMs);
    };

    const cancelWithDrain = (drainMs: number | undefined): void => {
      clearWatchdogs();
      if (drainMs !== undefined) {
        startBoundedDrain(drainMs);
      }
      if (!abortController.signal.aborted) {
        abortController.abort();
      }
    };

    const triggerTimeout = (
      timeoutReason: WorkerWatchdogReason,
      onTimeout?: (r: WorkerWatchdogReason) => Promise<void> | void,
    ): void => {
      if (released || abortController.signal.aborted) return;
      reason = timeoutReason;
      clearWatchdogs();
      if (this.cancelDrainTimeoutMs !== undefined) {
        startBoundedDrain(this.cancelDrainTimeoutMs);
      }
      abortController.abort();
      if (onTimeout) {
        invokeObserver(
          () => onTimeout(timeoutReason),
          (error) => this.notifyExecutionError(item, error),
        );
      }
    };

    const lease: WorkerSlotLease = {
      signal: abortController.signal,
      watchdogReason: (): WorkerWatchdogReason | undefined => reason,
      isReleased: (): boolean => released,
      clearWatchdogs,
      armWatchdogs: (watchdogOptions): void => {
        const startupMs =
          watchdogOptions.startupTimeoutMs !== undefined
            ? validateTimeoutMs(
                watchdogOptions.startupTimeoutMs,
                'startupTimeoutMs',
              )
            : undefined;
        const runMs =
          watchdogOptions.runTimeoutMs !== undefined
            ? validateTimeoutMs(watchdogOptions.runTimeoutMs, 'runTimeoutMs')
            : undefined;
        clearWatchdogs();
        const armedGeneration = watchdogGeneration;
        if (released || abortController.signal.aborted) return;
        if (startupMs !== undefined) {
          startupTimer = setTimeout(() => {
            if (
              armedGeneration !== watchdogGeneration ||
              released ||
              abortController.signal.aborted
            ) {
              return;
            }
            let started = false;
            try {
              started = watchdogOptions.isStarted?.() === true;
            } catch {
              started = false;
            }
            if (
              armedGeneration !== watchdogGeneration ||
              released ||
              abortController.signal.aborted
            ) {
              return;
            }
            if (!started) {
              triggerTimeout('startup_timeout', watchdogOptions.onTimeout);
            }
          }, startupMs);
        }
        if (runMs !== undefined) {
          runTimer = setTimeout(() => {
            if (
              armedGeneration === watchdogGeneration &&
              !released &&
              !abortController.signal.aborted
            ) {
              triggerTimeout('timeout', watchdogOptions.onTimeout);
            }
          }, runMs);
        }
      },
      cancel: (): void => {
        cancelWithDrain(this.cancelDrainTimeoutMs);
      },
      release,
    };

    const entry: ActiveExecution<TItem> = {
      item,
      lease,
      drainPromise,
      cancelForClose: cancelWithDrain,
    };
    entryRef.current = entry;
    this.activeCountValue += 1;
    this.activeExecutions.add(entry);

    void Promise.resolve()
      .then(() => {
        if (
          this.closed ||
          abortController.signal.aborted ||
          this.isItemCancelled(item) ||
          this.closed ||
          abortController.signal.aborted
        ) {
          this.notifyQueuedCancelled(item);
          return undefined;
        }
        return this.options.execute(item, lease);
      })
      .catch((error: unknown) => {
        this.notifyExecutionError(item, error);
      })
      .finally(() => {
        const releasedNow = release();
        finishDrain(!releasedNow);
      });
  }
}
