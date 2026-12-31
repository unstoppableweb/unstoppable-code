import { chmod, lstat, readdir, rm, rmdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { SHARED_CONTAINER_VIEWER_PROJECT_ID } from '@canopy/desktop-shared/types';
import { hasMigrationRun, markMigrationRun } from './migrations';
import { isErrnoException } from './type-guards';
import {
  acquireWorkspacePanelLayoutCleanupHolds,
  removeWorkspaceWorktreeDataPreservingPanelLayout,
} from './w5-workspace-directory-removal';
import {
  getAppManagedChatWorkspaceDir,
  getSharedContainerAcceptanceFilePath,
  getSharedContainerCapabilityInstallJournalDir,
  getSharedContainerPublishStagingRootDir,
  getSharedContainerRunEnvFilePath,
  getSharedContainersRootDir,
} from './paths';

const MIGRATION_KEY = 'shared_container_leftovers_removed';

/**
 * Every app-managed path the retired whole-workspace sharing feature
 * (CAN-10121) wrote: recipient replicas and their index, acceptance and run
 * consent, the encrypted run environments, capability install journals,
 * publish staging, and the recipient viewer's app workspace (its projected
 * chats and run copies). None is inside a user checkout. The viewer's ID
 * stays reserved, so no user workspace can be under it.
 */
function leftoverPaths(): string[] {
  return [
    getSharedContainersRootDir(),
    getSharedContainerAcceptanceFilePath(),
    getSharedContainerRunEnvFilePath(),
    getSharedContainerCapabilityInstallJournalDir(),
    getSharedContainerPublishStagingRootDir(),
    getAppManagedChatWorkspaceDir(SHARED_CONTAINER_VIEWER_PROJECT_ID),
  ];
}

/** Sealed replicas are read-only; links are removed, never followed. */
async function makeWritable(path: string): Promise<void> {
  const info = await lstat(path).catch(() => null);
  if (!info || info.isSymbolicLink()) return;
  if (!info.isDirectory()) {
    await chmod(path, 0o600);
    return;
  }
  await chmod(path, 0o700);
  for (const entry of await readdir(path)) {
    await makeWritable(join(path, entry));
  }
}

async function removeLeftover(path: string): Promise<void> {
  // Making the tree writable only helps rm: an entry gone mid-walk or one
  // that can't be changed must not stop rm, which fails on what is left.
  await makeWritable(path).catch(() => undefined);
  await rm(path, {
    recursive: true,
    force: true,
    maxRetries: 3,
    retryDelay: 100,
  });
}

async function removeSharedContainerViewerWorkspace(
  viewerDir: string,
): Promise<void> {
  let stats;
  try {
    stats = await lstat(viewerDir);
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return;
    throw error;
  }
  if (stats.isSymbolicLink()) {
    await unlink(viewerDir);
    return;
  }
  if (!stats.isDirectory()) {
    await removeLeftover(viewerDir);
    return;
  }
  // Delegate daemon-owned panel-layout.json removal under per-scope
  // dataCleanup holds so Electron main never unlinks panel-layout.json
  // directly (CAN-9905). Leaving a layout behind on daemon failure causes
  // `rmdir(viewerDir)` to throw ENOTEMPTY so the migration stays unmarked and
  // retries cleanly.
  const layoutHolds = await acquireWorkspacePanelLayoutCleanupHolds(
    SHARED_CONTAINER_VIEWER_PROJECT_ID,
    { workspaceDirectory: viewerDir },
  );
  try {
    const children = await readdir(viewerDir);
    for (const child of children) {
      const childPath = join(viewerDir, child);
      if (child.toLowerCase() === 'worktree-data') {
        await removeWorkspaceWorktreeDataPreservingPanelLayout(
          SHARED_CONTAINER_VIEWER_PROJECT_ID,
          viewerDir,
          childPath,
        );
        continue;
      }
      await removeLeftover(childPath);
    }
    try {
      await rmdir(viewerDir);
    } catch (error) {
      if (!(isErrnoException(error) && error.code === 'ENOENT')) {
        throw error;
      }
    }
  } finally {
    await layoutHolds.queueFailedForPostCommit();
    layoutHolds.releaseAll();
  }
}

/**
 * Removes what the retired sharing feature left on this computer, once.
 * Each removal is idempotent and independent: a path that fails is retried
 * on the next launch without holding back the others, and the ledger mark is
 * written only after every path is gone.
 */
export async function removeSharedContainerLeftovers(): Promise<void> {
  if (await hasMigrationRun(MIGRATION_KEY)) return;
  const viewerWorkspaceDir = getAppManagedChatWorkspaceDir(
    SHARED_CONTAINER_VIEWER_PROJECT_ID,
  );
  const failures: unknown[] = [];
  for (const path of leftoverPaths()) {
    const removal =
      path === viewerWorkspaceDir
        ? removeSharedContainerViewerWorkspace(path)
        : removeLeftover(path);
    await removal.catch((error: unknown) => {
      failures.push(error);
    });
  }
  if (failures.length > 0) {
    throw new AggregateError(
      failures,
      `${failures.length} shared-container leftover paths could not be removed`,
    );
  }
  await markMigrationRun(MIGRATION_KEY);
}
