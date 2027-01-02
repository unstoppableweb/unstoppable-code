import { createHash } from 'node:crypto';
import type { ChatSendMessageRequest } from '@canopy/desktop-shared/types';
import {
  parseBotModeOrigins,
  unionStoredBotModeOrigins,
} from '@canopy/protocol/bots/bot-mode-origins';
import { chatSendCommandId } from '@canopy/protocol/canopy-core';
import { logMainProcessInfo } from '../lib/main-process-logging';
import { isChatStateConstructionAdmitted } from '../services/chat-state-construction-gate';
import {
  savedScheduleSettings,
  type AutomationChatFacts,
  type AutomationSendOptions,
  type sendAutomationInCoreDaemon,
} from './automation-chat-send';

type AgentScheduleRequest = Parameters<typeof sendAutomationInCoreDaemon>[0];
type Provenance = NonNullable<ChatSendMessageRequest['agentSenderProvenance']>;

function namingEveryBot(
  { botModeOrigins: sendersOwn, ...provenance }: Provenance,
  {
    botModeOrigins: ofTheRun,
    botModeOriginsUnrecorded: unrecorded,
  }: AgentScheduleRequest,
): Provenance {
  const union = parseBotModeOrigins(
    unionStoredBotModeOrigins(sendersOwn, ofTheRun),
  );
  return unrecorded === undefined &&
    sendersOwn !== undefined &&
    union.kind === 'set'
    ? { ...provenance, botModeOrigins: union.origins }
    : provenance;
}

export async function sendAgentScheduleInCoreDaemon(
  request: AgentScheduleRequest,
  options: AutomationSendOptions,
  { asks, changesChatSettings, settingsToSave }: AutomationChatFacts,
  savedExecutionContext = 'personal',
): Promise<{ chatId: string } | undefined> {
  const {
    projectId,
    worktreeId,
    chatId,
    userMessageId,
    agentSent,
    agentSenderProvenance,
    hiddenContext,
    fileReferences,
    attachmentPaths,
    attachmentPromptContexts,
  } = request;
  if (
    isChatStateConstructionAdmitted() ||
    !chatId ||
    !agentSent ||
    !agentSenderProvenance ||
    request.approvalMode !== undefined ||
    options.executionContext !== savedExecutionContext ||
    (changesChatSettings && !settingsToSave)
  )
    return undefined;
  const provenance = namingEveryBot(agentSenderProvenance, request);
  const { botModeOrigins } = provenance;
  if (
    settingsToSave &&
    !(await savedScheduleSettings(
      { ...request, chatId, botModeOrigins },
      settingsToSave,
      options,
    ))
  )
    return undefined;
  const { AgentSendKeptInAppError, sendAgentChatOnDaemonRows } =
    await import('../services/agent-chat-hosted-send');
  try {
    const sent = await sendAgentChatOnDaemonRows(
      {
        schemaVersion: 1,
        commandId: chatSendCommandId(chatId, userMessageId, (input) =>
          createHash('sha256').update(input).digest('hex'),
        ),
        projectId,
        worktreeId,
        command: {
          type: 'chat.send_message',
          chatId,
          userMessageId,
          text: request.text,
          inputMode: request.inputMode,
          agentSent,
          agentSenderProvenance: provenance,
          hiddenContext,
          ...(fileReferences?.length && { fileReferences }),
          ...(attachmentPaths?.length && { attachmentPaths }),
          ...(attachmentPromptContexts?.length && { attachmentPromptContexts }),
          automationDispatch: {
            version: 1,
            automationName: request.automationName ?? 'Scheduled message',
            scheduleId: request.nativeAutomationScheduleId,
            executionContext: options.executionContext,
            presentation: request.preserveActiveTab
              ? 'background'
              : 'foreground',
          },
        },
      },
      { beforeCommit: options.beforeCommit },
      { onlyInCoreDaemon: true, limited: asks },
    );
    if (sent.outcome !== 'applied' && sent.outcome !== 'already_applied')
      throw new Error(sent.reason ?? 'The scheduled message was not sent.');
    return { chatId };
  } catch (error) {
    if (!(error instanceof AgentSendKeptInAppError)) throw error;
    logMainProcessInfo(
      `[automations] core-daemon can't run the message an agent scheduled for chat ${chatId}`,
      { reason: error.reason },
    );
    return undefined;
  }
}
