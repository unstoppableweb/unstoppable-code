import {
  ensureCodeReviewNamespaceQualification,
  isCodeReviewWorkspaceTreePending,
} from './code-review-storage-admission';
import {
  cp,
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  rmdir,
  stat,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  APP_ADVISOR_PROJECT_ID,
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
} from '@canopy/desktop-shared/types';
import { createDirectoryDurably, syncDirectory } from './atomic-file';
import { hasMigrationRun, markMigrationRun } from './migrations';
import {
  w5RecordReadPaths,
  getAppManagedChatWorkspaceDir,
  getAppAdvisorHomeDir,
  getDataDir,
  withCodeReviewStorageIdentity,
  getPipelineEditorHomeDir,
} from './paths';
import { isErrnoException, isRecord } from './type-guards';
import { isWorkEntryRegistryArtifactName } from './work-entry-registry-files';
import {
  isWorktreePanelLayoutPath,
  relocateLegacyPanelLayoutThroughDaemon,
  treeHoldsPanelLayout,
} from './legacy-panel-layout-relocation';

export const APP_WORKSPACES_MIGRATION_KEY = 'app_workspaces';
export const APP_ADVISOR_HOME_MIGRATION_KEY = 'app_advisor_home';
export const PIPELINE_EDITOR_APP_WORKSPACE_MIGRATION_KEY =
  'pipeline_editor_app_workspace';
export const PIPELINE_EDITOR_HOME_MIGRATION_KEY = 'pipeline_editor_home';

const APP_MANAGED_CHAT_WORKSPACE_IDS = [
  // Default Bot only: legacy home migration has a single Orchestrator root.
  APP_ADVISOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  PIPELINE_EDITOR_PROJECT_ID,
] as const;

const APP_ADVISOR_HOME_MIGRATION_STATE_ENTRY =
  '.app-advisor-home-migration-state';
const APP_ADVISOR_STAGED_HOME_ENTRY = '.app-advisor-staged-home';
const PIPELINE_EDITOR_HOME_MIGRATION_STATE_ENTRY =
  '.pipeline-editor-home-migration-state';
const PIPELINE_EDITOR_STAGED_HOME_ENTRY = '.pipeline-editor-staged-home';

const APP_ADVISOR_METADATA_ENTRIES = new Set([
  APP_ADVISOR_STAGED_HOME_ENTRY,
  'archived-containers',
  'attachments',
  // CAN-10646: the default Bot's own Bot settings (its triggers).
  'bot-settings.json',
  'chat-archives',
  'chats',
  'home',
  'settings.json',
  'sidebar-item-groups.json',
  'summaries',
  'worktree-data',
]);

const PIPELINE_EDITOR_METADATA_ENTRIES = new Set([
  PIPELINE_EDITOR_STAGED_HOME_ENTRY,
  'archived-containers',
  'attachments',
  'chat-archives',
  'chats',
  'home',
  'summaries',
  'worktree-data',
]);

function isAppAdvisorMetadataEntry(name: string): boolean {
  return (
    APP_ADVISOR_METADATA_ENTRIES.has(name) ||
    isWorkEntryRegistryArtifactName(name) ||
    name.startsWith('sidebar-item-groups.json.corrupt-') ||
    (name.startsWith('.sidebar-item-groups.json.') && name.endsWith('.tmp')) ||
    (name.startsWith('.settings-') && name.endsWith('.tmp'))
  );
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') {
      return false;
    }
    throw error;
  }
}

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

async function movePath(source: string, destination: string): Promise<void> {
  await mkdir(dirname(destination), { recursive: true });
  try {
    await rename(source, destination);
  } catch (error) {
    if (!isErrnoException(error) || error.code !== 'EXDEV') {
      throw error;
    }
    await cp(source, destination, { recursive: true, force: false });
    await rm(source, { recursive: true, force: true });
  }
}

async function removeIfEmpty(path: string): Promise<void> {
  try {
    await rmdir(path);
  } catch (error) {
    const code = isErrnoException(error) ? error.code : undefined;
    if (code !== 'ENOTEMPTY' && code !== 'EEXIST' && code !== 'ENOENT') {
      throw error;
    }
  }
}

/** A legacy layout a workspace tree move left in place for the daemon. */
interface KeptPanelLayout {
  readonly legacyPath: string;
  readonly worktreeId: string;
}

/**
 * With `keptLayouts`, the source is a workspace root: every
 * `worktree-data/<key>/panel-layout.json` stays where it is and is recorded
 * there instead of moving (CAN-9905), and a directory holding one is merged
 * entry by entry rather than renamed or copied whole.
 */
async function mergeMissingEntries(
  sourceDir: string,
  destinationDir: string,
  keptLayouts?: KeptPanelLayout[],
  relativeDir = '',
): Promise<void> {
  await mkdir(destinationDir, { recursive: true });
  const entries = await readdir(sourceDir, { withFileTypes: true });
  for (const entry of entries) {
    const source = join(sourceDir, entry.name);
    const destination = join(destinationDir, entry.name);
    const relative =
      relativeDir === '' ? entry.name : `${relativeDir}/${entry.name}`;
    if (keptLayouts !== undefined && isWorktreePanelLayoutPath(relative)) {
      keptLayouts.push({
        legacyPath: source,
        worktreeId: relative.split('/')[1] ?? '',
      });
      continue;
    }
    const holdsLayout =
      keptLayouts !== undefined &&
      entry.isDirectory() &&
      (relative === 'worktree-data' || relativeDir === 'worktree-data') &&
      (await treeHoldsPanelLayout(
        source,
        relative === 'worktree-data' ? 2 : 1,
      ));
    if (!holdsLayout && !(await pathExists(destination))) {
      await movePath(source, destination);
      continue;
    }
    if (entry.isDirectory()) {
      if (!(await pathExists(destination)))
        await mkdir(destination, { recursive: true });
      const destinationStat = await stat(destination);
      if (destinationStat.isDirectory()) {
        await mergeMissingEntries(source, destination, keptLayouts, relative);
        await removeIfEmpty(source);
      }
    }
  }
  await removeIfEmpty(sourceDir);
}

// Carries the Work Entry registry with its container, outside the registry
// repository (CAN-4476): a one-time move behind the migration marker.
/** False while a layout still waits for the daemon; the marker stays unset. */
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
  // A previous launch already created the destination, or the tree holds
  // daemon-owned layouts. Move only missing legacy entries across; leave
  // conflicting source files in place rather than overwriting newer
  // destination data. Layouts never move: core-daemon copies each into its
  // destination scope, and one the daemon can't take yet keeps the
  // migration pending for the next launch (CAN-9905).
  const keptLayouts: KeptPanelLayout[] = [];
  await mergeMissingEntries(source, destination, keptLayouts);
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

async function nextAvailableLegacyDestination(path: string): Promise<string> {
  let candidate = `${path}.legacy-app-advisor`;
  let suffix = 2;
  while (await pathExists(candidate)) {
    candidate = `${path}.legacy-app-advisor-${String(suffix)}`;
    suffix += 1;
  }
  return candidate;
}

async function moveLegacyAppAdvisorHomeEntry(
  source: string,
  destination: string,
): Promise<void> {
  if (!(await pathExists(destination))) {
    await movePath(source, destination);
    return;
  }

  const [sourceStat, destinationStat] = await Promise.all([
    lstat(source),
    lstat(destination),
  ]);
  if (sourceStat.isDirectory() && destinationStat.isDirectory()) {
    await mergeMissingEntries(source, destination);
    if (!(await pathExists(source))) {
      return;
    }
  }

  // Preserve both sides of a partial/previous migration without overwriting
  // either. The legacy suffix also makes the collision visible to the user.
  await movePath(source, await nextAvailableLegacyDestination(destination));
}

async function migrateLegacyAppAdvisorHome(): Promise<void> {
  const metadataRoot = getAppManagedChatWorkspaceDir(APP_ADVISOR_PROJECT_ID);
  if (!(await pathExists(metadataRoot))) {
    return;
  }

  const home = getAppAdvisorHomeDir();
  const migrationState = join(
    getDataDir(),
    APP_ADVISOR_HOME_MIGRATION_STATE_ENTRY,
  );
  const stagedHome = join(metadataRoot, APP_ADVISOR_STAGED_HOME_ENTRY);
  if (!(await pathExists(migrationState))) {
    if (!(await pathExists(stagedHome)) && (await pathExists(home))) {
      await movePath(home, stagedHome);
    }
    // The staging rename must persist before the marker that records it.
    await syncDirectory(metadataRoot);
    await createDirectoryDurably(migrationState, { dataRoot: getDataDir() });
  }

  await mkdir(home, { recursive: true });
  if (await pathExists(stagedHome)) {
    await moveLegacyAppAdvisorHomeEntry(stagedHome, join(home, 'home'));
  }

  const entries = await readdir(metadataRoot, { withFileTypes: true });
  for (const entry of entries) {
    if (isAppAdvisorMetadataEntry(entry.name)) {
      continue;
    }
    await moveLegacyAppAdvisorHomeEntry(
      join(metadataRoot, entry.name),
      join(home, entry.name),
    );
  }
}

async function nextAvailablePipelineEditorLegacyDestination(
  path: string,
): Promise<string> {
  let candidate = `${path}.legacy-pipeline-editor`;
  let suffix = 2;
  while (await pathExists(candidate)) {
    candidate = `${path}.legacy-pipeline-editor-${String(suffix)}`;
    suffix += 1;
  }
  return candidate;
}

async function moveLegacyPipelineEditorHomeEntry(
  source: string,
  destination: string,
): Promise<void> {
  if (!(await pathExists(destination))) {
    await movePath(source, destination);
    return;
  }

  const [sourceStat, destinationStat] = await Promise.all([
    lstat(source),
    lstat(destination),
  ]);
  if (sourceStat.isDirectory() && destinationStat.isDirectory()) {
    await mergeMissingEntries(source, destination);
    if (!(await pathExists(source))) {
      return;
    }
  }

  await movePath(
    source,
    await nextAvailablePipelineEditorLegacyDestination(destination),
  );
}

async function migrateLegacyPipelineEditorHome(): Promise<void> {
  // Older builds used the app-managed workspace root as both durable metadata
  // storage and the assistant cwd. Keep the metadata entries in place while
  // moving every working-file entry under the new writable home directory.
  const metadataRoot = getAppManagedChatWorkspaceDir(
    PIPELINE_EDITOR_PROJECT_ID,
  );
  if (!(await pathExists(metadataRoot))) {
    return;
  }

  const home = getPipelineEditorHomeDir();
  const migrationState = join(
    getDataDir(),
    PIPELINE_EDITOR_HOME_MIGRATION_STATE_ENTRY,
  );
  const stagedHome = join(metadataRoot, PIPELINE_EDITOR_STAGED_HOME_ENTRY);
  if (!(await pathExists(migrationState))) {
    if (!(await pathExists(stagedHome)) && (await pathExists(home))) {
      await movePath(home, stagedHome);
    }
    // The staging rename must persist before the marker that records it.
    await syncDirectory(metadataRoot);
    await createDirectoryDurably(migrationState, { dataRoot: getDataDir() });
  }

  await mkdir(home, { recursive: true });
  if (await pathExists(stagedHome)) {
    await moveLegacyPipelineEditorHomeEntry(stagedHome, join(home, 'home'));
  }

  const entries = await readdir(metadataRoot, { withFileTypes: true });
  for (const entry of entries) {
    if (PIPELINE_EDITOR_METADATA_ENTRIES.has(entry.name)) {
      continue;
    }
    await moveLegacyPipelineEditorHomeEntry(
      join(metadataRoot, entry.name),
      join(home, entry.name),
    );
  }
}

export async function migrateAppManagedChatWorkspaces(): Promise<void> {
  // A failed reconciliation is reported and never blocks startup (q-34).
  const reviewTreePending = await withCodeReviewStorageIdentity(async () => {
    await ensureCodeReviewNamespaceQualification(true);
    return isCodeReviewWorkspaceTreePending();
  });
  if (!(await hasMigrationRun(APP_WORKSPACES_MIGRATION_KEY))) {
    let complete = true;
    for (const workspaceId of APP_MANAGED_CHAT_WORKSPACE_IDS) {
      if (!(await migrateLegacyAppWorkspace(workspaceId))) complete = false;
    }
    // Unrecorded, the next launch retries the incomplete Code Review move
    // and any layout the daemon could not take yet.
    if (complete && !reviewTreePending)
      await markMigrationRun(APP_WORKSPACES_MIGRATION_KEY);
  }
  if (!(await hasMigrationRun(APP_ADVISOR_HOME_MIGRATION_KEY))) {
    await migrateLegacyAppAdvisorHome();
    await markMigrationRun(APP_ADVISOR_HOME_MIGRATION_KEY);
  }
  await rm(join(getDataDir(), APP_ADVISOR_HOME_MIGRATION_STATE_ENTRY), {
    recursive: true,
    force: true,
  });
  // The pipeline editor became app-managed after the original aggregate
  // migration shipped. Give it a distinct marker so installations that
  // already recorded `app_workspaces` still move any legacy metadata.
  if (!(await hasMigrationRun(PIPELINE_EDITOR_APP_WORKSPACE_MIGRATION_KEY))) {
    if (await migrateLegacyAppWorkspace(PIPELINE_EDITOR_PROJECT_ID))
      await markMigrationRun(PIPELINE_EDITOR_APP_WORKSPACE_MIGRATION_KEY);
  }
  if (!(await hasMigrationRun(PIPELINE_EDITOR_HOME_MIGRATION_KEY))) {
    await migrateLegacyPipelineEditorHome();
    await markMigrationRun(PIPELINE_EDITOR_HOME_MIGRATION_KEY);
  }
  await rm(join(getDataDir(), PIPELINE_EDITOR_HOME_MIGRATION_STATE_ENTRY), {
    recursive: true,
    force: true,
  });
}
