import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  CORE_ACTIVITY_GRANTS,
  type CanopyCallerDescriptor,
  type CanopyErrorPayload,
  type CanopyGrantName,
  type CoreActivityOutputPollingEventsItem,
} from '@canopy/protocol/canopy-core';
import {
  IPC_CHANNELS,
  type ActivityStartOutputPollingRequest,
  type ActivityStopOutputPollingRequest,
} from '@canopy/desktop-shared/types';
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
import { sendToAllWindows } from './window-send';

/**
 * Electron main's daemon route for background task output polling (CAN-9912):
 * - `activity:start-output-polling` -> `core.activity.outputPolling.start`
 *   (+ `core.activity.outputPolling.events` stream -> `activity:bg-process-output`)
 * - `activity:stop-output-polling` -> `core.activity.outputPolling.stop`
 *
 * Selected on macOS, Linux, and Windows (`win32: true`). A `CLAUDE_CODE_TMPDIR`
 * path (which only this computer's own window may name) stays in process, as
 * for `activity:read-full-output` (CAN-8398). When the daemon is unavailable,
 * unadvertised, or refuses a non-proven peer, ephemeral output polling falls
 * back to main's confined in-process poller while recording reachability.
 */

/** Which hosts run background output polling on core-daemon. macOS, Linux and Windows. */
export const DAEMON_ACTIVITY_OUTPUT_POLLING_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

const START_OPERATION = 'core.activity.outputPolling.start';
const STOP_OPERATION = 'core.activity.outputPolling.stop';
const EVENTS_OPERATION = 'core.activity.outputPolling.events';
const LEASE_REQUIRED_MESSAGE =
  'This operation requires a live client lease on this connection.';

let owner = new AbortController();
let eventsClose: (() => void) | null = null;
let eventsPending: Promise<boolean> | null = null;
const activeDaemonSessions = new Map<
  string,
  {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly chatId: string;
  }
>();
const activeDaemonPollerKeys = new Set<string>();

function sessionKeyOf(
  projectId: string,
  worktreeId: string,
  chatId: string,
): string {
  return `${projectId}/${worktreeId}/${chatId}`;
}

function pollerKeyOf(
  projectId: string,
  worktreeId: string,
  chatId: string,
  taskId: string,
): string {
  return `${sessionKeyOf(projectId, worktreeId, chatId)}/${taskId}`;
}

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

/** Reads only local state: a host the table selects. */
export function selectDaemonActivityOutputPolling(): boolean {
  const platform = hostPlatform();
  return (
    platform !== null &&
    DAEMON_ACTIVITY_OUTPUT_POLLING_PLATFORMS[platform] === true
  );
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

async function acquireSession(
  clientInstanceId:
    | 'electron-main:activity-output-polling'
    | 'electron-main:activity-output-polling-events',
  grants: readonly CanopyGrantName[],
): Promise<ElectronDaemonClient> {
  getElectronDaemonHealth().setConsumerEnabled('worktree_activity', true);
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId,
    authorityId,
    interfaceKind: 'desktop',
    grants: [...grants],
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

function forwardOutputEvent(item: CoreActivityOutputPollingEventsItem): void {
  sendToAllWindows(IPC_CHANNELS.activityBgProcessOutput, item);
}

async function ensureOutputPollingEventsStream(): Promise<boolean> {
  if (eventsClose !== null) return true;
  if (eventsPending !== null) return eventsPending;

  const openPromise = (async (): Promise<boolean> => {
    const client = await acquireSession(
      'electron-main:activity-output-polling-events',
      [CORE_ACTIVITY_GRANTS.read],
    );
    if (!client.manifest.has('streams', EVENTS_OPERATION)) {
      return false;
    }
    const handle = await client.openStream(EVENTS_OPERATION, { cursor: null });
    if (owner.signal.aborted || client.signal.aborted) {
      handle.close();
      return false;
    }
    let unsubscribe = (): void => undefined;
    const detach = (): void => {
      if (eventsClose === closeStream) {
        eventsClose = null;
      }
      client.signal.removeEventListener('abort', detach);
      unsubscribe();
      handle.close();
    };
    const closeStream = detach;
    client.signal.addEventListener('abort', detach, { once: true });
    unsubscribe = handle.onFrame((frame) => {
      if (frame.kind === 'item') {
        forwardOutputEvent(frame.item);
        return;
      }
      detach();
    });
    eventsClose = closeStream;
    return true;
  })().finally(() => {
    if (eventsPending === openPromise) {
      eventsPending = null;
    }
  });

  eventsPending = openPromise;
  return openPromise;
}

/**
 * Starts background output polling on core-daemon where selected and
 * available, else runs `inProcess`.
 */
export async function startActivityOutputPollingInDaemon(
  request: ActivityStartOutputPollingRequest,
  checkedPath: string,
  inProcess: () => void,
): Promise<boolean> {
  if (!selectDaemonActivityOutputPolling()) {
    inProcess();
    return false;
  }
  if (getElectronDaemonHealth().isLatched()) {
    inProcess();
    return false;
  }

  try {
    const session = await acquireSession(
      'electron-main:activity-output-polling',
      [CORE_ACTIVITY_GRANTS.write],
    );
    if (
      !session.manifest.has('operations', START_OPERATION) ||
      !session.manifest.has('streams', EVENTS_OPERATION)
    ) {
      inProcess();
      return false;
    }
    const streamReady = await ensureOutputPollingEventsStream();
    if (!streamReady) {
      inProcess();
      return false;
    }
    try {
      await session.instruction(START_OPERATION, {
        projectId: request.projectId,
        worktreeId: request.worktreeId,
        chatId: request.chatId,
        taskId: request.taskId,
        outputFile: checkedPath,
        ...(request.outputFile !== checkedPath
          ? { displayOutputFile: request.outputFile }
          : {}),
      });
    } catch (error) {
      throw session.signal.aborted && !owner.signal.aborted
        ? markUnreachable(error, 'connection_lost')
        : error;
    }
    const sKey = sessionKeyOf(
      request.projectId,
      request.worktreeId,
      request.chatId,
    );
    activeDaemonSessions.set(sKey, {
      projectId: request.projectId,
      worktreeId: request.worktreeId,
      chatId: request.chatId,
    });
    activeDaemonPollerKeys.add(
      pollerKeyOf(
        request.projectId,
        request.worktreeId,
        request.chatId,
        request.taskId,
      ),
    );
    return true;
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('worktree_activity', reason);
      inProcess();
      return false;
    }
    if (isFallbackRefusal(error)) {
      inProcess();
      return false;
    }
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
}

/**
 * Stops a background output poller on core-daemon (when selected and
 * reachable) and also clears any in-process poller for the same key.
 */
export async function stopActivityOutputPollingInDaemon(
  request: ActivityStopOutputPollingRequest,
  inProcess: () => void,
): Promise<boolean> {
  inProcess();
  const key = pollerKeyOf(
    request.projectId,
    request.worktreeId,
    request.chatId,
    request.taskId,
  );
  activeDaemonPollerKeys.delete(key);

  if (!selectDaemonActivityOutputPolling()) {
    return false;
  }
  if (getElectronDaemonHealth().isLatched()) {
    return false;
  }

  try {
    const session = await acquireSession(
      'electron-main:activity-output-polling',
      [CORE_ACTIVITY_GRANTS.write],
    );
    if (!session.manifest.has('operations', STOP_OPERATION)) {
      return false;
    }
    try {
      await session.instruction(STOP_OPERATION, {
        projectId: request.projectId,
        worktreeId: request.worktreeId,
        chatId: request.chatId,
        taskId: request.taskId,
      });
    } catch (error) {
      throw session.signal.aborted && !owner.signal.aborted
        ? markUnreachable(error, 'connection_lost')
        : error;
    }
    return true;
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('worktree_activity', reason);
      return false;
    }
    if (isFallbackRefusal(error)) {
      return false;
    }
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
}

/**
 * Flushes and stops all daemon-hosted pollers for a torn-down chat session.
 */
export async function flushAndStopDaemonOutputPollingForSession(
  sessionKey: string,
): Promise<void> {
  const sessionInfo = activeDaemonSessions.get(sessionKey);
  if (!sessionInfo) return;
  activeDaemonSessions.delete(sessionKey);
  const prefix = `${sessionKey}/`;
  for (const key of Array.from(activeDaemonPollerKeys)) {
    if (key.startsWith(prefix)) activeDaemonPollerKeys.delete(key);
  }
  if (
    !selectDaemonActivityOutputPolling() ||
    getElectronDaemonHealth().isLatched()
  ) {
    return;
  }
  try {
    const session = await acquireSession(
      'electron-main:activity-output-polling',
      [CORE_ACTIVITY_GRANTS.write],
    );
    if (!session.manifest.has('operations', STOP_OPERATION)) return;
    await session.instruction(STOP_OPERATION, {
      projectId: sessionInfo.projectId,
      worktreeId: sessionInfo.worktreeId,
      chatId: sessionInfo.chatId,
      flush: true,
    });
  } catch {
    // Teardown flush is best-effort and never blocks session destruction.
  }
}

/** Stops the daemon events bridge and clears tracked sessions on shutdown. */
export function stopAllDaemonOutputPolling(): void {
  const sessions = Array.from(activeDaemonSessions.values());
  activeDaemonSessions.clear();
  activeDaemonPollerKeys.clear();
  const close = eventsClose;
  eventsClose = null;
  close?.();
  if (
    sessions.length === 0 ||
    !selectDaemonActivityOutputPolling() ||
    getElectronDaemonHealth().isLatched()
  ) {
    return;
  }
  void acquireSession('electron-main:activity-output-polling', [
    CORE_ACTIVITY_GRANTS.write,
  ])
    .then(async (session) => {
      if (!session.manifest.has('operations', STOP_OPERATION)) return;
      await Promise.all(
        sessions.map((info) =>
          session
            .instruction(STOP_OPERATION, {
              projectId: info.projectId,
              worktreeId: info.worktreeId,
              chatId: info.chatId,
            })
            .catch(() => undefined),
        ),
      );
    })
    .catch(() => undefined);
}

/** Test-only reset for the route's stream and abort controller. */
export function resetDaemonActivityOutputPollingForTests(): void {
  const close = eventsClose;
  eventsClose = null;
  eventsPending = null;
  close?.();
  activeDaemonSessions.clear();
  activeDaemonPollerKeys.clear();
  owner.abort();
  owner = new AbortController();
}
