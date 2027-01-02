import { isLiveClaudeTerminal } from '../integration/claude-terminal-liveness';
import { resolveWorktreeTargetIds } from '../lib/resolve-worktree';
import {
  assertDaemonCanStartClaudeTerminal,
  reserveDaemonClaudeTerminalSlot,
} from './daemon-claude-terminal-bot-target';
import { usesDaemonClaudeTerminalHooks } from './daemon-claude-terminal-hook-route';
import { resolveClaudeTerminalLaunchRoute } from './daemon-claude-terminal-launch-route';

export async function assertClaudeTerminalCanOpen(chat: {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}): Promise<void> {
  if (
    !usesDaemonClaudeTerminalHooks(chat, resolveClaudeTerminalLaunchRoute()())
  )
    return;
  try {
    await assertDaemonCanStartClaudeTerminal(chat);
    if (resolveWorktreeTargetIds(chat.projectId, chat.worktreeId) !== null)
      reserveDaemonClaudeTerminalSlot(chat)();
  } catch (error) {
    const { getClaudeTerminalSessionService } =
      await import('../integration/claude-terminal-session-service');
    const service = getClaudeTerminalSessionService();
    const { projectId, worktreeId, chatId } = chat;
    if (
      service.isLaunching(projectId, worktreeId, chatId) ||
      isLiveClaudeTerminal(service.getState(projectId, worktreeId, chatId))
    )
      return;
    throw error;
  }
}
