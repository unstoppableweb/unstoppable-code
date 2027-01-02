import type { WorktreeData } from '@canopy/desktop-shared/types';
import { updateWorkspaceWorktrees } from './workspace-persistence';
import {
  applyArchiveRestoreRecordTo,
  applyArchiveRestoreRemovalTo,
} from './worktree-record-decision-apply';
import type {
  ArchiveRestoreRecordDecided,
  ArchiveRestoreRecordDecision,
  ArchiveRestoreRecordOutcome,
  ArchiveRestoreRemovalDecision,
  ArchiveRestoreRemovalOutcome,
} from './worktree-record-decisions';

class IdentityChanged extends Error {}

export async function applyArchiveRestoreRecordDecision(
  workspaceId: string,
  decision: ArchiveRestoreRecordDecision,
): Promise<ArchiveRestoreRecordOutcome> {
  const pass: { decided?: ArchiveRestoreRecordDecided; read: WorktreeData[] } =
    { read: [] };
  try {
    const worktrees = await updateWorkspaceWorktrees(
      workspaceId,
      (current) => {
        const next = applyArchiveRestoreRecordTo(current, decision);
        pass.decided = next.decided;
        pass.read = current;
        if (next.decided.status === 'identity-changed')
          throw new IdentityChanged();
        return next.worktrees;
      },
      { requireAuthoritativeRead: true },
    );
    return { decided: pass.decided, worktrees };
  } catch (error) {
    if (error instanceof IdentityChanged)
      return { decided: pass.decided, worktrees: pass.read };
    throw error;
  }
}

export async function applyArchiveRestoreRemovalDecision(
  workspaceId: string,
  decision: ArchiveRestoreRemovalDecision,
): Promise<ArchiveRestoreRemovalOutcome> {
  const pass = { removed: false };
  await updateWorkspaceWorktrees(workspaceId, (current) => {
    const next = applyArchiveRestoreRemovalTo(current, decision);
    pass.removed = next.removed;
    return next.worktrees;
  });
  return { status: pass.removed ? 'removed' : 'not-found' };
}
