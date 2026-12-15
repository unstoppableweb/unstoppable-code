import type {
  MemoryConsolidationRebuildResult,
  MemoryConsolidationStatus,
  ExplorerMemoryTarget,
} from '@canopy/protocol/canopy-core';
import type {
  ConsolidationRecordedOutcome,
  CoreMemoryConsolidationHostPort,
  CoreMemoryConsolidationStorePort,
} from './ports';
import type { ConsolidationRunTracker } from './run-tracker';

export interface ManualConsolidationExecutionOptions {
  readonly scopeDir: string;
  readonly target: ExplorerMemoryTarget;
  readonly store: CoreMemoryConsolidationStorePort;
  readonly host: CoreMemoryConsolidationHostPort;
  readonly runTracker: ConsolidationRunTracker;
  readonly onScopeChanged?: (target: ExplorerMemoryTarget) => void;
  readonly warn?: (message: string) => void;
  readonly signal: AbortSignal;
}

/** A background run (O6) also re-asks before the helper call and commit. */
export interface BackgroundConsolidationExecutionOptions extends ManualConsolidationExecutionOptions {
  readonly shouldContinue?: () => Promise<boolean>;
}

export interface ManualRebuildExecutionOptions extends ManualConsolidationExecutionOptions {
  readonly expectedRevision: string;
}

function failureReason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function persistOutcomeSafely(
  store: CoreMemoryConsolidationStorePort,
  scopeDir: string,
  outcome: ConsolidationRecordedOutcome,
  at: string,
  warn?: (message: string) => void,
): Promise<void> {
  try {
    await store.recordOutcome(scopeDir, { ...outcome, at });
  } catch (error) {
    if (store.isWriteAdmissionError(error)) throw error;
    warn?.(
      `Local memory consolidation outcome was not saved: ${failureReason(error)}`,
    );
  }
}

/**
 * Runs a manual consolidation for one scope under the single-run guard,
 * delegates model selection and helper execution to `host`, records the
 * outcome, and returns fresh status with the finished run layered on top so a
 * failed state write never answers with the pre-run outcome.
 */
export async function runManualConsolidation(
  options: BackgroundConsolidationExecutionOptions,
): Promise<MemoryConsolidationStatus> {
  const { scopeDir, target, store, host, runTracker, onScopeChanged, warn } =
    options;
  if (!runTracker.begin(scopeDir, 'consolidation')) {
    return store.readStatus(scopeDir, true);
  }
  let resolution: Awaited<ReturnType<typeof host.resolveModel>>;
  try {
    resolution = await host.resolveModel(target, options.signal);
  } catch (error) {
    runTracker.end(scopeDir);
    throw error;
  }
  if (resolution.status === 'refused') {
    const outcome: ConsolidationRecordedOutcome = {
      result: resolution.result,
      reason: resolution.reason,
    };
    const finishedAt = new Date().toISOString();
    try {
      await persistOutcomeSafely(store, scopeDir, outcome, finishedAt, warn);
    } finally {
      runTracker.end(scopeDir);
    }
    onScopeChanged?.(target);
    const status = await store.readStatus(scopeDir, false);
    return {
      ...status,
      lastRunAt: finishedAt,
      lastResult: outcome.result,
      lastReason: outcome.reason ?? null,
    };
  }

  onScopeChanged?.(target);
  let outcome: ConsolidationRecordedOutcome;
  try {
    outcome = await store.runConsolidationOnce({
      scopeDir,
      target,
      model: resolution,
      host,
      ...(options.shouldContinue
        ? { shouldContinue: options.shouldContinue }
        : {}),
      signal: options.signal,
    });
  } catch (error) {
    // Scope lock / host unavailable / containment errors propagate as typed
    // protocol errors rather than being masked as a plain failed run.
    if (
      store.isWriteAdmissionError(error) ||
      store.isScopeLockError(error) ||
      store.isHostUnavailableError(error) ||
      store.isPathNotContainedError(error)
    ) {
      runTracker.end(scopeDir);
      onScopeChanged?.(target);
      throw error;
    }
    const helperRefusal = store.extractHelperRefusal?.(error) ?? null;
    if (helperRefusal !== null) {
      outcome = {
        result: helperRefusal.result,
        reason: helperRefusal.reason,
      };
    } else {
      outcome = store.isNoBillingSourceError(error)
        ? { result: 'skipped', reason: failureReason(error) }
        : { result: 'failed', reason: failureReason(error) };
    }
  }
  const finishedAt = new Date().toISOString();
  try {
    await persistOutcomeSafely(store, scopeDir, outcome, finishedAt, warn);
  } finally {
    runTracker.end(scopeDir);
    onScopeChanged?.(target);
  }
  const status = await store.readStatus(scopeDir, false);
  const succeeded = outcome.result === 'success';
  return {
    ...status,
    lastRunAt: finishedAt,
    lastResult: outcome.result,
    lastReason: outcome.reason ?? null,
    ...(succeeded ? { lastConsolidatedAt: finishedAt } : {}),
  };
}

/**
 * Rebuilds one scope from its archived/pending sources under the single-run
 * guard and cross-process write lock, checking `expectedRevision` before any
 * mutation.
 */
export async function runManualRebuild(
  options: ManualRebuildExecutionOptions,
): Promise<MemoryConsolidationRebuildResult> {
  const {
    scopeDir,
    target,
    expectedRevision,
    store,
    host,
    runTracker,
    onScopeChanged,
  } = options;
  if (!runTracker.begin(scopeDir, 'rebuild')) {
    const status = await store.readStatus(scopeDir, true);
    return {
      status: 'skipped',
      reason: 'already-running',
      snapshotId: null,
      restoredInboxNotes: 0,
      restoredImports: 0,
      runs: 0,
      consolidation: status,
    };
  }
  onScopeChanged?.(target);
  let rebuild;
  try {
    rebuild = await store.executeRebuild({
      scopeDir,
      target,
      expectedRevision,
      host,
      ...(onScopeChanged ? { onScopeChanged } : {}),
      signal: options.signal,
    });
  } finally {
    runTracker.end(scopeDir);
    onScopeChanged?.(target);
  }
  const status = await store.readStatus(scopeDir, false);
  return {
    status: rebuild.status,
    reason: rebuild.reason,
    snapshotId: rebuild.snapshotId,
    restoredInboxNotes: rebuild.restoredInboxNotes,
    restoredImports: rebuild.restoredImports,
    runs: rebuild.runs,
    consolidation: status,
  };
}
