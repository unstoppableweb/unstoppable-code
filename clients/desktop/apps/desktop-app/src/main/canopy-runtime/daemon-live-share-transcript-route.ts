import type { LiveShareViewerIdentity } from '@canopy/protocol/canopy-core';
import {
  onLiveShareSession,
  relayViewerStream,
} from './daemon-live-share-route';

export function queryLiveShareViewerChatsInDaemon(
  viewer: LiveShareViewerIdentity,
): Promise<unknown> {
  return onLiveShareSession((s) =>
    s.query('core.liveShareTranscript.chats.list', { viewer }),
  );
}

export function queryLiveShareViewerTranscriptPageInDaemon(
  viewer: LiveShareViewerIdentity,
  request: { chatId: string; before?: number },
): Promise<unknown> {
  return onLiveShareSession((s) =>
    s.query('core.liveShareTranscript.page', {
      viewer,
      chatId: request.chatId,
      ...(request.before !== undefined && { before: request.before }),
    }),
  );
}

export function openLiveShareViewerTranscriptEventsInDaemon(params: {
  viewer: LiveShareViewerIdentity;
  onItem: (item: unknown) => void;
  onEnd: (failure: { code?: string } | null) => void;
}): Promise<() => void> {
  return onLiveShareSession(async (s) => {
    const handle = await s.openStream('core.liveShareTranscript.events', {
      viewer: params.viewer,
      cursor: null,
    });
    return relayViewerStream(s, handle, params);
  }, 'electron-main:live-share-watch');
}
