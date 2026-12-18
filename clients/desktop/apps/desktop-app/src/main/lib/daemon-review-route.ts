import type { z } from 'zod';
import { CanopyClientError } from '@canopy/core-client';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { type PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  REVIEW_ERROR_CODES,
  type CanopyCallerDescriptor,
  type ReviewGetResultSchema,
  type ReviewScope,
} from '@canopy/protocol/canopy-core';
import {
  CODE_REVIEW_CHAT_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
  type WorkspaceType,
} from '@canopy/desktop-shared/types';
import {
  evaluateReadRoute,
  resolveReadRoutePlatform,
  type ReadRoutePlatform,
} from '../canopy-runtime/daemon-read-route-guard';
import type { CallerLifetimeSender } from '../canopy-runtime/electron-daemon-caller-lifetime';
import {
  daemonUnreachableReason,
  markUnreachable,
} from '../canopy-runtime/electron-daemon-connection';
import {
  getElectronDaemonCallerLifetime,
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import { daemonWorktreeReadUnavailable } from '../canopy-runtime/electron-daemon-worktree-access';
import { daemonGitRequestExecution } from '../canopy-runtime/daemon-git-environment';
import { logMainProcessWarn } from './main-process-logging';
import { getWorktreeDir } from './paths';
import { resolveWorktreeTargetIds } from './resolve-worktree';
import { readWorkspaceWorktrees } from './workspace-persistence';
import { getWorkspaceType, isMultiRepoWorkspace } from './workspace-registry';
import { listWorkspaceWorktreeRepoEntries } from './worktree-repo-entries';

/**
 * A window's code review read on the daemon (CAN-8939; Windows since
 * CAN-10349). On every host main asks the daemon for `core.review.get` on
 * the window's own session, with the Git environment main's own reads run
 * with, when every check passes before any daemon contact:
 *
 * - the shared read-route guard finds this exact window's trusted caller and
 *   a registered single-repo or multi-repo worktree (the caller identity is
 *   positive only: a Remote Control bridge, an agent action, the renderer
 *   relay and every other principal read in process, and the daemon is
 *   never asked);
 * - every repository the review covers has a tracked base branch on the
 *   worktree row, which is all the daemon serves.
 *
 * A selected read fails closed (CAN-9913 PR 7.11aa): a daemon latched or
 * found unreachable (its host setup included), a session that closes under
 * the read, and a read refused for a lapsed lease (`not_found`) answer
 * `unavailable` and read nothing in process. Fallback is an exact allowlist:
 * a daemon that doesn't serve the read (`capability_unavailable`) and the
 * daemon's own `core.review.untrackedBase` refusal, which guards a row edited
 * between main's check and the daemon's read. Each reads in process and logs
 * its reason and code only. Any other refusal, a fingerprint Git couldn't
 * produce completely among them, is the answer and never falls back.
 */

/** Which hosts send window review reads to the daemon. */
export const DAEMON_REVIEW_READ_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  // CAN-9905: Windows main is the proven peer of the daemon it spawned
  // (CAN-5771 D19, #13001). CAN-10349 qualified core.review.get on Windows in
  // READ_ROUTE_TABLE, so Windows window reads go to the daemon too.
  win32: true,
};

/** As the Git reads: the daemon's records hold none of these scopes. */
const EXCLUDED_WORKSPACES: ReadonlySet<string> = new Set([
  CODE_REVIEW_CHAT_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
]);
/** The daemon's recorded review host refuses cowork records. */
const ROUTED_WORKSPACE_TYPES: ReadonlySet<WorkspaceType> = new Set([
  'single-repo',
  'multi-repo',
]);

export type DaemonReviewGetResult = z.output<typeof ReviewGetResultSchema>;

/** The IPC event's sender: its id binds the caller, its document owns the session. */
export interface DaemonReviewRouteSender extends CallerLifetimeSender {
  readonly id: number;
}

/**
 * Local lookups only, never daemon contact: whether this window's read of
 * `scope` may leave for the daemon. The guard's alias resolution must keep
 * the ids, so the daemon reads the very scope the window named.
 */
export function selectDaemonReviewRead(
  scope: ReviewScope,
  caller: CanopyCallerDescriptor,
  senderId: number,
  platform: ReadRoutePlatform | null = resolveReadRoutePlatform(),
): boolean {
  if (platform === null || !DAEMON_REVIEW_READ_PLATFORMS[platform])
    return false;
  const target = evaluateReadRoute({
    operation: 'core.review.get',
    platform,
    caller,
    senderId,
    scope: { workspaceId: scope.projectId, worktreeId: scope.worktreeId },
    lookups: {
      resolveWorktreeTargetIds,
      workspaceType: getWorkspaceType,
      excludedWorkspaceIds: EXCLUDED_WORKSPACES,
      routedWorkspaceTypes: ROUTED_WORKSPACE_TYPES,
    },
  });
  return (
    target?.shape === 'worktree' &&
    target.workspaceId === scope.projectId &&
    target.worktreeId === scope.worktreeId
  );
}

/**
 * Whether every repository the review covers has a tracked base branch, read
 * from the worktree row the daemon reads too. Main's in-process read
 * resolves an untracked base from the remote's default branch, which the
 * daemon doesn't serve. Any failure reads in process.
 */
export async function everyReviewBaseTracked(
  scope: ReviewScope,
): Promise<boolean> {
  try {
    const row = (await readWorkspaceWorktrees(scope.projectId)).find(
      ({ uuid }) => uuid === scope.worktreeId,
    );
    if (!row) return false;
    if (!isMultiRepoWorkspace(scope.projectId))
      return Boolean(row.trackedBaseBranch);
    const tracked = row.trackedRepoBaseBranches ?? {};
    const entries = await listWorkspaceWorktreeRepoEntries(
      scope.projectId,
      getWorktreeDir(scope.projectId, scope.worktreeId),
    );
    return entries.every(
      ({ repoId }) =>
        Object.prototype.hasOwnProperty.call(tracked, repoId) &&
        Boolean(tracked[repoId]),
    );
  } catch {
    return false;
  }
}

async function getOnSession(
  scope: ReviewScope,
  caller: CanopyCallerDescriptor,
  sender: DaemonReviewRouteSender,
): Promise<DaemonReviewGetResult> {
  getElectronDaemonHealth().setConsumerEnabled('review_reads', true);
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch (error) {
    // Without a trusted host no daemon can start.
    throw markUnreachable(error, 'host_unavailable');
  }
  const owner = getElectronDaemonCallerLifetime().ownerFor(sender);
  const session = (
    await getElectronDaemonConnections().get({ ...caller, authorityId }, owner)
  ).client;
  // A daemon that holds no review read grant for this peer, such as one this
  // app attached to but did not launch, advertises none (as the archive list
  // route checks). It is never asked: its answer is the capability_unavailable
  // fallback below.
  if (!session.manifest.has('operations', 'core.review.get'))
    throw new CanopyOperationError({
      kind: 'capability_unavailable',
      message: 'The background service does not serve this review read.',
      retry: { kind: 'never' },
    });
  try {
    return await session.query(
      'core.review.get',
      { scope },
      // The patch's lazy fetch runs with main's repository read environment.
      { execution: daemonGitRequestExecution('repository-read') },
    );
  } catch (error) {
    throw session.signal.aborted && !owner.aborted
      ? markUnreachable(error, 'connection_lost')
      : error;
  }
}

/** The daemon's own untracked-base refusal, matched exactly. */
export function isUntrackedBaseRefusal(error: unknown): boolean {
  const payload =
    error instanceof CanopyClientError || error instanceof CanopyOperationError
      ? error.payload
      : undefined;
  const details: unknown = payload?.details;
  return (
    payload?.kind === 'unavailable' &&
    payload.code === REVIEW_ERROR_CODES.UNTRACKED_BASE &&
    typeof details === 'object' &&
    details !== null &&
    Object.keys(details).length === 1 &&
    Reflect.get(details, 'reason') === 'UNTRACKED_BASE'
  );
}

function isLapsedLease(error: unknown): boolean {
  return (
    (error instanceof CanopyClientError ||
      error instanceof CanopyOperationError) &&
    error.payload.kind === 'not_found'
  );
}

/** A daemon that doesn't serve the read, matched by kind only. */
function isCapabilityUnavailable(error: unknown): boolean {
  return (
    (error instanceof CanopyClientError ||
      error instanceof CanopyOperationError) &&
    error.payload.kind === 'capability_unavailable'
  );
}

/** Never the refusal's message, which can carry a path. */
function logFallback(reason: string, code?: string): void {
  logMainProcessWarn(
    '[review-reads] read in process',
    code === undefined ? { reason } : { reason, code },
  );
}

/**
 * A window's `core.review.get`: the daemon's answer when the read is selected
 * and every base is tracked, else `inProcess`. A selected read whose daemon
 * is out answers `unavailable` (CAN-9913 PR 7.11aa).
 */
export async function getReviewInDaemon(
  scope: ReviewScope,
  caller: CanopyCallerDescriptor,
  sender: DaemonReviewRouteSender,
  inProcess: () => Promise<DaemonReviewGetResult>,
): Promise<DaemonReviewGetResult> {
  if (!selectDaemonReviewRead(scope, caller, sender.id)) return inProcess();
  if (!(await everyReviewBaseTracked(scope))) return inProcess();
  if (getElectronDaemonHealth().isLatched())
    throw daemonWorktreeReadUnavailable();
  try {
    return await getOnSession(scope, caller, sender);
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('review_reads', reason);
      throw daemonWorktreeReadUnavailable();
    }
    // The read never answers not_found, so one means the session's lease
    // was gone when the daemon took the read.
    if (isLapsedLease(error)) throw daemonWorktreeReadUnavailable();
    // An addition to the exact allowlist in the module comment: a daemon
    // that doesn't serve the read (an older one, or one that advertises no
    // core.review.get to this peer) reads in process. Matched by kind only;
    // `internal`, with or without a code, and every other refusal stay the
    // answer.
    if (isCapabilityUnavailable(error)) {
      logFallback('capability_unavailable', 'capability_unavailable');
      return inProcess();
    }
    if (isUntrackedBaseRefusal(error)) {
      logFallback('untracked_base', REVIEW_ERROR_CODES.UNTRACKED_BASE);
      return inProcess();
    }
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
}
