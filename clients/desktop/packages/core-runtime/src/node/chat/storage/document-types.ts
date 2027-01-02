import type {
  ArchivedChatEntry as TranscriptArchivedChatEntry,
  ChatRuntimeState as TranscriptChatRuntimeState,
  ChatTabsFile as TranscriptChatTabsFile,
  PersistedChatTab as TranscriptPersistedChatTab,
  PersistedCommandReceipt as TranscriptPersistedCommandReceipt,
} from '@canopy/agent-transcript/chat-state/types';

declare module '@canopy/core-runtime/node/chat/storage/documents' {
  interface ChatStorageDocumentTypes {
    PersistedChatTab: TranscriptPersistedChatTab;
    ChatTabsFile: TranscriptChatTabsFile;
    ArchivedChatEntry: TranscriptArchivedChatEntry;
    ChatRuntimeState: TranscriptChatRuntimeState;
    PersistedCommandReceipt: TranscriptPersistedCommandReceipt;
  }
}
