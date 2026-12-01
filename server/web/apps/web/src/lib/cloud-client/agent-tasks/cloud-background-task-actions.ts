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

/** The worktree a cloud chat's stops are addressed through. */
export interface CloudTaskStopScope {
  readonly projectId: string;
  readonly worktreeId: string;
}

/**
 * What the detail modal shows for a cloud task. Core keeps no output file a
 * browser can open, so the modal shows the task's tail (no `readFullOutput`)
 * and omits the "Output file" row.
 */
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

/** Where a listed task's Stop goes, or null when the chat cannot stop it. */
export function cloudTaskStopTarget(
  store: CloudAgentTaskStore,
  scope: CloudTaskStopScope,
  task: BackgroundTask,
): BackgroundTaskStopRequest | null {
  if (!task.canStop) return null;
  const chatId = store.chatOf(task.id);
  return chatId === undefined ? null : { ...scope, chatId, taskId: task.id };
}

/**
 * The cloud host's background task actions: the detail modal, and Stop
 * (CAN-5205) when a scope is given. A task offers Stop only while its chat's
 * Core advertises it and Core can stop that task (`BackgroundTask.canStop`).
 */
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

/**
 * A chat's background task actions: the cloud ones (by default the detail
 * modal; a host passes its stop-capable set) for a cloud chat, none for a
 * Remote Control chat, whose drawer rows have no Core detail to open or task
 * to stop.
 */
export function chatBackgroundTaskActions(
  isCloudChat: boolean,
  cloudActions: BackgroundTaskHostActions = CLOUD_BACKGROUND_TASK_ACTIONS,
): BackgroundTaskHostActions | undefined {
  return isCloudChat ? cloudActions : undefined;
}
