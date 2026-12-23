import type { ExecutionHandle } from '@canopy/execution-engine/node/pipelines/executor';
import type { getAppAdvisorWatcherService } from '../app-advisor/watchers';
import type {
  AutomationsService,
  BotScheduleTurnOffAttempt,
} from '../automations/service';
import type { ChatQueueService } from '../services/chat-queue-service';
import type * as DaemonScopeQueueModule from '../canopy-runtime/daemon-chat-scope-queue-deletion';
import { logMainProcessWarn } from '../lib/main-process-logging';
import {
  BotTurnsRunningError,
  createBotArchiveService,
  type BotActivityStop,
  type BotArchiveOptions,
  type BotArchiveService,
  type BotArchiveTarget,
} from './archive';
import { isBotsExperimentEnabled } from './gate';
import { getBotRegistryStore } from './store-runtime';
import {
  destroySession,
  getAllActiveSessionInfos,
} from '@canopy/core-runtime/node/agent/session';
import { BOT_PRIMARY_SCOPE_ID } from '@canopy/protocol/chat-targets';
import { selectAgentHostRoute } from '@canopy/desktop-shared/node/agent-host-route/selector';

/**
 * BOTS-56: the archive's stops in Electron main, each through the path the
 * app already uses for that kind of activity. Every service is imported on
 * first use, so building the Bots host loads none of them.
 */

function noop(): Promise<void> {
  return Promise.resolve();
}

function schedulesStop(
  target: BotArchiveTarget,
  signal: AbortSignal,
): BotActivityStop {
  const attempt: BotScheduleTurnOffAttempt = { signal, turnedOff: [] };
  const service = async (): Promise<AutomationsService> =>
    (await import('../automations/service')).getAutomationsService();
  return {
    kind: 'schedules',
    count: async () => (await service()).countBotScheduleActivity(target.botId),
    stop: async () => {
      const automations = await service();
      if (!signal.aborted)
        await automations.turnOffBotSchedules(target.botId, attempt);
    },
    commit: noop,
    // The schedules were on before; the Bot is active again, so they are
    // turned back on unless changed since. The restore runs in the same
    // queue after a turn-off that timed out, so it undoes that one too.
    rollback: async () => (await service()).restoreBotSchedules(attempt),
  };
}

function startedByBot(
  initiator: ReturnType<ExecutionHandle['getState']>['initiator'],
  projectId: string,
  scheduleIds: ReadonlySet<string>,
): boolean {
  if (initiator === undefined) return false;
  if (initiator.kind === 'automation')
    return scheduleIds.has(initiator.automationId);
  if (initiator.kind === 'app_advisor' || initiator.kind === 'agent')
    return initiator.chat?.projectId === projectId;
  return false;
}

function workflowRunsStop(
  target: BotArchiveTarget,
  signal: AbortSignal,
): BotActivityStop {
  const running = async (): Promise<ExecutionHandle[]> => {
    const [{ getActivePipelineExecutionHandles }, { getAutomationsService }] =
      await Promise.all([
        import('../pipelines/pipeline-execution-registry'),
        import('../automations/service'),
      ]);
    const scheduleIds = new Set(
      await getAutomationsService().botScheduleIds(target.botId),
    );
    return getActivePipelineExecutionHandles().filter((handle) =>
      startedByBot(handle.getState().initiator, target.projectId, scheduleIds),
    );
  };
  return {
    kind: 'workflow_runs',
    count: async () => (await running()).length,
    stop: async () => {
      const { cancelPipelineExecutionFromMain } =
        await import('../pipelines/pipeline-handlers');
      for (const handle of await running()) {
        if (signal.aborted) return;
        await cancelPipelineExecutionFromMain({
          executionId: handle.id,
          getWindow: () => null,
        });
      }
    },
    commit: noop,
    rollback: noop,
  };
}

interface SharedAttemptState {
  sessionsDestroyed: boolean;
}

function queuedMessagesStop(
  target: BotArchiveTarget,
  signal: AbortSignal,
  shared: SharedAttemptState,
): BotActivityStop {
  // The route main's queue admission follows (isMainChatQueueAdmitted).
  if (selectAgentHostRoute() === 'daemon')
    return daemonQueuedMessagesStop(target, signal);
  const freezes: { commit(): void; rollback(options?: object): void }[] = [];
  const queue = async (): Promise<ChatQueueService> =>
    (await import('../services/chat-queue-service')).getChatQueueService();
  return {
    kind: 'queued_messages',
    count: async () =>
      (await queue()).countUnfrozenQueuedMessages(target.projectId),
    // Frozen before the turns stop, so a stopped turn cannot send the next
    // queued message; discarded only once the Bot is archived.
    stop: async () => {
      const service = await queue();
      // A freeze placed after the rollback would never be released.
      if (signal.aborted) return;
      for (const worktreeId of service.worktreeIdsWithEntries(target.projectId))
        freezes.push(
          service.beginWorktreeDeletion(target.projectId, worktreeId),
        );
    },
    commit: () => {
      for (const freeze of freezes.splice(0)) freeze.commit();
      return Promise.resolve();
    },
    rollback: () => {
      for (const freeze of freezes.splice(0))
        freeze.rollback({ sessionsDestroyed: shared.sessionsDestroyed });
      return Promise.resolve();
    },
  };
}

/**
 * CAN-9913 7.11bq: under the daemon agent host route main holds no chat
 * queue (CQ-1); the Bot's queued messages are on core-daemon, in its Primary
 * scope and each of its Work Entries. Each scope with rows is held under a
 * `service` scope fence: commit discards its queued sends, rollback restores
 * them, and a held scope counts 0, as a frozen one does in process. A daemon
 * that cannot be read or fenced (unreachable, latched, an older build, or a
 * live turn refusing the fence) fails the step typed, so the archive rolls
 * back; nothing falls back to main. A send queued after the stop in a scope
 * it did not hold fails the recount, so the archive fails closed.
 */
function daemonQueuedMessagesStop(
  target: BotArchiveTarget,
  signal: AbortSignal,
): BotActivityStop {
  const holds = new Map<string, (commit: boolean) => Promise<void>>();
  const unheld = async (): Promise<
    [typeof DaemonScopeQueueModule, { projectId: string; worktreeId: string }[]]
  > => {
    // Destructured straight off the import so the CAN-4727 writer-caller scan
    // sees a named read, not the whole module.
    const { listWorkEntryIds } = await import('../lib/cowork-work-entries');
    const queue =
      await import('../canopy-runtime/daemon-chat-scope-queue-deletion');
    const ids = [
      BOT_PRIMARY_SCOPE_ID,
      ...(await listWorkEntryIds(target.projectId)),
    ];
    return [
      queue,
      ids
        .filter((id) => !holds.has(id))
        .map((worktreeId) => ({ projectId: target.projectId, worktreeId })),
    ];
  };
  const release = async (commit: boolean): Promise<void> => {
    const held = [...holds.values()];
    holds.clear();
    await Promise.all(held.map((settle) => settle(commit)));
  };
  return {
    kind: 'queued_messages',
    count: async () => {
      const [queue, scopes] = await unheld();
      let count = 0;
      for (const scope of scopes)
        count += await queue.countDaemonScopeQueue(scope);
      return count;
    },
    stop: async () => {
      const [queue, scopes] = await unheld();
      for (const scope of scopes) {
        // A fence placed after the rollback would never be released.
        if (signal.aborted) return;
        if ((await queue.countDaemonScopeQueue(scope)) === 0) continue;
        const settle = await queue.holdDaemonScopeQueue(scope);
        if (signal.aborted) return settle(false);
        holds.set(scope.worktreeId, settle);
      }
    },
    commit: () => release(true),
    rollback: () => release(false),
  };
}

function turnsStop(
  target: BotArchiveTarget,
  signal: AbortSignal,
  shared: SharedAttemptState,
): BotActivityStop {
  const live = (): ReturnType<typeof getAllActiveSessionInfos> =>
    getAllActiveSessionInfos().filter(
      (info) => info.projectId === target.projectId,
    );
  return {
    kind: 'turns',
    count: () => Promise.resolve().then(() => live().length),
    // The person's Stop settles each running turn, then the session ends as
    // when its chat is closed, which also ends crons living in the provider
    // process. The transcript stays and the chat resumes on its next send.
    stop: async () => {
      const [
        { stopChatForUser },
        { getMainWindow },
        { getChatQueueService, isMainChatQueueAdmitted },
      ] = await Promise.all([
        import('../ipc/chat'),
        import('../lib/main-window-focus'),
        import('../services/chat-queue-service'),
      ]);
      for (const info of live()) {
        const request = {
          projectId: info.projectId,
          worktreeId: info.worktreeId,
          chatId: info.chatId,
        };
        if (signal.aborted) return;
        if (info.turnActive) await stopChatForUser(request, getMainWindow);
        if (signal.aborted) return;
        shared.sessionsDestroyed = true;
        await destroySession(
          request.projectId,
          request.worktreeId,
          request.chatId,
        );
        // Under the daemon route main has no queue to release (CQ-1).
        if (isMainChatQueueAdmitted())
          getChatQueueService().onTurnTerminal(request, 'cancelled');
      }
    },
    commit: noop,
    rollback: noop,
  };
}

/**
 * BOTS-27 (D6): a delete's first step. It stops nothing: a Bot with a turn
 * running fails the attempt before any other stop runs, so the delete is
 * refused with everything still in place. The Bot is already `archiving`,
 * so no new turn starts behind the check.
 */
function runningTurnsGuard(target: BotArchiveTarget): BotActivityStop {
  const running = (): Promise<number> =>
    Promise.resolve().then(
      () =>
        getAllActiveSessionInfos().filter(
          (info) => info.projectId === target.projectId && info.turnActive,
        ).length,
    );
  return {
    kind: 'turns',
    count: running,
    stop: async () => {
      if ((await running()) > 0) throw new BotTurnsRunningError();
    },
    commit: noop,
    rollback: noop,
  };
}

type WatcherService = ReturnType<typeof getAppAdvisorWatcherService>;

function watchersStop(
  target: BotArchiveTarget,
  signal: AbortSignal,
): BotActivityStop {
  const owned = async (): Promise<{
    service: WatcherService;
    watchers: Awaited<ReturnType<WatcherService['list']>>;
  }> => {
    const { getAppAdvisorWatcherService } =
      await import('../app-advisor/watchers');
    const service = getAppAdvisorWatcherService();
    const watchers = (await service.list()).filter(
      (watcher) =>
        watcher.destination.projectId === target.projectId &&
        (watcher.status === 'active' || watcher.status === 'firing'),
    );
    return { service, watchers };
  };
  return {
    kind: 'watchers',
    count: async () => (await owned()).watchers.length,
    // Last, because a deleted watcher cannot come back: an earlier failure
    // keeps every watcher. Wakeups and command watches are watchers too; a
    // delete also stops their local scheduler. After a timeout only the
    // delete already under way can still finish.
    stop: async () => {
      const { service, watchers } = await owned();
      for (const watcher of watchers) {
        if (signal.aborted) return;
        await service.deleteWatcher(watcher.id);
      }
    },
    // BOTS-21: once the Bot is archived its task monitors end, with any
    // update not yet sent. Rollback keeps them: the Bot is active again.
    commit: async () => {
      const { endBotMonitorsForBotInDaemon } =
        await import('../lib/daemon-bots-route');
      await endBotMonitorsForBotInDaemon(target.botId);
    },
    rollback: noop,
  };
}

export function beginBotActivityStops(
  target: BotArchiveTarget,
  signal: AbortSignal,
  options: BotArchiveOptions = {},
): BotActivityStop[] {
  const shared: SharedAttemptState = { sessionsDestroyed: false };
  return [
    ...(options.refuseRunningTurns === true ? [runningTurnsGuard(target)] : []),
    schedulesStop(target, signal),
    workflowRunsStop(target, signal),
    queuedMessagesStop(target, signal, shared),
    turnsStop(target, signal, shared),
    watchersStop(target, signal),
  ];
}

let singleton: BotArchiveService | null = null;

export function getBotArchiveService(): BotArchiveService {
  return (singleton ??= createBotArchiveService({
    store: getBotRegistryStore(),
    beginStops: beginBotActivityStops,
    isEnabled: isBotsExperimentEnabled,
    log: (message, error) => logMainProcessWarn(`[bots] ${message}`, error),
  }));
}
