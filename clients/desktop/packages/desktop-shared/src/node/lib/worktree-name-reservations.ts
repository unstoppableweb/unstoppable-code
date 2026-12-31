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

/*
 * The desktop's binding of core-runtime's name reservations (moved there in
 * CAN-10304 so the daemon shares them): this host's data root and, unless
 * the caller passes its own, this host's Git runner.
 */

export interface WorktreeNameGitProbe extends Omit<
  CoreWorktreeNameGitProbe,
  'runGit'
> {
  /** The host's Git runner, so its executable selection and errors apply. */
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

/** The names every worktree allocator must skip (design § Name allocation). */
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

/** Synchronous, so a decision callback can apply it to its authoritative rows. */
export function reservedNamesOfRows(
  rows: readonly WorktreeData[],
  checkoutRoot: string,
): Set<string> {
  return coreReservedNamesOfRows(rows, checkoutRoot);
}

/** Reservations outside the row list. A read error other than absence refuses. */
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
