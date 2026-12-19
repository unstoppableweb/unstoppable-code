import { isBotLive, type BotLivenessSource } from './bot-liveness';

/** The registry fields the Bots section reads; `BotRecord` fits. */
export interface BotsSectionSource extends BotLivenessSource {
  readonly botId: string;
  readonly kind: 'default' | 'custom';
  readonly name: string;
  readonly showInSidebar: boolean;
  readonly pinnedToTop: boolean;
}

/** Bots by name, case-insensitively, then by ID. */
export function compareBotsByName(
  a: Pick<BotsSectionSource, 'botId' | 'name'>,
  b: Pick<BotsSectionSource, 'botId' | 'name'>,
): number {
  return (
    a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) ||
    a.botId.localeCompare(b.botId)
  );
}

/**
 * The Bots section's rows (decisions D1, N8), the one rule for every surface
 * that lists them: live Bots listed in the section (`showInSidebar`), the
 * Bots the person pinned to the top first in registry order, then the
 * default Bot, then the rest by name. Hide from sidebar hides only that row
 * (`showInSidebar: false`; the Bot keeps running), so a hidden default Bot is
 * not listed. An archived or deleted Bot is not listed (BOTS-56).
 */
export function botsSectionRows<T extends BotsSectionSource>(
  bots: readonly T[],
): T[] {
  const listed = bots.filter((bot) => isBotLive(bot) && bot.showInSidebar);
  const seated = listed.filter((bot) => bot.pinnedToTop);
  const defaultBot = listed.find(
    (bot) => !bot.pinnedToTop && bot.kind === 'default',
  );
  const rest = listed
    .filter((bot) => !bot.pinnedToTop && bot !== defaultBot)
    .sort(compareBotsByName);
  return [...seated, ...(defaultBot ? [defaultBot] : []), ...rest];
}
