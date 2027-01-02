import { createHash, randomUUID } from 'node:crypto';
import type { z } from 'zod';
import { CanopyClientError } from '@canopy/core-client';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  type CanopyHandlerContext,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import { reviewRecord } from '@canopy/core-runtime/node/review';
import { ReviewModelUnavailableError } from '@canopy/core-runtime/node/review/daemon-review-control';
import {
  REVIEW_ERROR_CODES,
  REVIEW_GRANTS,
  REVIEW_STATE_FAILURES,
  type CanopyCallerDescriptor,
  type CodeReviewRecord,
  type ReviewArmParams,
  type ReviewCommentReplyParams,
  type ReviewCommentUpsertParams,
  type ReviewGetResultSchema,
  type ReviewScope,
  type ReviewStateFailure,
} from '@canopy/protocol/canopy-core';
import {
  CODE_REVIEW_CHAT_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
  isReviewCommentThread,
  type CodeReviewFile,
  type CodeReviewGenerationResult,
  type CodeReviewModalOpenRequest,
  type ReviewCommentThread,
  type WorkspaceType,
} from '@canopy/desktop-shared/types';
import {
  evaluateReadRoute,
  resolveReadRoutePlatform,
} from '../canopy-runtime/daemon-read-route-guard';
import {
  isDaemonRoutableCaller,
  isDaemonRoutableWindowSender,
} from '../canopy-runtime/daemon-routable-caller';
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
import {
  isDaemonOwnerClaimUnsupported,
  isDaemonOwnerRefusedForGood,
} from '../canopy-runtime/electron-daemon-owner';
import { daemonWorktreeReadUnavailable } from '../canopy-runtime/electron-daemon-worktree-access';
import { daemonGitRequestExecution } from '../canopy-runtime/daemon-git-environment';
import type * as CoreReviewScheduler from '../canopy-runtime/core-review-scheduler';
import {
  desktopReviewOperations,
  type ReviewCommentReply,
  type ReviewCommentsUpsert,
} from '../canopy-runtime/review-operations';
import {
  publishDispatchedReviewChange,
  type DispatchedReviewChange,
} from '../canopy-runtime/review-update-publisher';
import {
  ensureDaemonPipelineOwnerSettlement,
  onDaemonPipelineOwnerClosed,
  onDaemonPipelineOwnerOpened,
  setDaemonPipelineOwnerScopeHandler,
} from '../pipelines/daemon-pipeline-owner';
import { CodeReviewStateAdmissionError } from './code-review-persistence';
import { logMainProcessWarn } from './main-process-logging';
import { getWorktreeDir } from './paths';
import { resolveWorktreeTargetIds } from './resolve-worktree';
import { readWorkspaceWorktrees } from './workspace-persistence';
import { getWorkspaceType, isMultiRepoWorkspace } from './workspace-registry';
import { listWorkspaceWorktreeRepoEntries } from './worktree-repo-entries';

export const DAEMON_REVIEW_READ_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

const EXCLUDED_WORKSPACES: ReadonlySet<string> = new Set([
  CODE_REVIEW_CHAT_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
]);
const ROUTED_WORKSPACE_TYPES: ReadonlySet<WorkspaceType> = new Set([
  'single-repo',
  'multi-repo',
]);

export type DaemonReviewGetResult = z.output<typeof ReviewGetResultSchema>;

export interface DaemonReviewRouteSender extends CallerLifetimeSender {
  readonly id: number;
}

export function selectDaemonReviewRead(
  scope: ReviewScope,
  caller: CanopyCallerDescriptor,
  senderId: number,
): boolean {
  const platform = resolveReadRoutePlatform();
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
    throw markUnreachable(error, 'host_unavailable');
  }
  const owner = getElectronDaemonCallerLifetime().ownerFor(sender);
  const session = (
    await getElectronDaemonConnections().get({ ...caller, authorityId }, owner)
  ).client;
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
      { execution: daemonGitRequestExecution('repository-read') },
    );
  } catch (error) {
    throw session.signal.aborted && !owner.aborted
      ? markUnreachable(error, 'connection_lost')
      : error;
  }
}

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
    error.payload.kind === 'not_found' &&
    error.payload.code !== REVIEW_ERROR_CODES.THREAD_NOT_FOUND
  );
}

function isCapabilityUnavailable(error: unknown): boolean {
  return (
    (error instanceof CanopyClientError ||
      error instanceof CanopyOperationError) &&
    error.payload.kind === 'capability_unavailable'
  );
}

function logFallback(reason: string, code?: string): void {
  logMainProcessWarn(
    '[review-reads] read in process',
    code === undefined ? { reason } : { reason, code },
  );
}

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
    if (isLapsedLease(error)) throw daemonWorktreeReadUnavailable();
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

export const DAEMON_REVIEW_CONTROL_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

const REVIEW_CONTROL_CLIENT_INSTANCE_ID = 'electron-main:review';
const PUBLIC_REVIEW_REFRESH_ERROR = 'Unable to generate diagrams.';
const OWNER_REVIEW_JSON_MAX_CHARS = 4_194_304;
const LEASE_SYNC_RETRY_MS = 2_000;
const REVIEW_STATE_FAILURE_SET: ReadonlySet<string> = new Set(
  REVIEW_STATE_FAILURES,
);

interface ReviewLeaseEntry {
  readonly scope: ReviewScope;
  readonly generation: number;
  readonly consumerId?: string;
}

const controlLifetime = new AbortController();
let ownerHandlerInstalled = false;
let ownerWatchInstalled = false;
let resyncRetryTimer: ReturnType<typeof setTimeout> | null = null;
const viewOpenChains = new Map<string, Promise<void>>();
const leaseGenerations = new Map<string, number>();
const activeOpenLeases = new Map<string, ReviewLeaseEntry>();
const pendingCloseLeases = new Map<string, ReviewLeaseEntry>();
const leasesNeedingResync = new Set<string>();
const inProcessOpenLeases = new Set<string>();

function reviewControlDown(): boolean {
  const platform = resolveReadRoutePlatform();
  return (
    platform === null ||
    !DAEMON_REVIEW_CONTROL_PLATFORMS[platform] ||
    getElectronDaemonHealth().isLatched()
  );
}

function isReviewStateFailure(value: unknown): value is ReviewStateFailure {
  return typeof value === 'string' && REVIEW_STATE_FAILURE_SET.has(value);
}

function damagedStateFromError(
  scope: ReviewScope,
  error: unknown,
): CodeReviewStateAdmissionError | null {
  const payload =
    error instanceof CanopyClientError || error instanceof CanopyOperationError
      ? error.payload
      : undefined;
  if (payload?.code !== REVIEW_ERROR_CODES.DAMAGED_STATE) return null;
  const details: unknown = payload.details;
  const stateFailure: unknown =
    typeof details === 'object' && details !== null
      ? Reflect.get(details, 'stateFailure')
      : undefined;
  if (!isReviewStateFailure(stateFailure)) return null;
  return new CodeReviewStateAdmissionError(
    scope.projectId,
    scope.worktreeId,
    '',
    stateFailure,
  );
}

function isModelUnavailableRefusal(error: unknown): boolean {
  const payload =
    error instanceof CanopyClientError || error instanceof CanopyOperationError
      ? error.payload
      : undefined;
  return payload?.code === REVIEW_ERROR_CODES.MODEL_UNAVAILABLE;
}

function logControlFallback(operation: string, reason: string): void {
  logMainProcessWarn('[review-control] ran in process', { operation, reason });
}

function leaseKeyOf(
  scope: ReviewScope,
  consumerId: string | undefined,
): string {
  return `${scope.projectId}/${scope.worktreeId}/${consumerId !== undefined ? `id:${consumerId}` : 'legacy'}`;
}

function enqueueLeaseStep<T>(
  leaseKey: string,
  step: () => Promise<T>,
): Promise<T> {
  const previous = viewOpenChains.get(leaseKey) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(step);
  const settled = next.then(
    () => undefined,
    () => undefined,
  );
  viewOpenChains.set(leaseKey, settled);
  void settled.finally(() => {
    if (viewOpenChains.get(leaseKey) === settled)
      viewOpenChains.delete(leaseKey);
  });
  return next;
}

async function connectReviewControlSession(): Promise<
  Awaited<
    ReturnType<ReturnType<typeof getElectronDaemonConnections>['get']>
  >['client']
> {
  getElectronDaemonHealth().setConsumerEnabled('review_reads', true);
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  return (
    await getElectronDaemonConnections().get(
      {
        principalId: 'local-desktop-user',
        clientInstanceId: REVIEW_CONTROL_CLIENT_INSTANCE_ID,
        authorityId,
        interfaceKind: 'desktop',
        grants: [REVIEW_GRANTS.write],
      },
      controlLifetime.signal,
    )
  ).client;
}

function isConfirmedOwnerCapabilityUnavailable(error: unknown): boolean {
  return (
    isCapabilityUnavailable(error) ||
    isDaemonOwnerRefusedForGood(error) ||
    isDaemonOwnerClaimUnsupported(error)
  );
}

async function ensureReviewOwnerSettlement(): Promise<void> {
  try {
    await ensureDaemonPipelineOwnerSettlement();
  } catch (error) {
    if (isConfirmedOwnerCapabilityUnavailable(error)) {
      throw new CanopyOperationError(
        {
          kind: 'capability_unavailable',
          message: 'This process is not the background service owner.',
          retry: { kind: 'never' },
        },
        error,
      );
    }
    throw daemonUnreachableReason(error) !== null
      ? error
      : markUnreachable(error, 'start_failed');
  }
}

function cleanupLeaseGeneration(leaseKey: string, generation: number): void {
  if (
    leaseGenerations.get(leaseKey) === generation &&
    !activeOpenLeases.has(leaseKey) &&
    !pendingCloseLeases.has(leaseKey) &&
    !inProcessOpenLeases.has(leaseKey)
  ) {
    leaseGenerations.delete(leaseKey);
  }
}

function clearLeaseSyncRetry(): void {
  if (resyncRetryTimer !== null) {
    clearTimeout(resyncRetryTimer);
    resyncRetryTimer = null;
  }
}

function scheduleLeaseSyncRetry(): void {
  if (
    resyncRetryTimer !== null ||
    controlLifetime.signal.aborted ||
    (leasesNeedingResync.size === 0 && pendingCloseLeases.size === 0)
  ) {
    return;
  }
  resyncRetryTimer = setTimeout(() => {
    resyncRetryTimer = null;
    flushLeaseSync();
  }, LEASE_SYNC_RETRY_MS);
  resyncRetryTimer.unref?.();
}

function flushLeaseSync(): void {
  clearLeaseSyncRetry();
  for (const [leaseKey, entry] of Array.from(pendingCloseLeases.entries())) {
    void enqueueLeaseStep(leaseKey, async () => {
      if (pendingCloseLeases.get(leaseKey) !== entry) return;
      if (getElectronDaemonHealth().isLatched()) {
        scheduleLeaseSyncRetry();
        return;
      }
      try {
        const session = await connectReviewControlSession();
        if (!session.manifest.has('operations', 'core.review.view.setOpen')) {
          if (pendingCloseLeases.get(leaseKey) === entry) {
            pendingCloseLeases.delete(leaseKey);
            cleanupLeaseGeneration(leaseKey, entry.generation);
          }
          return;
        }
        if (pendingCloseLeases.get(leaseKey) !== entry) return;
        await session.instruction('core.review.view.setOpen', {
          scope: entry.scope,
          open: false,
          ...(entry.consumerId !== undefined
            ? { consumerId: entry.consumerId }
            : {}),
        });
        if (pendingCloseLeases.get(leaseKey) === entry) {
          pendingCloseLeases.delete(leaseKey);
          cleanupLeaseGeneration(leaseKey, entry.generation);
        }
      } catch (error) {
        if (isCapabilityUnavailable(error)) {
          if (pendingCloseLeases.get(leaseKey) === entry) {
            pendingCloseLeases.delete(leaseKey);
            cleanupLeaseGeneration(leaseKey, entry.generation);
          }
          return;
        }
        if (pendingCloseLeases.get(leaseKey) === entry) {
          scheduleLeaseSyncRetry();
        }
      }
    });
  }

  for (const leaseKey of Array.from(leasesNeedingResync)) {
    const entry = activeOpenLeases.get(leaseKey);
    if (!entry) {
      leasesNeedingResync.delete(leaseKey);
      continue;
    }
    void enqueueLeaseStep(leaseKey, async () => {
      if (
        activeOpenLeases.get(leaseKey) !== entry ||
        !leasesNeedingResync.has(leaseKey)
      )
        return;
      if (getElectronDaemonHealth().isLatched()) {
        scheduleLeaseSyncRetry();
        return;
      }
      try {
        const session = await connectReviewControlSession();
        if (!session.manifest.has('operations', 'core.review.view.setOpen')) {
          leasesNeedingResync.delete(leaseKey);
          if (activeOpenLeases.get(leaseKey) === entry) {
            activeOpenLeases.delete(leaseKey);
            cleanupLeaseGeneration(leaseKey, entry.generation);
          }
          return;
        }
        await ensureReviewOwnerSettlement();
        if (
          activeOpenLeases.get(leaseKey) !== entry ||
          !leasesNeedingResync.has(leaseKey)
        )
          return;
        await session.instruction('core.review.view.setOpen', {
          scope: entry.scope,
          open: true,
          ...(entry.consumerId !== undefined
            ? { consumerId: entry.consumerId }
            : {}),
        });
        if (activeOpenLeases.get(leaseKey) === entry) {
          leasesNeedingResync.delete(leaseKey);
        }
      } catch (error) {
        if (isCapabilityUnavailable(error)) {
          leasesNeedingResync.delete(leaseKey);
          if (activeOpenLeases.get(leaseKey) === entry) {
            activeOpenLeases.delete(leaseKey);
            cleanupLeaseGeneration(leaseKey, entry.generation);
          }
          return;
        }
        if (activeOpenLeases.get(leaseKey) === entry) {
          scheduleLeaseSyncRetry();
        }
      }
    });
  }
}

interface CodeReviewOwnerHandlers {
  refresh(
    scope: ReviewScope,
    signal: AbortSignal,
  ): Promise<CodeReviewGenerationResult>;
  noteActivity(scope: ReviewScope): void | Promise<void>;
  arm(
    scope: ReviewScope,
    signal: AbortSignal,
  ): Promise<CodeReviewGenerationResult>;
  upsertComments(input: ReviewCommentsUpsert): Promise<CodeReviewFile>;
  replyComment(input: ReviewCommentReply): Promise<CodeReviewFile | null>;
  isStopped(scope: ReviewScope): boolean;
  publish(change: DispatchedReviewChange): Promise<void>;
}

function loadReviewScheduler(): Promise<typeof CoreReviewScheduler> {
  return import('../canopy-runtime/core-review-scheduler');
}

const ownerHandlers: CodeReviewOwnerHandlers = {
  refresh: async (scope, signal) => {
    const { requestManualCodeReviewRefresh } = await loadReviewScheduler();
    return requestManualCodeReviewRefresh(scope, () => null, signal);
  },
  noteActivity: async (scope) => {
    const scheduler = await loadReviewScheduler();
    scheduler.noteWorktreeActivityForCodeReview(
      scope.projectId,
      scope.worktreeId,
      () => null,
    );
  },
  arm: async (scope, signal) => {
    const { armCodeReview } = await loadReviewScheduler();
    return armCodeReview(scope, () => null, signal);
  },
  upsertComments: (input) => desktopReviewOperations.upsertComments(input),
  replyComment: (input) => desktopReviewOperations.reply(input),
  isStopped: (scope) => desktopReviewOperations.stopped(scope),
  publish: (change) => publishDispatchedReviewChange(change),
};

function parseOwnerThreads(
  threads: readonly unknown[],
): ReviewCommentThread[] | null {
  const result: ReviewCommentThread[] = [];
  for (const thread of threads) {
    if (!isReviewCommentThread(thread)) return null;
    result.push(thread);
  }
  return result;
}

export function serveCodeReviewOwnerRequests(): void {
  const BAD = { status: 'failure' as const, failureReason: null, outputs: {} };
  setDaemonPipelineOwnerScopeHandler(
    'core:review',
    async ({ request }, signal) => {
      if (request.action === 'owner.review.refresh') {
        if (signal.aborted) {
          return {
            result: {
              ...BAD,
              message: 'Code review refresh cancelled.',
            },
          };
        }
        try {
          const result = await ownerHandlers.refresh(request.scope, signal);
          if (signal.aborted) {
            return {
              result: {
                ...BAD,
                message: 'Code review refresh cancelled.',
              },
            };
          }
          if (result.status === 'error') {
            logMainProcessWarn(
              '[review-control] owner refresh completed with errors',
              {
                projectId: request.scope.projectId,
                worktreeId: request.scope.worktreeId,
              },
            );
          }
          return {
            result: {
              status: 'owner',
              value: {
                kind: 'review.refresh',
                outcome: 'result',
                status: result.status,
                ...(result.status === 'error'
                  ? { error: PUBLIC_REVIEW_REFRESH_ERROR }
                  : {}),
              },
            },
          };
        } catch (error) {
          if (signal.aborted) {
            return {
              result: {
                ...BAD,
                message: 'Code review refresh cancelled.',
              },
            };
          }
          if (error instanceof CodeReviewStateAdmissionError) {
            return {
              result: {
                status: 'owner',
                value: {
                  kind: 'review.refresh',
                  outcome: 'refused',
                  reason: 'DAMAGED_STATE',
                  stateFailure: error.reason,
                },
              },
            };
          }
          if (error instanceof ReviewModelUnavailableError) {
            return {
              result: {
                status: 'owner',
                value: {
                  kind: 'review.refresh',
                  outcome: 'refused',
                  reason: 'MODEL_UNAVAILABLE',
                },
              },
            };
          }
          logMainProcessWarn('[review-control] owner refresh failed', {
            error: error instanceof Error ? error.name : 'unknown',
          });
          return {
            result: {
              status: 'owner',
              value: { kind: 'review.refresh', outcome: 'failed' },
            },
          };
        }
      }
      if (request.action === 'owner.review.arm') {
        if (signal.aborted) {
          return {
            result: {
              ...BAD,
              message: 'Code review arming cancelled.',
            },
          };
        }
        try {
          const result = await ownerHandlers.arm(request.scope, signal);
          if (signal.aborted) {
            return {
              result: {
                ...BAD,
                message: 'Code review arming cancelled.',
              },
            };
          }
          if (result.status === 'error') {
            logMainProcessWarn(
              '[review-control] owner arm completed with errors',
              {
                projectId: request.scope.projectId,
                worktreeId: request.scope.worktreeId,
              },
            );
          }
          return {
            result: {
              status: 'owner',
              value: {
                kind: 'review.arm',
                outcome: 'result',
                status: result.status,
                ...(result.status === 'error'
                  ? { error: PUBLIC_REVIEW_REFRESH_ERROR }
                  : {}),
              },
            },
          };
        } catch (error) {
          if (signal.aborted) {
            return {
              result: {
                ...BAD,
                message: 'Code review arming cancelled.',
              },
            };
          }
          if (error instanceof CodeReviewStateAdmissionError) {
            return {
              result: {
                status: 'owner',
                value: {
                  kind: 'review.arm',
                  outcome: 'refused',
                  reason: 'DAMAGED_STATE',
                  stateFailure: error.reason,
                },
              },
            };
          }
          if (error instanceof ReviewModelUnavailableError) {
            return {
              result: {
                status: 'owner',
                value: {
                  kind: 'review.arm',
                  outcome: 'refused',
                  reason: 'MODEL_UNAVAILABLE',
                },
              },
            };
          }
          if (ownerHandlers.isStopped(request.scope)) {
            return {
              result: {
                status: 'owner',
                value: {
                  kind: 'review.arm',
                  outcome: 'refused',
                  reason: 'STOPPED',
                },
              },
            };
          }
          logMainProcessWarn('[review-control] owner arm failed', {
            error: error instanceof Error ? error.name : 'unknown',
          });
          return {
            result: {
              status: 'owner',
              value: { kind: 'review.arm', outcome: 'failed' },
            },
          };
        }
      }
      if (request.action === 'owner.review.comment.upsert') {
        if (signal.aborted) {
          return {
            result: {
              ...BAD,
              message: 'Code review comment save cancelled.',
            },
          };
        }
        const commentThreads = parseOwnerThreads(request.commentThreads);
        const baseCommentThreads =
          request.baseCommentThreads === undefined
            ? undefined
            : parseOwnerThreads(request.baseCommentThreads);
        if (commentThreads === null || baseCommentThreads === null) {
          return {
            result: {
              status: 'owner',
              value: {
                kind: 'review.comment.upsert',
                outcome: 'refused',
                reason: 'INVALID_THREAD',
              },
            },
          };
        }
        if (ownerHandlers.isStopped(request.scope)) {
          return {
            result: {
              status: 'owner',
              value: {
                kind: 'review.comment.upsert',
                outcome: 'refused',
                reason: 'STOPPED',
              },
            },
          };
        }
        try {
          const saved = await ownerHandlers.upsertComments({
            scope: request.scope,
            commentThreads,
            ...(request.baseCommentThreadIds === undefined
              ? {}
              : { baseCommentThreadIds: request.baseCommentThreadIds }),
            ...(baseCommentThreads === undefined ? {} : { baseCommentThreads }),
          });
          await ownerHandlers.publish({ scope: request.scope, review: saved });
          const reviewJson = JSON.stringify(reviewRecord(saved).review);
          if (reviewJson.length > OWNER_REVIEW_JSON_MAX_CHARS) {
            logMainProcessWarn(
              '[review-control] owner comment upsert exceeded wire limit',
              {
                projectId: request.scope.projectId,
                worktreeId: request.scope.worktreeId,
              },
            );
            return {
              result: {
                status: 'owner',
                value: { kind: 'review.comment.upsert', outcome: 'failed' },
              },
            };
          }
          return {
            result: {
              status: 'owner',
              value: {
                kind: 'review.comment.upsert',
                outcome: 'result',
                reviewJson,
              },
            },
          };
        } catch (error) {
          if (error instanceof CodeReviewStateAdmissionError) {
            return {
              result: {
                status: 'owner',
                value: {
                  kind: 'review.comment.upsert',
                  outcome: 'refused',
                  reason: 'DAMAGED_STATE',
                  stateFailure: error.reason,
                },
              },
            };
          }
          if (ownerHandlers.isStopped(request.scope)) {
            return {
              result: {
                status: 'owner',
                value: {
                  kind: 'review.comment.upsert',
                  outcome: 'refused',
                  reason: 'STOPPED',
                },
              },
            };
          }
          logMainProcessWarn('[review-control] owner comment upsert failed', {
            error: error instanceof Error ? error.name : 'unknown',
          });
          return {
            result: {
              status: 'owner',
              value: { kind: 'review.comment.upsert', outcome: 'failed' },
            },
          };
        }
      }
      if (request.action === 'owner.review.comment.reply') {
        if (signal.aborted) {
          return {
            result: {
              ...BAD,
              message: 'Code review comment reply cancelled.',
            },
          };
        }
        if (ownerHandlers.isStopped(request.scope)) {
          return {
            result: {
              status: 'owner',
              value: {
                kind: 'review.comment.reply',
                outcome: 'refused',
                reason: 'STOPPED',
              },
            },
          };
        }
        try {
          const saved = await ownerHandlers.replyComment({
            scope: request.scope,
            threadId: request.threadId,
            body: request.body,
            ...(request.resolve === undefined
              ? {}
              : { resolve: request.resolve }),
          });
          if (!saved) {
            return {
              result: {
                status: 'owner',
                value: {
                  kind: 'review.comment.reply',
                  outcome: 'refused',
                  reason: ownerHandlers.isStopped(request.scope)
                    ? 'STOPPED'
                    : 'THREAD_NOT_FOUND',
                },
              },
            };
          }
          await ownerHandlers.publish({ scope: request.scope, review: saved });
          const reviewJson = JSON.stringify(reviewRecord(saved).review);
          if (reviewJson.length > OWNER_REVIEW_JSON_MAX_CHARS) {
            logMainProcessWarn(
              '[review-control] owner comment reply exceeded wire limit',
              {
                projectId: request.scope.projectId,
                worktreeId: request.scope.worktreeId,
              },
            );
            return {
              result: {
                status: 'owner',
                value: { kind: 'review.comment.reply', outcome: 'failed' },
              },
            };
          }
          return {
            result: {
              status: 'owner',
              value: {
                kind: 'review.comment.reply',
                outcome: 'result',
                reviewJson,
              },
            },
          };
        } catch (error) {
          if (error instanceof CodeReviewStateAdmissionError) {
            return {
              result: {
                status: 'owner',
                value: {
                  kind: 'review.comment.reply',
                  outcome: 'refused',
                  reason: 'DAMAGED_STATE',
                  stateFailure: error.reason,
                },
              },
            };
          }
          if (ownerHandlers.isStopped(request.scope)) {
            return {
              result: {
                status: 'owner',
                value: {
                  kind: 'review.comment.reply',
                  outcome: 'refused',
                  reason: 'STOPPED',
                },
              },
            };
          }
          logMainProcessWarn('[review-control] owner comment reply failed', {
            error: error instanceof Error ? error.name : 'unknown',
          });
          return {
            result: {
              status: 'owner',
              value: { kind: 'review.comment.reply', outcome: 'failed' },
            },
          };
        }
      }
      if (request.action === 'owner.review.pollTick') {
        if (signal.aborted) {
          return {
            result: {
              ...BAD,
              message: 'Code review poll cancelled.',
            },
          };
        }
        for (const scope of request.scopes)
          await ownerHandlers.noteActivity(scope);
        return {
          result: {
            status: 'owner',
            value: {
              kind: 'review.pollTick',
              acknowledged: request.scopes.length,
            },
          },
        };
      }
      return {
        result: {
          ...BAD,
          message: `Unsupported review request ${request.action}.`,
        },
      };
    },
  );
  ownerHandlerInstalled = true;
  if (!ownerWatchInstalled) {
    onDaemonPipelineOwnerClosed(() => {
      for (const leaseKey of activeOpenLeases.keys())
        leasesNeedingResync.add(leaseKey);
      for (const [leaseKey, entry] of Array.from(
        pendingCloseLeases.entries(),
      )) {
        pendingCloseLeases.delete(leaseKey);
        cleanupLeaseGeneration(leaseKey, entry.generation);
      }
    });
    onDaemonPipelineOwnerOpened(() => {
      if (leasesNeedingResync.size > 0 || pendingCloseLeases.size > 0)
        flushLeaseSync();
    });
    getElectronDaemonHealth().onStatusChanged((status) => {
      if (
        status.state === 'ok' &&
        (leasesNeedingResync.size > 0 || pendingCloseLeases.size > 0)
      ) {
        flushLeaseSync();
      }
    });
    ownerWatchInstalled = true;
  }
}

function ensureOwnerHandlerInstalled(): void {
  if (!ownerHandlerInstalled) serveCodeReviewOwnerRequests();
}

export async function createReviewInDaemon(
  scope: ReviewScope,
  caller: CanopyCallerDescriptor,
  sender: DaemonReviewRouteSender,
  inProcess: () => Promise<CodeReviewGenerationResult>,
): Promise<CodeReviewGenerationResult> {
  if (!isDaemonRoutableWindowSender(caller, sender.id)) return inProcess();
  if (reviewControlDown()) throw daemonWorktreeReadUnavailable();
  ensureOwnerHandlerInstalled();
  try {
    const session = await connectReviewControlSession();
    if (!session.manifest.has('operations', 'core.review.create')) {
      throw new CanopyOperationError({
        kind: 'capability_unavailable',
        message:
          'The background service does not serve code review generation.',
        retry: { kind: 'never' },
      });
    }
    await ensureReviewOwnerSettlement();
    try {
      return await session.instruction(
        'core.review.create',
        { scope },
        { metadata: { idempotencyKey: randomUUID() } },
      );
    } catch (error) {
      throw session.signal.aborted && !controlLifetime.signal.aborted
        ? markUnreachable(error, 'connection_lost')
        : error;
    }
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('review_reads', reason);
      throw daemonWorktreeReadUnavailable();
    }
    if (isLapsedLease(error)) throw daemonWorktreeReadUnavailable();
    if (isCapabilityUnavailable(error)) {
      logControlFallback('create', 'capability_unavailable');
      return inProcess();
    }
    const damaged = damagedStateFromError(scope, error);
    if (damaged !== null) throw damaged;
    if (isModelUnavailableRefusal(error)) {
      const message =
        error instanceof CanopyClientError ||
        error instanceof CanopyOperationError
          ? error.payload.message
          : undefined;
      throw new ReviewModelUnavailableError(message);
    }
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
}

export async function setReviewViewOpenInDaemon(
  request: CodeReviewModalOpenRequest,
  caller: CanopyCallerDescriptor,
  sender: DaemonReviewRouteSender,
  inProcess: () => void,
): Promise<void> {
  if (!isDaemonRoutableWindowSender(caller, sender.id)) {
    inProcess();
    return;
  }
  const scope: ReviewScope = {
    projectId: request.projectId,
    worktreeId: request.worktreeId,
  };
  const leaseKey = leaseKeyOf(scope, request.consumerId);
  const generation = (leaseGenerations.get(leaseKey) ?? 0) + 1;
  leaseGenerations.set(leaseKey, generation);
  const entry: ReviewLeaseEntry = {
    scope,
    generation,
    ...(request.consumerId !== undefined
      ? { consumerId: request.consumerId }
      : {}),
  };
  if (request.open) {
    pendingCloseLeases.delete(leaseKey);
  } else {
    activeOpenLeases.delete(leaseKey);
    leasesNeedingResync.delete(leaseKey);
    if (!inProcessOpenLeases.has(leaseKey)) {
      pendingCloseLeases.set(leaseKey, entry);
    }
  }
  await enqueueLeaseStep(leaseKey, async () => {
    let openSentToDaemon = false;
    try {
      if (!request.open && inProcessOpenLeases.has(leaseKey)) {
        inProcessOpenLeases.delete(leaseKey);
        if (pendingCloseLeases.get(leaseKey) === entry) {
          pendingCloseLeases.delete(leaseKey);
        }
        inProcess();
        return;
      }
      if (reviewControlDown()) throw daemonWorktreeReadUnavailable();
      ensureOwnerHandlerInstalled();
      const session = await connectReviewControlSession();
      if (!session.manifest.has('operations', 'core.review.view.setOpen')) {
        throw new CanopyOperationError({
          kind: 'capability_unavailable',
          message:
            'The background service does not serve code review view tracking.',
          retry: { kind: 'never' },
        });
      }
      if (request.open) await ensureReviewOwnerSettlement();
      try {
        if (request.open) openSentToDaemon = true;
        await session.instruction('core.review.view.setOpen', {
          scope,
          open: request.open,
          ...(request.consumerId !== undefined
            ? { consumerId: request.consumerId }
            : {}),
        });
      } catch (error) {
        throw session.signal.aborted && !controlLifetime.signal.aborted
          ? markUnreachable(error, 'connection_lost')
          : error;
      }
      if (request.open) {
        inProcessOpenLeases.delete(leaseKey);
        if (leaseGenerations.get(leaseKey) === generation) {
          activeOpenLeases.set(leaseKey, entry);
          leasesNeedingResync.delete(leaseKey);
        }
      } else if (pendingCloseLeases.get(leaseKey) === entry) {
        pendingCloseLeases.delete(leaseKey);
      }
    } catch (error) {
      if (isCapabilityUnavailable(error)) {
        if (request.open) {
          inProcessOpenLeases.add(leaseKey);
        } else {
          inProcessOpenLeases.delete(leaseKey);
          if (pendingCloseLeases.get(leaseKey) === entry) {
            pendingCloseLeases.delete(leaseKey);
          }
        }
        logControlFallback('view_set_open', 'capability_unavailable');
        inProcess();
        return;
      }
      if (!request.open && pendingCloseLeases.get(leaseKey) === entry) {
        scheduleLeaseSyncRetry();
      }
      const reason = daemonUnreachableReason(error);
      if (
        request.open &&
        openSentToDaemon &&
        reason === 'connection_lost' &&
        leaseGenerations.get(leaseKey) === generation
      ) {
        pendingCloseLeases.set(leaseKey, entry);
        scheduleLeaseSyncRetry();
      }
      if (reason !== null) {
        getElectronDaemonHealth().noteFallback('review_reads', reason);
        throw daemonWorktreeReadUnavailable();
      }
      if (isLapsedLease(error)) throw daemonWorktreeReadUnavailable();
      throw error instanceof CanopyClientError
        ? new CanopyOperationError(error.payload, error)
        : error;
    } finally {
      cleanupLeaseGeneration(leaseKey, generation);
    }
  });
}

type ReviewStateWriteOperation =
  | 'core.review.arm'
  | 'core.review.comment.upsert'
  | 'core.review.comment.reply';

export function forwardedReviewKey(
  operation: ReviewStateWriteOperation,
  caller: CanopyCallerDescriptor,
  idempotencyKey: string,
): string {
  const digest = createHash('sha256')
    .update(operation)
    .update('\0')
    .update(caller.principalId)
    .update('\0')
    .update(caller.clientInstanceId)
    .update('\0')
    .update(idempotencyKey)
    .digest('hex');
  return `rv:${digest}`;
}

function reviewStateUnavailable(
  retry: 'same_idempotency_key' | 'never',
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message: 'The background code-review service is unavailable.',
    retry: { kind: retry },
  });
}

async function runReviewStateWriteInDaemon<T>(
  operation: ReviewStateWriteOperation,
  label: string,
  scope: ReviewScope,
  context: CanopyHandlerContext,
  send: (
    session: Awaited<ReturnType<typeof connectReviewControlSession>>,
    metadata: { idempotencyKey: string; deadlineAt?: string },
  ) => Promise<T>,
  inProcess: () => Promise<T>,
  options: { readonly projectModelUnavailable?: boolean } = {},
): Promise<T> {
  if (!isDaemonRoutableCaller(context.caller)) return inProcess();
  if (reviewControlDown()) throw reviewStateUnavailable('same_idempotency_key');
  ensureOwnerHandlerInstalled();
  const idempotencyKey = forwardedReviewKey(
    operation,
    context.caller,
    context.metadata.idempotencyKey ?? randomUUID(),
  );
  const metadata = {
    idempotencyKey,
    ...(context.metadata.deadlineAt === undefined
      ? {}
      : { deadlineAt: context.metadata.deadlineAt }),
  };
  let sent = false;
  try {
    const session = await connectReviewControlSession();
    if (!session.manifest.has('operations', operation)) {
      throw new CanopyOperationError({
        kind: 'capability_unavailable',
        message: `The background service does not serve ${operation}.`,
        retry: { kind: 'never' },
      });
    }
    await ensureReviewOwnerSettlement();
    try {
      sent = true;
      return await send(session, metadata);
    } catch (error) {
      throw session.signal.aborted && !controlLifetime.signal.aborted
        ? markUnreachable(error, 'connection_lost')
        : error;
    }
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('review_reads', reason);
      throw reviewStateUnavailable(sent ? 'never' : 'same_idempotency_key');
    }
    if (isLapsedLease(error))
      throw reviewStateUnavailable(sent ? 'never' : 'same_idempotency_key');
    if (isCapabilityUnavailable(error)) {
      logControlFallback(label, 'capability_unavailable');
      return inProcess();
    }
    const damaged = damagedStateFromError(scope, error);
    if (damaged !== null) {
      throw new CanopyOperationError(
        {
          kind: 'failed_precondition',
          code: REVIEW_ERROR_CODES.DAMAGED_STATE,
          message: damaged.message,
          details: { reason: 'DAMAGED_STATE', stateFailure: damaged.reason },
          retry: { kind: 'never' },
        },
        damaged,
      );
    }
    if (options.projectModelUnavailable && isModelUnavailableRefusal(error)) {
      const message =
        error instanceof CanopyClientError ||
        error instanceof CanopyOperationError
          ? error.payload.message
          : 'No execution harness is available for the configured review model.';
      throw new CanopyOperationError(
        {
          kind: 'failed_precondition',
          code: REVIEW_ERROR_CODES.MODEL_UNAVAILABLE,
          message,
          details: { reason: 'MODEL_UNAVAILABLE' },
          retry: { kind: 'never' },
        },
        new ReviewModelUnavailableError(message),
      );
    }
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
}

export function armReviewInDaemon(
  params: ReviewArmParams,
  context: CanopyHandlerContext,
  inProcess: () => Promise<CodeReviewGenerationResult>,
): Promise<CodeReviewGenerationResult> {
  return runReviewStateWriteInDaemon(
    'core.review.arm',
    'arm',
    params.scope,
    context,
    (session, metadata) =>
      session.instruction('core.review.arm', params, {
        metadata,
        signal: context.signal,
      }),
    inProcess,
    { projectModelUnavailable: true },
  );
}

export function upsertReviewCommentsInDaemon(
  params: ReviewCommentUpsertParams,
  context: CanopyHandlerContext,
  inProcess: () => Promise<{ review: CodeReviewRecord }>,
): Promise<{ review: CodeReviewRecord }> {
  return runReviewStateWriteInDaemon(
    'core.review.comment.upsert',
    'comment_upsert',
    params.scope,
    context,
    (session, metadata) =>
      session.instruction('core.review.comment.upsert', params, {
        metadata,
        signal: context.signal,
      }),
    inProcess,
  );
}

export function replyReviewCommentInDaemon(
  params: ReviewCommentReplyParams,
  context: CanopyHandlerContext,
  inProcess: () => Promise<{ review: CodeReviewRecord }>,
): Promise<{ review: CodeReviewRecord }> {
  return runReviewStateWriteInDaemon(
    'core.review.comment.reply',
    'comment_reply',
    params.scope,
    context,
    (session, metadata) =>
      session.instruction('core.review.comment.reply', params, {
        metadata,
        signal: context.signal,
      }),
    inProcess,
  );
}
