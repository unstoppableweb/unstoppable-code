import {
  type AutomationAction,
  type ChatAttachmentPromptContext,
  type FileReference,
  type ScheduledActivity,
  type ScheduledActivityRun,
} from '@canopy/desktop-shared/types';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { describeFiveFieldCron } from '@canopy/ui-shared/lib/cron-description';
import { workflowLimitWaitLabel } from '@canopy/desktop-shared/lib/automation-workflow-limit-wait';
import type { QueuedChatMessage } from '@/stores/chatStore';
import { formatUsageLimitTimeLabel } from './usage-limit-time-label';

export type UnsentScheduledMessage =
  | {
      readonly state: 'sending' | 'paused';
      readonly runId: string;
      readonly executionId?: string;
    }
  | {
      readonly state: 'not_sent' | 'maybe_sent' | 'unknown';
      readonly reason?: string;
      readonly attemptedMessageId?: string;
    };

export interface ScheduledQueuedMessage {
  automationId: string;
  activityName: string;
  chatId: string;
  chatTitle?: string;
  text: string;
  fileReferences?: FileReference[];
  attachmentPaths?: string[];
  attachmentPromptContexts?: ChatAttachmentPromptContext[];
  inputMode?: 'typed' | 'voice';
  scheduledAt: string;
  scheduleKind: 'one_time' | 'cron';
  scheduleExpression?: string;
  workflowPipelineId?: string;
  waitingLabel?: string;
  unsent?: UnsentScheduledMessage;
}

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

export function formatScheduledCadence(
  message: Pick<ScheduledQueuedMessage, 'scheduleKind' | 'scheduleExpression'>,
): string | null {
  if (message.scheduleKind !== 'cron') return null;
  const described = message.scheduleExpression
    ? describeFiveFieldCron(message.scheduleExpression)
    : null;
  return described ?? 'Recurring';
}

export function formatScheduledSendLabel(
  at: number | string | undefined,
): string | null {
  const nearLabel = formatUsageLimitTimeLabel(at);
  if (nearLabel === null || at === undefined) return null;
  const when = new Date(at);
  const now = new Date();
  const withinWeek = Math.abs(when.getTime() - now.getTime()) < SEVEN_DAYS_MS;
  const sameWeekdayOtherDate =
    when.getDay() === now.getDay() &&
    when.toDateString() !== now.toDateString();
  if (withinWeek && !sameWeekdayOtherDate) return nearLabel;
  return when.toLocaleString([], {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

export type ChatQueuedDisplayMessage =
  | { source: 'chat_queue'; message: QueuedChatMessage; index: number }
  | {
      source: 'scheduled_automation';
      automationId: string;
      text: string;
      fileReferences?: FileReference[];
      attachmentPaths?: string[];
      attachmentPromptContexts?: ChatAttachmentPromptContext[];
      inputMode?: 'typed' | 'voice';
      scheduledAt: string;
      activityName: string;
    };

export function getScheduledMessagesForChat(args: {
  activities: ScheduledActivity[];
  workspaceId: string;
  worktreeId: string;
  chatId: string;
  recentRuns?: readonly ScheduledActivityRun[];
}): ScheduledQueuedMessage[] {
  const { activities, workspaceId, worktreeId, chatId, recentRuns = [] } = args;
  const unsent = activities.flatMap((activity): ScheduledQueuedMessage[] => {
    const state = targetsWorktree(activity, workspaceId, worktreeId)
      ? unsentState(activity, recentRuns)
      : undefined;
    return state
      ? scheduledMessage(activity).map((message) => ({
          ...message,
          unsent: state,
        }))
      : [];
  });

  return [
    ...unsent.sort((left, right) =>
      left.scheduledAt.localeCompare(right.scheduledAt),
    ),
    ...getScheduledMessagesForWorktree({
      activities,
      workspaceId,
      worktreeId,
    }),
  ].filter((message) => message.chatId === chatId);
}

function attemptedIdOf({ unsent }: ScheduledQueuedMessage): string | undefined {
  return unsent && 'attemptedMessageId' in unsent
    ? unsent.attemptedMessageId
    : undefined;
}

export function attemptsInChat(
  messages: readonly ScheduledQueuedMessage[],
  chat: readonly { readonly id: string }[],
): string[] {
  return messages.flatMap((message) => {
    const id = attemptedIdOf(message);
    return id !== undefined && chat.some((saved) => saved.id === id)
      ? [id]
      : [];
  });
}

export function withoutAttempts(
  messages: ScheduledQueuedMessage[],
  arrived: readonly string[],
): ScheduledQueuedMessage[] {
  return arrived.length === 0
    ? messages
    : messages.filter((message) => {
        const id = attemptedIdOf(message);
        return id === undefined || !arrived.includes(id);
      });
}

function doubtfulRun(
  activityId: string,
  recentRuns: readonly ScheduledActivityRun[],
): Pick<ScheduledActivityRun, 'result'> | undefined {
  const runs = recentRuns
    .filter((run) => run.activityId === activityId)
    .sort((left, right) => right.startedAt.localeCompare(left.startedAt));
  const sent = runs.findIndex(({ status }) => status === 'success');
  return runs
    .slice(0, sent === -1 ? undefined : sent)
    .find(
      ({ status, result }) =>
        status === 'failure' &&
        result?.userMessageId === undefined &&
        result?.delivery !== 'not_sent',
    );
}

function unsentState(
  activity: ScheduledActivity,
  recentRuns: readonly ScheduledActivityRun[],
): UnsentScheduledMessage | undefined {
  if (
    activity.schedule.kind !== 'one_time' ||
    (activity.enabled && activity.nextRunAt) ||
    sessionPromptAction(activity)?.purpose === 'usage_limit_resume'
  )
    return undefined;
  const running = recentRuns.find(
    (run) => run.activityId === activity.id && run.status === 'running',
  );
  if (running) {
    const { userMessageId, pipelineExecutionId, delivery } =
      running.result ?? {};
    return userMessageId === undefined
      ? {
          state: delivery === 'paused' ? 'paused' : 'sending',
          runId: running.id,
          ...(pipelineExecutionId && { executionId: pipelineExecutionId }),
        }
      : undefined;
  }
  const { lastResult } = activity;
  if (!lastResult || lastResult.result?.userMessageId !== undefined)
    return undefined;
  const skippedUnasked =
    lastResult.status === 'skipped' && activity.ifCommand === undefined;
  if (lastResult.status !== 'failure' && !skippedUnasked) return undefined;
  const reason = lastResult.message?.trim();
  const certain = skippedUnasked || lastResult.result?.delivery === 'not_sent';
  const { unconfirmedSend } = lastResult;
  const doubtful = certain
    ? (doubtfulRun(activity.id, recentRuns) ??
      (unconfirmedSend && { result: unconfirmedSend }))
    : { result: lastResult.result };
  const attemptedMessageId = doubtful?.result?.attemptedMessageId;
  return {
    state: !doubtful
      ? 'not_sent'
      : doubtful.result?.delivery === 'unconfirmed'
        ? 'maybe_sent'
        : 'unknown',
    ...(reason && { reason }),
    ...(attemptedMessageId && { attemptedMessageId }),
  };
}

function sessionPromptAction(
  activity: ScheduledActivity,
): Extract<AutomationAction, { type: 'worktree_session_prompt' }> | undefined {
  const action = activity.ownedPipeline?.chatAction ?? activity.action;
  return action.type === 'worktree_session_prompt' ? action : undefined;
}

function targetsWorktree(
  activity: ScheduledActivity,
  workspaceId: string,
  worktreeId: string,
): boolean {
  const action = sessionPromptAction(activity);
  return (
    action !== undefined &&
    action.workspaceId === workspaceId &&
    (isBotProjectId(workspaceId) || action.worktreeId === worktreeId)
  );
}

function matchesWorktreeSessionPromptSchedule(
  activity: ScheduledActivity,
  workspaceId: string,
  worktreeId: string,
): boolean {
  if (!activity.enabled) return false;
  if (!targetsWorktree(activity, workspaceId, worktreeId)) return false;
  if (!activity.nextRunAt) return false;
  const next = new Date(activity.nextRunAt).getTime();
  return Number.isFinite(next);
}

export function hasScheduledMessagesForWorktree(
  activities: ScheduledActivity[],
  workspaceId: string,
  worktreeId: string,
): boolean {
  return activities.some((activity) =>
    matchesWorktreeSessionPromptSchedule(activity, workspaceId, worktreeId),
  );
}

export function getScheduledMessagesForWorktree(args: {
  activities: ScheduledActivity[];
  workspaceId: string;
  worktreeId: string;
}): ScheduledQueuedMessage[] {
  const { activities, workspaceId, worktreeId } = args;

  const matches = activities.filter((activity) =>
    matchesWorktreeSessionPromptSchedule(activity, workspaceId, worktreeId),
  );

  matches.sort((left, right) => {
    const leftMs = new Date(left.nextRunAt ?? '').getTime();
    const rightMs = new Date(right.nextRunAt ?? '').getTime();
    if (leftMs !== rightMs) return leftMs - rightMs;
    return left.id.localeCompare(right.id);
  });

  return matches.flatMap(scheduledMessage);
}

function scheduledMessage(
  activity: ScheduledActivity,
): ScheduledQueuedMessage[] {
  const action = sessionPromptAction(activity);
  if (action === undefined) return [];
  const { ownedPipeline, schedule } = activity;
  const waitingLabel = workflowLimitWaitLabel(activity);
  return [
    {
      automationId: activity.id,
      activityName: activity.name,
      chatId: action.chatId,
      ...(action.chatTitle ? { chatTitle: action.chatTitle } : {}),
      text: action.prompt,
      ...(action.fileReferences
        ? { fileReferences: action.fileReferences }
        : {}),
      ...(action.attachmentPaths
        ? { attachmentPaths: action.attachmentPaths }
        : {}),
      ...(action.attachmentPromptContexts
        ? { attachmentPromptContexts: action.attachmentPromptContexts }
        : {}),
      ...(action.inputMode ? { inputMode: action.inputMode } : {}),
      scheduledAt:
        activity.nextRunAt ??
        (schedule.kind === 'one_time' ? schedule.runAt : ''),
      scheduleKind: schedule.kind,
      ...(schedule.kind === 'cron'
        ? { scheduleExpression: schedule.expression }
        : {}),
      ...(ownedPipeline !== undefined && !ownedPipeline.chatEditable
        ? { workflowPipelineId: ownedPipeline.pipelineId }
        : {}),
      ...(waitingLabel === undefined ? {} : { waitingLabel }),
    },
  ];
}
