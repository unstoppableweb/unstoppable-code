/** Host facts and effects for the legacy worktree-add policy. */
export interface GitWorktreeAddPort {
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
  await port.add(
    resolved,
    defaultBranch ? `refs/remotes/origin/${defaultBranch}` : null,
    true,
  );
  return { branch: resolved, created: true };
}
