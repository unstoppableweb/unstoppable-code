import { worktreeRemovalIntent } from '@canopy/protocol/remote-control/shell/worktree-recovery';
import { relayedActionCreator } from './app-advisor';
import {
  isSafeWorkerGitRemoteUrl,
  WorkerGitRecordedRepositoryScopeSchema,
} from '@canopy/protocol/canopy-core';
import { routeWindowRemoteAttach } from '../canopy-runtime/daemon-checkout-write-route';
import {
  initializeSourceRepoOnDaemon,
  promoteOnDaemon,
} from '../canopy-runtime/electron-daemon-source-repo-init-access';
import { sourceChangeGit } from '../canopy-runtime/worker-git-worktree-adapter';
import type { WorktreeCreateTarget } from '@canopy/core-runtime/node/worktree/create-orchestration';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  isDaemonRoutableWindowCaller,
  isDaemonRoutableWindowSender,
} from '../canopy-runtime/daemon-routable-caller';
import { repairWorktreeOnDaemon } from '../canopy-runtime/electron-daemon-worktree-repair-access';
import {
  addRepoToWorktreeOnDaemon,
  removeRepoFromWorktreeOnDaemon,
} from '../canopy-runtime/electron-daemon-worktree-repo-membership-access';
import {
  repairWorktree,
  type WorktreeRepairOutcome,
} from '@canopy/core-runtime/node/worktree/repair';
import type { ScriptActionsAddMetadata } from '@canopy/protocol/script-actions';
import { normalizeRepositoryCloneUrl } from '@canopy/protocol/remote-control/shell';
import { worktreeNameOf } from '@canopy/protocol/worktree-reference';
import { bindCombinationAfterJoin } from '../lib/adhoc-combination-binding';
import { requestOrgProjectAutoConversion } from '../services/org-project-auto-conversion-host';
import { mkdir, rm } from 'node:fs/promises';
import { dirname, isAbsolute } from 'node:path';
import type { BrowserWindow } from 'electron';
import type { DesktopCanopyDispatcher } from '../canopy-runtime/desktop-runtime';
import {
  projectedWorkspaceMetadataCommands,
  type ProjectedWorkspaceMetadataCommands,
} from '../canopy-runtime/workspace-metadata-dispatch';
import {
  projectedWorkspaceLifecycleCommands,
  type ProjectedWorkspaceLifecycleCommands,
} from '../canopy-runtime/workspace-lifecycle-dispatch';
import {
  projectedSourceCompositionCommands,
  type ProjectedSourceCompositionCommands,
} from '../canopy-runtime/source-composition-dispatch';
import { inferCloneRepoName } from '../lib/git-clone-progress';
import type { DesktopIpcCallerResolver } from './file-tree';
import {
  projectedWorkspaceGuardedCommands,
  type ProjectedWorkspaceGuardedCommands,
} from '../canopy-runtime/workspace-guarded-dispatch';
import {
  IPC_CHANNELS,
  type AddWorkspaceFromFolderCheck,
  type CheckAddWorkspaceFromFolderRequest,
  type AddWorkspaceFromFolderRequest,
  type AddWorkspaceFromRemoteRequest,
  type AddRepoToWorkspaceResponse,
  type AddRepoToWorkspaceRequest,
  type AddRepoToWorktreeRequest,
  type AdhocExistingWorktreeCombineRequest,
  type AdhocExistingWorktreeCombineResponse,
  type AdhocMultiRepoCombineRequest,
  type AdhocMultiRepoCombineResponse,
  type AdhocMultiRepoJoinOptionsRequest,
  type AdhocMultiRepoJoinOptionsResponse,
  type ArchiveWorktreeResponse,
  type ArchiveWorkspaceWorktreeRequest,
  type ConvertWorkspaceTypeRequest,
  type CreateNewWorkspaceRequest,
  type CreateTemporaryWorkspaceFromReposRequest,
  type CreateTemporaryWorkspaceFromReposResponse,
  type CreateTemporaryWorkspaceFromWorkspacesRequest,
  type CreateTemporaryWorkspaceWorktreeFromReposResponse,
  type CreateTemporaryWorkspaceWorktreeFromWorkspacesResponse,
  type CreateWorkspaceWorktreeResponse,
  type CreateWorkspaceWorktreeRequest,
  type DeleteWorkspaceRequest,
  type ExistingWorktreeJoinOptionsRequest,
  type ExistingWorktreeJoinOptionsResponse,
  type MultiRepoSidebarItem,
  type PromoteTemporaryWorkspaceRequest,
  type ReadWorkspaceReadinessRequest,
  type ReadWorkspaceReadinessResponse,
  type ReadWorkspaceDriftSummaryRequest,
  type ReadWorkspaceDriftSummaryResponse,
  type SidebarItem,
  type RemoveRepoFromWorkspaceRequest,
  type RemoveRepoFromWorktreeRequest,
  type SaveDefaultPluginsRequest,
  type SaveWorkspaceClaudeMdRequest,
  type SetWorkspaceArchiveRetentionRequest,
  type SetWorkspaceStartPageRequest,
  type SetWorkspacePrivateMemoryRequest,
  type ResolveProjectStartPageRequest,
  type ResolveProjectStartPageResponse,
  type SplitTemporaryWorkspacePreviewRequest,
  type SplitTemporaryWorkspacePreviewResponse,
  type SplitTemporaryWorkspaceDestructiveApprovalRequest,
  type SplitTemporaryWorkspaceDestructiveApprovalResponse,
  type SplitTemporaryWorkspaceRequest,
  type SplitTemporaryWorkspaceResponse,
  type WorkspaceAttachOriginRequest,
  type WorkspaceApplySourceChangesRequest,
  type WorkspaceApplySourceChangesResponse,
  type WorkspaceClaudeMdRequest,
  type WorkspaceImportFromRepoRequest,
  type WorkspaceImportFromRepoResponse,
  type WorkspaceInitGitRequest,
  type WorkspaceInitGitResponse,
  type WorkspaceRequestReferenceRepoRefreshRequest,
  type WorkspaceRepairWorktreeRequest,
  type WorkspaceRepairWorktreeResponse,
  type WorktreeData,
  type WorktreeGitReadyEvent,
  type WorkspaceRepoData,
  type WorkspaceSettingsDataRequest,
  type ReadWorkspaceScriptsRequest,
  type MergeWorkspaceScriptsRequest,
  type WorkspaceSettingsDataResponse,
} from '@canopy/desktop-shared/types';
import {
  addRemoteAndSync,
  createWorktree,
  createWorktreeForExistingBranch,
  createWorktreeFromStartPoint,
  deleteBranch,
  doesLocalBranchExist,
  doesRemoteBranchExist,
  fetchOrigin,
  isRegisteredWorktreePath,
  getCurrentBranch,
  getRepoRootFromWorktree,
} from '../lib/git';
import {
  memberCheckoutRepairTargets,
  staleCheckoutUse,
} from '../lib/member-checkout-path';
import { getWorktreeDataDir, getWorkspaceWorktreeRepoDir } from '../lib/paths';
import {
  getWorkspaceInstructions,
  updateWorkspaceInstructions,
} from '../canopy-runtime/workspace-instructions-dispatch';
import { validateId } from '../lib/validation';
import { assertWritableScope } from '../lib/read-only-scope';
import { getCloneJobs } from '../services/clone-jobs-host';
import {
  classifyGitHubAuthFailure,
  GitHubAuthFailureError,
} from '../lib/github-push-auth-failure';
import {
  assertMutuallyExclusiveWorktreeBaseSources,
  validateOptionalWorktreeBaseBranch,
} from './worktree-create-validation';
import { assertNotSplitLocked } from '../services/split-lock-service';
import { WORKTREE_LIST_STORAGE, withStorageAdmission } from '../lib/w5-storage';
import {
  reconcileWorktreeRecovery,
  recordCheckoutRepository,
} from '../lib/worktree-repair';
import {
  isWorktreeGitSetupPending,
  settleWorktreeGitSetup,
} from '../lib/worktree-git-setup';
import { getOrgMemberMultiRepoSync } from '../lib/org-member-multi-repo-sync-deps';
import {
  checkTrackedFolderInDaemon,
  resolveStartPageInDaemon,
} from '../lib/daemon-local-repository-route';
import { resolveRemoteBridgeSender } from '../remote-control/host/bridge-window';
import { convertWorkspaceType } from '../lib/workspace-type-conversion';
import { convertToSingleRepoOnDaemon } from '../canopy-runtime/electron-daemon-workspace-type-convert-access';
import { readWorkspaceDriftSummaryInDaemon } from '../lib/daemon-workspace-read-route';
import { saveDefaultPluginsAndVisibility } from '../lib/workspace-default-plugins-save';
import { readWorkspaceRepoOrThrow } from '../lib/workspace-script-config';
import { setWorkspacePrivateMemory } from '../memory/local/private-memory-setting';
import { sendToAllWindows } from '../lib/window-send';
import { deleteWorkspaceById } from '../lib/workspace-deletion';
import { registerIpcHandler } from './register';
import { readWorkspaceConfigForIpc } from './workspace-reads';
import {
  archiveTeardownOption,
  archiveWorktree,
} from '../lib/worktree-archive';
import { refreshBranchOnConfirmedBranchRefusal } from '../lib/worktree-branch-watcher';
import { describeWorktreeDiscardThroughDaemon } from '../lib/daemon-worktree-discard-route';
import { withTypedArchiveRefusal } from '../lib/worktree-discard';
import { readWorkspaceScriptCommands } from '../lib/script-source-info';
import { mergeWorkspaceScriptCommands } from '../lib/script-definition-saves';
import { triggerDiscovery } from './worktree-discovery';
import { readPreferencesFile } from './preferences';
import {
  deletePrTrackingState,
  getWorkspaceRepoStorageKey,
} from '../lib/github-pr-hook-state';
import { stopHooksForRepoTarget } from '../lib/hook-runner';
import { logMainProcessWarn } from '../lib/main-process-logging';
import {
  invalidateWorktreeDiffStats,
  refreshWorktreeDiffStats,
  removeCachedWorktreeDiffStats,
  removeCachedWorkspaceDiffStats,
} from '../services/worktree-diff-stats-cache';

function refreshCachedDiffStats(workspaceId: string, worktreeId: string): void {
  validateId(workspaceId, 'workspaceId');
  validateId(worktreeId, 'worktreeId');
  invalidateWorktreeDiffStats(workspaceId, worktreeId);
  trackDetachedWork(() => refreshWorktreeDiffStats(workspaceId, worktreeId));
}
import {
  readWorkspaceSettingsData,
  readEffectiveWorkspaceConfig,
} from '../lib/workspace-source';
import { applySourceChanges } from '../lib/workspace-source-changes';
import {
  requestRefresh,
  resolveWorkspaceReferenceRepoPath,
} from '../lib/workspace-reference-repo';
import { computeWorkspaceReadinessAudit } from '../lib/workspace-readiness';
import {
  initializeWorkspaceSourceRepo,
  repairWorkspaceRootWorktree,
} from '../lib/workspace-source-control';
import { queueTrackedGitHubWorktreeSync } from '../lib/post-archive-sync';
import { startWorkspaceWorktreePostCreateSetup } from '../lib/workspace-worktree-runtime';
import { startProjectWorktreePostCreateSetup } from '../lib/project-worktree-runtime';
import { sendToWindow } from '../lib/window-send';
import { pathExists } from '../lib/fs-utils';
import { safeRemoveWorktree } from '../lib/safe-remove-worktree';
import { type AddWorkspaceFromRemoteProgress } from '../lib/workspace-service';
import { listDaemonAdhocMultiRepoJoinOptions } from '../lib/daemon-adhoc-join-route';
import { createTemporaryWorkspaceOnDaemon } from '../lib/daemon-temporary-workspace';
import { createWorkspace } from '../lib/workspace-creation';
import {
  combineWorktreeWithWorkspace,
  createOrReuseTemporaryWorkspaceFromRepos,
  createOrReuseTemporaryWorkspaceFromWorkspaces,
  promoteTemporaryWorkspace,
} from '../lib/adhoc-multi-repo-workspaces';
import { combineWorktreeWithExistingWorktree } from '../lib/adhoc-existing-worktree-join';
import { listDaemonExistingWorktreeJoinOptions } from '../lib/daemon-existing-worktree-join-route';
import { splitTemporaryWorkspaceWorktree } from '../lib/split-temporary-workspace';
import {
  approveDaemonSplitTemporaryWorkspaceDestructive,
  consumeDaemonSplitTemporaryWorkspaceDestructiveApproval,
  previewDaemonSplitTemporaryWorkspaceWorktree,
} from '../lib/daemon-split-preview-route';
import { addRepoCheckoutToWorktree } from '../lib/workspace-repo-mutators';
import { createWorktreeFromSelection } from '../lib/worktree-creation';
import { resolveWorktreeCreationSelection } from '@canopy/core-runtime/node/worktree/worktree-creation-selection';
import {
  cleanupLiveWorktreeState,
  purgeLiveWorktreeObservabilityData,
} from '../lib/worktree-live-cleanup';
import {
  recordWorkspaceCrudTelemetry,
  recordWorktreeCrudTelemetry,
} from '../lib/desktop-telemetry';
import {
  settleAll,
  trackDetachedWork,
} from '@canopy/desktop-shared/node/lib/detached-work';

async function removeRepoWorktreeFolder(
  repoWorktreePath: string,
): Promise<void> {
  // Get the branch before removing
  let branchToDelete: string | null = null;
  try {
    const branch = await getCurrentBranch(repoWorktreePath);
    if (branch && branch !== 'HEAD') branchToDelete = branch;
  } catch {
    // Worktree may already be gone
  }

  // Discover the source repo path from git metadata
  const repoPath = await getRepoRootFromWorktree(repoWorktreePath).catch(
    () => null,
  );

  if (repoPath) {
    await safeRemoveWorktree(
      repoPath,
      repoWorktreePath,
      'projects safeRemoveWorktree',
    );
    if (branchToDelete) {
      const prefs = await readPreferencesFile();
      if (prefs.deleteBranchOnArchive) {
        try {
          await deleteBranch(repoPath, branchToDelete);
        } catch {
          // Branch may already be deleted or not exist
        }
      }
    }
  } else {
    // Fallback: just force-remove the directory
    await rm(repoWorktreePath, { recursive: true, force: true });
  }
}

function validateSplitTemporaryWorkspaceRequest(
  request:
    | SplitTemporaryWorkspaceRequest
    | SplitTemporaryWorkspaceDestructiveApprovalRequest,
): void {
  validateId(request.workspaceId, 'workspaceId');
  validateId(request.worktreeId, 'worktreeId');
  if (
    request.selections === null ||
    typeof request.selections !== 'object' ||
    Array.isArray(request.selections)
  ) {
    throw new Error('selections must be a repoId → selection record');
  }
  for (const [repoId, selection] of Object.entries(request.selections)) {
    validateId(repoId, 'selections repoId');
    if (selection !== 'split' && selection !== 'remove') {
      throw new Error(
        `Invalid SplitTemporaryWorkspaceRequest selection: ${String(selection)}`,
      );
    }
  }
  if (
    request.rootAction !== undefined &&
    request.rootAction !== 'archive' &&
    request.rootAction !== 'delete'
  ) {
    throw new Error(
      `Invalid SplitTemporaryWorkspaceRequest rootAction: ${String(request.rootAction)}`,
    );
  }
  if (
    'destructiveApprovalToken' in request &&
    request.destructiveApprovalToken !== undefined &&
    (typeof request.destructiveApprovalToken !== 'string' ||
      request.destructiveApprovalToken.length === 0)
  ) {
    throw new Error('destructiveApprovalToken must be a non-empty string');
  }
}

function getAdhocAddedReposForSetup(
  response: AdhocMultiRepoCombineResponse,
): WorkspaceRepoData[] {
  const addedRepoIds = new Set(
    response.repoMappings
      .filter((mapping) => mapping.oldWorktreePath === undefined)
      .map((mapping) => mapping.destinationRepoId),
  );
  if (addedRepoIds.size === 0) {
    return [];
  }
  return response.destinationWorkspace.repos.filter((repo) =>
    addedRepoIds.has(repo.id),
  );
}

async function createInitialWorktreeForTemporaryWorkspaceResponse(
  response: CreateTemporaryWorkspaceFromReposResponse,
  getWindow: () => BrowserWindow | null,
): Promise<CreateTemporaryWorkspaceWorktreeFromReposResponse> {
  if (response.workspace.type === 'cowork') {
    throw new Error('Cannot create a worktree for a cowork project.');
  }

  const existingWorktreeIds = response.workspace.worktrees.map((worktree) =>
    worktreeNameOf(worktree),
  );

  if (response.workspace.type === 'single-repo') {
    const worktree = (
      await createWorktreeFromSelection({
        workspaceId: response.workspace.id,
        workspaceKind: 'single-repo',
        branch: { kind: 'default' },
        base: { kind: 'repository-default' },
        existingWorktreeIds,
        startPostCreateSetup: true,
        startProjectPostCreateSetup: startProjectWorktreePostCreateSetup,
        getWindow,
        deferGitSetup: true,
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
      })
    ).response;
    return { ...response, worktree };
  }

  const worktree = (
    await createWorktreeFromSelection({
      workspaceId: response.workspace.id,
      workspaceKind: 'multi-repo',
      branch: { kind: 'default' },
      base: { kind: 'repository-default' },
      existingWorktreeIds,
      startPostCreateSetup: true,
      startWorkspacePostCreateSetup: startWorkspaceWorktreePostCreateSetup,
      getWindow,
      deferGitSetup: true,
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
    })
  ).response;
  return { ...response, worktree };
}

/*
 * The window's calls as owners, so App Advisor's actions in Electron main
 * make the same ones (CAN-6003).
 */

export async function readWorkspaceSettingsDataForCaller(
  request: WorkspaceSettingsDataRequest,
): Promise<WorkspaceSettingsDataResponse> {
  validateId(request.workspaceId, 'workspaceId');
  return readWorkspaceSettingsData(request.workspaceId, request.worktreeId);
}

/** The Remote Control device behind an IPC call, or null for this computer's windows. */
function remoteControllerOf(sender: unknown): string | null {
  return typeof sender === 'object' &&
    sender !== null &&
    'id' in sender &&
    typeof sender.id === 'number'
    ? resolveRemoteBridgeSender({ id: sender.id })
    : null;
}

export function registerWorkspaceHandlers(
  getWindow: () => BrowserWindow | null,
  runtime: {
    dispatcher: Pick<
      DesktopCanopyDispatcher,
      'queryWorktreeListForLegacyIpc' | 'query' | 'instruction'
    >;
    resolveCaller: DesktopIpcCallerResolver;
  },
): void {
  const metadataCommands = (
    event: Parameters<DesktopIpcCallerResolver>[0],
  ): ProjectedWorkspaceMetadataCommands =>
    projectedWorkspaceMetadataCommands({
      dispatcher: runtime.dispatcher,
      caller: runtime.resolveCaller(event),
    });
  const lifecycleCommands = (
    event: Parameters<DesktopIpcCallerResolver>[0],
  ): ProjectedWorkspaceLifecycleCommands =>
    projectedWorkspaceLifecycleCommands({
      dispatcher: runtime.dispatcher,
      caller: runtime.resolveCaller(event),
    });
  const guardedCommands = (
    event: Parameters<DesktopIpcCallerResolver>[0],
  ): ProjectedWorkspaceGuardedCommands =>
    projectedWorkspaceGuardedCommands({
      dispatcher: runtime.dispatcher,
      caller: runtime.resolveCaller(event),
    });
  const sourceCompositionCommands = (
    event: Parameters<DesktopIpcCallerResolver>[0],
  ): ProjectedSourceCompositionCommands =>
    projectedSourceCompositionCommands({
      dispatcher: runtime.dispatcher,
      caller: runtime.resolveCaller(event),
    });
  registerIpcHandler(
    IPC_CHANNELS.workspaceCheckAddFromFolder,
    async (
      event,
      request: CheckAddWorkspaceFromFolderRequest,
    ): Promise<AddWorkspaceFromFolderCheck> => {
      // CAN-9912: answered by the core daemon; app-advisor keeps main's reader.
      const repoPath = request?.repoPath;
      if (typeof repoPath !== 'string' || !isAbsolute(repoPath)) {
        throw new Error('repoPath must be an absolute path');
      }
      return checkTrackedFolderInDaemon(
        repoPath,
        remoteControllerOf(event.sender),
      );
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.workspaceAddFromFolder,
    async (
      event,
      request: AddWorkspaceFromFolderRequest,
    ): Promise<SidebarItem & ScriptActionsAddMetadata> => {
      const { workspace, scriptActionsOperationId } = await lifecycleCommands(
        event,
      ).importFolder(request.repoPath, () =>
        createWorkspace({
          source: 'folder',
          variant: { kind: 'local-folder', folderPath: request.repoPath },
        }),
      );
      return { ...workspace, scriptActionsOperationId };
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.workspaceAddFromRemote,
    async (
      event,
      request: AddWorkspaceFromRemoteRequest,
    ): Promise<SidebarItem & ScriptActionsAddMetadata> => {
      const { jobId } = request;
      const remoteUrl = normalizeRepositoryCloneUrl(request.remoteUrl);
      if (jobId !== undefined) validateId(jobId, 'jobId');
      const commands = lifecycleCommands(event);
      const clone = async (
        progress?: AddWorkspaceFromRemoteProgress,
      ): Promise<SidebarItem & ScriptActionsAddMetadata> => {
        // The wire names what the clone names itself; the request runs as is.
        const { workspace, scriptActionsOperationId } =
          await commands.importRemote(
            { remoteUrl, name: inferCloneRepoName(remoteUrl) },
            () =>
              createWorkspace({
                source: 'remote',
                privateMemory: request.privateMemory === true,
                variant: {
                  kind: 'remote-clone',
                  remoteUrl,
                  destinationDir: request.destinationDir,
                  ...(progress ? { progress } : {}),
                },
              }),
          );
        return { ...workspace, scriptActionsOperationId };
      };
      // Typed outside the job so job snapshots keep the plain clone error.
      const rethrowAuthFailure = (error: unknown): never => {
        if (
          classifyGitHubAuthFailure(remoteUrl, error) ===
          'github_not_authenticated'
        )
          throw new GitHubAuthFailureError(error);
        throw error;
      };
      return (
        jobId === undefined
          ? clone()
          : getCloneJobs().run(
              {
                id: jobId,
                remoteUrl,
                preserveDestinationOnFailure: true,
              },
              (job) =>
                clone({
                  signal: job.signal,
                  onDestination: job.setDestination,
                  onProgress: job.progress,
                  onCloned: job.finishing,
                }),
            )
      ).catch(rethrowAuthFailure);
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.workspaceCreateNew,
    async (
      event,
      request: CreateNewWorkspaceRequest,
    ): Promise<SidebarItem & ScriptActionsAddMetadata> => {
      const { workspace, scriptActionsOperationId } = await lifecycleCommands(
        event,
      ).createWorkspace(
        { name: request.name, workspaceKind: 'single_repo' },
        () =>
          createWorkspace({
            source: 'new_single_repo',
            variant: { kind: 'new-single-repo', name: request.name },
          }),
      );
      return { ...workspace, scriptActionsOperationId };
    },
  );

  // ---- Create workspace ----
  registerIpcHandler(
    IPC_CHANNELS.workspaceCreate,
    async (
      event,
      request: CreateNewWorkspaceRequest & { privateMemory?: boolean },
    ): Promise<MultiRepoSidebarItem & ScriptActionsAddMetadata> => {
      // Created and indexed in one commit; the renderer no longer completes
      // the create with projects:save (CAN-3799 D11).
      const { workspace, scriptActionsOperationId } = await lifecycleCommands(
        event,
      ).createWorkspace(
        { name: request.name, workspaceKind: 'multi_repo' },
        () =>
          createWorkspace({
            source: 'new_multi_repo',
            privateMemory: request.privateMemory === true,
            variant: { kind: 'new-multi-repo', name: request.name },
          }),
      );
      if (workspace.type !== 'multi-repo') {
        throw new Error(
          'Created project was persisted with an unexpected type',
        );
      }
      return { ...workspace, scriptActionsOperationId };
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.workspaceCreateTemporaryFromRepos,
    async (
      event,
      request: CreateTemporaryWorkspaceFromReposRequest,
    ): Promise<CreateTemporaryWorkspaceFromReposResponse> => {
      validateTemporaryWorkspaceRepos(request.repos);
      const response = await createTemporaryWorkspaceOnDaemon(
        request.repos,
        runtime.resolveCaller(event),
      );
      requestOrgProjectAutoConversion();
      recordWorkspaceCrudTelemetry({
        action: 'create',
        workspaceId: response.workspace.id,
        source: 'temporary_from_repos',
      });
      return response;
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.workspaceCreateTemporaryWorktreeFromRepos,
    async (
      _event,
      request: CreateTemporaryWorkspaceFromReposRequest,
    ): Promise<CreateTemporaryWorkspaceWorktreeFromReposResponse> => {
      validateTemporaryWorkspaceRepos(request.repos);

      const response = await createOrReuseTemporaryWorkspaceFromRepos(
        request.repos,
      );
      const created = await createInitialWorktreeForTemporaryWorkspaceResponse(
        response,
        getWindow,
      );
      requestOrgProjectAutoConversion();
      recordWorkspaceCrudTelemetry({
        action: 'create',
        workspaceId: created.workspace.id,
        source: 'temporary_worktree_from_repos',
      });
      recordWorktreeCrudTelemetry({
        action: 'create',
        workspaceId: created.workspace.id,
        source: 'temporary_worktree_from_repos',
      });
      return created;
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.workspaceCreateTemporaryWorktreeFromWorkspaces,
    async (
      _event,
      request: CreateTemporaryWorkspaceFromWorkspacesRequest,
    ): Promise<CreateTemporaryWorkspaceWorktreeFromWorkspacesResponse> => {
      if (
        !Array.isArray(request.workspaceIds) ||
        request.workspaceIds.length === 0
      ) {
        throw new Error('Choose at least one project');
      }
      for (const workspaceId of request.workspaceIds) {
        validateId(workspaceId, 'workspaceId');
      }

      const response = await createOrReuseTemporaryWorkspaceFromWorkspaces(
        request.workspaceIds,
      );
      const created = await createInitialWorktreeForTemporaryWorkspaceResponse(
        response,
        getWindow,
      );
      requestOrgProjectAutoConversion();
      recordWorkspaceCrudTelemetry({
        action: 'create',
        workspaceId: created.workspace.id,
        source: 'temporary_worktree_from_workspaces',
      });
      recordWorktreeCrudTelemetry({
        action: 'create',
        workspaceId: created.workspace.id,
        source: 'temporary_worktree_from_workspaces',
      });
      return created;
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.workspaceInitGit,
    async (
      event,
      request: WorkspaceInitGitRequest,
    ): Promise<WorkspaceInitGitResponse> => {
      validateId(request.workspaceId, 'workspaceId');
      return sourceCompositionCommands(event).initializeSourceRepo(
        {
          workspaceId: request.workspaceId,
          ...(request.repoName !== undefined && { repoName: request.repoName }),
        },
        async () =>
          (await initializeSourceRepoOnDaemon(
            { workspaceId: request.workspaceId, repoName: request.repoName },
            runtime.resolveCaller(event),
          )) ??
          initializeWorkspaceSourceRepo({
            workspaceId: request.workspaceId,
            repoName: request.repoName,
            source: 'workspace_settings',
          }),
      );
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.workspaceAttachOrigin,
    async (event, request: WorkspaceAttachOriginRequest): Promise<void> => {
      validateId(request.workspaceId, 'workspaceId');
      const config = await readWorkspaceConfigForIpc(
        request.workspaceId,
        'ipc-workspaces',
        {
          dispatcher: runtime.dispatcher,
          caller: runtime.resolveCaller(event),
        },
      );
      if (config.temporary === true) {
        throw new Error(
          'Promote this temporary project before attaching a remote.',
        );
      }
      if (!config.sourceRepoPath) {
        throw new Error('Project does not have a source repository');
      }

      const remoteUrl = request.remoteUrl.trim();
      if (!isSafeWorkerGitRemoteUrl(remoteUrl)) {
        throw new Error('Invalid remote URL.');
      }
      const referenceRepoPath = await resolveWorkspaceReferenceRepoPath(
        config.sourceRepoPath,
      );
      const attachDirect = (): Promise<void> =>
        addRemoteAndSync(referenceRepoPath, remoteUrl);
      const parsedScope = WorkerGitRecordedRepositoryScopeSchema.safeParse({
        workspaceId: request.workspaceId,
      });
      if (parsedScope.success) {
        await routeWindowRemoteAttach(
          runtime.resolveCaller(event),
          event.sender ? { sender: event.sender } : undefined,
          { scope: parsedScope.data, remoteUrl },
          attachDirect,
        );
      } else {
        await attachDirect();
      }
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.workspaceReadSettingsData,
    (_event, request: WorkspaceSettingsDataRequest) =>
      readWorkspaceSettingsDataForCaller(request),
  );

  registerIpcHandler(
    IPC_CHANNELS.workspaceReadReadiness,
    async (
      _event,
      request: ReadWorkspaceReadinessRequest,
    ): Promise<ReadWorkspaceReadinessResponse> => {
      validateId(request.workspaceId, 'workspaceId');
      if (request.worktreeId !== undefined) {
        validateId(request.worktreeId, 'worktreeId');
      }
      return computeWorkspaceReadinessAudit(
        request.workspaceId,
        request.worktreeId,
      );
    },
  );

  registerIpcHandler<[SetWorkspaceArchiveRetentionRequest], void>(
    IPC_CHANNELS.workspaceSetArchiveRetention,
    async (
      event,
      request: SetWorkspaceArchiveRetentionRequest,
    ): Promise<void> => {
      await guardedCommands(event).updateRetention({
        workspaceId: request.workspaceId,
        patch: {
          archiveRetentionDays: request.archiveRetentionDays,
          ...(request.autoArchiveDays !== undefined
            ? { autoArchiveDays: request.autoArchiveDays }
            : {}),
          ...(request.autoArchiveDeleteBranch !== undefined
            ? { autoArchiveDeleteBranch: request.autoArchiveDeleteBranch }
            : {}),
        },
        source: 'workspace_settings',
      });
    },
  );

  registerIpcHandler<[SetWorkspaceStartPageRequest], void>(
    IPC_CHANNELS.workspaceSetStartPage,
    async (event, request): Promise<void> => {
      validateId(request.workspaceId, 'workspaceId');
      await metadataCommands(event).saveMetadata({
        workspaceId: request.workspaceId,
        patch: {
          // Omitted clears the local override; null explicitly disables it.
          startPage:
            request.startPage === undefined
              ? { kind: 'inherit' }
              : { kind: 'set', startPage: request.startPage },
        },
        source: 'desktop_set_start_page',
      });
    },
  );

  registerIpcHandler<[SetWorkspacePrivateMemoryRequest], SidebarItem>(
    IPC_CHANNELS.workspaceSetPrivateMemory,
    async (event, request): Promise<SidebarItem> => {
      validateId(request.workspaceId, 'workspaceId');
      if (request.worktreeId !== undefined)
        validateId(request.worktreeId, 'worktreeId');
      if (typeof request.privateMemory !== 'boolean') {
        throw new Error('Private memory must be a boolean');
      }
      const item = await setWorkspacePrivateMemory(
        {
          projectId: request.workspaceId,
          worktreeId: request.worktreeId ?? request.workspaceId,
          privateMemory: request.privateMemory,
        },
        (update) => metadataCommands(event).updatePrivateMemory(update),
      );
      sendToAllWindows(IPC_CHANNELS.workspacePrivateMemoryChanged, item.id);
      return item;
    },
  );

  registerIpcHandler<
    [ResolveProjectStartPageRequest],
    ResolveProjectStartPageResponse
  >(
    IPC_CHANNELS.startPageResolve,
    async (event, request): Promise<ResolveProjectStartPageResponse> => {
      validateId(request.projectId, 'projectId');
      if (request.worktreeId !== undefined) {
        validateId(request.worktreeId, 'worktreeId');
      }
      // CAN-9912: answered by the core daemon.
      return resolveStartPageInDaemon(
        request,
        remoteControllerOf(event.sender),
      );
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.workspaceRequestReferenceRepoRefresh,
    (_event, request: WorkspaceRequestReferenceRepoRefreshRequest): void => {
      validateId(request.workspaceId, 'workspaceId');
      // A hint: best effort, never a failed call or a daemon health mark.
      requestRefresh(request.workspaceId, request.force ?? false);
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.workspaceApplySourceChanges,
    async (
      event,
      request: WorkspaceApplySourceChangesRequest,
    ): Promise<WorkspaceApplySourceChangesResponse> => {
      validateId(request.workspaceId, 'workspaceId');
      if (request.target.mode === 'existing') {
        validateId(request.target.worktreeId, 'worktreeId');
      }

      const response = await sourceCompositionCommands(
        event,
      ).applySourceChanges(request.workspaceId, request, () =>
        getOrgMemberMultiRepoSync().applySourceChanges(
          request.workspaceId,
          request,
          () =>
            applySourceChanges({
              kind: 'workspace',
              caller: runtime.resolveCaller(event),
              git: sourceChangeGit(
                request.workspaceId,
                runtime.dispatcher,
                runtime.resolveCaller(event),
              ),
              source: 'workspace_settings',
              request,
              getWindow,
              onApplied: (event) => {
                const window = getWindow();
                if (!window) {
                  return;
                }
                sendToWindow(
                  window,
                  IPC_CHANNELS.workspaceSourceChangesApplied,
                  event,
                );
              },
            }),
        ),
      );
      requestRefresh(request.workspaceId, true);
      recordWorkspaceCrudTelemetry({
        action: 'update',
        workspaceId: request.workspaceId,
        source: 'apply_source_changes',
      });
      return response;
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.workspaceReadDriftSummary,
    async (
      event,
      request: ReadWorkspaceDriftSummaryRequest,
    ): Promise<ReadWorkspaceDriftSummaryResponse> => {
      validateId(request.workspaceId, 'workspaceId');
      validateId(request.worktreeId, 'worktreeId');
      // CAN-9910: the daemon serves the counts; no in-process read. Checkpoint:
      // checkpoints/files/2026-12-13-CAN-9910-workspace-drift-summary-daemon.md
      // (next: settings drift details, still in process in workspace-source).
      return readWorkspaceDriftSummaryInDaemon(
        { workspaceId: request.workspaceId, worktreeId: request.worktreeId },
        runtime.resolveCaller(event),
      );
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.workspaceConvertType,
    async (event, request: ConvertWorkspaceTypeRequest): Promise<void> => {
      validateId(request.workspaceId, 'workspaceId');

      const targetType =
        request.targetType === 'multi-repo' ? 'multi-repo' : 'single-repo';
      const caller = runtime.resolveCaller(event);
      await sourceCompositionCommands(event).convertType(
        {
          workspaceId: request.workspaceId,
          targetType,
          ...(request.claudeMdMode !== undefined && {
            claudeMdMode: request.claudeMdMode,
          }),
        },
        async () => {
          // CAN-9912: the daemon decides a window's conversion to
          // single-repo where selected; to multi-repo stays in process.
          if (
            targetType === 'single-repo' &&
            (await convertToSingleRepoOnDaemon(request.workspaceId, caller))
          )
            return;
          await convertWorkspaceType({
            workspaceId: request.workspaceId,
            targetType,
            claudeMdMode: request.claudeMdMode,
            source: 'workspace_settings',
          });
        },
      );
      recordWorkspaceCrudTelemetry({
        action: 'convert',
        workspaceId: request.workspaceId,
        source: request.targetType,
      });
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.workspaceImportFromRepo,
    async (
      _event,
      request: WorkspaceImportFromRepoRequest,
    ): Promise<WorkspaceImportFromRepoResponse> => {
      const { workspace, clonedRepoIds, scriptActionsOperationId } =
        await createWorkspace({
          source: 'import_from_repo',
          variant: { kind: 'repository-manifest', repoPath: request.repoPath },
        });
      if (workspace.type !== 'multi-repo') {
        throw new Error(
          'Imported project was persisted with an unexpected type',
        );
      }
      return { workspace, clonedRepoIds, scriptActionsOperationId };
    },
  );

  // Validate combine requests before delegating to the backend service and
  // triggering any follow-up discovery or setup work required by the response.
  registerIpcHandler(
    IPC_CHANNELS.workspaceCombineWorktreeWithWorkspace,
    async (
      _event,
      request: AdhocMultiRepoCombineRequest,
    ): Promise<AdhocMultiRepoCombineResponse> => {
      validateId(request.sourceWorkspaceId, 'sourceWorkspaceId');
      validateId(request.sourceWorktreeId, 'sourceWorktreeId');
      if (
        request.joinWorkspaceId !== undefined &&
        typeof request.joinWorkspaceId !== 'string'
      ) {
        throw new Error('joinWorkspaceId must be a string');
      }
      if (
        request.joinWorkspaceIds !== undefined &&
        (!Array.isArray(request.joinWorkspaceIds) ||
          request.joinWorkspaceIds.some(
            (joinWorkspaceId) => typeof joinWorkspaceId !== 'string',
          ))
      ) {
        throw new Error('joinWorkspaceIds must be an array of strings');
      }
      const joinWorkspaceIds = [
        ...(request.joinWorkspaceIds ?? []),
        ...(request.joinWorkspaceId ? [request.joinWorkspaceId] : []),
      ];
      if (joinWorkspaceIds.length === 0) {
        throw new Error('Choose at least one project to add');
      }
      for (const joinWorkspaceId of joinWorkspaceIds) {
        validateId(joinWorkspaceId, 'joinWorkspaceId');
      }
      if (
        request.mode !== 'temporary' &&
        request.mode !== 'update-source-workspace'
      ) {
        throw new Error(
          `Invalid AdhocMultiRepoCombineRequest.mode: ${String(request.mode)}`,
        );
      }
      const response = await bindCombinationAfterJoin(
        await combineWorktreeWithWorkspace(request),
        request.mode,
      );
      const setupRepos = getAdhocAddedReposForSetup(response);
      if (setupRepos.length > 0) {
        trackDetachedWork(() =>
          startWorkspaceWorktreePostCreateSetup({
            workspaceId: response.destinationWorkspaceId,
            worktreeId: response.destinationWorktreeId,
            repos: setupRepos,
            getWindow,
          }),
        );
      } else if (request.mode === 'update-source-workspace') {
        triggerDiscovery(
          response.destinationWorkspaceId,
          response.destinationWorktreeId,
          getWindow,
        );
      }
      requestOrgProjectAutoConversion();
      recordWorkspaceCrudTelemetry({
        action: 'update',
        workspaceId: response.destinationWorkspaceId,
        source: 'combine_worktree',
      });
      recordWorktreeCrudTelemetry({
        action: 'create',
        workspaceId: response.destinationWorkspaceId,
        source: 'combine_worktree',
      });
      return response;
    },
  );

  // ---- Adhoc multi-repo: list eligible join workspaces ----
  registerIpcHandler(
    IPC_CHANNELS.workspaceListAdhocMultiRepoJoinOptions,
    async (
      _event,
      request: AdhocMultiRepoJoinOptionsRequest,
    ): Promise<AdhocMultiRepoJoinOptionsResponse> => {
      return listDaemonAdhocMultiRepoJoinOptions(request);
    },
  );

  // ---- Existing-worktree join: combine source with an existing worktree ----
  registerIpcHandler(
    IPC_CHANNELS.workspaceCombineWorktreeWithExistingWorktree,
    async (
      _event,
      request: AdhocExistingWorktreeCombineRequest,
    ): Promise<AdhocExistingWorktreeCombineResponse> => {
      validateId(request.sourceWorkspaceId, 'sourceWorkspaceId');
      validateId(request.sourceWorktreeId, 'sourceWorktreeId');
      validateId(request.joinWorkspaceId, 'joinWorkspaceId');
      validateId(request.joinWorktreeId, 'joinWorktreeId');
      if (
        request.mode !== 'temporary' &&
        request.mode !== 'update-source-workspace'
      ) {
        throw new Error(
          `Invalid AdhocExistingWorktreeCombineRequest.mode: ${String(
            request.mode,
          )}`,
        );
      }
      const response = await bindCombinationAfterJoin(
        await combineWorktreeWithExistingWorktree(request),
        request.mode,
      );
      // Joined checkouts arrive with their setup already run in the original
      // worktree, so there is no post-create setup pass; refresh discovery on
      // the destination instead.
      triggerDiscovery(
        response.destinationWorkspaceId,
        response.destinationWorktreeId,
        getWindow,
      );
      requestOrgProjectAutoConversion();
      recordWorkspaceCrudTelemetry({
        action: 'update',
        workspaceId: response.destinationWorkspaceId,
        source: 'combine_existing_worktree',
      });
      recordWorktreeCrudTelemetry({
        action:
          request.mode === 'update-source-workspace' ? 'update' : 'create',
        workspaceId: response.destinationWorkspaceId,
        source: 'combine_existing_worktree',
      });
      return response;
    },
  );

  // ---- Existing-worktree join: list eligible existing worktrees ----
  registerIpcHandler(
    IPC_CHANNELS.workspaceListExistingWorktreeJoinOptions,
    async (
      _event,
      request: ExistingWorktreeJoinOptionsRequest,
    ): Promise<ExistingWorktreeJoinOptionsResponse> => {
      validateId(request.sourceWorkspaceId, 'sourceWorkspaceId');
      validateId(request.sourceWorktreeId, 'sourceWorktreeId');
      return listDaemonExistingWorktreeJoinOptions(request);
    },
  );

  // ---- Adhoc multi-repo: promote temporary workspace ----
  registerIpcHandler(
    IPC_CHANNELS.workspacePromoteTemporary,
    async (
      event,
      request: PromoteTemporaryWorkspaceRequest,
    ): Promise<MultiRepoSidebarItem> => {
      validateId(request.workspaceId, 'workspaceId');
      if (
        typeof request.name !== 'string' ||
        request.name.trim().length === 0
      ) {
        throw new Error('PromoteTemporaryWorkspaceRequest.name is required');
      }
      const workspace = await sourceCompositionCommands(event).promote(
        { workspaceId: request.workspaceId, name: request.name },
        async () =>
          (await promoteOnDaemon(request, runtime.resolveCaller(event))) ??
          promoteTemporaryWorkspace(request),
      );
      recordWorkspaceCrudTelemetry({
        action: 'promote',
        workspaceId: request.workspaceId,
        source: 'temporary',
      });
      return workspace;
    },
  );

  // ---- Adhoc multi-repo: split temporary workspace worktree ----
  registerIpcHandler(
    IPC_CHANNELS.workspaceSplitTemporaryPreview,
    async (
      _event,
      request: SplitTemporaryWorkspacePreviewRequest,
    ): Promise<SplitTemporaryWorkspacePreviewResponse> => {
      validateId(request.workspaceId, 'workspaceId');
      validateId(request.worktreeId, 'worktreeId');
      return previewDaemonSplitTemporaryWorkspaceWorktree(request);
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.workspaceSplitTemporaryApproveDestructive,
    async (
      _event,
      request: SplitTemporaryWorkspaceDestructiveApprovalRequest,
    ): Promise<SplitTemporaryWorkspaceDestructiveApprovalResponse> => {
      validateSplitTemporaryWorkspaceRequest(request);
      if (
        typeof request.previewRevision !== 'string' ||
        request.previewRevision.length === 0
      ) {
        throw new Error(
          'SplitTemporaryWorkspaceDestructiveApprovalRequest.previewRevision is required',
        );
      }
      assertNotSplitLocked(
        request.workspaceId,
        request.worktreeId,
        'approving the project split',
      );
      return approveDaemonSplitTemporaryWorkspaceDestructive(request);
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.workspaceSplitTemporary,
    async (
      _event,
      request: SplitTemporaryWorkspaceRequest,
    ): Promise<SplitTemporaryWorkspaceResponse> => {
      validateSplitTemporaryWorkspaceRequest(request);

      // Split PR lockdown: refuse to dissolve a worktree mid-split.
      assertNotSplitLocked(
        request.workspaceId,
        request.worktreeId,
        'splitting the project',
      );
      const response = await splitTemporaryWorkspaceWorktree(request, {
        consumeDestructiveApproval: async (preview): Promise<void> => {
          await consumeDaemonSplitTemporaryWorkspaceDestructiveApproval(
            request,
            preview,
          );
        },
        liveServices: {
          cleanupLiveState: cleanupLiveWorktreeState,
          purgeObservabilityData: purgeLiveWorktreeObservabilityData,
        },
        onSplitWorktreeReady: (payload): void => {
          const window = getWindow();
          if (!window) {
            return;
          }
          sendToWindow(window, IPC_CHANNELS.worktreeGitReady, payload);
        },
        onSplitWorktreeFailed: (payload): void => {
          const window = getWindow();
          if (!window) {
            return;
          }
          sendToWindow(window, IPC_CHANNELS.worktreeGitFailed, payload);
        },
        onComplete: (payload): void => {
          if (payload.success) requestOrgProjectAutoConversion();
          queueTrackedGitHubWorktreeSync();
          const window = getWindow();
          if (!window) {
            return;
          }
          sendToWindow(
            window,
            IPC_CHANNELS.workspaceSplitTemporaryComplete,
            payload,
          );
        },
      });
      recordWorktreeCrudTelemetry({
        action: 'delete',
        workspaceId: request.workspaceId,
        source: 'split_temporary_workspace',
      });
      return response;
    },
  );

  // ---- Add repo to workspace ----
  registerIpcHandler(
    IPC_CHANNELS.workspaceAddRepo,
    async (
      event,
      request: AddRepoToWorkspaceRequest,
    ): Promise<AddRepoToWorkspaceResponse> => {
      validateId(request.workspaceId, 'workspaceId');
      if (!request.repoPath || !isAbsolute(request.repoPath)) {
        throw new Error('repoPath must be an absolute path');
      }

      // Resolved before the organization sync, so an untrusted sender changes nothing.
      const commands = metadataCommands(event);
      // An organization's multi-repo project takes only the organization's
      // repositories, and the organization follows the change (CAN-3546).
      let scriptActionsOperationId: string | undefined;
      const response = {
        repo: await getOrgMemberMultiRepoSync().addRepo(
          request.workspaceId,
          request.repoPath,
          // `addToSourceControl` is deprecated and ignored: a repository
          // enters `canopy.json` through `workspace:apply-source-changes`.
          async ({ organizationSynced }) => {
            const added = await commands.saveRepositoryAdd({
              workspaceId: request.workspaceId,
              source: 'workspace_settings',
              repository: { repoPath: request.repoPath },
              organizationSynced,
            });
            scriptActionsOperationId = added.scriptActionsOperationId;
            return added;
          },
        ),
      };
      recordWorkspaceCrudTelemetry({
        action: 'update',
        workspaceId: request.workspaceId,
        source: 'add_repo',
      });
      return { ...response, scriptActionsOperationId };
    },
  );

  // ---- Remove repo from workspace (config-only; worktree cleanup is user-driven) ----
  registerIpcHandler(
    IPC_CHANNELS.workspaceRemoveRepo,
    async (event, request: RemoveRepoFromWorkspaceRequest): Promise<void> => {
      validateId(request.workspaceId, 'workspaceId');
      validateId(request.repoId, 'repoId');

      const commands = metadataCommands(event);
      await getOrgMemberMultiRepoSync().removeRepo(
        request.workspaceId,
        request.repoId,
        async ({ organizationSynced }): Promise<void> => {
          await commands.saveRepositoryRemoval({
            workspaceId: request.workspaceId,
            repoId: request.repoId,
            source: 'workspace_settings',
            organizationSynced,
          });
        },
      );
      recordWorkspaceCrudTelemetry({
        action: 'update',
        workspaceId: request.workspaceId,
        source: 'remove_repo',
      });
    },
  );

  // ---- Create workspace worktree (all repos) ----
  registerIpcHandler(
    IPC_CHANNELS.workspaceCreateWorktree,
    async (
      event,
      request: CreateWorkspaceWorktreeRequest,
    ): Promise<CreateWorkspaceWorktreeResponse> => {
      validateId(request.workspaceId, 'workspaceId');
      assertMutuallyExclusiveWorktreeBaseSources(request);
      const baseBranch = validateOptionalWorktreeBaseBranch(request.baseBranch);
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
        await lifecycleCommands(event).createWorktree(
          {
            workspaceId: request.workspaceId,
            branchName: request.branchName,
            existingBranch: request.existingBranch,
            suggestedBranch: request.suggestedBranch,
            baseBranch,
            baseWorktreeId: request.baseWorktreeId,
            sidebarItemGroupId: request.sidebarItemGroupId,
            worktreeId: request.worktreeId,
          },
          () =>
            createWorktreeFromSelection({
              workspaceId: request.workspaceId,
              workspaceKind: 'multi-repo',
              ...relayed,
              ...resolveWorktreeCreationSelection(
                {
                  baseWorktreeId: request.baseWorktreeId,
                  baseBranch,
                  existingBranch: request.existingBranch,
                  branchName: request.branchName,
                  suggestedBranch: request.suggestedBranch,
                },
                'multi-repo',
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
              startWorkspacePostCreateSetup:
                startWorkspaceWorktreePostCreateSetup,
              getWindow,
              deferGitSetup: true,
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
              onNeedsRepair: (payload): void => {
                const window = getWindow();
                if (!window) {
                  return;
                }
                sendToWindow(window, IPC_CHANNELS.worktreeNeedsRepair, payload);
              },
            }),
        )
      ).response;
      recordWorktreeCrudTelemetry({
        action: 'create',
        workspaceId: request.workspaceId,
        source: 'multi_repo',
      });
      // CAN-10290 S2b: a Bot's create that now waits with no first message
      // says so, so its window holds back the prompt (main holds it).
      if (
        relayed &&
        !response.needsRepair &&
        (await (
          await import('../bots/bot-work-limit')
        ).botHoldOf(request.workspaceId, response.id))
      )
        return { ...response, botHold: true };
      return response;
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.workspaceRepairWorktree,
    async (
      event,
      request: WorkspaceRepairWorktreeRequest,
    ): Promise<WorkspaceRepairWorktreeResponse> => {
      return withStorageAdmission([WORKTREE_LIST_STORAGE], async () => {
        validateId(request.workspaceId, 'workspaceId');
        validateId(request.worktreeId, 'worktreeId');
        const { workspaceId, worktreeId } = request;
        assertWritableScope(workspaceId);
        const caller = runtime.resolveCaller(event);
        // Bridge callers cannot borrow the launching desktop's peer session.
        const repairForBridge = async (): Promise<WorktreeRepairOutcome> => {
          const readRow = async (): Promise<WorktreeData | undefined> => {
            const { legacyResult } =
              await runtime.dispatcher.queryWorktreeListForLegacyIpc(
                { scope: { workspaceId } },
                { caller },
              );
            if (!Array.isArray(legacyResult)) {
              throw new Error('Scoped worktree projection was not captured.');
            }
            return legacyResult.find((row) => row.uuid === worktreeId);
          };
          // Each checkout's configured repository, by the target objects
          // `checkouts` hands core.
          const repositories = new Map<
            WorktreeCreateTarget,
            { repoPath: string }
          >();
          const repositoryOf = (target: WorktreeCreateTarget): string => {
            const repository = repositories.get(target);
            if (!repository) throw new Error('Unknown repair checkout.');
            return repository.repoPath;
          };
          const folderPath = (target: WorktreeCreateTarget): string =>
            getWorkspaceWorktreeRepoDir(
              workspaceId,
              worktreeId,
              target.repoId ?? '',
            );
          return repairWorktree(
            {
              readRow,
              ensureDataDir: async () => {
                await mkdir(getWorktreeDataDir(workspaceId, worktreeId), {
                  recursive: true,
                });
              },
              rootFiles: {
                repair: (_target, restoreClaudeMd) =>
                  repairWorkspaceRootWorktree(
                    workspaceId,
                    worktreeId,
                    restoreClaudeMd,
                  ),
              },
              checkouts: async (row) => {
                const effectiveConfig =
                  await readEffectiveWorkspaceConfig(workspaceId);
                const includedRepoIds = row?.includedRepoIds;
                // A recorded row's shared checkout goes where its record (and
                // so every reader) places it, once; a row without one keeps
                // repos/<id>. Repair restores only the repositories the
                // worktree selected; a missing scope means every configured
                // repository, [] root-only.
                return memberCheckoutRepairTargets(
                  effectiveConfig.localConfig.repos,
                  effectiveConfig.repos.filter(
                    (repo) =>
                      includedRepoIds === undefined ||
                      includedRepoIds.includes(repo.id),
                  ),
                  row?.creation,
                ).map(({ dirName, repo, members }) => {
                  const target = { workspaceId, worktreeId, repoId: dirName };
                  repositories.set(target, repo);
                  return {
                    target,
                    repoId: repo.id,
                    name: repo.name,
                    members: members.map((member) => {
                      const memberTarget = {
                        workspaceId,
                        worktreeId,
                        repoId: member.dirName,
                      };
                      repositories.set(memberTarget, member.repo);
                      return { target: memberTarget, name: member.repo.name };
                    }),
                  };
                });
              },
              folders: {
                exists: (target) => pathExists(folderPath(target)),
                isRegistered: (target, checkout) =>
                  isRegisteredWorktreePath(
                    repositoryOf(checkout.target),
                    folderPath(target),
                  ),
              },
              dirs: {
                prepareParent: async (target) => {
                  await mkdir(dirname(folderPath(target)), { recursive: true });
                },
              },
              branchFacts: {
                existsAfterFetch: async (target, branch) => {
                  const repoPath = repositoryOf(target);
                  await fetchOrigin(repoPath);
                  const [local, remote] = await settleAll([
                    doesLocalBranchExist(repoPath, branch),
                    doesRemoteBranchExist(repoPath, branch),
                  ]);
                  return { local, remote };
                },
              },
              git: {
                add: (target, branch, mode) => {
                  const repoPath = repositoryOf(target);
                  const path = folderPath(target);
                  if (mode?.kind === 'existingBranch')
                    return createWorktreeForExistingBranch(
                      repoPath,
                      path,
                      branch,
                    );
                  if (mode?.kind === 'startPoint')
                    return createWorktreeFromStartPoint(
                      repoPath,
                      path,
                      branch,
                      mode.startPoint,
                    );
                  return createWorktree(repoPath, path, branch);
                },
              },
              decisions: {
                recordCheckoutRepository: async (checkout, rowCreatedAt) => {
                  await recordCheckoutRepository({
                    workspaceId,
                    worktreeId,
                    createdAt: rowCreatedAt,
                    checkoutPath: folderPath(checkout.target),
                    repositoryPath: repositoryOf(checkout.target),
                  });
                },
                completeSourceRootRepair: async (rowCreatedAt, operationId) =>
                  (
                    await reconcileWorktreeRecovery({
                      kind: 'complete-source-root-repair',
                      workspaceId,
                      worktreeId,
                      createdAt: rowCreatedAt,
                      operationId,
                    })
                  ).worktree ?? null,
              },
            },
            {
              workspaceId,
              worktreeId,
              branchName: request.branchName,
              ...(request.existingBranch !== undefined && {
                existingBranch: request.existingBranch,
              }),
              restoreClaudeMd: request.restoreClaudeMd ?? true,
              ...(request.trackedRepoBaseBranches !== undefined && {
                trackedRepoBaseBranches: request.trackedRepoBaseBranches,
              }),
            },
          );
        };
        const { createdAt, completedBranchName } = isDaemonRoutableWindowSender(
          caller,
          event.sender?.id,
        )
          ? await repairWorktreeOnDaemon(request)
          : await repairForBridge();
        // The deferred create ended at needs-repair without a ready event, so
        // this repair is the row's readiness decision. Announce it like a
        // finished Phase B: the renderer releases work it queued while the
        // row was pending. A completion whose answer was lost leaves the setup
        // pending, so a later plain repair announces it too (CAN-10720).
        if (
          completedBranchName !== undefined ||
          isWorktreeGitSetupPending(workspaceId, worktreeId)
        ) {
          const readyEvent: WorktreeGitReadyEvent = {
            projectId: workspaceId,
            worktreeId,
            branchName: completedBranchName ?? request.branchName,
          };
          refreshCachedDiffStats(workspaceId, worktreeId);
          sendToWindow(getWindow(), IPC_CHANNELS.worktreeGitReady, readyEvent);
        }

        // A deferred create that stopped at needs-repair left its Git setup
        // pending; this repair is its outcome, so sends held for the setup
        // dispatch now.
        settleWorktreeGitSetup(workspaceId, worktreeId, 'ready');
        triggerDiscovery(workspaceId, worktreeId, getWindow);
        recordWorktreeCrudTelemetry({
          action: 'repair',
          workspaceId,
          source: 'multi_repo',
        });
        return {
          id: worktreeId,
          branchName: request.branchName,
          ...(createdAt === undefined ? {} : { createdAt }),
          trackedRepoBaseBranches: request.trackedRepoBaseBranches,
        };
      });
    },
  );

  // ---- Add a single repo to a single worktree ----
  registerIpcHandler(
    IPC_CHANNELS.workspaceAddRepoToWorktree,
    async (event, request: AddRepoToWorktreeRequest): Promise<void> => {
      validateId(request.workspaceId, 'workspaceId');
      validateId(request.worktreeId, 'worktreeId');
      validateId(request.repoId, 'repoId');

      assertWritableScope(request.workspaceId);
      const caller = runtime.resolveCaller(event);
      if (isDaemonRoutableWindowCaller(caller)) {
        // The IPC contract carries IDs only. Never forward a renderer-supplied
        // branch override or fall back to a second checkout after a failed RPC.
        const { workspaceId, worktreeId, repoId } = request;
        await addRepoToWorktreeOnDaemon(
          { workspaceId, worktreeId, repoId },
          caller,
        );
      } else {
        // A bridge caller cannot borrow the launching desktop's peer session.
        const repo = await readWorkspaceRepoOrThrow({
          workspaceId: request.workspaceId,
          repoId: request.repoId,
          notFoundMessage: `Repo ${request.repoId} not found in project config`,
        });
        await addRepoCheckoutToWorktree(
          request.workspaceId,
          request.worktreeId,
          repo,
        );
      }
      recordWorktreeCrudTelemetry({
        action: 'update',
        workspaceId: request.workspaceId,
        source: 'add_repo_to_worktree',
      });
    },
  );

  // ---- Remove a single repo from a single worktree ----
  registerIpcHandler(
    IPC_CHANNELS.workspaceRemoveRepoFromWorktree,
    async (event, request: RemoveRepoFromWorktreeRequest): Promise<void> => {
      validateId(request.workspaceId, 'workspaceId');
      validateId(request.worktreeId, 'worktreeId');
      validateId(request.repoId, 'repoId');

      assertWritableScope(request.workspaceId);
      const caller = runtime.resolveCaller(event);
      if (isDaemonRoutableWindowSender(caller, event.sender?.id)) {
        const { workspaceId, worktreeId, repoId } = request;
        const removed = await removeRepoFromWorktreeOnDaemon(
          { workspaceId, worktreeId, repoId },
          caller,
        );
        if (!removed)
          throw new CanopyOperationError({
            kind: 'unavailable',
            message: 'Worktree repository removal is unavailable.',
            retry: { kind: 'never' },
          });
      } else {
        const repoWorktreePath = getWorkspaceWorktreeRepoDir(
          request.workspaceId,
          request.worktreeId,
          request.repoId,
        );
        // A stale folder can hold the checkout a remaining member reads; the
        // forced removal below would delete its work. It goes only once no
        // member is shown to read it: when that is unknown the folder and its
        // branch are kept (leaked, not refused). Hooks and PR tracking are
        // keyed by this member's id alone, so they are cleared either way.
        const use = await staleCheckoutUse(
          request.workspaceId,
          request.worktreeId,
          request.repoId,
        );
        if (use.kind === 'used')
          throw new Error(
            `"${request.repoId}" is still the checkout for ${use.memberName}, so it was not removed.`,
          );
        await stopHooksForRepoTarget({
          projectId: request.workspaceId,
          worktreeId: request.worktreeId,
          repoId: request.repoId,
        }).catch(() => {});
        await deletePrTrackingState({
          projectId: request.workspaceId,
          worktreeId: request.worktreeId,
          repoStorageKey: getWorkspaceRepoStorageKey(request.repoId),
        }).catch(() => {});
        if (use.kind === 'unused')
          await removeRepoWorktreeFolder(repoWorktreePath);
        else
          logMainProcessWarn(
            `[workspaces] Kept ${repoWorktreePath}: ${use.reason}, so a remaining member may still use it.`,
            use.cause,
          );
      }
      recordWorktreeCrudTelemetry({
        action: 'update',
        workspaceId: request.workspaceId,
        source: 'remove_repo_from_worktree',
      });
    },
  );

  // ---- Archive workspace worktree ----
  registerIpcHandler(
    IPC_CHANNELS.workspaceArchiveWorktree,
    async (
      event,
      request: ArchiveWorkspaceWorktreeRequest,
    ): Promise<ArchiveWorktreeResponse> => {
      validateId(request.workspaceId, 'workspaceId');
      // A read-only scope archives nothing, for every caller (CAN-7446).
      assertWritableScope(request.workspaceId);
      validateId(request.worktreeId, 'worktreeId');
      if (request.remainingWorktreeOrder) {
        for (
          let index = 0;
          index < request.remainingWorktreeOrder.length;
          index += 1
        ) {
          validateId(
            request.remainingWorktreeOrder[index],
            `remainingWorktreeOrder[${index}]`,
          );
        }
      }
      if (request.expectedRemainingWorktreeOrder) {
        for (
          let index = 0;
          index < request.expectedRemainingWorktreeOrder.length;
          index += 1
        ) {
          validateId(
            request.expectedRemainingWorktreeOrder[index],
            `expectedRemainingWorktreeOrder[${index}]`,
          );
        }
      }
      const teardown = archiveTeardownOption(request.runTeardown);

      const lifecycle = lifecycleCommands(event);
      const response = await refreshBranchOnConfirmedBranchRefusal(
        { projectId: request.workspaceId, worktreeId: request.worktreeId },
        getWindow,
        () =>
          withTypedArchiveRefusal(
            {
              ...request,
              intent: worktreeRemovalIntent(request.lockAfterArchive),
            },
            () =>
              lifecycle.archiveWorktree(request, () =>
                archiveWorktree(
                  {
                    workspaceId: request.workspaceId,
                    worktreeId: request.worktreeId,
                    source: 'multi_repo',
                    expectedKind: 'multi-repo',
                    ...teardown,
                    expectedCreatedAt: request.expectedCreatedAt,
                    expectedBranchName: request.expectedBranchName,
                    deleteBranch: request.deleteBranch,
                    lockAfterArchive: request.lockAfterArchive,
                    deleteWithoutRetentionIfMissing:
                      request.deleteWithoutRetentionIfMissing,
                    remainingWorktreeOrder: request.remainingWorktreeOrder,
                    expectedRemainingWorktreeOrder:
                      request.expectedRemainingWorktreeOrder,
                  },
                  { telemetryParent: 'inherit' },
                ),
              ),
            describeWorktreeDiscardThroughDaemon,
          ),
      );
      if (!response.refusal)
        removeCachedWorktreeDiffStats(request.workspaceId, request.worktreeId);
      return response;
    },
  );

  // ---- Delete workspace (remove persisted directory) ----
  registerIpcHandler(
    IPC_CHANNELS.workspaceDelete,
    async (event, request: DeleteWorkspaceRequest): Promise<void> => {
      if (request.supersedeInterruptedDeletion !== undefined)
        validateId(
          request.supersedeInterruptedDeletion,
          'supersedeInterruptedDeletion',
        );
      // Shared with the browser Remote Control portal adapter
      // (`portal.workspace.delete`) so the two surfaces tear a workspace down
      // identically (cowork detach/delete vs. persisted-dir removal).
      await lifecycleCommands(event).deleteWorkspace(request, () =>
        deleteWorkspaceById(
          request.workspaceId,
          'multi_repo_workspace_delete',
          {
            supersedeInterruptedDeletion: request.supersedeInterruptedDeletion,
            discardPendingRecovery: request.discardPendingRecovery,
          },
        ),
      );
      removeCachedWorkspaceDiffStats(request.workspaceId);
    },
  );

  // ---- Load CLAUDE.md (core.workspace.instructions.get) ----
  registerIpcHandler(
    IPC_CHANNELS.workspaceLoadClaudeMd,
    async (event, request: WorkspaceClaudeMdRequest): Promise<string> => {
      // Read the field first so a missing payload keeps its legacy TypeError.
      const workspaceId = request.workspaceId;
      return getWorkspaceInstructions(
        runtime.dispatcher,
        runtime.resolveCaller(event),
        workspaceId,
      );
    },
  );

  // ---- Save CLAUDE.md (core.workspace.instructions.update) ----
  registerIpcHandler(
    IPC_CHANNELS.workspaceSaveClaudeMd,
    async (event, request: SaveWorkspaceClaudeMdRequest): Promise<void> => {
      const workspaceId = request.workspaceId;
      await updateWorkspaceInstructions(
        runtime.dispatcher,
        runtime.resolveCaller(event),
        workspaceId,
        request.content,
      );
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.workspaceReadScripts,
    async (
      event,
      request: ReadWorkspaceScriptsRequest,
    ): Promise<Record<string, string>> =>
      readWorkspaceScriptCommands(
        runtime.dispatcher,
        runtime.resolveCaller(event),
        request.workspaceId,
      ),
  );
  registerIpcHandler(
    IPC_CHANNELS.workspaceMergeScripts,
    async (event, request: MergeWorkspaceScriptsRequest): Promise<void> =>
      mergeWorkspaceScriptCommands(
        runtime.dispatcher,
        runtime.resolveCaller(event),
        request,
      ),
  );

  // ---- Save default plugin selections ----
  registerIpcHandler(
    IPC_CHANNELS.workspaceSaveDefaultPlugins,
    async (event, request: SaveDefaultPluginsRequest): Promise<void> => {
      validateId(request.projectId, 'project id');
      const commands = guardedCommands(event);
      const metadata = metadataCommands(event);
      await saveDefaultPluginsAndVisibility(
        request,
        'workspace_settings',
        (update) => commands.updatePlugins(update),
        (update) => metadata.saveMetadata(update),
      );
    },
  );
}

function validateTemporaryWorkspaceRepos(
  repos: CreateTemporaryWorkspaceFromReposRequest['repos'],
): void {
  if (!Array.isArray(repos) || repos.length === 0) {
    throw new Error('Choose at least one repository');
  }
  for (const repo of repos as unknown[]) {
    if (!isRecord(repo) || typeof repo.path !== 'string') {
      throw new Error('Repository paths must be absolute');
    }
    if (!isAbsolute(repo.path)) {
      throw new Error('Repository paths must be absolute');
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * Collects every repo path still referenced by the given (already-loaded)
 * sidebar items, covering every repo-bearing field: single-repo `repoPath`,
 * multi-repo `sourceRepoPath`, and each multi-repo `repos[].repoPath`. Cowork
 * workspaces carry no repo-shadow-eligible paths and are skipped.
 *
 * Callers that need this to reflect a just-completed workspace deletion must
 * re-read the sidebar items after the deletion completes rather than reusing
 * a list captured before the deletion, or the deleted workspace's repos will
 * still count as referenced.
 */
export function collectReferencedRepoPaths(items: SidebarItem[]): string[] {
  const paths: string[] = [];
  for (const item of items) {
    if (item.type === 'single-repo') {
      paths.push(item.repoPath);
    } else if (item.type === 'multi-repo') {
      if (item.sourceRepoPath) {
        paths.push(item.sourceRepoPath);
      }
      for (const repo of item.repos) {
        paths.push(repo.repoPath);
      }
    }
  }
  return paths;
}
