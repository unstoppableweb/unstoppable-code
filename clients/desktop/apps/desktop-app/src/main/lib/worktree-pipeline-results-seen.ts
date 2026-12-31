import type { WorktreeData } from '@canopy/desktop-shared/types';
import { pipelineExecutionIds as executionIds } from './worktree-record-decision-apply';

export interface WorktreePipelineResultsSeenChange {
  source: 'sidebar_save';
  seen: readonly string[];
  unseen: readonly string[];
}

export function diffWorktreePipelineResultsSeen(
  current: WorktreeData | undefined,
  incoming: WorktreeData,
): WorktreePipelineResultsSeenChange {
  const before = executionIds(current?.seenPipelineExecutionIds);
  const after = executionIds(incoming.seenPipelineExecutionIds);
  const beforeSet = new Set(before);
  const afterSet = new Set(after);
  return {
    source: 'sidebar_save',
    seen: after.filter((id) => !beforeSet.has(id)),
    unseen: before.filter((id) => !afterSet.has(id)),
  };
}

export { markWorktreePipelineResultsSeen } from './worktree-record-decision-apply';
