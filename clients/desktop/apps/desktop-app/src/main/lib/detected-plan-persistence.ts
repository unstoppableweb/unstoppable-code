import { isUtf8 } from 'node:buffer';
import { readFile, rm } from 'node:fs/promises';
import {
  installDetectedPlansPathResolver,
  parseDetectedPlansFile,
} from '@canopy/core-runtime/node/plans';
import type { DetectedPlansFile } from '@canopy/desktop-shared/types';
import { resolveDetectedPlansFilePath } from './resolve-worktree';
import { isErrnoException } from './type-guards';

/*
 * Electron main's detected plans: the display read, and the removal of a
 * deleted worktree's file under the fence's dataCleanup hold. The daemon is
 * the only writer of the entries (CAN-9910).
 */

export { readDetectedPlans } from '@canopy/core-runtime/node/plans';

installDetectedPlansPathResolver(resolveDetectedPlansFilePath);

/** Per-file queue, so a removal waits for this process's earlier reads. */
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
