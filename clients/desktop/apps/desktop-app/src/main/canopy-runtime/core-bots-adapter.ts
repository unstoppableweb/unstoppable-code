import type { CanopyHandlerContext } from '@canopy/core-runtime';
import { toCoreBotOperationError } from '@canopy/core-runtime/node/bots/bot-home';
import {
  BotRegistryError,
  isTrustedLocalDesktopBotCaller,
} from '@canopy/core-runtime/node/bots/registry-store';
import {
  BotMonitorError,
  toMonitorStartError,
} from '@canopy/core-runtime/node/bots/monitor-store';
import { toProposalOperationError } from '@canopy/core-runtime/node/bots/proposal-store';
import {
  APP_ADVISOR_BOT_ID,
  projectIdForBotId,
} from '@canopy/protocol/chat-targets';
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
  BotCheckInsGetParams,
  BotCheckInsGetResult,
  BotTriggersGetParams,
  BotTriggersGetResult,
  BotBrowserProfileGetParams,
  BotBrowserProfileGetResult,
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
import { isBotsExperimentEnabled } from '../bots/gate';
import { observeBotTriggerSave } from '../bots/bot-usage-events';
import { logMainProcessError } from '../lib/main-process-logging';
import type * as DaemonBotsRoute from '../lib/daemon-bots-route';
import { readVisibleBot, readVisibleBots } from '../bots/visibility';
import { markBotSessionsForInstructionsChange } from '@canopy/core-runtime/node/agent/session';

export type DaemonBotsRouteLoader = () => Promise<typeof DaemonBotsRoute>;

let daemonBotsRoutePromise: Promise<typeof DaemonBotsRoute> | undefined;
function loadDaemonBotsRoute(): Promise<typeof DaemonBotsRoute> {
  return (daemonBotsRoutePromise ??= import('../lib/daemon-bots-route'));
}

export type CoreBotsQueryHandlers = Pick<
  CanopyQueryHandlerMap<CanopyHandlerContext>,
  | 'core.bots.list'
  | 'core.bots.get'
  | 'core.bots.settings.get'
  | 'core.bots.checkIns.get'
  | 'core.bots.triggers.get'
  | 'core.bots.browserProfile.get'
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

export interface CoreBotsAdapter {
  queries: CoreBotsQueryHandlers;
  instructions: CoreBotsInstructionHandlers;
  streams: CoreBotsStreamHandlers;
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

async function withPinsInBotScope<
  Params extends { readonly botId: string; readonly projectIds: string[] },
>(requested: Params): Promise<Params> {
  let bot: BotRecord;
  try {
    bot = await readVisibleBot(requested.botId);
  } catch {
    return requested;
  }
  const { keepPinsInBotScope } = await import('../bots/bot-owner-scope');
  return {
    ...requested,
    projectIds: await keepPinsInBotScope(bot, requested.projectIds),
  };
}

async function requireAdmissibleOwnerScope(
  scope: BotOwnerScope | undefined,
): Promise<void> {
  if (scope === undefined) return;
  const { isOwnerScopeAdmissible } = await import('../bots/bot-owner-scope');
  if (!(await isOwnerScopeAdmissible(scope)))
    throw new BotRegistryError('invalid_input');
}

function requireBotsEnabled(): void {
  if (!isBotsExperimentEnabled()) throw new BotRegistryError('experiment_off');
}

export function createCoreBotsAdapter(
  loadRoute: DaemonBotsRouteLoader = loadDaemonBotsRoute,
): CoreBotsAdapter {
  const routeForLocalCaller = async (
    context: CanopyHandlerContext,
  ): Promise<typeof DaemonBotsRoute> => {
    const route = await loadRoute();
    return isTrustedLocalDesktopBotCaller(context)
      ? route
      : route.botsDaemonUnavailable();
  };
  const withMonitorErrors = <Value>(
    operation: () => Promise<Value>,
  ): Promise<Value> =>
    withBotErrors(async () => {
      requireBotsEnabled();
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
  return {
    queries: {
      'core.bots.list': async (): Promise<BotListResult> =>
        withBotErrors(async () =>
          isBotsExperimentEnabled()
            ? (await loadRoute()).listBotsInDaemon()
            : { bots: await readVisibleBots() },
        ),
      'core.bots.get': async (params: BotGetParams): Promise<BotResult> =>
        withBotErrors(async () =>
          isBotsExperimentEnabled()
            ? (await loadRoute()).getBotInDaemon(params)
            : { bot: await readVisibleBot(params.botId) },
        ),
      'core.bots.settings.get': async (
        params: BotSettingsGetParams,
        context: CanopyHandlerContext,
      ): Promise<BotSettingsGetResult> =>
        withBotErrors(async () => {
          requireBotsEnabled();
          return (await routeForLocalCaller(context)).getBotSettingsInDaemon(
            params,
          );
        }),
      'core.bots.checkIns.get': async (
        params: BotCheckInsGetParams,
        context: CanopyHandlerContext,
      ): Promise<BotCheckInsGetResult> =>
        withBotErrors(async () => {
          requireBotsEnabled();
          return (await routeForLocalCaller(context)).getBotCheckInsInDaemon(
            params,
          );
        }),
      'core.bots.triggers.get': async (
        params: BotTriggersGetParams,
        context: CanopyHandlerContext,
      ): Promise<BotTriggersGetResult> =>
        withBotErrors(async () => {
          requireBotsEnabled();
          return (await routeForLocalCaller(context)).getBotTriggersInDaemon(
            params,
          );
        }),
      'core.bots.browserProfile.get': async (
        params: BotBrowserProfileGetParams,
        context: CanopyHandlerContext,
      ): Promise<BotBrowserProfileGetResult> =>
        withBotErrors(async () => {
          requireBotsEnabled();
          return (
            await routeForLocalCaller(context)
          ).getBotBrowserProfileInDaemon(params);
        }),
      'core.bots.proposals.get': async (
        params: BotProposalGetParams,
      ): Promise<BotProposalGetResult> => {
        try {
          requireBotsEnabled();
          const route = await loadRoute();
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
            throw toCoreBotOperationError(error);
          }
          throw toProposalOperationError(error);
        }
      },
      'core.bots.archive.progress': async (
        params: BotArchiveProgressParams,
      ): Promise<BotArchiveProgressResult> =>
        withBotErrors(async () => {
          requireBotsEnabled();
          return (await loadRoute()).readBotArchiveProgressInDaemon(params);
        }),
      'core.bots.monitors.list': async (): Promise<BotMonitorsListResult> =>
        withMonitorErrors(async () =>
          (await loadRoute()).listBotMonitorsInDaemon(),
        ),
      'core.bots.heldTasks.list': async (): Promise<BotHeldTasksListResult> =>
        withBotErrors(async () => {
          requireBotsEnabled();
          return (await loadRoute()).listBotHeldTasksInDaemon();
        }),
      'core.bots.sharedUpdates.check': async (
        params: BotSharedUpdatesCheckParams,
      ): Promise<BotSharedUpdatesCheckResult> =>
        withBotErrors(async () =>
          params.botId === APP_ADVISOR_BOT_ID
            ? { updates: {} }
            : (await loadRoute()).checkSharedBotUpdatesInDaemon(params),
        ),
      'core.bots.sharedUpdates.review': async (
        params: BotSharedUpdateReviewParams,
      ): Promise<BotSharedUpdateReviewResult> =>
        withBotErrors(async () =>
          params.botId === APP_ADVISOR_BOT_ID
            ? { status: 'none' }
            : (await loadRoute()).reviewSharedBotUpdateInDaemon(params),
        ),
    },
    instructions: {
      'core.bots.create': (
        requested: BotCreateParams,
        context: CanopyHandlerContext,
      ): Promise<BotResult> =>
        withBotErrors(async () => {
          requireBotsEnabled();
          const params = await withNewBotScope(requested, context);
          return (await routeForLocalCaller(context)).createBotInDaemon(
            params,
            context.metadata.idempotencyKey,
          );
        }),
      'core.bots.update': (
        params: BotUpdateParams,
        context: CanopyHandlerContext,
      ): Promise<BotResult> =>
        withBotErrors(async () => {
          requireBotsEnabled();
          await requireAdmissibleOwnerScope(params.patch.ownerScope);
          return (await routeForLocalCaller(context)).updateBotInDaemon(
            params,
            context.metadata.idempotencyKey,
          );
        }),
      'core.bots.pins.set': (
        requested: BotSetPinsParams,
        context: CanopyHandlerContext,
      ): Promise<BotResult> =>
        withBotErrors(async () => {
          requireBotsEnabled();
          const params = await withPinsInBotScope(requested);
          return (await routeForLocalCaller(context)).setBotPinsInDaemon(
            params,
            context.metadata.idempotencyKey,
          );
        }),
      'core.bots.placement.update': (
        params: BotPlacementUpdateParams,
        context: CanopyHandlerContext,
      ): Promise<BotResult> =>
        withBotErrors(async () => {
          requireBotsEnabled();
          return (
            await routeForLocalCaller(context)
          ).updateBotPlacementInDaemon(params, context.metadata.idempotencyKey);
        }),
      'core.bots.placement.pins.set': (
        requested: BotPlacementPinsSetParams,
        context: CanopyHandlerContext,
      ): Promise<BotResult> =>
        withBotErrors(async () => {
          requireBotsEnabled();
          const params = await withPinsInBotScope(requested);
          return (
            await routeForLocalCaller(context)
          ).setBotPlacementPinsInDaemon(
            params,
            context.metadata.idempotencyKey,
          );
        }),
      'core.bots.settings.save': (
        params: BotSettingsSaveParams,
        context: CanopyHandlerContext,
      ): Promise<BotSettingsSaveResult> =>
        withBotErrors(async () => {
          requireBotsEnabled();
          const route = async (): Promise<BotSettingsSaveResult> =>
            (await routeForLocalCaller(context)).saveBotSettingsInDaemon(
              params,
            );
          const write =
            params.kind === 'triggers'
              ? observeBotTriggerSave(params.botId, params.change, route)
              : route();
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
            } catch {}
          }
          return result;
        }),
      'core.bots.delete': (
        params: BotDeleteParams,
        context: CanopyHandlerContext,
      ): Promise<BotResult> =>
        withBotErrors(async () => {
          requireBotsEnabled();
          return (await routeForLocalCaller(context)).deleteBotInDaemon(
            params,
            context.metadata.idempotencyKey,
          );
        }),
      'core.bots.archive': (
        params: BotArchiveParams,
        context: CanopyHandlerContext,
      ): Promise<BotArchiveResult> =>
        withBotErrors(async () => {
          requireBotsEnabled();
          const route = await loadRoute();
          return params.stopSharing === false &&
            isTrustedLocalDesktopBotCaller(context)
            ? route.archiveBotInDaemon({ botId: params.botId })
            : route.archiveBotStoppingShareInDaemon(params.botId);
        }),
      'core.bots.unarchive': (params: BotUnarchiveParams): Promise<BotResult> =>
        withBotErrors(async () => {
          requireBotsEnabled();
          return (await loadRoute()).unarchiveBotInDaemon(params);
        }),
      'core.bots.monitors.start': async (
        params: BotMonitorStartParams,
      ): Promise<BotMonitorStartResult> => {
        try {
          requireBotsEnabled();
          return await (await loadRoute()).startBotMonitorInDaemon(params);
        } catch (error) {
          throw toMonitorStartError(error);
        }
      },
      'core.bots.monitors.stop': (
        params: BotMonitorStopParams,
      ): Promise<BotMonitorStopResult> =>
        withMonitorErrors(async () =>
          (await loadRoute()).stopBotMonitorInDaemon(params),
        ),
      'core.bots.monitors.notify': (
        params: BotMonitorNotifyParams,
      ): Promise<BotMonitorNotifyResult> =>
        withBotErrors(async () => {
          await (await loadRoute()).notifyBotMonitorsInDaemon(params);
          return { accepted: true };
        }),
      'core.bots.proposals.create': async (
        params: BotProposalCreateParams,
      ): Promise<BotProposalCreateResult> => {
        try {
          requireBotsEnabled();
          return await (await loadRoute()).createBotProposalInDaemon(params);
        } catch (error) {
          if (error instanceof BotRegistryError) {
            throw toCoreBotOperationError(error);
          }
          throw toProposalOperationError(error);
        }
      },
      'core.bots.proposals.answer': async (
        params: BotProposalAnswerParams,
      ): Promise<BotProposalAnswerResult> => {
        try {
          requireBotsEnabled();
          const route = await loadRoute();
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
            throw toCoreBotOperationError(error);
          }
          throw toProposalOperationError(error);
        }
      },
      'core.bots.sharedUpdates.dismiss': (
        params: BotSharedUpdateDismissParams,
        context: CanopyHandlerContext,
      ): Promise<BotSharedUpdateDismissResult> =>
        withBotErrors(async () =>
          params.botId === APP_ADVISOR_BOT_ID
            ? { dismissed: false }
            : (
                await routeForLocalCaller(context)
              ).dismissSharedBotUpdateInDaemon(params),
        ),
      'core.bots.sharedUpdates.apply': (
        params: BotSharedUpdateApplyParams,
        context: CanopyHandlerContext,
      ): Promise<BotSharedUpdateApplyResult> =>
        withBotErrors(async () =>
          params.botId === APP_ADVISOR_BOT_ID
            ? { status: 'refused', reason: 'failed' }
            : (await routeForLocalCaller(context)).applySharedBotUpdateInDaemon(
                params,
              ),
        ),
    },
    streams: {
      'core.bots.events': async (
        _params,
        context,
        sink,
      ): Promise<() => void> => {
        if (context.signal.aborted) {
          return (): void => {};
        }
        const { subscribeDaemonBotEvents } = await loadRoute();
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
