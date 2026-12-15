import {
  LIVE_SHARE_TRANSCRIPT_GRANTS,
  LiveShareChatSummarySchema,
  type CanopyCallerDescriptor,
  type LiveShareViewerIdentity,
} from '@canopy/protocol/canopy-core';
import { z } from 'zod';
import {
  callLiveShareViewerCommentInDaemon,
  openLiveShareViewerCommentEventsInDaemon,
} from '../canopy-runtime/daemon-live-share-comment-route';
import { liveSharePrincipalId } from '@canopy/protocol/live-share';
import {
  admitLiveShareViewerInDaemon,
  openLiveShareViewerFileWatchInDaemon,
  queryLiveShareViewerFilesInDaemon,
} from '../canopy-runtime/daemon-live-share-route';
import { getDesktopCanopyRuntime } from '../canopy-runtime/desktop-runtime-access';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import type { LiveShareHostCore } from '../remote-control/live-share/host-transport';
import {
  cachedSharedChatIds,
  filterLiveShareCommentEvents,
  forwardLiveShareCommentCall,
  type LiveShareCommentForwardingPorts,
} from './comment-forwarding';
import { notifyOwnerCommentsChanged } from './owner-comments';
import { LIVE_SHARE_COMMENT_ERROR_CODES } from '@canopy/protocol/canopy-core';

/*
 * The live-share host transport's way into core (CAN-10120): viewer
 * admission and file reads go to core-daemon's `core.liveShareHost.*`,
 * a viewer's own messages to its `core.liveShareComment.*` (CAN-10119), and
 * transcript reads to `core.liveShareTranscript.*` on the in-process core.
 * Each call carries the relay's attestation only; the viewer's own params
 * never name who it is.
 */

function viewerCaller(viewer: LiveShareViewerIdentity): CanopyCallerDescriptor {
  return {
    principalId: liveSharePrincipalId(viewer.grantId),
    clientInstanceId: `live-share:${viewer.grantId}:${viewer.deviceId}`,
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    interfaceKind: 'desktop',
    grants: [LIVE_SHARE_TRANSCRIPT_GRANTS.transport],
  };
}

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

const COMMENT_PORTS: LiveShareCommentForwardingPorts = {
  sharedChatIds: cachedSharedChatIds(
    async (viewer) =>
      new Set(
        ChatListSchema.parse(
          await getDesktopCanopyRuntime().query(
            'core.liveShareTranscript.chats.list',
            { viewer },
            { caller: viewerCaller(viewer) },
          ),
        ).chats.map((chat) => chat.chatId),
      ),
  ),
  call: callLiveShareViewerCommentInDaemon,
  changed: notifyOwnerCommentsChanged,
};

export const LIVE_SHARE_HOST_CORE: LiveShareHostCore = {
  admit: (viewer) => admitLiveShareViewerInDaemon(viewer),
  query: async (viewer, operation, params) => {
    switch (operation) {
      case 'core.liveShareHost.files.roots':
        return queryLiveShareViewerFilesInDaemon(viewer, { operation });
      case 'core.liveShareHost.files.directory':
      case 'core.liveShareHost.files.read':
        return queryLiveShareViewerFilesInDaemon(viewer, {
          operation,
          fileRootId: text(params, 'fileRootId'),
          relativePath: text(params, 'relativePath'),
        });
      case 'core.liveShareTranscript.chats.list':
        return getDesktopCanopyRuntime().query(
          operation,
          { viewer },
          { caller: viewerCaller(viewer) },
        );
      case 'core.liveShareTranscript.page': {
        const before = ordinal(params, 'before');
        return getDesktopCanopyRuntime().query(
          operation,
          {
            viewer,
            chatId: text(params, 'chatId'),
            ...(before !== undefined && { before }),
          },
          { caller: viewerCaller(viewer) },
        );
      }
      case 'core.liveShareComment.viewer.list':
      case 'core.liveShareComment.viewer.create':
      case 'core.liveShareComment.viewer.delete':
        return forwardLiveShareCommentCall(
          COMMENT_PORTS,
          viewer,
          operation,
          params,
        );
    }
  },
  subscribe: async (viewer, operation, params, onItem, onEnd) => {
    if (operation === 'core.liveShareHost.files.watch')
      return openLiveShareViewerFileWatchInDaemon({
        viewer,
        fileRootId: text(params, 'fileRootId'),
        onItem,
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
        ),
        onEnd,
      });
    // Closing the stream ends it with a cancelled frame at once; that end
    // is ours, not a failure, so it is dropped (as the daemon watch does).
    let closed = false;
    const handle = await getDesktopCanopyRuntime().openStream(
      operation,
      { viewer },
      {
        caller: viewerCaller(viewer),
        onFrame: (frame) => {
          if (closed) return;
          if (frame.kind === 'item') onItem(frame.item);
          else onEnd(frame.error ?? null);
        },
      },
    );
    return (): void => {
      closed = true;
      handle.close();
    };
  },
};
