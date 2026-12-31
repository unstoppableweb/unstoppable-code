import type { LiveBackgroundTaskOwner } from '@canopy/core-runtime/node/agent/session';

export function createLiveBackgroundTaskOwner(
  projectId: string,
  worktreeId: string,
  chatId: string,
  taskType: string,
): LiveBackgroundTaskOwner {
  return {
    sessionKey: `${projectId}/${worktreeId}/${chatId}`,
    projectId,
    worktreeId,
    chatId,
    liveTasks: [{ taskId: `${taskType}-task`, taskType }],
  };
}
