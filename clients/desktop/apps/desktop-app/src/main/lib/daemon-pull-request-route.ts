import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  CORE_PULL_REQUEST_GRANTS,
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
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import { currentGitHubProjection } from '../github/projection-capture';

/**
 * Electron main's pull request reads on the daemon (CAN-4109). On a selected
 * host, `core.pullRequest.get`, `.list` and `.mergeQueue.get` are answered by
 * the daemon on main's own pull request read session: the daemon resolves the
 * same workspace record and origin and reads GitHub under its own lease. A
 * read inside a GitHub projection stays in process, because the projection
 * records what the desktop host resolved. An unselected host, a daemon latched
 * or found unreachable, a session that closes under the read, or a read
 * refused for a lapsed lease, reads in process. Any other refusal is the
 * answer. Writes never come here.
 */

/** Which hosts read pull requests from the daemon. Windows stays in process. */
export const DAEMON_PULL_REQUEST_READ_PLATFORMS: Readonly<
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

/** Reads only local state: a selected host, no projection, the daemon not latched. */
export function selectDaemonPullRequestRead(): boolean {
  const platform = hostPlatform();
  return (
    platform !== null &&
    DAEMON_PULL_REQUEST_READ_PLATFORMS[platform] === true &&
    currentGitHubProjection() === undefined &&
    !getElectronDaemonHealth().isLatched()
  );
}

const owner = new AbortController();

async function onSession<T>(
  read: (session: ElectronDaemonClient) => Promise<T>,
): Promise<T> {
  getElectronDaemonHealth().setConsumerEnabled('pull_request_reads', true);
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch (error) {
    // Without a trusted host no daemon can start.
    throw markUnreachable(error, 'host_unavailable');
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:pull-request-reads',
    authorityId,
    interfaceKind: 'desktop',
    grants: [CORE_PULL_REQUEST_GRANTS.read],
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

function payloadCode(error: unknown): string | undefined {
  const payload =
    error instanceof CanopyClientError || error instanceof CanopyOperationError
      ? error.payload
      : undefined;
  return payload?.code;
}

/**
 * Refusals the desktop can still answer itself: a lapsed session lease, and a
 * daemon with no GitHub credential in its vault while main may read one from
 * the GitHub CLI.
 */
const IN_PROCESS_REFUSALS: ReadonlySet<string> = new Set([
  'core.client.lease.notFound',
  'core.pullRequest.notAuthenticated',
]);

function asOperationError(error: unknown): unknown {
  return error instanceof CanopyClientError
    ? new CanopyOperationError(error.payload, error)
    : error;
}

/** One pull request read: the daemon's answer when selected, else `inProcess`. */
export async function readPullRequestsInDaemon<T>(
  read: (session: ElectronDaemonClient) => Promise<T>,
  inProcess: () => Promise<T>,
): Promise<T> {
  if (!selectDaemonPullRequestRead()) return inProcess();
  try {
    return await onSession(read);
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('pull_request_reads', reason);
      return inProcess();
    }
    if (IN_PROCESS_REFUSALS.has(payloadCode(error) ?? '')) return inProcess();
    throw asOperationError(error);
  }
}

/**
 * A read only the daemon can answer, such as a page whose cursor the daemon
 * minted: no host selection and no in-process fallback.
 */
export async function readPullRequestsOnDaemon<T>(
  read: (session: ElectronDaemonClient) => Promise<T>,
): Promise<T> {
  try {
    return await onSession(read);
  } catch (error) {
    throw asOperationError(error);
  }
}
