import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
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
import {
  asOperationError,
  daemonWorktreeReadUnavailable as pullRequestReadUnavailable,
  errorPayload,
  isLeaseRefusal,
} from '../canopy-runtime/electron-daemon-worktree-access';
import { currentGitHubProjection } from '../github/projection-capture';

/**
 * Electron main's pull request reads on the daemon (CAN-4109). On a selected
 * host, `core.pullRequest.get`, `.list` and `.mergeQueue.get` are answered by
 * the daemon on main's own pull request read session: the daemon resolves the
 * same workspace record and origin and reads GitHub under its own lease. A
 * read inside a GitHub projection stays in process, because the projection
 * records what the desktop host resolved, and so does a read on an unselected
 * host. Only this computer's own windows come here, and they fail closed
 * (CAN-9913 PR 7.11o): a daemon latched or found unreachable (host setup
 * included), a session that closes under the read, or a read refused for a
 * lapsed lease, refuses as `unavailable` with nothing read in process, and so
 * does a page read with a daemon-minted cursor. A daemon with no GitHub
 * credential still reads in process. Any other refusal is the answer. Writes
 * never come here.
 */

/** Which hosts read pull requests from the daemon. macOS, Linux and Windows. */
export const DAEMON_PULL_REQUEST_READ_PLATFORMS: Readonly<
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

/** Reads only local state: a selected host and no projection. */
export function selectDaemonPullRequestRead(): boolean {
  const platform = hostPlatform();
  return (
    platform !== null &&
    DAEMON_PULL_REQUEST_READ_PLATFORMS[platform] === true &&
    currentGitHubProjection() === undefined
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

/**
 * One pull request read from this computer's own windows: the daemon's answer
 * when selected, else `inProcess`. A daemon outage refuses as `unavailable`
 * (CAN-9913 PR 7.11o).
 */
export function readPullRequestsInDaemon<T>(
  read: (session: ElectronDaemonClient) => Promise<T>,
  inProcess: () => Promise<T>,
): Promise<T> {
  return selectDaemonPullRequestRead()
    ? readPullRequestsOnDaemon(read, inProcess)
    : inProcess();
}

/**
 * A read on the daemon with no host selection, such as a page whose cursor
 * the daemon minted. It fails closed like {@link readPullRequestsInDaemon}: a
 * latched or unreachable daemon (host setup included), a session that closes
 * under the read, or a lapsed lease refuses as `unavailable`. Only a daemon
 * with no GitHub credential reads `inProcess`, when given.
 */
export async function readPullRequestsOnDaemon<T>(
  read: (session: ElectronDaemonClient) => Promise<T>,
  inProcess?: () => Promise<T>,
): Promise<T> {
  if (getElectronDaemonHealth().isLatched()) throw pullRequestReadUnavailable();
  try {
    return await onSession(read);
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('pull_request_reads', reason);
      throw pullRequestReadUnavailable();
    }
    const code = errorPayload(error)?.code;
    if (isLeaseRefusal(error) || code === 'core.client.lease.notFound') {
      throw pullRequestReadUnavailable();
    }
    // A daemon with no GitHub credential in its vault, while main may read one
    // from the GitHub CLI: the one refusal the desktop still answers itself.
    if (inProcess && code === 'core.pullRequest.notAuthenticated') {
      return inProcess();
    }
    throw asOperationError(error);
  }
}
