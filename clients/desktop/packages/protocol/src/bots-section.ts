import { isBotLive, type BotLivenessSource } from './bot-liveness';

export interface BotsSectionSource extends BotLivenessSource {
  readonly botId: string;
  readonly kind: 'default' | 'custom';
  readonly name: string;
  readonly showInSidebar: boolean;
  readonly pinnedToTop: boolean;
}

export function compareBotsByName(
  a: Pick<BotsSectionSource, 'botId' | 'name'>,
  b: Pick<BotsSectionSource, 'botId' | 'name'>,
): number {
  return (
    a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) ||
    a.botId.localeCompare(b.botId)
  );
}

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
