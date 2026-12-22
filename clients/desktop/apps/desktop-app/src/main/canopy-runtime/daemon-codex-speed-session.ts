import {
  createDaemonCodexSpeedRoute,
  DAEMON_CODEX_SPEED_PLATFORMS,
} from './daemon-codex-speed-route';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { CanopyOperationError } from '@canopy/core-runtime';
import {
  CODEX_SPEED_HOST_GRANT,
  CORE_CODEX_SPEED_INSTRUCTIONS,
  CORE_CODEX_SPEED_QUERIES,
} from '@canopy/protocol/canopy-core';
import { getDataDir, isSameDataRoot } from '../lib/paths';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
  isAdmittedAnotherBuildDaemon,
  onElectronDaemonLeaseActive,
} from './electron-daemon-access';
import {
  createElectronDaemonRouteSessions,
  type ElectronDaemonRouteSessions,
} from './electron-daemon-connection';
import { getElectronDaemonHealth } from './electron-daemon-health';
import type { ElectronDaemonClient } from './electron-daemon-host';
import { getDaemonOwnerSession } from './electron-daemon-owner';

type Sessions = ElectronDaemonRouteSessions<ElectronDaemonClient>;
let shared: Sessions | undefined;
function sessions(): Sessions {
  shared ??= createElectronDaemonRouteSessions<ElectronDaemonClient>({
    operations: [
      ...Object.keys(CORE_CODEX_SPEED_QUERIES),
      ...Object.keys(CORE_CODEX_SPEED_INSTRUCTIONS),
    ],
    clientInstanceId: 'electron-main:codex-speed',
    grants: [CODEX_SPEED_HOST_GRANT],
    selected: () => DAEMON_CODEX_SPEED_PLATFORMS[hostPlatformOperatingSystem()],
    connections: getElectronDaemonConnections,
    filesContext: getElectronDaemonFilesContext,
    sameDataRoot: (root) => isSameDataRoot(root, getDataDir()),
    health: {
      isLatched: () => getElectronDaemonHealth().isLatched(),
      enableConsumer: () => undefined,
      noteFallback: () => undefined,
    },
    onLeaseActive: onElectronDaemonLeaseActive,
    adoptOwner: () => getDaemonOwnerSession({ reprobe: true }),
    isAnotherBuild: isAdmittedAnotherBuildDaemon,
    rpcTimeoutMs: 10_000,
    unavailable: (cause) =>
      new CanopyOperationError(
        {
          kind: 'unavailable',
          code: 'core.agent.codexSpeed.unavailable',
          message: 'Speed discovery is unavailable.',
          retry: { kind: 'same_request', delayMs: 1000 },
        },
        cause,
      ),
    notOffered: () =>
      new CanopyOperationError({
        kind: 'capability_unavailable',
        message: 'Speed discovery is unavailable.',
        retry: { kind: 'never' },
      }),
  });
  return shared;
}

export const codexSpeedRoute = createDaemonCodexSpeedRoute(() => sessions());
