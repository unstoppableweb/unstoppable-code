import { recordBotSuggestion, recordBotWorkItemChange } from './work-telemetry';
import {
  BOT_WORK_UNAVAILABLE,
  executeBotWorkTool,
  type BotWorkToolCall,
  type BotWorkToolKey,
} from '@canopy/execution-engine/node/bot-tools/work';
import { CanopyOperationError } from '@canopy/core-runtime';
import { botIdForProjectId } from '@canopy/protocol/chat-targets';
import type { CanopyInjectedToolTextResult } from '../canopy-tools/core';
import { logMainProcessWarn } from '../lib/main-process-logging';

import { readDaemonTranscriptTail } from '../services/daemon-transcript-tail';
import {
  applyBotWorkInDaemon,
  claimBotSuggestionInDaemon,
  listBotWorkInDaemon,
} from '../lib/daemon-bots-route';
import { isBotWorkEnabled } from './bot-work-rollout';
import {
  currentBotWorkTurnMessageId,
  markBotWorkTurnReported,
} from './work-turns';

export async function runBotWorkTool(
  key: BotWorkToolKey,
  rawArgs: unknown,
  call: BotWorkToolCall,
  sessionHasTools: boolean,
): Promise<CanopyInjectedToolTextResult> {
  if (!sessionHasTools || !isBotWorkEnabled()) return BOT_WORK_UNAVAILABLE;
  const botId = botIdForProjectId(call.projectId);
  if (botId === null) return BOT_WORK_UNAVAILABLE;
  return executeBotWorkTool(key, botId, rawArgs, call, {
    apply: applyBotWorkInDaemon,
    list: listBotWorkInDaemon,
    claimSuggestion: claimBotSuggestionInDaemon,
    turnMessageId: () => currentBotWorkTurnMessageId(call),
    readTranscriptTail: (enough) => readDaemonTranscriptTail(call, enough),
    onItemSaved: (_item, report) => {
      markBotWorkTurnReported(call);
      recordBotWorkItemChange(botId, report);
    },
    onSuggestion: (result) => {
      if (result.granted) markBotWorkTurnReported(call);
      recordBotSuggestion(
        botId,
        result.granted
          ? { granted: true }
          : { granted: false, reason: result.reason },
      );
    },
    onRefused: (error, reason) =>
      logMainProcessWarn('[bots] A work tool call was refused.', {
        kind:
          error instanceof CanopyOperationError
            ? error.payload.kind
            : 'unknown',
        code:
          error instanceof CanopyOperationError
            ? (error.payload.code ?? null)
            : null,
        reason,
      }),
  });
}
