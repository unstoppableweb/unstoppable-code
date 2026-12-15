import {
  capturedWorktreeIdForCheckoutName,
  worktreeCheckoutNameOfRow,
} from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import { isSavedReferenceOfWorktreeRow } from '@canopy/desktop-shared/lib/worktree-saved-references';
import { relative, sep } from 'node:path';
import { isWorktreeCheckoutRootDir } from '@canopy/core-runtime/node/workspace/worktree-checkout-location';
import {
  assertWorkingDirectoryAvailable,
  withWorkingDirectoryReadCheck,
} from '@canopy/desktop-shared/node/lib/working-directory';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import {
  readThroughDesktopW5Cache,
  w5WorkspaceFileRequest,
} from '../canopy-runtime/w5-read-cache-server';
import { getDataDir } from './paths';
import {
  resolveWorktreeCwd,
  resolveWorktreeTargetIds,
} from './resolve-worktree';
import { readWorkspaceWorktreesUnlocked } from './workspace-persistence';
import { isCoworkWorkspace } from './workspace-registry';
import { isWorkspaceTargetRemovalPending } from './workspace-target-exclusion';
import { guardBotEntry } from '../bots/bot-entry-guard';

/**
 * The list names the worktree as a settled row. Never throws, so a served
 * failure is a refusal the cache read confirms against today's read.
 */
async function isListedWorktree(
  projectId: string,
  worktreeId: string,
): Promise<boolean> {
  try {
    const list = await readWorkspaceWorktreesUnlocked(projectId);
    if (
      list.authority !== 'ok' &&
      list.authority !== 'partial' &&
      list.authority !== 'absent'
    )
      return false;
    const row = list.worktrees.find((entry) =>
      isSavedReferenceOfWorktreeRow(entry, worktreeId),
    );
    return !!row && row.setupPhase !== 'git-pending';
  } catch {
    return false;
  }
}

/** Observation membership admission, before health checks probe the folder. */
export async function isWorktreeObservationTarget(
  projectId: string,
  worktreeId: string,
): Promise<boolean> {
  const target = resolveWorktreeTargetIds(projectId, worktreeId);
  if (!target) return false;
  const retiring = (): boolean =>
    isWorkspaceTargetRemovalPending(target.projectId, target.worktreeId);
  if (retiring()) return false;
  try {
    if (
      !isBotProjectId(target.projectId) &&
      !isCoworkWorkspace(target.projectId) &&
      !(await readThroughDesktopW5Cache(
        w5WorkspaceFileRequest('worktrees', target.projectId),
        () => isListedWorktree(target.projectId, target.worktreeId),
        // A served refusal reads again: another origin's new row may not
        // have reached the cache yet, and today's read would admit it.
        { acceptServed: (listed) => listed },
      ))
    )
      return false;
    return !retiring();
  } catch {
    return false;
  }
}

/** Re-probe observation targets and folders; never cache absence or retirement. */
export async function isWorktreeReadAvailable(
  projectId: string,
  worktreeId: string,
  cwd?: string,
): Promise<boolean> {
  if (!(await isWorktreeObservationTarget(projectId, worktreeId))) return false;
  try {
    const observed = resolveWorktreeTargetIds(projectId, worktreeId);
    if (!observed) return false;
    await guardBotEntry(observed.projectId, cwd ? [cwd] : []);
    await assertWorkingDirectoryAvailable(
      cwd ?? resolveWorktreeCwd(projectId, worktreeId),
    );
    const target = resolveWorktreeTargetIds(projectId, worktreeId);
    return (
      !!target &&
      !isWorkspaceTargetRemovalPending(target.projectId, target.worktreeId)
    );
  } catch {
    return false;
  }
}

/**
 * The worktree whose checkout folder is `checkoutName`. The folder is named
 * after the display name, so it is not an ID: the captured keys of a worktree
 * being created or cleaned up, then the one listed row with that name. A name
 * that matches neither resolves to itself, as a legacy row's folder does.
 */
async function worktreeIdForCheckoutName(
  projectId: string,
  checkoutName: string,
): Promise<string> {
  const captured = capturedWorktreeIdForCheckoutName(projectId, checkoutName);
  if (captured !== undefined) return captured;
  return readThroughDesktopW5Cache(
    w5WorkspaceFileRequest('worktrees', projectId),
    () => listedWorktreeIdForCheckoutName(projectId, checkoutName),
    // No listed match reads again, as a served refusal does above.
    { acceptServed: (worktreeId) => worktreeId !== checkoutName },
  );
}

async function listedWorktreeIdForCheckoutName(
  projectId: string,
  checkoutName: string,
): Promise<string> {
  try {
    const rows = (
      await readWorkspaceWorktreesUnlocked(projectId)
    ).worktrees.filter(
      (row) => worktreeCheckoutNameOfRow(row) === checkoutName,
    );
    const [row] = rows;
    if (rows.length === 1 && row) return row.uuid;
  } catch {
    // The availability check that follows refuses an unreadable list.
  }
  return checkoutName;
}

/** Path-only background reads retain retirement admission across their awaits. */
export async function withGitReadPath<T>(
  cwd: string,
  unavailable: T,
  read: () => Promise<T>,
): Promise<T> {
  const parts = relative(getDataDir(), cwd).split(sep);
  if (
    parts[0] === 'workspaces' &&
    // Either checkout root: admission applies wherever the checkout lives.
    isWorktreeCheckoutRootDir(parts[2]) &&
    parts[1] &&
    parts[3]
  ) {
    const worktreeId = await worktreeIdForCheckoutName(parts[1], parts[3]);
    if (!(await isWorktreeReadAvailable(parts[1], worktreeId, cwd)))
      return unavailable;
    return withWorktreeGitRead(parts[1], worktreeId, unavailable, read);
  }
  try {
    await assertWorkingDirectoryAvailable(cwd);
  } catch {
    return unavailable;
  }
  return read();
}

/** Carries retirement checks through awaited and detached Git launches. */
export async function withWorktreeGitRead<T>(
  projectId: string,
  worktreeId: string,
  unavailable: T,
  read: () => Promise<T>,
): Promise<T> {
  if (!(await isWorktreeReadAvailable(projectId, worktreeId)))
    return unavailable;
  const target = resolveWorktreeTargetIds(projectId, worktreeId);
  if (!target) return unavailable;
  return withWorkingDirectoryReadCheck(
    () => !isWorkspaceTargetRemovalPending(target.projectId, target.worktreeId),
    read,
  );
}
