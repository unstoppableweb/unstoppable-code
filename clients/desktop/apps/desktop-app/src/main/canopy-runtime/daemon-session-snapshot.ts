import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { type PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  SESSION_SNAPSHOT_GRANT,
  type SessionSnapshotParams,
  type SessionSnapshotResult,
} from '@canopy/protocol/canopy-core';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from './electron-daemon-access';
import type { ElectronDaemonClient } from './electron-daemon-host';
import { getElectronDaemonHealth } from './electron-daemon-health';
import { daemonWorktreeReadUnavailable } from './electron-daemon-worktree-access';

export const DAEMON_SESSION_SNAPSHOT_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};
const owner = new AbortController();

async function session(): Promise<ElectronDaemonClient> {
  if (
    !DAEMON_SESSION_SNAPSHOT_PLATFORMS[hostPlatformOperatingSystem()] ||
    getElectronDaemonHealth().isLatched()
  )
    throw daemonWorktreeReadUnavailable();
  const { authorityId } = await getElectronDaemonFilesContext();
  return (
    await getElectronDaemonConnections().get(
      {
        principalId: 'local-desktop-user',
        clientInstanceId: 'electron-main:session-snapshot',
        interfaceKind: 'desktop',
        authorityId,
        grants: [SESSION_SNAPSHOT_GRANT],
      },
      owner.signal,
    )
  ).client;
}

export async function readSessionSnapshotOnDaemon(
  input: SessionSnapshotParams,
): Promise<SessionSnapshotResult> {
  const client = await session();
  return client.query('core.sidebar.session.snapshot', input, {
    metadata: { deadlineAt: new Date(Date.now() + 15000).toISOString() },
  });
}

export async function invalidateSessionSnapshotOnDaemon(): Promise<{
  type: 'stale';
  revision: number;
}> {
  const client = await session();
  return client.instruction(
    'core.sidebar.session.invalidate',
    {},
    { metadata: { deadlineAt: new Date(Date.now() + 5000).toISOString() } },
  );
}
