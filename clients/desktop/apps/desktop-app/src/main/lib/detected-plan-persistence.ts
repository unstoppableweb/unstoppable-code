import { isUtf8 } from 'node:buffer';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import {
  installDetectedPlansPathResolver,
  parseDetectedPlansFile,
} from '@canopy/core-runtime/node/plans';
import type {
  DetectedPlanEntry,
  DetectedPlanStatus,
  DetectedPlansFile,
} from '@canopy/desktop-shared/types';
import { writeFileAtomically } from './atomic-file';
import { resolveDetectedPlansFilePath } from './resolve-worktree';
import { isErrnoException } from './type-guards';

export { readDetectedPlans } from '@canopy/core-runtime/node/plans';

installDetectedPlansPathResolver(resolveDetectedPlansFilePath);

/**
 * Per-file write queue that serializes read-modify-write operations on the same
 * detected-plans file to prevent concurrent writes from silently dropping data.
 */
const writeLocks = new Map<string, Promise<void>>();

async function withFileLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = writeLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  writeLocks.set(key, next);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (writeLocks.get(key) === next) {
      writeLocks.delete(key);
    }
  }
}

async function readDetectedPlansFileForMutation(
  projectId: string,
  worktreeId: string,
): Promise<DetectedPlansFile> {
  const filePath = resolveDetectedPlansFilePath(projectId, worktreeId);
  let raw: Buffer;
  try {
    raw = await readFile(filePath);
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') {
      return { version: 1, entries: [] };
    }
    throw error;
  }

  if (!isUtf8(raw)) {
    throw new Error('Invalid UTF-8 detected-plan state');
  }
  return parseDetectedPlansFile(raw.toString('utf8'));
}

async function writeDetectedPlansFile(
  projectId: string,
  worktreeId: string,
  file: DetectedPlansFile,
): Promise<void> {
  const filePath = resolveDetectedPlansFilePath(projectId, worktreeId);
  if (file.entries.length === 0) {
    await rm(filePath, { force: true });
    return;
  }

  await mkdir(dirname(filePath), { recursive: true });
  // Install a complete sibling, so a failed save never leaves a torn file
  // that the display read takes for an empty list.
  await writeFileAtomically(filePath, JSON.stringify(file, null, 2), {
    encoding: 'utf8',
    mode: 0o600,
  });
}

/**
 * Append entries to the detected-plans file, deduplicating by
 * `(sourceRepoId, sourceFilePath)`. Returns the full updated list.
 */
export async function appendDetectedPlans(
  projectId: string,
  worktreeId: string,
  entries: DetectedPlanEntry[],
): Promise<DetectedPlanEntry[]> {
  const filePath = resolveDetectedPlansFilePath(projectId, worktreeId);
  return withFileLock(filePath, async () => {
    const file = await readDetectedPlansFileForMutation(projectId, worktreeId);

    const existingKeys = new Set(
      file.entries.map((e) => `${e.sourceRepoId}::${e.sourceFilePath}`),
    );
    const newEntries = entries.filter(
      (e) => !existingKeys.has(`${e.sourceRepoId}::${e.sourceFilePath}`),
    );

    const next: DetectedPlansFile = {
      version: 1,
      entries: [...file.entries, ...newEntries],
    };
    await writeDetectedPlansFile(projectId, worktreeId, next);
    return next.entries;
  });
}

/**
 * Patch a single detected-plan entry by id. Returns the full updated list.
 */
export async function updateDetectedPlan(
  projectId: string,
  worktreeId: string,
  entryId: string,
  patch: {
    status?: DetectedPlanStatus;
    bannerSeen?: boolean;
    importedPlanId?: string;
  },
): Promise<DetectedPlanEntry[]> {
  const filePath = resolveDetectedPlansFilePath(projectId, worktreeId);
  return withFileLock(filePath, async () => {
    const file = await readDetectedPlansFileForMutation(projectId, worktreeId);

    const next: DetectedPlansFile = {
      version: 1,
      entries: file.entries.map((entry) => {
        if (entry.id !== entryId) {
          return entry;
        }
        const updated: DetectedPlanEntry = {
          ...entry,
          ...(patch.status !== undefined ? { status: patch.status } : {}),
          ...(patch.bannerSeen !== undefined
            ? { bannerSeen: patch.bannerSeen }
            : {}),
          ...(patch.importedPlanId !== undefined
            ? { importedPlanId: patch.importedPlanId }
            : {}),
        };
        return updated;
      }),
    };

    await writeDetectedPlansFile(projectId, worktreeId, next);
    return next.entries;
  });
}

/**
 * Set `bannerSeen: true` for all entries with a matching `detectedInChatId`
 * and `status === 'detected'`. Returns the full updated list.
 */
export async function markBannerSeenForChat(
  projectId: string,
  worktreeId: string,
  chatId: string,
): Promise<DetectedPlanEntry[]> {
  const filePath = resolveDetectedPlansFilePath(projectId, worktreeId);
  return withFileLock(filePath, async () => {
    const file = await readDetectedPlansFileForMutation(projectId, worktreeId);

    const next: DetectedPlansFile = {
      version: 1,
      entries: file.entries.map((entry) => {
        if (
          entry.detectedInChatId === chatId &&
          entry.status === 'detected' &&
          !entry.bannerSeen
        ) {
          return { ...entry, bannerSeen: true };
        }
        return entry;
      }),
    };

    await writeDetectedPlansFile(projectId, worktreeId, next);
    return next.entries;
  });
}

/**
 * Remove the detected-plans file for the given worktree entirely.
 */
export async function deleteDetectedPlansForWorktree(
  projectId: string,
  worktreeId: string,
): Promise<void> {
  const filePath = resolveDetectedPlansFilePath(projectId, worktreeId);
  await withFileLock(filePath, async () => {
    await readDetectedPlansFileForMutation(projectId, worktreeId);
    await rm(filePath, { force: true });
  });
}
