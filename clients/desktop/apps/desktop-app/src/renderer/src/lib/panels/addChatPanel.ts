import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import { useChatStore, type ChatTab } from '@/stores/chatStore';
import { createPairedChat } from '@/stores/chat/paired-create-chat';
import {
  getAuxPanelLayoutOwnerKey,
  usePanelLayoutStore,
} from '@/stores/panelLayoutStore';
import { chatTabToPanelSeed } from './chat-panel-binding';
import { DEFAULT_CHAT_GROUP_ID } from './panel-group-ids';
import { unplacedChatStarter } from './chat-panel-sync';

export function addChatPanelToGroup(
  worktreeKey: string,
  groupId: string,
): void {
  const ownerKey = getAuxPanelLayoutOwnerKey(worktreeKey) ?? worktreeKey;
  const separator = ownerKey.indexOf('/');
  const projectId = ownerKey.slice(0, separator);
  const worktreeId = ownerKey.slice(separator + 1);

  if (isPairedComputerId(projectId)) {
    void createPairedChat({ projectId, worktreeId }, (tab) => {
      placeChatPanel(worktreeKey, groupId, tab);
    });
    return;
  }

  const starter = unplacedChatStarter(ownerKey);
  if (starter) {
    placeChatPanel(worktreeKey, groupId, starter);
    return;
  }
  const tabsBefore = new Set(
    (useChatStore.getState().worktreeChats[ownerKey]?.tabs ?? []).map(
      (tab) => tab.id,
    ),
  );
  useChatStore.getState().createTab({ projectId, worktreeId });

  let createdTab: ChatTab | undefined;
  for (const tab of useChatStore.getState().worktreeChats[ownerKey]?.tabs ??
    []) {
    if (tab.kind !== 'file' && !tabsBefore.has(tab.id)) {
      createdTab = tab;
    }
  }
  if (createdTab === undefined) {
    return;
  }
  placeChatPanel(worktreeKey, groupId, createdTab);
}

function placeChatPanel(
  worktreeKey: string,
  groupId: string,
  createdTab: ChatTab,
): void {
  const seed = chatTabToPanelSeed(createdTab);
  const layoutStore = usePanelLayoutStore.getState();
  const openFirstChatPanel =
    groupId !== DEFAULT_CHAT_GROUP_ID ||
    layoutStore.layouts[worktreeKey]?.groups[groupId]?.tabs.length !== 0;
  const added = layoutStore.addTab(worktreeKey, groupId, seed.kind, {
    openFirstChatPanel,
    panelId: seed.panelId,
    title: seed.title,
    instance: seed.instance,
  });
  if (added === null) {
    layoutStore.addTab(worktreeKey, groupId, seed.kind, {
      openFirstChatPanel,
      title: seed.title,
      instance: seed.instance,
    });
  }
}

export function addEmptyFileTabPanelToGroup(
  worktreeKey: string,
  groupId: string,
): string | null {
  const ownerKey = getAuxPanelLayoutOwnerKey(worktreeKey) ?? worktreeKey;
  const separator = ownerKey.indexOf('/');
  const projectId = ownerKey.slice(0, separator);
  const worktreeId = ownerKey.slice(separator + 1);

  const chatStore = useChatStore.getState();
  const tabId = chatStore.createEmptyFileTab({ projectId, worktreeId });
  if (tabId === null) {
    return null;
  }
  const createdTab = useChatStore
    .getState()
    .worktreeChats[ownerKey]?.tabs.find((tab) => tab.id === tabId);
  if (createdTab === undefined) {
    return null;
  }

  const seed = chatTabToPanelSeed(createdTab);
  const layoutStore = usePanelLayoutStore.getState();
  const added = layoutStore.addTab(worktreeKey, groupId, seed.kind, {
    panelId: seed.panelId,
    title: seed.title,
    instance: seed.instance,
  });
  if (added === null) {
    return layoutStore.addTab(worktreeKey, groupId, seed.kind, {
      title: seed.title,
      instance: seed.instance,
    });
  }
  return added;
}
