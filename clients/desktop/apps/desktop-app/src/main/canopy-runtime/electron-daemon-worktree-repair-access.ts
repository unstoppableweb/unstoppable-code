import { randomUUID } from 'node:crypto';
import { CanopyClientError } from '@canopy/core-client';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  CoreWorktreeRepairParamsSchema,
  CoreWorktreeRepairResultSchema,
  isUnknownKeyedWriteOutcome,
  type CanopyErrorPayload,
  type CoreWorktreeRepairResult,
} from '@canopy/protocol/canopy-core';
import type { BackgroundServiceUnreachableReason } from '@canopy/desktop-shared/lib/background-service-status';
import type { WorkspaceRepairWorktreeRequest } from '@canopy/desktop-shared/types';
import { hostPlatform } from '../lib/daemon-workspace-metadata-route';
import type { DaemonWorktreeRepoMembershipClient } from '../lib/daemon-worktree-repo-membership-route';
import { daemonGitRequestExecution } from './daemon-git-environment';
import { isElectronDaemonPreForwardRefusal } from './electron-daemon-connection';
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

export const WORKTREE_REPAIR_DAEMON_UNAVAILABLE_CODE =
  'core.worktree.repair.daemonUnavailable';
export const WORKTREE_REPAIR_OUTCOME_UNKNOWN_CODE =
  'core.worktree.repair.outcomeUnknown';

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

function daemonUnavailable(
  reason:
    | BackgroundServiceUnreachableReason
    | 'latched'
    | 'not_forwarded'
    | 'operation_unadvertised',
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: WORKTREE_REPAIR_DAEMON_UNAVAILABLE_CODE,
    message: 'The background service is unavailable. Try again.',
    details: { reason, effects: 'none' },
    retry: { kind: 'same_request' },
  });
}

function mayHaveCompleted(idempotencyKey: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: WORKTREE_REPAIR_OUTCOME_UNKNOWN_CODE,
    message:
      'The worktree repair may have completed. Check the worktree before trying again.',
    details: { idempotencyKey, effects: 'unknown' },
    retry: { kind: 'after_refresh', resource: 'core.worktree.list' },
  });
}

function payloadOf(error: unknown): CanopyErrorPayload | null {
  return error instanceof CanopyClientError ||
    error instanceof CanopyOperationError
    ? error.payload
    : null;
}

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
  const { idempotencyKey } = params._meta;
  const pending = (async (): Promise<CoreWorktreeRepairResult> => {
    if (!options.reachable()) throw daemonUnavailable('latched');
    let client: DaemonWorktreeRepoMembershipClient;
    try {
      client = await options.session();
    } catch (error) {
      const reason = options.unreachableReason(error);
      if (reason === null) throw error;
      options.onFallback(reason);
      throw daemonUnavailable(reason);
    }
    if (!client.manifest.has('operations', 'core.worktree.repair'))
      throw daemonUnavailable('operation_unadvertised');
    const execution = daemonGitRequestExecution('repository-write', platform);
    try {
      let raw: unknown;
      try {
        raw = await client.instruction('core.worktree.repair', params, {
          signal: client.signal,
          execution,
        });
      } catch (error) {
        if (isElectronDaemonPreForwardRefusal(error))
          throw daemonUnavailable(
            options.unreachableReason(error) ?? 'not_forwarded',
          );
        if (client.signal.aborted) throw mayHaveCompleted(idempotencyKey);
        const payload = payloadOf(error);
        if (payload === null) throw mayHaveCompleted(idempotencyKey);
        if (isUnknownKeyedWriteOutcome(payload))
          throw mayHaveCompleted(idempotencyKey);
        throw error;
      }
      const parsed = CoreWorktreeRepairResultSchema.safeParse(raw);
      if (!parsed.success) throw mayHaveCompleted(idempotencyKey);
      const result = parsed.data;
      if (
        result.workspaceId !== workspaceId ||
        result.worktreeId !== worktreeId ||
        result.branchName !== branchName ||
        (result.createdAt === undefined) !==
          (result.completedBranchName === undefined)
      )
        throw mayHaveCompleted(idempotencyKey);
      return result;
    } finally {
      markDesktopW5ReadCacheDirty([{ kind: 'worktrees', workspaceId }]);
    }
  })();
  options.track(pending);
  return pending;
}
