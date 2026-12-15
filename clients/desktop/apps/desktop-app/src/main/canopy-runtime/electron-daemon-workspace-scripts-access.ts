import {
  createDaemonWorkspaceScriptsRoute,
  registerDaemonWorkspaceScriptsRoute,
} from '../lib/daemon-workspace-scripts-route';
import {
  workspaceMainRouteOptions,
  workspaceMainSession,
} from './electron-daemon-workspace-metadata-access';
import { markDesktopW5ReadCacheDirty } from './w5-read-cache-server';

/**
 * Registers the production workspace scripts route (CAN-9912): macOS, Linux
 * and Windows send the local window's own script saves to the daemon
 * (`core.workspace.write` reaches every same-user connection, so no peer
 * proof is needed). `track` receives each routed save so the runtime's
 * shutdown waits for it before the daemon sessions close. Once a sent save
 * settles, main's read cache stops serving that manifest, since the daemon
 * may have written it. Registering makes no contact.
 */
export function registerDesktopDaemonWorkspaceScriptsRoute(
  track: (pending: Promise<unknown>) => void,
): () => void {
  return registerDaemonWorkspaceScriptsRoute(
    createDaemonWorkspaceScriptsRoute({
      ...workspaceMainRouteOptions(
        workspaceMainSession('electron-main:workspace-scripts', [
          'core.workspace.write',
        ]),
        track,
      ),
      failClosed: true,
      afterSend: (workspaceId): void => {
        markDesktopW5ReadCacheDirty([{ kind: 'manifest', workspaceId }]);
      },
    }),
  );
}
