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
 * loads the plugin catalog (loading it can write global plugin preferences).
 * Portable references come straight from the Bot's stored selections, and
 * only for a selection named exactly without the catalog: a personal or
 * built-in skill, by its source and name. An organization's selection (CAN-9658)
 * and a marketplace plugin, whose portable form depends on the catalog, are
 * listed as excluded instead. With Plugins unchecked no plugin work is done.
 */
import {
  SHARED_BOT_DOCUMENT_VERSION,
  SHARED_BOT_MAX_ROUTINES,
  validateSharedBotDocument,
  type SharedBotDocument,
  type SharedBotRoutine,
  type SharedBotValidationResult,
} from '@canopy/protocol/bots';
import { APP_ADVISOR_BOT_ID, type BotId } from '@canopy/protocol/chat-targets';
import type { BotRecord } from '@canopy/protocol/canopy-core';
import {
  normalizeGitHubRepoRef,
  normalizeShareablePluginRef,
  type ShareablePluginRef,
} from '@canopy/protocol/plugins';
import type {
  ChatTabPluginSelections,
  SelectionSkillRef,
} from '@canopy/protocol/plugins/selections';
import { isErrnoException } from '../../lib/type-guards';
import { isBuiltinSourceId } from '../../skills/paths';
import {
  collectShareableBotRoutines,
  type SharedBotRoutineExclusionReason,
  type ShareListedActivity,
} from './bot-routines-share';

export interface SharedBotInclude {
  readonly plugins: boolean;
  readonly routines: boolean;
}

/**
 * Why a part stays out. `local-only`: it can't travel from this computer in
 * this version (rule M), which includes an organization's selection and a
 * marketplace plugin until CAN-9658.
 */
export type SharedBotExclusionReason =
  | 'local-only'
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
   * Every schedule the person may see, read only (no install receipts), as
   * stored (a pipeline is never shown as a chat action), each workflow with
   * its authorized target.
   */
  listActivities: () => Promise<readonly ShareListedActivity[]>;
  /** The one install gate (CAN-9523), asked per routine. */
  checkInstallable: (raw: unknown) => Promise<SharedBotValidationResult>;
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

function refKey(ref: ShareablePluginRef): string {
  return JSON.stringify(ref);
}

function sharedPlugins(selections: ChatTabPluginSelections): {
  plugins: ShareablePluginRef[];
  excluded: SharedBotExclusion[];
} {
  const plugins: ShareablePluginRef[] = [];
  const excluded: SharedBotExclusion[] = [];
  const seen = new Set<string>();
  const add = (ref: ShareablePluginRef | undefined, label: string): void => {
    if (ref === undefined) {
      excluded.push({ kind: 'plugin', label, reason: 'local-only' });
      return;
    }
    const key = refKey(ref);
    if (seen.has(key)) return;
    seen.add(key);
    plugins.push(ref);
  };
  for (const skill of selections.skillRefs)
    add(portableSkillSelection(skill), skill.skillName);
  // A marketplace plugin's portable form depends on the catalog (rule M).
  for (const plugin of selections.pluginRefs) add(undefined, plugin.pluginName);
  for (const collectionId of selections.collectionIds)
    excluded.push({
      kind: 'plugin',
      label: collectionId,
      reason: 'local-only',
    });
  for (const server of selections.mcpServerRefs ?? [])
    excluded.push({
      kind: 'plugin',
      label: server.serverId,
      reason: 'local-only',
    });
  return { plugins, excluded };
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
    // Rule M: a routine's plugins are named from its selections alone.
    sharedPlugins: (selections) => {
      const shared = sharedPlugins(selections);
      return Promise.resolve({
        plugins: shared.plugins,
        localOnly: shared.excluded.map((row) => row.label),
      });
    },
  });
  const routines: SharedBotRoutine[] = [];
  const excluded: SharedBotExclusion[] = collected.excluded.map((row) => ({
    kind: 'routine',
    ...row,
  }));
  // Rule G: the gate decides first; the limit counts only what it accepts.
  for (const { routine, localOnlyPlugins } of collected.routines) {
    const checked = await dependencies.checkInstallable({
      ...base,
      routines: [routine],
    });
    if (!checked.ok) {
      excluded.push({
        kind: 'routine',
        id: routine.id,
        label: routine.name,
        reason: 'not-installable',
        detail: checked.error,
      });
      continue;
    }
    if (routines.length >= SHARED_BOT_MAX_ROUTINES) {
      excluded.push({
        kind: 'routine',
        id: routine.id,
        label: routine.name,
        reason: 'too-many',
      });
      continue;
    }
    routines.push(routine);
    for (const label of localOnlyPlugins)
      excluded.push({ kind: 'plugin', label, reason: 'local-only' });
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
  dependencies: BuildSharedBotDocumentDependencies,
): Promise<BuiltSharedBotDocument> {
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
  const { plugins, excluded } = include.plugins
    ? sharedPlugins(selections)
    : { plugins: [], excluded: [] };
  const validated = validateSharedBotDocument({
    version: SHARED_BOT_DOCUMENT_VERSION,
    id: bot.botId,
    name: bot.name,
    description: bot.description,
    glyph: bot.glyph,
    instructions,
    plugins,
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
