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
  readonly cleaned: boolean;
  readonly refused: boolean;
  readonly queueDeferredPurge: () => Promise<void>;
  readonly release: () => void;
}

export async function acquireWorktreePanelLayoutCleanupHold(
  projectId: string,
  worktreeId: string,
  storageKey: string,
  options?: {
    readonly workspaceDeleted?: boolean;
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
  } catch {}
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
    if (keepStores.length > 0)
      throw new Error(
        `The item store cannot keep ${keepStores.join(', ')} through its removal`,
      );
    if (target.scope === 'worktree') {
      const root = getWorktreeDataRootDir(target.workspaceId);
      const directory = join(
        root,
        worktreeStorageKey(target.workspaceId, target.worktreeId),
      );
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

export function getWorktreeItemStore(): CoreItemStore<ElectronItemStorePlan> {
  return worktreeItemStore;
}
