import { saveOpenChatDrafts } from '@/lib/chatDrafts';
import { isWebCoreScope } from '@/lib/chat-authority';
import {
  isWebCoreCoworkOnline,
  subscribeWebCoreCoworkDirectory,
} from '@/lib/cowork-directory';
import { closeWebCoreChatBackend } from '@/stores/chat/web-core';
import { splitWorktreeKey } from '@/stores/chat/utils';
import { useChatStore } from '@/stores/chatStore';
import { installWebCoreAgentTasksPublisher } from './web-core-agent-tasks-publisher';
import { installCloudDelegationTranscripts } from './cloud-delegation-transcripts';
import {
  deletedChatsKeptThroughOffline,
  deletedTasksKeptThroughOffline,
  installCloudTaskDeletionHandler,
  rekeepDeletedChats,
  remarkDeletedTasks,
} from './cloud-task-deletion';

let installed = false;

export function ensureCloudScopeLifecycle(): void {
  if (installed) return;
  installed = true;
  installWebCoreAgentTasksPublisher();
  installCloudTaskDeletionHandler();
  installCloudDelegationTranscripts();
  subscribeWebCoreCoworkDirectory(() => {
    if (isWebCoreCoworkOnline()) return;
    const deleted = deletedTasksKeptThroughOffline();
    const deletedChats = deletedChatsKeptThroughOffline();
    const keep = new Set(
      deleted.map((scope) => `${scope.projectId}/${scope.worktreeId}`),
    );
    closeWebCoreChatBackend();
    remarkDeletedTasks(deleted);
    rekeepDeletedChats(deletedChats);
    saveOpenChatDrafts();
    const chatStore = useChatStore.getState();
    for (const [key, chats] of Object.entries(chatStore.worktreeChats)) {
      const { projectId, worktreeId } = splitWorktreeKey(key);
      if (!isWebCoreScope(projectId) || keep.has(key)) continue;
      const drafts = chats.tabs.flatMap((tab) => {
        const draft = chatStore.tabDrafts[tab.id];
        return draft === undefined ? [] : [{ tabId: tab.id, draft }];
      });
      chatStore.releaseChatScopeRevisioned(projectId, worktreeId);
      chatStore.cleanupWorktree(projectId, worktreeId);
      for (const { tabId, draft } of drafts) {
        chatStore.saveTabDraft(tabId, draft);
      }
    }
  });
}
