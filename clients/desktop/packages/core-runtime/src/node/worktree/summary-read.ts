import { constants as fsConstants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import {
  CORE_SUMMARY_CONTENT_MAX,
  type CoreSummaryGetResult,
  type CoreWorktreeRepoSummary,
  type CoreWorktreeSummaryData,
} from '@canopy/protocol/canopy-core';
import { stableStringify } from '@canopy/protocol/plans';
import { CanopyOperationError } from '../../runtime/errors';
import { worktreeStorageKey } from '../w5/worktree-storage-keys';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export const SUMMARY_NONE = 'none';

const WORKTREE_SUMMARY_FILE_VERSION = 2;

const MAX_WORKTREE_SUMMARY_FILE_BYTES = 4 * 1024 * 1024;

export interface NormalizedWorktreeSummarySnapshot {
  readonly snapshotId: string;
  readonly summary: CoreWorktreeSummaryData;
}

export interface NormalizedWorktreeSummaryFile {
  readonly version: 2;
  readonly summary: CoreWorktreeSummaryData;
  readonly history: readonly NormalizedWorktreeSummarySnapshot[];
}

function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = (hash * 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

function isWorktreeRepoSummary(
  value: unknown,
): value is CoreWorktreeRepoSummary {
  return (
    isRecord(value) &&
    typeof value.name === 'string' &&
    value.name.trim().length > 0 &&
    typeof value.description === 'string' &&
    value.description.trim().length > 0
  );
}

export function isWorktreeSummaryData(
  value: unknown,
): value is CoreWorktreeSummaryData {
  if (!isRecord(value)) return false;
  const {
    title,
    description,
    highlights,
    generatedAt,
    turnCountAtGeneration,
    lastFullRefreshAt,
    lastFullRefreshTurnCount,
    repos,
  } = value;
  return (
    typeof title === 'string' &&
    title.trim().length > 0 &&
    typeof description === 'string' &&
    description.trim().length > 0 &&
    Array.isArray(highlights) &&
    highlights.every(
      (entry): entry is string =>
        typeof entry === 'string' && entry.trim().length > 0,
    ) &&
    typeof generatedAt === 'string' &&
    typeof turnCountAtGeneration === 'number' &&
    Number.isFinite(turnCountAtGeneration) &&
    typeof lastFullRefreshAt === 'string' &&
    typeof lastFullRefreshTurnCount === 'number' &&
    Number.isFinite(lastFullRefreshTurnCount) &&
    (repos === undefined ||
      (Array.isArray(repos) && repos.every(isWorktreeRepoSummary)))
  );
}

function isWorktreeSummarySnapshot(
  value: unknown,
): value is NormalizedWorktreeSummarySnapshot {
  return (
    isRecord(value) &&
    typeof value.snapshotId === 'string' &&
    value.snapshotId.trim().length > 0 &&
    isWorktreeSummaryData(value.summary)
  );
}

export function parseNormalizedWorktreeSummaryFile(
  value: unknown,
): NormalizedWorktreeSummaryFile | null {
  if (!isRecord(value)) return null;
  if (
    typeof value.version === 'number' &&
    value.version > WORKTREE_SUMMARY_FILE_VERSION
  ) {
    return null;
  }

  if (value.version === 2) {
    if (
      !isWorktreeSummaryData(value.summary) ||
      !Array.isArray(value.history)
    ) {
      return null;
    }
    const history: NormalizedWorktreeSummarySnapshot[] = [];
    for (const entry of value.history) {
      if (isWorktreeSummarySnapshot(entry)) {
        history.push({
          snapshotId: entry.snapshotId,
          summary: normalizeSummaryData(entry.summary),
        });
      }
    }
    return {
      version: 2,
      summary: normalizeSummaryData(value.summary),
      history,
    };
  }

  if (value.version === 1 && isWorktreeSummaryData(value.summary)) {
    const summary = normalizeSummaryData(value.summary);
    return {
      version: 2,
      summary,
      history: [
        {
          snapshotId: `legacy-${fnv1aHex(summary.generatedAt)}`,
          summary,
        },
      ],
    };
  }

  return null;
}

function normalizeSummaryData(
  summary: CoreWorktreeSummaryData,
): CoreWorktreeSummaryData {
  return {
    title: summary.title,
    description: summary.description,
    highlights: [...summary.highlights],
    ...(summary.repos !== undefined
      ? {
          repos: summary.repos.map((repo) => ({
            name: repo.name,
            description: repo.description,
          })),
        }
      : {}),
    generatedAt: summary.generatedAt,
    turnCountAtGeneration: summary.turnCountAtGeneration,
    lastFullRefreshAt: summary.lastFullRefreshAt,
    lastFullRefreshTurnCount: summary.lastFullRefreshTurnCount,
  };
}

type SummaryWorkspacesDir = 'workspaces' | 'app-workspaces';

export function resolveDaemonWorktreeSummaryFilePath(
  dataRoot: string,
  workspaceId: string,
  worktreeId: string,
  workspacesDir: SummaryWorkspacesDir = 'workspaces',
): string {
  const storageKey = worktreeStorageKey(workspaceId, worktreeId);
  return join(
    dataRoot,
    workspacesDir,
    workspaceId,
    'summaries',
    `${storageKey}.json`,
  );
}

function isMissingFileError(error: unknown): boolean {
  return (
    isRecord(error) && (error.code === 'ENOENT' || error.code === 'ENOTDIR')
  );
}

interface WorktreeSummaryFileReadOptions {
  readonly workspacesDir?: SummaryWorkspacesDir;
  readonly wantedSnapshotId?: string;
}

function canAnswerForSnapshot(
  parsed: unknown,
  file: NormalizedWorktreeSummaryFile | null,
  snapshotId: string,
): boolean {
  if (file === null) return false;
  const droppedRows =
    isRecord(parsed) &&
    parsed.version === 2 &&
    Array.isArray(parsed.history) &&
    parsed.history.length > file.history.length;
  return (
    !droppedRows || file.history.some((row) => row.snapshotId === snapshotId)
  );
}

export async function readWorktreeSummaryFileFromDataRoot(
  dataRoot: string,
  workspaceId: string,
  worktreeId: string,
  { workspacesDir, wantedSnapshotId }: WorktreeSummaryFileReadOptions = {},
): Promise<NormalizedWorktreeSummaryFile | null> {
  const filePath = resolveDaemonWorktreeSummaryFilePath(
    dataRoot,
    workspaceId,
    worktreeId,
    workspacesDir,
  );
  let raw: string;
  try {
    const handle = await open(
      filePath,
      fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0),
    );
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > MAX_WORKTREE_SUMMARY_FILE_BYTES) {
        throw new CanopyOperationError({
          kind: 'capability_unavailable',
          message: 'The worktree summary file is ineligible for daemon reads.',
          retry: { kind: 'never' },
        });
      }
      raw = await handle.readFile({ encoding: 'utf8' });
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (error instanceof CanopyOperationError) throw error;
    if (isMissingFileError(error)) return null;
    throw new CanopyOperationError({
      kind: 'capability_unavailable',
      message: 'The daemon could not read the worktree summary file.',
      retry: { kind: 'never' },
    });
  }
  let parsed: unknown;
  let file: NormalizedWorktreeSummaryFile | null = null;
  try {
    parsed = JSON.parse(raw);
    file = parseNormalizedWorktreeSummaryFile(parsed);
  } catch {}
  if (
    wantedSnapshotId !== undefined &&
    !canAnswerForSnapshot(parsed, file, wantedSnapshotId)
  )
    throw new CanopyOperationError({
      kind: 'capability_unavailable',
      message: 'The worktree summary file is damaged or from a newer version.',
      retry: { kind: 'never' },
    });
  return file;
}

export function summarySourceRevision(
  file: NormalizedWorktreeSummaryFile | null,
): string {
  return file ? `turns:${file.summary.turnCountAtGeneration}` : SUMMARY_NONE;
}

function summaryContent(summary: CoreWorktreeSummaryData): string {
  return stableStringify({
    title: summary.title,
    description: summary.description,
    highlights: summary.highlights,
    ...(summary.repos
      ? {
          repos: summary.repos.map((repo) => ({
            name: repo.name,
            description: repo.description,
          })),
        }
      : {}),
  });
}

function summaryRevision(generatedAt: string | undefined): number {
  const parsed = generatedAt === undefined ? NaN : Date.parse(generatedAt);
  return Number.isFinite(parsed) ? Math.max(0, Math.trunc(parsed)) : 0;
}

export function projectCoreSummaryGetResult(
  scope: { readonly workspaceId: string; readonly worktreeId: string },
  file: NormalizedWorktreeSummaryFile | null,
  pending: boolean,
  options?: {
    readonly oversizeErrorKind?: 'internal' | 'capability_unavailable';
  },
): CoreSummaryGetResult {
  const resultScope = {
    workspaceId: scope.workspaceId,
    worktreeId: scope.worktreeId,
  };
  if (!file) {
    return {
      summaryId: SUMMARY_NONE,
      scope: resultScope,
      sourceRevision: SUMMARY_NONE,
      content: '',
      state: 'missing',
      revision: 0,
      generatedAt: null,
    };
  }
  const content = summaryContent(file.summary);
  if (content.length > CORE_SUMMARY_CONTENT_MAX) {
    throw new CanopyOperationError({
      kind: options?.oversizeErrorKind ?? 'capability_unavailable',
      message: 'The summary is too large to serve.',
      retry: { kind: 'never' },
    });
  }
  const generatedAt =
    file.summary.generatedAt.length > 0 &&
    Number.isFinite(Date.parse(file.summary.generatedAt))
      ? file.summary.generatedAt
      : null;
  return {
    summaryId:
      file.history[file.history.length - 1]?.snapshotId ?? SUMMARY_NONE,
    scope: resultScope,
    sourceRevision: summarySourceRevision(file),
    content,
    state: pending ? 'stale' : 'ready',
    revision: summaryRevision(file.summary.generatedAt),
    generatedAt,
  };
}
