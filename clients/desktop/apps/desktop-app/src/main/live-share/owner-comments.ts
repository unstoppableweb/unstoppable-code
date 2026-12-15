import type {
  LiveShareOwnerCommentRequest,
  LiveShareOwnerCommentResult,
  LiveShareViewerEvent,
} from '@canopy/protocol/live-share';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import {
  deleteLiveShareOwnerCommentInDaemon,
  listLiveShareOwnerCommentsInDaemon,
} from '../canopy-runtime/daemon-live-share-comment-route';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { sendToAllWindows } from '../lib/window-send';

/*
 * The owner's side of live share comments (CAN-10119): reads and deletes of
 * what viewers wrote in the owner's own chats, through core-daemon's
 * `core.liveShareComment.owner.*`. Every write to the store passes through
 * this process (a viewer's through the relay transport, the owner's here),
 * so each one tells the owner's windows to read that chat's comments again.
 */

export function notifyOwnerCommentsChanged(chatId: string): void {
  const event: LiveShareViewerEvent = { type: 'ownerCommentsChanged', chatId };
  sendToAllWindows(IPC_CHANNELS.liveShareEvent, event);
}

export async function handleOwnerCommentRequest(
  request: LiveShareOwnerCommentRequest,
): Promise<LiveShareOwnerCommentResult> {
  try {
    switch (request.type) {
      case 'comments':
        return {
          ok: true,
          comments: await listLiveShareOwnerCommentsInDaemon(request.chat),
        };
      case 'deleteComment': {
        const deleted = await deleteLiveShareOwnerCommentInDaemon(
          request.chat,
          request.commentId,
        );
        if (deleted) notifyOwnerCommentsChanged(request.chat.chatId);
        return { ok: true, deleted };
      }
    }
  } catch (error) {
    // Bounded diagnostics only: never bodies, names or ids.
    logMainProcessWarn('[live-share] owner comment request failed', {
      type: request.type,
      name: error instanceof Error ? error.name : typeof error,
    });
    return { ok: false, reason: 'failed' };
  }
}
