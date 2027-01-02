import {
  collectExternalWorktreeNameReservations as collectCoreExternalReservations,
  collectReservedWorktreeNames as collectCoreReservedNames,
  reservedNamesOfRows as coreReservedNamesOfRows,
  type WorktreeNameGitProbe as CoreWorktreeNameGitProbe,
  type WorktreeNameReservationOptions,
} from '@canopy/core-runtime/node/worktree/worktree-name-reservations';
import type { WorktreeData } from '../../types';
import { getCanopyDataDir } from '../../canopy-paths';
import { runGit } from './worktree-cli-reads';

export interface WorktreeNameGitProbe extends Omit<
  CoreWorktreeNameGitProbe,
  'runGit'
> {
  readonly runGit?: CoreWorktreeNameGitProbe['runGit'];
}

function options(
  git: WorktreeNameGitProbe | undefined,
): WorktreeNameReservationOptions {
  return {
    dataRoot: getCanopyDataDir(),
    ...(git && { git: { ...git, runGit: git.runGit ?? runGit } }),
  };
}

export function collectReservedWorktreeNames(
  workspaceId: string,
  checkoutRoot: string,
  rows: readonly WorktreeData[],
  git?: WorktreeNameGitProbe,
): Promise<Set<string>> {
  return collectCoreReservedNames(
    workspaceId,
    checkoutRoot,
    rows,
    options(git),
  );
}

export function reservedNamesOfRows(
  rows: readonly WorktreeData[],
  checkoutRoot: string,
): Set<string> {
  return coreReservedNamesOfRows(rows, checkoutRoot);
}

export function collectExternalWorktreeNameReservations(
  workspaceId: string,
  checkoutRoot: string,
  git?: WorktreeNameGitProbe,
): Promise<Set<string>> {
  return collectCoreExternalReservations(
    workspaceId,
    checkoutRoot,
    options(git),
  );
}
