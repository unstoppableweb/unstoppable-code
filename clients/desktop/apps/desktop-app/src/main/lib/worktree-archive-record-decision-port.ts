import type { WorktreeData } from '@canopy/desktop-shared/types';
import { assertDestructiveRowIdentity } from './w5-destructive-recovery';
import {
  markWorkspaceWorktreeRecentlyRemoved,
  removeWorkspaceWorktrees,
  updateWorkspaceWorktree,
} from './workspace-persistence';
import {
  applyArchiveJournalTo,
  removesArchivedWorktree,
} from './worktree-record-decision-apply';
import type {
  ArchiveCleanupTombstoneDecision,
  ArchiveJournalDecision,
  ArchivedWorktreeRowRemovalDecision,
  WorktreeRecordTarget,
} from './worktree-record-decisions';

export function applyArchiveJournalRecord(
  target: WorktreeRecordTarget,
  decision: ArchiveJournalDecision,
): Promise<boolean> {
  return updateWorkspaceWorktree(
    target.workspaceId,
    target.worktreeId,
    (row) => {
      assertDestructiveRowIdentity(row.createdAt);
      return applyArchiveJournalTo(row, decision);
    },
  );
}

export async function applyArchivedWorktreeRowRemoval(
  target: WorktreeRecordTarget,
  decision: ArchivedWorktreeRowRemovalDecision,
): Promise<boolean> {
  const shouldRemove = (row: WorktreeData): boolean =>
    removesArchivedWorktree(row, target.worktreeId);
  const removed = decision.remainingWorktreeOrder
    ? await removeWorkspaceWorktrees(
        target.workspaceId,
        shouldRemove,
        decision.remainingWorktreeOrder,
        decision.expectedRemainingWorktreeOrder,
      )
    : await removeWorkspaceWorktrees(target.workspaceId, shouldRemove);
  return removed.length > 0;
}

export function applyArchiveCleanupTombstone(
  target: WorktreeRecordTarget,
  decision: ArchiveCleanupTombstoneDecision,
): Promise<void> {
  markWorkspaceWorktreeRecentlyRemoved(
    target.workspaceId,
    target.worktreeId,
    decision.createdAt,
  );
  return Promise.resolve();
}
