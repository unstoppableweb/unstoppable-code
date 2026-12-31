import type {
  CanopyCallerDescriptor,
  CoworkFolderStatus,
  CoworkUnstartedSend,
} from '@canopy/protocol/canopy-core';
import { readCoworkFolderCheckInDaemon } from '../lib/daemon-workspace-read-route';
import { requireCoworkFolderProject } from '../lib/cowork-folder-project';
import { validateId } from '../lib/validation';

/**
 * The folder check is core-daemon's (CAN-9912 L6): main forwards it on its
 * own session and never answers it in process. The unstarted-send rollback
 * stays here with the chat and Work Entry writers.
 */
export function createCoworkFolderAdapter(): {
  'core.workspace.cowork.folder.check': (
    params: { workspaceId: string },
    context?: { readonly caller?: CanopyCallerDescriptor },
  ) => Promise<CoworkFolderStatus>;
  'core.workspace.cowork.send.rollback': (
    params: CoworkUnstartedSend,
  ) => Promise<void>;
} {
  return {
    'core.workspace.cowork.folder.check': (params, context) =>
      readCoworkFolderCheckInDaemon(params, context?.caller),
    'core.workspace.cowork.send.rollback': async (params) => {
      const workspaceId = await requireCoworkFolderProject(params.workspaceId);
      validateId(params.worktreeId, 'worktreeId');
      validateId(params.chatId, 'chatId');
      // The same canonical writers used by main-owned sends. No whole-entry
      // deletion: sibling chats and concurrent input make cleanup a no-op.
      const [{ getChatStateService }, { removeUnstartedWorkEntry }] =
        await Promise.all([
          import('../services/chat-state-service'),
          import('../lib/cowork-work-entries'),
        ]);
      const service = getChatStateService();
      const scope = { projectId: workspaceId, worktreeId: params.worktreeId };
      // Keep chat admission and repository mutations fenced through the
      // empty-entry check and registry commit, closing the sibling-write race.
      await service.runWithScopeDeletion(scope, async () => {
        await service.rollbackUnstartedCoworkTab(
          scope,
          params.chatId,
          [params.userMessageId],
          true,
        );
        if (params.entryCreatedAt !== undefined)
          await removeUnstartedWorkEntry(
            workspaceId,
            params.worktreeId,
            params.entryCreatedAt,
          );
      });
    },
  };
}
