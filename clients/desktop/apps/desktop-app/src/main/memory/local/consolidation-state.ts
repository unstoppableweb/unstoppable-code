import type { MemoryConsolidationMetrics } from '@canopy/protocol/local-memory';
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
  readMemoryText,
  writeMemoryFileAtomicallyUnlocked,
} from '@canopy/memory-store/memory-files';

export interface ConsolidationRunOutcome {
  result: LocalMemoryConsolidationResult;
  reason?: string;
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

async function writeConsolidationState(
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
  await writeMemoryFileAtomicallyUnlocked(
    scopeDir,
    filePath,
    `${JSON.stringify(payload, null, 2)}\n`,
  );
  await writeMemoryFileAtomicallyUnlocked(
    scopeDir,
    join(scopeDir, CONSOLIDATION_STATUS_FILENAME),
    `${JSON.stringify(consolidationStatusProjection(payload))}\n`,
  );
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

export async function recordConsolidationRun(
  scopeDir: string,
  outcome: { readonly result: 'skipped'; readonly reason: string },
): Promise<void> {
  const at = new Date().toISOString();
  let metrics: MemoryConsolidationMetrics | undefined;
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
    metrics = measureMemoryConsolidation(tree, tree, 0);
  } catch {}
  const previous = await readConsolidationState(scopeDir).catch(() => null);
  const failureEpisodeStartedAt =
    previous?.lastResult === 'success'
      ? undefined
      : (previous?.failureEpisodeStartedAt ??
        legacyFailureEpisodeStartedAt(previous, at));
  await writeConsolidationState(scopeDir, {
    ...(previous?.lastConsolidatedAt !== undefined &&
    previous.lastInputHash !== undefined
      ? {
          lastConsolidatedAt: previous.lastConsolidatedAt,
          lastInputHash: previous.lastInputHash,
        }
      : {}),
    history: [
      ...(previous?.history ?? []),
      { at, result: outcome.result, metrics: metrics ?? null },
    ].slice(-30),
    unresolvedLinks: Array.from(
      new Map(
        (previous?.unresolvedLinks ?? []).map((link) => [
          JSON.stringify([link.source, link.target]),
          link,
        ]),
      ).values(),
    ),
    lastRunAt: at,
    lastResult: outcome.result,
    lastReason: outcome.reason,
    ...(failureEpisodeStartedAt !== undefined
      ? { failureEpisodeStartedAt }
      : {}),
  });
  if (metrics !== undefined) {
    const { recordMemoryConsolidationTelemetry } =
      await import('../../lib/desktop-telemetry');
    recordMemoryConsolidationTelemetry(metrics);
  }
}
