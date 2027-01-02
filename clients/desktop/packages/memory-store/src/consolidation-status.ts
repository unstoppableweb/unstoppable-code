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
export const CONSOLIDATION_STATUS_MAX_BYTES = 16 * 1024;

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
