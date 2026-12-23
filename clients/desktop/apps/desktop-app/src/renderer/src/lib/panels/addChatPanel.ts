import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import { useChatStore, type ChatTab } from '@/stores/chatStore';
import { createPairedChat } from '@/stores/chat/paired-create-chat';
import {
  getAuxPanelLayoutOwnerKey,
  usePanelLayoutStore,
} from '@/stores/panelLayoutStore';
import { chatTabToPanelSeed } from './chat-panel-binding';
import { unplacedChatStarter } from './chat-panel-sync';

/**
 * Creates a chat from the tab strip or menu. The first chat gets a left
 * column when it fits. Other chats open in the requested group.
 *
 * Bind synchronously before the sync bridge's microtask. The bridge skips
 * already placed instances and focuses the new panel in its chosen group.
 */
export function addChatPanelToGroup(
  worktreeKey: string,
  groupId: string,
): void {
  // Aux layout keys (`<worktreeKey>#<auxWindowId>`) still create the chat tab
  // under the OWNING worktree; the panel lands in the aux group.
  const ownerKey = getAuxPanelLayoutOwnerKey(worktreeKey) ?? worktreeKey;
  const separator = ownerKey.indexOf('/');
  const projectId = ownerKey.slice(0, separator);
  const worktreeId = ownerKey.slice(separator + 1);

  // A task on another computer: that computer creates the chat (CAN-8567),
  // and its panel is placed here in the commit that brings it.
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

  // `createTab` returns void: the created tab is the newest (last) chat tab of
  // the worktree that was not there before the call.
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
  // Deterministic panel id first (`panel-chat-<id>`, the id the sync bridge /
  // default layout would mint); fall back to a generated id if it is somehow
  // taken in the family (sync-bridge convention).
  const added = layoutStore.addTab(worktreeKey, groupId, seed.kind, {
    openFirstChatPanel: true,
    panelId: seed.panelId,
    title: seed.title,
    instance: seed.instance,
  });
  if (added === null) {
    layoutStore.addTab(worktreeKey, groupId, seed.kind, {
      openFirstChatPanel: true,
      title: seed.title,
      instance: seed.instance,
    });
  }
}

/**
 * Creates an EMPTY file tab (`filePath: ''`) and places its bound panel in
 * `groupId` — the add-panel menu's "New File" row. Same synchronous
 * create-then-bind pattern as {@link addChatPanelToGroup} so placement wins
 * over the chat ⇄ panel sync bridge's MRU fallback.
 */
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
