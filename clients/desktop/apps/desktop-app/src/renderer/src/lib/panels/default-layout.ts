import { useChatStore, type ChatTab } from '@/stores/chatStore';
import {
  findPanelByInstanceKey,
  getPanelInstanceKey,
  getPanelLayoutViewModel,
  usePanelLayoutStore,
} from '@/stores/panelLayoutStore';
import {
  chatTabToPanelSeed,
  type ChatTabPanelSeed,
} from './chat-panel-binding';

export {
  DEFAULT_CHAT_GROUP_ID,
  DEFAULT_TERMINAL_GROUP_ID,
  DEFAULT_ACTIVITY_GROUP_ID,
  DEFAULT_TERMINAL_PANEL_ID,
  DEFAULT_ACTIVITY_PANEL_ID,
} from './panel-group-ids';
import {
  DEFAULT_CHAT_GROUP_ID,
  DEFAULT_TERMINAL_GROUP_ID,
  DEFAULT_TERMINAL_PANEL_ID,
} from './panel-group-ids';

const CONTAINER_WIDTH = 1200;
const CONTAINER_HEIGHT = 800;
const TERMINAL_ROW_FRACTION = 0.3;

export function activeChatTabSeed(
  worktreeKey: string,
): ChatTabPanelSeed | null {
  const wc = useChatStore.getState().worktreeChats[worktreeKey];
  if (!wc) {
    return null;
  }
  const activeTab =
    wc.tabs.find((tab) => tab.id === wc.activeTabId) ?? wc.tabs[0];
  if (!activeTab) {
    return null;
  }
  return chatTabToPanelSeed(activeTab);
}

export function placeEarlierChatTabs(worktreeKey: string): void {
  const { worktreeChats, closingChatTabs } = useChatStore.getState();
  const chats = worktreeChats[worktreeKey];
  const activeIndex =
    chats?.tabs.findIndex(({ id }) => id === chats.activeTabId) ?? -1;
  const active = chats?.tabs[activeIndex];
  if (!chats || !active || active.kind === 'file') return;
  const store = usePanelLayoutStore.getState();
  const locate = (tab: ChatTab): ReturnType<typeof findPanelByInstanceKey> =>
    findPanelByInstanceKey(
      worktreeKey,
      getPanelInstanceKey(chatTabToPanelSeed(tab)),
    );
  for (const tab of chats.tabs.slice(0, activeIndex)) {
    const place = locate(active);
    if (!place) return;
    if (
      tab.kind === 'file' ||
      closingChatTabs[worktreeKey]?.has(tab.id) ||
      locate(tab)
    )
      continue;
    const { kind, ...seed } = chatTabToPanelSeed(tab);
    const { layoutKey, groupId } = place;
    const panelId = store.addTab(layoutKey, groupId, kind, {
      ...seed,
      activate: false,
    });
    const index = usePanelLayoutStore
      .getState()
      .layouts[layoutKey]?.groups[groupId]?.tabs.findIndex(
        (panel) => panel.panelId === place.panelId,
      );
    if (panelId !== null && index !== undefined && index >= 0)
      store.reorderTab(layoutKey, groupId, panelId, index);
  }
}

export function ensureDefaultWorktreeLayout(worktreeKey: string): void {
  if (getPanelLayoutViewModel(worktreeKey) !== null) {
    return;
  }

  const store = usePanelLayoutStore.getState();
  const chatSeed = activeChatTabSeed(worktreeKey);

  store.initializeLayout(worktreeKey, {
    orientation: 'horizontal',
    groups: [
      {
        ...(chatSeed ?? {}),
        groupId: DEFAULT_CHAT_GROUP_ID,
        size: CONTAINER_WIDTH,
      },
    ],
    containerSize: { width: CONTAINER_WIDTH, height: CONTAINER_HEIGHT },
  });

  const terminalGroupId = store.splitGroup(
    worktreeKey,
    DEFAULT_CHAT_GROUP_ID,
    'down',
    {
      kind: 'terminal',
      groupId: DEFAULT_TERMINAL_GROUP_ID,
      panelId: DEFAULT_TERMINAL_PANEL_ID,
    },
  );
  if (terminalGroupId !== null) {
    store.resizeGroup(worktreeKey, terminalGroupId, {
      width: CONTAINER_WIDTH,
      height: Math.round(CONTAINER_HEIGHT * TERMINAL_ROW_FRACTION),
    });
    store.collapseGroup(worktreeKey, terminalGroupId);
  }

  store.focusGroup(worktreeKey, DEFAULT_CHAT_GROUP_ID);
  placeEarlierChatTabs(worktreeKey);
}
