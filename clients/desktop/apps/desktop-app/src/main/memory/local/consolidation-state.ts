import type { MemoryConsolidationMetrics } from '@canopy/protocol/local-memory';
import type { UnresolvedTopicLink } from '@canopy/memory-consolidation/link-health';
import { join } from 'node:path';
import type { LocalMemoryConsolidationResult } from '@canopy/desktop-shared/types';
import {
  CONSOLIDATION_STATE_FILENAME,
  CONSOLIDATION_STATE_VERSION,
  CONSOLIDATION_STATUS_FILENAME,
  consolidationStatusProjection,
  isConsolidationTimestamp as isTimestamp,
  normalizeConsolidationState,
  type ConsolidationState,
} from '@canopy/memory-store/consolidation-status';
import {
  beginLocalMemoryConsolidationRun,
  endLocalMemoryConsolidationRun,
} from './consolidation-run-tracker';
import type { RunConsolidationResult } from './consolidation-task';
import {
  LocalMemoryWriteAdmissionError,
  readMemoryText,
  runWithMemoryWriteAdmission,
  writeMemoryFileAtomicallyUnlocked,
  type MemoryWriteAdmission,
} from '@canopy/memory-store/memory-files';

export type { ConsolidationState };

export interface ConsolidationRunOutcome {
  result: LocalMemoryConsolidationResult;
  reason?: string;
  /** Required for `success`; the run is recorded as failed without it. */
  inputHash?: string;
  at?: string;
  metrics?: MemoryConsolidationMetrics;
  unresolvedLinks?: UnresolvedTopicLink[];
}

export async function readConsolidationState(
  scopeDir: string,
): Promise<ConsolidationState | null> {
  const path = join(scopeDir, CONSOLIDATION_STATE_FILENAME);
  const raw = await readMemoryText(path, scopeDir);
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return normalizeConsolidationState(parsed);
  } catch {
    return null;
  }
}

export async function writeConsolidationState(
  scopeDir: string,
  state: Omit<ConsolidationState, 'version'>,
): Promise<void> {
  const filePath = join(scopeDir, CONSOLIDATION_STATE_FILENAME);
  const payload: ConsolidationState = {
    version: CONSOLIDATION_STATE_VERSION,
    ...(state.history ? { history: state.history.slice(-30) } : {}),
    ...(state.unresolvedLinks
      ? { unresolvedLinks: state.unresolvedLinks }
      : {}),
    ...(state.lastConsolidatedAt !== undefined &&
    state.lastInputHash !== undefined
      ? {
          lastConsolidatedAt: state.lastConsolidatedAt,
          lastInputHash: state.lastInputHash,
        }
      : {}),
    ...(state.lastRunAt !== undefined && state.lastResult !== undefined
      ? {
          lastRunAt: state.lastRunAt,
          lastResult: state.lastResult,
          ...(state.lastReason !== undefined
            ? { lastReason: state.lastReason }
            : {}),
        }
      : {}),
    ...(state.lastResult !== 'success' &&
    isTimestamp(state.failureEpisodeStartedAt)
      ? { failureEpisodeStartedAt: state.failureEpisodeStartedAt }
      : {}),
  };
  // Recorded by the scheduler, the manual trigger and the profile refresh
  // without the scope lock, so the temp file must survive a locked write's
  // sweep of abandoned writes.
  await writeMemoryFileAtomicallyUnlocked(
    scopeDir,
    filePath,
    `${JSON.stringify(payload, null, 2)}\n`,
  );
  // The full history/retry state stays canonical. A crash between the two
  // atomic replacements can leave an older status sample, never lose history.
  await writeMemoryFileAtomicallyUnlocked(
    scopeDir,
    join(scopeDir, CONSOLIDATION_STATUS_FILENAME),
    `${JSON.stringify(consolidationStatusProjection(payload))}\n`,
  );
}

/** Maps a task result to the outcome persisted for the explorer status line. */
function runOutcome(result: RunConsolidationResult): ConsolidationRunOutcome {
  switch (result.status) {
    case 'success':
      return result.inputHash === undefined
        ? { result: 'failed', reason: 'missing-input-hash' }
        : {
            result: 'success',
            inputHash: result.inputHash,
            ...(result.notice ? { reason: result.notice } : {}),
          };
    case 'clean':
      return { result: 'skipped', reason: 'clean' };
    case 'skipped':
      return { result: 'skipped', reason: result.reason };
    case 'cancelled':
      return { result: 'cancelled', reason: result.reason ?? 'cancelled' };
    case 'partial':
      return { result: 'failed', reason: result.reason ?? 'partial-output' };
    case 'invalid-output':
      return { result: 'failed', reason: 'invalid-output' };
    case 'failed':
      return { result: 'failed', reason: result.reason ?? 'failed' };
  }
}

export function consolidationRunOutcome(
  result: RunConsolidationResult,
): ConsolidationRunOutcome {
  return {
    ...runOutcome(result),
    ...(result.metrics ? { metrics: result.metrics } : {}),
    ...(result.linkHealth
      ? { unresolvedLinks: result.linkHealth.unresolvedLinks }
      : {}),
  };
}

function isFailureResult(result: LocalMemoryConsolidationResult): boolean {
  return result === 'failed' || result === 'cancelled';
}

function legacyFailureEpisodeStartedAt(
  state: ConsolidationState | null,
  fallbackAt: string,
): string | undefined {
  if (state === null || state.lastResult === 'success') return undefined;
  const lastSuccessMs =
    state.lastConsolidatedAt !== undefined
      ? Date.parse(state.lastConsolidatedAt)
      : Number.NaN;
  let earliestAt: string | undefined;
  let earliestMs = Number.POSITIVE_INFINITY;
  if (state.history !== undefined) {
    for (let index = state.history.length - 1; index >= 0; index -= 1) {
      const entry = state.history[index];
      if (entry.result === 'success') {
        break;
      }
      if (!isFailureResult(entry.result)) continue;
      const parsed = Date.parse(entry.at);
      if (!Number.isFinite(parsed)) continue;
      if (Number.isFinite(lastSuccessMs) && parsed < lastSuccessMs) {
        continue;
      }
      if (parsed < earliestMs) {
        earliestMs = parsed;
        earliestAt = entry.at;
      }
    }
  }
  if (earliestAt !== undefined) {
    return earliestAt;
  }
  if (state.lastResult !== undefined && isFailureResult(state.lastResult)) {
    return fallbackAt;
  }
  return undefined;
}

function nextFailureEpisodeStartedAt(
  previous: ConsolidationState | null,
  result: LocalMemoryConsolidationResult,
  at: string,
): string | undefined {
  if (result === 'success') {
    return undefined;
  }
  const previousEpisodeStart =
    previous?.lastResult === 'success'
      ? undefined
      : (previous?.failureEpisodeStartedAt ??
        legacyFailureEpisodeStartedAt(previous, at));
  if (isFailureResult(result)) {
    return previousEpisodeStart ?? at;
  }
  // A skipped run neither starts a failure episode nor ends an active one.
  return previousEpisodeStart;
}

/**
 * Seeds and persists `failureEpisodeStartedAt` on a legacy failing or
 * cancelled state file that has no saved failure-episode record. Uses the
 * oldest failed or cancelled run in the retained history since the last
 * success, or `now` when none is retained. Never falls back to
 * `lastConsolidatedAt`. Returns the persisted state when a seed was written,
 * or `null` when no migration was needed or another run owns the scope.
 */
export async function seedLegacyFailureEpisode(
  scopeDir: string,
  options: { now?: string; shouldContinue?: MemoryWriteAdmission } = {},
): Promise<ConsolidationState | null> {
  if (!beginLocalMemoryConsolidationRun(scopeDir)) {
    return null;
  }
  try {
    const previous = await readConsolidationState(scopeDir).catch(() => null);
    if (
      previous === null ||
      previous.failureEpisodeStartedAt !== undefined ||
      previous.lastResult === undefined ||
      !isFailureResult(previous.lastResult)
    ) {
      return null;
    }
    const now = options.now ?? new Date().toISOString();
    const failureEpisodeStartedAt = legacyFailureEpisodeStartedAt(
      previous,
      now,
    );
    if (!isTimestamp(failureEpisodeStartedAt)) {
      return null;
    }
    const updated: Omit<ConsolidationState, 'version'> = {
      ...(previous.history !== undefined ? { history: previous.history } : {}),
      ...(previous.unresolvedLinks !== undefined
        ? { unresolvedLinks: previous.unresolvedLinks }
        : {}),
      ...(previous.lastConsolidatedAt !== undefined &&
      previous.lastInputHash !== undefined
        ? {
            lastConsolidatedAt: previous.lastConsolidatedAt,
            lastInputHash: previous.lastInputHash,
          }
        : {}),
      ...(previous.lastRunAt !== undefined && previous.lastResult !== undefined
        ? {
            lastRunAt: previous.lastRunAt,
            lastResult: previous.lastResult,
            ...(previous.lastReason !== undefined
              ? { lastReason: previous.lastReason }
              : {}),
          }
        : {}),
      failureEpisodeStartedAt,
    };
    try {
      if (options.shouldContinue) {
        await runWithMemoryWriteAdmission(options.shouldContinue, () =>
          writeConsolidationState(scopeDir, updated),
        );
      } else {
        await writeConsolidationState(scopeDir, updated);
      }
    } catch (error) {
      if (error instanceof LocalMemoryWriteAdmissionError) return null;
      throw error;
    }
    return { version: CONSOLIDATION_STATE_VERSION, ...updated };
  } finally {
    endLocalMemoryConsolidationRun(scopeDir);
  }
}

/**
 * Records a finished run. A success replaces the last-consolidated pair and
 * clears any active failure episode; any other outcome keeps the previous
 * success intact and updates the last-run and failure-episode fields.
 */
export async function recordConsolidationRun(
  scopeDir: string,
  outcome: ConsolidationRunOutcome & { shouldContinue?: MemoryWriteAdmission },
): Promise<void> {
  const at = outcome.at ?? new Date().toISOString();
  if (outcome.metrics === undefined) {
    try {
      const [{ readLocalMemoryState }, { measureMemoryConsolidation }] =
        await Promise.all([
          import('@canopy/memory-store/snapshot-restore'),
          import('@canopy/memory-consolidation/metrics'),
        ]);
      const state = await readLocalMemoryState(scopeDir);
      const tree = {
        memoryMd: state.memoryMd ?? '',
        topicFiles: state.topicFiles,
      };
      outcome = {
        ...outcome,
        metrics: measureMemoryConsolidation(tree, tree, 0),
      };
    } catch {
      // A bad document may be the original failure. Persist its outcome even
      // when health is unavailable; never substitute an older run's counts.
    }
  }
  const previous = await readConsolidationState(scopeDir).catch(() => null);
  const succeeded =
    outcome.result === 'success' && outcome.inputHash !== undefined;
  const recorded: ConsolidationRunOutcome =
    outcome.result === 'success' && !succeeded
      ? { ...outcome, result: 'failed', reason: 'missing-input-hash' }
      : outcome;
  const carried =
    previous?.lastConsolidatedAt !== undefined &&
    previous.lastInputHash !== undefined
      ? {
          lastConsolidatedAt: previous.lastConsolidatedAt,
          lastInputHash: previous.lastInputHash,
        }
      : {};
  const failureEpisodeStartedAt = nextFailureEpisodeStartedAt(
    previous,
    recorded.result,
    at,
  );
  const state: Omit<ConsolidationState, 'version'> = {
    ...(succeeded
      ? { lastConsolidatedAt: at, lastInputHash: outcome.inputHash }
      : carried),
    history: [
      ...(previous?.history ?? []),
      { at, result: recorded.result, metrics: recorded.metrics ?? null },
    ].slice(-30),
    unresolvedLinks: succeeded
      ? (recorded.unresolvedLinks ?? [])
      : Array.from(
          new Map(
            [
              ...(previous?.unresolvedLinks ?? []),
              ...(recorded.unresolvedLinks ?? []),
            ].map((link) => [JSON.stringify([link.source, link.target]), link]),
          ).values(),
        ),
    lastRunAt: at,
    lastResult: recorded.result,
    ...(recorded.reason !== undefined ? { lastReason: recorded.reason } : {}),
    ...(failureEpisodeStartedAt !== undefined
      ? { failureEpisodeStartedAt }
      : {}),
  };
  try {
    if (outcome.shouldContinue) {
      await runWithMemoryWriteAdmission(outcome.shouldContinue, () =>
        writeConsolidationState(scopeDir, state),
      );
    } else {
      await writeConsolidationState(scopeDir, state);
    }
  } catch (error) {
    if (error instanceof LocalMemoryWriteAdmissionError) return;
    throw error;
  }
  if (recorded.metrics !== undefined) {
    const { recordMemoryConsolidationTelemetry } =
      await import('../../lib/desktop-telemetry');
    recordMemoryConsolidationTelemetry(recorded.metrics);
  }
}
