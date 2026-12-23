import { CanopyOperationError } from '@canopy/core-runtime';
import { rethrowGitReadOutage } from '../lib/git-error-classification';
import { relayedActionCreator } from './app-advisor';
import { reportMainAppError } from '@canopy/desktop-instrumentation/node';
import {
  remoteBridgeCommitGuard,
  usesExactWorktreeBaseCatalogue,
} from '../remote-control/host/bridge-window';
import { assertSidebarChangeAuthorized } from '../services/chat-dispatch-authorization';
import { worktreeRemovalIntent } from '@canopy/protocol/remote-control/shell/worktree-recovery';
import { withWorktreeGitRead } from '../lib/worktree-read-availability';
import type { BrowserWindow } from 'electron';
import {
  IPC_CHANNELS,
  type ArchiveWorktreeResponse,
  type ArchiveWorktreeRequest,
  type CheckWorktreeRemovalAdmissionRequest,
  type CheckWorktreeRemovalAdmissionResponse,
  type CreateWorktreeResponse,
  type CreateWorktreeRequest,
  type DiffStats,
  type DiffStatsRequest,
  type DiffStatsBatchRequest,
  type DiffStatsBatchResponseItem,
  type WorktreeHealthCheckRequest,
  type WorktreeHealthCheckResponse,
  type ListBranchesRequest,
  type ListBranchesResponse,
  type SwitchBranchRequest,
  type SwitchBranchResponse,
  type CreateBranchRequest,
  type CreateBranchResponse,
  type RenameBranchRequest,
  type RenameBranchResponse,
  type ScheduleTaskBranchNamingRequest,
  type SetWorktreeBranchGroupingRequest,
  type SetWorktreeHiddenRequest,
  type SetWorktreeLabelRequest,
  type SetWorktreePinnedRequest,
  type ReorderWorktreesRequest,
  WORKSPACE_ROOT_REPO_ID,
} from '@canopy/desktop-shared/types';
import {
  checkWorktreeHealth,
  createLegacyDiffStatsReader,
  windowGitReadRouting,
  createWorktreeBranch,
  listWorktreeBranches,
  switchWorktreeBranch,
  worktreeBranchRenameGit,
} from '../canopy-runtime/worker-git-dispatch';
import type {
  WorkerGitDispatcher,
  WorkerGitWriteDispatcher,
} from '../canopy-runtime/worker-git-adapter';
import type { DesktopIpcCallerResolver } from './file-tree';
import type { DesktopCanopyDispatcher } from '../canopy-runtime/desktop-runtime';
import { projectedWorkspaceLifecycleCommands } from '../canopy-runtime/workspace-lifecycle-dispatch';
import {
  projectedWorkspaceGuardedCommands,
  type ProjectedWorkspaceGuardedCommands,
} from '../canopy-runtime/workspace-guarded-dispatch';
import { projectedSourceCompositionCommands } from '../canopy-runtime/source-composition-dispatch';
import { isMultiRepoWorkspace } from '../lib/workspace-registry';
import { resolveWorktreeCwd } from '../lib/resolve-worktree';
import { guardBotEntry } from '../bots/bot-entry-guard';
import { isDaemonSelfCustodyHelperError } from '../canopy-runtime/daemon-agent-custody';
import { routeBranchNamingToDaemon } from '../lib/daemon-branch-naming-route';
import { logMainProcessInfo } from '../lib/main-process-logging';
import { checkWorktreeRemovalAdmissionInDaemon } from '../lib/daemon-worktree-removal-admission';
import {
  BACKGROUND_HELPER_PRIORITIES,
  enqueueBackgroundHelperTask,
} from '../lib/background-helper-queue';
import { validateAbsolutePath, validateId } from '../lib/validation';
import { assertWritableScope } from '../lib/read-only-scope';
import { registerIpcHandler } from './register';
import type { DaemonGitRoute } from '../canopy-runtime/daemon-git-route';
import {
  archiveTeardownOption,
  archiveWorktree,
} from '../lib/worktree-archive';
import { describeWorktreeDiscardThroughDaemon } from '../lib/daemon-worktree-discard-route';
import { withTypedArchiveRefusal } from '../lib/worktree-discard';
import { assertMutuallyExclusiveWorktreeBaseSources } from './worktree-create-validation';
import {
  resolveEffectiveBaseBranchForRepo,
  resolveUntrackedBaseBranch,
} from '../lib/worktree-base-branches';
import { readWorktreeBaseBranchInDaemon } from '../canopy-runtime/daemon-worktree-read-route';
import {
  aggregateMultiRepoDiffStats as aggregateMultiRepoDiffStatsService,
  getWorktreeStats,
} from '../lib/worktree-service';
import { createWorktreeFromSelection } from '../lib/worktree-creation';
import { resolveWorktreeCreationSelection } from '@canopy/core-runtime/node/worktree/worktree-creation-selection';
import { mapWithConcurrency } from '../lib/concurrency';
import { startProjectWorktreePostCreateSetup } from '../lib/project-worktree-runtime';
import { sendToWindow } from '../lib/window-send';
import { refreshBranchOnConfirmedBranchRefusal } from '../lib/worktree-branch-watcher';
import {
  renameWorktreeBranch,
  WorktreeBranchRenameRefusedError,
} from '../lib/worktree-branch-rename';
import { BRANCH_RENAME_DAEMON_UNAVAILABLE_CODE } from '../lib/daemon-worktree-branch-rename-route';
import { recordWorktreeCrudTelemetry } from '../lib/desktop-telemetry';
import { nudgeCodeGraphRefreshAfterDiffStats } from '../lib/code-graph-scheduler';
import { getForegroundWorktreeKey } from '../lib/github-poller';
import { getActiveChatIds } from '@canopy/core-runtime/node/agent/session';
import {
  invalidateWorktreeDiffStats,
  beginWorktreeDiffStatsPrime,
  refreshWorktreeDiffStats,
  removeCachedWorktreeDiffStats,
} from '../services/worktree-diff-stats-cache';
import { trackDetachedWork } from '@canopy/desktop-shared/node/lib/detached-work';

function refreshCachedDiffStats(workspaceId: string, worktreeId: string): void {
  validateId(workspaceId, 'workspaceId');
  validateId(worktreeId, 'worktreeId');
  invalidateWorktreeDiffStats(workspaceId, worktreeId);
  trackDetachedWork(() => refreshWorktreeDiffStats(workspaceId, worktreeId));
}

/** The daemon has no tracked metadata for this worktree: it tracks none. */
function isWorktreeReadAnswer(error: unknown): boolean {
  if (!(error instanceof CanopyOperationError)) return false;
  const code = error.payload.code;
  return (
    code === 'core.worktree.notFound' || code === 'core.worktree.invalidState'
  );
}

/**
 * A single-repo worktree's diff-stats base (CAN-9912, CAN-9913 PR 7.9n): the
 * daemon's tracked base branch where it serves the read, else the repo's
 * default branch from Git. A daemon that cannot answer (latched, unreachable,
 * a lost session or lapsed lease) refuses the read as unavailable; nothing
 * re-reads the tracked metadata in process. Main resolves in process only
 * where the daemon does not serve this read (unselected host, sentinel or
 * viewer workspace, an older daemon or a non-proven attached peer).
 */
async function resolveDiffStatsBaseBranch(params: {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly worktreePath: string;
}): Promise<string | undefined> {
  let daemonBase: Awaited<ReturnType<typeof readWorktreeBaseBranchInDaemon>>;
  try {
    daemonBase = await readWorktreeBaseBranchInDaemon({
      workspaceId: params.projectId,
      worktreeId: params.worktreeId,
    });
  } catch (error) {
    if (!isWorktreeReadAnswer(error)) throw error;
    return (await resolveUntrackedBaseBranch(params.worktreePath)) ?? undefined;
  }
  if (daemonBase === null || daemonBase.isMultiRepo) {
    return (
      (
        await resolveEffectiveBaseBranchForRepo({
          projectId: params.projectId,
          worktreeId: params.worktreeId,
          repoPath: params.worktreePath,
        })
      ).branch ?? undefined
    );
  }
  return (
    daemonBase.resolvedTrackedBranch ??
    (await resolveUntrackedBaseBranch(params.worktreePath)) ??
    undefined
  );
}

/**
 * The periodic diff-stats batch sweeps every worktree in every workspace; the
 * code-graph fingerprint nudge behind it runs several git subprocesses plus
 * dirty-file hashing per worktree. Restrict that background cost to worktrees
 * whose graph freshness can matter soon: the foreground (selected) worktree
 * and worktrees with an active or queued agent turn. Everything else gets its
 * graph refreshed when it next becomes foreground/active or when an agent
 * explicitly calls BuildOrUpdateCodeGraph.
 */
function shouldNudgeCodeGraphForWorktree(
  projectId: string,
  worktreeId: string,
): boolean {
  // Defensive: the nudge gate is best-effort and must never disturb the
  // diff-stats result it rides along with (the batch item's catch would
  // otherwise replace real stats with the zeroed fallback).
  try {
    if (getForegroundWorktreeKey() === `${projectId}/${worktreeId}`) {
      return true;
    }
    return getActiveChatIds(projectId, worktreeId).length > 0;
  } catch {
    return false;
  }
}

function validateOptionalRepoId(
  repoId: string | undefined,
  label = 'repoId',
): void {
  if (repoId !== undefined && repoId !== WORKSPACE_ROOT_REPO_ID) {
    validateId(repoId, label);
  }
}

function validateWorktreeOrder(
  worktreeOrder: string[] | undefined,
  label: string,
): void {
  if (!worktreeOrder) {
    return;
  }
  for (let index = 0; index < worktreeOrder.length; index += 1) {
    validateId(worktreeOrder[index], `${label}[${index}]`);
  }
}

// Each item fans out into several git subprocesses. Keep the outer batch
// serial so loading a large worktree fleet cannot synchronously spawn dozens
// of children in one main-process turn and starve IPC heartbeats.
const DIFF_STATS_BATCH_CONCURRENCY = 1;

/**
 * Diff stats poll every 30 seconds per visible worktree, and a broken one
 * fails on every poll, so only the first failure in each window is reported.
 */
const DIFF_STATS_FAILURE_REPORT_INTERVAL_MS = 10 * 60_000;
let lastDiffStatsFailureReportAt: number | undefined;

function reportSampledDiffStatsFailure(error: unknown): void {
  const now = Date.now();
  if (
    lastDiffStatsFailureReportAt !== undefined &&
    now - lastDiffStatsFailureReportAt < DIFF_STATS_FAILURE_REPORT_INTERVAL_MS
  )
    return;
  lastDiffStatsFailureReportAt = now;
  reportMainAppError(error, { source: 'worktree.diff_stats' });
}

export function registerWorktreeHandlers(
  getWindow: () => BrowserWindow | null,
  runtime: {
    dispatcher: WorkerGitDispatcher &
      WorkerGitWriteDispatcher &
      Pick<DesktopCanopyDispatcher, 'instruction'>;
    resolveCaller: DesktopIpcCallerResolver;
    daemonGitRoute?: () => DaemonGitRoute;
    /** A window's branch writes' dispatcher (CAN-4731); in process without it. */
    gitWriteDispatcher?: (
      event: Parameters<DesktopIpcCallerResolver>[0],
    ) => WorkerGitWriteDispatcher;
  },
): void {
  const branchWrites = (
    event: Parameters<DesktopIpcCallerResolver>[0],
  ): WorkerGitWriteDispatcher =>
    runtime.gitWriteDispatcher?.(event) ?? runtime.dispatcher;
  const guardedCommands = (
    event: Parameters<DesktopIpcCallerResolver>[0],
  ): ProjectedWorkspaceGuardedCommands =>
    projectedWorkspaceGuardedCommands({
      dispatcher: runtime.dispatcher,
      caller: runtime.resolveCaller(event),
    });
  registerIpcHandler(
    IPC_CHANNELS.worktreeCreate,
    async (
      event,
      request: CreateWorktreeRequest,
    ): Promise<CreateWorktreeResponse> => {
      validateId(request.projectId, 'projectId');
      assertWritableScope(request.projectId);
      assertMutuallyExclusiveWorktreeBaseSources(request);
      if (request.submissionId !== undefined)
        validateId(request.submissionId, 'submissionId');
      if (request.baseWorktreeId) {
        validateId(request.baseWorktreeId, 'baseWorktreeId');
      }
      if (request.worktreeId !== undefined) {
        validateId(request.worktreeId, 'worktreeId');
      }
      if (request.worktreeName !== undefined) {
        validateId(request.worktreeName, 'worktreeName');
      }
      // CAN-10087: a Bot's relayed create records the Bot, from main's own
      // record of the relay; the request never names a creator.
      const relayed = relayedActionCreator(
        request.relayedAction,
        event.sender.id,
      );
      const response = (
        await projectedWorkspaceLifecycleCommands({
          dispatcher: runtime.dispatcher,
          caller: runtime.resolveCaller(event),
        }).createWorktree(
          {
            workspaceId: request.projectId,
            branchName: request.branchName,
            existingBranch: request.existingBranch,
            suggestedBranch: request.suggestedBranch,
            baseBranch: request.baseBranch,
            baseWorktreeId: request.baseWorktreeId,
            sidebarItemGroupId: request.sidebarItemGroupId,
            worktreeId: request.worktreeId,
          },
          () =>
            createWorktreeFromSelection({
              workspaceId: request.projectId,
              workspaceKind: 'single-repo',
              ...relayed,
              ...resolveWorktreeCreationSelection(
                {
                  baseWorktreeId: request.baseWorktreeId,
                  baseBranch: request.baseBranch,
                  existingBranch: request.existingBranch,
                  branchName: request.branchName,
                  suggestedBranch: request.suggestedBranch,
                },
                'single-repo',
              ),
              sidebarItemGroupId: request.sidebarItemGroupId,
              existingWorktreeIds: request.existingWorktreeIds,
              ...(request.worktreeId !== undefined && {
                claimedWorktreeId: request.worktreeId,
              }),
              ...(request.worktreeName !== undefined && {
                claimedWorktreeName: request.worktreeName,
              }),
              startPostCreateSetup: true,
              startProjectPostCreateSetup: startProjectWorktreePostCreateSetup,
              getWindow,
              submissionId: request.submissionId,
              deferGitSetupOnMain: true,
              onGitReady: (payload): void => {
                refreshCachedDiffStats(payload.projectId, payload.worktreeId);
                const window = getWindow();
                if (!window) {
                  return;
                }
                sendToWindow(window, IPC_CHANNELS.worktreeGitReady, payload);
              },
              onGitFailed: (payload): void => {
                const window = getWindow();
                if (!window) {
                  return;
                }
                sendToWindow(window, IPC_CHANNELS.worktreeGitFailed, payload);
              },
            }),
        )
      ).response;
      recordWorktreeCrudTelemetry({
        action: 'create',
        workspaceId: request.projectId,
        source: 'single_repo',
      });
      // CAN-10290 S2b: a Bot's create that now waits with no first message
      // says so, so its window holds back the prompt (main holds it).
      if (
        relayed &&
        (await (
          await import('../bots/bot-work-limit')
        ).botHoldOf(request.projectId, response.id))
      )
        return { ...response, botHold: true };
      return response;
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.worktreeScheduleTaskBranchNaming,
    (_event, request: ScheduleTaskBranchNamingRequest): void => {
      validateId(request.projectId, 'projectId');
      assertWritableScope(request.projectId);
      validateId(request.worktreeId, 'worktreeId');
      if (request.chatId) {
        validateId(request.chatId, 'chatId');
      }
      validateOptionalRepoId(request.selectedRepoId, 'selectedRepoId');
      if (request.text.trim().length === 0) {
        return;
      }
      // Acknowledge scheduling immediately. Only the daemon resolves the
      // checkout, runs the helper and admits the guarded rename.
      void enqueueBackgroundHelperTask({
        priority: BACKGROUND_HELPER_PRIORITIES.branchNaming,
        task: async (): Promise<void> => {
          await guardBotEntry(request.projectId);
          await routeBranchNamingToDaemon({ request, getWindow });
        },
      }).catch((error: unknown) => {
        // Nobody asked for this name, so its absence is no error (CAN-10760).
        if (isDaemonSelfCustodyHelperError(error)) {
          logMainProcessInfo(
            '[branch-naming] Skipped: the background service runs on its own',
          );
          return;
        }
        reportMainAppError(error, { source: 'worktree.branch_naming' });
      });
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.worktreeSetHidden,
    async (event, request: SetWorktreeHiddenRequest): Promise<void> => {
      const canCommit = remoteBridgeCommitGuard(event.sender);
      validateId(request.projectId, 'projectId');
      // A remote caller's pairing, checked as the dispatch starts (CAN-8093).
      assertSidebarChangeAuthorized(canCommit);
      await guardedCommands(event).updateWorktree({
        workspaceId: request.projectId,
        worktreeId: request.worktreeId,
        patch: { hidden: request.hidden },
      });
      recordWorktreeCrudTelemetry({
        action: 'update',
        workspaceId: request.projectId,
        source: 'hidden',
      });
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.worktreeReorder,
    async (event, request: ReorderWorktreesRequest): Promise<void> => {
      await guardedCommands(event).moveWorktree({
        workspaceId: request.workspaceId,
        activeWorktreeId: request.activeWorktreeId,
        overWorktreeId: request.overWorktreeId,
      });
      refreshCachedDiffStats(request.workspaceId, request.activeWorktreeId);
      refreshCachedDiffStats(request.workspaceId, request.overWorktreeId);
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.worktreeSetLabel,
    async (event, request: SetWorktreeLabelRequest): Promise<void> => {
      validateId(request.projectId, 'projectId');
      await guardedCommands(event).updateWorktree({
        workspaceId: request.projectId,
        worktreeId: request.worktreeId,
        patch: { label: request.label ?? null },
      });
      recordWorktreeCrudTelemetry({
        action: 'update',
        workspaceId: request.projectId,
        source: 'label',
      });
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.worktreeSetPinned,
    async (event, request: SetWorktreePinnedRequest): Promise<void> => {
      const canCommit = remoteBridgeCommitGuard(event.sender);
      validateId(request.projectId, 'projectId');
      // A remote caller's pairing, checked as the dispatch starts (CAN-8093).
      assertSidebarChangeAuthorized(canCommit);
      await guardedCommands(event).updateWorktree({
        workspaceId: request.projectId,
        worktreeId: request.worktreeId,
        patch: { pinned: request.pinned },
      });
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.worktreeSetBranchGrouping,
    async (event, request: SetWorktreeBranchGroupingRequest): Promise<void> => {
      validateId(request.projectId, 'projectId');
      await guardedCommands(event).updateWorktree({
        workspaceId: request.projectId,
        worktreeId: request.worktreeId,
        patch: { branchGroupingOverride: request.override },
        ...(request.worktreeOrder
          ? { worktreeOrder: request.worktreeOrder }
          : {}),
      });
      recordWorktreeCrudTelemetry({
        action: 'update',
        workspaceId: request.projectId,
        source: 'branch-grouping',
      });
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.worktreeArchive,
    async (
      event,
      request: ArchiveWorktreeRequest,
    ): Promise<ArchiveWorktreeResponse> => {
      validateId(request.projectId, 'projectId');
      assertWritableScope(request.projectId);
      validateId(request.worktreeId, 'worktreeId');
      // Optional: hosted controllers send no host path (CAN-7446). A sent
      // path is still validated, and compared with the worktree's own.
      if (request.repoPath !== undefined)
        validateAbsolutePath(request.repoPath, 'repoPath');
      validateWorktreeOrder(
        request.remainingWorktreeOrder,
        'remainingWorktreeOrder',
      );
      validateWorktreeOrder(
        request.expectedRemainingWorktreeOrder,
        'expectedRemainingWorktreeOrder',
      );
      const teardown = archiveTeardownOption(request.runTeardown);

      // Resolved first, so an untrusted sender changes nothing.
      const lifecycle = projectedWorkspaceLifecycleCommands({
        dispatcher: runtime.dispatcher,
        caller: runtime.resolveCaller(event),
      });
      const response = await refreshBranchOnConfirmedBranchRefusal(
        { projectId: request.projectId, worktreeId: request.worktreeId },
        getWindow,
        () =>
          withTypedArchiveRefusal(
            {
              typedRefusal: request.typedRefusal,
              intent: worktreeRemovalIntent(request.lockAfterArchive),
              expectedCreatedAt: request.expectedCreatedAt,
              workspaceId: request.projectId,
              worktreeId: request.worktreeId,
            },
            () =>
              lifecycle.archiveWorktree(
                {
                  workspaceId: request.projectId,
                  worktreeId: request.worktreeId,
                  lockAfterArchive: request.lockAfterArchive,
                  deleteWithoutRetentionIfMissing:
                    request.deleteWithoutRetentionIfMissing,
                },
                () =>
                  archiveWorktree(
                    {
                      workspaceId: request.projectId,
                      worktreeId: request.worktreeId,
                      source: 'single_repo',
                      expectedKind: 'single-repo',
                      expectedCreatedAt: request.expectedCreatedAt,
                      expectedBranchName: request.expectedBranchName,
                      deleteBranch: request.deleteBranch,
                      lockAfterArchive: request.lockAfterArchive,
                      deleteWithoutRetentionIfMissing:
                        request.deleteWithoutRetentionIfMissing,
                      remainingWorktreeOrder: request.remainingWorktreeOrder,
                      expectedRemainingWorktreeOrder:
                        request.expectedRemainingWorktreeOrder,
                      repoPath: request.repoPath,
                      ...teardown,
                    },
                    { telemetryParent: 'inherit' },
                  ),
              ),
            describeWorktreeDiscardThroughDaemon,
          ),
      );
      if (!response.refusal)
        removeCachedWorktreeDiffStats(request.projectId, request.worktreeId);
      return response;
    },
  );

  // Read-only: no scope, lease or reservation; the archive admits again.
  registerIpcHandler(
    IPC_CHANNELS.worktreeCheckRemovalAdmission,
    (
      _event,
      request: CheckWorktreeRemovalAdmissionRequest,
    ): Promise<CheckWorktreeRemovalAdmissionResponse> => {
      if (!Array.isArray(request.worktreeIds)) {
        throw new Error('worktreeIds must be an array');
      }
      const { expectedKind } = request;
      if (
        expectedKind !== undefined &&
        expectedKind !== 'single-repo' &&
        expectedKind !== 'multi-repo'
      ) {
        throw new Error('Invalid expectedKind');
      }
      return checkWorktreeRemovalAdmissionInDaemon({
        workspaceId: request.workspaceId,
        worktreeIds: request.worktreeIds,
        ...(expectedKind === undefined ? {} : { expectedKind }),
      });
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.worktreeDiffStats,
    async (event, request: DiffStatsRequest): Promise<DiffStats> => {
      validateId(request.projectId, 'projectId');
      validateId(request.worktreeId, 'worktreeId');
      return withWorktreeGitRead<DiffStats>(
        request.projectId,
        request.worktreeId,
        { insertions: 0, deletions: 0 },
        async () => {
          validateId(request.projectId, 'projectId');
          validateId(request.worktreeId, 'worktreeId');

          const worktreePath = resolveWorktreeCwd(
            request.projectId,
            request.worktreeId,
          );
          // worker.git.diff.get computes the stats; fetching, base selection and
          // the code-graph nudge stay here (CAN-4103).
          const readDiffStats = createLegacyDiffStatsReader(
            runtime.dispatcher,
            () => runtime.resolveCaller(event),
            request,
            windowGitReadRouting(runtime.daemonGitRoute?.(), event.sender),
          );

          if (isMultiRepoWorkspace(request.projectId)) {
            const result = await aggregateMultiRepoDiffStatsService(
              request.projectId,
              request.worktreeId,
              worktreePath,
              { readDiffStats },
            );
            nudgeCodeGraphRefreshAfterDiffStats(
              request.projectId,
              request.worktreeId,
            );
            return result.stats;
          }

          const baseBranch = await resolveDiffStatsBaseBranch({
            projectId: request.projectId,
            worktreeId: request.worktreeId,
            worktreePath,
          });
          const stats = await readDiffStats(
            { repoId: WORKSPACE_ROOT_REPO_ID, repoPath: worktreePath },
            baseBranch,
          );
          nudgeCodeGraphRefreshAfterDiffStats(
            request.projectId,
            request.worktreeId,
          );
          return stats;
        },
      );
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.worktreeDiffStatsBatch,
    async (
      event,
      request: DiffStatsBatchRequest,
    ): Promise<DiffStatsBatchResponseItem[]> => {
      const results = await mapWithConcurrency(
        request.worktrees,
        DIFF_STATS_BATCH_CONCURRENCY,
        async (worktree): Promise<DiffStatsBatchResponseItem> => {
          try {
            validateId(worktree.projectId, 'projectId');
            validateId(worktree.worktreeId, 'worktreeId');
            // Computations this row starts read through worker.git.diff.get;
            // cache priming, health writes and nudges stay here (CAN-4103).
            const readDiffStats = createLegacyDiffStatsReader(
              runtime.dispatcher,
              () => runtime.resolveCaller(event),
              worktree,
              windowGitReadRouting(runtime.daemonGitRoute?.(), event.sender),
            );
            if (worktree.mode === 'diff_only') {
              const cached = await refreshWorktreeDiffStats(
                worktree.projectId,
                worktree.worktreeId,
                readDiffStats,
              );
              return {
                projectId: worktree.projectId,
                worktreeId: worktree.worktreeId,
                insertions: cached?.insertions ?? 0,
                deletions: cached?.deletions ?? 0,
                mode: 'diff_only',
              };
            }
            const prime = beginWorktreeDiffStatsPrime(
              worktree.projectId,
              worktree.worktreeId,
            );
            const stats = await getWorktreeStats(
              worktree.projectId,
              worktree.worktreeId,
              {
                skipFetch: request.skipFetch,
                source: request.source ?? 'user-explicit',
                readDiffStats,
              },
            );
            prime(stats);
            if (
              shouldNudgeCodeGraphForWorktree(
                worktree.projectId,
                worktree.worktreeId,
              )
            ) {
              nudgeCodeGraphRefreshAfterDiffStats(
                worktree.projectId,
                worktree.worktreeId,
              );
            }
            return stats;
          } catch (error) {
            rethrowGitReadOutage(error);
            reportSampledDiffStatsFailure(error);
            return {
              projectId: worktree.projectId,
              worktreeId: worktree.worktreeId,
              insertions: 0,
              deletions: 0,
              ...(worktree.mode === 'diff_only'
                ? { mode: 'diff_only' as const }
                : {}),
            };
          }
        },
      );

      return results;
    },
  );

  // ---- Worktree health (worker.git.worktree.health.get) ----
  registerIpcHandler(
    IPC_CHANNELS.worktreeHealthCheck,
    async (
      event,
      request: WorktreeHealthCheckRequest,
    ): Promise<WorktreeHealthCheckResponse> =>
      checkWorktreeHealth(
        runtime.dispatcher,
        () => runtime.resolveCaller(event),
        request,
        runtime.daemonGitRoute
          ? { route: runtime.daemonGitRoute(), sender: event.sender }
          : undefined,
      ),
  );

  // ---- Rename branch (core.worktree.branch.rename; Git effect through
  // worker.git.branch.rename) ----
  registerIpcHandler(
    IPC_CHANNELS.worktreeRenameBranch,
    async (
      event,
      request: RenameBranchRequest,
    ): Promise<RenameBranchResponse> => {
      validateId(request.projectId, 'projectId');
      const target = {
        workspaceId: request.projectId,
        worktreeId: request.worktreeId,
        ...(request.repoId !== undefined ? { repoId: request.repoId } : {}),
        newBranchName: request.newBranchName,
      };
      try {
        await projectedSourceCompositionCommands({
          dispatcher: runtime.dispatcher,
          caller: runtime.resolveCaller(event),
        }).renameBranch(target, () =>
          renameWorktreeBranch(
            { source: 'desktop', ...target },
            worktreeBranchRenameGit(branchWrites(event), () =>
              runtime.resolveCaller(event),
            ),
            runtime.resolveCaller(event),
          ),
        );
      } catch (error) {
        // The checkout's branch may have been renamed even when metadata
        // recording failed (`not-found` in process, `recoveryRequired` or
        // uncertain `same_idempotency_key` on the daemon route). A pre-send
        // daemon outage sent nothing (CAN-9913 PR 7.11e).
        if (
          (error instanceof WorktreeBranchRenameRefusedError &&
            error.reason === 'not-found') ||
          (error instanceof CanopyOperationError &&
            (error.payload.code === 'core.worktree.recoveryRequired' ||
              (error.payload.retry.kind === 'same_idempotency_key' &&
                error.payload.code !== BRANCH_RENAME_DAEMON_UNAVAILABLE_CODE)))
        ) {
          refreshCachedDiffStats(request.projectId, request.worktreeId);
        }
        throw error;
      }
      refreshCachedDiffStats(request.projectId, request.worktreeId);

      return { success: true, newBranchName: request.newBranchName };
    },
  );

  // ---- List branches (worker.git.branch.list) ----
  registerIpcHandler(
    IPC_CHANNELS.worktreeListBranches,
    async (
      event,
      request: ListBranchesRequest,
    ): Promise<ListBranchesResponse> =>
      listWorktreeBranches(
        runtime.dispatcher,
        runtime.resolveCaller(event),
        request,
        runtime.daemonGitRoute
          ? { route: runtime.daemonGitRoute(), sender: event.sender }
          : undefined,
        usesExactWorktreeBaseCatalogue(event.sender),
      ),
  );

  // ---- Switch branch (worker.git.checkout) ----
  registerIpcHandler(
    IPC_CHANNELS.worktreeSwitchBranch,
    async (
      event,
      request: SwitchBranchRequest,
    ): Promise<SwitchBranchResponse> => {
      const response = await switchWorktreeBranch(
        branchWrites(event),
        () => runtime.resolveCaller(event),
        request,
        usesExactWorktreeBaseCatalogue(event.sender),
      );
      refreshCachedDiffStats(request.projectId, request.worktreeId);
      return response;
    },
  );

  // ---- Create branch (worker.git.branch.create) ----
  registerIpcHandler(
    IPC_CHANNELS.worktreeCreateBranch,
    async (
      event,
      request: CreateBranchRequest,
    ): Promise<CreateBranchResponse> => {
      const response = await createWorktreeBranch(
        branchWrites(event),
        () => runtime.resolveCaller(event),
        request,
      );
      refreshCachedDiffStats(request.projectId, request.worktreeId);
      return response;
    },
  );
}
