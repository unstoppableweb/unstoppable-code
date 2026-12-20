import { removeChatPluginDir } from '../lib/daemon-chat-plugin-route';

/*
 * Chat plugin directories are generated cache/state under
 * `<data>/chat-plugins`, which core-daemon alone writes (CAN-9911). These
 * keep their synchronous, never-throwing shape for session teardown and
 * worktree archival: the removal is handed to the daemon, and a failure
 * (an unavailable daemon, an unresolvable Windows reparse point) is logged
 * and never blocks the caller.
 */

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
