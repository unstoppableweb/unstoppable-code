import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  WORKER_AGENT_USAGE_LOCK_GRANT,
  type UsageLockRequest,
  type UsageLockReply,
} from '@canopy/protocol/canopy-core';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
  isAdmittedAnotherBuildDaemon,
  onElectronDaemonLeaseActive,
} from '../canopy-runtime/electron-daemon-access';
import {
  createElectronDaemonRouteSessions,
  type ElectronDaemonRouteSessions,
} from '../canopy-runtime/electron-daemon-connection';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { getDaemonOwnerSession } from '../canopy-runtime/electron-daemon-owner';
import { resolveReadRoutePlatform } from '../canopy-runtime/daemon-read-route-guard';

import { getDataDir, isSameDataRoot } from '../lib/paths';

export const DAEMON_USAGE_LOCK_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };
const APPLY = 'worker.agent.usageLock.apply';
let sessions: ElectronDaemonRouteSessions<ElectronDaemonClient> | undefined;

export function applyUsageLock(
  params: UsageLockRequest,
): Promise<UsageLockReply> {
  sessions ??= createElectronDaemonRouteSessions<ElectronDaemonClient>({
    operations: [APPLY],
    grants: [WORKER_AGENT_USAGE_LOCK_GRANT],
    clientInstanceId: 'electron-main:usage-lock',
    rpcTimeoutMs: 5000,
    selected: () => {
      const os = resolveReadRoutePlatform();
      return os !== null && DAEMON_USAGE_LOCK_PLATFORMS[os];
    },
    unavailable: () =>
      new CanopyOperationError({
        kind: 'unavailable',
        message: 'Provider usage lock unavailable.',
        retry: { kind: 'never' },
      }),
    notOffered: () =>
      new CanopyOperationError({
        kind: 'capability_unavailable',
        message: 'Provider usage lock unavailable.',
        retry: { kind: 'never' },
      }),
    connections: getElectronDaemonConnections,
    filesContext: getElectronDaemonFilesContext,
    sameDataRoot: (root) => isSameDataRoot(root, getDataDir()),
    health: {
      isLatched: () => getElectronDaemonHealth().isLatched(),
      enableConsumer: () =>
        getElectronDaemonHealth().setConsumerEnabled(
          'observability_reads',
          true,
        ),
      noteFallback: (reason) =>
        getElectronDaemonHealth().noteFallback('observability_reads', reason),
    },
    onLeaseActive: onElectronDaemonLeaseActive,
    adoptOwner: () => getDaemonOwnerSession({ reprobe: true }),
    isAnotherBuild: isAdmittedAnotherBuildDaemon,
  });

  return sessions.run(APPLY, (client, options) =>
    client.instruction(APPLY, params, options),
  );
}

export { onElectronDaemonLeaseActive as onUsageLockLease };
