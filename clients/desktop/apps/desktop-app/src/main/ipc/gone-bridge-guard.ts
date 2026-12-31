import { ChatSendAuthorizationRevokedError } from '@canopy/core-runtime/node/chat/queue/chat-dispatch-authorization';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { listGoneRemoteBridgeIds } from '../remote-control/host/bridge-window';

const QUEUE_CHANNELS: ReadonlySet<string> = new Set([
  IPC_CHANNELS.chatQueueEdit,
  IPC_CHANNELS.chatQueueCancel,
  IPC_CHANNELS.chatQueueForce,
  IPC_CHANNELS.chatQueueSetEditLock,
]);

export function refuseGoneBridge(
  channel: string,
  sender: { readonly id: number },
): void {
  if (
    QUEUE_CHANNELS.has(channel) &&
    listGoneRemoteBridgeIds().includes(sender.id)
  )
    throw new ChatSendAuthorizationRevokedError();
}
