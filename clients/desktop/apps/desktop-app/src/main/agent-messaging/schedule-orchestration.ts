import { workflowAuthorForAgentChat } from '../lib/workflow-provenance-author';
import { randomUUID } from 'node:crypto';
import {
  parseProjectMessageControlAction,
  type ProjectsScheduleMessageAction,
  type ScheduledMessageReceipt,
} from '@canopy/desktop-shared/lib/chat-send-actions';
import {
  getNextAutomationTriggerRun,
  validateAutomationTrigger,
} from '@canopy/desktop-shared/lib/automations';
import {
  type AutomationTrigger,
  type ScheduledActivity,
} from '@canopy/desktop-shared/types';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import {
  canonicalSource,
  AgentChatSendError,
  type AgentChatSendContext,
} from './send-orchestration';
import { noteSenderContentShared } from './sender-lineage';
import { ContentLineageUnavailableError } from '../agent-secrets/content-lineage';
import {
  buildAgentSenderRequest,
  sendingTurnBotModeOrigins,
  isAgentSenderContextError,
} from './sender-context';
import { resolveAuthorizedChatTarget } from '../project-discovery/chat-target';
import { DiscoveryError } from '../project-discovery/errors';
import type { ProjectDiscoveryCaller } from '../project-discovery';
import { getAutomationsService } from '../automations/service';
import {
  AUTOMATION_TURN_SCHEDULE_ERROR,
  BOT_SCHEDULE_LIMIT_ERROR,
  SCHEDULE_CHANGE_STOPPED_ERROR,
  refusesAutomationTurnScheduleMutation,
} from '../automations/schedule-mutation-policy';

type AgentChatScheduleContext = Pick<
  AgentChatSendContext,
  'caller' | 'admission'
> & {
  /**
   * The calling turn's stop signal. Nothing asks the person before a message
   * is scheduled (headless, 2026-12-11), so a windowless turn schedules too;
   * a stopped turn schedules nothing.
   */
  signal?: AbortSignal;
};

/**
 * Capture trusted sender facts once; the automation revalidates them at
 * delivery. A root sender's admission is read now and again at delivery.
 */
export async function dispatchAgentChatSchedule(
  action: ProjectsScheduleMessageAction,
  context: AgentChatScheduleContext,
): Promise<{ receipt: ScheduledMessageReceipt; activity: ScheduledActivity }> {
  try {
    await noteSenderContentShared(context.caller);
    return await scheduleMessage(action, context);
  } catch (error) {
    if (isAgentSenderContextError(error)) {
      const hidden =
        error.code === 'owner_boundary' ||
        error.code === 'authorization_conflict';
      throw new AgentChatSendError(
        hidden ? 'not_found' : error.code,
        hidden ? 'The target chat is not available.' : error.message,
      );
    }
    if (error instanceof DiscoveryError)
      throw new AgentChatSendError(
        error.code === 'advisor_access_disabled'
          ? 'advisor_access_disabled'
          : 'not_found',
        'The target chat is not available.',
      );
    if (error instanceof ContentLineageUnavailableError)
      throw new AgentChatSendError('policy_blocked', error.message, error);
    throw error;
  }
}

/**
 * CAN-10290 R11s: a Bot may not schedule a message into a held task. Its
 * scheduled send is delivered on the native automation path, past `send()`'s
 * R11 check, so it is refused here, before anything is saved. A held store
 * that can't be read refuses too. Fixed text; nothing from the request.
 */
async function refuseBotScheduleToHeldTask(scope: {
  workspaceId: string;
  worktreeId: string;
}): Promise<void> {
  const { BOT_HELD_TASK_SCHEDULE_MESSAGE, isHeldBotTask } =
    await import('../bots/bot-work-limit');
  let held: boolean;
  try {
    held = await isHeldBotTask(scope.workspaceId, scope.worktreeId);
  } catch {
    throw new AgentChatSendError(
      'target_not_ready',
      "Whether this task is waiting for a free slot couldn't be read. Try again shortly.",
    );
  }
  if (held)
    throw new AgentChatSendError(
      'target_not_ready',
      BOT_HELD_TASK_SCHEDULE_MESSAGE,
    );
}

async function scheduleMessage(
  input: ProjectsScheduleMessageAction,
  context: AgentChatScheduleContext,
): Promise<{ receipt: ScheduledMessageReceipt; activity: ScheduledActivity }> {
  const trustedCaller = context.caller;
  const parsed = parseProjectMessageControlAction(input);
  if (!parsed.ok)
    throw new AgentChatSendError('validation_failed', parsed.message);
  if (parsed.action.type !== 'projects.schedule_message')
    throw new AgentChatSendError(
      'validation_failed',
      'Expected projects.schedule_message.',
    );
  const action = parsed.action;
  // A run sends now or not at all; scheduling stays an agent action.
  if (trustedCaller.kind === 'pipeline')
    throw new AgentChatSendError(
      'unsupported_action',
      'A pipeline cannot schedule a message.',
    );
  if (await refusesAutomationTurnScheduleMutation(trustedCaller.source))
    throw new AgentChatSendError(
      AUTOMATION_TURN_SCHEDULE_ERROR.code,
      AUTOMATION_TURN_SCHEDULE_ERROR.message,
    );
  const source = await canonicalSource(trustedCaller.source);
  if (
    (trustedCaller.kind === 'app_advisor') !==
    isBotProjectId(source.projectId)
  )
    throw new AgentChatSendError(
      'validation_failed',
      'The trusted sender runtime is inconsistent.',
    );
  const caller: ProjectDiscoveryCaller =
    trustedCaller.kind === 'app_advisor'
      ? { kind: 'app_advisor', chatId: source.chatId }
      : { kind: 'project_agent', ...source };
  const target = await resolveAuthorizedChatTarget(
    {
      projectId: action.projectId,
      taskId: action.taskId,
      chatId: action.chatId,
    },
    caller,
  );
  if (!target.acceptsInput)
    throw new AgentChatSendError(
      'not_found',
      'The target chat is not available.',
    );
  if (
    source.projectId === target.scope.workspaceId &&
    source.worktreeId === target.scope.worktreeId &&
    source.chatId === target.scope.chatId
  )
    throw new AgentChatSendError(
      'unsupported_action',
      'A chat cannot schedule a message to itself.',
    );
  await context.admission?.(target.scope);
  if (trustedCaller.kind === 'app_advisor')
    await refuseBotScheduleToHeldTask(target.scope);
  const trigger: AutomationTrigger = {
    kind: 'one_time',
    runAt: action.runAt,
    timezone: 'local',
  };
  const triggerError = validateAutomationTrigger(trigger);
  if (triggerError)
    throw new AgentChatSendError('validation_failed', triggerError);
  const next = getNextAutomationTriggerRun(trigger, new Date());
  if (!next)
    throw new AgentChatSendError(
      'validation_failed',
      'runAt must be in the future.',
    );
  const fields = await buildAgentSenderRequest(
    source,
    randomUUID(),
    target.scope.workspaceId,
    await sendingTurnBotModeOrigins(source),
  );
  if (!fields.agentSent || !fields.agentSenderProvenance)
    throw new AgentChatSendError(
      'validation_failed',
      'The scheduled sender context is incomplete.',
    );
  // Headless (2026-12-11, replacing CAN-7370's card): the schedule is saved
  // without asking, so a windowless turn can schedule a message. A stopped
  // turn still writes nothing.
  const name = action.name?.trim() ?? 'Scheduled message';
  if (context.signal?.aborted)
    throw new AgentChatSendError(
      SCHEDULE_CHANGE_STOPPED_ERROR.code,
      SCHEDULE_CHANGE_STOPPED_ERROR.message,
    );
  let expiredBeforeWrite = false;
  const result = await getAutomationsService().create(
    {
      name,
      enabled: true,
      schedule: trigger,
      action: {
        type: 'worktree_session_prompt',
        workspaceId: target.scope.workspaceId,
        worktreeId: target.scope.worktreeId,
        chatId: target.scope.chatId,
        prompt: action.text,
        purpose: 'scheduled_send',
        inputMode: action.inputMode ?? 'typed',
        chatTitle: target.title,
        ...action.attachments,
      },
    },
    {
      provenance: workflowAuthorForAgentChat(source),
      agentScheduledSend: {
        version: 1,
        agentSent: fields.agentSent,
        provenance: fields.agentSenderProvenance,
      },
      // Allow can arrive before runAt while the create is still queued.
      authorize: () => {
        expiredBeforeWrite = !getNextAutomationTriggerRun(trigger, new Date());
        return Promise.resolve(!expiredBeforeWrite);
      },
      botScheduleLimit: true,
    },
  );
  if (!result.ok && expiredBeforeWrite)
    throw new AgentChatSendError(
      'validation_failed',
      'runAt must be in the future.',
    );
  if (!result.ok && result.error === BOT_SCHEDULE_LIMIT_ERROR.message)
    throw new AgentChatSendError(
      BOT_SCHEDULE_LIMIT_ERROR.code,
      BOT_SCHEDULE_LIMIT_ERROR.message,
    );
  if (!result.ok)
    throw new AgentChatSendError('validation_failed', result.error);
  if (!result.activity)
    throw new AgentChatSendError(
      'validation_failed',
      'The scheduled message could not be created.',
    );
  const activity = result.activity;
  return {
    activity,
    receipt: {
      address: target.address,
      automationId: activity.id,
      name: activity.name,
      runAt: next.toISOString(),
      timezone: 'local',
      createdAt: activity.createdAt,
    },
  };
}
