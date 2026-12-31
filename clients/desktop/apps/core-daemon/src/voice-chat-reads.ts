import type { VoiceHandoffTurnState } from '@canopy/core-runtime/voice';
import type { VoiceChatTarget } from '@canopy/protocol/canopy-core';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';

export type PersistedChatTab = Awaited<
  ReturnType<ChatStateV2Repository['getState']>
>['tabsFile']['tabs'][number];
export type PersistedChatMessage = PersistedChatTab['messages'][number];
export type PersistedChatBlock = PersistedChatMessage['blocks'][number];

export interface VoiceTranscriptReads {
  transcriptPage(
    request: VoiceChatTarget & {
      before?: number;
      transcriptRevision?: number;
      view?: 'turns';
    },
  ): ReturnType<ChatStateV2Repository['page']>;
}

export function voiceTranscriptReads(
  repository: ChatStateV2Repository,
): VoiceTranscriptReads {
  return {
    async transcriptPage({
      projectId,
      worktreeId,
      chatId,
      before,
      transcriptRevision,
      view,
    }) {
      const page = await repository.page(
        { projectId, worktreeId },
        chatId,
        before,
        transcriptRevision,
        view ? { view } : {},
      );
      if (view === 'turns') return page;
      return {
        ...page,
        messages: page.messages.filter((message) => !message.hidden),
      };
    },
  };
}

export async function voiceTurnState(
  repository: ChatStateV2Repository,
  target: VoiceChatTarget,
  messageId: string,
): Promise<VoiceHandoffTurnState> {
  const { projectId, worktreeId, chatId } = target;
  const state = await repository.getState(
    { projectId, worktreeId },
    { chatIds: [] },
  );
  const runtime = state.runtimeByChatId[chatId];
  if (
    runtime?.queuedMessageIds.includes(messageId) ||
    runtime?.queuedMessages?.some(
      (row) => row.id === messageId || row.request.userMessageId === messageId,
    )
  )
    return 'queued';
  if (
    runtime?.activeTurn?.userMessageId === messageId &&
    runtime.status !== 'failed'
  ) {
    const waiting =
      runtime.status === 'awaiting_input' ||
      state.tabsFile.pendingQuestions?.some(
        (q) => q.chatId === chatId && q.answeredAt === undefined,
      ) ||
      state.tabsFile.pendingApprovals?.some((a) => a.chatId === chatId);
    return waiting ? 'waiting_on_user' : 'running';
  }
  const tab = state.tabsFile.tabs.find((t) => t.id === chatId);
  const outcome =
    tab?.turnEnds?.[messageId]?.outcome ?? tab?.unacceptedTurnEnds?.[messageId];
  if (
    outcome === 'completed' ||
    outcome === 'failed' ||
    outcome === 'cancelled'
  )
    return outcome;
  if (
    !tab &&
    !state.archivesFile.archived.some((entry) => entry.tab.id === chatId)
  )
    return 'not_found';
  const reads = voiceTranscriptReads(repository);
  let before: number | undefined;
  let revision: number | undefined;
  let latest: string | undefined;
  for (let index = 0; index < 40; index++) {
    const page = await reads.transcriptPage({
      ...target,
      ...(before !== undefined && { before }),
      ...(revision !== undefined && { transcriptRevision: revision }),
    });
    revision = page.transcriptRevision;
    latest ??= [...page.messages]
      .reverse()
      .find((row) => row.role === 'user')?.id;
    if (
      page.messages.some((row) => row.role === 'user' && row.id === messageId)
    ) {
      if (latest === messageId && runtime) {
        switch (runtime.status) {
          case 'awaiting_input':
            return 'waiting_on_user';
          case 'starting':
          case 'streaming':
          case 'completing':
          case 'queued':
            return 'running';
          case 'failed':
            return 'failed';
          case 'interrupted':
          case 'cancelled':
            return 'cancelled';
        }
      }
      return 'completed';
    }
    if (!page.before) return 'not_found';
    if (before !== undefined && page.before >= before) return 'unknown';
    before = page.before;
  }
  return 'unknown';
}
