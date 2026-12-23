import {
  LIVE_SHARE_TRANSCRIPT_GRANTS,
  LiveShareChatSummarySchema,
  LiveShareRangeReadParamsSchema,
  type CanopyCallerDescriptor,
  type LiveShareViewerIdentity,
} from '@canopy/protocol/canopy-core';
import { z } from 'zod';
import {
  callLiveShareViewerCommentInDaemon,
  openLiveShareViewerCommentEventsInDaemon,
  openLiveShareViewerHereInDaemon,
} from '../canopy-runtime/daemon-live-share-comment-route';
import { liveSharePrincipalId } from '@canopy/protocol/live-share';
import {
  admitLiveShareViewerInDaemon,
  openLiveShareViewerFileWatchInDaemon,
  openLiveShareViewerLayoutWatchInDaemon,
  queryLiveShareViewerFilesInDaemon,
  readLiveShareViewerRangeInDaemon,
} from '../canopy-runtime/daemon-live-share-route';
import {
  openLiveShareViewerTranscriptEventsInDaemon,
  queryLiveShareViewerChatsInDaemon,
  queryLiveShareViewerTranscriptPageInDaemon,
  selectDaemonLiveShareTranscript,
} from '../canopy-runtime/daemon-live-share-transcript-route';
import { filterLiveShareLayoutChats } from './layout-forwarding';
import { getDesktopCanopyRuntime } from '../canopy-runtime/desktop-runtime-access';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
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
import { secretSafeView } from '../agent-secrets/view-redaction';
import {
  LIVE_SHARE_COMMENT_ERROR_CODES,
  LIVE_SHARE_HOST_ERROR_CODES,
} from '@canopy/protocol/canopy-core';

/*
 * The live-share host transport's way into core (CAN-10120): viewer
 * admission and file reads go to core-daemon's `core.liveShareHost.*`,
 * a viewer's own messages and who is in which chat to its
 * `core.liveShareComment.*` (CAN-10119, CAN-10563), and
 * transcript reads to `core.liveShareTranscript.*`: the chat list, page and
 * events on core-daemon where it hosts the chats (CAN-10172, CAN-9907),
 * otherwise on the in-process core. No fallback between them.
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

const RangeReadRequestSchema = LiveShareRangeReadParamsSchema.omit({
  viewer: true,
});

/**
 * The chats the share shows a viewer: core-daemon's admitted list where it
 * hosts the chats (CAN-9907), otherwise the in-process core's.
 */
function listViewerChats(viewer: LiveShareViewerIdentity): Promise<unknown> {
  if (selectDaemonLiveShareTranscript())
    return queryLiveShareViewerChatsInDaemon(viewer);
  return getDesktopCanopyRuntime().query(
    'core.liveShareTranscript.chats.list',
    { viewer },
    { caller: viewerCaller(viewer) },
  );
}

const COMMENT_PORTS: LiveShareCommentForwardingPorts = {
  sharedChatIds: cachedSharedChatIds(
    async (viewer) =>
      new Set(
        ChatListSchema.parse(await listViewerChats(viewer)).chats.map(
          (chat) => chat.chatId,
        ),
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
      case 'core.liveShareHost.files.read':
        return queryLiveShareViewerFilesInDaemon(viewer, {
          operation,
          fileRootId: text(params, 'fileRootId'),
          relativePath: text(params, 'relativePath'),
        });
      case 'core.liveShareHost.files.readRange':
        // Core validates again; the viewer's own `viewer` is never taken.
        // The chunk's window is checked for recorded secrets, then removed.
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
        return listViewerChats(viewer);
      case 'core.liveShareTranscript.page': {
        const before = ordinal(params, 'before');
        // Where core-daemon hosts the chats (CAN-6995), it reads them too.
        if (selectDaemonLiveShareTranscript())
          return queryLiveShareViewerTranscriptPageInDaemon(viewer, {
            chatId: text(params, 'chatId'),
            ...(before !== undefined && { before }),
          });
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
    // The owner's layout, with only the chats the share shows this viewer
    // (CAN-10565).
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
    if (
      operation === 'core.liveShareTranscript.events' &&
      selectDaemonLiveShareTranscript()
    )
      return openLiveShareViewerTranscriptEventsInDaemon({
        viewer,
        onItem,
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
