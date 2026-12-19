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
} from './work-entry-registry-files';

export type { WorkEntryRegistryWriteOptions } from '@canopy/core-runtime/node/work-entries';

/*
 * The desktop composition of the Work Entry registry repository (CAN-4476):
 * the only module that imports the engine, and the only one that writes
 * work-entries.json. It binds the registry paths, node:fs and today's install
 * (sibling `.work-entries-<uuid>.tmp`, then atomic-file's rename).
 */

let registryReconciler:
  | WorkEntryRegistryReconciler<CoworkWorkEntryData>
  | undefined;

export function setWorkEntryRegistryReconciler(
  reconciler: WorkEntryRegistryReconciler<CoworkWorkEntryData>,
): void {
  registryReconciler = reconciler;
}

/** Called with the resolved workspace id after an entry-list write lands. */
export type WorkEntryListChangeListener = (workspaceId: string) => void;

const listChangeListeners = new Set<WorkEntryListChangeListener>();

/**
 * Observe structural changes to a workspace's Work Entry list — an entry
 * added, removed or moved — which shift every sibling's registry index. The
 * registry cannot import the Portal projection (import cycle), so the
 * projection registers here instead. Returns the unsubscribe function.
 */
export function onWorkEntryListChanged(
  listener: WorkEntryListChangeListener,
): () => void {
  listChangeListeners.add(listener);
  return (): void => {
    listChangeListeners.delete(listener);
  };
}

/** Fired after the registry lock settles; a listener can never fail a write. */
export function notifyWorkEntryListChanged(workspaceId: string): void {
  listChangeListeners.forEach((listener) => {
    try {
      listener(workspaceId);
    } catch {
      // Observers are best-effort mirrors of the durable registry write.
    }
  });
}

function isMissing(error: unknown): boolean {
  return isErrnoException(error) && error.code === 'ENOENT';
}

// CAN-9912: the same lockfile core-daemon's registry writer takes. Main is the
// creating host, so it may still make a missing folder on a first install.
const registryLock = workEntryRegistryFencedLockPort(
  getWorkspaceWorkEntriesFilePath,
  'install',
);

// Activation is fire-and-forget: keep a late lift from clearing the next
// deletion's marker.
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
    // A custom Bot's registry sits in its folder (CAN-7448): every write
    // runs the Bot storage guard first, so none goes through a link or
    // lands for a Bot that is gone or hidden by Labs.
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
    // Late-bound: tests intercept the install by spying on atomic-file.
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
      // As before the lock: a refused Bot store still answers transactions
      // that write nothing, and refuses at its first write.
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

/**
 * Workspace deletion's durable fence (CAN-9912), its first step before any
 * cleanup: the marker other processes' registry writers refuse on, written
 * under the registry lock after any transaction holding it. This process
 * ignores its own marker, so its queued writes still settle.
 */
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

/** Lifts the durable fence for a rolled-back or re-created workspace. */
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

/** Where an export bundle carries the registry. */
export function workEntryRegistryBundleSource(bundleRoot: string): string {
  return join(bundleRoot, WORK_ENTRIES_FILE_NAME);
}

/** Copies the registry's bytes into an export bundle when one exists. */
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

/**
 * Installs a bundle's registry bytes into a freshly created workspace, under
 * its queue. The caller has already refused symlinks and an unparsable file.
 */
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
