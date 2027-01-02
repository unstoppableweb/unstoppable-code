import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import {
  assertBotBrowserProfileSavable,
  BotBrowserProfileAgentAccessOffError,
  BotBrowserProfileUnknownError,
  type BotBrowserProfileHost,
} from './browser-profile-setting';
import {
  BOT_GRANTS,
  BOT_INSTRUCTION_DEFINITIONS,
  CORE_BOTS_OWNER_SCOPE_SCHEMA_REVISION,
  BOT_HOME_INSTRUCTION_DEFINITIONS,
  BOT_PRIMARY_INSTRUCTION_DEFINITIONS,
  BOT_QUERY_DEFINITIONS,
  BOT_SETUP_QUERY_DEFINITIONS,
  BOT_STREAM_DEFINITIONS,
  type BotCreateParams,
  type BotEventsItem,
  type BotGetParams,
  type BotListResult,
  type BotPlacementPinsSetParams,
  type BotPlacementUpdateParams,
  type BotHomePrepareParams,
  type BotHomePrepareResult,
  type BotPrimarySetParams,
  type BotRecord,
  type BotResult,
  type BotSetPinsParams,
  type BotSettingsGetParams,
  type BotSettingsGetResult,
  type BotCheckInsGetParams,
  type BotCheckInsGetResult,
  type BotTriggersGetParams,
  type BotTriggersGetResult,
  type BotBrowserProfileGetParams,
  type BotBrowserProfileGetResult,
  type BotSettingsSaveParams,
  type BotSettingsSaveResult,
  type BotSetupPinsParams,
  type BotSetupPinsResult,
  type BotUpdateParams,
} from '@canopy/protocol/canopy-core';
import { normalizeArchiveRetentionDays } from '@canopy/protocol/archive-retention';
import { APP_ADVISOR_BOT_ID, type BotId } from '@canopy/protocol/chat-targets';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../runtime/errors';
import type { CanopyHandlerContext } from '../../runtime/types';
import {
  assertBotSettingsKindWritable,
  readBotCheckInView,
  readBotTriggerView,
  readBotBrowserProfileView,
  BotDefinitionVersionError,
  BotSettingsUnreadableError,
  createBotHomeService,
  createBotSettingsStore,
  saveBotTemplateProvenance,
  toCoreBotOperationError,
  type BotHomeService,
  type BotSettingsStore,
} from './bot-home';
import {
  botArchiveLifecycle,
  BotRegistryError,
  buildBotRegistryReceipt as botReceipt,
  createBotRegistryStore,
  createBotVisibility,
  isBotProvisionable,
  type BotCreateInput,
  type BotRegistryStore,
  type BotUpdatePatch,
  type BotVisibility,
} from './registry-store';
import { readBotPinScopeEvidence, type BotPinScopeSource } from './pin-scope';
import {
  isBotScopeConfirmed,
  isBotScopeSettled,
  resolveBotScope,
} from '@canopy/protocol/bots/bot-scope';
import type { RemoteBotMode } from '@canopy/protocol/remote-control/bot-mode-read';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import type { BotMode } from '@canopy/protocol/bots/bot-mode';
import { readSavedSetupPins } from './saved-projects';

export const CORE_BOTS_B1_QUERY_DEFINITIONS = {
  ...BOT_SETUP_QUERY_DEFINITIONS,
  'core.bots.list': BOT_QUERY_DEFINITIONS['core.bots.list'],
  'core.bots.get': BOT_QUERY_DEFINITIONS['core.bots.get'],
  'core.bots.mode.get': BOT_QUERY_DEFINITIONS['core.bots.mode.get'],
  'core.bots.settings.get': BOT_QUERY_DEFINITIONS['core.bots.settings.get'],
  'core.bots.checkIns.get': BOT_QUERY_DEFINITIONS['core.bots.checkIns.get'],
  'core.bots.triggers.get': BOT_QUERY_DEFINITIONS['core.bots.triggers.get'],
  'core.bots.browserProfile.get':
    BOT_QUERY_DEFINITIONS['core.bots.browserProfile.get'],
} as const;

export const CORE_BOTS_B1_INSTRUCTION_DEFINITIONS = {
  'core.bots.create': BOT_INSTRUCTION_DEFINITIONS['core.bots.create'],
  'core.bots.update': BOT_INSTRUCTION_DEFINITIONS['core.bots.update'],
  'core.bots.pins.set': BOT_INSTRUCTION_DEFINITIONS['core.bots.pins.set'],
  'core.bots.placement.update':
    BOT_INSTRUCTION_DEFINITIONS['core.bots.placement.update'],
  'core.bots.placement.pins.set':
    BOT_INSTRUCTION_DEFINITIONS['core.bots.placement.pins.set'],
  'core.bots.settings.save':
    BOT_INSTRUCTION_DEFINITIONS['core.bots.settings.save'],
  'core.bots.home.prepare':
    BOT_HOME_INSTRUCTION_DEFINITIONS['core.bots.home.prepare'],
  'core.bots.primary.set':
    BOT_PRIMARY_INSTRUCTION_DEFINITIONS['core.bots.primary.set'],
} as const;

export const CORE_BOTS_B1_STREAM_DEFINITIONS = {
  'core.bots.events': BOT_STREAM_DEFINITIONS['core.bots.events'],
} as const;

export const CORE_BOTS_PEER_CALLER_GRANTS = [
  BOT_GRANTS.read,
  BOT_GRANTS.placementWrite,
] as const;

export const CORE_BOTS_OWNER_GRANTS = [
  BOT_GRANTS.read,
  BOT_GRANTS.write,
  BOT_GRANTS.placementWrite,
] as const;

export { toCoreBotOperationError };

function toPostCreateOperationError(
  error: unknown,
  keyed: boolean,
): CanopyOperationError {
  const mapped = toCoreBotOperationError(error);
  return new CanopyOperationError(
    {
      ...mapped.payload,
      retry: keyed ? { kind: 'same_idempotency_key' } : { kind: 'never' },
    },
    error,
  );
}

async function withBotErrors<Value>(
  operation: () => Promise<Value>,
): Promise<Value> {
  try {
    return await operation();
  } catch (error) {
    throw toCoreBotOperationError(error);
  }
}

export type BotModeReader = (
  botId: BotId,
  ctx: CanopyHandlerContext,
  readBot: (memberships: readonly string[]) => Promise<{
    context: WorkspaceContext | null;
    scopeConfirmed: boolean;
    botMode: BotMode | null;
  }>,
) => Promise<RemoteBotMode>;

export interface CoreBotsModuleOptions {
  readonly readMode?: BotModeReader;
  readonly dataRoot: string;
  readonly isEnabled: () => boolean;
  readonly refreshEnabled?: () => Promise<boolean>;
  readonly projectExists: (projectId: string) => Promise<boolean>;
  readonly pinScope?: BotPinScopeSource;
  readonly now?: () => Date;
  readonly log?: (message: string, error?: unknown) => void;
  readonly syncDirectory?: (directoryPath: string) => Promise<void>;
  readonly platform?: NodeJS.Platform;
  readonly brandInternalName?: string;
  readonly writePrimaryTab?: (
    botId: BotId,
    primaryChatId: string,
    assertCurrent: () => void,
  ) => Promise<void>;
  readonly commitFirstTask?: (
    botId: BotId,
    assertCurrent: () => void,
  ) => Promise<void>;
  readonly provisionPrimary?: (
    bot: BotRecord,
    signal: AbortSignal,
  ) => Promise<void>;
  readonly browserProfiles?: BotBrowserProfileHost;
}

export interface CoreBotsModuleResult {
  readonly module: RuntimeModule;
  readonly store: BotRegistryStore;
  readonly visibility: BotVisibility;
  readonly home: BotHomeService;
  readonly settings: BotSettingsStore;
  readonly emitEvent: (event: BotEventsItem) => void;
  readonly completePrimary: (botId: BotId) => Promise<void>;
  readonly onCheckInSettingsSaved: (
    listener: (botId: BotId) => void,
  ) => () => void;
  readonly onBotModeSaved: (listener: (botId: BotId) => void) => () => void;
}

export function createCoreBotsModule(
  options: CoreBotsModuleOptions,
): CoreBotsModuleResult {
  let stopped = false;
  const checkInSettingsListeners = new Set<(botId: BotId) => void>();
  const botModeListeners = new Set<(botId: BotId) => void>();
  const notifySaved = (
    listeners: ReadonlySet<(botId: BotId) => void>,
    botId: BotId,
  ): void => {
    for (const listener of listeners) {
      try {
        listener(botId);
      } catch {}
    }
  };
  const onSaved =
    (listeners: Set<(botId: BotId) => void>) =>
    (listener: (botId: BotId) => void): (() => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    };
  const log =
    options.log ??
    ((message: string, error?: unknown): void => {
      const detail =
        error instanceof Error
          ? error.message
          : typeof error === 'string'
            ? error
            : '';
      process.stderr.write(
        `${JSON.stringify({ level: 'warn', message, error: detail })}\n`,
      );
    });
  const store = createBotRegistryStore({
    filePath: join(options.dataRoot, 'bots.json'),
    now: options.now ?? ((): Date => new Date()),
    isEnabled: options.isEnabled,
    projectExists: options.projectExists,
    log: (message, error) => log(`[bots] ${message}`, error),
    ...(options.syncDirectory && { syncDirectory: options.syncDirectory }),
    ...(options.pinScope && { pinScope: options.pinScope }),
  });
  const visibility = createBotVisibility({
    store,
    isEnabled: options.isEnabled,
    projectExists: options.projectExists,
    log: (message) => log(message),
    ...(options.pinScope && { pinScope: options.pinScope }),
  });
  const home = createBotHomeService({
    dataRoot: options.dataRoot,
    store,
    isEnabled: options.isEnabled,
    log,
    ...(options.platform && { platform: options.platform }),
    ...(options.syncDirectory && { syncDirectory: options.syncDirectory }),
  });
  const settings = createBotSettingsStore({
    home,
    ...(options.brandInternalName && {
      brandInternalName: options.brandInternalName,
    }),
    ...(options.syncDirectory && { syncDirectory: options.syncDirectory }),
  });

  const eventSubscribers = new Set<(item: BotEventsItem) => void>();
  const emitEvent = (item: BotEventsItem): void => {
    if (stopped || !options.isEnabled()) return;
    for (const listener of [...eventSubscribers]) {
      try {
        listener(item);
      } catch {}
    }
  };
  const unsubscribeCommit = store.onCommitted(() => {
    emitEvent({ kind: 'registry_changed' });
  });

  const requireNotStopped = async (): Promise<void> => {
    if (stopped) {
      throw new CanopyOperationError({
        kind: 'capability_unavailable',
        code: 'core.bots.unavailable',
        message: 'This service is stopping and no longer serves Bots.',
        retry: { kind: 'never' },
      });
    }
    if (options.refreshEnabled) {
      await options.refreshEnabled();
    }
  };

  const requireCustomBotId = (botId: BotId): void => {
    if (botId === APP_ADVISOR_BOT_ID)
      throw new BotRegistryError('default_bot_protected');
  };

  const requireLiveBot = (botId: BotId): BotRecord => {
    if (stopped || !options.isEnabled())
      throw new BotRegistryError('experiment_off');
    const current = store.snapshot().find((bot) => bot.botId === botId);
    if (
      !current ||
      current.deletedAt !== null ||
      botArchiveLifecycle(current) === 'archived'
    )
      throw new BotRegistryError('unknown_bot');
    return current;
  };

  const finishPrimary = async (
    record: BotRecord,
    primaryChatId: string,
    onFirstTaskFailure?: (error: unknown) => void,
  ): Promise<void> => {
    const assertCurrent = (): void => {
      const current = requireLiveBot(record.botId);
      if (
        current.primaryRevision !== record.primaryRevision ||
        current.primaryChatId !== primaryChatId
      )
        throw new BotRegistryError('revision_conflict');
    };
    await options.writePrimaryTab?.(record.botId, primaryChatId, assertCurrent);
    if (
      record.kind !== 'custom' ||
      botArchiveLifecycle(requireLiveBot(record.botId)) !== 'active'
    )
      return;
    try {
      await options.commitFirstTask?.(record.botId, () => {
        assertCurrent();
        if (botArchiveLifecycle(requireLiveBot(record.botId)) !== 'active')
          throw new BotRegistryError('archive_in_progress');
      });
    } catch (error) {
      if (!onFirstTaskFailure) throw error;
      onFirstTaskFailure(error);
    }
  };

  const completePrimary = async (botId: BotId): Promise<void> => {
    await requireNotStopped();
    await store.loadForRead();
    let record = requireLiveBot(botId);
    if (record.primaryChatId === null) {
      try {
        record = await store.setPrimary(
          botId,
          record.primaryRevision,
          randomUUID(),
          () => {
            requireLiveBot(botId);
          },
        );
      } catch (error) {
        if (
          !(error instanceof BotRegistryError) ||
          error.reason !== 'revision_conflict'
        )
          throw error;
        record = requireLiveBot(botId);
      }
    }
    if (record.primaryChatId === null)
      throw new BotRegistryError('revision_conflict');
    await finishPrimary(record, record.primaryChatId);
  };

  const module = defineRuntimeModule({
    name: 'core.bots',
    plane: 'core',
    services: [
      {
        name: 'core.bots',
        plane: 'core',
        stop: {
          3: (): void => {
            stopped = true;
            unsubscribeCommit();
            eventSubscribers.clear();
          },
        },
      },
    ],
    definitions: {
      queries: CORE_BOTS_B1_QUERY_DEFINITIONS,
      instructions: CORE_BOTS_B1_INSTRUCTION_DEFINITIONS,
      streams: CORE_BOTS_B1_STREAM_DEFINITIONS,
    },
    handlers: {
      queries: {
        'core.bots.list': async (): Promise<BotListResult> =>
          withBotErrors(async () => {
            await requireNotStopped();
            return { bots: await visibility.readVisibleBots() };
          }),
        'core.bots.get': async (params: BotGetParams): Promise<BotResult> =>
          withBotErrors(async () => {
            await requireNotStopped();
            return { bot: await visibility.readVisibleBot(params.botId) };
          }),
        'core.bots.setup.pins': async (
          params: BotSetupPinsParams,
        ): Promise<BotSetupPinsResult> =>
          withBotErrors(async () => {
            await requireNotStopped();
            if (!options.isEnabled())
              throw new BotRegistryError('experiment_off');
            return {
              pins: await readSavedSetupPins(
                options.dataRoot,
                params.projectIds,
              ),
            };
          }),
        'core.bots.mode.get': async ({ botId }, ctx) =>
          withBotErrors(async () => {
            if (!options.readMode) throw new BotRegistryError('storage_failed');
            return options.readMode(botId, ctx, async (memberships) => {
              await requireNotStopped();
              if (!options.isEnabled())
                throw new BotRegistryError('experiment_off');
              if (botId === APP_ADVISOR_BOT_ID)
                return { context: null, scopeConfirmed: true, botMode: null };
              const bot = await visibility.readVisibleBot(botId);
              const { botMode } = await settings.read(botId);
              const { owners } = await readBotPinScopeEvidence(
                options.pinScope,
                isBotScopeSettled(bot.ownerScope)
                  ? []
                  : bot.pins.map((pin) => pin.projectId),
              );
              const pinOwner = (id: string): WorkspaceContext | null =>
                owners.get(id) ?? null;
              const resolution = resolveBotScope(bot, pinOwner, {
                memberships,
              });
              const scope =
                resolution.status === 'decided' ? resolution.scope : null;
              const context =
                scope?.kind === 'organization' &&
                !memberships.includes(scope.organizationId)
                  ? null
                  : scope;
              return {
                context,
                scopeConfirmed: isBotScopeConfirmed(
                  bot,
                  resolution,
                  pinOwner,
                  memberships,
                ),
                botMode,
              };
            });
          }),
        'core.bots.settings.get': async (
          params: BotSettingsGetParams,
        ): Promise<BotSettingsGetResult> =>
          withBotErrors(async () => {
            await requireNotStopped();
            if (!options.isEnabled())
              throw new BotRegistryError('experiment_off');
            requireCustomBotId(params.botId);
            const [instructions, stored] = await Promise.all([
              home.readCustomBotInstructions(params.botId),
              settings.read(params.botId),
            ]);
            return {
              instructions: {
                content: instructions.content,
                revision: instructions.revision,
              },
              archiveRetentionDays: normalizeArchiveRetentionDays(
                stored.archiveRetentionDays,
              ),
              autoArchiveDays: stored.autoArchiveDays,
              pluginSelections: stored.definition.pluginSelections,
              workAtOnce: stored.workAtOnce,
              botMode: stored.botMode,
              botModeIntroSeenAt: stored.botModeIntroSeenAt,
              resumeAfterUsageLimits: stored.resumeAfterUsageLimits,
              triggers: stored.triggers,
              answersTelegram: stored.answersTelegram,
              createdFromTemplate: stored.createdFromTemplate,
              checkIns: stored.checkIns,
              activeHours: stored.activeHours,
              suggestionsPerDay: stored.suggestionsPerDay,
            };
          }),
        'core.bots.checkIns.get': async (
          params: BotCheckInsGetParams,
        ): Promise<BotCheckInsGetResult> =>
          withBotErrors(async () => {
            await requireNotStopped();
            if (!options.isEnabled())
              throw new BotRegistryError('experiment_off');
            return readBotCheckInView(settings, params.botId);
          }),
        'core.bots.triggers.get': async (
          params: BotTriggersGetParams,
        ): Promise<BotTriggersGetResult> =>
          withBotErrors(async () => {
            await requireNotStopped();
            if (!options.isEnabled())
              throw new BotRegistryError('experiment_off');
            return readBotTriggerView(settings, params.botId);
          }),
        'core.bots.browserProfile.get': async (
          params: BotBrowserProfileGetParams,
        ): Promise<BotBrowserProfileGetResult> =>
          withBotErrors(async () => {
            await requireNotStopped();
            if (!options.isEnabled())
              throw new BotRegistryError('experiment_off');
            return readBotBrowserProfileView(settings, params.botId);
          }),
      },
      instructions: {
        'core.bots.create': (
          params: BotCreateParams,
          context: CanopyHandlerContext,
        ): Promise<BotResult> =>
          withBotErrors(async () => {
            await requireNotStopped();
            const input: BotCreateInput = { name: params.name };
            if (params.description !== undefined)
              input.description = params.description;
            if (params.glyph !== undefined) input.glyph = params.glyph;
            if (params.pins !== undefined) input.pins = params.pins;
            if (params.showInSidebar !== undefined)
              input.showInSidebar = params.showInSidebar;
            if (params.pinnedToTop !== undefined)
              input.pinnedToTop = params.pinnedToTop;
            if (params.ownerScope !== undefined)
              input.ownerScope = params.ownerScope;
            const record = await store.create(
              input,
              botReceipt(context, params),
            );
            try {
              if (isBotProvisionable(store, record.botId)) {
                await home.scaffoldNewCustomBotHome(record.botId);
                if (options.provisionPrimary) {
                  await options.provisionPrimary(record, context.signal);
                }
              }
            } catch (error) {
              throw toPostCreateOperationError(
                error,
                context.metadata.idempotencyKey !== undefined,
              );
            }
            return { bot: await visibility.projectVisible(record) };
          }),
        'core.bots.update': (
          params: BotUpdateParams,
          context: CanopyHandlerContext,
        ): Promise<BotResult> =>
          withBotErrors(async () => {
            await requireNotStopped();
            const patch: BotUpdatePatch = params.patch;
            const record = await store.update(
              params.botId,
              params.expectedRevision,
              patch,
              botReceipt(context, params),
            );
            return { bot: await visibility.projectVisible(record) };
          }),
        'core.bots.pins.set': (
          params: BotSetPinsParams,
          context: CanopyHandlerContext,
        ): Promise<BotResult> =>
          withBotErrors(async () => {
            await requireNotStopped();
            const record = await store.setPins(
              params.botId,
              params.expectedRevision,
              params.projectIds,
              botReceipt(context, params),
            );
            return { bot: await visibility.projectVisible(record) };
          }),
        'core.bots.placement.update': (
          params: BotPlacementUpdateParams,
          context: CanopyHandlerContext,
        ): Promise<BotResult> =>
          withBotErrors(async () => {
            await requireNotStopped();
            const patch: BotUpdatePatch = params.patch;
            const record = await store.update(
              params.botId,
              params.expectedRevision,
              patch,
              botReceipt(context, params, 'core.bots.placement.update'),
            );
            return { bot: await visibility.projectVisible(record) };
          }),
        'core.bots.placement.pins.set': (
          params: BotPlacementPinsSetParams,
          context: CanopyHandlerContext,
        ): Promise<BotResult> =>
          withBotErrors(async () => {
            await requireNotStopped();
            const record = await store.setPins(
              params.botId,
              params.expectedRevision,
              params.projectIds,
              botReceipt(context, params, 'core.bots.placement.pins.set'),
            );
            return { bot: await visibility.projectVisible(record) };
          }),
        'core.bots.home.prepare': (
          params: BotHomePrepareParams,
        ): Promise<BotHomePrepareResult> =>
          withBotErrors(async () => {
            await requireNotStopped();
            await home.ensureCustomBotTurnHome(params.botId);
            return {};
          }),
        'core.bots.primary.set': (
          params: BotPrimarySetParams,
        ): Promise<BotResult> =>
          withBotErrors(async () => {
            await requireNotStopped();
            const record = await store.setPrimary(
              params.botId,
              params.expectedPrimaryRevision,
              params.primaryChatId,
              () => {
                requireLiveBot(params.botId);
              },
            );
            await finishPrimary(record, params.primaryChatId, (error) =>
              log("[bots] A Bot's first Task could not be made:", error),
            );
            return { bot: await visibility.projectVisible(record) };
          }),
        'core.bots.settings.save': (
          params: BotSettingsSaveParams,
        ): Promise<BotSettingsSaveResult> =>
          withBotErrors(async () => {
            await requireNotStopped();
            if (!options.isEnabled())
              throw new BotRegistryError('experiment_off');
            assertBotSettingsKindWritable(params.botId, params.kind);
            switch (params.kind) {
              case 'instructions': {
                const revision = await home.saveCustomBotInstructions(
                  params.botId,
                  {
                    content: params.content,
                    revision: params.revision,
                  },
                );
                emitEvent({ kind: 'settings_changed', botId: params.botId });
                return { kind: 'instructions', revision };
              }
              case 'retention': {
                try {
                  const saved = await settings.update(
                    params.botId,
                    {
                      ...(params.archiveRetentionDays === undefined
                        ? {}
                        : {
                            archiveRetentionDays: params.archiveRetentionDays,
                          }),
                      ...(params.autoArchiveDays === undefined
                        ? {}
                        : { autoArchiveDays: params.autoArchiveDays }),
                    },
                    { durable: true },
                  );
                  emitEvent({ kind: 'settings_changed', botId: params.botId });
                  return {
                    kind: 'retention',
                    archiveRetentionDays: normalizeArchiveRetentionDays(
                      saved.archiveRetentionDays,
                    ),
                    autoArchiveDays: saved.autoArchiveDays,
                  };
                } catch (error) {
                  if (error instanceof BotSettingsUnreadableError)
                    return { kind: 'refused', reason: 'settings_unreadable' };
                  if (error instanceof BotDefinitionVersionError)
                    return {
                      kind: 'refused',
                      reason: 'unsupported_definition_version',
                    };
                  throw error;
                }
              }
              case 'plugins': {
                try {
                  const saved = await settings.update(
                    params.botId,
                    {
                      pluginSelections: params.pluginSelections,
                    },
                    { durable: true },
                  );
                  emitEvent({ kind: 'settings_changed', botId: params.botId });
                  return {
                    kind: 'plugins',
                    pluginSelections: saved.definition.pluginSelections,
                  };
                } catch (error) {
                  if (error instanceof BotSettingsUnreadableError)
                    return { kind: 'refused', reason: 'settings_unreadable' };
                  if (error instanceof BotDefinitionVersionError)
                    return {
                      kind: 'refused',
                      reason: 'unsupported_definition_version',
                    };
                  throw error;
                }
              }
              case 'workAtOnce': {
                try {
                  const saved = await settings.update(
                    params.botId,
                    { workAtOnce: params.workAtOnce },
                    { durable: true },
                  );
                  emitEvent({ kind: 'settings_changed', botId: params.botId });
                  return { kind: 'workAtOnce', workAtOnce: saved.workAtOnce };
                } catch (error) {
                  if (error instanceof BotSettingsUnreadableError)
                    return { kind: 'refused', reason: 'settings_unreadable' };
                  if (error instanceof BotDefinitionVersionError)
                    return {
                      kind: 'refused',
                      reason: 'unsupported_definition_version',
                    };
                  throw error;
                }
              }
              case 'botMode': {
                try {
                  const saved = await settings.update(
                    params.botId,
                    { botMode: params.botMode },
                    { durable: true },
                  );
                  notifySaved(botModeListeners, params.botId);
                  emitEvent({ kind: 'settings_changed', botId: params.botId });
                  return { kind: 'botMode', botMode: saved.botMode };
                } catch (error) {
                  if (error instanceof BotSettingsUnreadableError)
                    return { kind: 'refused', reason: 'settings_unreadable' };
                  if (error instanceof BotDefinitionVersionError)
                    return {
                      kind: 'refused',
                      reason: 'unsupported_definition_version',
                    };
                  throw error;
                }
              }
              case 'botModeIntroSeen': {
                try {
                  const saved = await settings.recordBotModeIntroSeen(
                    params.botId,
                  );
                  return { kind: 'botModeIntroSeen', ...saved };
                } catch (error) {
                  if (error instanceof BotSettingsUnreadableError)
                    return { kind: 'refused', reason: 'settings_unreadable' };
                  if (error instanceof BotDefinitionVersionError)
                    return {
                      kind: 'refused',
                      reason: 'unsupported_definition_version',
                    };
                  throw error;
                }
              }
              case 'resumeAfterUsageLimits': {
                try {
                  const saved = await settings.update(
                    params.botId,
                    { resumeAfterUsageLimits: params.resumeAfterUsageLimits },
                    { durable: true },
                  );
                  return {
                    kind: 'resumeAfterUsageLimits',
                    resumeAfterUsageLimits: saved.resumeAfterUsageLimits,
                  };
                } catch (error) {
                  if (error instanceof BotSettingsUnreadableError)
                    return { kind: 'refused', reason: 'settings_unreadable' };
                  if (error instanceof BotDefinitionVersionError)
                    return {
                      kind: 'refused',
                      reason: 'unsupported_definition_version',
                    };
                  throw error;
                }
              }
              case 'checkIns':
              case 'activeHours':
              case 'suggestionsPerDay': {
                try {
                  const saved = await settings.update(
                    params.botId,
                    params.kind === 'checkIns'
                      ? {
                          checkInsChange: {
                            ...(params.enabled === undefined
                              ? {}
                              : { enabled: params.enabled }),
                            ...(params.dismissOffer === true
                              ? { dismissOffer: true }
                              : {}),
                          },
                        }
                      : params.kind === 'activeHours'
                        ? { activeHours: params.activeHours }
                        : { suggestionsPerDay: params.suggestionsPerDay },
                    { durable: true },
                  );
                  notifySaved(checkInSettingsListeners, params.botId);
                  return params.kind === 'checkIns'
                    ? { kind: 'checkIns', checkIns: saved.checkIns }
                    : params.kind === 'activeHours'
                      ? { kind: 'activeHours', activeHours: saved.activeHours }
                      : {
                          kind: 'suggestionsPerDay',
                          suggestionsPerDay: saved.suggestionsPerDay,
                        };
                } catch (error) {
                  if (error instanceof BotSettingsUnreadableError)
                    return { kind: 'refused', reason: 'settings_unreadable' };
                  if (error instanceof BotDefinitionVersionError)
                    return {
                      kind: 'refused',
                      reason: 'unsupported_definition_version',
                    };
                  throw error;
                }
              }
              case 'browserProfile': {
                try {
                  await assertBotBrowserProfileSavable(
                    options.browserProfiles,
                    params.browserProfile,
                  );
                  const saved = await settings.update(
                    params.botId,
                    { browserProfile: params.browserProfile },
                    { durable: true },
                  );
                  return {
                    kind: 'browserProfile',
                    browserProfile: saved.browserProfile,
                  };
                } catch (error) {
                  if (error instanceof BotBrowserProfileUnknownError)
                    return {
                      kind: 'refused',
                      reason: error.unreadable
                        ? 'browser_profile_unreadable'
                        : 'unknown_browser_profile',
                    };
                  if (error instanceof BotBrowserProfileAgentAccessOffError)
                    return {
                      kind: 'refused',
                      reason: 'browser_profile_agent_access_off',
                    };
                  if (error instanceof BotSettingsUnreadableError)
                    return { kind: 'refused', reason: 'settings_unreadable' };
                  if (error instanceof BotDefinitionVersionError)
                    return {
                      kind: 'refused',
                      reason: 'unsupported_definition_version',
                    };
                  throw error;
                }
              }
              case 'answersTelegram': {
                try {
                  const saved = await settings.update(
                    params.botId,
                    { answersTelegram: params.answersTelegram },
                    { durable: true },
                  );
                  return {
                    kind: 'answersTelegram',
                    answersTelegram: saved.answersTelegram,
                  };
                } catch (error) {
                  if (error instanceof BotSettingsUnreadableError)
                    return { kind: 'refused', reason: 'settings_unreadable' };
                  if (error instanceof BotDefinitionVersionError)
                    return {
                      kind: 'refused',
                      reason: 'unsupported_definition_version',
                    };
                  throw error;
                }
              }
              case 'triggers': {
                try {
                  const saved = await settings.update(
                    params.botId,
                    { triggersChange: params.change },
                    { durable: true },
                  );
                  return { kind: 'triggers', triggers: saved.triggers };
                } catch (error) {
                  if (error instanceof BotSettingsUnreadableError)
                    return { kind: 'refused', reason: 'settings_unreadable' };
                  if (error instanceof BotDefinitionVersionError)
                    return {
                      kind: 'refused',
                      reason: 'unsupported_definition_version',
                    };
                  throw error;
                }
              }
              case 'templateProvenance': {
                try {
                  return {
                    kind: 'templateProvenance',
                    createdFromTemplate: await saveBotTemplateProvenance(
                      settings,
                      params.botId,
                      params.template,
                    ),
                  };
                } catch (error) {
                  if (error instanceof BotSettingsUnreadableError)
                    return { kind: 'refused', reason: 'settings_unreadable' };
                  if (error instanceof BotDefinitionVersionError)
                    return {
                      kind: 'refused',
                      reason: 'unsupported_definition_version',
                    };
                  throw error;
                }
              }
            }
          }),
      },
      streams: {
        'core.bots.events': async (_params, context, sink) => {
          await requireNotStopped();
          if (stopped || context.signal.aborted) {
            return (): void => {};
          }
          const listener = (item: BotEventsItem): void => {
            sink.emit(item);
          };
          eventSubscribers.add(listener);
          const cleanup = (): void => {
            context.signal.removeEventListener('abort', cleanup);
            eventSubscribers.delete(listener);
          };
          context.signal.addEventListener('abort', cleanup, { once: true });
          return cleanup;
        },
      },
    },
    schemaRevisions: {
      'core.bots.create': CORE_BOTS_OWNER_SCOPE_SCHEMA_REVISION,
    },
  });

  return {
    module,
    store,
    visibility,
    home,
    settings,
    emitEvent,
    completePrimary,
    onCheckInSettingsSaved: onSaved(checkInSettingsListeners),
    onBotModeSaved: onSaved(botModeListeners),
  };
}
