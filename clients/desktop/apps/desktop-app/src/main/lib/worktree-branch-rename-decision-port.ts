import type { WorktreeData } from '@canopy/desktop-shared/types';
import { updateWorkspaceWorktree } from './workspace-persistence';
import { applyWorktreeBranchRename } from './worktree-record-decision-apply';
import type {
  WorktreeBranchRenameDecision,
  WorktreeRecordOutcome,
  WorktreeRecordTarget,
} from './worktree-record-decisions';

export async function applyWorktreeBranchRenameDecision(
  target: WorktreeRecordTarget,
  decision: WorktreeBranchRenameDecision,
): Promise<WorktreeRecordOutcome> {
  const pass: { worktree: WorktreeData | null; changed: boolean } = {
    worktree: null,
    changed: false,
  };
  const found = await updateWorkspaceWorktree(
    target.workspaceId,
    target.worktreeId,
    (current) => {
      const next = applyWorktreeBranchRename(current, decision);
      pass.worktree = next;
      pass.changed = next !== current;
      return next;
    },
  );
  if (!found) return { status: 'not-found', worktree: null };
  return {
    status: pass.changed ? 'recorded' : 'unchanged',
    worktree: pass.worktree,
  };
}
