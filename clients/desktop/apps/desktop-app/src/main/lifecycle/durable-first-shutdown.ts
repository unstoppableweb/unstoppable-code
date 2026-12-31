/**
 * Durability-ordered staged shutdown runner (CAN-9870 / CAN-3166 T7).
 *
 * Guarantees three quit invariants under fleet load:
 * 1. Every shutdown stage is timed and logged with its name, duration, and
 *    whether it hit its deadline.
 * 2. Durable-first ordering: pending durable chat commits and chat-delta-journal
 *    checkpoints drain first within a bounded budget via `DurableDrain` (today's
 *    in-process adapter or a future B2 transport drain RPC), never silently
 *    dropping an exceeded budget, BEFORE any non-durable teardown runs.
 * 3. Per-stage hard deadlines for non-durable stages (caches, watchers, indexes,
 *    MCP bridges, etc.) plus an overall hard cap after which the process
 *    force-exits.
 *
 * The runner stops waiting for the durable drain at its budget. If a durable
 * write is still running then, non-durable stages start anyway (stages marked
 * `requiresDurableSettled` are held until it settles), and the runner uses the
 * time left under the overall cap to let it finish. If it is still running at
 * the cap, the result reports `durableInFlight` instead of claiming the data
 * is safe.
 */
import {
  isTrackedDurableDrain,
  MAX_TIMER_DELAY_MS,
  type DurableDrain,
  type DurableDrainResult,
} from './durable-drain';

export {
  createChatStateDurableDrain,
  createInProcessDurableDrain,
  InProcessDurableDrain,
  isTrackedDurableDrain,
  type ChatStateDurableDrainOptions,
  type DurableDrain,
  type DurableDrainResult,
  type InProcessDurableDrainBudgetExceededDetails,
  type InProcessDurableDrainOptions,
  type InProcessDurableDrainTarget,
  type InProcessDurableDrainTargetErrorDetails,
  type TrackedDurableDrain,
} from './durable-drain';

export const DEFAULT_DURABLE_DRAIN_BUDGET_MS = 10_000;
export const DEFAULT_STAGE_DEADLINE_MS = 2_000;
export const DEFAULT_OVERALL_SHUTDOWN_CAP_MS = 25_000;
export const DURABLE_DRAIN_STAGE_NAME = 'durable-drain';
/**
 * Grace added to the runner's safety timer so an adapter that arms its own
 * budget timer after an await or RPC round trip can still report its exact
 * `remaining` count.
 */
export const DURABLE_DRAIN_SAFETY_GRACE_MS = 250;

const DURABLE_IN_FLIGHT_SKIP_MESSAGE = 'Skipped: durable drain still in flight';

export type ShutdownReason = 'app-quit' | 'fatal-exit';
export type ShutdownPhase = 'durable' | 'non-durable';
export type ShutdownStageStatus =
  | 'completed'
  | 'failed'
  | 'timed_out'
  | 'skipped';

export interface ShutdownStage {
  readonly name: string;
  /** Per-stage hard deadline in ms. Defaults to `defaultStageDeadlineMs`. */
  readonly deadlineMs?: number;
  /**
   * Set for stages that close resources a durable write may still use (storage
   * handles, databases). Held until the durable drain settles, then run after
   * the unmarked stages; skipped only if the overall cap arrives first.
   */
  readonly requiresDurableSettled?: boolean;
  /** Stage teardown work. Receives an AbortSignal aborted if the deadline hits. */
  readonly run: (signal: AbortSignal) => Promise<void> | void;
}

export interface ShutdownStageTiming {
  readonly stage: string;
  readonly phase: ShutdownPhase;
  readonly status: ShutdownStageStatus;
  readonly durationMs: number;
  readonly deadlineMs: number;
  readonly hitDeadline: boolean;
  readonly reason: ShutdownReason;
  readonly errorMessage?: string;
  readonly durableResult?: DurableDrainResult;
}

export interface ShutdownSummaryLog {
  readonly reason: ShutdownReason;
  readonly totalDurationMs: number;
  readonly overallCapMs: number;
  readonly hitOverallCap: boolean;
  readonly forceExited: boolean;
  readonly durableResult: DurableDrainResult;
  readonly durableBudgetMs: number;
  readonly durableBudgetExceeded: boolean;
  /**
   * True when a durable write was still running as the runner finished
   * (before force-exit, or before the caller's own exit).
   */
  readonly durableInFlight: boolean;
  /** Durable work the drain gave up on without starting (not in flight). */
  readonly durableAbandonedTargets: readonly string[];
  /** Durable targets whose latest write failed. */
  readonly durableFailedTargets: readonly string[];
  /** The drain itself failed (rejected, threw, malformed or unflushed early). */
  readonly durableDrainFailed: boolean;
  /** True when durable work ended in flight, abandoned, failed or unflushed. */
  readonly durableUnsafe: boolean;
  /** Counts below cover non-durable stages only; see `durableResult`. */
  readonly stageCount: number;
  readonly completedStages: number;
  readonly timedOutStages: number;
  readonly skippedStages: number;
  readonly failedStages: number;
}

export interface ShutdownLogger {
  readonly info: (message: string, context?: unknown) => void;
  readonly warn: (message: string, context?: unknown) => void;
}

export interface DurableBudgetExceededReport {
  readonly reason: ShutdownReason;
  readonly budgetMs: number;
  readonly durationMs: number;
  readonly result: DurableDrainResult;
  readonly errorMessage?: string;
}

export interface DurableFirstShutdownOptions {
  readonly reason?: ShutdownReason;
  readonly durableDrain: DurableDrain;
  readonly stages: readonly ShutdownStage[];
  /** Bounded budget for the durable-first drain phase. Defaults to 10s. */
  readonly durableBudgetMs?: number;
  /** Default hard deadline for each non-durable stage. Defaults to 2s. */
  readonly defaultStageDeadlineMs?: number;
  /** Overall hard cap for shutdown before force-exit. Defaults to 25s. */
  readonly overallCapMs?: number;
  /**
   * Invoked once if the overall hard cap is reached, with exit code 1 for
   * `fatal-exit` or when durable work is unsafe (`durableUnsafe`: in flight,
   * abandoned, failed or unflushed), else 0. Defaults to
   * `process.exit(exitCode)`. Force-exit happens only at the cap: when a run
   * ends unsafe without hitting it, the caller picks its exit code from
   * `durableUnsafe`. A call that joins an existing run (same durable
   * drain) does not have its own `forceExit`, `logger` or `stages` used: it
   * gets the run's result and must exit by itself.
   */
  readonly forceExit?: (exitCode: number) => void;
  /** Structured sink for `[shutdown]` stage timing and summary logs. */
  readonly logger?: ShutdownLogger;
  /** Optional per-stage callback invoked right after each stage settles. */
  readonly onStageTiming?: (timing: ShutdownStageTiming) => void;
  /**
   * Optional explicit hook invoked whenever the durable flush does not complete
   * cleanly within its budget (timed out, remaining > 0, or errored).
   */
  readonly onDurableBudgetExceeded?: (
    report: DurableBudgetExceededReport,
  ) => void;
  /** Monotonic clock for deterministic testing; defaults to `performance.now`. */
  readonly now?: () => number;
}

export interface DurableFirstShutdownResult {
  readonly reason: ShutdownReason;
  readonly totalDurationMs: number;
  readonly overallCapMs: number;
  readonly hitOverallCap: boolean;
  readonly forceExited: boolean;
  readonly durableResult: DurableDrainResult;
  readonly durableBudgetMs: number;
  readonly durableBudgetExceeded: boolean;
  readonly durableInFlight: boolean;
  readonly durableAbandonedTargets: readonly string[];
  readonly durableFailedTargets: readonly string[];
  readonly durableDrainFailed: boolean;
  readonly durableUnsafe: boolean;
  readonly timings: readonly ShutdownStageTiming[];
  readonly summary: ShutdownSummaryLog;
}

function normalizePositiveMs(
  value: number | undefined,
  fallback: number,
): number {
  if (value === undefined || Number.isNaN(value)) {
    return fallback;
  }
  // Longer than setTimeout allows (including Infinity) means "no practical
  // limit"; Node would otherwise fire an overflowing delay after 1ms.
  if (value >= MAX_TIMER_DELAY_MS) return MAX_TIMER_DELAY_MS;
  // A caller asking for (almost) no time gets the minimum, never the default.
  return Math.max(1, Math.floor(value));
}

function measureDurationMs(now: () => number, startedAt: number): number {
  return Math.round(Math.max(0, now() - startedAt));
}

function formatErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message || error.name;
  }
  return typeof error === 'string' ? error : String(error);
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    'then' in value &&
    typeof value.then === 'function'
  );
}

function safeLog(
  logger: ShutdownLogger | undefined,
  level: 'info' | 'warn',
  message: string,
  context: unknown,
): void {
  if (!logger) return;
  try {
    if (level === 'warn') {
      logger.warn(message, context);
    } else {
      logger.info(message, context);
    }
  } catch {
    // A failing log sink must never prevent quitting.
  }
}

function safeNotifyStageTiming(
  callback: DurableFirstShutdownOptions['onStageTiming'],
  timing: ShutdownStageTiming,
): void {
  if (!callback) return;
  try {
    callback(timing);
  } catch {
    // Diagnostic callbacks must never prevent quitting.
  }
}

function safeNotifyDurableBudgetExceeded(
  callback: DurableFirstShutdownOptions['onDurableBudgetExceeded'],
  report: DurableBudgetExceededReport,
): void {
  if (!callback) return;
  try {
    callback(report);
  } catch {
    // Diagnostic callbacks must never prevent quitting.
  }
}

interface BoundedDurableOutcome {
  readonly result: DurableDrainResult;
  readonly durationMs: number;
  readonly status: 'completed' | 'failed' | 'timed_out';
  readonly hitDeadline: boolean;
  readonly budgetExceeded: boolean;
  readonly errorMessage?: string;
  /** Reports whether every durable write the drain started has settled. */
  readonly isDrainSettled: () => boolean;
  /**
   * Resolves (never rejects) once every durable write has settled, or the
   * adapter declines to start more within `remainingMs`.
   */
  readonly whenDrainSettled: (remainingMs: number) => Promise<void>;
  /** The drain's latest result, including one that arrived after the budget. */
  readonly getFinalResult: () => DurableDrainResult;
  /** True once the drain rejected or reported unflushed after the budget. */
  readonly hadLateFailure: () => boolean;
}

function isDurableDrainResult(value: unknown): value is DurableDrainResult {
  return (
    typeof value === 'object' &&
    value !== null &&
    'flushed' in value &&
    'remaining' in value
  );
}

function normalizeDurableDrainResult(
  raw: DurableDrainResult,
): DurableDrainResult {
  const rawRemaining =
    Number.isFinite(raw.remaining) && raw.remaining > 0
      ? Math.floor(raw.remaining)
      : 0;
  const flushed = raw.flushed === true && rawRemaining === 0;
  return {
    flushed,
    remaining: flushed ? 0 : Math.max(1, rawRemaining),
  };
}

function readAdapterSettled(durableDrain: DurableDrain): boolean {
  if (!isTrackedDurableDrain(durableDrain)) return true;
  try {
    return durableDrain.isSettled();
  } catch {
    // An unreadable status must not claim durable writes finished.
    return false;
  }
}

function reportsPerTargetState(durableDrain: DurableDrain): boolean {
  return (
    isTrackedDurableDrain(durableDrain) &&
    typeof durableDrain.getFailedTargets === 'function' &&
    typeof durableDrain.getAbandonedTargets === 'function'
  );
}

function abandonUnstarted(durableDrain: DurableDrain): void {
  if (!isTrackedDurableDrain(durableDrain)) return;
  try {
    durableDrain.abandonUnstarted?.();
  } catch {
    // Reporting only; a failure here must not block quitting.
  }
}

function readTargetList(
  durableDrain: DurableDrain,
  kind: 'abandoned' | 'failed',
): readonly string[] {
  if (!isTrackedDurableDrain(durableDrain)) return [];
  const read =
    kind === 'abandoned'
      ? durableDrain.getAbandonedTargets?.bind(durableDrain)
      : durableDrain.getFailedTargets?.bind(durableDrain);
  if (!read) return [];
  try {
    return [...read()];
  } catch {
    // An unreadable status must not claim durable work succeeded.
    return ['unknown'];
  }
}

function waitForAdapterSettled(
  durableDrain: DurableDrain,
  remainingMs: number,
  onFailure: (errorMessage: string) => void,
): Promise<void> {
  if (!isTrackedDurableDrain(durableDrain)) return Promise.resolve();
  try {
    return Promise.resolve(durableDrain.whenSettled(remainingMs)).then(
      (): void => undefined,
      (error: unknown): void => {
        onFailure(formatErrorMessage(error));
      },
    );
  } catch (error: unknown) {
    onFailure(formatErrorMessage(error));
    return Promise.resolve();
  }
}

function runBoundedDurableDrain(
  durableDrain: DurableDrain,
  budgetMs: number,
  safetyCapMs: number,
  now: () => number,
  onLateFailure: (errorMessage: string) => void,
  onSettleWaitFailure: (errorMessage: string) => void,
): Promise<BoundedDurableOutcome> {
  const startedAt = now();
  const elapsedMs = (): number => Math.max(0, now() - startedAt);
  let finalResult: DurableDrainResult = { flushed: false, remaining: 1 };
  const getFinalResult = (): DurableDrainResult => finalResult;
  let lateFailure = false;
  const hadLateFailure = (): boolean => lateFailure;
  let rawPromise: Promise<DurableDrainResult>;
  try {
    rawPromise = durableDrain.drain(budgetMs);
  } catch (error: unknown) {
    return Promise.resolve({
      result: { flushed: false, remaining: 1 },
      durationMs: measureDurationMs(now, startedAt),
      status: 'failed',
      hitDeadline: false,
      budgetExceeded: true,
      errorMessage: formatErrorMessage(error),
      getFinalResult,
      hadLateFailure,
      isDrainSettled: (): boolean => readAdapterSettled(durableDrain),
      whenDrainSettled: (remainingMs: number): Promise<void> =>
        waitForAdapterSettled(durableDrain, remainingMs, onSettleWaitFailure),
    });
  }

  let drainSettled = false;
  const markDrainSettled = (): void => {
    drainSettled = true;
  };
  const rawSettled = Promise.resolve(rawPromise).then(
    markDrainSettled,
    markDrainSettled,
  );
  const isDrainSettled = (): boolean =>
    drainSettled && readAdapterSettled(durableDrain);
  const whenDrainSettled = (remainingMs: number): Promise<void> => {
    const startedWaitAt = now();
    return rawSettled.then(
      (): Promise<void> =>
        waitForAdapterSettled(
          durableDrain,
          remainingMs - Math.max(0, now() - startedWaitAt),
          onSettleWaitFailure,
        ),
    );
  };

  return new Promise<BoundedDurableOutcome>((resolve) => {
    let settled = false;
    const finish = (
      outcome: Omit<BoundedDurableOutcome, 'getFinalResult' | 'hadLateFailure'>,
    ): void => {
      if (settled) return;
      settled = true;
      clearTimeout(safetyTimer);
      finalResult = outcome.result;
      resolve({ ...outcome, getFinalResult, hadLateFailure });
    };

    // Registered after calling `durableDrain.drain(budgetMs)`, with a small
    // grace, so an adapter's own budget timer fires first and preserves its
    // exact `remaining` count.
    const safetyTimer = setTimeout(
      (): void => {
        finish({
          result: { flushed: false, remaining: 1, timedOut: true },
          durationMs: measureDurationMs(now, startedAt),
          status: 'timed_out',
          hitDeadline: true,
          budgetExceeded: true,
          isDrainSettled,
          whenDrainSettled,
        });
      },
      Math.min(budgetMs + DURABLE_DRAIN_SAFETY_GRACE_MS, safetyCapMs),
    );

    const fail = (errorMessage: string): void => {
      if (settled) {
        // The runner already moved on; still surface the failure.
        finalResult = { flushed: false, remaining: 1 };
        lateFailure = true;
        onLateFailure(errorMessage);
        return;
      }
      finish({
        result: { flushed: false, remaining: 1 },
        durationMs: measureDurationMs(now, startedAt),
        status: 'failed',
        hitDeadline: false,
        budgetExceeded: true,
        errorMessage,
        isDrainSettled,
        whenDrainSettled,
      });
    };

    void Promise.resolve(rawPromise).then(
      (rawResult: unknown): void => {
        if (!isDurableDrainResult(rawResult)) {
          fail('Durable drain returned a malformed result');
          return;
        }
        const normalized = normalizeDurableDrainResult(rawResult);
        if (settled) {
          // The runner already moved on; keep the late result so the summary
          // reflects the final state, and never drop a late overrun silently.
          finalResult = normalized;
          // A plain timeout from a drain that reports per-target state is
          // not a failure: it finishes the cut-off work through whenSettled,
          // and its target lists decide safety. Same as an in-time timeout.
          const recoverableTimeout =
            rawResult.timedOut === true && reportsPerTargetState(durableDrain);
          if (!normalized.flushed && !recoverableTimeout) {
            lateFailure = true;
            onLateFailure(
              `Durable drain reported ${normalized.remaining} unflushed item(s) after its budget`,
            );
          }
          return;
        }
        const durationMs = measureDurationMs(now, startedAt);
        if (normalized.flushed) {
          finish({
            result: normalized,
            durationMs,
            status: 'completed',
            hitDeadline: false,
            budgetExceeded: false,
            isDrainSettled,
            whenDrainSettled,
          });
          return;
        }
        // An unflushed result returned before the budget elapsed is a
        // failure, not a deadline overrun. Trust the adapter's own flag when
        // it gives one; otherwise compare unrounded elapsed time.
        const hitDeadline = rawResult.timedOut ?? elapsedMs() >= budgetMs;
        finish({
          result: hitDeadline ? { ...normalized, timedOut: true } : normalized,
          durationMs,
          status: hitDeadline ? 'timed_out' : 'failed',
          hitDeadline,
          budgetExceeded: true,
          ...(hitDeadline
            ? {}
            : { errorMessage: 'Durable drain returned before flushing' }),
          isDrainSettled,
          whenDrainSettled,
        });
      },
      (error: unknown): void => {
        fail(formatErrorMessage(error));
      },
    );
  });
}

interface BoundedStageOutcome {
  readonly status: ShutdownStageStatus;
  readonly durationMs: number;
  readonly hitDeadline: boolean;
  readonly errorMessage?: string;
}

function runBoundedNonDurableStage(
  stage: ShutdownStage,
  deadlineMs: number,
  isOverallCapHit: () => boolean,
  setOverallCapListener: (listener: (() => void) | null) => void,
  now: () => number,
): Promise<BoundedStageOutcome> {
  const startedAt = now();
  if (isOverallCapHit()) {
    return Promise.resolve({
      status: 'skipped',
      durationMs: 0,
      hitDeadline: true,
    });
  }
  const controller = new AbortController();

  let maybePromise: Promise<void> | void;
  try {
    maybePromise = stage.run(controller.signal);
  } catch (error: unknown) {
    return Promise.resolve({
      status: 'failed',
      durationMs: measureDurationMs(now, startedAt),
      hitDeadline: false,
      errorMessage: formatErrorMessage(error),
    });
  }

  if (!isPromiseLike(maybePromise)) {
    return Promise.resolve({
      status: 'completed',
      durationMs: measureDurationMs(now, startedAt),
      hitDeadline: false,
    });
  }

  return new Promise<BoundedStageOutcome>((resolve) => {
    let settled = false;
    const finish = (outcome: BoundedStageOutcome): void => {
      if (settled) return;
      settled = true;
      clearTimeout(stageTimer);
      setOverallCapListener(null);
      resolve(outcome);
    };

    const expireStage = (reasonMessage: string): void => {
      if (settled) return;
      controller.abort(new Error(reasonMessage));
      finish({
        status: 'timed_out',
        durationMs: measureDurationMs(now, startedAt),
        hitDeadline: true,
      });
    };

    const stageTimer = setTimeout((): void => {
      expireStage(
        `Shutdown stage "${stage.name}" exceeded ${deadlineMs}ms deadline`,
      );
    }, deadlineMs);

    setOverallCapListener((): void => {
      expireStage(
        `Shutdown stage "${stage.name}" interrupted by overall shutdown cap`,
      );
    });

    void Promise.resolve(maybePromise).then(
      (): void => {
        finish({
          status: 'completed',
          durationMs: measureDurationMs(now, startedAt),
          hitDeadline: false,
        });
      },
      (error: unknown): void => {
        finish({
          status: 'failed',
          durationMs: measureDurationMs(now, startedAt),
          hitDeadline: false,
          errorMessage: formatErrorMessage(error),
        });
      },
    );
  });
}

function logStageTiming(
  logger: ShutdownLogger | undefined,
  timing: ShutdownStageTiming,
): void {
  if (timing.phase === 'durable') {
    if (timing.status === 'failed') {
      safeLog(logger, 'warn', '[shutdown] durable-drain failed', timing);
    } else if (timing.hitDeadline || timing.durableResult?.flushed === false) {
      safeLog(
        logger,
        'warn',
        '[shutdown] durable-drain budget exceeded',
        timing,
      );
    } else {
      safeLog(logger, 'info', '[shutdown] stage completed', timing);
    }
    return;
  }

  if (timing.status === 'completed') {
    safeLog(logger, 'info', '[shutdown] stage completed', timing);
  } else if (timing.status === 'timed_out') {
    safeLog(logger, 'warn', '[shutdown] stage hit deadline', timing);
  } else if (timing.status === 'skipped') {
    safeLog(
      logger,
      'warn',
      timing.errorMessage === DURABLE_IN_FLIGHT_SKIP_MESSAGE
        ? '[shutdown] stage skipped: durable drain still in flight'
        : '[shutdown] stage skipped after overall cap',
      timing,
    );
  } else {
    safeLog(logger, 'warn', '[shutdown] stage failed', timing);
  }
}

/**
 * Runs a durability-ordered staged shutdown:
 * 1. Drains pending durable work first within `durableBudgetMs`, reporting any
 *    budget overrun or failure explicitly.
 * 2. Executes non-durable stages with per-stage hard deadlines so a slow stage
 *    is aborted instead of blocking quit. Stages marked
 *    `requiresDurableSettled` are held while a durable write is still running.
 * 3. Uses any time left under the overall cap to let an overrun durable write
 *    finish, then runs the held stages.
 * 4. At the overall hard cap, skips what is left and invokes `forceExit` once,
 *    reporting whether a durable write was still in flight.
 */
interface ShutdownRun {
  readonly promise: Promise<DurableFirstShutdownResult>;
  /** Escalated by a joining `fatal-exit` call; read at force-exit. */
  readonly reason: { current: ShutdownReason };
  done: boolean;
}

/**
 * Shutdown is once per durable drain: the host passes the same drain for every
 * quit path (quit, repeated quit, `before-quit` re-fired by `app.quit()`,
 * fatal exit). Kept after completion so a late quit event cannot tear down
 * resources a second time.
 */
const shutdownRuns = new WeakMap<DurableDrain, ShutdownRun>();

/**
 * A second call for the same durable drain joins the first run instead of
 * tearing every stage down twice; a joining `fatal-exit` escalates the run's
 * reason, so its exit code and summary say so.
 */
export function runDurableFirstShutdown(
  options: DurableFirstShutdownOptions,
): Promise<DurableFirstShutdownResult> {
  const requestedReason: ShutdownReason = options.reason ?? 'app-quit';
  const existing = shutdownRuns.get(options.durableDrain);
  if (existing) {
    // Escalate only a run still in progress; a finished run's record stays.
    if (!existing.done && requestedReason === 'fatal-exit') {
      existing.reason.current = 'fatal-exit';
    }
    safeLog(
      options.logger,
      'warn',
      existing.done
        ? '[shutdown] already completed; not tearing down again'
        : '[shutdown] already running; joining the active shutdown',
      { reason: requestedReason },
    );
    if (!existing.done) {
      if (requestedReason !== 'fatal-exit') return existing.promise;
      // The run may already have read its reason; make sure this fatal
      // caller's result says fatal-exit regardless.
      return existing.promise.then(
        (result): DurableFirstShutdownResult =>
          result.reason === 'fatal-exit'
            ? result
            : {
                ...result,
                reason: 'fatal-exit',
                summary: { ...result.summary, reason: 'fatal-exit' },
              },
      );
    }
    // The run finished before this call: give this caller a copy carrying
    // its own (possibly escalated) reason, without tearing anything down
    // again or changing what other callers see.
    return existing.promise.then((result): DurableFirstShutdownResult => {
      const reason: ShutdownReason =
        requestedReason === 'fatal-exit' ? 'fatal-exit' : result.reason;
      return { ...result, reason, summary: { ...result.summary, reason } };
    });
  }
  const reasonRef = { current: requestedReason };
  // Register before starting: the drain starts synchronously, and anything it
  // calls (a fatal-exit path, a logger) must already find this run.
  let resolveRun: (result: DurableFirstShutdownResult) => void = () =>
    undefined;
  let rejectRun: (error: unknown) => void = () => undefined;
  const promise = new Promise<DurableFirstShutdownResult>((resolve, reject) => {
    resolveRun = resolve;
    rejectRun = reject;
  });
  const run: ShutdownRun = { promise, reason: reasonRef, done: false };
  shutdownRuns.set(options.durableDrain, run);
  void runDurableFirstShutdownOnce(options, reasonRef).then(
    resolveRun,
    rejectRun,
  );
  void promise.then(
    (): void => {
      run.done = true;
    },
    (): void => {
      // A failed run is not cached: a later quit or fatal exit runs again.
      if (shutdownRuns.get(options.durableDrain) === run) {
        shutdownRuns.delete(options.durableDrain);
      }
    },
  );
  return promise;
}

async function runDurableFirstShutdownOnce(
  options: DurableFirstShutdownOptions,
  reasonRef: { current: ShutdownReason },
): Promise<DurableFirstShutdownResult> {
  const now = options.now ?? ((): number => performance.now());
  const overallCapMs = normalizePositiveMs(
    options.overallCapMs,
    DEFAULT_OVERALL_SHUTDOWN_CAP_MS,
  );
  const requestedDurableBudgetMs = normalizePositiveMs(
    options.durableBudgetMs,
    DEFAULT_DURABLE_DRAIN_BUDGET_MS,
  );
  const durableBudgetMs = Math.min(requestedDurableBudgetMs, overallCapMs);
  const defaultStageDeadlineMs = normalizePositiveMs(
    options.defaultStageDeadlineMs,
    DEFAULT_STAGE_DEADLINE_MS,
  );
  const forceExit =
    options.forceExit ??
    ((exitCode: number): void => {
      process.exit(exitCode);
    });
  if (requestedDurableBudgetMs >= overallCapMs) {
    safeLog(
      options.logger,
      'warn',
      '[shutdown] durable budget leaves no time under the overall cap',
      { durableBudgetMs: requestedDurableBudgetMs, overallCapMs },
    );
  }

  const shutdownStartedAt = now();
  const timings: ShutdownStageTiming[] = [];

  const recordTiming = (timing: ShutdownStageTiming): void => {
    timings.push(timing);
    logStageTiming(options.logger, timing);
    safeNotifyStageTiming(options.onStageTiming, timing);
  };

  // Phase 1: Durable-first drain, bounded by its budget (plus a small grace)
  // and never past the overall cap.
  const durableOutcome = await runBoundedDurableDrain(
    options.durableDrain,
    durableBudgetMs,
    overallCapMs,
    now,
    (errorMessage): void => {
      safeLog(
        options.logger,
        'warn',
        '[shutdown] durable drain failed after its budget',
        { reason: reasonRef.current, errorMessage },
      );
    },
    (errorMessage): void => {
      safeLog(
        options.logger,
        'warn',
        '[shutdown] waiting for durable writes failed',
        { reason: reasonRef.current, errorMessage },
      );
    },
  );
  recordTiming({
    stage: DURABLE_DRAIN_STAGE_NAME,
    phase: 'durable',
    status: durableOutcome.status,
    durationMs: durableOutcome.durationMs,
    deadlineMs: durableBudgetMs,
    hitDeadline: durableOutcome.hitDeadline,
    reason: reasonRef.current,
    durableResult: durableOutcome.result,
    ...(durableOutcome.errorMessage !== undefined
      ? { errorMessage: durableOutcome.errorMessage }
      : {}),
  });

  if (durableOutcome.budgetExceeded) {
    safeNotifyDurableBudgetExceeded(options.onDurableBudgetExceeded, {
      reason: reasonRef.current,
      budgetMs: durableBudgetMs,
      durationMs: durableOutcome.durationMs,
      result: durableOutcome.result,
      ...(durableOutcome.errorMessage !== undefined
        ? { errorMessage: durableOutcome.errorMessage }
        : {}),
    });
  }

  // Phase 2: Hard-deadlined non-durable stages bounded by the overall cap.
  let hitOverallCap = false;
  let activeCapListener: (() => void) | null = null;
  let overallCapTimer: ReturnType<typeof setTimeout> | null = null;

  const remainingAfterDurable =
    overallCapMs - measureDurationMs(now, shutdownStartedAt);

  // Start cut-off durable work now, so it runs alongside non-durable stages
  // instead of after them. Phase 3 waits on this same promise.
  let durableSettledWait: Promise<void> | null = null;
  if (remainingAfterDurable > 0 && !durableOutcome.isDrainSettled()) {
    // Keep time for the held (marked) stages, but durable work comes first:
    // it always keeps at least half of the time left.
    const heldReserveMs = options.stages
      .filter((stage) => stage.requiresDurableSettled === true)
      .reduce(
        (total, stage) =>
          total + normalizePositiveMs(stage.deadlineMs, defaultStageDeadlineMs),
        0,
      );
    durableSettledWait = durableOutcome.whenDrainSettled(
      remainingAfterDurable -
        Math.min(heldReserveMs, Math.floor(remainingAfterDurable / 2)),
    );
  }

  if (remainingAfterDurable <= 0) {
    if (
      options.stages.length > 0 ||
      !durableOutcome.isDrainSettled() ||
      durableOutcome.budgetExceeded
    ) {
      hitOverallCap = true;
    }
  } else {
    // Always armed, so every later wait is bounded by the cap.
    overallCapTimer = setTimeout((): void => {
      hitOverallCap = true;
      const listener = activeCapListener;
      activeCapListener = null;
      listener?.();
    }, remainingAfterDurable);
  }

  const recordSkipped = (
    stage: ShutdownStage,
    deadlineMs: number,
    errorMessage?: string,
  ): void => {
    recordTiming({
      stage: stage.name,
      phase: 'non-durable',
      status: 'skipped',
      durationMs: 0,
      deadlineMs,
      hitDeadline: errorMessage === undefined,
      reason: reasonRef.current,
      ...(errorMessage !== undefined ? { errorMessage } : {}),
    });
  };

  const runStage = async (stage: ShutdownStage): Promise<void> => {
    const stageDeadlineMs = normalizePositiveMs(
      stage.deadlineMs,
      defaultStageDeadlineMs,
    );
    const remainingOverallMs =
      overallCapMs - measureDurationMs(now, shutdownStartedAt);

    if (hitOverallCap || remainingOverallMs <= 0) {
      hitOverallCap = true;
      recordSkipped(stage, stageDeadlineMs);
      return;
    }

    const effectiveDeadlineMs = Math.min(stageDeadlineMs, remainingOverallMs);
    const stageOutcome = await runBoundedNonDurableStage(
      stage,
      effectiveDeadlineMs,
      (): boolean => hitOverallCap,
      (listener): void => {
        activeCapListener = listener;
      },
      now,
    );

    if (
      !hitOverallCap &&
      stageOutcome.hitDeadline &&
      measureDurationMs(now, shutdownStartedAt) >= overallCapMs
    ) {
      hitOverallCap = true;
    }

    recordTiming({
      stage: stage.name,
      phase: 'non-durable',
      status: stageOutcome.status,
      durationMs: stageOutcome.durationMs,
      deadlineMs: effectiveDeadlineMs,
      hitDeadline: stageOutcome.hitDeadline,
      reason: reasonRef.current,
      ...(stageOutcome.errorMessage !== undefined
        ? { errorMessage: stageOutcome.errorMessage }
        : {}),
    });
  };

  // Only stages marked `requiresDurableSettled` wait; every other stage keeps
  // running so bridges and child processes are torn down even if a durable
  // write hangs until the cap. Held stages run after later unmarked ones, so a
  // marked stage must not be something a later stage depends on.
  const heldStages: ShutdownStage[] = [];
  try {
    for (const stage of options.stages) {
      if (stage.requiresDurableSettled && !durableOutcome.isDrainSettled()) {
        heldStages.push(stage);
        continue;
      }
      await runStage(stage);
    }

    // Phase 3: use time left under the cap to let an overrun durable write
    // finish before returning or force-exiting.
    if (!hitOverallCap && !durableOutcome.isDrainSettled()) {
      const settledWait =
        durableSettledWait ??
        durableOutcome.whenDrainSettled(
          overallCapMs - measureDurationMs(now, shutdownStartedAt),
        );
      await new Promise<void>((resolve) => {
        activeCapListener = resolve;
        void settledWait.then(resolve);
      });
      activeCapListener = null;
    }

    for (const stage of heldStages) {
      if (
        !stage.requiresDurableSettled ||
        durableOutcome.isDrainSettled() ||
        hitOverallCap
      ) {
        // runStage records a cap skip itself once the cap has fired.
        await runStage(stage);
      } else {
        recordSkipped(
          stage,
          normalizePositiveMs(stage.deadlineMs, defaultStageDeadlineMs),
          DURABLE_IN_FLIGHT_SKIP_MESSAGE,
        );
      }
    }
  } finally {
    if (overallCapTimer !== null) {
      clearTimeout(overallCapTimer);
      overallCapTimer = null;
    }
    activeCapListener = null;
  }

  let completedStages = 0;
  let timedOutStages = 0;
  let skippedStages = 0;
  let failedStages = 0;
  let nonDurableStageCount = 0;
  for (const timing of timings) {
    if (timing.phase !== 'non-durable') continue;
    nonDurableStageCount += 1;
    if (timing.status === 'completed') completedStages += 1;
    else if (timing.status === 'timed_out') timedOutStages += 1;
    else if (timing.status === 'skipped') skippedStages += 1;
    else if (timing.status === 'failed') failedStages += 1;
  }

  const totalDurationMs = measureDurationMs(now, shutdownStartedAt);
  const finalReason = reasonRef.current;
  let forceExited = hitOverallCap;
  if (hitOverallCap) {
    // No time left: durable work never started is abandoned, not in flight.
    abandonUnstarted(options.durableDrain);
  }
  const durableInFlight = !durableOutcome.isDrainSettled();
  const durableAbandonedTargets = readTargetList(
    options.durableDrain,
    'abandoned',
  );
  const durableFailedTargets = readTargetList(options.durableDrain, 'failed');
  // Only a drain that reports per-target failures and abandonment can recover
  // an unflushed first result through its later work; otherwise the result
  // itself decides.
  const reportsTargets = reportsPerTargetState(options.durableDrain);
  const budgetResult = durableOutcome.getFinalResult();
  // A drain that failed outright (rejected, threw, malformed or unflushed
  // before its budget) is unsafe even if no target was recorded as failed.
  const drainFailed =
    durableOutcome.status === 'failed' || durableOutcome.hadLateFailure();
  const durableUnsafe =
    drainFailed ||
    durableInFlight ||
    durableAbandonedTargets.length > 0 ||
    durableFailedTargets.length > 0 ||
    (!reportsTargets && !budgetResult.flushed);
  const finalDurableResult: DurableDrainResult =
    reportsTargets && !durableUnsafe
      ? { flushed: true, remaining: 0 }
      : budgetResult;
  let summary: ShutdownSummaryLog = {
    reason: finalReason,
    totalDurationMs,
    overallCapMs,
    hitOverallCap,
    forceExited,
    durableResult: finalDurableResult,
    durableBudgetMs,
    durableBudgetExceeded: durableOutcome.status === 'timed_out',
    durableInFlight,
    durableAbandonedTargets,
    durableFailedTargets,
    durableDrainFailed: drainFailed,
    durableUnsafe,
    stageCount: nonDurableStageCount,
    completedStages,
    timedOutStages,
    skippedStages,
    failedStages,
  };

  const hasWarningCondition =
    hitOverallCap ||
    durableUnsafe ||
    durableOutcome.budgetExceeded ||
    timedOutStages > 0 ||
    failedStages > 0;
  safeLog(
    options.logger,
    hasWarningCondition ? 'warn' : 'info',
    '[shutdown] summary',
    summary,
  );

  if (forceExited) {
    safeLog(
      options.logger,
      'warn',
      durableInFlight
        ? '[shutdown] overall shutdown cap exceeded; force-exiting with durable drain still in flight'
        : '[shutdown] overall shutdown cap exceeded; force-exiting',
      summary,
    );
    try {
      forceExit(finalReason === 'fatal-exit' || durableUnsafe ? 1 : 0);
    } catch (error: unknown) {
      // The process did not exit; say so instead of claiming it did.
      forceExited = false;
      summary = { ...summary, forceExited: false };
      safeLog(options.logger, 'warn', '[shutdown] forceExit hook threw', {
        ...summary,
        errorMessage: formatErrorMessage(error),
      });
    }
  } else if (durableInFlight) {
    safeLog(
      options.logger,
      'warn',
      '[shutdown] durable drain still in flight when shutdown stages finished',
      summary,
    );
  }
  if (durableAbandonedTargets.length > 0) {
    safeLog(
      options.logger,
      'warn',
      '[shutdown] durable work abandoned: too little time left under the cap',
      summary,
    );
  }

  return {
    reason: finalReason,
    totalDurationMs,
    overallCapMs,
    hitOverallCap,
    forceExited,
    durableResult: finalDurableResult,
    durableBudgetMs,
    durableBudgetExceeded: durableOutcome.status === 'timed_out',
    durableInFlight,
    durableAbandonedTargets,
    durableFailedTargets,
    durableDrainFailed: drainFailed,
    durableUnsafe,
    timings,
    summary,
  };
}
