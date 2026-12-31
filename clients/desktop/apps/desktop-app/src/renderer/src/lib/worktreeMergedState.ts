import type { WorktreePrStatus } from '@canopy/desktop-shared/types/github';

export function hasMergedPr(
  status: WorktreePrStatus | null | undefined,
): boolean {
  if (!status) return false;
  const reposWithPrs = status.repos.filter((repo) => repo.status !== null);
  return (
    reposWithPrs.length > 0 &&
    reposWithPrs.every((repo) => repo.status?.state === 'merged')
  );
}

export function shouldShowWorktreeMergedState(
  worktreeStatus: 'active' | 'done' | undefined,
  prStatus: WorktreePrStatus | null | undefined,
): boolean {
  return worktreeStatus === 'done' && hasMergedPr(prStatus);
}
