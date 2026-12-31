/**
 * The shared copy of a local Bot (CAN-9525): what Share sends to the cloud.
 *
 * Only the parts a recipient's copy needs travel: name, description, glyph,
 * instructions and portable plugin references. Memory, chats, files, sign-ins,
 * project pins, sidebar placement and retention never do; the document type
 * has no field for them. Plugins that exist only on this computer (custom
 * skills, collections, MCP servers) are listed as excluded instead of sent.
 * Chat routines travel too (CAN-9528); `bot-routines-share.ts` says which
 * stay behind, and a routine the install gate would refuse stays behind
 * with the gate's reason rather than failing the whole share.
 *
 * Rule M: building the shared copy, for the preview and for Share, never
 * refreshes the plugin catalog (that can write global plugin preferences).
 * A personal or built-in skill is named from the Bot's stored selection
 * alone. A marketplace plugin's portable form depends on the catalog, so it
 * is read from this computer's cache only, at most once per build (CAN-9924).
 * With Plugins unchecked no plugin work is done.
 *
 * Every selection that doesn't travel is listed with its reason, never
 * dropped in silence: an organization's selection (CAN-9658) and a plugin
 * with no portable source are `local-only`, and a plugin the cached catalog
 * doesn't have, for whatever reason, is `not-in-catalog`.
 */
import {
  SHARED_BOT_DOCUMENT_VERSION,
  SHARED_BOT_MAX_BYTES,
  SHARED_BOT_MAX_ROUTINES,
  SHARED_BOT_TOO_LARGE_ERROR,
  validateSharedBotDocument,
  type SharedBotDocument,
  type SharedBotRoutine,
} from '@canopy/protocol/bots';
import type { SharedBotInstallCheck } from '@canopy/pipeline-interop/shared-bot-installable';
import { APP_ADVISOR_BOT_ID, type BotId } from '@canopy/protocol/chat-targets';
import type { BotRecord } from '@canopy/protocol/canopy-core';
import {
  computePluginShareableRef,
  parseShareableGitHubSource,
} from '@canopy/execution-engine/plugin-refs';
import type { MarketplaceInfo } from '@canopy/execution-engine/types/plugins';
import {
  getShareablePluginRefKey,
  normalizeGitHubRepoRef,
  normalizePinnedShareablePluginRef,
  normalizeShareablePluginRef,
  officialMarketplaceRepository,
  withReviewedRevision,
  type ShareablePluginRef,
} from '@canopy/protocol/plugins';
import type {
  ChatTabPluginSelections,
  SelectionPluginRef,
  SelectionSkillRef,
} from '@canopy/protocol/plugins/selections';
import { isErrnoException } from '../../lib/type-guards';
import { isBuiltinSourceId } from '../../skills/paths';
import {
  collectShareableBotRoutines,
  type SharedBotPluginExclusion,
  type SharedBotPluginExclusionReason,
  type SharedBotRoutineExclusionReason,
  type ShareListedActivity,
} from './bot-routines-share';

export interface SharedBotInclude {
  readonly plugins: boolean;
  readonly routines: boolean;
}

/** Why a part stays out. */
export type SharedBotExclusionReason =
  | SharedBotPluginExclusionReason
  | SharedBotRoutineExclusionReason
  | 'not-installable';

export interface SharedBotExclusion {
  readonly kind: 'plugin' | 'routine';
  /**
   * For a routine: its schedule's id. Two routines may share a name and
   * reason, so routine rows are told apart by it.
   */
  readonly id?: string;
  readonly label: string;
  readonly reason: SharedBotExclusionReason;
  /** For `not-installable`: the install gate's reason. */
  readonly detail?: string;
}

export interface BuiltSharedBotDocument {
  readonly document: SharedBotDocument;
  readonly excluded: SharedBotExclusion[];
}

/** The default Bot, or a Bot that isn't custom, is never shared. */
export class BotShareNotAllowedError extends Error {
  constructor() {
    super('This Bot can’t be shared.');
    this.name = 'BotShareNotAllowedError';
  }
}

/**
 * CAN-9525 rule U: the Bot's settings file couldn't be read (an I/O
 * error), so neither its plugins nor whether it is shared are known.
 */
export class BotShareSettingsUnreadableError extends Error {
  constructor() {
    super('Couldn’t read this Bot’s settings file.');
    this.name = 'BotShareSettingsUnreadableError';
  }
}

export interface BuildSharedBotDocumentDependencies {
  readBot: (botId: BotId) => Promise<BotRecord>;
  readInstructions: (botId: BotId) => Promise<string>;
  readPluginSelections: (botId: BotId) => Promise<ChatTabPluginSelections>;
  /**
   * Rule M: the plugin catalog as this computer last cached it, or null when
   * it was never refreshed or can't be read. Refreshes and writes nothing.
   */
  readMarketplaces: () => Promise<readonly MarketplaceInfo[] | null>;
  /**
   * Every schedule the person may see, read only (no install receipts), as
   * stored (a pipeline is never shown as a chat action), each workflow with
   * its authorized target.
   */
  listActivities: () => Promise<readonly ShareListedActivity[]>;
  /** The one install gate (CAN-9523), asked per routine. */
  checkInstallable: (raw: unknown) => Promise<SharedBotInstallCheck>;
}

/** A GitHub skill's source id: `github:<owner>:<repo>` (`deriveSourceId`). */
const GITHUB_SKILL_SOURCE = /^github:([^:/]+):([^:/]+)$/;

/**
 * Rule M: the portable reference a stored skill selection travels as, read
 * from the selection alone, or none. Only the person's own selection of a
 * built-in or GitHub skill is named exactly without the catalog; an
 * organization's selection never matches a personal namesake.
 */
function portableSkillSelection(
  ref: SelectionSkillRef,
): ShareablePluginRef | undefined {
  if (ref.owner !== undefined) return undefined;
  try {
    if (isBuiltinSourceId(ref.sourceId))
      return normalizeShareablePluginRef({
        type: 'skill',
        source: { type: 'builtin', id: 'app' },
        skill_name: ref.skillName,
      });
    const github = GITHUB_SKILL_SOURCE.exec(ref.sourceId);
    if (github === null) return undefined;
    return normalizeShareablePluginRef({
      type: 'skill',
      source: {
        type: 'github',
        repo: normalizeGitHubRepoRef(`${github[1]}/${github[2]}`),
      },
      skill_name: ref.skillName,
    });
  } catch {
    return undefined;
  }
}

/**
 * CAN-9924 rule A, the one gate every reference passes: what may leave this
 * computer. An allow-list, because `computePluginShareableRef` names any
 * Codex-only plugin by its marketplace's raw id, which for a marketplace
 * added by address is that address, and a routine's stored references were
 * checked only for their shape.
 */
function mayTravel(ref: ShareablePluginRef): boolean {
  if (ref.type === 'codex_plugin') {
    const { id } = ref.marketplace;
    return (
      officialMarketplaceRepository({
        id,
        sourceType: 'codex',
        sourceUrl: id,
      }) !== undefined
    );
  }
  const source = ref.type === 'skill' ? ref.source : ref.marketplace;
  return (
    source.type === 'builtin' ||
    parseShareableGitHubSource(source.repo) !== undefined
  );
}

/** Organization and Team rows never travel as a personal plugin. */
function personallyOwned(owner: MarketplaceInfo['owner']): boolean {
  return (
    owner === undefined || owner.type === 'system' || owner.type === 'user'
  );
}

/**
 * The portable reference a marketplace plugin travels as, from the cached
 * catalog, or why it has none.
 */
function portablePluginSelection(
  ref: SelectionPluginRef,
  marketplaces: readonly MarketplaceInfo[] | null,
  pin: boolean,
): ShareablePluginRef | SharedBotPluginExclusionReason {
  if (ref.owner !== undefined) return 'local-only';
  const marketplace = marketplaces?.find(({ id }) => id === ref.marketplaceId);
  const plugin = marketplace?.plugins.find(
    ({ name }) => name === ref.pluginName,
  );
  if (marketplace === undefined || plugin === undefined)
    return 'not-in-catalog';
  if (!personallyOwned(marketplace.owner) || !personallyOwned(plugin.owner))
    return 'local-only';
  // Named as its marketplace lists it (CAN-9966, CAN-10032).
  const portable = computePluginShareableRef(plugin, marketplace);
  if (
    portable === undefined ||
    // An official Codex name on a marketplace added from anywhere else.
    (portable.type === 'codex_plugin' &&
      officialMarketplaceRepository(marketplace) === undefined)
  )
    return 'local-only';
  try {
    // CAN-9546 R3: the Bot's own plugins name the commit this copy has.
    return pin
      ? normalizePinnedShareablePluginRef(
          withReviewedRevision(portable, plugin),
        )
      : normalizeShareablePluginRef(portable);
  } catch {
    return 'local-only';
  }
}

interface SharedPlugins {
  readonly plugins: ShareablePluginRef[];
  readonly excluded: SharedBotPluginExclusion[];
}

/**
 * What `selections`, and `stored` references a routine already keeps in
 * portable form, share as: each plugin once, and each one left out with its
 * reason.
 */
async function sharedPlugins(
  selections: ChatTabPluginSelections | undefined,
  stored: readonly ShareablePluginRef[],
  readMarketplaces: BuildSharedBotDocumentDependencies['readMarketplaces'],
  pin = false,
): Promise<SharedPlugins> {
  const plugins = new Map<string, ShareablePluginRef>();
  const excluded: SharedBotPluginExclusion[] = [];
  const add = (
    ref: ShareablePluginRef | SharedBotPluginExclusionReason,
    label: string,
  ): void => {
    if (typeof ref === 'string') excluded.push({ label, reason: ref });
    else if (!mayTravel(ref)) excluded.push({ label, reason: 'local-only' });
    else {
      const key = getShareablePluginRefKey(ref);
      if (!plugins.has(key)) plugins.set(key, ref);
    }
  };
  if (selections !== undefined) {
    for (const skill of selections.skillRefs)
      add(portableSkillSelection(skill) ?? 'local-only', skill.skillName);
    const marketplaces = selections.pluginRefs.some(
      ({ owner }) => owner === undefined,
    )
      ? await readMarketplaces()
      : null;
    for (const plugin of selections.pluginRefs)
      add(
        portablePluginSelection(plugin, marketplaces, pin),
        plugin.pluginName,
      );
    for (const collectionId of selections.collectionIds)
      add('local-only', collectionId);
    for (const server of selections.mcpServerRefs ?? [])
      add('local-only', server.serverId);
    for (const capability of selections.unresolvedCapabilities ?? [])
      add('not-set-up', capability.name);
  }
  for (const ref of stored)
    add(ref, ref.type === 'skill' ? ref.skill_name : ref.plugin_name);
  return { plugins: [...plugins.values()], excluded };
}

/**
 * The routines Share sends, each one the install gate accepts beside this
 * Bot's own parts; the rest are listed with their reason.
 */
async function sharedRoutines(
  botId: BotId,
  base: SharedBotDocument,
  includePlugins: boolean,
  dependencies: BuildSharedBotDocumentDependencies,
): Promise<{ routines: SharedBotRoutine[]; excluded: SharedBotExclusion[] }> {
  const collected = await collectShareableBotRoutines(botId, {
    listActivities: dependencies.listActivities,
    includePlugins,
    sharedPlugins: (selections, stored) =>
      sharedPlugins(selections, stored, dependencies.readMarketplaces),
  });
  const routines: SharedBotRoutine[] = [];
  const excluded: SharedBotExclusion[] = collected.excluded.map((row) => ({
    kind: 'routine',
    ...row,
  }));
  // Rule G: the gate decides first; the limit and the document's byte
  // bound count only what it accepts. The count is exact: the document's
  // JSON with routines is its JSON without them, plus each routine's JSON
  // and a comma between two.
  const utf8Bytes = (value: unknown): number =>
    new TextEncoder().encode(JSON.stringify(value)).length;
  let bytes = utf8Bytes(base);
  for (const { routine, excludedPlugins } of collected.routines) {
    const checked = await dependencies.checkInstallable({
      ...base,
      routines: [routine],
    });
    const notInstallable = (detail: string): void => {
      excluded.push({
        kind: 'routine',
        id: routine.id,
        label: routine.name,
        reason: 'not-installable',
        detail,
      });
    };
    if (!checked.ok) {
      // The row names the routine, so the detail is the reason alone.
      notInstallable(checked.routineProblem ?? checked.error);
      continue;
    }
    const [accepted] = checked.document.routines;
    if (accepted === undefined) continue;
    if (routines.length >= SHARED_BOT_MAX_ROUTINES) {
      excluded.push({
        kind: 'routine',
        id: routine.id,
        label: routine.name,
        reason: 'too-many',
      });
      continue;
    }
    const added = utf8Bytes(accepted) + (routines.length === 0 ? 0 : 1);
    if (bytes + added > SHARED_BOT_MAX_BYTES) {
      notInstallable(SHARED_BOT_TOO_LARGE_ERROR);
      continue;
    }
    bytes += added;
    routines.push(accepted);
    for (const row of excludedPlugins)
      excluded.push({ kind: 'plugin', ...row });
  }
  return { routines, excluded };
}

/**
 * One row per routine (by its schedule's id) and one per plugin notice (by
 * name, reason and detail): same-name routines are each listed.
 */
function uniqueExclusions(rows: SharedBotExclusion[]): SharedBotExclusion[] {
  const seen = new Set<string>();
  return rows.filter((row) => {
    const key = JSON.stringify(
      row.kind === 'routine'
        ? [row.kind, row.id, row.reason]
        : [row.kind, row.label, row.reason, row.detail],
    );
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Build the document Share sends for `botId`. Throws
 * {@link BotShareNotAllowedError} for the default Bot,
 * {@link BotShareSettingsUnreadableError} when its settings file can't be
 * read, and an error naming the problem when the Bot's own fields don't make
 * a valid shared Bot.
 */
export async function buildSharedBotDocument(
  botId: BotId,
  include: SharedBotInclude,
  sources: BuildSharedBotDocumentDependencies,
): Promise<BuiltSharedBotDocument> {
  // Rule M: one catalog read per build, so the Bot's plugins and its
  // routines' are judged by the same catalog.
  let marketplaces:
    | ReturnType<BuildSharedBotDocumentDependencies['readMarketplaces']>
    | undefined;
  const dependencies: BuildSharedBotDocumentDependencies = {
    ...sources,
    readMarketplaces: () => (marketplaces ??= sources.readMarketplaces()),
  };
  if (botId === APP_ADVISOR_BOT_ID) throw new BotShareNotAllowedError();
  const bot = await dependencies.readBot(botId);
  if (bot.kind !== 'custom' || bot.deletedAt !== null)
    throw new BotShareNotAllowedError();
  const [instructions, selections] = await Promise.all([
    dependencies.readInstructions(botId),
    dependencies.readPluginSelections(botId).catch((error: unknown) => {
      if (isErrnoException(error)) throw new BotShareSettingsUnreadableError();
      throw error;
    }),
  ]);
  // Rule M: with Plugins unchecked, no plugin work at all.
  const shared = include.plugins
    ? await sharedPlugins(selections, [], dependencies.readMarketplaces, true)
    : { plugins: [], excluded: [] };
  const excluded = uniqueExclusions(
    shared.excluded.map((row) => ({ kind: 'plugin', ...row })),
  );
  const validated = validateSharedBotDocument({
    version: SHARED_BOT_DOCUMENT_VERSION,
    id: bot.botId,
    name: bot.name,
    description: bot.description,
    glyph: bot.glyph,
    instructions,
    plugins: shared.plugins,
    routines: [],
  });
  if (!validated.ok) throw new Error(validated.error);
  if (!include.routines) return { document: validated.document, excluded };
  const routines = await sharedRoutines(
    botId,
    validated.document,
    include.plugins,
    dependencies,
  );
  const withRoutines = validateSharedBotDocument({
    ...validated.document,
    routines: routines.routines,
  });
  if (!withRoutines.ok) throw new Error(withRoutines.error);
  return {
    document: withRoutines.document,
    excluded: uniqueExclusions([...excluded, ...routines.excluded]),
  };
}
