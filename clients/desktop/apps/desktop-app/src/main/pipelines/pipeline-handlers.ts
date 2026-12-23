import { withWorkflowInstallAuthor } from './workflow-install-provenance';
import type { ShareRemoteMetadata } from '@canopy/protocol/sharing';
import { withPipelineListMakers } from './workflow-provenance-reads';
import { resolveReplayLocation } from '@canopy/execution-engine/node/pipelines/executor/replay-location';
import { assertOrganizationPipelineAllowed } from '../organization-capabilities/pipeline-gate';
import type { PipelineReadPort } from '@canopy/desktop-shared/lib/automation-share/port';
import type { PipelineRunLocationRequest } from '@canopy/desktop-shared/types/pipeline-cloud-runs';
import { buildPipelineSecretBindings } from '../execution-secrets/bindings';
import {
  PIPELINE_REVISION_CHANGED_MESSAGE,
  pipelineDocumentRevision,
  readPipelineFileWithRevision,
} from './pipeline-file-revision';
import {
  executionSecretUnavailableError,
  type RedeemedExecutionSecrets,
} from '@canopy/core-runtime/node/execution-secrets';
import type { ShareFailure } from '@canopy/protocol/sharing';
import { runClassifiedShare } from '../sharing/share-operation-result';
import { sharedDetailToPipelineData } from '@canopy/desktop-shared/lib/automation-share/pipeline-document';
import { workflowScheduleDiscardSnapshot } from '@canopy/desktop-shared/lib/stored-automation-activity';
import {
  cachedCloudRecord,
  projectCloudScheduleStub,
} from '../automations/cloud-schedules';
import { isDeepStrictEqual } from 'node:util';
import { pipelineSpeedError } from './codex-speed';
import {
  pipelineContextResources,
  backgroundExecutionDeniedMessage,
  backgroundExecutionRetryMessage,
} from '@canopy/desktop-shared/node/background-execution-context';
import {
  accountMayRunIn,
  authorizeBackgroundExecution,
  backgroundExecutionContextEnabled,
  captureBackgroundExecutionContext,
} from '../services/background-execution-context';
import {
  authorizeProjectPipelineRequest,
  assertStoredPipelineContext,
  readStoredPipelineContext,
  filterStoredPipelineContexts,
  filterProjectPipelineContexts,
} from './pipeline-install-context';
import { parseWorkspaceContext } from '@canopy/protocol/workspace-context';
import {
  authorBotModeOrigins,
  BOT_MODE_ORIGINS_FLOOR,
  unionStoredBotModeOrigins,
  type StoredBotModeOrigins,
} from '@canopy/protocol/bots/bot-mode-origins';
import type { ResourceContextInput } from '@canopy/execution-engine/lib/resource-context-policy';
import {
  assertPipelineContext,
  assertPipelineContextSnapshot,
  pipelineContextSnapshot,
  pipelineResourceContextEnabled,
} from './resource-lanes';
import { authorizePipelineReplay } from './pipeline-replay-authorization';
import {
  startManagedCuratedPipelineSync,
  stopManagedCuratedPipelineSync,
} from './curated-pipeline-catalog';
import { registerCuratedPipelineHandlers } from './curated-pipeline-handlers';
import { randomUUID } from 'node:crypto';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { isOwnerConnectionLate } from '@canopy/core-runtime/node/operations/remote';
import { LocalSandboxStateError } from '@canopy/core-platform/local-sandbox/store';
import {
  pipelineSandboxErrorCodeFromWorker,
  type PipelineSandboxErrorCode,
  type CorePipelineAdvisorSnapshot,
} from '@canopy/protocol/canopy-core';
import {
  access,
  mkdir,
  readFile,
  realpath,
  rmdir,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import * as path from 'node:path';
import { app, BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import {
  CANOPY_CLOUD_DISPLAY_NAME,
  CANOPY_CLOUD_SERVER_ID,
} from '@canopy/desktop-shared/constants/canopy-cloud';
import {
  CanopyCloudClientError,
  isTransientCanopyCloudFailure,
  withDialogReadBound,
} from '../canopy-cloud/client';
import { PIPELINE_CHANNELS } from '@canopy/desktop-shared/constants/ipc-channels';
import { registerIpcHandler } from '../ipc/register';
import { resolveRemoteBridgeSender } from '../remote-control/host/bridge-window';
import { isDaemonPipelineExecutionHandle } from './daemon-pipeline-execution';
import {
  PIPELINE_DAEMON_UNAVAILABLE_CODE,
  withDaemonPipelineRoute,
  type DaemonPipelineRouteContext,
} from './daemon-pipeline-route-context';
import { isPathInside } from '../lib/path-safety';
import { isWorkEntryWorkspace } from '../lib/workspace-registry';
import { isCustomBotProject } from '@canopy/protocol/chat-targets';
import { withWorkspaceTargetRuntimeStartReservation } from '../lib/workspace-target-exclusion';
import { worktreeIdForSavedReference } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import { sendToAllWindows } from '../lib/window-send';
import {
  logMainProcessError,
  logMainProcessWarn,
} from '../lib/main-process-logging';
import { isUsageInitiationSource } from '@canopy/desktop-shared/lib/turn-utils';
import * as service from './pipeline-service';
import { saveDraftEditorPipeline } from './pipeline-draft-save';
import { getStoredPipelineIndexEntry } from '@canopy/execution-engine/pipelines/store-read';
import {
  createSharedPipeline,
  deleteSharedPipeline,
  getSharedPipeline,
  getSharedPipelineForExecutionContext,
  listSharedOrganizations,
  listSharedPipelines,
  updateSharedPipeline,
  publishPipelinePublicShare,
  revokePipelinePublicShare,
  listSharedTeams,
} from './canopy-server-client';
import { getProjectPipelinesDirCandidates } from './config-paths';
import type { PreferencesData } from '@canopy/desktop-shared/types';
import type {
  RemoteControlPipelineExecutionListResult,
  RemoteControlPipelineListResult,
  RemoteControlPipelineGetResult,
  RemoteControlPipelineRun,
} from '@canopy/protocol/remote-control/shell';
import type {
  ApprovePipelineForSchedulesRequest,
  ApprovePipelineForSchedulesResult,
  ListPipelineCapabilityRefsRequest,
  ListPipelineCapabilityRefsResponse,
  ListSharedOrganizationsRequest,
  ListSharedOrganizationsResponse,
  ListSharedPipelinesRequest,
  ListSharedPipelinesResponse,
  ListSharedTeamsRequest,
  ListSharedTeamsResponse,
  LoadModelAliasPreferencesRequest,
  LoadModelAliasPreferencesResponse,
  Pipeline,
  PipelineCapabilityRefsEntry,
  PipelineCapabilitySummary,
  PipelineData,
  PipelineInfo,
  IPCResult,
  IPCResultWithOutcome,
  PipelineExecutionStartResult,
  PipelineAdvisorSnapshot,
  PipelineLookupRequest,
  PipelinePackageAnalyzeRequest,
  PipelinePackageCancelAnalysisRequest,
  PipelinePackageCreateSharedRequest,
  PipelinePackageInstallRequest,
  PipelinePackageInstallResult,
  PipelinePackageReadinessRequest,
  PipelinePackageReadiness,
  PipelinePackageInstallRecordV1,
  PipelineSaveInput,
  ProjectPipelineRequest,
  ResolvePluginCollectionsRequest,
  ResolvePluginCollectionsResponse,
  RetryMatrixJobRequest,
  CancelMatrixVariantRequest,
  SaveModelAliasPreferencesRequest,
  SaveModelAliasPreferencesResponse,
  SavePluginCollectionPreferencesRequest,
  SavePluginCollectionPreferencesResponse,
  SharedPipelineDeleteRequest,
  SharedPipelineDetail,
  SharedPipelineGetRequest,
  SharedPipelinePublicShareInfo,
  SharedPipelineRequest,
  SharedPipelineSaveImpact,
  SharedPipelineSummary,
  SharedPipelineWriteRequest,
  StoredPipelineLookupRequest,
  PipelineExecutionInitiator,
} from '@canopy/execution-engine/types/pipeline';
import type { UsageInitiationSource } from '@canopy/desktop-shared/types';
import {
  encodeMatrixIpcErrorMessage,
  getTriggerTypes,
} from '@canopy/execution-engine/types/pipeline';
import { withPipelineScheduleGuard } from './pipeline-schedule-guard';
import {
  INTERRUPTED_DRAFT_SAVE_MESSAGE,
  readPendingWorkflowDraftReconciliation,
} from '../pipeline-editor/workflow-draft-reconciliation';
import {
  isSameWorkspaceContext,
  selectedWorkflowOwnerNow,
  selectedWorkflowSelectionRevisionNow,
} from '../pipeline-editor/workflow-scope-access';
import { isPersonApprovedUserPipeline } from './pipeline-person-approval';
import type { ScheduledActivity } from '@canopy/desktop-shared/types';
import { isRecord } from '../lib/type-guards';
import { runAgentAuthor } from '../lib/workflow-assistant-authorship';
import {
  isSourcelessProjectSchedule,
  saveChangesScheduleTriggers,
  scheduleSaveRefusal,
  type ScheduleSaveRefusal,
} from '../automations/schedule-save-check';
import { scheduleRunEvent } from '@canopy/desktop-shared/lib/schedule-run-event';
import { pipelineGroupsBotEntries } from '@canopy/desktop-shared/lib/schedule-bot-group';
import {
  SCHEDULE_DISPATCH_REQUIRED_MESSAGE,
  SCHEDULE_LIVE_SHARE_WORKFLOW_MESSAGE,
  SCHEDULE_PROJECT_WORKFLOW_MESSAGE,
  SCHEDULE_TRIGGER_REQUIRED_MESSAGE,
  SCHEDULE_AUTOMATION_PACKAGE_WORKFLOW_MESSAGE,
  SCHEDULE_UNAPPROVED_WORKFLOW_MESSAGE,
  SCHEDULED_WORKFLOW_REFUSAL_CODE,
  ScheduledWorkflowRefusal,
} from '../automations/scheduled-workflow-refusal';
import { parsePipelineText } from '@canopy/execution-engine/pipelines/parse-pipeline';
import { buildSharedPipelineId } from '@canopy/desktop-shared/pipelines/shared-pipeline-id';
import {
  normalizePipeline,
  validatePipelineRuntimeIdentifier,
} from '@canopy/execution-engine/pipelines/normalize-pipeline';
import { getDefaultShellTypeForCurrentProcess } from '@canopy/execution-engine/node/pipelines/default-shell';
import { listBuiltinActions, resolveAction } from './action-resolver';
import {
  beginExecutionPause,
  createPipelineExecutionId,
  getGlobalExecutionWorkspaceDir,
  getStepLogFilePath,
  isKnownOrphanedExecution,
  isPathInsideExecutionsDir,
  isTopLevelGlobalRun,
  listExecutionSummaries,
  loadExecutionState,
  prepareMatrixJobRetryState,
  prepareMatrixVariantCancellation,
  MatrixExecutorInactiveError,
  saveExecutionState,
  setExecutionHidden,
  type ExecutePipelineRequestOptions,
  type ExecutionHandle,
  type ExecutionEvent,
  type ExecutionOptions,
  type ExecutionRuntime,
  type ExecutionState,
  type SharedPipelineExecutionSource,
  type StepLogLocator,
  type StepLogReadOptions,
} from '@canopy/execution-engine/node/pipelines/executor';
import {
  getStepLogGeneration,
  readStepLogFile,
} from '@canopy/execution-engine/node/pipelines/executor/step-log-positions';
import { relativeToExecutionsDir } from '@canopy/execution-engine/node/pipelines/executor/execution-state';
import {
  CORE_PIPELINE_WORKTREE_EXECUTION_LIST_DEFAULT_LIMIT,
  CORE_PIPELINE_WORKTREE_EXECUTION_LIST_MAX_LIMIT,
} from '@canopy/protocol/canopy-core';
import {
  getPipelineAdvisorInDaemon,
  listPipelineAdvisorsInDaemon,
  getPipelineExecutionInDaemon,
  getWorktreePipelineInDaemon,
  listPipelineExecutionSummariesInDaemon,
  readPipelineReportFileInDaemon,
  readPipelineStepLogInDaemon,
  setPipelineExecutionHiddenInDaemon,
  reconcilePendingPipelineExecutionVisibilityInDaemon,
  withPipelineExecutionVisibilityWrite,
} from '../lib/daemon-pipeline-execution-route';
import {
  getWorktreePipelineExecutionThroughCore,
  listWorktreePipelineExecutionsThroughCore,
  listWorktreePipelinesThroughCore,
} from '../canopy-runtime/pipeline-worktree-reads-dispatch';
import { createElectronExecutionRuntime } from './execution-runtime';
import {
  discoverProjectPipelines,
  getCreatedAt,
  getProjectPipelineId,
  loadProjectPipelineWithinBounds,
} from './project-pipeline-discovery';
import { readPreferencesFile } from '../lib/preferences-store';
import { resolveWorktreeCwd } from '../lib/resolve-worktree';
import {
  validateId,
  validatePipelineDefinitionLocator,
} from '../lib/validation';
import { enqueueKnownPrFastRefresh } from '../lib/github-poller';
import { buildPipelinePreferenceEnv } from './preference-env';
import { getObservabilityService } from '../observability';
import { createDesktopPipelineObservabilityFeed } from '../observability/ingest';
import { readTrackedPlanData } from '../services/plans-service';
import { approvePlanForPipelineRun } from '../canopy-runtime/plan-host-writers';
import { CURSOR_PLAN_EXECUTION_UNAVAILABLE } from '@canopy/desktop-shared/plan-review';
import { isCursorPlanExecutionUnavailable } from '@canopy/app-core/client';
import {
  assertNotSplitLocked,
  holdSplitStartsForWorkflowControl,
} from '../services/split-lock-service';
import { buildPipelineBaseBranchEnv } from './worktree-base-branch-env';
import { readEnvironmentConfig } from '../lib/user-environment-store';
import { resolveEnvironmentForRuntime } from '@canopy/desktop-shared/lib/user-environment';
import {
  loadPipelinePluginCollectionPreferences,
  normalizePipelinePluginCollectionPreferences,
} from '@canopy/execution-engine/node/pipelines/plugin-collection-store';
import {
  pipelineMarkerRefusalMessage,
  readPipelineLocalMetadata,
  recordUserPipelineOwner,
  clearUserPipelinePersonAuthored,
  personTakeoverHolds,
} from './pipeline-local-metadata-store';
import {
  approvePipelineForSchedules,
  stampPersonApproval,
  stampPersonAuthored,
} from './pipeline-person-approval';
import { nativeGrantContentHash } from '../automations/chat-automation-native-grant';
import {
  agentRequestedEditorSavePending,
  endAgentRequestedEditorSave,
} from './agent-editor-save';
import {
  assertWorkflowRunNotHeldNow,
  hasRollbackDisabledForPipeline,
  isPipelineHeldFailClosed,
  isRollbackDisabledActive,
  whenRollbackDisabledLoaded,
  SCHEDULE_FAIL_CLOSED_RUN_MESSAGE,
} from '../automations/schedule-fail-closed-hold';
import {
  WORKFLOW_DUPLICATE_FAILED,
  copyWorkflowNameToSchedules,
  copyWorkflowPageFacts,
  scheduledUserPipelineId,
  storedReviewHoldRefusal,
  withWorkflowPageInfo,
  workflowPageDuplicateRefusal,
  workflowPageInfo,
} from '../automations/workflow-schedules';
import {
  bindUnownedUserPipeline,
  getUserPipelineOwner,
  isLocalUserPipeline,
  PipelineNowOwnedError,
  readUserPipelineLocalRunOwner,
  resolveExecutionOwnerContext,
  selectedOwnerContext,
  validatePipelineOwnerTargetsOnSave,
} from './pipeline-owner-policy';
import {
  isPersonStart,
  localUserPipelineIdForRequest,
  preflightGlobalStart,
} from './pipeline-global-start';
import { resolvePipelinePluginCollections } from './plugin-collection-resolver';
import {
  buildPipelineDefaultDisplay,
  collectPipelineCapabilityRefs,
} from '@canopy/execution-engine/pipelines/plugin-collections';
import {
  loadShareablePluginCatalog,
  matchShareablePluginRef,
} from '../plugins/shareable-plugin-resolution';
import {
  getActiveExecutionHandle,
  hasActiveExecution,
  isExecutionReservedBy,
  releaseExecutionReservation,
  reserveExecution,
  trackExecution,
  tryReserveExecution,
} from './pipeline-execution-registry';
import {
  getResourceMonitorService,
  ResourceGuardError,
} from '../resource-monitor';
import { getPipelineAdvisorService } from './pipeline-advisor';
import {
  followPipelineAdvisorInDaemon,
  runPipelineAdvisorThroughDaemon,
} from './daemon-pipeline-advisor-route';
import { withPipelineCrudTelemetry } from './instrumentation';
import { getAppAdvisorWatcherService } from '../app-advisor/watchers';
import {
  noteAutomationPipelineEvent,
  settleAutomationPipelineRun,
} from '../automations/pipeline-run-chat-sends';
import { getCachedClaudeAuthStatusObserved } from '../auth/provider-auth-state';
import { resumePipelineExecutionFromMain } from './pipeline-resume-service';
import {
  getEffectiveClaudeWorkerModePreferences,
  isClaudePipelineWorkerTurnedOff,
} from '../lib/claude-tui-workers';
import { guardStoredBotPath } from '../bots/bot-entry-guard';
import { startedWorkBotModeOrigins } from '../bots/bot-mode-origins';
import { recordPipelineUsageEvent } from './pipeline-usage-events';
import {
  notePipelineExecutionEvent,
  withPipelineTransientRetryState,
} from './transient-error-retry-scheduler';
import { broadcastPipelineExecutionEvent } from './pipeline-execution-event-broadcaster';
import {
  admitCuratedRunDefinition,
  admitStoredRunDefinition,
} from './run-definition-admission';
import {
  PIPELINE_DEFINITION_REMOVED_MESSAGE,
  pipelineDefinitionRecoveryRefusal,
  type PipelineDefinitionRecoveryRefusal,
} from './pipeline-install-intents';
import {
  isRemovedSavedDefinition,
  isRunOfRemovedSavedDefinition,
} from './removed-definitions';
import {
  setPipelineExecutionFanOut,
  settlePipelineExecutionEvent,
  type PipelineControlSettlement,
  type PipelineExecutionFanOut,
  pipelineExecutorControls,
  readStoredPipelineExecution,
} from './pipeline-worker-host';
import type { PipelineControlRequest } from '@canopy/core-runtime/node/pipeline';
import {
  cancelPipelineThroughLocalWorker,
  controlPipelineThroughLocalWorker,
  followExecutionHandle,
  startPipelineThroughLocalWorker,
} from './pipeline-worker-dispatch';
import {
  isSharedPipelineLocalId,
  PERSON_WORKFLOW_ACTOR,
  type WorkflowHistoryView,
  type WorkflowProvenanceAuthor,
  type WorkflowProvenanceLog,
  type WorkflowProvenanceVia,
} from '@canopy/protocol/pipelines';
import {
  deleteUserPipeline,
  duplicatePipelineDefinition,
  importRemotePipeline,
  listDesktopPipelines,
  PIPELINE_DEFINITION_DESKTOP_CALLER,
  pipelineWriteErrorMessage,
  readDesktopPipeline,
  saveUserPipeline,
  setPipelineDefinitionRemoteLink,
} from '../canopy-runtime/pipeline-definition-dispatch';
import {
  analyzePackageRequest,
  cancelPackageAnalysis,
  getPackageReadiness,
  createPackagedSharedPipeline,
  installPublicPackageShare,
  resolveInstalledPipelinePackageForExecution,
  downloadSharedPipelinePackageForExecution,
  assertSharedPipelineMatchesAutomationInstallPin,
  SharedPipelinePinMismatchError,
  updateSharedPipelinePreservingPackage,
} from './pipeline-package-service';
import { listPipelinePackageInstallsInDaemon } from '../lib/daemon-pipeline-package-route';
import {
  loadPipelineModelAliasesInDaemon,
  savePipelineModelAliasesInDaemon,
  savePipelinePluginCollectionsInDaemon,
} from '../lib/daemon-pipeline-preferences-route';
import { getSharedPipelineSaveImpact } from './shared-pipeline-save-impact';
import {
  resolvePipelineAssetExecutionOptions,
  type PipelineAssetIdentity,
} from './pipeline-asset-resolution';

export { getSharedPipelineSaveImpact } from './shared-pipeline-save-impact';

export { cancelAllActivePipelineExecutions } from './pipeline-execution-registry';

type ResumePipelineOptions = Partial<
  Pick<
    ExecutionOptions,
    | 'cwd'
    | 'env'
    | 'inputs'
    | 'repoPath'
    | 'inputAnswers'
    | 'pauseResponses'
    | 'statusReasonIds'
  >
>;

// A share's link writes (CAN-7524).
const LINK_NOT_SAVED = 'Failed to store workflow share link.';

/** A link write's answer, as the share handlers get it. */
interface ShareLinkResult {
  readonly success: boolean;
  readonly error?: string;
}

/** The link an existing share's change must still be allowed to record. */
interface ShareLinkCheck {
  /** The stored user definition the share's link is on, if any. */
  readonly definitionId?: string;
  /** The share being changed. */
  readonly remoteId: string;
  /** The definition's link as stored now. */
  readonly currentLink: (
    definitionId: string,
  ) => ShareRemoteMetadata | undefined;
  /** Records a link on the definition through the daemon's check. */
  readonly setLink: (
    definitionId: string,
    remote: ShareRemoteMetadata,
  ) => Promise<ShareLinkResult>;
}

/**
 * Changes an existing share only once its link would still be recorded
 * (CAN-7524): the definition's current link is recorded again,
 * which changes nothing but passes the same daemon check as the new link,
 * so a refused link never changes the share in the cloud.
 */
async function changeShareAfterLinkCheck<Result>(
  check: ShareLinkCheck,
  change: () => Promise<Result>,
): Promise<Result> {
  const { definitionId } = check;
  if (definitionId !== undefined) {
    const current = check.currentLink(definitionId);
    if (current?.remoteId === check.remoteId) {
      const checked = await check.setLink(definitionId, current);
      if (!checked.success) throw new Error(checked.error ?? LINK_NOT_SAVED);
    }
  }
  return change();
}

/**
 * Deletes a new share whose link was refused, so none is left in the cloud
 * without it (CAN-7524). A delete that fails is named with the share's id
 * and the link's refusal, never in its place.
 */
async function discardUnlinkedShare(
  remoteId: string,
  linkError: string | undefined,
  deleteShare: (remoteId: string) => Promise<unknown>,
): Promise<void> {
  try {
    await deleteShare(remoteId);
  } catch (error) {
    throw new Error(
      `${linkError ?? LINK_NOT_SAVED} The new share ${remoteId} could not be removed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

const activeRerunSources = new Set<string>();
const activeMatrixRetryJobs = new Set<string>();

async function shouldUsePipelineAgentTerminalMode(
  preferredMode: 'canopy' | 'terminal',
): Promise<boolean> {
  if (preferredMode !== 'terminal') {
    return false;
  }
  const authStatus = await getCachedClaudeAuthStatusObserved(
    'pipeline-terminal-mode',
    { forceRefresh: true },
  );
  return authStatus.authenticated;
}

function getEffectivePipelinesMode(
  preferences: Pick<
    PreferencesData,
    'canopyBackgroundProcessesMode' | 'pipelinesMode'
  >,
): 'canopy' | 'terminal' {
  return getEffectiveClaudeWorkerModePreferences(preferences).pipelinesMode;
}

async function resolvePipelineRuntimeEnv(workspaceId?: string): Promise<{
  env: Record<string, string>;
}> {
  try {
    const { data } = await readEnvironmentConfig();
    const resolved = resolveEnvironmentForRuntime(data, {
      runtime: 'pipeline',
      ...(workspaceId ? { workspaceId } : {}),
    });
    return {
      env: resolved.publicApplied,
    };
  } catch {
    // Refuse like the secret bindings do instead of running without the
    // user's environment.
    throw executionSecretUnavailableError();
  }
}

function projectAdvisorSnapshot(
  { startedAtFromState, ...snapshot }: CorePipelineAdvisorSnapshot,
  executionsDir: string,
): PipelineAdvisorSnapshot {
  const { executionId } = snapshot;
  validateId(executionId, 'executionId');
  // Explicit advisor timestamps win. For legacy snapshots the active handle
  // still takes precedence over the daemon's persisted state.
  const activeStart =
    !snapshot.pipelineStartedAt || startedAtFromState
      ? getActiveExecutionHandle(executionId)?.getState().started_at
      : undefined;
  return {
    ...snapshot,
    ...(activeStart && { pipelineStartedAt: activeStart }),
    executionDataDir: path.join(executionsDir, executionId),
    stateFilePath: path.join(executionsDir, `${executionId}.json`),
  };
}

function createMonitoredElectronExecutionRuntime(
  getWindow?: () => BrowserWindow | null,
): ExecutionOptions['runtime'] {
  const runtime = createElectronExecutionRuntime(getWindow);
  runtime.resourceMonitor = getResourceMonitorService();
  return runtime;
}

function trackExecutionWithAdvisor(
  handle: ExecutionHandle,
  runtime: ExecutionRuntime,
  getWindow: () => BrowserWindow | null,
  onSettled?: () => void,
  reservationId: string = handle.id,
): void {
  if (isDaemonPipelineExecutionHandle(handle)) {
    // A daemon run is mirrored, not tracked: quitting the app never pauses
    // it, and it settles through its own events (CAN-5086 D12).
    releaseExecutionReservation(reservationId);
    followExecutionHandle(handle);
    getPipelineAdvisorService().watchExecution({ handle, runtime, getWindow });
    void handle.waitForCompletion().then(
      () => onSettled?.(),
      () => onSettled?.(),
    );
    return;
  }
  trackExecution(handle, onSettled, reservationId);
  // A started, resumed or replayed execution's subscribers and run record
  // follow its handle.
  followExecutionHandle(handle);
  getPipelineAdvisorService().watchExecution({ handle, runtime, getWindow });
}

type MainProcessExecutePipelineRequestOptions =
  ExecutePipelineRequestOptions & {
    /**
     * Internal-only preallocated id used by hook-pipeline queue reservations.
     * Renderer IPC execute requests are sanitized before reaching this type.
     */
    executionId?: string;
    /**
     * Internal package owned by the automation that launched a bundled local
     * pipeline. Renderer IPC requests never populate this field.
     */
    automationPipelinePackage?: ExecutionOptions['pipelinePackage'];
    /** Fresh foreground dispatch marker; never accepted from renderer IPC. */
    allowUnverifiedForegroundChildren?: boolean;
    /**
     * CAN-10162: the Bots a trusted main caller (an automation's run)
     * started the run with; the start unions its own. Never accepted from
     * renderer IPC.
     */
    botModeOrigins?: StoredBotModeOrigins;
    /**
     * CAN-7228: the person's takeover an automation run of an agent's
     * schedule relies on, in place of `agentOrigin`. Checked on the
     * definition this start admits; never accepted from renderer IPC and
     * never passed to the executor.
     */
    personTakeover?: {
      pipelineId: string;
      personAuthoredAt: string;
      agentOrigin: NonNullable<ExecutePipelineRequestOptions['agentOrigin']>;
      /** The schedule author's Bot mode origins, taken with `agentOrigin` (CAN-10162). */
      botModeOrigins?: StoredBotModeOrigins;
    };
  };

async function setupAppAdvisorPipelineWatchersForExecution(args: {
  state: ExecutionState;
  watcherSetups?: ExecutePipelineRequestOptions['appAdvisorPipelineWatchers'];
  projectId?: string;
  worktreeId?: string;
}): Promise<void> {
  const { state, watcherSetups } = args;
  if (!watcherSetups || watcherSetups.length === 0) {
    return;
  }

  const projectId = state.project_id ?? args.projectId;
  const worktreeId = state.worktree_id ?? args.worktreeId;
  if (!projectId || !worktreeId) {
    throw new Error(
      'Unable to create selected pipeline watcher: execution is not scoped to a worktree.',
    );
  }

  const service = getAppAdvisorWatcherService();
  for (const setup of watcherSetups) {
    const result = await service.setup(
      {
        watchers: [
          {
            trigger: 'worktree_pipeline_completion',
            target: {
              kind: 'worktree_pipeline',
              projectId,
              worktreeId,
              executionId: state.id,
              pipelineId: state.pipeline_id,
              ...(setup.watcher.terminalStatuses
                ? { terminalStatuses: setup.watcher.terminalStatuses }
                : {}),
            },
            ...(setup.watcher.label ? { label: setup.watcher.label } : {}),
            ...(setup.watcher.followUpInstruction
              ? { followUpInstruction: setup.watcher.followUpInstruction }
              : {}),
            ...(setup.watcher.allowDuplicate !== undefined
              ? { allowDuplicate: setup.watcher.allowDuplicate }
              : {}),
          },
        ],
      },
      setup.destination,
    );
    if (!result.ok) {
      throw new Error(
        `Unable to create selected pipeline watcher: ${result.error}`,
      );
    }
  }
}

function getErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return undefined;
  }
  const code = error.code;
  return typeof code === 'string' ? code : undefined;
}

/**
 * The data-dir identity of a top-level run: a stored user pipeline's local
 * id; else the absolute file of a project pipeline; else a stable source key
 * for curated, shared and bundled pipelines, so their data dir survives
 * revisions and app updates. Inline runs have none.
 */
function pipelineAssetIdentity(input: {
  userPipelineId: string | undefined;
  curatedId: string | undefined;
  sharedPipeline: ExecutePipelineRequestOptions['sharedPipeline'];
  projectPipelineSourcePath: string | undefined;
  pipelinePreferenceLocator: ExecutionOptions['pipelinePreferenceLocator'];
}): PipelineAssetIdentity {
  if (input.userPipelineId) return { localPipelineId: input.userPipelineId };
  if (input.projectPipelineSourcePath)
    return { sourcePath: input.projectPipelineSourcePath };
  if (input.curatedId) return { sourcePath: input.curatedId };
  if (input.sharedPipeline)
    return {
      sourcePath: `shared:${input.sharedPipeline.serverId}:${input.sharedPipeline.remoteId}`,
    };
  const locator = input.pipelinePreferenceLocator;
  if (locator?.type === 'file') return { sourcePath: locator.value };
  if (locator?.type === 'stored')
    return { sourcePath: `${locator.source}:${locator.value}` };
  return {};
}

function formatPipelineExecutionError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sandboxAdmissionErrorCode(
  error: unknown,
): PipelineSandboxErrorCode | undefined {
  if (error instanceof LocalSandboxStateError) return error.code;
  if (error instanceof CanopyOperationError)
    return pipelineSandboxErrorCodeFromWorker(error.payload.code);
  return undefined;
}

type PipelineStartErrorCode = NonNullable<
  Extract<PipelineExecutionStartResult, { success: false }>['errorCode']
>;

/**
 * CAN-10252: the start was refused before its run admission was sent, so
 * the same start may run once the background service answers. Only these
 * two: the ledger's refusal while no owner session came (sent nothing), and
 * the daemon route's latched refusal (`daemonPipelineUnavailable('latched')`,
 * thrown before anything is staged). The route's other reasons come later.
 */
function refusedBeforeAdmission(error: unknown): boolean {
  if (isOwnerConnectionLate(error)) return true;
  if (!(error instanceof CanopyOperationError)) return false;
  const { code, details } = error.payload;
  return (
    code === PIPELINE_DAEMON_UNAVAILABLE_CODE &&
    isRecord(details) &&
    details.reason === 'latched'
  );
}

/** The typed code a refused start carries, when its cause is known. */
function pipelineStartErrorCode(
  error: unknown,
  sandboxErrorCode: PipelineSandboxErrorCode | undefined,
): PipelineStartErrorCode | undefined {
  if (sandboxErrorCode) return sandboxErrorCode;
  if (refusedBeforeAdmission(error)) return 'service_unavailable';
  if (error instanceof SharedPipelinePinMismatchError)
    return 'shared_pipeline_changed';
  if (
    error instanceof PipelineNowOwnedError ||
    error instanceof PipelineDefinitionRemovedError
  )
    return error.code;
  if (error instanceof ScheduledWorkflowRefusal)
    return SCHEDULED_WORKFLOW_REFUSAL_CODE;
  if (error instanceof ResourceGuardError)
    return error.reason === 'limit' ? 'workflow_limit' : 'memory_pressure';
  return undefined;
}

async function discardRefusedSharedSnapshot(file: string): Promise<void> {
  try {
    await unlink(file);
    await rmdir(path.dirname(file));
  } catch (error) {
    const code =
      error instanceof Error && 'code' in error ? error.code : undefined;
    if (code !== 'ENOENT' && code !== 'ENOTEMPTY')
      logMainProcessWarn(
        'Could not discard the refused workflow snapshot.',
        error,
      );
  }
}

type InstallRecoveryRefusal = PipelineDefinitionRecoveryRefusal & {
  success: false;
};

function markerRecoveryRefusal(
  definitionId: string,
): InstallRecoveryRefusal | undefined {
  const error = pipelineMarkerRefusalMessage(definitionId);
  return error
    ? { success: false, error, errorCode: 'pipeline_definition_unconfirmed' }
    : undefined;
}

/**
 * CAN-7308: a run never starts against a definition an interrupted install
 * is still restoring, or couldn't restore in this process. It waits for the
 * definition's rollback first, up to its bound.
 */
async function installRecoveryRefusal(
  definitionId: string,
): Promise<InstallRecoveryRefusal | null> {
  const refusal = await pipelineDefinitionRecoveryRefusal(definitionId);
  return refusal ? { success: false, ...refusal } : null;
}

/** CAN-7347: the saved workflow a start names was deleted or undone. */
class PipelineDefinitionRemovedError extends Error {
  readonly code = 'pipeline_definition_removed' as const;

  constructor() {
    super(PIPELINE_DEFINITION_REMOVED_MESSAGE);
    this.name = 'PipelineDefinitionRemovedError';
  }
}

const DEFINITION_REMOVED_REFUSAL: InstallRecoveryRefusal = {
  success: false,
  error: PIPELINE_DEFINITION_REMOVED_MESSAGE,
  errorCode: 'pipeline_definition_removed',
};

function isProjectPipelineRequest(
  request: PipelineLookupRequest,
): request is ProjectPipelineRequest {
  return (
    typeof request === 'object' &&
    request !== null &&
    'cwd' in request &&
    'filePath' in request &&
    typeof request.id === 'string' &&
    typeof request.cwd === 'string' &&
    typeof request.filePath === 'string'
  );
}

function isSharedPipelineRequest(
  request: PipelineLookupRequest,
): request is SharedPipelineRequest {
  return (
    typeof request === 'object' &&
    request !== null &&
    'source' in request &&
    request.source === 'shared' &&
    'remoteId' in request &&
    typeof request.remoteId === 'string'
  );
}

/**
 * Annotate a local user pipeline read with its saved owner. A store that
 * can't be read marks the owner unreadable rather than showing the pipeline
 * unowned; the read itself still serves the editor and other callers. With
 * organization projects off every run is Personal, so the saved owner is
 * neither shown nor read.
 */
function withLocalRunOwner<
  T extends { success: boolean; data?: PipelineData; error?: string },
>(result: T): T {
  if (
    !result.success ||
    result.data?.info.source !== 'user' ||
    !backgroundExecutionContextEnabled()
  )
    return result;
  try {
    const owner = readUserPipelineLocalRunOwner(result.data.info.id);
    if (owner === undefined) return result;
    return { ...result, data: { ...result.data, localRunOwner: owner } };
  } catch {
    return {
      ...result,
      data: { ...result.data, localRunOwnerUnreadable: true },
    };
  }
}

/**
 * IPC handler bodies for `pipelines:package-installs-list` and
 * `pipelines:package-readiness` (CAN-9910 S6). Both route through core-daemon
 * (`core.pipeline.package.installs.list` and `core.pipeline.package.readiness.get`).
 */
async function handlePackageInstallsList(): Promise<
  | { success: true; data: PipelinePackageInstallRecordV1[] }
  | { success: false; error: string }
> {
  try {
    return {
      success: true,
      data: await listPipelinePackageInstallsInDaemon(),
    };
  } catch (error) {
    return { success: false, error: toErrorMessage(error) };
  }
}

async function handlePackageReadiness(
  request: PipelinePackageReadinessRequest,
): Promise<
  | { success: true; data: PipelinePackageReadiness }
  | { success: false; error: string }
> {
  try {
    return { success: true, data: await getPackageReadiness(request) };
  } catch (error) {
    return { success: false, error: toErrorMessage(error) };
  }
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function buildSharedPipelinePreferenceLocator(
  serverId: string,
  remoteId: string,
): { type: 'shared'; value: string } {
  return {
    type: 'shared',
    value: `${serverId}:${remoteId}`,
  };
}

function withDefaultSharedPipelineScopes<T extends SharedPipelineSummary>(
  pipeline: T,
): T {
  return {
    ...pipeline,
    scopes: pipeline.scopes ?? ['directory'],
  };
}

function hydrateSharedPipelineDetailScopes(
  detail: SharedPipelineDetail,
): SharedPipelineDetail {
  try {
    const normalized = normalizePipeline(
      parsePipelineText(detail.rawPipeline),
      {
        defaultShell: getDefaultShellTypeForCurrentProcess(),
      },
    );
    return { ...detail, scopes: normalized.scope };
  } catch {
    return withDefaultSharedPipelineScopes(detail);
  }
}

async function cacheSharedPipelineForExecution(args: {
  serverId: string;
  remoteId: string;
  projectId?: string;
  installPin?: NonNullable<ExecutionOptions['sharedPipeline']>['installPin'];
  runtime: ReturnType<typeof createElectronExecutionRuntime>;
  executionId: string;
  executionContext?: string;
}): Promise<{
  pipeline: Pipeline;
  owner: unknown;
  sharedPipelineSource: SharedPipelineExecutionSource;
  pipelinePackage?: ExecutionOptions['pipelinePackage'];
}> {
  const { serverId, remoteId, installPin, runtime, executionId } = args;
  // Every run of a shared pipeline starts here (the Workflows page, the
  // Portal, automations, hooks and agent tools): a default the target
  // project switched off is refused before it is fetched or cached
  // (CAN-6237, phase 10b).
  await assertOrganizationPipelineAllowed(args.projectId, remoteId);
  let detail: SharedPipelineDetail;
  try {
    detail = await (args.executionContext !== undefined
      ? getSharedPipelineForExecutionContext(remoteId)
      : getSharedPipeline(remoteId));
  } catch (error) {
    if (args.executionContext !== undefined) {
      if (isTransientCanopyCloudFailure(error))
        throw new Error(backgroundExecutionRetryMessage('run'));
      if (
        (error instanceof CanopyCloudClientError &&
          error.isValidatedServerError &&
          (error.status === 403 || error.status === 404)) ||
        (error instanceof Error &&
          error.message === 'Workflow unavailable (access-removed)')
      )
        throw new Error(backgroundExecutionDeniedMessage('access-removed'));
    }
    throw error;
  }
  await assertPipelineContext(
    { owner: detail.owner },
    args.projectId,
    args.executionContext,
  );
  if (installPin) {
    assertSharedPipelineMatchesAutomationInstallPin(detail, installPin);
  }
  const executionDir = path.join(runtime.executionsDir, executionId);
  await mkdir(executionDir, { recursive: true });
  const cachedPipelinePath = path.join(executionDir, 'shared-pipeline.yaml');
  await writeFile(cachedPipelinePath, detail.rawPipeline, 'utf8');

  return {
    pipeline: parsePipelineText(detail.rawPipeline),
    owner: detail.owner ?? { shareScope: detail.shareScope },
    sharedPipelineSource: {
      type: 'shared',
      serverId,
      serverName: CANOPY_CLOUD_DISPLAY_NAME,
      remoteId,
      cachedPipelinePath,
      fetchedAt: new Date().toISOString(),
    },
    ...(detail.distributionMode === 'package' && detail.package?.digest
      ? {
          pipelinePackage: await downloadSharedPipelinePackageForExecution({
            remoteId,
            rawPipeline: detail.rawPipeline,
            packageDigest: detail.package.digest,
          }),
        }
      : {}),
  };
}

/**
 * The definition a lookup names: a store lookup resolves only a user or
 * bundled id, one with a source only that source.
 */
function pipelineLookupDefinition(
  request: PipelineLookupRequest,
):
  | { definitionId: string; stored: boolean; source?: 'user' | 'bundled' }
  | undefined {
  if (isCuratedPipelineLookup(request))
    return { definitionId: request.id, stored: false };
  if (typeof request === 'string')
    return { definitionId: request, stored: !request.startsWith('curated:') };
  if (isSharedPipelineRequest(request))
    return {
      definitionId: buildSharedPipelineId(
        CANOPY_CLOUD_SERVER_ID,
        request.remoteId,
      ),
      stored: false,
    };
  if (isStoredPipelineLookupRequest(request))
    return {
      definitionId: request.id,
      stored: true,
      source: request.source === 'curated' ? undefined : request.source,
    };
  return undefined;
}

function isStoredDefinitionId(definitionId: string): boolean {
  return (
    !isSharedPipelineLocalId(definitionId) &&
    !definitionId.startsWith('project--')
  );
}

/** The definition a duplicate request copies through core; project files by host path are not one. */
function duplicateSourceId(request: PipelineLookupRequest): string | undefined {
  if (typeof request === 'string') return request;
  if (isCuratedPipelineLookup(request)) return request.id;
  if (isSharedPipelineRequest(request))
    return buildSharedPipelineId(CANOPY_CLOUD_SERVER_ID, request.remoteId);
  return undefined;
}

function isCuratedPipelineLookup(
  request: PipelineLookupRequest,
): request is StoredPipelineLookupRequest {
  return (
    typeof request === 'object' &&
    request !== null &&
    'source' in request &&
    request.source === 'curated' &&
    'id' in request &&
    typeof request.id === 'string'
  );
}

function isStoredPipelineLookupRequest(
  request: PipelineLookupRequest,
): request is StoredPipelineLookupRequest {
  return (
    typeof request === 'object' &&
    request !== null &&
    'id' in request &&
    typeof request.id === 'string' &&
    (('source' in request &&
      (request.source === 'bundled' || request.source === 'user')) ||
      ('includeDraftReconciliation' in request &&
        request.includeDraftReconciliation === true &&
        (!('source' in request) || request.source === undefined)))
  );
}

function getPipelineLookupTelemetrySource(
  request: PipelineLookupRequest,
): 'bundled' | 'user' | 'project' | 'shared' | 'curated' | 'unknown' {
  if (isCuratedPipelineLookup(request)) return 'curated';
  if (isSharedPipelineRequest(request)) {
    return 'shared';
  }
  if (isProjectPipelineRequest(request)) {
    return 'project';
  }
  if (isStoredPipelineLookupRequest(request)) {
    return request.source ?? 'unknown';
  }
  return 'unknown';
}
function isYamlPipelinePath(filePath: string): boolean {
  const extension = path.extname(filePath).toLowerCase();
  return extension === '.yaml' || extension === '.yml';
}

/**
 * Reads a project workflow from another worktree of the run's project once,
 * and returns it only if those bytes are the expected revision (CAN-7513).
 * The file is located and authorized as that project's file before it is
 * read, so a refusal never depends on its contents for a caller without
 * access; authorization failures throw.
 */
async function readCheckedDefinitionFromWorktree(request: {
  projectId: string | undefined;
  worktreeId: string;
  pipelineId: string;
  filePath: string | undefined;
  expectedRevision: string | undefined;
  sharedPipeline: boolean;
}): Promise<
  | {
      pipeline: Pipeline;
      sourceCwd: string;
      filePath: string;
      /** The authorized project resource, when resource context is on. */
      resource: ResourceContextInput['resource'] | undefined;
    }
  | { error: string }
> {
  if (
    !request.projectId ||
    !request.filePath ||
    request.expectedRevision === undefined ||
    request.sharedPipeline ||
    !request.pipelineId.startsWith('project--')
  ) {
    return { error: PIPELINE_REVISION_CHANGED_MESSAGE };
  }
  validateId(request.projectId, 'projectId');
  validateId(request.worktreeId, 'worktreeId');
  const sourceCwd = resolveWorktreeCwd(request.projectId, request.worktreeId);
  const validated = await validateProjectPipelineAccess({
    id: request.pipelineId,
    cwd: sourceCwd,
    filePath: request.filePath,
  });
  if (!validated.success) return { error: validated.error };
  const [realRoot, realFile] = await Promise.all([
    realpath(validated.data.rootDir),
    realpath(validated.data.filePath),
  ]);
  if (!isPathInside(realRoot, realFile))
    throw new Error('Workflow unavailable (unsupported-target)');
  let resource: ResourceContextInput['resource'] | undefined;
  if (pipelineResourceContextEnabled()) {
    const authorized = await authorizeProjectPipelineRequest({
      id: request.pipelineId,
      cwd: sourceCwd,
      filePath: validated.data.filePath,
    });
    if (authorized.projectId !== request.projectId)
      throw new Error('Workflow unavailable (unsupported-target)');
    try {
      await assertPipelineContext(
        { owner: authorized.owner },
        request.projectId,
      );
    } catch (error) {
      if (
        error instanceof Error &&
        error.message === 'Workflow unavailable (unsupported-target)'
      )
        throw new Error('Workflow unavailable (context-mismatch)');
      throw error;
    }
    resource = { owner: authorized.owner };
  }
  // Only now, authorized, are the bytes read and checked.
  const read = await readPipelineFileWithRevision(validated.data.filePath);
  if (read.revision !== request.expectedRevision)
    return { error: PIPELINE_REVISION_CHANGED_MESSAGE };
  return {
    pipeline: parsePipelineText(read.text),
    sourceCwd,
    filePath: validated.data.filePath,
    resource,
  };
}

export async function validateProjectPipelineAccess(
  request: ProjectPipelineRequest,
): Promise<
  | { success: true; data: { filePath: string; rootDir: string } }
  | {
      success: false;
      error: string;
    }
> {
  if (!path.isAbsolute(request.cwd)) {
    return {
      success: false,
      error: 'Project pipeline cwd must be absolute',
    };
  }

  if (!path.isAbsolute(request.filePath)) {
    return {
      success: false,
      error: 'Project pipeline filePath must be absolute',
    };
  }

  const normalizedFilePath = path.resolve(request.filePath);
  const rootDir = getProjectPipelinesDirCandidates(request.cwd).find(
    (candidate) => isPathInside(candidate, normalizedFilePath),
  );
  if (!rootDir) {
    return {
      success: false,
      error:
        'Project pipeline filePath must stay inside a project pipelines directory',
    };
  }

  if (!isYamlPipelinePath(normalizedFilePath)) {
    return {
      success: false,
      error: 'Project pipeline filePath must be a .yml or .yaml file',
    };
  }

  const relativeFilePath = path
    .relative(rootDir, normalizedFilePath)
    .split(path.sep)
    .join('/');
  const expectedId = getProjectPipelineId(relativeFilePath);
  if (request.id !== expectedId) {
    return {
      success: false,
      error: 'Project pipeline id does not match filePath',
    };
  }

  try {
    const [resolvedRealPath, resolvedRootDir] = await Promise.all([
      realpath(normalizedFilePath),
      realpath(rootDir),
    ]);
    if (!isPathInside(resolvedRootDir, resolvedRealPath)) {
      return {
        success: false,
        error:
          'Project pipeline symlink target must stay inside .canopy/pipelines',
      };
    }
  } catch (error) {
    if (getErrorCode(error) !== 'ENOENT') {
      throw error;
    }
  }

  return {
    success: true,
    data: {
      filePath: normalizedFilePath,
      rootDir,
    },
  };
}

async function loadProjectPipelineData(
  request: ProjectPipelineRequest,
): Promise<
  | {
      success: true;
      data: PipelineData;
    }
  | {
      success: false;
      error: string;
    }
> {
  if (pipelineResourceContextEnabled()) {
    try {
      await authorizeProjectPipelineRequest(request);
    } catch (error) {
      return { success: false, error: toErrorMessage(error) };
    }
  }
  const validated = await validateProjectPipelineAccess(request);
  if (!validated.success) {
    return validated;
  }

  try {
    const [content, fileStats] = await Promise.all([
      loadProjectPipelineWithinBounds(request.cwd, validated.data.filePath),
      stat(validated.data.filePath),
    ]);
    const relativeFilePath = path
      .relative(validated.data.rootDir, validated.data.filePath)
      .split(path.sep)
      .join('/');

    return {
      success: true,
      data: {
        info: {
          id: request.id,
          name: content.name,
          description: content.description ?? '',
          icon: content.icon ?? '',
          filename: relativeFilePath,
          createdAt: getCreatedAt(fileStats),
          updatedAt: fileStats.mtime.toISOString(),
          source: 'project',
          readonly: true,
          filePath: validated.data.filePath,
        },
        content,
      },
    };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function pipelineLinkTarget(
  request: Pick<
    SharedPipelineWriteRequest,
    'sourcePipeline' | 'sourcePipelineId'
  >,
): { filePath: string } | { definitionId: string } | undefined {
  const source = request.sourcePipeline;
  if (source?.kind === 'project') return { filePath: source.pipelineFilePath };
  const id =
    source?.kind === 'stored'
      ? source.source === 'user'
        ? source.id
        : undefined
      : request.sourcePipelineId;
  return id ? { definitionId: id } : undefined;
}

async function persistPipelineRemoteMetadata(
  request: Pick<
    SharedPipelineWriteRequest,
    'sourcePipeline' | 'sourcePipelineId' | 'shareScope'
  >,
  detail: SharedPipelineDetail,
): Promise<
  { success: boolean; error?: string; outcome?: 'unknown' } | undefined
> {
  const remote = {
    accountId: detail.createdBy.id,
    remoteId: detail.id,
    contentHash: detail.contentHash,
    shareScope: detail.shareScope ?? request.shareScope ?? 'private',
    sharedAt: detail.updatedAt,
  };
  const target = pipelineLinkTarget(request);
  if (!target) return undefined;
  return 'filePath' in target
    ? service.writeProjectPipelineRemoteMetadata(target.filePath, remote)
    : setPipelineDefinitionRemoteLink(target.definitionId, remote);
}

/**
 * The check an existing share's change runs first (CAN-7524): its link is on
 * the stored user definition the share came from, if any.
 */
function shareLinkCheck(
  request: Pick<
    SharedPipelineWriteRequest,
    'sourcePipeline' | 'sourcePipelineId'
  >,
  remoteId: string,
): ShareLinkCheck {
  const source = request.sourcePipeline;
  return {
    definitionId:
      source?.kind === 'stored'
        ? source.source === 'user'
          ? source.id
          : undefined
        : source?.kind === 'project'
          ? undefined
          : request.sourcePipelineId,
    remoteId,
    currentLink: (definitionId) =>
      service.getPipeline(definitionId).data?.info.remote,
    setLink: (definitionId, remote) =>
      setPipelineDefinitionRemoteLink(definitionId, remote),
  };
}

/**
 * Saves a pipeline the editor holds, as the editor's Save button does: core
 * validates it and refuses a stale revision. The Pipeline Editor's agent
 * saves run this too (CAN-5822), so they keep its owner rules.
 */
/** The renderer's pending schedule inputs, as plain strings only. */
function pendingScheduleInputsOf(
  value: unknown,
): Record<string, Record<string, string>> | undefined {
  if (!isRecord(value)) return undefined;
  const result: Record<string, Record<string, string>> = {};
  for (const [id, inputs] of Object.entries(value)) {
    if (!isRecord(inputs)) continue;
    result[id] = Object.fromEntries(
      Object.entries(inputs).filter(
        (entry): entry is [string, string] => typeof entry[1] === 'string',
      ),
    );
  }
  return result;
}

/** The schedule refusal for saving `next` over the stored pipeline (CAN-5782). */
async function scheduleSaveRefusalFor(
  pipelineId: string,
  next: Pipeline,
  confirmed: readonly string[] | undefined,
  pendingInputs: Readonly<Record<string, Record<string, string>>> | undefined,
): Promise<ScheduleSaveRefusal | null> {
  const stored = service.getStoredPipelineBySource('user', pipelineId);
  if (!stored.success || !stored.data) return null;
  // A save that leaves how schedules run alone (a rename, a step edit)
  // never reads them, unless it starts Bot tasks in a sidebar group, which
  // a schedule's custom Bot can't join (CAN-7401).
  if (
    !saveChangesScheduleTriggers(stored.data.content, next) &&
    !pipelineGroupsBotEntries(next)
  )
    return null;
  let activities: ScheduledActivity[];
  const findsProjectPipeline = new Set<string>();
  try {
    const { getAutomationsService } = await import('../automations/service');
    const automations = getAutomationsService();
    activities = await automations.allActivities();
    // A sourceless schedule in a project runs this pipeline only when its
    // fire finds no project workflow with the same ID first.
    for (const activity of activities) {
      if (
        isSourcelessProjectSchedule(activity, pipelineId) &&
        (await automations.sourcelessScheduleFindsProjectPipeline(activity))
      )
        findsProjectPipeline.add(activity.id);
    }
  } catch {
    return {
      kind: 'blocked',
      message:
        "This change to the workflow's triggers couldn't be checked against its schedules, which couldn't be read. Try again.",
    };
  }
  return scheduleSaveRefusal(
    activities,
    pipelineId,
    stored.data.content,
    next,
    confirmed,
    pendingInputs,
    findsProjectPipeline,
  );
}

/**
 * Who saves from the editor (CAN-7228): the person, the workflow assistant
 * (CAN-5822) in a turn the person started included, or an agent: App
 * Advisor pressing the editor's Save.
 */
type EditorPipelineWriter = 'person' | 'agent';

function pipelineIpcProvenanceVia(sender: {
  id: number;
}): WorkflowProvenanceVia {
  return resolveRemoteBridgeSender(sender) ? 'remote_control' : 'desktop';
}

export async function saveEditorPipeline(
  input: PipelineSaveInput,
  writer: EditorPipelineWriter = 'person',
  provenance?: WorkflowProvenanceAuthor,
  /**
   * CAN-8147: an undo puts the workflow's history back as it was instead
   * of recording the save.
   */
  restoreProvenance?: { readonly log?: WorkflowProvenanceLog },
  /**
   * The owner a new pipeline is saved for, when the writer was authorized for
   * one (a Pipeline Editor turn, phase 01f3); otherwise the selected owner.
   */
  newPipelineOwner?: string,
): Promise<IPCResultWithOutcome<PipelineInfo>> {
  if (input.draftKey !== undefined) {
    return saveDraftEditorPipeline({
      input: { ...input, draftKey: input.draftKey },
      provenance,
      restoreProvenance,
      newPipelineOwner,
      callbacks: {
        recordUserSave: async (
          saved,
          draftOwnerContext,
          existingUserPipelineId,
        ): Promise<void> => {
          if (existingUserPipelineId === undefined)
            recordUserPipelineOwner(saved.id, draftOwnerContext);
          if (writer === 'person') {
            if (saved.revision !== undefined)
              await stampPersonAuthored(saved.id, saved.revision);
          } else await clearUserPipelinePersonAuthored(saved.id);
          const { revision } = saved;
          if (revision !== undefined)
            await withPipelineScheduleGuard(saved.id, () =>
              stampPersonApproval(saved.id, revision),
            );
        },
        checkScheduleRefusal: async (
          pipelineId,
          saveInput,
        ): Promise<IPCResultWithOutcome<PipelineInfo> | null> => {
          const refusal = await scheduleSaveRefusalFor(
            pipelineId,
            saveInput.content,
            Array.isArray(saveInput.confirmAgentSchedulesStop)
              ? saveInput.confirmAgentSchedulesStop.filter(
                  (id): id is string => typeof id === 'string',
                )
              : undefined,
            pendingScheduleInputsOf(saveInput.pendingScheduleInputs),
          );
          if (!refusal) return null;
          return {
            success: false,
            error: refusal.message,
            scheduleRefusal: refusal.kind,
            ...(refusal.kind === 'needs_confirmation'
              ? { stoppingScheduleIds: [...refusal.scheduleIds] }
              : {}),
          };
        },
        afterExistingPipelineSaved: async (
          saved,
          name,
          saveProvenance,
        ): Promise<void> => {
          await copyWorkflowNameToSchedules(saved.id, name, saveProvenance);
          const { getAutomationsService } =
            await import('../automations/service');
          await getAutomationsService()
            .syncCloudSchedulesAfterPipelineSave(saved.id, name)
            .catch(() => undefined);
          await getAutomationsService()
            .endCreditsHoldsForPipeline(saved.id)
            .catch(() => undefined);
        },
        withCrudTelemetry: (action, hasPipelineId, run) =>
          withPipelineCrudTelemetry(
            { action, source: 'user', hasPipelineId },
            run,
          ),
      },
    });
  }
  if (pipelineResourceContextEnabled() && input.id) {
    try {
      await assertStoredPipelineContext(input.id);
    } catch (error) {
      return { success: false, error: toErrorMessage(error) };
    }
  }
  // An existing pipeline keeps its owner; a new one takes the selected one.
  const existingUserPipelineId =
    input.id && isLocalUserPipeline(input.id) ? input.id : undefined;
  let ownerContext: string;
  try {
    ownerContext =
      existingUserPipelineId !== undefined
        ? await getUserPipelineOwner(existingUserPipelineId)
        : (newPipelineOwner ?? (await selectedOwnerContext()));
  } catch (error) {
    return { success: false, error: toErrorMessage(error) };
  }
  // Saving in the editor as the user records the owner of a new pipeline
  // and clears any agent marker. CAN-5782: the save is the person's, so it
  // stamps their approval of the content it committed, under the pipeline's
  // schedule guard and only while the pipeline is still at that revision.
  const recordUserSave = async (
    saved: Pick<PipelineInfo, 'id' | 'revision'>,
  ): Promise<void> => {
    if (existingUserPipelineId === undefined)
      recordUserPipelineOwner(saved.id, ownerContext);
    // CAN-7228: a person's save makes the content it committed theirs, so a
    // schedule an agent wrote before it runs that content as the person's.
    // An agent's never does, and drops an earlier person's.
    if (writer === 'person') {
      if (saved.revision !== undefined)
        await stampPersonAuthored(saved.id, saved.revision);
    } else await clearUserPipelinePersonAuthored(saved.id);
    const { revision } = saved;
    if (revision !== undefined)
      await withPipelineScheduleGuard(saved.id, () =>
        stampPersonApproval(saved.id, revision),
      );
  };
  // An existing pipeline's write and stamp hold its guard together, so a
  // timed fire never checks the approval between them.
  const guardedWrite = (
    write: () => Promise<IPCResultWithOutcome<PipelineInfo>>,
  ): Promise<IPCResultWithOutcome<PipelineInfo>> => {
    if (!input.id) return write();
    return withPipelineScheduleGuard(input.id, async () => {
      if (existingUserPipelineId !== undefined) {
        try {
          const owner = parseWorkspaceContext(ownerContext);
          if (!owner)
            return { success: false, error: 'Invalid workflow owner.' };
          const pending = await readPendingWorkflowDraftReconciliation(
            existingUserPipelineId,
            owner,
          );
          if (pending)
            return {
              success: false,
              error: INTERRUPTED_DRAFT_SAVE_MESSAGE,
              promotedPipeline: pending,
            };
        } catch (error) {
          return { success: false, error: pipelineWriteErrorMessage(error) };
        }
      }
      return write();
    });
  };
  const newOwner =
    existingUserPipelineId === undefined
      ? { owner: ownerContext, agentAuthor: null }
      : undefined;
  if (input.sourceRemoteId) {
    const sourceRemoteId = input.sourceRemoteId;
    // Core reads and validates the share itself, never the renderer's
    // copy, and installs it with its receipt (with resource contexts on)
    // and subscription.
    return guardedWrite(
      async (): Promise<IPCResultWithOutcome<PipelineInfo>> => {
        try {
          validateId(sourceRemoteId, 'sourceRemoteId');
          const remoteDefinitionId = buildSharedPipelineId(
            CANOPY_CLOUD_SERVER_ID,
            sourceRemoteId,
          );
          const install = (): Promise<PipelineInfo> =>
            importRemotePipeline({
              remoteDefinitionId,
              expectedRemoteVersion: input.expectedRemoteVersion ?? null,
              nameOverride: input.name,
              ...(input.id ? { definitionId: input.id } : {}),
              ...(newOwner && { owner: newOwner }),
            });
          const installed = provenance
            ? await withWorkflowInstallAuthor(
                { ...provenance, sourceRef: remoteDefinitionId },
                install,
              )
            : await install();
          await recordUserSave(installed);
          return { success: true, data: installed };
        } catch (error) {
          return { success: false, error: pipelineWriteErrorMessage(error) };
        }
      },
    );
  }
  const ownerRefusal = await validatePipelineOwnerTargetsOnSave(
    input.content,
    ownerContext,
  );
  if (ownerRefusal !== null) return { success: false, error: ownerRefusal };
  // Core validates, refuses a stale revision, and runs the store's
  // effects; this projection keeps the legacy result and owner records.
  const result = await guardedWrite(async () => {
    // CAN-5782: under the guard, so a schedule enabled meanwhile is either
    // checked here or checks against the committed definition.
    if (existingUserPipelineId !== undefined) {
      const refusal = await scheduleSaveRefusalFor(
        existingUserPipelineId,
        input.content,
        Array.isArray(input.confirmAgentSchedulesStop)
          ? input.confirmAgentSchedulesStop.filter(
              (id): id is string => typeof id === 'string',
            )
          : undefined,
        pendingScheduleInputsOf(input.pendingScheduleInputs),
      );
      if (refusal)
        return {
          success: false,
          error: refusal.message,
          scheduleRefusal: refusal.kind,
          ...(refusal.kind === 'needs_confirmation'
            ? { stoppingScheduleIds: [...refusal.scheduleIds] }
            : {}),
        };
    }
    const saved = await withPipelineCrudTelemetry(
      {
        action: input.id ? 'update' : 'create',
        source: 'user',
        hasPipelineId: Boolean(input.id),
      },
      (): Promise<IPCResultWithOutcome<PipelineInfo>> =>
        saveUserPipeline(
          {
            ...(input.id ? { id: input.id } : {}),
            ...(input.expectedRevision === undefined
              ? {}
              : { expectedRevision: input.expectedRevision }),
            name: input.name,
            description: input.description,
            icon: input.icon,
            content: input.content,
            ...(input.rawContent === undefined
              ? {}
              : { rawContent: input.rawContent }),
            ...(newOwner && { owner: newOwner }),
          },
          PIPELINE_DEFINITION_DESKTOP_CALLER,
          {
            author: null,
            owner: newOwner?.owner,
            provenance,
            ...(restoreProvenance ? { restoreProvenance } : {}),
          },
        ),
    );
    if (saved.success && saved.data) await recordUserSave(saved.data);
    return saved;
  });
  if (result.success && result.data) {
    // Decision 6 (CAN-5782): a workflow page's schedules take its name.
    if (existingUserPipelineId !== undefined) {
      await copyWorkflowNameToSchedules(result.data.id, input.name, provenance);
      // P7 (CAN-6183): its cloud schedules run the workflow as saved.
      const { getAutomationsService } = await import('../automations/service');
      await getAutomationsService()
        .syncCloudSchedulesAfterPipelineSave(result.data.id, input.name)
        .catch(() => undefined);
      // CAN-5727: the saved workflow may no longer bill AI Credits.
      await getAutomationsService()
        .endCreditsHoldsForPipeline(result.data.id)
        .catch(() => undefined);
    }
  }
  return ('revisionRefused' in result && result.revisionRefused) ||
    ('markerRefused' in result && result.markerRefused)
    ? { success: false, error: result.error }
    : result;
}

/** Updates a shared pipeline the editor holds, as the editor's Save button does. */
export async function updateSharedPipelineFromEditor(
  request: SharedPipelineWriteRequest & { remoteId: string },
): Promise<
  | { success: true; data: SharedPipelineDetail }
  | { success: false; error: string; failure: ShareFailure }
> {
  return withPipelineCrudTelemetry(
    { action: 'shared_update', source: 'shared', hasPipelineId: true },
    async () => {
      const outcome = await runClassifiedShare(async () => {
        const options = {
          expectedContentHash: request.expectedContentHash,
          shareScope: request.shareScope,
          teamId: request.teamId,
          organizationId: request.organizationId,
          distributionMode: request.distributionMode,
          committedPackageUploadId: request.committedPackageUploadId,
          revokePublicShare: request.revokePublicShare,
        };
        const updated = await changeShareAfterLinkCheck(
          shareLinkCheck(request, request.remoteId),
          () =>
            request.distributionMode
              ? updateSharedPipeline(
                  request.remoteId,
                  request.rawPipeline,
                  options,
                )
              : updateSharedPipelinePreservingPackage(
                  request.remoteId,
                  request.rawPipeline,
                  undefined,
                  options,
                ),
        );
        const detail = hydrateSharedPipelineDetailScopes(updated);
        const linked = await persistPipelineRemoteMetadata(request, detail);
        if (linked && !linked.success) {
          throw new Error(
            linked.error ?? 'Failed to store workflow share link.',
          );
        }
        return detail;
      });
      return outcome.ok
        ? { success: true, data: outcome.value }
        : {
            success: false,
            error: toErrorMessage(outcome.error),
            failure: outcome.failure,
          };
    },
  );
}

/** A worktree a hosted controller reads pipelines in, by local IDs. */
interface WorktreePipelineScope {
  projectId: string;
  worktreeId: string;
}

function worktreePipelineScope(value: unknown): WorktreePipelineScope;
function worktreePipelineScope(
  value: unknown,
  options: { optionalWorktree: true },
): { projectId: string; worktreeId?: string };
function worktreePipelineScope(
  value: unknown,
  options: { optionalWorktree?: true } = {},
): { projectId: string; worktreeId?: string } {
  if (
    typeof value !== 'object' ||
    value === null ||
    !('projectId' in value) ||
    typeof value.projectId !== 'string'
  ) {
    throw new Error('A project is required.');
  }
  validateId(value.projectId, 'projectId');
  const worktreeId = 'worktreeId' in value ? value.worktreeId : undefined;
  if (worktreeId === undefined && options.optionalWorktree === true) {
    return { projectId: value.projectId };
  }
  if (typeof worktreeId !== 'string') {
    throw new Error('A worktree is required.');
  }
  validateId(worktreeId, 'worktreeId');
  return { projectId: value.projectId, worktreeId };
}

/*
 * The window's calls as owners, so App Advisor's actions in Electron main
 * make the same ones (CAN-6003).
 */

export function listPipelinesForCaller(): ReturnType<
  PipelineReadPort['pipelines']['list']
> {
  return withPipelineCrudTelemetry(
    { action: 'list', source: 'unknown' },
    async (): Promise<IPCResult<PipelineInfo[]>> => {
      startManagedCuratedPipelineSync();
      // Core lists the stored and catalog definitions, in its order. An
      // unavailable account or catalog never hides local pipelines.
      let rows: PipelineInfo[];
      try {
        rows = (
          await listDesktopPipelines(
            { sources: ['bundled', 'user', 'curated'] },
            PIPELINE_DEFINITION_DESKTOP_CALLER,
          )
        ).rows;
      } catch (error) {
        return { success: false, error: pipelineWriteErrorMessage(error) };
      }
      // CAN-5782: the Workflow page reads a pipeline's schedule facts
      // from the list, so they exist with zero schedules.
      rows = await withWorkflowPageInfo(rows);
      // CAN-7409: the Library's "Made by" line, from the host-local log.
      rows = withPipelineListMakers(rows);
      if (!pipelineResourceContextEnabled())
        return { success: true, data: rows };
      return {
        success: true,
        data: await filterStoredPipelineContexts(rows),
      };
    },
  );
}

export async function getPipelineForCaller(
  request: PipelineLookupRequest,
): Promise<Awaited<ReturnType<PipelineReadPort['pipelines']['get']>>> {
  return withPipelineCrudTelemetry(
    {
      action: 'get',
      source: getPipelineLookupTelemetrySource(request),
      hasPipelineId:
        typeof request === 'string' ||
        (typeof request === 'object' && request !== null && 'id' in request),
    },
    async () => {
      const includeDraftReconciliation =
        isStoredPipelineLookupRequest(request) &&
        request.includeDraftReconciliation === true;
      const selectedOwner = includeDraftReconciliation
        ? selectedWorkflowOwnerNow()
        : null;
      const selectionRevision = includeDraftReconciliation
        ? selectedWorkflowSelectionRevisionNow()
        : null;
      if (pipelineResourceContextEnabled()) {
        const localId =
          typeof request === 'string'
            ? request
            : 'id' in request
              ? request.id
              : undefined;
        if (localId) {
          try {
            if (isProjectPipelineRequest(request))
              await authorizeProjectPipelineRequest(request);
            else await assertStoredPipelineContext(localId);
          } catch (error) {
            return { success: false, error: toErrorMessage(error) };
          }
        }
      }

      // A project file named by host path is read where it was found;
      // core reads project definitions by worktree scope. The document
      // carries main's recorded share link, so Share updates the existing
      // share instead of creating another (CAN-10127).
      if (isProjectPipelineRequest(request)) {
        const loaded = await loadProjectPipelineData(request);
        if (!loaded.success || !loaded.data.info.filePath) return loaded;
        // The link is the daemon's (CAN-9910 S1); without it the read fails
        // closed, so Share never creates a duplicate of a linked workflow.
        let remote: Awaited<
          ReturnType<typeof service.readProjectPipelineRemoteMetadata>
        >;
        try {
          remote = await service.readProjectPipelineRemoteMetadata(
            loaded.data.info.filePath,
            request.cwd,
          );
        } catch (error) {
          return { success: false, error: toErrorMessage(error) };
        }
        return remote
          ? {
              ...loaded,
              data: { ...loaded.data, info: { ...loaded.data.info, remote } },
            }
          : loaded;
      }
      const lookup = pipelineLookupDefinition(request);
      if (!lookup)
        return { success: false, error: 'Invalid pipeline lookup request' };
      // Store lookups never resolve a share or a project file.
      if (lookup.stored && !isStoredDefinitionId(lookup.definitionId))
        return {
          success: false,
          error: `Workflow not found: ${lookup.definitionId}`,
        };
      // Core's get takes no source, so a bundled definition a user one
      // shadows is read from the bundled store directly, without
      // touching the shadow.
      if (
        lookup.source === 'bundled' &&
        getStoredPipelineIndexEntry(lookup.definitionId, 'user')
      )
        return withLocalRunOwner(
          service.getStoredPipelineBySource('bundled', lookup.definitionId),
        );
      let data: PipelineData;
      try {
        data = await readDesktopPipeline(
          lookup.definitionId,
          {},
          PIPELINE_DEFINITION_DESKTOP_CALLER,
        );
      } catch (error) {
        return { success: false, error: pipelineWriteErrorMessage(error) };
      }
      if (lookup.source !== undefined && data.info.source !== lookup.source)
        return {
          success: false,
          error: `Workflow not found: ${lookup.definitionId}`,
        };
      if (includeDraftReconciliation && data.info.source === 'user') {
        const owner =
          selectedOwner ??
          (await selectedOwnerContext().then(
            parseWorkspaceContext,
            () => null,
          ));
        if (!owner)
          return { success: false, error: 'No workspace owner is selected.' };
        const pending = await readPendingWorkflowDraftReconciliation(
          data.info.id,
          owner,
          data.info.revision,
        ).catch(
          (): NonNullable<PipelineData['draftReconciliation']> => ({
            id: data.info.id,
            reason: 'registry_unavailable',
          }),
        );
        const currentOwner = selectedWorkflowOwnerNow();
        if (
          (currentOwner && !isSameWorkspaceContext(owner, currentOwner)) ||
          selectedWorkflowSelectionRevisionNow() !== selectionRevision
        )
          return {
            success: false,
            error: 'Workspace changed while loading the workflow.',
          };
        if (pending) data = { ...data, draftReconciliation: pending };
      }
      return withLocalRunOwner({ success: true, data });
    },
  );
}

export async function getSharedPipelineForCaller(
  request: SharedPipelineGetRequest,
): Promise<Awaited<ReturnType<PipelineReadPort['pipelines']['getShared']>>> {
  return withPipelineCrudTelemetry(
    { action: 'shared_get', source: 'shared', hasPipelineId: true },
    async () => {
      try {
        return {
          success: true,
          data: hydrateSharedPipelineDetailScopes(
            await getSharedPipeline(request.remoteId),
          ),
        };
      } catch (error) {
        return {
          success: false,
          error: toErrorMessage(error),
        };
      }
    },
  );
}

export function discoverProjectPipelinesForCaller(
  cwd: string,
): ReturnType<PipelineReadPort['pipelines']['discoverProject']> {
  return withPipelineCrudTelemetry(
    { action: 'discover', source: 'project', hasProjectContext: true },
    async () => {
      if (!path.isAbsolute(cwd)) {
        return {
          success: false,
          error: 'cwd must be an absolute path',
        };
      }
      return discoverProjectPipelines(cwd)
        .then(async (data) => ({
          success: true,
          data: await filterProjectPipelineContexts(data, cwd),
        }))
        .catch((error) => ({
          success: false,
          error: error instanceof Error ? error.message : String(error),
        }));
    },
  );
}

export function registerPipelineHandlers(): void {
  registerCuratedPipelineHandlers();
  app.once('will-quit', stopManagedCuratedPipelineSync);
  registerIpcHandler(PIPELINE_CHANNELS.LIST, () => listPipelinesForCaller());
  registerIpcHandler(
    PIPELINE_CHANNELS.DISCOVER_PROJECT,
    (_event, cwd: string) => discoverProjectPipelinesForCaller(cwd),
  );
  registerIpcHandler(
    PIPELINE_CHANNELS.GET,
    (_event, request: PipelineLookupRequest) => getPipelineForCaller(request),
  );
  // CAN-7409: the Workflow page's History. Read-only; a workflow the
  // window can't open, or one not made on this computer, has none (`null`).
  registerIpcHandler(
    PIPELINE_CHANNELS.HISTORY,
    async (
      _event,
      pipelineId: string,
    ): Promise<IPCResult<WorkflowHistoryView | null>> => {
      try {
        validateId(pipelineId, 'pipelineId');
      } catch (error) {
        return { success: false, error: toErrorMessage(error) };
      }
      const found = await getPipelineForCaller(pipelineId);
      if (
        !found.success ||
        found.data?.info.source !== 'user' ||
        found.data.info.id !== pipelineId
      )
        return { success: true, data: null };
      try {
        // The daemon's readChatTitles parameter is a test seam until Lane 2
        // wires the production reader into the daemon closure. Until then,
        // always read history in-process so chat titles are not null.
        const { readWindowWorkflowHistory } =
          await import('./workflow-history-window');
        return {
          success: true,
          data: await readWindowWorkflowHistory(pipelineId),
        };
      } catch (error) {
        return { success: false, error: toErrorMessage(error) };
      }
    },
  );
  registerIpcHandler(
    PIPELINE_CHANNELS.SAVE,
    async (event, input: PipelineSaveInput) => {
      // CAN-7228: an editor save App Advisor pressed is the agent's, its
      // retry after a schedule confirmation included. CAN-7409: on this
      // computer, only the save the open editor marked for that request;
      // its other saves while it is pending stay the person's. A Remote
      // Control controller's editor may be the one App Advisor pressed, and
      // an older controller sends no mark, so every controller save while
      // it is pending stays the agent's, with no person event. Only this
      // computer's agent save ends the request, so a controller save never
      // ends it before that save or its confirmed retry.
      const via = pipelineIpcProvenanceVia(event.sender);
      const agent =
        agentRequestedEditorSavePending() &&
        (via !== 'desktop' || input?.agentRequestedSave === true);
      const result = await saveEditorPipeline(
        input,
        agent ? 'agent' : 'person',
        agent ? undefined : { actor: PERSON_WORKFLOW_ACTOR, via },
      );
      if (
        agent &&
        via === 'desktop' &&
        result.scheduleRefusal !== 'needs_confirmation'
      )
        endAgentRequestedEditorSave();
      return result;
    },
  );
  // CAN-5782: a person's **Approve for schedules**. Person-only: no agent
  // action or workflow assistant tool reaches it.
  registerIpcHandler(
    PIPELINE_CHANNELS.APPROVE_FOR_SCHEDULES,
    async (
      event,
      request: ApprovePipelineForSchedulesRequest,
    ): Promise<ApprovePipelineForSchedulesResult> => {
      try {
        validateId(request?.pipelineId, 'pipelineId');
      } catch (error) {
        return { success: false, error: toErrorMessage(error) };
      }
      if (
        !Number.isInteger(request.revision) ||
        typeof request.contentDigest !== 'string' ||
        request.contentDigest.length === 0 ||
        !(
          request.packageDigest === null ||
          (typeof request.packageDigest === 'string' &&
            request.packageDigest.length > 0)
        )
      )
        return { success: false, error: 'The approval request is not valid.' };
      const via = pipelineIpcProvenanceVia(event.sender);
      // The same context and access check as the editor's Save.
      try {
        await assertStoredPipelineContext(request.pipelineId);
      } catch (error) {
        return { success: false, error: toErrorMessage(error) };
      }
      return approvePipelineForSchedules(
        {
          pipelineId: request.pipelineId,
          revision: request.revision,
          contentDigest: request.contentDigest,
          packageDigest: request.packageDigest,
        },
        via,
      );
    },
  );
  // Core deletes the definition with its preferences, local metadata,
  // subscription ledger entry and package install.
  registerIpcHandler(PIPELINE_CHANNELS.DELETE, (_, id: string) => {
    return withPipelineCrudTelemetry(
      { action: 'delete', source: 'user', hasPipelineId: true },
      async (): Promise<IPCResultWithOutcome> => {
        const result = await deleteUserPipeline(id, null);
        return result.revisionRefused
          ? { success: false, error: result.error }
          : result;
      },
    );
  });
  registerIpcHandler(
    PIPELINE_CHANNELS.DUPLICATE,
    async (
      event,
      request: PipelineLookupRequest,
    ): Promise<IPCResultWithOutcome<PipelineInfo>> => {
      const via = pipelineIpcProvenanceVia(event.sender);
      // A copy belongs to the selected owner and carries no agent marker.
      const copyOwner = await selectedOwnerContext();
      const marker = {
        author: null,
        owner: copyOwner,
        provenance: {
          actor: PERSON_WORKFLOW_ACTOR,
          via,
        },
      };
      const duplicated = await withPipelineCrudTelemetry(
        {
          action: 'duplicate',
          source: getPipelineLookupTelemetrySource(request),
          hasPipelineId: true,
        },
        async () => {
          if (pipelineResourceContextEnabled()) {
            try {
              if (isProjectPipelineRequest(request)) {
                const { owner } =
                  await authorizeProjectPipelineRequest(request);
                if (owner.type === 'organization')
                  throw new Error('Workflow unavailable (context-mismatch)');
              } else {
                const localId =
                  typeof request === 'string'
                    ? request
                    : 'id' in request
                      ? request.id
                      : undefined;
                if (localId?.startsWith('project--'))
                  throw new Error('Workflow unavailable (unknown-provenance)');
                if (localId) await assertStoredPipelineContext(localId);
              }
            } catch (error) {
              return { success: false, error: toErrorMessage(error) };
            }
          }

          const sourceId = duplicateSourceId(request);
          if (sourceId !== undefined && isLocalUserPipeline(sourceId)) {
            const refusal = await workflowPageDuplicateRefusal(sourceId);
            if (refusal) return { success: false, error: refusal };
          }
          if (sourceId !== undefined) {
            const result = await duplicatePipelineDefinition(
              sourceId,
              {},
              PIPELINE_DEFINITION_DESKTOP_CALLER,
              marker,
            );
            return result.revisionRefused
              ? { success: false, error: result.error }
              : result;
          }
          if (!isProjectPipelineRequest(request))
            return {
              success: false,
              error: 'Invalid pipeline lookup request for duplication',
            };
          // Core reads project definitions by worktree scope; this request
          // names the file by host path, so its copy is saved through core
          // from the checked file.
          const loaded = await loadProjectPipelineData(request);
          if (!loaded.success) return loaded;
          const name = `${loaded.data.content.name} (Copy)`;
          const content = { ...loaded.data.content, name };
          delete content.readonly;
          return saveUserPipeline(
            {
              name,
              description: loaded.data.content.description ?? '',
              icon: loaded.data.content.icon ?? '',
              content,
            },
            PIPELINE_DEFINITION_DESKTOP_CALLER,
            marker,
          );
        },
      );
      if (duplicated.success && duplicated.data) {
        // Both copy routes already finalized the owner with the required marker.
        const sourceId = duplicateSourceId(request);
        // A copy whose workflow facts didn't persist is removed: an
        // Orchestrator copy would otherwise show its prompt to agents.
        if (sourceId !== undefined && isLocalUserPipeline(sourceId)) {
          const copied = await copyWorkflowPageFacts(
            sourceId,
            duplicated.data.id,
          ).catch((error: unknown): false => {
            logMainProcessError('Failed to copy a workflow’s facts', error);
            return false;
          });
          if (!copied) {
            await deleteUserPipeline(duplicated.data.id, null);
            return { success: false, error: WORKFLOW_DUPLICATE_FAILED };
          }
        }
      }
      return duplicated;
    },
  );
  registerIpcHandler(
    PIPELINE_CHANNELS.SHARED_LIST,
    async (
      _event,
      request: ListSharedPipelinesRequest,
    ): Promise<
      | { success: true; data: ListSharedPipelinesResponse }
      | { success: false; error: string }
    > => {
      return withPipelineCrudTelemetry(
        {
          action: 'shared_list',
          source: 'shared',
          hasSearchQuery: Boolean(request.q?.trim()),
          triggerType: request.triggerType,
        },
        async () => {
          try {
            const response = await listSharedPipelines({
              limit: request.limit,
              cursor: request.cursor,
              q: request.q,
              triggerType: request.triggerType,
              createdBy: request.createdBy,
            });
            return {
              success: true,
              data: {
                serverId: CANOPY_CLOUD_SERVER_ID,
                data: response.data.map(withDefaultSharedPipelineScopes),
                nextCursor: response.nextCursor,
              },
            };
          } catch (error) {
            return {
              success: false,
              error: toErrorMessage(error),
            };
          }
        },
      );
    },
  );
  registerIpcHandler(
    PIPELINE_CHANNELS.SHARED_GET,
    (_event, request: SharedPipelineGetRequest) =>
      getSharedPipelineForCaller(request),
  );
  registerIpcHandler(
    PIPELINE_CHANNELS.SHARED_CREATE,
    async (
      _event,
      request: SharedPipelineWriteRequest,
    ): Promise<
      | { success: true; data: SharedPipelineDetail }
      | { success: false; error: string; failure: ShareFailure }
    > => {
      return withPipelineCrudTelemetry(
        {
          action: 'shared_create',
          source: 'shared',
          shareScope: request.shareScope,
        },
        async () => {
          const outcome = await runClassifiedShare(async () => {
            if (pipelineResourceContextEnabled() && request.sourcePipelineId)
              validateId(request.sourcePipelineId, 'sourcePipelineId');
            const created = await createSharedPipeline({
              link: pipelineLinkTarget(request),
              ...(pipelineResourceContextEnabled()
                ? {
                    sourcePipeline: request.sourcePipeline,
                    sourcePipelineId: request.sourcePipelineId,
                  }
                : {}),
              rawPipeline: request.rawPipeline,
              shareScope: request.shareScope,
              teamId: request.teamId,
              organizationId: request.organizationId,
              distributionMode: request.distributionMode,
              committedPackageUploadId: request.committedPackageUploadId,
            });
            return hydrateSharedPipelineDetailScopes(created);
          });
          return outcome.ok
            ? { success: true, data: outcome.value }
            : {
                success: false,
                error: toErrorMessage(outcome.error),
                failure: outcome.failure,
              };
        },
      );
    },
  );
  registerIpcHandler(
    PIPELINE_CHANNELS.ANALYZE_PACKAGE,
    async (_event, request: PipelinePackageAnalyzeRequest) => {
      try {
        return { success: true, data: await analyzePackageRequest(request) };
      } catch (error) {
        // The Share dialog shows only this message, so keep the full error
        // (stack and code) in the main log. The pipeline text is not logged.
        logMainProcessError(
          `[pipelines] Package analysis failed for ${request.pipelineId ?? 'an unsaved pipeline'}`,
          error,
        );
        return { success: false, error: toErrorMessage(error) };
      }
    },
  );
  registerIpcHandler(
    PIPELINE_CHANNELS.CANCEL_PACKAGE_ANALYSIS,
    async (_event, request: PipelinePackageCancelAnalysisRequest) => {
      await cancelPackageAnalysis(request.analysisId);
      return { success: true };
    },
  );
  registerIpcHandler(
    PIPELINE_CHANNELS.SHARED_CREATE_PACKAGED,
    async (
      event,
      request: PipelinePackageCreateSharedRequest,
    ): Promise<
      | { success: true; data: SharedPipelineDetail }
      | { success: false; error: string; failure: ShareFailure }
    > => {
      return withPipelineCrudTelemetry(
        {
          action: 'shared_create',
          source: 'shared',
          shareScope: request.shareScope,
        },
        async () => {
          const outcome = await runClassifiedShare(async () => {
            const publish = (): ReturnType<
              typeof createPackagedSharedPipeline
            > =>
              createPackagedSharedPipeline(request, () =>
                BrowserWindow.fromWebContents(event.sender),
              );
            const created = request.remoteId
              ? await changeShareAfterLinkCheck(
                  shareLinkCheck(request, request.remoteId),
                  publish,
                )
              : await publish();
            const linked = await persistPipelineRemoteMetadata(
              request,
              created,
            );
            if (linked && !linked.success) {
              // As above: a link that may have committed keeps its share.
              if (!request.remoteId && linked.outcome !== 'unknown')
                await discardUnlinkedShare(
                  created.id,
                  linked.error,
                  deleteSharedPipeline,
                );
              throw new Error(
                linked.error ?? 'Failed to store workflow share link.',
              );
            }
            return hydrateSharedPipelineDetailScopes(created);
          });
          return outcome.ok
            ? { success: true, data: outcome.value }
            : {
                success: false,
                error: toErrorMessage(outcome.error),
                failure: outcome.failure,
              };
        },
      );
    },
  );
  registerIpcHandler(
    PIPELINE_CHANNELS.PACKAGE_INSTALLS_LIST,
    handlePackageInstallsList,
  );
  registerIpcHandler(
    PIPELINE_CHANNELS.INSTALL_PACKAGE_SHARE,
    async (
      _event,
      request: PipelinePackageInstallRequest,
    ): Promise<
      | { success: true; data: PipelinePackageInstallResult }
      | { success: false; error: string }
    > => {
      try {
        return {
          success: true,
          data: await installPublicPackageShare(request, () =>
            BrowserWindow.getFocusedWindow(),
          ),
        };
      } catch (error) {
        return { success: false, error: toErrorMessage(error) };
      }
    },
  );
  registerIpcHandler(
    PIPELINE_CHANNELS.PACKAGE_READINESS,
    (_event, request: PipelinePackageReadinessRequest) =>
      handlePackageReadiness(request),
  );
  registerIpcHandler(
    PIPELINE_CHANNELS.SHARED_UPDATE_IMPACT,
    async (
      _event,
      remoteId: string,
    ): Promise<IPCResult<SharedPipelineSaveImpact>> => {
      try {
        validateId(remoteId, 'remoteId');
        return {
          success: true,
          data: await getSharedPipelineSaveImpact(remoteId),
        };
      } catch (error) {
        return { success: false, error: toErrorMessage(error) };
      }
    },
  );
  registerIpcHandler(
    PIPELINE_CHANNELS.SHARED_UPDATE,
    (_event, request: SharedPipelineWriteRequest & { remoteId: string }) =>
      updateSharedPipelineFromEditor(request),
  );
  registerIpcHandler(
    PIPELINE_CHANNELS.SHARED_DELETE,
    async (
      _event,
      request: SharedPipelineDeleteRequest,
    ): Promise<{ success: true } | { success: false; error: string }> => {
      return withPipelineCrudTelemetry(
        { action: 'shared_delete', source: 'shared', hasPipelineId: true },
        async () => {
          try {
            // A partial delete can also invalidate the Portal's cached rows.
            const { clearSharedPipelineListCache } =
              await import('../services/pipelines-service');
            try {
              await deleteSharedPipeline(request.remoteId, {
                clearLinks: true,
              });
            } finally {
              clearSharedPipelineListCache();
            }
            return { success: true };
          } catch (error) {
            return {
              success: false,
              error: toErrorMessage(error),
            };
          }
        },
      );
    },
  );
  registerIpcHandler(
    PIPELINE_CHANNELS.SHARED_PUBLIC_PUBLISH,
    async (
      _event,
      remoteId: string,
    ): Promise<
      | { success: true; data: SharedPipelinePublicShareInfo }
      | { success: false; error: string }
    > => {
      try {
        validateId(remoteId, 'remoteId');
        return {
          success: true,
          data: await publishPipelinePublicShare(remoteId),
        };
      } catch (error) {
        return { success: false, error: toErrorMessage(error) };
      }
    },
  );
  registerIpcHandler(
    PIPELINE_CHANNELS.SHARED_PUBLIC_REVOKE,
    async (
      _event,
      remoteId: string,
    ): Promise<{ success: true } | { success: false; error: string }> => {
      try {
        validateId(remoteId, 'remoteId');
        await revokePipelinePublicShare(remoteId);
        return { success: true };
      } catch (error) {
        return { success: false, error: toErrorMessage(error) };
      }
    },
  );
  registerIpcHandler(
    PIPELINE_CHANNELS.SHARED_ORGANIZATIONS_LIST,
    async (
      _event,
      request: ListSharedOrganizationsRequest,
    ): Promise<
      | { success: true; data: ListSharedOrganizationsResponse }
      | { success: false; error: string }
    > => {
      try {
        // The share dialogs' pickers wait on this read (CAN-9628).
        const response = await withDialogReadBound((bound) =>
          listSharedOrganizations(
            { q: request.q, limit: request.limit },
            bound,
          ),
        );
        return {
          success: true,
          data: {
            serverId: CANOPY_CLOUD_SERVER_ID,
            data: response.data,
          },
        };
      } catch (error) {
        return {
          success: false,
          error: toErrorMessage(error),
        };
      }
    },
  );
  registerIpcHandler(
    PIPELINE_CHANNELS.SHARED_TEAMS_LIST,
    async (
      _event,
      request: ListSharedTeamsRequest,
    ): Promise<
      | { success: true; data: ListSharedTeamsResponse }
      | { success: false; error: string }
    > => {
      try {
        // The share dialogs' pickers wait on this read (CAN-9628).
        const response = await withDialogReadBound((bound) =>
          listSharedTeams({ q: request.q, limit: request.limit }, bound),
        );
        return {
          success: true,
          data: {
            serverId: CANOPY_CLOUD_SERVER_ID,
            data: response.data,
          },
        };
      } catch (error) {
        return {
          success: false,
          error: toErrorMessage(error),
        };
      }
    },
  );
  registerIpcHandler(
    PIPELINE_CHANNELS.RESOLVE_ACTION,
    (_, usesRef: string, repoPath?: string) => {
      try {
        return {
          success: true,
          data: resolveAction(usesRef, repoPath),
        };
      } catch (error) {
        return { success: false, error: String(error) };
      }
    },
  );
  registerIpcHandler(PIPELINE_CHANNELS.LIST_ACTIONS, () => {
    try {
      return {
        success: true,
        data: listBuiltinActions(),
      };
    } catch (error) {
      return { success: false, error: String(error) };
    }
  });
  registerIpcHandler(
    PIPELINE_CHANNELS.RESOLVE_PLUGIN_COLLECTIONS,
    async (
      _event,
      request: ResolvePluginCollectionsRequest,
    ): Promise<
      | {
          success: true;
          data: ResolvePluginCollectionsResponse;
        }
      | { success: false; error: string }
    > => {
      try {
        const pipeline =
          'yaml' in request.pipeline
            ? parsePipelineText(request.pipeline.yaml)
            : request.pipeline;
        const normalized = normalizePipeline(pipeline, {
          defaultShell: getDefaultShellTypeForCurrentProcess(),
        });
        const expected = request.expectedSavedWorkflow;
        const verifiedLocator: ResolvePluginCollectionsRequest['pipelinePreferenceLocator'] =
          expected?.info.source === 'user'
            ? { type: 'stored', source: 'user', value: expected.info.id }
            : expected?.info.source === 'shared' && expected.info.remoteId
              ? buildSharedPipelinePreferenceLocator(
                  CANOPY_CLOUD_SERVER_ID,
                  expected.info.remoteId,
                )
              : undefined;
        const discardConflict =
          'The saved workflow or its Send as accounts changed. Try discarding again.';
        if (
          expected &&
          (!verifiedLocator ||
            !isDeepStrictEqual(
              request.pipelinePreferenceLocator,
              verifiedLocator,
            ))
        )
          throw new Error(discardConflict);
        const locator = expected
          ? verifiedLocator
          : request.pipelinePreferenceLocator;
        const resolveSendAs = expected?.resolveSendAs !== false;
        const storedPreferences =
          locator && resolveSendAs
            ? loadPipelinePluginCollectionPreferences(locator, {
                requireReadable:
                  request.requireReadablePreferences === true ||
                  request.expectedSavedWorkflow !== undefined,
              })
            : {};
        const draftPreferences = normalizePipelinePluginCollectionPreferences(
          request.draftPreferences,
        );
        const effectivePreferences = {
          ...storedPreferences,
          ...draftPreferences,
        };
        const resolution: Awaited<
          ReturnType<typeof resolvePipelinePluginCollections>
        > = resolveSendAs
          ? await resolvePipelinePluginCollections(
              normalized.plugin_collections,
              effectivePreferences,
            )
          : { previewItems: [], snapshots: {}, messages: [] };
        if (expected) {
          let latest: PipelineData | undefined;
          if (expected.info.source === 'user') {
            const [{ getAutomationsService }, { listAutomationsForCaller }] =
              await Promise.all([
                import('../automations/service'),
                import('../ipc/automations'),
              ]);
            const service = getAutomationsService();
            const pipelineId = expected.info.id;
            const revisionsOf = (
              activities: readonly ScheduledActivity[],
            ): ReturnType<typeof workflowScheduleDiscardSnapshot>[] =>
              activities
                .map((activity) =>
                  projectCloudScheduleStub(
                    activity,
                    cachedCloudRecord(activity),
                  ),
                )
                .filter(
                  (activity) =>
                    activity.action.type === 'worktree_pipeline' &&
                    activity.action.pipelineId === pipelineId &&
                    scheduledUserPipelineId(activity) === pipelineId,
                )
                .map(workflowScheduleDiscardSnapshot);
            const before = revisionsOf(await service.allActivities());
            const { activities } = await listAutomationsForCaller();
            const schedules = activities.filter(
              (activity) =>
                activity.workflowSchedule?.pipelineId === pipelineId,
            );
            if (
              !isDeepStrictEqual(
                schedules.map(workflowScheduleDiscardSnapshot),
                expected.schedules,
              )
            )
              throw new Error(discardConflict);
            latest = (
              await getPipelineForCaller({ source: 'user', id: pipelineId })
            ).data;
            const verified = await service.verifyCommittedActivities(
              (committed): boolean => {
                return (
                  isDeepStrictEqual(before, revisionsOf(committed)) &&
                  (schedules.length > 0 ||
                    isDeepStrictEqual(
                      Object.entries(
                        workflowPageInfo(committed, pipelineId)
                          .lastScheduleValues?.inputs ?? {},
                      ).sort(),
                      Object.entries(
                        expected.retainedScheduleInputs ?? {},
                      ).sort(),
                    ))
                );
              },
              async (): Promise<boolean> => {
                if (
                  !latest ||
                  !(await service.verifyCloudScheduleRevisions(
                    pipelineId,
                    schedules,
                  ))
                )
                  return false;
                const { data } = await getPipelineForCaller({
                  source: 'user',
                  id: pipelineId,
                });
                return (
                  data !== undefined &&
                  data.rawContent === latest.rawContent &&
                  data.info.revision === latest.info.revision &&
                  data.info.readonly === latest.info.readonly &&
                  data.info.canUpdate === latest.info.canUpdate &&
                  isDeepStrictEqual(data.content, latest.content)
                );
              },
            );
            if (!verified) throw new Error(discardConflict);
          } else if (
            expected.info.source === 'shared' &&
            expected.info.remoteId
          ) {
            const { data } = await getSharedPipelineForCaller({
              remoteId: expected.info.remoteId,
            });
            if (data) latest = sharedDetailToPipelineData(data);
          }
          if (
            !latest ||
            latest.info.id !== expected.info.id ||
            latest.info.revision !== expected.info.revision ||
            latest.info.readonly !== expected.info.readonly ||
            latest.info.canUpdate !== expected.info.canUpdate ||
            !isDeepStrictEqual(latest.content, expected.content) ||
            !verifiedLocator ||
            (resolveSendAs &&
              !isDeepStrictEqual(
                storedPreferences,
                loadPipelinePluginCollectionPreferences(verifiedLocator, {
                  requireReadable: true,
                }),
              ))
          )
            throw new Error(discardConflict);
        }
        return {
          success: true,
          data: {
            ...(expected ? { verifiedSavedWorkflow: true } : {}),
            previewItems: resolution.previewItems,
            effectivePreferences,
            validation: {
              hasBlockingErrors: Object.values(resolution.snapshots).some(
                (snapshot) => snapshot.unresolvedRequiredDefaults.length > 0,
              ),
              messages: resolution.messages,
            },
          },
        };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  );
  // Capability summary for every locally readable pipeline (CAN-2382).
  // Powers the "Related pipelines" sections on skill/plugin detail pages and
  // the "Related skills and plugins" section on the pipeline detail surface.
  // Shared Cloud pipelines are deliberately excluded: summarizing them would
  // require fetching every remote YAML, and unauthorized/unavailable items
  // must never appear as recommendations.
  registerIpcHandler(
    PIPELINE_CHANNELS.LIST_CAPABILITY_REFS,
    async (
      _event,
      request?: ListPipelineCapabilityRefsRequest,
    ): Promise<
      | { success: true; data: ListPipelineCapabilityRefsResponse }
      | { success: false; error: string }
    > => {
      try {
        const catalog = await loadShareablePluginCatalog();
        const summarize = (content: Pipeline): PipelineCapabilitySummary[] =>
          collectPipelineCapabilityRefs(content).map((ref) => {
            const display = buildPipelineDefaultDisplay(ref.defaultRef);
            const match = matchShareablePluginRef(ref.defaultRef, catalog);
            return {
              key: ref.key,
              kind: ref.kind,
              required: ref.required,
              collectionId: ref.collectionId,
              collectionName: ref.collectionName,
              displayName: display.title,
              displaySource: display.subtitle,
              matchState: match.matchState,
              ...(match.matchState === 'matched'
                ? { selection: match.selection }
                : {}),
            };
          });

        const entries: PipelineCapabilityRefsEntry[] = [];
        const stored = await service.listPipelineCapabilityData();
        if (!stored.success || !stored.data) {
          throw new Error(stored.error || 'Failed to load stored pipelines');
        }
        for (const data of stored.data) {
          const info = data.info;
          if (info.source !== 'bundled' && info.source !== 'user') {
            continue;
          }
          entries.push({
            id: info.id,
            source: info.source,
            name: info.name,
            icon: info.icon,
            capabilities: summarize(data.content),
          });
        }

        const cwd = request?.cwd;
        if (typeof cwd === 'string' && path.isAbsolute(cwd)) {
          // Project discovery is best-effort: a missing or unreadable project
          // pipelines directory must not fail the stored summaries.
          try {
            const projectInfos = await discoverProjectPipelines(cwd);
            for (const info of projectInfos) {
              if (!info.filePath) {
                continue;
              }
              const data = await loadProjectPipelineData({
                id: info.id,
                cwd,
                filePath: info.filePath,
              });
              if (!data.success || !data.data) {
                continue;
              }
              entries.push({
                id: info.id,
                source: 'project',
                name: info.name,
                icon: info.icon,
                filePath: info.filePath,
                capabilities: summarize(data.data.content),
              });
            }
          } catch {
            // Ignore project discovery failures.
          }
        }

        return { success: true, data: { pipelines: entries } };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  );
  // CAN-9910: core-daemon reads and saves the model alias choices; main
  // never reads or writes them in process.
  registerIpcHandler(
    PIPELINE_CHANNELS.LOAD_MODEL_ALIAS_PREFERENCES,
    async (
      _event,
      request: LoadModelAliasPreferencesRequest,
    ): Promise<
      | {
          success: true;
          data: LoadModelAliasPreferencesResponse;
        }
      | { success: false; error: string }
    > => {
      try {
        const preferences = request.pipelinePreferenceLocator
          ? await loadPipelineModelAliasesInDaemon(
              request.pipelinePreferenceLocator,
            )
          : {};
        return { success: true, data: { preferences } };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  );
  registerIpcHandler(
    PIPELINE_CHANNELS.SAVE_MODEL_ALIAS_PREFERENCES,
    async (
      _event,
      request: SaveModelAliasPreferencesRequest,
    ): Promise<
      | {
          success: true;
          data: SaveModelAliasPreferencesResponse;
        }
      | { success: false; error: string }
    > => {
      try {
        if (!request.pipelinePreferenceLocator) {
          return {
            success: true,
            data: { ok: false, reason: 'missing-locator' },
          };
        }
        const saved = await savePipelineModelAliasesInDaemon({
          locator: request.pipelinePreferenceLocator,
          preferences: request.preferences,
          ...(request.aliasIds ? { aliasIds: request.aliasIds } : {}),
          ...(request.basePreferences ? { base: request.basePreferences } : {}),
        });
        return { success: true, data: saved };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  );
  // CAN-9910: core-daemon saves the plugin collection preferences; main
  // never writes them in process for this IPC.
  registerIpcHandler(
    PIPELINE_CHANNELS.SAVE_PLUGIN_COLLECTION_PREFERENCES,
    async (
      _event,
      request: SavePluginCollectionPreferencesRequest,
    ): Promise<
      | {
          success: true;
          data: SavePluginCollectionPreferencesResponse;
        }
      | { success: false; error: string }
    > => {
      try {
        if (!request.pipelinePreferenceLocator) {
          return {
            success: true,
            data: { ok: false, reason: 'missing-locator' },
          };
        }
        const saved = await savePipelinePluginCollectionsInDaemon({
          locator: request.pipelinePreferenceLocator,
          preferences: request.preferences,
          ...(request.basePreferences ? { base: request.basePreferences } : {}),
        });
        return { success: true, data: saved };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  );
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function directoryExists(targetPath: string): Promise<boolean> {
  try {
    const stats = await stat(targetPath);
    return stats.isDirectory();
  } catch {
    return false;
  }
}

async function resolveStoredExecutionCwd(
  state: ExecutionState,
): Promise<string> {
  // BOTS-49: a stored cwd in a custom Bot's folder is reused only for an
  // active Bot and never through a link.
  return guardStoredBotPath(await findStoredExecutionCwd(state));
}

async function findStoredExecutionCwd(state: ExecutionState): Promise<string> {
  if (state.target?.scope === 'directory') {
    if (await directoryExists(state.target.path)) {
      return state.target.path;
    }
    throw new Error(
      `Directory target path does not exist: ${state.target.path}`,
    );
  }

  if (state.target?.scope === 'worktree') {
    if (await directoryExists(state.target.path)) {
      return state.target.path;
    }
    throw new Error(
      `Worktree target "${state.target.workspace_id}/${state.target.worktree_id}" no longer exists`,
    );
  }

  if (state.project_id && state.worktree_id) {
    try {
      const resolvedCwd = resolveWorktreeCwd(
        state.project_id,
        state.worktree_id,
      );
      if (await pathExists(resolvedCwd)) {
        return resolvedCwd;
      }
    } catch {
      if (state.scope === 'worktree') {
        throw new Error(
          `Worktree target "${state.project_id}/${state.worktree_id}" no longer exists`,
        );
      }
    }
  }

  return state.cwd;
}

async function loadExecutionForReplay(
  executionId: string,
  runtime = createMonitoredElectronExecutionRuntime(),
): Promise<{
  runtime: ExecutionOptions['runtime'];
  state: ExecutionState;
}> {
  const storedState = await loadExecutionState(
    executionId,
    runtime.executionsDir,
  );
  const state = storedState
    ? await resolveReplayLocation(storedState, runtime)
    : null;
  if (!state) {
    throw new Error(`Execution "${executionId}" not found`);
  }

  const speedError = pipelineSpeedError(state.model_config);
  if (speedError) throw new Error(speedError);

  return { runtime, state };
}

async function buildReplayBaseBranchEnv(
  cwd: string,
  state: Pick<ExecutionState, 'project_id' | 'worktree_id'>,
): Promise<Record<string, string>> {
  return buildPipelineBaseBranchEnv({
    cwd,
    projectId: state.project_id,
    worktreeId: state.worktree_id,
  });
}

/** The desktop's own observers of an execution event; watchers settle apart. */
function fanOutExecutionEvent(
  getWindow: () => BrowserWindow | null,
  event: ExecutionEvent,
): void {
  notePipelineExecutionEvent(event, getWindow);
  createDesktopPipelineObservabilityFeed().onExecutionEvent(event);
  recordPipelineUsageEvent(event);
  noteAutomationPipelineEvent(event);
  if (
    (event.type === 'execution.completed' ||
      event.type === 'execution.failed') &&
    (event.state.status === 'success' || event.state.status === 'failure') &&
    event.state.project_id &&
    event.state.worktree_id
  ) {
    void enqueueKnownPrFastRefresh(
      event.state.project_id,
      event.state.worktree_id,
    ).catch(() => undefined);
  }
  broadcastPipelineExecutionEvent(event);
}

/** An event an entry point reports itself rather than through the worker. */
function emitExecutionEvent(
  getWindow: () => BrowserWindow | null,
  event: ExecutionEvent,
): void {
  fanOutExecutionEvent(getWindow, event);
  void settlePipelineExecutionEvent(event).catch(() => undefined);
}

function emitStepOutputEvent(
  getWindow: () => BrowserWindow | null,
  event: Parameters<NonNullable<ExecutionOptions['onStepOutput']>>[0],
): void {
  createDesktopPipelineObservabilityFeed().onStepOutput(event);
  void getWindow;
  sendToAllWindows(PIPELINE_CHANNELS.STEP_OUTPUT_EVENT, event);
}

function pipelineExecutionFanOut(
  getWindow: () => BrowserWindow | null,
): PipelineExecutionFanOut {
  return {
    onEvent: (event) => fanOutExecutionEvent(getWindow, event),
    onStepOutput: (event) => emitStepOutputEvent(getWindow, event),
    onSettled: (event) => {
      settleAutomationPipelineRun(event);
      void Promise.resolve(
        getAppAdvisorWatcherService().handlePipelineTerminalEvent(event),
      ).catch(() => undefined);
    },
  };
}

/** The nested pipeline executions an execution started. */
export async function cancelPipelineExecutionFromMain(args: {
  executionId: string;
  getWindow: () => BrowserWindow | null;
}): Promise<ExecutionState> {
  // The local worker retires the execution tree's paused agents as Ledger
  // owners, asks a live handle to stop, and takes the durable cancellation
  // path, which force-finalizes a wedged run after its bounded window.
  // The worker broadcasts the settled cancel to windows and watchers.
  return cancelPipelineThroughLocalWorker(args.executionId);
}

setPipelineExecutionFanOut(pipelineExecutionFanOut(() => null));

// Renderer EXECUTE is also tunneled for Portal remote control, so `portal`
// stays a foreground usage source here. Its recorded identity is still `user`:
// `{ kind: 'portal' }` is only the direct Portal `runPipeline` command in main.
const RENDERER_INITIATION_SOURCES: ReadonlySet<UsageInitiationSource> =
  new Set<UsageInitiationSource>(['user', 'app_advisor', 'portal']);

function sanitizeRendererExecuteOptions(
  options: ExecutePipelineRequestOptions,
): ExecutePipelineRequestOptions {
  const sanitized: ExecutePipelineRequestOptions = {
    cwd: options.cwd,
    pipelineId: options.pipelineId,
  };

  if (options.env !== undefined) {
    sanitized.env = options.env;
  }
  if (options.inputs !== undefined) {
    sanitized.inputs = options.inputs;
  }
  if (options.repoPath !== undefined) {
    sanitized.repoPath = options.repoPath;
  }
  if (options.scope !== undefined) {
    sanitized.scope = options.scope;
  }
  if (options.target !== undefined) {
    sanitized.target = options.target;
  }
  if (options.eventName !== undefined) {
    sanitized.eventName = options.eventName;
  }
  if (options.eventData !== undefined) {
    sanitized.eventData = options.eventData;
  }
  if (options.modelConfig !== undefined) {
    sanitized.modelConfig = options.modelConfig;
  }
  if (options.projectId !== undefined) {
    sanitized.projectId = options.projectId;
  }
  if (options.worktreeId !== undefined) {
    sanitized.worktreeId = options.worktreeId;
  }
  if (options.chatId !== undefined) {
    sanitized.chatId = options.chatId;
  }
  if (options.planId !== undefined) {
    sanitized.planId = options.planId;
  }
  // The renderer is always a foreground caller; background sources are set
  // only by main's own trusted callers. App Advisor's global runs start in
  // main, so a renderer global start is always a person's.
  if (
    options.initiationSource !== undefined &&
    isUsageInitiationSource(options.initiationSource) &&
    RENDERER_INITIATION_SOURCES.has(options.initiationSource) &&
    !(
      options.initiationSource === 'app_advisor' &&
      (options.scope === 'global' || options.target?.scope === 'global')
    )
  ) {
    sanitized.initiationSource = options.initiationSource;
  }
  if (options.pipelinePreferenceLocator !== undefined) {
    sanitized.pipelinePreferenceLocator = options.pipelinePreferenceLocator;
  }
  if (options.pluginCollectionPreferences !== undefined) {
    sanitized.pluginCollectionPreferences = options.pluginCollectionPreferences;
  }
  if (options.modelAliasPreferences !== undefined) {
    sanitized.modelAliasPreferences = options.modelAliasPreferences;
  }
  if (options.pipelineFilePath !== undefined) {
    sanitized.pipelineFilePath = options.pipelineFilePath;
  }
  if (typeof options.expectedRevision === 'string') {
    sanitized.expectedRevision = options.expectedRevision;
  }
  if (options.requireSentDefinition === true) {
    sanitized.requireSentDefinition = true;
  }
  if (typeof options.definitionWorktreeId === 'string') {
    sanitized.definitionWorktreeId = options.definitionWorktreeId;
  }
  if (options.sharedPipeline !== undefined) {
    sanitized.sharedPipeline = options.sharedPipeline;
  }
  if (options.appAdvisorPipelineWatchers !== undefined) {
    sanitized.appAdvisorPipelineWatchers = options.appAdvisorPipelineWatchers;
  }
  // Only a serialized owner is kept; main validates it against the saved
  // owner and the account's memberships before the run starts.
  if (
    typeof options.requestedOwner === 'string' &&
    parseWorkspaceContext(options.requestedOwner) !== null
  ) {
    sanitized.requestedOwner = options.requestedOwner;
  }
  // Identity is recorded from the sanitized usage source only; a renderer
  // `initiator` or `agentOrigin` is never honored.
  sanitized.initiator =
    sanitized.initiationSource === 'app_advisor'
      ? { kind: 'app_advisor' }
      : { kind: 'user' };

  return sanitized;
}

/**
 * Running a pipeline against a plan (`plan_ready`) counts as implicit approval
 * of that plan. This is the single main-process choke point every trigger
 * source funnels through (renderer EXECUTE, Portal/web `runPipeline`, and App
 * Advisor `pipeline.run`), so approval/sync happens here instead of being
 * duplicated across scattered renderer call sites.
 *
 * The write goes through `core.plan.update` as the pipeline plan writer. It
 * no-ops when the plan id does not exist and only records the `plan_approved`
 * usage event on the real `pending -> approved` transition, so re-approval is
 * idempotent. Best-effort: a failure here must never fail the pipeline run.
 */
async function applyImplicitPlanApproval(args: {
  options: MainProcessExecutePipelineRequestOptions;
  executionId: string;
}): Promise<void> {
  const { options, executionId } = args;
  const planId = options.planId ?? options.eventData?.plan_ready?.planId;
  const { projectId, worktreeId } = options;
  // A run targets a plan when it carries a resolvable plan id AND is either a
  // `plan_ready`-typed run (desktop renderer + App Advisor convention) or a
  // Portal/web `runPipeline` call. Portal plan-ready commands now carry the
  // trigger name as well as `planId`; the source fallback remains for older
  // Portal commands and other plan-targeted dispatches.
  const targetsPlan =
    options.eventName === 'plan_ready' || options.initiationSource === 'portal';
  if (!targetsPlan || !planId || !projectId || !worktreeId) {
    return;
  }
  const initiationSource =
    options.initiationSource ??
    (options.eventName === 'plan_ready' ? 'user' : undefined);

  try {
    await approvePlanForPipelineRun({
      projectId,
      worktreeId,
      planId,
      executionId,
      approvedAt: new Date().toISOString(),
      ...(options.chatId !== undefined ? { chatId: options.chatId } : {}),
      ...(initiationSource !== undefined ? { initiationSource } : {}),
    });
  } catch (error) {
    // No worktree id is recorded here, honoring the app-diagnostics boundary;
    // the plan id alone is enough to triage without crossing into worktree
    // scope. The pipeline run itself already started successfully.
    getObservabilityService().recordAppDiagnostic({
      version: 1,
      timestamp: new Date().toISOString(),
      kind: 'implicit_plan_approval_failed',
      reason: `implicit plan approval failed (planId=${planId})`,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * `options` with each worktree it names by a saved, pre-UUID ID (the
 * worktree's old name) named by its current ID. An ID that names no
 * worktree is kept, so the start refuses it as before.
 */
function withCurrentWorktreeReferences(
  options: MainProcessExecutePipelineRequestOptions,
): MainProcessExecutePipelineRequestOptions {
  const { projectId } = options;
  if (projectId === undefined) return options;
  const current = (saved: string): string =>
    worktreeIdForSavedReference(projectId, saved);
  const { target } = options;
  return {
    ...options,
    ...(options.worktreeId !== undefined && {
      worktreeId: current(options.worktreeId),
    }),
    ...(options.definitionWorktreeId !== undefined && {
      definitionWorktreeId: current(options.definitionWorktreeId),
    }),
    ...(target?.scope === 'worktree' &&
      target.workspace_id === projectId && {
        target: { ...target, worktree_id: current(target.worktree_id) },
      }),
  };
}

interface StartPipelineExecutionArgs {
  pipeline: Pipeline;
  options: MainProcessExecutePipelineRequestOptions;
  getWindow: () => BrowserWindow | null;
  onEvent?: ExecutionOptions['onEvent'];
  onStepOutput?: ExecutionOptions['onStepOutput'];
  executionReservationClaimed?: boolean;
}

/** Every caller's start: the renderer, Remote Control, automations, hooks. */
export async function startPipelineExecutionFromMain(
  args: StartPipelineExecutionArgs,
): Promise<PipelineExecutionStartResult> {
  return startPipelineExecutionWithCurrentIds({
    ...args,
    options: withCurrentWorktreeReferences(args.options),
  });
}

async function startPipelineExecutionWithCurrentIds(
  args: StartPipelineExecutionArgs,
): Promise<PipelineExecutionStartResult> {
  const speedError = pipelineSpeedError(args.options.modelConfig);
  if (speedError) return { success: false, error: speedError };
  const recoveryRefusal = await installRecoveryRefusal(args.options.pipelineId);
  if (recoveryRefusal) return recoveryRefusal;
  if (
    args.options.pipelineFilePath === undefined &&
    args.options.sharedPipeline === undefined &&
    isLocalUserPipeline(args.options.pipelineId)
  ) {
    const markerRefusal = markerRecoveryRefusal(args.options.pipelineId);
    if (markerRefusal) return markerRefusal;
  }
  // CAN-7347: a deleted workflow never runs from a copy its caller still
  // holds.
  if (
    isRemovedSavedDefinition(
      args.options.pipelineId,
      args.options.pipelinePreferenceLocator,
    )
  )
    return DEFINITION_REMOVED_REFUSAL;
  // A global start is refused before any reservation, owner binding, scratch
  // folder, or watcher exists, including when its owner checks can't read.
  const globalRefusal = await preflightGlobalStart(args.pipeline, args.options);
  if (globalRefusal)
    return {
      success: false,
      error: globalRefusal.message,
      ...(globalRefusal.code !== undefined
        ? { errorCode: globalRefusal.code }
        : {}),
    };
  const { projectId, worktreeId } = args.options;
  const planId =
    args.options.planId ?? args.options.eventData?.plan_ready?.planId;
  if (planId && projectId && worktreeId) {
    const plan = await readTrackedPlanData({ projectId, worktreeId, planId });
    if (isCursorPlanExecutionUnavailable(plan)) {
      return { success: false, error: CURSOR_PLAN_EXECUTION_UNAVAILABLE };
    }
  }
  if (projectId && worktreeId) {
    return withWorkspaceTargetRuntimeStartReservation(
      projectId,
      worktreeId,
      () => startPipelineExecutionFromMainWithStartReservation(args),
    );
  }
  return startPipelineExecutionFromMainWithStartReservation(args);
}

async function startPipelineExecutionFromMainWithStartReservation(args: {
  pipeline: Pipeline;
  options: MainProcessExecutePipelineRequestOptions;
  getWindow: () => BrowserWindow | null;
  onEvent?: ExecutionOptions['onEvent'];
  onStepOutput?: ExecutionOptions['onStepOutput'];
  executionReservationClaimed?: boolean;
}): Promise<PipelineExecutionStartResult> {
  // Cowork and App Advisor runs are always directory-scoped at their
  // workspace root: without an explicit scope the executor infers `worktree`
  // from projectId+worktreeId (`inferExecutionScope`), which would route the
  // cowork `'home'` id or an App Advisor work-entry id into git worktree
  // target resolution ("Worktree target ... no longer exists"). Forcing here
  // covers every run source (renderer EXECUTE, portal, agent pipeline.run,
  // execution chains) at one choke point; projectId/worktreeId stay on the
  // options so `project_id`/`worktree_id` persist onto ExecutionState for
  // listing and watchers. Worktree-only pipelines then fail the executor's
  // own top-level scope gate with a scope error instead of a git one.
  const { options } = args;
  if (
    options.projectId !== undefined &&
    isWorkEntryWorkspace(options.projectId) &&
    options.cwd !== undefined
  ) {
    return startPipelineExecutionFromMainInternal({
      ...args,
      options: {
        ...options,
        scope: 'directory',
        target: { scope: 'directory', path: options.cwd },
      },
    });
  }
  return startPipelineExecutionFromMainInternal(args);
}

async function withReplayTargetRuntimeStartReservation<T>(
  state: ExecutionState,
  operation: () => Promise<T>,
): Promise<T> {
  if (state.project_id && state.worktree_id) {
    return withWorkspaceTargetRuntimeStartReservation(
      state.project_id,
      state.worktree_id,
      operation,
    );
  }
  return operation();
}

type RetryPipelineExecutionArgs = {
  executionId: string;
  portalCommandId?: string;
  getWindow: () => BrowserWindow | null;
  onEvent?: ExecutionOptions['onEvent'];
  onStepOutput?: ExecutionOptions['onStepOutput'];
};

type ReplayResult = PipelineExecutionStartResult;
type ReplayRefusal = Extract<ReplayResult, { success: false }>;

class PipelineReplayRefusal extends Error {
  constructor(readonly result: ReplayRefusal) {
    super(result.error);
  }
}

function replayRefusal(error: unknown): ReplayRefusal {
  if (error instanceof PipelineReplayRefusal) return error.result;
  const errorCode = sandboxAdmissionErrorCode(error);
  return {
    success: false,
    error: formatPipelineExecutionError(error),
    ...(errorCode !== undefined && { errorCode }),
  };
}

/**
 * Run a replay entry point's host side as a recovery control through core
 * and the local worker (CAN-4141), keeping its `{ success }` result.
 */
async function replayThroughLocalWorker(
  control: PipelineControlRequest,
  replay: (secrets: RedeemedExecutionSecrets) => Promise<ReplayResult>,
  /** Stays in the app for a run the daemon has (CAN-9910 S3). */
  appOnly = false,
): Promise<ReplayResult> {
  try {
    const stored = await readStoredPipelineExecution(
      control.params.executionId,
    );
    // A replay reads the definition's live supporting files.
    if (stored) {
      const refusal = await installRecoveryRefusal(stored.pipeline_id);
      if (refusal) return refusal;
      if (
        stored.shared_pipeline_source === undefined &&
        isLocalUserPipeline(stored.pipeline_id)
      ) {
        const markerRefusal = markerRecoveryRefusal(stored.pipeline_id);
        if (markerRefusal) return markerRefusal;
      }
      // CAN-7347: a retry or start-over of a deleted workflow's run.
      if (isRunOfRemovedSavedDefinition(stored))
        return DEFINITION_REMOVED_REFUSAL;
    }
    const secretBindings = await buildPipelineSecretBindings({
      workspaceId: stored?.project_id,
    });
    const { state } = await controlPipelineThroughLocalWorker(
      control,
      async (_control, _signal, secrets) => {
        const result = await replay(secrets);
        if (!result.success) throw new PipelineReplayRefusal(result);
        return { outcome: 'started', state: result.data };
      },
      'client',
      secretBindings,
      appOnly,
    );
    return { success: true, data: state };
  } catch (error) {
    return replayRefusal(error);
  }
}

/** Retry an execution's failed work in place, as a recovery control. */
export async function retryPipelineExecutionFromMain(
  args: RetryPipelineExecutionArgs,
): Promise<ReplayResult> {
  try {
    validateId(args.executionId, 'executionId');
  } catch (error) {
    return replayRefusal(error);
  }
  return replayThroughLocalWorker(
    {
      operation: 'worker.pipeline.execution.retry',
      params: {
        requestId: args.portalCommandId ?? randomUUID(),
        executionId: args.executionId,
        mode: 'failed_only',
      },
    },
    (secrets) => retryOnLocalWorker(args, secrets),
    // A Remote Control command keeps its receipt and event forwarding.
    Boolean(args.portalCommandId || args.onEvent || args.onStepOutput),
  );
}

/**
 * Split PR lockdown for an app replay (retry, matrix job retry, rerun):
 * these re-execute through the executor directly, bypassing the guarded
 * `startPipelineExecutionFromMain` chokepoint, so the worktree check is
 * applied here. Refuses while a split holds the run's worktree and, when it
 * does not, keeps a Split PR from locking it until the returned release
 * runs, which the caller does once the run has started (CAN-9910 S3, as the
 * daemon path holds it). A run stored without a scope is a worktree run when
 * it names one, as the executor infers it.
 */
function holdReplaySplitStarts(
  state: ExecutionState,
  operation: string,
): () => void {
  const { project_id: projectId, worktree_id: worktreeId } = state;
  if ((state.scope ?? 'worktree') !== 'worktree' || !projectId || !worktreeId)
    return () => undefined;
  return holdSplitStartsForWorkflowControl(projectId, worktreeId, operation);
}

async function retryOnLocalWorker(
  args: RetryPipelineExecutionArgs,
  secrets: RedeemedExecutionSecrets,
): Promise<ReplayResult> {
  const { executionId, getWindow } = args;
  let releaseResourceGuard: (() => void) | null = null;
  let ownsExecutionReservation = false;
  let releaseSplitStarts: (() => void) | undefined;
  try {
    const resourceGuard =
      getResourceMonitorService().reservePipelineExecutionStart();
    releaseResourceGuard = (): void => resourceGuard.release();

    validateId(executionId, 'executionId');
    if (hasActiveExecution(executionId)) {
      throw new Error(`Execution "${executionId}" is already running`);
    }

    reserveExecution(executionId);
    ownsExecutionReservation = true;
    releaseResourceGuard();
    releaseResourceGuard = null;
    const { runtime, state } = await loadExecutionForReplay(
      executionId,
      createMonitoredElectronExecutionRuntime(getWindow),
    );
    return await withReplayTargetRuntimeStartReservation(state, async () => {
      // Held until the retried run has started.
      releaseSplitStarts = holdReplaySplitStarts(
        state,
        'retrying a workflow execution',
      );
      const preferences = await readPreferencesFile();
      const cwd = await resolveStoredExecutionCwd(state);
      const baseBranchEnv = await buildReplayBaseBranchEnv(cwd, state);
      const pipelineRuntimeEnv = await resolvePipelineRuntimeEnv(
        state.project_id,
      );
      const authorization = await authorizePipelineReplay(state);
      const agentTerminalMode = await shouldUsePipelineAgentTerminalMode(
        getEffectivePipelinesMode(preferences),
      );
      const preferenceEnv = await buildPipelinePreferenceEnv(preferences);
      // CAN-9910: checked here and re-checked inside the executor under the
      // execution write lock immediately before atomic state installation.
      const admitStart = (): void =>
        assertWorkflowRunNotHeldNow(state.pipeline_id, state.initiator);
      admitStart();
      const handle = await pipelineExecutorControls.retry(executionId, {
        cwd,
        ...authorization,
        admitStart,
        agentTerminalMode,
        claudeWorkerStrictMcp: isClaudePipelineWorkerTurnedOff(preferences),
        env: {
          ...pipelineRuntimeEnv.env,
          ...preferenceEnv,
          ...baseBranchEnv,
        },
        repoPath: state.repo_path,
        ...(args.portalCommandId
          ? { portalCommandId: args.portalCommandId }
          : {}),
        secretEnv: Object.keys(secrets.env).length ? secrets.env : undefined,
        runtime,
        onEvent: args.onEvent,
        onStepOutput: args.onStepOutput,
      });
      trackExecutionWithAdvisor(
        handle,
        runtime,
        getWindow,
        undefined,
        executionId,
      );
      ownsExecutionReservation = false;
      return {
        success: true,
        data: handle.getState(),
      };
    });
  } catch (error) {
    releaseResourceGuard?.();
    if (ownsExecutionReservation) {
      releaseExecutionReservation(executionId);
    }
    return replayRefusal(error);
  } finally {
    releaseSplitStarts?.();
  }
}

/** Retry a matrix job or chosen variants, as a recovery control. */
export async function retryMatrixJobFromMain(args: {
  request: RetryMatrixJobRequest;
  getWindow: () => BrowserWindow | null;
}): Promise<ExecutionState> {
  const { request } = args;
  validateId(request.executionId, 'executionId');
  validatePipelineRuntimeIdentifier(request.jobId, 'jobId');
  for (const variantJobId of request.variantJobIds ?? []) {
    validatePipelineRuntimeIdentifier(variantJobId, 'variantJobId');
  }
  const stored = await readStoredPipelineExecution(request.executionId);
  const secretBindings = await buildPipelineSecretBindings({
    workspaceId: stored?.project_id,
  });
  const { state } = await controlPipelineThroughLocalWorker(
    {
      operation: 'worker.pipeline.matrixJob.retry',
      params: {
        requestId: randomUUID(),
        executionId: request.executionId,
        jobId: request.jobId,
        mode: request.mode,
        ...(request.variantJobIds?.length
          ? { variantJobIds: request.variantJobIds }
          : {}),
      },
    },
    async (_control, _signal, secrets) => ({
      outcome: 'started',
      state: await retryMatrixJobOnLocalWorker(args, secrets),
    }),
    'client',
    secretBindings,
  );
  return state;
}

async function retryMatrixJobOnLocalWorker(
  args: {
    request: RetryMatrixJobRequest;
    getWindow: () => BrowserWindow | null;
  },
  secrets: RedeemedExecutionSecrets,
): Promise<ExecutionState> {
  const { request, getWindow } = args;
  const retryKey = `${request.executionId}\0${request.jobId}`;
  if (
    activeMatrixRetryJobs.has(retryKey) ||
    hasActiveExecution(request.executionId)
  ) {
    throw new Error(
      encodeMatrixIpcErrorMessage(
        'matrix/retry-in-progress',
        `A retry is already in progress for job "${request.jobId}"`,
      ),
    );
  }
  activeMatrixRetryJobs.add(retryKey);
  let ownsReservation = false;
  let releaseResourceGuard: (() => void) | null = null;
  let releaseSplitStarts: (() => void) | undefined;
  try {
    const resourceGuard =
      getResourceMonitorService().reservePipelineExecutionStart();
    releaseResourceGuard = (): void => resourceGuard.release();
    reserveExecution(request.executionId);
    ownsReservation = true;
    releaseResourceGuard();
    releaseResourceGuard = null;
    const { runtime, state } = await loadExecutionForReplay(
      request.executionId,
      createMonitoredElectronExecutionRuntime(getWindow),
    );
    return await withReplayTargetRuntimeStartReservation(state, async () => {
      // Held until the retried job has started.
      releaseSplitStarts = holdReplaySplitStarts(
        state,
        'retrying a workflow matrix job',
      );
      prepareMatrixJobRetryState(structuredClone(state), request);
      const preferences = await readPreferencesFile();
      const cwd = await resolveStoredExecutionCwd(state);
      const baseBranchEnv = await buildReplayBaseBranchEnv(cwd, state);
      const pipelineRuntimeEnv = await resolvePipelineRuntimeEnv(
        state.project_id,
      );
      const authorization = await authorizePipelineReplay(state);
      const agentTerminalMode = await shouldUsePipelineAgentTerminalMode(
        getEffectivePipelinesMode(preferences),
      );
      const preferenceEnv = await buildPipelinePreferenceEnv(preferences);
      // CAN-9910: checked here and re-checked inside the executor under the
      // execution write lock immediately before atomic state installation.
      const admitStart = (): void =>
        assertWorkflowRunNotHeldNow(state.pipeline_id, state.initiator);
      admitStart();
      const handle = await pipelineExecutorControls.retryMatrixJob(request, {
        cwd,
        ...authorization,
        admitStart,
        agentTerminalMode,
        claudeWorkerStrictMcp: isClaudePipelineWorkerTurnedOff(preferences),
        env: {
          ...pipelineRuntimeEnv.env,
          ...preferenceEnv,
          ...baseBranchEnv,
        },
        repoPath: state.repo_path,
        secretEnv: Object.keys(secrets.env).length ? secrets.env : undefined,
        runtime,
      });
      trackExecutionWithAdvisor(handle, runtime, getWindow, () => {
        activeMatrixRetryJobs.delete(retryKey);
      });
      ownsReservation = false;
      return handle.getState();
    });
  } catch (error) {
    releaseResourceGuard?.();
    activeMatrixRetryJobs.delete(retryKey);
    if (ownsReservation) releaseExecutionReservation(request.executionId);
    throw error;
  } finally {
    releaseSplitStarts?.();
  }
}

/**
 * Cancel one matrix variant as a recovery control. A paused run the cancel
 * leaves ready to continue is resumed afterwards, as its own control.
 */
export async function cancelMatrixVariantFromMain(args: {
  request: CancelMatrixVariantRequest;
  getWindow: () => BrowserWindow | null;
}): Promise<ExecutionState> {
  const { request, getWindow } = args;
  validateId(request.executionId, 'executionId');
  validatePipelineRuntimeIdentifier(request.jobId, 'jobId');
  validatePipelineRuntimeIdentifier(request.variantJobId, 'variantJobId');
  let storedRun = false;
  const settlement = await controlPipelineThroughLocalWorker(
    {
      operation: 'worker.pipeline.matrixVariant.cancel',
      params: {
        requestId: randomUUID(),
        executionId: request.executionId,
        jobId: request.jobId,
        variantJobId: request.variantJobId,
      },
    },
    async () => {
      const settled = await cancelMatrixVariantOnLocalWorker(args);
      storedRun = settled.stored;
      return settled;
    },
    'client',
    [],
  );
  const { outcome, state: cancelled, resumeAfterCancel } = settlement;
  if (
    !resumeAfterCancel &&
    (!storedRun || outcome !== 'updated' || cancelled.status !== 'pending')
  )
    return cancelled;

  const runtime = createMonitoredElectronExecutionRuntime(getWindow);
  try {
    const resumed = await resumePipelineExecutionFromMain({
      executionId: request.executionId,
      initiationSource: 'automation',
      getWindow,
    });
    return resumed.state;
  } catch (error) {
    // The daemon already saved the pause. A refused Resume leaves that
    // record and its owner intact, with no second write from this process.
    if (resumeAfterCancel) throw error;
    const resumable = structuredClone(cancelled);
    resumable.status = 'paused';
    resumable.completed_at = undefined;
    beginExecutionPause(resumable);
    await saveExecutionState(resumable, runtime.executionsDir);
    emitExecutionEvent(getWindow, {
      executionId: resumable.id,
      type: 'execution.updated',
      state: resumable,
      timestamp: new Date().toISOString(),
    });
    throw error;
  }
}

/**
 * The local worker's side of a variant cancel: a live run cancels it in
 * place; otherwise the stored run records it (`stored`).
 */
async function cancelMatrixVariantOnLocalWorker(args: {
  request: CancelMatrixVariantRequest;
  getWindow: () => BrowserWindow | null;
}): Promise<PipelineControlSettlement & { stored: boolean }> {
  const { request, getWindow } = args;
  const active = getActiveExecutionHandle(request.executionId);
  if (active?.cancelMatrixVariant) {
    try {
      return {
        outcome: 'updated',
        stored: false,
        state: await active.cancelMatrixVariant(
          request.jobId,
          request.variantJobId,
        ),
      };
    } catch (error) {
      if (!(error instanceof MatrixExecutorInactiveError)) throw error;
      const latest = active.getState();
      if (
        ['success', 'failure', 'cancelled', 'skipped'].includes(
          latest.jobs[request.variantJobId]?.status ?? '',
        )
      ) {
        return { outcome: 'updated', stored: false, state: latest };
      }
    }
  }
  const runtime = createMonitoredElectronExecutionRuntime(getWindow);
  if (
    !tryReserveExecution(request.executionId, 'matrix-variant-cancellation')
  ) {
    throw new Error(
      encodeMatrixIpcErrorMessage(
        'matrix/running-variant-unowned',
        `Cannot cancel variant "${request.variantJobId}" while execution "${request.executionId}" is settling`,
      ),
    );
  }
  let cancelled: ExecutionState;
  try {
    const state = await loadExecutionState(
      request.executionId,
      runtime.executionsDir,
    );
    if (!state) throw new Error(`Execution "${request.executionId}" not found`);
    if (
      state.owner_pid !== undefined &&
      state.owner_pid !== process.pid &&
      !(await isKnownOrphanedExecution(state))
    ) {
      throw new Error(
        encodeMatrixIpcErrorMessage(
          'matrix/running-variant-unowned',
          `Cannot cancel variant "${request.variantJobId}" because execution "${request.executionId}" is owned by another process`,
        ),
      );
    }
    const variant = state.jobs[request.variantJobId];
    if (variant?.status === 'running') {
      throw new Error(
        encodeMatrixIpcErrorMessage(
          'matrix/running-variant-unowned',
          `Cannot cancel running variant "${request.variantJobId}" because its worker is not owned by this process`,
        ),
      );
    }
    cancelled = prepareMatrixVariantCancellation(
      structuredClone(state),
      request,
    );
    await saveExecutionState(cancelled, runtime.executionsDir);
    emitExecutionEvent(getWindow, {
      executionId: cancelled.id,
      type: 'execution.updated',
      state: cancelled,
      timestamp: new Date().toISOString(),
    });
  } finally {
    releaseExecutionReservation(
      request.executionId,
      'matrix-variant-cancellation',
    );
  }
  return { outcome: 'updated', stored: true, state: cancelled };
}

/**
 * A top-level global run works in its own scratch folder, ignoring any caller
 * cwd; every other run needs the caller's cwd.
 */
function resolveExecutionStartCwd(
  options: MainProcessExecutePipelineRequestOptions,
  executionsDir: string,
  executionId: string,
): MainProcessExecutePipelineRequestOptions & { cwd: string } {
  if (
    isTopLevelGlobalRun({
      scope: options.scope,
      parentExecutionId: undefined,
      projectId: options.projectId,
      worktreeId: options.worktreeId,
      target: options.target,
    })
  ) {
    if (options.pipelineFilePath !== undefined)
      throw new Error(
        "Project pipelines aren't available in a run with no project",
      );
    // A run with no project resolves no project actions or pipelines, so a
    // caller's project root is dropped along with its cwd.
    const globalOptions = {
      ...options,
      cwd: getGlobalExecutionWorkspaceDir(executionsDir, executionId),
    };
    delete globalOptions.repoPath;
    return globalOptions;
  }
  if (options.cwd === undefined)
    throw new Error('Workflow unavailable (unsupported-target)');
  return { ...options, cwd: options.cwd };
}

/** Who started a run when its trusted caller recorded no initiator. */
function initiatorFromSource(
  source: UsageInitiationSource | undefined,
): PipelineExecutionInitiator {
  switch (source) {
    case 'hook':
      return { kind: 'hook' };
    case 'portal':
      return { kind: 'portal' };
    case 'app_advisor':
      return { kind: 'app_advisor' };
    case 'automation':
      // The automation service always records its own initiator; never
      // invent an automation id here.
      logMainProcessWarn(
        '[pipelines] automation run started without an initiator; recording it as user',
      );
      return { kind: 'user' };
    default:
      return { kind: 'user' };
  }
}

/**
 * CAN-10644: whether `automationId` is a stored schedule that runs
 * `pipelineId` in `projectId`'s Bot home and is that Bot's own
 * (`botHomeScheduleRefusal`), of a workflow no other agent changed last
 * (`botHomeWorkflowRefusal`).
 */
async function isBotHomeScheduleStart(
  automationId: string,
  projectId: string,
  pipelineId: string,
): Promise<boolean> {
  const [
    { getAutomationsService },
    { botHomeScheduleRefusal, botHomeWorkflowRefusal },
    { pipelineAutomationWorkspaceId },
  ] = await Promise.all([
    import('../automations/service'),
    import('../automations/bot-home-schedule'),
    import('@canopy/desktop-shared/lib/automation-pipeline-target'),
  ]);
  const activity =
    await getAutomationsService().findActivityForBackgroundAuthorization(
      automationId,
    );
  return (
    activity !== undefined &&
    activity.action.type === 'worktree_pipeline' &&
    activity.action.pipelineId === pipelineId &&
    pipelineAutomationWorkspaceId(activity.action) === projectId &&
    botHomeScheduleRefusal(activity) === null &&
    botHomeWorkflowRefusal(activity) === null
  );
}

/** Bind caller locators to trusted workspace roots before reading pipeline content. */
async function resolvePipelineDispatchProject(
  options: MainProcessExecutePipelineRequestOptions & { cwd: string },
): Promise<string | undefined> {
  if (
    options.scope === 'global' &&
    !options.projectId &&
    !options.worktreeId &&
    (!options.target || options.target.scope === 'global')
  )
    return undefined;
  try {
    const { readAllSidebarItems } = await import('../lib/sidebar-items');
    const { getCoworkWorkspaceRootDir } = await import('../lib/paths');
    const target = options.target;
    const projectId =
      options.projectId ??
      (target?.scope === 'worktree' ? target.workspace_id : undefined);
    const worktreeId =
      options.worktreeId ??
      (target?.scope === 'worktree' ? target.worktree_id : undefined);
    if (projectId) validateId(projectId, 'projectId');
    if (worktreeId) validateId(worktreeId, 'worktreeId');
    if (
      target?.scope === 'worktree' &&
      (target.workspace_id !== projectId || target.worktree_id !== worktreeId)
    )
      throw new Error('Inconsistent target');
    const cwd = await realpath(options.cwd);
    if (
      target &&
      target.scope !== 'global' &&
      (await realpath(target.path)) !== cwd
    )
      throw new Error('Inconsistent path');
    const repoPath = options.repoPath ? await realpath(options.repoPath) : cwd;
    // CAN-10644: a custom Bot's home is no sidebar project. Only a
    // schedule's own run of a saved workflow starts there: the initiator
    // names a stored schedule that is this Bot's own home schedule of this
    // workflow (`botHomeScheduleRefusal`, which the automations service also
    // applies at save and run). A person's, Remote Control's, a hook's or an
    // agent's start, another schedule's, and a workflow file read from the
    // home, are refused below as before. A run that stays in that Bot's own
    // guarded home is checked with no project target, as agent and skill
    // context checks treat a Bot.
    const initiator = options.initiator;
    if (
      projectId &&
      isCustomBotProject(projectId) &&
      !worktreeId &&
      options.initiationSource === 'automation' &&
      initiator?.kind === 'automation' &&
      options.pipelineFilePath === undefined &&
      (await isBotHomeScheduleStart(
        initiator.automationId,
        projectId,
        options.pipelineId,
      ))
    ) {
      const { guardBotEntry } = await import('../bots/bot-entry-guard');
      const { getBotHomeDirForProjectId } = await import('../lib/paths');
      await guardBotEntry(projectId, [cwd, repoPath]);
      const home = await realpath(getBotHomeDirForProjectId(projectId));
      if (!isPathInside(home, cwd) || !isPathInside(home, repoPath))
        throw new Error('Unresolved target');
      return undefined;
    }
    const projects = new Set<string>();
    for (const item of (await readAllSidebarItems()).items) {
      if (projectId && item.id !== projectId) continue;
      const roots: string[] = [];
      if (worktreeId) {
        if (
          item.type !== 'cowork' &&
          !isWorkEntryWorkspace(item.id) &&
          !item.worktrees.some((entry) => entry.uuid === worktreeId)
        )
          continue;
        roots.push(resolveWorktreeCwd(item.id, worktreeId));
      } else {
        if (item.type === 'cowork')
          roots.push(getCoworkWorkspaceRootDir(item.id));
        if (item.externalPath) roots.push(item.externalPath);
        if (item.type === 'single-repo') roots.push(item.repoPath);
        if (item.type === 'multi-repo') {
          if (item.sourceRepoPath) roots.push(item.sourceRepoPath);
          roots.push(...item.repos.map((repo) => repo.repoPath));
        }
        if (item.type !== 'cowork')
          roots.push(
            ...item.worktrees.map((entry) =>
              resolveWorktreeCwd(item.id, entry.uuid),
            ),
          );
      }
      for (const root of roots) {
        const canonicalRoot = await realpath(root).catch(() => undefined);
        if (
          canonicalRoot &&
          isPathInside(canonicalRoot, cwd) &&
          isPathInside(canonicalRoot, repoPath)
        )
          projects.add(item.id);
      }
    }
    if (projects.size !== 1) throw new Error('Unresolved target');
    return Array.from(projects)[0];
  } catch {
    throw new Error('Workflow unavailable (unsupported-target)');
  }
}

async function startPipelineExecutionFromMainInternal(args: {
  pipeline: Pipeline;
  options: MainProcessExecutePipelineRequestOptions;
  getWindow: () => BrowserWindow | null;
  onEvent?: ExecutionOptions['onEvent'];
  onStepOutput?: ExecutionOptions['onStepOutput'];
  executionReservationClaimed?: boolean;
}): Promise<PipelineExecutionStartResult> {
  let releaseResourceGuard: (() => void) | null = null;
  const executionId = args.options.executionId ?? createPipelineExecutionId();
  let releaseStartReservation = false;
  let sharedPipelineSource: SharedPipelineExecutionSource | undefined;
  try {
    if (args.executionReservationClaimed) {
      if (!isExecutionReservedBy(executionId, 'pipeline-start')) {
        throw new Error(`Execution "${executionId}" is already running`);
      }
      releaseStartReservation = true;
    } else {
      if (!tryReserveExecution(executionId)) {
        throw new Error(`Execution "${executionId}" is already running`);
      }
      releaseStartReservation = true;
    }

    // Split PR lockdown: refuse a worktree-scoped pipeline start while a split
    // is in progress for that worktree. Non-worktree scopes and executions
    // without a resolved worktree target are unaffected.
    if (
      args.options.scope === 'worktree' &&
      args.options.projectId &&
      args.options.worktreeId
    ) {
      assertNotSplitLocked(
        args.options.projectId,
        args.options.worktreeId,
        'running a workflow',
      );
    }

    const resourceGuard =
      getResourceMonitorService().reservePipelineExecutionStart();
    releaseResourceGuard = (): void => resourceGuard.release();

    const runtime = createMonitoredElectronExecutionRuntime(args.getWindow);
    const options = resolveExecutionStartCwd(
      args.options,
      runtime.executionsDir,
      executionId,
    );
    const {
      pipelineFilePath: requestedPipelineFilePath,
      sharedPipeline,
      automationPipelinePackage,
      requestedOwner,
      expectedRevision: requestedExpectedRevision,
      requireSentDefinition,
      definitionWorktreeId,
      personTakeover,
      ...executionOptions
    } = options;
    // A share has no local document to check (CAN-7513).
    if (
      requestedExpectedRevision !== undefined &&
      sharedPipeline !== undefined
    ) {
      return { success: false, error: PIPELINE_REVISION_CHANGED_MESSAGE };
    }
    // A run chosen against another worktree's copy of a project workflow
    // runs that copy, checked as it is read (CAN-7513). It then runs as the
    // definition, with no file of its own in this worktree, as a queued
    // Home run does.
    const fromCheckout =
      definitionWorktreeId === undefined
        ? null
        : await readCheckedDefinitionFromWorktree({
            projectId: args.options.projectId,
            worktreeId: definitionWorktreeId,
            pipelineId: executionOptions.pipelineId,
            filePath: requestedPipelineFilePath,
            expectedRevision: requestedExpectedRevision,
            sharedPipeline: sharedPipeline !== undefined,
          });
    if (fromCheckout !== null && 'error' in fromCheckout) {
      return { success: false, error: fromCheckout.error };
    }
    const pipelineFilePath =
      fromCheckout === null ? requestedPipelineFilePath : undefined;
    const expectedRevision =
      fromCheckout === null ? requestedExpectedRevision : undefined;
    const resourceContextSnapshot = pipelineResourceContextEnabled()
      ? await pipelineContextSnapshot()
      : undefined;
    const capturedExecutionContext = backgroundExecutionContextEnabled()
      ? await captureBackgroundExecutionContext()
      : undefined;
    const capturedContext = capturedExecutionContext
      ? parseWorkspaceContext(capturedExecutionContext)
      : null;
    const foregroundSource =
      executionOptions.initiationSource === undefined ||
      executionOptions.initiationSource === 'user' ||
      executionOptions.initiationSource === 'app_advisor' ||
      executionOptions.initiationSource === 'portal';
    const foregroundOrgDispatch =
      capturedContext?.kind === 'organization' && foregroundSource;
    const topLevelGlobal = isTopLevelGlobalRun({
      scope: options.scope,
      parentExecutionId: undefined,
      projectId: options.projectId,
      worktreeId: options.worktreeId,
      target: options.target,
    });
    // A person's global run takes a saved or chosen owner, never the
    // selected organization.
    const personGlobalStart = topLevelGlobal && isPersonStart(options);
    // An automation with no project has no dispatch gate that knows its
    // folder; its final authorization runs here once that folder exists.
    const globalAutomationRun =
      topLevelGlobal &&
      executionOptions.initiationSource === 'automation' &&
      !sharedPipeline &&
      backgroundExecutionContextEnabled();
    const targetProjectId = pipelineResourceContextEnabled()
      ? await resolvePipelineDispatchProject(options)
      : options.projectId;
    let executionResource: ResourceContextInput['resource'] | undefined;
    const storedPipelineId =
      pipelineResourceContextEnabled() &&
      args.options.pipelineId &&
      !sharedPipeline &&
      !pipelineFilePath &&
      fromCheckout === null
        ? args.options.pipelineId
        : undefined;
    const storedCurated =
      (executionOptions.pipelinePreferenceLocator?.type === 'stored' &&
        executionOptions.pipelinePreferenceLocator.source === 'curated') ||
      storedPipelineId?.startsWith('curated:') === true;
    // A global run's definition is authorized against its owner once that is
    // resolved below, never the selected navigation context.
    if (storedPipelineId !== undefined && !topLevelGlobal) {
      await assertStoredPipelineContext(storedPipelineId, targetProjectId);
      if (foregroundOrgDispatch && !storedCurated)
        executionResource = await readStoredPipelineContext(storedPipelineId);
    }
    let pipelineContent = fromCheckout?.pipeline ?? args.pipeline;
    let authorizedPipeline = args.pipeline;
    // A checked copy keeps its own file's context: child workflows, assets
    // and preferences resolve next to the file attached, and the run's
    // worktree is only its working directory (CAN-7513).
    let pipelineFileDir: string | undefined =
      fromCheckout === null ? undefined : path.dirname(fromCheckout.filePath);
    let pipelinePreferenceLocator =
      executionOptions.pipelinePreferenceLocator ??
      (pipelineFilePath
        ? { type: 'file' as const, value: path.resolve(pipelineFilePath) }
        : fromCheckout !== null
          ? {
              type: 'file' as const,
              value: path.resolve(fromCheckout.filePath),
            }
          : undefined);
    let projectPipelineSourcePath: string | undefined =
      fromCheckout === null ? undefined : path.resolve(fromCheckout.filePath);
    let curatedPipelineSource: ExecutionOptions['curatedPipelineSource'];
    let curatedPipelinePackage: ExecutionOptions['pipelinePackage'];
    let sharedPipelinePackage: ExecutionOptions['pipelinePackage'];

    const curatedId =
      pipelinePreferenceLocator?.type === 'stored' &&
      pipelinePreferenceLocator.source === 'curated'
        ? pipelinePreferenceLocator.value
        : executionOptions.pipelineId.startsWith('curated:')
          ? executionOptions.pipelineId
          : undefined;
    if (curatedId && expectedRevision !== undefined) {
      return { success: false, error: PIPELINE_REVISION_CHANGED_MESSAGE };
    }
    if (curatedId) {
      // A curated run executes the revision core reads and validates, with
      // the package that same read installed, never the caller's copy.
      const admitted = await admitCuratedRunDefinition(curatedId);
      const managed = admitted.managed;
      if (
        pipelinePreferenceLocator?.type === 'stored' &&
        pipelinePreferenceLocator.source === 'curated' &&
        pipelinePreferenceLocator.contentHash !== undefined &&
        `sha256:${pipelinePreferenceLocator.contentHash}` !==
          admitted.definition.checksum
      ) {
        throw new Error(
          'This curated workflow changed after you opened it. Reopen the launch dialog to review its updated inputs and try again.',
        );
      }
      if (
        managed.info.curatedKey &&
        managed.info.curatedContentHash &&
        managed.info.curatedRevision &&
        managed.info.filePath
      ) {
        curatedPipelineSource = {
          key: managed.info.curatedKey,
          contentHash: managed.info.curatedContentHash,
          revision: managed.info.curatedRevision,
          cachedPipelinePath: managed.info.filePath,
        };
      }
      if (
        !getTriggerTypes(admitted.pipeline.on).includes(
          executionOptions.eventName ?? 'dispatch',
        )
      ) {
        throw new Error(
          'This curated workflow no longer supports the selected trigger. Reopen the launch dialog and choose another workflow.',
        );
      }
      pipelineContent = admitted.pipeline;
      curatedPipelinePackage = admitted.pipelinePackage;
      pipelineFileDir = managed.info.filePath
        ? path.dirname(managed.info.filePath)
        : undefined;
      pipelinePreferenceLocator = {
        type: 'stored',
        source: 'curated',
        value: managed.info.id,
        ...(managed.info.curatedContentHash
          ? { contentHash: managed.info.curatedContentHash }
          : {}),
      };
      executionResource = { owner: { type: 'system' } };
    }

    if (!curatedId && sharedPipeline) {
      // A global run's owner is already known here: an agent's binding, or
      // the person's choice, since a shared definition has no saved owner.
      // Its definition is authorized against that owner, not navigation.
      const globalOwner = topLevelGlobal
        ? (executionOptions.executionContext ??
          (personGlobalStart ? requestedOwner : undefined))
        : undefined;
      const sharedExecutionContext =
        executionOptions.initiationSource === 'hook' ||
        executionOptions.initiationSource === 'automation'
          ? executionOptions.executionContext
          : globalOwner;
      const cachedSharedPipeline = await cacheSharedPipelineForExecution({
        serverId: sharedPipeline.serverId,
        remoteId: sharedPipeline.remoteId,
        installPin: sharedPipeline.installPin,
        projectId: targetProjectId,
        runtime,
        executionId,
        ...(sharedExecutionContext !== undefined
          ? { executionContext: sharedExecutionContext }
          : {}),
      });
      sharedPipelineSource = cachedSharedPipeline.sharedPipelineSource;
      pipelineContent = cachedSharedPipeline.pipeline;
      executionResource = { owner: cachedSharedPipeline.owner };
      if (
        (executionOptions.initiationSource === 'hook' ||
          executionOptions.initiationSource === 'automation') &&
        backgroundExecutionContextEnabled()
      ) {
        authorizedPipeline = pipelineContent;
        const authorizations: Array<
          NonNullable<ExecutionOptions['childPipelineAuthorizations']>[number]
        > = [];
        const decision = await authorizeBackgroundExecution(
          executionOptions.executionContext,
          pipelineContextResources(
            authorizedPipeline,
            cachedSharedPipeline.owner,
            {
              cwd: executionOptions.cwd,
              repoPath: executionOptions.repoPath,
              getProjectPipelinesDirCandidates,
              pipelineId: executionOptions.pipelineId,
              pipelinePreferenceLocator: buildSharedPipelinePreferenceLocator(
                sharedPipeline.serverId,
                sharedPipeline.remoteId,
              ),
              pluginCollectionPreferences:
                executionOptions.pluginCollectionPreferences,
              modelAliasPreferences: executionOptions.modelAliasPreferences,
            },
            sharedPipeline.remoteId,
          ),
          // A run with no project authorizes against no project, never an
          // empty project id.
          options.scope === 'global' && !executionOptions.projectId
            ? { scope: 'global' }
            : {
                projectId: executionOptions.projectId ?? '',
                worktreeId: executionOptions.worktreeId,
              },
          authorizations,
        );
        if (!decision.allow)
          throw new Error(
            decision.transient
              ? backgroundExecutionRetryMessage('run')
              : backgroundExecutionDeniedMessage(decision.reason, {
                  ...(decision.subject ? { subject: decision.subject } : {}),
                }),
          );
        executionOptions.childPipelineAuthorizations = authorizations;
      }

      sharedPipelinePackage = cachedSharedPipeline.pipelinePackage;
      pipelinePreferenceLocator = buildSharedPipelinePreferenceLocator(
        sharedPipeline.serverId,
        sharedPipeline.remoteId,
      );
    }

    // A checked copy from another worktree is that worktree's project file:
    // it is authorized as one, in the run's project (CAN-7513).
    if (fromCheckout !== null && fromCheckout.resource !== undefined) {
      if (args.options.projectId !== targetProjectId)
        throw new Error('Workflow unavailable (unsupported-target)');
      executionResource = fromCheckout.resource;
    }
    if (!curatedId && !sharedPipeline && pipelineFilePath) {
      if (pipelineResourceContextEnabled()) {
        const { owner, projectId } = await authorizeProjectPipelineRequest({
          id: options.pipelineId,
          cwd: options.repoPath ?? options.cwd,
          filePath: pipelineFilePath,
        });
        if (projectId !== targetProjectId)
          throw new Error('Workflow unavailable (unsupported-target)');
        executionResource = { owner };
        try {
          await assertPipelineContext({ owner }, targetProjectId);
        } catch (error) {
          // The owner is trusted here; an incompatible execution target is a context mismatch.
          if (
            error instanceof Error &&
            error.message === 'Workflow unavailable (unsupported-target)'
          )
            throw new Error('Workflow unavailable (context-mismatch)');
          throw error;
        }
      }
      const rootCwd = options.repoPath ?? options.cwd;
      const validated = await validateProjectPipelineAccess({
        id: options.pipelineId,
        cwd: rootCwd,
        filePath: pipelineFilePath,
      }).catch((error: unknown): never => {
        if (pipelineResourceContextEnabled())
          throw new Error('Workflow unavailable (unsupported-target)');
        throw error;
      });
      if (!validated.success) {
        if (pipelineResourceContextEnabled())
          throw new Error('Workflow unavailable (unsupported-target)');
        return validated;
      }

      if (pipelineResourceContextEnabled()) {
        try {
          const { projectId, worktreeId } = args.options;
          if (!projectId) throw new Error('Missing target');
          // A project-folder run has no worktree: its cwd, which its directory
          // target must name, has to stay inside the project root authorized
          // above.
          const { target } = args.options;
          const projectFolderRun =
            !worktreeId &&
            args.options.scope === 'directory' &&
            (target === undefined ||
              (target.scope === 'directory' &&
                path.resolve(target.path) === path.resolve(options.cwd)));
          if (!worktreeId && !projectFolderRun)
            throw new Error('Missing target');
          let canonicalCwd = options.cwd;
          if (worktreeId) {
            validateId(worktreeId, 'worktreeId');
            canonicalCwd = resolveWorktreeCwd(projectId, worktreeId);
          }
          if (
            !isPathInside(canonicalCwd, validated.data.rootDir) ||
            !isPathInside(validated.data.rootDir, validated.data.filePath) ||
            (projectFolderRun && !isPathInside(rootCwd, canonicalCwd))
          )
            throw new Error('Outside target');
          const [realCwd, realRoot, realFile, realProjectRoot] =
            await Promise.all([
              realpath(canonicalCwd),
              realpath(validated.data.rootDir),
              realpath(validated.data.filePath),
              realpath(rootCwd),
            ]);
          if (
            !isPathInside(realCwd, realRoot) ||
            !isPathInside(realRoot, realFile) ||
            (projectFolderRun && !isPathInside(realProjectRoot, realCwd))
          )
            throw new Error('Outside target');
        } catch {
          throw new Error('Workflow unavailable (unsupported-target)');
        }
      }

      // One read: the bytes checked are the bytes that run (CAN-7513).
      const read = await readPipelineFileWithRevision(validated.data.filePath);
      if (
        expectedRevision !== undefined &&
        read.revision !== expectedRevision
      ) {
        return { success: false, error: PIPELINE_REVISION_CHANGED_MESSAGE };
      }
      pipelineContent = parsePipelineText(read.text);
      pipelineFileDir = path.dirname(validated.data.filePath);
      projectPipelineSourcePath = path.resolve(validated.data.filePath);
    }

    const runContextResources = (): ReturnType<
      typeof pipelineContextResources
    > => {
      const resources = pipelineContextResources(
        pipelineContent,
        executionResource?.owner ?? { shareScope: 'private' },
        {
          cwd: executionOptions.cwd,
          // A checked copy's children resolve in its own checkout, as the
          // executor resolves them from its source (CAN-7513).
          repoPath: fromCheckout?.sourceCwd ?? executionOptions.repoPath,
          getProjectPipelinesDirCandidates,
          pipelineId: executionOptions.pipelineId,
          pipelineFileDir,
          pipelinePreferenceLocator,
          pluginCollectionPreferences:
            executionOptions.pluginCollectionPreferences,
          modelAliasPreferences: executionOptions.modelAliasPreferences,
        },
        sharedPipeline?.remoteId,
      );
      if (executionResource?.provenance && resources[0])
        resources[0].provenance = executionResource.provenance;
      return resources;
    };
    // Every top-level run records its owner. A foreground run with an
    // organization owner, selected or derived, is authorized against it the
    // way a background run is.
    const authorizeForegroundOrganizationRun = async (
      ownerContext: string,
    ): Promise<void> => {
      // Foreground runs may contain a run-pipeline step with its own cwd or
      // directory target. Those children are resolved at execution time; the
      // persisted org context makes every replay reauthorize them afresh.
      const topLevelResources = runContextResources().filter(
        (resource) => resource.childPipeline === undefined,
      );
      const destinationProjectId =
        executionOptions.projectId ?? targetProjectId;
      const decision = await authorizeBackgroundExecution(
        ownerContext,
        topLevelResources,
        destinationProjectId
          ? {
              projectId: destinationProjectId,
              worktreeId: executionOptions.worktreeId,
            }
          : { scope: 'global' },
      );
      if (!decision.allow)
        throw new Error(
          decision.transient
            ? backgroundExecutionRetryMessage('run')
            : backgroundExecutionDeniedMessage(decision.reason, {
                ...(decision.subject ? { subject: decision.subject } : {}),
              }),
        );
      executionOptions.allowUnverifiedForegroundChildren = true;
    };
    // The automation's owner authorizes its definition and run-pipeline
    // children in its own folder, as the dispatch gate does for a project run.
    const authorizeGlobalAutomationRun = async (
      ownerContext: string,
    ): Promise<void> => {
      const authorizations: Array<
        NonNullable<ExecutionOptions['childPipelineAuthorizations']>[number]
      > = [];
      const decision = await authorizeBackgroundExecution(
        ownerContext,
        runContextResources(),
        { scope: 'global' },
        authorizations,
      );
      if (!decision.allow)
        throw new Error(
          decision.transient
            ? backgroundExecutionRetryMessage('run')
            : backgroundExecutionDeniedMessage(decision.reason, {
                ...(decision.subject ? { subject: decision.subject } : {}),
              }),
        );
      executionOptions.childPipelineAuthorizations = authorizations;
    };
    let userPipelineId = curatedId
      ? undefined
      : localUserPipelineIdForRequest({
          pipelineId: executionOptions.pipelineId,
          pipelineFilePath,
          pipelinePreferenceLocator,
          sharedPipeline,
        });
    const ownerResult = await resolveExecutionOwnerContext({
      // A foreground dispatch in a selected organization binds to it; a
      // global run keeps its saved or chosen owner instead.
      explicit:
        executionOptions.executionContext ??
        (foregroundOrgDispatch && !topLevelGlobal
          ? capturedExecutionContext
          : undefined),
      captured: capturedExecutionContext,
      scope: executionOptions.scope,
      parentExecutionId: undefined,
      projectId: executionOptions.projectId ?? targetProjectId,
      worktreeId: executionOptions.worktreeId,
      target: executionOptions.target,
      userPipelineId,
      ...(personGlobalStart ? { person: { requestedOwner } } : {}),
    });
    if ('refusal' in ownerResult)
      throw ownerResult.code !== undefined
        ? new PipelineNowOwnedError()
        : new Error(ownerResult.refusal);
    const ownerContext = parseWorkspaceContext(ownerResult.owner);
    if (!ownerContext)
      throw new Error(backgroundExecutionDeniedMessage('unsupported-target'));
    let admittedDocument: string | undefined;
    // A stored run executes the definition core validates, never the copy
    // its caller sent; an id core doesn't know is an inline definition. Only
    // a source main has itself loaded above opts out, never a caller's
    // preference locator. A global run's definition is read for its owner,
    // any other through the navigation context its start was checked in.
    if (
      !curatedId &&
      !sharedPipeline &&
      !pipelineFilePath &&
      !executionOptions.pipelineId.startsWith('project--') &&
      !isSharedPipelineLocalId(executionOptions.pipelineId)
    ) {
      const admitted = await admitStoredRunDefinition(
        executionOptions.pipelineId,
        topLevelGlobal
          ? { owner: ownerResult.owner }
          : targetProjectId === undefined
            ? {}
            : { projectId: targetProjectId },
      );
      if (admitted) {
        pipelineContent = admitted.pipeline;
        admittedDocument = admitted.definition.document;
        if (admitted.definition.source === 'user')
          userPipelineId = executionOptions.pipelineId;
      } else if (requireSentDefinition === true) {
        // A checked stored workflow that no longer exists doesn't run from
        // the copy queued for it (CAN-7513).
        return { success: false, error: PIPELINE_REVISION_CHANGED_MESSAGE };
      } else if (
        // A delete since the check above, as between a hook or automation's
        // read of the workflow and this start.
        isRemovedSavedDefinition(
          executionOptions.pipelineId,
          executionOptions.pipelinePreferenceLocator,
        )
      ) {
        throw new PipelineDefinitionRemovedError();
      }
    }
    // CAN-10644: a run in a custom Bot's home is checked again here, on the
    // definition core just admitted, which is what runs: the initiator still
    // names this Bot's own home schedule of a workflow no other agent wrote
    // last, and the definition runs no child workflow. The author is read
    // after the admission: a write that lands before this read is refused
    // by its new author, or by its pending marker while that author isn't
    // recorded yet; a write after it doesn't change the admitted definition.
    if (
      options.projectId !== undefined &&
      isCustomBotProject(options.projectId) &&
      options.worktreeId === undefined
    ) {
      // No other start names a custom Bot's project without a task: agents'
      // `pipeline.run` refuses a Bot project, a run in a Bot's work entry
      // names the entry, and the automations service sends only a sidebar
      // Chat project to its project-folder runs. Retry and resume of an
      // admitted run don't start here: they replay that run's snapshot,
      // under its stored Bot path guard. Imported lazily, as the other
      // automations reads here.
      const { BOT_HOME_START_REFUSAL, botHomeChildWorkflowRefusal } =
        await import('../automations/bot-home-schedule');
      const initiator = executionOptions.initiator;
      // The dispatch check in `resolvePipelineDispatchProject` is an early
      // filter; this check, on the admitted definition, is the one that holds.
      const startAllowed =
        executionOptions.initiationSource === 'automation' &&
        initiator?.kind === 'automation' &&
        pipelineFilePath === undefined &&
        sharedPipeline === undefined &&
        curatedId === undefined &&
        (await isBotHomeScheduleStart(
          initiator.automationId,
          options.projectId,
          executionOptions.pipelineId,
        ));
      const refusal = startAllowed
        ? botHomeChildWorkflowRefusal(pipelineContent)
        : BOT_HOME_START_REFUSAL;
      if (refusal !== null) return { success: false, error: refusal };
    }
    // CAN-9550: asked of the text just admitted, before the run binds an
    // owner or records anything (see `reviewHeldWorkflowRefusal`).
    if (userPipelineId !== undefined) {
      const held = await storedReviewHoldRefusal(userPipelineId);
      if (held !== undefined) return { success: false, error: held };
      if (isPipelineHeldFailClosed(userPipelineId))
        return { success: false, error: SCHEDULE_FAIL_CLOSED_RUN_MESSAGE };
      await whenRollbackDisabledLoaded();
      if (hasRollbackDisabledForPipeline(userPipelineId)) {
        const { getAutomationsService } =
          await import('../automations/service');
        const activities = await getAutomationsService()
          .allActivities()
          .catch(() => undefined);
        if (
          activities === undefined ||
          isRollbackDisabledActive(activities, [], [userPipelineId])
        )
          return { success: false, error: SCHEDULE_FAIL_CLOSED_RUN_MESSAGE };
      }
    }
    // A run chosen at a revision runs only that revision: a project file was
    // checked as it was read; a stored run is checked on the document core
    // admitted, and an inline one has nothing to check (CAN-7513).
    if (
      expectedRevision !== undefined &&
      !pipelineFilePath &&
      (admittedDocument === undefined ||
        pipelineDocumentRevision(admittedDocument) !== expectedRevision)
    ) {
      return { success: false, error: PIPELINE_REVISION_CHANGED_MESSAGE };
    }
    // The caller checked the definition it sent; one main admits in its
    // place must be the same (CAN-7513).
    if (
      requireSentDefinition === true &&
      JSON.stringify(pipelineContent) !== JSON.stringify(args.pipeline)
    ) {
      return { success: false, error: PIPELINE_REVISION_CHANGED_MESSAGE };
    }
    if (storedPipelineId !== undefined && topLevelGlobal) {
      const resource = await readStoredPipelineContext(
        storedPipelineId,
        ownerResult.owner,
      );
      await assertPipelineContext(resource, undefined, ownerResult.owner);
      if (!storedCurated) executionResource = resource;
    }
    if (foregroundSource && ownerContext.kind === 'organization') {
      // The selected context is one the account is in; any other owner is
      // checked before it is trusted.
      if (
        ownerResult.owner !== capturedExecutionContext &&
        !(await accountMayRunIn(ownerContext))
      )
        throw new Error(backgroundExecutionDeniedMessage('access-removed'));
      await authorizeForegroundOrganizationRun(ownerResult.owner);
    }
    if (globalAutomationRun)
      await authorizeGlobalAutomationRun(ownerResult.owner);
    if (ownerResult.bindUserPipelineId !== undefined) {
      // A person's first choice binds a legacy unowned pipeline once the run
      // is authorized. The binding is an ownership decision, so it persists
      // even if the start later fails.
      await bindUnownedUserPipeline(
        ownerResult.bindUserPipelineId,
        ownerResult.owner,
      );
    }
    executionOptions.executionContext = ownerResult.owner;
    const initiator =
      executionOptions.initiator ??
      initiatorFromSource(executionOptions.initiationSource);
    executionOptions.initiator = initiator;
    if (userPipelineId !== undefined) {
      const markerRefusal = markerRecoveryRefusal(userPipelineId);
      if (markerRefusal) return markerRefusal;
    }
    // CAN-7228: a person's takeover holds only for their own pipeline, at
    // the stamp it was read with, when the definition admitted above is
    // exactly the content they saved; any other write fails it.
    if (
      personTakeover !== undefined &&
      executionOptions.agentOrigin === undefined &&
      (userPipelineId !== personTakeover.pipelineId ||
        !personTakeoverHolds(
          personTakeover.pipelineId,
          personTakeover.personAuthoredAt,
          nativeGrantContentHash(pipelineContent),
        ))
    ) {
      executionOptions.agentOrigin = personTakeover.agentOrigin;
      executionOptions.botModeOrigins = unionStoredBotModeOrigins(
        executionOptions.botModeOrigins,
        personTakeover.botModeOrigins,
      );
    }
    // A workflow assistant author is the person's, so neither this run nor a
    // child run it starts depends on that chat.
    const initiatorChat =
      initiator.kind === 'agent' || initiator.kind === 'app_advisor'
        ? initiator.chat
        : undefined;
    const workflowAuthor =
      executionOptions.agentOrigin === undefined &&
      initiatorChat === undefined &&
      userPipelineId !== undefined
        ? runAgentAuthor(
            readPipelineLocalMetadata({
              type: 'stored',
              source: 'user',
              value: userPipelineId,
            }).agentAuthor,
          )
        : undefined;
    // CAN-10162 R3(b): the Bots that started the run, beside its origin. A
    // Bot chat's start carries its turn's set and its Bot; a run of an
    // agent's workflow, the workflow author's; an automation's run, the set
    // its caller passed. A start main sees from App Advisor without a chat
    // (a renderer-routed one, R8) can't be placed, so it stores the floor.
    executionOptions.botModeOrigins = unionStoredBotModeOrigins(
      executionOptions.botModeOrigins,
      initiatorChat !== undefined
        ? await startedWorkBotModeOrigins(initiatorChat)
        : initiator.kind === 'app_advisor'
          ? BOT_MODE_ORIGINS_FLOOR
          : undefined,
      authorBotModeOrigins(workflowAuthor),
    );
    if (executionOptions.botModeOrigins === undefined)
      delete executionOptions.botModeOrigins;
    executionOptions.agentOrigin ??= initiatorChat ?? workflowAuthor?.chat;

    // Shared definitions are captured and authorized after fetching above. Project
    // and curated sources can reload here, so refuse any changed definition
    // before it reaches the executor with the old resource authorizations.
    if (
      (executionOptions.initiationSource === 'hook' ||
        executionOptions.initiationSource === 'automation') &&
      backgroundExecutionContextEnabled() &&
      !isDeepStrictEqual(pipelineContent, authorizedPipeline)
    ) {
      throw new Error(backgroundExecutionDeniedMessage('unknown-provenance'));
    }

    // CAN-5782: the installed package a timed `workflow`-only fire's
    // approval was checked against, resolved under the schedule guard and
    // run as resolved, so a reinstall after the check can't swap it.
    let approvedPackage:
      | {
          resolved: Awaited<
            ReturnType<typeof resolveInstalledPipelinePackageForExecution>
          >;
        }
      | undefined;
    // CAN-5782: an automation's run starts from the event the definition
    // admitted here declares, chosen here, after the last replacement of
    // `pipelineContent`, for timed fires and Run now alike. An agent's run
    // names `dispatch` and is refused unless this definition declares it.
    if (executionOptions.initiationSource === 'automation') {
      const triggers = getTriggerTypes(pipelineContent.on);
      if (executionOptions.eventName !== undefined) {
        if (!triggers.includes(executionOptions.eventName))
          throw new ScheduledWorkflowRefusal(
            SCHEDULE_DISPATCH_REQUIRED_MESSAGE,
          );
      } else {
        const event = scheduleRunEvent(triggers);
        if (event === 'unsupported')
          throw new ScheduledWorkflowRefusal(SCHEDULE_TRIGGER_REQUIRED_MESSAGE);
        if (event === 'workflow') {
          // Only a saved copy a person approved runs a `workflow`-only
          // definition on a schedule; a person's Run now runs what they see.
          if (sharedPipeline || curatedId)
            throw new ScheduledWorkflowRefusal(
              SCHEDULE_LIVE_SHARE_WORKFLOW_MESSAGE,
            );
          if (
            pipelineFilePath ||
            executionOptions.pipelineId.startsWith('project--')
          )
            throw new ScheduledWorkflowRefusal(
              SCHEDULE_PROJECT_WORKFLOW_MESSAGE,
            );
          // A bundled definition ships with the app and needs no stamp, as
          // the scheduler's own check allows; anything else needs one.
          const timedFire =
            initiator.kind === 'automation' && initiator.background === true;
          const bundled =
            pipelinePreferenceLocator?.type === 'stored' &&
            pipelinePreferenceLocator.source === 'bundled';
          const approvedId = executionOptions.pipelineId;
          if (
            timedFire &&
            !bundled &&
            !(await withPipelineScheduleGuard(approvedId, async () => {
              const resolved =
                await resolveInstalledPipelinePackageForExecution(
                  approvedId,
                  admittedDocument,
                );
              approvedPackage = { resolved };
              // The package the worker runs: an automation's own package
              // comes first, as the start below passes it.
              return isPersonApprovedUserPipeline(
                approvedId,
                pipelineContent,
                (automationPipelinePackage ?? resolved)?.digest,
              );
            }))
          )
            // A person's approval names the workflow's own package; one an
            // automation install brought isn't approvable yet.
            throw new ScheduledWorkflowRefusal(
              automationPipelinePackage
                ? SCHEDULE_AUTOMATION_PACKAGE_WORKFLOW_MESSAGE
                : SCHEDULE_UNAPPROVED_WORKFLOW_MESSAGE,
            );
        }
        executionOptions.eventName = event;
      }
    }

    const preferences = await readPreferencesFile();
    const baseBranchEnv = await buildPipelineBaseBranchEnv({
      cwd: executionOptions.cwd,
      projectId: executionOptions.projectId,
      worktreeId: executionOptions.worktreeId,
    });
    const pipelineRuntimeEnv = await resolvePipelineRuntimeEnv(
      executionOptions.projectId,
    );
    // An installed package binds the document core admitted, so a store
    // edit after admission never pairs it with another revision.
    const pipelinePackage = approvedPackage
      ? approvedPackage.resolved
      : !curatedId && !sharedPipeline && !pipelineFilePath
        ? await resolveInstalledPipelinePackageForExecution(
            executionOptions.pipelineId,
            admittedDocument,
          )
        : undefined;
    // Assets and the data dir resolve before the first step, so a missing
    // required asset fails the start with a message naming it.
    const assetResolution = await resolvePipelineAssetExecutionOptions({
      pipeline: pipelineContent,
      identity: pipelineAssetIdentity({
        userPipelineId,
        curatedId,
        sharedPipeline,
        projectPipelineSourcePath,
        pipelinePreferenceLocator,
      }),
    });
    if (!assetResolution.ok) throw new Error(assetResolution.message);
    if (resourceContextSnapshot !== undefined)
      await assertPipelineContextSnapshot(resourceContextSnapshot);
    // Core records the run and dispatches its start to the local worker.
    const handle = await startPipelineThroughLocalWorker(pipelineContent, {
      ...executionOptions,
      // The checked copy's own checkout and file, for its child workflows.
      ...(fromCheckout !== null
        ? {
            pipelineSource: {
              cwd: fromCheckout.sourceCwd,
              filePath: fromCheckout.filePath,
            },
          }
        : {}),
      executionContext: ownerResult.owner,
      ...assetResolution.options,
      pipelinePreferenceLocator,
      pipelineFileDir,
      executionId,
      sharedPipelineSource,
      curatedPipelineSource,
      pipelinePackage:
        automationPipelinePackage ??
        sharedPipelinePackage ??
        curatedPipelinePackage ??
        pipelinePackage,
      agentTerminalMode: await shouldUsePipelineAgentTerminalMode(
        getEffectivePipelinesMode(preferences),
      ),
      claudeWorkerStrictMcp: isClaudePipelineWorkerTurnedOff(preferences),
      beforeStart: (state) => {
        // Create the selected pipeline watcher in the background so dispatching
        // the run (and its modal) is not blocked waiting on watcher setup. The
        // execution state is persisted to disk before `beforeStart`, so the
        // setup can resolve the execution; it runs concurrently with the
        // pipeline and completes well before any non-trivial run finishes.
        void setupAppAdvisorPipelineWatchersForExecution({
          state,
          watcherSetups: executionOptions.appAdvisorPipelineWatchers,
          projectId: executionOptions.projectId,
          worktreeId: executionOptions.worktreeId,
        }).catch(() => undefined);
      },
      env: {
        ...pipelineRuntimeEnv.env,
        ...(await buildPipelinePreferenceEnv(preferences)),
        ...baseBranchEnv,
        ...(executionOptions.env ?? {}),
      },
      secretBindings: await buildPipelineSecretBindings({
        workspaceId: executionOptions.projectId,
      }),
      runtime,
      onEvent: args.onEvent,
      onStepOutput: args.onStepOutput,
    });
    trackExecutionWithAdvisor(
      handle,
      runtime,
      args.getWindow,
      undefined,
      executionId,
    );
    releaseStartReservation = false;
    await applyImplicitPlanApproval({
      options: args.options,
      executionId: handle.getState().id,
    });
    return {
      success: true,
      data: handle.getState(),
    };
  } catch (error) {
    const sandboxErrorCode = sandboxAdmissionErrorCode(error);
    const errorCode = pipelineStartErrorCode(error, sandboxErrorCode);
    // A start that may run again takes a new execution, and its snapshot.
    if (
      (sandboxErrorCode || errorCode === 'service_unavailable') &&
      sharedPipelineSource
    )
      await discardRefusedSharedSnapshot(
        sharedPipelineSource.cachedPipelinePath,
      );
    return {
      success: false,
      error: formatPipelineExecutionError(error),
      ...(errorCode ? { errorCode } : {}),
    };
  } finally {
    releaseResourceGuard?.();
    if (releaseStartReservation) {
      releaseExecutionReservation(executionId);
    }
  }
}

type RerunPipelineExecutionArgs = {
  executionId: string;
  rerunExecutionId?: string;
  initiationSource?: 'user' | 'automation' | 'portal';
  getWindow: () => BrowserWindow | null;
  onEvent?: ExecutionOptions['onEvent'];
  onStepOutput?: ExecutionOptions['onStepOutput'];
};

/**
 * Start an execution over as a new one, as a recovery control; core
 * records the new execution's run.
 */
export async function rerunPipelineExecutionFromMain(
  args: RerunPipelineExecutionArgs,
): Promise<ReplayResult> {
  const { executionId } = args;
  try {
    validateId(executionId, 'executionId');
    if (args.rerunExecutionId) {
      validateId(args.rerunExecutionId, 'rerunExecutionId');
      if (args.rerunExecutionId === executionId) {
        throw new Error('rerunExecutionId must differ from executionId');
      }
    }
  } catch (error) {
    return { success: false, error: formatPipelineExecutionError(error) };
  }
  const rerunExecutionId = args.rerunExecutionId ?? randomUUID();
  return replayThroughLocalWorker(
    {
      operation: 'worker.pipeline.execution.retry',
      params: {
        requestId: randomUUID(),
        executionId,
        mode: 'from_start',
        newExecutionId: rerunExecutionId,
        ...(args.initiationSource
          ? { initiationSource: args.initiationSource }
          : {}),
      },
    },
    (secrets) => rerunOnLocalWorker({ ...args, rerunExecutionId }, secrets),
    // A start over of a run the daemon has goes there too (CAN-9910 P1-G8);
    // a Remote Control command keeps its receipt and event forwarding.
    Boolean(
      args.initiationSource === 'portal' || args.onEvent || args.onStepOutput,
    ),
  );
}

async function rerunOnLocalWorker(
  args: RerunPipelineExecutionArgs,
  secrets: RedeemedExecutionSecrets,
): Promise<ReplayResult> {
  const { executionId, getWindow } = args;

  if (activeRerunSources.has(executionId)) {
    return {
      success: false,
      error: `Execution "${executionId}" is already being rerun`,
    };
  }

  activeRerunSources.add(executionId);
  let releaseResourceGuard: (() => void) | null = null;
  let rerunExecutionId: string | undefined;
  let releaseSplitStarts: (() => void) | undefined;
  try {
    const resourceGuard =
      getResourceMonitorService().reservePipelineExecutionStart();
    releaseResourceGuard = (): void => resourceGuard.release();

    const { runtime, state } = await loadExecutionForReplay(
      executionId,
      createMonitoredElectronExecutionRuntime(getWindow),
    );
    return await withReplayTargetRuntimeStartReservation(state, async () => {
      // Held until the rerun has started.
      releaseSplitStarts = holdReplaySplitStarts(
        state,
        'starting over a workflow execution',
      );
      const preferences = await readPreferencesFile();
      const cwd = await resolveStoredExecutionCwd(state);
      const baseBranchEnv = await buildReplayBaseBranchEnv(cwd, state);
      const pipelineRuntimeEnv = await resolvePipelineRuntimeEnv(
        state.project_id,
      );
      const reservedRerunExecutionId = args.rerunExecutionId ?? randomUUID();
      reserveExecution(reservedRerunExecutionId);
      rerunExecutionId = reservedRerunExecutionId;
      const authorization = await authorizePipelineReplay(state);
      const agentTerminalMode = await shouldUsePipelineAgentTerminalMode(
        getEffectivePipelinesMode(preferences),
      );
      const preferenceEnv = await buildPipelinePreferenceEnv(preferences);
      // CAN-9910: checked here and re-checked inside the executor under the
      // execution write lock immediately before atomic state installation.
      const admitStart = (): void =>
        assertWorkflowRunNotHeldNow(state.pipeline_id, state.initiator);
      admitStart();
      const handle = await pipelineExecutorControls.rerun(executionId, {
        cwd,
        ...authorization,
        admitStart,
        agentTerminalMode,
        claudeWorkerStrictMcp: isClaudePipelineWorkerTurnedOff(preferences),
        env: {
          ...pipelineRuntimeEnv.env,
          ...preferenceEnv,
          ...baseBranchEnv,
        },
        repoPath: state.repo_path,
        initiationSource: args.initiationSource,
        executionId: rerunExecutionId,
        secretEnv: Object.keys(secrets.env).length ? secrets.env : undefined,
        runtime,
        onEvent: args.onEvent,
        onStepOutput: args.onStepOutput,
      });
      trackExecutionWithAdvisor(
        handle,
        runtime,
        getWindow,
        () => {
          activeRerunSources.delete(executionId);
        },
        rerunExecutionId,
      );
      rerunExecutionId = undefined;
      return {
        success: true,
        data: handle.getState(),
      };
    });
  } catch (error) {
    activeRerunSources.delete(executionId);
    if (rerunExecutionId) {
      releaseExecutionReservation(rerunExecutionId);
    }
    return replayRefusal(error);
  } finally {
    releaseResourceGuard?.();
    releaseSplitStarts?.();
  }
}

export function registerExecutionHandlers(
  getWindow: () => BrowserWindow | null,
): void {
  setPipelineExecutionFanOut(pipelineExecutionFanOut(getWindow));
  // CAN-9910 run-advisor S1: a watch that writes nothing follows the
  // daemon's snapshot of the run it took over until that settles.
  getPipelineAdvisorService().setHandoverFollow((executionId, watchWindow) => {
    const { executionsDir } = createElectronExecutionRuntime();
    followPipelineAdvisorInDaemon({
      executionId,
      project: (snapshot) => projectAdvisorSnapshot(snapshot, executionsDir),
      getWindow: watchWindow,
    }).catch(() => undefined);
  });
  registerIpcHandler(
    PIPELINE_CHANNELS.EXECUTE,
    async (
      event: Pick<IpcMainInvokeEvent, 'sender'> | null | undefined,
      pipeline: Pipeline,
      options: ExecutePipelineRequestOptions & PipelineRunLocationRequest,
    ) => {
      // CAN-6187: a run with an execution target starts in the cloud, or is
      // refused; it never falls back to running on this computer.
      if (options.targetId !== undefined) {
        const { startCloudPipelineRun } = await import('./cloud-pipeline-runs');
        return startCloudPipelineRun(options);
      }
      // CAN-9910 P1: the remote-control bridge's start stays in process
      // (CAN-8398); every other start goes to the daemon.
      const context: DaemonPipelineRouteContext = {
        remoteControl:
          event !== null &&
          event !== undefined &&
          resolveRemoteBridgeSender(event.sender) !== null,
      };
      return withDaemonPipelineRoute(context, () =>
        startPipelineExecutionFromMain({
          pipeline,
          options: sanitizeRendererExecuteOptions(options),
          getWindow,
        }),
      );
    },
  );

  registerIpcHandler(PIPELINE_CHANNELS.CLOUD_RUNS_AVAILABILITY, async () => {
    const { readPipelineCloudRunsAvailability } =
      await import('./cloud-pipeline-runs');
    return readPipelineCloudRunsAvailability();
  });

  const resumeHandler =
    (
      initiationSource: 'user' | 'automation',
    ): ((
      _event: unknown,
      executionId: string,
      options: ResumePipelineOptions,
    ) => Promise<ReplayResult>) =>
    async (
      _event: unknown,
      executionId: string,
      options: ResumePipelineOptions,
    ) => {
      try {
        validateId(executionId, 'executionId');
        const result = await resumePipelineExecutionFromMain({
          executionId,
          statusReasonIds: options.statusReasonIds,
          inputAnswers: options.inputAnswers,
          pauseResponses: options.pauseResponses,
          inputs: options.inputs,
          repoPath: options.repoPath,
          cwd: options.cwd,
          env: options.env,
          initiationSource,
          ...(initiationSource === 'automation'
            ? { persistInitiationSource: true }
            : {}),
          getWindow,
        });
        return {
          success: true,
          data: result.state,
        };
      } catch (error) {
        return replayRefusal(error);
      }
    };
  registerIpcHandler(PIPELINE_CHANNELS.RESUME, resumeHandler('user'));
  registerIpcHandler(
    PIPELINE_CHANNELS.RESUME_AUTOMATION,
    resumeHandler('automation'),
  );

  registerIpcHandler(
    PIPELINE_CHANNELS.RETRY_EXECUTION,
    async (_event, executionId: string) =>
      retryPipelineExecutionFromMain({ executionId, getWindow }),
  );

  registerIpcHandler(
    PIPELINE_CHANNELS.RETRY_MATRIX_JOB,
    async (_event, request: RetryMatrixJobRequest) =>
      retryMatrixJobFromMain({ request, getWindow }),
  );

  registerIpcHandler(
    PIPELINE_CHANNELS.RERUN_EXECUTION,
    async (_event, executionId: string) =>
      rerunPipelineExecutionFromMain({ executionId, getWindow }),
  );

  registerIpcHandler(
    PIPELINE_CHANNELS.CANCEL_EXECUTION,
    async (_event, executionId: string) => {
      try {
        return {
          success: true,
          data: await cancelPipelineExecutionFromMain({
            executionId,
            getWindow,
          }),
        };
      } catch (error) {
        return { success: false, error: String(error) };
      }
    },
  );

  registerIpcHandler(
    PIPELINE_CHANNELS.CANCEL_MATRIX_VARIANT,
    async (_event, request: CancelMatrixVariantRequest) =>
      cancelMatrixVariantFromMain({ request, getWindow }),
  );

  registerIpcHandler(
    PIPELINE_CHANNELS.CANCEL_QUEUED_EXECUTION,
    async (_event, queueId: string) => {
      try {
        validateId(queueId, 'queueId');
        const { cancelQueuedHookPipeline, listQueuedHookPipelines } =
          await import('../lib/hook-pipeline');
        const queued = listQueuedHookPipelines().some(
          (entry): boolean => entry.queueId === queueId,
        );
        const cancelled = await cancelQueuedHookPipeline(queueId);
        if (!cancelled && queued)
          throw new Error(
            'This workflow already started; stop the run itself.',
          );
        return { success: true };
      } catch (error) {
        return { success: false, error: String(error) };
      }
    },
  );

  // CAN-9910 W623: core-daemon writes the hook queue and answers the list
  // from its ledger (only entries still queued, so no phantom files). No
  // in-process fallback: an unavailable daemon is an error.
  registerIpcHandler(PIPELINE_CHANNELS.LIST_QUEUED_EXECUTIONS, async () => {
    try {
      const { listQueuedPipelineExecutions } =
        await import('../lib/daemon-pipeline-execution-route');
      return { success: true, data: await listQueuedPipelineExecutions() };
    } catch (error) {
      return { success: false, error: String(error) };
    }
  });

  registerIpcHandler(
    PIPELINE_CHANNELS.GET_EXECUTION,
    async (_event, executionId: string) => {
      try {
        const active = getActiveExecutionHandle(executionId);
        if (active) {
          return {
            success: true,
            data: withPipelineTransientRetryState(active.getState()),
          };
        }

        const daemon = await getPipelineExecutionInDaemon(executionId);
        if (!daemon.served) {
          const state = await loadExecutionState(
            executionId,
            createElectronExecutionRuntime().executionsDir,
          );
          return {
            success: true,
            data: state ? withPipelineTransientRetryState(state) : null,
          };
        }
        const state = daemon.data.execution;
        if (state !== null) {
          return {
            success: true,
            data: withPipelineTransientRetryState(state),
          };
        }
        // daemon doesn't hold this run; fall back in-process so a run main
        // started before the daemon is never invisible.
        const inProcessState = await loadExecutionState(
          executionId,
          createElectronExecutionRuntime().executionsDir,
        );
        return {
          success: true,
          data: inProcessState
            ? withPipelineTransientRetryState(inProcessState)
            : null,
        };
      } catch (error) {
        return { success: false, error: String(error) };
      }
    },
  );

  // Worktree-scoped reads for hosted controllers (CAN-5985): the Portal
  // pipeline services, addressed by project and worktree IDs, never a host
  // path. Read-only; a missing or foreign run is the service's not-found.
  // Without a worktree, the project's default one, as `portal.pipeline.list`.
  registerIpcHandler(
    PIPELINE_CHANNELS.LIST_FOR_WORKTREE,
    async (
      _event,
      request: { projectId: string; worktreeId?: string },
    ): Promise<RemoteControlPipelineListResult> => {
      const scope = worktreePipelineScope(request, { optionalWorktree: true });
      const {
        listPipelinesForWorktreeReadOnlyFallback,
        projectWorktreePipelineList,
        resolvePipelineListTarget,
      } = await import('../services/pipelines-service');
      const target = await resolvePipelineListTarget({
        projectId: scope.projectId,
        ...(scope.worktreeId === undefined
          ? {}
          : { worktreeId: scope.worktreeId }),
      });
      if (!target) return { pipelines: [] };
      const daemon = await listWorktreePipelinesThroughCore({
        projectId: target.workspaceLocalId,
        worktreeId: target.worktreeLocalId,
      });
      // The daemon scanned this checkout itself when it answers complete or
      // reports its scan partial (refused by checkout confinement or excluded
      // roots, cut at its bounds, or failed). Main never rescans such a
      // checkout: that would read past the daemon's root and exclusion checks.
      const partial =
        daemon.served && daemon.data.projectDiscoveryPartial === true;
      if (daemon.served && (daemon.data.complete === true || partial)) {
        // Authoritative scope miss or worktree mismatch: never fall back to a
        // live write-granted scan.
        if (
          daemon.data.worktreeId === null ||
          daemon.data.worktreeId !== target.worktreeLocalId
        ) {
          return { pipelines: [], ...(partial ? { truncated: true } : {}) };
        }
        return {
          pipelines: await projectWorktreePipelineList(target, daemon.data),
          ...(partial ? { truncated: true } : {}),
        };
      }
      // Daemon unserved, split-worker, or legacy (missing `complete`): use the
      // strictly side-effect-free compatibility reader.
      return listPipelinesForWorktreeReadOnlyFallback(target);
    },
  );

  // One pipeline's detail for browser controllers (CAN-5985): the read
  // `portal.pipeline.get` runs, addressed by project and optional worktree.
  registerIpcHandler(
    PIPELINE_CHANNELS.GET_FOR_WORKTREE,
    async (
      _event,
      request: { projectId: string; worktreeId?: string; pipelineId: string },
    ): Promise<RemoteControlPipelineGetResult> => {
      const scope = worktreePipelineScope(request, { optionalWorktree: true });
      if (
        typeof request.pipelineId === 'string' &&
        request.pipelineId.length > 0 &&
        !isSharedPipelineLocalId(request.pipelineId)
      ) {
        // Validate locator before the daemon call so invalid ids fall through to
        // getPipeline, which throws RemoteControlServiceError('invalid_payload')
        // — the same error the in-process path gives.
        let locatorValid = true;
        try {
          validatePipelineDefinitionLocator(request.pipelineId, 'pipelineId');
        } catch {
          locatorValid = false;
        }
        if (locatorValid) {
          // Ownership gate: skip the daemon for a foreign project or worktreeId
          // that in-process getPipeline would also reject. This keeps parity
          // with the in-process path's resolvePipelineDefinitionTarget check.
          const { resolveWorktreeScope } =
            await import('../services/pipelines-service');
          if (await resolveWorktreeScope(scope.projectId, scope.worktreeId)) {
            try {
              const daemon = await getWorktreePipelineInDaemon({
                pipelineId: request.pipelineId,
                projectId: scope.projectId,
                ...(scope.worktreeId === undefined
                  ? {}
                  : { worktreeId: scope.worktreeId }),
              });
              if (daemon.served && daemon.found) {
                // Apply the same context gate the in-process path applies:
                // filterStoredPipelineContexts throws contextMismatch for a user
                // pipeline installed for a different project.
                const allowed = await filterStoredPipelineContexts(
                  [{ id: request.pipelineId }],
                  scope.projectId,
                );
                if (allowed.length > 0) {
                  const { projectWorktreePipelineGetResult } =
                    await import('../services/pipelines-service');
                  return projectWorktreePipelineGetResult(
                    parsePipelineText(daemon.data.document),
                  );
                }
                // Filtered out: fall through to getPipeline which throws
                // contextMismatch via assertStoredPipelineContext.
              }
              // !daemon.found: fall through to in-process discovery (may apply
              // different rules: extensions, symlinks, path normalization).
              // !daemon.served: fall back in-process on all platforms.
            } catch {
              // Unexpected daemon error; fall through to in-process getPipeline.
            }
          }
          // Unknown project/worktree: fall through — getPipeline returns not_found.
        }
      }
      // The service validates the locator and reports a missing pipeline.
      const { getPipeline } = await import('../services/pipelines-service');
      return getPipeline({
        pipelineId: request.pipelineId,
        projectId: scope.projectId,
        ...(scope.worktreeId === undefined
          ? {}
          : { worktreeId: scope.worktreeId }),
      });
    },
  );

  registerIpcHandler(
    PIPELINE_CHANNELS.LIST_WORKTREE_EXECUTIONS,
    async (
      _event,
      request: WorktreePipelineScope & { limit?: number },
    ): Promise<RemoteControlPipelineExecutionListResult> => {
      const scope = worktreePipelineScope(request);
      const effectiveLimit =
        typeof request.limit === 'number' &&
        Number.isInteger(request.limit) &&
        request.limit > 0
          ? Math.min(
              request.limit,
              CORE_PIPELINE_WORKTREE_EXECUTION_LIST_MAX_LIMIT,
            )
          : CORE_PIPELINE_WORKTREE_EXECUTION_LIST_DEFAULT_LIMIT;
      const daemon = await listWorktreePipelineExecutionsThroughCore({
        projectId: scope.projectId,
        worktreeId: scope.worktreeId,
        limit: effectiveLimit,
      });
      if (daemon.served) {
        const { projectWorktreePipelineExecutions } =
          await import('../services/pipelines-service');
        return projectWorktreePipelineExecutions(scope, daemon.data);
      }
      const { listPipelineExecutions } =
        await import('../services/pipelines-service');
      return listPipelineExecutions({
        ...scope,
        limit: effectiveLimit,
      });
    },
  );

  registerIpcHandler(
    PIPELINE_CHANNELS.GET_WORKTREE_EXECUTION,
    async (
      _event,
      request: WorktreePipelineScope & { executionId: string },
    ): Promise<RemoteControlPipelineRun | null> => {
      const scope = worktreePipelineScope(request);
      validateId(request.executionId, 'executionId');
      const { getPipelineExecution } =
        await import('../services/pipelines-service');
      return getPipelineExecution(
        {
          ...scope,
          executionId: request.executionId,
        },
        {
          loadFromDaemon: () =>
            getWorktreePipelineExecutionThroughCore({
              projectId: scope.projectId,
              worktreeId: scope.worktreeId,
              executionId: request.executionId,
            }),
        },
      );
    },
  );

  registerIpcHandler(PIPELINE_CHANNELS.LIST_EXECUTIONS, async () => {
    try {
      // Daemon and Electron main read the same pipeline-executions directory.
      // Use the daemon result when served; fall back to in-process otherwise.
      const daemon = await listPipelineExecutionSummariesInDaemon();
      if (daemon.served) {
        return {
          success: true,
          data: daemon.data.executions,
        };
      }
      return {
        success: true,
        data: await listExecutionSummaries(
          createElectronExecutionRuntime().executionsDir,
        ),
      };
    } catch (error) {
      return { success: false, error: String(error) };
    }
  });

  registerIpcHandler(
    PIPELINE_CHANNELS.RUN_ADVISOR,
    async (_event, executionId: string) => {
      if (typeof executionId !== 'string' || !executionId.trim()) {
        return { success: false, error: 'executionId is required' };
      }
      try {
        validateId(executionId, 'executionId');
        // A run main watches keeps its turn here until the watcher handover
        // (CAN-9910 run-advisor S2), so it has one snapshot writer.
        if (getPipelineAdvisorService().isWatching(executionId)) {
          return {
            success: true,
            data: await getPipelineAdvisorService().runForExistingExecution({
              executionId,
              runtime: createElectronExecutionRuntime(),
              getWindow,
            }),
          };
        }
        // Every other run's turn is core-daemon's: it writes the snapshot.
        const { executionsDir } = createElectronExecutionRuntime();
        return {
          success: true,
          data: await runPipelineAdvisorThroughDaemon({
            executionId,
            executionsDir,
            project: (snapshot) =>
              projectAdvisorSnapshot(snapshot, executionsDir),
            getWindow,
          }),
        };
      } catch (error) {
        return { success: false, error: toErrorMessage(error) };
      }
    },
  );

  registerIpcHandler(
    PIPELINE_CHANNELS.GET_ADVISOR,
    async (_event, executionId: string) => {
      if (typeof executionId !== 'string' || !executionId.trim()) {
        return { success: false, error: 'executionId is required' };
      }
      try {
        validateId(executionId, 'executionId');
        const { snapshot } = await getPipelineAdvisorInDaemon(executionId);
        return {
          success: true,
          data:
            snapshot?.executionId === executionId
              ? projectAdvisorSnapshot(
                  snapshot,
                  createElectronExecutionRuntime().executionsDir,
                )
              : null,
        };
      } catch (error) {
        return { success: false, error: toErrorMessage(error) };
      }
    },
  );

  registerIpcHandler(
    PIPELINE_CHANNELS.LIST_ADVISORS,
    async (_event, executionIds?: string[]) => {
      if (
        executionIds !== undefined &&
        (!Array.isArray(executionIds) ||
          executionIds.some((id) => typeof id !== 'string' || !id.trim()))
      ) {
        return {
          success: false,
          error: 'executionIds must be an array of non-empty strings',
        };
      }
      try {
        for (const executionId of executionIds ?? []) {
          validateId(executionId, 'executionId');
        }
        const { snapshots } = await listPipelineAdvisorsInDaemon(executionIds);
        const { executionsDir } = createElectronExecutionRuntime();
        return {
          success: true,
          data: snapshots.map((snapshot) =>
            projectAdvisorSnapshot(snapshot, executionsDir),
          ),
        };
      } catch (error) {
        return { success: false, error: toErrorMessage(error) };
      }
    },
  );

  registerIpcHandler(
    PIPELINE_CHANNELS.SET_EXECUTION_HIDDEN,
    async (_event, executionId: string, hidden: boolean) => {
      if (typeof executionId !== 'string' || !executionId) {
        return { success: false, error: 'executionId is required' };
      }
      if (typeof hidden !== 'boolean') {
        return { success: false, error: 'hidden must be a boolean' };
      }
      return withPipelineExecutionVisibilityWrite(executionId, async () => {
        try {
          // Main writes active or reserved runs: the daemon's owner fence
          // refuses a fresh write on them. Settle any older daemon request
          // before main's local write so it cannot overwrite a newer choice.
          if (hasActiveExecution(executionId)) {
            await reconcilePendingPipelineExecutionVisibilityInDaemon(
              executionId,
            );
          } else {
            const daemon = await setPipelineExecutionHiddenInDaemon(
              executionId,
              hidden,
            );
            if (daemon.served && daemon.found) {
              return {
                success: true,
                data: daemon.data.execution,
              };
            }
            // The daemon settled the key without writing. Main writes only a
            // run it now holds (reserved or started since the check above);
            // the store's owner fence admits that write under the
            // cross-process lock. Any other run is not main's to write.
            if (daemon.served && !hasActiveExecution(executionId)) {
              return {
                success: false,
                error:
                  daemon.reason === 'owned_elsewhere'
                    ? `Execution "${executionId}" is running in another process`
                    : `Execution "${executionId}" not found`,
              };
            }
            // !daemon.served: fall back in-process before dispatch.
          }
          const state = await setExecutionHidden(
            executionId,
            hidden,
            createElectronExecutionRuntime().executionsDir,
          );
          if (!state) {
            return {
              success: false,
              error: `Execution "${executionId}" not found`,
            };
          }
          return { success: true, data: state };
        } catch (error) {
          return { success: false, error: String(error) };
        }
      });
    },
  );

  registerIpcHandler(
    PIPELINE_CHANNELS.READ_REPORT_FILE,
    async (_event, executionId: string, kind: 'text' | 'json') => {
      if (!executionId) {
        return {
          success: false,
          error: 'executionId is required',
        };
      }

      if (kind !== 'text' && kind !== 'json') {
        return {
          success: false,
          error: `Invalid report kind "${String(kind)}"`,
        };
      }

      try {
        const runtime = createMonitoredElectronExecutionRuntime();
        const active = getActiveExecutionHandle(executionId);
        if (!active) {
          const daemon = await readPipelineReportFileInDaemon(
            executionId,
            kind,
          );
          if (daemon.served) {
            if ('error' in daemon) {
              // If the execution wasn't found by the daemon, fall through to
              // the in-process read to cover runs main started before the daemon.
              if (daemon.code !== 'core.pipeline.executionNotFound') {
                return { success: false, error: daemon.error };
              }
            } else {
              const projectedPath = path.resolve(
                runtime.executionsDir,
                daemon.data.relativePath,
              );
              if (
                !isPathInsideExecutionsDir(runtime.executionsDir, projectedPath)
              ) {
                return { success: false, error: 'Invalid report file path' };
              }
              return {
                success: true,
                data: {
                  content: daemon.data.content,
                  filePath: projectedPath,
                },
              };
            }
          }
          // !daemon.served or executionNotFound: fall back in-process.
        }
        const state =
          active?.getState() ??
          (await loadExecutionState(executionId, runtime.executionsDir));

        if (!state) {
          return {
            success: false,
            error: `Execution "${executionId}" not found`,
          };
        }

        const filePath =
          kind === 'text'
            ? state.report_outputs?.report_file
            : state.report_outputs?.report_json_file;
        if (!filePath) {
          return {
            success: false,
            error:
              kind === 'text'
                ? 'This execution does not have a text report'
                : 'This execution does not have a JSON report',
          };
        }

        const resolvedPath = path.resolve(filePath);
        if (!isPathInsideExecutionsDir(runtime.executionsDir, resolvedPath)) {
          return { success: false, error: 'Invalid report file path' };
        }

        return {
          success: true,
          data: {
            content: await readFile(resolvedPath, 'utf8'),
            filePath: resolvedPath,
          },
        };
      } catch (error) {
        return { success: false, error: String(error) };
      }
    },
  );

  registerIpcHandler(
    PIPELINE_CHANNELS.READ_STEP_LOG,
    async (
      _event,
      locator: string | StepLogLocator,
      options?: StepLogReadOptions,
    ) => {
      if (!locator) {
        return {
          success: false,
          error: 'log locator is required',
        };
      }

      const runtime = createMonitoredElectronExecutionRuntime();
      const resolvedPath =
        typeof locator === 'string'
          ? path.resolve(locator)
          : locator.logFilePath
            ? path.resolve(locator.logFilePath)
            : getStepLogFilePath(
                runtime,
                locator.executionId,
                locator.jobId,
                locator.stepId,
                locator.attempt ?? 0,
                locator.iteration ?? 1,
                locator.recovery ?? 0,
                undefined,
              );

      const relativePath = relativeToExecutionsDir(
        runtime.executionsDir,
        resolvedPath,
      );
      if (relativePath === null) {
        return { success: false, error: 'Invalid log file path' };
      }

      try {
        const format = options?.format === 'text' ? 'text' : 'lines';
        // Preserve process-local generation for active positioned writers in Electron main.
        if (getStepLogGeneration(resolvedPath) === undefined) {
          const daemon = await readPipelineStepLogInDaemon(
            { kind: 'relativePath' as const, relativePath },
            format,
          );
          if (daemon.served) {
            return { success: true, data: daemon.data };
          }
          // !daemon.served: fall back in-process on all platforms.
        }
        // `lines` stays the default for every existing reader; `text` adds the
        // byte-exact snapshot the log catch-up reconciliation joins against.
        const data = await readStepLogFile(resolvedPath, { format });
        return { success: true, data };
      } catch (error) {
        return { success: false, error: String(error) };
      }
    },
  );
}
