import { CanopyClientError } from '@canopy/core-client';
import type { CanopyClientStreamHandle } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  agentSessionRuntime,
  getLiveBackgroundTasksForChat,
  isSessionUnavailableForTaskStopError,
} from '@canopy/core-runtime/node/agent/session';
import { joinLiveBgTaskChatStates } from '@canopy/core-runtime/node/activity/bg-tasks';
import {
  CORE_ACTIVITY_GRANTS,
  CORE_ACTIVITY_LIVE_BG_TASKS_CHATS_MAX,
  CORE_ACTIVITY_LIVE_BG_TASKS_PER_CHAT_MAX,
  type CanopyCallerDescriptor,
  type CanopyErrorPayload,
  type CoreActivityBgProcessStopOutcome,
  type CoreActivityBgProcessStopParams,
  type CoreActivityBgTasksHostError,
  type CoreActivityBgTasksHostRequestPayload,
  type CoreActivityBgTasksHostRequestRespondParams,
  type CoreActivityBgTasksHostRequestsItem,
  type CoreActivityBgTasksHostResponsePayload,
  type CoreActivityLiveBgTask,
  type CoreActivityLiveBgTasksChangesItem,
  type CoreActivityLiveBgTasksChatState,
  type CoreActivityLiveBgTasksListParams,
  type CoreActivityLiveBgTasksListResult,
  type CoreActivityTaskOutputReadParams,
  type CoreActivityTaskOutputReadResult,
} from '@canopy/protocol/canopy-core';
import {
  IPC_CHANNELS,
  type ActivityLiveBgTasksChangedEvent,
  type ActivityLiveBgTasksChatState,
} from '@canopy/desktop-shared/types';
import { sendToAllWindows } from './window-send';
import { logMainProcessError } from './main-process-logging';

type ActivityLiveBgTask = ActivityLiveBgTasksChatState['liveTasks'][number];
import { isReadLeaseLost } from '../canopy-runtime/daemon-read-lease';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import {
  daemonUnreachableReason,
  markUnreachable,
} from '../canopy-runtime/electron-daemon-connection';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';

export const DAEMON_ACTIVITY_BG_TASKS_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

const LIST_OPERATION = 'core.activity.liveBgTasks.list';
const READ_OPERATION = 'core.activity.taskOutput.read';
const STOP_OPERATION = 'core.activity.bgProcess.stop';
const HOST_REQUESTS_STREAM = 'core.activity.bgTasks.hostRequests';
const HOST_RESPOND_OPERATION = 'core.activity.bgTasks.hostRequest.respond';
const CHANGES_STREAM = 'core.activity.liveBgTasks.changes';
const LEASE_REQUIRED_MESSAGE =
  'This operation requires a live client lease on this connection.';
const TEXT_MAX = 8192;
const SHORT_TEXT_MAX = 2048;
const ID_TEXT_MAX = 512;
const TYPE_TEXT_MAX = 256;

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

export function selectDaemonActivityBgTasks(): boolean {
  const platform = hostPlatform();
  return (
    platform !== null && DAEMON_ACTIVITY_BG_TASKS_PLATFORMS[platform] === true
  );
}

function clip(value: string | undefined, max: number): string | undefined {
  return value === undefined ? undefined : value.slice(0, max);
}

function wireLiveTask(task: ActivityLiveBgTask): CoreActivityLiveBgTask {
  const description = clip(task.description, TEXT_MAX);
  const summary = clip(task.summary, TEXT_MAX);
  const toolUseId = clip(task.toolUseId, ID_TEXT_MAX);
  const taskType = clip(task.taskType, TYPE_TEXT_MAX);
  const workflowName = clip(task.workflowName, SHORT_TEXT_MAX);
  const phase = clip(task.phase, ID_TEXT_MAX);
  const runId = clip(task.runId, ID_TEXT_MAX);
  const spawnDepth =
    Number.isSafeInteger(task.spawnDepth) && (task.spawnDepth ?? -1) >= 0
      ? task.spawnDepth
      : undefined;
  const usage = task.usage && {
    ...(typeof task.usage.totalTokens === 'number' &&
    Number.isFinite(task.usage.totalTokens)
      ? { totalTokens: task.usage.totalTokens }
      : {}),
    ...(typeof task.usage.toolUses === 'number' &&
    Number.isFinite(task.usage.toolUses)
      ? { toolUses: task.usage.toolUses }
      : {}),
    ...(typeof task.usage.durationMs === 'number' &&
    Number.isFinite(task.usage.durationMs)
      ? { durationMs: task.usage.durationMs }
      : {}),
  };
  return {
    taskId: task.taskId.slice(0, ID_TEXT_MAX),
    ...(toolUseId !== undefined ? { toolUseId } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(taskType !== undefined ? { taskType } : {}),
    ...(workflowName !== undefined ? { workflowName } : {}),
    ...(spawnDepth !== undefined ? { spawnDepth } : {}),
    ...(typeof task.isBackgrounded === 'boolean'
      ? { isBackgrounded: task.isBackgrounded }
      : {}),
    ...(task.status !== undefined ? { status: task.status } : {}),
    ...(phase !== undefined ? { phase } : {}),
    ...(summary !== undefined ? { summary } : {}),
    ...(usage ? { usage } : {}),
    ...(task.stoppable === false ? { stoppable: false as const } : {}),
    ...(runId !== undefined ? { runId } : {}),
  };
}

function wireSnapshot(
  chats: Record<string, ActivityLiveBgTasksChatState>,
): Record<string, CoreActivityLiveBgTasksChatState> {
  const wire: Record<string, CoreActivityLiveBgTasksChatState> = {};
  for (const [chatId, state] of Object.entries(chats).slice(
    0,
    CORE_ACTIVITY_LIVE_BG_TASKS_CHATS_MAX,
  )) {
    if (chatId.length === 0 || chatId.length > ID_TEXT_MAX) continue;
    wire[chatId] = {
      sessionActive: state.sessionActive,
      liveTasks: state.liveTasks
        .filter((task) => task.taskId.length > 0)
        .slice(0, CORE_ACTIVITY_LIVE_BG_TASKS_PER_CHAT_MAX)
        .map(wireLiveTask),
    };
  }
  return wire;
}

const RECENT_PROVIDER_STOP_MS = 30_000;
const providerStops = new Map<
  string,
  Promise<CoreActivityBgProcessStopOutcome>
>();

async function stopProviderTask(
  params: CoreActivityBgProcessStopParams,
): Promise<CoreActivityBgProcessStopOutcome> {
  const { projectId, worktreeId, chatId, taskId } = params;
  const key = JSON.stringify([projectId, worktreeId, chatId, taskId]);
  const pending = providerStops.get(key);
  if (pending) return pending;
  const stop = agentSessionRuntime().stopTaskForSession(
    projectId,
    worktreeId,
    chatId,
    taskId,
  );
  providerStops.set(key, stop);
  let outcome: CoreActivityBgProcessStopOutcome;
  try {
    outcome = await stop;
  } catch (error: unknown) {
    if (providerStops.get(key) === stop) providerStops.delete(key);
    throw error;
  }
  const forget = setTimeout(() => {
    if (providerStops.get(key) === stop) providerStops.delete(key);
  }, RECENT_PROVIDER_STOP_MS);
  forget.unref?.();
  return outcome;
}

export async function handleActivityBgTasksHostRequest(
  payload: CoreActivityBgTasksHostRequestPayload,
): Promise<CoreActivityBgTasksHostResponsePayload> {
  switch (payload.action) {
    case 'liveTasks.snapshot':
      return {
        action: 'liveTasks.snapshot',
        chats: wireSnapshot(
          agentSessionRuntime().getLiveBackgroundTaskSnapshot(
            payload.projectId,
            payload.worktreeId,
          ),
        ),
      };
    case 'taskOutput.resolve': {
      const recorded = agentSessionRuntime().getRecordedTaskOutput(
        payload.projectId,
        payload.worktreeId,
        payload.chatId,
        payload.taskId,
      );
      return {
        action: 'taskOutput.resolve',
        recorded:
          recorded &&
          recorded.outputFile.length > 0 &&
          recorded.outputFile.length <= 4096
            ? { outputFile: recorded.outputFile, live: recorded.live }
            : null,
      };
    }
    case 'task.stop': {
      let outcome: CoreActivityBgProcessStopOutcome;
      try {
        outcome = await stopProviderTask(payload);
      } catch (error: unknown) {
        if (!isSessionUnavailableForTaskStopError(error)) throw error;
        outcome = 'session-ended';
      }
      return { action: 'task.stop', outcome };
    }
  }
}

function serializeHostError(error: unknown): CoreActivityBgTasksHostError {
  if (error instanceof CanopyOperationError) {
    const kind = error.payload.kind;
    return {
      kind:
        kind === 'invalid_argument' ||
        kind === 'failed_precondition' ||
        kind === 'unavailable' ||
        kind === 'permission_denied'
          ? kind
          : 'internal',
      message:
        error.payload.message.slice(0, 4096) ||
        'Background task host request failed.',
    };
  }
  const message =
    error instanceof Error && error.message.trim().length > 0
      ? error.message.slice(0, 4096)
      : 'Background task host request failed.';
  return { kind: 'internal', message };
}

export interface DaemonActivityBgTasksRouteOptions {
  readonly connect: () => Promise<ElectronDaemonClient>;
  readonly handleHostRequest?: (
    payload: CoreActivityBgTasksHostRequestPayload,
  ) => Promise<CoreActivityBgTasksHostResponsePayload>;
  readonly relayLiveTasks?: (item: CoreActivityLiveBgTasksChangesItem) => void;
  readonly reconnectMs?: number;
}

const RECONNECT_FIRST_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;

const liveChatKey = (chat: {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}): string => JSON.stringify([chat.projectId, chat.worktreeId, chat.chatId]);

const daemonLiveChats = new Map<string, CoreActivityLiveBgTasksChatState>();

export function withDaemonLiveBgTasks(
  event: ActivityLiveBgTasksChangedEvent,
): ActivityLiveBgTasksChangedEvent {
  const daemon = daemonLiveChats.get(liveChatKey(event));
  if (!daemon) return event;
  return {
    projectId: event.projectId,
    worktreeId: event.worktreeId,
    chatId: event.chatId,
    ...joinLiveBgTaskChatStates(
      { sessionActive: event.sessionActive, liveTasks: event.liveTasks },
      daemon,
    ),
  };
}

export function relayDaemonLiveBgTasksChange(
  item: CoreActivityLiveBgTasksChangesItem,
  ownTasks: (
    projectId: string,
    worktreeId: string,
    chatId: string,
  ) =>
    | ActivityLiveBgTasksChatState['liveTasks']
    | undefined = getLiveBackgroundTasksForChat,
): void {
  const daemon: CoreActivityLiveBgTasksChatState = {
    sessionActive: item.sessionActive,
    liveTasks: item.liveTasks,
  };
  const key = liveChatKey(item);
  if (daemon.sessionActive || daemon.liveTasks.length > 0)
    daemonLiveChats.set(key, daemon);
  else daemonLiveChats.delete(key);
  const own = ownTasks(item.projectId, item.worktreeId, item.chatId);
  const event: ActivityLiveBgTasksChangedEvent = {
    projectId: item.projectId,
    worktreeId: item.worktreeId,
    chatId: item.chatId,
    ...joinLiveBgTaskChatStates(
      own === undefined ? undefined : { sessionActive: true, liveTasks: own },
      daemon,
    ),
  };
  try {
    sendToAllWindows(IPC_CHANNELS.activityLiveBgTasksChanged, event);
  } catch (error: unknown) {
    logMainProcessError(
      'Daemon live background-task change broadcast failed',
      error,
    );
  }
}

export interface DaemonActivityBgTasksRoute {
  connected(): Promise<ElectronDaemonClient>;
  close(): void;
}

export function createDaemonActivityBgTasksRoute(
  options: DaemonActivityBgTasksRouteOptions,
): DaemonActivityBgTasksRoute {
  const handleHostRequest =
    options.handleHostRequest ?? handleActivityBgTasksHostRequest;
  const relayLiveTasks = options.relayLiveTasks ?? relayDaemonLiveBgTasksChange;
  const firstRetryMs = options.reconnectMs ?? RECONNECT_FIRST_MS;
  let closed = false;
  const relayed = new Map<string, CoreActivityLiveBgTasksChangesItem>();
  const relay = (item: CoreActivityLiveBgTasksChangesItem): void => {
    const key = liveChatKey(item);
    if (item.sessionActive || item.liveTasks.length > 0) relayed.set(key, item);
    else relayed.delete(key);
    relayLiveTasks(item);
  };
  const forgetRelayed = (): void => {
    const known = [...relayed.values()];
    relayed.clear();
    for (const item of known)
      relayLiveTasks({ ...item, sessionActive: false, liveTasks: [] });
  };
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let retryDelay = firstRetryMs;
  const scheduleReconnect = (): void => {
    if (closed || retryTimer) return;
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      connected().then(
        () => {
          retryDelay = firstRetryMs;
        },
        (error: unknown) => {
          if (errorPayload(error)?.retry?.kind === 'never') return;
          retryDelay = Math.min(retryDelay * 2, RECONNECT_MAX_MS);
          scheduleReconnect();
        },
      );
    }, retryDelay);
    retryTimer.unref?.();
  };
  let opening: Promise<ElectronDaemonClient> | undefined;
  let active:
    | {
        readonly client: ElectronDaemonClient;
        readonly handle: CanopyClientStreamHandle<
          CoreActivityBgTasksHostRequestsItem,
          unknown
        >;
        readonly cleanup: () => void;
      }
    | undefined;
  const inFlight = new Map<string, AbortController>();

  const detach = (): void => {
    const current = active;
    active = undefined;
    current?.cleanup();
    for (const controller of inFlight.values()) controller.abort();
    inFlight.clear();
  };

  const answer = (
    client: ElectronDaemonClient,
    requestId: string,
    payload: CoreActivityBgTasksHostRequestPayload,
  ): void => {
    const controller = new AbortController();
    inFlight.set(requestId, controller);
    void handleHostRequest(payload)
      .then(
        (value): CoreActivityBgTasksHostRequestRespondParams['outcome'] => ({
          ok: true,
          value,
        }),
        (error): CoreActivityBgTasksHostRequestRespondParams['outcome'] => ({
          ok: false,
          error: serializeHostError(error),
        }),
      )
      .then(async (outcome) => {
        if (inFlight.get(requestId) === controller) inFlight.delete(requestId);
        if (controller.signal.aborted || client.signal.aborted) return;
        const respond = (
          answered: CoreActivityBgTasksHostRequestRespondParams['outcome'],
        ): Promise<unknown> =>
          client.instruction(
            HOST_RESPOND_OPERATION,
            { requestId, outcome: answered },
            { signal: client.signal },
          );
        try {
          await respond(outcome);
        } catch (error: unknown) {
          if (!outcome.ok || client.signal.aborted) return;
          await respond({ ok: false, error: serializeHostError(error) }).catch(
            () => undefined,
          );
        }
      });
  };

  const connected = (): Promise<ElectronDaemonClient> => {
    if (closed) {
      return Promise.reject(
        new CanopyClientError({
          kind: 'unavailable',
          message: 'The background task daemon route is closed.',
          retry: { kind: 'never' },
        }),
      );
    }
    if (active && !active.client.signal.aborted) {
      return Promise.resolve(active.client);
    }
    opening ??= (async (): Promise<ElectronDaemonClient> => {
      detach();
      const client = await options.connect();
      if (!client.manifest.has('streams', HOST_REQUESTS_STREAM)) {
        throw new CanopyClientError({
          kind: 'capability_unavailable',
          message: 'core-daemon does not host live background tasks.',
          retry: { kind: 'never' },
        });
      }
      const handle = await client
        .openStream(HOST_REQUESTS_STREAM, { cursor: null })
        .catch((error: unknown) => {
          throw client.signal.aborted && !closed
            ? markUnreachable(error, 'connection_lost')
            : error;
        });
      if (closed || client.signal.aborted) {
        handle.close();
        throw markUnreachable(
          new CanopyClientError({
            kind: 'unavailable',
            message: 'The background task daemon connection closed.',
            retry: { kind: 'same_request' },
          }),
          'connection_lost',
        );
      }
      let detached = false;
      let stopChanges: (() => void) | undefined;
      let changesDelay = firstRetryMs;
      const openChanges = async (): Promise<void> => {
        if (!client.manifest.has('streams', CHANGES_STREAM)) return;
        const changes = await client
          .openStream(CHANGES_STREAM, { cursor: null })
          .catch(() => undefined);
        if (detached || closed || client.signal.aborted) {
          changes?.close();
          return;
        }
        if (!changes) return retryChanges();
        changesDelay = firstRetryMs;
        let over = false;
        const unsubscribeChanges = changes.onFrame((frame) => {
          if (over) return;
          if (frame.kind === 'item') {
            relay(frame.item);
            return;
          }
          over = true;
          stopChanges?.();
          stopChanges = undefined;
          forgetRelayed();
          retryChanges();
        });
        stopChanges = (): void => {
          over = true;
          unsubscribeChanges();
          changes.close();
        };
        if (over) stopChanges();
      };
      const retryChanges = (): void => {
        const delay = changesDelay;
        changesDelay = Math.min(changesDelay * 2, RECONNECT_MAX_MS);
        setTimeout(() => {
          if (!detached && !closed && !client.signal.aborted)
            void openChanges();
        }, delay).unref?.();
      };
      await openChanges();
      const onAbort = (): void => {
        if (!detached) {
          detach();
          scheduleReconnect();
        }
      };
      client.signal.addEventListener('abort', onAbort, { once: true });
      const unsubscribe = handle.onFrame((frame) => {
        if (detached) return;
        if (frame.kind === 'end') {
          detached = true;
          detach();
          scheduleReconnect();
          return;
        }
        const item = frame.item;
        if (item.kind === 'withdrawal') {
          const controller = inFlight.get(item.requestId);
          inFlight.delete(item.requestId);
          controller?.abort();
          return;
        }
        answer(client, item.requestId, item.payload);
      });
      active = {
        client,
        handle,
        cleanup: (): void => {
          detached = true;
          client.signal.removeEventListener('abort', onAbort);
          unsubscribe();
          handle.close();
          stopChanges?.();
          stopChanges = undefined;
          forgetRelayed();
        },
      };
      if (detached) {
        detach();
        throw new CanopyClientError({
          kind: 'capability_unavailable',
          message: 'The background task host stream ended during setup.',
          retry: { kind: 'never' },
        });
      }
      return client;
    })().finally(() => {
      opening = undefined;
    });
    return opening;
  };

  return {
    connected,
    close(): void {
      closed = true;
      clearTimeout(retryTimer);
      retryTimer = undefined;
      detach();
    },
  };
}

let owner = new AbortController();

async function connectDesktopActivityBgTasksClient(): Promise<ElectronDaemonClient> {
  getElectronDaemonHealth().setConsumerEnabled('worktree_activity', true);
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:activity-bg-tasks',
    authorityId,
    interfaceKind: 'desktop',
    grants: [CORE_ACTIVITY_GRANTS.read, CORE_ACTIVITY_GRANTS.write],
  };
  try {
    return (await getElectronDaemonConnections().get(caller, owner.signal))
      .client;
  } catch (error) {
    throw owner.signal.aborted || daemonUnreachableReason(error) !== null
      ? error
      : markUnreachable(error, 'connection_lost');
  }
}

let defaultRoute: DaemonActivityBgTasksRoute | undefined;

function route(): DaemonActivityBgTasksRoute {
  defaultRoute ??= createDaemonActivityBgTasksRoute({
    connect: connectDesktopActivityBgTasksClient,
  });
  return defaultRoute;
}

function errorPayload(error: unknown): CanopyErrorPayload | undefined {
  return error instanceof CanopyClientError ||
    error instanceof CanopyOperationError
    ? error.payload
    : undefined;
}

function isFallbackRefusal(error: unknown): boolean {
  const payload = errorPayload(error);
  if (!payload) return false;
  if (
    payload.kind === 'capability_unavailable' ||
    payload.kind === 'permission_denied'
  ) {
    return true;
  }
  return (
    payload.kind === 'not_found' &&
    payload.code === undefined &&
    payload.message === LEASE_REQUIRED_MESSAGE
  );
}

async function inDaemon<T>(
  operation: string,
  call: (client: ElectronDaemonClient) => Promise<T>,
  inProcess: () => Promise<T> | T,
): Promise<T> {
  if (!selectDaemonActivityBgTasks() || getElectronDaemonHealth().isLatched()) {
    return inProcess();
  }
  try {
    const client = await route().connected();
    if (!client.manifest.has('operations', operation)) return await inProcess();
    try {
      return await call(client);
    } catch (error) {
      throw client.signal.aborted && !owner.signal.aborted
        ? markUnreachable(error, 'connection_lost')
        : error;
    }
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('worktree_activity', reason);
      return inProcess();
    }
    if (isFallbackRefusal(error)) return inProcess();
    if (operation !== STOP_OPERATION && isReadLeaseLost(error))
      return inProcess();
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
}

export function listLiveBgTasksInDaemon(
  params: CoreActivityLiveBgTasksListParams,
  inProcess: () => CoreActivityLiveBgTasksListResult,
): Promise<CoreActivityLiveBgTasksListResult> {
  return inDaemon(
    LIST_OPERATION,
    (client) => client.query(LIST_OPERATION, params),
    inProcess,
  );
}

export function readTaskOutputInDaemon(
  params: CoreActivityTaskOutputReadParams,
  inProcess: () => Promise<CoreActivityTaskOutputReadResult>,
): Promise<CoreActivityTaskOutputReadResult> {
  return inDaemon(
    READ_OPERATION,
    (client) => client.query(READ_OPERATION, params),
    inProcess,
  );
}

export function stopBgProcessInDaemon(
  params: CoreActivityBgProcessStopParams,
  inProcess: () => Promise<CoreActivityBgProcessStopOutcome>,
): Promise<CoreActivityBgProcessStopOutcome> {
  return inDaemon(
    STOP_OPERATION,
    async (client) =>
      (await client.instruction(STOP_OPERATION, params)).outcome,
    inProcess,
  );
}

export function closeDaemonActivityBgTasksRoute(): void {
  defaultRoute?.close();
  defaultRoute = undefined;
}

export function resetDaemonActivityBgTasksForTests(): void {
  closeDaemonActivityBgTasksRoute();
  owner.abort();
  owner = new AbortController();
}
