import { botTargetName } from '@canopy/protocol';
import {
  APP_ADVISOR_BOT_ID,
  botIdForProjectId,
} from '@canopy/protocol/chat-targets';
import type { BotIdentityDirectory } from '@canopy/ui-shared';
import { botsExperimentOn } from './bot-write-admission';

let windowBotDirectory: BotIdentityDirectory | null = null;

export function setWindowBotIdentityDirectory(
  directory: BotIdentityDirectory | null,
): void {
  windowBotDirectory = directory;
}

export function botChatName(projectId: string): string {
  return botTargetName(botIdForProjectId(projectId), (botId) =>
    botsExperimentOn() ? windowBotDirectory?.get(botId)?.name : undefined,
  );
}

export function botNameForId(botId: string): string | null {
  if (botId === APP_ADVISOR_BOT_ID)
    return botTargetName(botId, (id) => windowBotDirectory?.get(id)?.name);
  return botsExperimentOn()
    ? (windowBotDirectory?.get(botId)?.name ?? null)
    : null;
}
