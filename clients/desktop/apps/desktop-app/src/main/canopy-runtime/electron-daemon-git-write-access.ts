import { resolveWorktreeTargetIds } from '../lib/resolve-worktree';
import { getWorkspaceType } from '../lib/workspace-registry';
import {
  createDaemonGitWriteRoute,
  RoutedGitWriteDispatcher,
  type DaemonGitWriteRequest,
  type DaemonGitWriteRoute,
  type DesktopGitWriteDispatcher,
} from './daemon-git-write-route';
import {
  getElectronDaemonCallerLifetime,
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from './electron-daemon-access';

let route: DaemonGitWriteRoute | undefined;
const routedWrites = new Set<Promise<unknown>>();

function track(pending: Promise<unknown>): void {
  routedWrites.add(pending);
  const forget = (): void => {
    routedWrites.delete(pending);
  };
  pending.then(forget, forget);
}

/**
 * The production Git write route (CAN-4731): macOS and Linux send a window's
 * checkout, branch create and rename, fetch, pull, commit, push and merge to
 * the daemon; constructing it makes no contact.
 */
export function getDesktopDaemonGitWriteRoute(): DaemonGitWriteRoute {
  route ??= createDaemonGitWriteRoute({
    lifetime: getElectronDaemonCallerLifetime(),
    connections: getElectronDaemonConnections,
    hostContext: getElectronDaemonFilesContext,
    workspaceType: getWorkspaceType,
    resolveWorktreeTargetIds,
    track,
  });
  return route;
}

/** The dispatcher a window's Git write IPC hands its projections. */
export function desktopGitWriteDispatcher(
  direct: DesktopGitWriteDispatcher,
  request: DaemonGitWriteRequest,
): RoutedGitWriteDispatcher {
  return new RoutedGitWriteDispatcher(
    getDesktopDaemonGitWriteRoute(),
    direct,
    request,
  );
}

/**
 * Waits for the routed Git writes still in flight, so shutdown closes no
 * daemon session under one; a write the daemon started still runs to its end.
 */
export function settleDaemonGitWrites(): Promise<unknown> {
  return Promise.allSettled([...routedWrites]);
}
