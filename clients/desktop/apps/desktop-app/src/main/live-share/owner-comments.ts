import type {
  LiveShareOwnerCommentRequest,
  LiveShareOwnerCommentResult,
  LiveShareViewerEvent,
} from '@canopy/protocol/live-share';
import { LIVE_SHARE_COMMENT_ERROR_CODES } from '@canopy/protocol/canopy-core';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import {
  createLiveShareOwnerCommentInDaemon,
  deleteLiveShareOwnerCommentInDaemon,
  listLiveShareOwnerCommentsInDaemon,
} from '../canopy-runtime/daemon-live-share-comment-route';
import { peekCanopyCloudAccount } from '../lib/canopy-cloud-account-store';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { sendToAllWindows } from '../lib/window-send';

function ownerName(): string | null {
  const account = peekCanopyCloudAccount()?.account;
  const name = account?.name?.trim() || account?.email?.trim() || '';
  return name === '' ? null : name.slice(0, 256);
}

function refusal(
  error: unknown,
): 'tooLarge' | 'rateLimited' | 'chatFull' | null {
  if (typeof error !== 'object' || error === null) return null;
  const payload: unknown =
    'payload' in error && typeof error.payload === 'object'
      ? error.payload
      : error;
  const code =
    typeof payload === 'object' && payload !== null && 'code' in payload
      ? payload.code
      : undefined;
  if (code === LIVE_SHARE_COMMENT_ERROR_CODES.tooLarge) return 'tooLarge';
  if (code === LIVE_SHARE_COMMENT_ERROR_CODES.rateLimited) return 'rateLimited';
  if (code === LIVE_SHARE_COMMENT_ERROR_CODES.chatFull) return 'chatFull';
  return null;
}

export function notifyOwnerPresenceChanged(): void {
  const event: LiveShareViewerEvent = { type: 'ownerPresenceChanged' };
  sendToAllWindows(IPC_CHANNELS.liveShareEvent, event);
}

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
      case 'createComment': {
        const authorName = ownerName();
        if (authorName === null) return { ok: false, reason: 'unavailable' };
        const comment = await createLiveShareOwnerCommentInDaemon(
          request.chat,
          { commentId: request.commentId, body: request.body, authorName },
        );
        notifyOwnerCommentsChanged(request.chat.chatId);
        return { ok: true, comment };
      }
    }
  } catch (error) {
    const refused = refusal(error);
    if (refused !== null) return { ok: false, reason: refused };
    logMainProcessWarn('[live-share] owner comment request failed', {
      type: request.type,
      name: error instanceof Error ? error.name : typeof error,
    });
    return { ok: false, reason: 'failed' };
  }
}
