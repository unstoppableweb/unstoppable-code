import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  MEMORY_GRANTS,
  type CanopyCallerDescriptor,
  type MemorySnapshotListResult,
  type MemoryTarget,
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
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';

/**
 * Electron main's memory snapshot list on the daemon (CAN-9056). On a
 * selected host main asks the daemon on its own memory read session; the
 * daemon reads the same device-local folder under the same data root and
 * computes the same revision. The caller decides which reads come here: main's
 * own windows, for memory stored on this device. A host that isn't selected,
 * a daemon latched or found unreachable (its host setup included), a session
 * that closes under the read, and a read refused for a lapsed lease or by a
 * daemon that doesn't serve it read in process. Any other refusal is the
 * answer.
 */

/** Which hosts read memory snapshots from the daemon. Windows stays in process. */
export const DAEMON_MEMORY_MAINTENANCE_READ_PLATFORMS: Readonly<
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

/** Reads only local state: a selected host and the daemon not latched. */
function selectDaemonMemoryMaintenanceRead(): boolean {
  const platform = hostPlatform();
  return (
    platform !== null &&
    DAEMON_MEMORY_MAINTENANCE_READ_PLATFORMS[platform] === true &&
    !getElectronDaemonHealth().isLatched()
  );
}

const owner = new AbortController();

async function onSession<T>(
  read: (session: ElectronDaemonClient) => Promise<T>,
): Promise<T> {
  getElectronDaemonHealth().setConsumerEnabled('memory_reads', true);
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch (error) {
    // Without a trusted host no daemon can start.
    throw markUnreachable(error, 'host_unavailable');
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:memory-reads',
    authorityId,
    interfaceKind: 'desktop',
    grants: [MEMORY_GRANTS.read],
  };
  const session = (
    await getElectronDaemonConnections().get(caller, owner.signal)
  ).client;
  try {
    return await read(session);
  } catch (error) {
    throw session.signal.aborted && !owner.signal.aborted
      ? markUnreachable(error, 'connection_lost')
      : error;
  }
}

/** A lapsed lease, an unknown project or a daemon without the operation. */
function readsInProcess(error: unknown): boolean {
  const payload =
    error instanceof CanopyClientError || error instanceof CanopyOperationError
      ? error.payload
      : undefined;
  return (
    payload?.kind === 'not_found' || payload?.kind === 'capability_unavailable'
  );
}

/** A scope's snapshots and revision: the daemon's answer on a selected host, else `inProcess`. */
export async function listMemorySnapshotsInDaemon(
  target: MemoryTarget,
  inProcess: () => Promise<MemorySnapshotListResult>,
): Promise<MemorySnapshotListResult> {
  if (!selectDaemonMemoryMaintenanceRead()) return inProcess();
  try {
    return await onSession((session) =>
      session.query('core.memory.snapshot.list', { target }),
    );
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('memory_reads', reason);
      return inProcess();
    }
    if (readsInProcess(error)) return inProcess();
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
}
