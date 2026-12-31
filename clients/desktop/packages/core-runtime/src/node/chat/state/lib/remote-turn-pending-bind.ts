import type {
  ArchivedChatEntry,
  ArchivedChatsFile,
  ChatTabsFile,
  PersistedChatTab,
} from '@canopy/agent-transcript/chat-state/types';

export interface CopiedChatTab extends PersistedChatTab {
  remoteTurnPendingBind?: undefined;
}

interface CopiedArchivedChatEntry extends ArchivedChatEntry {
  tab: CopiedChatTab;
}

interface CopiedChatTabsFile extends ChatTabsFile {
  tabs: CopiedChatTab[];
}

interface CopiedArchivedChatsFile extends ArchivedChatsFile {
  archived: CopiedArchivedChatEntry[];
}

export interface CopiedChatFiles {
  tabsFile: CopiedChatTabsFile;
  archivesFile: CopiedArchivedChatsFile;
}

function hasNoPendingBind(tab: PersistedChatTab): tab is CopiedChatTab {
  return tab.remoteTurnPendingBind === undefined;
}

export function dropPendingBind(
  tab: Pick<PersistedChatTab, 'remoteTurnPendingBind'>,
): void {
  delete tab.remoteTurnPendingBind;
}

export function stripPendingBind(tab: PersistedChatTab): CopiedChatTab {
  if (hasNoPendingBind(tab)) return tab;
  const { remoteTurnPendingBind: _dropped, ...rest } = tab;
  void _dropped;
  return rest;
}
