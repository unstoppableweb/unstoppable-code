import { isBotsExperimentEnabled } from '../bots/gate';
import type { AgentSenderRuntimeSource } from '../agent-messaging/sender-context';
import type { DesktopEnvironmentRuntime } from '../agent-actions/desktop-environment-port';

export const AUTOMATION_TURN_SCHEDULE_ERROR = {
  code: 'unsupported_action',
  message: 'A workflow run cannot create or change schedules.',
} as const;

export async function refusesAutomationTurnScheduleMutation(
  caller: AgentSenderRuntimeSource,
): Promise<boolean> {
  if (!isBotsExperimentEnabled()) return false;
  return isRunningAutomationTurn(caller);
}

export async function isRunningAutomationTurn(
  caller: AgentSenderRuntimeSource,
  runtime?: () => DesktopEnvironmentRuntime,
): Promise<boolean> {
  const [{ runningAutomationQueueTurn }, { getClaudeTerminalSessionService }] =
    await Promise.all([
      import('../agent-actions/desktop-environment-port'),
      import('../integration/claude-terminal-session-service'),
    ]);
  return (
    (await runningAutomationQueueTurn(caller, runtime)) ||
    getClaudeTerminalSessionService().runningAutomationTurn(caller)
  );
}

export const SCHEDULE_CHANGE_STOPPED_ERROR = {
  code: 'authorization_conflict',
  message: 'The turn stopped before this schedule change, so nothing changed.',
} as const;

export const BOT_SCHEDULE_LIMIT = 50;

export const BOT_SCHEDULE_LIMIT_ERROR = {
  code: 'quota_exceeded',
  message: `A Bot can have at most ${BOT_SCHEDULE_LIMIT} enabled schedules that target it or that it made. Turn off or remove one of its schedules first.`,
} as const;
