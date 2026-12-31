/**
 * Durable drain contract and in-process adapter for durability-ordered quit.
 *
 * `DurableDrain` isolates the shutdown runner from the underlying persistence
 * transport so the in-process chat/delta-journal drain and future transport
 * implementations plug into the same boundary.
 */

export interface DurableDrainResult {
  /** True only when all pending durable work flushed cleanly within budget. */
  readonly flushed: boolean;
  /** Number of pending durable items or targets still unconfirmed after drain. */
  readonly remaining: number;
  /** True when the drain stopped because its budget expired. */
  readonly timedOut?: boolean;
}

export interface DurableDrain {
  drain(budgetMs: number): Promise<DurableDrainResult>;
}

/**
 * A drain whose durable work can outlive `drain()` (for example after a budget
 * overrun). The runner uses these only when both are present, so the settled
 * check and the wait always agree; a plain `DurableDrain` is treated as fully
 * covered by its `drain()` promise.
 */
export interface TrackedDurableDrain extends DurableDrain {
  /** False while durable work the drain owes is still running or not started. */
  isSettled(): boolean;
  /**
   * Resolves once all durable work the drain owes has settled, finishing work
   * the budget cut short. `remainingMs` is the time left under the caller's
   * overall cap; no new write starts when too little of it is left. Waiting on
   * a write already running is not bounded here: race this against your own
   * deadline (the shutdown runner races it against the overall cap).
   */
  whenSettled(remainingMs?: number): Promise<void>;
  /**
   * Optional: durable work `whenSettled` gave up on without starting because
   * too little time was left. Not in flight, but not flushed either.
   */
  getAbandonedTargets?(): readonly string[];
  /** Optional: targets whose latest write failed, including after the budget. */
  getFailedTargets?(): readonly string[];
  /**
   * Optional: give up on durable work not yet started (moving it to the
   * abandoned list), e.g. when the caller has no time left.
   */
  abandonUnstarted?(): void;
}

/** Largest delay `setTimeout` accepts; longer budgets mean "no practical limit". */
export const MAX_TIMER_DELAY_MS = 2_147_483_647;

export function isTrackedDurableDrain(
  durableDrain: DurableDrain,
): durableDrain is TrackedDurableDrain {
  return (
    'isSettled' in durableDrain &&
    typeof durableDrain.isSettled === 'function' &&
    'whenSettled' in durableDrain &&
    typeof durableDrain.whenSettled === 'function'
  );
}

export interface InProcessDurableDrainTarget {
  readonly name: string;
  readonly drain: () => Promise<void>;
  /**
   * Optional live count of pending durable commits or journal records for this
   * target. Used to report an accurate `remaining` count if the budget expires.
   */
  readonly getPendingCount?: () => number;
  /**
   * Set when this target must not run after an earlier target failed or was
   * abandoned (for example a journal checkpoint that would clear the only
   * recovery copy of commits that were not written). It is then abandoned
   * instead of started.
   */
  readonly dependsOnEarlierTargets?: boolean;
}

export interface InProcessDurableDrainBudgetExceededDetails {
  readonly budgetMs: number;
  readonly elapsedMs: number;
  readonly remaining: number;
  readonly unfinishedTargets: readonly string[];
}

export interface InProcessDurableDrainTargetErrorDetails {
  readonly target: string;
  readonly error: unknown;
  /** True when the write failed after the drain had already returned. */
  readonly afterBudget?: boolean;
}

/** Least time left under the cap for `whenSettled` to start a cut-off target. */
export const DEFAULT_MIN_TARGET_START_MS = 500;

export interface InProcessDurableDrainOptions {
  readonly targets: readonly InProcessDurableDrainTarget[];
  /** Defaults to `DEFAULT_MIN_TARGET_START_MS`. */
  readonly minTargetStartMs?: number;
  readonly now?: () => number;
  readonly onBudgetExceeded?: (
    details: InProcessDurableDrainBudgetExceededDetails,
  ) => void;
  readonly onTargetError?: (
    details: InProcessDurableDrainTargetErrorDetails,
  ) => void;
}

export interface ChatStateDurableDrainOptions {
  /** Flushes pending durable chat commits (e.g. `() => getChatStateService().drain()`). */
  readonly drainChatState: () => Promise<void>;
  /**
   * Optional separate checkpoint step for chat-delta-journal writers when not
   * already covered by `drainChatState`.
   */
  readonly checkpointDeltaJournals?: () => Promise<void>;
  /** Optional count of pending durable chat commits still in flight. */
  readonly getPendingCommits?: () => number;
  /** Optional count of uncheckpointed chat-delta-journal records. */
  readonly getPendingJournalRecords?: () => number;
  readonly minTargetStartMs?: number;
  readonly now?: () => number;
  readonly onBudgetExceeded?: (
    details: InProcessDurableDrainBudgetExceededDetails,
  ) => void;
  readonly onTargetError?: (
    details: InProcessDurableDrainTargetErrorDetails,
  ) => void;
}

function normalizeBudgetMs(budgetMs: number): number {
  if (Number.isNaN(budgetMs)) {
    return 0;
  }
  if (budgetMs >= MAX_TIMER_DELAY_MS) {
    return MAX_TIMER_DELAY_MS;
  }
  const floored = Math.floor(budgetMs);
  if (floored > 0) return floored;
  // A positive sub-millisecond budget still gets one millisecond.
  return budgetMs > 0 ? 1 : 0;
}

function readPendingCount(target: InProcessDurableDrainTarget): number {
  if (!target.getPendingCount) {
    return 1;
  }
  try {
    const count = target.getPendingCount();
    if (Number.isFinite(count) && count > 0) {
      return Math.floor(count);
    }
  } catch {
    // A diagnostic counter failure must never under-report unfinished work.
  }
  return 1;
}

function safeNotifyBudgetExceeded(
  callback: InProcessDurableDrainOptions['onBudgetExceeded'],
  details: InProcessDurableDrainBudgetExceededDetails,
): void {
  if (!callback) return;
  try {
    callback(details);
  } catch {
    // Diagnostic callbacks must never abort shutdown reporting.
  }
}

function safeNotifyTargetError(
  callback: InProcessDurableDrainOptions['onTargetError'],
  details: InProcessDurableDrainTargetErrorDetails,
): void {
  if (!callback) return;
  try {
    callback(details);
  } catch {
    // Diagnostic callbacks must never abort shutdown reporting.
  }
}

export class InProcessDurableDrain implements TrackedDurableDrain {
  private readonly targets: readonly InProcessDurableDrainTarget[];
  private readonly now: () => number;
  private readonly onBudgetExceeded: InProcessDurableDrainOptions['onBudgetExceeded'];
  private readonly onTargetError: InProcessDurableDrainOptions['onTargetError'];
  private readonly minTargetStartMs: number;
  /** Durable writes still running, by target index; reused by a re-entrant drain. */
  private readonly inFlightWrites = new Map<number, Promise<void>>();
  /** Drain calls currently waiting on each target's write. */
  private readonly waitingDrains = new Map<number, number>();
  /** Targets a drain never started because its budget expired first. */
  private readonly unstartedTargets = new Set<number>();
  /** Cut-off targets `whenSettled` declined to start before the cap. */
  private readonly abandonedTargets = new Set<number>();
  /** Each target's last observed write duration. */
  private readonly writeDurations = new Map<number, number>();
  /** Targets whose latest write failed. */
  private readonly failedTargets = new Set<number>();
  /** `drain()` calls still working through their targets. */
  private readonly activeDrains = new Set<Promise<DurableDrainResult>>();

  constructor(options: InProcessDurableDrainOptions) {
    this.targets = [...options.targets];
    this.now = options.now ?? ((): number => performance.now());
    this.onBudgetExceeded = options.onBudgetExceeded;
    this.onTargetError = options.onTargetError;
    this.minTargetStartMs =
      options.minTargetStartMs ?? DEFAULT_MIN_TARGET_START_MS;
  }

  public isSettled(): boolean {
    return (
      this.activeDrains.size === 0 &&
      this.inFlightWrites.size === 0 &&
      this.unstartedTargets.size === 0
    );
  }

  public getAbandonedTargets(): readonly string[] {
    return this.targetNames(this.abandonedTargets);
  }

  public getFailedTargets(): readonly string[] {
    return this.targetNames(this.failedTargets);
  }

  public abandonUnstarted(): void {
    for (const index of this.unstartedTargets) {
      this.abandonedTargets.add(index);
    }
    this.unstartedTargets.clear();
  }

  private blockedByEarlierFailure(index: number): boolean {
    if (this.targets[index].dependsOnEarlierTargets !== true) return false;
    // Any earlier target not known to be written blocks it: failed or
    // abandoned (earlier unstarted or in-flight targets are handled first,
    // since targets run in declared order).
    for (const failed of this.failedTargets) {
      if (failed < index) return true;
    }
    for (const abandoned of this.abandonedTargets) {
      if (abandoned < index) return true;
    }
    return false;
  }

  private targetNames(indices: ReadonlySet<number>): readonly string[] {
    return [...indices]
      .sort((a, b) => a - b)
      .map((index) => this.targets[index].name);
  }

  public async whenSettled(remainingMs?: number): Promise<void> {
    // undefined means no limit; NaN or negative means no time left.
    const allowedMs =
      remainingMs === undefined
        ? Infinity
        : Number.isNaN(remainingMs)
          ? 0
          : Math.max(0, remainingMs);
    const deadline = this.now() + allowedMs;
    for (;;) {
      // A drain still walking its targets may start more of them.
      if (this.activeDrains.size > 0) {
        await Promise.allSettled([...this.activeDrains]);
        continue;
      }
      if (this.inFlightWrites.size > 0) {
        await Promise.allSettled([...this.inFlightWrites.values()]);
        continue;
      }
      // Finish targets the budget cut off, in their declared order, deciding
      // start-or-abandon per target.
      const next = Math.min(...this.unstartedTargets);
      if (!Number.isFinite(next)) return;
      this.unstartedTargets.delete(next);
      const target = this.targets[next];
      if (this.blockedByEarlierFailure(next)) {
        this.abandonedTargets.add(next);
        continue;
      }
      // Don't start a write the caller's cap is likely to cut off mid-way:
      // require this target's own last observed duration, and never less
      // than `minTargetStartMs`. A skipped target is reported as abandoned,
      // not as in flight; a later, faster target may still fit.
      const neededMs = Math.max(
        this.minTargetStartMs,
        this.writeDurations.get(next) ?? 0,
      );
      if (deadline - this.now() < neededMs) {
        this.abandonedTargets.add(next);
        continue;
      }
      try {
        void this.startTargetWrite(next, target);
      } catch (error: unknown) {
        this.failedTargets.add(next);
        safeNotifyTargetError(this.onTargetError, {
          target: target.name,
          error,
          afterBudget: true,
        });
      }
    }
  }

  public drain(budgetMs: number): Promise<DurableDrainResult> {
    const run = this.drainOnce(budgetMs);
    this.activeDrains.add(run);
    const done = (): void => {
      this.activeDrains.delete(run);
    };
    void run.then(done, done);
    return run;
  }

  private async drainOnce(budgetMs: number): Promise<DurableDrainResult> {
    if (this.targets.length === 0) {
      return { flushed: true, remaining: 0 };
    }

    const effectiveBudgetMs = normalizeBudgetMs(budgetMs);
    const startedAt = this.now();

    if (effectiveBudgetMs === 0) {
      for (let index = 0; index < this.targets.length; index += 1) {
        if (!this.inFlightWrites.has(index)) this.unstartedTargets.add(index);
      }
      const remaining = this.countUnfinished(new Set<number>());
      safeNotifyBudgetExceeded(this.onBudgetExceeded, {
        budgetMs: 0,
        elapsedMs: 0,
        remaining,
        unfinishedTargets: this.targets.map((target) => target.name),
      });
      return { flushed: false, remaining, timedOut: true };
    }

    const completedIndices = new Set<number>();
    const attemptedIndices = new Set<number>();
    let budgetExpired = false;
    let onBudgetFire: (() => void) | null = null;

    const budgetTimer = setTimeout((): void => {
      budgetExpired = true;
      const fire = onBudgetFire;
      onBudgetFire = null;
      fire?.();
    }, effectiveBudgetMs);

    try {
      for (let index = 0; index < this.targets.length; index += 1) {
        if (budgetExpired) break;
        const target = this.targets[index];
        attemptedIndices.add(index);
        this.unstartedTargets.delete(index);
        if (this.blockedByEarlierFailure(index)) {
          this.abandonedTargets.add(index);
          continue;
        }
        const outcome = await this.drainTargetUntilBudget(
          index,
          target,
          (): boolean => budgetExpired,
          (listener): void => {
            onBudgetFire = listener;
          },
        );
        if (outcome === 'completed') {
          completedIndices.add(index);
        } else if (outcome === 'budget_expired') {
          break;
        }
      }
    } finally {
      clearTimeout(budgetTimer);
      onBudgetFire = null;
    }

    if (budgetExpired) {
      for (let index = 0; index < this.targets.length; index += 1) {
        // Skip targets another drain's write already covers.
        if (!attemptedIndices.has(index) && !this.inFlightWrites.has(index)) {
          this.unstartedTargets.add(index);
        }
      }
    }

    if (completedIndices.size === this.targets.length) {
      return { flushed: true, remaining: 0 };
    }

    const unfinishedTargets: string[] = [];
    for (let index = 0; index < this.targets.length; index += 1) {
      if (!completedIndices.has(index)) {
        unfinishedTargets.push(this.targets[index].name);
      }
    }
    const remaining = this.countUnfinished(completedIndices);

    if (budgetExpired) {
      const elapsedMs = Math.round(Math.max(0, this.now() - startedAt));
      safeNotifyBudgetExceeded(this.onBudgetExceeded, {
        budgetMs: effectiveBudgetMs,
        elapsedMs,
        remaining,
        unfinishedTargets,
      });
    }

    return budgetExpired
      ? { flushed: false, remaining, timedOut: true }
      : { flushed: false, remaining, timedOut: false };
  }

  private startTargetWrite(
    index: number,
    target: InProcessDurableDrainTarget,
  ): Promise<void> {
    // A second drain (repeated quit, then fatal exit) waits on the write
    // already running instead of starting the same write twice.
    const existing = this.inFlightWrites.get(index);
    if (existing) return existing;
    const writeStartedAt = this.now();
    const write = target.drain();
    this.inFlightWrites.set(index, write);
    this.abandonedTargets.delete(index);
    const clear = (): void => {
      this.writeDurations.set(index, this.now() - writeStartedAt);
      if (this.inFlightWrites.get(index) === write) {
        this.inFlightWrites.delete(index);
      }
    };
    // Report a failure once per write, however many drains share it. This
    // handler runs before any waiting drain settles, so a failure with no
    // drain still waiting happened after the budget.
    void Promise.resolve(write).then(
      (): void => {
        clear();
        this.failedTargets.delete(index);
      },
      (error: unknown): void => {
        clear();
        this.failedTargets.add(index);
        const stillWaiting = (this.waitingDrains.get(index) ?? 0) > 0;
        safeNotifyTargetError(this.onTargetError, {
          target: target.name,
          error,
          ...(stillWaiting ? {} : { afterBudget: true }),
        });
      },
    );
    return write;
  }

  private drainTargetUntilBudget(
    index: number,
    target: InProcessDurableDrainTarget,
    isBudgetExpired: () => boolean,
    setBudgetListener: (listener: (() => void) | null) => void,
  ): Promise<'completed' | 'failed' | 'budget_expired'> {
    if (isBudgetExpired()) {
      return Promise.resolve('budget_expired');
    }

    let rawPromise: Promise<void>;
    try {
      rawPromise = this.startTargetWrite(index, target);
    } catch (error: unknown) {
      this.failedTargets.add(index);
      safeNotifyTargetError(this.onTargetError, {
        target: target.name,
        error,
      });
      return Promise.resolve('failed');
    }

    this.waitingDrains.set(index, (this.waitingDrains.get(index) ?? 0) + 1);

    return new Promise<'completed' | 'failed' | 'budget_expired'>((resolve) => {
      let settled = false;
      const finish = (
        outcome: 'completed' | 'failed' | 'budget_expired',
      ): void => {
        if (settled) return;
        settled = true;
        this.waitingDrains.set(
          index,
          Math.max(0, (this.waitingDrains.get(index) ?? 0) - 1),
        );
        setBudgetListener(null);
        resolve(outcome);
      };

      setBudgetListener((): void => {
        finish('budget_expired');
      });

      void Promise.resolve(rawPromise).then(
        (): void => {
          finish('completed');
        },
        (): void => {
          // startTargetWrite reports the error once per write.
          finish('failed');
        },
      );
    });
  }

  private countUnfinished(completedIndices: ReadonlySet<number>): number {
    let total = 0;
    for (let index = 0; index < this.targets.length; index += 1) {
      if (!completedIndices.has(index)) {
        total += readPendingCount(this.targets[index]);
      }
    }
    return Math.max(1, total);
  }
}

export function createInProcessDurableDrain(
  options: InProcessDurableDrainOptions,
): TrackedDurableDrain {
  return new InProcessDurableDrain(options);
}

/**
 * Convenience adapter for today's in-process chat persistence path: drains
 * pending durable chat commits and any separate chat-delta-journal checkpoint
 * step inside the shared durable budget before non-durable shutdown begins.
 */
export function createChatStateDurableDrain(
  options: ChatStateDurableDrainOptions,
): TrackedDurableDrain {
  const targets: InProcessDurableDrainTarget[] = [];

  if (options.checkpointDeltaJournals) {
    targets.push({
      name: 'chat-commits',
      drain: options.drainChatState,
      ...(options.getPendingCommits
        ? { getPendingCount: options.getPendingCommits }
        : {}),
    });
    targets.push({
      name: 'chat-delta-journal',
      // A checkpoint can clear the journal: never after commits failed.
      dependsOnEarlierTargets: true,
      drain: options.checkpointDeltaJournals,
      ...(options.getPendingJournalRecords
        ? { getPendingCount: options.getPendingJournalRecords }
        : {}),
    });
  } else {
    const getCombinedPending =
      options.getPendingCommits || options.getPendingJournalRecords
        ? (): number => {
            const commits = options.getPendingCommits?.() ?? 0;
            const journal = options.getPendingJournalRecords?.() ?? 0;
            const safeCommits =
              Number.isFinite(commits) && commits > 0 ? Math.floor(commits) : 0;
            const safeJournal =
              Number.isFinite(journal) && journal > 0 ? Math.floor(journal) : 0;
            return safeCommits + safeJournal;
          }
        : undefined;

    targets.push({
      name: 'chat-commits',
      drain: options.drainChatState,
      ...(getCombinedPending ? { getPendingCount: getCombinedPending } : {}),
    });
  }

  return createInProcessDurableDrain({
    targets,
    ...(options.minTargetStartMs !== undefined
      ? { minTargetStartMs: options.minTargetStartMs }
      : {}),
    now: options.now,
    onBudgetExceeded: options.onBudgetExceeded,
    onTargetError: options.onTargetError,
  });
}
