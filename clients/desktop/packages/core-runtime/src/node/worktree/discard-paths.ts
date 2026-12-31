import type { Stats } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';
import { isPathInside } from '../path-safety';

export function errnoCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error))
    return undefined;
  const code = Reflect.get(error, 'code');
  return typeof code === 'string' ? code : undefined;
}

export async function lstatOrNull(filePath: string): Promise<Stats | null> {
  try {
    return await lstat(filePath);
  } catch (error) {
    if (errnoCode(error) === 'ENOENT' || errnoCode(error) === 'ENOTDIR')
      return null;
    throw error;
  }
}

export async function journalTargetPath(
  dataRoot: string,
  workspaceId: string,
  path: string,
): Promise<string> {
  const directory = dirname(path);
  const workspace = dirname(directory);
  const root = dirname(dirname(workspace));
  if (
    resolve(path) !== path ||
    workspace !== join(root, 'workspaces', workspaceId) ||
    ![
      'worktrees',
      'worktrees.noindex',
      'archived-containers',
      'worktree-data',
    ].includes(basename(directory)) ||
    (root !== dataRoot &&
      (isPathInside(dataRoot, root) || (await realpath(root)) !== dataRoot))
  )
    throw new Error('Invalid worktree journal target.');
  const target = join(
    dataRoot,
    'workspaces',
    workspaceId,
    basename(directory),
    basename(path),
  );
  await assertOwnedRecoveryPath(dataRoot, target);
  return target;
}

export async function assertOwnedRecoveryPath(
  dataRoot: string,
  targetPath: string,
): Promise<void> {
  const suffix = relative(resolve(dataRoot), resolve(targetPath));
  if (suffix.startsWith('..') || isAbsolute(suffix)) {
    throw new Error('Recovery path escaped the data root.');
  }
  const canonicalRoot = await realpath(dataRoot).catch((error: unknown) => {
    if (errnoCode(error) === 'ENOENT') return null;
    throw error;
  });
  if (canonicalRoot === null) return;
  let current = dataRoot;
  for (const part of suffix ? suffix.split(sep) : []) {
    current = join(current, part);
    const info = await lstatOrNull(current);
    if (!info) return;
    if (
      info.isSymbolicLink() ||
      (await realpath(current)) !==
        join(canonicalRoot, relative(dataRoot, current))
    ) {
      throw new Error('Aliased recovery path.');
    }
  }
}

export async function journalComparisonPath(
  root: string,
  workspaceId: string,
  saved: string,
): Promise<string | null> {
  const canonicalRoot = await realpath(root).catch(() => null);
  if (canonicalRoot === null) return null;
  const target = await journalTargetPath(canonicalRoot, workspaceId, saved);
  return join(root, relative(canonicalRoot, target));
}
