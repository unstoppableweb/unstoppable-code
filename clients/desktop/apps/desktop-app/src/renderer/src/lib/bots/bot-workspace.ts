/**
 * The custom Bot workspace's presentation rules (BOTS-09 slice 2,
 * 02-product-and-ux.md › Bot workspace, 07-primary-chat.md › Chat-style
 * transcript and Silent turns). Pure, so both the Bot renderer and the main
 * window read them the same way.
 */
import type {
  TurnGroup,
  TurnGroupOrMessage,
} from '@canopy/desktop-shared/lib/turn-utils';
import {
  APP_ADVISOR_BOT_ID,
  BOT_PRIMARY_SCOPE_ID,
  botIdForProjectId,
  isBotId,
  type BotId,
} from '@canopy/protocol/chat-targets';

/** The custom Bot a project names; `null` for the default Bot or a project. */
export function customBotIdForProject(projectId: string): BotId | null {
  const botId = botIdForProjectId(projectId);
  return botId === null || botId === APP_ADVISOR_BOT_ID ? null : botId;
}

/**
 * Whether a person can start a new chat tab in a scope. A custom Bot's
 * Primary scope holds only its Primary chat, and main refuses any other new
 * tab there (`assertBotChatScope`, CAN-7400 F2), so its tab strip offers no
 * New Chat. Its Tasks, the default Bot and every other project admit one.
 */
export function botScopeAdmitsNewChats(
  projectId: string,
  worktreeId: string,
): boolean {
  return !(
    worktreeId === BOT_PRIMARY_SCOPE_ID &&
    customBotIdForProject(projectId) !== null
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

/** A run of consecutive silent background turns, folded into one line. */
export interface BotSilentRun {
  /** The first turn's user message ID; the fold line renders there. */
  readonly headId: string;
  /** Every turn in the run, oldest first, by user message ID. */
  readonly memberIds: readonly string[];
}

/**
 * A finished turn whose reply was `[SILENCE]` to background input. A silent
 * reply to a person's own message shows in full with its "No reply" note.
 */
export function isSilentBackgroundTurn(group: TurnGroup): boolean {
  return (
    group.isComplete &&
    group.assistantMessages.some(
      (message) =>
        message.role === 'assistant' &&
        message.silent === true &&
        message.silentInput !== 'person',
    )
  );
}

/**
 * The silent runs among transcript items, keyed by each member turn's user
 * message ID (every member of one run maps to the same object). Any other
 * item, a standalone message included, ends a run.
 */
export function findBotSilentRuns(
  items: readonly TurnGroupOrMessage[],
): ReadonlyMap<string, BotSilentRun> {
  const runs = new Map<string, BotSilentRun>();
  let members: string[] = [];
  const close = (): void => {
    const headId = members[0];
    if (headId !== undefined) {
      const run: BotSilentRun = { headId, memberIds: members };
      for (const id of members) runs.set(id, run);
    }
    members = [];
  };
  for (const item of items) {
    if (item.kind === 'turn-group' && isSilentBackgroundTurn(item)) {
      members.push(item.userMessage.id);
    } else {
      close();
    }
  }
  close();
  return runs;
}
