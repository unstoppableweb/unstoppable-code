import { useMemo } from 'react';
import { PIPELINE_EDITOR_PROJECT_ID } from '@canopy/desktop-shared/types';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { useChatStore } from '@/stores/chatStore';
import { worktreeKey } from '@/stores/chat/utils';
import { useScopeCapabilities } from '@/hooks/useScopeCapabilities';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';

/** The chat tab menu's read-state hooks (see `PanelTabContextMenu`). */
export interface ChatReadStateServices {
  getChatReadState: (chatTabId: string) => 'read' | 'unread' | undefined;
  onSetChatUnread: (chatTabId: string, unread: boolean) => void;
}

// Bot and embedded scopes keep their own read paths and are refused by the
// Portal adapter, so their tab menus offer no read item.
const EMBEDDED_CHAT_SCOPES: ReadonlySet<string> = new Set([
  PIPELINE_EDITOR_PROJECT_ID,
]);

/**
 * "Mark as unread" / "Mark as read" for a scope's chat tabs, or undefined for
 * embedded scopes. Read-only viewers keep it: read state is personal, and
 * main allows viewers to mark chats read and unread.
 */
export function chatReadStateServices(
  projectId: string,
  worktreeId: string,
): ChatReadStateServices | undefined {
  if (isBotProjectId(projectId) || EMBEDDED_CHAT_SCOPES.has(projectId))
    return undefined;
  return {
    // Read when the menu opens; the menu is transient, so no subscription.
    getChatReadState: (chatTabId): 'read' | 'unread' | undefined => {
      const state = useChatStore.getState();
      const tab = state.worktreeChats[
        worktreeKey({ projectId, worktreeId })
      ]?.tabs.find((candidate) => candidate.id === chatTabId);
      if (!tab) return undefined;
      if (tab.unread === true) return 'unread';
      // A paired chat offers Mark as read only: its Mark as unread is
      // CAN-8537.
      return isPairedComputerId(projectId) ? undefined : 'read';
    },
    onSetChatUnread: (chatTabId, unread): void => {
      useChatStore
        .getState()
        .setChatUnread(projectId, worktreeId, chatTabId, unread);
    },
  };
}

/**
 * The tab menu's read items for a scope's chats, or undefined where the
 * scope's capabilities hide them: a paired computer's chats show them only
 * while that computer serves read state (CAN-8515).
 */
export function useChatReadStateServices(
  scope: { readonly projectId: string; readonly worktreeId: string } | null,
): ChatReadStateServices | undefined {
  const projectId = scope?.projectId;
  const worktreeId = scope?.worktreeId;
  const capabilities = useScopeCapabilities({ projectId: projectId ?? '' });
  return useMemo(
    () =>
      projectId !== undefined &&
      worktreeId !== undefined &&
      capabilities.chatReadState !== false
        ? chatReadStateServices(projectId, worktreeId)
        : undefined,
    [projectId, worktreeId, capabilities.chatReadState],
  );
}
