import {
  DAEMON_WORKSPACE_REPO_RULES_CALLER_GRANTS,
  DAEMON_WORKSPACE_REPO_RULES_PEER_GRANTS,
} from '@canopy/core-runtime/node/workspace/workspace-repo-rules';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import {
  createDaemonWorkspaceRepoRulesRoute,
  registerDaemonWorkspaceRepoRulesRoute,
  type DaemonWorkspaceRepoRulesClient,
} from '../lib/daemon-workspace-repo-rules-route';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from './electron-daemon-access';
import {
  daemonUnreachableReason,
  markUnreachable,
} from './electron-daemon-connection';
import { getElectronDaemonHealth } from './electron-daemon-health';

const owner = new AbortController();

/**
 * Main's own repository-rules session (CAN-9912): this app's proven peer,
 * asking for the workspace read and write grants and the peer-only marker
 * the daemon's module requires. No window and no credential crosses it.
 */
async function session(): Promise<DaemonWorkspaceRepoRulesClient> {
  getElectronDaemonHealth().setConsumerEnabled('workspace_metadata', true);
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch (error) {
    // Without a trusted host no daemon can start.
    throw markUnreachable(error, 'host_unavailable');
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:workspace-repo-rules',
    authorityId,
    interfaceKind: 'desktop',
    grants: [
      ...DAEMON_WORKSPACE_REPO_RULES_CALLER_GRANTS,
      ...DAEMON_WORKSPACE_REPO_RULES_PEER_GRANTS,
    ],
  };
  return (await getElectronDaemonConnections().get(caller, owner.signal))
    .client;
}

/**
 * Registers the production repository-rules route (CAN-9912): on macOS,
 * Linux and Windows every `core.workspace.repoRules.*` call goes to the
 * daemon that launched with this app. Registering makes no contact.
 */
export function registerDesktopDaemonWorkspaceRepoRulesRoute(
  track: (pending: Promise<unknown>) => void,
): () => void {
  const route = createDaemonWorkspaceRepoRulesRoute({
    reachable: () => !getElectronDaemonHealth().isLatched(),
    session,
    unreachableReason: daemonUnreachableReason,
    onUnreachable: (reason) =>
      getElectronDaemonHealth().noteFallback('workspace_metadata', reason),
  });
  return registerDaemonWorkspaceRepoRulesRoute({
    ...route,
    // Window IPC bypasses the dispatcher drain. Finish an admitted save
    // alongside the other workspace writes before closing the session.
    apply(params, window) {
      const pending = route.apply(params, window);
      track(pending);
      return pending;
    },
  });
}
