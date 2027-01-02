import { narrowApprovalMode } from '@canopy/desktop-shared/lib/send-approval-narrowing';
import type {
  ChatSendMessageRequest,
  ScheduledActivity,
} from '@canopy/desktop-shared/types';
import type { PipelineAgentAuthor } from '@canopy/execution-engine/types/pipeline';
import { FAIL_CLOSED_APPROVAL_MODE } from '@canopy/protocol/approval-policy';
import {
  authorBotModeOrigins,
  unionStoredBotModeOrigins,
  type StoredBotModeOrigins,
} from '@canopy/protocol/bots/bot-mode-origins';
import type { PipelineSenderSource } from '../agent-messaging/sender-context';
import { sendingAutomationId } from '../canopy-runtime/agent-chat-send-attempt';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { runAgentAuthor } from '../lib/workflow-assistant-authorship';
import { executionOf } from './schedule-maker';

export const LIMITED_BOT_SCHEDULE_MODE = FAIL_CLOSED_APPROVAL_MODE;

type BotMadeSchedule = Pick<
  ScheduledActivity,
  'action' | 'agentAuthor' | 'agentScheduledSend'
>;

export function botsThatMade(
  schedule: BotMadeSchedule,
): StoredBotModeOrigins | undefined {
  const sent = schedule.agentScheduledSend?.provenance;
  return unionStoredBotModeOrigins(
    authorBotModeOrigins(runAgentAuthor(schedule.agentAuthor)),
    sent?.botModeOrigins,
    sent?.sender.kind === 'bot' ? [sent.sender.botId] : undefined,
  );
}

async function areBotsLimited(
  bots: StoredBotModeOrigins | undefined,
): Promise<boolean> {
  if (bots === undefined || bots.length === 0) return false;
  const { isAnyBotBelowAutopilot } =
    await import('../app-advisor/bot-mode-gate');
  return isAnyBotBelowAutopilot(bots);
}

export const isScheduleLimitedToAsk = (
  schedule: BotMadeSchedule,
  startedBy: StoredBotModeOrigins | undefined,
): Promise<boolean> =>
  areBotsLimited(unionStoredBotModeOrigins(botsThatMade(schedule), startedBy));

export async function noteScheduleContinuesRun(
  executionId: string,
  schedule: BotMadeSchedule,
  startedBy: StoredBotModeOrigins | undefined,
): Promise<void> {
  const { readStoredPipelineExecution } =
    await import('../pipelines/pipeline-worker-host');
  if ((await readStoredPipelineExecution(executionId)) === null) return;
  const { noteBotsBehindRun } = await import('../pipelines/run-bots');
  await noteBotsBehindRun(
    executionId,
    unionStoredBotModeOrigins(botsThatMade(schedule), startedBy),
  );
}

export function editorKeepingBots(
  editor: PipelineAgentAuthor,
  schedule: BotMadeSchedule,
): PipelineAgentAuthor {
  const botModeOrigins = unionStoredBotModeOrigins(
    authorBotModeOrigins(runAgentAuthor(schedule.agentAuthor)),
    editor.botModeOrigins,
  );
  return {
    ...editor,
    ...(botModeOrigins !== undefined && { botModeOrigins }),
  };
}

async function botsBehind(
  executionId: string | undefined,
): Promise<StoredBotModeOrigins | undefined> {
  if (executionId === undefined) return undefined;
  const { botsBehindRun } = await import('../pipelines/run-bots');
  return botsBehindRun(executionId);
}

async function isRunLimitedToAsk(
  scheduleId: string,
  executionId: string | undefined,
  carried: StoredBotModeOrigins | undefined,
): Promise<boolean> {
  const bots = unionStoredBotModeOrigins(
    carried,
    await botsBehind(executionId),
  );
  let schedule: BotMadeSchedule | undefined;
  try {
    const { getAutomationsService } = await import('./service');
    schedule = await getAutomationsService().savedSchedule(scheduleId);
  } catch (error) {
    logMainProcessWarn(
      `[schedule] Couldn't read which Bots made schedule ${scheduleId}, so its message goes by the Bots its run names`,
      error,
    );
  }
  return schedule
    ? isScheduleLimitedToAsk(schedule, bots)
    : areBotsLimited(bots);
}

export async function isMessageLimitedToAsk(
  message: Pick<
    ChatSendMessageRequest,
    'automationDispatch' | 'agentSenderProvenance'
  >,
): Promise<boolean> {
  const scheduleId = sendingAutomationId(message);
  return (
    scheduleId !== undefined &&
    isRunLimitedToAsk(
      scheduleId,
      executionOf(message),
      message.agentSenderProvenance?.botModeOrigins,
    )
  );
}

export async function isNewChatLimitedToAsk(
  source: PipelineSenderSource,
): Promise<boolean> {
  const scheduleId =
    source.kind === 'automation'
      ? source.automationId
      : source.automation?.automationId;
  return (
    scheduleId !== undefined &&
    isRunLimitedToAsk(
      scheduleId,
      source.kind === 'automation' ? undefined : source.executionId,
      source.botModeOrigins,
    )
  );
}

export function limitedToAsk<T extends ChatSendMessageRequest>(message: T): T {
  const { admittedApproval, approvalMode, turnOverride } = message;
  return {
    ...message,
    approvalMode: narrowApprovalMode(LIMITED_BOT_SCHEDULE_MODE, approvalMode),
    ...(turnOverride?.approvalMode && {
      turnOverride: {
        ...turnOverride,
        approvalMode: LIMITED_BOT_SCHEDULE_MODE,
      },
    }),
    ...(admittedApproval && {
      admittedApproval: {
        ...admittedApproval,
        approvalMode: LIMITED_BOT_SCHEDULE_MODE,
      },
    }),
  };
}
