import {
  CanopyOperationError,
  type CanopyHandlerContext,
} from '@canopy/core-runtime';
import {
  BotDefinitionVersionError,
  BotSettingsUnreadableError,
  toCoreBotOperationError,
} from '@canopy/core-runtime/node/bots/bot-home';
import {
  BotRegistryError,
  buildBotRegistryReceipt as botReceipt,
  isTrustedLocalDesktopBotCaller,
  type BotCreateInput,
  type BotRegistryStore,
  type BotUpdatePatch,
} from '@canopy/core-runtime/node/bots/registry-store';
import {
  BotMonitorError,
  toMonitorStartError,
} from '@canopy/core-runtime/node/bots/monitor-store';
import type { BotMonitorService } from '@canopy/core-runtime/node/bots/monitors';
import { toProposalOperationError } from '@canopy/core-runtime/node/bots/proposal-store';
import { normalizeArchiveRetentionDays } from '@canopy/protocol/archive-retention';
import { isBotLive } from '@canopy/protocol/bot-liveness';
import {
  APP_ADVISOR_BOT_ID,
  projectIdForBotId,
} from '@canopy/protocol/chat-targets';
import { BOT_ARCHIVE_SHARE_REFUSALS } from '@canopy/protocol/canopy-core';
import type {
  CanopyInstructionHandlerMap,
  CanopyQueryHandlerMap,
  CanopyStreamHandlerMap,
  BotArchiveParams,
  BotArchiveProgressParams,
  BotArchiveProgressResult,
  BotArchiveResult,
  BotCreateParams,
  BotDeleteParams,
  BotEventsItem,
  BotGetParams,
  BotListResult,
  BotMonitorNotifyParams,
  BotMonitorNotifyResult,
  BotMonitorStartParams,
  BotMonitorStartResult,
  BotMonitorStopParams,
  BotMonitorStopResult,
  BotMonitorsListResult,
  BotPlacementPinsSetParams,
  BotPlacementUpdateParams,
  BotProposalAnswerParams,
  BotProposalAnswerResult,
  BotProposalCreateParams,
  BotProposalCreateResult,
  BotProposalGetParams,
  BotProposalGetResult,
  BotRecord,
  BotResult,
  BotSetPinsParams,
  BotSettingsGetParams,
  BotSettingsGetResult,
  BotSettingsSaveParams,
  BotSettingsSaveResult,
  BotSharedUpdateApplyParams,
  BotSharedUpdateApplyResult,
  BotSharedUpdateDismissParams,
  BotSharedUpdateDismissResult,
  BotSharedUpdateReviewParams,
  BotSharedUpdateReviewResult,
  BotSharedUpdatesCheckParams,
  BotSharedUpdatesCheckResult,
  BotUnarchiveParams,
  BotUpdateParams,
} from '@canopy/protocol/canopy-core';
import {
  BOT_TURNS_RUNNING_REASON,
  BotArchiveIncompleteError,
  type BotArchiveService,
} from '../bots/archive';
import { BotDeleteError, type BotDeletionService } from '../bots/deletion';
import type { BotShareHandlers } from '../ipc/bot-share';
import { isBotsExperimentEnabled } from '../bots/gate';
import type { SharedBotUpdateChecker } from '../bots/share/bot-update';
import { getBotHomeService } from '../bots/bot-home';
import { getBotSettingsStore } from '../bots/bot-settings';
import { logMainProcessError } from '../lib/main-process-logging';
import { getBotRegistryStore } from '../bots/store-runtime';
import type * as DaemonBotsRoute from '../lib/daemon-bots-route';
import {
  projectVisible,
  readVisibleBot,
  readVisibleBots,
} from '../bots/visibility';
import { markBotSessionsForInstructionsChange } from '@canopy/core-runtime/node/agent/session';

let daemonBotsRoutePromise: Promise<typeof DaemonBotsRoute> | undefined;
function loadDaemonBotsRoute(): Promise<typeof DaemonBotsRoute> {
  return (daemonBotsRoutePromise ??= import('../lib/daemon-bots-route'));
}

export type CoreBotsQueryHandlers = Pick<
  CanopyQueryHandlerMap<CanopyHandlerContext>,
  | 'core.bots.list'
  | 'core.bots.get'
  | 'core.bots.settings.get'
  | 'core.bots.proposals.get'
  | 'core.bots.archive.progress'
  | 'core.bots.monitors.list'
  | 'core.bots.sharedUpdates.check'
  | 'core.bots.sharedUpdates.review'
>;

export type CoreBotsInstructionHandlers = Pick<
  CanopyInstructionHandlerMap<CanopyHandlerContext>,
  | 'core.bots.create'
  | 'core.bots.update'
  | 'core.bots.pins.set'
  | 'core.bots.placement.update'
  | 'core.bots.placement.pins.set'
  | 'core.bots.settings.save'
  | 'core.bots.delete'
  | 'core.bots.archive'
  | 'core.bots.unarchive'
  | 'core.bots.monitors.start'
  | 'core.bots.monitors.stop'
  | 'core.bots.monitors.notify'
  | 'core.bots.proposals.create'
  | 'core.bots.proposals.answer'
  | 'core.bots.sharedUpdates.dismiss'
  | 'core.bots.sharedUpdates.apply'
>;

export type CoreBotsStreamHandlers = Pick<
  CanopyStreamHandlerMap<CanopyHandlerContext>,
  'core.bots.events'
>;

export interface CoreBotsHost {
  store: Pick<BotRegistryStore, 'create' | 'update' | 'setPins' | 'snapshot'>;
  visibility: {
    readVisibleBots(): Promise<BotRecord[]>;
    readVisibleBot(botId: string): Promise<BotRecord>;
    projectVisible(record: BotRecord): Promise<BotRecord>;
  };
  postCreate: readonly ((bot: BotRecord) => Promise<void>)[];
  /** BOTS-56; defaults to the main archive service on first use. */
  archive?: Pick<BotArchiveService, 'archive' | 'unarchive' | 'progress'>;
  /**
   * BOTS-27: the Bot deletion owner over this host's `store`. The desktop
   * host uses the main one; a host built without it refuses
   * `core.bots.delete` instead of reaching main's registry.
   */
  deletion?: Pick<BotDeletionService, 'delete'>;
  /**
   * CAN-9988; defaults to the share IPC's own handlers, so an archive that
   * stops sharing waits in their per-Bot queue.
   */
  share?: Pick<BotShareHandlers, 'stopThenRun'>;
  /** BOTS-21; defaults to the main monitor service on first use. */
  monitors?: Pick<BotMonitorService, 'list' | 'stop'>;
  /** BOTS-21; defaults to the `bots` Labs experiment. */
  isEnabled?: () => boolean;
  /**
   * CAN-9529; defaults to main's checker on first use, kept for the
   * adapter's life as it holds each copy's last read of its share.
   */
  sharedUpdates?: SharedBotUpdateChecker;
}

export interface CoreBotsAdapter {
  queries: CoreBotsQueryHandlers;
  instructions: CoreBotsInstructionHandlers;
  streams: CoreBotsStreamHandlers;
}

const desktopBotsHost = (
  postCreate: CoreBotsHost['postCreate'],
): CoreBotsHost => ({
  store: getBotRegistryStore(),
  visibility: { readVisibleBots, readVisibleBot, projectVisible },
  postCreate,
  deletion: {
    delete: async (botId, expectedRevision) =>
      (await import('../bots/deletion-host'))
        .getBotDeletionService()
        .delete(botId, expectedRevision),
  },
});

/** CAN-9988: why an archive that stops sharing was refused (protocol). */
export { BOT_ARCHIVE_SHARE_REFUSALS };

const archiveShareRefusal = (
  reason: keyof typeof BOT_ARCHIVE_SHARE_REFUSALS,
): BotDeleteError =>
  new BotDeleteError(reason, BOT_ARCHIVE_SHARE_REFUSALS[reason]);

function toBotOperationError(error: unknown): CanopyOperationError {
  if (error instanceof CanopyOperationError) return error;
  if (error instanceof BotArchiveIncompleteError) {
    return new CanopyOperationError({
      kind: 'failed_precondition',
      code: 'core.bots.archiveIncomplete',
      message: error.message,
      details: { reason: 'archive_incomplete', steps: [...error.steps] },
      retry: { kind: 'never' },
    });
  }
  if (error instanceof BotDeleteError) return toBotDeleteOperationError(error);
  return toCoreBotOperationError(error);
}

/** BOTS-27: a refusal of the Bot deletion owner. */
function toBotDeleteOperationError(
  error: BotDeleteError,
): CanopyOperationError {
  switch (error.reason) {
    case 'turns_running':
      return new CanopyOperationError({
        kind: 'failed_precondition',
        code: 'core.bots.turnsRunning',
        message: BOT_TURNS_RUNNING_REASON,
        details: { reason: 'turns_running' },
        retry: { kind: 'never' },
      });
    case 'tasks_incomplete':
      return new CanopyOperationError({
        kind: 'failed_precondition',
        code: 'core.bots.tasksIncomplete',
        message: error.message,
        details: { reason: 'tasks_incomplete' },
        retry: { kind: 'never' },
      });
    case 'archive_incomplete':
      return new CanopyOperationError({
        kind: 'failed_precondition',
        code: 'core.bots.archiveIncomplete',
        message: error.message,
        details: { reason: 'archive_incomplete' },
        retry: { kind: 'never' },
      });
    case 'sharing_not_stopped':
      return new CanopyOperationError({
        kind: 'failed_precondition',
        code: 'core.bots.sharingNotStopped',
        message: error.message,
        details: { reason: 'sharing_not_stopped' },
        retry: { kind: 'never' },
      });
    case 'share_unconfirmed':
      return new CanopyOperationError({
        kind: 'failed_precondition',
        code: 'core.bots.shareUnconfirmed',
        message: error.message,
        details: { reason: 'share_unconfirmed' },
        retry: { kind: 'never' },
      });
    case 'changed_meanwhile':
      return toBotOperationError(new BotRegistryError('revision_conflict'));
  }
}

function toPostCreateOperationError(
  error: unknown,
  keyed: boolean,
): CanopyOperationError {
  const mapped = toBotOperationError(error);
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
    throw toBotOperationError(error);
  }
}

/** Desktop's in-process owner for the local Bot registry. */
export function createCoreBotsAdapter(
  host?: CoreBotsHost,
  desktopPostCreate: CoreBotsHost['postCreate'] = [],
): CoreBotsAdapter {
  // Resolved on first use: building the runtime must not open the registry
  // or read its path (tests and early startup compose the runtime first).
  let resolvedHost = host;
  const currentHost = (): CoreBotsHost =>
    (resolvedHost ??= desktopBotsHost(desktopPostCreate));
  const archiveService = async (): Promise<
    NonNullable<CoreBotsHost['archive']>
  > =>
    currentHost().archive ??
    (await import('../bots/archive-host')).getBotArchiveService();
  const deletionService = (): NonNullable<CoreBotsHost['deletion']> => {
    const deletion = currentHost().deletion;
    if (deletion === undefined) throw new BotRegistryError('storage_failed');
    return deletion;
  };
  const monitorService = async (): Promise<
    NonNullable<CoreBotsHost['monitors']>
  > =>
    currentHost().monitors ??
    (await loadDaemonBotsRoute()).getFallbackBotMonitorService();
  // BOTS-21: monitors are read and stopped only while Bots is on, and only
  // through the slice 1 monitor service; a refusal maps to the Bot errors.
  const withMonitorErrors = <Value>(
    operation: () => Promise<Value>,
  ): Promise<Value> =>
    withBotErrors(async () => {
      const enabled = currentHost().isEnabled ?? isBotsExperimentEnabled;
      if (!enabled()) throw new BotRegistryError('experiment_off');
      try {
        return await operation();
      } catch (error) {
        if (error instanceof BotMonitorError)
          throw new BotRegistryError(
            error.reason === 'experiment_off'
              ? 'experiment_off'
              : 'storage_failed',
          );
        throw error;
      }
    });
  // Main's one checker (CAN-9910 B4a): core-daemon's Not now asks it which
  // version this computer read, so the adapter must read through the same one.
  const sharedUpdates = async (): Promise<SharedBotUpdateChecker> =>
    currentHost().sharedUpdates ??
    (
      await import('../bots/share/main-bot-update')
    ).getMainSharedBotUpdateChecker();
  const routeToDaemon = host === undefined;
  // Electron main's authoritative Labs gate accounts for remote flag, active
  // signed-in account, and early access; enforce it at the desktop boundary
  // before routing to core-daemon so sign-out, account switches, and remote
  // flag flips take effect immediately even if choices.json has older entries.
  const requireDesktopBotsEnabledForDaemon = (): void => {
    if (routeToDaemon && !isBotsExperimentEnabled()) {
      throw new BotRegistryError('experiment_off');
    }
  };
  const routeLocalWrite = async <Result>(
    context: CanopyHandlerContext,
    inProcess: () => Promise<Result>,
    viaDaemon: (route: typeof DaemonBotsRoute) => Promise<Result>,
  ): Promise<Result> =>
    routeToDaemon && isTrustedLocalDesktopBotCaller(context)
      ? viaDaemon(await loadDaemonBotsRoute())
      : inProcess();
  const handleSettingsWriteRefusal = async (
    write: () => Promise<BotSettingsSaveResult>,
  ): Promise<BotSettingsSaveResult> => {
    try {
      return await write();
    } catch (error) {
      if (error instanceof BotSettingsUnreadableError) {
        return { kind: 'refused', reason: 'settings_unreadable' };
      }
      if (error instanceof BotDefinitionVersionError) {
        return { kind: 'refused', reason: 'unsupported_definition_version' };
      }
      throw error;
    }
  };
  return {
    queries: {
      // CAN-9913: an outage refuses this computer's own window; Remote
      // Control's reads stay in process.
      'core.bots.list': async (_params, context): Promise<BotListResult> =>
        withBotErrors(async () => {
          const inProcess = async (): Promise<BotListResult> => ({
            bots: await currentHost().visibility.readVisibleBots(),
          });
          return routeToDaemon && isBotsExperimentEnabled()
            ? (await loadDaemonBotsRoute()).listBotsInDaemon(
                inProcess,
                isTrustedLocalDesktopBotCaller(context),
              )
            : inProcess();
        }),
      'core.bots.get': async (
        params: BotGetParams,
        context: CanopyHandlerContext,
      ): Promise<BotResult> =>
        withBotErrors(async () => {
          const inProcess = async (): Promise<BotResult> => ({
            bot: await currentHost().visibility.readVisibleBot(params.botId),
          });
          return routeToDaemon && isBotsExperimentEnabled()
            ? (await loadDaemonBotsRoute()).getBotInDaemon(
                params,
                inProcess,
                isTrustedLocalDesktopBotCaller(context),
              )
            : inProcess();
        }),
      'core.bots.settings.get': async (
        params: BotSettingsGetParams,
        context: CanopyHandlerContext,
      ): Promise<BotSettingsGetResult> =>
        withBotErrors(async () => {
          requireDesktopBotsEnabledForDaemon();
          const inProcess = async (): Promise<BotSettingsGetResult> => {
            const botId = params.botId;
            if (botId === APP_ADVISOR_BOT_ID) {
              throw new BotRegistryError('default_bot_protected');
            }
            const [instructions, stored] = await Promise.all([
              getBotHomeService().readCustomBotInstructions(botId),
              getBotSettingsStore().read(botId),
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
            };
          };
          return routeLocalWrite(context, inProcess, (r) =>
            r.getBotSettingsInDaemon(params, inProcess),
          );
        }),
      'core.bots.proposals.get': async (
        params: BotProposalGetParams,
      ): Promise<BotProposalGetResult> => {
        try {
          requireDesktopBotsEnabledForDaemon();
          const enabled = currentHost().isEnabled ?? isBotsExperimentEnabled;
          if (!enabled()) throw new BotRegistryError('experiment_off');
          const route = await loadDaemonBotsRoute();
          if (params.kind === 'always_allow') {
            return {
              kind: 'always_allow',
              enabled: await route.readBotAlwaysAllow(),
            };
          }
          return {
            kind: 'view',
            view: await route.getBotProposalViewInDaemon(
              params.chatId,
              params.proposalId,
            ),
          };
        } catch (error) {
          if (error instanceof BotRegistryError) {
            throw toBotOperationError(error);
          }
          throw toProposalOperationError(error);
        }
      },
      'core.bots.archive.progress': async (
        params: BotArchiveProgressParams,
        context: CanopyHandlerContext,
      ): Promise<BotArchiveProgressResult> =>
        withBotErrors(async () => {
          const inProcess = async (): Promise<BotArchiveProgressResult> => ({
            steps: (await archiveService()).progress(params.botId),
          });
          // CAN-9910 B3b: the archive runs where core-daemon serves it.
          return routeToDaemon && isBotsExperimentEnabled()
            ? (await loadDaemonBotsRoute()).readBotArchiveProgressInDaemon(
                params,
                inProcess,
                isTrustedLocalDesktopBotCaller(context),
              )
            : inProcess();
        }),
      // A monitor of an archived, deleted or unknown Bot is not listed.
      'core.bots.monitors.list': async (): Promise<BotMonitorsListResult> =>
        withMonitorErrors(async () => {
          const inProcess = async (): Promise<BotMonitorsListResult> => {
            const service = await monitorService();
            const bots = (
              await currentHost().visibility.readVisibleBots()
            ).filter(isBotLive);
            const monitors: BotMonitorsListResult['monitors'] = [];
            for (const bot of bots)
              for (const record of await service.list(bot.botId))
                monitors.push({
                  botId: record.botId,
                  projectId: record.projectId,
                  taskId: record.taskId,
                  title: record.title,
                  startedBy: record.startedBy,
                  startedAt: record.startedAt,
                });
            return { monitors };
          };
          return routeToDaemon
            ? (await loadDaemonBotsRoute()).listBotMonitorsInDaemon(inProcess)
            : inProcess();
        }),
      // CAN-9529: a copy of a shared Bot, never the default Bot. The checker
      // answers nothing while Bots is off in Labs. CAN-9910 B4b: core-daemon
      // checks, reading each share through main's owner cloud transport.
      'core.bots.sharedUpdates.check': async (
        params: BotSharedUpdatesCheckParams,
        context: CanopyHandlerContext,
      ): Promise<BotSharedUpdatesCheckResult> =>
        withBotErrors(async () => {
          const { botId } = params;
          if (botId === APP_ADVISOR_BOT_ID) return { updates: {} };
          const inProcess = async (): Promise<BotSharedUpdatesCheckResult> => {
            const checker = await sharedUpdates();
            if (botId === undefined)
              return { updates: await checker.checkAll() };
            const state = await checker.check(botId);
            return { updates: state === null ? {} : { [botId]: state } };
          };
          return routeToDaemon
            ? (await loadDaemonBotsRoute()).checkSharedBotUpdatesInDaemon(
                params,
                inProcess,
                isTrustedLocalDesktopBotCaller(context),
              )
            : inProcess();
        }),
      // CAN-9910 B4b: core-daemon serves Review too, which main makes for
      // it, so its read lands in the daemon's one update cache.
      'core.bots.sharedUpdates.review': async (
        params: BotSharedUpdateReviewParams,
        context: CanopyHandlerContext,
      ): Promise<BotSharedUpdateReviewResult> =>
        withBotErrors(async () => {
          if (params.botId === APP_ADVISOR_BOT_ID) return { status: 'none' };
          const inProcess = async (): Promise<BotSharedUpdateReviewResult> =>
            (await sharedUpdates()).review(params.botId);
          return routeToDaemon
            ? (await loadDaemonBotsRoute()).reviewSharedBotUpdateInDaemon(
                params,
                inProcess,
                isTrustedLocalDesktopBotCaller(context),
              )
            : inProcess();
        }),
    },
    instructions: {
      'core.bots.create': (
        params: BotCreateParams,
        context: CanopyHandlerContext,
      ): Promise<BotResult> =>
        withBotErrors(async () => {
          requireDesktopBotsEnabledForDaemon();
          const inProcess = async (): Promise<BotResult> => {
            const input: BotCreateInput = { name: params.name };
            if (params.description !== undefined)
              input.description = params.description;
            if (params.glyph !== undefined) input.glyph = params.glyph;
            if (params.pins !== undefined) input.pins = params.pins;
            if (params.showInSidebar !== undefined)
              input.showInSidebar = params.showInSidebar;
            if (params.pinnedToTop !== undefined)
              input.pinnedToTop = params.pinnedToTop;
            const botHost = currentHost();
            const record = await botHost.store.create(
              input,
              botReceipt(context, params),
            );
            try {
              const tombstoned = botHost.store
                .snapshot()
                .some(
                  (stored) =>
                    stored.botId === record.botId && stored.deletedAt !== null,
                );
              if (!tombstoned)
                for (const step of botHost.postCreate) await step(record);
            } catch (error) {
              throw toPostCreateOperationError(
                error,
                context.metadata.idempotencyKey !== undefined,
              );
            }
            return { bot: await botHost.visibility.projectVisible(record) };
          };
          return routeLocalWrite(context, inProcess, (r) =>
            r.createBotInDaemon(
              params,
              inProcess,
              context.metadata.idempotencyKey,
            ),
          );
        }),
      'core.bots.update': (
        params: BotUpdateParams,
        context: CanopyHandlerContext,
      ): Promise<BotResult> =>
        withBotErrors(async () => {
          requireDesktopBotsEnabledForDaemon();
          const inProcess = async (): Promise<BotResult> => {
            const patch: BotUpdatePatch = params.patch;
            const { store, visibility } = currentHost();
            const record = await store.update(
              params.botId,
              params.expectedRevision,
              patch,
              botReceipt(context, params),
            );
            return { bot: await visibility.projectVisible(record) };
          };
          return routeLocalWrite(context, inProcess, (r) =>
            r.updateBotInDaemon(
              params,
              inProcess,
              context.metadata.idempotencyKey,
            ),
          );
        }),
      'core.bots.pins.set': (
        params: BotSetPinsParams,
        context: CanopyHandlerContext,
      ): Promise<BotResult> =>
        withBotErrors(async () => {
          requireDesktopBotsEnabledForDaemon();
          const inProcess = async (): Promise<BotResult> => {
            const { store, visibility } = currentHost();
            const record = await store.setPins(
              params.botId,
              params.expectedRevision,
              params.projectIds,
              botReceipt(context, params),
            );
            return { bot: await visibility.projectVisible(record) };
          };
          return routeLocalWrite(context, inProcess, (r) =>
            r.setBotPinsInDaemon(
              params,
              inProcess,
              context.metadata.idempotencyKey,
            ),
          );
        }),
      // The person's sidebar placement (core.bots.placement.write, BOTS-08):
      // the same registry writer, with a patch that cannot name identity.
      'core.bots.placement.update': (
        params: BotPlacementUpdateParams,
        context: CanopyHandlerContext,
      ): Promise<BotResult> =>
        withBotErrors(async () => {
          requireDesktopBotsEnabledForDaemon();
          const inProcess = async (): Promise<BotResult> => {
            const patch: BotUpdatePatch = params.patch;
            const { store, visibility } = currentHost();
            const record = await store.update(
              params.botId,
              params.expectedRevision,
              patch,
              botReceipt(context, params, 'core.bots.placement.update'),
            );
            return { bot: await visibility.projectVisible(record) };
          };
          return routeLocalWrite(context, inProcess, (r) =>
            r.updateBotPlacementInDaemon(
              params,
              inProcess,
              context.metadata.idempotencyKey,
            ),
          );
        }),
      'core.bots.placement.pins.set': (
        params: BotPlacementPinsSetParams,
        context: CanopyHandlerContext,
      ): Promise<BotResult> =>
        withBotErrors(async () => {
          requireDesktopBotsEnabledForDaemon();
          const inProcess = async (): Promise<BotResult> => {
            const { store, visibility } = currentHost();
            const record = await store.setPins(
              params.botId,
              params.expectedRevision,
              params.projectIds,
              botReceipt(context, params, 'core.bots.placement.pins.set'),
            );
            return { bot: await visibility.projectVisible(record) };
          };
          return routeLocalWrite(context, inProcess, (r) =>
            r.setBotPlacementPinsInDaemon(
              params,
              inProcess,
              context.metadata.idempotencyKey,
            ),
          );
        }),
      'core.bots.settings.save': (
        params: BotSettingsSaveParams,
        context: CanopyHandlerContext,
      ): Promise<BotSettingsSaveResult> =>
        withBotErrors(async () => {
          requireDesktopBotsEnabledForDaemon();
          const inProcess = async (): Promise<BotSettingsSaveResult> => {
            const botId = params.botId;
            if (botId === APP_ADVISOR_BOT_ID) {
              throw new BotRegistryError('default_bot_protected');
            }
            switch (params.kind) {
              case 'instructions': {
                const revision =
                  await getBotHomeService().saveCustomBotInstructions(botId, {
                    content: params.content,
                    revision: params.revision,
                  });
                return { kind: 'instructions', revision };
              }
              case 'retention':
                return handleSettingsWriteRefusal(async () => {
                  const saved = await getBotSettingsStore().update(
                    botId,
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
                  return {
                    kind: 'retention',
                    archiveRetentionDays: normalizeArchiveRetentionDays(
                      saved.archiveRetentionDays,
                    ),
                    autoArchiveDays: saved.autoArchiveDays,
                  };
                });
              case 'plugins':
                return handleSettingsWriteRefusal(async () => {
                  const saved = await getBotSettingsStore().update(
                    botId,
                    {
                      pluginSelections: params.pluginSelections,
                    },
                    { durable: true },
                  );
                  return {
                    kind: 'plugins',
                    pluginSelections: saved.definition.pluginSelections,
                  };
                });
              case 'workAtOnce':
                return handleSettingsWriteRefusal(async () => {
                  const saved = await getBotSettingsStore().update(
                    botId,
                    { workAtOnce: params.workAtOnce },
                    { durable: true },
                  );
                  return { kind: 'workAtOnce', workAtOnce: saved.workAtOnce };
                });
              case 'botMode':
                return handleSettingsWriteRefusal(async () => {
                  const saved = await getBotSettingsStore().update(
                    botId,
                    { botMode: params.botMode },
                    { durable: true },
                  );
                  return { kind: 'botMode', botMode: saved.botMode };
                });
              // CAN-10174: no settings_changed; main applies it below.
              case 'resumeAfterUsageLimits':
                return handleSettingsWriteRefusal(async () => {
                  const saved = await getBotSettingsStore().update(
                    botId,
                    { resumeAfterUsageLimits: params.resumeAfterUsageLimits },
                    { durable: true },
                  );
                  return {
                    kind: 'resumeAfterUsageLimits',
                    resumeAfterUsageLimits: saved.resumeAfterUsageLimits,
                  };
                });
              // CAN-10161: the one-time Autopilot card showed; first wins.
              case 'botModeIntroSeen':
                return handleSettingsWriteRefusal(async () => ({
                  kind: 'botModeIntroSeen',
                  ...(await getBotSettingsStore().recordBotModeIntroSeen(
                    botId,
                  )),
                }));
            }
          };
          const write = routeLocalWrite(context, inProcess, (r) =>
            r.saveBotSettingsInDaemon(params, inProcess),
          );
          // CAN-10174 R2: Resume after usage limits reaches the Bot's usage
          // checks once the save settles, whatever its outcome: a lost
          // daemon reply may still have saved it, and the follow-up acts on
          // what is stored. The reply never waits for it.
          if (params.kind === 'resumeAfterUsageLimits') {
            const botId = params.botId;
            void write
              .catch(() => undefined)
              .then(async () => {
                const { followBotUsageResumeSetting } =
                  await import('../bots/bot-usage-auto-resume');
                followBotUsageResumeSetting(botId);
              })
              .catch((error: unknown) => {
                logMainProcessError(
                  'Failed to apply a Bot’s Resume after usage limits',
                  error,
                );
              });
          }
          const result = await write;
          if (result.kind === 'instructions') {
            try {
              markBotSessionsForInstructionsChange(
                projectIdForBotId(params.botId),
              );
            } catch {
              // Session reload is best-effort; instructions are already saved.
            }
          }
          return result;
        }),
      'core.bots.delete': (
        params: BotDeleteParams,
        context: CanopyHandlerContext,
      ): Promise<BotResult> =>
        // BOTS-27: the one delete owner; see bots/deletion. It converges on
        // its own, so a retry finishes or replays the delete. CAN-9910 B3b:
        // core-daemon owns it for the trusted desktop.
        withBotErrors(async () => {
          requireDesktopBotsEnabledForDaemon();
          const inProcess = async (): Promise<BotResult> => {
            const outcome = await deletionService().delete(
              params.botId,
              params.expectedRevision,
            );
            return { bot: outcome.bot };
          };
          return routeLocalWrite(context, inProcess, (r) =>
            r.deleteBotInDaemon(
              params,
              inProcess,
              context.metadata.idempotencyKey,
            ),
          );
        }),
      // BOTS-56: stops everything the Bot is doing first; see bots/archive.
      'core.bots.archive': (
        params: BotArchiveParams,
        context: CanopyHandlerContext,
      ): Promise<BotArchiveResult> =>
        withBotErrors(async () => {
          requireDesktopBotsEnabledForDaemon();
          const inProcess = async (): Promise<BotArchiveResult> => {
            const outcome = await (
              await archiveService()
            ).archive(params.botId);
            return {
              bot: await currentHost().visibility.projectVisible(outcome.bot),
              steps: outcome.steps,
            };
          };
          // The daemon never stops shares, and an older one refuses keys
          // it doesn't know: it gets the Bot only.
          const archiveNow = (): Promise<BotArchiveResult> =>
            routeLocalWrite(context, inProcess, (r) =>
              r.archiveBotInDaemon({ botId: params.botId }, inProcess),
            );
          // CAN-9988, the one place: only this computer's own window may
          // keep the share; any other caller, or no choice, stops it first.
          if (
            params.stopSharing === false &&
            isTrustedLocalDesktopBotCaller(context)
          )
            return archiveNow();
          // CAN-9910: where core-daemon serves sharing, its archive stops the
          // share first in its own share queue, whoever asked; main never
          // archives a Bot it couldn't stop sharing.
          if (
            currentHost().share === undefined &&
            (
              await import('../lib/daemon-bots-share-route')
            ).isBotShareServedByDaemon()
          )
            return (
              await loadDaemonBotsRoute()
            ).archiveBotStoppingShareInDaemon(params.botId, () =>
              Promise.reject(archiveShareRefusal('sharing_not_stopped')),
            );
          let share: NonNullable<CoreBotsHost['share']>;
          try {
            share =
              currentHost().share ??
              (
                await import('../ipc/bot-share-lazy')
              ).getRegisteredBotShareHandlers();
          } catch {
            throw archiveShareRefusal('sharing_not_stopped');
          }
          return share.stopThenRun(params.botId, (stopped) => {
            if (stopped.ok) return archiveNow();
            throw archiveShareRefusal(
              stopped.reason === 'share_state_unreadable' ||
                stopped.reason === 'unconfirmed' ||
                stopped.reason === 'other_account'
                ? 'share_unconfirmed'
                : 'sharing_not_stopped',
            );
          });
        }),
      'core.bots.unarchive': (
        params: BotUnarchiveParams,
        context: CanopyHandlerContext,
      ): Promise<BotResult> =>
        withBotErrors(async () => {
          requireDesktopBotsEnabledForDaemon();
          const inProcess = async (): Promise<BotResult> => ({
            bot: await currentHost().visibility.projectVisible(
              await (await archiveService()).unarchive(params.botId),
            ),
          });
          return routeLocalWrite(context, inProcess, (r) =>
            r.unarchiveBotInDaemon(params, inProcess),
          );
        }),
      'core.bots.monitors.start': async (
        params: BotMonitorStartParams,
      ): Promise<BotMonitorStartResult> => {
        try {
          requireDesktopBotsEnabledForDaemon();
          const enabled = currentHost().isEnabled ?? isBotsExperimentEnabled;
          if (!enabled()) throw new BotMonitorError('experiment_off');
          const route = await loadDaemonBotsRoute();
          if (!routeToDaemon) {
            return await route.getFallbackBotMonitorService().start(params);
          }
          return await route.startBotMonitorInDaemon(params);
        } catch (error) {
          throw toMonitorStartError(error);
        }
      },
      // The person's Stop monitoring on a row; the Bot must still be live.
      // An archived Bot's monitors already ended with its archive.
      'core.bots.monitors.stop': (
        params: BotMonitorStopParams,
      ): Promise<BotMonitorStopResult> =>
        withMonitorErrors(async () => {
          const inProcess = async (): Promise<BotMonitorStopResult> => {
            const bot = await currentHost().visibility.readVisibleBot(
              params.botId,
            );
            if (!isBotLive(bot)) throw new BotRegistryError('unknown_bot');
            return (await monitorService()).stop({
              botId: bot.botId,
              projectId: params.projectId,
              taskId: params.taskId,
            });
          };
          return routeToDaemon
            ? (await loadDaemonBotsRoute()).stopBotMonitorInDaemon(
                params,
                inProcess,
              )
            : inProcess();
        }),
      'core.bots.monitors.notify': (
        params: BotMonitorNotifyParams,
      ): Promise<BotMonitorNotifyResult> =>
        withBotErrors(async () => {
          const route = await loadDaemonBotsRoute();
          if (!routeToDaemon) {
            const service = route.getFallbackBotMonitorService();
            switch (params.kind) {
              case 'chat_terminal':
                await service.noteChatTerminal(params.event);
                return { accepted: true };
              case 'scope_ended':
                await service.noteScopeEnded(
                  params.scopeProjectId,
                  params.worktreeId,
                );
                return { accepted: true };
              case 'project_ended':
                await service.noteProjectEnded(params.scopeProjectId);
                return { accepted: true };
              case 'bot_ended':
                await service.endForBot(params.botId);
                return { accepted: true };
              case 'flush_notices':
                return { accepted: true };
            }
          }
          await route.notifyBotMonitorsInDaemon(params);
          return { accepted: true };
        }),
      'core.bots.proposals.create': async (
        params: BotProposalCreateParams,
      ): Promise<BotProposalCreateResult> => {
        try {
          requireDesktopBotsEnabledForDaemon();
          const enabled = currentHost().isEnabled ?? isBotsExperimentEnabled;
          if (!enabled()) throw new BotRegistryError('experiment_off');
          return await (
            await loadDaemonBotsRoute()
          ).createBotProposalInDaemon(params);
        } catch (error) {
          if (error instanceof BotRegistryError) {
            throw toBotOperationError(error);
          }
          throw toProposalOperationError(error);
        }
      },
      'core.bots.proposals.answer': async (
        params: BotProposalAnswerParams,
      ): Promise<BotProposalAnswerResult> => {
        try {
          requireDesktopBotsEnabledForDaemon();
          const enabled = currentHost().isEnabled ?? isBotsExperimentEnabled;
          if (!enabled()) throw new BotRegistryError('experiment_off');
          const route = await loadDaemonBotsRoute();
          if (params.answer === 'set_always_allow') {
            await route.setBotAlwaysAllow(params.enabled);
            return { view: null, error: null };
          }
          return await route.answerBotProposalInDaemon(params);
        } catch (error) {
          if (error instanceof BotRegistryError) {
            throw toBotOperationError(error);
          }
          throw toProposalOperationError(error);
        }
      },
      // CAN-9910 B4a: core-daemon writes Not now; main answers which version
      // it read (rule R3).
      'core.bots.sharedUpdates.dismiss': (
        params: BotSharedUpdateDismissParams,
        context: CanopyHandlerContext,
      ): Promise<BotSharedUpdateDismissResult> =>
        withBotErrors(async () => {
          if (params.botId === APP_ADVISOR_BOT_ID) return { dismissed: false };
          const inProcess =
            async (): Promise<BotSharedUpdateDismissResult> => ({
              dismissed: await (
                await sharedUpdates()
              ).dismiss(params.botId, params.contentHash),
            });
          // A daemon-saved Not now reaches the windows as updates_changed;
          // their re-check then updates what main last reported.
          return routeLocalWrite(context, inProcess, (route) =>
            route.dismissSharedBotUpdateInDaemon(params, inProcess),
          );
        }),
      // CAN-9529 S7b: Update writes the version Review showed.
      'core.bots.sharedUpdates.apply': (
        params: BotSharedUpdateApplyParams,
      ): Promise<BotSharedUpdateApplyResult> =>
        withBotErrors(async () =>
          params.botId === APP_ADVISOR_BOT_ID
            ? { status: 'refused', reason: 'failed' }
            : (await sharedUpdates()).apply(
                params.botId,
                params.expectedLatestContentHash,
              ),
        ),
    },
    streams: {
      'core.bots.events': async (
        _params,
        context,
        sink,
      ): Promise<() => void> => {
        // Synthetic test hosts (host !== undefined) do not mount the production
        // daemon/local-commit event stream; production always runs with
        // routeToDaemon === true (including Windows, where subscribeDaemonBotEvents
        // forwards local onBotRegistryCommitted events).
        if (!routeToDaemon || context.signal.aborted) {
          return (): void => {};
        }
        const { subscribeDaemonBotEvents } = await loadDaemonBotsRoute();
        if (context.signal.aborted) {
          return (): void => {};
        }
        const unsubscribe = subscribeDaemonBotEvents((event: BotEventsItem) => {
          if (isBotsExperimentEnabled()) sink.emit(event);
        });
        const cleanup = (): void => {
          context.signal.removeEventListener('abort', cleanup);
          unsubscribe();
        };
        context.signal.addEventListener('abort', cleanup, { once: true });
        return cleanup;
      },
    },
  };
}
