import { removeChatPluginDir } from '../lib/daemon-chat-plugin-route';

export function cleanupChatSkillPluginDir(
  projectId: string,
  worktreeId: string,
  chatId: string,
): void {
  void removeChatPluginDir({ projectId, worktreeId, chatId });
}

export function cleanupWorktreeChatPluginDirs(
  projectId: string,
  worktreeId: string,
): void {
  void removeChatPluginDir({ projectId, worktreeId });
}
