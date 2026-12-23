import {
  CORE_WORKTREE_BRANCH_NAMING_GRANTS,
  type CanopyCallerDescriptor,
  type CoreWorktreeBranchNamingRunParams,
  type CoreWorktreeBranchNamingRunResult,
} from '@canopy/protocol/canopy-core';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from './electron-daemon-access';
import { ensureDaemonAgentOwnerSettlement } from './electron-daemon-owner';
import { getDataDir, isSameDataRoot } from '../lib/paths';

/*
 * Electron main's proven-peer access to `core.worktree.branchNaming.run`
 * (CAN-9912 L6, `worktree:schedule-task-branch-naming`).
 *
 * Ensures the owner helper-request settlement channel is open so the daemon's
 * structured helper host can ask main for stored policy checks and route
 * resolution over `worker.agent.hostRequests`, then sends the portable request
 * over main's shared proven-peer connection.
 */

const owner = new AbortController();

export const ELECTRON_DAEMON_BRANCH_NAMING_CLIENT_ID =
  'electron-main:branch-naming';

/** Sends `core.worktree.branchNaming.run` to core-daemon as the proven peer. */
export async function runWorktreeBranchNamingInDaemon(
  params: CoreWorktreeBranchNamingRunParams,
  signal?: AbortSignal,
): Promise<CoreWorktreeBranchNamingRunResult> {
  const context = await getElectronDaemonFilesContext();
  if (!(await isSameDataRoot(context.canonicalDataRoot, getDataDir()))) {
    throw new Error('core-daemon serves another data root.');
  }
  await ensureDaemonAgentOwnerSettlement(() => true, { forHelper: true });
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: ELECTRON_DAEMON_BRANCH_NAMING_CLIENT_ID,
    authorityId: context.authorityId,
    interfaceKind: 'desktop',
    grants: [CORE_WORKTREE_BRANCH_NAMING_GRANTS.run],
  };
  const { client } = await getElectronDaemonConnections().get(
    caller,
    owner.signal,
  );
  if (!client.manifest.has('operations', 'core.worktree.branchNaming.run')) {
    throw new Error(
      'core-daemon does not advertise core.worktree.branchNaming.run.',
    );
  }
  const callSignal = signal
    ? AbortSignal.any([owner.signal, signal])
    : owner.signal;
  return client.instruction('core.worktree.branchNaming.run', params, {
    signal: callSignal,
  });
}
