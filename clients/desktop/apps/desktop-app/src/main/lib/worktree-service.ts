import type { getAppAdvisorWatcherService } from '../app-advisor/watchers';
import { requireArchivePublicationDaemon } from './daemon-archive-storage-route';
import { isSavedReferenceOfWorktreeRow } from '@canopy/desktop-shared/lib/worktree-saved-references';
import { archivedContainerIdOfWorktree } from './archived-container-of-worktree';
import {
  autoArchiveBranchesMatch,
  readAutoArchiveBranches,
  type AutoArchiveBranchPin,
} from './auto-archive-branches';
import {
  withArchiveFailureTelemetry,
  recordArchiveGitCaptureRefusal,
  setArchiveFailurePhase,
  type ArchiveTrigger,
  type ArchiveFailureTelemetryOptions,
} from './archive-failure-telemetry';
import {
  isWorktreeReadAvailable,
  isWorktreeObservationTarget,
  withWorktreeGitRead,
} from './worktree-read-availability';
import { rethrowGitReadOutage } from './git-error-classification';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { FETCH_TIMEOUT_MS } from '@canopy/core-platform/git-write/host';
import { matchesRecordedDirectoryIdentity } from '@canopy/core-runtime/node/w5/recorded-directory-identity';
import { worktreeSourceFailure } from '@canopy/core-runtime/node/git';
import { isNativeError } from 'node:util/types';
import {
  decodeWorktreeBaseBranch,
  isExplicitWorktreeBaseBranch,
} from '@canopy/protocol/remote-control/shell';
import { collectReservedWorktreeNames } from '@canopy/desktop-shared/node/lib/worktree-name-reservations';
import { worktreeNameOf } from '@canopy/protocol/worktree-reference';
import { anotherRowUsesCheckout } from '@canopy/core-runtime/node/w5/worktree-discard-journal';
import {
  captureWorktreeKeys,
  runWithCapturedWorktreeKeys,
  worktreeCheckoutName,
  type CapturedWorktreeKeys,
} from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import { entryPresent } from '@canopy/core-runtime/node/workspace/worktree-checkout-location';
import {
  includedMemberCheckouts,
  memberCheckoutDirName,
  memberCheckouts,
  memberCheckoutSweep,
} from '@canopy/core-runtime/node/workspace/member-checkouts';
import { withW5RepositoryLocks } from './w5-repository-locks';
import {
  consumeW5Metadata,
  prepareW5Metadata,
  readPreparedW5Worktrees,
  type PreparedW5Metadata,
} from './w5-metadata-preparation';
import { WorktreeArchiveRefusedError } from './worktree-archive-refusal';
import { W5CommitRefusedError } from '@canopy/desktop-shared/node/w5-commit-log/errors';
import {
  withDestructiveLifecycle,
  assertRemovalAuthorized,
  readDestructiveRecovery,
  refuseInterruptedArchiveJournal,
  destructiveStep,
  destructiveCall,
  assertNoDestructiveRecovery,
  assertNoLegacyArchiveRecovery,
  hasDestructiveLifecycle,
  isRestoreRollback,
  markDestructiveCleanupRequired,
  settleDestructiveCleanupDebt,
  destructiveTurnDiffCleanupRepair,
  readDirectoryStatIdentity,
  type ExactArchiveJournal,
  acknowledgeArchiveCaptureRefusal,
  protectDestructivePath,
  destructiveArchiveOutcomeSchema,
  canResumeFailedChildArchive,
  assertWorktreeNotHeldByDaemon,
  canResumeInterruptedArchive,
  type DestructivePhase,
  ambientDestructiveSteps,
} from './w5-destructive-recovery';
import { currentW5CommitScope } from './w5-commit-scope';
import { WorktreeRegistryUnreadableError } from './worktree-list-repository';
import {
  w5NamedUnreadable,
  W5RecordOverloadedError,
  W5AuthorityUnreachableError,
} from './w5-file-store';
import { w5CompositionLocks } from './w5-composition-operation';
import { w5ResourceKey } from './w5-commit-log-file-store';
import { withW5Commit, type W5CommitOptions } from './w5-commit-log-file-store';
import { w5RecordReadPaths } from './paths';
import type { W5KeyedAttempt } from './w5-keyed-operation';
import {
  isWorktreeArchiveSourceUnavailable,
  prepareArchivedContainerRecovery,
  readArchivedContainerRecovery,
  readArchivedContainerRecoveryJournal,
  finishArchivedContainerRecovery,
} from './archived-container-recovery';
import { isFilesOnlyRestoreGitless } from './files-only-restore-git';
import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import {
  listUnmanagedWorktreeRepositories,
  type UnmanagedWorktreeRepositoryEntry,
} from './unmanaged-worktree-repository';
import { lstat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import type { BrowserWindow } from 'electron';
import { reportGitSetupFailure } from './git-failure-reporting';
import {
  isDefaultWorktreeBranchName,
  makeDefaultWorktreeBranchName,
} from '@canopy/desktop-shared/lib/default-worktree-branch';
import {
  APP_ADVISOR_PROJECT_ID,
  APP_ADVISOR_WORKTREE_ID,
  SINGLE_REPO_USAGE_REPO_ID,
  WORKSPACE_ROOT_REPO_ID,
  WORKSPACE_ROOT_REPO_NAME,
  type ArchiveWorktreeResponse,
  type ArchivedContainerManifest,
  type ArchivedContainerManifestV2,
  type ArchivedContainerRecoveryManifest,
  type CreateWorkspaceWorktreeResponse,
  type CreateWorktreeResponse,
  type DiffStats,
  type DiffStatsBatchResponseItem,
  type MultiRepoSidebarItem,
  type RepoBranchInfo,
  type SingleRepoSidebarItem,
  type WorktreeGitFailedEvent,
  type WorktreeSetupStorageFailure,
  type WorktreeGitReadyEvent,
  type WorktreeStatsRequestSource,
  type WorktreeNeedsRepairEvent,
  type WorktreeCliRecord,
  type TaskCreator,
  type WorktreeData,
  type WorktreeEffectiveOverrides,
  type UsageRepoScope,
  type WorkspaceConfigFile,
  type WorkspaceRepoData,
  type WorktreeDeletedUsageEvent,
  type WorktreeHealthIssue,
} from '@canopy/desktop-shared/types';
import { normalizeWorkspaceDefaultLayoutMode } from '@canopy/desktop-shared/node/lib/panel-layout-mode';
import {
  runWithGitRequestContext,
  type GitRequestContext,
} from '@canopy/desktop-shared/node/git-request-context';
import {
  beginWorktreePostCreateSetup,
  endWorktreePostCreateSetup,
} from '../services/worktree-setup-runtime-projection';
import {
  beginWorktreeGitSetup,
  endWorktreeGitSetup,
} from './worktree-git-setup';
import { runWithWorkspaceTargetActivityDeletion } from './workspace-activity';
import {
  bestEffortPruneWorktrees,
  cleanupPersistedTurnDiffTreeRefs,
  deleteBranch,
  deleteBranchIfMatches,
  doesLocalBranchExist,
  doesRemoteBranchExist,
  fetchOrigin,
  forceDeleteBranch,
  getCanopyJsonHash,
  getCurrentBranch,
  getCurrentBranchDisplayName,
  getDiffStats,
  isOriginAbsent,
  getGitCommonDir,
  getRemoteUrl,
  hasBranchBeenPushedToRemote,
  hasCommitsAhead,
  hasLocalCommit,
  hasRemoteTrackingBranch,
  hasUncommittedChanges,
  hasUnpushedCommits,
  hasUnpulledCommits,
  isBranchNameAvailable,
  isAncestor,
  isRegisteredWorktreePath,
  listCheckedOutBranches,
  pruneWorktrees,
  removeWindowsWorktreeReparsePoints,
  resolveExactRefSha,
  resolveExactRefStartPoint,
  resolveRefSha,
  validateBranchName,
  withWorktreeRemovalLock,
  runWorktreeNameProbeGit,
} from './git';
import {
  getWorktreeDataDir,
  getWorktreeDataRootDir,
  getWorktreeDir,
  getWorkspaceWorktreeDir,
  getWorkspaceWorktreeRepoDir,
  getWorkspaceWorktreeReposDir,
  getWorkspaceWorktreeRootRepoDir,
  getWorkspaceWorktreesRootDir,
  getArchivedContainerExecutionsDir,
} from './paths';
import { validateAbsolutePath, validateId } from './validation';
import {
  assertConfirmedBranch,
  readCheckoutBranch,
  WorktreeBranchChangedError,
} from './worktree-archive-branch-check';
import {
  multiRepoWorktreeCreateHostPorts,
  reserveWorktreeMetadataDir,
  selectUnusedRestoredWorktreeUuid,
  singleRepoWorktreeCreatePorts,
  worktreeCreateReservationPorts,
  addedBranchCommitKey,
  type AddedBranchCommits,
  type WorktreeCreateReservationBinding,
} from './worktree-create-ports';
import {
  assertExistingBranchUsable,
  assertOriginChecked,
  multiRepoCreateScope,
  reserveWorktreeCreation,
  runMultiRepoCreation,
  runSingleRepoCreation,
  WORKTREE_CREATE_NEEDS_REPAIR,
  type ExistingBranchFact,
  type MultiRepoCreateScopeCheck,
  type MultiRepoMemberCheckout,
  type WorktreeCreateLifecyclePort,
  type WorktreeCreateTarget,
} from '@canopy/core-runtime/node/worktree/create-orchestration';
import type { DesktopW5LifecycleTypes } from '@canopy/desktop-shared/node/worktree-record-decisions';
import {
  refuseWorktreeCreation,
  WorktreeCreationRefusedError,
  requestedBranchNames,
  resolveWorktreeCreationSelection,
  type WorktreeCreationRefusal,
  type WorktreeSelectionFields,
} from '@canopy/core-runtime/node/worktree/worktree-creation-selection';
import { WORKTREE_LIST_STORAGE, withStorageAdmission } from './w5-storage';
import { electronLiveResourcePort } from './worktree-live-cleanup';
import {
  archiveMultiRepoWorktreeInCore,
  archiveSingleRepoWorktreeInCore,
} from '@canopy/core-runtime/node/w5/worktree-archive';
import type {
  W5ArchiveContainerView,
  W5ArchiveSharedHostPort,
  W5ArchiveTeardownRemovals,
  W5MultiRepoArchiveHostPort,
  W5PendingDeletionView,
  W5WorktreeArchiveHostPort,
} from '@canopy/core-runtime/node/w5/worktree-archive-host-port';
import type {
  W5ArchiveCapturePort,
  W5ArchiveCaptureTypes,
} from '@canopy/core-runtime/node/w5/lifecycle-effect-ports';
import {
  finalizeWorktreeRemoval,
  withRemovalEnvelope,
  type W5FinalizeHost,
  type W5RemovalEnvelopeHost,
  type W5RemovalEnvelopeOptions,
} from '@canopy/core-runtime/node/w5/worktree-removal';
import {
  WorkspaceTargetAutoArchiveExcludedError,
  markWorkspaceTargetRemovalPending,
  whenWorkspaceTargetRemovalSettled,
  withWorkspaceTargetArchiveDrain,
} from './workspace-target-exclusion';
import { scheduleDesktopStructureChanged } from '../services/desktop-structure-signal';
import {
  BrowserRetirementTimeoutError,
  runWithBrowserRetirementDeadlineScope,
  hasBrowserRetirementDeadlineExpired,
  withBrowserRetirementDeadline,
} from './browser-retirement-deadline';
import {
  readWorkspaceConfig,
  readWorkspaceConfigDetailed,
  readWorkspaceWorktrees,
  readWorkspaceOwnership,
  readWorkspaceWorktreesDetailed,
  resolveWorkspaceWorktreeDir,
} from './workspace-persistence';
import { workspaceConfigUnavailable } from './workspace-config-unavailable';
import {
  applyReservedWorktreeRecord,
  applyReservedWorktreeRemoval,
} from './worktree-creation-decision-port';
import {
  applyArchiveCleanupTombstone,
  applyArchiveJournalRecord,
  applyArchivedWorktreeRowRemoval,
} from './worktree-archive-record-decision-port';
import type { ArchiveJournalDecision } from './worktree-record-decisions';
import { readAllSidebarItems, readWorkspaceIndexEntry } from './sidebar-items';
import { readEffectiveWorkspaceConfig } from './workspace-source';
import { resolveProjectReferenceRepoPath } from './project-reference-repo';
import { resolveWorkspaceReferenceRepoPath } from './workspace-reference-repo';
import {
  resolveProjectScripts,
  resolveWorkspaceRepoScripts,
  resolveWorkspaceRootScripts,
  toScriptOverrides,
} from './script-resolver';
import {
  resolveProjectHooks,
  resolveWorkspaceRepoHooks,
  resolveWorkspaceRootHooks,
  toHookOverrides,
} from './hook-resolver';
import {
  resolveEffectiveBaseBranchForRepo,
  resolveEffectiveBaseBranchForStats,
  resolveEffectiveBaseBranchesForStats,
  resolveRepoDefaultBranch,
} from './worktree-base-branches';
import { listWorkspaceWorktreeRepoEntries } from './worktree-repo-entries';
import { cleanupPersistedWorktreeData } from './worktree-data-cleanup';
import {
  acquireWorktreePanelLayoutCleanupHold,
  removeWorktreeDataDirectoryPreservingPanelLayout,
} from './worktree-item-store';
import { cleanupWorktreePipelines } from '../pipelines/worktree-cleanup';
import { createElectronExecutionRuntime } from '../pipelines/execution-runtime';
import type { ExecutionRuntime } from '@canopy/execution-engine/node/pipelines/executor/types';
import { createCliExecutionRuntime } from '@canopy/desktop-shared/node/pipelines/cli-runtime';
import { readPreferencesFile } from './preferences-store';
import { panelLayoutModePersistenceStore } from '../panels/layout-mode-persistence';
import { logMainProcessWarn } from './main-process-logging';
import {
  isWorktreeSnapshotRefusalError,
  worktreeSnapshotRefusalDiagnostic,
} from '@canopy/core-runtime/node/git/worktree-snapshot-refusal';
import { mapWithConcurrency } from './concurrency';
import { validateWorktreeHealthForStats } from './worktree-health';
import { recordWorktreeHealth } from './worktree-repair';
import {
  abandonWorktreeSetupCancellation,
  afterWorktreeSetupCancellationCommits,
  commitWorktreeSetupCancellation,
  consumeWorktreeSetupCancellation,
  isWorktreeSetupCancellationRequested,
  markWorktreeSetupCancellation,
  takeWorktreeSetupCancellationDeleteBranch,
  type WorktreeSetupCancellationRef,
} from './worktree-setup-cancellation';
import { cleanupCompatibilitySymlinks } from './adhoc-multi-repo-workspaces';
import { getExecutionObservabilityIngest } from '../observability/ingest';
import { notifyLedgerContainerArchived } from '../ledger/lifecycle';
import { endLiveShareOfRemovedEntry } from '../live-share/entry-removal';
import {
  elapsedMilliseconds,
  recordWorktreeStatsTiming,
} from '../remote-projection/worktree-stats-diagnostics';
import {
  queueOrphanedMacosWorktreeDirectory,
  removeExactMacosWorktreeDirectory,
  removeStagedMacosWorktreeDirectory,
  restoreStagedMacosWorktreeDirectory,
  stageExactMacosWorktreeDirectoryForRemoval,
} from './macos-worktree-directory-cleanup';
import { eagerSeedNewWorktreeCodeGraph } from './code-graph-eager-seed';
import { ambientArchivedContainerCapture } from '../canopy-runtime/chat-scope-fence-hold';
import {
  beginArchivedContainerCapture,
  broadcastArchivedContainersChanged,
  commitArchivedContainer,
  assertArchivedContainerSourceGeneration,
  countArchivedContainerExecutions,
  readArchivedContainerManifestIncludingExpired,
  withArchivedWorkspaceOperationLock,
  type ArchivedContainerCaptureBase,
} from './archived-containers';
import {
  createArchivedContainerTiming,
  resolveContainerRetentionDays,
} from './archived-container-retention';
import { scheduleArchivedContainerDiskUsage } from './archived-container-disk-usage';
import { captureArchivedContainerProviderState } from './archived-container-provider-state';
import { capturedChatsManifestFields } from './archived-container-capture';
import { runArchiveIoRequest } from '../archive/desktop-archive-io-runner';
import type { ArchiveIoOperationRequest } from '@canopy/core-runtime/node/archive/io/archive-io-protocol';
import { getResolvedGitExecutableForSpawn } from './git-executable';
import { deferCodeGraphRefreshUntilPostCreateSetup } from './code-graph-scheduler';
import { isErrnoException } from './type-guards';
import { removeTreeWithoutAsar } from './remove-tree-without-asar';
import {
  withLinuxWorktreeRemovalVerification,
  withLinuxWorktreeWriterTracking,
  WorktreeProcessCleanupError,
} from './worktree-process-cleanup';
import { BrowserProfileError } from '@canopy/desktop-shared/browser-profile-error';
import {
  captureArchivedContainerGitState,
  completeArchivedContainerGitCapture,
  discardIncompleteArchivedGitCapture,
  isArchivedGitCaptureRecoveryRequiredError,
  prepareArchivedContainerTeardown,
  readArchivedGitStagedDescriptor,
  type ArchivedContainerBranchDeletionMode,
  type ArchivedContainerTeardownPlan,
} from './archived-container-git';
import {
  detachedWorkCallback,
  settleAll,
  settleEach,
  trackDetachedWork,
} from '@canopy/desktop-shared/node/lib/detached-work';
import { publishWorktreeGitReady } from './worktree-git-ready-hooks';
import { publishWorktreeLifecycleChange } from './worktree-lifecycle-signals';

export interface CreateWorktreeServiceOptions extends WorktreeSelectionFields {
  expectedRevision?: number;
  w5BoundaryCommit?: W5CommitOptions;
  w5BoundaryAttempt?: W5KeyedAttempt;
  w5KeyedCreation?: {
    attempt: W5KeyedAttempt;
    operationId?: string;
    commitRepairOutcome: (
      response: CreateWorkspaceWorktreeResponse,
      record: () => Promise<boolean>,
    ) => Promise<boolean>;
  };
  sidebarItemGroupId?: string;
  createdBy?: TaskCreator;
  workspaceId: string;
  existingWorktreeIds?: string[];
  restoreWorktreeUuid?: string;
  claimedWorktreeId?: string;
  claimedWorktreeName?: string;
  defaultBranchNaming?: 'worktree-id';
  allowBaseBranchNetwork?: boolean;
  defaultStartPoint?: string;
  defaultStartPointsByRepo?: ReadonlyMap<string, string>;
  existingBranchNamespace?: 'local' | 'origin';
  baseBranchIsQualified?: true;
  includedRepoIds?: readonly string[];
  repairWorkspaceRoot?: boolean;
  restoreClaudeMd?: boolean;
  startPostCreateSetup?: boolean;
  seedPanelLayoutMode?: boolean;
  surfaceNeedsRepairInResponse?: boolean;
  startProjectPostCreateSetup?: ProjectWorktreePostCreateSetup;
  startWorkspacePostCreateSetup?: WorkspaceWorktreePostCreateSetup;
  getWindow?: () => BrowserWindow | null;
  deferGitSetup?: boolean;
  checkoutStartCommits?: Map<string, string>;
  beforeGitReady?: (event: WorktreeGitReadyEvent) => void | Promise<void>;
  onGitSetupSettled?: (event: {
    projectId: string;
    worktreeId: string;
    outcome: 'ready' | 'cancelled' | 'failed';
  }) => void;
  onGitReady?: (event: WorktreeGitReadyEvent) => void;
  onGitFailed?: (event: WorktreeGitFailedEvent) => void;
  onNeedsRepair?: (event: WorktreeNeedsRepairEvent) => void;
}

export { selectUnusedRestoredWorktreeUuid };

export async function reserveRestoredWorktreeMetadataDir(
  workspaceId: string,
  offeredUuid: unknown,
): Promise<{ id: string; displayName: string; metadataDir: string }> {
  return withW5RepositoryLocks(
    w5CompositionLocks({ lists: [workspaceId] }),
    async () => {
      const current = await readWorkspaceWorktrees(workspaceId, {
        persistRemovalCleanup: false,
      });
      const candidateNames = await collectReservedWorktreeNames(
        workspaceId,
        getWorkspaceWorktreesRootDir(workspaceId),
        current,
      );
      const preferredUuid = selectUnusedRestoredWorktreeUuid(
        workspaceId,
        offeredUuid,
        current,
      );
      return reserveWorktreeMetadataDir(
        workspaceId,
        candidateNames,
        preferredUuid,
        true,
      );
    },
  );
}

function defaultWorktreeBranchName(
  options: Pick<CreateWorktreeServiceOptions, 'defaultBranchNaming'>,
  worktreeName: string,
  timestamp: number,
): string {
  return options.defaultBranchNaming === 'worktree-id'
    ? worktreeName
    : makeDefaultWorktreeBranchName(worktreeName, timestamp);
}

async function seedCreatedWorktreePanelLayoutMode(
  options: CreateWorktreeServiceOptions,
  worktreeId: string,
): Promise<void> {
  if (
    options.seedPanelLayoutMode === false ||
    (options.workspaceId === APP_ADVISOR_PROJECT_ID &&
      worktreeId === APP_ADVISOR_WORKTREE_ID)
  ) {
    return;
  }
  try {
    const preferences = await readPreferencesFile();
    await panelLayoutModePersistenceStore.initialize(
      options.workspaceId,
      worktreeId,
      normalizeWorkspaceDefaultLayoutMode(
        preferences.workspaceDefaultLayoutMode,
      ),
    );
  } catch (error) {
    logMainProcessWarn('Failed to seed worktree panel layout mode', {
      workspaceId: options.workspaceId,
      worktreeId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

interface PersistedReservation {
  id: string;
  metadataDir: string;
  worktree: WorktreeData;
}

export interface WorktreeArchiveLiveServices {
  cleanupLiveState?: (
    projectId: string,
    worktreeId: string,
    onSessionsDestroyed?: () => void,
  ) => Promise<void>;
  purgeObservabilityData?: (
    projectId: string,
    worktreeId: string,
  ) => Promise<void>;
}

type ArchivePhase =
  | 'admission'
  | 'teardown-script'
  | 'resource-drain'
  | 'git-capture'
  | 'file-recovery'
  | 'teardown'
  | 'commit-cleanup';
interface ArchiveDiagnosticContext {
  operationId: string;
  phase: ArchivePhase;
  browserRetirementDeferred?: boolean;
}
const archiveDiagnosticContext =
  new AsyncLocalStorage<ArchiveDiagnosticContext>();
function setArchivePhase(phase: ArchivePhase): void {
  setArchiveFailurePhase(phase);
  const context = archiveDiagnosticContext.getStore();
  if (context) context.phase = phase;
}

function deferArchiveBrowserRetirement(
  error: unknown,
  step: 'prepare' | 'commit' | 'settle',
): void {
  const context = archiveDiagnosticContext.getStore();
  if (context) context.browserRetirementDeferred = true;
  logMainProcessWarn('Worktree archive deferred browser profile retirement', {
    operation: 'worktree_archive',
    operationId: context?.operationId,
    phase: context?.phase,
    step,
    code: archiveBrowserRetirementErrorCode(error),
  });
}

function archiveBrowserRetirementErrorCode(error: unknown): string {
  if (error instanceof BrowserRetirementTimeoutError) return error.code;
  if (error instanceof BrowserProfileError) return error.code;
  return isErrnoException(error) && typeof error.code === 'string'
    ? error.code
    : 'other';
}

async function commitArchiveBrowserRetirement(
  workspaceId: string,
  worktreeId: string,
  kind?: 'git_quarantine',
): Promise<string[]> {
  if (archiveDiagnosticContext.getStore()?.browserRetirementDeferred) return [];
  try {
    const { commitTaskBrowserRetirement } =
      await import('../browser/browser-profile-lifecycle');
    return (await withBrowserRetirementDeadline(() =>
      commitTaskBrowserRetirement(workspaceId, worktreeId, kind),
    ))
      ? ['Browser profile retired; physical storage cleanup is pending.']
      : [];
  } catch (error) {
    deferArchiveBrowserRetirement(error, 'commit');
    return [];
  }
}

async function settleLatePreparedBrowserRetirement(
  workspaceId: string,
  worktreeId: string,
  operationId: string | null,
): Promise<void> {
  if (!operationId) return;
  await whenWorkspaceTargetRemovalSettled(workspaceId, worktreeId);
  const { settleFailedTaskBrowserRetirement } =
    await import('../browser/browser-profile-lifecycle');
  await settleFailedTaskBrowserRetirement(operationId);
}

const DEFERRED_BROWSER_RETIREMENT_WARNING =
  'Browser data for this worktree will be cleared the next time the app starts.';

async function retireDeferredArchiveBrowserProfile(
  workspaceId: string,
  worktreeId: string,
): Promise<{ warnings: string[]; cleanupRequired: boolean }> {
  if (!archiveDiagnosticContext.getStore()?.browserRetirementDeferred)
    return { warnings: [], cleanupRequired: false };
  try {
    const { retireRemovedBrowserTask } =
      await import('../browser/browser-profile-lifecycle');
    await withBrowserRetirementDeadline(() =>
      retireRemovedBrowserTask(workspaceId, worktreeId),
    );
    return { warnings: [], cleanupRequired: false };
  } catch (error) {
    logMainProcessWarn('Worktree archive could not retire browser profile', {
      operation: 'worktree_archive',
      operationId: archiveDiagnosticContext.getStore()?.operationId,
      code:
        error instanceof BrowserRetirementTimeoutError ||
        error instanceof BrowserProfileError
          ? error.code
          : 'other',
    });
    return {
      warnings:
        error instanceof BrowserRetirementTimeoutError
          ? []
          : [DEFERRED_BROWSER_RETIREMENT_WARNING],
      cleanupRequired: true,
    };
  }
}

interface MultiRepoDiffResult {
  stats: DiffStats;
  baseBranch: string | null;
  baseBranchExistsLocally: boolean;
  baseBranchExistsInRemote: boolean;
  hasOriginRemote: boolean;
  hasCommitsAhead: boolean;
  hasUncommittedChanges: boolean;
  hasRemoteTrackingBranch: boolean;
  hasUnpushedCommits: boolean;
  hasUnpulledCommits: boolean;
  hasBranchBeenPushed: boolean;
  repoBranches: RepoBranchInfo[];
}

interface BaseBranchResolution {
  trackedBranch: string;
  startPoint: string;
  trackingRef?: string;
}

interface PreparedWorktreeArchiveContainer {
  manifest: ArchivedContainerManifest;
  warnings: string[];
  teardownCompleted?: boolean;
}

export type ProjectWorktreePostCreateSetup = (params: {
  projectId: string;
  worktreeId: string;
  project: Pick<SingleRepoSidebarItem, 'repoPath' | 'scripts'>;
  getWindow: () => BrowserWindow | null;
}) => Promise<void>;

export type WorkspaceWorktreePostCreateSetup = (params: {
  workspaceId: string;
  worktreeId: string;
  workspaceRootPath: string;
  repos: WorkspaceRepoData[];
  getWindow: () => BrowserWindow | null;
}) => Promise<void>;

const REPO_DIFF_STATS_CONCURRENCY = 4;
const WORKTREE_EFFECTIVE_REPO_CONCURRENCY = 4;
const WORKTREE_STATS_GIT_CONCURRENCY = 1;
const worktreeStatsInFlight = new Map<
  string,
  Promise<DiffStatsBatchResponseItem>
>();
export type WorktreeRepoDiffStatsReader = (
  repository: { readonly repoId: string; readonly repoPath: string },
  baseBranch: string | undefined,
) => Promise<DiffStats>;

const readDiffStatsDirectly: WorktreeRepoDiffStatsReader = (
  { repoPath },
  baseBranch,
) => getDiffStats(repoPath, baseBranch);

interface WorktreeStatsOptions {
  skipFetch?: boolean;
  source?: WorktreeStatsRequestSource;
  readDiffStats?: WorktreeRepoDiffStatsReader;
}

const worktreeStatsGenerations = new Map<string, number>();
const WINDOWS_WORKTREE_DIRECTORY_REMOVE_MAX_RETRIES = 50;
const DEFAULT_WORKTREE_DIRECTORY_REMOVE_MAX_RETRIES = 2;
const WORKTREE_DIRECTORY_REMOVE_RETRY_DELAY_MS = 200;
const projectGitSetupQueues = new Map<string, Promise<void>>();
const BACKGROUND_WORKTREE_GIT_OPTIONS = Object.freeze({
  backgroundPriority: true,
});

function shouldSkipAutomaticFetch(options?: { skipFetch?: boolean }): boolean {
  return options?.skipFetch === true || process.platform === 'win32';
}

function worktreeStatsIdentityKey(
  workspaceId: string,
  worktreeId: string,
): string {
  return `${workspaceId}\0${worktreeId}`;
}

function getWorktreeStatsGeneration(identityKey: string): number {
  return worktreeStatsGenerations.get(identityKey) ?? 0;
}

const readerIds = new WeakMap<WorktreeRepoDiffStatsReader, number>();
let nextReaderId = 0;
export function statsReaderId(reader?: WorktreeRepoDiffStatsReader): number {
  if (!reader) return 0;
  let id = readerIds.get(reader);
  if (id === undefined) {
    id = ++nextReaderId;
    readerIds.set(reader, id);
  }
  return id;
}

function worktreeStatsInFlightKey(
  identityKey: string,
  generation: number,
  mode: 'fresh-local' | 'fresh-remote',
  inputIdentity: string,
  reader?: WorktreeRepoDiffStatsReader,
): string {
  return `${identityKey}\0${generation}\0${mode}\0${statsReaderId(reader)}\0${inputIdentity}`;
}

function sortedBranchEntries(
  branches: Record<string, string> | undefined,
): Array<[string, string]> {
  return Object.entries(branches ?? {}).sort(([left], [right]) =>
    left.localeCompare(right),
  );
}

async function resolveWorktreeStatsInputIdentity(
  workspaceId: string,
  worktreeId: string,
): Promise<string> {
  const workspace = await getStatsWorkspaceById(workspaceId);
  const worktree = workspace.worktrees.find(
    (entry) => entry.uuid === worktreeId,
  );
  return JSON.stringify({
    workspaceType: workspace.type,
    workspaceRepoPath:
      workspace.type === 'single-repo' ? workspace.repoPath : undefined,
    workspaceRepos:
      workspace.type === 'multi-repo'
        ? workspace.repos
            .map((repo) => [repo.id, repo.repoPath] as const)
            .sort(([left], [right]) => left.localeCompare(right))
        : [],
    worktreeId: worktree?.uuid,
    createdAt: worktree?.createdAt,
    setupPhase: worktree?.setupPhase,
    trackedBaseBranch: worktree?.trackedBaseBranch,
    trackedRepoBaseBranches: sortedBranchEntries(
      worktree?.trackedRepoBaseBranches,
    ),
  });
}

export function invalidateWorktreeStats(
  workspaceId: string,
  worktreeId: string,
): void {
  const identityKey = worktreeStatsIdentityKey(workspaceId, worktreeId);
  worktreeStatsGenerations.set(
    identityKey,
    getWorktreeStatsGeneration(identityKey) + 1,
  );
}

const AUTOMATIC_FETCH_TTL_MS = 5 * 60_000;

function isNodeErrorCode(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    Reflect.get(error, 'code') === code
  );
}

function normalizeError(error: unknown): Error {
  return error instanceof Error || isNativeError(error)
    ? error
    : new Error(String(error));
}

function getErrorMessage(error: unknown): string {
  return normalizeError(error).message;
}

function getErrorLogDetails(error: unknown): Record<string, unknown> {
  const details: Record<string, unknown> = {
    message: getErrorMessage(error),
  };
  if (typeof error !== 'object' || error === null) {
    return details;
  }
  for (const key of [
    'code',
    'errno',
    'syscall',
    'path',
    'signal',
    'cmd',
  ] as const) {
    const value: unknown = Reflect.get(error, key);
    if (typeof value === 'string' || typeof value === 'number') {
      details[key] =
        typeof value === 'string' && value.length > 4_000
          ? `${value.slice(0, 4_000)}…`
          : value;
    }
  }
  const killed: unknown = Reflect.get(error, 'killed');
  if (typeof killed === 'boolean') {
    details.killed = killed;
  }
  for (const key of ['stdout', 'stderr'] as const) {
    const value: unknown = Reflect.get(error, key);
    if (typeof value === 'string' && value.trim().length > 0) {
      details[key] = value.length > 4_000 ? `${value.slice(0, 4_000)}…` : value;
    }
  }
  return details;
}

function isWorktreeRemovalTimeoutError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  return (
    Reflect.get(error, 'killed') === true ||
    Reflect.get(error, 'code') === 'ETIMEDOUT'
  );
}

function createSetupFailureHealthIssue(
  worktreePath: string,
  error: Error,
  sourceRepoId?: string,
): WorktreeHealthIssue {
  const failure = worktreeSourceFailure(error);
  return {
    status: 'broken',
    code: 'git-error',
    message: failure
      ? 'The source branch has no commits yet.'
      : 'Worktree setup failed.',
    checkedAt: new Date().toISOString(),
    worktreePath,
    gitError: getErrorMessage(error),
    ...(failure ? { failureReason: failure.failureReason, sourceRepoId } : {}),
  };
}

const PHASE_B_NEEDS_REPAIR: typeof WORKTREE_CREATE_NEEDS_REPAIR =
  WORKTREE_CREATE_NEEDS_REPAIR;

function sharedCreateLifecycle(
  options: CreateWorktreeServiceOptions,
  worktreeId: string,
  worktreePath: string,
): Pick<
  WorktreeCreateLifecyclePort<DesktopW5LifecycleTypes, never>,
  | 'afterCheckout'
  | 'deferCodeGraphRefresh'
  | 'beforeGitReady'
  | 'beginReadyProjection'
  | 'failed'
  | 'storageFailure'
  | 'isStorageUnavailable'
  | 'schedule'
> {
  const startPostCreateSetup = options.startPostCreateSetup === true;
  return {
    afterCheckout: async () => {
      if (startPostCreateSetup) return;
      await eagerSeedNewWorktreeCodeGraph({
        workspaceId: options.workspaceId,
        worktreeId,
        ...(options.baseWorktreeId
          ? { baseWorktreeId: options.baseWorktreeId }
          : {}),
      });
    },
    deferCodeGraphRefresh: () =>
      startPostCreateSetup
        ? deferCodeGraphRefreshUntilPostCreateSetup(
            options.workspaceId,
            worktreeId,
          )
        : undefined,
    beforeGitReady: async (branchName) => {
      await options.beforeGitReady?.({
        projectId: options.workspaceId,
        worktreeId,
        branchName,
      });
    },
    beginReadyProjection: () =>
      startPostCreateSetup
        ? beginWorktreePostCreateSetup(options.workspaceId, worktreeId)
        : undefined,
    failed: ({ error, healthIssue, storageUnavailable, storageFailure }) => {
      const recordedError =
        options.deferGitSetup === true
          ? reportGitSetupFailure(error)
          : undefined;
      options.onGitFailed?.({
        projectId: options.workspaceId,
        worktreeId,
        ...(recordedError ? { recordedError } : {}),
        error: getErrorMessage(error),
        failureReason: storageUnavailable
          ? 'storage-unavailable'
          : worktreeSourceFailure(error)?.failureReason,
        ...(storageFailure === undefined ? {} : { storageFailure }),
        ...(storageUnavailable || !healthIssue.sourceRepoId
          ? {}
          : { sourceRepoId: healthIssue.sourceRepoId }),
        healthIssue,
      });
    },
    storageFailure: setupStorageFailure,
    isStorageUnavailable: isSetupStorageUnavailable,
    schedule: (runPhaseB) => {
      const settleGitSetup = beginWorktreeGitSetup(
        options.workspaceId,
        worktreeId,
      );
      enqueueProjectGitSetup(options.workspaceId, async (): Promise<void> => {
        try {
          const branchName = await admitDeferredPhaseB(
            options,
            worktreeId,
            worktreePath,
            runPhaseB,
          );
          if (branchName === PHASE_B_NEEDS_REPAIR) return;
          settleGitSetup(branchName === null ? 'cancelled' : 'ready');
          options.onGitSetupSettled?.({
            projectId: options.workspaceId,
            worktreeId,
            outcome: branchName === null ? 'cancelled' : 'ready',
          });
        } catch (error) {
          settleGitSetup('failed');
          options.onGitSetupSettled?.({
            projectId: options.workspaceId,
            worktreeId,
            outcome: 'failed',
          });
          throw error;
        }
      });
    },
  };
}

async function admitDeferredPhaseB<T>(
  options: CreateWorktreeServiceOptions,
  worktreeId: string,
  worktreePath: string,
  runPhaseB: () => Promise<T>,
): Promise<T> {
  let started = false;
  try {
    return await withStorageAdmission([WORKTREE_LIST_STORAGE], () => {
      started = true;
      return runPhaseB();
    });
  } catch (error) {
    if (!started) {
      const recordedError = reportGitSetupFailure(error);
      options.onGitFailed?.({
        projectId: options.workspaceId,
        worktreeId,
        ...(recordedError ? { recordedError } : {}),
        error: getErrorMessage(error),
        healthIssue: createSetupFailureHealthIssue(
          worktreePath,
          error instanceof Error ? error : new Error(String(error)),
        ),
      });
    }
    throw error;
  }
}

function enqueueProjectGitSetup(
  projectId: string,
  runPhaseB: () => Promise<void>,
): void {
  const previous = projectGitSetupQueues.get(projectId) ?? Promise.resolve();
  detachedWorkCallback(() => {
    const current = previous.catch(() => undefined).then(runPhaseB);
    const settled = current.catch(() => undefined);
    projectGitSetupQueues.set(projectId, settled);
    return settled.finally(() => {
      if (projectGitSetupQueues.get(projectId) === settled) {
        projectGitSetupQueues.delete(projectId);
      }
    });
  })();
}

function startProjectPostCreateSetupSafely(
  startSetup: ProjectWorktreePostCreateSetup | undefined,
  params: Parameters<ProjectWorktreePostCreateSetup>[0],
  onFailure: () => void,
  onSettled: () => void,
): boolean {
  if (!startSetup) {
    return false;
  }

  try {
    detachedWorkCallback(() =>
      startSetup(params).catch(onFailure).finally(onSettled),
    )();
    return true;
  } catch {
    return false;
  }
}

function startWorkspacePostCreateSetupSafely(
  startSetup: WorkspaceWorktreePostCreateSetup | undefined,
  params: Parameters<WorkspaceWorktreePostCreateSetup>[0],
  onFailure: () => void,
  onSettled: () => void,
): boolean {
  if (!startSetup) {
    return false;
  }

  try {
    detachedWorkCallback(() =>
      startSetup(params).catch(onFailure).finally(onSettled),
    )();
    return true;
  } catch {
    return false;
  }
}

function runtimeForMode(
  mode: 'persisted-only' | 'live-service',
): ExecutionRuntime {
  return mode === 'live-service'
    ? createElectronExecutionRuntime()
    : createCliExecutionRuntime({ cwd: process.cwd() });
}

async function safeRemoveWorktree(
  repoPath: string,
  worktreePath: string,
  recoveryTarget?: {
    workspaceId: string;
    worktreeId: string;
    repoId?: string;
  },
): Promise<string[]> {
  return withWorktreeRemovalLock(repoPath, (removeLockedWorktree) =>
    safeRemoveWorktreeLocked(
      repoPath,
      worktreePath,
      removeLockedWorktree,
      recoveryTarget,
    ),
  );
}

function archiveWorkerEnvironment(executable: string): {
  executable: string;
  env: Record<string, string>;
} {
  return {
    executable,
    env: Object.fromEntries(
      Object.entries(process.env).filter(
        (entry): entry is [string, string] => typeof entry[1] === 'string',
      ),
    ),
  };
}

export async function removeArchivedWorktreeWithWorker(args: {
  verifyRemaining?: ArchivedContainerTeardownPlan['verifyRemaining'];
  projectId: string;
  containerId: string;
  expectedCreatedAt: string;
  repoId: string;
  referenceRepoPath: string;
  worktreePath: string;
  preMoveWorktreePath: string;
}): Promise<string[]> {
  const expectedRepositoryIdentity = await getGitCommonDir(
    args.referenceRepoPath,
  );
  const executable = await getResolvedGitExecutableForSpawn(process.env);
  return withWorktreeRemovalLock(args.referenceRepoPath, async () => {
    await args.verifyRemaining?.(args.repoId);
    await runArchiveIoRequest({
      version: 1,
      type: 'remove-worktree',
      requestId: randomUUID(),
      operationId: `archive:${args.projectId}:${args.containerId}:remove-worktree:${args.repoId}`,
      projectId: args.projectId,
      containerId: args.containerId,
      expectedCreatedAt: args.expectedCreatedAt,
      input: {
        git: archiveWorkerEnvironment(executable),
        referenceRepoPath: args.referenceRepoPath,
        expectedRepositoryIdentity,
        worktreePath: args.worktreePath,
        preMoveWorktreePath: args.preMoveWorktreePath,
      },
    });
    return [];
  });
}

export async function removeArchivedDirectoryWithWorker(args: {
  verifyRemaining?: ArchivedContainerTeardownPlan['verifyRemaining'];
  projectId: string;
  containerId: string;
  expectedCreatedAt: string;
  path: string;
}): Promise<void> {
  await args.verifyRemaining?.();
  await runArchiveIoRequest({
    version: 1,
    type: 'remove-directory',
    requestId: randomUUID(),
    operationId: `archive:${args.projectId}:${args.containerId}:remove-directory`,
    projectId: args.projectId,
    containerId: args.containerId,
    expectedCreatedAt: args.expectedCreatedAt,
    input: { path: args.path, allowedRoot: dirname(args.path) },
  });
}

export async function copyArchivedPipelinePayloadWithWorker(args: {
  projectId: string;
  containerId: string;
  expectedCreatedAt: string;
  executionId: string;
  input: Extract<ArchiveIoOperationRequest, { type: 'copy-payload' }>['input'];
}): Promise<void> {
  await runArchiveIoRequest({
    version: 1,
    type: 'copy-payload',
    requestId: randomUUID(),
    operationId: `archive:${args.projectId}:${args.containerId}:copy-pipeline:${args.executionId}`,
    projectId: args.projectId,
    containerId: args.containerId,
    expectedCreatedAt: args.expectedCreatedAt,
    input: args.input,
  });
}

export async function deleteArchivedBranchesWithWorker(args: {
  projectId: string;
  containerId: string;
  expectedCreatedAt: string;
  branches: readonly {
    referenceRepoPath: string;
    repositoryIdentity: string;
    branchName: string;
    expectedTip: string;
    mode?: ArchivedContainerBranchDeletionMode;
  }[];
  mode: ArchivedContainerBranchDeletionMode;
}): Promise<void> {
  if (args.branches.length === 0) return;
  const executable = await getResolvedGitExecutableForSpawn(process.env);
  await runArchiveIoRequest({
    version: 1,
    type: 'delete-branches',
    requestId: randomUUID(),
    operationId: `archive:${args.projectId}:${args.containerId}:delete-branches`,
    projectId: args.projectId,
    containerId: args.containerId,
    expectedCreatedAt: args.expectedCreatedAt,
    input: {
      git: archiveWorkerEnvironment(executable),
      branches: args.branches.map((branch) => ({
        referenceRepoPath: branch.referenceRepoPath,
        expectedRepositoryIdentity: branch.repositoryIdentity,
        branchName: branch.branchName,
        expectedTip: branch.expectedTip,
        mode: branch.mode ?? args.mode,
      })),
    },
  });
}

async function safeRemoveWorktreeLocked(
  repoPath: string,
  worktreePath: string,
  removeLockedWorktree: (worktreePath: string) => Promise<void>,
  recoveryTarget?: {
    workspaceId: string;
    worktreeId: string;
    repoId?: string;
  },
): Promise<string[]> {
  let gitRemovalError: unknown;
  const initiallyRegistered = await isRegisteredWorktreePath(
    repoPath,
    worktreePath,
  ).catch(() => true);
  if (initiallyRegistered) {
    const removalStartedAt = Date.now();
    try {
      await destructiveStep('git-worktree-unregister', () =>
        removeLockedWorktree(worktreePath),
      );
      return [];
    } catch (error) {
      if (hasDestructiveLifecycle()) throw error;
      gitRemovalError = error;
      // eslint-disable-next-line no-console
      console.warn(
        'Git worktree removal failed; checking safe recovery options.',
        {
          repoPath,
          worktreePath,
          elapsedMs: Date.now() - removalStartedAt,
          error: getErrorLogDetails(error),
        },
      );
      let stillRegistered = await isRegisteredWorktreePath(
        repoPath,
        worktreePath,
      ).catch(() => true);

      if (stillRegistered && isWorktreeRemovalTimeoutError(error)) {
        const retryStartedAt = Date.now();
        // eslint-disable-next-line no-console
        console.info('Retrying timed-out Git worktree removal.', {
          repoPath,
          worktreePath,
        });
        try {
          await destructiveStep('git-worktree-unregister', () =>
            removeLockedWorktree(worktreePath),
          );
          return [];
        } catch (retryError) {
          gitRemovalError = retryError;
          // eslint-disable-next-line no-console
          console.warn('Git worktree removal retry failed.', {
            repoPath,
            worktreePath,
            elapsedMs: Date.now() - retryStartedAt,
            error: getErrorLogDetails(retryError),
          });
          stillRegistered = await isRegisteredWorktreePath(
            repoPath,
            worktreePath,
          ).catch(() => true);
        }
      }

      if (stillRegistered) {
        await pruneWorktrees(repoPath).catch((pruneError) => {
          // eslint-disable-next-line no-console
          console.warn('Git worktree prune failed during removal recovery.', {
            repoPath,
            worktreePath,
            error: getErrorLogDetails(pruneError),
          });
        });
        stillRegistered = await isRegisteredWorktreePath(
          repoPath,
          worktreePath,
        ).catch(() => true);
      }

      if (stillRegistered) {
        if (
          process.platform === 'darwin' &&
          recoveryTarget &&
          isWorktreeRemovalTimeoutError(gitRemovalError)
        ) {
          return recoverTimedOutMacosWorktreeRemoval({
            repoPath,
            worktreePath,
            workspaceId: recoveryTarget.workspaceId,
            worktreeId: recoveryTarget.worktreeId,
            repoId: recoveryTarget.repoId,
            gitRemovalError,
          });
        }
        throw normalizeError(gitRemovalError);
      }
    }
  } else {
    gitRemovalError = new Error('Git no longer registers this worktree path.');
    // eslint-disable-next-line no-console
    console.info('Skipping Git worktree removal for an unregistered path.', {
      repoPath,
      worktreePath,
    });
  }

  if (gitRemovalError instanceof WorktreeProcessCleanupError) {
    return [formatUnregisteredWorktreeWarning(worktreePath, gitRemovalError)];
  }

  try {
    let physicalRemovalError = await tolerateRemovalWork(
      'checkout-directory-removal',
      () => removePhysicalWorktreeDirectory(worktreePath),
    );
    bestEffortPruneWorktrees(repoPath, 'worktree-service safeRemoveWorktree');

    if (physicalRemovalError === undefined) {
      return [];
    }

    const stillRegistered = await isRegisteredWorktreePath(
      repoPath,
      worktreePath,
    ).catch(() => true);
    if (stillRegistered) {
      throw normalizeError(physicalRemovalError);
    }

    if (process.platform === 'darwin' && recoveryTarget) {
      const nativeRemovalError = await tolerateRemovalWork(
        'checkout-native-removal',
        () =>
          recoveryTarget.repoId === undefined
            ? removeExactMacosWorktreeDirectory(
                recoveryTarget.workspaceId,
                recoveryTarget.worktreeId,
                worktreePath,
              )
            : removeExactMacosWorktreeDirectory(
                recoveryTarget.workspaceId,
                recoveryTarget.worktreeId,
                worktreePath,
                recoveryTarget.repoId,
              ),
      );
      if (nativeRemovalError === undefined) {
        // eslint-disable-next-line no-console
        console.info(
          'Removed unregistered worktree directory with the macOS native fallback.',
          {
            workspaceId: recoveryTarget.workspaceId,
            worktreeId: recoveryTarget.worktreeId,
            worktreePath,
          },
        );
        return [];
      }
      physicalRemovalError = combineRemovalErrors(
        physicalRemovalError,
        nativeRemovalError,
      );
    }

    if (!tolerantResidueWarningPlatform()) {
      throw normalizeError(physicalRemovalError);
    }

    if (process.platform === 'darwin' && recoveryTarget) {
      await queueOrphanedMacosWorktreeDirectory({
        workspaceId: recoveryTarget.workspaceId,
        worktreeId: recoveryTarget.worktreeId,
        repoId: recoveryTarget.repoId,
        worktreePath,
        error: physicalRemovalError,
      });
    }

    const warning = formatUnregisteredWorktreeWarning(
      worktreePath,
      physicalRemovalError,
    );
    // eslint-disable-next-line no-console
    console.warn(warning, {
      gitRemovalError: getErrorMessage(gitRemovalError),
      physicalRemovalError: getErrorLogDetails(physicalRemovalError),
    });
    return [warning];
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error('Worktree removal failed.', {
      repoPath,
      worktreePath,
      gitRemovalError: getErrorLogDetails(gitRemovalError),
      physicalRemovalError: getErrorLogDetails(error),
    });
    throw error;
  }
}

async function recoverTimedOutMacosWorktreeRemoval(options: {
  repoPath: string;
  worktreePath: string;
  workspaceId: string;
  worktreeId: string;
  repoId?: string;
  gitRemovalError: unknown;
}): Promise<string[]> {
  const cleanupPath =
    options.repoId === undefined
      ? await stageExactMacosWorktreeDirectoryForRemoval(
          options.workspaceId,
          options.worktreeId,
          options.worktreePath,
        )
      : await stageExactMacosWorktreeDirectoryForRemoval(
          options.workspaceId,
          options.worktreeId,
          options.worktreePath,
          options.repoId,
        );
  // eslint-disable-next-line no-console
  console.warn(
    'Staged a timed-out worktree directory for guarded removal recovery.',
    {
      repoPath: options.repoPath,
      worktreePath: options.worktreePath,
      cleanupPath,
      gitRemovalError: getErrorLogDetails(options.gitRemovalError),
    },
  );

  try {
    await pruneWorktrees(options.repoPath).catch((error: unknown) => {
      if (!isWorktreeRemovalTimeoutError(error)) throw normalizeError(error);
    });
    const stillRegistered = await isRegisteredWorktreePath(
      options.repoPath,
      options.worktreePath,
    );
    if (stillRegistered) {
      throw new Error(
        'Git still registers the worktree after its exact directory was staged and pruned.',
      );
    }
  } catch (error) {
    try {
      if (options.repoId === undefined) {
        await restoreStagedMacosWorktreeDirectory(
          options.workspaceId,
          options.worktreeId,
          options.worktreePath,
          cleanupPath,
        );
      } else {
        await restoreStagedMacosWorktreeDirectory(
          options.workspaceId,
          options.worktreeId,
          options.worktreePath,
          cleanupPath,
          options.repoId,
        );
      }
    } catch (restoreError) {
      throw combineRemovalErrors(error, restoreError);
    }
    throw normalizeError(error);
  }

  try {
    if (options.repoId === undefined) {
      await removeStagedMacosWorktreeDirectory(
        options.workspaceId,
        options.worktreeId,
        options.worktreePath,
        cleanupPath,
      );
    } else {
      await removeStagedMacosWorktreeDirectory(
        options.workspaceId,
        options.worktreeId,
        options.worktreePath,
        cleanupPath,
        options.repoId,
      );
    }
    return [];
  } catch (error) {
    await queueOrphanedMacosWorktreeDirectory({
      workspaceId: options.workspaceId,
      worktreeId: options.worktreeId,
      repoId: options.repoId,
      worktreePath: options.worktreePath,
      cleanupPath,
      error,
    });
    const warning = `Git unregistered this worktree, but macOS left files queued for background cleanup at ${cleanupPath}: ${getErrorMessage(
      error,
    )}`;
    // eslint-disable-next-line no-console
    console.warn(warning, {
      repoPath: options.repoPath,
      worktreePath: options.worktreePath,
      cleanupPath,
      gitRemovalError: getErrorLogDetails(options.gitRemovalError),
      physicalRemovalError: getErrorLogDetails(error),
    });
    return [warning];
  }
}

function tolerantResidueWarningPlatform(): boolean {
  const operatingSystem = hostOperatingSystem();
  return (
    operatingSystem === 'win32' ||
    operatingSystem === 'darwin' ||
    operatingSystem === 'linux'
  );
}

function formatLinuxResidueWarning(
  worktreePath: string,
  error: unknown,
  gitUnregistered: boolean,
): string {
  if (error instanceof WorktreeProcessCleanupError) {
    return gitUnregistered
      ? `Git unregistered this worktree. ${error.message}`
      : error.message;
  }
  const residue = `Linux left files behind at ${worktreePath}: ${getErrorMessage(
    error,
  )}`;
  return gitUnregistered
    ? `Git unregistered this worktree, but ${residue}`
    : residue;
}

function formatUnregisteredWorktreeWarning(
  worktreePath: string,
  error: unknown,
): string {
  if (hostOperatingSystem() === 'linux') {
    return formatLinuxResidueWarning(worktreePath, error, true);
  }
  const residueDescription =
    process.platform === 'darwin'
      ? 'macOS left files behind'
      : 'Windows left locked files behind';
  return `Git unregistered this worktree, but ${residueDescription} at ${worktreePath}: ${getErrorMessage(
    error,
  )}`;
}

function formatWindowsLockedFilesWarning(
  worktreePath: string,
  error: unknown,
): string {
  return `Windows left locked files behind at ${worktreePath}: ${getErrorMessage(
    error,
  )}`;
}

async function removePhysicalWorktreeDirectory(
  worktreePath: string,
): Promise<void> {
  const removeDirectory = async (): Promise<void> => {
    await removeWindowsWorktreeReparsePoints(worktreePath);
    await removeTreeWithoutAsar(worktreePath, {
      recursive: true,
      force: true,
      maxRetries:
        hostOperatingSystem() === 'win32'
          ? WINDOWS_WORKTREE_DIRECTORY_REMOVE_MAX_RETRIES
          : DEFAULT_WORKTREE_DIRECTORY_REMOVE_MAX_RETRIES,
      retryDelay: WORKTREE_DIRECTORY_REMOVE_RETRY_DELAY_MS,
    });
  };
  if (hostOperatingSystem() !== 'linux') {
    await removeDirectory();
    return;
  }
  await withLinuxWorktreeRemovalVerification(worktreePath, removeDirectory);
}

async function removeTopLevelWorktreeDirectory(
  workspaceId: string,
  worktreeId: string,
  worktreePath: string,
): Promise<void> {
  try {
    await removePhysicalWorktreeDirectory(worktreePath);
    return;
  } catch (nodeRemovalError) {
    if (process.platform !== 'darwin') {
      throw nodeRemovalError;
    }

    // eslint-disable-next-line no-console
    console.warn(
      'Node worktree directory removal failed; trying the macOS native fallback.',
      {
        workspaceId,
        worktreeId,
        worktreePath,
        error: getErrorLogDetails(nodeRemovalError),
      },
    );
    try {
      await removeExactMacosWorktreeDirectory(
        workspaceId,
        worktreeId,
        worktreePath,
      );
      // eslint-disable-next-line no-console
      console.info(
        'Removed worktree directory with the macOS native fallback.',
        {
          workspaceId,
          worktreeId,
          worktreePath,
        },
      );
    } catch (nativeRemovalError) {
      throw combineRemovalErrors(nodeRemovalError, nativeRemovalError);
    }
  }
}

function combineRemovalErrors(
  nodeRemovalError: unknown,
  nativeRemovalError: unknown,
): Error {
  const error = new Error(
    `Node removal failed (${getErrorMessage(
      nodeRemovalError,
    )}); macOS native removal also failed (${getErrorMessage(
      nativeRemovalError,
    )})`,
  );
  Object.assign(error, { cause: nativeRemovalError });
  const nativeDetails = getErrorLogDetails(nativeRemovalError);
  delete nativeDetails.message;
  Object.assign(error, nativeDetails);
  return error;
}

async function removeTopLevelWorktreeDirectoryWithWarning(
  workspaceId: string,
  worktreeId: string,
  worktreePath: string,
): Promise<string[]> {
  try {
    await removeTopLevelWorktreeDirectory(
      workspaceId,
      worktreeId,
      worktreePath,
    );
    return [];
  } catch (error) {
    if (process.platform === 'win32') {
      return [formatWindowsLockedFilesWarning(worktreePath, error)];
    }
    if (hostOperatingSystem() === 'linux') {
      return [formatLinuxResidueWarning(worktreePath, error, false)];
    }
    if (process.platform !== 'darwin') {
      throw normalizeError(error);
    }

    try {
      await queueOrphanedMacosWorktreeDirectory({
        workspaceId,
        worktreeId,
        worktreePath,
        error,
      });
    } catch (queueError) {
      // eslint-disable-next-line no-console
      console.error('Failed to queue orphaned macOS worktree directory.', {
        workspaceId,
        worktreeId,
        worktreePath,
        error: getErrorLogDetails(queueError),
      });
      throw queueError;
    }
    return [
      `macOS left files behind at ${worktreePath}: ${getErrorMessage(error)}`,
    ];
  }
}

async function findPersistedWorktree(
  workspaceId: string,
  worktreeId: string,
): Promise<WorktreeData | null> {
  const worktrees = await readWorkspaceWorktrees(workspaceId, {
    persistRemovalCleanup: false,
  });
  return worktrees.find((worktree) => worktree.uuid === worktreeId) ?? null;
}

class ReservedWorktreeStorageError extends Error {
  public constructor(
    message: string,
    readonly storageFailure: WorktreeSetupStorageFailure,
  ) {
    super(message);
  }
}

function setupStorageFailure(
  error: unknown,
): WorktreeSetupStorageFailure | undefined {
  if (error instanceof ReservedWorktreeStorageError)
    return error.storageFailure;
  const cause =
    error instanceof WorktreeRegistryUnreadableError ? error.cause : error;
  const named = w5NamedUnreadable(cause);
  if (named instanceof W5RecordOverloadedError) return 'overloaded';
  if (named instanceof W5AuthorityUnreachableError)
    return 'authority-unreachable';
  return named || error instanceof WorktreeRegistryUnreadableError
    ? 'unreadable'
    : undefined;
}

function isSetupStorageUnavailable(error: unknown): boolean {
  return (
    error instanceof ReservedWorktreeStorageError ||
    error instanceof WorktreeRegistryUnreadableError ||
    w5NamedUnreadable(error) !== undefined
  );
}

async function readReservedWorktree(
  ref: WorktreeSetupCancellationRef,
): Promise<WorktreeData | null> {
  const list = await readWorkspaceWorktreesDetailed(ref.workspaceId, {
    persistRemovalCleanup: false,
  });
  if (list.authority !== 'ok') {
    throw new ReservedWorktreeStorageError(
      `Worktree setup failed: worktree storage is ${list.authority}.${
        list.unserved ? ` ${list.unserved.message}` : ''
      }`,
      setupStorageFailure(list.unserved) ?? 'unreadable',
    );
  }
  return (
    list.worktrees.find((worktree) => worktree.uuid === ref.worktreeId) ?? null
  );
}

async function isReservedWorktreeCurrent(
  ref: WorktreeSetupCancellationRef,
): Promise<boolean> {
  const worktree = await readReservedWorktree(ref);
  return worktree?.createdAt === ref.createdAt;
}

async function shouldContinueReservedSetup(
  ref: WorktreeSetupCancellationRef,
): Promise<boolean> {
  if (isWorktreeSetupCancellationRequested(ref)) {
    return false;
  }

  return isReservedWorktreeCurrent(ref);
}

async function recordCreationPhase(
  ref: WorktreeSetupCancellationRef,
  phase: NonNullable<WorktreeData['creation']>['phase'] | undefined,
  recoveryRequired = false,
  healthIssue?: WorktreeHealthIssue,
): Promise<boolean> {
  return applyReservedWorktreeRecord(ref, {
    kind: 'worktree.create.phase',
    phase,
    recoveryRequired,
    healthIssue,
  });
}

async function reserveCreatedWorktree(
  options: CreateWorktreeServiceOptions,
  {
    scope,
    ...row
  }: Pick<
    WorktreeCreateReservationBinding,
    'buildWorktree' | 'isCandidateUsable' | 'gitProbe' | 'memberRepos'
  > & { scope?: MultiRepoCreateScopeCheck },
): Promise<PersistedReservation> {
  const keyed = options.w5KeyedCreation;
  const boundaryCommit = options.w5BoundaryCommit;
  const { claim, worktree } = await reserveWorktreeCreation(
    worktreeCreateReservationPorts({
      ...row,
      workspaceId: options.workspaceId,
      keyed: keyed !== undefined,
      readWithoutRemovalCleanup: Boolean(
        keyed ||
        boundaryCommit?.expectedRevisions ||
        boundaryCommit?.beforeDecision,
      ),
      boundaryCommit,
      restoreWorktreeUuid: options.restoreWorktreeUuid,
    }),
    {
      workspaceId: options.workspaceId,
      existingWorktreeIds: options.existingWorktreeIds,
      restoreWorktreeId: options.restoreWorktreeUuid,
      claimedWorktreeId: options.claimedWorktreeId,
      claimedWorktreeName: options.claimedWorktreeName,
      sidebarItemGroupId: options.sidebarItemGroupId,
      expectedRevision: options.expectedRevision,
      keyed: keyed?.attempt,
      boundaryAttempt: options.w5BoundaryAttempt,
      ...(scope ? { scope } : {}),
    },
  );
  return { id: claim.worktreeId, metadataDir: claim.metadataDir, worktree };
}

async function readArchivePreferences(): Promise<
  Awaited<ReturnType<typeof readPreferencesFile>>
> {
  return readPreferencesFile();
}

function resolveArchiveBranchDeleter(
  deleteBranchChoice: boolean | undefined,
  deleteFullyMergedByDefault: boolean,
): typeof deleteBranch | null {
  if (deleteBranchChoice === true) return forceDeleteBranch;
  if (deleteBranchChoice === false || !deleteFullyMergedByDefault) return null;
  return deleteBranch;
}

async function tolerateRemovalWork(
  phase: DestructivePhase,
  work: () => Promise<void>,
): Promise<unknown> {
  let workError: unknown;
  let workFailed = false;
  try {
    await destructiveStep(
      phase,
      async () => {
        try {
          await work();
        } catch (error) {
          workFailed = true;
          workError = error;
          throw error;
        }
      },
      { bestEffort: true },
    );
  } catch (error) {
    if (!workFailed) throw error;
  }
  return workFailed ? workError : undefined;
}

export function warningRequiresDestructiveCleanup(warning: string): boolean {
  return (
    warning ===
    'Failed to remove persisted turn diff tree refs for this worktree.'
  );
}

async function deletePendingArchivedBranches(
  pendingBranchDeletions: readonly {
    referenceRepoPath: string;
    repositoryIdentity: string;
    branchName: string;
    expectedTip: string;
  }[],
  branchDeletionMode: ArchivedContainerBranchDeletionMode = 'force',
): Promise<void> {
  for (const deletion of pendingBranchDeletions) {
    const repositoryIdentity = await getGitCommonDir(
      deletion.referenceRepoPath,
    );
    if (repositoryIdentity !== deletion.repositoryIdentity) {
      throw new Error(
        `Cannot safely delete local branch "${deletion.branchName}" because its repository no longer matches the pending deletion repository.`,
      );
    }
    if (
      !(await doesLocalBranchExist(
        deletion.referenceRepoPath,
        deletion.branchName,
      ))
    ) {
      continue;
    }
    if (
      branchDeletionMode === 'merged-only' &&
      !(await isAncestor(
        deletion.referenceRepoPath,
        deletion.expectedTip,
        'HEAD',
      ))
    ) {
      continue;
    }
    await destructiveCall(
      'branch-delete-ref',
      deleteBranchIfMatches,
      deletion.referenceRepoPath,
      deletion.branchName,
      deletion.expectedTip,
    );
  }
}

async function removeMetadataDirIfReservationIsStale(
  ref: WorktreeSetupCancellationRef,
  metadataDir: string,
): Promise<void> {
  if (await isReservedWorktreeCurrent(ref)) {
    return;
  }

  const storageKey = basename(metadataDir);
  const layoutHold = await acquireWorktreePanelLayoutCleanupHold(
    ref.workspaceId,
    ref.worktreeId,
    storageKey,
  );
  try {
    if (await isReservedWorktreeCurrent(ref)) {
      return;
    }
    await removeWorktreeDataDirectoryPreservingPanelLayout(
      ref.workspaceId,
      ref.worktreeId,
      {
        worktreeDataRootDir: getWorktreeDataRootDir(ref.workspaceId),
        worktreeDataTargetPath: metadataDir,
      },
    ).catch(() => {});
    await layoutHold.queueDeferredPurge();
  } finally {
    layoutHold.release();
  }
}

async function isSupersededByReusedWorktreeId(
  ref: WorktreeSetupCancellationRef,
): Promise<boolean> {
  const worktree = await readReservedWorktree(ref);
  return worktree !== null && worktree.createdAt !== ref.createdAt;
}

async function cancelledSetupBranchDeleter(
  ref: WorktreeSetupCancellationRef,
): Promise<typeof deleteBranch | null> {
  const prefs = await readArchivePreferences().catch(() => null);
  return resolveArchiveBranchDeleter(
    takeWorktreeSetupCancellationDeleteBranch(ref),
    prefs?.deleteBranchOnArchive === true,
  );
}

async function deleteCancelledSetupBranches(
  ref: WorktreeSetupCancellationRef,
  branches: ReadonlyArray<{ repoPath: string; branchName: string }>,
  addedCommits?: AddedBranchCommits,
): Promise<void> {
  const tipOf = ({
    repoPath,
    branchName,
  }: (typeof branches)[number]): Promise<string | null> =>
    resolveExactRefSha(repoPath, `refs/heads/${branchName}`).catch(() => null);
  const tips = await settleAll(
    branches.map((branch) => {
      const key = addedBranchCommitKey(branch.repoPath, branch.branchName);
      return addedCommits?.has(key) === true
        ? Promise.resolve(addedCommits.get(key) ?? null)
        : tipOf(branch);
    }),
  );
  await afterWorktreeSetupCancellationCommits(ref, async () => {
    const deleter = await cancelledSetupBranchDeleter(ref);
    if (!deleter) return;
    for (const [index, branch] of branches.entries()) {
      if (tips[index] && (await tipOf(branch)) === tips[index])
        await deleter(branch.repoPath, branch.branchName).catch(() => {});
    }
  });
}

async function cleanupCancelledSingleRepoSetup(options: {
  setupRef: WorktreeSetupCancellationRef;
  referenceRepoPath: string;
  worktreePath: string;
  metadataDir: string;
  createdBranchName: string | null;
  addedCommits: AddedBranchCommits;
}): Promise<void> {
  if (await isSupersededByReusedWorktreeId(options.setupRef)) {
    await deleteCancelledSetupBranches(options.setupRef, []);
    return;
  }

  await safeRemoveWorktree(options.referenceRepoPath, options.worktreePath, {
    workspaceId: options.setupRef.workspaceId,
    worktreeId: options.setupRef.worktreeId,
  }).catch(() => {});

  const { createdBranchName, referenceRepoPath } = options;
  await deleteCancelledSetupBranches(
    options.setupRef,
    createdBranchName
      ? [{ repoPath: referenceRepoPath, branchName: createdBranchName }]
      : [],
    options.addedCommits,
  );

  await removeMetadataDirIfReservationIsStale(
    options.setupRef,
    options.metadataDir,
  );
}

async function cleanupCancelledMultiRepoSetup(options: {
  setupRef: WorktreeSetupCancellationRef;
  workspaceId: string;
  worktreeId: string;
  referenceRepoPath: string | undefined;
  worktreeDir: string;
  reposDir: string;
  rootWorktreePath: string;
  metadataDir: string;
  configuredRepos: WorkspaceRepoData[];
  repos: WorkspaceRepoData[];
  createdRepoBranches: Map<string, string>;
  rootBranchName: string | null;
  addedCommits: AddedBranchCommits;
}): Promise<void> {
  if (await isSupersededByReusedWorktreeId(options.setupRef)) {
    await deleteCancelledSetupBranches(options.setupRef, []);
    return;
  }

  await settleEach(
    memberCheckoutSweep(
      options.configuredRepos,
      options.repos.map((repo) => repo.id),
    ).map(async (repo) => {
      const repoWorktreePath = join(options.reposDir, repo.id);
      await safeRemoveWorktree(repo.repoPath, repoWorktreePath, {
        workspaceId: options.workspaceId,
        worktreeId: options.worktreeId,
        repoId: repo.id,
      });
    }),
  );

  if (options.referenceRepoPath) {
    await safeRemoveWorktree(
      options.referenceRepoPath,
      options.rootWorktreePath,
      {
        workspaceId: options.workspaceId,
        worktreeId: options.worktreeId,
      },
    ).catch(() => {});
  }

  await removePhysicalWorktreeDirectory(options.worktreeDir).catch(() => {});

  const branches = new Map<string, { repoPath: string; branchName: string }>();
  for (const repo of options.repos) {
    const branchName = options.createdRepoBranches.get(repo.id);
    if (branchName)
      branches.set(JSON.stringify([resolve(repo.repoPath), branchName]), {
        repoPath: repo.repoPath,
        branchName,
      });
  }
  const { referenceRepoPath, rootBranchName } = options;
  await deleteCancelledSetupBranches(
    options.setupRef,
    [
      ...branches.values(),
      ...(referenceRepoPath && rootBranchName
        ? [{ repoPath: referenceRepoPath, branchName: rootBranchName }]
        : []),
    ],
    options.addedCommits,
  );

  await removeMetadataDirIfReservationIsStale(
    options.setupRef,
    options.metadataDir,
  );
}

function normalizeRequestedBranch(
  branchName: string | undefined,
): string | null {
  if (branchName === undefined) {
    return null;
  }
  if (!branchName || branchName.startsWith('-')) {
    throw new Error('Branch name must be a non-empty value');
  }
  return branchName;
}

const GIT_OBJECT_ID_RE = /^[0-9a-f]{40,64}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function normalizePendingArchiveBranchDeletion(
  value: unknown,
): Promise<
  NonNullable<WorktreeData['pendingArchiveBranchDeletion']> | undefined
> {
  if (!isRecord(value)) return undefined;
  const referenceRepoPath =
    typeof value.referenceRepoPath === 'string'
      ? value.referenceRepoPath.trim()
      : '';
  const repositoryIdentity =
    typeof value.repositoryIdentity === 'string'
      ? value.repositoryIdentity.trim()
      : '';
  const branchName =
    typeof value.branchName === 'string' ? value.branchName : '';
  const expectedTip =
    typeof value.expectedTip === 'string'
      ? value.expectedTip.trim().toLowerCase()
      : '';
  if (
    !isAbsolute(referenceRepoPath) ||
    !isAbsolute(repositoryIdentity) ||
    !branchName ||
    branchName === 'HEAD' ||
    !GIT_OBJECT_ID_RE.test(expectedTip) ||
    !(await validateBranchName(referenceRepoPath, branchName))
  ) {
    return undefined;
  }
  return {
    referenceRepoPath,
    repositoryIdentity,
    branchName,
    expectedTip,
  };
}

async function normalizePendingArchiveBranchDeletions(
  value: unknown,
): Promise<NonNullable<WorktreeData['pendingArchiveBranchDeletions']>> {
  if (!Array.isArray(value)) return [];
  const normalized: NonNullable<WorktreeData['pendingArchiveBranchDeletions']> =
    [];
  for (const candidate of value) {
    if (!isRecord(candidate)) continue;
    const repoId =
      typeof candidate.repoId === 'string' ? candidate.repoId.trim() : '';
    const referenceRepoPath =
      typeof candidate.referenceRepoPath === 'string'
        ? candidate.referenceRepoPath.trim()
        : '';
    if (!repoId || !isAbsolute(referenceRepoPath)) continue;
    try {
      if (repoId !== WORKSPACE_ROOT_REPO_ID) {
        validateId(repoId, 'repository ID');
      }
    } catch {
      continue;
    }
    const deletion = await normalizePendingArchiveBranchDeletion(candidate);
    if (!deletion) continue;
    normalized.push({ repoId, ...deletion });
  }
  return normalized;
}

function worktreeValidationError(
  reason: WorktreeCreationRefusal,
  message: string,
  attempt?: W5KeyedAttempt,
): Error {
  const error = new WorktreeCreationRefusedError(reason, message);
  return attempt?.validationError(error) ?? error;
}

async function ensureBranchCanBeCreated(
  repoPaths: readonly string[],
  branchName: string,
  attempt?: W5KeyedAttempt,
): Promise<void> {
  try {
    for (const repoPath of repoPaths) {
      const valid = await validateBranchName(repoPath, branchName);
      if (!valid) {
        throw new WorktreeCreationRefusedError(
          'invalid-branch-name',
          `Invalid branch name: "${branchName}"`,
        );
      }
      const available = await isBranchNameAvailable(repoPath, branchName);
      if (!available) {
        throw new WorktreeCreationRefusedError(
          'branch-reserved',
          `Branch name "${branchName}" is already in use`,
        );
      }
    }
  } catch (error) {
    throw attempt?.validationError(normalizeError(error)) ?? error;
  }
}

async function readExistingBranchFact(
  repoPath: string,
  branchName: string,
): Promise<ExistingBranchFact> {
  let originRefreshed = true;
  try {
    await fetchOrigin(repoPath, {
      nonInteractive: true,
      timeoutMs: FETCH_TIMEOUT_MS,
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      dropAskpass: true,
    });
  } catch {
    originRefreshed = await isOriginAbsent(repoPath);
  }
  const [local, remote, checkedOut] = await settleAll([
    doesLocalBranchExist(repoPath, branchName),
    doesRemoteBranchExist(repoPath, branchName),
    listCheckedOutBranches(repoPath),
  ]);
  const checkedOutAt = checkedOut.get(branchName);
  return {
    local,
    remote,
    originRefreshed,
    ...(checkedOutAt === undefined ? {} : { checkedOutAt }),
  };
}

async function ensureExistingBranchIsUsable(
  repoPath: string,
  branchName: string,
  attempt?: W5KeyedAttempt,
  namespace?: 'local' | 'origin',
): Promise<void> {
  attempt?.beforeEffects();
  const fact = await readExistingBranchFact(repoPath, branchName);
  const found =
    namespace === 'local'
      ? fact.local
      : namespace === 'origin'
        ? fact.remote
        : fact.local || fact.remote;
  if (!found) {
    throw new WorktreeCreationRefusedError(
      'branch-not-found',
      fact.originRefreshed
        ? `Branch "${branchName}" was not found`
        : `Branch "${branchName}" was not found, and origin could not be refreshed`,
    );
  }
  if (namespace === 'origin' && fact.local) {
    throw new WorktreeCreationRefusedError(
      'branch-reserved',
      `Branch "${branchName}" already exists locally`,
    );
  }
  const usedAt = fact.checkedOutAt;
  if (usedAt) {
    throw new WorktreeCreationRefusedError(
      'branch-checked-out',
      `Branch "${branchName}" is already checked out at ${usedAt}`,
      { checkoutPath: usedAt },
    );
  }
}

async function ensureSuggestedBranchIsNotCheckedOut(
  repoPaths: readonly string[],
  branchName: string,
  attempt?: W5KeyedAttempt,
): Promise<void> {
  const lists = await settleEach(
    repoPaths.map((repoPath) => listCheckedOutBranches(repoPath)),
  );
  const usedAt = lists
    .map((list) =>
      list.status === 'fulfilled' ? list.value.get(branchName) : undefined,
    )
    .find((checkoutPath) => checkoutPath !== undefined);
  if (!usedAt) return;
  const error = new WorktreeCreationRefusedError(
    'branch-checked-out',
    `Branch "${branchName}" is already checked out at ${usedAt}`,
    { checkoutPath: usedAt },
  );
  throw attempt?.validationError(error) ?? error;
}

async function resolveSuggestedBranchExists(
  repoPath: string,
  branchName: string,
  options?: { backgroundPriority?: boolean },
): Promise<boolean> {
  if (options) {
    await fetchOrigin(repoPath, options);
  } else {
    await fetchOrigin(repoPath);
  }
  const [localExists, remoteExists] = await settleAll([
    doesLocalBranchExist(repoPath, branchName),
    doesRemoteBranchExist(repoPath, branchName),
  ]);
  if (!localExists && !remoteExists) {
    return false;
  }
  const checkedOut = await listCheckedOutBranches(repoPath);
  const usedAt = checkedOut.get(branchName);
  if (usedAt) {
    throw new Error(
      `Branch "${branchName}" is already checked out at ${usedAt}`,
    );
  }
  return true;
}

async function isBranchNameAvailableInAllRepos(
  repoPaths: readonly string[],
  branchName: string,
): Promise<boolean> {
  const results = await settleAll(
    repoPaths.map((repoPath) => isBranchNameAvailable(repoPath, branchName)),
  );
  return results.every(Boolean);
}

function usesExactBaseBranch(options: CreateWorktreeServiceOptions): boolean {
  return (
    options.baseBranch !== undefined &&
    isExplicitWorktreeBaseBranch(options.baseBranch)
  );
}

const ORIGIN_BASE_FETCH = { dropAskpass: true } as const;

async function resolveExactBaseBranch(
  repoPath: string,
  baseBranch: string,
  allowNetwork: boolean,
  attempt?: W5KeyedAttempt,
): Promise<BaseBranchResolution> {
  const target = decodeWorktreeBaseBranch(baseBranch);
  if (target) {
    if (target.isRemote && allowNetwork) {
      attempt?.beforeEffects();
      await fetchOrigin(repoPath, ORIGIN_BASE_FETCH);
    }
    const trackedBranch = target.branchName;
    const ref = target.isRemote
      ? `refs/remotes/origin/${trackedBranch}`
      : `refs/heads/${trackedBranch}`;
    const commit = await resolveExactRefSha(repoPath, ref).catch(
      () => undefined,
    );
    if (commit && GIT_OBJECT_ID_RE.test(commit)) {
      return {
        trackedBranch,
        startPoint: `${commit}^{commit}`,
        trackingRef: ref,
      };
    }
  }
  throw worktreeValidationError(
    'base-not-found',
    `Base branch "${baseBranch}" was not found`,
    attempt,
  );
}

async function resolveBaseBranch(
  repoPath: string,
  baseBranch: string,
  allowNetwork = true,
  attempt?: W5KeyedAttempt,
): Promise<BaseBranchResolution> {
  if (!baseBranch) {
    throw worktreeValidationError(
      'base-not-found',
      'Base branch must be a non-empty value',
      attempt,
    );
  }

  let fetchedOrigin = false;
  if (/^[a-fA-F0-9]{40}$/.test(baseBranch)) {
    let available = await hasLocalCommit(repoPath, baseBranch);
    if (!available && allowNetwork) {
      attempt?.beforeEffects();
      await fetchOrigin(repoPath);
      fetchedOrigin = true;
      available = await hasLocalCommit(repoPath, baseBranch);
    }
    if (available) {
      return { trackedBranch: baseBranch, startPoint: baseBranch };
    }
  }

  if (baseBranch.startsWith('origin/')) {
    const trackedBranch = baseBranch.slice('origin/'.length);
    if (allowNetwork && !fetchedOrigin) {
      attempt?.beforeEffects();
      await fetchOrigin(repoPath, ORIGIN_BASE_FETCH);
    }
    if (!(await doesRemoteBranchExist(repoPath, trackedBranch))) {
      throw worktreeValidationError(
        'base-not-found',
        `Base branch "${baseBranch}" was not found`,
        attempt,
      );
    }
    return {
      trackedBranch,
      startPoint: `refs/remotes/origin/${trackedBranch}`,
    };
  }

  if (baseBranch.startsWith('refs/')) {
    const startPoint = await resolveExactRefStartPoint(
      repoPath,
      `refs/heads/${baseBranch}`,
    ).catch(() => undefined);
    if (startPoint) {
      return { trackedBranch: baseBranch, startPoint };
    }
  } else if (await doesLocalBranchExist(repoPath, baseBranch)) {
    return {
      trackedBranch: baseBranch,
      startPoint: `refs/heads/${baseBranch}`,
    };
  }
  if (allowNetwork && !fetchedOrigin) {
    attempt?.beforeEffects();
    await fetchOrigin(repoPath);
  }
  if (await doesRemoteBranchExist(repoPath, baseBranch)) {
    return {
      trackedBranch: baseBranch,
      startPoint: `refs/remotes/origin/${baseBranch}`,
    };
  }
  if (!baseBranch.startsWith('-')) {
    const commit = await resolveRefSha(
      repoPath,
      `${baseBranch}^{commit}`,
    ).catch(() => undefined);
    if (commit && GIT_OBJECT_ID_RE.test(commit)) {
      return { trackedBranch: baseBranch, startPoint: commit };
    }
  }
  throw worktreeValidationError(
    'base-not-found',
    `Base branch "${baseBranch}" was not found`,
    attempt,
  );
}

async function resolveQualifiedBaseBranch(
  repoPath: string,
  ref: string,
  allowNetwork: boolean,
  attempt?: W5KeyedAttempt,
): Promise<BaseBranchResolution> {
  const localPrefix = 'refs/heads/';
  const remotePrefix = 'refs/remotes/origin/';
  const prefix = ref.startsWith(localPrefix)
    ? localPrefix
    : ref.startsWith(remotePrefix)
      ? remotePrefix
      : undefined;
  if (prefix) {
    if (prefix === remotePrefix && allowNetwork) {
      attempt?.beforeEffects();
      await fetchOrigin(repoPath, ORIGIN_BASE_FETCH);
    }
    const startPoint = await resolveExactRefStartPoint(repoPath, ref).catch(
      () => undefined,
    );
    if (startPoint) {
      return { trackedBranch: ref.slice(prefix.length), startPoint };
    }
  }
  throw worktreeValidationError(
    'base-not-found',
    `Base branch "${ref}" was not found`,
    attempt,
  );
}

function requireUsableBranchName(
  branchName: string,
  context: string,
  attempt?: W5KeyedAttempt,
): string {
  if (!branchName || branchName === 'HEAD') {
    throw worktreeValidationError(
      'base-task-detached',
      `Cannot determine a branch name for ${context}`,
      attempt,
    );
  }

  return branchName;
}

async function resolveCreateWorktreeScripts(
  project: Parameters<typeof resolveProjectScripts>[0],
  worktreePath: string,
): Promise<Awaited<ReturnType<typeof resolveProjectScripts>>> {
  try {
    return await resolveProjectScripts(project, worktreePath);
  } catch {
    return {};
  }
}

async function resolveCreateWorktreeHooks(
  project: Parameters<typeof resolveProjectHooks>[0],
  worktreePath: string,
): Promise<Awaited<ReturnType<typeof resolveProjectHooks>>> {
  try {
    return await resolveProjectHooks(project, worktreePath);
  } catch {
    return {};
  }
}

async function resolveSingleRepoWorktreeEffective(
  project: Parameters<typeof resolveProjectScripts>[0] &
    Parameters<typeof resolveProjectHooks>[0],
  worktreePath: string,
): Promise<WorktreeEffectiveOverrides> {
  const [resolvedScripts, resolvedHooks] = await settleAll([
    resolveCreateWorktreeScripts(project, worktreePath),
    resolveCreateWorktreeHooks(project, worktreePath),
  ]);

  return {
    effectiveScripts: toScriptOverrides(resolvedScripts),
    effectiveHooks: toHookOverrides(resolvedHooks),
  };
}

async function resolveWorkspaceWorktreeEffective(
  workspaceId: string,
  worktreeId: string,
  workspaceRootPath: string,
  repos: WorkspaceRepoData[],
  configuredRepos: readonly WorkspaceRepoData[],
): Promise<WorktreeEffectiveOverrides> {
  const [resolvedScripts, resolvedHooks] = await settleAll([
    resolveWorkspaceRootScripts(workspaceId, { workspaceRootPath }).catch(
      () => ({}),
    ),
    resolveWorkspaceRootHooks(workspaceId, { workspaceRootPath }).catch(
      () => ({}),
    ),
  ]);

  const repoEntries = await mapWithConcurrency(
    repos,
    WORKTREE_EFFECTIVE_REPO_CONCURRENCY,
    async (repo) => {
      const repoPath = getWorkspaceWorktreeRepoDir(
        workspaceId,
        worktreeId,
        memberCheckoutDirName(configuredRepos, repo.id),
      );
      const paths = { workspaceRootPath, repoPath };
      const [repoScripts, repoHooks] = await settleAll([
        resolveWorkspaceRepoScripts(workspaceId, repo.id, paths).catch(
          () => ({}),
        ),
        resolveWorkspaceRepoHooks(workspaceId, repo.id, paths).catch(
          () => ({}),
        ),
      ]);

      return {
        repoId: repo.id,
        effectiveScripts: toScriptOverrides(repoScripts),
        effectiveHooks: toHookOverrides(repoHooks),
      };
    },
  );

  const repoEffective: NonNullable<WorktreeEffectiveOverrides['repos']> = {};
  for (const entry of repoEntries) {
    repoEffective[entry.repoId] = {
      effectiveScripts: entry.effectiveScripts,
      effectiveHooks: entry.effectiveHooks,
    };
  }

  return {
    effectiveScripts: toScriptOverrides(resolvedScripts),
    effectiveHooks: toHookOverrides(resolvedHooks),
    repos: repoEffective,
  };
}

async function getWorkspaceById(
  workspaceId: string,
  readOnly = false,
  metadata?: PreparedW5Metadata,
): Promise<SingleRepoSidebarItem | MultiRepoSidebarItem> {
  validateId(workspaceId, 'workspaceId');
  const indexEntry = metadata
    ? (await consumeW5Metadata(metadata.index)).entries.find(
        (entry) => entry.id === workspaceId,
      )
    : await readWorkspaceIndexEntry(workspaceId);
  if (!indexEntry) {
    throw new Error(`Project ${workspaceId} not found`);
  }
  if (indexEntry.type === 'cowork') {
    throw new Error(
      `Project ${workspaceId} is a cowork project and has no git worktrees`,
    );
  }
  const [effectiveConfig, worktrees] = await settleAll([
    metadata
      ? consumeW5Metadata(metadata.manifest(workspaceId)).then(({ config }) =>
          readEffectiveWorkspaceConfig(workspaceId, config),
        )
      : readEffectiveWorkspaceConfig(workspaceId),
    metadata
      ? readPreparedW5Worktrees(metadata, workspaceId).then(
          ({ worktrees }) => worktrees,
        )
      : readOnly
        ? readWorkspaceWorktrees(workspaceId, { persistRemovalCleanup: false })
        : readWorkspaceWorktrees(workspaceId),
  ]);

  if (indexEntry.type === 'single-repo') {
    const repoPath = effectiveConfig.localConfig.repoPath;
    if (!repoPath) {
      throw new Error(
        `Project ${workspaceId} is a single-repo project without a repoPath`,
      );
    }
    return {
      type: 'single-repo',
      id: indexEntry.id,
      name: indexEntry.name,
      color: indexEntry.color,
      collapsed: indexEntry.collapsed,
      order: indexEntry.order,
      repoPath,
      worktrees,
      ...(effectiveConfig.alwaysShow !== undefined
        ? { alwaysShow: effectiveConfig.alwaysShow }
        : {}),
    };
  }

  return {
    type: 'multi-repo',
    id: indexEntry.id,
    name: indexEntry.name,
    color: indexEntry.color,
    collapsed: indexEntry.collapsed,
    order: indexEntry.order,
    repos: effectiveConfig.repos,
    worktrees,
    ...(effectiveConfig.sourceRepoPath !== undefined
      ? { sourceRepoPath: effectiveConfig.sourceRepoPath }
      : {}),
    ...(effectiveConfig.suppressedRepoIds !== undefined
      ? { suppressedRepoIds: effectiveConfig.suppressedRepoIds }
      : {}),
    ...(effectiveConfig.alwaysShow !== undefined
      ? { alwaysShow: effectiveConfig.alwaysShow }
      : {}),
    ...(effectiveConfig.temporary !== undefined
      ? { temporary: effectiveConfig.temporary }
      : {}),
    ...(effectiveConfig.temporarySourceWorkspaceIds !== undefined
      ? {
          temporarySourceWorkspaceIds:
            effectiveConfig.temporarySourceWorkspaceIds,
        }
      : {}),
    ...(effectiveConfig.temporaryRepoIdentityKeys !== undefined
      ? {
          temporaryRepoIdentityKeys: effectiveConfig.temporaryRepoIdentityKeys,
        }
      : {}),
  };
}

async function getStatsWorkspaceById(
  workspaceId: string,
): Promise<SingleRepoSidebarItem | MultiRepoSidebarItem> {
  validateId(workspaceId, 'workspaceId');
  const metadata = await prepareW5Metadata({ kind: 'targeted', workspaceId });
  if (metadata.status === 'fallback') return getWorkspaceById(workspaceId);
  try {
    return await getWorkspaceById(workspaceId, false, metadata);
  } finally {
    await metadata.join();
    metadata.close();
  }
}

function repoLabelFromPath(repoPath: string | undefined): string {
  return repoPath ? basename(repoPath) : 'Repository';
}

export async function buildUsageRepoScopes(
  workspaceId: string,
  worktreeId: string,
  config: WorkspaceConfigFile,
): Promise<UsageRepoScope[]> {
  const workspace = await getWorkspaceById(workspaceId).catch(() => null);
  const workspaceLabel = workspace?.name ?? workspaceId;
  if (config.type === 'single-repo') {
    return [
      {
        workspaceId,
        workspaceLabel,
        worktreeId,
        repoId: SINGLE_REPO_USAGE_REPO_ID,
        repoLabel: repoLabelFromPath(config.repoPath),
        repoPath: getWorktreeDir(workspaceId, worktreeId),
      },
    ];
  }

  const repos: UsageRepoScope[] = [];
  if (config.sourceRepoPath) {
    repos.push({
      workspaceId,
      workspaceLabel,
      worktreeId,
      repoId: WORKSPACE_ROOT_REPO_ID,
      repoLabel: WORKSPACE_ROOT_REPO_NAME,
      repoPath: getWorkspaceWorktreeRootRepoDir(workspaceId, worktreeId),
    });
  }
  for (const repo of config.repos) {
    repos.push({
      workspaceId,
      workspaceLabel,
      worktreeId,
      repoId: repo.id,
      repoLabel: repo.name,
      repoPath: getWorkspaceWorktreeRepoDir(workspaceId, worktreeId, repo.id),
    });
  }
  return repos;
}

async function captureRepoDeletionUsageSnapshot(
  scope: UsageRepoScope,
): Promise<WorktreeDeletedUsageEvent['repos'][number]> {
  const repoPath = scope.repoPath;
  if (!repoPath) {
    return {
      ...scope,
      hadChanges: false,
      insertions: 0,
      deletions: 0,
      hasUncommittedChanges: false,
      hasCommitsAhead: false,
    };
  }
  const effectiveBaseBranch = await resolveEffectiveBaseBranchForRepo({
    projectId: scope.workspaceId,
    worktreeId: scope.worktreeId ?? '',
    repoId: scope.repoId,
    repoPath,
  }).catch(() => ({ branch: null }));
  const [stats, uncommitted, commitsAhead] = await settleAll([
    getDiffStats(repoPath, effectiveBaseBranch.branch ?? undefined).catch(
      () => ({ insertions: 0, deletions: 0 }),
    ),
    hasUncommittedChanges(repoPath).catch(() => false),
    hasCommitsAhead(repoPath, effectiveBaseBranch.branch ?? undefined).catch(
      () => false,
    ),
  ]);
  const hadChanges =
    uncommitted || commitsAhead || stats.insertions > 0 || stats.deletions > 0;
  return {
    ...scope,
    hadChanges,
    insertions: stats.insertions,
    deletions: stats.deletions,
    hasUncommittedChanges: uncommitted,
    hasCommitsAhead: commitsAhead,
  };
}

export async function captureWorktreeDeletionUsageSnapshot(
  workspaceId: string,
  worktreeId: string,
  config: WorkspaceConfigFile,
): Promise<WorktreeDeletedUsageEvent['repos']> {
  const scopes = await buildUsageRepoScopes(workspaceId, worktreeId, config);
  return settleAll(
    scopes.map((scope) => captureRepoDeletionUsageSnapshot(scope)),
  );
}

async function recordWorktreeCreatedUsageEvent(
  workspaceId: string,
  worktreeId: string,
  createdAt: string,
  config: WorkspaceConfigFile,
): Promise<void> {
  const timestamp = new Date().toISOString();
  const repos = await buildUsageRepoScopes(workspaceId, worktreeId, config);
  getExecutionObservabilityIngest().recordUsageMetricEvent({
    version: 1,
    id: `worktree-created:${workspaceId}/${worktreeId}:${timestamp}`,
    type: 'worktree_created',
    timestamp,
    workspaceId,
    workspaceLabel: repos[0]?.workspaceLabel,
    worktreeId,
    worktreeCreatedAt: createdAt,
    repos,
  });
}

function recordWorktreeDeletedUsageEvent(
  workspaceId: string,
  worktreeId: string,
  createdAt: string | undefined,
  repos: WorktreeDeletedUsageEvent['repos'],
): void {
  const timestamp = new Date().toISOString();
  const createdAtTime = createdAt ? Date.parse(createdAt) : Number.NaN;
  getExecutionObservabilityIngest().recordUsageMetricEvent({
    version: 1,
    id: `worktree-deleted:${workspaceId}/${worktreeId}:${timestamp}`,
    type: 'worktree_deleted',
    timestamp,
    workspaceId,
    workspaceLabel: repos[0]?.workspaceLabel,
    worktreeId,
    deletedWithChanges: repos.some((repo) => repo.hadChanges),
    ...(Number.isFinite(createdAtTime)
      ? { worktreeAgeMs: Math.max(0, Date.parse(timestamp) - createdAtTime) }
      : {}),
    repos,
  });
}

function recordCompletedWorktreeDeletionUsage(options: {
  workspaceId: string;
  worktreeId: string;
  createdAt: string | undefined;
  repos: WorktreeDeletedUsageEvent['repos'];
}): void {
  try {
    recordWorktreeDeletedUsageEvent(
      options.workspaceId,
      options.worktreeId,
      options.createdAt,
      options.repos,
    );
  } catch (error) {
    // eslint-disable-next-line no-console
    console.warn('Failed to record completed worktree deletion usage.', {
      workspaceId: options.workspaceId,
      worktreeId: options.worktreeId,
      error: getErrorLogDetails(error),
    });
  }
}

function creationPreparationAttempt(
  attempt: W5KeyedAttempt | undefined,
): W5KeyedAttempt | undefined {
  return attempt ? { ...attempt, beforeEffects: (): void => {} } : undefined;
}

async function withCreationFailureAccounting<T>(
  options: CreateWorktreeServiceOptions,
  create: (options: CreateWorktreeServiceOptions) => Promise<T>,
): Promise<T> {
  const keyed = options.w5KeyedCreation;
  if (!keyed) return create(options);
  let effectsStarted = false;
  const attempt: W5KeyedAttempt = {
    ...keyed.attempt,
    beforeEffects: (): void => {
      effectsStarted = true;
      keyed.attempt.beforeEffects();
    },
    confirmEffectsAbsent: (error): Error => {
      effectsStarted = false;
      return keyed.attempt.confirmEffectsAbsent(error);
    },
  };
  try {
    return await create({ ...options, w5KeyedCreation: { ...keyed, attempt } });
  } catch (error) {
    if (!effectsStarted) throw attempt.validationError(normalizeError(error));
    throw error;
  }
}

export function createSingleRepoWorktree(
  ...args: Parameters<typeof createAdmittedSingleRepoWorktree>
): Promise<CreateWorktreeResponse> {
  return withCreationFailureAccounting(args[0], (options) =>
    withStorageAdmission([WORKTREE_LIST_STORAGE], () =>
      createAdmittedSingleRepoWorktree(options),
    ),
  );
}

async function createAdmittedSingleRepoWorktree(
  options: CreateWorktreeServiceOptions,
): Promise<CreateWorktreeResponse> {
  const attempt = options.w5KeyedCreation?.attempt ?? options.w5BoundaryAttempt;
  const preparationAttempt = options.w5KeyedCreation
    ? creationPreparationAttempt(attempt)
    : attempt;
  validateId(options.workspaceId, 'workspaceId');
  const selection = resolveWorktreeCreationSelection(options, 'single-repo');
  if (options.baseWorktreeId) {
    validateId(options.baseWorktreeId, 'baseWorktreeId');
  }

  const read = await readWorkspaceConfigDetailed(options.workspaceId);
  if (read.authority === 'unreadable')
    throw workspaceConfigUnavailable(
      read.unserved,
      "Couldn't create this worktree because this project's settings couldn't be read.",
      (message, cause) =>
        new WorktreeCreationRefusedError('configuration-unavailable', message, {
          cause,
        }),
    );
  const { config } = read;
  if (config.type !== 'single-repo' || !config.repoPath) {
    refuseWorktreeCreation(
      'unsupported-workspace',
      `Project ${options.workspaceId} is not a single-repo project`,
    );
  }
  if (attempt)
    attempt.validate(() =>
      validateAbsolutePath(config.repoPath ?? '', 'repoPath'),
    );
  else validateAbsolutePath(config.repoPath, 'repoPath');
  const projectRepoPath = config.repoPath;

  const referenceRepoPath =
    await resolveProjectReferenceRepoPath(projectRepoPath);
  const { explicitBranch, existingBranch, suggestedBranch } =
    requestedBranchNames(selection.branch);
  if (explicitBranch) {
    await ensureBranchCanBeCreated(
      [referenceRepoPath],
      explicitBranch,
      attempt,
    );
  }
  const defaultBranchTimestamp = Date.now();

  let baseResolution: BaseBranchResolution | null = null;
  if (existingBranch) {
    await ensureExistingBranchIsUsable(
      referenceRepoPath,
      existingBranch,
      preparationAttempt,
      options.existingBranchNamespace,
    );
  }
  if (suggestedBranch) {
    await ensureSuggestedBranchIsNotCheckedOut(
      [referenceRepoPath],
      suggestedBranch,
      attempt,
    );
  }
  if (options.baseBranch) {
    const resolveBranch = usesExactBaseBranch(options)
      ? resolveExactBaseBranch
      : options.baseBranchIsQualified
        ? resolveQualifiedBaseBranch
        : resolveBaseBranch;
    baseResolution = await resolveBranch(
      referenceRepoPath,
      options.baseBranch,
      options.allowBaseBranchNetwork !== false,
      preparationAttempt,
    );
  } else if (options.baseWorktreeId) {
    const baseWorktreePath = getWorktreeDir(
      options.workspaceId,
      options.baseWorktreeId,
    );
    const trackedBranch = requireUsableBranchName(
      await getCurrentBranch(baseWorktreePath),
      `worktree "${options.baseWorktreeId}"`,
      attempt,
    );
    baseResolution = {
      trackedBranch,
      startPoint: `refs/heads/${trackedBranch}`,
    };
  }

  const requestedBranch = existingBranch ?? suggestedBranch ?? explicitBranch;
  const reservation = await reserveCreatedWorktree(options, {
    buildWorktree: (worktreeId, displayName) => {
      const createdAt = new Date().toISOString();
      const worktree: WorktreeData = {
        uuid: worktreeId,
        displayName,
        branchName:
          requestedBranch ??
          defaultWorktreeBranchName(
            options,
            displayName,
            defaultBranchTimestamp,
          ),
        createdAt,
        setupPhase: 'git-pending',
        ...(options.createdBy ? { createdBy: options.createdBy } : {}),
        creation: {
          operationId: options.w5KeyedCreation?.operationId ?? randomUUID(),
          state: 'pending',
          phase: 'reserved',
          checkouts: [
            {
              repositoryPath: referenceRepoPath,
              checkoutPath: getWorktreeDir(options.workspaceId, worktreeId),
            },
          ],
        },
      };
      if (baseResolution) {
        worktree.trackedBaseBranch = baseResolution.trackedBranch;
      }
      return worktree;
    },
    isCandidateUsable: requestedBranch
      ? undefined
      : (displayName): Promise<boolean> =>
          isBranchNameAvailableInAllRepos(
            [referenceRepoPath],
            defaultWorktreeBranchName(
              options,
              displayName,
              defaultBranchTimestamp,
            ),
          ),
    gitProbe: {
      repositoryPaths: [referenceRepoPath],
      reserveBranchNames:
        !requestedBranch && options.defaultBranchNaming === 'worktree-id',
      runGit: runWorktreeNameProbeGit,
    },
  });

  await seedCreatedWorktreePanelLayoutMode(options, reservation.id);

  const worktreePath = getWorktreeDir(options.workspaceId, reservation.id);
  const shouldDeferGitSetup = options.deferGitSetup === true;
  const worktreeGitOptions = shouldDeferGitSetup
    ? BACKGROUND_WORKTREE_GIT_OPTIONS
    : undefined;
  const getWindow = options.getWindow ?? ((): BrowserWindow | null => null);
  const buildCreateResponse = async (
    branchName: string,
    repoPathForResolution: string,
    setupPhase: 'git-pending' | undefined,
    trackedBaseBranch: string | undefined,
  ): Promise<CreateWorktreeResponse> => {
    if (options.startPostCreateSetup !== true) {
      return {
        id: reservation.worktree.uuid,
        displayName: reservation.worktree.displayName,
        branchName,
        createdAt: reservation.worktree.createdAt,
        trackedBaseBranch,
        ...(setupPhase ? { setupPhase } : {}),
      };
    }

    const [resolvedScripts, resolvedHooks] = await settleAll([
      resolveCreateWorktreeScripts(
        {
          repoPath: projectRepoPath,
          scripts: config.scripts,
        },
        repoPathForResolution,
      ),
      resolveCreateWorktreeHooks(
        {
          id: options.workspaceId,
          owner: config.owner,
          repoPath: projectRepoPath,
          hooks: config.hooks,
        },
        repoPathForResolution,
      ),
    ]);

    return {
      id: reservation.worktree.uuid,
      displayName: reservation.worktree.displayName,
      branchName,
      createdAt: reservation.worktree.createdAt,
      trackedBaseBranch,
      effectiveScripts: toScriptOverrides(resolvedScripts),
      effectiveHooks: toHookOverrides(resolvedHooks),
      ...(setupPhase ? { setupPhase } : {}),
    };
  };

  const setupRef: WorktreeSetupCancellationRef = {
    workspaceId: options.workspaceId,
    worktreeId: reservation.id,
    createdAt: reservation.worktree.createdAt,
  };
  const shouldEnforceSetupRef = shouldDeferGitSetup;
  const shouldContinuePhaseB = async (): Promise<boolean> =>
    shouldEnforceSetupRef
      ? shouldContinueReservedSetup(setupRef)
      : !isWorktreeSetupCancellationRequested(setupRef);
  const exactBaseBranch =
    options.baseBranch && usesExactBaseBranch(options)
      ? options.baseBranch
      : undefined;
  const startPostCreateSetup = options.startPostCreateSetup === true;
  const target = {
    workspaceId: options.workspaceId,
    worktreeId: reservation.id,
  };
  const addedCommits: AddedBranchCommits = new Map();

  return runSingleRepoCreation(
    singleRepoWorktreeCreatePorts<CreateWorktreeResponse>({
      checkout: { target, repoPath: referenceRepoPath, worktreePath },
      deferred: shouldDeferGitSetup,
      checkoutStartCommits: options.checkoutStartCommits,
      addedCommits,
      branchFacts: {
        suggestedExists: (_target, branch) =>
          resolveSuggestedBranchExists(
            referenceRepoPath,
            branch,
            worktreeGitOptions,
          ),
        assertCreatable: (_targets, branch) =>
          ensureBranchCanBeCreated([referenceRepoPath], branch),
        reresolveExactBase: () => {
          if (exactBaseBranch === undefined)
            throw new Error('The create has no exact base branch.');
          return resolveExactBaseBranch(
            referenceRepoPath,
            exactBaseBranch,
            false,
            attempt,
          );
        },
      },
      lifecycle: {
        ...sharedCreateLifecycle(options, reservation.id, worktreePath),
        shouldContinue: shouldContinuePhaseB,
        cancelled: async (createdBranchName) => {
          await cleanupCancelledSingleRepoSetup({
            setupRef,
            referenceRepoPath,
            worktreePath,
            metadataDir: reservation.metadataDir,
            createdBranchName,
            addedCommits,
          });
          consumeWorktreeSetupCancellation(setupRef);
        },
        ready: async ({
          branchName,
          releaseCodeGraphRefresh,
          endReadyProjection,
        }) => {
          const worktreeEffective = startPostCreateSetup
            ? await resolveSingleRepoWorktreeEffective(
                {
                  id: options.workspaceId,
                  owner: config.owner,
                  repoPath: projectRepoPath,
                  scripts: config.scripts,
                  hooks: config.hooks,
                },
                worktreePath,
              )
            : undefined;
          if (!(await shouldContinuePhaseB())) return 'cancelled';

          const gitReadyEvent = {
            projectId: options.workspaceId,
            worktreeId: reservation.id,
            branchName,
            worktreeEffective,
          };
          options.onGitReady?.(gitReadyEvent);
          trackDetachedWork(() =>
            publishWorktreeGitReady({
              ...gitReadyEvent,
              workspaceKind: 'single-repo',
            }),
          );
          if (!(await shouldContinuePhaseB())) return 'cancelled';

          await recordWorktreeCreatedUsageEvent(
            options.workspaceId,
            reservation.id,
            reservation.worktree.createdAt,
            config,
          ).catch(() => {});

          return {
            started:
              startPostCreateSetup &&
              startProjectPostCreateSetupSafely(
                options.startProjectPostCreateSetup,
                {
                  projectId: options.workspaceId,
                  worktreeId: reservation.id,
                  project: {
                    repoPath: projectRepoPath,
                    scripts: config.scripts,
                  },
                  getWindow,
                },
                releaseCodeGraphRefresh,
                endReadyProjection,
              ),
          };
        },
        failureHealthIssue: (error) =>
          createSetupFailureHealthIssue(worktreePath, error),
        respond: ({ branchName, setupPhase, trackedBaseBranch }) =>
          buildCreateResponse(
            branchName,
            setupPhase ? referenceRepoPath : worktreePath,
            setupPhase,
            trackedBaseBranch,
          ),
      },
    }),
    {
      target,
      createdAt: reservation.worktree.createdAt,
      reservedBranchName: reservation.worktree.branchName,
      existingBranch,
      suggestedBranch,
      requestedBranch,
      existingBranchNamespace: options.existingBranchNamespace,
      base: baseResolution,
      reresolveExactBase: exactBaseBranch !== undefined,
      defaultStartPoint: options.defaultStartPoint,
      deferred: shouldDeferGitSetup,
    },
  );
}

async function readBaseWorktreeBranchMap(
  workspaceId: string,
  worktreeId: string,
  worktreeName: string,
  attempt?: W5KeyedAttempt,
): Promise<Record<string, string>> {
  const worktreePath = getWorkspaceWorktreeDir(workspaceId, worktreeId);
  const repoEntries = await listWorkspaceWorktreeRepoEntries(
    workspaceId,
    worktreePath,
  );

  const repoBranches = await settleAll(
    repoEntries.map(async (entry) => ({
      repoId: entry.repoId,
      branchName: requireUsableBranchName(
        await getCurrentBranch(entry.repoPath),
        `project repo "${entry.repoName}" in worktree "${worktreeName}"`,
        attempt,
      ),
    })),
  );

  const branchMap: Record<string, string> = {};
  for (const repoBranch of repoBranches) {
    branchMap[repoBranch.repoId] = repoBranch.branchName;
  }

  return branchMap;
}

async function resolveMultiRepoBaseBranches(
  repoPaths: Array<{ repoId: string; repoPath: string }>,
  baseBranch: string,
  allowNetwork = true,
  attempt?: W5KeyedAttempt,
): Promise<Record<string, BaseBranchResolution>> {
  const entries = await settleAll(
    repoPaths.map(
      async (entry) =>
        [
          entry.repoId,
          await resolveBaseBranch(
            entry.repoPath,
            baseBranch,
            allowNetwork,
            attempt,
          ),
        ] as const,
    ),
  );
  return Object.fromEntries(entries);
}

async function resolveMappedMultiRepoBaseBranches(
  repoPaths: Array<{ repoId: string; repoPath: string }>,
  baseBranchesByRepo: Record<string, string>,
  allowNetwork = true,
  attempt?: W5KeyedAttempt,
  qualified = false,
): Promise<Record<string, BaseBranchResolution>> {
  const pathsById = new Map(
    repoPaths.map((entry) => [entry.repoId, entry.repoPath]),
  );
  const resolveBranch = qualified
    ? resolveQualifiedBaseBranch
    : resolveBaseBranch;
  const entries = await settleAll(
    Object.entries(baseBranchesByRepo).map(async ([repoId, baseBranch]) => {
      const repoPath = pathsById.get(repoId);
      if (!repoPath) {
        refuseWorktreeCreation(
          'invalid-repository-selection',
          `Base branch was provided for unknown repo "${repoId}"`,
        );
      }
      return [
        repoId,
        await resolveBranch(repoPath, baseBranch, allowNetwork, attempt),
      ] as const;
    }),
  );
  return Object.fromEntries(entries);
}

async function readScopeOwner(workspaceId: string): Promise<string | null> {
  const read = await readWorkspaceOwnership(workspaceId);
  if (read.authority === 'absent') return null;
  if (read.authority !== 'ok')
    refuseWorktreeCreation(
      'configuration-unavailable',
      "Couldn't create this worktree because this project's settings couldn't be read.",
    );
  return read.owner
    ? `${read.owner.organizationId}/${read.owner.projectId}`
    : null;
}

async function readExistingBranchFacts(
  groups: readonly IncludedCheckoutGroup[],
  branchName: string,
): Promise<ReadonlyMap<string, ExistingBranchFact>> {
  return new Map(
    await settleAll(
      groups.map(
        async (group) =>
          [
            group.dirName,
            await readExistingBranchFact(group.repoPath, branchName),
          ] as const,
      ),
    ),
  );
}

function checkoutGroupNames(
  groups: readonly IncludedCheckoutGroup[],
): (dirName: string) => string {
  const names = new Map(
    groups.map((group) => [group.dirName, group.members[0].name]),
  );
  return (dirName) => names.get(dirName) ?? dirName;
}

interface IncludedCheckoutGroup {
  dirName: string;
  repoPath: string;
  members: [WorkspaceRepoData, ...WorkspaceRepoData[]];
}

function includedCheckoutGroups(
  configuredRepos: readonly WorkspaceRepoData[],
  includedRepos: readonly WorkspaceRepoData[],
): IncludedCheckoutGroup[] {
  const byId = new Map(includedRepos.map((repo) => [repo.id, repo]));
  return includedMemberCheckouts(configuredRepos, byId.keys()).flatMap(
    (group) => {
      const [first, ...rest] = group.memberIds.flatMap((id) => {
        const repo = byId.get(id);
        return repo ? [repo] : [];
      });
      return first
        ? [
            {
              dirName: group.dirName,
              repoPath: group.repoPath,
              members: [first, ...rest],
            },
          ]
        : [];
    },
  );
}

function groupValue<T>(
  group: IncludedCheckoutGroup,
  valueOf: (repoId: string) => T | undefined,
): T | undefined {
  for (const id of [group.dirName, ...group.members.map((repo) => repo.id)]) {
    const value = valueOf(id);
    if (value !== undefined) return value;
  }
  return undefined;
}

function groupMappedBaseBranches(
  groups: readonly IncludedCheckoutGroup[],
  baseBranchesByRepo: Record<string, string>,
): Record<string, string> {
  const grouped = new Set(
    groups.flatMap((group) => group.members.map((repo) => repo.id)),
  );
  const result = Object.fromEntries(
    Object.entries(baseBranchesByRepo).filter(([id]) => !grouped.has(id)),
  );
  for (const group of groups) {
    const mapped = group.members.flatMap((repo) => {
      const baseBranch = ownValue(baseBranchesByRepo, repo.id);
      return baseBranch === undefined ? [] : [{ repoId: repo.id, baseBranch }];
    });
    const [winner, ...others] = mapped;
    if (!winner) continue;
    result[group.members[0].id] = winner.baseBranch;
    const ignored = others.filter(
      (entry) => entry.baseBranch !== winner.baseBranch,
    );
    if (ignored.length > 0) {
      logMainProcessWarn(
        'Members sharing a repository requested different base branches; using the first.',
        { repoId: winner.repoId, baseBranch: winner.baseBranch, ignored },
      );
    }
  }
  return result;
}

function ownValue<T>(record: Record<string, T>, key: string): T | undefined {
  return Object.prototype.hasOwnProperty.call(record, key)
    ? record[key]
    : undefined;
}

function fanOutToGroupMembers<T>(
  byRepoId: Record<string, T>,
  groups: readonly IncludedCheckoutGroup[],
): Record<string, T> {
  const result = { ...byRepoId };
  for (const group of groups) {
    const value = groupValue(group, (id) => ownValue(byRepoId, id));
    if (value === undefined) continue;
    for (const repo of group.members) result[repo.id] = value;
  }
  return result;
}

export function createMultiRepoWorktree(
  ...args: Parameters<typeof createAdmittedMultiRepoWorktree>
): Promise<CreateWorkspaceWorktreeResponse> {
  return withCreationFailureAccounting(args[0], (options) =>
    withStorageAdmission([WORKTREE_LIST_STORAGE], () =>
      createAdmittedMultiRepoWorktree(options),
    ),
  );
}

async function createAdmittedMultiRepoWorktree(
  options: CreateWorktreeServiceOptions,
): Promise<CreateWorkspaceWorktreeResponse> {
  const attempt = options.w5KeyedCreation?.attempt ?? options.w5BoundaryAttempt;
  const preparationAttempt = options.w5KeyedCreation
    ? creationPreparationAttempt(attempt)
    : attempt;
  validateId(options.workspaceId, 'workspaceId');
  const selection = resolveWorktreeCreationSelection(options, 'multi-repo');
  if (options.baseWorktreeId) {
    validateId(options.baseWorktreeId, 'baseWorktreeId');
  }

  const readOnlyRead =
    !!options.w5KeyedCreation ||
    !!options.w5BoundaryCommit?.expectedRevisions ||
    !!options.w5BoundaryCommit?.beforeDecision;
  const workspace = await getWorkspaceById(options.workspaceId, readOnlyRead);
  if (workspace.type !== 'multi-repo') {
    refuseWorktreeCreation(
      'unsupported-workspace',
      `Project ${options.workspaceId} is not a multi-repo project`,
    );
  }
  let baseWorktreeName = options.baseWorktreeId ?? '';
  if (options.baseWorktreeId) {
    const baseWorktree = workspace.worktrees.find(
      (worktree) => worktree.uuid === options.baseWorktreeId,
    );
    if (baseWorktree) baseWorktreeName = worktreeNameOf(baseWorktree);
  }
  if (workspace.repos.length === 0 && options.includedRepoIds === undefined) {
    refuseWorktreeCreation(
      'unsupported-workspace',
      'Cannot create worktree: project has no repos.',
    );
  }
  const includedRepoIds = options.includedRepoIds;
  const requestedRepoIds =
    includedRepoIds === undefined ? undefined : new Set(includedRepoIds);
  if (requestedRepoIds && requestedRepoIds.size !== includedRepoIds?.length) {
    refuseWorktreeCreation(
      'invalid-repository-selection',
      'Cannot create worktree: duplicate included repo ids.',
    );
  }
  for (const repoId of includedRepoIds ?? []) {
    validateId(repoId, 'includedRepoId');
    if (!workspace.repos.some((repo) => repo.id === repoId)) {
      refuseWorktreeCreation(
        'invalid-repository-selection',
        `Cannot create worktree: included repo ${repoId} is not in the project.`,
      );
    }
  }
  const includedRepos = requestedRepoIds
    ? workspace.repos.filter((repo) => requestedRepoIds.has(repo.id))
    : workspace.repos;
  const checkoutGroups = includedCheckoutGroups(workspace.repos, includedRepos);
  const scopeCheck: MultiRepoCreateScopeCheck = {
    admitted: multiRepoCreateScope(
      await readScopeOwner(options.workspaceId),
      workspace.repos,
      includedRepoIds,
    ),
    read: async () => {
      const owner = await readScopeOwner(options.workspaceId);
      const current = await getWorkspaceById(options.workspaceId, readOnlyRead);
      return {
        owner,
        repos: current.type === 'multi-repo' ? current.repos : [],
      };
    },
  };

  const referenceRepoPath = workspace.sourceRepoPath
    ? await resolveWorkspaceReferenceRepoPath(workspace.sourceRepoPath)
    : undefined;
  const repoPaths = [
    ...(referenceRepoPath
      ? [{ repoId: WORKSPACE_ROOT_REPO_ID, repoPath: referenceRepoPath }]
      : []),
    ...checkoutGroups.map((group) => ({
      repoId: group.members[0].id,
      repoPath: group.repoPath,
    })),
  ];
  const { explicitBranch, existingBranch, suggestedBranch } =
    requestedBranchNames(selection.branch);
  const existingBranchRepoPaths =
    selection.branch.kind === 'existing' && selection.branch.restoreRepoPaths
      ? new Set(selection.branch.restoreRepoPaths)
      : null;
  const mappedBaseBranches =
    selection.base.kind === 'per-repository'
      ? selection.base.baseBranches
      : null;
  if (suggestedBranch && !referenceRepoPath) {
    refuseWorktreeCreation(
      'invalid-selection',
      `Project ${options.workspaceId} has no source repository; suggestedBranch requires a source-backed multi-repo project`,
    );
  }
  if (options.existingBranchNamespace) {
    refuseWorktreeCreation(
      'invalid-selection',
      'An exact local or origin branch requires a single-repository project',
    );
  }
  if (explicitBranch) {
    await ensureBranchCanBeCreated(
      repoPaths.map((entry) => entry.repoPath),
      explicitBranch,
      attempt,
    );
  }
  const defaultBranchTimestamp = Date.now();

  const existingBranchFacts =
    existingBranch && !existingBranchRepoPaths
      ? await readExistingBranchFacts(checkoutGroups, existingBranch)
      : null;
  const checkoutName = checkoutGroupNames(checkoutGroups);
  const existingBranchFound =
    existingBranch && existingBranchFacts
      ? referenceRepoPath
        ? new Map(
            [...existingBranchFacts].map(([dirName, fact]) => [
              dirName,
              fact.local || fact.remote,
            ]),
          )
        : assertExistingBranchUsable(
            existingBranchFacts,
            existingBranch,
            checkoutName,
          )
      : null;
  let baseResolutions: Record<string, BaseBranchResolution> | null = null;
  if (
    existingBranch &&
    referenceRepoPath &&
    (!existingBranchRepoPaths || existingBranchRepoPaths.has(referenceRepoPath))
  ) {
    await ensureExistingBranchIsUsable(
      referenceRepoPath,
      existingBranch,
      preparationAttempt,
    );
  }
  if (existingBranch && referenceRepoPath && existingBranchFacts)
    assertOriginChecked(existingBranchFacts, existingBranch, checkoutName);
  if (suggestedBranch) {
    await ensureSuggestedBranchIsNotCheckedOut(
      repoPaths.map((entry) => entry.repoPath),
      suggestedBranch,
      attempt,
    );
  }
  if (options.baseBranch) {
    baseResolutions = await resolveMultiRepoBaseBranches(
      repoPaths,
      options.baseBranch,
      options.allowBaseBranchNetwork !== false,
      preparationAttempt,
    );
  } else if (mappedBaseBranches) {
    baseResolutions = await resolveMappedMultiRepoBaseBranches(
      repoPaths,
      groupMappedBaseBranches(checkoutGroups, mappedBaseBranches),
      options.allowBaseBranchNetwork !== false,
      preparationAttempt,
      options.baseBranchIsQualified === true,
    );
  }
  if (baseResolutions) {
    baseResolutions = fanOutToGroupMembers(baseResolutions, checkoutGroups);
  }
  const trackedRepoBaseBranches = options.baseWorktreeId
    ? fanOutToGroupMembers(
        await readBaseWorktreeBranchMap(
          options.workspaceId,
          options.baseWorktreeId,
          baseWorktreeName,
          attempt,
        ),
        checkoutGroups,
      )
    : baseResolutions
      ? Object.fromEntries(
          Object.entries(baseResolutions).map(([repoId, resolution]) => [
            repoId,
            resolution.trackedBranch,
          ]),
        )
      : undefined;

  const requestedBranch = existingBranch ?? suggestedBranch ?? explicitBranch;
  const reservation = await reserveCreatedWorktree(options, {
    buildWorktree: (worktreeId, displayName) => {
      const createdAt = new Date().toISOString();
      const worktree: WorktreeData = {
        uuid: worktreeId,
        displayName,
        branchName:
          requestedBranch ??
          defaultWorktreeBranchName(
            options,
            displayName,
            defaultBranchTimestamp,
          ),
        createdAt,
        setupPhase: 'git-pending',
        ...(options.createdBy ? { createdBy: options.createdBy } : {}),
        creation: {
          operationId: options.w5KeyedCreation?.operationId ?? randomUUID(),
          state: 'pending',
          phase: 'reserved',
          checkouts: [
            ...(referenceRepoPath
              ? [
                  {
                    repositoryPath: referenceRepoPath,
                    checkoutPath: getWorkspaceWorktreeRootRepoDir(
                      options.workspaceId,
                      worktreeId,
                    ),
                  },
                ]
              : []),
            ...checkoutGroups.map((group) => ({
              repositoryPath: group.repoPath,
              checkoutPath: getWorkspaceWorktreeRepoDir(
                options.workspaceId,
                worktreeId,
                group.dirName,
              ),
            })),
          ],
        },
        ...(includedRepoIds === undefined
          ? {}
          : { includedRepoIds: [...includedRepoIds] }),
      };
      if (trackedRepoBaseBranches) {
        worktree.trackedRepoBaseBranches = trackedRepoBaseBranches;
      }
      return worktree;
    },
    isCandidateUsable: requestedBranch
      ? undefined
      : (displayName): Promise<boolean> =>
          isBranchNameAvailableInAllRepos(
            repoPaths.map((entry) => entry.repoPath),
            defaultWorktreeBranchName(
              options,
              displayName,
              defaultBranchTimestamp,
            ),
          ),
    gitProbe: {
      repositoryPaths: repoPaths.map((entry) => entry.repoPath),
      reserveBranchNames:
        !requestedBranch && options.defaultBranchNaming === 'worktree-id',
      runGit: runWorktreeNameProbeGit,
    },
    memberRepos: workspace.repos,
    scope: scopeCheck,
  });

  await seedCreatedWorktreePanelLayoutMode(options, reservation.id);

  const worktreeDir = getWorkspaceWorktreeDir(
    options.workspaceId,
    reservation.id,
  );
  const reposDir = getWorkspaceWorktreeReposDir(
    options.workspaceId,
    reservation.id,
  );
  const rootWorktreePath = getWorkspaceWorktreeRootRepoDir(
    options.workspaceId,
    reservation.id,
  );
  const shouldDeferGitSetup = options.deferGitSetup === true;
  const worktreeGitOptions = shouldDeferGitSetup
    ? BACKGROUND_WORKTREE_GIT_OPTIONS
    : undefined;
  const getWindow = options.getWindow ?? ((): BrowserWindow | null => null);
  const rootTarget: WorktreeCreateTarget = {
    workspaceId: options.workspaceId,
    worktreeId: reservation.id,
    repoId: WORKSPACE_ROOT_REPO_ID,
  };
  const groupTarget = (group: IncludedCheckoutGroup): WorktreeCreateTarget => ({
    workspaceId: options.workspaceId,
    worktreeId: reservation.id,
    repoId: group.dirName,
  });
  const repoPathOf = (target: WorktreeCreateTarget): string => {
    const repoPath =
      target.repoId === WORKSPACE_ROOT_REPO_ID
        ? referenceRepoPath
        : checkoutGroups.find((group) => group.dirName === target.repoId)
            ?.members[0].repoPath;
    if (repoPath === undefined)
      throw new Error('The worktree checkout was not admitted.');
    return repoPath;
  };
  const addedCommits: AddedBranchCommits = new Map();
  const hostPorts = multiRepoWorktreeCreateHostPorts({
    root: {
      target: rootTarget,
      worktreePath: rootWorktreePath,
      ...(referenceRepoPath ? { repoPath: referenceRepoPath } : {}),
    },
    members: checkoutGroups.map((group) => ({
      target: groupTarget(group),
      repoPath: group.members[0].repoPath,
      branchNameProbeRepoPath: group.repoPath,
      worktreePath: join(reposDir, group.dirName),
    })),
    deferred: shouldDeferGitSetup,
    branchFacts: {
      suggestedExists: (target, branch) =>
        resolveSuggestedBranchExists(
          repoPathOf(target),
          branch,
          worktreeGitOptions,
        ),
      assertCreatable: (targets, branch) =>
        ensureBranchCanBeCreated(targets.map(repoPathOf), branch),
    },
    checkoutStartCommits: options.checkoutStartCommits,
    addedCommits,
  });
  const startPointOf = (
    repoId: string,
  ): Pick<MultiRepoMemberCheckout, 'base'> => {
    const startPoint =
      baseResolutions?.[repoId]?.startPoint ??
      (options.baseWorktreeId ? trackedRepoBaseBranches?.[repoId] : undefined);
    return startPoint
      ? {
          base: {
            startPoint,
            trackingRef: baseResolutions?.[repoId]?.trackingRef,
          },
        }
      : {};
  };
  const defaultStartPoints = options.defaultStartPointsByRepo;
  const memberCheckouts: MultiRepoMemberCheckout[] = checkoutGroups.map(
    (group) => {
      const repo = group.members[0];
      const defaultStartPoint = defaultStartPoints
        ? groupValue(group, (id) => defaultStartPoints.get(id))
        : undefined;
      return {
        target: groupTarget(group),
        name: repo.name,
        repoPathText: repo.repoPath,
        memberIds: group.members.map((member) => member.id),
        ...startPointOf(repo.id),
        ...(defaultStartPoint ? { defaultStartPoint } : {}),
        ...(existingBranchFound
          ? {
              existingBranchFound:
                existingBranchFound.get(group.dirName) === true,
            }
          : {}),
        ...(existingBranchRepoPaths
          ? {
              restoredBranchExpected: [...existingBranchRepoPaths].some(
                (archivedPath) =>
                  resolve(archivedPath) === resolve(group.repoPath),
              ),
            }
          : {}),
      };
    },
  );
  const rootDefaultStartPoint = defaultStartPoints?.get(WORKSPACE_ROOT_REPO_ID);
  const requiredBaseWorktreeName = options.baseWorktreeId
    ? baseWorktreeName
    : null;
  const setupRef: WorktreeSetupCancellationRef = {
    workspaceId: options.workspaceId,
    worktreeId: reservation.id,
    createdAt: reservation.worktree.createdAt,
  };
  const shouldContinuePhaseB = async (): Promise<boolean> =>
    shouldDeferGitSetup
      ? shouldContinueReservedSetup(setupRef)
      : !isWorktreeSetupCancellationRequested(setupRef);
  const startPostCreateSetup = options.startPostCreateSetup === true;
  const response = (branchName: string): CreateWorkspaceWorktreeResponse => ({
    id: reservation.worktree.uuid,
    displayName: reservation.worktree.displayName,
    branchName,
    createdAt: reservation.worktree.createdAt,
    trackedRepoBaseBranches,
  });

  return runMultiRepoCreation(
    {
      ...hostPorts,
      lifecycle: {
        ...sharedCreateLifecycle(options, reservation.id, worktreeDir),
        shouldContinue: shouldContinuePhaseB,
        cancelled: async (rootBranchName, createdRepoBranches) => {
          await cleanupCancelledMultiRepoSetup({
            setupRef,
            workspaceId: options.workspaceId,
            worktreeId: reservation.id,
            referenceRepoPath,
            worktreeDir,
            reposDir,
            rootWorktreePath,
            metadataDir: reservation.metadataDir,
            configuredRepos: workspace.repos,
            repos: includedRepos,
            createdRepoBranches: new Map(createdRepoBranches),
            rootBranchName,
            addedCommits,
          });
          consumeWorktreeSetupCancellation(setupRef);
        },
        ready: async ({
          branchName,
          releaseCodeGraphRefresh,
          endReadyProjection,
        }) => {
          const worktreeEffective = startPostCreateSetup
            ? await resolveWorkspaceWorktreeEffective(
                options.workspaceId,
                reservation.id,
                worktreeDir,
                includedRepos,
                workspace.repos,
              )
            : undefined;
          if (!(await shouldContinuePhaseB())) return 'cancelled';

          options.onGitReady?.({
            projectId: options.workspaceId,
            worktreeId: reservation.id,
            branchName,
            worktreeEffective,
          });
          trackDetachedWork(() =>
            publishWorktreeGitReady({
              projectId: options.workspaceId,
              worktreeId: reservation.id,
              branchName,
              worktreeEffective,
              workspaceKind: 'multi-repo',
            }),
          );
          if (!(await shouldContinuePhaseB())) return 'cancelled';

          await recordWorktreeCreatedUsageEvent(
            options.workspaceId,
            reservation.id,
            reservation.worktree.createdAt,
            {
              version: 1,
              type: 'multi-repo',
              repos: includedRepos,
              sourceRepoPath: workspace.sourceRepoPath,
            },
          ).catch(() => {});

          return {
            started:
              startPostCreateSetup &&
              startWorkspacePostCreateSetupSafely(
                options.startWorkspacePostCreateSetup,
                {
                  workspaceId: options.workspaceId,
                  worktreeId: reservation.id,
                  workspaceRootPath: worktreeDir,
                  repos: includedRepos,
                  getWindow,
                },
                releaseCodeGraphRefresh,
                endReadyProjection,
              ),
          };
        },
        failureHealthIssue: (error) =>
          createSetupFailureHealthIssue(
            worktreeDir,
            error,
            includedRepos.find(
              (repo) =>
                repo.repoPath === worktreeSourceFailure(error)?.sourceRepoPath,
            )?.id,
          ),
        rootFailureHealthIssue: (error) =>
          createSetupFailureHealthIssue(worktreeDir, error),
        needsRepair: (event) => {
          if (options.onNeedsRepair) {
            options.onNeedsRepair({
              projectId: options.workspaceId,
              worktreeId: reservation.id,
              ...event,
              repairIssues: [...event.repairIssues],
              ...(trackedRepoBaseBranches ? { trackedRepoBaseBranches } : {}),
            });
            return true;
          }
          options.onGitFailed?.({
            projectId: options.workspaceId,
            worktreeId: reservation.id,
            error: 'Created worktree requires repair.',
          });
          return false;
        },
        respond: async ({ branchName, setupPhase, needsRepair }) => {
          if (!needsRepair) {
            return setupPhase
              ? { ...response(branchName), setupPhase }
              : response(branchName);
          }
          if (
            !startPostCreateSetup &&
            options.surfaceNeedsRepairInResponse !== true
          ) {
            await recordCreationPhase(setupRef, 'source-root-repair', true);
            throw new Error(
              'Created project root worktree requires repair and cannot be finalized from the CLI. ' +
                'Re-run this command with --repair to repair project root files during creation. ' +
                'Add --no-restore-claude-md if repair should not copy CLAUDE.md from the project source repo.',
            );
          }
          const repairResponse: CreateWorkspaceWorktreeResponse = {
            ...response(branchName),
            ...(needsRepair.existingBranch
              ? { existingBranch: needsRepair.existingBranch }
              : {}),
            needsRepair: true,
            repairIssues: [...needsRepair.repairIssues],
          };
          const keyed = options.w5KeyedCreation;
          const retain = (): Promise<boolean> =>
            recordCreationPhase(setupRef, 'source-root-repair', true);
          if (keyed) await keyed.commitRepairOutcome(repairResponse, retain);
          else await retain();
          return repairResponse;
        },
      },
    },
    {
      ref: setupRef,
      reservedBranchName: reservation.worktree.branchName,
      existingBranch: existingBranch ?? null,
      suggestedBranch: suggestedBranch ?? null,
      requestedBranch: requestedBranch ?? null,
      explicitBranch: explicitBranch ?? null,
      baseWorktreeName: requiredBaseWorktreeName,
      projectName: workspace.name,
      members: memberCheckouts,
      root: {
        target: rootTarget,
        ...(referenceRepoPath
          ? {
              source: {
                repoPathText: referenceRepoPath,
                ...startPointOf(WORKSPACE_ROOT_REPO_ID),
                ...(rootDefaultStartPoint
                  ? { defaultStartPoint: rootDefaultStartPoint }
                  : {}),
                ...(existingBranchRepoPaths
                  ? {
                      restoredBranchExpected:
                        existingBranchRepoPaths.has(referenceRepoPath),
                    }
                  : {}),
              },
            }
          : {}),
      },
      trackedBase: trackedRepoBaseBranches !== undefined,
      repairRoot: options.repairWorkspaceRoot === true,
      restoreClaudeMd: options.restoreClaudeMd ?? true,
      sourceFailure: worktreeSourceFailure,
      snapshotRefusalCode: (reason) =>
        isWorktreeSnapshotRefusalError(reason) ? reason.code : undefined,
      trackedRepoBaseBranches,
      deferred: shouldDeferGitSetup,
      scope: scopeCheck,
    },
  );
}

function retainedArchiveWriterVerification(
  worktreePath: string,
  archiveContainer: PreparedWorktreeArchiveContainer | undefined,
): <T>(run: () => Promise<T>) => Promise<T> {
  return (run) =>
    archiveContainer
      ? withLinuxWorktreeRemovalVerification(worktreePath, run, {
          additionalPaths: [
            join(
              dirname(worktreePath),
              `.${basename(worktreePath)}.archive-quarantine`,
            ),
          ],
        })
      : run();
}

async function cleanupLiveStateIfNeeded(
  projectId: string,
  worktreeId: string,
  mode: 'persisted-only' | 'live-service',
  liveServices: WorktreeArchiveLiveServices | undefined,
  onSessionsDestroyed?: () => void,
): Promise<void> {
  if (mode !== 'live-service') {
    return;
  }

  await liveServices?.cleanupLiveState?.(
    projectId,
    worktreeId,
    onSessionsDestroyed,
  );
}

async function assertAutoArchiveBranchesBeforeQuarantine(
  worktreePath: string,
  repositories: ArchivedContainerManifestV2['gitState']['repositories'],
): Promise<void> {
  for (const repository of repositories) {
    const checkoutBranch = await getCurrentBranch(
      join(worktreePath, repository.relativePath),
    );
    if (checkoutBranch !== (repository.branchName ?? 'HEAD'))
      throw new Error(
        'Cannot safely archive the worktree because its branch changed after deletion was confirmed.',
      );
  }
}

async function prepareWorktreeArchiveContainer(options: {
  workspaceId: string;
  worktreeId: string;
  containerId?: string;
  workspaceType: 'single-repo' | 'multi-repo';
  worktreePath: string;
  persistedWorktree: WorktreeData | null;
  retainAsArchivedContainer: boolean;
  captureWorkspaceRootFiles?: boolean;
  expectedAutoArchiveBranches?: readonly AutoArchiveBranchPin[];
  resumeRecordedBranchDeletion?: boolean;
  managedRepoIds?: readonly string[];
  restoreScope?: 'workspace-root-only';
  lockAfterArchive?: boolean;
}): Promise<PreparedWorktreeArchiveContainer | undefined> {
  const containerId = options.containerId ?? options.worktreeId;
  if (!options.retainAsArchivedContainer) {
    const discarded = await discardIncompleteArchivedGitCapture(
      options.workspaceId,
      containerId,
      { allowMissingWorktree: true },
    );
    if (!discarded) {
      throw new Error('An incomplete archived Git capture requires recovery.');
    }
    return undefined;
  }
  if (!options.persistedWorktree) {
    return undefined;
  }
  const retentionDays = await resolveContainerRetentionDays(
    options.workspaceId,
  );

  const committedManifest = await readArchivedContainerManifestIncludingExpired(
    options.workspaceId,
    containerId,
  ).catch((error: unknown) => {
    if (isErrnoException(error) && error.code === 'ENOENT') return null;
    throw error;
  });
  if (committedManifest) {
    if (
      committedManifest.kind !== 'worktree' ||
      committedManifest.originalWorktree?.createdAt !==
        options.persistedWorktree.createdAt
    ) {
      throw new Error(
        'An archived container with this worktree id already exists.',
      );
    }
    const saved = await saveNewestChats(options, committedManifest);
    return {
      manifest:
        options.lockAfterArchive === true && saved.lockedAt === undefined
          ? { ...saved, lockedAt: saved.archivedAt }
          : saved,
      warnings: [],
      teardownCompleted: true,
    };
  }

  await requireArchivePublicationDaemon(
    options.lockAfterArchive ? 'core.worktree.archive' : 'core.worktree.delete',
  );
  const captureChats = ambientArchivedContainerCapture();
  const capture = options.captureWorkspaceRootFiles
    ? await destructiveCall(
        'retained-payload-capture',
        beginArchivedContainerCapture,
        options.workspaceId,
        containerId,
        {
          captureWorkspaceRootFiles: true,
          managedRepoIds: options.managedRepoIds,
          expectedCreatedAt: options.persistedWorktree.createdAt,
          sourceWorktreeId: options.worktreeId,
          retryWorktreeFenceRelease: true,
          ...(captureChats ? { captureChats } : {}),
        },
      )
    : await destructiveCall(
        'retained-payload-capture',
        beginArchivedContainerCapture,
        options.workspaceId,
        containerId,
        {
          expectedCreatedAt: options.persistedWorktree.createdAt,
          sourceWorktreeId: options.worktreeId,
          retryWorktreeFenceRelease: true,
          ...(captureChats ? { captureChats } : {}),
        },
      );
  try {
    setArchivePhase('git-capture');
    const persisted = options.persistedWorktree;
    const staged = hasDestructiveLifecycle()
      ? await readArchivedGitStagedDescriptor(options.workspaceId, containerId)
      : null;
    let restoredWithoutGit =
      hasDestructiveLifecycle() &&
      staged?.status !== 'ready' &&
      !staged?.teardown &&
      (await lstat(options.worktreePath).then(
        () => false,
        (error: unknown) => {
          if (isErrnoException(error) && error.code === 'ENOENT') return true;
          throw error;
        },
      ));
    if (
      persisted.restoredFromFilesOnlyArchiveId !== undefined &&
      (await readArchivedGitStagedDescriptor(
        options.workspaceId,
        containerId,
      )) === null &&
      (await isFilesOnlyRestoreGitless(
        options.worktreePath,
        options.workspaceType,
      ))
    ) {
      restoredWithoutGit = true;
    }
    let gitCapture:
      | ({ version: 2 } & Awaited<
          ReturnType<typeof captureArchivedContainerGitState>
        >)
      | {
          version: 3;
          recovery: Awaited<
            ReturnType<typeof prepareArchivedContainerRecovery>
          >;
        }
      | undefined;
    let gitCaptureError: unknown;
    if (!restoredWithoutGit) {
      try {
        gitCapture = {
          version: 2,
          ...(await destructiveCall(
            'git-capture',
            captureArchivedContainerGitState,
            {
              workspaceId: options.workspaceId,
              containerId,
              workspaceType: options.workspaceType,
              worktreePath: options.worktreePath,
              persistedWorktree: options.persistedWorktree,
              verifyCapturedBranches:
                options.expectedAutoArchiveBranches !== undefined,
              allowEmptyRepositories:
                options.restoreScope === 'workspace-root-only',
            },
          )),
        };
      } catch (error) {
        const refusal = worktreeSnapshotRefusalDiagnostic(error);
        if (!refusal && !isArchivedGitCaptureRecoveryRequiredError(error))
          throw error;
        acknowledgeArchiveCaptureRefusal();
        if (refusal) {
          recordArchiveGitCaptureRefusal({
            message: refusal.message,
            gitExecutable: refusal.gitExecutable,
          });
          logMainProcessWarn(
            'Worktree archive Git capture refused; retaining files only',
            {
              workspaceId: options.workspaceId,
              worktreeId: options.worktreeId,
              ...refusal,
            },
          );
        }
        gitCaptureError = error;
      }
    }
    if (options.resumeRecordedBranchDeletion && !gitCapture) {
      throw new Error('The recorded archive Git capture is unavailable.');
    }
    if (options.expectedAutoArchiveBranches) {
      const actual =
        gitCapture?.version === 2
          ? gitCapture.gitState.repositories.map(({ repoId, branchName }) => ({
              repoId,
              branchName: branchName ?? null,
            }))
          : await readAutoArchiveBranches(
              options.workspaceId,
              options.worktreeId,
              options.workspaceType,
              persisted,
            );
      if (
        !autoArchiveBranchesMatch(
          options.expectedAutoArchiveBranches,
          actual,
          true,
        )
      )
        throw new Error(
          'Cannot safely archive the worktree because its branch changed after deletion was confirmed.',
        );
    }
    if (!gitCapture) {
      try {
        setArchivePhase('file-recovery');
        const recovery =
          (await readArchivedContainerRecovery(
            options.workspaceId,
            containerId,
            options.persistedWorktree,
          )) ??
          (await destructiveCall(
            'file-quarantine',
            prepareArchivedContainerRecovery,
            {
              projectId: options.workspaceId,
              worktreeId: containerId,
              worktree: persisted,
            },
          ));
        gitCapture = { version: 3, recovery };
      } catch (recoveryError) {
        if (recoveryError instanceof Error) {
          if (gitCaptureError && !('cause' in recoveryError)) {
            Object.assign(recoveryError, { cause: gitCaptureError });
          }
          throw recoveryError;
        }
        throw Object.assign(new Error(String(recoveryError)), {
          ...(gitCaptureError ? { cause: gitCaptureError } : {}),
        });
      }
    }
    const warnings = await destructiveCall(
      'provider-capture',
      captureArchivedContainerProviderState,
      {
        projectId: options.workspaceId,
        containerId,
        tabs: [
          ...capture.chats.tabs,
          ...capture.chatArchives.archived.map((entry) => entry.tab),
        ],
        includeClaude: true,
        expectedCreatedAt: options.persistedWorktree.createdAt,
      },
    );
    const timing = createArchivedContainerTiming(retentionDays);
    const branchName = isDefaultWorktreeBranchName(
      persisted.branchName,
      worktreeNameOf(persisted),
    )
      ? undefined
      : persisted.branchName;
    const manifestBase = {
      id: containerId,
      kind: 'worktree' as const,
      projectId: options.workspaceId,
      name:
        persisted.label ?? persisted.branchName ?? worktreeNameOf(persisted),
      ...(persisted.label?.trim() ? { label: persisted.label.trim() } : {}),
      createdAt: persisted.createdAt,
      ...timing,
      ...(options.lockAfterArchive === true
        ? { lockedAt: timing.archivedAt }
        : {}),
      retentionDays,
      ...capturedChatsManifestFields(capture),
      executionCount: 0,
      ...(branchName ? { branchName } : {}),
      workspaceType: options.workspaceType,
      ...(options.restoreScope ? { restoreScope: options.restoreScope } : {}),
      originalWorktree: persisted,
    };
    return {
      warnings,
      manifest: {
        ...gitCapture,
        ...manifestBase,
      },
    };
  } catch (error) {
    const { getAppAdvisorWatcherService } =
      await import('../app-advisor/watchers');
    await getAppAdvisorWatcherService()
      .releaseLocalScopeFence(options.workspaceId, options.worktreeId, {
        retryOnFailure: true,
      })
      .catch(() => undefined);
    throw error;
  }
}

function consumeSetupCancellationOnError(
  setupRef: WorktreeSetupCancellationRef | null,
  error: unknown,
): never {
  if (setupRef) {
    abandonWorktreeSetupCancellation(setupRef);
  }
  throw normalizeError(error);
}

function notifyLedgerOfWorktreeArchive(
  workspaceId: string,
  worktreeId: string,
  record: { readonly createdAt: string } | null,
  retained: boolean,
): void {
  endLiveShareOfRemovedEntry({ projectId: workspaceId, entryId: worktreeId });
  if (!record?.createdAt) return;
  try {
    notifyLedgerContainerArchived(
      {
        container: { kind: 'code_worktree', workspaceId, worktreeId },
        containerCreatedAt: record.createdAt,
      },
      { retained },
    );
  } catch {}
}

async function updateArchiveJournalRow(
  commit: W5CommitOptions | undefined,
  workspaceId: string,
  worktreeId: string,
  decision: ArchiveJournalDecision,
): Promise<boolean> {
  const stageArchiveJournalRow = (): Promise<boolean> =>
    applyArchiveJournalRecord({ workspaceId, worktreeId }, decision);
  const expected = commit?.expectedRevisions;
  if (!commit || !expected?.length) return stageArchiveJournalRow();
  const advanced = new Set<string>();
  const result = await withW5Commit(
    {
      operation: 'internal.worktree.archive.journal',
      locks: [{ kind: 'list', path: w5RecordReadPaths.worktrees(workspaceId) }],
      expectedRevisions: expected,
    },
    async () => {
      const found = await stageArchiveJournalRow();
      const scope = currentW5CommitScope();
      if (!scope)
        throw new Error('A W5 archive journal requires a commit scope');
      scope.advance.forEach((_resource, key) => {
        advanced.add(key);
      });
      return found;
    },
  );
  commit.expectedRevisions = expected.map((precondition) => ({
    ...precondition,
    revision:
      precondition.revision +
      (advanced.has(w5ResourceKey(precondition.resource)) ? 1 : 0),
  }));
  return result;
}

interface FinalizeArchiveCleanupOptions {
  w5Commit?: W5CommitOptions;
  workspaceId: string;
  worktreeId: string;
  containerId?: string;
  mode: 'persisted-only' | 'live-service';
  liveServices?: WorktreeArchiveLiveServices;
  setupRef: WorktreeSetupCancellationRef | null;
  persistedWorktree: WorktreeData | null;
  captured?: CapturedWorktreeKeys;
  remainingWorktreeOrder?: readonly string[];
  expectedRemainingWorktreeOrder?: readonly string[];
  cleanupResult: PromiseSettledResult<
    Awaited<ReturnType<typeof cleanupWorktreePipelines>>
  >;
  turnDiffCleanupResult: PromiseSettledResult<void>;
  teardownResult: PromiseSettledResult<string[]>;
  archiveContainer?: PreparedWorktreeArchiveContainer;
  archiveAlreadyCommitted?: boolean;
  onArchiveDeletionCommitted?: () => void;
}

export interface ElectronFinalizeContext {
  w5Commit?: W5CommitOptions;
  workspaceId: string;
  worktreeId: string;
  containerId: string;
  mode: 'persisted-only' | 'live-service';
  liveServices?: WorktreeArchiveLiveServices;
  setupRef: WorktreeSetupCancellationRef | null;
  persistedWorktree: WorktreeData | null;
  captured?: CapturedWorktreeKeys;
  archiveContainer?: PreparedWorktreeArchiveContainer;
}

function archiveContainerOf(
  context: ElectronFinalizeContext,
): PreparedWorktreeArchiveContainer {
  if (!context.archiveContainer)
    throw new Error('This removal keeps no archive container.');
  return context.archiveContainer;
}

export const electronFinalizeHost: W5FinalizeHost<ElectronFinalizeContext> = {
  setPhase: (_context, phase) => {
    setArchivePhase(phase);
  },
  countArchivedExecutions: (context) =>
    countArchivedContainerExecutions(context.workspaceId, context.containerId),
  assertSourceGeneration: (context) =>
    assertArchivedContainerSourceGeneration(
      context.workspaceId,
      context.worktreeId,
      archiveContainerOf(context).manifest.createdAt,
    ),
  commitManifest: (context, executionCount) => {
    const { manifest } = archiveContainerOf(context);
    return commitArchivedContainer(
      { ...manifest, executionCount },
      manifest.lockedAt === undefined
        ? 'core.worktree.delete'
        : 'core.worktree.archive',
    );
  },
  notifyArchived: (context) => {
    notifyLedgerOfWorktreeArchive(
      context.workspaceId,
      context.worktreeId,
      archiveContainerOf(context).manifest,
      true,
    );
  },
  commitBrowserRetirement: (context, kind) =>
    commitArchiveBrowserRetirement(
      context.workspaceId,
      context.worktreeId,
      kind,
    ),
  cleanupPersistedData: (context, chatSearchDisposition) =>
    cleanupPersistedWorktreeData(context.workspaceId, context.worktreeId, {
      observabilityMode: context.mode,
      purgeObservabilityData: context.liveServices?.purgeObservabilityData,
      chatSearchDisposition,
      containerId: context.containerId,
      deferLocalWatcherCancellationCommit: true,
      failWhileChatsStay: !isRestoreRollback(),
      ...(context.captured ? { captured: context.captured } : {}),
    }),
  cleanupCompatibilitySymlinks: (context) =>
    context.persistedWorktree
      ? cleanupCompatibilitySymlinks(context.persistedWorktree)
      : Promise.resolve([]),
  async publishArchivedContainer(context) {
    const warnings: string[] = [];
    const { getChatSearchService } = await import('../chat-search/service');
    try {
      await getChatSearchService().worktreeContainerArchived(
        context.workspaceId,
        context.worktreeId,
      );
    } catch (error) {
      const warning =
        'Failed to update the chat search index for this archive.';
      warnings.push(warning);
      logMainProcessWarn(warning, {
        workspaceId: context.workspaceId,
        worktreeId: context.worktreeId,
        error,
      });
    }
    broadcastArchivedContainersChanged(context.workspaceId);
    scheduleArchivedContainerDiskUsage(
      context.workspaceId,
      context.containerId,
    );
    return warnings;
  },
  async refuseUnlessListAuthoritative(context) {
    const list = await readWorkspaceWorktreesDetailed(context.workspaceId, {
      persistRemovalCleanup: false,
    });
    if (list.authority !== 'ok')
      await refuseInterruptedArchiveJournal(
        context.workspaceId,
        context.worktreeId,
        'row-list-not-authoritative',
      );
  },
  withCommitScope(context, work) {
    const commit = context.w5Commit;
    if (!commit) throw new Error('This removal has no commit scope.');
    return withW5Commit(
      {
        ...commit,
        locks: [
          {
            kind: 'list',
            path: w5RecordReadPaths.worktrees(context.workspaceId),
          },
        ],
      },
      work,
    );
  },
  consumeSetupCancellation: (context) => {
    if (context.setupRef) commitSetupCancellation(context.setupRef);
  },
  endSetups: (context) => {
    endWorktreeGitSetup(context.workspaceId, context.worktreeId);
    endWorktreePostCreateSetup(context.workspaceId, context.worktreeId);
  },
  notifyRemovalCommitted: (context) => {
    notifyLedgerOfWorktreeArchive(
      context.workspaceId,
      context.worktreeId,
      context.setupRef,
      false,
    );
  },
  retireDeferredBrowserProfile: (context) =>
    retireDeferredArchiveBrowserProfile(
      context.workspaceId,
      context.worktreeId,
    ),
  retryTemporaryWorkspaceDeletion: (workspaceId) =>
    retryDeferredTemporaryWorkspaceDeletion(workspaceId),
  warningRequiresCleanup: (warning) =>
    warningRequiresDestructiveCleanup(warning),
};

async function finalizeArchiveCleanup(
  options: FinalizeArchiveCleanupOptions,
): Promise<{
  warnings: string[];
  removedTemporaryWorkspaceId?: string;
  removedTemporaryWorkspaceName?: string;
}> {
  const captured =
    options.captured ??
    (options.persistedWorktree
      ? captureWorktreeKeys(options.workspaceId, options.persistedWorktree)
      : undefined);
  const containerId = options.containerId ?? options.worktreeId;
  const { archiveContainer } = options;
  const finalized = finalizeWorktreeRemoval(
    {
      host: electronFinalizeHost,
      steps: ambientDestructiveSteps,
      live: electronLiveResourcePort,
      decisions: {
        applyReservedWorktreeRemoval,
        applyArchivedWorktreeRowRemoval,
        applyArchiveCleanupTombstone,
      },
      completeGitCapture: (target) =>
        completeArchivedContainerGitCapture(
          target.workspaceId,
          target.containerId,
        ),
    },
    { workspaceId: options.workspaceId, worktreeId: options.worktreeId },
    {
      containerId,
      ...(options.setupRef ? { setupRef: options.setupRef } : {}),
      hasPersistedRow: options.persistedWorktree !== null,
      hasCommitScope: options.w5Commit !== undefined,
      remainingWorktreeOrder: options.remainingWorktreeOrder,
      expectedRemainingWorktreeOrder: options.expectedRemainingWorktreeOrder,
      pipelineCleanup: options.cleanupResult,
      turnDiffCleanupFailed:
        options.turnDiffCleanupResult.status === 'rejected',
      teardownWarnings:
        options.teardownResult.status === 'fulfilled'
          ? options.teardownResult.value
          : [],
      ...(archiveContainer
        ? {
            archive: {
              manifestVersion: archiveContainer.manifest.version,
              createdAt: archiveContainer.manifest.createdAt,
              warnings: archiveContainer.warnings ?? [],
              alreadyCommitted: options.archiveAlreadyCommitted === true,
            },
          }
        : {}),
    },
    {
      ...(options.w5Commit ? { w5Commit: options.w5Commit } : {}),
      workspaceId: options.workspaceId,
      worktreeId: options.worktreeId,
      containerId,
      mode: options.mode,
      ...(options.liveServices ? { liveServices: options.liveServices } : {}),
      setupRef: options.setupRef,
      persistedWorktree: options.persistedWorktree,
      ...(captured ? { captured } : {}),
      ...(archiveContainer ? { archiveContainer } : {}),
    },
    options.onArchiveDeletionCommitted,
  );
  const { setupRef } = options;
  return setupRef
    ? finalized.catch(async (error: unknown) => {
        if (await isReservedWorktreeCurrent(setupRef).catch(() => true))
          abandonWorktreeSetupCancellation(setupRef);
        else commitSetupCancellation(setupRef);
        throw error;
      })
    : finalized;
}

function commitSetupCancellation(ref: WorktreeSetupCancellationRef): void {
  for (const deletes of commitWorktreeSetupCancellation(ref))
    detachedWorkCallback(deletes)();
}

export async function retryDeferredTemporaryWorkspaceDeletion(
  workspaceId: string,
): Promise<{ id: string; name: string } | null> {
  const config = await readWorkspaceConfig(workspaceId).catch(() => null);
  if (config?.temporary !== true) {
    return null;
  }
  const worktrees = await readWorkspaceWorktrees(workspaceId);
  if (worktrees.length > 0) {
    return null;
  }
  const { countArchivedContainers } = await import('./archived-containers');
  if ((await countArchivedContainers(workspaceId)) > 0) {
    return null;
  }
  const { items } = await readAllSidebarItems();
  const workspace = items.find((item) => item.id === workspaceId);
  return {
    id: workspaceId,
    name: workspace?.name ?? workspaceId,
  };
}

interface SingleRepoArchiveOptions {
  recheckCheckouts?: () => Promise<void>;
  w5Commit?: W5CommitOptions;
  persistedWorktree?: WorktreeData | null;
  captured?: CapturedWorktreeKeys;
  workspaceId: string;
  worktreeId: string;
  containerId?: string;
  expectedCreatedAt?: string;
  allowMissingRow?: boolean;
  expectedLastTouchedAt?: string;
  runAutoArchiveTeardown?: (executionId: string) => Promise<void>;
  revalidateAutoArchivePolicy?: () => Promise<{
    deleteBranch?: boolean;
  }>;
  expectedBranchName?: string;
  forceConfirmedBranches?: readonly AutoArchiveBranchPin[];
  expectedAutoArchiveBranches?: readonly AutoArchiveBranchPin[];
  resumeRecordedBranchDeletion?: boolean;
  deleteBranch?: boolean;
  remainingWorktreeOrder?: readonly string[];
  expectedRemainingWorktreeOrder?: readonly string[];
  repoPath?: string;
  observabilityMode?: 'persisted-only' | 'live-service';
  liveServices?: WorktreeArchiveLiveServices;
  retainAsArchivedContainer?: boolean;
  requireArchivedContainer?: boolean;
  lockAfterArchive?: boolean;
  onLiveSessionsDestroyed?: () => void;
  onArchiveDeletionCommitted?: () => void;
  assertCanRemove?: () => void;
}

interface MultiRepoArchiveOptions extends Omit<
  SingleRepoArchiveOptions,
  'repoPath'
> {
  captureWorkspaceRootFiles?: boolean;
  restoreScope?: 'workspace-root-only';
}

type BeyondTarget<Args> = Omit<
  Args,
  'workspaceId' | 'projectId' | 'containerId' | 'expectedCreatedAt'
>;

interface ElectronArchiveCaptureTypes extends W5ArchiveCaptureTypes {
  readonly beginOptions: Omit<
    BeyondTarget<
      NonNullable<Parameters<typeof beginArchivedContainerCapture>[2]>
    >,
    'sourceWorktreeId' | 'retryWorktreeFenceRelease'
  >;
  readonly capture: ArchivedContainerCaptureBase;
  readonly gitCaptureInput: BeyondTarget<
    Parameters<typeof captureArchivedContainerGitState>[0]
  >;
  readonly gitCapture: Awaited<
    ReturnType<typeof captureArchivedContainerGitState>
  >;
  readonly manifest: ArchivedContainerManifest;
  readonly teardownInput: BeyondTarget<
    Parameters<typeof prepareArchivedContainerTeardown>[0]
  >;
  readonly teardownPlan: ArchivedContainerTeardownPlan;
  readonly checkoutRemoval: BeyondTarget<
    Parameters<typeof removeArchivedWorktreeWithWorker>[0]
  >;
  readonly quarantineRemoval: BeyondTarget<
    Parameters<typeof removeArchivedDirectoryWithWorker>[0]
  >;
  readonly branchDeletion: BeyondTarget<
    Parameters<typeof deleteArchivedBranchesWithWorker>[0]
  >;
  readonly payloadCopy: BeyondTarget<
    Parameters<typeof copyArchivedPipelinePayloadWithWorker>[0]
  >;
}

export const electronArchiveCapturePort: W5ArchiveCapturePort<ElectronArchiveCaptureTypes> =
  {
    begin: (target, options) => {
      const captureChats = ambientArchivedContainerCapture();
      return beginArchivedContainerCapture(
        target.workspaceId,
        target.containerId,
        {
          ...options,
          expectedCreatedAt: target.expectedCreatedAt,
          sourceWorktreeId: target.worktreeId,
          retryWorktreeFenceRelease: true,
          ...(captureChats ? { captureChats } : {}),
        },
      );
    },
    captureGit: (target, input) =>
      captureArchivedContainerGitState({
        ...input,
        workspaceId: target.workspaceId,
        containerId: target.containerId,
      }),
    discardIncompleteCapture: (target, options) =>
      discardIncompleteArchivedGitCapture(
        target.workspaceId,
        target.containerId,
        options,
      ),
    commit: commitArchivedContainer,
    completeGitCapture: (target) =>
      completeArchivedContainerGitCapture(
        target.workspaceId,
        target.containerId,
      ),
    prepareTeardown: (target, input) =>
      prepareArchivedContainerTeardown({
        ...input,
        workspaceId: target.workspaceId,
        containerId: target.containerId,
        expectedCreatedAt: target.expectedCreatedAt,
      }),
    removeCheckout: (target, removal) =>
      removeArchivedWorktreeWithWorker({
        ...removal,
        ...archiveIoTarget(target),
      }),
    removeQuarantine: (target, removal) =>
      removeArchivedDirectoryWithWorker({
        ...removal,
        ...archiveIoTarget(target),
      }),
    deleteBranches: (target, deletion) =>
      deleteArchivedBranchesWithWorker({
        ...deletion,
        ...archiveIoTarget(target),
      }),
    copyPipelinePayload: (target, copy) =>
      copyArchivedPipelinePayloadWithWorker({
        ...copy,
        ...archiveIoTarget(target),
      }),
  };

async function saveNewestChats(
  { workspaceId, worktreeId }: { workspaceId: string; worktreeId: string },
  manifest: ArchivedContainerManifest,
): Promise<ArchivedContainerManifest> {
  const {
    id: containerId,
    createdAt: expectedCreatedAt,
    restoredTo,
  } = manifest;
  if (restoredTo)
    throw new WorktreeArchiveRefusedError(
      'archive-restored',
      "Couldn't remove this worktree because its archive was already restored. It stays in the list.",
    );
  try {
    await electronArchiveCapturePort.begin(
      { workspaceId, worktreeId, containerId, expectedCreatedAt },
      { appendToCommittedCapture: true },
    );
    const saved = await readArchivedContainerManifestIncludingExpired(
      workspaceId,
      containerId,
    );
    const retentionDays = await resolveContainerRetentionDays(workspaceId);
    const { expiresAt } = createArchivedContainerTiming(retentionDays);
    const operation = saved.lockedAt ? 'core.worktree.archive' : undefined;
    const renewed =
      expiresAt > saved.expiresAt
        ? { ...saved, expiresAt, retentionDays }
        : saved;
    await commitArchivedContainer(renewed, operation ?? 'core.worktree.delete');
    return renewed;
  } catch (error) {
    logMainProcessWarn('Could not save the newest chats in the archive', error);
    throw new WorktreeArchiveRefusedError(
      'chats-not-saved',
      "Couldn't finish the archive, so this worktree stays in the list. Try again, or choose Send feedback in the account menu.",
    );
  }
}

function archiveIoTarget(target: {
  workspaceId: string;
  containerId: string;
  expectedCreatedAt: string;
}): { projectId: string; containerId: string; expectedCreatedAt: string } {
  return {
    projectId: target.workspaceId,
    containerId: target.containerId,
    expectedCreatedAt: target.expectedCreatedAt,
  };
}

interface ElectronArchiveContext {
  config: WorkspaceConfigFile;
  repoPath: string;
  runtime: ExecutionRuntime;
  worktreePath: string;
}

type ElectronPendingBranchDeletion = NonNullable<
  WorktreeData['pendingArchiveBranchDeletion']
>;

interface ElectronWorktreeArchiveHostTypes extends ElectronArchiveCaptureTypes {
  readonly request: SingleRepoArchiveOptions;
  readonly row: WorktreeData;
  readonly context: ElectronArchiveContext;
  readonly container: PreparedWorktreeArchiveContainer;
  readonly usage: WorktreeDeletedUsageEvent['repos'];
  readonly pendingDeletion: ElectronPendingBranchDeletion;
  readonly branchRef: { repoPath: string; branchName: string };
  readonly pipelineCleanup: Awaited<
    ReturnType<typeof cleanupWorktreePipelines>
  >;
}

interface ElectronSharedArchiveHostTypes extends Omit<
  ElectronWorktreeArchiveHostTypes,
  'request' | 'context'
> {
  readonly request: Omit<SingleRepoArchiveOptions, 'repoPath'>;
  readonly context: Omit<ElectronArchiveContext, 'repoPath'>;
}

interface ElectronMemberCheckout {
  repoId: string;
  repoPath: string;
  worktreePath: string;
  recoveryTarget: { workspaceId: string; worktreeId: string; repoId?: string };
}

interface ElectronMultiRepoArchiveHostTypes extends Omit<
  ElectronWorktreeArchiveHostTypes,
  'request' | 'context' | 'pendingDeletion'
> {
  readonly request: MultiRepoArchiveOptions;
  readonly context: Omit<ElectronArchiveContext, 'repoPath'> & {
    referenceRepoPath: string | undefined;
  };
  readonly pendingDeletion: NonNullable<
    WorktreeData['pendingArchiveBranchDeletions']
  >[number];
  readonly checkout: ElectronMemberCheckout;
  readonly staleTarget: UnmanagedWorktreeRepositoryEntry;
  readonly turnDiffRepo: string;
}

function archiveContainerView(
  container: PreparedWorktreeArchiveContainer,
): W5ArchiveContainerView {
  const repositories =
    container.manifest.version === 2
      ? container.manifest.gitState.repositories
      : [];
  return {
    manifestVersion: container.manifest.version,
    createdAt: container.manifest.createdAt,
    teardownCompleted: container.teardownCompleted === true,
    capturedBranchNames: repositories.map(({ branchName }) => branchName),
    capturedRepositories: repositories.map(({ repoId, branchName }) => ({
      repoId,
      branchName,
    })),
  };
}

function teardownPlanRemovals(
  plan: ArchivedContainerTeardownPlan,
): Omit<
  W5ArchiveTeardownRemovals<ElectronWorktreeArchiveHostTypes>,
  'checkout'
> {
  const pending = plan.pendingBranchDeletions ?? [];
  return {
    alreadyRemoved: plan.alreadyRemoved,
    quarantine: {
      path: plan.quarantinePath,
      verifyRemaining: plan.verifyRemaining,
    },
    pendingBranches: {
      branches: pending,
      mode: plan.branchDeletionMode ?? 'force',
    },
    hasPendingBranches: pending.length > 0,
  };
}

function teardownCheckout(
  target: ArchivedContainerTeardownPlan['targets'][number],
  verifyRemaining: ArchivedContainerTeardownPlan['verifyRemaining'],
): NonNullable<
  W5ArchiveTeardownRemovals<ElectronWorktreeArchiveHostTypes>['checkout']
> {
  return {
    removal: {
      verifyRemaining,
      repoId: target.repoId,
      referenceRepoPath: target.referenceRepoPath,
      worktreePath: target.quarantineRepoPath,
      preMoveWorktreePath: target.preMoveRepoPath,
    },
    ...(target.branchName
      ? {
          branch: {
            repoPath: target.referenceRepoPath,
            branchName: target.branchName,
          },
        }
      : {}),
  };
}

async function currentBranchOrNull(
  checkoutPath: string,
): Promise<string | null> {
  try {
    return (await getCurrentBranch(checkoutPath)) || null;
  } catch {
    return null;
  }
}

function pendingDeletionView(
  pending: ElectronPendingBranchDeletion,
  context: ElectronArchiveContext,
): { handle: ElectronPendingBranchDeletion; view: W5PendingDeletionView } {
  return {
    handle: pending,
    view: {
      branchName: pending.branchName,
      expectedTip: pending.expectedTip,
      inProjectRepository: pending.referenceRepoPath === context.repoPath,
    },
  };
}

type FencedArchiveHostMembers =
  | 'prepare'
  | 'cancelWatcherScope'
  | 'releaseWatcherFence';

const electronSharedArchiveHost: Omit<
  W5ArchiveSharedHostPort<ElectronSharedArchiveHostTypes>,
  FencedArchiveHostMembers
> = {
  viewRow: (row) => ({
    name: worktreeNameOf(row),
    createdAt: row.createdAt,
    ...(row.lastTouchedAt !== undefined
      ? { lastTouchedAt: row.lastTouchedAt }
      : {}),
    ...(row.setupPhase !== undefined ? { setupPhase: row.setupPhase } : {}),
    ...(row.branchName ? { branchName: row.branchName } : {}),
    hasPendingBranchDeletion: row.pendingArchiveBranchDeletion !== undefined,
  }),
  eligibilityChanged: () =>
    new WorkspaceTargetAutoArchiveExcludedError(
      'Auto Delete eligibility changed before deletion',
    ),
  branchChanged: (expected, actual, repoId) =>
    new WorktreeBranchChangedError(expected, actual, repoId),
  normalizeError,
  markSetupCancellation: (ref, keepBranch) =>
    markWorktreeSetupCancellation(
      ref,
      keepBranch ? { deleteBranch: false } : undefined,
    ),
  abandonSetupCancellation: abandonWorktreeSetupCancellation,
  setPhase: setArchivePhase,
  drainLiveState: (options) =>
    cleanupLiveStateIfNeeded(
      options.workspaceId,
      options.worktreeId,
      options.observabilityMode ?? 'persisted-only',
      options.liveServices,
      options.onLiveSessionsDestroyed,
    ),
  captureDeletionUsage: ({ workspaceId, worktreeId }, context) =>
    captureWorktreeDeletionUsageSnapshot(
      workspaceId,
      worktreeId,
      context.config,
    ).catch((error: unknown) => {
      // eslint-disable-next-line no-console
      console.warn('Failed to capture worktree deletion usage snapshot.', {
        workspaceId,
        worktreeId,
        error: getErrorLogDetails(error),
      });
      return null;
    }),
  recordDeletionUsage: ({ workspaceId, worktreeId }, repos, createdAt) =>
    recordCompletedWorktreeDeletionUsage({
      workspaceId,
      worktreeId,
      createdAt,
      repos,
    }),
  verifyWriters: (context, container, work) =>
    retainedArchiveWriterVerification(context.worktreePath, container)(work),
  deleteBranchOnArchive: async () =>
    (await readArchivePreferences()).deleteBranchOnArchive,
  finishRetainedRecovery(container) {
    if (container.manifest.version !== 3)
      throw new Error('Only a version 3 archive has a retained recovery.');
    return finishArchivedContainerRecovery(container.manifest);
  },
  async assertAutoArchiveBranches(context, container) {
    if (container.manifest.version !== 2) return;
    await assertAutoArchiveBranchesBeforeQuarantine(
      context.worktreePath,
      container.manifest.gitState.repositories,
    );
  },
  branchExists: ({ repoPath, branchName }) =>
    doesLocalBranchExist(repoPath, branchName),
  deleteBranchRef: ({ repoPath, branchName }, mode) =>
    mode === 'force'
      ? forceDeleteBranch(repoPath, branchName)
      : deleteBranch(repoPath, branchName),
  withCapturedKeys: (options, work) =>
    runWithCapturedWorktreeKeys(options.captured, work),
  cleanupPipelines: (options, context, archiveContainer) => {
    const containerId = options.containerId ?? options.worktreeId;
    return cleanupWorktreePipelines(
      options.workspaceId,
      options.worktreeId,
      context.runtime,
      {
        ...(archiveContainer
          ? {
              relocateArtifactsTo: getArchivedContainerExecutionsDir(
                options.workspaceId,
                containerId,
              ),
              archiveCaptureExecutor: (executionId, input): Promise<void> =>
                copyArchivedPipelinePayloadWithWorker({
                  projectId: options.workspaceId,
                  containerId,
                  expectedCreatedAt: archiveContainer.manifest.createdAt,
                  executionId,
                  input,
                }),
            }
          : {}),
      },
    );
  },
  finalize: (input) =>
    finalizeArchiveCleanup({
      w5Commit: input.request.w5Commit,
      workspaceId: input.request.workspaceId,
      worktreeId: input.request.worktreeId,
      containerId: input.request.containerId ?? input.request.worktreeId,
      mode: input.request.observabilityMode ?? 'persisted-only',
      liveServices: input.request.liveServices,
      setupRef: input.setupRef ?? null,
      persistedWorktree: input.row,
      captured: input.request.captured,
      remainingWorktreeOrder: input.request.remainingWorktreeOrder,
      expectedRemainingWorktreeOrder:
        input.request.expectedRemainingWorktreeOrder,
      cleanupResult: input.pipelineCleanup,
      turnDiffCleanupResult: input.turnDiffCleanup,
      teardownResult: { status: 'fulfilled', value: input.teardownWarnings },
      archiveContainer: input.container,
      onArchiveDeletionCommitted: input.request.onArchiveDeletionCommitted,
    }),
};

const electronWorktreeArchiveHost: Omit<
  W5WorktreeArchiveHostPort<ElectronWorktreeArchiveHostTypes>,
  FencedArchiveHostMembers
> = {
  ...electronSharedArchiveHost,
  teardownInput(options, container, decision) {
    if (container.manifest.version !== 2)
      throw new Error('Only a version 2 archive has a Git teardown.');
    return {
      workspaceType: 'single-repo',
      gitState: container.manifest.gitState,
      deleteBranches: decision.deleteBranches,
      branchDeletionMode: decision.branchDeletionMode,
      forceConfirmedBranches: options.forceConfirmedBranches,
      verifyCapturedBranches: decision.verifyCapturedBranches,
      resumeRecordedBranchDeletion: options.resumeRecordedBranchDeletion,
    };
  },
  teardownRemovals(plan) {
    const target = plan.targets.find(
      (candidate) => candidate.repoId === SINGLE_REPO_USAGE_REPO_ID,
    );
    return {
      ...teardownPlanRemovals(plan),
      ...(target
        ? { checkout: teardownCheckout(target, plan.verifyRemaining) }
        : {}),
    };
  },
  async readPendingDeletion(row, context) {
    const pending = await normalizePendingArchiveBranchDeletion(
      row?.pendingArchiveBranchDeletion,
    );
    return pending ? pendingDeletionView(pending, context) : null;
  },
  clearPendingDeletion: (options) =>
    updateArchiveJournalRow(
      options.w5Commit,
      options.workspaceId,
      options.worktreeId,
      {
        kind: 'worktree.archive.journal.clear',
        workspaceKind: 'single-repo',
      },
    ),
  currentBranch: (context) => currentBranchOrNull(context.worktreePath),
  branchTip: (context, pending, branchName) =>
    resolveRefSha(
      pending?.referenceRepoPath ?? context.repoPath,
      `refs/heads/${branchName}`,
    ),
  async recordPendingDeletion(options, context, branchName, expectedTip) {
    const capturedDeletion = {
      referenceRepoPath: context.repoPath,
      repositoryIdentity: await getGitCommonDir(context.repoPath),
      branchName,
      expectedTip,
    };
    const persisted = await updateArchiveJournalRow(
      options.w5Commit,
      options.workspaceId,
      options.worktreeId,
      {
        kind: 'worktree.archive.journal.record',
        workspaceKind: 'single-repo',
        pendingBranchDeletion: capturedDeletion,
      },
    );
    return persisted ? pendingDeletionView(capturedDeletion, context) : null;
  },
  removeCheckout: (context, target) =>
    safeRemoveWorktree(context.repoPath, context.worktreePath, target),
  projectBranch: (context, branchName) => ({
    repoPath: context.repoPath,
    branchName,
  }),
  pendingBranchExists: (pending) =>
    doesLocalBranchExist(pending.referenceRepoPath, pending.branchName),
  deleteBranchIfMatches: (pending) =>
    deleteBranchIfMatches(
      pending.referenceRepoPath,
      pending.branchName,
      pending.expectedTip,
    ),
  cleanupTurnDiffs: ({ workspaceId, worktreeId }, context) =>
    cleanupPersistedTurnDiffTreeRefs(context.repoPath, workspaceId, worktreeId),
};

const electronMultiRepoArchiveHost: Omit<
  W5MultiRepoArchiveHostPort<ElectronMultiRepoArchiveHostTypes>,
  FencedArchiveHostMembers
> = {
  ...electronSharedArchiveHost,
  turnDiffRepos: ({ workspaceId, worktreeId }, context) =>
    listWorkspaceTurnDiffRepoPaths(workspaceId, worktreeId, context.config),
  cleanupTurnDiffRepo: ({ workspaceId, worktreeId }, repoPath) =>
    cleanupPersistedTurnDiffTreeRefs(repoPath, workspaceId, worktreeId),
  teardownInput(options, context, container, decision) {
    if (container.manifest.version !== 2)
      throw new Error('Only a version 2 archive has a Git teardown.');
    return {
      workspaceType: 'multi-repo',
      gitState: container.manifest.gitState,
      deleteBranches: decision.deleteBranches,
      branchDeletionMode: decision.branchDeletionMode,
      forceConfirmedBranches: options.forceConfirmedBranches,
      verifyCapturedBranches: decision.verifyCapturedBranches,
      resumeRecordedBranchDeletion: options.resumeRecordedBranchDeletion,
      ...((options.captureWorkspaceRootFiles ||
        container.manifest.restoreScope === 'workspace-root-only') && {
        workspaceRootCapture: {
          managedRepoIds: context.config.repos.map((repo) => repo.id),
        },
      }),
    };
  },
  teardownRemovals: (plan) => ({
    ...teardownPlanRemovals(plan),
    targets: plan.targets.map((target) => ({
      repoId: target.repoId,
      removal: teardownCheckout(target, plan.verifyRemaining).removal,
    })),
  }),
  legacyLayout({ workspaceId, worktreeId }, context, row) {
    const { repos } = context.config;
    const includedRepoIds = row?.includedRepoIds;
    const scopedRepoIds = new Set(
      memberCheckoutSweep(
        repos,
        includedRepoIds ?? repos.map((repo) => repo.id),
      ).map((repo) => repo.id),
    );
    const checkoutOf = (repo: {
      id: string;
      repoPath: string;
    }): ElectronMemberCheckout => ({
      repoId: repo.id,
      repoPath: repo.repoPath,
      worktreePath: getWorkspaceWorktreeRepoDir(
        workspaceId,
        worktreeId,
        repo.id,
      ),
      recoveryTarget: { workspaceId, worktreeId, repoId: repo.id },
    });
    const { referenceRepoPath } = context;
    return {
      groups: memberCheckouts(repos).map((group) => ({
        owner: checkoutOf({ id: group.dirName, repoPath: group.repoPath }),
        members: repos
          .filter((repo) => group.memberIds.includes(repo.id))
          .map((repo) => ({
            repoId: repo.id,
            checkout: checkoutOf(repo),
            outOfScope: Boolean(includedRepoIds) && !scopedRepoIds.has(repo.id),
          })),
      })),
      ...(referenceRepoPath
        ? {
            root: {
              repoId: WORKSPACE_ROOT_REPO_ID,
              repoPath: referenceRepoPath,
              worktreePath: getWorkspaceWorktreeRootRepoDir(
                workspaceId,
                worktreeId,
              ),
              recoveryTarget: { workspaceId, worktreeId },
            },
          }
        : {}),
      hasPendingDeletions: row?.pendingArchiveBranchDeletions !== undefined,
    };
  },
  readPendingDeletions: async (row) =>
    (
      await normalizePendingArchiveBranchDeletions(
        row?.pendingArchiveBranchDeletions,
      )
    ).map((deletion) => ({
      handle: deletion,
      view: { repoId: deletion.repoId, branchName: deletion.branchName },
    })),
  async pendingDeletionRepository(context, pending) {
    const configuredRepoPaths = new Map(
      context.config.repos.map((repo) => [repo.id, repo.repoPath]),
    );
    if (context.referenceRepoPath)
      configuredRepoPaths.set(
        WORKSPACE_ROOT_REPO_ID,
        context.referenceRepoPath,
      );
    const configuredRepoPath = configuredRepoPaths.get(pending.repoId);
    if (configuredRepoPath === undefined) return 'unconfigured';
    return configuredRepoPath === pending.referenceRepoPath &&
      (await getGitCommonDir(configuredRepoPath)) === pending.repositoryIdentity
      ? 'matches'
      : 'replaced';
  },
  recordedRepositoryMatches: async (pending, checkout) =>
    pending.referenceRepoPath === checkout.repoPath &&
    (await getGitCommonDir(checkout.repoPath)) === pending.repositoryIdentity,
  async capturePendingDeletion(checkout, branchName) {
    const deletion = {
      repoId: checkout.repoId,
      referenceRepoPath: checkout.repoPath,
      repositoryIdentity: await getGitCommonDir(checkout.repoPath),
      branchName,
      expectedTip: await resolveRefSha(
        checkout.repoPath,
        `refs/heads/${branchName}`,
      ),
    };
    return {
      handle: deletion,
      view: { repoId: deletion.repoId, branchName },
    };
  },
  recordPendingDeletions: (options, pendingBranchDeletions) =>
    updateArchiveJournalRow(
      options.w5Commit,
      options.workspaceId,
      options.worktreeId,
      {
        kind: 'worktree.archive.journal.record',
        workspaceKind: 'multi-repo',
        pendingBranchDeletions,
      },
    ),
  clearPendingDeletions: (options) =>
    updateArchiveJournalRow(
      options.w5Commit,
      options.workspaceId,
      options.worktreeId,
      {
        kind: 'worktree.archive.journal.clear',
        workspaceKind: 'multi-repo',
      },
    ),
  deletePendingDeletions: (pending) => deletePendingArchivedBranches(pending),
  checkoutBranch: (checkout) => currentBranchOrNull(checkout.worktreePath),
  checkoutAbsent: (checkout) =>
    lstat(checkout.worktreePath).then(
      () => false,
      (error: unknown) => {
        if (isNodeErrorCode(error, 'ENOENT')) return true;
        throw error;
      },
    ),
  removeCheckoutAt: (checkout) =>
    safeRemoveWorktree(
      checkout.repoPath,
      checkout.worktreePath,
      checkout.recoveryTarget,
    ),
  branchAt: (checkout, branchName) => ({
    repoPath: checkout.repoPath,
    branchName,
  }),
  listStaleTargets: async (context) =>
    (
      await listUnmanagedWorktreeRepositories(
        context.worktreePath,
        context.config.repos.map((repo) => repo.id),
      )
    ).map((entry) => ({
      handle: entry,
      view: { linkedWorktree: entry.repository.kind === 'linked-worktree' },
    })),
  async removeStaleTarget(stale) {
    if (stale.repository.kind === 'linked-worktree')
      return safeRemoveWorktree(stale.repository.referenceRepoPath, stale.path);
    await removePhysicalWorktreeDirectory(stale.path);
    return [];
  },
  async removeTopLevelDirectory({ workspaceId, worktreeId }, context, quiet) {
    if (hostOperatingSystem() === 'win32' && quiet) {
      await removeTopLevelWorktreeDirectory(
        workspaceId,
        worktreeId,
        context.worktreePath,
      );
      return [];
    }
    return removeTopLevelWorktreeDirectoryWithWarning(
      workspaceId,
      worktreeId,
      context.worktreePath,
    );
  },
};

type ArchiveWatcherCall =
  W5ArchiveSharedHostPort<ElectronSharedArchiveHostTypes>['releaseWatcherFence'];

function withAppAdvisorWatchers(
  call: (
    watchers: ReturnType<typeof getAppAdvisorWatcherService>,
    ...args: Parameters<ArchiveWatcherCall>
  ) => Promise<void>,
): ArchiveWatcherCall {
  return async (...args) => {
    const { getAppAdvisorWatcherService } =
      await import('../app-advisor/watchers');
    await call(getAppAdvisorWatcherService(), ...args);
  };
}

async function readSingleRepoArchiveConfig({
  workspaceId,
  repoPath: requestedRepoPath,
}: Pick<SingleRepoArchiveOptions, 'workspaceId' | 'repoPath'>): Promise<{
  config: WorkspaceConfigFile;
  repoPath: string;
}> {
  const config = await readWorkspaceConfig(workspaceId);
  const repoPath = config.repoPath;
  if (!repoPath) {
    throw new Error(`Project ${workspaceId} is missing a repo path`);
  }
  if (requestedRepoPath && requestedRepoPath !== repoPath) {
    throw new Error(
      'Cannot archive the worktree because the requested repository does not match the project repository.',
    );
  }
  return { config, repoPath };
}

function archiveStepsForAdmission(
  options: SingleRepoArchiveOptions,
): typeof ambientDestructiveSteps {
  let recheck = options.recheckCheckouts;
  if (!recheck && !options.assertCanRemove) return ambientDestructiveSteps;
  return {
    ...ambientDestructiveSteps,
    async step(phase, work, settings) {
      if (phase === 'teardown-script' || phase === 'live-state-teardown')
        await assertRemovalAuthorized(options.assertCanRemove);
      if (
        phase === 'live-state-teardown' &&
        options.observabilityMode !== 'live-service'
      )
        return work();
      if (recheck) {
        await recheck();
        recheck = undefined;
      }
      return ambientDestructiveSteps.step(phase, work, settings);
    },
  };
}

async function archiveSingleRepoWorktreeWithoutOperationLock(
  options: SingleRepoArchiveOptions,
): Promise<ArchiveWorktreeResponse> {
  validateId(options.workspaceId, 'workspaceId');
  validateId(options.worktreeId, 'worktreeId');
  const row =
    options.persistedWorktree !== undefined
      ? options.persistedWorktree
      : await findPersistedWorktree(options.workspaceId, options.worktreeId);
  const { runAutoArchiveTeardown } = options;
  const host: W5WorktreeArchiveHostPort<ElectronWorktreeArchiveHostTypes> = {
    ...electronWorktreeArchiveHost,
    async prepare(options, persistedWorktree) {
      await assertRemovalAuthorized(options.assertCanRemove);
      const { config, repoPath } = await readSingleRepoArchiveConfig(options);
      const runtime = runtimeForMode(
        options.observabilityMode ?? 'persisted-only',
      );
      const worktreePath = getWorktreeDir(
        options.workspaceId,
        options.worktreeId,
      );
      const containerId = options.containerId ?? options.worktreeId;
      const container = await prepareWorktreeArchiveContainer({
        workspaceId: options.workspaceId,
        worktreeId: options.worktreeId,
        containerId,
        workspaceType: 'single-repo',
        worktreePath,
        persistedWorktree,
        retainAsArchivedContainer: options.retainAsArchivedContainer !== false,
        expectedAutoArchiveBranches: options.expectedAutoArchiveBranches,
        resumeRecordedBranchDeletion: options.resumeRecordedBranchDeletion,
        lockAfterArchive: options.lockAfterArchive,
      });
      return {
        context: { config, repoPath, runtime, worktreePath },
        ...(container
          ? {
              container: {
                handle: container,
                view: archiveContainerView(container),
              },
            }
          : {}),
      };
    },
    cancelWatcherScope: withAppAdvisorWatchers((watchers, target) =>
      watchers.cancelLocalScope(target.workspaceId, target.worktreeId),
    ),
    releaseWatcherFence: withAppAdvisorWatchers((watchers, target, options) =>
      watchers.releaseLocalScopeFence(
        target.workspaceId,
        target.worktreeId,
        options,
      ),
    ),
  };
  return archiveSingleRepoWorktreeInCore(
    {
      host,
      capture: electronArchiveCapturePort,
      steps: archiveStepsForAdmission(options),
    },
    {
      workspaceId: options.workspaceId,
      worktreeId: options.worktreeId,
      containerId: options.containerId ?? options.worktreeId,
      host: options,
      row,
      ...(runAutoArchiveTeardown
        ? { runTeardown: runAutoArchiveTeardown }
        : {}),
      expectedCreatedAt: options.expectedCreatedAt,
      expectedLastTouchedAt: options.expectedLastTouchedAt,
      revalidateAutoArchivePolicy: options.revalidateAutoArchivePolicy,
      expectedBranchName: options.expectedBranchName,
      expectedAutoArchiveBranches: options.expectedAutoArchiveBranches,
      resumeRecordedBranchDeletion: options.resumeRecordedBranchDeletion,
      deleteBranch: options.deleteBranch,
      requireArchivedContainer: options.requireArchivedContainer,
    },
  );
}

function archiveTurnDiffRefusal(
  check:
    | 'turn-diff-identity-unverified'
    | 'turn-diff-evidence-unavailable'
    | 'turn-diff-repository-replaced'
    | 'turn-diff-repositories-unknown',
): W5CommitRefusedError {
  return new W5CommitRefusedError(
    'recovery-required',
    'Archived turn diff repository evidence needs recovery.',
    { phase: 'archive-journal', check },
  );
}

async function repairArchiveTurnDiffRefs(
  workspaceId: string,
  worktreeId: string,
  manifest: ArchivedContainerManifestV2 | ArchivedContainerRecoveryManifest,
): Promise<void> {
  const repositories: string[] = [];
  if (manifest.version === 2) {
    const { inspectArchivedContainerSnapshotRef } =
      await import('./archived-container-git');
    for (const repository of manifest.gitState.repositories) {
      const witness = await inspectArchivedContainerSnapshotRef({
        repoPath: repository.referenceRepoPath,
        refName: repository.snapshotRef,
        expectedCommit: repository.worktreeSnapshotCommit,
      }).catch(() => {
        throw archiveTurnDiffRefusal('turn-diff-identity-unverified');
      });
      if (witness.ref !== 'expected' || !witness.commitPresent)
        throw archiveTurnDiffRefusal('turn-diff-identity-unverified');
      repositories.push(repository.referenceRepoPath);
    }
  } else {
    const journal = await readArchivedContainerRecoveryJournal(
      workspaceId,
      manifest.id,
    ).catch(() => {
      throw archiveTurnDiffRefusal('turn-diff-evidence-unavailable');
    });
    if (
      !journal ||
      journal.createdAt !== manifest.createdAt ||
      journal.phase !== 'removed' ||
      journal.recovery.payloadId !== manifest.recovery.payloadId ||
      journal.recovery.digest !== manifest.recovery.digest ||
      journal.recovery.source !== manifest.recovery.source
    )
      throw archiveTurnDiffRefusal('turn-diff-evidence-unavailable');
    for (const repository of journal.repositories) {
      const identity = repository.repositoryIdentity;
      if (!identity)
        throw archiveTurnDiffRefusal('turn-diff-identity-unverified');
      const { getGitCommonDir } = await import('./git');
      const commonDir = await getGitCommonDir(
        repository.referenceRepoPath,
      ).catch(() => null);
      if (!commonDir)
        throw archiveTurnDiffRefusal('turn-diff-identity-unverified');
      if (commonDir !== identity)
        throw archiveTurnDiffRefusal('turn-diff-repository-replaced');
      if (
        !repository.repositoryStatIdentity ||
        !matchesRecordedDirectoryIdentity(
          repository.repositoryStatIdentity,
          await readDirectoryStatIdentity(identity),
          hostOperatingSystem(),
        )
      )
        throw archiveTurnDiffRefusal('turn-diff-repository-replaced');
      repositories.push(repository.referenceRepoPath);
    }
  }
  if (repositories.length === 0)
    throw archiveTurnDiffRefusal('turn-diff-repositories-unknown');
  for (const repository of new Set(repositories))
    await cleanupPersistedTurnDiffTreeRefs(repository, workspaceId, worktreeId);
}

async function repairArchiveBrowserRetirement(
  workspaceId: string,
  worktreeId: string,
): Promise<void> {
  await destructiveStep('deferred-browser-retirement', async () => {
    try {
      const { retireRemovedBrowserTask } =
        await import('../browser/browser-profile-lifecycle');
      await withBrowserRetirementDeadline(() =>
        retireRemovedBrowserTask(workspaceId, worktreeId),
      );
    } catch (error) {
      markDestructiveCleanupRequired();
      throw error;
    }
  });
}

async function archiveContainerIdForRow(
  workspaceId: string,
  worktreeId: string,
  target: WorktreeData | null,
  captured: CapturedWorktreeKeys | undefined,
): Promise<string> {
  const journal = await readDestructiveRecovery(workspaceId, worktreeId);
  const resumed =
    journal &&
    journal.state !== 'completed' &&
    journal.createdAt !== undefined &&
    journal.createdAt === target?.createdAt
      ? journal
      : null;
  return runWithCapturedWorktreeKeys(captured, () =>
    archivedContainerIdOfWorktree(workspaceId, worktreeId, resumed),
  );
}

export async function finishInterruptedArchiveCleanup(
  options: {
    workspaceId: string;
    worktreeId: string;
    expectedCreatedAt?: string;
    exactJournal?: ExactArchiveJournal;
    w5Commit?: W5CommitOptions;
    observabilityMode?: 'persisted-only' | 'live-service';
    liveServices?: WorktreeArchiveLiveServices;
    remainingWorktreeOrder?: readonly string[];
    expectedRemainingWorktreeOrder?: readonly string[];
  },
  onLiveSessionsDestroyed: () => void,
  onArchiveDeletionCommitted: () => void,
): Promise<ArchiveWorktreeResponse | null> {
  const record =
    options.exactJournal?.record ??
    (await readDestructiveRecovery(options.workspaceId, options.worktreeId));
  if (
    !record ||
    (!options.exactJournal &&
      (record.state === 'completed' ||
        record.cleanupRepair !== undefined ||
        canResumeFailedChildArchive(record) ||
        canResumeInterruptedArchive(record)))
  )
    return null;
  let manifestCheck = 'manifest-absent';
  const manifest = await readArchivedContainerManifestIncludingExpired(
    options.workspaceId,
    await archivedContainerIdOfWorktree(
      options.workspaceId,
      options.worktreeId,
      record,
    ),
  ).catch((error: unknown) => {
    manifestCheck =
      isErrnoException(error) && error.code === 'ENOENT'
        ? 'manifest-absent'
        : 'manifest-unreadable';
    return null;
  });
  const archiveManifestVersion =
    manifest?.version === 2 || manifest?.version === 3
      ? manifest.version
      : undefined;
  const readTarget = async (): Promise<WorktreeData | null> => {
    const list = await readWorkspaceWorktreesDetailed(options.workspaceId, {
      persistRemovalCleanup: false,
    });
    if (list.authority !== 'ok') {
      await refuseInterruptedArchiveJournal(
        options.workspaceId,
        options.worktreeId,
        'row-list-not-authoritative',
      );
      return null;
    }
    return (
      list.worktrees.find((row) =>
        isSavedReferenceOfWorktreeRow(row, options.worktreeId),
      ) ?? null
    );
  };
  const target = await readTarget();
  const failedCheck = (
    [
      [manifestCheck, !manifest],
      [
        'manifest-kind',
        archiveManifestVersion === undefined || manifest?.kind !== 'worktree',
      ],
      [
        'manifest-created-at-mismatch',
        manifest?.createdAt !== record.createdAt ||
          manifest?.originalWorktree?.createdAt !== record.createdAt,
      ],
      [
        'expected-created-at-mismatch',
        options.expectedCreatedAt !== undefined &&
          options.expectedCreatedAt !== record.createdAt,
      ],
      [
        'row-created-at-mismatch',
        target !== null && target.createdAt !== record.createdAt,
      ],
      [
        'row-removal-not-journaled',
        !target &&
          !options.exactJournal &&
          !record.steps.some((step) => step.phase === 'canonical-row-removal'),
      ],
    ] as const
  ).find(([, failed]) => failed)?.[0];
  if (
    !manifest ||
    manifest.version === 1 ||
    archiveManifestVersion === undefined ||
    failedCheck
  ) {
    await refuseInterruptedArchiveJournal(
      options.workspaceId,
      options.worktreeId,
      failedCheck ?? 'manifest-unreadable',
    );
    return null;
  }
  const wasCompleted =
    record.state === 'completed' ||
    record.cleanupRepair?.kind === 'completed-cleanup';
  if (wasCompleted && target)
    await refuseInterruptedArchiveJournal(
      options.workspaceId,
      options.worktreeId,
      'completed-repair-row-listed',
    );
  const saved = target ? await saveNewestChats(options, manifest) : manifest;
  const rowKeys = captureWorktreeKeys(
    options.workspaceId,
    target ??
      manifest.originalWorktree ?? {
        uuid: options.worktreeId,
        displayName: options.worktreeId,
      },
  );
  const captured =
    rowKeys.worktreeId !== options.worktreeId &&
    rowKeys.storageKey === options.worktreeId
      ? { ...rowKeys, worktreeId: options.worktreeId }
      : rowKeys;
  return withDestructiveLifecycle(
    {
      operation: 'worktree-archive',
      workspaceId: options.workspaceId,
      worktreeId: options.worktreeId,
      capturedKeys: {
        storageKey: captured.storageKey,
        checkoutName: captured.checkoutName,
      },
      createdAt: manifest.createdAt,
      allowMissingRow: !target,
      resumeArchiveCleanup: true,
      exactJournal: options.exactJournal,
      archiveManifestVersion,
      readCreatedAt: async () => (await readTarget())?.createdAt ?? null,
      beforeEffects: options.w5Commit?.beforeDecision,
    },
    async () => {
      setArchivePhase('commit-cleanup');
      const mode = options.observabilityMode ?? 'persisted-only';
      if (wasCompleted && options.exactJournal)
        record.cleanupRepair = { kind: 'completed-cleanup' };
      const hadCleanupMarker = record.cleanupRequired === true;
      const identifiedDebt = record.steps.some(
        (step) =>
          (step.phase === 'turn-diff-cleanup' && step.state !== 'done') ||
          step.phase === 'deferred-browser-retirement',
      );
      if (
        record.steps.some(
          (step) => step.phase === 'turn-diff-cleanup' && step.state !== 'done',
        )
      ) {
        await destructiveTurnDiffCleanupRepair(() =>
          repairArchiveTurnDiffRefs(
            options.workspaceId,
            options.worktreeId,
            manifest,
          ),
        );
      }

      if (wasCompleted && options.exactJournal) {
        await repairArchiveBrowserRetirement(
          options.workspaceId,
          options.worktreeId,
        );
        if (identifiedDebt) await settleDestructiveCleanupDebt();
        const previousOutcome = destructiveArchiveOutcomeSchema.safeParse(
          record.outcome,
        );
        return {
          success: true,
          warnings: previousOutcome.success
            ? previousOutcome.data.warnings.filter(
                (warning) =>
                  !warningRequiresDestructiveCleanup(warning) &&
                  warning !== DEFERRED_BROWSER_RETIREMENT_WARNING,
              )
            : [],
        };
      }
      await destructiveCall(
        'live-state-teardown',
        cleanupLiveStateIfNeeded,
        options.workspaceId,
        options.worktreeId,
        mode,
        options.liveServices,
        onLiveSessionsDestroyed,
      );
      const response = await finalizeArchiveCleanup({
        ...options,
        w5Commit: options.w5Commit ?? { operation: 'core.worktree.archive' },
        containerId: manifest.id,
        mode,
        setupRef: {
          workspaceId: options.workspaceId,
          worktreeId: target?.uuid ?? options.worktreeId,
          createdAt: manifest.createdAt,
        },
        persistedWorktree: target,
        captured,
        archiveContainer: { manifest: saved, warnings: [] },
        archiveAlreadyCommitted: true,
        cleanupResult: {
          status: 'fulfilled',
          value: { warnings: [], failedRelocationIds: [] },
        },
        turnDiffCleanupResult: { status: 'fulfilled', value: undefined },
        teardownResult: { status: 'fulfilled', value: [] },
        onArchiveDeletionCommitted,
      });
      if (options.exactJournal) {
        await repairArchiveBrowserRetirement(
          options.workspaceId,
          options.worktreeId,
        );
        if (!hadCleanupMarker || identifiedDebt)
          await settleDestructiveCleanupDebt();
      }
      return { success: true, ...response };
    },
  );
}

export const WORKTREE_ARCHIVE_SOURCE_UNAVAILABLE_MESSAGE =
  "Couldn't archive or delete this worktree because its source repositories couldn't be checked. Check repository access and try again.";

export async function findWorktreeArchiveSourceRefusal(
  workspaceId: string,
  worktreeIds: readonly string[],
  kind: 'single-repo' | 'multi-repo',
): Promise<string | undefined> {
  if (worktreeIds.length === 0) return undefined;
  const list = await readWorkspaceWorktreesDetailed(workspaceId, {
    persistRemovalCleanup: false,
  });
  const available = new Set<string>();
  for (const worktreeId of worktreeIds) {
    const target = list.worktrees.find((row) => row.uuid === worktreeId);
    if (!target) {
      if (list.authority === 'unreadable' || list.authority === 'partial')
        return worktreeId;
      continue;
    }
    if (
      await isWorktreeArchiveSourceUnavailable(
        workspaceId,
        target,
        kind,
        available,
      )
    )
      return worktreeId;
  }
  return undefined;
}

export const WORKTREE_CHECKOUT_SHARED_MESSAGE =
  "Couldn't archive or delete this worktree because another worktree in this project uses the same folder. No files were removed.";

export async function findSharedWorktreeCheckout(
  workspaceId: string,
  worktreeIds: readonly string[],
): Promise<string | undefined> {
  if (worktreeIds.length === 0) return undefined;
  const rows = await readWorkspaceWorktrees(workspaceId, {
    persistRemovalCleanup: false,
  });
  for (const worktreeId of worktreeIds) {
    const target = rows.find((row) =>
      isSavedReferenceOfWorktreeRow(row, worktreeId),
    );
    const captured = {
      worktreeId: target?.uuid ?? worktreeId,
      checkoutName: worktreeCheckoutName(workspaceId, worktreeId),
    };
    if (
      anotherRowUsesCheckout(captured, rows) &&
      (await entryPresent(
        await resolveWorkspaceWorktreeDir(workspaceId, worktreeId),
      ))
    )
      return worktreeId;
  }
  return undefined;
}

async function assertWorktreeCheckoutNotShared(options: {
  workspaceId: string;
  worktreeId: string;
}): Promise<void> {
  const { workspaceId, worktreeId } = options;
  if (
    (await findSharedWorktreeCheckout(workspaceId, [worktreeId])) !== undefined
  )
    throw new WorktreeArchiveRefusedError(
      'checkout-shared',
      WORKTREE_CHECKOUT_SHARED_MESSAGE,
    );
}

export const electronDiscardTailHost = {
  setPhase(phase: 'resource-drain' | 'teardown'): void {
    setArchivePhase(phase);
  },
  markSetupCancellation(
    { workspaceId, worktreeId }: { workspaceId: string; worktreeId: string },
    createdAt: string,
  ): void {
    markWorktreeSetupCancellation({ workspaceId, worktreeId, createdAt });
  },
  failRemoval(
    { workspaceId, worktreeId }: { workspaceId: string; worktreeId: string },
    createdAt: string,
    error: unknown,
  ): never {
    return consumeSetupCancellationOnError(
      { workspaceId, worktreeId, createdAt },
      error,
    );
  },
  withRemovalVerification<R>(
    { workspaceId, worktreeId }: { workspaceId: string; worktreeId: string },
    work: () => Promise<R>,
  ): Promise<R> {
    return withLinuxWorktreeRemovalVerification(
      getWorktreeDir(workspaceId, worktreeId),
      work,
    );
  },
  cleanupPipelines: ({
    workspaceId,
    worktreeId,
  }: {
    workspaceId: string;
    worktreeId: string;
  }): ReturnType<typeof cleanupWorktreePipelines> =>
    cleanupWorktreePipelines(
      workspaceId,
      worktreeId,
      runtimeForMode('live-service'),
      {},
    ),
};

async function admitWorktreeArchiveSource(
  options: {
    workspaceId: string;
    worktreeId: string;
    expectedCreatedAt?: string;
    sourceAdmission?: 'required' | 'untouched';
    checkoutStartCommits?: ReadonlyMap<string, string>;
  },
  kind: 'single-repo' | 'multi-repo',
): Promise<(() => Promise<void>) | undefined> {
  if (
    (await findWorktreeArchiveSourceRefusal(
      options.workspaceId,
      [options.worktreeId],
      kind,
    )) !== undefined
  ) {
    throw new WorktreeArchiveRefusedError(
      'source-unavailable',
      WORKTREE_ARCHIVE_SOURCE_UNAVAILABLE_MESSAGE,
    );
  }
  if (options.sourceAdmission === 'untouched') {
    const { assertUntouchedAutomationWorktree } =
      await import('./failed-automation-worktree');
    return assertUntouchedAutomationWorktree(options, kind);
  }
  return undefined;
}

async function resumePendingRestoresBeforeWorktreeArchive(
  workspaceId: string,
  worktreeId: string,
  expectedCreatedAt?: string,
): Promise<void> {
  const destination = await findPersistedWorktree(workspaceId, worktreeId);
  if (
    !destination ||
    (expectedCreatedAt !== undefined &&
      destination.createdAt !== expectedCreatedAt)
  ) {
    return;
  }
  const { resumePendingRestoredWorktreeFinishesForArchive } =
    await import('./archived-container-restore');
  if (
    await resumePendingRestoredWorktreeFinishesForArchive(
      workspaceId,
      destination,
      expectedCreatedAt,
    )
  ) {
    throw new WorktreeArchiveRefusedError(
      'restore-finish-pending',
      "Couldn't archive or delete this worktree because its last restore is still finishing. Try again.",
    );
  }
}

export async function archiveSingleRepoWorktree(
  options: {
    w5Commit?: W5CommitOptions;
    sourceAdmission?: 'required' | 'untouched';
    checkoutStartCommits?: ReadonlyMap<string, string>;
    archiveTrigger?: ArchiveTrigger;
    workspaceId: string;
    worktreeId: string;
    expectedCreatedAt?: string;
    allowMissingRow?: boolean;
    expectedLastTouchedAt?: string;
    runAutoArchiveTeardown?: (executionId: string) => Promise<void>;
    revalidateAutoArchivePolicy?: () => Promise<{
      deleteBranch?: boolean;
    }>;
    expectedBranchName?: string;
    forceConfirmedBranches?: readonly AutoArchiveBranchPin[];
    expectedAutoArchiveBranches?: readonly AutoArchiveBranchPin[];
    resumeRecordedBranchDeletion?: boolean;
    deleteBranch?: boolean;
    remainingWorktreeOrder?: readonly string[];
    expectedRemainingWorktreeOrder?: readonly string[];
    repoPath?: string;
    observabilityMode?: 'persisted-only' | 'live-service';
    liveServices?: WorktreeArchiveLiveServices;
    retainAsArchivedContainer?: boolean;
    requireArchivedContainer?: boolean;
    lockAfterArchive?: boolean;
    assertCanRemove?: () => void;
  },
  telemetry?: ArchiveFailureTelemetryOptions,
): Promise<ArchiveWorktreeResponse> {
  return withArchiveFailureTelemetry(
    options,
    () => archiveSingleRepoWorktreeAdmitted(options),
    telemetry,
  );
}

async function assertConfirmedBranchBeforeArchive(
  expectedBranchName: string | undefined,
  checkoutPath: string,
  repoId?: string,
): Promise<void> {
  const confirmed = normalizeRequestedBranch(expectedBranchName);
  if (!confirmed) return;
  assertConfirmedBranch(
    confirmed,
    await readCheckoutBranch(checkoutPath),
    repoId,
  );
}

async function archiveSingleRepoWorktreeAdmitted(
  options: Parameters<typeof archiveSingleRepoWorktree>[0],
): Promise<ArchiveWorktreeResponse> {
  await assertWorktreeNotHeldByDaemon(options.workspaceId, options.worktreeId);
  await assertWorktreeCheckoutNotShared(options);
  await assertConfirmedBranchBeforeArchive(
    options.expectedBranchName,
    getWorkspaceWorktreeDir(options.workspaceId, options.worktreeId),
  );
  if (options.repoPath) await readSingleRepoArchiveConfig(options);
  options.assertCanRemove?.();
  return runWithWorktreeArchiveDeletionLifecycle(
    options.workspaceId,
    options.worktreeId,
    (
      onLiveSessionsDestroyed,
      onArchiveDeletionCommitted,
      prepareBrowserRetirement,
    ) =>
      withArchivedWorkspaceOperationLock(options.workspaceId, async () => {
        await resumePendingRestoresBeforeWorktreeArchive(
          options.workspaceId,
          options.worktreeId,
          options.expectedCreatedAt,
        );
        const recheckCheckouts = options.sourceAdmission
          ? await admitWorktreeArchiveSource(options, 'single-repo')
          : undefined;
        options.assertCanRemove?.();
        await prepareBrowserRetirement();
        const recovered = await finishInterruptedArchiveCleanup(
          options,
          onLiveSessionsDestroyed,
          onArchiveDeletionCommitted,
        );
        if (recovered) return recovered;
        await assertNoDestructiveRecovery(
          options.workspaceId,
          options.worktreeId,
        );
        const target = await findPersistedWorktree(
          options.workspaceId,
          options.worktreeId,
        );
        const captured = target
          ? captureWorktreeKeys(options.workspaceId, target)
          : undefined;
        await runWithCapturedWorktreeKeys(captured, () =>
          assertNoLegacyArchiveRecovery(
            options.workspaceId,
            options.worktreeId,
            { admitMissingCheckoutCapture: true },
          ),
        );
        const containerId = await archiveContainerIdForRow(
          options.workspaceId,
          options.worktreeId,
          target,
          captured,
        );
        return withDestructiveLifecycle(
          {
            operation:
              options.retainAsArchivedContainer === false
                ? 'worktree-delete'
                : 'worktree-archive',
            trigger: options.archiveTrigger ?? 'manual',
            workspaceId: options.workspaceId,
            worktreeId: options.worktreeId,
            ...(captured
              ? {
                  capturedKeys: {
                    storageKey: captured.storageKey,
                    checkoutName: captured.checkoutName,
                  },
                }
              : {}),
            createdAt: target?.createdAt ?? options.expectedCreatedAt,
            allowMissingRow: options.allowMissingRow,
            readCreatedAt: async () =>
              (
                await findPersistedWorktree(
                  options.workspaceId,
                  options.worktreeId,
                )
              )?.createdAt ?? null,
            beforeEffects: options.w5Commit?.beforeDecision,
            replay: (outcome) => destructiveArchiveOutcomeSchema.parse(outcome),
          },
          async () => {
            await protectDestructivePath(
              getWorkspaceWorktreeDir(options.workspaceId, options.worktreeId),
            );
            await protectDestructivePath(
              getWorktreeDataDir(options.workspaceId, options.worktreeId),
              true,
            );
            return archiveSingleRepoWorktreeWithoutOperationLock({
              ...options,
              containerId,
              persistedWorktree: target,
              recheckCheckouts,
              captured,
              expectedCreatedAt: options.expectedCreatedAt ?? target?.createdAt,
              onLiveSessionsDestroyed,
              onArchiveDeletionCommitted,
            });
          },
        );
      }),
    {
      deferBrowserRetirementPreparation: true,
      telemetryParent: 'inherit',
      preserveLiveTurns: options.sourceAdmission === 'untouched',
    },
  );
}

export function runWithWorktreeArchiveDeletionLifecycle<T>(
  workspaceId: string,
  worktreeId: string,
  archiveOperation: (
    onLiveSessionsDestroyed: () => void,
    onArchiveDeletionCommitted: () => void,
    prepareBrowserRetirement: () => Promise<void>,
  ) => Promise<T>,
  options: {
    deferBrowserRetirementPreparation?: boolean;
    preserveLiveTurns?: boolean;
  } & Partial<ArchiveFailureTelemetryOptions> = {},
): Promise<T> {
  const host = options.preserveLiveTurns
    ? {
        ...electronRemovalEnvelopeHost,
        withScopeDeletion: withIdleScopeDeletion,
      }
    : electronRemovalEnvelopeHost;
  return withRemovalEnvelope(
    host,
    electronLiveResourcePort,
    { workspaceId, worktreeId },
    options,
    archiveOperation,
  );
}

const withIdleScopeDeletion: W5RemovalEnvelopeHost<ElectronRemovalEnvelopeOptions>['withScopeDeletion'] =
  async ({ workspaceId, worktreeId }, work) => {
    const { getChatScopeDeletion } =
      await import('../canopy-runtime/daemon-chat-scope-queue-deletion');
    return getChatScopeDeletion().runWithScopeDeletion(
      { projectId: workspaceId, worktreeId },
      () =>
        runWithWorkspaceTargetActivityDeletion(workspaceId, worktreeId, work),
      { keepAlive: true },
    );
  };

export type ElectronRemovalEnvelopeOptions = W5RemovalEnvelopeOptions &
  Partial<ArchiveFailureTelemetryOptions>;

export const electronRemovalEnvelopeHost: W5RemovalEnvelopeHost<ElectronRemovalEnvelopeOptions> =
  {
    withFailureTelemetry: ({ workspaceId, worktreeId }, options, work) => {
      const { telemetryParent } = options;
      return withArchiveFailureTelemetry(
        { workspaceId, worktreeId },
        work,
        telemetryParent ? { telemetryParent } : undefined,
      );
    },
    withWorktreeListStorageAdmission: (work) =>
      withStorageAdmission([WORKTREE_LIST_STORAGE], work),
    async withRemovalPending({ workspaceId, worktreeId }, work) {
      const releaseRemovalPending = markWorkspaceTargetRemovalPending(
        workspaceId,
        worktreeId,
      );
      try {
        scheduleDesktopStructureChanged('structural.worktree-service');
        return await work();
      } finally {
        releaseRemovalPending();
        scheduleDesktopStructureChanged('structural.worktree-service');
        publishWorktreeLifecycleChange('worktree-removal-settled');
        trackDetachedWork(async () => {
          const { queueTrackedGitHubWorktreeSync } =
            await import('./post-archive-sync');
          queueTrackedGitHubWorktreeSync();
        });
      }
    },
    withWriterTracking: ({ workspaceId, worktreeId }, work) =>
      withLinuxWorktreeWriterTracking(
        work,
        JSON.stringify([workspaceId, worktreeId]),
      ),
    withDiagnosticScope: (work) => {
      const diagnostic: ArchiveDiagnosticContext = {
        operationId: randomUUID(),
        phase: 'admission',
      };
      return archiveDiagnosticContext.run(diagnostic, async () => {
        return runWithBrowserRetirementDeadlineScope(work);
      });
    },
    async withScopeDeletion({ workspaceId, worktreeId }, work) {
      const { getChatScopeDeletion } =
        await import('../canopy-runtime/daemon-chat-scope-queue-deletion');
      return getChatScopeDeletion().runWithScopeDeletionLifecycle(
        { projectId: workspaceId, worktreeId },
        () =>
          runWithWorkspaceTargetActivityDeletion(workspaceId, worktreeId, work),
      );
    },
    async withQueueDeletion({ workspaceId, worktreeId }, work) {
      const { beginChatQueueScopeDeletion } =
        await import('../canopy-runtime/daemon-chat-scope-queue-deletion');
      const queueDeletion = beginChatQueueScopeDeletion({
        projectId: workspaceId,
        worktreeId,
      });
      let queueDeletionCommitted = false;
      let sessionsDestroyed = false;
      const commitQueueDeletion = (): void => {
        if (queueDeletionCommitted) return;
        queueDeletion.commit();
        queueDeletionCommitted = true;
      };
      try {
        const result = await work({
          markSessionsDestroyed: () => {
            sessionsDestroyed = true;
          },
          commit: commitQueueDeletion,
        });
        commitQueueDeletion();
        return result;
      } finally {
        if (!queueDeletionCommitted) {
          queueDeletion.rollback({ sessionsDestroyed });
        }
      }
    },
    async withBrowserRetirementPrepared(
      { workspaceId, worktreeId },
      deferPreparation,
      work,
    ) {
      const {
        prepareTaskBrowserRetirement,
        settleFailedTaskBrowserRetirement,
      } = await import('../browser/browser-profile-lifecycle');
      let browserRetirement: string | null = null;
      let browserRetirementPrepared = false;
      const prepareBrowserRetirement = async (): Promise<void> => {
        if (browserRetirementPrepared) return;
        browserRetirementPrepared = true;
        try {
          browserRetirement = await withBrowserRetirementDeadline(
            () => prepareTaskBrowserRetirement(workspaceId, worktreeId),
            (operationId) =>
              settleLatePreparedBrowserRetirement(
                workspaceId,
                worktreeId,
                operationId,
              ),
          );
        } catch (error) {
          deferArchiveBrowserRetirement(error, 'prepare');
        }
      };
      try {
        if (!deferPreparation) await prepareBrowserRetirement();
        return await work(prepareBrowserRetirement);
      } catch (error) {
        if (!browserRetirementPrepared) throw error;
        if (hasBrowserRetirementDeadlineExpired()) {
          deferArchiveBrowserRetirement(
            new BrowserRetirementTimeoutError(),
            'settle',
          );
          detachedWorkCallback(() =>
            settleLatePreparedBrowserRetirement(
              workspaceId,
              worktreeId,
              browserRetirement,
            ).catch((settleError: unknown) => {
              deferArchiveBrowserRetirement(settleError, 'settle');
            }),
          )();
        } else {
          await withBrowserRetirementDeadline(() =>
            settleFailedTaskBrowserRetirement(browserRetirement),
          ).catch((settleError: unknown) => {
            deferArchiveBrowserRetirement(settleError, 'settle');
          });
        }
        throw error;
      }
    },
    withArchiveDrain: ({ workspaceId, worktreeId }, work) =>
      withWorkspaceTargetArchiveDrain(workspaceId, worktreeId, work),
  };

async function listWorkspaceTurnDiffRepoPaths(
  workspaceId: string,
  worktreeId: string,
  config: WorkspaceConfigFile,
): Promise<string[]> {
  const repoPaths = new Set<string>(config.repos.map((repo) => repo.repoPath));
  if (config.sourceRepoPath) {
    repoPaths.add(
      await resolveWorkspaceReferenceRepoPath(config.sourceRepoPath),
    );
  }

  try {
    const entries = await listUnmanagedWorktreeRepositories(
      getWorkspaceWorktreeDir(workspaceId, worktreeId),
      config.repos.map((repo) => repo.id),
    );
    for (const entry of entries) {
      if (entry.repository.kind === 'linked-worktree') {
        repoPaths.add(entry.repository.referenceRepoPath);
      }
    }
  } catch {}

  return Array.from(repoPaths);
}

async function archiveMultiRepoWorktreeWithoutOperationLock(
  options: MultiRepoArchiveOptions,
): Promise<ArchiveWorktreeResponse> {
  validateId(options.workspaceId, 'workspaceId');
  validateId(options.worktreeId, 'worktreeId');
  const row =
    options.persistedWorktree !== undefined
      ? options.persistedWorktree
      : await findPersistedWorktree(options.workspaceId, options.worktreeId);
  const { runAutoArchiveTeardown } = options;
  let deleteBranchOnArchive = false;
  const host: W5MultiRepoArchiveHostPort<ElectronMultiRepoArchiveHostTypes> = {
    ...electronMultiRepoArchiveHost,
    async prepare(options, persistedWorktree) {
      await assertRemovalAuthorized(options.assertCanRemove);
      const config = await readWorkspaceConfig(options.workspaceId);
      const referenceRepoPath = config.sourceRepoPath
        ? await resolveWorkspaceReferenceRepoPath(config.sourceRepoPath)
        : undefined;
      const runtime = runtimeForMode(
        options.observabilityMode ?? 'persisted-only',
      );
      const worktreePath = getWorkspaceWorktreeDir(
        options.workspaceId,
        options.worktreeId,
      );
      const containerId = options.containerId ?? options.worktreeId;
      deleteBranchOnArchive = (await readArchivePreferences())
        .deleteBranchOnArchive;
      const container = await prepareWorktreeArchiveContainer({
        workspaceId: options.workspaceId,
        worktreeId: options.worktreeId,
        containerId,
        workspaceType: 'multi-repo',
        worktreePath,
        persistedWorktree,
        retainAsArchivedContainer: options.retainAsArchivedContainer !== false,
        expectedAutoArchiveBranches: options.expectedAutoArchiveBranches,
        resumeRecordedBranchDeletion: options.resumeRecordedBranchDeletion,
        lockAfterArchive: options.lockAfterArchive,
        captureWorkspaceRootFiles: options.captureWorkspaceRootFiles,
        managedRepoIds: config.repos.map((repo) => repo.id),
        restoreScope: options.restoreScope,
      });
      return {
        context: { config, referenceRepoPath, runtime, worktreePath },
        ...(container
          ? {
              container: {
                handle: container,
                view: archiveContainerView(container),
              },
            }
          : {}),
      };
    },
    deleteBranchOnArchive: () => Promise.resolve(deleteBranchOnArchive),
    cancelWatcherScope: withAppAdvisorWatchers((watchers, target) =>
      watchers.cancelLocalScope(target.workspaceId, target.worktreeId),
    ),
    releaseWatcherFence: withAppAdvisorWatchers((watchers, target, options) =>
      watchers.releaseLocalScopeFence(
        target.workspaceId,
        target.worktreeId,
        options,
      ),
    ),
  };
  return archiveMultiRepoWorktreeInCore(
    {
      host,
      capture: electronArchiveCapturePort,
      steps: archiveStepsForAdmission(options),
    },
    {
      workspaceId: options.workspaceId,
      worktreeId: options.worktreeId,
      containerId: options.containerId ?? options.worktreeId,
      host: options,
      row,
      ...(runAutoArchiveTeardown
        ? { runTeardown: runAutoArchiveTeardown }
        : {}),
      expectedCreatedAt: options.expectedCreatedAt,
      expectedLastTouchedAt: options.expectedLastTouchedAt,
      revalidateAutoArchivePolicy: options.revalidateAutoArchivePolicy,
      expectedBranchName: options.expectedBranchName,
      expectedAutoArchiveBranches: options.expectedAutoArchiveBranches,
      resumeRecordedBranchDeletion: options.resumeRecordedBranchDeletion,
      deleteBranch: options.deleteBranch,
      requireArchivedContainer: options.requireArchivedContainer,
    },
  );
}

export async function archiveMultiRepoWorktree(
  options: {
    w5Commit?: W5CommitOptions;
    sourceAdmission?: 'required' | 'untouched';
    checkoutStartCommits?: ReadonlyMap<string, string>;
    archiveTrigger?: ArchiveTrigger;
    workspaceId: string;
    worktreeId: string;
    expectedCreatedAt?: string;
    allowMissingRow?: boolean;
    expectedLastTouchedAt?: string;
    runAutoArchiveTeardown?: (executionId: string) => Promise<void>;
    revalidateAutoArchivePolicy?: () => Promise<{
      deleteBranch?: boolean;
    }>;
    expectedBranchName?: string;
    forceConfirmedBranches?: readonly AutoArchiveBranchPin[];
    expectedAutoArchiveBranches?: readonly AutoArchiveBranchPin[];
    resumeRecordedBranchDeletion?: boolean;
    deleteBranch?: boolean;
    remainingWorktreeOrder?: readonly string[];
    expectedRemainingWorktreeOrder?: readonly string[];
    observabilityMode?: 'persisted-only' | 'live-service';
    liveServices?: WorktreeArchiveLiveServices;
    retainAsArchivedContainer?: boolean;
    requireArchivedContainer?: boolean;
    lockAfterArchive?: boolean;
    captureWorkspaceRootFiles?: boolean;
    restoreScope?: 'workspace-root-only';
    assertCanRemove?: () => void;
  },
  telemetry?: ArchiveFailureTelemetryOptions,
): Promise<ArchiveWorktreeResponse> {
  return withArchiveFailureTelemetry(
    options,
    () => archiveMultiRepoWorktreeAdmitted(options),
    telemetry,
  );
}

async function archiveMultiRepoWorktreeAdmitted(
  options: Parameters<typeof archiveMultiRepoWorktree>[0],
): Promise<ArchiveWorktreeResponse> {
  await assertWorktreeNotHeldByDaemon(options.workspaceId, options.worktreeId);
  await assertWorktreeCheckoutNotShared(options);
  if (options.expectedBranchName !== undefined) {
    const config = await readWorkspaceConfig(options.workspaceId).catch(
      () => null,
    );
    if (config?.sourceRepoPath)
      await assertConfirmedBranchBeforeArchive(
        options.expectedBranchName,
        getWorkspaceWorktreeRootRepoDir(
          options.workspaceId,
          options.worktreeId,
        ),
        WORKSPACE_ROOT_REPO_ID,
      );
  }
  options.assertCanRemove?.();
  return runWithWorktreeArchiveDeletionLifecycle(
    options.workspaceId,
    options.worktreeId,
    (
      onLiveSessionsDestroyed,
      onArchiveDeletionCommitted,
      prepareBrowserRetirement,
    ) =>
      withArchivedWorkspaceOperationLock(options.workspaceId, async () => {
        await resumePendingRestoresBeforeWorktreeArchive(
          options.workspaceId,
          options.worktreeId,
          options.expectedCreatedAt,
        );
        const recheckCheckouts = options.sourceAdmission
          ? await admitWorktreeArchiveSource(options, 'multi-repo')
          : undefined;
        options.assertCanRemove?.();
        await prepareBrowserRetirement();
        const recovered = await finishInterruptedArchiveCleanup(
          options,
          onLiveSessionsDestroyed,
          onArchiveDeletionCommitted,
        );
        if (recovered) return recovered;
        await assertNoDestructiveRecovery(
          options.workspaceId,
          options.worktreeId,
        );
        const target = await findPersistedWorktree(
          options.workspaceId,
          options.worktreeId,
        );
        const captured = target
          ? captureWorktreeKeys(options.workspaceId, target)
          : undefined;
        await runWithCapturedWorktreeKeys(captured, () =>
          assertNoLegacyArchiveRecovery(
            options.workspaceId,
            options.worktreeId,
            { admitMissingCheckoutCapture: true },
          ),
        );
        const containerId = await archiveContainerIdForRow(
          options.workspaceId,
          options.worktreeId,
          target,
          captured,
        );
        return withDestructiveLifecycle(
          {
            operation:
              options.retainAsArchivedContainer === false
                ? 'worktree-delete'
                : 'worktree-archive',
            trigger: options.archiveTrigger ?? 'manual',
            workspaceId: options.workspaceId,
            worktreeId: options.worktreeId,
            ...(captured
              ? {
                  capturedKeys: {
                    storageKey: captured.storageKey,
                    checkoutName: captured.checkoutName,
                  },
                }
              : {}),
            createdAt: target?.createdAt ?? options.expectedCreatedAt,
            allowMissingRow: options.allowMissingRow,
            readCreatedAt: async () =>
              (
                await findPersistedWorktree(
                  options.workspaceId,
                  options.worktreeId,
                )
              )?.createdAt ?? null,
            beforeEffects: options.w5Commit?.beforeDecision,
            replay: (outcome) => destructiveArchiveOutcomeSchema.parse(outcome),
          },
          async () => {
            await protectDestructivePath(
              getWorkspaceWorktreeDir(options.workspaceId, options.worktreeId),
            );
            await protectDestructivePath(
              getWorktreeDataDir(options.workspaceId, options.worktreeId),
              true,
            );
            return archiveMultiRepoWorktreeWithoutOperationLock({
              ...options,
              containerId,
              persistedWorktree: target,
              recheckCheckouts,
              captured,
              expectedCreatedAt: options.expectedCreatedAt ?? target?.createdAt,
              onLiveSessionsDestroyed,
              onArchiveDeletionCommitted,
            });
          },
        );
      }),
    {
      deferBrowserRetirementPreparation: true,
      telemetryParent: 'inherit',
      preserveLiveTurns: options.sourceAdmission === 'untouched',
    },
  );
}

export async function aggregateMultiRepoDiffStats(
  projectId: string,
  worktreeId: string,
  worktreePath: string,
  options?: {
    skipFetch?: boolean;
    readDiffStats?: WorktreeRepoDiffStatsReader;
  },
): Promise<MultiRepoDiffResult> {
  const readDiffStats = options?.readDiffStats ?? readDiffStatsDirectly;
  const repoEntries = await listWorkspaceWorktreeRepoEntries(
    projectId,
    worktreePath,
  );
  if (repoEntries.length === 0) {
    return {
      stats: { insertions: 0, deletions: 0 },
      baseBranch: null,
      baseBranchExistsLocally: false,
      baseBranchExistsInRemote: false,
      hasOriginRemote: false,
      hasCommitsAhead: false,
      hasUncommittedChanges: false,
      hasRemoteTrackingBranch: false,
      hasUnpushedCommits: false,
      hasUnpulledCommits: false,
      hasBranchBeenPushed: false,
      repoBranches: [],
    };
  }
  const repoEntriesWithOrigin = await settleAll(
    repoEntries.map(async (entry) => ({
      ...entry,
      hasOriginRemote: Boolean(await getRemoteUrl(entry.repoPath)),
    })),
  );
  if (!shouldSkipAutomaticFetch(options)) {
    await settleAll(
      repoEntriesWithOrigin
        .filter((entry) => entry.hasOriginRemote)
        .map((entry) =>
          fetchOrigin(entry.repoPath, {
            prune: true,
            ttlMs: AUTOMATIC_FETCH_TTL_MS,
          }),
        ),
    );
  }
  const effectiveBaseBranches = await resolveEffectiveBaseBranchesForStats({
    projectId,
    worktreeId,
    cwd: worktreePath,
    allowRemoteLookup: !shouldSkipAutomaticFetch(options),
  });

  const results = await mapWithConcurrency(
    repoEntriesWithOrigin,
    REPO_DIFF_STATS_CONCURRENCY,
    async (entry) => {
      const effectiveBaseBranch = effectiveBaseBranches[entry.repoId] ?? {
        branch: null,
        existsLocally: false,
        existsInRemote: false,
      };
      const [
        stats,
        branch,
        commitsAhead,
        uncommitted,
        remoteTracking,
        unpushed,
        unpulled,
        pushed,
      ] = await settleAll([
        readDiffStats(entry, effectiveBaseBranch.branch ?? undefined).catch(
          (error: unknown) => {
            rethrowGitReadOutage(error);
            return { insertions: 0, deletions: 0 };
          },
        ),
        getCurrentBranchDisplayName(entry.repoPath).catch(() => 'unknown'),
        hasCommitsAhead(
          entry.repoPath,
          effectiveBaseBranch.branch ?? undefined,
        ).catch(() => false),
        hasUncommittedChanges(entry.repoPath).catch(() => false),
        hasRemoteTrackingBranch(entry.repoPath).catch(() => false),
        hasUnpushedCommits(entry.repoPath).catch(() => false),
        hasUnpulledCommits(entry.repoPath).catch(() => false),
        hasBranchBeenPushedToRemote(entry.repoPath).catch(() => false),
      ]);
      return {
        repoId: entry.repoId,
        repoName: entry.repoName,
        hasOriginRemote: entry.hasOriginRemote,
        baseBranch: effectiveBaseBranch.branch,
        baseBranchExistsLocally: effectiveBaseBranch.existsLocally,
        baseBranchExistsInRemote: effectiveBaseBranch.existsInRemote,
        stats,
        branch,
        commitsAhead,
        uncommitted,
        remoteTracking,
        unpushed,
        unpulled,
        pushed,
      };
    },
  );

  let insertions = 0;
  let deletions = 0;
  let anyOriginRemote = false;
  let ahead = false;
  let anyUncommitted = false;
  let anyRemoteTracking = false;
  let anyUnpushed = false;
  let anyUnpulled = false;
  let anyPushed = false;
  const repoBranches: RepoBranchInfo[] = [];
  for (const result of results) {
    insertions += result.stats.insertions;
    deletions += result.stats.deletions;
    anyOriginRemote = anyOriginRemote || result.hasOriginRemote;
    ahead = ahead || result.commitsAhead;
    anyUncommitted = anyUncommitted || result.uncommitted;
    anyRemoteTracking = anyRemoteTracking || result.remoteTracking;
    anyUnpushed = anyUnpushed || result.unpushed;
    anyUnpulled = anyUnpulled || result.unpulled;
    anyPushed = anyPushed || result.pushed;
    repoBranches.push({
      repoId: result.repoId,
      repoName: result.repoName,
      branch: result.branch,
      baseBranch: result.baseBranch,
      hasOriginRemote: result.hasOriginRemote,
      insertions: result.stats.insertions,
      deletions: result.stats.deletions,
      commitsAhead: result.commitsAhead,
      hasUncommittedChanges: result.uncommitted,
      hasRemoteTrackingBranch: result.remoteTracking,
      hasUnpushedCommits: result.unpushed,
      hasUnpulledCommits: result.unpulled,
      hasBranchBeenPushed: result.pushed,
      baseBranchExistsLocally: result.baseBranchExistsLocally,
      baseBranchExistsInRemote: result.baseBranchExistsInRemote,
    });
  }

  const firstBaseBranch = results[0]?.baseBranch ?? null;
  const hasSharedBaseBranch =
    firstBaseBranch !== null &&
    results.every((result) => result.baseBranch === firstBaseBranch);
  const sharedBaseBranch = hasSharedBaseBranch ? firstBaseBranch : null;
  const sharedBaseBranchExistsLocally =
    sharedBaseBranch !== null &&
    results.every(
      (result) =>
        result.baseBranch === sharedBaseBranch &&
        result.baseBranchExistsLocally,
    );
  const sharedBaseBranchExistsInRemote =
    sharedBaseBranch !== null &&
    results.every(
      (result) =>
        result.baseBranch === sharedBaseBranch &&
        result.baseBranchExistsInRemote,
    );

  return {
    stats: { insertions, deletions },
    baseBranch: sharedBaseBranch,
    baseBranchExistsLocally: sharedBaseBranchExistsLocally,
    hasOriginRemote: anyOriginRemote,
    hasCommitsAhead: ahead,
    hasUncommittedChanges: anyUncommitted,
    hasRemoteTrackingBranch: anyRemoteTracking,
    hasUnpushedCommits: anyUnpushed,
    hasUnpulledCommits: anyUnpulled,
    hasBranchBeenPushed: anyPushed,
    baseBranchExistsInRemote: sharedBaseBranchExistsInRemote,
    repoBranches,
  };
}

async function computeWorktreeStats(
  workspaceId: string,
  worktreeId: string,
  options?: {
    skipFetch?: boolean;
    readDiffStats?: WorktreeRepoDiffStatsReader;
  },
  diagnostics?: { diffStatsElapsedMs?: number },
): Promise<DiffStatsBatchResponseItem> {
  const workspace = await getStatsWorkspaceById(workspaceId);
  const worktree = workspace.worktrees.find(
    (entry) => entry.uuid === worktreeId,
  );

  if (!(await isWorktreeObservationTarget(workspaceId, worktreeId)))
    return {
      projectId: workspaceId,
      worktreeId,
      insertions: 0,
      deletions: 0,
    };

  if (worktree?.setupPhase === 'git-pending') {
    return {
      projectId: workspaceId,
      worktreeId,
      insertions: 0,
      deletions: 0,
    };
  }

  const healthIssue = await validateWorktreeHealthForStats(
    workspaceId,
    worktreeId,
  );

  if (healthIssue || worktree?.healthIssue) {
    await recordWorktreeHealth({
      source: 'diff-stats',
      workspaceId,
      worktreeId,
      issue: healthIssue,
    });
  }

  const shouldShortCircuit =
    healthIssue !== null &&
    (workspace.type !== 'multi-repo' ||
      healthIssue.code === 'missing-worktree-path');
  if (shouldShortCircuit) {
    return {
      projectId: workspaceId,
      worktreeId,
      insertions: 0,
      deletions: 0,
      healthIssue,
    };
  }

  return withWorktreeGitRead<DiffStatsBatchResponseItem>(
    workspaceId,
    worktreeId,
    { projectId: workspaceId, worktreeId, insertions: 0, deletions: 0 },
    async () => {
      const worktreePath =
        workspace.type === 'multi-repo'
          ? getWorkspaceWorktreeDir(workspaceId, worktreeId)
          : getWorktreeDir(workspaceId, worktreeId);

      if (workspace.type === 'multi-repo') {
        const result = await aggregateMultiRepoDiffStats(
          workspaceId,
          worktreeId,
          worktreePath,
          options,
        ).catch((error: unknown) => {
          rethrowGitReadOutage(error);
          if (healthIssue?.code === 'unreadable') return null;
          throw error;
        });
        if (result === null)
          return {
            projectId: workspaceId,
            worktreeId,
            insertions: 0,
            deletions: 0,
            healthIssue: healthIssue ?? undefined,
          };
        const canopyHash = await getCanopyJsonHash(worktreePath).catch(
          () => null,
        );
        return {
          projectId: workspaceId,
          worktreeId,
          insertions: result.stats.insertions,
          deletions: result.stats.deletions,
          baseBranch: result.baseBranch,
          baseBranchExistsLocally: result.baseBranchExistsLocally,
          baseBranchExistsInRemote: result.baseBranchExistsInRemote,
          hasOriginRemote: result.hasOriginRemote,
          hasCommitsAhead: result.hasCommitsAhead,
          hasUncommittedChanges: result.hasUncommittedChanges,
          hasRemoteTrackingBranch: result.hasRemoteTrackingBranch,
          hasUnpushedCommits: result.hasUnpushedCommits,
          hasUnpulledCommits: result.hasUnpulledCommits,
          hasBranchBeenPushed: result.hasBranchBeenPushed,
          repoBranches: result.repoBranches,
          canopyJsonHash: canopyHash ?? undefined,
          healthIssue: healthIssue ?? undefined,
        };
      }

      const hasOriginRemote = Boolean(await getRemoteUrl(worktreePath));
      if (hasOriginRemote && !shouldSkipAutomaticFetch(options)) {
        await fetchOrigin(worktreePath, {
          prune: true,
          ttlMs: AUTOMATIC_FETCH_TTL_MS,
        });
      }
      const effectiveBaseBranch = await resolveEffectiveBaseBranchForStats({
        projectId: workspaceId,
        worktreeId,
        repoPath: worktreePath,
        allowRemoteLookup: !shouldSkipAutomaticFetch(options),
      });
      const resolved: {
        stats: DiffStats;
        branchName: string | undefined;
        commitsAhead: boolean;
        uncommitted: boolean;
        remoteTracking: boolean;
        unpushed: boolean;
        unpulled: boolean;
        pushed: boolean;
        canopyHash: string | null;
        defaultBranch: string | null;
      } = {
        stats: { insertions: 0, deletions: 0 },
        branchName: undefined,
        commitsAhead: false,
        uncommitted: false,
        remoteTracking: false,
        unpushed: false,
        unpulled: false,
        pushed: false,
        canopyHash: null,
        defaultBranch: null,
      };
      const gitStatTasks: Array<() => Promise<void>> = [
        async (): Promise<void> => {
          const diffStatsStartedAt = performance.now();
          resolved.stats = await (
            options?.readDiffStats ?? readDiffStatsDirectly
          )(
            { repoId: WORKSPACE_ROOT_REPO_ID, repoPath: worktreePath },
            effectiveBaseBranch.branch ?? undefined,
          );
          if (diagnostics) {
            diagnostics.diffStatsElapsedMs =
              elapsedMilliseconds(diffStatsStartedAt);
          }
        },
        async (): Promise<void> => {
          resolved.branchName = await getCurrentBranchDisplayName(
            worktreePath,
          ).catch(() => undefined);
        },
        async (): Promise<void> => {
          resolved.commitsAhead = await hasCommitsAhead(
            worktreePath,
            effectiveBaseBranch.branch ?? undefined,
          ).catch(() => false);
        },
        async (): Promise<void> => {
          resolved.uncommitted = await hasUncommittedChanges(
            worktreePath,
          ).catch(() => false);
        },
        async (): Promise<void> => {
          resolved.remoteTracking = await hasRemoteTrackingBranch(
            worktreePath,
          ).catch(() => false);
        },
        async (): Promise<void> => {
          resolved.unpushed = await hasUnpushedCommits(worktreePath).catch(
            () => false,
          );
        },
        async (): Promise<void> => {
          resolved.unpulled = await hasUnpulledCommits(worktreePath).catch(
            () => false,
          );
        },
        async (): Promise<void> => {
          resolved.pushed = await hasBranchBeenPushedToRemote(
            worktreePath,
          ).catch(() => false);
        },
        async (): Promise<void> => {
          resolved.canopyHash = await getCanopyJsonHash(worktreePath).catch(
            () => null,
          );
        },
        async (): Promise<void> => {
          resolved.defaultBranch = worktree?.trackedBaseBranch
            ? await resolveRepoDefaultBranch(worktreePath, {
                allowRemoteLookup: !shouldSkipAutomaticFetch(options),
              })
            : effectiveBaseBranch.branch;
        },
      ];
      await mapWithConcurrency(
        gitStatTasks,
        WORKTREE_STATS_GIT_CONCURRENCY,
        (task) => task(),
      );
      return {
        projectId: workspaceId,
        worktreeId,
        insertions: resolved.stats.insertions,
        deletions: resolved.stats.deletions,
        hasOriginRemote,
        hasCommitsAhead: resolved.commitsAhead,
        hasUncommittedChanges: resolved.uncommitted,
        hasRemoteTrackingBranch: resolved.remoteTracking,
        hasUnpushedCommits: resolved.unpushed,
        hasUnpulledCommits: resolved.unpulled,
        hasBranchBeenPushed: resolved.pushed,
        branchName: resolved.branchName,
        baseBranch: effectiveBaseBranch.branch,
        baseBranchExistsLocally: effectiveBaseBranch.existsLocally,
        baseBranchExistsInRemote: effectiveBaseBranch.existsInRemote,
        defaultBranch: resolved.defaultBranch,
        canopyJsonHash: resolved.canopyHash ?? undefined,
      };
    },
  );
}

async function joinWorktreeStatsComputation(
  workspaceId: string,
  worktreeId: string,
  mode: 'fresh-local' | 'fresh-remote',
  context: GitRequestContext,
  inputIdentity: string,
  readDiffStats: WorktreeRepoDiffStatsReader | undefined,
): Promise<DiffStatsBatchResponseItem> {
  const identityKey = worktreeStatsIdentityKey(workspaceId, worktreeId);
  const generation = getWorktreeStatsGeneration(identityKey);
  const inFlightKey = worktreeStatsInFlightKey(
    identityKey,
    generation,
    mode,
    inputIdentity,
    readDiffStats,
  );
  const existing = worktreeStatsInFlight.get(inFlightKey);
  if (existing) {
    return existing;
  }

  const computation = runWithGitRequestContext(context, async () => {
    const startedAt = performance.now();
    const diagnostics: { diffStatsElapsedMs?: number } = {};
    const result = await computeWorktreeStats(
      workspaceId,
      worktreeId,
      { skipFetch: mode === 'fresh-local', readDiffStats },
      diagnostics,
    );
    const elapsedMs = elapsedMilliseconds(startedAt);
    if (elapsedMs > 250) {
      recordWorktreeStatsTiming({
        workspaceId,
        worktreeId,
        elapsedMs,
        diffStatsElapsedMs: diagnostics.diffStatsElapsedMs,
        skipFetch: mode === 'fresh-local',
        mode: 'full',
      });
    }
    return result;
  });
  worktreeStatsInFlight.set(inFlightKey, computation);
  try {
    return await computation;
  } finally {
    if (worktreeStatsInFlight.get(inFlightKey) === computation) {
      worktreeStatsInFlight.delete(inFlightKey);
    }
  }
}

export async function getWorktreeStats(
  workspaceId: string,
  worktreeId: string,
  options?: WorktreeStatsOptions,
): Promise<DiffStatsBatchResponseItem> {
  const context: GitRequestContext = {
    source: options?.source ?? 'user-explicit',
    requestId: randomUUID(),
  };
  const identityKey = worktreeStatsIdentityKey(workspaceId, worktreeId);
  let generation = getWorktreeStatsGeneration(identityKey);
  let inputIdentity = await resolveWorktreeStatsInputIdentity(
    workspaceId,
    worktreeId,
  );
  while (generation !== getWorktreeStatsGeneration(identityKey)) {
    generation = getWorktreeStatsGeneration(identityKey);
    inputIdentity = await resolveWorktreeStatsInputIdentity(
      workspaceId,
      worktreeId,
    );
  }

  return joinWorktreeStatsComputation(
    workspaceId,
    worktreeId,
    options?.skipFetch === true ? 'fresh-local' : 'fresh-remote',
    context,
    inputIdentity,
    options?.readDiffStats,
  );
}

export async function getWorktreeDiffStatsOnly(
  workspaceId: string,
  worktreeId: string,
  readDiffStats: WorktreeRepoDiffStatsReader = readDiffStatsDirectly,
): Promise<DiffStats> {
  return getAvailableWorktreeDiffStatsOnly(
    workspaceId,
    worktreeId,
    readDiffStats,
  );
}

async function getAvailableWorktreeDiffStatsOnly(
  workspaceId: string,
  worktreeId: string,
  readDiffStats: WorktreeRepoDiffStatsReader = readDiffStatsDirectly,
): Promise<DiffStats> {
  const startedAt = performance.now();
  let outcome: 'success' | 'failure' = 'failure';
  try {
    const workspace = await getWorkspaceById(workspaceId);
    const worktree = workspace.worktrees.find(
      (entry) => entry.uuid === worktreeId,
    );
    if (
      !worktree ||
      !(await isWorktreeReadAvailable(workspaceId, worktreeId))
    ) {
      throw new Error(
        `Worktree ${worktree ? worktreeNameOf(worktree) : worktreeId} is not ready`,
      );
    }

    const resolveLocalBase = async (
      repoPath: string,
      repoId?: string,
    ): Promise<string | undefined> => {
      const effective = await resolveEffectiveBaseBranchForRepo({
        projectId: workspaceId,
        worktreeId,
        repoId,
        repoPath,
        allowRemoteLookup: false,
      });
      return effective.branch ?? undefined;
    };

    let stats: DiffStats;
    if (workspace.type === 'single-repo') {
      const repoPath = getWorktreeDir(workspaceId, worktreeId);
      const baseBranch =
        worktree.trackedBaseBranch ?? (await resolveLocalBase(repoPath));
      stats = await readDiffStats(
        { repoId: WORKSPACE_ROOT_REPO_ID, repoPath },
        baseBranch,
      );
    } else {
      const repositories = await listWorkspaceWorktreeRepoEntries(
        workspaceId,
        getWorkspaceWorktreeRootRepoDir(workspaceId, worktreeId),
      );
      if (repositories.length === 0) {
        throw new Error(
          `Worktree ${worktreeNameOf(worktree)} has no ready repositories`,
        );
      }
      const results = await mapWithConcurrency(
        repositories,
        REPO_DIFF_STATS_CONCURRENCY,
        async (repository): Promise<DiffStats | null> => {
          const baseBranch =
            worktree.trackedRepoBaseBranches?.[repository.repoId] ??
            (await resolveLocalBase(repository.repoPath, repository.repoId));
          return readDiffStats(repository, baseBranch).catch(
            (error: unknown) => {
              rethrowGitReadOutage(error);
              return null;
            },
          );
        },
      );
      const successful = results.filter(
        (result): result is DiffStats => result !== null,
      );
      if (successful.length === 0) {
        throw new Error(
          `Worktree ${worktreeNameOf(worktree)} repositories are unavailable`,
        );
      }
      stats = successful.reduce(
        (total, result): DiffStats => ({
          insertions: total.insertions + result.insertions,
          deletions: total.deletions + result.deletions,
        }),
        { insertions: 0, deletions: 0 },
      );
    }

    outcome = 'success';
    return stats;
  } finally {
    const elapsedMs = elapsedMilliseconds(startedAt);
    recordWorktreeStatsTiming({
      workspaceId,
      worktreeId,
      elapsedMs,
      diffStatsElapsedMs: elapsedMs,
      mode: 'diff_only',
      outcome,
    });
  }
}

export async function getWorktreeCliRecord(
  workspaceId: string,
  worktreeId: string,
): Promise<WorktreeCliRecord> {
  const workspace = await getWorkspaceById(workspaceId);
  const worktree = workspace.worktrees.find(
    (entry) => entry.uuid === worktreeId,
  );
  if (!worktree) {
    throw new Error(`Worktree ${worktreeId} not found`);
  }

  const path =
    workspace.type === 'multi-repo'
      ? getWorkspaceWorktreeDir(workspaceId, worktreeId)
      : getWorktreeDir(workspaceId, worktreeId);

  return {
    workspaceId,
    workspaceName: workspace.name,
    workspaceType: workspace.type,
    id: worktree.uuid,
    uuid: worktree.uuid,
    displayName: worktree.displayName,
    ...(worktree.storageKey === undefined
      ? {}
      : { storageKey: worktree.storageKey }),
    branchName: worktree.branchName,
    createdAt: worktree.createdAt,
    path,
    status: worktree.status,
    branchPromptSent: worktree.branchPromptSent,
    trackedBaseBranch: worktree.trackedBaseBranch,
    trackedRepoBaseBranches: worktree.trackedRepoBaseBranches,
    seenPipelineExecutionIds: worktree.seenPipelineExecutionIds,
    lastKnownPrStatus: worktree.lastKnownPrStatus,
    pausedHookKeys: worktree.pausedHookKeys,
    stats: await getWorktreeStats(workspaceId, worktreeId, { source: 'cli' }),
  };
}
