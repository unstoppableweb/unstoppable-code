/// <reference lib="es2021.promise" />
import {
  resumeDaemonWorktreeSetup,
  resumeWorktreeSetupScripts,
} from './daemon-worktree-setup-resume';
import type { DeferredWorktreeSetupTarget } from './deferred-worktree-setup';
import { runWorktreeSetupScriptOnce } from './worktree-setup-script-claim';
import { destructiveFailureCode } from './destructive-failure-context';
import { inspectWorktreeCreationRecovery } from './worktree-create-recovery';
import { readWorkspaceConfig } from './workspace-persistence';
import { logMainProcessWarn } from './main-process-logging';
import {
  reportDestructiveRecovery,
  replayJournaledTerminalRetirements,
} from './w5-destructive-recovery';
import { stat } from 'node:fs/promises';
import type { BrowserWindow } from 'electron';
import {
  IPC_CHANNELS,
  type MultiRepoSidebarItem,
  type SingleRepoSidebarItem,
  type WorktreeData,
  type WorktreeGitReadyEvent,
} from '@canopy/desktop-shared/types';
import { getCurrentBranch, listRegisteredWorktreePaths } from './git';
import {
  getWorktreeDir,
  getWorkspaceWorktreeDir,
  getWorkspaceWorktreeRepoDir,
  getWorkspaceWorktreeRootRepoDir,
} from './paths';
import { resolveProjectReferenceRepoPath } from './project-reference-repo';
import {
  reportUnconfirmedProjectWorktreeSetup,
  startProjectWorktreePostCreateSetup,
} from './project-worktree-runtime';
import { resolveWorkspaceReferenceRepoPath } from './workspace-reference-repo';
import { listWorkspaceItems } from './workspace-service';
import { startWorkspaceWorktreePostCreateSetup } from './workspace-worktree-runtime';
import { includedMemberCheckouts } from '@canopy/core-runtime/node/workspace/member-checkouts';
import { publishWorktreeGitReady } from './worktree-git-ready-hooks';
import { isWorktreeGitSetupPending } from './worktree-git-setup';
import { reconcileWorktreeRecovery } from './worktree-repair';
import { sendToWindow } from './window-send';
import {
  detachedWorkCallback,
  settleAll,
} from '@canopy/desktop-shared/node/lib/detached-work';
import {
  isSkillPurgeOnlyCleanupDebt,
  settleWorkspaceArchiveRecoveryCleanup,
} from './workspace-deletion';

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

function recoveredSetupParams(
  workspace: SingleRepoSidebarItem,
  worktreeId: string,
  getWindow: () => BrowserWindow | null,
): Parameters<typeof startProjectWorktreePostCreateSetup>[0] {
  return {
    projectId: workspace.id,
    worktreeId,
    project: { repoPath: workspace.repoPath, scripts: workspace.scripts },
    getWindow,
  };
}

function startRecoveredSingleRepoPostCreateSetup(
  workspace: SingleRepoSidebarItem,
  worktreeId: string,
  getWindow: () => BrowserWindow | null,
): void {
  try {
    detachedWorkCallback(() =>
      startProjectWorktreePostCreateSetup(
        recoveredSetupParams(workspace, worktreeId, getWindow),
      ),
    )();
  } catch {}
}

function startClaimedSetupScript(
  workspace: SingleRepoSidebarItem,
  target: DeferredWorktreeSetupTarget,
  getWindow: () => BrowserWindow | null,
): void {
  detachedWorkCallback(() =>
    runWorktreeSetupScriptOnce(target, () =>
      startProjectWorktreePostCreateSetup(
        recoveredSetupParams(workspace, target.worktreeId, getWindow),
      ),
    ),
  )();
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
  } catch {}
}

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

async function reconcileSingleRepoPendingWorktree(
  workspace: SingleRepoSidebarItem,
  worktree: WorktreeData,
  getWindow: () => BrowserWindow | null,
): Promise<void> {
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
    return;
  }

  await exposeInterruptedReservation(workspace, worktree);
}

async function reconcileMultiRepoPendingWorktree(
  workspace: MultiRepoSidebarItem,
  worktree: WorktreeData,
  getWindow: () => BrowserWindow | null,
): Promise<void> {
  if (!workspace.sourceRepoPath) {
    await exposeInterruptedReservation(workspace, worktree);
    return;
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
    return;
  }

  await exposeInterruptedReservation(workspace, worktree);
}

async function reconcileReservedCreation(
  workspace: SingleRepoSidebarItem | MultiRepoSidebarItem,
  worktree: WorktreeData,
  operationId: string,
  getWindow: () => BrowserWindow | null,
): Promise<void> {
  if (isWorktreeGitSetupPending(workspace.id, worktree.uuid)) return;
  const expose = async (): Promise<void> => {
    await reconcileWorktreeRecovery({
      kind: 'expose-create-reservation',
      workspaceId: workspace.id,
      worktreeId: worktree.uuid,
      createdAt: worktree.createdAt,
      operationId,
      worktreePath: getWorktreeDir(workspace.id, worktree.uuid),
    });
  };
  if (workspace.type !== 'single-repo') return expose();
  const target = {
    workspaceId: workspace.id,
    worktreeId: worktree.uuid,
    createdAt: worktree.createdAt,
  };
  await resumeDaemonWorktreeSetup({
    target,
    expose,
    onReady: (row, desktopCreated) => {
      const event: WorktreeGitReadyEvent = {
        projectId: workspace.id,
        worktreeId: row.uuid,
        branchName: row.branchName,
      };
      sendToWindow(getWindow(), IPC_CHANNELS.worktreeGitReady, event);
      detachedWorkCallback(() =>
        publishWorktreeGitReady({ ...event, workspaceKind: 'single-repo' }),
      )();
      if (desktopCreated) startClaimedSetupScript(workspace, target, getWindow);
    },
    onChanged: () =>
      sendToWindow(getWindow(), IPC_CHANNELS.worktreesFileChanged, {
        workspaceId: workspace.id,
      }),
  });
}

async function exposeInterruptedReservation(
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

export async function reconcileGitPendingWorktrees(
  getWindow: () => BrowserWindow | null = () => null,
): Promise<void> {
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
  const { finishInterruptedCombines } = await import('./adhoc-combine-chats');
  for (const workspaceId of await finishInterruptedCombines(initialWorkspaces))
    sendToWindow(getWindow(), IPC_CHANNELS.worktreesFileChanged, {
      workspaceId,
    });
  const { settleSetAsides } = await import('./combine-set-aside-recovery');
  for (const { workspaceId } of (await settleSetAsides()).restored)
    sendToWindow(getWindow(), IPC_CHANNELS.worktreesFileChanged, {
      workspaceId,
    });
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

    for (const worktree of pendingWorktrees) {
      try {
        if (worktree.creation) {
          await reconcileReservedCreation(
            workspace,
            worktree,
            worktree.creation.operationId,
            getWindow,
          );
          continue;
        }
        if (worktree.splitRecoveryRequired === true) {
          await exposeInterruptedReservation(workspace, worktree);
          continue;
        }
        await (workspace.type === 'single-repo'
          ? reconcileSingleRepoPendingWorktree(workspace, worktree, getWindow)
          : reconcileMultiRepoPendingWorktree(workspace, worktree, getWindow));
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
        logMainProcessWarn(
          'Worktree creation requires recovery',
          issue.recovery,
        );
      }
    } catch (error) {
      logReconcileError(workspace.id, 'recovery-inspection', error);
    }

    if (pendingWorktrees.length > 0) {
      sendToWindow(getWindow(), IPC_CHANNELS.worktreesFileChanged, {
        workspaceId: workspace.id,
      });
    }
  }

  const setupScriptWorkspace = (
    target: DeferredWorktreeSetupTarget,
  ): SingleRepoSidebarItem | null => {
    const workspace = workspaces.find((item) => item.id === target.workspaceId);
    return workspace?.type === 'single-repo' &&
      !interrupted(target.workspaceId, target.worktreeId)
      ? workspace
      : null;
  };
  await resumeWorktreeSetupScripts({
    start: (target) => {
      const workspace = setupScriptWorkspace(target);
      if (workspace) startClaimedSetupScript(workspace, target, getWindow);
    },
    tell: async (target) => {
      const workspace = setupScriptWorkspace(target);
      return (
        workspace !== null &&
        (await reportUnconfirmedProjectWorktreeSetup(
          recoveredSetupParams(workspace, target.worktreeId, getWindow),
        ))
      );
    },
  }).catch((error: unknown) => {
    logMainProcessWarn('Could not resume worktree setup scripts', {
      error: error instanceof Error ? error.message : String(error),
    });
  });
}
