import type { PanelKind } from '@canopy/protocol';
import type { ChatTab } from '@/stores/chatStore';

export function panelIdForChatTab(tab: Pick<ChatTab, 'id' | 'kind'>): string {
  return tab.kind === 'file' ? `panel-file-${tab.id}` : `panel-chat-${tab.id}`;
}

export interface ChatTabPanelSeed {
  readonly kind: PanelKind;
  readonly panelId: string;
  readonly instance: Readonly<Record<string, string>>;
  readonly title: string;
}

export function chatTabToPanelSeed(tab: ChatTab): ChatTabPanelSeed {
  if (tab.kind === 'file') {
    return {
      kind: 'file-diff',
      panelId: panelIdForChatTab(tab),
      instance: {
        fileTabId: tab.id,
        ...(tab.filePath !== undefined ? { filePath: tab.filePath } : {}),
      },
      title: tab.title,
    };
  }
  return {
    kind: 'chat',
    panelId: panelIdForChatTab(tab),
    instance: { chatTabId: tab.id },
    title: tab.title,
  };
}
