import type { ExecutionHandle } from '@canopy/execution-engine/node/pipelines/executor';
import type { getAppAdvisorWatcherService } from '../app-advisor/watchers';
import type {
  AutomationsService,
  BotScheduleTurnOffAttempt,
} from '../automations/service';
import type * as DaemonScopeQueueModule from '../canopy-runtime/daemon-chat-scope-queue-deletion';
import { mapWithConcurrency } from '../lib/concurrency';
import { logMainProcessWarn } from '../lib/main-process-logging';
import {
  BOT_ARCHIVE_STEP_TIMEOUT_MS,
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
  forceEndSessionTeardowns,
  getAllActiveSessionInfos,
  getUnsettledChatSessions,
} from '@canopy/core-runtime/node/agent/session';
import { BOT_PRIMARY_SCOPE_ID } from '@canopy/protocol/chat-targets';
import { selectAgentHostRoute } from '@canopy/desktop-shared/node/agent-host-route/selector';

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
  readonly endedChats: Set<string>;
  readonly daemon: DaemonBotScopes;
}

interface BotChatScope {
  readonly projectId: string;
  readonly worktreeId: string;
}

async function botChatScopes(projectId: string): Promise<BotChatScope[]> {
  const { readWorkEntriesFile } = await import('../lib/cowork-work-entries');
  const { entries } = await readWorkEntriesFile(projectId, { strict: true });
  return [BOT_PRIMARY_SCOPE_ID, ...entries.map(({ id }) => id)].map(
    (worktreeId) => ({ projectId, worktreeId }),
  );
}

type DaemonScopeQueue = typeof DaemonScopeQueueModule;

interface DaemonBotScopes {
  list<T>(
    measure: (
      queue: DaemonScopeQueue,
      scope: BotChatScope,
    ) => Promise<readonly T[]>,
  ): Promise<T[]>;
  hold(
    isBusy: (queue: DaemonScopeQueue, scope: BotChatScope) => Promise<boolean>,
  ): Promise<void>;
  release(commit: boolean): Promise<void>;
}

function daemonBotScopes(
  target: BotArchiveTarget,
  signal: AbortSignal,
): DaemonBotScopes {
  const holds = new Map<string, (commit: boolean) => Promise<void>>();
  const unheld = async (): Promise<[DaemonScopeQueue, BotChatScope[]]> => {
    const queue =
      await import('../canopy-runtime/daemon-chat-scope-queue-deletion');
    const scopes = await botChatScopes(target.projectId);
    return [queue, scopes.filter(({ worktreeId }) => !holds.has(worktreeId))];
  };
  return {
    list: async <T>(
      measure: (
        queue: DaemonScopeQueue,
        scope: BotChatScope,
      ) => Promise<readonly T[]>,
    ): Promise<T[]> => {
      const [queue, scopes] = await unheld();
      const found: T[] = [];
      for (const scope of scopes) found.push(...(await measure(queue, scope)));
      return found;
    },
    hold: async (isBusy) => {
      const [queue, scopes] = await unheld();
      for (const scope of scopes) {
        if (signal.aborted) return;
        if (!(await isBusy(queue, scope)) || signal.aborted) continue;
        const settle = await queue.holdDaemonScopeQueue(scope);
        if (signal.aborted) return settle(false);
        holds.set(scope.worktreeId, settle);
      }
    },
    release: async (commit) => {
      const held = [...holds.values()];
      holds.clear();
      await Promise.all(held.map((settle) => settle(commit)));
    },
  };
}

function queuedMessagesStop(
  target: BotArchiveTarget,
  signal: AbortSignal,
  shared: SharedAttemptState,
): BotActivityStop {
  const scopes = shared.daemon;
  return {
    kind: 'queued_messages',
    count: async () => {
      const counts = await scopes.list(async (queue, scope) => [
        await queue.countDaemonScopeQueue(scope),
      ]);
      return counts.reduce((sum, count) => sum + count, 0);
    },
    stop: async () => {
      await endMainSessions(target, signal, shared);
      await scopes.hold(
        async (queue, scope) => (await queue.countDaemonScopeQueue(scope)) > 0,
      );
    },
    commit: () => scopes.release(true),
    rollback: () => scopes.release(false),
  };
}

const chatKey = (worktreeId: string, chatId: string): string =>
  JSON.stringify([worktreeId, chatId]);

const liveMainSessions = (
  target: BotArchiveTarget,
): ReturnType<typeof getAllActiveSessionInfos> =>
  getAllActiveSessionInfos().filter(
    (info) => info.projectId === target.projectId,
  );

const SESSION_SETTLE_POLL_MS = 100;
const SESSION_CLOSE_LIMIT_MS = 10_000;
const SESSION_SETTLE_MIN_MS = 5_000;
const stepEnd = (): number => Date.now() + BOT_ARCHIVE_STEP_TIMEOUT_MS - 2_000;

async function allEnded(work: readonly Promise<void>[]): Promise<void> {
  await Promise.allSettled(work);
  await Promise.all(work);
}

async function endedInTime(work: () => Promise<unknown>): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      (async (): Promise<boolean> => {
        await work();
        return true;
      })(),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), SESSION_CLOSE_LIMIT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function forceSessionClosed(
  { projectId, worktreeId, chatId }: BotChatScope & { readonly chatId: string },
  endBy: number,
): Promise<boolean> {
  const { endHostedClaudeProcesses } =
    await import('@canopy/execution-engine/node/agent-host/process/claude-process-registry');
  return forceEndSessionTeardowns(
    projectId,
    worktreeId,
    chatId,
    endHostedClaudeProcesses,
    Math.max(endBy - Date.now(), SESSION_SETTLE_MIN_MS),
  );
}

async function endMainSessions(
  target: BotArchiveTarget,
  signal: AbortSignal,
  shared: SharedAttemptState,
): Promise<void> {
  const { stopChatForUser } = await import('../ipc/chat');
  const endBy = stepEnd();
  const endOne = async (
    info: ReturnType<typeof liveMainSessions>[number],
  ): Promise<void> => {
    const request = {
      projectId: info.projectId,
      worktreeId: info.worktreeId,
      chatId: info.chatId,
    };
    if (signal.aborted) return;
    if (info.turnActive) await endedInTime(() => stopChatForUser(request));
    if (signal.aborted) return;
    const closed = destroySession(
      request.projectId,
      request.worktreeId,
      request.chatId,
      { closesChat: true },
    );
    while (!(await endedInTime(() => closed)))
      if (await forceSessionClosed(request, endBy)) break;
    shared.endedChats.add(chatKey(request.worktreeId, request.chatId));
  };
  const endLive = (): Promise<void> =>
    allEnded(liveMainSessions(target).map(endOne));
  await endLive();
  const waitingSince = Date.now();
  while (!signal.aborted) {
    const unsettled = getUnsettledChatSessions(target.projectId);
    if (unsettled.length === 0) return;
    if (Date.now() - waitingSince >= SESSION_CLOSE_LIMIT_MS)
      await allEnded(
        unsettled
          .filter(({ starting }) => !starting)
          .map(async ({ worktreeId, chatId }) => {
            await forceSessionClosed(
              { projectId: target.projectId, worktreeId, chatId },
              endBy,
            );
          }),
      );
    await new Promise((resolve) => setTimeout(resolve, SESSION_SETTLE_POLL_MS));
    await endLive();
  }
}

function turnsStop(
  target: BotArchiveTarget,
  signal: AbortSignal,
  shared: SharedAttemptState,
): BotActivityStop {
  return {
    kind: 'turns',
    count: async () => {
      const inDaemon = await shared.daemon.list(async (queue, scope) =>
        (await queue.daemonScopeTurnChats(scope)).map((chatId) =>
          chatKey(scope.worktreeId, chatId),
        ),
      );
      return new Set([
        ...liveMainSessions(target).map(({ worktreeId, chatId }) =>
          chatKey(worktreeId, chatId),
        ),
        ...getUnsettledChatSessions(target.projectId).map(
          ({ worktreeId, chatId }) => chatKey(worktreeId, chatId),
        ),
        ...shared.endedChats,
        ...inDaemon,
      ]).size;
    },
    stop: async () => {
      await endMainSessions(target, signal, shared);
      shared.endedChats.clear();
      await shared.daemon.hold(
        async (queue, scope) =>
          (await queue.daemonScopeTurnChats(scope)).length > 0,
      );
    },
    commit: noop,
    rollback: noop,
  };
}

export async function countRunningBotTurns(projectId: string): Promise<number> {
  const inMain =
    getAllActiveSessionInfos().filter(
      (info) => info.projectId === projectId && info.turnActive,
    ).length +
    getUnsettledChatSessions(projectId).filter(({ starting }) => starting)
      .length;
  if (inMain > 0 || selectAgentHostRoute() !== 'daemon') return inMain;
  const { daemonScopeRunsTurn } =
    await import('../canopy-runtime/daemon-chat-scope-queue-deletion');
  let running = 0;
  for (const scope of await botChatScopes(projectId))
    if (await daemonScopeRunsTurn(scope)) running += 1;
  return running;
}

function runningTurnsGuard(target: BotArchiveTarget): BotActivityStop {
  const running = (): Promise<number> => countRunningBotTurns(target.projectId);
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
    stop: async () => {
      const { service, watchers } = await owned();
      for (const watcher of watchers) {
        if (signal.aborted) return;
        await service.deleteWatcher(watcher.id);
      }
    },
    commit: async () => {
      const { endBotMonitorsForBotInDaemon } =
        await import('../lib/daemon-bots-route');
      await endBotMonitorsForBotInDaemon(target.botId);
    },
    rollback: noop,
  };
}

const unfinishedStops = new Map<string, Set<Promise<void>>>();

const stopsKey = (
  { projectId }: BotArchiveTarget,
  { kind }: BotActivityStop,
): string => JSON.stringify([projectId, kind]);

function untilStopped(key: string, run: () => Promise<void>): Promise<void> {
  const stops = unfinishedStops.get(key) ?? new Set<Promise<void>>();
  unfinishedStops.set(key, stops);
  const work = run();
  stops.add(work);
  const ended = (): void => {
    stops.delete(work);
    if (stops.size === 0 && unfinishedStops.get(key) === stops)
      unfinishedStops.delete(key);
  };
  void work.then(ended, ended);
  return work;
}

export function beginBotActivityStops(
  target: BotArchiveTarget,
  signal: AbortSignal,
  options: BotArchiveOptions = {},
): BotActivityStop[] {
  const shared: SharedAttemptState = {
    endedChats: new Set(),
    daemon: daemonBotScopes(target, signal),
  };
  return [
    ...(options.refuseRunningTurns === true ? [runningTurnsGuard(target)] : []),
    schedulesStop(target, signal),
    workflowRunsStop(target, signal),
    queuedMessagesStop(target, signal, shared),
    turnsStop(target, signal, shared),
    watchersStop(target, signal),
  ].map((stop) => {
    const key = stopsKey(target, stop);
    const earlier = Promise.allSettled([...(unfinishedStops.get(key) ?? [])]);
    return {
      ...stop,
      stop: () =>
        untilStopped(key, async () => {
          await earlier;
          if (!signal.aborted) await stop.stop();
        }),
    };
  });
}

const DISCARD_CONCURRENCY = 4;

export async function discardBotQueuedMessages(
  target: BotArchiveTarget,
  assertWanted: () => Promise<void>,
): Promise<void> {
  if (selectAgentHostRoute() !== 'daemon') return;
  const { discardDaemonScopeQueue } =
    await import('../canopy-runtime/daemon-chat-scope-queue-deletion');
  const scopes = new Map(
    (await botChatScopes(target.projectId)).map((scope) => [
      scope.worktreeId,
      scope,
    ]),
  );
  const failures: unknown[] = [];
  await mapWithConcurrency(
    [...scopes.values()],
    DISCARD_CONCURRENCY,
    async (scope) => {
      if (failures.length > 0) return;
      try {
        await discardDaemonScopeQueue(scope, assertWanted);
      } catch (error) {
        failures.push(error);
      }
    },
  );
  if (failures.length > 0) throw failures[0];
}

let singleton: BotArchiveService | null = null;

export function getBotArchiveService(): BotArchiveService {
  return (singleton ??= createBotArchiveService({
    store: getBotRegistryStore(),
    beginStops: beginBotActivityStops,
    discardQueuedMessages: discardBotQueuedMessages,
    isEnabled: isBotsExperimentEnabled,
    log: (message, error) => logMainProcessWarn(`[bots] ${message}`, error),
  }));
}
