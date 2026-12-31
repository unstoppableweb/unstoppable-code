'use client';

import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useSyncExternalStore,
} from 'react';
import type {
  AgentCardTaskStopHost,
  BackgroundTaskHostActions,
} from '@canopy/ui-app';
import { TASK_STOP_FAILED_LABEL } from '@canopy/ui-app';
import {
  backgroundTaskStopKey,
  backgroundTaskStopStoreFor,
  useCanopyClient,
} from '@canopy/app-state';
import { WebCoreCloudChatsContext } from '@/components/chat/web-core-cloud-chat-thread';
import { useOptionalRemoteControlToastStore } from '@/components/remote-control/notifications/remote-control-toast-context';
import { isCloudLocalId } from '@/lib/canopy-client/workspaces-canopy-client';
import { isLiveBackgroundTask } from '@/lib/cloud/cloud-background-tasks';
import {
  cloudAgentTaskStore,
  type CloudAgentTaskStore,
} from './cloud-agent-task-store';
import {
  requestCloudAgentTaskStopAll,
  type CloudAgentTaskControls,
} from './cloud-agent-task-stop-requests';
import {
  cloudBackgroundTaskActions,
  type CloudTaskStopScope,
} from './cloud-background-task-actions';

const NO_CONTROLS: CloudAgentTaskControls = { stop: false, stopAll: false };

export function cloudTaskStopFailureMessage(error: unknown): string {
  const detail = error instanceof Error ? error.message.trim() : '';
  return detail === ''
    ? TASK_STOP_FAILED_LABEL
    : `${TASK_STOP_FAILED_LABEL} ${detail}`;
}

export function useCloudTaskStopErrorReporter(): (error: unknown) => void {
  const toasts = useOptionalRemoteControlToastStore();
  return useCallback(
    (error: unknown): void => {
      toasts?.add({
        type: 'error',
        message: cloudTaskStopFailureMessage(error),
      });
    },
    [toasts],
  );
}

export function useCloudChatTaskControls(
  chatId: string | undefined,
  store: CloudAgentTaskStore = cloudAgentTaskStore,
): CloudAgentTaskControls {
  const cloudChatId =
    chatId !== undefined && isCloudLocalId(chatId) ? chatId : undefined;
  return useSyncExternalStore(
    store.subscribe,
    () =>
      cloudChatId === undefined ? NO_CONTROLS : store.controls(cloudChatId),
    () => NO_CONTROLS,
  );
}

export function useCloudBackgroundTaskActions(
  scope: CloudTaskStopScope | null,
  store: CloudAgentTaskStore = cloudAgentTaskStore,
): BackgroundTaskHostActions {
  const onStopError = useCloudTaskStopErrorReporter();
  const projectId = scope?.projectId;
  const worktreeId = scope?.worktreeId;
  return useMemo(
    () =>
      cloudBackgroundTaskActions(
        store,
        projectId === undefined ||
          worktreeId === undefined ||
          !isCloudLocalId(worktreeId)
          ? undefined
          : { scope: { projectId, worktreeId }, onStopError },
      ),
    [onStopError, projectId, store, worktreeId],
  );
}

export function useReconcileCloudTaskStops(
  scope: CloudTaskStopScope | null,
  chatId: string | undefined,
  store: CloudAgentTaskStore = cloudAgentTaskStore,
): void {
  const client = useCanopyClient();
  const cloudChatId =
    chatId !== undefined && isCloudLocalId(chatId) ? chatId : undefined;
  const tasks = useSyncExternalStore(
    store.subscribe,
    () => (cloudChatId === undefined ? null : store.chatTasks(cloudChatId)),
    () => null,
  );
  const projectId = scope?.projectId;
  const worktreeId = scope?.worktreeId;
  useEffect(() => {
    if (
      tasks === null ||
      cloudChatId === undefined ||
      projectId === undefined ||
      worktreeId === undefined
    )
      return;
    const pending = backgroundTaskStopStoreFor(client);
    for (const task of tasks) {
      if (isLiveBackgroundTask(task)) continue;
      pending.getState().clearPending(
        backgroundTaskStopKey({
          projectId,
          worktreeId,
          chatId: cloudChatId,
          taskId: task.id,
        }),
      );
    }
  }, [client, cloudChatId, projectId, tasks, worktreeId]);
}

const STOP_ALL_FAILED_LABEL = "Couldn't stop the background work.";

export interface CloudChatTaskStops {
  readonly backgroundTaskActions: BackgroundTaskHostActions;
  readonly agentCardTaskStop: AgentCardTaskStopHost | null;
  readonly onStopAllBackgroundWork?: () => Promise<boolean>;
}

export function useCloudChatTaskStops(
  scope: CloudTaskStopScope,
  chatId: string,
  store: CloudAgentTaskStore = cloudAgentTaskStore,
): CloudChatTaskStops {
  const cloud = isCloudLocalId(chatId) && isCloudLocalId(scope.worktreeId);
  const stopScope = cloud ? scope : null;
  const backgroundTaskActions = useCloudBackgroundTaskActions(stopScope, store);
  const controls = useCloudChatTaskControls(cloud ? chatId : undefined, store);
  const toasts = useOptionalRemoteControlToastStore();
  const onStopError = useCloudTaskStopErrorReporter();
  const webCore = useContext(WebCoreCloudChatsContext)?.connection ?? null;
  useReconcileCloudTaskStops(stopScope, chatId, store);
  const { projectId, worktreeId } = scope;
  const agentCardTaskStop = useMemo<AgentCardTaskStopHost | null>(
    () =>
      cloud && controls.stop
        ? {
            stopTarget: (taskId) => ({
              projectId,
              worktreeId,
              chatId,
              taskId,
            }),
            onStopError,
          }
        : null,
    [chatId, cloud, controls.stop, onStopError, projectId, worktreeId],
  );
  const onStopAllBackgroundWork = useCallback(async (): Promise<boolean> => {
    try {
      await requestCloudAgentTaskStopAll(chatId, webCore);
      return true;
    } catch (error: unknown) {
      const detail = error instanceof Error ? error.message.trim() : '';
      toasts?.add({
        type: 'error',
        message:
          detail === ''
            ? STOP_ALL_FAILED_LABEL
            : `${STOP_ALL_FAILED_LABEL} ${detail}`,
      });
      return false;
    }
  }, [chatId, toasts, webCore]);
  return {
    backgroundTaskActions,
    agentCardTaskStop,
    ...(cloud && controls.stopAll ? { onStopAllBackgroundWork } : {}),
  };
}
