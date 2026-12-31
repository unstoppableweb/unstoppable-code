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
 * default Bot, then the rest by name; the person's dragged order
 * (`orderBotsSectionRows`) then rearranges each of those two groups. Hide
 * from sidebar hides only that row (`showInSidebar: false`; the Bot keeps
 * running), so a hidden default Bot is not listed. An archived or deleted Bot is not listed (BOTS-56).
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

/**
 * The Bots section rows in the order the person dragged them into
 * (CAN-10632). `rows` come from `botsSectionRows`; the Bots pinned to the top
 * stay a group above the rest. Inside each group, Bots named in `order` come
 * first in that order, then the others in their usual order, so a Bot added
 * since lands last. Ids in `order` that no row has are ignored; an empty
 * order changes nothing.
 */
export function orderBotsSectionRows<T extends BotsSectionSource>(
  rows: readonly T[],
  order: readonly string[],
): readonly T[] {
  if (order.length === 0) return rows;
  const rank = new Map<string, number>();
  for (const [index, botId] of order.entries())
    if (!rank.has(botId)) rank.set(botId, index);
  const unranked = order.length;
  const arrange = (group: readonly T[]): T[] =>
    group
      .map((bot, index) => ({
        bot,
        index,
        rank: rank.get(bot.botId) ?? unranked,
      }))
      .sort((a, b) => a.rank - b.rank || a.index - b.index)
      .map((entry) => entry.bot);
  return [
    ...arrange(rows.filter((bot) => bot.pinnedToTop)),
    ...arrange(rows.filter((bot) => !bot.pinnedToTop)),
  ];
}

/**
 * The order to store after the person drops the Bot `activeId` on the Bot
 * `overId` (CAN-10632): `rows` (as shown, from `orderBotsSectionRows`) with
 * the dragged Bot moved to the other's place, then the stored ids no row has
 * now (another computer's Bots, hidden ones), so those keep their order.
 * `null` when the drop moves nothing: either Bot is missing, they are the
 * same, or only one of them is pinned to the top.
 */
export function reorderBotsSection(
  rows: readonly Pick<BotsSectionSource, 'botId' | 'pinnedToTop'>[],
  order: readonly string[],
  activeId: string,
  overId: string,
): string[] | null {
  const ids = rows.map((bot) => bot.botId);
  const from = ids.indexOf(activeId);
  const to = ids.indexOf(overId);
  if (from < 0 || to < 0 || from === to) return null;
  if (rows[from]?.pinnedToTop !== rows[to]?.pinnedToTop) return null;
  ids.splice(from, 1);
  ids.splice(to, 0, activeId);
  const listed = new Set(ids);
  return [...ids, ...order.filter((botId) => !listed.has(botId))];
}
