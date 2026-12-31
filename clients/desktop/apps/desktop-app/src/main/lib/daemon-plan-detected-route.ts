import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { type PlatformOperatingSystem } from '@canopy/core-runtime';
import { isDetectedPlanEntry } from '@canopy/core-runtime/node/plans';
import type { DetectedPlanEntry } from '@canopy/desktop-shared/types';
import {
  PLAN_GRANTS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import {
  daemonUnreachableReason,
  markUnreachable,
} from '../canopy-runtime/electron-daemon-connection';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import { readDetectedPlans } from './detected-plan-persistence';

/**
 * Electron main's detected-plan list on the daemon. On a selected host main
 * asks the daemon on its own plan read session; the daemon reads the same
 * detected-plans file under the same data root. A host that isn't selected
 * reads in process. A daemon latched or found unreachable (its host setup
 * included), a session that closes under the read, or a read refused for a
 * lapsed lease on the session and again on a fresh one fails closed as
 * `unavailable` and reads nothing in process (CAN-9913 PR 7.9o). Any other
 * refusal is the answer.
 */

/** Which hosts read detected plans from the daemon. macOS, Linux and Windows. */
export const DAEMON_PLAN_DETECTED_READ_PLATFORMS: Readonly<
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

/** Reads only local state: a selected host. */
export function selectDaemonPlanDetectedRead(): boolean {
  const platform = hostPlatform();
  return (
    platform !== null && DAEMON_PLAN_DETECTED_READ_PLATFORMS[platform] === true
  );
}

/** A selected read the daemon can't serve now; nothing runs in process. */
function detectedPlanReadUnavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message:
      "The app's background service is unavailable. Try again in a moment.",
    retry: { kind: 'same_request' },
  });
}

const owner = new AbortController();

type PlanReadSession = Awaited<
  ReturnType<ReturnType<typeof getElectronDaemonConnections>['get']>
>;

async function openSession(): Promise<PlanReadSession> {
  getElectronDaemonHealth().setConsumerEnabled('plan_reads', true);
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch (error) {
    // Without a trusted host no daemon can start.
    throw markUnreachable(error, 'host_unavailable');
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:plan-detected-reads',
    authorityId,
    interfaceKind: 'desktop',
    grants: [PLAN_GRANTS.read],
  };
  return getElectronDaemonConnections().get(caller, owner.signal);
}

type PlanReadClient = PlanReadSession['client'];

async function listOn(
  session: PlanReadClient,
  scope: { projectId: string; worktreeId: string },
  signal: AbortSignal | undefined,
): Promise<DetectedPlanEntry[]> {
  try {
    // The caller's signal reaches the client, which drops the pending
    // request once it aborts instead of holding it until a reply.
    const { detected } = await (signal === undefined
      ? session.query('core.plan.detected.list', { scope })
      : session.query('core.plan.detected.list', { scope }, { signal }));
    return detected.filter(isDetectedPlanEntry);
  } catch (error) {
    throw session.signal.aborted && !owner.signal.aborted
      ? markUnreachable(error, 'connection_lost')
      : error;
  }
}

/**
 * The lapsed sessions being recovered, keyed by the client each reader took
 * from its session before any read, to the fresh session its readers retry
 * on. One recovery per lapsed session: a read refused for the lapsed lease,
 * or one cut off by that recovery closing the shared session, awaits the same
 * fresh session instead of closing a second one under its peers. A closed
 * session's getters throw, so nothing here reads them once one may be closed.
 */
const recoveries = new WeakMap<object, Promise<PlanReadSession>>();

function recover(
  lapsedClient: PlanReadClient,
  lapsed: PlanReadSession,
): Promise<PlanReadSession> {
  let fresh = recoveries.get(lapsedClient);
  if (fresh === undefined) {
    // Closed first, so the next get opens a session with a new lease. Keyed
    // by the client taken before the close, never read off the closed session.
    fresh = lapsed
      .close()
      .catch(() => undefined)
      .then(openSession);
    recoveries.set(lapsedClient, fresh);
  }
  return fresh;
}

/**
 * The list on the plan read session. A read refused for a lapsed lease is
 * taken once more on a fresh session: the old one only re-leases at its next
 * renewal, and a caller that got `unavailable` here may never ask again, so
 * the plans would stay missing after the daemon recovered (CAN-9913 PR 7.9o).
 * A read still in flight on that session when the recovery closes it takes
 * the same one retry. The client is taken once, before the read, because a
 * peer's recovery may close the session under it. The retry runs on the
 * daemon only; a second failure is the answer.
 */
async function listOnSession(
  scope: { projectId: string; worktreeId: string },
  signal: AbortSignal | undefined,
): Promise<DetectedPlanEntry[]> {
  signal?.throwIfAborted();
  const opened = await openSession();
  signal?.throwIfAborted();
  const client = opened.client;
  try {
    return await listOn(client, scope, signal);
  } catch (error) {
    // A read its caller gave up on takes no retry and recovers nothing.
    if (signal?.aborted) throw error;
    const recovering = recoveries.has(client) && !owner.signal.aborted;
    if (!isNotFound(error) && !recovering) throw error;
  }
  const fresh = await recover(client, opened);
  signal?.throwIfAborted();
  return listOn(fresh.client, scope, signal);
}

function isNotFound(error: unknown): boolean {
  const payload =
    error instanceof CanopyClientError || error instanceof CanopyOperationError
      ? error.payload
      : undefined;
  return payload?.kind === 'not_found';
}

/**
 * A scope's detected plans: the daemon's answer on a selected host, else the
 * in-process read. A selected host the daemon can't serve fails closed.
 * Once `signal` aborts, the daemon request still pending is dropped and the
 * read refuses (CAN-9910).
 */
export async function readDetectedPlansInDaemon(
  projectId: string,
  worktreeId: string,
  signal?: AbortSignal,
): Promise<DetectedPlanEntry[]> {
  if (!selectDaemonPlanDetectedRead())
    return readDetectedPlans(projectId, worktreeId);
  if (getElectronDaemonHealth().isLatched())
    throw detectedPlanReadUnavailable();
  try {
    return await listOnSession({ projectId, worktreeId }, signal);
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('plan_reads', reason);
      throw detectedPlanReadUnavailable();
    }
    // The list never answers not_found, so one means the session's lease
    // was gone when the daemon took the read, on the fresh session too: the
    // same request can be retried.
    if (isNotFound(error)) throw detectedPlanReadUnavailable();
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
}
