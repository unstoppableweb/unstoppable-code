import { createHash } from 'node:crypto';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { app } from 'electron';
import {
  captureNewWorktreeKeys,
  runWithCapturedWorktreeKeys,
} from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import {
  isKeyedSiblingOf,
  restoreCheckedWorktreeStores,
  worktreeStorePath,
} from '@canopy/core-runtime/node/worktree/storage-layout';
import { browserTaskScopeTuple } from '@canopy/protocol/browser-profiles';
import { legacyBrowserPartition } from '@canopy/desktop-shared/node/browser-profiles/owners';
import { getDataDir, getWorktreeStoreRoots } from './paths';
import { validateId } from './validation';
import { isErrnoException } from './type-guards';

function browserTaskSlotPath(workspaceId: string, uuid: string): string {
  const key = createHash('sha256')
    .update(
      browserTaskScopeTuple({
        kind: 'worktree',
        projectId: workspaceId,
        worktreeId: uuid,
      }),
    )
    .digest('hex');
  return join(getDataDir(), 'browser-profiles', 'task-slots', `${key}.json`);
}

async function isRetiredBrowserTaskSlot(path: string): Promise<boolean> {
  const value: unknown = JSON.parse(await readFile(path, 'utf8'));
  return (
    typeof value === 'object' &&
    value !== null &&
    'lifecycle' in value &&
    value.lifecycle === 'retired'
  );
}

function restoredWorktreeStoragePaths(
  workspaceId: string,
  uuid: string,
): string[] {
  return runWithCapturedWorktreeKeys(
    captureNewWorktreeKeys(workspaceId, uuid, uuid),
    () => {
      validateId(workspaceId, 'projectId');
      validateId(uuid, 'scopeId');
      const roots = getWorktreeStoreRoots(workspaceId);
      const legacyPartition = legacyBrowserPartition(workspaceId, uuid);
      return [
        ...restoreCheckedWorktreeStores().map((store) =>
          worktreeStorePath(store, roots, uuid),
        ),
        browserTaskSlotPath(workspaceId, uuid),
        join(
          app.getPath('sessionData'),
          'Partitions',
          legacyPartition.slice('persist:'.length).toLowerCase(),
        ),
      ];
    },
  );
}

export async function isRestoredWorktreeStorageClean(
  workspaceId: string,
  uuid: string,
): Promise<boolean> {
  try {
    const siblings = new Map<string, readonly string[]>();
    const slotPath = browserTaskSlotPath(workspaceId, uuid);
    for (const path of restoredWorktreeStoragePaths(workspaceId, uuid)) {
      let present = true;
      try {
        const stats = await lstat(path);
        if (
          path !== slotPath ||
          !stats.isFile() ||
          !(await isRetiredBrowserTaskSlot(path))
        )
          return false;
      } catch (error) {
        if (!isErrnoException(error) || error.code !== 'ENOENT') return false;
        present = false;
      }
      const parent = dirname(path);
      let entries = siblings.get(parent);
      if (entries === undefined) {
        try {
          entries = await readdir(parent);
        } catch (error) {
          if (!isErrnoException(error) || error.code !== 'ENOENT') return false;
          try {
            await lstat(parent);
            return false;
          } catch (parentError) {
            if (!isErrnoException(parentError) || parentError.code !== 'ENOENT')
              return false;
          }
          entries = [];
        }
        siblings.set(parent, entries);
      }
      const name = basename(path);
      if (
        entries.some(
          (entry) =>
            (entry === name && !present) || isKeyedSiblingOf(entry, name),
        )
      )
        return false;
    }
    return true;
  } catch {
    return false;
  }
}
