import { randomUUID } from 'node:crypto';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  CoreWorktreeRepairParamsSchema,
  CoreWorktreeRepairResultSchema,
  type CoreWorktreeRepairResult,
} from '@canopy/protocol/canopy-core';
import type { WorkspaceRepairWorktreeRequest } from '@canopy/desktop-shared/types';
import {
  acquireDaemonSession,
  hostPlatform,
} from '../lib/daemon-workspace-metadata-route';
import type { DaemonWorktreeRepoMembershipClient } from '../lib/daemon-worktree-repo-membership-route';
import { daemonGitRequestExecution } from './daemon-git-environment';
import {
  workspaceMainRouteOptions,
  workspaceMainSession,
  type WorkspaceMainRouteOptions,
} from './electron-daemon-workspace-metadata-access';
import { markDesktopW5ReadCacheDirty } from './w5-read-cache-server';

export const DAEMON_WORKTREE_REPAIR_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

type RepairOptions =
  WorkspaceMainRouteOptions<DaemonWorktreeRepoMembershipClient>;
let active: RepairOptions | undefined;

export function registerDesktopDaemonWorktreeRepairRoute(
  track: (pending: Promise<unknown>) => void,
  session: RepairOptions['session'] = workspaceMainSession(
    'electron-main:worktree-repair',
    ['core.worktree.write'],
  ),
): () => void {
  const options = workspaceMainRouteOptions(session, track);
  active = options;
  return () => {
    if (active === options) active = undefined;
  };
}

function unavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message: 'Worktree repair is unavailable.',
    retry: { kind: 'never' },
  });
}

/** Only the local window's IPC uses this proven-peer session. Never replay a
 * lost answer by starting another repair in Electron. */
export async function repairWorktreeOnDaemon(
  request: WorkspaceRepairWorktreeRequest,
): Promise<CoreWorktreeRepairResult> {
  const options = active;
  const platform = hostPlatform();
  if (!options || !platform || !DAEMON_WORKTREE_REPAIR_PLATFORMS[platform])
    throw unavailable();
  const {
    workspaceId,
    worktreeId,
    branchName,
    existingBranch,
    restoreClaudeMd,
    trackedRepoBaseBranches,
  } = request;
  const params = CoreWorktreeRepairParamsSchema.parse({
    workspaceId,
    worktreeId,
    branchName,
    existingBranch,
    restoreClaudeMd: restoreClaudeMd ?? true,
    trackedRepoBaseBranches,
    _meta: { idempotencyKey: randomUUID() },
  });
  const pending = (async (): Promise<CoreWorktreeRepairResult> => {
    const client = await acquireDaemonSession(options, true);
    if (!client?.manifest.has('operations', 'core.worktree.repair'))
      throw unavailable();
    try {
      const result = CoreWorktreeRepairResultSchema.parse(
        await client.instruction('core.worktree.repair', params, {
          signal: client.signal,
          execution: daemonGitRequestExecution('repository-write', platform),
        }),
      );
      if (
        result.workspaceId !== workspaceId ||
        result.worktreeId !== worktreeId ||
        result.branchName !== branchName ||
        (result.createdAt === undefined) !==
          (result.completedBranchName === undefined)
      )
        throw unavailable();
      return result;
    } finally {
      // A completion can have committed even if the answer was lost.
      markDesktopW5ReadCacheDirty([{ kind: 'worktrees', workspaceId }]);
    }
  })();
  options.track(pending);
  return pending;
}
