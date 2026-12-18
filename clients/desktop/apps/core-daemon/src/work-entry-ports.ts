import { join } from 'node:path';
import { renameWithRetry } from '@canopy/core-platform/rename-with-retry';
import type { W5WorkEntryHostDeps } from '@canopy/core-runtime/node/work-entries/daemon-host';
import { daemonBotStorageAuthority } from './chat-repository-port';

/**
 * The Work Entry registry host's daemon ports (CAN-9912 L6 W5): Electron
 * main's install rename and the daemon's Bot storage guard, which answers as
 * main's `guardBotStorage` from the Bot registry and the Labs gate.
 */
export function daemonWorkEntries(dataRoot: string): W5WorkEntryHostDeps {
  const bots = daemonBotStorageAuthority(dataRoot);
  return {
    appWorkspacesRoot: join(dataRoot, 'app-workspaces'),
    rename: renameWithRetry,
    guardBotStorage: (workspaceId, targets) =>
      bots.guardStorage(workspaceId, targets),
  };
}
