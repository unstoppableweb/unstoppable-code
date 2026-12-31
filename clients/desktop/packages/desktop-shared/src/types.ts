import type { CopilotVaultRefusalCode } from './lib/copilot-vault-refusals';
import type { StandardThinkingLevel } from '@canopy/protocol/thinking';
import type { BotGlyph } from '@canopy/protocol/bot-glyph';
import type {
  WorkspaceRepoData,
  WorkspaceConfigFile,
  StandaloneProjectPreset,
  CoworkWorkspaceSettings,
} from '@canopy/core-runtime/node/workspace/workspace-config-types';
import type { CloudCopyAudience } from '@canopy/core-runtime/node/catalog/skill-store/types';
import type {
  ArchivedContainerDiskUsage,
  ArchivedGitChangesSummary,
  ArchivedGitState,
  ArchivedPullRequestCapture,
} from '@canopy/core-runtime/node/archive/io/archived-git-state';
import type {
  MessagingChannelId,
  MessagingChannelListeningPreferences,
  MessagingChannelListeningRequest,
} from '@canopy/protocol/messaging-channels';
import type { WorkflowProvenanceLog } from '@canopy/protocol/pipelines';
import type { RoutedBotModeOrigins } from '@canopy/protocol/bots/bot-mode-origins';
import type { BotModeRunFacts } from '@canopy/protocol/bots/bot-mode-step-block';
import type {
  LiveShareOwnerCommentRequest,
  LiveShareOwnerCommentResult,
  LiveShareOwnerLayoutRequest,
  LiveShareOwnerLayoutResult,
  LiveShareOwnerLayoutWantedResult,
  LiveShareOwnerRequest,
  LiveShareOwnerResult,
  LiveShareOwnerTitlesRequest,
  LiveShareOwnerTitlesResult,
  LiveShareViewerEvent,
  LiveShareViewerRequest,
  LiveShareViewerResult,
} from '@canopy/protocol/live-share';
import type { WorkflowTarget } from '@canopy/pipeline-interop/workflow-target';
import type { AppError } from '@canopy/protocol/app-errors';
import type {
  VoiceCallCapabilities,
  VoiceCallEvent,
} from '@canopy/protocol/remote-control';
import type {
  VoiceHomeSendOutcome,
  VoiceLocalStartResult,
} from './voice-call/local-call';
import type {
  CoreHookSourceOrigin,
  VoiceChatTarget,
} from '@canopy/protocol/canopy-core';
import type {
  VoiceMediaCommand,
  VoiceMediaEvent,
} from './voice-call/media-channels';
import type { CloneJobSnapshot } from '@canopy/protocol/clone-jobs';
import type { BotId } from '@canopy/protocol/chat-targets';
import {
  isLegacyWorkflowArchiveScopeId,
  isWorkflowAssistantScopeId,
  PIPELINE_EDITOR_PROJECT_ID,
  PIPELINE_EDITOR_WORKTREE_ID,
} from '@canopy/protocol/chat-targets';
import type {
  ConfirmedRepositories,
  ProjectDeletionPendingRecovery,
} from '@canopy/protocol/remote-control/shell/project-deletion-discard';
import type { AntigravityModelEntry } from '@canopy/execution-engine/lib/antigravity-models';
import type {
  MemberSuggestedBotsView,
  OrganizationLayerView,
} from './lib/organization-capabilities';
import type { CustomSkillActionFile } from './lib/custom-skill-action-files';
import type {
  ChatLinkDefaultAppRequest,
  ChatLinkDefaultAppResult,
} from './lib/default-app-links';
import type { ProjectsLoadResult } from './workspace-read-revisions';
import type { AssistantMode } from '@canopy/execution-engine/types/assistant-mode';
import type { WorkspaceType } from '@canopy/execution-engine/types/workspace-type';
import type {
  WorkEntryAutoDeleteWorkspaceSnapshot,
  WorkEntryAutoDeleteDisarmRequest,
  WorkEntryAutoDeleteResolveBranchRequest,
} from '@canopy/protocol/work-entry-auto-delete';
import type {
  ArchiveExecutionListResult,
  CanopyErrorPayload,
  CatalogRecommendedConnectorsDismissResult,
  CatalogRecommendedConnectorsListResult,
  RecommendedConnectorScope,
  WorktreeRecoveryFinishParams,
  WorktreeRecoveryFinishResult,
  WorktreeRecoverySetAsideParams,
  WorktreeRecoverySetAsideResult,
  WorktreeRecoveryListParams,
  WorktreeRecoveryListResult,
  WorktreeRecoveryResolveParams,
  WorktreeRecoveryResolveResult,
  CoworkFolderStatus,
  CoworkFolderMissing,
  CoworkUnstartedSend,
  CloudModelChoice,
  CloudModelPreflightResult,
  PipelineSchedule,
  PipelineScheduleDestination,
  DictationModelStatus,
  VoiceModelStatus,
  PublicationCommentListResult,
  PublicationCommentMutationResult,
} from '@canopy/protocol/canopy-core';
import type { ReadAloudEvent } from './voice-call/read-aloud';
import type {
  FeedbackReportContext,
  FeedbackReportError,
  FeedbackReportSubmission,
  FeedbackReportResult,
  FeedbackDiagnosticsSnapshot,
  FeedbackDiagnosticsEntryContent,
  FeedbackCrashReportAvailability,
} from '@canopy/protocol/feedback-report';
import {
  CLAUDE_MODELS,
  OLLAMA_MODELS,
  OLLAMA_MODEL_PREFIX,
  clampThinkingLevelForModel,
  getEffectiveSupportedThinkingLevelsForModel,
  getGatewayModelEntry,
  getModelSource,
  getProviderForModel,
  inferLegacyExecutionHarness,
  isAgentModel,
  isInheritingAgentModel,
  resolveKnownModel,
  resolveModelAlias,
} from '@canopy/execution-engine/model-catalog';
import type {
  ClaudeModelEntry,
  CodexModelEntry,
  ConfiguredModelEntry,
  OllamaModelEntry,
} from '@canopy/execution-engine/model-catalog';
export {
  AGENT_MODELS,
  AI_GATEWAY_MODELS,
  ALL_MODELS,
  CLAUDE_MODELS,
  CODEX_ACCOUNT_MODELS,
  CODEX_MODELS,
  COPILOT_MODELS,
  ANTIGRAVITY_MODELS,
  CURSOR_MODELS,
  DEFAULT_CLAUDE_MODEL,
  DEFAULT_CODEX_MODEL,
  OLLAMA_MODELS,
  OLLAMA_MODEL_PREFIX,
  OPENCODE_MODELS,
  REQUIRED_OLLAMA_CAPABILITIES,
  clampThinkingLevelForModel,
  clearCodexAccountModels,
  findClaudeModelByLabel,
  getAgentModelAvailability,
  getAiGatewayModelEntries,
  getAiGatewayModelEntry,
  getCanonicalCursorModel,
  getCanonicalPickerModel,
  getChatHarnessOptions,
  getConfiguredCursorModelId,
  getConfiguredGatewayId,
  getConfiguredSupportedThinkingLevels,
  getConfiguredSupportedThinkingLevelsMap,
  getCopilotModelEntries,
  getAntigravityModelEntries,
  getCurrentModelHarnessCatalog,
  getCursorModelEntries,
  getCursorModelMappings,
  getCursorModelPolicyIdentity,
  getEffectiveModelContextWindow,
  getEffectiveSupportedThinkingLevelsForModel,
  getExecutionHarnessForModel,
  getGatewayModelEntries,
  getGatewayModelEntry,
  getListedModelContextWindow,
  getModelAliases,
  getModelBillingMetadata,
  getModelContextWindow,
  getModelDescription,
  getModelDisplayName,
  getModelFamily,
  getModelFeatureFlag,
  getModelPickerMappings,
  getModelShowMoreOnly,
  getModelSource,
  getOpenCodeModelEntries,
  getProviderForModel,
  getRemovedGatewayOnlyModelHarness,
  hasGatewayModelRoutes,
  hasDiscoveredAccountModelCatalog,
  hasHydratedGatewayCatalog,
  hasHydratedModelRegistry,
  hasRequiredOllamaCapabilities,
  inferLegacyExecutionHarness,
  initAgentModels,
  initAiGatewayModels,
  initClaudeModels,
  initCodexModels,
  initCopilotModels,
  initAntigravityModels,
  initCursorModels,
  initModelAliases,
  initOllamaModels,
  initOpenCodeModels,
  isAgentModel,
  isBaseModelSelectableForAgent,
  isCodexModel,
  isInheritingAgentModel,
  isOllamaModel,
  isSupportedOllamaModelEntry,
  normalizeCursorIdentity,
  requireProviderForModel,
  resetGatewayCatalogHydrationForTests,
  resolveAgentModelDefinition,
  resolveDefaultChatModel,
  resolveKnownModel,
  resolveModelAlias,
  resolveRuntimeModel,
  setCodexAccountModels,
  stripOllamaModelPrefix,
} from '@canopy/execution-engine/model-catalog';
export type {
  ClaudeModel,
  ClaudeModelEntry,
  CodexAccountModelListEntry,
  CodexModelEntry,
  ConfiguredModelBillingMetadata,
  ConfiguredModelEntry,
  OllamaModelDetails,
  OllamaModelEntry,
  OllamaShowInfo,
  OllamaShowMessageEntry,
} from '@canopy/execution-engine/model-catalog';
export type { CodexModel } from '@canopy/protocol/chat-models';
import { isRecord } from '@canopy/execution-engine/execution-types';
import type {
  AccountChangeResumeReason,
  AgentModelConfig,
  AiGatewayModelEntry,
  AppAdvisorInlineWatcherSetup,
  AppAdvisorWatcherDestination,
  ChatTabPluginSelections,
  GatewayRouteEntry,
  PlanEditSource,
  PluginSelectionTombstones,
  ResourceGroupId,
  ResourceMetadata,
  ResourceProcessKind,
  ScriptStartedEvent,
  TrackedPlanGetRequest,
  TrackedPlanReviewStatus,
  TrackedPlanSource,
  UsageDataPreferences,
  UsageLimitedChatItem,
  UsageLimitedChatTarget,
  WorkspaceOwnerBinding,
  WorkspaceOwnershipTransfer,
} from '@canopy/execution-engine/execution-types';
export {
  DEFAULT_CODEX_APP_SERVER_IDLE_TIMEOUT_MINUTES,
  ORG_PROHIBITABLE_USAGE_DATA_KEYS,
  USAGE_DATA_KEYS,
  buildClaudeThinkingOptions,
  normalizeAgentModelConfig,
} from '@canopy/execution-engine/execution-types';
export type {
  AccountChangeResumeReason,
  AgentModelConfig,
  AiGatewayModelEntry,
  AppAdvisorInlineWatcherSetup,
  AppAdvisorPipelineTerminalStatus,
  AppAdvisorWatcherDestination,
  BrowserResourceMetadata,
  ChatTabPluginSelections,
  ClaudeThinkingSdkOptions,
  CodexPoolResourceMetadata,
  CodexSelectedCapabilityRoot,
  CreateTrackedPlanRequest,
  GatewayRouteEntry,
  OrgProhibitableUsageDataKey,
  PipelineResourceMetadata,
  PlanEditSource,
  PluginSelectionTombstones,
  ResourceGroupId,
  ResourceMetadata,
  ResourceProcessKind,
  ScriptDescriptor,
  ScriptResourceMetadata,
  ScriptStartedEvent,
  TrackedPlanGetRequest,
  TrackedPlanListRequest,
  TrackedPlanReviewStatus,
  TrackedPlanSource,
  UpdateTrackedPlanRequest,
  UsageDataKey,
  UsageDataPolicySnapshot,
  UsageDataPreferences,
  UsageDataProhibitionSource,
  UsageLimitedChatItem,
  UsageLimitedChatTarget,
  WorkspaceOwnerBinding,
  WorkspaceOwnershipTransfer,
} from '@canopy/execution-engine/execution-types';

export { FEEDBACK_REPORT_TYPES } from '@canopy/protocol/feedback-report';
export type { FeedbackReportType } from '@canopy/protocol/feedback-report';
import { REMOTE_IPC_CHANNELS } from '@canopy/protocol/remote-control/channels';
import type { ChatEvent } from '@canopy/agent-transcript/lib/chat-event-output';
import type { CanopyAccountResponse } from '@canopy/protocol/canopy-server';
import type {
  PersonalAiGatewayConfig,
  PersonalAiGatewayUpdate,
} from '@canopy/protocol/model-gateway';
import type { AiGatewayConnectionResult } from '@canopy/protocol/model-gateway/discovery';
import type { AiGatewayKind } from '@canopy/protocol/model-gateway/presets';
import type {
  RemoteControlChatCloudAttachmentRef,
  W5RecoveryApi,
} from '@canopy/protocol/remote-control/shell';
import type {
  FileImageSaveSupport,
  FileSaveOptions,
} from '@canopy/protocol/file-image-save';
export type {
  ClaudeModAdmission,
  SkippedClaudeMod,
} from '@canopy/execution-engine/types/claude-mod-admission';
import type { WorktreeRecoveryRequest } from '@canopy/protocol/remote-control/shell/worktree-recovery';
import type {
  AutoResumeMetadata,
  ProjectDeletionDiscardDescription,
  WorktreeArchiveTypedRefusal,
  WorktreeDiscardDescription,
  WorktreeDiscardResult,
} from '@canopy/protocol/remote-control/shell';
export type {
  ProjectDeletionDiscardDescription,
  WorktreeArchiveTypedRefusal,
  WorktreeDiscardDescription,
  WorktreeDiscardResult,
} from '@canopy/protocol/remote-control/shell';
import type {
  OrchestratorInstructionsDraft,
  RemoteControlAppAdvisorSettings,
  RemoteControlAppAdvisorSettingsSavePayload,
} from '@canopy/protocol/remote-control/shell';
import type { ScriptPreferencesAction } from '@canopy/agent-actions/families/settings/script-preferences';
import type {
  ScriptActionsClient,
  ScriptActionsAddMetadata,
  ScriptActionsContext,
  ScriptActionsAddReceipt,
} from '@canopy/protocol/script-actions';
import type { ProjectReadAction } from './lib/project-reads';
import type { ProjectDiscoveryAction } from './lib/project-discovery';
import type {
  BotAction,
  BotDecisionAction,
  BotMonitorAction,
  BotsProposeAction,
} from './lib/bot-discovery';
import type { InstallSharedAutomationBindings } from './lib/automation-install';
import type { BotProposalsApi, BotsApi } from './lib/bot-proposals';
import type { BotApprovalsApi } from './lib/bot-approvals';
import type { BotWorkApi } from './lib/bot-work';
import type { BotDecisionsApi } from './lib/bot-decision-inbox';
import type { BotSignInsApi } from './lib/bot-sign-ins';
import type {
  ChatCreationAction,
  ChatSendAction,
  ProjectMessageControlAction,
} from './lib/chat-send-actions';
import type { AgentBrowserAction } from '@canopy/agent-actions/families/browser/types';
import type {
  AuthenticatedCloudPageRequest,
  AuthenticatedCloudPageResult,
} from './lib/authenticated-cloud-page-request';
export type {
  AuthenticatedCloudPageRequest,
  AuthenticatedCloudPageResult,
} from './lib/authenticated-cloud-page-request';
import type { AgentSentInfo } from '@canopy/protocol/remote-control/shell/external-agent-sender';
import type { UnifiedEntryRef } from '@canopy/protocol/unified-entry';
import type {
  PlanDetectionRule,
  WorkspacePlanDetectionConfig,
} from '@canopy/protocol/plan-detection';
import type { EditorSetupAction } from '@canopy/agent-actions/families/editor-setup/actions';
import type { CloudChatAction } from '@canopy/agent-actions/families/cloud-chats/actions';
import type { ReleaseNotesEntry } from '@canopy/protocol/release-notes';
import type {
  ClaudeModsGetArgs,
  ClaudeModsState,
  ClaudeModsUpdate,
  ClaudeModsUpdateResult,
} from '@canopy/protocol/claude-mods';
import type {
  ClaudeModSurfaceCommandArgs,
  ClaudeModSurfacePushEvent,
} from '@canopy/protocol/extension-ui';
export type {
  FileIndexingPreferences,
  FileIndexingCustomGlob,
} from '@canopy/protocol/file-indexing';
import type { LabsExperimentsSnapshot } from './lib/labs-experiments';
import type { BackgroundServiceApi } from './lib/background-service-status';
import type { LabsExperimentChoiceRequest } from '@canopy/protocol/experiments';
export type { LabsExperimentsSnapshot } from './lib/labs-experiments';
export type { LabsExperimentChoiceRequest } from '@canopy/protocol/experiments';
import type {
  CodeGraphSnapshotState,
  CodeGraphBuildState,
  CodeGraphReadFailure,
} from './types/code-graph-tools';
export type {
  CodeGraphSnapshotState,
  CodeGraphBuildState,
  CodeGraphReadFailure,
} from './types/code-graph-tools';
import type { WorktreeReplicaState } from './worktree-replica';
import type { AppAdvisorCodeGraphAction } from './types/app-advisor-code-graph';
import type { DataSharingOptInFeature } from '@canopy/protocol/canopy-server';
import type { StarSourceRepositoryResult } from '@canopy/protocol/onboarding';
import type {
  AgentActionError,
  AgentActionErrorCode,
  AgentActionResponse,
  AgentJson,
  AgentWatcherSetupTool,
} from '@canopy/agent-actions';
import type {
  SidebarItemGroupCreationOptions,
  SidebarItemGroupScope,
  SidebarItemGroup,
  SidebarItemGroupColor,
  SidebarItemGroupCreateRequest,
  SidebarItemGroupUpdateRequest,
  SidebarItemGroupMoveItemRequest,
  SidebarItemGroupMoveRequest,
} from '@canopy/protocol/sidebar';
import type {
  ChatAgentSentInfo,
  RemoteControlQuestionControl,
} from '@canopy/protocol/remote-control/shell';
export type { ChatAgentSentInfo } from '@canopy/protocol/remote-control/shell';
import type { OpenCodeConnectionApi } from './types/opencode-connection';
import type { AntigravityRuntimeApi } from './types/antigravity-runtime';
import type { AccountProxyApi } from './types/account-proxy';
export type * from './types/account-proxy';
import type {
  FileAnnotationsApi,
  FileContentRequest,
  FileContentResponse,
  FileDocumentBytesRequest,
  FileDocumentBytesResponse,
  FileIndexEntry,
  FileIndexRequest,
  FilePreviewRequest,
  FilePreviewResponse,
  FileReferenceResolveRequest,
  FileReferenceResolveResponse,
  FileTreeChangeEvent,
  FileTreeDirectoryRequest,
  FileTreeDirectoryResponse,
  FileTreeItemReference,
  FileTreeMutationRequest,
  FileTreeMutationResponse,
  FileTreeRootsRequest,
} from './types/files';
export type * from './types/files';
import type {
  BranchEntry,
  DiffStats,
  DiffStatsBatchRequest,
  DiffStatsRequest,
  GitExecutableInstallProgress,
  GitExecutableStatus,
  MergeWorkspaceScriptsRequest,
} from './types/git';
export type * from './types/git';
import type {
  WorkspaceApplySourceChangesResponse,
  WorkspaceApplySourceChangesTarget,
  WorkspaceApplySourceRepoScriptChange,
  WorkspaceAttachOriginRequest,
  WorkspaceClaudeMdRequest,
  WorkspaceContextSnapshot,
  WorkspaceDriftSummary,
  WorkspaceImportFromRepoRequest,
  WorkspaceInitGitRequest,
  WorkspaceReadinessIssue,
  WorkspaceReadinessIssueCode,
  WorkspaceReferenceRepoStatus,
  WorkspaceReferenceRepoStatusEvent,
  WorkspaceRepairWorktreeRequest,
  WorkspaceRepairWorktreeResponse,
  WorkspaceRequestReferenceRepoRefreshRequest,
  WorkspaceSettingsDataRequest,
  WorkspaceSourceChangesAppliedEvent,
  WorkspaceSourceWarning,
  WorkspaceWorktreeRepairIssue,
  WorktreeBranchChangedEvent,
  WorktreeChatBadgesSummary,
  WorktreeCompatibilitySymlink,
  WorktreeCreationIdentity,
  WorktreeDiscoveryEvent,
  WorktreeDiscoveryRequest,
  WorktreeGitFailedEvent,
  WorktreeHealthCheckRequest,
  WorktreeHealthIssue,
  WorktreeLabelSource,
  WorktreeNeedsRepairEvent,
  WorktreeRepoEntryData,
  WorktreesFileChangedEvent,
} from './types/workspaces';
export type * from './types/workspaces';
export type * from '@canopy/execution-engine/types/secure-storage';
import type {
  CredentialReadFailure,
  CredentialSaveResult,
  SecureStorageDiagnostic,
  SecureStorageFailure,
} from '@canopy/execution-engine/types/secure-storage';
export type {
  OpenCodeConnectionApi,
  OpenCodeConnectionStatus,
} from './types/opencode-connection';
export type {
  AntigravityRuntimeApi,
  AntigravityRuntimeStatus,
} from './types/antigravity-runtime';
import type { ShareTarget } from './lib/skill-share-nudge';
import type {
  SharingArtifactAgentTarget,
  SharingArtifactResolvedTarget,
  SharingBotShareTarget,
} from './lib/sharing-action-schema';
import type {
  AnySharedArtifact,
  AnySharedArtifactGetResult,
  AnySharedArtifactListResult,
  CanopyErrorKind,
  LiveArtifact,
  SHARED_ARTIFACT_ERROR_CODES,
  SharedArtifact,
  SharedArtifactAudienceInput,
  SharedArtifactGetResult,
  SharedArtifactListParams,
  SharedArtifactListResult,
  SharedArtifactPeople,
  SharedArtifactPeopleAddResult,
  SharedArtifactPeopleRemoveResult,
  SharedArtifactTakedownParams,
} from '@canopy/protocol/canopy-core';
import type {
  LiveArtifactOfflineReason,
  LiveArtifactSource,
  LiveArtifactWorkspace,
  SharedArtifactPosterMediaType,
  SharedArtifactSiteRefusalReason,
  SharedArtifactSource,
  SharedArtifactSourceLookup,
} from '@canopy/protocol/shared-artifacts';
export type {
  ShareTarget,
  ShareRequestSource,
  SkillShareNudgeAPI,
  SkillShareNudgeOrigin,
  PendingSkillShareNudge,
  ResolveSkillShareNudgeRequest,
  SkillShareNudgeResolution,
} from './lib/skill-share-nudge';
import type { CopilotConnectionApi } from './types/copilot-connection';
export type {
  CopilotAccount,
  CopilotConnectionApi,
  CopilotConnectionStatus,
  CopilotServiceRepair,
  CopilotServiceRepairCheck,
  CopilotServiceRepairFailure,
  CopilotServiceRepairOutcome,
} from './types/copilot-connection';
import type {
  ProviderCarryoverProvider,
  ProviderCarryoverSummary,
} from './types/provider-carryover';
export type {
  ProviderCarryoverProvider,
  ProviderCarryoverSummary,
} from './types/provider-carryover';
export { isProviderCarryoverProvider } from './types/provider-carryover';
import type { ForeignActivityProjection } from '@canopy/protocol/foreign-activity';
import type {
  AgentDelegationSnapshot,
  ManagedDelegationTreeEntry,
  ManagedDelegationRootEntry,
  ManagedDelegationTranscriptPage,
  ManagedDelegationWorktreeSummary,
  ManagedDelegationLifetimeStatus as ProtocolManagedDelegationLifetimeStatus,
  ManagedDelegationLifetimeChangedEvent as ProtocolManagedDelegationLifetimeChangedEvent,
  AgentDelegationTranscriptItem,
  DelegationWorkspaceChanges,
} from '@canopy/protocol/delegation';
import type { ManagedDelegationMode } from '@canopy/protocol/delegation/discovery';
import type { ManagedDelegationPolicyCatalogResult } from '@canopy/protocol/delegation/model-policy';
export type {
  ManagedDelegationModelPolicy,
  ManagedDelegationPolicyCatalogResult,
} from '@canopy/protocol/delegation/model-policy';
import type {
  CreateMemoryReportResult,
  MemoryDiagnosticsStatus,
} from './types/memory-diagnostics';
import type {
  CrashReportChoice,
  CrashReportDecideResult,
  PendingCrashReports,
} from './types/crash-reports';
import {
  DEFAULT_CODEX_SPEED,
  codexSpeedFastMode,
  readCodexSpeedRecord,
  type CodexSpeed,
} from '@canopy/execution-engine/lib/codex-speed';
import { type CodexContextWindowSetting } from '@canopy/execution-engine/lib/codex-context-window';
import type { CodexSpeedApi } from '@canopy/execution-engine/types/codex-speed-capabilities';
import type { OverlayLayerApi } from './types/overlay-layer';
import type {
  PairedComputersApi,
  RemoteControlApi,
} from './types/remote-control';
import type { BrowserProfileErrorCode } from '@canopy/protocol/browser-profiles';
import type { OrgProjectDeepLinkOpenEvent } from '@canopy/protocol/org-projects';
import type {
  OrganizationInviteResult,
  OrganizationInviteStatus,
  OrganizationOperationRefusal,
  PersonalOrganizationPromotionOutcome,
  PersonalProject,
  PersonalProjectConversionRequest,
  PersonalProjectStatusRequest,
  PersonalProjectOperation,
  SendOrganizationInviteRequest,
  UpgradePersonalOrganizationRequest,
} from '@canopy/protocol/organizations';
import type {
  SettingsErrorPayload,
  SettingsEvent,
  SettingsPaymentHandoffAvailability,
  SettingsPaymentHandoffRequest,
  SettingsPaymentHandoffResult,
  SettingsRoute,
  SettingsSubscriptionScope,
} from '@canopy/protocol/settings';
import type {
  IssueTrackerConnection,
  LedgerEntriesSearchResult,
} from '@canopy/protocol/canopy-core';
import type {
  CostChatRequest,
  CostChatView,
  CostPipelineRunRequest,
  CostRefreshReceipt,
  CostRefreshRequest,
  CostScopeRef,
  CostScopeRequest,
  CostScopeView,
  CostUpdatedEvent,
  CostViewResult,
  PipelineRunCostView,
} from '@canopy/protocol/cost-view';
import type {
  LedgerFeedEntryRequest,
  LedgerFeedPage,
  LedgerFeedRequest,
  LedgerFeedWorkPage,
  LedgerFeedWorkRequest,
  LedgerViewAddRequest,
  LedgerViewChangedEvent,
  LedgerViewEntry,
  LedgerViewEntryRequest,
  LedgerViewOwnerPage,
  LedgerViewOwnersRequest,
  LedgerViewReceipt,
  LedgerViewResult,
  LedgerViewSearchRequest,
  LedgerViewUpdateRequest,
} from '@canopy/protocol/ledger-view';
import type { ConfiguredPromptReference } from '@canopy/protocol/configured-prompt-references';
export type { ConfiguredPromptReference } from '@canopy/protocol/configured-prompt-references';
export type { ChatTurnPhase } from '@canopy/protocol/remote-control/shell';
export type { SendWhileRunning } from '@canopy/protocol/remote-control/shell';
export type {
  QueuedMessageQueueStall,
  QueuedMessageSteerRefusal,
  QueuedMessageWaitingReason,
} from '@canopy/protocol/remote-control/shell';
export type { QueuedMessageRetryBlockedReason } from '@canopy/protocol/remote-control/shell';
export type { SettingsHeldChange } from '@canopy/protocol/remote-control/shell';
import type { OrgProjectSetupProgress } from '@canopy/protocol/org-projects';
import type { LinearTeamKeysResult } from '@canopy/protocol/reference-previews';
import type {
  CoreIntegrationIssueTrackerConnectionConnectParams,
  CoreIntegrationIssueTrackerConnectionConnectResult,
  CoreIntegrationIssueTrackerConnectionDisconnectParams,
  CoreIntegrationIssueTrackerConnectionDisconnectResult,
  CoreIntegrationIssueTrackerConnectionsListResult,
} from '@canopy/protocol/canopy-core';
import type {
  IssueTrackerSearchRequest,
  IssueTrackerSearchResponse,
} from '@canopy/protocol/issue-trackers';
import type {
  SpaceNotificationLevel,
  SpaceNotificationTransition,
} from '@canopy/protocol/space-notifications';
import type { CursorModelEntry } from '@canopy/execution-engine/types/cursor-models';
export { isCursorModel } from '@canopy/execution-engine/lib/cursor-models';
export type { CursorModelEntry } from '@canopy/execution-engine/types/cursor-models';
import type { OpenCodeModelEntry } from '@canopy/execution-engine/types/opencode-models';
export type { OpenCodeModelEntry } from '@canopy/execution-engine/types/opencode-models';
export { isOpenCodeModel } from '@canopy/execution-engine/lib/opencode-models';
import type { CopilotModelEntry } from '@canopy/execution-engine/types/copilot-models';
export { isCopilotModel } from '@canopy/execution-engine/lib/copilot-models';
export type { CopilotModelEntry } from '@canopy/execution-engine/types/copilot-models';
import type { TranscriptPage } from '@canopy/agent-transcript/transcript-storage';
import type {
  LocalMemoryScopeRequest,
  LocalMemoryFileSummary,
  LocalMemoryDocument,
  LocalMemoryReadRequest,
  LocalMemoryDeleteRequest,
  LocalMemoryUpdateRequest,
  LocalMemoryDeleteFileRequest,
  LocalMemoryUpdateFileRequest,
  LocalMemoryConsolidationStatus,
  LocalMemoryRebuildResponse,
  LocalMemorySnapshotSummary,
} from './types/local-memory';
import type {
  MemorySyncAccountRequest,
  MemorySyncConflict,
  MemorySyncConflictAction,
  MemorySyncControlResult,
  MemorySyncHistoryResult,
  MemorySyncPreviewResult,
  MemorySyncSettingsPatch,
  MemorySyncState,
} from './types/memory-sync';
import type {
  CanopyOrgBillingState,
  CanopyOrgEnforcedSettings,
  CanopyServerAccountInfo as ProtocolCanopyServerAccountInfo,
  CanopyServerStatus as ProtocolCanopyServerStatus,
} from '@canopy/protocol/canopy-server';
import type {
  BillingPresentation,
  DesktopBillingDeepLink,
  EntitlementSource,
} from '@canopy/protocol/billing';
import type { ModelLibraryAccess } from '@canopy/protocol/models';
import type { DigestPreferences } from '@canopy/protocol/digests';
import type { AuthDependencyFailure } from '@canopy/protocol/auth-recovery';
import type {
  DeepLinkResolveShareResponse,
  PublicShareSnapshot as ProtocolPublicShareSnapshot,
} from '@canopy/protocol/share-deep-link';
import type { ResolvedCanopyDataDir } from '@canopy/protocol/brand';
import type {
  DesktopSettingsDeepLink,
  DesktopShareDeepLink,
  DesktopShareUpdateRequiredDeepLink,
} from '@canopy/protocol/share-deep-link';
import type {
  SharedWorkspaceTemplateDocument,
  ListWorkspaceTemplateSharesResponse,
  ListWorkspaceTemplateSharesRequest,
  WorkspaceTemplateShareAudience,
  WorkspaceTemplateStarterPrompt,
} from '@canopy/protocol/workspace-templates';
import type { ResourceOwner } from '@canopy/protocol/resource-owner';
import type { ProjectStartPage } from '@canopy/protocol/start-page';
import type {
  AiCreditsBalance,
  AiCreditsSubscription,
  GatewayModelConfig,
  WorkOwner,
} from '@canopy/protocol/llm-gateway';
export {
  GATEWAY_TURN_FAILED_EVENT_TYPE,
  type GatewayTurnFailedEventData,
} from '@canopy/protocol/llm-gateway';
import type {
  AutomationExecutionLocation,
  AutomationShareScope,
  ListSharedAutomationsResponse,
  SharedAutomationDetail,
  SharedAutomationPublicShareInfo,
  SharedAutomationDocument,
  SharedAutomationInstallSource,
  SharedAutomationTargetRequirement,
  ArchiveScheduleTarget,
  ArchiveScheduleImpact,
} from '@canopy/protocol/automations';
import type { CuratedAutomationDetail } from '@canopy/protocol/automation-catalog';
import type {
  ListCuratedAutomationsRequest,
  ListCuratedAutomationsResult,
} from './types/curated-automations';
import type {
  PublicShareVersion,
  ShareOperationResult,
} from '@canopy/protocol/sharing';
import type {
  HarnessAssignmentsApi,
  ModelHarness,
  ModelHarnessAssignmentSnapshot,
} from '@canopy/execution-engine/types/model-harnesses';
import type { WorkspaceLayoutMode } from './types/panel-layout';
import type {
  ChatContextUsageBreakdown,
  ChatContextUsageRequest,
} from './types/chat-context-usage';
export type {
  BuiltinModelCatalogPayload,
  HarnessAssignmentsApi,
  ModelHarness,
  ModelHarnessAssignment,
  ModelHarnessAssignmentSnapshot,
  ModelHarnessInvocation,
  ModelHarnessOverridesFile,
  ModelHarnessSource,
  ResetModelHarnessAssignmentInput,
  SetModelHarnessAssignmentInput,
} from '@canopy/execution-engine/types/model-harnesses';
export { DEFAULT_OLLAMA_HARNESS } from '@canopy/execution-engine/model-harnesses';
export {
  MODEL_FAMILY_IDENTIFIERS,
  type ModelFamilyIdentifier,
  type ModelFamilyMetadata,
} from './model-families';
export {
  MODEL_HARNESS_OVERRIDES_VERSION,
  ModelHarnessPolicyError,
  applyModelHarnessOverrideMutation,
  buildModelHarnessAssignmentSnapshot,
  canonicalizeModelAlias,
  getDefaultModelHarness,
  getEffectiveModelHarness,
  getHydratedModelHarnessAssignment,
  getModelHarnessSource,
  isModelHarness,
  isModelHarnessConfigurable,
  isModelHarnessSource,
  isSyntacticallyValidModelId,
  normalizeModelHarnessOverrides,
  requireEffectiveModelHarness,
  getModelHarnessAssignmentSnapshot,
  initModelHarnessAssignments,
} from '@canopy/execution-engine/model-harnesses';
import type {
  CanopyOrganizationSummary,
  CanopyTeamSummary,
  PipelinePackageRef,
  PipelinePackageEnvironmentRequirement,
  PipelinePackageSummary,
  PipelineShareInstallPin,
  PipelineDependency,
} from '@canopy/protocol/pipelines';
import type { FeatureFlagSnapshot } from '@canopy/protocol/feature-flags';
import {
  PROFILE_ROLES,
  type ProfileRoleId,
} from '@canopy/protocol/plugin-catalog';
import type {
  MemoryFactFeedback,
  MemoryFeedbackRating,
} from '@canopy/protocol/memory';
import type {
  ActivityFileDiffResponse,
  ActivityPanelApi,
  ChangedFileInfo,
  TurnDiffData,
  TurnDiffTreeRef,
} from './types/activity-panel';
import type { GitHubApi, PrStatusData, WorktreePrStatus } from './types/github';
import type {
  GitHubWorkflowJobConclusion,
  GitHubWorkflowRunConclusion,
  GitHubWorkflowRunIntermediateStatus,
} from './types/github-watchers';
import type {
  AppAdvisorWatcherStatus,
  AppAdvisorWatcherSummary,
  AppAdvisorWatcherTarget,
  AppAdvisorWatcherTriggerType,
} from '@canopy/protocol/app-advisor-watchers/watchers';

export type {
  AppAdvisorAutomationRunRuntimeState,
  AppAdvisorGitHubPullRequestWatcherRuntimeState,
  AppAdvisorGitHubWatcherRuntimeState,
  AppAdvisorWatcher,
  AppAdvisorWatcherOwnerDelegate,
  AppAdvisorWatcherRuntimeState,
  AppAdvisorWatcherStatus,
  AppAdvisorWatcherSummary,
  AppAdvisorWatcherTarget,
  AppAdvisorWatcherTriggerType,
} from '@canopy/protocol/app-advisor-watchers/watchers';
import type {
  AgentAuditLinkTarget,
  ObservabilityApi,
  UsageInitiationSource,
} from '@canopy/execution-engine/types/observability';
import type { TerminalApi, TerminalWindowApi } from './types/terminal';
import type { PanelLayoutApi } from './types/panel-layout';
import type {
  WorkspaceAttachmentItem,
  WorkspaceItemsApi,
} from './types/workspace-items';
import type {
  ApprovalDefaults,
  ApprovalMode,
  ApprovalRule,
} from '@canopy/execution-engine/types/approvals';
import type { ApprovalPromptDecision } from '@canopy/protocol/approvals';
import type { ActivationCampaignNavigateEvent } from './types/activation-journey';
import type {
  AutomationsPanelVariant,
  PanelDropEdge,
  PanelKind,
  PanelSplitDirection,
  UsagePanelVariant,
} from '@canopy/protocol/panels';
import type {
  BrowserApi,
  BrowserActionError,
  BrowserActionReceipt,
} from '@canopy/execution-engine/types/browser';
import type { RemoteControlSessionShellState } from '@canopy/protocol/remote-control/shell';
import type {
  RunShareScope,
  SharedRunCommentAnchor,
  SharedRunCommentThreadStatus,
} from '@canopy/protocol/runs';
import type {
  TurnFeedbackRating,
  TurnFeedbackReason,
  TurnFeedbackSummary,
} from '@canopy/protocol/turn-feedback';
import type {
  ScriptDefinition,
  ScriptInputMap,
  ScriptOverrides,
} from './scripts';
import type {
  HookAction,
  HookInputMap,
  HookOverrides,
  HookTriggerName,
} from './hooks';
import type {
  EnvironmentConfigView,
  EnvironmentRuntime,
  LoadEnvironmentConfigResponse,
  SaveEnvironmentConfigResponse,
} from '@canopy/execution-engine/types/user-environment';
import type { ChatModel } from '@canopy/execution-engine/types/chat-models';
import {
  CHAT_ATTACHMENT_PROMPT_KINDS,
  isChatAttachmentPromptKind,
  isVisiblePersistedChatMessage,
} from '@canopy/agent-transcript';
import type {
  AgentProviderType,
  AgentUsage,
  AiCreditsNoBillingSourceState,
  ChatAttachmentPromptContext,
  ChatAttachmentPromptKind,
  ChatInterfaceMode,
  ChatTabUsage,
  ChatWatcherFiredInfo,
  AccountProxySwitchBlock,
  ClaudeModSkippedReason,
  ClaudeModsSkippedEntry,
  ClaudeModsSkippedBlock,
  ClaudeTerminalSyncWarningBlock,
  LlmProviderUsageLimitBannerState,
  CodexAgentCallBlock,
  DelegatedAgentCallBlock,
  CodexAgentState,
  CompactionInfoBlock,
  FileReference,
  PersistedChatBlock,
  PersistedChatMessage,
  TodoItem,
} from '@canopy/agent-transcript';
export type {
  AgentProviderType,
  AgentUsage,
  AiCreditsNoBillingSourceState,
  ChatAttachmentPromptContext,
  ChatAttachmentPromptKind,
  ChatInterfaceMode,
  ChatTabUsage,
  ChatWatcherFiredInfo,
  AccountProxySwitchBlock,
  ClaudeModSkippedReason,
  ClaudeModsSkippedEntry,
  ClaudeModsSkippedBlock,
  ClaudeTerminalSyncWarningBlock,
  LlmProviderUsageLimitBannerState,
  CodexAgentCallBlock,
  DelegatedAgentCallBlock,
  CodexAgentState,
  CompactionInfoBlock,
  FileReference,
  PersistedChatBlock,
  PersistedChatMessage,
  TodoItem,
};
export {
  CHAT_ATTACHMENT_PROMPT_KINDS,
  isChatAttachmentPromptKind,
  isVisiblePersistedChatMessage,
};
import {
  THINKING_UI_OPTIONS,
  isChatThinkingLevel,
  normalizePersistedThinkingLevel,
  normalizeThinkingForUi,
} from '@canopy/execution-engine/thinking';
import {
  formatAgentRouteModelId,
  parseAgentRouteModelId,
} from '@canopy/execution-engine/types/agent-models';
import type { AgentModelRegistryEntry } from '@canopy/execution-engine/types/agent-models';
import type {
  ThinkingLevel,
  ThinkingUiLevel,
} from '@canopy/execution-engine/types/thinking';
import type { ShareablePluginRef } from './types/plugin-refs';
import type { PluginProvider } from '@canopy/execution-engine/types/plugins';
import type {
  PlanDiagramArtifacts,
  PlanCommentAnchorState,
  PlanCommentThread,
  PlanCommentThreadStatus,
} from './types/plan-diagrams';
import type { CodeReviewApi } from './types/code-review';
import type {
  DeferredToolsReloadCancelRequest,
  DeferredToolsReloadAck,
  DeferredToolsReloadEvent,
} from './types/deferred-tools';
import type { CanopyGuestConsent } from './constants/consent';
import type {
  AccountSignInStepRequest,
  DesktopSignInErrorCode,
  DesktopSignInOptions,
} from '@canopy/protocol/canopy-server/desktop-sign-in';
import type {
  ExecutionState,
  ExecutionSummary,
  Pipeline,
  PipelineInfo,
  PipelinePromotedReconciliation,
  PipelineSaveInput,
  SharedPipelineDetail,
  PipelineAgentAuthor,
  PipelineAssetInstallMode,
  PipelinePackageAnalysisSummary,
  PipelinePackageCapabilityOverlay,
  PipelinePackageInvocationDismissal,
  PipelinePackageReadiness,
  PipelinePackageReferenceDismissal,
  StepLogLocator,
} from '@canopy/execution-engine/types/pipeline';
import type {
  AgentArtifactNavigationResponse,
  AppNavigationRequest,
} from './types/agent-artifacts';

export type {
  AgentArtifactCarryByTurn,
  AgentArtifactCarryReceiptV1,
  AgentArtifactNavigationRequest,
  AgentArtifactNavigationResponse,
  AppNavigationRequest,
  AgentArtifactReceiptV1,
  AgentArtifactSuccessResponse,
  AgentArtifactSuccessResult,
  AgentResourceErrorCode,
  AgentResourceRetrySemantics,
  AutomationArtifactReceiptV1,
  BaseAgentArtifactReceiptV1,
  GitHubWorkflowRunArtifactReceiptV1,
  NormalizedAgentArtifactNavigationError,
  NormalizedAgentResourceError,
  PipelineArtifactReceiptV1,
  PipelineRunArtifactReceiptV1,
  SkillArtifactReceiptV1,
  SkillViewerDeepLink,
} from './types/agent-artifacts';

export type { ChatModel } from '@canopy/execution-engine/types/chat-models';

export {
  THINKING_LEVELS,
  THINKING_UI_LEVELS,
  THINKING_UI_OPTIONS,
  encodeThinkingSetting,
  isThinkingSetting,
  isChatThinkingLevel,
  isThinkingLevel,
  normalizePersistedThinkingLevel,
  normalizeThinkingForUi,
} from '@canopy/execution-engine/thinking';

export type {
  ThinkingLevel,
  ThinkingSetting,
  ThinkingUiLevel,
  ThinkingUpdate,
} from '@canopy/execution-engine/types/thinking';

export type {
  PlanAnchor,
  PlanGraphNode,
  PlanGraphNodeKind,
  PlanGraphEdge,
  PlanGraphEdgeKind,
  ParsedPlanGraph,
  LogicNode,
  LogicEdge,
  LogicFlow,
  LogicChange,
  LogicChangeType,
  LogicDiffDiagram,
  DataModelFieldKind,
  DataModelField,
  DataModelEntity,
  DataModelCardinality,
  DataModelRelationship,
  DataModelGraph,
  DataModelChangeTarget,
  DataModelChangeType,
  DataModelEntityChange,
  DataModelFieldChange,
  DataModelRelationshipChange,
  DataModelChange,
  DataModelDiffDiagram,
  DataModelDiffGenerationResult,
  PlanDiagramStatus,
  PlanDiagramArtifact,
  PlanDiagramArtifacts,
  PlanComment,
  PlanCommentAuthor,
  PlanCommentAuthorKind,
  PlanCommentRemoteAuthor,
  PlanCommentAnchor,
  PlanCommentThread,
  PlanCommentThreadStatus,
  PlanCommentAnchorState,
  WirePlanComment,
  WirePlanCommentThread,
} from './types/plan-diagrams';
export {
  PLAN_DIAGRAM_SCHEMA_VERSION,
  isPlanDiagramArtifacts,
  isPlanCommentThreadArray,
  isTrackedPlanData,
  isParsedPlanGraph,
  isLogicDiffDiagram,
  isDataModelDiffDiagram,
  isDataModelDiffGenerationResult,
} from './types/plan-diagrams';

export * from './types/code-review';

export * from '@canopy/execution-engine/types/approvals';
export * from './types/remote-control';
export * from '@canopy/execution-engine/types/stored-secrets';
export * from './types/activation-journey';

export type {
  DeferredResourceKind,
  DeferredToolProvider,
  DeferredToolSearchQuery,
  SearchDeferredToolsInput,
  DeferredToolMatchStatus,
  DeferredToolMatch,
  DeferredToolSearchQueryResult,
  DeferredToolSearchResult,
  LoadDeferredToolsItem,
  LoadDeferredToolsInput,
  DeferredResourceSummary,
  LoadDeferredToolRejectionCode,
  LoadDeferredToolRejection,
  LoadDeferredToolsStatus,
  LoadDeferredToolsResult,
  DeferredToolsSelectionBucket,
  DeferredToolsReloadAdditions,
  DeferredToolsReloadState,
  DeferredToolsReloadFailureOutcome,
  DeferredToolsReloadLifecycle,
  DeferredToolsReloadScopeKey,
  DeferredToolsReloadError,
  DeferredToolsReloadRejectCode,
  DeferredToolsReloadResumeSettings,
  DeferredToolsReloadRequestBase,
  DeferredToolsReloadBeginRequest,
  DeferredToolsReloadFinishRequest,
  DeferredToolsReloadCancelRequest,
  DeferredToolsReloadAck,
  DeferredToolsReloadEvent,
} from './types/deferred-tools';
export {
  DEFERRED_TOOLS_RELOAD_CONTINUATION_TEMPLATE,
  DEFERRED_TOOLS_ENABLE_FAILURE_MESSAGE,
  DEFERRED_TOOLS_RESUME_FAILURE_MESSAGE,
  DEFERRED_RESOURCE_KIND_TO_SELECTION_BUCKET,
  buildDeferredToolsReloadContinuation,
  isTerminalDeferredToolsReloadLifecycle,
} from './types/deferred-tools';

export type {
  InvocableInventoryAPI,
  InvocableInventoryCache,
  InvocableInventoryEnableRef,
  InvocableInventoryEntry,
  InvocableInventoryKind,
  InvocableInventoryProvider,
  ListInvocableInventoryRequest,
  ListInvocableInventoryResponse,
  ResolveInvocableSelectionRequest,
  ResolveInvocableSelectionResponse,
} from '@canopy/execution-engine/types/invocable-inventory';

export type {
  CreateMemoryReportFailureReason,
  CreateMemoryReportResult,
  MemoryDiagnosticsStatus,
  MemoryReportKind,
  MemoryReportSummary,
} from './types/memory-diagnostics';

export type {
  CrashReportChoice,
  CrashReportDecideFailureReason,
  CrashReportDecideResult,
  PendingCrashReport,
  PendingCrashReports,
} from './types/crash-reports';

export type {
  McpHttpAuthHandler,
  McpHttpAuthPreference,
  McpHttpAuthTarget,
  McpPluginHttpAuthTarget,
  McpStandaloneHttpAuthTarget,
} from '@canopy/execution-engine/types/mcp-servers';

export type {
  DefaultEnvironmentKind,
  EnvironmentConfigData,
  EnvironmentConfigView,
  EnvironmentDefinition,
  EnvironmentDefinitionView,
  EnvironmentUsage,
  EnvironmentValue,
  EnvironmentRuntime,
  EnvironmentRuntimeAssignments,
  LoadEnvironmentConfigErrorResponse,
  LoadEnvironmentConfigResponse,
  LoadEnvironmentConfigSuccessResponse,
  PersistedEnvironmentConfigFile,
  PersistedEnvironmentDefinition,
  ResolveEnvironmentRequest,
  ResolvedEnvironment,
  SaveEnvironmentConfigErrorResponse,
  SaveEnvironmentConfigResponse,
  SaveEnvironmentConfigSuccessResponse,
  UserEnvironmentData,
  UserEnvironmentEntry,
  UserEnvironmentEntryView,
  UserEnvironmentUiMode,
  WorkspaceEnvironmentAssignment,
} from '@canopy/execution-engine/types/user-environment';

export * from '@canopy/protocol/remote-control/shell';
export type {
  HostRemoteControlChatFileReference,
  HostRemoteControlChatSendPayload,
  HostRemoteControlEditorFileMentionOption,
} from './types/host-file-references';
export type {
  CanopyOrganizationSummary,
  CanopyTeamSummary,
} from '@canopy/protocol/pipelines';
import {
  PERSONAL_WORKSPACE_CONTEXT,
  isWorkspaceContextState as isProtocolWorkspaceContextState,
} from '@canopy/protocol/workspace-context';
export type {
  WorkspaceContext,
  WorkspaceContextOrganization,
  WorkspaceContextOrganizationRole,
  WorkspaceContextState,
} from '@canopy/protocol/workspace-context';
export {
  PERSONAL_WORKSPACE_CONTEXT,
  isSameWorkspaceContext,
  isWorkspaceContext,
  isWorkspaceContextState,
  parseWorkspaceContext,
  serializeWorkspaceContext,
} from '@canopy/protocol/workspace-context';

import type {
  ModelDefaultsByProvider,
  ModelPreferenceFallback,
  NotificationCategoryMap,
  OS_NOTIFICATION_MACOS_SOUNDS,
  OS_NOTIFICATION_WINDOWS_SOUNDS,
  OllamaConnectionMode,
  PreferencesData,
  ProviderModelSelection,
  SidebarSortMode,
} from '@canopy/protocol/preferences';
import {
  DEFAULT_LOCAL_MEMORY_FALLBACK_MODEL,
  DEFAULT_LOCAL_MEMORY_MODEL,
  DEFAULT_SUMMARY_FALLBACK_MODEL,
  DEFAULT_SUMMARY_MODEL,
} from '@canopy/protocol/preferences';
export {
  DEFAULT_APP_ADVISOR_MODEL,
  DEFAULT_BRANCH_NAMING_MODEL,
  DEFAULT_CLAUDE_SESSION_IDLE_TIMEOUT_MINUTES,
  DEFAULT_COMMIT_GENERATION_MODEL,
  DEFAULT_CREDITS_CODEX_MODEL,
  DEFAULT_CRON_GENERATION_MODEL,
  DEFAULT_HANDOFF_SUMMARY_MODEL,
  DEFAULT_HIDE_ANTHROPIC_NAV,
  DEFAULT_IF_COMMAND_GENERATION_MODEL,
  DEFAULT_LOCAL_MEMORY_FALLBACK_MODEL,
  DEFAULT_LOCAL_MEMORY_MODEL,
  DEFAULT_MCP_HTTP_AUTH_HANDLER,
  DEFAULT_MCP_PROXY_PORT,
  DEFAULT_MODEL,
  DEFAULT_OLLAMA_SERVER_PORT,
  DEFAULT_PIPELINE_ADVISOR_MODEL,
  DEFAULT_PR_GENERATION_MODEL,
  DEFAULT_SUMMARY_FALLBACK_MODEL,
  DEFAULT_SUMMARY_MODEL,
  SAME_AS_DEFAULT_TASK_MODEL,
  createDefaultTaskModelChoices,
} from '@canopy/protocol/preferences';
export {
  AI_CREDITS_ROUTING_MODES,
  ATTRIBUTION_SOURCES,
  CHAT_BILLING_FRAMEWORKS,
  CHAT_ENRICHMENT_MODES,
  COLOR_MODES,
  IN_APP_NOTIFICATION_PLACEMENTS,
  OS_NOTIFICATION_CATEGORY_SOUNDS,
  OS_NOTIFICATION_MACOS_SOUNDS,
  OS_NOTIFICATION_TOP_LEVEL_SOUNDS,
  OS_NOTIFICATION_WINDOWS_SOUNDS,
  SCROLLBAR_BEHAVIORS,
  SIDEBAR_APPEARANCES,
  THEME_NAMES,
  WORKTREE_DIFF_STATS_STYLES,
} from '@canopy/protocol/preferences';
export type {
  ActivationQuietHours,
  AiCreditsRoutingMode,
  AppAdvisorProjectAgentAccess,
  AppAdvisorProjectAgentAccessMode,
  AttributionSourceId,
  BranchDisplayMapping,
  BranchDisplayMappingSettings,
  BranchNamePrefixMode,
  BrowserSearchEngine,
  ChatBillingFramework,
  ChatEnrichmentMode,
  CodeGraphPreferenceMode,
  CodeGraphPreferences,
  ColorMode,
  DataSharingOptInHistoryEntry,
  FileLabelBucket,
  FileLabelMatcher,
  InAppNotificationPlacement,
  InAppNotificationPreferences,
  LastActiveContext,
  LegacyPlanModeChecklistInput,
  ModelDefaultsByProvider,
  ModelFallbackRow,
  ModelFallbackStatus,
  ModelPreferenceFallback,
  NativeAccountProvider,
  NativeProviderAccountRecord,
  NotificationCategoryMap,
  OllamaConnectionMode,
  OsNotificationCategorySound,
  OsNotificationCategorySoundMap,
  OsNotificationPreferences,
  OsNotificationTopLevelSound,
  PlanDetectionPreferences,
  PrInstructionMode,
  PreferencesData,
  ProjectOwnerContext,
  PromotionalNotificationCategory,
  PromotionalNotificationPreferences,
  ProviderModelSelection,
  ScrollbarBehavior,
  SidebarAppearance,
  SidebarSortMode,
  TaskModelChoices,
  TelemetrySharingPreferences,
  TelemetrySharingVisibility,
  ThemeName,
  WindowBounds,
  WorktreeDiffStatsStyle,
} from '@canopy/protocol/preferences';

import type {
  OrgProjectCatalogSnapshot,
  OrgProjectMoveErrorCode,
  OrgProjectPreference,
  OrgRepositoryOwnerLookup,
} from '@canopy/protocol/org-projects';
export type {
  OrgProjectCatalogSnapshot,
  OrgProjectMoveErrorCode,
  OrgProjectPreference,
  OrgProjectSummary,
  OrgRepositoryOwnerLookup,
} from '@canopy/protocol/org-projects';

export const WORKSPACE_CONTEXT_CHANGE_REASONS = [
  'switch',
  'account-change',
  'departed',
  'organizations',
] as const;
export type WorkspaceContextChangeReason =
  (typeof WORKSPACE_CONTEXT_CHANGE_REASONS)[number];

export function isWorkspaceContextChangeReason(
  value: unknown,
): value is WorkspaceContextChangeReason {
  return (
    typeof value === 'string' &&
    WORKSPACE_CONTEXT_CHANGE_REASONS.some((reason) => reason === value)
  );
}

export function isWorkspaceContextSnapshot(
  value: unknown,
): value is WorkspaceContextSnapshot {
  return (
    isProtocolWorkspaceContextState(value) &&
    (!('messageOwner' in value) ||
      value.messageOwner === undefined ||
      typeof value.messageOwner === 'string') &&
    (!('messageOwnerEnrichedFrom' in value) ||
      typeof value.messageOwnerEnrichedFrom === 'string') &&
    (!('identityGeneration' in value) ||
      (typeof value.identityGeneration === 'number' &&
        Number.isSafeInteger(value.identityGeneration) &&
        value.identityGeneration >= 0)) &&
    (!('guestGeneration' in value) ||
      (typeof value.guestGeneration === 'number' &&
        Number.isSafeInteger(value.guestGeneration) &&
        value.guestGeneration >= 0)) &&
    (!('accountEpoch' in value) ||
      (typeof value.accountEpoch === 'number' &&
        Number.isInteger(value.accountEpoch) &&
        value.accountEpoch >= 0))
  );
}

export interface WorkspaceContextBroadcast extends WorkspaceContextSnapshot {
  reason: WorkspaceContextChangeReason;
}

export interface SetWorkspaceContextRequest {
  context: WorkspaceContext;
  expectedRevision?: number;
}

export interface IssueTrackerConnectionsApi {
  list(
    providerId: string,
  ): Promise<CoreIntegrationIssueTrackerConnectionsListResult>;
  connect(
    request: CoreIntegrationIssueTrackerConnectionConnectParams,
  ): Promise<CoreIntegrationIssueTrackerConnectionConnectResult>;
  disconnect(
    request: CoreIntegrationIssueTrackerConnectionDisconnectParams,
  ): Promise<CoreIntegrationIssueTrackerConnectionDisconnectResult>;
}

export interface ReferencePreviewApi {
  linearTeams(): Promise<LinearTeamKeysResult>;
}

export interface WorkspaceContextApi {
  get(): Promise<WorkspaceContextSnapshot>;
  set(request: SetWorkspaceContextRequest): Promise<WorkspaceContextSnapshot>;
  onChanged(callback: (state: WorkspaceContextBroadcast) => void): () => void;
}

export type OrgProjectCatalogError =
  | 'unavailable'
  | 'offline'
  | 'access-changed';

export interface DesktopOrgProjectCatalogSnapshot extends OrgProjectCatalogSnapshot {
  stale: boolean;
  error: OrgProjectCatalogError | null;
  repositoriesRefresh?: 'failed' | 'not-connected';
}

export interface OrgProjectsListRequest {
  context: WorkspaceContext;
}

export interface OrgProjectsRefreshRequest {
  context: WorkspaceContext;
  force?: boolean;
  repositories?: boolean;
}

export interface OrgProjectsSetPreferenceRequest {
  context: WorkspaceContext;
  projectId: string;
  preference: OrgProjectPreference;
}

export interface OrgProjectRelationship {
  projectId: string;
  personalWorkspaceId: string;
}
export type OrgProjectLinksUnknownReason =
  | 'catalog-unavailable'
  | 'context-changed'
  | 'credentials-unavailable'
  | 'inventory-unavailable'
  | 'remote-unavailable';
export type OrgProjectLinksListResult =
  | { status: 'resolved'; links: OrgProjectRelationship[] }
  | { status: 'unknown'; reason: OrgProjectLinksUnknownReason };
export interface OrgProjectLinksDecideRequest extends OrgProjectRelationship {
  decision: 'dismiss' | 'view';
}

export interface LedgerApi {
  searchEntries(
    request: LedgerViewSearchRequest,
  ): Promise<LedgerViewResult<LedgerEntriesSearchResult>>;
  getEntry(
    request: LedgerViewEntryRequest,
  ): Promise<LedgerViewResult<LedgerViewEntry>>;
  addEntry(
    request: LedgerViewAddRequest,
  ): Promise<LedgerViewResult<LedgerViewReceipt>>;
  updateEntry(
    request: LedgerViewUpdateRequest,
  ): Promise<LedgerViewResult<LedgerViewReceipt>>;
  listOwners(
    request: LedgerViewOwnersRequest,
  ): Promise<LedgerViewResult<LedgerViewOwnerPage>>;
  onEntriesChanged(
    callback: (event: LedgerViewChangedEvent) => void,
  ): () => void;
  searchFeed(
    request: LedgerFeedRequest,
  ): Promise<LedgerViewResult<LedgerFeedPage>>;
  getFeedEntry(
    request: LedgerFeedEntryRequest,
  ): Promise<LedgerViewResult<LedgerViewEntry>>;
  listFeedWork(
    request: LedgerFeedWorkRequest,
  ): Promise<LedgerViewResult<LedgerFeedWorkPage>>;
}

export interface CostApi {
  getScope(request: CostScopeRequest): Promise<CostViewResult<CostScopeView>>;
  getChat(request: CostChatRequest): Promise<CostViewResult<CostChatView>>;
  getPipelineRun(
    request: CostPipelineRunRequest,
  ): Promise<CostViewResult<PipelineRunCostView>>;
  refresh(
    request: CostRefreshRequest,
  ): Promise<CostViewResult<CostRefreshReceipt>>;
  watchScope(scope: CostScopeRef): () => void;
  onUpdated(callback: (event: CostUpdatedEvent) => void): () => void;
}

export interface OrgProjectConvertWorkspaceRequest {
  workspaceId: string;
  organizationId: string;
  projectId: string;
}
export interface OrgProjectConvertMultiRepoWorkspaceRequest {
  workspaceId: string;
  organizationId: string;
}
export interface OrgProjectConvertCoworkWorkspaceRequest {
  workspaceId: string;
  organizationId: string;
}
export interface OrgProjectMoveRequest {
  workspaceId: string;
  organizationId: string;
}
export type OrgProjectMoveResult =
  | {
      ok: true;
      workspaceId: string;
      organizationId: string;
      projectId: string;
    }
  | {
      ok: false;
      code: OrgProjectMoveErrorCode;
      organizationProjectId?: string;
    };
export interface OrgProjectMoveBackToPersonalRequest {
  workspaceId: string;
}
export type OrgProjectConversionErrorCode =
  | 'disabled'
  | 'workspace-not-found'
  | 'workspace-unreadable'
  | 'unsupported-workspace'
  | 'not-personal'
  | 'project-unavailable'
  | 'project-already-bound'
  | 'repository-mismatch'
  | 'member-project-limit'
  | 'repository-unavailable'
  | 'busy'
  | 'offline'
  | 'conversion-failed'
  | 'previously-converted';
export type OrgProjectMoveBackErrorCode =
  | 'workspace-not-found'
  | 'workspace-unreadable'
  | 'not-converted'
  | 'busy'
  | 'release-failed'
  | 'activity-return-failed';
export type OrgProjectConversionResult =
  | {
      ok: true;
      workspaceId: string;
      owner: WorkspaceOwnerBinding;
      ownershipTransfer: WorkspaceOwnershipTransfer;
    }
  | {
      ok: false;
      code: OrgProjectConversionErrorCode;
      organizationProjectId?: string;
    };
export type OrgProjectMoveBackResult =
  | {
      ok: true;
      workspaceId: string;
      ownershipTransfer: WorkspaceOwnershipTransfer;
    }
  | { ok: false; code: OrgProjectMoveBackErrorCode };
export interface OrgProjectOwnershipChangedEvent {
  workspaceId: string;
  organizationId: string;
  projectId: string;
  owner: 'organization' | 'personal';
}

export type OrgMemberFolderRefusalReason =
  | 'inside-repo'
  | 'linked-worktree'
  | 'multi-repo'
  | 'already-org-project'
  | 'overlaps-project'
  | 'app-data-folder'
  | 'no-access'
  | 'ambiguous'
  | 'unreadable'
  | 'outside-organization';

export interface OrgMemberFolderRepository {
  host: 'github.com';
  owner: string;
  name: string;
}

export interface InspectOrgMemberFolderRequest {
  organizationId: string;
  path: string;
}

export type OrgRepositoryOwnerRequest =
  | { path: string; remoteUrl?: undefined }
  | { remoteUrl: string; path?: undefined };

export type OrgMemberFolderInspection =
  | { kind: 'cowork' }
  | {
      kind: 'code';
      target: 'new' | { projectId: string; projectName: string };
      repository: OrgMemberFolderRepository | null;
      personalWorkspaceId?: string;
    }
  | {
      kind: 'multi-repo';
      repositoryCount: number;
      personalWorkspaceId?: string;
    }
  | {
      kind: 'refused';
      reason: OrgMemberFolderRefusalReason;
      repositories?: string[];
    };

export interface CreateOrgMemberCodeProjectRequest {
  creationKey?: string;
  organizationId: string;
  name: string;
  privateMemory?: boolean;
  folderPath?: string;
  organizationProjectId?: string;
}

export type CreateOrgMemberCodeProjectResult =
  | { ok: true; organizationProjectId: string; localWorkspaceId: string }
  | {
      ok: false;
      code: 'unavailable' | 'create-failed' | 'limit-reached';
      organizationProjectId?: string;
    }
  | { ok: false; code: 'refused'; reason: OrgMemberFolderRefusalReason }
  | {
      ok: false;
      code: 'setup-failed';
      organizationProjectId: string;
      conversionCode?: OrgProjectConversionErrorCode;
    };

export interface CreateOrgMemberMultiRepoProjectRequest {
  organizationId: string;
  name: string;
  privateMemory?: boolean;
  folderPath?: string;
  localWorkspaceId?: string;
}

export type CreateOrgMemberMultiRepoProjectResult =
  | { ok: true; organizationProjectId: string; localWorkspaceId: string }
  | { ok: false; code: 'unavailable' | 'create-failed' | 'limit-reached' }
  | {
      ok: false;
      code: 'refused';
      reason: OrgMemberFolderRefusalReason;
      repositories?: string[];
    }
  | {
      ok: false;
      code: 'setup-failed';
      localWorkspaceId: string;
      conversionCode?: OrgProjectConversionErrorCode;
    };

export type OrgMultiRepoRepositoryCheckRequest = (
  | { workspaceId: string; organizationId?: never }
  | { organizationId: string; workspaceId?: never }
) & {
  repoPaths?: string[];
  remoteUrls?: string[];
};

export type OrgMultiRepoRepositoryEligibility =
  | 'eligible'
  | 'outside'
  | 'neutral';

export type OrgMultiRepoRepositoryCheckResult =
  | { kind: 'not-organization' }
  | {
      kind: 'checked';
      organizationName: string;
      repositories: Record<string, OrgMultiRepoRepositoryEligibility>;
    }
  | { kind: 'failed'; message: string };

export interface OrgProjectSetupFromFolderRequest {
  projectId: string;
  path: string;
}

export interface PersonalOrganizationUpgradeApi {
  inviteStatus(request: {
    organizationId: string;
    email: string;
  }): Promise<OrganizationInviteStatus | OrganizationOperationRefusal>;
  promote(
    request: UpgradePersonalOrganizationRequest,
  ): Promise<
    PersonalOrganizationPromotionOutcome | OrganizationOperationRefusal
  >;
  invite(request: {
    organizationId: string;
    invite: SendOrganizationInviteRequest;
  }): Promise<OrganizationInviteResult | OrganizationOperationRefusal>;
  listProjects(): Promise<{ projects: PersonalProject[] }>;
  convert(
    request: PersonalProjectConversionRequest,
  ): Promise<PersonalProjectOperation>;
  status(
    request: PersonalProjectStatusRequest,
  ): Promise<PersonalProjectOperation | null>;
}

export type AccountOrganizationSettingsResponse =
  | { ok: true; result: unknown }
  | { ok: false; error: SettingsErrorPayload };

export interface AccountOrganizationSettingsApi {
  read(request: {
    accountId: string;
    operation: string;
    input: unknown;
  }): Promise<AccountOrganizationSettingsResponse>;
  write(request: {
    accountId: string;
    operation: string;
    input: unknown;
  }): Promise<AccountOrganizationSettingsResponse>;
  subscribe(request: {
    accountId: string;
    subscriptionId: string;
    scope: SettingsSubscriptionScope;
  }): Promise<AccountOrganizationSettingsResponse>;
  unsubscribe(request: { subscriptionId: string }): Promise<void>;
  onEvent(
    listener: (event: AccountOrganizationSettingsEventMessage) => void,
  ): () => void;
  paymentHandoff(
    request: SettingsPaymentHandoffRequest & { accountId: string },
  ): Promise<SettingsPaymentHandoffResult>;
  paymentHandoffAvailability(request: {
    accountId: string;
  }): Promise<SettingsPaymentHandoffAvailability>;
  onOpenRequest(listener: (route: SettingsRoute) => void): () => void;
  downloadTranscriptFile(request: {
    accountId: string;
    path: string;
    suggestedName: string;
  }): Promise<SettingsTranscriptDownloadResult>;
}

export type SettingsTranscriptDownloadResult =
  | { ok: true; saved: boolean }
  | {
      ok: false;
      reason:
        | 'invalid'
        | 'unauthenticated'
        | 'forbidden'
        | 'not_found'
        | 'gone'
        | 'too_large'
        | 'busy'
        | 'failed';
    };

export interface AccountOrganizationSettingsEventMessage {
  subscriptionId: string;
  event: SettingsEvent;
}

export interface CloudProjectLinkCandidate {
  projectId: string;
  name: string;
  matchedRepositories: number;
  totalRepositories: number;
}

export type CloudProjectLinkOptions =
  | { status: 'linked'; projectId: string; name: string }
  | {
      status: 'choose';
      candidates: CloudProjectLinkCandidate[];
      suggestedProjectId: string | null;
    }
  | {
      status: 'unavailable';
      reason:
        | 'signed-out'
        | 'not-supported'
        | 'sharing-off'
        | 'not-personal'
        | 'workspace-unreadable'
        | 'offline';
    };

export interface CloudProjectLinkRequest {
  workspaceId: string;
  target: { kind: 'existing'; projectId: string } | { kind: 'new' };
}

export type CloudProjectLinkErrorCode =
  | 'unavailable'
  | 'not-personal'
  | 'workspace-unreadable'
  | 'project-unavailable'
  | 'too-many-setups'
  | 'busy'
  | 'offline'
  | 'link-failed';

export type CloudProjectLinkResult =
  | { ok: true; projectId: string }
  | { ok: false; code: CloudProjectLinkErrorCode };

export interface CloudProjectSetupCatalogEntry {
  projectId: string;
  name: string;
  topology: 'single_repo' | 'multi_repo';
  repositoryCount: number;
  state: 'available' | 'setting-up' | 'here' | 'needs-attention';
  errorCode?: CloudProjectSetupErrorCode;
  workspaceId: string | null;
  offeredRepositoryCount: number;
}

export type CloudProjectSetupCatalog =
  | { status: 'ok'; projects: CloudProjectSetupCatalogEntry[] }
  | {
      status: 'unavailable';
      reason: 'signed-out' | 'not-supported' | 'sharing-off' | 'offline';
    };

export interface CloudProjectSetupRepositoryOption {
  repositoryId: string;
  name: string;
  remoteKey: string;
  root: boolean;
}

export type CloudProjectSetupOptions =
  | {
      status: 'ok';
      projectId: string;
      name: string;
      topology: 'single_repo' | 'multi_repo';
      repositories: CloudProjectSetupRepositoryOption[];
      destinationRoot: string | null;
    }
  | {
      status: 'unavailable';
      reason: 'unavailable' | 'offline' | 'project-unavailable';
    };

export interface CloudProjectSetupRequest {
  projectId: string;
  repositoryIds: string[];
  destinationRoot: string;
}

export type CloudProjectSetupErrorCode =
  | 'unavailable'
  | 'already-here'
  | 'busy'
  | 'setup-limit'
  | 'invalid-selection'
  | 'destination-exists'
  | 'needs-credentials'
  | 'clone-failed'
  | 'checkout-blocked'
  | 'checkout-changed'
  | 'workspace-id-in-use'
  | 'project-unavailable'
  | 'offline'
  | 'completion-pending'
  | 'setup-failed';

export type CloudProjectSetupResult =
  | { ok: true; workspaceId: string }
  | { ok: false; code: CloudProjectSetupErrorCode };

export interface CloudProjectSetupProgress {
  projectId: string;
  phase: string;
  state: 'running' | 'done' | 'failed';
  repository?: { index: number; count: number; name: string };
  percent?: number;
  workspaceId?: string;
  errorCode?: CloudProjectSetupErrorCode;
}

export type CloudChatsReconnectResult =
  | { ok: true }
  | {
      ok: false;
      reason: 'disabled' | 'unauthenticated' | 'offline' | 'failed';
    };

export interface CloudChatAttachmentUploadFile {
  name: string;
  mimeType: string;
  bytes: Uint8Array;
}

export interface CloudChatUploadTarget {
  key: string;
  workspaceId: string;
  worktreeId: string;
}

export type CloudChatAttachmentUploadResult =
  | {
      ok: true;
      attachmentId: string;
      attachment: RemoteControlChatCloudAttachmentRef;
    }
  | {
      ok: false;
      reason:
        | 'disabled'
        | 'unauthenticated'
        | 'too_large'
        | 'rejected'
        | 'offline'
        | 'unknown';
      message?: string;
    };

export interface CloudWorkspaceFileUploadRequest {
  workspaceId: string;
  operationId: string;
  replaceFileId?: string;
  expectedVersionId?: string;
  name: string;
  mimeType: string;
  bytes: Uint8Array;
}

export type CloudWorkspaceFileUploadResult =
  | { ok: true; fileId: string }
  | {
      ok: false;
      reason:
        | 'disabled'
        | 'unauthenticated'
        | 'too_large'
        | 'unsupported_type'
        | 'conflict'
        | 'rejected'
        | 'offline'
        | 'unknown';
      message?: string;
    };

export interface CloudChatFileDownloadRequest {
  kind: 'attachment' | 'deliverable' | 'workspace-file';
  id: string;
  filename: string;
}

export type CloudChatFileDownloadResult =
  | { ok: true }
  | {
      ok: false;
      reason:
        | 'canceled'
        | 'disabled'
        | 'unauthenticated'
        | 'not_found'
        | 'rejected'
        | 'offline'
        | 'write_failed';
    };

export type CloudChatFilesWakeResult =
  | { ok: true }
  | {
      ok: false;
      reason:
        | 'disabled'
        | 'rejected'
        | 'not_open'
        | 'refused'
        | 'unauthenticated'
        | 'offline';
    };

export interface CloudReachBackServerView {
  readonly serverId: string;
  readonly configId: string;
  readonly displayName: string;
  readonly enabledTools: readonly string[] | null;
  readonly allowWithoutAsking: readonly string[];
  readonly allowedAt: string;
  readonly unreachable: string | null;
}

export interface CloudReachBackActivityView {
  readonly at: string;
  readonly chat: { readonly id: string; readonly title: string } | null;
  readonly serverId: string;
  readonly configId: string;
  readonly toolName: string | null;
  readonly decision:
    | 'server_not_allowed'
    | 'tool_not_allowed'
    | 'read_only'
    | 'allowed_without_asking'
    | 'asked_allowed'
    | 'asked_denied'
    | 'approval_timeout'
    | 'no_window';
  readonly status: number | null;
}

export interface CloudReachBackAllowRequest {
  readonly expectedAccountId: string;
  readonly serverId: string;
  readonly configId: string;
  readonly displayName: string;
  readonly enabledTools: readonly string[] | null;
  readonly allowWithoutAsking: readonly string[];
}

export type CloudReachBackResult =
  | { readonly ok: true; readonly cloudRemoved?: boolean }
  | {
      readonly ok: false;
      readonly reason: 'disabled' | 'signed_out' | 'rejected' | 'failed';
    };

export interface CloudReachBackApi {
  list(): Promise<readonly CloudReachBackServerView[]>;
  activity(): Promise<readonly CloudReachBackActivityView[]>;
  allow(request: CloudReachBackAllowRequest): Promise<CloudReachBackResult>;
  disallow(serverId: string, configId: string): Promise<CloudReachBackResult>;
}

export interface CloudChatsApi {
  reconnect(): Promise<CloudChatsReconnectResult>;
  uploadAttachment(
    target: CloudChatUploadTarget,
    file: CloudChatAttachmentUploadFile,
  ): Promise<CloudChatAttachmentUploadResult>;
  uploadWorkspaceFile(
    request: CloudWorkspaceFileUploadRequest,
  ): Promise<CloudWorkspaceFileUploadResult>;
  downloadFile(
    target: CloudChatUploadTarget,
    file: CloudChatFileDownloadRequest,
  ): Promise<CloudChatFileDownloadResult>;
  wakeFiles(target: CloudChatUploadTarget): Promise<CloudChatFilesWakeResult>;
}

export interface CloudCopyAnalyzeRequest {
  entryId: string;
  expectedAccountId: string;
}

export type { CloudCopyAudience } from '@canopy/core-runtime/node/catalog/skill-store/types';

export type CloudCopyAnalyzeResult =
  | {
      ok: true;
      analysis: PipelinePackageAnalysisSummary;
      audience: CloudCopyAudience;
    }
  | {
      ok: false;
      reason:
        | 'disabled'
        | 'signed-out'
        | 'account-mismatch'
        | 'unsupported'
        | 'not-found';
    };

export interface CloudCopyApi {
  analyze(request: CloudCopyAnalyzeRequest): Promise<CloudCopyAnalyzeResult>;
}

export interface CloudProjectsApi {
  findLink(workspaceId: string): Promise<CloudProjectLinkOptions>;
  link(request: CloudProjectLinkRequest): Promise<CloudProjectLinkResult>;
  setupCatalog(): Promise<CloudProjectSetupCatalog>;
  setupOptions(projectId: string): Promise<CloudProjectSetupOptions>;
  startSetup(
    request: CloudProjectSetupRequest,
  ): Promise<CloudProjectSetupResult>;
  onSetupProgress(
    listener: (progress: CloudProjectSetupProgress) => void,
  ): () => void;
}

export interface OrgProjectsApi {
  getMemberCodeEligibility(
    organizationId: string,
  ): Promise<'eligible' | 'ineligible'>;
  inspectFolder(
    request: InspectOrgMemberFolderRequest,
  ): Promise<OrgMemberFolderInspection>;
  findRepositoryOwner(
    request: OrgRepositoryOwnerRequest,
  ): Promise<OrgRepositoryOwnerLookup>;
  createMemberCodeProject(
    request: CreateOrgMemberCodeProjectRequest,
  ): Promise<CreateOrgMemberCodeProjectResult>;
  createMemberMultiRepoProject(
    request: CreateOrgMemberMultiRepoProjectRequest,
  ): Promise<CreateOrgMemberMultiRepoProjectResult>;
  checkRepositories(
    request: OrgMultiRepoRepositoryCheckRequest,
  ): Promise<OrgMultiRepoRepositoryCheckResult>;
  setupFromFolder(
    request: OrgProjectSetupFromFolderRequest,
  ): Promise<OrgProjectSetupProgress>;
  linksList(): Promise<OrgProjectLinksListResult>;
  linksDecide(
    request: OrgProjectLinksDecideRequest,
  ): Promise<OrgProjectDeepLinkOpenEvent | null>;
  setupStart(request: {
    projectId: string;
    destinationRoot?: string;
  }): Promise<OrgProjectSetupProgress>;
  setupCancel(request: { projectId: string }): Promise<void>;
  moveWorkspace(request: OrgProjectMoveRequest): Promise<OrgProjectMoveResult>;
  onOwnershipChanged(
    callback: (event: OrgProjectOwnershipChangedEvent) => void,
  ): () => void;
  onSetupProgress(
    callback: (progress: OrgProjectSetupProgress) => void,
  ): () => void;
  list(
    request: OrgProjectsListRequest,
  ): Promise<DesktopOrgProjectCatalogSnapshot>;
  refresh(
    request: OrgProjectsRefreshRequest,
  ): Promise<DesktopOrgProjectCatalogSnapshot>;
}
export type {
  ClientFeatureFlagKey,
  ClientFeatureFlagName,
  ClientFeatureFlagValues,
  FeatureFlagDefaultMode,
  FeatureFlagSnapshot,
  FeatureFlagSnapshotStatus,
} from '@canopy/protocol/feature-flags';
export {
  CLIENT_FEATURE_FLAG_LAUNCHDARKLY_DISABLED_DEFAULTS,
  CLIENT_FEATURE_FLAG_LAUNCHDARKLY_ENABLED_UNAVAILABLE_DEFAULTS,
  CLIENT_FEATURE_FLAGS,
  CLIENT_FEATURE_FLAG_DEFAULTS,
  getClientFeatureFlagDefaultValue,
  getClientFeatureFlagDefaults,
  getDefaultFeatureFlagSnapshot,
  isClientFeatureFlagConfirmedEnabled,
} from '@canopy/protocol/feature-flags';

export { STANDALONE_CHAT_PROJECT_ID } from '@canopy/protocol/chat-targets';
export const DEFAULT_CHAT_PROJECT_ID = 'default';
export const DEFAULT_CHAT_PROJECT_NAME = 'Default';

export { COWORK_HOME_WORKTREE_ID } from '@canopy/protocol/chat-targets';
export type {
  PrimaryChatProtectedOperation,
  PrimaryChatRefusal,
} from '@canopy/protocol/chat-targets';

export {
  DEFAULT_COWORK_WORKSPACE_ID,
  ORG_DEFAULT_COWORK_WORKSPACE_ID_PREFIX,
  defaultCoworkWorkspaceIdForContext,
  isDefaultCoworkWorkspaceId,
  isOrgDefaultCoworkWorkspaceId,
  orgDefaultCoworkWorkspaceId,
} from '@canopy/protocol';

export { LEGACY_DEFAULT_COWORK_WORKSPACE_NAMES } from '@canopy/protocol';

export { PLAN_EXPLORE_CHAT_PROJECT_ID } from '@canopy/protocol/chat-targets';

export { CODE_REVIEW_CHAT_PROJECT_ID } from '@canopy/protocol/chat-targets';

export const CURSOR_APPROVAL_CHECK_PROJECT_ID = 'cursor-approval-check';

export const CLOUD_REACH_BACK_APPROVAL_PROJECT_ID = 'cloud-reach-back';

export { SHARED_CONTAINER_VIEWER_PROJECT_ID } from '@canopy/protocol/chat-targets';

export {
  buildCodeReviewScopeKey,
  parseCodeReviewScopeKey,
  type CodeReviewScopeKeyIdentity,
  type CodeReviewScopeTarget,
} from './lib/code-review-scope';

export { APP_ADVISOR_PROJECT_ID } from '@canopy/protocol/chat-targets';

export const APP_ADVISOR_WORKTREE_ID = 'global';

export { PIPELINE_EDITOR_PROJECT_ID } from '@canopy/protocol/chat-targets';

export { PIPELINE_EDITOR_WORKTREE_ID } from '@canopy/protocol/chat-targets';

export {
  isLegacyWorkflowArchiveScopeId,
  isReadableLegacyWorkflowArchiveScopeId,
  isWorkflowAssistantScopeId,
  LEGACY_WORKFLOW_QUARANTINE_SCOPE_ID,
} from '@canopy/protocol/chat-targets';

export function isPipelineEditorScopeId(worktreeId: string): boolean {
  return (
    worktreeId === PIPELINE_EDITOR_WORKTREE_ID ||
    isWorkflowAssistantScopeId(worktreeId) ||
    isLegacyWorkflowArchiveScopeId(worktreeId)
  );
}

export function isPipelineEditorChatScope(
  projectId: string,
  worktreeId: string,
): boolean {
  return (
    projectId === PIPELINE_EDITOR_PROJECT_ID &&
    isPipelineEditorScopeId(worktreeId)
  );
}

export function isPipelineEditorTurnTarget(
  projectId: string,
  worktreeId: string,
): boolean {
  return (
    projectId === PIPELINE_EDITOR_PROJECT_ID &&
    (worktreeId === PIPELINE_EDITOR_WORKTREE_ID ||
      isWorkflowAssistantScopeId(worktreeId))
  );
}

export type WorkflowChatLocator =
  | { readonly kind: 'user'; readonly pipelineId: string }
  | { readonly kind: 'shared'; readonly remoteId: string }
  | { readonly kind: 'bundled'; readonly pipelineId: string }
  | { readonly kind: 'curated'; readonly pipelineId: string }
  | {
      readonly kind: 'project';
      readonly projectId: string;
      readonly worktreeId: string;
      readonly relativePath: string;
    }
  | { readonly kind: 'draft'; readonly draftKey: string }
  | { readonly kind: 'library' };

export type { StarSourceRepositoryResult };

export interface GitHubCliStatus {
  authenticated: boolean;
  username: string | null;
  error: string | null;
  tokenSource: string | null;
  envOverride: boolean;
  envOverrideName: string | null;
  hasCredentialStoreLogin: boolean;
}

export interface AgentProviderAuthStatus {
  authenticated: boolean;
  accountLabel: string | null;
  detail: string | null;
  error: string | null;
  accountEmail?: string | null;
  planType?: string | null;
  workspaceName?: string | null;
  accountKind?: 'subscription' | 'api_key' | 'bedrock' | 'unknown';
  authFingerprint?: string | null;
  probeFailed?: boolean;
  userSuppliedCredential?: boolean;
  probeRetryable?: boolean;
}

export interface LinearStatus {
  authenticated: boolean;
  displayName: string | null;
  error: string | null;
}

export interface LinearCredentialPresence {
  readonly success: true;
  readonly stored: boolean;
  readonly revision: number;
}

export interface LocalModelGatewayState {
  organizationId: string;
  gateway: PersonalAiGatewayConfig | null;
  gatewayKind?: AiGatewayKind | null;
}

export interface LocalModelGatewayConnectInput {
  expectedOrganizationId: string;
  baseUrl: string;
  kind?: AiGatewayKind;
  apiKey?: string;
}

export type LocalModelGatewayResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: SettingsErrorPayload };

export interface LocalModelGatewayMigrationChoice {
  deviceBaseUrl: string;
  deviceDisplayName: string | null;
  accountBaseUrl: string;
  accountDisplayName: string | null;
  accountRevision: string;
}

export type LocalModelGatewayMigrationDecision = 'device' | 'account';

export type ModelGatewayKeyStatus =
  | {
      hasKey: true;
      apiKey: 'present';
      maskedSuffix: string;
    }
  | {
      hasKey: false;
      apiKey: '';
    };

export type ModelGatewayCredentialState = ModelGatewayKeyStatus & {
  secureStorageFailure?: SecureStorageFailure;
  organizationId: string;
  gatewayId?: string;
  baseUrlAtSave: string;
  updatedAt?: string;
  lastValidatedAt?: string;
  lastError?: string;
  storageAvailable: boolean;
  keyForOtherUrl?: true;
  notUsedOnThisComputer?: true;
};

export interface ModelGatewayCredentialValidation {
  secureStorageFailure?: SecureStorageFailure;
  valid: boolean;
  error: string | null;
}

export interface ModelGatewayCredentialInput {
  organizationId: string;
  baseUrl: string;
  apiKey: string;
  kind?: AiGatewayKind;
  gatewayId?: string;
}

export interface LinearTicketAttachment {
  url: string;
  source?: string | null;
  title?: string | null;
}

export interface LinearTicketSearchResult {
  id: string;
  identifier: string;
  title: string;
  description: string | null;
  url: string;
  priority: number;
  priorityLabel: string;
  branchName: string;
  attachments?: LinearTicketAttachment[];
  attachmentsComplete?: boolean;
}

export interface ResolvePullRequestRequest {
  repoPath: string;
  reference: string;
}

export interface ResolvePullRequestResponse {
  number: number;
  title: string;
  headRefName: string;
  baseRefName: string;
  url: string;
}

export interface ListPullRequestsRequest {
  repoPath: string;
}

export interface PullRequestSummary {
  number: number;
  title: string;
  headRefName: string;
  baseRefName: string;
  url: string;
  authorLogin: string;
  isDraft: boolean;
  isCrossRepo: boolean;
  updatedAt?: string;
}

export interface ListPullRequestsResponse {
  pullRequests: PullRequestSummary[];
}

export interface SearchPullRequestsRequest {
  repoPath: string;
  query: string;
}

export interface SearchPullRequestsResponse {
  pullRequests: PullRequestSummary[];
}

export interface GetRepoSlugRequest {
  repoPath: string;
  fresh?: boolean;
  failWhenUnreadable?: boolean;
}

export interface RepoSlug {
  owner: string;
  repo: string;
}

export type GetRepoSlugResponse = RepoSlug | null;

export type CanopyServerAccountInfo = ProtocolCanopyServerAccountInfo;

export type CanopyServerStatus = ProtocolCanopyServerStatus & {
  secureStorageFailure?: SecureStorageFailure;
};

export type CanopyCloudAuthMode = 'oauth' | 'api_key' | 'guest';

export type CanopyCloudCredentialSource = 'manual' | 'oauth_desktop' | 'guest';

export interface SecureStorageRecheckRequest {
  readonly trigger: 'retry' | 'shown';
}

export interface SecureStorageRecheckResult {
  readonly changed: boolean;
}

export type CanopyCloudAccountReadStatus = 'ok' | 'unavailable' | 'error';

export type CanopyCloudSignInMethods =
  | { kind: 'direct'; options: DesktopSignInOptions }
  | { kind: 'legacy' };

export type CanopyCloudSignInRequest = AccountSignInStepRequest;

export type CanopyCloudSignInResult =
  | {
      outcome: 'signed_in';
      status: CanopyServerStatus;
      account: CanopyCloudAccountPublicState;
      guestDataMerged?: boolean;
    }
  | { outcome: 'two_factor_required' }
  | { outcome: 'verification_required' }
  | { outcome: 'ok' }
  | {
      outcome: 'refused';
      error: DesktopSignInErrorCode;
      retryAfterSeconds?: number;
    };

export interface CanopyCloudAccountPublicState {
  accountProbeApplied?: true;
  sessionExpired?: true;
  secureStorageStatus?: SecureStorageDiagnostic;
  secureStorageFailure?: SecureStorageFailure;
  read?: CanopyCloudAccountReadStatus;
  hasApiKey: boolean;
  authMode: CanopyCloudAuthMode | null;
  credentialSource: CanopyCloudCredentialSource | null;
  serverApiKeyId?: string;
  capabilities: string[];
  memorySearchOrganizationExternalId?: string;
  memorySearchOrganizationExternalIds?: string[];
  account?: CanopyServerAccountInfo;
  personalOrganizationId?: string;
  personalModelGateway?: CanopyAccountResponse['personalModelGateway'];
  personalModelGateways?: CanopyAccountResponse['personalModelGateways'];
  personalModelGatewayEnforcementUnavailable?: boolean;
  personalModelGatewayConfig?: CanopyAccountResponse['personalModelGatewayConfig'];
  organizationModelGatewayConfigs?: CanopyAccountResponse['organizationModelGatewayConfigs'];
  organizations?: CanopyOrganizationSummary[];
  teams?: CanopyTeamSummary[];
  enforcedSettings?: CanopyOrgEnforcedSettings[];
  telemetryEnforcementUnavailable?: boolean;
  modelGatewayEnforcementUnavailable?: boolean;
  orgBillingStates?: CanopyOrgBillingState[];
  createdAt?: string;
  updatedAt?: string;
  storageAvailable: boolean;
}

export type ResetUnreadableCanopyCloudAccountResult =
  | {
      status: 'reset';
      account: CanopyCloudAccountPublicState;
      backupFileName: string;
    }
  | {
      status: 'not-needed';
      account: CanopyCloudAccountPublicState;
    };

export interface CanopyCloudAiCreditsState {
  connected: boolean;
  email: string | null;
  subscription: AiCreditsSubscription | null;
  balance: AiCreditsBalance | null;
  noUdAccount: boolean;
  error: string | null;
  purchaseUrl?: string;
  manageUrl?: string;
}

export type AiCreditsScopeRequest =
  | { kind: 'navigation' }
  | {
      kind: 'work';
      projectId: string;
      worktreeId?: string;
      chatId?: string;
    };

export interface NativeAiCreditsAvailability {
  workOwner?: WorkOwner;
  personalEligible: boolean;
  inOrg: boolean;
  orgCreditPoolCovered: boolean;
  orgSpendable: boolean;
  ownerOrganization?: { id: string; name: string };
  ownerOrganizationBalanceCredits?: number;
  pricingUrl: string;
  inconclusive?: boolean;
}

export type CloudDigestPreferences = DigestPreferences;

export interface CloudDigestPreferencesState {
  available: boolean;
  resolved: boolean;
  preferences: CloudDigestPreferences;
}

export type CanopyCloudModelLibraryAccessState =
  | { readonly status: 'reported'; readonly access: ModelLibraryAccess }
  | { readonly status: 'retained'; readonly access: ModelLibraryAccess }
  | { readonly status: 'not-reported' }
  | { readonly status: 'unknown' };

export interface CanopyCloudEntitlementsState {
  resolved: boolean;
  canDisableSharing: boolean;
  canRemoteControl: boolean;
  source: EntitlementSource;
  plan: { key: string; displayName: string } | null;
  trial: { active: boolean; endsAt: string } | null;
  billingManageableOrg: { id: string; name: string } | null;
  displayPlan: {
    key: string;
    displayName: string;
    source: EntitlementSource;
  } | null;
  billingPresentation: BillingPresentation | null;
  freeAccess?: boolean;
  modelLibrary?: CanopyCloudModelLibraryAccessState;
  modelLibraryAccountKey?: string | null;
  workModelLibrary?: CanopyCloudModelLibraryAccessState;
  modelLibraryOwnerKey?: string;
}

export interface MobileActivationState {
  resolved: boolean;
  hasMobileActivation: boolean;
}

export interface MobileActivationLoadOptions {
  forceRefresh?: boolean;
}

export type GitHubTokenType = 'classic' | 'fine-grained' | 'gh-cli' | 'unknown';

export type GitHubPermissionSource = 'pat' | 'oauth' | 'any';

export interface GitHubPermissionsRequest {
  source: GitHubPermissionSource;
}

export type PermissionState = 'granted' | 'missing' | 'unknown';

export interface GitHubPermission {
  scope: string;
  label: string;
  description: string;
  required: boolean;
  state: PermissionState;
}

export interface GitHubPermissionsStatus {
  tokenAvailable: boolean;
  tokenType: GitHubTokenType;
  scopes: string[];
  permissions: GitHubPermission[];
  canListRepos: boolean;
  error: string | null;
}

export interface GitHubRepoSummary {
  fullName: string;
  ownerLogin: string;
  name: string;
  description: string | null;
  cloneUrl: string;
  sshUrl: string;
  htmlUrl: string;
  isPrivate: boolean;
  isFork: boolean;
  isArchived: boolean;
  defaultBranch: string;
  updatedAt: string | null;
}

export type CliPathState =
  | 'outdated'
  | 'unsupported'
  | 'missing'
  | 'installed'
  | 'correct-symlink'
  | 'foreign-symlink'
  | 'regular-file';

export type CliPathUnsupportedReason = 'dev' | 'unsupported-platform';

export interface CliPathStatus {
  state: CliPathState;
  reason?: CliPathUnsupportedReason;
  symlinkPath: string | null;
  symlinkTarget: string | null;
  bundledCliPath: string | null;
  managedPathEntry?: string;
}

export interface CliInstallResult {
  success: boolean;
  error: string | null;
}

export interface UpdateInfoData {
  version: string;
  installedByPackageManager?: true;
  systemUpdater?: 'update-manager' | 'pamac-manager';
  releaseDate?: string;
  releaseNotes?: string | null;
  manualDownload?: {
    url: string;
    guidance: string;
    checksum: { algorithm: 'SHA-512' | 'SHA-256'; value: string };
  };
  packageManagerUpdate?: {
    guidance: string;
    command: string;
  };
}

export type UpdateReleaseFlavor = 'stable' | 'rc' | 'internal';

export interface LinuxPackageStatus {
  manager: 'pacman';
  channel: UpdateReleaseFlavor;
  repositoryLine: string;
  ownership: 'observed' | 'unobservable';
  keyring: 'ok' | 'missing' | 'unknown';
  lock: { present: false } | { present: true; since: string };
  systemUpdater: 'pamac-manager' | null;
}

export type LinuxPackageStatusResult =
  | { state: 'unsupported' }
  | { state: 'pending' }
  | { state: 'pacman'; status: LinuxPackageStatus };

export interface TargetUpdateInfo {
  tag: string;
  version: string;
  releaseDate?: string;
  relation?: TargetUpdateRelation;
}

export interface TargetUpdateVersionItem extends TargetUpdateInfo {
  name?: string;
}

export interface TargetUpdateVersionListRequest {
  query?: string;
  cursor?: string;
  limit?: number;
}

export interface TargetUpdateVersionListResponse {
  items: TargetUpdateVersionItem[];
  nextCursor: string | null;
}

export interface TargetUpdateRequest {
  tag: string;
}

export interface DownloadProgressData {
  percent: number;
  bytesPerSecond: number;
  transferred: number;
  total: number;
}

export type UpdatePhase =
  | 'idle'
  | 'checking'
  | 'available'
  | 'downloading'
  | 'downloaded'
  | 'not-available'
  | 'error';

export interface UpdateState {
  phase: UpdatePhase;
  info?: UpdateInfoData;
  target?: TargetUpdateInfo;
  progress?: DownloadProgressData;
  message?: string;
  checkedAt?: string;
  installPending?: boolean;
}

export const ACTIONABLE_PHASES = new Set<UpdatePhase>([
  'available',
  'downloading',
  'downloaded',
]);

export type UpdateEvent =
  | { type: 'checking' }
  | { type: 'available'; info: UpdateInfoData }
  | { type: 'not-available' }
  | { type: 'download-progress'; progress: DownloadProgressData }
  | { type: 'downloaded'; info: UpdateInfoData }
  | { type: 'install-pending'; pending: boolean }
  | { type: 'install-refused'; state: UpdateState }
  | { type: 'error'; message: string };

export interface TelemetrySyncStatus {
  isSyncing: boolean;
  pendingCount: number;
  sharingActive: boolean;
  lastSyncedAt: string | null;
  lastErrorAt: string | null;
  lastError: 'upload-failed' | null;
  pausedReason?: TelemetrySyncPausedReason | null;
}

export type TelemetrySyncPausedReason = 'queue-stalled';

export interface TelemetrySyncApi {
  getStatus(): Promise<TelemetrySyncStatus>;
  syncNow(): Promise<TelemetrySyncStatus>;
  onStatusEvent(cb: (status: TelemetrySyncStatus) => void): () => void;
  recordActivity(projectId?: string, worktreeId?: string): void;
}

export const FEEDBACK_AREAS = [
  'overview',
  'worktrees',
  'chat',
  'pipelines',
  'plugins',
  'audit-trail',
  'usage',
  'settings',
] as const;

export type FeedbackArea = (typeof FEEDBACK_AREAS)[number];

export interface FeedbackWorkspaceSelection {
  workspaceId: string;
  worktreeIds: string[];
}

export interface FeedbackPrepareRequest {
  error?: FeedbackReportError;
  description: string;
  area: FeedbackArea;
  workspaceSelections?: FeedbackWorkspaceSelection[];
  chatProjectIds?: string[];
  includeChatDetails?: boolean;
  includePipelineExecutions?: boolean;
}

export interface FeedbackPrepareResponse {
  filename: string;
  absolutePath: string;
  createdAt: string;
  sizeBytes: number;
}

export type FeedbackContextSnapshot = FeedbackReportContext;

export type FeedbackSubmitRequest = FeedbackReportSubmission;
export type FeedbackDiagnosticsPrepareRequest = {
  context: FeedbackReportContext;
  error?: FeedbackReportError;
  includeCrashReport?: boolean;
};

export interface FeedbackSubmitResponse extends FeedbackReportResult {
  submitted: true;
}

export interface TurnFeedbackRateRequestIpc {
  clientUserMessageId: string;
  clientChatId: string;
  projectId?: string;
  worktreeId?: string;
  rating: TurnFeedbackRating;
  provider?: string;
  model?: string;
  eventType?: string;
  chatMode?: string;
}

export interface TurnFeedbackRateResponse {
  recorded: boolean;
  queued: boolean;
  feedbackId?: string;
}

export interface TurnFeedbackDetailRequestIpc {
  clientUserMessageId: string;
  feedbackId?: string;
  reason?: TurnFeedbackReason;
  comment?: string;
}

export interface TurnFeedbackDetailResponse {
  recorded: boolean;
  queued: boolean;
}

export interface TurnFeedbackClearRequest {
  clientUserMessageId: string;
  feedbackId?: string;
}

export interface TurnFeedbackClearResponse {
  cleared: boolean;
}

export interface TurnFeedbackListRequest {
  clientChatId: string;
}

export interface TurnFeedbackListResponseIpc {
  feedback: TurnFeedbackSummary[];
}

export interface TurnFeedbackOutboxEntry {
  clientUserMessageId: string;
  clientChatId: string;
  rating: TurnFeedbackRating;
  queuedAt: number;
  workOwner?: string;
  provider?: string;
  model?: string;
  eventType?: string;
  chatMode?: string;
  appVersion?: string;
  reason?: TurnFeedbackReason;
  comment?: string;
  accountId?: string;
}

export interface TurnFeedbackOutboxFile {
  version: 1;
  entries: TurnFeedbackOutboxEntry[];
}

export interface AdhocMultiRepoTransitionSource {
  sourceWorkspaceId: string;
  sourceWorktreeId: string;
  sourceKeys?: {
    workspaceId: string;
    worktreeId: string;
    storageKey: string;
    checkoutName: string;
  };
  sourceRepoIds: string[];
  repoMappings?: AdhocMultiRepoRepoMapping[];
  selectedRepoIdRewrites?: Record<string, string>;
  sourceRootRepoIdRewrite?: string;
  filePathRewrites?: Array<{ fromRoot: string; toRoot: string }>;
  joinedWorktreeMigration?: AdhocJoinedWorktreeMigration;
  createdAt: string;
}

export interface WorktreeData {
  creation?: WorktreeCreationIdentity;
  createdBy?: TaskCreator;
  replica?: WorktreeReplicaState;
  uuid: string;
  displayName: string;
  storageKey?: string;
  branchName: string;
  createdAt: string;
  restoredFromFilesOnlyArchiveId?: string;
  pinned?: boolean;
  lastTouchedAt?: string;
  pendingArchiveBranchDeletion?: {
    referenceRepoPath: string;
    repositoryIdentity: string;
    branchName: string;
    expectedTip: string;
  };
  pendingArchiveBranchDeletions?: Array<{
    repoId: string;
    referenceRepoPath: string;
    repositoryIdentity: string;
    branchName: string;
    expectedTip: string;
  }>;
  discovery?: WorktreeDiscovery;
  branchPromptSent?: boolean;
  status?: 'active' | 'done';
  label?: string;
  labelSource?: WorktreeLabelSource;
  labelProvisional?: true;
  seenPipelineExecutionIds?: string[];
  trackedBaseBranch?: string | null;
  trackedRepoBaseBranches?: Record<string, string>;
  lastKnownPrStatus?: WorktreePrStatus | null;
  pausedHookKeys?: string[];
  branchGroupingOverride?: 'group' | 'ungroup';
  branchGroupingParentWorktreeId?: string;
  chatBadges?: WorktreeChatBadgesSummary;
  healthIssue?: WorktreeHealthIssue;
  hidden?: boolean;
  setupPhase?: 'git-pending' | 'git-ready';
  includedRepoIds?: string[];
  splitRecoveryRequired?: true;
  compatibilitySymlinks?: WorktreeCompatibilitySymlink[];
  adhocTransitionSource?: AdhocMultiRepoTransitionSource;
}

export interface WorktreeHealthCheckResponse {
  healthy: boolean;
  worktree: WorktreeData;
  issue?: WorktreeHealthIssue;
}

export type { WorkspaceType };

export type ActivitySectionId =
  | 'plugins'
  | 'summary'
  | 'changed-files'
  | 'pull-request'
  | 'background-processes'
  | 'plans'
  | 'pipeline-runs'
  | 'cost'
  | 'scripts'
  | 'hooks'
  | 'terminals'
  | 'todo'
  | 'mcp-servers'
  | 'notes'
  | 'prompts'
  | 'attachments'
  | 'memory'
  | 'workspace-files';

export type ActivitySurface = 'worktree' | 'cowork';

export interface WorktreeEffectiveOverrides {
  effectiveHooks?: HookOverrides;
  effectiveScripts?: ScriptOverrides;
  repos?: Record<
    string,
    {
      effectiveHooks?: HookOverrides;
      effectiveScripts?: ScriptOverrides;
    }
  >;
}

export interface ProjectData {
  privateMemory?: boolean;
  privateMemoryManagedBy?: 'organization';
  id: string;
  name: string;
  repoPath: string;
  color: string;
  worktrees: WorktreeData[];
  collapsed: boolean;
  order: number;
  pinned?: boolean;
  itemSortMode?: SidebarSortMode;
  defaultPluginSelections?: ChatTabPluginSelections;
  disabledGlobalPluginSelections?: PluginSelectionTombstones;
  scripts?: ScriptOverrides;
  effectiveScripts?: ScriptOverrides;
  hooks?: HookOverrides;
  effectiveHooks?: HookOverrides;
  activitySectionOrder?: ActivitySectionId[];
  alwaysShow?: boolean;
  owner?: WorkspaceOwnerBinding;
  worktreeEffective?: Record<string, WorktreeEffectiveOverrides>;
  externalPath?: string;
  archivedContainerCount?: number;
  archiveRetentionDays?: number | null;
  autoArchiveDays?: number | null;
  autoArchiveDeleteBranch?: boolean;
  startPage?: ProjectStartPage | null;
  issueTracker?: IssueTrackerConnection;
}

export interface ProjectsFile {
  version: 1;
  projects: ProjectData[];
}

export interface WorktreesFile {
  version: 2;
  worktrees: WorktreeData[];
}

export type {
  WorkspaceRepoData,
  WorkspaceDetachedOwner,
  WorkspaceConfigFile,
  StandaloneProjectPreset,
  CoworkWorkspaceSettings,
} from '@canopy/core-runtime/node/workspace/workspace-config-types';

export {
  WORKSPACE_ROOT_REPO_ID,
  WORKSPACE_ROOT_REPO_NAME,
} from '@canopy/protocol';
export const SINGLE_REPO_USAGE_REPO_ID = '__single_repo__';

export { COWORK_WORKSPACE_FILE_ROOT_ID } from '@canopy/protocol/ui-labels';

export type CanopyJsonScripts = Record<string, string | ScriptDefinition>;

export type CanopyJsonRepoScriptOverrides = Record<
  string,
  string | ScriptDefinition | null
>;

export interface CanopyJsonRepoEntry {
  id: string;
  name: string;
  url: string;
  scripts?: CanopyJsonRepoScriptOverrides;
  hooks?: Partial<Record<HookTriggerName, HookAction[] | null>>;
}

export type CanopyJsonFile = {
  version: 1;
  scripts?: CanopyJsonScripts;
  hooks?: Partial<Record<HookTriggerName, HookAction[]>>;
  repos?: CanopyJsonRepoEntry[];
  plugins?: ShareablePluginRef[];
  dependencies?: Array<
    Exclude<PipelineDependency, { kind: 'skill' | 'plugin' }>
  >;
  planDetection?: CanopyJsonPlanDetection;
  startPage?: ProjectStartPage;
  approvals?: {
    defaultMode?: Extract<ApprovalMode, 'ask' | 'auto'>;
    rules?: ApprovalRule[];
  };
} & Record<string, unknown>;

export interface MultiRepoWorkspaceData {
  privateMemory?: boolean;
  privateMemoryManagedBy?: 'organization';
  id: string;
  name: string;
  color: string;
  repos: WorkspaceRepoData[];
  worktrees: WorktreeData[];
  collapsed: boolean;
  order: number;
  pinned?: boolean;
  itemSortMode?: SidebarSortMode;
  defaultPluginSelections?: ChatTabPluginSelections;
  disabledGlobalPluginSelections?: PluginSelectionTombstones;
  sourceRepoPath?: string;
  scripts?: ScriptOverrides;
  effectiveScripts?: ScriptOverrides;
  hooks?: HookOverrides;
  effectiveHooks?: HookOverrides;
  suppressedRepoIds?: string[];
  activitySectionOrder?: ActivitySectionId[];
  alwaysShow?: boolean;
  owner?: WorkspaceOwnerBinding;
  worktreeEffective?: Record<string, WorktreeEffectiveOverrides>;
  temporary?: boolean;
  temporarySourceWorkspaceIds?: string[];
  temporaryRepoIdentityKeys?: string[];
  externalPath?: string;
  archivedContainerCount?: number;
  archiveRetentionDays?: number | null;
  autoArchiveDays?: number | null;
  autoArchiveDeleteBranch?: boolean;
  startPage?: ProjectStartPage | null;
  issueTracker?: IssueTrackerConnection;
}

export interface CoworkWorkspaceData {
  privateMemory?: boolean;
  privateMemoryManagedBy?: 'organization';
  id: string;
  name: string;
  color: string;
  collapsed: boolean;
  order: number;
  pinned?: boolean;
  itemSortMode?: SidebarSortMode;
  externalPath?: string;
  defaultPluginSelections?: ChatTabPluginSelections;
  disabledGlobalPluginSelections?: PluginSelectionTombstones;
  sharedTemplatePublicationKey?: string;
  sharedTemplateExternalId?: string;
  sharedTemplateContentHash?: string;
  installedFromTemplateExternalId?: string;
  installedFromTemplateContentHash?: string;
  seededFromBlueprintExternalId?: string;
  cowork?: CoworkWorkspaceSettings;
  alwaysShow?: boolean;
  owner?: WorkspaceOwnerBinding;
  workEntryCount?: number;
  pinnedWorkEntryCount?: number;
  lastActivityAt?: string;
  archivedContainerCount?: number;
  archiveRetentionDays?: number | null;
  autoArchiveDays?: number | null;
  issueTracker?: IssueTrackerConnection;
}

export type SingleRepoSidebarItem = ProjectData & { type: 'single-repo' };
export type MultiRepoSidebarItem = MultiRepoWorkspaceData & {
  type: 'multi-repo';
};
export type CoworkSidebarItem = CoworkWorkspaceData & { type: 'cowork' };
export type SidebarItem =
  | SingleRepoSidebarItem
  | MultiRepoSidebarItem
  | CoworkSidebarItem;

export interface WorkspaceCliRecord {
  id: string;
  name: string;
  type: WorkspaceType;
  color: string;
  order: number;
  collapsed: boolean;
  rootPath: string;
  repoPath?: string;
  sourceRepoPath?: string;
  repoCount: number;
  worktreeCount: number;
  repos: Array<{
    id: string;
    name: string;
    repoPath: string;
    source?: 'local' | 'manifest';
    manifestUrl?: string;
  }>;
  worktrees: WorktreeData[];
}

export interface WorktreeCliRecord {
  workspaceId: string;
  workspaceName: string;
  workspaceType: WorkspaceType;
  id: string;
  uuid: string;
  displayName: string;
  storageKey?: string;
  branchName: string;
  createdAt: string;
  path: string;
  status?: 'active' | 'done';
  branchPromptSent?: boolean;
  trackedBaseBranch?: string | null;
  trackedRepoBaseBranches?: Record<string, string>;
  seenPipelineExecutionIds?: string[];
  lastKnownPrStatus?: WorktreePrStatus | null;
  pausedHookKeys?: string[];
  stats: DiffStatsBatchResponseItem;
}

export type SidebarItemsLoadWarning =
  | {
      code: 'invalid-canopy-json';
      workspaceId: string;
      workspaceName: string;
      filePath: string;
      reason: string;
    }
  | {
      code: 'workspace-load-failed';
      workspaceId: string;
      workspaceName: string;
      reason: string;
      settingsUnreadable?: true;
    };

export interface SidebarItemsFile {
  version: 1;
  stale?: true;
  items: SidebarItem[];
  warnings?: SidebarItemsLoadWarning[];
  preservedWorkspaceIds?: string[];
}

export interface SidebarItemsSaveOptions {
  replaceWorkspaceOrder?: boolean;
  preserveWorkspaceIds?: string[];
}

export interface WorkspaceIndexEntry {
  id: string;
  name: string;
  type: WorkspaceType;
  color: string;
  collapsed: boolean;
  order: number;
  pinned?: boolean;
  activitySectionOrder?: ActivitySectionId[];
}

export interface WorkspaceIndexFile {
  version: 1;
  workspaces: WorkspaceIndexEntry[];
}

export interface ChatProjectData {
  privateMemory?: boolean;
  privateMemoryManagedBy?: 'organization';
  id: string;
  name: string;
  createdAt: string;
  defaultPluginSelections?: ChatTabPluginSelections;
  color?: string;
  description?: string;
  defaultModel?: string;
  defaultPresetId?: string;
  presets?: StandaloneProjectPreset[];
  archiveRetentionDays?: number | null;
  autoArchiveDays?: number | null;
  alwaysShow?: boolean;
  sharedTemplateExternalId?: string;
  sharedTemplatePublicationKey?: string;
  sharedTemplateContentHash?: string;
  installedFromTemplateExternalId?: string;
  installedFromTemplateContentHash?: string;
  seededFromBlueprintExternalId?: string;
  starterPrompts?: WorkspaceTemplateStarterPrompt[];
  startPage?: ProjectStartPage;
}

export interface ChatProjectsFile {
  version: 1;
  projects: ChatProjectData[];
}

export interface WorkspaceApplySourceRepoAdd {
  repoId?: string;
  repoName: string;
  remoteUrl: string;
  repoPath?: string;
  scripts?: ScriptInputMap;
  hooks?: HookInputMap;
}

export interface WorkspaceApplySourceRepoHookChange {
  repoId: string;
  hooks: HookInputMap;
}

export interface WorkspaceApplySourceChangesRequest {
  clientRequestId?: string;
  workspaceId: string;
  target: WorkspaceApplySourceChangesTarget;
  claudeMd?: string;
  workspaceScripts?: ScriptInputMap;
  workspaceHooks?: HookInputMap;
  workspacePlugins?: ShareablePluginRef[];
  startPage?: ProjectStartPage | null;
  repoScriptChanges?: WorkspaceApplySourceRepoScriptChange[];
  repoHookChanges?: WorkspaceApplySourceRepoHookChange[];
  repoAdds?: WorkspaceApplySourceRepoAdd[];
  repoRemovals?: string[];
}

export type ProjectApplySourceChangesTarget = WorkspaceApplySourceChangesTarget;

export interface ProjectApplySourceChangesRequest {
  clientRequestId?: string;
  projectId: string;
  target: ProjectApplySourceChangesTarget;
  scripts?: ScriptInputMap;
  hooks?: HookInputMap;
  plugins?: ShareablePluginRef[];
  startPage?: ProjectStartPage | null;
}

export interface ProjectApplySourceChangesResponse {
  worktreeId: string;
  branchName: string;
  createdWorktree: boolean;
  referenceRepoPath?: string;
}

export interface ProjectSourceChangesAppliedEvent {
  clientRequestId?: string;
  projectId: string;
  worktreeId: string;
  branchName: string;
  createdWorktree: boolean;
}

export interface AddWorkspaceFromFolderRequest {
  repoPath: string;
}

export interface CheckAddWorkspaceFromFolderRequest {
  repoPath: string;
}

export type AddWorkspaceFromFolderCheck =
  | { status: 'not-tracked' }
  | {
      status: 'already-tracked';
      workspaceId: string;
      owner: WorkspaceOwnerBinding | null;
    };

export interface AddWorkspaceFromRemoteRequest {
  privateMemory?: boolean;
  remoteUrl: string;
  destinationDir: string;
  jobId?: string;
}

export type {
  CloneJobPhase,
  CloneJobSnapshot,
  CloneJobStatus,
} from '@canopy/protocol/clone-jobs';

export interface CreateNewWorkspaceRequest {
  name: string;
}

export interface CreateTemporaryWorkspaceFromReposRequest {
  repos: RepoSelection[];
}

export interface CreateTemporaryWorkspaceFromWorkspacesRequest {
  workspaceIds: string[];
}

export interface CreateTemporaryWorkspaceFromReposResponse {
  workspace: SidebarItem;
  createdTemporaryWorkspace: boolean;
  reusedWorkspace: boolean;
}

export interface CreateTemporaryWorkspaceWorktreeFromReposResponse extends CreateTemporaryWorkspaceFromReposResponse {
  worktree: CreateWorktreeResponse | CreateWorkspaceWorktreeResponse;
}

export type CreateTemporaryWorkspaceWorktreeFromWorkspacesResponse =
  CreateTemporaryWorkspaceWorktreeFromReposResponse;

export type ClaudeMdConversionMode = 'replace' | 'update' | 'unchanged';

export interface ConvertWorkspaceTypeRequest {
  workspaceId: string;
  targetType: WorkspaceType;
  claudeMdMode?: ClaudeMdConversionMode;
}

export interface AddRepoToWorkspaceRequest {
  workspaceId: string;
  repoPath: string;
  addToSourceControl?: boolean;
}

export interface AddRepoToWorkspaceResponse extends ScriptActionsAddMetadata {
  repo: WorkspaceRepoData;
  sourceRepoPath?: string;
}

export interface RemoveRepoFromWorkspaceRequest {
  workspaceId: string;
  repoId: string;
}

export interface RelayedActionReference {
  requestId: string;
  originChatId: string;
}

export interface CreateWorkspaceWorktreeRequest extends SidebarItemGroupCreationOptions {
  workspaceId: string;
  relayedAction?: RelayedActionReference;
  existingWorktreeIds: string[];
  worktreeId?: string;
  worktreeName?: string;
  baseWorktreeId?: string;
  baseBranch?: string;
  existingBranch?: string;
  suggestedBranch?: string;
  branchName?: string;
}

export type CreateWorkspaceWorktreeResponse =
  | {
      id: string;
      displayName: string;
      branchName: string;
      createdAt: string;
      trackedRepoBaseBranches?: Record<string, string>;
      needsRepair?: false;
      repairIssues?: undefined;
      botHold?: true;
      setupPhase?: 'git-pending' | 'git-ready';
    }
  | {
      id: string;
      displayName: string;
      branchName: string;
      createdAt?: string;
      trackedRepoBaseBranches?: Record<string, string>;
      existingBranch?: string;
      needsRepair: true;
      repairIssues: WorkspaceWorktreeRepairIssue[];
    };

export interface ArchiveWorkspaceWorktreeRequest {
  workspaceId: string;
  worktreeId: string;
  expectedCreatedAt?: string;
  expectedBranchName?: string;
  deleteBranch?: boolean;
  lockAfterArchive?: boolean;
  deleteWithoutRetentionIfMissing?: boolean;
  remainingWorktreeOrder?: string[];
  expectedRemainingWorktreeOrder?: string[];
  typedRefusal?: boolean;
  runTeardown?: boolean;
}

export interface DeleteWorkspaceRequest {
  confirmedRepositories?: ConfirmedRepositories;
  discardPendingRecovery?: ProjectDeletionPendingRecovery[];
  workspaceId: string;
  supersedeInterruptedDeletion?: string;
}

export interface DeleteProjectRequest {
  discardPendingRecovery?: ProjectDeletionPendingRecovery[];
  projectId: string;
  supersedeInterruptedDeletion?: string;
}

export interface ProjectDeletionDiscardDescribeRequest {
  workspaceId: string;
  retainedArchives?: boolean;
}

export interface AddRepoToWorktreeRequest {
  workspaceId: string;
  worktreeId: string;
  repoId: string;
}

export interface RemoveRepoFromWorktreeRequest {
  workspaceId: string;
  worktreeId: string;
  repoId: string;
}

export interface AdhocMultiRepoCombineRequest {
  sourceWorkspaceId: string;
  sourceWorktreeId: string;
  joinWorkspaceId?: string;
  joinWorkspaceIds?: string[];
  mode: AdhocMultiRepoMode;
}

export interface AdhocMultiRepoJoinOptionsRequest {
  sourceWorkspaceId: string;
}

export interface AdhocMultiRepoJoinOption {
  id: string;
  name: string;
  color: string;
  isMultiRepo: boolean;
  repoCount: number;
  temporary: boolean;
  repoPath?: string;
}

export interface AdhocMultiRepoJoinOptionsResponse {
  options: AdhocMultiRepoJoinOption[];
}

export interface AdhocMultiRepoRepoMapping {
  sourceRepoId?: string;
  destinationRepoId: string;
  repoName: string;
  repoPath: string;
  oldWorktreePath?: string;
  newWorktreePath: string;
}

export interface AdhocMultiRepoCombineResponse {
  sourceWorkspaceId: string;
  sourceWorktreeId: string;
  destinationWorkspaceId: string;
  destinationWorktreeId: string;
  destinationWorkspace: MultiRepoSidebarItem;
  destinationWorktree: WorktreeData;
  repoMappings: AdhocMultiRepoRepoMapping[];
  selectedRepoIdRewrites: Record<string, string>;
  sourceRootRepoIdRewrite?: string;
  filePathRewrites: Array<{ fromRoot: string; toRoot: string }>;
  compatibilitySymlinks: WorktreeCompatibilitySymlink[];
  createdTemporaryWorkspace: boolean;
  reusedWorkspace: boolean;
  removedSourceWorktree: boolean;
  removedTemporaryWorkspaceId?: string;
}

export interface ExistingWorktreeJoinOptionsRequest {
  sourceWorkspaceId: string;
  sourceWorktreeId: string;
}

export type ExistingWorktreeJoinBusyReason =
  | 'active-chat'
  | 'running-pipeline'
  | 'setup-pending'
  | 'health-issue';

export interface ExistingWorktreeJoinRepoOverlap {
  repoName: string;
  sourceHasChanges: boolean;
  targetHasChanges: boolean;
  sourceBranch: string;
  targetBranch: string;
}

export interface ExistingWorktreeJoinCandidate {
  workspaceId: string;
  worktreeId: string;
  branchName: string;
  busyReason?: ExistingWorktreeJoinBusyReason;
  repoOverlaps: ExistingWorktreeJoinRepoOverlap[];
  addsNewRepo: boolean;
}

export interface ExistingWorktreeJoinWorkspaceGroup {
  workspaceId: string;
  workspaceName: string;
  color: string;
  isMultiRepo: boolean;
  repoCount: number;
  temporary: boolean;
  repoPath?: string;
  candidates: ExistingWorktreeJoinCandidate[];
}

export interface ExistingWorktreeJoinOptionsResponse {
  groups: ExistingWorktreeJoinWorkspaceGroup[];
}

export interface AdhocExistingWorktreeCombineRequest {
  sourceWorkspaceId: string;
  sourceWorktreeId: string;
  joinWorkspaceId: string;
  joinWorktreeId: string;
  mode: AdhocMultiRepoMode;
}

export type AdhocJoinedWorktreeMigration = {
  workspaceId: string;
  worktreeId: string;
  sourceKeys?: AdhocMultiRepoTransitionSource['sourceKeys'];
} & Pick<
  AdhocMultiRepoCombineResponse,
  | 'repoMappings'
  | 'selectedRepoIdRewrites'
  | 'sourceRootRepoIdRewrite'
  | 'filePathRewrites'
  | 'compatibilitySymlinks'
  | 'removedTemporaryWorkspaceId'
>;

export interface AdhocExistingWorktreeCombineResponse extends AdhocMultiRepoCombineResponse {
  joinedWorktree: AdhocJoinedWorktreeMigration;
}

export interface PromoteTemporaryWorkspaceRequest {
  workspaceId: string;
  name: string;
}

export interface SplitTemporaryWorkspacePreviewRequest {
  workspaceId: string;
  worktreeId: string;
}

export type SplitTemporaryWorkspaceRemovalMode = 'archive' | 'delete';

export interface SplitTemporaryWorkspaceItemSummaryEntry {
  title: string;
  archived?: boolean;
}

export interface SplitTemporaryWorkspaceItemSummary {
  count: number;
  entries: SplitTemporaryWorkspaceItemSummaryEntry[];
}

export const SPLIT_ITEM_SUMMARY_TITLE_LIMIT = 4;

export interface SplitTemporaryWorkspacePreviewRepo {
  repoId: string;
  repoName: string;
  repoPath: string;
  destinationWorkspaceId?: string;
  destinationWorkspaceName: string;
  removalMode: SplitTemporaryWorkspaceRemovalMode;
  chats: SplitTemporaryWorkspaceItemSummary;
  pipelines: SplitTemporaryWorkspaceItemSummary;
  plans: SplitTemporaryWorkspaceItemSummary;
}

export interface SplitTemporaryWorkspacePreviewRoot {
  present: boolean;
  canArchive: boolean;
  chats: SplitTemporaryWorkspaceItemSummary;
  pipelines: SplitTemporaryWorkspaceItemSummary;
  plans: SplitTemporaryWorkspaceItemSummary;
  attachments: SplitTemporaryWorkspaceItemSummary;
}

export interface SplitTemporaryWorkspacePreviewResponse {
  previewRevision: string;
  repos: SplitTemporaryWorkspacePreviewRepo[];
  root: SplitTemporaryWorkspacePreviewRoot;
}

export type SplitTemporaryWorkspaceSelection = 'split' | 'remove';

export interface SplitTemporaryWorkspaceRequest {
  workspaceId: string;
  worktreeId: string;
  selections: Record<string, SplitTemporaryWorkspaceSelection>;
  rootAction?: 'archive' | 'delete';
  destructiveApprovalToken?: string;
  previewRevision?: string;
}

export type SplitTemporaryWorkspaceDestructiveApprovalRequest = Omit<
  SplitTemporaryWorkspaceRequest,
  'destructiveApprovalToken' | 'previewRevision'
> & {
  previewRevision: string;
};

export interface SplitTemporaryWorkspaceDestructiveApprovalResponse {
  approvalToken: string | null;
}

export type SplitTemporaryWorkspaceNavigationTarget =
  | { kind: 'worktree'; workspaceId: string; worktreeId: string }
  | { kind: 'workspace'; workspaceId: string }
  | { kind: 'home' };

export interface SplitTemporaryWorkspaceResultEntry {
  repoId: string;
  repoName: string;
  disposition: 'split' | 'archived' | 'deleted';
  destinationWorkspaceId?: string;
  destinationWorktreeId?: string;
}

export interface SplitTemporaryWorkspaceResponse {
  success: boolean;
  results: SplitTemporaryWorkspaceResultEntry[];
  warnings: string[];
  navigationTarget: SplitTemporaryWorkspaceNavigationTarget;
}

export interface SplitTemporaryWorkspaceCompleteEvent {
  workspaceId: string;
  worktreeId: string;
  success: boolean;
  results: SplitTemporaryWorkspaceResultEntry[];
  warnings: string[];
  rootDisposition?: 'archived' | 'deleted';
  removedTemporaryWorkspaceId?: string;
  removedTemporaryWorkspaceName?: string;
  error?: string;
}

export interface WorkspaceInitGitResponse {
  sourceRepoPath: string;
  manifest: CanopyJsonFile;
  warnings: WorkspaceSourceWarning[];
}

export interface WorkspaceImportFromRepoResponse extends ScriptActionsAddMetadata {
  workspace: MultiRepoSidebarItem;
  clonedRepoIds: string[];
}

export interface ReadWorkspaceReadinessRequest {
  workspaceId: string;
  worktreeId?: string;
}

export interface ReadWorkspaceReadinessResponse {
  issues: WorkspaceReadinessIssue[];
  complete?: boolean;
}

export interface WorkspaceDriftIssue {
  code:
    | 'missing-canopy-json'
    | 'invalid-canopy-json'
    | 'single-repo-has-repos'
    | 'multi-repo-missing-repos'
    | 'manifest-repo-missing-local-binding'
    | 'tracked-manifest-repo-missing-from-canopy'
    | 'manifest-repo-url-mismatch';
  message: string;
  blocking: boolean;
  repoId?: string;
}

export interface ReadWorkspaceDriftSummaryRequest {
  workspaceId: string;
  worktreeId: string;
}

export type ReadWorkspaceDriftSummaryResponse = WorkspaceDriftSummary;

export interface ConvertWorkspaceTypePreviewResponse {
  requiresClaudeMdPrompt: boolean;
  hasChildRepos: boolean;
  hasWorktrees: boolean;
}

export interface WorkspaceSettingsDataResponse {
  manifest: CanopyJsonFile | null;
  localConfig: WorkspaceConfigFile;
  effectiveRepos: WorkspaceRepoData[];
  sourceRepoPath?: string;
  referenceRepoPath?: string;
  referenceRepoStatus?: WorkspaceReferenceRepoStatus | null;
  suppressedManifestRepos: CanopyJsonRepoEntry[];
  unresolvedManifestRepoIds: string[];
  driftIssues: WorkspaceDriftIssue[];
  driftTargetPath: string;
  driftWorktreeId?: string;
}

export interface SaveDefaultPluginsRequest {
  projectId: string;
  defaultPluginSelections: ChatTabPluginSelections;
  alwaysShow?: boolean;
  expectedRevision?: number;
}

export interface CreateChatProjectRequest {
  name: string;
}

export interface CreateChatProjectResponse {
  project: ChatProjectData;
}

export interface CreateOrgCoworkProjectRequest {
  organizationId: string;
  name: string;
  privateMemory?: boolean;
  folderPath?: string;
  blueprint?: { externalId: string; contentHash: string };
  organizationProjectId?: string;
}

export type CreateOrgCoworkProjectResult =
  | {
      ok: true;
      organizationProjectId: string;
      localWorkspaceId: string;
      attachedGitRepository: boolean;
    }
  | {
      ok: false;
      code: 'unavailable' | 'create-failed' | 'limit-reached';
      organizationProjectId?: string;
      attachedGitRepository: boolean;
    }
  | {
      ok: false;
      code: 'setup-failed';
      organizationProjectId: string;
      attachedGitRepository: boolean;
    };

export interface DesktopBlueprintCatalogEntry {
  externalId: string;
  contentHash: string;
  document: SharedWorkspaceTemplateDocument;
  requirements?: PipelinePackageEnvironmentRequirement[];
}

export interface DesktopBlueprintCatalogResponse {
  blueprints: DesktopBlueprintCatalogEntry[];
  available: boolean;
}

interface ChatProjectFromTemplateSource {
  sourceTemplate: {
    externalId: string;
    contentHash: string;
    package?: PipelinePackageSummary;
    skillPackages?: Array<{
      clientKey: string;
      package: PipelinePackageSummary;
    }>;
  };
  curated?: boolean;
  name?: string;
}

export const SHARED_WORKSPACE_TEMPLATE_CREATE_DESTINATION =
  PERSONAL_WORKSPACE_CONTEXT;

export type CreateChatProjectFromTemplateRequest =
  ChatProjectFromTemplateSource &
    (
      | { seed: 'shared'; template?: never; curated?: false }
      | { seed?: 'curated'; template: SharedWorkspaceTemplateDocument }
    );

export interface CreateChatProjectFromTemplateResponse {
  project: ChatProjectData;
  unresolvedRefs: string[];
}

export interface ChatProjectTemplateShareRequest {
  projectId: string;
  document: SharedWorkspaceTemplateDocument;
  audience?: WorkspaceTemplateShareAudience;
  teamId?: string;
  organizationId?: string;
  capabilityPackage?: PipelinePackageRef | null;
  committedPackageUploadId?: string;
}

export interface ChatProjectTemplatePackageAnalyzeRequest {
  projectId: string;
  document: SharedWorkspaceTemplateDocument;
  dismissedInvocations?: PipelinePackageInvocationDismissal[];
}

export interface ChatProjectTemplatePackageCommitRequest {
  analysisId: string;
  selectedOptionalResourceIds?: string[];
}

export interface ChatProjectTemplatePackageReadinessRequest {
  packages: PipelinePackageSummary[];
}

export interface ChatProjectTemplateDraft {
  name: string;
  description: string;
  color?: string;
  instructions: string;
  defaultPluginSelections: ChatTabPluginSelections;
}

export interface ChatProjectTemplateDocumentRequest {
  projectId: string;
  draft: ChatProjectTemplateDraft;
}

export interface ChatProjectTemplateDocumentResult {
  document: SharedWorkspaceTemplateDocument;
  omitted: { mcpServers: boolean; unresolvedRefs: string[] };
}

export interface ChatProjectTemplateShareRevokeRequest {
  projectId: string;
}

export interface ChatProjectTemplateShareInfo {
  externalId: string;
  sharePath: string;
  pinnedContentHash: string;
  upToDate: boolean;
  audience?: WorkspaceTemplateShareAudience;
  owner?: ResourceOwner;
}

export interface UpdateChatProjectRequest {
  projectId: string;
  name?: string;
  defaultPluginSelections?: ChatTabPluginSelections;
  color?: string;
  description?: string;
  defaultModel?: string;
  defaultPresetId?: string;
  presets?: StandaloneProjectPreset[];
  archiveRetentionDays?: number | null;
  autoArchiveDays?: number | null;
  alwaysShow?: boolean;
  starterPrompts?: WorkspaceTemplateStarterPrompt[];
  startPage?: ProjectStartPage | null;
}

export interface DeleteChatProjectRequest {
  projectId: string;
  chatDisposition: 'move' | 'delete';
  confirmedRepositories?: ConfirmedRepositories;
}

export interface ChatProjectListResponse {
  projects: ChatProjectData[];
}

export interface ChatProjectClaudeMdRequest {
  projectId: string;
}

export type ChatProjectInstructionFileName = 'AGENTS.md' | 'CLAUDE.md';

export interface ChatProjectClaudeMdResponse {
  content: string;
  fileName: ChatProjectInstructionFileName;
  layout: 'create-counterpart' | 'alias' | 'mirrors' | 'divergent';
  revision: string;
}

export interface SaveChatProjectClaudeMdRequest {
  projectId: string;
  content: string;
  revision: string;
}

export type SaveChatProjectClaudeMdResult =
  | { status: 'saved' }
  | { status: 'conflict'; reloadRequired: true; message: string }
  | {
      status: 'partial-save';
      reloadRequired: true;
      savedFiles: ChatProjectInstructionFileName[];
      failedFile: ChatProjectInstructionFileName;
      stage: 'primary' | 'mirror' | 'counterpart';
      failedFileMayHaveChanged: boolean;
      message: string;
    };

export interface SaveWorkspaceClaudeMdRequest {
  workspaceId: string;
  content: string;
}

export interface UpdateWorkspaceMetadataRequest {
  workspaceId: string;
  name?: string;
  color?: string;
  pinned?: boolean;
  itemSortMode?: SidebarSortMode;
  issueTracker?: IssueTrackerConnection | null;
  expectedRevision?: number;
}

export interface ReorderWorkspacesRequest {
  activeWorkspaceId: string;
  overWorkspaceId: string;
  expectedRevision?: number;
}

export interface ReorderWorktreesRequest {
  workspaceId: string;
  activeWorktreeId: string;
  overWorktreeId: string;
}

export interface ReadWorkspaceScriptsRequest {
  workspaceId: string;
}

export type DetectedAppCategory =
  | 'file-manager'
  | 'editor'
  | 'terminal'
  | 'git-gui';

export interface DetectedApp {
  id: string;
  name: string;
  category: DetectedAppCategory;
  icon: string;
}

export interface AppCandidate {
  id: string;
  name: string;
  appName?: string;
  executableNames?: string[];
  appPaths: string[];
  category: DetectedAppCategory;
}

export interface AppLaunchSpec {
  id: string;
  name: string;
  command: string;
  args: string[];
  cwd?: string;
  shell?: boolean;
}

export const APP_LAUNCH_NO_LONGER_AVAILABLE_MESSAGE =
  'Application is no longer available. Refresh the Applications settings and try again.';

export interface OpenInAppRequest {
  projectId: string;
  worktreeId: string;
  appId: string;
}

export interface GetWorktreePathRequest {
  projectId: string;
  worktreeId: string;
  repoId?: string;
}

export interface ListWorktreeRepoEntriesRequest {
  projectId: string;
  worktreeId: string;
}

export { PROFILE_ROLES, type ProfileRoleId };

export type OsNotificationNamedSound =
  | (typeof OS_NOTIFICATION_MACOS_SOUNDS)[number]
  | (typeof OS_NOTIFICATION_WINDOWS_SOUNDS)[number];

export type NotificationCategoryKey = keyof NotificationCategoryMap;

export interface OsNotificationShowRequest {
  id: string;
  title: string;
  body: string;
  silent?: boolean;
  sound?: OsNotificationNamedSound;
  closeOnTeardown?: true;
}

export const OS_NOTIFICATION_CLOSE_MAX_IDS = 256;

export interface OsNotificationShowResponse {
  shown: boolean;
  reason?: 'unsupported' | 'error';
}

export interface OsNotificationOptInResponse {
  enabled: boolean;
  delivered: boolean;
  reason?: 'os-denied' | 'unsupported' | 'error';
}

export interface OsNotificationClickEvent {
  id: string;
}

export type GlobalFocusShortcutFailureReason =
  | 'in-use'
  | 'reserved'
  | 'needs-modifier'
  | 'invalid';

export interface GlobalFocusShortcutStatus {
  enabled: boolean;
  accelerator: string;
  registered: boolean;
  failure?: GlobalFocusShortcutFailureReason;
  lastTriggeredAt?: string;
  platform: 'darwin' | 'win32' | 'linux';
}

export interface GlobalFocusShortcutUpdateRequest {
  enabled?: boolean;
  accelerator?: string;
}

export type GlobalFocusShortcutUpdateResponse =
  | { ok: true; status: GlobalFocusShortcutStatus }
  | {
      ok: false;
      reason: GlobalFocusShortcutFailureReason;
      accelerator: string;
      status: GlobalFocusShortcutStatus;
    };

export interface GlobalFocusShortcutApi {
  getStatus: () => Promise<GlobalFocusShortcutStatus>;
  update: (
    request: GlobalFocusShortcutUpdateRequest,
  ) => Promise<GlobalFocusShortcutUpdateResponse>;
  onStatusChanged: (
    cb: (status: GlobalFocusShortcutStatus) => void,
  ) => () => void;
}

export type LaunchAtLoginUnsupportedReason = 'platform' | 'development-build';

export interface LaunchAtLoginStatus {
  platform: 'darwin' | 'win32' | 'linux';
  supported: boolean;
  unsupportedReason?: LaunchAtLoginUnsupportedReason;
  enabled: boolean;
  pendingApproval: boolean;
}

export type LaunchAtLoginSetResult =
  | { ok: true; status: LaunchAtLoginStatus }
  | {
      ok: false;
      reason: 'refused' | 'unsupported';
      status: LaunchAtLoginStatus;
    };

export interface LaunchAtLoginApi {
  getStatus: () => Promise<LaunchAtLoginStatus>;
  setEnabled: (enabled: boolean) => Promise<LaunchAtLoginSetResult>;
  openSystemSettings: () => Promise<void>;
  onStatusChanged: (cb: (status: LaunchAtLoginStatus) => void) => () => void;
}

export const WORKFLOW_EDIT_SECTIONS = [
  'definition',
  'trigger',
  'runs',
] as const;
export type WorkflowEditSection = (typeof WORKFLOW_EDIT_SECTIONS)[number];

export type AppWindowConfirmCloseReason = 'close' | 'quit';

export interface AppWindowConfirmCloseRequest {
  requestId: string;
  reason: AppWindowConfirmCloseReason;
}

export type AppWindowConfirmCloseResponse =
  | { requestId: string; kind: 'shown' }
  | { requestId: string; kind: 'decided'; proceed: boolean };

export interface AppWindowConfirmCloseResponder {
  acknowledgeShown: () => void;
  resolve: (proceed: boolean) => void;
}

export interface AppWindowApi {
  setUnsavedChanges: (dirty: boolean) => Promise<void>;
  onConfirmClose: (
    cb: (
      request: AppWindowConfirmCloseRequest,
      responder: AppWindowConfirmCloseResponder,
    ) => void,
  ) => () => void;
}

export interface OsNotificationCloseEvent {
  id: string;
}

export {
  CODEX_SPEEDS,
  isCodexSpeed,
} from '@canopy/execution-engine/lib/codex-speed';
export type { CodexSpeed } from '@canopy/execution-engine/lib/codex-speed';
export type {
  CodexSpeedApi,
  CodexSpeedCatalog,
  CodexSpeedCatalogDenial,
  CodexSpeedCatalogModel,
  CodexSpeedCatalogRoute,
  CodexSpeedReadCapabilitiesOptions,
  CodexSpeedRouteCatalog,
  CodexSpeedRouteContext,
  CodexSpeedSetActiveRequest,
  CodexSpeedTierSource,
  ReadCodexSpeedRouteRequest,
} from '@canopy/execution-engine/types/codex-speed-capabilities';
export type {
  OverlayLayerApi,
  OverlayLayerEdgeAnchor,
  OverlayLayerFocusRequest,
  OverlayLayerFollow,
  OverlayLayerRect,
  OverlayLayerSetBoundsRequest,
  OverlayLayerSlot,
} from './types/overlay-layer';

export interface ResolvedAgentModelConfig {
  thinkingLevel: ThinkingLevel;
  speed: CodexSpeed;
  fastMode: boolean;
  contextWindow?: CodexContextWindowSetting;
}

export interface DataSharingOptInRequest {
  feature: DataSharingOptInFeature;
  organizationId: string | null;
}
export type DataSharingOptInRefusal =
  | 'invalid-request'
  | 'not-member'
  | 'account-unavailable'
  | 'enforcement-unavailable'
  | 'preferences-unavailable'
  | 'organization-prohibited'
  | 'save-failed';
export type DataSharingOptInResult =
  | {
      status: 'saved' | 'saved-application-failed';
      changedScopes: TelemetryScopeKey[];
      skippedScopes: TelemetryScopeKey[];
    }
  | { status: 'refused'; reason: DataSharingOptInRefusal };

export const AI_CREDITS_ROUTING_STATUS_EVENT_TYPE = 'canopy_ai_credits_routing';

export interface AiCreditsRoutingStatusEventData {
  type: typeof AI_CREDITS_ROUTING_STATUS_EVENT_TYPE;
  active: boolean;
  accountProxyRouted?: boolean;
  provider: AgentProviderType;
}

export function isAiCreditsRoutingStatusEventData(
  value: unknown,
): value is AiCreditsRoutingStatusEventData {
  return (
    isAiCreditsRoutingStatusRecord(value) &&
    value.type === AI_CREDITS_ROUTING_STATUS_EVENT_TYPE &&
    typeof value.active === 'boolean'
  );
}

function isAiCreditsRoutingStatusRecord(
  value: unknown,
): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export const AI_CREDITS_USAGE_LIMIT_EVENT_TYPE = 'canopy_usage_limit_reached';

export interface AiCreditsUsageLimitEventData {
  type: typeof AI_CREDITS_USAGE_LIMIT_EVENT_TYPE;
  provider: AgentProviderType;
  resetsAt?: number;
  detectedAt?: number;
}

export function isAiCreditsUsageLimitEventData(
  value: unknown,
): value is AiCreditsUsageLimitEventData {
  return (
    isAiCreditsRoutingStatusRecord(value) &&
    value.type === AI_CREDITS_USAGE_LIMIT_EVENT_TYPE &&
    (value.provider === 'claude' || value.provider === 'codex')
  );
}

export const AI_CREDITS_NO_BILLING_SOURCE_EVENT_TYPE =
  'canopy_ai_credits_no_billing_source';

export interface AiCreditsNoBillingSourceEventData {
  type: typeof AI_CREDITS_NO_BILLING_SOURCE_EVENT_TYPE;
  provider: AgentProviderType;
}

export function isAiCreditsNoBillingSourceEventData(
  value: unknown,
): value is AiCreditsNoBillingSourceEventData {
  return (
    isAiCreditsRoutingStatusRecord(value) &&
    value.type === AI_CREDITS_NO_BILLING_SOURCE_EVENT_TYPE &&
    (value.provider === 'claude' || value.provider === 'codex')
  );
}

export const TRANSIENT_RETRY_STATE_EVENT_TYPE = 'canopy_transient_retry_state';

export interface TransientRetryStateEventData {
  type: typeof TRANSIENT_RETRY_STATE_EVENT_TYPE;
  provider: AgentProviderType;
  active: boolean;
  attempt: number;
  maxAttempts: number;
  nextRetryAt: number | null;
  exhausted: boolean;
}

export interface TransientRetryStateSnapshotEntry extends UsageLimitedChatTarget {
  data: TransientRetryStateEventData;
}

export function isTransientRetryStateEventData(
  value: unknown,
): value is TransientRetryStateEventData {
  if (!isRecord(value)) return false;
  if (
    value.type !== TRANSIENT_RETRY_STATE_EVENT_TYPE ||
    (value.provider !== 'claude' &&
      value.provider !== 'codex' &&
      value.provider !== 'ollama') ||
    typeof value.active !== 'boolean' ||
    typeof value.attempt !== 'number' ||
    !Number.isInteger(value.attempt) ||
    value.attempt < 1 ||
    typeof value.maxAttempts !== 'number' ||
    !Number.isInteger(value.maxAttempts) ||
    value.maxAttempts < 1 ||
    value.attempt > value.maxAttempts ||
    typeof value.exhausted !== 'boolean'
  ) {
    return false;
  }
  const nextRetryAt = value.nextRetryAt;
  const hasValidNextRetryAt =
    nextRetryAt === null ||
    (typeof nextRetryAt === 'number' &&
      Number.isFinite(nextRetryAt) &&
      Number.isInteger(nextRetryAt) &&
      nextRetryAt >= 0);
  if (!hasValidNextRetryAt) return false;
  if (value.exhausted) {
    return (
      value.active &&
      value.attempt === value.maxAttempts &&
      value.nextRetryAt === null
    );
  }
  return value.active ? value.nextRetryAt !== null : value.nextRetryAt === null;
}

export const INGESTION_LAG_EVENT_TYPE = 'canopy_ingestion_lag';

export interface ChatIngestionLag {
  lagMs: number;
  source: 'provider' | 'receipt';
  sampledAtMs: number;
  catchingUp: boolean;
}

export interface ChatIngestionLagEventData {
  type: typeof INGESTION_LAG_EVENT_TYPE;
  lag: ChatIngestionLag | null;
}

export function isChatIngestionLagEventData(
  value: unknown,
): value is ChatIngestionLagEventData {
  if (!isRecord(value) || value.type !== INGESTION_LAG_EVENT_TYPE) return false;
  const lag = value.lag;
  if (lag === null) return true;
  return (
    isRecord(lag) &&
    typeof lag.lagMs === 'number' &&
    Number.isFinite(lag.lagMs) &&
    lag.lagMs >= 0 &&
    (lag.source === 'provider' || lag.source === 'receipt') &&
    typeof lag.sampledAtMs === 'number' &&
    Number.isFinite(lag.sampledAtMs) &&
    typeof lag.catchingUp === 'boolean'
  );
}

export const CHAT_NOTICE_EVENT_TYPE = 'canopy_chat_notice';

export interface ChatNoticeEventData {
  type: typeof CHAT_NOTICE_EVENT_TYPE;
  text: string;
}

export function isChatNoticeEventData(
  value: unknown,
): value is ChatNoticeEventData {
  return (
    isRecord(value) &&
    value.type === CHAT_NOTICE_EVENT_TYPE &&
    typeof value.text === 'string' &&
    value.text.trim().length > 0
  );
}

export const PROMPT_SUGGESTION_EVENT_TYPE = 'canopy_prompt_suggestion';

export interface PromptSuggestionEventData {
  type: typeof PROMPT_SUGGESTION_EVENT_TYPE;
  text: string;
  turnUserMessageId: string;
}

export function isPromptSuggestionEventData(
  value: unknown,
): value is PromptSuggestionEventData {
  return (
    isRecord(value) &&
    value.type === PROMPT_SUGGESTION_EVENT_TYPE &&
    typeof value.text === 'string' &&
    value.text.trim().length > 0 &&
    typeof value.turnUserMessageId === 'string' &&
    value.turnUserMessageId.length > 0
  );
}

export interface UsageLimitedChatEntry extends UsageLimitedChatTarget {
  usageResumeAccountEmail?: string;
  interruptedUserMessageId?: string;
  accountProxyConnectionId?: string;
  accountProxyAutoResumeSuppressed?: boolean;
  usageResumeAutoArmedAt?: number;
  provider: AgentProviderType;
  detectedAt: number;
  resetsAt?: number;
  resumeReason?: AccountChangeResumeReason;
  authenticationAttemptId?: string;
  workspaceName: string;
  chatTitle: string;
  workspaceType?: WorkspaceType;
}

export interface UsageLimitResumeInterruption {
  provider: 'claude' | 'codex';
  accountEmail: string;
  detectedAt: number;
  userMessageId: string;
}

export interface UsageLimitedChatsFile {
  version: 1;
  entries: UsageLimitedChatEntry[];
}

export interface UsageLimitedChatGroup {
  workspaceId: string;
  workspaceName: string;
  workspaceType: 'single-repo' | 'multi-repo' | 'cowork';
  workspaceColor?: string;
  chats: (UsageLimitedChatItem & {
    usageResumeInterruption?: UsageLimitResumeInterruption;
  })[];
}

export type ListUsageLimitedIdleChatsRequest = {
  provider: AgentProviderType;
  includeUsageResumeInterruption?: boolean;
} & (
  | {
      target?: undefined;
      includeResumePreview?: boolean;
    }
  | {
      target: UsageLimitedChatTarget;
      includeResumePreview?: never;
    }
);
export type ListUsageLimitedIdleChatsResponse = UsageLimitedChatGroup[];

export interface ResumeUsageLimitedChatsRequest {
  targets: UsageLimitedChatTarget[];
  requireClearUsageFor?: UsageLimitResumeInterruption;
}
export interface ResumeUsageLimitedChatsResponse {
  resumedCount: number;
  failedTargets: UsageLimitedChatTarget[];
}

export type UsageLimitedSessionTarget =
  | ({ kind: 'chat' } & UsageLimitedChatTarget)
  | {
      kind: 'pipeline';
      executionId: string;
      statusReasonIds: string[];
    };

export type UsageLimitedChatSessionItem = UsageLimitedChatItem & {
  kind: 'chat';
};

export interface UsageLimitedPipelineSessionItem {
  kind: 'pipeline';
  executionId: string;
  statusReasonIds: string[];
  provider?: AgentProviderType;
  pipelineName: string;
  detectedAt: number;
  resetsAt?: number;
  resumeReasons?: AccountChangeResumeReason[];
  pausedStepCount: number;
  modelLabels: string[];
  otherBlockingReasonCount: number;
  projectId?: string;
  worktreeId?: string;
  worktreeName?: string;
}

export type UsageLimitedSessionItem =
  | UsageLimitedChatSessionItem
  | UsageLimitedPipelineSessionItem;

export interface UsageLimitedSessionGroup {
  groupId: string;
  groupKind: 'workspace' | 'local';
  workspaceId?: string;
  workspaceName: string;
  workspaceType?: WorkspaceType;
  workspaceColor?: string;
  sessions: UsageLimitedSessionItem[];
}

export interface ListUsageLimitedIdleSessionsRequest {
  authenticationAttemptId?: string;
  provider?: AgentProviderType;
  resumeReason?: 'app_shutdown';
  includeResumePreview?: boolean;
}

export type ListUsageLimitedIdleSessionsResponse = UsageLimitedSessionGroup[];

export interface ResumeUsageLimitedSessionsRequest {
  authenticationAttemptId?: string;
  targets: UsageLimitedSessionTarget[];
}

export type ResumeQueueControl = 'pause' | 'resume' | 'stop' | 'dismiss';

export interface ResumeQueueItem {
  accountProxyConnectionId?: string;
  accountProxyDetectedAt?: number;
  target: UsageLimitedSessionTarget;
  providers?: AgentProviderType[];
  title: string;
  workspaceName: string;
  interruptionId: string;
}
export interface ResumeQueueEntry extends ResumeQueueItem {
  id: string;
  createdAt: number;
  status: 'waiting' | 'resuming' | 'resumed' | 'skipped' | 'failed' | 'stopped';
  error?: string;
}
export interface ResumeQueueSnapshot {
  suppressedAutomaticResumes?: Array<{
    targetKey: string;
    interruptionId: string;
  }>;
  version: 1;
  revision: number;
  paused: boolean;
  entries: ResumeQueueEntry[];
  error?: string;
}

export interface ResumeUsageLimitedSessionsResponse {
  resumedCount: number;
  staleCount: number;
  failedTargets: Array<{
    target: UsageLimitedSessionTarget;
    error: string;
  }>;
}

export const SET_AUTO_ARCHIVE_REQUESTED_EVENT_TYPE =
  'canopy_set_auto_archive_requested';

export interface SetAutoArchiveRequestedEventData {
  type: typeof SET_AUTO_ARCHIVE_REQUESTED_EVENT_TYPE;
  enabled: boolean;
}

export function isSetAutoArchiveRequestedEventData(
  value: unknown,
): value is SetAutoArchiveRequestedEventData {
  return (
    isRecord(value) &&
    value.type === SET_AUTO_ARCHIVE_REQUESTED_EVENT_TYPE &&
    typeof value.enabled === 'boolean'
  );
}

import type { SidebarNavLayout } from '@canopy/protocol/sidebar';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';

export type { SidebarNavLayout };

export interface SetApprovalDefaultPreferenceRequest {
  surface: keyof ApprovalDefaults;
  mode: ApprovalMode;
}

export interface SetPipelineDisabledPreferenceRequest {
  id: string;
  disabled: boolean;
}

export type PreferencesSavePatch = Omit<
  Partial<PreferencesData>,
  'usageData'
> & {
  usageData?: Partial<UsageDataPreferences>;
};

export interface PreferencesFile {
  version: 1;
  preferences: PreferencesData;
}

export type PreferencesLoadErrorReason = 'read' | 'parse' | 'version';

export interface PreferencesLoadErrorDetails {
  timestamp: string;
  reason: PreferencesLoadErrorReason;
  message: string;
  filePath: string;
  backupPath?: string;
  restoredFromPath?: string;
  code?: string;
  expectedVersion?: number;
  actualVersion?: unknown;
}

export interface PreferencesProjectionOptions {
  view?: 'runtime' | 'persisted';
  awaitAntigravityDefault?: 'chat' | 'worktree';
}

export interface PreferencesLoadResult extends PreferencesData {
  __dataDir?: ResolvedCanopyDataDir;
  __error?: PreferencesLoadErrorDetails;
  __preferencesUnconfirmed?: boolean;
  __oneWindowEnabled?: boolean;
  __modelFallbacks?: readonly ModelPreferenceFallback[];
  __managedDelegationRevocationIncomplete?: boolean;
  __rendererCodeCacheSchemeActive?: boolean;
  __rendererCodeCacheSchemeFellBack?: boolean;
  __rendererCodeCacheSchemeSwitchBackFailed?: boolean;
}

export interface PreferencesSaveResult extends PreferencesData {
  __managedDelegationRevocationIncomplete?: boolean;
  __preferencesUnconfirmed?: boolean;
}

export interface RepoSelection {
  name: string;
  path: string;
}

export interface RepoBrowseRequest {
  allowNonGit?: boolean;
}

export interface RepoBranchInfo {
  repoId: string;
  repoName: string;
  branch: string;
  baseBranch?: string | null;
  insertions?: number;
  deletions?: number;
  commitsAhead?: boolean;
  hasUncommittedChanges?: boolean;
  hasRemoteTrackingBranch?: boolean;
  hasUnpushedCommits?: boolean;
  hasUnpulledCommits?: boolean;
  hasBranchBeenPushed?: boolean;
  baseBranchExistsLocally?: boolean;
  baseBranchExistsInRemote?: boolean;
  hasOriginRemote?: boolean;
}

export interface DiffStatsBatchResponseItem {
  projectId: string;
  worktreeId: string;
  insertions: number;
  deletions: number;
  mode?: 'full' | 'diff_only';
  hasCommitsAhead?: boolean;
  branchName?: string;
  baseBranch?: string | null;
  defaultBranch?: string | null;
  repoBranches?: RepoBranchInfo[];
  hasUncommittedChanges?: boolean;
  hasRemoteTrackingBranch?: boolean;
  hasUnpushedCommits?: boolean;
  hasUnpulledCommits?: boolean;
  hasBranchBeenPushed?: boolean;
  canopyJsonHash?: string;
  baseBranchExistsLocally?: boolean;
  baseBranchExistsInRemote?: boolean;
  hasOriginRemote?: boolean;
  healthIssue?: WorktreeHealthIssue;
}

export interface ListBranchesRequest {
  projectId: string;
  worktreeId: string;
  repoId?: string;
}

export interface ListBranchesResponse {
  branches: BranchEntry[];
  defaultBranch: string | null;
}

export interface HomeBranchTargetsRequest {
  workspaceId: string;
}

export interface HomeGetCoworkRootRequest {
  workspaceId: string;
}

export interface HomeBranchTargetsResponse {
  supported: boolean;
  branches: BranchEntry[];
  defaultBranch: string | null;
  headUnborn?: boolean;
}

export type HomeDiscoveryTarget =
  | { kind: 'worktree'; worktreeId: string; repoId?: string }
  | { kind: 'cowork' }
  | {
      kind: 'baseline';
      repoId?: string;
    };

export interface HomeDiscoverEnvironmentRequest {
  workspaceId: string;
  target: HomeDiscoveryTarget;
  providerType?: 'claude' | 'codex';
  pluginSelections?: ChatTabPluginSelections;
  force?: boolean;
}

export interface HomeDiscoverEnvironmentResponse {
  discovery: WorktreeDiscovery | null;
}

export interface ConfigurationComposerAdvisorEnvironmentRequest {
  providerType?: 'claude' | 'codex';
  pluginSelections?: ChatTabPluginSelections;
}

export interface ConfigurationComposerAdvisorEnvironmentResponse {
  discovery: WorktreeDiscovery | null;
  repos: RepoFileIndex[];
}

export interface HomeFileIndexRequest {
  workspaceId: string;
  target: HomeDiscoveryTarget;
  force?: boolean;
}

export interface SwitchBranchRequest {
  projectId: string;
  worktreeId: string;
  branchName: string;
  isRemote: boolean;
  repoId?: string;
}

export interface SwitchBranchResponse {
  success: boolean;
  branchName: string;
}

export interface CreateBranchRequest {
  projectId: string;
  worktreeId: string;
  newBranchName: string;
  baseBranch: string;
  baseBranchIsRemote: boolean;
  baseBranchSource?: 'catalog';
  repoId?: string;
}

export interface CreateBranchResponse {
  success: boolean;
  branchName: string;
  branchExists?: boolean;
  failureMessage?: string;
  warning?: {
    code: 'checkout-command-failed';
    upstream: 'configured' | 'partial' | 'unset';
  };
}

export type {
  PlanDetectionRule,
  PlanDetectionRuleKind,
  WorkspacePlanDetectionConfig,
} from '@canopy/protocol/plan-detection';

export interface CanopyJsonPlanDetection {
  rules?: PlanDetectionRule[];
}

export interface RepoFileIndex {
  repoId: string;
  repoName: string;
  absolutePath: string;
  rootKind: 'git-repo' | 'workspace-root' | 'attachments' | 'standalone';
  files: FileIndexEntry[];
  truncated?: boolean;
}

export interface FileIndexResponse {
  repos: RepoFileIndex[];
}

export interface FileTreeRoot {
  repoId: string;
  repoName: string;
  absolutePath: string;
  rootKind: RepoFileIndex['rootKind'];
}

export interface FileTreeRootsResponse {
  roots: FileTreeRoot[];
  imageSaveSupport?: FileImageSaveSupport;
}

export interface CreateWorktreeResponse {
  id: string;
  displayName: string;
  branchName: string;
  botHold?: true;
  createdAt: string;
  trackedBaseBranch?: string | null;
  effectiveScripts?: ScriptOverrides;
  effectiveHooks?: HookOverrides;
  setupPhase?: 'git-pending' | 'git-ready';
}

export interface ArchiveWorktreeResponse {
  success: boolean;
  warnings: string[];
  removedTemporaryWorkspaceId?: string;
  removedTemporaryWorkspaceName?: string;
  refusal?: WorktreeArchiveTypedRefusal;
  cleanupErrorCode?: string;
}

export interface WorktreeDiscardDescribeRequest {
  recovery?: WorktreeRecoveryRequest;
  projectId: string;
  worktreeId: string;
  retainedArchives?: boolean;
}

export interface WorktreeDiscardRequest {
  projectId: string;
  worktreeId: string;
  confirmation: string;
  retainedArchives?: boolean;
}

export interface CreateWorktreeRequest extends SidebarItemGroupCreationOptions {
  submissionId?: string;
  projectId: string;
  relayedAction?: RelayedActionReference;
  repoPath: string;
  existingWorktreeIds: string[];
  worktreeId?: string;
  worktreeName?: string;
  baseWorktreeId?: string;
  baseBranch?: string;
  existingBranch?: string;
  suggestedBranch?: string;
  branchName?: string;
}

export interface ArchiveWorktreeRequest {
  repoPath?: string;
  projectId: string;
  worktreeId: string;
  expectedCreatedAt?: string;
  expectedBranchName?: string;
  deleteBranch?: boolean;
  lockAfterArchive?: boolean;
  deleteWithoutRetentionIfMissing?: boolean;
  remainingWorktreeOrder?: string[];
  expectedRemainingWorktreeOrder?: string[];
  typedRefusal?: boolean;
  runTeardown?: boolean;
}

export interface CheckWorktreeRemovalAdmissionRequest {
  workspaceId: string;
  worktreeIds: string[];
  expectedKind?: 'single-repo' | 'multi-repo';
}

export type CheckWorktreeRemovalAdmissionResponse =
  | { status: 'admitted' }
  | {
      status: 'refused';
      worktreeId: string;
      reason: 'source-unavailable' | 'checkout-shared';
      message: string;
    }
  | { status: 'unchecked' };

export interface RenameBranchRequest {
  projectId: string;
  worktreeId: string;
  newBranchName: string;
  repoId?: string;
}

export interface RenameBranchResponse {
  success: boolean;
  newBranchName: string;
}

export interface ScheduleTaskBranchNamingRequest {
  projectId: string;
  worktreeId: string;
  text: string;
  chatId?: string;
  selectedRepoId?: string;
}

export interface WorktreeGitReadyEvent {
  projectId: string;
  worktreeId: string;
  branchName: string;
  worktreeEffective?: WorktreeEffectiveOverrides;
}

export interface WorkspaceWorktreesUpdatedEvent {
  workspaceId: string;
  worktree?: WorktreeData;
  worktrees?: WorktreeData[];
}

export interface AddRemoteRepoRequest {
  remoteUrl: string;
  destinationDir: string;
}

export interface ProbeCloneDestinationRequest {
  remoteUrl: string;
  destinationDir: string;
}

export interface ProbeCloneDestinationResponse {
  repoName: string;
  candidateExists: boolean;
  reusablePath: string | null;
}

export interface InitLocalRepoRequest {
  name: string;
}

export interface GetRemoteUrlRequest {
  repoPath: string;
}

export interface GetRemoteUrlResponse {
  remoteUrl: string | null;
}

export interface LinkRemoteRequest {
  repoPath: string;
  remoteUrl: string;
  workspaceId?: string;
}

export interface BrowseDirResponse {
  canceled: boolean;
  directoryPath: string | null;
}

export function getThinkingUiOptionsForProvider(
  provider: AgentProviderType,
  model?: string,
): { value: ThinkingUiLevel; label: string }[] {
  return THINKING_UI_OPTIONS.filter((option) =>
    modelSupportsThinkingLevel(model, option.value, provider),
  );
}

export function getThinkingUiValueForProvider(
  level: ThinkingLevel | undefined,
  fallback: ThinkingLevel,
  provider: AgentProviderType,
  model?: string,
): ThinkingUiLevel {
  const normalized = normalizeThinkingForUi(level ?? fallback);
  return normalizeThinkingForUi(
    clampThinkingLevelForModel(normalized, model, provider),
  );
}

export function normalizeThinkingForProvider<T extends ThinkingLevel>(
  level: T,
  provider: AgentProviderType,
): T | StandardThinkingLevel {
  if (level === 'persistent' && provider !== 'codex') return 'high';
  if (!isChatThinkingLevel(level)) {
    return normalizePersistedThinkingLevel(level, 'medium');
  }
  return level;
}

export function buildClaudeThinkingFlagSettings(
  level: ThinkingLevel,
): Record<string, unknown> {
  if (level === 'off') {
    return { alwaysThinkingEnabled: false, ultracode: false };
  }
  if (level === 'ultra') {
    return {
      alwaysThinkingEnabled: true,
      effortLevel: 'xhigh',
      ultracode: true,
    };
  }
  const effortLevel = level === 'max' ? 'xhigh' : level;
  return { alwaysThinkingEnabled: true, effortLevel, ultracode: false };
}

export function modelConfigForProviderSupportsFastMode(
  provider: AgentProviderType,
): boolean {
  return provider === 'codex';
}

export function resolveProviderModelConfig(
  provider: AgentProviderType,
  selection: {
    thinkingLevel?: ThinkingLevel;
    modelConfig?: AgentModelConfig;
    codexFastModeEnabled?: boolean | null;
  },
  defaults: Partial<Record<AgentProviderType, AgentModelConfig>> | undefined,
): ResolvedAgentModelConfig {
  const defaultConfig = defaults?.[provider];
  const selectedConfig = selection.modelConfig;
  const thinkingCandidate =
    selectedConfig?.thinkingLevel ??
    selection.thinkingLevel ??
    (defaultConfig?.thinkingLevel === 'persistent'
      ? undefined
      : defaultConfig?.thinkingLevel) ??
    'high';
  if (thinkingCandidate === 'persistent' && provider !== 'codex') {
    throw new Error('Persistent effort requires a Codex chat.');
  }
  const thinkingLevel = normalizeThinkingForProvider(
    isChatThinkingLevel(thinkingCandidate) ? thinkingCandidate : 'high',
    provider,
  );
  const requestedSpeed =
    readCodexSpeedRecord(selectedConfig, selection.codexFastModeEnabled) ??
    readCodexSpeedRecord(defaultConfig) ??
    DEFAULT_CODEX_SPEED;
  const speed = modelConfigForProviderSupportsFastMode(provider)
    ? requestedSpeed
    : DEFAULT_CODEX_SPEED;
  const contextWindow =
    provider === 'codex'
      ? (selectedConfig?.contextWindow ?? defaultConfig?.contextWindow)
      : undefined;

  return {
    thinkingLevel,
    speed,
    fastMode: codexSpeedFastMode(speed),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
  };
}

export function isTerminalBackedInterfaceMode(
  mode: ChatInterfaceMode | undefined,
): mode is 'claude-code' | 'auto' {
  return mode === 'claude-code' || mode === 'auto';
}

export function omitModelFeatureFlags<T extends ConfiguredModelEntry>(
  entries: T[],
): T[] {
  return entries.map((entry) => {
    if (!('featureFlag' in entry)) {
      return entry;
    }
    const next = { ...entry };
    delete next.featureFlag;
    return next;
  });
}

export function resolveProviderAwareDefaultModel(
  preferred: ChatModel,
  fallback: ChatModel,
): ChatModel {
  return resolveKnownModel(preferred) ?? fallback;
}

export function defaultSummaryModel(): ChatModel {
  return resolveProviderAwareDefaultModel(
    DEFAULT_SUMMARY_MODEL,
    DEFAULT_SUMMARY_FALLBACK_MODEL,
  );
}

export function defaultLocalMemoryModel(): ChatModel {
  return resolveProviderAwareDefaultModel(
    DEFAULT_LOCAL_MEMORY_MODEL,
    DEFAULT_LOCAL_MEMORY_FALLBACK_MODEL,
  );
}

export function getModelGatewayConfig(
  model: string,
): GatewayModelConfig | undefined {
  const entry = getGatewayModelEntry(model);
  return entry
    ? {
        gatewayId: entry.gatewayId,
        family: entry.family,
        recommendedHarness: entry.recommendedHarness,
        gatewayOnly: entry.gatewayOnly,
        contextWindow: entry.contextWindow,
        supportsPromptCaching: entry.supportsPromptCaching,
        supportedThinkingLevels: [...entry.supportedThinkingLevels],
        toolSchemaProfile: entry.toolSchemaProfile,
      }
    : undefined;
}

export function getSupportedThinkingLevelsForModel(
  model: string | undefined,
  providerFallback?: AgentProviderType,
): readonly ThinkingLevel[] {
  return getEffectiveSupportedThinkingLevelsForModel(
    model,
    false,
    providerFallback,
  );
}

export function modelSupportsThinkingLevel(
  model: string | undefined,
  level: ThinkingLevel,
  providerFallback?: AgentProviderType,
  aiCreditsRouted = false,
): boolean {
  return getEffectiveSupportedThinkingLevelsForModel(
    model,
    aiCreditsRouted,
    providerFallback,
  ).includes(level);
}

export function toOllamaModelId(rawModelId: string): string {
  return `${OLLAMA_MODEL_PREFIX}${rawModelId}`;
}

export function isSelectableOllamaModel(
  model?: string | null,
): model is string {
  return typeof model === 'string' && OLLAMA_MODELS.includes(model);
}

export function resolveOverallDefault(
  byProvider: ModelDefaultsByProvider,
  provider: AgentProviderType,
): ProviderModelSelection {
  if (provider === 'ollama') {
    return byProvider.ollama ?? byProvider.claude;
  }
  if (provider === 'codex') {
    return byProvider.codex;
  }
  return byProvider.claude;
}

export function getProviderForChatModel(
  model: ChatModel,
  executionHarness?: ModelHarness,
): AgentProviderType | undefined {
  if (executionHarness === 'opencode') return 'opencode';
  if (
    (executionHarness === 'claude' || executionHarness === 'codex') &&
    getModelSource(model) === 'ai-gateway'
  )
    return executionHarness;
  return getProviderForModel(model);
}

export function resolvePersistedChatExecutionHarness(
  tab: Pick<
    PersistedChatTab,
    | 'executionHarness'
    | 'model'
    | 'providerType'
    | 'messages'
    | 'sdkSessionId'
    | 'transcript'
  >,
  hasStarted: boolean = Boolean(tab.sdkSessionId) ||
    (tab.transcript?.messageCount ?? tab.messages.length) > 0,
): ModelHarness {
  return (
    tab.executionHarness ??
    inferLegacyExecutionHarness({
      model: tab.model,
      providerType: tab.providerType,
      hasStarted,
    }) ??
    (tab.providerType === 'codex' ? 'codex' : 'claude')
  );
}

export function isClaudeModel(model: string): boolean {
  return CLAUDE_MODELS.includes(resolveModelAlias(model));
}

export function pinInheritingAgentModel(
  model: ChatModel,
  defaultModel: ChatModel | undefined,
): ChatModel {
  return isInheritingAgentModel(model) &&
    defaultModel !== undefined &&
    !isAgentModel(defaultModel)
    ? formatAgentRouteModelId(model, defaultModel)
    : model;
}

export function getAgentModelSelectionId(model: string): string {
  return parseAgentRouteModelId(model)?.agentId ?? model;
}

export type { AssistantMode };

export const GLOBAL_INSTRUCTIONS_SNAPSHOT_EVENT_TYPE =
  'global_instructions_snapshot';

export interface ChatSendAuthRefusal {
  message: string;
  failures: AuthDependencyFailure[];
}

export interface ChatSendRefusal {
  code:
    | 'model_gateway_refused'
    | 'remote_provider_move_refused'
    | 'workflow_chat_send_refused'
    | 'split_locked'
    | 'background_service_unavailable'
    | 'ollama_unavailable'
    | 'model_harness_assignments_unavailable'
    | CopilotVaultRefusalCode;
  message: string;
  saved?: true;
}

export interface ChatSendMessageResult {
  ownerChanged?: true;
  refusedAuthDependencies?: ChatSendAuthRefusal;
  refusedSend?: ChatSendRefusal;
  modelRoutingNotice?: string;
  disposition?: ChatSendMessageDisposition;
  watcherDeliveryHeld?: ChatWatcherHeldOutcome;
  stoppedSave?: 'pending';
}

export const STOPPED_SEND_PENDING_NOTICE =
  "Your stopped message isn't saved yet. It will show in its chat as soon as it is.";

export interface StoppedSendRequest extends ChatSendMessageRequest {
  savesStopped: true;
  stoppedOwner: string;
}

export const isStoppedSendRequest = (
  request: ChatSendMessageRequest,
): request is StoppedSendRequest =>
  'savesStopped' in request && request.savesStopped === true;

export interface ChatQueueSnapshotRequest {
  projectId: string;
  worktreeId: string;
}

export interface ChatQueueForceRequest extends ChatQueueEntryRequest {
  releaseHold?: true;
  entryRevision?: number;
}

export interface ChatQueueSetEditLockRequest extends ChatQueueEntryRequest {
  locked: boolean;
}

export interface ChatUpdatePluginsRequest {
  projectId: string;
  worktreeId: string;
  chatId: string;
  pluginSelections: ChatTabPluginSelections;
  disabledGlobalPluginSelections?: PluginSelectionTombstones;
  deferredToolsAllowed?: boolean;
  materializeCodexThread?: boolean;
  expectedCurrentThreadId?: string;
  selectedRepoId?: string;
  basedOnProjectDefaults?: ChatTabPluginSelections | null;
  basedOnChatPlugins?: Pick<
    PersistedChatTab,
    | 'pluginSelections'
    | 'disabledGlobalPluginSelections'
    | 'deferredToolsAllowed'
  >;
}

export interface ChatUpdatePluginsResponse {
  pluginSelections: ChatTabPluginSelections;
  disabledGlobalPluginSelections?: PluginSelectionTombstones;
  deferredToolsAllowed?: boolean;
  sdkSessionId?: string;
  defaultsChanged?: { projectDefaults: ChatTabPluginSelections };
}

export interface ChatCancelIpcRequest extends ChatCancelRequest {
  localStopId?: string;
  expectedUserMessageId?: string;
}

export interface ChatCancelResult {
  resumableTurn?: {
    userMessageId: string;
  };
  outcome?: 'stop_requested' | 'turn_not_active';
}

export type ChatResumeStoppedTurnRequest = ChatCancelRequest &
  Pick<
    ChatSendMessageRequest,
    | 'planMode'
    | 'approvalMode'
    | 'sessionApprovalRules'
    | 'modelConfig'
    | 'thinkingLevel'
    | 'model'
    | 'sdkSessionId'
    | 'globalInstructionsSnapshot'
    | 'codexReconstructionSeedId'
    | 'pluginSelections'
    | 'packageOverlay'
    | 'deferredToolsAllowed'
    | 'providerType'
    | 'executionHarness'
    | 'codexFastModeEnabled'
    | 'codexProposalMode'
    | 'selectedRepoId'
    | 'aiCreditsRouting'
    | 'subscriptionBillingOverride'
    | 'billing'
  > & {
    userMessageId: string;
  };

export type ChatResumeStoppedTurnDisposition =
  | 'dispatched'
  | 'in_progress'
  | 'already_dispatched'
  | 'stale'
  | 'failed';

export interface ChatResumeStoppedTurnResult {
  disposition: ChatResumeStoppedTurnDisposition;
  error?: string;
  retryable?: boolean;
}

export interface ChatResetToPointRequest {
  projectId: string;
  worktreeId: string;
  chatId: string;
  userMessageId: string;
}

export interface ChatResetToPointResponse {
  tab: PersistedChatTab;
}

export interface SessionExportRepoEntry {
  repoId: string;
  identityKey: string;
  remoteUrl?: string;
  name: string;
  branchName: string;
  headSha: string;
  diffFile?: string;
}

export interface SessionExportManifest {
  version: 1;
  appVersion: string;
  exportedAt: string;
  source: {
    projectId: string;
    worktreeId: string;
    chatId: string;
    workspaceName: string;
  };
  workspaceType: 'single-repo' | 'multi-repo' | 'cowork';
  tab: PersistedChatTab;
  repos: SessionExportRepoEntry[];
  inputAttachments?: Array<{ sourcePath: string; file: string }>;
  claudeSession?: {
    sessionId: string;
    file: string;
  };
  codexThread?: {
    threadId: string;
    files: string[];
  };
}

export interface ChatSessionExportRequest {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

export interface ChatSessionExportResponse {
  exportId: string;
  title: string;
  sizeBytes: number;
  warnings: string[];
}

export interface SessionCloudExportRepoSummary {
  name: string;
  branchName: string;
  remoteUrl?: string;
}

export interface SessionCloudExportSummary {
  id: string;
  title: string;
  workspaceName: string;
  workspaceType: string;
  repos: SessionCloudExportRepoSummary[];
  sizeBytes: number;
  createdAt: string;
  updatedAt: string;
}

export interface ChatSessionCloudExportListRequest {
  limit?: number;
  cursor?: string;
  q?: string;
}

export interface ChatSessionCloudExportListResponse {
  data: SessionCloudExportSummary[];
  nextCursor: string | null;
}

export interface ChatSessionCloudExportDeleteRequest {
  exportId: string;
}

export interface ChatSessionCloudExportDeleteResponse {
  deleted: true;
}

export interface ChatSessionImportRepoSummary {
  name: string;
  remoteUrl?: string;
  branchName?: string;
}

export interface ChatSessionImportManifestSummary {
  title: string;
  provider?: AgentProviderType;
  exportedAt: string;
  workspaceType: 'single-repo' | 'multi-repo' | 'cowork';
  repoCount: number;
  repos: ChatSessionImportRepoSummary[];
}

export interface ChatSessionImportWorkspaceSummary {
  workspaceId: string;
  workspaceName: string;
  workspaceType: 'single-repo' | 'multi-repo' | 'cowork';
  repoCount: number;
  repos: ChatSessionImportRepoSummary[];
}

export interface ChatSessionImportMissingRepo {
  name: string;
  remoteUrl?: string;
}

export interface ChatSessionImportInspectRequest {
  workspaceId: string;
  exportId: string;
}

export interface ChatSessionImportInspectResponse {
  exportId: string;
  manifestSummary: ChatSessionImportManifestSummary;
  workspaceSummary: ChatSessionImportWorkspaceSummary;
  match: 'exact' | 'superset' | 'mismatch';
  workspaceTypeCompatible: boolean;
  missingRepos: ChatSessionImportMissingRepo[];
  warnings: string[];
  capabilityReadiness?: ChatSessionImportCapabilityReadiness[];
}

export interface ChatSessionImportCapabilityReadiness {
  kind: 'plugin' | 'mcp';
  name: string;
  status: 'available' | 'missing';
  installable: boolean;
  setupHint?: string;
}

export interface ChatSessionImportRequest {
  exportId: string;
  workspaceId: string;
  installMissing?: boolean;
}

export interface ChatSessionImportDiscardRequest {
  exportId: string;
}

export interface ChatSessionImportDiscardResponse {
  discarded: true;
}

export interface ChatSessionImportResponse {
  projectId: string;
  worktreeId: string;
  chatId: string;
  warnings: string[];
  stagingRetained: boolean;
}

export interface ChatSessionImportedEvent {
  projectId: string;
  worktreeId: string;
  chatId: string;
  tab: PersistedChatTab;
  activateTab: boolean;
}

export type ExternalProjectSurface =
  | 'claude-code'
  | 'claude-desktop'
  | 'codex-cli'
  | 'codex-desktop'
  | 't3-code'
  | 'opencode'
  | 'custom-folder'
  | 'nested-repository';

export interface ExternalProjectNestedRepositories {
  count: number;
  complete: boolean;
}

export type ExternalProjectCandidateStatus =
  | 'available'
  | 'already-tracked'
  | 'already-imported'
  | 'unavailable';

export interface ExternalProjectSessionSummary {
  id: string;
  provider: ExternalProjectProvider;
  title: string | null;
  startedAt: string | null;
  lastActivityAt: string | null;
  continuable: boolean;
  importedChatId?: string;
  sizeBytes: number;
  backingProvider?: 'claude' | 'codex' | 'opencode';
  archived?: boolean;
  tier?: 'native' | 'history';
}

export interface ExternalProjectCandidate {
  id: string;
  providers: ExternalProjectProvider[];
  surfaces: ExternalProjectSurface[];
  displayName: string;
  rootPath: string;
  kind: 'git' | 'folder';
  headUnborn?: boolean;
  status: ExternalProjectCandidateStatus;
  statusReason?: string;
  trackedWorkspaceId?: string;
  linkedWorktreePaths: string[];
  lastActivityAt: string | null;
  sessions: ExternalProjectSessionSummary[];
  sessionCount: number;
  importableSessionCount: number;
  nestedRepositories?: ExternalProjectNestedRepositories;
  parentCandidateIds?: string[];
}

export interface ExternalProjectDiscoveryDiagnostic {
  source: string;
  message: string;
}

export interface ExternalProjectDetectedPlugin {
  marketplaceId: string;
  pluginName: string;
  displayName: string;
  providers: ExternalProjectProvider[];
}

export const EXTERNAL_PROJECT_MAX_CUSTOM_ROOTS = 50;

export interface ExternalProjectDiscoverRequest {
  providers?: ExternalProjectProvider[];
  customRoots?: string[];
}

export interface ExternalProjectDiscoverResponse {
  scanId: string;
  scannedAt: string;
  candidates: ExternalProjectCandidate[];
  diagnostics: ExternalProjectDiscoveryDiagnostic[];
  providersDetected: Record<ExternalProjectProvider, boolean>;
  detectedPlugins: ExternalProjectDetectedPlugin[];
  customRootCandidateIds?: Record<string, string>;
}

export interface ExternalProjectImportSelection {
  candidateId: string;
  importChats: boolean;
}

export interface ExternalProjectImportRequest {
  scanId: string;
  selections: ExternalProjectImportSelection[];
}

export type ExternalProjectImportItemStatus = 'imported' | 'skipped' | 'failed';

export interface ExternalProjectImportItemResult {
  candidateId: string;
  displayName: string;
  rootPath: string;
  status: ExternalProjectImportItemStatus;
  workspaceId?: string;
  workspaceType?: 'single-repo' | 'multi-repo' | 'cowork';
  chatsImported: number;
  chatsReadOnly: number;
  chatsSkipped: number;
  message?: string;
  retryable: boolean;
}

export interface ExternalProjectImportResponse {
  results: ExternalProjectImportItemResult[];
}

export interface ExternalProjectImportProgressEvent {
  scanId: string;
  candidateId: string;
  displayName: string;
  phase: 'project' | 'chats' | 'done';
  completedItems: number;
  totalItems: number;
  chatsCompleted?: number;
  chatsTotal?: number;
  result?: ExternalProjectImportItemResult;
}

export interface ExternalProjectProviderPresence {
  providerStoresPresent: boolean;
  providers?: Record<ExternalProjectProvider, boolean>;
}

export interface ExternalProjectImportInviteState {
  show: boolean;
  providerStoresPresent: boolean;
}

export interface ExternalProjectsApi {
  discover(
    req: ExternalProjectDiscoverRequest,
  ): Promise<ExternalProjectDiscoverResponse>;
  importProjects(
    req: ExternalProjectImportRequest,
  ): Promise<ExternalProjectImportResponse>;
  pickFolder(): Promise<string | null>;
  readInvite(): Promise<ExternalProjectImportInviteState>;
  acknowledgeInvite(): Promise<void>;
  readProviderPresence(): Promise<ExternalProjectProviderPresence>;
  onImportProgress(
    cb: (event: ExternalProjectImportProgressEvent) => void,
  ): () => void;
}

export type { ChatEvent };

export const CANOPY_USER_PROMPT_ACCEPTED_EVENT_TYPE =
  'canopy_user_prompt_accepted' as const;

export interface CanopyUserPromptAcceptedEventData {
  type: typeof CANOPY_USER_PROMPT_ACCEPTED_EVENT_TYPE;
  canopy_turn_user_message_id: string;
  canopy_consumed_pending_system_instruction_ids?: string[];
}

export const CANOPY_ACCEPTED_STAGED_PROMPT_FIELD =
  'canopy_staged_user_prompt' as const;
export const CANOPY_ACCEPTED_CLAIMS_CHAT_START_FIELD =
  'canopy_claims_chat_start' as const;

export {
  CANOPY_AUTH_FAILURE_EVENT_TYPE,
  isCanopyAuthFailureEventData,
} from '@canopy/protocol/auth-recovery';
export type { CanopyAuthFailureEventData } from '@canopy/protocol/auth-recovery';

export interface ChatTurnDiffEvent {
  type: 'turn_diff';
  userMessageId: string;
  files: ChangedFileInfo[];
  totalInsertions: number;
  totalDeletions: number;
  capturedAt: number;
  treeRefs?: TurnDiffTreeRef[];
}

export interface ChatLoadTabsRequest {
  projectId: string;
  worktreeId: string;
  establishRendererMergeBase?: boolean;
}

export interface ChatFlushScopeRequest {
  projectId: string;
  worktreeId: string;
}

export interface ChatForkOpenWorktreeTabsRequest {
  projectId: string;
  sourceWorktreeId: string;
  destinationWorktreeId: string;
  selectedTab?: {
    sourceTabId: string;
    destinationTab: PersistedChatTab;
    throughMessageId?: string;
  };
}

export interface ChatForkedTabBinding {
  destinationTabId: string;
  destinationFilePath?: string;
}

export interface ChatForkOpenWorktreeTabsResponse {
  tabBindings: Record<string, ChatForkedTabBinding>;
  failureCode?: 'source_approval_changed';
  selectedTabApprovalMode?: ApprovalMode;
}

export interface ChatAdhocMigrateTabsRequest {
  sourceWorkspaceId: string;
  sourceWorktreeId: string;
  destinationWorkspaceId: string;
  destinationWorktreeId: string;
  filePathRewrites: Array<{ fromRoot: string; toRoot: string }>;
  selectedRepoIdRewrites: Record<string, string>;
  sourceRootRepoIdRewrite?: string;
}

export interface ChatAdhocMigratedCopy {
  sourceTabId: string;
  destinationTabId: string;
}

export interface ChatAdhocMigrateTabsResponse {
  migratedTabIds: string[];
  copies?: ChatAdhocMigratedCopy[];
}

export interface GenerateHandoffSummaryRequest {
  projectId: string;
  worktreeId: string;
  conversationText: string;
  kind?: HandoffSummaryKind;
  chatId?: string;
  useDefaultModel?: true;
}

export type HandoffSummaryKind =
  | 'continue-on-other-harness'
  | 'stale-session'
  | 'archived-chat'
  | 'oversized-chat';

export type HandoffModelUnavailableReason =
  | 'local-unavailable'
  | 'unavailable'
  | 'unsupported';

export interface HandoffSummaryModelUnavailable {
  model: ChatModel;
  reason: HandoffModelUnavailableReason;
  defaultModel?: ChatModel;
}

export type GenerateHandoffSummaryResponse =
  | { summary: string; modelUnavailable?: never }
  | { summary?: never; modelUnavailable: HandoffSummaryModelUnavailable };

export interface ChatArchiveTabRequest {
  projectId: string;
  worktreeId: string;
  tabId: string;
  unread?: boolean;
  keepSession?: boolean;
}

export interface ChatMarkArchiveReadRequest {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

export interface ChatMarkAllArchivesReadRequest {
  projectId: string;
  worktreeId: string;
}

export interface ChatLoadArchivesRequest {
  projectId: string;
  worktreeId: string;
}

export interface ChatReadArchiveRequest {
  projectId: string;
  worktreeId: string;
  chatId: string;
  fullTranscript?: boolean;
}

export interface ChatRestoreArchiveRequest {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

export interface ChatReadArchiveResponse {
  tab: PersistedChatTab;
}

export interface ChatRestoreArchiveResponse {
  tab: PersistedChatTab;
}

export interface ForkCodexThreadRequest {
  projectId: string;
  worktreeId: string;
  chatId: string;
  selectedRepoId?: string;
  sourceThreadId: string;
  sourceProjectId?: string;
  sourceWorktreeId?: string;
  sourceChatId?: string;
  pluginSelections?: ChatTabPluginSelections;
  modelConfig?: AgentModelConfig;
  codexFastModeEnabled?: boolean;
}

export interface ForkCodexThreadResponse {
  forkedThreadId: string;
}

export interface ShowFileAnnotation {
  startLine: number;
  endLine?: number;
  title?: string;
  comment?: string;
}

export interface ShowFileRequest {
  path: string;
  view?: 'rich' | 'raw';
  line?: number;
  annotations?: ShowFileAnnotation[];
}

export interface OpenTurnFileRequest {
  path: string;
  focusReturnId?: string;
  target: ShowFilesWorkspaceTarget;
  origin: ShowFilesChatOrigin;
  reuseBrowserId?: string;
}

export interface ShowFilesRendererRequest {
  intent?: 'user' | 'agent';
  presentation?: ShowFilesPresentation;
  reason?: ShowFilesPresentationReason;
  handoffId?: string;
  focusReturnId?: string;
  files: ShowFileRequest[];
  target: ShowFilesWorkspaceTarget;
  origin: ShowFilesChatOrigin;
  reuseBrowserId?: string;
}

export interface ShowFilesRendererFileResult {
  opened?: boolean;
  activated?: boolean;
  deferred?: boolean;
  path: string;
  ok: boolean;
  absolutePath?: string;
  tabId?: string;
  openedIn?: 'browser';
  browserId?: string;
  warning?: string;
  error?: string;
}

export interface ShowFilesRendererResult {
  presentation?: ShowFilesPresentation;
  reason?: ShowFilesPresentationReason;
  activated?: boolean;
  deferred?: number;
  opened: number;
  failed: number;
  files: ShowFilesRendererFileResult[];
}

export function hasAnySelections(sel: ChatTabPluginSelections): boolean {
  return (
    (sel.collectionIds?.length ?? 0) > 0 ||
    (sel.bundleIds?.length ?? 0) > 0 ||
    (sel.skillRefs?.length ?? 0) > 0 ||
    (sel.pluginRefs?.length ?? 0) > 0 ||
    (sel.mcpServerRefs?.length ?? 0) > 0 ||
    (sel.unresolvedCapabilities?.length ?? 0) > 0
  );
}

export interface OrgMemoryFeedbackRequest {
  organizationExternalId: string;
  searchId: string;
  factId: string;
  rating?: MemoryFeedbackRating;
  comment?: string;
}

export interface OrgMemoryFeedbackResponse {
  recorded: boolean;
  feedback?: MemoryFactFeedback;
}

export interface OrgMemoryFeedbackQuery {
  organizationExternalId: string;
  searchId: string;
  factId: string;
}

export interface OrgMemoryFeedbackQueryResponse {
  feedback: MemoryFactFeedback | null;
  canSubmit: boolean;
}

export const ORG_MEMORY_USED_EVENT_TYPE = 'org_memory_used';

export interface OrgMemoryUsedEventData extends AppliedOrgMemoryTurn {
  type: typeof ORG_MEMORY_USED_EVENT_TYPE;
  localChatId: string;
  localMessageId: string;
}

export const IN_PLACE_SWITCH_PROVIDERS: readonly AgentProviderType[] = [
  'claude',
  'codex',
  'cursor',
  'copilot',
  'antigravity',
];

export function canSwitchProviderInPlace(
  from: AgentProviderType | undefined,
  to: AgentProviderType | undefined,
): boolean {
  return (
    from !== undefined &&
    to !== undefined &&
    from !== to &&
    IN_PLACE_SWITCH_PROVIDERS.includes(from) &&
    IN_PLACE_SWITCH_PROVIDERS.includes(to)
  );
}

export const CHAT_TAB_SETTINGS_PATCH_KEYS = [
  'customTitle',
  'unread',
  'description',
  'autoArchive',
  'pinned',
  'fileViewMode',
  'fileDiffContext',
  'filePath',
  'title',
  'providerType',
  'model',
  'modelSelectionMode',
  'modelExplicitlyChosen',
  'billingExplicitlyChosen',
  'thinkingLevelExplicit',
  'approvalMode',
  'sdkSessionId',
  'globalInstructionsSnapshot',
  'modelConfig',
  'thinkingLevel',
  'codexFastModeEnabled',
  'planMode',
  'proposalMode',
  'pluginSelections',
  'deferredToolsAllowed',
  'interfaceMode',
  'selectedRepoId',
  'attentionDismissedAt',
  'aiCreditsRouting',
  'subscriptionBillingOverride',
  'sharedRun',
  'scheduledSendDraft',
  'pendingRevertAttachmentPath',
  'newChatStartedWatcherPending',
  'newChatStartedWatcherFiredAt',
  'pendingPlanExit',
  'pendingPlanExitRequestId',
  'trackedPlanImplementation',
  'trackedPlanId',
  'trackedPlanSource',
  'trackedPlanReviewStatus',
  'hasOutstandingProposal',
  'latestRevisionNumber',
  'pendingSystemInstructions',
  'agentArtifactCarryByTurn',
] as const satisfies readonly (keyof ChatTabSettingsPatch | 'approvalMode')[];

export type ChatStateScopesDeclaration =
  | { kind: 'all' }
  | { kind: 'scopes'; scopes: ChatGetStateRequest[] };

export interface ChatInterestChatRef {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

export interface ChatInterestRunRef extends ChatInterestChatRef {
  delegationId: string;
  runGeneration: number;
}

export interface ChatInterestDeclaration {
  focused: ChatInterestChatRef[];
  warm: ChatInterestChatRef[];
  focusedRuns?: ChatInterestRunRef[];
  observabilityEntries?: boolean;
  acceptsMessagesOmitted?: true;
}

export interface ChatToolOutputCancelRequest {
  requestId: string;
}
export interface ChatVisualReadResult {
  data: string;
  offset: number;
  length: number;
  byteLength: number;
  sha256: string;
}

export type ChatGetStateResponse = ChatStateSnapshot;
export type ChatCommandResponse = ChatCommandResult;

export type {
  ArchivedContainerDiskUsage,
  ArchivedGitAttributePolicy,
  ArchivedGitChangesSummary,
  ArchivedGitRepoChangesSummary,
  ArchivedGitRepositoryState,
  ArchivedGitState,
  ArchivedPullRequestCapture,
  ArchivedPullRequestMetadata,
  ArchivedPullRequestRepositoryCapture,
  ArchivedPullRequestState,
} from '@canopy/core-runtime/node/archive/io/archived-git-state';

export interface ArchivedProjectMcpServer {
  serverId: string;
  configId: string;
  connectionId?: string;
}

export interface ArchivedContainerManifestBase {
  id: string;
  projectId: string;
  name: string;
  label?: string;
  createdAt: string;
  archivedAt: string;
  retentionDays: number;
  expiresAt: string;
  lockedAt?: string;
  chatCount: number;
  archivedChatCount: number;
  executionCount: number;
  executionRestorePending?: boolean;
  branchName?: string;
  workspaceType?: 'single-repo' | 'multi-repo';
  diskUsage?: ArchivedContainerDiskUsage;
  restoreScope?: 'workspace-root-only';
  originalWorktree?: WorktreeData;
  originalEntry?: CoworkWorkEntryData;
  projectMcpServers?: ArchivedProjectMcpServer[];
  restoredTo?: {
    kind: ArchivedContainerKind;
    id: string;
    restoredAt: string;
    createdAt?: string;
  };
}

export interface ArchivedContainerManifestV1 extends ArchivedContainerManifestBase {
  version: 1;
  kind: ArchivedContainerKind;
}

export type ArchivedGitBaseBranchSummary =
  | {
      repoId: string;
      repoName: string;
      status: 'complete';
      branchName: string;
      commit: string;
    }
  | {
      repoId: string;
      repoName: string;
      status: 'unavailable';
      branchName?: string;
    };

export interface ArchivedContainerManifestV2 extends ArchivedContainerManifestBase {
  version: 2;
  kind: 'worktree';
  workspaceType: 'single-repo' | 'multi-repo';
  originalWorktree: WorktreeData;
  originalEntry?: never;
  gitState: ArchivedGitState;
  gitChanges: ArchivedGitChangesSummary;
  pullRequestMetadata: ArchivedPullRequestCapture;
}

export type ArchivedContainerManifest =
  | ArchivedContainerManifestV1
  | ArchivedContainerManifestV2
  | ArchivedContainerRecoveryManifest;

export interface ArchivedContainerRecoveryManifest extends ArchivedContainerManifestBase {
  version: 3;
  kind: 'worktree';
  workspaceType: 'single-repo' | 'multi-repo';
  originalWorktree: WorktreeData;
  restoreStaging?: {
    kind: 'worktree';
    id: string;
    createdAt: string;
  };
  recovery: {
    kind: 'files-only';
    source: 'retained' | 'partial' | 'absent';
    digest: string;
    payloadId: string;
    gitCleanupPending?: boolean;
  };
}

export interface ArchivedContainerSummaryBase {
  id: string;
  projectId: string;
  name: string;
  label?: string;
  createdAt: string;
  archivedAt: string;
  retentionDays: number;
  expiresAt: string;
  lockedAt?: string;
  chatCount: number;
  archivedChatCount: number;
  executionCount: number;
  executionRestorePending?: boolean;
  branchName?: string;
  worktreeName?: string;
  workspaceType?: 'single-repo' | 'multi-repo';
  diskUsage?: ArchivedContainerDiskUsage;
  observedCostUsd?: number;
  restoredTo?: {
    kind: ArchivedContainerKind;
    id: string;
    restoredAt: string;
    createdAt?: string;
  };
}

export interface ArchivedContainerSummaryV1 extends ArchivedContainerSummaryBase {
  version: 1;
  kind: ArchivedContainerKind;
}

export interface ArchivedContainerSummaryV2 extends ArchivedContainerSummaryBase {
  version: 2;
  kind: 'worktree';
  baseBranches: ArchivedGitBaseBranchSummary[];
  gitChanges: ArchivedGitChangesSummary;
  pullRequestMetadata: ArchivedPullRequestCapture;
}

export type ArchivedContainerSummary =
  | ArchivedContainerSummaryV1
  | ArchivedContainerSummaryV2
  | (ArchivedContainerSummaryBase & {
      version: 3;
      kind: 'worktree';
      recovery: {
        kind: 'files-only';
        source: 'retained' | 'partial' | 'absent';
        gitCleanupPending?: boolean;
      };
    });

export interface ArchivedContainersListRequest {
  projectId: string;
}

export type ArchivedContainersListResponse = ArchivedContainerSummary[];

export interface ArchivedContainerIdentityRequest {
  projectId: string;
  containerId: string;
}

export const ARCHIVED_CONTAINER_CHANGES_DEFAULT_PAGE_SIZE = 250;
export const ARCHIVED_CONTAINER_CHANGES_MAX_PAGE_SIZE = 500;
export const ARCHIVED_CONTAINER_CHANGES_MAX_EXPLORABLE_RECORDS = 50_000;

export interface ArchivedContainerListChangesRequest extends ArchivedContainerIdentityRequest {
  cursor?: string;
  limit?: number;
}

export interface ArchivedContainerListChangesResponse {
  files: ChangedFileInfo[];
  totalCount: number;
  nextCursor: string | null;
  truncated: boolean;
}

export interface ArchivedContainerReadChangeDiffRequest extends ArchivedContainerIdentityRequest {
  repoId: string;
  filePath: string;
}

export type ArchivedContainerReadChangeDiffResponse = ActivityFileDiffResponse;

export type ArchivedContainerRefreshPullRequestsRequest =
  ArchivedContainerIdentityRequest;

export interface ArchivedContainerPullRequestRepoStatus {
  repoId: string;
  repoName: string;
  status: PrStatusData | null;
}

export interface ArchivedContainerRefreshPullRequestsResponse {
  repos: ArchivedContainerPullRequestRepoStatus[];
  fetchedAt: string;
}

export type ArchivedContainerListChatsRequest =
  ArchivedContainerIdentityRequest;

export interface ArchivedContainerListChatsResponse {
  chats: ArchivedChatSummary[];
}

export interface ArchivedContainerReadChatRequest extends ArchivedContainerIdentityRequest {
  chatId: string;
}

export interface ArchivedContainerReadChatResponse {
  tab: PersistedChatTab;
}

export type ArchivedContainerListExecutionsRequest =
  ArchivedContainerIdentityRequest;

export interface ArchivedContainerListExecutionsResponse {
  omitted?: ArchiveExecutionListResult['omitted'];
  executions: ExecutionSummary[];
  statesById: Record<string, ExecutionState>;
}

export interface ArchivedContainerReadExecutionRequest extends ArchivedContainerIdentityRequest {
  executionId: string;
}

export type ArchivedContainerReadExecutionResponse = ExecutionState;

export interface ArchivedContainerReadExecutionReportRequest extends ArchivedContainerIdentityRequest {
  executionId: string;
  kind: 'text' | 'json';
}

export interface ArchivedContainerReadExecutionReportResponse {
  truncated?: boolean;
  content: string;
  filePath: string;
}

export interface ArchivedContainerReadExecutionStepLogRequest extends StepLogLocator {
  projectId: string;
  containerId: string;
}

export interface ArchivedContainerReadExecutionStepLogResponse {
  truncated?: true;
  truncatedBytes?: number;
  lines: string[];
}

export type ArchivedContainerListAttachmentsRequest =
  ArchivedContainerIdentityRequest;

export interface ArchivedContainerListAttachmentsResponse {
  attachments: WorkspaceAttachmentItem[];
}

export type ArchivedContainerListPlansRequest =
  ArchivedContainerIdentityRequest;

export interface ArchivedContainerListPlansResponse {
  plans: TrackedPlanData[];
}

export type ArchivedContainerRestoreRequest = ArchivedContainerIdentityRequest;

export interface ArchivedContainerRestoreResponse {
  kind: ArchivedContainerKind;
  restoredWorktreeId?: string;
  restoredEntryId?: string;
  branchName?: string;
  warnings: string[];
}

export interface ArchivedContainerDeleteRequest extends ArchivedContainerIdentityRequest {
  onlyIfDeleted?: boolean;
}

export interface ArchivedContainerDeleteResponse {
  deleted: boolean;
}

export interface ArchivedContainerSetLockedRequest extends ArchivedContainerIdentityRequest {
  locked: boolean;
}

export type ArchivedContainerSetLockedResponse = ArchivedContainerSummary;

export interface SetWorkspaceArchiveRetentionRequest {
  workspaceId: string;
  archiveRetentionDays: number | null;
  autoArchiveDays?: number | null;
  autoArchiveDeleteBranch?: boolean;
}

export type SetWorkspaceArchiveRetentionResponse = void;

export interface SetWorkspaceStartPageRequest {
  workspaceId: string;
  startPage?: ProjectStartPage | null;
}

export interface SetWorkspacePrivateMemoryRequest {
  workspaceId: string;
  worktreeId?: string;
  privateMemory: boolean;
}

export type SetWorkspaceStartPageResponse = void;

export interface ResolveProjectStartPageRequest {
  projectId: string;
  worktreeId?: string;
}

export interface ResolvedProjectStartPage {
  startPage: ProjectStartPage;
  source: 'cowork' | 'local' | 'source';
}

export type ResolveProjectStartPageResponse = ResolvedProjectStartPage | null;

export interface ArchivedContainersChangedEvent {
  workspaceId: string;
}

export interface ArchivedContainersApi {
  list(
    request: ArchivedContainersListRequest,
  ): Promise<ArchivedContainersListResponse>;
  listChanges(
    request: ArchivedContainerListChangesRequest,
  ): Promise<ArchivedContainerListChangesResponse>;
  readChangeDiff(
    request: ArchivedContainerReadChangeDiffRequest,
  ): Promise<ArchivedContainerReadChangeDiffResponse>;
  refreshPullRequests(
    request: ArchivedContainerRefreshPullRequestsRequest,
  ): Promise<ArchivedContainerRefreshPullRequestsResponse>;
  listChats(
    request: ArchivedContainerListChatsRequest,
  ): Promise<ArchivedContainerListChatsResponse>;
  readChat(
    request: ArchivedContainerReadChatRequest,
  ): Promise<ArchivedContainerReadChatResponse>;
  listExecutions(
    request: ArchivedContainerListExecutionsRequest,
  ): Promise<ArchivedContainerListExecutionsResponse>;
  listAttachments(
    request: ArchivedContainerListAttachmentsRequest,
  ): Promise<ArchivedContainerListAttachmentsResponse>;
  listPlans(
    request: ArchivedContainerListPlansRequest,
  ): Promise<ArchivedContainerListPlansResponse>;
  readExecution(
    request: ArchivedContainerReadExecutionRequest,
  ): Promise<ArchivedContainerReadExecutionResponse>;
  readExecutionReport(
    request: ArchivedContainerReadExecutionReportRequest,
  ): Promise<ArchivedContainerReadExecutionReportResponse>;
  readExecutionStepLog(
    request: ArchivedContainerReadExecutionStepLogRequest,
  ): Promise<ArchivedContainerReadExecutionStepLogResponse>;
  restore(
    request: ArchivedContainerRestoreRequest,
  ): Promise<ArchivedContainerRestoreResponse>;
  delete(
    request: ArchivedContainerDeleteRequest,
  ): Promise<ArchivedContainerDeleteResponse>;
  setLocked(
    request: ArchivedContainerSetLockedRequest,
  ): Promise<ArchivedContainerSetLockedResponse>;
  onChanged(
    callback: (event: ArchivedContainersChangedEvent) => void,
  ): () => void;
}

export interface ChatActiveSessions {
  activeChatIds: string[];
  sessions?: ChatActiveSessionInfo[];
}

export interface ChatSessionSettingApplication {
  model: 'live' | 'next_turn';
  thinkingLevel: 'live' | 'next_turn';
}

export interface ChatSessionTurnSettings {
  model?: ChatModel;
  thinkingLevel?: ThinkingLevel;
}

export interface ChatActiveSessionInfo {
  chatId: string;
  projectId: string;
  worktreeId: string;
  providerType: AgentProviderType;
  executionHarness?: ModelHarness;
  model?: ChatModel;
  turnActive: boolean;
  createdAt: number;
  lastActivityAt: number;
  turnStartedAt?: number;
  turnElapsedMs?: number;
  turnCount: number;
  pendingMessageCount: number;
  activeBackgroundTaskCount?: number;
  lastEventType?: string;
  settingApplication?: ChatSessionSettingApplication;
  turnSettings?: ChatSessionTurnSettings;
}

export type WindowChatSendRequest = ChatSendMessageRequest & {
  readonly composerOwner?: number;
  readonly composerRunId?: string;
};

export interface ChatApi {
  getState(req: ChatGetStateRequest): Promise<ChatStateSnapshot>;
  searchTranscript(
    req: ChatTranscriptSearchRequest,
  ): Promise<ChatTranscriptSearchResult>;
  cancelTranscriptSearch(requestId: string): Promise<void>;
  getTranscriptPage(req: ChatTranscriptPageRequest): Promise<TranscriptPage>;
  readToolOutput(req: ChatToolOutputRequest): Promise<ChatToolOutputResponse>;
  cancelToolOutput(req: ChatToolOutputCancelRequest): Promise<void>;
  readVisual(req: ChatVisualReadRequest): Promise<ChatVisualReadResult>;
  command(req: ChatCommandRequest): Promise<ChatCommandResult>;
  onStateChanged(cb: (event: ChatStateChangedEvent) => void): () => void;
  setStateScopes(declaration: ChatStateScopesDeclaration): Promise<void>;
  setInterest(declaration: ChatInterestDeclaration): Promise<void>;
  sendMessage(req: WindowChatSendRequest): Promise<ChatSendMessageResult>;
  editQueuedMessage(
    req: ChatQueueEditRequest & { composerOwner?: number },
  ): Promise<void>;
  cancelQueuedMessage(req: ChatQueueEntryRequest): Promise<void>;
  forceQueuedMessage(req: ChatQueueForceRequest): Promise<void>;
  setQueuedMessageEditLock(req: ChatQueueSetEditLockRequest): Promise<void>;
  getChatQueueSnapshot(
    req: ChatQueueSnapshotRequest,
  ): Promise<ChatQueueUpdatedEvent[]>;
  onChatQueueUpdated(cb: (event: ChatQueueUpdatedEvent) => void): () => void;
  cancel(req: ChatCancelRequest): Promise<ChatCancelResult>;
  getContextUsage(
    req: ChatContextUsageRequest,
  ): Promise<ChatContextUsageBreakdown | null>;
  resumeStoppedTurn(
    req: ChatResumeStoppedTurnRequest,
  ): Promise<ChatResumeStoppedTurnResult>;
  cancelTransientRetry(req: ChatCancelRequest): Promise<void>;
  getTransientRetrySnapshot(): Promise<TransientRetryStateSnapshotEntry[]>;
  resetToPoint(req: ChatResetToPointRequest): Promise<ChatResetToPointResponse>;
  exportSession(
    req: ChatSessionExportRequest,
  ): Promise<ChatSessionExportResponse>;
  listSessionExports(
    req: ChatSessionCloudExportListRequest,
  ): Promise<ChatSessionCloudExportListResponse>;
  deleteSessionExport(
    req: ChatSessionCloudExportDeleteRequest,
  ): Promise<ChatSessionCloudExportDeleteResponse>;
  inspectSessionImport(
    req: ChatSessionImportInspectRequest,
  ): Promise<ChatSessionImportInspectResponse>;
  importSession(
    req: ChatSessionImportRequest,
  ): Promise<ChatSessionImportResponse>;
  discardSessionImport(
    req: ChatSessionImportDiscardRequest,
  ): Promise<ChatSessionImportDiscardResponse>;
  onChatSessionImported(
    cb: (event: ChatSessionImportedEvent) => void,
  ): () => void;
  onChatEvent(cb: (event: ChatEvent) => void): () => void;
  onScheduledTerminalPrompt(
    cb: (event: ClaudeTerminalScheduledPromptEvent) => void,
  ): () => void;
  onWindowCommand(cb: (command: ChatWindowCommand) => void): () => void;
  loadTabs(req: ChatLoadTabsRequest): Promise<ChatTabsFile>;
  flushScope(req: ChatFlushScopeRequest): Promise<void>;
  forkOpenWorktreeTabs(
    req: ChatForkOpenWorktreeTabsRequest,
  ): Promise<ChatForkOpenWorktreeTabsResponse>;
  adhocMigrateTabs(
    req: ChatAdhocMigrateTabsRequest,
  ): Promise<ChatAdhocMigrateTabsResponse>;
  archiveTab(req: ChatArchiveTabRequest): Promise<ArchivedChatSummary[]>;
  loadArchives(req: ChatLoadArchivesRequest): Promise<ArchivedChatSummary[]>;
  readArchive(req: ChatReadArchiveRequest): Promise<ChatReadArchiveResponse>;
  restoreArchive(
    req: ChatRestoreArchiveRequest,
  ): Promise<ChatRestoreArchiveResponse>;
  markArchiveRead(
    req: ChatMarkArchiveReadRequest,
  ): Promise<ArchivedChatSummary[]>;
  markAllArchivesRead(
    req: ChatMarkAllArchivesReadRequest,
  ): Promise<ArchivedChatSummary[]>;
  activeSessions(req: ChatLoadTabsRequest): Promise<ChatActiveSessions>;
  generateHandoffSummary(
    req: GenerateHandoffSummaryRequest,
  ): Promise<GenerateHandoffSummaryResponse>;
  forkCodexThread(
    req: ForkCodexThreadRequest,
  ): Promise<ForkCodexThreadResponse>;
  onMcpAskUser(cb: (event: McpAskUserEvent) => void): () => void;
  onMcpExpireAskUser(cb: (event: McpExpireAskUserEvent) => void): () => void;
  answerMcpQuestion(req: McpAnswerUserRequest): Promise<McpAnswerUserResponse>;
  dismissMcpQuestion(req: McpDismissUserRequest): Promise<void>;
  submitSecretRequest(
    req: SecretRequestSubmitRequest,
  ): Promise<SecretRequestSettleResponse>;
  declineSecretRequest(
    req: SecretRequestDeclineRequest,
  ): Promise<SecretRequestSettleResponse>;
  listAgentSecrets(
    req: AgentSecretsChatScope,
  ): Promise<AgentSecretsListResponse>;
  revokeAgentSecret(
    req: AgentSecretRevokeRequest,
  ): Promise<AgentSecretsActionResponse>;
  restartForAgentSecrets(
    req: AgentSecretsChatScope,
  ): Promise<AgentSecretsActionResponse>;
  onAgentSecretsChanged(
    callback: (event: AgentSecretsChangedEvent) => void,
  ): () => void;
  storePastedAgentSecret(
    req: AgentSecretStorePastedRequest,
  ): Promise<AgentSecretsActionResponse>;
  onPlanExitRequest(cb: (event: PlanExitRequestEvent) => void): () => void;
  togglePlanMode(req: PlanModeToggleRequest): Promise<void>;
  toggleCodexFastMode(req: CodexFastModeToggleRequest): Promise<void>;
  toggleThinkingLevel(req: ThinkingLevelToggleRequest): Promise<void>;
  changeModel(req: ModelChangeRequest): Promise<boolean>;
  updatePlugins(
    req: ChatUpdatePluginsRequest,
  ): Promise<ChatUpdatePluginsResponse>;
  onHookQueueRemoved(
    cb: (event: HookChatQueueRemovedEvent) => void,
  ): () => void;
  onHookTabStarted(cb: (event: HookChatTabStartedEvent) => void): () => void;
  onTabDescriptionUpdated(
    cb: (event: ChatTabDescriptionUpdatedEvent) => void,
  ): () => void;
  cancelQueuedHookChat(
    req: CancelQueuedHookChatRequest,
  ): Promise<CancelQueuedHookChatResponse>;
  forceQueuedHookChat(
    req: ForceQueuedHookChatRequest,
  ): Promise<ForceQueuedHookChatResponse>;
  setQueuedHookChatInterfaceMode(
    req: SetQueuedHookChatInterfaceModeRequest,
  ): Promise<SetQueuedHookChatInterfaceModeResponse>;
  preparePlanFileSystemInstruction(
    req: PreparePlanFileSystemInstructionRequest,
  ): Promise<PreparePlanFileSystemInstructionResponse>;
  cancelDeferredToolsReload(
    req: DeferredToolsReloadCancelRequest,
  ): Promise<DeferredToolsReloadAck>;
  onDeferredToolsReloadEvent(
    cb: (event: DeferredToolsReloadEvent) => void,
  ): () => void;
}

export type ChatSendMessageDisposition = 'dispatched' | 'already_accepted';

export {
  APPROVAL_FILE_CHANGE_MAX_CHARS,
  type ApprovalFileChange,
  type ApprovalPromptDecision,
  type ApprovalRequestDetails,
} from '@canopy/protocol/approvals';

export interface ApprovalSecretInputRequest {
  requestId: string;
  projectId: string;
  worktreeId: string;
  chatId: string;
  bindingId: string;
  secret: string;
  policyRevision?: number;
}

export interface ApprovalRespondRequest {
  requestId: string;
  projectId: string;
  worktreeId: string;
  chatId: string;
  decision: ApprovalPromptDecision;
  policyRevision?: number;
}

export interface ApprovalDismissRequest {
  requestId: string;
  projectId: string;
  worktreeId: string;
  chatId: string;
}

export interface ApprovalCancelledEvent {
  requestId: string;
}

export interface ApprovalAutoResolvedEvent {
  requestId: string;
  projectId: string;
  worktreeId: string;
  chatId: string;
  reason: 'mode-change';
  mode: ApprovalMode;
  previousMode?: ApprovalMode;
  resolutionMessage?: PersistedChatMessage;
}

export interface QueuedHookApprovalStatus {
  queueId: string;
  statusOrder: number;
  approvalMode?: ApprovalMode;
  reason: string;
}

export interface ApprovalModeSetResponse {
  chatApprovalMode?: ApprovalMode;
  queuedHookStatus?: QueuedHookApprovalStatus;
}

export interface ApprovalModeSetRequest {
  projectId: string;
  worktreeId: string;
  chatId: string;
  mode: ApprovalMode;
  previousMode?: ApprovalMode;
}

export interface ApprovalResolvedDefaultRequest {
  projectId: string;
  worktreeId?: string;
}

export interface ApprovalRulesListRequest {
  workspaceId?: string;
}

export interface ApprovalRulesListResponse {
  project: ApprovalRule[];
  global: ApprovalRule[];
}

export interface ApprovalRuleAddRequest {
  scope: 'project' | 'global';
  workspaceId?: string;
  rule: ApprovalRule;
}

export interface ApprovalRuleRemoveRequest {
  scope: 'project' | 'global';
  workspaceId?: string;
  ruleId: string;
}

export interface ApprovalRuleAddedEvent {
  projectId: string;
  worktreeId: string;
  chatId: string;
  rule: ApprovalRule;
}

export interface ApprovalsApi {
  respond(req: ApprovalRespondRequest): Promise<boolean>;
  respondSecretInput(req: ApprovalSecretInputRequest): Promise<boolean>;
  dismiss(req: ApprovalDismissRequest): Promise<boolean>;
  pendingRequests(): Promise<ApprovalRequestEvent[]>;
  setMode(req: ApprovalModeSetRequest): Promise<void | ApprovalModeSetResponse>;
  getResolvedDefault(
    req: ApprovalResolvedDefaultRequest,
  ): Promise<ApprovalMode>;
  listRules(req: ApprovalRulesListRequest): Promise<ApprovalRulesListResponse>;
  addRule(req: ApprovalRuleAddRequest): Promise<void>;
  removeRule(req: ApprovalRuleRemoveRequest): Promise<void>;
  onRequest(cb: (event: ApprovalRequestEvent) => void): () => void;
  onCancelled(cb: (event: ApprovalCancelledEvent) => void): () => void;
  onAutoResolved(cb: (event: ApprovalAutoResolvedEvent) => void): () => void;
  onRuleAdded(cb: (event: ApprovalRuleAddedEvent) => void): () => void;
}

export interface CursorAccount {
  email: string;
}
export type CursorAccountIntent = 'change' | 'sign-in';
export interface CursorSignInClient {
  signInLink?: boolean;
}
export interface CursorConnectionStatus {
  supported: boolean;
  installed: boolean;
  enabled: boolean;
  version: string;
  phase:
    | 'idle'
    | 'downloading'
    | 'verifying'
    | 'installing'
    | 'signing-out'
    | 'signing-in'
    | 'connected';
  percent?: number;
  archiveBytes?: number;
  account?: CursorAccount | null;
  signInUrl?: string;
}
export interface CursorConnectionApi {
  listModels(): Promise<CursorModelEntry[]>;
  status(): Promise<CursorConnectionStatus>;
  connect(): Promise<CursorConnectionStatus>;
  cancel(): Promise<void>;
  disconnect(): Promise<void>;
  account(): Promise<CursorAccount | null>;
  changeAccount(intent: CursorAccountIntent): Promise<CursorConnectionStatus>;
  onProgress(callback: (status: CursorConnectionStatus) => void): () => void;
}

export interface CursorApprovalCheckResult {
  outcome: 'allowed' | 'denied' | 'cancelled' | 'error';
  filePath?: string;
  message?: string;
  hookObserved: boolean;
  processExited: boolean;
}

export interface CursorApprovalCheckApi {
  available(): Promise<boolean>;
  run(binaryPath: string): Promise<CursorApprovalCheckResult>;
  cancel(): Promise<void>;
}

export interface McpSecretRequestOutcome {
  action: 'provide' | 'decline';
  secrets: Array<{
    name: string;
    state: 'provided' | 'skipped';
    source?: 'entered' | 'chat';
  }>;
}

export interface SecretRequestSubmitRequest {
  requestId: string;
  values: Record<string, string>;
  useHeld: string[];
}

export interface SecretRequestDeclineRequest {
  requestId: string;
}

export interface SecretRequestSettleResponse {
  accepted: boolean;
  error?: string;
  reason?: 'ended' | 'answered';
}

export interface AgentSecretsChatScope {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

export interface AgentSecretsChangedEvent extends AgentSecretsChatScope {
  valuesChanged: boolean;
}

export interface AgentSecretSummary {
  name: string;
  scope: 'chat' | 'project';
  createdAt: number;
  expiresAt: number;
  lastUsedAt?: number;
  storage: 'encrypted' | 'session';
}

export type AgentSecretsAmbientStatus =
  | 'live'
  | 'next-message'
  | 'restart'
  | 'restart-pending'
  | 'off'
  | 'none';

export interface AgentSecretsListResponse {
  secrets: AgentSecretSummary[];
  ambient: AgentSecretsAmbientStatus;
}

export interface AgentSecretRevokeRequest extends AgentSecretsChatScope {
  name: string;
}

export interface AgentSecretsActionResponse {
  ok: boolean;
  error?: string;
}

export interface AgentSecretStorePastedRequest extends AgentSecretsChatScope {
  name: string;
  value: string;
}

export interface McpAskUserEvent {
  requestId: string;
  projectId: string;
  worktreeId: string;
  chatId: string;
  questions: McpQuestion[];
  toolUseId?: string;
}

export interface McpAnswerUserRequest {
  requestId: string;
  answers: McpQuestionAnswer[];
}

export interface McpAnswerUserResponse {
  accepted: boolean;
  sentAsMessage?: true;
}

export interface McpDismissUserRequest {
  requestId: string;
}

export interface McpExpireAskUserEvent {
  requestId: string;
}

export type PlanFileInstructionPurpose = 'authored-plan' | 'active-plan';

export interface PreparePlanFileSystemInstructionRequest {
  projectId: string;
  worktreeId: string;
  planId: string;
  purpose?: PlanFileInstructionPurpose;
  viewedRevisionNumber?: number;
}

export interface PreparePlanFileSystemInstructionResponse {
  instruction?: PendingSystemInstruction;
}

export interface TrackedPlanRevisionData {
  proposalRequestId?: string;
  revisionNumber: number;
  content: string;
  source: TrackedPlanSource;
  reviewStatus: TrackedPlanReviewStatus;
  createdAt: string;
  approvedAt?: string;
  dismissedAt?: string;
}

export type TrackedPlanShareSyncStatus =
  | 'pending'
  | 'syncing'
  | 'synced'
  | 'error';

export interface TrackedPlanShareState {
  serverId: string;
  remoteId: string;
  shareScope: 'private' | 'team' | 'organization';
  ownerAccountId?: string;
  teamId?: string;
  organizationId?: string;
  syncStatus: TrackedPlanShareSyncStatus;
  lastSyncedAt?: string;
  lastSyncedLocalRevisionNumber?: number;
  lastSyncedRemoteRevisionNumber?: number;
  lastSyncedSnapshotHash?: string;
  lastSyncError?: string;
}

export interface TrackedPlanListWithSkippedResult {
  plans: TrackedPlanData[];
  skipped?: number;
}

export interface TrackedPlanData {
  id: string;
  projectId: string;
  worktreeId: string;
  source: TrackedPlanSource;
  proposalChatId?: string;
  title: string;
  content: string;
  reviewStatus: TrackedPlanReviewStatus;
  createdAt: string;
  updatedAt: string;
  latestRevisionNumber: number;
  approvedAt?: string;
  dismissedAt?: string;
  revisions: TrackedPlanRevisionData[];
  linkedExecutionIds: string[];
  hidden?: boolean;
  diagrams?: PlanDiagramArtifacts;
  commentThreads?: PlanCommentThread[];
  lastEditSource?: PlanEditSource;
  sourceFilePath?: string;
  sourceRepoId?: string;
  share?: TrackedPlanShareState;
}

export interface TrackedPlanListEntry extends TrackedPlanData {
  latestProposalRequestId?: string;
}

export interface TrackedPlansFile {
  version: 1;
  plans: TrackedPlanData[];
}

export interface SaveTrackedPlanCommentsRequest {
  projectId: string;
  worktreeId: string;
  planId: string;
  commentThreads: PlanCommentThread[];
}

export interface GenerateTrackedPlanDiagramsRequest {
  projectId: string;
  worktreeId: string;
  planId: string;
}

export type DeleteTrackedPlanRequest = TrackedPlanGetRequest;

export interface ImportTrackedPlanRequest {
  projectId: string;
  worktreeId: string;
  filePath?: string;
  repoId?: string;
  initiationSource?: UsageInitiationSource;
  originChatId?: string;
  alreadyTrackedPlanId?: string;
}

export interface ImportTrackedPlanResponse {
  plan: TrackedPlanData | null;
  trackedPlanFilePath: string;
  originChatNotTold?: true;
}

export type DetectedPlanStatus = 'detected' | 'dismissed' | 'imported';

export interface DetectedPlanEntry {
  id: string;
  sourceRepoId: string;
  sourceFilePath: string;
  status: DetectedPlanStatus;
  bannerSeen: boolean;
  detectedInChatId: string;
  detectedAt: string;
  importedPlanId?: string;
}

export interface DetectedPlansFile {
  version: 1;
  entries: DetectedPlanEntry[];
}

export interface DetectedPlansListRequest {
  projectId: string;
  worktreeId: string;
}

export interface DetectedPlansScanRequest extends DetectedPlansListRequest {
  chatId: string;
  candidatePaths: string[];
}

export interface DetectedPlansScanResponse {
  entries: DetectedPlanEntry[];
  newlyDetected: DetectedPlanEntry[];
}

export interface DetectedPlanUpdateRequest extends DetectedPlansListRequest {
  entryId: string;
  status?: DetectedPlanStatus;
  bannerSeen?: boolean;
  importedPlanId?: string;
}

export interface DetectedPlansUpdatedEvent {
  projectId: string;
  worktreeId: string;
  entries: DetectedPlanEntry[];
}

export type RefreshTrackedPlanCommentsRequest = TrackedPlanGetRequest;

export interface TrackedPlanFileVisibilityRequest {
  projectId: string;
  worktreeId: string;
  planId: string;
  consumerId: string;
  visible: boolean;
}

export interface ShareTrackedPlanRequest extends TrackedPlanGetRequest {
  shareScope?: 'private' | 'team' | 'organization';
  teamId?: string;
  organizationId?: string;
}

export type UnshareTrackedPlanRequest = TrackedPlanGetRequest;

export interface ShareTrackedPlanResponse {
  plan: TrackedPlanData | null;
}

export interface ShareRunRequest {
  projectId: string;
  worktreeId: string;
  chatId: string;
  shareScope?: RunShareScope;
  teamId?: string;
  organizationId?: string;
  preserveExistingOwner?: boolean;
}

export type ShareRunBlockedReason =
  | 'no-activity'
  | 'blocked-by-org-policy'
  | 'blocked-by-org-billing';

export interface ShareRunResponse {
  externalId: string | null;
  reason?: ShareRunBlockedReason;
  auditRetentionDays?: number;
  blockedByOrganizationNames?: string[];
}

export interface ShareRunEligibilityRequest {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

export interface ShareRunEligibilityResponse {
  shareable: boolean;
  reason?: ShareRunBlockedReason;
  auditRetentionDays: number;
  blockedByOrganizationNames?: string[];
}

export interface UnshareRunRequest {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

export interface UnshareRunResponse {
  unshared: boolean;
}

export interface RunCommentSessionRef {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

export type ListRunCommentsRequest = RunCommentSessionRef;

export type ListRunCommentsResponse = PublicationCommentListResult;

export interface CreateRunCommentThreadRequest extends RunCommentSessionRef {
  body: string;
  anchor?: SharedRunCommentAnchor;
}

export interface ReplyRunCommentThreadRequest extends RunCommentSessionRef {
  threadId: string;
  body: string;
}

export interface RunCommentSendOptions {
  idempotencyKey: string;
}

export interface SetRunCommentThreadStatusRequest extends RunCommentSessionRef {
  threadId: string;
  status: SharedRunCommentThreadStatus;
}

export type RunCommentMutationResponse = PublicationCommentMutationResult;

export interface MarkRunCommentsSeenRequest extends RunCommentSessionRef {
  commentRevision: number;
  externalId?: string;
}

export interface MarkRunCommentsSeenResponse {
  lastSeenCommentRevision: number;
  unreadCommentCount: number;
}

export interface RunCommentsUpdatedEvent extends RunCommentSessionRef {
  externalId: string;
  commentRevision: number;
  lastSeenCommentRevision: number;
  unreadCommentCount: number;
  ownCommentsOnly: boolean;
}

export interface RunsApi {
  share(
    request: ShareRunRequest,
  ): Promise<ShareOperationResult<ShareRunResponse>>;
  unshare(request: UnshareRunRequest): Promise<UnshareRunResponse>;
  checkShareEligibility(
    request: ShareRunEligibilityRequest,
  ): Promise<ShareRunEligibilityResponse>;
  listComments(
    request: ListRunCommentsRequest,
  ): Promise<ListRunCommentsResponse>;
  createCommentThread(
    request: CreateRunCommentThreadRequest,
    options?: RunCommentSendOptions,
  ): Promise<RunCommentMutationResponse>;
  replyToCommentThread(
    request: ReplyRunCommentThreadRequest,
    options?: RunCommentSendOptions,
  ): Promise<RunCommentMutationResponse>;
  setCommentThreadStatus(
    request: SetRunCommentThreadStatusRequest,
  ): Promise<RunCommentMutationResponse>;
  markCommentsSeen(
    request: MarkRunCommentsSeenRequest,
  ): Promise<MarkRunCommentsSeenResponse>;
  onCommentsUpdated(
    callback: (event: RunCommentsUpdatedEvent) => void,
  ): () => void;
}

export interface PlanModeToggleRequest {
  projectId: string;
  worktreeId: string;
  chatId: string;
  enabled: boolean;
}

export interface CodexFastModeToggleRequest {
  projectId: string;
  worktreeId: string;
  chatId: string;
  enabled: boolean;
  speed?: CodexSpeed;
}

export interface ThinkingLevelToggleRequest {
  projectId: string;
  worktreeId: string;
  chatId: string;
  level: ThinkingLevel;
}

export interface ModelChangeRequest {
  executionHarness?: ModelHarness;
  projectId: string;
  worktreeId: string;
  chatId: string;
  model: ChatModel;
  lockedProvider?: AgentProviderType;
  lockedHarness?: ModelHarness;
  providerSwitchConfirmed?: true;
  notice?: ChatModelChangeNotice;
}

export interface StandaloneChatMeta {
  id: string;
  title?: string;
  customTitle?: string;
  description: string;
  createdAt: string;
  messageCount?: number;
  lastMessageAt?: string;
  pluginSelections?: ChatTabPluginSelections;
  providerType?: AgentProviderType;
  archived?: boolean;
  archivedAt?: string;
  sharedRun?: SharedRunMetadata;
}

export interface StandaloneChatMetaFile {
  version: 1;
  id: string;
  title?: string;
  customTitle?: string;
  description: string;
  createdAt: string;
  messageCount?: number;
  lastMessageAt?: string;
  pluginSelections?: ChatTabPluginSelections;
  providerType?: AgentProviderType;
  archived?: boolean;
  archivedAt?: string;
  sharedRun?: SharedRunMetadata;
}

export interface StandaloneChatListResponse {
  chats: StandaloneChatMeta[];
}

export interface CoworkWorkEntriesFile {
  version: 1;
  entries: CoworkWorkEntryData[];
  firstTaskCommitted?: true;
}

export interface CoworkWorkEntryMeta {
  id: string;
  hasUserChanges?: boolean;
  pinned?: boolean;
  title: string;
  createdAt: string;
  lastTouchedAt?: string;
  status?: 'active' | 'done';
  lastMessageAt?: string;
  providerType?: AgentProviderType;
  chatCount: number;
  sharedRun?: SharedRunMetadata;
  unreadChats?: WorktreeChatBadgeChatRef[];
  hasActiveChat?: boolean;
  createdBy?: TaskCreator;
  messagingChannel?: MessagingChannelId;
}

export interface CoworkWorkEntryListRequest {
  projectId: string;
}

export interface CoworkWorkEntryListResponse {
  entries: CoworkWorkEntryMeta[];
}

export interface CoworkWorkEntryCreateRequest extends SidebarItemGroupCreationOptions {
  projectId: string;
  title?: string;
  skipEmptyEntryReuse?: boolean;
}

export interface CoworkWorkEntryCreateResponse {
  entry: CoworkWorkEntryMeta;
  reusedExistingEmpty: boolean;
}

export interface CoworkWorkEntryUpdateRequest {
  projectId: string;
  entryId: string;
  title?: string | null;
  status?: 'active' | 'done';
  pinned?: boolean;
}

export interface CoworkWorkEntryReorderRequest {
  projectId: string;
  entryIds: string[];
}

export interface CoworkWorkEntryDeleteRequest {
  projectId: string;
  entryId: string;
  lockAfterArchive?: boolean;
}

export interface CoworkWorkEntryDeleteResponse {
  browserCleanupPending: boolean;
}

export interface CoworkWorkEntryResolveChatRequest {
  projectId: string;
  chatId: string;
}

export interface CoworkWorkEntryResolveChatResponse {
  entryId: string | null;
  archivedInEntryId: string | null;
}

export interface WorkEntriesApi {
  list: (
    req: CoworkWorkEntryListRequest,
  ) => Promise<CoworkWorkEntryListResponse>;
  create: (
    req: CoworkWorkEntryCreateRequest,
  ) => Promise<CoworkWorkEntryCreateResponse>;
  update: (req: CoworkWorkEntryUpdateRequest) => Promise<void>;
  reorder: (req: CoworkWorkEntryReorderRequest) => Promise<void>;
  delete: (
    req: CoworkWorkEntryDeleteRequest,
  ) => Promise<CoworkWorkEntryDeleteResponse>;
  resolveChat: (
    req: CoworkWorkEntryResolveChatRequest,
  ) => Promise<CoworkWorkEntryResolveChatResponse>;
}

export interface AppAdvisorWorkspaceSettingsFile {
  version: 1;
  description?: string;
  archiveRetentionDays?: number | null;
  autoArchiveDays?: number | null;
}

export type AppAdvisorSettingsLoadRequest = undefined;
export type AppAdvisorSettingsLoadResponse = AppAdvisorWorkspaceSettingsFile;

export interface AppAdvisorSettingsSaveRequest {
  description?: string;
  archiveRetentionDays?: number | null;
  autoArchiveDays?: number | null;
}

export type AppAdvisorSettingsSaveResponse = AppAdvisorWorkspaceSettingsFile;

export type AppAdvisorSettingsViewResponse = RemoteControlAppAdvisorSettings;
export type AppAdvisorSettingsPatchRequest =
  RemoteControlAppAdvisorSettingsSavePayload;
export type AppAdvisorSettingsPatchResponse =
  | { ok: true; instructionsRevision?: string }
  | {
      ok: false;
      code: 'invalid_payload' | 'instructions_changed';
      error: string;
    };

export type AppAdvisorClaudeMdLoadRequest = undefined;
export type AppAdvisorClaudeMdLoadResponse = OrchestratorInstructionsDraft;
export type AppAdvisorClaudeMdSaveRequest = OrchestratorInstructionsDraft;
export type AppAdvisorClaudeMdSaveResponse = string;

export interface AppAdvisorWindowUiState {
  groupEditorId?: string | null;
  botId?: string | null;
  activeWorkEntryId: string | null;
  activeChatId: string | null;
  shownWorkEntryId?: string | null;
  navCollapsed: boolean;
  settingsModalOpen: boolean;
  archivedOverviewOpen: boolean;
  archivedOverviewWorkspaceId: string | null;
  emptyTrashConfirmationOpen: boolean;
  emptyTrashRunning: boolean;
  lastArchivedOverviewRequestId: string | null;
  lastArchivedOverviewConfirmationOpened: boolean | null;
  hasUnsentDraft?: boolean;
  batchRemovalDialog?: AppAdvisorWindowBatchRemovalDialog | null;
}

export type AppAdvisorWindowUiStateFields = {
  [K in keyof Required<AppAdvisorWindowUiState>]: AppAdvisorWindowUiState[K];
};

export interface AppAdvisorWindowBatchRemovalDialog {
  open: true;
  mode: 'archive' | 'delete';
  count: number;
  phase: 'confirm' | 'running' | 'results';
}

export type AppAdvisorWindowUiStateReportRequest = AppAdvisorWindowUiState;
export type AppAdvisorWindowUiStateReportResponse = void;

export interface StandaloneProjectFile {
  version: 1;
  id: string;
  name: string;
  createdAt: string;
  color?: string;
  description?: string;
  defaultModel?: string;
  defaultPresetId?: string;
  presets?: StandaloneProjectPreset[];
  settings?: {
    archiveRetentionDays?: number | null;
    autoArchiveDays?: number | null;
  };
}

export interface StandaloneNoteMeta {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
}

export interface AttachmentMeta {
  filename: string;
  absolutePath: string;
  sizeBytes?: number;
  promptKind?: ChatAttachmentPromptKind;
}

export interface ClipboardAttachmentData {
  filename: string;
  data: Uint8Array;
}

export interface StandaloneAttachmentMeta {
  id: string;
  filename: string;
  absolutePath: string;
  mimeType?: string;
  sizeBytes?: number;
  createdAt: string;
}

export interface ShowInFinderRequest {
  absolutePath: string;
  projectId?: string;
  worktreeId?: string;
}

export interface OpenExternalFileRequest {
  absolutePath: string;
  projectId?: string;
  worktreeId?: string;
}

export interface WorkflowAttachmentPreviewRequest {
  absolutePath: string;
  workflowAttachment: {
    worktreeId: string;
    chatId: string;
    messageId: string;
  };
}

export type WorkflowAttachmentPreviewResponse =
  | (FilePreviewResponse & { kind: 'image' })
  | { kind: 'busy' }
  | { kind: 'unsupported' };

export interface ChatImageBlockReadRequest {
  projectId: string;
  worktreeId: string;
  chatId: string;
  messageId: string;
  blockOrdinal: number;
}

export interface SaveFileContentRequest extends FileSaveOptions {
  projectId: string;
  worktreeId: string;
  absolutePath: string;
  content: string;
  expectedModifiedAtMs?: number;
}

export interface SaveFileContentResponse {
  filename: string;
  sizeBytes: number;
  modifiedAtMs: number;
}

export interface StandalonePromptSnippetMeta {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
}

export interface StandaloneArchiveSnapshotFile {
  version: 1;
  projectId: string;
  chatId: string;
  archivedAt: string;
  tab: PersistedChatTab;
}

export interface StandaloneArchiveListEntry {
  chatId: string;
  title: string;
  summaryPreview?: string;
  createdAt: string;
  archivedAt: string;
  messageCount: number;
  providerType?: AgentProviderType;
  hasConversationSnapshot: boolean;
  legacySummaryOnly: boolean;
}

export interface StandaloneArchiveReadRequest {
  projectId: string;
  chatId: string;
}

export interface StandaloneArchiveReadResponse {
  transcriptScope?: ChatTranscriptPageRequest;
  snapshot: StandaloneArchiveSnapshotFile | null;
  summary: string;
  legacySummaryOnly: boolean;
}

export type StandaloneArchiveResumeMode = 'duplicate' | 'resume';

export interface StandaloneArchiveResumeRequest {
  projectId: string;
  chatId: string;
  mode: StandaloneArchiveResumeMode;
  destinationEntryId?: string;
}

export interface StandaloneArchiveResumeResponse {
  tab: PersistedChatTab;
}

export interface StandaloneWorkspaceSnapshotRequest {
  projectId: string;
}

export interface StandaloneWorkspaceSnapshotResponse {
  project: StandaloneProjectFile;
  archives: StandaloneArchiveListEntry[];
}

export interface StandaloneReadNoteResponse {
  meta: StandaloneNoteMeta;
  content: string;
}

export interface StandaloneReadPromptResponse {
  meta: StandalonePromptSnippetMeta;
  content: string;
}

export interface WorktreeImportAttachmentsRequest {
  projectId: string;
  worktreeId: string;
  filePaths: string[];
  clipboardItems?: ClipboardAttachmentData[];
}

export interface WorktreeImportAttachmentsResponse {
  attachments: AttachmentMeta[];
}

export interface StandaloneProjectExportRequest {
  projectId: string;
  destinationPath?: string;
}

export interface StandaloneProjectExportResponse {
  exportedPath: string;
}

export interface StandaloneProjectImportRequest {
  sourcePath?: string;
}

export interface StandaloneProjectImportResponse {
  project: ChatProjectData;
}

export interface ChatTabDescriptionUpdatedEvent {
  projectId: string;
  worktreeId: string;
  chatId: string;
  description: string;
}

export interface HookChatQueuedMessage {
  statusOrder?: number;
  forceLocked?: true;
  queueId: string;
  text: string;
  reason: string;
  hookInfo?: { triggerName: string; timestamp: number };
}

export interface HookChatQueueRemovedEvent {
  projectId: string;
  worktreeId: string;
  chatId: string;
  queueId: string;
}

export interface HookChatTabStartedEvent {
  queuedHookStatusOnly?: boolean;
  projectId: string;
  worktreeId: string;
  chatId: string;
  tab: PersistedChatTab;
  activateTab: boolean;
  queuedMessage?: HookChatQueuedMessage;
}

export interface CancelQueuedHookChatRequest {
  queueId: string;
}

export interface CancelQueuedHookChatResponse {
  cancelled: boolean;
}

export interface ForceQueuedHookChatRequest {
  queueId: string;
}

export interface ForceQueuedHookChatResponse {
  forced: boolean;
}

export interface SetQueuedHookChatInterfaceModeRequest {
  projectId: string;
  worktreeId: string;
  chatId: string;
  interfaceMode: ChatInterfaceMode;
}

export interface SetQueuedHookChatInterfaceModeResponse {
  updated: boolean;
}

export interface StandaloneChatMetaUpdatedEvent {
  projectId: string;
  chatId?: string;
  description?: string;
  providerType?: AgentProviderType;
}

export interface StandaloneChatApi {
  init(projectId?: string): Promise<void>;
  list(projectId?: string): Promise<StandaloneChatListResponse>;
  readArchive(
    req: StandaloneArchiveReadRequest,
  ): Promise<StandaloneArchiveReadResponse>;
  resumeArchive(
    req: StandaloneArchiveResumeRequest,
  ): Promise<StandaloneArchiveResumeResponse>;
  onMetaUpdated(
    cb: (event: StandaloneChatMetaUpdatedEvent) => void,
  ): () => void;
}

import type {
  ChatSearchApi,
  ChatSearchCatalogEntry,
  ChatSearchCatalogRequest,
  ChatSearchCatalogResponse,
  ChatSearchChildLocator,
  ChatSearchDocumentKind,
  ChatSearchMatchRange,
  ChatSearchQueryRequest,
  ChatSearchQueryResponse,
  ChatSearchResult,
  ChatSearchScopeHint,
  ChatSearchSource,
} from '@canopy/core-runtime/node/chat/search/types';
export type {
  ChatSearchApi,
  ChatSearchCatalogEntry,
  ChatSearchCatalogRequest,
  ChatSearchCatalogResponse,
  ChatSearchChildLocator,
  ChatSearchDocumentKind,
  ChatSearchMatchRange,
  ChatSearchQueryRequest,
  ChatSearchQueryResponse,
  ChatSearchResult,
  ChatSearchScopeHint,
  ChatSearchSource,
};

export interface DependencyVersions {
  claudeCli: string;
  claudeSdk: string;
  codexCli: string;
  ghCli: string;
  octokit: string;
  rtkCli: string;
}

export interface UpdateApi {
  checkForUpdates(): Promise<void>;
  checkForVersion?(request: TargetUpdateRequest): Promise<void>;
  listVersions?(
    request?: TargetUpdateVersionListRequest,
  ): Promise<TargetUpdateVersionListResponse>;
  downloadUpdate(): Promise<void>;
  installUpdate(): Promise<void>;
  scheduleUpdate(): Promise<void>;
  cancelScheduledUpdate(): Promise<void>;
  openSystemUpdater(): Promise<{ opened: boolean }>;
  getLinuxPackageStatus(): Promise<LinuxPackageStatusResult>;
  reportBusyState(busy: boolean): Promise<void>;
  getAppVersion(): Promise<string>;
  getDependencyVersions(): Promise<DependencyVersions>;
  getState(): Promise<UpdateState>;
  onUpdateEvent(cb: (event: UpdateEvent) => void): () => void;
}

export interface CliApi {
  getStatus(): Promise<CliPathStatus>;
  installToPath(): Promise<CliInstallResult>;
  uninstallFromPath(): Promise<CliInstallResult>;
}

export type ScriptRunRequest =
  | {
      target: 'project';
      scriptName: string;
      projectId: string;
      worktreeId: string;
    }
  | {
      target: 'workspace-repo';
      scriptName: string;
      workspaceId: string;
      worktreeId: string;
      repoId: string;
    }
  | {
      target: 'workspace-root';
      scriptName: string;
      workspaceId: string;
      worktreeId: string;
    };

export interface ScriptRunResponse {
  success: boolean;
  exitCode: number | null;
  output: string;
  timedOut: boolean;
  durationMs: number;
}

export interface SaveProjectScriptsRequest {
  projectId: string;
  scripts: ScriptInputMap;
}

export interface SaveWorkspaceRepoScriptsRequest {
  workspaceId: string;
  repos: Array<{
    repoId: string;
    scripts: ScriptInputMap;
  }>;
}

export interface SaveWorkspaceScriptsRequest {
  workspaceId: string;
  scripts: ScriptInputMap;
}

export interface SaveWorkspacePlanDetectionRequest {
  workspaceId: string;
  planDetection: WorkspacePlanDetectionConfig;
}

export type ScriptSourceInfoRequest =
  | {
      target: 'project';
      scriptName: string;
      projectId: string;
      worktreeId?: string;
    }
  | {
      target: 'workspace-root';
      scriptName: string;
      workspaceId: string;
      worktreeId?: string;
    }
  | {
      target: 'workspace-repo';
      scriptName: string;
      workspaceId: string;
      repoId: string;
      worktreeId?: string;
    };

export interface ScriptSourceLayer {
  sourceKey: string;
  sourceLabel: string;
  command: string | null;
  status: 'active' | 'overridden' | 'disabled' | 'absent';
}

export interface ScriptSourceInfoResponse {
  scriptName: string;
  scriptDisplayName: string;
  effectiveCommand: string | null;
  layers: ScriptSourceLayer[];
}

export interface ScriptOutputEvent extends ScriptStartedEvent {
  lines: string[];
}

export interface CodeGraphBuildStatusChangedEvent {
  projectId: string;
  worktreeId: string;
  status: 'building' | 'idle';
}

export interface CodeGraphWorktreeSummaryRequest {
  workspaceId: string;
  worktreeId: string;
}

export interface CodeGraphWorkspaceSummaryRequest {
  workspaceId: string;
}

export interface CodeGraphRepositoryUiSummary {
  repoId: string;
  name: string;
  state: CodeGraphUiState;
  fileCount: number;
  symbolCount: number;
  edgeCount: number;
  unresolvedEdgeCount: number;
  filesWithErrors: number;
  communityCount: number;
  flowCount: number;
  lastBuildAt: number | null;
  gitHead: string | null;
  message?: string;
}

export interface CodeGraphUiSummary {
  snapshotState?: CodeGraphSnapshotState;
  buildState?: CodeGraphBuildState;
  readFailure?: CodeGraphReadFailure;
  scope: 'worktree' | 'workspace-shadow';
  enabled: boolean;
  state: CodeGraphUiState;
  repositories: CodeGraphRepositoryUiSummary[];
  totals: {
    fileCount: number;
    symbolCount: number;
    edgeCount: number;
    unresolvedEdgeCount: number;
    filesWithErrors: number;
    communityCount: number;
    flowCount: number;
  };
  lastBuildAt: number | null;
  message?: string;
}

export type CodeGraphQueueScope = 'worktree' | 'workspace-shadow';

export type CodeGraphQueueEntryStatus = 'queued' | 'running';

export interface CodeGraphQueueEntry {
  id: string;
  scope: CodeGraphQueueScope;
  workspaceIds: string[];
  workspaceLabel?: string;
  worktreeId?: string;
  repositoryId?: string;
  label?: string;
  trigger: string;
  queuedAt: number;
  startedAt: number | null;
  status: CodeGraphQueueEntryStatus;
  reorderable: boolean;
}

export interface CodeGraphGenerationQueueSnapshot {
  revision: number;
  entries: CodeGraphQueueEntry[];
}

export interface CodeGraphReorderGenerationQueueRequest {
  revision: number;
  orderedQueuedEntryIds: string[];
}

export interface CodeGraphIpcError {
  snapshotState?: CodeGraphSnapshotState;
  buildState?: CodeGraphBuildState;
  readFailure?: CodeGraphReadFailure;
  lastBuildAt?: number | null;
  ok: false;
  code: 'unavailable' | 'invalid-request' | 'conflict' | 'internal';
  message: string;
  snapshot?: CodeGraphGenerationQueueSnapshot;
}

export type CodeGraphUiSummaryResponse = CodeGraphUiSummary | CodeGraphIpcError;

export type CodeGraphReorderGenerationQueueResponse =
  | CodeGraphGenerationQueueSnapshot
  | CodeGraphIpcError;

export interface ScriptCompleteEvent extends ScriptStartedEvent {
  result: ScriptRunResponse;
}

export interface ScriptStopRequest {
  projectId: string;
  worktreeId: string;
  scriptKey: string;
}

export interface LoadWorktreeScriptRunsRequest {
  projectId: string;
  worktreeId: string;
  maxLines?: number;
}

export interface ScriptRunLogRequest {
  projectId: string;
  worktreeId: string;
  scriptKey: string;
}

export interface ScriptRunLogResponse {
  lines: string[];
}

export interface ScriptRunSnapshot extends ScriptStartedEvent {
  status: 'running' | 'success' | 'failed' | 'cancelled';
  outputLines: string[];
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  startedAt: string;
  completedAt?: string;
  orphan?: { pid?: number; identity: 'recorded' | 'unverifiable' };
  lostFrom?: 'unrecorded';
}

export interface SaveProjectHooksRequest {
  projectId: string;
  hooks: HookInputMap;
}

export interface SaveWorkspaceHooksRequest {
  workspaceId: string;
  hooks: HookInputMap;
}

export interface SaveWorkspaceRepoHooksRequest {
  workspaceId: string;
  repos: Array<{
    repoId: string;
    hooks: HookInputMap;
  }>;
}

export type HookRunRequest =
  | {
      target: 'project';
      triggerName: string;
      projectId: string;
      worktreeId: string;
    }
  | {
      target: 'workspace-repo';
      triggerName: string;
      workspaceId: string;
      worktreeId: string;
      repoId: string;
    }
  | {
      target: 'workspace-root';
      triggerName: string;
      workspaceId: string;
      worktreeId: string;
    };

export interface HookRunResponse {
  success: boolean;
  stopped?: boolean;
  exitCode: number | null;
  output: string;
  timedOut: boolean;
  durationMs: number;
}

export interface HookStopRequest {
  projectId: string;
  worktreeId: string;
  hookKey: string;
}

export interface SetWorktreePausedHooksRequest {
  projectId: string;
  worktreeId: string;
  pausedHookKeys: string[];
}

export interface SetWorktreeHiddenRequest {
  projectId: string;
  worktreeId: string;
  hidden: boolean;
}

export interface SetWorktreeLabelRequest {
  projectId: string;
  worktreeId: string;
  label?: string;
}

export interface SetWorktreePinnedRequest {
  projectId: string;
  worktreeId: string;
  pinned: boolean;
}

export interface SetWorktreeBranchGroupingRequest {
  projectId: string;
  worktreeId: string;
  override: 'group' | 'ungroup' | null;
  worktreeOrder?: string[];
}

export interface HookDescriptor {
  definitionSource?: CoreHookSourceOrigin;
  hookKey: string;
  triggerName: string;
  label: string;
  actions: HookAction[];
  target: 'project' | 'workspace-repo' | 'workspace-root';
  repoId?: string;
  repoName?: string;
}

export interface HookStartedEvent {
  projectId: string;
  worktreeId: string;
  hook: HookDescriptor;
}

export interface HookOutputEvent extends HookStartedEvent {
  lines: string[];
  activeActionIndex?: number;
}

export interface HookCompleteEvent extends HookStartedEvent {
  result: HookRunResponse;
}

export interface HookSkippedPausedEvent {
  projectId: string;
  worktreeId: string;
  hook: HookDescriptor;
  triggerDisplayName: string;
}

export interface LoadWorktreeHookRunsRequest {
  projectId: string;
  worktreeId: string;
  maxLines?: number;
}

export interface HookRunSnapshot extends HookStartedEvent {
  status: 'running' | 'success' | 'failed' | 'cancelled';
  outputLines: string[];
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  startedAt: string;
  completedAt?: string;
  activeActionIndex?: number;
}

export type HookSourceInfoRequest =
  | {
      target: 'project';
      triggerName: string;
      projectId: string;
      worktreeId?: string;
    }
  | {
      target: 'workspace-root';
      triggerName: string;
      workspaceId: string;
      worktreeId?: string;
    }
  | {
      target: 'workspace-repo';
      triggerName: string;
      workspaceId: string;
      repoId: string;
      worktreeId?: string;
    };

export interface HookSourceLayer {
  sourceKey: string;
  sourceLabel: string;
  actions: HookAction[] | null;
  status: 'active' | 'overridden' | 'disabled' | 'absent';
}

export interface HookSourceInfoResponse {
  triggerName: string;
  triggerDisplayName: string;
  effectiveActions: HookAction[] | null;
  layers: HookSourceLayer[];
}

export const NO_BILLING_SOURCE_ERROR_CODE = 'no_billing_source' as const;

export function buildNoBillingSourceError(providerLabel: string): string {
  return `You're not connected to ${providerLabel}. This chat needs a provider. Choose one to send your message.`;
}

export function buildSignedOutNoBillingSourceError(
  providerLabel: string,
): string {
  return `You're signed out of ${providerLabel}. This chat needs a provider. Choose one to send your message.`;
}

export function buildAiCreditsRequiredError(brandName: string): string {
  return `This model is only available with ${brandName} credits. Make sure you have available credits or an active plan with spendable balance to use it.`;
}

export interface NoBillingSourceErrorEventData {
  type: 'error';
  error_code: typeof NO_BILLING_SOURCE_ERROR_CODE;
  error: string;
}

export function isNoBillingSourceErrorEventData(
  value: unknown,
): value is NoBillingSourceErrorEventData {
  return (
    typeof value === 'object' &&
    value !== null &&
    'type' in value &&
    value.type === 'error' &&
    'error_code' in value &&
    value.error_code === NO_BILLING_SOURCE_ERROR_CODE &&
    'error' in value &&
    typeof value.error === 'string'
  );
}

export const REFUSED_BEFORE_START_FIELD = 'refused_before_start' as const;

export function isRefusedBeforeStartEventData(value: unknown): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    'type' in value &&
    value.type === 'error' &&
    REFUSED_BEFORE_START_FIELD in value &&
    value[REFUSED_BEFORE_START_FIELD] === true
  );
}

export const OLLAMA_SERVER_UNAVAILABLE_ERROR_CODE =
  'ollama_server_unavailable' as const;
export const OLLAMA_SERVER_UNAVAILABLE_ERROR_NAME =
  'OllamaServerUnavailableError' as const;

export type OllamaServerUnavailableErrorCode =
  typeof OLLAMA_SERVER_UNAVAILABLE_ERROR_CODE;

export function isOllamaServerUnavailableError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  if ('code' in error && error.code === OLLAMA_SERVER_UNAVAILABLE_ERROR_CODE) {
    return true;
  }
  return 'name' in error && error.name === OLLAMA_SERVER_UNAVAILABLE_ERROR_NAME;
}

export const MINIMUM_OLLAMA_SERVER_VERSION = '0.14.0';
export const MINIMUM_OLLAMA_RESPONSES_VERSION = '0.13.3';

export function isOllamaVersionAtLeast(
  version: string,
  minimumVersion: string,
): boolean {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(version.trim());
  const minimumMatch = /^(\d+)\.(\d+)\.(\d+)$/.exec(minimumVersion);
  if (!match || !minimumMatch) return true;
  for (let index = 1; index <= 3; index += 1) {
    const current = Number(match[index]);
    const minimum = Number(minimumMatch[index]);
    if (current !== minimum) return current > minimum;
  }
  return true;
}

export function isOllamaServerVersionCompatible(version: string): boolean {
  return isOllamaVersionAtLeast(version, MINIMUM_OLLAMA_SERVER_VERSION);
}

export function isOllamaResponsesVersionCompatible(version: string): boolean {
  return isOllamaVersionAtLeast(version, MINIMUM_OLLAMA_RESPONSES_VERSION);
}

export interface OllamaInstallationStatus {
  platform: NodeJS.Platform;
  ready: boolean;
  path: string | null;
  version: string | null;
  source: OllamaInstallationSource;
  checkedAt: string;
  automaticInstallSupported: boolean;
  error?: string;
}

export interface OllamaInstallProgress {
  phase: OllamaInstallProgressPhase;
  message: string;
  downloadedBytes?: number;
  totalBytes?: number;
  path?: string;
  version?: string;
  error?: string;
}

export interface OllamaConnectionTestOptions {
  background?: boolean;
  includeInstalledModels?: boolean;
}

export interface OllamaConnectionTestResult {
  ok: boolean;
  host: '127.0.0.1';
  port: number;
  checkedAt: string;
  latencyMs: number;
  version?: string;
  installedModelIds?: string[];
  error?: string;
}

export interface OllamaConfigurationUpdate {
  mode: OllamaConnectionMode;
  port: number;
}

export interface OllamaState {
  port: number;
  status: OllamaServerStatus;
  models: OllamaModelEntry[];
  mode: OllamaConnectionMode;
  installation: OllamaInstallationStatus;
  serverVersion?: string;
  refreshedAt?: string;
  error?: string;
}

export interface OllamaPullProgress {
  model: string;
  status: string;
  completed?: number;
  total?: number;
  digest?: string;
  done: boolean;
  error?: string;
}

export type OllamaDeleteResult =
  | {
      ok: true;
      state: OllamaState;
    }
  | {
      ok: false;
      blockedByPreferences: string[];
    };

export type AiGatewayCatalogStatus = 'loading' | 'ready' | 'failed';

export const AI_GATEWAY_CATALOG_STATUSES: readonly AiGatewayCatalogStatus[] = [
  'loading',
  'ready',
  'failed',
];

export interface ModelRegistrySnapshot {
  antigravity?: AntigravityModelEntry[];
  antigravitySignIn?: 'connected' | 'required' | 'unknown';
  antigravityDiscovery?: 'ready' | 'inconclusive';
  antigravityConnectId?: string;
  cursor?: CursorModelEntry[];
  copilot?: CopilotModelEntry[];
  opencode?: OpenCodeModelEntry[];
  claude: ClaudeModelEntry[];
  codex: CodexModelEntry[];
  ollama: OllamaModelEntry[];
  agents?: AgentModelRegistryEntry[];
  aliases: Record<string, string>;
  aiGatewayModels?: AiGatewayModelEntry[];
  gatewayRoutes?: GatewayRouteEntry[];
  harnessAssignments?: ModelHarnessAssignmentSnapshot;
  aiGatewayCatalogStatus?: AiGatewayCatalogStatus;
}

export type ResourcePressureLevel = 'ok' | 'warning' | 'critical' | 'unknown';

export interface ResourceProcessSnapshot {
  id: string;
  kind: ResourceProcessKind;
  groupId: ResourceGroupId;
  label: string;
  pid?: number;
  ppid?: number;
  processGroupId?: number;
  cpuPercent: number;
  memoryRssBytes: number;
  processCount: number;
  startedAt?: string;
  status: 'running' | 'idle' | 'exited' | 'unknown';
  metadata?: ResourceMetadata;
  children?: ResourceProcessSnapshot[];
}

export interface ResourceGroupSnapshot {
  id: ResourceGroupId;
  label: string;
  cpuPercent: number;
  memoryRssBytes: number;
  processCount: number;
  items: ResourceProcessSnapshot[];
}

export interface ResourceMonitorSnapshot {
  version: 1;
  sampledAt: string;
  appPid: number;
  cpuPercent: number;
  memoryRssBytes: number;
  processCount: number;
  pressure: {
    level: ResourcePressureLevel;
    reasons: string[];
    warningMemoryBytes: number;
    criticalMemoryBytes: number;
  };
  groups: ResourceGroupSnapshot[];
  guards: {
    chatTurns: {
      activeTurns: number;
      pendingMessages: number;
      maxConcurrentTurns: number | null;
      blocked: boolean;
    };
    pipelines: {
      activeExecutions: number;
      maxConcurrentExecutions: number | null;
      blocked: boolean;
    };
    codexPools: {
      activeConnections: number;
      liveProcesses: number;
      activeTurns: number;
    };
  };
  error?: string;
}

export interface WakeLockState {
  active: boolean;
  enabled: boolean;
  holderCount: number;
}

export type AutomationTriggerKind = 'cron' | 'one_time';

export type AutomationActivityStatus = 'enabled' | 'disabled' | 'running';

export type { AutomationRunStatus } from '@canopy/protocol/agent-artifacts';
import type { AutomationRunStatus } from '@canopy/protocol/agent-artifacts';

export type { AutomationRunTrigger } from '@canopy/protocol/agent-artifacts';
import type { AutomationRunTrigger } from '@canopy/protocol/agent-artifacts';

export interface AutomationRunTarget {
  workspaceId?: string;
  worktreeId?: string;
  chatId?: string;
  repoId?: string;
}

export type { AutomationSkipReason } from '@canopy/protocol/agent-artifacts';
import type { AutomationSkipReason } from '@canopy/protocol/agent-artifacts';

export type { AutomationFailureReason } from '@canopy/protocol/agent-artifacts';
import type { AutomationFailureReason } from '@canopy/protocol/agent-artifacts';

export type {
  AutomationIfCommandIdempotencyScope,
  ParsedAutomationIfCommandOutput,
} from '@canopy/protocol/automations';
import type { AutomationIfCommandIdempotencyScope } from '@canopy/protocol/automations';

export type AutomationTrigger =
  | {
      kind: 'cron';
      expression: string;
      timezone: 'local';
    }
  | {
      kind: 'one_time';
      runAt: string;
      timezone: 'local';
    };

export type AutomationAction =
  | {
      type: 'app_advisor_prompt';
      botId?: BotId;
      workEntryId?: string;
      sidebarGroupName?: string;
      prompt: string;
      promptReferences?: ConfiguredPromptReference[];
      planMode?: boolean;
      model?: ChatModel;
      modelConfig?: AgentModelConfig;
      thinking?: ThinkingLevel;
      pluginSelections?: ChatTabPluginSelections;
      sharedConnectionWrites?: Record<string, string[]>;
      plugins?: ShareablePluginRef[];
      approvalMode?: ApprovalMode;
    }
  | {
      type: 'standalone_prompt';
      chatProjectId: string;
      workEntryId?: string;
      sidebarGroupName?: string;
      prompt: string;
      promptReferences?: ConfiguredPromptReference[];
      planMode?: boolean;
      model?: ChatModel;
      modelConfig?: AgentModelConfig;
      thinking?: ThinkingLevel;
      pluginSelections?: ChatTabPluginSelections;
      sharedConnectionWrites?: Record<string, string[]>;
      plugins?: ShareablePluginRef[];
      approvalMode?: ApprovalMode;
    }
  | {
      type: 'worktree_prompt';
      workspaceId: string;
      baseWorktreeId?: string;
      baseBranch?: string;
      existingBranch?: string;
      existingWorktreeId?: string;
      sidebarGroupName?: string;
      prompt: string;
      promptReferences?: ConfiguredPromptReference[];
      model?: ChatModel;
      modelConfig?: AgentModelConfig;
      thinking?: ThinkingLevel;
      pluginSelections?: ChatTabPluginSelections;
      sharedConnectionWrites?: Record<string, string[]>;
      plugins?: ShareablePluginRef[];
      planMode?: boolean;
      approvalMode?: ApprovalMode;
      interfaceMode?: ChatInterfaceMode;
      purpose?: 'scheduled_task';
      workspaceName?: string;
    }
  | {
      type: 'worktree_session_prompt';
      workspaceId: string;
      worktreeId: string;
      chatId: string;
      prompt: string;
      promptReferences?: ConfiguredPromptReference[];
      model?: ChatModel;
      modelConfig?: AgentModelConfig;
      planMode?: boolean;
      approvalMode?: ApprovalMode;
      pluginSelections?: ChatTabPluginSelections;
      sharedConnectionWrites?: Record<string, string[]>;
      plugins?: ShareablePluginRef[];
      fileReferences?: FileReference[];
      attachmentPaths?: string[];
      attachmentPromptContexts?: ChatAttachmentPromptContext[];
      inputMode?: 'typed' | 'voice';
      purpose?: 'usage_limit_resume' | 'scheduled_send';
      resumeWhen?: 'provider_usage_clear';
      usageResumeInterruption?: UsageLimitResumeInterruption;
      usageResumeArmedBy?: 'bot_setting';
      workspaceName?: string;
      worktreeName?: string;
      chatTitle?: string;
    }
  | {
      type: 'worktree_pipeline';
      target?: AutomationPipelineTarget;
      workspaceId?: string;
      baseWorktreeId?: string;
      pipelineId: string;
      pipelineSource?: 'bundled' | 'user' | 'project' | 'shared' | 'curated';
      pipelineName?: string;
      projectPipelineFilename?: string;
      sharedPipeline?: {
        serverId: string;
        remoteId: string;
        installPin?: PipelineShareInstallPin;
      };
      repoId?: string;
      inputs?: Record<string, string>;
      pluginCollectionPreferences?: Record<string, unknown>;
      modelAliasPreferences?: Record<string, unknown>;
      modelConfig?: AgentModelConfig;
    }
  | {
      type: 'pipeline_execution_resume';
      executionId: string;
      statusReasonIds: string[];
      provider: 'claude' | 'codex';
      purpose: 'usage_limit_resume';
      pipelineName: string;
      projectId?: string;
      worktreeId?: string;
      workspaceName?: string;
      worktreeName?: string;
    };

export type AutomationPipelineTarget =
  | { kind: 'global' }
  | { kind: 'new_worktree' }
  | { kind: 'task'; taskId: string }
  | { kind: 'project' };

type AutomationMessageDelivery = 'not_sent' | 'unconfirmed' | 'paused';

export interface AutomationRunResult {
  appAdvisorChatId?: string;
  standaloneChatId?: string;
  projectId?: string;
  worktreeId?: string;
  chatId?: string;
  userMessageId?: string;
  pipelineExecutionId?: string;
  delivery?: AutomationMessageDelivery;
  attemptedMessageId?: string;
}

export interface AutomationArtifactRepublishBinding {
  version: 1;
  accountId: string;
  artifactId: string;
  grantId: string;
  artifactTitle: string;
  refusedAt?: string;
  reselectionRequired?: true;
  workflowContentHash?: string;
}

export interface AutomationArtifactRepublishRequest {
  artifactId: string;
}

export interface AutomationArtifactRepublishFailure {
  kind: string;
  code?: string;
}

export interface SchedulePersonAuthor {
  recordedAt: string;
  starterRecorded: true;
  saved: string;
  workflow?: string;
}

export interface ScheduledActivity {
  artifactRepublish?: AutomationArtifactRepublishBinding;
  targetRequirement?: SharedAutomationTargetRequirement;
  targetRequirementCleared?: true;
  disabledReason?: string;
  executionContext?: string;
  executionLocation?: string;
  cloudSchedule?: AutomationCloudScheduleStub;
  cloudRecord?: PipelineSchedule;
  version: 1;
  id: string;
  name: string;
  enabled: boolean;
  schedule: AutomationTrigger;
  action: AutomationAction;
  createdAt: string;
  updatedAt: string;
  lastRunAt?: string;
  nextRunAt?: string;
  lastScheduledFor?: string;
  lastResult?: {
    status: 'success' | 'failure' | 'skipped' | 'canceled';
    completedAt: string;
    message?: string;
    result?: AutomationRunResult;
    unconfirmedSend?: Pick<
      AutomationRunResult,
      'delivery' | 'attemptedMessageId'
    >;
  };
  usageLimitWait?: {
    provider: 'claude' | 'codex';
    scheduledFor: string;
    since: string;
  };
  memoryHold?: {
    scheduledFor: string;
    since: string;
  };
  creditsHold?: {
    since: string;
    owner: 'personal' | 'organization';
    organizationId?: string;
    scheduleKey: string;
    workflowRevision?: string;
    runStartedAt?: string;
    signInProvider?: 'claude' | 'codex' | 'either';
  };
  creditsHoldResetAt?: string;
  usageResumeRestartRearmedRunId?: string;
  sharedPipelineReview?: {
    detectedAt: string;
    remoteId: string;
    pipelineName?: string;
  };
  failureCount: number;
  failureStreakStartedAt?: string;
  ifCommand?: string;
  remote?: AutomationRemoteMetadata;
  installedFrom?: AutomationInstalledFromMetadata;
  sharedBotImport?: { importKey: string; sharedRoutineId: string };
  reviewHold?: 'shared-bot' | 'bot-template';
  publicInstallContext?: string;
  agentAuthor?: PipelineAgentAuthor;
  personAuthor?: SchedulePersonAuthor;
  workflowProvenance?: WorkflowProvenanceLog;
  createdByAccountId?: string;
  createdByDeviceId?: string;
  agentScheduledSend?: AgentScheduledSend;
  ownedPipeline?: {
    pipelineId: string;
    chatEditable: boolean;
    storedAction: AutomationAction;
    chatAction?: AutomationAction;
    agentGranted?: boolean;
  };
  workflowSchedule?: {
    pipelineId: string;
    owner: boolean;
    agentOrigin: boolean;
    agentOriginScope?: 'workflow' | 'schedule';
    triggerStop?: 'manual_missing' | 'no_trigger';
  };
  addedBy?: ScheduledActivityAddedBy;
  botModeRun?: BotModeRunFacts;
  dependencies?: AutomationDependencies;
  primaryTabChatId?: string;
}

export type ScheduledActivityAddedBy =
  | { kind: 'person' }
  | { kind: 'bot'; botId: string }
  | { kind: 'agent'; projectId?: string };

export interface AutomationPipelineDependency {
  pipelineId: string;
  source: 'user' | 'project';
}

export interface AutomationDependencies {
  pipelines: AutomationPipelineDependency[];
}

export interface AutomationInstalledPipelineDependency {
  key: string;
  localPipelineId: string;
  pipelineContentHash: string;
}

export interface AgentScheduledSend {
  version: 1;
  agentSent: ChatAgentSentInfo;
  provenance: AgentSenderProvenance;
  botModeOriginsChecked?: true;
}

export interface AutomationCloudScheduleStub {
  scheduleId?: string;
  accountId: string;
  movedAt: string;
  localEnabled: boolean;
  moveBackKey?: string;
  localDestination?: AutomationCloudScheduleLocalDestination;
  enabling?: true;
}

export interface AutomationCloudScheduleLocalDestination {
  target?: Extract<AutomationAction, { type: 'worktree_pipeline' }>['target'];
  workspaceId?: string;
  baseWorktreeId?: string;
  repoId?: string;
}

export type AutomationScheduleLocation = 'local' | 'cloud';

export interface AutomationCloudDestinationCandidate {
  destination: PipelineScheduleDestination;
  label: string;
}

export interface AutomationScheduleMoveRequest {
  id: string;
  to: AutomationScheduleLocation;
  destination?: PipelineScheduleDestination;
  models?: AutomationScheduleMoveModels;
}

export interface AutomationScheduleMoveModels {
  definitionHash: string;
  policyFingerprint: string;
  choices: CloudModelChoice[];
}

export type AutomationScheduleMoveResponse =
  | AutomationMutationResponse
  | {
      ok: false;
      needs: 'destination';
      error: string;
      candidates: AutomationCloudDestinationCandidate[];
    }
  | {
      ok: false;
      needs: 'models';
      error: string;
      preflight: CloudModelPreflightResult;
    };

export interface AutomationRemoteMetadata {
  accountId?: string;
  remoteId: string;
  contentHash: string;
  localContentHash?: string;
  shareScope: 'private' | 'team' | 'organization';
  sharedAt: string;
}

export interface AutomationInstalledFromMetadata {
  remoteId: string;
  contentHash: string;
  installedAt: string;
  sourceKind?: 'shared' | 'public' | 'curated';
  bundledPipelineLocalId?: string;
  bundledPipelineContentHash?: string;
  pipelineDependencies?: AutomationInstalledPipelineDependency[];
  capabilityPackage?: PipelinePackageRef;
  approvedRunCondition?: string;
  staleAt?: string;
  firstEnableReportedAt?: string;
  firstSuccessReportedAt?: string;
}

export interface ScheduledActivityRun {
  executionContext?: string;
  id: string;
  activityId: string;
  activityName: string;
  scheduledFor: string;
  manual: boolean;
  trigger?: AutomationRunTrigger;
  executionLocation?: AutomationExecutionLocation;
  status: AutomationRunStatus;
  startedAt: string;
  completedAt?: string;
  durationMs?: number;
  recovered?: boolean;
  usageResumeRevision?: string;
  cancellable?: boolean;
  target?: AutomationRunTarget;
  ifCommandOutput?: string;
  ifCommandError?: string;
  omittedCount?: number;
  missedOccurrencesTruncated?: boolean;
  error?: string;
  failureReason?: AutomationFailureReason;
  result?: AutomationRunResult;
  skipReason?: AutomationSkipReason;
  idempotencyKey?: string;
  idempotencyScope?: AutomationIfCommandIdempotencyScope;
}

export const AUTOMATION_RUN_HISTORY_DEFAULT_PAGE_SIZE = 50;
export const AUTOMATION_RUN_HISTORY_MAX_PAGE_SIZE = 200;

export interface AutomationRunHistoryRequest {
  activityId: string;
  cursor?: string;
  limit?: number;
  statuses?: AutomationRunStatus[];
  triggers?: AutomationRunTrigger[];
}

export interface AutomationRunHistoryResponse {
  runs: ScheduledActivityRun[];
  nextCursor: string | null;
  totalCount: number;
}

export interface AutomationCancelRunRequest {
  runId: string;
}

export interface AutomationsListResponse {
  activities: Array<ScheduledActivity & { target?: WorkflowTarget }>;
  recentRuns: ScheduledActivityRun[];
}

export interface AutomationsListRequest {
  scope?: 'all' | 'selected-context';
  includeWorkflowTargets?: boolean;
}

export interface AutomationCreateRequest {
  composerOwner?: number;
  targetRequirement?: SharedAutomationTargetRequirement;
  name: string;
  schedule: AutomationTrigger;
  action: AutomationAction;
  enabled?: boolean;
  ifCommand?: string;
  installedFrom?: AutomationInstalledFromMetadata;
  dependencies?: AutomationDependencies;
  artifactRepublish?: AutomationArtifactRepublishRequest | null;
  executionContext?: string;
}

export function isOneTimeChatPrompt(request: AutomationCreateRequest): boolean {
  return (
    request.schedule.kind === 'one_time' &&
    (request.action.type === 'standalone_prompt' ||
      request.action.type === 'worktree_prompt' ||
      request.action.type === 'worktree_session_prompt')
  );
}

export interface AutomationUpdatePatch {
  targetRequirement?: SharedAutomationTargetRequirement | null;
  name?: string;
  schedule?: AutomationTrigger;
  action?: AutomationAction;
  enabled?: boolean;
  ifCommand?: string;
  installedFrom?: AutomationInstalledFromMetadata;
  dependencies?: AutomationDependencies | null;
  artifactRepublish?: AutomationArtifactRepublishRequest | null;
  reviewedRevision?: string;
  reviewedWorkflowText?: string;
}

export interface AutomationUpdateRequest extends AutomationUpdatePatch {
  composerOwner?: number;
  expectedUpdatedAt?: string;
  id: string;
}

export interface AutomationDeleteRequest {
  id: string;
  pendingUsageLimitResumeOnly?: boolean;
  keepPipeline?: boolean;
  workflow?: boolean;
}

export interface AutomationRunNowRequest {
  id: string;
}

export interface AutomationCronGenerateRequest {
  description: string;
}

export type AutomationCronGenerateResponse =
  | { ok: true; expression: string }
  | { ok: false; error: string };

export interface AutomationIfCommandGenerateRequest {
  description: string;
  currentCommand?: string;
}

export type AutomationIfCommandGenerateResponse =
  | { ok: true; command: string }
  | { ok: false; error: string };

export type AutomationMutationResponse =
  | {
      ok: true;
      activity?: ScheduledActivity;
      run?: ScheduledActivityRun;
      created?: boolean;
      artifactRepublishFailure?: AutomationArtifactRepublishFailure;
    }
  | { ok: false; error: string; coworkFolderMissing?: CoworkFolderMissing };

export interface ListSharedAutomationsIpcRequest {
  limit?: number;
  cursor?: string;
  query?: string;
  createdBy?: 'me' | 'anyone';
}

export interface CreateSharedAutomationIpcRequest {
  activityId: string;
  automation: SharedAutomationDocument;
  shareScope?: AutomationShareScope;
  teamId?: string;
  organizationId?: string;
  committedPackageUploadId?: string;
  packagedWorkflowYaml?: string;
  savedFrom?: { remoteId: string; contentHash: string };
}

export interface UpdateSharedAutomationIpcRequest {
  activityId: string;
  automationId: string;
  automation: SharedAutomationDocument;
  expectedContentHash?: string;
  keepsPublishedContent?: true;
  shareScope?: AutomationShareScope;
  teamId?: string;
  organizationId?: string;
  committedPackageUploadId?: string;
  packagedWorkflowYaml?: string;
  revokePublicShare?: PublicShareVersion;
}

export interface DeleteSharedAutomationIpcRequest {
  automationId: string;
}

export interface AnalyzeAutomationCapabilityPackageRequest {
  rawContent: string;
  activityId?: string;
  selections: ChatTabPluginSelections;
  promptText?: string;
  worktree?: { projectId: string; worktreeId: string; repoId?: string };
  pipelineContent?: string;
  dismissedInvocations?: PipelinePackageInvocationDismissal[];
  pipelineDependencies?: AutomationPipelineDependency[];
  pipelineSelections?: string[];
  audience?: 'private' | 'team' | 'organization' | 'public';
  dismissedReferences?: PipelinePackageReferenceDismissal[];
  packagePipelines?: boolean;
}

export type CommitAutomationCapabilityPackageRequest =
  | {
      analysisId: string;
      selectedOptionalResourceIds?: string[];
    }
  | {
      localAutomationId: string;
      packageRef: PipelinePackageRef;
      expectedPackageContentHash?: string | null;
    }
  | {
      localAutomationId: string;
      packageRef: PipelinePackageRef;
      expectedPackageContentHash: string;
      reboundWorkflow: string;
    };

export interface CommitAutomationCapabilityPackageResponse {
  capabilityPackage: PipelinePackageRef;
  committedPackageUploadId: string;
}

export interface AutomationCapabilityPackageRequest {
  remoteId: string;
  packageRef: PipelinePackageRef;
  source?: 'shared' | 'public' | 'curated';
  publicShare?: boolean;
}

export interface AutomationExistingPipelineInstall {
  key: string;
  localPipelineId: string;
  expectedContentHash: string;
}

export type InstallAutomationPipelinesRequest =
  AutomationCapabilityPackageRequest & {
    stage: 'pipelines';
    localAutomationId?: string;
    reviewedConfiguration?: string;
    existingPipelines?: AutomationExistingPipelineInstall[];
    shareContentHash?: string;
  };

export interface InstallAutomationPipelinesResponse {
  pipelines: Array<{
    key: string;
    localPipelineId: string;
    pipelineContentHash: string;
    outcome: 'created' | 'reused' | 'kept';
  }>;
}

export type PreviewAutomationPipelinesRequest =
  AutomationCapabilityPackageRequest & {
    stage: 'pipelines-preview';
    localAutomationId?: string;
    existingPipelines?: AutomationExistingPipelineInstall[];
  };

export interface AutomationPipelineAssetChanges {
  assetId: string;
  installMode: PipelineAssetInstallMode;
  added: string[];
  updated: string[];
  overwritten: string[];
  kept: string[];
}

export interface PreviewAutomationPipelinesResponse {
  pipelines: Array<{
    key: string;
    localPipelineId?: string;
    pipelineContentHash: string;
    outcome: 'created' | 'reused' | 'kept';
    rewrites: boolean;
    rawPipeline: string;
    assetChanges: AutomationPipelineAssetChanges[];
  }>;
}

export type InstallAutomationCapabilityPackageForAutomationRequest =
  | (AutomationCapabilityPackageRequest & {
      localAutomationId: string;
      localContentHash?: string;
      remove?: false;
      stage?: undefined;
    })
  | {
      localAutomationId: string;
      remove: true;
      stage?: undefined;
    };

export type InstallAutomationCapabilityPackageRequest =
  | InstallAutomationCapabilityPackageForAutomationRequest
  | InstallAutomationPipelinesRequest
  | PreviewAutomationPipelinesRequest;

export interface InstallSharedAutomationRequest {
  share: SharedAutomationInstallSource;
  bindings: InstallSharedAutomationBindings;
  installedAt: string;
  source: 'shared' | 'public' | 'curated';
  existingAutomationId?: string;
  reviewedConfiguration?: string;
  leaveDisabled?: boolean;
}

export interface InstallSharedAutomationMissingPlugin {
  pluginName: string;
  marketplace: string;
  marketplaceAdded: boolean;
}

export type InstallSharedAutomationResponse =
  | {
      ok: true;
      automationId: string;
      outcome: 'installed' | 'updated';
      activity?: ScheduledActivity;
      leftOff?: {
        missingPlugins: InstallSharedAutomationMissingPlugin[];
        missingCount: number;
      };
    }
  | {
      ok: false;
      error: string;
      enableRefused?: true;
      rollbackFailures?: Array<{
        part: 'workflow' | 'schedule';
        message: string;
      }>;
    };

export interface VerifyAutomationSharedPipelinePinRequest {
  remoteId: string;
  installPin: PipelineShareInstallPin;
}

export interface ResolveAutomationSharedPipelinePinRequest {
  remoteId: string;
}

export interface ApproveAutomationSharedPipelineReviewRequest {
  id: string;
  installPin: PipelineShareInstallPin;
  runNow?: boolean;
}

export type ApproveAutomationSharedPipelineReviewResponse =
  | {
      ok: true;
      activity: ScheduledActivity;
      run?: ScheduledActivityRun;
      runError?: string;
    }
  | { ok: false; error: string };

export interface ResolvedAutomationSharedPipelinePin {
  installPin: PipelineShareInstallPin;
  rawPipeline: string;
}

export interface AutomationsApi {
  list(request?: AutomationsListRequest): Promise<AutomationsListResponse>;
  listArchiveImpact(
    target: ArchiveScheduleTarget,
  ): Promise<ArchiveScheduleImpact[]>;
  listRuns(
    request: AutomationRunHistoryRequest,
  ): Promise<AutomationRunHistoryResponse>;
  create(request: AutomationCreateRequest): Promise<AutomationMutationResponse>;
  update(request: AutomationUpdateRequest): Promise<AutomationMutationResponse>;
  delete(request: AutomationDeleteRequest): Promise<AutomationMutationResponse>;
  runNow(request: AutomationRunNowRequest): Promise<AutomationMutationResponse>;
  moveSchedule(
    request: AutomationScheduleMoveRequest,
  ): Promise<AutomationScheduleMoveResponse>;
  cancelRun(
    request: AutomationCancelRunRequest,
  ): Promise<AutomationMutationResponse>;
  generateCron(
    request: AutomationCronGenerateRequest,
  ): Promise<AutomationCronGenerateResponse>;
  generateIfCommand(
    request: AutomationIfCommandGenerateRequest,
  ): Promise<AutomationIfCommandGenerateResponse>;
  listShared(
    request: ListSharedAutomationsIpcRequest,
  ): Promise<ListSharedAutomationsResponse>;
  getShared(automationId: string): Promise<SharedAutomationDetail>;
  listCurated(
    request?: ListCuratedAutomationsRequest,
  ): Promise<ListCuratedAutomationsResult>;
  getCurated(key: string): Promise<CuratedAutomationDetail>;
  createShared(
    request: CreateSharedAutomationIpcRequest,
  ): Promise<ShareOperationResult<SharedAutomationDetail>>;
  updateShared(
    request: UpdateSharedAutomationIpcRequest,
  ): Promise<ShareOperationResult<SharedAutomationDetail>>;
  deleteShared(request: DeleteSharedAutomationIpcRequest): Promise<void>;
  publishPublicShare(
    automationId: string,
    expectedContentHash?: string,
  ): Promise<SharedAutomationPublicShareInfo>;
  revokePublicShare(automationId: string): Promise<void>;
  analyzeCapabilityPackage(
    request: AnalyzeAutomationCapabilityPackageRequest,
  ): Promise<PipelinePackageAnalysisSummary>;
  cancelCapabilityPackageAnalysis(analysisId: string): Promise<void>;
  commitCapabilityPackage(
    request: CommitAutomationCapabilityPackageRequest,
  ): Promise<ShareOperationResult<CommitAutomationCapabilityPackageResponse>>;
  getCapabilityPackageReadiness(
    request: AutomationCapabilityPackageRequest,
  ): Promise<PipelinePackageReadiness>;
  installCapabilityPackage(
    request: InstallAutomationPipelinesRequest,
  ): Promise<InstallAutomationPipelinesResponse>;
  installCapabilityPackage(
    request: PreviewAutomationPipelinesRequest,
  ): Promise<PreviewAutomationPipelinesResponse>;
  installCapabilityPackage(
    request: InstallAutomationCapabilityPackageForAutomationRequest,
  ): Promise<void>;
  installShared(
    request: InstallSharedAutomationRequest,
  ): Promise<InstallSharedAutomationResponse>;
  verifySharedPipelineInstallPin(
    request: VerifyAutomationSharedPipelinePinRequest,
  ): Promise<PipelineShareInstallPin>;
  resolveSharedPipelineInstallPin(
    request: ResolveAutomationSharedPipelinePinRequest,
  ): Promise<ResolvedAutomationSharedPipelinePin>;
  approveSharedPipelineReview(
    request: ApproveAutomationSharedPipelineReviewRequest,
  ): Promise<ApproveAutomationSharedPipelineReviewResponse>;
  onChanged(cb: (snapshot: AutomationsListResponse) => void): () => void;
}

export interface SpaceNotificationScope {
  projectId: string;
  worktreeId: string;
}

export interface SpaceNotificationSpaceState {
  notificationSpaceId: string;
  revision: number;
  override: SpaceNotificationLevel | null;
  transitions: SpaceNotificationTransition[];
}

export interface SpaceNotificationPolicySnapshot {
  accountKey: string | null;
  writesEnabled: boolean;
  serverOffsetMs: number;
  syncedAt: string | null;
  spaces: Record<string, SpaceNotificationSpaceState>;
}

export interface SpaceNotificationSetRequest extends SpaceNotificationScope {
  override: SpaceNotificationLevel | null;
  expectedRevision: number;
}

export type SpaceNotificationSetStatus =
  | 'saved'
  | 'conflict'
  | 'unavailable'
  | 'disabled'
  | 'busy'
  | 'failed';

export interface SpaceNotificationSetResult {
  status: SpaceNotificationSetStatus;
  snapshot: SpaceNotificationPolicySnapshot;
}

export interface SpaceNotificationsApi {
  getSnapshot(): Promise<SpaceNotificationPolicySnapshot>;
  refresh(
    scope: SpaceNotificationScope,
  ): Promise<SpaceNotificationPolicySnapshot>;
  set(
    request: SpaceNotificationSetRequest,
  ): Promise<SpaceNotificationSetResult>;
  onChanged(
    cb: (snapshot: SpaceNotificationPolicySnapshot) => void,
  ): () => void;
}

export interface AppAdvisorWatcherDeleteRequest {
  watcherId: string;
  notifySubscriber?: boolean;
}

export interface AppAdvisorWatcherCreateRequest {
  destination: AppAdvisorWatcherDestination;
  watcher: {
    trigger: AppAdvisorWatcherTriggerType;
    target: AppAdvisorWatcherTarget;
    label?: string;
    followUpInstruction?: string;
    allowDuplicate?: boolean;
  };
}

export interface AppAdvisorWatcherUpdateRequest {
  watcherId: string;
  followUpInstruction?: string;
}

export interface AppAdvisorWatcherChatFiringHoldRequest {
  scope: 'worktree' | 'standalone';
  projectId: string;
  worktreeId: string;
  chatId: string;
}

export type WorkerStatus =
  | 'queued'
  | 'starting'
  | 'running'
  | 'success'
  | 'failure'
  | 'cancelled'
  | 'interrupted';

export interface WorkerCardData {
  workerId: string;
  kind: string;
  label: string;
  status: WorkerStatus;
  terminalId: string;
  startedAt: number;
  projectId?: string;
  worktreeId?: string;
  chatId?: string;
  pipelineExecutionId?: string;
  stepId?: string;
  linkTarget: AgentAuditLinkTarget;
  restartable?: boolean;
  liveOutput?: boolean;
}

export interface WorkerStartedEvent {
  worker: WorkerCardData;
}

export interface WorkerUpdatedEvent {
  workerId: string;
  patch: Partial<WorkerCardData>;
}

export interface WorkerExitedEvent {
  workerId: string;
  status: WorkerStatus;
}

export interface WorkersApi {
  list: () => Promise<WorkerCardData[]>;
  cancel: (workerId: string) => Promise<void>;
  retry: (workerId: string) => Promise<void>;
  onStarted: (cb: (event: WorkerStartedEvent) => void) => () => void;
  onUpdated: (cb: (event: WorkerUpdatedEvent) => void) => () => void;
  onExited: (cb: (event: WorkerExitedEvent) => void) => () => void;
}

export type DeepLinkShareOpenEvent = DesktopShareDeepLink;

export type DeepLinkShareChannelEvent =
  | DeepLinkShareOpenEvent
  | DesktopShareUpdateRequiredDeepLink;

export interface RemoteControlDialogRequest {
  open: boolean;
}

export type DeepLinkResolveShareRequest = Pick<
  DeepLinkShareOpenEvent,
  | 'entity'
  | 'externalId'
  | 'audience'
  | 'packageVersion'
  | 'expectedPipelineContentHash'
  | 'expectedDistributionMode'
  | 'expectedPackageDigest'
  | 'expectedWorkspaceTemplateContentHash'
  | 'expectedCollectionContentHash'
  | 'expectedAutomationContentHash'
  | 'automationSource'
>;

export type PublicShareSnapshot = ProtocolPublicShareSnapshot;

export type { DeepLinkResolveShareResponse } from '@canopy/protocol/share-deep-link';

export interface DeepLinkReportHandoffEventRequest {
  entity:
    | 'skill'
    | 'pipeline'
    | 'plugin'
    | 'agent'
    | 'bot'
    | 'workspace'
    | 'collection'
    | 'automation';
  externalId: string;
  eventType: 'INSTALLED' | 'TRY_NOW';
  audience?: DesktopShareDeepLink['audience'];
}

export interface SetTrackedBaseBranchRequest {
  workspaceId: string;
  worktreeId: string;
  repoId?: string;
  baseBranch: string | null;
}

export interface LocalMemoryImportResult {
  disabled: boolean;
  staged: number;
  skipped: number;
  deferred: number;
  errors: string[];
}

export interface AutoArchiveNotification {
  trigger?: 'agent' | 'inactivity';
  mode?: 'delete' | 'archive';
  workspaceId: string;
  workspaceName: string;
  targetId: string;
  targetName: string;
  surface: 'single-repo' | 'multi-repo' | 'cowork' | 'app-advisor';
  inactivityDays: number;
  status: 'success' | 'failure';
  error?: string;
  appError?: AppError;
  warnings?: string[];
}

export interface ChatDelegationActivity {
  projectId: string;
  worktreeId: string;
  chatId: string;
  live: number;
  queued: number;
}

export interface ManagedDelegationStopRequest {
  projectId: string;
  worktreeId: string;
  chatId: string;
  delegationId: string;
}

export interface ManagedDelegationStopAllRequest {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

export type ManagedDelegationStopResult =
  | { ok: true }
  | { ok: false; error: string };

export type ManagedDelegationStopAllResult =
  | { ok: true; stopped: number }
  | { ok: false; error: string };

export interface ManagedDelegationChangesRequest {
  projectId: string;
  worktreeId: string;
  delegationId: string;
  revision: string;
}

export type ManagedDelegationChangesResult =
  | { ok: true; changes: DelegationWorkspaceChanges }
  | { ok: false; error: string };

export type {
  ManagedDelegationTreeEntry,
  ManagedDelegationRootEntry,
  ManagedDelegationTranscriptPage,
  ManagedDelegationWorktreeSummary,
} from '@canopy/protocol/delegation';
export type ManagedDelegationChatRequest = ManagedDelegationStopAllRequest;
export interface ManagedDelegationMessageRequest extends ManagedDelegationStopRequest {
  operation: 'follow_up' | 'steer' | 'interrupt';
  message?: string;
  operationId: string;
}
export type ManagedDelegationMessageResult =
  | { ok: true; snapshot: AgentDelegationSnapshot }
  | {
      ok: false;
      code:
        | 'parent_unavailable'
        | 'busy'
        | 'not_found'
        | 'discarded'
        | 'invalid_request'
        | 'failed';
      error: string;
    };
export type ManagedDelegationTreeRequest = ManagedDelegationChatRequest;
export type ManagedDelegationTreeResult =
  | { ok: true; entries: ManagedDelegationTreeEntry[] }
  | { ok: false; error: string };
export interface ManagedDelegationTranscriptPageRequest extends ManagedDelegationStopRequest {
  beforeSequence?: number;
  limit?: number;
  runGeneration?: number;
  sinceRevision?: number;
}
export type ManagedDelegationTranscriptPageResult =
  | ({ ok: true } & ManagedDelegationTranscriptPage)
  | {
      ok: false;
      code: 'not_found' | 'invalid_request' | 'failed';
      error: string;
    };
export interface ManagedDelegationRootsRequest {
  projectId: string;
  worktreeId: string;
}
export type ManagedDelegationRootsResult = ManagedDelegationRootEntry[];
export type ManagedDelegationWorktreeSummaryRequest =
  ManagedDelegationChangesRequest;
export type ManagedDelegationWorktreeSummaryResult =
  | { ok: true; summary: ManagedDelegationWorktreeSummary }
  | { ok: false; error: string };
export type ManagedDelegationExtendLifetimeLimitRequest =
  ManagedDelegationRootsRequest;
export type ManagedDelegationLifetimeStatusRequest =
  ManagedDelegationRootsRequest;
export type ManagedDelegationLifetimeStatus =
  ProtocolManagedDelegationLifetimeStatus;
export type ManagedDelegationLifetimeChangedEvent =
  ProtocolManagedDelegationLifetimeChangedEvent;
export type ManagedDelegationExtendLifetimeLimitResult =
  | { ok: true; baseline: number; effectiveLimit: number; retained: number }
  | {
      ok: false;
      reason: 'at_cap' | 'no_increase' | 'unavailable' | 'invalid_request';
    };
export interface NativeSubagentInterruptRequest extends ManagedDelegationChatRequest {
  subagentKind: 'claude-native' | 'codex-native';
  subagentId: string;
}
export type NativeSubagentInterruptResult =
  | { ok: true }
  | {
      ok: false;
      code: 'unsupported' | 'not_running' | 'not_found' | 'failed';
      error: string;
    };
export interface NativeSubagentsApi {
  interrupt: (
    req: NativeSubagentInterruptRequest,
  ) => Promise<NativeSubagentInterruptResult>;
}

export interface ManagedDelegationTranscriptRequest {
  projectId: string;
  worktreeId: string;
  chatId: string;
  delegationId: string;
  runGeneration: number;
  archivedContainerId?: string;
  standaloneHistory?: boolean;
}

export type ManagedDelegationTranscriptResult =
  | { ok: true; items: AgentDelegationTranscriptItem[] }
  | { ok: false; error: string };

export interface ManagedDelegationApi {
  message: (
    req: ManagedDelegationMessageRequest,
  ) => Promise<ManagedDelegationMessageResult>;
  tree: (
    req: ManagedDelegationTreeRequest,
  ) => Promise<ManagedDelegationTreeResult>;
  transcriptPage: (
    req: ManagedDelegationTranscriptPageRequest,
  ) => Promise<ManagedDelegationTranscriptPageResult>;
  roots: (
    req: ManagedDelegationRootsRequest,
  ) => Promise<ManagedDelegationRootsResult>;
  worktreeSummary: (
    req: ManagedDelegationWorktreeSummaryRequest,
  ) => Promise<ManagedDelegationWorktreeSummaryResult>;
  getModelPolicyCatalog: () => Promise<ManagedDelegationPolicyCatalogResult>;
  listActivity: () => Promise<ChatDelegationActivity[]>;
  onActivityChanged: (
    cb: (activity: ChatDelegationActivity) => void,
  ) => () => void;
  stop: (
    req: ManagedDelegationStopRequest,
  ) => Promise<ManagedDelegationStopResult>;
  stopAll: (
    req: ManagedDelegationStopAllRequest,
  ) => Promise<ManagedDelegationStopAllResult>;
  changes: (
    req: ManagedDelegationChangesRequest,
  ) => Promise<ManagedDelegationChangesResult>;
  transcript: (
    req: ManagedDelegationTranscriptRequest,
  ) => Promise<ManagedDelegationTranscriptResult>;
}

export type SharedArtifactIpcResult<T> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      readonly kind: CanopyErrorKind;
      readonly code?: (typeof SHARED_ARTIFACT_ERROR_CODES)[keyof typeof SHARED_ARTIFACT_ERROR_CODES];
      readonly detail?: SharedArtifactSiteRefusalReason;
      readonly page?: string;
      readonly live?: SharedArtifactLiveIpcRefusal;
    };

export type SharedArtifactLiveIpcRefusal =
  | 'disabled'
  | 'tooMany'
  | 'notConnected'
  | 'notListening'
  | 'appListener'
  | 'portInUse'
  | 'ownershipUnavailable';

export type SharedArtifactPeopleIpcRequest =
  | { readonly type: 'list'; readonly artifactId: string }
  | {
      readonly type: 'add';
      readonly artifactId: string;
      readonly emails: readonly string[];
    }
  | {
      readonly type: 'remove';
      readonly artifactId: string;
      readonly personId: string;
    };

export interface SharedArtifactLiveServing {
  readonly artifactId: string;
  readonly port: number;
  readonly connected: boolean;
  readonly offlineReason: LiveArtifactOfflineReason | null;
  readonly lastConnectedAt: string | null;
}

export interface LiveShareApi {
  owner(request: LiveShareOwnerRequest): Promise<LiveShareOwnerResult>;
  owner(
    request: LiveShareOwnerTitlesRequest,
  ): Promise<LiveShareOwnerTitlesResult>;
  owner(
    request: LiveShareOwnerLayoutRequest,
  ): Promise<LiveShareOwnerLayoutResult>;
  owner(request: {
    readonly type: 'layoutWanted';
  }): Promise<LiveShareOwnerLayoutWantedResult>;
  ownerComments(
    request: LiveShareOwnerCommentRequest,
  ): Promise<LiveShareOwnerCommentResult>;
  viewer(request: LiveShareViewerRequest): Promise<LiveShareViewerResult>;
  onEvent(listener: (event: LiveShareViewerEvent) => void): () => void;
}

export interface SharedArtifactsApi {
  get(
    artifactId: string,
  ): Promise<SharedArtifactIpcResult<SharedArtifactGetResult>>;
  list(
    params: SharedArtifactListParams,
  ): Promise<SharedArtifactIpcResult<SharedArtifactListResult>>;
  create(input: {
    readonly source: SharedArtifactSource;
    readonly title: string;
    readonly audience: SharedArtifactAudienceInput;
    readonly idempotencyKey: string;
  }): Promise<SharedArtifactIpcResult<SharedArtifact>>;
  revise(input: {
    readonly artifactId: string;
    readonly source: SharedArtifactSource;
    readonly idempotencyKey: string;
  }): Promise<SharedArtifactIpcResult<SharedArtifact>>;
  findBySource(
    source: SharedArtifactSource,
  ): Promise<SharedArtifactIpcResult<SharedArtifact | null>>;
  pageTitle(
    source: SharedArtifactSource,
  ): Promise<SharedArtifactIpcResult<string | null>>;
  agentShareSettled(input: {
    readonly agentShareId: string;
  }): Promise<SharedArtifactIpcResult<boolean>>;
  findSource(
    artifactId: string,
  ): Promise<SharedArtifactIpcResult<SharedArtifactSourceLookup>>;
  readPoster(artifactId: string): Promise<
    SharedArtifactIpcResult<{
      readonly mediaType: SharedArtifactPosterMediaType;
      readonly bytes: Uint8Array;
    }>
  >;
  updateAudience(input: {
    readonly artifactId: string;
    readonly audience: SharedArtifactAudienceInput;
    readonly idempotencyKey: string;
  }): Promise<SharedArtifactIpcResult<SharedArtifact>>;
  setPublic(input: {
    readonly artifactId: string;
    readonly public: boolean;
    readonly idempotencyKey: string;
  }): Promise<SharedArtifactIpcResult<SharedArtifact>>;
  rename(input: {
    readonly artifactId: string;
    readonly title: string;
    readonly idempotencyKey: string;
  }): Promise<SharedArtifactIpcResult<AnySharedArtifact>>;
  unshare(input: {
    readonly artifactId: string;
    readonly idempotencyKey: string;
  }): Promise<SharedArtifactIpcResult<{ readonly unshared: boolean }>>;
  takedown(input: {
    readonly artifactId: string;
    readonly action: SharedArtifactTakedownParams['action'];
    readonly idempotencyKey: string;
  }): Promise<SharedArtifactIpcResult<SharedArtifact>>;
  liveGet(
    artifactId: string,
  ): Promise<SharedArtifactIpcResult<AnySharedArtifactGetResult>>;
  liveList(
    params: SharedArtifactListParams,
  ): Promise<SharedArtifactIpcResult<AnySharedArtifactListResult>>;
  liveUpdateAudience(input: {
    readonly artifactId: string;
    readonly audience: SharedArtifactAudienceInput;
    readonly idempotencyKey: string;
  }): Promise<SharedArtifactIpcResult<AnySharedArtifact>>;
  liveSetPublic(input: {
    readonly artifactId: string;
    readonly public: boolean;
    readonly idempotencyKey: string;
  }): Promise<SharedArtifactIpcResult<AnySharedArtifact>>;
  liveTakedown(input: {
    readonly artifactId: string;
    readonly action: SharedArtifactTakedownParams['action'];
    readonly idempotencyKey: string;
  }): Promise<SharedArtifactIpcResult<AnySharedArtifact>>;
  liveShare(input: {
    readonly source: LiveArtifactSource;
    readonly title: string;
    readonly audience?: SharedArtifactAudienceInput;
    readonly public?: boolean;
    readonly artifactId?: string;
    readonly idempotencyKey: string;
  }): Promise<SharedArtifactIpcResult<LiveArtifact>>;
  liveServed(
    workspace: LiveArtifactWorkspace,
  ): Promise<SharedArtifactIpcResult<readonly SharedArtifactLiveServing[]>>;
  peopleList(
    artifactId: string,
  ): Promise<SharedArtifactIpcResult<SharedArtifactPeople>>;
  peopleAdd(input: {
    readonly artifactId: string;
    readonly emails: readonly string[];
  }): Promise<SharedArtifactIpcResult<SharedArtifactPeopleAddResult>>;
  peopleRemove(input: {
    readonly artifactId: string;
    readonly personId: string;
  }): Promise<SharedArtifactIpcResult<SharedArtifactPeopleRemoveResult>>;
}

export interface RecommendedConnectorsListRequest {
  readonly organizationId?: string;
  readonly projectId?: string;
}

export interface RecommendedConnectorsDismissRequest {
  readonly accountKey: string;
  readonly scope: RecommendedConnectorScope;
  readonly serverKey: string;
  readonly dismissed: boolean;
  readonly idempotencyKey: string;
}

export interface RecommendedConnectorsUseHereRequest {
  readonly accountKey: string;
  readonly projectId: string;
  readonly ref: { readonly serverId: string; readonly configId: string };
  readonly replaceConfigIds: readonly string[];
  readonly expectedOwner: {
    readonly organizationId: string;
    readonly projectId: string;
  };
}

export interface RecommendedConnectorsIpcFailure {
  readonly ok: false;
  readonly error: CanopyErrorPayload;
}

export type RecommendedConnectorsListIpcResult =
  | {
      readonly ok: true;
      readonly accountKey: string;
      readonly value: CatalogRecommendedConnectorsListResult;
    }
  | RecommendedConnectorsIpcFailure;
export type RecommendedConnectorsDismissIpcResult =
  | {
      readonly ok: true;
      readonly value: CatalogRecommendedConnectorsDismissResult;
    }
  | RecommendedConnectorsIpcFailure;

export type RecommendedConnectorsUseHereIpcResult =
  | {
      readonly ok: true;
      readonly outcome:
        | 'added'
        | 'skipped'
        | 'unchanged'
        | 'excluded'
        | 'unresolved';
    }
  | RecommendedConnectorsIpcFailure;

export interface OrganizationSuggestedBotsApi {
  list(): Promise<MemberSuggestedBotsView>;
  onChanged(callback: (view: MemberSuggestedBotsView) => void): () => void;
}

export interface RecommendedConnectorsApi {
  list(
    request: RecommendedConnectorsListRequest,
  ): Promise<RecommendedConnectorsListIpcResult>;
  dismiss(
    request: RecommendedConnectorsDismissRequest,
  ): Promise<RecommendedConnectorsDismissIpcResult>;
  useHere(
    request: RecommendedConnectorsUseHereRequest,
  ): Promise<RecommendedConnectorsUseHereIpcResult>;
}

export interface CanopyApi {
  readonly localOnlyBuild?: boolean;
  readonly selfHostBuild?: boolean;
  readonly e2eGuestModeOff?: boolean;
  reloadWindow: () => Promise<boolean>;
  restartApp: () => Promise<boolean>;
  waitForWorkspaceStartup: () => Promise<{
    readonly composerRunId: string;
    readonly serviceFailed?: boolean;
  } | void>;
  lookUpSelection: () => Promise<void>;
  requestAlignmentFeedback: () => void;
  notifyStartupUnlocked: () => Promise<void>;
  loadProjects: () => Promise<ProjectsLoadResult>;
  getDesktopSessionSnapshot: (
    args: DesktopSessionSnapshotArgs,
  ) => Promise<RemoteControlSessionShellState>;
  onDesktopSessionSnapshotStale: (cb: () => void) => () => void;
  onDeepLinkShareOpen: (
    cb: (event: DeepLinkShareChannelEvent) => void,
  ) => () => void;
  onDeepLinkRemoteControlOpen: (cb: () => void) => () => void;
  onRemoteControlDialogRequest: (
    cb: (request: RemoteControlDialogRequest) => void,
  ) => () => void;
  onDeepLinkBillingUnlocked: (
    cb: (link: DesktopBillingDeepLink) => void,
  ) => () => void;
  onDeepLinkSettingsOpen: (
    cb: (section: DesktopSettingsDeepLink['section']) => void,
  ) => () => void;
  onDeepLinkOrgProjectOpen: (
    cb: (event: OrgProjectDeepLinkOpenEvent) => void,
  ) => () => void;
  deepLinkResolveShare: (
    request: DeepLinkResolveShareRequest,
  ) => Promise<DeepLinkResolveShareResponse>;
  deepLinkReportHandoffEvent: (
    request: DeepLinkReportHandoffEventRequest,
  ) => Promise<void>;
  saveProjects: (
    items: SidebarItem[],
    options?: SidebarItemsSaveOptions,
  ) => Promise<SidebarItemsFile>;
  setTrackedBaseBranch: (request: SetTrackedBaseBranchRequest) => Promise<void>;
  getUiZoomFactor: () => number;
  loadPreferences: (
    options?: PreferencesProjectionOptions,
  ) => Promise<PreferencesLoadResult>;
  acknowledgePreferencesLoadError: () => Promise<void>;
  savePreferences: (
    preferences: PreferencesSavePatch,
    options?: PreferencesProjectionOptions,
  ) => Promise<PreferencesSaveResult>;
  setPipelineDisabledPreference: (
    request: SetPipelineDisabledPreferenceRequest,
  ) => Promise<PreferencesData>;
  setMessagingChannelListening: (
    request: MessagingChannelListeningRequest,
  ) => Promise<MessagingChannelListeningPreferences>;
  getClaudeMods: (args: ClaudeModsGetArgs) => Promise<ClaudeModsState>;
  updateClaudeMods: (
    update: ClaudeModsUpdate,
  ) => Promise<ClaudeModsUpdateResult>;
  onClaudeModSurfacePush: (
    cb: (event: ClaudeModSurfacePushEvent) => void,
  ) => () => void;
  sendClaudeModSurfaceCommand: (
    args: ClaudeModSurfaceCommandArgs,
  ) => Promise<void>;
  setApprovalDefaultPreference: (
    request: SetApprovalDefaultPreferenceRequest,
  ) => Promise<PreferencesData>;
  createPrimaryDataDir: () => Promise<ResolvedCanopyDataDir>;
  openMemoryDir: (workspaceId?: string) => Promise<void>;
  onAutoArchiveCompleted: (
    cb: (event: AutoArchiveNotification) => void,
  ) => () => void;
  loadEnvironmentConfig: () => Promise<LoadEnvironmentConfigResponse>;
  saveEnvironmentConfig: (
    data: EnvironmentConfigView,
  ) => Promise<SaveEnvironmentConfigResponse>;
  showOsNotification: (
    request: OsNotificationShowRequest,
  ) => Promise<OsNotificationShowResponse>;
  closeOsNotifications: (ids: readonly string[]) => Promise<void>;
  optInToOsNotifications: () => Promise<OsNotificationOptInResponse>;
  openOsNotificationSettings: () => Promise<void>;
  onOsNotificationClicked: (
    cb: (event: OsNotificationClickEvent) => void,
  ) => () => void;
  onActivationCampaignNavigate: (
    cb: (event: ActivationCampaignNavigateEvent) => void,
  ) => () => void;
  onOsNotificationClosed: (
    cb: (event: OsNotificationCloseEvent) => void,
  ) => () => void;
  onPreferencesChanged: (cb: () => void) => () => void;
  enableDataSharingForFeature: (
    request: DataSharingOptInRequest,
  ) => Promise<DataSharingOptInResult>;
  onDeepLinkPrivacyOptInOpen: (
    cb: (request: DataSharingOptInRequest) => void,
  ) => () => void;
  onPreferencesSynced: (
    cb: (preferences: PreferencesSaveResult) => void,
  ) => () => void;
  getFileIndex: (request: FileIndexRequest) => Promise<FileIndexResponse>;
  getFileTreeRoots: (
    request: FileTreeRootsRequest,
  ) => Promise<FileTreeRootsResponse>;
  getFileTreeDirectory: (
    request: FileTreeDirectoryRequest,
  ) => Promise<FileTreeDirectoryResponse>;
  mutateFileTree: (
    request: FileTreeMutationRequest,
  ) => Promise<FileTreeMutationResponse>;
  startFileTreeWatch: (request: FileTreeRootsRequest) => Promise<void>;
  stopFileTreeWatch: (request: FileTreeRootsRequest) => Promise<void>;
  onFileTreeChanged: (
    callback: (event: FileTreeChangeEvent) => void,
  ) => () => void;
  resolveFileReference: (
    request: FileReferenceResolveRequest,
  ) => Promise<FileReferenceResolveResponse>;
  importWorktreeAttachments: (
    request: WorktreeImportAttachmentsRequest,
  ) => Promise<WorktreeImportAttachmentsResponse>;
  getDefaultCloneDirectory: () => Promise<string>;
  listDefaultRepos: () => Promise<RepoSelection[]>;
  browseForRepo: (request?: RepoBrowseRequest) => Promise<RepoSelection | null>;
  addLocalRepo: (repoPath: string) => Promise<RepoSelection>;
  addRemoteRepo: (request: AddRemoteRepoRequest) => Promise<RepoSelection>;
  probeCloneDestination: (
    request: ProbeCloneDestinationRequest,
  ) => Promise<ProbeCloneDestinationResponse>;
  initLocalRepo: (request: InitLocalRepoRequest) => Promise<RepoSelection>;
  addWorkspaceFromFolder: (
    request: AddWorkspaceFromFolderRequest,
  ) => Promise<SidebarItem & ScriptActionsAddMetadata>;
  checkAddWorkspaceFromFolder: (
    request: CheckAddWorkspaceFromFolderRequest,
  ) => Promise<AddWorkspaceFromFolderCheck>;
  addWorkspaceFromRemote: (
    request: AddWorkspaceFromRemoteRequest,
  ) => Promise<SidebarItem & ScriptActionsAddMetadata>;
  listCloneJobs: () => Promise<CloneJobSnapshot[]>;
  backgroundCloneJob: (jobId: string) => Promise<boolean>;
  cancelCloneJob: (jobId: string) => Promise<void>;
  dismissCloneJob: (jobId: string) => Promise<void>;
  onCloneJobsChanged: (
    listener: (jobs: CloneJobSnapshot[]) => void,
  ) => () => void;
  createNewWorkspace: (
    request: CreateNewWorkspaceRequest,
  ) => Promise<SidebarItem & ScriptActionsAddMetadata>;
  convertWorkspaceType: (request: ConvertWorkspaceTypeRequest) => Promise<void>;
  readWorkspaceDriftSummary: (
    request: ReadWorkspaceDriftSummaryRequest,
  ) => Promise<ReadWorkspaceDriftSummaryResponse>;
  getRemoteUrl: (request: GetRemoteUrlRequest) => Promise<GetRemoteUrlResponse>;
  linkRemote: (request: LinkRemoteRequest) => Promise<void>;
  browseForCloneDirectory: () => Promise<BrowseDirResponse>;
  createWorktree: (
    request: CreateWorktreeRequest,
  ) => Promise<CreateWorktreeResponse>;
  archiveWorktree: (
    request: ArchiveWorktreeRequest,
  ) => Promise<ArchiveWorktreeResponse>;
  checkWorktreeRemovalAdmission: (
    request: CheckWorktreeRemovalAdmissionRequest,
  ) => Promise<CheckWorktreeRemovalAdmissionResponse>;
  resolveWorktreeRecovery: (
    request: WorktreeRecoveryResolveParams,
  ) => Promise<WorktreeRecoveryResolveResult>;
  finishWorktreeRecovery: (
    request: WorktreeRecoveryFinishParams,
  ) => Promise<WorktreeRecoveryFinishResult>;
  setAsideWorktreeRecovery: (
    request: WorktreeRecoverySetAsideParams,
  ) => Promise<WorktreeRecoverySetAsideResult>;
  listWorktreeRecovery: (
    request: WorktreeRecoveryListParams,
  ) => Promise<WorktreeRecoveryListResult>;
  describeWorktreeDiscard: (
    request: WorktreeDiscardDescribeRequest,
  ) => Promise<WorktreeDiscardDescription>;
  discardWorktree: (
    request: WorktreeDiscardRequest,
  ) => Promise<WorktreeDiscardResult>;
  describeProjectDeletionDiscard: (
    request: ProjectDeletionDiscardDescribeRequest,
  ) => Promise<ProjectDeletionDiscardDescription>;
  getDiffStats: (request: DiffStatsRequest) => Promise<DiffStats>;
  getDiffStatsBatch: (
    request: DiffStatsBatchRequest,
  ) => Promise<DiffStatsBatchResponseItem[]>;
  retryWorktreeHealthCheck: (
    request: WorktreeHealthCheckRequest,
  ) => Promise<WorktreeHealthCheckResponse>;
  renameBranch: (request: RenameBranchRequest) => Promise<RenameBranchResponse>;
  scheduleTaskBranchNaming: (
    request: ScheduleTaskBranchNamingRequest,
  ) => Promise<void>;
  listBranches: (request: ListBranchesRequest) => Promise<ListBranchesResponse>;
  homeListBranchTargets: (
    request: HomeBranchTargetsRequest,
  ) => Promise<HomeBranchTargetsResponse>;
  homeDiscoverEnvironment: (
    request: HomeDiscoverEnvironmentRequest,
  ) => Promise<HomeDiscoverEnvironmentResponse>;
  configurationComposerAdvisorEnvironment: (
    request: ConfigurationComposerAdvisorEnvironmentRequest,
  ) => Promise<ConfigurationComposerAdvisorEnvironmentResponse>;
  homeGetCoworkRoot: (request: HomeGetCoworkRootRequest) => Promise<string>;
  homeFileIndex: (request: HomeFileIndexRequest) => Promise<FileIndexResponse>;
  switchBranch: (request: SwitchBranchRequest) => Promise<SwitchBranchResponse>;
  createBranch: (request: CreateBranchRequest) => Promise<CreateBranchResponse>;
  discoverWorktreeEnv: (request: WorktreeDiscoveryRequest) => Promise<void>;
  onWorktreeDiscoveryEvent: (
    cb: (event: WorktreeDiscoveryEvent) => void,
  ) => () => void;
  onWorktreeGitReady: (
    cb: (event: WorktreeGitReadyEvent) => void,
  ) => () => void;
  onWorktreeGitFailed: (
    cb: (event: WorktreeGitFailedEvent) => void,
  ) => () => void;
  onWorktreeNeedsRepair: (
    cb: (event: WorktreeNeedsRepairEvent) => void,
  ) => () => void;
  onWorktreeBranchChanged: (
    cb: (event: WorktreeBranchChangedEvent) => void,
  ) => () => void;
  onWorktreesFileChanged: (
    cb: (event: WorktreesFileChangedEvent) => void,
  ) => () => void;
  onWorkspaceWorktreesUpdated: (
    cb: (event: WorkspaceWorktreesUpdatedEvent) => void,
  ) => () => void;
  createWorkspace: (
    request: CreateNewWorkspaceRequest & { privateMemory?: boolean },
  ) => Promise<MultiRepoSidebarItem & ScriptActionsAddMetadata>;
  createTemporaryWorkspaceFromRepos: (
    request: CreateTemporaryWorkspaceFromReposRequest,
  ) => Promise<CreateTemporaryWorkspaceFromReposResponse>;
  createTemporaryWorkspaceWorktreeFromRepos: (
    request: CreateTemporaryWorkspaceFromReposRequest,
  ) => Promise<CreateTemporaryWorkspaceWorktreeFromReposResponse>;
  createTemporaryWorkspaceWorktreeFromWorkspaces: (
    request: CreateTemporaryWorkspaceFromWorkspacesRequest,
  ) => Promise<CreateTemporaryWorkspaceWorktreeFromWorkspacesResponse>;
  addRepoToWorkspace: (
    request: AddRepoToWorkspaceRequest,
  ) => Promise<AddRepoToWorkspaceResponse>;
  removeRepoFromWorkspace: (
    request: RemoveRepoFromWorkspaceRequest,
  ) => Promise<void>;
  initWorkspaceGit: (
    request: WorkspaceInitGitRequest,
  ) => Promise<WorkspaceInitGitResponse>;
  attachWorkspaceOrigin: (
    request: WorkspaceAttachOriginRequest,
  ) => Promise<void>;
  importWorkspaceFromRepo: (
    request: WorkspaceImportFromRepoRequest,
  ) => Promise<WorkspaceImportFromRepoResponse>;
  combineWorktreeWithWorkspace: (
    request: AdhocMultiRepoCombineRequest,
  ) => Promise<AdhocMultiRepoCombineResponse>;
  listAdhocMultiRepoJoinOptions: (
    request: AdhocMultiRepoJoinOptionsRequest,
  ) => Promise<AdhocMultiRepoJoinOptionsResponse>;
  combineWorktreeWithExistingWorktree: (
    request: AdhocExistingWorktreeCombineRequest,
  ) => Promise<AdhocExistingWorktreeCombineResponse>;
  listExistingWorktreeJoinOptions: (
    request: ExistingWorktreeJoinOptionsRequest,
  ) => Promise<ExistingWorktreeJoinOptionsResponse>;
  promoteTemporaryWorkspace: (
    request: PromoteTemporaryWorkspaceRequest,
  ) => Promise<MultiRepoSidebarItem>;
  previewSplitTemporaryWorkspace: (
    request: SplitTemporaryWorkspacePreviewRequest,
  ) => Promise<SplitTemporaryWorkspacePreviewResponse>;
  approveSplitTemporaryWorkspaceDestructiveAction: (
    request: SplitTemporaryWorkspaceDestructiveApprovalRequest,
  ) => Promise<SplitTemporaryWorkspaceDestructiveApprovalResponse>;
  splitTemporaryWorkspace: (
    request: SplitTemporaryWorkspaceRequest,
  ) => Promise<SplitTemporaryWorkspaceResponse>;
  onWorkspaceSplitTemporaryComplete: (
    cb: (event: SplitTemporaryWorkspaceCompleteEvent) => void,
  ) => () => void;
  getWorkspaceSettingsData: (
    request: WorkspaceSettingsDataRequest,
  ) => Promise<WorkspaceSettingsDataResponse>;
  getWorkspaceReadiness: (
    request: ReadWorkspaceReadinessRequest,
  ) => Promise<ReadWorkspaceReadinessResponse>;
  setWorkspaceArchiveRetention: (
    request: SetWorkspaceArchiveRetentionRequest,
  ) => Promise<SetWorkspaceArchiveRetentionResponse>;
  setWorkspaceStartPage: (
    request: SetWorkspaceStartPageRequest,
  ) => Promise<SetWorkspaceStartPageResponse>;
  setWorkspacePrivateMemory: (
    request: SetWorkspacePrivateMemoryRequest,
  ) => Promise<SidebarItem>;
  onWorkspacePrivateMemoryChanged: (
    callback: (workspaceId: string) => void,
  ) => () => void;
  resolveProjectStartPage: (
    request: ResolveProjectStartPageRequest,
  ) => Promise<ResolveProjectStartPageResponse>;
  createWorkspaceWorktree: (
    request: CreateWorkspaceWorktreeRequest,
  ) => Promise<CreateWorkspaceWorktreeResponse>;
  repairWorkspaceWorktree: (
    request: WorkspaceRepairWorktreeRequest,
  ) => Promise<WorkspaceRepairWorktreeResponse>;
  archiveWorkspaceWorktree: (
    request: ArchiveWorkspaceWorktreeRequest,
  ) => Promise<ArchiveWorktreeResponse>;
  deleteWorkspace: (request: DeleteWorkspaceRequest) => Promise<void>;
  deleteProject: (request: DeleteProjectRequest) => Promise<void>;
  onWorkspaceReferenceRepoStatus: (
    cb: (event: WorkspaceReferenceRepoStatusEvent) => void,
  ) => () => void;
  onWorkspaceSourceChangesApplied: (
    cb: (event: WorkspaceSourceChangesAppliedEvent) => void,
  ) => () => void;
  onProjectSourceChangesApplied: (
    cb: (event: ProjectSourceChangesAppliedEvent) => void,
  ) => () => void;
  requestWorkspaceReferenceRepoRefresh: (
    request: WorkspaceRequestReferenceRepoRefreshRequest,
  ) => Promise<void>;
  applyWorkspaceSourceChanges: (
    request: WorkspaceApplySourceChangesRequest,
  ) => Promise<WorkspaceApplySourceChangesResponse>;
  applyProjectSourceChanges: (
    request: ProjectApplySourceChangesRequest,
  ) => Promise<ProjectApplySourceChangesResponse>;
  addRepoToWorktree: (request: AddRepoToWorktreeRequest) => Promise<void>;
  removeRepoFromWorktree: (
    request: RemoveRepoFromWorktreeRequest,
  ) => Promise<void>;
  loadClaudeMd: (request: WorkspaceClaudeMdRequest) => Promise<string>;
  saveClaudeMd: (request: SaveWorkspaceClaudeMdRequest) => Promise<void>;
  updateWorkspaceMetadata: (
    request: UpdateWorkspaceMetadataRequest,
  ) => Promise<void>;
  reorderWorkspaces: (request: ReorderWorkspacesRequest) => Promise<void>;
  reorderWorktrees: (request: ReorderWorktreesRequest) => Promise<void>;
  readWorkspaceScripts: (
    request: ReadWorkspaceScriptsRequest,
  ) => Promise<Record<string, string>>;
  mergeWorkspaceScripts: (
    request: MergeWorkspaceScriptsRequest,
  ) => Promise<void>;
  invalidateDesktopSessionSnapshot: () => Promise<void>;
  getWorktreeEffective: (request: {
    projectId: string;
    worktreeIds?: string[];
  }) => Promise<Record<string, WorktreeEffectiveOverrides>>;
  saveProjectDefaultPlugins: (
    request: SaveDefaultPluginsRequest,
  ) => Promise<void>;
  saveWorkspaceDefaultPlugins: (
    request: SaveDefaultPluginsRequest,
  ) => Promise<void>;
  runScript: (request: ScriptRunRequest) => Promise<ScriptRunResponse>;
  stopScript: (request: ScriptStopRequest) => Promise<ScriptRunResponse | null>;
  cancelWorktreeSetup: (request: {
    projectId: string;
    worktreeId: string;
  }) => Promise<void>;
  loadWorktreeScriptRuns: (
    request: LoadWorktreeScriptRunsRequest,
  ) => Promise<ScriptRunSnapshot[]>;
  onScriptStarted: (cb: (event: ScriptStartedEvent) => void) => () => void;
  onScriptOutput: (cb: (event: ScriptOutputEvent) => void) => () => void;
  onScriptComplete: (cb: (event: ScriptCompleteEvent) => void) => () => void;
  onCodeGraphBuildStatusChanged: (
    cb: (event: CodeGraphBuildStatusChangedEvent) => void,
  ) => () => void;
  codeGraphGetWorktreeSummary: (
    request: CodeGraphWorktreeSummaryRequest,
  ) => Promise<CodeGraphUiSummaryResponse>;
  codeGraphBuildWorktree: (
    request: CodeGraphWorktreeSummaryRequest,
  ) => Promise<CodeGraphUiSummaryResponse>;
  codeGraphSchedulePerformanceBuild: (
    request: CodeGraphWorktreeSummaryRequest,
  ) => Promise<{ ok: true } | CodeGraphIpcError>;
  codeGraphGetWorkspaceSummary: (
    request: CodeGraphWorkspaceSummaryRequest,
  ) => Promise<CodeGraphUiSummaryResponse>;
  codeGraphBuildWorkspace: (
    request: CodeGraphWorkspaceSummaryRequest,
  ) => Promise<CodeGraphUiSummaryResponse>;
  codeGraphGetGenerationQueue: () => Promise<CodeGraphGenerationQueueSnapshot>;
  codeGraphReorderGenerationQueue: (
    request: CodeGraphReorderGenerationQueueRequest,
  ) => Promise<CodeGraphReorderGenerationQueueResponse>;
  onCodeGraphGenerationQueueChanged: (
    cb: (snapshot: CodeGraphGenerationQueueSnapshot) => void,
  ) => () => void;
  saveProjectScripts: (request: SaveProjectScriptsRequest) => Promise<void>;
  saveWorkspaceScripts: (request: SaveWorkspaceScriptsRequest) => Promise<void>;
  saveWorkspacePlanDetection: (
    request: SaveWorkspacePlanDetectionRequest,
  ) => Promise<void>;
  saveWorkspaceRepoScripts: (
    request: SaveWorkspaceRepoScriptsRequest,
  ) => Promise<void>;
  getScriptSourceInfo: (
    request: ScriptSourceInfoRequest,
  ) => Promise<ScriptSourceInfoResponse>;
  runHook: (request: HookRunRequest) => Promise<HookRunResponse>;
  stopHook: (request: HookStopRequest) => Promise<HookRunResponse | null>;
  loadWorktreeHookRuns: (
    request: LoadWorktreeHookRunsRequest,
  ) => Promise<HookRunSnapshot[]>;
  onHookStarted: (cb: (event: HookStartedEvent) => void) => () => void;
  onHookOutput: (cb: (event: HookOutputEvent) => void) => () => void;
  onHookComplete: (cb: (event: HookCompleteEvent) => void) => () => void;
  onHookSkippedPaused: (
    cb: (event: HookSkippedPausedEvent) => void,
  ) => () => void;
  saveProjectHooks: (request: SaveProjectHooksRequest) => Promise<void>;
  saveWorkspaceHooks: (request: SaveWorkspaceHooksRequest) => Promise<void>;
  saveWorkspaceRepoHooks: (
    request: SaveWorkspaceRepoHooksRequest,
  ) => Promise<void>;
  getHookSourceInfo: (
    request: HookSourceInfoRequest,
  ) => Promise<HookSourceInfoResponse>;
  inspectHookChatPluginDependencies: (
    request: InspectHookChatPluginDependenciesRequest,
  ) => Promise<InspectHookChatPluginDependenciesResponse>;
  inspectRecommendedPlugins: (
    request: InspectRecommendedPluginsRequest,
  ) => Promise<InspectRecommendedPluginsResponse>;
  applyRecommendedPlugins: (
    request: ApplyRecommendedPluginsRequest,
  ) => Promise<ApplyRecommendedPluginsResponse>;
  setWorktreePausedHooks: (
    request: SetWorktreePausedHooksRequest,
  ) => Promise<void>;
  setWorktreeHidden: (request: SetWorktreeHiddenRequest) => Promise<void>;
  setWorktreeLabel: (request: SetWorktreeLabelRequest) => Promise<void>;
  setWorktreePinned: (request: SetWorktreePinnedRequest) => Promise<void>;
  setWorktreeBranchGrouping: (
    request: SetWorktreeBranchGroupingRequest,
  ) => Promise<void>;
  harnessAssignments: HarnessAssignmentsApi;
  getModelRegistry: (request?: {
    probe?: boolean;
    recheck?: boolean;
    antigravityConnectId?: string;
  }) => Promise<ModelRegistrySnapshot>;
  onModelRegistryUpdated: (
    cb: (snapshot: ModelRegistrySnapshot) => void,
  ) => () => void;
  retryAiGatewayModelCatalog: () => Promise<void>;
  getResourceMonitorSnapshot: () => Promise<ResourceMonitorSnapshot>;
  onResourceMonitorSnapshot: (
    listener: (snapshot: ResourceMonitorSnapshot) => void,
  ) => () => void;
  memoryDiagnostics: {
    getStatus: () => Promise<MemoryDiagnosticsStatus>;
    createReport: () => Promise<CreateMemoryReportResult>;
    revealReport: (reportId: string) => Promise<boolean>;
  };
  crashReports: {
    pending: () => Promise<PendingCrashReports>;
    decide: (
      ids: readonly string[],
      choice: CrashReportChoice,
    ) => Promise<CrashReportDecideResult>;
  };
  getWakeLockState: () => Promise<WakeLockState>;
  onWakeLockStateChanged: (
    listener: (state: WakeLockState) => void,
  ) => () => void;
  getOllamaState: () => Promise<OllamaState>;
  refreshOllamaModels: () => Promise<OllamaState>;
  pullOllamaModel: (req: { model: string }) => Promise<void>;
  deleteOllamaModel: (req: { model: string }) => Promise<OllamaDeleteResult>;
  setOllamaConfiguration: (
    update: OllamaConfigurationUpdate,
  ) => Promise<OllamaState>;
  testOllamaConnection: (
    port?: number,
    options?: OllamaConnectionTestOptions,
  ) => Promise<OllamaConnectionTestResult>;
  redetectOllamaInstallation: () => Promise<OllamaState>;
  browseOllamaInstallation: () => Promise<OllamaState>;
  installOllama: () => Promise<OllamaState>;
  onOllamaStatus: (cb: (state: OllamaState) => void) => () => void;
  onOllamaPullProgress: (
    cb: (progress: OllamaPullProgress) => void,
  ) => () => void;
  onOllamaInstallProgress: (
    cb: (progress: OllamaInstallProgress) => void,
  ) => () => void;
  getGitExecutableStatus: () => Promise<GitExecutableStatus>;
  redetectGitExecutable: () => Promise<GitExecutableStatus>;
  browseGitExecutable: () => Promise<GitExecutableStatus>;
  installGitWithWinget: () => Promise<GitExecutableStatus>;
  installGitWithXcode: () => Promise<void>;
  onGitInstallProgress: (
    callback: (event: GitExecutableInstallProgress) => void,
  ) => () => void;
  getGitHubCliStatus: () => Promise<GitHubCliStatus>;
  getClaudeAuthStatus: (options?: {
    forceRefresh?: boolean;
  }) => Promise<AgentProviderAuthStatus>;
  getCodexAuthStatus: (options?: {
    forceRefresh?: boolean;
  }) => Promise<AgentProviderAuthStatus>;
  getProviderCarryover: (
    provider: ProviderCarryoverProvider,
  ) => Promise<ProviderCarryoverSummary>;
  getGitHubPermissions: (
    request: GitHubPermissionsRequest,
  ) => Promise<GitHubPermissionsStatus>;
  listUserGitHubRepos: () => Promise<GitHubRepoSummary[]>;
  loadGitHubPat: () => Promise<string | CredentialReadFailure>;
  saveGitHubPat: (token: string) => Promise<CredentialSaveResult>;
  refreshGitHubCredentials: () => Promise<void>;
  loadLinearToken: () => Promise<
    LinearCredentialPresence | CredentialReadFailure
  >;
  saveLinearToken: (token: string) => Promise<CredentialSaveResult>;
  validateLinearToken: (token?: string) => Promise<LinearStatus>;
  loadModelGatewayCredential: (
    organizationId: string,
    expectedBaseUrl?: string,
    gatewayId?: string,
  ) => Promise<ModelGatewayCredentialState>;
  saveModelGatewayCredential: (
    input: ModelGatewayCredentialInput,
  ) => Promise<ModelGatewayCredentialValidation>;
  onModelGatewayCredentialChanged?: (
    cb: (organizationId: string, gatewayId?: string) => void,
  ) => () => void;
  localModelGateway: {
    read: () => Promise<LocalModelGatewayState>;
    update: (
      input: PersonalAiGatewayUpdate,
    ) => Promise<LocalModelGatewayResult<PersonalAiGatewayConfig>>;
    connect: (
      input: LocalModelGatewayConnectInput,
    ) => Promise<LocalModelGatewayResult<AiGatewayConnectionResult>>;
    onChanged: (cb: () => void) => () => void;
    onMigrationConflict: (cb: () => void) => () => void;
    readMigrationChoice: () => Promise<
      LocalModelGatewayResult<LocalModelGatewayMigrationChoice | null>
    >;
    chooseMigration: (
      decision: LocalModelGatewayMigrationDecision,
      accountRevision: string,
    ) => Promise<LocalModelGatewayResult<null>>;
  };
  modelGatewayDeviceUse: {
    read: () => Promise<string[]>;
    set: (input: { organizationId: string; used: boolean }) => Promise<void>;
    onChanged: (cb: () => void) => () => void;
  };
  searchLinearIssues: (query: string) => Promise<LinearTicketSearchResult[]>;
  searchIssueTrackerIssues: (
    request: IssueTrackerSearchRequest,
  ) => Promise<IssueTrackerSearchResponse>;
  issueTrackerConnections: IssueTrackerConnectionsApi;
  resolvePullRequest: (
    request: ResolvePullRequestRequest,
  ) => Promise<ResolvePullRequestResponse>;
  listPullRequests: (
    request: ListPullRequestsRequest,
  ) => Promise<ListPullRequestsResponse>;
  searchPullRequests: (
    request: SearchPullRequestsRequest,
  ) => Promise<SearchPullRequestsResponse>;
  getRepoSlug: (request: GetRepoSlugRequest) => Promise<GetRepoSlugResponse>;
  prepareFeedback: (
    request: FeedbackPrepareRequest,
  ) => Promise<FeedbackPrepareResponse>;
  prepareFeedbackDiagnostics: (
    request: FeedbackDiagnosticsPrepareRequest,
  ) => Promise<FeedbackDiagnosticsSnapshot>;
  readFeedbackDiagnosticsEntry: (
    snapshotId: string,
    entryPath: string,
  ) => Promise<FeedbackDiagnosticsEntryContent>;
  saveFeedbackDiagnostics: (snapshotId: string) => Promise<void>;
  releaseFeedbackDiagnostics: (snapshotId: string) => Promise<void>;
  submitFeedbackReport: (
    request: FeedbackSubmitRequest,
  ) => Promise<FeedbackSubmitResponse>;
  feedbackDiagnosticsCapabilities: () => Promise<{
    snapshots: true;
    version: 1;
    errorSource?: boolean;
    crashReports?: boolean;
  }>;
  feedbackCrashReportAvailability: () => Promise<FeedbackCrashReportAvailability | null>;
  submitFeedback: (
    request: FeedbackSubmitRequest,
  ) => Promise<FeedbackSubmitResponse>;
  listLocalMemoryFiles: (
    request: LocalMemoryScopeRequest,
  ) => Promise<LocalMemoryFileSummary[]>;
  readLocalMemoryFile: (
    request: LocalMemoryReadRequest,
  ) => Promise<LocalMemoryDocument>;
  updateLocalMemoryItem: (
    request: LocalMemoryUpdateRequest,
  ) => Promise<LocalMemoryDocument>;
  deleteLocalMemoryItem: (
    request: LocalMemoryDeleteRequest,
  ) => Promise<LocalMemoryDocument>;
  updateLocalMemoryFile: (
    request: LocalMemoryUpdateFileRequest,
  ) => Promise<LocalMemoryDocument>;
  deleteLocalMemoryFile: (
    request: LocalMemoryDeleteFileRequest,
  ) => Promise<void>;
  onLocalMemoryChanged: (
    callback: (scope: LocalMemoryScopeRequest) => void,
  ) => () => void;
  watchLocalMemory: (request: LocalMemoryScopeRequest) => Promise<void>;
  unwatchLocalMemory: (request: LocalMemoryScopeRequest) => Promise<void>;
  getLocalMemoryConsolidationStatus: (
    request: LocalMemoryScopeRequest,
  ) => Promise<LocalMemoryConsolidationStatus>;
  consolidateLocalMemory: (
    request: LocalMemoryScopeRequest,
  ) => Promise<LocalMemoryConsolidationStatus>;
  rebuildLocalMemory: (
    request: LocalMemoryScopeRequest & Partial<MemorySyncAccountRequest>,
  ) => Promise<LocalMemoryRebuildResponse>;
  listLocalMemorySnapshots: (
    request: LocalMemoryScopeRequest,
  ) => Promise<LocalMemorySnapshotSummary[]>;
  getMemorySyncState: () => Promise<MemorySyncState>;
  onMemorySyncChanged: (
    callback: (state: MemorySyncState) => void,
  ) => () => void;
  updateMemorySyncSettings: (
    request: MemorySyncSettingsPatch & MemorySyncAccountRequest,
  ) => Promise<MemorySyncControlResult>;
  previewMemorySyncMerge: (request?: {
    workspaceId?: string;
  }) => Promise<MemorySyncPreviewResult>;
  applyMemorySyncMerge: (request: {
    previewId: string;
    workspaceId?: string;
  }) => Promise<MemorySyncControlResult>;
  readMemorySyncConflict: (request: {
    path: string;
  }) => Promise<MemorySyncConflict | null>;
  resolveMemorySyncConflict: (
    request: {
      path: string;
      action: MemorySyncConflictAction;
    } & MemorySyncAccountRequest,
  ) => Promise<MemorySyncControlResult>;
  listMemorySyncHistory: (request: {
    before: number | null;
  }) => Promise<MemorySyncHistoryResult>;
  restoreMemorySyncRevision: (
    request: { revision: number } & MemorySyncAccountRequest,
  ) => Promise<MemorySyncControlResult>;
  deleteMemorySyncFromCloud: (
    request: { confirmed: true } & MemorySyncAccountRequest,
  ) => Promise<MemorySyncControlResult>;
  setMemorySyncProjectMemory: (
    request: {
      workspaceId: string;
      keepOnThisComputer: boolean;
    } & MemorySyncAccountRequest,
  ) => Promise<MemorySyncControlResult>;
  submitOrgMemoryFeedback: (
    request: OrgMemoryFeedbackRequest,
  ) => Promise<OrgMemoryFeedbackResponse>;
  getOrgMemoryFeedback: (
    request: OrgMemoryFeedbackQuery,
  ) => Promise<OrgMemoryFeedbackQueryResponse>;
  rateTurnFeedback: (
    request: TurnFeedbackRateRequestIpc,
  ) => Promise<TurnFeedbackRateResponse>;
  submitTurnFeedbackDetail: (
    request: TurnFeedbackDetailRequestIpc,
  ) => Promise<TurnFeedbackDetailResponse>;
  clearTurnFeedback: (
    request: TurnFeedbackClearRequest,
  ) => Promise<TurnFeedbackClearResponse>;
  listTurnFeedback: (
    request: TurnFeedbackListRequest,
  ) => Promise<TurnFeedbackListResponseIpc>;
  loadCanopyCloudAccount: () => Promise<CanopyCloudAccountPublicState>;
  onCanopyCloudAccountChanged: (callback: () => void) => () => void;
  getCanopyCloudBaseUrl: () => Promise<string | null>;
  openAuthenticatedCloudPage: {
    (path: string): Promise<boolean>;
    (
      request: AuthenticatedCloudPageRequest,
    ): Promise<AuthenticatedCloudPageResult>;
  };
  loadCanopyCloudAiCredits: (
    scope?: AiCreditsScopeRequest,
  ) => Promise<CanopyCloudAiCreditsState>;
  loadCanopyCloudEntitlements: (
    scope?: AiCreditsScopeRequest,
  ) => Promise<CanopyCloudEntitlementsState>;
  watchCanopyCloudModelLibrary?: (
    scope: AiCreditsScopeRequest | undefined,
    onChanged: (credentialsChanged?: boolean) => void,
  ) => () => void;
  loadCloudReleaseNotes: (
    version: string,
  ) => Promise<readonly ReleaseNotesEntry[] | null>;
  loadCloudDigestPreferences: () => Promise<CloudDigestPreferencesState>;
  saveCloudDigestPreferences: (
    preferences: CloudDigestPreferences,
  ) => Promise<CloudDigestPreferencesState>;
  loadCanopyCloudMobileActivation: (
    options?: MobileActivationLoadOptions,
  ) => Promise<MobileActivationState>;
  loadNativeAiCreditsAvailability: (
    scope?: AiCreditsScopeRequest,
  ) => Promise<NativeAiCreditsAvailability>;
  refreshCanopyCloudEnforcedSettings: () => Promise<CanopyCloudAccountPublicState>;
  onCanopyCloudSessionStatus: (cb: () => void) => () => void;
  loadCanopyCloudApiKey: () => Promise<string>;
  recheckSecureStorage: (
    request: SecureStorageRecheckRequest,
  ) => Promise<SecureStorageRecheckResult>;
  saveCanopyCloudApiKey: (request: { apiKey: string }) => Promise<{
    status: CanopyServerStatus;
    account: CanopyCloudAccountPublicState;
  }>;
  clearCanopyCloudApiKey: () => Promise<CanopyCloudAccountPublicState>;
  startCanopyCloudOAuthLogin: () => Promise<{
    status: CanopyServerStatus;
    account: CanopyCloudAccountPublicState;
    guestDataMerged?: boolean;
  }>;
  getCanopyCloudSignInMethods: () => Promise<CanopyCloudSignInMethods>;
  canopyCloudSignInStep: (
    request: CanopyCloudSignInRequest,
  ) => Promise<CanopyCloudSignInResult>;
  startCanopyGuestSession: (
    consent?: CanopyGuestConsent,
  ) => Promise<CanopyCloudAccountPublicState>;
  cancelCanopyCloudOAuthLogin: () => Promise<void>;
  disconnectCanopyCloudAccount: () => Promise<CanopyCloudAccountPublicState>;
  resetUnreadableCanopyCloudAccount: () => Promise<ResetUnreadableCanopyCloudAccountResult>;
  cli: CliApi;
  detectApps: () => Promise<DetectedApp[]>;
  refreshDetectedApps: () => Promise<DetectedApp[]>;
  openInApp: (request: OpenInAppRequest) => Promise<void>;
  getPathForFile: (file: File) => string;
  getPathsForFiles: (files: ReadonlyArray<File>) => Promise<string[]>;
  getWorktreePath: (request: GetWorktreePathRequest) => Promise<string>;
  listWorktreeRepoEntries: (
    request: ListWorktreeRepoEntriesRequest,
  ) => Promise<WorktreeRepoEntryData[]>;
  showInFinder: (request: ShowInFinderRequest) => Promise<void>;
  openExternalFile: (request: OpenExternalFileRequest) => Promise<void>;
  openChatLinkInDefaultApp: (
    request: ChatLinkDefaultAppRequest,
  ) => Promise<ChatLinkDefaultAppResult>;
  readFilePreview: {
    (
      request: WorkflowAttachmentPreviewRequest,
    ): Promise<WorkflowAttachmentPreviewResponse>;
    (request: FilePreviewRequest): Promise<FilePreviewResponse>;
  };
  readFileDocumentBytes: (
    request: FileDocumentBytesRequest,
  ) => Promise<FileDocumentBytesResponse>;
  readFileContent: (
    request: FileContentRequest,
  ) => Promise<FileContentResponse>;
  saveFileContent: (
    request: SaveFileContentRequest,
  ) => Promise<SaveFileContentResponse>;
  activity: ActivityPanelApi;
  chat: ChatApi;
  approvals: ApprovalsApi;
  cursorApprovalCheck?: CursorApprovalCheckApi;
  cursorConnection?: CursorConnectionApi;
  copilotConnection?: CopilotConnectionApi;
  opencodeConnection?: OpenCodeConnectionApi;
  antigravityRuntime?: AntigravityRuntimeApi;
  accountProxy?: AccountProxyApi;
  chatProject: ChatProjectApi;
  standaloneChat: StandaloneChatApi;
  archivedContainers: ArchivedContainersApi;
  chatSearch: ChatSearchApi;
  github: GitHubApi;
  update: UpdateApi;
  telemetrySync: TelemetrySyncApi;
  observability: ObservabilityApi;
  voice: VoiceApi;
  voiceCall?: VoiceCallApi;
  globalFocusShortcut: GlobalFocusShortcutApi;
  appWindow: AppWindowApi;
  launchAtLogin: LaunchAtLoginApi;
  backgroundService: BackgroundServiceApi;
  w5Recovery: W5RecoveryApi;
  sharedArtifacts: SharedArtifactsApi;
  liveShare: LiveShareApi;
  codexSpeed: CodexSpeedApi;
  terminal: TerminalApi;
  terminalWindow: TerminalWindowApi;
  runs: RunsApi;
  panelLayout: PanelLayoutApi;
  remoteControl: RemoteControlApi;
  pairedComputers?: PairedComputersApi;
  workspaceItems: WorkspaceItemsApi;
  managedDelegation: ManagedDelegationApi;
  nativeSubagents: NativeSubagentsApi;
  foreignActivity: {
    get: () => Promise<ForeignActivityProjection>;
    onChanged: (
      listener: (projection: ForeignActivityProjection) => void,
    ) => () => void;
  };
  workspaceContext: WorkspaceContextApi;
  referencePreview: ReferencePreviewApi;
  orgProjects: OrgProjectsApi;
  cloudProjects: CloudProjectsApi;
  cloudChats: CloudChatsApi;
  cloudCopy: CloudCopyApi;
  cloudReachBack: CloudReachBackApi;
  personalOrganizationUpgrade: PersonalOrganizationUpgradeApi;
  accountOrganizationSettings: AccountOrganizationSettingsApi;
  recommendedConnectors?: RecommendedConnectorsApi;
  organizationSuggestedBots?: OrganizationSuggestedBotsApi;
  ledger: LedgerApi;
  cost: CostApi;
  workEntryAutoDelete: {
    list: () => Promise<WorkEntryAutoDeleteWorkspaceSnapshot[]>;
    disarm: (request: WorkEntryAutoDeleteDisarmRequest) => Promise<boolean>;
    resolveBranch: (
      request: WorkEntryAutoDeleteResolveBranchRequest,
    ) => Promise<void>;
    onChanged: (
      listener: (snapshot: WorkEntryAutoDeleteWorkspaceSnapshot) => void,
    ) => () => void;
  };
  workEntries: WorkEntriesApi;
  sidebarItemGroups: {
    list: (scope: SidebarItemGroupScope) => Promise<SidebarItemGroup[]>;
    onChanged: (listener: (scope: SidebarItemGroupScope) => void) => () => void;
  };
  browser: BrowserApi;
  overlayLayer: OverlayLayerApi;
  claudeTerminal: ClaudeTerminalApi;
  authTerminal: AuthTerminalApi;
  codexLogin: CodexLoginApi;
  appAdvisor: AppAdvisorApi;
  pipelineEditor: PipelineEditorApi;
  featureFlags: FeatureFlagsApi;
  experiments: LabsExperimentsApi;
  botProposals: BotProposalsApi;
  botApprovals: BotApprovalsApi;
  botWork: BotWorkApi;
  botDecisions: BotDecisionsApi;
  botSignIns: BotSignInsApi;
  bots: BotsApi;
  organizationCapabilities: OrganizationCapabilitiesApi;
  automations: AutomationsApi;
  spaceNotifications: SpaceNotificationsApi;
  externalProjects: ExternalProjectsApi;
  scriptActions: ScriptActionsClient & {
    onChanged(listener: (context: ScriptActionsContext) => void): () => void;
    onFound(listener: (receipt: ScriptActionsAddReceipt) => void): () => void;
  };
  workers: WorkersApi;
  codeReview: CodeReviewApi;
  fileAnnotations: FileAnnotationsApi;
  listUsageLimitedIdleChats: (
    req: ListUsageLimitedIdleChatsRequest,
  ) => Promise<ListUsageLimitedIdleChatsResponse>;
  resumeUsageLimitedChats: (
    req: ResumeUsageLimitedChatsRequest,
  ) => Promise<ResumeUsageLimitedChatsResponse>;
  listUsageLimitedIdleSessions: (
    req: ListUsageLimitedIdleSessionsRequest,
  ) => Promise<ListUsageLimitedIdleSessionsResponse>;
  getResumeQueue: () => Promise<ResumeQueueSnapshot>;
  enqueueResumeQueue: (
    req: ResumeUsageLimitedSessionsRequest,
  ) => Promise<ResumeQueueSnapshot>;
  controlResumeQueue: (
    action: ResumeQueueControl,
  ) => Promise<ResumeQueueSnapshot>;
  onResumeQueueChanged: (
    listener: (snapshot: ResumeQueueSnapshot) => void,
  ) => () => void;
  resumeUsageLimitedSessions: (
    req: ResumeUsageLimitedSessionsRequest,
  ) => Promise<ResumeUsageLimitedSessionsResponse>;
}

export interface DesktopSessionSnapshotArgs {
  includeChatSummaries?: boolean;
  workspaceLocalId?: string;
  worktreeLocalId?: string;
  standaloneChatLocalId?: string;
  noticesOnly?: boolean;
  compactChats?: boolean;
}

export interface OrganizationCapabilitiesApi {
  getLayer(
    projectId: string,
    worktreeId: string,
  ): Promise<OrganizationLayerView | null>;
  onLayerChanged(cb: (workspaceId: string) => void): () => void;
}

export interface LabsExperimentsApi {
  getSnapshot(): Promise<LabsExperimentsSnapshot>;
  setChoice(
    request: LabsExperimentChoiceRequest,
  ): Promise<LabsExperimentsSnapshot>;
  onSnapshotChanged(
    cb: (snapshot: LabsExperimentsSnapshot) => void,
  ): () => void;
}

export interface FeatureFlagsApi {
  getSnapshot: () => Promise<FeatureFlagSnapshot>;
  refreshContext: () => Promise<FeatureFlagSnapshot>;
  onSnapshotChanged: (
    cb: (snapshot: FeatureFlagSnapshot) => void,
  ) => () => void;
}

export interface VoiceStartRequest {
  sessionId: string;
}

export interface VoiceStartResponse {
  sessionId: string;
}

export interface VoicePushAudioRequest {
  sessionId: string;
  pcm: ArrayBuffer;
}

export interface VoiceStopRequest {
  sessionId: string;
}

export interface VoiceCancelRequest {
  sessionId: string;
}

export interface VoiceOpenSettingsRequest {
  url: string;
}

export interface VoiceIsSupportedResponse {
  supported: boolean;
  reason?: string;
  code?: 'model-missing';
}

export type VoiceMicrophoneAccess =
  | 'granted'
  | 'denied'
  | 'not-determined'
  | 'restricted'
  | 'unknown'
  | 'unavailable';

export interface VoiceSystemAccessResponse {
  microphone: VoiceMicrophoneAccess;
}

export type VoiceEventPayload =
  | { type: 'interim'; sessionId: string; text: string }
  | { type: 'final'; sessionId: string; text: string }
  | { type: 'stopped'; sessionId: string }
  | { type: 'error'; sessionId: string; message: string };

export interface VoiceCallApi {
  capabilities(): Promise<VoiceCallCapabilities>;
  start(target: VoiceChatTarget | null): Promise<VoiceLocalStartResult>;
  retarget(callId: string, target: VoiceChatTarget): Promise<void>;
  reportHomeSend(callId: string, outcome: VoiceHomeSendOutcome): Promise<void>;
  stop(callId: string): Promise<void>;
  control(
    callId: string,
    action: 'mute' | 'unmute' | 'stop-speaking',
  ): Promise<void>;
  answerHandoff(
    callId: string,
    handoffId: string,
    send: boolean,
  ): Promise<void>;
  onEvent(callback: (event: VoiceCallEvent) => void): () => void;
  onMediaCommand(callback: (command: VoiceMediaCommand) => void): () => void;
  reportMedia(event: VoiceMediaEvent): void;
}

export interface VoiceApi {
  isSupported: () => Promise<VoiceIsSupportedResponse>;
  recheckSupported: () => Promise<VoiceIsSupportedResponse>;
  getMicrophoneAccess: () => Promise<VoiceMicrophoneAccess>;
  requestSystemAccess: () => Promise<VoiceSystemAccessResponse>;
  start: (request: VoiceStartRequest) => Promise<VoiceStartResponse>;
  pushAudio: (request: VoicePushAudioRequest) => Promise<void>;
  stop: (request: VoiceStopRequest) => Promise<void>;
  cancel: (request: VoiceCancelRequest) => Promise<void>;
  onEvent: (cb: (event: VoiceEventPayload) => void) => () => void;
  openSettings: (request: VoiceOpenSettingsRequest) => Promise<void>;
  speechModel: {
    status: () => Promise<DictationModelStatus>;
    install: () => Promise<DictationModelStatus>;
    cancel: () => Promise<DictationModelStatus>;
    remove: () => Promise<DictationModelStatus>;
  };
  voiceModel: {
    status: () => Promise<VoiceModelStatus>;
    install: () => Promise<VoiceModelStatus>;
    cancel: () => Promise<VoiceModelStatus>;
    remove: () => Promise<VoiceModelStatus>;
  };
  readAloud: {
    start: (request: {
      readonly sessionId: string;
      readonly sentences: readonly string[];
      readonly chat?: VoiceChatTarget;
    }) => Promise<void>;
    stop: (sessionId: string) => Promise<void>;
    played: (sessionId: string) => Promise<void>;
    onEvent: (cb: (event: ReadAloudEvent) => void) => () => void;
  };
}

export interface ChatProjectApi {
  rollbackUnstartedSend(req: CoworkUnstartedSend): Promise<void>;
  checkFolder(req: { projectId: string }): Promise<CoworkFolderStatus>;
  revealFolderLocation(req: { projectId: string }): Promise<void>;
  list(): Promise<ChatProjectListResponse>;
  ensureOrgDefaultCoworkWorkspace(organizationId: string): Promise<void>;
  getOrgDefaultCoworkEligibility(
    organizationId: string,
  ): Promise<'eligible' | 'ineligible'>;
  listBlueprints(): Promise<DesktopBlueprintCatalogResponse>;
  refreshBlueprints(): Promise<DesktopBlueprintCatalogResponse>;
  listSharedTemplates(
    request?: ListWorkspaceTemplateSharesRequest,
  ): Promise<ListWorkspaceTemplateSharesResponse>;
  createOrgCowork(
    req: CreateOrgCoworkProjectRequest,
  ): Promise<CreateOrgCoworkProjectResult>;
  create(req: CreateChatProjectRequest): Promise<CreateChatProjectResponse>;
  createFromTemplate(
    req: CreateChatProjectFromTemplateRequest,
  ): Promise<CreateChatProjectFromTemplateResponse>;
  buildTemplate(
    req: ChatProjectTemplateDocumentRequest,
  ): Promise<ChatProjectTemplateDocumentResult>;
  getTemplateShare(
    req: ChatProjectTemplateShareRequest,
  ): Promise<ChatProjectTemplateShareInfo | null>;
  publishTemplateShare(
    req: ChatProjectTemplateShareRequest,
  ): Promise<ShareOperationResult<ChatProjectTemplateShareInfo>>;
  analyzeTemplateCapabilityPackage(
    req: ChatProjectTemplatePackageAnalyzeRequest,
  ): Promise<PipelinePackageAnalysisSummary>;
  cancelTemplateCapabilityPackageAnalysis(analysisId: string): Promise<void>;
  commitTemplateCapabilityPackage(
    req: ChatProjectTemplatePackageCommitRequest,
  ): Promise<
    ShareOperationResult<{
      capabilityPackage: PipelinePackageRef;
      committedPackageUploadId: string;
    }>
  >;
  inspectTemplateCapabilityPackages(
    req: ChatProjectTemplatePackageReadinessRequest,
  ): Promise<PipelinePackageReadiness>;
  revokeTemplateShare(
    req: ChatProjectTemplateShareRevokeRequest,
  ): Promise<void>;
  update(req: UpdateChatProjectRequest): Promise<void>;
  delete(req: DeleteChatProjectRequest): Promise<void>;
  loadClaudeMd(
    req: ChatProjectClaudeMdRequest,
  ): Promise<ChatProjectClaudeMdResponse>;
  saveClaudeMd(
    req: SaveChatProjectClaudeMdRequest,
  ): Promise<SaveChatProjectClaudeMdResult>;
}

export const NAVIGATION_PAGE_MAP: { readonly [Page in NavigationPage]: Page } =
  {
    main: 'main',
    home: 'home',
    chat: 'chat',
    'cloud-chat': 'cloud-chat',
    pipelines: 'pipelines',
    workflows: 'workflows',
    'workflows-schedule': 'workflows-schedule',
    'workflows-library': 'workflows-library',
    automations: 'automations',
    watchers: 'watchers',
    plugins: 'plugins',
    audit: 'audit',
    statistics: 'statistics',
    usage: 'usage',
    environments: 'environments',
    workers: 'workers',
    'shared-artifacts': 'shared-artifacts',
    bots: 'bots',
    decisions: 'decisions',
    feed: 'feed',
    'hosted-page': 'hosted-page',
    'header-states': 'header-states',
    'worktree-states': 'worktree-states',
    'activity-states': 'activity-states',
    'message-bubble-states': 'message-bubble-states',
    'change-review': 'change-review',
    'notice-states': 'notice-states',
    'mcp-account-connections': 'mcp-account-connections',
  };

export type SettingsSection =
  | 'memory'
  | 'canopy'
  | 'performance'
  | 'shortcuts'
  | 'display'
  | 'notifications'
  | 'account'
  | 'privacy'
  | 'remote-access'
  | 'chat'
  | 'instructions'
  | 'harnesses'
  | 'plugins'
  | 'app-advisor'
  | 'terminal'
  | 'browser'
  | 'files'
  | 'plan-detection'
  | 'dictation'
  | 'voice'
  | 'codex'
  | 'claude'
  | 'ollama'
  | 'account-proxy'
  | 'git'
  | 'linear'
  | 'jira'
  | 'applications'
  | 'mcp'
  | 'approvals'
  | 'code-graph'
  | 'experiments'
  | 'environment'
  | 'feedback'
  | 'legal';

export type LegacySettingsSection = 'pipeline-advisor';

export type AppAdvisorJson = AgentJson;

type PanelAddTabAction = {
  type: 'panel.add_tab';
  groupId?: string;
} & (
  | {
      kind: Exclude<
        PanelKind,
        | 'chat'
        | 'file-diff'
        | 'activity-card'
        | 'usage'
        | 'automations'
        | 'pipeline-execution'
        | 'subagent-chat'
        | 'plan'
        | 'plan-diagram'
        | 'chat-visuals'
        | 'session-breakdown'
        | 'mod-pane'
        | 'bot-work'
      >;
    }
  | { kind: 'bot-work'; groupId?: never }
  | { kind: 'chat'; chatTabId: string }
  | { kind: 'mod-pane'; chatId: string; paneId: string }
  | { kind: 'session-breakdown'; chatId: string }
  | {
      kind: 'chat-visuals';
      chatTabId: string;
    }
  | {
      kind: 'plan' | 'plan-diagram';
      planId: string;
    }
  | {
      kind: 'file-diff';
      fileTabId?: string;
      filePath?: string;
    }
  | { kind: 'activity-card'; sectionId: string }
  | { kind: 'usage'; variant: UsagePanelVariant }
  | { kind: 'automations'; variant: AutomationsPanelVariant }
);

export type AppAdvisorBrowserAction = AgentBrowserAction;

export type AppAdvisorAction =
  | ScriptPreferencesAction
  | ProjectDiscoveryAction
  | ProjectReadAction
  | BotAction
  | BotsProposeAction
  | BotMonitorAction
  | BotDecisionAction
  | ChatSendAction
  | ProjectMessageControlAction
  | ChatCreationAction
  | AppAdvisorCodeGraphAction
  | { type: 'sidebar.item_groups.list'; scope: SidebarItemGroupScope }
  | {
      type: 'sidebar.item_groups.list_items';
      scope: SidebarItemGroupScope;
      groupId: string;
    }
  | ({
      type: 'sidebar.item_groups.set_item';
      scope: SidebarItemGroupScope;
      itemId: string;
    } & (
      | { groupId: string | null; newGroup?: never }
      | {
          newGroup: {
            name?: string;
            color?: SidebarItemGroupColor;
            labelHidden?: boolean;
          };
          groupId?: never;
        }
    ))
  | ({ type: 'sidebar.item_groups.create' } & SidebarItemGroupCreateRequest)
  | ({ type: 'sidebar.item_groups.update' } & SidebarItemGroupUpdateRequest)
  | ({
      type: 'sidebar.item_groups.move_item';
    } & SidebarItemGroupMoveItemRequest)
  | ({ type: 'sidebar.item_groups.move_group' } & SidebarItemGroupMoveRequest)
  | {
      type: 'sidebar.item_groups.ungroup';
      scope: SidebarItemGroupScope;
      groupId: string;
    }
  | {
      type: 'sharing.open_dialog';
      target:
        | ShareTarget
        | { kind: 'skill'; name: string; sourceId?: string }
        | SharingArtifactAgentTarget
        | SharingArtifactResolvedTarget
        | SharingBotShareTarget;
    }
  | {
      type: 'navigation.go_to_page';
      page: NavigationPage;
      tab?: 'scheduled' | 'watchers' | 'shared';
      decisionId?: string;
    }
  | {
      type: 'navigation.open_chat_turn';
      projectId: string;
      worktreeId?: string;
      chatId: string;
      userMessageId?: string;
    }
  | { type: 'navigation.go_back' }
  | { type: 'navigation.go_forward' }
  | { type: 'navigation.open_settings'; section?: SettingsSection }
  | {
      type: 'navigation.open_workspace_settings';
      workspaceId: string;
      tab?:
        | 'details'
        | 'repositories'
        | 'scripts'
        | 'hooks'
        | 'environment'
        | 'code-graph';
    }
  | { type: 'navigation.open_code_graph'; workspaceId: string }
  | { type: 'navigation.open_customize_sidebar' }
  | { type: 'navigation.close_settings' }
  | { type: 'navigation.open_import_projects' }
  | EditorSetupAction
  | CloudChatAction
  | { type: 'navigation.open_command_palette'; query?: string }
  | { type: 'navigation.open_file_search'; query?: string }
  | {
      type: 'file-tree.set_search';
      projectId: string;
      worktreeId: string;
      query: string;
    }
  | {
      type: 'file-tree.create_file';
      projectId: string;
      worktreeId: string;
      target: FileTreeItemReference;
    }
  | {
      type: 'file-tree.create_directory';
      projectId: string;
      worktreeId: string;
      target: FileTreeItemReference;
    }
  | {
      type: 'file-tree.copy';
      projectId: string;
      worktreeId: string;
      source: FileTreeItemReference;
      target: FileTreeItemReference;
      conflict?: 'error' | 'increment';
    }
  | {
      type: 'file-tree.move';
      projectId: string;
      worktreeId: string;
      source: FileTreeItemReference;
      target: FileTreeItemReference;
    }
  | {
      type: 'file-tree.delete';
      projectId: string;
      worktreeId: string;
      target: FileTreeItemReference;
    }
  | { type: 'navigation.open_pr_picker' }
  | { type: 'usage.open_resume_modal'; provider?: 'claude' | 'codex' }
  | { type: 'usage.open_resume_queue' }
  | { type: 'usage.control_resume_queue'; action: ResumeQueueControl }
  | { type: 'preferences.get_global_plugin_selections' }
  | {
      type: 'preferences.set_global_plugin_selections';
      selections: ChatTabPluginSelections;
      expectedRevision: number;
    }
  | { type: 'chat.set_harness'; pickerId: string; harness: ModelHarness }
  | { type: 'ollama.install' }
  | {
      type: 'cursor.connection';
      operation:
        | 'connect'
        | 'disconnect'
        | 'cancel'
        | 'change-account'
        | 'sign-in';
    }
  | { type: 'cursor.approval_check'; operation: 'run' | 'stop' }
  | {
      type: 'opencode.connection';
      operation: 'status' | 'models' | 'connect' | 'cancel' | 'disconnect';
    }
  | { type: 'account_proxy.status'; refresh?: boolean }
  | {
      type: 'account_proxy.set_routing';
      claude?: boolean;
      codex?: boolean;
      keepChatOnOneAccount?: boolean;
    }
  | { type: 'settings.personalCatalog.set'; enabled: boolean }
  | { type: 'remote_control.get_state' }
  | { type: 'remote_control.open_computer'; deviceId: string | null }
  | { type: 'remote_control.set_allow_incoming'; enabled: boolean }
  | {
      type: 'settings.review_privacy_opt_in';
      feature: DataSharingOptInFeature;
      organizationId: string;
    }
  | { type: 'settings.set_local_memory_enabled'; enabled: boolean }
  | { type: 'settings.set_ledger_agent_recording_enabled'; enabled: boolean }
  | { type: 'settings.set_skill_suggestions_enabled'; enabled: boolean }
  | { type: 'settings.get_local_memory_model' }
  | {
      type: 'settings.set_local_memory_model';
      model: ChatModel;
      thinkingLevel?: ThinkingLevel;
    }
  | { type: 'settings.get_claude_max_turns' }
  | { type: 'settings.get_handoff_model' }
  | {
      type: 'settings.set_handoff_model';
      model: ChatModel;
      thinkingLevel?: ThinkingLevel;
    }
  | { type: 'settings.set_claude_max_turns'; maxTurns: number | null }
  | { type: 'settings.set_launch_at_login'; enabled: boolean }
  | {
      type: 'settings.set_managed_delegation_mode';
      mode: ManagedDelegationMode;
    }
  | {
      type: 'settings.set_managed_delegation_max_depth';
      maxDepth: number;
    }
  | { type: 'workspace_context.switch'; context: WorkspaceContext }
  | { type: 'memory.import_external'; workspaceId?: string }
  | { type: 'memory.consolidate_now'; workspaceId?: string }
  | {
      type: 'memory.rebuild';
      scope: 'user' | 'workspace';
      workspaceId?: string;
    }
  | {
      type: 'memory.list_snapshots';
      scope: 'user' | 'workspace';
      workspaceId?: string;
    }
  | {
      type: 'memory.restore_snapshot';
      scope: 'user' | 'workspace';
      workspaceId?: string;
      snapshotId: string;
    }
  | {
      type: 'settings.set_profile_role';
      role: ProfileRoleId;
      roleDetail?: string;
    }
  | { type: 'settings.open_memory_folder' }
  | { type: 'skills.open_manager' }
  | { type: 'skill_suggestions.list' }
  | { type: 'skill_suggestions.open' }
  | {
      type: 'skills.open_viewer';
      sourceId: string;
      skillName: string;
      filePath?: string;
    }
  | { type: 'skills.open_shared_viewer'; skillId: string }
  | {
      type: 'skills.list';
      query?: string;
      customOnly?: boolean;
      limit?: number;
    }
  | {
      type: 'skills.read';
      sourceId: string;
      skillName: string;
    }
  | {
      type: 'skills.read_file';
      sourceId: string;
      skillName: string;
      filePath: string;
    }
  | {
      type: 'skills.create_custom';
      name: string;
      description: string;
      body: string;
      extraMetadata?: Record<string, string>;
      files?: CustomSkillActionFile[];
    }
  | {
      type: 'skills.update_custom';
      originalName: string;
      name?: string;
      description?: string;
      body?: string;
      extraMetadata?: Record<string, string>;
      files?: CustomSkillActionFile[];
      removeFiles?: string[];
    }
  | {
      type: 'skills.delete_custom';
      name: string;
    }
  | {
      type: 'skills.list_shared';
      query?: string;
      limit?: number;
      cursor?: string;
      createdBy?: 'me' | 'anyone';
    }
  | { type: 'skills.read_shared'; skillId: string }
  | { type: 'skills.list_marketplace'; query?: string; limit?: number }
  | {
      type: 'skills.share_custom';
      name: string;
      shareScope: 'team' | 'organization';
      teamId?: string;
      organizationId?: string;
    }
  | {
      type: 'skills.import_shared';
      skillId: string;
    }
  | {
      type: 'skills.update_shared';
      skillId: string;
      name: string;
    }
  | {
      type: 'skills.delete_shared';
      skillId: string;
    }
  | { type: 'collections.open_manager' }
  | { type: 'plugins.open_marketplaces' }
  | { type: 'plugins.open_mcp_browse' }
  | {
      type:
        | 'mcp.account_connect'
        | 'mcp.account_reconnect'
        | 'mcp.account_disconnect'
        | 'mcp.account_promote'
        | 'mcp.account_edit';
      serverId: string;
    }
  | {
      type: 'plugins.open_management';
      section?: PluginsManagementSectionId;
    }
  | {
      type: 'plugins.open_entry_detail';
      entryId: string;
      intent?: 'view' | 'connect';
    }
  | {
      type: 'collections.list';
      query?: string;
      limit?: number;
    }
  | {
      type: 'collections.create';
      name: string;
      description?: string;
      skills?: Array<{ sourceId: string; skillName: string }>;
      plugins?: Array<{ marketplaceId: string; pluginName: string }>;
      mcpServers?: Array<{ serverId: string; configId: string }>;
    }
  | {
      type: 'collections.update';
      id: string;
      name?: string;
      description?: string;
      skills?: Array<{ sourceId: string; skillName: string }>;
      plugins?: Array<{ marketplaceId: string; pluginName: string }>;
      mcpServers?: Array<{ serverId: string; configId: string }>;
    }
  | { type: 'collections.delete'; id: string }
  | {
      type: 'collections.share';
      id: string;
      shareScope: 'team' | 'organization';
      teamId?: string;
      organizationId?: string;
    }
  | {
      type: 'collections.list_shared';
      query?: string;
      limit?: number;
      cursor?: string;
      createdBy?: 'me' | 'anyone';
    }
  | {
      type: 'collections.import_shared';
      collectionId: string;
    }
  | {
      type: 'collections.update_shared';
      collectionId: string;
      id: string;
    }
  | {
      type: 'collections.delete_shared';
      collectionId: string;
    }
  | { type: 'agents.open_editor'; agentId: string; source: 'local' | 'shared' }
  | {
      type: 'capabilities.open_entry';
      entry: UnifiedEntryRef;
    }
  | { type: 'agents.open_manager' }
  | {
      type: 'agents.list';
      query?: string;
      limit?: number;
    }
  | { type: 'agents.get'; id: string }
  | {
      type: 'agents.create';
      name: string;
      baseModel: ChatModel;
      instructions: string;
      modelIdSlug?: string;
      pluginSelections?: ChatTabPluginSelections;
    }
  | {
      type: 'agents.update';
      id: string;
      name?: string;
      baseModel?: ChatModel;
      instructions?: string;
      pluginSelections?: ChatTabPluginSelections;
    }
  | { type: 'agents.delete'; id: string }
  | {
      type: 'agents.list_shared';
      query?: string;
      limit?: number;
      cursor?: string;
      createdBy?: 'me' | 'anyone';
    }
  | {
      type: 'agents.import_shared';
      agentId: string;
    }
  | {
      type: 'agents.delete_shared';
      agentId: string;
    }
  | {
      type: 'agents.publish_public_share';
      agentId: string;
    }
  | {
      type: 'agents.revoke_public_share';
      agentId: string;
    }
  | {
      type: 'plugins.list_marketplaces';
      query?: string;
      limit?: number;
    }
  | {
      type: 'plugins.refresh_marketplace';
      marketplaceId: string;
    }
  | {
      type: 'plugins.remove_marketplace';
      marketplaceId: string;
      providers?: PluginProvider[];
    }
  | { type: 'workspace.open_add_dialog' }
  | { type: 'workspace.open_clone_progress' }
  | { type: 'workspace.create_multi_repo'; name: string }
  | { type: 'workspace.create_code_project'; name: string; folderPath?: string }
  | { type: 'workspace.add_repo'; workspaceId: string; repoPath: string }
  | { type: 'workspace.remove_repo'; workspaceId: string; repoId: string }
  | { type: 'workspace.add_org_project'; projectId: string }
  | { type: 'org_project.list' }
  | { type: 'org_project.setup_start'; projectId: string }
  | { type: 'org_project.setup_cancel'; projectId: string }
  | { type: 'org_project.create_cowork'; name: string }
  | { type: 'org_project.open_move_to_organization'; workspaceId: string }
  | { type: 'org_project.create_code'; name: string; folderPath?: string }
  | { type: 'workspace.list' }
  | ({ type: 'workspace.find_repository_owner' } & OrgRepositoryOwnerRequest)
  | { type: 'workspace.list_worktrees'; workspaceId: string }
  | {
      type: 'workspace.list_join_options';
      sourceWorkspaceId: string;
      sourceWorktreeId: string;
    }
  | {
      type: 'workspace.list_existing_worktree_join_options';
      sourceWorkspaceId: string;
      sourceWorktreeId: string;
    }
  | { type: 'worktree.select'; projectId: string; worktreeId: string }
  | {
      type: 'worktree.create';
      workspaceId: string;
      baseWorktreeId?: string;
      baseBranch?: string;
      select?: boolean;
      title?: string;
    }
  | {
      type: 'worktree.create_from_link';
      url: string;
      prompt?: string;
      startFrom?: string[];
      title?: string;
    }
  | {
      type: 'worktree.create_from';
      workspaceId: string;
      source: 'branch' | 'pr' | 'issue' | 'linear';
      provider?: string;
      reference: string;
      baseBranch?: string;
      select?: boolean;
      title?: string;
    }
  | {
      type: 'worktree.set_base_branch';
      projectId: string;
      worktreeId: string;
      repoId?: string;
      baseBranch: string;
    }
  | {
      type: 'worktree.set_notification_level';
      projectId: string;
      worktreeId: string;
      level: 'all' | 'attention' | 'mute';
    }
  | {
      type: 'worktree.resolve_branch_from_confirmation';
      confirmationId: string;
      projectId: string;
      worktreeId: string;
      choice: 'commit-first' | 'do-not-commit' | 'cancel';
    }
  | {
      type: 'github.resolve_base_branch_alignment';
      confirmationId: string;
      projectId: string;
      worktreeId: string;
      choice: 'confirm' | 'cancel';
    }
  | {
      type: 'worktree.add_workspace';
      sourceWorkspaceId: string;
      sourceWorktreeId: string;
      joinWorkspaceId?: string;
      joinWorkspaceIds?: string[];
      mode?: AdhocMultiRepoMode;
      select?: boolean;
    }
  | {
      type: 'worktree.add_existing_worktree';
      sourceWorkspaceId: string;
      sourceWorktreeId: string;
      joinWorkspaceId: string;
      joinWorktreeId: string;
      mode?: AdhocMultiRepoMode;
      select?: boolean;
    }
  | {
      type: 'worktree.split_temporary_workspace';
      workspaceId: string;
      worktreeId: string;
      selections?: Record<string, SplitTemporaryWorkspaceSelection>;
      rootAction: 'archive' | 'delete';
    }
  | {
      type: 'worktree.get_settings';
      projectId: string;
      worktreeId: string;
    }
  | {
      type: 'worktree.list_scripts';
      projectId: string;
      worktreeId: string;
    }
  | {
      type: 'worktree.run_script';
      projectId: string;
      worktreeId: string;
      scriptId: string;
      repo?: string;
      waitSeconds?: number;
    }
  | {
      type: 'worktree.update_settings';
      projectId: string;
      worktreeId: string;
      hidden?: boolean;
      pausedHookKeys?: string[];
      branchGroupingOverride?: 'group' | 'ungroup' | null;
    }
  | {
      type: 'hook.pause';
      projectId: string;
      worktreeId: string;
      hookKey?: string;
      all?: boolean;
    }
  | {
      type: 'hook.resume';
      projectId: string;
      worktreeId: string;
      hookKey?: string;
      all?: boolean;
    }
  | {
      type: 'worktree.list_git_actions';
      projectId: string;
      worktreeId: string;
    }
  | {
      type: 'worktree.run_git_action';
      projectId: string;
      worktreeId: string;
      action:
        | 'create-pr'
        | 'commit'
        | 'merge'
        | 'merge-pr'
        | 'commit-and-push'
        | 'pull-commit-and-push'
        | 'push'
        | 'pull';
      repoIds?: string[];
      ignoreUnresolvedCommentsWarning?: boolean;
    }
  | {
      type: 'worktree.cancel_git_action';
      projectId: string;
      worktreeId: string;
    }
  | {
      type: 'worktree.start_merge_conflict_resolution';
      projectId: string;
      worktreeId: string;
      repoId?: string;
      repoName?: string;
      branchName?: string;
    }
  | {
      type: 'worktree.start_pr_comment_triage';
      projectId: string;
      worktreeId: string;
      repoId?: string;
      repoName?: string;
      branchName?: string;
    }
  | {
      type: 'worktree.start_ci_check_fix';
      projectId: string;
      worktreeId: string;
      repoId?: string;
      repoName?: string;
      branchName?: string;
    }
  | {
      type: 'github.split_pr';
      projectId: string;
      worktreeId: string;
    }
  | {
      type: 'code_review.open';
      projectId: string;
      worktreeId: string;
    }
  | {
      type: 'runs.open_comments';
      projectId: string;
      worktreeId: string;
      chatId: string;
    }
  | {
      type: 'workspace.get_settings';
      workspaceId: string;
      worktreeId?: string;
      includeClaudeMd?: boolean;
    }
  | {
      type: 'workspace.get_start_page';
      workspaceId: string;
      worktreeId?: string;
    }
  | {
      type: 'workspace.set_start_page';
      workspaceId: string;
      startPage: ProjectStartPage | null;
    }
  | {
      type: 'workspace.read_readiness';
      workspaceId: string;
      worktreeId?: string;
    }
  | {
      type: 'workspace.start_readiness_fix';
      workspaceId: string;
      worktreeId?: string;
      issueCode: WorkspaceReadinessIssueCode;
      repoId?: string;
    }
  | {
      type: 'workspace.update_local_settings';
      workspaceId: string;
      archiveRetentionDays?: number | null;
      autoArchiveDays?: number | null;
      autoArchiveDeleteBranch?: boolean;
      defaultPluginSelections?: ChatTabPluginSelections;
      alwaysShow?: boolean;
      scripts?: ScriptOverrides;
      hooks?: HookOverrides;
      repoScripts?: Array<{ repoId: string; scripts: ScriptOverrides }>;
      repoHooks?: Array<{ repoId: string; hooks: HookOverrides }>;
    }
  | {
      type: 'workspace.apply_source_edits';
      workspaceId: string;
      worktreeId?: string;
      createWorktree?: boolean;
      claudeMd?: string;
      scripts?: ScriptOverrides;
      hooks?: HookOverrides;
      plugins?: ShareablePluginRef[];
      repoScriptChanges?: Array<{ repoId: string; scripts: ScriptOverrides }>;
      repoHookChanges?: Array<{ repoId: string; hooks: HookOverrides }>;
      repoAdds?: WorkspaceApplySourceRepoAdd[];
      repoRemovals?: string[];
    }
  | {
      type: 'workspace.promote_temporary';
      workspaceId: string;
      name: string;
    }
  | {
      type: 'chat.open_import_session_modal';
      workspaceId?: string;
    }
  | {
      type: 'worktree-chat.open_tab';
      projectId: string;
      worktreeId: string;
      chatId?: string;
      initialMessage?: string;
    }
  | {
      type: 'worktree-chat.list_tabs';
      projectId?: string;
      worktreeId?: string;
    }
  | {
      type: 'worktree-chat.list_background_processes';
      projectId: string;
      worktreeId: string;
      chatId?: string;
    }
  | {
      type: 'worktree-chat.stop_background_process';
      projectId: string;
      worktreeId: string;
      chatId: string;
      taskId: string;
    }
  | {
      type: 'delegation.stop';
      projectId: string;
      worktreeId: string;
      chatId: string;
      delegationId: string;
    }
  | ({ type: 'delegation.tree' } & ManagedDelegationTreeRequest)
  | ({ type: 'delegation.transcript' } & ManagedDelegationTranscriptPageRequest)
  | ({ type: 'delegation.roots' } & ManagedDelegationRootsRequest)
  | ({
      type: 'delegation.worktree_summary';
    } & ManagedDelegationWorktreeSummaryRequest)
  | {
      type: 'delegation.stop_all';
      projectId: string;
      worktreeId: string;
      chatId: string;
    }
  | {
      type: 'delegation.read_changes';
      projectId: string;
      worktreeId: string;
      delegationId: string;
      revision: string;
    }
  | {
      type: 'worktree-chat.retry_state_refresh';
      projectId: string;
      worktreeId: string;
    }
  | {
      type: 'worktree-chat.dismiss_state_notice';
      projectId: string;
      worktreeId: string;
    }
  | {
      type: 'worktree-chat.open_archives';
      projectId?: string;
      worktreeId?: string;
    }
  | {
      type: 'worktree-chat.switch_tab';
      projectId?: string;
      worktreeId?: string;
      tabId: string;
    }
  | {
      type: 'worktree-chat.run_chat_action';
      projectId?: string;
      worktreeId?: string;
      chatId?: string;
      action: 'hand_off' | 'fork' | 'branch';
    }
  | {
      type: 'worktree-chat.send_message';
      projectId: string;
      worktreeId: string;
      chatId: string;
      text: string;
      queueForSetup?: boolean;
      watchers?: AppAdvisorInlineWatcherSetup[];
    }
  | {
      type: 'worktree-chat.steer_queued_message';
      projectId: string;
      worktreeId: string;
      chatId: string;
      queuedMessageId: string;
    }
  | {
      type: 'worktree-chat.schedule_message';
      projectId: string;
      worktreeId: string;
      chatId: string;
      text: string;
      runAt: string;
      timezone?: 'local';
      name?: string;
      fileReferences?: FileReference[];
      attachmentPaths?: string[];
      attachmentPromptContexts?: ChatAttachmentPromptContext[];
      inputMode?: 'typed' | 'voice';
    }
  | {
      type: 'worktree-chat.get_last_user_message';
      projectId?: string;
      worktreeId?: string;
      chatId?: string;
    }
  | {
      type: 'worktree-chat.get_last_agent_response';
      projectId?: string;
      worktreeId?: string;
      chatId?: string;
    }
  | {
      type: 'worktree-chat.read_history';
      projectId?: string;
      worktreeId?: string;
      chatId?: string;
      query?: string;
      limit?: number;
    }
  | {
      type: 'worktree-chat.set_plan_mode';
      projectId?: string;
      worktreeId?: string;
      chatId?: string;
      enabled: boolean;
    }
  | {
      type: 'worktree-chat.set_interface_mode';
      projectId?: string;
      worktreeId?: string;
      chatId?: string;
      mode: ChatInterfaceMode;
    }
  | {
      type: 'worktree-chat.set_fast_mode';
      projectId?: string;
      worktreeId?: string;
      chatId?: string;
      enabled: boolean;
    }
  | {
      type: 'worktree-chat.set_speed';
      projectId?: string;
      worktreeId?: string;
      chatId?: string;
      speed: CodexSpeed;
    }
  | {
      type: 'home.set_execution_harness';
      executionHarness: 'claude' | 'codex';
    }
  | {
      type: 'worktree-chat.set_model';
      projectId?: string;
      worktreeId?: string;
      chatId?: string;
      model: ChatModel;
      executionHarness?: 'claude' | 'codex';
    }
  | {
      type: 'worktree-chat.set_thinking_level';
      projectId?: string;
      worktreeId?: string;
      chatId?: string;
      level: ThinkingLevel;
    }
  | {
      type: 'worktree-chat.list_plugins';
      projectId?: string;
      worktreeId?: string;
      chatId?: string;
      query?: string;
      kind?: 'collection' | 'skill' | 'plugin' | 'mcp';
      limit?: number;
    }
  | {
      type: 'worktree-chat.update_plugin_selection';
      projectId?: string;
      worktreeId?: string;
      chatId?: string;
      kind: 'collection' | 'skill' | 'plugin' | 'mcp';
      key: string;
      enabled: boolean;
    }
  | {
      type: 'worktree-chat.set_plugin_selections';
      projectId?: string;
      worktreeId?: string;
      chatId?: string;
      selections: ChatTabPluginSelections;
    }
  | {
      type: 'tracked-plan.list';
      projectId: string;
      worktreeId: string;
      query?: string;
      reviewStatus?: TrackedPlanReviewStatus;
      includeHidden?: boolean;
      limit?: number;
    }
  | {
      type: 'tracked-plan.import';
      projectId: string;
      worktreeId: string;
      filePath: string;
      repoId: string;
    }
  | {
      type: 'tracked-plan.get';
      projectId: string;
      worktreeId: string;
      planId: string;
      includeContent?: boolean;
      maxContentChars?: number;
    }
  | {
      type: 'tracked-plan.open_explore';
      projectId: string;
      worktreeId: string;
      planId: string;
    }
  | {
      type: 'tracked-plan.list_comment_threads';
      projectId: string;
      worktreeId: string;
      planId: string;
      status?: PlanCommentThreadStatus;
      anchorState?: PlanCommentAnchorState;
      staged?: boolean;
      query?: string;
      includeComments?: boolean;
      limit?: number;
    }
  | {
      type: 'tracked-plan.get_comment_thread';
      projectId: string;
      worktreeId: string;
      planId: string;
      threadId: string;
    }
  | { type: 'pipeline-assistant-chat.list_tabs' }
  | { type: 'pipeline-assistant-chat.create_tab'; initialMessage?: string }
  | { type: 'pipeline-assistant-chat.switch_tab'; tabId: string }
  | {
      type: 'pipeline-assistant-chat.get_last_user_message';
      chatId?: string;
    }
  | {
      type: 'pipeline-assistant-chat.get_last_agent_response';
      chatId?: string;
    }
  | {
      type: 'pipeline-assistant-chat.read_history';
      chatId?: string;
      query?: string;
      limit?: number;
    }
  | {
      type: 'pipeline-assistant-chat.send_message';
      chatId: string;
      text: string;
    }
  | {
      type: 'pipeline-assistant-chat.set_model';
      chatId?: string;
      model: ChatModel;
    }
  | {
      type: 'pipeline-assistant-chat.set_thinking_level';
      chatId?: string;
      level: ThinkingLevel;
    }
  | {
      type: 'pipeline-assistant-chat.list_plugins';
      chatId?: string;
      query?: string;
      kind?: 'collection' | 'skill' | 'plugin' | 'mcp';
      limit?: number;
    }
  | {
      type: 'pipeline-assistant-chat.update_plugin_selection';
      chatId?: string;
      kind: 'collection' | 'skill' | 'plugin' | 'mcp';
      key: string;
      enabled: boolean;
    }
  | {
      type: 'pipeline-assistant-chat.set_plugin_selections';
      chatId?: string;
      selections: ChatTabPluginSelections;
    }
  | {
      type: 'standalone-chat.list_projects';
      query?: string;
      includeDefault?: boolean;
      limit?: number;
    }
  | {
      type: 'standalone-chat.list_chats';
      projectId?: string;
      query?: string;
      includeArchived?: boolean;
      providerType?: AgentProviderType;
      limit?: number;
    }
  | { type: 'standalone-chat.switch_project'; projectId: string }
  | {
      type: 'standalone-chat.switch_chat';
      projectId?: string;
      chatId: string;
    }
  | {
      type: 'standalone-chat.create_chat';
      projectId: string;
    }
  | {
      type: 'advisor-chat.create_entry';
      title?: string;
      text: string;
    }
  | {
      type: 'advisor-chat.create_chat';
      workEntryId: string;
      text: string;
    }
  | {
      type: 'advisor-chat.send_message';
      workEntryId?: string;
      chatId: string;
      text: string;
    }
  | {
      type: 'standalone-chat.rename_work_entry';
      projectId: string;
      workEntryId: string;
      title: string | null;
    }
  | {
      type: 'standalone-chat.send_message';
      projectId: string;
      chatId: string;
      text: string;
      watchers?: AppAdvisorInlineWatcherSetup[];
    }
  | {
      type: 'standalone-chat.get_last_user_message';
      projectId: string;
      chatId: string;
    }
  | {
      type: 'standalone-chat.get_last_agent_response';
      projectId: string;
      chatId: string;
    }
  | {
      type: 'standalone-chat.read_history';
      projectId: string;
      chatId: string;
      query?: string;
      limit?: number;
    }
  | {
      type: 'standalone-chat.set_model';
      projectId: string;
      chatId: string;
      model: ChatModel;
    }
  | {
      type: 'standalone-chat.set_thinking_level';
      projectId: string;
      chatId: string;
      level: ThinkingLevel;
    }
  | {
      type: 'standalone-chat.list_plugins';
      projectId?: string;
      chatId?: string;
      query?: string;
      kind?: 'collection' | 'skill' | 'plugin' | 'mcp';
      limit?: number;
    }
  | {
      type: 'standalone-chat.update_plugin_selection';
      projectId: string;
      chatId: string;
      kind: 'collection' | 'skill' | 'plugin' | 'mcp';
      key: string;
      enabled: boolean;
    }
  | {
      type: 'standalone-chat.set_plugin_selections';
      projectId: string;
      chatId: string;
      selections: ChatTabPluginSelections;
    }
  | {
      type: 'standalone-chat.list_prompts';
      projectId: string;
      query?: string;
      limit?: number;
    }
  | { type: 'standalone-chat.get_prompt'; projectId: string; promptId: string }
  | {
      type: 'standalone-chat.list_notes';
      projectId: string;
      query?: string;
      limit?: number;
    }
  | { type: 'standalone-chat.get_note'; projectId: string; noteId: string }
  | {
      type: 'standalone-chat.list_attachments';
      projectId: string;
      query?: string;
      limit?: number;
    }
  | {
      type: 'standalone-chat.get_attachment';
      projectId: string;
      attachmentId: string;
      includeContent?: boolean;
    }
  | {
      type: 'standalone-chat.get_settings';
      projectId: string;
      includeClaudeMd?: boolean;
    }
  | {
      type: 'archived.list';
      workspaceId: string;
      limit?: number;
      cursor?: string;
      locked?: boolean;
      olderThanDays?: number;
    }
  | {
      type: 'archived.open_overview';
      workspaceId: string;
    }
  | {
      type: 'archived.open_empty_trash';
      workspaceId: string;
    }
  | {
      type: 'archived.open';
      workspaceId: string;
      containerId: string;
      tab?: ArchivedContainerViewerTab;
      chatId?: string;
      planId?: string;
    }
  | {
      type: 'archived.read_chat';
      workspaceId: string;
      containerId: string;
      chatId: string;
      limit?: number;
    }
  | {
      type: 'archived.restore';
      workspaceId: string;
      containerId: string;
    }
  | {
      type: 'archived.set_locked';
      workspaceId: string;
      containerId?: string;
      containerIds?: string[];
      olderThanDays?: number;
      locked: boolean;
    }
  | {
      type: 'standalone-chat.update_settings';
      projectId: string;
      name?: string;
      description?: string;
      color?: string;
      defaultModel?: string;
      defaultPresetId?: string;
      defaultPluginSelections?: ChatTabPluginSelections;
      presets?: StandaloneProjectPreset[];
      archiveRetentionDays?: number | null;
      autoArchiveDays?: number | null;
      alwaysShow?: boolean;
      claudeMd?: string;
    }
  | {
      type: 'app_advisor.update_settings';
      archiveRetentionDays?: number | null;
      autoArchiveDays?: number | null;
    }
  | {
      type: 'environment.update_workspace_assignment';
      workspaceId: string;
      runtimes: Partial<Record<EnvironmentRuntime, string | null>>;
    }
  | {
      type: 'pipeline.open_editor';
      pipelineId?: string;
      cwd?: string;
      filePath?: string;
      projectId?: string;
      worktreeId?: string;
      repoId?: string;
      sharedRemoteId?: string;
      section?: WorkflowEditSection;
    }
  | { type: 'pipeline.open_curated_preview'; key: string }
  | {
      type: 'pipeline.create';
      rawYaml?: string;
      yamlFilePath?: string;
      name?: string;
      description?: string;
      icon?: string;
    }
  | { type: 'pipeline.save' }
  | {
      type: 'pipeline.update';
      pipelineId: string;
      rawYaml?: string;
      yamlFilePath?: string;
      name?: string;
      description?: string;
      icon?: string;
    }
  | { type: 'pipeline.delete'; pipelineId: string }
  | {
      type: 'pipeline.duplicate';
      pipelineId: string;
      projectId?: string;
      worktreeId?: string;
    }
  | {
      type: 'pipeline.share';
      pipelineId: string;
      shareScope: 'team' | 'organization';
      teamId?: string;
      organizationId?: string;
      deleteLocal?: boolean;
      projectId?: string;
      worktreeId?: string;
    }
  | {
      type: 'pipeline.update_shared';
      pipelineId?: string;
      remoteId?: string;
      rawYaml?: string;
      name?: string;
      description?: string;
      icon?: string;
    }
  | {
      type: 'pipeline.delete_shared';
      pipelineId?: string;
      remoteId?: string;
    }
  | {
      type: 'pipeline.set_enabled';
      pipelineId: string;
      enabled: boolean;
      projectId?: string;
      worktreeId?: string;
    }
  | {
      type: 'pipeline.list';
      targetBotId?: string;
      createdBy?: 'me' | 'person' | 'any_agent';
      projectId?: string;
      worktreeId?: string;
      query?: string;
      runModes?: Array<'dispatch' | 'plan_ready' | 'task_ready'>;
      includeDisabled?: boolean;
      limit?: number;
    }
  | {
      type: 'pipeline.get';
      pipelineId: string;
      projectId?: string;
      worktreeId?: string;
      includeYaml?: boolean;
    }
  | {
      type: 'pipeline.open_run';
      executionId: string;
      jobId?: string;
      projectId?: string;
      worktreeId?: string;
    }
  | { type: 'pipeline.debug_run'; executionId: string }
  | {
      type: 'pipeline.execution_list_for_worktree';
      projectId: string;
      worktreeId: string;
      query?: string;
      pipelineId?: string;
      status?:
        | 'pending'
        | 'running'
        | 'paused'
        | 'success'
        | 'failure'
        | 'cancelled';
      limit?: number;
    }
  | {
      type: 'pipeline.execution_list';
      projectId?: string;
      worktreeId?: string;
      query?: string;
      pipelineId?: string;
      status?:
        | 'pending'
        | 'running'
        | 'paused'
        | 'success'
        | 'failure'
        | 'cancelled';
      limit?: number;
      runOn?: 'local' | 'cloud';
    }
  | {
      type: 'pipeline.execution_get';
      executionId: string;
      includeReport?: boolean;
      includePlan?: boolean;
      maxChars?: number;
    }
  | { type: 'pipeline.execution_cancel'; executionId: string }
  | {
      type: 'pipeline.execution_retry_matrix_job';
      executionId: string;
      jobId: string;
      mode: 'all' | 'failed' | 'variants' | 'expansion';
      variantJobIds?: string[];
    }
  | {
      type: 'pipeline.execution_cancel_matrix_variant';
      executionId: string;
      jobId: string;
      variantJobId: string;
    }
  | {
      type: 'pipeline.execution_resume';
      executionId: string;
      statusReasonIds?: string[];
      pauseResponses?: Array<{
        checkpointId: string;
        jobId: string;
        stepId: string;
        answers?: Record<string, string | number | boolean>;
      }>;
    }
  | { type: 'pipeline.execution_retry'; executionId: string }
  | { type: 'pipeline.execution_start_over'; executionId: string }
  | {
      type: 'pipeline.execution_read_report';
      executionId: string;
      kind?: 'text' | 'json';
      maxChars?: number;
    }
  | {
      type: 'pipeline.execution_read_plan';
      executionId: string;
      maxChars?: number;
    }
  | {
      type: 'pipeline.execution_send_report_to_chat';
      executionId: string;
      chatId?: string;
      prompt?: string;
    }
  | {
      type: 'pipeline.execution_send_plan_to_chat';
      executionId: string;
      chatId?: string;
      prompt?: string;
    }
  | {
      type: 'pipeline.execution_chain';
      executionId: string;
      pipelineId: string;
      inputs?: Record<string, string>;
      repoId?: string;
    }
  | AppAdvisorBrowserAction
  | {
      type: 'file.open';
      projectId: string;
      worktreeId: string;
      path: string;
      repoId?: string;
    }
  | { type: 'file.send_selection_to_chat' }
  | { type: 'file.save_active' }
  | { type: 'file.preview_search_open' }
  | { type: 'file.preview_search_close' }
  | { type: 'terminal.open'; projectId: string; worktreeId: string }
  | { type: 'terminal.close'; sessionId?: string }
  | {
      type: 'panel.split';
      groupId?: string;
      direction: PanelSplitDirection;
    }
  | { type: 'panel.set_layout_mode'; mode: WorkspaceLayoutMode }
  | { type: 'panel.focus'; groupId: string }
  | { type: 'panel.close'; groupId?: string }
  | { type: 'panel.maximize'; groupId?: string; maximized: boolean }
  | { type: 'panel.reset_layout' }
  | PanelAddTabAction
  | {
      type: 'ledger.open';
      projectId?: string;
      worktreeId?: string;
      entryId?: string;
    }
  | {
      type: 'ledger.search';
      projectId?: string;
      worktreeId?: string;
      query?: string;
      types?: Array<'TASK' | 'ACTION' | 'DECISION' | 'OBSERVATION' | 'SUMMARY'>;
      statuses?: Array<
        | 'TODO'
        | 'IN_PROGRESS'
        | 'COMPLETED'
        | 'FAILED'
        | 'BLOCKED'
        | 'NEEDS_REVIEW'
        | 'INFO'
      >;
      limit?: number;
    }
  | {
      type: 'ledger.add_entry';
      projectId?: string;
      worktreeId?: string;
      entryType: 'TASK' | 'ACTION' | 'DECISION' | 'OBSERVATION';
      title: string;
      content: string;
      highlights?: string[];
      status?:
        | 'TODO'
        | 'IN_PROGRESS'
        | 'COMPLETED'
        | 'FAILED'
        | 'BLOCKED'
        | 'NEEDS_REVIEW'
        | 'INFO';
      supersedesEntryId?: string;
    }
  | {
      type: 'panel.move';
      panelId: string;
      targetGroupId: string;
      edge: PanelDropEdge;
    }
  | { type: 'panel.arrange'; arrangement: 'even' }
  | { type: 'panel.save_default_layout' }
  | { type: 'canopy_cloud.load_account' }
  | { type: 'canopy_cloud.validate_api_key'; apiKey?: string }
  | { type: 'canopy_cloud.save_api_key'; apiKey: string }
  | { type: 'canopy_cloud.clear_api_key' }
  | { type: 'canopy_cloud.start_oauth_login' }
  | { type: 'canopy_cloud.cancel_oauth_login' }
  | { type: 'canopy_cloud.disconnect' }
  | { type: 'app_advisor.open' }
  | { type: 'app_advisor.close' }
  | { type: 'app_advisor.toggle' }
  | { type: 'watcher.list' }
  | { type: 'watcher.get'; id: string }
  | { type: 'watcher.delete'; id: string; notifySubscriber?: boolean }
  | {
      type: 'automation.open_editor';
      id: string;
      section?: WorkflowEditSection;
      runId?: string;
    }
  | { type: 'automation.open_shared_pipeline_review'; id: string }
  | {
      type: 'automation.list';
      includeRuns?: boolean;
      targetBotId?: string;
      createdBy?: 'me' | 'person' | 'any_agent';
    }
  | { type: 'automation.get'; id: string }
  | {
      type: 'automation.create';
      input: AutomationCreateRequest;
      watchers?: AppAdvisorInlineAutomationWatcherSetup[];
    }
  | {
      type: 'automation.update';
      id: string;
      patch: AutomationUpdatePatch;
    }
  | { type: 'automation.disable'; id: string }
  | { type: 'automation.delete'; id: string }
  | {
      type: 'automation.run_now';
      id: string;
      watchers?: AppAdvisorInlineAutomationWatcherSetup[];
    }
  | {
      type: 'automation.share';
      id: string;
      shareScope?: Exclude<AutomationShareScope, 'private'>;
      teamId?: string;
      organizationId?: string;
      description?: string;
    }
  | {
      type: 'automation.list_shared';
      query?: string;
      limit?: number;
      cursor?: string;
      createdBy?: 'me' | 'anyone';
    }
  | { type: 'automation.read_shared'; automationId: string }
  | { type: 'automation.unshare'; automationId: string }
  | {
      type: 'plan.share';
      projectId: string;
      worktreeId: string;
      planId: string;
      shareScope: 'team' | 'organization';
      teamId?: string;
      organizationId?: string;
    }
  | {
      type: 'plan.unshare';
      projectId: string;
      worktreeId: string;
      planId: string;
    }
  | {
      type: 'runs.share';
      projectId: string;
      worktreeId: string;
      chatId: string;
      shareScope: 'team' | 'organization';
      teamId?: string;
      organizationId?: string;
    }
  | {
      type: 'runs.unshare';
      projectId: string;
      worktreeId: string;
      chatId: string;
    };

export type AppAdvisorActionErrorCode =
  | 'cowork_folder_missing'
  | BrowserProfileErrorCode
  | AgentActionErrorCode;

export interface BrowserReadFailureDetails {
  error: BrowserActionError;
}

export interface AppAdvisorActionError extends AgentActionError<AppAdvisorActionErrorCode> {
  details?: BrowserActionReceipt | BrowserReadFailureDetails;
}

export interface AppAdvisorWorkflowAssistantRoute {
  ownerKey: string;
  selectionRevision: number;
  routeKey: string;
  displayedScopeId?: string;
  creationTabId?: string;
}

export interface AppAdvisorActionRequest {
  requestId: string;
  action: AppAdvisorAction;
  expectedUiRevision?: number;
  expectedWorkflowAssistantRoute?: AppAdvisorWorkflowAssistantRoute;
  originChatTabId?: string;
  originChat?: { projectId: string; worktreeId: string; chatId: string };
  source: 'assistant' | 'ui';
  hostSend?: 'start_branched_agent';
  botModeOrigins?: RoutedBotModeOrigins;
  presentation?: 'background';
}

export interface AppAdvisorActionResponse extends AgentActionResponse<AppAdvisorActionErrorCode> {
  uiState?: AppAdvisorUiStateEnvelope;
}

export interface AppAdvisorAskUserQuestion extends RemoteControlQuestionControl {
  id?: string;
  header?: string;
  question: string;
  options: string[];
  multiSelect?: boolean;
  optionDescriptions?: string[];
  allowOther?: boolean;
  secret?: boolean;
}

export interface AppAdvisorAskUserAnswer {
  questionId?: string;
  question: string;
  selectedOptions: string[];
  freeformText?: string;
}

export type AppAdvisorRendererToolRequest =
  | {
      kind: 'get_current_ui_state';
      requestId: string;
      originChatTabId?: string;
    }
  | {
      kind: 'dispatch_action';
      requestId: string;
      action: AppAdvisorAction;
      originWorktreeId: string;
      originProjectId?: string;
      expectedUiRevision?: number;
      expectedWorkflowAssistantRoute?: AppAdvisorWorkflowAssistantRoute;
      originChatTabId?: string;
      hostSend?: 'start_branched_agent';
      botModeOrigins?: RoutedBotModeOrigins;
      presentation?: 'background';
      interfaceToolCall?: true;
    }
  | {
      kind: 'ask_user_question';
      requestId: string;
      question: AppAdvisorAskUserQuestion;
      chatId?: string;
      originProjectId?: string;
      originWorktreeId?: string;
      presentation?: 'background';
    }
  | {
      kind: 'show_files';
      requestId: string;
      payload: ShowFilesRendererRequest;
    };

export function getAppAdvisorRendererToolRequestOriginChatId(
  request: AppAdvisorRendererToolRequest,
): string | undefined {
  switch (request.kind) {
    case 'dispatch_action':
      return request.originChatTabId;
    case 'ask_user_question':
      return request.chatId;
    case 'show_files':
      return request.payload.origin.chatTabId;
    case 'get_current_ui_state':
      return request.originChatTabId;
  }
}

export function getRendererToolRequestScopeKey(
  requestId: string,
  originChatId: string | undefined,
): string {
  return JSON.stringify([originChatId ?? null, requestId]);
}

export interface AppAdvisorRendererToolCancellation {
  requestId: string;
  originChatId?: string;
}

export interface AppAdvisorRendererToolResponse {
  requestId: string;
  ok: boolean;
  uiState?: AppAdvisorUiStateEnvelope;
  result?: AppAdvisorJson;
  answer?: AppAdvisorAskUserAnswer;
  error?: AppAdvisorActionError;
  originChatId?: string;
}

export type PipelineEditorPipelineSource =
  | 'curated'
  | 'user'
  | 'bundled'
  | 'project'
  | 'shared';

export interface PipelineEditorOpenLocator {
  pipelineId?: string;
  cwd?: string;
  pipelineFilePath?: string;
  sharedRemoteId?: string;
}

export interface PipelineEditorRow {
  pipelineId: string;
  name: string;
  source: PipelineEditorPipelineSource;
  cwd?: string;
  pipelineFilePath?: string;
  sharedRemoteId?: string;
  readonly: boolean;
}

export interface PipelineEditorValidationIssue {
  type: 'error' | 'warning';
  path: string;
  message: string;
}

export type PipelineEditorRendererToolRequest =
  | {
      kind: 'list';
      requestId: string;
      originChatId?: string;
      originScopeId?: string;
      originOwner?: string;
    }
  | {
      kind: 'get_current';
      requestId: string;
      originChatId?: string;
      originScopeId?: string;
      originOwner?: string;
    }
  | {
      kind: 'set_yaml';
      requestId: string;
      originChatId?: string;
      originScopeId?: string;
      originOwner?: string;
      yaml: string;
    }
  | {
      kind: 'open';
      requestId: string;
      originChatId?: string;
      originScopeId?: string;
      originOwner?: string;
      locator: PipelineEditorOpenLocator;
    }
  | {
      kind: 'create';
      requestId: string;
      originChatId?: string;
      originScopeId?: string;
      originOwner?: string;
    }
  | {
      kind: 'prepare_save';
      requestId: string;
      originChatId?: string;
      originScopeId?: string;
      originOwner?: string;
    }
  | {
      kind: 'adopt_saved';
      requestId: string;
      originChatId?: string;
      originScopeId?: string;
      originOwner?: string;
      snapshotId: string;
      saved?: PipelineEditorSavedRecord;
      reconciliationRequired?: PipelinePromotedReconciliation;
    }
  | {
      kind: 'to_list';
      requestId: string;
      originChatId?: string;
      originScopeId?: string;
      originOwner?: string;
    };

export interface PipelineEditorSaveInput extends PipelineSaveInput {
  stateFromPipelineId?: string;
}

export interface PipelineDeleteOptions {
  discardInstallAssets?: true;
  expectedRevision?: number;
}

export interface PipelineEditorSaveTarget {
  persistedId?: string;
  draftKey?: string;
  source?: PipelineInfo['source'];
  revision?: number;
  sharedRemoteId?: string;
}

export interface PipelineEditorSaveSnapshot {
  id: string;
  target: PipelineEditorSaveTarget;
  pipeline: Pipeline;
}

export type PipelineEditorSavedRecord =
  | { kind: 'stored'; info: PipelineInfo }
  | { kind: 'shared'; detail: Omit<SharedPipelineDetail, 'rawPipeline'> };

function isPipelinePromotedReconciliation(
  value: unknown,
): value is PipelinePromotedReconciliation {
  if (!isRecord(value)) return false;
  return (
    typeof value.id === 'string' &&
    value.id.length > 0 &&
    (value.draftKey === undefined ||
      (typeof value.draftKey === 'string' && value.draftKey.length > 0)) &&
    (value.kind === 'upsert' || value.kind === 'import') &&
    typeof value.baseRevision === 'number' &&
    Number.isSafeInteger(value.baseRevision) &&
    value.baseRevision >= 0 &&
    typeof value.latestRevision === 'number' &&
    Number.isSafeInteger(value.latestRevision) &&
    value.latestRevision >= 0 &&
    value.reconciliationRequired === true &&
    (value.reason === 'import_unreconciled' ||
      value.reason === 'revision_conflict' ||
      value.reason === 'receipt_mismatch')
  );
}

function isPipelineEditorOpenLocator(
  value: unknown,
): value is PipelineEditorOpenLocator {
  if (!isRecord(value)) return false;
  return (
    (value.pipelineId === undefined || typeof value.pipelineId === 'string') &&
    (value.cwd === undefined || typeof value.cwd === 'string') &&
    (value.pipelineFilePath === undefined ||
      typeof value.pipelineFilePath === 'string') &&
    (value.sharedRemoteId === undefined ||
      typeof value.sharedRemoteId === 'string')
  );
}

export function isPipelineEditorRendererToolRequest(
  value: unknown,
): value is PipelineEditorRendererToolRequest {
  if (
    !isRecord(value) ||
    typeof value.requestId !== 'string' ||
    (value.originChatId !== undefined &&
      typeof value.originChatId !== 'string') ||
    (value.originScopeId !== undefined &&
      typeof value.originScopeId !== 'string') ||
    (value.originOwner !== undefined && typeof value.originOwner !== 'string')
  ) {
    return false;
  }

  switch (value.kind) {
    case 'list':
    case 'get_current':
    case 'create':
    case 'prepare_save':
    case 'to_list':
      return true;
    case 'adopt_saved':
      return (
        typeof value.snapshotId === 'string' &&
        (value.saved === undefined ||
          (isRecord(value.saved) &&
            ((value.saved.kind === 'stored' && isRecord(value.saved.info)) ||
              (value.saved.kind === 'shared' &&
                isRecord(value.saved.detail))))) &&
        (value.reconciliationRequired === undefined ||
          isPipelinePromotedReconciliation(value.reconciliationRequired))
      );
    case 'set_yaml':
      return typeof value.yaml === 'string';
    case 'open':
      return isPipelineEditorOpenLocator(value.locator);
    default:
      return false;
  }
}

export interface PipelineEditorRendererToolResponse {
  requestId: string;
  originChatId?: string;
  ok: boolean;
  error?: string;
  note?: string;
  pipelineYaml?: string;
  isDirty?: boolean;
  validation?: PipelineEditorValidationIssue[];
  readonly?: boolean;
  pipelines?: PipelineEditorRow[];
  snapshot?: PipelineEditorSaveSnapshot;
}

export interface AppAdvisorDockRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface AppAdvisorDockRequest {
  rect: AppAdvisorDockRect | null;
  visible: boolean;
  captureFrame?: boolean;
}

export interface AppAdvisorDockResult {
  state: AppAdvisorWindowState;
  frame?: string;
}

export const APP_ADVISOR_INITIAL_LAYOUT_SWITCH = '--canopy-app-advisor-layout';

export function appAdvisorInitialLayoutArgument(
  layout: AppAdvisorWindowLayout,
): string {
  return `${APP_ADVISOR_INITIAL_LAYOUT_SWITCH}=${layout}`;
}

export function readAppAdvisorInitialLayout(
  argv: readonly string[],
): AppAdvisorWindowLayout | undefined {
  for (const layout of ['floating', 'full', 'docked'] as const) {
    if (argv.includes(appAdvisorInitialLayoutArgument(layout))) return layout;
  }
  return undefined;
}

export interface AppAdvisorFloatingSize {
  width: number;
  height: number;
}

export const APP_ADVISOR_FLOATING_SIZE_LIMITS = {
  minWidth: 360,
  minHeight: 400,
  maxWidth: 640,
  maxHeight: 960,
} as const;

export const APP_ADVISOR_FLOATING_DEFAULT_SIZE: AppAdvisorFloatingSize = {
  width: 400,
  height: 640,
};

export function clampAppAdvisorFloatingSize(
  size: AppAdvisorFloatingSize,
): AppAdvisorFloatingSize {
  const limits = APP_ADVISOR_FLOATING_SIZE_LIMITS;
  return {
    width: Math.round(
      Math.min(limits.maxWidth, Math.max(limits.minWidth, size.width)),
    ),
    height: Math.round(
      Math.min(limits.maxHeight, Math.max(limits.minHeight, size.height)),
    ),
  };
}

export interface AppAdvisorBotContextProject {
  projectId: string;
  name: string;
}

export type BotSettingsFocus = 'workAtOnce';

export const BOT_FIRST_PROMPT_MAX_LENGTH = 10_000;

export interface AppAdvisorWindowOpenRequest {
  botId?: string;
  contextProjectId?: string;
  chatId?: string;
  delegationId?: string;
  layout?: AppAdvisorWindowLayout;
  userMessageId?: string;
  newWorkEntry?: boolean;
  openSettings?: boolean;
  settingsFocus?: BotSettingsFocus;
  forBotWork?: boolean;
  workEntryId?: string;
  archivedContainer?: {
    containerId: string;
    tab?: ArchivedContainerViewerTab;
    chatId?: string;
    planId?: string;
  };
  archivedOverview?: {
    openEmptyTrashConfirmation?: boolean;
    requestId?: string;
  };
  archiveWorkEntryId?: string;
  focusComposer?: boolean;
  focus?: boolean;
  background?: boolean;
  promptOwner?: number;
  quickPrompt?: string;
  quickPromptFileReferences?: FileReference[];
  quickPromptPlanMode?: boolean;
  quickPromptTitle?: string;
  quickPromptChatId?: string;
  quickPromptWorkEntryId?: string;
  quickPromptSidebarGroupName?: string;
  quickPromptUserMessageId?: string;
  quickPromptModel?: ChatModel;
  quickPromptModelConfig?: AgentModelConfig;
  quickPromptThinkingLevel?: ThinkingLevel;
  quickPromptProviderType?: AgentProviderType;
  quickPromptPluginSelections?: ChatTabPluginSelections;
  quickPromptPackageOverlay?: PipelinePackageCapabilityOverlay;
  quickPromptApprovalMode?: ApprovalMode;
  quickPromptInitiationSource?: UsageInitiationSource;
  quickPromptAutomationName?: string;
  firstPrompt?: string;
  firstPromptUserMessageId?: string;
}

export interface AppAdvisorWindowState {
  open: boolean;
  onScreen?: boolean;
  focused: boolean;
  layout?: AppAdvisorWindowLayout;
  floatingSize?: AppAdvisorFloatingSize;
  minimized?: boolean;
  mainWindowOpen?: boolean;
  rendererReady?: boolean;
}

export interface AppAdvisorWindowCloseOptions {
  readonly minimize?: boolean;
  readonly onlyIfDocked?: boolean;
}

export interface AppAdvisorWindowCloseResult extends AppAdvisorWindowState {
  readonly dockOnlyClose?: AppAdvisorDockOnlyCloseOutcome;
}

export type AppAdvisorDockOnlyCloseOutcome =
  | 'closed'
  | 'already_hidden'
  | 'refused';

export type AppAdvisorInlineAutomationWatcherSetup = Omit<
  AppAdvisorInlineWatcherSetup,
  'terminalStatuses'
>;

export type PublicChatWatcherTargetKind =
  | 'project_task_chat'
  | 'project_chat_scope'
  | 'bot_task_chat'
  | 'bot_chat_scope';

export interface SearchAppAdvisorWatchersInput {
  query?: string;
  trigger?: AppAdvisorWatcherTriggerType;
  includeActive?: boolean;
  limit?: number;
  detailLevel?: 'minimal' | 'standard';
  activePageSize?: number;
  activeCursor?: string;
  activeQuery?: string;
  targetProjectId?: string;
  targetBotId?: string;
  targetTaskId?: string;
  targetChatId?: string;
}

export type WatcherSearchTarget =
  | {
      projectId: string;
      taskId?: string;
      executionId?: string;
      pipelineId?: string;
    }
  | {
      projectId: string;
      taskId: string;
      triggerName: HookTriggerName;
      hookKey?: string;
    };

export type AppAdvisorWatcherSetupTool = AgentWatcherSetupTool;

export interface HookWatcherTriggerCatalogEntry {
  triggerName: HookTriggerName;
  title: string;
  hookKeyExamples: {
    project: string;
    workspaceRoot: string;
    workspaceRepoPattern: string;
  };
  setupTarget: {
    triggerName: HookTriggerName;
  };
  keywords: string[];
}

export interface SetupAppAdvisorWatchersInput {
  watchers: Array<{
    trigger: AppAdvisorWatcherTriggerType;
    label?: string;
    target: AppAdvisorWatcherTarget;
    followUpInstruction?: string;
    allowDuplicate?: boolean;
    armForNextCompletion?: boolean;
  }>;
}

export interface SearchAppAdvisorWatchersResult {
  catalog: Array<{
    trigger: AppAdvisorWatcherTriggerType;
    title: string;
    targetKind: AppAdvisorWatcherTarget['kind'] | PublicChatWatcherTargetKind;
    setupTool: AppAdvisorWatcherSetupTool;
    requiredFields: string[];
    optionalFields: string[];
    optionalEntryFields: string[];
    usageGuidance?: string;
    hookTriggers?: HookWatcherTriggerCatalogEntry[];
    score: number;
  }>;
  activeWatchers: AppAdvisorWatcherSearchSummary[];
  activeReturned?: number;
  activeTotalMatches?: number;
  activeNextCursor?: string;
}

export interface AppAdvisorWatcherSearchSummary {
  availability?: ChatWatcherAvailability;
  id: string;
  trigger: AppAdvisorWatcherTriggerType;
  status: AppAdvisorWatcherStatus;
  label: string;
  targetKind: AppAdvisorWatcherTarget['kind'];
  target?: WatcherSearchTarget;
  itemCount?: number;
  repositoryCount?: number;
  selectedFilters?: {
    statuses: GitHubWorkflowRunIntermediateStatus[];
    conclusions: GitHubWorkflowRunConclusion[];
    jobConclusions: GitHubWorkflowJobConclusion[];
  };
  samples?: Array<{
    repository: string;
    runId: string;
    workflowName?: string;
    runNumber?: number;
  }>;
  rateLimitedUntil?: string;
}

export type SetupAppAdvisorWatchersResult =
  | {
      ok: true;
      results: Array<
        | { status: 'created'; watcher: AppAdvisorWatcherSummary }
        | { status: 'deduped'; watcher: AppAdvisorWatcherSummary }
      >;
    }
  | {
      ok: false;
      error: string;
      rejectedIndex?: number;
    };

export interface DeleteWatchersInput {
  watcherIds: string[];
}

export type DeleteWatcherStatus = 'deleted' | 'not_found' | 'busy';

export interface DeleteWatchersResult {
  ok: true;
  results: Array<{
    watcherId: string;
    status: DeleteWatcherStatus;
  }>;
}

export interface AppAdvisorSelectChatCommand {
  type: 'select_chat';
  chatId: string;
  userMessageId?: string;
  delegationId?: string;
}

export interface AppAdvisorSelectEntryCommand {
  type: 'select_entry';
  entryId: string;
}

export interface AppAdvisorNewEntryCommand {
  type: 'new_entry';
}

export interface AppAdvisorOpenArchivedOverviewCommand {
  type: 'open_archived_overview';
  openEmptyTrashConfirmation?: boolean;
  requestId?: string;
}

export type AppAdvisorWindowCommand =
  | AppAdvisorSelectChatCommand
  | AppAdvisorSelectEntryCommand
  | {
      type: 'select_bot';
      botId: BotId;
      contextProject?: AppAdvisorBotContextProject;
      forBotWork?: boolean;
      select?:
        | AppAdvisorSelectChatCommand
        | AppAdvisorSelectEntryCommand
        | AppAdvisorNewEntryCommand
        | AppAdvisorOpenArchivedOverviewCommand;
    }
  | {
      type: 'open_archived_container';
      containerId: string;
      tab?: ArchivedContainerViewerTab;
      chatId?: string;
      planId?: string;
    }
  | AppAdvisorOpenArchivedOverviewCommand
  | { type: 'focus_composer' }
  | AppAdvisorNewEntryCommand
  | { type: 'archive_entry'; entryId: string }
  | { type: 'open_settings'; botId?: BotId; focus?: BotSettingsFocus }
  | {
      type: 'open_bot_work';
      botId: string;
      itemId: string | null;
      keepSelection: boolean;
      pageShown: boolean;
    }
  | {
      type: 'send_bot_first_prompt';
      promptOwner?: number;
      signedInAs?: number;
      botId: BotId;
      chatId: string;
      text: string;
      userMessageId: string;
    }
  | {
      type: 'send_quick_prompt';
      promptOwner?: number;
      signedInAs?: number;
      text: string;
      fileReferences?: FileReference[];
      planMode?: boolean;
      title?: string;
      chatId?: string;
      userMessageId?: string;
      entryId: string;
      removeEntryOnFailure: boolean;
      replaceActiveEmpty: boolean;
      model?: ChatModel;
      modelConfig?: AgentModelConfig;
      thinkingLevel?: ThinkingLevel;
      providerType?: AgentProviderType;
      pluginSelections?: ChatTabPluginSelections;
      packageOverlay?: PipelinePackageCapabilityOverlay;
      approvalMode?: ApprovalMode;
      initiationSource?: UsageInitiationSource;
      automationName?: string;
    };

export function appAdvisorWindowCommandKeepsShownBot(
  command: AppAdvisorWindowCommand,
): boolean {
  return (
    command.type === 'focus_composer' ||
    command.type === 'open_settings' ||
    command.type === 'open_bot_work' ||
    command.type === 'archive_entry'
  );
}

type RemoteControlChatComposerTarget = {
  projectId: string;
  worktreeId: string;
  chatId: string;
};

export type RemoteControlChatComposerSetterCommand =
  RemoteControlChatComposerTarget &
    (
      | { kind: 'model'; model: ChatModel; executionHarness?: ModelHarness }
      | { kind: 'thinking'; thinkingLevel: ThinkingLevel }
      | { kind: 'plan'; planMode: boolean }
      | { kind: 'fast'; fastMode: boolean }
      | {
          kind: 'plugins';
          selections: ChatTabPluginSelections;
          deferredToolsAllowed?: boolean;
        }
    );

export type RemoteControlChatComposerLifecycleCommand =
  RemoteControlChatComposerTarget &
    (
      | { kind: 'create' }
      | { kind: 'close' }
      | { kind: 'fork'; forkAfterUserMessageId?: string }
      | { kind: 'branch'; forkAfterUserMessageId?: string }
      | {
          kind: 'share';
          shareScope: 'private' | 'team' | 'organization';
          teamId?: string;
          organizationId?: string;
        }
    );

export type RemoteControlChatComposerCommand =
  | RemoteControlChatComposerSetterCommand
  | RemoteControlChatComposerLifecycleCommand;

export type ChatWindowCommand = {
  type: 'send_watcher_message';
  projectId: string;
  worktreeId: string;
  chatId: string;
  watcherId: string;
  deliveryId: string;
  hiddenContextText?: string;
  text: string;
  watcherFired?: ChatWatcherFiredInfo;
};

export interface AppAdvisorWorkflowDraftRequest {
  botId: string;
}

export interface NewBotSetupPrefill {
  name: string | null;
  glyph: BotGlyph | null;
  job: string | null;
  pins: string[];
}

export interface NewBotSetupRequest {
  proposalRef: { chatId: string; proposalId: string };
  prefill: NewBotSetupPrefill;
}

export interface AppAdvisorApi {
  openWorkflowDraft(request: AppAdvisorWorkflowDraftRequest): Promise<void>;
  onWorkflowDraftOpen(
    callback: (request: AppAdvisorWorkflowDraftRequest) => void,
  ): () => void;
  openNewBotSetup(request: NewBotSetupRequest): Promise<void>;
  onNewBotSetupOpen(
    callback: (request: NewBotSetupRequest) => void,
  ): () => void;

  getState(): Promise<AppAdvisorUiStateEnvelope>;

  settingsLoad(): Promise<AppAdvisorSettingsLoadResponse>;
  settingsSave(
    settings: AppAdvisorSettingsSaveRequest,
  ): Promise<AppAdvisorSettingsSaveResponse>;
  onSettingsChanged(
    cb: (settings: AppAdvisorSettingsLoadResponse) => void,
  ): () => void;
  loadClaudeMd(): Promise<AppAdvisorClaudeMdLoadResponse>;
  saveClaudeMd(
    request: AppAdvisorClaudeMdSaveRequest,
  ): Promise<AppAdvisorClaudeMdSaveResponse>;
  reportWindowUiState(state: AppAdvisorWindowUiState): Promise<void>;
  onWindowUiStateChanged(
    cb: (state: AppAdvisorWindowUiState) => void,
  ): () => void;

  openWindow(
    request?: AppAdvisorWindowOpenRequest,
  ): Promise<AppAdvisorWindowState>;
  ensureWindow(
    request?: AppAdvisorWindowOpenRequest,
  ): Promise<AppAdvisorWindowState>;
  closeWindow(
    options?: AppAdvisorWindowCloseOptions,
  ): Promise<AppAdvisorWindowCloseResult>;
  toggleWindow(
    request?: AppAdvisorWindowOpenRequest,
  ): Promise<AppAdvisorWindowState>;
  getWindowState(): Promise<AppAdvisorWindowState>;
  readonly initialLayout?: AppAdvisorWindowLayout;
  markWindowRendererReady(): Promise<AppAdvisorWindowState>;
  setFloatingSize(size: AppAdvisorFloatingSize): Promise<AppAdvisorWindowState>;
  setDock(request: AppAdvisorDockRequest): Promise<AppAdvisorDockResult>;
  onWindowStateChanged(cb: (state: AppAdvisorWindowState) => void): () => void;
  onWindowCommand(cb: (command: AppAdvisorWindowCommand) => void): () => void;

  openAgentArtifact(
    request: AppNavigationRequest,
  ): Promise<AgentArtifactNavigationResponse>;

  openTurnFile(request: OpenTurnFileRequest): Promise<ShowFilesRendererResult>;
  notifyTurnFileClosed(focusReturnId: string): Promise<void>;
  onTurnFileClosed(callback: (focusReturnId: string) => void): () => void;

  onToolRequest(
    cb: (request: AppAdvisorRendererToolRequest) => void,
  ): () => void;
  onToolRequestCancelled?(
    cb: (cancellation: AppAdvisorRendererToolCancellation) => void,
  ): () => void;
  completeToolRequest(response: AppAdvisorRendererToolResponse): Promise<void>;
  onStateChanged(cb: (state: AppAdvisorUiStateEnvelope) => void): () => void;

  listWatchers(request?: {
    destinationChatId?: string;
    destination?: AppAdvisorWatcherDestination;
  }): Promise<AppAdvisorWatcherSummary[]>;
  listCompletedWatchers(): Promise<AppAdvisorWatcherSummary[]>;
  deleteWatcher(
    watcherIdOrRequest: string | AppAdvisorWatcherDeleteRequest,
  ): Promise<{ ok: true } | { ok: false; error: string }>;
  createWatcher(
    request: AppAdvisorWatcherCreateRequest,
  ): Promise<SetupAppAdvisorWatchersResult>;
  updateWatcher(
    request: AppAdvisorWatcherUpdateRequest,
  ): Promise<{ ok: true } | { ok: false; error: string }>;
  holdChatFiring(
    request: AppAdvisorWatcherChatFiringHoldRequest,
  ): Promise<{ ok: true }>;
  releaseChatFiring(
    request: AppAdvisorWatcherChatFiringHoldRequest,
  ): Promise<{ ok: true }>;
  acknowledgeWatcherMessageDelivery(
    request: WatcherMessageDeliveryAckRequest,
  ): Promise<{ ok: true }>;
  onWatchersChanged(
    cb: (watchers: AppAdvisorWatcherSummary[]) => void,
  ): () => void;
}

export interface WatcherMessageDeliveryAckRequest {
  watcherId: string;
  deliveryId: string;
  stage?: 'received' | 'completed';
  ok: boolean;
  error?: string;
}

export interface PipelineEditorApi {
  onToolRequest(
    cb: (request: PipelineEditorRendererToolRequest) => void,
  ): () => void;
  completeToolRequest(
    response: PipelineEditorRendererToolResponse,
  ): Promise<void>;
  resolveWorkflowChatScope(
    request: ResolveWorkflowChatScopeRequest,
  ): Promise<ResolveWorkflowChatScopeResult>;
  acknowledgeWorkflowDraftReconciliation(
    request: AcknowledgeWorkflowDraftReconciliationRequest,
  ): Promise<AcknowledgeWorkflowDraftReconciliationResult>;
}

export interface ResolveWorkflowChatScopeRequest {
  locator:
    | WorkflowChatLocator
    | { kind: 'legacy_archive' }
    | { kind: 'chat'; chatId: string };
  expectedOwner?: string;
}

export interface ResolveWorkflowChatScopeResult {
  scopeId: string;
  archiveMissing?: true;
  archiveMigrationFailed?: true;
  workflowLocator?: WorkflowChatLocator;
  selectionRevision?: number;
}

export interface AcknowledgeWorkflowDraftReconciliationRequest {
  draftKey: string;
  definitionId: string;
  reconciledRevision: number;
}

export interface AcknowledgeWorkflowDraftReconciliationResult {
  cleared: boolean;
  definitionId: string;
  promotedRevision: number;
}

export interface ClaudeTerminalLaunchRequest {
  projectId: string;
  worktreeId: string;
  chatId: string;
  assistantMode?: ChatSendMessageRequest['assistantMode'];
  initialPrompt?: string;
  initialPromptIdempotencyKey?: string;
  tabSnapshot?: PersistedChatTab;
  selectedRepoId?: string;
  interfaceMode?: ChatInterfaceMode;
  cols: number;
  rows: number;
}

export interface ClaudeTerminalLaunchResponse {
  terminalId: string;
  sessionKey: string;
  sdkSessionId: string;
  state: ClaudeTerminalRuntimeState;
  initialPromptSubmitted?: boolean;
}

export type ClaudeTerminalCleanupReason =
  | 'switch-to-native-send'
  | 'provider-switch'
  | 'chat-closed'
  | 'worktree-deletion'
  | 'app-shutdown'
  | 'auto-idle-ttl'
  | 'settings-change'
  | 'deferred-tools-reload'
  | 'manual';

export interface ClaudeTerminalCleanupRequest {
  projectId: string;
  worktreeId: string;
  chatId: string;
  reason: ClaudeTerminalCleanupReason;
}

export interface ClaudeTerminalGetStateRequest {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

export interface ClaudeTerminalInterruptRequest {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

export interface ClaudeTerminalSyncTranscriptRequest {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

export interface TranscriptSyncResult {
  projectId?: string;
  worktreeId?: string;
  chatId: string;
  importedEventCount: number;
  transcriptPath?: string;
  replayedFromStart?: boolean;
  compactionAppended?: boolean;
  settingsSync?: ClaudeTerminalSettingsSync;
  turnDiffs?: Record<string, TurnDiffData>;
  errors?: string[];
}

export interface ClaudeTerminalTranscriptSyncEventData {
  type: 'claude_terminal_transcript_sync';
  messages: PersistedChatMessage[];
  importedEventCount: number;
  transcriptPath?: string;
  replayedFromStart?: boolean;
  compactionAppended?: boolean;
  settingsSync?: ClaudeTerminalSettingsSync;
  turnDiffs?: Record<string, TurnDiffData>;
  errors?: string[];
}

export interface ClaudeTerminalSyncTranscriptResponse extends TranscriptSyncResult {
  event?: ClaudeTerminalTranscriptSyncEventData;
}

export interface ClaudeTerminalSettingsSync {
  model?: ChatModel;
  planMode?: boolean;
}

export interface ClaudeTerminalScheduledPromptEvent {
  terminalPlanImplementation?: true;
  autoResume?: AutoResumeMetadata;
  projectId: string;
  worktreeId: string;
  chatId: string;
  userMessageId: string;
  text: string;
  fileReferences?: FileReference[];
  attachmentPaths?: string[];
  attachmentPromptContexts?: ChatAttachmentPromptContext[];
  inputMode?: 'typed' | 'voice';
  automationName?: string;
  acceptedInputId?: string;
  hiddenContext?: Extract<
    NonNullable<ChatSendMessageRequest['hiddenContext']>,
    { kind: 'agent-sender-context' }
  >;
  agentSent?: AgentSentInfo;
}

export interface ClaudeTerminalErrorEvent {
  chatId: string;
  message: string;
}

export type ClaudeTerminalLaunchErrorCode =
  | 'cannot_start'
  | 'chat_not_found'
  | 'claude_not_authenticated'
  | 'terminal_limit'
  | 'unsupported_provider';

export const CLAUDE_TERMINAL_LIMIT_MESSAGE = 'Close a terminal and try again';

export interface ClaudeTerminalLaunchErrorPayload {
  code: ClaudeTerminalLaunchErrorCode;
  message: string;
}

export interface ClaudeTerminalLaunchRejectedResponse {
  ok: false;
  error: ClaudeTerminalLaunchErrorPayload;
}

export class ClaudeTerminalLaunchError extends Error {
  public readonly code: ClaudeTerminalLaunchErrorCode;

  public constructor(code: ClaudeTerminalLaunchErrorCode, message: string) {
    super(message);
    this.name = 'ClaudeTerminalLaunchError';
    this.code = code;
  }
}

export function isClaudeTerminalLaunchRejectedResponse(
  value: unknown,
): value is ClaudeTerminalLaunchRejectedResponse {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  if (!('ok' in value) || value.ok !== false || !('error' in value)) {
    return false;
  }
  const error = value.error;
  if (typeof error !== 'object' || error === null || Array.isArray(error)) {
    return false;
  }
  if (!('code' in error) || !('message' in error)) {
    return false;
  }
  return (
    (error.code === 'cannot_start' ||
      error.code === 'chat_not_found' ||
      error.code === 'claude_not_authenticated' ||
      error.code === 'terminal_limit' ||
      error.code === 'unsupported_provider') &&
    typeof error.message === 'string'
  );
}

export interface ClaudeTerminalApi {
  launch(
    request: ClaudeTerminalLaunchRequest,
  ): Promise<
    ClaudeTerminalLaunchResponse | ClaudeTerminalLaunchRejectedResponse
  >;
  cleanup(request: ClaudeTerminalCleanupRequest): Promise<void>;
  getState(
    projectId: string,
    worktreeId: string,
    chatId: string,
  ): Promise<ClaudeTerminalRuntimeState | undefined>;
  interrupt(request: ClaudeTerminalInterruptRequest): Promise<void>;
  syncTranscript(
    request: ClaudeTerminalSyncTranscriptRequest,
  ): Promise<ClaudeTerminalSyncTranscriptResponse>;
  onStateChanged(
    listener: (state: ClaudeTerminalRuntimeState) => void,
  ): () => void;
  onSyncCompleted(listener: (result: TranscriptSyncResult) => void): () => void;
  onError(listener: (error: ClaudeTerminalErrorEvent) => void): () => void;
}

export interface AuthTerminalStartRequest {
  provider: AuthTerminalProvider;
  cols: number;
  rows: number;
}

export interface AuthTerminalStartResponse {
  sessionId: string;
}

export interface AuthTerminalWriteRequest {
  sessionId: string;
  data: string;
}

export interface AuthTerminalResizeRequest {
  sessionId: string;
  cols: number;
  rows: number;
}

export interface AuthTerminalStopRequest {
  sessionId: string;
}

export interface AuthTerminalOutputEvent {
  sessionId: string;
  data: string;
}

export interface AuthTerminalExitEvent {
  sessionId: string;
  provider: AuthTerminalProvider;
  exitCode: number | null;
  signal: string | null;
}

export interface CodexLoginState {
  attemptId: string | null;
  phase:
    | 'ready'
    | 'confirm'
    | 'pausing'
    | 'waiting'
    | 'verifying'
    | 'complete'
    | 'verification-failed';
  activeWorkCount: number;
  method?: 'chatgpt' | 'chatgptDeviceCode';
  userCode?: string;
  verificationUrl?: string;
  outcome?: 'success' | 'cancelled' | 'failed';
  account?: AgentProviderAuthStatus;
  error?: string;
  refusal?: 'already-running';
}
export interface CodexLoginStartRequest {
  confirmPause: boolean;
  method: 'chatgpt' | 'chatgptDeviceCode';
}
export interface CodexLoginCancelRequest {
  leaving?: boolean;
}
export interface CodexLoginApi {
  start(request: CodexLoginStartRequest): Promise<CodexLoginState>;
  cancel(request?: CodexLoginCancelRequest): Promise<CodexLoginState>;
  retryVerification(): Promise<CodexLoginState>;
  openBrowser(): Promise<void>;
  onState(callback: (state: CodexLoginState) => void): () => void;
}

export interface AuthTerminalApi {
  start(request: AuthTerminalStartRequest): Promise<AuthTerminalStartResponse>;
  write(request: AuthTerminalWriteRequest): Promise<void>;
  resize(request: AuthTerminalResizeRequest): Promise<void>;
  stop(request: AuthTerminalStopRequest): Promise<void>;
  onOutput(listener: (event: AuthTerminalOutputEvent) => void): () => void;
  onExit(listener: (event: AuthTerminalExitEvent) => void): () => void;
}

export const IPC_CHANNELS = {
  personalOrganizationUpgradeInviteStatus:
    REMOTE_IPC_CHANNELS.personalOrganizationUpgradeInviteStatus,
  canopyCoreRelay: 'canopy-core:relay',
  appWindowReload: 'app-window:reload',
  appWindowRestart: 'app-window:restart',
  appWindowLookUpSelection: 'app-window:look-up-selection',
  appWindowAlignmentFeedback: 'app-window:alignment-feedback',
  appWindowSetUnsavedChanges: 'app-window:set-unsaved-changes',
  appWindowConfirmClose: 'app-window:confirm-close',
  appWindowConfirmCloseResponse: 'app-window:confirm-close-response',
  appStartupUnlocked: 'app:startup-unlocked',
  appWorkspaceStartupWait: 'app:workspace-startup-wait',
  globalFocusShortcutGetStatus: 'global-focus-shortcut:get-status',
  globalFocusShortcutUpdate: 'global-focus-shortcut:update',
  globalFocusShortcutStatusChanged: 'global-focus-shortcut:status-changed',
  launchAtLoginGetStatus: 'launch-at-login:get-status',
  launchAtLoginSetEnabled: 'launch-at-login:set-enabled',
  launchAtLoginOpenSystemSettings: 'launch-at-login:open-system-settings',
  launchAtLoginStatusChanged: 'launch-at-login:status-changed',
  w5RecoveryStatus: 'w5-recovery:status',
  w5RecoveryPrepare: 'w5-recovery:prepare',
  backgroundServiceStatus: 'background-service:status',
  backgroundServiceRetry: 'background-service:retry',
  backgroundServiceItDetails: 'background-service:it-details',
  backgroundServiceStatusChanged: 'background-service:status-changed',
  codexSpeedRead: 'codex-speed:read',
  codexSpeedReadRoute: 'codex-speed:read-route',
  codexSpeedSetActive: 'codex-speed:set-active',
  codexSpeedChanged: 'codex-speed:changed',
  projectsLoad: REMOTE_IPC_CHANNELS.projectsLoad,
  projectsSave: REMOTE_IPC_CHANNELS.projectsSave,
  preferencesLoad: REMOTE_IPC_CHANNELS.preferencesLoad,
  preferencesLoadOnboardingTips:
    REMOTE_IPC_CHANNELS.preferencesLoadOnboardingTips,
  preferencesLoadSuggestions: REMOTE_IPC_CHANNELS.preferencesLoadSuggestions,
  preferencesAcknowledgeLoadError: 'preferences:acknowledge-load-error',
  preferencesSave: 'preferences:save',
  preferencesSetPipelineDisabled: 'preferences:set-pipeline-disabled',
  preferencesSetMessagingChannelListening:
    'preferences:set-messaging-channel-listening',
  preferencesUpdateSuggestions:
    REMOTE_IPC_CHANNELS.preferencesUpdateSuggestions,
  preferencesUpdateOnboardingTips:
    REMOTE_IPC_CHANNELS.preferencesUpdateOnboardingTips,
  claudeModsGet: REMOTE_IPC_CHANNELS.claudeModsGet,
  claudeModsUpdate: REMOTE_IPC_CHANNELS.claudeModsUpdate,
  claudeModSurfacePush: REMOTE_IPC_CHANNELS.claudeModSurfacePush,
  claudeModSurfaceCommand: REMOTE_IPC_CHANNELS.claudeModSurfaceCommand,
  preferencesSetApprovalDefault: 'preferences:set-approval-default',
  preferencesCreatePrimaryDataDir: 'preferences:create-primary-data-dir',
  preferencesOpenMemoryDir: 'preferences:open-memory-dir',
  localMemoryList: 'local-memory:list',
  localMemoryRead: 'local-memory:read',
  localMemoryUpdateItem: 'local-memory:update-item',
  localMemoryDeleteItem: 'local-memory:delete-item',
  localMemoryUpdateFile: 'local-memory:update-file',
  localMemoryDeleteFile: 'local-memory:delete-file',
  localMemoryChanged: 'local-memory:changed',
  localMemoryWatch: 'local-memory:watch',
  localMemoryUnwatch: 'local-memory:unwatch',
  localMemoryConsolidationStatus: 'local-memory:consolidation-status',
  localMemoryConsolidate: 'local-memory:consolidate',
  localMemoryRebuild: 'local-memory:rebuild',
  localMemoryListSnapshots: 'local-memory:list-snapshots',
  memorySyncGetState: 'memory-sync:get-state',
  memorySyncChanged: 'memory-sync:changed',
  memorySyncUpdateSettings: 'memory-sync:update-settings',
  memorySyncPreviewMerge: 'memory-sync:preview-merge',
  memorySyncApplyMerge: 'memory-sync:apply-merge',
  memorySyncReadConflict: 'memory-sync:read-conflict',
  memorySyncResolveConflict: 'memory-sync:resolve-conflict',
  memorySyncListHistory: 'memory-sync:list-history',
  memorySyncRestore: 'memory-sync:restore',
  memorySyncDeleteFromCloud: 'memory-sync:delete-from-cloud',
  memorySyncSetProjectMemory: 'memory-sync:set-project-memory',
  copilotConnectionModels: 'copilot-connection:models',
  copilotConnectionRepairCheck: 'copilot-connection:repair-check',
  copilotConnectionRepair: 'copilot-connection:repair',
  opencodeConnectionModels: 'opencode-connection:models',
  copilotConnectionStatus: REMOTE_IPC_CHANNELS.copilotConnectionStatus,
  opencodeConnectionStatus: REMOTE_IPC_CHANNELS.opencodeConnectionStatus,
  copilotConnectionConnect: REMOTE_IPC_CHANNELS.copilotConnectionConnect,
  opencodeConnectionConnect: REMOTE_IPC_CHANNELS.opencodeConnectionConnect,
  copilotConnectionCancel: REMOTE_IPC_CHANNELS.copilotConnectionCancel,
  opencodeConnectionCancel: REMOTE_IPC_CHANNELS.opencodeConnectionCancel,
  copilotConnectionDisconnect: REMOTE_IPC_CHANNELS.copilotConnectionDisconnect,
  opencodeConnectionDisconnect:
    REMOTE_IPC_CHANNELS.opencodeConnectionDisconnect,
  copilotConnectionAccount: REMOTE_IPC_CHANNELS.copilotConnectionAccount,
  copilotConnectionChangeAccount:
    REMOTE_IPC_CHANNELS.copilotConnectionChangeAccount,
  copilotConnectionProgress: REMOTE_IPC_CHANNELS.copilotConnectionProgress,
  opencodeConnectionProgress: REMOTE_IPC_CHANNELS.opencodeConnectionProgress,
  antigravityRuntimeStatus: REMOTE_IPC_CHANNELS.antigravityRuntimeStatus,
  antigravityRuntimeHostSupport: 'antigravity-runtime:host-support',
  antigravityRuntimeInstall: REMOTE_IPC_CHANNELS.antigravityRuntimeInstall,
  antigravityRuntimeCancel: REMOTE_IPC_CHANNELS.antigravityRuntimeCancel,
  antigravityRuntimeProgress: REMOTE_IPC_CHANNELS.antigravityRuntimeProgress,
  accountProxyStatus: 'account-proxy:status',
  accountProxyConnect: 'account-proxy:connect',
  accountProxyDisconnect: 'account-proxy:disconnect',
  accountProxySetAccountDisabled: 'account-proxy:set-account-disabled',
  accountProxySessionAccounts: 'account-proxy:session-accounts',
  accountProxyChatPin: 'account-proxy:chat-pin',
  accountProxySetChatPin: 'account-proxy:set-chat-pin',
  accountProxyRemoveAccount: 'account-proxy:remove-account',
  accountProxySetRoutingStrategy: 'account-proxy:set-routing-strategy',
  accountProxySetUpLocal: 'account-proxy:set-up-local',
  accountProxyControlLocal: 'account-proxy:control-local',
  accountProxySignIn: 'account-proxy:sign-in',
  accountProxyChanged: 'account-proxy:changed',
  cursorConnectionModels: 'cursor-connection:models',
  cursorConnectionStatus: REMOTE_IPC_CHANNELS.cursorConnectionStatus,
  cursorConnectionConnect: REMOTE_IPC_CHANNELS.cursorConnectionConnect,
  cursorConnectionCancel: REMOTE_IPC_CHANNELS.cursorConnectionCancel,
  cursorConnectionDisconnect: REMOTE_IPC_CHANNELS.cursorConnectionDisconnect,
  cursorConnectionAccount: REMOTE_IPC_CHANNELS.cursorConnectionAccount,
  cursorConnectionChangeAccount:
    REMOTE_IPC_CHANNELS.cursorConnectionChangeAccount,
  cursorConnectionProgress: REMOTE_IPC_CHANNELS.cursorConnectionProgress,
  cursorApprovalCheckAvailable: 'cursor-approval-check:available',
  cursorApprovalCheckRun: 'cursor-approval-check:run',
  cursorApprovalCheckCancel: 'cursor-approval-check:cancel',
  preferencesChanged: 'preferences:changed',
  telemetrySharingEnableForFeature: 'telemetry-sharing:enable-for-feature',
  deepLinkPrivacyOptInOpen: 'deep-link:privacy-opt-in-open',
  preferencesSynced: 'preferences:synced',
  activityChangedFiles: 'activity:changed-files',
  activityRevertFile: 'activity:revert-file',
  activityFileDiff: REMOTE_IPC_CHANNELS.activityFileDiff,
  activityTurnFileDiff: 'activity:turn-file-diff',
  trackedPlansList: 'tracked-plans:list',
  trackedPlansListWithSkipped: 'tracked-plans:list-with-skipped',
  trackedPlansGet: REMOTE_IPC_CHANNELS.trackedPlansGet,
  trackedPlansCreate: 'tracked-plans:create',
  trackedPlansUpdate: REMOTE_IPC_CHANNELS.trackedPlansUpdate,
  trackedPlansDelete: REMOTE_IPC_CHANNELS.trackedPlansDelete,
  trackedPlansSaveComments: 'tracked-plans:save-comments',
  trackedPlansGenerateDiagrams: 'tracked-plans:generate-diagrams',
  trackedPlansShare: 'tracked-plans:share',
  trackedPlansUnshare: 'tracked-plans:unshare',
  trackedPlansImport: 'tracked-plans:import',
  detectedPlansScan: 'detected-plans:scan',
  detectedPlansList: 'detected-plans:list',
  detectedPlansUpdate: 'detected-plans:update',
  detectedPlansUpdated: 'detected-plans:updated',
  trackedPlansRefreshComments: 'tracked-plans:refresh-comments',
  trackedPlansUpdated: REMOTE_IPC_CHANNELS.trackedPlansUpdated,
  trackedPlansFileVisibility: 'tracked-plans:file-visibility',
  runsShare: 'runs:share',
  runsShareEligibility: 'runs:share-eligibility',
  runsUnshare: 'runs:unshare',
  runsCommentsList: 'runs:comments:list',
  runsCommentsCreate: 'runs:comments:create',
  runsCommentsReply: 'runs:comments:reply',
  runsCommentsSetStatus: 'runs:comments:setStatus',
  runsCommentsMarkSeen: 'runs:comments:markSeen',
  runsCommentsUpdated: 'runs:comments:updated',
  worktreeSummaryLoad: 'worktree-summary:load',
  worktreeSummaryLoadBatch: 'worktree-summary:load-batch',
  worktreeSummaryRefresh: REMOTE_IPC_CHANNELS.worktreeSummaryRefresh,
  worktreeSummaryUpdated: REMOTE_IPC_CHANNELS.worktreeSummaryUpdated,
  worktreeSummaryGenerating: REMOTE_IPC_CHANNELS.worktreeSummaryGenerating,
  activityStopBgProcess: REMOTE_IPC_CHANNELS.activityStopBgProcess,
  activityStartOutputPolling: 'activity:start-output-polling',
  activityStopOutputPolling: 'activity:stop-output-polling',
  activityReadFullOutput: 'activity:read-full-output',
  activityReadTaskOutput: 'activity:read-task-output',
  activityListLiveBgTasks: 'activity:list-live-bg-tasks',
  activityLiveBgTasksChanged: 'activity:live-bg-tasks-changed',
  activityBgProcessOutput: 'activity:bg-process-output',
  activityReadWorkflowRun: 'activity:read-workflow-run',
  activityReadChatWorkflowRun: 'activity:read-chat-workflow-run',
  activityReadChatWorkflowAgentTranscript:
    'activity:read-chat-workflow-agent-transcript',
  activityReadWorkflowAgentTranscript:
    'activity:read-workflow-agent-transcript',
  repoBrowse: 'repo:browse',
  repoDefaultCloneDir: REMOTE_IPC_CHANNELS.repoDefaultCloneDir,
  repoListDefaultRepos: 'repo:list-default-repos',
  repoProbeCloneDestination: 'repo:probe-clone-destination',
  repoAddLocal: 'repo:add-local',
  repoAddRemote: 'repo:add-remote',
  repoInitLocal: 'repo:init-local',
  repoGetRemoteUrl: 'repo:get-remote-url',
  repoLinkRemote: 'repo:link-remote',
  repoBrowseDir: 'repo:browse-dir',
  worktreeCreate: REMOTE_IPC_CHANNELS.worktreeCreate,
  worktreeArchive: REMOTE_IPC_CHANNELS.worktreeArchive,
  worktreeActivityEntities: REMOTE_IPC_CHANNELS.worktreeActivityEntities,
  worktreeCheckRemovalAdmission: 'worktree:check-removal-admission',
  worktreeRecoveryList: REMOTE_IPC_CHANNELS.worktreeRecoveryList,
  worktreeEffectiveGet: 'worktree:effective-get',
  worktreeRecoveryResolve: REMOTE_IPC_CHANNELS.worktreeRecoveryResolve,
  worktreeRecoveryFinish: REMOTE_IPC_CHANNELS.worktreeRecoveryFinish,
  worktreeRecoverySetAside: REMOTE_IPC_CHANNELS.worktreeRecoverySetAside,
  worktreeDiscardDescribe: REMOTE_IPC_CHANNELS.worktreeDiscardDescribe,
  worktreeDiscard: REMOTE_IPC_CHANNELS.worktreeDiscard,
  workspaceDeleteDiscardDescribe:
    REMOTE_IPC_CHANNELS.workspaceDeleteDiscardDescribe,
  worktreeDiffStats: 'worktree:diff-stats',
  worktreeDiffStatsBatch: 'worktree:diff-stats-batch',
  worktreeHealthCheck: 'worktree:health-check',
  worktreeRenameBranch: 'worktree:rename-branch',
  worktreeSetTrackedBaseBranch: 'worktree:set-tracked-base-branch',
  worktreeScheduleTaskBranchNaming: 'worktree:schedule-task-branch-naming',
  worktreeListBranches: 'worktree:list-branches',
  homeListBranchTargets: 'home:list-branch-targets',
  homeDiscoverEnvironment: 'home:discover-environment',
  configurationComposerAdvisorEnvironment:
    'configuration-composer:advisor-environment',
  homeGetCoworkRoot: 'home:get-cowork-root',
  homeFileIndex: 'home:file-index',
  worktreeSwitchBranch: 'worktree:switch-branch',
  worktreeCreateBranch: 'worktree:create-branch',
  worktreeDiscover: 'worktree:discover',
  worktreeDiscoveryEvent: 'worktree:discovery-event',
  worktreeGitReady: 'worktree:git-ready',
  worktreeGitFailed: 'worktree:git-failed',
  worktreeNeedsRepair: 'worktree:needs-repair',
  worktreeBranchChanged: 'worktree:branch-changed',
  worktreesFileChanged: 'worktrees:file-changed',
  workspaceWorktreesUpdated: 'workspace:worktrees-updated',
  fileIndexGet: REMOTE_IPC_CHANNELS.fileIndexGet,
  fileTreeRoots: REMOTE_IPC_CHANNELS.fileTreeRoots,
  fileTreeDirectory: REMOTE_IPC_CHANNELS.fileTreeDirectory,
  fileTreeMutate: REMOTE_IPC_CHANNELS.fileTreeMutate,
  fileTreeWatchStart: 'file-tree:watch-start',
  fileTreeWatchStop: 'file-tree:watch-stop',
  fileTreeChanged: 'file-tree:changed',
  fileReferenceResolve: REMOTE_IPC_CHANNELS.fileReferenceResolve,
  worktreeImportAttachments: 'worktree:import-attachments',
  workspaceAddFromFolder: 'workspace:add-from-folder',
  workspaceCheckAddFromFolder: 'workspace:check-add-from-folder',
  workspaceAddFromRemote: REMOTE_IPC_CHANNELS.workspaceAddFromRemote,
  cloneJobsList: REMOTE_IPC_CHANNELS.cloneJobsList,
  cloneJobsBackground: 'clone-jobs:background',
  cloneJobsCancel: REMOTE_IPC_CHANNELS.cloneJobsCancel,
  cloneJobsDismiss: REMOTE_IPC_CHANNELS.cloneJobsDismiss,
  cloneJobsChanged: REMOTE_IPC_CHANNELS.cloneJobsChanged,
  workspaceCreateNew: 'workspace:create-new',
  workspaceConvertType: 'workspace:convert-type',
  workspaceReadDriftSummary: 'workspace:read-drift-summary',
  workspaceCreate: 'workspace:create',
  workspaceCreateTemporaryFromRepos: 'workspace:create-temporary-from-repos',
  workspaceCreateTemporaryWorktreeFromRepos:
    'workspace:create-temporary-worktree-from-repos',
  workspaceCreateTemporaryWorktreeFromWorkspaces:
    'workspace:create-temporary-worktree-from-workspaces',
  workspaceAddRepo: 'workspace:add-repo',
  workspaceRemoveRepo: 'workspace:remove-repo',
  workspaceInitGit: 'workspace:init-git',
  workspaceAttachOrigin: 'workspace:attach-origin',
  workspaceImportFromRepo: 'workspace:import-from-repo',
  workspaceCombineWorktreeWithWorkspace:
    'workspace:combine-worktree-with-workspace',
  workspaceListAdhocMultiRepoJoinOptions:
    'workspace:list-adhoc-multi-repo-join-options',
  workspaceCombineWorktreeWithExistingWorktree:
    'workspace:combine-worktree-with-existing-worktree',
  workspaceListExistingWorktreeJoinOptions:
    'workspace:list-existing-worktree-join-options',
  workspacePromoteTemporary: 'workspace:promote-temporary',
  workspaceSplitTemporaryPreview: 'workspace:split-temporary-preview',
  workspaceSplitTemporaryApproveDestructive:
    'workspace:split-temporary-approve-destructive',
  workspaceSplitTemporary: 'workspace:split-temporary',
  workspaceSplitTemporaryComplete: 'workspace:split-temporary-complete',
  workspaceReadSettingsData: 'workspace:read-settings-data',
  workspaceReadReadiness: 'workspace:read-readiness',
  workspaceSetArchiveRetention:
    REMOTE_IPC_CHANNELS.workspaceSetArchiveRetention,
  workspaceSetStartPage: 'workspace:set-start-page',
  workspaceSetPrivateMemory: 'workspace:set-private-memory',
  workspacePrivateMemoryChanged: 'workspace:private-memory-changed',
  startPageResolve: 'start-page:resolve',
  archivedContainersList: 'archived-containers:list',
  archivedContainersListChanges: 'archived-containers:list-changes',
  archivedContainersReadChangeDiff: 'archived-containers:read-change-diff',
  archivedContainersRefreshPullRequests:
    'archived-containers:refresh-pull-requests',
  archivedContainersListChats: 'archived-containers:list-chats',
  archivedContainersReadChat: 'archived-containers:read-chat',
  archivedContainersListExecutions: 'archived-containers:list-executions',
  archivedContainersListAttachments: 'archived-containers:list-attachments',
  archivedContainersListPlans: 'archived-containers:list-plans',
  archivedContainersReadExecution: 'archived-containers:read-execution',
  archivedContainersReadExecutionReport:
    'archived-containers:read-execution-report',
  archivedContainersReadExecutionStepLog:
    'archived-containers:read-execution-step-log',
  archivedContainersRestore: 'archived-containers:restore',
  archivedContainersDelete: 'archived-containers:delete',
  archivedContainersSetLocked: 'archived-containers:set-locked',
  archivedContainersChanged: 'archived-containers:changed',
  autoArchiveCompleted: 'auto-archive:completed',
  workspaceCreateWorktree: REMOTE_IPC_CHANNELS.workspaceCreateWorktree,
  workspaceRepairWorktree: 'workspace:repair-worktree',
  workspaceArchiveWorktree: REMOTE_IPC_CHANNELS.workspaceArchiveWorktree,
  workspaceDelete: REMOTE_IPC_CHANNELS.workspaceDelete,
  lifecycleJournalInspect: REMOTE_IPC_CHANNELS.lifecycleJournalInspect,
  lifecycleJournalQuarantine: REMOTE_IPC_CHANNELS.lifecycleJournalQuarantine,
  workspaceAddRepoToWorktree: 'workspace:add-repo-to-worktree',
  workspaceRemoveRepoFromWorktree: 'workspace:remove-repo-from-worktree',
  workspaceReferenceRepoStatusEvent: 'workspace:reference-repo-status-event',
  workspaceSourceChangesApplied: 'workspace:source-changes-applied',
  workspaceRequestReferenceRepoRefresh:
    'workspace:request-reference-repo-refresh',
  workspaceApplySourceChanges: 'workspace:apply-source-changes',
  projectSourceChangesApplied: 'project:source-changes-applied',
  projectApplySourceChanges: 'project:apply-source-changes',
  workspaceLoadClaudeMd: REMOTE_IPC_CHANNELS.workspaceLoadClaudeMd,
  workspaceSaveClaudeMd: REMOTE_IPC_CHANNELS.workspaceSaveClaudeMd,
  projectDelete: REMOTE_IPC_CHANNELS.projectDelete,
  projectSaveScripts: 'project:save-scripts',
  projectSaveDefaultPlugins: 'project:save-default-plugins',
  desktopSessionSnapshot: REMOTE_IPC_CHANNELS.desktopSessionSnapshot,
  desktopSessionSnapshotStale: REMOTE_IPC_CHANNELS.desktopSessionSnapshotStale,
  desktopSessionSnapshotInvalidate:
    REMOTE_IPC_CHANNELS.desktopSessionSnapshotInvalidate,
  deepLinkShareOpen: 'deep-link:share-open',
  deepLinkRemoteControlOpen: 'deep-link:remote-control-open',
  deepLinkBillingUnlocked: 'deep-link:billing-unlocked',
  modelLibraryWatch: 'model-library:watch',
  modelLibraryUnwatch: 'model-library:unwatch',
  modelLibraryChanged: 'model-library:changed',
  deepLinkSettingsOpen: 'deep-link:settings-open',
  deepLinkOrgProjectOpen: 'deep-link:org-project-open',
  deepLinkResolveShare: 'deep-link:resolve-share',
  deepLinkReportHandoffEvent: 'deep-link:report-handoff-event',
  workspaceUpdateMetadata: REMOTE_IPC_CHANNELS.workspaceUpdateMetadata,
  workspaceReorder: REMOTE_IPC_CHANNELS.workspaceReorder,
  worktreeReorder: REMOTE_IPC_CHANNELS.worktreeReorder,
  workspaceReadScripts: REMOTE_IPC_CHANNELS.workspaceReadScripts,
  workspaceMergeScripts: REMOTE_IPC_CHANNELS.workspaceMergeScripts,
  workspaceSaveDefaultPlugins: 'workspace:save-default-plugins',
  workspaceSaveScripts: 'workspace:save-scripts',
  workspaceSavePlanDetection: 'workspace:save-plan-detection',
  workspaceSaveRepoScripts: 'workspace:save-repo-scripts',
  scriptRun: REMOTE_IPC_CHANNELS.scriptRun,
  scriptStarted: REMOTE_IPC_CHANNELS.scriptStarted,
  scriptStop: REMOTE_IPC_CHANNELS.scriptStop,
  scriptCancelWorktreeSetup: 'script:cancel-worktree-setup',
  scriptLoadWorktreeRuns: 'script:load-worktree-runs',
  scriptReadRunLog: REMOTE_IPC_CHANNELS.scriptReadRunLog,
  scriptOutput: 'script:output',
  scriptComplete: REMOTE_IPC_CHANNELS.scriptComplete,
  scriptSourceInfo: 'script:source-info',
  projectSaveHooks: 'project:save-hooks',
  workspaceSaveHooks: 'workspace:save-hooks',
  workspaceSaveRepoHooks: 'workspace:save-repo-hooks',
  hookRun: REMOTE_IPC_CHANNELS.hookRun,
  hookStarted: REMOTE_IPC_CHANNELS.hookStarted,
  hookStop: REMOTE_IPC_CHANNELS.hookStop,
  hookLoadWorktreeRuns: 'hook:load-worktree-runs',
  hookChangePause: REMOTE_IPC_CHANNELS.hookChangePause,
  hookOutput: 'hook:output',
  hookComplete: REMOTE_IPC_CHANNELS.hookComplete,
  hookSourceInfo: 'hook:source-info',
  hookChatPluginDependenciesInspect: 'hook:chat-plugin-dependencies-inspect',
  recommendedPluginsInspect: 'recommended-plugins:inspect',
  recommendedPluginsApply: 'recommended-plugins:apply',
  hookSkippedPaused: 'hook:skipped-paused',
  worktreeSetPausedHooks: 'worktree:set-paused-hooks',
  worktreeSetHidden: REMOTE_IPC_CHANNELS.worktreeSetHidden,
  worktreeSetLabel: REMOTE_IPC_CHANNELS.worktreeSetLabel,
  worktreeSetPinned: 'worktree:set-pinned',
  worktreeSetBranchGrouping: 'worktree:set-branch-grouping',
  chatSendMessage: REMOTE_IPC_CHANNELS.chatSendMessage,
  chatGetContextUsage: 'chat:get-context-usage',
  chatGetState: REMOTE_IPC_CHANNELS.chatGetState,
  chatSearchTranscript: 'chat:search-transcript',
  chatCancelTranscriptSearch: 'chat:cancel-transcript-search',
  chatGetTranscriptPage: REMOTE_IPC_CHANNELS.chatGetTranscriptPage,
  chatReadToolOutput: 'chat:read-tool-output',
  chatReadImageBlock: 'chat:read-image-block',
  chatCancelToolOutput: 'chat:cancel-tool-output',
  chatReadVisual: REMOTE_IPC_CHANNELS.chatReadVisual,
  chatReadAttachmentPreview: 'chat:read-attachment-preview',
  chatReadDelegationPage: REMOTE_IPC_CHANNELS.chatReadDelegationPage,
  chatReadDelegationContent: REMOTE_IPC_CHANNELS.chatReadDelegationContent,
  chatReadDelegationBlocks: REMOTE_IPC_CHANNELS.chatReadDelegationBlocks,
  chatCommand: REMOTE_IPC_CHANNELS.chatCommand,
  chatStateChanged: 'chat:state-changed',
  chatSetStateScopes: 'chat:set-state-scopes',
  chatSetInterest: 'chat:set-interest',
  chatQueueUpdated: 'chat:queue-updated',
  chatQueueEdit: REMOTE_IPC_CHANNELS.chatQueueEdit,
  chatQueueCancel: REMOTE_IPC_CHANNELS.chatQueueCancel,
  chatQueueForce: REMOTE_IPC_CHANNELS.chatQueueForce,
  chatQueueSetEditLock: REMOTE_IPC_CHANNELS.chatQueueSetEditLock,
  chatQueueGetSnapshot: 'chat:queue-get-snapshot',
  chatCancel: REMOTE_IPC_CHANNELS.chatCancel,
  chatResumeStoppedTurn: 'chat:resume-stopped-turn',
  chatResetToPoint: 'chat:reset-to-point',
  chatTransientRetryCancel: 'chat:transient-retry-cancel',
  chatTransientRetryGetSnapshot: 'chat:transient-retry-get-snapshot',
  chatEvent: REMOTE_IPC_CHANNELS.chatEvent,
  chatEventOutputReset: 'chat:event-output-reset',
  chatWindowCommand: 'chat:window-command',
  chatLoadTabs: 'chat:load-tabs',
  chatFlushScope: 'chat:flush-scope',
  chatForkOpenWorktreeTabs: 'chat:fork-open-worktree-tabs',
  chatAdhocMigrateTabs: 'chat:adhoc-migrate-tabs',
  chatArchiveTab: 'chat:archive-tab',
  chatLoadArchives: 'chat:load-archives',
  chatReadArchive: 'chat:read-archive',
  chatRestoreArchive: 'chat:restore-archive',
  chatMarkArchiveRead: 'chat:mark-archive-read',
  chatMarkAllArchivesRead: 'chat:mark-all-archives-read',
  chatActiveSessions: 'chat:active-sessions',
  chatGenerateHandoffSummary: 'chat:generate-handoff-summary',
  chatForkCodexThread: 'chat:fork-codex-thread',
  chatSessionExport: 'chat:session-export',
  chatSessionCloudExportList: 'chat:session-cloud-export-list',
  chatSessionCloudExportDelete: 'chat:session-cloud-export-delete',
  chatSessionImportInspect: 'chat:session-import-inspect',
  chatSessionImport: 'chat:session-import',
  chatSessionImportDiscard: 'chat:session-import-discard',
  chatSessionImported: 'chat:session-imported',
  chatUpdatePlugins: 'chat:update-plugins',
  chatHookTabStarted: 'chat:hook-tab-started',
  chatHookQueueRemoved: 'chat:hook-queue-removed',
  chatTabDescriptionUpdated: 'chat:tab-description-updated',
  chatCancelQueuedHookChat: 'chat:cancel-queued-hook-chat',
  chatForceQueuedHookChat: 'chat:force-queued-hook-chat',
  chatSetQueuedHookChatInterfaceMode:
    'chat:set-queued-hook-chat-interface-mode',
  chatPreparePlanFileSystemInstruction:
    'chat:prepare-plan-file-system-instruction',
  chatDeferredToolsReloadCancel: 'chat:deferred-tools-reload-cancel',
  chatDeferredToolsReloadEvent: 'chat:deferred-tools-reload-event',
  codeReviewGet: 'code-review:get',
  codeReviewArm: 'code-review:arm',
  codeReviewGenerate: 'code-review:generate',
  codeReviewSaveComments: 'code-review:save-comments',
  codeReviewModalOpen: 'code-review:modal-open',
  codeReviewUpdated: 'code-review:updated',
  fileAnnotationsGet: 'file-annotations:get',
  fileAnnotationsSave: 'file-annotations:save',
  fileAnnotationsAppend: 'file-annotations:append',
  fileAnnotationsDismiss: 'file-annotations:dismiss',
  fileAnnotationsUpdated: 'file-annotations:updated',
  mcpAskUser: 'mcp:ask-user',
  mcpAnswerUser: 'mcp:answer-user',
  mcpDismissUser: 'mcp:dismiss-user',
  mcpExpireAskUser: 'mcp:expire-user',
  secretRequestSubmit: 'secret-request:submit',
  secretRequestDecline: 'secret-request:decline',
  agentSecretsList: 'agent-secrets:list',
  agentSecretsRevoke: 'agent-secrets:revoke',
  agentSecretsRestart: 'agent-secrets:restart',
  agentSecretsChanged: 'agent-secrets:changed',
  agentSecretsStorePasted: 'agent-secrets:store-pasted',
  approvalRequest: 'approval:request',
  approvalCancelled: 'approval:cancelled',
  approvalAutoResolved: 'approval:auto-resolved',
  approvalSecretInput: 'approval:secret-input',
  approvalRespond: 'approval:respond',
  approvalDismiss: 'approval:dismiss',
  approvalPendingRequests: 'approval:pending-requests',
  approvalModeSet: 'approval:mode-set',
  approvalResolvedDefault: 'approval:resolved-default',
  approvalRuleAdded: 'approval:rule-added',
  approvalRulesList: 'approval:rules-list',
  approvalRuleRemove: 'approval:rule-remove',
  approvalRuleAdd: 'approval:rule-add',
  planExitRequest: 'plan:exit-request',
  planModeToggle: 'plan:mode-toggle',
  chatCodexFastModeToggle: 'chat:codex-fast-mode-toggle',
  thinkingLevelToggle: 'thinking:level-toggle',
  chatModelChange: 'chat:model-change',
  listUsageLimitedIdleChats: 'usage-limited-chats:list',
  resumeUsageLimitedChats: 'usage-limited-chats:resume',
  listUsageLimitedIdleSessions: 'usage-limited-sessions:list',
  getResumeQueue: 'resume-queue:get',
  enqueueResumeQueue: 'resume-queue:enqueue',
  controlResumeQueue: 'resume-queue:control',
  resumeQueueChanged: 'resume-queue:changed',
  resumeUsageLimitedSessions: 'usage-limited-sessions:resume',
  chatProjectCheckFolder: 'chat-project:check-folder',
  chatProjectRollbackUnstartedSend: 'chat-project:rollback-unstarted-send',
  chatProjectRevealFolderLocation: 'chat-project:reveal-folder-location',
  chatProjectList: 'chat-project:list',
  chatProjectEnsureOrgDefaultCowork: 'chat-project:ensure-org-default-cowork',
  chatProjectGetOrgDefaultCoworkEligibility:
    'chat-project:get-org-default-cowork-eligibility',
  chatProjectBlueprintsList: 'chat-project:blueprints-list',
  chatProjectBlueprintsRefresh: 'chat-project:blueprints-refresh',
  chatProjectSharedTemplatesList: 'chat-project:shared-templates-list',
  chatProjectCreateOrgCowork: 'chat-project:create-org-cowork',
  chatProjectCreate: 'chat-project:create',
  chatProjectCreateFromTemplate: 'chat-project:create-from-template',
  chatProjectTemplateBuild: 'chat-project:template-build',
  chatProjectTemplateShareGet: 'chat-project:template-share-get',
  chatProjectTemplateSharePublish: 'chat-project:template-share-publish',
  chatProjectTemplatePackageAnalyze: 'chat-project:template-package-analyze',
  chatProjectTemplatePackageCancelAnalysis:
    'chat-project:template-package-cancel-analysis',
  chatProjectTemplatePackageCommit: 'chat-project:template-package-commit',
  chatProjectTemplatePackageReadiness:
    'chat-project:template-package-readiness',
  chatProjectTemplateShareRevoke: 'chat-project:template-share-revoke',
  chatProjectUpdate: 'chat-project:update',
  chatProjectDelete: 'chat-project:delete',
  chatProjectLoadClaudeMd: 'chat-project:load-claude-md',
  chatProjectSaveClaudeMd: 'chat-project:save-claude-md',
  chatSearchCatalog: 'chat-search:catalog',
  chatSearchQuery: 'chat-search:query',
  chatSearchUpdated: 'chat-search:updated',
  standaloneChatInit: 'standalone-chat:init',
  standaloneChatList: 'standalone-chat:list',
  standaloneChatReadArchive: 'standalone-chat:read-archive',
  standaloneChatResumeArchive: 'standalone-chat:resume-archive',
  standaloneChatMetaUpdated: 'standalone-chat:meta-updated',
  sidebarItemGroupsList: 'sidebar-item-groups:list',
  sidebarItemGroupsCreate: REMOTE_IPC_CHANNELS.sidebarItemGroupsCreate,
  sidebarItemGroupsUpdate: REMOTE_IPC_CHANNELS.sidebarItemGroupsUpdate,
  sidebarItemGroupsUngroup: REMOTE_IPC_CHANNELS.sidebarItemGroupsUngroup,
  sidebarItemGroupsMoveItem: REMOTE_IPC_CHANNELS.sidebarItemGroupsMoveItem,
  sidebarItemGroupsMoveGroup: REMOTE_IPC_CHANNELS.sidebarItemGroupsMoveGroup,
  sidebarItemGroupsChanged: 'sidebar-item-groups:changed',
  workEntryAutoDeleteList: 'work-entry-auto-delete:list',
  workEntryAutoDeleteDisarm: 'work-entry-auto-delete:disarm',
  workEntryAutoDeleteResolveBranch: 'work-entry-auto-delete:resolve-branch',
  workEntryAutoDeleteChanged: 'work-entry-auto-delete:changed',
  workEntriesList: REMOTE_IPC_CHANNELS.workEntriesList,
  workEntriesListArchived: REMOTE_IPC_CHANNELS.workEntriesListArchived,
  workEntriesCreate: REMOTE_IPC_CHANNELS.workEntriesCreate,
  workEntriesUpdate: 'work-entries:update',
  workEntriesReorder: 'work-entries:reorder',
  workEntriesDelete: REMOTE_IPC_CHANNELS.workEntriesDelete,
  workEntriesResolveChat: 'work-entries:resolve-chat',
  settingsClaudeAuthStatus: REMOTE_IPC_CHANNELS.settingsClaudeAuthStatus,
  settingsCodexAuthStatus: REMOTE_IPC_CHANNELS.settingsCodexAuthStatus,
  settingsProviderCarryover: 'settings:provider-carryover',
  settingsGitHubCliStatus: 'settings:github-cli-status',
  settingsStarSourceRepository:
    REMOTE_IPC_CHANNELS.settingsStarSourceRepository,
  settingsGitHubPermissions: 'settings:github-permissions',
  settingsLoadGitHubPat: 'settings:load-github-pat',
  settingsSaveGitHubPat: 'settings:save-github-pat',
  settingsRefreshGitHubCredentials: 'settings:refresh-github-credentials',
  settingsLoadLinearToken: 'settings:load-linear-token',
  settingsSaveLinearToken: 'settings:save-linear-token',
  settingsValidateLinearToken: 'settings:validate-linear-token',
  modelGatewayLoadCredential: 'model-gateway:load-credential',
  modelGatewaySaveCredential: 'model-gateway:save-credential',
  modelGatewayValidateCredential: 'model-gateway:validate-credential',
  modelGatewayCredentialChanged: 'model-gateway:credential-changed',
  localModelGatewayRead: 'local-model-gateway:read',
  localModelGatewayUpdate: 'local-model-gateway:update',
  localModelGatewayConnect: 'local-model-gateway:connect',
  localModelGatewayChanged: 'local-model-gateway:changed',
  localModelGatewayMigrationConflict: 'local-model-gateway:migration-conflict',
  localModelGatewayMigrationChoiceRead:
    'local-model-gateway:migration-choice-read',
  localModelGatewayMigrationChoose: 'local-model-gateway:migration-choose',
  modelGatewayDeviceUseRead: 'model-gateway-device-use:read',
  modelGatewayDeviceUseSet: 'model-gateway-device-use:set',
  modelGatewayDeviceUseChanged: 'model-gateway-device-use:changed',
  settingsLoadCanopyCloudAccount: 'settings:load-canopy-cloud-account',
  canopyCloudAccountChanged: 'canopy-cloud:account-changed',
  settingsCanopyCloudSessionStatusChanged:
    'settings:canopy-cloud-session-status-changed',
  settingsGetCanopyCloudBaseUrl: 'settings:get-canopy-cloud-base-url',
  settingsOpenAuthenticatedCloudPage: 'settings:open-authenticated-cloud-page',
  settingsLoadCanopyCloudAiCredits: 'settings:load-canopy-cloud-ai-credits',
  settingsLoadCanopyCloudEntitlements:
    'settings:load-canopy-cloud-entitlements',
  settingsLoadCloudReleaseNotes: 'settings:load-cloud-release-notes',
  settingsLoadCloudDigestPreferences: 'settings:load-cloud-digest-preferences',
  settingsSaveCloudDigestPreferences: 'settings:save-cloud-digest-preferences',
  settingsLoadInstallUpdateEmailPreference:
    REMOTE_IPC_CHANNELS.settingsLoadInstallUpdateEmailPreference,
  settingsSaveInstallUpdateEmailPreference:
    REMOTE_IPC_CHANNELS.settingsSaveInstallUpdateEmailPreference,
  settingsLoadArtifactShareEmailPreference:
    REMOTE_IPC_CHANNELS.settingsLoadArtifactShareEmailPreference,
  settingsSaveArtifactShareEmailPreference:
    REMOTE_IPC_CHANNELS.settingsSaveArtifactShareEmailPreference,
  canopyCloudMobileActivationLoad: 'canopy-cloud:mobile-activation-load',
  settingsLoadNativeAiCreditsAvailability:
    'settings:load-native-ai-credits-availability',
  settingsLoadCanopyCloudApiKey: 'settings:load-canopy-cloud-api-key',
  secureStorageRecheck: 'secure-storage:recheck',
  settingsSaveCanopyCloudApiKey: 'settings:save-canopy-cloud-api-key',
  settingsClearCanopyCloudApiKey: 'settings:clear-canopy-cloud-api-key',
  settingsStartCanopyCloudOAuthLogin: 'settings:start-canopy-cloud-oauth-login',
  settingsCancelCanopyCloudOAuthLogin:
    'settings:cancel-canopy-cloud-oauth-login',
  settingsCanopyCloudSignInMethods: 'settings:canopy-cloud-sign-in-methods',
  settingsCanopyCloudSignInStep: 'settings:canopy-cloud-sign-in-step',
  settingsDisconnectCanopyCloudAccount:
    'settings:disconnect-canopy-cloud-account',
  settingsResetUnreadableCanopyCloudAccount:
    'settings:reset-unreadable-canopy-cloud-account',
  settingsStartCanopyGuestSession: 'settings:start-canopy-guest-session',
  settingsValidateCanopyCloudApiKey: 'settings:validate-canopy-cloud-api-key',
  settingsRefreshCanopyCloudEnforcedSettings:
    'settings:refresh-canopy-cloud-enforced-settings',
  settingsSearchLinearIssues: 'settings:search-linear-issues',
  issueTrackerSearchIssues: 'issue-tracker:search-issues',
  issueTrackerListConnections: 'issue-tracker:list-connections',
  issueTrackerConnectSite: 'issue-tracker:connect-site',
  issueTrackerDisconnectSite: 'issue-tracker:disconnect-site',
  feedbackDiagnosticsPrepare: 'feedback:diagnostics-prepare',
  feedbackDiagnosticsRead: 'feedback:diagnostics-read',
  feedbackDiagnosticsSave: 'feedback:diagnostics-save',
  feedbackDiagnosticsRelease: 'feedback:diagnostics-release',
  feedbackReportSubmit: 'feedback:report-submit',
  feedbackDiagnosticsCapabilities: 'feedback:diagnostics-capabilities',
  feedbackCrashReportAvailability: 'feedback:crash-report-availability',
  feedbackPrepare: 'feedback:prepare',
  feedbackSubmit: 'feedback:submit',
  turnFeedbackRate: REMOTE_IPC_CHANNELS.turnFeedbackRate,
  turnFeedbackDetail: REMOTE_IPC_CHANNELS.turnFeedbackDetail,
  turnFeedbackClear: REMOTE_IPC_CHANNELS.turnFeedbackClear,
  turnFeedbackList: REMOTE_IPC_CHANNELS.turnFeedbackList,
  orgMemoryFeedbackSubmit: 'org-memory:feedback-submit',
  orgMemoryFeedbackGet: 'org-memory:feedback-get',
  cliGetStatus: 'cli:get-status',
  cliInstallToPath: 'cli:install-to-path',
  cliUninstallFromPath: 'cli:uninstall-from-path',
  updateCheck: 'update:check',
  updateCheckVersion: 'update:check-version',
  updateListVersions: 'update:list-versions',
  updateDownload: 'update:download',
  updateInstall: 'update:install',
  updateSchedule: 'update:schedule',
  updateCancelScheduled: 'update:cancel-scheduled',
  updateOpenSystemUpdater: 'update:open-system-updater',
  updateGetLinuxPackageStatus: 'update:get-linux-package-status',
  updateReportBusy: 'update:report-busy',
  updateGetVersion: 'update:get-version',
  updateGetDependencyVersions: 'update:get-dependency-versions',
  updateGetState: 'update:get-state',
  updateEvent: 'update:event',
  telemetrySyncGetStatus: 'telemetry-sync:get-status',
  telemetrySyncSyncNow: 'telemetry-sync:sync-now',
  telemetrySyncRecordActivity: 'telemetry-sync:record-activity',
  telemetrySyncStatusEvent: 'telemetry-sync:status-event',
  observabilityLoadSnapshot: 'observability:load-snapshot',
  observabilityLoadHistory: 'observability:load-history',
  observabilityLoadTranscript: 'observability:load-transcript',
  observabilityLoadUsageTimeseries: 'observability:load-usage-timeseries',
  observabilityLoadUsageMetrics: 'observability:load-usage-metrics',
  observabilityLoadUsageMetricsView: 'observability:load-usage-metrics-view',
  observabilityLoadUsageTabSummary: 'observability:load-usage-tab-summary',
  observabilityRefreshUsage: 'observability:refresh-usage',
  observabilityRecordDesktopInstrumentationInitFailure:
    'observability:record-desktop-instrumentation-init-failure',
  observabilityRecordRendererSummary: 'observability:record-renderer-summary',
  observabilityGetPostHogAnonymousId: 'observability:get-posthog-anonymous-id',
  observabilityGetPostHogEmailDomain: 'observability:get-posthog-email-domain',
  observabilityPostHogEmailDomainUpdate:
    'observability:posthog-email-domain-update',
  observabilityGetPostHogSession: 'observability:get-posthog-session',
  observabilityReportPostHogSessionRotation:
    'observability:report-posthog-session-rotation',
  observabilityPostHogSessionUpdate: 'observability:posthog-session-update',
  observabilityGetUsageDataPolicy: 'observability:get-usage-data-policy',
  observabilityUsageDataPolicyChanged:
    'observability:usage-data-policy-changed',
  observabilityEvent: 'observability:event',
  githubCreatePr: 'github:create-pr',
  githubRequestRefresh: REMOTE_IPC_CHANNELS.githubRequestRefresh,
  githubRequestFastRefresh: 'github:request-fast-refresh',
  githubRequestKnownPrFastRefresh: 'github:request-known-pr-fast-refresh',
  githubSetForegroundWorktree: 'github:set-foreground-worktree',
  githubPrStatusEvent: 'github:pr-status-event',
  githubDependentBaseBranchesUpdated: 'github:dependent-base-branches-updated',
  githubRateLimitEvent: 'github:rate-limit-event',
  githubPrCreationProgress: 'github:pr-creation-progress',
  githubGenerateCommitMessages: 'github:generate-commit-messages',
  githubCancelGitAction: 'github:cancel-git-action',
  githubCommitAndPush: REMOTE_IPC_CHANNELS.githubCommitAndPush,
  githubCommitPushProgress: 'github:commit-push-progress',
  githubPushOnly: REMOTE_IPC_CHANNELS.githubPushOnly,
  githubPull: REMOTE_IPC_CHANNELS.githubPull,
  githubMergeLocalBranches: 'github:merge-local-branches',
  githubMergePr: 'github:merge-pr',
  githubMergePrProgress: 'github:merge-pr-progress',
  githubClosePr: 'github:close-pr',
  githubReopenPr: 'github:reopen-pr',
  githubReplacePrLabels: 'github:replace-pr-labels',
  githubRequestPrReviewers: 'github:request-pr-reviewers',
  githubStartMergeConflictResolution: 'github:start-merge-conflict-resolution',
  githubStartPrCommentTriage: 'github:start-pr-comment-triage',
  githubStartCiCheckFix: 'github:start-ci-check-fix',
  githubUpdatePrBaseBranch: 'github:update-pr-base-branch',
  githubListUserRepos: 'github:list-user-repos',
  githubResolvePullRequest: 'github:resolve-pull-request',
  githubListPullRequests: 'github:list-pull-requests',
  githubSearchPullRequests: 'github:search-pull-requests',
  githubGetRepoSlug: 'github:get-repo-slug',
  githubSplitPrPlan: 'github:split-pr-plan',
  githubSplitPrCancel: 'github:split-pr-cancel',
  githubSplitPrDiscard: 'github:split-pr-discard',
  githubSplitPrProgress: 'github:split-pr-progress',
  githubSplitPrGetMap: 'github:split-pr-get-map',
  githubSplitWorkflowStart: 'github:split-workflow-start',
  githubSplitWorkflowApprove: 'github:split-workflow-approve',
  githubSplitWorkflowExit: 'github:split-workflow-exit',
  githubSplitLockEvent: 'github:split-lock-event',
  githubSplitLockState: 'github:split-lock-state',
  githubGetMergeQueue: 'github:get-merge-queue',
  githubGetPrState: 'github:get-pr-state',
  worktreeDetectApps: 'worktree:detect-apps',
  worktreeRefreshDetectedApps: 'worktree:refresh-detected-apps',
  worktreeOpenIn: 'worktree:open-in',
  worktreeGetPath: REMOTE_IPC_CHANNELS.worktreeGetPath,
  worktreeListRepoEntries: REMOTE_IPC_CHANNELS.worktreeListRepoEntries,
  fileShowInFinder: 'file:show-in-finder',
  fileOpenExternal: 'file:open-external',
  chatLinkOpenInDefaultApp: 'chat-link:open-in-default-app',
  fileReadPreview: 'file:read-preview',
  fileReadContent: REMOTE_IPC_CHANNELS.fileReadContent,
  fileReadDocumentBytes: 'file:read-document-bytes',
  fileReadRange: 'file:read-range',
  fileSaveContent: REMOTE_IPC_CHANNELS.fileSaveContent,
  modelRegistryGet: REMOTE_IPC_CHANNELS.modelRegistryGet,
  providerUsageLimitsGet: 'provider-usage:limits-get',
  providerUsageLoad: REMOTE_IPC_CHANNELS.providerUsageLoad,
  providerUsageRefresh: REMOTE_IPC_CHANNELS.providerUsageRefresh,
  modelRegistryUpdated: 'model-registry:updated',
  aiGatewayModelCatalogRetry: 'ai-gateway-model-catalog:retry',
  harnessAssignmentsLoad: 'model-harness-assignments:load',
  harnessAssignmentsSet: 'model-harness-assignments:set',
  harnessAssignmentsReset: 'model-harness-assignments:reset',
  agentsList: 'agents:list',
  agentsGet: 'agents:get',
  agentsSave: 'agents:save',
  agentsDelete: 'agents:delete',
  agentsImportShared: 'agents:import-shared',
  agentsImportReadiness: 'agents:import-readiness',
  agentsPublicImportReadiness: 'agents:public-import-readiness',
  agentsPackageAnalyze: 'agents:package-analyze',
  agentsPackageCancelAnalysis: 'agents:package-cancel-analysis',
  agentsPackageCommit: 'agents:package-commit',
  agentsDetectPublic: 'agents:detect-public',
  agentsImportPublic: 'agents:import-public',
  agentsUninstallPublic: 'agents:uninstall-public',
  agentsSharedList: 'agents:shared:list',
  agentsSharedGet: 'agents:shared:get',
  agentsSharedCreate: 'agents:shared:create',
  agentsSharedUpdate: 'agents:shared:update',
  agentsSharedDelete: 'agents:shared:delete',
  agentsPublicSharePublish: 'agents:public-share:publish',
  agentsPublicShareRevoke: 'agents:public-share:revoke',
  agentsChanged: 'agents:changed',
  resourceMonitorGetSnapshot: 'resource-monitor:get-snapshot',
  resourceMonitorSnapshot: 'resource-monitor:snapshot',
  memoryDiagnosticsGetStatus: 'memory-diagnostics:get-status',
  crashReportsPending: 'crash-reports:pending',
  crashReportsDecide: 'crash-reports:decide',
  memoryDiagnosticsCreateReport: 'memory-diagnostics:create-report',
  memoryDiagnosticsRevealReport: 'memory-diagnostics:reveal-report',
  wakeLockGetState: 'wake-lock:get-state',
  wakeLockStateChanged: 'wake-lock:state-changed',
  ollamaGetState: 'ollama:get-state',
  ollamaRefreshModels: 'ollama:refresh-models',
  ollamaPullModel: 'ollama:pull-model',
  ollamaDeleteModel: 'ollama:delete-model',
  ollamaSetConfiguration: 'ollama:set-configuration',
  ollamaTestConnection: 'ollama:test-connection',
  ollamaRedetectInstallation: 'ollama:redetect-installation',
  ollamaBrowseInstallation: 'ollama:browse-installation',
  ollamaInstall: 'ollama:install',
  ollamaInstallProgress: 'ollama:install-progress',
  ollamaStatus: 'ollama:status',
  ollamaPullProgress: 'ollama:pull-progress',
  gitExecutableStatus: 'git-executable:status',
  gitExecutableRedetect: 'git-executable:redetect',
  gitExecutableBrowse: 'git-executable:browse',
  gitExecutableInstallWinget: 'git-executable:install-winget',
  gitExecutableInstallXcode: 'git-executable:install-xcode',
  gitExecutableInstallProgress: 'git-executable:install-progress',
  osNotificationShow: 'os-notification:show',
  osNotificationOptIn: 'os-notification:opt-in',
  osNotificationOpenSystemSettings: 'os-notification:open-system-settings',
  osNotificationClicked: 'os-notification:clicked',
  osNotificationClosed: 'os-notification:closed',
  osNotificationClose: 'os-notification:close',
  activationCampaignNavigate: 'activation-campaign:navigate',
  voiceIsSupported: 'voice:is-supported',
  voiceResetSupport: 'voice:reset-support',
  voiceGetMicrophoneAccess: 'voice:get-microphone-access',
  voiceRequestSystemAccess: 'voice:request-system-access',
  voiceStart: 'voice:start',
  voicePushAudio: 'voice:push-audio',
  voiceStop: 'voice:stop',
  voiceCancel: 'voice:cancel',
  voiceEvent: 'voice:event',
  voiceOpenSettings: 'voice:open-settings',
  voiceSpeechModelStatus: 'voice:speech-model-status',
  voiceSpeechModelInstall: 'voice:speech-model-install',
  voiceSpeechModelCancel: 'voice:speech-model-cancel',
  voiceSpeechModelRemove: 'voice:speech-model-remove',
  voiceModel: 'voice:voice-model',
  voiceReadAloud: 'voice:read-aloud',
  voiceReadAloudEvent: 'voice:read-aloud-event',
  voiceCallSignal: 'voice-call:signal',
  voiceCallEvent: 'voice-call:event',
  voiceCallLocal: 'voice-call:local',
  voiceCallLocalEvent: 'voice-call:local-event',
  voiceCallLocalMedia: 'voice-call:local-media',
  voiceCallLocalMediaEvent: 'voice-call:local-media-event',
  scriptActionsList: REMOTE_IPC_CHANNELS.scriptActionsList,
  scriptActionsRescan: REMOTE_IPC_CHANNELS.scriptActionsRescan,
  scriptActionsReview: REMOTE_IPC_CHANNELS.scriptActionsReview,
  scriptActionsSetShortcut: REMOTE_IPC_CHANNELS.scriptActionsSetShortcut,
  scriptActionsSetPinned: REMOTE_IPC_CHANNELS.scriptActionsSetPinned,
  scriptActionsEnableShellAliasScan:
    REMOTE_IPC_CHANNELS.scriptActionsEnableShellAliasScan,
  scriptActionsReceipt: REMOTE_IPC_CHANNELS.scriptActionsReceipt,
  scriptActionsChanged: REMOTE_IPC_CHANNELS.scriptActionsChanged,
  scriptActionsFound: 'script-actions:found',
  terminalSpawn: REMOTE_IPC_CHANNELS.terminalSpawn,
  terminalRestore: REMOTE_IPC_CHANNELS.terminalRestore,
  terminalAttach: REMOTE_IPC_CHANNELS.terminalAttach,
  terminalWrite: REMOTE_IPC_CHANNELS.terminalWrite,
  terminalResize: REMOTE_IPC_CHANNELS.terminalResize,
  terminalKill: REMOTE_IPC_CHANNELS.terminalKill,
  terminalLoadWorktreeState: REMOTE_IPC_CHANNELS.terminalLoadWorktreeState,
  terminalSaveWorktreeState: REMOTE_IPC_CHANNELS.terminalSaveWorktreeState,
  terminalList: REMOTE_IPC_CHANNELS.terminalList,
  terminalListProfiles: 'terminal:list-profiles',
  terminalTaskSpawn: 'terminal:task-spawn',
  terminalTaskWrite: 'terminal:task-write',
  terminalTaskResize: 'terminal:task-resize',
  terminalTaskKill: 'terminal:task-kill',
  terminalTaskList: 'terminal:task-list',
  terminalTaskReadOutput: 'terminal:task-read-output',
  terminalGetSettings: 'terminal:get-settings',
  terminalUpdateSettings: 'terminal:update-settings',
  terminalWindowConnect: 'terminal:window-connect',
  terminalWindowRoute: 'terminal:window-route',
  terminalWindowRelease: 'terminal:window-release',
  terminalOutputProgress: 'terminal:output-progress',
  panelLayoutLoad: 'panel-layout:load',
  panelLayoutSave: 'panel-layout:save',
  panelLayoutDelete: 'panel-layout:delete',
  panelLayoutLoadMode: 'panel-layout:load-mode',
  panelLayoutSaveMode: 'panel-layout:save-mode',
  panelLayoutSaveDefault: 'panel-layout:save-default',
  panelLayoutLoadDefault: 'panel-layout:load-default',
  workspaceNotesList: 'workspace-items:list-notes',
  workspaceNotesRead: 'workspace-items:read-note',
  workspaceNotesSave: 'workspace-items:save-note',
  workspaceNotesDelete: 'workspace-items:delete-note',
  workspacePromptsList: 'workspace-items:list-prompts',
  workspacePromptsRead: 'workspace-items:read-prompt',
  workspacePromptsReadByPath: 'workspace-items:read-prompt-by-path',
  workspacePromptsSave: 'workspace-items:save-prompt',
  workspacePromptsDelete: 'workspace-items:delete-prompt',
  workspaceAttachmentsList: 'workspace-items:list-attachments',
  workspaceAttachmentsImport: 'workspace-items:import-attachments',
  workspaceAttachmentsDelete: 'workspace-items:delete-attachment',
  workspaceAttachmentsDiscardDraft: 'workspace-items:discard-draft-attachments',
  workspaceAttachmentsRollbackPromoted:
    'workspace-items:rollback-promoted-attachments',
  terminalOutput: REMOTE_IPC_CHANNELS.terminalOutput,
  terminalSpawned: 'terminal:spawned',
  terminalExit: REMOTE_IPC_CHANNELS.terminalExit,
  terminalRunningChanged: REMOTE_IPC_CHANNELS.terminalRunningChanged,
  claudeTerminalLaunch: 'claude-terminal:launch',
  claudeTerminalCleanup: 'claude-terminal:cleanup',
  claudeTerminalGetState: 'claude-terminal:get-state',
  claudeTerminalInterrupt: 'claude-terminal:interrupt',
  claudeTerminalSyncTranscript: 'claude-terminal:sync-transcript',
  claudeTerminalStateChanged: 'claude-terminal:state-changed',
  claudeTerminalScheduledPrompt: 'claude-terminal:scheduled-prompt',
  claudeTerminalSyncCompleted: 'claude-terminal:sync-completed',
  claudeTerminalError: 'claude-terminal:error',
  codexLoginStart: REMOTE_IPC_CHANNELS.codexLoginStart,
  codexLoginCancel: REMOTE_IPC_CHANNELS.codexLoginCancel,
  codexLoginRetryVerification: REMOTE_IPC_CHANNELS.codexLoginRetryVerification,
  codexLoginOpenBrowser: 'codex-login:open-browser',
  codexLoginState: REMOTE_IPC_CHANNELS.codexLoginState,
  authTerminalStart: REMOTE_IPC_CHANNELS.authTerminalStart,
  authTerminalWrite: REMOTE_IPC_CHANNELS.authTerminalWrite,
  authTerminalResize: 'auth-terminal:resize',
  authTerminalStop: REMOTE_IPC_CHANNELS.authTerminalStop,
  authTerminalOutput: REMOTE_IPC_CHANNELS.authTerminalOutput,
  authTerminalExit: REMOTE_IPC_CHANNELS.authTerminalExit,
  browserProfiles: 'browser:profiles',
  browserSwitchProfile: 'browser:switch-profile',
  browserCreate: 'browser:create',
  browserDestroy: 'browser:destroy',
  browserDisposeLiveView: 'browser:dispose-live-view',
  browserLoadWorktreeState: 'browser:load-worktree-state',
  browserSaveWorktreeState: 'browser:save-worktree-state',
  browserSetActive: 'browser:set-active',
  browserSetBounds: 'browser:set-bounds',
  browserSetVisible: 'browser:set-visible',
  overlayLayerSetBounds: 'overlay-layer:set-bounds',
  overlayLayerFocus: 'overlay-layer:focus',
  browserNavigate: 'browser:navigate',
  browserBack: 'browser:back',
  browserForward: 'browser:forward',
  browserReload: 'browser:reload',
  browserStop: 'browser:stop',
  browserFindInPage: 'browser:find-in-page',
  browserStopFindInPage: 'browser:stop-find-in-page',
  browserSetTheme: 'browser:set-theme',
  browserSetPickMode: 'browser:set-pick-mode',
  browserOpenLink: 'browser:open-link',
  browserReportLinkBrowserTarget: 'browser:report-link-browser-target',
  browserResolveOpenLinkRequest: 'browser:resolve-open-link-request',
  browserGetDefaultRegistrationStatus:
    'browser:get-default-registration-status',
  browserDefaultRegistrationStatusChanged:
    'browser:default-registration-status-changed',
  browserOpenExternal: 'browser:open-external',
  browserGetConsole: 'browser:get-console',
  browserGetNetwork: 'browser:get-network',
  browserScreenshot: 'browser:screenshot',
  browserInputSnapshot: 'browser:input-snapshot',
  browserInspect: 'browser:inspect',
  browserGetDialog: 'browser:get-dialog',
  browserHandleDialog: 'browser:handle-dialog',
  browserAutomation: 'browser:automation',
  browserStartRecording: 'browser:start-recording',
  browserStopRecording: 'browser:stop-recording',
  browserClearRecording: 'browser:clear-recording',
  browserGetRecording: 'browser:get-recording',
  browserEvent: 'browser:event',
  browserListTransfers: 'browser:list-transfers',
  browserTransferCommand: 'browser:transfer-command',
  browserSaveDownload: 'browser:save-download',
  browserAnswerFileChooser: 'browser:answer-file-chooser',
  browserGetFileChooser: 'browser:get-file-chooser',
  browserGetPrintRequest: 'browser:get-print-request',
  browserAnswerPrintRequest: 'browser:answer-print-request',
  browserGetAuthRequest: 'browser:get-auth-request',
  browserAnswerAuthRequest: 'browser:answer-auth-request',
  browserAnswerCertificateRequest: 'browser:answer-certificate-request',
  browserSavePdf: 'browser:save-pdf',
  organizationCapabilitiesGetLayer: 'organization-capabilities:get-layer',
  organizationCapabilitiesLayerChanged:
    'organization-capabilities:layer-changed',
  organizationSuggestedBotsList: 'organization-suggested-bots:list',
  organizationSuggestedBotsChanged: 'organization-suggested-bots:changed',
  recommendedConnectorsList: 'recommended-connectors:list',
  recommendedConnectorsDismiss: 'recommended-connectors:dismiss',
  recommendedConnectorsUseHere: 'recommended-connectors:use-here',
  botProposalGet: 'bots:proposal-get',
  botProposalAnswer: 'bots:proposal-answer',
  botDecisionOverride: 'bots:decision-override',
  botApprovalsList: 'bots:approvals-list',
  botApprovalsAnswer: 'bots:approvals-answer',
  botApprovalsChanged: 'bots:approvals-changed',
  botRulesList: 'bots:rules-list',
  botRulesRemove: 'bots:rules-remove',
  botRulesChanged: 'bots:rules-changed',
  botWorkList: 'bots:work:list',
  botWorkApply: 'bots:work:apply',
  botWorkOpenPanel: 'bots:work:open-panel',
  botWorkPanelOpen: 'bots:work:panel-open',
  botDecisionsList: 'bots:decisions:list',
  botDecisionsAnswer: 'bots:decisions:answer',
  botDecisionsReadArtifact: 'bots:decisions:read-artifact',
  botSignInsList: 'bots:sign-ins:list',
  botSignInsResolve: 'bots:sign-ins:resolve',
  botSignInNeeded: 'bots:sign-in-needed',
  botsList: REMOTE_IPC_CHANNELS.botsList,
  botsArchive: REMOTE_IPC_CHANNELS.botsArchive,
  botsArchiveProgress: REMOTE_IPC_CHANNELS.botsArchiveProgress,
  botsUnarchive: REMOTE_IPC_CHANNELS.botsUnarchive,
  botsTriggersRead: REMOTE_IPC_CHANNELS.botsTriggersRead,
  botsSchedulesRead: REMOTE_IPC_CHANNELS.botsSchedulesRead,
  botWorkRead: REMOTE_IPC_CHANNELS.botWorkRead,
  botModeRead: REMOTE_IPC_CHANNELS.botModeRead,
  botSignInsRead: REMOTE_IPC_CHANNELS.botSignInsRead,
  botSignInsAnswer: REMOTE_IPC_CHANNELS.botSignInsAnswer,
  slackInterestListTerms: REMOTE_IPC_CHANNELS.slackInterestListTerms,
  slackInterestRemoveTerm: REMOTE_IPC_CHANNELS.slackInterestRemoveTerm,
  botsChanged: 'bots:changed',
  botsCreate: 'bots:create',
  botsMigrateLegacyTask: 'bots:migrate-legacy-task',
  botsLegacyTaskMigrationState: 'bots:legacy-task-migration-state',
  botsLegacyTaskMigrations: 'bots:legacy-task-migrations',
  botsEdit: 'bots:edit',
  botsDelete: 'bots:delete',
  botsSettingsLoad: 'bots:settings:load',
  botsSettingsSave: 'bots:settings:save',
  botsGmailStatusRead: 'bots:gmail-status:read',
  botsGmailStatusCheck: 'bots:gmail-status:check',
  botsGenerateAvatar: 'bots:generate-avatar',
  botsGenerateAvatarCancel: 'bots:generate-avatar:cancel',
  botsShareGetState: 'bots:share:get-state',
  botsSharePublish: 'bots:share:publish',
  botsShareStop: 'bots:share:stop',
  botsShareInspectImport: 'bots:share:inspect-import',
  botsShareImport: 'bots:share:import',
  botsShareFixLines: 'bots:share:fix-lines',
  botsSuggestJob: 'bots:suggest-job',
  experimentsGetSnapshot: 'experiments:get-snapshot',
  experimentsSetChoice: 'experiments:set-choice',
  experimentsSnapshotChanged: 'experiments:snapshot-changed',
  featureFlagsGetSnapshot: 'feature-flags:get-snapshot',
  featureFlagsRefreshContext: 'feature-flags:refresh-context',
  featureFlagsSnapshotChanged: 'feature-flags:snapshot-changed',
  foreignActivityGet: 'foreign-activity:get',
  foreignActivityChanged: 'foreign-activity:changed',
  managedDelegationActivityChanged: 'managed-delegation:activity-changed',
  managedDelegationActivityList: 'managed-delegation:activity-list',
  managedDelegationStop: 'managed-delegation:stop',
  managedDelegationStopAll: 'managed-delegation:stop-all',
  managedDelegationChanges: 'managed-delegation:changes',
  managedDelegationMessage: 'managed-delegation:message',
  managedDelegationTree: 'managed-delegation:tree',
  managedDelegationTranscriptPage: 'managed-delegation:transcript-page',
  managedDelegationRoots: 'managed-delegation:roots',
  managedDelegationModelPolicyCatalog:
    'managed-delegation:model-policy-catalog',
  managedDelegationWorktreeSummary: 'managed-delegation:worktree-summary',
  managedDelegationExtendLifetimeLimit:
    REMOTE_IPC_CHANNELS.managedDelegationExtendLifetimeLimit,
  managedDelegationLifetimeStatus:
    REMOTE_IPC_CHANNELS.managedDelegationLifetimeStatus,
  managedDelegationLifetimeChanged:
    REMOTE_IPC_CHANNELS.managedDelegationLifetimeChanged,
  nativeSubagentInterrupt: 'native-subagent:interrupt',
  managedDelegationTranscript: 'managed-delegation:transcript',
  workspaceContextGet: REMOTE_IPC_CHANNELS.workspaceContextGet,
  workspaceContextSet: REMOTE_IPC_CHANNELS.workspaceContextSet,
  workspaceContextChanged: REMOTE_IPC_CHANNELS.workspaceContextChanged,
  referencePreviewIssue: REMOTE_IPC_CHANNELS.referencePreviewIssue,
  referencePreviewIssueKeys: REMOTE_IPC_CHANNELS.referencePreviewIssueKeys,
  referencePreviewLinearScope: REMOTE_IPC_CHANNELS.referencePreviewLinearScope,
  referencePreviewLinearIssue: REMOTE_IPC_CHANNELS.referencePreviewLinearIssue,
  referencePreviewLinearTeams: REMOTE_IPC_CHANNELS.referencePreviewLinearTeams,
  personalOrganizationUpgradePromote:
    REMOTE_IPC_CHANNELS.personalOrganizationUpgradePromote,
  personalOrganizationUpgradeInvite:
    REMOTE_IPC_CHANNELS.personalOrganizationUpgradeInvite,
  personalOrganizationUpgradeList:
    REMOTE_IPC_CHANNELS.personalOrganizationUpgradeList,
  personalOrganizationUpgradeConvert:
    REMOTE_IPC_CHANNELS.personalOrganizationUpgradeConvert,
  personalOrganizationUpgradeStatus:
    REMOTE_IPC_CHANNELS.personalOrganizationUpgradeStatus,
  accountOrganizationSettingsRead: 'account-organization-settings:read',
  accountOrganizationSettingsWrite: 'account-organization-settings:write',
  accountOrganizationSettingsSubscribe:
    'account-organization-settings:subscribe',
  accountOrganizationSettingsUnsubscribe:
    'account-organization-settings:unsubscribe',
  accountOrganizationSettingsEvent: 'account-organization-settings:event',
  accountOrganizationSettingsPaymentHandoff:
    'account-organization-settings:payment-handoff',
  accountOrganizationSettingsPaymentHandoffAvailability:
    'account-organization-settings:payment-handoff-availability',
  accountOrganizationSettingsOpen: 'account-organization-settings:open',
  accountOrganizationSettingsDownloadTranscript:
    'account-organization-settings:download-transcript',
  referencePreviewGitHubScope: REMOTE_IPC_CHANNELS.referencePreviewGitHubScope,
  referencePreviewGitHubOrigin:
    REMOTE_IPC_CHANNELS.referencePreviewGitHubOrigin,
  referencePreviewGitHub: REMOTE_IPC_CHANNELS.referencePreviewGitHub,
  orgProjectsSharedMultiRepoPrepare:
    REMOTE_IPC_CHANNELS.orgProjectsSharedMultiRepoPrepare,
  orgProjectsSharedMultiRepoCreate:
    REMOTE_IPC_CHANNELS.orgProjectsSharedMultiRepoCreate,
  orgProjectsSharedMultiRepoGetCreation:
    REMOTE_IPC_CHANNELS.orgProjectsSharedMultiRepoGetCreation,
  orgProjectsSharedMultiRepoListCreations:
    REMOTE_IPC_CHANNELS.orgProjectsSharedMultiRepoListCreations,
  orgProjectsSetupStart: REMOTE_IPC_CHANNELS.orgProjectsSetupStart,
  orgProjectsSetupFromFolder: 'org-projects:setup-from-folder',
  orgProjectsMemberCodeEligibility: 'org-projects:member-code-eligibility',
  orgProjectsInspectFolder: 'org-projects:inspect-folder',
  orgProjectsFindRepositoryOwner:
    REMOTE_IPC_CHANNELS.orgProjectsFindRepositoryOwner,
  orgProjectsCreateMemberCodeProject: 'org-projects:create-member-code-project',
  orgProjectsCreateMemberMultiRepoProject:
    'org-projects:create-member-multi-repo-project',
  orgProjectsCheckRepositories: 'org-projects:check-repositories',
  orgProjectsSetupCancel: REMOTE_IPC_CHANNELS.orgProjectsSetupCancel,
  orgProjectsSetupProgress: REMOTE_IPC_CHANNELS.orgProjectsSetupProgress,
  orgProjectsMoveWorkspace: 'org-projects:move-workspace',
  cloudProjectsFindLink: 'cloud-projects:find-link',
  cloudProjectsLink: 'cloud-projects:link',
  cloudProjectsSetupCatalog: 'cloud-projects:setup-catalog',
  cloudProjectsSetupOptions: 'cloud-projects:setup-options',
  cloudProjectsStartSetup: 'cloud-projects:start-setup',
  cloudProjectsSetupProgress: 'cloud-projects:setup-progress',
  cloudChatsReconnect: 'cloud-chats:reconnect',
  liveShareOwner: 'live-share:owner',
  liveShareViewer: 'live-share:viewer',
  liveShareEvent: 'live-share:event',
  sharedArtifactsGet: 'shared-artifacts:get',
  sharedArtifactsList: 'shared-artifacts:list',
  sharedArtifactsCreate: 'shared-artifacts:create',
  sharedArtifactsRevise: 'shared-artifacts:revise',
  sharedArtifactsFindBySource: 'shared-artifacts:find-by-source',
  sharedArtifactsPageTitle: 'shared-artifacts:page-title',
  sharedArtifactsAgentShareSettled: 'shared-artifacts:agent-share-settled',
  sharedArtifactsFindSource: 'shared-artifacts:find-source',
  sharedArtifactsReadPoster: 'shared-artifacts:read-poster',
  sharedArtifactsUpdateAudience: 'shared-artifacts:update-audience',
  sharedArtifactsSetPublic: 'shared-artifacts:set-public',
  sharedArtifactsRename: 'shared-artifacts:rename',
  sharedArtifactsUnshare: 'shared-artifacts:unshare',
  sharedArtifactsTakedown: 'shared-artifacts:takedown',
  sharedArtifactsLiveShare: 'shared-artifacts:live-share',
  sharedArtifactsLiveServed: 'shared-artifacts:live-served',
  sharedArtifactsPeople: 'shared-artifacts:people',
  cloudReachBackList: 'cloud-reach-back:list',
  cloudReachBackActivity: 'cloud-reach-back:activity',
  cloudReachBackAllow: 'cloud-reach-back:allow',
  cloudReachBackDisallow: 'cloud-reach-back:disallow',
  cloudChatsUploadAttachment: 'cloud-chats:upload-attachment',
  cloudChatsDownloadFile: 'cloud-chats:download-file',
  cloudChatsWakeFiles: 'cloud-chats:wake-files',
  cloudChatsUploadWorkspaceFile: 'cloud-chats:upload-workspace-file',
  cloudCopyAnalyze: 'cloud-copy:analyze',
  orgProjectsOwnershipChanged: 'org-projects:ownership-changed',
  orgProjectsList: REMOTE_IPC_CHANNELS.orgProjectsList,
  orgProjectLinksList: 'org-projects:links-list',
  orgProjectLinksDecide: 'org-projects:links-decide',
  orgProjectsRefresh: REMOTE_IPC_CHANNELS.orgProjectsRefresh,
  orgProjectsSetPreference: REMOTE_IPC_CHANNELS.orgProjectsSetPreference,
  orgProjectsChanged: REMOTE_IPC_CHANNELS.orgProjectsChanged,
  ledgerSearchEntries: 'ledger:search-entries',
  ledgerGetEntry: 'ledger:get-entry',
  ledgerAddEntry: 'ledger:add-entry',
  ledgerUpdateEntry: 'ledger:update-entry',
  ledgerListOwners: 'ledger:list-owners',
  ledgerEntriesChanged: 'ledger:entries-changed',
  ledgerFeedSearch: 'ledger:feed-search',
  ledgerFeedGetEntry: 'ledger:feed-get-entry',
  ledgerFeedWork: 'ledger:feed-work',
  costGetScope: 'cost:get-scope',
  costGetChat: 'cost:get-chat',
  costGetPipelineRun: 'cost:get-pipeline-run',
  costRefresh: 'cost:refresh',
  costWatchScope: 'cost:watch-scope',
  costUnwatchScope: 'cost:unwatch-scope',
  costUpdated: 'cost:updated',
  appAdvisorToolRequest: REMOTE_IPC_CHANNELS.appAdvisorToolRequest,
  appAdvisorToolRequestCancelled:
    REMOTE_IPC_CHANNELS.appAdvisorToolRequestCancelled,
  appAdvisorToolResponse: REMOTE_IPC_CHANNELS.appAdvisorToolResponse,
  appAdvisorGetState: 'app-advisor:get-state',
  appAdvisorStateChanged: 'app-advisor:state-changed',
  appAdvisorSettingsLoad: 'app-advisor:settings-load',
  appAdvisorSettingsSave: 'app-advisor:settings-save',
  appAdvisorSettingsView: REMOTE_IPC_CHANNELS.appAdvisorSettingsView,
  appAdvisorSettingsPatch: REMOTE_IPC_CHANNELS.appAdvisorSettingsPatch,
  appAdvisorSettingsChanged: 'app-advisor:settings-changed',
  appAdvisorSlackTurnStatus: 'app-advisor:slack-turn-status',
  appAdvisorMessagingTurnStatus: 'app-advisor:messaging-turn-status',
  appAdvisorSlackRelevance: 'app-advisor:slack-relevance',
  workflowWebhooksCatalog: 'workflow-webhooks:catalog',
  workflowWebhooksPublish: 'workflow-webhooks:publish',
  workflowWebhooksDisable: 'workflow-webhooks:disable',
  workflowWebhooksHealth: 'workflow-webhooks:health',
  workflowWebhooksStart: 'workflow-webhooks:start',
  workflowWebhooksStatus: 'workflow-webhooks:status',
  botTriggersDeliver: 'bot-triggers:deliver',
  appAdvisorLoadClaudeMd: 'app-advisor:load-claude-md',
  appAdvisorSaveClaudeMd: 'app-advisor:save-claude-md',
  appAdvisorReportWindowUiState: 'app-advisor:report-window-ui-state',
  appAdvisorWindowUiStateChanged: 'app-advisor:window-ui-state-changed',
  appAdvisorWindowOpen: 'app-advisor:window-open',
  appAdvisorWindowEnsure: 'app-advisor:window-ensure',
  appAdvisorWindowClose: 'app-advisor:window-close',
  appAdvisorWindowToggle: 'app-advisor:window-toggle',
  appAdvisorWindowGetState: 'app-advisor:window-get-state',
  appAdvisorWindowSetFloatingSize: 'app-advisor:window-set-floating-size',
  appAdvisorWindowSetDock: 'app-advisor:window-set-dock',
  appAdvisorWindowStateChanged: 'app-advisor:window-state-changed',
  appAdvisorWindowRendererReady:
    REMOTE_IPC_CHANNELS.appAdvisorWindowRendererReady,
  appAdvisorWindowCommand: 'app-advisor:window-command',
  appAdvisorOpenAgentArtifact: 'app-advisor:open-agent-artifact',
  appAdvisorOpenWorkflowDraft: 'app-advisor:open-workflow-draft',
  appAdvisorWorkflowDraftOpen: 'app-advisor:workflow-draft-open',
  appAdvisorOpenNewBotSetup: 'app-advisor:open-new-bot-setup',
  appAdvisorNewBotSetupOpen: 'app-advisor:new-bot-setup-open',
  appAdvisorOpenTurnFile: 'app-advisor:open-turn-file',
  appAdvisorTurnFileClosed: 'app-advisor:turn-file-closed',
  appAdvisorWatchersList: 'app-advisor:watchers-list',
  appAdvisorWatchersCompletedList: 'app-advisor:watchers-completed-list',
  appAdvisorWatcherDelete: REMOTE_IPC_CHANNELS.appAdvisorWatcherDelete,
  appAdvisorWatcherCreate: 'app-advisor:watcher-create',
  appAdvisorWatcherUpdate: 'app-advisor:watcher-update',
  appAdvisorWatcherHoldFiring: 'app-advisor:watcher-hold-firing',
  appAdvisorWatcherReleaseFiring: 'app-advisor:watcher-release-firing',
  appAdvisorWatchersChanged: 'app-advisor:watchers-changed',
  appAdvisorWatcherMessageDelivery: 'app-advisor:watcher-message-delivery',
  pipelineEditorToolRequest: 'pipeline-editor:tool-request',
  pipelineEditorToolResponse: 'pipeline-editor:tool-response',
  pipelineEditorResolveWorkflowChatScope:
    'pipeline-editor:resolve-workflow-chat-scope',
  pipelineEditorAcknowledgeWorkflowDraftReconciliation:
    'pipeline-editor:acknowledge-workflow-draft-reconciliation',
  automationsList: 'automations:list',
  automationsListArchiveImpact: 'automations:list-archive-impact',
  automationsListRuns: 'automations:list-runs',
  automationsCreate: 'automations:create',
  automationsUpdate: 'automations:update',
  automationsDelete: 'automations:delete',
  automationsRunNow: 'automations:run-now',
  automationsCancelRun: 'automations:cancel-run',
  automationsMoveSchedule: 'automations:move-schedule',
  automationsGenerateCron: 'automations:generate-cron',
  automationsGenerateIfCommand: 'automations:generate-if-command',
  automationsChanged: 'automations:changed',
  automationsSharedList: 'automations:shared:list',
  automationsSharedGet: 'automations:shared:get',
  automationsCuratedList: 'automations:curated:list',
  automationsCuratedGet: 'automations:curated:get',
  automationsSharedCreate: 'automations:shared:create',
  automationsSharedUpdate: 'automations:shared:update',
  automationsSharedDelete: 'automations:shared:delete',
  automationsPublicSharePublish: 'automations:public-share:publish',
  automationsPublicShareRevoke: 'automations:public-share:revoke',
  automationsCapabilityPackageAnalyze: 'automations:capability-package:analyze',
  automationsCapabilityPackageCancel: 'automations:capability-package:cancel',
  automationsCapabilityPackageCommit: 'automations:capability-package:commit',
  automationsCapabilityPackageReadiness:
    'automations:capability-package:readiness',
  automationsCapabilityPackageInstall: 'automations:capability-package:install',
  automationsInstallShared: 'automations:install-shared',
  automationsSharedPipelinePinVerify: 'automations:shared-pipeline-pin:verify',
  automationsSharedPipelinePinResolve:
    'automations:shared-pipeline-pin:resolve',
  automationsSharedPipelineReviewApprove:
    'automations:shared-pipeline-review:approve',
  spaceNotificationsGetSnapshot: 'space-notifications:get-snapshot',
  spaceNotificationsRefresh: 'space-notifications:refresh',
  spaceNotificationsSet: 'space-notifications:set',
  spaceNotificationsChanged: 'space-notifications:changed',
  externalProjectsDiscover: 'external-projects:discover',
  repoRulesScan: REMOTE_IPC_CHANNELS.repoRulesScan,
  repoRulesApply: REMOTE_IPC_CHANNELS.repoRulesApply,
  repoRulesStatus: REMOTE_IPC_CHANNELS.repoRulesStatus,
  repoRulesCheck: REMOTE_IPC_CHANNELS.repoRulesCheck,
  repoRulesPreview: REMOTE_IPC_CHANNELS.repoRulesPreview,
  editorSetupPresence: REMOTE_IPC_CHANNELS.editorSetupPresence,
  editorListSlashCommands: REMOTE_IPC_CHANNELS.editorListSlashCommands,
  editorListInvocables: REMOTE_IPC_CHANNELS.editorListInvocables,
  editorResolveInvocable: REMOTE_IPC_CHANNELS.editorResolveInvocable,
  pluginCatalogList: REMOTE_IPC_CHANNELS.pluginCatalogList,
  externalProjectsImport: 'external-projects:import',
  externalProjectsPickFolder: 'external-projects:pick-folder',
  externalProjectsReadInvite: 'external-projects:read-invite',
  externalProjectsAcknowledgeInvite: 'external-projects:acknowledge-invite',
  externalProjectsProviderPresence: 'external-projects:provider-presence',
  externalProjectsImportProgress: 'external-projects:import-progress',
  workersList: 'workers:list',
  workerCancel: 'workers:cancel',
  workerRetry: 'workers:retry',
  workerStarted: 'workers:started',
  workerUpdated: 'workers:updated',
  workerExited: 'workers:exited',
  environmentConfigLoad: 'environment-config:load',
  environmentConfigSave: 'environment-config:save',
  codeGraphBuildStatusChanged: 'code-graph:build-status-changed',
  codeGraphGetWorktreeSummary: 'code-graph:get-worktree-summary',
  codeGraphBuildWorktree: 'code-graph:build-worktree',
  codeGraphSchedulePerformanceBuild: 'code-graph:schedule-performance-build',
  codeGraphGetWorkspaceSummary: 'code-graph:get-workspace-summary',
  codeGraphBuildWorkspace: 'code-graph:build-workspace',
  codeGraphGetGenerationQueue: 'code-graph:get-generation-queue',
  codeGraphReorderGenerationQueue: 'code-graph:reorder-generation-queue',
  codeGraphGenerationQueueChanged: 'code-graph:generation-queue-changed',
  remoteControlGetState: 'remote-control:get-state',
  remoteControlStateChanged: 'remote-control:state-changed',
  remoteControlOpenMachine: 'remote-control:open-machine',
  remoteControlSetAllowIncoming: 'remote-control:set-allow-incoming',
  remoteControlSetComputerName: 'remote-control:set-computer-name',
  remoteControlSetAllowRemoteUpdates: 'remote-control:set-allow-remote-updates',
  remoteControlSetAllowWebPreview: 'remote-control:set-allow-web-preview',
  remoteControlSetInventorySyncEnabled:
    'remote-control:set-inventory-sync-enabled',
  remoteControlStartPairing: 'remote-control:start-pairing',
  remoteControlCancelPairing: 'remote-control:cancel-pairing',
  remoteControlRespondToPairing: 'remote-control:respond-to-pairing',
  remoteControlForgetDevice: 'remote-control:forget-device',
  remoteControlDisconnectController: 'remote-control:disconnect-controller',
  remoteControlUpdateHost: 'remote-control:update-host',
  remoteControlInvoke: 'remote-control:invoke',
  remoteControlSend: 'remote-control:send',
  remoteControlPush: 'remote-control:push',
  remoteControlUpload: 'remote-control:upload',
  remoteControlPathPickerRequest: 'remote-control:path-picker-request',
  remoteControlPathPickerResolve: 'remote-control:path-picker-resolve',
  remoteControlListDirectory: 'remote-control:list-directory',
  remoteControlComputerHold: 'remote-control:computer-hold',
  remoteControlComputerRelease: 'remote-control:computer-release',
  remoteControlComputerInvoke: 'remote-control:computer-invoke',
  remoteControlComputerUpdate: 'remote-control:computer-update',
  remoteControlComputerProjectFacts: 'remote-control:computer-project-facts',
  remoteControlComputerEvent: 'remote-control:computer-event',
  remoteControlOpenPairingWindow: 'remote-control:open-pairing-window',
  remoteControlClosePairingWindow: 'remote-control:close-pairing-window',
  remoteControlPairingEvent: 'remote-control:pairing-event',
  remoteControlDialogRequest: 'remote-control:dialog-request',
  remoteControlInstallId: 'remote-control:install-id',
  slackConnectThisComputer: 'slack:connect-this-computer',
  messagingPrepareThisComputer: 'messaging:prepare-this-computer',
} as const;

export type {
  ActivityBgProcessOutputEvent,
  ActivityChangedFilesRequest,
  ActivityChangedFilesResponse,
  ActivityFileDiffRequest,
  ActivityFileDiffResponse,
  ActivityLiveBgTasksChangedEvent,
  ActivityLiveBgTasksChatState,
  ActivityLiveBgTasksRequest,
  ActivityLiveBgTasksResponse,
  ActivityPanelApi,
  ActivityReadFullOutputRequest,
  ActivityReadFullOutputResponse,
  ActivityReadTaskOutputRequest,
  ActivityReadTaskOutputResponse,
  ActivityReadWorkflowRunRequest,
  ActivityReadChatWorkflowRunRequest,
  ActivityReadChatWorkflowAgentTranscriptRequest,
  ActivityReadWorkflowAgentTranscriptRequest,
  ActivityReadWorkflowAgentTranscriptResponse,
  ActivityRevertFileRequest,
  ActivityStartOutputPollingRequest,
  ActivityStopBgProcessRequest,
  ActivityStopBgProcessOutcome,
  ActivityStopOutputPollingRequest,
  WorktreeSummaryGeneratingEvent,
  WorktreeSummaryLoadBatchRequest,
  WorktreeSummaryLoadBatchResponse,
  WorktreeSummaryLoadRequest,
  WorktreeSummaryRefreshRequest,
  WorktreeSummaryUpdatedEvent,
  TrackedPlansUpdatedEvent,
  BackgroundProcess,
  BackgroundProcessKind,
  BackgroundProcessStatus,
  ChangedFileInfo,
  ChangedFileStatus,
  FileDiffImagePreview,
  FileDiffSource,
  TurnDiffData,
  TurnDiffTreeRef,
  TurnFileDiffRequest,
  TurnFileDiffResponse,
  WorkflowAgentProgress,
  WorkflowPhaseInfo,
  WorkflowRunState,
} from './types/activity-panel';
export { WORKTREE_SUMMARY_BATCH_SIZE_LIMIT } from './types/activity-panel';
export type {
  ChatContextUsageBreakdown,
  ChatContextUsageCategory,
  ChatContextUsageRequest,
} from './types/chat-context-usage';

export type {
  CheckDetail,
  CheckExecutionState,
  CheckStatus,
  CommitAndPushFailedRepo,
  CommitAndPushRequest,
  CommitAndPushResponse,
  CommitAndPushRepoResult,
  CommitAndPushSkippedRepo,
  CommitPushPhase,
  CommitPushProgressEvent,
  CreatePrLocalCommitResult,
  CreatePrRequest,
  CreatePrRepoResult,
  CreatePrResponse,
  GenerateCommitMessagesRequest,
  GenerateCommitMessagesResponse,
  GenerateCommitMessagesRepoResult,
  GenerateCommitMessagesSkippedRepo,
  GenerateCommitMessagesFailedRepo,
  GitHubApi,
  MergeLocalBranchesRequest,
  MergeLocalBranchesResponse,
  MergeLocalBranchRepoResult,
  MergeLocalBranchSkippedRepo,
  MergeLocalBranchFailedRepo,
  DependentBaseBranchesUpdatedEvent,
  DependentBaseBranchUpdate,
  PrCreationPhase,
  PrCreationProgressEvent,
  GitHubRateLimitEvent,
  PrState,
  PrStatusData,
  PrStatusEvent,
  PushOnlyFailedRepo,
  PushOnlyRepoResult,
  PushOnlyRequest,
  PushOnlyResponse,
  PushOnlySkippedRepo,
  RepoPrStatus,
  ReviewerInfo,
  ReviewStatus,
  SkippedRepo,
  WorktreePrStatus,
  GitHubActorSnapshot,
  GitHubLabelSnapshot,
  GitHubIssueCommentSnapshot,
  GitHubReviewSnapshot,
  GitHubReviewCommentSnapshot,
  PersistedPrSnapshotFileV1,
  PrTrackingStateFile,
  RepoPrTrackingData,
} from './types/github';

export {
  GITHUB_WORKFLOW_RUN_INTERMEDIATE_STATUSES,
  GITHUB_WORKFLOW_RUN_CONCLUSIONS,
  GITHUB_WORKFLOW_JOB_CONCLUSIONS,
} from './types/github-watchers';
export type {
  GitHubWorkflowDefinitionGraph,
  GitHubWorkflowDefinitionSource,
  GitHubWorkflowGraphJob,
  GitHubWorkflowJobConclusion,
  GitHubWorkflowJobSnapshot,
  GitHubWorkflowJobCompletedEvent,
  GitHubWorkflowWatcherEvent,
  GitHubWorkflowWatcherEventKind,
  GitHubWorkflowRunIntermediateStatus,
  GitHubWorkflowRunConclusion,
  GitHubWorkflowRunState,
  GitHubWorkflowRunSnapshot,
  GitHubWorkflowRunTransition,
  GitHubWorkflowRunWatchProgress,
  GitHubPullRequestWatchProgress,
  GitHubWorkflowRunReference,
  GitHubNumericIdInput,
  GitHubWorkflowRunInput,
  GitHubWorkflowRunTarget,
  GitHubWatchItem,
  GitHubWatchSelection,
  GitHubWorkflowRunNotificationSelection,
  WatchGitHubItemsInput,
  WatchGitHubItemsResult,
  WatchGitHubItemsErrorCode,
  GitHubWorkflowRunFiredContext,
} from './types/github-watchers';

export type {
  AgentAuditChatMode,
  AgentAuditBillingBasis,
  AgentAuditCompaction,
  AgentAuditCompactionTrigger,
  AgentAuditContextCategory,
  AgentAuditContextCategoryKind,
  AgentAuditContextUsage,
  AgentAuditAccountProxyAccount,
  AgentAuditAccountProxyUsage,
  AgentAuditCostDerivation,
  AgentAuditCostRepair,
  AgentAuditDelegationLineage,
  AgentAuditEntry,
  AgentAuditModelUsage,
  AgentAuditPlanEvents,
  AgentAuditSubagentInclusion,
  AgentAuditSubagentKind,
  AgentAuditSubagentUsage,
  AgentAuditEventType,
  AgentAuditHistoryRequest,
  AgentAuditHistoryResponse,
  AgentAuditTranscriptNotAvailableResponse,
  AgentAuditTranscriptRequest,
  AgentAuditTranscriptInjectedPromptRecord,
  AgentAuditTranscriptResponse,
  AgentAuditTranscriptSuccessResponse,
  AgentAuditTranscriptSyntheticPromptRecord,
  AgentAuditLinkKind,
  AgentAuditLinkTarget,
  AgentAuditPage,
  AgentAuditStatus,
  AgentAuditTokenTotals,
  AgentAuditToolCounts,
  AgentObservabilitySnapshot,
  AgentObservabilityUpdateEvent,
  AgentUsageOverview,
  ObservabilityApi,
  DesktopInstrumentationInitFailureDiagnosticRequest,
  AgentTranscriptApplicationCondition,
  AgentTranscriptInjectedPrompt,
  AgentTranscriptTruncationMetadata,
  ProviderAuthState,
  ProviderCreditsSnapshot,
  ProviderRateLimitSnapshot,
  ProviderRateLimitWindow,
  ProviderUsageErrorInfo,
  ProviderUsageSummary,
  RetainedAccountUsageSnapshot,
  UsageFetchErrorKind,
  UsageTabId,
  UsageTimeseriesBucket,
  UsageTimeseriesDataset,
  UsageTimeseriesRequest,
  UsageTimeseriesResponse,
  UsageInitiationSource,
  UsageMetricId,
  UsageMetricProvider,
  UsageWorktreeEventType,
  UsageRepoScope,
  UsageMetricEventBase,
  UsageMetricsViewRequest,
  UsageMetricsViewResponse,
  UsageTabSummaryRequest,
  UsageTabSummaryCard,
  UsageTabSummaryResponse,
  UsageWindow,
  CostGroupById,
  CostModelMetricId,
  CostMetricId,
  TokenGroupById,
  TokenMetricId,
  WorktreeCreatedUsageEvent,
  WorktreePrMergedUsageEvent,
  WorktreeDeletedUsageEvent,
  ChatGroupById,
  ChatMetricId,
  ChatTurnUsageEvent,
  AgentObservedCost,
  AgentObservedCostComponent,
  PipelineGroupById,
  PipelineMetricId,
  PipelineRunUsageEvent,
  PipelineUsageIdentity,
  PipelineUsageIdentitySource,
  PlanGroupById,
  PlanMetricId,
  PlanUsageEvent,
  ToolGroupById,
  ToolMetricId,
  UsageCountsTimeseriesBucket,
  UsageDistributionTimeseriesBucket,
  UsageGroupById,
  UsageMetricEvent,
  UsageStats,
  UsageBreakdownRow,
  UsageBreakdownRows,
  UsageMetricsRequest,
  UsageMetricsResponse,
  WorktreeGroupById,
  WorktreeMetricId,
} from '@canopy/execution-engine/types/observability';

export {
  AGENT_AUDIT_EVENT_TYPES,
  parseAgentAuditBillingBasis,
  parseAgentAuditEventType,
} from '@canopy/execution-engine/types/observability';

export type * from './types/local-memory';
export type * from './types/memory-sync';

export type {
  ChatHookAction,
  CommandHookAction,
  HookAction,
  HookInputMap,
  HookOverrides,
  HookScope,
  HookTriggerName,
  HookValue,
  PipelineHookAction,
  PipelineHookSource,
  RunnableHookEntry,
} from './hooks';

export {
  compareTriggerNames,
  createHookKey,
  getHookActionLabel,
  getHookTriggerDisplayName,
  interpolateHookPrompt,
  interpolateHookTemplate,
  isHookTriggerName,
  listRunnableHooks,
  normalizeHookInputMap,
  normalizeHookValue,
  normalizeTriggerName,
  parseHookKey,
  SUPPORTED_HOOK_TRIGGERS,
  SUPPORTED_PR_HOOK_TRIGGERS,
  SUPPORTED_WORKTREE_HOOK_TRIGGERS,
} from './hooks';

export type {
  ShareablePluginSource,
  ShareableSkillRef,
  ShareableClaudePluginRef,
  ShareableCodexBuiltinMarketplaceSource,
  ShareableCodexPluginRef,
  ShareableCodexPluginSource,
  ShareablePluginRef,
} from './types/plugin-refs';

export type {
  LoadWorktreeTerminalStateRequest,
  LoadWorktreeTerminalStateResponse,
  TerminalRecordHistoryStatus,
  ManagedTerminalCommand,
  PersistedTerminalEntry,
  PersistedWorktreeTerminalStateFile,
  TerminalApi,
  TerminalSettings,
  UpdateTerminalSettingsRequest,
  UpdateTerminalSettingsResponse,
  TerminalAttachRequest,
  TerminalAttachResponse,
  TerminalDrawerPreferences,
  TerminalExitEvent,
  TerminalGroup,
  TerminalKillRequest,
  TerminalKind,
  TerminalOutputEvent,
  TerminalOutputProgressEvent,
  TerminalPreset,
  TerminalPresetIcon,
  TerminalShellProfile,
  TerminalShellProfileId,
  TerminalRestoreRequest,
  TerminalResizeRequest,
  TerminalRunningChangedEvent,
  TerminalSession,
  TerminalSpawnRequest,
  TerminalWindowApi,
  TerminalWindowConnectRequest,
  TerminalWindowConnectResponse,
  TerminalWindowDaemonEndpoint,
  TerminalWindowInputSettledRequest,
  TerminalWindowReconnectRequest,
  TerminalWindowReply,
  TerminalWindowRouteRequest,
  TerminalWindowRouteResponse,
  TerminalWindowStream,
  TerminalWindowStreamOpen,
  TerminalWriteDisposition,
  TerminalWriteRequest,
  TerminalTaskEntry,
  TerminalTaskReadOutputRequest,
  TerminalTaskReadOutputResponse,
  TerminalTaskResizeRequest,
  TerminalTaskScope,
  TerminalTaskSpawnRequest,
  TerminalTaskTarget,
  TerminalTaskWriteRequest,
  SaveWorktreeTerminalStateRequest,
  WorktreeTerminalLayoutState,
  WorktreeTerminalState,
} from './types/terminal';

export type {
  DeleteWorktreePanelLayoutRequest,
  LoadDefaultPanelLayoutRequest,
  LoadDefaultPanelLayoutResponse,
  LoadWorktreeModeRequest,
  LoadWorktreeModeResponse,
  LoadWorktreePanelLayoutRequest,
  LoadWorktreePanelLayoutResponse,
  PanelLayoutModeFileV1,
  PanelLayoutApi,
  PanelLayoutSurface,
  SaveDefaultPanelLayoutRequest,
  SaveWorktreeModeRequest,
  SaveWorktreeModeResponse,
  SaveWorktreePanelLayoutRequest,
  WorkspaceLayoutMode,
} from './types/panel-layout';
export {
  isPanelLayoutModeFileV1,
  isPanelLayoutSurface,
  isWorkspaceLayoutMode,
  PANEL_LAYOUT_SURFACES,
  WORKSPACE_LAYOUT_MODES,
} from './types/panel-layout';
export type { NavigationMode } from './types/navigation-mode';
export { isNavigationMode, NAVIGATION_MODES } from './types/navigation-mode';
export { navigationModeForRole } from './lib/navigation-mode';

export type {
  DiscardDraftAttachmentsRequest,
  DiscardDraftAttachmentsResponse,
  PromotedAttachmentReceipt,
  RollbackPromotedAttachmentsRequest,
  RollbackPromotedAttachmentsResponse,
  WorkspaceAttachmentDeleteRequest,
  WorkspaceAttachmentItem,
  WorkspaceAttachmentsImportRequest,
  WorkspaceAttachmentsImportResponse,
  WorkspaceAttachmentsListRequest,
  WorkspaceItemIndexEntry,
  WorkspaceItemOrigin,
  WorkspaceItemsApi,
  WorkspaceNoteDeleteRequest,
  WorkspaceNoteItem,
  WorkspaceNoteReadRequest,
  WorkspaceNoteReadResponse,
  WorkspaceNoteSaveRequest,
  WorkspaceNotesIndexFile,
  WorkspaceNotesListRequest,
  WorkspacePromptDeleteRequest,
  WorkspacePromptItem,
  WorkspacePromptReadByPathRequest,
  WorkspacePromptReadByPathResponse,
  WorkspacePromptReadRequest,
  WorkspacePromptReadResponse,
  WorkspacePromptSaveRequest,
  WorkspacePromptsIndexFile,
  WorkspacePromptsListRequest,
} from './types/workspace-items';

export type {
  GlobalInstructionHarness,
  GlobalInstructionMode,
  GlobalInstructionWorkspaceType,
  GlobalInstructionsConfig,
  GlobalInstructionsSection,
  ScopedGlobalInstruction,
} from '@canopy/execution-engine/types/global-instructions';
export {
  GLOBAL_INSTRUCTION_HARNESSES,
  GLOBAL_INSTRUCTION_MODES,
  GLOBAL_INSTRUCTION_WORKSPACE_TYPES,
  createEmptyGlobalInstructionsConfig,
  createEmptyGlobalInstructionsSection,
} from '@canopy/execution-engine/types/global-instructions';

export type {
  BrowserThemeMode,
  BrowserHandoff,
  BrowserHandoffHydration,
  BrowserHandoffEvent,
  BrowserServiceEvent,
  BrowserLoadStatus,
  BrowserDrawerTabId,
  BrowserSessionSnapshot,
  WorktreeBrowserLayoutState,
  PersistedWorktreeBrowserStateFile,
  BrowserRectangle,
  BrowserConsoleLevel,
  BrowserConsoleEntry,
  BrowserNetworkEntry,
  BrowserLocatorCandidate,
  BrowserElementSnapshot,
  BrowserProfileSwitchRequest,
  BrowserProfileSwitchResult,
  BrowserCreateRequest,
  BrowserSetActiveRequest,
  BrowserNavigateRequest,
  BrowserSetBoundsRequest,
  BrowserCornerRadii,
  BrowserGetConsoleRequest,
  BrowserGetNetworkRequest,
  LoadWorktreeBrowserStateResponse,
  SaveWorktreeBrowserStateRequest,
  BrowserInspectRequest,
  BrowserInputSnapshotFilter,
  BrowserInputSnapshotRequest,
  BrowserInputSnapshotItem,
  BrowserInputSnapshotResponse,
  BrowserScreenshotRequest,
  BrowserScreenshotResponse,
  BrowserJavaScriptDialogType,
  BrowserJavaScriptDialog,
  BrowserJavaScriptDialogResponse,
  BrowserHandleJavaScriptDialogRequest,
  BrowserHandleJavaScriptDialogResponse,
  BrowserAutomationCommand,
  BrowserActionCommonFields,
  BrowserMouseButton,
  BrowserKeyModifier,
  BrowserElementTarget,
  BrowserNoElementTarget,
  BrowserOptionChoice,
  BrowserDragDestination,
  BrowserScrollDirection,
  BrowserScrollMode,
  BrowserScrollEffect,
  BrowserWaitForState,
  BrowserLoadState,
  BrowserWaitForResult,
  BrowserActionStatus,
  BrowserInputMode,
  BrowserActionErrorCode,
  BrowserActionError,
  BrowserActionTargetState,
  BrowserActionEffects,
  BrowserActionReceipt,
  BrowserPostDispatchUnknown,
  BrowserAutomationRequest,
  BrowserAutomationResponse,
  BrowserRecordingStep,
  BrowserRecordingResult,
  BrowserTransferStatus,
  BrowserDownloadSource,
  BrowserTransferErrorCode,
  BrowserTransferError,
  BrowserDownloadTransfer,
  BrowserCopyTransfer,
  BrowserUploadSource,
  BrowserUploadStatus,
  BrowserUploadTransfer,
  BrowserFileChooser,
  BrowserFileInputTarget,
  BrowserAnswerFileChooserRequest,
  BrowserTransfer,
  BrowserListTransfersRequest,
  BrowserListTransfersResult,
  BrowserCancelTransferRequest,
  BrowserCancelTransferResult,
  BrowserTransferCommand,
  BrowserTransferCommandResult,
  BrowserSaveDownloadRequest,
  BrowserSaveDownloadResult,
  BrowserSavePdfRequest,
  BrowserSavePdfResult,
  BrowserPdfPaperFormat,
  BrowserPrintRequest,
  BrowserAnswerPrintRequestRequest,
  BrowserAnswerPrintRequestResult,
  BrowserAuthRequest,
  BrowserAnswerAuthRequestRequest,
  BrowserAnswerCertificateRequestRequest,
  BrowserAnswerCertificateRequestResult,
  BrowserCertificateRequest,
  BrowserShortcutEventAction,
  BrowserFindInPageRequest,
  BrowserStopFindInPageAction,
  BrowserStopFindInPageRequest,
  AppLinkOpenRequestSource,
  AppLinkBrowserEvent,
  BrowserOpenLinkRequestResolution,
  DefaultBrowserRegistrationFailure,
  DefaultBrowserRegistrationStatus,
  BrowserEvent,
  BrowserApi,
} from '@canopy/execution-engine/types/browser';

export {
  DEFAULT_TERMINAL_DRAWER_ACTIVE_TAB_ID,
  DEFAULT_TERMINAL_DRAWER_COLLAPSED,
  DEFAULT_TERMINAL_DRAWER_HEIGHT,
  MAX_TERMINAL_DRAWER_HEIGHT,
  MIN_TERMINAL_DRAWER_HEIGHT,
  TERMINAL_CANOPY_MANAGED_CLEANUP_SIGNAL,
  TERMINAL_CUSTOM_NAME_MAX_LENGTH,
  TERMINAL_PERSISTED_SCROLLBACK_MAX_LINES,
  TERMINAL_USER_CLOSE_SIGNAL,
  TERMINAL_WORKTREE_CLEANUP_SIGNAL,
} from './types/terminal';

export {
  buildShareablePluginDisplay,
  getShareablePluginRefKey,
  normalizeGitHubRepoRef,
  normalizeShareableSource,
} from '@canopy/execution-engine/plugin-refs';

export interface InspectHookChatPluginDependenciesRequest {
  projectId: string;
  worktreeId: string;
}

export interface HookChatPluginDependencyUsage {
  triggerName: string;
  scope: 'project' | 'workspace-root' | 'workspace-repo';
  repoId?: string;
  repoName?: string;
}

export interface HookChatPluginDependencyItem {
  key: string;
  kind: 'skill' | 'plugin';
  displayName: string;
  displayDescription: string;
  displaySource: string;
  installState: 'installable' | 'unavailable';
  installSpec?:
    | { kind: 'skill'; repo: string; skillName: string }
    | { kind: 'plugin'; repo: string; pluginName: string };
  usedBy: HookChatPluginDependencyUsage[];
}

export interface InspectHookChatPluginDependenciesResponse {
  items: HookChatPluginDependencyItem[];
}

export type RecommendedPluginInstallSpec =
  | { kind: 'skill'; repo: string; skillName: string }
  | { kind: 'plugin'; repo: string; pluginName: string };

export interface RecommendedPluginItem {
  key: string;
  kind: 'skill' | 'plugin' | 'claude_plugin' | 'codex_plugin';
  displayName: string;
  displaySource: string;
  ref: ShareablePluginRef;
  installed: boolean;
  selectedByDefault: boolean;
  optedOut: boolean;
  installState: 'installed' | 'installable' | 'unavailable';
  action: 'none' | 'select' | 'install-and-select';
  installSpec?: RecommendedPluginInstallSpec;
  unavailableReason?: string;
}

export interface InspectRecommendedPluginsRequest {
  workspaceId: string;
  worktreeId: string;
  repoId?: string;
}

export interface InspectRecommendedPluginsResponse {
  workspaceId: string;
  worktreeId?: string;
  repoId?: string;
  scopeLabel: string;
  sourcePath?: string;
  items: RecommendedPluginItem[];
  promptItems: RecommendedPluginItem[];
  requirements: PipelinePackageReadiness['requirements'];
}

export interface ApplyRecommendedPluginsRequest {
  workspaceId: string;
  worktreeId: string;
  repoId?: string;
  selectedKeys: string[];
  optOutKeys: string[];
  clearOptOutKeys?: string[];
}

export interface RecommendedPluginApplyResult {
  key: string;
  status: 'selected' | 'installed-and-selected' | 'skipped' | 'error';
  message?: string;
}

export interface ApplyRecommendedPluginsResponse {
  workspaceId: string;
  worktreeId?: string;
  repoId?: string;
  results: RecommendedPluginApplyResult[];
  defaultPluginSelections: ChatTabPluginSelections;
  recommendedPluginOptOutKeys: string[];
}
import type {
  TargetUpdateRelation,
  WorktreeDiscovery,
  AdhocMultiRepoMode,
  TelemetryScopeKey,
  AgentSenderProvenance,
  ClaudeTerminalRuntimeState,
  ChatSendMessageRequest,
  ChatCancelRequest,
  ExternalProjectProvider,
  ShowFilesWorkspaceTarget,
  ShowFilesChatOrigin,
  ShowFilesPresentation,
  ShowFilesPresentationReason,
  SharedRunMetadata,
  AppliedOrgMemoryTurn,
  PersistedChatTab,
  ChatTabsFile,
  ArchivedChatSummary,
  ChatGetStateRequest,
  ChatTranscriptPageRequest,
  ChatTranscriptSearchRequest,
  ChatTranscriptSearchResult,
  ChatToolOutputRequest,
  ChatToolOutputResponse,
  ArchivedContainerKind,
  ArchivedContainerViewerTab,
  ApprovalRequestEvent,
  McpQuestion,
  McpQuestionAnswer,
  PendingSystemInstruction,
  CodeGraphUiState,
  OllamaServerStatus,
  OllamaInstallationSource,
  OllamaInstallProgressPhase,
  NavigationPage,
  PluginsManagementSectionId,
  AppAdvisorUiStateEnvelope,
  AppAdvisorWindowLayout,
  AuthTerminalProvider,
  ChatQueueUpdatedEvent,
  ChatQueueEntryRequest,
  ChatQueueEditRequest,
  ChatTabSettingsPatch,
  ChatCommandResult,
  ChatStateSnapshot,
  ChatStateChangedEvent,
  ChatVisualReadRequest,
  ChatCommandRequest,
  PlanExitRequestEvent,
  ChatModelChangeNotice,
  TaskCreator,
  WorktreeChatBadgeChatRef,
  CoworkWorkEntryData,
  ChatWatcherAvailability,
  ChatWatcherHeldOutcome,
} from '@canopy/agent-transcript/chat-state/types';
export type {
  TargetUpdateRelation,
  TurnFeedbackEntry,
  SlashCommandData,
  McpServerStatusData,
  WorktreeDiscovery,
  AdhocMultiRepoMode,
  TelemetryScopeKey,
  AiCreditsRoutingState,
  AgentSenderProvenance,
  ClaudeTerminalTurnState,
  ClaudeTerminalRuntimeState,
  ClaudeForkToolResult,
  ChatSendAdmittedApproval,
  ChatSendMessageRequest,
  ChatQueueOrigin,
  ChatInternalRow,
  ChatCancelRequest,
  ExternalProjectProvider,
  FileTabViewMode,
  ShowFilesWorkspaceTarget,
  ShowFilesChatOrigin,
  ShowFilesPresentation,
  ShowFilesPresentationReason,
  SharedRunMetadata,
  AppliedOrgMemoryTurn,
  ParkedProviderSession,
  PersistedChatTab,
  ChatTabsFile,
  PersistedPendingQuestion,
  ArchivedTurnFence,
  ArchivedChatEntry,
  ArchivedChatsFile,
  ArchivedChatSummary,
  PersistedChatError,
  ChatRuntimeStatus,
  EmptyCompletionRecovery,
  PersistedHostQueuedMessage,
  ChatRuntimeState,
  ChatTransientRetryRuntime,
  ChatTabMetadataPatch,
  ChatCoreMutation,
  ChatCommandOutcome,
  PersistedCommandReceipt,
  RemoteControlChatSendIdentity,
  ChatJournalRecord,
  ChatSendTurnOverride,
  ChatSendAutomationDispatch,
  ChatSendInitiation,
  ChatStateChange,
  ChatGetStateRequest,
  ChatTranscriptPageRequest,
  ChatTranscriptSearchRequest,
  ChatTranscriptSearchMatch,
  ChatTranscriptSearchResult,
  ChatToolOutputRequest,
  ChatTranscriptContentRequest,
  ChatTranscriptBlocksRequest,
  ChatTranscriptBlocksPage,
  ChatToolOutputResponse,
  ChatVisualReadResponse,
  ChatStateLoadError,
  ArchivedContainerKind,
  ArchivedContainerViewerTab,
  StaleSessionInfo,
  ApprovalRequestEvent,
  PersistedPendingApproval,
  McpQuestion,
  McpSecretRequestItem,
  McpSecretRequest,
  McpQuestionAnswer,
  PendingSystemInstruction,
  ChatActivePlanContext,
  CodeGraphUiState,
  OllamaServerStatus,
  OllamaInstallationSource,
  OllamaInstallProgressPhase,
  NavigationPage,
  WorkspaceSettingsTab,
  PluginsManagementSectionId,
  AppAdvisorRepoRulesModalSource,
  AppAdvisorMemorySyncSettingsState,
  AppAdvisorUiStateSnapshot,
  AppAdvisorUiStateEnvelope,
  AppAdvisorWindowLayout,
  AuthTerminalProvider,
  HostQueuedMessageView,
  ChatQueueTarget,
  ChatQueueUpdatedEvent,
  ChatQueueEntryRequest,
  ChatQueueEditRequest,
  ChatTabSettingsPatch,
  RemoteControlChatSendReceiptProbe,
  ChatCreateTabCommand,
  ChatCreateFileTabCommand,
  ChatSendMessageCommand,
  ChatCommitTerminalInitialPromptCommand,
  ChatCommand,
  ChatCommandEnvelope,
  ChatCommandResult,
  ChatStateSnapshot,
  ChatStateChangedEvent,
  ChatTranscriptContentResponse,
  ChatVisualReadRequest,
  ChatCommandRequest,
  PreparedChatCreateTabResult,
  ChatCommandExecutionOptions,
  ChatStateCommandPort,
  PlanExitRequestEvent,
  ChatModelChangeNotice,
  TaskCreator,
  WorktreeChatBadgeChatRef,
  CoworkWorkEntryData,
  CoworkWorkEntrySummary,
  CoworkWorkEntryChatSummary,
  ChatWatcherAvailability,
  ChatWatcherHeldOutcome,
} from '@canopy/agent-transcript/chat-state/types';
export {
  TELEMETRY_SHARING_SCOPES,
  EXTERNAL_PROJECT_PROVIDERS,
  PLUGINS_MANAGEMENT_SECTIONS,
  APP_ADVISOR_REPO_RULES_MODAL_SOURCES,
} from '@canopy/agent-transcript/chat-state/types';
