import { useChatStore } from '@/stores/chatStore';
import {
  getAuxPanelLayoutOwnerKey,
  usePanelLayoutStore,
} from '@/stores/panelLayoutStore';
import { chatTabToPanelSeed } from './chat-panel-binding';

export function placeActiveStandaloneChatInGroup(
  worktreeKey: string,
  groupId: string,
): void {
  const chats = useChatStore.getState().worktreeChats[worktreeKey];
  const activeTab = chats?.tabs.find(
    (tab) => tab.id === chats.activeTabId && tab.kind !== 'file',
  );
  if (activeTab === undefined) {
    return;
  }
  const seed = chatTabToPanelSeed(activeTab);
  const layoutStore = usePanelLayoutStore.getState();
  const group = layoutStore.layouts[worktreeKey]?.groups[groupId];
  if (group === undefined) {
    return;
  }
  if (group.tabs.some((tab) => tab.panelId === seed.panelId)) {
    return;
  }
  const added = layoutStore.addTab(worktreeKey, groupId, seed.kind, {
    panelId: seed.panelId,
    title: seed.title,
    instance: seed.instance,
  });
  if (added !== null) {
    return;
  }
  const hostKey = Object.keys(layoutStore.layouts).find((key) => {
    if (key !== worktreeKey && getAuxPanelLayoutOwnerKey(key) !== worktreeKey) {
      return false;
    }
    const layout = layoutStore.layouts[key];
    return Object.values(layout.groups).some((candidate) =>
      candidate.tabs.some((tab) => tab.panelId === seed.panelId),
    );
  });
  if (hostKey === undefined) {
    return;
  }
  if (hostKey === worktreeKey) {
    layoutStore.movePanel(worktreeKey, seed.panelId, groupId, 'center');
    return;
  }
  const hostLayout = layoutStore.layouts[hostKey];
  const hostGroupId = Object.entries(hostLayout.groups).find(([, candidate]) =>
    candidate.tabs.some((tab) => tab.panelId === seed.panelId),
  )?.[0];
  if (hostGroupId === undefined) {
    return;
  }
  layoutStore.closeTab(hostKey, hostGroupId, seed.panelId);
  layoutStore.addTab(worktreeKey, groupId, seed.kind, {
    panelId: seed.panelId,
    title: seed.title,
    instance: seed.instance,
  });
}
