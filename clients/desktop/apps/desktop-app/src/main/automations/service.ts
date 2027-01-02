import { assertSchedulePress } from '../lib/window-press';
import { withBotModeRunFacts } from './bot-mode-run-facts';
import {
  dropStaleMemoryHold,
  memoryHoldIsCurrent,
  recordMemoryHold,
} from '@canopy/desktop-shared/lib/automation-memory-hold';
import {
  dropStaleWorkflowLimitWait,
  recordWorkflowLimitWait,
} from '@canopy/desktop-shared/lib/automation-workflow-limit-wait';
import {
  isMemoryHoldActive,
  MEMORY_RELEASE_STAGGER_MS,
  subscribeMemoryHold,
} from '../lib/memory-hold';
import type {
  ArchiveScheduleImpact,
  ArchiveScheduleTakeover,
  ArchiveScheduleTarget,
} from '@canopy/protocol/automations';
import {
  unionStoredBotModeOrigins,
  type StoredBotModeOrigins,
} from '@canopy/protocol/bots/bot-mode-origins';
import { SHARED_ARTIFACT_PUBLISH_REQUEST_SUPERSEDED } from '@canopy/protocol/shared-artifacts';
import { workflowWebhookDefinitionRevision } from '@canopy/core-runtime/node/pipeline/workflow-webhooks';
import { workflowAuthorForAgentChat } from '../lib/workflow-provenance-author';
import {
  workflowProvenanceLogReader,
  pipelineDefinitionChecksum,
} from '@canopy/core-runtime/node/pipeline';
import { madeFromPairedDevice } from '@canopy/core-runtime/node/automation/paired-schedule';
import {
  isPairedRunRefusal,
  pairedAppRunRefusal,
} from './paired-schedule-limit';
import {
  createdFromPairedDevice,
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
import {
  resolveBotEffectTarget,
  runNonBotEffect,
} from '../bots/bot-effect-admission';
import { isBotsExperimentEnabled } from '../bots/gate';
import {
  BOT_SCHEDULE_LIMIT,
  BOT_SCHEDULE_LIMIT_ERROR,
} from './schedule-mutation-policy';
import {
  automationRunAwaitsWorkflow,
  automationRunHoldsActivity,
  ifCommandKeyUsedMessage,
  isIdempotencyScopeMatch,
  truncateIfCommandOutput,
} from '@canopy/protocol/automations';
import { nativeAutomationTarget } from '@canopy/desktop-shared/lib/workflow-target';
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
import {
  readDaemonBusyChats,
  type ChatWorkTarget,
} from '../canopy-runtime/daemon-chat-work';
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
import {
  nextFailureStreakStart,
  unconfirmedSendAfter,
} from '@canopy/core-runtime/node/automation/settlement';
import { isUuid } from '@canopy/protocol/uuid';
import { ownedPipelineToChatAction } from '@canopy/desktop-shared/lib/chat-automation-conversion';
import { isCoworkWorkspace } from '../lib/workspace-registry';
import { getSharedPipelineForExecutionContext } from '../pipelines/canopy-server-client';
import {
  assertStoredPipelineContext,
  readStoredPipelineContext,
} from '../pipelines/pipeline-install-context';
import {
  readChatTabsFile,
  withMainHostedChatReads,
} from '../lib/chat-tabs-reader';
import { worktreeHasMainHostedTurn } from '../canopy-runtime/daemon-chat-provider-event-route';
import { isChatCountedEmpty } from '../canopy-runtime/daemon-chat-tab-fields';
import { readSessionChatScope } from '../services/session-chat-scope-reads';
import { DiscoveryError } from '../project-discovery/errors';
import {
  createPipelineExecutionId,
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
  agentPolicyAction,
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
  type ApprovalMode,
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
  savedPipelineTargetMeaning,
  PIPELINE_TARGET_NEW_WORKTREE_COWORK_ERROR,
  PIPELINE_TARGET_OWNER_MISMATCH_ERROR,
  PIPELINE_TARGET_PROJECT_ROOT_REQUIRED_ERROR,
  PIPELINE_TARGET_REQUIREMENT_GLOBAL_ERROR,
  PIPELINE_TARGET_TASK_MISSING_ERROR,
  type PipelineAutomationAction,
  type ProjectAutomationPipelineTarget,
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
  PairedScheduleRefusal,
  ScheduledWorkflowRefusal,
  scheduleTriggerStopMessage,
} from './scheduled-workflow-refusal';
import {
  readApprovedStoredUserPipeline,
  scheduleApprovalFacts,
  storedUserPipeline,
} from '../pipelines/pipeline-person-approval';
import {
  grantsAuthority,
  nativeGrantContentHash,
} from './chat-automation-native-grant';
import { pipelineMayChooseNewChatPlugins } from '@canopy/desktop-shared/lib/agent-pipeline-policy';
import { withPipelineScheduleGuard } from '../pipelines/pipeline-schedule-guard';
import { agentDispatchTargetRefusal } from './agent-dispatch-target';
import { executorInputDefs } from './schedule-save-check';
import { getPersistedClaudeChatInterfaceMode } from '../lib/claude-tui-chats';
import {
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
import { decideIfCommandGate } from '@canopy/core-runtime/node/automation/if-command';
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
  dropEndedRollbackHolds,
  guardScheduleStart,
  isHeldByUnfinishedUndo,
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
import { SCHEDULE_UNDO_UNFINISHED_MESSAGE } from '@canopy/core-runtime/node/automation/rollback-holds';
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
  agentRunBotRecord,
  scheduleRunBotRecord,
  staysNativeAutomationSend,
  type AgentRunNow,
} from './automation-send';
import { changesChatSettings, settingsToSave } from './schedule-chat-settings';
import { sendAgentScheduleInCoreDaemon } from './agent-schedule-send';
import { sendAutomationInCoreDaemon } from './automation-chat-send';
import {
  isNewChatRemoved,
  isRefusedFirstMessage,
  startAutomationChatInCoreDaemon,
} from './automation-new-chat-send';
import { endInterruptedSends, interruptedSends } from './interrupted-sends';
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
  inheritedPluginsUnderSendAs,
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
  readExistingTabDispatch,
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
import { retiredChatScopeReason } from '../lib/retired-chat-scope-guard';
import { readAllSidebarItems } from '../lib/sidebar-items';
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
import { appActionRuntime } from '../pipelines/action-resolver';
import { startPipelineExecutionFromMain } from '../pipelines/pipeline-handlers';
import {
  hasFreeExecutionSlot,
  notifyExecutionSlotFreed,
  subscribeToActiveCountChange,
  tryHoldExecutionSlot,
} from '../pipelines/pipeline-execution-registry';
import { onPerformanceLimitsChange } from '../lib/performance-limits';
import { getResourceMonitorService } from '../resource-monitor';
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
  PipelineTurnOrigin,
} from '@canopy/execution-engine/types/pipeline';
import { strictestOrigin } from '../pipelines/browser-step-remote-runs';
import { workflowBrowserUse } from '../pipelines/pipeline-browser-step-approval';
import { readPreferencesFile } from '../lib/preferences-store';
import {
  failedChatSend,
  lastChatSendRunResult,
  rememberPausedSend,
} from './pipeline-run-chat-sends';
import {
  advanceOccurrence,
  computeNextAfterScheduledWindow,
  hasRunForOccurrence,
  holdingRunBlocks,
  isUnattendedScheduledRun,
  missedOccurrenceRuns,
  nextRunForEnabledActivity,
  sharedReviewPass,
  triggerForScheduledOccurrence,
  workflowRunOutcome,
  type WorkflowRunOutcome,
} from '@canopy/core-runtime/node/automation/occurrences';
import {
  ACTIVITY_ALREADY_RUNNING_MESSAGE,
  ACTIVITY_RUNNING_DELETE_MESSAGE,
  endCreditsHold,
  locationRefusal,
  nextActivityUpdateTime,
  SHARED_PIPELINE_REVIEW_MESSAGE,
  WORKFLOW_SCHEDULE_CHAT_MISSING_MESSAGE,
  WORKFLOW_SCHEDULE_PROJECT_MISSING_MESSAGE,
} from '@canopy/core-runtime/node/automation/manage-policy';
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
  relatedScheduleHoldScope,
  releaseOwnedPipeline,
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
import { runsSchedulesOwnMessage } from './schedule-own-workflow';
import {
  carryPersonAuthor,
  carryPersonSave,
  isPersonSavedSchedule,
  isSchedulePersonAuthor,
  notePersonCreated,
  notePersonCreatedSave,
  notePersonSave,
  notePersonUpdated,
  personsWorkflowHash,
} from './schedule-person-author';
import { FAIL_CLOSED_APPROVAL_MODE } from '@canopy/protocol/approval-policy';
import {
  botsThatMade,
  editorKeepingBots,
  isScheduleLimitedToAsk,
  LIMITED_BOT_SCHEDULE_MODE,
  limitedToAsk,
  noteScheduleContinuesRun,
} from './bot-schedule-access';
import {
  type ScheduledWorkflow,
  isPersonsSchedule,
  startProof,
  startsForPerson,
} from './schedule-maker';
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
} from '@canopy/core-runtime/node/bots/share/review-hold';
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
import { isSourcelessProjectSchedule } from './schedule-save-check';
import { interpolateKnownInputs } from '@canopy/execution-engine/node/pipelines/executor/expression-evaluator';
import { scriptsTakeSuppliedText } from '@canopy/execution-engine/node/pipelines/script-inputs';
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

const SCHEDULE_PAIRED_INPUT_MESSAGE =
  "This schedule was made from a paired device, and its inputs can't be used in the workflow's scripts. Make the schedule again on this computer.";

const SCHEDULE_REMOVED_MESSAGE =
  "This schedule was deleted, so its workflow didn't start.";

interface AutomationsFile {
  version: 1;
  updatedAt: string;
  activities: ScheduledActivity[];
  recentRuns: ScheduledActivityRun[];
  removedScheduleHistory?: RemovedScheduleHistory[];
  pendingGrantRevocations?: PendingGrantRevocation[];
}

export interface CommittedScheduleProvenance {
  readonly schedules: readonly {
    readonly scheduleId: string;
    readonly pipelineId?: string;
    readonly log: WorkflowProvenanceLog;
  }[];
  readonly removed: readonly RemovedScheduleHistory[];
}

async function archiveScheduleTakeover(
  pipelineId: string | undefined,
  executionContext: string,
): Promise<ArchiveScheduleTakeover | undefined> {
  if (pipelineId === undefined) return undefined;
  try {
    await assertStoredPipelineContext(pipelineId, undefined, executionContext);
    await assertStoredPipelineContext(pipelineId);
  } catch {
    return undefined;
  }
  const stored = pipelineStore.getStoredPipelineBySource('user', pipelineId);
  const content = stored.success ? stored.data?.content : undefined;
  if (content === undefined || pipelineMayChooseNewChatPlugins(content))
    return undefined;
  const facts = await scheduleApprovalFacts(pipelineId);
  if (
    facts === undefined ||
    facts.contentDigest !== nativeGrantContentHash(content)
  )
    return undefined;
  const metadata = userPipelineMetadata(pipelineId);
  return {
    pipelineId,
    revision: facts.revision,
    contentDigest: facts.contentDigest,
    packageDigest: facts.packageDigest,
    ...(metadata.agentAuthor !== undefined &&
      grantsAuthority(metadata.nativeGrant) && { agentGranted: true }),
  };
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

export const ARTIFACT_REPUBLISH_BINDER_ONLY =
  'Keeping an artifact updated can only be set up in the workflow editor or by an agent.';

const GRANT_REVOCATION_RETRY_MS = 60_000;
const MEMORY_RELEASE_POLL_MS = 100;

function delayUnref(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms).unref?.();
  });
}
const SESSION_CHAT_UNAVAILABLE_MESSAGE =
  'That chat is no longer available. Edit this workflow and pick another destination.';
const SESSION_CHAT_ARCHIVED_MESSAGE =
  'That chat is archived and cannot receive workflow messages. Edit this workflow and pick another destination.';

export const UNCONVERTED_CHAT_AUTOMATION_MESSAGE =
  'This schedule has to move to a workflow before it can run. Restart the app to move it, then run it again.';

const BUSY_USAGE_RESUME_RETRY_MS = 5 * 60_000;

class UsageResumeTargetBusyError extends Error {
  constructor(
    readonly binding: UsageResumeAction['usageResumeInterruption'],
    manual: boolean,
    reason: string | undefined,
  ) {
    super(
      [
        reason ?? 'The chat was busy, so nothing was sent.',
        ...(manual ? [] : ['The resume will try again.']),
      ].join(' '),
    );
    this.name = 'UsageResumeTargetBusyError';
  }
}

class UsageResumeRefusedError extends Error {
  constructor(readonly refusal: UsageResumeRefusal) {
    super(USAGE_RESUME_REFUSAL_MESSAGES[refusal]);
    this.name = 'UsageResumeRefusedError';
  }
}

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
  checkoutStartCommits: ReadonlyMap<string, string>;
  id: string;
  createdAt: string;
  workspaceType: 'single-repo' | 'multi-repo';
}

interface IfCommandAbortController {
  readonly signal: AbortSignal;
  abort(): void;
}

const WORK_ENTRY_TITLE_MAX = 200;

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
  watchStoreChanges?: (
    onRevision: (revision: string | null) => void,
  ) => () => void;
}

export class UnconfirmedAutomationCommit extends CanopyOperationError {}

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
const HELD_STORE_REVISION_LIMIT = 64;
const MAX_DISABLED_REASON_LENGTH = 500;
export const BOT_PAUSED_SCHEDULE_REASON = 'Paused with its Bot';
const WORKTREE_GIT_READY_TIMEOUT_MS = 10 * 60 * 1000;
const READY_WORKTREE_CHAT_READ_MS = 5_000;
const SETTLED_CHAT_STATUSES: ReadonlySet<string> = new Set([
  'idle',
  'completed',
  'failed',
  'cancelled',
  'interrupted',
]);

export interface ScheduledMessageChatIdentity {
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly chatId: string;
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

function scheduleInputsOf(
  action: AutomationAction,
): Record<string, string> | undefined {
  return action.type === 'worktree_pipeline'
    ? (action.inputs ?? {})
    : undefined;
}

export interface AutomationTrustedWrite {
  onScheduleCommitted?: (activity: ScheduledActivity) => void;
  provenance?: WorkflowProvenanceAuthor | null;
  agentAuthor?: PipelineAgentAuthor | null;
  owner?: string;
  restoresImpliedTargetRequirement?: true;
  personEditor?: true;
  artifactBinder?: true;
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

export interface AutomationTrustedUpdate extends AutomationTrustedWrite {
  regeneratesOwnedPipeline?: () => Promise<OwnedPipelineReplacement>;
  releasesOwnedPipeline?: OwnedPipelineRelease;
  sharedBotUpdate?: true;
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

export interface AutomationTrustedCreate extends AutomationTrustedWrite {
  agentScheduledSend?: AgentScheduledSend;
  sharedBotImport?: {
    importKey: string;
    sharedRoutineId: string;
    turnOn?: true;
    hold?: typeof BOT_TEMPLATE_REVIEW_HOLD;
  };
  authorize?: () => Promise<boolean>;
  createdByAccountId?: string;
  createdByDeviceId?: string;
  usageResumeArmedBySetting?: true;
}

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

async function findProjectPipelineInfo(
  action: Extract<AutomationAction, { type: 'worktree_pipeline' }>,
  cwd: string,
): Promise<
  Awaited<ReturnType<typeof discoverProjectPipelines>>[number] | undefined
> {
  const pipelines = await discoverProjectPipelines(cwd);
  return pipelines.find((pipeline) => namesProjectPipeline(action, pipeline));
}

type WorktreeProject = Exclude<SidebarItem, { type: 'cowork' }>;

function supportsWorktrees(
  workspace: SidebarItem,
): workspace is WorktreeProject {
  return workspace.type !== 'cowork';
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
  slotId?: string;
  agentOrigin?: PipelineAgentChatAddress;
  botModeOrigins?: StoredBotModeOrigins;
  agentScheduled?: true;
  turnOrigin?: PipelineTurnOrigin;
  startedByAgent?: true;
  sendsPersonsMessage?: (pipeline: Pipeline) => boolean;
  personTakeover?: SchedulePersonTakeover & {
    scheduleId: string;
    scheduleAction: AutomationAction;
    botModeOrigins?: StoredBotModeOrigins;
  };
  webhook?: {
    readonly executionId: string;
    readonly definitionRevision: string;
  };
}

type AutomationRunSource = {
  readonly id: string | undefined;
} & Pick<ScheduledActivity, 'action' | 'targetRequirement'>;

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

const AGENT_SCHEDULE_AUTHOR_UNRECORDED =
  "Couldn't save the schedule because its workflow's authorship couldn't be recorded. Try again.";

function automationRunIdentity(
  activity: ScheduledActivity,
  schedules: readonly ScheduledActivity[],
  ifCommandOutput?: string,
  background = false,
  agentRunNow?: AgentRunNow,
): AutomationRunIdentity {
  const agentAuthor = scheduleRunAgentAuthor(activity);
  const personTakeover = schedulePersonTakeover(activity);
  const record = scheduleRunBotRecord(activity, agentRunNow);
  const personsRun =
    agentAuthor === undefined && record.botModeOrigins?.length === 0;
  const botModeOrigins = personsRun ? undefined : record.botModeOrigins;
  return {
    ...(personsRun && {
      sendsPersonsMessage: (pipeline: Pipeline): boolean =>
        runsSchedulesOwnMessage(activity, pipeline, schedules),
    }),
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
    ...(agentRunNow && { startedByAgent: true as const }),
    turnOrigin: strictestOrigin(
      activity.agentAuthor
        ? (activity.agentAuthor.turnOrigin ?? 'unknown')
        : 'local',
      agentRunNow ? (agentRunNow.turnOrigin ?? 'unknown') : 'local',
    ),
    ...(personTakeover
      ? {
          personTakeover: {
            ...personTakeover,
            scheduleId: activity.id,
            scheduleAction: structuredClone(activity.action),
            botModeOrigins: agentRunBotRecord(personTakeover.agent, agentRunNow)
              .botModeOrigins,
          },
        }
      : {}),
  };
}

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

function boundActionKey(action: AutomationAction): string {
  return stableStringify(automationActionWithCurrentWorktreeReferences(action));
}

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

const CLOUD_RECORDS_MAX_AGE_MS = 60_000;

function cloneStoredActivity(activity: ScheduledActivity): ScheduledActivity {
  return JSON.parse(JSON.stringify(activity)) as ScheduledActivity;
}

function cloneActivity(activity: ScheduledActivity): ScheduledActivity {
  const { workflowProvenance, ...projected } = activity;
  void workflowProvenance;
  return cloneStoredActivity(projected);
}

function cloneRun(run: ScheduledActivityRun): ScheduledActivityRun {
  return JSON.parse(JSON.stringify(run)) as ScheduledActivityRun;
}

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
      result?: NonNullable<ScheduledActivityRun['result']>;
      failureReason?: AutomationFailureReason;
      sharedPipelineReview?: SharedPipelineReviewOutcome;
      ifCommandOutput?: string;
      ifCommandError?: string;
    }
  | {
      status: 'skipped';
      rearmBinding?: UsageResumeAction['usageResumeInterruption'];
      rearmTimed?: { readonly enabledIntentRevision: number };
      message: string;
      skipReason?: AutomationSkipReason;
      ifCommandOutput?: string;
      ifCommandError?: string;
    };

function ownsItsWorkflow(activity: ScheduledActivity): boolean {
  try {
    return ownedPipelineId(activity) !== undefined;
  } catch {
    return false;
  }
}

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
    if (outcome.result) ended.result = outcome.result;
    if (outcome.failureReason) ended.failureReason = outcome.failureReason;
  } else {
    ended.error = outcome.message;
    if (outcome.skipReason) ended.skipReason = outcome.skipReason;
  }
  return ended;
}

function setFailureCount(
  activity: ScheduledActivity,
  failureCount: number,
  at: string,
): void {
  const since = nextFailureStreakStart(activity, failureCount, at);
  activity.failureCount = failureCount;
  if (since === undefined) delete activity.failureStreakStartedAt;
  else activity.failureStreakStartedAt = since;
}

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
    'failureStreakStartedAt',
    'updatedAt',
  ] as const)
    if (activity[key] !== undefined)
      Object.assign(picked, { [key]: activity[key] });
  return picked;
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

export interface AutomationsRemovalSnapshot extends AutomationsListResponse {
  unavailable: ScheduledActivity[];
  interrupted: boolean;
}

async function isDefiniteRefusal(
  activity: ScheduledActivity,
  error: unknown,
): Promise<boolean> {
  if (!activity.installedFrom || isContextOwnedInstall(activity.installedFrom))
    return false;
  const { CanopyCloudClientError } = await import('../canopy-cloud/client');
  return (
    error instanceof CanopyCloudClientError &&
    error.isValidatedServerError &&
    (error.status === 403 || error.status === 404 || error.status === 410)
  );
}

const loggedRemovalFailures = new Map<string, string>();

function logRemovalFailure(key: string, error: unknown): void {
  const reason = String(error);
  if (loggedRemovalFailures.get(key) === reason) return;
  loggedRemovalFailures.set(key, reason);
  logMainProcessWarn('Schedule check before automatic removal failed', error);
}

async function removalSnapshot(
  file: Pick<AutomationsFile, 'activities' | 'recentRuns'>,
): Promise<AutomationsRemovalSnapshot> {
  if (!resourceContextEnabled())
    return { ...cloneSnapshot(file), unavailable: [], interrupted: false };
  const answers = new Map<ScheduledActivity, 'allowed' | 'refused'>();
  try {
    const snapshot = await resourceContextSnapshot();
    await Promise.all(
      file.activities.map(async (activity): Promise<void> => {
        try {
          await assertAutomationContext(activity);
          answers.set(activity, 'allowed');
        } catch (error) {
          if (await isDefiniteRefusal(activity, error))
            answers.set(activity, 'refused');
          else logRemovalFailure(activity.id, error);
        }
      }),
    );
    await assertResourceContextSnapshot(snapshot);
  } catch (error) {
    logRemovalFailure('context', error);
    return {
      activities: [],
      recentRuns: [],
      unavailable: [],
      interrupted: true,
    };
  }
  const answered = (answer?: 'allowed' | 'refused'): ScheduledActivity[] =>
    file.activities
      .filter((activity) => answers.get(activity) === answer)
      .map(cloneActivity);
  return {
    activities: answered('allowed'),
    unavailable: answered(),
    recentRuns: file.recentRuns.map(cloneRun),
    interrupted: false,
  };
}

async function contextSnapshotForContext(
  file: Pick<AutomationsFile, 'activities' | 'recentRuns'>,
  context: WorkspaceContext,
): Promise<AutomationsListResponse> {
  if (!resourceContextEnabled()) return cloneSnapshot(file);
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
    await getSharedAutomation(activity.installedFrom.remoteId, context);
    return;
  }
  if (isContextOwnedInstall(activity.installedFrom)) {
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

function applyPublicInstallContext(
  activity: ScheduledActivity,
  context: string | undefined,
): void {
  delete activity.publicInstallContext;
  if (isContextOwnedInstall(activity.installedFrom) && context !== undefined)
    activity.publicInstallContext = context;
}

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

async function bindingContextForAction(
  action: AutomationAction,
  selectedContext: string,
): Promise<string> {
  return automationBindingContext(
    automationRunDestination(action, await resumeExecutionState(action)),
    selectedContext,
  );
}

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
  normalizePersistedLocation(value);
  if (value.reviewHold !== undefined)
    value.reviewHold = readReviewHold(value.reviewHold);
  if (
    value.sharedBotImport !== undefined &&
    !(
      isRecord(value.sharedBotImport) &&
      typeof value.sharedBotImport.importKey === 'string' &&
      typeof value.sharedBotImport.sharedRoutineId === 'string'
    )
  ) {
    delete value.sharedBotImport;
    value.sharedBotImportUnread = true;
  }
  if (value.sharedBotImportUnread !== undefined)
    value.sharedBotImportUnread = true;
  if (
    value.agentAuthor !== undefined &&
    !isPipelineAgentAuthor(value.agentAuthor)
  )
    delete value.agentAuthor;
  if (
    value.personAuthor !== undefined &&
    !isSchedulePersonAuthor(value.personAuthor)
  )
    delete value.personAuthor;
  if (
    value.personSave !== undefined &&
    !isSchedulePersonAuthor(value.personSave)
  )
    delete value.personSave;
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
  if (
    value.dependencies !== undefined &&
    validateAutomationDependencies(value.dependencies) !== null
  )
    delete value.dependencies;
  if (
    value.failureStreakStartedAt !== undefined &&
    (typeof value.failureStreakStartedAt !== 'string' ||
      !Number.isFinite(Date.parse(value.failureStreakStartedAt)))
  )
    delete value.failureStreakStartedAt;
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

interface InterruptedUsageResume {
  runId: string;
  activityId: string;
  scheduledFor: string;
  revision: string;
  recoveredUpdatedAt: string;
}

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

function workflowNow(activity: ScheduledActivity): ScheduledWorkflow {
  if (activity.action.type !== 'worktree_pipeline') return 'none';
  const pipelineId = scheduledUserPipelineId(activity);
  return pipelineId === undefined ? 'none' : userWorkflowNow(pipelineId);
}

function userWorkflowNow(
  pipelineId: string,
  running?: Pipeline,
): ScheduledWorkflow {
  const stored = storedUserPipeline(pipelineId);
  if (
    !stored ||
    pipelineMarkerRefusalMessage(pipelineId) !== undefined ||
    (running !== undefined &&
      personsWorkflowHash(running) !==
        personsWorkflowHash(parsePipelineText(JSON.stringify(stored.content))))
  )
    return 'unread';
  const metadata = userPipelineMetadata(pipelineId);
  const last = [...(metadata.workflowProvenance?.events ?? [])]
    .reverse()
    .find(({ actor }) => actor.kind !== 'system');
  const agentSaves = [
    metadata.agentAuthor?.recordedAt,
    last && last.actor.kind !== 'person' ? last.at : undefined,
  ].filter((at) => at !== undefined);
  return {
    hash: personsWorkflowHash(stored.content),
    savedByPerson:
      metadata.personAuthoredContentHash ===
      nativeGrantContentHash(stored.content),
    ...(agentSaves.length > 0 && {
      agentSavedAt: Math.max(...agentSaves.map((at) => Date.parse(at))),
    }),
  };
}

const startsForPersonNow = (activity: ScheduledActivity): boolean =>
  startsForPerson(activity, workflowNow(activity));

function workflowHashes(
  activity: ScheduledActivity,
): Record<string, string | null> {
  const hashes: Record<string, string | null> = {};
  const first = scheduledUserPipelineId(activity);
  const waiting = first === undefined ? [] : [first];
  for (let id = waiting.pop(); id !== undefined; id = waiting.pop()) {
    if (id in hashes) continue;
    const content = storedUserPipeline(id)?.content;
    hashes[id] = content ? personsWorkflowHash(content) : null;
    if (content) waiting.push(...calledUserPipelineIdsIn(content, id));
  }
  return hashes;
}

const startProofNow = (
  activity: ScheduledActivity,
  executionId: string,
): string => startProof(activity, executionId, workflowHashes(activity));

const EARLY_WORKFLOW_ENDS_MAX = 64;
const STARTS_KEPT = 512;

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function getAutomationProviderForModel(model: ChatModel): AgentProviderType {
  if (!getModelSource(model) && /^gpt-|^o\d|^codex/i.test(model)) {
    return 'codex';
  }
  return requireProviderForModel(model);
}

const ACTIVITY_RUNNING_RETRY =
  'Activity is running. Try again after the run finishes.';

export type OwnedPipelineReplaceFailure =
  | { stage: 'not_found' }
  | { stage: 'activity_running' }
  | { stage: 'changed' }
  | { stage: 'save'; cause: unknown }
  | { stage: 'automations_write' };

export type OwnedPipelineReplaceResponse =
  | { ok: true; activity: ScheduledActivity }
  | { ok: false; error: string; failure: OwnedPipelineReplaceFailure };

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

const TRANSIENT_READ_ERRORS = new Set([
  'EIO',
  'EMFILE',
  'ENFILE',
  'EAGAIN',
  'EBUSY',
  'ETIMEDOUT',
]);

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

function isTransientReadError(error: unknown): boolean {
  const code =
    error instanceof Error && 'code' in error ? error.code : undefined;
  return typeof code === 'string' && TRANSIENT_READ_ERRORS.has(code);
}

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

async function archivedRefusal(
  activity: ScheduledActivity,
  run: ScheduledActivityRun,
): Promise<[WorkOwner | undefined, 'claude' | 'codex' | 'either' | undefined]> {
  const executionId = run.result?.pipelineExecutionId;
  if (run.failureReason !== 'no_credits' || executionId === undefined)
    return [undefined, undefined];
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

function scheduleResetSince(
  activity: ScheduledActivity,
  run: ScheduledActivityRun,
): boolean {
  const reset = Date.parse(activity.creditsHoldResetAt ?? '');
  return Number.isFinite(reset) && reset > Date.parse(run.startedAt);
}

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

function isSendingOneTimeMessage(
  file: AutomationsFile,
  activity: ScheduledActivity,
): boolean {
  const { id, schedule, lastScheduledFor } = activity;
  return (
    schedule.kind === 'one_time' &&
    Date.parse(lastScheduledFor ?? '') >= Date.parse(schedule.runAt) &&
    file.recentRuns.some(
      (run) => run.activityId === id && run.status === 'running',
    ) &&
    ownedPipelineId(activity) !== undefined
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

function sessionPromptTarget(
  action: Extract<AutomationAction, { type: 'worktree_session_prompt' }>,
): ChatWorkTarget {
  return {
    projectId: action.workspaceId,
    worktreeId: worktreeIdForSavedReference(
      action.workspaceId,
      action.worktreeId,
    ),
    chatId: action.chatId,
  };
}

function isScheduledPromptTargetBusy(
  action: Extract<AutomationAction, { type: 'worktree_session_prompt' }>,
  daemonBusy: (chat: ChatWorkTarget) => boolean,
): boolean {
  return (
    isWorktreeSessionPromptTargetBusy(action) ||
    daemonBusy(sessionPromptTarget(action))
  );
}

function dueSessionPromptTargets(
  file: AutomationsFile,
  now: number,
): ChatWorkTarget[] {
  return file.activities.flatMap((activity) =>
    activity.enabled &&
    activity.action.type === 'worktree_session_prompt' &&
    activity.nextRunAt !== undefined &&
    Date.parse(activity.nextRunAt) <= now
      ? [sessionPromptTarget(activity.action)]
      : [],
  );
}

function scheduleSlotId(runId: string): string {
  return `schedule-run:${runId}`;
}

function dueAt(activity: ScheduledActivity): number {
  const at = activity.enabled ? Date.parse(activity.nextRunAt ?? '') : NaN;
  return Number.isFinite(at) ? at : Number.MAX_SAFE_INTEGER;
}

function inDueOrder(
  activities: readonly ScheduledActivity[],
): ScheduledActivity[] {
  return [...activities].sort((left, right) => dueAt(left) - dueAt(right));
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

function resolveProjectDefaultPluginSelections(
  projectId: string,
): Promise<ChatTabPluginSelections | undefined> {
  return readAutomationProjectDefaults(projectId).catch(() => undefined);
}

type AutomationPromptAction = Extract<
  AutomationAction,
  { type: 'app_advisor_prompt' | 'standalone_prompt' | 'worktree_prompt' }
>;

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

async function resolveAutomationLaneDefault(
  action: AutomationPromptAction,
  preferences: PreferencesData,
  scope: 'chat' | 'worktree',
  credentialScope: LaneCredentialScope,
): Promise<
  | {
      selection: { model: ChatModel; thinkingLevel: ThinkingLevel } | undefined;
      requireModel: () => { model: ChatModel; thinkingLevel: ThinkingLevel };
    }
  | undefined
> {
  if (namesConcreteAutomationModel(action)) return undefined;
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

async function appAdvisorAutomationStartSelection(
  action: AutomationPromptAction | undefined,
  preferences: PreferencesData,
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
  defaults:
    | {
        selection:
          | { model: ChatModel; thinkingLevel: ThinkingLevel }
          | undefined;
        requireModel: () => { model: ChatModel; thinkingLevel: ThinkingLevel };
      }
    | undefined,
  byProvider: ModelDefaultsByProvider | undefined,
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
  const modelConfig = resolveProviderModelConfig(
    executionHarness,
    {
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

interface ResolvedPipelineSelection {
  pipeline: Pipeline;
  pipelineFilePath?: string;
  owner?: unknown;
  pipelinePreferenceLocator?: PipelinePreferenceLocator;
  storedPipelineRemoteId?: string;
  sharedPipeline?: Extract<
    AutomationAction,
    { type: 'worktree_pipeline' }
  >['sharedPipeline'];
}

function resolvedPipelineContextResources(
  selection: ResolvedPipelineSelection,
  cwd: string,
  preferences: ReturnType<typeof pipelineExecutionPreferences>,
): ReturnType<typeof pipelineContextResources> {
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
    (error instanceof Error &&
      error.message === 'Workflow unavailable (access-removed)')
  )
    return { allow: false, reason: 'access-removed' };
  return null;
}

export interface BotScheduleTurnOff {
  readonly id: string;
  readonly enabledIntentRevision: number;
}

export interface BotScheduleTurnOffAttempt {
  readonly signal: AbortSignal;
  readonly turnedOff: BotScheduleTurnOff[];
}

export function nativeCustomBotRunMessage(botId: string): string {
  return `Bot \`${botId}\` can run this prompt only as a workflow, and this schedule isn't one.`;
}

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

interface OwedSettlement {
  readonly settle: () => Promise<unknown>;
  readonly schedules?: ReadonlySet<string>;
}

export class AutomationsService {
  private startPending: Promise<void> | null = null;
  private readonly settlementRetries = new Map<string, OwedSettlement>();
  private readonly settlementRetrying = new Map<string, Promise<void>>();
  private readonly scheduleEdits = new Map<string, number>();
  private readonly heldSettlements = new Set<string>();
  private readonly owedRunResponses = new Map<string, ScheduledActivityRun>();
  private readonly liveRuns = new Set<string>();
  private readonly earlyEndRuns = new Map<string, string>();
  private readonly admittedRunResponses = new Map<
    string,
    ScheduledActivityRun
  >();
  private startRetrying = false;
  private pendingUsageResumes: InterruptedUsageResume[] = [];
  private markStarted: () => void = () => undefined;
  private readonly started = new Promise<void>((resolve) => {
    this.markStarted = resolve;
  });
  private startGeneration = 0;
  private reloadLiveState = false;
  private recoveryUnsaved = false;
  private unsavedUsageResumes: InterruptedUsageResume[] = [];
  private surfaces: AutomationsServiceSurfaces | null = null;
  private file: AutomationsFile | null = null;
  private cloudRemote: CloudScheduleRemote = UNAVAILABLE_CLOUD_SCHEDULE_REMOTE;
  private cloudHost: CloudScheduleHost = UNAVAILABLE_CLOUD_SCHEDULE_HOST;
  private readonly cloudRecords = cloudScheduleRecordCache();
  private cloudRecordsReadAt = 0;
  private cloudRecordsRead: Promise<void> | null = null;
  private loadingFile: Promise<AutomationsFile> | null = null;
  private committedProvenance: CommittedScheduleProvenance | null = null;
  private committedWrites = 0;
  private readonly committedActivityReaders = new Set<{
    activities: readonly ScheduledActivity[];
  }>();
  private writeQueue: Promise<unknown> = Promise.resolve();
  private persistedGrants: Map<string, PendingGrantRevocation> | null = null;
  private readonly grantDeps: ArtifactRepublishGrantDeps =
    DEFAULT_ARTIFACT_REPUBLISH_GRANT_DEPS;
  private grantRevocationSweep: Promise<void> | null = null;
  private readonly grantIssueRevocations = new Set<Set<string>>();
  private readonly grantWrites = new Map<
    string,
    Promise<AutomationMutationResponse>
  >();
  private readonly grantGenerations = new Map<string, symbol>();
  private grantRevocationSweptAt = 0;
  private grantRevocationTimer: ReturnType<typeof setTimeout> | null = null;
  private accountChangeUnsubscribe: (() => void) | null = null;
  private scheduling = false;
  private startRequested = false;
  private dueCheckPending: Set<string> | null = null;
  private readonly startupWoken = new Set<string>();
  private providerClearUnsubscribe: (() => void) | null = null;
  private memoryHoldUnsubscribe: (() => void) | null = null;
  private runLimitUnsubscribe: (() => void) | null = null;
  private readonly waitingForSlot = new Set<string>();
  private slotWakeQueued = false;
  private usageLimitRecordedUnsubscribe: (() => void) | null = null;
  private lastBotUsageResumeStart: { chat: string; at: number } | null = null;
  private botUsageArmRetry = false;
  private nativeAccountChangeUnsubscribe: (() => void) | null = null;
  private usageLockStart: Promise<void> | undefined;
  private dueCheckRunning = false;
  private memoryReleaseSlots = new Set<string>();
  private memoryReleaseReading: number | undefined;
  private memoryReleaseGeneration = 0;
  private lastDueCheckFailureKey: string | null = null;
  private dueCheckRequested = false;
  private readonly unconvertedDueHoldsLogged = new Set<string>();
  private readonly earlyCreditPauses = new Set<string>();
  private readonly dispatchedWorkflowRevisions = new Map<string, string>();
  private readonly pendingCreditsHoldResets = new Set<string>();
  private readonly creditsSpendability = new CreditsSpendability(
    readCreditsSpendable,
    watchCreditsAccount,
  );

  private ifCommandAbortHandlers: Set<() => void> = new Set();
  private readonly serviceWait = {
    waitMs: 180_000,
    probeEveryMs: 5_000,
    ready: (): Promise<boolean> => backgroundServiceReady(),
  };
  private readonly serviceWaitAborts = new Set<() => void>();
  private cancellableRuns = new Map<string, IfCommandAbortController>();
  private readonly agentRunActivities = new Map<string, number>();
  private readonly starts = new Map<string, boolean>();
  private readonly agentRunNows = new Map<string, AgentRunNow>();
  private enabledIntentRevisions = new Map<string, number>();
  private usageResumeEditTokens = new WeakMap<ScheduledActivity, object>();
  private usageResumeEnabledChanged = new Set<string>();
  private readonly earlyWorkflowEnds = new Map<string, ExecutionState>();
  private startupRunsLoaded = false;
  private readonly archive = automationArchive;
  private storeRevision: string | null | undefined;
  private readonly heldStoreRevisions = new Set<string>();
  private stopWatchingStore: (() => void) | null = null;
  private pendingArchiveWrites: Promise<void>[] = [];
  private archiveMaintenance: Promise<void> = Promise.resolve();
  private readonly backgroundWork = new Set<Promise<void>>();
  private disposing = false;

  configure(surfaces: AutomationsServiceSurfaces): void {
    this.surfaces = surfaces;
    setAutomationAccountNoticeWindow(surfaces.getMainWindow);
    if (this.startRequested) this.watchStore();
  }

  private watchStore(): void {
    if (this.stopWatchingStore) return;
    const watch = this.surfaces?.watchStoreChanges;
    if (!watch) return;
    this.stopWatchingStore = watch((revision) => {
      this.inBackground(this.storeChanged(revision));
    });
  }

  private async storeChanged(revision: string | null): Promise<void> {
    const cacheDiscardedUnannounced = (): boolean =>
      this.file === null && this.reloadLiveState;
    const discardedWhenHeard = cacheDiscardedUnannounced();
    await this.settlePendingStoreLoads();
    if (!this.startRequested) return;
    const dropped =
      !this.alreadyPassedStoreRevision(revision) &&
      (await this.syncStoreRevision(revision));
    if (dropped || discardedWhenHeard || cacheDiscardedUnannounced())
      await this.republish();
  }

  private async settlePendingStoreLoads(): Promise<void> {
    await this.startPending?.catch(() => undefined);
    await this.loadingFile?.catch(() => undefined);
  }

  private alreadyPassedStoreRevision(revision: string | null): boolean {
    return (
      revision !== null &&
      revision !== this.storeRevision &&
      this.heldStoreRevisions.has(revision)
    );
  }

  start(): Promise<void> {
    if (this.startPending) return this.startPending;
    this.disposing = false;
    if (!this.startRequested) {
      this.startRequested = true;
      serveAutomationDuePasses((request) => {
        const pass = this.runDuePass(request);
        this.track(pass);
        return pass;
      });
      this.watchStore();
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

  syncStoreRevision(revision: string | null): Promise<boolean> {
    if (this.file === null || revision === this.storeRevision)
      return Promise.resolve(false);
    return this.enqueueMutation(() => {
      const stale = this.file !== null && revision !== this.storeRevision;
      if (stale) this.discardLiveState();
      return Promise.resolve(stale);
    });
  }

  whenStarted(): Promise<void> {
    return this.started;
  }

  private async loadSchedulerState(
    generation: number,
  ): Promise<{ interruptedUsageResumes: InterruptedUsageResume[] } | null> {
    if (generation !== this.startGeneration) return null;
    await this.loadingFile?.catch(() => undefined);
    if (generation !== this.startGeneration) return null;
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
      this.recoveryUnsaved = false;
      this.unsavedUsageResumes = [];
    }
    return { interruptedUsageResumes };
  }

  private async startScheduler(generation: number): Promise<void> {
    if (isE2eBuild() && !isRealisticStartupPerformanceEnabled()) {
      return;
    }
    recordRealisticStartupPerformanceEvent('startup:automations:started');
    if (this.scheduling) {
      return;
    }
    await migrateAutomationRunArchive();
    if (generation !== this.startGeneration) return;
    const loaded = await this.enqueueMutation(() =>
      this.loadSchedulerState(generation),
    );
    if (loaded === null) return;
    const { interruptedUsageResumes } = loaded;
    this.startupRunsLoaded = true;
    if (this.file)
      this.inBackground(
        endInterruptedSends(
          interruptedSends(this.file, Date.now()),
          () => generation === this.startGeneration,
        ),
      );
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
    this.memoryHoldUnsubscribe?.();
    this.memoryHoldUnsubscribe = subscribeMemoryHold(() => {
      if (isMemoryHoldActive()) return;
      this.inBackground(
        this.releaseMemoryHeldActivities(generation).catch(() => undefined),
      );
    });
    this.runLimitUnsubscribe?.();
    const limitSubscriptions = [
      subscribeToActiveCountChange(() => this.wakeWaitingForSlot()),
      onPerformanceLimitsChange(() => this.wakeWaitingForSlot()),
    ];
    this.runLimitUnsubscribe = (): void =>
      limitSubscriptions.forEach((unsubscribe) => unsubscribe());
    const { subscribeUsageLimitRecorded } =
      await import('../lib/usage-limited-chats-registry');
    if (generation !== this.startGeneration) return;
    this.usageLimitRecordedUnsubscribe?.();
    this.usageLimitRecordedUnsubscribe = subscribeUsageLimitRecorded((target) =>
      this.inBackground(this.armBotUsageChecks(target)),
    );
    await this.armBotUsageChecks();
    if (generation !== this.startGeneration) return;
    this.scheduling = true;
    if (this.dueCheckRequested)
      this.inBackground(this.runDueCheck().catch(() => undefined));
    if (this.startupWoken.size > 0) {
      const woken = new Set(this.startupWoken);
      this.startupWoken.clear();
      await this.runDueCheck(woken);
    }
    this.startRetrying = false;
    this.markStarted();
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
    this.stopWatchingStore?.();
    this.stopWatchingStore = null;
    this.dueCheckPending = null;
    this.providerClearUnsubscribe?.();
    this.providerClearUnsubscribe = null;
    this.usageLimitRecordedUnsubscribe?.();
    this.usageLimitRecordedUnsubscribe = null;
    this.nativeAccountChangeUnsubscribe?.();
    this.nativeAccountChangeUnsubscribe = null;
    this.memoryHoldUnsubscribe?.();
    this.memoryHoldUnsubscribe = null;
    this.runLimitUnsubscribe?.();
    this.runLimitUnsubscribe = null;
    this.waitingForSlot.clear();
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

  private recheckAfterCreditsRead(owner: WorkOwner, activityId: string): void {
    this.inBackground(
      this.creditsSpendability.refresh(owner).then(async () => {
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

  async findActivityForBackgroundAuthorization(
    id: string,
  ): Promise<ScheduledActivity | undefined> {
    const activity = (await this.ensureFile()).activities.find(
      (entry) => entry.id === id,
    );
    return activity ? cloneActivity(activity) : undefined;
  }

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
        return { outcome: result.ok ? 'applied' : 'routine_changed' };
      },
    );
    if ('refusal' in written) throw written.refusal.error;
    return written.outcome;
  }

  async listInstalledActivitiesForSubscriptionBackfill(): Promise<
    ScheduledActivity[]
  > {
    const file = await this.ensureFile();
    return file.activities
      .filter((activity) => activity.installedFrom !== undefined)
      .map(cloneActivity);
  }

  async listActivitiesForChatAutomationMigration(): Promise<
    ScheduledActivity[]
  > {
    const file = await this.ensureFile();
    return file.activities.map(cloneActivity);
  }

  private workflowPrompt(activity: ScheduledActivity):
    | {
        readonly chat: NonNullable<
          ReturnType<typeof ownedPipelineToChatAction>
        >;
      }
    | { readonly inputs: readonly WorkflowDestination[] }
    | undefined {
    const { action } = activity;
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

  async committedScheduleProvenance(): Promise<CommittedScheduleProvenance> {
    if (!this.committedProvenance) await this.ensureFile();
    const committed = this.committedProvenance ?? {
      schedules: [],
      removed: [],
    };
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
    const readRuns = async (
      activity: ScheduledActivity,
    ): Promise<'project' | 'stored' | 'unknown'> => {
      const found = await this.sourcelessScheduleRuns(activity, {
        persistRemovalCleanup: false,
      });
      if (found !== 'unknown') return found;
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
    const activities = file.activities.map(cloneActivity);
    const messageIds = new Set<string>();
    const destinationIds = new Set<string>();
    const calledBy = new Map<string, string>();
    const takeoverOf = new Map<string, string>();
    for (const activity of activities) {
      if (!activity.enabled || !firesLocally(activity)) continue;
      const sentFrom = scheduledSendSenderChat(activity);
      const sourcelessFire =
        activity.action.type === 'worktree_pipeline' &&
        activity.action.pipelineSource === undefined
          ? await runs(activity)
          : undefined;
      const declaredProject =
        activity.action.type === 'worktree_pipeline' &&
        (activity.action.pipelineSource === 'project' ||
          sourcelessFire === 'project');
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
        if (
          matches(activity.agentAuthor.chat) &&
          (origin !== undefined ||
            !takenOver ||
            (await runs(activity)) !== 'stored')
        ) {
          const stored = scheduledUserPipelineId(activity);
          if (
            stored !== undefined &&
            project === undefined &&
            (activity.action.pipelineSource === 'user' ||
              (await runs(activity)) === 'stored')
          )
            takeoverOf.set(activity.id, stored);
          candidates.push(activity);
          continue;
        }
        if (
          origin !== undefined ||
          !takenOver ||
          (await runs(activity)) === 'project'
        )
          continue;
      }
      if (activity.action.pipelineSource === 'project') {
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
      if (fire === 'stored' && viaChild === undefined)
        takeoverOf.set(activity.id, pipelineId);
      candidates.push(activity);
    }
    if (candidates.length === 0) return [];
    const account = resourceContextEnabled()
      ? await resourceAccountSnapshot()
      : undefined;
    const result: ArchiveScheduleImpact[] = [];
    for (const activity of candidates) {
      const serializedContext = activity.executionContext ?? 'personal';
      const ownerContext = parseWorkspaceContext(serializedContext);
      if (!ownerContext) continue;
      try {
        await assertAutomationContext(activity, ownerContext);
      } catch {
        continue;
      }
      const userWorkflowId = scheduledUserPipelineId(activity);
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
      const takeover =
        kind === undefined
          ? await archiveScheduleTakeover(
              takeoverOf.get(activity.id),
              serializedContext,
            ).catch(() => undefined)
          : undefined;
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
        ...(takeover === undefined ? {} : { takeover }),
      });
    }
    if (account !== undefined) await assertResourceAccountSnapshot(account);
    return result;
  }

  async list(): Promise<AutomationsListResponse> {
    this.inBackground(this.refreshCloudRecords());
    const file = await this.ensureFile();
    return contextSnapshot(file);
  }

  async listForRemoval(): Promise<AutomationsRemovalSnapshot> {
    this.inBackground(this.refreshCloudRecords());
    return removalSnapshot(await this.ensureFile());
  }

  async withWorkflowTargets(
    snapshot: AutomationsListResponse,
    callerContext: string | undefined,
  ): Promise<AutomationsListResponse> {
    const activities: AutomationsListResponse['activities'] = [];
    for (const activity of snapshot.activities) {
      const target = await this.readWorkflowTarget(activity, callerContext);
      activities.push(
        target === undefined ? activity : { ...activity, target },
      );
    }
    return { ...snapshot, activities };
  }

  private async countsTowardBot(
    activity: ScheduledActivity,
    botId: string,
  ): Promise<boolean> {
    if (!activity.enabled) return false;
    return this.belongsToBot(activity, botId);
  }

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
    onStoredText?: (text: string) => void,
  ): Promise<WorkflowTarget | undefined> {
    if (!firesLocally(activity)) return undefined;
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
      const botHome =
        target.kind !== 'global' && botHomeScheduleBotId(action) !== null;
      const workspace =
        target.kind === 'global' || botHome
          ? undefined
          : (
              await readAllSidebarItems({ persistRemovalCleanup: false })
            ).items.find((item) => item.id === target.workspaceId);
      if (target.kind !== 'global' && !botHome && !workspace) return undefined;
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
      return botHome && derived.kind === 'none'
        ? projectWorkflowTarget(target.workspaceId)
        : derived;
    } catch {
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
    if (
      savedPipelineTargetMeaning(target, workspace.type).kind === 'new_worktree'
    )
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

  async startedForPerson(id: string, executionId = id): Promise<boolean> {
    const forPerson =
      executionId === id
        ? this.starts.get(id) === true
        : await this.runStartedForPerson(id, executionId);
    if (!forPerson) return false;
    const schedule = (await this.ensureFile()).activities.find(
      (activity) => activity.id === id,
    );
    return schedule === undefined || startsForPersonNow(schedule);
  }

  private async runStartedForPerson(
    id: string,
    executionId: string,
  ): Promise<boolean> {
    const seen = this.starts.get(executionId);
    if (seen === false) return false;
    const saved = await this.savedStart(executionId, id);
    if (typeof saved === 'string')
      return seen === true && saved === 'not_stopped';
    if (saved.retried) return false;
    if (seen === true) return true;
    const schedule = (await this.ensureFile()).activities.find(
      (activity) => activity.id === id,
    );
    return (
      schedule !== undefined &&
      saved.proof === startProofNow(schedule, executionId)
    );
  }

  private async savedStart(
    executionId: string,
    id: string,
  ): Promise<
    | { readonly proof: string; readonly retried: boolean }
    | 'unproven'
    | 'stopped'
    | 'not_stopped'
  > {
    let state: ExecutionState | null;
    try {
      state = await loadExecutionState(
        executionId,
        join(getDataDir(), 'pipeline-executions'),
      );
    } catch (error) {
      logMainProcessWarn(
        `[schedule] Couldn't read who started run ${executionId}, so it doesn't count as a person's`,
        error,
      );
      return 'unproven';
    }
    const pausedMs = state?.paused_ms;
    const unrecorded =
      state?.paused_at !== undefined || pausedMs !== undefined
        ? 'stopped'
        : 'not_stopped';
    const initiator = state?.initiator;
    if (
      state?.parent_execution_id !== undefined ||
      initiator?.kind !== 'automation' ||
      initiator.automationId !== id
    )
      return unrecorded;
    const {
      startedWithoutAgent: proof,
      provenPausedMs,
      provenRetried: retried = false,
    } = initiator;
    if (proof === undefined)
      return pausedMs !== undefined || this.starts.get(executionId) === true
        ? 'unproven'
        : unrecorded;
    return proof !== false && provenPausedMs === pausedMs
      ? { proof, retried }
      : 'unproven';
  }

  noteUnprovenResume(executionId: string): void {
    this.noteStart(executionId, false);
  }

  noteRunEnded(executionId: string): void {
    if (this.starts.get(executionId) === true)
      this.starts.set(executionId, false);
  }

  private async hasStopped(executionId: string): Promise<boolean> {
    const state = await loadExecutionState(
      executionId,
      join(getDataDir(), 'pipeline-executions'),
    );
    return state?.paused_at !== undefined || state?.paused_ms !== undefined;
  }

  async noteCalledRun({
    scheduleId,
    callerId,
    executionId,
    startsAgain,
    workflow,
  }: {
    readonly scheduleId: string;
    readonly callerId: string;
    readonly executionId: string;
    readonly startsAgain: boolean;
    readonly workflow?: { readonly id: string; readonly content: Pipeline };
  }): Promise<void> {
    const callerForPerson = (): boolean =>
      !startsAgain && this.starts.get(callerId) === true;
    const forPerson =
      callerForPerson() &&
      (workflow === undefined ||
        (await this.isCalledWorkflowProven(scheduleId, workflow))) &&
      !(await this.hasStopped(callerId).catch(() => true)) &&
      callerForPerson();
    if (forPerson) this.noteStart(callerId, true);
    this.noteStart(executionId, forPerson);
  }

  private async isCalledWorkflowProven(
    scheduleId: string,
    { id, content }: { readonly id: string; readonly content: Pipeline },
  ): Promise<boolean> {
    try {
      const schedule = (await this.ensureFile()).activities.find(
        (activity) => activity.id === scheduleId,
      );
      return (
        schedule !== undefined &&
        startsForPerson(schedule, userWorkflowNow(id, content))
      );
    } catch (error) {
      logMainProcessWarn(
        `[schedule] Couldn't read who wrote a workflow that schedule ${scheduleId} calls, so its run doesn't count as a person's`,
        error,
      );
      return false;
    }
  }

  async claimsNoBotRightly(id: string, executionId?: string): Promise<boolean> {
    const schedule = (await this.ensureFile()).activities.find(
      (activity) => activity.id === id,
    );
    if (!schedule) return true;
    const knownByLog =
      isPersonsSchedule(schedule) && !isPersonSavedSchedule(schedule);
    return !knownByLog || this.startedForPerson(id, executionId);
  }

  async savedSchedule(id: string): Promise<ScheduledActivity | undefined> {
    return (await this.ensureFile()).activities.find(
      (activity) => activity.id === id,
    );
  }

  private async newChatMode(
    schedule: ScheduledActivity,
    startedBy: AgentRunNow | undefined,
    projectId: string,
    picked: ApprovalMode | undefined,
  ): Promise<ApprovalMode> {
    if (await isScheduleLimitedToAsk(schedule, startedBy?.botModeOrigins))
      return LIMITED_BOT_SCHEDULE_MODE;
    return resolveAutomationApprovalMode(projectId, picked).catch(
      (error: unknown) => {
        logMainProcessWarn(
          `[schedule] Couldn't read the default approval mode for a new chat of schedule ${schedule.id}, so it ${picked === undefined ? 'asks for approvals' : 'uses the mode picked for it'}`,
          error,
        );
        return picked ?? FAIL_CLOSED_APPROVAL_MODE;
      },
    );
  }

  private noteStart(id: string, forPerson: boolean): void {
    this.starts.delete(id);
    this.starts.set(id, forPerson);
    for (const oldest of this.starts.keys()) {
      if (this.starts.size <= STARTS_KEPT) break;
      this.starts.delete(oldest);
    }
  }

  async allActivities({
    withChangeLog = false,
  }: { readonly withChangeLog?: boolean } = {}): Promise<ScheduledActivity[]> {
    const file = await this.ensureFile();
    return file.activities.map(
      withChangeLog ? cloneStoredActivity : cloneActivity,
    );
  }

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

  loadedActivities(): ScheduledActivity[] | undefined {
    return this.file?.activities.map(cloneActivity);
  }

  withAddedBy(snapshot: AutomationsListResponse): AutomationsListResponse {
    const stored = this.file?.activities ?? [];
    return withBotModeRunFacts(withScheduleAddedBy(snapshot, stored), stored);
  }

  async listForContext(
    context: WorkspaceContext,
  ): Promise<AutomationsListResponse> {
    const file = await this.ensureFile();
    return contextSnapshotForContext(file, context);
  }

  async listRecordsForContext(
    activities: readonly ScheduledActivity[],
    context: WorkspaceContext | undefined,
  ): Promise<AutomationsListResponse> {
    const records = { activities: [...activities], recentRuns: [] };
    return context
      ? contextSnapshotForContext(records, context)
      : contextSnapshot(records);
  }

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

  private async backgroundInheritedInstallOwner(
    activity: ScheduledActivity,
  ): Promise<ScheduledActivity | undefined> {
    return inheritedInstallOwner(
      (await this.ensureFile()).activities,
      activity,
    );
  }

  private async backgroundAuthorizationInput(
    activity: ScheduledActivity,
  ): Promise<{
    resources: ReturnType<typeof pipelineContextResources>;
    destination:
      | { scope: 'global' }
      | { projectId: string; worktreeId?: string };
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
      const { routeTaskChatSettingsRead } =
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
      const target = {
        projectId: action.workspaceId,
        worktreeId: action.worktreeId,
        chatId: action.chatId,
      };
      const tab =
        route.kind === 'settings_unserved'
          ? (
              await readExistingTabDispatch(
                target.projectId,
                target.worktreeId,
                target.chatId,
              )
            ).options
          : (
              await readChatTabsFile(target.projectId, target.worktreeId)
            ).tabs.find((candidate) => candidate.id === target.chatId);
      if (tab)
        inheritedPlugins = await withMainHostedChatReads(target, () =>
          resolveBackgroundChatPluginSelections(tab.pluginSelections, {
            ...target,
            accountResolution: 'unattended',
          }),
        );
    }
    if (inheritedPlugins && 'pluginSelections' in action)
      inheritedPlugins = await inheritedPluginsUnderSendAs(
        inheritedPlugins,
        action.pluginSelections,
      );
    if (inheritedPlugins && hasAnySelections(inheritedPlugins)) {
      const sendAs =
        'pluginSelections' in action
          ? action.pluginSelections?.mcpServerRefs
          : undefined;
      resources.push({
        owner: undefined,
        requiresHostAuthorization: true,
        capabilities: {
          selections: inheritedPlugins,
          ...(sendAs !== undefined && sendAs.length > 0
            ? { selectionPicks: sendAs }
            : {}),
        },
      });
    }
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

  async nativeTargetRefusal(
    activity: ScheduledActivity,
  ): Promise<string | null> {
    return (
      validateAutomationActionForWrite(activity.action) ??
      this.targetCompatibilityRefusal(activity, activity.executionContext)
    );
  }

  private async workflowScheduleDestinationRefusal(
    activity: ScheduledActivity,
  ): Promise<string | null> {
    const { action } = activity;
    const pipelineId = scheduledUserPipelineId(activity);
    if (action.type !== 'worktree_pipeline' || pipelineId === undefined)
      return null;
    const stored = pipelineStore.getStoredPipelineBySource('user', pipelineId);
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
    if (usesInputOnlyInRunScripts(stored.data.content, 'project_id'))
      return null;
    const { items } = await readAllSidebarItems();
    const workspace = items.find((item) => item.id === projectId);
    if (!workspace) return WORKFLOW_SCHEDULE_PROJECT_MISSING_MESSAGE;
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
    const { readTaskTabs } = await import('../project-discovery/runtime-state');
    const tabs = await readTaskTabs(projectId, taskId);
    return tabs.some((tab) => tab.chatId === chatId)
      ? null
      : WORKFLOW_SCHEDULE_CHAT_MISSING_MESSAGE;
  }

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

  private async assertScheduleTriggers(
    activity: ScheduledActivity,
    action: PipelineAutomationAction,
    pipeline: Pipeline,
    mode: { readonly running: boolean; readonly timed: boolean },
  ): Promise<void> {
    const triggers = getTriggerTypes(pipeline.on);
    const event = scheduleRunEvent(triggers);
    const agentRule = mode.running
      ? this.requiresDispatch(activity.id, activity.agentAuthor !== undefined)
      : activity.agentAuthor !== undefined;
    const stop = scheduleTriggerStop(triggers, agentRule);
    if (stop !== undefined)
      throw new ScheduledWorkflowRefusal(scheduleTriggerStopMessage(stop));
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
    if (mode.running && !mode.timed) return;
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
    if (!mode.running) {
      const declared = executorInputDefs(current.content, 'workflow');
      const unknown = Object.keys(action.inputs ?? {}).find(
        (name) => declared[name] === undefined,
      );
      if (unknown !== undefined)
        throw new ScheduledWorkflowRefusal(
          `This schedule's input "${unknown}" isn't one the workflow's Workflow trigger declares. Remove it, or add it to the trigger.`,
        );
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
    timed = false,
  ): Promise<void> {
    const action = automationActionWithCurrentWorktreeReferences(
      activity.action,
    );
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
        } catch {}
        if (!legacyTargetExists) {
          throw new Error(WORKFLOW_SCHEDULE_PROJECT_MISSING_MESSAGE);
        }
        kind = 'cowork';
      } else if (!workspace)
        throw new Error(WORKFLOW_SCHEDULE_PROJECT_MISSING_MESSAGE);
      else {
        kind = workspace.type;
        if (!running && resourceContextEnabled()) {
          const { readWorkspaceConfigDetailed } =
            await import('../lib/workspace-persistence');
          if ((await readWorkspaceConfigDetailed(workspace.id)).ownerMalformed)
            throw new ResourceContextUnavailableError('unknown-provenance');
        }
        if (pipelineTarget && pipelineTarget.kind !== 'global')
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
    if (!context) throw new Error(WORKFLOW_SCHEDULE_PROJECT_MISSING_MESSAGE);
    const implied = resolveLocalAutomationTargetRequirement(
      action,
      kind,
      activity.targetRequirement,
    );
    if (implied.status === 'error') throw new Error(implied.error);
    if (!implied.contexts.includes(context))
      throw new Error(
        automationTargetMismatchMessage(
          implied.contexts,
          isBotsExperimentEnabled(),
        ),
      );
    if (action.type === 'worktree_session_prompt') {
      const { readTaskTabs } =
        await import('../project-discovery/runtime-state');
      const tabs = await readTaskTabs(action.workspaceId, action.worktreeId);
      if (!tabs.some((tab) => tab.chatId === action.chatId)) {
        throw new Error(WORKFLOW_SCHEDULE_CHAT_MISSING_MESSAGE);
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
        throw new Error(
          automationTargetMismatchMessage(
            resolved.contexts,
            isBotsExperimentEnabled(),
          ),
        );
    }
  }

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

  private async assertPipelineDestinationExists(
    workspace: SidebarItem,
    target: ProjectAutomationPipelineTarget,
  ): Promise<void> {
    const { kind } = savedPipelineTargetMeaning(target, workspace.type);
    if (kind === 'new_worktree' && !supportsWorktrees(workspace))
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
      throw new Error(
        automationTargetMismatchMessage(
          resolved.contexts,
          isBotsExperimentEnabled(),
        ),
      );
  }

  private async enablingBackgroundRefusal(
    activity: ScheduledActivity,
    executionContext: string | undefined,
  ): Promise<string | null> {
    if (!backgroundExecutionContextEnabled()) return null;
    let decision: ResourceContextDecision;
    try {
      const { resources, destination, sharedPipelineReadFailure } =
        await this.backgroundAuthorizationInput(activity);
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

  private logEnableRefusal(activity: ScheduledActivity, refusal: string): void {
    logMainProcessError('Automation enable refused', {
      activityId: activity.id,
      refusal,
      ...(activity.installedFrom?.remoteId !== undefined
        ? { remoteId: activity.installedFrom.remoteId }
        : {}),
    });
  }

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
    await migrateAutomationRunArchive();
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
              ...(trusted.createdByAccountId !== undefined
                ? { createdByAccountId: trusted.createdByAccountId }
                : {}),
              ...(trusted.createdByDeviceId !== undefined
                ? { createdByDeviceId: trusted.createdByDeviceId }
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
            const botHomeRefusal = botHomeScheduleRefusal(activity);
            if (botHomeRefusal) return { ok: false, error: botHomeRefusal };
            const scheduledPipeline = scheduledUserPipelineId(activity);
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
            applyPublicInstallContext(activity, context);
            if (activity.enabled) {
              const refusal = await this.enablingBackgroundRefusal(
                activity,
                activity.executionContext,
              );
              if (refusal) return { ok: false, error: refusal };
            }
            await assertAutomationContext(activity);
            const provenance = scheduleWriteAuthor(trusted);
            if (provenance) recordScheduleCreation(activity, provenance);
            notePersonCreated(activity, trusted);
            notePersonCreatedSave(activity, trusted, workflowNow(activity));
            noteInstallScheduleCreated(activity);
            if (trusted.botScheduleLimit) {
              const limitRefusal = await this.botScheduleLimitRefusal(
                file.activities,
                activity,
                undefined,
              );
              if (limitRefusal) return { ok: false, error: limitRefusal };
            }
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
            activity.nextRunAt = nextRunForEnabledActivity(
              activity,
              file.recentRuns,
              now,
            );
            const workflowContentHash =
              captureArtifactContent &&
              activity.action.type === 'worktree_pipeline'
                ? await this.grantDeps.workflowContentHash(activity)
                : undefined;
            const storedActivities = file.activities;
            file.activities = [...storedActivities, activity];
            await claimInstalledPipeline(file.activities, activity);
            try {
              assertSchedulePress(request);
              await this.persistAndNotify(file, {
                kind: 'create',
                activityId: activity.id,
              });
            } catch (error) {
              file.activities = storedActivities;
              if (error instanceof UnconfirmedAutomationCommit) throw error;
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
      this.inBackground(this.retryGrantRevocations({ force: true }));
    }
  }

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

  retryGrantRevocations(
    options: { readonly force?: boolean } = {},
  ): Promise<void> {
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

    const cloudEdit = await this.cloudScheduleEditOf(request, trusted);
    if (cloudEdit !== null) {
      if (authorize && !(await authorize(cloudEdit.activity)))
        return { ok: false, error: 'Activity not found.' };
      if ('refusal' in cloudEdit)
        return { ok: false, error: cloudEdit.refusal };
      if (trusted.sharedBotUpdate === true)
        return { ok: false, error: WORKFLOW_RELEASE_FAILED };
      return this.updateCloudSchedule(
        request.id,
        cloudEdit.change,
        callerContext,
      );
    }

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
      assertSchedulePress(request, activity.updatedAt);
      const installRefusal = scheduleInstallWriteRefusal(activity);
      if (installRefusal) return { ok: false, error: installRefusal };
      const holdRefusal = reviewHoldUpdateRefusal(
        activity,
        request,
        trusted.personEditor === true,
        storedWorkflowTextChecksum,
      );
      if (holdRefusal) return { ok: false, error: holdRefusal };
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
      const retargetedPipeline =
        normalizedRequestedAction === undefined
          ? undefined
          : scheduledUserPipelineId({ action: normalizedRequestedAction });
      const currentPipeline = scheduledUserPipelineId(activity);
      const startsTargeting =
        retargetedPipeline !== currentPipeline ? retargetedPipeline : undefined;
      if (
        normalizedRequestedAction !== undefined &&
        retargetedPipeline !== currentPipeline &&
        currentPipeline !== undefined &&
        installSuccessor(file.activities, activity, currentPipeline) !==
          undefined
      )
        return { ok: false, error: INSTALLED_OWNER_RETARGET_REFUSED };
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
      if (trusted.agentAuthor) {
        const refusal = agentDispatchTargetRefusal(effectiveAction);
        if (refusal) return { ok: false, error: refusal };
      }
      const sharedUpdateRebinds =
        request.installedFrom !== undefined &&
        normalizedRequestedAction !== undefined &&
        automationTargetBindingChanged(activity.action, effectiveAction);
      if (sharedUpdateRebinds) effectiveEnabled = false;
      const agentEditor =
        trusted.agentAuthor && editorKeepingBots(trusted.agentAuthor, activity);
      const candidate = cloneActivity(activity);
      candidate.action = effectiveAction;
      candidate.enabled = effectiveEnabled;
      if (agentEditor === null) delete candidate.agentAuthor;
      else if (agentEditor) candidate.agentAuthor = agentEditor;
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
      const clearsAgentAuthor =
        trusted.agentAuthor === null && activity.agentAuthor !== undefined;
      if (
        request.action !== undefined ||
        request.targetRequirement !== undefined ||
        request.enabled === true ||
        clearsAgentAuthor
      ) {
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
        const retargetsEnabledActivity =
          activity.enabled &&
          effectiveEnabled &&
          normalizedRequestedAction !== undefined &&
          !sameAutomationDestination(
            automationActionDestination(normalizedRequestedAction),
            automationActionDestination(activity.action),
          );
        const keepsGlobalOwner =
          !effectiveGlobal &&
          normalizedRequestedAction !== undefined &&
          isGlobalPipelineAutomationAction(activity.action);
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
        const capturedContext =
          (bindsExecutionContext && !keepsGlobalOwner) ||
          (recapturesInstallContext &&
            isContextOwnedInstall(request.installedFrom))
            ? callerContext === undefined
              ? await captureBackgroundExecutionContext()
              : serializeWorkspaceContext(callerContext)
            : undefined;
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
        if (
          trusted.releasesOwnedPipeline &&
          !(await trusted.releasesOwnedPipeline.release())
        )
          return { ok: false, error: WORKFLOW_RELEASE_FAILED };
        const stored = cloneStoredActivity(activity);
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
        endCreditsHold(activity, file.recentRuns);
        const usageResumeEnabledValueChanged =
          usageResumeAction !== undefined &&
          (request.enabled !== undefined || sharedUpdateRebinds) &&
          activity.enabled !== effectiveEnabled;
        if (request.enabled !== undefined || sharedUpdateRebinds) {
          activity.enabled = effectiveEnabled;
          if (effectiveEnabled) delete activity.disabledReason;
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
        if (agentEditor === null) delete activity.agentAuthor;
        else if (agentEditor)
          activity.agentAuthor = {
            ...agentEditor,
            turnOrigin: strictestOrigin(
              agentEditor.turnOrigin ?? 'unknown',
              activity.agentAuthor
                ? (activity.agentAuthor.turnOrigin ?? 'unknown')
                : 'local',
            ),
          };
        else if (
          trusted.personEditor &&
          request.action !== undefined &&
          activity.agentAuthor
        )
          activity.agentAuthor = {
            ...activity.agentAuthor,
            turnOrigin: 'local',
          };
        activity.updatedAt = nextActivityUpdateTime(activity.updatedAt);
        notePersonUpdated(
          stored,
          activity,
          request,
          trusted,
          regeneration.saved?.workflowHash,
        );
        const writer = scheduleWriteAuthor(trusted);
        const savedWorkflow = regeneration.saved?.workflowHash;
        notePersonSave(stored, activity, request, trusted, {
          byAgent:
            writer?.actor.kind !== 'person' && writer?.actor.kind !== 'system',
          workflow:
            savedWorkflow === undefined
              ? workflowNow(activity)
              : { hash: savedWorkflow },
        });
        recordScheduleWrite(
          stored,
          activity,
          writer,
          automationActionWithCurrentWorktreeReferences,
        );
        if (scheduleActionOrNameChanged || request.enabled !== undefined) {
          activity.nextRunAt = nextRunForEnabledActivity(
            activity,
            file.recentRuns,
            new Date(),
            { preserveExistingCronNextRun: false },
          );
        }
        if (!activity.enabled) {
          delete activity.nextRunAt;
        }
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
          assertSchedulePress(request, stored.updatedAt);
          await this.writeFile(file, {
            kind: 'update',
            activityId: activity.id,
          });
        } catch (error) {
          const index = file.activities.indexOf(activity);
          if (index !== -1) file.activities[index] = stored;
          if (error instanceof UnconfirmedAutomationCommit) throw error;
          await trusted.releasesOwnedPipeline?.restore();
          if (editedPipeline !== undefined && takenBack !== undefined)
            await restoreUserPipelinePersonAuthored(editedPipeline, takenBack);
          throw error;
        }
        regeneration.written = true;
        if (clearArtifactRepublish || grantActionChanged)
          this.grantGenerations.set(activity.id, Symbol());
        if (usageResumeAction) this.usageResumeEditTokens.set(activity, {});
        if (usageResumeEnabledValueChanged)
          this.usageResumeEnabledChanged.add(activity.id);
        if (startsTargeting !== undefined)
          await markSharedWorkflowPage(file.activities, startsTargeting);
        await reconcileInstalledPipelineOwner(file.activities, activity);
        this.surfaces?.onChange?.(await contextSnapshot(file));
        if (request.installedFrom !== undefined) {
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
          !nextRunForEnabledActivity(requested, file.recentRuns, new Date()))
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
          error: ACTIVITY_RUNNING_DELETE_MESSAGE,
        };
      }
      const index = file.activities.findIndex(
        (entry) => entry.id === request.id,
      );
      if (index === -1) return { ok: false, error: 'Activity not found.' };
      await assertAutomationContext(file.activities[index], callerContext);
      const cloudRefusal = await this.deleteCloudRecord(file.activities[index]);
      if (cloudRefusal !== null) return { ok: false, error: cloudRefusal };
      const keep = keptWorkflowPipeline(
        file.activities,
        file.activities[index],
        request.keepPipeline === true,
      );
      if (keep?.refusal) return { ok: false, error: keep.refusal };
      const target = file.activities[index];
      const owned = ownedPipelineId(target);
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
      if (
        handoff === undefined &&
        owned !== undefined &&
        (keep !== undefined ||
          isSharedByOtherSchedules(file.activities, target, owned)) &&
        !(await releaseOwnedPipeline(target, owned, keep?.lastScheduleValues))
      )
        return { ok: false, error: WORKFLOW_RELEASE_FAILED };
      if (
        keep !== undefined &&
        owned === undefined &&
        !(await keepLastScheduleValues(
          keep.pipelineId,
          keep.lastScheduleValues,
        ))
      )
        return { ok: false, error: WORKFLOW_RELEASE_FAILED };
      const storedSuccessor =
        successor === undefined ? undefined : cloneStoredActivity(successor);
      const storedRuns = file.recentRuns;
      const storedHistory = file.removedScheduleHistory;
      if (successor !== undefined) {
        successor.installedFrom = structuredClone(target.installedFrom);
        if (target.publicInstallContext !== undefined)
          successor.publicInstallContext = target.publicInstallContext;
        else delete successor.publicInstallContext;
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
      if (successor !== undefined) registerAutomationInstall(successor);
      await this.cleanUpDeletedActivity(activity);
      await deleteOwnedPipeline(activity);
      return { ok: true, activity: cloneActivity(activity) };
    });
  }

  private async cleanUpDeletedActivity(
    activity: ScheduledActivity,
  ): Promise<void> {
    unregisterAutomationInstall(activity.id, activity.installedFrom);
    await removeAutomationCapabilityPackageInstall(activity.id).catch(
      () => undefined,
    );
    await this.archive.deleteActivityArchive(activity.id).catch((error) => {
      logMainProcessError(
        'Failed to delete orphaned automation run archive',
        error,
      );
    });
  }

  private async deleteWorkflowPage(
    file: AutomationsFile,
    requested: ScheduledActivity,
    pipelineId: string,
    authorize: ((activity: ScheduledActivity) => Promise<boolean>) | undefined,
    callerContext: WorkspaceContext | undefined,
    provenance: WorkflowProvenanceAuthor | null,
  ): Promise<AutomationMutationResponse> {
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
      if (pipelineStore.getStoredPipelineBySource('user', pipelineId).success)
        return { ok: false, error: WORKFLOW_DELETE_FAILED };
    }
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
      const removeOwed = (): Promise<void> =>
        this.enqueueMutation(async () => {
          if (
            pipelineStore.getStoredPipelineBySource('user', pipelineId).success
          )
            return;
          const current = await this.ensureFile();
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
          if (unresolved)
            throw new CanopyOperationError({
              kind: 'unavailable',
              message:
                'Could not tell whether a schedule still runs the deleted workflow.',
              retry: { kind: 'never' },
            });
        });
      this.retrySettlementLater(
        `workflow-delete:${pipelineId}`,
        removeOwed,
        new Set(targets.keys()),
      );
      throw error;
    }
    return { ok: true, activity: cloneActivity(requested) };
  }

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
      delete converted.targetRequirement;
      carryPersonAuthor(activity, converted, replacement.workflowHash);
      carryPersonSave(activity, converted, replacement.workflowHash);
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
      await repinConvertedPackageInstall(activity, converted);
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
          file.recentRuns,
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
    caller?: {
      readonly agent: true;
      readonly botModeOrigins?: StoredBotModeOrigins;
      readonly starterRecorded?: true;
      readonly turnOrigin?: PipelineTurnOrigin;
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
      if (!firesLocally(activity)) return locationRefusal(activity);
      if (activity.sharedPipelineReview) {
        return {
          ok: false as const,
          error: SHARED_PIPELINE_REVIEW_MESSAGE,
        };
      }
      if (isReviewHeld(activity))
        return { ok: false as const, error: reviewHoldRunMessage(activity) };
      if (this.isActivityHeldFailClosed(file.activities, activity))
        return {
          ok: false as const,
          error: this.stoppedByUnfinishedUndo(file.activities, activity)
            ? SCHEDULE_UNDO_UNFINISHED_MESSAGE
            : SCHEDULE_FAIL_CLOSED_RUN_MESSAGE,
        };
      if (
        isActivityRunning(file, activity.id) ||
        isSendingOneTimeMessage(file, activity)
      ) {
        return {
          ok: false as const,
          error: ACTIVITY_ALREADY_RUNNING_MESSAGE,
        };
      }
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
        refusal = mismatch
          ? backgroundExecutionDeniedMessage('context-mismatch', {
              mismatch,
              stillOn: true,
            })
          : null;
      }
      if (refusal) return { ok: false as const, error: refusal };
      if (this.isActivityHeldFailClosed(file.activities, activity))
        return { ok: false as const, error: SCHEDULE_FAIL_CLOSED_RUN_MESSAGE };
      let releaseTarget = reserveAutomationTargetStart(activity.action);
      let startedRunId: string | undefined;
      try {
        const now = new Date().toISOString();
        const run = this.createRun(activity, now, 'manual', executionContext);
        const waitedFor =
          activity.action.type === 'worktree_pipeline' &&
          dueAt(activity) <= Date.parse(now)
            ? activity.nextRunAt
            : undefined;
        if (waitedFor !== undefined) {
          let slot: { release(): void };
          try {
            slot = getResourceMonitorService().reservePipelineExecutionStart(
              scheduleSlotId(run.id),
            );
          } catch (error) {
            releaseTarget();
            return { ok: false as const, error: getErrorMessage(error) };
          }
          releaseTarget = this.releaseWithSlot(releaseTarget, slot);
          this.waitingForSlot.delete(activity.id);
          advanceOccurrence(activity, activity, waitedFor, new Date(now));
        }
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
    if (agentRun)
      this.agentRunNows.set(prepared.runId, {
        botModeOrigins: caller.botModeOrigins,
        starterRecorded: caller.starterRecorded,
        turnOrigin: caller.turnOrigin,
      });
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
        if (!this.owesCompletion(prepared.runId)) throw error;
        run = await this.heldRun(prepared.activityId, prepared.runId);
        if (!run) throw error;
      }
      if (!run) return { ok: false, error: 'Run was not found.' };
      if (run.status === 'skipped' && run.skipReason === undefined)
        return {
          ok: false,
          error: run.error ?? 'This workflow could not run.',
        };
      return { ok: true, run: cloneRun(run) };
    } finally {
      this.agentRunNows.delete(prepared.runId);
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

  async botScheduleIds(botId: string): Promise<string[]> {
    return this.enqueueMutation(async () => {
      const ids: string[] = [];
      for (const activity of (await this.ensureFile()).activities)
        if (await this.belongsToBot(activity, botId)) ids.push(activity.id);
      return ids;
    });
  }

  async botRunsElevatedRoutine(botId: string): Promise<boolean> {
    return this.enqueueMutation(() => this.findsElevatedRoutine(botId));
  }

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
          return { failure };
        }
      },
    );
    if ('failure' in turn) throw turn.failure;
    return turn;
  }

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
        activity.updatedAt = nextActivityUpdateTime(activity.updatedAt);
        changed = true;
      }
      if (changed) await this.persistAndNotify(file);
      return names;
    });
  }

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
        activity.nextRunAt = nextRunForEnabledActivity(
          activity,
          file.recentRuns,
          now,
        );
        if (!activity.enabled) delete activity.nextRunAt;
        activity.updatedAt = nextActivityUpdateTime(activity.updatedAt);
        this.enabledIntentRevisions.set(id, enabledIntentRevision + 1);
        changed = true;
      }
      if (changed) await this.persistAndNotify(file);
    });
  }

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
          activity.nextRunAt = nextRunForEnabledActivity(
            activity,
            file.recentRuns,
            now,
          );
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
      const generation = this.startGeneration;
      const wasScheduling = this.scheduling;
      const stoppedSince = (): boolean =>
        generation !== this.startGeneration ||
        (wasScheduling && !this.scheduling);
      const daemonBusy = await readDaemonBusyChats(
        await this.enqueueMutation(async () =>
          dueSessionPromptTargets(await this.ensureFile(), now.getTime()),
        ),
      );
      if (stoppedSince()) return { status: 'done', unconfirmed };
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
        const live = new Set(this.liveRunIds());
        const waitingBefore = new Set(this.waitingForSlot);
        this.waitingForSlot.clear();
        let slotsFull = false;
        const lockedProviders = new Set(
          USAGE_HOLD_PROVIDERS.filter(
            (provider) => getProviderUsageLockState(provider).locked,
          ),
        );
        try {
          for (const activity of inDueOrder(file.activities)) {
            if (
              only &&
              !only.has(activity.id) &&
              !waitingBefore.has(activity.id)
            )
              continue;
            if (this.memoryReleaseSlots.has(activity.id)) continue;
            if (
              this.memoryReleaseReading !== undefined &&
              memoryHoldIsCurrent(activity)
            )
              continue;
            if (!activity.enabled || !firesLocally(activity)) {
              if (dropStaleUsageWait(activity)) changed = true;
              if (dropStaleMemoryHold(activity)) changed = true;
              if (dropStaleWorkflowLimitWait(activity)) changed = true;
              if (dropStaleCreditsHold(activity)) changed = true;
              continue;
            }
            const saved = activity.nextRunAt;
            activity.nextRunAt = nextRunForEnabledActivity(
              activity,
              file.recentRuns,
              now,
            );
            if (activity.nextRunAt !== saved) changed = true;
            if (dropStaleUsageWait(activity)) changed = true;
            if (dropStaleMemoryHold(activity)) changed = true;
            if (dropStaleWorkflowLimitWait(activity)) changed = true;
            if (
              activity.memoryHold !== undefined &&
              !isMemoryHoldActive() &&
              recordMemoryHold(
                activity,
                false,
                activity.memoryHold.scheduledFor,
                now,
              )
            )
              changed = true;
            if (dropStaleCreditsHold(activity)) changed = true;
            const scheduledFor = activity.nextRunAt;
            if (!scheduledFor || Date.parse(scheduledFor) > now.getTime()) {
              continue;
            }
            if (activity.sharedPipelineReview) {
              sharedReviewPass(activity, activity, scheduledFor, now);
              changed = true;
              continue;
            }
            if (hasRunForOccurrence(file, activity.id, scheduledFor)) {
              advanceOccurrence(activity, activity, scheduledFor, now);
              changed = true;
              continue;
            }
            if (isUsageResumeAction(activity.action)) {
              const createdAt = Date.parse(activity.createdAt);
              if (
                usageResumeExpired(createdAt, now.getTime()) ||
                (!isActivityRunning(file, activity.id) &&
                  !isScheduledPromptTargetBusy(activity.action, daemonBusy))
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
              isScheduledPromptTargetBusy(activity.action, daemonBusy)
            ) {
              if (
                recordMemoryHold(
                  activity,
                  isMemoryHoldActive(),
                  scheduledFor,
                  now,
                )
              )
                changed = true;
              continue;
            }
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
            if (this.isActivityHeldFailClosed(file.activities, activity)) {
              if (!this.stoppedByUnfinishedUndo(file.activities, activity))
                continue;
              const run = this.createRun(
                activity,
                scheduledFor,
                triggerForScheduledOccurrence(activity, scheduledFor, now),
              );
              run.status = 'failure';
              run.completedAt = new Date().toISOString();
              run.error = SCHEDULE_UNDO_UNFINISHED_MESSAGE;
              file.recentRuns.unshift(run);
              initialRunsToArchive.push(run);
              file.recentRuns = trimRecentRuns(file.recentRuns);
              this.applyRunResult(activity, run);
              advanceOccurrence(activity, activity, scheduledFor, now);
              changed = true;
              continue;
            }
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
            const heldOn =
              lockedProviders.size === 0
                ? undefined
                : await this.usageHoldFor(activity, lockedProviders);
            if (recordUsageWait(activity, heldOn, scheduledFor, now))
              changed = true;
            if (heldOn !== undefined) continue;
            const memoryHeld = isMemoryHoldActive();
            if (recordMemoryHold(activity, memoryHeld, scheduledFor, now))
              changed = true;
            if (memoryHeld) continue;
            if (this.isActivityHeldFailClosed(file.activities, activity))
              continue;
            const trigger = triggerForScheduledOccurrence(
              activity,
              scheduledFor,
              now,
            );
            if (isActivityRunning(file, activity.id)) {
              if (holdingRunBlocks(file.recentRuns, activity.id, live))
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
              advanceOccurrence(activity, activity, scheduledFor, now);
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
              if (activity.action.type === 'worktree_pipeline') {
                const slot = slotsFull
                  ? null
                  : tryHoldExecutionSlot(scheduleSlotId(run.id));
                if (slot === null) {
                  slotsFull = true;
                  this.waitingForSlot.add(activity.id);
                  if (recordWorkflowLimitWait(activity, scheduledFor, now))
                    changed = true;
                  continue;
                }
                releaseTarget = this.releaseWithSlot(releaseTarget, slot);
              }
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
              advanceOccurrence(activity, activity, scheduledFor, now);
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
          this.discardLiveState();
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
          await this.applyUsageResumeChecks(
            usageChecks,
            qualified,
            stoppedSince,
          ),
        );
      }
      this.lastDueCheckFailureKey = null;
    } catch (error) {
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

  private async awaitUsageLockStartOnce(): Promise<void> {
    this.usageLockStart ??= whenProviderUsageLockStarted();
    await this.usageLockStart;
  }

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

  private releaseWithSlot(
    releaseTarget: () => void,
    slot: { release(): void },
  ): () => void {
    return (): void => {
      releaseTarget();
      slot.release();
      notifyExecutionSlotFreed();
    };
  }

  private wakeWaitingForSlot(): void {
    if (this.slotWakeQueued || this.waitingForSlot.size === 0) return;
    this.slotWakeQueued = true;
    this.inBackground(
      Promise.resolve().then(async () => {
        this.slotWakeQueued = false;
        if (
          this.scheduling &&
          this.waitingForSlot.size > 0 &&
          hasFreeExecutionSlot()
        )
          await this.runDueCheck(new Set(this.waitingForSlot));
      }),
    );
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

  async armBotUsageChecksForSetting(): Promise<void> {
    if (!this.scheduling) {
      this.botUsageArmRetry = true;
      return;
    }
    await this.armBotUsageChecks();
  }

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

  async wakeUsageResumeChecksIfClear(provider: string): Promise<void> {
    await this.awaitUsageLockStartOnce();
    if (
      (provider === 'claude' || provider === 'codex') &&
      !getProviderUsageLockState(provider).locked
    ) {
      const woken = await this.wakeUsageResumeChecks(provider);
      if (!this.scheduling) for (const id of woken) this.startupWoken.add(id);
      else if (woken.size > 0) await this.runDueCheck(woken);
    }
  }

  private memoryHeldActivityIds(): Promise<string[]> {
    return this.enqueueMutation(async () => {
      const file = await this.ensureFile();
      return file.activities
        .filter((activity) => memoryHoldIsCurrent(activity))
        .map((activity, index) => ({
          id: activity.id,
          index,
          scheduledFor: activity.memoryHold?.scheduledFor ?? '',
        }))
        .sort(
          (a, b) =>
            a.scheduledFor.localeCompare(b.scheduledFor) || a.index - b.index,
        )
        .map((held) => held.id);
    });
  }

  private async releaseMemoryHeldActivities(generation: number): Promise<void> {
    const release = ++this.memoryReleaseGeneration;
    const current = (): boolean =>
      release === this.memoryReleaseGeneration &&
      generation === this.startGeneration &&
      !isMemoryHoldActive();
    this.memoryReleaseReading = release;
    let held: string[];
    try {
      held = await this.memoryHeldActivityIds();
    } finally {
      if (this.memoryReleaseReading === release)
        this.memoryReleaseReading = undefined;
    }
    if (!current()) return;
    this.memoryReleaseSlots = new Set(held);
    try {
      for (const [index, id] of held.entries()) {
        if (index > 0) {
          while (this.dueCheckRunning && current())
            await delayUnref(MEMORY_RELEASE_POLL_MS);
          await delayUnref(MEMORY_RELEASE_STAGGER_MS);
        }
        if (!current()) return;
        this.memoryReleaseSlots.delete(id);
        await this.runDueCheck(new Set([id]));
      }
    } finally {
      if (release === this.memoryReleaseGeneration)
        this.memoryReleaseSlots.clear();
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
    stoppedSince: () => boolean = () => false,
  ): Promise<DueAutomationRun[]> {
    const daemonBusy = await readDaemonBusyChats(
      checks.map(({ action }) => sessionPromptTarget(action)),
    );
    if (stoppedSince()) return [];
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
            nextRunForEnabledActivity(activity, file.recentRuns, now) !==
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
              isScheduledPromptTargetBusy(activity.action, daemonBusy) ||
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
            advanceOccurrence(candidate, candidate, check.scheduledFor, now);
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
    const stored = missedOccurrenceRuns(
      activity,
      dispatchedScheduledFor,
      now,
      targetForActivity(activity),
    );
    for (const run of stored) await this.archive.appendRun(run);
  }

  private nativeDispatchCommitGuard(
    activities: readonly ScheduledActivity[],
    activity: ScheduledActivity,
  ): ChatSendBeforeCommitCheck {
    const { scheduleIds, pipelineIds } = relatedScheduleHoldScope(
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

  private stoppedByUnfinishedUndo(
    activities: readonly ScheduledActivity[],
    activity: ScheduledActivity,
  ): boolean {
    const { scheduleIds, pipelineIds } = relatedScheduleHoldScope(
      activities,
      activity,
    );
    return isHeldByUnfinishedUndo(activities, scheduleIds, pipelineIds);
  }

  private isActivityHeldFailClosed(
    activities: readonly ScheduledActivity[],
    activity: ScheduledActivity,
  ): boolean {
    const { scheduleIds, pipelineIds } = relatedScheduleHoldScope(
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
    let ifCommandRan = false;
    let started: ScheduledActivity | undefined;
    let startAsked = false;
    try {
      const file = await this.ensureFile();
      const storedActivity = file.activities.find(
        (entry) => entry.id === activityId,
      );
      if (!storedActivity) throw new Error('Activity not found.');
      started = storedActivity;
      const holdScope = relatedScheduleHoldScope(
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
        ? cloneStoredActivity(storedActivity)
        : storedActivity;
      if (backgroundExecutionContextEnabled()) {
        const run = file.recentRuns.find((entry) => entry.id === runId);
        activity.executionContext = run?.executionContext;
      }

      await this.refuseRetiredChatSchedule(activity);

      if (activity.action.type === 'worktree_pipeline') {
        const refusal = await pipelineDefinitionRecoveryRefusal(
          activity.action.pipelineId,
        );
        if (refusal) throw new Error(refusal.error);
      }

      if (backgroundExecutionContextEnabled())
        await this.authorizeBackgroundRun(activityId, runId, activity);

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
          assertCurrentScheduleStartAllowed(activity.id);
          result = await runAutomationIfCommand({
            command: activity.ifCommand,
            signal: gateAbort.signal,
          });
          if (!controller.signal.aborted)
            assertCurrentScheduleStartAllowed(activity.id);
        } finally {
          unregisterHoldAbort();
          controller.signal.removeEventListener('abort', forwardCancel);
          this.ifCommandAbortHandlers.delete(abortIfCommand);
        }
        ifCommandRan = true;
        const mayDispatch =
          !controller.signal.aborted &&
          (await this.closeCancellableWindow(activityId, runId));
        if (!mayDispatch) {
          return await this.readCurrentRun(activityId, runId);
        }
        ifCommandOutput = truncateIfCommandOutput(result.stdout);
        ifCommandError = truncateIfCommandOutput(result.stderr);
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
        ifCommandOutput = truncateIfCommandOutput(parsedOutput.output);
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
              message: ifCommandKeyUsedMessage(parsedOutput.idempotencyKey),
              skipReason: 'idempotency',
              ifCommandOutput,
              ifCommandError,
            });
          }
        }
      }

      startAsked = true;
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
      if (error instanceof AutomationRunEndUnsaved) throw error;
      if (error instanceof UsageResumeTargetBusyError) {
        return await this.completeRun(activityId, runId, {
          status: 'skipped',
          message: error.message,
          ...(manual
            ? {}
            : error.binding
              ? { rearmBinding: error.binding }
              : { rearmTimed: { enabledIntentRevision } }),
        });
      }
      if (error instanceof ScheduledWorkflowRefusal && !ifCommandRan) {
        return await this.completeRun(activityId, runId, {
          status: 'skipped',
          message: error.message,
          ...(ifCommandOutput === undefined ? {} : { ifCommandOutput }),
        });
      }
      if (
        !(error instanceof SharedPipelineReviewRequiredError) &&
        !(error instanceof AutomationRunFailure) &&
        !(error instanceof PairedScheduleRefusal) &&
        !isPairedRunRefusal(error) &&
        !(error instanceof UsageResumeRefusedError) &&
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
        ...(started &&
        (!startAsked || error instanceof AutomationRunFailure) &&
        ownsItsWorkflow(started)
          ? { result: { delivery: 'not_sent' as const } }
          : {}),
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

  private async executeActionOnceServiceAnswers(
    activityId: string,
    runId: string,
    enabledIntentRevision: number,
    activity: ScheduledActivity,
    ifCommandOutput: string | undefined,
    manual: boolean,
  ): Promise<NonNullable<ScheduledActivityRun['result']>> {
    const generation = this.startGeneration;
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
        (!stored.enabled && stored.schedule.kind !== 'one_time') ||
        (this.enabledIntentRevisions.get(activityId) ?? 0) !==
          enabledIntentRevision ||
        !isDeepStrictEqual(stored.action, action)
      )
        throw error;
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

  private async completeRun(
    activityId: string,
    runId: string,
    outcome: RunOutcome,
    owed = false,
  ): Promise<ScheduledActivityRun | null> {
    if (
      outcome.status === 'skipped' &&
      (outcome.rearmBinding || outcome.rearmTimed)
    )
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
      if (activity && answer.activity) {
        Object.assign(
          activity,
          pickSettledFields(answer.activity as unknown as ScheduledActivity),
        );
        if (answer.activity.failureStreakStartedAt === undefined)
          delete activity.failureStreakStartedAt;
      }
      this.holdStoreRevision(answer.revision);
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

  private async completeRearmedRun(
    activityId: string,
    runId: string,
    outcome: RunOutcome,
    owed = false,
  ): Promise<ScheduledActivityRun | null> {
    return this.enqueueMutation(async () => {
      if (!owed && this.owesCompletion(runId))
        return await this.heldRun(activityId, runId);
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
              if (outcome.status === 'skipped' && outcome.rearmTimed)
                this.rearmBusyTimedResume(
                  activity,
                  archived,
                  outcome.rearmTimed.enabledIntentRevision,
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
            if (outcome.status === 'skipped' && outcome.rearmTimed)
              this.rearmBusyTimedResume(
                activity,
                run,
                outcome.rearmTimed.enabledIntentRevision,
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

  private async markRunAwaitingWorkflow(
    activityId: string,
    runId: string,
    executionId: string,
    dispatched: {
      result: NonNullable<ScheduledActivityRun['result']>;
      ifCommandOutput?: string;
      ifCommandError?: string;
    },
    owed = false,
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
      if (early && earlyOutcome) this.earlyEndRuns.set(executionId, runId);
      try {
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
      if (this.earlyCreditPauses.has(executionId)) {
        try {
          await this.holdLinkedRunForCredits(file, run);
          this.earlyCreditPauses.delete(executionId);
        } catch (error) {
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

  async holdForCreditsPausedWorkflow(executionId: string): Promise<void> {
    await this.enqueueMutation(async (): Promise<void> => {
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
        this.discardLiveState();
        throw error;
      }
      this.earlyCreditPauses.delete(executionId);
    });
  }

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

  private async holdLinkedRunForCredits(
    file: AutomationsFile,
    run: ScheduledActivityRun,
  ): Promise<void> {
    const activity = file.activities.find(
      (entry) => entry.id === run.activityId,
    );
    if (
      !activity ||
      run.manual ||
      scheduleResetSince(activity, run) ||
      hasNewerSuccess(file.recentRuns, run)
    )
      return;
    const executionId = run.result?.pipelineExecutionId;
    const state =
      executionId === undefined ? null : await loadSavedExecution(executionId);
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
    this.noteRunEnded(executionId);
    await this.enqueueMutation(async (): Promise<void> =>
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

  private readonly workflowNotifications = new Map<
    string,
    ScheduledActivityRun | 'reported'
  >();
  private sweepAfterSettlementReload = false;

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
    const refusing =
      outcome.status === 'failure' && state !== null
        ? await refusingExecution(state, loadSavedExecution)
        : undefined;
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
    const activityOfRun = file.activities.find(
      ({ id }) => id === run.activityId,
    );
    const failedSend =
      outcome.status === 'failure' &&
      state !== null &&
      activityOfRun !== undefined &&
      ownedPipelineId(activityOfRun) !== undefined
        ? failedChatSend(state)
        : undefined;
    const error = ended.error ?? failedSend?.error;
    const { delivery: pausedBefore, ...dispatched } = run.result ?? {};
    const settled: ScheduledActivityRun = {
      ...cloneRun(run),
      status: ended.status,
      ...(refusing ? { failureReason: 'no_credits' } : {}),
      completedAt,
      durationMs: Math.max(
        0,
        Date.parse(completedAt) - Date.parse(run.startedAt),
      ),
      ...(error === undefined ? {} : { error }),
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
        : failedSend || pausedBefore
          ? { result: { ...dispatched, ...failedSend?.result } }
          : {}),
    };
    await this.archive.appendRun(settled);
    if (refusal)
      settleRunRepublishRefusal(refusal, run.result?.pipelineExecutionId);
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
    const { lastResult } = activity;
    if (
      activity.schedule.kind === 'one_time' &&
      lastResult &&
      lastResult.unconfirmedSend === undefined
    ) {
      const unconfirmedSend = unconfirmedSendAfter(run, lastResult);
      if (unconfirmedSend)
        activity.lastResult = { ...lastResult, unconfirmedSend };
    }
    setFailureCount(
      activity,
      failures,
      run.completedAt ?? new Date().toISOString(),
    );
  }

  private async applySettledWorkflowRun(
    activity: ScheduledActivity,
    run: ScheduledActivityRun,
    runs: readonly ScheduledActivityRun[],
    billed?: WorkOwner,
    signInProvider?: 'claude' | 'codex' | 'either',
  ): Promise<void> {
    await this.applySettledRunResult(activity, run);
    if (run.status === 'success') {
      if (!hasNewerDispatchedRun(runs, run)) delete activity.creditsHold;
    } else if (
      run.failureReason === 'no_credits' &&
      !run.manual &&
      !scheduleResetSince(activity, run) &&
      !hasNewerSuccess(runs, run)
    ) {
      const held = holdForCredits(
        activity,
        billed ?? refusalBillingOwner(activity, 'chat_reply'),
        new Date(),
        await this.refusedWorkflowRevision(activity, run),
        run.startedAt,
        signInProvider,
      );
      if (held) this.creditsSpendability.forget(creditsWorkOwner(activity));
    }
  }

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

  private async refusedWorkflowRevision(
    activity: ScheduledActivity,
    run: ScheduledActivityRun,
  ): Promise<string | undefined> {
    return (
      this.dispatchedWorkflowRevisions.get(run.id) ??
      (await this.projectWorkflowRevision(activity))
    );
  }

  private async projectWorkflowRevision(
    activity: ScheduledActivity,
  ): Promise<string | undefined> {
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

  async reconcileWorkflowRuns(
    options: { missingEnds?: boolean } = {},
  ): Promise<void> {
    if (!this.startupRunsLoaded) return;
    const runs = (this.file?.recentRuns ?? []).filter(
      automationRunAwaitsWorkflow,
    );
    for (const run of runs) {
      const executionId = run.result?.pipelineExecutionId;
      if (executionId === undefined) continue;
      const missingEnds =
        options.missingEnds === true && !isUnattendedScheduledRun(run);
      try {
        const state = await loadExecutionState(
          executionId,
          join(getDataDir(), 'pipeline-executions'),
        );
        if (state?.status === 'paused' && executionOutOfAiCredits(state))
          await this.holdForCreditsPausedWorkflow(executionId);
        else if (state?.status === 'paused')
          await this.recordPausedChatSend(executionId, true);
        else if (state || missingEnds)
          await this.settleWorkflowRun(executionId, state ?? 'missing');
      } catch (error) {
        logMainProcessError('Failed to read how a workflow ended', error);
      }
    }
  }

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

  private rearmBusyTimedResume(
    activity: ScheduledActivity,
    run: ScheduledActivityRun,
    enabledIntentRevision: number,
  ): void {
    if (
      run.manual ||
      activity.enabled ||
      activity.disabledReason !== undefined ||
      !firesLocally(activity) ||
      activity.schedule.kind !== 'one_time' ||
      activity.action.type !== 'worktree_session_prompt' ||
      activity.action.purpose !== 'usage_limit_resume' ||
      isUsageResumeAction(activity.action) ||
      (this.enabledIntentRevisions.get(activity.id) ?? 0) !==
        enabledIntentRevision
    )
      return;
    const runAt =
      activity.schedule.runAt === run.scheduledFor
        ? new Date(Date.now() + BUSY_USAGE_RESUME_RETRY_MS).toISOString()
        : activity.schedule.runAt;
    activity.schedule = { ...activity.schedule, runAt };
    activity.nextRunAt = runAt;
    activity.enabled = true;
    activity.updatedAt = nextActivityUpdateTime(activity.updatedAt);
  }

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
    const passed = Date.parse(activity.lastScheduledFor ?? '');
    if (!Number.isFinite(passed) || passed < Date.parse(run.scheduledFor))
      activity.lastScheduledFor = run.scheduledFor;
    const unconfirmedSend =
      activity.schedule.kind === 'one_time'
        ? unconfirmedSendAfter(activity.lastResult, run)
        : undefined;
    activity.lastResult = {
      status: run.status,
      completedAt: activity.lastRunAt,
      ...(run.error ? { message: run.error } : {}),
      ...(run.result ? { result: run.result } : {}),
      ...(unconfirmedSend && { unconfirmedSend }),
    };
    if (run.status === 'success' || run.status === 'failure') {
      setFailureCount(
        activity,
        run.status === 'success' ? 0 : activity.failureCount + 1,
        activity.lastRunAt,
      );
    }
    activity.updatedAt = nextActivityUpdateTime(activity.updatedAt);
  }

  private async executeAction(
    activity: ScheduledActivity,
    ifCommandOutput?: string,
    background = false,
    runId: string = randomUUID(),
  ): Promise<NonNullable<ScheduledActivityRun['result']>> {
    const stored = (await this.ensureFile()).activities.find(
      ({ id }) => id === activity.id,
    );
    const agentRunNow = this.agentRunNows.get(runId);
    this.noteStart(
      activity.id,
      agentRunNow === undefined && startsForPersonNow(stored ?? activity),
    );
    if (
      isScheduleHeldFailClosed(activity.id) ||
      this.isActivityHeldFailClosed(
        (await this.ensureFile()).activities,
        activity,
      )
    )
      throw new Error(SCHEDULE_FAIL_CLOSED_RUN_MESSAGE);
    await this.assertTargetCompatibility(activity, true, undefined, background);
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
    const nativeBotRecord = scheduleRunBotRecord(activity, agentRunNow);
    const authorStarterRecorded = nativeBotRecord.botModeOrigins !== undefined;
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
            preferences.appAdvisorThinkingLevel,
            preferences.providerModelConfigDefaults,
          );
        await assertAgentModelAdmission(model, {
          projectId: APP_ADVISOR_PROJECT_ID,
          worktreeId: APP_ADVISOR_WORKTREE_ID,
          executionHarness,
        });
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
        const approvalMode = await this.newChatMode(
          activity,
          agentRunNow,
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
        if (
          action.workEntryId !== undefined &&
          !(await listWorkEntryIds(APP_ADVISOR_PROJECT_ID)).includes(
            action.workEntryId,
          )
        )
          throw new Error(
            `Unknown App Advisor work entry ${action.workEntryId}.`,
          );
        const caller = await automationSendCaller(
          activity,
          {
            projectId: APP_ADVISOR_PROJECT_ID,
          },
          agentRunNow,
        );
        const ids = automationSendIds(runId, 'create', executionHarness);
        const surfaces = this.appAdvisorSurfaces();
        const initialMessage = resolvedPrompt.fileReferences?.length
          ? resolvedPrompt.prompt
          : resolvedPrompt.prompt.trim();
        const automationDispatch = {
          version: 1 as const,
          automationName: activity.name,
          ...automationSharedConnectionWrites(activity),
          presentation: 'foreground' as const,
          executionContext: executionContext ?? 'personal',
          ...(packageOverlay ? { packageOverlay } : {}),
        };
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
        if (
          executionHarness === 'cursor' &&
          !(await isCursorRuntimeAvailable())
        )
          throw new Error('Connect Cursor in Settings to use it in workflows.');
        const pluginSelections = await resolveAutomationPromptPlugins(
          undefined,
          action.plugins,
          action.pluginSelections,
        );
        const approvalMode = await this.newChatMode(
          activity,
          agentRunNow,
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
          await resolveAutomationPromptPlugins(
            await resolveProjectDefaultPluginSelections(action.chatProjectId),
            undefined,
            dispatchPluginSelections,
          ),
          model,
        );
        if (
          action.workEntryId !== undefined &&
          !(await listWorkEntryIds(coworkWorkspaceId)).includes(
            action.workEntryId,
          )
        )
          throw new Error(AUTOMATION_WORK_ENTRY_UNAVAILABLE_MESSAGE);
        const caller = await automationSendCaller(
          activity,
          {
            projectId: coworkWorkspaceId,
          },
          agentRunNow,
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
        const { existingWorktreeId } = action;
        let readyWorktree: ReadyWorktree | null = null;
        let worktreeId: string;
        if (existingWorktreeId === undefined) {
          readyWorktree = await this.createReadyWorktree(action);
          worktreeId = readyWorktree.id;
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
          if (
            executionHarness === 'cursor' &&
            !(await isCursorRuntimeAvailable())
          )
            throw new Error(
              'Connect Cursor in Settings to use it in workflows.',
            );
          const pluginSelections = await resolveAutomationPromptPlugins(
            undefined,
            action.plugins,
            action.pluginSelections,
          );
          const interfaceMode =
            providerType === 'claude' && action.interfaceMode
              ? getPersistedClaudeChatInterfaceMode(action.interfaceMode)
              : undefined;
          const approvalMode = await this.newChatMode(
            activity,
            agentRunNow,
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
            await resolveAutomationPromptPlugins(
              await resolveProjectDefaultPluginSelections(action.workspaceId),
              undefined,
              dispatchPluginSelections,
            ),
            model,
          );
          if (!staysNativeAutomationSend(activity)) {
            const caller = await automationSendCaller(
              activity,
              {
                projectId: action.workspaceId,
                worktreeId,
              },
              agentRunNow,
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
          const newChat = automationSendIds(runId, 'create', executionHarness);
          const { userMessageId } = newChat;
          const beforeCommit = this.nativeDispatchCommitGuard(
            currentActivities,
            activity,
          );
          beforeCommit();
          executionStarted = true;
          const message = {
            projectId: action.workspaceId,
            worktreeId,
            ...(readyWorktree === null ? { chatId: newChat.tabId } : {}),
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
            ...nativeBotRecord,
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
          } satisfies Parameters<typeof sendAutomationInCoreDaemon>[0];
          const sendOptions = {
            sender: 'schedule' as const,
            getWindow: this.surfaces.getMainWindow,
            executionContext: executionContext ?? 'personal',
            beforeCommit,
          };
          const sent = await startAutomationChatInCoreDaemon(
            message,
            sendOptions,
            {
              pluginsInUse: dispatchPluginSelections,
              changesChatSettings: false,
              authorStarterRecorded,
            },
            {
              chatId: newChat.tabId,
              createCommandId: newChat.createTabCommandId,
              inNewWorktree: readyWorktree !== null,
            },
            (options) => {
              const effect = resolveBotEffectTarget({
                projectId: action.workspaceId,
              });
              if (effect.kind !== 'non_bot')
                throw new Error('A schedule cannot start a Bot chat here.');
              return runNonBotEffect(effect.target, () =>
                sendWorktreeChatMessage(message, options),
              );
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
            const shouldDispose =
              (!executionStarted ||
                error instanceof ChatSendCommitRefusedError ||
                isRefusedFirstMessage(error) ||
                isNewChatRemoved(error)) &&
              (await this.readyWorktreeHoldsNoMessages(
                action.workspaceId,
                readyWorktree.id,
              ));
            if (shouldDispose) {
              await this.disposeFailedReadyWorktree(
                action.workspaceId,
                readyWorktree,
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
          currentActivities,
          ifCommandOutput,
          background,
          agentRunNow,
        );
        identity.slotId = scheduleSlotId(runId);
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
        const meaning = savedPipelineTargetMeaning(target, workspace.type);
        if (meaning.kind !== 'new_worktree') {
          if (workspace.type === 'cowork')
            return await this.executeCoworkPipelineAction(
              action,
              workspaceId,
              meaning.kind === 'task' ? meaning.taskId : undefined,
              automationPipelinePackage,
              executionContext,
              activity.id,
              activity.targetRequirement,
              identity,
            );
          return await this.executeExistingCheckoutPipelineAction(
            activity,
            action,
            workspace,
            meaning,
            automationPipelinePackage,
            executionContext,
            identity,
          );
        }
        await this.admittedSchedule(activity.id, action, async () => {
          const root = projectRootPipelineCwd(workspace, action.repoId);
          const rootCwd =
            'sourceRepoPath' in root ? root.sourceRepoPath : root.cwd;
          return (await this.resolvePipelineSelection(action, rootCwd ?? ''))
            .pipeline;
        });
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
              workspaceId,
              readyWorktree,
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
        await noteScheduleContinuesRun(
          action.executionId,
          stored ?? activity,
          agentRunNow?.botModeOrigins,
        );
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
          if (!this.surfaces)
            throw new Error('Automations service is not configured.');
          const { readUsageLimitedChats } =
            await import('../lib/usage-limited-chats-registry');
          const target = {
            projectId: action.workspaceId,
            worktreeId: action.worktreeId,
            chatId: action.chatId,
          };
          const createdAt = Date.parse(activity.createdAt);
          const gate = isUsageResumeAction(action)
            ? action.usageResumeInterruption
            : undefined;
          const recorded = await readUsageLimitedChats(true).catch(
            (error: unknown) => {
              logMainProcessWarn(
                'A scheduled resume could not read its interrupted chat',
                error,
              );
              if (
                !Number.isFinite(createdAt) ||
                (!gate && usageResumeExpired(createdAt, Date.now()))
              )
                throw new Error(
                  'The scheduled resume could not be dispatched.',
                );
              throw new UsageResumeTargetBusyError(
                gate,
                !background,
                'The interrupted chat could not be checked, so nothing was sent.',
              );
            },
          );
          const current = recorded.find(
            (entry) =>
              entry.projectId === target.projectId &&
              isSavedWorktreeReference(
                target.projectId,
                target.worktreeId,
                entry.worktreeId,
              ) &&
              entry.chatId === target.chatId,
          );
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
                      requireClearUsage:
                        background || isBotProjectId(target.projectId),
                      followAccount:
                        background && isBotProjectId(target.projectId),
                      armedBySetting:
                        background &&
                        action.usageResumeArmedBy === 'bot_setting',
                      continueOnly: action.usageResumeArmedBy === 'bot_setting',
                    },
                  }
                : {}),
            },
          );
          if (result.busyTargets?.length) {
            if (!gate && usageResumeExpired(createdAt, Date.now()))
              throw new Error('The scheduled resume could not be dispatched.');
            throw new UsageResumeTargetBusyError(
              gate,
              !background,
              result.busyReason,
            );
          }
          if (result.refusal) throw new UsageResumeRefusedError(result.refusal);
          if (result.resumedCount !== 1)
            throw new Error('The scheduled resume could not be dispatched.');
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
        const turnOverride = withPromptPluginSelections(
          resolvedOverride,
          tabOptions,
          resolvedPrompt.referencedPluginSelections,
        );
        const { approvalMode, pluginSelections } = turnOverride;
        const pluginsInUse = await withMainHostedChatReads(
          {
            projectId: action.workspaceId,
            worktreeId: action.worktreeId,
            chatId: action.chatId,
          },
          () =>
            resolveBackgroundChatPluginSelections(
              pluginSelections ?? tabOptions.pluginSelections,
              {
                projectId: action.workspaceId,
                worktreeId: action.worktreeId,
                chatId: action.chatId,
                accountResolution: 'unattended',
              },
            ),
        );
        await this.authorizePromptPlugins(
          activity,
          {
            projectId: action.workspaceId,
            worktreeId: action.worktreeId,
            chatId: action.chatId,
          },
          pluginsInUse,
          turnOverride.model ?? tabOptions.model,
        );
        const scheduledSender = activity.agentScheduledSend?.provenance.sender;
        if (scheduledSender?.kind === 'project') {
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
          const caller = await automationSendCaller(
            activity,
            {
              projectId: action.workspaceId,
              worktreeId: action.worktreeId,
            },
            agentRunNow,
          );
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
        const message = {
          projectId: action.workspaceId,
          worktreeId: action.worktreeId,
          chatId: action.chatId,
          text: resolvedPrompt.prompt,
          userMessageId: sessionPromptUserMessageId,
          ...(activity.agentScheduledSend
            ? rebindAgentSenderRequest(
                nativeBotRecord.botModeOriginsUnrecorded
                  ? {
                      ...activity.agentScheduledSend,
                      botModeOriginsChecked: undefined,
                    }
                  : activity.agentScheduledSend,
                sessionPromptUserMessageId,
                action.workspaceId,
              )
            : {}),
          initiationSource: 'automation',
          ...nativeBotRecord,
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
        } satisfies Parameters<typeof sendAutomationInCoreDaemon>[0];
        const sendOptions = {
          sender: 'schedule' as const,
          getWindow: this.surfaces.getMainWindow,
          ...(appAdvisorSurfaces ? { appAdvisorSurfaces } : {}),
          ...(turnOverride.resetRuntime
            ? { startsNewSession: true as const }
            : {}),
          executionContext: executionContext ?? 'personal',
          beforeCommit,
        };
        const asks = await isScheduleLimitedToAsk(
          activity,
          agentRunNow?.botModeOrigins,
        );
        const chatFacts = {
          asks,
          pluginsInUse,
          changesChatSettings: changesChatSettings(tabOptions, turnOverride),
          settingsToSave: settingsToSave(tabOptions, turnOverride),
          authorStarterRecorded,
        };
        const savedContext = currentActivities.find(
          ({ id }) => id === activity.id,
        )?.executionContext;
        const startInCoreDaemon = (
          sent: Parameters<typeof sendAutomationInCoreDaemon>[0],
          facts: Parameters<typeof sendAutomationInCoreDaemon>[2],
        ): ReturnType<typeof sendAutomationInCoreDaemon> =>
          activity.agentScheduledSend
            ? sendAgentScheduleInCoreDaemon(
                sent,
                sendOptions,
                facts,
                savedContext,
              )
            : sendAutomationInCoreDaemon(sent, sendOptions, facts);
        if (!(await startInCoreDaemon(message, chatFacts)))
          await sendWorktreeChatMessage(
            asks ? limitedToAsk(message) : message,
            {
              ...sendOptions,
              leftTerminal: async (settings) => {
                const {
                  interfaceMode: _terminal,
                  sdkSessionId: _session,
                  ...own
                } = message;
                void _terminal;
                void _session;
                const sent = { ...own, ...settings };
                const started = await startInCoreDaemon(sent, {
                  ...chatFacts,
                  changesChatSettings: false,
                  settingsToSave: undefined,
                });
                if (started) return undefined;
                return asks ? limitedToAsk(sent) : sent;
              },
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

  private async executeCoworkPipelineAction(
    action: Extract<AutomationAction, { type: 'worktree_pipeline' }>,
    workspaceId: string,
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

  private async executeExistingCheckoutPipelineAction(
    activity: AutomationRunSource,
    action: PipelineAutomationAction,
    workspace: WorktreeProject,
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

  private async admittedSchedule(
    activityId: string | undefined,
    action: PipelineAutomationAction,
    readPipeline: () => Promise<Pipeline>,
  ): Promise<ScheduledActivity | undefined> {
    if (activityId === undefined) return undefined;
    const schedule = (await this.ensureFile()).activities.find(
      (activity) => activity.id === activityId,
    );
    if (schedule === undefined)
      throw new ScheduledWorkflowRefusal(SCHEDULE_REMOVED_MESSAGE);
    if (!madeFromPairedDevice(schedule)) return schedule;
    const refused = await pairedAppRunRefusal(
      schedule,
      action,
      await readPipeline(),
    );
    if (refused !== null) throw new PairedScheduleRefusal(refused);
    return schedule;
  }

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
    const botModeOrigins = unionStoredBotModeOrigins(
      args.identity?.botModeOrigins,
      takeover !== undefined && !takeoverCurrent
        ? takeover.botModeOrigins
        : undefined,
    );
    const webhook = args.identity?.webhook;
    if (
      webhook !== undefined &&
      workflowWebhookDefinitionRevision(
        selection.pipeline,
        workflowBrowserUse(
          selection.pipeline,
          action.pipelineId,
          calledUserPipelineIdsIn,
        ),
      ) !== webhook.definitionRevision
    )
      throw new Error(
        'The workflow changed since the binding was reviewed. Review it again.',
      );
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
    const schedule = await this.admittedSchedule(args.activityId, action, () =>
      Promise.resolve(selection.pipeline),
    );
    let initiator = args.identity?.initiator;
    if (schedule !== undefined && madeFromPairedDevice(schedule))
      initiator = {
        ...(initiator?.kind === 'automation'
          ? initiator
          : { kind: 'automation' as const, automationId: schedule.id }),
        ...(schedule.createdByDeviceId !== undefined && {
          pairedDeviceId: schedule.createdByDeviceId,
        }),
      };
    if (
      createdFromPairedDevice(schedule?.workflowProvenance) &&
      scriptsTakeSuppliedText(selection.pipeline, action.inputs ?? {}, {
        runtime: appActionRuntime(),
        repoPath: args.location.repoPath,
      })
    )
      throw new ScheduledWorkflowRefusal(SCHEDULE_PAIRED_INPUT_MESSAGE);
    const executionId =
      webhook?.executionId ?? (schedule && createPipelineExecutionId());
    if (schedule && executionId !== undefined) {
      const forPerson =
        !webhook &&
        args.identity !== undefined &&
        !args.identity.startedByAgent &&
        startsForPersonNow(schedule);
      this.noteStart(executionId, forPerson);
      if (
        !webhook &&
        initiator?.kind === 'automation' &&
        (forPerson || args.identity?.startedByAgent)
      )
        initiator = {
          ...initiator,
          startedWithoutAgent:
            forPerson && startProofNow(schedule, executionId),
        };
    }
    const result = await startPipelineExecutionFromMain({
      pipeline: selection.pipeline,
      getWindow: this.surfaces.getMainWindow,
      ...(args.identity?.slotId === undefined
        ? {}
        : { slotId: args.identity.slotId }),
      options: {
        ...args.location,
        pipelineId: action.pipelineId,
        ...(executionId === undefined ? {} : { executionId }),
        ...(executionContext === undefined ? {} : { executionContext }),
        ...(args.childPipelineAuthorizations === undefined
          ? {}
          : { childPipelineAuthorizations: args.childPipelineAuthorizations }),
        initiationSource: 'automation',
        ...(initiator === undefined ? {} : { initiator }),
        ...(schedule && { scheduleBots: botsThatMade(schedule) }),
        ...(args.identity
          ? {
              ...(agentOrigin ? { agentOrigin } : {}),
              ...(botModeOrigins === undefined ? {} : { botModeOrigins }),
              turnOrigin: args.identity.turnOrigin,
              ...(args.identity.sendsPersonsMessage && {
                sendsPersonsMessage: args.identity.sendsPersonsMessage,
              }),
              ...(takeover && takeoverCurrent && !agentOrigin
                ? {
                    personTakeover: {
                      pipelineId: takeover.pipelineId,
                      personAuthoredAt: takeover.personAuthoredAt,
                      agentOrigin: takeover.agent.chat,
                      botModeOrigins: takeover.botModeOrigins,
                    },
                  }
                : {}),
            }
          : {}),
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

  private async webhookRunLocation(action: PipelineAutomationAction): Promise<
    | { readonly kind: 'global' }
    | {
        readonly kind: 'checkout';
        readonly cwd: string;
        readonly workspace: WorktreeProject;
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
      if (isTransientFileError(error)) throw error;
      return null;
    }
  }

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

  private async turnOffActivity(activityId: string | undefined): Promise<{
    readonly action?: AutomationAction;
    readonly turnedOff: boolean;
  }> {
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
    return { ...(action && { action }), turnedOff };
  }

  private async refuseRetiredChatSchedule(
    activity: ScheduledActivity,
  ): Promise<void> {
    const action = agentPolicyAction(activity);
    if (action.type !== 'worktree_session_prompt') return;
    const retired = retiredChatScopeReason(
      action.workspaceId,
      action.worktreeId,
    );
    if (retired === null) return;
    await this.turnOffActivity(activity.id);
    throw new AutomationRunFailure(retired, 'access_removed');
  }

  private async rejectBackgroundRun(
    activityId: string | undefined,
    decision: Extract<ResourceContextDecision, { allow: false }>,
    executionContext?: string,
  ): Promise<never> {
    if (decision.transient)
      throw new Error(backgroundExecutionUnavailableMessage());
    const { action, turnedOff } = await this.turnOffActivity(activityId);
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
    throw decision.reason === 'access-removed' ||
      decision.reason === 'context-mismatch'
      ? new AutomationRunFailure(message, 'access_removed')
      : new Error(message);
  }

  async sourcelessScheduleFindsProjectPipeline(
    activity: ScheduledActivity,
  ): Promise<boolean> {
    return (await this.sourcelessScheduleRuns(activity)) === 'project';
  }

  async sourcelessScheduleRuns(
    activity: ScheduledActivity,
    { persistRemovalCleanup = true }: { persistRemovalCleanup?: boolean } = {},
  ): Promise<'project' | 'stored' | 'unknown'> {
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
      const meaning = savedPipelineTargetMeaning(target, workspace.type);
      if (meaning.kind === 'new_worktree' && supportsWorktrees(workspace))
        return 'unknown';
      const checkoutId =
        workspace.type === 'cowork' || target.kind !== 'task'
          ? undefined
          : target.taskId;
      let cwd: string | undefined;
      if (checkoutId) {
        cwd = this.resolveWorktreeCwd(workspace.id, checkoutId, action.repoId);
      } else {
        const root = projectRootPipelineCwd(workspace, action.repoId);
        cwd = 'sourceRepoPath' in root ? root.sourceRepoPath : root.cwd;
      }
      if (!cwd) return 'unknown';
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

  private async resolveExistingWorktreeTarget(
    workspaceId: string,
    existingWorktreeId: string,
  ): Promise<string> {
    const { items } = await readAllSidebarItems();
    const workspace = items.find((item) => item.id === workspaceId);
    if (!workspace) throw new Error('Project not found.');
    if (!supportsWorktrees(workspace)) {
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
    if (!supportsWorktrees(workspace)) {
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
    const checkoutStartCommits = new Map<string, string>();
    let created: ReadyWorktree | null = null;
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
              checkoutStartCommits,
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
              checkoutStartCommits,
              onGitReady,
              onGitFailed,
              onGitSetupSettled,
            });
      if ('needsRepair' in result && result.needsRepair === true) {
        throw new Error('Created worktree requires repair.');
      }
      created = {
        id: result.id,
        createdAt: result.createdAt,
        workspaceType: workspace.type,
        checkoutStartCommits,
      };
      if (lastSetupPhase === 'reserving') {
        lastSetupPhase = result.setupPhase ?? 'reserved';
      }
      await readyPromise;
      return created;
    } catch (error) {
      if (created) {
        await this.disposeFailedReadyWorktree(
          workspaceId,
          created,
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

  private async readyWorktreeHoldsNoMessages(
    workspaceId: string,
    worktreeId: string,
    daemonReadMs = READY_WORKTREE_CHAT_READ_MS,
  ): Promise<boolean> {
    try {
      const late = new Promise<undefined>((resolve) => {
        AbortSignal.timeout(daemonReadMs).addEventListener(
          'abort',
          () => resolve(undefined),
          { once: true },
        );
      });
      const scope = await Promise.race([
        readSessionChatScope(workspaceId, worktreeId, {
          askOnce: true,
        }),
        late,
      ]);
      if (!scope?.daemon) return false;
      if (worktreeHasMainHostedTurn(workspaceId, worktreeId)) return false;
      const { runtimeByChatId, queuedInputsByChatId } = scope.daemon;
      return (
        scope.tabsFile.tabs.every(isChatCountedEmpty) &&
        Object.entries(runtimeByChatId).every(
          ([chatId, { status, queuedMessageIds }]) =>
            SETTLED_CHAT_STATUSES.has(status) &&
            queuedMessageIds.length === 0 &&
            queuedInputsByChatId?.[chatId]?.length === 0,
        )
      );
    } catch {
      return false;
    }
  }

  private async disposeFailedReadyWorktree(
    workspaceId: string,
    worktree: ReadyWorktree,
    setupFailureReason?: WorktreeGitFailedEvent['failureReason'],
  ): Promise<void> {
    if (setupFailureReason === 'storage-unavailable') return;

    const archive =
      worktree.workspaceType === 'single-repo'
        ? archiveSingleRepoWorktree
        : archiveMultiRepoWorktree;
    await archive({
      archiveTrigger: 'internal-rollback',
      sourceAdmission: 'untouched',
      workspaceId,
      worktreeId: worktree.id,
      expectedCreatedAt: worktree.createdAt,
      checkoutStartCommits: worktree.checkoutStartCommits,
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
      activity.nextRunAt = nextRunForEnabledActivity(
        activity,
        normalized.recentRuns,
        now,
      );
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

  async recordPausedChatSend(
    executionId: string,
    paused: boolean,
  ): Promise<void> {
    await this.enqueueMutation(async (): Promise<void> => {
      const file = await this.ensureFile();
      const run = file.recentRuns.find(
        (entry) =>
          automationRunAwaitsWorkflow(entry) &&
          entry.result?.pipelineExecutionId === executionId,
      );
      const activity = file.activities.find(({ id }) => id === run?.activityId);
      if (
        !run?.result ||
        run.result.userMessageId !== undefined ||
        !activity ||
        ownedPipelineId(activity) === undefined
      )
        return;
      if (paused) rememberPausedSend(executionId);
      if ((run.result.delivery === 'paused') === paused) return;
      const { delivery: _before, ...result } = run.result;
      void _before;
      run.result = {
        ...result,
        ...(paused && { delivery: 'paused' as const }),
      };
      await this.archive.appendRun(run);
      await this.persistAndNotify(file);
    });
  }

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
      await this.archive.appendRun(patched);
      const lastResult = activity.lastResult;
      const latest = lastResult?.result?.pipelineExecutionId === executionId;
      if (lastResult && latest) activity.lastResult = { ...lastResult, result };
      if (hotIndex !== -1) file.recentRuns[hotIndex] = patched;
      if (hotIndex !== -1 || latest) await this.persistAndNotify(file);
    });
  }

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
      if (live && automationRunAwaitsWorkflow(hotRun)) continue;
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
      const pending = this.workflowNotifications.get(terminalRun.id);
      if (pending === 'reported') continue;
      if (pending) this.workflowNotifications.set(terminalRun.id, 'reported');
      this.notifyRunWatchers(cloneRun(terminalRun));
    }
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
      return whenRollbackDisabledLoaded().then(() => this.ensureFile());
    }
    if (this.loadingFile) return this.loadingFile;
    const loading = (async (): Promise<AutomationsFile> => {
      await whenRollbackDisabledLoaded();
      const file = await this.readFile();
      this.persistedGrants ??= grantsOf(file.activities);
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
      if (this.settlementRetries.size > 0) {
        for (const [key, owed] of this.settlementRetries)
          this.holdForScheduleEdit(key, owed);
        setTimeout(() => this.drainSettlementRetries(), 0).unref?.();
      }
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
    if (this.committedWrites === writesBefore) this.holdStoreRevision(revision);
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
    settlement?: {
      live: AutomationsFile;
      settled: ScheduledActivityRun;
      notify: boolean;
    },
  ): Promise<void> {
    if (this.storeRevision === undefined)
      throw new Error('Automation state must be loaded before saving.');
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
    if (pendingGrantRevocations.length === 0)
      delete payload.pendingGrantRevocations;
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
      if (settlement && added && error instanceof UnconfirmedAutomationCommit)
        this.sweepAfterSettlementReload = true;
      this.discardLiveState();
      throw error;
    }
    this.holdStoreRevision(committed.revision);
    const publishTo = settlement?.live ?? file;
    if (publishTo === this.file) {
      this.recoveryUnsaved = false;
      this.unsavedUsageResumes = [];
    }
    publishTo.updatedAt = committed.updatedAt;
    if (settlement) {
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
    if (pendingGrantRevocations.length > 0)
      this.inBackground(this.retryGrantRevocations({ force: added }));
    this.committedWrites += 1;
    if (this.committedActivityReaders.size > 0) {
      const activities = payload.activities.map(cloneStoredActivity);
      for (const reader of this.committedActivityReaders)
        reader.activities = activities;
    }
    this.committedProvenance = committedScheduleProvenance(payload);
    dropEndedRollbackHolds(payload.activities);
  }

  async republish(): Promise<void> {
    const file = await this.ensureFile();
    this.surfaces?.onChange?.(await contextSnapshot(file));
  }

  private holdStoreRevision(revision: string | null): void {
    this.storeRevision = revision;
    if (revision === null) return;
    this.heldStoreRevisions.delete(revision);
    this.heldStoreRevisions.add(revision);
    if (this.heldStoreRevisions.size > HELD_STORE_REVISION_LIMIT)
      for (const oldest of this.heldStoreRevisions) {
        this.heldStoreRevisions.delete(oldest);
        break;
      }
  }

  private discardLiveState(): void {
    this.reloadLiveState = true;
    this.file = null;
    this.storeRevision = undefined;
    this.persistedGrants = null;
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
        isTransientReadError(error)
      )
        this.retrySettlementLater(key, retry);
      throw error;
    }
  }

  private retrySettlementLater(
    key: string,
    settle: () => Promise<unknown>,
    schedules?: ReadonlySet<string>,
  ): void {
    if (!this.settlementRetries.has(key) && !this.settlementRetrying.has(key))
      this.settlementRetries.set(key, {
        settle,
        ...(schedules && { schedules }),
      });
  }

  private owesCompletion(runId: string): boolean {
    return [`complete:${runId}`, `unstarted:${runId}`].some(
      (key) =>
        this.settlementRetries.has(key) || this.settlementRetrying.has(key),
    );
  }

  private drainSettlementRetries(): void {
    for (const [key, owed] of this.settlementRetries)
      if (!this.holdForScheduleEdit(key, owed))
        this.startOwedSettlement(key, owed);
  }

  private startOwedSettlement(key: string, owed: OwedSettlement): void {
    if (this.disposing || this.settlementRetrying.has(key)) return;
    this.settlementRetries.delete(key);
    this.heldSettlements.delete(key);
    const attempt: Promise<void> = owed
      .settle()
      .then(
        () => undefined,
        (error: unknown) => {
          this.settlementRetries.set(key, owed);
          logMainProcessError('Failed to settle an automation run', error);
        },
      )
      .finally(() => {
        if (this.settlementRetrying.get(key) === attempt)
          this.settlementRetrying.delete(key);
      });
    this.settlementRetrying.set(key, attempt);
  }

  private holdForScheduleEdit(key: string, owed: OwedSettlement): boolean {
    for (const id of owed.schedules ?? [])
      if (this.scheduleEdits.has(id)) {
        this.heldSettlements.add(key);
        return true;
      }
    return false;
  }

  async whileEditingSchedule<T>(
    id: string,
    edit: () => Promise<T>,
  ): Promise<T> {
    this.scheduleEdits.set(id, (this.scheduleEdits.get(id) ?? 0) + 1);
    try {
      return await edit();
    } finally {
      const others = (this.scheduleEdits.get(id) ?? 1) - 1;
      if (others > 0) this.scheduleEdits.set(id, others);
      else this.scheduleEdits.delete(id);
      for (const key of this.heldSettlements) {
        const owed = this.settlementRetries.get(key);
        if (!owed) this.heldSettlements.delete(key);
        else if (!this.holdForScheduleEdit(key, owed))
          this.startOwedSettlement(key, owed);
      }
    }
  }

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
      logMainProcessError('Failed to notify automation surfaces', error);
    }
  }

  setCloudScheduleRemote(remote: CloudScheduleRemote): void {
    this.cloudRemote = remote;
    this.cloudRecords.clear();
    this.cloudRecordsReadAt = 0;
  }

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
        this.cloudRecordsReadAt = Date.now();
      })
      .finally(() => {
        this.cloudRecordsRead = null;
      });
    this.cloudRecordsRead = read;
    return read;
  }

  setCloudScheduleHost(host: CloudScheduleHost): void {
    this.cloudHost = host;
  }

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
        enabled: false,
        inputs: { ...(action.inputs ?? {}) },
        destination: placed.destination,
        ...(passed !== undefined && Number.isFinite(Date.parse(passed))
          ? { firedThrough: new Date(passed).toISOString() }
          : {}),
      };

      activity.executionLocation = 'cloud';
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

  private async cloudMoveWorkflow(
    action: Extract<AutomationAction, { type: 'worktree_pipeline' }>,
  ): Promise<PipelineScheduleWorkflowInput | { readonly refusal: string }> {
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

  private async undoCloudMove(
    file: AutomationsFile,
    activity: ScheduledActivity,
    stub: AutomationCloudScheduleStub,
    message: string | null,
  ): Promise<AutomationScheduleMoveResponse> {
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
    keepCloudFiredThrough(local, deleted);
    local.nextRunAt = nextRunForEnabledActivity(
      local,
      file.recentRuns,
      new Date(),
      {
        preserveExistingCronNextRun: false,
      },
    );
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
      const local = localRecordFromCloud(
        activity,
        record,
        stub.scheduleId === undefined ? stub.localEnabled : false,
        { restoreLocalDestination: true },
      );
      if (stub.enabling === true || stub.scheduleId === undefined)
        local.enabled = stub.localEnabled;
      keepCloudFiredThrough(local, record);
      local.updatedAt = nextActivityUpdateTime(local.updatedAt);
      local.nextRunAt = nextRunForEnabledActivity(
        local,
        file.recentRuns,
        new Date(),
        {
          preserveExistingCronNextRun: false,
        },
      );
      file.activities[index] = local;
      if (stub.scheduleId !== undefined)
        this.cloudRecords.delete(stub.scheduleId);
      await this.persistAndNotify(file);
      return { ok: true, activity: cloneActivity(local) };
    });
  }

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

  async endCreditsHoldsForPipeline(pipelineId: string): Promise<void> {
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
        this.discardLiveState();
        throw error;
      }
      this.pendingCreditsHoldResets.delete(pipelineId);
    });
  }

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

  private cloudMoveRefusal(
    file: AutomationsFile,
    activity: ScheduledActivity,
  ): string | null {
    if (activity.action.type !== 'worktree_pipeline')
      return CLOUD_SCHEDULE_MESSAGES.notPipeline;
    if (activity.sharedPipelineReview) return CLOUD_SCHEDULE_MESSAGES.review;
    if (isReviewHeld(activity)) return REVIEW_HOLD_MOVE_MESSAGE;
    if (isActivityRunning(file, activity.id))
      return CLOUD_SCHEDULE_MESSAGES.running;
    if (activity.installedFrom?.capabilityPackage)
      return CLOUD_SCHEDULE_MESSAGES.installed;
    if (
      ownsOrchestratorPromptPipeline(activity) ||
      targetsAgentHiddenPipeline(activity)
    )
      return isBotsExperimentEnabled()
        ? CLOUD_SCHEDULE_MESSAGES.bot
        : CLOUD_SCHEDULE_MESSAGES.orchestrator;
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

  async primaryTabFor(
    activityId: string,
    pipelineId?: string,
  ): Promise<AutomationPrimaryTab | null> {
    const file = await this.ensureFile();
    return resolveAutomationPrimaryTab(file.activities, activityId, pipelineId);
  }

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

interface WorkflowDestination {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId?: string;
  readonly base?: true;
}

function resolvedStepValue(
  value: unknown,
  inputs: RunInputs,
): string | undefined {
  if (typeof value !== 'string' || value === '') return undefined;
  const resolved = interpolateKnownInputs(
    value,
    inputs.values,
    inputs.absent,
  ).trim();
  return resolved === '' || resolved.includes('${{') ? undefined : resolved;
}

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

function destinationOf(
  projectId: string | undefined,
  botId: string | undefined,
  taskId: string | undefined,
  chatId: string | undefined,
): WorkflowDestination | undefined {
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
      const env = {
        ...literalEnv(pipeline.env),
        ...literalEnv(job.env),
      };
      const read = (value: unknown): string | undefined =>
        resolvedStepValue(withLiteralEnv(value, env), inputs);
      const project = read(values.project_id) ?? read(values.workspace_id);
      const destination = destinationOf(
        project,
        read(values.bot_id),
        read(values.task_id),
        read(values.chat_id),
      );
      if (destination !== undefined) found.push(destination);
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

function pipelineRunInputs(
  pipeline: Pipeline,
  inputs: Readonly<Record<string, string>>,
): RunInputs {
  const event = scheduleRunEvent(getTriggerTypes(pipeline.on));
  if (event !== 'unsupported') {
    try {
      const declared = normalizePipelineInputs(
        getTriggerInputDefs(pipeline.on, event),
      );
      const values = resolvePipelineInputs(declared, { ...inputs });
      const absent = Object.keys(declared ?? {}).filter(
        (name) => !Object.prototype.hasOwnProperty.call(values, name),
      );
      return { values, absent };
    } catch {}
  }
  return {
    values: { ...triggerInputDefaults(pipeline, event), ...inputs },
    absent: [],
  };
}

interface RunInputs {
  readonly values: Record<string, PipelineInputValue>;
  readonly absent: readonly string[];
}

function inputText(value: PipelineInputValue | undefined): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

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

function isReadableInstalledFrom(value: unknown): boolean {
  if (value === undefined) return true;
  if (!isRecord(value)) return false;
  if (
    value.bundledPipelineLocalId !== undefined &&
    typeof value.bundledPipelineLocalId !== 'string'
  )
    return false;
  if (
    value.capabilityPackage !== undefined &&
    !isRecord(value.capabilityPackage)
  )
    return false;
  if (value.pipelineDependencies !== undefined) {
    if (!Array.isArray(value.pipelineDependencies)) return false;
    for (const dependency of value.pipelineDependencies) {
      if (
        !isRecord(dependency) ||
        typeof dependency.localPipelineId !== 'string'
      )
        return false;
    }
  }
  return true;
}

function bindsPackagedPipeline(
  activity: Pick<ScheduledActivity, 'installedFrom'>,
  pipelineId: string,
): boolean {
  const installedFrom = activity.installedFrom;
  if (!installedFrom || installedFrom.capabilityPackage === undefined)
    return false;
  return (
    installedFrom.bundledPipelineLocalId === pipelineId ||
    (installedFrom.pipelineDependencies?.some(
      (dependency) => dependency.localPipelineId === pipelineId,
    ) ??
      false)
  );
}

async function readPersistedAutomationsStrictly(): Promise<
  ScheduledActivity[] | undefined
> {
  const reply = await readAutomationState().catch(() => undefined);
  if (reply === undefined) return undefined;
  const activities: ScheduledActivity[] = [];
  for (const entry of reply.state?.activities ?? []) {
    if (!isPersistedActivity(entry)) return undefined;
    if (!isReadableInstalledFrom(entry.installedFrom)) return undefined;
    activities.push(entry);
  }
  return activities;
}

export async function automationPackageInstallState(
  pipelineId: string,
): Promise<'installed' | 'not_installed' | 'unknown'> {
  const onDisk = await readPersistedAutomationsStrictly();
  if (onDisk === undefined) return 'unknown';
  if (onDisk.some((activity) => bindsPackagedPipeline(activity, pipelineId)))
    return 'installed';
  const activities = await getAutomationsService().allActivities();
  for (const activity of activities) {
    if (!isReadableInstalledFrom(activity.installedFrom)) return 'unknown';
    if (bindsPackagedPipeline(activity, pipelineId)) return 'installed';
  }
  return 'not_installed';
}

export async function hasEnabledSchedulesForUserPipeline(
  pipelineId: string,
  triggerTypes: readonly string[],
): Promise<boolean> {
  try {
    const onDisk = await readPersistedAutomationsStrictly();
    if (onDisk === undefined) return true;
    const automations = getAutomationsService();
    const activities = await automations.allActivities();
    const candidates = new Map<string, ScheduledActivity>();
    for (const activity of onDisk) candidates.set(activity.id, activity);
    for (const activity of activities) candidates.set(activity.id, activity);
    for (const activity of candidates.values()) {
      const { action } = activity;
      if (
        !activity.enabled ||
        !firesLocally(activity) ||
        action.type !== 'worktree_pipeline' ||
        action.pipelineId !== pipelineId ||
        scheduleTriggerStop(
          triggerTypes,
          activity.agentAuthor !== undefined,
        ) !== undefined
      )
        continue;
      if (action.pipelineSource === 'user') return true;
      if (
        action.pipelineSource === undefined &&
        !(
          isSourcelessProjectSchedule(activity, pipelineId) &&
          (await automations.sourcelessScheduleFindsProjectPipeline(activity))
        )
      )
        return true;
    }
    return false;
  } catch {
    return true;
  }
}

let singleton: AutomationsService | null = null;

export function getAutomationsService(): AutomationsService {
  singleton ??= new AutomationsService();
  return singleton;
}
