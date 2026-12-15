import { app as electronApp } from 'electron';
import { lstat, mkdir, readFile, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import {
  loadFolderEntryCommit,
  type FolderEntryCommit,
} from '@canopy/core-platform';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import { resolveContainedRealPath } from '@canopy/core-runtime/node/path-safety';
import {
  runWithCapturedWorktreeKeys,
  worktreeCheckoutName,
  worktreeStorageKey,
} from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import { writeFileAtomically, type AdmittedWriterTarget } from './atomic-file';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import {
  hostOwnedChildAddon,
  selectElectronOwnedChildAddon,
} from '../w5-commit-log/confinement-addon';
import { getWorktreeDataPurgesFilePath } from './paths';
import { isErrnoException, isRecord } from './type-guards';
import { confirmWorktreeDataHold } from './workspace-target-exclusion';
import { deleteDetectedPlansForWorktree } from './detected-plan-persistence';

/**
 * Worktrees whose data was deleted while the daemon could not hold it. The
 * next owner session holds each one, removes its data again and releases it,
 * so a daemon write that landed meanwhile does not bring the data back.
 */
export interface PendingWorktreeDataPurge {
  readonly projectId: string;
  readonly worktreeId: string;
  /**
   * The worktree's storage key and checkout name when it was queued. Its row
   * is gone by the sweep, so a legacy key would otherwise resolve to the ID.
   */
  readonly storageKey: string;
  readonly checkoutName: string;
  /**
   * Preserves deferred panel-layout-mode cleanup for workspaces (such as Cowork
   * Work Entries) that do not track plan files, when remote fence confirmation
   * timed out during cleanup.
   */
  readonly includePanelLayoutMode?: boolean;
}

type PurgeScope = Pick<PendingWorktreeDataPurge, 'projectId' | 'worktreeId'>;

const PURGES_WRITER: AdmittedWriterTarget = {
  namespace: 'worktree_data_purges',
  writer: 'electron_main',
  module: 'main/lib/worktree-data-purge-queue',
};

interface PurgesFile {
  version: 1;
  pending: PendingWorktreeDataPurge[];
}

function isPendingPurge(value: unknown): value is PendingWorktreeDataPurge {
  return (
    isRecord(value) &&
    typeof value.projectId === 'string' &&
    typeof value.worktreeId === 'string' &&
    typeof value.storageKey === 'string' &&
    typeof value.checkoutName === 'string' &&
    (value.includePanelLayoutMode === undefined ||
      typeof value.includePanelLayoutMode === 'boolean')
  );
}

function isPurgesFile(value: unknown): value is PurgesFile {
  return (
    isRecord(value) &&
    value.version === 1 &&
    Array.isArray(value.pending) &&
    value.pending.every(isPendingPurge)
  );
}

const sameScope =
  (scope: PurgeScope) =>
  (entry: PendingWorktreeDataPurge): boolean =>
    entry.projectId === scope.projectId &&
    entry.worktreeId === scope.worktreeId;

/** Read-modify-write cycles on the file run one at a time in this process. */
let queue: Promise<unknown> = Promise.resolve();
function serialized<T>(run: () => Promise<T>): Promise<T> {
  const next = queue.then(run, run);
  queue = next.catch(() => undefined);
  return next;
}

async function read(): Promise<PendingWorktreeDataPurge[]> {
  let text: string;
  try {
    text = await readFile(getWorktreeDataPurgesFilePath(), 'utf8');
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return [];
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  return isPurgesFile(parsed)
    ? parsed.pending.map(
        ({
          projectId,
          worktreeId,
          storageKey,
          checkoutName,
          includePanelLayoutMode,
        }) => ({
          projectId,
          worktreeId,
          storageKey,
          checkoutName,
          ...(includePanelLayoutMode === true
            ? { includePanelLayoutMode: true }
            : {}),
        }),
      )
    : [];
}

async function write(pending: PendingWorktreeDataPurge[]): Promise<void> {
  const path = getWorktreeDataPurgesFilePath();
  await mkdir(dirname(path), { recursive: true });
  const file: PurgesFile = { version: 1, pending };
  await writeFileAtomically(path, JSON.stringify(file, null, 2), {
    encoding: 'utf8',
    mode: 0o600,
    admittedWriter: PURGES_WRITER,
  });
}

export function pendingWorktreeDataPurges(): Promise<
  PendingWorktreeDataPurge[]
> {
  return serialized(read);
}

/**
 * Queues a worktree for the next owner session; once per worktree. Called
 * while its row or captured keys still name its storage.
 */
export function queueWorktreeDataPurge(
  scope: PurgeScope & { readonly includePanelLayoutMode?: boolean },
): Promise<void> {
  const entry: PendingWorktreeDataPurge = {
    projectId: scope.projectId,
    worktreeId: scope.worktreeId,
    storageKey: worktreeStorageKey(scope.projectId, scope.worktreeId),
    checkoutName: worktreeCheckoutName(scope.projectId, scope.worktreeId),
    ...(scope.includePanelLayoutMode === true
      ? { includePanelLayoutMode: true }
      : {}),
  };
  return serialized(async () => {
    const pending = await read();
    const existingIndex = pending.findIndex(sameScope(entry));
    if (existingIndex !== -1) {
      if (
        entry.includePanelLayoutMode === true &&
        pending[existingIndex]?.includePanelLayoutMode !== true
      ) {
        const updated = [...pending];
        updated[existingIndex] = {
          ...pending[existingIndex],
          includePanelLayoutMode: true,
        };
        await write(updated);
      }
      return;
    }
    await write([...pending, entry]);
  });
}

function dropWorktreeDataPurge(swept: PendingWorktreeDataPurge): Promise<void> {
  return serialized(async () => {
    const pending = await read();
    const kept = pending.filter((current) => {
      if (!sameScope(swept)(current)) return true;
      // Retain an entry concurrently upgraded to require panel-layout-mode
      // cleanup after this sweep read an older unflagged copy.
      return (
        current.includePanelLayoutMode === true &&
        swept.includePanelLayoutMode !== true
      );
    });
    if (kept.length !== pending.length) await write(kept);
  });
}

/** One page of a workspace's `core.worktree.list`, as the sweep reads it. */
export interface WorktreeListPage {
  readonly worktreeIds: readonly string[];
  readonly nextCursor: string | null;
  /** Set only on a complete, verified listing. */
  readonly collectionRevision?: number;
}

export type ListWorktreePage = (
  projectId: string,
  cursor: string | undefined,
) => Promise<WorktreeListPage>;

const PURGE_LIST_CALLER: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-main-worktree-data-purge',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: ['core.worktree.read'],
};

/**
 * A page of the workspace's worktrees from `core.worktree.list` on the
 * desktop dispatcher, over the W5 read view main's worktree reads use.
 */
export async function listWorktreePageThroughCore(
  projectId: string,
  cursor: string | undefined,
): Promise<WorktreeListPage> {
  const { getDesktopCanopyRuntime } =
    await import('../canopy-runtime/desktop-runtime-access');
  const page = await getDesktopCanopyRuntime().query(
    'core.worktree.list',
    {
      scope: { workspaceId: projectId },
      pageSize: 500,
      ...(cursor === undefined ? {} : { cursor }),
    },
    { caller: PURGE_LIST_CALLER },
  );
  return {
    worktreeIds: page.items.map((item) => item.worktreeId),
    nextCursor: page.nextCursor,
    ...(page.collectionRevision === undefined
      ? {}
      : { collectionRevision: page.collectionRevision }),
  };
}

const MAX_LISTING_PAGES = 1000;

/**
 * The workspace's worktree IDs, or null unless the listing is complete:
 * every page answered, the last with a null cursor, and every page carrying
 * the same collectionRevision. A cursor that repeats, or a listing still
 * paging after MAX_LISTING_PAGES pages, is incomplete.
 */
async function listAllWorktrees(
  projectId: string,
  listPage: ListWorktreePage,
): Promise<ReadonlySet<string> | null> {
  const ids = new Set<string>();
  const followed = new Set<string>();
  let revision: number | undefined;
  let cursor: string | undefined;
  try {
    for (let pages = 0; ; pages += 1) {
      if (pages === MAX_LISTING_PAGES) return null;
      const page = await listPage(projectId, cursor);
      if (page.collectionRevision === undefined) return null;
      if (revision !== undefined && page.collectionRevision !== revision)
        return null;
      revision = page.collectionRevision;
      for (const id of page.worktreeIds) ids.add(id);
      if (page.nextCursor === null) break;
      if (followed.has(page.nextCursor)) return null;
      followed.add(page.nextCursor);
      cursor = page.nextCursor;
    }
  } catch {
    return null;
  }
  return ids;
}

/**
 * Whether the worktree is gone, from the registry its workspace keeps: the
 * work entries of a Bot or Work Entry workspace, its complete
 * `core.worktree.list` otherwise. Listed (an aborted delete, or an archive
 * restored under the same ID) is live, and a registry that is missing, empty,
 * incomplete or can't be read proves nothing. Only a complete registry
 * without it is gone.
 */
async function worktreeGone(
  scope: PurgeScope,
  listPage: ListWorktreePage,
): Promise<boolean> {
  const { getWorkspaceType, isWorkEntryWorkspace } =
    await import('./workspace-registry');
  let isWorkEntry = isWorkEntryWorkspace(scope.projectId);
  if (!isWorkEntry && getWorkspaceType(scope.projectId) === null) {
    // The first owner snapshot after restart can sweep before the sidebar
    // populates the in-memory workspace type cache; resolve the type from the
    // durable workspace index so a Cowork workspace still reads
    // work-entries.json instead of falling through to code worktree listing.
    try {
      const { readWorkspaceIndexEntriesWithAuthority } =
        await import('./sidebar-items');
      const { entries, authority } =
        await readWorkspaceIndexEntriesWithAuthority();
      if (authority === 'unreadable') return false;
      const entry = entries.find(
        (candidate) => candidate.id === scope.projectId,
      );
      if (entry !== undefined) {
        isWorkEntry = entry.type === 'cowork';
      } else if (authority === 'partial') {
        return false;
      }
    } catch {
      return false;
    }
  }
  if (isWorkEntry) {
    const { readExistingWorkEntryIdentityStrict } =
      await import('./cowork-work-entries-file');
    try {
      // Distinguish a missing or unreadable registry (proves nothing) from a
      // validated on-disk file, including `{ version: 1, entries: [] }`
      // written when the final Work Entry is removed and large valid
      // registries that exceed the in-memory cache budget.
      const lookup = await readExistingWorkEntryIdentityStrict(
        scope.projectId,
        scope.worktreeId,
      );
      return lookup.status === 'absent';
    } catch {
      return false;
    }
  }
  const listed = await listAllWorktrees(scope.projectId, listPage);
  // An empty registry reads the same as one that lost its rows.
  return listed !== null && listed.size > 0 && !listed.has(scope.worktreeId);
}

/** Whether the project keeps this kind of data at all (cowork does not). */
function keeps(
  resolvePath: (projectId: string, worktreeId: string) => string,
  scope: PurgeScope,
): boolean {
  try {
    resolvePath(scope.projectId, scope.worktreeId);
    return true;
  } catch {
    return false;
  }
}

async function keepsData(scope: PurgeScope): Promise<boolean> {
  const { resolveDetectedPlansFilePath, resolveTrackedPlansFilePath } =
    await import('./resolve-worktree');
  return (
    keeps(resolveTrackedPlansFilePath, scope) ||
    keeps(resolveDetectedPlansFilePath, scope)
  );
}

let cachedFolderCommit: FolderEntryCommit | null = null;
let folderCommitOverrideForTests: FolderEntryCommit | 'unavailable' | null =
  null;

/** Tests only: override the handle-relative unlink helper. */
export function setPanelLayoutModeFolderCommitForTests(
  commit: FolderEntryCommit | 'unavailable' | null,
): void {
  folderCommitOverrideForTests = commit;
}

function resolvePanelLayoutModeFolderCommit(
  os: PlatformOperatingSystem,
): FolderEntryCommit | null {
  if (folderCommitOverrideForTests !== null) {
    return folderCommitOverrideForTests === 'unavailable'
      ? null
      : folderCommitOverrideForTests;
  }
  if (cachedFolderCommit !== null) {
    return cachedFolderCommit;
  }
  const addon =
    selectElectronOwnedChildAddon(electronApp?.isPackaged === true) ??
    hostOwnedChildAddon();
  if (addon === undefined) {
    return null;
  }
  try {
    cachedFolderCommit = loadFolderEntryCommit(os, addon);
    return cachedFolderCommit;
  } catch {
    return null;
  }
}

/**
 * Removes `panel-layout-mode.json` only when every ancestor from `dataRoot`
 * down to `worktreeDataDir` is a real non-symlink directory confined inside
 * `dataRoot`. Deletion runs exclusively through handle-relative
 * `folderEntryCommit('unlink', ...)` anchored to `canonicalRoot` via the
 * owned-child addon (verifying both parent and file identities). When handle
 * confinement is unavailable on the host (for example when the addon cannot be
 * loaded or on platforms without a handle-relative unlink export) or detects a
 * changed directory/file identity, the call throws so the purge stays queued
 * instead of falling back to pathname-based deletion.
 */
const MODE_PURGE_REFUSED = 'Refused panel-layout mode purge';

async function removeConfinedPanelLayoutModeFile(
  dataRoot: string,
  worktreeDataDir: string,
): Promise<void> {
  const rel = relative(dataRoot, worktreeDataDir);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`${MODE_PURGE_REFUSED}: outside Canopy data root.`);
  }
  // Resolve the trusted configured dataRoot to its canonical real path first
  // so a symlinked data root works while symlinks/junctions below it remain
  // strictly refused.
  let canonicalRoot: string;
  try {
    canonicalRoot = await realpath(dataRoot);
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return;
    throw error;
  }
  const segments = rel.split(sep).filter(Boolean);
  let current = canonicalRoot;
  for (const segment of segments) {
    current = join(current, segment);
    let stats;
    try {
      stats = await lstat(current);
    } catch (error) {
      if (isErrnoException(error) && error.code === 'ENOENT') return;
      throw error;
    }
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new Error(`${MODE_PURGE_REFUSED}: non-directory ancestor.`);
    }
  }
  await resolveContainedRealPath(canonicalRoot, current);
  const parentStats = await lstat(current, { bigint: true });
  if (parentStats.isSymbolicLink() || !parentStats.isDirectory()) {
    throw new Error(`${MODE_PURGE_REFUSED}: non-directory ancestor.`);
  }
  const modeFile = join(current, 'panel-layout-mode.json');
  try {
    const fileStats = await lstat(modeFile, { bigint: true });
    if (fileStats.isSymbolicLink() || !fileStats.isFile()) {
      throw new Error(`${MODE_PURGE_REFUSED}: non-regular mode file.`);
    }
    await resolveContainedRealPath(canonicalRoot, modeFile);
    const os = hostOperatingSystem();
    const commit = os === null ? null : resolvePanelLayoutModeFolderCommit(os);
    if (commit === null) {
      throw new Error(`${MODE_PURGE_REFUSED}: confined unlink unavailable.`);
    }
    commit('unlink', canonicalRoot, {
      components: [...segments, 'panel-layout-mode.json'],
      folder: `${parentStats.dev}:${parentStats.ino}`,
      entry: `${fileStats.dev}:${fileStats.ino}`,
    });
  } catch (error) {
    if (!(isErrnoException(error) && error.code === 'ENOENT')) {
      throw error;
    }
  }
}

/**
 * Removes the data a daemon writer could bring back: tracked plans,
 * detected plans, and per-worktree layout mode, where the project keeps them.
 * Review state joins this when its writer moves to the daemon. Loaded on use,
 * so the queue stays light.
 */
async function removeWorktreeData(scope: PurgeScope): Promise<void> {
  const { resolveDetectedPlansFilePath, resolveTrackedPlansFilePath } =
    await import('./resolve-worktree');
  if (keeps(resolveTrackedPlansFilePath, scope)) {
    const { deleteTrackedPlansForWorktree } =
      await import('./plan-persistence');
    await deleteTrackedPlansForWorktree(scope.projectId, scope.worktreeId);
  }
  if (keeps(resolveDetectedPlansFilePath, scope)) {
    await deleteDetectedPlansForWorktree(scope.projectId, scope.worktreeId);
  }
  const { getDataDir, getWorktreeDataDir } = await import('./paths');
  await removeConfinedPanelLayoutModeFile(
    getDataDir(),
    getWorktreeDataDir(scope.projectId, scope.worktreeId),
  );
}

/**
 * Holds, removes and releases each queued worktree's data, in order, under
 * the keys captured when it was queued. Only a worktree its registry shows
 * is gone is purged; a listed one, or one whose registry is missing or can't
 * be read, stays queued untouched. A hold that can't be published stops the sweep and keeps the
 * rest queued for the next owner session. A removal that fails keeps that
 * entry queued and the sweep goes on to the next.
 */
export async function sweepPendingWorktreeDataPurges(
  listPage: ListWorktreePage,
): Promise<void> {
  const failures: unknown[] = [];
  for (const entry of await pendingWorktreeDataPurges()) {
    const removed = await runWithCapturedWorktreeKeys(
      {
        workspaceId: entry.projectId,
        worktreeId: entry.worktreeId,
        storageKey: entry.storageKey,
        checkoutName: entry.checkoutName,
      },
      async () => {
        // A project that keeps none of this data has nothing to purge unless
        // panel-layout-mode cleanup was explicitly deferred on fence timeout.
        if (
          !(await keepsData(entry)) &&
          entry.includePanelLayoutMode !== true
        ) {
          return true;
        }
        if (!(await worktreeGone(entry, listPage))) return false;
        const release = await confirmWorktreeDataHold(
          entry.projectId,
          entry.worktreeId,
        );
        try {
          // Checked again under the hold, nearer the removal.
          if (!(await worktreeGone(entry, listPage))) return false;
          await removeWorktreeData(entry);
          return true;
        } catch (error) {
          failures.push(error);
          return false;
        } finally {
          release();
        }
      },
    );
    if (removed) await dropWorktreeDataPurge(entry);
  }
  if (failures.length > 0)
    throw new AggregateError(
      failures,
      'Some deleted worktree data could not be removed again.',
    );
}

/**
 * Holds a worktree's data on the daemon while desktop deletes it, whatever
 * the read routes' latch says. When the hold can't be published, the delete
 * goes ahead and the worktree is queued: the next owner session holds,
 * removes and releases its data again. Never rejects, so a failure here
 * can't block the delete.
 */
export async function holdWorktreeDataForCleanup(
  projectId: string,
  worktreeId: string,
): Promise<() => void> {
  try {
    return await confirmWorktreeDataHold(projectId, worktreeId);
  } catch {
    try {
      const tracksPlans = await keepsData({ projectId, worktreeId });
      await queueWorktreeDataPurge({
        projectId,
        worktreeId,
        ...(tracksPlans ? {} : { includePanelLayoutMode: true }),
      });
    } catch (error) {
      // eslint-disable-next-line no-console
      console.warn('Failed to queue the removal of deleted worktree data.', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return (): void => undefined;
  }
}
