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
      afterWrite: (workspaceId) => {
        markDesktopW5ReadCacheDirty([{ kind: 'worktrees', workspaceId }]);
        return runWorktreeListAfterWriteEffects(workspaceId, [], []);
      },
      track,
    }),
  );
}

export function settleDaemonBranchRenames(): Promise<unknown> {
  return Promise.allSettled([...routedRenames]);
}
