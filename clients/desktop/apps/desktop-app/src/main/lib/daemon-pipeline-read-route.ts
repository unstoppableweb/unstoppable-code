import { CanopyClientError } from '@canopy/core-client';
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
 * is counted in the `route` work counters, where it ran.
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

function isNotFound(error: unknown): boolean {
  const payload =
    error instanceof CanopyClientError || error instanceof CanopyOperationError
      ? error.payload
      : undefined;
  return payload?.kind === 'not_found';
}

/** One pipeline execution read: the daemon's answer on a selected host, else `inProcess`. */
export async function readPipelineExecutionInDaemon<T>(
  operation: PipelineReadRouteOperation,
  read: (session: ElectronDaemonClient) => Promise<T>,
  inProcess: () => Promise<T>,
): Promise<T> {
  if (!selectDaemonPipelineRead()) {
    recordPipelineReadRoute(operation, 'direct');
    return inProcess();
  }
  let answer: T;
  try {
    answer = await onSession(read);
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('pipelines', reason);
      recordPipelineReadRoute(operation, 'daemon.fallback');
      return inProcess();
    }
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
 */
export async function listPipelineExecutionsInDaemon(
  limit: number,
  read: (
    session: ElectronDaemonClient,
  ) => Promise<WorkerPipelineExecutionListResult>,
  inProcess: () => Promise<WorkerPipelineExecutionListResult>,
): Promise<WorkerPipelineExecutionListResult> {
  if (!selectDaemonPipelineRead()) {
    recordPipelineReadRoute('list', 'direct');
    return inProcess();
  }
  const local = inProcess();
  // Settled here too, so a refused daemon read never leaves it unhandled.
  void local.catch(() => undefined);
  let daemon: WorkerPipelineExecutionListResult;
  try {
    daemon = await onSession(read);
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('pipelines', reason);
      recordPipelineReadRoute('list', 'daemon.fallback');
      return local;
    }
    // The list never answers not_found, so one is the session's lapsed lease.
    if (isNotFound(error)) {
      recordPipelineReadRoute('list', 'daemon.fallback');
      return local;
    }
    recordPipelineReadRoute('list', 'daemon.refused');
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
  const page = mergePipelineExecutionPages(daemon, await local, limit);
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
