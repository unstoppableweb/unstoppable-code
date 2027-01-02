import type { DiffStats } from '@canopy/desktop-shared/types';

interface DeleteConfirmationBypassParams {
  isDone: boolean;
  hasActiveSession?: boolean;
  isArchiveInProgress?: boolean;
  isPendingGitSetup: boolean;
  isRunningSetup: boolean;
  isTearingDown: boolean;
  stats?: DiffStats;
  hasUncommittedChanges?: boolean;
  hasCommitsAhead?: boolean;
  hasUnpushedCommits?: boolean;
}

export type DeleteAction = 'delete' | 'confirm' | 'disabled';

export function shouldBypassDeleteConfirmation({
  isDone,
  isPendingGitSetup,
  isRunningSetup,
  isTearingDown,
  stats,
  hasUncommittedChanges,
  hasCommitsAhead,
  hasUnpushedCommits,
}: DeleteConfirmationBypassParams): boolean {
  if (isDone) {
    return true;
  }

  if (isPendingGitSetup || isRunningSetup || isTearingDown || !stats) {
    return false;
  }

  const hasLineChanges = stats.insertions + stats.deletions > 0;
  return (
    !hasLineChanges &&
    hasUncommittedChanges === false &&
    hasCommitsAhead === false &&
    hasUnpushedCommits === false
  );
}

export function getDeleteAction(
  params: DeleteConfirmationBypassParams,
): DeleteAction {
  if (params.hasActiveSession === true || params.isArchiveInProgress === true) {
    return 'disabled';
  }

  return shouldBypassDeleteConfirmation(params) ? 'delete' : 'confirm';
}

interface ShowStandaloneDeleteParams {
  isDone: boolean;
  isPendingGitSetup: boolean;
  isRunningSetup: boolean;
  isTearingDown: boolean;
  stats?: DiffStats;
  hasUncommittedChanges?: boolean;
  hasCommitsAhead?: boolean;
  hasUnpushedCommits?: boolean;
  isFreshWorktree?: boolean;
}

export function canShowStandaloneDeleteButton({
  isDone,
  isPendingGitSetup,
  isRunningSetup,
  isTearingDown,
  stats,
  hasUncommittedChanges,
  hasCommitsAhead,
  hasUnpushedCommits,
  isFreshWorktree = false,
}: ShowStandaloneDeleteParams): boolean {
  if (isDone) {
    return false;
  }

  if (isPendingGitSetup || isRunningSetup || isTearingDown) {
    return false;
  }

  if (hasUncommittedChanges === true) {
    return false;
  }

  if (hasCommitsAhead === true || hasUnpushedCommits === true) {
    return false;
  }

  if (stats === undefined) {
    return isFreshWorktree;
  }

  return stats.insertions + stats.deletions === 0;
}

const FRESH_WORKTREE_WINDOW_MS = 30_000;

export function isWorktreeFresh(
  createdAt: string,
  nowMs: number = Date.now(),
): boolean {
  const createdAtMs = Date.parse(createdAt);
  if (Number.isNaN(createdAtMs)) {
    return false;
  }
  return nowMs - createdAtMs < FRESH_WORKTREE_WINDOW_MS;
}
