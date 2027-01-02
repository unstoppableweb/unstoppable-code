import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { randomUUID } from 'node:crypto';
import { cp, mkdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  clearWorkEntryRegistryRetired,
  createWorkEntryRepository,
  markWorkEntryRegistryRetired,
  workEntryRegistryFencedLockPort,
  type WorkEntryRegistryReconciler,
} from '@canopy/core-runtime/node/work-entries';
import {
  assertAdmittedWriter,
  STORAGE_OWNERSHIP,
} from '@canopy/core-runtime/storage';
import type { CoworkWorkEntryData } from '@canopy/desktop-shared/types';
import { guardBotStorageFile } from '../bots/bot-entry-guard';
import { renameWithRetry } from './atomic-file';
import { parseWorkEntriesFile } from './cowork-work-entries-file';
import { isPathInside } from './path-safety';
import { getWorkspaceDir, getWorkspaceWorkEntriesFilePath } from './paths';
import { publishSidebarItemGroupsChanged } from './sidebar-item-groups';
import { isErrnoException } from './type-guards';
import { KeyedAsyncLock } from './keyed-async-lock';
import {
  WORK_ENTRIES_FILE_NAME,
  workEntryRegistryTempName,
} from '@canopy/core-runtime/node/work-entries/registry-files';

export type { WorkEntryRegistryWriteOptions } from '@canopy/core-runtime/node/work-entries';

let registryReconciler:
  | WorkEntryRegistryReconciler<CoworkWorkEntryData>
  | undefined;

export function setWorkEntryRegistryReconciler(
  reconciler: WorkEntryRegistryReconciler<CoworkWorkEntryData>,
): void {
  registryReconciler = reconciler;
}

export type WorkEntryListChangeListener = (workspaceId: string) => void;

const listChangeListeners = new Set<WorkEntryListChangeListener>();

export function onWorkEntryListChanged(
  listener: WorkEntryListChangeListener,
): () => void {
  listChangeListeners.add(listener);
  return (): void => {
    listChangeListeners.delete(listener);
  };
}

export function notifyWorkEntryListChanged(workspaceId: string): void {
  listChangeListeners.forEach((listener) => {
    try {
      listener(workspaceId);
    } catch {}
  });
}

function isMissing(error: unknown): boolean {
  return isErrnoException(error) && error.code === 'ENOENT';
}

const registryLock = workEntryRegistryFencedLockPort(
  getWorkspaceWorkEntriesFilePath,
  'install',
);

const markerQueue = new KeyedAsyncLock();

export const workEntryRepository = createWorkEntryRepository({
  registryPath: (workspaceId) => getWorkspaceWorkEntriesFilePath(workspaceId),
  io: {
    async readText(path) {
      try {
        return await readFile(path, 'utf8');
      } catch (error) {
        if (isMissing(error)) return null;
        throw error;
      }
    },
    async exists(path) {
      try {
        await stat(path);
        return true;
      } catch (error) {
        if (isMissing(error)) return false;
        throw error;
      }
    },
    async mkdirParent(path) {
      await guardBotStorageFile(path);
      await mkdir(dirname(path), { recursive: true });
    },
    tempPath: (path) =>
      join(dirname(path), workEntryRegistryTempName(randomUUID())),
    async writeFile(path, data) {
      await guardBotStorageFile(path);
      await writeFile(path, data, 'utf8');
    },
    rename: (source, target, options) =>
      renameWithRetry(source, target, options),
    async unlink(path) {
      await guardBotStorageFile(path);
      await unlink(path);
    },
  },
  codec: {
    parse: parseWorkEntriesFile,
    serialize: (file) => JSON.stringify(file, null, 2),
  },
  reconciler: () => registryReconciler,
  publishGroups: (workspaceId) => publishSidebarItemGroupsChanged(workspaceId),
  onListChanged: notifyWorkEntryListChanged,
  async lock(workspaceId, work) {
    try {
      await guardBotStorageFile(getWorkspaceWorkEntriesFilePath(workspaceId));
    } catch (error) {
      return work(() => {
        throw error;
      });
    }
    return registryLock(workspaceId, work);
  },
  assertWriter: () =>
    assertAdmittedWriter(
      'work_entries',
      'electron_main',
      'main/lib/work-entry-repository',
      STORAGE_OWNERSHIP,
    ),
});

export function retireWorkEntryRegistryDurably(
  workspaceId: string,
): Promise<void> {
  return markerQueue.run(workspaceId, async () => {
    const path = getWorkspaceWorkEntriesFilePath(workspaceId);
    await guardBotStorageFile(path);
    await markWorkEntryRegistryRetired(path, {
      platform: hostPlatformOperatingSystem(),
    });
  });
}

export function activateWorkEntryRegistryDurably(
  workspaceId: string,
  signal?: AbortSignal,
  strict?: boolean,
): Promise<void> {
  if (signal?.aborted) return Promise.reject(new Error('App is closing'));
  return markerQueue.run(workspaceId, async () => {
    if (signal?.aborted) throw new Error('App is closing');
    const path = getWorkspaceWorkEntriesFilePath(workspaceId);
    await guardBotStorageFile(path);
    if (signal?.aborted) throw new Error('App is closing');
    await clearWorkEntryRegistryRetired(path, {
      platform: hostPlatformOperatingSystem(),
      ...(signal !== undefined && { signal }),
      ...(strict === true && { strict: true }),
    });
  });
}

export function workEntryRegistryBundleSource(bundleRoot: string): string {
  return join(bundleRoot, WORK_ENTRIES_FILE_NAME);
}

export async function exportWorkEntryRegistry(
  workspaceId: string,
  bundleRoot: string,
): Promise<void> {
  const source = getWorkspaceWorkEntriesFilePath(workspaceId);
  const present = await stat(source).then(
    () => true,
    () => false,
  );
  if (present) await cp(source, workEntryRegistryBundleSource(bundleRoot));
}

export async function importWorkEntryRegistry(
  workspaceId: string,
  source: string,
): Promise<void> {
  const destination = getWorkspaceWorkEntriesFilePath(workspaceId);
  if (!isPathInside(getWorkspaceDir(workspaceId), destination)) {
    throw new Error('Invalid import destination path');
  }
  await workEntryRepository.installRaw(workspaceId, await readFile(source));
}
