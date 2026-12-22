import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import type {
  CancelQueuedHookChatResponse,
  ForceQueuedHookChatResponse,
  SetQueuedHookChatInterfaceModeRequest,
  SetQueuedHookChatInterfaceModeResponse,
} from '@canopy/desktop-shared/types';
import type { ElectronDaemonOwnerClient } from './electron-daemon-owner';
import {
  flushPendingQueuedHookChatWrites,
  waitForQueuedHookChatAdmission,
} from '../lib/hook-chat';
import { getHookQueue } from '../lib/hook-initiated-work';

/*
 * CAN-9910: routes `chat:cancel-queued-hook-chat`, `chat:force-queued-hook-chat`
 * and `chat:set-queued-hook-chat-interface-mode` directly to `core-daemon` over
 * the proven owner session (`core.initiatedWork.queue.chat.*`). No in-process
 * fallback; `core-daemon` is the single owner of queued hook-chat state and
 * `<data>/initiated-work/hook-queue/{queueId}.json`.
 */

export const DAEMON_HOOK_QUEUE_CHAT_CONTROLS_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

async function attachedOwnerClient(): Promise<ElectronDaemonOwnerClient> {
  const hookQueue = getHookQueue();
  if (!hookQueue.attachedOwnerClient) {
    throw new Error('The desktop is not attached to the hook queue daemon.');
  }
  return hookQueue.attachedOwnerClient();
}

export async function cancelQueuedHookChatInDaemon(
  queueId: string,
): Promise<CancelQueuedHookChatResponse> {
  await waitForQueuedHookChatAdmission(queueId);
  const client = await attachedOwnerClient();
  return client.instruction('core.initiatedWork.queue.chat.cancel', {
    queueId,
  });
}

export async function forceQueuedHookChatInDaemon(
  queueId: string,
): Promise<ForceQueuedHookChatResponse> {
  await waitForQueuedHookChatAdmission(queueId);
  const client = await attachedOwnerClient();
  return client.instruction('core.initiatedWork.queue.chat.force', {
    queueId,
  });
}

export async function setQueuedHookChatInterfaceModeInDaemon(
  request: SetQueuedHookChatInterfaceModeRequest,
): Promise<SetQueuedHookChatInterfaceModeResponse> {
  await flushPendingQueuedHookChatWrites({
    projectId: request.projectId,
    worktreeId: request.worktreeId,
    chatId: request.chatId,
  });
  const client = await attachedOwnerClient();
  return client.instruction('core.initiatedWork.queue.chat.setInterfaceMode', {
    workspaceId: request.projectId,
    worktreeId: request.worktreeId,
    chatId: request.chatId,
    interfaceMode: request.interfaceMode,
  });
}
