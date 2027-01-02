import {
  estimateGitUntrackedChanges,
  GIT_UNTRACKED_ESTIMATE_MAX_FILES,
  type GitUntrackedEstimate,
} from '@canopy/core-runtime/node/git';

export const MAX_UNTRACKED_FILES = GIT_UNTRACKED_ESTIMATE_MAX_FILES;

export type UntrackedChange = GitUntrackedEstimate;

export async function estimateUntrackedInsertions(
  worktreePath: string,
  files: readonly string[],
): Promise<number[]> {
  return (await estimateUntrackedChanges(worktreePath, files)).map(
    (change) => change.insertions,
  );
}

export function estimateUntrackedChanges(
  worktreePath: string,
  files: readonly string[],
): Promise<UntrackedChange[]> {
  return estimateGitUntrackedChanges(worktreePath, files);
}
