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

export type SharedBotExclusionReason =
  | SharedBotPluginExclusionReason
  | SharedBotRoutineExclusionReason
  | 'not-installable';

export interface SharedBotExclusion {
  readonly kind: 'plugin' | 'routine';
  readonly id?: string;
  readonly label: string;
  readonly reason: SharedBotExclusionReason;
  readonly detail?: string;
}

export interface BuiltSharedBotDocument {
  readonly document: SharedBotDocument;
  readonly excluded: SharedBotExclusion[];
}

export class BotShareNotAllowedError extends Error {
  constructor() {
    super('This Bot can’t be shared.');
    this.name = 'BotShareNotAllowedError';
  }
}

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
  readMarketplaces: () => Promise<readonly MarketplaceInfo[] | null>;
  listActivities: () => Promise<readonly ShareListedActivity[]>;
  checkInstallable: (raw: unknown) => Promise<SharedBotInstallCheck>;
}

const GITHUB_SKILL_SOURCE = /^github:([^:/]+):([^:/]+)$/;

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

function personallyOwned(owner: MarketplaceInfo['owner']): boolean {
  return (
    owner === undefined || owner.type === 'system' || owner.type === 'user'
  );
}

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
  const portable = computePluginShareableRef(plugin, marketplace);
  if (
    portable === undefined ||
    (portable.type === 'codex_plugin' &&
      officialMarketplaceRepository(marketplace) === undefined)
  )
    return 'local-only';
  try {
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

export async function buildSharedBotDocument(
  botId: BotId,
  include: SharedBotInclude,
  sources: BuildSharedBotDocumentDependencies,
): Promise<BuiltSharedBotDocument> {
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
