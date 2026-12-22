import {
  CanopyOperationError,
  type CanopyHandlerContext,
} from '@canopy/core-runtime';
import {
  assertBotSettingsKindWritable,
  BotDefinitionVersionError,
  BotSettingsUnreadableError,
  readBotTriggerView,
  saveBotTemplateProvenance,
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
import { toProposalOperationError } from '@canopy/core-runtime/node/bots/proposal-store';
import { normalizeArchiveRetentionDays } from '@canopy/protocol/archive-retention';
import {
  APP_ADVISOR_BOT_ID,
  projectIdForBotId,
} from '@canopy/protocol/chat-targets';
import {
  BOT_ARCHIVE_SHARE_REFUSALS,
  normalizeBotWorkAtOnce,
} from '@canopy/protocol/canopy-core';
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
  BotHeldTasksListResult,
  BotPlacementPinsSetParams,
  BotPlacementUpdateParams,
  BotProposalAnswerParams,
  BotProposalAnswerResult,
  BotProposalCreateParams,
  BotProposalCreateResult,
  BotProposalGetParams,
  BotProposalGetResult,
  BotOwnerScope,
  BotRecord,
  BotResult,
  BotSetPinsParams,
  BotSettingsGetParams,
  BotSettingsGetResult,
  BotSettingsSaveParams,
  BotSettingsSaveResult,
  BotTriggersGetParams,
  BotTriggersGetResult,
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
import { isBotsExperimentEnabled } from '../bots/gate';
import type { SharedBotUpdateChecker } from '../bots/share/bot-update';
import { getBotHomeService } from '../bots/bot-home';
import { getBotSettingsStore } from '../bots/bot-settings';
import { observeBotTriggerSave } from '../bots/bot-usage-events';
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
  | 'core.bots.triggers.get'
  | 'core.bots.proposals.get'
  | 'core.bots.archive.progress'
  | 'core.bots.monitors.list'
  | 'core.bots.heldTasks.list'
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
/** CAN-10681 rule A: main stamps the selected context, and rule D on its pins. */
async function withNewBotScope(
  requested: BotCreateParams,
  context: CanopyHandlerContext,
): Promise<BotCreateParams> {
  const { scopeNewBot } = await import('../bots/bot-owner-scope');
  const key = context.metadata.idempotencyKey;
  const scoped = await scopeNewBot(
    requested.pins,
    key === undefined ? undefined : `${context.caller.principalId}\0${key}`,
  );
  return { ...requested, ...scoped };
}

/** CAN-10681 rules C/D: a pin save adds no pin outside the Bot's scope. */
async function withPinsInBotScope<
  Params extends { readonly botId: string; readonly projectIds: string[] },
>(requested: Params): Promise<Params> {
  let bot: BotRecord;
  try {
    bot = await readVisibleBot(requested.botId);
  } catch {
    // The registry write refuses an unknown Bot itself.
    return requested;
  }
  const { keepPinsInBotScope } = await import('../bots/bot-owner-scope');
  return {
    ...requested,
    projectIds: await keepPinsInBotScope(bot, requested.projectIds),
  };
}

/** A Bot may move only to Personal or an organization the person is in now. */
async function requireAdmissibleOwnerScope(
  scope: BotOwnerScope | undefined,
): Promise<void> {
  if (scope === undefined) return;
  const { isOwnerScopeAdmissible } = await import('../bots/bot-owner-scope');
  if (!(await isOwnerScopeAdmissible(scope)))
    throw new BotRegistryError('invalid_input');
}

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
  // BOTS-21: monitors are read and stopped only while Bots is on. CAN-9910
  // S-A: core-daemon is their only writer for every caller; a refusal maps
  // to the Bot errors.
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
              triggers: stored.triggers,
              answersTelegram: stored.answersTelegram,
              createdFromTemplate: stored.createdFromTemplate,
              checkIns: stored.checkIns,
              activeHours: stored.activeHours,
              suggestionsPerDay: stored.suggestionsPerDay,
            };
          };
          return routeLocalWrite(context, inProcess, (r) =>
            r.getBotSettingsInDaemon(params, inProcess),
          );
        }),
      // CAN-10646: any live Bot's triggers, the default Bot's included,
      // through the one read both hosts share (`readBotTriggerView`).
      'core.bots.triggers.get': async (
        params: BotTriggersGetParams,
        context: CanopyHandlerContext,
      ): Promise<BotTriggersGetResult> =>
        withBotErrors(async () => {
          requireDesktopBotsEnabledForDaemon();
          const inProcess = (): Promise<BotTriggersGetResult> =>
            readBotTriggerView(getBotSettingsStore(), params.botId);
          return routeLocalWrite(context, inProcess, (r) =>
            r.getBotTriggersInDaemon(params, inProcess),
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
          if (params.kind === 'routine_undo') {
            return {
              kind: 'routine_undo',
              view: await route.getBotRoutineUndoInDaemon(
                params.chatId,
                params.undoId,
              ),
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
        withMonitorErrors(async () =>
          (await loadDaemonBotsRoute()).listBotMonitorsInDaemon(),
        ),
      // CAN-10290 S3 / CAN-9910: the Bot tasks held for a free slot, served
      // through core-daemon (which asks main's held-start store over the owner
      // channel until Bot task creation moves to core-daemon).
      'core.bots.heldTasks.list': async (
        _params,
        context: CanopyHandlerContext,
      ): Promise<BotHeldTasksListResult> =>
        withBotErrors(async () => {
          const enabled = currentHost().isEnabled ?? isBotsExperimentEnabled;
          if (!enabled()) throw new BotRegistryError('experiment_off');
          const inProcess = async (): Promise<BotHeldTasksListResult> => {
            const { listWaitingHeldTasks } =
              await import('../bots/bot-work-limit');
            const tasks = await listWaitingHeldTasks();
            return {
              tasks: tasks.map((task) => ({
                botId: task.botId,
                projectId: task.projectId,
                taskId: task.taskId,
                workAtOnce: normalizeBotWorkAtOnce(task.workAtOnce),
                ...(task.firstMessage === undefined
                  ? {}
                  : { firstMessage: task.firstMessage }),
              })),
            };
          };
          return routeToDaemon
            ? (await loadDaemonBotsRoute()).listBotHeldTasksInDaemon(
                inProcess,
                isTrustedLocalDesktopBotCaller(context),
              )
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
        requested: BotCreateParams,
        context: CanopyHandlerContext,
      ): Promise<BotResult> =>
        withBotErrors(async () => {
          requireDesktopBotsEnabledForDaemon();
          const params = await withNewBotScope(requested, context);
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
            if (params.ownerScope !== undefined)
              input.ownerScope = params.ownerScope;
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
          await requireAdmissibleOwnerScope(params.patch.ownerScope);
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
        requested: BotSetPinsParams,
        context: CanopyHandlerContext,
      ): Promise<BotResult> =>
        withBotErrors(async () => {
          requireDesktopBotsEnabledForDaemon();
          const params = await withPinsInBotScope(requested);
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
        requested: BotPlacementPinsSetParams,
        context: CanopyHandlerContext,
      ): Promise<BotResult> =>
        withBotErrors(async () => {
          requireDesktopBotsEnabledForDaemon();
          const params = await withPinsInBotScope(requested);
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
            assertBotSettingsKindWritable(botId, params.kind);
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
              // Check-in settings; no settings_changed (no Bot session
              // reads them). This in-process write doesn't poke the daemon's
              // check-in timer: it reads the file at its next look (its
              // re-arm ceiling, a work write, or the owner reconnecting),
              // and with no Bot opted in it runs no timer until one of those.
              case 'checkIns':
                return handleSettingsWriteRefusal(async () => {
                  const saved = await getBotSettingsStore().update(
                    botId,
                    {
                      checkInsChange: {
                        ...(params.enabled === undefined
                          ? {}
                          : { enabled: params.enabled }),
                        ...(params.dismissOffer === true
                          ? { dismissOffer: true }
                          : {}),
                      },
                    },
                    { durable: true },
                  );
                  return { kind: 'checkIns', checkIns: saved.checkIns };
                });
              case 'activeHours':
                return handleSettingsWriteRefusal(async () => {
                  const saved = await getBotSettingsStore().update(
                    botId,
                    { activeHours: params.activeHours },
                    { durable: true },
                  );
                  return {
                    kind: 'activeHours',
                    activeHours: saved.activeHours,
                  };
                });
              case 'suggestionsPerDay':
                return handleSettingsWriteRefusal(async () => {
                  const saved = await getBotSettingsStore().update(
                    botId,
                    { suggestionsPerDay: params.suggestionsPerDay },
                    { durable: true },
                  );
                  return {
                    kind: 'suggestionsPerDay',
                    suggestionsPerDay: saved.suggestionsPerDay,
                  };
                });
              // CAN-10495: Answer Telegram messages; no settings_changed.
              case 'answersTelegram':
                return handleSettingsWriteRefusal(async () => {
                  const saved = await getBotSettingsStore().update(
                    botId,
                    { answersTelegram: params.answersTelegram },
                    { durable: true },
                  );
                  return {
                    kind: 'answersTelegram',
                    answersTelegram: saved.answersTelegram,
                  };
                });
              // CAN-10216: one change to the Bot's triggers; no
              // settings_changed (no Bot session reads them).
              case 'triggers':
                return handleSettingsWriteRefusal(async () => {
                  const saved = await getBotSettingsStore().update(
                    botId,
                    { triggersChange: params.change },
                    { durable: true },
                  );
                  return { kind: 'triggers', triggers: saved.triggers };
                });
              // CAN-10161: the one-time Autopilot card showed; first wins.
              case 'botModeIntroSeen':
                return handleSettingsWriteRefusal(async () => ({
                  kind: 'botModeIntroSeen',
                  ...(await getBotSettingsStore().recordBotModeIntroSeen(
                    botId,
                  )),
                }));
              // CAN-10491: the template a new Bot came from; write-once.
              case 'templateProvenance':
                return handleSettingsWriteRefusal(async () => ({
                  kind: 'templateProvenance',
                  createdFromTemplate: await saveBotTemplateProvenance(
                    getBotSettingsStore(),
                    botId,
                    params.template,
                  ),
                }));
            }
          };
          const route = (): Promise<BotSettingsSaveResult> =>
            routeLocalWrite(context, inProcess, (r) =>
              r.saveBotSettingsInDaemon(params, inProcess),
            );
          // CAN-10679: a trigger source added or removed is an anonymous
          // usage event, judged against what the save stored.
          const write =
            params.kind === 'triggers'
              ? observeBotTriggerSave(params.botId, params.change, route)
              : route();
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
          // CAN-10290 S3: a changed Work at once reaches every Waiting line
          // at once, and a raised one starts a held task without waiting for
          // the pass's retry. Also after a failed or lost reply: the save
          // may have landed, and a read shows what is stored.
          if (params.kind === 'workAtOnce') {
            void write
              .catch(() => undefined)
              .then(async () => {
                const { notifyHeldStartsChanged } =
                  await import('../bots/bot-held-starts');
                notifyHeldStartsChanged();
                await (
                  await import('../bots/bot-work-limit')
                ).kickBotHeldStarts();
              })
              .catch((error: unknown) => {
                logMainProcessError(
                  'Failed to start held Bot tasks after Work at once changed',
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
          // A kept share: the daemon gets the Bot only (an older one
          // refuses keys it doesn't know).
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
          // CAN-9910: core-daemon's archive stops the share first in its
          // own share queue, whoever asked; main never archives a Bot it
          // couldn't stop sharing, and has no share queue of its own.
          return (await loadDaemonBotsRoute()).archiveBotStoppingShareInDaemon(
            params.botId,
            () => Promise.reject(archiveShareRefusal('sharing_not_stopped')),
          );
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
          return await (
            await loadDaemonBotsRoute()
          ).startBotMonitorInDaemon(params);
        } catch (error) {
          throw toMonitorStartError(error);
        }
      },
      // The person's Stop monitoring on a row; the Bot must still be live.
      // An archived Bot's monitors already ended with its archive.
      'core.bots.monitors.stop': (
        params: BotMonitorStopParams,
      ): Promise<BotMonitorStopResult> =>
        withMonitorErrors(async () =>
          (await loadDaemonBotsRoute()).stopBotMonitorInDaemon(params),
        ),
      'core.bots.monitors.notify': (
        params: BotMonitorNotifyParams,
      ): Promise<BotMonitorNotifyResult> =>
        withBotErrors(async () => {
          await (await loadDaemonBotsRoute()).notifyBotMonitorsInDaemon(params);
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
          if (params.answer === 'undo_routine') {
            const routineUndo = await route.undoBotRoutineChangeInDaemon(
              params.chatId,
              params.undoId,
            );
            return {
              view: null,
              error: routineUndo.error,
              routineUndo,
            };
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
      // CAN-9529 S7b / CAN-9910: Update writes the version Review showed,
      // routed through core-daemon so the daemon updates its cache and
      // announces `updates_changed`.
      'core.bots.sharedUpdates.apply': (
        params: BotSharedUpdateApplyParams,
        context: CanopyHandlerContext,
      ): Promise<BotSharedUpdateApplyResult> =>
        withBotErrors(async () => {
          if (params.botId === APP_ADVISOR_BOT_ID)
            return { status: 'refused', reason: 'failed' };
          const inProcess = async (): Promise<BotSharedUpdateApplyResult> =>
            (await sharedUpdates()).apply(
              params.botId,
              params.expectedLatestContentHash,
            );
          return routeLocalWrite(context, inProcess, (route) =>
            route.applySharedBotUpdateInDaemon(params, inProcess),
          );
        }),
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
