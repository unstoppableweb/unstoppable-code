import { windowClientPresence } from '../lib/window-client-presence';
import type { ApprovalRequestEvent } from '@canopy/desktop-shared/types';
import { isBotsExperimentEnabled } from '../bots/gate';
import type { AgentSenderRuntimeSource } from '../agent-messaging/sender-context';
import type { SendableBrowserWindow } from '../lib/window-send';

export const AUTOMATION_TURN_SCHEDULE_ERROR = {
  code: 'unsupported_action',
  message: 'An automation run cannot create or change schedules.',
} as const;

export async function refusesAutomationTurnScheduleMutation(
  caller: AgentSenderRuntimeSource,
): Promise<boolean> {
  if (!isBotsExperimentEnabled()) return false;
  const [{ getChatQueueService }, { getClaudeTerminalSessionService }] =
    await Promise.all([
      import('../services/chat-queue-service'),
      import('../integration/claude-terminal-session-service'),
    ]);
  return (
    getChatQueueService().runningAutomationTurn(caller) ||
    getClaudeTerminalSessionService().runningAutomationTurn(caller)
  );
}

/**
 * CAN-7370 (BOTS-16c): why an agent's schedule change was not made. Every
 * refusal leaves the schedules as they were.
 */
export const SCHEDULE_CHANGE_NOT_APPROVED_ERROR = {
  code: 'authorization_conflict',
  message:
    'The person did not allow this schedule change, so nothing changed. Ask them before trying again.',
} as const;
export const SCHEDULE_CHANGE_UNASKABLE_ERROR = {
  code: 'authorization_conflict',
  message:
    'There was no window to ask the person about this schedule change, so nothing changed.',
} as const;
export const SCHEDULE_CHANGE_STOPPED_ERROR = {
  code: 'authorization_conflict',
  message:
    'The turn stopped before this schedule change was allowed, so nothing changed.',
} as const;

export type ScheduleChangeRefusal =
  | typeof SCHEDULE_CHANGE_NOT_APPROVED_ERROR
  | typeof SCHEDULE_CHANGE_UNASKABLE_ERROR
  | typeof SCHEDULE_CHANGE_STOPPED_ERROR;

export interface ScheduleChangeAsk {
  /** The chat whose card asks: the agent's own chat. */
  chat: AgentSenderRuntimeSource;
  getWindow: () => SendableBrowserWindow | null;
  provider?: ApprovalRequestEvent['provider'];
  /** The agent action, shown on the card, e.g. `automation.create`. */
  toolName: string;
  title: string;
  description: string;
  /** What the agent asked for, as the card's details. */
  inputSummary: string;
  toolUseId?: string;
  signal?: AbortSignal;
}

function liveWindow(
  getWindow: () => SendableBrowserWindow | null,
): SendableBrowserWindow | null {
  const window = getWindow();
  return window && !window.isDestroyed() && !window.webContents.isDestroyed()
    ? window
    : null;
}

/**
 * CAN-7370 (BOTS-16c, D13): asks the person in the agent's chat before an
 * agent creates, changes, turns off or removes a schedule, in every approval
 * mode. No mode, policy or saved rule answers this card, and it offers no
 * "always allow" (the CAN-7262 pattern). Only the person's Allow continues;
 * a denial, a missing window, a cancelled card or a stopped turn refuses.
 * Call it after the CAN-8084 refusal, so an unattended automation turn never
 * waits here, and before anything is written.
 */
export async function askBeforeScheduleChange(
  ask: ScheduleChangeAsk,
): Promise<{ ok: true } | { ok: false; error: ScheduleChangeRefusal }> {
  if (!isBotsExperimentEnabled()) return { ok: true };
  const { signal } = ask;
  const refuse = (
    error: ScheduleChangeRefusal,
  ): { ok: false; error: ScheduleChangeRefusal } => ({ ok: false, error });
  if (signal?.aborted) return refuse(SCHEDULE_CHANGE_STOPPED_ERROR);
  if (!liveWindow(ask.getWindow))
    return refuse(SCHEDULE_CHANGE_UNASKABLE_ERROR);
  const [
    { ApprovalRequestEndedError, requestApprovalDecision },
    { cancelApproval },
  ] = await Promise.all([
    import('../approvals/prompt-bridge'),
    import('../approvals/pending-approvals'),
  ]);
  if (signal?.aborted) return refuse(SCHEDULE_CHANGE_STOPPED_ERROR);
  let approvalId: string | undefined;
  const lifetime = new AbortController();
  const cancel = (): void => {
    if (approvalId) cancelApproval(approvalId, 'schedule_change_cancelled');
  };
  signal?.addEventListener('abort', cancel, { once: true });
  const { projectId, worktreeId, chatId } = ask.chat;
  let allowed: boolean;
  try {
    const result = await requestApprovalDecision({
      sessionKey: `schedule-change/${projectId}/${worktreeId}/${chatId}`,
      getWindow: () => liveWindow(ask.getWindow),
      // No suggestedTarget: the card offers no "always allow".
      event: {
        projectId,
        worktreeId,
        chatId,
        provider: ask.provider ?? 'claude',
        ...(ask.toolUseId ? { toolUseId: ask.toolUseId } : {}),
        title: ask.title,
        description: ask.description,
        details: {
          kind: 'tool',
          toolName: ask.toolName,
          inputSummary: ask.inputSummary,
        },
      },
      // No chat mode, policy or saved rule decides this prompt.
      revalidate: () => Promise.resolve('prompt'),
      onRegistered: (id) => {
        approvalId = id;
        if (signal?.aborted) cancel();
        // When the card's window closes, follow a replacement window that is
        // already there; with none, refuse instead of parking the turn until
        // a window opens again.
        const presence = windowClientPresence(ask.getWindow);
        const onDetached = (): void => {
          if (lifetime.signal.aborted) return;
          if (liveWindow(ask.getWindow)) watchWindow();
          else cancelApproval(id, 'approval_no_client');
        };
        const watchWindow = (): void => {
          void presence
            .whenDetached(lifetime.signal)
            .then(onDetached, onDetached);
        };
        watchWindow();
      },
    });
    // Only the person's answer allows; the decision's scope is ignored, so
    // nothing is remembered.
    allowed =
      result.kind === 'decision' &&
      result.by === 'client' &&
      result.decision.behavior === 'allow';
  } catch (error) {
    if (signal?.aborted) return refuse(SCHEDULE_CHANGE_STOPPED_ERROR);
    return refuse(
      error instanceof ApprovalRequestEndedError &&
        error.message === 'approval_no_client'
        ? SCHEDULE_CHANGE_UNASKABLE_ERROR
        : SCHEDULE_CHANGE_NOT_APPROVED_ERROR,
    );
  } finally {
    lifetime.abort();
    signal?.removeEventListener('abort', cancel);
  }
  if (signal?.aborted) return refuse(SCHEDULE_CHANGE_STOPPED_ERROR);
  return allowed ? { ok: true } : refuse(SCHEDULE_CHANGE_NOT_APPROVED_ERROR);
}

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
