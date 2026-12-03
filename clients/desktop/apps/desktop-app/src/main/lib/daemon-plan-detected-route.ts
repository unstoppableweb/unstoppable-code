import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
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
 * detected-plans file under the same data root. A host that isn't selected,
 * a daemon latched or found unreachable (its host setup included), a
 * session that closes under the read, or a read refused for a lapsed lease,
 * reads in process. Any other refusal is the answer.
 */

/** Which hosts read detected plans from the daemon. Windows stays in process. */
export const DAEMON_PLAN_DETECTED_READ_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: false,
};

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

/** Reads only local state: a selected host and the daemon not latched unreachable. */
export function selectDaemonPlanDetectedRead(): boolean {
  const platform = hostPlatform();
  return (
    platform !== null &&
    DAEMON_PLAN_DETECTED_READ_PLATFORMS[platform] === true &&
    !getElectronDaemonHealth().isLatched()
  );
}

const owner = new AbortController();

async function listOnSession(scope: {
  projectId: string;
  worktreeId: string;
}): Promise<DetectedPlanEntry[]> {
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
  const session = (
    await getElectronDaemonConnections().get(caller, owner.signal)
  ).client;
  try {
    const { detected } = await session.query('core.plan.detected.list', {
      scope,
    });
    return detected.filter(isDetectedPlanEntry);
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

/** A scope's detected plans: the daemon's answer on a selected host, else the in-process read. */
export async function readDetectedPlansInDaemon(
  projectId: string,
  worktreeId: string,
): Promise<DetectedPlanEntry[]> {
  if (!selectDaemonPlanDetectedRead())
    return readDetectedPlans(projectId, worktreeId);
  try {
    return await listOnSession({ projectId, worktreeId });
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('plan_reads', reason);
      return readDetectedPlans(projectId, worktreeId);
    }
    // The list never answers not_found, so one means the session's lease
    // was gone when the daemon took the read.
    if (isNotFound(error)) return readDetectedPlans(projectId, worktreeId);
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
}
