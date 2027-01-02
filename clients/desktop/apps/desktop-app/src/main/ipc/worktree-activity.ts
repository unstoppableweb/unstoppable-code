import {
  IPC_CHANNELS,
  type WorktreeActivityEntitiesRequest,
  type WorktreeActivityEntitiesResponse,
} from '@canopy/desktop-shared/types';
import { readWorktreeActivityEntitiesInDaemon } from '../lib/daemon-worktree-activity-route';
import { validateId } from '../lib/validation';
import { isWorktreeSummaryGenerating } from '../lib/worktree-summary-scheduler';
import { registerIpcHandler } from './register';

export function registerWorktreeActivityHandlers(): void {
  registerIpcHandler(
    IPC_CHANNELS.worktreeActivityEntities,
    async (
      _event,
      request: WorktreeActivityEntitiesRequest,
    ): Promise<WorktreeActivityEntitiesResponse> => {
      validateId(request.projectId, 'projectId');
      validateId(request.worktreeId, 'worktreeId');
      const entities = await readWorktreeActivityEntitiesInDaemon(
        {
          workspaceId: request.projectId,
          worktreeId: request.worktreeId,
          summaryGenerating: isWorktreeSummaryGenerating(
            request.projectId,
            request.worktreeId,
          ),
        },
        async () => {
          const { listWorktreeActivityEntities } =
            await import('../remote-projection/worktree-activity-entities');
          return listWorktreeActivityEntities({
            workspaceLocalId: request.projectId,
            worktreeLocalId: request.worktreeId,
          });
        },
      );
      return { entities };
    },
  );
}
