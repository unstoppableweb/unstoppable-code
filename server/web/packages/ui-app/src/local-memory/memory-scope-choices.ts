import type { BotId } from '@canopy/protocol/chat-targets';
import type { MemoryPanelScope } from './memory-model';

/** A registry row's fields the scope picker reads; `BotRecord` fits. */
export interface MemoryScopeBot {
  readonly botId: BotId;
  readonly kind: 'default' | 'custom';
  readonly name: string;
  readonly deletedAt: string | null;
}

/** One row of the Memory scope picker. */
export interface MemoryScopeChoice {
  /** The picker value: `user`, or `bot:` and the Bot ID. */
  readonly value: string;
  readonly panelScope: MemoryPanelScope;
}

export interface MemoryScopeChoices {
  readonly user: MemoryScopeChoice;
  /** The default Bot first, then the registry's order; never a deleted Bot. */
  readonly bots: readonly MemoryScopeChoice[];
}

export const USER_MEMORY_CHOICE = 'user';

/** A Bot's memory as the Memory panel lists it, named by the Bot. */
export function botMemoryScope(
  bot: Pick<MemoryScopeBot, 'botId' | 'name'>,
): MemoryPanelScope {
  return {
    scope: { scope: 'bot', botId: bot.botId },
    label: bot.name,
    savedFor: bot.name,
  };
}

/**
 * The picker's rows: the person's own memories, then each live Bot. `bots`
 * is `null` while the host lists no Bots (Bots off in Labs), so the picker
 * has only the person's row.
 */
export function memoryScopeChoices(
  userScope: MemoryPanelScope,
  bots: readonly MemoryScopeBot[] | null,
): MemoryScopeChoices {
  const live = (bots ?? []).filter((bot) => !bot.deletedAt);
  const ordered = [
    ...live.filter((bot) => bot.kind === 'default'),
    ...live.filter((bot) => bot.kind !== 'default'),
  ];
  return {
    user: { value: USER_MEMORY_CHOICE, panelScope: userScope },
    bots: ordered.map((bot) => ({
      value: `bot:${bot.botId}`,
      panelScope: botMemoryScope(bot),
    })),
  };
}

/**
 * The chosen row, or the person's own when the chosen Bot is gone (deleted,
 * or Bots turned off in Labs).
 */
export function chosenMemoryScope(
  choices: MemoryScopeChoices,
  value: string,
): MemoryScopeChoice {
  return choices.bots.find((choice) => choice.value === value) ?? choices.user;
}
