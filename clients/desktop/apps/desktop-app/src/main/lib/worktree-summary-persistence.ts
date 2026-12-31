import { randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type {
  WorktreeRepoSummary,
  WorktreeSummaryData,
  WorktreeSummaryFile,
  WorktreeSummaryProvenance,
  WorktreeSummarySnapshot,
} from '@canopy/desktop-shared/types';
import { fnv1aHex } from '@canopy/desktop-shared/lib/stable-hash';
import { worktreeSummaryContentHash } from '@canopy/desktop-shared/lib/worktree-summary-hash';
import { MAX_TELEMETRY_SUMMARIES_PER_WORKTREE } from '@canopy/protocol';
import { writeFileAtomically } from './atomic-file';
import { resolveWorktreeSummaryFilePath } from './resolve-worktree';
import {
  guardBotEntryPaths,
  isCustomBotProject,
} from '../bots/bot-entry-guard';
import { isRecord } from './type-guards';

export type WorktreeSummaryChangeListener = (event: {
  projectId: string;
  worktreeId: string;
  summary: WorktreeSummaryData;
  snapshotId: string;
  isNewSnapshot: boolean;
}) => void;

const worktreeSummaryChangeListeners = new Set<WorktreeSummaryChangeListener>();

export function addWorktreeSummaryChangeListener(
  fn: WorktreeSummaryChangeListener,
): void {
  worktreeSummaryChangeListeners.add(fn);
}

export function removeWorktreeSummaryChangeListener(
  fn: WorktreeSummaryChangeListener,
): void {
  worktreeSummaryChangeListeners.delete(fn);
}

function emitWorktreeSummaryChange(
  projectId: string,
  worktreeId: string,
  summary: WorktreeSummaryData,
  snapshotId: string,
  isNewSnapshot: boolean,
): void {
  worktreeSummaryChangeListeners.forEach((listener) => {
    try {
      listener({ projectId, worktreeId, summary, snapshotId, isNewSnapshot });
    } catch {}
  });
}

async function readWorktreeSummaryFileNormalized(
  projectId: string,
  worktreeId: string,
): Promise<WorktreeSummaryFile | null> {
  try {
    const filePath = resolveWorktreeSummaryFilePath(projectId, worktreeId);
    if (isCustomBotProject(projectId))
      await guardBotEntryPaths(projectId, [filePath]);
    const raw = await readFile(filePath, 'utf8');
    const parsed = parseWorktreeSummaryFile(JSON.parse(raw));
    return parsed.kind === 'present' ? parsed.file : null;
  } catch {
    return null;
  }
}

type WorktreeSummaryFileRead =
  | ParsedWorktreeSummaryFile
  | { readonly kind: 'missing' }
  | { readonly kind: 'unreadable' };

function isMissingFileError(error: unknown): boolean {
  return isRecord(error) && error.code === 'ENOENT';
}

async function readWorktreeSummaryFileForWrite(
  filePath: string,
): Promise<WorktreeSummaryFileRead> {
  let raw: string;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (error) {
    return isMissingFileError(error)
      ? { kind: 'missing' }
      : { kind: 'unreadable' };
  }
  try {
    return parseWorktreeSummaryFile(JSON.parse(raw));
  } catch {
    return { kind: 'corrupt' };
  }
}

export async function readWorktreeSummary(
  projectId: string,
  worktreeId: string,
): Promise<WorktreeSummaryData | null> {
  const file = await readWorktreeSummaryFileNormalized(projectId, worktreeId);
  return file ? file.summary : null;
}

export async function readWorktreeSummaryFile(
  projectId: string,
  worktreeId: string,
): Promise<WorktreeSummaryFile | null> {
  return readWorktreeSummaryFileNormalized(projectId, worktreeId);
}

export interface WorktreeSummaryWriteResult {
  readonly kind: 'written';
  readonly snapshot: WorktreeSummarySnapshot;
  readonly isNewSnapshot: boolean;
  readonly droppedPublishableSnapshotIds: readonly string[];
  readonly strippedPublishableSnapshotIds: readonly string[];
  readonly droppedInvalidSnapshotCount: number;
  readonly replacedCorruptFile: boolean;
}

export type WorktreeSummaryWriteAbortReason = 'unreadable' | 'future_version';

export interface WorktreeSummaryWriteAborted {
  readonly kind: 'aborted';
  readonly reason: WorktreeSummaryWriteAbortReason;
}

function writeAbortReason(
  existing: WorktreeSummaryFileRead,
): WorktreeSummaryWriteAbortReason | null {
  return existing.kind === 'unreadable' || existing.kind === 'future_version'
    ? existing.kind
    : null;
}

export async function readWorktreeSummaryWriteAbortReason(
  projectId: string,
  worktreeId: string,
): Promise<WorktreeSummaryWriteAbortReason | null> {
  try {
    const filePath = resolveWorktreeSummaryFilePath(projectId, worktreeId);
    if (isCustomBotProject(projectId))
      await guardBotEntryPaths(projectId, [filePath]);
    return writeAbortReason(await readWorktreeSummaryFileForWrite(filePath));
  } catch {
    return null;
  }
}

export async function writeWorktreeSummarySnapshot(
  projectId: string,
  worktreeId: string,
  summary: WorktreeSummaryData,
  provenance?: WorktreeSummaryProvenance,
): Promise<WorktreeSummaryWriteResult | WorktreeSummaryWriteAborted | null> {
  try {
    const filePath = resolveWorktreeSummaryFilePath(projectId, worktreeId);
    if (isCustomBotProject(projectId))
      await guardBotEntryPaths(projectId, [filePath]);
    const summaryDir = dirname(filePath);
    await mkdir(summaryDir, { recursive: true });

    const existing = await readWorktreeSummaryFileForWrite(filePath);
    const abortReason = writeAbortReason(existing);
    if (abortReason !== null) return { kind: 'aborted', reason: abortReason };
    const history: WorktreeSummarySnapshot[] =
      existing.kind === 'present' ? [...existing.file.history] : [];

    const newHash = worktreeSummaryContentHash(summary);
    const last = history[history.length - 1];
    const lastHash = last ? worktreeSummaryContentHash(last.summary) : null;

    let snapshot: WorktreeSummarySnapshot;
    let isNewSnapshot: boolean;
    if (last === undefined || lastHash !== newHash) {
      snapshot = {
        snapshotId: randomUUID(),
        summary,
        ...(provenance === undefined ? {} : { provenance }),
      };
      history.push(snapshot);
      isNewSnapshot = true;
    } else {
      snapshot = last;
      isNewSnapshot = false;
    }

    const trimmedHistory = history.slice(-MAX_TELEMETRY_SUMMARIES_PER_WORKTREE);
    const droppedPublishableSnapshotIds = history
      .slice(0, history.length - trimmedHistory.length)
      .filter((dropped) => dropped.provenance?.ledgerPublishable === true)
      .map((dropped) => dropped.snapshotId);

    const payload: WorktreeSummaryFile = {
      version: 2,
      summary,
      history: trimmedHistory,
    };
    await writeFileAtomically(filePath, JSON.stringify(payload, null, 2), {
      encoding: 'utf8',
      durable: true,
    });
    emitWorktreeSummaryChange(
      projectId,
      worktreeId,
      summary,
      snapshot.snapshotId,
      isNewSnapshot,
    );
    return {
      kind: 'written',
      snapshot,
      isNewSnapshot,
      droppedPublishableSnapshotIds,
      strippedPublishableSnapshotIds:
        existing.kind === 'present'
          ? existing.strippedPublishableSnapshotIds
          : [],
      droppedInvalidSnapshotCount:
        existing.kind === 'present' ? existing.droppedInvalidSnapshotCount : 0,
      replacedCorruptFile: existing.kind === 'corrupt',
    };
  } catch {
    return null;
  }
}

export function isWorktreeSummaryData(
  value: unknown,
): value is WorktreeSummaryData {
  if (!isRecord(value)) {
    return false;
  }

  const title = value.title;
  const description = value.description;
  const highlights = value.highlights;
  const generatedAt = value.generatedAt;
  const turnCountAtGeneration = value.turnCountAtGeneration;
  const lastFullRefreshAt = value.lastFullRefreshAt;
  const lastFullRefreshTurnCount = value.lastFullRefreshTurnCount;
  const repos = value.repos;

  return (
    typeof title === 'string' &&
    title.trim().length > 0 &&
    typeof description === 'string' &&
    description.trim().length > 0 &&
    Array.isArray(highlights) &&
    highlights.every(
      (entry) => typeof entry === 'string' && entry.trim().length > 0,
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

export function isWorktreeSummarySnapshot(
  value: unknown,
): value is WorktreeSummarySnapshot {
  if (!isRecord(value)) {
    return false;
  }
  return (
    typeof value.snapshotId === 'string' &&
    value.snapshotId.trim().length > 0 &&
    isWorktreeSummaryData(value.summary)
  );
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

export function isWorktreeSummaryProvenance(
  value: unknown,
): value is WorktreeSummaryProvenance {
  return (
    isRecord(value) &&
    typeof value.generationId === 'string' &&
    value.generationId.trim().length > 0 &&
    isNullableString(value.harness) &&
    isNullableString(value.model) &&
    isNullableString(value.thinkingEffort) &&
    isNullableString(value.observedTaskKey) &&
    typeof value.capturedAt === 'string' &&
    (value.ledgerPublishable === undefined ||
      typeof value.ledgerPublishable === 'boolean')
  );
}

function withValidProvenance(
  snapshot: WorktreeSummarySnapshot,
): WorktreeSummarySnapshot {
  if (
    snapshot.provenance === undefined ||
    isWorktreeSummaryProvenance(snapshot.provenance)
  ) {
    return snapshot;
  }
  const withoutProvenance: WorktreeSummarySnapshot = { ...snapshot };
  delete withoutProvenance.provenance;
  return withoutProvenance;
}

function claimsLedgerPublishable(provenance: unknown): boolean {
  return isRecord(provenance) && provenance.ledgerPublishable === true;
}

type ParsedWorktreeSummaryFile =
  | {
      readonly kind: 'present';
      readonly file: WorktreeSummaryFile;
      readonly droppedInvalidSnapshotCount: number;
      readonly strippedPublishableSnapshotIds: readonly string[];
    }
  | { readonly kind: 'corrupt' }
  | { readonly kind: 'future_version' };

const WORKTREE_SUMMARY_FILE_VERSION = 2;

function parseWorktreeSummaryFile(value: unknown): ParsedWorktreeSummaryFile {
  if (!isRecord(value)) {
    return { kind: 'corrupt' };
  }

  if (
    typeof value.version === 'number' &&
    value.version > WORKTREE_SUMMARY_FILE_VERSION
  ) {
    return { kind: 'future_version' };
  }

  if (value.version === 2) {
    if (!isWorktreeSummaryData(value.summary)) {
      return { kind: 'corrupt' };
    }
    const rawHistory: unknown = value.history;
    if (!Array.isArray(rawHistory)) {
      return { kind: 'corrupt' };
    }
    const validHistory = rawHistory.filter(isWorktreeSummarySnapshot);
    const strippedPublishableSnapshotIds = validHistory
      .filter(
        (snapshot) =>
          snapshot.provenance !== undefined &&
          !isWorktreeSummaryProvenance(snapshot.provenance) &&
          claimsLedgerPublishable(snapshot.provenance),
      )
      .map((snapshot) => snapshot.snapshotId);
    return {
      kind: 'present',
      file: {
        version: 2,
        summary: value.summary,
        history: validHistory.map(withValidProvenance),
      },
      droppedInvalidSnapshotCount: rawHistory.length - validHistory.length,
      strippedPublishableSnapshotIds,
    };
  }

  if (value.version === 1 && isWorktreeSummaryData(value.summary)) {
    const summary = value.summary;
    return {
      kind: 'present',
      file: {
        version: 2,
        summary,
        history: [
          {
            snapshotId: `legacy-${fnv1aHex(summary.generatedAt)}`,
            summary,
          },
        ],
      },
      droppedInvalidSnapshotCount: 0,
      strippedPublishableSnapshotIds: [],
    };
  }

  return { kind: 'corrupt' };
}

function isWorktreeRepoSummary(value: unknown): value is WorktreeRepoSummary {
  if (!isRecord(value)) {
    return false;
  }

  return (
    typeof value.name === 'string' &&
    value.name.trim().length > 0 &&
    typeof value.description === 'string' &&
    value.description.trim().length > 0
  );
}
