import {
  cp,
  lstat,
  mkdir,
  readdir,
  rename,
  rm,
  rmdir,
  stat,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  APP_ADVISOR_PROJECT_ID,
  PIPELINE_EDITOR_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import { isErrnoException } from '../type-guards';
import { isWorkEntryRegistryArtifactName } from '../work-entries/registry-files';

const ADVISOR_STAGED_HOME = '.app-advisor-staged-home';
const PIPELINE_EDITOR_STAGED_HOME = '.pipeline-editor-staged-home';

const ADVISOR_METADATA = new Set([
  ADVISOR_STAGED_HOME,
  'archived-containers',
  'attachments',
  'bot-settings.json',
  'chat-archives',
  'chats',
  'home',
  'settings.json',
  'sidebar-item-groups.json',
  'summaries',
  'worktree-data',
]);

const PIPELINE_EDITOR_METADATA = new Set([
  PIPELINE_EDITOR_STAGED_HOME,
  'archived-containers',
  'attachments',
  'chat-archives',
  'chats',
  'home',
  'summaries',
  'worktree-data',
]);

function isAdvisorMetadata(name: string): boolean {
  return (
    ADVISOR_METADATA.has(name) ||
    isWorkEntryRegistryArtifactName(name) ||
    name.startsWith('sidebar-item-groups.json.corrupt-') ||
    (name.startsWith('.sidebar-item-groups.json.') && name.endsWith('.tmp')) ||
    (name.startsWith('.settings-') && name.endsWith('.tmp'))
  );
}

export interface AppHomeMove {
  readonly projectId: string;
  readonly after: string;
  readonly movedBy: string;
  readonly stateEntry: string;
  readonly stagedEntry: string;
  readonly legacySuffix: string;
  readonly isMetadata: (name: string) => boolean;
}

export const ADVISOR_HOME_MOVE: AppHomeMove = {
  projectId: APP_ADVISOR_PROJECT_ID,
  after: 'app_workspaces',
  movedBy: 'app_advisor_home',
  stateEntry: '.app-advisor-home-migration-state',
  stagedEntry: ADVISOR_STAGED_HOME,
  legacySuffix: '.legacy-app-advisor',
  isMetadata: isAdvisorMetadata,
};

export const PIPELINE_EDITOR_HOME_MOVE: AppHomeMove = {
  projectId: PIPELINE_EDITOR_PROJECT_ID,
  after: 'pipeline_editor_app_workspace',
  movedBy: 'pipeline_editor_home',
  stateEntry: '.pipeline-editor-home-migration-state',
  stagedEntry: PIPELINE_EDITOR_STAGED_HOME,
  legacySuffix: '.legacy-pipeline-editor',
  isMetadata: (name) => PIPELINE_EDITOR_METADATA.has(name),
};

export const APP_HOME_MOVES: readonly AppHomeMove[] = [
  ADVISOR_HOME_MOVE,
  PIPELINE_EDITOR_HOME_MOVE,
];

export interface AppHomePaths {
  readonly metadataRoot: string;
  readonly home: string;
  readonly stagedHome: string;
  readonly state: string;
}

export function appHomePaths(
  dataRoot: string,
  move: AppHomeMove,
): AppHomePaths {
  const metadataRoot = join(dataRoot, 'app-workspaces', move.projectId);
  return {
    metadataRoot,
    home: join(metadataRoot, 'home'),
    stagedHome: join(metadataRoot, move.stagedEntry),
    state: join(dataRoot, move.stateEntry),
  };
}

export async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return false;
    throw error;
  }
}

export type AcrossDevices = 'copy' | 'refuse';

export async function movePath(
  source: string,
  destination: string,
  acrossDevices: AcrossDevices = 'copy',
): Promise<void> {
  await mkdir(dirname(destination), { recursive: true });
  try {
    await rename(source, destination);
  } catch (error) {
    if (
      !isErrnoException(error) ||
      error.code !== 'EXDEV' ||
      acrossDevices === 'refuse'
    )
      throw error;
    await cp(source, destination, { recursive: true, force: false });
    await rm(source, { recursive: true, force: true });
  }
}

async function removeIfEmpty(path: string): Promise<void> {
  try {
    await rmdir(path);
  } catch (error) {
    const code = isErrnoException(error) ? error.code : undefined;
    if (code !== 'ENOTEMPTY' && code !== 'EEXIST' && code !== 'ENOENT')
      throw error;
  }
}

export interface MergeEntry {
  readonly source: string;
  readonly relative: string;
  readonly isDirectory: boolean;
}

export interface MergeOptions {
  readonly acrossDevices?: AcrossDevices;
  readonly syncDirectory?: (path: string) => Promise<void>;
  readonly inspect?: (entry: MergeEntry) => Promise<'move' | 'merge' | 'keep'>;
}

export async function mergeMissingEntries(
  sourceDir: string,
  destinationDir: string,
  options: MergeOptions = {},
  relativeDir = '',
): Promise<void> {
  await mkdir(destinationDir, { recursive: true });
  const entries = await readdir(sourceDir, { withFileTypes: true });
  for (const entry of entries) {
    const source = join(sourceDir, entry.name);
    const destination = join(destinationDir, entry.name);
    const relative =
      relativeDir === '' ? entry.name : `${relativeDir}/${entry.name}`;
    const isDirectory = entry.isDirectory();
    const choice =
      (await options.inspect?.({ source, relative, isDirectory })) ?? 'move';
    if (choice === 'keep') continue;
    if (choice === 'move' && !(await pathExists(destination))) {
      await movePath(source, destination, options.acrossDevices);
      continue;
    }
    if (!isDirectory) continue;
    if (!(await pathExists(destination)))
      await mkdir(destination, { recursive: true });
    if ((await stat(destination)).isDirectory()) {
      await mergeMissingEntries(source, destination, options, relative);
      await removeIfEmpty(source);
    }
  }
  await options.syncDirectory?.(destinationDir);
  await options.syncDirectory?.(sourceDir);
  await removeIfEmpty(sourceDir);
}

export interface AppHomeMovePorts {
  readonly markStaged: (statePath: string) => Promise<void>;
  readonly syncDirectory: (path: string) => Promise<void>;
  readonly acrossDevices: AcrossDevices;
}

async function moveHomeEntry(
  source: string,
  destination: string,
  move: AppHomeMove,
  ports: AppHomeMovePorts,
): Promise<void> {
  if (!(await pathExists(destination))) {
    await movePath(source, destination, ports.acrossDevices);
    return;
  }
  const [sourceStat, destinationStat] = await Promise.all([
    lstat(source),
    lstat(destination),
  ]);
  if (sourceStat.isDirectory() && destinationStat.isDirectory()) {
    await mergeMissingEntries(source, destination, ports);
    if (!(await pathExists(source))) return;
  }
  const legacy = `${destination}${move.legacySuffix}`;
  let candidate = legacy;
  for (let suffix = 2; await pathExists(candidate); suffix += 1)
    candidate = `${legacy}-${String(suffix)}`;
  await movePath(source, candidate, ports.acrossDevices);
}

export async function moveAppHome(
  dataRoot: string,
  move: AppHomeMove,
  ports: AppHomeMovePorts,
): Promise<void> {
  const { metadataRoot, home, stagedHome, state } = appHomePaths(
    dataRoot,
    move,
  );
  if (!(await pathExists(metadataRoot))) return;
  if (!(await pathExists(state))) {
    if (!(await pathExists(stagedHome)) && (await pathExists(home)))
      await movePath(home, stagedHome, ports.acrossDevices);
    await ports.syncDirectory(metadataRoot);
    await ports.markStaged(state);
  }

  await mkdir(home, { recursive: true });
  if (await pathExists(stagedHome))
    await moveHomeEntry(stagedHome, join(home, 'home'), move, ports);
  for (const entry of await readdir(metadataRoot, { withFileTypes: true })) {
    if (move.isMetadata(entry.name)) continue;
    await moveHomeEntry(
      join(metadataRoot, entry.name),
      join(home, entry.name),
      move,
      ports,
    );
  }
  await ports.syncDirectory(home);
  await ports.syncDirectory(metadataRoot);
}

export async function clearAppHomeMove(
  dataRoot: string,
  move: AppHomeMove,
): Promise<void> {
  await rm(appHomePaths(dataRoot, move).state, {
    recursive: true,
    force: true,
  });
}
