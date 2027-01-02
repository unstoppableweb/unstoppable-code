import { isCoworkWorkspace } from '../lib/workspace-registry';
import { requestDesktopSessionSnapshotInvalidation } from './desktop-session-snapshot-invalidation';

export function staleCoworkChatQueue(projectId: string): void {
  if (isCoworkWorkspace(projectId))
    requestDesktopSessionSnapshotInvalidation('standalone-chat.queue');
}
