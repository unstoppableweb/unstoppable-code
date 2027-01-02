import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import type { WorkerAgentTurnScope } from '@canopy/protocol/canopy-core';

type ChatTab = Awaited<
  ReturnType<ChatStateV2Repository['getState']>
>['tabsFile']['tabs'][number];
type SavedMessages = ChatTab['messages'];

export interface CodexChatMessages {
  readonly messages: SavedMessages;
  readonly transcriptRevision: number;
  readonly unacceptedTurnEnds: NonNullable<ChatTab['unacceptedTurnEnds']>;
  readonly turnEnds: NonNullable<ChatTab['turnEnds']>;
}

export async function readCodexChatMessages(
  repository: Pick<ChatStateV2Repository, 'consumeTranscript' | 'getState'>,
  { workspaceId, worktreeId, chatId }: WorkerAgentTurnScope,
): Promise<CodexChatMessages> {
  const scope = { projectId: workspaceId, worktreeId };
  const messages = await repository.consumeTranscript(
    scope,
    chatId,
    true,
    async (rows) => {
      const all: SavedMessages = [];
      for await (const row of rows) all.push(row);
      return all;
    },
    { excludeCommittedActiveEchoes: true },
  );
  const { tabsFile } = await repository.getState(scope);
  const tab = tabsFile.tabs.find(({ id }) => id === chatId);
  return {
    messages,
    transcriptRevision: tab?.transcript?.transcriptRevision ?? 0,
    unacceptedTurnEnds: tab?.unacceptedTurnEnds ?? {},
    turnEnds: tab?.turnEnds ?? {},
  };
}
