/**
 * User stops of a cloud chat's agent tasks (CAN-5205): one task, or every
 * background task of the chat's session; and resuming paused wake turns
 * (CAN-5279). Core resolves the session and the
 * stop-all targets from its own registry; nothing here trusts a caller id
 * beyond the task the user pressed Stop on.
 */
import type { BackgroundTaskStopOutcome } from '@canopy/app-core';
import { CoreApiError, getCoreFacade } from '@/lib/agentic-core/core-facade';
import { isCloudAgentTasksEnabledForChat } from '@/lib/feature-flags/cloud-agent-tasks';
import {
  AGENT_TASK_NOT_STOPPABLE,
  NO_AGENT_TASK_CONTROLS,
  type CoreAgentTaskControls,
  type CoreAgentTaskStopOutcome,
} from './agent-task-stop-wire';
import { CloudNotFoundError } from './cloud-errors';
import type { OwnedChat } from './cloud-service';

export type CloudAgentTaskStopResult =
  | { readonly kind: 'outcome'; readonly outcome: BackgroundTaskStopOutcome }
  | { readonly kind: 'not-found' }
  | { readonly kind: 'not-stoppable' };

export type CloudAgentTaskStopAllResult =
  | {
      readonly kind: 'receipt';
      readonly stopped: readonly string[];
      readonly alreadyFinished: readonly string[];
      readonly sessionEnded: boolean;
    }
  | { readonly kind: 'not-found' }
  | { readonly kind: 'not-stoppable' };

const STOP_OUTCOMES: Record<
  CoreAgentTaskStopOutcome,
  BackgroundTaskStopOutcome
> = {
  stopped: 'stopped',
  already_finished: 'already-finished',
  session_ended: 'session-ended',
};

type ChatTaskTarget = Pick<
  OwnedChat,
  'accountId' | 'coreAgentSessionId' | 'chatId' | 'ownerRoutingUser'
>;

function sessionOf(chat: ChatTaskTarget): string {
  if (chat.coreAgentSessionId === '') {
    throw new CloudNotFoundError(`cloud chat ${chat.chatId} has no session`);
  }
  return chat.coreAgentSessionId;
}

function refusal(
  error: unknown,
): { readonly kind: 'not-found' } | { readonly kind: 'not-stoppable' } {
  if (error instanceof CoreApiError) {
    if (error.status === 404) return { kind: 'not-found' };
    if (error.status === 409 && error.code === AGENT_TASK_NOT_STOPPABLE)
      return { kind: 'not-stoppable' };
  }
  throw error;
}

/**
 * The stop routes the chat may offer: Core's own capabilities, and only
 * while the chat shows agent tasks at all.
 */
export async function readChatAgentTaskControls(
  chat: ChatTaskTarget,
): Promise<CoreAgentTaskControls> {
  if (chat.coreAgentSessionId === '') return NO_AGENT_TASK_CONTROLS;
  if (!(await isCloudAgentTasksEnabledForChat(chat)))
    return NO_AGENT_TASK_CONTROLS;
  return getCoreFacade().getAgentTaskControls(
    chat.accountId,
    chat.coreAgentSessionId,
  );
}

export async function stopChatAgentTask(
  chat: ChatTaskTarget,
  taskId: string,
): Promise<CloudAgentTaskStopResult> {
  const sessionId = sessionOf(chat);
  try {
    const receipt = await getCoreFacade().stopAgentTask(
      chat.accountId,
      sessionId,
      taskId,
    );
    return { kind: 'outcome', outcome: STOP_OUTCOMES[receipt.outcome] };
  } catch (error) {
    return refusal(error);
  }
}

export async function stopAllChatAgentTasks(
  chat: ChatTaskTarget,
): Promise<CloudAgentTaskStopAllResult> {
  const sessionId = sessionOf(chat);
  try {
    const receipt = await getCoreFacade().stopAllAgentTasks(
      chat.accountId,
      sessionId,
    );
    return {
      kind: 'receipt',
      stopped: receipt.stopped,
      alreadyFinished: receipt.alreadyFinished,
      sessionEnded: receipt.sessionEnded,
    };
  } catch (error) {
    return refusal(error);
  }
}

export type CloudWakeResumeResult =
  | { readonly kind: 'resumed' }
  | { readonly kind: 'not-found' };

/**
 * Lets Core start wake turns again for the chat's session after it paused
 * them (CAN-5279, security B8). Core answers for its own session; the
 * request carries nothing else.
 */
export async function resumeChatWakes(
  chat: ChatTaskTarget,
): Promise<CloudWakeResumeResult> {
  const sessionId = sessionOf(chat);
  if (!(await isCloudAgentTasksEnabledForChat(chat)))
    return { kind: 'not-found' };
  try {
    await getCoreFacade().resumeAgentSessionWakes(chat.accountId, sessionId);
    return { kind: 'resumed' };
  } catch (error) {
    if (error instanceof CoreApiError && error.status === 404)
      return { kind: 'not-found' };
    throw error;
  }
}
