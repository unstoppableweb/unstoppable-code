import { installChatScopeRootResolver } from '@canopy/core-runtime/node/chat/storage/chat-scope-file-codec';
import { installChatStorageDirectorySync } from '@canopy/core-runtime/node/chat/storage/directory-sync';
import { installChatTranscriptProjection } from '@canopy/core-runtime/node/chat/storage/transcript-projection';
import { isArtifactDispatchTool } from '@canopy/desktop-shared/lib/agent-artifact-projection';
import { reorderMessagesForDisplay } from '@canopy/desktop-shared/lib/message-transforms';
import { collectTurnFiles } from '@canopy/desktop-shared/lib/turn-files';
import {
  computeTurnSummary,
  countTurnRecoveredFailures,
  getTurnOutcomeStepStates,
  getTurnSafetyDeniedToolUseIds,
  getTurnStepCalls,
  groupIntoTurns,
  splitFinalMessages,
} from '@canopy/desktop-shared/lib/turn-utils';
import type {
  ArchivedChatEntry as DesktopArchivedChatEntry,
  ChatRuntimeState as DesktopChatRuntimeState,
  ChatTabsFile as DesktopChatTabsFile,
  PersistedChatTab as DesktopPersistedChatTab,
  PersistedCommandReceipt as DesktopPersistedCommandReceipt,
} from '@canopy/desktop-shared/types';
import * as directoryFlush from './fsync-directory';
import { getWorkflowAssistantChatsDir } from './paths';

declare module '@canopy/core-runtime/node/chat/storage/documents' {
  interface ChatStorageDocumentTypes {
    PersistedChatTab: DesktopPersistedChatTab;
    ChatTabsFile: DesktopChatTabsFile;
    ArchivedChatEntry: DesktopArchivedChatEntry;
    ChatRuntimeState: DesktopChatRuntimeState;
    PersistedCommandReceipt: DesktopPersistedCommandReceipt;
  }
}

// Every old-path chat store module imports this one first, so the ports are
// installed before any store access, startup migration and recovery included.
// Chat modules that moved into `@canopy/core-runtime/node/chat/state` import
// core-runtime storage directly and do not load this module; they only run
// when called from desktop chat state, which loaded it through an old path.
// A daemon chat host must install the same ports before composing them.
// The flush is looked up on each call, so it stays the desktop's
// `fsyncDirectory` (platform flush plus the chat storage work counter).
// These seams live as long as Electron main, so their uninstall handles are
// dropped.
installChatStorageDirectorySync(
  (directoryPath: string): Promise<void> =>
    directoryFlush.fsyncDirectory(directoryPath),
);

installChatTranscriptProjection({
  isArtifactDispatchTool,
  groupIntoTurns,
  splitFinalMessages,
  computeTurnSummary,
  getTurnOutcomeStepStates,
  getTurnSafetyDeniedToolUseIds,
  getTurnStepCalls,
  countTurnRecoveredFailures,
  reorderMessagesForDisplay,
  collectTurnFiles,
});

installChatScopeRootResolver(() => getWorkflowAssistantChatsDir());
