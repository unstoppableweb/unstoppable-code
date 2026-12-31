import {
  createDaemonWorkspaceImportRoute,
  registerDaemonWorkspaceImportRoute,
} from '../lib/daemon-workspace-import-route';
import {
  workspaceMainRouteOptions,
  workspaceMainSession,
} from './electron-daemon-workspace-metadata-access';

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
