import { join } from 'node:path';
import { renameWithRetry } from '@canopy/core-platform/rename-with-retry';
import type { W5WorkEntryHostDeps } from '@canopy/core-runtime/node/work-entries/daemon-host';
import { isCustomBotProject } from '@canopy/protocol/chat-targets';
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

/**
 * Custom Bot storage guard for work-entry auto-delete arms (CAN-9905): returns
 * immediately for non-Bot workspaces without touching `bots.json`.
 */
export function daemonWorkEntryAutoDeleteBotGuard(
  dataRoot: string,
): (workspaceId: string, targets: readonly string[]) => Promise<void> {
  const bots = daemonBotStorageAuthority(dataRoot);
  return (workspaceId, targets) =>
    isCustomBotProject(workspaceId)
      ? bots.guardStorage(workspaceId, targets)
      : Promise.resolve();
}
