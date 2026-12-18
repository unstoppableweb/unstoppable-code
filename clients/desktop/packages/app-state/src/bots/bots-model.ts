import type { BotsSnapshot } from '@canopy/app-core';
import type { BotRecord } from '@canopy/protocol/canopy-core/core';
import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import { isBotLive } from '@canopy/protocol/bot-liveness';
import { botNamesFor } from '@canopy/protocol/ui-labels';

/**
 * Pure projections of one Bot registry snapshot for the Bots section, the
 * pinned rows under projects and the Bots list (BOTS-08). Each projection is
 * memoized per snapshot object: `useBotsSnapshot` keeps the same object while
 * the registry content is unchanged, so a projection runs once per registry
 * revision, not once per render.
 */

/** The Bots section rows, in order. `null` while Bots are unavailable. */
export interface BotsSectionModel {
  readonly rows: readonly BotRecord[];
  /** The registry could not be read: the section stays and says so. */
  readonly failed?: boolean;
}

/** A project's pinned Bot rows, keyed by project ID. */
export type BotsPinnedRowsModel = ReadonlyMap<string, readonly BotRecord[]>;

/** The Bots list sections. */
export interface BotsListModel {
  /** The default Bot, unless the search hides it. */
  readonly defaultBot: BotRecord | null;
  /** Bots with no pins. */
  readonly global: readonly BotRecord[];
  /** Bots with one or more pins. */
  readonly pinned: readonly BotRecord[];
  /** Archived Bots (BOTS-56), by name: only here, with Unarchive. */
  readonly archived: readonly BotRecord[];
  /** The registry holds only the default Bot: the first-run state. */
  readonly firstRun: boolean;
}

export interface BotsListFilter {
  /** Case-insensitive match on name and description. */
  readonly query?: string;
  /** Only Bots pinned to this project. */
  readonly projectId?: string | null;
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
/**
 * Listed in the sidebar and the Bots list. An archived Bot (BOTS-56) is only
 * in the list's Archived section; a Bot still being archived stays listed
 * until all its activity has stopped.
 */
const live = (bot: BotRecord): boolean => isBotLive(bot);

function compareByName(a: BotRecord, b: BotRecord): number {
  return (
    a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) ||
    a.botId.localeCompare(b.botId)
  );
}

/**
 * The Bots section rows (decisions D1, N8): Bots listed in the section
 * (`showInSidebar`), Bots the person pinned to the top first in registry
 * order, then the default Bot, then the rest by name. Hide from sidebar
 * hides only that row (`showInSidebar: false`; the Bot keeps running), so a
 * hidden default Bot is not listed. Pinning to or unpinning from a project
 * never changes the section. An archived Bot is not listed (BOTS-56).
 */
export function deriveBotsSection(
  snapshot: BotsSnapshot,
): BotsSectionModel | null {
  const cached = sectionModels.get(snapshot);
  if (cached !== undefined) return cached;
  let model: BotsSectionModel | null = null;
  if (snapshot.status === 'failed') {
    model = { rows: [], failed: true };
  } else if (snapshot.status === 'ready') {
    const listed = snapshot.bots.filter(
      (bot) => live(bot) && bot.showInSidebar,
    );
    const seated = listed.filter((bot) => bot.pinnedToTop);
    const defaultBot = listed.find(
      (bot) => !bot.pinnedToTop && bot.kind === 'default',
    );
    const rest = listed
      .filter((bot) => !bot.pinnedToTop && bot !== defaultBot)
      .sort(compareByName);
    model = {
      rows: [...seated, ...(defaultBot ? [defaultBot] : []), ...rest],
      // The Bots last read stay listed; the failed read is said above them.
      ...(snapshot.stale === true ? { failed: true } : {}),
    };
  }
  sectionModels.set(snapshot, model);
  return model;
}

/**
 * Bots the section does not list (`showInSidebar: false`), by name: the
 * header menu's Hidden Bots, each of which can be shown in the sidebar
 * again. Hide from sidebar puts a Bot here; a new Bot is listed whether or not
 * it is pinned to a project, and pinning or unpinning it later never moves
 * it. Empty while Bots are unavailable.
 */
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

/**
 * An active custom Bot's record in a ready registry read: not deleted, not
 * archiving or archived (BOTS-09). `null` otherwise, so a Bot that stops
 * being usable falls back to the default Bot's presentation.
 */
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

/**
 * The custom Bots a workflow or schedule can target (BOTS-15), by name:
 * active ones only, as `findActiveCustomBot` reads them. The default Bot is
 * not listed; pickers offer it first on their own. `null` while Bots are
 * unavailable, so a picker offers only what it did before Bots.
 */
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

/** One schedule's place, keyed by the workflow it belongs to (BOTS-15). */
export interface BotWorkflowTargetEntry {
  /** Schedules of one workflow page share a key, so it counts once. */
  readonly workflowKey: string;
  /** Where the schedule runs; `undefined` while that is unknown. */
  readonly target:
    | { readonly kind: 'bot'; readonly botId: string }
    | { readonly kind: 'project' | 'several' | 'none' }
    | undefined;
}

/**
 * How many workflows run in each Bot (BOTS-15), by Bot ID, as the Library's
 * Bot filter counts them: a workflow counts when every one of its schedules
 * runs in that Bot. Only the Bots a workflow can target have a count, the
 * default Bot and the active custom Bots of
 * {@link deriveWorkflowTargetBots}, so a deleted or archived Bot has none.
 * `null` while Bots are unavailable.
 */
export function deriveBotWorkflowCounts(
  snapshot: BotsSnapshot,
  entries: Iterable<BotWorkflowTargetEntry>,
): ReadonlyMap<string, number> | null {
  const bots = deriveWorkflowTargetBots(snapshot);
  if (bots === null) return null;
  // The Bot each workflow runs in; `null` once its schedules disagree.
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

/**
 * The pinned Bot rows for every project: each Bot pinned to a project, by
 * when it was pinned there (oldest first), then by name.
 */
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

/** The pinned Bot rows of one project. */
export function botsPinnedToProject(
  snapshot: BotsSnapshot,
  projectId: string,
): readonly BotRecord[] {
  return deriveBotsPinnedRows(snapshot).get(projectId) ?? EMPTY_ROWS;
}

/** Archived Bots by name (BOTS-56). Empty while Bots are unavailable. */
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
  // Every name it answers to: the renamed Orchestrator still finds as
  // "Orchestrator" (CAN-10062).
  return (
    botNamesFor(bot).some((name) => name.toLocaleLowerCase().includes(query)) ||
    (bot.description ?? '').toLocaleLowerCase().includes(query)
  );
}

/**
 * The Bots list: Default, Global (no pins) and Pinned to projects, each
 * filtered by the search and the project filter, and the Archived Bots
 * (BOTS-56). `null` while Bots are unavailable. Bots hidden from the sidebar are still listed: Hide from
 * sidebar hides only the sidebar row.
 */
export function deriveBotsList(
  snapshot: BotsSnapshot,
  filter: BotsListFilter = {},
): BotsListModel | null {
  if (snapshot.status !== 'ready') return null;
  const bots = snapshot.bots.filter(live);
  const query = (filter.query ?? '').trim().toLocaleLowerCase();
  const projectId = filter.projectId ?? null;
  const shown = (bot: BotRecord): boolean =>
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
