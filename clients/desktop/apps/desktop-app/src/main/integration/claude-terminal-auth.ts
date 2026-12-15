import {
  ClaudeTerminalLaunchError,
  type AgentProviderAuthStatus,
} from '@canopy/desktop-shared/types';

const CLI_MISSING = 'Claude CLI is not installed.';

/**
 * The refusal a terminal launch gets for this auth answer; null launches.
 * Only a confirmed sign-out asks for a sign-in: an answer that could not
 * verify the account (`probeFailed`) launches, and Claude Code handles its
 * own sign-in. A missing CLI still refuses.
 */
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

/**
 * The refusal message a Claude Worker launch or retry gets for this auth
 * answer; null launches. As for the terminal, only a confirmed sign-out asks
 * for a sign-in: an answer that could not verify the account launches, and
 * a missing CLI still refuses.
 */
export function claudeWorkerAuthRefusal(
  status: AgentProviderAuthStatus,
): string | null {
  if (status.authenticated) return null;
  if (status.error === CLI_MISSING) return CLI_MISSING;
  if (status.probeFailed === true) return null;
  return 'Claude is not authenticated. Log in from Settings before using Claude Workers.';
}
