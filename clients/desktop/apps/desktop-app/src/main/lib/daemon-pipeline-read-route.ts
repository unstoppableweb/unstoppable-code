import { CanopyClientError } from '@canopy/core-client';
import { canopyDaemonRefusal } from '@canopy/core-client/node';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { type PlatformOperatingSystem } from '@canopy/core-runtime';
import { encodePipelineListCursor } from '@canopy/core-runtime/node/pipeline';
import {
  recordPipelineReadRoute,
  type PipelineReadRouteOperation,
} from '@canopy/desktop-shared/node/work-counters';
import {
  WORKER_PIPELINE_GRANTS,
  type CanopyCallerDescriptor,
  type WorkerPipelineExecutionListResult,
  type WorkerPipelineExecutionView,
} from '@canopy/protocol/canopy-core';
import {
  daemonUnreachableReason,
  markUnreachable,
} from '../canopy-runtime/electron-daemon-connection';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';

export const DAEMON_PIPELINE_READ_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

export function selectDaemonPipelineRead(): boolean {
  const platform = hostPlatform();
  return (
    platform !== null &&
    DAEMON_PIPELINE_READ_PLATFORMS[platform] === true &&
    !getElectronDaemonHealth().isLatched()
  );
}

const owner = new AbortController();

async function client(): Promise<ElectronDaemonClient> {
  getElectronDaemonHealth().setConsumerEnabled('pipelines', true);
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:pipeline-reads',
    authorityId,
    interfaceKind: 'desktop',
    grants: [WORKER_PIPELINE_GRANTS.read],
  };
  return (await getElectronDaemonConnections().get(caller, owner.signal))
    .client;
}

export const WINDOW_DAEMON_WAIT_MS = 20_000;

class WindowWaitExpired extends Error {}

type PipelineDaemonRead<T> = (
  session: ElectronDaemonClient,
  options?: { signal: AbortSignal; metadata: { deadlineAt: string } },
) => Promise<T>;

async function onSession<T>(
  read: (session: ElectronDaemonClient) => Promise<T>,
): Promise<T> {
  const session = await client();
  try {
    return await read(session);
  } catch (error) {
    throw session.signal.aborted && !owner.signal.aborted
      ? markUnreachable(error, 'connection_lost')
      : error;
  }
}

async function windowRead<T>(
  read: PipelineDaemonRead<T>,
  windowSignal: AbortSignal,
  callerDeadlineAt?: string,
): Promise<T> {
  const leg = new AbortController();
  const callerEnds =
    callerDeadlineAt === undefined ? Number.NaN : Date.parse(callerDeadlineAt);
  const waitEnds = Date.now() + WINDOW_DAEMON_WAIT_MS;
  const deadlineAt = new Date(
    Number.isFinite(callerEnds) ? Math.min(callerEnds, waitEnds) : waitEnds,
  ).toISOString();
  const follow = (): void => leg.abort(windowSignal.reason);
  if (windowSignal.aborted) follow();
  else windowSignal.addEventListener('abort', follow, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new WindowWaitExpired());
      leg.abort();
    }, WINDOW_DAEMON_WAIT_MS);
  });
  try {
    return await Promise.race([
      onSession((session) =>
        leg.signal.aborted && !windowSignal.aborted
          ? Promise.reject(new WindowWaitExpired())
          : read(session, { signal: leg.signal, metadata: { deadlineAt } }),
      ),
      expired,
    ]);
  } finally {
    clearTimeout(timer);
    windowSignal.removeEventListener('abort', follow);
  }
}

function isNotFound(error: unknown): boolean {
  const payload =
    error instanceof CanopyClientError || error instanceof CanopyOperationError
      ? error.payload
      : undefined;
  return payload?.kind === 'not_found';
}

export const LEASE_MOVED_MESSAGE =
  'The client lease moved to another connection.';

function isWindowOutage(error: unknown, windowSignal: AbortSignal): boolean {
  const payload =
    error instanceof CanopyClientError || error instanceof CanopyOperationError
      ? error.payload
      : undefined;
  if (payload?.kind === 'not_found')
    return payload.code !== 'worker.pipeline.executionNotFound';
  return (
    payload?.kind === 'unavailable' ||
    ((payload?.kind === 'cancelled' || payload?.kind === 'deadline_exceeded') &&
      !windowSignal.aborted) ||
    (payload?.kind === 'failed_precondition' &&
      payload.code === undefined &&
      payload.message === LEASE_MOVED_MESSAGE) ||
    payload?.code === 'worker.pipeline.hostLost' ||
    canopyDaemonRefusal(error) !== null
  );
}

function failClosedRead(
  operation: PipelineReadRouteOperation,
): CanopyOperationError {
  recordPipelineReadRoute(operation, 'daemon.refused');
  return new CanopyOperationError({
    kind: 'unavailable',
    code: 'worker.pipeline.hostUnavailable',
    message: 'The background service is unavailable. Try again.',
    retry: { kind: 'same_request' },
  });
}

export async function readPipelineExecutionInDaemon<T>(
  operation: PipelineReadRouteOperation,
  read: PipelineDaemonRead<T>,
  inProcess: () => Promise<T>,
  windowSignal?: AbortSignal,
  callerDeadlineAt?: string,
): Promise<T> {
  if (!selectDaemonPipelineRead()) {
    if (windowSignal && createPipelineReadDaemonRoute() !== null)
      throw failClosedRead(operation);
    recordPipelineReadRoute(operation, 'direct');
    return inProcess();
  }
  let answer: T;
  try {
    answer = await (windowSignal
      ? windowRead(read, windowSignal, callerDeadlineAt)
      : onSession(read));
  } catch (error) {
    if (error instanceof WindowWaitExpired) throw failClosedRead(operation);
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('pipelines', reason);
      if (windowSignal) throw failClosedRead(operation);
      recordPipelineReadRoute(operation, 'daemon.fallback');
      return inProcess();
    }
    if (windowSignal && isWindowOutage(error, windowSignal))
      throw failClosedRead(operation);
    if (isNotFound(error)) {
      recordPipelineReadRoute(operation, 'daemon.fallback');
      return inProcess();
    }
    recordPipelineReadRoute(operation, 'daemon.refused');
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
  recordPipelineReadRoute(operation, 'daemon.served');
  return answer;
}

function listOrder(
  left: WorkerPipelineExecutionView,
  right: WorkerPipelineExecutionView,
): number {
  const time =
    Date.parse(right.execution.startedAt) -
    Date.parse(left.execution.startedAt);
  if (time !== 0) return time;
  const [a, b] = [left.execution.executionId, right.execution.executionId];
  return a === b ? 0 : a > b ? -1 : 1;
}

export function mergePipelineExecutionPages(
  daemon: WorkerPipelineExecutionListResult,
  inProcess: WorkerPipelineExecutionListResult,
  limit: number,
): WorkerPipelineExecutionListResult {
  const byId = new Map<string, WorkerPipelineExecutionView>();
  for (const view of [...inProcess.executions, ...daemon.executions])
    byId.set(view.execution.executionId, view);
  const merged = [...byId.values()].sort(listOrder);
  const executions = merged.slice(0, limit);
  const last = executions[executions.length - 1];
  const more =
    merged.length > limit ||
    daemon.nextCursor !== null ||
    inProcess.nextCursor !== null;
  return {
    executions,
    nextCursor:
      more && last
        ? encodePipelineListCursor({
            startedAt: last.execution.startedAt,
            executionId: last.execution.executionId,
          })
        : null,
  };
}

export async function listPipelineExecutionsInDaemon(
  limit: number,
  read: PipelineDaemonRead<WorkerPipelineExecutionListResult>,
  inProcess: () => Promise<WorkerPipelineExecutionListResult>,
  windowSignal?: AbortSignal,
  callerDeadlineAt?: string,
): Promise<WorkerPipelineExecutionListResult> {
  if (!selectDaemonPipelineRead()) {
    if (windowSignal && createPipelineReadDaemonRoute() !== null)
      throw failClosedRead('list');
    recordPipelineReadRoute('list', 'direct');
    return inProcess();
  }
  const local = windowSignal ? null : inProcess();
  void local?.catch(() => undefined);
  let daemon: WorkerPipelineExecutionListResult;
  try {
    daemon = await (windowSignal
      ? windowRead(read, windowSignal, callerDeadlineAt)
      : onSession(read));
  } catch (error) {
    if (error instanceof WindowWaitExpired) throw failClosedRead('list');
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('pipelines', reason);
      if (windowSignal) throw failClosedRead('list');
      recordPipelineReadRoute('list', 'daemon.fallback');
      return local ?? inProcess();
    }
    if (
      windowSignal &&
      (isNotFound(error) || isWindowOutage(error, windowSignal))
    )
      throw failClosedRead('list');
    if (isNotFound(error)) {
      recordPipelineReadRoute('list', 'daemon.fallback');
      return local ?? inProcess();
    }
    recordPipelineReadRoute('list', 'daemon.refused');
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
  const mine = await (local ?? inProcess());
  const page = mergePipelineExecutionPages(daemon, mine, limit);
  recordPipelineReadRoute('list', 'daemon.served');
  return page;
}

export interface PipelineReadDaemonRoute {
  readPipelineExecutionInDaemon: typeof readPipelineExecutionInDaemon;
  listPipelineExecutionsInDaemon: typeof listPipelineExecutionsInDaemon;
}

export function createPipelineReadDaemonRoute(): PipelineReadDaemonRoute | null {
  const platform = hostPlatform();
  if (platform === null || DAEMON_PIPELINE_READ_PLATFORMS[platform] !== true)
    return null;
  return {
    readPipelineExecutionInDaemon,
    listPipelineExecutionsInDaemon,
  };
}
