import {
  createDaemonWorkspaceScriptsRoute,
  registerDaemonWorkspaceScriptsRoute,
} from '../lib/daemon-workspace-scripts-route';
import {
  workspaceMainRouteOptions,
  workspaceMainSession,
} from './electron-daemon-workspace-metadata-access';
import { markDesktopW5ReadCacheDirty } from './w5-read-cache-server';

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
      afterSend: (workspaceId): void => {
        markDesktopW5ReadCacheDirty([{ kind: 'manifest', workspaceId }]);
      },
    }),
  );
}
