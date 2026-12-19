// The Bot names a window's chat alerts show (CAN-8615).
//
// Either window may raise a Bot chat's alert (`mainWindowRaisesBotAlerts` in
// notifications.ts picks one, CAN-8640). Each window
// mounts the shared Bot identity directory, and BotChatNamesSync copies it
// here so non-React alert code can read it. Display data only: the Bot
// window's write admission stays in bot-write-admission.ts.
import { botTargetName } from '@canopy/protocol';
import {
  APP_ADVISOR_BOT_ID,
  botIdForProjectId,
} from '@canopy/protocol/chat-targets';
import type { BotIdentityDirectory } from '@canopy/ui-shared';
import { botsExperimentOn } from './bot-write-admission';

let windowBotDirectory: BotIdentityDirectory | null = null;

/** Records this window's Bot identity directory, `null` while it has none. */
export function setWindowBotIdentityDirectory(
  directory: BotIdentityDirectory | null,
): void {
  windowBotDirectory = directory;
}

/**
 * The name a Bot chat's alerts show: the Orchestrator for the default Bot, a
 * custom Bot's own name, and "a Bot" when this window cannot name it (Bots
 * off in Labs, the registry not read yet, or the Bot deleted), never the
 * Orchestrator's name.
 */
export function botChatName(projectId: string): string {
  return botTargetName(botIdForProjectId(projectId), (botId) =>
    botsExperimentOn() ? windowBotDirectory?.get(botId)?.name : undefined,
  );
}

/**
 * The name of a Bot a workflow's run or schedule names (CAN-10162 R5): the
 * Orchestrator's, a custom Bot's own, or null when this window can't name
 * it, so the words say "this Bot" instead of guessing.
 */
export function botNameForId(botId: string): string | null {
  if (botId === APP_ADVISOR_BOT_ID)
    return botTargetName(botId, (id) => windowBotDirectory?.get(id)?.name);
  return botsExperimentOn()
    ? (windowBotDirectory?.get(botId)?.name ?? null)
    : null;
}
