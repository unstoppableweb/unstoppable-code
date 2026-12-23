import { withBotModeRunFacts } from './bot-mode-run-facts';
import type {
  ArchiveScheduleImpact,
  ArchiveScheduleTarget,
} from '@canopy/protocol/automations';
import {
  authorBotModeOrigins,
  unionStoredBotModeOrigins,
  type StoredBotModeOrigins,
} from '@canopy/protocol/bots/bot-mode-origins';
import { SHARED_ARTIFACT_PUBLISH_REQUEST_SUPERSEDED } from '@canopy/protocol/shared-artifacts';
import { workflowWebhookDefinitionRevision } from '@canopy/core-runtime/node/pipeline/workflow-webhooks';
import { workflowAuthorForAgentChat } from '../lib/workflow-provenance-author';
import { workflowProvenanceLogReader } from '../lib/workflow-provenance-references';
import {
  normalizeWorkflowProvenanceLog,
  workflowProvenanceMaker,
  type WorkflowProvenanceLog,
  type WorkflowProvenanceAuthor,
} from '@canopy/protocol/pipelines';
import {
  archiveScheduleHistory,
  CONVERSION_SCHEDULE_AUTHOR,
  DESKTOP_SCHEDULE_AUTHOR,
  normalizeRemovedScheduleHistory,
  type RemovedScheduleHistory,
  recordScheduleCreation,
  recordScheduleEdit,
  noteInstallScheduleCreated,
  recordScheduleWrite,
  scheduleInstallWriteRefusal,
} from './schedule-provenance';
import { withScheduleAddedBy } from './schedule-added-by';
import {
  deriveWorkflowTarget,
  projectWorkflowTarget,
  workflowTargetsBot,
  type WorkflowTarget,
} from '@canopy/pipeline-interop/workflow-target';
import { isBotsExperimentEnabled } from '../bots/gate';
import {
  BOT_SCHEDULE_LIMIT,
  BOT_SCHEDULE_LIMIT_ERROR,
} from './schedule-mutation-policy';
import {
  automationRunAwaitsWorkflow,
  automationRunHoldsActivity,
} from '@canopy/desktop-shared/lib/automation-run-phase';
import { nativeAutomationTarget } from '@canopy/desktop-shared/lib/workflow-target';
import { withoutAccountsPickedOver } from '@canopy/desktop-shared/lib/effective-plugin-selections';
import {
  assertAutomationAccountsReady,
  setAutomationAccountNoticeWindow,
} from './automation-account-preflight';
import { parsePipelineAgentAliasRoute } from '@canopy/pipeline-interop/agent-alias-model';
import {
  assertAgentModelAdmission,
  resolveBotChatStartSelection,
} from '../agents/agent-default-model';
import {
  assertCoworkChatRootPresent,
  assertCoworkWorkspaceRootPresent,
} from '../lib/cowork-folder-guard';
import { isDeepStrictEqual } from 'node:util';
import { backgroundServiceReady } from '../agent-runs/background-service-refusal';
import { CanopyOperationError } from '@canopy/core-runtime';
import {
  DEFAULT_ARTIFACT_REPUBLISH_GRANT_DEPS,
  artifactRepublishGrantLabel,
  grantsOf,
  isArtifactRepublishBinding,
  isArtifactRepublishEligible,
  isPendingGrantRevocation,
  issueArtifactRepublishGrant,
  revokeArtifactRepublishGrant,
  withDroppedGrants,
  type ArtifactRepublishGrantDeps,
  type PendingGrantRevocation,
} from './artifact-republish-grants';
import { subscribeCanopyCloudAccountChanges } from '../lib/canopy-cloud-account-store';
import { parsePipelineText } from '@canopy/execution-engine/pipelines/parse-pipeline';
import { normalizePipelineInputs } from '@canopy/pipeline-interop/normalize-pipeline';
import {
  inspectStoredPipelineDocument,
  readStoredPipelineDocument,
} from '@canopy/execution-engine/pipelines/store-read';
import { pipelineDefinitionChecksum } from '@canopy/core-runtime/node/pipeline';
import { isUuid } from '@canopy/protocol/uuid';
import { ownedPipelineToChatAction } from '@canopy/desktop-shared/lib/chat-automation-conversion';
import { isCoworkWorkspace } from '../lib/workspace-registry';
import { getSharedPipelineForExecutionContext } from '../pipelines/canopy-server-client';
import {
  assertStoredPipelineContext,
  readStoredPipelineContext,
} from '../pipelines/pipeline-install-context';
import { readChatTabsFile } from '../lib/chat-tabs-reader';
import { DiscoveryError } from '../project-discovery/errors';
import {
  loadExecutionState,
  resolvePipelineInputs,
} from '@canopy/execution-engine/node/pipelines/executor';
import type { ChildPipelineAuthorization } from '@canopy/execution-engine/node/pipelines/executor/child-pipeline-resolver';
import {
  backgroundExecutionDeniedMessage,
  backgroundExecutionRetryMessage,
  backgroundExecutionUnavailableMessage,
  pipelineContextResources,
  localPipelineContextResources,
  savingOffIgnoresRefusal,
} from '@canopy/desktop-shared/node/background-execution-context';
import type { ResourceContextDecision } from '@canopy/execution-engine/lib/resource-context-policy';
import {
  resourceContextEnabled,
  resourceContextSnapshot,
  assertResourceContextSnapshot,
  assertResourceContext,
  assertResourceContextForContext,
  resourceAccountSnapshot,
  assertResourceAccountSnapshot,
} from '../lib/resource-context';
import { ResourceContextUnavailableError } from '../lib/resource-context-error';
import {
  assertInstalledResourceContext,
  recordResourceInstall,
} from '../lib/resource-install-context';
import { getSharedAutomation } from './canopy-server-client';
import {
  recordSharedItemInstall,
  recordSharedItemUninstall,
} from '../canopy-cloud/shared-item-subscriptions';
import { createHash, randomUUID } from 'node:crypto';
import { stableStringify } from '@canopy/desktop-shared/lib/stable-hash';
import {
  definedKeys,
  plainBotRoutine,
} from '@canopy/desktop-shared/lib/bot-always-allow';
import {
  keptRoutineSettings,
  projectOwnedChatAutomation,
} from './owned-chat-projection';
import {
  wakeCheckWriteOutcome,
  type BotWakeCheckIo,
  type BotWakeCheckRoutine,
  type BotWakeCheckWriteOutcome,
} from '@canopy/core-runtime/node/bots/wake-check';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { BrowserWindow } from 'electron';
import { BRAND } from '@canopy/brand/current';
import {
  getExecutionHarnessForModel,
  getModelSource,
  isInheritingAgentModel,
  IPC_CHANNELS,
  APP_ADVISOR_PROJECT_ID,
  APP_ADVISOR_WORKTREE_ID,
  STANDALONE_CHAT_PROJECT_ID,
  COWORK_HOME_WORKTREE_ID,
  WORKSPACE_ROOT_REPO_ID,
  hasAnySelections,
  resolveKnownModel,
  resolveProviderModelConfig,
  requireProviderForModel,
  type AgentScheduledSend,
  type AgentModelConfig,
  type AgentProviderType,
  type AppAdvisorWindowCommand,
  type AppAdvisorWindowOpenRequest,
  type AppAdvisorWindowState,
  type AutomationAction,
  type AutomationArtifactRepublishBinding,
  type AutomationArtifactRepublishRequest,
  type ApproveAutomationSharedPipelineReviewRequest,
  type ApproveAutomationSharedPipelineReviewResponse,
  type AutomationCreateRequest,
  type AutomationCancelRunRequest,
  type AutomationDeleteRequest,
  type AutomationIfCommandIdempotencyScope,
  type AutomationCloudScheduleStub,
  type AutomationMutationResponse,
  type AutomationArtifactRepublishFailure,
  type AutomationScheduleMoveModels,
  type AutomationScheduleMoveRequest,
  type AutomationScheduleMoveResponse,
  type AutomationRunHistoryRequest,
  type AutomationRunHistoryResponse,
  type AutomationRunTrigger,
  type AutomationTrigger,
  type AutomationRemoteMetadata,
  type AutomationRunNowRequest,
  type AutomationFailureReason,
  type AutomationSkipReason,
  type AutomationUpdateRequest,
  type AutomationsListResponse,
  type ChatModel,
  type ModelDefaultsByProvider,
  type PreferencesData,
  type ChatTabPluginSelections,
  type ThinkingLevel,
  type ScheduledActivity,
  type ScheduledActivityRun,
  type SidebarItem,
  type UsageLimitedChatTarget,
  type WorktreeGitFailedEvent,
} from '@canopy/desktop-shared/types';
import type { PipelineShareInstallPin } from '@canopy/protocol/pipelines';
import type { RemoteControlChatScheduledMessages } from '@canopy/protocol/remote-control/shell';
import { worktreeNameOf } from '@canopy/protocol/worktree-reference';
import {
  isSavedWorktreeReference,
  worktreeIdForSavedReference,
} from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import { isAutomationFailureReason } from '@canopy/protocol/agent-artifacts';
import { CLOUD_MODEL_UNCONFIRMED_CODE } from '@canopy/protocol/canopy-core';
import type {
  CloudModelPreflightResult,
  PipelineSchedule,
  PipelineScheduleDestination,
  PipelineScheduleUpdateParams,
  PipelineScheduleWorkflowInput,
} from '@canopy/protocol/canopy-core';
import {
  isAutomationExecutionLocation,
  projectKindToTargetContext,
  validateSharedAutomationTargetRequirement,
} from '@canopy/protocol/automations';
import type { SidebarItemGroupScope } from '@canopy/protocol/sidebar';
import {
  automationTargetBindingChanged,
  automationTargetMismatchMessage,
  resolveLocalAutomationTargetRequirement,
} from '@canopy/desktop-shared/lib/automation-target';
import {
  isGlobalPipelineAutomationAction,
  pipelineAutomationTaskId,
  pipelineAutomationWorkspaceId,
  resolveAutomationPipelineTarget,
  PIPELINE_TARGET_NEW_WORKTREE_COWORK_ERROR,
  PIPELINE_TARGET_OWNER_MISMATCH_ERROR,
  PIPELINE_TARGET_PROJECT_ROOT_REQUIRED_ERROR,
  PIPELINE_TARGET_REQUIREMENT_GLOBAL_ERROR,
  PIPELINE_TARGET_TASK_MISSING_ERROR,
  type PipelineAutomationAction,
  type ResolvedAutomationPipelineTarget,
} from '@canopy/desktop-shared/lib/automation-pipeline-target';
import {
  approvalCompatibleDefaultProvider,
  resolveOptionalLaneAwareDefaultSelection,
  type LaneCredentialScope,
} from '../lib/default-model-lane-resolver';
import { requireSavedLocalDefaultKept } from '../lib/saved-local-default';
import { resolveCoworkWorkspaceId } from '../lib/cowork-migration-map';
import {
  getTriggerInputDefs,
  getTriggerTypes,
} from '@canopy/execution-engine/types/pipeline';
import {
  scheduleRunEvent,
  scheduleTriggerStop,
} from '@canopy/desktop-shared/lib/schedule-run-event';
import {
  SCHEDULE_BOT_GROUP_MESSAGE,
  scheduleBotGroupConflict,
} from '@canopy/desktop-shared/lib/schedule-bot-group';
import {
  SCHEDULE_LIVE_SHARE_WORKFLOW_MESSAGE,
  SCHEDULE_TRIGGER_REQUIRED_MESSAGE,
  SCHEDULE_PROJECT_WORKFLOW_MESSAGE,
  SCHEDULE_AUTOMATION_PACKAGE_WORKFLOW_MESSAGE,
  SCHEDULE_UNAPPROVED_WORKFLOW_MESSAGE,
  SCHEDULE_UNREADABLE_PACKAGE_MESSAGE,
  SCHEDULED_WORKFLOW_REFUSAL_CODE,
  ScheduledWorkflowRefusal,
  scheduleTriggerStopMessage,
} from './scheduled-workflow-refusal';
import { readApprovedStoredUserPipeline } from '../pipelines/pipeline-person-approval';
import { withPipelineScheduleGuard } from '../pipelines/pipeline-schedule-guard';
import { agentDispatchTargetRefusal } from './agent-dispatch-target';
import { executorInputDefs } from './schedule-save-check';
import { getPersistedClaudeChatInterfaceMode } from '../lib/claude-tui-chats';
import {
  getNextCronRun,
  getNextAutomationTriggerRun,
  interpolateAutomationActionIfCommandOutput,
  parseAutomationIfCommandOutput,
  normalizeAutomationDependencies,
  normalizeAutomationSharedPipelineReview,
  automationPipelineSpeedError,
  validateAutomationAction,
  validateAutomationActionForWrite,
  validateAutomationArtifactRepublishRequest,
  validateAutomationCreateRequest,
  validateAutomationDependencies,
  validateAutomationIfCommand,
  validateAutomationSharedPipelineReview,
  validateAutomationTrigger,
} from '@canopy/desktop-shared/lib/automations';
import {
  nextUsageLimitResumeCheckAt,
  RESUME_START_SPACING_MS,
  USAGE_RESUME_EXPIRY_MS,
  USAGE_RESUME_NOT_PENDING,
  USAGE_RESUME_REFUSAL_MESSAGES,
  type UsageResumeRefusal,
} from '@canopy/desktop-shared/lib/usage-limit-resume-outlook';
import {
  desktopUsageResumeGate,
  findUsageResumeEntry,
  isUsageResumeAction,
  matchesUsageResumeBinding,
  qualifyUsageResumeChecks,
  USAGE_RESUME_EXPIRED,
  USAGE_RESUME_INELIGIBLE,
  usageResumeBinding,
  usageResumeExpired,
  usageResumeTarget,
  type UsageResumeAction,
  type UsageResumeCheck,
  type UsageResumeDecision,
  type UsageResumeQualification,
} from './usage-limit-resume-gate';
import {
  accountMayRunIn,
  authorizeBackgroundExecution,
  authorizeBackgroundRead,
  automationActionDestination,
  backgroundExecutionContextEnabled,
  automationBindingContext,
  automationContextRefusal,
  captureBackgroundExecutionContext,
  describeAutomationContextMismatch,
  backgroundDestinationWorkspaceId,
  persistedPipelineContextResources,
  resolveMovedTargetOwnershipChange,
} from '../services/background-execution-context';
import {
  parseWorkspaceContext,
  serializeWorkspaceContext,
  type WorkspaceContext,
} from '@canopy/protocol/workspace-context';
import { runAutomationIfCommand } from './if-command-runner';
import {
  CLOUD_SCHEDULE_MESSAGES,
  CloudScheduleRemoteError,
  cachedCloudRecord,
  cloudScheduleRecordCache,
  UNAVAILABLE_CLOUD_SCHEDULE_HOST,
  UNAVAILABLE_CLOUD_SCHEDULE_REMOTE,
  cloudScheduleDestination,
  cloudScheduleTrigger,
  cloudScheduleWorkflow,
  firesLocally,
  hostTimeZone,
  isCloudScheduleStub,
  localRecordFromCloud,
  normalizePersistedLocation,
  type CloudScheduleHost,
  type CloudScheduleRemote,
} from './cloud-schedules';
import {
  CLOUD_DESTINATION_MESSAGES,
  cloudDestinationFor,
  isPickableCloudDestination,
  localDestinationOf,
  type CloudSchedulePlace,
} from './cloud-schedule-destinations';
import { decideIfCommandGate } from './if-command-gate';
import {
  automationDefinitionResource,
  isContextOwnedInstall,
  publicInstallOwner,
} from './activity-owner';
import {
  AutomationStateCommitSchema,
  StoredAutomationRunSchema,
  type AutomationStateCommit,
  type AutomationEdit,
} from '@canopy/protocol/canopy-core';
import {
  AutomationStoreNotSent,
  automationArchive,
  readAutomationState,
  commitAutomationState,
  serveAutomationDuePasses,
  settleAutomationRun,
  type AutomationDuePassResult,
} from '../lib/daemon-automation-store-route';
import { listAutomationRunsInDaemon } from '../lib/daemon-automation-run-route';
import {
  assertCurrentScheduleStartAllowed,
  guardScheduleStart,
  hasRollbackDisabledForPipeline,
  isPipelineHeldFailClosed,
  isRollbackBlocked,
  isRollbackDisabledActive,
  isRollbackDisabledLoaded,
  isScheduleHeldFailClosed,
  onCurrentScheduleStartHold,
  scopeCurrentScheduleStart,
  SCHEDULE_FAIL_CLOSED_RUN_MESSAGE,
  whenRollbackDisabledLoaded,
} from './schedule-fail-closed-hold';
import { migrateAutomationRunArchive } from './run-archive-migration';
import { getDataDir, getChatProjectsFilePath } from '../lib/paths';
import { reportMainAppError } from '@canopy/desktop-instrumentation/node';
import {
  logMainProcessError,
  logMainProcessWarn,
} from '../lib/main-process-logging';
import { isCursorRuntimeAvailable } from '../cursor/runtime-availability';
import { rebindAgentSenderRequest } from '../agent-messaging/sender-context';
import {
  AUTOMATION_WORK_ENTRY_UNAVAILABLE_MESSAGE,
  AutomationRunFailure,
  automationSendCaller,
  automationSendIds,
  dispatchAutomationAction,
  dispatchAutomationCreation,
  staysNativeAutomationSend,
} from './automation-send';
import {
  APP_ADVISOR_BOT_ID,
  BOT_PRIMARY_SCOPE_ID,
  botIdForProjectId,
  isBotId,
  isBotProjectId,
  projectIdForBotId,
} from '@canopy/protocol/chat-targets';
import {
  dropStaleUsageWait,
  recordUsageWait,
  usageHoldProvider,
  USAGE_HOLD_PROVIDERS,
  type BotRoutineRun,
  type UsageHoldProvider,
} from './bot-routine-usage-hold';
import {
  creditsHoldIsCurrent,
  creditsHoldWorkflowRevision,
  creditsWorkOwner,
  CreditsSpendability,
  dropStaleCreditsHold,
  executionOutOfAiCredits,
  holdForCredits,
  readCreditsSpendable,
  contextOwner,
  refusalBillingOwner,
  refusedChatWallet,
  refusedReply,
  pausedRefusalOwner,
  refusalSignInProvider,
  refusingExecution,
  watchCreditsAccount,
} from './credits-hold';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import {
  botHomeChildWorkflowRefusal,
  botHomeScheduleBotId,
  botHomeScheduleCwd,
  botHomeScheduleRefusal,
} from './bot-home-schedule';
import {
  getProviderUsageLockState,
  subscribeProviderClear,
  whenProviderUsageLockStarted,
} from '../agents/provider-usage-lock';
import { subscribeNativeAccountChange } from '../agents/native-account-change';
import { resolveAiCreditsRoutingActivation } from '../agents/ai-credits-routing';
import {
  resolveAutomationPrimaryTab,
  type AutomationPrimaryTab,
} from './automation-primary-tab';
import {
  resolveAutomationApprovalMode,
  resolveAutomationPromptPlugins,
  resolveChatTurnOverride,
  selectedTurnHarness,
  withPromptPluginSelections,
  type ExistingTabDispatchOptions,
} from '../agent-messaging/turn-override';
import {
  assertOpenCodeConnectionGeneration,
  getOpenCodeConnectionGeneration,
} from '../opencode/connection';
import { sidebarItemGroupsService } from '../services/sidebar-item-groups-service';
import {
  assertTerminalChatAcceptsSettings,
  buildExistingTabDispatchOptions,
  ExistingTabDispatchTargetNotFoundError,
  TARGET_CHAT_READONLY_MESSAGE,
  sendWorktreeChatMessage,
} from '../services/chat-service';
import {
  ChatSendCommitRefusedError,
  type ChatSendBeforeCommitCheck,
} from '../services/chat-dispatch-authorization';
import {
  archiveMultiRepoWorktree,
  archiveSingleRepoWorktree,
  createMultiRepoWorktree,
  createSingleRepoWorktree,
} from '../lib/worktree-service';
import { readAllSidebarItems } from '../lib/sidebar-items';
import { readWorkspaceWorktreesDetailed } from '../lib/workspace-persistence';
import { resolveWorkspaceReferenceRepoPath } from '../lib/workspace-reference-repo';
import { resolveContainedRealPath } from '../lib/path-safety';
import { validateOptionalRepoId } from '../lib/validation';
import { sendToWindow } from '../lib/window-send';
import { reserveWorkspaceTargetRuntimeStart } from '../lib/workspace-target-exclusion';
import {
  getCoworkWorkspaceRootDir,
  getWorkspaceWorktreeRepoDir,
  getWorkspaceWorktreeRootRepoDir,
  getWorkspaceWorktreesRootDir,
} from '../lib/paths';
import {
  executionContextSatisfies,
  normalizePipelineScopes,
} from '@canopy/execution-engine/pipelines/scope';
import {
  discoverProjectPipelines,
  readProjectPipelineWithinBounds,
  readProjectPipelinesWithinBounds,
  UNATTENDED_PROJECT_DISCOVERY_LIMITS,
  loadProjectPipelineWithinBounds,
} from '../pipelines/project-pipeline-discovery';
import { startPipelineExecutionFromMain } from '../pipelines/pipeline-handlers';
import {
  getUserPipelineOwner,
  readUserPipelineLocalRunOwner,
  validatePipelineOwnerTargetsOnSave,
} from '../pipelines/pipeline-owner-policy';
import {
  clearUserPipelinePersonAuthored,
  isPipelineLocalMetadataReadable,
  pipelineMarkerRefusalMessage,
  restoreUserPipelinePersonAuthored,
  userPipelinePersonAuthorship,
  userPipelineLocalMetadataSnapshot,
} from '../pipelines/pipeline-local-metadata-store';
import { listWorkEntryIds } from '../lib/cowork-work-entries';
import type { AppAdvisorToolRuntimeSurfaces } from '../app-advisor/runtime';
import { normalizePipelinePluginCollectionPreferences } from '@canopy/execution-engine/node/pipelines/plugin-collection-store';
import { resumePipelineExecutionFromMain } from '../pipelines/pipeline-resume-service';
import * as pipelineStore from '../pipelines/pipeline-service';
import { pipelineDefinitionRecoveryRefusal } from '../pipelines/pipeline-install-intents';
import type {
  ExecutionEvent,
  ExecutionState,
  Pipeline,
  PipelineAgentAuthor,
  PipelineAgentChatAddress,
  PipelineData,
  PipelineExecutionInitiator,
  PipelineInputValue,
  PipelinePreferenceLocator,
  PipelineModelAliasPreference,
  PipelinePluginCollectionPreference,
} from '@canopy/execution-engine/types/pipeline';
import { readPreferencesFile } from '../lib/preferences-store';
import { lastChatSendRunResult } from './pipeline-run-chat-sends';
import {
  workflowRunOutcome,
  type WorkflowRunOutcome,
} from './workflow-run-outcome';
import {
  findRunRepublishRefusal,
  recordRunRepublishOutcome,
  settleRunRepublishRefusal,
} from './run-republish-refusals';
import {
  deleteOwnedPipeline,
  ownedChatPipelineState,
  ownedPipelineId,
  ownsOrchestratorPromptPipeline,
} from './owned-pipeline';
import {
  WORKFLOW_DELETE_FAILED,
  WORKFLOW_DELETE_RUNNING,
  WORKFLOW_RELEASE_FAILED,
  INSTALLED_OWNER_RETARGET_REFUSED,
  addedScheduleRefusal,
  heldWorkflowDelete,
  bundledPackageHolder,
  claimInstalledPipeline,
  handOffInstall,
  hideOrchestratorPipelineForSchedule,
  inheritedInstallOwner,
  installSuccessor,
  reconcileInstalledPipelineOwner,
  isSharedByOtherSchedules,
  keepLastScheduleValues,
  keptWorkflowPipeline,
  calledUserPipelineIds,
  calledUserPipelineIdsIn,
  markSharedWorkflowPage,
  pipelineOwnerRecord,
  pipelineSchedules,
  releaseOwnedPipeline,
  scheduleInstall,
  scheduledUserPipelineId,
  targetsAgentHiddenPipeline,
  usesInputOnlyInRunScripts,
  schedulePersonTakeover,
  schedulePersonTakeoverHolds,
  scheduleRunAgentAuthor,
  type SchedulePersonTakeover,
  userPipelineMetadata,
  type OwnedPipelineRelease,
} from './workflow-schedules';
import {
  repinConvertedPackageInstall,
  verifyOwnedPipelinePackage,
} from './owned-pipeline-package';
import type { OwnedPipelineReplacement } from './chat-automation-conversion';
import { refusesNativeChatDispatch } from './native-chat-dispatch';
import {
  type BOT_TEMPLATE_REVIEW_HOLD,
  isReviewHeld,
  REVIEW_HOLD_DELETE_MESSAGE,
  REVIEW_HOLD_MOVE_MESSAGE,
  readReviewHold,
  reviewHoldRunMessage,
  reviewHoldUpdateRefusal,
  SHARED_BOT_REVIEW_HOLD,
  sharedBotUpdateAction,
} from './review-hold';
import {
  assertAgentRouteModel,
  formatInheritedAgentRoute,
} from '../agents/agent-default-model';
import { mergePluginSelections } from '../lib/plugin-selection-utils';
import {
  readAutomationProjectDefaults,
  resolveBackgroundChatPluginSelections,
} from '../plugins/global-plugin-overlay';
import { normalizePluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import { resolveConfiguredPrompt } from '../lib/configured-prompt-resolution';
import { isRecord } from '../lib/type-guards';
import { interpolateKnownInputs } from '@canopy/execution-engine/node/pipelines/executor/expression-evaluator';
import { isE2eBuild } from '../lib/e2e-gate';
import {
  isRealisticStartupPerformanceEnabled,
  recordRealisticStartupPerformanceEvent,
} from '../lib/realistic-startup-performance';
import { getActiveSessionInfos } from '@canopy/core-runtime/node/agent/session';
import {
  removeAutomationCapabilityPackageInstall,
  resolveInstalledAutomationPackageOverlay,
  resolveInstalledAutomationPipelinePackage,
  SharedPipelinePinMismatchError,
  assertSharedPipelineMatchesAutomationInstallPin,
  verifySharedPipelineAutomationInstallPin,
} from '../pipelines/pipeline-package-service';

interface AutomationsFile {
  version: 1;
  updatedAt: string;
  activities: ScheduledActivity[];
  recentRuns: ScheduledActivityRun[];
  removedScheduleHistory?: RemovedScheduleHistory[];
  /**
   * CAN-8019 (A6): republish grants main still owes the server a revocation
   * for, recorded in the same write that removed their binding.
   */
  pendingGrantRevocations?: PendingGrantRevocation[];
}

/**
 * Schedule history as the automations file last committed it (BOTS-17
 * phase 02). Readers get this, never the in-memory file a pending write is
 * changing, so a read during a save sees the whole old or new history.
 */
export interface CommittedScheduleProvenance {
  /** Current schedules with a log, and the workflow each targets now. */
  readonly schedules: readonly {
    readonly scheduleId: string;
    readonly pipelineId?: string;
    readonly log: WorkflowProvenanceLog;
  }[];
  /**
   * Removed schedules' retained history, with the target and owner kept
   * beside it since CAN-8143 (absent on older entries).
   */
  readonly removed: readonly RemovedScheduleHistory[];
}

function committedScheduleProvenance(
  file: Pick<AutomationsFile, 'activities' | 'removedScheduleHistory'>,
): CommittedScheduleProvenance {
  return {
    schedules: file.activities.flatMap((activity) => {
      const log = activity.workflowProvenance;
      if (!log) return [];
      const pipelineId = scheduledUserPipelineId(activity);
      return [
        {
          scheduleId: activity.id,
          ...(pipelineId ? { pipelineId } : {}),
          log,
        },
      ];
    }),
    removed: file.removedScheduleHistory ?? [],
  };
}

const ARTIFACT_REPUBLISH_SUPERSEDED = {
  kind: 'failed_precondition',
  code: SHARED_ARTIFACT_PUBLISH_REQUEST_SUPERSEDED,
} satisfies AutomationArtifactRepublishFailure;

/** Only the editor and agents may set or clear the republish binding. */
export const ARTIFACT_REPUBLISH_BINDER_ONLY =
  'Keeping an artifact updated can only be set up in the workflow editor or by an agent.';

/** How long after startup, and between sweeps, pending revocations retry. */
const GRANT_REVOCATION_RETRY_MS = 60_000;
/** A session prompt's chat is gone (also CAN-10128's daemon presence check). */
const SESSION_CHAT_UNAVAILABLE_MESSAGE =
  'That chat is no longer available. Edit this workflow and pick another destination.';
const SESSION_CHAT_ARCHIVED_MESSAGE =
  'That chat is archived and cannot receive workflow messages. Edit this workflow and pick another destination.';

const SHARED_PIPELINE_REVIEW_MESSAGE =
  'This workflow was updated, so take a look before it runs again.';

export const UNCONVERTED_CHAT_AUTOMATION_MESSAGE =
  'This schedule has to move to a workflow before it can run. Restart the app to move it, then run it again.';

/** A busy chat's usage check looks again on the lock's cadence (CAN-8505). */
const BUSY_USAGE_RESUME_RETRY_MS = 5 * 60_000;

/**
 * A scheduled usage resume found its chat busy, so it sent and queued nothing
 * (CAN-8505). The run is skipped and, unless someone changed the check
 * meanwhile, the check tries again later.
 */
class UsageResumeTargetBusyError extends Error {
  constructor(
    readonly binding: UsageResumeAction['usageResumeInterruption'],
    manual: boolean,
  ) {
    super(
      manual
        ? 'The chat was busy, so nothing was sent.'
        : 'The chat was busy, so nothing was sent. The resume will try again.',
    );
    this.name = 'UsageResumeTargetBusyError';
  }
}

/**
 * CAN-9878 R5: a scheduled Bot or Orchestrator resume refused at dispatch.
 * Its message is a fixed one per reason, which the chat's notice maps.
 */
class UsageResumeRefusedError extends Error {
  constructor(readonly refusal: UsageResumeRefusal) {
    super(USAGE_RESUME_REFUSAL_MESSAGES[refusal]);
    this.name = 'UsageResumeRefusedError';
  }
}

/**
 * A chat automation that converts to a workflow reached the native chat
 * dispatch, which only automations that stay native still use (deferred.md
 * item 2). The migration missed it, so its run fails instead of sending.
 */
export class UnconvertedChatAutomationError extends Error {
  readonly code = 'unconverted_chat_automation';

  constructor() {
    super(UNCONVERTED_CHAT_AUTOMATION_MESSAGE);
    this.name = 'UnconvertedChatAutomationError';
  }
}

class SharedPipelineReviewRequiredError extends Error {
  readonly remoteId: string;
  readonly pipelineName?: string;
  readonly installPin: PipelineShareInstallPin;

  constructor(
    remoteId: string,
    installPin: PipelineShareInstallPin,
    pipelineName?: string,
  ) {
    super(SHARED_PIPELINE_REVIEW_MESSAGE);
    this.name = 'SharedPipelineReviewRequiredError';
    this.remoteId = remoteId;
    this.installPin = installPin;
    this.pipelineName = pipelineName;
  }
}

interface SharedPipelineReviewOutcome {
  review: NonNullable<ScheduledActivity['sharedPipelineReview']>;
  installPin: PipelineShareInstallPin;
  enabledIntentRevision: number;
}

function actionMatchesSharedPipelineReviewOutcome(
  action: AutomationAction,
  outcome: SharedPipelineReviewOutcome,
): boolean {
  if (
    action.type !== 'worktree_pipeline' ||
    action.pipelineSource !== 'shared' ||
    action.sharedPipeline?.remoteId !== outcome.review.remoteId
  ) {
    return false;
  }
  const currentPin = action.sharedPipeline.installPin;
  if (!currentPin) return false;
  return (
    currentPin.pipelineContentHash === outcome.installPin.pipelineContentHash &&
    currentPin.distributionMode === outcome.installPin.distributionMode &&
    currentPin.packageDigest === outcome.installPin.packageDigest
  );
}

/**
 * CAN-10697: the checksum of the workflow text stored now, as the Workflow
 * page's read or save reported it (`PipelineInfo.textChecksum`).
 */
function storedWorkflowTextChecksum(pipelineId: string): string | null {
  const stored = inspectStoredPipelineDocument(pipelineId);
  return stored.kind === 'stored'
    ? pipelineDefinitionChecksum(stored.rawContent)
    : null;
}

function isPipelineModelAliasPreference(
  value: unknown,
): value is PipelineModelAliasPreference {
  if (!isRecord(value)) return false;
  if (value.mode === 'reset') return true;
  if (value.mode === 'agent') {
    return (
      typeof value.agent_id === 'string' &&
      parsePipelineAgentAliasRoute({
        agent_id: value.agent_id.trim(),
        base: value.base,
      }).ok
    );
  }
  return (
    value.mode === 'inline' &&
    typeof value.base === 'string' &&
    (value.instructions === undefined ||
      typeof value.instructions === 'string') &&
    (value.plugin_collection_id === undefined ||
      typeof value.plugin_collection_id === 'string')
  );
}

function isPipelineModelAliasPreferences(
  value: Record<string, unknown>,
): value is Record<string, PipelineModelAliasPreference> {
  return Object.values(value).every(isPipelineModelAliasPreference);
}

function pipelineExecutionPreferences(
  action: Extract<AutomationAction, { type: 'worktree_pipeline' }>,
): {
  pluginCollectionPreferences?: Record<
    string,
    PipelinePluginCollectionPreference
  >;
  modelAliasPreferences?: Record<string, PipelineModelAliasPreference>;
} {
  const modelAliasPreferences = action.modelAliasPreferences;
  if (
    modelAliasPreferences &&
    !isPipelineModelAliasPreferences(modelAliasPreferences)
  ) {
    throw new Error('Workflow model alias preferences are invalid.');
  }
  return {
    ...(action.pluginCollectionPreferences
      ? {
          pluginCollectionPreferences:
            normalizePipelinePluginCollectionPreferences(
              action.pluginCollectionPreferences,
            ),
        }
      : {}),
    ...(modelAliasPreferences ? { modelAliasPreferences } : {}),
  };
}

interface ReadyWorktree {
  id: string;
  createdAt: string;
  workspaceType: 'single-repo' | 'multi-repo';
}

interface IfCommandAbortController {
  readonly signal: AbortSignal;
  abort(): void;
}

/** The task action title limit, which an automation name may exceed. */
const WORK_ENTRY_TITLE_MAX = 200;

/** An automation name as a Work Entry title, cut to the action's limit. */
function workEntryTitle(name: string): string {
  const title = name.trim();
  return title.length > WORK_ENTRY_TITLE_MAX
    ? `${title.slice(0, WORK_ENTRY_TITLE_MAX - 1)}…`
    : title;
}

export interface AutomationsServiceSurfaces {
  getMainWindow: () => BrowserWindow | null;
  getAppAdvisorWindow?: () => BrowserWindow | null;
  openAppAdvisorWindow?: (
    request?: AppAdvisorWindowOpenRequest,
  ) => Promise<AppAdvisorWindowState>;
  ensureAppAdvisorWindow: (
    request?: AppAdvisorWindowOpenRequest,
  ) => Promise<AppAdvisorWindowState>;
  sendAppAdvisorWindowCommand: (command: AppAdvisorWindowCommand) => void;
  onChange?: (snapshot: AutomationsListResponse) => void;
}

// A connection can end after the daemon replaced the file. In that case
// rolling back a workflow or revoking a grant could break a saved schedule.
export class UnconfirmedAutomationCommit extends CanopyOperationError {}

/**
 * CAN-9910 A2-core: core-daemon did not take a run's end. Main keeps no
 * copy: the daemon ends the run itself once main no longer holds it live.
 */
export class AutomationRunEndUnsaved extends CanopyOperationError {
  constructor(cause: unknown, canceled = false) {
    super(
      {
        kind: 'unavailable',
        message: `${canceled ? 'The run was stopped' : 'The run ended'}, but the app could not save it. It shows as failed shortly; if it still shows as running, restart the app.`,
        retry: { kind: 'never' },
      },
      cause,
    );
  }
}

/**
 * A refusal or failure that never reached the daemon's writer, or that the
 * writer answered before its rename (`core.automation.unreadable`).
 */
function isDefinitelyNotSaved(error: unknown): boolean {
  return (
    error instanceof AutomationStoreNotSent ||
    (error instanceof CanopyOperationError &&
      error.payload.code === 'core.automation.unreadable') ||
    (error instanceof CanopyOperationError &&
      [
        'conflict',
        'invalid_argument',
        'permission_denied',
        'capability_unavailable',
      ].includes(error.payload.kind))
  );
}

/**
 * Saves through the daemon's writer. A save whose outcome is unknown is not
 * read back (CAN-9910 A1): it is unconfirmed, and the cache reloads.
 */
async function commitOrUnconfirmed(
  input: AutomationStateCommit,
  edit?: AutomationEdit,
): Promise<{ revision: string; updatedAt: string }> {
  try {
    return await commitAutomationState(input, edit);
  } catch (error) {
    if (isDefinitelyNotSaved(error)) throw error;
    throw new UnconfirmedAutomationCommit(
      {
        kind: 'unavailable',
        message:
          'Could not confirm the workflow change. Reload before editing again.',
        retry: { kind: 'never' },
      },
      error,
    );
  }
}

const RECENT_RUN_LIMIT = 100;
/** BOTS-27: the longest reason main stores for a schedule it turned off. */
const MAX_DISABLED_REASON_LENGTH = 500;
/**
 * CAN-10682: the reason on a schedule a Bot's pause turned off. Bot
 * schedules show it after "Off"; Resume matches it exactly, so keep this
 * string (a copy change keeps the old one as an alias).
 */
export const BOT_PAUSED_SCHEDULE_REASON = 'Paused with its Bot';
const MAX_MISSED_BACKFILL_RUNS = 50;
const MISSED_BACKFILL_TIME_BUDGET_MS = 50;
const IF_COMMAND_OUTPUT_MAX_CHARS = 4_000;
const WORKTREE_GIT_READY_TIMEOUT_MS = 10 * 60 * 1000;

export interface ScheduledMessageChatIdentity {
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

interface ScheduledMessageContributor {
  identity: ScheduledMessageChatIdentity;
  runAt: string;
  updatedAt: string;
}

export function scheduledMessageChatKey(
  identity: ScheduledMessageChatIdentity,
): string {
  return JSON.stringify([
    identity.workspaceId,
    identity.worktreeId,
    identity.chatId,
  ]);
}

const scheduledMessageChangeListeners = new Set<
  (identities: readonly ScheduledMessageChatIdentity[]) => void
>();

export function subscribeScheduledMessageChanges(
  listener: (identities: readonly ScheduledMessageChatIdentity[]) => void,
): () => void {
  scheduledMessageChangeListeners.add(listener);
  return () => {
    scheduledMessageChangeListeners.delete(listener);
  };
}

function scheduledMessageContributors(
  activities: readonly ScheduledActivity[],
): Map<string, ScheduledMessageContributor> {
  const contributors = new Map<string, ScheduledMessageContributor>();
  for (const activity of activities) {
    if (
      !activity.enabled ||
      activity.schedule.kind !== 'one_time' ||
      activity.action.type !== 'worktree_session_prompt' ||
      activity.action.purpose !== 'scheduled_send'
    ) {
      continue;
    }
    contributors.set(activity.id, {
      identity: {
        workspaceId: activity.action.workspaceId,
        worktreeId: activity.action.worktreeId,
        chatId: activity.action.chatId,
      },
      // Keep the persisted definition rather than evaluating it against the
      // current clock; firing after runAt must still invalidate its old target.
      runAt: activity.schedule.runAt,
      updatedAt: activity.updatedAt,
    });
  }
  return contributors;
}

function changedScheduledMessageTargets(
  previous: ReadonlyMap<string, ScheduledMessageContributor>,
  next: ReadonlyMap<string, ScheduledMessageContributor>,
): ScheduledMessageChatIdentity[] {
  const targets = new Map<string, ScheduledMessageChatIdentity>();
  const activityIds = new Set([...previous.keys(), ...next.keys()]);
  for (const activityId of activityIds) {
    const before = previous.get(activityId);
    const after = next.get(activityId);
    if (
      before &&
      after &&
      before.runAt === after.runAt &&
      before.updatedAt === after.updatedAt &&
      scheduledMessageChatKey(before.identity) ===
        scheduledMessageChatKey(after.identity)
    ) {
      continue;
    }
    if (before)
      targets.set(scheduledMessageChatKey(before.identity), before.identity);
    if (after)
      targets.set(scheduledMessageChatKey(after.identity), after.identity);
  }
  return Array.from(targets.values());
}

function notifyScheduledMessageChanges(
  identities: readonly ScheduledMessageChatIdentity[],
): void {
  if (identities.length === 0) return;
  for (const listener of scheduledMessageChangeListeners) {
    try {
      listener(
        identities.map((identity) => ({
          workspaceId: identity.workspaceId,
          worktreeId: identity.worktreeId,
          chatId: identity.chatId,
        })),
      );
    } catch {
      // A summary subscriber must not interrupt an already-persisted change.
    }
  }
}

function missedOccurrenceRunId(
  activityId: string,
  scheduledFor: string,
): string {
  const digest = createHash('sha256')
    .update(JSON.stringify([activityId, scheduledFor]))
    .digest('hex');
  return `missed-${digest}`;
}

/**
 * CAN-9816: a digest of what a routine does and when, without its If Command
 * gate or its run state, so a Bot's wake check proposal is refused once the
 * person changed the routine, and not because it ran meanwhile.
 */
function wakeCheckDefinitionSha256(activity: ScheduledActivity): string {
  return createHash('sha256')
    .update(
      stableStringify({
        name: activity.name,
        schedule: activity.schedule,
        action: automationActionWithCurrentWorktreeReferences(activity.action),
        targetRequirement: activity.targetRequirement ?? null,
        dependencies: activity.dependencies ?? null,
        executionContext: activity.executionContext ?? null,
        executionLocation: activity.executionLocation ?? null,
      }),
    )
    .digest('hex');
}

/** A pipeline action's run values; `undefined` for any other action. */
function scheduleInputsOf(
  action: AutomationAction,
): Record<string, string> | undefined {
  return action.type === 'worktree_pipeline'
    ? (action.inputs ?? {})
    : undefined;
}

/** Facts main records from a trusted caller, never from a request body. */
export interface AutomationTrustedWrite {
  /** Captures the schedule write and any uninterrupted grant writes by this save. */
  onScheduleCommitted?: (activity: ScheduledActivity) => void;
  provenance?: WorkflowProvenanceAuthor | null;
  agentAuthor?: PipelineAgentAuthor | null;
  /**
   * Owner of a new pipeline automation with no project, resolved by a
   * trusted caller (an agent's project owner). Ignored for other actions.
   */
  owner?: string;
  /**
   * The request's run restriction is the one its chat action implies, which
   * main restores when a converted automation goes back to native
   * (CAN-5479). It replaces no restriction an install set, so an install's
   * guard lets it through.
   */
  restoresImpliedTargetRequirement?: true;
  /**
   * The write comes from a person in the automation editor. Set by the
   * renderer's `automations:create` / `update` handlers only; Remote Control
   * is refused before it reaches them.
   */
  personEditor?: true;
  /**
   * CAN-8019 (A11, amended 2026-12-11): the caller may set or clear
   * `artifactRepublish` and manage its grant: the automation editor and an
   * agent's `automation.create` / `automation.update`. The CLI, installs and
   * Remote Control never set it, so they are refused.
   */
  artifactBinder?: true;
  /**
   * CAN-8174: an agent's write, which may not leave a Bot with more than
   * {@link BOT_SCHEDULE_LIMIT} counted schedules while Bots is on. Set by
   * the agent schedule paths only; a person's save never is limited.
   */
  botScheduleLimit?: true;
}

function scheduleWriteAuthor(
  trusted: AutomationTrustedWrite,
): WorkflowProvenanceAuthor | null {
  if (trusted.provenance !== undefined) return trusted.provenance;
  return trusted.agentAuthor
    ? workflowAuthorForAgentChat(trusted.agentAuthor.chat)
    : DESKTOP_SCHEDULE_AUTHOR;
}

/** A trusted update: the write's facts, and a write that lands with it. */
export interface AutomationTrustedUpdate extends AutomationTrustedWrite {
  /**
   * Regenerates a converted automation's owned pipeline for the update's
   * action (CAN-5465). It runs inside the queued mutation, before the
   * target and authorization checks that read the pipeline, and is refused
   * while a run is in progress, so a run starts with the old pipeline and
   * inputs or the new ones, never a mix. It answers the action it saved,
   * which must be the update's; it is rolled back when the update is
   * refused or the activity isn't stored.
   */
  regeneratesOwnedPipeline?: () => Promise<OwnedPipelineReplacement>;
  /**
   * CAN-5782: releases the pipeline an owner leaves while other records run
   * it. It runs inside the queued mutation after every refusal, just before
   * the write, so a refused update changes no ownership; `restore` puts the
   * marker back when the write fails.
   */
  releasesOwnedPipeline?: OwnedPipelineRelease;
  /**
   * CAN-9529 S7b: a shared Bot update rewrites a routine it added. It must
   * turn it off; the request's projected fields go over the stored action,
   * keeping the person's own, and the routine is held for review again, all
   * in this one write.
   */
  sharedBotUpdate?: true;
  /**
   * CAN-9550 (W3): with `sharedBotUpdate`, writes the text of the workflow
   * the routine runs. It runs inside the queued mutation, past every
   * refusal, and reads the stored schedules itself, so none is turned on or
   * starts between its check and its write. False refuses the update.
   */
  writesHeldWorkflow?: (
    activities: readonly ScheduledActivity[],
    isRunning: (activityId: string) => boolean,
  ) => Promise<boolean>;
}

type AutomationScheduleCommit = AutomationMutationResponse & {
  grantContext?: {
    nameBefore: string | undefined;
    grantGeneration: symbol | undefined;
    workflowContentHash: string | undefined;
  };
};

type BindingWriteOptions = {
  retainReselectionOnFailure?: boolean;
  onCommitted?: (previousRevision: string, activity: ScheduledActivity) => void;
};

type ArtifactRepublishTarget = {
  readonly grantId: string | undefined;
  readonly action: string;
  readonly renameOnly: boolean;
  readonly grantGeneration: symbol | undefined;
  readonly workflowContentHash: string | undefined;
};

/** A trusted create:the write's facts, an agent sender and its guard. */
export interface AutomationTrustedCreate extends AutomationTrustedWrite {
  agentScheduledSend?: AgentScheduledSend;
  /**
   * CAN-9833: a routine a shared Bot's Add writes. It is saved off, held
   * for review and carrying this key, in one write; a key already on a
   * record returns that record and writes nothing. CAN-9819: `turnOn` (the
   * person's consent, checked by the Add's routine step) saves it on and
   * not held instead, in the same one write.
   */
  sharedBotImport?: {
    importKey: string;
    sharedRoutineId: string;
    turnOn?: true;
    /** CAN-10492: a template's routine is held as one; default a share's. */
    hold?: typeof BOT_TEMPLATE_REVIEW_HOLD;
  };
  /** Rechecked inside the queue, so an owner change while waiting is seen. */
  authorize?: () => Promise<boolean>;
  /**
   * CAN-10174: a usage check a Bot's "Resume after usage limits" setting
   * arms. It is marked as such, and any check already made for the same
   * interruption, enabled or not, is returned instead of a new one.
   */
  usageResumeArmedBySetting?: true;
}

/**
 * The context a new automation is bound to: an explicit owner the account
 * may run in, else the selected one. Nothing is bound while organization
 * projects are off; an explicit organization is refused then.
 */
async function automationCreateOwner(
  explicit: string | undefined,
): Promise<{ context: string | undefined } | { error: string }> {
  if (explicit === undefined)
    return { context: await captureBackgroundExecutionContext() };
  const parsed = parseWorkspaceContext(explicit);
  if (!parsed)
    return { error: backgroundExecutionDeniedMessage('unsupported-target') };
  if (!backgroundExecutionContextEnabled())
    return parsed.kind === 'personal'
      ? { context: undefined }
      : { error: backgroundExecutionDeniedMessage('unsupported-target') };
  if (!(await accountMayRunIn(parsed)))
    return { error: backgroundExecutionDeniedMessage('access-removed') };
  return { context: serializeWorkspaceContext(parsed) };
}

/**
 * The owner a pipeline automation with no project runs as: its saved
 * `executionContext` (absent reads as Personal), never navigation or its
 * inert `workspaceId`. Refused when malformed or the account left it.
 */
async function globalAutomationOwner(
  executionContext: string | undefined,
): Promise<{ context: string } | { error: string }> {
  const parsed = parseWorkspaceContext(executionContext ?? 'personal');
  if (!parsed)
    return { error: backgroundExecutionDeniedMessage('unsupported-target') };
  if (!(await accountMayRunIn(parsed)))
    return { error: backgroundExecutionDeniedMessage('access-removed') };
  return { context: serializeWorkspaceContext(parsed) };
}

/**
 * Folder a project-folder run works in: the selected repository on a
 * multi-repo project, else the canonical source root, which the caller
 * resolves. `cwd` is `undefined` when the project has none; callers refuse
 * instead of falling back.
 */
/** Whether `pipeline` is the project workflow a pipeline action names. */
function namesProjectPipeline(
  action: Extract<AutomationAction, { type: 'worktree_pipeline' }>,
  pipeline: { id: string; filename: string },
): boolean {
  return (
    pipeline.id === action.pipelineId ||
    (action.projectPipelineFilename !== undefined &&
      pipeline.filename === action.projectPipelineFilename)
  );
}

/** The project workflow a pipeline action names, found in `cwd`. */
async function findProjectPipelineInfo(
  action: Extract<AutomationAction, { type: 'worktree_pipeline' }>,
  cwd: string,
): Promise<
  Awaited<ReturnType<typeof discoverProjectPipelines>>[number] | undefined
> {
  const pipelines = await discoverProjectPipelines(cwd);
  return pipelines.find((pipeline) => namesProjectPipeline(action, pipeline));
}

function projectRootPipelineCwd(
  workspace: SidebarItem,
  repoId: string | undefined,
): { cwd: string | undefined } | { sourceRepoPath: string } {
  if (workspace.type === 'cowork')
    return { cwd: getCoworkWorkspaceRootDir(workspace.id) };
  if (workspace.type === 'single-repo') return { cwd: workspace.repoPath };
  if (repoId && repoId !== WORKSPACE_ROOT_REPO_ID) {
    const repoPath = workspace.repos.find(
      (repo) => repo.id === repoId,
    )?.repoPath;
    if (!repoPath)
      throw new Error('Choose an existing repository in the workflow editor.');
    return { cwd: repoPath };
  }
  return workspace.sourceRepoPath
    ? { sourceRepoPath: workspace.sourceRepoPath }
    : { cwd: undefined };
}

const TRANSIENT_FILE_ERRORS: ReadonlySet<string> = new Set([
  'EBUSY',
  'EPERM',
  'EACCES',
  'EMFILE',
  'ENFILE',
  'EAGAIN',
  'EIO',
]);

/** A file system error that may clear up on its own. */
function isTransientFileError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string' &&
    TRANSIENT_FILE_ERRORS.has(error.code)
  );
}

interface AutomationRunIdentity {
  initiator: PipelineExecutionInitiator;
  agentOrigin?: PipelineAgentChatAddress;
  /**
   * The Bots that started the run (CAN-10162 R4): the schedule author's
   * set, plus a Bot's Run now caller for that run only.
   */
  botModeOrigins?: StoredBotModeOrigins;
  /**
   * An agent wrote the schedule, so it runs only as `dispatch` (CAN-5782),
   * even when a person's later save makes its run theirs (CAN-7228).
   */
  agentScheduled?: true;
  /**
   * The person's takeover that left `agentOrigin` unset (CAN-7228), checked
   * again once the definition the run starts is resolved.
   */
  personTakeover?: SchedulePersonTakeover & {
    /** The schedule as the run copied it, checked against the stored one. */
    scheduleId: string;
    scheduleAction: AutomationAction;
  };
  /**
   * A workflow webhook request's run: always Manual (`dispatch`), under the
   * execution ID its binding authority derived, so a repeated start finds
   * the run it already made.
   */
  webhook?: {
    readonly executionId: string;
    /** The reviewed definition; the start refuses any other. */
    readonly definitionRevision: string;
  };
}

/**
 * What the execute paths read from the activity they run: its ID (none for
 * a workflow webhook's run, which has no schedule), its action and its
 * target requirement.
 */
type AutomationRunSource = {
  readonly id: string | undefined;
} & Pick<ScheduledActivity, 'action' | 'targetRequirement'>;

/** Who started an automation's pipeline run, recorded on the run. */
/** Whether two run results name the same fields, whatever their order. */
function sameRunResult(
  current: ScheduledActivityRun['result'],
  next: NonNullable<ScheduledActivityRun['result']>,
): boolean {
  if (!current) return false;
  const keys = Object.keys(current).concat(Object.keys(next));
  return keys.every(
    (key) => Reflect.get(current, key) === Reflect.get(next, key),
  );
}

/** Why an agent's schedule write was refused before it landed (CAN-7228). */
const AGENT_SCHEDULE_AUTHOR_UNRECORDED =
  "Couldn't save the schedule because its workflow's authorship couldn't be recorded. Try again.";

function automationRunIdentity(
  activity: Pick<ScheduledActivity, 'id' | 'name' | 'action' | 'agentAuthor'>,
  /** The run's gate output; a converted chat automation's send reads it (CAN-4551). */
  ifCommandOutput?: string,
  /** A scheduled run, whose chats stay behind the current tab (CAN-4551). */
  background = false,
  /** A Bot's Run now: its set joins this run's only (CAN-10162 R4). */
  runNowBotModeOrigins?: StoredBotModeOrigins,
): AutomationRunIdentity {
  // CAN-7228: a person's later save of its workflow makes the run theirs.
  const agentAuthor = scheduleRunAgentAuthor(activity);
  const personTakeover = schedulePersonTakeover(activity);
  const botModeOrigins = unionStoredBotModeOrigins(
    authorBotModeOrigins(agentAuthor),
    runNowBotModeOrigins,
  );
  return {
    initiator: {
      kind: 'automation',
      automationId: activity.id,
      automationName: activity.name,
      ...(ifCommandOutput !== undefined ? { ifCommandOutput } : {}),
      ...(background ? { background: true } : {}),
    },
    ...(agentAuthor ? { agentOrigin: agentAuthor.chat } : {}),
    ...(botModeOrigins === undefined ? {} : { botModeOrigins }),
    ...(activity.agentAuthor ? { agentScheduled: true as const } : {}),
    ...(personTakeover
      ? {
          personTakeover: {
            ...personTakeover,
            scheduleId: activity.id,
            scheduleAction: structuredClone(activity.action),
          },
        }
      : {}),
  };
}

/** Resolve persisted owner references only in the local action used to run. */
export function automationActionWithCurrentWorktreeReferences(
  action: AutomationAction,
): AutomationAction {
  switch (action.type) {
    case 'worktree_prompt':
      return {
        ...action,
        ...(action.existingWorktreeId
          ? {
              existingWorktreeId: worktreeIdForSavedReference(
                action.workspaceId,
                action.existingWorktreeId,
              ),
            }
          : {}),
        ...(action.baseWorktreeId
          ? {
              baseWorktreeId: worktreeIdForSavedReference(
                action.workspaceId,
                action.baseWorktreeId,
              ),
            }
          : {}),
      };
    case 'worktree_session_prompt':
      if (
        action.workspaceId === APP_ADVISOR_PROJECT_ID ||
        action.workspaceId === STANDALONE_CHAT_PROJECT_ID
      )
        return action;
      return {
        ...action,
        worktreeId: worktreeIdForSavedReference(
          action.workspaceId,
          action.worktreeId,
        ),
      };
    case 'worktree_pipeline': {
      const workspaceId = pipelineAutomationWorkspaceId(action);
      if (!workspaceId) return action;
      const target = resolveAutomationPipelineTarget(action);
      return {
        ...action,
        ...(target?.kind === 'task'
          ? {
              target: {
                kind: 'task' as const,
                taskId: worktreeIdForSavedReference(workspaceId, target.taskId),
              },
            }
          : {}),
        ...(action.baseWorktreeId
          ? {
              baseWorktreeId: worktreeIdForSavedReference(
                workspaceId,
                action.baseWorktreeId,
              ),
            }
          : {}),
      };
    }
    case 'pipeline_execution_resume':
      if (
        !action.projectId ||
        !action.worktreeId ||
        action.projectId === APP_ADVISOR_PROJECT_ID ||
        action.projectId === STANDALONE_CHAT_PROJECT_ID
      )
        return action;
      return {
        ...action,
        worktreeId: worktreeIdForSavedReference(
          action.projectId,
          action.worktreeId,
        ),
      };
    default:
      return action;
  }
}

/**
 * The action a fresh grant is bound to (CAN-8220). Saved worktree references
 * resolve first, so a write that only canonicalizes a legacy name to its
 * UUID leaves it the same action, as the A11 binding check reads it.
 */
function boundActionKey(action: AutomationAction): string {
  return stableStringify(automationActionWithCurrentWorktreeReferences(action));
}

/**
 * A request without `artifactRepublish`, which only the post-save grant
 * step reads (CAN-8019); the save itself never stores a request's binding.
 */
function withoutArtifactRepublish<
  T extends { artifactRepublish?: AutomationArtifactRepublishRequest | null },
>(request: T): Omit<T, 'artifactRepublish'> {
  if (!isRecord(request) || !('artifactRepublish' in request)) return request;
  const rest = { ...request };
  delete rest.artifactRepublish;
  return rest;
}

function emptyAutomationsFile(): AutomationsFile {
  return {
    version: 1,
    updatedAt: new Date().toISOString(),
    activities: [],
    recentRuns: [],
  };
}

function isValidIsoString(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

/** Why a record that doesn't fire here can't be changed or run here. */
function locationRefusal(activity: ScheduledActivity): {
  ok: false;
  error: string;
} {
  return {
    ok: false,
    error: isCloudScheduleStub(activity)
      ? CLOUD_SCHEDULE_MESSAGES.stub
      : CLOUD_SCHEDULE_MESSAGES.unknownLocation,
  };
}

/**
 * The single-fire guard (CAN-6917) on a record coming back from the cloud:
 * nothing at or before the last slot the cloud fired fires here, whatever
 * this computer's clock says, and a one-time schedule it fired comes back
 * off.
 */
function keepCloudFiredThrough(
  local: ScheduledActivity,
  record: PipelineSchedule | null,
): void {
  const through = record?.firedThrough ?? null;
  if (through === null) return;
  const passed = Date.parse(local.lastScheduledFor ?? '');
  if (!Number.isFinite(passed) || passed < Date.parse(through))
    local.lastScheduledFor = through;
  if (
    local.schedule.kind === 'one_time' &&
    Date.parse(local.schedule.runAt) <= Date.parse(through)
  )
    local.enabled = false;
}

/** How long main shows a cloud stub's server record before reading it again. */
const CLOUD_RECORDS_MAX_AGE_MS = 60_000;

function cloneStoredActivity(activity: ScheduledActivity): ScheduledActivity {
  return JSON.parse(JSON.stringify(activity)) as ScheduledActivity;
}

function cloneActivity(activity: ScheduledActivity): ScheduledActivity {
  const { workflowProvenance, ...projected } = activity;
  void workflowProvenance;
  return cloneStoredActivity(projected);
}

function nextActivityUpdateTime(updatedAt: string): string {
  const previous = Date.parse(updatedAt);
  const now = Date.now();
  return new Date(previous >= now ? previous + 1 : now).toISOString();
}

function cloneRun(run: ScheduledActivityRun): ScheduledActivityRun {
  return JSON.parse(JSON.stringify(run)) as ScheduledActivityRun;
}

/** How a run ended, as finishRun decided it. */
type RunOutcome =
  | {
      status: 'success';
      result: NonNullable<ScheduledActivityRun['result']>;
      ifCommandOutput?: string;
      ifCommandError?: string;
    }
  | {
      status: 'failure';
      error: string;
      failureReason?: AutomationFailureReason;
      sharedPipelineReview?: SharedPipelineReviewOutcome;
      ifCommandOutput?: string;
      ifCommandError?: string;
    }
  | {
      status: 'skipped';
      /** A busy usage check's interruption, to re-arm it (CAN-8505). */
      rearmBinding?: UsageResumeAction['usageResumeInterruption'];
      message: string;
      skipReason?: AutomationSkipReason;
      ifCommandOutput?: string;
      ifCommandError?: string;
    };

/** The run as `outcome` ends it. */
function endedRun(
  run: ScheduledActivityRun,
  outcome: RunOutcome,
): ScheduledActivityRun {
  const ended = cloneRun(run);
  ended.status = outcome.status;
  ended.cancellable = false;
  ended.completedAt = new Date().toISOString();
  ended.durationMs = Math.max(
    0,
    Date.parse(ended.completedAt) - Date.parse(ended.startedAt),
  );
  ended.ifCommandOutput = outcome.ifCommandOutput;
  ended.ifCommandError = outcome.ifCommandError;
  delete ended.error;
  delete ended.failureReason;
  delete ended.skipReason;
  if (outcome.status === 'success') {
    ended.result = outcome.result;
    ended.target = runTargetOf(ended, outcome.result);
  } else if (outcome.status === 'failure') {
    ended.error = outcome.error;
    if (outcome.failureReason) ended.failureReason = outcome.failureReason;
  } else {
    ended.error = outcome.message;
    if (outcome.skipReason) ended.skipReason = outcome.skipReason;
  }
  return ended;
}

/** The routine fields core-daemon's run settlement changes (A2-core). */
function pickSettledFields(
  activity: Partial<ScheduledActivity>,
): Partial<ScheduledActivity> {
  const picked: Partial<ScheduledActivity> = {};
  for (const key of [
    'enabled',
    'sharedPipelineReview',
    'lastRunAt',
    'lastScheduledFor',
    'lastResult',
    'failureCount',
    'updatedAt',
  ] as const)
    if (activity[key] !== undefined)
      Object.assign(picked, { [key]: activity[key] });
  return picked;
}

function truncateCommandOutput(value: string | undefined): string | undefined {
  if (!value) return undefined;
  if (value.length <= IF_COMMAND_OUTPUT_MAX_CHARS) return value;
  const marker = '\n[output truncated]';
  return `${value.slice(0, IF_COMMAND_OUTPUT_MAX_CHARS - marker.length)}${marker}`;
}

function targetForActivity(
  activity: ScheduledActivity,
): ScheduledActivityRun['target'] {
  const action = automationActionWithCurrentWorktreeReferences(activity.action);
  switch (action.type) {
    case 'worktree_prompt':
      return {
        workspaceId: action.workspaceId,
        ...(action.existingWorktreeId
          ? { worktreeId: action.existingWorktreeId }
          : {}),
      };
    case 'worktree_session_prompt':
      return {
        workspaceId: action.workspaceId,
        worktreeId: action.worktreeId,
        chatId: action.chatId,
      };
    case 'standalone_prompt':
      return {
        workspaceId: resolveCoworkWorkspaceId(action.chatProjectId),
        ...(action.workEntryId ? { worktreeId: action.workEntryId } : {}),
      };
    case 'app_advisor_prompt':
      return action.workEntryId
        ? {
            workspaceId: projectIdForBotId(action.botId ?? APP_ADVISOR_BOT_ID),
            worktreeId: action.workEntryId,
          }
        : undefined;
    case 'worktree_pipeline': {
      const workspaceId = pipelineAutomationWorkspaceId(action);
      if (!workspaceId) return undefined;
      const worktreeId =
        pipelineAutomationTaskId(action) ?? action.baseWorktreeId;
      return {
        workspaceId,
        ...(worktreeId ? { worktreeId } : {}),
        ...(action.repoId ? { repoId: action.repoId } : {}),
      };
    }
    case 'pipeline_execution_resume':
      return {
        ...(action.projectId ? { workspaceId: action.projectId } : {}),
        ...(action.worktreeId ? { worktreeId: action.worktreeId } : {}),
      };
    default:
      return undefined;
  }
}

async function assignNewAutomationItemToSidebarGroup(args: {
  scope: SidebarItemGroupScope;
  itemId: string;
  name: string | undefined;
}): Promise<void> {
  if (!args.name?.trim()) return;
  try {
    await sidebarItemGroupsService.assignItemToNamedGroup({
      scope: args.scope,
      itemId: args.itemId,
      name: args.name,
    });
  } catch {
    // Do not log the group name or service error: either may contain user text.
    logMainProcessError('Automation sidebar group assignment failed', {
      operation: 'assign-sidebar-group',
    });
  }
}

async function contextSnapshot(
  file: Pick<AutomationsFile, 'activities' | 'recentRuns'>,
): Promise<AutomationsListResponse> {
  if (!resourceContextEnabled()) return cloneSnapshot(file);
  const snapshot = await resourceContextSnapshot();
  const allowed = await Promise.all(
    file.activities.map(async (activity): Promise<boolean> => {
      try {
        await assertAutomationContext(activity);
        return true;
      } catch {
        return false;
      }
    }),
  );
  await assertResourceContextSnapshot(snapshot);
  const activities = file.activities.filter(
    (_activity, index) => allowed[index],
  );
  const ids = new Set(activities.map((activity) => activity.id));
  return {
    activities: activities.map(cloneActivity),
    recentRuns: file.recentRuns
      .filter((run) => ids.has(run.activityId))
      .map(cloneRun),
  };
}

async function contextSnapshotForContext(
  file: Pick<AutomationsFile, 'activities' | 'recentRuns'>,
  context: WorkspaceContext,
): Promise<AutomationsListResponse> {
  if (!resourceContextEnabled()) return cloneSnapshot(file);
  // The caller context, not the sidebar, authorizes rows; only the account
  // must stay the same while they are checked.
  const account = await resourceAccountSnapshot();
  const allowed = await Promise.all(
    file.activities.map(async (activity): Promise<boolean> => {
      try {
        await assertAutomationContext(activity, context);
        return true;
      } catch {
        return false;
      }
    }),
  );
  await assertResourceAccountSnapshot(account);
  const activities = file.activities.filter(
    (_activity, index) => allowed[index],
  );
  const ids = new Set(activities.map((activity) => activity.id));
  return {
    activities: activities.map(cloneActivity),
    recentRuns: file.recentRuns
      .filter((run) => ids.has(run.activityId))
      .map(cloneRun),
  };
}

/**
 * The install subscription an automation's provenance names, or `undefined`
 * for a local or curated automation. Bundled pipelines are part of the
 * automation install and are never registered on their own.
 */
function automationSubscriptionSource(
  installedFrom: ScheduledActivity['installedFrom'],
):
  | {
      remoteId: string;
      sourceKind: 'shared' | 'public';
      contentHash: string | null;
    }
  | undefined {
  if (!installedFrom || installedFrom.sourceKind === 'curated')
    return undefined;
  return {
    remoteId: installedFrom.remoteId,
    sourceKind: installedFrom.sourceKind === 'public' ? 'public' : 'shared',
    contentHash:
      installedFrom.contentHash.length > 0 ? installedFrom.contentHash : null,
  };
}

function registerAutomationInstall(activity: ScheduledActivity): void {
  const source = automationSubscriptionSource(activity.installedFrom);
  if (source)
    recordSharedItemInstall({
      kind: 'automation',
      ...source,
      localId: activity.id,
    });
}

function unregisterAutomationInstall(
  activityId: string,
  installedFrom: ScheduledActivity['installedFrom'],
): void {
  const source = automationSubscriptionSource(installedFrom);
  if (source)
    recordSharedItemUninstall({
      kind: 'automation',
      remoteId: source.remoteId,
      sourceKind: source.sourceKind,
      localId: activityId,
    });
}

async function assertAutomationContext(
  activity: ScheduledActivity,
  context?: WorkspaceContext,
): Promise<void> {
  if (!resourceContextEnabled()) return;
  if (context !== undefined) {
    if (isContextOwnedInstall(activity.installedFrom)) {
      await assertResourceContextForContext(
        { owner: publicInstallOwner(activity) },
        context,
      );
      return;
    }
    await assertInstalledResourceContext(
      'automations',
      activity.id,
      (remoteId) => getSharedAutomation(remoteId, context),
      context,
    );
    if (!activity.installedFrom) return;
    // Fetching with the caller context also authorizes the owner for it.
    await getSharedAutomation(activity.installedFrom.remoteId, context);
    return;
  }
  if (isContextOwnedInstall(activity.installedFrom)) {
    // Public and curated installs belong to the context they were installed in.
    await assertResourceContext({ owner: publicInstallOwner(activity) });
  } else {
    await assertInstalledResourceContext(
      'automations',
      activity.id,
      getSharedAutomation,
    );
    if (!activity.installedFrom) return;
    const detail = await getSharedAutomation(activity.installedFrom.remoteId);
    await recordResourceInstall('automations', detail, [activity.id]);
  }
}

/**
 * Record the host-captured context in scope at install; the caller never
 * supplies it. Synchronous so a failed capture cannot leave a half-applied
 * update behind.
 */
function applyPublicInstallContext(
  activity: ScheduledActivity,
  context: string | undefined,
): void {
  delete activity.publicInstallContext;
  if (isContextOwnedInstall(activity.installedFrom) && context !== undefined)
    activity.publicInstallContext = context;
}

/** The persisted execution a resume action targets; `null` for other actions. */
async function resumeExecutionState(
  action: AutomationAction,
): Promise<Awaited<ReturnType<typeof loadExecutionState>>> {
  return action.type === 'pipeline_execution_resume'
    ? loadExecutionState(
        action.executionId,
        join(getDataDir(), 'pipeline-executions'),
      )
    : null;
}

/** Where `action` runs; a resume action follows its persisted execution. */
function automationRunDestination(
  action: AutomationAction,
  executionState: Awaited<ReturnType<typeof resumeExecutionState>>,
): { projectId: string; worktreeId?: string } {
  const currentAction = automationActionWithCurrentWorktreeReferences(action);
  const projectId =
    currentAction.type === 'worktree_pipeline'
      ? (pipelineAutomationWorkspaceId(currentAction) ?? '')
      : 'workspaceId' in currentAction
        ? currentAction.workspaceId
        : currentAction.type === 'standalone_prompt'
          ? resolveCoworkWorkspaceId(currentAction.chatProjectId)
          : currentAction.type === 'app_advisor_prompt'
            ? APP_ADVISOR_PROJECT_ID
            : currentAction.type === 'pipeline_execution_resume'
              ? executionState
                ? (executionState.project_id ?? '')
                : (currentAction.projectId ?? '')
              : '';
  const executionWorktreeId =
    executionState?.worktree_id ??
    (currentAction.type === 'pipeline_execution_resume'
      ? currentAction.worktreeId
      : undefined);
  return {
    projectId,
    ...(currentAction.type === 'pipeline_execution_resume'
      ? {
          ...(executionWorktreeId
            ? {
                worktreeId: worktreeIdForSavedReference(
                  projectId,
                  executionWorktreeId,
                ),
              }
            : {}),
        }
      : {}),
  };
}

/** The context turning `action` on binds it to while `selectedContext` is selected. */
async function bindingContextForAction(
  action: AutomationAction,
  selectedContext: string,
): Promise<string> {
  return automationBindingContext(
    automationRunDestination(action, await resumeExecutionState(action)),
    selectedContext,
  );
}

/** Whether two automation actions run against the same workspace and worktree. */
function sameAutomationDestination(
  a: ReturnType<typeof automationActionDestination>,
  b: ReturnType<typeof automationActionDestination>,
): boolean {
  if (a?.projectId !== b?.projectId) return false;
  return (
    (a?.worktreeId
      ? worktreeIdForSavedReference(a.projectId, a.worktreeId)
      : null) ===
    (b?.worktreeId
      ? worktreeIdForSavedReference(b.projectId, b.worktreeId)
      : null)
  );
}

/** Updating (or rolling back) the same public share keeps its install context. */
function isSameContextOwnedShare(
  current: ScheduledActivity['installedFrom'],
  next: NonNullable<ScheduledActivity['installedFrom']>,
): boolean {
  return (
    isContextOwnedInstall(next) &&
    current !== undefined &&
    next.sourceKind === current?.sourceKind &&
    current.remoteId === next.remoteId
  );
}

function cloneSnapshot(
  file: Pick<AutomationsFile, 'activities' | 'recentRuns'>,
): AutomationsListResponse {
  return {
    activities: file.activities.map(cloneActivity),
    recentRuns: file.recentRuns.map(cloneRun),
  };
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isPipelineAgentAuthor(value: unknown): value is PipelineAgentAuthor {
  return (
    isRecord(value) &&
    isRecord(value.chat) &&
    isNonEmptyString(value.chat.projectId) &&
    isNonEmptyString(value.chat.worktreeId) &&
    isNonEmptyString(value.chat.chatId) &&
    isNonEmptyString(value.recordedAt)
  );
}

function isPersistedActivity(value: unknown): value is ScheduledActivity {
  if (!isRecord(value)) return false;
  // CAN-6183: an unknown location is kept and never fired here.
  normalizePersistedLocation(value);
  // CAN-9833: any stored review hold stays a hold (fails closed); a key this
  // version can't read is dropped, the routine itself stays. CAN-10492: a
  // template's hold keeps its kind.
  if (value.reviewHold !== undefined)
    value.reviewHold = readReviewHold(value.reviewHold);
  if (
    value.sharedBotImport !== undefined &&
    !(
      isRecord(value.sharedBotImport) &&
      typeof value.sharedBotImport.importKey === 'string' &&
      typeof value.sharedBotImport.sharedRoutineId === 'string'
    )
  )
    delete value.sharedBotImport;
  // A malformed agent marker is dropped; the automation itself stays valid.
  if (
    value.agentAuthor !== undefined &&
    !isPipelineAgentAuthor(value.agentAuthor)
  )
    delete value.agentAuthor;
  const provenance = normalizeWorkflowProvenanceLog(value.workflowProvenance);
  if (provenance) value.workflowProvenance = provenance;
  else delete value.workflowProvenance;
  if (
    value.executionContext !== undefined &&
    typeof value.executionContext !== 'string'
  )
    return false;
  if (
    value.publicInstallContext !== undefined &&
    typeof value.publicInstallContext !== 'string'
  )
    return false;
  if (value.version !== 1) return false;
  if (typeof value.id !== 'string') return false;
  if (typeof value.name !== 'string' || value.name.trim() === '') return false;
  if (typeof value.enabled !== 'boolean') return false;
  if (validateAutomationTrigger(value.schedule)) {
    return false;
  }
  if (!isRecord(value.action) || validateAutomationAction(value.action)) {
    return false;
  }
  if (
    value.action.resumeWhen === 'provider_usage_clear' &&
    (!isRecord(value.schedule) ||
      value.schedule.kind !== 'one_time' ||
      value.ifCommand !== undefined ||
      value.dependencies !== undefined ||
      value.installedFrom !== undefined ||
      value.agentScheduledSend !== undefined ||
      value.sharedPipelineReview !== undefined ||
      value.targetRequirement !== undefined)
  )
    return false;
  if (!isValidIsoString(value.createdAt)) return false;
  if (!isValidIsoString(value.updatedAt)) return false;
  const binding = value.artifactRepublish;
  // A build that cleared the refusal after publishing may have kept the
  // reselection marker. Keep that grant tracked for an explicit turn-off.
  if (
    isRecord(binding) &&
    binding.reselectionRequired === true &&
    binding.refusedAt === undefined
  )
    binding.refusedAt = value.updatedAt;
  if (binding !== undefined && !isArtifactRepublishBinding(binding))
    delete value.artifactRepublish;
  if (value.lastRunAt !== undefined && !isValidIsoString(value.lastRunAt)) {
    return false;
  }
  if (value.nextRunAt !== undefined && !isValidIsoString(value.nextRunAt)) {
    return false;
  }
  if (
    value.lastScheduledFor !== undefined &&
    !isValidIsoString(value.lastScheduledFor)
  ) {
    return false;
  }
  if (validateAutomationSharedPipelineReview(value.sharedPipelineReview)) {
    return false;
  }
  if (
    value.targetRequirement !== undefined &&
    !validateSharedAutomationTargetRequirement(value.targetRequirement).ok
  )
    return false;
  if (
    value.targetRequirementCleared !== undefined &&
    value.targetRequirementCleared !== true
  )
    return false;
  if (
    value.disabledReason !== undefined &&
    (typeof value.disabledReason !== 'string' ||
      value.disabledReason.length === 0 ||
      value.disabledReason.length > MAX_DISABLED_REASON_LENGTH)
  )
    return false;
  // A malformed dependency list is dropped; the automation itself stays valid.
  if (
    value.dependencies !== undefined &&
    validateAutomationDependencies(value.dependencies) !== null
  )
    delete value.dependencies;
  return typeof value.failureCount === 'number' && value.failureCount >= 0;
}

function isKnownRunStatus(value: unknown): boolean {
  return (
    value === 'running' ||
    value === 'success' ||
    value === 'failure' ||
    value === 'skipped' ||
    value === 'canceled' ||
    value === 'missed'
  );
}

function isKnownSkipReason(value: unknown): value is AutomationSkipReason {
  return (
    value === 'if_command_exit' ||
    value === 'idempotency' ||
    value === 'already_running' ||
    value === 'host_unavailable'
  );
}

function isPersistedRun(value: unknown): value is ScheduledActivityRun {
  if (!isRecord(value)) return false;
  if (
    value.executionContext !== undefined &&
    typeof value.executionContext !== 'string'
  )
    return false;
  if (typeof value.id !== 'string') return false;
  if (typeof value.activityId !== 'string') return false;
  if (typeof value.activityName !== 'string') return false;
  if (!isValidIsoString(value.scheduledFor)) return false;
  if (typeof value.manual !== 'boolean') return false;
  if (!isKnownRunStatus(value.status)) return false;
  if (!isValidIsoString(value.startedAt)) return false;
  if (value.completedAt !== undefined && !isValidIsoString(value.completedAt)) {
    return false;
  }
  if (value.trigger !== undefined) {
    if (
      value.trigger !== 'scheduled' &&
      value.trigger !== 'manual' &&
      value.trigger !== 'catch_up'
    ) {
      return false;
    }
  }
  // CAN-6183: a run from a location this desktop doesn't know is kept.
  if (
    value.executionLocation !== undefined &&
    !isAutomationExecutionLocation(value.executionLocation)
  )
    delete value.executionLocation;
  if (value.recovered !== undefined && typeof value.recovered !== 'boolean') {
    return false;
  }
  if (
    value.cancellable !== undefined &&
    typeof value.cancellable !== 'boolean'
  ) {
    return false;
  }
  if (
    value.durationMs !== undefined &&
    (typeof value.durationMs !== 'number' || value.durationMs < 0)
  ) {
    return false;
  }
  if (
    value.ifCommandOutput !== undefined &&
    typeof value.ifCommandOutput !== 'string'
  ) {
    return false;
  }
  if (
    value.ifCommandError !== undefined &&
    typeof value.ifCommandError !== 'string'
  ) {
    return false;
  }
  if (
    value.omittedCount !== undefined &&
    (typeof value.omittedCount !== 'number' ||
      !Number.isInteger(value.omittedCount) ||
      value.omittedCount < 1)
  ) {
    return false;
  }
  if (
    value.missedOccurrencesTruncated !== undefined &&
    typeof value.missedOccurrencesTruncated !== 'boolean'
  ) {
    return false;
  }
  if (value.error !== undefined && typeof value.error !== 'string') {
    return false;
  }
  if (value.skipReason !== undefined && !isKnownSkipReason(value.skipReason)) {
    return false;
  }
  // A reason this build doesn't know is dropped, keeping the run and its error.
  if (
    value.failureReason !== undefined &&
    !isAutomationFailureReason(value.failureReason)
  )
    delete value.failureReason;
  if (
    value.idempotencyKey !== undefined &&
    typeof value.idempotencyKey !== 'string'
  ) {
    return false;
  }
  if (
    value.idempotencyScope !== undefined &&
    value.idempotencyScope !== 'global' &&
    value.idempotencyScope !== 'self'
  ) {
    return false;
  }
  return true;
}

/** A scheduled usage check's resume run that a restart interrupted. */
interface InterruptedUsageResume {
  runId: string;
  activityId: string;
  scheduledFor: string;
  /** The check's `updatedAt` the run recorded, before recovery. */
  revision: string;
  /** The check's `updatedAt` after startup recovered the run. */
  recoveredUpdatedAt: string;
}

/**
 * CAN-8505 slice 3: the scheduled usage-check runs of Orchestrator and Bot
 * chats that `normalizeFile` recovered from `before` into `after`, whose
 * check nobody changed during the run: before recovery, it still had the
 * version the run recorded. Only these chats' resume uses one prompt id per
 * interruption, so a run after an unknown outcome only clears the record.
 */
function interruptedUsageResumeRuns(
  before: AutomationsFile,
  after: AutomationsFile,
): InterruptedUsageResume[] {
  const interrupted: InterruptedUsageResume[] = [];
  for (const run of before.recentRuns) {
    if (
      run.status !== 'running' ||
      run.manual ||
      typeof run.usageResumeRevision !== 'string'
    )
      continue;
    const stored = before.activities.find(({ id }) => id === run.activityId);
    const recovered = after.activities.find(({ id }) => id === run.activityId);
    if (
      !recovered ||
      stored?.updatedAt !== run.usageResumeRevision ||
      stored.action.type !== 'worktree_session_prompt' ||
      !isBotProjectId(stored.action.workspaceId)
    )
      continue;
    interrupted.push({
      runId: run.id,
      activityId: run.activityId,
      scheduledFor: run.scheduledFor,
      revision: run.usageResumeRevision,
      recoveredUpdatedAt: recovered.updatedAt,
    });
  }
  return interrupted;
}

function trimRecentRuns(runs: ScheduledActivityRun[]): ScheduledActivityRun[] {
  const running = runs.filter((run) => run.status === 'running');
  const terminal = runs
    .filter((run) => run.status !== 'running')
    .sort((left, right) => right.startedAt.localeCompare(left.startedAt))
    .slice(0, RECENT_RUN_LIMIT);
  return [...running, ...terminal].sort((left, right) =>
    right.startedAt.localeCompare(left.startedAt),
  );
}

/** Where a run worked: its target, narrowed by what it dispatched. */
function runTargetOf(
  run: ScheduledActivityRun,
  result: NonNullable<ScheduledActivityRun['result']>,
): NonNullable<ScheduledActivityRun['target']> {
  const chatId =
    result.chatId ?? result.standaloneChatId ?? result.appAdvisorChatId;
  return {
    ...(run.target ?? {}),
    ...(result.projectId ? { workspaceId: result.projectId } : {}),
    ...(result.worktreeId ? { worktreeId: result.worktreeId } : {}),
    ...(chatId ? { chatId } : {}),
  };
}

const EARLY_WORKFLOW_ENDS_MAX = 64;

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isIdempotencyScopeMatch(
  current: {
    activityId: string;
    key: string;
    scope: AutomationIfCommandIdempotencyScope;
  },
  candidate: ScheduledActivityRun,
): boolean {
  if (candidate.idempotencyKey !== current.key) return false;
  // A run that started a workflow used its key, however that workflow ended.
  if (
    candidate.status !== 'running' &&
    candidate.status !== 'success' &&
    candidate.result?.pipelineExecutionId === undefined
  ) {
    return false;
  }
  if (current.scope === 'global' || candidate.idempotencyScope === 'global') {
    return true;
  }
  return candidate.activityId === current.activityId;
}

function getAutomationProviderForModel(model: ChatModel): AgentProviderType {
  if (!getModelSource(model) && /^gpt-|^o\d|^codex/i.test(model)) {
    return 'codex';
  }
  return requireProviderForModel(model);
}

const ACTIVITY_RUNNING_RETRY =
  'Activity is running. Try again after the run finishes.';

/**
 * Where {@link AutomationsService.replaceWithOwnedPipeline} stopped, keeping
 * the automation as it was (CAN-5479): `save` carries what the save threw.
 */
export type OwnedPipelineReplaceFailure =
  | { stage: 'not_found' }
  | { stage: 'activity_running' }
  /** Another write changed it after the revision the caller converts. */
  | { stage: 'changed' }
  | { stage: 'save'; cause: unknown }
  | { stage: 'automations_write' };

/** A mutation response that also says where a failed replacement stopped. */
export type OwnedPipelineReplaceResponse =
  | { ok: true; activity: ScheduledActivity }
  | { ok: false; error: string; failure: OwnedPipelineReplaceFailure };

/** Puts back the pipeline a conversion or regeneration saved. */
async function rollBackOwnedPipeline(
  replacement: OwnedPipelineReplacement,
): Promise<boolean> {
  try {
    await replacement.rollback();
    return true;
  } catch (error) {
    logMainProcessError('Failed to roll back an automation’s workflow', {
      operation: 'rollback-owned-pipeline',
      errorType: error instanceof Error ? error.name : typeof error,
    });
    return false;
  }
}

/**
 * CAN-5727: a change to what a schedule runs, or for whom, ends its credits
 * hold, and a refusal from a run started before it holds nothing. Only a held
 * schedule or one with a run going has either to record; any other change
 * leaves both alone. Returns whether it changed the schedule.
 */
function endCreditsHold(
  activity: ScheduledActivity,
  runs: readonly ScheduledActivityRun[],
): boolean {
  if (
    activity.creditsHold === undefined &&
    !runs.some(
      (entry) => entry.activityId === activity.id && entry.status === 'running',
    )
  )
    return false;
  delete activity.creditsHold;
  activity.creditsHoldResetAt = new Date().toISOString();
  return true;
}

/** Read errors that may pass, so the read is tried again rather than lost. */
const TRANSIENT_READ_ERRORS = new Set([
  'EIO',
  'EMFILE',
  'ENFILE',
  'EAGAIN',
  'EBUSY',
  'ETIMEDOUT',
]);

/**
 * CAN-5727: a saved execution, for reading how a run was refused. A missing
 * or damaged record reads as missing, so the run falls back to its last
 * send as a record from before the refusal was recorded does. A read that
 * may pass throws, so settlement tries again instead of settling without it.
 */
function loadSavedExecution(
  executionId: string,
): Promise<ExecutionState | null> {
  return loadExecutionState(
    executionId,
    join(getDataDir(), 'pipeline-executions'),
  ).catch((error: unknown) => {
    if (isTransientReadError(error)) throw error;
    return null;
  });
}

/** Whether `error` is a read error that may pass, so the read is retried. */
function isTransientReadError(error: unknown): boolean {
  const code =
    error instanceof Error && 'code' in error ? error.code : undefined;
  return typeof code === 'string' && TRANSIENT_READ_ERRORS.has(code);
}

/**
 * CAN-5727: the wallet a run refused at a reply wait billed, from its
 * execution: the watched chat's owner. Undefined when the execution doesn't
 * say, so the caller falls back to the run's last send.
 */
async function refusalWallet(
  activity: ScheduledActivity,
  state: ExecutionState,
): Promise<WorkOwner | undefined> {
  const reply = refusedReply(state);
  if (reply?.billingOwner) return reply.billingOwner;
  return reply?.address
    ? await refusedChatWallet(reply.address, contextOwner(activity))
    : undefined;
}

/**
 * CAN-5727: the wallet an archived run refused for credits billed and the
 * provider whose sign-in also fixes it, read from its saved execution as live
 * settlement reads them. Both undefined for any other run, or when the
 * execution is gone.
 */
async function archivedRefusal(
  activity: ScheduledActivity,
  run: ScheduledActivityRun,
): Promise<[WorkOwner | undefined, 'claude' | 'codex' | 'either' | undefined]> {
  const executionId = run.result?.pipelineExecutionId;
  if (run.failureReason !== 'no_credits' || executionId === undefined)
    return [undefined, undefined];
  // Recovery reads what it can; a read that failed leaves the schedule's
  // own wallet, as a record from before the refusal was recorded does.
  const refusing = await loadSavedExecution(executionId)
    .then((state) =>
      state ? refusingExecution(state, loadSavedExecution) : undefined,
    )
    .catch(() => undefined);
  if (!refusing) return [undefined, undefined];
  return [
    await refusalWallet(activity, refusing),
    refusalSignInProvider(refusing),
  ];
}

/** CAN-5727: whether a person changed the schedule after `run` started. */
function scheduleResetSince(
  activity: ScheduledActivity,
  run: ScheduledActivityRun,
): boolean {
  const reset = Date.parse(activity.creditsHoldResetAt ?? '');
  return Number.isFinite(reset) && reset > Date.parse(run.startedAt);
}

/**
 * CAN-5727: whether a run of the same schedule that started later already
 * succeeded, so a refusal from an older run no longer says anything about
 * the wallet. A newer run still going doesn't stop the refusal: on a
 * schedule that fires faster than its workflow reaches the billed step, one
 * always is. If it succeeds later, its success ends the hold.
 */
function hasNewerSuccess(
  runs: readonly ScheduledActivityRun[],
  run: ScheduledActivityRun,
): boolean {
  const started = Date.parse(run.startedAt);
  return runs.some(
    (entry) =>
      entry.activityId === run.activityId &&
      entry.id !== run.id &&
      entry.status === 'success' &&
      Date.parse(entry.startedAt) > started,
  );
}

/**
 * CAN-5727: whether a run of the same schedule that started later ran: one
 * still going (paused for credits, say) or one that ended. A skipped or
 * missed occurrence ran nothing, so it never decides a hold.
 */
function hasNewerDispatchedRun(
  runs: readonly ScheduledActivityRun[],
  run: ScheduledActivityRun,
): boolean {
  const started = Date.parse(run.startedAt);
  return runs.some(
    (entry) =>
      entry.activityId === run.activityId &&
      entry.id !== run.id &&
      (entry.status === 'running' ||
        entry.status === 'success' ||
        entry.status === 'failure' ||
        // A canceled run that reached its workflow may have set the hold.
        (entry.status === 'canceled' &&
          entry.result?.pipelineExecutionId !== undefined)) &&
      Date.parse(entry.startedAt) > started,
  );
}

function isActivityRunning(file: AutomationsFile, activityId: string): boolean {
  return file.recentRuns.some(
    (run) => run.activityId === activityId && automationRunHoldsActivity(run),
  );
}

function hasRunForOccurrence(
  file: AutomationsFile,
  activityId: string,
  scheduledFor: string,
): boolean {
  return file.recentRuns.some(
    (run) =>
      run.activityId === activityId &&
      run.scheduledFor === scheduledFor &&
      (run.status === 'running' ||
        run.status === 'success' ||
        run.status === 'failure' ||
        run.status === 'skipped'),
  );
}

function isWorktreeSessionPromptTargetBusy(
  action: Extract<AutomationAction, { type: 'worktree_session_prompt' }>,
): boolean {
  const worktreeId = worktreeIdForSavedReference(
    action.workspaceId,
    action.worktreeId,
  );
  return getActiveSessionInfos(action.workspaceId, worktreeId).some(
    (session) =>
      session.chatId === action.chatId &&
      (session.turnActive ||
        session.pendingMessageCount > 0 ||
        (session.activeBackgroundTaskCount ?? 0) > 0),
  );
}

function computeNextRunAt(
  activity: ScheduledActivity,
  after: Date,
): string | undefined {
  const next = getNextAutomationTriggerRun(activity.schedule, after);
  return next?.toISOString();
}

function computeNextAfterScheduledWindow(
  activity: ScheduledActivity,
  scheduledFor: string,
  now: Date,
): string | undefined {
  if (activity.schedule.kind !== 'cron') return undefined;
  const scheduledTime = Date.parse(scheduledFor);
  const baseTime = Math.max(
    Number.isFinite(scheduledTime) ? scheduledTime : now.getTime(),
    now.getTime(),
  );
  return getNextCronRun(
    activity.schedule.expression,
    new Date(baseTime),
  )?.toISOString();
}

function triggerForScheduledOccurrence(
  activity: ScheduledActivity,
  scheduledFor: string,
  now: Date,
): AutomationRunTrigger {
  if (activity.schedule.kind !== 'cron') return 'scheduled';
  const next = getNextCronRun(
    activity.schedule.expression,
    new Date(scheduledFor),
  );
  return next && next.getTime() <= now.getTime() ? 'catch_up' : 'scheduled';
}

function nextRunForEnabledActivity(
  activity: ScheduledActivity,
  file: AutomationsFile,
  now: Date,
  options: { preserveExistingCronNextRun?: boolean } = {},
): string | undefined {
  // A cloud stub fires server-side (CAN-6183); it has no local next run.
  if (!activity.enabled || !firesLocally(activity)) return undefined;
  if (activity.schedule.kind === 'one_time') {
    const runAt = activity.schedule.runAt;
    if (activity.sharedPipelineReview && activity.lastScheduledFor === runAt) {
      return undefined;
    }
    if (hasRunForOccurrence(file, activity.id, runAt)) {
      return undefined;
    }
    // A slot at or before the last one passed is spent, as a review's
    // approval treats it: one the cloud fired before the schedule moved
    // back leaves no run here to say so (CAN-6917).
    const passed = Date.parse(activity.lastScheduledFor ?? '');
    if (Number.isFinite(passed) && Date.parse(runAt) <= passed)
      return undefined;
    return runAt;
  }
  if (
    options.preserveExistingCronNextRun !== false &&
    activity.nextRunAt &&
    Number.isFinite(Date.parse(activity.nextRunAt))
  ) {
    return activity.nextRunAt;
  }
  // Never at or before the last slot it passed (CAN-6917): one the cloud
  // fired before the schedule moved back, by a clock ahead of this one.
  const passed = Date.parse(activity.lastScheduledFor ?? '');
  return computeNextRunAt(
    activity,
    Number.isFinite(passed) && passed > now.getTime() ? new Date(passed) : now,
  );
}

interface DueAutomationRun {
  activityId: string;
  runId: string;
  enabledIntentRevision: number;
  releaseTarget: () => void;
}

interface DueUsageResumeCheck extends UsageResumeCheck {
  activity: ScheduledActivity;
  snapshot: string;
  scheduledFor: string;
  editToken: object | undefined;
}

function capUsageResumeSchedule<Schedule extends ScheduledActivity['schedule']>(
  schedule: Schedule,
  createdAt: number,
): Schedule {
  if (schedule.kind !== 'one_time') return schedule;
  const expiry = createdAt + USAGE_RESUME_EXPIRY_MS;
  return Date.parse(schedule.runAt) > expiry
    ? { ...schedule, runAt: new Date(expiry).toISOString() }
    : schedule;
}

function defaultPluginSelections(
  selections: ChatTabPluginSelections | undefined,
): ChatTabPluginSelections | undefined {
  return selections && hasAnySelections(selections) ? selections : undefined;
}

/**
 * The defaults a run's chat in a project or Chat project inherits, as its
 * session reads them: none of the accounts an "All projects" fill put there
 * (CAN-10104).
 */
function resolveProjectDefaultPluginSelections(
  projectId: string,
): Promise<ChatTabPluginSelections | undefined> {
  return readAutomationProjectDefaults(projectId).catch(() => undefined);
}

/**
 * What a created chat will resolve: its own selections plus the defaults it
 * inherits, less an inherited account of a connector it picks another
 * account of, as the chat's session layers them (CAN-6233).
 */
function withInheritedDefaults(
  inherited: ChatTabPluginSelections | undefined,
  selections: ChatTabPluginSelections | undefined,
): ChatTabPluginSelections | undefined {
  return selections
    ? mergePluginSelections(
        withoutAccountsPickedOver(inherited, selections),
        selections,
      )
    : inherited;
}

type AutomationPromptAction = Extract<
  AutomationAction,
  { type: 'app_advisor_prompt' | 'standalone_prompt' | 'worktree_prompt' }
>;

/**
 * The writes an automation allowed on its project's shared connections
 * (CAN-6252), for its turn's dispatch; empty when it allowed none.
 */
function automationSharedConnectionWrites(
  activity: Pick<ScheduledActivity, 'id' | 'action' | 'artifactRepublish'>,
): {
  sharedConnectionWrites?: Record<string, string[]>;
  artifactRepublishAutomationId?: string;
} {
  const action = activity.action;
  if (
    action.type !== 'app_advisor_prompt' &&
    action.type !== 'standalone_prompt' &&
    action.type !== 'worktree_prompt' &&
    action.type !== 'worktree_session_prompt'
  )
    return {};
  return {
    ...(action.sharedConnectionWrites === undefined
      ? {}
      : { sharedConnectionWrites: action.sharedConnectionWrites }),
    // CAN-8019: the automation's own send holds its republish grant, only
    // while it has a binding; the port rereads the binding at call time.
    ...(activity.artifactRepublish !== undefined &&
    action.type !== 'app_advisor_prompt'
      ? { artifactRepublishAutomationId: activity.id }
      : {}),
  };
}

function normalizeAutomationAction(action: AutomationAction): AutomationAction {
  if (
    action.type !== 'app_advisor_prompt' &&
    action.type !== 'standalone_prompt' &&
    action.type !== 'worktree_prompt'
  ) {
    return action;
  }

  const actionWithoutPluginSelections = { ...action };
  delete actionWithoutPluginSelections.pluginSelections;
  if (!action.pluginSelections) {
    return actionWithoutPluginSelections;
  }

  const pluginSelections = normalizePluginSelections(action.pluginSelections);
  return hasAnySelections(pluginSelections)
    ? { ...actionWithoutPluginSelections, pluginSelections }
    : actionWithoutPluginSelections;
}

function sharedPipelineBindingChanged(
  current: AutomationAction,
  next: AutomationAction,
): boolean {
  if (
    current.type !== 'worktree_pipeline' ||
    next.type !== 'worktree_pipeline'
  ) {
    return current.type !== next.type;
  }
  if (current.pipelineSource !== next.pipelineSource) return true;
  if (current.pipelineSource !== 'shared' || next.pipelineSource !== 'shared') {
    return false;
  }
  const currentShared = current.sharedPipeline;
  const nextShared = next.sharedPipeline;
  if (!currentShared || !nextShared) return currentShared !== nextShared;
  if (
    currentShared.serverId !== nextShared.serverId ||
    currentShared.remoteId !== nextShared.remoteId
  ) {
    return true;
  }
  const currentPin = currentShared.installPin;
  const nextPin = nextShared.installPin;
  return (
    currentPin?.pipelineContentHash !== nextPin?.pipelineContentHash ||
    currentPin?.distributionMode !== nextPin?.distributionMode ||
    currentPin?.packageDigest !== nextPin?.packageDigest
  );
}

/**
 * Lane default for an automation, resolved ONLY when the action needs one.
 *
 * Lane resolution awaits both native auth probes, the AI Credits lookup, and
 * policy evaluation; on a cold cache that is ~20s and can spin up a Codex
 * app-server. An automation that names its own model never consumes the
 * default, so the branch happens before the await, not after it. The
 * thinking-level fallback then comes from the configured provider default — a
 * pure preference read.
 */
async function resolveAutomationLaneDefault(
  action: AutomationPromptAction,
  preferences: PreferencesData,
  scope: 'chat' | 'worktree',
  // Parity with the spawn this automation will perform. Required rather than
  // optional so a new prompt action cannot silently resolve against the global
  // Environments slot while dispatching into a workspace that overrides it.
  credentialScope: LaneCredentialScope,
): Promise<
  | {
      selection: { model: ChatModel; thinkingLevel: ThinkingLevel } | undefined;
      requireModel: () => { model: ChatModel; thinkingLevel: ThinkingLevel };
    }
  | undefined
> {
  // `undefined` — not a pair whose `requireModel` throws. Returning a throwing
  // stub made correctness depend on `resolveAutomationPromptModelSettings`
  // independently re-testing the same `action.model` condition; two copies of
  // one condition drift, and the failure mode was a misleading billing error
  // for an automation that HAD an explicit model. Absent is unambiguous.
  //
  // The thinking-level fallback for an explicit model is recovered separately,
  // from the NAMED model's provider — see `resolveAutomationPromptModelSettings`.
  // An Agent that inherits the default model still needs it.
  if (namesConcreteAutomationModel(action)) return undefined;
  // Nobody sees this run's model before its prompt is sent, so a saved local
  // (Ollama) default that cannot run refuses it; it never takes the hosted
  // model the default resolves to instead.
  const keepSavedLocalDefault = await requireSavedLocalDefaultKept(
    scope,
    preferences,
  );
  const defaults = await resolveOptionalLaneAwareDefaultSelection(
    preferences,
    scope,
    credentialScope,
    approvalCompatibleDefaultProvider(preferences, scope),
  );
  keepSavedLocalDefault(defaults.selection?.model);
  return defaults;
}

/** The model an automation names, as validation and resolution read it. */
function namedAutomationModel(
  action: AutomationPromptAction,
): string | undefined {
  return action.model?.trim() || undefined;
}

function namesConcreteAutomationModel(action: AutomationPromptAction): boolean {
  const named = namedAutomationModel(action);
  return named !== undefined && !isInheritingAgentModel(named);
}

function namesInheritingAutomationAgent(
  action: AutomationPromptAction,
): boolean {
  const named = namedAutomationModel(action);
  return named !== undefined && isInheritingAgentModel(named);
}

/**
 * The model and level an Orchestrator prompt that names no concrete model
 * starts on, read as the run starts. With Bots on, the Default Bot
 * model (BOTS-26), as any Bot chat that names none. Off, as before: the
 * Orchestrator's model, and for an Agent on the default model the model a
 * new Orchestrator chat starts on, which can differ from the stored one.
 */
async function appAdvisorAutomationStartSelection(
  // Undefined: a workflow whose prompt names no model.
  action: AutomationPromptAction | undefined,
  preferences: PreferencesData,
  // CAN-9815: the usage hold reads a custom Bot's default without storing a
  // lane; a run keeps the defaults it always had.
  options: { projectId?: string; persistLane?: boolean } = {},
): Promise<{ model: ChatModel; thinkingLevel: ThinkingLevel }> {
  const projectId = options.projectId ?? APP_ADVISOR_PROJECT_ID;
  const lane =
    options.persistLane === undefined
      ? undefined
      : { persistLane: options.persistLane };
  if (isBotsExperimentEnabled())
    return resolveBotChatStartSelection(preferences, projectId, lane);
  return {
    model:
      action !== undefined && namesInheritingAutomationAgent(action)
        ? (await resolveBotChatStartSelection(preferences, projectId, lane))
            .model
        : preferences.appAdvisorModel,
    thinkingLevel: preferences.appAdvisorThinkingLevel,
  };
}

function resolveAutomationPromptModelSettings(
  action: AutomationPromptAction,
  // Lazy on purpose: an automation configured with an explicit model never
  // needed a lane default, so `requireModel()` must not be evaluated for it.
  defaults:
    | {
        selection:
          | { model: ChatModel; thinkingLevel: ThinkingLevel }
          | undefined;
        requireModel: () => { model: ChatModel; thinkingLevel: ThinkingLevel };
      }
    | undefined,
  // Configured per-provider defaults for THIS surface, used only to recover the
  // thinking level for an explicitly named model. Keyed on the named model's
  // own provider, never the surface's preferred one.
  byProvider: ModelDefaultsByProvider | undefined,
  // A SURFACE-level thinking setting that applies regardless of which model the
  // surface ends up running (App Advisor's `appAdvisorThinkingLevel` is the only
  // one today — the renderer applies it unconditionally in `resolveTabDefaults`).
  // Because it is not provider-keyed, the cross-provider hazard that justifies
  // ignoring the preferred provider's level does not apply to it, so it takes
  // precedence over the per-provider fallback below.
  surfaceThinkingLevel: ThinkingLevel | undefined,
  providerDefaults:
    | Partial<Record<AgentProviderType, AgentModelConfig>>
    | undefined,
): {
  model: ChatModel;
  providerType: AgentProviderType;
  executionHarness:
    | 'claude'
    | 'codex'
    | 'cursor'
    | 'copilot'
    | 'antigravity'
    | 'opencode';
  modelConfig: ReturnType<typeof resolveProviderModelConfig>;
} {
  const namedModel = namedAutomationModel(action);
  if (namedModel) assertAgentRouteModel(namedModel);
  const defaultModel =
    namesConcreteAutomationModel(action) || !defaults
      ? undefined
      : defaults.requireModel().model;
  // The created chat keeps the route an inheriting Agent resolved here. Such
  // actions come from `automation.create` and imports; the automation editor
  // still hides Agents until its separate product decision (out of CAN-3999).
  const requestedModel =
    namedModel && isInheritingAgentModel(namedModel)
      ? defaultModel && formatInheritedAgentRoute(namedModel, defaultModel)
      : namedModel || defaultModel;
  if (!requestedModel) {
    throw new Error('No dispatchable model is available (billing-lane).');
  }
  const model = resolveKnownModel(requestedModel) ?? requestedModel;
  const providerType = getAutomationProviderForModel(model);
  const executionHarness =
    getExecutionHarnessForModel(model) ??
    (providerType === 'codex' ? 'codex' : 'claude');
  // Every caller gates a Cursor dispatch itself, once the harness is known:
  // `isCursorRuntimeAvailable()` does fs `lstat`s, reads preferences,
  // dynamically imports the runtime module and mutates a shared availability
  // cache, so it is never charged to a Claude or Codex dispatch.
  const modelConfig = resolveProviderModelConfig(
    executionHarness,
    {
      // Falls back to the configured level for the NAMED model's provider.
      // Removing this fallback outright (round 3) fixed the cross-provider bug
      // but also dropped the user's own setting for the same-provider case: a
      // user who set their default Claude model to `low` and wrote a hook
      // naming another Claude model silently got `high` back.
      thinkingLevel:
        action.modelConfig?.thinkingLevel ??
        action.thinking ??
        defaults?.selection?.thinkingLevel ??
        surfaceThinkingLevel ??
        byProvider?.[providerType]?.thinkingLevel,
      modelConfig: action.modelConfig,
    },
    providerDefaults,
  );

  return { model, providerType, executionHarness, modelConfig };
}

function automationTarget(
  action: AutomationAction,
): { projectId: string; worktreeId: string } | null {
  action = automationActionWithCurrentWorktreeReferences(action);
  if (action.type === 'worktree_session_prompt') {
    return { projectId: action.workspaceId, worktreeId: action.worktreeId };
  }
  if (action.type === 'worktree_prompt') {
    const worktreeId = action.existingWorktreeId ?? action.baseWorktreeId;
    if (worktreeId) {
      return { projectId: action.workspaceId, worktreeId };
    }
    return null;
  }
  if (action.type === 'worktree_pipeline') {
    // An existing task is reserved; so is a fresh worktree's base.
    const projectId = pipelineAutomationWorkspaceId(action);
    const worktreeId =
      pipelineAutomationTaskId(action) ?? action.baseWorktreeId;
    return projectId && worktreeId ? { projectId, worktreeId } : null;
  }
  if (action.type === 'standalone_prompt' && action.workEntryId) {
    return {
      projectId: resolveCoworkWorkspaceId(action.chatProjectId),
      worktreeId: action.workEntryId,
    };
  }
  if (action.type === 'app_advisor_prompt' && action.workEntryId) {
    return {
      projectId: projectIdForBotId(action.botId ?? APP_ADVISOR_BOT_ID),
      worktreeId: action.workEntryId,
    };
  }
  if (
    action.type === 'pipeline_execution_resume' &&
    action.projectId &&
    action.worktreeId
  ) {
    return { projectId: action.projectId, worktreeId: action.worktreeId };
  }
  return null;
}

function reserveAutomationTargetStart(action: AutomationAction): () => void {
  const target = automationTarget(action);
  return target
    ? reserveWorkspaceTargetRuntimeStart(target.projectId, target.worktreeId)
    : (): void => undefined;
}

/** A pipeline an automation resolved to run, as its authorization sees it. */
interface ResolvedPipelineSelection {
  pipeline: Pipeline;
  pipelineFilePath?: string;
  owner?: unknown;
  pipelinePreferenceLocator?: PipelinePreferenceLocator;
  /** Install receipts are keyed by the remote id of an installed copy. */
  storedPipelineRemoteId?: string;
  sharedPipeline?: Extract<
    AutomationAction,
    { type: 'worktree_pipeline' }
  >['sharedPipeline'];
}

/** The resources a resolved pipeline and its children run with. */
function resolvedPipelineContextResources(
  selection: ResolvedPipelineSelection,
  cwd: string,
  preferences: ReturnType<typeof pipelineExecutionPreferences>,
): ReturnType<typeof pipelineContextResources> {
  // Project files are caller-authored.
  if (selection.pipelineFilePath)
    return localPipelineContextResources(selection.pipeline, {
      cwd,
      pipelineFileDir: dirname(selection.pipelineFilePath),
      pipelinePreferenceLocator: selection.pipelinePreferenceLocator,
      ...preferences,
    });
  const storedPipelineId =
    selection.pipelinePreferenceLocator?.type === 'stored'
      ? selection.pipelinePreferenceLocator.value
      : undefined;
  return pipelineContextResources(
    selection.pipeline,
    selection.owner,
    {
      cwd,
      pipelinePreferenceLocator: selection.pipelinePreferenceLocator,
      ...preferences,
      pipelineId: storedPipelineId,
    },
    selection.storedPipelineRemoteId ?? storedPipelineId,
  );
}

/**
 * The verdict a failed account-bound shared pipeline read carries: a
 * retryable Cloud failure is a transient refusal that keeps the automation
 * on, and a validated 403/404, sign-out or account change means access was
 * removed. Any other failure has no verdict.
 */
async function sharedPipelineReadDecision(
  error: unknown,
): Promise<Extract<ResourceContextDecision, { allow: false }> | null> {
  const { CanopyCloudClientError, isTransientCanopyCloudFailure } =
    await import('../canopy-cloud/client');
  if (isTransientCanopyCloudFailure(error))
    return { allow: false, reason: 'unknown-provenance', transient: true };
  if (
    (error instanceof CanopyCloudClientError &&
      error.isValidatedServerError &&
      (error.status === 403 || error.status === 404)) ||
    // The bound read reports sign-out or an account change this way.
    (error instanceof Error &&
      error.message === 'Workflow unavailable (access-removed)')
  )
    return { allow: false, reason: 'access-removed' };
  return null;
}

/** BOTS-56: one schedule an archive turned off, to turn back on after a failure. */
export interface BotScheduleTurnOff {
  readonly id: string;
  /** The enabled intent the turn-off left; a later change moves it. */
  readonly enabledIntentRevision: number;
}

/**
 * BOTS-56: one archive attempt's turn-offs. A turn-off records each schedule
 * here as it changes it, inside the mutation queue, so a restore queued after
 * it finds what it turned off even when the archive stopped waiting for it.
 */
export interface BotScheduleTurnOffAttempt {
  /** Aborted when the attempt ends; a turn-off that runs after that changes nothing. */
  readonly signal: AbortSignal;
  readonly turnedOff: BotScheduleTurnOff[];
}

/** The run failure of a native Bot prompt that names a custom Bot (BOTS-15). */
export function nativeCustomBotRunMessage(botId: string): string {
  return `Bot \`${botId}\` can run this prompt only as a workflow, and this schedule isn't one.`;
}

/**
 * The workflow a schedule runs, as one comparable value: its pipeline, where
 * that comes from, and the project it is looked up in.
 */
function workflowScheduleTarget(activity: ScheduledActivity): string | null {
  const { action } = activity;
  if (action.type !== 'worktree_pipeline') return null;
  return JSON.stringify([
    action.pipelineId,
    action.pipelineSource ?? null,
    action.workspaceId ?? null,
    action.target ?? null,
  ]);
}

export class AutomationsService {
  private startPending: Promise<void> | null = null;
  /**
   * Settlements the daemon did not take (it was unavailable or the save's
   * outcome is unknown), by key; each runs again after the next load.
   */
  private readonly settlementRetries = new Map<
    string,
    () => Promise<unknown>
  >();
  /**
   * Each owed settlement's attempt in flight, by key, so a history read can
   * wait for it (CAN-10208).
   */
  private readonly settlementRetrying = new Map<string, Promise<void>>();
  /** Each owed completion's run as its refused settlement left it, by run. */
  private readonly owedRunResponses = new Map<string, ScheduledActivityRun>();
  /**
   * CAN-9910 A2-core: each run this process holds in flight, from its
   * admission until its end is settled. core-daemon ends any other run.
   */
  private readonly liveRuns = new Set<string>();
  /** The run of each early workflow end whose settlement is owed, by execution. */
  private readonly earlyEndRuns = new Map<string, string>();
  /** Each Run now's run as its admission saved it, until that call answers. */
  private readonly admittedRunResponses = new Map<
    string,
    ScheduledActivityRun
  >();
  /** A start attempt failed and a retry is scheduled or running. */
  private startRetrying = false;
  /** Usage checks a recovering load found interrupted, for the scheduler. */
  private pendingUsageResumes: InterruptedUsageResume[] = [];
  private markStarted: () => void = () => undefined;
  private readonly started = new Promise<void>((resolve) => {
    this.markStarted = resolve;
  });
  private startGeneration = 0;
  private reloadLiveState = false;
  /**
   * Startup recovery changed the loaded state and no save of it has gone
   * through yet. A dropped cache is then no live reload: the next load
   * recovers again, so runs a previous process left stay not running.
   */
  private recoveryUnsaved = false;
  /**
   * The usage checks an unsaved startup recovery found interrupted. Its
   * history append can land while its state save fails; the next recovery
   * then finds those runs already ended, so it takes them from here.
   */
  private unsavedUsageResumes: InterruptedUsageResume[] = [];
  private surfaces: AutomationsServiceSurfaces | null = null;
  private file: AutomationsFile | null = null;
  private cloudRemote: CloudScheduleRemote = UNAVAILABLE_CLOUD_SCHEDULE_REMOTE;
  private cloudHost: CloudScheduleHost = UNAVAILABLE_CLOUD_SCHEDULE_HOST;
  /** CAN-6183: the server records of cloud stubs, as main last read them. */
  private readonly cloudRecords = cloudScheduleRecordCache();
  private cloudRecordsReadAt = 0;
  private cloudRecordsRead: Promise<void> | null = null;
  private loadingFile: Promise<AutomationsFile> | null = null;
  private persistedScheduledMessageContributors: Map<
    string,
    ScheduledMessageContributor
  > | null = null;
  /**
   * Schedule history as the file on disk holds it. Only `readFile` (from
   * what it read) and `writeFile` (after its rename) set it, so it is never
   * a pending change and every load path (start, ensureFile) gets it.
   */
  private committedProvenance: CommittedScheduleProvenance | null = null;
  /** Committed writes so far; a read that overlaps one keeps its snapshot. */
  private committedWrites = 0;
  private readonly committedActivityReaders = new Set<{
    activities: readonly ScheduledActivity[];
  }>();
  private writeQueue: Promise<unknown> = Promise.resolve();
  /** CAN-8019: the grants the last read or write bound, by grant id. */
  private persistedGrants: Map<string, PendingGrantRevocation> | null = null;
  private grantDeps: ArtifactRepublishGrantDeps =
    DEFAULT_ARTIFACT_REPUBLISH_GRANT_DEPS;
  private grantRevocationSweep: Promise<void> | null = null;
  /** Each in-flight issue records grant ids a sweep may retire before binding. */
  private readonly grantIssueRevocations = new Set<Set<string>>();
  private readonly grantWrites = new Map<
    string,
    Promise<AutomationMutationResponse>
  >();
  /** Turn-off invalidates pending requests, including a first grant with no binding yet. */
  private readonly grantGenerations = new Map<string, symbol>();
  private grantRevocationSweptAt = 0;
  private grantRevocationTimer: ReturnType<typeof setTimeout> | null = null;
  private accountChangeUnsubscribe: (() => void) | null = null;
  /** Started: core-daemon's due passes run here (CAN-9910 A1). */
  private scheduling = false;
  /** Startup asked for the scheduler; a due pass retries a failed start. */
  private startRequested = false;
  /** Schedules a due pass asked for while another ran; run right after it. */
  private dueCheckPending: Set<string> | null = null;
  /** Usage checks woken before the scheduler started: the first pass runs them. */
  private readonly startupWoken = new Set<string>();
  private providerClearUnsubscribe: (() => void) | null = null;
  private usageLimitRecordedUnsubscribe: (() => void) | null = null;
  /**
   * CAN-10174: the chat of the last scheduled Bot usage check to start, so
   * another chat's starts at least 10 s after it. Process-local; a restart
   * starts afresh.
   */
  private lastBotUsageResumeStart: { chat: string; at: number } | null = null;
  /** CAN-10174 rule D: a Bot usage-check arm to run again. */
  private botUsageArmRetry = false;
  private nativeAccountChangeUnsubscribe: (() => void) | null = null;
  private usageLockStart: Promise<void> | undefined;
  private dueCheckRunning = false;
  // Local-only dedupe key for the last reported due-check failure; never sent.
  private lastDueCheckFailureKey: string | null = null;
  private dueCheckRequested = false;
  /**
   * Convertible chat automations the due check held back this process
   * (deferred item 2), so the hold is logged once per automation.
   */
  private readonly unconvertedDueHoldsLogged = new Set<string>();
  /** CAN-5727: workflows that paused for credits before their run linked. */
  private readonly earlyCreditPauses = new Set<string>();
  /**
   * CAN-5727: the project workflow revision each run dispatched, by run id,
   * so a hold names what the refused run ran, not a later edit. Memory
   * only; a run from before a restart reads the checkout instead.
   */
  private readonly dispatchedWorkflowRevisions = new Map<string, string>();
  /**
   * CAN-5727: workflows saved since their schedules' credits holds last
   * ended. Kept until that write commits; the next due pass tries a failed
   * one again before any hold is read.
   */
  private readonly pendingCreditsHoldResets = new Set<string>();
  /** CAN-5727: the balance answers schedules held for AI Credits read. */
  private readonly creditsSpendability = new CreditsSpendability(
    readCreditsSpendable,
    watchCreditsAccount,
  );

  private ifCommandAbortHandlers: Set<() => void> = new Set();
  /**
   * CAN-10252: how long a scheduled run whose workflow start the background
   * service refused waits for it, and how often it checks.
   */
  private readonly serviceWait = {
    waitMs: 180_000,
    probeEveryMs: 5_000,
    ready: (): Promise<boolean> => backgroundServiceReady(),
  };
  /** Ends each such wait at a stop. */
  private readonly serviceWaitAborts = new Set<() => void>();
  private cancellableRuns = new Map<string, IfCommandAbortController>();
  /**
   * How many of an activity's runs an agent started (CAN-5782), counted so
   * a run that ends never clears the marker of another that is still
   * running; while any is, the activity's runs need `dispatch`.
   */
  private readonly agentRunActivities = new Map<string, number>();
  /** A Bot's Run now's set, by its run, for that run only (CAN-10162 R4). */
  private readonly runNowBotModeOrigins = new Map<
    string,
    StoredBotModeOrigins
  >();
  private enabledIntentRevisions = new Map<string, number>();
  private usageResumeEditTokens = new WeakMap<ScheduledActivity, object>();
  /**
   * Usage checks whose enabled value someone changed since their run was
   * dispatched (CAN-8505). The form saves `enabled` unchanged with every
   * edit, so the intent revision can't tell a run-time edit from turning it
   * off. The run and its completion are in one process: startup fails every
   * running run.
   */
  private usageResumeEnabledChanged = new Set<string>();
  /**
   * Workflows that ended before their run recorded them (CAN-9951), the
   * oldest dropped first; the run takes its own when it records it.
   */
  private readonly earlyWorkflowEnds = new Map<string, ExecutionState>();
  /** Whether `start()` loaded the runs {@link reconcileWorkflowRuns} reads. */
  private startupRunsLoaded = false;
  private readonly archive = automationArchive;
  private storeRevision: string | null | undefined;
  private pendingArchiveWrites: Promise<void>[] = [];
  private archiveMaintenance: Promise<void> = Promise.resolve();
  /**
   * Work this service started and does not await (CAN-10210): due passes,
   * the runs they dispatch, wakes, arms and retries. {@link dispose} waits
   * for it.
   */
  private readonly backgroundWork = new Set<Promise<void>>();
  /** From {@link dispose} until the next start: owed settlements stay owed. */
  private disposing = false;

  configure(surfaces: AutomationsServiceSurfaces): void {
    this.surfaces = surfaces;
    setAutomationAccountNoticeWindow(surfaces.getMainWindow);
  }

  start(): Promise<void> {
    if (this.startPending) return this.startPending;
    this.disposing = false;
    if (!this.startRequested) {
      this.startRequested = true;
      // The daemon may still be starting: its next due pass starts again
      // after a failed start; main keeps no retry timer.
      serveAutomationDuePasses((request) => {
        const pass = this.runDuePass(request);
        // Its caller handles its outcome; dispose waits for it (CAN-10210).
        this.track(pass);
        return pass;
      });
    }
    const generation = this.startGeneration;
    const attempt = this.startScheduler(generation)
      .catch((error: unknown) => {
        if (generation === this.startGeneration && !this.scheduling)
          this.startRetrying = true;
        throw error;
      })
      .finally(() => {
        if (this.startPending === attempt) this.startPending = null;
      });
    this.startPending = attempt;
    return attempt;
  }

  /**
   * `owner.automation.run.execute`: core-daemon's clock found these due at
   * `revision` (CAN-9910 A1).
   */
  private async runDuePass(request: {
    activityIds: readonly string[];
    revision: string | null;
  }): Promise<AutomationDuePassResult> {
    if (!this.scheduling) {
      if (!this.startRequested) return { status: 'not_ready', unconfirmed: [] };
      try {
        await this.start();
      } catch {
        return { status: 'not_ready', unconfirmed: [] };
      }
      if (!this.scheduling) return { status: 'not_ready', unconfirmed: [] };
    }
    const answer =
      request.activityIds.length === 0
        ? { status: 'done' as const, unconfirmed: [] }
        : await this.runDueCheck(
            new Set(request.activityIds),
            request.revision,
          );
    return { ...answer, live: this.liveRunIds() };
  }

  /**
   * The runs this process still settles: those in flight, and those whose
   * end main's owed retries carry (usage check re-arm, workflow link;
   * CAN-9910 residuals).
   */
  private liveRunIds(): string[] {
    const ids = new Set(this.liveRuns);
    const owed = new Set([
      ...this.settlementRetries.keys(),
      ...this.settlementRetrying.keys(),
    ]);
    for (const [executionId, runId] of this.earlyEndRuns)
      if (owed.has(`workflow:${executionId}`)) ids.add(runId);
      else this.earlyEndRuns.delete(executionId);
    for (const key of owed) {
      const match = /^(?:complete|unstarted|link):(.+)$/.exec(key);
      if (match?.[1]) ids.add(match[1]);
    }
    return [...ids];
  }

  /**
   * CAN-9910 (W611): core-daemon admitted an Automations page request
   * against `revision` of the automation store. A cache read at another
   * revision reloads before the request reads it, as a due pass does.
   */
  syncStoreRevision(revision: string | null): Promise<void> {
    // The common case: the cache is from that revision, or not read yet.
    if (this.file === null || revision === this.storeRevision)
      return Promise.resolve();
    return this.enqueueMutation(() => {
      if (this.file !== null && revision !== this.storeRevision)
        this.discardLiveState();
      return Promise.resolve();
    });
  }

  /** Resolves once a start (first attempt or a retry) has succeeded. */
  whenStarted(): Promise<void> {
    return this.started;
  }

  /**
   * The scheduler's startup load and crash recovery, run in the mutation
   * queue so no edit can save between this load and its write back.
   */
  private async loadSchedulerState(
    generation: number,
  ): Promise<{ interruptedUsageResumes: InterruptedUsageResume[] } | null> {
    if (generation !== this.startGeneration) return null;
    // A retry after a failed start can find state an IPC call loaded since
    // (and runs it started): that load already recovered, so keep it.
    // An IPC load already under way settles first, so its older read can
    // never land after this one.
    await this.loadingFile?.catch(() => undefined);
    if (generation !== this.startGeneration) return null;
    // A load in this process recovered already when the cache is held, or
    // was dropped since (an unsaved or uncertain edit): cache presence alone
    // can't tell a retry from a restart. A dropped cache reloads live, so
    // runs this process started (Run now since the failed start) go on.
    if (
      this.startRetrying &&
      !this.recoveryUnsaved &&
      (this.file !== null || this.reloadLiveState)
    ) {
      await this.ensureFile();
      if (generation !== this.startGeneration) return null;
      return { interruptedUsageResumes: this.pendingUsageResumes.splice(0) };
    }
    const file = await this.readFile();
    if (generation !== this.startGeneration) return null;
    if (this.persistedScheduledMessageContributors === null) {
      this.persistedScheduledMessageContributors = scheduledMessageContributors(
        file.activities,
      );
    }
    this.persistedGrants ??= grantsOf(file.activities);
    const reconciledFile = await this.reconcileArchivedTerminalRuns(file);
    const normalizedFile = this.normalizeFile(reconciledFile);
    const interruptedUsageResumes = this.withUnsavedUsageResumes(
      file,
      normalizedFile,
      interruptedUsageResumeRuns(reconciledFile, normalizedFile),
    );
    this.pendingUsageResumes.length = 0;
    await this.flushPendingArchiveWrites();
    if (generation !== this.startGeneration) return null;
    this.file = normalizedFile;
    this.reloadLiveState = false;
    if (JSON.stringify(file) !== JSON.stringify(normalizedFile)) {
      this.recoveryUnsaved = true;
      await this.writeFile(normalizedFile);
    } else {
      // The stored state is already recovered (an earlier save landed
      // unconfirmed): nothing is left unsaved, and the rearms go out now.
      this.recoveryUnsaved = false;
      this.unsavedUsageResumes = [];
    }
    return { interruptedUsageResumes };
  }

  private async startScheduler(generation: number): Promise<void> {
    // Under the UI-automation/E2E build, never start the scheduler: due-checks
    // run on a 30s tick and on every chat-session-activity event and can fire
    // real automation actions (create worktrees, send messages, run pipelines),
    // mutating persisted state mid-test. Build-gated, so production is
    // unaffected. Activities remain listable/editable via the IPC handlers,
    // which load committed state from the daemon.
    if (isE2eBuild() && !isRealisticStartupPerformanceEnabled()) {
      return;
    }
    recordRealisticStartupPerformanceEvent('startup:automations:started');
    if (this.scheduling) {
      return;
    }
    // A backfill the daemon missed at startup runs again on each retry.
    await migrateAutomationRunArchive();
    if (generation !== this.startGeneration) return;
    // Load and recover inside the mutation queue: a retried start can run
    // while IPC edits are saving, and a stale load must never be written
    // back over a newer save, such as a delete (it would restore the row).
    const loaded = await this.enqueueMutation(() =>
      this.loadSchedulerState(generation),
    );
    if (loaded === null) return;
    const { interruptedUsageResumes } = loaded;
    this.startupRunsLoaded = true;
    this.archiveMaintenance = this.archiveMaintenance
      .then(async () => {
        const preferences = await readPreferencesFile();
        await this.archive.pruneAll(
          preferences.automationRunRetentionDays ?? 90,
        );
      })
      .catch((error) =>
        logMainProcessError('Failed to prune automation run history', error),
      );
    await this.reconcileWorkflowRuns({ missingEnds: true });
    await this.rearmInterruptedUsageResumes(interruptedUsageResumes).catch(
      (error: unknown) =>
        logMainProcessError(
          'Failed to turn a usage check back on after a restart',
          error,
        ),
    );
    if (generation !== this.startGeneration) return;
    // CAN-9815 rule D: routines waiting for a usage reset run at the release;
    // the tick is the fallback for a missed event.
    // CAN-9878 R4: a release or a native account switch also wakes a Bot
    // chat's usage check waiting on that provider, so the gate looks now.
    // `release` emits nothing while the lock is not held, so a switch has
    // its own trigger. CAN-10174 rule C: subscribed before the arm below, so
    // a release during startup is never missed.
    const wake = (provider: string): void => {
      this.inBackground(
        this.wakeUsageResumeChecks(provider)
          .then(async (woken) => {
            if (woken.size > 0) await this.runDueCheck(woken);
          })
          .catch(() => undefined),
      );
    };
    this.providerClearUnsubscribe?.();
    this.providerClearUnsubscribe = subscribeProviderClear((event) =>
      wake(event.provider),
    );
    this.nativeAccountChangeUnsubscribe?.();
    this.nativeAccountChangeUnsubscribe = subscribeNativeAccountChange(wake);
    // CAN-10174: a Bot chat's usage-limit stop arms its usage check, as it
    // is recorded and, for stops recorded before, now.
    const { subscribeUsageLimitRecorded } =
      await import('../lib/usage-limited-chats-registry');
    // A stop meanwhile found nothing to remove; subscribe nothing after it.
    if (generation !== this.startGeneration) return;
    this.usageLimitRecordedUnsubscribe?.();
    this.usageLimitRecordedUnsubscribe = subscribeUsageLimitRecorded((target) =>
      this.inBackground(this.armBotUsageChecks(target)),
    );
    await this.armBotUsageChecks();
    if (generation !== this.startGeneration) return;
    // Nothing runs from here on its own: core-daemon's clock asks for each
    // due pass (CAN-9910 A1). A wake that came during startup runs now.
    this.scheduling = true;
    if (this.dueCheckRequested)
      this.inBackground(this.runDueCheck().catch(() => undefined));
    // CAN-10174 rule C: a check the startup arm woke runs at the first pass.
    if (this.startupWoken.size > 0) {
      const woken = new Set(this.startupWoken);
      this.startupWoken.clear();
      await this.runDueCheck(woken);
    }
    this.startRetrying = false;
    this.markStarted();
    // CAN-8019 (A6): owed grant revocations retry after startup, never on
    // it, and on sign-in; nothing on the start path calls the network.
    this.grantRevocationTimer = setTimeout(() => {
      this.grantRevocationTimer = null;
      this.inBackground(this.retryGrantRevocations({ force: true }));
    }, GRANT_REVOCATION_RETRY_MS);
    this.grantRevocationTimer.unref?.();
    this.accountChangeUnsubscribe = subscribeCanopyCloudAccountChanges(
      (entry) => {
        if (entry !== null)
          this.inBackground(this.retryGrantRevocations({ force: true }));
      },
    );
    // Off the start path, ahead of the next write: a failure never keeps
    // the scheduler from starting.
    this.inBackground(
      this.enqueueMutation(() => this.claimInstalledPipelines()).catch(
        (error: unknown) =>
          logMainProcessError(
            'Failed to record installed workflow owners',
            error,
          ),
      ),
    );
  }

  /**
   * CAN-7285: an install saved before it recorded its bundled pipeline's
   * owner folds into one Library row once it does. Runs inside the mutation
   * queue; a failed surface refresh is logged, as `persistAndNotify` does.
   */
  private async claimInstalledPipelines(): Promise<void> {
    const file = await this.ensureFile();
    let claimed = false;
    for (const activity of file.activities)
      if (await reconcileInstalledPipelineOwner(file.activities, activity))
        claimed = true;
    if (!claimed) return;
    try {
      await this.republish();
    } catch (error) {
      logMainProcessError('Failed to notify automation surfaces', error);
    }
  }

  stop(): void {
    this.startGeneration += 1;
    this.startPending = null;
    this.startupRunsLoaded = false;
    this.scheduling = false;
    this.startupWoken.clear();
    if (this.startRequested) serveAutomationDuePasses(null);
    this.startRequested = false;
    this.dueCheckPending = null;
    this.providerClearUnsubscribe?.();
    this.providerClearUnsubscribe = null;
    this.usageLimitRecordedUnsubscribe?.();
    this.usageLimitRecordedUnsubscribe = null;
    this.nativeAccountChangeUnsubscribe?.();
    this.nativeAccountChangeUnsubscribe = null;
    if (this.grantRevocationTimer !== null) {
      clearTimeout(this.grantRevocationTimer);
      this.grantRevocationTimer = null;
    }
    this.accountChangeUnsubscribe?.();
    this.accountChangeUnsubscribe = null;
    this.dueCheckRunning = false;
    this.dueCheckRequested = false;
    this.ifCommandAbortHandlers.forEach((abortIfCommand: () => void) => {
      abortIfCommand();
    });
    this.ifCommandAbortHandlers.clear();
    for (const abort of this.serviceWaitAborts) abort();
    this.serviceWaitAborts.clear();
    this.cancellableRuns.clear();
  }

  /**
   * Stops the scheduler and waits until the work it started has settled
   * (CAN-10210): the start in flight, due passes and the runs they
   * dispatched, saves, the startup prune, archive writes, and owed
   * settlements already running. Owed settlements start again only at the
   * next start, so two whose commits keep failing cannot keep it waiting.
   * A run that never ends does keep it waiting.
   */
  async dispose(): Promise<void> {
    const starting = this.startPending;
    this.stop();
    this.disposing = true;
    let pending = this.unsettledWork(starting);
    for (;;) {
      await Promise.allSettled(pending);
      const next = this.unsettledWork(null);
      if (next.every((work) => pending.includes(work))) return;
      pending = next;
    }
  }

  private unsettledWork(starting: Promise<void> | null): Promise<unknown>[] {
    return [
      ...(starting ? [starting] : []),
      ...this.backgroundWork,
      this.writeQueue,
      this.archiveMaintenance,
      ...this.pendingArchiveWrites,
      ...this.settlementRetrying.values(),
      ...(this.loadingFile ? [this.loadingFile] : []),
    ];
  }

  /** Records work this service does not await, so {@link dispose} waits for it. */
  /** Read the owner's balance, then check the held schedule again. */
  private recheckAfterCreditsRead(owner: WorkOwner, activityId: string): void {
    this.inBackground(
      this.creditsSpendability.refresh(owner).then(async () => {
        // Scheduling may have stopped while the balance was read.
        if (this.scheduling) await this.runDueCheck(new Set([activityId]));
      }),
    );
  }

  private inBackground(work: Promise<unknown>): void {
    this.track(
      work.catch((error: unknown) =>
        logMainProcessError('Automation background work failed', error),
      ),
    );
  }

  /** {@link dispose} waits for `work`; its outcome stays with its caller. */
  private track(work: Promise<unknown>): void {
    const settled = work.then(
      (): void => undefined,
      (): void => undefined,
    );
    this.backgroundWork.add(settled);
    void settled.then(() => this.backgroundWork.delete(settled));
  }

  async assertActivityResourceContext(id: string): Promise<void> {
    if (!resourceContextEnabled()) return;
    const file = await this.ensureFile();
    const activity = file.activities.find((entry) => entry.id === id);
    if (!activity) throw new Error('Workflow unavailable (unsupported-target)');
    await assertAutomationContext(activity);
  }

  /**
   * Unfiltered read for background gates, which authorize the definition
   * against its persisted binding instead of the foreground context.
   */
  async findActivityForBackgroundAuthorization(
    id: string,
  ): Promise<ScheduledActivity | undefined> {
    const activity = (await this.ensureFile()).activities.find(
      (entry) => entry.id === id,
    );
    return activity ? cloneActivity(activity) : undefined;
  }

  /**
   * CAN-9816: a routine as a Bot's wake check proposal reads it: whether it
   * is the Bot's (the CAN-8174 rule), its check and its definition digest.
   * Unfiltered like the background read: the proposal's own checks decide.
   */
  async readBotWakeCheckRoutine(
    id: string,
    botId: string,
  ): Promise<BotWakeCheckRoutine | null> {
    const activity = (await this.ensureFile()).activities.find(
      (entry) => entry.id === id,
    );
    return activity === undefined
      ? null
      : this.botWakeCheckRoutineOf(activity, botId);
  }

  /**
   * CAN-10055: the project of the Bot whose routine this schedule is, by the
   * CAN-8174 rule (its workflow's maker, else the Bot it targets), or null
   * when it is no Bot's routine or no longer exists. Unfiltered like the
   * background read.
   */
  async readRoutineBotProjectId(id: string): Promise<string | null> {
    const activity = (await this.ensureFile()).activities.find(
      (entry) => entry.id === id,
    );
    if (activity === undefined) return null;
    const maker = workflowProvenanceMaker(activity.workflowProvenance);
    const target =
      maker?.kind === 'bot'
        ? maker
        : await this.readWorkflowTarget(activity, activity.executionContext);
    return target?.kind === 'bot' && isBotId(target.botId)
      ? projectIdForBotId(target.botId)
      : null;
  }

  private async botWakeCheckRoutineOf(
    activity: ScheduledActivity,
    botId: string,
  ): Promise<BotWakeCheckRoutine> {
    return {
      automationId: activity.id,
      name: activity.name,
      ownedByBot: await this.belongsToBot(activity, botId),
      local: firesLocally(activity),
      ifCommand: activity.ifCommand?.trim() ? activity.ifCommand : null,
      definitionSha256: wakeCheckDefinitionSha256(activity),
    };
  }

  /**
   * CAN-9816: the person's accept of a Bot's wake check, as one queued
   * operation. `admit` (rule A) runs first, on every attempt and every path:
   * a refusal writes nothing and is this call's error. Then it reads the
   * routine and decides with {@link wakeCheckWriteOutcome} (ownership,
   * blank, length, screen, staleness), and only an `applied` outcome
   * reaches the routine's own update, in the same queue turn. The person's
   * write: no agent policy applies, and it is recorded as theirs.
   */
  async writeBotWakeCheck(
    change: Parameters<BotWakeCheckIo['write']>[0],
    admit: Parameters<BotWakeCheckIo['write']>[1],
  ): Promise<BotWakeCheckWriteOutcome> {
    const written = await this.enqueueMutation(
      async (): Promise<
        { outcome: BotWakeCheckWriteOutcome } | { refusal: { error: unknown } }
      > => {
        try {
          await admit();
        } catch (error) {
          // Returned, not thrown: a refusal is not a failed mutation.
          return { refusal: { error } };
        }
        const routine = await this.readBotWakeCheckRoutine(
          change.automationId,
          change.botId,
        );
        const outcome = wakeCheckWriteOutcome(routine, change);
        if (outcome !== 'applied') return { outcome };
        const result = await this.updateUnguarded(
          { id: change.automationId, ifCommand: change.ifCommand ?? '' },
          // The same queue turn: the stored routine is read again, not the
          // update's copy, which leaves out the maker (`workflowProvenance`)
          // that makes a routine the Bot's.
          async () =>
            wakeCheckWriteOutcome(
              await this.readBotWakeCheckRoutine(
                change.automationId,
                change.botId,
              ),
              change,
            ) === 'applied',
          undefined,
          {},
          false,
          false,
          true,
        );
        // Refused by the update's own rules, such as a shared install's
        // newer save: definite, nothing was written.
        return { outcome: result.ok ? 'applied' : 'routine_changed' };
      },
    );
    if ('refusal' in written) throw written.refusal.error;
    return written.outcome;
  }

  /**
   * Every activity installed from a share, across all contexts, for the
   * one-time install subscription backfill. Unfiltered and side-effect free:
   * the backfill only reports provenance and grants nothing.
   */
  async listInstalledActivitiesForSubscriptionBackfill(): Promise<
    ScheduledActivity[]
  > {
    const file = await this.ensureFile();
    return file.activities
      .filter((activity) => activity.installedFrom !== undefined)
      .map(cloneActivity);
  }

  /**
   * Every activity, across all contexts, for the chat automation migration
   * (CAN-5479). Unfiltered and side-effect free: each conversion re-reads its
   * automation inside the write queue.
   */
  async listActivitiesForChatAutomationMigration(): Promise<
    ScheduledActivity[]
  > {
    const file = await this.ensureFile();
    return file.activities.map(cloneActivity);
  }

  /**
   * What a workflow schedule's workflow sends to, for a scheduled prompt
   * saved as a workflow: the chat action it converts back to, or, when an
   * edit stops it converting (or it can't be read as one), the project, task
   * and chat each step names, as the run resolves them from the step's own
   * values and the saved inputs. A workflow whose steps name none falls
   * back to its saved inputs (unless it reads `project_id` only as text in
   * scripts).
   */
  private workflowPrompt(activity: ScheduledActivity):
    | {
        readonly chat: NonNullable<
          ReturnType<typeof ownedPipelineToChatAction>
        >;
      }
    | { readonly inputs: readonly WorkflowDestination[] }
    | undefined {
    const { action } = activity;
    // The stored workflow the fire runs, whether or not its Trigger tab
    // lists the schedule (that only decides where Open workflow goes).
    if (
      action.type !== 'worktree_pipeline' ||
      (action.pipelineSource !== undefined && action.pipelineSource !== 'user')
    )
      return undefined;
    const { pipelineId } = action;
    const stored = pipelineStore.getStoredPipelineBySource('user', pipelineId);
    if (!stored.success || !stored.data) return undefined;
    const inputs = action.inputs ?? {};
    const { content } = stored.data;
    // A stored document isn't normalized: one that can't convert is read
    // step by step instead, so it never stops the scan for the rest.
    let chat: ReturnType<typeof ownedPipelineToChatAction> = null;
    try {
      chat = ownedPipelineToChatAction(
        content,
        inputs,
        isCoworkWorkspace,
        ownedChatPipelineState(action, pipelineId),
      );
    } catch {
      chat = null;
    }
    if (chat) return { chat };
    // The inputs a run starts with: its trigger's defaults, then the
    // schedule's saved values over them.
    const runInputs = pipelineRunInputs(content, inputs);
    const steps = stepDestinations(content, runInputs);
    if (steps.length > 0) return { inputs: steps };
    const fromInputs = destinationOf(
      inputText(runInputs.values.project_id),
      inputText(runInputs.values.bot_id),
      inputText(runInputs.values.task_id),
      inputText(runInputs.values.chat_id),
    );
    if (
      fromInputs === undefined ||
      (runInputs.values.project_id !== undefined &&
        usesInputOnlyInRunScripts(content, 'project_id'))
    )
      return undefined;
    return { inputs: [fromInputs] };
  }

  /**
   * The project workflow a schedule's fire runs (a project source, or a
   * source-less schedule that finds one), read where it looks; undefined
   * when it runs a stored workflow or that can't be read.
   */
  async scheduleProjectPipeline(
    activity: ScheduledActivity,
  ): Promise<Pipeline | undefined> {
    const action = automationActionWithCurrentWorktreeReferences(
      activity.action,
    );
    if (
      action.type !== 'worktree_pipeline' ||
      (action.pipelineSource !== undefined &&
        action.pipelineSource !== 'project')
    )
      return undefined;
    const target = resolveAutomationPipelineTarget(action);
    if (!target || target.kind === 'global') return undefined;
    try {
      const { items } = await readAllSidebarItems({
        persistRemovalCleanup: false,
      });
      const workspace = items.find((item) => item.id === target.workspaceId);
      if (!workspace) return undefined;
      // A new worktree's checkout doesn't exist yet: the worktree it is
      // built from stands in for it, or else the project folder.
      let cwd: string | undefined;
      const checkoutId =
        workspace.type === 'cowork'
          ? undefined
          : target.kind === 'task'
            ? target.taskId
            : target.kind === 'new_worktree'
              ? action.baseWorktreeId
              : undefined;
      if (checkoutId !== undefined) {
        cwd = this.resolveWorktreeCwd(workspace.id, checkoutId, action.repoId);
      } else {
        const root = projectRootPipelineCwd(workspace, action.repoId);
        cwd = 'sourceRepoPath' in root ? root.sourceRepoPath : root.cwd;
      }
      if (!cwd) return undefined;
      const project = await readProjectPipelineWithinBounds(
        cwd,
        UNATTENDED_PROJECT_DISCOVERY_LIMITS,
        (info) => namesProjectPipeline(action, info),
      );
      return project.truncated || project.ambiguous
        ? undefined
        : project.pipeline;
    } catch {
      return undefined;
    }
  }

  /**
   * Schedule history as last committed to disk. Takes no write lock, so a
   * read never waits for or stalls a save, and never sees a pending one.
   */
  async committedScheduleProvenance(): Promise<CommittedScheduleProvenance> {
    if (!this.committedProvenance) await this.ensureFile();
    // Every load reads the file, which sets the snapshot; a failed read
    // throws above, so this fallback is never the answer for a loaded file.
    const committed = this.committedProvenance ?? {
      schedules: [],
      removed: [],
    };
    // Saved chat addresses may still name a worktree by its legacy name.
    const read = workflowProvenanceLogReader();
    return {
      schedules: committed.schedules.map((schedule) => ({
        ...schedule,
        log: read(schedule.log),
      })),
      removed: committed.removed.map((entry) => ({
        ...entry,
        log: read(entry.log),
      })),
    };
  }

  async listArchiveImpact({
    projectId,
    worktreeId,
    chatIds,
  }: ArchiveScheduleTarget): Promise<ArchiveScheduleImpact[]> {
    // Read committed schedules: a change still being written (a disable
    // whose save may yet fail and roll back) settles first.
    await this.writeQueue;
    const file = await this.readFileFromDisk();
    const ids = chatIds === undefined ? undefined : new Set(chatIds);
    const matches = (chat: PipelineAgentChatAddress | undefined): boolean =>
      chat?.projectId === projectId &&
      (ids === undefined || ids.has(chat.chatId)) &&
      isSavedWorktreeReference(projectId, worktreeId, chat.worktreeId);

    let readWorkflowMetadata:
      | ReturnType<typeof userPipelineLocalMetadataSnapshot>
      | undefined;
    // What a source-less schedule tied to a project runs, read where its
    // fire looks (only for the few records whose answer matters).
    const readRuns = async (
      activity: ScheduledActivity,
    ): Promise<'project' | 'stored' | 'unknown'> => {
      const found = await this.sourcelessScheduleRuns(activity, {
        persistRemovalCleanup: false,
      });
      if (found !== 'unknown') return found;
      // A new code worktree's checkout doesn't exist yet, but a stored
      // workflow's UUID with no project filename can't name a project
      // workflow there, as `readWorkflowTarget` reads it.
      const { action } = activity;
      const target =
        action.type === 'worktree_pipeline'
          ? resolveAutomationPipelineTarget(action)
          : undefined;
      return action.type === 'worktree_pipeline' &&
        target?.kind === 'new_worktree' &&
        action.pipelineSource === undefined &&
        action.projectPipelineFilename === undefined &&
        isUuid(action.pipelineId) &&
        pipelineStore.readStoredPipelineRevision(action.pipelineId)?.source ===
          'user'
        ? 'stored'
        : 'unknown';
    };
    // Each record's answer, read once however many checks ask.
    const runsCache = new Map<
      string,
      Promise<'project' | 'stored' | 'unknown'>
    >();
    const runs = (
      activity: ScheduledActivity,
    ): Promise<'project' | 'stored' | 'unknown'> => {
      const cached = runsCache.get(activity.id);
      if (cached !== undefined) return cached;
      const answer = readRuns(activity);
      runsCache.set(activity.id, answer);
      return answer;
    };
    const candidates: ScheduledActivity[] = [];
    // Copies taken before any await: a change queued after the wait above
    // may run during the awaits below and must not shift or rewrite the
    // records this loop reads (a disable whose save then rolls back).
    const activities = file.activities.map(cloneActivity);
    const messageIds = new Set<string>();
    // Workflow schedules set to run in the task being removed.
    const destinationIds = new Set<string>();
    // The called workflow whose author a matched run takes, by schedule.
    const calledBy = new Map<string, string>();
    for (const activity of activities) {
      if (!activity.enabled || !firesLocally(activity)) continue;
      // A scheduled message sent from the chat (its saved sender) or into
      // it: archiving the chat leaves it nowhere to send, or a sender that
      // delivery may refuse (`resolveAcceptedSender`). An automatic
      // usage-limit resume is moot once its chat is gone.
      const sentFrom = scheduledSendSenderChat(activity);
      // The workflow the fire runs decides: a project workflow it finds
      // in place of the stored one is the only one read.
      const sourcelessFire =
        activity.action.type === 'worktree_pipeline' &&
        activity.action.pipelineSource === undefined
          ? await runs(activity)
          : undefined;
      const declaredProject =
        activity.action.type === 'worktree_pipeline' &&
        (activity.action.pipelineSource === 'project' ||
          sourcelessFire === 'project');
      // Where its fire looks can't be read yet (a new worktree): a project
      // workflow found in the project folder is taken to be what it runs.
      const project =
        declaredProject || sourcelessFire === 'unknown'
          ? await this.scheduleProjectPipeline(activity)
          : undefined;
      const runsProject = declaredProject || project !== undefined;
      const workflowPrompt =
        activity.action.type === 'worktree_pipeline' && !runsProject
          ? this.workflowPrompt(activity)
          : undefined;
      const prompt =
        workflowPrompt === undefined
          ? activity.action
          : 'chat' in workflowPrompt
            ? workflowPrompt.chat
            : undefined;
      const stepFound =
        workflowPrompt !== undefined && 'inputs' in workflowPrompt
          ? workflowPrompt.inputs
          : [];
      const stepTargets = stepFound.filter((target) => !target.base);
      const stepBases = stepFound.filter((target) => target.base);
      const sentTo = [
        ...(prompt?.type === 'worktree_session_prompt' &&
        prompt.purpose !== 'usage_limit_resume'
          ? [
              {
                projectId: prompt.workspaceId,
                worktreeId: prompt.worktreeId,
                chatId: prompt.chatId,
              },
            ]
          : []),
        ...stepTargets.flatMap((target) =>
          target.chatId === undefined
            ? []
            : [{ ...target, chatId: target.chatId }],
        ),
      ];
      // A prompt that opens a new chat in an existing task or Work Entry
      // needs the task, not any one chat: only removing the whole task
      // breaks it. Its destination is resolved as its run resolves it.
      const promptTask =
        prompt?.type === 'standalone_prompt' ||
        prompt?.type === 'worktree_prompt' ||
        prompt?.type === 'app_advisor_prompt'
          ? targetForActivity({ ...activity, action: prompt })
          : undefined;
      const inTask = (
        target: { projectId?: string; worktreeId?: string } | undefined,
      ): boolean =>
        chatIds === undefined &&
        target?.projectId === projectId &&
        target.worktreeId !== undefined &&
        isSavedWorktreeReference(projectId, worktreeId, target.worktreeId);
      // A new worktree built from the task's checkout needs the task too.
      const buildsFromTask =
        stepBases.some(inTask) ||
        (prompt?.type === 'worktree_prompt' &&
          prompt.existingWorktreeId === undefined &&
          inTask(
            prompt.baseWorktreeId === undefined
              ? undefined
              : {
                  projectId: prompt.workspaceId,
                  worktreeId: prompt.baseWorktreeId,
                },
          ));
      if (buildsFromTask) {
        destinationIds.add(activity.id);
        candidates.push(activity);
        continue;
      }
      const sentIntoTask =
        inTask(
          promptTask && {
            projectId: promptTask.workspaceId,
            ...(promptTask.worktreeId === undefined
              ? {}
              : { worktreeId: promptTask.worktreeId }),
          },
        ) || stepTargets.some(inTask);
      if (
        (sentFrom !== undefined && matches(sentFrom)) ||
        sentTo.some(matches) ||
        sentIntoTask
      ) {
        messageIds.add(activity.id);
        candidates.push(activity);
        continue;
      }
      if (activity.action.type !== 'worktree_pipeline') continue;
      // A workflow schedule set to run in the task: removing the whole task
      // leaves its runs nowhere to run, whoever wrote it.
      const runTarget = targetForActivity(activity);
      if (
        inTask(
          runTarget && {
            projectId: runTarget.workspaceId,
            ...(runTarget.worktreeId === undefined
              ? {}
              : { worktreeId: runTarget.worktreeId }),
          },
        )
      ) {
        destinationIds.add(activity.id);
        candidates.push(activity);
        continue;
      }
      // A project workflow the fire runs instead of a stored one: its own
      // steps say where it sends and what it builds from.
      if (project !== undefined) {
        const found = stepDestinations(
          project,
          pipelineRunInputs(project, activity.action.inputs ?? {}),
        );
        if (
          found.some(
            (target) =>
              !target.base &&
              target.chatId !== undefined &&
              matches({ ...target, chatId: target.chatId }),
          ) ||
          found.some((target) => !target.base && inTask(target))
        ) {
          messageIds.add(activity.id);
          candidates.push(activity);
          continue;
        }
        if (found.some((target) => target.base && inTask(target))) {
          destinationIds.add(activity.id);
          candidates.push(activity);
          continue;
        }
      }
      if (activity.agentAuthor) {
        const origin = scheduleRunAgentAuthor(activity);
        const takenOver = schedulePersonTakeoverHolds(activity);
        // A person's takeover keeps the run off this chat only while it
        // still holds against the stored content, as the scheduler checks,
        // and only when the fire runs that stored workflow: a project
        // workflow of the same id keeps the agent's origin.
        if (
          matches(activity.agentAuthor.chat) &&
          (origin !== undefined ||
            !takenOver ||
            (await runs(activity)) !== 'stored')
        ) {
          candidates.push(activity);
          continue;
        }
        // Only a takeover of the stored workflow leaves the run without the
        // agent's origin; then, as for a schedule with no author, its
        // workflow's author or the first one down its child workflows
        // decides.
        if (
          origin !== undefined ||
          !takenOver ||
          (await runs(activity)) === 'project'
        )
          continue;
      }
      if (activity.action.pipelineSource === 'project') {
        // A project workflow keeps a schedule author's origin; without one,
        // the stored workflows it calls decide.
        if (activity.agentAuthor) continue;
        readWorkflowMetadata ??= userPipelineLocalMetadataSnapshot();
        const projectChild =
          project === undefined
            ? undefined
            : calledWorkflowAuthoredBy(
                calledUserPipelineIdsIn(project, activity.action.pipelineId),
                activity.action.pipelineId,
                readWorkflowMetadata,
                matches,
              );
        if (projectChild === undefined) continue;
        calledBy.set(activity.id, projectChild);
        candidates.push(activity);
        continue;
      }
      if (
        activity.action.pipelineSource !== undefined &&
        activity.action.pipelineSource !== 'user'
      )
        continue;
      // A run without an origin takes its stored user workflow's author,
      // or the first author down its child workflows, unless its fire finds
      // a project workflow of that id first; then that workflow's own stored
      // children decide. When where it looks can't be read, it is listed
      // anyway: a spare warning costs less than a missed one.
      readWorkflowMetadata ??= userPipelineLocalMetadataSnapshot();
      const { pipelineId } = activity.action;
      const author = readWorkflowMetadata(pipelineId).agentAuthor;
      const viaChild =
        author === undefined
          ? calledWorkflowAuthoredBy(
              calledUserPipelineIds(pipelineId),
              pipelineId,
              readWorkflowMetadata,
              matches,
            )
          : undefined;
      const storedMatch =
        author === undefined ? viaChild !== undefined : matches(author.chat);
      const fire =
        storedMatch || activity.action.pipelineSource === undefined
          ? await runs(activity)
          : 'stored';
      // A project workflow found where the fire looks is what it runs, even
      // when the read couldn't say so for sure (a new worktree).
      if (fire === 'project' || project !== undefined) {
        if (activity.agentAuthor) continue;
        const projectChild =
          project === undefined
            ? undefined
            : calledWorkflowAuthoredBy(
                calledUserPipelineIdsIn(project, pipelineId),
                pipelineId,
                readWorkflowMetadata,
                matches,
              );
        if (projectChild === undefined) continue;
        calledBy.set(activity.id, projectChild);
        candidates.push(activity);
        continue;
      }
      if (!storedMatch) continue;
      if (viaChild !== undefined) calledBy.set(activity.id, viaChild);
      candidates.push(activity);
    }
    if (candidates.length === 0) return [];
    // Each schedule is checked in its own owner context below, so only the
    // account may not change during the read, not the selected context.
    const account = resourceContextEnabled()
      ? await resourceAccountSnapshot()
      : undefined;
    const result: ArchiveScheduleImpact[] = [];
    for (const activity of candidates) {
      // Each schedule is checked in the context it runs in, as its fire is,
      // not the one this computer has selected: a chat's Personal schedule
      // still warns while an organization is selected. An explicit context
      // takes the read-only check, so the read records no install receipt.
      const serializedContext = activity.executionContext ?? 'personal';
      const ownerContext = parseWorkspaceContext(serializedContext);
      if (!ownerContext) continue;
      try {
        await assertAutomationContext(activity, ownerContext);
      } catch {
        continue;
      }
      // Only a workflow whose Trigger tab lists this schedule: Open workflow
      // lands there, and any other schedule opens through its own route.
      const userWorkflowId = scheduledUserPipelineId(activity);
      // A linked workflow's own name and id only when its read check passes,
      // as `pipelines:get` applies it; a refused one is named by its
      // schedule alone. Without a link, the schedule's recorded name stands.
      let workflowRefused = false;
      if (userWorkflowId !== undefined) {
        try {
          await assertStoredPipelineContext(
            userWorkflowId,
            undefined,
            serializedContext,
          );
        } catch {
          workflowRefused = true;
        }
      }
      const linked =
        userWorkflowId !== undefined && !workflowRefused
          ? userWorkflowId
          : undefined;
      const workflow =
        linked === undefined
          ? undefined
          : pipelineStore.getStoredPipelineBySource('user', linked).data;
      const kind: ArchiveScheduleImpact['kind'] = messageIds.has(activity.id)
        ? 'message'
        : destinationIds.has(activity.id)
          ? 'destination'
          : undefined;
      // The called workflow the dependency comes from, named only when its
      // read check passes too: duplicating it, not the schedule's workflow,
      // is the way out.
      const calledId = calledBy.get(activity.id);
      let calledWorkflow: ArchiveScheduleImpact['calledWorkflow'];
      if (calledId !== undefined) {
        try {
          await assertStoredPipelineContext(
            calledId,
            undefined,
            serializedContext,
          );
          const called = pipelineStore.getStoredPipelineBySource(
            'user',
            calledId,
          ).data;
          calledWorkflow = {
            id: calledId,
            name: called?.info.name ?? calledId,
          };
        } catch {
          calledWorkflow = undefined;
        }
      }
      result.push({
        scheduleId: activity.id,
        scheduleName: activity.name,
        workflowName: workflowRefused
          ? activity.name
          : (workflow?.info.name ??
            (activity.action.type === 'worktree_pipeline'
              ? activity.action.pipelineName
              : undefined) ??
            activity.name),
        ...(linked === undefined ? {} : { userWorkflowId: linked }),
        ...(kind === undefined ? {} : { kind }),
        ...(calledWorkflow === undefined ? {} : { calledWorkflow }),
        executionContext: serializedContext,
      });
    }
    if (account !== undefined) await assertResourceAccountSnapshot(account);
    return result;
  }

  async list(): Promise<AutomationsListResponse> {
    // CAN-6183: a read of the cloud stubs' records that finds a change
    // republishes the list.
    this.inBackground(this.refreshCloudRecords());
    const file = await this.ensureFile();
    return contextSnapshot(file);
  }

  async withWorkflowTargets(
    snapshot: AutomationsListResponse,
    callerContext: string | undefined,
  ): Promise<AutomationsListResponse> {
    const activities: AutomationsListResponse['activities'] = [];
    // Avoid opening many project checkouts at once.
    for (const activity of snapshot.activities) {
      const target = await this.readWorkflowTarget(activity, callerContext);
      activities.push(
        target === undefined ? activity : { ...activity, target },
      );
    }
    return { ...snapshot, activities };
  }

  /**
   * CAN-8174: whether an enabled schedule counts toward `botId`'s limit:
   * the Bot made it (the `createdBy` maker rule) or it targets the Bot (the
   * workflow target rule, read as the schedule's own owner, so the answer
   * is the same for every caller).
   */
  private async countsTowardBot(
    activity: ScheduledActivity,
    botId: string,
  ): Promise<boolean> {
    if (!activity.enabled) return false;
    return this.belongsToBot(activity, botId);
  }

  /** The CAN-8174 rule above, whether or not the schedule is on. */
  private async belongsToBot(
    activity: ScheduledActivity,
    botId: string,
  ): Promise<boolean> {
    const maker = workflowProvenanceMaker(activity.workflowProvenance);
    if (maker?.kind === 'bot' && maker.botId === botId) return true;
    return workflowTargetsBot(
      await this.readWorkflowTarget(activity, activity.executionContext),
      botId,
    );
  }

  /** The Bots an enabled schedule counts toward. */
  private async countedBots(activity: ScheduledActivity): Promise<string[]> {
    if (!activity.enabled) return [];
    const bots = new Set<string>();
    const maker = workflowProvenanceMaker(activity.workflowProvenance);
    if (maker?.kind === 'bot') bots.add(maker.botId);
    const target = await this.readWorkflowTarget(
      activity,
      activity.executionContext,
    );
    if (target?.kind === 'bot') bots.add(target.botId);
    return [...bots];
  }

  /**
   * CAN-8174: the refusal when `next`, stored in place of `previous` (none
   * for a create), would give a Bot one more counted schedule while it
   * already has {@link BOT_SCHEDULE_LIMIT}. Runs inside the mutation queue
   * over the stored records, so the count is every owner's and context's,
   * and the write it guards is the next one. Only Bots that exist now are
   * limited, so the refusal tells nothing about a removed one. Nothing is
   * refused while Bots is off, and nothing stored is changed.
   */
  private async botScheduleLimitRefusal(
    activities: readonly ScheduledActivity[],
    next: ScheduledActivity,
    previous: ScheduledActivity | undefined,
  ): Promise<string | undefined> {
    if (!isBotsExperimentEnabled()) return undefined;
    const gained = new Set(await this.countedBots(next));
    if (previous)
      for (const botId of await this.countedBots(previous))
        gained.delete(botId);
    if (gained.size === 0) return undefined;
    const { readVisibleBots } = await import('../bots/visibility');
    const existing = new Set([
      APP_ADVISOR_BOT_ID,
      ...(await readVisibleBots()).map((bot) => bot.botId),
    ]);
    for (const botId of gained) {
      if (!existing.has(botId)) continue;
      let counted = 0;
      for (const activity of activities) {
        if (activity.id === next.id) continue;
        if (!(await this.countsTowardBot(activity, botId))) continue;
        counted += 1;
        if (counted >= BOT_SCHEDULE_LIMIT)
          return BOT_SCHEDULE_LIMIT_ERROR.message;
      }
    }
    return undefined;
  }

  /**
   * CAN-9550: the workflow target read Share uses. The stored text comes from
   * the same read that authorized it, and only when that read named a Bot;
   * no other caller of the target read sees the text.
   */
  async readShareWorkflow(
    activity: ScheduledActivity,
    callerContext: string | undefined,
  ): Promise<{ target?: WorkflowTarget; storedText?: string }> {
    let storedText: string | undefined;
    const target = await this.readWorkflowTarget(
      activity,
      callerContext,
      (text) => {
        storedText = text;
      },
    );
    if (target === undefined) return {};
    return target.kind === 'bot' && storedText !== undefined
      ? { target, storedText }
      : { target };
  }

  private async readWorkflowTarget(
    activity: ScheduledActivity,
    callerContext: string | undefined,
    /** The stored definition's text, when the read used one. */
    onStoredText?: (text: string) => void,
  ): Promise<WorkflowTarget | undefined> {
    // A cloud schedule may run a pinned snapshot of the local definition.
    if (!firesLocally(activity)) return undefined;
    // Read the checkout a run reads: saved references resolve to current IDs.
    const action = automationActionWithCurrentWorktreeReferences(
      activity.action,
    );
    if (action.type === 'standalone_prompt')
      return nativeAutomationTarget({
        ...action,
        chatProjectId: resolveCoworkWorkspaceId(action.chatProjectId),
      });
    if (action.type !== 'worktree_pipeline')
      return nativeAutomationTarget(action);
    // Live definitions can change outside the local schedule. Listing should
    // neither fetch nor install a revision as a side effect.
    if (
      action.pipelineSource === 'shared' ||
      action.pipelineSource === 'curated'
    )
      return undefined;

    const target = resolveAutomationPipelineTarget(action);
    if (!target) return undefined;
    const destination =
      target.kind === 'global'
        ? { scope: 'global' as const }
        : { projectId: target.workspaceId };

    try {
      const checkContext = backgroundExecutionContextEnabled();
      const executionContext = activity.executionContext ?? 'personal';
      const readContext = callerContext ?? 'personal';
      if (target.kind === 'global') {
        const owner = await globalAutomationOwner(executionContext);
        if ('error' in owner || (checkContext && owner.context !== readContext))
          return undefined;
      }
      // CAN-10644: a Bot's home is no sidebar project; its schedule lists
      // with the Bot.
      const botHome =
        target.kind !== 'global' && botHomeScheduleBotId(action) !== null;
      const workspace =
        target.kind === 'global' || botHome
          ? undefined
          : (
              await readAllSidebarItems({ persistRemovalCleanup: false })
            ).items.find((item) => item.id === target.workspaceId);
      if (target.kind !== 'global' && !botHome && !workspace) return undefined;
      // A row the Bot-home rules refuse never runs: it isn't the Bot's.
      if (botHome && botHomeScheduleRefusal({ ...activity, action }) !== null)
        return undefined;
      if (workspace && target.kind !== 'global')
        await this.assertPipelineDestinationExists(workspace, target);
      const mayReadProject =
        action.pipelineSource === undefined ||
        action.pipelineSource === 'project';
      const cwd = mayReadProject
        ? await this.workflowTargetCwd(action, target, workspace)
        : undefined;
      // A fresh checkout is not available yet. A stored UUID without a
      // filename cannot match a project workflow in that checkout.
      if (
        mayReadProject &&
        cwd === undefined &&
        !(
          target.kind === 'new_worktree' &&
          workspace?.type !== 'cowork' &&
          action.pipelineSource === undefined &&
          action.projectPipelineFilename === undefined &&
          isUuid(action.pipelineId)
        )
      )
        return undefined;

      let pipeline: Pipeline | undefined;
      let definition: ReturnType<typeof automationDefinitionResource> = {
        owner: { shareScope: 'private' },
      };
      if (mayReadProject && cwd) {
        const project = await readProjectPipelineWithinBounds(
          cwd,
          UNATTENDED_PROJECT_DISCOVERY_LIMITS,
          (info) => namesProjectPipeline(action, info),
        );
        if (project.truncated || project.ambiguous) return undefined;
        pipeline = project.pipeline;
        if (pipeline) {
          // Dispatch skips a document with conflicting step selectors. Keep
          // the target unknown without guessing a fallback or expanding jobs.
          if (
            Object.values(pipeline.jobs).some((job) =>
              job.steps.some((step) => step?.run && step.uses),
            )
          )
            return undefined;
          if (scheduleRunEvent(getTriggerTypes(pipeline.on)) !== 'dispatch')
            return undefined;
        }
      }
      if (!pipeline) {
        if (action.pipelineSource === 'project') return undefined;
        // A metadata read must not normalize legacy stored definitions either.
        const stored = readStoredPipelineDocument(
          action.pipelineId,
          action.pipelineSource,
        );
        if (stored.kind !== 'found') return undefined;
        if (
          stored.source === 'user' &&
          (target.kind === 'global' || checkContext)
        ) {
          const owner = readUserPipelineLocalRunOwner(stored.entry.id);
          if (
            (target.kind === 'global' && owner !== executionContext) ||
            (checkContext && owner !== undefined && owner !== readContext)
          )
            return undefined;
        }
        if (checkContext && stored.source === 'user') {
          definition = await readStoredPipelineContext(
            stored.entry.id,
            readContext,
          );
        } else if (stored.source === 'bundled') {
          definition = { owner: { type: 'system' } };
        }
        pipeline = parsePipelineText(stored.rawContent);
        onStoredText?.(stored.rawContent);
      }
      const trigger = scheduleRunEvent(getTriggerTypes(pipeline.on));
      if (trigger === 'unsupported') return undefined;
      if (checkContext) {
        const installOwner =
          await this.backgroundInheritedInstallOwner(activity);
        const resources = [
          automationDefinitionResource(activity),
          ...(installOwner ? [automationDefinitionResource(installOwner)] : []),
          definition,
        ];
        if (
          !(await authorizeBackgroundRead(readContext, resources, destination))
            .allow
        )
          return undefined;
        if (
          executionContext !== readContext &&
          !(
            await authorizeBackgroundRead(
              executionContext,
              resources,
              destination,
            )
          ).allow
        )
          return undefined;
      }

      const derived = deriveWorkflowTarget(pipeline, {
        trigger,
        resolvedInputs: resolvePipelineInputs(
          normalizePipelineInputs(getTriggerInputDefs(pipeline.on, trigger)),
          action.inputs,
        ),
        ...(target.kind === 'global' ? {} : { projectId: target.workspaceId }),
      });
      // A run in a Bot's home is that Bot's, agent step or not.
      return botHome && derived.kind === 'none'
        ? projectWorkflowTarget(target.workspaceId)
        : derived;
    } catch {
      // The schedule remains visible if its workflow is missing or inaccessible.
      return undefined;
    }
  }

  private async workflowTargetCwd(
    action: PipelineAutomationAction,
    target: ResolvedAutomationPipelineTarget,
    workspace: SidebarItem | undefined,
  ): Promise<string | undefined> {
    if (target.kind === 'global') return '';
    if (!workspace) return undefined;
    if (workspace.type !== 'cowork' && target.kind === 'new_worktree')
      return undefined;
    if (workspace.type !== 'cowork' && target.kind === 'task') {
      const { repoId } = action;
      validateOptionalRepoId(repoId, 'repoId');
      if (
        repoId !== undefined &&
        repoId !== WORKSPACE_ROOT_REPO_ID &&
        (workspace.type !== 'multi-repo' ||
          !workspace.repos.some((repo) => repo.id === repoId))
      ) {
        throw new Error('The workflow repository is outside the workspace.');
      }
      return resolveContainedRealPath(
        getWorkspaceWorktreesRootDir(workspace.id),
        this.resolveWorktreeCwd(workspace.id, target.taskId, repoId),
      );
    }
    const root = projectRootPipelineCwd(workspace, action.repoId);
    return 'sourceRepoPath' in root ? root.sourceRepoPath : root.cwd;
  }

  /** Undefined when the automations file cannot be read: the count is unknown. */
  async getScheduledMessagesIndex(
    now?: Date,
  ): Promise<
    ReadonlyMap<string, RemoteControlChatScheduledMessages> | undefined
  > {
    let file: AutomationsFile;
    try {
      file = await this.ensureFile();
    } catch {
      return undefined;
    }
    const after = now ?? new Date();
    const index = new Map<string, RemoteControlChatScheduledMessages>();
    for (const activity of file.activities) {
      if (
        !activity.enabled ||
        activity.schedule.kind !== 'one_time' ||
        activity.action.type !== 'worktree_session_prompt' ||
        activity.action.purpose !== 'scheduled_send'
      ) {
        continue;
      }
      if (hasRunForOccurrence(file, activity.id, activity.schedule.runAt)) {
        continue;
      }
      const nextRun = getNextAutomationTriggerRun(activity.schedule, after);
      const overdueRunAt =
        !nextRun && Date.parse(activity.schedule.runAt) <= after.getTime()
          ? activity.schedule.runAt
          : undefined;
      const nextAt = nextRun?.toISOString() ?? overdueRunAt;
      if (nextAt === undefined) continue;
      const identity = {
        workspaceId: activity.action.workspaceId,
        worktreeId: activity.action.worktreeId,
        chatId: activity.action.chatId,
      };
      const key = scheduledMessageChatKey(identity);
      const nextAtTime = Date.parse(nextAt);
      const existing = index.get(key);
      const existingTime = existing?.nextAt
        ? Date.parse(existing.nextAt)
        : Number.NaN;
      index.set(
        key,
        existing
          ? {
              count: existing.count + 1,
              nextAt:
                Number.isFinite(existingTime) && existingTime < nextAtTime
                  ? existing.nextAt
                  : nextAt,
            }
          : { count: 1, nextAt },
      );
    }
    return index;
  }

  /**
   * Every stored activity, whatever context is selected: main's ownership
   * facts (CAN-5782) count schedules in every context. Never shown as is.
   */
  async allActivities(): Promise<ScheduledActivity[]> {
    const file = await this.ensureFile();
    return file.activities.map(cloneActivity);
  }

  /** Verify committed state before and after a hosted read without holding the write queue. */
  async verifyCommittedActivities(
    verify: (activities: readonly ScheduledActivity[]) => boolean,
    verifyHosted: () => Promise<boolean>,
  ): Promise<boolean> {
    const snapshot: { activities: readonly ScheduledActivity[] } = {
      activities: [],
    };
    try {
      const local = await this.enqueueMutation(async () => {
        const file = await this.ensureFile();
        if (!verify(file.activities)) return false;
        snapshot.activities = file.activities.map(cloneStoredActivity);
        this.committedActivityReaders.add(snapshot);
        return true;
      });
      return local && (await verifyHosted()) && verify(snapshot.activities);
    } finally {
      this.committedActivityReaders.delete(snapshot);
    }
  }

  /**
   * {@link allActivities} without waiting, or `undefined` before the file is
   * first read.
   */
  loadedActivities(): ScheduledActivity[] | undefined {
    return this.file?.activities.map(cloneActivity);
  }

  /**
   * The windows' list and its push only: who added each schedule, read from
   * the loaded records' history (CAN-7409), and what the Bot mode gate will
   * meet when it runs (CAN-10162 R5).
   */
  withAddedBy(snapshot: AutomationsListResponse): AutomationsListResponse {
    const stored = this.file?.activities ?? [];
    return withBotModeRunFacts(withScheduleAddedBy(snapshot, stored), stored);
  }

  /** Read activity visibility using a trusted caller's owner context. */
  async listForContext(
    context: WorkspaceContext,
  ): Promise<AutomationsListResponse> {
    const file = await this.ensureFile();
    return contextSnapshotForContext(file, context);
  }

  /**
   * CAN-8143: which of these records `list()`, or `listForContext()` with
   * `context`, would keep, by the same context check. For removed
   * schedules' stand-ins, which are never stored.
   */
  async listRecordsForContext(
    activities: readonly ScheduledActivity[],
    context: WorkspaceContext | undefined,
  ): Promise<AutomationsListResponse> {
    const records = { activities: [...activities], recentRuns: [] };
    return context
      ? contextSnapshotForContext(records, context)
      : contextSnapshot(records);
  }

  /**
   * Rebind activities whose destination is a workspace that changed owner
   * (CAN-3543): those bound to the previous owner, or never bound, follow the
   * workspace. Activities bound anywhere else keep their binding.
   */
  async rebindWorkspaceExecutionContexts(input: {
    workspaceId: string;
    previousContext: string;
    nextContext: string;
  }): Promise<string[]> {
    return this.enqueueMutation(async (): Promise<string[]> => {
      const current = await this.ensureFile();
      const file: AutomationsFile = {
        ...current,
        activities: current.activities.map(cloneStoredActivity),
      };
      const rebound: string[] = [];
      for (const activity of file.activities) {
        const destination = automationActionDestination(activity.action);
        if (
          !destination ||
          backgroundDestinationWorkspaceId(destination) !== input.workspaceId
        )
          continue;
        if (
          activity.executionContext !== undefined &&
          activity.executionContext !== input.previousContext
        )
          continue;
        activity.executionContext = input.nextContext;
        activity.updatedAt = nextActivityUpdateTime(activity.updatedAt);
        // CAN-5727: the previous owner's refusals no longer hold it.
        endCreditsHold(activity, file.recentRuns);
        rebound.push(activity.id);
      }
      if (rebound.length > 0) {
        await this.writeFile(file);
        this.file = file;
        await this.republish();
      }
      return rebound;
    });
  }

  /**
   * CAN-6065: both reads and runs require the inherited install's provenance.
   * Another schedule of an installed workflow must not bypass a revoked share.
   */
  private async backgroundInheritedInstallOwner(
    activity: ScheduledActivity,
  ): Promise<ScheduledActivity | undefined> {
    return inheritedInstallOwner(
      (await this.ensureFile()).activities,
      activity,
    );
  }

  /**
   * The resource graph and destination a background run of `activity`
   * authorizes: the definition, its plugins, model and inherited selections,
   * and its pipeline. Turning an automation on checks the same graph.
   */
  private async backgroundAuthorizationInput(
    activity: ScheduledActivity,
  ): Promise<{
    resources: ReturnType<typeof pipelineContextResources>;
    destination:
      | { scope: 'global' }
      | { projectId: string; worktreeId?: string };
    /**
     * The shared pipeline could not be read, so `resources` is incomplete
     * and must not be authorized. `decision` is the read's verdict, when the
     * failure carries one.
     */
    sharedPipelineReadFailure?: {
      error: unknown;
      decision: Extract<ResourceContextDecision, { allow: false }> | null;
    };
  }> {
    const action = automationActionWithCurrentWorktreeReferences(
      activity.action,
    );
    const resources: ReturnType<typeof pipelineContextResources> = [
      automationDefinitionResource(activity),
      {
        owner: undefined,
        requiresHostAuthorization: true,
        capabilities: {
          ...('plugins' in action ? { plugins: action.plugins } : {}),
          ...('pluginSelections' in action
            ? { selections: action.pluginSelections }
            : {}),
          ...('model' in action ? { model: action.model } : {}),
        },
      },
    ];
    const installOwner = await this.backgroundInheritedInstallOwner(activity);
    if (installOwner !== undefined)
      resources.push(automationDefinitionResource(installOwner));
    let sharedPipelineReadFailure:
      | {
          error: unknown;
          decision: Extract<ResourceContextDecision, { allow: false }> | null;
        }
      | undefined;
    let inheritedPlugins: ChatTabPluginSelections | undefined;
    if (action.type === 'app_advisor_prompt')
      inheritedPlugins = defaultPluginSelections(
        (await readPreferencesFile()).appAdvisorPluginSelections,
      );
    else if (action.type === 'standalone_prompt')
      inheritedPlugins = await resolveProjectDefaultPluginSelections(
        action.chatProjectId,
      );
    else if (action.type === 'worktree_prompt')
      inheritedPlugins = await resolveProjectDefaultPluginSelections(
        action.workspaceId,
      );
    else if (action.type === 'worktree_session_prompt') {
      // CAN-10128: a daemon-served chat's plugins are not main's to read, so
      // the run is never authorized without them: every answer refuses.
      const { routeTaskChatSettingsRead, TaskChatSettingsUnservedError } =
        await import('../project-discovery/runtime-state');
      const route = await routeTaskChatSettingsRead(
        action.workspaceId,
        action.worktreeId,
        action.chatId,
      );
      if (route.kind === 'missing')
        throw new Error(SESSION_CHAT_UNAVAILABLE_MESSAGE);
      if (route.kind === 'read_only')
        throw new Error(SESSION_CHAT_ARCHIVED_MESSAGE);
      if (route.kind === 'settings_unserved')
        throw new TaskChatSettingsUnservedError();
      const tab = (
        await readChatTabsFile(action.workspaceId, action.worktreeId)
      ).tabs.find((candidate) => candidate.id === action.chatId);
      if (tab)
        inheritedPlugins = await resolveBackgroundChatPluginSelections(
          tab.pluginSelections,
          {
            projectId: action.workspaceId,
            worktreeId: action.worktreeId,
            chatId: action.chatId,
            accountResolution: 'unattended',
          },
        );
    }
    if (inheritedPlugins && hasAnySelections(inheritedPlugins))
      resources.push({
        owner: undefined,
        requiresHostAuthorization: true,
        capabilities: { selections: inheritedPlugins },
      });
    if (action.type === 'worktree_pipeline') {
      const storedSource =
        action.pipelineSource === 'bundled' ||
        action.pipelineSource === 'user' ||
        action.pipelineSource === 'curated'
          ? action.pipelineSource
          : undefined;
      let stored =
        storedSource === 'bundled' || storedSource === 'user'
          ? pipelineStore.getStoredPipelineBySource(
              storedSource,
              action.pipelineId,
            )
          : undefined;
      if (storedSource === 'curated') {
        const { getManagedCuratedPipeline } =
          await import('../pipelines/curated-pipeline-catalog');
        stored = {
          success: true,
          data: await getManagedCuratedPipeline(action.pipelineId),
        };
      }
      if (storedSource && stored?.success && stored.data)
        resources.push(
          ...pipelineContextResources(
            stored.data.content,
            stored.data.info.owner ??
              (stored.data.info.source === 'bundled' ||
              stored.data.info.source === 'curated'
                ? { type: 'system' }
                : stored.data.info.source === 'user'
                  ? { shareScope: 'private' }
                  : undefined),
            {
              cwd: process.cwd(),
              pipelineId: stored.data.info.id,
              pipelinePreferenceLocator: {
                type: 'stored',
                source: storedSource,
                value: stored.data.info.id,
              },
              pluginCollectionPreferences: action.pluginCollectionPreferences,
              modelAliasPreferences: action.modelAliasPreferences,
            },
            stored.data.info.remoteId ?? stored.data.info.id,
            // Children need the actual execution cwd, available at the resolved dispatch gate.
          ).filter((resource) => !resource.childPipeline),
        );
      else if (action.pipelineSource === 'shared' && action.sharedPipeline) {
        try {
          const detail = await getSharedPipelineForExecutionContext(
            action.sharedPipeline.remoteId,
          );
          resources.push(
            ...pipelineContextResources(
              parsePipelineText(detail.rawPipeline),
              detail.owner ?? { shareScope: detail.shareScope },
              {
                cwd: process.cwd(),
                pipelinePreferenceLocator: {
                  type: 'shared',
                  value: `${action.sharedPipeline.serverId}:${action.sharedPipeline.remoteId}`,
                },
                ...pipelineExecutionPreferences(action),
              },
              detail.id,
            ).filter((resource) => !resource.childPipeline),
          );
        } catch (error) {
          sharedPipelineReadFailure = {
            error,
            decision: await sharedPipelineReadDecision(error),
          };
        }
      } else if (
        action.pipelineSource !== 'project' &&
        action.pipelineSource !== undefined
      )
        resources.push({ owner: undefined });
    }
    const executionState = await resumeExecutionState(action);
    if (action.type === 'pipeline_execution_resume')
      resources.push(
        ...persistedPipelineContextResources(
          executionState,
          pipelineStore.getStoredPipelineBySource,
        ),
      );
    const destination = isGlobalPipelineAutomationAction(action)
      ? { scope: 'global' as const }
      : automationRunDestination(action, executionState);
    return {
      resources,
      destination,
      ...(sharedPipelineReadFailure ? { sharedPipelineReadFailure } : {}),
    };
  }

  /**
   * `savedContext` is the binding of an automation that stays on and keeps
   * it; otherwise the check starts from the selected context, as turning it
   * on does.
   */
  /** The service's own Orchestrator windows, when it was given all of them. */
  private appAdvisorSurfaces(): AppAdvisorToolRuntimeSurfaces | undefined {
    const surfaces = this.surfaces;
    return surfaces?.getAppAdvisorWindow && surfaces.openAppAdvisorWindow
      ? {
          getMainWindow: surfaces.getMainWindow,
          getAppAdvisorWindow: surfaces.getAppAdvisorWindow,
          openAppAdvisorWindow: surfaces.openAppAdvisorWindow,
          ensureAppAdvisorWindow: surfaces.ensureAppAdvisorWindow,
        }
      : undefined;
  }

  /**
   * Why a converted automation's chat action couldn't be saved natively
   * (CAN-4551): the action's own validation and its target, checked as its
   * native save would be, before the owned pipeline is regenerated for it.
   */
  async nativeTargetRefusal(
    activity: ScheduledActivity,
  ): Promise<string | null> {
    return (
      validateAutomationActionForWrite(activity.action) ??
      this.targetCompatibilityRefusal(activity, activity.executionContext)
    );
  }

  /**
   * CAN-5782: a workflow schedule saves a global `worktree_pipeline`, whose
   * check reads only the pipeline and its owner. Where it runs is in its
   * inputs: checked here as the chat action they stand for would be, or, for
   * a pipeline that doesn't convert back, input by input, so a stale task or
   * chat is refused at Save instead of failing every run.
   */
  private async workflowScheduleDestinationRefusal(
    activity: ScheduledActivity,
  ): Promise<string | null> {
    const { action } = activity;
    const pipelineId = scheduledUserPipelineId(activity);
    if (action.type !== 'worktree_pipeline' || pipelineId === undefined)
      return null;
    const stored = pipelineStore.getStoredPipelineBySource('user', pipelineId);
    // A pipeline that can't be read fails its runs with its own error.
    if (!stored.success || !stored.data) return null;
    const inputs = action.inputs ?? {};
    const chat = ownedPipelineToChatAction(
      stored.data.content,
      inputs,
      isCoworkWorkspace,
      ownedChatPipelineState(action, pipelineId),
    );
    if (chat) return this.nativeTargetRefusal({ ...activity, action: chat });
    const projectId = inputs.project_id;
    if (!projectId) return null;
    // CAN-7285: a `project_id` the workflow reads only in `run` scripts is
    // text, such as a tracker key, not where it runs; any other use is
    // still checked.
    if (usesInputOnlyInRunScripts(stored.data.content, 'project_id'))
      return null;
    const { items } = await readAllSidebarItems();
    const workspace = items.find((item) => item.id === projectId);
    if (!workspace)
      return 'Choose an accessible project in the workflow editor.';
    const taskId = inputs.task_id;
    if (!taskId) return null;
    try {
      await this.assertPipelineDestinationExists(workspace, {
        kind: 'task',
        workspaceId: projectId,
        taskId,
      });
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
    const chatId = inputs.chat_id;
    if (!chatId || workspace.type === 'cowork') return null;
    // CAN-10128: route-following, so the daemon's chats count; unreadable
    // throws and is never a missing chat.
    const { readTaskTabs } = await import('../project-discovery/runtime-state');
    const tabs = await readTaskTabs(projectId, taskId);
    return tabs.some((tab) => tab.chatId === chatId)
      ? null
      : 'Choose an existing chat in the workflow editor.';
  }

  /**
   * An agent's schedule, and an agent's Run now, run only as `dispatch`, as
   * they did before CAN-5782.
   */
  private requiresDispatch(
    activityId: string | undefined,
    agentAuthored: boolean,
  ): boolean {
    return (
      agentAuthored ||
      (activityId !== undefined &&
        (this.agentRunActivities.get(activityId) ?? 0) > 0)
    );
  }

  /** The execute paths' trigger check, on the definition they start. */
  private assertRunnableTriggers(
    pipeline: Pipeline,
    activityId: string | undefined,
    identity: AutomationRunIdentity | undefined,
  ): void {
    const stop = scheduleTriggerStop(
      getTriggerTypes(pipeline.on),
      this.requiresDispatch(
        activityId,
        identity?.agentScheduled === true || identity?.webhook !== undefined,
      ),
    );
    if (stop !== undefined)
      throw new ScheduledWorkflowRefusal(scheduleTriggerStopMessage(stop));
  }

  /**
   * The trigger rules a schedule applies to the real definition it runs
   * (CAN-5782). It runs a definition that declares `dispatch` or `workflow`;
   * an agent's needs `dispatch`. One whose only trigger is `workflow` runs on
   * a schedule only from a saved copy a person approved: a live share or a
   * project file is refused, and a user pipeline needs the person's
   * approval when the schedule is created or enabled and at each timed fire.
   * A person's Run now runs what they see.
   */
  private async assertScheduleTriggers(
    activity: ScheduledActivity,
    action: PipelineAutomationAction,
    pipeline: Pipeline,
    mode: { readonly running: boolean; readonly timed: boolean },
  ): Promise<void> {
    const triggers = getTriggerTypes(pipeline.on);
    const event = scheduleRunEvent(triggers);
    // A run an agent started needs `dispatch`; a change to the record needs
    // it only when the record's author is an agent, so a person's edit isn't
    // held to an agent's Run now waiting on the same schedule.
    // CAN-8150: the schedule lists show the same rule's answer for a fire
    // (`scheduleTriggerStop`), so a skipped schedule never reads as running.
    const agentRule = mode.running
      ? this.requiresDispatch(activity.id, activity.agentAuthor !== undefined)
      : activity.agentAuthor !== undefined;
    const stop = scheduleTriggerStop(triggers, agentRule);
    if (stop !== undefined)
      throw new ScheduledWorkflowRefusal(scheduleTriggerStopMessage(stop));
    // CAN-7401: a schedule is never created, edited or turned on to run a
    // grouped Bot entry step in a custom Bot; its run would refuse it.
    if (
      !mode.running &&
      scheduleBotGroupConflict(
        pipeline,
        new Map(Object.entries(action.inputs ?? {})),
      ) !== undefined
    )
      throw new ScheduledWorkflowRefusal(SCHEDULE_BOT_GROUP_MESSAGE);
    if (event !== 'workflow') return;
    const source = action.pipelineSource;
    if (source === 'bundled') return;
    if (source === 'shared' || source === 'curated')
      throw new ScheduledWorkflowRefusal(SCHEDULE_LIVE_SHARE_WORKFLOW_MESSAGE);
    const stored =
      source === 'user' ||
      (source === undefined &&
        pipelineStore.getStoredPipelineBySource('user', action.pipelineId)
          .success);
    if (!stored)
      throw new ScheduledWorkflowRefusal(SCHEDULE_PROJECT_WORKFLOW_MESSAGE);
    // A person's Run now runs what they see.
    if (mode.running && !mode.timed) return;
    // One read under the guard: the inputs and the approval are checked
    // against the content stored now, so a person's save that commits
    // meanwhile is checked as stored, not as the copy loaded before it.
    // The package a run uses: the automation's own first, as the start
    // passes it, so a refusal comes before the If Command, not after it.
    const automationPackage = await this.automationPipelinePackage(activity);
    const current = await readApprovedStoredUserPipeline(
      action.pipelineId,
      automationPackage === undefined
        ? undefined
        : { digest: automationPackage.digest },
    );
    if (current === undefined)
      throw new ScheduledWorkflowRefusal(SCHEDULE_UNAPPROVED_WORKFLOW_MESSAGE);
    const currentEvent = scheduleRunEvent(getTriggerTypes(current.content.on));
    if (currentEvent === 'dispatch') return;
    if (currentEvent === 'unsupported')
      throw new ScheduledWorkflowRefusal(SCHEDULE_TRIGGER_REQUIRED_MESSAGE);
    // Its saved inputs meet the Workflow trigger's when the schedule is
    // created, edited or enabled, so a timed fire never fails on one.
    if (!mode.running) {
      // As the executor resolves them: model aliases normalized.
      const declared = executorInputDefs(current.content, 'workflow');
      const unknown = Object.keys(action.inputs ?? {}).find(
        (name) => declared[name] === undefined,
      );
      if (unknown !== undefined)
        throw new ScheduledWorkflowRefusal(
          `This schedule's input "${unknown}" isn't one the workflow's Workflow trigger declares. Remove it, or add it to the trigger.`,
        );
      // And the executor's own checks: required inputs and their types.
      try {
        resolvePipelineInputs(declared, action.inputs);
      } catch (error) {
        throw new ScheduledWorkflowRefusal(
          error instanceof Error
            ? error.message
            : "This schedule's inputs don't meet the workflow's Workflow trigger.",
        );
      }
    }
    // A paused schedule may wait for the approval, as a packaged install's
    // does before its package is attached; enabling it and each timed fire
    // need it.
    if (!mode.running && !activity.enabled) return;
    if (current.packageUnreadable)
      throw new ScheduledWorkflowRefusal(SCHEDULE_UNREADABLE_PACKAGE_MESSAGE);
    if (!current.approved)
      throw new ScheduledWorkflowRefusal(
        automationPackage === undefined
          ? SCHEDULE_UNAPPROVED_WORKFLOW_MESSAGE
          : SCHEDULE_AUTOMATION_PACKAGE_WORKFLOW_MESSAGE,
      );
  }

  /**
   * The package an automation's own install brought that its pipeline runs
   * with. CAN-7285: another schedule of an installed workflow page runs with
   * its owner's bundled package, as CAN-6065 runs it with the owner's
   * install.
   */
  private async automationPipelinePackage(
    activity: ScheduledActivity,
  ): Promise<
    Awaited<ReturnType<typeof resolveInstalledAutomationPipelinePackage>>
  > {
    const packageHolder = bundledPackageHolder(
      (await this.ensureFile()).activities,
      activity,
    );
    return packageHolder?.installedFrom?.bundledPipelineLocalId !== undefined
      ? resolveInstalledAutomationPipelinePackage(
          packageHolder.id,
          packageHolder.installedFrom.bundledPipelineLocalId,
          packageHolder.installedFrom.capabilityPackage,
        )
      : undefined;
  }

  private async targetCompatibilityRefusal(
    activity: ScheduledActivity,
    savedContext?: string,
  ): Promise<string | null> {
    try {
      await this.assertTargetCompatibility(activity, false, savedContext);
      return null;
    } catch (error) {
      const decision = await sharedPipelineReadDecision(error);
      if (decision) return backgroundExecutionDeniedMessage(decision.reason);
      return error instanceof SharedPipelinePinMismatchError
        ? 'Review the selected workflow before saving this schedule.'
        : error instanceof Error
          ? error.message
          : 'Edit this workflow and choose an accessible target.';
    }
  }

  private async assertTargetCompatibility(
    activity: ScheduledActivity,
    running = false,
    savedContext?: string,
    /** A timed fire (not a Run now): it needs a person's approval (CAN-5782). */
    timed = false,
  ): Promise<void> {
    const action = automationActionWithCurrentWorktreeReferences(
      activity.action,
    );
    // CAN-5782: a timed fire that comes due while a save of its workflow
    // holds the schedule guard waits for the save, so it reads the
    // committed definition, not the one the save is replacing.
    if (timed && action.type === 'worktree_pipeline')
      await withPipelineScheduleGuard(action.pipelineId, () =>
        Promise.resolve(),
      );
    if (action.type === 'pipeline_execution_resume') {
      const result = resolveLocalAutomationTargetRequirement(
        action,
        undefined,
        activity.targetRequirement,
      );
      if (result.status === 'error') throw new Error(result.error);
      return;
    }
    const pipelineTarget =
      action.type === 'worktree_pipeline'
        ? resolveAutomationPipelineTarget(action)
        : undefined;
    if (action.type === 'worktree_pipeline' && !pipelineTarget)
      throw new Error(
        validateAutomationAction(action) ??
          'Edit this schedule and choose where the workflow runs.',
      );
    if (
      action.type === 'worktree_pipeline' &&
      pipelineTarget?.kind === 'global'
    )
      return this.assertGlobalPipelineCompatibility(
        activity,
        action,
        running,
        timed,
      );
    let kind: unknown;
    let workspaceId: string | undefined;
    let pipelineCwd: string | undefined;
    if (
      action.type === 'app_advisor_prompt' ||
      (action.type === 'worktree_session_prompt' &&
        isBotProjectId(action.workspaceId))
    ) {
      kind = 'app_advisor';
    } else if (
      action.type === 'worktree_pipeline' &&
      botHomeScheduleBotId(action) !== null
    ) {
      // CAN-10644: the Bot's own schedule, in its home folder, which runs
      // like a Chat project's folder: directory-scoped, never a worktree.
      workspaceId = pipelineAutomationWorkspaceId(action);
      pipelineCwd = await botHomeScheduleCwd({ ...activity, action }, false);
      kind = 'cowork';
    } else {
      workspaceId =
        action.type === 'standalone_prompt'
          ? resolveCoworkWorkspaceId(action.chatProjectId)
          : action.type === 'worktree_session_prompt' &&
              action.workspaceId === STANDALONE_CHAT_PROJECT_ID
            ? resolveCoworkWorkspaceId(action.worktreeId)
            : action.type === 'worktree_pipeline'
              ? pipelineAutomationWorkspaceId(action)
              : action.workspaceId;
      const { items } = await readAllSidebarItems();
      const workspace = items.find((item) => item.id === workspaceId);
      if (
        !workspace &&
        (action.type === 'standalone_prompt' ||
          action.type === 'worktree_session_prompt')
      ) {
        let legacyTargetExists = false;
        try {
          const raw: unknown = JSON.parse(
            await readFile(getChatProjectsFilePath(), 'utf8'),
          );
          legacyTargetExists =
            isRecord(raw) &&
            raw.version === 1 &&
            Array.isArray(raw.projects) &&
            raw.projects.some(
              (project: unknown) =>
                isRecord(project) &&
                project.id === workspaceId &&
                typeof project.name === 'string' &&
                typeof project.createdAt === 'string',
            );
        } catch {
          // An unreadable legacy index is not evidence of a valid target.
        }
        if (!legacyTargetExists) {
          throw new Error(
            'Choose an accessible project in the workflow editor.',
          );
        }
        kind = 'cowork';
      } else if (!workspace)
        throw new Error('Choose an accessible project in the workflow editor.');
      else {
        kind = workspace.type;
        // Caller-provided project kinds are ignored. The owner is a workspace
        // binding, not ResourceOwner provenance, and an automation binds to its
        // target's owner (CAN-3598), so the selected context does not gate the
        // target here. Sidebar owners are already normalized, so a malformed
        // binding reads as Personal there; check the persisted read instead.
        // At run time resolveBackgroundWorkspaceTarget refuses it the same way.
        if (!running && resourceContextEnabled()) {
          const { readWorkspaceConfigDetailed } =
            await import('../lib/workspace-persistence');
          if ((await readWorkspaceConfigDetailed(workspace.id)).ownerMalformed)
            throw new ResourceContextUnavailableError('unknown-provenance');
        }
        // Only an explicit destination has anything more to check.
        if (
          pipelineTarget?.kind === 'task' ||
          (pipelineTarget?.kind === 'new_worktree' && pipelineTarget.explicit)
        )
          await this.assertPipelineDestinationExists(workspace, pipelineTarget);
        if (workspace.type !== 'cowork') {
          const worktreeId =
            action.type === 'worktree_session_prompt'
              ? action.worktreeId
              : action.type === 'worktree_prompt'
                ? (action.existingWorktreeId ?? action.baseWorktreeId)
                : action.type === 'worktree_pipeline'
                  ? action.baseWorktreeId
                  : undefined;
          if (
            worktreeId &&
            !workspace.worktrees.some(
              (entry) =>
                entry.uuid ===
                worktreeIdForSavedReference(workspace.id, worktreeId),
            )
          ) {
            throw new Error(
              'Choose an existing chat or worktree in the workflow editor.',
            );
          }
        }
        const root = projectRootPipelineCwd(
          workspace,
          action.type === 'worktree_pipeline' ? action.repoId : undefined,
        );
        // A project-folder run uses the configured source folder; other runs
        // keep checking the reference checkout.
        pipelineCwd =
          'sourceRepoPath' in root
            ? pipelineTarget?.kind === 'project'
              ? root.sourceRepoPath
              : await resolveWorkspaceReferenceRepoPath(root.sourceRepoPath)
            : root.cwd;
        if (pipelineTarget?.kind === 'project' && !pipelineCwd)
          throw new Error(PIPELINE_TARGET_PROJECT_ROOT_REQUIRED_ERROR);
      }
    }
    const context = projectKindToTargetContext(kind);
    if (!context)
      throw new Error('Choose an accessible project in the workflow editor.');
    const implied = resolveLocalAutomationTargetRequirement(
      action,
      kind,
      activity.targetRequirement,
    );
    if (implied.status === 'error') throw new Error(implied.error);
    if (!implied.contexts.includes(context))
      throw new Error(automationTargetMismatchMessage(implied.contexts));
    if (action.type === 'worktree_session_prompt') {
      // CAN-10128: route-following; unreadable throws, never a missing chat.
      const { readTaskTabs } =
        await import('../project-discovery/runtime-state');
      const tabs = await readTaskTabs(action.workspaceId, action.worktreeId);
      if (!tabs.some((tab) => tab.chatId === action.chatId)) {
        throw new Error('Choose an existing chat in the workflow editor.');
      }
    }
    if (action.type === 'worktree_pipeline') {
      let pipeline: Pipeline;
      if (action.pipelineSource === 'shared') {
        pipeline = await this.readSharedAutomationPipeline(action, running);
      } else {
        const checkoutId =
          pipelineTarget?.kind === 'task' && kind !== 'cowork'
            ? pipelineTarget.taskId
            : action.baseWorktreeId;
        const cwd =
          checkoutId && workspaceId
            ? this.resolveWorktreeCwd(workspaceId, checkoutId, action.repoId)
            : (pipelineCwd ?? '');
        const selection = await this.resolvePipelineSelection(action, cwd);
        pipeline = selection.pipeline;
        // CAN-10644: a Bot's home runs no child workflow yet.
        if (botHomeScheduleBotId(action) !== null) {
          const childRefusal = botHomeChildWorkflowRefusal(pipeline);
          if (childRefusal) throw new Error(childRefusal);
        }
        if (running && workspaceId)
          await this.authorizeResolvedPipeline(
            activity.id,
            activity.executionContext,
            selection,
            cwd,
            workspaceId,
            pipelineExecutionPreferences(action),
          );
        else {
          // Authorize a stored pipeline in the context the automation runs in:
          // its saved binding while its target still runs there, otherwise the
          // context that owns its target (CAN-3598), never just the selected
          // one. Like turning it on, this leaves the target, children,
          // caller-authored project files, and checks that cannot complete to
          // each run.
          let refusal: string | null = null;
          try {
            const fromContext = backgroundExecutionContextEnabled()
              ? (savedContext ?? (await captureBackgroundExecutionContext()))
              : undefined;
            if (fromContext !== undefined && !selection.pipelineFilePath) {
              const bindingContext = await bindingContextForAction(
                action,
                fromContext,
              );
              refusal = await this.saveRefusalMessage(
                activity,
                running,
                action,
                bindingContext,
                await authorizeBackgroundExecution(
                  bindingContext,
                  resolvedPipelineContextResources(
                    selection,
                    cwd,
                    pipelineExecutionPreferences(action),
                  ).filter((resource) => !resource.childPipeline),
                  { scope: 'global' },
                ),
              );
            }
          } catch (error) {
            logMainProcessError(
              'Failed to check an automation pipeline before saving:',
              error,
            );
            refusal = null;
          }
          if (refusal) throw new Error(refusal);
        }
        if (
          running &&
          activity.ifCommand?.trim() &&
          selection.pipelinePreferenceLocator?.source === 'user'
        ) {
          const refusal = pipelineMarkerRefusalMessage(
            selection.pipelinePreferenceLocator.value,
          );
          if (refusal) throw new Error(refusal);
        }
      }
      await this.assertScheduleTriggers(activity, action, pipeline, {
        running,
        timed,
      });
      const resolved = resolveLocalAutomationTargetRequirement(
        action,
        kind,
        activity.targetRequirement,
        { status: 'resolved', scopes: pipeline.scope },
      );
      if (resolved.status !== 'resolved')
        throw new Error(
          resolved.status === 'error'
            ? resolved.error
            : 'Verify the selected workflow in the schedule editor.',
        );
      if (!resolved.contexts.includes(context))
        throw new Error(automationTargetMismatchMessage(resolved.contexts));
    }
  }

  /** The trusted current definition of a shared pipeline, checked against its pin. */
  private async readSharedAutomationPipeline(
    action: PipelineAutomationAction,
    running: boolean,
  ): Promise<Pipeline> {
    if (!action.sharedPipeline)
      throw new Error(
        'Verify the selected workflow before saving or enabling this schedule.',
      );
    const detail = await getSharedPipelineForExecutionContext(
      action.sharedPipeline.remoteId,
    );
    // Authored and legacy bindings may be unpinned. Their current trusted
    // definition still has to satisfy the target policy.
    if (action.sharedPipeline.installPin) {
      try {
        assertSharedPipelineMatchesAutomationInstallPin(
          detail,
          action.sharedPipeline.installPin,
        );
      } catch (error) {
        if (running && error instanceof SharedPipelinePinMismatchError) {
          throw new SharedPipelineReviewRequiredError(
            action.sharedPipeline.remoteId,
            action.sharedPipeline.installPin,
            action.pipelineName,
          );
        }
        throw error;
      }
    }
    return parsePipelineText(detail.rawPipeline);
  }

  /**
   * The project destination still names something that exists: a task in
   * this project (a worktree on a code project, a Work Entry on a cowork
   * one), and never a new worktree on a cowork project. Read from main's
   * own sidebar and Work Entry stores, never from caller-supplied facts.
   */
  private async assertPipelineDestinationExists(
    workspace: SidebarItem,
    target: Exclude<ResolvedAutomationPipelineTarget, { kind: 'global' }>,
  ): Promise<void> {
    if (
      workspace.type === 'cowork' &&
      target.kind === 'new_worktree' &&
      target.explicit
    )
      throw new Error(PIPELINE_TARGET_NEW_WORKTREE_COWORK_ERROR);
    if (target.kind !== 'task') return;
    const exists =
      workspace.type === 'cowork'
        ? (await listWorkEntryIds(workspace.id)).includes(target.taskId)
        : workspace.worktrees.some(
            (entry) =>
              entry.uuid ===
              worktreeIdForSavedReference(workspace.id, target.taskId),
          );
    if (!exists) throw new Error(PIPELINE_TARGET_TASK_MISSING_ERROR);
  }

  /**
   * Checks for a pipeline automation with no project: a valid owner the
   * account may run in, no target requirement, a pipeline resolved with no
   * project discovery whose scopes admit a global run, a user pipeline from
   * the same owner, and literal run-pipeline targets inside that owner.
   */
  private async assertGlobalPipelineCompatibility(
    activity: ScheduledActivity,
    action: PipelineAutomationAction,
    running: boolean,
    timed: boolean,
  ): Promise<void> {
    const owner = await globalAutomationOwner(activity.executionContext);
    if ('error' in owner) throw new Error(owner.error);
    if (activity.targetRequirement !== undefined)
      throw new Error(PIPELINE_TARGET_REQUIREMENT_GLOBAL_ERROR);
    let pipeline: Pipeline;
    if (action.pipelineSource === 'shared') {
      pipeline = await this.readSharedAutomationPipeline(action, running);
    } else {
      const selection = await this.resolvePipelineSelection(action, '');
      pipeline = selection.pipeline;
      if (selection.pipelinePreferenceLocator?.source === 'user') {
        // An owner that can't be read refuses, as the run's owner check does.
        if (!isPipelineLocalMetadataReadable())
          throw new Error(
            backgroundExecutionDeniedMessage('unknown-provenance'),
          );
        if (
          (await getUserPipelineOwner(
            selection.pipelinePreferenceLocator.value,
          )) !== owner.context
        )
          throw new Error(PIPELINE_TARGET_OWNER_MISMATCH_ERROR);
        if (running && activity.ifCommand?.trim()) {
          const refusal = pipelineMarkerRefusalMessage(
            selection.pipelinePreferenceLocator.value,
          );
          if (refusal) throw new Error(refusal);
        }
      }
      // The run's final authorization happens in the main start path once its
      // scratch folder exists; only the definition is checked here.
      if (!running && backgroundExecutionContextEnabled()) {
        let refusal: string | null = null;
        try {
          refusal = await this.saveRefusalMessage(
            activity,
            running,
            action,
            owner.context,
            await authorizeBackgroundExecution(
              owner.context,
              resolvedPipelineContextResources(
                selection,
                '',
                pipelineExecutionPreferences(action),
              ).filter((resource) => !resource.childPipeline),
              { scope: 'global' },
            ),
          );
        } catch (error) {
          logMainProcessError(
            'Failed to check an automation pipeline before saving:',
            error,
          );
        }
        if (refusal) throw new Error(refusal);
      }
    }
    await this.assertScheduleTriggers(activity, action, pipeline, {
      running,
      timed,
    });
    const resolved = resolveLocalAutomationTargetRequirement(
      action,
      undefined,
      undefined,
      { status: 'resolved', scopes: pipeline.scope },
    );
    if (resolved.status !== 'resolved')
      throw new Error(
        resolved.status === 'error'
          ? resolved.error
          : 'Verify the selected workflow in the schedule editor.',
      );
    const ownerTargetRefusal = await validatePipelineOwnerTargetsOnSave(
      pipeline,
      owner.context,
    );
    if (ownerTargetRefusal) throw new Error(ownerTargetRefusal);
  }

  private assertResolvedPipelineTarget(
    activity: Pick<ScheduledActivity, 'action' | 'targetRequirement'>,
    kind: unknown,
    pipeline: Pipeline,
  ): void {
    const context = projectKindToTargetContext(kind);
    const resolved = resolveLocalAutomationTargetRequirement(
      activity.action,
      kind,
      activity.targetRequirement,
      { status: 'resolved', scopes: pipeline.scope },
    );
    if (resolved.status !== 'resolved')
      throw new Error(
        resolved.status === 'error'
          ? resolved.error
          : 'Verify the selected workflow in the schedule editor.',
      );
    if (!context || !resolved.contexts.includes(context))
      throw new Error(automationTargetMismatchMessage(resolved.contexts));
  }

  /**
   * Refusal copy when turning `activity` on in `executionContext` would only
   * have its first run denied (plugins, model, pipeline or destination), or
   * `null`. A check that cannot complete (offline, a transient cloud error)
   * does not block turning it on: every run checks again.
   */
  private async enablingBackgroundRefusal(
    activity: ScheduledActivity,
    executionContext: string | undefined,
  ): Promise<string | null> {
    if (!backgroundExecutionContextEnabled()) return null;
    let decision: ResourceContextDecision;
    try {
      const { resources, destination, sharedPipelineReadFailure } =
        await this.backgroundAuthorizationInput(activity);
      // A failed shared pipeline read refuses only with a verdict (access
      // removed); a read that could not finish leaves the next run to check.
      if (sharedPipelineReadFailure) {
        if (!sharedPipelineReadFailure.decision) return null;
        decision = sharedPipelineReadFailure.decision;
      } else {
        decision = await authorizeBackgroundExecution(
          executionContext,
          resources,
          destination,
        );
      }
    } catch {
      return null;
    }
    return this.backgroundRefusalMessage(
      activity.action,
      executionContext,
      decision,
    );
  }

  /**
   * CAN-10131: the refusal a save of `activity` reports for `decision`, the
   * one rule for every save check. A schedule saved off that isn't being run
   * now is saved when the check's first refusal is a missing dependency: it
   * never runs off, and turning it on or running it checks again.
   */
  private async saveRefusalMessage(
    activity: ScheduledActivity,
    running: boolean,
    action: AutomationAction,
    executionContext: string | undefined,
    decision: ResourceContextDecision,
  ): Promise<string | null> {
    if (!running && !activity.enabled && savingOffIgnoresRefusal(decision))
      return null;
    return this.backgroundRefusalMessage(action, executionContext, decision);
  }

  /**
   * Refusal copy for a background authorization `decision` in
   * `executionContext`, or `null` when it allows the automation or could not
   * complete.
   */
  private async backgroundRefusalMessage(
    action: AutomationAction,
    executionContext: string | undefined,
    decision: ResourceContextDecision,
  ): Promise<string | null> {
    if (decision.allow || decision.transient) return null;
    const mismatch =
      decision.reason === 'context-mismatch'
        ? await describeAutomationContextMismatch(
            action,
            executionContext,
          ).catch((): null => null)
        : null;
    return backgroundExecutionDeniedMessage(decision.reason, {
      ...(mismatch ? { mismatch } : {}),
      ...(decision.subject ? { subject: decision.subject } : {}),
    });
  }

  /**
   * Records why turning `activity` on was refused, for main.log and App
   * Advisor. Error level on purpose: the user's action failed. Logs
   * identifiers and the refusal copy, which may name the target, but no
   * prompt text or action payload.
   */
  private logEnableRefusal(activity: ScheduledActivity, refusal: string): void {
    logMainProcessError('Automation enable refused', {
      activityId: activity.id,
      refusal,
      ...(activity.installedFrom?.remoteId !== undefined
        ? { remoteId: activity.installedFrom.remoteId }
        : {}),
    });
  }

  /**
   * A run was refused because its target is in another context. When the
   * target moved (conversion or move back) from the context this automation
   * is bound to, and the account may run in the new owner, move this
   * workspace's background items with it and return the new binding.
   */
  private async followMovedTarget(
    activityId: string,
    runId: string,
    activity: ScheduledActivity,
  ): Promise<string | null> {
    const change = await resolveMovedTargetOwnershipChange(
      activity.action,
      activity.executionContext,
    ).catch((): null => null);
    if (!change) return null;
    const nextContext = serializeWorkspaceContext(change.to);
    const { getBackgroundExecutionContextRebinder } =
      await import('../services/background-execution-rebinding');
    // Other items are best effort; this automation is rebound below anyway.
    await getBackgroundExecutionContextRebinder()
      .rebindWorkspace(change, 'runtime-mismatch')
      .catch((error: unknown): void => {
        logMainProcessError(
          'Failed to move background items with a moved automation target:',
          error,
        );
      });
    await this.enqueueMutation(async (): Promise<void> => {
      const file = await this.ensureFile();
      const run = file.recentRuns.find((entry) => entry.id === runId);
      if (run) run.executionContext = nextContext;
      const stored = file.activities.find((entry) => entry.id === activityId);
      if (stored) stored.executionContext = nextContext;
      await this.persistAndNotify(file);
    });
    return nextContext;
  }

  /** Internal impact scan; callers must redact activities outside the active context. */
  async listActivitiesForSharedPipelineImpact(): Promise<
    Array<{
      activity: ScheduledActivity;
      visibleInCurrentContext: boolean;
    }>
  > {
    // CAN-9910: committed schedules from the daemon's store, as archive
    // impact reads them; a save still being written settles first. With the
    // daemon unavailable the read fails, and the editor treats an unknown
    // impact as affected and asks before saving.
    await this.writeQueue;
    const file = await this.readFileFromDisk();
    if (!resourceContextEnabled()) {
      return file.activities.map((activity) => ({
        activity: cloneActivity(activity),
        visibleInCurrentContext: true,
      }));
    }
    const visibleIds = new Set(
      (await contextSnapshot(file)).activities.map((activity) => activity.id),
    );
    return file.activities.map((activity) => ({
      activity: cloneActivity(activity),
      visibleInCurrentContext: visibleIds.has(activity.id),
    }));
  }

  async listRuns(
    request: AutomationRunHistoryRequest,
    callerContext?: WorkspaceContext,
  ): Promise<AutomationRunHistoryResponse> {
    if (resourceContextEnabled()) {
      const file = await this.ensureFile();
      const activity = file.activities.find(
        (entry) => entry.id === request.activityId,
      );
      if (activity) await assertAutomationContext(activity, callerContext);
      else
        await assertInstalledResourceContext(
          'automations',
          request.activityId,
          (remoteId) => getSharedAutomation(remoteId, callerContext),
          callerContext,
        );
    }
    // History is empty until the backfill lands; a missed one runs now.
    await migrateAutomationRunArchive();
    // CAN-10208: a load (this read's own, above) starts the settlements a
    // refused save owed; the history shows their outcome, and no record of
    // theirs is written after it answers.
    await this.waitForRunHistoryWrites();
    await this.archive.waitForPendingWrites(request.activityId);
    return listAutomationRunsInDaemon({
      activityId: request.activityId,
      ...(request.cursor ? { cursor: request.cursor } : {}),
      ...(request.limit !== undefined ? { limit: request.limit } : {}),
      ...(request.statuses ? { statuses: request.statuses } : {}),
      ...(request.triggers ? { triggers: request.triggers } : {}),
    });
  }

  /**
   * `trusted` carries facts only main may record, never the request body:
   * an agent marker object sets it, `null` clears it, `undefined` leaves it.
   */
  /**
   * CAN-5782: a create holds the schedule guard of the user pipeline it
   * targets from its trigger check through its write, as a save of that
   * pipeline holds it from its schedule check through its write, so neither
   * passes on a state the other is replacing. The guard is taken inside the
   * mutation queue: nothing that holds a schedule guard waits for the queue,
   * so the order can't cycle.
   */
  /**
   * Creates an automation. CAN-8019: the editor or an agent may also ask it
   * to keep an artifact updated; the automation is saved first, then main
   * creates the grant and stores the binding. A failed grant call leaves the
   * automation saved without it and answers `artifactRepublishFailure`.
   */
  async create(
    request: AutomationCreateRequest,
    trusted: AutomationTrustedCreate = {},
  ): Promise<AutomationMutationResponse> {
    const artifactRequest = isRecord(request)
      ? request.artifactRepublish
      : undefined;
    if (artifactRequest !== undefined && trusted.artifactBinder !== true)
      return { ok: false, error: ARTIFACT_REPUBLISH_BINDER_ONLY };
    const { grantContext, ...created } = await this.createUnbound(
      withoutArtifactRepublish(request),
      trusted,
      artifactRequest != null,
    );
    if (created.ok && created.activity)
      trusted.onScheduleCommitted?.(created.activity);
    if (
      !created.ok ||
      !created.activity ||
      created.created === false ||
      artifactRequest === undefined ||
      artifactRequest === null
    )
      return created;
    return this.applyArtifactRepublishRequest(
      created,
      created.activity.id,
      artifactRequest,
      grantContext,
      trusted.onScheduleCommitted,
    );
  }

  private async createUnbound(
    request: AutomationCreateRequest,
    trusted: AutomationTrustedCreate = {},
    captureArtifactContent = false,
  ): Promise<AutomationScheduleCommit> {
    const validationError = validateAutomationCreateRequest(request);
    if (validationError) return { ok: false, error: validationError };

    return this.enqueueMutation(() =>
      withScheduleGuards(
        [scheduleGuardPipelineId(request.action)],
        async () => {
          if (trusted.authorize && !(await trusted.authorize()))
            return {
              ok: false,
              error: 'Workflow creation was not authorized.',
            };
          if (request.action.type === 'standalone_prompt')
            await assertCoworkWorkspaceRootPresent(
              request.action.chatProjectId,
            );
          if (request.action.type === 'worktree_session_prompt')
            await assertCoworkChatRootPresent(
              request.action.workspaceId,
              request.action.worktreeId,
            );
          const releaseTarget =
            request.enabled === false
              ? (): void => undefined
              : reserveAutomationTargetStart(request.action);
          try {
            const file = await this.ensureFile();
            const resumeAction =
              request.action.type === 'pipeline_execution_resume'
                ? request.action
                : null;
            if (resumeAction) {
              const requestedIds = [...resumeAction.statusReasonIds].sort();
              const existing = file.activities.find((candidate) => {
                if (
                  !candidate.enabled ||
                  candidate.action.type !== 'pipeline_execution_resume' ||
                  candidate.action.executionId !== resumeAction.executionId ||
                  candidate.action.provider !== resumeAction.provider
                ) {
                  return false;
                }
                const candidateIds = [
                  ...candidate.action.statusReasonIds,
                ].sort();
                return (
                  requestedIds.length === candidateIds.length &&
                  requestedIds.every((id, index) => id === candidateIds[index])
                );
              });
              if (existing) {
                return {
                  ok: true,
                  activity: cloneActivity(existing),
                  created: false,
                };
              }
            }
            // CAN-9833: one record per shared routine of an Add, found by
            // its key alone, whatever it has been edited to since.
            const importKey = trusted.sharedBotImport;
            const imported =
              importKey &&
              file.activities.find(
                (candidate) =>
                  candidate.sharedBotImport?.importKey ===
                    importKey.importKey &&
                  candidate.sharedBotImport.sharedRoutineId ===
                    importKey.sharedRoutineId,
              );
            if (imported)
              return {
                ok: true,
                activity: cloneActivity(imported),
                created: false,
              };
            let action = normalizeAutomationAction(request.action);
            // An Orchestrator or Bot chat resumes only through the usage
            // check bound to its interruption (CAN-8505); the trusted resume
            // refuses a plain timed resume for these chats.
            if (
              action.type === 'worktree_session_prompt' &&
              action.purpose === 'usage_limit_resume' &&
              isBotProjectId(action.workspaceId) &&
              !isUsageResumeAction(action)
            )
              return { ok: false, error: USAGE_RESUME_INELIGIBLE };
            const gated = isUsageResumeAction(action);
            if (trusted.usageResumeArmedBySetting && !gated)
              return { ok: false, error: USAGE_RESUME_INELIGIBLE };
            if (isUsageResumeAction(action)) {
              if (trusted.agentScheduledSend)
                return { ok: false, error: USAGE_RESUME_INELIGIBLE };
              const target = usageResumeTarget(action);
              const entry = findUsageResumeEntry(
                await desktopUsageResumeGate.readRegistry(),
                target,
              );
              const binding = usageResumeBinding(entry);
              if (
                !binding ||
                binding.detectedAt > Date.now() ||
                (action.usageResumeInterruption &&
                  !matchesUsageResumeBinding(
                    action.usageResumeInterruption,
                    binding,
                  ))
              ) {
                return { ok: false, error: USAGE_RESUME_INELIGIBLE };
              }
              const existing = file.activities.find(
                (candidate) =>
                  candidate.enabled &&
                  firesLocally(candidate) &&
                  candidate.action.type === 'worktree_session_prompt' &&
                  candidate.action.purpose === 'usage_limit_resume' &&
                  isDeepStrictEqual(
                    usageResumeTarget(candidate.action),
                    target,
                  ) &&
                  (isUsageResumeAction(candidate.action)
                    ? matchesUsageResumeBinding(
                        candidate.action.usageResumeInterruption,
                        binding,
                      )
                    : binding.detectedAt <= Date.parse(candidate.createdAt)),
              );
              // CAN-10174: a setting arms an interruption once; a check made
              // for it before, even one since turned off, is its answer.
              const handled =
                existing ??
                (trusted.usageResumeArmedBySetting
                  ? file.activities.find(
                      (candidate) =>
                        isUsageResumeAction(candidate.action) &&
                        isDeepStrictEqual(
                          usageResumeTarget(candidate.action),
                          target,
                        ) &&
                        matchesUsageResumeBinding(
                          candidate.action.usageResumeInterruption,
                          binding,
                        ),
                    )
                  : undefined);
              if (handled)
                return {
                  ok: true,
                  activity: cloneActivity(handled),
                  created: false,
                };
              action = {
                ...action,
                usageResumeInterruption: binding,
                ...(trusted.usageResumeArmedBySetting
                  ? { usageResumeArmedBy: 'bot_setting' as const }
                  : {}),
              };
            }
            const now = new Date();
            const timestamp = now.toISOString();
            const dependencies = request.dependencies
              ? normalizeAutomationDependencies(request.dependencies)
              : undefined;
            const activity: ScheduledActivity = {
              version: 1,
              id: randomUUID(),
              name: request.name.trim(),
              // CAN-9819: a keyed routine is on only with the consent.
              enabled: importKey
                ? importKey.turnOn === true
                : request.enabled !== false,
              schedule: gated
                ? capUsageResumeSchedule(request.schedule, now.getTime())
                : request.schedule,
              action,
              ...(request.targetRequirement
                ? { targetRequirement: request.targetRequirement }
                : {}),
              ...(request.ifCommand && request.ifCommand.trim().length > 0
                ? { ifCommand: request.ifCommand }
                : {}),
              ...(request.installedFrom
                ? { installedFrom: request.installedFrom }
                : {}),
              ...(dependencies ? { dependencies } : {}),
              ...(trusted.agentAuthor
                ? { agentAuthor: trusted.agentAuthor }
                : {}),
              createdAt: timestamp,
              updatedAt: timestamp,
              failureCount: 0,
              ...(trusted.agentScheduledSend
                ? {
                    agentScheduledSend: structuredClone(
                      trusted.agentScheduledSend,
                    ),
                  }
                : {}),
              ...(importKey
                ? {
                    sharedBotImport: {
                      importKey: importKey.importKey,
                      sharedRoutineId: importKey.sharedRoutineId,
                    },
                    ...(importKey.turnOn === true
                      ? {}
                      : {
                          reviewHold: importKey.hold ?? SHARED_BOT_REVIEW_HOLD,
                        }),
                  }
                : {}),
            };
            // A pipeline with no project runs as an explicit owner, resolved before
            // its target is checked and never rebound to a destination.
            const globalOwner = isGlobalPipelineAutomationAction(
              activity.action,
            )
              ? await automationCreateOwner(
                  trusted.owner ?? request.executionContext,
                )
              : undefined;
            if (globalOwner) {
              if ('error' in globalOwner)
                return { ok: false, error: globalOwner.error };
              activity.executionContext = globalOwner.context ?? 'personal';
            }
            // CAN-10644: a Bot's home takes only the Bot's own schedule,
            // checked before anything below writes.
            const botHomeRefusal = botHomeScheduleRefusal(activity);
            if (botHomeRefusal) return { ok: false, error: botHomeRefusal };
            // CAN-6065: an agent's schedule only joins a workflow it may run as.
            const scheduledPipeline = scheduledUserPipelineId(activity);
            // CAN-9550: a shared Bot's own routine arrives held, so it may
            // join the workflow it holds.
            const addedRefusal =
              scheduledPipeline === undefined ||
              (importKey !== undefined && isReviewHeld(activity))
                ? undefined
                : addedScheduleRefusal(
                    file.activities,
                    scheduledPipeline,
                    activity.agentAuthor,
                  );
            if (addedRefusal) return { ok: false, error: addedRefusal };
            // CAN-6065: an Orchestrator pipeline is hidden by its own flag
            // before it takes another schedule; one that didn't persist refuses.
            if (
              scheduledPipeline !== undefined &&
              !(await hideOrchestratorPipelineForSchedule(
                file.activities,
                scheduledPipeline,
              ))
            )
              return { ok: false, error: WORKFLOW_RELEASE_FAILED };
            const destinationRefusal =
              await this.workflowScheduleDestinationRefusal(activity);
            if (destinationRefusal)
              return { ok: false, error: destinationRefusal };
            const targetRefusal =
              await this.targetCompatibilityRefusal(activity);
            if (targetRefusal) return { ok: false, error: targetRefusal };
            // Every automation gets an owner while organization projects are on,
            // whether or not it starts enabled.
            const owner =
              globalOwner ??
              (await automationCreateOwner(request.executionContext));
            if ('error' in owner) return { ok: false, error: owner.error };
            const context = owner.context;
            if (context !== undefined && !globalOwner) {
              const bindingContext = await bindingContextForAction(
                activity.action,
                context,
              );
              // Refuse before persisting: the first run would only be denied.
              if (activity.enabled) {
                const refusal = await automationContextRefusal(
                  activity.action,
                  bindingContext,
                  'enable',
                );
                if (refusal) return { ok: false, error: refusal };
              }
              activity.executionContext = bindingContext;
            }
            // Before preflight, so a public install is checked as the owner it is saved with.
            applyPublicInstallContext(activity, context);
            if (activity.enabled) {
              const refusal = await this.enablingBackgroundRefusal(
                activity,
                activity.executionContext,
              );
              if (refusal) return { ok: false, error: refusal };
            }
            await assertAutomationContext(activity);
            // The maker is recorded before the limit reads it.
            const provenance = scheduleWriteAuthor(trusted);
            if (provenance) recordScheduleCreation(activity, provenance);
            noteInstallScheduleCreated(activity);
            // CAN-8174: in the queue, after every other refusal and before
            // anything is taken back, so two creations can't both pass.
            if (trusted.botScheduleLimit) {
              const limitRefusal = await this.botScheduleLimitRefusal(
                file.activities,
                activity,
                undefined,
              );
              if (limitRefusal) return { ok: false, error: limitRefusal };
            }
            // CAN-7228: under the pipeline's guard and before the write, so
            // a person's save before this agent's write no longer makes its
            // runs theirs, and the write never lands without it.
            const takenBack =
              trusted.agentAuthor && scheduledPipeline !== undefined
                ? userPipelinePersonAuthorship(scheduledPipeline)
                : undefined;
            if (
              trusted.agentAuthor &&
              scheduledPipeline !== undefined &&
              !(await clearUserPipelinePersonAuthored(scheduledPipeline))
            )
              return { ok: false, error: AGENT_SCHEDULE_AUTHOR_UNRECORDED };
            activity.nextRunAt = nextRunForEnabledActivity(activity, file, now);
            const workflowContentHash =
              captureArtifactContent &&
              activity.action.type === 'worktree_pipeline'
                ? await this.grantDeps.workflowContentHash(activity)
                : undefined;
            const storedActivities = file.activities;
            file.activities = [...storedActivities, activity];
            // CAN-7285: an install owns the bundled pipeline it saved.
            await claimInstalledPipeline(file.activities, activity);
            try {
              await this.persistAndNotify(file, {
                kind: 'create',
                activityId: activity.id,
              });
            } catch (error) {
              file.activities = storedActivities;
              if (error instanceof UnconfirmedAutomationCommit) throw error;
              // An agent's create that never landed takes nothing back.
              if (scheduledPipeline !== undefined && takenBack !== undefined)
                await restoreUserPipelinePersonAuthored(
                  scheduledPipeline,
                  takenBack,
                );
              throw error;
            }
            if (scheduledPipeline !== undefined)
              await markSharedWorkflowPage(file.activities, scheduledPipeline);
            registerAutomationInstall(activity);
            return {
              ok: true,
              activity: cloneActivity(activity),
              created: true,
              grantContext: {
                nameBefore: undefined,
                grantGeneration: undefined,
                workflowContentHash,
              },
            };
          } finally {
            releaseTarget();
          }
        },
      ),
    );
  }

  /**
   * CAN-5782: an update holds the schedule guards of the user pipelines the
   * record targets before and after it, as {@link create} does, taken inside
   * the mutation queue from the record as it is there.
   */
  async update(
    request: AutomationUpdateRequest,
    authorize?: (activity: ScheduledActivity) => Promise<boolean>,
    callerContext?: WorkspaceContext,
    trusted: AutomationTrustedUpdate = {},
  ): Promise<AutomationMutationResponse> {
    const artifactRequest = isRecord(request)
      ? request.artifactRepublish
      : undefined;
    if (artifactRequest !== undefined) {
      if (trusted.artifactBinder !== true)
        return { ok: false, error: ARTIFACT_REPUBLISH_BINDER_ONLY };
      const error = validateAutomationArtifactRepublishRequest(artifactRequest);
      if (error) return { ok: false, error };
    }
    const { grantContext, ...updated } = await this.updateUnguarded(
      withoutArtifactRepublish(request),
      authorize,
      callerContext,
      trusted,
      artifactRequest === null,
      artifactRequest != null,
    );
    if (!updated.ok || !updated.activity) return updated;
    trusted.onScheduleCommitted?.(updated.activity);
    // A11: only the editor and agents manage the grant. A write from anyone
    // else (the CLI, Remote Control) never reissues it; one that changes
    // what a bound automation does already dropped the binding in its own
    // write (see `updateUnguarded`). Name, enabled and schedule changes keep
    // it.
    if (trusted.artifactBinder !== true || artifactRequest === null)
      return updated;
    return this.applyArtifactRepublishRequest(
      updated,
      updated.activity.id,
      artifactRequest,
      grantContext,
      trusted.onScheduleCommitted,
    );
  }

  /**
   * CAN-8019: the grant writes an editor or agent save asks for, after the
   * automation itself is saved. The hosted calls run outside the mutation
   * queue; each binding change is one queued file write, and a binding it
   * drops is owed a revocation in that same write (see `writeFile`).
   *
   * - A new artifact, or the same one while refused, creates a grant and
   *   binds it; a failure keeps the old binding (marked refused when it is
   *   the same artifact and the server was reached).
   * - A rename reissues the grant so the viewer's label follows, but only
   *   for the account that holds the binding (D8), and never while the gate
   *   is closed; D5 returns the old grant with its old label, which the
   *   issue revokes first.
   * - Anything else makes no network call.
   */
  private async applyArtifactRepublishRequest(
    response: Extract<AutomationMutationResponse, { ok: true }>,
    id: string,
    requested: AutomationArtifactRepublishRequest | undefined,
    grantContext: AutomationScheduleCommit['grantContext'],
    onScheduleCommitted: AutomationTrustedWrite['onScheduleCommitted'],
  ): Promise<AutomationMutationResponse> {
    const { nameBefore, grantGeneration, workflowContentHash } =
      grantContext ?? {};
    if (
      !response.activity ||
      (requested === undefined && nameBefore === undefined)
    )
      return response;
    const savedAction = boundActionKey(response.activity.action);
    let conversionRevision = response.activity.updatedAt;
    const onCommitted: BindingWriteOptions['onCommitted'] =
      onScheduleCommitted &&
      ((previousRevision, activity): void => {
        if (conversionRevision !== previousRevision) return;
        conversionRevision = activity.updatedAt;
        onScheduleCommitted(activity);
      });
    const account = this.grantAccountId();
    // A later rename must see the refusal left by the previous grant write.
    const previous = this.grantWrites.get(id);
    const pending = (previous ?? Promise.resolve())
      .catch(() => undefined)
      .then(async () =>
        this.writeArtifactRepublishRequest(
          response,
          id,
          requested,
          nameBefore,
          savedAction,
          await account,
          grantGeneration,
          workflowContentHash,
          onCommitted,
        ),
      );
    this.grantWrites.set(id, pending);
    try {
      return await pending;
    } finally {
      if (this.grantWrites.get(id) === pending) this.grantWrites.delete(id);
    }
  }

  private async writeArtifactRepublishRequest(
    response: Extract<AutomationMutationResponse, { ok: true }>,
    id: string,
    requested: AutomationArtifactRepublishRequest | undefined,
    nameBefore: string | undefined,
    savedAction: string,
    accountId: string | null,
    grantGeneration: symbol | undefined,
    savedContentHash: string | undefined,
    onCommitted: BindingWriteOptions['onCommitted'],
  ): Promise<AutomationMutationResponse> {
    // A schedule mutation can stage values in memory before it commits.
    const current = await this.enqueueMutation(() =>
      this.findActivityForBackgroundAuthorization(id),
    );
    if (!current)
      return {
        ...response,
        activity: undefined,
        artifactRepublishFailure: ARTIFACT_REPUBLISH_SUPERSEDED,
      };
    response = { ...response, activity: current };
    const binding = current.artifactRepublish;
    if (
      this.grantGenerations.get(id) !== grantGeneration ||
      boundActionKey(current.action) !== savedAction
    )
      return requested !== undefined
        ? {
            ...response,
            artifactRepublishFailure: ARTIFACT_REPUBLISH_SUPERSEDED,
          }
        : response;
    const renamed =
      binding !== undefined &&
      nameBefore !== undefined &&
      artifactRepublishGrantLabel(nameBefore) !==
        artifactRepublishGrantLabel(current.name);
    const artifactId = requested?.artifactId ?? binding?.artifactId;
    if (artifactId === undefined) return response;
    const sameArtifact = binding?.artifactId === artifactId;
    const chosen =
      requested !== undefined &&
      (!sameArtifact || binding?.refusedAt !== undefined);
    const reissue =
      !chosen && sameArtifact && renamed && binding?.refusedAt === undefined;
    if (!chosen && !reissue) return response;
    if (!isArtifactRepublishEligible(current))
      return {
        ...response,
        artifactRepublishFailure: ARTIFACT_REPUBLISH_SUPERSEDED,
      };
    // A rename alone never moves the grant to another account, and a closed
    // gate leaves the binding as it is, unmarked: nothing was revoked.
    if (reissue && accountId !== binding?.accountId) return response;
    if (accountId === null)
      return {
        ...response,
        artifactRepublishFailure: { kind: 'capability_unavailable' },
      };
    const target: ArtifactRepublishTarget = {
      grantId: binding?.grantId,
      action: savedAction,
      renameOnly: reissue,
      grantGeneration,
      workflowContentHash: reissue
        ? binding?.workflowContentHash
        : savedContentHash,
    };
    const startGrantId = target.grantId;
    const revokedDuringIssue = new Set<string>();
    const readTarget = (
      phase: 'receipt' | 'issue',
    ): Promise<{ activity: ScheduledActivity | undefined; valid: boolean }> =>
      this.enqueueMutation(async () => {
        const file = await this.ensureFile();
        const activity = file.activities.find((entry) => entry.id === id);
        const valid =
          (phase === 'receipt' ||
            !target.renameOnly ||
            activity?.artifactRepublish?.refusedAt === undefined) &&
          (await this.isArtifactRepublishTargetCurrent(activity, target));
        if (valid && phase === 'issue') {
          for (const { grantId } of file.pendingGrantRevocations ?? [])
            revokedDuringIssue.add(grantId);
          this.grantIssueRevocations.add(revokedDuringIssue);
        }
        return {
          activity: activity && cloneActivity(activity),
          valid,
        };
      });
    const issuance = await readTarget('issue');
    if (!issuance.valid || !issuance.activity)
      return {
        ...response,
        activity: issuance.activity,
        artifactRepublishFailure: ARTIFACT_REPUBLISH_SUPERSEDED,
      };
    let replacementRefusedAt: string | undefined;
    try {
      const outcome = await issueArtifactRepublishGrant(this.grantDeps, {
        activityId: id,
        name: issuance.activity.name,
        artifactId,
        accountId,
        nonce: randomUUID(),
        workflowContentHash: target.workflowContentHash,
        prepareGrantReplacement: (previous) =>
          this.enqueueMutation(async () => {
            const file = await this.ensureFile();
            const activity = file.activities.find((entry) => entry.id === id);
            const binding = activity?.artifactRepublish;
            if (
              !activity ||
              (target.renameOnly && binding?.refusedAt !== undefined) ||
              !(await this.isArtifactRepublishTargetCurrent(activity, target))
            )
              return false;
            if (
              binding?.grantId === previous.id &&
              binding.accountId === previous.accountId &&
              binding.reselectionRequired !== true
            ) {
              const refusedAt = new Date().toISOString();
              await this.persistArtifactRepublishBinding(
                file,
                activity,
                { ...binding, refusedAt, reselectionRequired: true },
                { onCommitted },
              );
              replacementRefusedAt = refusedAt;
            }
            return true;
          }),
      });
      const attemptedPreviousRevocation =
        outcome.revocation !== undefined &&
        outcome.revocation.id === startGrantId &&
        outcome.revocation.accountId === binding?.accountId;
      if (outcome.ok) {
        const bound = await this.bindIssuedGrant(
          id,
          target,
          outcome.binding,
          revokedDuringIssue,
          replacementRefusedAt,
          onCommitted,
        );
        return {
          ...response,
          activity: bound.activity,
          ...(bound.failure ? { artifactRepublishFailure: bound.failure } : {}),
        };
      }
      if (
        sameArtifact &&
        outcome.preparationFailed !== true &&
        outcome.failure.code !== SHARED_ARTIFACT_PUBLISH_REQUEST_SUPERSEDED &&
        (attemptedPreviousRevocation ||
          outcome.failure.kind !== 'capability_unavailable')
      ) {
        const refusedAt = new Date().toISOString();
        await this.writeArtifactRepublishBinding(
          id,
          (existing) =>
            existing && existing.grantId === startGrantId
              ? {
                  ...existing,
                  refusedAt,
                  ...(attemptedPreviousRevocation
                    ? { reselectionRequired: true }
                    : {}),
                }
              : (existing ?? null),
          {
            retainReselectionOnFailure: attemptedPreviousRevocation,
            onCommitted,
          },
        );
      }
      const { activity, valid } = await readTarget('receipt');
      return {
        ...response,
        activity,
        artifactRepublishFailure: valid
          ? outcome.failure
          : ARTIFACT_REPUBLISH_SUPERSEDED,
      };
    } finally {
      this.grantIssueRevocations.delete(revokedDuringIssue);
    }
  }

  /** The account the grant calls would run as, or null while the gate is closed. */
  private async grantAccountId(): Promise<string | null> {
    try {
      return (await this.grantDeps.requireAccount()).accountId;
    } catch {
      return null;
    }
  }

  private async isArtifactRepublishTargetCurrent(
    activity: ScheduledActivity | undefined,
    target: ArtifactRepublishTarget,
  ): Promise<boolean> {
    if (
      activity === undefined ||
      this.grantGenerations.get(activity.id) !== target.grantGeneration ||
      activity.artifactRepublish?.grantId !== target.grantId ||
      boundActionKey(activity.action) !== target.action ||
      !isArtifactRepublishEligible(activity)
    )
      return false;
    if (target.renameOnly || activity.action.type !== 'worktree_pipeline')
      return true;
    try {
      return (
        (await this.grantDeps.workflowContentHash(activity)) ===
        target.workflowContentHash
      );
    } catch (error) {
      logMainProcessError(
        'Could not verify the workflow for artifact publishing',
        error,
      );
      return false;
    }
  }

  /**
   * Binds a freshly issued grant, but only while the binding still names the
   * grant the save started from and the automation still does what it did
   * then (`start.action`, its normalized action). When the automation was
   * deleted, turned off, rebound or given another action while the call ran,
   * or when the binding write fails, the new grant is owed a revocation.
   * Checking the action also covers a first bind (CAN-8220), when an action
   * change leaves the grant id unchanged.
   */
  private bindIssuedGrant(
    id: string,
    target: ArtifactRepublishTarget,
    issued: AutomationArtifactRepublishBinding,
    revokedDuringIssue: ReadonlySet<string>,
    replacementRefusedAt: string | undefined,
    onCommitted: BindingWriteOptions['onCommitted'],
  ): Promise<{
    activity: ScheduledActivity | undefined;
    failure?: AutomationArtifactRepublishFailure;
  }> {
    return this.enqueueMutation(async () => {
      const file = await this.ensureFile();
      const activity = file.activities.find((entry) => entry.id === id);
      const canBind =
        activity !== undefined &&
        (!target.renameOnly ||
          activity.artifactRepublish?.refusedAt === replacementRefusedAt) &&
        (await this.isArtifactRepublishTargetCurrent(activity, target));
      if (
        revokedDuringIssue.has(issued.grantId) ||
        file.pendingGrantRevocations?.some(
          (entry) => entry.grantId === issued.grantId,
        )
      ) {
        this.inBackground(this.retryGrantRevocations({ force: true }));
        return {
          activity: activity && cloneActivity(activity),
          failure: canBind
            ? { kind: 'unavailable' }
            : ARTIFACT_REPUBLISH_SUPERSEDED,
        };
      }
      if (canBind) {
        try {
          return {
            activity: await this.persistArtifactRepublishBinding(
              file,
              activity,
              issued,
              { onCommitted },
            ),
          };
        } catch (error) {
          if (error instanceof UnconfirmedAutomationCommit) {
            // The binding may not have saved: unless the committed state
            // binds the issued grant, it is owed a revocation.
            await this.oweUnboundIssuedGrant(issued);
            throw error;
          }
          const previous = activity.artifactRepublish;
          if (
            previous?.artifactId === issued.artifactId &&
            previous.accountId === issued.accountId &&
            previous.grantId !== issued.grantId
          ) {
            activity.artifactRepublish = {
              ...previous,
              refusedAt: new Date().toISOString(),
              reselectionRequired: true,
            };
            activity.updatedAt = nextActivityUpdateTime(activity.updatedAt);
          }
          // The failed save dropped the cache: owe the grant on the state
          // loaded again, never on the discarded snapshot.
          await this.oweUnboundIssuedGrant(issued);
          throw error;
        }
      }
      const previous = activity?.artifactRepublish;
      const refusedReplacement =
        previous !== undefined &&
        previous.grantId === target.grantId &&
        previous.grantId !== issued.grantId &&
        previous.artifactId === issued.artifactId &&
        previous.accountId === issued.accountId;
      try {
        if (activity && previous && refusedReplacement)
          await this.persistArtifactRepublishBinding(
            file,
            activity,
            {
              ...previous,
              refusedAt: previous.refusedAt ?? new Date().toISOString(),
              reselectionRequired: true,
            },
            { retainReselectionOnFailure: true },
          );
      } finally {
        if (previous?.grantId !== issued.grantId)
          await this.oweIssuedGrantRevocation(file, issued);
      }
      return {
        activity: activity ? cloneActivity(activity) : undefined,
        failure: ARTIFACT_REPUBLISH_SUPERSEDED,
      };
    });
  }

  /**
   * Owes an issued grant's revocation on the state loaded again, unless that
   * state binds it. When it can't be recorded yet (the daemon unavailable),
   * the debt is kept and recorded once state reads again, so the grant is
   * never left live and unbound.
   */
  private async oweUnboundIssuedGrant(
    issued: PendingGrantRevocation,
  ): Promise<void> {
    const owe = async (): Promise<void> =>
      this.oweIssuedGrantRevocation(await this.ensureFile(), issued);
    try {
      await owe();
    } catch (cleanupError) {
      logMainProcessError(
        'Failed to persist an unbound republish grant for revocation',
        cleanupError,
      );
      this.retrySettlementLater(`grant:${issued.grantId}`, () =>
        this.enqueueMutation(owe),
      );
    }
  }

  private async oweIssuedGrantRevocation(
    file: AutomationsFile,
    { accountId, artifactId, grantId }: PendingGrantRevocation,
  ): Promise<void> {
    const owed = file.pendingGrantRevocations ?? [];
    if (
      file.activities.some(
        (activity) => activity.artifactRepublish?.grantId === grantId,
      ) ||
      owed.some((entry) => entry.grantId === grantId)
    )
      return;
    file.pendingGrantRevocations = [
      ...owed,
      { accountId, artifactId, grantId },
    ];
    try {
      await this.persistAndNotify(file);
    } finally {
      // A failed write still leaves the debt in memory for this sweep.
      this.inBackground(this.retryGrantRevocations({ force: true }));
    }
  }

  /**
   * One queued write of an activity's binding: `next` gets the stored
   * binding and answers the new one, or null to clear it. Answers the
   * stored activity, or undefined when it is gone.
   */
  private writeArtifactRepublishBinding(
    id: string,
    next: (
      existing: AutomationArtifactRepublishBinding | undefined,
    ) => AutomationArtifactRepublishBinding | null,
    options?: BindingWriteOptions,
  ): Promise<ScheduledActivity | undefined> {
    return this.enqueueMutation(async () => {
      const file = await this.ensureFile();
      const activity = file.activities.find((entry) => entry.id === id);
      if (!activity) return undefined;
      return this.persistArtifactRepublishBinding(
        file,
        activity,
        next(activity.artifactRepublish) ?? undefined,
        options,
      );
    });
  }

  private async persistArtifactRepublishBinding(
    file: AutomationsFile,
    activity: ScheduledActivity,
    binding: AutomationArtifactRepublishBinding | undefined,
    options?: BindingWriteOptions,
  ): Promise<ScheduledActivity> {
    const { artifactRepublish, updatedAt } = activity;
    if (isDeepStrictEqual(binding, artifactRepublish))
      return cloneActivity(activity);
    if (binding === undefined) delete activity.artifactRepublish;
    else activity.artifactRepublish = binding;
    activity.updatedAt = nextActivityUpdateTime(updatedAt);
    try {
      await this.persistAndNotify(file);
    } catch (error) {
      // A failed write cannot undo a hosted revocation or make reissue safe.
      if (
        !options?.retainReselectionOnFailure ||
        binding?.reselectionRequired !== true ||
        binding.grantId !== artifactRepublish?.grantId
      ) {
        if (artifactRepublish === undefined) delete activity.artifactRepublish;
        else activity.artifactRepublish = artifactRepublish;
        activity.updatedAt = updatedAt;
      }
      throw error;
    }
    const saved = cloneActivity(activity);
    options?.onCommitted?.(updatedAt, saved);
    return saved;
  }

  /**
   * CAN-8019, step 6: a run's republish was refused by the server
   * (`grantRequired` or `not_found`). Marked only while the binding still
   * names the grant the run used, so a rename or artifact change during the
   * run never marks the new grant. It never stops a later run from trying.
   */
  markArtifactRepublishRefused(id: string, grantId: string): Promise<void> {
    return this.writeArtifactRepublishBinding(id, (existing) => {
      if (!existing) return null;
      if (existing.grantId !== grantId) return existing;
      return {
        ...existing,
        refusedAt: existing.refusedAt
          ? nextActivityUpdateTime(existing.refusedAt)
          : new Date().toISOString(),
      };
    }).then(() => undefined);
  }

  /** CAN-8019, step 6: a run published; clears `refusedAt`, refreshes the title. */
  recordArtifactRepublishPublished(
    id: string,
    grantId: string,
    artifactTitle: string,
  ): Promise<void> {
    return this.writeArtifactRepublishBinding(id, (existing) => {
      if (!existing) return null;
      if (existing.grantId !== grantId || existing.reselectionRequired === true)
        return existing;
      const next = { ...existing, artifactTitle };
      delete next.refusedAt;
      return next;
    }).then(() => undefined);
  }

  /**
   * CAN-10634: a republish in a run of this automation was refused
   * (`notPublished` names why, for the person) or published or found
   * unchanged (`null`). A refusal still standing when the run's workflow
   * succeeds fails the run (`run-republish-refusals.ts` holds them). One
   * that arrives with no unsettled run to belong to, a late chat turn or a
   * step still running after its execution ended, is dropped, so it can't
   * fail a later run.
   */
  recordRunArtifactRepublish(
    activityId: string,
    executionId: string | undefined,
    notPublished: string | null,
  ): void {
    if (notPublished !== null) {
      const runs = this.file?.recentRuns ?? [];
      const belongs = runs.some(
        (run) =>
          run.activityId === activityId &&
          run.status === 'running' &&
          (executionId === undefined ||
            run.result?.pipelineExecutionId === undefined ||
            run.result.pipelineExecutionId === executionId),
      );
      if (this.file !== null && !belongs) return;
    }
    recordRunRepublishOutcome(activityId, executionId, notPublished);
  }

  /** Test seam: the hosted grant calls. */
  setArtifactRepublishGrantDeps(deps: ArtifactRepublishGrantDeps): void {
    this.grantDeps = deps;
  }

  /**
   * CAN-8019 (A6): sends owed revocations for the signed-in account and
   * drops each that succeeded or the server no longer knows. Never blocks a
   * write; at most one sweep runs, and without `force` at most once a minute.
   */
  retryGrantRevocations(
    options: { readonly force?: boolean } = {},
  ): Promise<void> {
    // A forced retry (sign-in, startup, a newly owed revocation) runs once
    // more after a sweep already in flight, which may have read less.
    if (this.grantRevocationSweep)
      return options.force === true
        ? this.grantRevocationSweep.then(() =>
            this.retryGrantRevocations(options),
          )
        : this.grantRevocationSweep;
    if (
      options.force !== true &&
      Date.now() - this.grantRevocationSweptAt < GRANT_REVOCATION_RETRY_MS
    )
      return Promise.resolve();
    const sweep = (async (): Promise<void> => {
      this.grantRevocationSweptAt = Date.now();
      const pending = [
        ...((await this.ensureFile()).pendingGrantRevocations ?? []),
      ];
      const done = new Set<string>();
      for (const entry of pending)
        if (
          (await revokeArtifactRepublishGrant(this.grantDeps, entry)) === 'done'
        ) {
          done.add(entry.grantId);
          for (const issue of this.grantIssueRevocations)
            issue.add(entry.grantId);
        }
      if (done.size === 0) return;
      await this.enqueueMutation(async () => {
        const file = await this.ensureFile();
        file.pendingGrantRevocations = (
          file.pendingGrantRevocations ?? []
        ).filter((entry) => !done.has(entry.grantId));
        await this.writeFile(file);
      });
    })()
      .catch((error: unknown) =>
        logMainProcessError('Failed to revoke republish grants', error),
      )
      .finally(() => {
        this.grantRevocationSweep = null;
      });
    this.grantRevocationSweep = sweep;
    return sweep;
  }

  private async updateUnguarded(
    request: AutomationUpdateRequest,
    authorize?: (activity: ScheduledActivity) => Promise<boolean>,
    callerContext?: WorkspaceContext,
    trusted: AutomationTrustedUpdate = {},
    clearArtifactRepublish = false,
    captureArtifactContent = false,
    /** The caller already runs inside the mutation queue. */
    queued = false,
  ): Promise<AutomationScheduleCommit> {
    if (!isRecord(request) || typeof request.id !== 'string') {
      return { ok: false, error: 'Automation id is required.' };
    }
    if (request.name !== undefined && request.name.trim() === '') {
      return {
        ok: false,
        error: 'Automation name must be a non-empty string.',
      };
    }
    if (request.enabled !== undefined && typeof request.enabled !== 'boolean') {
      return { ok: false, error: 'Automation enabled must be a boolean.' };
    }
    if (trusted.sharedBotUpdate === true && request.enabled !== false)
      return { ok: false, error: 'A shared Bot update turns a routine off.' };
    if (request.schedule !== undefined) {
      const scheduleError = validateAutomationTrigger(request.schedule);
      if (scheduleError) return { ok: false, error: scheduleError };
    }
    if (request.action !== undefined) {
      const actionError = validateAutomationActionForWrite(request.action);
      if (actionError) return { ok: false, error: actionError };
    }
    if (request.ifCommand !== undefined) {
      const ifCommandError = validateAutomationIfCommand(request.ifCommand);
      if (ifCommandError) return { ok: false, error: ifCommandError };
    }
    if (
      request.targetRequirement !== undefined &&
      request.targetRequirement !== null
    ) {
      const validation = validateSharedAutomationTargetRequirement(
        request.targetRequirement,
      );
      if (!validation.ok) return { ok: false, error: validation.error };
    }
    const dependenciesError = validateAutomationDependencies(
      request.dependencies,
      { allowNull: true },
    );
    if (dependenciesError) return { ok: false, error: dependenciesError };

    // CAN-6917: a cloud schedule's Trigger tab edits change its server
    // record, which is authoritative: what a row edits, nothing else.
    const cloudEdit = await this.cloudScheduleEditOf(request, trusted);
    if (cloudEdit !== null) {
      if (authorize && !(await authorize(cloudEdit.activity)))
        return { ok: false, error: 'Activity not found.' };
      if ('refusal' in cloudEdit)
        return { ok: false, error: cloudEdit.refusal };
      // CAN-9550: its record can't hold it for review.
      if (trusted.sharedBotUpdate === true)
        return { ok: false, error: WORKFLOW_RELEASE_FAILED };
      return this.updateCloudSchedule(
        request.id,
        cloudEdit.change,
        callerContext,
      );
    }

    // A regenerated pipeline stays only once the activity that runs it is
    // written; a refusal or failure before then puts it back (CAN-5465).
    const regeneration: { saved?: OwnedPipelineReplacement; written: boolean } =
      { written: false };
    const rollBackUnwritten = (): Promise<boolean> =>
      regeneration.saved && !regeneration.written
        ? rollBackOwnedPipeline(regeneration.saved)
        : Promise.resolve(true);
    const mutate = async (): Promise<AutomationScheduleCommit> => {
      const file = await this.ensureFile();
      const activity = file.activities.find((entry) => entry.id === request.id);
      if (!activity) return { ok: false, error: 'Activity not found.' };
      if (authorize && !(await authorize(cloneActivity(activity))))
        return { ok: false, error: 'Activity not found.' };
      // CAN-8147: a shared install never writes over a newer save.
      const installRefusal = scheduleInstallWriteRefusal(activity);
      if (installRefusal) return { ok: false, error: installRefusal };
      // CAN-9833: a held routine stays a chat routine, and only the person's
      // own editor turns it on. CAN-10514: of the stored revision that editor
      // showed (`reviewedRevision`). CAN-10697: and of the workflow text it
      // showed, read here under the workflow's schedule guard. Refused before
      // anything below writes.
      const holdRefusal = reviewHoldUpdateRefusal(
        activity,
        request,
        trusted.personEditor === true,
        storedWorkflowTextChecksum,
      );
      if (holdRefusal) return { ok: false, error: holdRefusal };
      // CAN-6183: the server record is authoritative for a cloud schedule,
      // and a location this version doesn't know is never rewritten here.
      if (!firesLocally(activity)) return locationRefusal(activity);
      const usageResumeAction = isUsageResumeAction(activity.action)
        ? activity.action
        : undefined;
      const requestedAction =
        trusted.sharedBotUpdate === true && request.action !== undefined
          ? sharedBotUpdateAction(activity.action, request.action)
          : request.action;
      if (usageResumeAction) {
        if (
          (request.schedule && request.schedule.kind !== 'one_time') ||
          (requestedAction &&
            (requestedAction.type !== 'worktree_session_prompt' ||
              requestedAction.purpose === 'scheduled_send' ||
              !isDeepStrictEqual(
                usageResumeTarget(requestedAction),
                usageResumeTarget(usageResumeAction),
              ))) ||
          request.ifCommand?.trim() ||
          request.dependencies ||
          request.targetRequirement ||
          request.installedFrom ||
          trusted.regeneratesOwnedPipeline
        ) {
          return {
            ok: false,
            error:
              'A pending usage check cannot change its chat or become another kind of schedule.',
          };
        }
      } else if (requestedAction && isUsageResumeAction(requestedAction)) {
        return {
          ok: false,
          error: 'Create a new schedule to wait for provider usage to clear.',
        };
      }
      // Only session prompts carry the agent sender; other types would drop it.
      if (
        activity.agentScheduledSend &&
        request.action &&
        request.action.type !== 'worktree_session_prompt'
      )
        return {
          ok: false,
          error:
            "An agent-scheduled message can't become another kind of schedule. Delete it and create a new one.",
        };
      if (
        trusted.regeneratesOwnedPipeline &&
        isActivityRunning(file, activity.id)
      )
        return { ok: false, error: ACTIVITY_RUNNING_RETRY };
      await assertAutomationContext(activity, callerContext);
      // Saved before the checks below, which read the pipeline it writes.
      if (trusted.regeneratesOwnedPipeline) {
        try {
          regeneration.saved = await trusted.regeneratesOwnedPipeline();
        } catch (error) {
          return {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          };
        }
        if (
          request.action === undefined ||
          !isDeepStrictEqual(
            normalizeAutomationAction(regeneration.saved.action),
            normalizeAutomationAction(request.action),
          )
        )
          return {
            ok: false,
            error: 'The workflow saved isn’t the one this schedule runs.',
          };
      }
      const turnsOn = request.enabled === true && !activity.enabled;
      let effectiveEnabled = request.enabled ?? activity.enabled;
      const normalizedRequestedAction = requestedAction
        ? usageResumeAction &&
          requestedAction.type === 'worktree_session_prompt'
          ? {
              ...requestedAction,
              purpose: usageResumeAction.purpose,
              resumeWhen: usageResumeAction.resumeWhen,
              usageResumeInterruption:
                usageResumeAction.usageResumeInterruption,
            }
          : normalizeAutomationAction(requestedAction)
        : undefined;
      // CAN-6065: retargeting is refused where a create is.
      const retargetedPipeline =
        normalizedRequestedAction === undefined
          ? undefined
          : scheduledUserPipelineId({ action: normalizedRequestedAction });
      const currentPipeline = scheduledUserPipelineId(activity);
      const startsTargeting =
        retargetedPipeline !== currentPipeline ? retargetedPipeline : undefined;
      // CAN-6065: an installed owner leaving the pipeline other schedules
      // run would take their install along; only Remove hands it on.
      if (
        normalizedRequestedAction !== undefined &&
        retargetedPipeline !== currentPipeline &&
        currentPipeline !== undefined &&
        installSuccessor(file.activities, activity, currentPipeline) !==
          undefined
      )
        return { ok: false, error: INSTALLED_OWNER_RETARGET_REFUSED };
      // CAN-10644: no write leaves a Bot's home schedule with another author,
      // whatever else it changes; checked with the author the write stores,
      // before anything below writes. A person's editor edit keeps the
      // stored author (`agentAuthor` undefined, CAN-5782), so they can still
      // rename, pause or retarget it; only an explicit clear (`null`) or
      // another agent's write is refused here.
      const storedAuthor =
        trusted.agentAuthor === null
          ? undefined
          : (trusted.agentAuthor ?? activity.agentAuthor);
      const botHomeRefusal = botHomeScheduleRefusal({
        action: normalizedRequestedAction ?? activity.action,
        ...(storedAuthor === undefined ? {} : { agentAuthor: storedAuthor }),
      });
      if (botHomeRefusal) return { ok: false, error: botHomeRefusal };
      if (startsTargeting !== undefined) {
        const refusal = addedScheduleRefusal(
          file.activities,
          startsTargeting,
          trusted.agentAuthor === null
            ? undefined
            : (trusted.agentAuthor ?? activity.agentAuthor),
        );
        if (refusal) return { ok: false, error: refusal };
        if (
          !(await hideOrchestratorPipelineForSchedule(
            file.activities,
            startsTargeting,
          ))
        )
          return { ok: false, error: WORKFLOW_RELEASE_FAILED };
      }
      const effectiveAction = normalizedRequestedAction ?? activity.action;
      // CAN-5782: an agent's update makes the agent the author, so the
      // target this fresh row keeps must declare `dispatch`, whatever the
      // patch changes.
      if (trusted.agentAuthor) {
        const refusal = agentDispatchTargetRefusal(effectiveAction);
        if (refusal) return { ok: false, error: refusal };
      }
      const sharedUpdateRebinds =
        request.installedFrom !== undefined &&
        normalizedRequestedAction !== undefined &&
        automationTargetBindingChanged(activity.action, effectiveAction);
      if (sharedUpdateRebinds) effectiveEnabled = false;
      const candidate = cloneActivity(activity);
      candidate.action = effectiveAction;
      candidate.enabled = effectiveEnabled;
      // Checked with the author the write stores, as it is persisted below.
      if (trusted.agentAuthor === null) delete candidate.agentAuthor;
      else if (trusted.agentAuthor) candidate.agentAuthor = trusted.agentAuthor;
      // CAN-5782: a schedule whose run values change is checked where they
      // now point.
      if (
        normalizedRequestedAction !== undefined &&
        !isDeepStrictEqual(
          scheduleInputsOf(normalizedRequestedAction),
          scheduleInputsOf(activity.action),
        )
      ) {
        const refusal =
          await this.workflowScheduleDestinationRefusal(candidate);
        if (refusal) return { ok: false, error: refusal };
      }
      // A pipeline with no project keeps the owner it was saved with, also
      // when it is converted from a project destination.
      const effectiveGlobal = isGlobalPipelineAutomationAction(effectiveAction);
      if (effectiveGlobal) candidate.executionContext ??= 'personal';
      if (request.targetRequirement !== undefined) {
        if (
          activity.installedFrom &&
          !request.installedFrom &&
          !trusted.restoresImpliedTargetRequirement
        ) {
          return {
            ok: false,
            error:
              'Apply the shared update to replace this workflow target requirement.',
          };
        }
        if (request.targetRequirement === null) {
          delete candidate.targetRequirement;
          if (activity.targetRequirement !== undefined)
            candidate.targetRequirementCleared = true;
        } else {
          candidate.targetRequirement = request.targetRequirement;
          delete candidate.targetRequirementCleared;
        }
      }
      // Clearing the agent author changes which trigger its runs use, so the
      // kept target and inputs are checked against the person's rules.
      const clearsAgentAuthor =
        trusted.agentAuthor === null && activity.agentAuthor !== undefined;
      if (
        request.action !== undefined ||
        request.targetRequirement !== undefined ||
        request.enabled === true ||
        clearsAgentAuthor
      ) {
        // One that stays on at the same target keeps the context it runs in;
        // one leaving "no project" is checked in the owner it keeps.
        const targetContext =
          !effectiveGlobal && isGlobalPipelineAutomationAction(activity.action)
            ? (activity.executionContext ?? 'personal')
            : activity.enabled &&
                effectiveEnabled &&
                sameAutomationDestination(
                  automationActionDestination(effectiveAction),
                  automationActionDestination(activity.action),
                )
              ? activity.executionContext
              : callerContext === undefined
                ? undefined
                : serializeWorkspaceContext(callerContext);
        const targetRefusal = await this.targetCompatibilityRefusal(
          candidate,
          targetContext,
        );
        if (targetRefusal) {
          if (turnsOn) this.logEnableRefusal(candidate, targetRefusal);
          return { ok: false, error: targetRefusal };
        }
      }
      const releaseTarget = effectiveEnabled
        ? reserveAutomationTargetStart(effectiveAction)
        : (): void => undefined;
      try {
        const scheduleActionOrNameChanged =
          request.schedule !== undefined ||
          request.action !== undefined ||
          request.name !== undefined;
        // Moving an automation that stays on to a different target binds it
        // again, just as turning it on does.
        const retargetsEnabledActivity =
          activity.enabled &&
          effectiveEnabled &&
          normalizedRequestedAction !== undefined &&
          !sameAutomationDestination(
            automationActionDestination(normalizedRequestedAction),
            automationActionDestination(activity.action),
          );
        // Leaving "no project" checks the new destination against the owner
        // it already has; ownership never moves silently.
        const keepsGlobalOwner =
          !effectiveGlobal &&
          normalizedRequestedAction !== undefined &&
          isGlobalPipelineAutomationAction(activity.action);
        // Turning an automation on rebinds it to the selected context, even
        // when create bound it already. A pipeline with no project keeps its
        // saved owner instead.
        const bindsExecutionContext =
          !effectiveGlobal &&
          (keepsGlobalOwner ||
            (request.enabled === true && !activity.enabled) ||
            retargetsEnabledActivity);
        const checksGlobalOwner =
          effectiveGlobal &&
          effectiveEnabled &&
          (turnsOn || normalizedRequestedAction !== undefined);
        const recapturesInstallContext =
          request.installedFrom !== undefined &&
          !isSameContextOwnedShare(
            activity.installedFrom,
            request.installedFrom,
          );
        // Capture before mutating the cached activity so a failure leaves it intact.
        const capturedContext =
          (bindsExecutionContext && !keepsGlobalOwner) ||
          (recapturesInstallContext &&
            isContextOwnedInstall(request.installedFrom))
            ? callerContext === undefined
              ? await captureBackgroundExecutionContext()
              : serializeWorkspaceContext(callerContext)
            : undefined;
        // Check the target this update leaves in place, before mutating.
        const bindingContext = keepsGlobalOwner
          ? (activity.executionContext ?? 'personal')
          : bindsExecutionContext && capturedContext !== undefined
            ? await bindingContextForAction(effectiveAction, capturedContext)
            : undefined;
        if (checksGlobalOwner) {
          const owner = await globalAutomationOwner(candidate.executionContext);
          const refusal =
            'error' in owner
              ? owner.error
              : await this.enablingBackgroundRefusal(candidate, owner.context);
          if (refusal) {
            if (turnsOn) this.logEnableRefusal(candidate, refusal);
            return { ok: false, error: refusal };
          }
        }
        if (bindingContext !== undefined) {
          const refusal = await automationContextRefusal(
            effectiveAction,
            bindingContext,
            retargetsEnabledActivity ? 'save' : 'enable',
          );
          if (refusal) {
            if (turnsOn) this.logEnableRefusal(activity, refusal);
            return { ok: false, error: refusal };
          }
        }
        if (bindsExecutionContext) {
          const candidate = cloneActivity(activity);
          candidate.action = effectiveAction;
          candidate.executionContext = bindingContext;
          if (
            request.installedFrom &&
            isContextOwnedInstall(request.installedFrom)
          ) {
            candidate.installedFrom = request.installedFrom;
            if (recapturesInstallContext)
              applyPublicInstallContext(candidate, capturedContext);
          }
          const refusal = await this.enablingBackgroundRefusal(
            candidate,
            bindingContext,
          );
          if (refusal) {
            if (turnsOn) this.logEnableRefusal(candidate, refusal);
            return { ok: false, error: refusal };
          }
        }
        // CAN-8174: the record as this update would store it, checked in
        // the queue before anything is released or written.
        if (trusted.botScheduleLimit) {
          const next = cloneActivity(activity);
          next.action = effectiveAction;
          next.enabled = effectiveEnabled;
          next.executionContext =
            bindingContext ??
            (effectiveGlobal
              ? candidate.executionContext
              : activity.executionContext);
          const limitRefusal = await this.botScheduleLimitRefusal(
            file.activities,
            next,
            activity,
          );
          if (limitRefusal) return { ok: false, error: limitRefusal };
        }
        if (
          trusted.writesHeldWorkflow &&
          !(await trusted.writesHeldWorkflow(file.activities, (id) =>
            isActivityRunning(file, id),
          ))
        )
          return { ok: false, error: WORKFLOW_RELEASE_FAILED };
        // CAN-5782: nothing can refuse the update past here.
        if (
          trusted.releasesOwnedPipeline &&
          !(await trusted.releasesOwnedPipeline.release())
        )
          return { ok: false, error: WORKFLOW_RELEASE_FAILED };
        // What the cache goes back to when the write below fails.
        const stored = cloneStoredActivity(activity);
        // Only after the refusal: a refused update records nothing.
        if (
          resourceContextEnabled() &&
          request.installedFrom &&
          !isContextOwnedInstall(request.installedFrom)
        ) {
          const detail = await getSharedAutomation(
            request.installedFrom.remoteId,
          );
          await recordResourceInstall('automations', detail, [activity.id]);
        }
        if (bindingContext !== undefined)
          activity.executionContext = bindingContext;
        else if (effectiveGlobal)
          activity.executionContext = candidate.executionContext;
        if (request.name !== undefined) activity.name = request.name.trim();
        // CAN-5727: a person's edit or switch ends a credits hold in this
        // same write, and a refusal from a run started before it holds
        // nothing. Only a held schedule or one with a run going has either
        // to record; any other edit leaves both alone.
        endCreditsHold(activity, file.recentRuns);
        const usageResumeEnabledValueChanged =
          usageResumeAction !== undefined &&
          (request.enabled !== undefined || sharedUpdateRebinds) &&
          activity.enabled !== effectiveEnabled;
        if (request.enabled !== undefined || sharedUpdateRebinds) {
          activity.enabled = effectiveEnabled;
          // BOTS-27: a schedule the person turns on again drops the reason
          // main turned it off for.
          if (effectiveEnabled) delete activity.disabledReason;
          // CAN-9833: the person's own turn-on (the only one the hold check
          // above lets through) clears the review hold in this same write.
          if (effectiveEnabled && request.enabled === true)
            delete activity.reviewHold;
          if (trusted.sharedBotUpdate === true)
            activity.reviewHold = SHARED_BOT_REVIEW_HOLD;
          this.enabledIntentRevisions.set(
            activity.id,
            (this.enabledIntentRevisions.get(activity.id) ?? 0) + 1,
          );
        }
        if (request.schedule !== undefined)
          activity.schedule = usageResumeAction
            ? capUsageResumeSchedule(
                request.schedule,
                Date.parse(activity.createdAt),
              )
            : request.schedule;
        const grantActionChanged =
          normalizedRequestedAction !== undefined &&
          !isDeepStrictEqual(
            normalizeAutomationAction(
              automationActionWithCurrentWorktreeReferences(activity.action),
            ),
            normalizeAutomationAction(
              automationActionWithCurrentWorktreeReferences(
                normalizedRequestedAction,
              ),
            ),
          );
        if (normalizedRequestedAction !== undefined) {
          const clearsSharedPipelineReview = sharedPipelineBindingChanged(
            activity.action,
            normalizedRequestedAction,
          );
          // CAN-8019 (A11): only the editor or an agent may change what a
          // bound automation does and keep its standing grant. Anyone else's
          // change drops the binding in this same write, which owes its
          // revocation. Both sides resolve saved worktree references: agent
          // writes arrive canonicalized to the UUID a stored legacy name
          // resolves to.
          if (
            trusted.artifactBinder !== true &&
            activity.artifactRepublish !== undefined &&
            grantActionChanged
          )
            delete activity.artifactRepublish;
          activity.action = normalizedRequestedAction;
          if (clearsSharedPipelineReview) {
            delete activity.sharedPipelineReview;
          }
        }
        if (request.targetRequirement !== undefined) {
          if (candidate.targetRequirement === undefined)
            delete activity.targetRequirement;
          else activity.targetRequirement = candidate.targetRequirement;
          if (candidate.targetRequirementCleared)
            activity.targetRequirementCleared = true;
          else delete activity.targetRequirementCleared;
        }
        if (request.ifCommand !== undefined) {
          if (request.ifCommand.trim().length > 0) {
            activity.ifCommand = request.ifCommand;
          } else {
            delete activity.ifCommand;
          }
        }
        if (clearArtifactRepublish) delete activity.artifactRepublish;
        if (request.dependencies !== undefined) {
          const dependencies =
            request.dependencies === null
              ? undefined
              : normalizeAutomationDependencies(request.dependencies);
          if (dependencies) activity.dependencies = dependencies;
          else delete activity.dependencies;
        }
        const previousInstalledFrom = activity.installedFrom;
        if (request.installedFrom !== undefined) {
          activity.installedFrom = request.installedFrom;
          if (recapturesInstallContext)
            applyPublicInstallContext(activity, capturedContext);
        }
        if (trusted.agentAuthor === null) delete activity.agentAuthor;
        else if (trusted.agentAuthor)
          activity.agentAuthor = trusted.agentAuthor;
        activity.updatedAt = nextActivityUpdateTime(activity.updatedAt);
        recordScheduleWrite(
          stored,
          activity,
          scheduleWriteAuthor(trusted),
          automationActionWithCurrentWorktreeReferences,
        );
        if (scheduleActionOrNameChanged || request.enabled !== undefined) {
          activity.nextRunAt = nextRunForEnabledActivity(
            activity,
            file,
            new Date(),
            { preserveExistingCronNextRun: false },
          );
        }
        if (!activity.enabled) {
          delete activity.nextRunAt;
        }
        // CAN-7228: an agent's edit takes back the runs a person's earlier
        // save made theirs, under the pipeline's guard and before the write,
        // which never lands without it.
        const editedPipeline = trusted.agentAuthor
          ? scheduledUserPipelineId(activity)
          : undefined;
        const takenBack =
          editedPipeline === undefined
            ? undefined
            : userPipelinePersonAuthorship(editedPipeline);
        let workflowContentHash: string | undefined;
        try {
          if (
            editedPipeline !== undefined &&
            !(await clearUserPipelinePersonAuthored(editedPipeline))
          )
            throw new Error(AGENT_SCHEDULE_AUTHOR_UNRECORDED);
          if (
            captureArtifactContent &&
            activity.action.type === 'worktree_pipeline'
          )
            workflowContentHash =
              await this.grantDeps.workflowContentHash(activity);
          await this.writeFile(file, {
            kind: 'update',
            activityId: activity.id,
          });
        } catch (error) {
          // Unwritten, the update isn't the activity: the cache keeps the
          // stored one, so a caller reading the list sees it didn't land.
          const index = file.activities.indexOf(activity);
          if (index !== -1) file.activities[index] = stored;
          if (error instanceof UnconfirmedAutomationCommit) throw error;
          await trusted.releasesOwnedPipeline?.restore();
          // An agent's edit that never landed takes nothing back.
          if (editedPipeline !== undefined && takenBack !== undefined)
            await restoreUserPipelinePersonAuthored(editedPipeline, takenBack);
          throw error;
        }
        regeneration.written = true;
        // Invalidate queued grants even if a later save restores this action.
        if (clearArtifactRepublish || grantActionChanged)
          this.grantGenerations.set(activity.id, Symbol());
        if (usageResumeAction) this.usageResumeEditTokens.set(activity, {});
        // Recorded once written, so a failed save changes nothing (CAN-8505).
        if (usageResumeEnabledValueChanged)
          this.usageResumeEnabledChanged.add(activity.id);
        if (startsTargeting !== undefined)
          await markSharedWorkflowPage(file.activities, startsTargeting);
        // CAN-7285: an update that saved a new bundled pipeline owns it; one
        // that moved off a `global` target lets its workflow show again.
        await reconcileInstalledPipelineOwner(file.activities, activity);
        this.surfaces?.onChange?.(await contextSnapshot(file));
        if (request.installedFrom !== undefined) {
          // Applying a shared update re-registers the new hash.
          const previous = automationSubscriptionSource(previousInstalledFrom);
          const next = automationSubscriptionSource(activity.installedFrom);
          if (
            previous &&
            (previous.remoteId !== next?.remoteId ||
              previous.sourceKind !== next?.sourceKind)
          )
            unregisterAutomationInstall(activity.id, previousInstalledFrom);
          registerAutomationInstall(activity);
        }
        const renamed =
          artifactRepublishGrantLabel(stored.name) !==
          artifactRepublishGrantLabel(activity.name);
        return {
          ok: true,
          activity: cloneActivity(activity),
          grantContext: {
            nameBefore: renamed ? stored.name : undefined,
            grantGeneration: this.grantGenerations.get(activity.id),
            workflowContentHash,
          },
        };
      } finally {
        releaseTarget();
      }
    };
    const commit = async (): Promise<AutomationScheduleCommit> => {
      // CAN-5782: the guards of the record's target as it is here, in the
      // queue, and of the one it moves to.
      const fresh = (await this.ensureFile()).activities.find(
        (activity) => activity.id === request.id,
      );
      return withScheduleGuards(
        [
          scheduleGuardPipelineId(fresh?.action),
          scheduleGuardPipelineId(request.action),
        ],
        async () => {
          try {
            const response = await mutate();
            if (!(await rollBackUnwritten()) && !response.ok)
              return {
                ...response,
                error: `${response.error} The previous workflow could not be restored.`,
              };
            return response;
          } catch (error) {
            if (error instanceof UnconfirmedAutomationCommit) throw error;
            if (!(await rollBackUnwritten()))
              throw Object.assign(
                new Error(
                  `${error instanceof Error ? error.message : String(error)} The previous workflow could not be restored.`,
                ),
                { cause: error },
              );
            throw error;
          }
        },
      );
    };
    return queued ? commit() : this.enqueueMutation(commit);
  }

  async delete(
    request: AutomationDeleteRequest,
    authorize?: (activity: ScheduledActivity) => Promise<boolean>,
    callerContext?: WorkspaceContext,
    provenance: WorkflowProvenanceAuthor | null = DESKTOP_SCHEDULE_AUTHOR,
  ): Promise<AutomationMutationResponse> {
    if (!isRecord(request) || typeof request.id !== 'string') {
      return { ok: false, error: 'Automation id is required.' };
    }
    if (
      request.pendingUsageLimitResumeOnly !== undefined &&
      typeof request.pendingUsageLimitResumeOnly !== 'boolean'
    )
      return { ok: false, error: 'Invalid pending resume delete condition.' };
    return this.enqueueMutation(async () => {
      const file = await this.ensureFile();
      if (authorize) {
        const current = file.activities.find(
          (entry) => entry.id === request.id,
        );
        if (!current || !(await authorize(cloneActivity(current))))
          return { ok: false, error: 'Activity not found.' };
      }
      // CAN-5782: Delete on a workflow's Library row removes the whole
      // workflow in this one mutation, so no run starts and no schedule
      // changes between its parts.
      const requested = file.activities.find(
        (entry) => entry.id === request.id,
      );
      if (
        request.pendingUsageLimitResumeOnly &&
        (!requested ||
          requested.action.type !== 'worktree_session_prompt' ||
          requested.action.purpose !== 'usage_limit_resume' ||
          requested.schedule.kind !== 'one_time' ||
          isActivityRunning(file, request.id) ||
          !nextRunForEnabledActivity(requested, file, new Date()))
      )
        return { ok: false, error: USAGE_RESUME_NOT_PENDING };
      const workflowPipelineId =
        request.workflow === true && requested !== undefined
          ? scheduledUserPipelineId(requested)
          : undefined;
      if (requested !== undefined && workflowPipelineId !== undefined)
        return await this.deleteWorkflowPage(
          file,
          requested,
          workflowPipelineId,
          authorize,
          callerContext,
          provenance,
        );
      // CAN-9550: a workflow held for review never stays with no schedule.
      const held =
        requested === undefined
          ? undefined
          : heldWorkflowDelete(
              file.activities,
              requested,
              request.keepPipeline === true,
            );
      if (held?.way === 'refuse')
        return { ok: false, error: REVIEW_HOLD_DELETE_MESSAGE };
      if (requested !== undefined && held !== undefined)
        return await this.deleteWorkflowPage(
          file,
          requested,
          held.pipelineId,
          authorize,
          callerContext,
          provenance,
        );
      if (isActivityRunning(file, request.id)) {
        return {
          ok: false,
          error:
            'Activity is running. Disable it now and delete it after the run finishes.',
        };
      }
      const index = file.activities.findIndex(
        (entry) => entry.id === request.id,
      );
      if (index === -1) return { ok: false, error: 'Activity not found.' };
      await assertAutomationContext(file.activities[index], callerContext);
      // CAN-6183: a cloud schedule goes server-side first, so it never
      // keeps firing there once its record is gone here.
      const cloudRefusal = await this.deleteCloudRecord(file.activities[index]);
      if (cloudRefusal !== null) return { ok: false, error: cloudRefusal };
      // CAN-5782: Remove on a workflow page's last schedule may keep its
      // pipeline, unless its package binding can't outlive the record.
      const keep = keptWorkflowPipeline(
        file.activities,
        file.activities[index],
        request.keepPipeline === true,
      );
      if (keep?.refusal) return { ok: false, error: keep.refusal };
      const target = file.activities[index];
      const owned = ownedPipelineId(target);
      // CAN-6065: an installed owner hands its install and owner marker to a
      // schedule that stays, before it goes; one that didn't land refuses.
      const successor =
        owned === undefined
          ? undefined
          : installSuccessor(file.activities, target, owned);
      const handoff =
        successor === undefined || owned === undefined
          ? undefined
          : await handOffInstall(target, successor, owned);
      if (successor !== undefined && handoff === undefined)
        return { ok: false, error: WORKFLOW_RELEASE_FAILED };
      // CAN-5782: a pipeline that stays is released before its owner goes,
      // so its hiding facts are durable first; one that didn't persist
      // refuses the delete.
      if (
        handoff === undefined &&
        owned !== undefined &&
        (keep !== undefined ||
          isSharedByOtherSchedules(file.activities, target, owned)) &&
        !(await releaseOwnedPipeline(target, owned, keep?.lastScheduleValues))
      )
        return { ok: false, error: WORKFLOW_RELEASE_FAILED };
      // The last schedule's values, on a page it didn't own, persist before
      // the record that holds them goes.
      if (
        keep !== undefined &&
        owned === undefined &&
        !(await keepLastScheduleValues(
          keep.pipelineId,
          keep.lastScheduleValues,
        ))
      )
        return { ok: false, error: WORKFLOW_RELEASE_FAILED };
      // What the cache goes back to when the write below fails.
      const storedSuccessor =
        successor === undefined ? undefined : cloneStoredActivity(successor);
      const storedRuns = file.recentRuns;
      const storedHistory = file.removedScheduleHistory;
      if (successor !== undefined) {
        successor.installedFrom = structuredClone(target.installedFrom);
        if (target.publicInstallContext !== undefined)
          successor.publicInstallContext = target.publicInstallContext;
        else delete successor.publicInstallContext;
        // An owner names its pipeline's source, as ownership reads it; one
        // that omits it would hand nothing on when it is removed in turn.
        if (successor.action.type === 'worktree_pipeline')
          successor.action = { ...successor.action, pipelineSource: 'user' };
        successor.updatedAt = nextActivityUpdateTime(successor.updatedAt);
      }
      const [activity] = file.activities.splice(index, 1);
      if (provenance)
        file.removedScheduleHistory = archiveScheduleHistory(
          storedHistory,
          [activity],
          provenance,
        );
      file.recentRuns = file.recentRuns.filter(
        (run) => run.activityId !== request.id,
      );
      try {
        await this.persistAndNotify(file, {
          kind: 'delete',
          activityId: activity.id,
        });
      } catch (error) {
        if (error instanceof UnconfirmedAutomationCommit) throw error;
        if (successor !== undefined && storedSuccessor !== undefined) {
          file.activities[file.activities.indexOf(successor)] = storedSuccessor;
        }
        file.activities.splice(index, 0, activity);
        file.recentRuns = storedRuns;
        file.removedScheduleHistory = storedHistory;
        await handoff?.undo();
        throw error;
      }
      this.enabledIntentRevisions.delete(activity.id);
      this.grantGenerations.delete(activity.id);
      // The install's subscription names the schedule that holds it first,
      // so it never reads as uninstalled in between.
      if (successor !== undefined) registerAutomationInstall(successor);
      await this.cleanUpDeletedActivity(activity);
      // A converted chat automation's own pipeline goes with it (CAN-4551),
      // unless another schedule runs it or Remove keeps it (CAN-5782).
      // Released above when it stays; otherwise deleted with its owner.
      await deleteOwnedPipeline(activity);
      return { ok: true, activity: cloneActivity(activity) };
    });
  }

  /** What a deleted record leaves behind once its deletion is durable. */
  private async cleanUpDeletedActivity(
    activity: ScheduledActivity,
  ): Promise<void> {
    unregisterAutomationInstall(activity.id, activity.installedFrom);
    await removeAutomationCapabilityPackageInstall(activity.id).catch(
      () => undefined,
    );
    await this.archive.deleteActivityArchive(activity.id).catch((error) => {
      // The activity deletion is already durable. Keep an orphaned archive
      // rather than turning a cleanup failure into history loss; startup
      // retention maintenance can safely age its records out.
      logMainProcessError(
        'Failed to delete orphaned automation run archive',
        error,
      );
    });
  }

  /**
   * Deletes a workflow (CAN-5782), inside the caller's mutation: every
   * schedule that runs `pipelineId`, and the pipeline. A schedule the caller
   * can't reach, or one that is running, refuses it before anything
   * changes. The pipeline goes first, so a refusal there leaves the
   * schedules as they were; once it is gone, the schedules go too.
   */
  private async deleteWorkflowPage(
    file: AutomationsFile,
    requested: ScheduledActivity,
    pipelineId: string,
    authorize: ((activity: ScheduledActivity) => Promise<boolean>) | undefined,
    callerContext: WorkspaceContext | undefined,
    provenance: WorkflowProvenanceAuthor | null,
  ): Promise<AutomationMutationResponse> {
    // A sourceless schedule tied to a project may run its project's workflow
    // of that ID instead: it goes only when it runs this one, and stays when
    // that can't be told (CAN-5782). The owner the pipeline names is its own.
    // One tied to a project whose workflow of that ID is missing falls back
    // to this one, so it goes too.
    const owner = pipelineOwnerRecord(file.activities, pipelineId);
    const listed = new Set(pipelineSchedules(file.activities, pipelineId));
    const schedules: ScheduledActivity[] = [];
    for (const schedule of file.activities) {
      const { action } = schedule;
      const candidate =
        listed.has(schedule) ||
        (action.type === 'worktree_pipeline' &&
          action.pipelineSource === undefined &&
          action.pipelineId === pipelineId);
      if (!candidate) continue;
      if (
        schedule === owner ||
        (await this.sourcelessScheduleRuns(schedule)) === 'stored'
      )
        schedules.push(schedule);
    }
    for (const schedule of schedules) {
      if (authorize && !(await authorize(cloneActivity(schedule))))
        return { ok: false, error: 'Activity not found.' };
      await assertAutomationContext(schedule, callerContext);
    }
    if (schedules.some((schedule) => isActivityRunning(file, schedule.id)))
      return { ok: false, error: WORKFLOW_DELETE_RUNNING };
    // CAN-6183: cloud schedules go server-side before anything here. One
    // that fails stops the delete; a stub whose record went stays, unfired.
    for (const schedule of schedules) {
      const cloudRefusal = await this.deleteCloudRecord(schedule);
      if (cloudRefusal !== null) return { ok: false, error: cloudRefusal };
    }
    const [{ deleteUserPipeline }, { AUTOMATION_PIPELINE_CALLER }] =
      await Promise.all([
        import('../canopy-runtime/pipeline-definition-dispatch'),
        import('./chat-automation-conversion'),
      ]);
    const deleted = await deleteUserPipeline(
      pipelineId,
      null,
      AUTOMATION_PIPELINE_CALLER,
    );
    if (!deleted.success) {
      logMainProcessError('Failed to delete a workflow page', {
        operation: 'delete-workflow-page',
      });
      // A delete that committed before a cleanup step failed is still a
      // delete: its schedules go too, rather than run a missing pipeline.
      if (pipelineStore.getStoredPipelineBySource('user', pipelineId).success)
        return { ok: false, error: WORKFLOW_DELETE_FAILED };
    }
    // What each schedule ran when the delete chose it: a retry removes only
    // a schedule that still runs it, never one an edit moved meanwhile.
    const targets = new Map(
      schedules.map((schedule) => [
        schedule.id,
        workflowScheduleTarget(schedule),
      ]),
    );
    try {
      await this.removeWorkflowSchedules(
        file,
        schedules,
        pipelineId,
        provenance,
      );
    } catch (error) {
      // The workflow is gone in its own store, so its schedules must not
      // stay: removing them is owed, again once state reads, as long as the
      // workflow stays deleted.
      this.retrySettlementLater(`workflow-delete:${pipelineId}`, () =>
        this.enqueueMutation(async () => {
          if (
            pipelineStore.getStoredPipelineBySource('user', pipelineId).success
          )
            return;
          const current = await this.ensureFile();
          // An edit can also move a sourceless schedule onto its project's
          // workflow (a repository or filename change): look again where
          // its fire looks, as the delete did.
          const currentOwner = pipelineOwnerRecord(
            current.activities,
            pipelineId,
          );
          const left: ScheduledActivity[] = [];
          let unresolved = false;
          for (const entry of current.activities) {
            if (
              !targets.has(entry.id) ||
              targets.get(entry.id) !== workflowScheduleTarget(entry)
            )
              continue;
            const runs =
              entry === currentOwner
                ? 'stored'
                : await this.sourcelessScheduleRuns(entry);
            if (runs === 'stored') left.push(entry);
            else if (runs === 'unknown') unresolved = true;
          }
          if (left.length > 0)
            await this.removeWorkflowSchedules(
              current,
              left,
              pipelineId,
              provenance,
            );
          // Where a schedule runs couldn't be read: it may still run the
          // deleted workflow, so its removal stays owed for the next load.
          if (unresolved)
            throw new CanopyOperationError({
              kind: 'unavailable',
              message:
                'Could not tell whether a schedule still runs the deleted workflow.',
              retry: { kind: 'never' },
            });
        }),
      );
      throw error;
    }
    return { ok: true, activity: cloneActivity(requested) };
  }

  /** Removes a deleted workflow's schedules and their runs in one write. */
  private async removeWorkflowSchedules(
    file: AutomationsFile,
    schedules: readonly ScheduledActivity[],
    pipelineId: string,
    provenance: WorkflowProvenanceAuthor | null,
  ): Promise<void> {
    const ids = new Set(schedules.map((schedule) => schedule.id));
    const { activities, recentRuns, removedScheduleHistory } = file;
    file.activities = activities.filter((entry) => !ids.has(entry.id));
    file.recentRuns = recentRuns.filter((run) => !ids.has(run.activityId));
    if (provenance)
      file.removedScheduleHistory = archiveScheduleHistory(
        removedScheduleHistory,
        schedules,
        provenance,
        pipelineId,
      );
    try {
      await this.persistAndNotify(file);
    } catch (error) {
      // Memory follows disk, which still has the schedules.
      file.activities = activities;
      file.recentRuns = recentRuns;
      file.removedScheduleHistory = removedScheduleHistory;
      throw error;
    }
    for (const id of ids) {
      this.enabledIntentRevisions.delete(id);
      this.grantGenerations.delete(id);
    }
    for (const schedule of schedules)
      await this.cleanUpDeletedActivity(schedule);
  }

  /**
   * Replaces a chat automation's action with the owned pipeline `save`
   * stores (CAN-4551), in one write. The automation keeps its ID, name,
   * trigger, gate command, enabled state and agent author. When the rewrite
   * fails after the pipeline is saved, the pipeline is rolled back. With
   * `expectedUpdatedAt`, only that revision converts: one another write
   * changed meanwhile is left as it is.
   */
  async replaceWithOwnedPipeline(
    activityId: string,
    save: (activity: ScheduledActivity) => Promise<OwnedPipelineReplacement>,
    options: { expectedUpdatedAt?: string } = {},
  ): Promise<OwnedPipelineReplaceResponse> {
    return this.enqueueMutation<OwnedPipelineReplaceResponse>(async () => {
      const file = await this.ensureFile();
      const index = file.activities.findIndex(
        (entry) => entry.id === activityId,
      );
      const activity = file.activities[index];
      if (!activity)
        return {
          ok: false,
          error: 'Activity not found.',
          failure: { stage: 'not_found' },
        };
      if (
        options.expectedUpdatedAt !== undefined &&
        activity.updatedAt !== options.expectedUpdatedAt
      )
        return {
          ok: false,
          error: 'This workflow changed while it was being converted.',
          failure: { stage: 'changed' },
        };
      if (isUsageResumeAction(activity.action)) {
        const error = new Error(
          'A pending usage check cannot become a workflow.',
        );
        return {
          ok: false,
          error: error.message,
          failure: { stage: 'save', cause: error },
        };
      }
      if (isActivityRunning(file, activityId))
        return {
          ok: false,
          error: ACTIVITY_RUNNING_RETRY,
          failure: { stage: 'activity_running' },
        };
      let replacement: OwnedPipelineReplacement;
      try {
        replacement = await save(cloneActivity(activity));
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
          failure: { stage: 'save', cause: error },
        };
      }
      const converted: ScheduledActivity = {
        ...cloneStoredActivity(activity),
        action: replacement.action,
        executionContext:
          activity.executionContext ?? replacement.executionContext,
        updatedAt: nextActivityUpdateTime(activity.updatedAt),
      };
      // A global pipeline takes no run restriction; `save` checked it is the
      // one the chat action implies, which converting back restores.
      delete converted.targetRequirement;
      recordScheduleWrite(
        activity,
        converted,
        CONVERSION_SCHEDULE_AUTHOR,
        automationActionWithCurrentWorktreeReferences,
      );
      try {
        file.activities[index] = converted;
        await this.writeFile(file);
      } catch (error) {
        file.activities[index] = activity;
        if (error instanceof UnconfirmedAutomationCommit) throw error;
        const restored = await rollBackOwnedPipeline(replacement);
        const message = error instanceof Error ? error.message : String(error);
        return {
          ok: false,
          error: restored
            ? message
            : `${message} The previous workflow could not be restored.`,
          failure: { stage: 'automations_write' },
        };
      }
      // A capability package install keeps matching what it now shows.
      await repinConvertedPackageInstall(activity, converted);
      // The stored automation now runs the pipeline, so a failed
      // notification keeps both; the next change republishes.
      try {
        this.surfaces?.onChange?.(await contextSnapshot(file));
      } catch (error) {
        logMainProcessError('Failed to publish a converted automation', error);
      }
      return { ok: true, activity: cloneActivity(converted) };
    });
  }

  async getActivityRemoteMetadata(
    activityId: string,
  ): Promise<Readonly<AutomationRemoteMetadata> | undefined> {
    return this.enqueueMutation(async () => {
      const file = await this.ensureFile();
      return file.activities.find((entry) => entry.id === activityId)?.remote;
    });
  }

  /**
   * Write the author-side share link after a successful cloud write. A kept
   * audience change supplies the pre-request link so it can only refresh that
   * link, never replace or recreate it after a concurrent local mutation.
   */
  async setActivityRemoteMetadata(
    activityId: string,
    remote: AutomationRemoteMetadata,
    expectedRemote?: Readonly<AutomationRemoteMetadata>,
  ): Promise<boolean> {
    return this.enqueueMutation(async () => {
      const file = await this.ensureFile();
      const activity = file.activities.find((entry) => entry.id === activityId);
      if (!activity) return false;
      const nextRemote = { ...remote };
      if (expectedRemote !== undefined) {
        const current = activity.remote;
        if (current !== expectedRemote || current.remoteId !== remote.remoteId)
          return false;
        if (
          current.contentHash === remote.contentHash &&
          current.localContentHash !== undefined
        ) {
          nextRemote.localContentHash = current.localContentHash;
        } else {
          delete nextRemote.localContentHash;
        }
      }
      activity.remote = nextRemote;
      await this.persistAndNotify(file);
      return true;
    });
  }

  /**
   * Clear the author-side share link from every activity pointing at the
   * given server-side shared resource after an unshare. Returns the number of
   * activities cleared.
   */
  async clearActivityRemoteMetadataByRemoteId(
    remoteId: string,
  ): Promise<number> {
    return this.enqueueMutation(async () => {
      const file = await this.ensureFile();
      let clearedCount = 0;
      for (const activity of file.activities) {
        if (activity.remote?.remoteId !== remoteId) continue;
        delete activity.remote;
        clearedCount += 1;
      }
      if (clearedCount > 0) {
        await this.persistAndNotify(file);
      }
      return clearedCount;
    });
  }

  async approveSharedPipelineReview(
    request: ApproveAutomationSharedPipelineReviewRequest,
    provenance: WorkflowProvenanceAuthor = DESKTOP_SCHEDULE_AUTHOR,
  ): Promise<ApproveAutomationSharedPipelineReviewResponse> {
    if (!isRecord(request) || typeof request.id !== 'string') {
      return { ok: false, error: 'Automation id is required.' };
    }
    if (request.runNow !== undefined && typeof request.runNow !== 'boolean') {
      return { ok: false, error: 'runNow must be a boolean.' };
    }

    const prepared = await this.enqueueMutation(async () => {
      const activity = (await this.ensureFile()).activities.find(
        (entry) => entry.id === request.id,
      );
      if (!activity)
        return { ok: false as const, error: 'Activity not found.' };
      await assertAutomationContext(activity);
      const action = activity.action;
      if (
        action.type !== 'worktree_pipeline' ||
        action.pipelineSource !== 'shared' ||
        !action.sharedPipeline?.remoteId
      ) {
        return {
          ok: false as const,
          error: 'Activity does not use a shared workflow.',
        };
      }
      if (!activity.sharedPipelineReview) {
        return {
          ok: false as const,
          error: 'This schedule does not need workflow review.',
        };
      }
      if (
        activity.sharedPipelineReview.remoteId !==
        action.sharedPipeline.remoteId
      ) {
        return {
          ok: false as const,
          error: 'This schedule changed while the workflow was reviewed.',
        };
      }
      return {
        ok: true as const,
        remoteId: action.sharedPipeline.remoteId,
        reviewDetectedAt: activity.sharedPipelineReview.detectedAt,
      };
    });
    if (!prepared.ok) return prepared;

    try {
      await verifySharedPipelineAutomationInstallPin(
        prepared.remoteId,
        request.installPin,
      );
    } catch (error) {
      if (error instanceof SharedPipelinePinMismatchError) {
        return {
          ok: false,
          error: 'This workflow was updated again, so take another look.',
        };
      }
      return { ok: false, error: getErrorMessage(error) };
    }

    const approved = await this.enqueueMutation(async () => {
      const file = await this.ensureFile();
      const activity = file.activities.find((entry) => entry.id === request.id);
      if (!activity)
        return { ok: false as const, error: 'Activity not found.' };
      const action = activity.action;
      if (
        action.type !== 'worktree_pipeline' ||
        action.pipelineSource !== 'shared' ||
        action.sharedPipeline?.remoteId !== prepared.remoteId ||
        activity.sharedPipelineReview?.detectedAt !== prepared.reviewDetectedAt
      ) {
        return {
          ok: false as const,
          error: 'This schedule changed while the workflow was reviewed.',
        };
      }
      const candidate = cloneActivity(activity);
      candidate.action = {
        ...action,
        sharedPipeline: {
          ...action.sharedPipeline,
          installPin: request.installPin,
        },
      };
      const targetRefusal = await this.targetCompatibilityRefusal(candidate);
      if (targetRefusal) return { ok: false as const, error: targetRefusal };
      const stored = cloneStoredActivity(activity);
      const approvalTime = new Date();
      const consumedOneTimeReviewSlot =
        activity.schedule.kind === 'one_time' &&
        (activity.lastScheduledFor === activity.schedule.runAt ||
          Date.parse(activity.schedule.runAt) <= approvalTime.getTime());
      action.sharedPipeline.installPin = request.installPin;
      delete activity.sharedPipelineReview;
      // CAN-5727: the approved revision may no longer bill AI Credits, and a
      // run of the earlier one must not hold the schedule again.
      endCreditsHold(activity, file.recentRuns);
      const existingNextRunAt = activity.nextRunAt;
      const existingNextRunTime = existingNextRunAt
        ? Date.parse(existingNextRunAt)
        : Number.NaN;
      if (consumedOneTimeReviewSlot) {
        delete activity.nextRunAt;
      } else if (
        activity.schedule.kind === 'cron' &&
        existingNextRunAt &&
        Number.isFinite(existingNextRunTime) &&
        existingNextRunTime <= approvalTime.getTime()
      ) {
        activity.lastScheduledFor = existingNextRunAt;
        activity.nextRunAt = computeNextAfterScheduledWindow(
          activity,
          existingNextRunAt,
          approvalTime,
        );
      } else {
        activity.nextRunAt = nextRunForEnabledActivity(
          activity,
          file,
          approvalTime,
          { preserveExistingCronNextRun: true },
        );
      }
      if (
        activity.schedule.kind === 'one_time' &&
        activity.nextRunAt === undefined
      ) {
        activity.enabled = false;
      }
      activity.updatedAt = nextActivityUpdateTime(activity.updatedAt);
      recordScheduleEdit(
        stored,
        activity,
        provenance,
        automationActionWithCurrentWorktreeReferences,
      );
      try {
        await this.persistAndNotify(file);
      } catch (error) {
        // The persisted pin and pending review are still current after a
        // failed replacement. Restore the history with them so approval can retry.
        const index = file.activities.indexOf(activity);
        if (index !== -1) file.activities[index] = stored;
        throw error;
      }
      return { ok: true as const, activity: cloneActivity(activity) };
    });
    if (!approved.ok || request.runNow !== true) return approved;

    try {
      const run = await this.runNow({ id: request.id });
      return run.ok
        ? { ...run, activity: approved.activity }
        : { ok: true, activity: approved.activity, runError: run.error };
    } catch (error) {
      return {
        ok: true,
        activity: approved.activity,
        runError: getErrorMessage(error),
      };
    }
  }

  async runNow(
    request: AutomationRunNowRequest,
    authorize?: (activity: ScheduledActivity) => Promise<boolean>,
    callerContext?: WorkspaceContext,
    /**
     * An agent asked for it (`automation.run_now`): it runs only as
     * `dispatch`, carrying the calling turn's Bot mode origins (CAN-10162).
     */
    caller?: {
      readonly agent: true;
      readonly botModeOrigins?: StoredBotModeOrigins;
    },
  ): Promise<AutomationMutationResponse> {
    if (!isRecord(request) || typeof request.id !== 'string') {
      return { ok: false, error: 'Automation id is required.' };
    }
    const prepared = await this.enqueueMutation(async () => {
      const file = await this.ensureFile();
      const activity = file.activities.find((entry) => entry.id === request.id);
      if (!activity)
        return { ok: false as const, error: 'Activity not found.' };
      if (authorize && !(await authorize(cloneActivity(activity))))
        return { ok: false as const, error: 'Activity not found.' };
      await assertAutomationContext(activity, callerContext);
      // CAN-6183: a cloud schedule runs where it is stored.
      if (!firesLocally(activity)) return locationRefusal(activity);
      if (activity.sharedPipelineReview) {
        return {
          ok: false as const,
          error: SHARED_PIPELINE_REVIEW_MESSAGE,
        };
      }
      // CAN-9833: the native dispatch check below refuses it too; this says why.
      if (isReviewHeld(activity))
        return { ok: false as const, error: reviewHoldRunMessage(activity) };
      if (this.isActivityHeldFailClosed(file.activities, activity))
        return { ok: false as const, error: SCHEDULE_FAIL_CLOSED_RUN_MESSAGE };
      if (isActivityRunning(file, activity.id)) {
        return {
          ok: false as const,
          error: 'Activity is already running.',
        };
      }
      // A convertible chat automation runs only as its workflow (deferred
      // item 2). One that hasn't converted is refused before a run exists, so
      // the refusal can't spend an occurrence the due check is holding.
      if (refusesNativeChatDispatch(activity)) {
        logMainProcessError(
          'A convertible chat automation reached the native chat dispatch',
          {
            operation: 'dispatch-unconverted-chat-automation',
            actionType: activity.action.type,
          },
        );
        return {
          ok: false as const,
          error: UNCONVERTED_CHAT_AUTOMATION_MESSAGE,
        };
      }
      // An automation that's on runs in the context saved when it was turned
      // on. One that's off (whatever it saved is left over from the last time
      // it was on) or was never turned on runs where turning it on would bind
      // it. Either way, refuse before a run exists.
      // A pipeline with no project always runs as its saved owner.
      const globalOwner = isGlobalPipelineAutomationAction(activity.action)
        ? await globalAutomationOwner(activity.executionContext)
        : undefined;
      if (globalOwner && 'error' in globalOwner)
        return { ok: false as const, error: globalOwner.error };
      const savedContext = globalOwner
        ? globalOwner.context
        : activity.enabled
          ? activity.executionContext
          : undefined;
      const selectedContext =
        savedContext === undefined
          ? callerContext === undefined
            ? await captureBackgroundExecutionContext()
            : serializeWorkspaceContext(callerContext)
          : undefined;
      const executionContext =
        savedContext ??
        (selectedContext === undefined
          ? undefined
          : await bindingContextForAction(activity.action, selectedContext));
      let refusal: string | null;
      if (globalOwner) {
        refusal = null;
      } else if (savedContext === undefined) {
        refusal = await automationContextRefusal(
          activity.action,
          executionContext,
          'run',
        );
      } else {
        const mismatch = await describeAutomationContextMismatch(
          activity.action,
          executionContext,
        );
        // It keeps its saved context until it's turned off and on again.
        refusal = mismatch
          ? backgroundExecutionDeniedMessage('context-mismatch', {
              mismatch,
              stillOn: true,
            })
          : null;
      }
      if (refusal) return { ok: false as const, error: refusal };
      // Context checks above await and may have yielded to a rollback hold.
      if (this.isActivityHeldFailClosed(file.activities, activity))
        return { ok: false as const, error: SCHEDULE_FAIL_CLOSED_RUN_MESSAGE };
      const releaseTarget = reserveAutomationTargetStart(activity.action);
      let startedRunId: string | undefined;
      try {
        const now = new Date().toISOString();
        const run = this.createRun(activity, now, 'manual', executionContext);
        startedRunId = run.id;
        this.liveRuns.add(run.id);
        this.openCancellableWindow(activity, run);
        file.recentRuns.unshift(run);
        file.recentRuns = trimRecentRuns(file.recentRuns);
        await this.persistAndNotify(file);
        this.admittedRunResponses.set(run.id, cloneRun(run));
        await this.archive.appendRun(run).catch((error) => {
          logMainProcessError(
            'Failed to archive initial automation run',
            error,
          );
        });
        return {
          ok: true as const,
          activityId: activity.id,
          runId: run.id,
          enabledIntentRevision:
            this.enabledIntentRevisions.get(activity.id) ?? 0,
          releaseTarget,
        };
      } catch (error) {
        releaseTarget();
        // A start whose save is unknown is not live: core-daemon ends it.
        if (startedRunId) this.liveRuns.delete(startedRunId);
        throw error;
      }
    });
    if (!prepared.ok) return prepared;
    const agentRun = caller?.agent === true;
    if (agentRun)
      this.agentRunActivities.set(
        prepared.activityId,
        (this.agentRunActivities.get(prepared.activityId) ?? 0) + 1,
      );
    if (caller?.botModeOrigins !== undefined)
      this.runNowBotModeOrigins.set(prepared.runId, caller.botModeOrigins);
    try {
      let run: ScheduledActivityRun | null;
      try {
        run = await this.finishRun(
          prepared.activityId,
          prepared.runId,
          prepared.enabledIntentRevision,
          true,
        );
      } catch (error) {
        // A failure, busy skip or refusal completes in finishRun's catch,
        // so its refused settlement throws here: answer with the run its
        // first owed outcome left, as a completion from the try does.
        if (!this.owesCompletion(prepared.runId)) throw error;
        run = await this.heldRun(prepared.activityId, prepared.runId);
        if (!run) throw error;
      }
      if (!run) return { ok: false, error: 'Run was not found.' };
      // CAN-5782: a schedule refusal (a skipped run with no gate reason) is
      // an error to whoever asked for the run, not a run that happened; the
      // history keeps the skipped record.
      if (run.status === 'skipped' && run.skipReason === undefined)
        return {
          ok: false,
          error: run.error ?? 'This workflow could not run.',
        };
      return { ok: true, run: cloneRun(run) };
    } finally {
      this.runNowBotModeOrigins.delete(prepared.runId);
      // Only the agent run that counted itself uncounts itself.
      if (agentRun) {
        const remaining =
          (this.agentRunActivities.get(prepared.activityId) ?? 1) - 1;
        if (remaining > 0)
          this.agentRunActivities.set(prepared.activityId, remaining);
        else this.agentRunActivities.delete(prepared.activityId);
      }
      this.admittedRunResponses.delete(prepared.runId);
      prepared.releaseTarget();
    }
  }

  async cancelRun(
    request: AutomationCancelRunRequest,
  ): Promise<AutomationMutationResponse> {
    if (!isRecord(request) || typeof request.runId !== 'string') {
      return { ok: false, error: 'Run id is required.' };
    }
    return this.enqueueMutation(async () => {
      const controller = this.cancellableRuns.get(request.runId);
      const file = await this.ensureFile();
      const run = file.recentRuns.find((entry) => entry.id === request.runId);
      if (!run) return { ok: false, error: 'Run not found.' };
      const activity = file.activities.find(
        (entry) => entry.id === run.activityId,
      );
      if (resourceContextEnabled()) {
        if (!activity) return { ok: false, error: 'Run not found.' };
        await assertAutomationContext(activity);
      }
      if (
        run.status !== 'running' ||
        !run.cancellable ||
        !controller ||
        controller.signal.aborted
      ) {
        return { ok: false, error: 'Run can no longer be canceled.' };
      }
      const completedAt = new Date().toISOString();
      const canceled: ScheduledActivityRun = {
        ...cloneRun(run),
        status: 'canceled',
        cancellable: false,
        completedAt,
        durationMs: Math.max(
          0,
          Date.parse(completedAt) - Date.parse(run.startedAt),
        ),
        error: 'Canceled before dispatch.',
      };
      // CAN-9910 A2-core: the run stops here first, then its end is sent
      // once. A refused end is not kept: core-daemon ends the run once this
      // process no longer holds it. The aborted controller stays until then,
      // so a run that has not reached its If command yet never dispatches.
      controller.abort();
      try {
        const settled = await this.settleInDaemon(file, canceled);
        this.cancellableRuns.delete(request.runId);
        return { ok: true, run: settled };
      } catch (error) {
        this.discardLiveState();
        throw new AutomationRunEndUnsaved(error, true);
      }
    });
  }

  /**
   * BOTS-56: what of `botId`'s schedules (made by it or targeting it, the
   * CAN-8174 rule) can still run: each enabled one, and each run that has
   * not dispatched yet.
   */
  async countBotScheduleActivity(botId: string): Promise<number> {
    return this.enqueueMutation(async () => {
      const file = await this.ensureFile();
      let count = 0;
      const owned = new Set<string>();
      for (const activity of file.activities) {
        if (!(await this.belongsToBot(activity, botId))) continue;
        owned.add(activity.id);
        if (activity.enabled) count += 1;
      }
      for (const run of file.recentRuns)
        if (
          owned.has(run.activityId) &&
          run.status === 'running' &&
          run.cancellable &&
          this.cancellableRuns.has(run.id)
        )
          count += 1;
      return count;
    });
  }

  /** BOTS-56: the IDs of every schedule `botId` made or that targets it. */
  async botScheduleIds(botId: string): Promise<string[]> {
    return this.enqueueMutation(async () => {
      const ids: string[] = [];
      for (const activity of (await this.ensureFile()).activities)
        if (await this.belongsToBot(activity, botId)) ids.push(activity.id);
      return ids;
    });
  }

  /**
   * CAN-9953: whether one of `botId`'s schedules (the CAN-8174 rule) runs an
   * action Always allow would not let an agent set: its own approval mode,
   * plugins, connector writes, another Bot or another kind of run, or keeps
   * such settings for its next update to restore. Editing such a Bot's
   * instructions steers those runs, so it always asks.
   */
  async botRunsElevatedRoutine(botId: string): Promise<boolean> {
    return this.enqueueMutation(() => this.findsElevatedRoutine(botId));
  }

  /**
   * CAN-9960: runs `save` in this queue, only while `botId` has no such
   * routine, so no schedule change lands until `save` has ended. `save` must
   * not wait for this queue or for the Bot proposal store, whose holder
   * calls this. A save of a routine's workflow file doesn't wait here.
   */
  async whileNoElevatedRoutine<T>(
    botId: string,
    save: () => Promise<T>,
  ): Promise<{ saved: true; value: T } | { saved: false }> {
    const turn = await this.enqueueMutation(
      async (): Promise<
        { saved: true; value: T } | { saved: false } | { failure: unknown }
      > => {
        if (await this.findsElevatedRoutine(botId)) return { saved: false };
        try {
          return { saved: true, value: await save() };
        } catch (failure) {
          // Returned, not thrown: a failed save is not a failed mutation.
          return { failure };
        }
      },
    );
    if ('failure' in turn) throw turn.failure;
    return turn;
  }

  /** Runs inside the write queue. */
  private async findsElevatedRoutine(botId: string): Promise<boolean> {
    for (const activity of (await this.ensureFile()).activities) {
      if (!(await this.belongsToBot(activity, botId))) continue;
      const shown = projectOwnedChatAutomation(activity);
      const settings = {
        action: shown.ownedPipeline?.chatAction ?? shown.action,
        keptKeys: definedKeys(keptRoutineSettings(shown) ?? {}),
      };
      if (!plainBotRoutine(settings, botId)) return true;
    }
    return false;
  }

  /**
   * BOTS-56: turn off each of `botId`'s enabled schedules, as a person's
   * turn-off would, and cancel its runs that have not dispatched yet.
   * Records what it turned off in `attempt`, for {@link restoreBotSchedules};
   * changes nothing once `attempt` has ended.
   */
  async turnOffBotSchedules(
    botId: string,
    attempt: BotScheduleTurnOffAttempt,
  ): Promise<void> {
    await this.enqueueMutation(async () => {
      if (attempt.signal.aborted) return;
      const file = await this.ensureFile();
      if (attempt.signal.aborted) return;
      let turnedOff = 0;
      const owned = new Set<string>();
      for (const activity of file.activities) {
        if (!(await this.belongsToBot(activity, botId))) continue;
        owned.add(activity.id);
        if (!activity.enabled) continue;
        activity.enabled = false;
        delete activity.nextRunAt;
        activity.updatedAt = nextActivityUpdateTime(activity.updatedAt);
        const enabledIntentRevision =
          (this.enabledIntentRevisions.get(activity.id) ?? 0) + 1;
        this.enabledIntentRevisions.set(activity.id, enabledIntentRevision);
        attempt.turnedOff.push({ id: activity.id, enabledIntentRevision });
        turnedOff += 1;
      }
      const canceled: ScheduledActivityRun[] = [];
      for (const run of file.recentRuns) {
        const controller = this.cancellableRuns.get(run.id);
        if (
          !owned.has(run.activityId) ||
          run.status !== 'running' ||
          !run.cancellable ||
          !controller
        )
          continue;
        run.status = 'canceled';
        run.cancellable = false;
        run.completedAt = new Date().toISOString();
        run.durationMs = Math.max(
          0,
          Date.parse(run.completedAt) - Date.parse(run.startedAt),
        );
        run.error = 'Canceled before dispatch: the Bot is being archived.';
        const activity = file.activities.find(
          (entry) => entry.id === run.activityId,
        );
        if (activity) this.applyRunResult(activity, run);
        await this.archive.appendRun(run);
        this.cancellableRuns.delete(run.id);
        controller.abort();
        canceled.push(run);
      }
      if (turnedOff > 0 || canceled.length > 0)
        await this.persistAndNotify(file);
      for (const run of canceled) this.notifyRunWatchers(run);
    });
  }

  /**
   * BOTS-27 (D6), when `botId` is deleted: every schedule it made or that
   * targets it is off (turned off now if the archive left one on) and shows
   * `reason`. Returns the names of the schedules it marked, for the
   * deletion's outcome.
   */
  async markBotSchedulesDeleted(
    botId: string,
    reason: string,
  ): Promise<string[]> {
    const disabledReason = reason.slice(0, MAX_DISABLED_REASON_LENGTH);
    return this.enqueueMutation(async () => {
      const file = await this.ensureFile();
      const names: string[] = [];
      let changed = false;
      for (const activity of file.activities) {
        if (!(await this.belongsToBot(activity, botId))) continue;
        names.push(activity.name);
        if (!activity.enabled && activity.disabledReason === disabledReason)
          continue;
        if (activity.enabled) {
          activity.enabled = false;
          delete activity.nextRunAt;
          this.enabledIntentRevisions.set(
            activity.id,
            (this.enabledIntentRevisions.get(activity.id) ?? 0) + 1,
          );
        }
        activity.disabledReason = disabledReason;
        // CAN-10514: the record's revision only moves forward.
        activity.updatedAt = nextActivityUpdateTime(activity.updatedAt);
        changed = true;
      }
      if (changed) await this.persistAndNotify(file);
      return names;
    });
  }

  /**
   * BOTS-27 (D6), when a deleted `botId` is restored: its schedules drop
   * the deletion reason and stay off; the person turns them back on.
   */
  async clearBotSchedulesDeletedReason(botId: string): Promise<void> {
    await this.enqueueMutation(async () => {
      const file = await this.ensureFile();
      let changed = false;
      for (const activity of file.activities) {
        if (activity.disabledReason === undefined) continue;
        if (!(await this.belongsToBot(activity, botId))) continue;
        delete activity.disabledReason;
        activity.updatedAt = nextActivityUpdateTime(activity.updatedAt);
        changed = true;
      }
      if (changed) await this.persistAndNotify(file);
    });
  }

  /**
   * BOTS-56, after a failed archive: turn back on each schedule
   * {@link turnOffBotSchedules} turned off in `attempt`, unless it was
   * changed since (its enabled intent moved) or removed. Queued after every
   * turn-off of the attempt, so it also undoes one the archive stopped
   * waiting for. Call it after the attempt's signal is aborted.
   */
  async restoreBotSchedules(attempt: BotScheduleTurnOffAttempt): Promise<void> {
    await this.enqueueMutation(async () => {
      const turnedOff = attempt.turnedOff.splice(0);
      if (turnedOff.length === 0) return;
      const file = await this.ensureFile();
      const now = new Date();
      let changed = false;
      for (const { id, enabledIntentRevision } of turnedOff) {
        const activity = file.activities.find((entry) => entry.id === id);
        if (
          !activity ||
          activity.enabled ||
          (this.enabledIntentRevisions.get(id) ?? 0) !== enabledIntentRevision
        )
          continue;
        activity.enabled = true;
        activity.nextRunAt = nextRunForEnabledActivity(activity, file, now);
        if (!activity.enabled) delete activity.nextRunAt;
        activity.updatedAt = nextActivityUpdateTime(activity.updatedAt);
        this.enabledIntentRevisions.set(id, enabledIntentRevision + 1);
        changed = true;
      }
      if (changed) await this.persistAndNotify(file);
    });
  }

  /**
   * CAN-10682 (R2): a Bot's pause turns off each of `botId`'s schedules
   * (the CAN-8174 rule) that is on, marking it with
   * {@link BOT_PAUSED_SCHEDULE_REASON} in the same write; one already off
   * stays as it is. Every schedule of the Bot gets a new enabled intent, so
   * a restore queued before the pause (an archive rollback, a shared review)
   * turns none of them back on. Idempotent.
   */
  async pauseBotSchedules(botId: string): Promise<void> {
    await this.enqueueMutation(async () => {
      const file = await this.ensureFile();
      let changed = false;
      for (const activity of file.activities) {
        if (!(await this.belongsToBot(activity, botId))) continue;
        this.enabledIntentRevisions.set(
          activity.id,
          (this.enabledIntentRevisions.get(activity.id) ?? 0) + 1,
        );
        if (!activity.enabled) continue;
        activity.enabled = false;
        delete activity.nextRunAt;
        activity.disabledReason = BOT_PAUSED_SCHEDULE_REASON;
        activity.updatedAt = nextActivityUpdateTime(activity.updatedAt);
        changed = true;
      }
      if (changed) await this.persistAndNotify(file);
    });
  }

  /**
   * CAN-10682 (R3): Resume turns back on only the schedules the pause turned
   * off: `botId`'s, still off and still marked with
   * {@link BOT_PAUSED_SCHEDULE_REASON}. Any turn-on since cleared the mark
   * (see `update`), so a schedule changed during the pause stays as it is.
   * One waiting on a review stays off for the person. Idempotent.
   */
  async resumeBotSchedules(botId: string): Promise<void> {
    await this.enqueueMutation(async () => {
      const file = await this.ensureFile();
      const now = new Date();
      let changed = false;
      for (const activity of file.activities) {
        if (
          activity.enabled ||
          activity.disabledReason !== BOT_PAUSED_SCHEDULE_REASON ||
          !(await this.belongsToBot(activity, botId))
        )
          continue;
        delete activity.disabledReason;
        if (activity.reviewHold === undefined) {
          activity.enabled = true;
          activity.nextRunAt = nextRunForEnabledActivity(activity, file, now);
          if (!activity.enabled) delete activity.nextRunAt;
          this.enabledIntentRevisions.set(
            activity.id,
            (this.enabledIntentRevisions.get(activity.id) ?? 0) + 1,
          );
        }
        activity.updatedAt = nextActivityUpdateTime(activity.updatedAt);
        changed = true;
      }
      if (changed) await this.persistAndNotify(file);
    });
  }

  /**
   * One due pass over `only` (every schedule when absent). `revision` is the
   * store revision core-daemon read: a cache from another one reloads.
   */
  private async runDueCheck(
    only?: ReadonlySet<string>,
    revision?: string | null,
  ): Promise<AutomationDuePassResult> {
    if (this.dueCheckRunning) {
      this.dueCheckRequested = true;
      if (only && this.dueCheckPending)
        for (const id of only) this.dueCheckPending.add(id);
      else if (!only) this.dueCheckPending = null;
      return { status: 'busy', unconfirmed: [] };
    }
    this.dueCheckRunning = true;
    this.dueCheckRequested = false;
    if (this.botUsageArmRetry) {
      this.botUsageArmRetry = false;
      this.inBackground(this.armBotUsageChecks(undefined, true));
    }
    this.dueCheckPending = new Set();
    const unconfirmed: AutomationDuePassResult['unconfirmed'] = [];
    try {
      await this.awaitUsageLockStartOnce();
      if (this.earlyCreditPauses.size > 0) await this.retryCreditPauses();
      if (this.pendingCreditsHoldResets.size > 0)
        await this.retryCreditsHoldResets();
      const now = new Date();
      const usageChecks: DueUsageResumeCheck[] = [];
      // CAN-5727: a pass a stop() overtook while it read a held schedule's
      // workflow or sign-in leaves that schedule held and unrun.
      const generation = this.startGeneration;
      const wasScheduling = this.scheduling;
      const stoppedSince = (): boolean =>
        generation !== this.startGeneration ||
        (wasScheduling && !this.scheduling);
      const due = await this.enqueueMutation(async () => {
        if (
          revision !== undefined &&
          this.file !== null &&
          revision !== this.storeRevision
        )
          this.discardLiveState();
        const file = await this.ensureFile();
        const dueRuns: DueAutomationRun[] = [];
        const initialRunsToArchive: ScheduledActivityRun[] = [];
        let changed = false;
        // CAN-9815: read once per pass; nothing below reads usage itself.
        const live = new Set(this.liveRunIds());
        const lockedProviders = new Set(
          USAGE_HOLD_PROVIDERS.filter(
            (provider) => getProviderUsageLockState(provider).locked,
          ),
        );
        try {
          for (const activity of file.activities) {
            if (only && !only.has(activity.id)) continue;
            if (!activity.enabled || !firesLocally(activity)) {
              if (dropStaleUsageWait(activity)) changed = true;
              if (dropStaleCreditsHold(activity)) changed = true;
              continue;
            }
            const saved = activity.nextRunAt;
            activity.nextRunAt = nextRunForEnabledActivity(activity, file, now);
            // The daemon's clock reads the saved next run.
            if (activity.nextRunAt !== saved) changed = true;
            if (dropStaleUsageWait(activity)) changed = true;
            if (dropStaleCreditsHold(activity)) changed = true;
            const scheduledFor = activity.nextRunAt;
            if (!scheduledFor || Date.parse(scheduledFor) > now.getTime()) {
              continue;
            }
            if (activity.sharedPipelineReview) {
              delete activity.usageLimitWait;
              activity.lastScheduledFor = scheduledFor;
              activity.nextRunAt = computeNextAfterScheduledWindow(
                activity,
                scheduledFor,
                now,
              );
              changed = true;
              continue;
            }
            if (hasRunForOccurrence(file, activity.id, scheduledFor)) {
              this.advanceAfterSkippedOrDuplicate(activity, scheduledFor, now);
              changed = true;
              continue;
            }
            if (isUsageResumeAction(activity.action)) {
              const createdAt = Date.parse(activity.createdAt);
              if (
                usageResumeExpired(createdAt, now.getTime()) ||
                (!isActivityRunning(file, activity.id) &&
                  !isWorktreeSessionPromptTargetBusy(activity.action))
              ) {
                usageChecks.push({
                  activity,
                  snapshot: JSON.stringify(activity),
                  action: { ...activity.action },
                  createdAt,
                  scheduledFor,
                  editToken: this.usageResumeEditTokens.get(activity),
                });
              }
              continue;
            }
            if (
              activity.action.type === 'worktree_session_prompt' &&
              isWorktreeSessionPromptTargetBusy(activity.action)
            ) {
              continue;
            }
            // The native chat dispatch refuses a convertible chat automation
            // (deferred item 2), so a due one the startup migration or its
            // save hasn't converted yet stays pending instead of being used
            // up; it runs as its workflow once converted.
            if (refusesNativeChatDispatch(activity)) {
              if (!this.unconvertedDueHoldsLogged.has(activity.id)) {
                this.unconvertedDueHoldsLogged.add(activity.id);
                logMainProcessWarn(
                  'Held a due chat automation until it moves to its workflow',
                  {
                    operation: 'hold-unconverted-chat-automation',
                    actionType: activity.action.type,
                  },
                );
              }
              continue;
            }
            // CAN-9910: a schedule a failed shared update holds off stays
            // due (nothing advances) until it is stored off or released.
            if (this.isActivityHeldFailClosed(file.activities, activity))
              continue;
            // A hold released after a later time already passed (a balance
            // read, sign-in check or checkout edit after it) runs at the next time,
            // never catching up this one: a held schedule's times pass.
            const passedWhileHeld = (): boolean => {
              const checkedAt = new Date();
              if (
                triggerForScheduledOccurrence(
                  activity,
                  scheduledFor,
                  checkedAt,
                ) !== 'catch_up'
              )
                return false;
              activity.lastScheduledFor = scheduledFor;
              activity.nextRunAt = computeNextAfterScheduledWindow(
                activity,
                scheduledFor,
                checkedAt,
              );
              return true;
            };
            // CAN-5727: a schedule held for AI Credits runs at a due time
            // only once a balance read finds credits. Until then the time
            // passes without a run, as missed times are never made up.
            // A project workflow edited in its checkout since the hold
            // ends it: no save in the app saw the edit (CAN-5727).
            const heldRevision = activity.creditsHold?.workflowRevision;
            if (heldRevision !== undefined && creditsHoldIsCurrent(activity)) {
              const current = await this.projectWorkflowRevision(activity);
              if (stoppedSince()) continue;
              if (current !== undefined && current !== heldRevision) {
                endCreditsHold(activity, file.recentRuns);
                changed = true;
                if (passedWhileHeld()) continue;
              }
            }
            // A refusal the provider's own sign-in also fixes ends once that
            // provider is signed in, as one funded wallet does.
            const signInProvider = activity.creditsHold?.signInProvider;
            const signedIn =
              signInProvider !== undefined &&
              creditsHoldIsCurrent(activity) &&
              (await this.signInRemedied(signInProvider));
            if (stoppedSince()) continue;
            if (signedIn) {
              endCreditsHold(activity, file.recentRuns);
              changed = true;
              if (passedWhileHeld()) continue;
            }
            if (creditsHoldIsCurrent(activity)) {
              const owner = creditsWorkOwner(activity);
              const spendable = this.creditsSpendability.peek(owner);
              if (spendable === undefined) {
                this.recheckAfterCreditsRead(owner, activity.id);
                continue;
              }
              if (!spendable) {
                activity.lastScheduledFor = scheduledFor;
                activity.nextRunAt = computeNextAfterScheduledWindow(
                  activity,
                  scheduledFor,
                  now,
                );
                changed = true;
                continue;
              }
              delete activity.creditsHold;
              changed = true;
              if (passedWhileHeld()) continue;
            }
            // CAN-9815 rule H: a Bot routine whose provider is locked stays
            // due at this occurrence (nothing advances) until the release.
            const heldOn =
              lockedProviders.size === 0
                ? undefined
                : await this.usageHoldFor(activity, lockedProviders);
            if (recordUsageWait(activity, heldOn, scheduledFor, now))
              changed = true;
            if (heldOn !== undefined) continue;
            if (this.isActivityHeldFailClosed(file.activities, activity))
              continue;
            const trigger = triggerForScheduledOccurrence(
              activity,
              scheduledFor,
              now,
            );
            if (isActivityRunning(file, activity.id)) {
              // CAN-9910 A2-core: a run this process no longer holds is
              // ended by core-daemon, which then asks again: the occurrence
              // waits for that, never skipped behind a run nothing tracks.
              if (
                file.recentRuns.some(
                  (held) =>
                    held.activityId === activity.id &&
                    automationRunHoldsActivity(held) &&
                    !live.has(held.id),
                )
              )
                continue;
              const run = this.createRun(activity, scheduledFor, trigger);
              run.status = 'skipped';
              run.completedAt = new Date().toISOString();
              run.error = 'Previous run is still active.';
              run.skipReason = 'already_running';
              file.recentRuns.unshift(run);
              await this.archive.appendRun(run);
              file.recentRuns = trimRecentRuns(file.recentRuns);
              this.applyRunResult(activity, run);
              this.advanceAfterSkippedOrDuplicate(activity, scheduledFor, now);
              changed = true;
              continue;
            }
            let releaseTarget: (() => void) | null = null;
            try {
              releaseTarget = reserveAutomationTargetStart(activity.action);
            } catch {
              continue;
            }
            let reservationTransferred = false;
            try {
              const run = this.createRun(activity, scheduledFor, trigger);
              this.openCancellableWindow(activity, run);
              file.recentRuns.unshift(run);
              initialRunsToArchive.push(run);
              if (
                activity.schedule.kind === 'cron' &&
                Date.parse(scheduledFor) < now.getTime()
              ) {
                await this.archiveMissedOccurrences(
                  activity,
                  scheduledFor,
                  now,
                );
              }
              file.recentRuns = trimRecentRuns(file.recentRuns);
              this.advanceAfterScheduledDispatch(activity, scheduledFor, now);
              dueRuns.push({
                activityId: activity.id,
                runId: run.id,
                enabledIntentRevision:
                  this.enabledIntentRevisions.get(activity.id) ?? 0,
                releaseTarget,
              });
              this.liveRuns.add(run.id);
              reservationTransferred = true;
              changed = true;
            } finally {
              if (!reservationTransferred) releaseTarget();
            }
          }
          if (changed) await this.persistAndNotify(file);
          for (const run of initialRunsToArchive) {
            await this.archive.appendRun(run).catch((error) => {
              logMainProcessError(
                'Failed to archive initial automation run',
                error,
              );
            });
          }
          return dueRuns;
        } catch (error) {
          dueRuns.forEach(({ releaseTarget, runId }) => {
            releaseTarget();
            this.liveRuns.delete(runId);
          });
          // Runs this check added are not dispatched: reload committed state
          // rather than keep them as running in the cache. One the daemon may
          // have saved as running ends as failed once it can be read.
          this.discardLiveState();
          // The store's writer settles a start whose save is unknown: the
          // answer names it, and main owes nothing.
          if (error instanceof UnconfirmedAutomationCommit)
            for (const { activityId, runId } of dueRuns)
              unconfirmed.push({ activityId, runId });
          throw error;
        }
      });

      this.dispatchDueRuns(due);
      if (usageChecks.length > 0) {
        const qualified = await qualifyUsageResumeChecks(usageChecks);
        this.dispatchDueRuns(
          await this.applyUsageResumeChecks(usageChecks, qualified),
        );
      }
      this.lastDueCheckFailureKey = null;
    } catch (error) {
      // A failing check must not stop later ticks; report each distinct
      // failure once until a check succeeds again. The key must not include
      // the message, which can embed varying paths or values and would defeat
      // the dedupe; a recurring failure shares its throw site, so the error
      // name plus first stack frame identifies it. The key stays local.
      const key = this.dueCheckFailureKey(error);
      if (key !== this.lastDueCheckFailureKey) {
        this.lastDueCheckFailureKey = key;
        reportMainAppError(error, { source: 'automation.due_check' });
      }
    } finally {
      this.dueCheckRunning = false;
      const pending = this.dueCheckPending;
      this.dueCheckPending = null;
      if (this.dueCheckRequested && this.scheduling) {
        this.inBackground(
          this.runDueCheck(pending ?? undefined).catch(() => undefined),
        );
      }
    }
    return { status: 'done', unconfirmed };
  }

  /**
   * CAN-9815 rule S: the first due check waits, once per process, for the
   * usage lock to restore its saved schedule, so a limit from before a
   * restart holds routines instead of letting them fail. The lock's start
   * reads two local files and always settles (its failure is caught).
   */
  private async awaitUsageLockStartOnce(): Promise<void> {
    // CAN-10174: one promise, so a second caller waits for it too.
    this.usageLockStart ??= whenProviderUsageLockStarted();
    await this.usageLockStart;
  }

  /**
   * CAN-9815 rule P: the locked provider a due Bot or Orchestrator routine
   * waits for. Only a routine whose workflow target is a Bot is held. A
   * read that fails holds nothing, so the routine runs as before.
   */
  private async usageHoldFor(
    activity: ScheduledActivity,
    lockedProviders: ReadonlySet<UsageHoldProvider>,
  ): Promise<UsageHoldProvider | undefined> {
    try {
      const run = await this.botRoutineRun(activity);
      if (!run) return undefined;
      return usageHoldProvider(run, {
        isLocked: (provider) => lockedProviders.has(provider),
        routesThroughAiCredits: (provider, tabRouting) =>
          resolveAiCreditsRoutingActivation(tabRouting, provider) !== null,
      });
    } catch {
      return undefined;
    }
  }

  /** What a Bot routine's next run starts on; undefined for other routines. */
  private async botRoutineRun(
    activity: ScheduledActivity,
  ): Promise<BotRoutineRun | undefined> {
    const target = await this.readWorkflowTarget(
      activity,
      activity.executionContext,
    );
    if (target?.kind !== 'bot' || !isBotId(target.botId)) return undefined;
    const prompt =
      activity.action.type === 'worktree_pipeline'
        ? this.workflowPrompt(activity)
        : undefined;
    const chat =
      activity.action.type === 'worktree_pipeline'
        ? prompt && 'chat' in prompt
          ? prompt.chat
          : undefined
        : activity.action;
    const named =
      chat && 'model' in chat ? chat.model?.trim() || undefined : undefined;
    const concrete =
      named !== undefined && !isInheritingAgentModel(named) ? named : undefined;
    if (chat?.type === 'worktree_session_prompt') {
      // Read the chat a run reads: saved references resolve to current IDs.
      const current = automationActionWithCurrentWorktreeReferences(chat);
      if (current.type !== 'worktree_session_prompt') return undefined;
      const tab = await buildExistingTabDispatchOptions(
        current.workspaceId,
        current.worktreeId,
        current.chatId,
      );
      return {
        model: concrete ?? tab.model,
        ...(tab.aiCreditsRouting
          ? { aiCreditsRouting: tab.aiCreditsRouting }
          : {}),
      };
    }
    if (concrete !== undefined) return { model: concrete };
    const selection = await appAdvisorAutomationStartSelection(
      chat?.type === 'app_advisor_prompt' ? chat : undefined,
      await readPreferencesFile(),
      { projectId: projectIdForBotId(target.botId), persistLane: false },
    );
    return { model: selection.model };
  }

  private dispatchDueRuns(runs: DueAutomationRun[]): void {
    for (const entry of runs) {
      this.inBackground(
        this.finishRun(
          entry.activityId,
          entry.runId,
          entry.enabledIntentRevision,
          false,
        )
          .catch(() => undefined)
          .finally(entry.releaseTarget),
      );
    }
  }

  /**
   * CAN-9878 R4: every Bot or Orchestrator chat's usage check waiting on
   * `provider` becomes due now, so the gate decides again on the current
   * account and usage. Only the schedule moves, in place, and its version is
   * bumped even when it is already due: a pass in flight sees the changed
   * snapshot and leaves its result, read before the wake, to the next pass.
   */
  /**
   * CAN-10174: arms Bot chats' usage-limit stops (or only `only`'s). A pass
   * that failed before its claim runs again, whole, at the next due check
   * (rule D); a retry that fails again logs nothing more.
   */
  private async armBotUsageChecks(
    only?: UsageLimitedChatTarget,
    retrying = false,
  ): Promise<void> {
    try {
      const { reconcileBotUsageAutoResume } =
        await import('../bots/bot-usage-auto-resume');
      if (await reconcileBotUsageAutoResume(this, only, retrying))
        this.botUsageArmRetry = true;
    } catch (error) {
      this.botUsageArmRetry = true;
      if (!retrying)
        logMainProcessError('Failed to arm Bot chats’ usage checks', error);
    }
  }

  /**
   * CAN-10174 R2: a Bot's Resume after usage limits turned on runs the arm
   * pass, or, before the service has started, leaves it to the first due
   * check (the E2E build, which never starts, arms nothing).
   */
  async armBotUsageChecksForSetting(): Promise<void> {
    if (!this.scheduling) {
      this.botUsageArmRetry = true;
      return;
    }
    await this.armBotUsageChecks();
  }

  /** CAN-10174 R2: every usage check a Bot's setting armed, as stored. */
  async listUsageChecksArmedBySetting(): Promise<ScheduledActivity[]> {
    const file = await this.ensureFile();
    return file.activities
      .filter(
        (activity) =>
          activity.action.type === 'worktree_session_prompt' &&
          activity.action.usageResumeArmedBy === 'bot_setting',
      )
      .map(cloneActivity);
  }

  /**
   * CAN-10174 rule C: a check armed while its provider's lock reads clear
   * (restored first) is due now, through the usual gate; a held lock wakes
   * it at its release. Reads no usage.
   */
  async wakeUsageResumeChecksIfClear(provider: string): Promise<void> {
    await this.awaitUsageLockStartOnce();
    if (
      (provider === 'claude' || provider === 'codex') &&
      !getProviderUsageLockState(provider).locked
    ) {
      const woken = await this.wakeUsageResumeChecks(provider);
      // Due now: the pass the daemon's next tick would ask for runs now, or
      // the first one once the scheduler starts.
      if (!this.scheduling) for (const id of woken) this.startupWoken.add(id);
      else if (woken.size > 0) await this.runDueCheck(woken);
    }
  }

  private async wakeUsageResumeChecks(provider: string): Promise<Set<string>> {
    const woken = new Set<string>();
    await this.enqueueMutation(async () => {
      const file = await this.ensureFile();
      const now = Date.now();
      let changed = false;
      for (const activity of file.activities) {
        const action = activity.action;
        // CAN-9815 rule D: a routine held on this provider runs at the
        // release too, without waiting for the daemon's next pass.
        if (activity.usageLimitWait?.provider === provider)
          woken.add(activity.id);
        if (
          !activity.enabled ||
          activity.disabledReason !== undefined ||
          !firesLocally(activity) ||
          activity.schedule.kind !== 'one_time' ||
          !isUsageResumeAction(action) ||
          !isBotProjectId(action.workspaceId) ||
          action.usageResumeInterruption?.provider !== provider ||
          isActivityRunning(file, activity.id) ||
          usageResumeExpired(Date.parse(activity.createdAt), now)
        )
          continue;
        // A slot at or before the last one passed is spent.
        const passed = Date.parse(activity.lastScheduledFor ?? '');
        const runAtMs = Number.isFinite(passed)
          ? Math.max(now, passed + 1)
          : now;
        if (Date.parse(activity.schedule.runAt) > runAtMs) {
          const runAt = new Date(runAtMs).toISOString();
          activity.schedule = { ...activity.schedule, runAt };
          activity.nextRunAt = runAt;
        }
        activity.updatedAt = nextActivityUpdateTime(activity.updatedAt);
        woken.add(activity.id);
        changed = true;
      }
      if (changed) await this.persistAndNotify(file);
    });
    return woken;
  }

  private async applyUsageResumeChecks(
    checks: DueUsageResumeCheck[],
    qualifications: UsageResumeQualification[],
  ): Promise<DueAutomationRun[]> {
    return this.enqueueMutation(async () => {
      const file = await this.ensureFile();
      const decisions = new Map(
        qualifications.map((qualification) => [
          qualification.check,
          qualification,
        ]),
      );
      const entries = qualifications.some(
        ({ checkedRegistry, check }) =>
          checkedRegistry && !usageResumeExpired(check.createdAt, Date.now()),
      )
        ? await desktopUsageResumeGate.readRegistry().catch(() => undefined)
        : undefined;
      const now = new Date();
      const originalRuns = file.recentRuns;
      const replacements = new Map<number, ScheduledActivity>();
      const newRuns: ScheduledActivityRun[] = [];
      const due: DueAutomationRun[] = [];
      // CAN-10174: different Bot chats' checks that clear together start
      // oldest stop first, at least RESUME_START_SPACING_MS apart.
      let spacedBotStarts = 0;
      const detectedAt = (check: DueUsageResumeCheck): number =>
        check.action.usageResumeInterruption?.detectedAt ?? 0;
      try {
        for (const check of [...checks].sort(
          (a, b) => detectedAt(a) - detectedAt(b),
        )) {
          const qualification = decisions.get(check);
          if (!qualification) continue;
          const index = file.activities.indexOf(check.activity);
          const activity = file.activities[index];
          if (
            !activity ||
            !activity.enabled ||
            !firesLocally(activity) ||
            activity.schedule.kind !== 'one_time' ||
            !isUsageResumeAction(activity.action) ||
            this.usageResumeEditTokens.get(activity) !== check.editToken ||
            JSON.stringify(activity) !== check.snapshot ||
            nextRunForEnabledActivity(activity, file, now) !==
              check.scheduledFor ||
            Date.parse(check.scheduledFor) > now.getTime()
          )
            continue;
          const expired = usageResumeExpired(check.createdAt, now.getTime());
          let decision: UsageResumeDecision = expired
            ? { kind: 'stop', reason: USAGE_RESUME_EXPIRED }
            : qualification.decision;
          const spacedBot =
            decision.kind === 'dispatch' &&
            isBotProjectId(activity.action.workspaceId);
          const lastStart = this.lastBotUsageResumeStart;
          const chat = JSON.stringify(usageResumeTarget(activity.action));
          if (
            spacedBot &&
            lastStart &&
            lastStart.chat !== chat &&
            now.getTime() < lastStart.at + RESUME_START_SPACING_MS
          )
            decision = {
              kind: 'defer',
              runAt: new Date(
                lastStart.at + ++spacedBotStarts * RESUME_START_SPACING_MS,
              ).toISOString(),
            };
          if (
            !expired &&
            (isActivityRunning(file, activity.id) ||
              isWorktreeSessionPromptTargetBusy(activity.action) ||
              (qualification.checkedRegistry &&
                (!entries ||
                  !isDeepStrictEqual(
                    qualification.entry,
                    findUsageResumeEntry(
                      entries,
                      usageResumeTarget(activity.action),
                    ),
                  ))))
          )
            continue;

          const candidate = cloneStoredActivity(activity);
          if (decision.kind === 'defer') {
            candidate.schedule = {
              ...activity.schedule,
              runAt: decision.runAt,
            };
            candidate.nextRunAt = decision.runAt;
            candidate.updatedAt = nextActivityUpdateTime(candidate.updatedAt);
          } else {
            const trigger = triggerForScheduledOccurrence(
              activity,
              check.scheduledFor,
              now,
            );
            const run = this.createRun(candidate, check.scheduledFor, trigger);
            if (decision.kind === 'stop') {
              run.status = 'failure';
              run.error = decision.reason;
              run.completedAt = now.toISOString();
              this.applyRunResult(candidate, run);
            } else {
              let releaseTarget: () => void;
              try {
                releaseTarget = reserveAutomationTargetStart(activity.action);
              } catch {
                continue;
              }
              this.usageResumeEnabledChanged.delete(activity.id);
              if (decision.kind === 'dispatch' && spacedBot)
                this.lastBotUsageResumeStart = { chat, at: now.getTime() };
              // CAN-8505 slice 3: the check's stored version at dispatch, so
              // a restart can tell whether anyone changed it during the run.
              run.usageResumeRevision = candidate.updatedAt;
              due.push({
                activityId: activity.id,
                runId: run.id,
                enabledIntentRevision:
                  this.enabledIntentRevisions.get(activity.id) ?? 0,
                releaseTarget,
              });
              this.liveRuns.add(run.id);
            }
            newRuns.push(run);
            this.advanceAfterScheduledDispatch(
              candidate,
              check.scheduledFor,
              now,
            );
          }
          replacements.set(index, activity);
          file.activities[index] = candidate;
        }
        if (replacements.size === 0) return due;
        file.recentRuns = trimRecentRuns(
          [...newRuns].reverse().concat(originalRuns),
        );
        await this.persistAndNotify(file);
      } catch (error) {
        for (const [index, activity] of replacements)
          file.activities[index] = activity;
        file.recentRuns = originalRuns;
        due.forEach(({ releaseTarget, runId }) => {
          releaseTarget();
          this.liveRuns.delete(runId);
        });
        // A start the daemon may have saved sent nothing: once state reads
        // again it ends as skipped and its check waits again, as a busy
        // check does, unless someone changed the check meanwhile. Any other
        // start is not live, so core-daemon ends it.
        if (error instanceof UnconfirmedAutomationCommit)
          for (const { activityId, runId } of due) {
            const activity = file.activities.find(
              (entry) => entry.id === activityId,
            );
            if (activity && isUsageResumeAction(activity.action))
              this.settleUnstartedUsageResumeLater(
                activityId,
                runId,
                activity.action.usageResumeInterruption,
              );
          }
        throw error;
      }
      for (const run of newRuns) {
        await this.archive.appendRun(run).catch((error) => {
          logMainProcessError('Failed to archive usage resume run', error);
        });
        if (run.status === 'failure') this.notifyRunWatchers(run);
      }
      return due;
    });
  }

  /** Local dedupe identity for a due-check failure; never sent to telemetry. */
  private dueCheckFailureKey(error: unknown): string {
    if (!(error instanceof Error)) return typeof error;
    const frame =
      (error.stack ?? '')
        .split('\n')
        .find((line) => /^\s*at\s/.test(line))
        ?.trim() ?? '';
    return `${error.name}\n${frame}`;
  }

  private createRun(
    activity: ScheduledActivity,
    scheduledFor: string,
    trigger: AutomationRunTrigger,
    /**
     * The context this run executes in: the activity's saved context for a
     * scheduled run, and the one Run now resolved for a manual run.
     */
    executionContext: string | undefined = activity.executionContext,
  ): ScheduledActivityRun {
    const target = targetForActivity(activity);
    return {
      id: randomUUID(),
      activityId: activity.id,
      activityName: activity.name,
      ...(backgroundExecutionContextEnabled() && executionContext !== undefined
        ? { executionContext }
        : {}),
      scheduledFor,
      manual: trigger === 'manual',
      trigger,
      executionLocation: 'local',
      status: 'running',
      startedAt: new Date().toISOString(),
      ...(target ? { target } : {}),
    };
  }

  private openCancellableWindow(
    activity: ScheduledActivity,
    run: ScheduledActivityRun,
  ): void {
    if (!activity.ifCommand?.trim()) return;
    run.cancellable = true;
    this.cancellableRuns.set(run.id, new AbortController());
  }

  private async archiveMissedOccurrences(
    activity: ScheduledActivity,
    dispatchedScheduledFor: string,
    now: Date,
  ): Promise<void> {
    if (activity.schedule.kind !== 'cron') return;
    const stored: ScheduledActivityRun[] = [];
    let omittedCount = 0;
    let enumeratedCount = 0;
    let enumerationComplete = false;
    let cursor = new Date(dispatchedScheduledFor);
    const target = targetForActivity(activity);
    const deadline = Date.now() + MISSED_BACKFILL_TIME_BUDGET_MS;
    while (enumeratedCount < 10_000) {
      // Always inspect at least one occurrence so a time-boxed scan can attach
      // its truncation marker to a real missed row.
      if (enumeratedCount > 0 && Date.now() > deadline) break;
      const next = getNextCronRun(activity.schedule.expression, cursor);
      if (!next || next.getTime() > now.getTime()) {
        enumerationComplete = true;
        break;
      }
      enumeratedCount += 1;
      if (stored.length < MAX_MISSED_BACKFILL_RUNS) {
        const timestamp = next.toISOString();
        stored.push({
          id: missedOccurrenceRunId(activity.id, timestamp),
          activityId: activity.id,
          activityName: activity.name,
          scheduledFor: timestamp,
          manual: false,
          trigger: 'catch_up',
          executionLocation: 'local',
          status: 'missed',
          startedAt: timestamp,
          completedAt: now.toISOString(),
          ...(target ? { target } : {}),
        });
      } else {
        omittedCount += 1;
      }
      cursor = next;
    }
    if (omittedCount > 0 && stored.length > 0) {
      const newestStored = stored[stored.length - 1];
      if (newestStored) newestStored.omittedCount = omittedCount;
    }
    if (!enumerationComplete && stored.length > 0) {
      const newestStored = stored[stored.length - 1];
      if (newestStored) newestStored.missedOccurrencesTruncated = true;
    }
    // Missed occurrences are observability records only. They never enter the
    // hot window and never notify watchers or affect scheduler dedupe scans.
    for (const run of stored) await this.archive.appendRun(run);
  }

  private advanceAfterScheduledDispatch(
    activity: ScheduledActivity,
    scheduledFor: string,
    now: Date,
  ): void {
    delete activity.usageLimitWait;
    activity.lastScheduledFor = scheduledFor;
    if (activity.schedule.kind === 'one_time') {
      activity.enabled = false;
      delete activity.nextRunAt;
      return;
    }
    activity.nextRunAt = computeNextAfterScheduledWindow(
      activity,
      scheduledFor,
      now,
    );
  }

  private advanceAfterSkippedOrDuplicate(
    activity: ScheduledActivity,
    scheduledFor: string,
    now: Date,
  ): void {
    delete activity.usageLimitWait;
    activity.lastScheduledFor = scheduledFor;
    if (activity.schedule.kind === 'one_time') {
      activity.enabled = false;
      delete activity.nextRunAt;
      return;
    }
    activity.nextRunAt = computeNextAfterScheduledWindow(
      activity,
      scheduledFor,
      now,
    );
  }

  private relatedScheduleHoldScope(
    activities: readonly ScheduledActivity[],
    activity: ScheduledActivity,
  ): { scheduleIds: string[]; pipelineIds: string[] } {
    const scheduleIds = new Set<string>([activity.id]);
    const pipelineIds = new Set<string>();
    const userPipelineId = scheduledUserPipelineId(activity);
    if (userPipelineId !== undefined) {
      pipelineIds.add(userPipelineId);
      const owner = pipelineOwnerRecord(activities, userPipelineId);
      if (owner) scheduleIds.add(owner.id);
    }
    if (activity.installedFrom?.bundledPipelineLocalId !== undefined)
      pipelineIds.add(activity.installedFrom.bundledPipelineLocalId);
    const bundledHolder = bundledPackageHolder(activities, activity);
    if (bundledHolder) scheduleIds.add(bundledHolder.id);
    const install = scheduleInstall(activities, activity);
    if (install) scheduleIds.add(install.holder.id);
    const inherited = inheritedInstallOwner(activities, activity);
    if (inherited) scheduleIds.add(inherited.id);
    return {
      scheduleIds: Array.from(scheduleIds),
      pipelineIds: Array.from(pipelineIds),
    };
  }

  /**
   * CAN-9910: synchronous commit-boundary guard for an automation's chat
   * creation or send, threaded down to `chat-state-service` so a hold taken
   * or failed-rollback record saved while preparation awaited refuses the
   * send inside its commit boundary with no awaited work in between.
   * Does not prune: the earlier check let stale records go.
   */
  private nativeDispatchCommitGuard(
    activities: readonly ScheduledActivity[],
    activity: ScheduledActivity,
  ): ChatSendBeforeCommitCheck {
    const { scheduleIds, pipelineIds } = this.relatedScheduleHoldScope(
      activities,
      activity,
    );
    return (): void => {
      if (
        scheduleIds.some((id) => isScheduleHeldFailClosed(id, pipelineIds)) ||
        pipelineIds.some((id) => isPipelineHeldFailClosed(id)) ||
        isRollbackBlocked(scheduleIds, pipelineIds)
      )
        throw new ChatSendCommitRefusedError(SCHEDULE_FAIL_CLOSED_RUN_MESSAGE);
    };
  }

  private isActivityHeldFailClosed(
    activities: readonly ScheduledActivity[],
    activity: ScheduledActivity,
  ): boolean {
    const { scheduleIds, pipelineIds } = this.relatedScheduleHoldScope(
      activities,
      activity,
    );
    for (const id of scheduleIds) {
      if (isScheduleHeldFailClosed(id, pipelineIds)) return true;
    }
    return isRollbackDisabledActive(activities, scheduleIds, pipelineIds);
  }

  private async finishRun(
    activityId: string,
    runId: string,
    enabledIntentRevision: number,
    /** A Run now; a scheduled or catch-up run starts its chat behind the current tab. */
    manual: boolean,
  ): Promise<ScheduledActivityRun | null> {
    return guardScheduleStart(activityId, () =>
      this.finishGuardedRun(activityId, runId, enabledIntentRevision, manual),
    );
  }

  private async finishGuardedRun(
    activityId: string,
    runId: string,
    enabledIntentRevision: number,
    manual: boolean,
  ): Promise<ScheduledActivityRun | null> {
    let ifCommandOutput: string | undefined;
    let ifCommandError: string | undefined;
    // A schedule refusal before the If Command runs skips the occurrence;
    // after it, the run fails, so the condition never runs twice (CAN-5782).
    let ifCommandRan = false;
    try {
      const file = await this.ensureFile();
      const storedActivity = file.activities.find(
        (entry) => entry.id === activityId,
      );
      if (!storedActivity) throw new Error('Activity not found.');
      const holdScope = this.relatedScheduleHoldScope(
        file.activities,
        storedActivity,
      );
      scopeCurrentScheduleStart({
        relatedScheduleIds: holdScope.scheduleIds,
        pipelineIds: holdScope.pipelineIds,
      });
      if (this.isActivityHeldFailClosed(file.activities, storedActivity))
        throw new Error(SCHEDULE_FAIL_CLOSED_RUN_MESSAGE);
      const activity = backgroundExecutionContextEnabled()
        ? cloneActivity(storedActivity)
        : storedActivity;
      if (backgroundExecutionContextEnabled()) {
        const run = file.recentRuns.find((entry) => entry.id === runId);
        activity.executionContext = run?.executionContext;
      }

      // CAN-7308: authorization and dispatch read the workflow, so wait for
      // an interrupted update of it to be undone before either does.
      if (activity.action.type === 'worktree_pipeline') {
        const refusal = await pipelineDefinitionRecoveryRefusal(
          activity.action.pipelineId,
        );
        if (refusal) throw new Error(refusal.error);
      }

      if (backgroundExecutionContextEnabled())
        await this.authorizeBackgroundRun(activityId, runId, activity);

      // A convertible chat automation that couldn't convert is refused before
      // its If command runs, so the command never runs for a refused run and
      // a skip can't hide the refusal (deferred item 2).
      if (refusesNativeChatDispatch(activity)) {
        logMainProcessError(
          'A convertible chat automation reached the native chat dispatch',
          {
            operation: 'dispatch-unconverted-chat-automation',
            actionType: activity.action.type,
          },
        );
        throw new UnconvertedChatAutomationError();
      }
      if (activity.ifCommand && activity.ifCommand.trim().length > 0) {
        await this.assertTargetCompatibility(
          activity,
          true,
          undefined,
          !manual,
        );
        const controller =
          this.cancellableRuns.get(runId) ?? new AbortController();
        const gateAbort = new AbortController();
        const forwardCancel = (): void => {
          gateAbort.abort();
        };
        if (controller.signal.aborted) gateAbort.abort();
        else
          controller.signal.addEventListener('abort', forwardCancel, {
            once: true,
          });
        const abortIfCommand = (): void => {
          controller.abort();
        };
        this.ifCommandAbortHandlers.add(abortIfCommand);
        const unregisterHoldAbort = onCurrentScheduleStartHold(() => {
          gateAbort.abort();
        });
        let result: Awaited<ReturnType<typeof runAutomationIfCommand>>;
        try {
          // Target validation may have yielded to a shared update's rollback.
          assertCurrentScheduleStartAllowed(activity.id);
          result = await runAutomationIfCommand({
            command: activity.ifCommand,
            signal: gateAbort.signal,
          });
          // A rollback hold taken during secret-binding setup aborts the gate
          // before launch; report the fail-closed refusal instead of treating
          // the abort as a generic gate error or cancellation.
          if (!controller.signal.aborted)
            assertCurrentScheduleStartAllowed(activity.id);
        } finally {
          unregisterHoldAbort();
          controller.signal.removeEventListener('abort', forwardCancel);
          this.ifCommandAbortHandlers.delete(abortIfCommand);
        }
        ifCommandRan = true;
        // A Cancel whose end was refused still stopped the run here.
        const mayDispatch =
          !controller.signal.aborted &&
          (await this.closeCancellableWindow(activityId, runId));
        if (!mayDispatch) {
          return await this.readCurrentRun(activityId, runId);
        }
        ifCommandOutput = truncateCommandOutput(result.stdout);
        ifCommandError = truncateCommandOutput(result.stderr);
        const decision = decideIfCommandGate(result);
        if (decision.kind === 'fail') {
          throw new Error(decision.message);
        }
        if (decision.kind === 'skip') {
          return await this.completeRun(activityId, runId, {
            status: 'skipped',
            message: decision.message,
            skipReason: 'if_command_exit',
            ifCommandOutput,
            ifCommandError,
          });
        }
        const parsedOutput = parseAutomationIfCommandOutput(decision.output);
        ifCommandOutput = truncateCommandOutput(parsedOutput.output);
        if (parsedOutput.idempotencyKey) {
          const reservation = await this.reserveIdempotencyKey({
            activityId,
            runId,
            key: parsedOutput.idempotencyKey,
            scope: parsedOutput.idempotencyScope,
          });
          if (reservation === 'duplicate') {
            return await this.completeRun(activityId, runId, {
              status: 'skipped',
              message: `If Command idempotency key "${parsedOutput.idempotencyKey}" was used by a recent run; action skipped.`,
              skipReason: 'idempotency',
              ifCommandOutput,
              ifCommandError,
            });
          }
        }
      }

      const result = await this.executeActionOnceServiceAnswers(
        activityId,
        runId,
        enabledIntentRevision,
        activity,
        ifCommandOutput,
        manual,
      );
      if (
        activity.action.type === 'worktree_pipeline' &&
        result.pipelineExecutionId !== undefined
      )
        return await this.markRunAwaitingWorkflow(
          activityId,
          runId,
          result.pipelineExecutionId,
          { result, ifCommandOutput, ifCommandError },
        );
      return await this.completeRun(activityId, runId, {
        status: 'success',
        result,
        ifCommandOutput,
        ifCommandError,
      });
    } catch (error) {
      // An end core-daemon refused is not a run failure to record again.
      if (error instanceof AutomationRunEndUnsaved) throw error;
      // Busy is not a failure to report: nothing was sent (CAN-8505).
      if (error instanceof UsageResumeTargetBusyError) {
        return await this.completeRun(activityId, runId, {
          status: 'skipped',
          message: error.message,
          ...(manual ? {} : { rearmBinding: error.binding }),
        });
      }
      if (error instanceof ScheduledWorkflowRefusal && !ifCommandRan) {
        return await this.completeRun(activityId, runId, {
          status: 'skipped',
          message: error.message,
          ...(ifCommandOutput === undefined ? {} : { ifCommandOutput }),
        });
      }
      // A known refusal is the app working as set up, not a defect to report.
      if (
        !(error instanceof SharedPipelineReviewRequiredError) &&
        !(error instanceof AutomationRunFailure) &&
        !(error instanceof UsageResumeRefusedError) &&
        // CAN-10128: a capability this host does not serve yet, such as a
        // daemon-served chat's settings.
        !(
          error instanceof DiscoveryError && error.code === 'missing_capability'
        )
      ) {
        reportMainAppError(error, { source: 'automation.run' });
      }
      return await this.completeRun(activityId, runId, {
        status: 'failure',
        error:
          error instanceof SharedPipelineReviewRequiredError
            ? SHARED_PIPELINE_REVIEW_MESSAGE
            : getErrorMessage(error),
        ...(error instanceof AutomationRunFailure
          ? { failureReason: error.reason }
          : {}),
        ...(error instanceof SharedPipelineReviewRequiredError
          ? {
              sharedPipelineReview: {
                review: {
                  detectedAt: new Date().toISOString(),
                  remoteId: error.remoteId,
                  ...(error.pipelineName
                    ? { pipelineName: error.pipelineName }
                    : {}),
                },
                installPin: error.installPin,
                enabledIntentRevision,
              },
            }
          : {}),
        ifCommandOutput,
        ifCommandError,
      });
    } finally {
      this.liveRuns.delete(runId);
    }
  }

  /**
   * The run's owner may still run it in the background (CAN-9910): its
   * context authorizes it, following a moved target once. Refuses otherwise.
   */
  private async authorizeBackgroundRun(
    activityId: string,
    runId: string,
    activity: ScheduledActivity,
  ): Promise<void> {
    const { resources, destination, sharedPipelineReadFailure } =
      await this.backgroundAuthorizationInput(activity);
    if (sharedPipelineReadFailure) {
      if (sharedPipelineReadFailure.decision)
        await this.rejectBackgroundRun(
          activityId,
          sharedPipelineReadFailure.decision,
          activity.executionContext,
        );
      throw sharedPipelineReadFailure.error;
    }
    let decision = await authorizeBackgroundExecution(
      activity.executionContext,
      resources,
      destination,
    );
    if (!decision.allow && decision.reason === 'context-mismatch') {
      const followed = await this.followMovedTarget(
        activityId,
        runId,
        activity,
      );
      if (followed !== null) {
        activity.executionContext = followed;
        decision = await authorizeBackgroundExecution(
          followed,
          resources,
          destination,
        );
      }
    }
    if (!decision.allow)
      await this.rejectBackgroundRun(
        activityId,
        decision,
        activity.executionContext,
      );
  }

  /**
   * CAN-10252: a scheduled workflow run whose start was refused before its
   * run admission was sent (`service_unavailable`) waits a bounded time for
   * the background service, then starts once more as the same run. A run
   * starting in a new worktree doesn't: its cleanup may not have run. Never
   * a third time, and never after a stop or a change to its schedule; the
   * first refusal stands then.
   */
  private async executeActionOnceServiceAnswers(
    activityId: string,
    runId: string,
    enabledIntentRevision: number,
    activity: ScheduledActivity,
    ifCommandOutput: string | undefined,
    manual: boolean,
  ): Promise<NonNullable<ScheduledActivityRun['result']>> {
    const generation = this.startGeneration;
    // `activity` may be the stored row itself, which an edit changes.
    const { action } = cloneActivity(activity);
    try {
      return await this.executeAction(
        activity,
        ifCommandOutput,
        !manual,
        runId,
      );
    } catch (error) {
      if (
        manual ||
        !(error instanceof AutomationRunFailure) ||
        error.reason !== 'service_unavailable' ||
        action.type !== 'worktree_pipeline' ||
        resolveAutomationPipelineTarget(action)?.kind === 'new_worktree' ||
        !(await this.serviceAnswered(generation))
      )
        throw error;
      const stored = await this.ensureFile().then(
        (file) => file.activities.find((entry) => entry.id === activityId),
        () => undefined,
      );
      if (
        this.startGeneration !== generation ||
        stored === undefined ||
        // A one-time schedule turns off as its run is dispatched.
        (!stored.enabled && stored.schedule.kind !== 'one_time') ||
        (this.enabledIntentRevisions.get(activityId) ?? 0) !==
          enabledIntentRevision ||
        !isDeepStrictEqual(stored.action, action)
      )
        throw error;
      // CAN-7308: as the first attempt, never against a workflow whose
      // interrupted update is still being undone.
      if (await pipelineDefinitionRecoveryRefusal(action.pipelineId))
        throw error;
      if (backgroundExecutionContextEnabled())
        await this.authorizeBackgroundRun(activityId, runId, activity);
      if (this.startGeneration !== generation) throw error;
      return await this.executeAction(
        activity,
        ifCommandOutput,
        !manual,
        runId,
      );
    }
  }

  /**
   * Whether the background service answers again within the wait
   * (CAN-10252). False once the wait ends or the scheduler stops; a stop
   * leaves a check in flight behind.
   */
  private async serviceAnswered(generation: number): Promise<boolean> {
    const { waitMs, probeEveryMs, ready } = this.serviceWait;
    const deadline = Date.now() + waitMs;
    let abort = (): void => undefined;
    const stopped = new Promise<false>((resolve) => {
      abort = (): void => {
        resolve(false);
      };
    });
    this.serviceWaitAborts.add(abort);
    try {
      while (this.startGeneration === generation && Date.now() < deadline) {
        if (await Promise.race([ready(), stopped]))
          return this.startGeneration === generation;
        const pause = Math.min(probeEveryMs, deadline - Date.now());
        let timer: ReturnType<typeof setTimeout> | undefined;
        if (pause > 0)
          await Promise.race([
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, pause);
            }),
            stopped,
          ]).finally(() => clearTimeout(timer));
      }
      return false;
    } finally {
      this.serviceWaitAborts.delete(abort);
    }
  }

  /**
   * CAN-9910 A2-core: ends a running run on core-daemon, which saves its
   * history record, its row and its routine's result in one commit. A
   * refused end is not kept: it throws, and the daemon ends the run once
   * this process no longer holds it live.
   */
  private async completeRun(
    activityId: string,
    runId: string,
    outcome: RunOutcome,
    owed = false,
  ): Promise<ScheduledActivityRun | null> {
    // A busy usage check's re-arm stays on main's owed path (A2-U).
    if (outcome.status === 'skipped' && outcome.rearmBinding)
      return this.completeRearmedRun(activityId, runId, outcome, owed);
    return this.enqueueMutation(async () => {
      try {
        const file = await this.ensureFile();
        const run =
          file.recentRuns.find(
            (entry) => entry.id === runId && entry.activityId === activityId,
          ) ?? (await this.archive.findRun(activityId, runId));
        if (!run) return null;
        if (run.status !== 'running') return cloneRun(run);
        const ended = endedRun(run, outcome);
        const activity = file.activities.find(
          (entry) => entry.id === activityId,
        );
        const reviewOutcome =
          outcome.status === 'failure'
            ? outcome.sharedPipelineReview
            : undefined;
        const review =
          activity &&
          reviewOutcome &&
          actionMatchesSharedPipelineReviewOutcome(
            activity.action,
            reviewOutcome,
          )
            ? {
                review: reviewOutcome.review,
                enable:
                  activity.schedule.kind === 'one_time' &&
                  !run.manual &&
                  (this.enabledIntentRevisions.get(activity.id) ?? 0) ===
                    reviewOutcome.enabledIntentRevision,
              }
            : undefined;
        return await this.settleInDaemon(file, ended, review);
      } catch (error) {
        this.discardLiveState();
        throw new AutomationRunEndUnsaved(error);
      }
    });
  }

  /**
   * Sends a run's end to core-daemon and takes its commit into the loaded
   * state when nothing else saved since; otherwise the next read loads it.
   */
  private async settleInDaemon(
    file: AutomationsFile,
    ended: ScheduledActivityRun,
    review?: { review: SharedPipelineReviewOutcome['review']; enable: boolean },
  ): Promise<ScheduledActivityRun> {
    const answer = await settleAutomationRun({
      run: JSON.parse(JSON.stringify(ended)) as typeof ended,
      ...(review && {
        review: {
          review: { ...review.review },
          enable: review.enable,
        },
      }),
    });
    const settled: ScheduledActivityRun = answer.run;
    if (
      this.file === file &&
      answer.revision !== null &&
      answer.previousRevision === this.storeRevision
    ) {
      const index = file.recentRuns.findIndex(({ id }) => id === settled.id);
      if (index !== -1) file.recentRuns[index] = cloneRun(settled);
      file.recentRuns = trimRecentRuns(file.recentRuns);
      const activity = file.activities.find(
        ({ id }) => id === settled.activityId,
      );
      if (activity && answer.activity)
        Object.assign(
          activity,
          pickSettledFields(answer.activity as unknown as ScheduledActivity),
        );
      this.storeRevision = answer.revision;
      this.committedWrites += 1;
    } else if (answer.settled) this.discardLiveState();
    if (answer.settled) {
      try {
        await this.republish();
      } catch (error) {
        logMainProcessError('Failed to notify automation surfaces', error);
      }
      this.notifyRunWatchers(settled);
    }
    return cloneRun(settled);
  }

  /** The pre-A2 owed completion, kept only for a busy usage check's re-arm. */
  private async completeRearmedRun(
    activityId: string,
    runId: string,
    outcome: RunOutcome,
    /** Set by the owed retry itself; any other call yields to it. */
    owed = false,
  ): Promise<ScheduledActivityRun | null> {
    return this.enqueueMutation(async () => {
      // The first outcome owed wins: a direct completion of the same run
      // (finishRun's failure after a success the daemon missed) must not
      // end it first and leave the owed outcome nothing to settle. The
      // refused save dropped the cache, so it answers with the run its
      // history holds, never a missing one.
      if (!owed && this.owesCompletion(runId))
        return await this.heldRun(activityId, runId);
      // The run as this settlement leaves it in memory, for an answer while
      // its owed completion waits and its history can't be read either.
      const admitted = this.file?.recentRuns.find(
        (entry) => entry.id === runId && entry.activityId === activityId,
      );
      return this.guardSettlement(
        `complete:${runId}`,
        () => this.completeRun(activityId, runId, outcome, true),
        async () => {
          const file = await this.ensureFile();
          const run = file.recentRuns.find((entry) => entry.id === runId);
          const activity = file.activities.find(
            (entry) => entry.id === activityId,
          );
          if (!run) {
            const archived = await this.archive.findRun(activityId, runId);
            if (!archived) return null;
            archived.status = outcome.status;
            archived.cancellable = false;
            archived.completedAt = new Date().toISOString();
            archived.durationMs = Math.max(
              0,
              Date.parse(archived.completedAt) - Date.parse(archived.startedAt),
            );
            archived.ifCommandOutput = outcome.ifCommandOutput;
            archived.ifCommandError = outcome.ifCommandError;
            if (outcome.status === 'success') {
              archived.result = outcome.result;
              archived.target = runTargetOf(archived, outcome.result);
              delete archived.error;
              delete archived.failureReason;
              delete archived.skipReason;
            } else if (outcome.status === 'failure') {
              archived.error = outcome.error;
              if (outcome.failureReason)
                archived.failureReason = outcome.failureReason;
              else delete archived.failureReason;
              delete archived.skipReason;
            } else {
              archived.error = outcome.message;
              delete archived.failureReason;
              archived.skipReason = outcome.skipReason;
            }
            if (activity) {
              if (
                outcome.status === 'failure' &&
                outcome.sharedPipelineReview
              ) {
                const reviewOutcome = outcome.sharedPipelineReview;
                if (
                  actionMatchesSharedPipelineReviewOutcome(
                    activity.action,
                    reviewOutcome,
                  )
                ) {
                  activity.sharedPipelineReview = reviewOutcome.review;
                }
                if (
                  activity.sharedPipelineReview === reviewOutcome.review &&
                  activity.schedule.kind === 'one_time' &&
                  !archived.manual &&
                  (this.enabledIntentRevisions.get(activity.id) ?? 0) ===
                    reviewOutcome.enabledIntentRevision
                ) {
                  activity.enabled = true;
                }
              }
              this.applyRunResult(activity, archived);
              if (outcome.status === 'skipped' && outcome.rearmBinding)
                await this.rearmBusyUsageResume(
                  file,
                  activity,
                  archived,
                  outcome.rearmBinding,
                );
            }
            await this.archive.appendRun(archived);
            if (activity) await this.persistAndNotify(file);
            this.notifyRunWatchers(archived);
            return cloneRun(archived);
          }
          if (run.status !== 'running') return cloneRun(run);
          run.status = outcome.status;
          run.cancellable = false;
          run.completedAt = new Date().toISOString();
          run.durationMs = Math.max(
            0,
            Date.parse(run.completedAt) - Date.parse(run.startedAt),
          );
          run.ifCommandOutput = outcome.ifCommandOutput;
          run.ifCommandError = outcome.ifCommandError;
          if (outcome.status === 'success') {
            run.result = outcome.result;
            run.target = runTargetOf(run, outcome.result);
            delete run.error;
            delete run.failureReason;
            delete run.skipReason;
          } else if (outcome.status === 'failure') {
            run.error = outcome.error;
            if (outcome.failureReason)
              run.failureReason = outcome.failureReason;
            else delete run.failureReason;
            delete run.skipReason;
          } else {
            run.error = outcome.message;
            delete run.failureReason;
            run.skipReason = outcome.skipReason;
          }
          if (activity) {
            if (outcome.status === 'failure' && outcome.sharedPipelineReview) {
              const reviewOutcome = outcome.sharedPipelineReview;
              if (
                actionMatchesSharedPipelineReviewOutcome(
                  activity.action,
                  reviewOutcome,
                )
              ) {
                activity.sharedPipelineReview = reviewOutcome.review;
              }
              if (
                activity.sharedPipelineReview === reviewOutcome.review &&
                activity.schedule.kind === 'one_time' &&
                !run.manual &&
                (this.enabledIntentRevisions.get(activity.id) ?? 0) ===
                  reviewOutcome.enabledIntentRevision
              ) {
                activity.enabled = true;
              }
            }
            this.applyRunResult(activity, run);
            if (outcome.status === 'skipped' && outcome.rearmBinding)
              await this.rearmBusyUsageResume(
                file,
                activity,
                run,
                outcome.rearmBinding,
              );
          }
          await this.archive.appendRun(run);
          await this.persistAndNotify(file);
          this.notifyRunWatchers(run);
          return cloneRun(run);
        },
      ).then(
        (settled) => {
          this.owedRunResponses.delete(runId);
          return settled;
        },
        (error: unknown) => {
          if (
            admitted &&
            this.owesCompletion(runId) &&
            !this.owedRunResponses.has(runId)
          )
            this.owedRunResponses.set(runId, cloneRun(admitted));
          // A sibling's refused completion dropped the cache before this one
          // read it: the run as Run now admitted it, with this outcome.
          const admission = this.admittedRunResponses.get(runId);
          if (
            !admitted &&
            admission?.activityId === activityId &&
            admission.status === 'running' &&
            this.owesCompletion(runId) &&
            !this.owedRunResponses.has(runId)
          ) {
            const response = cloneRun(admission);
            response.status = outcome.status;
            response.cancellable = false;
            response.completedAt = new Date().toISOString();
            response.durationMs = Math.max(
              0,
              Date.parse(response.completedAt) - Date.parse(response.startedAt),
            );
            response.ifCommandOutput = outcome.ifCommandOutput;
            response.ifCommandError = outcome.ifCommandError;
            if (outcome.status === 'success') {
              response.result = outcome.result;
              response.target = runTargetOf(response, outcome.result);
              delete response.error;
              delete response.failureReason;
              delete response.skipReason;
            } else if (outcome.status === 'failure') {
              response.error = outcome.error;
              if (outcome.failureReason)
                response.failureReason = outcome.failureReason;
              else delete response.failureReason;
              delete response.skipReason;
            } else {
              response.error = outcome.message;
              delete response.failureReason;
              response.skipReason = outcome.skipReason;
            }
            this.owedRunResponses.set(runId, response);
          }
          throw error;
        },
      );
    });
  }

  /**
   * Record the workflow a run started (CAN-9951). The run stays `running`
   * until {@link settleWorkflowRun} ends it. It never throws: the workflow
   * already runs, so a failed write must not record the run as failed. The
   * next write of the file saves it.
   */
  private async markRunAwaitingWorkflow(
    activityId: string,
    runId: string,
    executionId: string,
    dispatched: {
      result: NonNullable<ScheduledActivityRun['result']>;
      ifCommandOutput?: string;
      ifCommandError?: string;
    },
    /** Set by the owed retry of a refused link; it throws to stay owed. */
    owed = false,
    /** The run's watcher already heard of its workflow. */
    notified = false,
  ): Promise<ScheduledActivityRun | null> {
    const relink =
      (watched: boolean) => (): Promise<ScheduledActivityRun | null> =>
        this.markRunAwaitingWorkflow(
          activityId,
          runId,
          executionId,
          dispatched,
          true,
          watched,
        );
    return this.enqueueMutation(async () => {
      const early = this.earlyWorkflowEnds.get(executionId);
      const earlyOutcome = early ? workflowRunOutcome(early.status) : null;
      let file: AutomationsFile;
      // Its run stays live while that end is owed (CAN-9910 A2-core).
      if (early && earlyOutcome) this.earlyEndRuns.set(executionId, runId);
      try {
        // With the end buffered, a refused read owes the same retry as a
        // refused settlement: it links the run and settles it from the
        // state loaded then, so the dispatch failure fallback never runs.
        // Without it, the workflow already runs: a refused read owes a
        // retry that links the run however its end arrives, so the failure
        // fallback never fails it without its execution.
        file =
          early && earlyOutcome
            ? await this.guardSettlement(
                `workflow:${executionId}`,
                () =>
                  this.enqueueMutation(() =>
                    this.settleEarlyWorkflowEnd(
                      activityId,
                      runId,
                      executionId,
                      dispatched,
                      early,
                      earlyOutcome,
                      !notified,
                    ),
                  ),
                () => this.ensureFile(),
              )
            : await this.guardSettlement(
                `link:${runId}`,
                relink(notified),
                () => this.ensureFile(),
              );
      } catch (error) {
        if (owed) throw error;
        if (early && earlyOutcome)
          logMainProcessError('Failed to record how a workflow ended', error);
        else if (this.settlementRetries.has(`link:${runId}`))
          logMainProcessError(
            'Failed to record the workflow a run started',
            error,
          );
        else throw error;
        return (
          this.linkedRunResponse(activityId, runId, dispatched) ??
          (await this.heldRun(activityId, runId))
        );
      }
      const run = file.recentRuns.find(
        (entry) => entry.id === runId && entry.activityId === activityId,
      );
      if (!run || run.status !== 'running') {
        this.earlyWorkflowEnds.delete(executionId);
        return run ? cloneRun(run) : null;
      }
      run.cancellable = false;
      run.result = dispatched.result;
      run.target = runTargetOf(run, dispatched.result);
      run.ifCommandOutput = dispatched.ifCommandOutput;
      run.ifCommandError = dispatched.ifCommandError;
      try {
        // The link stays owed until it saves: an end that arrives meanwhile
        // finds no linked run, so it waits for the retry, which settles it.
        await this.guardSettlement(`link:${runId}`, relink(true), async () => {
          await this.archive.appendRun(run);
          await this.persistAndNotify(file);
        });
      } catch (error) {
        if (owed) throw error;
        logMainProcessError(
          'Failed to record the workflow a run started',
          error,
        );
      }
      if (!notified) this.notifyRunWatchers(run);
      // CAN-5727: its workflow paused for credits before this link saved.
      if (this.earlyCreditPauses.has(executionId)) {
        try {
          await this.holdLinkedRunForCredits(file, run);
          this.earlyCreditPauses.delete(executionId);
        } catch (error) {
          // Kept: the next due pass tries again.
          logMainProcessError(
            'Failed to hold a schedule that ran out of credits',
            error,
          );
        }
      }
      if (!early || !earlyOutcome) {
        this.earlyWorkflowEnds.delete(executionId);
        return cloneRun(run);
      }
      // The end is kept until it saves, with the run it belongs to and the
      // workflow it started: a refused save of both leaves no run linked to
      // the execution, so the owed retry links it again before it settles.
      try {
        const settled = await this.settleEarlyWorkflowEnd(
          activityId,
          runId,
          executionId,
          dispatched,
          early,
          earlyOutcome,
        );
        return settled ?? cloneRun(run);
      } catch (error) {
        logMainProcessError('Failed to record how a workflow ended', error);
        return cloneRun(run);
      }
    });
  }

  /**
   * The run a Run now admitted, linked to the workflow it started: its
   * answer while the read that records the link is owed.
   */
  private linkedRunResponse(
    activityId: string,
    runId: string,
    dispatched: {
      result: NonNullable<ScheduledActivityRun['result']>;
      ifCommandOutput?: string;
      ifCommandError?: string;
    },
  ): ScheduledActivityRun | null {
    const admission = this.admittedRunResponses.get(runId);
    if (admission?.activityId !== activityId || admission.status !== 'running')
      return null;
    const response = cloneRun(admission);
    response.cancellable = false;
    response.result = dispatched.result;
    response.target = runTargetOf(response, dispatched.result);
    response.ifCommandOutput = dispatched.ifCommandOutput;
    response.ifCommandError = dispatched.ifCommandError;
    return response;
  }

  /**
   * Settles a run with the end its workflow reported before the run recorded
   * it. Runs inside the mutation queue; a refused save owes a retry that
   * runs it again from the state loaded then.
   */
  private async settleEarlyWorkflowEnd(
    activityId: string,
    runId: string,
    executionId: string,
    dispatched: {
      result: NonNullable<ScheduledActivityRun['result']>;
      ifCommandOutput?: string;
      ifCommandError?: string;
    },
    early: ExecutionState,
    outcome: WorkflowRunOutcome,
    /**
     * The run's watcher never heard of its workflow (the read that links
     * them was refused), so the settled run is delivered to it, once.
     */
    notify = false,
  ): Promise<ScheduledActivityRun | null> {
    const settled = await this.guardSettlement(
      `workflow:${executionId}`,
      () =>
        this.enqueueMutation(() =>
          this.settleEarlyWorkflowEnd(
            activityId,
            runId,
            executionId,
            dispatched,
            early,
            outcome,
            notify,
          ),
        ),
      async () => {
        const current = await this.ensureFile();
        let waiting = current.recentRuns.find(
          (entry) =>
            automationRunAwaitsWorkflow(entry) &&
            entry.result?.pipelineExecutionId === executionId,
        );
        if (!waiting) {
          // The save that linked the run to its workflow was refused too.
          waiting = current.recentRuns.find(
            (entry) =>
              entry.id === runId &&
              entry.activityId === activityId &&
              entry.status === 'running',
          );
          if (!waiting) return null;
          waiting.cancellable = false;
          waiting.result = dispatched.result;
          waiting.target = runTargetOf(waiting, dispatched.result);
          waiting.ifCommandOutput = dispatched.ifCommandOutput;
          waiting.ifCommandError = dispatched.ifCommandError;
        }
        return await this.settleAwaitingRun(
          current,
          waiting,
          outcome,
          early,
          notify,
        );
      },
    );
    if (settled) this.earlyWorkflowEnds.delete(executionId);
    return settled;
  }

  /**
   * End the run that waits for this execution with its outcome (CAN-9951):
   * the one place such a run ends. Only its first terminal state counts, so
   * a repeated event changes nothing.
   */
  /**
   * CAN-5727: a scheduled workflow paused because its AI Credits ran out
   * holds its schedule, so the next due time doesn't start another run that
   * pauses the same way. The paused run itself waits to be resumed.
   */
  async holdForCreditsPausedWorkflow(executionId: string): Promise<void> {
    await this.enqueueMutation(async (): Promise<void> => {
      // Kept until the hold saves, before anything that can fail: the run's
      // link, a failed read or save's retry on the next due pass, or startup
      // recovery applies it.
      this.earlyCreditPauses.add(executionId);
      for (const id of this.earlyCreditPauses) {
        if (this.earlyCreditPauses.size <= EARLY_WORKFLOW_ENDS_MAX) break;
        this.earlyCreditPauses.delete(id);
      }
      const file = await this.ensureFile();
      const run = file.recentRuns.find(
        (entry) =>
          automationRunAwaitsWorkflow(entry) &&
          entry.result?.pipelineExecutionId === executionId,
      );
      if (!run) return;
      try {
        await this.holdLinkedRunForCredits(file, run);
      } catch (error) {
        // Reload what was saved; the next due pass tries again.
        this.discardLiveState();
        throw error;
      }
      this.earlyCreditPauses.delete(executionId);
    });
  }

  /** Try again the credit pauses whose hold hasn't saved yet. */
  private async retryCreditPauses(): Promise<void> {
    for (const executionId of Array.from(this.earlyCreditPauses))
      await this.holdForCreditsPausedWorkflow(executionId).catch(
        (error: unknown) =>
          logMainProcessError(
            'Failed to hold a schedule that ran out of credits',
            error,
          ),
      );
  }

  /** Holds the schedule of a linked run whose workflow paused for credits. */
  private async holdLinkedRunForCredits(
    file: AutomationsFile,
    run: ScheduledActivityRun,
  ): Promise<void> {
    const activity = file.activities.find(
      (entry) => entry.id === run.activityId,
    );
    // A Run now refusal tests nothing about the schedule's own due times.
    // A run that started later and already succeeded decides.
    if (
      !activity ||
      run.manual ||
      scheduleResetSince(activity, run) ||
      hasNewerSuccess(file.recentRuns, run)
    )
      return;
    // A workflow paused for credits stopped at one of its agent steps, or a
    // child workflow's: the wallet that step billed is the one to read again.
    const executionId = run.result?.pipelineExecutionId;
    const state =
      executionId === undefined ? null : await loadSavedExecution(executionId);
    // A workflow resumed since its pause (a retried hold) isn't refused.
    if (state && !executionOutOfAiCredits(state)) return;
    const billed = state
      ? await pausedRefusalOwner(activity, state, loadSavedExecution)
      : refusalBillingOwner(activity, 'agent_step');
    if (
      !holdForCredits(
        activity,
        billed,
        new Date(),
        await this.refusedWorkflowRevision(activity, run),
        run.startedAt,
      )
    )
      return;
    this.creditsSpendability.forget(billed);
    await this.persistAndNotify(file);
  }

  async settleWorkflowRun(
    executionId: string,
    end: ExecutionState | 'missing' | 'discarded',
  ): Promise<void> {
    const state = typeof end === 'string' ? null : end;
    const outcome = workflowRunOutcome(
      typeof end === 'string' ? end : end.status,
    );
    if (!outcome) return;
    await this.enqueueMutation(
      async (): Promise<void> =>
        this.guardSettlement(
          `workflow:${executionId}`,
          () => this.settleWorkflowRun(executionId, end),
          async () => {
            const file = await this.ensureFile();
            const run = file.recentRuns.find(
              (entry) =>
                automationRunAwaitsWorkflow(entry) &&
                entry.result?.pipelineExecutionId === executionId,
            );
            if (run) {
              await this.settleAwaitingRun(file, run, outcome, state);
              return;
            }
            const initiator = state?.initiator;
            if (
              !state ||
              initiator?.kind !== 'automation' ||
              !isActivityRunning(file, initiator.automationId)
            )
              return;
            this.earlyWorkflowEnds.set(executionId, state);
            for (const id of Array.from(this.earlyWorkflowEnds.keys())) {
              if (this.earlyWorkflowEnds.size <= EARLY_WORKFLOW_ENDS_MAX) break;
              this.earlyWorkflowEnds.delete(id);
            }
          },
        ),
    );
  }

  // The archive append succeeded but the state write failed or lost its
  // reply. Once reported from the archive, remember the run only until a
  // write replaces the stale running row, so another reload cannot repeat it.
  private readonly workflowNotifications = new Map<
    string,
    ScheduledActivityRun | 'reported'
  >();
  private sweepAfterSettlementReload = false;

  /**
   * Settles on a copy inside the mutation queue. When the initial link read
   * failed, queue the watcher event as we publish the saved end. Delivery
   * itself waits for the watcher module to load (CAN-9951).
   */
  private async settleAwaitingRun(
    file: AutomationsFile,
    run: ScheduledActivityRun,
    outcome: WorkflowRunOutcome,
    state: ExecutionState | null,
    notify = false,
  ): Promise<ScheduledActivityRun> {
    const endedAt = Date.parse(state?.completed_at ?? '');
    const completedAt = new Date(
      Number.isFinite(endedAt) ? endedAt : Date.now(),
    ).toISOString();
    const sent = state ? lastChatSendRunResult(state) : undefined;
    // CAN-5727: a run refused for AI Credits, at one of its own reply waits
    // or in a child workflow, says so, and holds its schedule.
    const refusing =
      outcome.status === 'failure' && state !== null
        ? await refusingExecution(state, loadSavedExecution)
        : undefined;
    // CAN-10634: a workflow that succeeded without updating the artifact its
    // automation keeps up to date fails the run, with why. The workflow's own
    // failure or cancel keeps its own outcome.
    const refusal = findRunRepublishRefusal({
      activityId: run.activityId,
      startedAt: run.startedAt,
      executionId: run.result?.pipelineExecutionId,
    });
    const notPublished =
      outcome.status === 'success' ? refusal?.error : undefined;
    const ended: WorkflowRunOutcome =
      notPublished === undefined
        ? outcome
        : { status: 'failure', error: notPublished };
    const settled: ScheduledActivityRun = {
      ...cloneRun(run),
      status: ended.status,
      ...(refusing ? { failureReason: 'no_credits' } : {}),
      completedAt,
      durationMs: Math.max(
        0,
        Date.parse(completedAt) - Date.parse(run.startedAt),
      ),
      ...(ended.error === undefined ? {} : { error: ended.error }),
      ...(notPublished === undefined
        ? {}
        : { failureReason: 'artifact_not_published' as const }),
      ...(sent
        ? {
            result: {
              ...sent,
              pipelineExecutionId: run.result?.pipelineExecutionId,
            },
          }
        : {}),
    };
    // The archive is written first, as for every terminal run.
    await this.archive.appendRun(settled);
    // The archive holds the run's end, and a reload settles from it, so its
    // refusal is no longer needed. A refused append keeps it for the retry.
    if (refusal)
      settleRunRepublishRefusal(refusal, run.result?.pipelineExecutionId);
    // list() reads the cache outside the queue. Isolate both the outcome
    // and any bindings writeFile removes until the daemon confirms the save.
    const saved: AutomationsFile = {
      ...file,
      activities: file.activities.map(cloneStoredActivity),
      recentRuns: trimRecentRuns(
        file.recentRuns.map((entry) => (entry === run ? settled : entry)),
      ),
    };
    try {
      const activity = saved.activities.find(
        (entry) => entry.id === run.activityId,
      );
      if (activity)
        await this.applySettledWorkflowRun(
          activity,
          settled,
          saved.recentRuns,
          refusing ? await refusalWallet(activity, refusing) : undefined,
          refusing ? refusalSignInProvider(refusing) : undefined,
        );
      await this.writeFile(saved, undefined, {
        live: file,
        settled,
        notify,
      });
    } catch (error) {
      if (notify) this.workflowNotifications.set(run.id, settled);
      // The archive already holds the end: the reload settles the row from
      // it instead of keeping it running.
      this.discardLiveState();
      throw error;
    }
    try {
      this.surfaces?.onChange?.(await contextSnapshot(file));
    } catch (error) {
      logMainProcessError('Failed to notify automation surfaces', error);
    }
    return cloneRun(settled);
  }

  /**
   * A routine can run again while an earlier run's workflow goes on, so runs
   * can end out of order. The last result stays that of the run that started
   * last, and the failure count follows the order they started in. The
   * history has every run, while the recent runs are shared by all routines.
   */
  private async applySettledRunResult(
    activity: ScheduledActivity,
    run: ScheduledActivityRun,
  ): Promise<void> {
    const { newer, failures } = await this.archive.settlement(
      run.activityId,
      run.startedAt,
    );
    if (!newer) {
      this.applyRunResult(activity, run);
      return;
    }
    if (run.status !== 'success' && run.status !== 'failure') return;
    activity.failureCount = failures;
  }

  /**
   * A workflow run's result, with its effect on a credits hold (CAN-5727): a
   * run refused for credits holds its schedule and a success ends the hold,
   * but only from the run that started last, and a refusal only when the
   * schedule still runs what it ran when the run started.
   */
  private async applySettledWorkflowRun(
    activity: ScheduledActivity,
    run: ScheduledActivityRun,
    runs: readonly ScheduledActivityRun[],
    /** From the run's execution: the wallet its refused chat billed. */
    billed?: WorkOwner,
    /** From the run's execution: a provider whose sign-in also fixes it. */
    signInProvider?: 'claude' | 'codex' | 'either',
  ): Promise<void> {
    await this.applySettledRunResult(activity, run);
    // A success ends the hold only from the run that started last (still
    // going, or ended). A refusal holds unless a later run already
    // succeeded: a later run still going may never reach the billed step
    // first, and its success ends the hold anyway.
    if (run.status === 'success') {
      if (!hasNewerDispatchedRun(runs, run)) delete activity.creditsHold;
    } else if (
      run.failureReason === 'no_credits' &&
      !run.manual &&
      !scheduleResetSince(activity, run) &&
      !hasNewerSuccess(runs, run)
    ) {
      // A terminal refusal is a chat reply's (an agent step pauses).
      const held = holdForCredits(
        activity,
        // The watched chat's wallet when the execution says; a record from
        // before that is read by its last send.
        billed ??
          refusalBillingOwner(
            activity,
            run.result?.appAdvisorChatId !== undefined ||
              (run.result?.projectId !== undefined &&
                isBotProjectId(run.result.projectId))
              ? 'bot_chat_reply'
              : 'chat_reply',
          ),
        new Date(),
        await this.refusedWorkflowRevision(activity, run),
        run.startedAt,
        signInProvider,
      );
      // A funded answer read before the refusal no longer counts.
      if (held) this.creditsSpendability.forget(creditsWorkOwner(activity));
    }
  }

  /**
   * CAN-5727: whether `provider`'s own account is confirmed signed in on this
   * computer. An inconclusive probe (a timeout, a missing binary) is not a
   * sign-in here, so the hold falls through to its balance check.
   */
  /**
   * CAN-5727: whether the sign-in a hold names is confirmed: that provider's,
   * or, for `either`, Claude's or Codex's.
   */
  private async signInRemedied(
    provider: 'claude' | 'codex' | 'either',
  ): Promise<boolean> {
    if (provider !== 'either') return this.providerSignedIn(provider);
    return (
      (await this.providerSignedIn('claude')) ||
      (await this.providerSignedIn('codex'))
    );
  }

  private async providerSignedIn(
    provider: 'claude' | 'codex',
  ): Promise<boolean> {
    const {
      getCachedClaudeAuthStatusObserved,
      getCachedCodexAuthStatusObserved,
    } = await import('../auth/provider-auth-state');
    try {
      const status =
        provider === 'claude'
          ? await getCachedClaudeAuthStatusObserved('credits-hold')
          : await getCachedCodexAuthStatusObserved('credits-hold');
      return status.probeFailed !== true && status.authenticated === true;
    } catch {
      return false;
    }
  }

  /**
   * CAN-5727: the project workflow revision `run` ran: the one recorded when
   * it dispatched, else the checkout's now (a run from before a restart).
   */
  private async refusedWorkflowRevision(
    activity: ScheduledActivity,
    run: ScheduledActivityRun,
  ): Promise<string | undefined> {
    return (
      this.dispatchedWorkflowRevisions.get(run.id) ??
      (await this.projectWorkflowRevision(activity))
    );
  }

  /**
   * CAN-5727: the fingerprint of the project workflow a schedule runs, as
   * read from its checkout now; undefined for any other schedule or when it
   * can't be read.
   */
  private async projectWorkflowRevision(
    activity: ScheduledActivity,
  ): Promise<string | undefined> {
    // A schedule with no source runs a project workflow when its fire finds
    // one, as dispatch does; `scheduleProjectPipeline` reads it the same way.
    if (
      activity.action.type !== 'worktree_pipeline' ||
      (activity.action.pipelineSource !== undefined &&
        activity.action.pipelineSource !== 'project')
    )
      return undefined;
    const pipeline = await this.scheduleProjectPipeline(activity);
    return pipeline === undefined
      ? undefined
      : creditsHoldWorkflowRevision(pipeline);
  }

  /**
   * End the runs whose workflow ended while nothing told this service: the
   * app was closed, or the startup sweep finished an interrupted execution,
   * which reports no event. Does nothing until `start()` has loaded the
   * runs, which then reads them itself. A deleted record ends its run only
   * at startup, when no workflow is starting.
   */
  async reconcileWorkflowRuns(
    options: { missingEnds?: boolean } = {},
  ): Promise<void> {
    if (!this.startupRunsLoaded) return;
    const executionIds = (this.file?.recentRuns ?? [])
      .filter(automationRunAwaitsWorkflow)
      .map((run) => run.result?.pipelineExecutionId);
    for (const executionId of executionIds) {
      if (executionId === undefined) continue;
      try {
        const state = await loadExecutionState(
          executionId,
          join(getDataDir(), 'pipeline-executions'),
        );
        // CAN-5727: a workflow that paused for credits while nothing heard
        // it still holds its schedule.
        if (state?.status === 'paused' && executionOutOfAiCredits(state))
          await this.holdForCreditsPausedWorkflow(executionId);
        else if (state || options.missingEnds)
          await this.settleWorkflowRun(executionId, state ?? 'missing');
      } catch (error) {
        logMainProcessError('Failed to read how a workflow ended', error);
      }
    }
  }

  /**
   * A busy scheduled usage check sent nothing (CAN-8505), so it waits again,
   * unless someone changed it meanwhile: turned it on or off, removed it or
   * its Bot, or saved another check for the same interruption. A run time
   * saved during the run is kept; otherwise it looks again in five minutes.
   * Runs inside the mutation queue.
   */
  private async rearmBusyUsageResume(
    file: AutomationsFile,
    activity: ScheduledActivity,
    run: ScheduledActivityRun,
    binding: UsageResumeAction['usageResumeInterruption'],
  ): Promise<void> {
    if (
      run.manual ||
      activity.enabled ||
      activity.disabledReason !== undefined ||
      !firesLocally(activity) ||
      activity.schedule.kind !== 'one_time' ||
      !isUsageResumeAction(activity.action) ||
      !matchesUsageResumeBinding(
        binding,
        activity.action.usageResumeInterruption,
      ) ||
      this.usageResumeEnabledChanged.has(activity.id)
    )
      return;
    const target = usageResumeTarget(activity.action);
    if (
      file.activities.some(
        (other) =>
          other.id !== activity.id &&
          other.enabled &&
          isUsageResumeAction(other.action) &&
          isDeepStrictEqual(usageResumeTarget(other.action), target) &&
          matchesUsageResumeBinding(
            binding,
            other.action.usageResumeInterruption,
          ),
      )
    )
      return;
    if (isBotProjectId(target.projectId)) {
      try {
        const { assertBotChatScope } = await import('../bots/bot-chat-scope');
        await assertBotChatScope(target, 'send');
      } catch {
        return;
      }
    }
    const now = Date.now();
    const runAt =
      activity.schedule.runAt === run.scheduledFor
        ? nextUsageLimitResumeCheckAt({
            now,
            createdAt: Date.parse(activity.createdAt),
            retryAt: new Date(now + BUSY_USAGE_RESUME_RETRY_MS).toISOString(),
          })
        : activity.schedule.runAt;
    activity.schedule = { ...activity.schedule, runAt };
    activity.nextRunAt = runAt;
    activity.enabled = true;
    activity.updatedAt = nextActivityUpdateTime(activity.updatedAt);
  }

  /**
   * This recovery's interrupted usage checks, plus those an earlier one in
   * this process found before its save failed, whose runs the archive has
   * ended since. Each still needs a check nobody changed since that run
   * (`stored` is the state as read, before this recovery).
   */
  private withUnsavedUsageResumes(
    stored: AutomationsFile,
    recovered: AutomationsFile,
    found: InterruptedUsageResume[],
  ): InterruptedUsageResume[] {
    const interrupted = [...found];
    if (this.recoveryUnsaved)
      for (const held of this.unsavedUsageResumes) {
        if (interrupted.some(({ runId }) => runId === held.runId)) continue;
        const before = stored.activities.find(
          ({ id }) => id === held.activityId,
        );
        const after = recovered.activities.find(
          ({ id }) => id === held.activityId,
        );
        // A recovery save that landed unconfirmed left the check with the
        // revision recovery itself wrote, next to the run it ended.
        const landed =
          before?.updatedAt === held.recoveredUpdatedAt &&
          stored.recentRuns.some(
            (run) =>
              run.id === held.runId &&
              run.activityId === held.activityId &&
              run.status !== 'running',
          );
        if (!after || (before?.updatedAt !== held.revision && !landed))
          continue;
        interrupted.push({ ...held, recoveredUpdatedAt: after.updatedAt });
      }
    this.unsavedUsageResumes = interrupted;
    return interrupted;
  }

  /**
   * CAN-8505 slice 3: turn back on, once, a usage check whose resume run
   * this startup recovered as interrupted
   * ({@link interruptedUsageResumeRuns}), while nothing changed it since and
   * its chat's record still holds the same interruption. The run-time gate
   * and Bot admission still decide the send.
   */
  private async rearmInterruptedUsageResumes(
    interrupted: InterruptedUsageResume[],
  ): Promise<void> {
    if (interrupted.length === 0) return;
    await this.enqueueMutation(async () => {
      const file = await this.ensureFile();
      const entries = await desktopUsageResumeGate.readRegistry();
      const rearmed = new Map<number, ScheduledActivity>();
      for (const run of interrupted) {
        const index = file.activities.findIndex(
          (entry) => entry.id === run.activityId,
        );
        const activity = file.activities[index];
        if (
          !activity ||
          activity.updatedAt !== run.recoveredUpdatedAt ||
          activity.enabled ||
          activity.disabledReason !== undefined ||
          activity.usageResumeRestartRearmedRunId !== undefined ||
          !firesLocally(activity) ||
          activity.schedule.kind !== 'one_time' ||
          !isUsageResumeAction(activity.action)
        )
          continue;
        const target = usageResumeTarget(activity.action);
        const binding = activity.action.usageResumeInterruption;
        if (
          !matchesUsageResumeBinding(
            binding,
            usageResumeBinding(findUsageResumeEntry(entries, target)),
          ) ||
          file.activities.some(
            (other) =>
              other.id !== activity.id &&
              other.enabled &&
              isUsageResumeAction(other.action) &&
              isDeepStrictEqual(usageResumeTarget(other.action), target) &&
              matchesUsageResumeBinding(
                binding,
                other.action.usageResumeInterruption,
              ),
          )
        )
          continue;
        // A new occurrence, before the expiry cap could pull it back onto
        // the interrupted one.
        const runAtMs = Math.max(Date.now(), Date.parse(run.scheduledFor) + 1);
        if (
          !(runAtMs < Date.parse(activity.createdAt) + USAGE_RESUME_EXPIRY_MS)
        )
          continue;
        try {
          const { assertBotChatScope } = await import('../bots/bot-chat-scope');
          await assertBotChatScope(target, 'send');
        } catch {
          continue;
        }
        const runAt = new Date(runAtMs).toISOString();
        const candidate = cloneStoredActivity(activity);
        candidate.schedule = { ...activity.schedule, runAt };
        candidate.nextRunAt = runAt;
        candidate.enabled = true;
        candidate.usageResumeRestartRearmedRunId = run.runId;
        candidate.updatedAt = nextActivityUpdateTime(activity.updatedAt);
        rearmed.set(index, candidate);
      }
      if (rearmed.size === 0) return;
      const stored = new Map<number, ScheduledActivity>();
      for (const [index, candidate] of rearmed) {
        const activity = file.activities[index];
        if (activity) stored.set(index, activity);
        file.activities[index] = candidate;
      }
      try {
        await this.persistAndNotify(file);
      } catch (error) {
        for (const [index, activity] of stored)
          file.activities[index] = activity;
        throw error;
      }
    });
  }

  /**
   * Close the only window in which an automation run can be canceled. This
   * transition is archived and broadcast before action dispatch so the UI
   * never advertises Cancel for an agent turn or pipeline that already began.
   */
  private async closeCancellableWindow(
    activityId: string,
    runId: string,
  ): Promise<boolean> {
    return await this.enqueueMutation(async () => {
      this.cancellableRuns.delete(runId);
      const file = await this.ensureFile();
      const run = file.recentRuns.find((entry) => entry.id === runId);
      if (!run || run.activityId !== activityId || run.status !== 'running') {
        return false;
      }
      run.cancellable = false;
      await this.archive.appendRun(run);
      await this.persistAndNotify(file);
      return true;
    });
  }

  /**
   * The run as this process holds it while a settlement it owes waits for
   * state to read again: the loaded state, else the run's history, unless
   * that still shows it running and its refused settlement left an owed
   * outcome. It never reads state, so the owed settlement keeps its place
   * ahead of others.
   */
  private async heldRun(
    activityId: string,
    runId: string,
  ): Promise<ScheduledActivityRun | null> {
    const held =
      this.file?.recentRuns.find(
        (entry) => entry.id === runId && entry.activityId === activityId,
      ) ?? (await this.archive.findRun(activityId, runId).catch(() => null));
    const owed = this.owedRunResponses.get(runId);
    const response = owed?.activityId === activityId ? owed : null;
    if (held && (held.status !== 'running' || !response)) return cloneRun(held);
    return response ? cloneRun(response) : null;
  }

  private async readCurrentRun(
    activityId: string,
    runId: string,
  ): Promise<ScheduledActivityRun | null> {
    return await this.enqueueMutation(async () => {
      const current = (await this.ensureFile()).recentRuns.find(
        (entry) => entry.id === runId && entry.activityId === activityId,
      );
      if (current) return cloneRun(current);
      const archived = await this.archive.findRun(activityId, runId);
      return archived ? cloneRun(archived) : null;
    });
  }

  /**
   * Fire-and-forget `automation_run` watcher notification for a terminal run.
   * The watcher service is imported lazily and every failure is swallowed so
   * automation runs never fail (or block) on watcher delivery. Occurrences
   * skipped because the previous run is still active are deliberately not
   * notified — the in-flight run's own completion fires the watcher.
   *
   * A run that started a workflow is reported once, when it starts it: the
   * watcher keeps the execution and fires with its outcome when it ends, so
   * settling the run reports nothing more (CAN-9951).
   */
  private notifyRunWatchers(run: ScheduledActivityRun): void {
    const status = automationRunAwaitsWorkflow(run) ? 'success' : run.status;
    if (
      status !== 'success' &&
      status !== 'failure' &&
      status !== 'skipped' &&
      status !== 'canceled'
    ) {
      return;
    }
    this.inBackground(
      import('../app-advisor/watchers')
        .then(({ getAppAdvisorWatcherService }) =>
          getAppAdvisorWatcherService().handleAutomationRunEvent({
            kind: 'automation_run',
            ...(run.executionContext === undefined
              ? {}
              : { executionContext: run.executionContext }),
            activityId: run.activityId,
            activityName: run.activityName,
            runId: run.id,
            manual: run.manual,
            status,
            ...(run.error ? { message: run.error } : {}),
            ...(run.result ? { dispatched: { ...run.result } } : {}),
            completedAt: run.completedAt ?? new Date().toISOString(),
          }),
        )
        .catch((error) => {
          // The run outcome is already persisted; a failed notification is
          // recovered by the watcher service's startup missed-run replay, but
          // it should not disappear silently in the meantime.
          logMainProcessError('Automation watcher notification failed', error);
        }),
    );
  }

  private async reserveIdempotencyKey(args: {
    activityId: string;
    runId: string;
    key: string;
    scope: AutomationIfCommandIdempotencyScope;
  }): Promise<'reserved' | 'duplicate' | 'missing-run'> {
    return this.enqueueMutation(async () => {
      const file = await this.ensureFile();
      const run = file.recentRuns.find((entry) => entry.id === args.runId);
      if (!run) return 'missing-run';
      const duplicate = file.recentRuns.some(
        (entry) =>
          entry.id !== args.runId &&
          isIdempotencyScopeMatch(
            {
              activityId: args.activityId,
              key: args.key,
              scope: args.scope,
            },
            entry,
          ),
      );
      if (duplicate) return 'duplicate';

      run.idempotencyKey = args.key;
      run.idempotencyScope = args.scope;
      await this.persistAndNotify(file);
      return 'reserved';
    });
  }

  private applyRunResult(
    activity: ScheduledActivity,
    run: ScheduledActivityRun,
  ): void {
    if (run.status === 'running' || run.status === 'missed') return;
    activity.lastRunAt = run.completedAt ?? new Date().toISOString();
    // Never back: the last slot passed may be one the cloud fired before the
    // schedule moved back, later than a run here by this computer's clock
    // (CAN-6917).
    const passed = Date.parse(activity.lastScheduledFor ?? '');
    if (!Number.isFinite(passed) || passed < Date.parse(run.scheduledFor))
      activity.lastScheduledFor = run.scheduledFor;
    activity.lastResult = {
      status: run.status,
      completedAt: activity.lastRunAt,
      ...(run.error ? { message: run.error } : {}),
      ...(run.result ? { result: run.result } : {}),
    };
    if (run.status === 'success') {
      activity.failureCount = 0;
    } else if (run.status === 'failure') {
      activity.failureCount += 1;
    }
    activity.updatedAt = nextActivityUpdateTime(activity.updatedAt);
  }

  private async executeAction(
    activity: ScheduledActivity,
    ifCommandOutput?: string,
    /** The run was not the user's own, so its chat opens behind the current tab. */
    background = false,
    runId: string = randomUUID(),
  ): Promise<NonNullable<ScheduledActivityRun['result']>> {
    // CAN-9910: check again after asynchronous target and package validation.
    if (
      isScheduleHeldFailClosed(activity.id) ||
      this.isActivityHeldFailClosed(
        (await this.ensureFile()).activities,
        activity,
      )
    )
      throw new Error(SCHEDULE_FAIL_CLOSED_RUN_MESSAGE);
    await this.assertTargetCompatibility(activity, true, undefined, background);
    // A chat automation that converts runs only as its workflow; the native
    // chat dispatch below serves the ones that stay native.
    if (refusesNativeChatDispatch(activity)) {
      logMainProcessError(
        'A convertible chat automation reached the native chat dispatch',
        {
          operation: 'dispatch-unconverted-chat-automation',
          actionType: activity.action.type,
        },
      );
      throw new UnconvertedChatAutomationError();
    }
    const executionContext = backgroundExecutionContextEnabled()
      ? activity.executionContext
      : undefined;
    // CAN-10162: the Bots behind this run (its schedule's author's, and a
    // Bot's Run now's), kept on a native send's message.
    const runBotModeOrigins = unionStoredBotModeOrigins(
      authorBotModeOrigins(scheduleRunAgentAuthor(activity)),
      this.runNowBotModeOrigins.get(runId),
    );
    const nativeBotModeOrigins =
      runBotModeOrigins === undefined
        ? {}
        : { botModeOrigins: runBotModeOrigins };
    const interpolatedAction =
      ifCommandOutput !== undefined
        ? interpolateAutomationActionIfCommandOutput(
            activity.action,
            ifCommandOutput,
          )
        : activity.action;
    const action =
      automationActionWithCurrentWorktreeReferences(interpolatedAction);
    const packageOverlay =
      action.type === 'app_advisor_prompt' ||
      action.type === 'standalone_prompt' ||
      action.type === 'worktree_prompt'
        ? await resolveInstalledAutomationPackageOverlay(
            activity.id,
            activity.installedFrom?.capabilityPackage,
          )
        : undefined;
    const automationPipelinePackage =
      action.type === 'worktree_pipeline'
        ? await this.automationPipelinePackage(activity)
        : undefined;
    // A converted install's package is verified before its run starts, as
    // its native prompt's was; the generated send step applies it (CAN-5479).
    // Another schedule of its workflow runs with the owner's (CAN-6065).
    const currentActivities = (await this.ensureFile()).activities;
    if (action.type === 'worktree_pipeline')
      await verifyOwnedPipelinePackage(currentActivities, activity);
    if (this.isActivityHeldFailClosed(currentActivities, activity))
      throw new Error(SCHEDULE_FAIL_CLOSED_RUN_MESSAGE);
    switch (action.type) {
      case 'app_advisor_prompt': {
        if (!this.surfaces) {
          throw new Error('Automations service is not configured.');
        }
        // BOTS-15: the native send only reaches the default Bot. A custom
        // Bot runs through its converted workflow; fail closed rather than
        // posting into the Orchestrator.
        if (action.botId !== undefined && action.botId !== APP_ADVISOR_BOT_ID) {
          throw new Error(nativeCustomBotRunMessage(action.botId));
        }
        const preferences = await readPreferencesFile();
        const startSelection = namesConcreteAutomationModel(action)
          ? undefined
          : await appAdvisorAutomationStartSelection(action, preferences);
        const { model, providerType, executionHarness, modelConfig } =
          resolveAutomationPromptModelSettings(
            action,
            // Present only when the default was actually resolved above. When
            // the action named its own model this is `undefined`, matching the
            // other two prompt cases, and the thinking level is recovered from
            // the named model's provider instead.
            startSelection
              ? {
                  selection: startSelection,
                  requireModel: (): {
                    model: ChatModel;
                    thinkingLevel: ThinkingLevel;
                  } => startSelection,
                }
              : undefined,
            preferences.defaultChatModelByProvider,
            // App Advisor's own surface setting: applied regardless of which model
            // the automation names, matching the renderer's `resolveTabDefaults`.
            preferences.appAdvisorThinkingLevel,
            preferences.providerModelConfigDefaults,
          );
        await assertAgentModelAdmission(model, {
          projectId: APP_ADVISOR_PROJECT_ID,
          worktreeId: APP_ADVISOR_WORKTREE_ID,
          executionHarness,
        });
        // App Advisor runs Cursor on the managed runtime like a worktree chat;
        // gate before the window opens so a disconnected runtime fails here.
        if (
          executionHarness === 'cursor' &&
          !(await isCursorRuntimeAvailable())
        )
          throw new Error('Connect Cursor in Settings to use it in workflows.');
        const pluginSelections = await resolveAutomationPromptPlugins(
          defaultPluginSelections(preferences.appAdvisorPluginSelections),
          action.plugins,
          action.pluginSelections,
        );
        const approvalMode = await resolveAutomationApprovalMode(
          APP_ADVISOR_PROJECT_ID,
          action.approvalMode,
        );
        const resolvedPrompt = await resolveConfiguredPrompt({
          projectId: APP_ADVISOR_PROJECT_ID,
          worktreeId: APP_ADVISOR_WORKTREE_ID,
          providerType,
          executionHarness,
          prompt: action.prompt,
          promptReferences: action.promptReferences,
        });
        const dispatchPluginSelections =
          resolvedPrompt.referencedPluginSelections
            ? mergePluginSelections(
                pluginSelections,
                resolvedPrompt.referencedPluginSelections,
              )
            : pluginSelections;
        await this.authorizePromptPlugins(
          activity,
          {
            projectId: APP_ADVISOR_PROJECT_ID,
            worktreeId: APP_ADVISOR_WORKTREE_ID,
          },
          dispatchPluginSelections,
          model,
        );
        // The native quick prompt refused a Work Entry that is gone with this
        // text; the port would read it as an unreachable chat.
        if (
          action.workEntryId !== undefined &&
          !(await listWorkEntryIds(APP_ADVISOR_PROJECT_ID)).includes(
            action.workEntryId,
          )
        )
          throw new Error(
            `Unknown App Advisor work entry ${action.workEntryId}.`,
          );
        // CAN-5380: the automation's own Work Entry and chat, through the
        // shared port instead of the renderer's quick prompt. A new entry is
        // the planned task, and its founding chat shares its ID, as the quick
        // prompt's entry shared its chat's.
        const caller = await automationSendCaller(
          activity,
          {
            projectId: APP_ADVISOR_PROJECT_ID,
          },
          this.runNowBotModeOrigins.get(runId),
        );
        const ids = automationSendIds(runId, 'create', executionHarness);
        const surfaces = this.appAdvisorSurfaces();
        // The quick prompt sent its text trimmed, unless resolved file
        // references needed the untrimmed offsets.
        const initialMessage = resolvedPrompt.fileReferences?.length
          ? resolvedPrompt.prompt
          : resolvedPrompt.prompt.trim();
        const automationDispatch = {
          version: 1 as const,
          automationName: activity.name,
          ...automationSharedConnectionWrites(activity),
          // The quick prompt always focused its chat in the window.
          presentation: 'foreground' as const,
          executionContext: executionContext ?? 'personal',
          ...(packageOverlay ? { packageOverlay } : {}),
        };
        // CAN-9022: with Bots on and no chosen task, the automation's own
        // tab beside the Orchestrator's Primary, not a new task per run.
        const primaryTab =
          action.workEntryId === undefined
            ? await this.primaryTabFor(activity.id)
            : null;
        if (primaryTab?.kind === 'reuse') {
          const target = {
            projectId: APP_ADVISOR_PROJECT_ID,
            worktreeId: BOT_PRIMARY_SCOPE_ID,
            chatId: primaryTab.chatId,
          };
          // Each run applies the automation's settings to its tab, as a
          // new tab's seed would.
          const turnOverride = await resolveChatTurnOverride(
            target,
            await buildExistingTabDispatchOptions(
              target.projectId,
              target.worktreeId,
              target.chatId,
            ),
            {
              model,
              approvalCompatibleDefault: true,
              ...(modelConfig ? { modelConfig } : {}),
              planMode: action.planMode === true,
              approvalMode,
              ...(pluginSelections || resolvedPrompt.referencedPluginSelections
                ? { pluginSelections: dispatchPluginSelections }
                : {}),
            },
          );
          const sendIds = automationSendIds(runId, 'session', executionHarness);
          const beforeCommit = this.nativeDispatchCommitGuard(
            currentActivities,
            activity,
          );
          beforeCommit();
          await dispatchAutomationAction(
            {
              type: 'bots.send_message',
              botId: APP_ADVISOR_BOT_ID,
              taskId: BOT_PRIMARY_SCOPE_ID,
              chatId: target.chatId,
              text: initialMessage,
            },
            caller,
            {
              actionType: action.type,
              turnOverride,
              ...(resolvedPrompt.fileReferences
                ? {
                    composition: {
                      fileReferences: resolvedPrompt.fileReferences,
                    },
                  }
                : {}),
              fixedIds: sendIds,
              automationDispatch,
              beforeCommit,
              ...(surfaces ? { surfaces } : {}),
            },
          );
          return {
            appAdvisorChatId: target.chatId,
            userMessageId: sendIds.userMessageId,
          };
        }
        const beforeCommit = this.nativeDispatchCommitGuard(
          currentActivities,
          activity,
        );
        beforeCommit();
        const created = await dispatchAutomationCreation(
          primaryTab
            ? {
                type: 'bots.create_task_chat',
                botId: APP_ADVISOR_BOT_ID,
                taskId: BOT_PRIMARY_SCOPE_ID,
                initialMessage,
              }
            : action.workEntryId === undefined
              ? {
                  type: 'bots.create_task',
                  botId: APP_ADVISOR_BOT_ID,
                  title: workEntryTitle(activity.name),
                  initialMessage,
                }
              : {
                  type: 'bots.create_task_chat',
                  botId: APP_ADVISOR_BOT_ID,
                  taskId: action.workEntryId,
                  initialMessage,
                },
          caller,
          {
            actionType: action.type,
            ...(primaryTab ? { primaryScopeTab: true } : {}),
            ...(action.workEntryId === undefined && !primaryTab
              ? { plannedTaskId: ids.taskId }
              : {}),
            newChatSeed: {
              model,
              providerType,
              modelConfig,
              planMode: action.planMode === true,
              approvalMode,
              ...(pluginSelections || resolvedPrompt.referencedPluginSelections
                ? { pluginSelections: dispatchPluginSelections }
                : {}),
            },
            ...(resolvedPrompt.fileReferences
              ? {
                  composition: {
                    fileReferences: resolvedPrompt.fileReferences,
                  },
                }
              : {}),
            fixedIds: ids,
            automationDispatch,
            beforeCommit,
            ...(surfaces ? { surfaces } : {}),
            // CAN-9022: the new tab is the automation's from its commit,
            // before the message is sent, so a failed send never leaves a
            // second tab next run.
            ...(primaryTab
              ? {
                  onChatResolved: ({
                    chatId,
                  }: {
                    chatId: string;
                  }): Promise<void> =>
                    this.rememberPrimaryTab(activity.id, chatId),
                }
              : {}),
          },
        );
        if (!primaryTab && action.workEntryId === undefined) {
          await assignNewAutomationItemToSidebarGroup({
            scope: { appAdvisor: true },
            itemId: created.address.taskId,
            name: action.sidebarGroupName,
          });
        }
        return {
          appAdvisorChatId: created.address.chatId,
          userMessageId: created.input.messageId,
        };
      }
      case 'standalone_prompt': {
        await assertCoworkWorkspaceRootPresent(action.chatProjectId);
        if (!this.surfaces) {
          throw new Error('Automations service is not configured.');
        }
        const coworkWorkspaceId = resolveCoworkWorkspaceId(
          action.chatProjectId,
        );
        const preferences = await readPreferencesFile();
        const standaloneDefault = await resolveAutomationLaneDefault(
          action,
          preferences,
          'chat',
          // `sendStandaloneChatMessage` dispatches into this cowork workspace,
          // and the session spawn resolves its Environments credentials for it.
          { workspaceId: coworkWorkspaceId },
        );
        const { model, providerType, executionHarness, modelConfig } =
          resolveAutomationPromptModelSettings(
            action,
            standaloneDefault,
            preferences.defaultChatModelByProvider,
            undefined,
            preferences.providerModelConfigDefaults,
          );
        await assertAgentModelAdmission(model, {
          projectId: coworkWorkspaceId,
          executionHarness,
        });
        // Cowork runs Cursor on the managed runtime like a worktree chat;
        // gate before the Work Entry and prompt are persisted.
        if (
          executionHarness === 'cursor' &&
          !(await isCursorRuntimeAvailable())
        )
          throw new Error('Connect Cursor in Settings to use it in workflows.');
        // Cowork project defaults are inherited live by the created chat, so
        // they are authorized below but not copied into its selection.
        const pluginSelections = await resolveAutomationPromptPlugins(
          undefined,
          action.plugins,
          action.pluginSelections,
        );
        const approvalMode = await resolveAutomationApprovalMode(
          coworkWorkspaceId,
          action.approvalMode,
        );
        const resolvedPrompt = await resolveConfiguredPrompt({
          projectId: coworkWorkspaceId,
          worktreeId: COWORK_HOME_WORKTREE_ID,
          providerType,
          executionHarness,
          prompt: action.prompt,
          promptReferences: action.promptReferences,
        });
        const dispatchPluginSelections =
          resolvedPrompt.referencedPluginSelections
            ? mergePluginSelections(
                pluginSelections,
                resolvedPrompt.referencedPluginSelections,
              )
            : pluginSelections;
        await this.authorizePromptPlugins(
          activity,
          { projectId: coworkWorkspaceId, worktreeId: COWORK_HOME_WORKTREE_ID },
          withInheritedDefaults(
            await resolveProjectDefaultPluginSelections(action.chatProjectId),
            dispatchPluginSelections,
          ),
          model,
        );
        // The native send refused a Work Entry that is gone with this text;
        // the port would read it as an unreachable chat.
        if (
          action.workEntryId !== undefined &&
          !(await listWorkEntryIds(coworkWorkspaceId)).includes(
            action.workEntryId,
          )
        )
          throw new Error(AUTOMATION_WORK_ENTRY_UNAVAILABLE_MESSAGE);
        // CAN-5379: the automation's own Work Entry and chat, through the
        // shared port. A new entry is the planned task, and its founding chat
        // shares its ID, as the native send's entry shared its chat's.
        const caller = await automationSendCaller(
          activity,
          {
            projectId: coworkWorkspaceId,
          },
          this.runNowBotModeOrigins.get(runId),
        );
        const ids = automationSendIds(runId, 'create', executionHarness);
        const beforeCommit = this.nativeDispatchCommitGuard(
          currentActivities,
          activity,
        );
        beforeCommit();
        const created = await dispatchAutomationCreation(
          action.workEntryId === undefined
            ? {
                type: 'projects.create_task',
                projectId: coworkWorkspaceId,
                initialMessage: resolvedPrompt.prompt,
              }
            : {
                type: 'projects.create_task_chat',
                projectId: coworkWorkspaceId,
                taskId: action.workEntryId,
                initialMessage: resolvedPrompt.prompt,
              },
          caller,
          {
            actionType: action.type,
            beforeCommit,
            ...(action.workEntryId === undefined
              ? { plannedTaskId: ids.taskId }
              : {}),
            newChatSeed: {
              model,
              providerType,
              modelConfig,
              planMode: action.planMode === true,
              approvalMode,
              ...(pluginSelections || resolvedPrompt.referencedPluginSelections
                ? { pluginSelections: dispatchPluginSelections }
                : {}),
            },
            ...(resolvedPrompt.fileReferences
              ? {
                  composition: {
                    fileReferences: resolvedPrompt.fileReferences,
                  },
                }
              : {}),
            fixedIds: ids,
            automationDispatch: {
              version: 1,
              automationName: activity.name,
              ...automationSharedConnectionWrites(activity),
              // The native Cowork send never kept the active tab, on Run now
              // or a scheduled run.
              presentation: 'foreground',
              executionContext: executionContext ?? 'personal',
              ...(packageOverlay ? { packageOverlay } : {}),
            },
          },
        );
        if (action.workEntryId === undefined) {
          await assignNewAutomationItemToSidebarGroup({
            scope: { workspaceLocalId: coworkWorkspaceId },
            itemId: created.address.taskId,
            name: action.sidebarGroupName,
          });
        }
        return {
          standaloneChatId: created.address.chatId,
          projectId: coworkWorkspaceId,
          userMessageId: created.input.messageId,
        };
      }
      case 'worktree_prompt': {
        if (!this.surfaces) {
          throw new Error('Automations service is not configured.');
        }
        // `existingWorktreeId` targets an already-provisioned worktree: no
        // worktree row is created and no setup scripts run, so there is
        // nothing to roll back on dispatch failure (readyWorktree stays
        // null on that path).
        const { existingWorktreeId } = action;
        let readyWorktree: ReadyWorktree | null = null;
        let worktreeId: string;
        if (existingWorktreeId === undefined) {
          readyWorktree = await this.createReadyWorktree(action);
          worktreeId = readyWorktree.id;
          // A worktree branched from a base worktree is a branch-stack child,
          // which follows its root and cannot join a group on its own.
          if (action.baseWorktreeId === undefined) {
            await assignNewAutomationItemToSidebarGroup({
              scope: { workspaceLocalId: action.workspaceId },
              itemId: worktreeId,
              name: action.sidebarGroupName,
            });
          }
        } else {
          worktreeId = await this.resolveExistingWorktreeTarget(
            action.workspaceId,
            existingWorktreeId,
          );
        }
        let executionStarted = false;
        try {
          const preferences = await readPreferencesFile();
          const worktreeDefault = await resolveAutomationLaneDefault(
            action,
            preferences,
            'worktree',
            // Same workspace `sendWorktreeChatMessage` dispatches into below.
            { workspaceId: action.workspaceId },
          );
          const { model, providerType, executionHarness, modelConfig } =
            resolveAutomationPromptModelSettings(
              action,
              worktreeDefault,
              preferences.defaultWorktreeModelByProvider,
              undefined,
              preferences.providerModelConfigDefaults,
            );
          await assertAgentModelAdmission(model, {
            projectId: action.workspaceId,
            executionHarness,
          });
          // Only now, and only for a dispatch that actually resolved to Cursor.
          if (
            executionHarness === 'cursor' &&
            !(await isCursorRuntimeAvailable())
          )
            throw new Error(
              'Connect Cursor in Settings to use it in workflows.',
            );
          // Project defaults are inherited live by the created chat, so they
          // are authorized below but not copied into its selection.
          const pluginSelections = await resolveAutomationPromptPlugins(
            undefined,
            action.plugins,
            action.pluginSelections,
          );
          const interfaceMode =
            providerType === 'claude' && action.interfaceMode
              ? getPersistedClaudeChatInterfaceMode(action.interfaceMode)
              : undefined;
          const approvalMode = await resolveAutomationApprovalMode(
            action.workspaceId,
            action.approvalMode,
          );
          const resolvedPrompt = await resolveConfiguredPrompt({
            projectId: action.workspaceId,
            worktreeId,
            providerType,
            executionHarness,
            prompt: action.prompt,
            promptReferences: action.promptReferences,
          });
          const dispatchPluginSelections =
            resolvedPrompt.referencedPluginSelections
              ? mergePluginSelections(
                  pluginSelections,
                  resolvedPrompt.referencedPluginSelections,
                )
              : pluginSelections;
          await this.authorizePromptPlugins(
            activity,
            { projectId: action.workspaceId, worktreeId: worktreeId },
            withInheritedDefaults(
              await resolveProjectDefaultPluginSelections(action.workspaceId),
              dispatchPluginSelections,
            ),
            model,
          );
          if (!staysNativeAutomationSend(activity)) {
            // CAN-5379: the automation's own chat, through the shared port. A
            // worktree created for this run may already hold the renderer's
            // blank starter, which the seeded chat replaces so the automation's
            // chat is the only one there. An existing worktree's empty tab can
            // be a user's draft, so that target always gets a new chat.
            const caller = await automationSendCaller(
              activity,
              {
                projectId: action.workspaceId,
                worktreeId,
              },
              this.runNowBotModeOrigins.get(runId),
            );
            const ids = automationSendIds(runId, 'create', executionHarness);
            const beforeCommit = this.nativeDispatchCommitGuard(
              currentActivities,
              activity,
            );
            beforeCommit();
            executionStarted = true;
            const created = await dispatchAutomationCreation(
              {
                type: 'projects.create_task_chat',
                projectId: action.workspaceId,
                taskId: worktreeId,
                initialMessage: resolvedPrompt.prompt,
              },
              caller,
              {
                actionType: action.type,
                beforeCommit,
                newChatSeed: {
                  model,
                  providerType,
                  modelConfig,
                  planMode: action.planMode === true,
                  approvalMode,
                  ...(pluginSelections ||
                  resolvedPrompt.referencedPluginSelections
                    ? { pluginSelections: dispatchPluginSelections }
                    : {}),
                  ...(interfaceMode ? { interfaceMode } : {}),
                },
                ...(readyWorktree !== null
                  ? { reuseStarterChat: true as const }
                  : {}),
                ...(resolvedPrompt.fileReferences
                  ? {
                      composition: {
                        fileReferences: resolvedPrompt.fileReferences,
                      },
                    }
                  : {}),
                fixedIds: ids,
                automationDispatch: {
                  version: 1,
                  automationName: activity.name,
                  ...automationSharedConnectionWrites(activity),
                  presentation: background ? 'background' : 'foreground',
                  executionContext: executionContext ?? 'personal',
                  ...(packageOverlay ? { packageOverlay } : {}),
                },
              },
            );
            return {
              projectId: action.workspaceId,
              worktreeId,
              chatId: created.address.chatId,
              userMessageId: created.input.messageId,
            };
          }
          // The Home composer's deferred scheduled task (D4) keeps the native
          // send. A worktree created for this run may already hold the
          // renderer's empty starter chat: leaving the chat unnamed lets the
          // chat service reuse that tab. An existing worktree's empty tab can
          // be a user's draft, so that target always gets a new chat.
          const chatId = readyWorktree === null ? randomUUID() : undefined;
          const userMessageId = randomUUID();
          const beforeCommit = this.nativeDispatchCommitGuard(
            currentActivities,
            activity,
          );
          beforeCommit();
          executionStarted = true;
          const sent = await sendWorktreeChatMessage(
            {
              projectId: action.workspaceId,
              worktreeId,
              ...(chatId === undefined ? {} : { chatId }),
              userMessageId,
              text: resolvedPrompt.prompt,
              fileReferences: resolvedPrompt.fileReferences,
              planMode: action.planMode === true,
              model,
              providerType,
              executionHarness,
              modelConfig,
              thinkingLevel: modelConfig.thinkingLevel,
              initiationSource: 'automation',
              nativeAutomationRunInputId: userMessageId,
              nativeAutomationScheduleId: activity.id,
              ...nativeBotModeOrigins,
              ...(background ? { preserveActiveTab: true } : {}),
              automationName: activity.name,
              ...(pluginSelections || resolvedPrompt.referencedPluginSelections
                ? {
                    pluginSelections: dispatchPluginSelections,
                  }
                : {}),
              ...(packageOverlay ? { packageOverlay } : {}),
              ...(interfaceMode ? { interfaceMode } : {}),
              approvalMode,
            },
            {
              getWindow: this.surfaces.getMainWindow,
              executionContext: executionContext ?? 'personal',
              beforeCommit,
            },
          );
          return {
            projectId: action.workspaceId,
            worktreeId,
            chatId: sent.chatId,
            userMessageId,
          };
        } catch (error) {
          if (readyWorktree !== null) {
            const shouldDispose = !executionStarted
              ? true
              : error instanceof ChatSendCommitRefusedError
                ? await readChatTabsFile(
                    action.workspaceId,
                    readyWorktree.id,
                  ).then(
                    (tabs) => !tabs.tabs.some((tab) => tab.messages.length > 0),
                    () => false,
                  )
                : false;
            if (shouldDispose) {
              await this.disposeFailedReadyWorktree(
                readyWorktree.workspaceType,
                action.workspaceId,
                readyWorktree.id,
                readyWorktree.createdAt,
              ).catch((cleanupError) => {
                // eslint-disable-next-line no-console
                console.error(
                  'Failed to clean up automation worktree after prompt failure:',
                  cleanupError,
                );
              });
            }
          }
          throw error;
        }
      }
      case 'worktree_pipeline': {
        if (!this.surfaces) {
          throw new Error('Automations service is not configured.');
        }
        // Pipelines keep boolean Fast mode. Reject a stored Ultra fast request
        // explicitly before creating a worktree or starting any execution.
        const pipelineSpeedError = automationPipelineSpeedError(
          action.modelConfig,
        );
        if (pipelineSpeedError) throw new Error(pipelineSpeedError);
        const target = resolveAutomationPipelineTarget(action);
        if (!target)
          throw new Error(
            validateAutomationAction(action) ??
              'Edit this schedule and choose where the workflow runs.',
          );
        const identity = automationRunIdentity(
          activity,
          ifCommandOutput,
          background,
          this.runNowBotModeOrigins.get(runId),
        );
        // CAN-5727: what this run runs, for a hold its refusal may set.
        const dispatchedRevision = await this.projectWorkflowRevision(activity);
        if (dispatchedRevision !== undefined) {
          this.dispatchedWorkflowRevisions.set(runId, dispatchedRevision);
          for (const id of this.dispatchedWorkflowRevisions.keys()) {
            if (
              this.dispatchedWorkflowRevisions.size <= EARLY_WORKFLOW_ENDS_MAX
            )
              break;
            this.dispatchedWorkflowRevisions.delete(id);
          }
        }
        if (target.kind === 'global')
          return await this.executeGlobalPipelineAction(
            activity,
            action,
            automationPipelinePackage,
            executionContext,
            identity,
          );
        const workspaceId = target.workspaceId;
        // CAN-10644: a Bot isn't a sidebar project; its home is checked here.
        if (botHomeScheduleBotId(action) !== null)
          return await this.executeBotHomePipelineAction(
            activity,
            action,
            automationPipelinePackage,
            executionContext,
            identity,
          );
        const { items } = await readAllSidebarItems();
        const workspace = items.find((item) => item.id === workspaceId);
        if (!workspace) throw new Error('Project not found.');
        if (workspace.type === 'cowork') {
          return await this.executeCoworkPipelineAction(
            action,
            workspaceId,
            target.kind === 'task' ? target.taskId : undefined,
            automationPipelinePackage,
            executionContext,
            activity.id,
            activity.targetRequirement,
            identity,
          );
        }
        if (target.kind === 'task' || target.kind === 'project')
          return await this.executeExistingCheckoutPipelineAction(
            activity,
            action,
            workspace,
            target,
            automationPipelinePackage,
            executionContext,
            identity,
          );
        const readyWorktree = await this.createReadyWorktree(action);
        const worktreeId = readyWorktree.id;
        let executionStarted = false;
        try {
          const cwd = this.resolveWorktreeCwd(
            workspaceId,
            worktreeId,
            action.repoId,
          );
          const pipelineSelection = await this.resolvePipelineSelection(
            action,
            cwd,
          );
          if (!pipelineSelection.sharedPipeline) {
            this.assertResolvedPipelineTarget(
              activity,
              workspace.type,
              pipelineSelection.pipeline,
            );
          }
          const childPipelineAuthorizations =
            await this.authorizeResolvedPipeline(
              activity.id,
              executionContext,
              pipelineSelection,
              cwd,
              workspaceId,
              pipelineExecutionPreferences(action),
            );
          this.assertRunnableTriggers(
            pipelineSelection.pipeline,
            activity.id,
            identity,
          );
          const pipelineExecutionId = await this.startAutomationPipeline({
            action,
            selection: pipelineSelection,
            location: {
              cwd,
              projectId: workspaceId,
              worktreeId,
              repoPath: action.repoId ? cwd : undefined,
            },
            executionContext,
            childPipelineAuthorizations,
            automationPipelinePackage,
            identity,
            activityId: activity.id,
          });
          executionStarted = true;
          return { projectId: workspaceId, worktreeId, pipelineExecutionId };
        } catch (error) {
          if (!executionStarted) {
            await this.disposeFailedReadyWorktree(
              readyWorktree.workspaceType,
              workspaceId,
              readyWorktree.id,
              readyWorktree.createdAt,
            ).catch((cleanupError) => {
              // eslint-disable-next-line no-console
              console.error(
                'Failed to clean up automation worktree after pipeline failure:',
                cleanupError,
              );
            });
          }
          throw error;
        }
      }
      case 'pipeline_execution_resume': {
        if (!this.surfaces) {
          throw new Error('Automations service is not configured.');
        }
        const result = await resumePipelineExecutionFromMain({
          executionId: action.executionId,
          statusReasonIds: action.statusReasonIds,
          allowStaleNoop: true,
          initiationSource: 'automation',
          persistInitiationSource: true,
          getWindow: this.surfaces.getMainWindow,
        });
        return { pipelineExecutionId: result.state.id };
      }
      case 'worktree_session_prompt': {
        if (action.purpose === 'usage_limit_resume') {
          // A purpose tag is only intent. Revalidate the interruption at execution
          // and derive the prompt from canonical state rather than stored text.
          if (!this.surfaces)
            throw new Error('Automations service is not configured.');
          const { readUsageLimitedChats } =
            await import('../lib/usage-limited-chats-registry');
          const target = {
            projectId: action.workspaceId,
            worktreeId: action.worktreeId,
            chatId: action.chatId,
          };
          const current = (await readUsageLimitedChats()).find(
            (entry) =>
              entry.projectId === target.projectId &&
              isSavedWorktreeReference(
                target.projectId,
                target.worktreeId,
                entry.worktreeId,
              ) &&
              entry.chatId === target.chatId,
          );
          const createdAt = Date.parse(activity.createdAt);
          const gate = isUsageResumeAction(action)
            ? action.usageResumeInterruption
            : undefined;
          if (
            !current ||
            (current.resumeReason && current.resumeReason !== 'usage_limit') ||
            !Number.isFinite(createdAt) ||
            current.detectedAt > createdAt ||
            activity.agentScheduledSend ||
            (isUsageResumeAction(action) &&
              !matchesUsageResumeBinding(gate, usageResumeBinding(current)))
          )
            throw new Error(USAGE_RESUME_INELIGIBLE);
          const { handleResumeUsageLimitedChats } =
            await import('../ipc/usage-limited-chats');
          const userMessageId = `automation-${runId}`;
          const result = await handleResumeUsageLimitedChats(
            { targets: [target] },
            this.surfaces.getMainWindow,
            {
              scheduledInputId: userMessageId,
              scheduleId: activity.id,
              ...(gate
                ? {
                    gate: {
                      interruption: gate,
                      // A Bot or Orchestrator chat's Run now waits for clear
                      // usage too (CAN-8505).
                      requireClearUsage:
                        background || isBotProjectId(target.projectId),
                      // CAN-9878: a background Bot check follows a switch.
                      followAccount:
                        background && isBotProjectId(target.projectId),
                      // CAN-10174: a check the Bot's setting armed sends only
                      // while that setting is on; a person's Run now is theirs.
                      armedBySetting:
                        background &&
                        action.usageResumeArmedBy === 'bot_setting',
                      // CAN-10174 rule A: nobody asked for it, so it only
                      // ever sends the Continue, Run now included.
                      continueOnly: action.usageResumeArmedBy === 'bot_setting',
                    },
                  }
                : {}),
            },
          );
          if (result.busyTargets?.length)
            throw new UsageResumeTargetBusyError(gate, !background);
          if (result.refusal) throw new UsageResumeRefusedError(result.refusal);
          if (result.resumedCount !== 1)
            throw new Error('The scheduled resume could not be dispatched.');
          // A Bot resume sends one prompt per interruption, not per run.
          return {
            ...target,
            userMessageId: result.resumeMessageId ?? userMessageId,
          };
        }
        if (!this.surfaces) {
          throw new Error('Automations service is not configured.');
        }
        let tabOptions: ExistingTabDispatchOptions;
        try {
          tabOptions = await buildExistingTabDispatchOptions(
            action.workspaceId,
            action.worktreeId,
            action.chatId,
          );
        } catch (error) {
          if (error instanceof ExistingTabDispatchTargetNotFoundError) {
            throw new Error(SESSION_CHAT_UNAVAILABLE_MESSAGE);
          }
          if (
            error instanceof Error &&
            error.message === TARGET_CHAT_READONLY_MESSAGE
          ) {
            throw new Error(SESSION_CHAT_ARCHIVED_MESSAGE);
          }
          throw error;
        }
        // Capture the OpenCode connection before resolution, so a change at
        // any point before dispatch refuses the send.
        const openCodeGenerationAtResolve = getOpenCodeConnectionGeneration();
        const resolvedOverride = await resolveChatTurnOverride(
          {
            projectId: action.workspaceId,
            worktreeId: action.worktreeId,
            chatId: action.chatId,
          },
          tabOptions,
          {
            model: action.model,
            approvalCompatibleDefault: true,
            modelConfig: action.modelConfig,
            planMode: action.planMode,
            approvalMode: action.approvalMode,
            plugins: action.plugins,
            pluginSelections: action.pluginSelections,
          },
        );
        const selectedHarness = selectedTurnHarness(
          tabOptions,
          resolvedOverride.model,
          resolvedOverride.executionHarness,
        );
        const opencodeGeneration =
          selectedHarness === 'opencode'
            ? openCodeGenerationAtResolve
            : undefined;
        const appAdvisorSurfaces = isBotProjectId(action.workspaceId)
          ? this.appAdvisorSurfaces()
          : undefined;
        if (isBotProjectId(action.workspaceId) && !appAdvisorSurfaces) {
          throw new Error(
            'Automations service is missing App Advisor chat surfaces.',
          );
        }
        // OpenCode requires a UUID; both routes retain the durable run identity.
        const sessionPromptUserMessageId =
          selectedHarness === 'opencode' ? runId : `automation-${runId}`;
        const resolvedPrompt = await resolveConfiguredPrompt({
          projectId: action.workspaceId,
          worktreeId: action.worktreeId,
          selectedRepoId: tabOptions.selectedRepoId,
          providerType:
            resolvedOverride.providerType ?? tabOptions.providerType,
          executionHarness:
            resolvedOverride.executionHarness ??
            tabOptions.executionHarness ??
            (tabOptions.model
              ? getExecutionHarnessForModel(tabOptions.model)
              : undefined),
          prompt: action.prompt,
          promptReferences: action.promptReferences,
        });
        // The prompt binds against the resolved runtime, so its plugin
        // references join the override after it.
        const turnOverride = withPromptPluginSelections(
          resolvedOverride,
          tabOptions,
          resolvedPrompt.referencedPluginSelections,
        );
        const { approvalMode, pluginSelections } = turnOverride;
        await this.authorizePromptPlugins(
          activity,
          {
            projectId: action.workspaceId,
            worktreeId: action.worktreeId,
            chatId: action.chatId,
          },
          await resolveBackgroundChatPluginSelections(
            pluginSelections ?? tabOptions.pluginSelections,
            {
              projectId: action.workspaceId,
              worktreeId: action.worktreeId,
              chatId: action.chatId,
              accountResolution: 'unattended',
            },
          ),
          turnOverride.model ?? tabOptions.model,
        );
        const scheduledSender = activity.agentScheduledSend?.provenance.sender;
        if (scheduledSender?.kind === 'project') {
          // A root agent's scheduled message passes its admission again now.
          const { admitScheduledProjectMessage } =
            await import('../agent-actions/desktop-project-bot-port');
          await admitScheduledProjectMessage(
            {
              workspaceId: scheduledSender.projectId,
              worktreeId: scheduledSender.taskId,
              chatId: scheduledSender.chatId,
            },
            {
              workspaceId: action.workspaceId,
              worktreeId: action.worktreeId,
              chatId: action.chatId,
            },
            {
              ...tabOptions,
              kind: 'chat',
              ...(approvalMode ? { approvalMode } : {}),
            },
          );
        }
        if (opencodeGeneration !== undefined)
          assertOpenCodeConnectionGeneration(opencodeGeneration);
        if (!staysNativeAutomationSend(activity)) {
          // CAN-4549: the automation's own send, through the shared port.
          const caller = await automationSendCaller(
            activity,
            {
              projectId: action.workspaceId,
              worktreeId: action.worktreeId,
            },
            this.runNowBotModeOrigins.get(runId),
          );
          // A terminal chat refuses settings it would not apply, with the
          // native send's text, before the shared port accepts the input.
          await assertTerminalChatAcceptsSettings(
            {
              projectId: action.workspaceId,
              worktreeId: action.worktreeId,
              chatId: action.chatId,
            },
            {
              ...(turnOverride.resetRuntime
                ? {
                    providerType: turnOverride.providerType,
                    executionHarness: turnOverride.executionHarness,
                  }
                : {}),
              ...(turnOverride.model ? { model: turnOverride.model } : {}),
              ...(turnOverride.modelConfig
                ? { modelConfig: turnOverride.modelConfig }
                : {}),
              ...(turnOverride.planMode !== undefined
                ? { planMode: turnOverride.planMode }
                : {}),
              ...(approvalMode ? { approvalMode } : {}),
              ...(pluginSelections ? { pluginSelections } : {}),
            },
          );
          const ids = automationSendIds(runId, 'session', selectedHarness);
          const target = {
            taskId: action.worktreeId,
            chatId: action.chatId,
            text: resolvedPrompt.prompt,
          };
          if (opencodeGeneration !== undefined)
            assertOpenCodeConnectionGeneration(opencodeGeneration);
          const botId = botIdForProjectId(action.workspaceId);
          const beforeCommit = this.nativeDispatchCommitGuard(
            currentActivities,
            activity,
          );
          beforeCommit();
          await dispatchAutomationAction(
            botId
              ? {
                  type: 'bots.send_message',
                  botId,
                  ...target,
                }
              : {
                  type: 'projects.send_message',
                  projectId: action.workspaceId,
                  ...target,
                },
            caller,
            {
              actionType: action.type,
              beforeCommit,
              turnOverride,
              composition: {
                fileReferences:
                  resolvedPrompt.fileReferences ?? action.fileReferences,
                attachmentPaths: action.attachmentPaths,
                attachmentPromptContexts: action.attachmentPromptContexts,
                inputMode: action.inputMode ?? 'typed',
              },
              fixedIds: ids,
              automationDispatch: {
                version: 1,
                automationName: activity.name,
                ...automationSharedConnectionWrites(activity),
                presentation: background ? 'background' : 'foreground',
                executionContext: executionContext ?? 'personal',
              },
              ...(appAdvisorSurfaces ? { surfaces: appAdvisorSurfaces } : {}),
            },
          );
          return {
            projectId: action.workspaceId,
            worktreeId: action.worktreeId,
            chatId: action.chatId,
            userMessageId: ids.userMessageId,
          };
        }
        if (isBotProjectId(action.workspaceId)) {
          await this.surfaces.ensureAppAdvisorWindow();
          if (opencodeGeneration !== undefined)
            assertOpenCodeConnectionGeneration(opencodeGeneration);
        }
        const beforeCommit = this.nativeDispatchCommitGuard(
          currentActivities,
          activity,
        );
        beforeCommit();
        await sendWorktreeChatMessage(
          {
            projectId: action.workspaceId,
            worktreeId: action.worktreeId,
            chatId: action.chatId,
            text: resolvedPrompt.prompt,
            userMessageId: sessionPromptUserMessageId,
            ...(activity.agentScheduledSend
              ? rebindAgentSenderRequest(
                  activity.agentScheduledSend,
                  sessionPromptUserMessageId,
                  action.workspaceId,
                )
              : {}),
            initiationSource: 'automation',
            ...nativeBotModeOrigins,
            nativeAutomationRunInputId: sessionPromptUserMessageId,
            nativeAutomationScheduleId: activity.id,
            ...(background ? { preserveActiveTab: true } : {}),
            automationName: activity.name,
            fileReferences:
              resolvedPrompt.fileReferences ?? action.fileReferences,
            attachmentPaths: action.attachmentPaths,
            attachmentPromptContexts: action.attachmentPromptContexts,
            inputMode: action.inputMode ?? 'typed',
            ...tabOptions,
            // A changed runtime cannot resume the chat's session.
            ...(turnOverride.resetRuntime
              ? {
                  sdkSessionId: undefined,
                  globalInstructionsSnapshot: undefined,
                  codexReconstructionSeedId: undefined,
                  claudeForkSession: undefined,
                  claudeForkResumeAt: undefined,
                  claudeForkStartsFresh: undefined,
                  providerType: turnOverride.providerType,
                  executionHarness: turnOverride.executionHarness,
                }
              : {}),
            ...(turnOverride.model ? { model: turnOverride.model } : {}),
            ...(turnOverride.modelConfig
              ? { modelConfig: turnOverride.modelConfig }
              : {}),
            ...(turnOverride.planMode !== undefined
              ? { planMode: turnOverride.planMode }
              : {}),
            ...(approvalMode ? { approvalMode } : {}),
            ...(pluginSelections ? { pluginSelections } : {}),
          },
          {
            getWindow: this.surfaces.getMainWindow,
            ...(appAdvisorSurfaces ? { appAdvisorSurfaces } : {}),
            executionContext: executionContext ?? 'personal',
            beforeCommit,
          },
        );
        return {
          projectId: action.workspaceId,
          worktreeId: action.worktreeId,
          chatId: action.chatId,
          userMessageId: sessionPromptUserMessageId,
        };
      }
    }
  }

  /**
   * Dispatch a `worktree_pipeline` action whose workspace is a cowork
   * workspace. Cowork has no worktrees: the pipeline runs directory-scoped
   * at the cowork root (managed `home/` or the attached external folder).
   * `startPipelineExecutionFromMain` forces `scope: 'directory'` for cowork
   * project ids, so no explicit scope plumbing is needed here.
   */
  private async executeCoworkPipelineAction(
    action: Extract<AutomationAction, { type: 'worktree_pipeline' }>,
    workspaceId: string,
    /** Existing Work Entry the run keeps as its task identity. */
    workEntryId: string | undefined,
    automationPipelinePackage?: NonNullable<
      Awaited<ReturnType<typeof resolveInstalledAutomationPipelinePackage>>
    >,
    executionContext?: string,
    activityId?: string,
    targetRequirement?: ScheduledActivity['targetRequirement'],
    identity?: AutomationRunIdentity,
  ): Promise<NonNullable<ScheduledActivityRun['result']>> {
    if (!this.surfaces) {
      throw new Error('Automations service is not configured.');
    }
    if (action.baseWorktreeId) {
      throw new Error(
        'Base worktree cannot be used with a cowork project workflow.',
      );
    }
    if (action.repoId) {
      throw new Error(
        'Repository selection cannot be used with a cowork project workflow.',
      );
    }
    const cwd = getCoworkWorkspaceRootDir(workspaceId);
    const pipelineSelection = await this.resolvePipelineSelection(action, cwd);
    if (!pipelineSelection.sharedPipeline) {
      this.assertResolvedPipelineTarget(
        { action, targetRequirement },
        'cowork',
        pipelineSelection.pipeline,
      );
    }
    const childPipelineAuthorizations = await this.authorizeResolvedPipeline(
      activityId,
      executionContext,
      pipelineSelection,
      cwd,
      workspaceId,
      pipelineExecutionPreferences(action),
    );
    this.assertRunnableTriggers(
      pipelineSelection.pipeline,
      activityId,
      identity,
    );
    // Fail fast with a clear message for worktree-only pipelines instead of
    // letting the executor's scope gate fail the run after it starts.
    // Shared pipelines carry a synthetic content stub here; their real scope
    // is still enforced by the executor gate after the cached fetch.
    const declaredScopes = normalizePipelineScopes(
      pipelineSelection.pipeline.scope,
      'pipeline.scope',
    );
    if (!executionContextSatisfies(declaredScopes, 'directory')) {
      throw new Error(
        'Workflow requires a worktree and cannot run in a cowork project.',
      );
    }
    const pipelineExecutionId = await this.startAutomationPipeline({
      action,
      selection: pipelineSelection,
      location: {
        cwd,
        projectId: workspaceId,
        ...(workEntryId ? { worktreeId: workEntryId } : {}),
        ...(pipelineSelection.pipelineFilePath ? { repoPath: cwd } : {}),
      },
      executionContext,
      childPipelineAuthorizations,
      automationPipelinePackage,
      identity,
      activityId,
    });
    return {
      projectId: workspaceId,
      ...(workEntryId ? { worktreeId: workEntryId } : {}),
      pipelineExecutionId,
    };
  }

  /**
   * CAN-10644: run a Bot's own schedule in the Bot's home folder, as a Chat
   * project's folder runs: directory-scoped, with no task, so its agent
   * steps work and its `shared_artifact.republish` resolves there. The rules
   * and the Bot's availability are checked again here, at the run.
   *
   * Its checks follow `executeCoworkPipelineAction` and
   * `executeExistingCheckoutPipelineAction` (selection, target, background
   * authorization, triggers, scope, start): a check added to those belongs
   * here too.
   */
  private async executeBotHomePipelineAction(
    activity: ScheduledActivity,
    action: PipelineAutomationAction,
    automationPipelinePackage:
      | NonNullable<
          Awaited<ReturnType<typeof resolveInstalledAutomationPipelinePackage>>
        >
      | undefined,
    executionContext: string | undefined,
    identity: AutomationRunIdentity,
  ): Promise<NonNullable<ScheduledActivityRun['result']>> {
    const cwd = await botHomeScheduleCwd({ ...activity, action }, true);
    const workspaceId = pipelineAutomationWorkspaceId(action);
    if (workspaceId === undefined)
      throw new Error('Edit this schedule and choose where the workflow runs.');
    const pipelineSelection = await this.resolvePipelineSelection(action, cwd);
    const childRefusal = botHomeChildWorkflowRefusal(
      pipelineSelection.pipeline,
    );
    if (childRefusal) throw new Error(childRefusal);
    this.assertResolvedPipelineTarget(
      { action, targetRequirement: activity.targetRequirement },
      'cowork',
      pipelineSelection.pipeline,
    );
    const childPipelineAuthorizations = await this.authorizeResolvedPipeline(
      activity.id,
      executionContext,
      pipelineSelection,
      cwd,
      workspaceId,
      pipelineExecutionPreferences(action),
    );
    this.assertRunnableTriggers(
      pipelineSelection.pipeline,
      activity.id,
      identity,
    );
    if (
      !executionContextSatisfies(
        normalizePipelineScopes(
          pipelineSelection.pipeline.scope,
          'pipeline.scope',
        ),
        'directory',
      )
    )
      throw new Error(
        "Workflow requires a worktree and cannot run in a Bot's home folder.",
      );
    const pipelineExecutionId = await this.startAutomationPipeline({
      action,
      selection: pipelineSelection,
      location: {
        cwd,
        projectId: workspaceId,
        scope: 'directory',
        target: { scope: 'directory', path: cwd },
      },
      executionContext,
      childPipelineAuthorizations,
      automationPipelinePackage,
      identity,
      activityId: activity.id,
    });
    return { projectId: workspaceId, pipelineExecutionId };
  }

  /**
   * Run in an existing tracked worktree or the project folder of a code
   * project. Nothing is provisioned, so nothing is cleaned up on failure.
   */
  private async executeExistingCheckoutPipelineAction(
    activity: AutomationRunSource,
    action: PipelineAutomationAction,
    workspace: Exclude<SidebarItem, { type: 'cowork' }>,
    target: Extract<
      ResolvedAutomationPipelineTarget,
      { kind: 'task' } | { kind: 'project' }
    >,
    automationPipelinePackage:
      | NonNullable<
          Awaited<ReturnType<typeof resolveInstalledAutomationPipelinePackage>>
        >
      | undefined,
    executionContext: string | undefined,
    identity: AutomationRunIdentity,
  ): Promise<NonNullable<ScheduledActivityRun['result']>> {
    const workspaceId = target.workspaceId;
    let cwd: string;
    if (target.kind === 'task') {
      const worktreeId = worktreeIdForSavedReference(
        workspaceId,
        target.taskId,
      );
      if (!workspace.worktrees.some((entry) => entry.uuid === worktreeId))
        throw new Error(PIPELINE_TARGET_TASK_MISSING_ERROR);
      cwd = this.resolveWorktreeCwd(workspaceId, worktreeId, action.repoId);
    } else {
      // The configured source folder, not its main checkout: dispatch
      // authorizes the run against the project's configured roots, and the
      // editor discovers its pipelines there.
      const root = projectRootPipelineCwd(workspace, action.repoId);
      const rootCwd = 'sourceRepoPath' in root ? root.sourceRepoPath : root.cwd;
      if (!rootCwd)
        throw new Error(PIPELINE_TARGET_PROJECT_ROOT_REQUIRED_ERROR);
      cwd = rootCwd;
    }
    const pipelineSelection = await this.resolvePipelineSelection(action, cwd);
    if (!pipelineSelection.sharedPipeline) {
      this.assertResolvedPipelineTarget(
        activity,
        workspace.type,
        pipelineSelection.pipeline,
      );
    }
    const childPipelineAuthorizations = await this.authorizeResolvedPipeline(
      activity.id,
      executionContext,
      pipelineSelection,
      cwd,
      workspaceId,
      pipelineExecutionPreferences(action),
    );
    this.assertRunnableTriggers(
      pipelineSelection.pipeline,
      activity.id,
      identity,
    );
    const pipelineExecutionId = await this.startAutomationPipeline({
      action,
      selection: pipelineSelection,
      location:
        target.kind === 'task'
          ? {
              cwd,
              projectId: workspaceId,
              worktreeId: target.taskId,
              // Explicit so the start path refuses a worktree a split has locked.
              scope: 'worktree',
              repoPath: action.repoId ? cwd : undefined,
            }
          : {
              cwd,
              projectId: workspaceId,
              scope: 'directory',
              target: { scope: 'directory', path: cwd },
              ...(pipelineSelection.pipelineFilePath || action.repoId
                ? { repoPath: cwd }
                : {}),
            },
      executionContext,
      childPipelineAuthorizations,
      automationPipelinePackage,
      identity,
      activityId: activity.id,
    });
    return target.kind === 'task'
      ? {
          projectId: workspaceId,
          worktreeId: target.taskId,
          pipelineExecutionId,
        }
      : { projectId: workspaceId, pipelineExecutionId };
  }

  /**
   * Run with no project, as the automation's saved owner, in the execution's
   * own scratch folder. No project pipeline discovery runs; the main start
   * path authorizes the definition once that folder exists.
   */
  private async executeGlobalPipelineAction(
    activity: AutomationRunSource,
    action: PipelineAutomationAction,
    automationPipelinePackage:
      | NonNullable<
          Awaited<ReturnType<typeof resolveInstalledAutomationPipelinePackage>>
        >
      | undefined,
    executionContext: string | undefined,
    identity: AutomationRunIdentity,
  ): Promise<NonNullable<ScheduledActivityRun['result']>> {
    const pipelineSelection = await this.resolvePipelineSelection(action, '');
    this.assertRunnableTriggers(
      pipelineSelection.pipeline,
      activity.id,
      identity,
    );
    const pipelineExecutionId = await this.startAutomationPipeline({
      action,
      selection: pipelineSelection,
      location: { scope: 'global' },
      executionContext,
      childPipelineAuthorizations: undefined,
      automationPipelinePackage,
      identity,
      activityId: activity.id,
    });
    return { pipelineExecutionId };
  }

  /**
   * Start an automation's resolved pipeline at `location` with its identity,
   * inputs, preferences, and package. Returns the execution id; a pinned
   * shared pipeline that changed asks for review instead.
   */
  private async startAutomationPipeline(args: {
    action: PipelineAutomationAction;
    selection: ResolvedPipelineSelection;
    location: Pick<
      Parameters<typeof startPipelineExecutionFromMain>[0]['options'],
      'cwd' | 'projectId' | 'worktreeId' | 'repoPath' | 'scope' | 'target'
    >;
    executionContext: string | undefined;
    childPipelineAuthorizations: ChildPipelineAuthorization[] | undefined;
    automationPipelinePackage:
      | NonNullable<
          Awaited<ReturnType<typeof resolveInstalledAutomationPipelinePackage>>
        >
      | undefined;
    identity: AutomationRunIdentity | undefined;
    activityId: string | undefined;
  }): Promise<string> {
    if (!this.surfaces) {
      throw new Error('Automations service is not configured.');
    }
    const { action, selection, executionContext } = args;
    // CAN-7228: a takeover covers the schedule as the person's save found
    // it; a run sending a copy the schedule has since replaced (one that
    // waited at its gate) is the agent's. The start checks the rest on the
    // definition it admits.
    const takeover = args.identity?.personTakeover;
    const stored =
      takeover === undefined
        ? undefined
        : (await this.ensureFile()).activities.find(
            (activity) => activity.id === takeover.scheduleId,
          );
    const takeoverCurrent =
      takeover !== undefined &&
      stored !== undefined &&
      stored.agentAuthor?.recordedAt === takeover.agent.recordedAt &&
      isDeepStrictEqual(stored.action, takeover.scheduleAction);
    const agentOrigin =
      args.identity?.agentOrigin ??
      (takeover !== undefined && !takeoverCurrent
        ? takeover.agent.chat
        : undefined);
    // CAN-10162: the agent taken with its origin brings its set too.
    const botModeOrigins = unionStoredBotModeOrigins(
      args.identity?.botModeOrigins,
      takeover !== undefined && !takeoverCurrent
        ? authorBotModeOrigins(takeover.agent)
        : undefined,
    );
    // A webhook's binding approved one definition: the document this start
    // resolved must be that one, or a change made since its check runs.
    const webhook = args.identity?.webhook;
    if (
      webhook !== undefined &&
      workflowWebhookDefinitionRevision(selection.pipeline) !==
        webhook.definitionRevision
    )
      throw new Error(
        'The workflow changed since the binding was reviewed. Review it again.',
      );
    // Target preparation, authorization and takeover validation all yield.
    // A shared update can have put the schedule or workflow on hold during any of them.
    // A failed rollback can also have saved it off: re-check that record here.
    if (
      (args.activityId !== undefined &&
        isScheduleHeldFailClosed(args.activityId)) ||
      (!selection.pipelineFilePath &&
        isPipelineHeldFailClosed(action.pipelineId)) ||
      isRollbackBlocked(
        args.activityId !== undefined ? [args.activityId] : [],
        selection.pipelineFilePath ? [] : [action.pipelineId],
      )
    )
      throw new Error(SCHEDULE_FAIL_CLOSED_RUN_MESSAGE);
    const result = await startPipelineExecutionFromMain({
      pipeline: selection.pipeline,
      getWindow: this.surfaces.getMainWindow,
      options: {
        ...args.location,
        pipelineId: action.pipelineId,
        ...(args.identity?.webhook === undefined
          ? {}
          : { executionId: args.identity.webhook.executionId }),
        ...(executionContext === undefined ? {} : { executionContext }),
        ...(args.childPipelineAuthorizations === undefined
          ? {}
          : { childPipelineAuthorizations: args.childPipelineAuthorizations }),
        initiationSource: 'automation',
        ...(args.identity
          ? {
              initiator: args.identity.initiator,
              ...(agentOrigin ? { agentOrigin } : {}),
              ...(botModeOrigins === undefined ? {} : { botModeOrigins }),
              ...(takeover && takeoverCurrent && !agentOrigin
                ? {
                    personTakeover: {
                      pipelineId: takeover.pipelineId,
                      personAuthoredAt: takeover.personAuthoredAt,
                      agentOrigin: takeover.agent.chat,
                      botModeOrigins: authorBotModeOrigins(takeover.agent),
                    },
                  }
                : {}),
            }
          : {}),
        // An agent's run starts as `dispatch`; the start handler refuses it
        // unless the definition it admits declares it (CAN-5782). Any other
        // schedule's event is chosen there, from that definition.
        ...(this.requiresDispatch(
          args.activityId,
          args.identity?.agentScheduled === true ||
            args.identity?.webhook !== undefined,
        )
          ? { eventName: 'dispatch' as const }
          : {}),
        ...(selection.pipelineFilePath
          ? { pipelineFilePath: selection.pipelineFilePath }
          : {}),
        ...(selection.pipelinePreferenceLocator
          ? { pipelinePreferenceLocator: selection.pipelinePreferenceLocator }
          : {}),
        ...(selection.sharedPipeline
          ? { sharedPipeline: selection.sharedPipeline }
          : {}),
        inputs: action.inputs,
        ...pipelineExecutionPreferences(action),
        ...(action.modelConfig ? { modelConfig: action.modelConfig } : {}),
        ...(args.automationPipelinePackage
          ? { automationPipelinePackage: args.automationPipelinePackage }
          : {}),
      },
    });
    if (!result.success) {
      if (
        result.errorCode === 'shared_pipeline_changed' &&
        action.pipelineSource === 'shared' &&
        action.sharedPipeline?.installPin
      ) {
        throw new SharedPipelineReviewRequiredError(
          action.sharedPipeline.remoteId,
          action.sharedPipeline.installPin,
          action.pipelineName,
        );
      }
      // CAN-5782: final admission refused what the schedule may run, so the
      // occurrence settles by the scheduler's skip rules.
      if (result.errorCode === SCHEDULED_WORKFLOW_REFUSAL_CODE)
        throw new ScheduledWorkflowRefusal(result.error);
      if (selection.sharedPipeline)
        await this.rejectSharedPipelineDispatchFailure(
          args.activityId,
          executionContext,
          result.error,
        );
      if (isAutomationFailureReason(result.errorCode))
        throw new AutomationRunFailure(result.error, result.errorCode);
      throw new Error(result.error);
    }
    return result.data.id;
  }

  /**
   * Where a workflow webhook's run of `action` would start: its working
   * folder, resolved as the run resolves it. Null when the destination is
   * gone.
   */
  private async webhookRunLocation(action: PipelineAutomationAction): Promise<
    | { readonly kind: 'global' }
    | {
        readonly kind: 'checkout';
        readonly cwd: string;
        readonly workspace: Exclude<SidebarItem, { type: 'cowork' }>;
        readonly target: Extract<
          ResolvedAutomationPipelineTarget,
          { kind: 'task' } | { kind: 'project' }
        >;
      }
    | {
        readonly kind: 'cowork';
        readonly cwd: string;
        readonly workspaceId: string;
        readonly taskId: string | undefined;
      }
    | null
  > {
    const target = resolveAutomationPipelineTarget(action);
    if (!target || target.kind === 'new_worktree') return null;
    if (target.kind === 'global') return { kind: 'global' };
    const { items } = await readAllSidebarItems();
    const workspace = items.find((item) => item.id === target.workspaceId);
    if (!workspace) return null;
    if (workspace.type === 'cowork')
      return {
        kind: 'cowork',
        cwd: getCoworkWorkspaceRootDir(workspace.id),
        workspaceId: workspace.id,
        taskId: target.kind === 'task' ? target.taskId : undefined,
      };
    if (target.kind === 'task') {
      const worktreeId = worktreeIdForSavedReference(
        target.workspaceId,
        target.taskId,
      );
      if (!workspace.worktrees.some((entry) => entry.uuid === worktreeId))
        return null;
      return {
        kind: 'checkout',
        cwd: this.resolveWorktreeCwd(
          target.workspaceId,
          worktreeId,
          action.repoId,
        ),
        workspace,
        target,
      };
    }
    const root = projectRootPipelineCwd(workspace, action.repoId);
    const cwd = 'sourceRepoPath' in root ? root.sourceRepoPath : root.cwd;
    if (!cwd) return null;
    return { kind: 'checkout', cwd, workspace, target };
  }

  /**
   * The workflow document a workflow webhook's run of `action` would start
   * now, resolved exactly as the start resolves it, or null when it or its
   * destination is gone. Throws when it can't be read right now. Used by
   * the binding authority to review a configuration and to refuse a start
   * once the workflow changed.
   */
  async readWebhookWorkflow(
    action: PipelineAutomationAction,
  ): Promise<Pipeline | null> {
    try {
      const location = await this.webhookRunLocation(action);
      if (location === null) return null;
      const selection = await this.resolvePipelineSelection(
        action,
        location.kind === 'global' ? '' : location.cwd,
      );
      return selection.sharedPipeline ? null : selection.pipeline;
    } catch (error) {
      // A file that can't be read right now (locked, out of handles) isn't
      // a gone or changed workflow: the binding authority waits it out.
      if (isTransientFileError(error)) throw error;
      return null;
    }
  }

  /**
   * Starts a workflow webhook request's run as its Manual (`dispatch`)
   * trigger, through the same target resolution, authorization and start
   * path as a schedule's run, under the execution ID the binding authority
   * derived and the webhook initiator. Throws the start's refusal.
   */
  async startWebhookWorkflow(input: {
    readonly action: PipelineAutomationAction;
    readonly executionId: string;
    readonly definitionRevision: string;
    readonly initiator: Extract<
      PipelineExecutionInitiator,
      { kind: 'webhook' }
    >;
  }): Promise<{ projectId: string | null; worktreeId: string | null }> {
    if (!this.surfaces)
      throw new Error('Automations service is not configured.');
    const { action } = input;
    if (action.pipelineSource !== 'bundled') {
      await whenRollbackDisabledLoaded();
      if (isPipelineHeldFailClosed(action.pipelineId))
        throw new Error(SCHEDULE_FAIL_CLOSED_RUN_MESSAGE);
      if (
        hasRollbackDisabledForPipeline(action.pipelineId) &&
        isRollbackDisabledActive(
          (await this.ensureFile()).activities,
          [],
          [action.pipelineId],
        )
      )
        throw new Error(SCHEDULE_FAIL_CLOSED_RUN_MESSAGE);
    }
    const location = await this.webhookRunLocation(action);
    if (location === null)
      throw new Error("The binding's destination isn't on this computer.");
    const identity: AutomationRunIdentity = {
      initiator: input.initiator,
      webhook: {
        executionId: input.executionId,
        definitionRevision: input.definitionRevision,
      },
    };
    const source: AutomationRunSource = {
      id: undefined,
      action,
      targetRequirement: undefined,
    };
    let result: NonNullable<ScheduledActivityRun['result']>;
    if (location.kind === 'global')
      result = await this.executeGlobalPipelineAction(
        source,
        action,
        undefined,
        undefined,
        identity,
      );
    else if (location.kind === 'cowork')
      result = await this.executeCoworkPipelineAction(
        action,
        location.workspaceId,
        location.taskId,
        undefined,
        undefined,
        undefined,
        undefined,
        identity,
      );
    else
      result = await this.executeExistingCheckoutPipelineAction(
        source,
        action,
        location.workspace,
        location.target,
        undefined,
        undefined,
        identity,
      );
    return {
      projectId: result.projectId ?? null,
      worktreeId: result.worktreeId ?? null,
    };
  }

  private async resolvePipelineSelection(
    action: Extract<AutomationAction, { type: 'worktree_pipeline' }>,
    cwd: string,
  ): Promise<{
    pipeline: Pipeline;
    owner?: unknown;
    storedPipelineRemoteId?: string;
    pipelineFilePath?: string;
    pipelinePreferenceLocator?: {
      type: 'stored';
      source: 'bundled' | 'user' | 'curated';
      value: string;
      contentHash?: string;
    };
    sharedPipeline?: NonNullable<
      Extract<AutomationAction, { type: 'worktree_pipeline' }>['sharedPipeline']
    >;
  }> {
    if (action.pipelineSource === 'curated') {
      const { getManagedCuratedPipeline } =
        await import('../pipelines/curated-pipeline-catalog');
      const data = await getManagedCuratedPipeline(action.pipelineId);
      return this.requireStoredPipelineResult(
        { success: true, data },
        action.pipelineId,
      );
    }

    if (action.pipelineSource === 'shared') {
      if (!action.sharedPipeline) {
        throw new Error('Shared workflow source is missing.');
      }
      return {
        pipeline: {
          name: action.pipelineName ?? action.pipelineId,
          version: '3.0',
          on: 'dispatch',
          jobs: {},
        },
        sharedPipeline: action.sharedPipeline,
      };
    }

    if (
      action.pipelineSource === 'bundled' ||
      action.pipelineSource === 'user'
    ) {
      const result = pipelineStore.getStoredPipelineBySource(
        action.pipelineSource,
        action.pipelineId,
      );
      return this.requireStoredPipelineResult(result, action.pipelineId);
    }

    if (action.pipelineSource === 'project' || !action.pipelineSource) {
      const project = cwd
        ? await this.resolveProjectPipeline(action, cwd)
        : null;
      if (project) return project;
      if (action.pipelineSource === 'project') {
        throw new Error('Workflow not found.');
      }
    }

    const stored = pipelineStore.getPipeline(action.pipelineId);
    return this.requireStoredPipelineResult(stored, action.pipelineId);
  }

  private async authorizePromptPlugins(
    activity: ScheduledActivity,
    args: { projectId: string; worktreeId?: string; chatId?: string },
    pluginSelections: ChatTabPluginSelections | undefined,
    model?: ChatModel,
  ): Promise<void> {
    if (
      backgroundExecutionContextEnabled() &&
      ((pluginSelections && hasAnySelections(pluginSelections)) ||
        model?.startsWith('agent_model_'))
    ) {
      // Dispatch selections can change after preflight while the if-command runs.
      // Resolve the final selections again against the bound background context.
      const decision = await authorizeBackgroundExecution(
        activity.executionContext,
        [
          {
            owner: undefined,
            requiresHostAuthorization: true,
            capabilities: {
              ...(pluginSelections ? { selections: pluginSelections } : {}),
              ...(model ? { model } : {}),
            },
          },
        ],
        { projectId: args.projectId, worktreeId: args.worktreeId },
      );
      if (!decision.allow)
        await this.rejectBackgroundRun(
          activity.id,
          decision,
          activity.executionContext,
        );
    }
    // The run sends as the accounts it names, or as a connector's only
    // account; anything else stops it here, before anything is sent
    // (CAN-6233).
    await assertAutomationAccountsReady(pluginSelections, {
      automationName: activity.name,
      ...(args.worktreeId !== undefined
        ? {
            scope: { projectId: args.projectId, worktreeId: args.worktreeId },
            target: {
              projectId: args.projectId,
              worktreeId: args.worktreeId,
              ...(args.chatId !== undefined ? { chatId: args.chatId } : {}),
            },
          }
        : {}),
    });
  }

  private async authorizeResolvedPipeline(
    activityId: string | undefined,
    executionContext: string | undefined,
    selection: ResolvedPipelineSelection,
    cwd: string,
    projectId: string,
    preferences: ReturnType<typeof pipelineExecutionPreferences> = {},
  ): Promise<ChildPipelineAuthorization[] | undefined> {
    if (!backgroundExecutionContextEnabled()) return;
    // Shared selections are stubs; the main dispatch gate authorizes the fetched
    // definition and its children with the final execution location.
    if (selection.sharedPipeline) return;
    const authorizations: ChildPipelineAuthorization[] = [];
    const decision = await authorizeBackgroundExecution(
      executionContext,
      resolvedPipelineContextResources(selection, cwd, preferences),
      { projectId },
      authorizations,
    );
    if (decision.allow) return authorizations;
    return this.rejectBackgroundRun(activityId, decision, executionContext);
  }

  /**
   * Fail the run. A definite denial disables the activity until the user
   * re-enables it in a context that can run it; a verification that could
   * not complete leaves it enabled so the next run tries again.
   */
  private async rejectSharedPipelineDispatchFailure(
    activityId: string | undefined,
    executionContext: string | undefined,
    error: string,
  ): Promise<void> {
    if (error === backgroundExecutionRetryMessage('run'))
      await this.rejectBackgroundRun(
        activityId,
        { allow: false, reason: 'unknown-provenance', transient: true },
        executionContext,
      );
    if (error === backgroundExecutionDeniedMessage('access-removed'))
      await this.rejectBackgroundRun(
        activityId,
        { allow: false, reason: 'access-removed' },
        executionContext,
      );
  }

  private async rejectBackgroundRun(
    activityId: string | undefined,
    decision: Extract<ResourceContextDecision, { allow: false }>,
    executionContext?: string,
  ): Promise<never> {
    if (decision.transient)
      throw new Error(backgroundExecutionUnavailableMessage());
    let action: AutomationAction | undefined;
    let turnedOff = false;
    await this.enqueueMutation(async () => {
      const file = await this.ensureFile();
      const activity = file.activities.find((entry) => entry.id === activityId);
      if (activity) {
        action = activity.action;
        turnedOff = activity.enabled;
        activity.enabled = false;
        delete activity.nextRunAt;
      }
      await this.persistAndNotify(file);
    });
    const mismatch =
      decision.reason === 'context-mismatch' && action
        ? await describeAutomationContextMismatch(
            action,
            executionContext,
          ).catch(() => null)
        : null;
    const message = backgroundExecutionDeniedMessage(decision.reason, {
      ...(turnedOff ? { turnedOff } : {}),
      ...(mismatch ? { mismatch } : {}),
      ...(decision.subject ? { subject: decision.subject } : {}),
    });
    // The owner can no longer reach the target; other denials aren't access.
    throw decision.reason === 'access-removed' ||
      decision.reason === 'context-mismatch'
      ? new AutomationRunFailure(message, 'access_removed')
      : new Error(message);
  }

  /**
   * Whether a sourceless pipeline schedule's fire finds a project workflow
   * before the stored user one, looking where its fire looks (CAN-5782). A
   * place that can't be read counts as not found, so the editor's save check
   * still weighs the schedule.
   */
  async sourcelessScheduleFindsProjectPipeline(
    activity: ScheduledActivity,
  ): Promise<boolean> {
    return (await this.sourcelessScheduleRuns(activity)) === 'project';
  }

  /**
   * What a pipeline schedule's fire runs, for a sourceless one tied to a
   * project (CAN-5782): its project's workflow of that ID (`project`), the
   * stored user one (`stored`), or `unknown` when where it looks can't be
   * read or is only made at run time (a new worktree). Any other schedule
   * runs what its source names (`stored`).
   */
  async sourcelessScheduleRuns(
    activity: ScheduledActivity,
    /** `false` for a read that must not save sidebar removal cleanup. */
    { persistRemovalCleanup = true }: { persistRemovalCleanup?: boolean } = {},
  ): Promise<'project' | 'stored' | 'unknown'> {
    // Look in the checkout the fire runs in: saved references resolve first.
    const action = automationActionWithCurrentWorktreeReferences(
      activity.action,
    );
    if (
      action.type !== 'worktree_pipeline' ||
      action.pipelineSource !== undefined
    )
      return 'stored';
    const target = resolveAutomationPipelineTarget(action);
    if (!target) return 'unknown';
    if (target.kind === 'global') return 'stored';
    try {
      const { items } = await readAllSidebarItems(
        persistRemovalCleanup ? undefined : { persistRemovalCleanup: false },
      );
      const workspace = items.find((item) => item.id === target.workspaceId);
      if (!workspace) return 'unknown';
      // A run in a new worktree reads the checkout it creates from a branch,
      // not any files on disk now, so nothing here says what it finds.
      if (target.kind === 'new_worktree' && workspace.type !== 'cowork')
        return 'unknown';
      const checkoutId =
        workspace.type === 'cowork' || target.kind !== 'task'
          ? undefined
          : target.taskId;
      let cwd: string | undefined;
      if (checkoutId) {
        cwd = this.resolveWorktreeCwd(workspace.id, checkoutId, action.repoId);
      } else {
        // The project folder a project-folder or Cowork run reads.
        const root = projectRootPipelineCwd(workspace, action.repoId);
        cwd = 'sourceRepoPath' in root ? root.sourceRepoPath : root.cwd;
      }
      if (!cwd) return 'unknown';
      // Read only: unlike the fire's discovery, this never reconciles or
      // prunes share links, so a refused save changes nothing. It lists only
      // documents that pass the run's normalization, as the fire's discovery
      // does, so a broken project file isn't taken for the schedule's
      // workflow. A read the bounds cut short is unknown.
      const { pipelines, truncated } = await readProjectPipelinesWithinBounds(
        cwd,
        UNATTENDED_PROJECT_DISCOVERY_LIMITS,
        'full',
      );
      if (pipelines.some((pipeline) => namesProjectPipeline(action, pipeline)))
        return 'project';
      return truncated ? 'unknown' : 'stored';
    } catch {
      return 'unknown';
    }
  }

  private async resolveProjectPipeline(
    action: Extract<AutomationAction, { type: 'worktree_pipeline' }>,
    cwd: string,
  ): Promise<{ pipeline: Pipeline; pipelineFilePath: string } | null> {
    const pipelineInfo = await findProjectPipelineInfo(action, cwd);
    if (!pipelineInfo?.filePath) {
      return null;
    }
    const projectEvent = scheduleRunEvent(pipelineInfo.triggerTypes ?? []);
    if (projectEvent === 'unsupported')
      throw new ScheduledWorkflowRefusal(SCHEDULE_TRIGGER_REQUIRED_MESSAGE);
    // A project file is written outside the editor's save, so nothing marks a
    // person's approval of it (CAN-5782).
    if (projectEvent === 'workflow')
      throw new ScheduledWorkflowRefusal(SCHEDULE_PROJECT_WORKFLOW_MESSAGE);
    return {
      pipeline: await loadProjectPipelineWithinBounds(
        cwd,
        pipelineInfo.filePath,
      ),
      pipelineFilePath: pipelineInfo.filePath,
    };
  }

  private requireStoredPipelineResult(
    result: ReturnType<typeof pipelineStore.getPipeline>,
    pipelineId: string,
  ): {
    pipeline: Pipeline;
    owner?: unknown;
    storedPipelineRemoteId: string;
    pipelinePreferenceLocator: {
      type: 'stored';
      source: 'bundled' | 'user' | 'curated';
      value: string;
      contentHash?: string;
    };
  } {
    if (!result.success || !result.data) {
      throw new Error(result.error ?? `Workflow not found: ${pipelineId}`);
    }
    const data: PipelineData = result.data;
    if (
      data.info.source !== 'bundled' &&
      data.info.source !== 'user' &&
      data.info.source !== 'curated'
    ) {
      throw new Error('Workflow is not a stored workflow.');
    }
    if (scheduleRunEvent(getTriggerTypes(data.content.on)) === 'unsupported')
      throw new ScheduledWorkflowRefusal(SCHEDULE_TRIGGER_REQUIRED_MESSAGE);
    return {
      pipeline: data.content,
      storedPipelineRemoteId: data.info.remoteId ?? data.info.id,
      owner:
        data.info.owner ??
        (data.info.source === 'bundled' || data.info.source === 'curated'
          ? { type: 'system' }
          : data.info.source === 'user'
            ? { shareScope: 'private' }
            : undefined),
      pipelinePreferenceLocator: {
        type: 'stored',
        source: data.info.source,
        value: data.info.id,
        ...(data.info.source === 'curated' && data.info.curatedContentHash
          ? { contentHash: data.info.curatedContentHash }
          : {}),
      },
    };
  }

  /**
   * Resolve a `worktree_prompt` target carrying `existingWorktreeId`. This
   * path never provisions — the worktree must already exist in the target
   * workspace, and cowork workspaces are rejected just as the
   * fresh-worktree path rejects them.
   */
  private async resolveExistingWorktreeTarget(
    workspaceId: string,
    existingWorktreeId: string,
  ): Promise<string> {
    const { items } = await readAllSidebarItems();
    const workspace = items.find((item) => item.id === workspaceId);
    if (!workspace) throw new Error('Project not found.');
    if (workspace.type === 'cowork') {
      throw new Error('Cannot target a worktree in a cowork project.');
    }
    const currentWorktreeId = worktreeIdForSavedReference(
      workspaceId,
      existingWorktreeId,
    );
    const worktree = workspace.worktrees.find(
      (entry) => entry.uuid === currentWorktreeId,
    );
    if (!worktree) {
      throw new Error(
        `Worktree "${existingWorktreeId}" was not found in project "${workspaceId}".`,
      );
    }
    return worktree.uuid;
  }

  private async createReadyWorktree(
    action: Extract<
      AutomationAction,
      { type: 'worktree_prompt' | 'worktree_pipeline' }
    >,
  ): Promise<ReadyWorktree> {
    if (!this.surfaces) {
      throw new Error('Automations service is not configured.');
    }
    const workspaceId =
      action.type === 'worktree_pipeline'
        ? pipelineAutomationWorkspaceId(action)
        : action.workspaceId;
    const { items } = await readAllSidebarItems();
    const workspace = items.find((item) => item.id === workspaceId);
    if (!workspace || !workspaceId) throw new Error('Project not found.');
    if (workspace.type === 'cowork') {
      throw new Error('Cannot create a worktree for a cowork project.');
    }
    const baseWorktreeId = action.baseWorktreeId
      ? worktreeIdForSavedReference(workspaceId, action.baseWorktreeId)
      : undefined;
    const existingWorktreeIds = workspace.worktrees.map((worktree) =>
      worktreeNameOf(worktree),
    );
    let lastSetupPhase = 'reserving';
    let setupFailureReason: WorktreeGitFailedEvent['failureReason'];
    let resolveReady!: () => void;
    let rejectReady!: (error: Error) => void;
    let timeout: ReturnType<typeof setTimeout> | null = null;
    const readyPromise = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
      timeout = setTimeout(() => {
        reject(
          new Error(
            `Timed out waiting for worktree setup (last observed phase: ${lastSetupPhase}).`,
          ),
        );
      }, WORKTREE_GIT_READY_TIMEOUT_MS);
      timeout.unref?.();
    });
    // Phase B can settle before the reservation response reaches this waiter.
    void readyPromise.catch(() => undefined);
    const onGitSetupSettled: NonNullable<
      Parameters<typeof createSingleRepoWorktree>[0]['onGitSetupSettled']
    > = ({ outcome }): void => {
      lastSetupPhase = outcome;
      if (outcome === 'ready') {
        resolveReady();
      } else {
        rejectReady(new Error(`Worktree setup ${outcome}.`));
      }
    };
    const onGitReady = (payload: Parameters<typeof sendToWindow>[2]): void => {
      lastSetupPhase = 'git-ready';
      sendToWindow(
        this.surfaces?.getMainWindow() ?? null,
        IPC_CHANNELS.worktreeGitReady,
        payload,
      );
    };
    const onGitFailed = (payload: WorktreeGitFailedEvent): void => {
      lastSetupPhase = 'failed';
      setupFailureReason = payload.failureReason;
      sendToWindow(
        this.surfaces?.getMainWindow() ?? null,
        IPC_CHANNELS.worktreeGitFailed,
        payload,
      );
      rejectReady(new Error(payload.error));
    };
    let created: { id: string; createdAt: string } | null = null;
    try {
      const existingBranch =
        action.type === 'worktree_prompt' ? action.existingBranch : undefined;
      const baseBranch =
        action.type === 'worktree_prompt' ? action.baseBranch : undefined;
      const result =
        workspace.type === 'single-repo'
          ? await createSingleRepoWorktree({
              workspaceId: workspaceId,
              existingWorktreeIds,
              baseWorktreeId,
              baseBranch,
              existingBranch,
              getWindow: this.surfaces.getMainWindow,
              deferGitSetup: true,
              onGitReady,
              onGitFailed,
              onGitSetupSettled,
            })
          : await createMultiRepoWorktree({
              workspaceId: workspaceId,
              existingWorktreeIds,
              baseWorktreeId,
              baseBranch,
              existingBranch,
              getWindow: this.surfaces.getMainWindow,
              deferGitSetup: true,
              onGitReady,
              onGitFailed,
              onGitSetupSettled,
            });
      if ('needsRepair' in result && result.needsRepair === true) {
        throw new Error('Created worktree requires repair.');
      }
      created = result;
      if (lastSetupPhase === 'reserving') {
        lastSetupPhase = result.setupPhase ?? 'reserved';
      }
      await readyPromise;
      return {
        id: created.id,
        createdAt: created.createdAt,
        workspaceType: workspace.type,
      };
    } catch (error) {
      if (created) {
        await this.disposeFailedReadyWorktree(
          workspace.type,
          workspaceId,
          created.id,
          created.createdAt,
          setupFailureReason,
        ).catch((cleanupError) => {
          // eslint-disable-next-line no-console
          console.error(
            'Failed to clean up automation worktree after setup failure:',
            cleanupError,
          );
        });
      }
      throw error;
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }

  private async disposeFailedReadyWorktree(
    workspaceType: 'single-repo' | 'multi-repo',
    workspaceId: string,
    worktreeId: string,
    expectedCreatedAt: string,
    setupFailureReason?: WorktreeGitFailedEvent['failureReason'],
  ): Promise<void> {
    // Later W5 recovery cannot authorize rollback of an unknown-authority failure.
    if (setupFailureReason === 'storage-unavailable') return;

    const list = await readWorkspaceWorktreesDetailed(workspaceId, {
      persistRemovalCleanup: false,
    });
    // Unknown storage is not permission to roll back a checkout.
    if (list.authority !== 'ok') return;

    // Rolls back a worktree whose setup failed before any chat activity —
    // never retain these as archived containers (they would be junk rows).
    if (workspaceType === 'single-repo') {
      await archiveSingleRepoWorktree({
        archiveTrigger: 'internal-rollback',
        sourceAdmission: 'required',
        workspaceId,
        worktreeId,
        expectedCreatedAt,
        retainAsArchivedContainer: false,
      });
      return;
    }
    await archiveMultiRepoWorktree({
      archiveTrigger: 'internal-rollback',
      sourceAdmission: 'required',
      workspaceId,
      worktreeId,
      expectedCreatedAt,
      retainAsArchivedContainer: false,
    });
  }

  private resolveWorktreeCwd(
    workspaceId: string,
    worktreeId: string,
    repoId?: string,
  ): string {
    if (!repoId || repoId === WORKSPACE_ROOT_REPO_ID) {
      return getWorkspaceWorktreeRootRepoDir(workspaceId, worktreeId);
    }
    return getWorkspaceWorktreeRepoDir(workspaceId, worktreeId, repoId);
  }

  private normalizeFile(file: AutomationsFile): AutomationsFile {
    const now = new Date();
    const normalized: AutomationsFile = {
      ...file,
      activities: file.activities.map(cloneStoredActivity),
      recentRuns: trimRecentRuns(file.recentRuns.map(cloneRun)),
      ...(file.pendingGrantRevocations
        ? { pendingGrantRevocations: [...file.pendingGrantRevocations] }
        : {}),
    };
    const restartedAt = now.toISOString();
    const recovered: ScheduledActivityRun[] = [];
    for (const run of normalized.recentRuns) {
      // A workflow outlives the app that started it: `start()` reads how
      // those ended.
      if (!automationRunHoldsActivity(run)) continue;
      run.status = 'failure';
      run.recovered = true;
      run.cancellable = false;
      run.completedAt = restartedAt;
      run.error = `Run was interrupted when ${BRAND.displayName} restarted.`;
      recovered.push(run);
    }
    for (const run of recovered) {
      const activity = normalized.activities.find(
        (entry) => entry.id === run.activityId,
      );
      if (activity) {
        this.applyRunResult(activity, run);
      }
      // Never strand an automation_run watcher on an interrupted run: fire the
      // failure event now. Double delivery is harmless — a fired watcher is
      // consumed, so a second event finds no active match.
      this.notifyRunWatchers(run);
      this.pendingArchiveWrites.push(
        this.archive
          .appendRun(run)
          .catch((error) =>
            logMainProcessError(
              'Failed to archive recovered automation run',
              error,
            ),
          ),
      );
    }
    for (const activity of normalized.activities) {
      activity.action = normalizeAutomationAction(activity.action);
      if (activity.sharedPipelineReview) {
        activity.sharedPipelineReview = normalizeAutomationSharedPipelineReview(
          activity.sharedPipelineReview,
        );
      }
      activity.nextRunAt = nextRunForEnabledActivity(activity, normalized, now);
      if (
        !activity.nextRunAt &&
        activity.schedule.kind === 'one_time' &&
        !activity.sharedPipelineReview
      ) {
        activity.enabled = false;
      }
    }
    return normalized;
  }

  /**
   * Record the last chat a pipeline an automation started sent to on the run
   * that started it, so run history opens that chat (CAN-5381). It runs as
   * soon as a send is recorded, while the execution may still wait for the
   * reply (CAN-4551), and again when it ends. The run keeps its
   * `pipelineExecutionId`. The hot window is checked first, then the archive,
   * which folds a later record of the same run over the earlier one. A run
   * that already names the send, whose pipeline sent nothing, or whose
   * automation was deleted, is left alone.
   */
  async recordPipelineRunChatSend(event: ExecutionEvent): Promise<void> {
    const { state, executionId } = event;
    if (state.initiator?.kind !== 'automation') return;
    const sent = lastChatSendRunResult(state);
    if (!sent) return;
    const activityId = state.initiator.automationId;
    await this.enqueueMutation(async (): Promise<void> => {
      const file = await this.ensureFile();
      const activity = file.activities.find((entry) => entry.id === activityId);
      if (!activity) return;
      const hotIndex = file.recentRuns.findIndex(
        (entry) =>
          entry.activityId === activityId &&
          entry.result?.pipelineExecutionId === executionId,
      );
      const source =
        file.recentRuns[hotIndex] ??
        (await this.archive.findRunByPipelineExecution(
          activityId,
          executionId,
        ));
      if (!source) return;
      const result = { ...sent, pipelineExecutionId: executionId };
      if (sameRunResult(source.result, result)) return;
      const patched = { ...cloneRun(source), result };
      // The archive is written first, as for a terminal run.
      await this.archive.appendRun(patched);
      const lastResult = activity.lastResult;
      const latest = lastResult?.result?.pipelineExecutionId === executionId;
      if (lastResult && latest) activity.lastResult = { ...lastResult, result };
      if (hotIndex !== -1) file.recentRuns[hotIndex] = patched;
      if (hotIndex !== -1 || latest) await this.persistAndNotify(file);
    });
  }

  /**
   * The terminal archive append intentionally precedes the hot-window write.
   * After a crash in that gap, the archive is authoritative and the stale hot
   * `running` row must not be recovered as a later failure. The same holds
   * for the workflow a run started (CAN-9951).
   */
  private async reconcileArchivedTerminalRuns(
    file: AutomationsFile,
    { live = false }: { live?: boolean } = {},
  ): Promise<AutomationsFile> {
    const reconciled: AutomationsFile = {
      ...file,
      activities: file.activities.map(cloneStoredActivity),
      recentRuns: file.recentRuns.map(cloneRun),
      ...(file.pendingGrantRevocations
        ? { pendingGrantRevocations: [...file.pendingGrantRevocations] }
        : {}),
    };
    for (let index = 0; index < reconciled.recentRuns.length; index += 1) {
      const hotRun = reconciled.recentRuns[index];
      if (!hotRun || hotRun.status !== 'running') continue;
      // In a live reload a run waiting on its workflow keeps waiting: its
      // end settles from the workflow's own event (or its owed retry).
      if (live && automationRunAwaitsWorkflow(hotRun)) continue;
      // A completion this process still owes keeps its run: the retry
      // applies the whole outcome, schedule effects included, which the
      // archived record alone does not carry.
      if (this.owesCompletion(hotRun.id)) continue;
      const archived = await this.archive.findRun(hotRun.activityId, hotRun.id);
      if (!archived) continue;
      const started =
        automationRunAwaitsWorkflow(archived) &&
        !automationRunAwaitsWorkflow(hotRun);
      if (archived.status === 'running' && !started) continue;
      const terminalRun = cloneRun(archived);
      reconciled.recentRuns[index] = terminalRun;
      const activity = reconciled.activities.find(
        (entry) => entry.id === terminalRun.activityId,
      );
      // Its watchers were told when it started its workflow.
      if (automationRunAwaitsWorkflow(hotRun)) {
        if (activity)
          await this.applySettledWorkflowRun(
            activity,
            terminalRun,
            reconciled.recentRuns,
            ...(await archivedRefusal(activity, terminalRun)),
          );
        continue;
      }
      // A workflow run whose link never saved still settles as one, so a
      // refusal for credits holds its schedule (CAN-5727).
      if (activity) {
        if (terminalRun.result?.pipelineExecutionId !== undefined)
          await this.applySettledWorkflowRun(
            activity,
            terminalRun,
            reconciled.recentRuns,
            ...(await archivedRefusal(activity, terminalRun)),
          );
        else this.applyRunResult(activity, terminalRun);
      }
      // The crash happened before the normal post-persist notification.
      const pending = this.workflowNotifications.get(terminalRun.id);
      if (pending === 'reported') continue;
      if (pending) this.workflowNotifications.set(terminalRun.id, 'reported');
      this.notifyRunWatchers(cloneRun(terminalRun));
    }
    // A committed end skipped archive recovery above. If it aged out of
    // the recent window, the earlier successful append already confirmed
    // its archive record. No additional read can block loading the cache.
    for (const [runId, pending] of this.workflowNotifications) {
      const row = file.recentRuns.find((run) => run.id === runId);
      if (row?.status === 'running') continue;
      this.workflowNotifications.delete(runId);
      if (pending === 'reported') continue;
      const saved = row ?? pending;
      if (
        saved.activityId === pending.activityId &&
        saved.status === pending.status &&
        saved.result?.pipelineExecutionId ===
          pending.result?.pipelineExecutionId
      )
        this.notifyRunWatchers(cloneRun(saved));
    }
    return reconciled;
  }

  private ensureFile(): Promise<AutomationsFile> {
    if (this.file) {
      if (isRollbackDisabledLoaded()) return Promise.resolve(this.file);
      // CAN-9910: a run check reads the schedules a failed rollback saved off
      // (for this data dir) before it sees the file.
      return whenRollbackDisabledLoaded().then(() => this.ensureFile());
    }
    if (this.loadingFile) return this.loadingFile;
    const loading = (async (): Promise<AutomationsFile> => {
      // CAN-9910: the schedules a failed rollback saved off, before any run.
      await whenRollbackDisabledLoaded();
      const file = await this.readFile();
      if (this.persistedScheduledMessageContributors === null) {
        this.persistedScheduledMessageContributors =
          scheduledMessageContributors(file.activities);
      }
      this.persistedGrants ??= grantsOf(file.activities);
      // An unrelated refused edit is not a restart. In-flight runs still
      // belong to this scheduler and must not be failed by startup recovery.
      // A reload after an unsaved or uncertain change still settles runs
      // the archive already ended; only startup recovery is skipped.
      // A recovery whose save never went through recovers again.
      const live = this.reloadLiveState && !this.recoveryUnsaved;
      const reconciled = await this.reconcileArchivedTerminalRuns(file, {
        live,
      });
      const normalized = live ? reconciled : this.normalizeFile(reconciled);
      if (!live)
        this.pendingUsageResumes.splice(
          0,
          this.pendingUsageResumes.length,
          ...this.withUnsavedUsageResumes(
            file,
            normalized,
            interruptedUsageResumeRuns(reconciled, normalized),
          ),
        );
      this.reloadLiveState = false;
      // The scheduler's startup load may have installed newer state (and
      // saved over it) meanwhile: never replace it with this older read.
      if (this.file !== null) return this.file;
      if (!live)
        this.recoveryUnsaved =
          JSON.stringify(file) !== JSON.stringify(normalized);
      this.file = normalized;
      if (this.sweepAfterSettlementReload) {
        this.sweepAfterSettlementReload = false;
        if (normalized.pendingGrantRevocations?.length)
          this.inBackground(this.retryGrantRevocations({ force: true }));
      }
      await this.flushPendingArchiveWrites();
      // An edit whose load this is goes first: owed settlements run a
      // macrotask later, behind the mutations already on their way (without
      // the readback's extra round trip, CAN-9910 A1, they would not).
      if (this.settlementRetries.size > 0)
        setTimeout(() => this.drainSettlementRetries(), 0).unref?.();
      return normalized;
    })();
    this.loadingFile = loading;
    void loading.then(
      () => {
        if (this.loadingFile === loading) this.loadingFile = null;
      },
      () => {
        if (this.loadingFile === loading) this.loadingFile = null;
      },
    );
    return loading;
  }

  private async flushPendingArchiveWrites(): Promise<void> {
    const pending = this.pendingArchiveWrites.splice(0);
    if (pending.length > 0) await Promise.all(pending);
  }

  /**
   * Reads the file and takes its schedule history as the committed
   * snapshot, unless a write committed while it read: that write's snapshot
   * is newer than what this read may have seen.
   */
  private async readFile(): Promise<AutomationsFile> {
    const writesBefore = this.committedWrites;
    const file = await this.readFileFromDisk(writesBefore);
    if (this.committedWrites === writesBefore)
      this.committedProvenance = committedScheduleProvenance(file);
    return file;
  }

  private async readFileFromDisk(
    writesBefore?: number,
  ): Promise<AutomationsFile> {
    const { state: parsed, revision } = await readAutomationState();
    if (this.committedWrites === writesBefore) this.storeRevision = revision;
    if (!parsed) return emptyAutomationsFile();
    const activities: readonly unknown[] = parsed.activities;
    const recentRuns: readonly unknown[] = parsed.recentRuns;
    const pending: unknown = parsed.pendingGrantRevocations;
    const removedScheduleHistory = normalizeRemovedScheduleHistory(
      parsed.removedScheduleHistory,
    );
    return {
      version: 1,
      ...(removedScheduleHistory && { removedScheduleHistory }),
      updatedAt:
        typeof parsed.updatedAt === 'string'
          ? parsed.updatedAt
          : new Date().toISOString(),
      activities: activities.filter(isPersistedActivity).map((record) => {
        const activity = cloneStoredActivity(record);
        if (activity.enabled && isUsageResumeAction(activity.action)) {
          activity.schedule = capUsageResumeSchedule(
            activity.schedule,
            Date.parse(activity.createdAt),
          );
        }
        return activity;
      }),
      recentRuns: trimRecentRuns(
        recentRuns.filter(isPersistedRun).flatMap((run) => {
          const parsedRun = StoredAutomationRunSchema.safeParse(run);
          return parsedRun.success ? [parsedRun.data] : [];
        }),
      ),
      ...(Array.isArray(pending)
        ? {
            pendingGrantRevocations: pending
              .filter(isPendingGrantRevocation)
              .map((entry) => ({
                accountId: entry.accountId,
                artifactId: entry.artifactId,
                grantId: entry.grantId,
              })),
          }
        : {}),
    };
  }

  private async writeFile(
    file: AutomationsFile,
    edit?: AutomationEdit,
    // A settlement writes a detached copy. Publish it to the loaded file
    // before a grant sweep can read the pending list.
    settlement?: {
      live: AutomationsFile;
      settled: ScheduledActivityRun;
      notify: boolean;
    },
  ): Promise<void> {
    if (this.storeRevision === undefined)
      throw new Error('Automation state must be loaded before saving.');
    // CAN-8019: a cloud schedule or an Orchestrator automation holds no
    // binding, so moving one there or changing its kind drops it; any grant
    // this write stops binding is owed a revocation, recorded here (A6).
    for (const activity of file.activities)
      if (activity.artifactRepublish && !isArtifactRepublishEligible(activity))
        delete activity.artifactRepublish;
    const grantsBefore = this.persistedGrants ?? new Map();
    const grantsAfter = grantsOf(file.activities);
    const pendingBefore = file.pendingGrantRevocations ?? [];
    const pendingGrantRevocations = withDroppedGrants(
      pendingBefore,
      grantsBefore,
      grantsAfter,
    );
    const added = pendingGrantRevocations.some(
      (entry) =>
        !pendingBefore.some((before) => before.grantId === entry.grantId),
    );
    const payload: AutomationsFile = {
      ...file,
      updatedAt: new Date().toISOString(),
      activities: file.activities,
      recentRuns: trimRecentRuns(file.recentRuns),
      ...(pendingGrantRevocations.length > 0
        ? { pendingGrantRevocations }
        : {}),
    };
    // `...file` keeps the file's other fields (CAN-7409); the owed list is
    // only this write's, so an emptied or re-bound one is not written back.
    if (pendingGrantRevocations.length === 0)
      delete payload.pendingGrantRevocations;
    const previousContributors =
      this.persistedScheduledMessageContributors ?? new Map();
    const nextContributors = scheduledMessageContributors(payload.activities);
    // A disconnected caller cannot tell whether the rename landed. Never
    // replay the transaction or keep issuing edits against a stale revision.
    let committed;
    try {
      committed = await commitOrUnconfirmed(
        AutomationStateCommitSchema.parse(
          JSON.parse(
            JSON.stringify({
              expectedRevision: this.storeRevision,
              activities: payload.activities,
              recentRuns: payload.recentRuns,
              removedScheduleHistory: payload.removedScheduleHistory,
              pendingGrantRevocations: payload.pendingGrantRevocations,
            }),
          ),
        ),
        edit,
      );
    } catch (error) {
      // A lost reply can also hide a committed grant removal. Only the
      // reloaded pending list may authorize a sweep.
      if (settlement && added && error instanceof UnconfirmedAutomationCommit)
        this.sweepAfterSettlementReload = true;
      // Memory may hold changes that did not save (a run the caller will
      // not dispatch, a half-made move): reload the committed state. A
      // definite refusal still reaches the caller as such, for its rollback.
      this.discardLiveState();
      throw error;
    }
    this.storeRevision = committed.revision;
    const publishTo = settlement?.live ?? file;
    if (publishTo === this.file) {
      this.recoveryUnsaved = false;
      this.unsavedUsageResumes = [];
    }
    publishTo.updatedAt = committed.updatedAt;
    if (settlement) {
      // Usage checks qualify outside the queue and rely on object identity.
      // Publish only the settled activity and any removed bindings.
      publishTo.activities = payload.activities.map((saved, index) => {
        const live = publishTo.activities[index];
        return live &&
          live.id === saved.id &&
          saved.id !== settlement.settled.activityId &&
          !(live.artifactRepublish && !saved.artifactRepublish)
          ? live
          : saved;
      });
    }
    publishTo.recentRuns = payload.recentRuns;
    publishTo.pendingGrantRevocations = pendingGrantRevocations;
    this.persistedGrants = grantsAfter;
    if (publishTo === this.file)
      for (const [id, pending] of this.workflowNotifications)
        if (pending === 'reported') this.workflowNotifications.delete(id);
    if (settlement?.notify)
      this.notifyRunWatchers(cloneRun(settlement.settled));
    // Never blocks the write: a newly owed revocation goes out at once,
    // older ones at most once a minute.
    if (pendingGrantRevocations.length > 0)
      this.inBackground(this.retryGrantRevocations({ force: added }));
    this.persistedScheduledMessageContributors = nextContributors;
    this.committedWrites += 1;
    if (this.committedActivityReaders.size > 0) {
      const activities = payload.activities.map(cloneStoredActivity);
      for (const reader of this.committedActivityReaders)
        reader.activities = activities;
    }
    this.committedProvenance = committedScheduleProvenance(payload);
    notifyScheduledMessageChanges(
      changedScheduledMessageTargets(previousContributors, nextContributors),
    );
  }

  /**
   * Sends the current snapshot again without writing (CAN-4551): windows
   * recompute what a converted automation's owned workflow now stands for
   * after that workflow changed outside the automation.
   */
  async republish(): Promise<void> {
    const file = await this.ensureFile();
    this.surfaces?.onChange?.(await contextSnapshot(file));
  }

  /**
   * Drops the cache after a save whose outcome is unknown or stale. The next
   * load reads committed state and settles runs the archive already ended,
   * without failing runs this scheduler still has in flight.
   */
  private discardLiveState(): void {
    this.reloadLiveState = true;
    this.file = null;
    this.storeRevision = undefined;
    this.persistedGrants = null;
    this.persistedScheduledMessageContributors = null;
    this.committedProvenance = null;
  }

  private settleUnstartedUsageResumeLater(
    activityId: string,
    runId: string,
    binding: UsageResumeAction['usageResumeInterruption'],
  ): void {
    this.retrySettlementLater(`unstarted:${runId}`, () =>
      this.completeRun(
        activityId,
        runId,
        {
          status: 'skipped',
          rearmBinding: binding,
          message:
            'The resume did not start because saving it could not be confirmed. It will try again.',
        },
        true,
      ),
    );
  }

  /**
   * Runs a settlement inside the mutation queue. One that fails (the daemon
   * unavailable or the save uncertain) leaves no unsaved change in memory and
   * runs again after the next load.
   */
  private async guardSettlement<T>(
    key: string,
    retry: () => Promise<unknown>,
    settle: () => Promise<T>,
  ): Promise<T> {
    try {
      return await settle();
    } catch (error) {
      this.discardLiveState();
      if (
        (error instanceof CanopyOperationError &&
          ['unavailable', 'conflict'].includes(error.payload.kind)) ||
        // CAN-5727: a saved execution read that may pass (see
        // `loadSavedExecution`) settles again against fresh state.
        isTransientReadError(error)
      )
        this.retrySettlementLater(key, retry);
      throw error;
    }
  }

  private retrySettlementLater(
    key: string,
    settle: () => Promise<unknown>,
  ): void {
    // The first outcome owed wins: a fallback settlement for the same run
    // (finishRun's failure after a success the daemon missed) never
    // replaces it.
    if (!this.settlementRetries.has(key) && !this.settlementRetrying.has(key))
      this.settlementRetries.set(key, settle);
  }

  private owesCompletion(runId: string): boolean {
    return [`complete:${runId}`, `unstarted:${runId}`].some(
      (key) =>
        this.settlementRetries.has(key) || this.settlementRetrying.has(key),
    );
  }

  /** Runs each owed settlement once state loads again, never two at once. */
  private drainSettlementRetries(): void {
    if (this.disposing) return;
    for (const [key, settle] of this.settlementRetries) {
      if (this.settlementRetrying.has(key)) continue;
      this.settlementRetries.delete(key);
      const attempt: Promise<void> = settle()
        .then(
          () => undefined,
          (error: unknown) => {
            this.settlementRetries.set(key, settle);
            logMainProcessError('Failed to settle an automation run', error);
          },
        )
        .finally(() => {
          if (this.settlementRetrying.get(key) === attempt)
            this.settlementRetrying.delete(key);
        });
      this.settlementRetrying.set(key, attempt);
    }
  }

  /**
   * Waits for the run history writes already in flight when called
   * (CAN-10208): the startup prune, and each owed settlement a load started,
   * which writes its run's record (a workflow removal's deletes its
   * schedule's history). A history read that answered first would show the
   * runs without them, and their writes would land after it. It takes one
   * snapshot and never waits for an attempt started later: settlements
   * whose commits keep failing restart each other on every load, so waiting
   * until none is in flight could wait forever.
   */
  private async waitForRunHistoryWrites(): Promise<void> {
    await Promise.all([
      this.archiveMaintenance,
      ...this.settlementRetrying.values(),
    ]);
  }

  private async persistAndNotify(
    file: AutomationsFile,
    edit?: AutomationEdit,
  ): Promise<void> {
    await this.writeFile(file, edit);
    try {
      this.surfaces?.onChange?.(await contextSnapshot(file));
    } catch (error) {
      // Surface refresh failures must not interrupt an already-persisted run.
      logMainProcessError('Failed to notify automation surfaces', error);
    }
  }

  // -------------------------------------------------------------------------
  // Cloud workflow schedules (CAN-6183). The Run in control (CP-47) calls
  // these; nothing else moves a schedule.
  // -------------------------------------------------------------------------

  /** Main's web core client for cloud schedules. */
  setCloudScheduleRemote(remote: CloudScheduleRemote): void {
    this.cloudRemote = remote;
    this.cloudRecords.clear();
    this.cloudRecordsReadAt = 0;
  }

  /** Checks the displayed hosted revisions against the authenticated service. */
  async verifyCloudScheduleRevisions(
    pipelineId: string,
    activities: readonly ScheduledActivity[],
  ): Promise<boolean> {
    const expected = new Map<string, number>();
    for (const {
      executionLocation,
      cloudSchedule,
      cloudRecord,
    } of activities) {
      if (executionLocation !== 'cloud') continue;
      const scheduleId = cloudSchedule?.scheduleId;
      if (scheduleId === undefined || cloudRecord?.scheduleId !== scheduleId) {
        this.cloudRecordsReadAt = 0;
        return false;
      }
      expected.set(scheduleId, cloudRecord.revision);
    }
    if (expected.size === 0) return true;
    const match = await this.cloudRemote.verifyWorkflowRevisions(
      pipelineId,
      expected,
    );
    if (!match) this.cloudRecordsReadAt = 0;
    return match;
  }

  /** The server record of a cloud stub, as main last read it. */
  cloudRecordFor(activity: ScheduledActivity): PipelineSchedule | undefined {
    return cachedCloudRecord(activity);
  }

  /**
   * Reads the server records of this desktop's cloud stubs again when the
   * last read is a minute old, and republishes the list when one changed.
   * Never rejects: a stub whose record is unread shows as stored.
   */
  refreshCloudRecords(): Promise<void> {
    if (
      this.cloudRecordsRead !== null ||
      Date.now() - this.cloudRecordsReadAt < CLOUD_RECORDS_MAX_AGE_MS
    )
      return this.cloudRecordsRead ?? Promise.resolve();
    const read = (async (): Promise<void> => {
      const file = await this.ensureFile();
      if (!file.activities.some((activity) => isCloudScheduleStub(activity)))
        return;
      const records = await this.cloudRemote.list();
      const next = new Map(
        records.map((record) => [record.scheduleId, record] as const),
      );
      const changed = !isDeepStrictEqual(next, this.cloudRecords);
      this.cloudRecords.clear();
      for (const [scheduleId, record] of next)
        this.cloudRecords.set(scheduleId, record);
      this.cloudRecordsReadAt = Date.now();
      if (changed) await this.republish();
    })()
      .catch(() => {
        // Offline or signed out: the stubs keep showing as stored.
        this.cloudRecordsReadAt = Date.now();
      })
      .finally(() => {
        this.cloudRecordsRead = null;
      });
    this.cloudRecordsRead = read;
    return read;
  }

  /** This computer's side of a move: its places and reviewed shared workflows. */
  setCloudScheduleHost(host: CloudScheduleHost): void {
    this.cloudHost = host;
  }

  /**
   * The Run in control (CAN-6917): moves a workflow schedule to the cloud or
   * back to this computer.
   */
  moveSchedule(
    request: AutomationScheduleMoveRequest,
    callerContext?: WorkspaceContext,
  ): Promise<AutomationScheduleMoveResponse> {
    return request.to === 'cloud'
      ? this.moveScheduleToCloud(
          request.id,
          {
            ...(request.destination === undefined
              ? {}
              : { destination: request.destination }),
            ...(request.models === undefined ? {} : { models: request.models }),
          },
          callerContext,
        )
      : this.moveScheduleToLocal(request.id, callerContext);
  }

  /**
   * Moves a local workflow schedule to the cloud: the record stops firing
   * here (a pending stub) before the server holds it, held off, then names
   * the server record. The cloud fires only slots after the last one this
   * record passed (CAN-6917). A refusal puts the local record back; an
   * answer that never came leaves the pending stub, which a second move or
   * a move back resolves. The server record is turned on only once its
   * model check passes; until then the stub is `enabling`, and moving again
   * resumes it.
   */
  async moveScheduleToCloud(
    id: string,
    options: {
      readonly destination?: PipelineScheduleDestination;
      readonly models?: AutomationScheduleMoveModels;
    } = {},
    callerContext?: WorkspaceContext,
  ): Promise<AutomationScheduleMoveResponse> {
    return this.enqueueMutation(async () => {
      const file = await this.ensureFile();
      const index = file.activities.findIndex((entry) => entry.id === id);
      const activity = file.activities[index];
      if (!activity) return { ok: false, error: 'Activity not found.' };
      await assertAutomationContext(activity, callerContext);
      const pending = isCloudScheduleStub(activity)
        ? activity.cloudSchedule
        : undefined;
      if (pending?.scheduleId !== undefined) {
        if (pending.enabling !== true)
          return { ok: false, error: CLOUD_SCHEDULE_MESSAGES.alreadyCloud };
        if ((await this.cloudRemote.accountId()) !== pending.accountId)
          return { ok: false, error: CLOUD_SCHEDULE_MESSAGES.otherAccount };
        return this.finishCloudMove(file, activity, options.models);
      }
      if (pending === undefined && !firesLocally(activity))
        return locationRefusal(activity);
      const refusal = this.cloudMoveRefusal(file, activity);
      if (refusal !== null) return { ok: false, error: refusal };
      const { action } = activity;
      if (action.type !== 'worktree_pipeline')
        return { ok: false, error: CLOUD_SCHEDULE_MESSAGES.notPipeline };
      const local = cloudScheduleDestination(action);
      if (local === null)
        return { ok: false, error: CLOUD_SCHEDULE_MESSAGES.noDestination };
      const accountId = await this.cloudRemote.accountId();
      if (accountId === null)
        return { ok: false, error: CLOUD_SCHEDULE_MESSAGES.signedOut };
      if (pending !== undefined && pending.accountId !== accountId)
        return { ok: false, error: CLOUD_SCHEDULE_MESSAGES.otherAccount };
      try {
        // Without the guard a slot this record just fired could fire again.
        if (!(await this.cloudRemote.singleFireGuard()))
          return { ok: false, error: CLOUD_SCHEDULE_MESSAGES.guardUnavailable };
      } catch {
        return { ok: false, error: CLOUD_SCHEDULE_MESSAGES.unreachable };
      }
      const owner = activity.executionContext ?? 'personal';
      const workflow = await this.cloudMoveWorkflow(action);
      if ('refusal' in workflow) return { ok: false, error: workflow.refusal };
      const placed = await this.cloudMoveDestination(
        action,
        local,
        owner,
        options.destination,
      );
      if ('ok' in placed) return placed;
      const localEnabled = pending?.localEnabled ?? activity.enabled;
      const original = cloneStoredActivity(activity);
      const passed = activity.lastScheduledFor;
      const values = {
        owner,
        name: activity.name,
        workflow,
        trigger: cloudScheduleTrigger(activity.schedule, hostTimeZone()),
        runCondition: activity.ifCommand ?? null,
        // Held off until the model check passes.
        enabled: false,
        inputs: { ...(action.inputs ?? {}) },
        destination: placed.destination,
        ...(passed !== undefined && Number.isFinite(Date.parse(passed))
          ? { firedThrough: new Date(passed).toISOString() }
          : {}),
      };

      // The record stops firing here before the server can fire it.
      activity.executionLocation = 'cloud';
      // CAN-5727: the cloud runs it now; this computer's hold no longer does.
      delete activity.creditsHold;
      activity.cloudSchedule = {
        accountId,
        movedAt: new Date().toISOString(),
        localEnabled,
        ...(placed.destination.kind === 'global'
          ? {}
          : { localDestination: localDestinationOf(action) }),
      };
      activity.enabled = false;
      delete activity.nextRunAt;
      await this.persistAndNotify(file);

      let record: PipelineSchedule;
      try {
        record = await this.createOrAdoptCloudRecord(
          activity.id,
          action.pipelineId,
          values,
        );
      } catch (error) {
        if (error instanceof CloudScheduleRemoteError && error.definite) {
          file.activities[index] = original;
          await this.persistAndNotify(file);
          return {
            ok: false,
            error:
              error.payload?.message ?? CLOUD_SCHEDULE_MESSAGES.unreachable,
          };
        }
        return { ok: false, error: CLOUD_SCHEDULE_MESSAGES.pending };
      }
      activity.cloudSchedule = {
        ...activity.cloudSchedule,
        scheduleId: record.scheduleId,
        enabling: true,
      };
      activity.updatedAt = nextActivityUpdateTime(activity.updatedAt);
      this.cloudRecords.set(record.scheduleId, record);
      await this.persistAndNotify(file);
      return this.finishCloudMove(file, activity, options.models);
    });
  }

  /**
   * The workflow a move pins (P7). A shared workflow with a reviewed pin
   * travels as a snapshot of the reviewed version, checked against the pin
   * now, so the cloud never runs a change nobody reviewed.
   */
  private async cloudMoveWorkflow(
    action: Extract<AutomationAction, { type: 'worktree_pipeline' }>,
  ): Promise<PipelineScheduleWorkflowInput | { readonly refusal: string }> {
    // The web core reads a project workflow from a checkout only when a
    // run starts there (CP-29), so its models can't be checked for a move.
    if (action.pipelineSource === 'project')
      return { refusal: CLOUD_SCHEDULE_MESSAGES.projectWorkflow };
    const pin = action.sharedPipeline?.installPin;
    if (action.pipelineSource === 'shared' && pin !== undefined) {
      if (pin.distributionMode === 'package')
        return { refusal: CLOUD_SCHEDULE_MESSAGES.sharedPackage };
      let document: string;
      try {
        document = await this.cloudHost.pinnedSharedDocument(
          action.sharedPipeline?.remoteId ?? action.pipelineId,
          pin,
        );
      } catch (error) {
        return {
          refusal:
            error instanceof SharedPipelinePinMismatchError
              ? CLOUD_SCHEDULE_MESSAGES.sharedChanged
              : CLOUD_SCHEDULE_MESSAGES.unreachable,
        };
      }
      return {
        kind: 'snapshot',
        document,
        contentHash: createHash('sha256')
          .update(document, 'utf8')
          .digest('hex'),
        packageDigest: null,
      };
    }
    return cloudScheduleWorkflow(action, (pipelineId) => {
      const stored = pipelineStore.getStoredPipelineBySource(
        'user',
        pipelineId,
      );
      return (stored.success ? stored.data?.rawContent : undefined) ?? null;
    });
  }

  /**
   * Where a move runs in the cloud: as it is for `global`, else the
   * owner's matching cloud project or task, or the one the person picked.
   */
  private async cloudMoveDestination(
    action: Extract<AutomationAction, { type: 'worktree_pipeline' }>,
    local: PipelineScheduleDestination,
    owner: string,
    picked: PipelineScheduleDestination | undefined,
  ): Promise<
    | { readonly destination: PipelineScheduleDestination }
    | AutomationScheduleMoveResponse
  > {
    if (local.kind === 'global') return { destination: local };
    let places: CloudSchedulePlace[];
    try {
      places = await this.cloudRemote.places();
    } catch {
      return { ok: false, error: CLOUD_SCHEDULE_MESSAGES.unreachable };
    }
    const here = await this.cloudHost.localPlace(action).catch(() => null);
    const outcome = cloudDestinationFor({ local, owner, here, places });
    // A refusal stands whatever was picked (a Cowork task's schedule).
    if (outcome.kind === 'refused')
      return { ok: false, error: outcome.message };
    if (picked !== undefined) {
      if (isPickableCloudDestination({ picked, local, owner, places }))
        return { destination: picked };
      return {
        ok: false,
        needs: 'destination',
        error: CLOUD_DESTINATION_MESSAGES.invalidPick,
        candidates: outcome.kind === 'choose' ? outcome.candidates : [],
      };
    }
    switch (outcome.kind) {
      case 'ready':
        return { destination: outcome.destination };
      case 'choose':
        return {
          ok: false,
          needs: 'destination',
          error: outcome.message,
          candidates: outcome.candidates,
        };
    }
  }

  /**
   * Finishes a move whose server record exists and is held off: the model
   * check for the schedule's runs (CAN-6174), saving the person's
   * replacements when they chose them, then turns the record on as the
   * local record was. A definite refusal moves the schedule back here.
   */
  private async finishCloudMove(
    file: AutomationsFile,
    activity: ScheduledActivity,
    models: AutomationScheduleMoveModels | undefined,
  ): Promise<AutomationScheduleMoveResponse> {
    const stub = activity.cloudSchedule;
    const scheduleId = stub?.scheduleId;
    if (stub === undefined || scheduleId === undefined)
      return { ok: false, error: CLOUD_SCHEDULE_MESSAGES.pending };
    let preflight: CloudModelPreflightResult;
    let record: PipelineSchedule | null;
    let changed = false;
    const refused = (
      error: unknown,
    ):
      | AutomationScheduleMoveResponse
      | Promise<AutomationScheduleMoveResponse> =>
      error instanceof CloudScheduleRemoteError && error.definite
        ? this.undoCloudMove(
            file,
            activity,
            stub,
            error.payload?.message ?? CLOUD_SCHEDULE_MESSAGES.unreachable,
          )
        : { ok: false, error: CLOUD_SCHEDULE_MESSAGES.modelsUnreachable };
    try {
      record = await this.cloudRemote.get(scheduleId);
    } catch (error) {
      return refused(error);
    }
    // Undone outside the try, so a local failure undoing the move rejects
    // instead of reading as the cloud being unreachable.
    if (record === null) return this.undoCloudMove(file, activity, stub, null);
    try {
      const definitionId =
        record.runDefinitionId ??
        (record.workflow.kind === 'definition'
          ? record.workflow.definitionId
          : undefined);
      if (definitionId === undefined)
        return { ok: false, error: CLOUD_SCHEDULE_MESSAGES.modelsUnreachable };
      const check = {
        definitionId,
        owner: record.owner,
        scheduleId,
      };
      preflight = await this.cloudRemote.preflight(check);
      // Choices count only for the preflight they were made for: a
      // workflow or model policy that changed since asks again.
      changed =
        models !== undefined &&
        (models.definitionHash !== preflight.definitionHash ||
          models.policyFingerprint !== preflight.policyFingerprint);
      if (
        preflight.items.length > 0 &&
        preflight.saved !== 'current' &&
        models !== undefined &&
        !changed
      ) {
        try {
          preflight = await this.cloudRemote.saveModels({
            ...check,
            definitionHash: models.definitionHash,
            policyFingerprint: models.policyFingerprint,
            choices: models.choices,
          });
        } catch (error) {
          // The workflow or model policy changed since this preflight: ask
          // again with the new one, keeping the move held.
          if (
            !(error instanceof CloudScheduleRemoteError) ||
            error.payload?.code !== CLOUD_MODEL_UNCONFIRMED_CODE
          )
            throw error;
          changed = true;
          preflight = await this.cloudRemote.preflight(check);
        }
      }
    } catch (error) {
      return refused(error);
    }
    if (preflight.items.length > 0 && preflight.saved !== 'current')
      return {
        ok: false,
        needs: 'models',
        error: changed
          ? CLOUD_SCHEDULE_MESSAGES.modelsChanged
          : CLOUD_SCHEDULE_MESSAGES.models,
        preflight,
      };
    try {
      record = await this.cloudRemote.update({
        scheduleId,
        expectedRevision: record.revision,
        enabled: stub.localEnabled,
      });
    } catch {
      return { ok: false, error: CLOUD_SCHEDULE_MESSAGES.modelsUnreachable };
    }
    const finished: AutomationCloudScheduleStub = { ...stub };
    delete finished.enabling;
    activity.cloudSchedule = finished;
    activity.updatedAt = nextActivityUpdateTime(activity.updatedAt);
    this.cloudRecords.set(record.scheduleId, record);
    await this.persistAndNotify(file);
    return { ok: true, activity: cloneActivity(activity) };
  }

  /**
   * A move the cloud refused after storing its record: the record is
   * deleted, then the schedule is a local record again as it was.
   */
  private async undoCloudMove(
    file: AutomationsFile,
    activity: ScheduledActivity,
    stub: AutomationCloudScheduleStub,
    message: string | null,
  ): Promise<AutomationScheduleMoveResponse> {
    // The key outlives this attempt, so a retry after a lost answer replays
    // the deleted record, with the slot it fired last, instead of finding
    // it gone.
    let undoKey = stub.moveBackKey;
    if (undoKey === undefined) {
      undoKey = randomUUID();
      activity.cloudSchedule = { ...stub, moveBackKey: undoKey };
      await this.persistAndNotify(file);
    }
    let deleted: PipelineSchedule | null = null;
    try {
      if (stub.scheduleId !== undefined)
        deleted = await this.cloudRemote.delete(stub.scheduleId, undoKey);
    } catch {
      return {
        ok: false,
        error: message ?? CLOUD_SCHEDULE_MESSAGES.modelsUnreachable,
      };
    }
    const index = file.activities.indexOf(activity);
    const local = localRecordFromCloud(activity, null, stub.localEnabled, {
      restoreLocalDestination: true,
    });
    // A record whose enable was never confirmed may have fired since.
    keepCloudFiredThrough(local, deleted);
    local.nextRunAt = nextRunForEnabledActivity(local, file, new Date(), {
      preserveExistingCronNextRun: false,
    });
    if (index >= 0) file.activities[index] = local;
    if (stub.scheduleId !== undefined)
      this.cloudRecords.delete(stub.scheduleId);
    await this.persistAndNotify(file);
    return {
      ok: false,
      error:
        message ?? "This schedule's cloud record is gone. It runs here again.",
    };
  }

  /**
   * Moves a cloud schedule back to this desktop: the server record is
   * deleted first, and the stub turns into a local record from the values
   * the delete answered, in this one mutation. Until the server confirms,
   * nothing here changes, so the slot never fires in both places.
   */
  async moveScheduleToLocal(
    id: string,
    callerContext?: WorkspaceContext,
  ): Promise<AutomationMutationResponse> {
    return this.enqueueMutation(async () => {
      const file = await this.ensureFile();
      const index = file.activities.findIndex((entry) => entry.id === id);
      const activity = file.activities[index];
      if (!activity) return { ok: false, error: 'Activity not found.' };
      await assertAutomationContext(activity, callerContext);
      if (!isCloudScheduleStub(activity))
        return {
          ok: false,
          error: firesLocally(activity)
            ? CLOUD_SCHEDULE_MESSAGES.notStub
            : CLOUD_SCHEDULE_MESSAGES.unknownLocation,
        };
      const stub = activity.cloudSchedule;
      const accountId = await this.cloudRemote.accountId();
      if (accountId === null)
        return { ok: false, error: CLOUD_SCHEDULE_MESSAGES.signedOut };
      if (accountId !== stub.accountId)
        return { ok: false, error: CLOUD_SCHEDULE_MESSAGES.otherAccount };
      // The key outlives this attempt, so a retry after a lost answer
      // replays the deleted record instead of finding it gone.
      let moveBackKey = stub.moveBackKey;
      if (moveBackKey === undefined) {
        moveBackKey = randomUUID();
        activity.cloudSchedule = { ...stub, moveBackKey };
        await this.persistAndNotify(file);
      }
      let record: PipelineSchedule | null;
      try {
        record = await this.deleteCloudRecordOf(activity, moveBackKey);
      } catch (error) {
        return {
          ok: false,
          error:
            error instanceof CloudScheduleRemoteError && error.definite
              ? (error.payload?.message ?? CLOUD_SCHEDULE_MESSAGES.unreachable)
              : CLOUD_SCHEDULE_MESSAGES.unreachable,
        };
      }
      // A record deleted elsewhere comes back off; one that never reached
      // the server comes back as it was, as does one a move held off.
      const local = localRecordFromCloud(
        activity,
        record,
        stub.scheduleId === undefined ? stub.localEnabled : false,
        { restoreLocalDestination: true },
      );
      // Every record a move creates starts held off: one the move never
      // finished, or never heard back about, comes back as it was here.
      if (stub.enabling === true || stub.scheduleId === undefined)
        local.enabled = stub.localEnabled;
      keepCloudFiredThrough(local, record);
      local.updatedAt = nextActivityUpdateTime(local.updatedAt);
      local.nextRunAt = nextRunForEnabledActivity(local, file, new Date(), {
        preserveExistingCronNextRun: false,
      });
      file.activities[index] = local;
      if (stub.scheduleId !== undefined)
        this.cloudRecords.delete(stub.scheduleId);
      await this.persistAndNotify(file);
      return { ok: true, activity: cloneActivity(local) };
    });
  }

  /**
   * Changes a cloud schedule where it is stored, at the revision the server
   * holds now. The stub keeps the name for lists that show it unread.
   */
  async updateCloudSchedule(
    id: string,
    change: {
      readonly name?: string;
      readonly enabled?: boolean;
      readonly schedule?: AutomationTrigger;
      readonly ifCommand?: string | null;
      readonly inputs?: Readonly<Record<string, string>>;
    },
    callerContext?: WorkspaceContext,
  ): Promise<AutomationMutationResponse> {
    if (change.schedule !== undefined) {
      const scheduleError = validateAutomationTrigger(change.schedule);
      if (scheduleError) return { ok: false, error: scheduleError };
    }
    return this.enqueueMutation(async () => {
      const file = await this.ensureFile();
      const activity = file.activities.find((entry) => entry.id === id);
      if (!activity) return { ok: false, error: 'Activity not found.' };
      await assertAutomationContext(activity, callerContext);
      const scheduleId = activity.cloudSchedule?.scheduleId;
      if (!isCloudScheduleStub(activity) || scheduleId === undefined)
        return { ok: false, error: CLOUD_SCHEDULE_MESSAGES.notStub };
      if (
        (await this.cloudRemote.accountId()) !==
        activity.cloudSchedule.accountId
      )
        return { ok: false, error: CLOUD_SCHEDULE_MESSAGES.otherAccount };
      let record: PipelineSchedule;
      try {
        const current = await this.cloudRemote.get(scheduleId);
        if (current === null)
          return { ok: false, error: 'Activity not found.' };
        const params: Omit<PipelineScheduleUpdateParams, '_meta'> = {
          scheduleId,
          expectedRevision: current.revision,
          ...(change.name === undefined ? {} : { name: change.name.trim() }),
          ...(change.enabled === undefined ? {} : { enabled: change.enabled }),
          ...(change.schedule === undefined
            ? {}
            : {
                trigger: cloudScheduleTrigger(
                  change.schedule,
                  current.trigger.timeZone,
                ),
              }),
          ...(change.ifCommand === undefined
            ? {}
            : { runCondition: change.ifCommand?.trim() || null }),
          ...(change.inputs === undefined
            ? {}
            : { inputs: { ...change.inputs } }),
        };
        record = await this.cloudRemote.update(params);
      } catch (error) {
        return {
          ok: false,
          error:
            error instanceof CloudScheduleRemoteError && error.payload !== null
              ? error.payload.message
              : CLOUD_SCHEDULE_MESSAGES.unreachable,
        };
      }
      this.cloudRecords.set(record.scheduleId, record);
      if (activity.name !== record.name) {
        activity.name = record.name;
        activity.updatedAt = nextActivityUpdateTime(activity.updatedAt);
      }
      await this.persistAndNotify(file);
      return { ok: true, activity: cloneActivity(activity) };
    });
  }

  /**
   * CAN-5727: a saved workflow may no longer bill AI Credits (a model
   * change, say), so the schedules that run it stop waiting for credits.
   * Every save of a user pipeline calls it, whoever wrote it.
   */
  async endCreditsHoldsForPipeline(pipelineId: string): Promise<void> {
    // Kept until the write below commits, so a failed one is tried again.
    this.pendingCreditsHoldResets.add(pipelineId);
    await this.enqueueMutation(async (): Promise<void> => {
      const file = await this.ensureFile();
      let changed = false;
      for (const activity of file.activities)
        if (
          activity.action.type === 'worktree_pipeline' &&
          activity.action.pipelineId === pipelineId &&
          endCreditsHold(activity, file.recentRuns)
        )
          changed = true;
      try {
        if (changed) await this.persistAndNotify(file);
      } catch (error) {
        // Reload what was saved; the next due pass tries again.
        this.discardLiveState();
        throw error;
      }
      this.pendingCreditsHoldResets.delete(pipelineId);
    });
  }

  /** Try again the workflow saves whose credits holds haven't ended yet. */
  private async retryCreditsHoldResets(): Promise<void> {
    for (const pipelineId of Array.from(this.pendingCreditsHoldResets))
      await this.endCreditsHoldsForPipeline(pipelineId).catch(
        (error: unknown) =>
          logMainProcessError(
            "Failed to end a saved workflow's credits holds",
            error,
          ),
      );
  }

  /**
   * After a user pipeline is saved (P7): its cloud schedules take the new
   * name and the saved workflow, uploaded again as their snapshot. Best
   * effort: the save already happened, so a failure is only logged.
   */
  async syncCloudSchedulesAfterPipelineSave(
    pipelineId: string,
    name: string,
  ): Promise<void> {
    const file = await this.ensureFile();
    const stubs = file.activities.filter(
      (activity) =>
        isCloudScheduleStub(activity) &&
        activity.cloudSchedule.scheduleId !== undefined &&
        activity.action.type === 'worktree_pipeline' &&
        (activity.action.pipelineSource === 'user' ||
          activity.action.pipelineSource === undefined) &&
        activity.action.pipelineId === pipelineId,
    );
    if (stubs.length === 0) return;
    const stored = pipelineStore.getStoredPipelineBySource('user', pipelineId);
    if (!stored.success || !stored.data) return;
    const document = stored.data.rawContent;
    if (document === undefined) return;
    for (const stub of stubs) {
      const scheduleId = stub.cloudSchedule?.scheduleId;
      if (scheduleId === undefined || stub.action.type !== 'worktree_pipeline')
        continue;
      try {
        const current = await this.cloudRemote.get(scheduleId);
        if (current === null || current.workflow.kind !== 'snapshot') continue;
        const workflow = cloudScheduleWorkflow(stub.action, () => document);
        if ('refusal' in workflow) continue;
        const record = await this.cloudRemote.update({
          scheduleId,
          expectedRevision: current.revision,
          ...(name.trim() === '' ? {} : { name: name.trim() }),
          ...(workflow.kind === 'snapshot' &&
          workflow.contentHash !== current.workflow.contentHash
            ? { workflow }
            : {}),
        });
        this.cloudRecords.set(record.scheduleId, record);
      } catch (error) {
        logMainProcessError('Failed to update a cloud schedule after a save', {
          operation: 'sync-cloud-schedule',
          kind:
            error instanceof CloudScheduleRemoteError
              ? (error.payload?.kind ?? 'unreachable')
              : 'internal',
        });
      }
    }
    await this.republish();
  }

  /**
   * What an update of a moved schedule changes in its server record: its
   * name, on/off, time, If command and the inputs its workflow runs with.
   * Null for a record that fires here or a move still finishing (which
   * `update` refuses as before).
   */
  private async cloudScheduleEditOf(
    request: AutomationUpdateRequest,
    trusted: AutomationTrustedUpdate,
  ): Promise<
    | null
    | ({ readonly activity: ScheduledActivity } & (
        | {
            readonly change: Parameters<
              AutomationsService['updateCloudSchedule']
            >[1];
          }
        | { readonly refusal: string }
      ))
  > {
    const file = await this.ensureFile();
    const stub = file.activities.find((entry) => entry.id === request.id);
    if (
      stub === undefined ||
      !isCloudScheduleStub(stub) ||
      stub.cloudSchedule.scheduleId === undefined ||
      stub.cloudSchedule.enabling === true
    )
      return null;
    const activity = cloneActivity(stub);
    const { action } = request;
    const moved =
      action !== undefined &&
      (action.type !== 'worktree_pipeline' ||
        stub.action.type !== 'worktree_pipeline' ||
        action.pipelineId !== stub.action.pipelineId ||
        (action.pipelineSource ?? 'user') !==
          (stub.action.pipelineSource ?? 'user'));
    // A cloud record has no agent provenance yet, so an agent's edit would
    // lose who made it: refused until it can carry it. That includes any
    // other edit an agent tool makes, such as the workflow assistant's in a
    // turn the person started, which records no agent author. Turning a
    // schedule off stays allowed, as it always was for agents.
    const pauseOnly =
      request.enabled === false &&
      Object.entries(request).every(
        ([key, value]) =>
          key === 'id' || key === 'enabled' || value === undefined,
      );
    if (
      trusted.agentAuthor ||
      (trusted.provenance?.via === 'agent_tool' && !pauseOnly)
    )
      return { activity, refusal: CLOUD_SCHEDULE_MESSAGES.agentEdit };
    // Where it runs changes only by moving it: a destination other than the
    // one shown (the server's, or this computer's before it read it) would
    // otherwise be dropped silently.
    if (action?.type === 'worktree_pipeline') {
      const requested = cloudScheduleDestination(action);
      const shown = [
        cachedCloudRecord(stub)?.destination,
        stub.action.type === 'worktree_pipeline'
          ? cloudScheduleDestination(stub.action)
          : undefined,
      ];
      if (
        !shown.some(
          (destination) =>
            destination !== undefined &&
            isDeepStrictEqual(destination, requested),
        )
      )
        return {
          activity,
          refusal: CLOUD_SCHEDULE_MESSAGES.destinationChange,
        };
    }
    if (
      moved ||
      trusted.regeneratesOwnedPipeline !== undefined ||
      request.installedFrom !== undefined ||
      // A form that clears what the schedule doesn't have changes nothing.
      (request.dependencies !== undefined &&
        !(request.dependencies === null && stub.dependencies === undefined)) ||
      (request.targetRequirement !== undefined &&
        !(
          request.targetRequirement === null &&
          stub.targetRequirement === undefined
        ))
    )
      return { activity, refusal: CLOUD_SCHEDULE_MESSAGES.stub };
    return {
      activity,
      change: {
        ...(request.name === undefined ? {} : { name: request.name }),
        ...(request.enabled === undefined ? {} : { enabled: request.enabled }),
        ...(request.schedule === undefined
          ? {}
          : { schedule: request.schedule }),
        ...(request.ifCommand === undefined
          ? {}
          : { ifCommand: request.ifCommand === '' ? null : request.ifCommand }),
        ...(action?.type === 'worktree_pipeline'
          ? { inputs: { ...(action.inputs ?? {}) } }
          : {}),
      },
    };
  }

  /** Why `activity` can't move to the cloud, or null. */
  private cloudMoveRefusal(
    file: AutomationsFile,
    activity: ScheduledActivity,
  ): string | null {
    if (activity.action.type !== 'worktree_pipeline')
      return CLOUD_SCHEDULE_MESSAGES.notPipeline;
    if (activity.sharedPipelineReview) return CLOUD_SCHEDULE_MESSAGES.review;
    // CAN-9550: the cloud's record can't hold it.
    if (isReviewHeld(activity)) return REVIEW_HOLD_MOVE_MESSAGE;
    if (isActivityRunning(file, activity.id))
      return CLOUD_SCHEDULE_MESSAGES.running;
    if (activity.installedFrom?.capabilityPackage)
      return CLOUD_SCHEDULE_MESSAGES.installed;
    if (
      ownsOrchestratorPromptPipeline(activity) ||
      targetsAgentHiddenPipeline(activity)
    )
      return CLOUD_SCHEDULE_MESSAGES.orchestrator;
    const pipelineId = scheduledUserPipelineId(activity);
    if (
      activity.agentAuthor !== undefined ||
      activity.agentScheduledSend !== undefined ||
      (pipelineId !== undefined &&
        userPipelineMetadata(pipelineId).agentAuthor !== undefined)
    )
      return CLOUD_SCHEDULE_MESSAGES.agent;
    return null;
  }

  /**
   * Creates the server record of a move, or takes over the one an earlier
   * move of the same record left (its answer was lost), with these values.
   */
  private async createOrAdoptCloudRecord(
    sourceRecordId: string,
    sourcePipelineId: string,
    values: Omit<
      Parameters<CloudScheduleRemote['create']>[0],
      'sourceRecordId' | 'sourcePipelineId' | 'runCondition'
    > & { readonly runCondition: string | null },
  ): Promise<PipelineSchedule> {
    const { runCondition, firedThrough, ...rest } = values;
    try {
      return await this.cloudRemote.create({
        ...rest,
        ...(runCondition === null ? {} : { runCondition }),
        ...(firedThrough === undefined ? {} : { firedThrough }),
        sourceRecordId,
        sourcePipelineId,
      });
    } catch (error) {
      const taken =
        error instanceof CloudScheduleRemoteError &&
        error.payload?.code === 'core.pipeline.schedule.sourceRecordTaken' &&
        isRecord(error.payload.details) &&
        typeof error.payload.details.scheduleId === 'string'
          ? error.payload.details.scheduleId
          : undefined;
      if (taken === undefined) throw error;
      const current = await this.cloudRemote.get(taken);
      if (current === null) throw error;
      return this.cloudRemote.update({
        scheduleId: taken,
        expectedRevision: current.revision,
        ...rest,
        runCondition,
      });
    }
  }

  /**
   * Deletes the server record a stub stands for, finding a pending stub's
   * by its record id; answers it as it was, or null when there is none.
   */
  private async deleteCloudRecordOf(
    activity: ScheduledActivity,
    idempotencyKey: string,
  ): Promise<PipelineSchedule | null> {
    const scheduleId =
      activity.cloudSchedule?.scheduleId ??
      (await this.cloudRemote.findBySourceRecord(activity.id))?.scheduleId;
    return scheduleId === undefined
      ? null
      : this.cloudRemote.delete(scheduleId, idempotencyKey);
  }

  /**
   * Before a record that doesn't fire here is deleted: a stub's server
   * record goes first. Answers why the delete can't go ahead, or null.
   */
  private async deleteCloudRecord(
    activity: ScheduledActivity,
  ): Promise<string | null> {
    if (firesLocally(activity)) return null;
    if (!isCloudScheduleStub(activity))
      return CLOUD_SCHEDULE_MESSAGES.unknownLocation;
    const accountId = await this.cloudRemote.accountId();
    if (accountId === null) return CLOUD_SCHEDULE_MESSAGES.signedOut;
    if (accountId !== activity.cloudSchedule.accountId)
      return CLOUD_SCHEDULE_MESSAGES.otherAccount;
    try {
      await this.deleteCloudRecordOf(activity, randomUUID());
    } catch {
      return CLOUD_SCHEDULE_MESSAGES.unreachable;
    }
    const scheduleId = activity.cloudSchedule.scheduleId;
    if (scheduleId !== undefined) this.cloudRecords.delete(scheduleId);
    return null;
  }

  /**
   * CAN-9022: the tab beside the Orchestrator's Primary a run of this
   * automation posts to, or null when it keeps today's target. With
   * `pipelineId`, only for a step of the automation's own workflow.
   */
  async primaryTabFor(
    activityId: string,
    pipelineId?: string,
  ): Promise<AutomationPrimaryTab | null> {
    const file = await this.ensureFile();
    return resolveAutomationPrimaryTab(file.activities, activityId, pipelineId);
  }

  /** CAN-9022: remembers the tab a run created, for the next runs. */
  async rememberPrimaryTab(activityId: string, chatId: string): Promise<void> {
    await this.enqueueMutation(async () => {
      const file = await this.ensureFile();
      const activity = file.activities.find((entry) => entry.id === activityId);
      if (!activity || activity.primaryTabChatId === chatId) return;
      activity.primaryTabChatId = chatId;
      activity.updatedAt = nextActivityUpdateTime(activity.updatedAt);
      await this.persistAndNotify(file);
    });
  }

  private enqueueMutation<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.writeQueue.then(fn, fn);
    this.writeQueue = next.catch((error) => {
      // eslint-disable-next-line no-console
      console.error('Automations mutation failed:', error);
    });
    return next;
  }
}

/** A project, task and optional chat a workflow's step sends to. */
interface WorkflowDestination {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId?: string;
  /** A task a new worktree is built from, not one sent to. */
  readonly base?: true;
}

/**
 * A step value as a run resolves it, with the saved inputs substituted as
 * the run's interpolation does; a value still reading anything else is
 * unknown here.
 */
function resolvedStepValue(
  value: unknown,
  inputs: RunInputs,
): string | undefined {
  if (typeof value !== 'string' || value === '') return undefined;
  // Trimmed, and blank is none, as the send step reads it.
  const resolved = interpolateKnownInputs(
    value,
    inputs.values,
    inputs.absent,
  ).trim();
  return resolved === '' || resolved.includes('${{') ? undefined : resolved;
}

/**
 * The default values a definition's `event` trigger declares for its
 * inputs, as a run applies them before the schedule's own. A stored
 * document isn't normalized, so a default that isn't a scalar is skipped.
 */
function triggerInputDefaults(
  pipeline: unknown,
  event: ReturnType<typeof scheduleRunEvent>,
): Record<string, string> {
  const defaults: Record<string, string> = {};
  if (event === 'unsupported' || !isRecord(pipeline) || !isRecord(pipeline.on))
    return defaults;
  const trigger = pipeline.on[event];
  if (!isRecord(trigger) || !isRecord(trigger.inputs)) return defaults;
  for (const [name, definition] of Object.entries(trigger.inputs)) {
    if (!isRecord(definition)) continue;
    const value = definition.default;
    if (typeof value === 'string') defaults[name] = value;
    else if (typeof value === 'number' || typeof value === 'boolean')
      defaults[name] = String(value);
  }
  return defaults;
}

/** An env layer's literal string values; an expression isn't known here. */
function literalEnv(value: unknown): Record<string, string> {
  const env: Record<string, string> = {};
  if (!isRecord(value)) return env;
  for (const [name, entry] of Object.entries(value)) {
    if (typeof entry === 'string' && !entry.includes('${{')) env[name] = entry;
  }
  return env;
}

const ENV_EXPRESSION =
  /\$\{\{\s*env(?:\.([A-Za-z_][A-Za-z0-9_]*)|\[\s*['"]([^'"]+)['"]\s*\])\s*\}\}/g;

/** `value` with each `${{ env.X }}` a known literal env value names filled in. */
function withLiteralEnv(
  value: unknown,
  env: Readonly<Record<string, string>>,
): unknown {
  if (typeof value !== 'string') return value;
  return value.replace(
    ENV_EXPRESSION,
    (match: string, dotted?: string, bracketed?: string) => {
      const name = dotted ?? bracketed;
      return name !== undefined &&
        Object.prototype.hasOwnProperty.call(env, name)
        ? (env[name] ?? match)
        : match;
    },
  );
}

/** The destination a project (or a Bot's), task and chat name, if any. */
function destinationOf(
  projectId: string | undefined,
  botId: string | undefined,
  taskId: string | undefined,
  chatId: string | undefined,
): WorkflowDestination | undefined {
  // A Bot message names its Bot, whose project it runs in.
  const project =
    projectId ||
    (botId !== undefined && isBotId(botId)
      ? projectIdForBotId(botId)
      : undefined);
  if (!project || !taskId) return undefined;
  return {
    projectId: project,
    worktreeId: taskId,
    ...(chatId ? { chatId } : {}),
  };
}

/**
 * The destinations a stored workflow's steps name in their `with` values.
 * A stored document isn't normalized, so any part that isn't well formed
 * is skipped.
 */
function stepDestinations(
  pipeline: unknown,
  inputs: RunInputs,
): WorkflowDestination[] {
  const found: WorkflowDestination[] = [];
  if (!isRecord(pipeline) || !isRecord(pipeline.jobs)) return found;
  for (const job of Object.values(pipeline.jobs)) {
    if (!isRecord(job) || !Array.isArray(job.steps)) continue;
    const steps: readonly unknown[] = job.steps;
    for (const step of steps) {
      if (!isRecord(step) || !isRecord(step.with)) continue;
      const values = step.with;
      // Env values a step's `with` reads: the job's over the workflow's.
      // A step's own env applies only after, as the executor layers them.
      const env = {
        ...literalEnv(pipeline.env),
        ...literalEnv(job.env),
      };
      const read = (value: unknown): string | undefined =>
        resolvedStepValue(withLiteralEnv(value, env), inputs);
      // `workspace_id` is the run's alias for `project_id`.
      const project = read(values.project_id) ?? read(values.workspace_id);
      const destination = destinationOf(
        project,
        read(values.bot_id),
        read(values.task_id),
        read(values.chat_id),
      );
      if (destination !== undefined) found.push(destination);
      // A new worktree built from a task's checkout needs that task.
      if (step.uses === 'builtin/create-worktree') {
        const base = destinationOf(
          project,
          read(values.bot_id),
          read(values.base_task_id) ?? read(values.base_worktree_id),
          undefined,
        );
        if (base !== undefined) found.push({ ...base, base: true });
      }
    }
  }
  return found;
}

/**
 * The inputs a run of `pipeline` starts with: its run trigger's declared
 * defaults, then the schedule's saved values over them.
 */
function pipelineRunInputs(
  pipeline: Pipeline,
  inputs: Readonly<Record<string, string>>,
): RunInputs {
  const event = scheduleRunEvent(getTriggerTypes(pipeline.on));
  // Resolved by type as the run resolves them, so a JSON input's
  // properties read through; inputs the run would refuse are read raw.
  if (event !== 'unsupported') {
    try {
      const declared = normalizePipelineInputs(
        getTriggerInputDefs(pipeline.on, event),
      );
      const values = resolvePipelineInputs(declared, { ...inputs });
      // A declared input left without a value reads as empty, as a run
      // renders it.
      const absent = Object.keys(declared ?? {}).filter(
        (name) => !Object.prototype.hasOwnProperty.call(values, name),
      );
      return { values, absent };
    } catch {
      // Fall through to the raw values.
    }
  }
  return {
    values: { ...triggerInputDefaults(pipeline, event), ...inputs },
    absent: [],
  };
}

/** A run's resolved inputs, and the declared ones it leaves without a value. */
interface RunInputs {
  readonly values: Record<string, PipelineInputValue>;
  readonly absent: readonly string[];
}

/** A resolved input's text, when it is text. */
function inputText(value: PipelineInputValue | undefined): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/**
 * The first child workflow, down the calls in `called` from a run of
 * `pipelineId` that has no origin, whose author a chat `matches` accepts. A
 * child run takes its parent's origin, or else its own stored author, so
 * each call path stops at its first author.
 */
function calledWorkflowAuthoredBy(
  called: Iterable<string>,
  pipelineId: string,
  readWorkflowMetadata: ReturnType<typeof userPipelineLocalMetadataSnapshot>,
  matches: (chat: PipelineAgentChatAddress | undefined) => boolean,
): string | undefined {
  const seen = new Set([pipelineId]);
  const queue = [...called];
  for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
    if (seen.has(id)) continue;
    seen.add(id);
    const author = readWorkflowMetadata(id).agentAuthor;
    if (author === undefined) queue.push(...calledUserPipelineIds(id));
    else if (matches(author.chat)) return id;
  }
  return undefined;
}
/**
 * The agent chat a scheduled message was sent from, from its saved sender:
 * the project or Bot chat, or the agent chat behind a pipeline's send.
 */
function scheduledSendSenderChat(
  activity: ScheduledActivity,
): PipelineAgentChatAddress | undefined {
  const provenance = activity.agentScheduledSend?.provenance;
  if (provenance === undefined) return undefined;
  const { sender } = provenance;
  if (sender.kind === 'project')
    return {
      projectId: sender.projectId,
      worktreeId: sender.taskId,
      chatId: sender.chatId,
    };
  if (sender.kind === 'bot')
    return isBotId(sender.botId)
      ? {
          projectId: projectIdForBotId(sender.botId),
          worktreeId: sender.taskId,
          chatId: sender.chatId,
        }
      : undefined;
  return 'agentOrigin' in provenance ? provenance.agentOrigin : undefined;
}

/** The user pipeline whose schedule guard a write of `action` takes. */
function scheduleGuardPipelineId(action: unknown): string | undefined {
  if (
    !isRecord(action) ||
    action.type !== 'worktree_pipeline' ||
    typeof action.pipelineId !== 'string'
  )
    return undefined;
  const source = action.pipelineSource;
  return source === undefined || source === 'user'
    ? action.pipelineId
    : undefined;
}

/** Runs `fn` holding each named guard, taken in one order to avoid cycles. */
function withScheduleGuards<T>(
  pipelineIds: readonly (string | undefined)[],
  fn: () => Promise<T>,
): Promise<T> {
  const ids = [
    ...new Set(pipelineIds.filter((id): id is string => id !== undefined)),
  ].sort();
  return ids.reduceRight<() => Promise<T>>(
    (inner, id) => () => withPipelineScheduleGuard(id, inner),
    fn,
  )();
}

export function getAutomationRunArchive(): typeof automationArchive {
  return automationArchive;
}

let singleton: AutomationsService | null = null;

export function getAutomationsService(): AutomationsService {
  singleton ??= new AutomationsService();
  return singleton;
}
