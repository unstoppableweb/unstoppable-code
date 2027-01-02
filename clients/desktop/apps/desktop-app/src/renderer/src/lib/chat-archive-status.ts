import { useChatStore } from '@/stores/chatStore';

interface ChatEntryScope {
  readonly projectId: string;
  readonly worktreeId: string;
}

export function isLiveChat(scope: ChatEntryScope, chatId: string): boolean {
  return (
    useChatStore
      .getState()
      .worktreeChats[`${scope.projectId}/${scope.worktreeId}`]?.tabs.some(
        (tab) => tab.id === chatId,
      ) ?? false
  );
}

export async function isArchivedChat(
  scope: ChatEntryScope,
  chatId: string,
): Promise<boolean> {
  if (isLiveChat(scope, chatId)) return false;
  try {
    await useChatStore
      .getState()
      .loadTabsForTarget(scope.projectId, scope.worktreeId);
  } catch {}
  if (isLiveChat(scope, chatId)) return false;
  try {
    await useChatStore
      .getState()
      .loadArchivedChats(scope.projectId, scope.worktreeId);
  } catch {}
  return (
    useChatStore
      .getState()
      .archivedChats[`${scope.projectId}/${scope.worktreeId}`]?.some(
        (chat) => chat.chatId === chatId,
      ) ?? false
  );
}
