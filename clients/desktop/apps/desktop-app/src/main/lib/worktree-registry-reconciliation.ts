import type { WorktreeData } from '@canopy/desktop-shared/types';
import { reconcileTrackedWorkspaceWorktrees } from './github-poller';
import { logMainProcessWarn } from './main-process-logging';
import { notifyDesktopInventoryChanged } from '../services/desktop-inventory-sync-signals';
import { endLiveShareOfRemovedEntry } from '../live-share/entry-removal';

export function reconcileExternalWorktreeSnapshot(
  workspaceId: string,
  worktrees: readonly WorktreeData[],
): void {
  try {
    const { removedWorktreeIds } = reconcileTrackedWorkspaceWorktrees(
      workspaceId,
      worktrees,
    );
    notifyDesktopInventoryChanged(['pipelines']);
    for (const entryId of removedWorktreeIds) {
      endLiveShareOfRemovedEntry({ projectId: workspaceId, entryId });
      logMainProcessWarn(
        'A worktree is missing from the list. Its data stays on this computer.',
        { workspaceId, worktreeId: entryId },
      );
    }
  } catch (error) {
    logMainProcessWarn('Failed to follow a changed worktree list', { error });
  }
}
