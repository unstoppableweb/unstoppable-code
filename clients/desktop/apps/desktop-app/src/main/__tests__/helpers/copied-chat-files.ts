import type {
  ArchivedChatsFile,
  ChatTabsFile,
} from '@canopy/desktop-shared/types';
import {
  type CopiedChatFiles,
  stripPendingBind,
} from '@canopy/core-runtime/node/chat/state/lib/remote-turn-pending-bind';

export function copiedChatFiles(state: {
  tabsFile: ChatTabsFile;
  archivesFile: ArchivedChatsFile;
}): CopiedChatFiles {
  return {
    tabsFile: {
      ...state.tabsFile,
      tabs: state.tabsFile.tabs.map(stripPendingBind),
    },
    archivesFile: {
      ...state.archivesFile,
      archived: state.archivesFile.archived.map((entry) => ({
        ...entry,
        tab: stripPendingBind(entry.tab),
      })),
    },
  };
}
