import {
  ClaudeTerminalLaunchError,
  type AgentProviderAuthStatus,
} from '@canopy/desktop-shared/types';

const CLI_MISSING = 'Claude CLI is not installed.';

export function claudeTerminalAuthRefusal(
  status: AgentProviderAuthStatus,
): ClaudeTerminalLaunchError | null {
  if (status.authenticated) return null;
  if (status.error === CLI_MISSING)
    return new ClaudeTerminalLaunchError(
      'claude_not_authenticated',
      CLI_MISSING,
    );
  if (status.probeFailed === true) return null;
  return new ClaudeTerminalLaunchError(
    'claude_not_authenticated',
    'Claude is not authenticated. Log in from Settings before using terminal mode.',
  );
}
