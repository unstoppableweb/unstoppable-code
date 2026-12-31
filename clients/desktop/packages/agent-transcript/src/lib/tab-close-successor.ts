/**
 * Which tab becomes active when a worktree's active tab closes. Desktop main
 * commits the close and the renderer applies it optimistically first; both use
 * this rule so the optimistic selection never jumps when main's state lands.
 */

/** The tab fields the rule reads. */
export interface CloseSuccessorTab {
  readonly id: string;
  readonly kind?: string;
  readonly readOnly?: boolean;
}

/** A chat someone can type in: not a file tab and not read-only. */
export function isEditableChatTab(tab: CloseSuccessorTab | undefined): boolean {
  return tab !== undefined && tab.kind !== 'file' && tab.readOnly !== true;
}

/**
 * Closing an active file returns to the chat last in use when it is still
 * open, even over that chat's own other files (which chat owns a file isn't
 * known here), so another chat's file never takes over the selection.
 * Otherwise `fallback`, the caller's usual successor.
 */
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
