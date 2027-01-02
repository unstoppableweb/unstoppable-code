import type {
  ProjectTaskListReader,
  ProjectTaskLookupReader,
} from '@canopy/desktop-shared/lib/project-tasks';
import {
  readProjectEntries,
  readProjectWorktree,
  readProjectWorktrees,
} from './sources';

export const discoveryTaskReader: ProjectTaskLookupReader &
  ProjectTaskListReader = {
  readWorkEntries: async (projectId) =>
    (await readProjectEntries(projectId)).entries,
  readWorktree: (projectId, taskId) => readProjectWorktree(projectId, taskId),
  readWorktrees: (projectId) => readProjectWorktrees(projectId),
};
