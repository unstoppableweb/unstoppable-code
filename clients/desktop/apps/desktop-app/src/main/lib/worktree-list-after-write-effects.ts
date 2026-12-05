import { scheduleDesktopStructureChanged } from '../services/desktop-structure-signal';
import { publishSidebarItemGroupsChanged } from './sidebar-item-groups';
import {
  publishWorktreeListWrite,
  type WorktreeMembershipRow,
} from './worktree-lifecycle-signals';

/**
 * Main's effects after a durable worktree list write: the sidebar groups,
 * the desktop structure and the portal's list (CAN-1304). A list write the
 * daemon decided for main runs them here, since main's writer never saw it
 * (CAN-8885).
 */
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
