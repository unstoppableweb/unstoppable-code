import type { RmOptions } from 'node:fs';
import { lstat, readdir, rm, rmdir } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { worktreeStorageKey } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import { getCanopyDataDir } from '@canopy/execution-engine/canopy-paths';
import { isPathInside } from '@canopy/execution-engine/node/lib/path-safety';
import { validateId } from '@canopy/execution-engine/node/lib/validation';

export const WORKTREE_DATA_REMOVE_MAX_RETRIES = 20;
export const WORKTREE_DATA_REMOVE_RETRY_DELAY_MS = 100;

function errorCodeOf(error: unknown): string | undefined {
  return typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string'
    ? error.code
    : undefined;
}

async function verifySymlinkFreeWorktreeDataAncestors(
  root: string,
  target: string,
): Promise<'ok' | 'absent'> {
  const parent = dirname(target);
  const rel = relative(root, parent);
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error('Invalid worktree data cleanup path');
  }
  const segments = rel === '' ? [] : rel.split(sep).filter(Boolean);
  let current = root;
  for (let i = 0; i <= segments.length; i += 1) {
    if (i > 0) {
      current = join(current, segments[i - 1]);
    }
    let stats;
    try {
      stats = await lstat(current);
    } catch (error) {
      if (errorCodeOf(error) === 'ENOENT') {
        return 'absent';
      }
      throw error;
    }
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new Error('Invalid worktree data cleanup path');
    }
  }
  return 'ok';
}

export async function removePersistedWorktreeDataDirectory(
  workspaceId: string,
  worktreeId: string,
  options?: {
    worktreeDataRootDir?: string;
    worktreeDataTargetPath?: string;
    removeTree?: (path: string, options: RmOptions) => Promise<void>;
    removeAdoptedEmptyDirectory?: (
      path: string,
      options: RmOptions,
    ) => Promise<void>;
  },
): Promise<void> {
  validateId(workspaceId, 'workspaceId');
  validateId(worktreeId, 'worktreeId');
  const root =
    options?.worktreeDataRootDir ??
    join(getCanopyDataDir(), 'workspaces', workspaceId, 'worktree-data');
  const target =
    options?.worktreeDataTargetPath ??
    join(root, worktreeStorageKey(workspaceId, worktreeId));
  if (target === root || !isPathInside(root, target)) {
    throw new Error('Invalid worktree data cleanup path');
  }
  const ancestorState = await verifySymlinkFreeWorktreeDataAncestors(
    root,
    target,
  );
  if (ancestorState === 'absent') {
    return;
  }
  const rmOptions: RmOptions = {
    recursive: true,
    force: true,
    maxRetries: WORKTREE_DATA_REMOVE_MAX_RETRIES,
    retryDelay: WORKTREE_DATA_REMOVE_RETRY_DELAY_MS,
  };
  if (options?.removeAdoptedEmptyDirectory !== undefined) {
    await options.removeAdoptedEmptyDirectory(target, rmOptions);
    return;
  }
  const removeTree = options?.removeTree ?? rm;
  let stats;
  try {
    stats = await lstat(target);
  } catch (error) {
    if (errorCodeOf(error) === 'ENOENT') {
      return;
    }
    throw error;
  }
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    await removeTree(target, rmOptions);
    return;
  }
  let children: string[];
  try {
    children = await readdir(target);
  } catch (error) {
    if (errorCodeOf(error) === 'ENOENT') {
      return;
    }
    throw error;
  }
  for (const child of children) {
    if (child.toLowerCase() === 'panel-layout.json') continue;
    await removeTree(join(target, child), rmOptions);
  }
  await rmdir(target).catch((error: unknown) => {
    const code = errorCodeOf(error);
    if (code === 'ENOENT' || code === 'ENOTEMPTY' || code === 'EEXIST') {
      return;
    }
    throw error;
  });
}
