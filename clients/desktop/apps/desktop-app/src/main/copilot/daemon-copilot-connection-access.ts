import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
  isAdmittedAnotherBuildDaemon,
  onElectronDaemonLeaseActive,
} from '../canopy-runtime/electron-daemon-access';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import { getDaemonOwnerSession } from '../canopy-runtime/electron-daemon-owner';
import { getDataDir, isSameDataRoot } from '../lib/paths';
import {
  createCopilotConnectionDaemonRoute,
  createCopilotConnectionRouteSessions,
  selectDaemonCopilotConnection,
  type CopilotConnectionDaemonRoute,
} from './daemon-copilot-connection-route';

let route: CopilotConnectionDaemonRoute | undefined;

/** The `copilot-connection:*` channels' daemon admission (CAN-9909). */
export function getCopilotConnectionDaemonRoute(): CopilotConnectionDaemonRoute {
  route ??= createCopilotConnectionDaemonRoute({
    sessions: createCopilotConnectionRouteSessions({
      selected: selectDaemonCopilotConnection,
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
    }),
  });
  return route;
}

/** The route, only once something used it; quitting builds none. */
export function peekCopilotConnectionDaemonRoute():
  | CopilotConnectionDaemonRoute
  | undefined {
  return route;
}

/** Tests install a route over their own daemon session. */
export function setCopilotConnectionDaemonRouteForTests(
  next: CopilotConnectionDaemonRoute | undefined,
): void {
  route = next;
}
