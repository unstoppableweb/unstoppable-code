import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { markIpcOperationPayload } from '@canopy/desktop-shared/ipc/operation-failure';
import {
  WORKER_FILESYSTEM_PATH_PREVIEW_GRANT,
  type CanopyCallerDescriptor,
  type WorkerFilesystemPathPreviewReadParams,
  type WorkerFilesystemPathPreviewReadResult,
} from '@canopy/protocol/canopy-core';
import { getDataDir, isSameDataRoot } from '../lib/paths';
import {
  remoteBridgeIsFullControl,
  resolveRemoteBridgeSender,
} from '../remote-control/host/bridge-window';
import {
  carriedDaemonError,
  carryDaemonError,
  legacyOperationError,
} from './daemon-error-carrier';
import type { DaemonFilesRouteSender } from './daemon-files-route';
import {
  isLocalWindowCaller,
  resolveReadRoutePlatform,
  type ReadRoutePlatform,
} from './daemon-read-route-guard';
import { remoteBridgeOfCaller } from './desktop-ipc-caller';
import { LOCAL_DESKTOP_AUTHORITY_ID } from './desktop-runtime-identity';
import {
  getElectronDaemonCallerLifetime,
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
  isAdmittedAnotherBuildDaemon,
  isElectronW5HandoffPending,
  onElectronDaemonLeaseActive,
  setElectronDaemonFilesConsumerEnabled,
  waitForElectronW5Handoff,
} from './electron-daemon-access';
import type { ElectronDaemonCallerLifetime } from './electron-daemon-caller-lifetime';
import {
  createElectronDaemonRouteSessions,
  type ElectronDaemonRouteSessions,
} from './electron-daemon-connection';
import { getElectronDaemonHealth } from './electron-daemon-health';
import type { ElectronDaemonClient } from './electron-daemon-host';
import { getDaemonOwnerSession } from './electron-daemon-owner';

export const DAEMON_PATH_PREVIEW_PLATFORMS: Readonly<
  Record<ReadRoutePlatform, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

const READ_DEADLINE_MS = 30_000;
const HANDOFF_WAIT_MS = 5_000;

const MAX_ACTIVE_FILES = 3;
const MAX_ACTIVE_READS_PER_SENDER = 2;
const OVERDUE_MS = 2_000;
const FULL_RETRY_MS = 250;
const PLACE_WAIT_MS = 3_000;

export interface DaemonPathPreviewRouteOptions {
  readonly lifetime: ElectronDaemonCallerLifetime;
  readonly isFullControlBridge: (
    sender: DaemonFilesRouteSender,
    controllerDeviceId: string,
  ) => boolean;
  readonly sessions: Pick<
    ElectronDaemonRouteSessions<ElectronDaemonClient>,
    'run'
  >;
}

export interface DaemonPathPreviewRequest {
  readonly caller: CanopyCallerDescriptor;
  readonly sender: DaemonFilesRouteSender;
}

export interface DaemonPathPreviewRoute {
  readPathPreview(
    params: WorkerFilesystemPathPreviewReadParams,
    request: DaemonPathPreviewRequest,
  ): Promise<WorkerFilesystemPathPreviewReadResult>;
  dispose(): void;
}

function unavailable(cause?: unknown): Error {
  const error = carryDaemonError(
    new CanopyOperationError({
      kind: 'unavailable',
      message:
        "Couldn't read files because the background service is unavailable. Try again in a moment.",
      retry: { kind: 'same_request' },
    }),
    cause,
  );
  return markIpcOperationPayload(legacyOperationError(error), {
    ...error.payload,
    code: 'worker.filesystem.daemonUnavailable',
    details: { effects: 'none' },
  });
}

function refused(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'permission_denied',
    message: 'File preview read refused.',
    retry: { kind: 'never' },
  });
}

function closed(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'cancelled',
    message: 'The requesting window closed or reloaded.',
    retry: { kind: 'never' },
  });
}

interface ReadEnd {
  readonly signal: AbortSignal;
  readonly refusal: () => Error;
}

function untilEnded<T>(promise: Promise<T>, end: ReadEnd): Promise<T> {
  return new Promise<T>((settle, reject) => {
    const onAbort = (): void => reject(end.refusal());
    if (end.signal.aborted) onAbort();
    else end.signal.addEventListener('abort', onAbort, { once: true });
    void promise.then(settle, reject).finally(() => {
      end.signal.removeEventListener('abort', onAbort);
    });
  });
}

function timeLimit(ms: number): {
  readonly signal: AbortSignal;
  readonly clear: () => void;
} {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  timer.unref?.();
  return { signal: controller.signal, clear: () => clearTimeout(timer) };
}

function pause(ms: number, end: ReadEnd): Promise<void> {
  return untilEnded(
    new Promise<void>((resolve) => {
      setTimeout(resolve, ms);
    }),
    end,
  );
}

interface PlaceWait {
  readonly leftMs: () => number;
}

function createPlaceWaits(): {
  readonly begin: () => PlaceWait;
  readonly noteAnswer: () => void;
} {
  let answeredAt = Number.NEGATIVE_INFINITY;
  return {
    begin: () => {
      const beganAt = performance.now();
      return {
        leftMs: () =>
          Math.max(beganAt, answeredAt) + PLACE_WAIT_MS - performance.now(),
      };
    },
    noteAnswer: () => {
      answeredAt = performance.now();
    },
  };
}

async function untilHandoffSettles(end: ReadEnd): Promise<void> {
  if (!isElectronW5HandoffPending() || getElectronDaemonHealth().isLatched())
    return;
  const wait = timeLimit(HANDOFF_WAIT_MS);
  try {
    await waitForElectronW5Handoff(AbortSignal.any([end.signal, wait.signal]));
  } finally {
    wait.clear();
  }
}

interface Turn {
  readonly senderId: number;
  readonly file: string;
  readonly start: () => void;
  overdue: boolean;
}

function createTurns(): <T>(
  of: { readonly senderId: number; readonly file: string },
  end: ReadEnd,
  wait: PlaceWait,
  task: (sent: () => void) => Promise<T>,
) => Promise<T> {
  const taken = new Set<Turn>();
  const waiting = new Set<Turn>();
  const mayStart = ({ senderId, file }: Turn): boolean => {
    const files = new Set([file]);
    let own = 0;
    for (const turn of taken) {
      files.add(turn.file);
      if (turn.senderId === senderId && !turn.overdue) own += 1;
    }
    return files.size <= MAX_ACTIVE_FILES && own < MAX_ACTIVE_READS_PER_SENDER;
  };
  const startNext = (): void => {
    for (;;) {
      const next = Array.from(waiting).find(mayStart);
      if (next === undefined) return;
      waiting.delete(next);
      taken.add(next);
      next.start();
      for (const turn of Array.from(waiting))
        if (turn.senderId === next.senderId) {
          waiting.delete(turn);
          waiting.add(turn);
        }
    }
  };
  return async ({ senderId, file }, end, wait, task) => {
    const { signal } = end;
    if (signal.aborted) throw end.refusal();
    const turn = await new Promise<Turn>((start, reject) => {
      let limit: ReturnType<typeof setTimeout> | undefined;
      const stopWaiting = (): void => {
        clearTimeout(limit);
        signal.removeEventListener('abort', leave);
      };
      const place: Turn = {
        senderId,
        file,
        start: () => {
          stopWaiting();
          start(place);
        },
        overdue: false,
      };
      const leave = (): void => {
        stopWaiting();
        waiting.delete(place);
        reject(signal.aborted ? end.refusal() : unavailable());
      };
      const leaveWhenStuck = (): void => {
        const leftMs = wait.leftMs();
        if (leftMs <= 0) leave();
        else limit = setTimeout(leaveWhenStuck, Math.ceil(leftMs));
      };
      signal.addEventListener('abort', leave, { once: true });
      waiting.add(place);
      startNext();
      if (waiting.has(place)) leaveWhenStuck();
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await task(() => {
        timer ??= setTimeout(() => {
          turn.overdue = true;
          startNext();
        }, OVERDUE_MS);
        timer.unref?.();
      });
    } finally {
      clearTimeout(timer);
      taken.delete(turn);
      startNext();
    }
  };
}

export function createDaemonPathPreviewSessions(): ElectronDaemonRouteSessions<ElectronDaemonClient> {
  return createElectronDaemonRouteSessions<ElectronDaemonClient>({
    operations: ['worker.filesystem.pathPreview.read'],
    clientInstanceId: 'electron-main:file-preview',
    grants: [WORKER_FILESYSTEM_PATH_PREVIEW_GRANT],
    rpcTimeoutMs: READ_DEADLINE_MS,
    selected: () => true,
    unavailable,
    notOffered: unavailable,
    connections: getElectronDaemonConnections,
    filesContext: getElectronDaemonFilesContext,
    sameDataRoot: (root) => isSameDataRoot(root, getDataDir()),
    health: {
      isLatched: () =>
        getElectronDaemonHealth().isLatched() || isElectronW5HandoffPending(),
      enableConsumer: () => setElectronDaemonFilesConsumerEnabled(true),
      noteFallback: (reason) =>
        getElectronDaemonHealth().noteFallback('files_reads', reason),
    },
    onLeaseActive: onElectronDaemonLeaseActive,
    adoptOwner: () => getDaemonOwnerSession({ reprobe: true }),
    isAnotherBuild: isAdmittedAnotherBuildDaemon,
  });
}

export function createDaemonPathPreviewRoute(
  options: DaemonPathPreviewRouteOptions,
): DaemonPathPreviewRoute {
  const platform = resolveReadRoutePlatform();
  const route = new AbortController();
  const inTurn = createTurns();
  const placeWaits = createPlaceWaits();

  const admits = ({ caller, sender }: DaemonPathPreviewRequest): boolean => {
    if (isLocalWindowCaller(caller, sender.id)) return true;
    const bridge = remoteBridgeOfCaller(caller);
    return (
      bridge !== null &&
      bridge.bridgeId === sender.id &&
      caller.interfaceKind === 'desktop' &&
      caller.authorityId === LOCAL_DESKTOP_AUTHORITY_ID &&
      options.isFullControlBridge(sender, bridge.controllerDeviceId)
    );
  };

  const send = (
    params: WorkerFilesystemPathPreviewReadParams,
    end: ReadEnd,
    sent: () => void,
  ): Promise<WorkerFilesystemPathPreviewReadResult> =>
    untilEnded(
      options.sessions.run(
        'worker.filesystem.pathPreview.read',
        (client, call): Promise<WorkerFilesystemPathPreviewReadResult> => {
          if (end.signal.aborted) return Promise.reject(end.refusal());
          sent();
          return client.query('worker.filesystem.pathPreview.read', params, {
            ...call,
            signal: AbortSignal.any([call.signal, end.signal]),
          });
        },
      ),
      end,
    );

  const isIdleAgain = async (
    error: unknown,
    signal: AbortSignal,
  ): Promise<boolean> => {
    const refusal = carriedDaemonError(error);
    return (
      refusal !== undefined &&
      (await getElectronDaemonConnections().idle?.(refusal, signal)) === true
    );
  };

  const read = async (
    params: WorkerFilesystemPathPreviewReadParams,
    end: ReadEnd,
    wait: PlaceWait,
    sent: () => void,
  ): Promise<WorkerFilesystemPathPreviewReadResult> => {
    for (;;) {
      try {
        const result = await send(params, end, sent);
        placeWaits.noteAnswer();
        return result;
      } catch (error) {
        if (!end.signal.aborted && (await isIdleAgain(error, end.signal)))
          continue;
        if (end.signal.aborted) throw end.refusal();
        if (!(error instanceof CanopyOperationError)) throw error;
        if (error.payload.retry.kind === 'same_request') {
          const leftMs = wait.leftMs();
          if (error.payload.kind !== 'resource_exhausted' || leftMs <= 0)
            throw unavailable(error.runtimeCause);
          await pause(Math.min(FULL_RETRY_MS, Math.ceil(leftMs)), end);
          continue;
        }
        throw carryDaemonError(error, error.runtimeCause);
      }
    }
  };

  return {
    async readPathPreview(params, request) {
      if (!admits(request)) throw refused();
      if (platform === null || !DAEMON_PATH_PREVIEW_PLATFORMS[platform])
        throw unavailable();
      const owner = options.lifetime.ownerFor(request.sender);
      const closing = AbortSignal.any([owner, route.signal]);
      const deadline = timeLimit(READ_DEADLINE_MS);
      const end: ReadEnd = {
        signal: AbortSignal.any([closing, deadline.signal]),
        refusal: () => (closing.aborted ? closed() : unavailable()),
      };
      try {
        await untilHandoffSettles(end);
        const wait = placeWaits.begin();
        return await inTurn(
          {
            senderId: request.sender.id,
            file: JSON.stringify([params.path, params.videoFrame === true]),
          },
          end,
          wait,
          (sent) => read(params, end, wait, sent),
        );
      } finally {
        deadline.clear();
      }
    },
    dispose(): void {
      route.abort();
    },
  };
}

let singleton: DaemonPathPreviewRoute | undefined;

export function getDesktopDaemonPathPreviewRoute(): DaemonPathPreviewRoute {
  if (singleton) return singleton;
  setElectronDaemonFilesConsumerEnabled(true);
  singleton = createDaemonPathPreviewRoute({
    lifetime: getElectronDaemonCallerLifetime(),
    isFullControlBridge: (sender, deviceId) =>
      resolveRemoteBridgeSender(sender) === deviceId &&
      remoteBridgeIsFullControl(sender),
    sessions: createDaemonPathPreviewSessions(),
  });
  return singleton;
}

export function disposeDesktopDaemonPathPreviewRoute(): void {
  singleton?.dispose();
  singleton = undefined;
}

export function readPathPreviewOnDaemon(
  params: WorkerFilesystemPathPreviewReadParams,
  request: DaemonPathPreviewRequest,
): Promise<WorkerFilesystemPathPreviewReadResult> {
  return getDesktopDaemonPathPreviewRoute().readPathPreview(params, request);
}
