import type {
  BaseBranchPickerWorktree,
  BaseBranchTarget,
} from '@canopy/ui-app';
import type { RemoteControlWorktreeEntity } from './remote-control-types';

export const DEFAULT_BASE_TARGET: BaseBranchTarget = { kind: 'default' };

/**
 * Worktree base rows named by branch. A label is shown under the branch only
 * when another worktree shares that branch name, to tell the two apart.
 */
export function baseBranchWorktreeRows(
  worktrees: ReadonlyArray<
    Pick<RemoteControlWorktreeEntity, 'localId' | 'branch' | 'label'>
  >,
): BaseBranchPickerWorktree[] {
  const branchCounts = new Map<string, number>();
  for (const worktree of worktrees) {
    branchCounts.set(
      worktree.branch,
      (branchCounts.get(worktree.branch) ?? 0) + 1,
    );
  }
  return worktrees.map((worktree) => {
    const duplicated = (branchCounts.get(worktree.branch) ?? 0) > 1;
    return {
      id: worktree.localId,
      branchName: worktree.branch,
      ...(duplicated && worktree.label && worktree.label !== worktree.branch
        ? { description: worktree.label }
        : {}),
    };
  });
}
