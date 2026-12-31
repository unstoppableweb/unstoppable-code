import { buildNativeHistoryReplayPrompt } from '@canopy/core-runtime/node/agent/native-history-replay';
import type { PersistedChatTab } from '@canopy/desktop-shared/types';
import {
  TranscriptForkContextFrom,
  transcriptRecoveryContext,
  type TranscriptContext,
  type TranscriptProviderLabel,
} from '@canopy/desktop-shared/node/lib/transcript-context';
import {
  readChatTabsFile,
  readChatTranscript,
  readTurnChatTranscript,
} from '../lib/chat-tabs-reader';

export {
  buildTranscriptForkContext,
  buildTranscriptForkPrompt,
} from '@canopy/desktop-shared/node/lib/transcript-context';

interface ChatScope {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

export class TranscriptForkContext extends TranscriptForkContextFrom {
  constructor(
    { projectId, worktreeId, chatId }: ChatScope,
    providerLabel: TranscriptProviderLabel = 'Cursor',
    receiptName = 'fork-context-delivered',
  ) {
    const read = async (
      fullTranscript: boolean,
    ): Promise<PersistedChatTab | undefined> => {
      const { tabs } = await readChatTabsFile(projectId, worktreeId, {
        chatIds: [chatId],
        ...(fullTranscript && { fullTranscript }),
      });
      return tabs.find(({ id }) => id === chatId);
    };
    super(
      { tab: () => read(false), fullTab: () => read(true) },
      providerLabel,
      receiptName,
    );
  }
}

export async function readNativeHistoryReplayPrompt(
  scope: ChatScope,
  userMessageId: string | undefined,
  options: {
    throughTurn?: boolean;
    readMessages?: () => Promise<PersistedChatTab['messages']>;
  } = {},
): Promise<string> {
  const messages = options.readMessages
    ? await options.readMessages()
    : await readChatTranscript(
        scope.projectId,
        scope.worktreeId,
        scope.chatId,
        true,
        { excludeCommittedActiveEchoes: true },
      );
  return buildNativeHistoryReplayPrompt(messages, userMessageId, options);
}

export async function readTranscriptRecoveryPrompt(
  scope: ChatScope,
  userMessageId: string | undefined,
): Promise<TranscriptContext> {
  return transcriptRecoveryContext(
    await readTurnChatTranscript(
      scope.projectId,
      scope.worktreeId,
      scope.chatId,
      true,
      { excludeCommittedActiveEchoes: true },
    ),
    userMessageId,
  );
}
