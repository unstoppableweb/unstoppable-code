import { lstat, readFile, readdir, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import {
  LIFECYCLE_JOURNAL_ENTRY_NAME_PATTERN,
  journalSchema,
} from '@canopy/protocol/remote-control/shell/lifecycle-journal';
import { worktreeNameOf } from '@canopy/protocol/worktree-reference';
import { parseGitWorktreeListPorcelain } from '../git/branch-list';

export interface WorktreeNameGitProbe {
  readonly repositoryPaths: readonly string[];
  readonly reserveBranchNames: boolean;
  readonly runGit: (args: string[], cwd: string) => Promise<string>;
}

export interface WorktreeNameReservationRow {
  readonly displayName: string;
  readonly compatibilitySymlinks?: readonly { readonly path: string }[];
}

export interface WorktreeNameReservationOptions {
  readonly dataRoot: string;
  readonly git?: WorktreeNameGitProbe;
}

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
    const owned = /^\.(.+)\.(?:archive-quarantine|discard-aside-[a-z-]+)$/.exec(
      entry,
    );
    if (owned) names.add(owned[1]);
  }
  const journals = join(options.dataRoot, 'w5', 'destructive-lifecycles');
  for (const entry of await readdirOrEmpty(journals)) {
    if (!LIFECYCLE_JOURNAL_ENTRY_NAME_PATTERN.test(entry)) continue;
    const text = await readFile(join(journals, entry), 'utf8').catch(
      (error: unknown) => {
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
    if (!(await pathExists(repositoryPath))) continue;
    const listing = await git.runGit(
      ['worktree', 'list', '--porcelain'],
      repositoryPath,
    );
    for (const { worktreePath } of parseGitWorktreeListPorcelain(listing))
      for (const root of Array.from(roots)) {
        const inside = relative(root, worktreePath);
        if (!inside || inside.startsWith('..') || isAbsolute(inside)) continue;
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
