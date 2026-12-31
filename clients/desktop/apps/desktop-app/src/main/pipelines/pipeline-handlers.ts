import { z } from 'zod';
import { isCanopyOutcomeUnknown } from '@canopy/core-client/outcome';
import { reportMainAppError } from '@canopy/desktop-instrumentation/node';
import { listArchiveScheduleImpactInBatches } from '@canopy/protocol/automations';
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
import { app, BrowserWindow } from 'electron';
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
import { remoteBridgeRemovalCheck } from '../remote-control/host/removal-authorization';
import { resolveRemoteBridgeSender } from '../remote-control/host/bridge-window';
import { readTurnOrigin } from '../remote-control/host/remote-turn';
import { isDaemonPipelineExecutionHandle } from './daemon-pipeline-execution';
import { PIPELINE_DAEMON_UNAVAILABLE_CODE } from './daemon-pipeline-route-context';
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
import {
  forgetRefusedRunOrigin,
  originOfRun,
  recordRunOrigin,
  recordStartOrigin,
  strictestOrigin,
} from './browser-step-remote-runs';
import { getProjectPipelinesDirCandidates } from './config-paths';
import type {
  PipelineDeleteOptions,
  PipelineEditorSaveInput,
} from '@canopy/desktop-shared/types';
import { normalizePipelineAssets } from '@canopy/pipeline-interop/assets';
import {
  carryForwardAssets,
  discardPipelineInstallAssets,
} from './pipeline-asset-install';
import { copyRevisionPreferences } from './revision-preferences';
import {
  beginInlineRevisionStaging,
  endInlineRevisionStaging,
  forgetStagedAutomationAssets,
  inlineRevisionRunRefusal,
  pipelinesRecordedByAutomations,
  rememberStagedAutomationAssets,
  stagedAutomationAssetRevision,
} from './automation-pipeline-install';
import type { AutomationsService } from '../automations/service';
import {
  calledUserPipelineIdsIn,
  possibleStoredSchedulePipelineId,
} from '../automations/workflow-schedules';
import { bindResourceInstallLocalId } from '../lib/resource-install-context';
import type {
  RemoteControlPipelineExecutionListResult,
  RemoteControlPipelineListResult,
  RemoteControlPipelineGetResult,
  RemoteControlPipelineRun,
} from '@canopy/protocol/remote-control/shell';
import type {
  ApprovePipelineBrowserStepsRequest,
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
  PipelineAgentAuthor,
  PipelineAgentChatAddress,
  PipelineExecutionInitiator,
  PipelineTurnOrigin,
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
import { isOtherAppCopyRefusal } from '../canopy-runtime/daemon-owner-refusal';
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
  inheritUserPipelineState,
  canInheritUserPipelineState,
  clearUserPipelineInstallStaging,
  markUserPipelineInstallStaging,
  releaseUserPipelineInstallStaging,
  WORKFLOW_STATE_UNAVAILABLE,
  authorAfterAgentSave,
  pipelineMarkerRefusalMessage,
  readPipelineLocalMetadata,
  recordUserPipelineOwner,
  clearUserPipelinePersonAuthored,
  personTakeoverHolds,
} from './pipeline-local-metadata-store';
import { approvePipelineBrowserSteps } from './pipeline-browser-step-approval';
import {
  approvePipelineForSchedules,
  stampPersonApproval,
  stampPersonAuthored,
} from './pipeline-person-approval';
import { nativeGrantContentHash } from '../automations/chat-automation-native-grant';
import {
  agentRequestedEditorSave,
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
  hasActivePipelineExecutions,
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
import { resumePipelineExecutionFromMain } from './pipeline-resume-service';
import { isClaudePipelineWorkerTurnedOff } from '../lib/claude-tui-workers';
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
  isStoppedPipelineStart,
  remoteControlBrings,
  startPipelineThroughLocalWorker,
  type PipelineControlBrings,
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

const LINK_NOT_SAVED = 'Failed to store workflow share link.';

interface ShareLinkResult {
  readonly success: boolean;
  readonly error?: string;
}

interface ShareLinkCheck {
  readonly definitionId?: string;
  readonly remoteId: string;
  readonly currentLink: (
    definitionId: string,
  ) => ShareRemoteMetadata | undefined;
  readonly setLink: (
    definitionId: string,
    remote: ShareRemoteMetadata,
  ) => Promise<ShareLinkResult>;
}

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
    throw executionSecretUnavailableError();
  }
}

function projectAdvisorSnapshot(
  { startedAtFromState, ...snapshot }: CorePipelineAdvisorSnapshot,
  executionsDir: string,
): PipelineAdvisorSnapshot {
  const { executionId } = snapshot;
  validateId(executionId, 'executionId');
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
  followExecutionHandle(handle);
  getPipelineAdvisorService().watchExecution({ handle, runtime, getWindow });
}

type MainProcessExecutePipelineRequestOptions =
  ExecutePipelineRequestOptions & {
    executionId?: string;
    automationPipelinePackage?: ExecutionOptions['pipelinePackage'];
    allowUnverifiedForegroundChildren?: boolean;
    botModeOrigins?: StoredBotModeOrigins;
    turnOrigin?: PipelineTurnOrigin;
    sendsPersonsMessage?: (pipeline: Pipeline) => boolean;
    personTakeover?: {
      pipelineId: string;
      personAuthoredAt: string;
      agentOrigin: NonNullable<ExecutePipelineRequestOptions['agentOrigin']>;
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

function refusedBeforeAdmission(error: unknown): boolean {
  if (isOwnerConnectionLate(error)) return true;
  if (!(error instanceof CanopyOperationError)) return false;
  const { code, details } = error.payload;
  return (
    code === PIPELINE_DAEMON_UNAVAILABLE_CODE &&
    isRecord(details) &&
    (details.reason === 'latched' || details.reason === 'reconnecting')
  );
}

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

async function installRecoveryRefusal(
  definitionId: string,
): Promise<InstallRecoveryRefusal | null> {
  const refusal = await pipelineDefinitionRecoveryRefusal(definitionId);
  return refusal ? { success: false, ...refusal } : null;
}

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

const BROWSER_STEP_APPROVAL_CHECK = z.strictObject({
  pipelineId: z.string(),
  revision: z.number().int(),
  contentDigest: z.string().min(1),
  packageDigest: z.string().min(1).nullable(),
});

const ARCHIVE_IMPACT_CHECK = z.strictObject({
  target: z.strictObject({
    projectId: z.string().min(1),
    worktreeId: z.string().min(1),
    chatIds: z.array(z.string().min(1)).max(100_000).optional(),
  }),
  scheduleIds: z.array(z.string().min(1)).min(1).max(10_000),
});

async function scheduleSaveRefusalFor(
  pipelineId: string,
  next: Pipeline,
  confirmed: readonly string[] | undefined,
  pendingInputs: Readonly<Record<string, Record<string, string>>> | undefined,
): Promise<ScheduleSaveRefusal | null> {
  const stored = service.getStoredPipelineBySource('user', pipelineId);
  if (!stored.success || !stored.data) return null;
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

type EditorPipelineWriter = 'person' | { readonly agent: PipelineAgentAuthor };

function pipelineIpcProvenanceVia(sender: {
  id: number;
}): WorkflowProvenanceVia {
  return resolveRemoteBridgeSender(sender) ? 'remote_control' : 'desktop';
}

export async function discardStagedAutomationWorkflow(
  id: string,
  expectedRevision: number | undefined,
  service?: Pick<AutomationsService, 'allActivities'>,
  assertCanRemove?: () => void,
): Promise<IPCResultWithOutcome> {
  validateId(id, 'workflow id');
  return withPipelineScheduleGuard(id, async () => {
    try {
      await assertStoredPipelineContext(id);
    } catch (error: unknown) {
      return { success: false, error: toErrorMessage(error) };
    }
    const { getAutomationsService } = await import('../automations/service');
    const activities = await (
      service ?? getAutomationsService()
    ).allActivities();
    if (
      pipelinesRecordedByAutomations(activities).has(id) ||
      activities.some((item) => possibleStoredSchedulePipelineId(item) === id)
    ) {
      return {
        success: false,
        error: 'Couldn’t remove this workflow.',
      };
    }
    const staged = stagedAutomationAssetRevision(id);
    const revision = staged ?? expectedRevision;
    if (revision === undefined)
      return {
        success: false,
        error: 'This workflow may have changed, so it was kept.',
      };
    const deleted = await deleteUserPipeline(
      id,
      revision,
      undefined,
      assertCanRemove,
    );
    if (deleted.revisionRefused)
      return { success: false, error: deleted.error };
    if (deleted.success && staged !== undefined) {
      forgetStagedAutomationAssets(id);
      if (!hasActivePipelineExecutions())
        await discardPipelineInstallAssets(id);
    }
    return deleted;
  });
}

const SAVE_REQUEST_UNKNOWN =
  'The app no longer knows which agent asked for this save, so nothing was saved. Save the workflow yourself.';

function authorForSave(
  writer: EditorPipelineWriter,
  pipelineId: string | undefined,
): ReturnType<typeof authorAfterAgentSave> {
  if (writer === 'person') return { author: null };
  const kept =
    pipelineId === undefined
      ? { author: null }
      : authorAfterAgentSave(pipelineId);
  const { agent } = writer;
  if ('refusal' in kept || agent.turnOrigin === 'local') return kept;
  return {
    author: {
      ...(kept.author ?? agent),
      ...(agent.turnOrigin === 'remote' && { turnOrigin: 'remote' }),
    },
  };
}

export async function saveEditorPipeline(
  input: PipelineEditorSaveInput,
  writer: EditorPipelineWriter = 'person',
  provenance?: WorkflowProvenanceAuthor,
  restoreProvenance?: { readonly log?: WorkflowProvenanceLog },
  newPipelineOwner?: string,
  newPipelineId?: string,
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
        authorOfSave: (pipelineId) => authorForSave(writer, pipelineId),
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
  const { stateFromPipelineId } = input;
  if (stateFromPipelineId !== undefined) {
    try {
      validateId(stateFromPipelineId, 'previous workflow id');
      if (
        writer !== 'person' ||
        input.id !== undefined ||
        input.sourceRemoteId !== undefined ||
        !isLocalUserPipeline(stateFromPipelineId)
      )
        return { success: false, error: WORKFLOW_STATE_UNAVAILABLE };
      await assertStoredPipelineContext(stateFromPipelineId);
      await getUserPipelineOwner(stateFromPipelineId);
      if (!canInheritUserPipelineState(stateFromPipelineId, ownerContext))
        return { success: false, error: WORKFLOW_STATE_UNAVAILABLE };
    } catch (error) {
      return { success: false, error: toErrorMessage(error) };
    }
  }
  const recordUserSave = async (
    saved: Pick<PipelineInfo, 'id' | 'revision'>,
  ): Promise<void> => {
    if (existingUserPipelineId === undefined)
      recordUserPipelineOwner(saved.id, ownerContext);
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
  const result = await guardedWrite(async () => {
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
    const marker = authorForSave(writer, existingUserPipelineId);
    if ('refusal' in marker) return { success: false, error: marker.refusal };
    const createId =
      stateFromPipelineId === undefined ? undefined : randomUUID();
    const newId =
      createId ?? (input.id === undefined ? newPipelineId : undefined);
    if (createId !== undefined) {
      beginInlineRevisionStaging(createId);
      if (!markUserPipelineInstallStaging(createId)) {
        endInlineRevisionStaging(createId);
        releaseUserPipelineInstallStaging(createId);
        return { success: false, error: WORKFLOW_STATE_UNAVAILABLE };
      }
    }
    const releaseReservation = (): void => {
      if (createId === undefined) return;
      endInlineRevisionStaging(createId);
      releaseUserPipelineInstallStaging(createId);
    };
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
            ...(newId === undefined ? {} : { createId: newId }),
          },
          PIPELINE_DEFINITION_DESKTOP_CALLER,
          {
            author: marker.author,
            owner: newOwner?.owner,
            provenance,
            ...(restoreProvenance ? { restoreProvenance } : {}),
          },
        ),
    );
    if (!saved.success || !saved.data) {
      if (saved.outcome === 'unknown' && createId !== undefined)
        endInlineRevisionStaging(createId);
      else releaseReservation();
    } else if (createId !== undefined && saved.data.id !== createId) {
      logMainProcessWarn(
        '[automation-install] A workflow update was created under another id',
      );
      releaseReservation();
    }
    if (saved.success && saved.data) {
      if (stateFromPipelineId === undefined) await recordUserSave(saved.data);
      else {
        const { id, revision } = saved.data;
        beginInlineRevisionStaging(id);
        try {
          try {
            if (!markUserPipelineInstallStaging(id))
              throw new Error(WORKFLOW_STATE_UNAVAILABLE);
            await recordUserSave(saved.data);
            await bindResourceInstallLocalId(
              'pipelines',
              stateFromPipelineId,
              id,
            );
            await assertStoredPipelineContext(id);
            if (!inheritUserPipelineState(stateFromPipelineId, id))
              throw new Error(WORKFLOW_STATE_UNAVAILABLE);
            const assets = normalizePipelineAssets(input.content.assets) ?? [];
            if (assets.length > 0) {
              await carryForwardAssets(
                stateFromPipelineId,
                id,
                new Set(assets.map((asset) => asset.id)),
              );
              rememberStagedAutomationAssets(id, revision);
            }
            const predecessor = service.getStoredPipelineBySource(
              'user',
              stateFromPipelineId,
            );
            if (!predecessor.success || !predecessor.data)
              throw new Error(WORKFLOW_STATE_UNAVAILABLE);
            await copyRevisionPreferences(
              { id: stateFromPipelineId, content: predecessor.data.content },
              { id, content: input.content },
            );
            if (!clearUserPipelineInstallStaging(id))
              throw new Error(WORKFLOW_STATE_UNAVAILABLE);
          } catch (error) {
            const deleted = await deleteUserPipeline(id, revision ?? null);
            if (deleted.success)
              await discardPipelineInstallAssets(id).catch(
                (cleanupError: unknown) => {
                  logMainProcessWarn(
                    '[automation-install] Could not discard staged workflow assets',
                    cleanupError,
                  );
                },
              );
            return { success: false, error: toErrorMessage(error) };
          }
        } finally {
          endInlineRevisionStaging(id);
        }
      }
    }
    return saved;
  });
  if (result.success && result.data) {
    if (existingUserPipelineId !== undefined) {
      await copyWorkflowNameToSchedules(result.data.id, input.name, provenance);
      const { getAutomationsService } = await import('../automations/service');
      await getAutomationsService()
        .syncCloudSchedulesAfterPipelineSave(result.data.id, input.name)
        .catch(() => undefined);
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

export function listPipelinesForCaller(): ReturnType<
  PipelineReadPort['pipelines']['list']
> {
  return withPipelineCrudTelemetry(
    { action: 'list', source: 'unknown' },
    async (): Promise<IPCResult<PipelineInfo[]>> => {
      startManagedCuratedPipelineSync();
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
      rows = await withWorkflowPageInfo(rows);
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

      if (isProjectPipelineRequest(request)) {
        const loaded = await loadProjectPipelineData(request);
        if (!loaded.success || !loaded.data.info.filePath) return loaded;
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
      if (lookup.stored && !isStoredDefinitionId(lookup.definitionId))
        return {
          success: false,
          error: `Workflow not found: ${lookup.definitionId}`,
        };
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
        ).catch((): NonNullable<PipelineData['draftReconciliation']> => ({
          id: data.info.id,
          reason: 'registry_unavailable',
        }));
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

function withoutTakeoverFacts(row: PipelineInfo): PipelineInfo {
  if (row.workflowPage === undefined) return row;
  const workflowPage = { ...row.workflowPage };
  delete workflowPage.owner;
  delete workflowPage.agentTakeover;
  return { ...row, workflowPage };
}

export function registerPipelineHandlers(): void {
  registerCuratedPipelineHandlers();
  app.once('will-quit', stopManagedCuratedPipelineSync);
  registerIpcHandler(PIPELINE_CHANNELS.LIST, async (event) => {
    const listed = await listPipelinesForCaller();
    return resolveRemoteBridgeSender(event.sender) !== null && listed.success
      ? { ...listed, data: listed.data?.map(withoutTakeoverFacts) }
      : listed;
  });
  registerIpcHandler(
    PIPELINE_CHANNELS.DISCOVER_PROJECT,
    (_event, cwd: string) => discoverProjectPipelinesForCaller(cwd),
  );
  registerIpcHandler(
    PIPELINE_CHANNELS.GET,
    (_event, request: PipelineLookupRequest) => getPipelineForCaller(request),
  );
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
    async (event, input: PipelineEditorSaveInput) => {
      const via = pipelineIpcProvenanceVia(event.sender);
      const requestId = input?.agentSaveRequestId;
      const byAgent =
        requestId !== undefined || input?.agentRequestedSave === true;
      const asked =
        via !== 'desktop' || byAgent
          ? agentRequestedEditorSave(requestId)
          : undefined;
      if (byAgent && !asked)
        return { success: false, error: SAVE_REQUEST_UNKNOWN };
      const agent =
        via !== 'desktop' ||
        input?.id !== undefined ||
        input?.expectedRevision !== undefined ||
        asked?.turnOrigin !== 'local'
          ? asked
          : undefined;
      const result = await saveEditorPipeline(
        input,
        agent ? { agent } : 'person',
        agent ? undefined : { actor: PERSON_WORKFLOW_ACTOR, via },
      );
      if (
        requestId !== undefined &&
        via === 'desktop' &&
        result.scheduleRefusal !== 'needs_confirmation'
      )
        endAgentRequestedEditorSave(requestId);
      return result;
    },
  );
  registerIpcHandler(
    PIPELINE_CHANNELS.APPROVE_BROWSER_STEPS,
    async (
      _,
      request: ApprovePipelineBrowserStepsRequest,
    ): Promise<IPCResult> => {
      const parsed = BROWSER_STEP_APPROVAL_CHECK.safeParse(request);
      if (!parsed.success)
        return { success: false, error: 'The approval request is not valid.' };
      try {
        validateId(parsed.data.pipelineId, 'pipelineId');
        await assertStoredPipelineContext(parsed.data.pipelineId);
        return await approvePipelineBrowserSteps(
          parsed.data,
          calledUserPipelineIdsIn,
        );
      } catch (error) {
        return { success: false, error: toErrorMessage(error) };
      }
    },
  );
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
        ) ||
        !(
          request.takeOverSchedules === undefined ||
          request.takeOverSchedules === true
        ) ||
        !(
          request.releaseAgentGrant === undefined ||
          request.releaseAgentGrant === true
        )
      )
        return { success: false, error: 'The approval request is not valid.' };
      const archiveImpact =
        request.archiveImpact === undefined
          ? undefined
          : ARCHIVE_IMPACT_CHECK.safeParse(request.archiveImpact);
      if (archiveImpact !== undefined && !archiveImpact.success)
        return { success: false, error: 'The approval request is not valid.' };
      if (archiveImpact?.success === true) {
        const { target, scheduleIds } = archiveImpact.data;
        try {
          validateId(target.projectId, 'project id');
          validateId(target.worktreeId, 'task id');
          for (const chatId of target.chatIds ?? [])
            validateId(chatId, 'chat id');
          for (const scheduleId of scheduleIds)
            validateId(scheduleId, 'schedule id');
        } catch (error) {
          return { success: false, error: toErrorMessage(error) };
        }
      }
      const via = pipelineIpcProvenanceVia(event.sender);
      try {
        await assertStoredPipelineContext(request.pipelineId);
      } catch (error) {
        return { success: false, error: toErrorMessage(error) };
      }
      if (archiveImpact?.success === true) {
        const { target, scheduleIds } = archiveImpact.data;
        let offered: boolean;
        try {
          const { getAutomationsService } =
            await import('../automations/service');
          const automations = getAutomationsService();
          const wanted = new Set(scheduleIds);
          offered = (
            await listArchiveScheduleImpactInBatches(
              (batch) => automations.listArchiveImpact(batch),
              target,
              { complete: true },
            )
          ).some(
            ({ scheduleId, takeover }) =>
              wanted.has(scheduleId) &&
              takeover?.pipelineId === request.pipelineId &&
              takeover.revision === request.revision &&
              takeover.contentDigest === request.contentDigest &&
              takeover.packageDigest === request.packageDigest &&
              (takeover.agentGranted === true) ===
                (request.releaseAgentGrant === true),
          );
        } catch {
          offered = false;
        }
        if (!offered)
          return {
            success: false,
            refusal: 'schedule_changed',
            error:
              'These schedules changed since this warning opened. Check them, then try again.',
          };
      }
      const { authorship, ...approved } = await approvePipelineForSchedules(
        {
          pipelineId: request.pipelineId,
          revision: request.revision,
          contentDigest: request.contentDigest,
          packageDigest: request.packageDigest,
          ...(request.releaseAgentGrant && { releaseAgentGrant: true }),
        },
        via,
      );
      if (!approved.success || request.takeOverSchedules !== true)
        return approved;
      const { takeOverAgentSchedules } =
        await import('../automations/chat-automation-save');
      const schedulesKept = await takeOverAgentSchedules(
        request.pipelineId,
        { actor: PERSON_WORKFLOW_ACTOR, via },
        authorship,
      );
      return schedulesKept === undefined
        ? approved
        : { ...approved, schedulesKept };
    },
  );
  registerIpcHandler(
    PIPELINE_CHANNELS.DELETE,
    async (event, id: string, options?: PipelineDeleteOptions) => {
      const assertCanRemove = remoteBridgeRemovalCheck(event.sender);
      assertCanRemove?.();
      return withPipelineCrudTelemetry(
        { action: 'delete', source: 'user', hasPipelineId: true },
        async (): Promise<IPCResultWithOutcome> => {
          const deleteDefinition = async (
            revision: number | null = null,
          ): Promise<IPCResultWithOutcome> => {
            const result = await deleteUserPipeline(
              id,
              revision,
              undefined,
              assertCanRemove,
            );
            return result.revisionRefused
              ? { success: false, error: result.error }
              : result;
          };
          if (options?.discardInstallAssets !== true) return deleteDefinition();
          const expectedRevision = options.expectedRevision;
          if (
            expectedRevision !== undefined &&
            (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0)
          )
            return {
              success: false,
              error: 'The workflow revision is invalid.',
            };
          return discardStagedAutomationWorkflow(
            id,
            expectedRevision,
            undefined,
            assertCanRemove,
          );
        },
      );
    },
  );
  registerIpcHandler(
    PIPELINE_CHANNELS.DUPLICATE,
    async (
      event,
      request: PipelineLookupRequest,
    ): Promise<IPCResultWithOutcome<PipelineInfo>> => {
      const via = pipelineIpcProvenanceVia(event.sender);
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
        const sourceId = duplicateSourceId(request);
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
      event,
      request: SharedPipelineDeleteRequest,
    ): Promise<{ success: true } | { success: false; error: string }> => {
      const assertCanRemove = remoteBridgeRemovalCheck(event.sender);
      assertCanRemove?.();
      return withPipelineCrudTelemetry(
        { action: 'shared_delete', source: 'shared', hasPipelineId: true },
        async () => {
          try {
            const { clearSharedPipelineListCache } =
              await import('../services/pipelines-service');
            try {
              await deleteSharedPipeline(request.remoteId, {
                clearLinks: true,
                ...(assertCanRemove && { assertCanRemove }),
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
          } catch {}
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

export async function cancelPipelineExecutionFromMain(args: {
  executionId: string;
  getWindow: () => BrowserWindow | null;
}): Promise<ExecutionState> {
  return cancelPipelineThroughLocalWorker(args.executionId);
}

setPipelineExecutionFanOut(pipelineExecutionFanOut(() => null));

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
  if (
    typeof options.requestedOwner === 'string' &&
    parseWorkspaceContext(options.requestedOwner) !== null
  ) {
    sanitized.requestedOwner = options.requestedOwner;
  }
  sanitized.initiator =
    sanitized.initiationSource === 'app_advisor'
      ? { kind: 'app_advisor' }
      : { kind: 'user' };

  return sanitized;
}

async function applyImplicitPlanApproval(args: {
  options: MainProcessExecutePipelineRequestOptions;
  executionId: string;
}): Promise<void> {
  const { options, executionId } = args;
  const planId = options.planId ?? options.eventData?.plan_ready?.planId;
  const { projectId, worktreeId } = options;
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
    getObservabilityService().recordAppDiagnostic({
      version: 1,
      timestamp: new Date().toISOString(),
      kind: 'implicit_plan_approval_failed',
      reason: `implicit plan approval failed (planId=${planId})`,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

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
  slotId?: string;
}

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
  if (
    isRemovedSavedDefinition(
      args.options.pipelineId,
      args.options.pipelinePreferenceLocator,
    )
  )
    return DEFINITION_REMOVED_REFUSAL;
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
  slotId?: string;
}): Promise<PipelineExecutionStartResult> {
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

async function hasNoStoredRun(executionId: string): Promise<boolean> {
  try {
    return (await readStoredPipelineExecution(executionId)) === null;
  } catch (error) {
    reportMainAppError(error, { source: 'workflow_refused_run_read' });
    return false;
  }
}

async function replayThroughLocalWorker(
  control: PipelineControlRequest,
  replay: (secrets: RedeemedExecutionSecrets) => Promise<ReplayResult>,
  brings: PipelineControlBrings = {},
  newRun?: { executionId: string; origin: PipelineTurnOrigin },
): Promise<ReplayResult> {
  try {
    const stored = await readStoredPipelineExecution(
      control.params.executionId,
    );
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
      if (isRunOfRemovedSavedDefinition(stored))
        return DEFINITION_REMOVED_REFUSAL;
    }
    const secretBindings = await buildPipelineSecretBindings({
      workspaceId: stored?.project_id,
    });
    if (newRun) await recordRunOrigin(newRun.executionId, newRun.origin);
    const { state } = await controlPipelineThroughLocalWorker(
      control,
      async (_control, _signal, secrets) => {
        const result = await replay(secrets);
        if (!result.success) throw new PipelineReplayRefusal(result);
        return { outcome: 'started', state: result.data };
      },
      'client',
      secretBindings,
      brings,
    );
    return { success: true, data: state };
  } catch (error) {
    if (
      newRun &&
      !isCanopyOutcomeUnknown(error) &&
      (await hasNoStoredRun(newRun.executionId))
    )
      await forgetRefusedRunOrigin(newRun.executionId);
    return replayRefusal(error);
  }
}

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
    remoteControlBrings(args),
  );
}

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
      getResourceMonitorService().reservePipelineExecutionStart(executionId);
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
      const preferenceEnv = await buildPipelinePreferenceEnv(
        preferences,
        state.project_id,
      );
      const admitStart = (): void =>
        assertWorkflowRunNotHeldNow(state.pipeline_id, state.initiator);
      admitStart();
      const handle = await pipelineExecutorControls.retry(executionId, {
        cwd,
        ...authorization,
        admitStart,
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
      getResourceMonitorService().reservePipelineExecutionStart(
        request.executionId,
      );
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
      const preferenceEnv = await buildPipelinePreferenceEnv(
        preferences,
        state.project_id,
      );
      const admitStart = (): void =>
        assertWorkflowRunNotHeldNow(state.pipeline_id, state.initiator);
      admitStart();
      const handle = await pipelineExecutorControls.retryMatrixJob(request, {
        cwd,
        ...authorization,
        admitStart,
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
      logMainProcessWarn(
        '[pipelines] automation run started without an initiator; recording it as user',
      );
      return { kind: 'user' };
    default:
      return { kind: 'user' };
  }
}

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
  slotId?: string;
}): Promise<PipelineExecutionStartResult> {
  let releaseResourceGuard: (() => void) | null = null;
  const executionId = args.options.executionId ?? createPipelineExecutionId();
  let releaseStartReservation = false;
  let originRecorded = false;
  let sharedPipelineSource: SharedPipelineExecutionSource | undefined;
  try {
    if (args.executionReservationClaimed) {
      if (!isExecutionReservedBy(executionId, 'pipeline-start')) {
        throw new Error(`Execution "${executionId}" is already running`);
      }
      releaseStartReservation = true;
    } else {
      if (!tryReserveExecution(executionId, 'pipeline-start', args.slotId)) {
        throw new Error(`Execution "${executionId}" is already running`);
      }
      releaseStartReservation = true;
    }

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
      getResourceMonitorService().reservePipelineExecutionStart(
        args.slotId ?? executionId,
      );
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
      sendsPersonsMessage,
      turnOrigin,
      ...executionOptions
    } = options;
    if (
      requestedExpectedRevision !== undefined &&
      sharedPipeline !== undefined
    ) {
      return { success: false, error: PIPELINE_REVISION_CHANGED_MESSAGE };
    }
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
    const personGlobalStart = topLevelGlobal && isPersonStart(options);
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
    if (storedPipelineId !== undefined && !topLevelGlobal) {
      await assertStoredPipelineContext(storedPipelineId, targetProjectId);
      if (foregroundOrgDispatch && !storedCurated)
        executionResource = await readStoredPipelineContext(storedPipelineId);
    }
    let pipelineContent = fromCheckout?.pipeline ?? args.pipeline;
    let authorizedPipeline = args.pipeline;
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
    const authorizeForegroundOrganizationRun = async (
      ownerContext: string,
    ): Promise<void> => {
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
    let admittedStatePipelineId: string | undefined;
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
        if (admitted.definition.source === 'user') {
          userPipelineId = executionOptions.pipelineId;
          admittedStatePipelineId = readPipelineLocalMetadata({
            type: 'stored',
            source: 'user',
            value: userPipelineId,
          }).statePipelineId;
          const notReady = inlineRevisionRunRefusal(userPipelineId);
          if (notReady !== undefined) throw new Error(notReady);
          pipelinePreferenceLocator = {
            type: 'stored',
            source: 'user',
            value: userPipelineId,
          };
        }
      } else if (requireSentDefinition === true) {
        return { success: false, error: PIPELINE_REVISION_CHANGED_MESSAGE };
      } else if (
        isRemovedSavedDefinition(
          executionOptions.pipelineId,
          executionOptions.pipelinePreferenceLocator,
        )
      ) {
        throw new PipelineDefinitionRemovedError();
      }
    }
    if (
      options.projectId !== undefined &&
      isCustomBotProject(options.projectId) &&
      options.worktreeId === undefined
    ) {
      const { BOT_HOME_START_REFUSAL, botHomeChildWorkflowRefusal } =
        await import('../automations/bot-home-schedule');
      const initiator = executionOptions.initiator;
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
    if (
      expectedRevision !== undefined &&
      !pipelineFilePath &&
      (admittedDocument === undefined ||
        pipelineDocumentRevision(admittedDocument) !== expectedRevision)
    ) {
      return { success: false, error: PIPELINE_REVISION_CHANGED_MESSAGE };
    }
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
    executionOptions.botModeOrigins = unionStoredBotModeOrigins(
      executionOptions.botModeOrigins,
      initiatorChat !== undefined
        ? await startedWorkBotModeOrigins(initiatorChat)
        : initiator.kind === 'app_advisor'
          ? BOT_MODE_ORIGINS_FLOOR
          : undefined,
      authorBotModeOrigins(workflowAuthor),
    );
    executionOptions.agentOrigin ??= initiatorChat ?? workflowAuthor?.chat;
    if (
      executionOptions.agentOrigin === undefined &&
      executionOptions.botModeOrigins === undefined &&
      sendsPersonsMessage?.(pipelineContent) === true
    )
      executionOptions.botModeOrigins = [];
    if (executionOptions.botModeOrigins === undefined)
      delete executionOptions.botModeOrigins;

    if (
      (executionOptions.initiationSource === 'hook' ||
        executionOptions.initiationSource === 'automation') &&
      backgroundExecutionContextEnabled() &&
      !isDeepStrictEqual(pipelineContent, authorizedPipeline)
    ) {
      throw new Error(backgroundExecutionDeniedMessage('unknown-provenance'));
    }

    let approvedPackage:
      | {
          resolved: Awaited<
            ReturnType<typeof resolveInstalledPipelinePackageForExecution>
          >;
        }
      | undefined;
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
              return isPersonApprovedUserPipeline(
                approvedId,
                pipelineContent,
                (automationPipelinePackage ?? resolved)?.digest,
              );
            }))
          )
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
    const pipelinePackage = approvedPackage
      ? approvedPackage.resolved
      : !curatedId && !sharedPipeline && !pipelineFilePath
        ? await resolveInstalledPipelinePackageForExecution(
            executionOptions.pipelineId,
            admittedDocument,
          )
        : undefined;
    const assetResolution = await resolvePipelineAssetExecutionOptions({
      pipeline: pipelineContent,
      identity: {
        ...pipelineAssetIdentity({
          userPipelineId,
          curatedId,
          sharedPipeline,
          projectPipelineSourcePath,
          pipelinePreferenceLocator,
        }),
        ...(admittedStatePipelineId !== undefined
          ? { statePipelineId: admittedStatePipelineId }
          : {}),
      },
    });
    if (!assetResolution.ok) throw new Error(assetResolution.message);
    if (resourceContextSnapshot !== undefined)
      await assertPipelineContextSnapshot(resourceContextSnapshot);
    await recordStartOrigin(executionId, initiator, turnOrigin);
    originRecorded = true;
    const handle = await startPipelineThroughLocalWorker(pipelineContent, {
      ...executionOptions,
      ...(fromCheckout !== null
        ? {
            pipelineSource: {
              cwd: fromCheckout.sourceCwd,
              filePath: fromCheckout.filePath,
            },
            definitionWorktreeId,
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
      claudeWorkerStrictMcp: isClaudePipelineWorkerTurnedOff(preferences),
      beforeStart: (state) => {
        void setupAppAdvisorPipelineWatchersForExecution({
          state,
          watcherSetups: executionOptions.appAdvisorPipelineWatchers,
          projectId: executionOptions.projectId,
          worktreeId: executionOptions.worktreeId,
        }).catch(() => undefined);
      },
      env: {
        ...pipelineRuntimeEnv.env,
        ...(await buildPipelinePreferenceEnv(
          preferences,
          executionOptions.projectId,
        )),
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
    const refused =
      sandboxErrorCode !== undefined ||
      errorCode === 'service_unavailable' ||
      isOtherAppCopyRefusal(error) ||
      isStoppedPipelineStart(error);
    if (
      refused ||
      (originRecorded &&
        !isCanopyOutcomeUnknown(error) &&
        (await hasNoStoredRun(executionId)))
    )
      await forgetRefusedRunOrigin(executionId);
    if (refused && sharedPipelineSource)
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
  turnChat?: PipelineAgentChatAddress;
  initiationSource?: 'user' | 'automation' | 'portal';
  getWindow: () => BrowserWindow | null;
  onEvent?: ExecutionOptions['onEvent'];
  onStepOutput?: ExecutionOptions['onStepOutput'];
};

export async function rerunPipelineExecutionFromMain(
  args: RerunPipelineExecutionArgs,
): Promise<ReplayResult> {
  const { executionId } = args;
  const rerunExecutionId = args.rerunExecutionId ?? randomUUID();
  let origin: PipelineTurnOrigin;
  try {
    validateId(executionId, 'executionId');
    if (args.rerunExecutionId) {
      validateId(args.rerunExecutionId, 'rerunExecutionId');
      if (args.rerunExecutionId === executionId) {
        throw new Error('rerunExecutionId must differ from executionId');
      }
    }
    origin = strictestOrigin(
      await originOfRun(executionId),
      args.turnChat ? await readTurnOrigin(args.turnChat) : 'local',
    );
  } catch (error) {
    return { success: false, error: formatPipelineExecutionError(error) };
  }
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
    remoteControlBrings({
      onEvent: args.onEvent,
      onStepOutput: args.onStepOutput,
    }),
    { executionId: rerunExecutionId, origin },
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
    const reservedRerunExecutionId = args.rerunExecutionId ?? randomUUID();
    const resourceGuard =
      getResourceMonitorService().reservePipelineExecutionStart(
        reservedRerunExecutionId,
      );
    releaseResourceGuard = (): void => resourceGuard.release();

    const { runtime, state } = await loadExecutionForReplay(
      executionId,
      createMonitoredElectronExecutionRuntime(getWindow),
    );
    return await withReplayTargetRuntimeStartReservation(state, async () => {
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
      reserveExecution(reservedRerunExecutionId);
      rerunExecutionId = reservedRerunExecutionId;
      const authorization = await authorizePipelineReplay(state);
      const preferenceEnv = await buildPipelinePreferenceEnv(
        preferences,
        state.project_id,
      );
      const admitStart = (): void =>
        assertWorkflowRunNotHeldNow(state.pipeline_id, state.initiator);
      admitStart();
      const handle = await pipelineExecutorControls.rerun(executionId, {
        cwd,
        ...authorization,
        admitStart,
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
      _event,
      pipeline: Pipeline,
      options: ExecutePipelineRequestOptions & PipelineRunLocationRequest,
    ) => {
      if (options.targetId !== undefined) {
        const { startCloudPipelineRun } = await import('./cloud-pipeline-runs');
        return startCloudPipelineRun(options);
      }
      return startPipelineExecutionFromMain({
        pipeline,
        options: sanitizeRendererExecuteOptions(options),
        getWindow,
      });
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
        const { cancelQueuedHookPipeline } =
          await import('../lib/hook-pipeline');
        if (!(await cancelQueuedHookPipeline(queueId)))
          throw new Error(
            'This workflow already started; stop the run itself.',
          );
        return { success: true };
      } catch (error) {
        return { success: false, error: String(error) };
      }
    },
  );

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
      const partial =
        daemon.served && daemon.data.projectDiscoveryPartial === true;
      if (daemon.served && (daemon.data.complete === true || partial)) {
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
      return listPipelinesForWorktreeReadOnlyFallback(target);
    },
  );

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
        let locatorValid = true;
        try {
          validatePipelineDefinitionLocator(request.pipelineId, 'pipelineId');
        } catch {
          locatorValid = false;
        }
        if (locatorValid) {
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
              }
            } catch {}
          }
        }
      }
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
            if (daemon.served && !hasActiveExecution(executionId)) {
              return {
                success: false,
                error:
                  daemon.reason === 'owned_elsewhere'
                    ? `Execution "${executionId}" is running in another process`
                    : `Execution "${executionId}" not found`,
              };
            }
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
        if (getStepLogGeneration(resolvedPath) === undefined) {
          const daemon = await readPipelineStepLogInDaemon(
            { kind: 'relativePath' as const, relativePath },
            format,
          );
          if (daemon.served) {
            return { success: true, data: daemon.data };
          }
        }
        const data = await readStepLogFile(resolvedPath, { format });
        return { success: true, data };
      } catch (error) {
        return { success: false, error: String(error) };
      }
    },
  );
}
