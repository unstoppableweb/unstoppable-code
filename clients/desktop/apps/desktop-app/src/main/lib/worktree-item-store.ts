import type { RmOptions } from 'node:fs';
import { join } from 'node:path';
import {
  composeCoreItemStore,
  CORE_ITEM_STORE_SOURCE_UNCHANGED,
  type CoreItemStore,
  type CoreItemStoreHost,
  type CoreItemStoreRelocateRequest,
  type CoreItemStoreRelocationDestination,
} from '@canopy/core-runtime/node/worktree/item-store';
import { worktreeStorageKey } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import { removePersistedWorktreeDataDirectory } from '@canopy/desktop-shared/node/lib/worktree-data-cleanup';
import { logMainProcessWarn } from './main-process-logging';
import { getWorktreeDataRootDir } from './paths';
import { removeTreeWithoutAsar } from './remove-tree-without-asar';
import type {
  PendingDaemonSplitReservation,
  SplitItemsMigrationTarget,
  SplitWorktreeItemsAnalysis,
} from './split-temporary-workspace-items';
import { lifecycleTreeRemoval } from './w5-destructive-recovery';
import {
  removeWorkspaceDirectoryAfterRecordRemoval,
  removeWorkspaceNonW5Children,
} from './w5-workspace-directory-removal';
import {
  confirmTrackedWorktreeDataHold,
  hasConfirmedWorktreeDataHold,
  queueWorktreeDataPurge,
} from './worktree-data-purge-queue';
import { withLinuxWorktreeRemovalVerification } from './worktree-process-cleanup';

/*
 * Electron's item store host (CAN-4098): today's purges and relocations,
 * unchanged, behind the core-runtime item store port. It contacts no daemon.
 * The relocations still run in the modules that own those writers, loaded on
 * first use; a store that flips to the daemon joins as a participant in
 * `getWorktreeItemStore`, so its call sites do not change.
 */

export type ElectronItemStorePlan =
  | {
      readonly kind: 'split-items';
      readonly workspaceId: string;
      readonly worktreeId: string;
      readonly analysis: SplitWorktreeItemsAnalysis;
      readonly targets: SplitItemsMigrationTarget[];
      readonly hardDeleteRepoIds: ReadonlySet<string>;
      readonly reservations?: readonly PendingDaemonSplitReservation[];
      readonly createdWorkspaceIds?: readonly string[];
    }
  | {
      readonly kind: 'split-executions';
      readonly workspaceId: string;
      readonly worktreeId: string;
      readonly targets: SplitItemsMigrationTarget[];
    }
  | {
      readonly kind: 'archive-restore';
      /** Restore's copy, built by `archived-container-restore.ts`. */
      readonly install: () => Promise<void>;
    };

export type ElectronItemStoreRelocateRequest =
  CoreItemStoreRelocateRequest<ElectronItemStorePlan>;

export function splitRelocationDestination(
  target: SplitItemsMigrationTarget,
): CoreItemStoreRelocationDestination {
  return {
    workspaceId: target.destinationWorkspaceId,
    worktreeId: target.destinationWorktreeId,
    repoId: target.repoId,
  };
}

/** Split's move of repo-owned chats, plans and attachments. */
export function splitItemsRelocation(params: {
  workspaceId: string;
  worktreeId: string;
  analysis: SplitWorktreeItemsAnalysis;
  targets: SplitItemsMigrationTarget[];
  hardDeleteRepoIds: ReadonlySet<string>;
  reservations?: readonly PendingDaemonSplitReservation[];
  createdWorkspaceIds?: readonly string[];
}): ElectronItemStoreRelocateRequest {
  return {
    mode: 'move',
    source: {
      kind: 'worktree',
      workspaceId: params.workspaceId,
      worktreeId: params.worktreeId,
    },
    destinations: params.targets.map(splitRelocationDestination),
    plan: { kind: 'split-items', ...params },
  };
}

/** Split's move of repo-owned pipeline executions. */
export function splitExecutionsRelocation(params: {
  workspaceId: string;
  worktreeId: string;
  targets: SplitItemsMigrationTarget[];
}): ElectronItemStoreRelocateRequest {
  return {
    mode: 'move',
    source: {
      kind: 'worktree',
      workspaceId: params.workspaceId,
      worktreeId: params.worktreeId,
    },
    destinations: params.targets.map(splitRelocationDestination),
    plan: { kind: 'split-executions', ...params },
  };
}

function splitTarget(
  targets: readonly SplitItemsMigrationTarget[],
  destination: CoreItemStoreRelocationDestination,
): SplitItemsMigrationTarget {
  const target = targets.find(
    (candidate) =>
      candidate.destinationWorkspaceId === destination.workspaceId &&
      candidate.destinationWorktreeId === destination.worktreeId &&
      candidate.repoId === destination.repoId,
  );
  if (!target)
    throw new Error(
      `No split items went to worktree ${destination.worktreeId} of workspace ${destination.workspaceId}`,
    );
  return target;
}

export interface WorktreePanelLayoutCleanupHold {
  /** Whether daemon cleanup succeeded under a confirmed `dataCleanup` hold. */
  readonly cleaned: boolean;
  /**
   * Whether `admit` refused the unlink under the confirmed hold: the layout
   * is kept and no deferred purge is queued.
   */
  readonly refused: boolean;
  /**
   * Queues a deferred panel-layout purge when hold confirmation or daemon
   * cleanup failed. Call after the target's registry row removal commits.
   */
  readonly queueDeferredPurge: () => Promise<void>;
  /** Releases any locally acquired daemon `dataCleanup` hold idempotently. */
  readonly release: () => void;
}

/**
 * Acquires a confirmed daemon `dataCleanup` hold (or reuses an active one),
 * cancels pending panel-layout writes, and delegates `panel-layout.json`
 * removal to `core-daemon` while keeping the hold active until the caller
 * invokes `release()` after canonical registry row removal commits (CAN-9905).
 */
export async function acquireWorktreePanelLayoutCleanupHold(
  projectId: string,
  worktreeId: string,
  storageKey: string,
  options?: {
    readonly workspaceDeleted?: boolean;
    /**
     * Re-checks, under the confirmed hold and right before the unlink, that
     * the caller may still remove this layout. False keeps it (`refused`).
     */
    readonly admit?: () => Promise<boolean>;
  },
): Promise<WorktreePanelLayoutCleanupHold> {
  const { panelLayoutPersistenceStore } = await import('../panels/persistence');
  panelLayoutPersistenceStore.cancelPendingWrite(projectId, worktreeId);
  let cleaned = false;
  let refused = false;
  let localRelease: (() => void) | null = null;
  try {
    if (!hasConfirmedWorktreeDataHold(projectId, worktreeId)) {
      localRelease = await confirmTrackedWorktreeDataHold(
        projectId,
        worktreeId,
      );
    }
    if (options?.admit !== undefined && !(await options.admit())) {
      refused = true;
      throw new Error('Panel layout cleanup was not admitted.');
    }
    await panelLayoutPersistenceStore.cleanupWorktreeLayout(
      projectId,
      worktreeId,
      storageKey,
    );
    cleaned = true;
  } catch {
    // Fence confirmation or daemon cleanup failed; preserve panel-layout.json
    // on disk and let the caller queue a deferred purge post-commit.
  }
  let released = false;
  let queued = false;
  return {
    cleaned,
    refused,
    queueDeferredPurge: async (): Promise<void> => {
      if (cleaned || refused || queued) return;
      queued = true;
      await queueWorktreeDataPurge({
        projectId,
        worktreeId,
        storageKey,
        checkoutName: storageKey,
        includePanelLayout: true,
        ...(options?.workspaceDeleted === true
          ? { workspaceDeleted: true }
          : {}),
      }).catch((queueError: unknown) => {
        logMainProcessWarn(
          'Failed to queue deferred panel-layout cleanup during worktree teardown.',
          {
            projectId,
            worktreeId,
            error:
              queueError instanceof Error
                ? queueError.message
                : String(queueError),
          },
        );
      });
    },
    release: (): void => {
      if (released) return;
      released = true;
      localRelease?.();
    },
  };
}

/**
 * Delegates daemon-owned `panel-layout.json` removal for one scope to
 * `core-daemon` under a confirmed `dataCleanup` hold (or reuses an active
 * confirmed hold from the caller). If hold confirmation or daemon cleanup
 * fails, preserves the file on disk and records a deferred purge entry.
 */
export async function cleanupWorktreePanelLayoutWithConfirmedHold(
  projectId: string,
  worktreeId: string,
  storageKey: string,
  options?: { readonly workspaceDeleted?: boolean },
): Promise<void> {
  const hold = await acquireWorktreePanelLayoutCleanupHold(
    projectId,
    worktreeId,
    storageKey,
    options,
  );
  try {
    await hold.queueDeferredPurge();
  } finally {
    hold.release();
  }
}

/**
 * Unconditionally excludes daemon-owned `panel-layout.json` from Electron
 * main's worktree-data directory removal.
 *
 * - If W5 recovery adopted `directory` as a recreated empty root, delegates to
 *   the root's empty-directory-only removal policy (which never unlinks files
 *   and refuses with `ENOTEMPTY` if any file appeared).
 * - Otherwise, for any real non-symlink directory, removes only sibling entries
 *   and tidies `directory` with `rmdir` (succeeding only if daemon cleanup
 *   already unlinked `panel-layout.json`, leaving it intact otherwise).
 * - Falls back to `removePersistedWorktreeDataDirectory` only for non-directory
 *   entries or symlinks at the target root itself.
 */
export async function removeWorktreeDataDirectoryPreservingPanelLayout(
  workspaceId: string,
  worktreeId: string,
  options?: {
    readonly worktreeDataRootDir?: string;
    readonly worktreeDataTargetPath?: string;
    readonly removeTree?: (path: string, options: RmOptions) => Promise<void>;
    readonly useLifecycleRemoval?: boolean;
  },
): Promise<void> {
  const root =
    options?.worktreeDataRootDir ?? getWorktreeDataRootDir(workspaceId);
  const directory =
    options?.worktreeDataTargetPath ??
    join(root, worktreeStorageKey(workspaceId, worktreeId));
  const baseRemoveTree = options?.removeTree ?? removeTreeWithoutAsar;
  const effectiveRemoveTree =
    options?.useLifecycleRemoval === true
      ? lifecycleTreeRemoval(directory, baseRemoveTree)
      : baseRemoveTree;
  await removePersistedWorktreeDataDirectory(workspaceId, worktreeId, {
    worktreeDataRootDir: root,
    worktreeDataTargetPath: directory,
    removeTree: baseRemoveTree,
    ...(effectiveRemoveTree !== baseRemoveTree
      ? { removeAdoptedEmptyDirectory: effectiveRemoveTree }
      : {}),
  });
}

const electronItemStoreHost: CoreItemStoreHost<ElectronItemStorePlan> = {
  purge: async ({ target, keepStores }) => {
    // Every removal below takes whole folders; none can keep a store yet.
    if (keepStores.length > 0)
      throw new Error(
        `The item store cannot keep ${keepStores.join(', ')} through its removal`,
      );
    if (target.scope === 'worktree') {
      const root = getWorktreeDataRootDir(target.workspaceId);
      // Resolved once here, inside the caller's captured keys, so the
      // verification, the lifecycle adoption and the removal share one path.
      const directory = join(
        root,
        worktreeStorageKey(target.workspaceId, target.worktreeId),
      );
      // App-managed chat workspaces live under app-workspaces/, not
      // workspaces/ — the resolved root keeps their metadata reclaimable, and
      // sibling-only removal stays inside Linux writer verification.
      await withLinuxWorktreeRemovalVerification(directory, () =>
        removeWorktreeDataDirectoryPreservingPanelLayout(
          target.workspaceId,
          target.worktreeId,
          {
            worktreeDataRootDir: root,
            worktreeDataTargetPath: directory,
            removeTree: removeTreeWithoutAsar,
            useLifecycleRemoval: true,
          },
        ),
      );
      return;
    }
    if (target.stage === 'items') {
      await removeWorkspaceNonW5Children(target.workspaceId);
      return;
    }
    const root = getWorktreeDataRootDir(target.workspaceId);
    for (const worktreeId of target.worktreeIds) {
      const directory = join(
        root,
        worktreeStorageKey(target.workspaceId, worktreeId),
      );
      await removeWorktreeDataDirectoryPreservingPanelLayout(
        target.workspaceId,
        worktreeId,
        {
          worktreeDataRootDir: root,
          worktreeDataTargetPath: directory,
          removeTree: removeTreeWithoutAsar,
        },
      );
    }
    await removeWorkspaceDirectoryAfterRecordRemoval(target.workspaceId);
  },
  relocate: async ({ plan }) => {
    if (plan.kind === 'archive-restore') {
      await plan.install();
      return CORE_ITEM_STORE_SOURCE_UNCHANGED;
    }
    const items = await import('./split-temporary-workspace-items');
    if (plan.kind === 'split-items') {
      const undo = await items.migrateSplitChatsAndPlans({
        workspaceId: plan.workspaceId,
        worktreeId: plan.worktreeId,
        analysis: plan.analysis,
        targets: plan.targets,
        hardDeleteRepoIds: plan.hardDeleteRepoIds,
        reservations: plan.reservations,
        createdWorkspaceIds: plan.createdWorkspaceIds,
      });
      return {
        commit: () => items.finalizeSplitChatsAndPlansMigration(undo),
        revert: () => items.undoSplitChatsAndPlansMigration(undo),
        markKept: (options) => items.markSplitChatsAndPlansKept(undo, options),
        revertDestination: (destination) =>
          items.undoSplitChatsAndPlansTargetMigration(
            undo,
            splitTarget(plan.targets, destination),
          ),
      };
    }
    const snapshots = await items.migrateSplitPipelineExecutions({
      workspaceId: plan.workspaceId,
      worktreeId: plan.worktreeId,
      targets: plan.targets,
    });
    return {
      commit: (): Promise<void> => Promise.resolve(),
      revert: () => items.restoreSplitExecutionSnapshots(snapshots),
      revertDestination: async (destination) => {
        await items.restoreSplitExecutionSnapshotsForTarget(
          snapshots,
          splitTarget(plan.targets, destination),
        );
        return { preserved: false };
      },
    };
  },
};

const worktreeItemStore = composeCoreItemStore(electronItemStoreHost, []);

/** The item store every Electron purge and relocation goes through. */
export function getWorktreeItemStore(): CoreItemStore<ElectronItemStorePlan> {
  return worktreeItemStore;
}
