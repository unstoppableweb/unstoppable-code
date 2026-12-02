/**
 * The custom Bot workspace's presentation rules (BOTS-09 slice 2,
 * 02-product-and-ux.md › Bot workspace, 07-primary-chat.md › Chat-style
 * transcript and Silent turns). Pure, so both the Bot renderer and the main
 * window read them the same way.
 */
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
  BOT_PRIMARY_SCOPE_ID,
  botIdForProjectId,
  isBotId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import {
  findSilentRuns,
  isSilentBackgroundReply,
  type BotSilentRun,
  type BotSilentTurn,
} from '@canopy/ui-shared/lib/bot-silent-runs';

/** The custom Bot a project names; `null` for the default Bot or a project. */
export function customBotIdForProject(projectId: string): BotId | null {
  const botId = botIdForProjectId(projectId);
  return botId === null || botId === APP_ADVISOR_BOT_ID ? null : botId;
}

/**
 * Whether a person can start a new chat tab in a scope. A Bot's Primary
 * scope, the Orchestrator's included (BOTS-20 slice 2), holds only its
 * Primary chat, and main refuses any other new tab there
 * (`assertBotChatScope`, CAN-7400 F2), so its tab strip offers no New Chat.
 * Every Bot's Tasks and every other project admit one.
 */
export function botScopeAdmitsNewChats(
  projectId: string,
  worktreeId: string,
): boolean {
  return !(
    worktreeId === BOT_PRIMARY_SCOPE_ID && botIdForProjectId(projectId) !== null
  );
}

/**
 * Whether a chat shows a custom Bot's Primary presentation: the Bot glyph
 * tab and the chat-style transcript. Only with Bots on, only in a custom
 * Bot's project, only on the tab main marks as the Primary. The default Bot
 * keeps its own workspace.
 */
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

/**
 * The Bot whose Primary presentation a project's chats show: the Bot glyph
 * on its Primary tab and beside the Primary's replies, the chat-style
 * transcript and the silent-turn fold (BOTS-09, 07-primary-chat.md). An
 * active custom Bot, or the Orchestrator while main lists its Primary chat,
 * which it does only with Bots on (BOTS-20). `null` for any other project.
 */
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

/**
 * The custom Bot the Bot renderer reported it shows (the window UI state's
 * `botId`), or `null` while it shows the default Bot or reported nothing
 * usable.
 */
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

/**
 * A finished turn whose reply was `[SILENCE]` to background input. A silent
 * reply to a person's own message shows in full with its "No reply" note.
 */
export function isSilentBackgroundTurn(group: TurnGroup): boolean {
  return isSilentBackgroundReply(silentTurn(group));
}

/**
 * The silent runs among transcript items, keyed by each member turn's user
 * message ID (every member of one run maps to the same object). Any other
 * item, a standalone message included, ends a run. The rules are shared
 * with the web's transcript (CAN-8412).
 */
export function findBotSilentRuns(
  items: readonly TurnGroupOrMessage[],
): ReadonlyMap<string, BotSilentRun> {
  return findSilentRuns(items, (item) =>
    item.kind === 'turn-group' ? silentTurn(item) : null,
  );
}
