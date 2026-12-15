import { isCoworkWorkspace } from '../lib/workspace-registry';
import { requestDesktopSessionSnapshotInvalidation } from './desktop-session-snapshot-invalidation';

/**
 * A Cowork chat's queue changed. Remote controllers read its queued rows only
 * from the session snapshot's Cowork row, and the queue push itself stays on
 * this computer's windows, so the snapshot is staled for them to read again
 * (CAN-9939). A worktree chat's rows are re-read on their own schedule.
 */
export function staleCoworkChatQueue(projectId: string): void {
  if (isCoworkWorkspace(projectId))
    requestDesktopSessionSnapshotInvalidation('standalone-chat.queue');
}
