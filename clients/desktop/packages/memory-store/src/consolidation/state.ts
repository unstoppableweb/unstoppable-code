import { join } from 'node:path';
import type { MemoryConsolidationMetrics } from '@canopy/protocol/local-memory';
import type { UnresolvedTopicLink } from '@canopy/memory-consolidation/link-health';
import { measureMemoryConsolidation } from '@canopy/memory-consolidation/metrics';
import type { MemoryConsolidationResult } from '@canopy/memory-consolidation/run';
import {
  openContainedMemoryFile,
  readMemoryText,
  runWithMemoryWriteAdmission,
  writeMemoryFileAtomicallyUnlocked,
  type MemoryWriteAdmission,
} from '../memory-files';
import { listPendingInboxNotes } from './pending-sources';
import { readLocalMemoryState } from '../snapshot-restore';

export type ConsolidationResultKind =
  | 'success'
  | 'skipped'
  | 'failed'
  | 'cancelled';

export type ConsolidationTaskResult =
  | MemoryConsolidationResult
  | (Omit<MemoryConsolidationResult, 'status'> & { status: 'skipped' });

const CONSOLIDATION_STATE_VERSION = 1;
const CONSOLIDATION_STATE_FILENAME = 'consolidation-state.json';
const CONSOLIDATION_STATUS_FILENAME = 'consolidation-status.json';
const STATUS_MAX_BYTES = 16 * 1024;
const RUN_RESULTS: ReadonlySet<string> = new Set<ConsolidationResultKind>([
  'success',
  'skipped',
  'failed',
  'cancelled',
]);

export interface ConsolidationState {
  version: 1;
  history?: Array<{
    at: string;
    result: ConsolidationResultKind;
    metrics: MemoryConsolidationMetrics | null;
  }>;
  unresolvedLinks?: UnresolvedTopicLink[];
  lastConsolidatedAt?: string;
  lastInputHash?: string;
  lastRunAt?: string;
  lastResult?: ConsolidationResultKind;
  lastReason?: string;
  failureEpisodeStartedAt?: string;
}

export interface ConsolidationRunOutcome {
  result: ConsolidationResultKind;
  reason?: string;
  inputHash?: string;
  at?: string;
  metrics?: MemoryConsolidationMetrics;
  unresolvedLinks?: UnresolvedTopicLink[];
}

export interface ConsolidationStatusSnapshot {
  pendingNotes: number;
  running: boolean;
  lastRunAt: string | null;
  lastResult: ConsolidationResultKind | null;
  lastReason: string | null;
  lastConsolidatedAt: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNodeError(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === code
  );
}

function isTimestamp(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function isInputHash(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

function isRunResult(value: unknown): value is ConsolidationResultKind {
  return typeof value === 'string' && RUN_RESULTS.has(value);
}

function isMetrics(value: unknown): value is MemoryConsolidationMetrics {
  if (!isRecord(value)) return false;
  return (
    [
      'indexBytes',
      'topicCount',
      'topicBytes',
      'inputBytes',
      'brokenLinkCount',
      'orphanTopicCount',
      'repairedLinkCount',
    ].every(
      (key) =>
        typeof value[key] === 'number' &&
        Number.isSafeInteger(value[key]) &&
        value[key] >= 0,
    ) &&
    typeof value.growthBytes === 'number' &&
    Number.isSafeInteger(value.growthBytes) &&
    (value.growthRatio === null ||
      (typeof value.growthRatio === 'number' &&
        Number.isFinite(value.growthRatio)))
  );
}

function metricsOnly(
  value: MemoryConsolidationMetrics,
): MemoryConsolidationMetrics {
  return {
    indexBytes: value.indexBytes,
    topicCount: value.topicCount,
    topicBytes: value.topicBytes,
    inputBytes: value.inputBytes,
    growthBytes: value.growthBytes,
    growthRatio: value.growthRatio,
    brokenLinkCount: value.brokenLinkCount,
    orphanTopicCount: value.orphanTopicCount,
    repairedLinkCount: value.repairedLinkCount,
  };
}

function unresolvedLinks(value: unknown): UnresolvedTopicLink[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter(isRecord)
    .filter(
      (entry): entry is { source: string; target: string } =>
        typeof entry.source === 'string' && typeof entry.target === 'string',
    )
    .map(({ source, target }) => ({ source, target }));
}

function normalizeConsolidationState(
  value: unknown,
): ConsolidationState | null {
  if (!isRecord(value) || value.version !== CONSOLIDATION_STATE_VERSION) {
    return null;
  }
  const state: ConsolidationState = { version: CONSOLIDATION_STATE_VERSION };
  if (
    isTimestamp(value.lastConsolidatedAt) &&
    isInputHash(value.lastInputHash)
  ) {
    state.lastConsolidatedAt = value.lastConsolidatedAt;
    state.lastInputHash = value.lastInputHash;
  }
  if (isTimestamp(value.lastRunAt) && isRunResult(value.lastResult)) {
    state.lastRunAt = value.lastRunAt;
    state.lastResult = value.lastResult;
    if (typeof value.lastReason === 'string' && value.lastReason !== '') {
      state.lastReason = value.lastReason;
    }
  }
  if (
    state.lastResult !== 'success' &&
    isTimestamp(value.failureEpisodeStartedAt)
  ) {
    state.failureEpisodeStartedAt = value.failureEpisodeStartedAt;
  }
  if (Array.isArray(value.history)) {
    state.history = value.history
      .filter(isRecord)
      .flatMap((entry) =>
        isTimestamp(entry.at) &&
        isRunResult(entry.result) &&
        (entry.metrics === null || isMetrics(entry.metrics))
          ? [
              {
                at: entry.at,
                result: entry.result,
                metrics:
                  entry.metrics === null ? null : metricsOnly(entry.metrics),
              },
            ]
          : [],
      )
      .slice(-30);
  }
  if (Array.isArray(value.unresolvedLinks))
    state.unresolvedLinks = unresolvedLinks(value.unresolvedLinks);
  return Object.keys(state).length > 1 ? state : null;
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

export async function readConsolidationStatusState(
  scopeDir: string,
): Promise<ConsolidationState | null> {
  const readBounded = async (
    filename: string,
  ): Promise<ConsolidationState | null> => {
    const path = join(scopeDir, filename);
    const file = await openContainedMemoryFile(scopeDir, path).catch(
      (error: unknown) => {
        if (isNodeError(error, 'ENOENT')) return null;
        throw error;
      },
    );
    if (file === null) return null;
    try {
      const buffer = Buffer.alloc(STATUS_MAX_BYTES + 1);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      if (bytesRead > STATUS_MAX_BYTES) return null;
      try {
        return normalizeConsolidationState(
          JSON.parse(buffer.toString('utf8', 0, bytesRead)),
        );
      } catch {
        return null;
      }
    } finally {
      await file.close();
    }
  };
  return (
    (await readBounded(CONSOLIDATION_STATUS_FILENAME)) ??
    (await readBounded(CONSOLIDATION_STATE_FILENAME))
  );
}

function statusProjection(state: ConsolidationState): ConsolidationState {
  const latest = state.history?.[state.history.length - 1];
  return {
    version: CONSOLIDATION_STATE_VERSION,
    ...(latest &&
    isTimestamp(latest.at) &&
    isRunResult(latest.result) &&
    (latest.metrics === null || isMetrics(latest.metrics))
      ? {
          history: [
            {
              at: new Date(latest.at).toISOString(),
              result: latest.result,
              metrics:
                latest.metrics === null ? null : metricsOnly(latest.metrics),
            },
          ],
        }
      : {}),
    ...(isTimestamp(state.lastConsolidatedAt) &&
    isInputHash(state.lastInputHash)
      ? {
          lastConsolidatedAt: new Date(state.lastConsolidatedAt).toISOString(),
          lastInputHash: state.lastInputHash,
        }
      : {}),
    ...(isTimestamp(state.lastRunAt) && isRunResult(state.lastResult)
      ? {
          lastRunAt: new Date(state.lastRunAt).toISOString(),
          lastResult: state.lastResult,
        }
      : {}),
    ...(state.lastReason
      ? { lastReason: state.lastReason.slice(0, 1024) }
      : {}),
  };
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
  await writeMemoryFileAtomicallyUnlocked(
    scopeDir,
    filePath,
    `${JSON.stringify(payload, null, 2)}\n`,
  );
  await writeMemoryFileAtomicallyUnlocked(
    scopeDir,
    join(scopeDir, CONSOLIDATION_STATUS_FILENAME),
    `${JSON.stringify(statusProjection(payload))}\n`,
  );
}

function runOutcome(result: ConsolidationTaskResult): ConsolidationRunOutcome {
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
  result: ConsolidationTaskResult,
): ConsolidationRunOutcome {
  return {
    ...runOutcome(result),
    ...(result.metrics ? { metrics: result.metrics } : {}),
    ...(result.linkHealth
      ? { unresolvedLinks: result.linkHealth.unresolvedLinks }
      : {}),
  };
}

function isFailureResult(result: ConsolidationResultKind): boolean {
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
      if (entry.result === 'success') break;
      if (!isFailureResult(entry.result)) continue;
      const parsed = Date.parse(entry.at);
      if (!Number.isFinite(parsed)) continue;
      if (Number.isFinite(lastSuccessMs) && parsed < lastSuccessMs) continue;
      if (parsed < earliestMs) {
        earliestMs = parsed;
        earliestAt = entry.at;
      }
    }
  }
  if (earliestAt !== undefined) return earliestAt;
  if (state.lastResult !== undefined && isFailureResult(state.lastResult)) {
    return fallbackAt;
  }
  return undefined;
}

function nextFailureEpisodeStartedAt(
  previous: ConsolidationState | null,
  result: ConsolidationResultKind,
  at: string,
): string | undefined {
  if (result === 'success') return undefined;
  const previousEpisodeStart =
    previous?.lastResult === 'success'
      ? undefined
      : (previous?.failureEpisodeStartedAt ??
        legacyFailureEpisodeStartedAt(previous, at));
  if (isFailureResult(result)) return previousEpisodeStart ?? at;
  return previousEpisodeStart;
}

export async function recordConsolidationRun(
  scopeDir: string,
  outcome: ConsolidationRunOutcome & {
    shouldContinue?: MemoryWriteAdmission;
    onMetrics?: (metrics: MemoryConsolidationMetrics) => void;
  },
): Promise<void> {
  const at = outcome.at ?? new Date().toISOString();
  let effectiveOutcome = outcome;
  if (effectiveOutcome.metrics === undefined) {
    try {
      const state = await readLocalMemoryState(scopeDir);
      const tree = {
        memoryMd: state.memoryMd ?? '',
        topicFiles: state.topicFiles,
      };
      effectiveOutcome = {
        ...effectiveOutcome,
        metrics: measureMemoryConsolidation(tree, tree, 0),
      };
    } catch {
      // Persist outcome even when health metrics cannot be computed.
    }
  }
  const previous = await readConsolidationState(scopeDir).catch(() => null);
  const succeeded =
    effectiveOutcome.result === 'success' &&
    effectiveOutcome.inputHash !== undefined;
  const recorded: ConsolidationRunOutcome =
    effectiveOutcome.result === 'success' && !succeeded
      ? {
          ...effectiveOutcome,
          result: 'failed',
          reason: 'missing-input-hash',
        }
      : effectiveOutcome;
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
      ? { lastConsolidatedAt: at, lastInputHash: effectiveOutcome.inputHash }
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
  if (outcome.shouldContinue) {
    await runWithMemoryWriteAdmission(outcome.shouldContinue, () =>
      writeConsolidationState(scopeDir, state),
    );
  } else {
    await writeConsolidationState(scopeDir, state);
  }
  if (recorded.metrics !== undefined) {
    outcome.onMetrics?.(recorded.metrics);
  }
}

export async function readConsolidationStatus(
  scopeDir: string,
  running: boolean,
): Promise<ConsolidationStatusSnapshot> {
  const [pendingNotes, state] = await Promise.all([
    listPendingInboxNotes(scopeDir)
      .then((names) => names.length)
      .catch(() => 0),
    readConsolidationStatusState(scopeDir).catch(() => null),
  ]);
  return {
    pendingNotes,
    running,
    lastRunAt: state?.lastRunAt ?? state?.lastConsolidatedAt ?? null,
    lastResult:
      state?.lastResult ?? (state?.lastConsolidatedAt ? 'success' : null),
    lastReason: state?.lastReason ?? null,
    lastConsolidatedAt: state?.lastConsolidatedAt ?? null,
  };
}
