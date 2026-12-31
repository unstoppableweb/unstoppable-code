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

function selectedPlatform(): boolean {
  const platform = hostPlatform();
  return (
    platform !== null && DAEMON_PULL_REQUEST_READ_PLATFORMS[platform] === true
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

export function readPullRequestsInDaemon<T>(
  read: (session: ElectronDaemonClient) => Promise<T>,
  inProcess: () => Promise<T>,
): Promise<T> {
  return currentGitHubProjection() === undefined
    ? readPullRequestsOnDaemon(read, inProcess)
    : inProcess();
}

export async function readPullRequestsOnDaemon<T>(
  read: (session: ElectronDaemonClient) => Promise<T>,
  inProcess?: () => Promise<T>,
): Promise<T> {
  if (!selectedPlatform() || getElectronDaemonHealth().isLatched())
    throw pullRequestReadUnavailable();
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
    if (inProcess && code === 'core.pullRequest.notAuthenticated') {
      return inProcess();
    }
    throw asOperationError(error);
  }
}
