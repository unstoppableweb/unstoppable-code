export interface CloseSuccessorTab {
  readonly id: string;
  readonly kind?: string;
  readonly readOnly?: boolean;
}

export function isEditableChatTab(tab: CloseSuccessorTab | undefined): boolean {
  return tab !== undefined && tab.kind !== 'file' && tab.readOnly !== true;
}

export function activeTabCloseSuccessor<
  Tab extends CloseSuccessorTab,
  Fallback extends Tab | undefined,
>(
  closedActiveTab: CloseSuccessorTab | undefined,
  remaining: readonly Tab[],
  fallback: Fallback,
  lastActiveEditableChatId: string | undefined,
): Tab | Fallback {
  if (closedActiveTab?.kind === 'file') {
    const lastChat = remaining.find(
      (tab) => tab.id === lastActiveEditableChatId,
    );
    if (lastChat !== undefined && isEditableChatTab(lastChat)) return lastChat;
  }
  return fallback;
}
