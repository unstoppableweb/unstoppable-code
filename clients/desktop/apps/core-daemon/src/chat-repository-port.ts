import { join } from 'node:path';
import {
  BotHomeUnavailableError,
  createBotHomeService,
} from '@canopy/core-runtime/node/bots/bot-home';
import { createLabsChoicesBotsGate } from '@canopy/core-runtime/node/bots/labs-gate';
import { createBotRegistryStore } from '@canopy/core-runtime/node/bots/registry-store';
import { createSavedLocalProjectExists } from '@canopy/core-runtime/node/bots/saved-projects';
import type { RepositoryPort } from '@canopy/core-runtime/node/chat/host/repository';
import { normalizePluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import {
  getModelSource,
  getProviderForModel,
  hasHydratedGatewayCatalog,
  hasHydratedModelRegistry,
  inferLegacyExecutionHarness,
} from '@canopy/execution-engine/model-catalog';
import { CoreWorkspaceRecordsWorkspaceIdSchema } from '@canopy/protocol/canopy-core/core';
import {
  APP_ADVISOR_BOT_ID,
  BOT_PRIMARY_SCOPE_ID,
  botIdForProjectId,
  classifyChatScopeProject,
  type BotId,
  isBotId,
  projectIdForBotId,
} from '@canopy/protocol/chat-targets';

/**
 * Typed refusals of the daemon's RepositoryPort members (CAN-9199 S4). Without
 * a Bot storage authority the daemon serves no Bot scope (Q2): it can neither
 * confine a Bot's storage to its home nor answer which chat is a Bot's
 * Primary. With one (CAN-9909 8a-H SC-1), a Bot whose storage the registry
 * does not admit refuses `bot_storage_unavailable`. It also has
 * no resume-queue store (CAN-4707/4708), so a legacy migration that needs a
 * usage-limit shutdown record is refused (Q3), and it infers no legacy
 * harness before its model catalog is hydrated.
 */
export type DaemonRepositoryPortRefusalCode =
  | 'bot_scope_unserved'
  | 'bot_storage_unavailable'
  | 'invalid_project_id'
  | 'legacy_shutdown_record_unserved'
  | 'model_catalog_unhydrated';

export class DaemonRepositoryPortRefusalError extends Error {
  constructor(
    readonly code: DaemonRepositoryPortRefusalCode,
    message: string,
  ) {
    super(message);
    this.name = 'DaemonRepositoryPortRefusalError';
  }
}

export { getModelSource, getProviderForModel };

/** The six S4 RepositoryPort members implemented for core-daemon. */
export type DaemonRepositoryPortS4Members = Pick<
  RepositoryPort,
  | 'guardBotStorage'
  | 'isTombstonedBotPrimaryScope'
  | 'isRegistryPrimaryChat'
  | 'hasShutdownRecordForTurn'
  | 'normalizeLegacyPluginSelections'
  | 'inferLegacyExecutionHarness'
>;

/** The registry fields Electron main's Primary predicates read. */
interface BotPrimaryRecord {
  readonly botId: string;
  readonly kind: string;
  readonly deletedAt: string | null;
  readonly primaryChatId: string | null;
}

/**
 * The daemon's own answer for Bot storage (CAN-9909 8a-H SC-1): the Bot
 * registry under the data root, read only, and the Labs gate.
 */
export interface DaemonBotStorageAuthority {
  /**
   * Electron main's `guardBotStorage` (main/bots/bot-entry-guard.ts): for a
   * custom Bot, the Bot exists (an archived or deleted one passes) with the
   * `bots` experiment on, its folder and home are link-free, and every target
   * stays in its folder; the default Bot passes at once. Loads the registry.
   */
  guardStorage(projectId: string, targets: readonly string[]): Promise<void>;
  /** The registry's records, or `undefined` before its first load. */
  records(): readonly BotPrimaryRecord[] | undefined;
  /**
   * The custom Bots the chat search index covers (CAN-9199 B1), as main's
   * full scan lists them (`registeredCustomBotProjectIds`): none while the
   * `bots` experiment is off, never a deleted Bot or the default Bot.
   */
  customBotProjectIds(): Promise<readonly string[]>;
  /**
   * A custom Bot's home for a Git file revert (CAN-9912 L6, Ruling 13:58):
   * only a live Bot with the `bots` experiment on (the entry guard), else
   * `bot_storage_unavailable`. The default Bot has no home here (CAN-4735).
   */
  gitHome(projectId: string): Promise<string>;
  /** A custom Bot's home path, read from no record; `undefined` for any other id. */
  homePath(projectId: string): string | undefined;
}

const botStorageAuthorities = new Map<string, DaemonBotStorageAuthority>();

/**
 * The Bot storage authority over `dataRoot`, one per data root, so the
 * installed RepositoryPort and the chat scope module answer from the same
 * registry view. Reads only: the daemon's Bots module stays the writer.
 */
export function daemonBotStorageAuthority(
  dataRoot: string,
): DaemonBotStorageAuthority {
  const existing = botStorageAuthorities.get(dataRoot);
  if (existing) return existing;
  const gate = createLabsChoicesBotsGate(dataRoot);
  const store = createBotRegistryStore({
    filePath: join(dataRoot, 'bots.json'),
    now: () => new Date(),
    isEnabled: gate.isEnabled,
    projectExists: createSavedLocalProjectExists(dataRoot),
    log: () => undefined,
  });
  const home = createBotHomeService({
    dataRoot,
    store,
    isEnabled: gate.isEnabled,
  });
  let loaded = false;
  const customBot = (projectId: string): BotId | undefined => {
    const botId = botIdForProjectId(projectId);
    return botId === null || botId === APP_ADVISOR_BOT_ID ? undefined : botId;
  };
  const authority: DaemonBotStorageAuthority = {
    guardStorage: async (projectId, targets) => {
      await gate.refresh();
      await store.loadForRead();
      loaded = true;
      try {
        await home.guardCustomBotStorage(projectId, targets);
      } catch (error) {
        if (error instanceof BotHomeUnavailableError)
          throw new DaemonRepositoryPortRefusalError(
            'bot_storage_unavailable',
            error.message,
          );
        throw error;
      }
    },
    records: () => (loaded ? store.snapshot() : undefined),
    customBotProjectIds: async () => {
      if (!(await gate.refresh())) return [];
      await store.loadForRead();
      loaded = true;
      return store
        .snapshot()
        .filter(
          ({ botId, deletedAt }) =>
            deletedAt === null &&
            botId !== APP_ADVISOR_BOT_ID &&
            isBotId(botId),
        )
        .map(({ botId }) => projectIdForBotId(botId));
    },
    gitHome: async (projectId) => {
      const botId = customBot(projectId);
      if (botId === undefined)
        throw new DaemonRepositoryPortRefusalError(
          'bot_storage_unavailable',
          'This Bot has no Git home here.',
        );
      await gate.refresh();
      await store.loadForRead();
      loaded = true;
      try {
        await home.guardCustomBotProjectEntry(projectId);
      } catch (error) {
        if (error instanceof BotHomeUnavailableError)
          throw new DaemonRepositoryPortRefusalError(
            'bot_storage_unavailable',
            error.message,
          );
        throw error;
      }
      return home.customBotHomeDir(botId);
    },
    homePath: (projectId) => {
      const botId = customBot(projectId);
      return botId === undefined ? undefined : home.customBotHomeDir(botId);
    },
  };
  botStorageAuthorities.set(dataRoot, authority);
  return authority;
}

export interface DaemonRepositoryPortS4Options {
  /**
   * The Bot storage authority; without one every Bot scope refuses
   * `bot_scope_unserved`, as before CAN-9909 8a-H SC-1.
   */
  readonly bots?: DaemonBotStorageAuthority;
  /**
   * Whether the process model catalog is hydrated, so a legacy harness
   * inference reads the same catalog the desktop read. Defaults to the
   * execution-engine model registry and gateway catalog hydration flags.
   */
  readonly modelCatalogHydrated?: () => boolean;
}

function botScopeUnserved(message?: string): DaemonRepositoryPortRefusalError {
  return new DaemonRepositoryPortRefusalError(
    'bot_scope_unserved',
    message ?? 'Bot chat scopes are not served by the daemon.',
  );
}

/**
 * How a project is treated here: `bot` for a Bot's exact canonical ID when
 * `served`, `other` for any project that is no Bot, or a refusal. A project ID
 * outside the shared workspace ID shape is refused first, so a filesystem
 * alias of a Bot folder (a path separator, `..`, a trailing dot or space
 * Windows strips, a stream suffix) can never pass as an ordinary project
 * here, whatever scope admission did before. Anything that only looks like a
 * Bot (another casing, the Bot prefix with any suffix) always refuses: the
 * desktop treats it as an ordinary project, so it could skip confinement.
 */
function classifyBotScope(
  projectId: unknown,
  served: boolean,
): 'bot' | 'other' | DaemonRepositoryPortRefusalError {
  if (!CoreWorkspaceRecordsWorkspaceIdSchema.safeParse(projectId).success)
    return new DaemonRepositoryPortRefusalError(
      'invalid_project_id',
      'The chat scope has no valid project ID.',
    );
  if (typeof projectId !== 'string') return botScopeUnserved();
  const kind = classifyChatScopeProject(projectId);
  if (kind === 'bot_alias') return botScopeUnserved();
  if (kind !== 'bot') return 'other';
  return served ? 'bot' : botScopeUnserved();
}

function defaultModelCatalogHydrated(): boolean {
  return hasHydratedModelRegistry() && hasHydratedGatewayCatalog();
}

/**
 * Staged for S0's composite daemon port installer, as the S2 and S3
 * WorkspacePort members are; S11b composes the chat host over them.
 *
 * - `guardBotStorage` resolves for any project that is no Bot, which is what
 *   the desktop guard does. For a Bot's canonical ID it runs the Bot storage
 *   authority's guard; without an authority, and for any Bot look-alike, it
 *   rejects before any path is used, fail-closed on its own.
 * - The two Primary predicates answer as Electron main's
 *   (main/bots/primary-chat.ts) from the authority's loaded registry, which
 *   names no Primary before it first loads (the tab's Primary role still
 *   protects). Without an authority they throw for a Bot project, so a
 *   removal or auto-archive of a Bot chat aborts instead of treating it as
 *   unprotected. They answer `false` for any other project.
 * - `hasShutdownRecordForTurn` always rejects: `false` would change the
 *   legacy turn-state recovery, so the scope's migration is refused instead.
 */
export function createDaemonRepositoryPortS4Members(
  options: DaemonRepositoryPortS4Options = {},
): DaemonRepositoryPortS4Members {
  const modelCatalogHydrated =
    options.modelCatalogHydrated ?? defaultModelCatalogHydrated;
  const { bots } = options;
  /** The loaded records for a Bot's canonical ID, `undefined` for any other project. */
  const primaryRecords = (
    projectId: string,
  ): readonly BotPrimaryRecord[] | undefined => {
    const scope = classifyBotScope(projectId, bots !== undefined);
    if (scope instanceof DaemonRepositoryPortRefusalError) throw scope;
    if (scope === 'other') return undefined;
    // Before its first load the registry names no Primary, as on the desktop
    // (main/bots/primary-chat.ts); the tab's Primary role still protects.
    return bots?.records() ?? [];
  };
  return {
    guardBotStorage: async (projectId, targets) => {
      const scope = classifyBotScope(projectId, bots !== undefined);
      if (scope instanceof DaemonRepositoryPortRefusalError) throw scope;
      if (scope === 'bot') await bots?.guardStorage(projectId, targets);
    },
    isTombstonedBotPrimaryScope: (projectId, worktreeId) => {
      const records = primaryRecords(projectId);
      if (records === undefined || worktreeId !== BOT_PRIMARY_SCOPE_ID)
        return false;
      const botId = botIdForProjectId(projectId);
      return records.some(
        (record) =>
          record.botId === botId &&
          record.kind === 'custom' &&
          record.deletedAt !== null,
      );
    },
    isRegistryPrimaryChat: (projectId, worktreeId, tabId) => {
      const records = primaryRecords(projectId);
      if (records === undefined || worktreeId !== BOT_PRIMARY_SCOPE_ID)
        return false;
      const botId = botIdForProjectId(projectId);
      // Every Bot, the default Bot's Primary included (BOTS-20).
      return records.some(
        (record) =>
          record.botId === botId &&
          record.deletedAt === null &&
          record.primaryChatId === tabId,
      );
    },
    hasShutdownRecordForTurn: () =>
      Promise.reject(
        new DaemonRepositoryPortRefusalError(
          'legacy_shutdown_record_unserved',
          'The daemon has no usage-limit shutdown records; this legacy chat must be migrated by the desktop.',
        ),
      ),
    normalizeLegacyPluginSelections: (input) =>
      normalizePluginSelections(input),
    inferLegacyExecutionHarness: (input) => {
      // Only a started chat with a model reads the catalog.
      if (
        input.hasStarted &&
        input.model !== undefined &&
        !modelCatalogHydrated()
      )
        throw new DaemonRepositoryPortRefusalError(
          'model_catalog_unhydrated',
          'The model catalog is not loaded yet, so a legacy chat harness cannot be inferred.',
        );
      return inferLegacyExecutionHarness(input);
    },
  };
}
