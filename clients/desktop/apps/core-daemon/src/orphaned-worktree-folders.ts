import type { BigIntStats } from 'node:fs';
import { lstat, opendir, readdir, realpath } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type {
  FolderCommitEntry,
  FolderEntryCommit,
  FolderEntryUnlink,
} from '@canopy/core-platform';
import { isValidId } from '@canopy/core-runtime/node/identifiers';
import {
  createIndexedWorkspaceLookup,
  readBoundedContainedUtf8,
} from '@canopy/core-runtime/node/panels/daemon-panel-layout';
import { resolveContainedRealPath } from '@canopy/core-runtime/node/path-safety';
import {
  isErrnoException,
  isRecord,
} from '@canopy/core-runtime/node/type-guards';
import { readWorktreeList } from '@canopy/core-runtime/node/workspace/read-formats';
import { WORKTREE_CHECKOUT_ROOT_DIRS } from '@canopy/core-runtime/node/workspace/worktree-checkout-location';
import {
  containedFilePresent,
  hasUnfinishedRemoval,
  withAppExcluded,
  type DeferredCleanupExclusion,
} from './deferred-cleanup-exclusion';

const ORPHANED_FOLDERS_FILE = 'orphaned-worktree-cleanup.json';
const STAGED_FOLDER_NAME = /^\.([a-z0-9][a-z0-9-]*)\.deleting-([0-9a-f-]{36})$/;
const SLICE_MS = 1_500;
const SLICE_PAUSE_MS = 250;
const LISTING_LIMIT = 256;

interface OrphanedFolder {
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly worktreePath: string;
  readonly cleanupPath: string;
  readonly recordedPaths: readonly string[];
  readonly device: number;
  readonly inode: number;
}

interface HeldFolder {
  readonly path: string;
  readonly identity: string;
}

interface LeftoverEntry extends HeldFolder {
  readonly isFolder: boolean;
}

export interface OrphanedFolderCleanupOptions extends DeferredCleanupExclusion {
  readonly commit: FolderEntryCommit;
  readonly unlinkEntry: FolderEntryUnlink;
  readonly sliceMs?: number;
}

function identityOf({ dev, ino }: BigIntStats): string {
  return `${dev}:${ino}`;
}

async function inspect(path: string): Promise<BigIntStats | null> {
  try {
    return await lstat(path, { bigint: true });
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return null;
    throw error;
  }
}

function nativeTarget(
  dataRoot: string,
  folder: HeldFolder,
  entry: HeldFolder,
): FolderCommitEntry {
  return {
    components: relative(dataRoot, entry.path).split(sep),
    folder: folder.identity,
    entry: entry.identity,
  };
}

async function checkoutsFolder(
  dataRoot: string,
  workspaceId: string,
  recordedParent: string,
): Promise<string | null> {
  const recorded = await realpath(recordedParent).catch(() => null);
  if (recorded === null) return null;
  for (const name of WORKTREE_CHECKOUT_ROOT_DIRS) {
    const checkouts = join(dataRoot, 'workspaces', workspaceId, name);
    if ((await realpath(checkouts).catch(() => null)) === recorded)
      return checkouts;
  }
  return null;
}

async function orphanedFolder(
  dataRoot: string,
  value: unknown,
): Promise<OrphanedFolder | null> {
  if (!isRecord(value) || value.repoId !== undefined) return null;
  const { workspaceId, worktreeId, worktreePath, device, inode } = value;
  if (
    !isValidId(workspaceId) ||
    !isValidId(worktreeId) ||
    typeof worktreePath !== 'string' ||
    typeof device !== 'number' ||
    typeof inode !== 'number' ||
    !Number.isSafeInteger(device) ||
    !Number.isSafeInteger(inode)
  )
    return null;
  const recordedPath = resolve(worktreePath);
  if (basename(recordedPath) !== worktreeId) return null;
  const checkouts = await checkoutsFolder(
    dataRoot,
    workspaceId,
    dirname(recordedPath),
  );
  if (checkouts === null) return null;
  const folder = {
    workspaceId,
    worktreeId,
    worktreePath: join(checkouts, worktreeId),
    device,
    inode,
  };
  if (value.cleanupPath === undefined)
    return {
      ...folder,
      cleanupPath: folder.worktreePath,
      recordedPaths: [recordedPath],
    };
  if (typeof value.cleanupPath !== 'string') return null;
  const stagedPath = resolve(value.cleanupPath);
  const stagedName = basename(stagedPath);
  return dirname(stagedPath) === dirname(recordedPath) &&
    STAGED_FOLDER_NAME.exec(stagedName)?.[1] === worktreeId
    ? {
        ...folder,
        cleanupPath: join(checkouts, stagedName),
        recordedPaths: [recordedPath, stagedPath],
      }
    : null;
}

async function readOrphanedFolders(
  dataRoot: string,
): Promise<readonly OrphanedFolder[]> {
  const read = await readBoundedContainedUtf8(
    dataRoot,
    join(dataRoot, ORPHANED_FOLDERS_FILE),
  );
  if (read.status !== 'ok') return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(read.content);
  } catch {
    return [];
  }
  if (
    !isRecord(parsed) ||
    parsed.version !== 1 ||
    !Array.isArray(parsed.entries)
  )
    return [];
  const entries: readonly unknown[] = parsed.entries;
  const folders = await Promise.all(
    entries.map((entry) => orphanedFolder(dataRoot, entry)),
  );
  return folders.flatMap((folder) => folder ?? []);
}

async function hasRecordedIdentity(folder: OrphanedFolder): Promise<boolean> {
  const stats = await inspect(folder.cleanupPath);
  return (
    stats !== null &&
    stats.isDirectory() &&
    stats.dev === BigInt(folder.device) &&
    stats.ino === BigInt(folder.inode)
  );
}

async function unnamedByItsProject(
  dataRoot: string,
  { workspaceId, worktreeId }: OrphanedFolder,
): Promise<boolean> {
  if (!(await containedFilePresent(dataRoot, 'workspaces', 'index.json')))
    return false;
  const project = await createIndexedWorkspaceLookup(dataRoot)(workspaceId);
  if (project === 'incomplete') return false;
  const read = await readBoundedContainedUtf8(
    dataRoot,
    join(dataRoot, 'workspaces', workspaceId, 'worktrees.json'),
  );
  if (read.status === 'absent') return project === 'absent';
  if (read.status !== 'ok') return false;
  const list = readWorktreeList(
    { state: 'present', raw: read.content },
    workspaceId,
  );
  return (
    list.authority === 'ok' &&
    list.complete &&
    !list.worktrees.some(
      (row) =>
        row.uuid === worktreeId ||
        row.displayName === worktreeId ||
        row.storageKey === worktreeId,
    )
  );
}

async function unnamedByAnyProject(
  dataRoot: string,
  { worktreePath, cleanupPath, recordedPaths }: OrphanedFolder,
): Promise<boolean> {
  const belowRoot = [worktreePath, cleanupPath].map((path) =>
    path.slice(dataRoot.length),
  );
  const mentions = [...belowRoot, ...recordedPaths].flatMap((path) => {
    const text = JSON.stringify(path).slice(1, -1);
    return [`${text}"`, `${text}/`];
  });
  for (const project of await readdir(join(dataRoot, 'workspaces'), {
    withFileTypes: true,
  })) {
    if (project.isFile()) continue;
    for (const name of ['worktrees.json', 'workspace.json']) {
      const read = await readBoundedContainedUtf8(
        dataRoot,
        join(dataRoot, 'workspaces', project.name, name),
      );
      if (read.status === 'unreadable') return false;
      if (
        read.status === 'ok' &&
        mentions.some((mention) => read.content.includes(mention))
      )
        return false;
    }
  }
  return true;
}

async function stillOrphaned(
  dataRoot: string,
  folder: OrphanedFolder,
): Promise<boolean> {
  const recorded = (await readOrphanedFolders(dataRoot)).some(
    (current) =>
      current.workspaceId === folder.workspaceId &&
      current.cleanupPath === folder.cleanupPath &&
      current.device === folder.device &&
      current.inode === folder.inode,
  );
  if (
    !recorded ||
    (await hasUnfinishedRemoval(dataRoot, folder.workspaceId)) ||
    !(await unnamedByItsProject(dataRoot, folder)) ||
    !(await unnamedByAnyProject(dataRoot, folder))
  )
    return false;
  if (!(await hasRecordedIdentity(folder))) return false;
  await resolveContainedRealPath(dataRoot, folder.cleanupPath);
  return true;
}

async function assertUnchanged(folders: readonly HeldFolder[]): Promise<void> {
  for (const { path, identity } of folders) {
    const stats = await inspect(path);
    if (!stats?.isDirectory() || identityOf(stats) !== identity)
      throw new Error('A leftover worktree folder changed during its removal.');
  }
}

async function nextEntries(
  folder: HeldFolder,
  device: bigint,
): Promise<readonly LeftoverEntry[]> {
  const entries: LeftoverEntry[] = [];
  for await (const { name } of await opendir(folder.path)) {
    const path = join(folder.path, name);
    const stats = await inspect(path);
    if (stats === null) continue;
    const isFolder = stats.isDirectory();
    if (isFolder && stats.dev !== device)
      throw new Error('A leftover worktree folder contains another volume.');
    entries.push({ path, identity: identityOf(stats), isFolder });
    if (entries.length === LISTING_LIMIT) break;
  }
  return entries;
}

async function emptyFolderUntil(
  options: OrphanedFolderCleanupOptions,
  parents: readonly HeldFolder[],
  folder: HeldFolder,
  device: bigint,
  expired: () => boolean,
): Promise<boolean> {
  const { dataRoot, commit, unlinkEntry } = options;
  const chain = [...parents, folder];
  for (;;) {
    if (expired()) return false;
    await assertUnchanged(chain);
    const entries = await nextEntries(folder, device);
    if (entries.length === 0) return true;
    for (const entry of entries) {
      if (expired()) return false;
      const target = nativeTarget(dataRoot, folder, entry);
      if (!entry.isFolder) {
        try {
          unlinkEntry(dataRoot, target);
        } catch (error) {
          if (!isErrnoException(error) || error.code !== 'ENOENT') throw error;
        }
        continue;
      }
      if (!(await emptyFolderUntil(options, chain, entry, device, expired)))
        return false;
      commit('rmdir', dataRoot, target);
    }
  }
}

async function removeFolderUntil(
  options: OrphanedFolderCleanupOptions,
  { cleanupPath, device, inode }: OrphanedFolder,
  expired: () => boolean,
): Promise<boolean> {
  const parentPath = dirname(cleanupPath);
  const parentStats = await inspect(parentPath);
  if (!parentStats?.isDirectory())
    throw new Error('A leftover worktree folder is no longer in its project.');
  const parent = { path: parentPath, identity: identityOf(parentStats) };
  const folder = { path: cleanupPath, identity: `${device}:${inode}` };
  if (!(await emptyFolderUntil(options, [], folder, BigInt(device), expired)))
    return false;
  options.commit(
    'rmdir',
    options.dataRoot,
    nativeTarget(options.dataRoot, parent, folder),
  );
  return true;
}

async function finishFolder(
  options: OrphanedFolderCleanupOptions,
  folder: OrphanedFolder,
  signal: AbortSignal,
): Promise<'settled' | 'app-running'> {
  const { dataRoot, sliceMs = SLICE_MS } = options;
  while (!signal.aborted && (await hasRecordedIdentity(folder))) {
    const outcome = await withAppExcluded<'settled' | 'more'>(
      options,
      folder.workspaceId,
      signal,
      async () => {
        if (!(await stillOrphaned(dataRoot, folder))) return 'settled';
        const deadline = performance.now() + sliceMs;
        const removed = await removeFolderUntil(
          options,
          folder,
          () => signal.aborted || performance.now() >= deadline,
        );
        return removed ? 'settled' : 'more';
      },
    ).finally(() => delay(SLICE_PAUSE_MS, undefined, { signal }));
    if (outcome !== 'more') return outcome;
  }
  return 'settled';
}

export async function removeOrphanedWorktreeFolders(
  options: OrphanedFolderCleanupOptions,
  signal: AbortSignal,
  warn: (error: unknown) => void,
): Promise<'settled' | 'app-running'> {
  for (const folder of await readOrphanedFolders(options.dataRoot)) {
    if (signal.aborted) break;
    try {
      if ((await finishFolder(options, folder, signal)) === 'app-running')
        return 'app-running';
    } catch (error) {
      if (!signal.aborted) warn(error);
    }
  }
  return 'settled';
}
