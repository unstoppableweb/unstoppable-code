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

export interface PendingWorktreeDataPurge {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly storageKey: string;
  readonly checkoutName: string;
  readonly includePanelLayoutMode?: boolean;
  readonly includePanelLayout?: boolean;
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

export interface WorktreeListPage {
  readonly worktreeIds: readonly string[];
  readonly nextCursor: string | null;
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

async function worktreeGone(
  scope: PendingWorktreeDataPurge,
  listPage: ListWorktreePage,
): Promise<boolean | 'never-ordered'> {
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
  if (
    scope.includePanelLayout === true &&
    scope.includePanelLayoutMode !== true &&
    scope.checkoutName === scope.worktreeId
  )
    return 'never-ordered';
  if (listed.size > 0) return true;
  return isWorktreeListVerifiedEmpty(scope.projectId);
}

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

const MODE_PURGE_REFUSED = 'Refused panel-layout mode purge';

async function removeConfinedPanelLayoutModeFile(
  dataRoot: string,
  worktreeDataDir: string,
): Promise<void> {
  const rel = relative(dataRoot, worktreeDataDir);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`${MODE_PURGE_REFUSED}: outside Canopy data root.`);
  }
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
  } catch {}
}

async function removeWorktreeData(
  scope: PendingWorktreeDataPurge,
): Promise<void> {
  const { resolveDetectedPlansFilePath, resolveTrackedPlansFilePath } =
    await import('./resolve-worktree');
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
        if (
          !(await keepsData(entry)) &&
          entry.includePanelLayoutMode !== true &&
          entry.includePanelLayout !== true
        ) {
          return true;
        }
        const gone = await worktreeGone(entry, listPage);
        if (gone !== true) return gone === 'never-ordered';
        const release = await confirmTrackedWorktreeDataHold(
          entry.projectId,
          entry.worktreeId,
        );
        try {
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

export function setPostCommitPurgeSweepForTests(
  deps: PostCommitSweepDeps | null,
): void {
  stopAwaitingFenceReady?.();
  stopAwaitingFenceReady = null;
  postCommitSweepDepsForTests = deps;
}

async function postCommitSweepDeps(): Promise<PostCommitSweepDeps> {
  if (postCommitSweepDepsForTests !== null) return postCommitSweepDepsForTests;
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
  if (!wait.active) wait.unsubscribe();
}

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

export async function confirmTrackedWorktreeDataHold(
  projectId: string,
  worktreeId: string,
): Promise<() => void> {
  const release = await confirmWorktreeDataHold(projectId, worktreeId);
  return trackConfirmedWorktreeDataHold(projectId, worktreeId, release);
}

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
