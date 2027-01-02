import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { settleAll } from '@canopy/desktop-shared/node/lib/detached-work';
import { isErrnoException } from './type-guards';

async function hasGitPointer(checkoutPath: string): Promise<boolean> {
  try {
    await lstat(join(checkoutPath, '.git'));
    return true;
  } catch (error) {
    if (
      isErrnoException(error) &&
      (error.code === 'ENOENT' || error.code === 'ENOTDIR')
    )
      return false;
    throw error;
  }
}

export async function isFilesOnlyRestoreGitless(
  checkoutPath: string,
  workspaceType: 'single-repo' | 'multi-repo',
): Promise<boolean> {
  if (await hasGitPointer(checkoutPath)) return false;
  if (workspaceType === 'single-repo') return true;
  const repoNames = await readdir(join(checkoutPath, 'repos')).catch(
    (error: unknown) => {
      if (isErrnoException(error) && error.code === 'ENOENT') return [];
      throw error;
    },
  );
  const repoPointers = await settleAll(
    repoNames.map((name) => hasGitPointer(join(checkoutPath, 'repos', name))),
  );
  return !repoPointers.some(Boolean);
}
