import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  LOCAL_MODEL_GATEWAY_READ,
  LOCAL_MODEL_GATEWAY_OPERATIONS,
  type LocalGatewayChoiceParams,
  type LocalGatewayChoiceResult,
  type LocalGatewaySnapshot,
} from '@canopy/protocol/canopy-core';
import { getDataDir, isSameDataRoot } from '../lib/paths';
import { provisionalLocalGatewayId } from '../lib/local-model-gateway-store';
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

export const LOCAL_MODEL_GATEWAY_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

function unavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: 'core.config.localModelGateway.unavailable',
    message: 'Device gateway settings are unavailable.',
    retry: { kind: 'never' },
  });
}

let route: ElectronDaemonRouteSessions<ElectronDaemonClient> | undefined;
function sessions(): ElectronDaemonRouteSessions<ElectronDaemonClient> {
  route ??= createElectronDaemonRouteSessions<ElectronDaemonClient>({
    operations: LOCAL_MODEL_GATEWAY_OPERATIONS,
    clientInstanceId: 'electron-main:local-model-gateway',
    grants: [LOCAL_MODEL_GATEWAY_READ],
    selected: () =>
      LOCAL_MODEL_GATEWAY_PLATFORMS[hostPlatformOperatingSystem()],
    unavailable,
    notOffered: unavailable,
    connections: getElectronDaemonConnections,
    filesContext: getElectronDaemonFilesContext,
    sameDataRoot: (root) => isSameDataRoot(root, getDataDir()),
    health: {
      isLatched: () => getElectronDaemonHealth().isLatched(),
      enableConsumer: () =>
        getElectronDaemonHealth().setConsumerEnabled('preferences', true),
      noteFallback: (reason) =>
        getElectronDaemonHealth().noteFallback('preferences', reason),
    },
    onLeaseActive: onElectronDaemonLeaseActive,
    adoptOwner: () => getDaemonOwnerSession({ reprobe: true }),
    isAnotherBuild: isAdmittedAnotherBuildDaemon,
  });
  return route;
}

export async function readDeviceGatewayOnDaemon(): Promise<LocalGatewaySnapshot> {
  try {
    return await sessions().run(
      'core.config.localModelGateway.get',
      (client, options) =>
        client.query(
          'core.config.localModelGateway.get',
          {
            provisionalOrganizationId: provisionalLocalGatewayId(),
          },
          options,
        ),
    );
  } catch {
    // Transport failures can contain host paths. No cached or disk fallback.
    throw unavailable();
  }
}

export async function readGatewayChoiceOnDaemon(
  params: LocalGatewayChoiceParams,
): Promise<LocalGatewayChoiceResult> {
  try {
    return await sessions().run(
      'core.config.localModelGateway.migrationChoice',
      (client, options) =>
        client.query(
          'core.config.localModelGateway.migrationChoice',
          params,
          options,
        ),
    );
  } catch {
    throw unavailable();
  }
}
