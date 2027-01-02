import { markClaudeSessionsForModAdmissionChange } from '@canopy/desktop-shared/node/agent/session/session-manager';
import { logMainProcessWarn } from './main-process-logging';

export async function reloadClaudeChatsForModChange(
  scope: 'skipped' | 'all',
): Promise<void> {
  try {
    const terminals =
      await import('../integration/claude-terminal-session-service');
    markClaudeSessionsForModAdmissionChange(scope);
    terminals
      .getClaudeTerminalSessionService()
      .relaunchForModAdmissionChange(scope);
  } catch (error) {
    logMainProcessWarn(
      `Claude chats were not reloaded after a Mod change: ${String(error)}`,
    );
  }
}
