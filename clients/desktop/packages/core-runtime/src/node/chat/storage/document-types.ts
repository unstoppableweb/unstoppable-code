/**
 * Augments `ChatStorageDocumentTypes` with the concrete shapes from
 * `@canopy/agent-transcript/chat-state/types`. A host that owns these types
 * imports this file once to narrow the portable fallbacks across the entire
 * storage module; without it the portable shapes from `documents.ts` apply.
 *
 * Usage: import this file at the top of your host's storage bootstrap module.
 *
 *   import '@canopy/core-runtime/node/chat/storage/document-types';
 */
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
