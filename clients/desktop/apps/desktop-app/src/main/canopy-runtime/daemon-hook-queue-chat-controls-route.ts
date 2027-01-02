import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import type {
  CancelQueuedHookChatResponse,
  ForceQueuedHookChatResponse,
  SetQueuedHookChatInterfaceModeRequest,
  SetQueuedHookChatInterfaceModeResponse,
} from '@canopy/desktop-shared/types';
import type { ElectronDaemonOwnerClient } from './electron-daemon-owner';
import {
  serializeQueuedHookChatInterfaceChange,
  waitForQueuedHookChatAdmission,
  withQueuedHookApprovalRetry,
} from '../lib/hook-chat';
import { getHookQueue } from '../lib/hook-initiated-work';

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

const openForces = new Map<string, Promise<ForceQueuedHookChatResponse>>();

export function forceQueuedHookChatInDaemon(
  queueId: string,
): Promise<ForceQueuedHookChatResponse> {
  const open = openForces.get(queueId);
  if (open) return open;
  const force = sendForce(queueId).finally(() => openForces.delete(queueId));
  openForces.set(queueId, force);
  return force;
}

async function sendForce(
  queueId: string,
): Promise<ForceQueuedHookChatResponse> {
  await waitForQueuedHookChatAdmission(queueId);
  const client = await attachedOwnerClient();
  return withQueuedHookApprovalRetry(queueId, () =>
    client.instruction('core.initiatedWork.queue.chat.force', { queueId }),
  );
}

export async function setQueuedHookChatInterfaceModeInDaemon(
  request: SetQueuedHookChatInterfaceModeRequest,
): Promise<SetQueuedHookChatInterfaceModeResponse> {
  return serializeQueuedHookChatInterfaceChange(request, async () => {
    const client = await attachedOwnerClient();
    return client.instruction(
      'core.initiatedWork.queue.chat.setInterfaceMode',
      {
        workspaceId: request.projectId,
        worktreeId: request.worktreeId,
        chatId: request.chatId,
        interfaceMode: request.interfaceMode,
      },
    );
  });
}
