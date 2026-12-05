import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import {
  createDaemonHookPauseRoute,
  registerDaemonHookPauseRoute,
  type DaemonHookPauseClient,
} from '../lib/daemon-hook-pause-route';
import { runWorktreeListAfterWriteEffects } from '../lib/worktree-list-after-write-effects';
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
const routedPauses = new Set<Promise<unknown>>();

function track(pending: Promise<unknown>): void {
  routedPauses.add(pending);
  const forget = (): void => {
    routedPauses.delete(pending);
  };
  pending.then(forget, forget);
}

/** Main's own session: this app's proven peer, never a window. */
async function session(): Promise<DaemonHookPauseClient> {
  getElectronDaemonHealth().setConsumerEnabled('worktree_hook_pauses', true);
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch (error) {
    // Without a trusted host no daemon can start.
    throw markUnreachable(error, 'host_unavailable');
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:worktree-hook-pauses',
    authorityId,
    interfaceKind: 'desktop',
    grants: ['core.worktree.write'],
  };
  return (await getElectronDaemonConnections().get(caller, owner.signal))
    .client;
}

/**
 * Registers the production hook pause route (CAN-8885): macOS and Linux send
 * main's unwired hook pauses to the daemon. Registering makes no contact.
 */
export function registerDesktopDaemonHookPauseRoute(): () => void {
  return registerDaemonHookPauseRoute(
    createDaemonHookPauseRoute({
      reachable: () => !getElectronDaemonHealth().isLatched(),
      session,
      unreachableReason: daemonUnreachableReason,
      onFallback: (reason) =>
        getElectronDaemonHealth().noteFallback('worktree_hook_pauses', reason),
      // A pause never changes the list's membership.
      afterWrite: (workspaceId) =>
        runWorktreeListAfterWriteEffects(workspaceId, [], []),
      track,
    }),
  );
}

/** Waits for the routed hook pauses still in flight, before sessions close. */
export function settleDaemonHookPauses(): Promise<unknown> {
  return Promise.allSettled([...routedPauses]);
}
