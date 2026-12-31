import { workflowAssistantChatsRoot } from '@canopy/core-runtime/node/chat/host/workspace/chat-scope-paths';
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
import type {} from '@canopy/core-runtime/node/chat/storage/documents';
import * as directoryFlush from './fsync-directory';
import { getDataDir } from './paths';

declare module '@canopy/core-runtime/node/chat/storage/documents' {
  interface ChatStorageDocumentTypes {
    PersistedChatTab: DesktopPersistedChatTab;
    ChatTabsFile: DesktopChatTabsFile;
    ArchivedChatEntry: DesktopArchivedChatEntry;
    ChatRuntimeState: DesktopChatRuntimeState;
    PersistedCommandReceipt: DesktopPersistedCommandReceipt;
  }
}

installChatStorageDirectorySync((directoryPath: string): Promise<void> =>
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

installChatScopeRootResolver(() => workflowAssistantChatsRoot(getDataDir()));
