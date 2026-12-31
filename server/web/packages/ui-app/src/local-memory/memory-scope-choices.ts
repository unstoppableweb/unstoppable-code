import type { BotId } from '@canopy/protocol/chat-targets';
import type { MemoryPanelScope } from './memory-model';

export interface MemoryScopeBot {
  readonly botId: BotId;
  readonly kind: 'default' | 'custom';
  readonly name: string;
  readonly deletedAt: string | null;
}

export interface MemoryScopeChoice {
  readonly value: string;
  readonly panelScope: MemoryPanelScope;
}

export interface MemoryScopeChoices {
  readonly user: MemoryScopeChoice;
  readonly bots: readonly MemoryScopeChoice[];
}

export const USER_MEMORY_CHOICE = 'user';

export function botMemoryScope(
  bot: Pick<MemoryScopeBot, 'botId' | 'name'>,
): MemoryPanelScope {
  return {
    scope: { scope: 'bot', botId: bot.botId },
    label: bot.name,
    savedFor: bot.name,
  };
}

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

export function chosenMemoryScope(
  choices: MemoryScopeChoices,
  value: string,
): MemoryScopeChoice {
  return choices.bots.find((choice) => choice.value === value) ?? choices.user;
}
