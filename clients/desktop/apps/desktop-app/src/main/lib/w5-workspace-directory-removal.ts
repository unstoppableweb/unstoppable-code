import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { readWorktreeList } from '@canopy/core-runtime/node/workspace/read-formats';
import { COWORK_HOME_WORKTREE_ID } from '@canopy/desktop-shared/types';
import { drainDirectoryEffects } from './directory-effect-admission';
import type { BigIntStats } from 'node:fs';
import { lstat, readdir, readFile, realpath, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import {
  clearWorkEntryRegistryRetired,
  isWorkEntryRegistryLockEntry,
  isWorkEntryRegistryRetiredEntry,
} from '@canopy/core-runtime/node/work-entries';
import './local-git-host';
import { removeArchiveTree } from '@canopy/core-runtime/node/archive/io/archive-file-operations';
import { getWorkspaceDir } from './paths';
import { currentW5CommitScope } from './w5-commit-scope';
import { logMainProcessWarn } from './main-process-logging';
import { isErrnoException, isRecord } from './type-guards';
import { WORK_ENTRIES_FILE_NAME } from '@canopy/core-runtime/node/work-entries/registry-files';
import {
  confirmTrackedWorktreeDataHold,
  hasConfirmedWorktreeDataHold,
  queueWorktreeDataPurge,
} from './worktree-data-purge-queue';
import {
  INCARNATION_MARKER,
  removeDestructiveWorkspaceDirectory,
} from './w5-destructive-recovery';

async function entryIdentity(path: string): Promise<BigIntStats | null> {
  try {
    return await lstat(path, { bigint: true });
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return null;
    throw error;
  }
}

async function isReservedRecordEntry(
  directory: string,
  child: string,
): Promise<boolean> {
  if (
    child.toLowerCase() === INCARNATION_MARKER ||
    /^(?:workspace|worktrees)\.json$/iu.test(child) ||
    isWorkEntryRegistryLockEntry(
      join(directory, WORK_ENTRIES_FILE_NAME),
      child,
    ) ||
    isWorkEntryRegistryRetiredEntry(child)
  )
    return true;
  const entry = await entryIdentity(join(directory, child));
  if (!entry) return true;
  for (const recordName of [
    INCARNATION_MARKER,
    'workspace.json',
    'worktrees.json',
  ]) {
    const record = await entryIdentity(join(directory, recordName));
    if (record && record.dev === entry.dev && record.ino === entry.ino)
      return true;
  }
  return false;
}

function assertOutsideCommit(): void {
  if (currentW5CommitScope())
    throw new Error(
      'Workspace directory cleanup must run outside a W5 commit scope',
    );
}

async function readStorageKeyToWorktreeIdMap(
  workspaceId: string,
  workspaceDirectory: string,
): Promise<ReadonlyMap<string, string>> {
  const map = new Map<string, string>();
  try {
    const raw = await readFile(
      join(workspaceDirectory, 'worktrees.json'),
      'utf8',
    );
    const list = readWorktreeList({ state: 'present', raw }, workspaceId);
    if (list.authority === 'ok') {
      for (const row of list.worktrees) {
        const storageKey = row.storageKey ?? row.uuid;
        map.set(storageKey, row.uuid);
      }
      return map;
    }
  } catch {}
  return map;
}

const WORKSPACE_HOLD_CONFIRMATION_BUDGET_MS = 6_000;

export interface WorkspacePanelLayoutTarget {
  readonly worktreeId: string;
  readonly storageKey: string;
}

interface ActiveWorkspacePanelLayoutHoldScope {
  readonly releases: Array<() => void>;
  readonly allTargets: Map<string, WorkspacePanelLayoutTarget>;
  readonly deferredTargets: Map<string, WorkspacePanelLayoutTarget>;
  readonly storageKeyToWorktreeId: Map<string, string>;
  readonly unconfirmedWorktreeIds: Set<string>;
  readonly startedAt: number;
  daemonUnavailable: boolean;
}

const activeWorkspacePanelLayoutHoldScopes = new Map<
  string,
  ActiveWorkspacePanelLayoutHoldScope[]
>();

function currentActiveWorkspaceHoldScope(
  workspaceId: string,
): ActiveWorkspacePanelLayoutHoldScope | null {
  const stack = activeWorkspacePanelLayoutHoldScopes.get(workspaceId);
  if (stack === undefined || stack.length === 0) return null;
  return stack[stack.length - 1] ?? null;
}

export function hasActiveWorkspacePanelLayoutHoldScope(
  workspaceId: string,
): boolean {
  return currentActiveWorkspaceHoldScope(workspaceId) !== null;
}

export async function holdWorktreeDataInWorkspaceDeletion(
  workspaceId: string,
  worktreeId: string,
  storageKey: string,
): Promise<(() => void) | null> {
  const scope = currentActiveWorkspaceHoldScope(workspaceId);
  if (scope === null) return null;
  const noop = (): void => undefined;
  const target: WorkspacePanelLayoutTarget = { worktreeId, storageKey };
  recordDeferredWorkspaceLayoutTarget(scope.allTargets, target);
  if (hasConfirmedWorktreeDataHold(workspaceId, worktreeId)) return noop;
  const defer = (): (() => void) => {
    scope.daemonUnavailable = true;
    scope.unconfirmedWorktreeIds.add(worktreeId);
    recordDeferredWorkspaceLayoutTarget(scope.deferredTargets, target);
    return noop;
  };
  if (
    scope.daemonUnavailable ||
    scope.unconfirmedWorktreeIds.has(worktreeId) ||
    Date.now() - scope.startedAt >= WORKSPACE_HOLD_CONFIRMATION_BUDGET_MS
  )
    return defer();
  try {
    scope.releases.push(
      await confirmTrackedWorktreeDataHold(workspaceId, worktreeId),
    );
    return noop;
  } catch {
    return defer();
  }
}

function recordDeferredWorkspaceLayoutTarget(
  targets: Map<string, WorkspacePanelLayoutTarget>,
  target: WorkspacePanelLayoutTarget,
): void {
  const existing = targets.get(target.worktreeId);
  if (
    existing === undefined ||
    (existing.storageKey === existing.worktreeId &&
      target.storageKey !== target.worktreeId)
  ) {
    targets.set(target.worktreeId, target);
  }
}

async function readWorkEntryIdsFromDisk(
  workspaceDirectory: string,
): Promise<readonly string[]> {
  try {
    const raw = await readFile(
      join(workspaceDirectory, WORK_ENTRIES_FILE_NAME),
      'utf8',
    );
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      !('entries' in parsed) ||
      !Array.isArray(parsed.entries)
    ) {
      return [];
    }
    const ids: string[] = [];
    const rows: readonly unknown[] = parsed.entries;
    for (const row of rows) {
      if (!isRecord(row)) continue;
      if (typeof row.id === 'string' && row.id.length > 0) {
        ids.push(row.id);
      }
    }
    return ids;
  } catch {
    return [];
  }
}

export interface WorkspacePanelLayoutCleanupHolds {
  readonly queueFailedForPostCommit: () => Promise<void>;
  readonly queueAllForUncertainCommit: () => Promise<void>;
  readonly detachScope: () => void;
  readonly releaseAll: () => void;
}

export async function acquireWorkspacePanelLayoutCleanupHolds(
  workspaceId: string,
  options?: {
    readonly workspaceDirectory?: string;
    readonly extraWorktreeIds?: readonly string[];
    readonly extraTargets?: readonly WorkspacePanelLayoutTarget[];
    readonly includeCoworkHome?: boolean;
  },
): Promise<WorkspacePanelLayoutCleanupHolds> {
  const workspaceDirectory =
    options?.workspaceDirectory ?? getWorkspaceDir(workspaceId);
  const storageKeyToId = await readStorageKeyToWorktreeIdMap(
    workspaceId,
    workspaceDirectory,
  );
  const capturedStorageKeyToId = new Map<string, string>(storageKeyToId);
  const targetsByWorktreeId = new Map<string, WorkspacePanelLayoutTarget>();
  const addTarget = (worktreeId: string, storageKey: string): void => {
    capturedStorageKeyToId.set(storageKey, worktreeId);
    recordDeferredWorkspaceLayoutTarget(targetsByWorktreeId, {
      worktreeId,
      storageKey,
    });
  };
  for (const [storageKey, worktreeId] of storageKeyToId.entries()) {
    addTarget(worktreeId, storageKey);
  }
  const workEntryIds = await readWorkEntryIdsFromDisk(workspaceDirectory);
  for (const entryId of workEntryIds) {
    addTarget(entryId, entryId);
  }
  if (workEntryIds.length > 0 || options?.includeCoworkHome === true) {
    addTarget(COWORK_HOME_WORKTREE_ID, COWORK_HOME_WORKTREE_ID);
  }
  if (options?.extraTargets !== undefined) {
    for (const target of options.extraTargets) {
      addTarget(target.worktreeId, target.storageKey);
    }
  }
  if (options?.extraWorktreeIds !== undefined) {
    for (const worktreeId of options.extraWorktreeIds) {
      addTarget(worktreeId, worktreeId);
    }
  }
  try {
    const worktreeDataDir = join(workspaceDirectory, 'worktree-data');
    const dirStats = await lstat(worktreeDataDir);
    if (!dirStats.isSymbolicLink() && dirStats.isDirectory()) {
      for (const storageKey of await readdir(worktreeDataDir)) {
        const worktreeId = capturedStorageKeyToId.get(storageKey) ?? storageKey;
        addTarget(worktreeId, storageKey);
      }
    }
  } catch {}

  const { panelLayoutPersistenceStore } = await import('../panels/persistence');
  const scope: ActiveWorkspacePanelLayoutHoldScope = {
    releases: [],
    allTargets: new Map(targetsByWorktreeId),
    deferredTargets: new Map(),
    storageKeyToWorktreeId: capturedStorageKeyToId,
    unconfirmedWorktreeIds: new Set(),
    startedAt: Date.now(),
    daemonUnavailable: false,
  };
  const stack = activeWorkspacePanelLayoutHoldScopes.get(workspaceId) ?? [];
  stack.push(scope);
  activeWorkspacePanelLayoutHoldScopes.set(workspaceId, stack);

  const { startedAt } = scope;
  for (const target of targetsByWorktreeId.values()) {
    panelLayoutPersistenceStore.cancelPendingWrite(
      workspaceId,
      target.worktreeId,
    );
    if (
      scope.daemonUnavailable ||
      Date.now() - startedAt >= WORKSPACE_HOLD_CONFIRMATION_BUDGET_MS
    ) {
      scope.daemonUnavailable = true;
      scope.unconfirmedWorktreeIds.add(target.worktreeId);
      recordDeferredWorkspaceLayoutTarget(scope.deferredTargets, target);
      continue;
    }
    try {
      const release = await confirmTrackedWorktreeDataHold(
        workspaceId,
        target.worktreeId,
      );
      scope.releases.push(release);
    } catch {
      scope.daemonUnavailable = true;
      scope.unconfirmedWorktreeIds.add(target.worktreeId);
      recordDeferredWorkspaceLayoutTarget(scope.deferredTargets, target);
    }
  }

  const enqueueTargets = async (
    targets: Iterable<WorkspacePanelLayoutTarget>,
  ): Promise<void> => {
    for (const target of targets) {
      await queueWorktreeDataPurge({
        projectId: workspaceId,
        worktreeId: target.worktreeId,
        storageKey: target.storageKey,
        checkoutName: target.storageKey,
        includePanelLayout: true,
        workspaceDeleted: true,
      }).catch((queueError: unknown) => {
        logMainProcessWarn(
          'Failed to queue deferred panel-layout cleanup after workspace deletion commit.',
          {
            workspaceId,
            worktreeId: target.worktreeId,
            error:
              queueError instanceof Error
                ? queueError.message
                : String(queueError),
          },
        );
      });
    }
  };

  let scopeDetached = false;
  const detachScope = (): void => {
    if (scopeDetached) return;
    scopeDetached = true;
    const currentStack = activeWorkspacePanelLayoutHoldScopes.get(workspaceId);
    if (currentStack !== undefined) {
      const idx = currentStack.lastIndexOf(scope);
      if (idx !== -1) {
        currentStack.splice(idx, 1);
      }
      if (currentStack.length === 0) {
        activeWorkspacePanelLayoutHoldScopes.delete(workspaceId);
      }
    }
  };
  let released = false;
  return {
    queueFailedForPostCommit: (): Promise<void> =>
      enqueueTargets(scope.deferredTargets.values()),
    queueAllForUncertainCommit: (): Promise<void> =>
      enqueueTargets(scope.allTargets.values()),
    detachScope,
    releaseAll: (): void => {
      detachScope();
      if (released) return;
      released = true;
      for (const release of scope.releases) {
        release();
      }
    },
  };
}

export async function removeWorkspaceWorktreeDataPreservingPanelLayout(
  workspaceId: string,
  workspaceDirectory: string,
  worktreeDataDir: string,
  assertUnchanged: () => Promise<void> = () => Promise.resolve(),
  options?: { readonly panelLayoutOnly?: boolean },
): Promise<void> {
  const panelLayoutOnly = options?.panelLayoutOnly === true;
  let dirStats;
  try {
    dirStats = await lstat(worktreeDataDir);
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return;
    throw error;
  }
  if (dirStats.isSymbolicLink() || !dirStats.isDirectory()) {
    if (panelLayoutOnly) return;
    await removeArchiveTree(
      worktreeDataDir,
      workspaceDirectory,
      assertUnchanged,
      {
        maxRetries: 0,
      },
    );
    return;
  }
  const activeScope = currentActiveWorkspaceHoldScope(workspaceId);
  const diskStorageKeyToId = await readStorageKeyToWorktreeIdMap(
    workspaceId,
    workspaceDirectory,
  );
  const resolveWorktreeId = (storageKey: string): string =>
    diskStorageKeyToId.get(storageKey) ??
    activeScope?.storageKeyToWorktreeId.get(storageKey) ??
    storageKey;
  const { panelLayoutPersistenceStore } = await import('../panels/persistence');
  const storageKeys = await readdir(worktreeDataDir);
  for (const storageKey of storageKeys) {
    await assertUnchanged();
    const entryDir = join(worktreeDataDir, storageKey);
    let entryStats;
    try {
      entryStats = await lstat(entryDir);
    } catch (error) {
      if (isErrnoException(error) && error.code === 'ENOENT') continue;
      throw error;
    }
    if (entryStats.isSymbolicLink() || !entryStats.isDirectory()) {
      if (panelLayoutOnly) continue;
      await removeArchiveTree(entryDir, workspaceDirectory, assertUnchanged, {
        maxRetries: 0,
      });
      continue;
    }
    if (panelLayoutOnly) {
      let preChildren: string[];
      try {
        preChildren = await readdir(entryDir);
      } catch (error) {
        if (isErrnoException(error) && error.code === 'ENOENT') continue;
        throw error;
      }
      if (
        !preChildren.some((name) => name.toLowerCase() === 'panel-layout.json')
      ) {
        await rmdir(entryDir).catch(() => undefined);
        continue;
      }
    }
    const worktreeId = resolveWorktreeId(storageKey);
    if (activeScope !== null) {
      activeScope.storageKeyToWorktreeId.set(storageKey, worktreeId);
      recordDeferredWorkspaceLayoutTarget(activeScope.allTargets, {
        worktreeId,
        storageKey,
      });
    }
    panelLayoutPersistenceStore.cancelPendingWrite(workspaceId, worktreeId);
    let cleaned = false;
    let localRelease: (() => void) | null = null;
    const skipUnconfirmedInScope =
      activeScope !== null &&
      (activeScope.daemonUnavailable ||
        activeScope.unconfirmedWorktreeIds.has(worktreeId));
    if (!skipUnconfirmedInScope) {
      try {
        if (!hasConfirmedWorktreeDataHold(workspaceId, worktreeId)) {
          const acquiredRelease = await confirmTrackedWorktreeDataHold(
            workspaceId,
            worktreeId,
          );
          if (activeScope !== null) {
            activeScope.releases.push(acquiredRelease);
          } else {
            localRelease = acquiredRelease;
          }
        }
        await panelLayoutPersistenceStore.cleanupWorktreeLayout(
          workspaceId,
          worktreeId,
          storageKey,
        );
        cleaned = true;
      } catch {
        if (activeScope !== null) {
          activeScope.daemonUnavailable = true;
          activeScope.unconfirmedWorktreeIds.add(worktreeId);
        }
      } finally {
        localRelease?.();
      }
    }
    let entryChildren: string[];
    try {
      entryChildren = await readdir(entryDir);
    } catch (error) {
      if (isErrnoException(error) && error.code === 'ENOENT') continue;
      throw error;
    }
    const hasPanelLayoutAfterCleanup = entryChildren.some(
      (name) => name.toLowerCase() === 'panel-layout.json',
    );
    if (!cleaned || hasPanelLayoutAfterCleanup) {
      if (activeScope !== null) {
        recordDeferredWorkspaceLayoutTarget(activeScope.deferredTargets, {
          worktreeId,
          storageKey,
        });
      } else {
        await queueWorktreeDataPurge({
          projectId: workspaceId,
          worktreeId,
          storageKey,
          checkoutName: storageKey,
          includePanelLayout: true,
          workspaceDeleted: true,
        }).catch((queueError: unknown) => {
          logMainProcessWarn(
            'Failed to queue deferred panel-layout cleanup during workspace removal.',
            {
              workspaceId,
              worktreeId,
              error:
                queueError instanceof Error
                  ? queueError.message
                  : String(queueError),
            },
          );
        });
      }
    }
    if (!panelLayoutOnly) {
      for (const child of entryChildren) {
        if (child.toLowerCase() === 'panel-layout.json') continue;
        await assertUnchanged();
        await removeArchiveTree(
          join(entryDir, child),
          workspaceDirectory,
          assertUnchanged,
          { maxRetries: 0 },
        );
      }
    }
    await rmdir(entryDir).catch(() => undefined);
  }
  await rmdir(worktreeDataDir).catch(() => undefined);
}

export async function removeWorkspaceNonW5Children(
  workspaceId: string,
): Promise<void> {
  assertOutsideCommit();
  await drainDirectoryEffects(getWorkspaceDir(workspaceId));
  const directory = getWorkspaceDir(workspaceId);
  let original;
  try {
    original = await lstat(directory);
  } catch (error) {
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'ENOENT'
    )
      return;
    throw error;
  }
  if (original.isSymbolicLink())
    throw new Error('Workspace directory cleanup refuses a symbolic link');
  if (!original.isDirectory())
    throw new Error('Workspace directory cleanup requires a directory');
  const canonicalDirectory = await realpath(directory);
  const assertUnchanged = async (): Promise<void> => {
    const current = await lstat(directory);
    if (
      !current.isDirectory() ||
      current.dev !== original.dev ||
      current.ino !== original.ino ||
      current.birthtimeMs !== original.birthtimeMs ||
      (await realpath(directory)) !== canonicalDirectory
    )
      throw new Error('Workspace directory changed during cleanup');
  };
  await assertUnchanged();
  const children = await readdir(directory);
  await assertUnchanged();
  for (const child of children) {
    if (await isReservedRecordEntry(directory, child)) continue;
    await assertUnchanged();
    if (child.toLowerCase() === 'worktree-data') {
      await removeWorkspaceWorktreeDataPreservingPanelLayout(
        workspaceId,
        directory,
        join(directory, child),
        assertUnchanged,
      );
      continue;
    }
    await removeArchiveTree(
      join(directory, child),
      directory,
      assertUnchanged,
      {
        maxRetries: 0,
      },
    );
  }
}

export async function removeWorkspaceDirectoryAfterRecordRemoval(
  workspaceId: string,
): Promise<void> {
  assertOutsideCommit();
  await drainDirectoryEffects(getWorkspaceDir(workspaceId));
  await clearWorkEntryRegistryRetired(
    join(getWorkspaceDir(workspaceId), WORK_ENTRIES_FILE_NAME),
    { platform: hostPlatformOperatingSystem() },
  ).catch((error: unknown) =>
    logMainProcessWarn(
      'Work Entry registry lock or retired marker kept after record removal',
      {
        workspaceId,
        error: error instanceof Error ? error.message : String(error),
      },
    ),
  );
  const workspaceDir = getWorkspaceDir(workspaceId);
  await removeWorkspaceWorktreeDataPreservingPanelLayout(
    workspaceId,
    workspaceDir,
    join(workspaceDir, 'worktree-data'),
    undefined,
    { panelLayoutOnly: true },
  ).catch((error: unknown) =>
    logMainProcessWarn(
      'Failed to recheck worktree-data panel layouts after record removal',
      {
        workspaceId,
        error: error instanceof Error ? error.message : String(error),
      },
    ),
  );
  try {
    await removeDestructiveWorkspaceDirectory(workspaceId);
  } catch (error) {
    const code =
      typeof error === 'object' && error !== null && 'code' in error
        ? error.code
        : undefined;
    if (code === 'ENOENT') return;
    if (code === 'ENOTEMPTY' || code === 'EEXIST') {
      logMainProcessWarn('Workspace directory kept after record removal', {
        workspaceId,
        code,
      });
      return;
    }
    throw error;
  }
}
