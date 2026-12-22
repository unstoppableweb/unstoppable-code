import { CanopyClientError } from '@canopy/core-client';
import type { CanopyClientStreamHandle } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  agentSessionRuntime,
  isSessionUnavailableForTaskStopError,
} from '@canopy/core-runtime/node/agent/session';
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
  type CoreActivityLiveBgTasksChatState,
  type CoreActivityLiveBgTasksListParams,
  type CoreActivityLiveBgTasksListResult,
  type CoreActivityTaskOutputReadParams,
  type CoreActivityTaskOutputReadResult,
} from '@canopy/protocol/canopy-core';
import type { ActivityLiveBgTasksChatState } from '@canopy/desktop-shared/types';

type ActivityLiveBgTask = ActivityLiveBgTasksChatState['liveTasks'][number];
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

/**
 * Electron main's daemon route for the activity panel's live background-task
 * controls (CAN-9912):
 * - `activity:list-live-bg-tasks` -> `core.activity.liveBgTasks.list`
 * - `activity:read-task-output`   -> `core.activity.taskOutput.read`
 * - `activity:stop-bg-process`    -> `core.activity.bgProcess.stop`
 *
 * core-daemon hosts these controls: it admits the caller, checks the ids,
 * opens and pages a task's recorded output confined below its own temp
 * folders, and coalesces concurrent stops of one task. The provider sessions
 * that own the live tasks still run in this process until #12932 moves agent
 * sessions into core-daemon, so this route also answers the daemon's
 * peer-bound `core.activity.bgTasks.hostRequests` bridge from the agent
 * session runtime (live-task snapshot, a task's recorded output file, and the
 * stop effect). It opens that bridge on the same daemon connection before
 * every call.
 *
 * Selected on macOS, Linux, and Windows (`win32: true`). When the daemon is
 * unavailable, unadvertised, or refuses a non-proven peer, each control falls
 * back to main's in-process implementation and records reachability.
 */

/** Which hosts serve live background-task controls on core-daemon. */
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

/** Reads only local state: a host the table selects. */
export function selectDaemonActivityBgTasks(): boolean {
  const platform = hostPlatform();
  return (
    platform !== null && DAEMON_ACTIVITY_BG_TASKS_PLATFORMS[platform] === true
  );
}

function clip(value: string | undefined, max: number): string | undefined {
  return value === undefined ? undefined : value.slice(0, max);
}

/** Projects one live task onto the strict wire shape (no extra fields). */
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
  // The wire schema refuses NaN and Infinity, which would fail the answer.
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

// The daemon coalesces stops on its connection. A bridge replay or a local
// fallback after disconnect can reach the same provider while it still stops,
// or just after it stopped (the answer was lost with the connection), so a
// finished stop's outcome is replayed for a short window.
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

/**
 * Answers one daemon host request from this process's agent session runtime.
 * A stop of a session that is already gone answers `session-ended`.
 */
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
}

export interface DaemonActivityBgTasksRoute {
  /** Opens (or reuses) the host bridge and answers the connected client. */
  connected(): Promise<ElectronDaemonClient>;
  close(): void;
}

/** Creates the route's connection with its host bridge kept open. */
export function createDaemonActivityBgTasksRoute(
  options: DaemonActivityBgTasksRouteOptions,
): DaemonActivityBgTasksRoute {
  const handleHostRequest =
    options.handleHostRequest ?? handleActivityBgTasksHostRequest;
  let closed = false;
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
          // A refused answer (e.g. one the wire schema rejects) would leave
          // the daemon waiting for its deadline: answer a typed error once.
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
        // An older daemon serves no host bridge: fall back in process.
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
      const onAbort = (): void => {
        if (!detached) detach();
      };
      client.signal.addEventListener('abort', onAbort, { once: true });
      const unsubscribe = handle.onFrame((frame) => {
        if (detached) return;
        if (frame.kind === 'end') {
          detached = true;
          detach();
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
        },
      };
      // onFrame drains buffered frames synchronously, including a possible
      // end before the cleanup above was installed. Reopen on the next call.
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

/**
 * A refusal main answers in process: no daemon host for this caller, an
 * unproven peer, or a missing lease.
 */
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
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
}

/** `activity:list-live-bg-tasks` on core-daemon where selected and reachable. */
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

/** `activity:read-task-output` on core-daemon where selected and reachable. */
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

/** `activity:stop-bg-process` on core-daemon where selected and reachable. */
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

/** Closes the host bridge on shutdown. */
export function closeDaemonActivityBgTasksRoute(): void {
  defaultRoute?.close();
  defaultRoute = undefined;
}

/** Test-only reset of the route's connection and abort owner. */
export function resetDaemonActivityBgTasksForTests(): void {
  closeDaemonActivityBgTasksRoute();
  owner.abort();
  owner = new AbortController();
}
