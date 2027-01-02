import {
  IPC_CHANNELS,
  type WorktreeDiscardResult,
} from '@canopy/desktop-shared/types';
import { removeCachedWorktreeDiffStats } from '../services/worktree-diff-stats-cache';
import { sendToAllWindows } from './window-send';
import { readWorkspaceWorktrees } from './workspace-persistence';
import { discardWorktreeThroughDaemon } from './daemon-worktree-discard-route';
import { discardWorktree } from './worktree-discard';

export async function discardWorktreeFromInterface(
  request: Parameters<typeof discardWorktree>[0],
): Promise<WorktreeDiscardResult> {
  const result = await discardWorktreeThroughDaemon(request, () =>
    discardWorktree(request),
  );
  if (result.status !== 'discarded') return result;
  const { workspaceId, worktreeId } = request;
  removeCachedWorktreeDiffStats(workspaceId, worktreeId);
  const worktrees = await readWorkspaceWorktrees(workspaceId).catch(() => null);
  sendToAllWindows(
    IPC_CHANNELS.workspaceWorktreesUpdated,
    worktrees ? { workspaceId, worktrees } : { workspaceId },
  );
  return result;
}
