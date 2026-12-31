import { readdir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { isRecord } from '@canopy/execution-engine/node/lib/type-guards';
import {
  assertMemoryAccessContained,
  isMemoryMarkdownFileName,
  readMemoryText,
} from './memory-files';

export type LocalMemorySnapshotReason =
  | 'consolidation'
  | 'rebuild'
  | 'restore'
  | 'sync';

export interface LocalMemorySnapshotSummary {
  id: string;
  createdAt: string;
  reason: LocalMemorySnapshotReason;
  /** Topic files captured alongside the index. */
  topicCount: number;
}

const SNAPSHOTS_DIRNAME = '.snapshots';
const SNAPSHOT_MANIFEST = 'snapshot.json';
const SNAPSHOT_VERSION = 1;
const SNAPSHOT_ID_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[0-9a-f]{8}$/;

interface SnapshotManifest {
  version: 1;
  createdAt: string;
  reason: LocalMemorySnapshotReason;
  hasIndex: boolean;
  topics: string[];
}

/**
 * A scope's index and topic files exactly as they are. An empty scope is
 * `{ memoryMd: null, topicFiles: [] }`, a state like any other, so a caller
 * can always put back what it read.
 */
export interface LocalMemoryState {
  memoryMd: string | null;
  topicFiles: Array<{ filename: string; content: string }>;
}

export interface LocalMemorySnapshotContent extends LocalMemoryState {
  summary: LocalMemorySnapshotSummary;
}

function isNodeError(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === code
  );
}

function snapshotsDir(scopeDir: string): string {
  return join(scopeDir, SNAPSHOTS_DIRNAME);
}

export function isLocalMemorySnapshotId(value: unknown): value is string {
  return typeof value === 'string' && SNAPSHOT_ID_PATTERN.test(value);
}

function isSnapshotTopicFilename(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    basename(value) === value &&
    value !== '.' &&
    value !== '..' &&
    !value.startsWith('.') &&
    isMemoryMarkdownFileName(value)
  );
}

function isSnapshotReason(value: unknown): value is LocalMemorySnapshotReason {
  return (
    value === 'consolidation' ||
    value === 'rebuild' ||
    value === 'restore' ||
    value === 'sync'
  );
}

function parseManifest(value: unknown): SnapshotManifest | null {
  if (
    !isRecord(value) ||
    value.version !== SNAPSHOT_VERSION ||
    typeof value.createdAt !== 'string' ||
    !Number.isFinite(Date.parse(value.createdAt)) ||
    !isSnapshotReason(value.reason) ||
    typeof value.hasIndex !== 'boolean' ||
    !Array.isArray(value.topics) ||
    !value.topics.every(isSnapshotTopicFilename)
  ) {
    return null;
  }
  return {
    version: SNAPSHOT_VERSION,
    createdAt: value.createdAt,
    reason: value.reason,
    hasIndex: value.hasIndex,
    topics: value.topics.filter(isSnapshotTopicFilename),
  };
}

/**
 * Every `topics/*.md` file a snapshot captures, so it holds what a rewrite
 * replaces. Anything that deletes topics on the strength of a snapshot (a
 * restore, a rebuild's clear) lists them here, so it never deletes a file
 * the snapshot could not have saved.
 */
export async function listTopicFilenames(
  scopeDir: string,
  dataDir?: string,
): Promise<string[]> {
  await assertMemoryAccessContained(
    scopeDir,
    join(scopeDir, 'topics'),
    dataDir,
  );
  try {
    const entries = await readdir(join(scopeDir, 'topics'), {
      withFileTypes: true,
    });
    return entries
      .filter((entry) => entry.isFile() && isSnapshotTopicFilename(entry.name))
      .map((entry) => entry.name)
      .sort();
  } catch (error) {
    if (isNodeError(error, 'ENOENT')) return [];
    throw error;
  }
}

async function snapshotIds(
  scopeDir: string,
  dataDir?: string,
): Promise<string[]> {
  await assertMemoryAccessContained(scopeDir, snapshotsDir(scopeDir), dataDir);
  try {
    const entries = await readdir(snapshotsDir(scopeDir), {
      withFileTypes: true,
    });
    return entries
      .filter(
        (entry) => entry.isDirectory() && isLocalMemorySnapshotId(entry.name),
      )
      .map((entry) => entry.name)
      .sort()
      .reverse();
  } catch (error) {
    if (isNodeError(error, 'ENOENT')) return [];
    throw error;
  }
}

/**
 * The summary of a snapshot that could be restored: its manifest and every
 * file the manifest lists read back. Null for a damaged snapshot. Retention
 * and the snapshot list both go through this one check, so a snapshot is
 * counted or offered only when a restore of it could succeed.
 */
async function readableSnapshotSummary(
  scopeDir: string,
  id: string,
  dataDir?: string,
): Promise<LocalMemorySnapshotSummary | null> {
  try {
    return (await readLocalMemorySnapshot(scopeDir, id, dataDir)).summary;
  } catch {
    return null;
  }
}

async function readManifest(
  scopeDir: string,
  id: string,
  dataDir?: string,
): Promise<SnapshotManifest | null> {
  const raw = await readMemoryText(
    join(snapshotsDir(scopeDir), id, SNAPSHOT_MANIFEST),
    scopeDir,
    dataDir,
  );
  if (raw === null) return null;
  try {
    return parseManifest(JSON.parse(raw));
  } catch {
    return null;
  }
}

/**
 * Snapshots that could be restored, newest first. A damaged one (unreadable
 * manifest, or a file it lists missing or unreadable) is skipped and left
 * on disk.
 */
export async function listLocalMemorySnapshots(
  scopeDir: string,
  dataDir?: string,
): Promise<LocalMemorySnapshotSummary[]> {
  const summaries: LocalMemorySnapshotSummary[] = [];
  for (const id of await snapshotIds(scopeDir, dataDir)) {
    const summary = await readableSnapshotSummary(scopeDir, id, dataDir);
    if (summary !== null) summaries.push(summary);
  }
  return summaries;
}

/** The snapshot a read named has no readable manifest. */
export class LocalMemorySnapshotNotFoundError extends Error {
  constructor() {
    super("Couldn't find that memory snapshot.");
    this.name = 'LocalMemorySnapshotNotFoundError';
  }
}

export async function readLocalMemorySnapshot(
  scopeDir: string,
  id: string,
  dataDir?: string,
): Promise<LocalMemorySnapshotContent> {
  if (!isLocalMemorySnapshotId(id)) {
    throw new Error('Choose a memory snapshot.');
  }
  const manifest = await readManifest(scopeDir, id, dataDir);
  if (manifest === null) {
    throw new LocalMemorySnapshotNotFoundError();
  }
  const root = join(snapshotsDir(scopeDir), id);
  const requiredText = async (path: string): Promise<string> => {
    const content = await readMemoryText(path, scopeDir, dataDir);
    if (content === null)
      throw new Error("Couldn't read that memory snapshot.");
    return content;
  };
  const memoryMd = manifest.hasIndex
    ? await requiredText(join(root, 'MEMORY.md'))
    : null;
  const topicFiles: Array<{ filename: string; content: string }> = [];
  for (const filename of manifest.topics) {
    topicFiles.push({
      filename,
      content: await requiredText(join(root, 'topics', filename)),
    });
  }
  return {
    summary: {
      id,
      createdAt: manifest.createdAt,
      reason: manifest.reason,
      topicCount: topicFiles.length,
    },
    memoryMd,
    topicFiles,
  };
}

export {
  SNAPSHOT_MANIFEST,
  SNAPSHOT_VERSION,
  isNodeError,
  isSnapshotTopicFilename,
  readableSnapshotSummary,
  snapshotIds,
  snapshotsDir,
  type SnapshotManifest,
};
