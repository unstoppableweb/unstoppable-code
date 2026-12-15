import { cp, lstat, mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { isNodeError } from '@canopy/memory-store/memory-files';

async function directory(path: string): Promise<boolean> {
  try {
    const info = await lstat(path);
    if (!info.isDirectory()) throw new Error('Unexpected memory backup path');
    return true;
  } catch (error) {
    if (isNodeError(error, 'ENOENT')) return false;
    throw error;
  }
}

// Complete the copy before opening any legacy replica. Never publish a
// partial backup, follow links, or write over a previous handoff.
export async function backupMemoryReplicas(root: string): Promise<void> {
  const source = join(root, 'memory-replicas');
  const backups = join(root, 'backups');
  const parent = join(backups, 'memory-replicas');
  const target = join(parent, 'owner-flip-9910');
  for (const path of [backups, parent]) {
    if (!(await directory(path)))
      await mkdir(path, { recursive: true, mode: 0o700 });
  }
  if (await directory(target)) return;
  const temp = await mkdtemp(join(parent, '.copy-'));
  try {
    if (await directory(source)) {
      await cp(source, join(temp, 'memory-replicas'), {
        recursive: true,
        errorOnExist: true,
        force: false,
        filter: async (path) => {
          const info = await lstat(path);
          if (!info.isDirectory() && !info.isFile())
            throw new Error('Unsupported memory backup entry');
          return true;
        },
      });
    }
    await rename(temp, target);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
