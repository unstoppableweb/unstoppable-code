/// <reference lib="es2021.promise" />
import { destructiveFailureCode } from './destructive-failure-context';
import {
  inspectWorktreeCreationRecovery,
  repairOrphanedWorktreeRegistration,
} from './worktree-create-recovery';
import {
  readWorkspaceConfig,
  resolveWorkspaceWorktreeDir,
} from './workspace-persistence';
import { logMainProcessWarn } from './main-process-logging';
import {
  reportDestructiveRecovery,
  replayJournaledTerminalRetirements,
} from './w5-destructive-recovery';
import { lstat, readdir, readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { BrowserWindow } from 'electron';
import {
  IPC_CHANNELS,
  type MultiRepoSidebarItem,
  type SingleRepoSidebarItem,
  type WorktreeData,
} from '@canopy/desktop-shared/types';
import { getCurrentBranch, listRegisteredWorktreePaths } from './git';
import {
  getWorkspaceDir,
  getWorktreeDataDir,
  getWorktreeDataRootDir,
  getWorktreeDir,
  getWorkspaceWorktreeDir,
  getWorkspaceWorktreeRepoDir,
  getWorkspaceWorktreeRootRepoDir,
} from './paths';
import { resolveProjectReferenceRepoPath } from './project-reference-repo';
import { startProjectWorktreePostCreateSetup } from './project-worktree-runtime';
import { resolveWorkspaceReferenceRepoPath } from './workspace-reference-repo';
import { listWorkspaceItems } from './workspace-service';
import { startWorkspaceWorktreePostCreateSetup } from './workspace-worktree-runtime';
import { mapWithConcurrency } from './concurrency';
import { includedMemberCheckouts } from '@canopy/core-runtime/node/workspace/member-checkouts';
import { readWorktreeList } from '@canopy/core-runtime/node/workspace/read-formats';
import { WORK_ENTRIES_FILE_NAME } from './work-entry-registry-files';
import {
  queueWorktreeDataPurge,
  requestWorktreeDataPurgeSweep,
} from './worktree-data-purge-queue';
import { reconcileWorktreeRecovery } from './worktree-repair';
import { sendToWindow } from './window-send';
import { WORKTREE_LIST_STORAGE, withStorageAdmission } from './w5-storage';
import {
  archiveMultiRepoWorktree,
  archiveSingleRepoWorktree,
  rollbackPersistedReservation,
  rollbackWorkspaceWorktree,
} from './worktree-service';
import {
  detachedWorkCallback,
  settleAll,
} from '@canopy/desktop-shared/node/lib/detached-work';
import {
  isSkillPurgeOnlyCleanupDebt,
  settleWorkspaceArchiveRecoveryCleanup,
} from './workspace-deletion';

type PendingReconcileResult = 'kept' | 'removed';

const MISSING_WORKTREE_RECONCILE_CONCURRENCY = 8;

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function isRegisteredWorktree(
  repoPath: string,
  worktreePath: string,
): Promise<boolean> {
  const registeredPaths = await listRegisteredWorktreePaths(repoPath);
  return registeredPaths.has(worktreePath);
}

function startRecoveredSingleRepoPostCreateSetup(
  workspace: SingleRepoSidebarItem,
  worktreeId: string,
  getWindow: () => BrowserWindow | null,
): void {
  try {
    detachedWorkCallback(() =>
      startProjectWorktreePostCreateSetup({
        projectId: workspace.id,
        worktreeId,
        project: {
          repoPath: workspace.repoPath,
          scripts: workspace.scripts,
        },
        getWindow,
      }),
    )();
  } catch {
    // Recovery should never fail merely because the follow-up setup crashed.
  }
}

function startRecoveredWorkspacePostCreateSetup(
  workspace: MultiRepoSidebarItem,
  worktree: WorktreeData,
  getWindow: () => BrowserWindow | null,
): void {
  const includedRepoIds = worktree.includedRepoIds;
  const repos =
    includedRepoIds === undefined
      ? workspace.repos
      : workspace.repos.filter((repo) => includedRepoIds.includes(repo.id));
  try {
    detachedWorkCallback(() =>
      startWorkspaceWorktreePostCreateSetup({
        workspaceId: workspace.id,
        worktreeId: worktree.uuid,
        repos,
        getWindow,
      }),
    )();
  } catch {
    // Recovery should never fail merely because the follow-up setup crashed.
  }
}

/**
 * Promotes the pending row launch read, through
 * `internal.worktree.recovery.reconcile`. Returns false when the row was
 * archived, recreated or promoted since, so its setup is not started again.
 */
async function promotePendingWorktree(
  workspaceId: string,
  worktree: WorktreeData,
  branchName: string,
): Promise<boolean> {
  const { status } = await reconcileWorktreeRecovery({
    kind: 'promote-pending',
    workspaceId,
    worktreeId: worktree.uuid,
    createdAt: worktree.createdAt,
    branchName,
  });
  return status === 'recorded';
}

function rollbackPendingSingleRepoWorktree(
  ...args: Parameters<typeof rollbackAdmittedSingleRepoWorktree>
): Promise<void> {
  // Admitted before removing the reservation, checkout or git worktrees.
  return withStorageAdmission([WORKTREE_LIST_STORAGE], () =>
    rollbackAdmittedSingleRepoWorktree(...args),
  );
}

async function rollbackAdmittedSingleRepoWorktree(
  workspaceId: string,
  worktreeId: string,
): Promise<void> {
  const worktreePath = getWorktreeDir(workspaceId, worktreeId);
  await rollbackPersistedReservation(
    workspaceId,
    worktreeId,
    getWorktreeDataDir(workspaceId, worktreeId),
  );
  await rm(worktreePath, { recursive: true, force: true }).catch(() => {});
}

function rollbackPendingMultiRepoWorktree(
  ...args: Parameters<typeof rollbackAdmittedMultiRepoWorktree>
): Promise<void> {
  // Admitted before removing the reservation, checkout or git worktrees.
  return withStorageAdmission([WORKTREE_LIST_STORAGE], () =>
    rollbackAdmittedMultiRepoWorktree(...args),
  );
}

async function rollbackAdmittedMultiRepoWorktree(
  workspace: MultiRepoSidebarItem,
  worktree: WorktreeData,
  referenceRepoPath?: string,
): Promise<void> {
  await rollbackWorkspaceWorktree(
    workspace.id,
    worktree.uuid,
    getWorkspaceWorktreeDir(workspace.id, worktree.uuid),
    workspace.repos,
    worktree.includedRepoIds ?? workspace.repos.map((repo) => repo.id),
    referenceRepoPath,
  ).catch(() => {});
  await rollbackPersistedReservation(
    workspace.id,
    worktree.uuid,
    getWorktreeDataDir(workspace.id, worktree.uuid),
  );
}

async function reconcileSingleRepoPendingWorktree(
  workspace: SingleRepoSidebarItem,
  worktree: WorktreeData,
  getWindow: () => BrowserWindow | null,
): Promise<PendingReconcileResult> {
  const referenceRepoPath = await resolveProjectReferenceRepoPath(
    workspace.repoPath,
  );
  const worktreePath = getWorktreeDir(workspace.id, worktree.uuid);
  const valid =
    (await pathExists(worktreePath)) &&
    (await isRegisteredWorktree(referenceRepoPath, worktreePath));

  if (valid) {
    const canonicalBranchName =
      (await getCurrentBranch(worktreePath).catch(() => undefined)) ||
      worktree.branchName;
    if (
      await promotePendingWorktree(workspace.id, worktree, canonicalBranchName)
    ) {
      startRecoveredSingleRepoPostCreateSetup(
        workspace,
        worktree.uuid,
        getWindow,
      );
    }
    return 'kept';
  }

  await rollbackPendingSingleRepoWorktree(workspace.id, worktree.uuid);
  return 'removed';
}

async function reconcileMultiRepoPendingWorktree(
  workspace: MultiRepoSidebarItem,
  worktree: WorktreeData,
  getWindow: () => BrowserWindow | null,
): Promise<PendingReconcileResult> {
  if (!workspace.sourceRepoPath) {
    await rollbackPendingMultiRepoWorktree(workspace, worktree);
    return 'removed';
  }

  const referenceRepoPath = await resolveWorkspaceReferenceRepoPath(
    workspace.sourceRepoPath,
  );
  const rootWorktreePath = getWorkspaceWorktreeRootRepoDir(
    workspace.id,
    worktree.uuid,
  );
  const includedRepoIds = new Set(
    worktree.includedRepoIds ?? workspace.repos.map((repo) => repo.id),
  );
  const childChecks = await settleAll(
    includedMemberCheckouts(workspace.repos, includedRepoIds).map(
      async (checkout) => {
        // A row created before grouping holds the checkout at its first included member's folder.
        const firstIncludedId = checkout.memberIds.find((id) =>
          includedRepoIds.has(id),
        );
        const dirNames = new Set([checkout.dirName]);
        if (firstIncludedId) dirNames.add(firstIncludedId);
        for (const dirName of dirNames) {
          const repoWorktreePath = getWorkspaceWorktreeRepoDir(
            workspace.id,
            worktree.uuid,
            dirName,
          );
          if (
            (await pathExists(repoWorktreePath)) &&
            (await isRegisteredWorktree(checkout.repoPath, repoWorktreePath))
          ) {
            return true;
          }
        }
        return false;
      },
    ),
  );
  const valid =
    (await pathExists(rootWorktreePath)) &&
    (await isRegisteredWorktree(referenceRepoPath, rootWorktreePath)) &&
    childChecks.every(Boolean);

  if (valid) {
    const resolvedBranchName =
      (await getCurrentBranch(rootWorktreePath)
        .then((branchName) =>
          branchName && branchName !== 'HEAD' ? branchName : undefined,
        )
        .catch(() => undefined)) ?? worktree.branchName;
    if (
      await promotePendingWorktree(workspace.id, worktree, resolvedBranchName)
    ) {
      startRecoveredWorkspacePostCreateSetup(workspace, worktree, getWindow);
    }
    return 'kept';
  }

  await rollbackPendingMultiRepoWorktree(
    workspace,
    worktree,
    referenceRepoPath,
  );
  return 'removed';
}

async function exposeInterruptedSplitReservation(
  workspace: SingleRepoSidebarItem | MultiRepoSidebarItem,
  worktree: WorktreeData,
): Promise<void> {
  const worktreePath =
    workspace.type === 'single-repo'
      ? getWorktreeDir(workspace.id, worktree.uuid)
      : getWorkspaceWorktreeDir(workspace.id, worktree.uuid);
  await reconcileWorktreeRecovery({
    kind: 'expose-split-reservation',
    workspaceId: workspace.id,
    worktreeId: worktree.uuid,
    createdAt: worktree.createdAt,
    worktreePath,
  });
}

function createWorktreeReconcileKey(
  workspaceId: string,
  worktreeId: string,
): string {
  return `${workspaceId}/${worktreeId}`;
}

function logReconcileError(
  workspaceId: string,
  worktreeId: string,
  error: unknown,
): void {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(
    `[worktree-boot-recovery] Failed to reconcile ${workspaceId}/${worktreeId}: ${message}\n`,
  );
}

async function reconcileMissingReadyWorktree(
  workspace: SingleRepoSidebarItem | MultiRepoSidebarItem,
  worktree: WorktreeData,
): Promise<boolean> {
  if (worktree.creation && worktree.creation.state !== 'complete') return false;
  if (worktree.setupPhase === 'git-pending') {
    return false;
  }
  if (worktree.splitRecoveryRequired === true) {
    // A split rollback failure can retain migrated data without a usable Git
    // checkout. Keep that durable recovery row intact for explicit repair;
    // generic missing-worktree recovery must not archive or reap it.
    return false;
  }

  // This archives the worktree when its checkout looks missing, so a project
  // whose manifest can't name the checkout root is checked under both roots.
  const worktreePath = await resolveWorkspaceWorktreeDir(
    workspace.id,
    worktree.uuid,
  );
  if (await pathExists(worktreePath)) {
    return false;
  }

  // The checkout is gone but the worktree's chats/summaries/pipeline data
  // live outside it and are intact — honor the workspace's retention setting
  // so recovery archives them instead of silently hard-deleting.
  if (workspace.type === 'single-repo') {
    await archiveSingleRepoWorktree({
      archiveTrigger: 'internal-rollback',
      workspaceId: workspace.id,
      worktreeId: worktree.uuid,
      repoPath: workspace.repoPath,
    });
    return true;
  }

  await archiveMultiRepoWorktree({
    archiveTrigger: 'internal-rollback',
    workspaceId: workspace.id,
    worktreeId: worktree.uuid,
  });
  return true;
}

/**
 * Queues deferred daemon `panel-layout.json` cleanup for any orphaned
 * `worktree-data/<storageKey>` folder (for example left behind by a headless
 * CLI worktree deletion while Desktop was closed) once `worktrees.json` is
 * confirmed complete and does not reference that storage key (CAN-9905).
 */
async function queueOrphanedWorktreePanelLayoutsForSweep(
  workspaceId: string,
): Promise<boolean> {
  let queued = false;
  const workspaceDir = getWorkspaceDir(workspaceId);
  // Skip Cowork / Work Entry workspaces that use work-entries.json.
  const hasWorkEntries = await lstat(
    join(workspaceDir, WORK_ENTRIES_FILE_NAME),
  ).then(
    () => true,
    () => false,
  );
  if (hasWorkEntries) return queued;

  let rawWorktrees: string;
  try {
    rawWorktrees = await readFile(join(workspaceDir, 'worktrees.json'), 'utf8');
  } catch {
    return queued;
  }
  const list = readWorktreeList(
    { state: 'present', raw: rawWorktrees },
    workspaceId,
  );
  if (list.authority !== 'ok' || !list.complete) return queued;

  const liveKeys = new Set<string>();
  for (const row of list.worktrees) {
    liveKeys.add(row.uuid);
    liveKeys.add(row.storageKey ?? row.uuid);
  }

  const worktreeDataRoot = getWorktreeDataRootDir(workspaceId);
  let rootStats;
  try {
    rootStats = await lstat(worktreeDataRoot);
  } catch {
    return queued;
  }
  if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) return queued;

  let entries: string[];
  try {
    entries = await readdir(worktreeDataRoot);
  } catch {
    return queued;
  }
  for (const storageKey of entries) {
    if (liveKeys.has(storageKey)) continue;
    const entryDir = join(worktreeDataRoot, storageKey);
    const entryStats = await lstat(entryDir).catch(() => null);
    if (
      entryStats === null ||
      entryStats.isSymbolicLink() ||
      !entryStats.isDirectory()
    ) {
      continue;
    }
    const children = await readdir(entryDir).catch(() => null);
    if (
      children === null ||
      !children.some((name) => name.toLowerCase() === 'panel-layout.json')
    ) {
      continue;
    }
    await queueWorktreeDataPurge({
      projectId: workspaceId,
      worktreeId: storageKey,
      storageKey,
      checkoutName: storageKey,
      includePanelLayout: true,
    }).then(
      () => {
        queued = true;
      },
      (error: unknown) => {
        logReconcileError(workspaceId, storageKey, error);
      },
    );
  }
  return queued;
}

export async function reconcileGitPendingWorktrees(
  getWindow: () => BrowserWindow | null = () => null,
): Promise<void> {
  // Replay valid terminal intents even if an unrelated journal is unreadable.
  await replayJournaledTerminalRetirements({
    phase: 'skill-purge-debt-repair',
    loadQualifies: () => Promise.resolve(isSkillPurgeOnlyCleanupDebt),
  });
  const recovery = await reportDestructiveRecovery();
  for (const record of recovery) {
    if (!record.archiveRecoveryCleanup?.some((entry) => !entry.done)) continue;
    await (
      await import('./chat-project-operation-queue')
    )
      .serializeWorkspaceMutation(async () => {
        await settleWorkspaceArchiveRecoveryCleanup(record);
      })
      .catch((error: unknown) => {
        // A committed parent keeps cleanup debt; missing Git is never reported as deleted refs.
        logMainProcessWarn(
          'Archive recovery parent cleanup remains incomplete',
          {
            operationId: record.operationId,
            error,
            code: destructiveFailureCode(error),
            failures:
              error instanceof AggregateError
                ? error.errors.map((member: unknown) => ({
                    error: member,
                    code: destructiveFailureCode(member),
                  }))
                : undefined,
          },
        );
      });
  }
  const interrupted = (workspaceId: string, worktreeId: string): boolean =>
    recovery.some(
      (record) =>
        record.state !== 'completed' &&
        record.workspaceId === workspaceId &&
        (record.worktreeId === undefined || record.worktreeId === worktreeId),
    );
  const initialWorkspaces = await listWorkspaceItems({
    includeEmptyTemporary: true,
  });
  const { reconcilePendingDaemonSplitsForStartup } =
    await import('./split-temporary-workspace');
  await reconcilePendingDaemonSplitsForStartup(
    initialWorkspaces
      .filter((workspace) => workspace.type !== 'cowork')
      .map((workspace) => workspace.id),
  );
  const workspaces = await listWorkspaceItems();

  for (const workspace of workspaces) {
    if (workspace.type === 'cowork') {
      continue;
    }

    const pendingWorktrees = workspace.worktrees.filter(
      (worktree) =>
        worktree.setupPhase === 'git-pending' &&
        !interrupted(workspace.id, worktree.uuid),
    );
    const removedPendingWorktreeKeys = new Set<string>();

    for (const worktree of pendingWorktrees) {
      try {
        if (worktree.creation) {
          await reconcileWorktreeRecovery({
            kind: 'expose-create-reservation',
            workspaceId: workspace.id,
            worktreeId: worktree.uuid,
            createdAt: worktree.createdAt,
            operationId: worktree.creation.operationId,
            worktreePath: getWorktreeDir(workspace.id, worktree.uuid),
          });
          continue;
        }
        if (worktree.splitRecoveryRequired === true) {
          await exposeInterruptedSplitReservation(workspace, worktree);
          continue;
        }
        const result =
          workspace.type === 'single-repo'
            ? await reconcileSingleRepoPendingWorktree(
                workspace,
                worktree,
                getWindow,
              )
            : await reconcileMultiRepoPendingWorktree(
                workspace,
                worktree,
                getWindow,
              );
        if (result === 'removed') {
          removedPendingWorktreeKeys.add(
            createWorktreeReconcileKey(workspace.id, worktree.uuid),
          );
        }
      } catch (error) {
        logReconcileError(workspace.id, worktree.uuid, error);
      }
    }

    try {
      const issues = await inspectWorktreeCreationRecovery(
        workspace.id,
        await readWorkspaceConfig(workspace.id),
      );
      for (const issue of issues) {
        if (issue.recovery?.phase === 'orphan-checkout') {
          try {
            if (
              await repairOrphanedWorktreeRegistration(
                workspace.id,
                await readWorkspaceConfig(workspace.id),
                issue.recovery,
              )
            )
              continue;
          } catch (error) {
            logReconcileError(
              workspace.id,
              'orphan-registration-repair',
              error,
            );
          }
        }
        logMainProcessWarn(
          'Worktree creation requires recovery',
          issue.recovery,
        );
      }
    } catch (error) {
      logReconcileError(workspace.id, 'recovery-inspection', error);
    }

    const missingReadyCandidates = workspace.worktrees.filter(
      (worktree) =>
        !interrupted(workspace.id, worktree.uuid) &&
        !removedPendingWorktreeKeys.has(
          createWorktreeReconcileKey(workspace.id, worktree.uuid),
        ),
    );
    const recoveredReadyWorktrees = await mapWithConcurrency(
      missingReadyCandidates,
      MISSING_WORKTREE_RECONCILE_CONCURRENCY,
      async (worktree) => {
        try {
          return await reconcileMissingReadyWorktree(workspace, worktree);
        } catch (error) {
          logReconcileError(workspace.id, worktree.uuid, error);
          return false;
        }
      },
    );
    const queuedOrphans = await queueOrphanedWorktreePanelLayoutsForSweep(
      workspace.id,
    ).catch((error: unknown) => {
      logReconcileError(workspace.id, 'orphaned-panel-layout-sweep', error);
      return false;
    });
    // The owner snapshot may already have swept before this pass queued
    // them; sweep again now instead of waiting for the next owner lease.
    if (queuedOrphans)
      void requestWorktreeDataPurgeSweep().catch((error: unknown) => {
        logReconcileError(workspace.id, 'orphaned-panel-layout-sweep', error);
      });
    if (pendingWorktrees.length > 0 || recoveredReadyWorktrees.some(Boolean)) {
      // Startup no longer awaits recovery. W5e skips this process's commits
      // and the worktrees.json watcher is off while the daemon is live, so
      // explicitly refresh the already visible inventory.
      sendToWindow(getWindow(), IPC_CHANNELS.worktreesFileChanged, {
        workspaceId: workspace.id,
      });
    }
  }
  // The sidebar listing hides an empty temporary multi-repo project, which
  // is exactly what a CLI deletion of its last worktree leaves; its preserved
  // layouts are still queued for the daemon sweep (CAN-9905).
  const listed = new Set(workspaces.map((workspace) => workspace.id));
  const hidden = await listWorkspaceItems({ includeEmptyTemporary: true })
    .then((items) =>
      items.filter((item) => item.type !== 'cowork' && !listed.has(item.id)),
    )
    .catch((error: unknown) => {
      logReconcileError('*', 'orphaned-panel-layout-sweep', error);
      return [];
    });
  let queuedHidden = false;
  for (const workspace of hidden) {
    if (
      await queueOrphanedWorktreePanelLayoutsForSweep(workspace.id).catch(
        (error: unknown) => {
          logReconcileError(workspace.id, 'orphaned-panel-layout-sweep', error);
          return false;
        },
      )
    )
      queuedHidden = true;
  }
  if (queuedHidden)
    void requestWorktreeDataPurgeSweep().catch((error: unknown) => {
      logReconcileError('*', 'orphaned-panel-layout-sweep', error);
    });
}
