import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
  isAdmittedAnotherBuildDaemon,
  onElectronDaemonLeaseActive,
  peekElectronDaemonHost,
} from '../canopy-runtime/electron-daemon-access';
import { resolveReadRoutePlatform } from '../canopy-runtime/daemon-read-route-guard';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import {
  getDaemonOwnerSession,
  isDaemonHeldElsewhere,
} from '../canopy-runtime/electron-daemon-owner';
import { getDataDir, isSameDataRoot } from '../lib/paths';
import {
  copilotVaultConnectionSelected,
  createCopilotVaultDaemonPort,
  createCopilotVaultRouteSessions,
} from './daemon-copilot-vault-route';
import { copilotLaunchEnvironment } from './launch-environment';
import type { CopilotVaultConnectionPort } from './vault-connection';
import type { CopilotSeedImportPort } from './seed-handoff';

type CopilotVaultDaemonPort = CopilotVaultConnectionPort &
  CopilotSeedImportPort;
let port: CopilotVaultDaemonPort | undefined;

function host(): Parameters<typeof createCopilotVaultRouteSessions>[0] {
  return {
    selected: () => copilotVaultConnectionSelected(resolveReadRoutePlatform()),
    connections: getElectronDaemonConnections,
    filesContext: getElectronDaemonFilesContext,
    sameDataRoot: (root) => isSameDataRoot(root, getDataDir()),
    health: {
      isLatched: () => getElectronDaemonHealth().isLatched(),
      enableConsumer: () =>
        getElectronDaemonHealth().setConsumerEnabled('provider_auth', true),
      noteFallback: (reason) =>
        getElectronDaemonHealth().noteFallback('provider_auth', reason),
    },
    onLeaseActive: onElectronDaemonLeaseActive,
    adoptOwner: () => getDaemonOwnerSession({ reprobe: true }),
    isAnotherBuild: isAdmittedAnotherBuildDaemon,
  };
}

export function getCopilotVaultDaemonPort(): CopilotVaultDaemonPort {
  port ??= createCopilotVaultDaemonPort({
    ...createCopilotVaultRouteSessions(host()),
    environment: copilotLaunchEnvironment,
    ownsDaemon: () => peekElectronDaemonHost()?.owner.hasSpawned() === true,
    daemonHeldElsewhere: isDaemonHeldElsewhere,
  });
  return port;
}
