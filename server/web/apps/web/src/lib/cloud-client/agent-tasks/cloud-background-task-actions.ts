import type { BackgroundTaskStopRequest } from '@canopy/app-core';
import type { BackgroundTask } from '@canopy/protocol/background-tasks';
import type {
  BackgroundTaskDetail,
  BackgroundTaskHostActions,
} from '@canopy/ui-app';
import type { CloudAgentTask } from '@/lib/cloud/core-wire';
import {
  cloudAgentTaskStore,
  type CloudAgentTaskStore,
} from './cloud-agent-task-store';

export interface CloudTaskStopScope {
  readonly projectId: string;
  readonly worktreeId: string;
}

export function cloudBackgroundTaskDetail(
  row: CloudAgentTask,
): BackgroundTaskDetail {
  const shell = row.kind === 'background_shell';
  const toolName =
    row.native.toolName ??
    (shell ? 'Bash' : row.kind === 'subagent' ? 'Agent' : undefined);
  return {
    providerTaskId: row.taskId,
    ...(toolName === undefined ? {} : { toolName }),
    ...(shell && row.title !== null ? { command: row.title } : {}),
    ...(row.prompt === null ? {} : { prompt: row.prompt }),
    outputLocationLabel: null,
  };
}

export function cloudTaskStopTarget(
  store: CloudAgentTaskStore,
  scope: CloudTaskStopScope,
  task: BackgroundTask,
): BackgroundTaskStopRequest | null {
  if (!task.canStop) return null;
  const chatId = store.chatOf(task.id);
  return chatId === undefined ? null : { ...scope, chatId, taskId: task.id };
}

export function cloudBackgroundTaskActions(
  store: CloudAgentTaskStore = cloudAgentTaskStore,
  stop?: {
    readonly scope: CloudTaskStopScope;
    readonly onStopError?: (error: unknown) => void;
  },
): BackgroundTaskHostActions {
  return {
    getDetail: (task) => {
      const row = store.row(task.id);
      return row === undefined ? null : cloudBackgroundTaskDetail(row);
    },
    ...(stop === undefined
      ? {}
      : {
          stopTarget: (task: BackgroundTask) =>
            cloudTaskStopTarget(store, stop.scope, task),
          ...(stop.onStopError === undefined
            ? {}
            : { onStopError: stop.onStopError }),
        }),
  };
}

export const CLOUD_BACKGROUND_TASK_ACTIONS: BackgroundTaskHostActions =
  cloudBackgroundTaskActions();

export function chatBackgroundTaskActions(
  isCloudChat: boolean,
  cloudActions: BackgroundTaskHostActions = CLOUD_BACKGROUND_TASK_ACTIONS,
): BackgroundTaskHostActions | undefined {
  return isCloudChat ? cloudActions : undefined;
}
