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
const lifecycleOwner = coreGitSessionOwner;

function track(pending: Promise<unknown>): void {
  routedWrites.add(pending);
  const forget = (): void => {
    routedWrites.delete(pending);
  };
  pending.then(forget, forget);
}

export function getDesktopDaemonGitWriteRoute(): DaemonGitWriteRoute {
  route ??= createDaemonGitWriteRoute({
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

installWorktreeCreateAddRoute((caller, params, direct) =>
  getDesktopDaemonGitWriteRoute().runForLifecycle(
    'worker.git.worktree.add',
    caller,
    params,
    direct,
  ),
);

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

export function abortLifecycleGitWrites(): void {
  lifecycleOwner.abort();
}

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

export function settleDaemonGitWrites(): Promise<unknown> {
  return Promise.allSettled([...routedWrites]);
}
