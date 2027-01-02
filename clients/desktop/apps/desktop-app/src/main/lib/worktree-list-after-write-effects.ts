import { scheduleDesktopStructureChanged } from '../services/desktop-structure-signal';
import { publishSidebarItemGroupsChanged } from './sidebar-item-groups';
import {
  publishWorktreeListWrite,
  type WorktreeMembershipRow,
} from './worktree-lifecycle-signals';

export async function runWorktreeListAfterWriteEffects(
  workspaceId: string,
  previous: readonly WorktreeMembershipRow[],
  next: readonly WorktreeMembershipRow[],
  afterWrite?: () => Promise<void>,
): Promise<void> {
  try {
    await afterWrite?.();
    publishSidebarItemGroupsChanged(workspaceId);
  } finally {
    scheduleDesktopStructureChanged(
      'structural.workspace-persistence.worktrees',
    );
    publishWorktreeListWrite(previous, next);
  }
}
