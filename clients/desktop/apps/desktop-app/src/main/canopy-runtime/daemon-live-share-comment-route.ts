import type {
  LiveShareComment,
  LiveShareCommentChange,
  LiveShareOwnerHere,
  LiveShareViewerHereItem,
  LiveShareViewerIdentity,
} from '@canopy/protocol/canopy-core';
import { onLiveShareSession } from './daemon-live-share-route';

export interface LiveShareOwnerChatRef {
  readonly projectId: string;
  readonly entryId: string;
  readonly chatId: string;
}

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

export function readLiveShareOwnerHereInDaemon(
  projectId: string,
  entryId: string,
): Promise<LiveShareOwnerHere> {
  return onLiveShareSession(
    (s) => s.query('core.liveShareComment.owner.here', { projectId, entryId }),
    'electron-main:live-share-comments',
  );
}
