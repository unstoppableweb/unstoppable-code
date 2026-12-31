import { lstat, readFile, readdir, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import {
  LIFECYCLE_JOURNAL_ENTRY_NAME_PATTERN,
  journalSchema,
} from '@canopy/protocol/remote-control/shell/lifecycle-journal';
import { worktreeNameOf } from '@canopy/protocol/worktree-reference';
import { parseGitWorktreeListPorcelain } from '../git/branch-list';

/*
 * Worktree name reservations (design § Name allocation), moved from
 * desktop-shared (CAN-10304) so the daemon's create skips the names the
 * desktop's does. The host supplies its data root and Git runner.
 */

export interface WorktreeNameGitProbe {
  /** Repositories whose registered worktrees may hold a placement under the checkout root. */
  readonly repositoryPaths: readonly string[];
  /**
   * Also hold every local branch name, for an allocator whose new branch is
   * the name itself: creating it would otherwise check out a retained branch
   * and its commits, or fail on `worktree add -b`.
   */
  readonly reserveBranchNames: boolean;
  /** The host's Git runner, so its executable selection and errors apply. */
  readonly runGit: (args: string[], cwd: string) => Promise<string>;
}

/** The row fields a reservation reads. */
export interface WorktreeNameReservationRow {
  readonly displayName: string;
  readonly compatibilitySymlinks?: readonly { readonly path: string }[];
}

export interface WorktreeNameReservationOptions {
  /** The data root whose lifecycle journals hold names. */
  readonly dataRoot: string;
  readonly git?: WorktreeNameGitProbe;
}

/**
 * The names every worktree allocator must skip: listed rows, their
 * compatibility links, occupied or Git-registered checkout placements and
 * unfinished archive or delete journals. Archived containers and owned
 * storage do not hold names, since a new row never shares their UUID keys.
 */
export async function collectReservedWorktreeNames(
  workspaceId: string,
  checkoutRoot: string,
  rows: readonly WorktreeNameReservationRow[],
  options: WorktreeNameReservationOptions,
): Promise<Set<string>> {
  const names = await collectExternalWorktreeNameReservations(
    workspaceId,
    checkoutRoot,
    options,
  );
  for (const name of Array.from(reservedNamesOfRows(rows, checkoutRoot)))
    names.add(name);
  return names;
}

/** Synchronous, so a decision callback can apply it to its authoritative rows. */
export function reservedNamesOfRows(
  rows: readonly WorktreeNameReservationRow[],
  checkoutRoot: string,
): Set<string> {
  const names = new Set<string>();
  for (const row of rows) {
    names.add(worktreeNameOf(row));
    for (const link of row.compatibilitySymlinks ?? [])
      if (dirname(link.path) === checkoutRoot) names.add(basename(link.path));
  }
  return names;
}

/** Reservations outside the row list. A read error other than absence refuses. */
export async function collectExternalWorktreeNameReservations(
  workspaceId: string,
  checkoutRoot: string,
  options: WorktreeNameReservationOptions,
): Promise<Set<string>> {
  const names = options.git
    ? await collectGitWorktreeNameReservations(checkoutRoot, options.git)
    : new Set<string>();
  for (const entry of await readdirOrEmpty(checkoutRoot)) {
    names.add(entry);
    // CAN-5334 Q7: a checkout quarantine, or a target an interrupted discard
    // moved aside, still belongs to its worktree.
    const owned = /^\.(.+)\.(?:archive-quarantine|discard-aside-[a-z-]+)$/.exec(
      entry,
    );
    if (owned) names.add(owned[1]);
  }
  // CAN-5334 Q7: a resumed journal acts on its captured checkout name, so a
  // new worktree must not take that name while the journal is unfinished.
  const journals = join(options.dataRoot, 'w5', 'destructive-lifecycles');
  for (const entry of await readdirOrEmpty(journals)) {
    if (!LIFECYCLE_JOURNAL_ENTRY_NAME_PATTERN.test(entry)) continue;
    const text = await readFile(join(journals, entry), 'utf8').catch(
      (error: unknown) => {
        // A journal removed since the listing no longer holds its name.
        if (isAbsent(error)) return undefined;
        throw error;
      },
    );
    if (text === undefined) continue;
    const parsed = journalSchema.safeParse(parseJson(text));
    if (!parsed.success) continue;
    const record = parsed.data;
    if (
      record.workspaceId !== workspaceId ||
      record.worktreeId === undefined ||
      (record.state === 'completed' && !record.cleanupRequired)
    )
      continue;
    names.add(record.worktreeId);
    if (record.capturedKeys) names.add(record.capturedKeys.checkoutName);
  }
  return names;
}

/** A registration whose directory is gone still makes `worktree add` refuse its path. */
async function collectGitWorktreeNameReservations(
  checkoutRoot: string,
  git: WorktreeNameGitProbe,
): Promise<Set<string>> {
  const names = new Set<string>();
  const roots = new Set([
    checkoutRoot,
    await realpath(checkoutRoot).catch(() => checkoutRoot),
  ]);
  for (const repositoryPath of git.repositoryPaths) {
    // A missing repository has no registrations, and creation reports its own
    // error for it; probing would replace that error with a spawn failure.
    if (!(await pathExists(repositoryPath))) continue;
    const listing = await git.runGit(
      ['worktree', 'list', '--porcelain'],
      repositoryPath,
    );
    for (const { worktreePath } of parseGitWorktreeListPorcelain(listing))
      for (const root of Array.from(roots)) {
        const inside = relative(root, worktreePath);
        if (!inside || inside.startsWith('..') || isAbsolute(inside)) continue;
        // A multi-repo child checkout sits below its worktree's placement.
        names.add(inside.split(sep)[0]);
      }
    if (!git.reserveBranchNames) continue;
    const branches = await git.runGit(
      ['for-each-ref', '--format=%(refname:lstrip=2)', 'refs/heads/'],
      repositoryPath,
    );
    for (const branch of branches.split('\n')) if (branch) names.add(branch);
  }
  return names;
}

function isAbsent(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ENOENT'
  );
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (isAbsent(error)) return false;
    throw error;
  }
}

async function readdirOrEmpty(path: string): Promise<string[]> {
  try {
    return await readdir(path);
  } catch (error) {
    if (isAbsent(error)) return [];
    throw error;
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
