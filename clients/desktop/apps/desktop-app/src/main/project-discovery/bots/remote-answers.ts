import { randomUUID } from 'node:crypto';
import type { PersistedChatMessage } from '@canopy/agent-transcript';
import { isRemoteBotDecisionAnswer } from '@canopy/core-runtime/node/bots/decisions';
import { isBotDecisionWatcher } from '@canopy/protocol/canopy-core';
import type { BotId } from '@canopy/protocol/chat-targets';
import { recordRemoteChatAnswer } from '../../canopy-runtime/daemon-chat-remote-answer-route';
import { listBotDecisionsInDaemon } from '../../lib/daemon-bots-route';
import { logMainProcessWarn } from '../../lib/main-process-logging';
import { chatStateConstructionRefusal } from '../../services/chat-state-construction-gate';

export interface AnswerReaderChat {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export async function markRemoteAnswerReader(
  reader: AnswerReaderChat,
): Promise<boolean> {
  const { projectId, worktreeId, chatId } = reader;
  try {
    await recordRemoteChatAnswer(
      { projectId, worktreeId, chatId },
      `decision-read:${randomUUID()}`,
      () => Promise.reject(chatStateConstructionRefusal()),
    );
    return true;
  } catch (error) {
    logMainProcessWarn(
      'Could not mark a chat that reads a decision answer from another device',
      error,
    );
    return false;
  }
}

export async function includesRemoteAnswer(
  botId: BotId | null,
  messages: readonly PersistedChatMessage[],
): Promise<boolean> {
  if (
    messages.some(({ watcherFired }) =>
      watcherFired?.combinedWatchers?.some(isBotDecisionWatcher),
    )
  )
    return true;
  const answers = messages.filter(({ watcherFired }) =>
    isBotDecisionWatcher(watcherFired),
  );
  if (answers.length === 0) return false;
  if (botId === null || answers.some(({ remoteInput }) => remoteInput === true))
    return true;
  try {
    const { decisions } = await listBotDecisionsInDaemon({
      botId,
      status: 'all',
    });
    const givenHere = new Set(
      decisions
        .flatMap((decision) => decision.answers)
        .filter((entry) => !isRemoteBotDecisionAnswer(entry))
        .map((entry) => entry.delivery.userMessageId),
    );
    return answers.some(({ id }) => !givenHere.has(id));
  } catch (error) {
    logMainProcessWarn(
      'Could not check where a decision answer in a chat was given',
      error,
    );
    return true;
  }
}
