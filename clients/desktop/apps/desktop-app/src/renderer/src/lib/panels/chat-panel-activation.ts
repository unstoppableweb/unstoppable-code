import { subscribeChatPanelReveal } from '@/lib/chatPanelReveal';
import {
  findPanelByInstanceKey,
  getPanelInstanceKey,
  makeWorktreePanelKey,
  usePanelLayoutStore,
} from '@/stores/panelLayoutStore';

let installed = false;

export function initChatPanelReveal(): void {
  if (installed) {
    return;
  }
  installed = true;

  subscribeChatPanelReveal(({ projectId, worktreeId, chatId }) => {
    const worktreeKey = makeWorktreePanelKey(projectId, worktreeId);
    const store = usePanelLayoutStore.getState();
    const instanceKey = getPanelInstanceKey({
      kind: 'chat',
      instance: { chatTabId: chatId },
    });
    const existing = findPanelByInstanceKey(worktreeKey, instanceKey);
    if (existing === null) {
      return;
    }
    store.ensureGroupExpanded(existing.layoutKey, existing.groupId);
    store.selectTab(existing.layoutKey, existing.groupId, existing.panelId, {
      focus: true,
    });
    store.focusGroup(existing.layoutKey, existing.groupId);
  });
}
