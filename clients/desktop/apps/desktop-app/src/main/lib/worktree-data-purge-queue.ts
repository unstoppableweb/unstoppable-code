import { app as electronApp } from 'electron';
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rmdir,
} from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import {
  APP_ADVISOR_BOT_ID,
  botIdForProjectId,
  isCustomBotProject,
} from '@canopy/protocol/chat-targets';
import {
  CODE_REVIEW_CHAT_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
} from '@canopy/desktop-shared/types';
import { readBotRegistryLoadState } from '@canopy/core-runtime/node/bots/registry-store';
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
import {
  currentLocalFenceHolder,
  deferUntilLocalFenceHolderEnds,
  type LocalFenceHolder,
} from '../app-advisor/local-fence-holder';
import { writeFileAtomically, type AdmittedWriterTarget } from './atomic-file';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import {
  hostOwnedChildAddon,
  selectElectronOwnedChildAddon,
} from '../w5-commit-log/confinement-addon';
import { getWorktreeDataPurgesFilePath, w5RecordReadPaths } from './paths';
import { readWorktreeList } from '@canopy/core-runtime/node/workspace/read-formats';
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
  /**
   * Preserves deferred daemon-owned `panel-layout.json` cleanup when fence
   * publication or daemon layout cleanup could not complete during teardown.
   */
  readonly includePanelLayout?: boolean;
  /**
   * True when deferred cleanup was queued during whole-workspace deletion so
   * the sweep verifies workspace absence against the complete workspace index
   * rather than expecting the deleted workspace's per-worktree registry.
   */
  readonly workspaceDeleted?: boolean;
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
      typeof value.includePanelLayoutMode === 'boolean') &&
    (value.includePanelLayout === undefined ||
      typeof value.includePanelLayout === 'boolean') &&
    (value.workspaceDeleted === undefined ||
      typeof value.workspaceDeleted === 'boolean')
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
          includePanelLayout,
          workspaceDeleted,
        }) => ({
          projectId,
          worktreeId,
          storageKey,
          checkoutName,
          ...(includePanelLayoutMode === true
            ? { includePanelLayoutMode: true }
            : {}),
          ...(includePanelLayout === true ? { includePanelLayout: true } : {}),
          ...(workspaceDeleted === true ? { workspaceDeleted: true } : {}),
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
 * while its row or captured keys still name its storage. Queued inside a
 * fence holder, it also sweeps once that holder ends (see
 * {@link sweepAfterLocalFenceHolderEnds}).
 */
export function queueWorktreeDataPurge(
  scope: PurgeScope & {
    readonly storageKey?: string;
    readonly checkoutName?: string;
    readonly includePanelLayoutMode?: boolean;
    readonly includePanelLayout?: boolean;
    readonly workspaceDeleted?: boolean;
  },
): Promise<void> {
  const entry: PendingWorktreeDataPurge = {
    projectId: scope.projectId,
    worktreeId: scope.worktreeId,
    storageKey:
      scope.storageKey ?? worktreeStorageKey(scope.projectId, scope.worktreeId),
    checkoutName:
      scope.checkoutName ??
      worktreeCheckoutName(scope.projectId, scope.worktreeId),
    ...(scope.includePanelLayoutMode === true
      ? { includePanelLayoutMode: true }
      : {}),
    ...(scope.includePanelLayout === true ? { includePanelLayout: true } : {}),
    ...(scope.workspaceDeleted === true ? { workspaceDeleted: true } : {}),
  };
  sweepAfterLocalFenceHolderEnds();
  return serialized(async () => {
    const pending = await read();
    const existingIndex = pending.findIndex(sameScope(entry));
    if (existingIndex !== -1) {
      const existing = pending[existingIndex];
      const needsModeUpgrade =
        entry.includePanelLayoutMode === true &&
        existing?.includePanelLayoutMode !== true;
      const needsLayoutUpgrade =
        entry.includePanelLayout === true &&
        existing?.includePanelLayout !== true;
      const needsWorkspaceDeletedUpgrade =
        entry.workspaceDeleted === true && existing?.workspaceDeleted !== true;
      if (
        needsModeUpgrade ||
        needsLayoutUpgrade ||
        needsWorkspaceDeletedUpgrade
      ) {
        const updated = [...pending];
        updated[existingIndex] = {
          ...existing,
          ...(needsModeUpgrade ? { includePanelLayoutMode: true } : {}),
          ...(needsLayoutUpgrade ? { includePanelLayout: true } : {}),
          ...(needsWorkspaceDeletedUpgrade ? { workspaceDeleted: true } : {}),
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
      // Retain an entry concurrently upgraded to require panel-layout-mode,
      // daemon panel-layout cleanup, or workspace-deleted verification after
      // this sweep read an older unflagged copy.
      return (
        (current.includePanelLayoutMode === true &&
          swept.includePanelLayoutMode !== true) ||
        (current.includePanelLayout === true &&
          swept.includePanelLayout !== true) ||
        (current.workspaceDeleted === true && swept.workspaceDeleted !== true)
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

function isPlanExploreTargetEntry(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.projectId === 'string' &&
    typeof value.worktreeId === 'string'
  );
}

/**
 * Strictly confirms that `targetKey` is absent from an existing, fully
 * validated v1 plan-explore registry file (CAN-9905). A missing, unreadable,
 * or malformed registry returns `false`.
 */
async function isTargetAbsentFromStrictPlanExploreRegistry(
  registryPath: string,
  targetKey: string,
): Promise<boolean> {
  let raw: string;
  try {
    raw = await readFile(registryPath, 'utf8');
  } catch {
    return false;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return false;
  }
  if (
    !isRecord(parsed) ||
    parsed.version !== 1 ||
    !isRecord(parsed.targets) ||
    !Object.values(parsed.targets).every(isPlanExploreTargetEntry)
  ) {
    return false;
  }
  return !Object.prototype.hasOwnProperty.call(parsed.targets, targetKey);
}

/**
 * Whether the worktree is gone, from the registry its workspace keeps: the
 * work entries of a Bot or Work Entry workspace, its complete
 * `core.worktree.list` otherwise. Listed (an aborted delete, or an archive
 * restored under the same ID) is live, and a registry that is missing,
 * incomplete or can't be read proves nothing. Only a complete registry
 * without it is gone; an empty listing counts only once `worktrees.json`
 * itself verifies as a complete, empty list.
 */
async function worktreeGone(
  scope: PendingWorktreeDataPurge,
  listPage: ListWorktreePage,
): Promise<boolean> {
  if (scope.projectId === SHARED_CONTAINER_VIEWER_PROJECT_ID) {
    return true;
  }
  if (scope.workspaceDeleted === true) {
    if (isCustomBotProject(scope.projectId)) {
      try {
        const botId = botIdForProjectId(scope.projectId);
        if (botId === null || botId === APP_ADVISOR_BOT_ID) return false;
        const { getBotRegistryStore } = await import('../bots/store-runtime');
        const store = getBotRegistryStore();
        const read = await readBotRegistryLoadState(store, botId, {
          readOnly: true,
        });
        return read.status === 'loaded' && read.record === null;
      } catch {
        return false;
      }
    }
    try {
      const { readWorkspaceIndexEntriesWithAuthority } =
        await import('./sidebar-items');
      const { entries, authority } =
        await readWorkspaceIndexEntriesWithAuthority();
      if (authority !== 'ok' && authority !== 'absent') return false;
      return !entries.some((candidate) => candidate.id === scope.projectId);
    } catch {
      return false;
    }
  }
  if (scope.projectId === CODE_REVIEW_CHAT_PROJECT_ID) {
    try {
      const { isCodeReviewTargetConfirmedAbsent } =
        await import('./code-review-registry');
      return await isCodeReviewTargetConfirmedAbsent(scope.worktreeId);
    } catch {
      return false;
    }
  }
  if (scope.projectId === PLAN_EXPLORE_CHAT_PROJECT_ID) {
    try {
      const { getPlanExploreRegistryFilePath } = await import('./paths');
      return await isTargetAbsentFromStrictPlanExploreRegistry(
        getPlanExploreRegistryFilePath(),
        scope.worktreeId,
      );
    } catch {
      return false;
    }
  }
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
  if (listed === null || listed.has(scope.worktreeId)) return false;
  if (listed.size > 0) return true;
  // An empty listing reads the same as a registry that lost its rows (or is
  // missing), so deleting a project's last worktree is proven only by the
  // file itself: present, complete, readable and holding no rows (CAN-9905).
  return isWorktreeListVerifiedEmpty(scope.projectId);
}

/**
 * Whether the workspace's `worktrees.json` exists and strictly parses as a
 * complete, empty v1 list. Missing, unreadable, partial or non-empty lists
 * prove nothing.
 */
async function isWorktreeListVerifiedEmpty(
  workspaceId: string,
): Promise<boolean> {
  let raw: string;
  try {
    raw = await readFile(w5RecordReadPaths.worktrees(workspaceId), 'utf8');
  } catch {
    return false;
  }
  try {
    const list = readWorktreeList({ state: 'present', raw }, workspaceId);
    return (
      list.authority === 'ok' && list.complete && list.worktrees.length === 0
    );
  } catch {
    return false;
  }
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

export async function keepsData(scope: PurgeScope): Promise<boolean> {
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
  const targetFile = join(current, 'panel-layout-mode.json');
  let fileStats;
  try {
    fileStats = await lstat(targetFile, { bigint: true });
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return;
    throw error;
  }
  if (fileStats.isSymbolicLink() || !fileStats.isFile()) {
    throw new Error(`${MODE_PURGE_REFUSED}: non-regular mode file.`);
  }
  await resolveContainedRealPath(canonicalRoot, targetFile);
  const os = hostOperatingSystem();
  const commit = os === null ? null : resolvePanelLayoutModeFolderCommit(os);
  if (commit === null) {
    throw new Error(`${MODE_PURGE_REFUSED}: confined unlink unavailable.`);
  }
  try {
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

const WORKSPACE_INCARNATION_MARKER = '.w5-incarnation';

/**
 * Tidies a deleted workspace directory after deferred daemon cleanup removed the
 * last `panel-layout.json`. When `.w5-incarnation` is the sole remaining file
 * inside the confined directory (no symlink ancestors, unchanged dev/ino),
 * removes that marker exclusively through handle-relative
 * `folderEntryCommit('unlink', ...)` and retries `rmdir` so a deferred purge
 * never strands a marker-only workspace folder or falls back to pathname unlink.
 */
async function tidyDeletedWorkspaceDirectory(
  dataRoot: string,
  workspaceDir: string,
): Promise<void> {
  try {
    await rmdir(workspaceDir);
    return;
  } catch (error) {
    if (
      !isErrnoException(error) ||
      (error.code !== 'ENOTEMPTY' && error.code !== 'EEXIST')
    ) {
      return;
    }
  }
  const rel = relative(dataRoot, workspaceDir);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return;
  let canonicalRoot: string;
  try {
    canonicalRoot = await realpath(dataRoot);
  } catch {
    return;
  }
  const segments = rel.split(sep).filter(Boolean);
  let current = canonicalRoot;
  for (const segment of segments) {
    current = join(current, segment);
    let stats;
    try {
      stats = await lstat(current);
    } catch {
      return;
    }
    if (stats.isSymbolicLink() || !stats.isDirectory()) return;
  }
  try {
    await resolveContainedRealPath(canonicalRoot, current);
  } catch {
    return;
  }
  let original;
  try {
    original = await lstat(current, { bigint: true });
  } catch {
    return;
  }
  if (original.isSymbolicLink() || !original.isDirectory()) return;
  let children: string[];
  try {
    children = await readdir(current);
  } catch {
    return;
  }
  if (
    children.length !== 1 ||
    children[0].toLowerCase() !== WORKSPACE_INCARNATION_MARKER
  ) {
    return;
  }
  const markerPath = join(current, children[0]);
  try {
    const markerStats = await lstat(markerPath, { bigint: true });
    if (markerStats.isSymbolicLink() || !markerStats.isFile()) return;
    await resolveContainedRealPath(canonicalRoot, markerPath);
    const os = hostOperatingSystem();
    const commit = os === null ? null : resolvePanelLayoutModeFolderCommit(os);
    if (commit === null) return;
    commit('unlink', canonicalRoot, {
      components: [...segments, children[0]],
      folder: `${original.dev}:${original.ino}`,
      entry: `${markerStats.dev}:${markerStats.ino}`,
    });
    await rmdir(current);
  } catch {
    // Best-effort cleanup of an already-deleted workspace folder; never throw.
  }
}

/**
 * Removes the data a daemon writer could bring back: tracked plans,
 * detected plans, per-worktree panel layout (through daemon-owned cleanup under
 * the active `dataCleanup` hold), and per-worktree layout mode, where the
 * project keeps them. Review state joins this when its writer moves to the
 * daemon. Loaded on use, so the queue stays light.
 */
async function removeWorktreeData(
  scope: PendingWorktreeDataPurge,
): Promise<void> {
  const { resolveDetectedPlansFilePath, resolveTrackedPlansFilePath } =
    await import('./resolve-worktree');
  // Each clear runs whatever the other's outcome. A clear whose file is gone
  // returns without asking the daemon, so a retry redoes only the failed one.
  const clearFailures: unknown[] = [];
  if (keeps(resolveTrackedPlansFilePath, scope)) {
    try {
      const { deleteTrackedPlansForWorktree } =
        await import('./plan-persistence');
      await deleteTrackedPlansForWorktree(scope.projectId, scope.worktreeId);
    } catch (error) {
      clearFailures.push(error);
    }
  }
  if (keeps(resolveDetectedPlansFilePath, scope)) {
    try {
      await deleteDetectedPlansForWorktree(scope.projectId, scope.worktreeId);
    } catch (error) {
      clearFailures.push(error);
    }
  }
  if (clearFailures.length === 1) throw clearFailures[0];
  if (clearFailures.length > 1)
    throw new AggregateError(
      clearFailures,
      "Couldn't remove this worktree's tracked or detected plans.",
    );
  const { panelLayoutPersistenceStore } = await import('../panels/persistence');
  await panelLayoutPersistenceStore.cleanupWorktreeLayout(
    scope.projectId,
    scope.worktreeId,
    scope.storageKey,
  );
  const { getDataDir, getWorktreeDataDir } = await import('./paths');
  const worktreeDataDir = getWorktreeDataDir(scope.projectId, scope.worktreeId);
  await removeConfinedPanelLayoutModeFile(getDataDir(), worktreeDataDir);
  // Tidy an empty directory left behind when teardown preserved
  // `panel-layout.json` for daemon cleanup. Strictly `rmdir` so Electron main
  // never unlinks files here.
  await rmdir(worktreeDataDir).catch(() => undefined);
  if (scope.workspaceDeleted === true) {
    const worktreeDataRoot = dirname(worktreeDataDir);
    await rmdir(worktreeDataRoot).catch(() => undefined);
    await tidyDeletedWorkspaceDirectory(
      getDataDir(),
      dirname(worktreeDataRoot),
    );
  }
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
        // panel-layout or panel-layout-mode cleanup was deferred.
        if (
          !(await keepsData(entry)) &&
          entry.includePanelLayoutMode !== true &&
          entry.includePanelLayout !== true
        ) {
          return true;
        }
        if (!(await worktreeGone(entry, listPage))) return false;
        const release = await confirmTrackedWorktreeDataHold(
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

let sweepRunning: Promise<void> | null = null;
let sweepQueued: Promise<void> | null = null;

/**
 * Runs a sweep now, or once more after the one in flight, so an entry queued
 * after an owner snapshot already swept (boot discovery of a CLI deletion's
 * preserved layout) does not wait for the next owner lease (CAN-9905).
 * Concurrent requests share one follow-up sweep. Rejects like the sweep: a
 * hold that can't be published leaves the entries queued.
 */
export function requestWorktreeDataPurgeSweep(
  listPage: ListWorktreePage = listWorktreePageThroughCore,
): Promise<void> {
  if (sweepQueued !== null) return sweepQueued;
  const start = (): Promise<void> => {
    const run = sweepPendingWorktreeDataPurges(listPage).finally(() => {
      if (sweepRunning === run) sweepRunning = null;
    });
    sweepRunning = run;
    return run;
  };
  if (sweepRunning === null) return start();
  const queued = sweepRunning
    .catch(() => undefined)
    .then(() => {
      sweepQueued = null;
      return start();
    });
  sweepQueued = queued;
  return queued;
}

/** The daemon mutation fence's readiness, as the post-commit sweep reads it. */
interface MutationFenceReadiness {
  readonly generation: () => number;
  readonly onReady: (listener: () => void) => () => void;
}

interface PostCommitSweepDeps {
  readonly readiness: MutationFenceReadiness;
  readonly listPage: ListWorktreePage;
}

let postCommitSweepDepsForTests: PostCommitSweepDeps | null = null;
let stopAwaitingFenceReady: (() => void) | null = null;
const holdersAwaitingSweep = new WeakSet<LocalFenceHolder>();

/** Tests only: the fence readiness and listing the post-commit sweep uses. */
export function setPostCommitPurgeSweepForTests(
  deps: PostCommitSweepDeps | null,
): void {
  stopAwaitingFenceReady?.();
  stopAwaitingFenceReady = null;
  postCommitSweepDepsForTests = deps;
}

async function postCommitSweepDeps(): Promise<PostCommitSweepDeps> {
  if (postCommitSweepDepsForTests !== null) return postCommitSweepDepsForTests;
  // Loaded on use, as the fence loads this queue: neither pulls in the other.
  const { getDaemonMutationFenceReadyGeneration, onDaemonMutationFenceReady } =
    await import('../canopy-runtime/daemon-split-lock-fences');
  return {
    readiness: {
      generation: getDaemonMutationFenceReadyGeneration,
      onReady: onDaemonMutationFenceReady,
    },
    listPage: listWorktreePageThroughCore,
  };
}

function warnPostCommitSweepFailed(error: unknown): void {
  // eslint-disable-next-line no-console
  console.warn('Failed to remove deleted worktree data after its removal.', {
    error: error instanceof Error ? error.message : String(error),
  });
}

/**
 * Sweeps now once the daemon mutation fence has been ready in this process,
 * or else on its next readiness, with one wait however many ask meanwhile.
 * The fence may have closed since it was ready, so a sweep now that leaves
 * entries queued sweeps once more on the next readiness; a readiness sweep
 * leaves what it can't clear for the lease sweep. Never rejects.
 */
function requestSweepWhenFenceReady(): void {
  void postCommitSweepDeps()
    .then(async ({ readiness, listPage }) => {
      const sweep = (): Promise<void> =>
        requestWorktreeDataPurgeSweep(listPage).catch(
          warnPostCommitSweepFailed,
        );
      const generation = readiness.generation();
      if (generation > 0) {
        await sweep();
        if ((await pendingWorktreeDataPurges()).length === 0) return;
        // Readiness came back while that sweep ran: the wait would miss it.
        if (readiness.generation() !== generation) {
          await sweep();
          return;
        }
      }
      awaitFenceReadyThenSweep(readiness, sweep);
    })
    .catch(warnPostCommitSweepFailed);
}

function awaitFenceReadyThenSweep(
  readiness: MutationFenceReadiness,
  sweep: () => Promise<void>,
): void {
  if (stopAwaitingFenceReady !== null) return;
  const wait = { active: true, unsubscribe: (): void => undefined };
  const stop = (): void => {
    wait.active = false;
    wait.unsubscribe();
    if (stopAwaitingFenceReady === stop) stopAwaitingFenceReady = null;
  };
  stopAwaitingFenceReady = stop;
  wait.unsubscribe = readiness.onReady(() => {
    if (!wait.active) return;
    stop();
    void sweep();
  });
  // A listener called during `onReady` has already swept.
  if (!wait.active) wait.unsubscribe();
}

/**
 * Inside a fence holder, sweeps once after it ends: after a delete's row
 * removal commits and its own data hold is released, which both run inside
 * the holder. Outside one, the caller's own sweep or the next lease's covers
 * the entry. A holder its owner keeps across requests sweeps only when its
 * owner releases it.
 */
function sweepAfterLocalFenceHolderEnds(): void {
  const holder = currentLocalFenceHolder();
  if (holdersAwaitingSweep.has(holder)) return;
  if (deferUntilLocalFenceHolderEnds(requestSweepWhenFenceReady))
    holdersAwaitingSweep.add(holder);
}

const confirmedWorktreeDataHoldCounts = new Map<string, number>();

function confirmedHoldKey(projectId: string, worktreeId: string): string {
  return `${projectId}\0${worktreeId}`;
}

function trackConfirmedWorktreeDataHold(
  projectId: string,
  worktreeId: string,
  release: () => void,
): () => void {
  const key = confirmedHoldKey(projectId, worktreeId);
  confirmedWorktreeDataHoldCounts.set(
    key,
    (confirmedWorktreeDataHoldCounts.get(key) ?? 0) + 1,
  );
  let released = false;
  return (): void => {
    if (released) return;
    released = true;
    const next = (confirmedWorktreeDataHoldCounts.get(key) ?? 1) - 1;
    if (next <= 0) {
      confirmedWorktreeDataHoldCounts.delete(key);
    } else {
      confirmedWorktreeDataHoldCounts.set(key, next);
    }
    release();
  };
}

/**
 * True when this process currently holds a daemon-confirmed `dataCleanup` fence
 * for `(projectId, worktreeId)`. Teardown checks this before sending daemon
 * `panel-layout.json` cleanup RPCs so a failed fence publication suppresses
 * immediate unlink and keeps the deferred purge entry.
 */
export function hasConfirmedWorktreeDataHold(
  projectId: string,
  worktreeId: string,
): boolean {
  return (
    (confirmedWorktreeDataHoldCounts.get(
      confirmedHoldKey(projectId, worktreeId),
    ) ?? 0) > 0
  );
}

/**
 * Confirms a daemon `dataCleanup` fence hold for `(projectId, worktreeId)` and
 * records it in this process's ref-counted confirmed-hold table so cleanup
 * helpers know whether daemon unlink is fenced without re-acquiring.
 */
export async function confirmTrackedWorktreeDataHold(
  projectId: string,
  worktreeId: string,
): Promise<() => void> {
  const release = await confirmWorktreeDataHold(projectId, worktreeId);
  return trackConfirmedWorktreeDataHold(projectId, worktreeId, release);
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
    return await confirmTrackedWorktreeDataHold(projectId, worktreeId);
  } catch {
    try {
      const tracksPlans = await keepsData({ projectId, worktreeId });
      await queueWorktreeDataPurge({
        projectId,
        worktreeId,
        ...(tracksPlans
          ? {}
          : { includePanelLayoutMode: true, includePanelLayout: true }),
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
