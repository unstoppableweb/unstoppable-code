import { APP_ADVISOR_PROJECT_ID } from '@canopy/protocol/chat-targets';
import type { ChatStateV2Repository } from '../chat/state/services/chat-state-v2-repository';
import { validateChatScopeIds } from '../chat/host/workspace/chat-scope-paths';

/** The current chat writer evaluates expiry against the rows it commits.
 * A restore or re-archive before admission must survive a stale sweep. */
export async function expireAppAdvisorArchives(
  repository: Pick<ChatStateV2Repository, 'transactWith'>,
  worktreeId: string,
  beforeMs: number,
  checkActive?: () => void,
): Promise<void> {
  validateChatScopeIds(APP_ADVISOR_PROJECT_ID, worktreeId);
  await repository.transactWith(
    { projectId: APP_ADVISOR_PROJECT_ID, worktreeId },
    ({ archivesFile }) => {
      checkActive?.();
      return archivesFile.archived
        .filter(({ archivedAt }) => Date.parse(archivedAt) < beforeMs)
        .map(({ tab }) => ({
          type: 'archive.removed' as const,
          archiveEntryId: tab.id,
          chatId: tab.id,
        }));
    },
    { source: 'migration', checkpoint: true, beforePublish: checkActive },
  );
}
