import { readWatcherOutputPreview as readPreview } from '@canopy/core-runtime/node/initiated-work/watcher-output';
import type { AppAdvisorWatcherDestination } from '@canopy/desktop-shared/types';
import {
  getArchivedContainerAttachmentsDir,
  getWorktreeAttachmentsDir,
} from '../lib/paths';

export function readWatcherOutputPreview(
  scope: AppAdvisorWatcherDestination,
  reference: string,
  maxLines: number,
): Promise<string> {
  const { projectId, worktreeId } = scope;
  return readPreview(
    {
      live: getWorktreeAttachmentsDir(projectId, worktreeId),
      archived: getArchivedContainerAttachmentsDir(projectId, worktreeId),
    },
    reference,
    maxLines,
  );
}
