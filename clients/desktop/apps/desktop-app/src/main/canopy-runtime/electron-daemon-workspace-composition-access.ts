import {
  createDaemonWorkspaceCompositionRoute,
  registerDaemonWorkspaceCompositionRoute,
} from '../lib/daemon-workspace-composition-route';
import {
  workspaceMainRouteOptions,
  workspaceMainSession,
} from './electron-daemon-workspace-metadata-access';

/**
 * Registers the production composition route (CAN-9912): macOS, Linux and
 * Windows send an admitted combine, retry or split to the daemon on main's
 * own session, which needs only the workspace write grant the operations
 * require. Nothing is written on either side, so there is nothing for
 * shutdown to wait for. Registering makes no contact.
 */
export function registerDesktopDaemonWorkspaceCompositionRoute(): () => void {
  const { reachable, session, unreachableReason, onFallback } =
    workspaceMainRouteOptions(
      workspaceMainSession('electron-main:workspace-composition', [
        'core.workspace.write',
      ]),
      () => undefined,
    );
  return registerDaemonWorkspaceCompositionRoute(
    createDaemonWorkspaceCompositionRoute({
      reachable,
      session,
      unreachableReason,
      onFallback,
    }),
  );
}
