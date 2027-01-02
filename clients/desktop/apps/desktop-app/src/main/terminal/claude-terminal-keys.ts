import type { ClaudeTerminalChatTarget } from './daemon-claude-terminal-chat-record';

export function chatKey({
  projectId,
  worktreeId,
  chatId,
}: ClaudeTerminalChatTarget): string {
  return JSON.stringify([projectId, worktreeId, chatId]);
}

export function noteKey(
  { projectId, worktreeId, chatId }: ClaudeTerminalChatTarget,
  inputId: string,
): string {
  return JSON.stringify([projectId, worktreeId, chatId, inputId]);
}
