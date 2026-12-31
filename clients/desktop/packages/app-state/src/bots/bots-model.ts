import type { BotsSnapshot } from '@canopy/app-core';
import type { BotRecord } from '@canopy/protocol/canopy-core/core';
import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import { isBotLive } from '@canopy/protocol/bot-liveness';
import {
  botsSectionRows,
  compareBotsByName as compareByName,
} from '@canopy/protocol/bots-section';
import { botNamesFor } from '@canopy/protocol/ui-labels';

export interface BotsSectionModel {
  readonly rows: readonly BotRecord[];
  readonly failed?: boolean;
}

export type BotsPinnedRowsModel = ReadonlyMap<string, readonly BotRecord[]>;

export interface BotsListModel {
  readonly defaultBot: BotRecord | null;
  readonly global: readonly BotRecord[];
  readonly pinned: readonly BotRecord[];
  readonly archived: readonly BotRecord[];
  readonly firstRun: boolean;
}

export interface BotsListFilter {
  readonly query?: string;
  readonly projectId?: string | null;
  readonly inScope?: (bot: BotRecord) => boolean;
}

const EMPTY_ROWS: readonly BotRecord[] = [];
const sectionModels = new WeakMap<BotsSnapshot, BotsSectionModel | null>();
const pinnedModels = new WeakMap<BotsSnapshot, BotsPinnedRowsModel>();
const EMPTY_PINNED: BotsPinnedRowsModel = new Map();
const hiddenModels = new WeakMap<BotsSnapshot, readonly BotRecord[]>();

const archivedModels = new WeakMap<BotsSnapshot, readonly BotRecord[]>();

const notDeleted = (bot: BotRecord): boolean => bot.deletedAt === null;
const isArchived = (bot: BotRecord): boolean =>
  bot.archive?.state === 'archived';
const live = (bot: BotRecord): boolean => isBotLive(bot);

export function deriveBotsSection(
  snapshot: BotsSnapshot,
): BotsSectionModel | null {
  const cached = sectionModels.get(snapshot);
  if (cached !== undefined) return cached;
  let model: BotsSectionModel | null = null;
  if (snapshot.status === 'failed') {
    model = { rows: [], failed: true };
  } else if (snapshot.status === 'ready') {
    model = {
      rows: botsSectionRows(snapshot.bots),
      ...(snapshot.stale === true ? { failed: true } : {}),
    };
  }
  sectionModels.set(snapshot, model);
  return model;
}

export function deriveBotsHidden(snapshot: BotsSnapshot): readonly BotRecord[] {
  if (snapshot.status !== 'ready') return EMPTY_ROWS;
  const cached = hiddenModels.get(snapshot);
  if (cached !== undefined) return cached;
  const hidden = snapshot.bots
    .filter((bot) => live(bot) && !bot.showInSidebar)
    .sort(compareByName);
  hiddenModels.set(snapshot, hidden);
  return hidden;
}

export function findActiveCustomBot(
  snapshot: BotsSnapshot,
  botId: string | null,
): BotRecord | null {
  if (botId === null || snapshot.status !== 'ready') return null;
  const bot = snapshot.bots.find((candidate) => candidate.botId === botId);
  return bot !== undefined &&
    bot.kind === 'custom' &&
    bot.deletedAt === null &&
    bot.archive === undefined
    ? bot
    : null;
}

const workflowBotModels = new WeakMap<BotsSnapshot, readonly BotRecord[]>();

export function deriveWorkflowTargetBots(
  snapshot: BotsSnapshot,
): readonly BotRecord[] | null {
  if (snapshot.status !== 'ready') return null;
  const cached = workflowBotModels.get(snapshot);
  if (cached !== undefined) return cached;
  const bots = snapshot.bots
    .filter(
      (bot) =>
        bot.kind === 'custom' &&
        bot.deletedAt === null &&
        bot.archive === undefined,
    )
    .sort(compareByName);
  workflowBotModels.set(snapshot, bots);
  return bots;
}

export interface BotWorkflowTargetEntry {
  readonly workflowKey: string;
  readonly target:
    | { readonly kind: 'bot'; readonly botId: string }
    | { readonly kind: 'project' | 'several' | 'none' }
    | undefined;
}

export function deriveBotWorkflowCounts(
  snapshot: BotsSnapshot,
  entries: Iterable<BotWorkflowTargetEntry>,
): ReadonlyMap<string, number> | null {
  const bots = deriveWorkflowTargetBots(snapshot);
  if (bots === null) return null;
  const workflowBots = new Map<string, string | null>();
  for (const { workflowKey, target } of entries) {
    const botId = target?.kind === 'bot' ? target.botId : null;
    const seen = workflowBots.get(workflowKey);
    workflowBots.set(
      workflowKey,
      seen === undefined || seen === botId ? botId : null,
    );
  }
  const countable = new Set([
    APP_ADVISOR_BOT_ID,
    ...bots.map((bot) => bot.botId),
  ]);
  const counts = new Map<string, number>();
  for (const botId of workflowBots.values()) {
    if (botId === null || !countable.has(botId)) continue;
    counts.set(botId, (counts.get(botId) ?? 0) + 1);
  }
  return counts;
}

export function deriveBotsPinnedRows(
  snapshot: BotsSnapshot,
): BotsPinnedRowsModel {
  if (snapshot.status !== 'ready') return EMPTY_PINNED;
  const cached = pinnedModels.get(snapshot);
  if (cached !== undefined) return cached;
  const byProject = new Map<
    string,
    { readonly bot: BotRecord; readonly pinnedAt: string }[]
  >();
  for (const bot of snapshot.bots) {
    if (!live(bot)) continue;
    for (const pin of bot.pins) {
      const rows = byProject.get(pin.projectId) ?? [];
      rows.push({ bot, pinnedAt: pin.pinnedAt });
      byProject.set(pin.projectId, rows);
    }
  }
  const model = new Map<string, readonly BotRecord[]>();
  for (const [projectId, rows] of byProject) {
    model.set(
      projectId,
      rows
        .sort(
          (a, b) =>
            Date.parse(a.pinnedAt) - Date.parse(b.pinnedAt) ||
            compareByName(a.bot, b.bot),
        )
        .map((row) => row.bot),
    );
  }
  pinnedModels.set(snapshot, model);
  return model;
}

export function botsPinnedToProject(
  snapshot: BotsSnapshot,
  projectId: string,
): readonly BotRecord[] {
  return deriveBotsPinnedRows(snapshot).get(projectId) ?? EMPTY_ROWS;
}

export function deriveBotsArchived(
  snapshot: BotsSnapshot,
): readonly BotRecord[] {
  if (snapshot.status !== 'ready') return EMPTY_ROWS;
  const cached = archivedModels.get(snapshot);
  if (cached !== undefined) return cached;
  const archived = snapshot.bots
    .filter((bot) => notDeleted(bot) && isArchived(bot))
    .sort(compareByName);
  archivedModels.set(snapshot, archived);
  return archived;
}

function matchesQuery(bot: BotRecord, query: string): boolean {
  if (query === '') return true;
  return (
    botNamesFor(bot).some((name) => name.toLocaleLowerCase().includes(query)) ||
    (bot.description ?? '').toLocaleLowerCase().includes(query)
  );
}

export function deriveBotsList(
  snapshot: BotsSnapshot,
  filter: BotsListFilter = {},
): BotsListModel | null {
  if (snapshot.status !== 'ready') return null;
  const bots = snapshot.bots.filter(live);
  const query = (filter.query ?? '').trim().toLocaleLowerCase();
  const projectId = filter.projectId ?? null;
  const inScope = filter.inScope;
  const shown = (bot: BotRecord): boolean =>
    (inScope === undefined || inScope(bot)) &&
    matchesQuery(bot, query) &&
    (projectId === null || bot.pins.some((pin) => pin.projectId === projectId));
  const defaultBot = bots.find((bot) => bot.kind === 'default') ?? null;
  const custom = bots.filter((bot) => bot.kind !== 'default');
  const archived = deriveBotsArchived(snapshot);
  return {
    defaultBot: defaultBot !== null && shown(defaultBot) ? defaultBot : null,
    global: custom
      .filter((bot) => bot.pins.length === 0 && shown(bot))
      .sort(compareByName),
    pinned: custom
      .filter((bot) => bot.pins.length > 0 && shown(bot))
      .sort(compareByName),
    archived: archived.filter(shown),
    firstRun: custom.length === 0 && archived.length === 0,
  };
}
