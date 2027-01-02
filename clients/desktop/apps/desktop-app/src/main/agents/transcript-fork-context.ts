import type { PersistedChatTab } from '@canopy/desktop-shared/types';
import {
  TranscriptForkContextFrom,
  type TranscriptProviderLabel,
} from '@canopy/desktop-shared/node/lib/transcript-context';
import { readChatTabsFile } from '../lib/chat-tabs-reader';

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
