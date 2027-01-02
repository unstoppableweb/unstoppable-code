import type {
  ArchivedChatsFile,
  ChatTabsFile,
  PersistedChatTab,
} from '@canopy/agent-transcript/chat-state/types';
import type { ChatStorageV2 } from '../../../storage/chat-storage-v2';
import type { ChatStateV2Backend } from '../../services/chat-state-v2-backend';
import type { ChatStateV2Repository } from '../../services/chat-state-v2-repository';
import {
  type CopiedChatFiles,
  type CopiedChatTab,
  stripPendingBind,
} from '../remote-turn-pending-bind';

declare const repository: ChatStateV2Repository;
declare const backend: ChatStateV2Backend;
declare const store: ChatStorageV2;
declare const source: PersistedChatTab;
declare const stored: {
  tabsFile: ChatTabsFile;
  archivesFile: ArchivedChatsFile;
};
const from = { projectId: 'project', worktreeId: 'from' };
const to = { projectId: 'project', worktreeId: 'to' };
const filesOf = <Tab>(
  tab: Tab,
): {
  tabsFile: Omit<ChatTabsFile, 'tabs'> & { tabs: Tab[] };
  archivesFile: CopiedChatFiles['archivesFile'];
} => ({
  tabsFile: { version: 1, activeTabId: '', tabs: [tab] },
  archivesFile: { version: 1, archived: [] },
});

const stripped = filesOf({ ...stripPendingBind(source), id: 'copy' });
void repository.copyChats(from, to, stripped);
void repository.importScope(to, store, stripped);
void repository.importStagedScope(to, '/staged', 'scope', stripped);
void backend.importScope(store, stripped);

// @ts-expect-error A new copy path passes the stored files on.
void repository.copyChats(from, to, stored);
// @ts-expect-error So does a new import.
void repository.importScope(to, store, stored);
// @ts-expect-error So does a new import from staging.
void repository.importStagedScope(to, '/staged', 'scope', stored);
// @ts-expect-error So does one that calls the backend itself.
void backend.importScope(store, stored);

const renamed = filesOf({ ...source, id: 'copy' });
// @ts-expect-error A spread keeps the pending bind.
void repository.copyChats(from, to, renamed);

const restored = filesOf({
  ...stripPendingBind(source),
  remoteTurnPendingBind: source.remoteTurnPendingBind,
});
// @ts-expect-error The bind was put back after the strip.
void repository.copyChats(from, to, restored);

const archived = { ...stripped, archivesFile: stored.archivesFile };
// @ts-expect-error An archived copy keeps its pending bind.
void repository.copyChats(from, to, archived);

const withoutStrip = (tab: PersistedChatTab): CopiedChatTab => {
  const cloned: PersistedChatTab = { ...tab, id: 'copy' };
  // @ts-expect-error The strip call is missing or commented out.
  return cloned;
};
void withoutStrip;

const ignoredStrip = (tab: PersistedChatTab): CopiedChatTab => {
  const cloned: PersistedChatTab = { ...tab, id: 'copy' };
  stripPendingBind(cloned);
  // @ts-expect-error The strip call's result is ignored.
  return cloned;
};
void ignoredStrip;
