import { isBotsExperimentEnabled } from '../bots/gate';
import type { AgentSenderRuntimeSource } from '../agent-messaging/sender-context';
import type { DesktopEnvironmentRuntime } from '../agent-actions/desktop-environment-port';

export const AUTOMATION_TURN_SCHEDULE_ERROR = {
  code: 'unsupported_action',
  message: 'An automation run cannot create or change schedules.',
} as const;

export async function refusesAutomationTurnScheduleMutation(
  caller: AgentSenderRuntimeSource,
  runtime?: () => DesktopEnvironmentRuntime,
): Promise<boolean> {
  if (!isBotsExperimentEnabled()) return false;
  return isRunningAutomationTurn(caller, runtime);
}

/**
 * Whether the caller's chat is running a routine's turn or its watcher
 * follow-up: nobody is watching it (CAN-8084, CAN-9953). Under the daemon
 * route the queue's answer comes from core-daemon (CAN-9910 row 35).
 */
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

/**
 * Why an agent's schedule change was not made. Nothing asks the person
 * first (headless, 2026-12-11, replacing CAN-7370's card); the person's Stop
 * still refuses, leaving the schedules as they were.
 */
export const SCHEDULE_CHANGE_STOPPED_ERROR = {
  code: 'authorization_conflict',
  message: 'The turn stopped before this schedule change, so nothing changed.',
} as const;

/**
 * CAN-8174 (BOTS-16): the most enabled schedules an agent's write may leave
 * one Bot with, counting each schedule that targets the Bot or that the Bot
 * made once. The 50th is allowed and the 51st refused.
 */
export const BOT_SCHEDULE_LIMIT = 50;

/**
 * The limit's refusal. It names only the limit: never which schedules count,
 * how many there are, or whose they are, since the count spans schedules the
 * caller may not see.
 */
export const BOT_SCHEDULE_LIMIT_ERROR = {
  code: 'quota_exceeded',
  message: `A Bot can have at most ${BOT_SCHEDULE_LIMIT} enabled schedules that target it or that it made. Turn off or remove one of its schedules first.`,
} as const;
