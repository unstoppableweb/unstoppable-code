import {
  LiveShareChatSummarySchema,
  LiveShareRangeReadParamsSchema,
} from '@canopy/protocol/canopy-core';
import { z } from 'zod';
import {
  callLiveShareViewerCommentInDaemon,
  openLiveShareViewerCommentEventsInDaemon,
  openLiveShareViewerHereInDaemon,
} from '../canopy-runtime/daemon-live-share-comment-route';
import {
  admitLiveShareViewerInDaemon,
  openLiveShareViewerFileWatchInDaemon,
  openLiveShareViewerLayoutWatchInDaemon,
  queryLiveShareViewerFilesInDaemon,
  readLiveShareViewerRangeInDaemon,
  readUnredactedLiveShareFileInDaemon,
} from '../canopy-runtime/daemon-live-share-route';
import {
  openLiveShareViewerTranscriptEventsInDaemon,
  queryLiveShareViewerChatsInDaemon,
  queryLiveShareViewerTranscriptPageInDaemon,
} from '../canopy-runtime/daemon-live-share-transcript-route';
import { filterLiveShareLayoutChats } from './layout-forwarding';
import type { LiveShareHostCore } from '../remote-control/live-share/host-transport';
import {
  cachedSharedChatIds,
  filterLiveShareCommentEvents,
  forwardLiveShareCommentCall,
  openLiveShareViewerHere,
  type LiveShareCommentForwardingPorts,
} from './comment-forwarding';
import {
  notifyOwnerCommentsChanged,
  notifyOwnerPresenceChanged,
} from './owner-comments';
import { secretCheckedRange } from './range-check';
import { patternCheckedRead } from './read-check';
import { secretSafeView } from '../agent-secrets/view-redaction';
import {
  LIVE_SHARE_COMMENT_ERROR_CODES,
  LIVE_SHARE_HOST_ERROR_CODES,
} from '@canopy/protocol/canopy-core';

function text(params: Record<string, unknown>, key: string): string {
  const value = params[key];
  return typeof value === 'string' ? value : '';
}

function ordinal(
  params: Record<string, unknown>,
  key: string,
): number | undefined {
  const value = params[key];
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
    ? value
    : undefined;
}

const ChatListSchema = z.object({ chats: z.array(LiveShareChatSummarySchema) });

const RangeReadRequestSchema = LiveShareRangeReadParamsSchema.omit({
  viewer: true,
});

const COMMENT_PORTS: LiveShareCommentForwardingPorts = {
  sharedChatIds: cachedSharedChatIds(
    async (viewer) =>
      new Set(
        ChatListSchema.parse(
          await queryLiveShareViewerChatsInDaemon(viewer),
        ).chats.map((chat) => chat.chatId),
      ),
  ),
  call: callLiveShareViewerCommentInDaemon,
  changed: notifyOwnerCommentsChanged,
  here: (viewer, chatId, onItem, onEnd) =>
    openLiveShareViewerHereInDaemon({ viewer, chatId, onItem, onEnd }),
  presenceChanged: notifyOwnerPresenceChanged,
};

export const LIVE_SHARE_HOST_CORE: LiveShareHostCore = {
  admit: (viewer) => admitLiveShareViewerInDaemon(viewer),
  query: async (viewer, operation, params, features) => {
    switch (operation) {
      case 'core.liveShareHost.files.roots':
        return queryLiveShareViewerFilesInDaemon(viewer, { operation });
      case 'core.liveShareHost.files.directory':
        return queryLiveShareViewerFilesInDaemon(viewer, {
          operation,
          fileRootId: text(params, 'fileRootId'),
          relativePath: text(params, 'relativePath'),
        });
      case 'core.liveShareHost.files.read':
        return patternCheckedRead(
          await readUnredactedLiveShareFileInDaemon(viewer, {
            fileRootId: text(params, 'fileRootId'),
            relativePath: text(params, 'relativePath'),
          }),
        );
      case 'core.liveShareHost.files.readRange':
        return secretCheckedRange(
          await readLiveShareViewerRangeInDaemon(
            viewer,
            RangeReadRequestSchema.parse(params),
          ),
          async (bytes) => {
            await secretSafeView({ kind: 'bytes', bytes });
          },
        );
      case 'core.liveShareTranscript.chats.list':
        return queryLiveShareViewerChatsInDaemon(viewer);
      case 'core.liveShareTranscript.page': {
        const before = ordinal(params, 'before');
        return queryLiveShareViewerTranscriptPageInDaemon(viewer, {
          chatId: text(params, 'chatId'),
          ...(before !== undefined && { before }),
        });
      }
      case 'core.liveShareComment.viewer.list':
      case 'core.liveShareComment.viewer.create':
      case 'core.liveShareComment.viewer.delete':
        return forwardLiveShareCommentCall(
          COMMENT_PORTS,
          viewer,
          operation,
          params,
          features,
        );
    }
  },
  subscribe: async (viewer, operation, params, onItem, onEnd, features) => {
    if (operation === 'core.liveShareHost.files.watch')
      return openLiveShareViewerFileWatchInDaemon({
        viewer,
        fileRootId: text(params, 'fileRootId'),
        onItem,
        onEnd,
      });
    if (operation === 'core.liveShareHost.layout.watch')
      return openLiveShareViewerLayoutWatchInDaemon({
        viewer,
        onItem: filterLiveShareLayoutChats(
          COMMENT_PORTS.sharedChatIds,
          viewer,
          onItem,
          () => onEnd({ code: LIVE_SHARE_HOST_ERROR_CODES.storeUnavailable }),
          features,
        ),
        onEnd,
      });
    if (operation === 'core.liveShareComment.viewer.events')
      return openLiveShareViewerCommentEventsInDaemon({
        viewer,
        onItem: filterLiveShareCommentEvents(
          COMMENT_PORTS,
          viewer,
          onItem,
          () =>
            onEnd({ code: LIVE_SHARE_COMMENT_ERROR_CODES.storeUnavailable }),
          features,
        ),
        onEnd,
      });
    if (operation === 'core.liveShareComment.viewer.here')
      return openLiveShareViewerHere(
        COMMENT_PORTS,
        viewer,
        params,
        onItem,
        onEnd,
      );
    return openLiveShareViewerTranscriptEventsInDaemon({
      viewer,
      onItem,
      onEnd,
    });
  },
};
