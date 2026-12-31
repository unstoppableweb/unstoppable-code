import { useMemo } from 'react';
import { PIPELINE_EDITOR_PROJECT_ID } from '@canopy/desktop-shared/types';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { useChatStore } from '@/stores/chatStore';
import { worktreeKey } from '@/stores/chat/utils';
import { useScopeCapabilities } from '@/hooks/useScopeCapabilities';
import { awaitsPairedUnreadCommit } from '@/stores/chat/slices/attention';

export interface ChatReadStateServices {
  getChatReadState: (chatTabId: string) => 'read' | 'unread' | undefined;
  onSetChatUnread: (chatTabId: string, unread: boolean) => void;
}

const EMBEDDED_CHAT_SCOPES: ReadonlySet<string> = new Set([
  PIPELINE_EDITOR_PROJECT_ID,
]);

export function chatReadStateServices(
  projectId: string,
  worktreeId: string,
): ChatReadStateServices | undefined {
  if (isBotProjectId(projectId) || EMBEDDED_CHAT_SCOPES.has(projectId))
    return undefined;
  return {
    getChatReadState: (chatTabId): 'read' | 'unread' | undefined => {
      const state = useChatStore.getState();
      const tab = state.worktreeChats[
        worktreeKey({ projectId, worktreeId })
      ]?.tabs.find((candidate) => candidate.id === chatTabId);
      if (!tab) return undefined;
      if (awaitsPairedUnreadCommit(state, { projectId, worktreeId }, tab.id))
        return undefined;
      return tab.unread === true ? 'unread' : 'read';
    },
    onSetChatUnread: (chatTabId, unread): void => {
      useChatStore
        .getState()
        .setChatUnread(projectId, worktreeId, chatTabId, unread);
    },
  };
}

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
