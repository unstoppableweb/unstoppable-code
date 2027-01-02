import type {
  WorkerGitPullConflict,
  WorkerGitPullResult,
  WorkerGitPullStrategy,
} from '@canopy/protocol/canopy-core';
import {
  GIT_BRANCH_HEAD_CHANGED_MESSAGE,
  GitBranchWriteInterrupted,
  GitBranchWriteRefusal,
} from './branch-writes';
import { parseGitBranchName, type GitRefName } from './ref-name';

export interface GitSyncWritePort {
  fetchOrigin(this: void, options: { readonly prune: boolean }): Promise<void>;
  currentBranch(this: void): Promise<string>;
  head(this: void): Promise<string | null>;
  pullFastForward(this: void, branch: GitRefName): Promise<void>;
  pullRebase(this: void, branch: GitRefName): Promise<void>;
  isRebaseInProgress(this: void): Promise<boolean>;
  hasAutostashEntry(this: void): Promise<boolean>;
  hasUnmergedPaths(this: void): Promise<boolean>;
}

export interface GitPullOptions {
  readonly expectedBranch?: string;
  readonly expectedHeadSha?: string;
}

export async function fetchGitOrigin(
  port: GitSyncWritePort,
  prune: boolean,
): Promise<void> {
  await port.fetchOrigin({ prune });
}

export async function classifyGitPullConflict(
  port: GitSyncWritePort,
): Promise<WorkerGitPullConflict | null> {
  if (await port.isRebaseInProgress()) return 'rebase';
  const [autostash, unmerged] = await Promise.all([
    port.hasAutostashEntry(),
    port.hasUnmergedPaths(),
  ]);
  return autostash && unmerged ? 'autostash' : null;
}

export async function pullGitBranch(
  port: GitSyncWritePort,
  branchName: string,
  strategy: WorkerGitPullStrategy,
  options: GitPullOptions = {},
): Promise<WorkerGitPullResult> {
  const branch = parseGitBranchName(branchName);
  if (!branch)
    throw new GitBranchWriteRefusal(
      'invalid-name',
      'The branch name is not a valid branch name.',
    );
  if (
    (options.expectedBranch !== undefined &&
      (await port.currentBranch()) !== options.expectedBranch) ||
    (options.expectedHeadSha !== undefined &&
      (await port.head()) !== options.expectedHeadSha)
  )
    throw new GitBranchWriteRefusal(
      'head-changed',
      GIT_BRANCH_HEAD_CHANGED_MESSAGE,
    );
  if (strategy === 'fast-forward') {
    await port.pullFastForward(branch);
    return { outcome: 'pulled' };
  }
  try {
    await port.pullRebase(branch);
    return { outcome: 'pulled' };
  } catch (error) {
    if (error instanceof GitBranchWriteInterrupted) throw error;
    const conflict = await classifyGitPullConflict(port).catch(
      (readError: unknown): null => {
        if (readError instanceof GitBranchWriteInterrupted) throw readError;
        return null;
      },
    );
    if (conflict === null) throw error;
    return { outcome: 'conflict', conflict };
  }
}
