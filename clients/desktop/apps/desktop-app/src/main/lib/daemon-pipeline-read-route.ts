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

/**
 * Electron main's pipeline execution reads on the daemon (CAN-7874). On a
 * selected host main asks the daemon on its own read session. The daemon
 * reads runs under its own data root, which nothing on this path proves is
 * main's, so a run it doesn't know is read in process: a run main started
 * never goes missing. An unreachable daemon, or a session that closes under
 * the read, reads in process too; any other refusal is the answer. Each read
 * is counted in the `route` work counters, where it ran. A window's read
 * (given its signal, CAN-9913) throws `unavailable` on an outage instead.
 */

/** Which hosts read pipeline executions from the daemon. macOS, Linux and Windows. */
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

/** Reads only local state: a selected host and the daemon not latched unreachable. */
export function selectDaemonPipelineRead(): boolean {
  const platform = hostPlatform();
  return (
    platform !== null &&
    DAEMON_PIPELINE_READ_PLATFORMS[platform] === true &&
    !getElectronDaemonHealth().isLatched()
  );
}

const owner = new AbortController();

/** Main's own pipeline read session with the daemon, under its verified authority. */
async function client(): Promise<ElectronDaemonClient> {
  getElectronDaemonHealth().setConsumerEnabled('pipelines', true);
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch (error) {
    // Without a trusted host no daemon can start.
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

/**
 * How long a window waits on the daemon, session and read together (CAN-9913):
 * inside the renderer relay's 30 s deadline, so a stalled setup or a read hung
 * on an open session answers the window's keyed outage, not the relay's
 * `deadline_exceeded`. Request-local: shared daemon health is left to the
 * connection, so other callers still wait for its own setup budget.
 */
export const WINDOW_DAEMON_WAIT_MS = 20_000;

class WindowWaitExpired extends Error {}

/**
 * A daemon read. A window's carries its request-local signal and its wait's
 * deadline as `_meta.deadlineAt` (CAN-9913): the daemon's dispatcher ends the
 * read there and frees its slot, since a pipeline read sends no cancel frame.
 */
type PipelineDaemonRead<T> = (
  session: ElectronDaemonClient,
  options?: { signal: AbortSignal; metadata: { deadlineAt: string } },
) => Promise<T>;

/** A read on a fresh session; one the session dropped under reads as unreachable. */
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

/**
 * A window's read on the daemon under its own signal, which follows the
 * window's and aborts once the wait runs out: `WindowWaitExpired` then, the
 * expired query ended by the daemon at its deadline, or never sent when the
 * shared setup finishes after the wait. The setup itself runs on for other callers.
 */
async function windowRead<T>(
  read: PipelineDaemonRead<T>,
  windowSignal: AbortSignal,
  callerDeadlineAt?: string,
): Promise<T> {
  const leg = new AbortController();
  // The daemon ends the read at the wait, or at the caller's earlier deadline.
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

/**
 * The control plane's code-free refusal of a read whose lease rebound to
 * another connection (control-plane.ts LEASE_FENCED.moved).
 */
export const LEASE_MOVED_MESSAGE =
  'The client lease moved to another connection.';

/**
 * A window's outage (CAN-9913): any not_found but a run miss (a lapsed lease
 * is code-free), any unavailable (a shutting-down daemon's is code-free), the
 * daemon's workflow host lost, or an attach the startup handoff refused
 * (`peer_held`, `version_skew`) and left untagged. A `cancelled` the window
 * didn't ask for is an interruption on the daemon's side, such as its
 * shutdown aborting the read in flight, and so is a `deadline_exceeded` at the
 * window's wait; a read is safe to retry. So is a
 * lease that moved to another connection under the read.
 */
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

/** A window's read on a daemon outage; nothing reads in process (CAN-9913). */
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

/** One pipeline execution read: the daemon's answer on a selected host, else `inProcess`. */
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
    // A run the daemon doesn't know may be one main started.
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

/** Newest first, then by execution id, both descending: each host's page order. */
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

/**
 * One list page over both hosts' pages, read with the same params and
 * cursor: newest first, a run both hold listed once as the daemon
 * holds it, and a cursor at the last run returned, which either host
 * resumes after. It is null only when neither host has more.
 */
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

/**
 * The execution list on a selected host: the daemon's page merged with
 * Electron main's. Each host lists only the runs it holds, so
 * neither page stands alone. A host that isn't selected, an unreachable
 * daemon, a dropped session or a lapsed lease lists in process; any other
 * refusal is the answer, never one host's page.
 * A window's list fails closed instead; main's page waits for the daemon's.
 */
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
  // Settled here too, so a refused daemon read never leaves it unhandled.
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
    // The list never answers not_found, so one is the session's lapsed lease.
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

/**
 * The pipeline execution read daemon route gateway returned by the Lane 7
 * seam (CAN-9913). Callers that resolve the gateway through
 * `getDaemonDomainRoute(DAEMON_DOMAIN_IDS.pipelineReads)` get the same
 * per-module read helpers without taking a dynamic import on eligible hosts.
 */
export interface PipelineReadDaemonRoute {
  readPipelineExecutionInDaemon: typeof readPipelineExecutionInDaemon;
  listPipelineExecutionsInDaemon: typeof listPipelineExecutionsInDaemon;
}

/**
 * Returns the pipeline execution read daemon route gateway when this platform
 * routes pipeline execution reads through the daemon, or `null` on ineligible
 * platforms (CAN-9913).
 */
export function createPipelineReadDaemonRoute(): PipelineReadDaemonRoute | null {
  const platform = hostPlatform();
  if (platform === null || DAEMON_PIPELINE_READ_PLATFORMS[platform] !== true)
    return null;
  return {
    readPipelineExecutionInDaemon,
    listPipelineExecutionsInDaemon,
  };
}
