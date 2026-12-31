import { join } from 'node:path';
import {
  BotHomeUnavailableError,
  createBotHomeService,
  isCustomBotHomeAvailable,
} from '@canopy/core-runtime/node/bots/bot-home';
import { createLabsChoicesBotsGate } from '@canopy/core-runtime/node/bots/labs-gate';
import {
  createBotRegistryStore,
  readBotRegistryLoadState,
} from '@canopy/core-runtime/node/bots/registry-store';
import { createSavedLocalProjectExists } from '@canopy/core-runtime/node/bots/saved-projects';
import type { RepositoryPort } from '@canopy/core-runtime/node/chat/host/repository';
import { createUsageLimitedChatsStore } from '@canopy/core-runtime/node/chat/usage-limited-chats-store';
import {
  isChatTabPluginSelections,
  normalizePluginSelections,
  withSavedRemoteSelectionFields,
  DEFERRED_TOOLS_RELOAD_CONTINUATION_TEMPLATE,
  mergeChatPluginSelections,
} from '@canopy/execution-engine/lib/plugin-selections-normalization';
import {
  CLAUDE_MODELS,
  getExecutionHarnessForModel,
  getListedModelContextWindow,
  getModelSource,
  getProviderForModel,
  hasHydratedGatewayCatalog,
  hasHydratedModelRegistry,
  inferLegacyExecutionHarness,
  initClaudeModels,
  initModelAliases,
  OLLAMA_MODEL_PREFIX,
} from '@canopy/execution-engine/model-catalog';
import { AGENT_MODEL_PREFIX } from '@canopy/protocol/agents';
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
import { isSyntacticallyValidModelId } from '@canopy/protocol/models';
import { createDaemonPreferenceModelFacts } from './preference-model-facts';
import { DAEMON_PREFERENCE_MODEL_PINS } from './preference-model-pins.generated';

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

export {
  DEFERRED_TOOLS_RELOAD_CONTINUATION_TEMPLATE,
  mergeChatPluginSelections,
  getExecutionHarnessForModel,
  getListedModelContextWindow,
  getModelSource,
  getProviderForModel,
  inferLegacyExecutionHarness,
  normalizePluginSelections,
  withSavedRemoteSelectionFields,
  isChatTabPluginSelections,
};

export function loadDaemonClaudeModels(): void {
  if (CLAUDE_MODELS.length > 0) return;
  const { aliases, models } = DAEMON_PREFERENCE_MODEL_PINS;
  const pins = models.filter(({ harness }) => harness === 'claude');
  const ids = new Set(pins.map(({ id }) => id));
  initClaudeModels(
    pins.map(({ id, label, thinkingLevels }) => ({
      id,
      label,
      ...(thinkingLevels && { supportedThinkingLevels: [...thinkingLevels] }),
    })),
  );
  initModelAliases(
    Object.fromEntries(Object.entries(aliases).filter(([, id]) => ids.has(id))),
  );
}

export type DaemonRepositoryPortS4Members = Pick<
  RepositoryPort,
  | 'guardBotStorage'
  | 'isTombstonedBotPrimaryScope'
  | 'isRegistryPrimaryChat'
  | 'hasShutdownRecordForTurn'
  | 'normalizeLegacyPluginSelections'
  | 'inferLegacyExecutionHarness'
>;

interface BotPrimaryRecord {
  readonly botId: string;
  readonly kind: string;
  readonly deletedAt: string | null;
  readonly primaryChatId: string | null;
}

export interface DaemonBotStorageAuthority {
  guardStorage(projectId: string, targets: readonly string[]): Promise<void>;
  guardEntry(projectId: string): Promise<void>;
  records(): readonly BotPrimaryRecord[] | undefined;
  customBotProjectIds(): Promise<readonly string[]>;
  gitHome(projectId: string): Promise<string>;
  isBotAvailable(projectId: string): Promise<boolean>;
  hasCustomBot(projectId: string): Promise<boolean>;
  primaryChatId(projectId: string): Promise<string | null>;
  homePath(projectId: string): string | undefined;
  hasShutdownRecordForTurn(
    chatId: string,
    userMessageId: string,
  ): Promise<boolean>;
}

const botStorageAuthorities = new Map<string, DaemonBotStorageAuthority>();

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
  const usageLimitedChats = createUsageLimitedChatsStore({
    dataRoot,
    platform: null,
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
    guardEntry: async (projectId) => {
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
      await authority.guardEntry(projectId);
      return home.customBotHomeDir(botId);
    },
    isBotAvailable: async (projectId) => {
      const botId = botIdForProjectId(projectId);
      if (botId === null) return false;
      const labs = await gate.refreshState();
      if (labs === 'unavailable')
        throw new Error('The Labs choice for Bots could not be read.');
      if (labs === 'disabled') return false;
      if (botId === APP_ADVISOR_BOT_ID) return true;
      await store.loadForRead();
      loaded = true;
      return isCustomBotHomeAvailable(home, store, botId);
    },
    hasCustomBot: async (projectId) => {
      const botId = customBot(projectId);
      if (botId === undefined) return false;
      const { record } = await readBotRegistryLoadState(store, botId, {
        readOnly: true,
      });
      return record?.kind === 'custom';
    },
    primaryChatId: async (projectId) => {
      if (!(await gate.refresh())) return null;
      await store.loadForRead();
      loaded = true;
      const botId = botIdForProjectId(projectId);
      return (
        store
          .snapshot()
          .find((record) => record.botId === botId && record.deletedAt === null)
          ?.primaryChatId ?? null
      );
    },
    homePath: (projectId) => {
      const botId = customBot(projectId);
      return botId === undefined ? undefined : home.customBotHomeDir(botId);
    },
    hasShutdownRecordForTurn: async (chatId, userMessageId) => {
      try {
        return (await usageLimitedChats.list(true)).some(
          (entry) =>
            entry.resumeReason === 'app_shutdown' &&
            entry.chatId === chatId &&
            (entry.interruptedUserMessageId === undefined ||
              entry.interruptedUserMessageId === userMessageId),
        );
      } catch {
        return true;
      }
    },
  };
  botStorageAuthorities.set(dataRoot, authority);
  return authority;
}

export interface DaemonRepositoryPortS4Options {
  readonly bots?: DaemonBotStorageAuthority;
  readonly modelCatalogHydrated?: () => boolean;
  readonly pinnedHarness?: (model: string) => 'claude' | 'codex' | undefined;
}

function defaultPinnedHarness(): (
  model: string,
) => 'claude' | 'codex' | undefined {
  const facts = createDaemonPreferenceModelFacts({
    platform: process.platform,
  });
  return (model) => {
    const source = facts.modelSource(model);
    return source === 'claude-managed'
      ? 'claude'
      : source === 'codex-managed'
        ? 'codex'
        : undefined;
  };
}

function botScopeUnserved(message?: string): DaemonRepositoryPortRefusalError {
  return new DaemonRepositoryPortRefusalError(
    'bot_scope_unserved',
    message ?? 'Bot chat scopes are not served by the daemon.',
  );
}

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

type LegacyHarnessInput = Parameters<
  RepositoryPort['inferLegacyExecutionHarness']
>[0];

const MANAGED_MODEL_ID = /^(?:antigravity|copilot|cursor|opencode):/;

function legacyHarnessWithoutCatalog(
  input: LegacyHarnessInput,
  model: string,
  pinnedHarness: (model: string) => 'claude' | 'codex' | undefined,
): ReturnType<RepositoryPort['inferLegacyExecutionHarness']> {
  const { providerType } = input;
  if (providerType === 'antigravity' || providerType === 'opencode')
    return providerType;
  if (
    !isSyntacticallyValidModelId(model) ||
    model.startsWith(AGENT_MODEL_PREFIX)
  )
    return undefined;
  const pinned = pinnedHarness(model);
  if (pinned) return pinned;
  if (model.startsWith(OLLAMA_MODEL_PREFIX))
    return providerType === 'codex' ||
      providerType === 'cursor' ||
      providerType === 'copilot'
      ? undefined
      : 'claude';
  if (getModelSource(model) !== undefined)
    return inferLegacyExecutionHarness(input);
  if (MANAGED_MODEL_ID.test(model)) return undefined;
  return providerType === 'claude' || providerType === 'codex'
    ? providerType
    : undefined;
}

export function createDaemonRepositoryPortS4Members(
  options: DaemonRepositoryPortS4Options = {},
): DaemonRepositoryPortS4Members {
  const modelCatalogHydrated =
    options.modelCatalogHydrated ?? defaultModelCatalogHydrated;
  const pinnedHarness = options.pinnedHarness ?? defaultPinnedHarness();
  const { bots } = options;
  const primaryRecords = (
    projectId: string,
  ): readonly BotPrimaryRecord[] | undefined => {
    const scope = classifyBotScope(projectId, bots !== undefined);
    if (scope instanceof DaemonRepositoryPortRefusalError) throw scope;
    if (scope === 'other') return undefined;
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
      return records.some(
        (record) =>
          record.botId === botId &&
          record.deletedAt === null &&
          record.primaryChatId === tabId,
      );
    },
    hasShutdownRecordForTurn: (chatId, userMessageId) =>
      bots?.hasShutdownRecordForTurn(chatId, userMessageId) ??
      Promise.reject(
        new DaemonRepositoryPortRefusalError(
          'legacy_shutdown_record_unserved',
          'The daemon has no usage-limit shutdown records here, so this legacy chat cannot be migrated.',
        ),
      ),
    normalizeLegacyPluginSelections: (input) =>
      normalizePluginSelections(input),
    inferLegacyExecutionHarness: (input) => {
      if (!input.hasStarted || !input.model || modelCatalogHydrated())
        return inferLegacyExecutionHarness(input);
      const harness = legacyHarnessWithoutCatalog(
        input,
        input.model,
        pinnedHarness,
      );
      if (harness === undefined)
        throw new DaemonRepositoryPortRefusalError(
          'model_catalog_unhydrated',
          'The model catalog is not loaded, so this legacy chat harness cannot be known.',
        );
      return harness;
    },
  };
}
