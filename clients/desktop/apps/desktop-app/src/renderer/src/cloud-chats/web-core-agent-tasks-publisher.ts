import { useActivityStore } from '@/stores/activityStore';
import { setWebCoreAgentTasksPublisher } from '@/stores/chat/web-core';

export function installWebCoreAgentTasksPublisher(): void {
  setWebCoreAgentTasksPublisher({
    publish: (scope, chatId, processes) =>
      useActivityStore
        .getState()
        .setChatBackgroundProcesses(
          scope.projectId,
          scope.worktreeId,
          chatId,
          processes,
        ),
  });
}
