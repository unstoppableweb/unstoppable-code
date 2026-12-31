import { assertWorktreeCanBeRemoved } from '@canopy/core-runtime/node/agent/session';
import {
  assertNotSplitDestinationWorktreeClaimed,
  assertNotSplitLocked,
} from '../services/split-lock-service';

export function assertWorktreeDiscardAdmitted(
  workspaceId: string,
  worktreeId: string,
): void {
  assertWorktreeRemovalAdmitted(
    workspaceId,
    worktreeId,
    'discarding the worktree',
  );
}

export function assertWorktreeRemovalAdmitted(
  workspaceId: string,
  worktreeId: string,
  activity: string,
): void {
  assertNotSplitLocked(workspaceId, worktreeId, activity);
  assertNotSplitDestinationWorktreeClaimed(workspaceId, worktreeId, activity);
  assertWorktreeCanBeRemoved(workspaceId, worktreeId);
}
