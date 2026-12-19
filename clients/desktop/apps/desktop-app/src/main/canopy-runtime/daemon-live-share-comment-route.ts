import type {
  LiveShareComment,
  LiveShareCommentChange,
  LiveShareOwnerHere,
  LiveShareViewerHereItem,
  LiveShareViewerIdentity,
} from '@canopy/protocol/canopy-core';
import { onLiveShareSession } from './daemon-live-share-route';

/**
 * Electron main's route to live share comments in core-daemon (CAN-10119):
 * a viewer's list, create, delete and events, forwarded by the relay
 * transport under the relay's attestation only, and the owner's list,
 * delete and quote. Room mode (CAN-10563) adds the owner's own room
 * messages, a viewer's `viewer.here` stream and the owner's `owner.here`.
 * Every platform the live-share host runs on; no in-process fallback.
 */

export interface LiveShareOwnerChatRef {
  readonly projectId: string;
  readonly entryId: string;
  readonly chatId: string;
}

// Census senders: every core.liveShareComment operation is dispatched below.

export type LiveShareViewerCommentCall =
  | { operation: 'core.liveShareComment.viewer.list'; chatId: string }
  | {
      operation: 'core.liveShareComment.viewer.create';
      chatId: string;
      commentId: string;
      body: string;
      anchorMessageId: string | null;
    }
  | {
      operation: 'core.liveShareComment.viewer.delete';
      chatId: string;
      commentId: string;
    };

/** One viewer comment call, under the relay's attestation only. */
export function callLiveShareViewerCommentInDaemon(
  viewer: LiveShareViewerIdentity,
  call: LiveShareViewerCommentCall,
): Promise<unknown> {
  return onLiveShareSession((s): Promise<unknown> => {
    switch (call.operation) {
      case 'core.liveShareComment.viewer.list':
        return s.query('core.liveShareComment.viewer.list', {
          viewer,
          chatId: call.chatId,
        });
      case 'core.liveShareComment.viewer.create':
        return s.instruction('core.liveShareComment.viewer.create', {
          viewer,
          chatId: call.chatId,
          commentId: call.commentId,
          body: call.body,
          anchorMessageId: call.anchorMessageId,
        });
      case 'core.liveShareComment.viewer.delete':
        return s.instruction('core.liveShareComment.viewer.delete', {
          viewer,
          chatId: call.chatId,
          commentId: call.commentId,
        });
    }
  }, 'electron-main:live-share-comments');
}

/** A viewer's comment events for the whole share; returns the close function. */
export function openLiveShareViewerCommentEventsInDaemon(params: {
  viewer: LiveShareViewerIdentity;
  onItem: (item: {
    occurredAt: string;
    change: LiveShareCommentChange;
  }) => void;
  onEnd: (failure: { code?: string } | null) => void;
}): Promise<() => void> {
  return onLiveShareSession(async (s) => {
    const handle = await s.openStream('core.liveShareComment.viewer.events', {
      viewer: params.viewer,
      cursor: null,
    });
    let closed = false;
    const ended = (failure: { code?: string } | null): void => {
      if (closed) return;
      closed = true;
      params.onEnd(failure);
    };
    const unsubscribe = handle.onFrame((frame) => {
      if (frame.kind === 'item') params.onItem(frame.item);
      else
        ended(
          frame.error
            ? {
                ...(frame.error.code !== undefined && {
                  code: frame.error.code,
                }),
              }
            : null,
        );
    });
    const aborted = (): void => ended({});
    s.signal.addEventListener('abort', aborted, { once: true });
    return (): void => {
      closed = true;
      s.signal.removeEventListener('abort', aborted);
      unsubscribe();
      handle.close();
    };
  }, 'electron-main:live-share-comment-events');
}

/**
 * A viewer's `viewer.here` for one chat (CAN-10563): while it is open the
 * viewer is in that chat. Returns the close function.
 */
export function openLiveShareViewerHereInDaemon(params: {
  viewer: LiveShareViewerIdentity;
  chatId: string;
  onItem: (item: LiveShareViewerHereItem) => void;
  onEnd: (failure: { code?: string } | null) => void;
}): Promise<() => void> {
  return onLiveShareSession(async (s) => {
    const handle = await s.openStream('core.liveShareComment.viewer.here', {
      viewer: params.viewer,
      chatId: params.chatId,
      cursor: null,
    });
    let closed = false;
    const ended = (failure: { code?: string } | null): void => {
      if (closed) return;
      closed = true;
      params.onEnd(failure);
    };
    const unsubscribe = handle.onFrame((frame) => {
      if (frame.kind === 'item') params.onItem(frame.item);
      else
        ended(
          frame.error
            ? {
                ...(frame.error.code !== undefined && {
                  code: frame.error.code,
                }),
              }
            : null,
        );
    });
    const aborted = (): void => ended({});
    s.signal.addEventListener('abort', aborted, { once: true });
    return (): void => {
      closed = true;
      s.signal.removeEventListener('abort', aborted);
      unsubscribe();
      handle.close();
    };
  }, 'electron-main:live-share-comments');
}

export async function listLiveShareOwnerCommentsInDaemon(
  chat: LiveShareOwnerChatRef,
): Promise<LiveShareComment[]> {
  return onLiveShareSession(
    async (s) =>
      (await s.query('core.liveShareComment.owner.list', { ...chat })).comments,
    'electron-main:live-share-comments',
  );
}

export async function deleteLiveShareOwnerCommentInDaemon(
  chat: LiveShareOwnerChatRef,
  commentId: string,
): Promise<boolean> {
  return onLiveShareSession(
    async (s) =>
      (
        await s.instruction('core.liveShareComment.owner.delete', {
          ...chat,
          commentId,
        })
      ).deleted,
    'electron-main:live-share-comments',
  );
}

/**
 * The attached comment as the untrusted, attributed hidden context the
 * owner's Send adds (P6), resolved from the core store by id.
 */
export function quoteLiveShareCommentInDaemon(
  chat: LiveShareOwnerChatRef,
  commentId: string,
): Promise<{
  commentId: string;
  authorName: string;
  text: string;
  bodyBytes?: number;
}> {
  return onLiveShareSession(
    (s) => s.query('core.liveShareComment.owner.quote', { ...chat, commentId }),
    'electron-main:live-share-comments',
  );
}

/**
 * The owner's own room message (CAN-10563), under the owner's name as this
 * computer shows it. It never starts a turn.
 */
export async function createLiveShareOwnerCommentInDaemon(
  chat: LiveShareOwnerChatRef,
  comment: { commentId: string; body: string; authorName: string },
): Promise<LiveShareComment> {
  return onLiveShareSession(
    async (s) =>
      (
        await s.instruction('core.liveShareComment.owner.create', {
          ...chat,
          ...comment,
        })
      ).comment,
    'electron-main:live-share-comments',
  );
}

/** Who is in which of the entry's chats now (CAN-10563). */
export function readLiveShareOwnerHereInDaemon(
  projectId: string,
  entryId: string,
): Promise<LiveShareOwnerHere> {
  return onLiveShareSession(
    (s) => s.query('core.liveShareComment.owner.here', { projectId, entryId }),
    'electron-main:live-share-comments',
  );
}
