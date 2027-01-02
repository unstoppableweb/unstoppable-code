import {
  ensureCodeReviewNamespaceQualification,
  isCodeReviewWorkspaceTreePending,
} from './code-review-storage-admission';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  ADVISOR_HOME_MOVE,
  clearAppHomeMove,
  mergeMissingEntries,
  moveAppHome,
  movePath,
  pathExists,
  PIPELINE_EDITOR_HOME_MOVE,
  type AppHomeMove,
  type MergeEntry,
} from '@canopy/core-runtime/node/workspace/app-home-move';
import {
  APP_ADVISOR_PROJECT_ID,
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
} from '@canopy/desktop-shared/types';
import { createDirectoryDurably, syncDirectory } from './atomic-file';
import {
  hasMigrationRun,
  markMigrationRun,
  withMigrationRecordHeld,
} from './migrations';
import {
  w5RecordReadPaths,
  getAppManagedChatWorkspaceDir,
  getDataDir,
  withCodeReviewStorageIdentity,
} from './paths';
import { isErrnoException, isRecord } from './type-guards';
import {
  isWorktreePanelLayoutPath,
  relocateLegacyPanelLayoutThroughDaemon,
  treeHoldsPanelLayout,
} from './legacy-panel-layout-relocation';

export const APP_WORKSPACES_MIGRATION_KEY = 'app_workspaces';
export const PIPELINE_EDITOR_APP_WORKSPACE_MIGRATION_KEY =
  'pipeline_editor_app_workspace';

const APP_MANAGED_CHAT_WORKSPACE_IDS = [
  APP_ADVISOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  PIPELINE_EDITOR_PROJECT_ID,
] as const;

async function isIndexedUserWorkspace(workspaceId: string): Promise<boolean> {
  try {
    const raw = await readFile(w5RecordReadPaths.index(), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || !Array.isArray(parsed.workspaces)) {
      return false;
    }
    return parsed.workspaces.some(
      (entry) => isRecord(entry) && entry.id === workspaceId,
    );
  } catch (error) {
    if (
      error instanceof SyntaxError ||
      (isErrnoException(error) &&
        (error.code === 'ENOENT' || error.code === 'ENOTDIR'))
    ) {
      return false;
    }
    throw error;
  }
}

interface KeptPanelLayout {
  readonly legacyPath: string;
  readonly worktreeId: string;
}

async function keepPanelLayouts(
  { source, relative, isDirectory }: MergeEntry,
  keptLayouts: KeptPanelLayout[],
): Promise<'move' | 'merge' | 'keep'> {
  const parts = relative.split('/');
  if (isWorktreePanelLayoutPath(relative)) {
    keptLayouts.push({ legacyPath: source, worktreeId: parts[1] ?? '' });
    return 'keep';
  }
  const holdsLayout =
    isDirectory &&
    parts[0] === 'worktree-data' &&
    parts.length <= 2 &&
    (await treeHoldsPanelLayout(source, parts.length === 1 ? 2 : 1));
  return holdsLayout ? 'merge' : 'move';
}

async function migrateLegacyAppWorkspace(
  workspaceId: string,
): Promise<boolean> {
  const source = join(getDataDir(), 'workspaces', workspaceId);
  const destination = getAppManagedChatWorkspaceDir(workspaceId);
  if (!(await pathExists(source))) {
    return true;
  }
  if (await isIndexedUserWorkspace(workspaceId)) {
    return true;
  }
  const holdsLayouts = await treeHoldsPanelLayout(
    join(source, 'worktree-data'),
    2,
  );
  if (!holdsLayouts && !(await pathExists(destination))) {
    await movePath(source, destination);
    return true;
  }
  const keptLayouts: KeptPanelLayout[] = [];
  await mergeMissingEntries(source, destination, {
    inspect: (entry) => keepPanelLayouts(entry, keptLayouts),
  });
  let complete = true;
  for (const layout of keptLayouts) {
    if (layout.worktreeId === '') continue;
    try {
      await relocateLegacyPanelLayoutThroughDaemon(
        layout.legacyPath,
        workspaceId,
        layout.worktreeId,
      );
    } catch {
      complete = false;
    }
  }
  return complete;
}

async function finishAppHomeMove(move: AppHomeMove): Promise<void> {
  const dataRoot = getDataDir();
  if (!(await hasMigrationRun(move.movedBy)))
    await withMigrationRecordHeld(async (record) => {
      if (await record.hasRun(move.movedBy)) return;
      await moveAppHome(dataRoot, move, {
        markStaged: (path) => createDirectoryDurably(path, { dataRoot }),
        syncDirectory,
        acrossDevices: 'copy',
      });
      await record.markRun(move.movedBy);
    });
  await clearAppHomeMove(dataRoot, move);
}

export async function migrateAppManagedChatWorkspaces(): Promise<void> {
  const reviewTreePending = await withCodeReviewStorageIdentity(async () => {
    await ensureCodeReviewNamespaceQualification(true);
    return isCodeReviewWorkspaceTreePending();
  });
  if (!(await hasMigrationRun(APP_WORKSPACES_MIGRATION_KEY))) {
    let complete = true;
    for (const workspaceId of APP_MANAGED_CHAT_WORKSPACE_IDS) {
      if (!(await migrateLegacyAppWorkspace(workspaceId))) complete = false;
    }
    if (complete && !reviewTreePending)
      await markMigrationRun(APP_WORKSPACES_MIGRATION_KEY);
  }
  await finishAppHomeMove(ADVISOR_HOME_MOVE);
  if (!(await hasMigrationRun(PIPELINE_EDITOR_APP_WORKSPACE_MIGRATION_KEY))) {
    if (await migrateLegacyAppWorkspace(PIPELINE_EDITOR_PROJECT_ID))
      await markMigrationRun(PIPELINE_EDITOR_APP_WORKSPACE_MIGRATION_KEY);
  }
  await finishAppHomeMove(PIPELINE_EDITOR_HOME_MOVE);
}
