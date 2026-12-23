import {
  createLiveShareTranscriptHandlers,
  type LiveShareChatSource,
  type LiveShareChatSourceChat,
  type LiveShareTranscriptHandlers,
} from '@canopy/core-runtime/node/live-share/transcript-module';
import type {
  CanopyCallerDescriptor,
  LiveShareHostScope,
} from '@canopy/protocol/canopy-core';
import { selectApprovalPendingHost } from './daemon-approval-pending-route';
import { admitLiveShareViewerInDaemon } from './daemon-live-share-route';
import type { DesktopCanopyDispatcher } from './desktop-runtime';
import { LOCAL_DESKTOP_AUTHORITY_ID } from './desktop-runtime-identity';

/*
 * `core.liveShareTranscript.*` on Electron main's in-process core (CAN-10120,
 * time-boxed main-op ratchet exception) while chat storage is main's
 * namespace. Where the agent-host rows hand it to core-daemon (CAN-6995),
 * the daemon composes this same portable module over its own chat host and
 * main's live-share host transport sends the page, the events and the
 * viewer's chat list there (daemon-live-share-transcript-route.ts,
 * CAN-10172; the chat list since CAN-9907 I1), so nothing stays here under
 * those rows. Admission goes to the live-share host in core-daemon on every
 * call; the chat reads below run as the owner on this dispatcher, for the
 * admitted entry only.
 */

/** The owner's own chat reads; never offered to a viewer directly. */
const OWNER_CHAT_READER: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-main:live-share-transcript',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: ['core.chat.read'],
};

function chatSource(
  dispatcher: () => DesktopCanopyDispatcher,
): LiveShareChatSource {
  const worktree = (
    scope: LiveShareHostScope,
  ): { workspaceId: string; worktreeId: string } => ({
    workspaceId: scope.projectId,
    worktreeId: scope.entryId,
  });
  return {
    listChats: async (scope) => {
      // Every page: a chat past the first page is still in the share.
      // Bounded, and a cursor that repeats ends the walk.
      const chats: LiveShareChatSourceChat[] = [];
      const seen = new Set<string>();
      let cursor: string | undefined;
      for (let pages = 0; pages < 20; pages += 1) {
        const result = await dispatcher().query(
          'core.chat.list',
          {
            scope: worktree(scope),
            pageSize: 500,
            ...(cursor !== undefined && { cursor }),
          },
          { caller: OWNER_CHAT_READER },
        );
        for (const item of result.items)
          chats.push({
            chatId: item.chatId,
            // The name the owner's tab strip shows (CAN-10739); a daemon
            // that predates it sends the title alone.
            title: item.tabLabel ?? item.title,
            state: item.state,
            createdAt: item.createdAt,
          });
        cursor = result.nextCursor ?? undefined;
        if (cursor === undefined || seen.has(cursor)) break;
        seen.add(cursor);
      }
      return chats;
    },
    page: async (scope, chatId, before) => {
      const page = await dispatcher().query(
        'core.chat.transcript.page',
        {
          scope: { ...worktree(scope), chatId },
          ...(before !== undefined && { before }),
        },
        { caller: OWNER_CHAT_READER },
      );
      return {
        messages: page.messages,
        ...(page.before !== undefined && { before: page.before }),
        totalMessages: page.totalMessages,
        transcriptRevision: page.transcriptRevision,
      };
    },
    subscribe: async (scope, onItem, signal, onEnd) => {
      const handle = await dispatcher().openStream(
        'core.chat.events',
        { scope: { projectId: scope.projectId, worktreeId: scope.entryId } },
        {
          caller: OWNER_CHAT_READER,
          signal,
          onFrame: (frame) => {
            if (frame.kind === 'item') onItem(frame.item);
            else onEnd();
          },
        },
      );
      return (): void => handle.close();
    },
    pendingApprovals: async (scope) => {
      const host = await selectApprovalPendingHost();
      const { pending } = await host.list({
        projectId: scope.projectId,
        worktreeId: scope.entryId,
        chatId: null,
      });
      return pending.map(({ requestId, presentation }) => ({
        requestId,
        chatId: presentation.chatId,
        toolName: presentation.title,
        summary: presentation.description ?? '',
      }));
    },
  };
}

export function createCoreLiveShareTranscriptAdapter(
  dispatcher: () => DesktopCanopyDispatcher,
): LiveShareTranscriptHandlers {
  return createLiveShareTranscriptHandlers({
    admit: admitLiveShareViewerInDaemon,
    chats: chatSource(dispatcher),
  });
}
