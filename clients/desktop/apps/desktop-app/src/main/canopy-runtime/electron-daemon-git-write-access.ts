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
import { getElectronDaemonHealth } from './electron-daemon-health';
import {
  coreGitSessionOwner,
  installDaemonCheckoutWriteRoute,
} from './daemon-checkout-write-route';
import { installWorktreeCreateAddRoute } from './worktree-create-add-route';

let route: DaemonGitWriteRoute | undefined;
const routedWrites = new Set<Promise<unknown>>();
// CAN-9221: main's own worktree lifecycle writes, owned by the runtime and
// not by any window; aborted once when the app quits or exits fatally.
const lifecycleOwner = coreGitSessionOwner;

function track(pending: Promise<unknown>): void {
  routedWrites.add(pending);
  const forget = (): void => {
    routedWrites.delete(pending);
  };
  pending.then(forget, forget);
}

/**
 * The production Git write route (CAN-4731): macOS, Linux and Windows send a window's
 * checkout, branch create, rename and delete, fetch, pull, commit, push and
 * merge, plus remote attach, to the daemon; constructing it makes no contact.
 */
export function getDesktopDaemonGitWriteRoute(): DaemonGitWriteRoute {
  route ??= createDaemonGitWriteRoute({
    failClosed: true,
    reachable: () => !getElectronDaemonHealth().isLatched(),
    lifetime: getElectronDaemonCallerLifetime(),
    connections: getElectronDaemonConnections,
    hostContext: getElectronDaemonFilesContext,
    workspaceType: getWorkspaceType,
    resolveWorktreeTargetIds,
    track,
    lifecycleOwner: lifecycleOwner.signal,
    recovering: () => getElectronDaemonHealth().getHold() === 'recovery',
  });
  return route;
}

// CAN-9221: worktree create's add goes through this route once main loads it.
installWorktreeCreateAddRoute((caller, params, direct) =>
  getDesktopDaemonGitWriteRoute().runForLifecycle(
    'worker.git.worktree.add',
    caller,
    params,
    direct,
  ),
);

// CAN-9912: remaining checkout/remote Git writes and action cancellation route
// through the daemon once main loads it.
installDaemonCheckoutWriteRoute({
  revertCheckoutFile: (caller, request, params) =>
    getDesktopDaemonGitWriteRoute().revertCheckoutFile(caller, request, params),
  attachRemote: (caller, request, params, direct) =>
    getDesktopDaemonGitWriteRoute().attachRemote(
      caller,
      request,
      params,
      direct,
    ),
  cancelGitAction: (caller, request, params) =>
    getDesktopDaemonGitWriteRoute().cancelGitAction(caller, request, params),
  restoreCheckoutSnapshot: (caller, params, direct) =>
    getDesktopDaemonGitWriteRoute().restoreCheckoutSnapshot(
      caller,
      params,
      direct,
    ),
  persistCheckoutTurnRef: (caller, params, direct) =>
    getDesktopDaemonGitWriteRoute().persistCheckoutTurnRef(
      caller,
      params,
      direct,
    ),
  resetCheckout: (caller, params, direct, signal) =>
    getDesktopDaemonGitWriteRoute().resetCheckout(
      caller,
      params,
      direct,
      signal,
    ),
  cleanCheckout: (caller, params, direct, signal) =>
    getDesktopDaemonGitWriteRoute().cleanCheckout(
      caller,
      params,
      direct,
      signal,
    ),
  restoreCheckoutPaths: (caller, params, direct, signal) =>
    getDesktopDaemonGitWriteRoute().restoreCheckoutPaths(
      caller,
      params,
      direct,
      signal,
    ),
  removeCheckoutPaths: (caller, params, direct, signal) =>
    getDesktopDaemonGitWriteRoute().removeCheckoutPaths(
      caller,
      params,
      direct,
      signal,
    ),
  applyCheckoutPatch: (caller, params, direct, signal) =>
    getDesktopDaemonGitWriteRoute().applyCheckoutPatch(
      caller,
      params,
      direct,
      signal,
    ),
});

/** Quit or fatal exit: an unsent lifecycle write is never sent (CAN-9221). */
export function abortLifecycleGitWrites(): void {
  lifecycleOwner.abort();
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
