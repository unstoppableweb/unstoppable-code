export async function settleBestEffortCleanup(
  cleanup: Promise<unknown>,
): Promise<void> {
  await cleanup.catch(() => undefined);
}

export interface RuntimeCleanupDiagnostic {
  version: 1;
  timestamp: string;
  kind: 'runtime_cleanup_stage';
  reason: 'app-quit' | 'fatal-exit';
  cleanupStage: string;
  cleanupStatus: 'started' | 'completed' | 'failed' | 'stalled' | 'timed_out';
  cleanupElapsedMs: number;
}

const CLEANUP_WAIT_NOTICE_MS = 5_000;

export const DRAINED_PROCESS_EXIT_DEADLINE_MS = 30_000;

export const QUIT_CLEANUP_LIMIT_MS = 60_000;

export class DrainedProcessExitGuard {
  private drainedAt: number | null = null;
  private cleanup:
    | 'pending'
    | 'quit-requested'
    | 'sqlite-settled'
    | 'complete' = 'pending';
  private exited = false;
  private exitTimer: ReturnType<typeof setTimeout> | undefined;
  private releaseCleanup = (): void => undefined;

  constructor(
    private readonly options: {
      exit: () => void;
      report: (event: RuntimeCleanupDiagnostic) => void;
      reason?: RuntimeCleanupDiagnostic['reason'];
      continuesAfterTimeout?: () => boolean;
      settleAtLimit?: () => Promise<void>;
    },
  ) {}

  public async settleCleanup(
    stages: Pick<RuntimeCleanupStages, 'bestEffort'>,
    cleanup: Promise<void>,
  ): Promise<void> {
    const wait = { settled: false, released: false };
    const markSettled = (): void => {
      wait.settled = true;
    };
    const finished = cleanup.then(markSettled, markSettled);
    const released = new Promise<void>((resolve) => {
      this.releaseCleanup = (): void => {
        wait.released = true;
        resolve();
      };
    });
    await stages.bestEffort(
      'quit-cleanup',
      () => Promise.race([finished, released]),
      QUIT_CLEANUP_LIMIT_MS,
    );
    if (!wait.settled && !wait.released) await this.options.settleAtLimit?.();
    if (this.options.continuesAfterTimeout?.() === true)
      this.restartExitDeadline();
    else this.markDrained();
    this.cleanup = 'complete';
    if (wait.settled) await cleanup;
  }

  public markDrained(): void {
    if (this.drainedAt !== null) return;
    this.drainedAt = performance.now();
    this.exitTimer = setTimeout(
      () => this.endWait(),
      DRAINED_PROCESS_EXIT_DEADLINE_MS,
    );
    this.exitTimer.unref();
  }

  private restartExitDeadline(): void {
    clearTimeout(this.exitTimer);
    this.drainedAt = null;
    this.markDrained();
  }

  private endWait(): void {
    if (
      this.cleanup === 'complete' ||
      this.options.continuesAfterTimeout?.() !== true
    ) {
      this.forceExit('timed_out');
      return;
    }
    this.cleanup = 'complete';
    this.restartExitDeadline();
    this.releaseCleanup();
  }

  public markSqliteShutdownSettled(): void {
    if (this.cleanup === 'complete') return;
    const requested = this.cleanup === 'quit-requested';
    this.cleanup = 'sqlite-settled';
    if (requested) this.forceExit('completed');
  }

  public handleRepeatedQuit(hasRegisteredStores: boolean): boolean {
    if (this.drainedAt === null || this.cleanup === 'complete') return false;
    if (hasRegisteredStores && this.cleanup !== 'sqlite-settled') {
      this.cleanup = 'quit-requested';
      return false;
    }
    this.forceExit('completed');
    return true;
  }

  private forceExit(status: 'completed' | 'timed_out'): void {
    if (this.exited || this.drainedAt === null) return;
    this.exited = true;
    try {
      this.options.report({
        version: 1,
        timestamp: new Date().toISOString(),
        kind: 'runtime_cleanup_stage',
        reason: this.options.reason ?? 'app-quit',
        cleanupStage: 'drained-exit',
        cleanupStatus: status,
        cleanupElapsedMs: Math.round(performance.now() - this.drainedAt),
      });
    } catch {}
    this.options.exit();
  }
}

export function handleRepeatedQuitEvent(
  event: { preventDefault(): void },
  guard: DrainedProcessExitGuard | null,
  hasRegisteredSqliteStores: () => boolean,
): void {
  if (!guard?.handleRepeatedQuit(hasRegisteredSqliteStores()))
    event.preventDefault();
}

export class RuntimeCleanupStages {
  constructor(
    private readonly report: (event: RuntimeCleanupDiagnostic) => void,
    private readonly reason: RuntimeCleanupDiagnostic['reason'],
  ) {}

  private begin(stage: string): {
    emit: (status: RuntimeCleanupDiagnostic['cleanupStatus']) => void;
    finish: (status: 'completed' | 'failed' | 'timed_out') => boolean;
  } {
    const startedAt = performance.now();
    let finished = false;
    const emit = (status: RuntimeCleanupDiagnostic['cleanupStatus']): void => {
      if (finished) return;
      try {
        this.report({
          version: 1,
          timestamp: new Date().toISOString(),
          kind: 'runtime_cleanup_stage',
          reason: this.reason,
          cleanupStage: stage,
          cleanupStatus: status,
          cleanupElapsedMs: Math.round(performance.now() - startedAt),
        });
      } catch {}
    };
    emit('started');
    return {
      emit,
      finish: (status): boolean => {
        if (finished) return false;
        emit(status);
        finished = true;
        return true;
      },
    };
  }

  public async run<T>(
    stage: string,
    operation: () => T | Promise<T>,
  ): Promise<T> {
    const observation = this.begin(stage);
    const notice = setTimeout(
      () => observation.emit('stalled'),
      CLEANUP_WAIT_NOTICE_MS,
    );
    notice.unref();
    try {
      const value = await operation();
      observation.finish('completed');
      return value;
    } catch (error) {
      observation.finish('failed');
      throw error;
    } finally {
      clearTimeout(notice);
    }
  }

  public bestEffort(
    stage: string,
    operation: () => Promise<unknown> | void,
    limitMs = CLEANUP_WAIT_NOTICE_MS,
  ): Promise<void> {
    const observation = this.begin(stage);
    return new Promise<void>((resolve) => {
      const finish = (status: 'completed' | 'failed' | 'timed_out'): void => {
        if (!observation.finish(status)) return;
        clearTimeout(deadline);
        resolve();
      };
      const deadline = setTimeout(() => finish('timed_out'), limitMs);
      deadline.unref();
      try {
        void Promise.resolve(operation()).then(
          () => finish('completed'),
          () => finish('failed'),
        );
      } catch {
        finish('failed');
      }
    });
  }
}
