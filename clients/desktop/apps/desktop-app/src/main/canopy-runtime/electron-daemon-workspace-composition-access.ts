import {
  createDaemonWorkspaceCompositionRoute,
  registerDaemonWorkspaceCompositionRoute,
} from '../lib/daemon-workspace-composition-route';
import {
  workspaceMainRouteOptions,
  workspaceMainSession,
} from './electron-daemon-workspace-metadata-access';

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
