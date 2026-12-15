import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import {
  createDaemonBranchRenameRoute,
  registerDaemonBranchRenameRoute,
  type DaemonBranchRenameClient,
} from '../lib/daemon-worktree-branch-rename-route';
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
import { markDesktopW5ReadCacheDirty } from './w5-read-cache-server';

const owner = new AbortController();
const routedRenames = new Set<Promise<unknown>>();

function track(pending: Promise<unknown>): void {
  routedRenames.add(pending);
  const forget = (): void => {
    routedRenames.delete(pending);
  };
  pending.then(forget, forget);
}

/** Main's own session: this app's proven peer, never a window. */
async function session(): Promise<DaemonBranchRenameClient> {
  getElectronDaemonHealth().setConsumerEnabled('worktree_branch_renames', true);
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:worktree-branch-rename',
    authorityId,
    interfaceKind: 'desktop',
    grants: ['core.worktree.write'],
  };
  return (await getElectronDaemonConnections().get(caller, owner.signal))
    .client;
}

/**
 * Registers the production branch rename route (CAN-3820): macOS and Linux
 * send main's unwired branch renames to the daemon. Registering makes no
 * daemon contact.
 */
export function registerDesktopDaemonBranchRenameRoute(): () => void {
  return registerDaemonBranchRenameRoute(
    createDaemonBranchRenameRoute({
      reachable: () => !getElectronDaemonHealth().isLatched(),
      session,
      unreachableReason: daemonUnreachableReason,
      onFallback: (reason) =>
        getElectronDaemonHealth().noteFallback(
          'worktree_branch_renames',
          reason,
        ),
      // Invalidate main's W5 worktree-list read cache synchronously before
      // scheduling structural refreshes so immediate readers never see the
      // pre-rename branchName/lastKnownPrStatus ahead of the async commit event.
      // A rename never changes the list's membership.
      afterWrite: (workspaceId) => {
        markDesktopW5ReadCacheDirty([{ kind: 'worktrees', workspaceId }]);
        return runWorktreeListAfterWriteEffects(workspaceId, [], []);
      },
      track,
    }),
  );
}

/** Waits for the routed branch renames still in flight, before sessions close. */
export function settleDaemonBranchRenames(): Promise<unknown> {
  return Promise.allSettled([...routedRenames]);
}
