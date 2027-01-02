import type { ChatQueueUpdatedEvent } from '@canopy/desktop-shared/types';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import { isRemoteBridgeSender } from './bridge-window';
import {
  pairedChatRequest,
  PairedChatRefusedError,
  readChatForPairedComputer,
} from './paired-chat-access';
import { cutPairedQueue } from './paired-chat-fields';

export async function readQueueFor(
  sender: { readonly id: number },
  scope: { readonly projectId: string; readonly worktreeId: string },
  resolveCaller: (() => CanopyCallerDescriptor) | undefined,
  read: () => Promise<ChatQueueUpdatedEvent[]>,
): Promise<ChatQueueUpdatedEvent[]> {
  const paired =
    resolveCaller || isRemoteBridgeSender(sender)
      ? pairedChatRequest(
          sender,
          () => {
            if (!resolveCaller) throw new PairedChatRefusedError();
            return resolveCaller();
          },
          'queue',
        )
      : null;
  if (!paired) return read();
  return readChatForPairedComputer({
    request: paired,
    chat: { projectId: scope.projectId, worktreeId: scope.worktreeId },
    read,
    cut: (chats) => {
      if (
        chats.some(
          ({ projectId, worktreeId }) =>
            projectId !== scope.projectId || worktreeId !== scope.worktreeId,
        )
      )
        throw new PairedChatRefusedError();
      return cutPairedQueue(chats);
    },
  });
}
