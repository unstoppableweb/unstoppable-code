import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  assertNoLiveDelegationsInWorkspace,
  assertNoLiveDelegationsInWorktree,
  assertWorkspaceCanBeRemoved,
  assertWorktreeCanBeRemoved,
} from '@canopy/core-runtime/node/agent/session';
import {
  STANDALONE_CHAT_PROJECT_ID,
  type ProjectDeletionDiscardDescription,
  type WorktreeDiscardDescription,
  type WorktreeDiscardResult,
} from '@canopy/desktop-shared/types';
import {
  CORE_WORKTREE_DISCARD_GRANTS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import {
  daemonUnreachableReason,
  markUnreachable,
} from '../canopy-runtime/electron-daemon-connection';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import { acquireWorkspaceDeletionLease } from '../services/split-lock-service';
import { inFlightDestructiveOperationIds } from './w5-destructive-recovery';

/*
 * CAN-9912 L6: Electron main's daemon route for:
 * - `workspace:delete-discard-describe` -> `core.workspace.delete.discard.describe` (Path B wired)
 * - `worktree:discard-describe` -> `core.worktree.discard.describe` (Path C ready)
 * - `worktree:discard` -> `core.worktree.discard` (Path C ready)
 *
 * All three operations run on `core-daemon` as the launching desktop's proven
 * peer across macOS, Linux, and Windows (`win32: true`) with zero in-process
 * fallback.
 */

export const DAEMON_WORKTREE_DISCARD_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

export const DAEMON_WORKTREE_DISCARD_CLIENT_ID =
  'electron-main:worktree-discard';
export const DAEMON_WORKTREE_DISCARD_CALL_TIMEOUT_MS = 20_000;

const owner = new AbortController();

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

export function selectDaemonWorktreeDiscard(): boolean {
  const platform = hostPlatform();
  return (
    platform !== null && DAEMON_WORKTREE_DISCARD_PLATFORMS[platform] === true
  );
}

function unavailableError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message:
      "The app's background service is unavailable. Try again in a moment.",
    retry: { kind: 'same_request' },
  });
}

function refusedProjectDeletionDescription(
  workspaceId: string,
): ProjectDeletionDiscardDescription {
  return { version: 1, workspaceId, status: 'refused', items: [] };
}

/**
 * Checks Electron main's live-process admission gates (active delegations,
 * live agent sessions, split/deletion lease) that remain host-local until
 * L2/L3/L6 finish migrating. Returns false if any gate refuses.
 */
function checkMainProcessWorkspaceDeletionLiveAdmission(
  workspaceId: string,
): boolean {
  try {
    assertNoLiveDelegationsInWorkspace(workspaceId);
    assertNoLiveDelegationsInWorktree(STANDALONE_CHAT_PROJECT_ID, workspaceId);
    assertWorkspaceCanBeRemoved(workspaceId);
    assertWorktreeCanBeRemoved(STANDALONE_CHAT_PROJECT_ID, workspaceId);
    acquireWorkspaceDeletionLease(workspaceId)();
    return true;
  } catch {
    return false;
  }
}

function handleRpcError(error: unknown): never {
  if (error instanceof CanopyClientError) {
    if (error.payload.kind === 'unavailable') {
      throw markUnreachable(error, 'connection_lost');
    }
    throw error;
  }
  const reason = daemonUnreachableReason(error);
  if (reason) throw markUnreachable(error, reason);
  throw error;
}

type WorktreeDiscardConnection = Awaited<
  ReturnType<ReturnType<typeof getElectronDaemonConnections>['get']>
>;

async function acquireWorktreeDiscardClient(
  grants: readonly CanopyCallerDescriptor['grants'][number][],
): Promise<WorktreeDiscardConnection> {
  if (!selectDaemonWorktreeDiscard()) {
    throw unavailableError();
  }
  const health = getElectronDaemonHealth();
  if (health.isLatched()) {
    throw unavailableError();
  }
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: DAEMON_WORKTREE_DISCARD_CLIENT_ID,
    authorityId,
    interfaceKind: 'desktop',
    grants: [...grants],
  };
  try {
    return await getElectronDaemonConnections().get(caller, owner.signal);
  } catch (error) {
    handleRpcError(error);
  }
}

export async function describeProjectDeletionDiscardThroughDaemon(
  workspaceId: string,
  options: { readonly retainedArchives?: boolean } = {},
): Promise<ProjectDeletionDiscardDescription> {
  if (!checkMainProcessWorkspaceDeletionLiveAdmission(workspaceId)) {
    return refusedProjectDeletionDescription(workspaceId);
  }
  const inFlightOperationIds = Array.from(inFlightDestructiveOperationIds());
  const connection = await acquireWorktreeDiscardClient([
    CORE_WORKTREE_DISCARD_GRANTS.describe,
  ]);
  const signal = AbortSignal.timeout(DAEMON_WORKTREE_DISCARD_CALL_TIMEOUT_MS);
  try {
    return await connection.client.instruction(
      'core.workspace.delete.discard.describe',
      {
        workspaceId,
        ...(options.retainedArchives === true
          ? { retainedArchives: true }
          : {}),
        ...(inFlightOperationIds.length > 0 ? { inFlightOperationIds } : {}),
      },
      { signal },
    );
  } catch (error) {
    handleRpcError(error);
  }
}

export async function describeWorktreeDiscardThroughDaemon(
  workspaceId: string,
  worktreeId: string,
  options: {
    readonly retainedArchives?: boolean;
    readonly ignoreInterruptedDeletion?: boolean;
  } = {},
): Promise<WorktreeDiscardDescription> {
  const inFlightOperationIds = Array.from(inFlightDestructiveOperationIds());
  const connection = await acquireWorktreeDiscardClient([
    CORE_WORKTREE_DISCARD_GRANTS.describe,
  ]);
  const signal = AbortSignal.timeout(DAEMON_WORKTREE_DISCARD_CALL_TIMEOUT_MS);
  try {
    return await connection.client.instruction(
      'core.worktree.discard.describe',
      {
        workspaceId,
        worktreeId,
        ...(options.retainedArchives === true
          ? { retainedArchives: true }
          : {}),
        ...(options.ignoreInterruptedDeletion === true
          ? { ignoreInterruptedDeletion: true }
          : {}),
        ...(inFlightOperationIds.length > 0 ? { inFlightOperationIds } : {}),
      },
      { signal },
    );
  } catch (error) {
    handleRpcError(error);
  }
}

export async function discardWorktreeThroughDaemon(request: {
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly confirmation: string;
  readonly retainedArchives?: boolean;
}): Promise<WorktreeDiscardResult> {
  const inFlightOperationIds = Array.from(inFlightDestructiveOperationIds());
  const connection = await acquireWorktreeDiscardClient([
    CORE_WORKTREE_DISCARD_GRANTS.execute,
  ]);
  const signal = AbortSignal.timeout(DAEMON_WORKTREE_DISCARD_CALL_TIMEOUT_MS);
  try {
    return await connection.client.instruction(
      'core.worktree.discard',
      {
        workspaceId: request.workspaceId,
        worktreeId: request.worktreeId,
        confirmation: request.confirmation,
        ...(request.retainedArchives === true
          ? { retainedArchives: true }
          : {}),
        ...(inFlightOperationIds.length > 0 ? { inFlightOperationIds } : {}),
      },
      { signal },
    );
  } catch (error) {
    handleRpcError(error);
  }
}
