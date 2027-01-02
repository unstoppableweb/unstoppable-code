import type { CanopyDispatcher } from '@canopy/core-runtime';
import type {
  LiveShareChatSource,
  LiveShareChatSourceChat,
} from '@canopy/core-runtime/node/live-share';
import {
  CORE_APPROVAL_PENDING_GRANTS,
  CORE_APPROVAL_PENDING_QUERY_DEFINITIONS,
  CORE_QUERY_DEFINITIONS,
  CORE_STREAM_DEFINITIONS,
  type CanopyCallerDescriptor,
  type LiveShareHostScope,
} from '@canopy/protocol/canopy-core';

export function liveShareTranscriptOwnerCaller(
  authorityId: string,
): CanopyCallerDescriptor {
  return {
    principalId: 'core',
    clientInstanceId: 'core-daemon:live-share-transcript',
    authorityId,
    interfaceKind: 'daemon',
    grants: ['core.chat.read', CORE_APPROVAL_PENDING_GRANTS.read],
  };
}

const MAX_CHAT_LIST_PAGES = 20;

export function createDaemonLiveShareChatSource(options: {
  readonly dispatcher: () => CanopyDispatcher;
  readonly authorityId: string;
}): LiveShareChatSource {
  const caller = liveShareTranscriptOwnerCaller(options.authorityId);
  const worktree = (
    scope: LiveShareHostScope,
  ): { workspaceId: string; worktreeId: string } => ({
    workspaceId: scope.projectId,
    worktreeId: scope.entryId,
  });
  return {
    listChats: async (scope) => {
      const chats: LiveShareChatSourceChat[] = [];
      const seen = new Set<string>();
      let cursor: string | undefined;
      for (let pages = 0; pages < MAX_CHAT_LIST_PAGES; pages += 1) {
        const result = CORE_QUERY_DEFINITIONS['core.chat.list'].result.parse(
          await options.dispatcher().query(
            'core.chat.list',
            {
              scope: worktree(scope),
              pageSize: 500,
              ...(cursor !== undefined && { cursor }),
            },
            { caller },
          ),
        );
        for (const item of result.items)
          chats.push({
            chatId: item.chatId,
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
      const page = CORE_QUERY_DEFINITIONS[
        'core.chat.transcript.page'
      ].result.parse(
        await options.dispatcher().query(
          'core.chat.transcript.page',
          {
            scope: { ...worktree(scope), chatId },
            ...(before !== undefined && { before }),
          },
          { caller },
        ),
      );
      return {
        messages: page.messages,
        ...(page.before !== undefined && { before: page.before }),
        totalMessages: page.totalMessages,
        transcriptRevision: page.transcriptRevision,
      };
    },
    subscribe: async (scope, onItem, signal, onEnd) => {
      const itemSchema = CORE_STREAM_DEFINITIONS['core.chat.events'].item;
      const handle = await options.dispatcher().openStream(
        'core.chat.events',
        { scope: { projectId: scope.projectId, worktreeId: scope.entryId } },
        {
          caller,
          signal,
          onFrame: (frame) => {
            if (frame.kind !== 'item') {
              onEnd();
              return;
            }
            const item = itemSchema.safeParse(frame.item);
            if (item.success) onItem(item.data);
            else onEnd();
          },
        },
      );
      return (): void => handle.close();
    },
    pendingApprovals: async (scope) => {
      const { pending } = CORE_APPROVAL_PENDING_QUERY_DEFINITIONS[
        'core.approval.pending.list'
      ].result.parse(
        await options.dispatcher().query(
          'core.approval.pending.list',
          {
            projectId: scope.projectId,
            worktreeId: scope.entryId,
            chatId: null,
          },
          { caller },
        ),
      );
      return pending.map(({ requestId, presentation }) => ({
        requestId,
        chatId: presentation.chatId,
        toolName: presentation.title,
        summary: presentation.description ?? '',
      }));
    },
  };
}
