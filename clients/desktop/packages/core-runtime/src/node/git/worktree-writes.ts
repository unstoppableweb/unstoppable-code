/** A full Git object id. */
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** Reads the commit a `-b` add will make its branch at (CAN-10710). */
export interface GitWorktreeStartCommitPort {
  /**
   * The commit `startPoint` names, or the repository's HEAD for `null`;
   * undefined when the host can't tell. Read before the add.
   */
  startCommit?(startPoint: string | null): Promise<string | undefined>;
}
/** Host facts and effects for the legacy worktree-add policy. */
export interface GitWorktreeAddPort extends GitWorktreeStartCommitPort {
  fetch(): Promise<void>;
  defaultBranch(): Promise<string | null>;
  localBranchExists(branch: string): Promise<boolean>;
  availableBranchName(branch: string): Promise<string>;
  add(
    branch: string,
    startPoint: string | null,
    create: boolean,
  ): Promise<void>;
}
/** The branch an add checked out, and whether the add made it (CAN-10536). */
export interface GitWorktreeAdded {
  readonly branch: string;
  readonly created: boolean;
  /**
   * CAN-10710: with `created`, the commit the add made the branch at, read
   * from its start point just before the add. Absent when the host could not
   * read it, so a cancel keeps the branch.
   */
  readonly commit?: string;
}

/**
 * The commit a `-b` add starts its branch at, read before the add. A failed
 * or odd read is no commit, never a failed add: a cancel then keeps the
 * branch. A start point that moves before the add leaves the branch at
 * another commit, which the cancel's compare-and-delete keeps too.
 */
export async function readGitWorktreeStartCommit(
  port: GitWorktreeStartCommitPort,
  startPoint: string | null,
): Promise<string | undefined> {
  try {
    const commit = await port.startCommit?.(startPoint);
    return commit !== undefined && OBJECT_ID.test(commit) ? commit : undefined;
  } catch {
    return undefined;
  }
}

/** `created: true` with the commit, when one was read. */
export function madeGitWorktreeBranch(
  branch: string,
  commit: string | undefined,
): GitWorktreeAdded {
  return { branch, created: true, ...(commit !== undefined && { commit }) };
}

export async function addGitWorktree(
  port: GitWorktreeAddPort,
  branch: string,
): Promise<GitWorktreeAdded> {
  const [, defaultBranch] = await Promise.all([
    port.fetch(),
    port.defaultBranch(),
  ]);
  // A local branch of this name, even one that appeared after the caller
  // checked, is checked out, not made: the add reports it as not created.
  if (await port.localBranchExists(branch)) {
    await port.add(branch, null, false);
    return { branch, created: false };
  }
  const resolved = await port.availableBranchName(branch);
  const startPoint = defaultBranch
    ? `refs/remotes/origin/${defaultBranch}`
    : null;
  const commit = await readGitWorktreeStartCommit(port, startPoint);
  await port.add(resolved, startPoint, true);
  return madeGitWorktreeBranch(resolved, commit);
}
