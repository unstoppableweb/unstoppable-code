import type { BotsSnapshot } from '@canopy/app-core';
import { findActiveCustomBot } from '@canopy/app-state/bots';
import type { BotRecord } from '@canopy/protocol/canopy-core/core';
import type {
  TurnGroup,
  TurnGroupOrMessage,
} from '@canopy/desktop-shared/lib/turn-utils';
import {
  APP_ADVISOR_BOT_ID,
  APP_ADVISOR_PROJECT_ID,
  botIdForProjectId,
  isBotId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import {
  findSilentRuns,
  type BotSilentRun,
  type BotSilentTurn,
} from '@canopy/ui-shared/lib/bot-silent-runs';

export function customBotIdForProject(projectId: string): BotId | null {
  const botId = botIdForProjectId(projectId);
  return botId === null || botId === APP_ADVISOR_BOT_ID ? null : botId;
}

export function isCustomBotPrimaryChat(
  projectId: string,
  role: 'primary' | undefined,
  botsEnabled: boolean,
): boolean {
  return (
    botsEnabled &&
    role === 'primary' &&
    customBotIdForProject(projectId) !== null
  );
}

export function findPrimaryPresentationBot(
  snapshot: BotsSnapshot,
  projectId: string | null,
): BotRecord | null {
  if (projectId === null) return null;
  if (projectId !== APP_ADVISOR_PROJECT_ID)
    return findActiveCustomBot(snapshot, customBotIdForProject(projectId));
  if (snapshot.status !== 'ready') return null;
  return (
    snapshot.bots.find(
      (bot) =>
        bot.botId === APP_ADVISOR_BOT_ID &&
        bot.kind === 'default' &&
        bot.primaryChatId !== null,
    ) ?? null
  );
}

export function readShownCustomBotId(slice: unknown): BotId | null {
  if (typeof slice !== 'object' || slice === null || Array.isArray(slice))
    return null;
  const botId: unknown = Reflect.get(slice, 'botId');
  return typeof botId === 'string' &&
    isBotId(botId) &&
    botId !== APP_ADVISOR_BOT_ID
    ? botId
    : null;
}

export type { BotSilentRun };

function silentTurn(group: TurnGroup): BotSilentTurn {
  return {
    id: group.userMessage.id,
    complete: group.isComplete,
    replies: group.assistantMessages,
  };
}

export function findBotSilentRuns(
  items: readonly TurnGroupOrMessage[],
): ReadonlyMap<string, BotSilentRun> {
  return findSilentRuns(items, (item) =>
    item.kind === 'turn-group' ? silentTurn(item) : null,
  );
}
