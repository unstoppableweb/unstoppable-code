/**
 * Bounded, containment-checked reader for a memory scope's persisted
 * consolidation status (CAN-9910 M2a). core-daemon serves it as
 * `core.memory.consolidation.status.get`, and Electron main's in-process
 * fallback reads through the same function, so both hosts apply one set of
 * containment rules: the ones in `./memory-files`.
 */
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { UnresolvedTopicLink } from '@canopy/memory-consolidation/link-health';
import type { MemoryConsolidationMetrics } from '@canopy/protocol/local-memory';
import {
  MemoryPathNotContainedError,
  assertBotMemoryScopePathContained,
  assertMemoryAccessContained,
  isBotMemoryScopeDir,
  isMemoryMarkdownFileName,
  isNodeError,
  openContainedMemoryFile,
} from './memory-files';

export const CONSOLIDATION_STATE_VERSION = 1;
export const CONSOLIDATION_STATE_FILENAME = 'consolidation-state.json';
export const CONSOLIDATION_STATUS_FILENAME = 'consolidation-status.json';
/** The most a status read takes from either status file. */
export const CONSOLIDATION_STATUS_MAX_BYTES = 16 * 1024;

/** How one consolidation run ended. */
export type ConsolidationRunResult =
  | 'success'
  | 'skipped'
  | 'failed'
  | 'cancelled';

const RUN_RESULTS: ReadonlySet<string> = new Set<ConsolidationRunResult>([
  'success',
  'skipped',
  'failed',
  'cancelled',
]);

/**
 * Persisted per-scope consolidation state. `lastConsolidatedAt` and
 * `lastInputHash` describe the last successful run and always travel
 * together; the `lastRun*` fields describe the most recent run of any
 * outcome; `failureEpisodeStartedAt` records when the current failure or
 * cancellation episode began independently of the capped run history and is
 * cleared on a successful run. Every field is optional so a scope whose only
 * run failed can still record why; files written before the run fields
 * existed remain valid.
 */
export interface ConsolidationState {
  version: 1;
  history?: Array<{
    at: string;
    result: ConsolidationRunResult;
    metrics: MemoryConsolidationMetrics | null;
  }>;
  unresolvedLinks?: UnresolvedTopicLink[];
  lastConsolidatedAt?: string;
  lastInputHash?: string;
  lastRunAt?: string;
  lastResult?: ConsolidationRunResult;
  lastReason?: string;
  failureEpisodeStartedAt?: string;
}

/** A status read's projection of the state, before any in-process overlay. */
export interface MemoryConsolidationStatusRead {
  readonly pendingNotes: number;
  readonly metrics: MemoryConsolidationMetrics | null;
  readonly running: boolean;
  readonly rebuilding: boolean;
  readonly lastRunAt: string | null;
  readonly lastResult: ConsolidationRunResult | null;
  readonly lastReason: string | null;
  readonly lastConsolidatedAt: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A string `Date.parse` reads as a time. */
export function isConsolidationTimestamp(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function isInputHash(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

function isRunResult(value: unknown): value is ConsolidationRunResult {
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

/**
 * The state file's content as {@link ConsolidationState}, keeping only the
 * fields that are well formed, or null when nothing usable is left. Electron
 * main's state writer and every status read use this one parser.
 */
export function normalizeConsolidationState(
  value: unknown,
): ConsolidationState | null {
  if (!isRecord(value) || value.version !== CONSOLIDATION_STATE_VERSION) {
    return null;
  }
  const state: ConsolidationState = { version: CONSOLIDATION_STATE_VERSION };
  if (
    isConsolidationTimestamp(value.lastConsolidatedAt) &&
    isInputHash(value.lastInputHash)
  ) {
    state.lastConsolidatedAt = value.lastConsolidatedAt;
    state.lastInputHash = value.lastInputHash;
  }
  if (
    isConsolidationTimestamp(value.lastRunAt) &&
    isRunResult(value.lastResult)
  ) {
    state.lastRunAt = value.lastRunAt;
    state.lastResult = value.lastResult;
    if (typeof value.lastReason === 'string' && value.lastReason !== '') {
      state.lastReason = value.lastReason;
    }
  }
  if (
    state.lastResult !== 'success' &&
    isConsolidationTimestamp(value.failureEpisodeStartedAt)
  ) {
    state.failureEpisodeStartedAt = value.failureEpisodeStartedAt;
  }
  if (Array.isArray(value.history)) {
    state.history = value.history
      .filter(isRecord)
      .flatMap((entry) =>
        isConsolidationTimestamp(entry.at) &&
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

/**
 * What the small status file holds: the latest run's outcome and metrics and
 * the last success, never retry data, so a status read stays bounded.
 */
export function consolidationStatusProjection(
  state: ConsolidationState,
): ConsolidationState {
  const latest = state.history?.[state.history.length - 1];
  return {
    version: CONSOLIDATION_STATE_VERSION,
    ...(latest &&
    isConsolidationTimestamp(latest.at) &&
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
    ...(isConsolidationTimestamp(state.lastConsolidatedAt) &&
    isInputHash(state.lastInputHash)
      ? {
          lastConsolidatedAt: new Date(state.lastConsolidatedAt).toISOString(),
          lastInputHash: state.lastInputHash,
        }
      : {}),
    ...(isConsolidationTimestamp(state.lastRunAt) &&
    isRunResult(state.lastResult)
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

/**
 * Reads at most {@link CONSOLIDATION_STATUS_MAX_BYTES} of one status file
 * through {@link openContainedMemoryFile}. A missing file reads as null; a
 * file over the limit or that does not parse reads as null too.
 */
async function readBoundedStatusFile(
  scopeDir: string,
  filename: string,
  dataRoot: string,
): Promise<ConsolidationState | null> {
  let handle;
  try {
    handle = await openContainedMemoryFile(
      scopeDir,
      join(scopeDir, filename),
      dataRoot,
    );
  } catch (error) {
    if (isNodeError(error, 'ENOENT')) return null;
    throw error;
  }
  try {
    const buffer = Buffer.alloc(CONSOLIDATION_STATUS_MAX_BYTES + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > CONSOLIDATION_STATUS_MAX_BYTES) return null;
    try {
      return normalizeConsolidationState(
        JSON.parse(buffer.toString('utf8', 0, bytesRead)),
      );
    } catch {
      return null;
    }
  } finally {
    await handle.close();
  }
}

/**
 * The status file, or for state written before it existed, the bounded
 * legacy state file, which holds only small run metadata at its start.
 */
async function readConsolidationStatusState(
  scopeDir: string,
  dataRoot: string,
): Promise<ConsolidationState | null> {
  return (
    (await readBoundedStatusFile(
      scopeDir,
      CONSOLIDATION_STATUS_FILENAME,
      dataRoot,
    )) ??
    (await readBoundedStatusFile(
      scopeDir,
      CONSOLIDATION_STATE_FILENAME,
      dataRoot,
    ))
  );
}

/** Pending inbox notes, as consolidation reads them; unreadable counts none. */
async function countPendingInboxNotes(
  scopeDir: string,
  dataRoot: string,
): Promise<number> {
  const inboxDir = join(scopeDir, 'inbox');
  try {
    await assertMemoryAccessContained(scopeDir, inboxDir, dataRoot);
    const entries = await readdir(inboxDir, { withFileTypes: true });
    return entries.filter(
      (entry) => entry.isFile() && isMemoryMarkdownFileName(entry.name),
    ).length;
  } catch {
    return 0;
  }
}

/**
 * Reads persisted consolidation status and the pending inbox count for one
 * scope directory under `dataRoot`. It does not see in-process run trackers:
 * a host with local in-flight runs overlays `running` and `rebuilding`.
 *
 * A Bot scope whose folders fail containment rejects with
 * {@link MemoryPathNotContainedError}; any other unreadable status reads as
 * no recorded run.
 */
export async function readMemoryConsolidationStatus(
  scopeDir: string,
  dataRoot: string,
): Promise<MemoryConsolidationStatusRead> {
  const isBot = isBotMemoryScopeDir(scopeDir, dataRoot);
  if (isBot) await assertBotMemoryScopePathContained(scopeDir, dataRoot);
  const [pendingNotes, state] = await Promise.all([
    countPendingInboxNotes(scopeDir, dataRoot),
    readConsolidationStatusState(scopeDir, dataRoot).catch((error: unknown) => {
      if (isBot && error instanceof MemoryPathNotContainedError) throw error;
      return null;
    }),
  ]);
  return {
    pendingNotes,
    metrics: state?.history?.[state.history.length - 1]?.metrics ?? null,
    running: false,
    rebuilding: false,
    lastRunAt: state?.lastRunAt ?? state?.lastConsolidatedAt ?? null,
    lastResult:
      state?.lastResult ?? (state?.lastConsolidatedAt ? 'success' : null),
    lastReason: state?.lastReason ?? null,
    lastConsolidatedAt: state?.lastConsolidatedAt ?? null,
  };
}
