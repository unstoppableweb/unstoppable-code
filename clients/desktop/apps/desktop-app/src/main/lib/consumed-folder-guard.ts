import { lstat, readdir, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { renameWithRetry } from './atomic-file';
import { isCanopyRootEdit } from './canopy-root-edits';
import {
  CombineRefusedError,
  FOLDER_KEPT,
  type CombineAction,
  type CombineOutcome,
  type CombineRefusalReason,
} from './combine-refusal';
import { isMissingFileError } from './fs-utils';
import {
  bestEffortPruneWorktrees,
  gitStoppedBeforeRemoval,
  isLockedWorktree,
  isMissingPath,
  isRegisteredWorktreePath,
  listUncommittedPaths,
  removeWorktree,
  type UncommittedPath,
} from './git';
import { logMainProcessWarn } from './main-process-logging';
import {
  listEditedInstructions,
  ROOT_INSTRUCTION_NAMES,
} from './plain-root-instructions';
import { WorktreeProcessCleanupError } from './worktree-process-cleanup';

export interface ConsumedFolder {
  action: CombineAction;
  path: string;
  repoPath?: string;
  isRoot: boolean;
  workspaceId?: string;
  workspaceName?: string;
  leaving?: readonly string[];
  keepIgnored?: boolean;
  isSetAside?: boolean;
}

interface UserContent {
  reason: CombineRefusalReason;
  found: string;
  remedy: string;
}

const PLAIN_ROOT_ENTRIES = new Set<string>([
  ...ROOT_INSTRUCTION_NAMES,
  'repos',
]);
const LISTED_NAMES = 3;

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function readFolderNames(folder: string): Promise<string[]> {
  try {
    const entries = await readdir(folder, { withFileTypes: true });
    return entries
      .filter((entry) => !(entry.name === '.DS_Store' && entry.isFile()))
      .map((entry) => entry.name);
  } catch (error) {
    if (isMissingFileError(error)) return [];
    throw error;
  }
}

export async function isPlainRoot(
  repoPath: string,
  path: string,
): Promise<boolean> {
  if ((await isMissingPath(path)) || !(await isMissingPath(join(path, '.git'))))
    return false;
  return !(await isRegisteredWorktreePath(repoPath, path).catch(() => true));
}

export function quoted(names: readonly string[]): string {
  const listed = names.slice(0, LISTED_NAMES).map((name) => `"${name}"`);
  const more = names.length - listed.length;
  return `${listed.join(', ')}${more > 0 ? ` and ${more} more` : ''}`;
}

async function findLeftIn(
  folder: string,
  expected: (name: string) => boolean,
): Promise<UserContent | null> {
  let names: string[];
  try {
    names = await readFolderNames(folder);
  } catch (error) {
    logMainProcessWarn("[combine] Couldn't read a worktree folder", {
      reason: reasonOf(error),
    });
    return {
      reason: 'check-failed',
      found: `the folder "${folder}" couldn't be read`,
      remedy: 'Check its permissions, then try again.',
    };
  }
  const left = names.filter((name) => !expected(name));
  if (left.length === 0) return null;
  return {
    reason: 'files-left',
    found: `the folder "${folder}" still has ${quoted(left)}`,
    remedy: 'Move or delete what is there, then try again.',
  };
}

async function isNobodysWork(
  folder: ConsumedFolder,
  change: UncommittedPath,
): Promise<boolean> {
  if (change.path === '.DS_Store' && ['??', '!!'].includes(change.state))
    return lstat(join(folder.path, change.path)).then(
      (stats) => stats.isFile(),
      () => false,
    );
  const { path, repoPath, workspaceId } = folder;
  return (
    folder.isRoot &&
    repoPath !== undefined &&
    workspaceId !== undefined &&
    isCanopyRootEdit({ path, repoPath, workspaceId }, change)
  );
}

async function findUncommitted(
  folder: ConsumedFolder,
): Promise<UserContent | null> {
  const changed: string[] = [];
  try {
    for (const change of await listUncommittedPaths(folder.path, {
      ...(folder.isRoot ? { exceptFolder: 'repos' } : {}),
      withIgnored: folder.keepIgnored,
      skipSubmodules: folder.isSetAside,
    }))
      if (!(await isNobodysWork(folder, change))) changed.push(change.path);
  } catch (error) {
    logMainProcessWarn("[combine] Git couldn't check a worktree folder", {
      reason: reasonOf(error),
    });
    return {
      reason: 'check-failed',
      found: `Git couldn't check the folder "${folder.path}" for uncommitted changes`,
      remedy: 'Make sure Git works in that folder, then try again.',
    };
  }
  if (changed.length === 0) return null;
  return {
    reason: 'uncommitted-changes',
    found: `the folder "${folder.path}" has uncommitted changes in ${quoted(changed)}`,
    remedy: 'Commit, move or discard them, then try again.',
  };
}

function editedInstructions(
  folder: ConsumedFolder,
  edited: readonly string[],
): UserContent | null {
  if (edited.length === 0) return null;
  return {
    reason: 'files-left',
    found: `the folder "${folder.path}" has instructions in ${quoted(edited)} that may be yours`,
    remedy: `Move ${quoted(edited)} out of the folder, then try again.`,
  };
}

async function findUserContent(
  folder: ConsumedFolder,
): Promise<UserContent | null> {
  if (await isMissingPath(folder.path)) return null;
  if (folder.isRoot) {
    const repos = join(folder.path, 'repos');
    const leaving = new Set(folder.leaving?.map((path) => resolve(path)));
    const left = await findLeftIn(repos, (name) =>
      leaving.has(resolve(repos, name)),
    );
    if (left) return left;
  }
  if (!folder.repoPath)
    return findLeftIn(folder.path, (name) => PLAIN_ROOT_ENTRIES.has(name));
  if (await isLockedWorktree(folder.path))
    return {
      reason: 'locked',
      found: `the folder "${folder.path}" is locked in Git`,
      remedy: 'Unlock it with "git worktree unlock", then try again.',
    };
  return findUncommitted(folder);
}

export async function assertNothingToLose(
  folder: ConsumedFolder,
  outcome: CombineOutcome,
): Promise<void> {
  let content = await findUserContent(folder);
  if (!content && !folder.repoPath)
    content = editedInstructions(
      folder,
      await listEditedInstructions(folder.path, folder),
    );
  if (content)
    throw new CombineRefusedError(
      content.reason,
      `Couldn't ${folder.action} because ${content.found}. ${outcome} ${content.remedy}`,
      outcome,
    );
}

function folderKept(
  folder: ConsumedFolder,
  failure: unknown,
): CombineRefusedError {
  const { action, path } = folder;
  if (
    failure instanceof WorktreeProcessCleanupError &&
    failure.code === 'WORKTREE_WRITER_INSPECTION_INCOMPLETE'
  )
    return new CombineRefusedError(
      'check-failed',
      `Couldn't ${action} because the check for processes still using the folder "${path}" didn't finish: ${failure.message} ${FOLDER_KEPT} Try again.`,
      FOLDER_KEPT,
    );
  return new CombineRefusedError(
    'in-use',
    `Couldn't ${action} because the folder "${path}" may still be in use: ${reasonOf(failure)} ${FOLDER_KEPT} Stop anything running in it, then try again.`,
    FOLDER_KEPT,
  );
}

export async function moveConsumedFolder(
  folder: ConsumedFolder,
  to: string,
): Promise<void> {
  const { path, repoPath } = folder;
  const check = (): Promise<void> => assertNothingToLose(folder, FOLDER_KEPT);
  try {
    if (repoPath) await removeWorktree(repoPath, path, check, to);
    else {
      await check();
      await renameWithRetry(path, to);
    }
  } catch (error) {
    if (!(await isMissingPath(to)) && (await isMissingPath(path))) {
      logMainProcessWarn(
        '[combine] A worktree folder was moved with an error',
        {
          reason: reasonOf(error),
        },
      );
      return;
    }
    throw error instanceof CombineRefusedError
      ? error
      : folderKept(folder, error);
  }
}

async function removalStopped(
  folder: ConsumedFolder,
  namesBefore: readonly string[],
): Promise<CombineRefusedError> {
  const names = new Set(await readFolderNames(folder.path).catch(() => []));
  const partGone =
    namesBefore.some((name) => !names.has(name)) ||
    (folder.repoPath !== undefined &&
      !(await isRegisteredWorktreePath(folder.repoPath, folder.path).catch(
        () => true,
      )));
  return new CombineRefusedError(
    'removal-stopped',
    `Couldn't ${folder.action} because removing the folder "${folder.path}" stopped partway. Part of it ${partGone ? 'was' : 'may have been'} removed${folder.repoPath ? ', and files that Git ignores there, such as .env, may be gone' : ''}. Check that folder before you try again.`,
  );
}

export async function removeConsumedFolder(
  folder: ConsumedFolder,
): Promise<void> {
  const { path, repoPath } = folder;
  let namesBefore: string[] | undefined;
  const check = async (): Promise<void> => {
    await assertNothingToLose(folder, FOLDER_KEPT);
    namesBefore ??= await readFolderNames(path).catch(() => []);
  };
  const stopped = (cause: unknown): Promise<CombineRefusedError> => {
    logMainProcessWarn('[combine] Removing a worktree folder stopped partway', {
      reason: reasonOf(cause),
    });
    return removalStopped(folder, namesBefore ?? []);
  };

  if (repoPath) {
    let failure: unknown;
    try {
      await removeWorktree(repoPath, path, check);
      return;
    } catch (error) {
      failure = error;
    }
    if (failure instanceof CombineRefusedError) throw failure;
    if (!(await isMissingPath(path))) {
      if (!namesBefore) throw folderKept(folder, failure);
      try {
        await check();
      } catch (refusal) {
        if (gitStoppedBeforeRemoval(failure)) throw refusal;
        throw await stopped(failure);
      }
    }
  } else {
    await check();
  }
  try {
    await rm(path, { recursive: true, force: true });
  } catch (error) {
    throw await stopped(error);
  }
  if (repoPath) bestEffortPruneWorktrees(repoPath, 'combined worktree cleanup');
}
