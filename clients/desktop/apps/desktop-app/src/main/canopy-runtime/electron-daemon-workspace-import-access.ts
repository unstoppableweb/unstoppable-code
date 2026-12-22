import {
  createDaemonWorkspaceImportRoute,
  registerDaemonWorkspaceImportRoute,
} from '../lib/daemon-workspace-import-route';
import {
  workspaceMainRouteOptions,
  workspaceMainSession,
} from './electron-daemon-workspace-metadata-access';

/**
 * Registers the production workspace import route (CAN-9912): macOS, Linux,
 * and Windows send admitted non-projected `core.workspace.import` wire calls
 * to core-daemon on main's own session, which needs only `core.workspace.write`.
 * Nothing is written on either side, so there is nothing for shutdown to wait
 * for. Registering makes no contact.
 */
export function registerDesktopDaemonWorkspaceImportRoute(): () => void {
  const { reachable, session, unreachableReason, onFallback } =
    workspaceMainRouteOptions(
      workspaceMainSession('electron-main:workspace-import', [
        'core.workspace.write',
      ]),
      () => undefined,
    );
  return registerDaemonWorkspaceImportRoute(
    createDaemonWorkspaceImportRoute({
      reachable,
      session,
      unreachableReason,
      onFallback,
    }),
  );
}
