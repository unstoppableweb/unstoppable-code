const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export interface GitWorktreeStartCommitPort {
  startCommit?(startPoint: string | null): Promise<string | undefined>;
}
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
export interface GitWorktreeAdded {
  readonly branch: string;
  readonly created: boolean;
  readonly commit?: string;
}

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
