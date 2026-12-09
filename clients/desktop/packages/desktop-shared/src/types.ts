import type {
  WorkspaceRepoData,
  WorkspaceConfigFile,
  StandaloneProjectPreset,
  CoworkWorkspaceSettings,
} from '@canopy/core-runtime/node/workspace/workspace-config-types';
import type {
  MessagingChannelId,
  MessagingChannelListeningPreferences,
  MessagingChannelListeningRequest,
} from '@canopy/protocol/messaging-channels';
import type { WorkflowProvenanceLog } from '@canopy/protocol/pipelines';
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
import type { VoiceChatTarget } from '@canopy/protocol/canopy-core';
import type {
  VoiceMediaCommand,
  VoiceMediaEvent,
} from './voice-call/media-channels';
import type { CloneJobSnapshot } from '@canopy/protocol/clone-jobs';
import type { BotId, PrimaryChatRefusal } from '@canopy/protocol/chat-targets';
import {
  isLegacyWorkflowArchiveScopeId,
  isWorkflowAssistantScopeId,
} from '@canopy/protocol/chat-targets';
import type { APP_SCOPE_PROJECT_IDS } from '@canopy/protocol/chat-targets';
import type { ClaudeConnectorAvailability } from '@canopy/protocol/remote-control/shell';
import type { ProjectDeletionPendingRecovery } from '@canopy/protocol/remote-control/shell/project-deletion-discard';
import type { AntigravityModelEntry } from '@canopy/execution-engine/lib/antigravity-models';
import type { OrganizationLayerView } from './lib/organization-capabilities';
import type { CustomSkillActionFile } from './lib/custom-skill-action-files';
import type { ProjectsLoadResult } from './workspace-read-revisions';
import type { AssistantMode } from '@canopy/execution-engine/types/assistant-mode';
import type { WorkspaceType } from '@canopy/execution-engine/types/workspace-type';
import type {
  WorkEntryAutoDeleteWorkspaceSnapshot,
  WorkEntryAutoDeleteDisarmRequest,
  WorkEntryAutoDeleteResolveBranchRequest,
} from '@canopy/protocol/work-entry-auto-delete';
import type {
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
  AppAdvisorPipelineTerminalStatus,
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
  SharedMultiRepoCreateCommand,
  PrepareSharedMultiRepoParams,
  PreparedSharedMultiRepo,
  SharedMultiRepoCreationStatus,
} from '@canopy/protocol/org-projects';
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
  RemoteControlEntityEnvelope,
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
  BotMonitorAction,
  BotsProposeAction,
} from './lib/bot-discovery';
import type { InstallSharedAutomationBindings } from './lib/automation-install';
import type { BotProposalsApi, BotsApi } from './lib/bot-proposals';
import type {
  AgentSendAcceptanceFacts,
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
import type {
  LifecycleJournalInspection,
  LifecycleJournalQuarantineRequest,
  LifecycleJournalQuarantineResult,
} from '@canopy/protocol/remote-control/shell/lifecycle-journal';
import type { UnifiedEntryRef } from '@canopy/protocol/unified-entry';
import type {
  PlanDetectionRule,
  WorkspacePlanDetectionConfig,
} from '@canopy/protocol/plan-detection';
import type { EditorSetupAction } from '@canopy/agent-actions/families/editor-setup/actions';
import type { CloudChatAction } from '@canopy/agent-actions/families/cloud-chats/actions';
import type {
  RepoRulesScanRequest,
  RepoRulesScanResponse,
  RepoRulesApplyRequest,
  RepoRulesApplyResponse,
  RepoRulesCheckResponse,
  RepoRulesStatus,
  RepoRulesPreviewRequest,
  RepoRulesPreviewResponse,
  EditorSetupPresence,
} from '@canopy/protocol/repo-rules';
import type { ReleaseNotesEntry } from '@canopy/protocol/release-notes';
import type {
  SuggestionsState,
  SuggestionsUpdate,
} from '@canopy/protocol/suggestions';
import type {
  OnboardingTipsState,
  OnboardingTipsUpdate,
} from '@canopy/protocol/onboarding-tips';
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
import type {
  TrackedPlanImplementationInput,
  ChatPlanReviewApproval,
} from '@canopy/protocol/remote-control/shell';
import type { AppAdvisorCodeGraphAction } from './types/app-advisor-code-graph';
import type { DataSharingOptInFeature } from '@canopy/protocol/canopy-server';
import type { StarSourceRepositoryResult } from '@canopy/protocol/onboarding';
import type {
  AgentActionError,
  AgentActionErrorCode,
  AgentActionResponse,
  AgentJson,
  AgentWatcherSetupTool,
  AgentWatcherTriggerType,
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
} from './lib/sharing-action-schema';
import type {
  CanopyErrorKind,
  SHARED_ARTIFACT_ERROR_CODES,
  SharedArtifact,
  SharedArtifactAudienceInput,
  SharedArtifactGetResult,
  SharedArtifactListParams,
  SharedArtifactListResult,
  SharedArtifactTakedownParams,
} from '@canopy/protocol/canopy-core';
import type {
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
import type {
  ForeignActivityProjection,
  ForeignActivityStopRequest,
} from '@canopy/protocol/foreign-activity';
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
import type { FileDiffContext } from './types/code-review';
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
import type { LedgerEntriesSearchResult } from '@canopy/protocol/canopy-core';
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
import type {
  ChatInputDeliveryAction,
  SendWhileRunning,
  ChatTurnPhase,
  QueuedMessageRetryBlockedReason,
  QueuedMessageWaitingReason,
  SettingsHeldChange,
} from '@canopy/protocol/remote-control/shell';
export type { ChatTurnPhase } from '@canopy/protocol/remote-control/shell';
export type { SendWhileRunning } from '@canopy/protocol/remote-control/shell';
export type { QueuedMessageWaitingReason } from '@canopy/protocol/remote-control/shell';
export type { QueuedMessageRetryBlockedReason } from '@canopy/protocol/remote-control/shell';
export type { SettingsHeldChange } from '@canopy/protocol/remote-control/shell';
import type { OrgProjectSetupProgress } from '@canopy/protocol/org-projects';
import type {
  GitHubOriginRepository,
  GitHubPreviewResult,
  GitHubPreviewScope,
  GitHubPreviewTarget,
  GitHubReferenceOrigin,
  LinearIssuePreviewRequest,
  LinearIssuePreviewResult,
  LinearPreviewScope,
  LinearTeamKeysResult,
} from '@canopy/protocol/reference-previews';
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
import type { PersistedVisualReference } from '@canopy/agent-transcript/types';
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
  LocalMemorySnapshotRestoreRequest,
  LocalMemorySnapshotRestoreResponse,
} from './types/local-memory';
import type {
  MemorySyncConflict,
  MemorySyncConflictAction,
  MemorySyncControlResult,
  MemorySyncHistoryResult,
  MemorySyncPreviewResult,
  MemorySyncSettingsPatch,
  MemorySyncState,
} from './types/memory-sync';
import type {
  LocalWatcherTarget,
  LocalWatcherRuntimeState,
} from './types/local-watchers';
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
import type {
  ArtifactShareEmailPreference,
  ArtifactShareEmailPreferenceState,
  InstallUpdateEmailPreference,
} from '@canopy/protocol/account-notifications';
import type { AuthDependencyFailure } from '@canopy/protocol/auth-recovery';
import type {
  CreateSharedContainerGrantResponse,
  ListSharedContainerRecipientsResponse,
  ListDismissedSharedContainersResponse,
  ListSharedContainerOwnerDeparturesResponse,
  ListSharedContainersResponse,
  SearchSharedContainerMembersResponse,
  SharedContainerCapability,
  SharedContainerFileStatus,
  SharedContainerForkRequest,
  SharedContainerForkResult,
  SharedContainerForkProvenance,
  SharedContainerPublishedChat,
  SharedContainerPublishedPlan,
  SharedContainerRecipientRequest as SharedContainerRecipientRequestWire,
  SharedContainerCapabilityPackageCounts,
  SharedContainerRevisionPackage,
  SharedContainerRevisionRunConfig,
  SharedContainerType,
  SharedContainerLink,
  SharedContainerLinkAudience,
  SharedContainerLinkClaimResult,
  SharedContainerLinkLanding,
  SharedContainerSummary,
  SharedContainerWithheldFileReason,
} from '@canopy/protocol/shared-containers';
export type {
  SharedContainerForkDestination,
  SharedContainerForkProvenance,
  SharedContainerForkRequest,
  SharedContainerForkResponse,
  SharedContainerForkResult,
} from '@canopy/protocol/shared-containers';
import type {
  DeepLinkResolveShareResponse,
  PublicShareSnapshot as ProtocolPublicShareSnapshot,
} from '@canopy/protocol/share-deep-link';
import type { ResolvedCanopyDataDir } from '@canopy/protocol/brand';
import type {
  DesktopSettingsDeepLink,
  DesktopShareDeepLink,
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
import type { FileDiffImagePreview } from './types/activity-panel';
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
import type {
  GitHubApi,
  PrMergeQueueCursor,
  PrMergeQueuePendingExit,
  PrStatusData,
  WorktreePrStatus,
} from './types/github';
import type {
  GitHubPullRequestNotificationSelection,
  GitHubPullRequestSnapshot,
  GitHubPullRequestTarget,
  GitHubPullRequestWatcherEvent,
  GitHubWatchItem,
  GitHubWorkflowDefinitionGraph,
  GitHubWorkflowJobConclusion,
  GitHubWorkflowJobSnapshot,
  GitHubWorkflowRunConclusion,
  GitHubWorkflowRunIntermediateStatus,
  GitHubWorkflowRunSnapshot,
  GitHubWorkflowRunTransition,
  GitHubWorkflowRunWatchProgress,
  GitHubWorkflowWatcherEvent,
  GitHubPullRequestWatchProgress,
} from './types/github-watchers';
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
  HookScope,
  HookTriggerName,
} from './hooks';
import type {
  EnvironmentConfigView,
  EnvironmentRuntime,
  LoadEnvironmentConfigResponse,
  SaveEnvironmentConfigResponse,
  UserEnvironmentEntryView,
} from '@canopy/execution-engine/types/user-environment';
import type { ChatModel } from '@canopy/execution-engine/types/chat-models';
import {
  CHAT_ATTACHMENT_PROMPT_KINDS,
  isChatAttachmentPromptKind,
  isVisiblePersistedChatMessage,
} from '@canopy/agent-transcript';
// Transcript/chat wire types are owned by the browser-safe
// `@canopy/agent-transcript` package (single source of truth shared with the
// hosted web run viewer, CAN-396); re-exported here so existing
// `@canopy/desktop-shared/types` importers are unchanged.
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
  isThinkingLevel,
  normalizePersistedThinkingLevel,
  normalizeThinkingForUi,
} from '@canopy/execution-engine/thinking';
// Runtime import of the Agent model prefix is safe: `types/agent-models`
// imports from this barrel type-only, so there is no runtime cycle.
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
import type {
  CodeReviewApi,
  ReviewAnnotation,
  ReviewCommentThread,
} from './types/code-review';
import type {
  DeferredToolsReloadBeginRequest,
  DeferredToolsReloadFinishRequest,
  DeferredToolsReloadCancelRequest,
  DeferredToolsReloadAck,
  DeferredToolsReloadEvent,
} from './types/deferred-tools';
import type { CanopyGuestConsent } from './constants/consent';
import type {
  ExecutionState,
  ExecutionSummary,
  Pipeline,
  PipelineInfo,
  PipelinePromotedReconciliation,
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
  AgentArtifactCarryByTurn,
  AgentArtifactNavigationRequest,
  AgentArtifactNavigationResponse,
} from './types/agent-artifacts';

export type {
  AgentArtifactCarryByTurn,
  AgentArtifactCarryReceiptV1,
  AgentArtifactNavigationRequest,
  AgentArtifactNavigationResponse,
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
import { isWorkspaceContextState as isProtocolWorkspaceContextState } from '@canopy/protocol/workspace-context';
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

/** Why the main process broadcast a new workspace context state. */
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

/**
 * `workspace-context:changed` payload: the full state plus the reason, so the
 * renderer can distinguish a deliberate switch (which starts a new Active-from
 * epoch) from a fallback it should explain (`departed`) or a silent membership
 * refresh (`organizations`).
 */
export interface WorkspaceContextSnapshot extends WorkspaceContextState {
  /** Main-owned account generation; older desktop hosts omit it. */
  accountEpoch?: number;
}

export function isWorkspaceContextSnapshot(
  value: unknown,
): value is WorkspaceContextSnapshot {
  return (
    isProtocolWorkspaceContextState(value) &&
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
  /**
   * The revision the caller last observed. When supplied and stale, main
   * rejects the switch instead of letting a second window silently win.
   */
  expectedRevision?: number;
}

/** Transcript reference previews read through main's provider connections. */
export interface ReferencePreviewApi {
  linearScope(): Promise<LinearPreviewScope>;
  linearTeams(): Promise<LinearTeamKeysResult>;
  linearIssue(
    request: LinearIssuePreviewRequest,
  ): Promise<LinearIssuePreviewResult>;
  githubScope(): Promise<GitHubPreviewScope>;
  githubOrigin(origin: GitHubReferenceOrigin): Promise<GitHubOriginRepository>;
  github(target: GitHubPreviewTarget): Promise<GitHubPreviewResult>;
}

/** Preload surface for the Personal/organization context (CAN-2952). */
export interface WorkspaceContextApi {
  get(): Promise<WorkspaceContextSnapshot>;
  set(request: SetWorkspaceContextRequest): Promise<WorkspaceContextSnapshot>;
  onChanged(callback: (state: WorkspaceContextBroadcast) => void): () => void;
}

/**
 * Why a cached catalog may be stale (CAN-2955). `unavailable` means the
 * server does not advertise `org-projects-v1` (or nothing is signed in);
 * `offline` means the last refresh failed to reach the server;
 * `access-changed` means the server refused the context (membership lost).
 */
export type OrgProjectCatalogError =
  | 'unavailable'
  | 'offline'
  | 'access-changed';

/** The desktop's cached catalog for one context: the shared snapshot plus freshness. */
export interface DesktopOrgProjectCatalogSnapshot extends OrgProjectCatalogSnapshot {
  /** True when the projects come from the cache and the last refresh failed. */
  stale: boolean;
  error: OrgProjectCatalogError | null;
  /**
   * Set by a refresh that also asked the server to re-read the organization's
   * repositories from GitHub (CAN-3489). `failed` means that re-read failed or
   * ran past its time box: the catalog itself is current, but may miss new
   * repositories. `not-connected` means the server confirmed no active GitHub
   * connection. Transient and never persisted; absence does not prove a
   * connection exists (older servers and unsupported capabilities omit it).
   */
  repositoriesRefresh?: 'failed' | 'not-connected';
}

export interface OrgProjectsListRequest {
  context: WorkspaceContext;
}

export interface OrgProjectsRefreshRequest {
  context: WorkspaceContext;
  force?: boolean;
  /**
   * First ask the server to re-read the organization's repositories from
   * GitHub, then fetch unconditionally (CAN-3489). Ignored for Personal.
   */
  repositories?: boolean;
}

export interface OrgProjectsSetPreferenceRequest {
  context: WorkspaceContext;
  projectId: string;
  preference: OrgProjectPreference;
}

/** Device-private only: excluded from cloud, Portal and telemetry contracts. */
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

/**
 * Preload surface for reading a work scope's Agent Ledger (the Ledger panel).
 * Every read resolves: failures arrive as `LedgerViewResult` errors.
 */
export interface LedgerApi {
  searchEntries(
    request: LedgerViewSearchRequest,
  ): Promise<LedgerViewResult<LedgerEntriesSearchResult>>;
  getEntry(
    request: LedgerViewEntryRequest,
  ): Promise<LedgerViewResult<LedgerViewEntry>>;
  /** Adds an entry as the person using the panel. */
  addEntry(
    request: LedgerViewAddRequest,
  ): Promise<LedgerViewResult<LedgerViewReceipt>>;
  /** Changes an entry's status or owner as the person using the panel. */
  updateEntry(
    request: LedgerViewUpdateRequest,
  ): Promise<LedgerViewResult<LedgerViewReceipt>>;
  /** One page of the owners the person may assign. */
  listOwners(
    request: LedgerViewOwnersRequest,
  ): Promise<LedgerViewResult<LedgerViewOwnerPage>>;
  /** Committed changes, coalesced by main. */
  onEntriesChanged(
    callback: (event: LedgerViewChangedEvent) => void,
  ): () => void;
  /** One page of the global Feed. */
  searchFeed(
    request: LedgerFeedRequest,
  ): Promise<LedgerViewResult<LedgerFeedPage>>;
  /** A Feed row of another device or a teammate, read only. */
  getFeedEntry(
    request: LedgerFeedEntryRequest,
  ): Promise<LedgerViewResult<LedgerViewEntry>>;
  /** This device's operations and top-level tasks, with their rollups. */
  listFeedWork(
    request: LedgerFeedWorkRequest,
  ): Promise<LedgerViewResult<LedgerFeedWorkPage>>;
}

/**
 * Preload surface for reading a work scope's observed cost (the Cost panel,
 * the Session breakdown, a pipeline run's cost and the usage popover). Every
 * read resolves: failures arrive as `CostViewResult` errors.
 */
export interface CostApi {
  getScope(request: CostScopeRequest): Promise<CostViewResult<CostScopeView>>;
  getChat(request: CostChatRequest): Promise<CostViewResult<CostChatView>>;
  getPipelineRun(
    request: CostPipelineRunRequest,
  ): Promise<CostViewResult<PipelineRunCostView>>;
  refresh(
    request: CostRefreshRequest,
  ): Promise<CostViewResult<CostRefreshReceipt>>;
  /**
   * Marks a scope as on screen in this window until the returned function is
   * called, so main refreshes it shortly after work in it finishes.
   */
  watchScope(scope: CostScopeRef): () => void;
  /** Stored figures changed. Carries scope refs and a revision only. */
  onUpdated(callback: (event: CostUpdatedEvent) => void): () => void;
}

/**
 * Bind an existing Personal checkout to the organization project for the same
 * repository (CAN-3415). Nothing on disk moves; only ownership changes.
 */
export interface OrgProjectConvertWorkspaceRequest {
  workspaceId: string;
  organizationId: string;
  projectId: string;
}
/**
 * Convert a Personal multi-repo project, including temporary combinations,
 * in place (CAN-3532). The definition contains only repositories held by usable
 * organization projects, in local order. At least one held repository is
 * required except for member-created empty projects. Retries reuse the member's
 * private definition. Automatic selection checks all member organizations;
 * Add project and newly gained settings repositories remain strict.
 */
export interface OrgProjectConvertMultiRepoWorkspaceRequest {
  workspaceId: string;
  organizationId: string;
}
/**
 * Convert a Personal Cowork project in place to a new private Cowork project
 * of the organization. Default Chats spaces never convert.
 */
export interface OrgProjectConvertCoworkWorkspaceRequest {
  workspaceId: string;
  organizationId: string;
}
/**
 * Move a Personal project, with every worktree in it, to one of the member's
 * organizations. The member picks the organization explicitly; the selected
 * workspace context does not change.
 */
export interface OrgProjectMoveRequest {
  workspaceId: string;
  organizationId: string;
}
export type OrgProjectMoveResult =
  | {
      ok: true;
      workspaceId: string;
      organizationId: string;
      /** The organization project the workspace is now bound to. */
      projectId: string;
    }
  | {
      ok: false;
      code: OrgProjectMoveErrorCode;
      /** The organization project created before the move failed, when one was. */
      organizationProjectId?: string;
    };
/** Return a converted workspace to its recorded Personal owner (CAN-3415). */
export interface OrgProjectMoveBackToPersonalRequest {
  workspaceId: string;
}
/**
 * Why a conversion was refused. Every refusal leaves the workspace exactly as
 * it was: a conversion either completes or is rolled back to Personal.
 */
export type OrgProjectConversionErrorCode =
  /** The organization-projects flag or the `org-projects-v1` capability is off, or no account is signed in. */
  | 'disabled'
  | 'workspace-not-found'
  | 'workspace-unreadable'
  /**
   * A default Chats space, a multi-repo workspace with no repositories, or a
   * workspace of another conversion's type (single-repo, multi-repo, and
   * Cowork projects convert through their own operations).
   */
  | 'unsupported-workspace'
  /** The workspace already has an organization owner. */
  | 'not-personal'
  /** Not in the organization catalog, not active, not usable by this member, or not a local code project. */
  | 'project-unavailable'
  /** Another workspace on this device is already bound to the project. */
  | 'project-already-bound'
  /**
   * The checkout's repository is not the organization project's repository,
   * or a multi-repo project has a repository no project of the organization
   * holds (CAN-3532).
   */
  | 'repository-mismatch'
  /** The member reached the cap on private organization projects (CAN-3532). */
  | 'member-project-limit'
  /** The checkout's Git remote could not be read. */
  | 'repository-unavailable'
  /** A setup, conversion, or move back of this project or workspace is running. */
  | 'busy'
  | 'offline'
  /** The organization refused or lost the claim; the workspace stayed Personal. */
  | 'conversion-failed'
  /**
   * Automatic conversion only (CAN-3416): the workspace already carries an
   * `ownershipTransfer`, so it was converted once and moved back to Personal.
   * Automatic conversion never converts it again; an explicit one may.
   */
  | 'previously-converted';
export type OrgProjectMoveBackErrorCode =
  | 'workspace-not-found'
  | 'workspace-unreadable'
  /** The workspace has no conversion to undo. */
  | 'not-converted'
  | 'busy'
  /** The organization instance could not be released; nothing changed. */
  | 'release-failed'
  /** The moved activity could not be returned to Personal (CAN-3418); nothing changed. */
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
      /**
       * A Cowork conversion's organization project, when one was created
       * before the failure. It stays unbound; a retry of the same project
       * under the same name reuses it.
       */
      organizationProjectId?: string;
    };
export type OrgProjectMoveBackResult =
  | {
      ok: true;
      workspaceId: string;
      ownershipTransfer: WorkspaceOwnershipTransfer;
    }
  | { ok: false; code: OrgProjectMoveBackErrorCode };
/** Broadcast after a conversion or a move back changed a workspace's owner. */
export interface OrgProjectOwnershipChangedEvent {
  workspaceId: string;
  organizationId: string;
  projectId: string;
  owner: 'organization' | 'personal';
}

/**
 * Why a folder cannot become a member's organization project (CAN-3534). Every
 * refusal is decided before any server call and leaves the folder untouched.
 */
export type OrgMemberFolderRefusalReason =
  /** A subfolder of a repository, not its top-level folder. */
  | 'inside-repo'
  /** A linked git worktree, not the repository's main checkout. */
  | 'linked-worktree'
  /** The folder's project manifest lists more than one repository. */
  | 'multi-repo'
  /** The folder is already bound to an organization project. */
  | 'already-org-project'
  /** The folder is inside another project, or contains one. */
  | 'overlaps-project'
  /**
   * The folder is the app's data folder, contains it, or is inside it other
   * than as a repository the app cloned there (CAN-8418).
   */
  | 'app-data-folder'
  /** The organization has a project for this repository the member cannot use. */
  | 'no-access'
  /** More than one organization project matches this repository. */
  | 'ambiguous'
  /** The folder or its git remote could not be read. */
  | 'unreadable'
  /**
   * A multi-repo project has a repository that is not one of the
   * organization's projects (CAN-3546); `repositories` names them.
   */
  | 'outside-organization';

/** The GitHub repository a folder's origin points at. */
export interface OrgMemberFolderRepository {
  host: 'github.com';
  owner: string;
  name: string;
}

export interface InspectOrgMemberFolderRequest {
  organizationId: string;
  path: string;
}

/**
 * Which of the member's organizations holds a repository the Add project
 * dialog is about to add (the hybrid model's create-time nudge): a folder by
 * its absolute path, or a clone URL. Exactly one of the two.
 */
export type OrgRepositoryOwnerRequest =
  | { path: string; remoteUrl?: undefined }
  | { remoteUrl: string; path?: undefined };

/**
 * What Create new makes from a chosen folder (CAN-3534). The folder decides
 * the kind: a plain folder is Cowork, a top-level git folder is Code.
 */
export type OrgMemberFolderInspection =
  | { kind: 'cowork' }
  | {
      kind: 'code';
      /** `new` makes a private project; otherwise the folder is linked to this organization project. */
      target: 'new' | { projectId: string; projectName: string };
      /** `null` when the folder has no origin, or one outside GitHub. */
      repository: OrgMemberFolderRepository | null;
      /** The Personal project already on this folder, which moves to the organization. */
      personalWorkspaceId?: string;
    }
  /**
   * A multi-repo project folder, or a Personal multi-repo project's root,
   * whose repositories are all the organization's projects (CAN-3546).
   */
  | {
      kind: 'multi-repo';
      repositoryCount: number;
      /** The Personal multi-repo project on this folder, which moves to the organization. */
      personalWorkspaceId?: string;
    }
  | {
      kind: 'refused';
      reason: OrgMemberFolderRefusalReason;
      /** For `outside-organization`: the repositories the organization does not hold. */
      repositories?: string[];
    };

export interface CreateOrgMemberCodeProjectRequest {
  creationKey?: string;
  organizationId: string;
  name: string;
  /** Applies only when creating a new organization definition. */
  privateMemory?: boolean;
  /** Existing git folder to bind in place. Omit to start a new repository. */
  folderPath?: string;
  /** Existing server definition to resume after local setup failed. */
  organizationProjectId?: string;
}

export type CreateOrgMemberCodeProjectResult =
  | { ok: true; organizationProjectId: string; localWorkspaceId: string }
  | {
      ok: false;
      code: 'unavailable' | 'create-failed' | 'limit-reached';
      organizationProjectId?: string;
    }
  /** The folder was refused when it was inspected again at create time. */
  | { ok: false; code: 'refused'; reason: OrgMemberFolderRefusalReason }
  | {
      ok: false;
      code: 'setup-failed';
      organizationProjectId: string;
      /** Why the in-place conversion of an existing folder was refused. */
      conversionCode?: OrgProjectConversionErrorCode;
    };

/**
 * Create a member's multi-repo organization project from Add project
 * (CAN-3546): an empty one whose settings then add its repositories (Create
 * new), or one from a multi-repo project folder (Existing folder).
 */
export interface CreateOrgMemberMultiRepoProjectRequest {
  organizationId: string;
  name: string;
  /** Applies only when creating a new organization definition. */
  privateMemory?: boolean;
  /** Existing folder: a multi-repo project folder or a Personal multi-repo project's root. */
  folderPath?: string;
  /** The local project a failed setup already made; resuming never makes another. */
  localWorkspaceId?: string;
}

export type CreateOrgMemberMultiRepoProjectResult =
  | { ok: true; organizationProjectId: string; localWorkspaceId: string }
  | { ok: false; code: 'unavailable' | 'create-failed' | 'limit-reached' }
  /** Nothing was created: the folder or one of its repositories was refused. */
  | {
      ok: false;
      code: 'refused';
      reason: OrgMemberFolderRefusalReason;
      repositories?: string[];
    }
  /** The local project exists but is not bound yet; retry with its id. */
  | {
      ok: false;
      code: 'setup-failed';
      localWorkspaceId: string;
      /** Why the in-place conversion of the local project was refused. */
      conversionCode?: OrgProjectConversionErrorCode;
    };

/**
 * Check, before anything is staged, which repositories an organization's
 * multi-repo project can take (CAN-3546). The project's settings disable the
 * ones it cannot; adding one is still refused by the add itself.
 */
export interface OrgMultiRepoRepositoryCheckRequest {
  workspaceId: string;
  /** Local checkouts, by absolute path. */
  repoPaths?: string[];
  /** Clone URLs not cloned yet. */
  remoteUrls?: string[];
}

/**
 * `outside`: the organization does not hold the repository. `neutral`: it
 * has no remote, so it is never refused (CAN-3544).
 */
export type OrgMultiRepoRepositoryEligibility =
  | 'eligible'
  | 'outside'
  | 'neutral';

export type OrgMultiRepoRepositoryCheckResult =
  /** Not an organization's multi-repo project: nothing is refused. */
  | { kind: 'not-organization' }
  | {
      kind: 'checked';
      organizationName: string;
      /**
       * Keyed by the requested path or URL. A path whose remote Git could not
       * read is absent; adding it reports that.
       */
      repositories: Record<string, OrgMultiRepoRepositoryEligibility>;
    }
  /** The organization's projects could not be read; `message` says so. */
  | { kind: 'failed'; message: string };

/** Bind a folder in place to an organization project that has no GitHub repository. */
export interface OrgProjectSetupFromFolderRequest {
  projectId: string;
  path: string;
}

/** Preload surface for the organization project catalog (CAN-2955). */
/**
 * Promote the Personal organization into a team in place (CAN-3706), invite
 * into an organization, and bring explicitly selected Personal projects.
 * Main validates every request and reply.
 */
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

/** Result envelope for hosted settings IPC; errors cross as plain data. */
export type AccountOrganizationSettingsResponse =
  | { ok: true; result: unknown }
  | { ok: false; error: SettingsErrorPayload };

/**
 * Hosted account and organization settings (desktop bridge). The renderer
 * names a fixed `SETTINGS_OPERATIONS` entry and its input; main re-validates
 * the name and input, executes the call in an isolated hosted session for the
 * asserted account, and validates the result. The renderer never chooses a
 * URL, method, header, identity, or upload target.
 */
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
  /** Start a stream bound to the calling window; events arrive on `onEvent`. */
  subscribe(request: {
    accountId: string;
    subscriptionId: string;
    scope: SettingsSubscriptionScope;
  }): Promise<AccountOrganizationSettingsResponse>;
  unsubscribe(request: { subscriptionId: string }): Promise<void>;
  onEvent(
    listener: (event: AccountOrganizationSettingsEventMessage) => void,
  ): () => void;
  /** Open the owner's web billing page with a modal preopened (strict). */
  paymentHandoff(
    request: SettingsPaymentHandoffRequest & { accountId: string },
  ): Promise<SettingsPaymentHandoffResult>;
  paymentHandoffAvailability(request: {
    accountId: string;
  }): Promise<SettingsPaymentHandoffAvailability>;
  /** Main asks the renderer to open a hosted settings route (agent actions). */
  onOpenRequest(listener: (route: SettingsRoute) => void): () => void;
  /**
   * Save an organization transcript download: main validates `path` against
   * the two transcript download routes, asks where to save, and fetches with
   * the account's own credential. Local only.
   */
  downloadTranscriptFile(request: {
    accountId: string;
    path: string;
    suggestedName: string;
  }): Promise<SettingsTranscriptDownloadResult>;
}

/** What an organization transcript download did; `saved: false` is a cancelled dialog. */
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

/** One stream event, tagged with the window-local subscription it belongs to. */
export interface AccountOrganizationSettingsEventMessage {
  subscriptionId: string;
  event: SettingsEvent;
}

/** A cloud project a local workspace may link to (CAN-5190). */
export interface CloudProjectLinkCandidate {
  projectId: string;
  name: string;
  matchedRepositories: number;
  totalRepositories: number;
}

/**
 * What the Link to cloud project dialog offers for one workspace: the project
 * it is already linked to, or the Personal projects it matches with the one
 * the server would bind preselected.
 */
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

/** One of the account's cloud projects, as this device sees it (CAN-5192). */
export interface CloudProjectSetupCatalogEntry {
  projectId: string;
  name: string;
  topology: 'single_repo' | 'multi_repo';
  repositoryCount: number;
  /**
   * `here`: a workspace on this device is bound to it. `needs-attention`: a
   * setup here stopped (`errorCode`) and waits for the user to set it up again.
   */
  state: 'available' | 'setting-up' | 'here' | 'needs-attention';
  /** Why the setup stopped; set only with `needs-attention`. */
  errorCode?: CloudProjectSetupErrorCode;
  workspaceId: string | null;
  /** Repositories added on another device that this one has not decided on. */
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
  /** `host/owner/name`, for the row's description. */
  remoteKey: string;
  /** The project root: always set up with the project. */
  root: boolean;
}

export type CloudProjectSetupOptions =
  | {
      status: 'ok';
      projectId: string;
      name: string;
      topology: 'single_repo' | 'multi_repo';
      repositories: CloudProjectSetupRepositoryOption[];
      /** The remembered clone folder, or null when none was chosen yet. */
      destinationRoot: string | null;
    }
  | {
      status: 'unavailable';
      reason: 'unavailable' | 'offline' | 'project-unavailable';
    };

export interface CloudProjectSetupRequest {
  projectId: string;
  /** The manifest repositories to clone; the root, when there is one, included. */
  repositoryIds: string[];
  /** An absolute folder the project folder is created in. */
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

/** Pushed on `cloud-projects:setup-progress` while a setup runs. */
export interface CloudProjectSetupProgress {
  projectId: string;
  phase: string;
  state: 'running' | 'done' | 'failed';
  repository?: { index: number; count: number; name: string };
  percent?: number;
  workspaceId?: string;
  errorCode?: CloudProjectSetupErrorCode;
}

/** Why a cloud chats reconnect did not restore the cloud session. */
export type CloudChatsReconnectResult =
  | { ok: true }
  | {
      ok: false;
      reason: 'disabled' | 'unauthenticated' | 'offline' | 'failed';
    };

/** A file the user picked or dropped, read by the renderer for upload. */
export interface CloudChatAttachmentUploadFile {
  name: string;
  mimeType: string;
  bytes: Uint8Array;
}

/** The cloud chat an attachment uploads to: its key and its web core scope. */
export interface CloudChatUploadTarget {
  /** The chat's `web-core:` key. */
  key: string;
  workspaceId: string;
  worktreeId: string;
}

/** A cloud chat attachment upload through main (CAN-5972, CAN-5988). */
export type CloudChatAttachmentUploadResult =
  | {
      ok: true;
      attachmentId: string;
      /** The uploaded attachment as a message send references it. */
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
        /** Sent, and its answer never came: it may be stored (CAN-7196). */
        | 'unknown';
      /** The web core's own words for a refusal it explained (CAN-6369). */
      message?: string;
    };

/**
 * A file the person picked, added to a cloud project's shared workspace
 * files, or a new version of one (CAN-7008). The operation id keys the
 * upload, so Try again resends under the same one.
 */
export interface CloudWorkspaceFileUploadRequest {
  /** The project's web core workspace id. */
  workspaceId: string;
  operationId: string;
  /** With `expectedVersionId`, a new version of this file. */
  replaceFileId?: string;
  expectedVersionId?: string;
  name: string;
  mimeType: string;
  bytes: Uint8Array;
}

/**
 * A workspace file upload through main (CAN-7008). `unknown`: the upload was
 * sent and no answer came back, so the file may have been stored; main never
 * retries it.
 */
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
      /** The web core's own words for a refusal it explained. */
      message?: string;
    };

/**
 * One of a cloud chat's files to save to this computer: an attachment or a
 * deliverable of the chat, or a shared file of its project (CAN-6587).
 */
export interface CloudChatFileDownloadRequest {
  kind: 'attachment' | 'deliverable' | 'workspace-file';
  id: string;
  /** The save dialog's suggested name; the user picks the path. */
  filename: string;
}

/** A cloud chat's file saved through main (CAN-6587). */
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

/**
 * Main's Files wake of a sleeping cloud chat (CAN-6724): woke it, or why
 * not. `not_open` is a chat this window doesn't follow; `refused` is the web
 * core's answer that it is still not awake or can't be woken by a read.
 */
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

/** Cloud cowork chats over the web core (CAN-4185). */
/** A server this computer lets the account's cloud chats reach (CAN-6176). */
export interface CloudReachBackServerView {
  readonly serverId: string;
  readonly configId: string;
  readonly displayName: string;
  /** The tools cloud chats may use; null allows every tool. */
  readonly enabledTools: readonly string[] | null;
  /** Of those, the tools that run without asking on this computer. */
  readonly allowWithoutAsking: readonly string[];
  readonly allowedAt: string;
  /** Why its last cloud chat call couldn't reach it; null once one does. */
  readonly unreachable: string | null;
}

/** One call a cloud chat made on this computer; never its arguments or result. */
export interface CloudReachBackActivityView {
  readonly at: string;
  readonly chat: { readonly id: string; readonly title: string } | null;
  readonly serverId: string;
  readonly configId: string;
  /** Null when the call started the server rather than a tool. */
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
  /** The account the person saw when they agreed; another one is refused. */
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

/** Letting cloud chats reach this computer's MCP servers (CAN-6176). */
export interface CloudReachBackApi {
  list(): Promise<readonly CloudReachBackServerView[]>;
  /** Newest first, at most 200. */
  activity(): Promise<readonly CloudReachBackActivityView[]>;
  allow(request: CloudReachBackAllowRequest): Promise<CloudReachBackResult>;
  /** Stops serving the server at once, then removes its cloud connection. */
  disallow(serverId: string, configId: string): Promise<CloudReachBackResult>;
}

export interface CloudChatsApi {
  /** The user's Reconnect: one remint of the cloud session in main, throttled there. */
  reconnect(): Promise<CloudChatsReconnectResult>;
  /** Uploads one file to a cloud chat over main's web core connection. */
  uploadAttachment(
    target: CloudChatUploadTarget,
    file: CloudChatAttachmentUploadFile,
  ): Promise<CloudChatAttachmentUploadResult>;
  /**
   * Adds one file to a cloud project's shared workspace files, or a new
   * version of one, over main's web core connection (CAN-7008).
   */
  uploadWorkspaceFile(
    request: CloudWorkspaceFileUploadRequest,
  ): Promise<CloudWorkspaceFileUploadResult>;
  /**
   * Saves one of a cloud chat's files to a path the user picks in a save
   * dialog, reading it over main's web core connection.
   */
  downloadFile(
    target: CloudChatUploadTarget,
    file: CloudChatFileDownloadRequest,
  ): Promise<CloudChatFileDownloadResult>;
  /**
   * Wakes the sleeping sandbox of a cloud chat this window has open, once,
   * for its Files panel (CAN-6724). Main sends the wake on its own web core
   * connection; the renderer relay never can.
   */
  wakeFiles(target: CloudChatUploadTarget): Promise<CloudChatFilesWakeResult>;
}

/**
 * What a cloud copy of a desktop skill or plugin would send (CAN-6176 9c):
 * the analysis the consent dialog shows, made in main from the local catalog
 * entry alone.
 */
export interface CloudCopyAnalyzeRequest {
  /** The desktop catalog entry: `skill:custom:app/<name>` or `plugin:<marketplace>/<name>`. */
  entryId: string;
  /** The cloud chat's account; the copy is refused for any other. */
  expectedAccountId: string;
}

/**
 * Who already sees the cloud copy an "Add to cloud" updates: a skill linked
 * to a copy this account shares keeps that copy's audience (CAN-6176).
 * `public_link` is a private copy with a public link.
 */
export type CloudCopyAudience =
  | 'private'
  | 'public_link'
  | 'team'
  | 'organization';

export type CloudCopyAnalyzeResult =
  | {
      ok: true;
      analysis: PipelinePackageAnalysisSummary;
      /** Who sees the copy this adds or updates; the dialog says so. */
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
  /** The cloud-copy analysis of a custom skill or an installed plugin. */
  analyze(request: CloudCopyAnalyzeRequest): Promise<CloudCopyAnalyzeResult>;
}

/** Linking a local workspace to its cloud project identity (CAN-5190). */
export interface CloudProjectsApi {
  findLink(workspaceId: string): Promise<CloudProjectLinkOptions>;
  link(request: CloudProjectLinkRequest): Promise<CloudProjectLinkResult>;
  /** The account's cloud projects and which this device has (CAN-5192). */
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
  sharedMultiRepo: {
    prepare(
      params: PrepareSharedMultiRepoParams,
    ): Promise<PreparedSharedMultiRepo>;
    create(
      params: SharedMultiRepoCreateCommand,
    ): Promise<SharedMultiRepoCreationStatus>;
    getCreation(key: string): Promise<SharedMultiRepoCreationStatus | null>;
    listCreations(): Promise<readonly SharedMultiRepoCreationStatus[]>;
  };
  /**
   * Whether the member can create Code projects in this organization
   * (CAN-3534): Cowork create eligibility plus the server's
   * `org-member-code-projects-v1` capability.
   */
  getMemberCodeEligibility(
    organizationId: string,
  ): Promise<'eligible' | 'ineligible'>;
  /** Decide what Create new makes from a folder, before anything is created. */
  inspectFolder(
    request: InspectOrgMemberFolderRequest,
  ): Promise<OrgMemberFolderInspection>;
  /**
   * The member's organization that holds this folder's or clone URL's
   * repository, so Add project can offer to add it there instead.
   */
  findRepositoryOwner(
    request: OrgRepositoryOwnerRequest,
  ): Promise<OrgRepositoryOwnerLookup>;
  /** Create (or resume, or link) a member's organization Code project. */
  createMemberCodeProject(
    request: CreateOrgMemberCodeProjectRequest,
  ): Promise<CreateOrgMemberCodeProjectResult>;
  /** Create (or resume) a member's multi-repo organization project (CAN-3546). */
  createMemberMultiRepoProject(
    request: CreateOrgMemberMultiRepoProjectRequest,
  ): Promise<CreateOrgMemberMultiRepoProjectResult>;
  /** Which repositories an organization's multi-repo project can take (CAN-3546). */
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
  /**
   * Move a Personal project to one of the member's organizations, chosen in
   * the sidebar's Move to organization dialog.
   */
  moveWorkspace(request: OrgProjectMoveRequest): Promise<OrgProjectMoveResult>;
  /** Service-level (CAN-3415); the sidebar's Move uses {@link moveWorkspace}. */
  convertWorkspace(
    request: OrgProjectConvertWorkspaceRequest,
  ): Promise<OrgProjectConversionResult>;
  /** The rollback for {@link convertWorkspace}; works with the flag off. */
  moveBackToPersonal(
    request: OrgProjectMoveBackToPersonalRequest,
  ): Promise<OrgProjectMoveBackResult>;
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
  setPreference(
    request: OrgProjectsSetPreferenceRequest,
  ): Promise<DesktopOrgProjectCatalogSnapshot>;
  onChanged(
    callback: (snapshot: DesktopOrgProjectCatalogSnapshot) => void,
  ): () => void;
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

// ---------------------------------------------------------------------------
// Standalone chat constants
// ---------------------------------------------------------------------------

export { STANDALONE_CHAT_PROJECT_ID } from '@canopy/protocol/chat-targets';
export const DEFAULT_CHAT_PROJECT_ID = 'default';
export const DEFAULT_CHAT_PROJECT_NAME = 'Default';

/** LEGACY cowork worktreeId slot; see `@canopy/protocol/chat-targets`. */
export { COWORK_HOME_WORKTREE_ID } from '@canopy/protocol/chat-targets';
export type {
  PrimaryChatProtectedOperation,
  PrimaryChatRefusal,
} from '@canopy/protocol/chat-targets';

/**
 * Cowork workspace id that is always guaranteed to exist — the successor to
 * {@link DEFAULT_CHAT_PROJECT_ID}. The cowork-workspace CRUD layer
 * (`cowork-workspace-crud.ts`) creates this workspace on first list if it is
 * missing, and rejects deleting it, mirroring the old "Default project"
 * guarantee without granting it any other special treatment (it can be
 * renamed like any other cowork workspace). The one-time
 * `standalone-chat` → cowork migration also lands the legacy `'default'`
 * chat project at this same id (see `cowork-migration.ts`).
 */
export {
  DEFAULT_COWORK_WORKSPACE_ID,
  ORG_DEFAULT_COWORK_WORKSPACE_ID_PREFIX,
  defaultCoworkWorkspaceIdForContext,
  isDefaultCoworkWorkspaceId,
  isOrgDefaultCoworkWorkspaceId,
  orgDefaultCoworkWorkspaceId,
} from '@canopy/protocol';

/**
 * Names earlier versions auto-assigned to {@link DEFAULT_COWORK_WORKSPACE_ID}.
 * A stored name outside this set was chosen by the user and is never
 * rewritten by the rename migration, nor withheld by the surfaces that
 * decline to name the catch-all.
 *
 * Re-exported from `@canopy/protocol/ui-labels`, where the shared sidebar and
 * the desktop renderer read the same list without main-process imports.
 */
export { LEGACY_DEFAULT_COWORK_WORKSPACE_NAMES } from '@canopy/protocol';

/**
 * Sentinel project id used by the Plan Exploration chat scope. A plan-explore
 * chat reuses the existing worktree-chat machinery: it flows through the same
 * chatStore / IPC / session paths as a normal worktree chat, but with
 * `projectId = PLAN_EXPLORE_CHAT_PROJECT_ID` and `worktreeId = planId`. The
 * main process resolves the sentinel's real working directory and chat-tabs
 * file via a persisted planId → target registry. Lives alongside
 * {@link STANDALONE_CHAT_PROJECT_ID} so storage keyed by
 * `(projectId, worktreeId)` keeps plan-explore sessions isolated.
 */
export const PLAN_EXPLORE_CHAT_PROJECT_ID = 'plan-explore-chat';

/**
 * Sentinel project id used by the Code Review chat scope. A code-review chat
 * reuses the existing worktree-chat machinery with
 * `projectId = CODE_REVIEW_CHAT_PROJECT_ID` and `worktreeId = <real
 * worktreeId>`. The main process resolves the sentinel's real working
 * directory and chat-tabs file via a persisted worktreeId → project registry,
 * mirroring {@link PLAN_EXPLORE_CHAT_PROJECT_ID}.
 */
export const CODE_REVIEW_CHAT_PROJECT_ID = 'code-review-chat';

/**
 * Sentinel project id for the local Cursor approval-check diagnostic. Main
 * requests approvals under it and the Experiments panel filters on it, so the
 * two sides must share this constant.
 */
export const CURSOR_APPROVAL_CHECK_PROJECT_ID = 'cursor-approval-check';

/**
 * The approval scope of reach-back prompts (CAN-6176 Q3): main asks under it
 * and the main window's prompt host shows only its requests.
 */
export const CLOUD_REACH_BACK_APPROVAL_PROJECT_ID = 'cloud-reach-back';

/**
 * Reserved app-managed workspace id used to key view state (panel layout and
 * other worktree-scoped renderer state) for the shared-container recipient
 * surface, with the containerId in the `worktreeId` slot — the same shape App
 * Advisor uses. It is NOT a user workspace and must never appear in
 * `workspaces/index.json`; `paths.ts` routes it to
 * `app-workspaces/shared-container-viewer/` so nothing is written under the
 * user workspace root. Sealed replica content stays at
 * `shared-containers/{containerId}/revisions/{revisionId}/`, so purging a
 * revision never rewrites view state.
 */
// A literal, so the storage ownership census can resolve the paths keyed by
// it; `satisfies` keeps it equal to the reserved ID.
export const SHARED_CONTAINER_VIEWER_PROJECT_ID =
  'shared-container-viewer' satisfies typeof APP_SCOPE_PROJECT_IDS.sharedContainerViewer;

/**
 * Scope key for the code-review chat sentinel scope: the sentinel scope's
 * `worktreeId`, encoding the real project and worktree. Historical
 * `projectId--worktreeId` keys remain valid storage identities. See
 * {@link buildCodeReviewScopeKey}.
 */
export {
  buildCodeReviewScopeKey,
  parseCodeReviewScopeKey,
  type CodeReviewScopeKeyIdentity,
  type CodeReviewScopeTarget,
} from './lib/code-review-scope';

// ---------------------------------------------------------------------------
// App Advisor identity constants
// ---------------------------------------------------------------------------

/**
 * Synthetic project id used by the App Advisor (a local, embedded Canopy
 * assistant). Lives alongside `STANDALONE_CHAT_PROJECT_ID` so that storage
 * keyed by `(projectId, worktreeId)` keeps the App Advisor isolated from
 * real projects. The App Advisor is *not* exposed via the Canopy Portal wire
 * protocol — see `packages/protocol/src/remote-control/shell/index.ts`.
 */
export { APP_ADVISOR_PROJECT_ID } from '@canopy/protocol/chat-targets';

/**
 * Permanent legacy, read-only worktree slot paired with
 * {@link APP_ADVISOR_PROJECT_ID}. Data created before App Advisor Work Entries
 * remains addressable through this id (most notably legacy archives), but new
 * App Advisor chats and messages must use a Work Entry id as `worktreeId`.
 */
export const APP_ADVISOR_WORKTREE_ID = 'global';

// ---------------------------------------------------------------------------
// Pipeline Editor chat identity constants
// ---------------------------------------------------------------------------

/**
 * Synthetic project id used by the embedded Pipeline-Editor chat drawer (the
 * AI assistant that edits the mounted pipeline YAML live and auto-saves). Lives
 * alongside the other chat-scope sentinels so storage keyed by
 * `(projectId, worktreeId)` keeps pipeline-editor sessions isolated from real
 * projects and from the App Advisor. Co-located chat tabs are keyed on this
 * projectId by `resolveChatTabsFilePath`.
 */
export const PIPELINE_EDITOR_PROJECT_ID = 'pipeline-editor';

/**
 * Synthetic worktree id paired with {@link PIPELINE_EDITOR_PROJECT_ID}.
 *
 * MUST be unique and MUST NOT reuse `'global'`. The backend `ipc/chat.ts`
 * routes App Advisor on a *partial* target match
 * (`projectId === APP_ADVISOR_PROJECT_ID || worktreeId === APP_ADVISOR_WORKTREE_ID`)
 * and then throws when the full target does not match. Because
 * {@link APP_ADVISOR_WORKTREE_ID} is `'global'`, a pipeline-editor chat with
 * `worktreeId: 'global'` would satisfy that partial check, enter the App
 * Advisor branch, fail its full-target assertion, and be rejected with
 * "Invalid App Advisor chat target." A distinct `'pipeline-editor'` value
 * avoids the collision entirely. Tab co-location is unaffected —
 * `resolveChatTabsFilePath` keys the directory on the projectId, not the
 * worktree id, so any non-`'global'` value distinct from the other worktree
 * sentinels works.
 */
export const PIPELINE_EDITOR_WORKTREE_ID = 'pipeline-editor';

export {
  isLegacyWorkflowArchiveScopeId,
  isReadableLegacyWorkflowArchiveScopeId,
  isWorkflowAssistantScopeId,
  LEGACY_WORKFLOW_QUARANTINE_SCOPE_ID,
} from '@canopy/protocol/chat-targets';

/** Every worktree slot the workflow assistant uses, the legacy shared one included. */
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

/**
 * A Pipeline Editor chat a turn can run in: the shared legacy editor scope
 * (until phase 01g3 makes it read-only) or a workflow assistant `wf-<uuid>`
 * scope. A `wf-legacy-*` archive only reads.
 */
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

/**
 * The definition a workflow assistant chat scope belongs to. A draft is a
 * workflow that has not been saved yet; `draftKey` is minted by the editor.
 */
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
  /**
   * An owner's Library drawer chat (phase 01g2): bound to no one workflow, so
   * its turns may open and create workflows.
   */
  | { readonly kind: 'library' };

// ---------------------------------------------------------------------------
// Settings types
// ---------------------------------------------------------------------------

export type { StarSourceRepositoryResult };

export interface GitHubCliStatus {
  authenticated: boolean;
  username: string | null;
  error: string | null;
  /**
   * `tokenSource` reported by `gh auth status --json hosts` for the active
   * github.com entry. Typical values include `keyring`, file paths, or an
   * env var name like `GH_TOKEN` / `GITHUB_TOKEN`.
   */
  tokenSource: string | null;
  /**
   * True when {@link tokenSource} is an environment variable masking gh's
   * credential store. While this is true the gh CLI cannot perform an
   * interactive `gh auth login` and the Accounts UI must direct the user to
   * unset the variable instead.
   */
  envOverride: boolean;
  /**
   * Name of the env var when {@link envOverride} is true (`GH_TOKEN`,
   * `GITHUB_TOKEN`, …), or `null` otherwise.
   */
  envOverrideName: string | null;
  /**
   * True when gh has a credential-store login on file (any non-env entry
   * reported by `--json hosts`), even if an env var is currently masking
   * it. Only used internally to vary copy in the warning — the masked
   * credential-store login is intentionally not surfaced as the "current
   * account" because it isn't the auth in effect.
   */
  hasCredentialStoreLogin: boolean;
}

/**
 * How the currently-known Git executable path was resolved. Surfaced in
 * {@link GitExecutableStatus.source} so the renderer can explain provenance
 * ("auto-detected on PATH", "installed via winget", "manually selected", …).
 *
 * - `cache` — restored from the persisted {@link PreferencesData.gitExecutablePath}.
 * - `auto-detected` — discovered on `PATH`/well-known locations during detection.
 * - `browse` — chosen by the user through the native file picker.
 * - `user-selected` — Linux: the explicit user choice (saved selection or
 *   override), revalidated by detection. A broken one is reported, never
 *   replaced.
 * - `login-path` — Linux: found on the refreshed login-shell `PATH`.
 * - `system` — Linux: found at the standard system location.
 * - `winget-install` — produced by the winget install flow.
 * - `not-found` — no usable Git executable is currently known.
 */
export type GitExecutableSource =
  | 'cache'
  | 'auto-detected'
  | 'browse'
  | 'user-selected'
  | 'login-path'
  | 'system'
  | 'winget-install'
  | 'not-found';

/**
 * Lifecycle phase of a winget-driven Git install, carried by
 * {@link GitExecutableInstallProgress.phase} on the
 * `IPC_CHANNELS.gitExecutableInstallProgress` push channel.
 */
export type GitInstallProgressPhase =
  | 'starting'
  | 'running'
  | 'verifying'
  | 'success'
  | 'failure';

/**
 * Canonical response shape for the Git executable detection/validation flow.
 * Returned by every `IPC_CHANNELS.gitExecutable*` request channel
 * (`status` / `redetect` / `browse` / `install-winget`) and consumed by the
 * renderer's Git-status hook/components. Backend handlers produce it; the
 * frontend treats it as read-only.
 */
export interface GitExecutableStatus {
  /** Host platform the status was computed on. */
  platform: NodeJS.Platform;
  /** Whether a usable Git executable is required for this platform/build. */
  required: boolean;
  /** True when a validated Git executable is available for use. */
  ready: boolean;
  /** Absolute path to the resolved Git executable, or `null` when unknown. */
  path: string | null;
  /** Reported `git --version` string, or `null` when unknown/unvalidated. */
  version: string | null;
  /** How {@link path} was resolved. */
  source: GitExecutableSource;
  /** True when `winget` is available to drive an automated install. */
  wingetAvailable: boolean;
  /** ISO-8601 timestamp of when this status was computed. */
  checkedAt: string;
  /** Human-readable error detail when detection/validation failed. */
  error?: string;
}

/**
 * Progress event emitted on `IPC_CHANNELS.gitExecutableInstallProgress`
 * (main → renderer) while a winget Git install runs. The terminal `success` /
 * `failure` phases may carry the resolved {@link path}/{@link version} or an
 * {@link error}.
 */
export interface GitExecutableInstallProgress {
  /** Current lifecycle phase of the install. */
  phase: GitInstallProgressPhase;
  /** Short human-readable status message for the current phase. */
  message: string;
  /** Raw command output streamed so far, when available. */
  output?: string;
  /** Resolved Git executable path once the install succeeds. */
  path?: string;
  /** Resolved `git --version` string once the install succeeds. */
  version?: string;
  /** Failure detail when {@link phase} is `failure`. */
  error?: string;
}

export interface AgentProviderAuthStatus {
  authenticated: boolean;
  accountLabel: string | null;
  detail: string | null;
  error: string | null;
  /**
   * Structured subscription-account identity, populated for subscription
   * logins. Additive and optional; the auth fingerprint format is unchanged.
   */
  accountEmail?: string | null;
  /** Raw provider plan/subscription type string (not normalized). */
  planType?: string | null;
  /** The selected ChatGPT workspace's display name (Codex 0.165+), if known. */
  workspaceName?: string | null;
  /** How the provider is authenticated, used to gate turn attribution. */
  accountKind?: 'subscription' | 'api_key' | 'bedrock' | 'unknown';
  /**
   * Renderer-safe opaque fingerprint for account-change detection. This must
   * never contain raw credentials.
   */
  authFingerprint?: string | null;
  /**
   * True when the status is NOT a confirmed logout, so `authenticated: false`
   * means "unknown". Consumers must NOT treat an unknown status as signed out
   * for gating or billing.
   *
   * Set both when the probe itself failed (spawn/timeout/parse) and when the
   * probe *succeeded* but returned an indeterminate answer — e.g. Codex
   * `account/read` reporting `{ account: null, requiresOpenaiAuth: false }`,
   * which is a custom `model_provider` that does not use OpenAI auth at all,
   * not a signed-out user.
   */
  probeFailed?: boolean;
  /**
   * True when the effective spawn environment supplies a provider credential
   * the probe itself could not see — an `ANTHROPIC_API_KEY` / Bedrock / Vertex
   * redirect (or the Codex equivalent) injected through Canopy Environments.
   *
   * The probe deliberately runs with the Environments injector disabled, so
   * `authenticated: false` for such a user is a probe artifact, not a logout.
   * Main already ORs this into its own lane availability
   * (`default-model-lane-resolver.ts`); the renderer must OR it into
   * `nativeAuthTriState` too, or main and the renderer answer differently for
   * the same user in the same state — a false dead-end banner and a wrong
   * composer seed while every send succeeds.
   *
   * KNOWN LIMITATION: this is resolved for the GLOBAL Environments runtime slot
   * only. `EnvironmentRuntimeAssignments` also has per-workspace overrides,
   * which main resolves (it passes the workspace id the spawn will use) and the
   * renderer cannot — the auth status is a single process-wide read. A
   * workspace-only credential therefore still reads as UNKNOWN/false here.
   */
  userSuppliedCredential?: boolean;
  /**
   * Whether retrying the probe could plausibly produce a different answer.
   * Absent/`true` (the default) means yes — a thrown probe is transient, so
   * callers may shorten the cache TTL to retry soon.
   *
   * `false` marks a `probeFailed` status that is a STABLE unknown: the probe
   * succeeded and will keep returning the same indeterminate answer, so the
   * retry-soon TTL must not apply. Codex `{ account: null, requiresOpenaiAuth:
   * false }` is the case that matters — a custom `model_provider` account sits
   * here permanently, and clamping it to the probe-failure TTL would poll ~10x
   * more often forever to re-learn an answer that never changes.
   *
   * Only the Codex cache path reads this today, because only Codex can produce
   * a stable unknown: Claude sets `probeFailed` exclusively from a thrown probe,
   * which is transient by definition and must keep the short retry TTL. Mirror
   * the check on the Claude path if a stable-unknown Claude state is ever added.
   */
  probeRetryable?: boolean;
}

export interface LinearStatus {
  authenticated: boolean;
  displayName: string | null;
  error: string | null;
}

/** The device AI gateway and the id its models and key are keyed by. */
export interface LocalModelGatewayState {
  organizationId: string;
  /** Null until a gateway is first saved on this device. */
  gateway: PersonalAiGatewayConfig | null;
  /** The preset the gateway's custom URL belongs to; absent means none. */
  gatewayKind?: AiGatewayKind | null;
}

export interface LocalModelGatewayConnectInput {
  expectedOrganizationId: string;
  baseUrl: string;
  /** The preset chosen in setup; a custom Bob URL needs it. */
  kind?: AiGatewayKind;
  /** Omitted to reuse this device's stored key for the same endpoint. */
  apiKey?: string;
}

/** Errors cross IPC as plain settings payloads, like hosted settings. */
export type LocalModelGatewayResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: SettingsErrorPayload };

/** Sign-in found one gateway on the account and another on this device. */
export interface LocalModelGatewayMigrationChoice {
  deviceBaseUrl: string;
  deviceDisplayName: string | null;
  accountBaseUrl: string;
  accountDisplayName: string | null;
  /** The account gateway revision shown; replacing it must match. */
  accountRevision: string;
}

/** `device` replaces the account's gateway; `account` keeps it. */
export type LocalModelGatewayMigrationDecision = 'device' | 'account';

export interface ModelGatewayCredentialState {
  secureStorageFailure?: SecureStorageFailure;
  organizationId: string;
  apiKey: string;
  baseUrlAtSave: string;
  updatedAt?: string;
  lastValidatedAt?: string;
  lastError?: string;
  storageAvailable: boolean;
  /**
   * No key matches the requested URL, but this computer holds one saved for
   * another URL of the same gateway. Status only: that key can't send.
   */
  keyForOtherUrl?: true;
  /** This computer opted out of the Personal gateway (CAN-7657). */
  notUsedOnThisComputer?: true;
}

export interface ModelGatewayCredentialValidation {
  secureStorageFailure?: SecureStorageFailure;
  valid: boolean;
  error: string | null;
}

export interface ModelGatewayCredentialInput {
  organizationId: string;
  baseUrl: string;
  apiKey: string;
  /**
   * The preset a custom gateway URL belongs to, so the key is checked the
   * way that gateway expects. Omitted uses the routed gateway's kind.
   */
  kind?: AiGatewayKind;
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
  /** Included for exact identifier searches when attachment data is available. */
  attachments?: LinearTicketAttachment[];
  /** Only true proves the attachment list is complete. Missing means unknown. */
  attachmentsComplete?: boolean;
}

export interface ResolvePullRequestRequest {
  /** Absolute path of the repo whose origin remote scopes bare PR numbers. */
  repoPath: string;
  /** A GitHub PR URL, "#123", or a bare PR number. */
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
  /** Absolute path of the repo whose origin remote is listed. */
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
  /** Head branch lives in a fork — cannot be checked out from this repo. */
  isCrossRepo: boolean;
  /** Latest pull-request update time, when supplied by the source. */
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
  /** Absolute path of the repo whose origin remote is inspected. */
  repoPath: string;
  /** Skip the cached slug and read origin again; the read replaces the entry. */
  fresh?: boolean;
}

export interface RepoSlug {
  owner: string;
  repo: string;
}

/** Null when the repo has no GitHub origin remote. */
export type GetRepoSlugResponse = RepoSlug | null;

// ---------------------------------------------------------------------------
// Canopy Cloud account types
// ---------------------------------------------------------------------------

export type CanopyServerAccountInfo = ProtocolCanopyServerAccountInfo;

export type CanopyServerStatus = ProtocolCanopyServerStatus & {
  secureStorageFailure?: SecureStorageFailure;
};

/**
 * How the saved Canopy Cloud credential authenticates against the cloud.
 *
 * - `oauth`: credential obtained via the desktop OAuth authorization-code flow.
 * - `api_key`: credential entered manually as an API key.
 * - `guest`: credential minted for an anonymous guest session (CAN-934); the
 *   desktop holds a `csk_` key bound to a device-scoped anonymous user.
 */
export type CanopyCloudAuthMode = 'oauth' | 'api_key' | 'guest';

/**
 * Provenance of the saved Canopy Cloud credential. Mirrors the web
 * `UserApiKeySource` contract but uses the desktop-local lowercase spelling.
 *
 * - `manual`: a manually-entered API key.
 * - `oauth_desktop`: a desktop key minted by the OAuth authorization-code flow.
 * - `guest`: a device-scoped key minted for an anonymous guest session
 *   (CAN-934). It satisfies `isCanopyCloudConnected` like any other credential,
 *   and is overwritten with `oauth_desktop` once the guest signs in.
 */
export type CanopyCloudCredentialSource = 'manual' | 'oauth_desktop' | 'guest';

/** Why the renderer asks main to re-check the OS credential store. */
export interface SecureStorageRecheckRequest {
  /** `retry`: the person's Try again. `shown`: a notice appeared; throttled. */
  readonly trigger: 'retry' | 'shown';
}

export interface SecureStorageRecheckResult {
  /** Whether the re-check changed the remembered credential store state. */
  readonly changed: boolean;
}

/**
 * Renderer-safe view of the saved Canopy Cloud account.
 *
 * This is the single cross-boundary settings shape returned by
 * `loadCanopyCloudAccount`, `saveCanopyCloudApiKey`,
 * `clearCanopyCloudApiKey`, the OAuth login/disconnect methods. It
 * intentionally omits the raw API key so most renderers receive only metadata
 * derived from it. The Accounts settings UI can explicitly call
 * `loadCanopyCloudApiKey` to populate its editable secret field, matching the
 * Linear token settings behavior.
 *
 * - `hasApiKey` mirrors whether a credential is currently in secure storage.
 *   It stays `true` for OAuth-created credentials too, for backward
 *   compatibility with callers that only check for a usable credential.
 * - `authMode` / `credentialSource` describe how the saved credential was
 *   obtained. They are `null` when no credential is saved.
 * - `serverApiKeyId` is the cloud-side API-key id for an OAuth-created
 *   credential, used for best-effort self-revocation on disconnect. Omitted
 *   for manual keys.
 * - `capabilities` reflects the most recent well-known endpoint snapshot
 *   for the saved key (empty before the first successful validate/save, or
 *   when no key is saved).
 * - `account` mirrors the most recent account endpoint response.
 * - `organizations` / `teams` mirror the account response so main-process
 *   feature-flag targeting can use the saved snapshot when network probes fail.
 * - `createdAt` / `updatedAt` track the secure-store entry's lifetime.
 * - `storageAvailable` is `false` when the secure-storage policy refuses
 *   new credential writes, so the Accounts UI can show
 *   the matching error path even before any save is attempted.
 *
 * This shape MUST NEVER contain the raw API key.
 */
/**
 * Outcome of a secure-store account read.
 *
 * - `ok` — authoritative, including a genuinely absent account file.
 * - `unavailable` — native storage could not read the ciphertext; typed
 *   metadata distinguishes refusal, probe, and operation failures.
 * - `error` — a filesystem or decoded-data validation failure.
 */
export type CanopyCloudAccountReadStatus = 'ok' | 'unavailable' | 'error';

export interface CanopyCloudAccountPublicState {
  /** Only present in an on-demand refresh response after a fresh snapshot applies. */
  accountProbeApplied?: true;
  /** Definitive rejection of the current non-guest credential; absent otherwise. */
  sessionExpired?: true;
  secureStorageStatus?: SecureStorageDiagnostic;
  secureStorageFailure?: SecureStorageFailure;
  /**
   * Outcome of the underlying secure-store read, so a renderer can tell an
   * authoritative signed-out state apart from a degraded one.
   *
   * The store collapses every non-`ok` read to a `null` entry, which serializes
   * into a shape indistinguishable from a real sign-out (`hasApiKey: false`, no
   * `account`). Because the read is cached for only `CACHE_TTL_MS`, any ambient
   * re-probe past that window goes back to disk and re-decrypts — so a transient
   * failure would otherwise flip a signed-in user's UI to "Not signed in".
   * Consumers holding last-known-good state must treat anything other than `ok`
   * as inconclusive rather than as proof of a sign-out.
   *
   * A genuinely absent account file is `ok` (the store maps `ENOENT` to
   * `{ status: 'ok', entry: null }`), so `ok` still means authoritative.
   *
   * Optional for backward compatibility: absent ⇒ treat as `ok`.
   */
  read?: CanopyCloudAccountReadStatus;
  hasApiKey: boolean;
  authMode: CanopyCloudAuthMode | null;
  credentialSource: CanopyCloudCredentialSource | null;
  serverApiKeyId?: string;
  capabilities: string[];
  /**
   * First organization eligible for organization-memory search.
   *
   * @deprecated Read `memorySearchOrganizationExternalIds`; org memory searches
   * only the org that owns the work (CAN-3457).
   */
  memorySearchOrganizationExternalId?: string;
  /**
   * Every organization eligible for organization-memory search (lowercase
   * UUIDs). Org memory searches the org that owns the chat's work only when it
   * appears here and never falls back to another entry.
   */
  memorySearchOrganizationExternalIds?: string[];
  account?: CanopyServerAccountInfo;
  /** Current personal org external ID, separate from visible teams. */
  personalOrganizationId?: string;
  personalModelGateway?: CanopyAccountResponse['personalModelGateway'];
  personalModelGatewayEnforcementUnavailable?: boolean;
  personalModelGatewayConfig?: CanopyAccountResponse['personalModelGatewayConfig'];
  organizationModelGatewayConfigs?: CanopyAccountResponse['organizationModelGatewayConfigs'];
  organizations?: CanopyOrganizationSummary[];
  teams?: CanopyTeamSummary[];
  /**
   * Org-enforced policies mirrored from the account response, used to lock and
   * force telemetry-sync scopes. Absent ⇒ no enforcement.
   */
  enforcedSettings?: CanopyOrgEnforcedSettings[];
  /** Fail closed when enforced gateway intent could not be normalized. */
  /** Missing policy snapshots fail closed for explicit sharing consent. */
  telemetryEnforcementUnavailable?: boolean;
  modelGatewayEnforcementUnavailable?: boolean;
  /**
   * Per-org billing state mirrored from the account response (CAN-2311), keyed
   * by org externalId. Read by the per-org gates (telemetry fan-out, run share,
   * org memory, org credit pool) so each one blocks exactly the lapsed org and
   * leaves a member's healthy orgs untouched. Absent ⇒ nothing lapsed.
   */
  orgBillingStates?: CanopyOrgBillingState[];
  createdAt?: string;
  updatedAt?: string;
  storageAvailable: boolean;
}

export type ResetUnreadableCanopyCloudAccountResult =
  | {
      status: 'reset';
      account: CanopyCloudAccountPublicState;
      /** Basename only; the secure directory path never crosses IPC. */
      backupFileName: string;
    }
  | {
      status: 'not-needed';
      account: CanopyCloudAccountPublicState;
    };

/**
 * Result of {@link CanopyCloudApi.loadCanopyCloudAiCredits} — the UD AI Credits
 * subscription + balance for the connected cloud account (CAN-771). Surfaced in
 * the Cloud account settings panel.
 */
export interface CanopyCloudAiCreditsState {
  /** True when a cloud account is connected and the lookup was attempted. */
  connected: boolean;
  /** Resolved cloud account email, when connected. */
  email: string | null;
  /** Active subscription, or null when none / not connected / no UD account. */
  subscription: AiCreditsSubscription | null;
  /** Credit balance, or null when not connected / no UD account. */
  balance: AiCreditsBalance | null;
  /**
   * Set when the connected user has no matching UD account (the cloud read
   * returned 404). Distinct from a transient `error`.
   */
  noUdAccount: boolean;
  /** Transient error message when the lookup failed, else null. */
  error: string | null;
  /**
   * Environment-aware URL of the signed-in AI Credits purchase page
   * (`{host}/account/ai-credits?purchase=1`, which auto-opens the purchase flow)
   * that the "Set up a subscription" / "Set up AI Credits" CTAs open. Resolved
   * in the main process from the UD OAuth environment so the renderer never
   * hardcodes a host. Optional so renderer-side fallback states remain valid.
   */
  purchaseUrl?: string;
  /**
   * Environment-aware URL of the signed-in AI Credits management page
   * (`{host}/account/ai-credits`) that the settings "Manage" CTA opens. Resolved
   * in the main process alongside {@link purchaseUrl}. Optional for the same
   * renderer-fallback reason.
   */
  manageUrl?: string;
}

/** Owner context for an AI Credits availability/balance read. */
export type AiCreditsScopeRequest =
  | { kind: 'navigation' }
  | {
      kind: 'work';
      projectId: string;
      worktreeId?: string;
      chatId?: string;
    };

/**
 * Consolidated native-billing availability signal for the usage-exhausted CTA
 * and the model picker (CAN-1235). Computed in the main process from the
 * source-agnostic personal balance (native Canopy ledger OR already-linked UD
 * mirror) plus per-org spendable headroom, so the renderer can classify coverage
 * from a single payload without surfacing any UD-linking path.
 */
export interface NativeAiCreditsAvailability {
  /** The resolved owner of a work-scoped read, when available. */
  workOwner?: WorkOwner;
  /**
   * Personal AI-credit balance is spendable right now. Source-agnostic: true for
   * a native Canopy wallet OR an already-linked UD account with credits. Derived
   * from `/api/v1/ai-credits/balance` `eligible`, ignoring the `noUdAccount`
   * blocker (we never promote UD linking).
   */
  personalEligible: boolean;
  /** The signed-in user belongs to at least one organization. */
  inOrg: boolean;
  /** The work owner's org carries the `org_credit_pool` capability. */
  orgCreditPoolCovered: boolean;
  /** The work owner's org has spendable headroom right now. */
  orgSpendable: boolean;
  /** The sole organization whose pool was probed for this work. */
  ownerOrganization?: { id: string; name: string };
  /**
   * That organization's current credit pool balance, when its probe resolved.
   * Absent when no organization was probed, the read failed, or the server
   * omitted the balance because the viewer is not an OWNER/ADMIN. Optional for
   * compatibility with older main processes (CAN-3926 sidebar balance).
   */
  ownerOrganizationBalanceCredits?: number;
  /**
   * The web AI Credits page (`{cloudBaseUrl}/account/billing`), the uncovered
   * CTA's last-resort fallback. Named for the retired pricing page; the name
   * stays because this DTO is tunneled to remote-control peers.
   */
  pricingUrl: string;
  /**
   * The read could not be completed, so every flag above is a DEFAULT rather
   * than an observation.
   *
   * This loader never throws: a disconnected account or a transient cloud error
   * both degrade to an all-false payload, which is byte-identical to a genuine
   * "nothing can pay". Consumers that make an assertion from that (for example
   * "your org's lapse is why this turn is unpayable") need to tell the two
   * apart, or they will assert it at a user with a funded personal balance who
   * merely lost connectivity. Consumers that only offer a CTA can keep ignoring
   * it and treat the defaults as before.
   */
  inconclusive?: boolean;
}

/**
 * Work-digest cadences for the connected cloud account. Mirrors the web
 * `DigestPreferences` projection returned by
 * `GET/PATCH /api/v1/{brandNamespace}/account/digest-preferences`.
 *
 * These are **cloud-account settings, not local preferences**: they are read
 * from and written to the server on demand and are deliberately NOT mirrored
 * into `preferences.json`, so two machines signed into the same account can
 * never disagree about what the server will send.
 */
/**
 * Alias of the shared wire contract in `@canopy/protocol/digests`, which is the
 * single definition used by the web service layer, the web route validators,
 * and this desktop client. It was previously an independent copy, so adding a
 * cadence meant four coordinated edits with no compiler link between them.
 */
export type CloudDigestPreferences = DigestPreferences;

/**
 * Result of {@link CanopyApi.loadCloudDigestPreferences} /
 * {@link CanopyApi.saveCloudDigestPreferences}. Never throws across IPC.
 *
 * `available` is false when the surface does not exist for this account — no
 * cloud account connected, or the server answered 404 because
 * `canopy-digests-enabled` is off. The renderer hides the section entirely in
 * that case, which keeps the feature flag's single source of truth on the
 * server. `resolved` is false on a transient failure (offline / 5xx) so the
 * caller can show an error instead of misreporting every cadence as off.
 */
export interface CloudDigestPreferencesState {
  available: boolean;
  resolved: boolean;
  preferences: CloudDigestPreferences;
}

/**
 * Personal model-library access as the desktop currently knows it.
 *
 * Personal context only. Organization-owned work has its own owner-scoped
 * access returned in `workModelLibrary`; consumers must never borrow this
 * personal value for organization work.
 *
 * - `reported`: this read's own authoritative server answer.
 * - `retained`: this read failed or was unreadable, and `access` is the last
 *   valid answer for the SAME account. Good enough to keep rendering, never
 *   proof of a change — only `reported` may confirm an unlock.
 * - `not-reported`: a successful response from a server that predates the
 *   field. Fall back to the guest rules (guest is limited to the allowlist, a
 *   signed-in account is unlocked).
 * - `unknown`: nothing usable for this account. Render no purchase lock; the
 *   server still enforces.
 */
export type CanopyCloudModelLibraryAccessState =
  | { readonly status: 'reported'; readonly access: ModelLibraryAccess }
  | { readonly status: 'retained'; readonly access: ModelLibraryAccess }
  | { readonly status: 'not-reported' }
  | { readonly status: 'unknown' };

/**
 * Result of {@link CanopyCloudApi.loadCanopyCloudEntitlements} — whether the
 * connected cloud account holds the `data_sync_control` capability, read from
 * `GET /api/v1/entitlements` (CAN-1037 / T21). `canDisableSharing` is a plain
 * projection of the server capability and no longer gates anything on the
 * desktop: every plan may turn sharing Off. `resolved` is false on any
 * transient failure so callers keep last-known-good; a definitive "no
 * capability" (incl. a 404 for an unlinked account) resolves with
 * `canDisableSharing: false`.
 */
export interface CanopyCloudEntitlementsState {
  /** False on a transient failure (offline/auth/5xx) — keep last-known-good. */
  resolved: boolean;
  /**
   * True only when the `data_sync_control` capability is confirmed present.
   * Projection only; it no longer gates sharing on the desktop.
   */
  canDisableSharing: boolean;
  /**
   * True only when the `remote_control` capability is confirmed present.
   * Billing-on-only: under billing-off the `/api/v1/entitlements` mirror never
   * emits `remote_control`, so this is `false` even though Remote Control is
   * available to everyone. This is NOT an availability gate. Provided for
   * completeness/telemetry.
   */
  canRemoteControl: boolean;
  /**
   * Primary grant source by precedence (subscription > trial > org_seat > none).
   * `'none'` when unresolved or the account holds no billing grant. Drives the
   * sidebar effective-plan subtitle.
   */
  source: EntitlementSource;
  /** Primary plan (server-provided display name), or null when there is none. */
  plan: { key: string; displayName: string } | null;
  /** Trial state, or null when there is no trial. `active` is false once ended. */
  trial: { active: boolean; endsAt: string } | null;
  /**
   * Org this user can manage billing for (OWNER/ADMIN), for deep-link routing to
   * `/organization/{id}/settings?tab=billing`. `id` is the org externalId.
   * Present only when exactly one org is manageable; null otherwise.
   */
  billingManageableOrg: { id: string; name: string } | null;
  /**
   * Highest-priced plan the user should SEE in the sidebar subtitle, ranked by face
   * price across their own live subscription and the orgs they manage
   * (OWNER/ADMIN), including a trialing org. So an owner of a pricier (even
   * trialing) org sees that plan rather than their cheaper personal one. Distinct
   * from `plan`/`source` (the wallet-primary grant); null when unresolved or
   * there is nothing higher to show (a plain personal trial stays represented by
   * `trial`/`source: 'trial'`).
   */
  displayPlan: {
    key: string;
    displayName: string;
    source: EntitlementSource;
  } | null;
  /** Display/navigation-only conversion tier and exact billing owner. */
  billingPresentation: BillingPresentation | null;
  /**
   * True only when the server reports free app access: every capability is
   * granted without a subscription, so plan, trial, and upgrade surfaces are
   * hidden and only AI Credits remain purchasable. Optional because older
   * servers omit it; a missing value means tier behavior.
   *
   * @deprecated Kept on the tunneled entitlements DTO for older remote peers,
   * which still read it. Current renderers never show tier UI, whatever it says.
   */
  freeAccess?: boolean;
  /**
   * Personal model-library access. Optional because a main process that
   * predates the field omits it; a missing value means `unknown`.
   */
  modelLibrary?: CanopyCloudModelLibraryAccessState;
  /**
   * Opaque identity of the account {@link modelLibrary} describes, or null
   * when no credential is saved. Renderers compare it across reads so one
   * account's access is never shown, or acted on, for another.
   */
  modelLibraryAccountKey?: string | null;
  /** Access for the authorized scope passed to the read, separate from personal access. */
  workModelLibrary?: CanopyCloudModelLibraryAccessState;
  modelLibraryOwnerKey?: string;
}

/** Result of the live mobile-activation probe used by desktop promotions. */
export interface MobileActivationState {
  /** False on a transient failure; consumers retain their last-known-good. */
  resolved: boolean;
  /** True only when an iOS or Android device token exists for the account. */
  hasMobileActivation: boolean;
}

/** Options for the live desktop mobile-activation probe. */
export interface MobileActivationLoadOptions {
  /** Bypass the short TTL after the app returns to the foreground. */
  forceRefresh?: boolean;
}

export type GitHubTokenType = 'classic' | 'fine-grained' | 'gh-cli' | 'unknown';

/**
 * Which credential source to validate when probing GitHub permissions.
 * - `'pat'` / `'oauth'`: probe ONLY that source — no fallback. Used by the
 *   Accounts settings UI so the Permissions panel reflects the user's
 *   currently-selected auth mode rather than a resolved-token mix.
 * - `'any'`: probe whichever credential `resolveGitHubToken` returns
 *   (PAT first, then gh CLI fallback). Used by callers that just need to
 *   know whether *some* usable GitHub token exists, e.g. enabling the
 *   "List repos" picker in worktree creation.
 */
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
  /**
   * macOS: managed symlink under `/usr/local/bin/canopy`.
   * Linux: per-user launcher under `XDG_BIN_HOME` or `~/.local/bin`.
   * Windows: `null`; consumers should rely on `managedPathEntry`.
   */
  symlinkPath: string | null;
  /**
   * macOS and Linux: target of `symlinkPath` when it exists, otherwise `null`.
   * Windows: always `null`.
   */
  symlinkTarget: string | null;
  /**
   * Full path to the bundled Canopy CLI executable. On Windows this includes
   * the `canopy.exe` extension. `null` when the bundled CLI cannot be located
   * (e.g. running from a dev tree before the build step).
   */
  bundledCliPath: string | null;
  /**
   * Windows: the directory the IPC handler manages inside
   * `HKCU\Environment\Path`. Present when the platform performs PATH
   * management for the Canopy CLI. Linux: launcher directory; installation
   * does not edit PATH or shell files. Absent on macOS and unsupported platforms.
   *
   * The renderer must tolerate this field being absent when the main process
   * ships an older build that does not yet emit it.
   */
  managedPathEntry?: string;
}

export interface CliInstallResult {
  success: boolean;
  error: string | null;
}

export interface UpdateInfoData {
  version: string;
  /** Linux package files changed on disk; applying only relaunches the app. */
  installedByPackageManager?: true;
  /** Available system updater for a supported Linux package install. */
  systemUpdater?: 'update-manager' | 'pamac-manager';
  releaseDate?: string;
  releaseNotes?: string | null;
  /** Linux .deb updates are metadata-only. This is the official brand page. */
  manualDownload?: {
    url: string;
    guidance: string;
    checksum: { algorithm: 'SHA-512' | 'SHA-256'; value: string };
  };
  /** Repository-installed Linux packages update only through the system package manager. */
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

/**
 * Cloud telemetry sync status snapshot emitted by the main-process
 * `TelemetrySyncService`. Desktop-only contract; lives next to {@link UpdateState}
 * because the renderer surfaces it through the sidebar account menu's
 * cloud-sync row (`SidebarAccountMenu.tsx`), mirroring the software-update
 * pill stack.
 *
 * Main owns the network truth here. The renderer merges this with Canopy Cloud
 * account connectivity to derive the displayed phase.
 */
export interface TelemetrySyncStatus {
  /** True while a flush has committed to a network upload. */
  isSyncing: boolean;
  /**
   * Count of queued items not yet uploaded: turns, plans, PRs, pipeline runs
   * and summaries. Envelope metadata and attention transitions are not counted.
   */
  pendingCount: number;
  /** True when at least one data type is opted in to sharing. */
  sharingActive: boolean;
  /** ISO timestamp of the last successful upload, or null if never synced. */
  lastSyncedAt: string | null;
  /**
   * ISO timestamp of the last upload error, kept until an upload succeeds. Set
   * while `lastError` is null when the upload that failed was discarded.
   */
  lastErrorAt: string | null;
  /**
   * `upload-failed` while a failed upload is still queued, so a retry has
   * something to send; null otherwise.
   */
  lastError: 'upload-failed' | null;
  /**
   * Set while sync should be running but is not (CAN-3512), so the renderer
   * can say `Sync paused` instead of failing silently. Composed by the
   * main-process pause monitor (`services/telemetry-sync-pause.ts`) at the IPC
   * boundary; the service's own snapshot omits it. Absent or null means not
   * paused.
   */
  pausedReason?: TelemetrySyncPausedReason | null;
}

/**
 * Why telemetry sync is paused (CAN-3512).
 *
 * - `queue-stalled`: the oldest queued item has waited past the stall threshold
 *   and nothing uploaded in that time.
 */
export type TelemetrySyncPausedReason = 'queue-stalled';

export interface TelemetrySyncApi {
  getStatus(): Promise<TelemetrySyncStatus>;
  /**
   * Upload everything that is waiting, now, instead of at the next scheduled
   * retry. The person's "Try again" after a failed sync. Resolves with the
   * status once the attempt has finished; a failed upload is reported in that
   * status (`lastError`), not as a rejection.
   */
  syncNow(): Promise<TelemetrySyncStatus>;
  onStatusEvent(cb: (status: TelemetrySyncStatus) => void): () => void;
  /**
   * Report coarse human presence in a worktree (CAN-3195).
   *
   * Fire-and-forget and heavily throttled by the renderer: the server only
   * needs to know whether a human was at the machine recently, so it can stop
   * telling them their run finished while they are watching it finish.
   *
   * Desktop liveness is NOT presence — the app is almost always running — so
   * this is the only thing that establishes it.
   */
  recordActivity(projectId: string, worktreeId: string): void;
}

// ---------------------------------------------------------------------------
// Feedback bundle types
// ---------------------------------------------------------------------------

/**
 * The exhaustive list of application areas the user can attribute a feedback
 * report to. Both backend and frontend must validate against this list.
 */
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

/**
 * One workspace selection inside a feedback report. Used only when
 * `area === 'worktrees'`. `worktreeIds` lists the specific worktrees the user
 * has chosen to attach for the given workspace.
 */
export interface FeedbackWorkspaceSelection {
  workspaceId: string;
  worktreeIds: string[];
}

/**
 * Request shape for `IPC_CHANNELS.feedbackPrepare`.
 *
 * Contract semantics (must be respected by both renderer and main):
 * - `description` must be a non-empty string after trimming.
 * - `area` must be one of the values in `FEEDBACK_AREAS`.
 * - `workspaceSelections` is only meaningful for `area === 'worktrees'`. For
 *   any other area the renderer must send `[]` (or omit), and the backend may
 *   treat any value as ignorable.
 * - `chatProjectIds` is only meaningful for `area === 'chat'`. For any other
 *   area the renderer must send `[]` (or omit), and the backend may treat any
 *   value as ignorable.
 * - `includeChatDetails` is only meaningful for `area === 'worktrees'` or
 *   `area === 'chat'`. For any other area the renderer must send `false` (or
 *   omit).
 * - `includePipelineExecutions` is only meaningful for
 *   `area === 'worktrees'`. When false or omitted, the backend may include a
 *   minimal generated pipeline-state snapshot, but must not include full
 *   pipeline execution directories for selected worktrees.
 * - All `workspaceId`, `worktreeId`, and `chatProjectId` values are
 *   user-supplied strings that the backend must validate before any
 *   filesystem use.
 */
export interface FeedbackPrepareRequest {
  error?: FeedbackReportError;
  description: string;
  area: FeedbackArea;
  workspaceSelections?: FeedbackWorkspaceSelection[];
  chatProjectIds?: string[];
  includeChatDetails?: boolean;
  includePipelineExecutions?: boolean;
}

/**
 * Response shape for `IPC_CHANNELS.feedbackPrepare`. The response always
 * reflects a successfully written zip on disk in the user's Downloads
 * directory. Errors must be thrown so they surface as a rejected `invoke()`
 * to the renderer.
 */
export interface FeedbackPrepareResponse {
  filename: string;
  absolutePath: string;
  createdAt: string;
  sizeBytes: number;
}

/**
 * The two kinds of first-class feedback report a user can submit. Each maps to
 * a distinct label on the created Linear issue. "Feedback" is the branding;
 * bug reporting is one mode of it.
 */
/**
 * Slim, serializable subset of the renderer's current-UI-state snapshot that is
 * attached to a feedback report so the triaging team knows where the user was
 * and what they were doing. All fields are best-effort and optional: the
 * renderer includes whatever it can resolve from
 * `useCurrentUiStateStore.getState().envelope.snapshot`.
 */
export type FeedbackContextSnapshot = FeedbackReportContext;

/**
 * Request shape for `IPC_CHANNELS.feedbackSubmit`.
 *
 * - `type` must be one of {@link FEEDBACK_REPORT_TYPES}.
 * - `description` must be a non-empty string after trimming.
 * - `title` is optional; when blank the backend derives one from the
 *   description.
 * - `context` is the auto-captured UI snapshot; every field is optional.
 * - `includeDiagnostics` controls whether the diagnostics zip is built,
 *   uploaded, and attached to the created Linear issue.
 */
export type FeedbackSubmitRequest = FeedbackReportSubmission;
export type FeedbackDiagnosticsPrepareRequest = {
  context: FeedbackReportContext;
  error?: FeedbackReportError;
};

/**
 * Response shape for `IPC_CHANNELS.feedbackSubmit`. Returned once the report has
 * been filed (diagnostics attachment is best-effort and does not fail the
 * submission). Errors must be thrown so they surface as a rejected `invoke()` to
 * the renderer.
 *
 * Intentionally carries no issue identifier or tracker URL: the report is filed
 * into an internal issue tracker, so surfacing that identifier/link to the user
 * would leak internal details. The renderer only needs to know it succeeded.
 */
export interface FeedbackSubmitResponse extends FeedbackReportResult {
  submitted: true;
}

// ---------------------------------------------------------------------------
// Turn-level thumbs up/down feedback (CAN-1521)
// ---------------------------------------------------------------------------

/**
 * Request shape for `IPC_CHANNELS.turnFeedbackRate`. Step 1 of the flow: one
 * click records the rating. `clientUserMessageId` is the renderer's per-turn
 * message id and is the correlation key; `clientChatId` guards the
 * `nextMsgId()` collision case (the counter resets on renderer reload, so two
 * reloads can mint the same first id in the same millisecond).
 */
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

/**
 * Response for `IPC_CHANNELS.turnFeedbackRate`. Never rejects: when the request
 * cannot reach Canopy Cloud (signed out, offline, revoked key) the rating is
 * queued in the local outbox and `queued` is true, so the UI still shows the
 * thumb as recorded.
 */
export interface TurnFeedbackRateResponse {
  recorded: boolean;
  queued: boolean;
  feedbackId?: string;
}

/**
 * Request shape for `IPC_CHANNELS.turnFeedbackDetail`. Step 2: amends the row
 * created by step 1 with a reason and/or comment. Skipping the dialog simply
 * never sends this, so skip can never undo the rating.
 */
export interface TurnFeedbackDetailRequestIpc {
  clientUserMessageId: string;
  feedbackId?: string;
  reason?: TurnFeedbackReason;
  comment?: string;
}

/** Response for `IPC_CHANNELS.turnFeedbackDetail`. Never rejects. */
export interface TurnFeedbackDetailResponse {
  recorded: boolean;
  queued: boolean;
}

/**
 * Request shape for `IPC_CHANNELS.turnFeedbackClear`. Sent when the user clicks
 * the already-selected thumb to retract a rating. `feedbackId` is absent when
 * the rating never reached the server, in which case only the queued outbox
 * entry is dropped — a retracted rating must never upload on the next flush.
 */
export interface TurnFeedbackClearRequest {
  clientUserMessageId: string;
  feedbackId?: string;
}

/** Response for `IPC_CHANNELS.turnFeedbackClear`. Never rejects. */
export interface TurnFeedbackClearResponse {
  cleared: boolean;
}

/** Request shape for `IPC_CHANNELS.turnFeedbackList`. */
export interface TurnFeedbackListRequest {
  clientChatId: string;
}

/**
 * Response for `IPC_CHANNELS.turnFeedbackList`. Merges server rows with any
 * still-pending outbox entries so a queued thumb keeps rendering across a
 * restart. Resolves with an empty list rather than rejecting on failure.
 */
export interface TurnFeedbackListResponseIpc {
  feedback: TurnFeedbackSummary[];
}

/**
 * One queued rating awaiting upload. A queued rating is complete on its own —
 * there is no bundle to hold or rebuild at flush time — so the outbox only ever
 * replays the rate call and, when present, the detail amendment.
 */
export interface TurnFeedbackOutboxEntry {
  clientUserMessageId: string;
  clientChatId: string;
  rating: TurnFeedbackRating;
  queuedAt: number;
  /** Serialized owner resolved when the rating was made. */
  workOwner?: string;
  provider?: string;
  model?: string;
  eventType?: string;
  chatMode?: string;
  /**
   * Desktop version at the moment the turn was rated — stamped when the entry
   * is queued rather than at flush time, so a rating queued on one build and
   * uploaded after an update still reports the build the turn actually ran on.
   */
  appVersion?: string;
  reason?: TurnFeedbackReason;
  comment?: string;
  /**
   * Canopy Cloud account id that was signed in when this rating was queued, or
   * `undefined` when it was queued while signed out.
   *
   * The flush is triggered by an account change, so without this binding the
   * whole outbox uploads to whichever account signs in next. On a shared
   * machine that would post user A's ratings — and their free-text comments —
   * under user B, who could then read them back via
   * `GET /api/v1/feedback/turns/{feedbackId}`. Flush therefore sends only
   * entries that are unbound (`undefined`, the rate-as-guest case this feature
   * is built around) or bound to the account currently signed in.
   */
  accountId?: string;
}

/** Persisted shape of `{dataDir}/turn-feedback-outbox.json`. */
export interface TurnFeedbackOutboxFile {
  version: 1;
  entries: TurnFeedbackOutboxEntry[];
}

// ---------------------------------------------------------------------------
// Worktree / Project types
// ---------------------------------------------------------------------------

export type WorktreeHealthIssueCode =
  | 'missing-worktree-path'
  | 'missing-git-metadata'
  | 'invalid-git-worktree'
  | 'missing-repository'
  | 'git-error'
  | 'unreadable';

export interface WorktreeHealthRepoIssue {
  repoId: string;
  repoName: string;
  repoPath: string;
  code: WorktreeHealthIssueCode;
  message: string;
  gitError?: string;
}

export interface WorktreeHealthIssue {
  status: 'broken';
  code: WorktreeHealthIssueCode;
  message: string;
  checkedAt: string;
  worktreePath: string;
  gitError?: string;
  repoIssues?: WorktreeHealthRepoIssue[];
  /** The source branch has no initial commit; other branches may have commits. */
  failureReason?: 'source-no-commits';
  /** Child source identity for multi-repo setup; absent for the source root. */
  sourceRepoId?: string;
}

/**
 * Persisted record describing a compatibility symlink created on a worktree
 * (typically by the Adhoc Multi-Repo combine flow). The renderer treats these
 * as a transport-layer artifact only — destination worktrees may surface them
 * informationally without re-running identity logic.
 *
 * `path` and `targetPath` are always absolute paths. `repoId` is omitted for
 * root-level (worktree-root) symlinks and set for per-repo symlinks.
 */
export interface WorktreeCompatibilitySymlink {
  path: string;
  targetPath: string;
  reason: 'adhoc-multi-repo-transition';
  sourceWorkspaceId: string;
  sourceWorktreeId: string;
  repoId?: string;
  createdAt: string;
}

/**
 * Persisted marker recorded on a destination worktree created by the adhoc
 * multi-repo combine flow. Present only on worktrees that were created (or
 * extended) as the destination side of a transition; absent on standalone
 * worktrees.
 */
export interface AdhocMultiRepoTransitionSource {
  sourceWorkspaceId: string;
  sourceWorktreeId: string;
  /** Main captures these before removal; tab migration runs in a later IPC. */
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
  /**
   * Present when this destination worktree was created by joining an
   * existing worktree (`workspace:combine-worktree-with-existing-worktree`).
   * Lets the retry-on-reopen path return the joined side's migration payload.
   */
  joinedWorktreeMigration?: AdhocJoinedWorktreeMigration;
  createdAt: string;
}

/**
 * Desktop-owned create identity. Never authorizes automatic compensation.
 * `checkouts` also tells readers which `repos/<id>` folder holds a shared
 * member's checkout (`recordedMemberCheckoutDirName`); never project it into
 * a portable result.
 */
export interface WorktreeCreationIdentity {
  operationId: string;
  state: 'pending' | 'complete' | 'recovery-required';
  phase: 'reserved' | 'git-setup' | 'source-root-repair' | 'git-ready';
  checkouts: { repositoryPath: string; checkoutPath: string }[];
}

export type WorktreeLabelSource = 'generated' | 'manual';

/**
 * Who created a task (BOTS-21). Set only from the trusted caller that
 * created it, never from an agent's input, and kept after the Bot stops
 * monitoring it, so it is also provenance.
 */
export type TaskCreator = { kind: 'bot'; botId: BotId };

export interface WorktreeData {
  creation?: WorktreeCreationIdentity;
  /** The Bot that created this worktree, when a Bot did (BOTS-21). */
  createdBy?: TaskCreator;
  /** Authority-owned local replicas; absent input is a legacy never-recorded row. */
  replica?: WorktreeReplicaState;
  /** The worktree's ID: a lowercase UUID that never moves to another worktree. */
  uuid: string;
  /**
   * The name shown to users and the checkout directory's name. Freed when the
   * worktree is archived or deleted, so another worktree may reuse it.
   */
  displayName: string;
  /**
   * Where a worktree created before UUID IDs keeps its storage: its old name.
   * Absent for newer worktrees, whose storage is keyed by `uuid`. See
   * docs/planning/2026-10-25-worktree-uuid-identity/design.md.
   */
  storageKey?: string;
  branchName: string;
  createdAt: string;
  /** Files-only restore provenance: the checkout has no portable Git pointer. */
  restoredFromFilesOnlyArchiveId?: string;
  /** User pin within the owning workspace's sidebar section. */
  pinned?: boolean;
  /** Durable activity watermark used by workspace Auto Delete. */
  lastTouchedAt?: string;
  /**
   * Durable identity guard for an explicit branch deletion that may need to
   * resume after the worktree checkout has already been removed.
   */
  pendingArchiveBranchDeletion?: {
    referenceRepoPath: string;
    repositoryIdentity: string;
    branchName: string;
    expectedTip: string;
  };
  /** Durable compare-before-delete guards for multi-repository archive retries. */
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
  /**
   * Optional user-set display label for this worktree. When present it
   * overrides the computed branch display name as the sidebar row's primary
   * name. Cleared (key omitted) when the user empties the label, so the branch
   * display name is restored as the fallback. Does not rename the git branch.
   */
  label?: string;
  /**
   * Who chose `label`. `generated`: the worktree summary helper named it from
   * the conversation and may rename it while `labelProvisional` is set. A
   * label with no source was set by a person or an explicit agent action (or
   * saved before provenance existed) and is never renamed automatically.
   * `manual` with no label records that a person cleared the label, so the
   * branch name stays the display name.
   */
  labelSource?: WorktreeLabelSource;
  /** Set only with a generated label the conversation has not yet settled. */
  labelProvisional?: true;
  /** Execution ids whose current paused/terminal pipeline state has been acknowledged in the UI. */
  seenPipelineExecutionIds?: string[];
  /** The user-configured base branch for this worktree (e.g. "main"). */
  trackedBaseBranch?: string | null;
  /** Per-repo base-branch overrides keyed by repo id. */
  trackedRepoBaseBranches?: Record<string, string>;
  /** Persisted PR status snapshot used to bootstrap the UI and poll queues. */
  lastKnownPrStatus?: WorktreePrStatus | null;
  /** Hook keys (matching HookDescriptor.hookKey) the user has paused in this worktree. */
  pausedHookKeys?: string[];
  /**
   * Per-worktree override for the sidebar branch-grouping behavior, taking
   * precedence over the global `groupChildBranchesWithBase` preference.
   * - `'group'`: force this worktree to nest under its base-branch parent
   *   (when an eligible parent exists), even if grouping is globally disabled.
   * - `'ungroup'`: force this worktree to stay at the top level, even if
   *   grouping is globally enabled.
   * Absent = follow the global preference.
   */
  branchGroupingOverride?: 'group' | 'ungroup';
  /**
   * Visual parent retained after an automatic merge retarget changes this
   * worktree's operational Git base branch. Ignored when the referenced
   * worktree is absent; grouping overrides still take precedence.
   */
  branchGroupingParentWorktreeId?: string;
  /**
   * Chat badge summary derived from this worktree's persisted chat tabs at
   * write time. See {@link WorktreeChatBadgesSummary}. Absent for worktrees
   * whose chats have never been (re)saved since the field was introduced —
   * consumers treat absence as "no badges".
   */
  chatBadges?: WorktreeChatBadgesSummary;
  /** Persisted marker for worktrees that cannot currently be read as valid Git worktrees. */
  healthIssue?: WorktreeHealthIssue;
  /**
   * When true, the worktree is hidden from the sidebar by default.
   * Persisted only when explicitly hidden; absent/false rows omit the key
   * to mirror the optional-omit convention used by other flags above.
   */
  hidden?: boolean;
  /**
   * Two-phase worktree creation marker.
   * - `'git-pending'`: Phase A persisted the row and reserved the parent directory; Phase B (git operations) is still running.
   * - `'git-ready'`: Phase B completed successfully.
   * Absent = ready (back-compat for existing rows persisted in `worktrees.json`; no migration needed).
   */
  setupPhase?: 'git-pending' | 'git-ready';
  /**
   * Explicit child-repository scope for this multi-repo worktree. Missing
   * means every configured repository; an empty array is workspace-root-only.
   */
  includedRepoIds?: string[];
  /** Split destination data must be retained until completion or explicit repair. */
  splitRecoveryRequired?: true;
  /**
   * Compatibility symlinks persisted on this worktree by the adhoc multi-repo
   * combine flow. Canonical record — the renderer never recomputes these.
   * Missing means "no symlinks" (treated as an empty array by consumers).
   */
  compatibilitySymlinks?: WorktreeCompatibilitySymlink[];
  /**
   * Present only on destination worktrees created by an adhoc multi-repo
   * transition. Tracks which source worktree/repos contributed to this
   * destination so the renderer (and backend cleanup) can reason about the
   * relationship without re-running identity matching.
   */
  adhocTransitionSource?: AdhocMultiRepoTransitionSource;
}

export interface WorktreeHealthCheckRequest {
  projectId: string;
  worktreeId: string;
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
  /** The entry's observed cost. */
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
  /** A cloud project's shared workspace files (CAN-6568). */
  | 'workspace-files';

/**
 * Which UX surface an activity section is available on. `'worktree'` is the
 * Code-workspace worktree activity rail; `'cowork'` is the Cowork workspace
 * activity rail (no git, so git-bound sections are worktree-only).
 */
export type ActivitySurface = 'worktree' | 'cowork';

export interface WorktreeRepoSummary {
  name: string;
  description: string;
}

export interface WorktreeSummaryData {
  title: string;
  description: string;
  highlights: string[];
  repos?: WorktreeRepoSummary[];
  generatedAt: string;
  turnCountAtGeneration: number;
  lastFullRefreshAt: string;
  lastFullRefreshTurnCount: number;
}

/**
 * One persisted summary snapshot. `snapshotId` is a stable client-authoritative
 * string id assigned at write time — a UUID for snapshots created on the v2 path,
 * or a deterministic `legacy-<hash>` id for snapshots upgraded from a legacy v1
 * file. It flows local file → telemetry wire → server table, making server
 * append idempotent.
 */
export interface WorktreeSummarySnapshot {
  snapshotId: string;
  summary: WorktreeSummaryData;
  /** Recorded on snapshots generated since Summary publication (LD06). */
  provenance?: WorktreeSummaryProvenance;
}

/**
 * The helper invocation that generated a snapshot, captured before the
 * provider was called, so a model switch during generation cannot
 * misattribute it. Readers and telemetry ignore it.
 */
export interface WorktreeSummaryProvenance {
  /** One helper invocation: the Ledger actor that publishes the snapshot. */
  generationId: string;
  harness: string | null;
  model: string | null;
  thinkingEffort: string | null;
  /** The generation's Audit Trail task. */
  observedTaskKey: string | null;
  capturedAt: string;
  /**
   * True only when the Ledger was on at generation time. Such a snapshot is
   * published to the Ledger once: right after it is written, or by startup
   * reconciliation.
   */
  ledgerPublishable?: boolean;
}

export interface WorktreeSummaryFile {
  version: 2;
  /** Latest snapshot pointer; kept so all current readers stay unchanged. */
  summary: WorktreeSummaryData;
  /** Append-on-change history, oldest first, deduped by content hash. */
  history: WorktreeSummarySnapshot[];
}

/** Per-worktree resolved hooks/scripts, keyed by worktreeId on the parent item. */
export interface WorktreeEffectiveOverrides {
  effectiveHooks?: HookOverrides;
  effectiveScripts?: ScriptOverrides;
  /** Multi-repo only: per-repo resolved hooks/scripts keyed by repoId. */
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
  /** User pin within the top-level Projects section. */
  pinned?: boolean;
  /** Ordering mode for this workspace's worktree rows. */
  itemSortMode?: SidebarSortMode;
  defaultPluginSelections?: ChatTabPluginSelections;
  /**
   * Global defaults this workspace turns off for all its chats (see
   * {@link WorkspaceConfigFile.disabledGlobalPluginSelections}).
   */
  disabledGlobalPluginSelections?: PluginSelectionTombstones;
  scripts?: ScriptOverrides;
  effectiveScripts?: ScriptOverrides;
  hooks?: HookOverrides;
  effectiveHooks?: HookOverrides;
  activitySectionOrder?: ActivitySectionId[];
  alwaysShow?: boolean;
  /** Organization ownership; absent means Personal (CAN-2954). */
  owner?: WorkspaceOwnerBinding;
  worktreeEffective?: Record<string, WorktreeEffectiveOverrides>;
  /**
   * General external-directory bridge (see {@link WorkspaceConfigFile.externalPath}).
   * Unused by current code-workspace flows; reserved as a future default chat
   * working directory. Carried through read/write only.
   */
  externalPath?: string;
  /** Number of archived worktrees currently visible for this workspace. */
  archivedContainerCount?: number;
  /** Deletion retention for future worktree deletions; legacy null uses the default. */
  archiveRetentionDays?: number | null;
  /** Inactivity window for Auto Delete; null/absent disables it. */
  autoArchiveDays?: number | null;
  /** Whether Auto Delete also deletes the retained worktree branch locally. */
  autoArchiveDeleteBranch?: boolean;
  /** Local start-page override. Null explicitly disables the team setting. */
  startPage?: ProjectStartPage | null;
}

export interface ProjectsFile {
  version: 1;
  projects: ProjectData[];
}

export interface WorktreesFile {
  version: 2;
  worktrees: WorktreeData[];
}

/** Compact reference to a chat that contributes to a worktree badge. */
export interface WorktreeChatBadgeChatRef {
  chatId: string;
  title?: string;
  providerType?: AgentProviderType;
  /** Short last-agent-response snippet for the unread hover popover. */
  preview?: string;
  /** Set when the user marked the chat unread themselves. */
  markedUnread?: boolean;
}

/**
 * Persisted per-worktree chat badge summary, derived main-side from the
 * worktree's `ChatTabsFile` every time it is written. Lets the sidebar render
 * unread / awaiting-approval badges at startup WITHOUT hydrating every
 * worktree's full transcript into the renderer (the transcripts load lazily
 * when a worktree is opened or when live chat events arrive for it).
 */
export interface WorktreeChatBadgesSummary {
  /**
   * 2 adds {@link chatName}; main backfills older summaries once per launch.
   */
  version: 1 | 2;
  /**
   * Human name taken from the chat that started the worktree (its summary,
   * else its title), via `deriveWorktreeChatName`. Absent until a chat has a
   * name. Early access shows it as the sidebar row title.
   */
  chatName?: string;
  /** Chat tabs currently flagged unread. */
  unreadChats: WorktreeChatBadgeChatRef[];
  /** Chat tabs with a pending plan approval (`pendingPlanExit`). */
  approvalChats: WorktreeChatBadgeChatRef[];
  /**
   * True when the persisted file contains state that needs a live renderer
   * runtime to act on (scheduled sends, pending plan exits, pending ask-user
   * questions). Startup hydrates exactly these worktrees eagerly.
   */
  needsHydration: boolean;
  updatedAt: string;
}

// ---------------------------------------------------------------------------
// Multi-repo workspace types
// ---------------------------------------------------------------------------

export type {
  WorkspaceRepoData,
  WorkspaceDetachedOwner,
  WorkspaceConfigFile,
  StandaloneProjectPreset,
  CoworkWorkspaceSettings,
} from '@canopy/core-runtime/node/workspace/workspace-config-types';

/**
 * The synthetic repo id standing for "the workspace root itself", and the name
 * shown for it. Declared in `@canopy/protocol` so the web app and the shared
 * UI packages — which may not import this package — read the same value
 * instead of a hand-maintained mirror of it.
 */
export {
  WORKSPACE_ROOT_REPO_ID,
  WORKSPACE_ROOT_REPO_NAME,
} from '@canopy/protocol';
export const SINGLE_REPO_USAGE_REPO_ID = '__single_repo__';

/**
 * File-browser/file-index root id for a cowork workspace's working folder
 * (the agent cwd — managed home or attached external folder). The cowork
 * file index lists this root first with `rootKind: 'standalone'`; cwd
 * resolution (`getCwdFromFileIndex`) returns this root's own path, unlike
 * other standalone roots which resolve to their parent directory.
 */
export { COWORK_WORKSPACE_FILE_ROOT_ID } from '@canopy/protocol/ui-labels';

/**
 * Source-controlled (`canopy.json`) script map. Widened to accept the canonical
 * {@link ScriptDefinition} object form so per-script timeouts can be shared via
 * version control. Existing string-only entries remain valid.
 */
export type CanopyJsonScripts = Record<string, string | ScriptDefinition>;

/**
 * Source-controlled (`canopy.json`) repo-scoped script overrides. Accepts the
 * canonical {@link ScriptDefinition} object form alongside plain strings, plus
 * `null` to disable an inherited script.
 */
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
  /**
   * Source-controlled, portable plugin recommendations surfaced to teammates
   * when they open the workspace. Only `ShareablePluginRef` shapes are
   * permitted. Collections, MCP servers, local-only skills, and local-only
   * plugin marketplaces must NOT be persisted here. Local opt-outs and the
   * user's actual default plugin selections live in `WorkspaceConfigFile`.
   */
  plugins?: ShareablePluginRef[];
  /** Portable environment requirements; skill/plugin dependencies belong in `plugins`. */
  dependencies?: Array<
    Exclude<PipelineDependency, { kind: 'skill' | 'plugin' }>
  >;
  /** Source-controlled plan-detection rules. Stable ids let workspace-local
   *  config disable them. */
  planDetection?: CanopyJsonPlanDetection;
  /** Source-controlled project start page. */
  startPage?: ProjectStartPage;
  /**
   * Source-controlled tool-approval defaults and rules. `defaultMode` may
   * only de-escalate to `'ask'` or `'auto'` — the literal `'full-access'` is
   * silently dropped at parse time (non-escalation invariant) so a
   * repo-committed file can never grant blanket auto-approval. Parsed rules
   * always have `origin: 'canopy-json'` regardless of the source JSON.
   */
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
  /** User pin within the top-level Projects section. */
  pinned?: boolean;
  /** Ordering mode for this workspace's worktree rows. */
  itemSortMode?: SidebarSortMode;
  defaultPluginSelections?: ChatTabPluginSelections;
  /**
   * Global defaults this workspace turns off for all its chats (see
   * {@link WorkspaceConfigFile.disabledGlobalPluginSelections}).
   */
  disabledGlobalPluginSelections?: PluginSelectionTombstones;
  sourceRepoPath?: string;
  scripts?: ScriptOverrides;
  effectiveScripts?: ScriptOverrides;
  hooks?: HookOverrides;
  effectiveHooks?: HookOverrides;
  suppressedRepoIds?: string[];
  activitySectionOrder?: ActivitySectionId[];
  alwaysShow?: boolean;
  /** Organization ownership; absent means Personal (CAN-2954). */
  owner?: WorkspaceOwnerBinding;
  worktreeEffective?: Record<string, WorktreeEffectiveOverrides>;
  /**
   * Marks a multi-repo workspace as a transient, local-only container created
   * by the adhoc multi-repo combine flow. Temporary workspaces are never
   * persisted into source-controlled `canopy.json`; the flag must round-trip
   * through `MultiRepoSidebarItem` and `WorkspaceConfigFile`. Missing means
   * `false`; the persistence layer is responsible for normalizing.
   */
  temporary?: boolean;
  temporarySourceWorkspaceIds?: string[];
  temporaryRepoIdentityKeys?: string[];
  /**
   * General external-directory bridge (see {@link WorkspaceConfigFile.externalPath}).
   * Unused by current multi-repo flows; reserved as a future default chat
   * working directory. Carried through read/write only.
   */
  externalPath?: string;
  /** Number of archived worktrees currently visible for this workspace. */
  archivedContainerCount?: number;
  /** Deletion retention for future worktree deletions; legacy null uses the default. */
  archiveRetentionDays?: number | null;
  /** Inactivity window for Auto Delete; null/absent disables it. */
  autoArchiveDays?: number | null;
  /** Whether Auto Delete also deletes retained worktree branches locally. */
  autoArchiveDeleteBranch?: boolean;
  /** Local start-page override. Null explicitly disables the team setting. */
  startPage?: ProjectStartPage | null;
}

/**
 * Cowork workspace: a plain non-git folder (Canopy-managed home or attached
 * external folder). Deliberately has NO `worktrees`, `repos`, or `repoPath` —
 * git-assuming consumers must narrow on `type` instead of null-checking.
 */
export interface CoworkWorkspaceData {
  privateMemory?: boolean;
  privateMemoryManagedBy?: 'organization';
  id: string;
  name: string;
  color: string;
  collapsed: boolean;
  order: number;
  /** User pin within the top-level Projects section. */
  pinned?: boolean;
  /** Ordering mode for this workspace's Work Entry rows. */
  itemSortMode?: SidebarSortMode;
  /** Absolute path of an attached external folder; absent = managed home. */
  externalPath?: string;
  defaultPluginSelections?: ChatTabPluginSelections;
  /**
   * Global defaults this workspace turns off for all its chats (see
   * {@link WorkspaceConfigFile.disabledGlobalPluginSelections}).
   */
  disabledGlobalPluginSelections?: PluginSelectionTombstones;
  /** Durable idempotency key for the first public-template publication. */
  sharedTemplatePublicationKey?: string;
  sharedTemplateExternalId?: string;
  sharedTemplateContentHash?: string;
  installedFromTemplateExternalId?: string;
  installedFromTemplateContentHash?: string;
  /** Curated Blueprint seed provenance. Unlike installs, this is reusable. */
  seededFromBlueprintExternalId?: string;
  cowork?: CoworkWorkspaceSettings;
  alwaysShow?: boolean;
  /** Organization ownership; absent means Personal (CAN-2954). */
  owner?: WorkspaceOwnerBinding;
  /** Number of live (non-archived) work entries in this workspace. */
  workEntryCount?: number;
  /** Latest persisted activity across the workspace's live Work Entries. */
  lastActivityAt?: string;
  /** Number of archived work entries currently visible for this workspace. */
  archivedContainerCount?: number;
  /** Deletion retention for future work-entry deletions; legacy null uses the default. */
  archiveRetentionDays?: number | null;
  /** Inactivity window for Auto Delete; null/absent disables it. */
  autoArchiveDays?: number | null;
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
  /** The worktree's ID, its UUID; kept for scripts that read `id`. */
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
    };

export interface SidebarItemsFile {
  version: 1;
  /** Projection-only disk read; not an edit or revision baseline. */
  stale?: true;
  items: SidebarItem[];
  warnings?: SidebarItemsLoadWarning[];
  /**
   * Workspace ids intentionally omitted from `items` while their persisted
   * state remains authoritative. Runtime reconcilers must preserve these ids
   * instead of treating them as deletions.
   */
  preservedWorkspaceIds?: string[];
}

export interface SidebarItemsSaveOptions {
  replaceWorkspaceOrder?: boolean;
  /**
   * Workspace snapshots preserved after a partial load are display-only.
   * Their persisted config/worktree data must remain authoritative until a
   * later load succeeds.
   */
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
  /** Client-held identity of this workspace's public template share. */
  sharedTemplateExternalId?: string;
  /** Durable idempotency key for the first public-template publication. */
  sharedTemplatePublicationKey?: string;
  /** Opaque server hash stored verbatim after publish or republish. */
  sharedTemplateContentHash?: string;
  /** Source share identity for a workspace installed from a public template. */
  installedFromTemplateExternalId?: string;
  /** Content hash stamped only after the source template is fully applied. */
  installedFromTemplateContentHash?: string;
  seededFromBlueprintExternalId?: string;
  starterPrompts?: WorkspaceTemplateStarterPrompt[];
  startPage?: ProjectStartPage;
}

export interface ChatProjectsFile {
  version: 1;
  projects: ChatProjectData[];
}

export interface CanopyJsonReadRequest {
  repoPath: string;
}

export interface CanopyJsonReadResponse {
  manifest: CanopyJsonFile | null;
}

export interface WorkspaceSourceWarning {
  code:
    | 'missing-remote'
    | 'duplicate-source-repo'
    | 'duplicate-repo-binding'
    | 'duplicate-single-project'
    | 'local-hook-plugin-selections';
  message: string;
  repoId?: string;
  repoName?: string;
}

// Reference-repo health and source-control apply types

export type WorkspaceReferenceRepoWarningCode = 'shadow-sync-failed';

export interface WorkspaceReferenceRepoWarning {
  code: WorkspaceReferenceRepoWarningCode;
  message: string;
  currentBranch?: string;
  defaultBranch?: string;
  dirty?: boolean;
  ahead?: number;
  behind?: number;
}

export interface WorkspaceReferenceRepoStatus {
  referenceRepoPath: string;
  /** Canopy-managed default-branch shadow checkout used for baseline reads. */
  shadowPath?: string;
  healthy: boolean;
  warnings: WorkspaceReferenceRepoWarning[];
  lastCheckedAt: string;
  remoteUrl?: string;
  currentBranch?: string;
  defaultBranch?: string;
  dirty?: boolean;
  ahead?: number;
  behind?: number;
  didAutoPull?: boolean;
}

export interface WorkspaceReferenceRepoStatusEvent {
  workspaceId: string;
  status: WorkspaceReferenceRepoStatus | null;
  didUpdateReferenceRepo?: boolean;
}

export interface WorkspaceResolveReferenceRepoWarningRequest {
  workspaceId: string;
  warningCode: WorkspaceReferenceRepoWarningCode;
}

export interface WorkspaceRequestReferenceRepoRefreshRequest {
  workspaceId: string;
  force?: boolean;
}

export type WorkspaceApplySourceChangesTarget =
  | {
      mode: 'existing';
      worktreeId: string;
    }
  | {
      mode: 'new';
      /** Generated worktree names to reserve (names, despite the field name). */
      existingWorktreeIds: string[];
    };

export interface WorkspaceApplySourceRepoAdd {
  repoId?: string;
  repoName: string;
  remoteUrl: string;
  repoPath?: string;
  scripts?: ScriptInputMap;
  hooks?: HookInputMap;
}

export interface WorkspaceApplySourceRepoScriptChange {
  repoId: string;
  scripts: ScriptInputMap;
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
  /**
   * Source-controlled `canopy.json.plugins` array to persist alongside
   * scripts and hooks. Only `ShareablePluginRef` shapes are valid;
   * Collections, MCP servers, local-only skills, and local-only plugin
   * marketplaces must be filtered out by callers before invoking this IPC.
   */
  workspacePlugins?: ShareablePluginRef[];
  /** Undefined leaves it unchanged; null deletes the source setting. */
  startPage?: ProjectStartPage | null;
  repoScriptChanges?: WorkspaceApplySourceRepoScriptChange[];
  repoHookChanges?: WorkspaceApplySourceRepoHookChange[];
  repoAdds?: WorkspaceApplySourceRepoAdd[];
  repoRemovals?: string[];
}

export interface WorkspaceApplySourceChangesResponse {
  worktreeId: string;
  branchName: string;
  createdWorktree: boolean;
  localRepoBindingsUpdated: boolean;
  referenceRepoPath?: string;
}

export interface WorkspaceSourceChangesAppliedEvent {
  clientRequestId?: string;
  workspaceId: string;
  worktreeId: string;
  branchName: string;
  createdWorktree: boolean;
}

// Single-repo project source-apply IPC types

export type ProjectApplySourceChangesTarget = WorkspaceApplySourceChangesTarget;

export interface ProjectApplySourceChangesRequest {
  clientRequestId?: string;
  projectId: string;
  target: ProjectApplySourceChangesTarget;
  scripts?: ScriptInputMap;
  hooks?: HookInputMap;
  /**
   * Source-controlled `canopy.json.plugins` array to persist alongside
   * scripts and hooks for a single-repo project. Same `ShareablePluginRef`
   * filtering rules as {@link WorkspaceApplySourceChangesRequest.workspacePlugins}.
   */
  plugins?: ShareablePluginRef[];
  /** Undefined leaves it unchanged; null deletes the source setting. */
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

// Workspace IPC request/response types

export interface AddWorkspaceFromFolderRequest {
  repoPath: string;
}

/** Desktop host compatibility request; the path must be absolute. */
export interface CheckAddWorkspaceFromFolderRequest {
  repoPath: string;
}

/**
 * Advisory exact-path conflict check, not import validation or access approval.
 * Local names and paths are deliberately excluded from the result.
 */
export type AddWorkspaceFromFolderCheck =
  | { status: 'not-tracked' }
  | {
      status: 'already-tracked';
      workspaceId: string;
      /** Absent organization ownership is projected explicitly as Personal. */
      owner: WorkspaceOwnerBinding | null;
    };

export interface AddWorkspaceFromRemoteRequest {
  remoteUrl: string;
  destinationDir: string;
  /**
   * Renderer-generated id that registers the clone as a tracked clone job, so
   * the caller can watch its progress, move it to the background, or cancel
   * it through the `clone-jobs:*` channels. Must pass `validateId()`.
   */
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
  /** @deprecated Use the applyWorkspaceSourceChanges flow instead. */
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

export interface CreateWorkspaceWorktreeRequest extends SidebarItemGroupCreationOptions {
  workspaceId: string;
  /** Generated worktree names to reserve (names, despite the field name). */
  existingWorktreeIds: string[];
  /**
   * A client-claimed worktree id: a UUID no worktree holds becomes the new
   * worktree's id, so a pending row keeps it. A generator-shaped name is
   * taken as `worktreeName`. Otherwise the host picks; the response id is
   * authoritative. A malformed id is rejected.
   */
  worktreeId?: string;
  /**
   * A client-claimed checkout name, the new worktree's `displayName`,
   * honored when free and generator-shaped for this host's mode; otherwise
   * the host names the worktree. A malformed name is rejected.
   */
  worktreeName?: string;
  /** Use this worktree as the base. Mutually exclusive with baseBranch and existingBranch. */
  baseWorktreeId?: string;
  /**
   * Create a new branch from this base, or track this base while checking out
   * existingBranch. Mutually exclusive with baseWorktreeId.
   */
  baseBranch?: string;
  /**
   * Check out an existing branch. Mutually exclusive with baseWorktreeId;
   * when baseBranch is also supplied, checkout intent wins and baseBranch is
   * persisted as the tracked comparison base.
   */
  existingBranch?: string;
  /**
   * Check out this branch when it exists locally or on origin; otherwise
   * create it. Resolution happens inside backend worktree creation.
   */
  suggestedBranch?: string;
  /**
   * Create the new worktree's branch with this exact name instead of an
   * auto-generated one.
   * Mutually exclusive with existingBranch and suggestedBranch.
   */
  branchName?: string;
}

export interface WorkspaceWorktreeRepairIssue {
  code:
    | 'missing-gitignore'
    | 'invalid-gitignore'
    | 'missing-canopy-json'
    | 'invalid-canopy-json'
    | 'missing-claude-md'
    | 'invalid-agents-md';
  message: string;
  blocking: boolean;
}

/** `id` is the new worktree's ID (its UUID); `displayName` is its name. */
export type CreateWorkspaceWorktreeResponse =
  | {
      id: string;
      displayName: string;
      branchName: string;
      /**
       * Canonical WorktreeData.createdAt persisted during Phase A. Deferred
       * Phase B uses this as its freshness token, so renderer persistence must
       * preserve this exact value.
       */
      createdAt: string;
      trackedRepoBaseBranches?: Record<string, string>;
      needsRepair?: false;
      repairIssues?: undefined;
      /**
       * Set to `'git-pending'` when Phase A persisted the worktree and Phase B
       * (git operations) is running in the background. Renderer should mark
       * the worktree as "setting up" and queue dependent work until a
       * `worktree:git-ready` event arrives. Absent = ready.
       *
       * Not present on the `needsRepair: true` branch because Phase A's
       * reservation is rolled back when the multi-repo repair short-circuit
       * fires.
       */
      setupPhase?: 'git-pending' | 'git-ready';
    }
  /**
   * Synchronous repair short-circuit for the NON-deferred (CLI) path only.
   * Deferred desktop creations return `setupPhase: 'git-pending'` and instead
   * surface a required repair asynchronously via the
   * `IPC_CHANNELS.worktreeNeedsRepair` event once Phase B adds the root
   * checkout (see {@link WorktreeNeedsRepairEvent}). This branch never appears
   * on the deferred (`deferGitSetup: true`) code path.
   */
  | {
      id: string;
      displayName: string;
      branchName: string;
      /** Reservation identity retained for internal needs-repair cleanup. */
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
  /** Branch identity displayed when the destructive archive was confirmed. */
  expectedBranchName?: string;
  /**
   * Per-action local branch choice. True confirms deletion even when the
   * branch is not fully merged. When omitted, the saved archive preference
   * remains the merged-only fallback for non-interactive callers.
   */
  deleteBranch?: boolean;
  /** Commit the retained archive with retention locking already enabled. */
  lockAfterArchive?: boolean;
  /**
   * Delete without retention only when main confirms the worktree path is
   * missing. A present path keeps the normal retention window.
   */
  deleteWithoutRetentionIfMissing?: boolean;
  /** Remaining worktree ids in the order to persist after this archive. */
  remainingWorktreeOrder?: string[];
  /** Persisted survivor order observed before asynchronous archive cleanup. */
  expectedRemainingWorktreeOrder?: string[];
  /** Resolve an ordinary refusal with its discard description (CAN-5334). */
  typedRefusal?: boolean;
}

export interface DeleteWorkspaceRequest {
  discardPendingRecovery?: ProjectDeletionPendingRecovery[];
  workspaceId: string;
  /** CAN-5337: the interrupted deletion the user confirmed superseding. */
  supersedeInterruptedDeletion?: string;
}

export interface DeleteProjectRequest {
  discardPendingRecovery?: ProjectDeletionPendingRecovery[];
  projectId: string;
  /** CAN-5337: the interrupted deletion the user confirmed superseding. */
  supersedeInterruptedDeletion?: string;
}

/** `workspace:delete-discard-describe`: read-only (CAN-5337). */
export interface ProjectDeletionDiscardDescribeRequest {
  workspaceId: string;
  /** CAN-5338: also list blocking retained archives. */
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
  /** Single-repo path used to resolve the canonical project icon. */
  repoPath?: string;
}

export interface AdhocMultiRepoJoinOptionsResponse {
  options: AdhocMultiRepoJoinOption[];
}

/**
 * Per-repo mapping describing how a source repo (if any) maps to a destination
 * repo after combine. The renderer uses this to remap repo ids and file paths
 * for selected repos, file tabs, and chat tab metadata.
 *
 * - `sourceRepoId` is undefined for repos that come only from the join
 *   workspace (newly created in destination).
 * - `oldWorktreePath` is undefined for repos that had no source checkout
 *   (newly created).
 */
export interface AdhocMultiRepoRepoMapping {
  sourceRepoId?: string;
  destinationRepoId: string;
  repoName: string;
  repoPath: string;
  oldWorktreePath?: string;
  newWorktreePath: string;
}

/**
 * Response payload for the combine IPC. Contains everything the renderer
 * needs to migrate stateful UI (chat tabs, file tabs, selected repos) onto
 * the destination workspace without re-running identity matching.
 *
 * - `filePathRewrites` is ordered with the longest `fromRoot` first; the
 *   renderer applies the rewrites in order, so the backend owns the ordering
 *   guarantee.
 * - `selectedRepoIdRewrites` maps source repo id → destination repo id.
 * - `sourceRootRepoIdRewrite` is set when a root-scoped source chat actually
 *   represented a single-repo workspace and must become child-repo scoped in
 *   the destination multi-repo workspace.
 */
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

// ---------------------------------------------------------------------------
// Adhoc existing-worktree join (join an existing worktree from another
// workspace into a combined adhoc worktree). Dedicated contracts — the
// workspace-join channel above is intentionally not overloaded.
// ---------------------------------------------------------------------------

export interface ExistingWorktreeJoinOptionsRequest {
  sourceWorkspaceId: string;
  sourceWorktreeId: string;
}

export type ExistingWorktreeJoinBusyReason =
  | 'active-chat'
  | 'running-pipeline'
  | 'setup-pending'
  | 'health-issue';

/**
 * One repo present in both the source worktree's workspace and the candidate
 * worktree's workspace (matched by repo identity). "Has changes" means
 * uncommitted changes OR commits ahead of the tracked base branch.
 */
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
  /**
   * Set when the worktree cannot be joined right now. Overlap conflicts
   * (both sides dirty) are derived client-side from `repoOverlaps` instead.
   */
  busyReason?: ExistingWorktreeJoinBusyReason;
  repoOverlaps: ExistingWorktreeJoinRepoOverlap[];
  /**
   * True when the candidate contributes at least one repo the source worktree
   * does not already have. When false and every overlap is won by the source
   * (target clean), the join would be a no-op and is disabled client-side.
   */
  addsNewRepo: boolean;
}

export interface ExistingWorktreeJoinWorkspaceGroup {
  workspaceId: string;
  workspaceName: string;
  color: string;
  isMultiRepo: boolean;
  /** Repo count used for the "X repos" subtitle (1 for single-repo). */
  repoCount: number;
  /** True when the workspace is a temporary adhoc multi-repo workspace. */
  temporary: boolean;
  /** Single-repo path used to resolve the canonical project icon. */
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
  /** The specific existing worktree being consumed (not just a workspace to draw repos from). */
  joinWorktreeId: string;
  mode: AdhocMultiRepoMode;
}

/**
 * Migration payload for the consumed (joined) worktree, mirroring the
 * source-side fields of `AdhocMultiRepoCombineResponse` so the renderer can
 * run the same chat-tab migration for the joined worktree's tabs. The
 * mirrored fields are `Pick`ed so their shapes cannot drift.
 */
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

/**
 * Request shape for promoting a temporary multi-repo workspace into a
 * permanent one. Resolves with the updated {@link MultiRepoSidebarItem};
 * error semantics are defined by the backend plan.
 */
export interface PromoteTemporaryWorkspaceRequest {
  workspaceId: string;
  name: string;
}

// ---------------------------------------------------------------------------
// Temporary multi-repo workspace split flow
//
// Splitting dissolves a temporary multi-repo workspace worktree back into
// per-repo single-repo workspace worktrees. Each child repo is either kept
// ("split" — its checkout moves to a new worktree in that repo's single-repo
// workspace) or removed (hard-deleted or archived, depending on the
// destination workspace's deletion retention config).
// ---------------------------------------------------------------------------

export interface SplitTemporaryWorkspacePreviewRequest {
  workspaceId: string;
  worktreeId: string;
}

/**
 * How a removed (not-split) child repo is handled: `archive` captures an
 * archived container in the destination single-repo workspace (the normal
 * archive flow); `delete` removes the checkout permanently. Derived from the
 * destination workspace's `archiveRetentionDays` (a repo without an existing
 * destination workspace uses the default retention, so it archives).
 */
export type SplitTemporaryWorkspaceRemovalMode = 'archive' | 'delete';

export interface SplitTemporaryWorkspaceItemSummaryEntry {
  title: string;
  /**
   * Marks an archived chat in the chat list — rendered with an archive icon
   * in the counter tooltip. Archived chats migrate with their repo like live
   * chats do.
   */
  archived?: boolean;
}

/**
 * Compact per-kind item summary for the split modal's counters: total count
 * plus up to {@link SPLIT_ITEM_SUMMARY_TITLE_LIMIT} display entries for the
 * tooltip list (the remainder renders as "N more…").
 */
export interface SplitTemporaryWorkspaceItemSummary {
  count: number;
  entries: SplitTemporaryWorkspaceItemSummaryEntry[];
}

export const SPLIT_ITEM_SUMMARY_TITLE_LIMIT = 4;

export interface SplitTemporaryWorkspacePreviewRepo {
  repoId: string;
  repoName: string;
  repoPath: string;
  /** Existing destination workspace id; absent when one will be created. */
  destinationWorkspaceId?: string;
  destinationWorkspaceName: string;
  removalMode: SplitTemporaryWorkspaceRemovalMode;
  /** Chats whose working directory is this repo's checkout. */
  chats: SplitTemporaryWorkspaceItemSummary;
  /** Pipeline executions whose cwd is inside this repo's checkout. */
  pipelines: SplitTemporaryWorkspaceItemSummary;
  /** Tracked plans owned by this repo (via source repo or linked execution). */
  plans: SplitTemporaryWorkspaceItemSummary;
}

/**
 * Items tied to the workspace root (the parent working directory) rather than
 * any child repo. The split modal always shows a leading "Project Root" row
 * because the physical root can also contain unmanaged files that are not
 * represented by these summaries. Its action is Archive (an archived entry
 * holding managed state and physical root files) or Delete.
 */
export interface SplitTemporaryWorkspacePreviewRoot {
  /** Always true while source-root teardown may remove unmanaged files. */
  present: boolean;
  /** Whether the temporary workspace can retain these items in an archive. */
  canArchive: boolean;
  chats: SplitTemporaryWorkspaceItemSummary;
  pipelines: SplitTemporaryWorkspaceItemSummary;
  plans: SplitTemporaryWorkspaceItemSummary;
  attachments: SplitTemporaryWorkspaceItemSummary;
}

export interface SplitTemporaryWorkspacePreviewResponse {
  /**
   * Opaque main-process revision for the exact previewed repository,
   * destination, retention, and persisted-item state. Destructive approval
   * must present this revision and execution revalidates it.
   */
  previewRevision: string;
  repos: SplitTemporaryWorkspacePreviewRepo[];
  root: SplitTemporaryWorkspacePreviewRoot;
}

export type SplitTemporaryWorkspaceSelection = 'split' | 'remove';

export interface SplitTemporaryWorkspaceRequest {
  workspaceId: string;
  worktreeId: string;
  /** Per-repo selection keyed by repo id; missing repos default to `split`. */
  selections: Record<string, SplitTemporaryWorkspaceSelection>;
  /**
   * What happens to items tied to the workspace root (root-scoped chats,
   * pipelines, plans, and attachments): `archive` retains them as an
   * archived entry of the temporary workspace (children are not included —
   * repo-scoped items travel with their repos); `delete` (the default when
   * absent) removes them with the source worktree teardown. `archive` is
   * rejected before migration when deletion retention is unavailable.
   */
  rootAction?: 'archive' | 'delete';
  /**
   * Main-process-issued, short-lived approval for an effective permanent
   * deletion. Created only by the explicit split-dialog confirmation path and
   * consumed once against the exact preview/configuration fingerprint.
   */
  destructiveApprovalToken?: string;
  /** Revision displayed by the split dialog before destructive approval. */
  previewRevision?: string;
}

export type SplitTemporaryWorkspaceDestructiveApprovalRequest = Omit<
  SplitTemporaryWorkspaceRequest,
  'destructiveApprovalToken' | 'previewRevision'
> & {
  previewRevision: string;
};

export interface SplitTemporaryWorkspaceDestructiveApprovalResponse {
  /** Null when the effective preview contains no permanent deletion. */
  approvalToken: string | null;
}

/**
 * Where the renderer lands after a split: the first split repo's new
 * worktree, else the first archived repo's destination workspace, else the
 * home screen.
 */
export type SplitTemporaryWorkspaceNavigationTarget =
  | { kind: 'worktree'; workspaceId: string; worktreeId: string }
  | { kind: 'workspace'; workspaceId: string }
  | { kind: 'home' };

export interface SplitTemporaryWorkspaceResultEntry {
  repoId: string;
  repoName: string;
  disposition: 'split' | 'archived' | 'deleted';
  destinationWorkspaceId?: string;
  /** Present only for `split` results (archived worktrees are torn down). */
  destinationWorktreeId?: string;
}

/**
 * Fast-phase response for the split IPC. The backend validates the request,
 * creates missing destination workspaces, and reserves the split destination
 * worktrees as `setupPhase: 'git-pending'` rows, then returns immediately;
 * checkout moves, archives, deletes, and source teardown continue in the
 * background. `results` therefore reflect the *planned* dispositions — the
 * authoritative outcome arrives on
 * `IPC_CHANNELS.workspaceSplitTemporaryComplete`
 * ({@link SplitTemporaryWorkspaceCompleteEvent}), and each split destination
 * additionally receives a normal `worktree:git-ready` event once its checkout
 * move lands.
 */
export interface SplitTemporaryWorkspaceResponse {
  success: boolean;
  results: SplitTemporaryWorkspaceResultEntry[];
  warnings: string[];
  navigationTarget: SplitTemporaryWorkspaceNavigationTarget;
}

/**
 * Broadcast on `IPC_CHANNELS.workspaceSplitTemporaryComplete` when the
 * background phase of a split finishes (successfully or not).
 *
 * On failure the backend has already rolled reversible work back (checkout
 * moves reversed, reserved destination rows and freshly created destination
 * workspaces removed); `error` is a plain pre-stringified message.
 */
export interface SplitTemporaryWorkspaceCompleteEvent {
  workspaceId: string;
  worktreeId: string;
  success: boolean;
  results: SplitTemporaryWorkspaceResultEntry[];
  warnings: string[];
  /** Present when root-tied items existed: how the workspace root was handled. */
  rootDisposition?: 'archived' | 'deleted';
  removedTemporaryWorkspaceId?: string;
  removedTemporaryWorkspaceName?: string;
  error?: string;
}

export interface WorkspaceInitGitRequest {
  workspaceId: string;
  repoName?: string;
}

export interface WorkspaceInitGitResponse {
  sourceRepoPath: string;
  manifest: CanopyJsonFile;
  warnings: WorkspaceSourceWarning[];
}

export interface WorkspaceAttachOriginRequest {
  workspaceId: string;
  remoteUrl: string;
}

export interface WorkspaceImportFromRepoRequest {
  repoPath: string;
}

export interface WorkspaceImportFromRepoResponse extends ScriptActionsAddMetadata {
  workspace: MultiRepoSidebarItem;
  clonedRepoIds: string[];
}

export interface WorkspaceRepairWorktreeRequest {
  workspaceId: string;
  worktreeId: string;
  branchName: string;
  /** Original existing local/remote branch target, when repair follows one. */
  existingBranch?: string;
  restoreClaudeMd?: boolean;
  trackedRepoBaseBranches?: Record<string, string>;
}

export interface WorkspaceRepairWorktreeResponse {
  id: string;
  branchName: string;
  /** Set when the repair completed a retained creation: that row's incarnation. */
  createdAt?: string;
  trackedRepoBaseBranches?: Record<string, string>;
}

export interface WorkspaceSettingsDataRequest {
  workspaceId: string;
  worktreeId?: string;
}

export type WorkspaceReadinessIssueCode =
  | 'configure-scripts'
  | 'configure-hooks'
  | 'configure-agent-instructions'
  | 'recovery-required';

/**
 * Lightweight, deterministic repository-readiness recommendation surfaced for
 * Code workspaces. These are advisory integration opportunities, not
 * workspace-drift errors: the repository remains usable while any issue is
 * present.
 */
export interface WorkspaceReadinessIssue {
  /** Content-free manual recovery diagnostics; no automatic fix is authorized. */
  recovery?: {
    workspaceId: string;
    worktreeId?: string;
    operationId?: string;
    phase: string;
    checkoutPath: string;
    repositoryPath: string;
    branchName: string;
  };
  code: WorkspaceReadinessIssueCode;
  title: string;
  message: string;
  /** Child-repo id for multi-repo workspaces; absent for single-repo projects. */
  repoId?: string;
  repoName: string;
  /** Prompt for a fix chat, or null for evidence-only issues with no Fix action. */
  fixPrompt: string | null;
}

export interface ReadWorkspaceReadinessRequest {
  workspaceId: string;
  worktreeId?: string;
}

export interface ReadWorkspaceReadinessResponse {
  issues: WorkspaceReadinessIssue[];
  /** True only when every requested checkout was inspected. Older hosts omit it. */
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

export interface WorkspaceDriftSummary {
  hasDrift: boolean;
  blockingIssueCount: number;
  warningIssueCount: number;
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
  /** Applies only when creating a new organization definition. */
  privateMemory?: boolean;
  /** Existing folder to attach. Omit to create an app-managed workspace. */
  folderPath?: string;
  /** Curated Blueprint identity selected before creation. */
  blueprint?: { externalId: string; contentHash: string };
  /** Existing server definition to resume after local setup failed. */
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
  /** Non-portable capabilities the recipient must configure locally. */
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
  /** Curated Blueprints are reusable seeds and never claim install lineage. */
  curated?: boolean;
  name?: string;
}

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
  /** Main Blueprint package followed by any pinned per-skill packages. */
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
  /** `mcpServers`: device-only servers were left out; account servers travel. */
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
  /** Null deletes the cowork start page. */
  startPage?: ProjectStartPage | null;
}

export interface DeleteChatProjectRequest {
  projectId: string;
  chatDisposition: 'move' | 'delete';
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
  /** Opaque observation of both entries, contents and application save epoch. */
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
      /** A failed write may have changed some bytes of failedFile. */
      failedFileMayHaveChanged: boolean;
      message: string;
    };

export interface WorkspaceClaudeMdRequest {
  workspaceId: string;
}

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
}

export interface ReorderWorkspacesRequest {
  activeWorkspaceId: string;
  overWorkspaceId: string;
}

export interface ReorderWorktreesRequest {
  workspaceId: string;
  activeWorktreeId: string;
  overWorktreeId: string;
}

export interface ReadWorkspaceScriptsRequest {
  workspaceId: string;
}

export interface MergeWorkspaceScriptsRequest {
  workspaceId: string;
  commands: Record<string, string>;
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

/**
 * Shape of a candidate the main process probes for during app detection.
 *
 * Surfaced as a shared type so both sides of the IPC boundary describe
 * candidates with the same shape (the renderer never sees these directly,
 * but tests and tooling import the type).
 *
 * Either `appName` (macOS `open -a` target) or `executableNames` (Windows
 * PATH search) must be populated; both may coexist for cross-platform apps.
 */
export interface AppCandidate {
  id: string;
  name: string;
  /** macOS-only: the bundle display name passed to `open -a`. */
  appName?: string;
  /** Windows-only: executable basenames to probe on `PATH`. */
  executableNames?: string[];
  /** Filesystem paths probed to detect the app. */
  appPaths: string[];
  category: DetectedAppCategory;
}

/**
 * The fully-resolved command the main process executes to launch an app.
 *
 * Returned to the renderer (and used by tests) so the spawn surface is
 * explicit and platform-independent.
 */
export interface AppLaunchSpec {
  id: string;
  name: string;
  /** Absolute path or PATH-resolvable executable name. */
  command: string;
  /** Argument list — already includes the target directory when applicable. */
  args: string[];
  /** Optional process working directory for apps that should inherit cwd. */
  cwd?: string;
  /** Launch through the platform shell. Useful for visible Windows consoles. */
  shell?: boolean;
}

/**
 * Error message thrown by the `worktreeOpenIn` IPC handler when the renderer
 * requests launching an app that is no longer installed. The renderer relies
 * on this exact message to drive its "refresh the Applications settings"
 * recovery flow; do NOT change the wording without updating the renderer
 * matcher in the same change.
 */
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

export interface WorktreeRepoEntryData {
  repoId: string;
  repoName: string;
  repoPath: string;
}

/**
 * Role options offered by the onboarding role/intent step (CAN-1009). Same
 * bounded-id contract as `ATTRIBUTION_SOURCES`.
 */
// Re-exported from `@canopy/protocol` so the web app can share this vocabulary
// without importing desktop-shared (which it must not). Curated plugin role
// targeting and this onboarding step must agree on one closed set.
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
  /**
   * Name of a system sound: a macOS sound under `/System/Library/Sounds/`
   * (e.g. `"Ping"`) or a Windows notification sound (e.g. `"Mail"`). The main
   * process ignores a name the current platform does not offer. When absent
   * and `silent` is false, the OS default alert sound plays.
   */
  sound?: OsNotificationNamedSound;
  /**
   * Close this banner when a paired computer's access ends (CAN-8306): set on
   * a paired computer's chat banners, never naming the computer.
   */
  closeOnTeardown?: true;
}

/** The most banner ids one `os-notification:close` takes (CAN-8306). */
export const OS_NOTIFICATION_CLOSE_MAX_IDS = 256;

export interface OsNotificationShowResponse {
  shown: boolean;
  reason?: 'unsupported' | 'error';
}

/**
 * Result of the notification opt-in (CAN-2793).
 *
 * Turning the preference on is not enough to know anything works: Electron
 * offers no permission API, so the OS prompt only appears when a notification
 * is actually posted, and a refusal arrives asynchronously on the `failed`
 * event. The opt-in therefore posts a real confirmation notification and
 * reports what happened to it.
 */
export interface OsNotificationOptInResponse {
  /**
   * Whether the preference is now on. Always `true` on a resolved call -- a
   * failed write rejects the IPC rather than resolving with `false`. Kept
   * explicit so callers set their local state from the result rather than
   * assuming.
   */
  enabled: boolean;
  /**
   * Whether the confirmation notification was presented. `false` with
   * `reason: 'os-denied'` is the case worth surfacing: Canopy's gate is open
   * and the OS's is shut.
   */
  delivered: boolean;
  reason?: 'os-denied' | 'unsupported' | 'error';
}

export interface OsNotificationClickEvent {
  id: string;
}

/**
 * Why the saved OS focus shortcut is not registered (CAN-1963).
 *
 * - `in-use`: the OS refused the registration, which Electron reports when
 *   another process already holds the chord.
 * - `reserved`: the chord is on the platform's reserved list (⌘Space,
 *   ⌘Tab, Ctrl+Alt+Del, …); Electron would "register" it but the OS keeps
 *   it, so it is refused before reaching Electron.
 * - `needs-modifier`: the chord would intercept ordinary typing.
 * - `invalid`: the chord does not parse (or Electron threw on it).
 */
export type GlobalFocusShortcutFailureReason =
  | 'in-use'
  | 'reserved'
  | 'needs-modifier'
  | 'invalid';

/**
 * Live registration state of the OS focus shortcut, owned by the main
 * process (`lifecycle/global-focus-shortcut.ts`) and pushed on
 * `global-focus-shortcut:status-changed`. `registered` is the OS's answer,
 * not the preference: a chord can be enabled and saved yet unregistered
 * because another application holds it.
 */
export interface GlobalFocusShortcutStatus {
  enabled: boolean;
  /** Saved chord in canonical accelerator form. */
  accelerator: string;
  /** Whether the saved chord is currently registered with the OS. */
  registered: boolean;
  /** Present only while enabled and not registered. */
  failure?: GlobalFocusShortcutFailureReason;
  /**
   * ISO-8601 stamp of the first time the OS delivered the chord for the
   * current registration during this launch. Electron cannot tell whether
   * another app silently owns a chord, so this is the only proof the binding
   * actually works; it resets whenever the registration is released.
   */
  lastTriggeredAt?: string;
  platform: 'darwin' | 'win32' | 'linux';
}

export interface GlobalFocusShortcutUpdateRequest {
  enabled?: boolean;
  /** Any accelerator spelling; canonicalized and validated main-side. */
  accelerator?: string;
}

/**
 * Result of `global-focus-shortcut:update`. On `ok: false` nothing was
 * persisted: the previously saved chord (if any) is still registered and
 * `status` describes that restored state, while `accelerator` names the
 * chord that was refused so the UI can keep it in the recorder.
 */
export type GlobalFocusShortcutUpdateResponse =
  | { ok: true; status: GlobalFocusShortcutStatus }
  | {
      ok: false;
      reason: GlobalFocusShortcutFailureReason;
      accelerator: string;
      status: GlobalFocusShortcutStatus;
    };

/** Preload surface for the OS focus shortcut: `window.api.globalFocusShortcut`. */
export interface GlobalFocusShortcutApi {
  getStatus: () => Promise<GlobalFocusShortcutStatus>;
  update: (
    request: GlobalFocusShortcutUpdateRequest,
  ) => Promise<GlobalFocusShortcutUpdateResponse>;
  /** Subscribe to status pushes. Returns an unsubscribe function. */
  onStatusChanged: (
    cb: (status: GlobalFocusShortcutStatus) => void,
  ) => () => void;
}

/**
 * Why launch at sign-in cannot be managed from this build (CAN-3449).
 *
 * - `platform`: the OS has no supported registration (Linux).
 * - `development-build`: an unpackaged build would register the bare
 *   Electron binary instead of the app, so it never touches the OS.
 */
export type LaunchAtLoginUnsupportedReason = 'platform' | 'development-build';

/**
 * The OS's own record of whether the app opens when the user signs in,
 * owned by the main process (`lifecycle/launch-at-login.ts`) and pushed on
 * `launch-at-login:status-changed`. There is no persisted preference: every
 * field is read back from the OS, so a change made in System Settings or
 * Task Manager shows up here.
 */
export interface LaunchAtLoginStatus {
  platform: 'darwin' | 'win32' | 'linux';
  supported: boolean;
  /** Present only while `supported` is false. */
  unsupportedReason?: LaunchAtLoginUnsupportedReason;
  /** The OS will open the app at sign-in. */
  enabled: boolean;
  /**
   * macOS only: registered, but the user still has to allow it under
   * System Settings → General → Login Items (`SMAppService`
   * `requires-approval`). `enabled` stays false until they do.
   */
  pendingApproval: boolean;
}

/**
 * Result of `launch-at-login:set-enabled`. `status` is always the read-back
 * after the attempt, never the request: `refused` means the OS kept a
 * different state than the one asked for.
 */
export type LaunchAtLoginSetResult =
  | { ok: true; status: LaunchAtLoginStatus }
  | {
      ok: false;
      reason: 'refused' | 'unsupported';
      status: LaunchAtLoginStatus;
    };

/** Preload surface for launch at sign-in: `window.api.launchAtLogin`. */
export interface LaunchAtLoginApi {
  getStatus: () => Promise<LaunchAtLoginStatus>;
  setEnabled: (enabled: boolean) => Promise<LaunchAtLoginSetResult>;
  /** Opens Login Items (macOS) or Startup apps (Windows). Best-effort. */
  openSystemSettings: () => Promise<void>;
  /** Subscribe to status pushes. Returns an unsubscribe function. */
  onStatusChanged: (cb: (status: LaunchAtLoginStatus) => void) => () => void;
}

/**
 * Sections of the Workflows edit shell (CAN-4072), shared by pipelines and
 * automations. App Advisor's `*.open_editor` actions accept one as `section`.
 */
export const WORKFLOW_EDIT_SECTIONS = [
  'definition',
  'trigger',
  'runs',
] as const;
export type WorkflowEditSection = (typeof WORKFLOW_EDIT_SECTIONS)[number];

/** Why main is asking the renderer before it drops unsaved edits. */
export type AppWindowConfirmCloseReason = 'close' | 'quit';

/** Main → renderer: unsaved edits would be dropped by a close or quit. */
export interface AppWindowConfirmCloseRequest {
  requestId: string;
  reason: AppWindowConfirmCloseReason;
}

/**
 * Renderer → main answer to {@link AppWindowConfirmCloseRequest}, sent in two
 * steps: `shown` once the unsaved-changes dialog is mounted, then `decided`
 * with the user's choice. Main only proceeds without an answer when `shown`
 * never arrives (a dead or hung renderer).
 */
export type AppWindowConfirmCloseResponse =
  | { requestId: string; kind: 'shown' }
  | { requestId: string; kind: 'decided'; proceed: boolean };

/** Answers one {@link AppWindowConfirmCloseRequest}. */
export interface AppWindowConfirmCloseResponder {
  /** Call as soon as the unsaved-changes dialog is visible. */
  acknowledgeShown: () => void;
  /** `true` closes or quits; `false` keeps the window open for editing. */
  resolve: (proceed: boolean) => void;
}

/** Preload surface for main-window lifecycle: `window.api.appWindow`. */
export interface AppWindowApi {
  /**
   * Reports whether the main window holds unsaved edits. While true, main
   * asks through {@link onConfirmClose} before a window close or app quit.
   */
  setUnsavedChanges: (dirty: boolean) => Promise<void>;
  /** Subscribe to close/quit confirmation requests. Returns an unsubscribe. */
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
  /** Exact requested speed; always `standard` for non-Codex providers. */
  speed: CodexSpeed;
  /** Derived projection: `speed === 'fast'`. */
  fastMode: boolean;
  /** Requested Codex context window; absent means the model's own. */
  contextWindow?: CodexContextWindowSetting;
}

/**
 * Opt in to the sharing one feature needs. `organizationId` names the
 * organization whose work the feature serves; `null` asks for the personal
 * (`private`, "Just me") audience and is valid only for `shared-projects`.
 * Any other feature with `null` is refused as `invalid-request`.
 */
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
export type DataSharingOptInDismissResult =
  | { status: 'saved' }
  | {
      status: 'refused';
      reason: 'invalid-request' | 'preferences-unavailable' | 'save-failed';
    };

/**
 * Raw session-event `data.type` the main process emits to authoritatively tell
 * the renderer whether a live session is routing through AI Credits (CAN-838).
 * Flows through the normal `IPC_CHANNELS.chatEvent` pipeline for every chat
 * surface, so a single target-keyed renderer store can drive the shared status
 * banner uniformly. This is the source of truth for "is this session routing",
 * replacing the renderer's per-tab inference now that routing is decided in main
 * (global on/on-quota) rather than only per-tab.
 */
export const AI_CREDITS_ROUTING_STATUS_EVENT_TYPE = 'canopy_ai_credits_routing';

/** Payload shape for {@link AI_CREDITS_ROUTING_STATUS_EVENT_TYPE} events. */
export interface AiCreditsRoutingStatusEventData {
  type: typeof AI_CREDITS_ROUTING_STATUS_EVENT_TYPE;
  /** True iff the session actually resolved gateway routing at spawn. */
  active: boolean;
  /** True iff the account proxy serves the session; absent otherwise. */
  accountProxyRouted?: boolean;
  /** Native harness the session runs on. */
  provider: AgentProviderType;
}

/** Narrow an emitted session-event payload to an AI Credits routing status. */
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

/**
 * Raw session-event `data.type` the main process emits when a native provider
 * usage/rate limit is reached (CAN-838). Flows through `IPC_CHANNELS.chatEvent`
 * for every surface, so the shared target-keyed banner store can drive the
 * usage-limit banner uniformly — including surfaces (App Advisor) whose
 * transcript never runs the renderer's detection.
 */
export const AI_CREDITS_USAGE_LIMIT_EVENT_TYPE = 'canopy_usage_limit_reached';

/** Payload shape for {@link AI_CREDITS_USAGE_LIMIT_EVENT_TYPE} events. */
export interface AiCreditsUsageLimitEventData {
  type: typeof AI_CREDITS_USAGE_LIMIT_EVENT_TYPE;
  /** Native harness whose quota was reached. */
  provider: AgentProviderType;
  /** Soonest quota-window reset (ms since epoch), when the provider reports it. */
  resetsAt?: number;
  /**
   * When main detected the limit (ms since epoch). It orders two
   * interruptions' notices, as the saved notice's `detectedAt` does
   * (CAN-8555).
   */
  detectedAt?: number;
}

/** Narrow an emitted session-event payload to a usage-limit reached event. */
export function isAiCreditsUsageLimitEventData(
  value: unknown,
): value is AiCreditsUsageLimitEventData {
  return (
    isAiCreditsRoutingStatusRecord(value) &&
    value.type === AI_CREDITS_USAGE_LIMIT_EVENT_TYPE &&
    (value.provider === 'claude' || value.provider === 'codex')
  );
}

/**
 * Raw session-event `data.type` emitted when an AI Credits-routed turn reaches
 * the hosted gateway without a spendable billing source. This is distinct from
 * the pre-flight no-billing-source error, which also writes a transcript error.
 */
export const AI_CREDITS_NO_BILLING_SOURCE_EVENT_TYPE =
  'canopy_ai_credits_no_billing_source';

/** Payload shape for {@link AI_CREDITS_NO_BILLING_SOURCE_EVENT_TYPE}. */
export interface AiCreditsNoBillingSourceEventData {
  type: typeof AI_CREDITS_NO_BILLING_SOURCE_EVENT_TYPE;
  provider: AgentProviderType;
}

/** Narrow an emitted session event to a runtime no-billing-source signal. */
export function isAiCreditsNoBillingSourceEventData(
  value: unknown,
): value is AiCreditsNoBillingSourceEventData {
  return (
    isAiCreditsRoutingStatusRecord(value) &&
    value.type === AI_CREDITS_NO_BILLING_SOURCE_EVENT_TYPE &&
    (value.provider === 'claude' || value.provider === 'codex')
  );
}

/**
 * Raw session-event `data.type` the main process emits to drive the chat
 * transient-retry banner. When a chat turn fails with a transient provider
 * error (overload, provider 5xx, connection drop — classified as
 * `provider_temporarily_unavailable`), the main-process chat retry service
 * schedules automatic retries with backoff and pushes this state to the
 * renderer over the existing `IPC_CHANNELS.chatEvent` pipeline (no new
 * main→renderer channel). A single target-keyed renderer store drives the
 * banner from these events. `maxAttempts` mirrors
 * `CHAT_TRANSIENT_RETRY_MAX_ATTEMPTS` from `agent-failures/backoff`.
 */
export const TRANSIENT_RETRY_STATE_EVENT_TYPE = 'canopy_transient_retry_state';

/** Payload shape for {@link TRANSIENT_RETRY_STATE_EVENT_TYPE} events. */
export interface TransientRetryStateEventData {
  type: typeof TRANSIENT_RETRY_STATE_EVENT_TYPE;
  /** Native harness whose transient failure is being retried. */
  provider: AgentProviderType;
  /** Whether a retry cycle is live; drives banner show/hide. */
  active: boolean;
  /** 1-based current attempt. */
  attempt: number;
  /** Total attempts before giving up; equals `CHAT_TRANSIENT_RETRY_MAX_ATTEMPTS`. */
  maxAttempts: number;
  /** Epoch ms of the next scheduled retry, or `null` when exhausted. */
  nextRetryAt: number | null;
  /** True once all attempts are used. */
  exhausted: boolean;
}

/** One live retry cycle returned when a renderer hydrates after loading. */
export interface TransientRetryStateSnapshotEntry extends UsageLimitedChatTarget {
  data: TransientRetryStateEventData;
}

/** Narrow an emitted session-event payload to a transient-retry state event. */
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

/** Identifies a single chat within the usage-limited chats registry. */

/**
 * Raw session-event `data.type` the main process emits while it is behind a
 * Codex provider: the age of the oldest provider frame main has received but
 * not yet ingested. Sent by the Codex session over the existing
 * `IPC_CHANNELS.chatEvent` pipeline, outside the admission and commit path,
 * so it reaches the renderer while a durable transcript write is held. Not
 * persisted and not part of canonical chat state.
 */
export const INGESTION_LAG_EVENT_TYPE = 'canopy_ingestion_lag';

/** One current sample of a chat's ingestion lag. */
export interface ChatIngestionLag {
  /** Age of the oldest frame main has not yet ingested, at `sampledAtMs`. */
  lagMs: number;
  /** `provider`: the frame's own timestamp; `receipt`: main's receipt time. */
  source: 'provider' | 'receipt';
  /** Main's clock when the sample was taken (epoch ms). */
  sampledAtMs: number;
  /** The lane's catch-up episode is active (lag above its threshold). */
  catchingUp: boolean;
}

/** Payload shape for {@link INGESTION_LAG_EVENT_TYPE} events. */
export interface ChatIngestionLagEventData {
  type: typeof INGESTION_LAG_EVENT_TYPE;
  /** `null` clears the chat's lag. */
  lag: ChatIngestionLag | null;
}

/** Narrow an emitted session-event payload to an ingestion-lag event. */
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

/**
 * Raw session-event `data.type` a provider session emits when the provider
 * predicts the person's next message after a completed turn (the
 * `prompt-suggestions` Labs experiment). Sent over the existing
 * `IPC_CHANNELS.chatEvent` pipeline, outside the admission and commit path,
 * like {@link INGESTION_LAG_EVENT_TYPE}. Not persisted and not part of
 * canonical chat state.
 */
export const PROMPT_SUGGESTION_EVENT_TYPE = 'canopy_prompt_suggestion';

/** Payload shape for {@link PROMPT_SUGGESTION_EVENT_TYPE} events. */
export interface PromptSuggestionEventData {
  type: typeof PROMPT_SUGGESTION_EVENT_TYPE;
  /** The predicted next message, trimmed and non-empty. */
  text: string;
  /** The user message that started the turn the suggestion follows. */
  turnUserMessageId: string;
}

/** Narrow an emitted session-event payload to a prompt-suggestion event. */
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

/** A registry entry recorded when a chat hits a provider usage limit. */
export interface UsageLimitedChatEntry extends UsageLimitedChatTarget {
  usageResumeAccountEmail?: string;
  /** Exact owning turn captured by the trusted detector, absent on legacy entries. */
  interruptedUserMessageId?: string;
  /** Present only for proxy quota recovery; never resumed by native account changes. */
  accountProxyConnectionId?: string;
  /** A dismissed automatic attempt stays stopped until a new interruption. */
  accountProxyAutoResumeSuppressed?: boolean;
  provider: AgentProviderType;
  detectedAt: number;
  resetsAt?: number;
  /** Why changing the native provider account may make this chat resumable. */
  resumeReason?: AccountChangeResumeReason;
  authenticationAttemptId?: string;
  /** Display snapshots captured at record time; refreshed opportunistically. */
  workspaceName: string;
  chatTitle: string;
  /**
   * Workspace kind captured at record time. Drives the resume modal's
   * cowork-flat vs. worktree-nested rendering as a fallback when the live
   * index lookup misses. Absent for legacy entries recorded before this field.
   */
  workspaceType?: WorkspaceType;
}

export interface UsageLimitResumeInterruption {
  provider: 'claude' | 'codex';
  accountEmail: string;
  detectedAt: number;
  userMessageId: string;
}

/** Persisted file backing the usage-limited chats registry. */
export interface UsageLimitedChatsFile {
  version: 1;
  entries: UsageLimitedChatEntry[];
}

/** Workspace grouping of usage-limited idle chats for the resume modal. */
export interface UsageLimitedChatGroup {
  workspaceId: string;
  workspaceName: string;
  workspaceType: 'single-repo' | 'multi-repo' | 'cowork';
  /** Sidebar color (hex) for the workspace badge; absent if not resolvable. */
  workspaceColor?: string;
  chats: (UsageLimitedChatItem & {
    usageResumeInterruption?: UsageLimitResumeInterruption;
  })[];
}

/** Request body for `IPC_CHANNELS.listUsageLimitedIdleChats`. */
export type ListUsageLimitedIdleChatsRequest = {
  provider: AgentProviderType;
  includeUsageResumeInterruption?: boolean;
} & (
  | {
      target?: undefined;
      /**
       * Read each listed chat's full transcript to fill `resumePromptKind`
       * and `lastStep`. Only the resume dialog asks; counts and dispatch stay
       * metadata-only.
       */
      includeResumePreview?: boolean;
    }
  | {
      /**
       * Read only this chat's own record, for the usage-limit notice shown in
       * it (CAN-8413). Unlike the listing, it includes Orchestrator and Bot
       * chats. An older host ignores it and lists every chat, which the
       * caller filters. It reads no transcript, so it can't be combined with
       * `includeResumePreview`.
       */
      target: UsageLimitedChatTarget;
      includeResumePreview?: never;
    }
);
/** Response body for `IPC_CHANNELS.listUsageLimitedIdleChats`. */
export type ListUsageLimitedIdleChatsResponse = UsageLimitedChatGroup[];

/** Request body for `IPC_CHANNELS.resumeUsageLimitedChats`. */
export interface ResumeUsageLimitedChatsRequest {
  targets: UsageLimitedChatTarget[];
  requireClearUsageFor?: UsageLimitResumeInterruption;
}
/** Response body for `IPC_CHANNELS.resumeUsageLimitedChats`. */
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
  /** Review application-stop checkpoints across all providers and shell pipelines. */
  resumeReason?: 'app_shutdown';
  /** See `ListUsageLimitedIdleChatsRequest.includeResumePreview`. */
  includeResumePreview?: boolean;
}

export type ListUsageLimitedIdleSessionsResponse = UsageLimitedSessionGroup[];

export interface ResumeUsageLimitedSessionsRequest {
  authenticationAttemptId?: string;
  targets: UsageLimitedSessionTarget[];
}

export type ResumeQueueControl = 'pause' | 'resume' | 'stop' | 'dismiss';

export interface ResumeQueueItem {
  /** Automatic quota recovery must continue through this proxy connection. */
  accountProxyConnectionId?: string;
  accountProxyDetectedAt?: number;
  target: UsageLimitedSessionTarget;
  /** Providers of the selected interrupted sessions/steps; absent in legacy queues. */
  providers?: AgentProviderType[];
  title: string;
  workspaceName: string;
  /** Identity of the interruption, so a later interruption can be enrolled again. */
  interruptionId: string;
}
export interface ResumeQueueEntry extends ResumeQueueItem {
  /** Also the stable chat user-message id for this resume attempt. */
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

/**
 * Raw session-event `data.type` emitted when an agent enables or disables
 * automatic archiving for the current chat. The renderer updates the chat
 * tab's existing `autoArchive` marker; the normal turn-completion path performs
 * the archive only while that marker is enabled.
 */
export const SET_AUTO_ARCHIVE_REQUESTED_EVENT_TYPE =
  'canopy_set_auto_archive_requested';

/** Payload shape for {@link SET_AUTO_ARCHIVE_REQUESTED_EVENT_TYPE} events. */
export interface SetAutoArchiveRequestedEventData {
  type: typeof SET_AUTO_ARCHIVE_REQUESTED_EVENT_TYPE;
  enabled: boolean;
}

/** Narrow an emitted session-event payload to an auto-archive state change. */
export function isSetAutoArchiveRequestedEventData(
  value: unknown,
): value is SetAutoArchiveRequestedEventData {
  return (
    isRecord(value) &&
    value.type === SET_AUTO_ARCHIVE_REQUESTED_EVENT_TYPE &&
    typeof value.enabled === 'boolean'
  );
}

/**
 * Persisted left-nav customization, re-exported from `@canopy/protocol/sidebar`
 * where the shared nav model lives so the desktop sidebar and the web portal
 * sidebar render from one source (`apps/web` may not import desktop-shared).
 */
import type { SidebarNavLayout } from '@canopy/protocol/sidebar';
import type {
  WorkspaceContext,
  WorkspaceContextState,
} from '@canopy/protocol/workspace-context';

export type { SidebarNavLayout };

export interface SetApprovalDefaultPreferenceRequest {
  /**
   * The surface the request came from. Kept for the tunneled channel's shape;
   * the mode is written to every surface (one default permission mode).
   */
  surface: keyof ApprovalDefaults;
  mode: ApprovalMode;
}

export interface SetPipelineDisabledPreferenceRequest {
  id: string;
  disabled: boolean;
}

/** Usage-data saves carry only the switches the member explicitly changed. */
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
  /** Settle discovery before resolving the first turn on this desktop. */
  awaitAntigravityDefault?: 'chat' | 'worktree';
}

export interface PreferencesLoadResult extends PreferencesData {
  __dataDir?: ResolvedCanopyDataDir;
  __error?: PreferencesLoadErrorDetails;
  /**
   * A failed recovery is latched, so these values are defaults or a
   * last-good copy, not proven to be the person's saved choices. Holds until
   * restart, after `__error` is acknowledged too.
   */
  __preferencesUnconfirmed?: boolean;
  /**
   * Main's current read of the one-window switch (CAN-7755), the value its
   * `isOneWindowEnabled()` returns. Windows read this rather than resolving
   * `oneWindowEnabled` themselves, so they never show a value main hasn't
   * applied (a save whose commit didn't complete, a latched recovery).
   */
  __oneWindowEnabled?: boolean;
  /**
   * The saved model choices main replaces in the runtime view (CAN-8110),
   * from the same projection. Absent from a host that does not list them.
   */
  __modelFallbacks?: readonly ModelPreferenceFallback[];
  __managedDelegationRevocationIncomplete?: boolean;
  /** This launch loads its windows over the renderer scheme. */
  __rendererCodeCacheSchemeActive?: boolean;
  /**
   * This launch could not load over the renderer scheme, went back to
   * `file://` and turned `rendererCodeCacheSchemeEnabled` off.
   */
  __rendererCodeCacheSchemeFellBack?: boolean;
  /**
   * This launch could not copy storage back to `file://` after the setting
   * was turned off, so it stayed on the renderer scheme and turned
   * `rendererCodeCacheSchemeEnabled` back on.
   */
  __rendererCodeCacheSchemeSwitchBackFailed?: boolean;
}

export interface PreferencesSaveResult extends PreferencesData {
  __managedDelegationRevocationIncomplete?: boolean;
  /**
   * Only the client-local keys are saved values: the save was answered
   * before main had read the domain preferences, so every other key is a
   * default standing in for them (CAN-7991). Never apply or emit them.
   */
  __preferencesUnconfirmed?: boolean;
}

export interface RepoSelection {
  name: string;
  path: string;
}

/**
 * Request payload for the shared `repoBrowse` IPC channel. `allowNonGit`
 * must be explicitly opted into by cowork-capable callers (e.g. the
 * add-workspace flow) that can turn a non-git folder into an external
 * cowork workspace. Callers that require an existing git repository (e.g.
 * adding a repo to a multi-repo workspace) must omit it so browsing a
 * non-git folder still fails fast instead of only failing later at
 * confirm time.
 */
export interface RepoBrowseRequest {
  allowNonGit?: boolean;
}

export interface DiffStats {
  insertions: number;
  deletions: number;
}

export interface DiffStatsRequest {
  projectId: string;
  worktreeId: string;
}

export type WorktreeStatsRequestSource =
  | 'renderer-global-poll'
  | 'renderer-targeted'
  | 'portal-snapshot'
  | 'desktop-session-snapshot'
  | 'runtime-status'
  | 'cli'
  | 'user-explicit';

/**
 * Logical origin of a Git launch, carried to the child as
 * `CANOPY_GIT_REQUEST_SOURCE` for diagnostic attribution only.
 */
export type GitRequestSource =
  | WorktreeStatsRequestSource
  | 'branch-watcher'
  /** The Activity panel's changed-files read for one worktree. */
  | 'activity-changed-files'
  /** Background revalidation of a repository's remote default branch. */
  | 'default-branch-revalidation'
  /** Working-tree snapshots at chat-turn start and end. */
  | 'turn-diff-capture'
  /** The repository health check that precedes worktree stats. */
  | 'worktree-health';

export interface DiffStatsBatchRequest {
  worktrees: Array<{
    projectId: string;
    worktreeId: string;
    /**
     * Sidebar background rows only need the insertion/deletion badge. Full is
     * the compatibility default for callers that consume branch and health.
     */
    mode?: 'full' | 'diff_only';
  }>;
  /**
   * Keep the request local-only: skip `git fetch origin` and remote discovery
   * commands such as `git ls-remote`. Used by immediate post-action and
   * structural refreshes that only need up-to-date local state; periodic or
   * explicit remote refreshes reconcile remote/behind status separately.
   */
  skipFetch?: boolean;
  /** Logical owner used for Git attribution and future admission priority. */
  source?: WorktreeStatsRequestSource;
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
  /** Whether the base branch exists locally. */
  baseBranchExistsLocally?: boolean;
  /** Whether the base branch exists on the remote. */
  baseBranchExistsInRemote?: boolean;
  /**
   * Whether the repo has an `origin` remote configured. When false, the repo
   * is considered local-only and is excluded from PR/push/pull flows in favor
   * of the local-only merge flow.
   */
  hasOriginRemote?: boolean;
}

export interface DiffStatsBatchResponseItem {
  projectId: string;
  worktreeId: string;
  insertions: number;
  deletions: number;
  /** Mirrors the lightweight request so consumers preserve cached metadata. */
  mode?: 'full' | 'diff_only';
  hasCommitsAhead?: boolean;
  branchName?: string;
  baseBranch?: string | null;
  /**
   * The repo's default branch (e.g. "main"). Used by the sidebar to exclude
   * the default branch from branch-grouping consideration even when it is
   * itself open in a worktree. Resolved for single-repo worktrees; may be
   * absent for multi-repo worktrees, where grouping falls back to pure
   * branch-name matching.
   */
  defaultBranch?: string | null;
  repoBranches?: RepoBranchInfo[];
  hasUncommittedChanges?: boolean;
  hasRemoteTrackingBranch?: boolean;
  hasUnpushedCommits?: boolean;
  hasUnpulledCommits?: boolean;
  hasBranchBeenPushed?: boolean;
  canopyJsonHash?: string;
  /** Whether the base branch exists locally. */
  baseBranchExistsLocally?: boolean;
  /** Whether the base branch exists on the remote. */
  baseBranchExistsInRemote?: boolean;
  /**
   * Whether the repo has an `origin` remote configured. When false, the repo
   * is considered local-only and is excluded from PR/push/pull flows in favor
   * of the local-only merge flow.
   */
  hasOriginRemote?: boolean;
  /**
   * Present when the worktree could not be read as a valid Git worktree.
   * Broken items return `insertions: 0` and `deletions: 0` alongside this marker.
   */
  healthIssue?: WorktreeHealthIssue;
}

export interface BranchEntry {
  /** Short name without prefix — e.g. "feature/foo", never "origin/feature/foo" */
  name: string;
  /** True when the branch exists only on the remote, false otherwise. */
  isRemote: boolean;
  isCurrent: boolean;
  isUsedByWorktree: boolean;
  hasLocalRef: boolean;
  hasRemoteRef: boolean;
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
  /** False when the workspace has no canonical repo to enumerate (non-source multi-repo, cowork). */
  supported: boolean;
  branches: BranchEntry[];
  defaultBranch: string | null;
  /** State of this source only, never of all child repositories. Absent is unknown. */
  headUnborn?: boolean;
}

export type HomeDiscoveryTarget =
  | { kind: 'worktree'; worktreeId: string; repoId?: string }
  | { kind: 'cowork' }
  | {
      kind: 'baseline';
      /**
       * Multi-repo working-directory scope. `undefined` (or
       * `WORKSPACE_ROOT_REPO_ID`) targets the workspace root: discovery runs
       * in the source repo's shadow and the file index spans the root shadow
       * plus every child repo's shadow. A child repo id scopes discovery and
       * the file index to that repo's own default-branch shadow.
       */
      repoId?: string;
    };

export interface HomeDiscoverEnvironmentRequest {
  workspaceId: string;
  target: HomeDiscoveryTarget;
  providerType?: 'claude' | 'codex';
  pluginSelections?: ChatTabPluginSelections;
  /**
   * When true, bypass the 5-minute discovery cache: run a fresh provider
   * discovery and replace the cache entry with the result. Used by the
   * commands popup's explicit "Refresh" affordance so it is not a no-op while
   * a recent cache entry is still warm.
   */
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
  /**
   * When true, bypass the baseline target's shadow-keyed cache and rebuild
   * the index fresh. Mirrors {@link HomeDiscoverEnvironmentRequest.force}.
   * No effect on `worktree`/`cowork` targets, which are never cached.
   */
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
  /** Only an explicit catalogue selection; typed/tracked Git bases omit it. */
  baseBranchSource?: 'catalog';
  repoId?: string;
}

export interface CreateBranchResponse {
  success: boolean;
  branchName: string;
  /** On a failed create, whether Git observed the attempted local branch. */
  branchExists?: boolean;
  failureMessage?: string;
  warning?: {
    code: 'checkout-command-failed';
    upstream: 'configured' | 'partial' | 'unset';
  };
}

// ---------------------------------------------------------------------------
// File indexing & file tree (split-explorer transport)
// ---------------------------------------------------------------------------

export type {
  PlanDetectionRule,
  PlanDetectionRuleKind,
  WorkspacePlanDetectionConfig,
} from '@canopy/protocol/plan-detection';

/**
 * Shareable tier (source-controlled). Attached to {@link CanopyJsonFile} as
 * `planDetection`.
 */
export interface CanopyJsonPlanDetection {
  rules?: PlanDetectionRule[];
}

/**
 * A single file entry surfaced through the search-oriented index. The
 * `isIgnored` flag is metadata only — the renderer must not filter on it; it
 * exists so dimmed-styling can be applied to git-ignored matches.
 */
export interface FileIndexEntry {
  relativePath: string;
  filename: string;
  absolutePath: string;
  isIgnored: boolean;
}

export interface RepoFileIndex {
  repoId: string;
  repoName: string;
  absolutePath: string;
  rootKind: 'git-repo' | 'workspace-root' | 'attachments' | 'standalone';
  files: FileIndexEntry[];
  /** True when a bounded consumer stopped the filesystem walk early. */
  truncated?: boolean;
}

export interface FileIndexRequest {
  projectId: string;
  worktreeId: string;
  /**
   * The consumer requesting the full-worktree walk. Mention search keeps the
   * user's indexing exclusions; explorer search includes those visible paths
   * and excludes only paths the explorer itself hides (such as `.git`).
   */
  purpose?: 'mentions' | 'file-explorer';
}

export interface FileIndexResponse {
  repos: RepoFileIndex[];
}

/**
 * One root surfaced by the lazy filesystem-backed file tree. Each root maps
 * to a tracked repo, an attachments folder, the workspace root itself, or a
 * standalone-chat root.
 */
export interface FileTreeRoot {
  repoId: string;
  repoName: string;
  absolutePath: string;
  rootKind: RepoFileIndex['rootKind'];
}

export interface FileTreeEntry {
  name: string;
  relativePath: string;
  absolutePath: string;
  kind: 'file' | 'directory';
  isIgnored: boolean;
  isIndexExcluded: boolean;
  isSymlink: boolean;
  hasChildren: boolean;
}

export interface FileTreeRootsRequest {
  projectId: string;
  worktreeId: string;
}

export interface FileTreeRootsResponse {
  roots: FileTreeRoot[];
  /** Absence means image saves are unavailable. Negotiate before issuing a write. */
  imageSaveSupport?: FileImageSaveSupport;
}

export interface FileTreeDirectoryRequest {
  projectId: string;
  worktreeId: string;
  repoId: string;
  /** Empty string means the root of the repo/attachments/workspace. */
  relativeDir: string;
}

export interface FileTreeDirectoryResponse {
  entries: FileTreeEntry[];
  /** Git's ignore check failed, so `isIgnored` uses the default list. */
  ignoreStateUnknown?: boolean;
}

export interface FileTreeItemReference {
  repoId: string;
  /** Empty only when identifying a root as the destination of a create/paste. */
  relativePath: string;
}

export type FileTreeMutationRequest =
  | (FileTreeRootsRequest & {
      operation: 'create-file' | 'create-directory';
      target: FileTreeItemReference;
    })
  | (FileTreeRootsRequest & {
      operation: 'move' | 'copy';
      source: FileTreeItemReference;
      target: FileTreeItemReference;
      /** Explorer paste uses VS Code-style incremental copy names. */
      conflict?: 'error' | 'increment';
    })
  | (FileTreeRootsRequest & {
      operation: 'delete';
      target: FileTreeItemReference;
      /** Uses the OS trash/recycle bin when true; defaults to permanent removal. */
      useTrash?: boolean;
    });

export interface FileTreeMutationResponse {
  operation: FileTreeMutationRequest['operation'];
  source?: FileTreeItemReference;
  target?: FileTreeItemReference;
}

export interface FileTreeChangeEvent extends FileTreeRootsRequest {
  /** Coalesced native filesystem notifications received for this scope. */
  changeCount: number;
}

export interface FileReferenceResolveRequest {
  projectId: string;
  worktreeId: string;
  /**
   * Absolute path of the document the link is being resolved relative to.
   * Used to disambiguate workspace-root-relative links inside multi-repo
   * workspaces.
   */
  baseFilePath: string;
  /** Raw href as written in markdown. May be relative, repo-prefixed, or absolute. */
  href: string;
  /**
   * `transcript` (CAN-5038) resolves `href` as agent transcript link text to
   * one file across the roots and ignores `baseFilePath`; its answer carries
   * `canonical`. Omitted, the link resolves as markdown. A host that
   * predates the field resolves it as markdown and returns no `canonical`.
   */
  mode?: 'markdown' | 'transcript';
}

/** The `worker.filesystem.link.resolve` result behind a transcript answer. */
export interface FileReferenceCanonicalLink {
  fileRootId: string;
  /** Root-relative with `/` separators; empty only for a root directory. */
  relativePath: string;
  name: string;
  kind: 'file' | 'directory';
}

export type FileReferenceResolveResponse = {
  absolutePath: string;
  filename: string;
  kind: 'file' | 'directory';
  /** Present only for `mode: 'transcript'` (CAN-5038). */
  canonical?: FileReferenceCanonicalLink;
} | null;

/** `id` is the new worktree's ID (its UUID); `displayName` is its name. */
export interface CreateWorktreeResponse {
  id: string;
  displayName: string;
  branchName: string;
  /**
   * Canonical WorktreeData.createdAt persisted during Phase A. Deferred Phase B
   * uses this as its freshness token, so renderer persistence must preserve
   * this exact value.
   */
  createdAt: string;
  trackedBaseBranch?: string | null;
  effectiveScripts?: ScriptOverrides;
  effectiveHooks?: HookOverrides;
  /**
   * Set to `'git-pending'` when Phase A persisted the worktree and Phase B
   * (git operations) is running in the background. Renderer should mark the
   * worktree as "setting up" and queue dependent work until a
   * `worktree:git-ready` event arrives. Absent = ready.
   */
  setupPhase?: 'git-pending' | 'git-ready';
}

export interface ArchiveWorktreeResponse {
  success: boolean;
  warnings: string[];
  removedTemporaryWorkspaceId?: string;
  removedTemporaryWorkspaceName?: string;
  /** Only with `typedRefusal`: why nothing was removed (CAN-5334). */
  refusal?: WorktreeArchiveTypedRefusal;
  /**
   * With the data cleanup warning: the failure's allowlisted errno, or
   * `other`. Never its message or path (CAN-7117).
   */
  cleanupErrorCode?: string;
}

/** `worktree:discard-describe`: read-only. */
export interface WorktreeDiscardDescribeRequest {
  recovery?: WorktreeRecoveryRequest;
  projectId: string;
  worktreeId: string;
  /** CAN-5338: also describe a retained archive of this id. */
  retainedArchives?: boolean;
}

/** `worktree:discard`: user-only and permanent; binds to a description. */
export interface WorktreeDiscardRequest {
  projectId: string;
  worktreeId: string;
  confirmation: string;
  /** CAN-5338: the confirmed description lists a retained archive. */
  retainedArchives?: boolean;
}

export interface CreateWorktreeRequest extends SidebarItemGroupCreationOptions {
  projectId: string;
  repoPath: string;
  existingWorktreeIds: string[];
  /**
   * A client-claimed worktree id: a UUID no worktree holds becomes the new
   * worktree's id, so a pending row keeps it. A generator-shaped name is
   * taken as `worktreeName`. Otherwise the host picks; the response id is
   * authoritative. A malformed id is rejected.
   */
  worktreeId?: string;
  /**
   * A client-claimed checkout name, the new worktree's `displayName`,
   * honored when free and generator-shaped for this host's mode; otherwise
   * the host names the worktree. A malformed name is rejected.
   */
  worktreeName?: string;
  /** Use this worktree as the base. Mutually exclusive with baseBranch and existingBranch. */
  baseWorktreeId?: string;
  /**
   * Create a new branch from this base, or track this base while checking out
   * existingBranch. Mutually exclusive with baseWorktreeId.
   */
  baseBranch?: string;
  /**
   * Check out an existing branch. Mutually exclusive with baseWorktreeId;
   * when baseBranch is also supplied, checkout intent wins and baseBranch is
   * persisted as the tracked comparison base.
   */
  existingBranch?: string;
  /**
   * Check out this branch when it exists locally or on origin; otherwise
   * create it. Resolution happens inside backend worktree creation.
   */
  suggestedBranch?: string;
  /**
   * Create the new worktree's branch with this exact name instead of an
   * auto-generated one.
   * Mutually exclusive with existingBranch and suggestedBranch.
   */
  branchName?: string;
}

export interface ArchiveWorktreeRequest {
  /**
   * The repository the worktree belongs to, compared with the worktree's own
   * when sent. Hosted controllers omit it: their DTOs carry no host paths
   * (CAN-7446).
   */
  repoPath?: string;
  projectId: string;
  worktreeId: string;
  expectedCreatedAt?: string;
  /** Branch identity displayed when the destructive archive was confirmed. */
  expectedBranchName?: string;
  /**
   * Per-action local branch choice. True confirms deletion even when the
   * branch is not fully merged. When omitted, the saved archive preference
   * remains the merged-only fallback for non-interactive callers.
   */
  deleteBranch?: boolean;
  /** Commit the retained archive with retention locking already enabled. */
  lockAfterArchive?: boolean;
  /**
   * Delete without retention only when main confirms the worktree path is
   * missing. A present path keeps the normal retention window.
   */
  deleteWithoutRetentionIfMissing?: boolean;
  /** Remaining worktree ids in the order to persist after this archive. */
  remainingWorktreeOrder?: string[];
  /** Persisted survivor order observed before asynchronous archive cleanup. */
  expectedRemainingWorktreeOrder?: string[];
  /** Resolve an ordinary refusal with its discard description (CAN-5334). */
  typedRefusal?: boolean;
}

/** Read-only source admission before a removal's renderer effects (CAN-5333). */
export interface CheckWorktreeRemovalAdmissionRequest {
  workspaceId: string;
  worktreeIds: string[];
  /** Decides the kind only when the project config can't be read. */
  expectedKind?: 'single-repo' | 'multi-repo';
}

/**
 * `refused` names the first refused worktree. `unchecked`: a remote-control
 * host on an older release has no such check; its archive still admits.
 */
export type CheckWorktreeRemovalAdmissionResponse =
  | { status: 'admitted' }
  | {
      status: 'refused';
      worktreeId: string;
      reason: 'source-unavailable';
      message: string;
    }
  | { status: 'unchecked' };

export interface RenameBranchRequest {
  projectId: string;
  worktreeId: string;
  newBranchName: string;
  /** For multi-repo: rename only this specific repo's branch. */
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

export interface WorktreeDiscoveryRequest {
  projectId: string;
  worktreeId: string;
  chatId?: string;
  pluginSelections?: ChatTabPluginSelections;
  providerType?: AgentProviderType;
  /**
   * For multi-repo workspaces: scope discovery to a specific child repo's
   * checkout. `WORKSPACE_ROOT_REPO_ID` and `undefined` resolve to the
   * workspace worktree root. Project-level slash commands and skills are
   * resolved from the chosen working directory.
   */
  selectedRepoId?: string;
}

export interface WorktreeDiscoveryEvent {
  projectId: string;
  worktreeId: string;
  chatId?: string;
  discovery: WorktreeDiscovery | null;
}

/**
 * Broadcast on `IPC_CHANNELS.worktreeGitReady` when Phase B git operations
 * finish successfully for a worktree that was returned with
 * `setupPhase: 'git-pending'`.
 *
 * `worktreeId` is stable across Phase A and Phase B (assigned during
 * `reserveAndPersistWorktree`). `branchName` is the canonicalized name
 * post-git, which may differ from the Phase A return if git renamed it.
 * `worktreeEffective` carries the script/hook snapshot resolved from the
 * created worktree, so activity panels can update before a later settings
 * reload.
 */
export interface WorktreeGitReadyEvent {
  projectId: string;
  worktreeId: string;
  branchName: string;
  worktreeEffective?: WorktreeEffectiveOverrides;
}

/**
 * Broadcast on `IPC_CHANNELS.worktreeGitFailed` when Phase B git operations
 * fail for a worktree that was returned with `setupPhase: 'git-pending'`.
 *
 * `error` is a plain pre-stringified message — Error objects are not
 * serializable across IPC, so the backend stringifies before broadcasting.
 * `healthIssue` is included when the failed reservation remains visible as a
 * broken worktree.
 */
/** Privacy-safe cause evidence for deferred setup's storage failure. */
export type WorktreeSetupStorageFailure =
  | 'overloaded'
  | 'authority-unreachable'
  | 'unreadable';

export interface WorktreeGitFailedEvent {
  projectId: string;
  worktreeId: string;
  error: string;
  /** Main's wire-safe record of this failure; the renderer links to it instead of recording again. */
  recordedError?: AppError;
  healthIssue?: WorktreeHealthIssue;
  /** Storage takes precedence. source-no-commits describes this source branch only. */
  failureReason?: 'storage-unavailable' | 'source-no-commits';
  /** Absent on older hosts or when storage failed only while recording another failure. */
  storageFailure?: WorktreeSetupStorageFailure;
  /** Failed child source, or absent for the workspace's source root. */
  sourceRepoId?: string;
}

/**
 * Broadcast on `IPC_CHANNELS.worktreeNeedsRepair` when deferred Phase B git
 * operations for a source-backed multi-repo worktree create the workspace-root
 * checkout but find blocking repair issues (and repair was not pre-authorized).
 *
 * This is the deferred-creation counterpart of the synchronous
 * `CreateWorkspaceWorktreeResponse.needsRepair` branch: because the reservation
 * is returned as `setupPhase: 'git-pending'` before the root worktree is even
 * added, the repair decision can no longer ride the create response, so it is
 * surfaced here instead. Phase B rolls back the persisted reservation (leaving
 * the created root checkout on disk for the repair flow to reuse) before
 * emitting this event; the renderer must remove the now-orphaned worktree row,
 * clear any selection/chat that pointed at it, and open the repair modal with
 * this payload (the same fields `pendingWorkspaceRepair` needs).
 */
export interface WorktreeNeedsRepairEvent {
  projectId: string;
  worktreeId: string;
  branchName: string;
  repairIssues: WorkspaceWorktreeRepairIssue[];
  /** Original existing local/remote branch target, when repair follows one. */
  existingBranch?: string;
  trackedRepoBaseBranches?: Record<string, string>;
}

/**
 * Broadcast when the checked-out Git branch for a worktree repo changes
 * outside Canopy's normal branch-management UI, for example via a terminal
 * `git branch -m` or `git checkout`.
 */
export interface WorktreeBranchChangedEvent {
  projectId: string;
  worktreeId: string;
  branchName: string;
  repoId?: string;
}

export type WorktreesFileChangedEvent =
  | { workspaceId: string }
  | { scope: 'all' };

/**
 * Broadcast on `IPC_CHANNELS.workspaceWorktreesUpdated` when a main-initiated
 * flow mutates persisted sidebar state outside the normal renderer-driven
 * create/rename path — the PR Split engine (which creates child worktrees,
 * sets their branch grouping, and retargets the original worktree entirely
 * main-side) and the portal adapters (browser-initiated worktree
 * create/archive/update/reorder plus workspace-level
 * create/delete/update/reorder/section-order mutations, CAN-1304). The
 * renderer never initiated those writes, so there is no IPC response to fold
 * into the sidebar; this event tells the store to trigger a silent, debounced
 * full projects reload (all workspaces, not just this one) so new rows,
 * grouping, retargeted branch labels — and workspaces the renderer has never
 * seen (or that no longer exist) — appear live. Callers that update one
 * existing row can include `worktree` so the renderer merges it immediately
 * without waiting for the debounced reload. Callers that change the row set or
 * order can include the authoritative `worktrees` list so the renderer
 * replaces (adds/removes/reorders) its stale snapshot immediately. A burst of
 * workspace-id-only events (e.g. a multi-child split) collapses into a single
 * trailing reload. `workspaceId` is also used to locate an included worktree
 * row.
 */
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

/**
 * Result of probing a clone destination before cloning, so the UI can detect
 * filesystem clashes and offer to reuse an existing repo when the remote URL
 * matches.
 */
export interface ProbeCloneDestinationResponse {
  /**
   * The repo name inferred from the remote URL — i.e. what would be used as
   * the destination directory name.
   */
  repoName: string;
  /**
   * Whether a path already exists at `<destinationDir>/<repoName>`.
   */
  candidateExists: boolean;
  /**
   * When `candidateExists` is true and the existing directory is a git repo
   * with a remote URL that matches `remoteUrl`, this is the path of that
   * existing repo. The UI should offer the user a choice between reusing this
   * path and cloning a fresh (de-duped) copy.
   */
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
}

export interface BrowseDirResponse {
  canceled: boolean;
  directoryPath: string | null;
}

/**
 * Return the user-selectable thinking levels for a given provider. Codex does
 * not surface a distinct `max` tier, so it is omitted. Claude and Ollama share
 * the full list.
 */
export function getThinkingUiOptionsForProvider(
  provider: AgentProviderType,
  model?: string,
): { value: ThinkingUiLevel; label: string }[] {
  // No unconditional `off` retention: support is exact per-model data, so a
  // model whose declared set omits `off` (or declares the empty
  // "thinking unsupported" set) offers no `off` option — preserving the
  // tri-state contract at the desktop UI boundary.
  return THINKING_UI_OPTIONS.filter((option) =>
    modelSupportsThinkingLevel(model, option.value, provider),
  );
}

/**
 * Normalize the thinking level shown in provider-specific selects. Levels a
 * model does not support display as the nearest supported lower tier (e.g.
 * default Codex `max` displays as `xhigh`, Claude Haiku `ultra` displays as `max`)
 * while preserving the canonical stored value until the user chooses a new
 * level. When `model` is omitted the provider-default support set applies,
 * matching the historical Codex `max → xhigh` display clamp.
 */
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

/**
 * Clamp a thinking level to a valid value for the given provider.
 *
 * `auto` is no longer a valid input — unknown values are routed through
 * {@link normalizePersistedThinkingLevel} (which migrates `auto` to `high`).
 * `max` is preserved for both providers; provider-wire support for Codex is
 * handled by the model-aware backend mapping, not here. The `provider`
 * parameter is retained on the public API so call sites that compute the
 * provider can keep passing it — the unified canonical level set means the
 * mapping is currently identity, but keeping the seam avoids churn at every
 * call site if a future divergence reappears.
 */
export function normalizeThinkingForProvider(
  level: ThinkingLevel,
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  _provider: AgentProviderType,
): ThinkingLevel {
  if (!isThinkingLevel(level)) {
    return normalizePersistedThinkingLevel(level, 'medium');
  }
  return level;
}

/**
 * Build the flag-settings payload used by the live-session toggle (backend
 * IPC `thinking:level-toggle` path). Mirrors the canonical level directly
 * onto persisted settings without translating to an SDK payload. `ultra`
 * maps to the SDK's `ultracode` session setting (xhigh effort plus workflow
 * orchestration); every other level explicitly clears `ultracode` so a live
 * toggle away from Ultra downgrades the session.
 */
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
  // Claude's per-query EffortLevel accepts `max`, but Settings.effortLevel for
  // applyFlagSettings does not as of @anthropic-ai/claude-agent-sdk 0.3.205.
  // Keep live toggles in-contract until the SDK settings schema grows parity.
  const effortLevel = level === 'max' ? 'xhigh' : level;
  return { alwaysThinkingEnabled: true, effortLevel, ultracode: false };
}

// ---------------------------------------------------------------------------
// Provider types
// ---------------------------------------------------------------------------

export function modelConfigForProviderSupportsFastMode(
  provider: AgentProviderType,
): boolean {
  return provider === 'codex';
}

/**
 * Resolve the effective thinking level and Codex speed for one execution.
 *
 * Speed precedence: the selected record (its `modelConfig.speed`, then
 * `modelConfig.fastMode`, then the legacy `codexFastModeEnabled` alias)
 * before the provider default record (`speed`, then `fastMode`), else
 * `standard`. An explicit legacy `false` on the selection therefore beats an
 * Ultra fast default. Non-Codex providers always resolve to `standard`.
 */
export function resolveProviderModelConfig(
  provider: AgentProviderType,
  selection: {
    thinkingLevel?: ThinkingLevel;
    modelConfig?: AgentModelConfig;
    /** Legacy tab/request alias, consulted after the selected modelConfig. */
    codexFastModeEnabled?: boolean | null;
  },
  defaults: Partial<Record<AgentProviderType, AgentModelConfig>> | undefined,
): ResolvedAgentModelConfig {
  const defaultConfig = defaults?.[provider];
  const selectedConfig = selection.modelConfig;
  const thinkingCandidate =
    selectedConfig?.thinkingLevel ??
    selection.thinkingLevel ??
    defaultConfig?.thinkingLevel ??
    'high';
  const thinkingLevel = normalizeThinkingForProvider(
    isThinkingLevel(thinkingCandidate) ? thinkingCandidate : 'high',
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

// ---------------------------------------------------------------------------
// Chat interface mode (Canopy-native vs. managed Claude Code terminal)
// ---------------------------------------------------------------------------
//
// `ChatInterfaceMode` is the persisted-tab discriminator that tells the
// renderer which surface drives a chat: the existing Canopy-native chat
// (`'canopy'`), the managed Claude Code terminal experience
// (`'claude-code'`), or the hybrid `'auto'` mode that executes turns in the
// managed terminal while showing the Canopy-native transcript between turns.
// Missing values are treated as `'canopy'` so older persisted tabs keep
// working.
//
// `ClaudeTerminalTurnState` is the canonical state-machine value used by the
// main process to enforce concurrent-ownership rules. The renderer reads
// `turnState` straight out of `ClaudeTerminalRuntimeState` to implement
// idle-gating for mode switches.
//
// `ClaudeTerminalRuntimeState` is the wire shape carried across IPC and
// persisted under `PersistedChatTab.claudeTerminal`. All fields except
// `turnState` are optional so the same shape can describe an uninitialized
// chat that has never launched a Claude Code terminal.

/**
 * True when `mode` routes turn execution through the managed Claude Code
 * terminal (`'claude-code'` always shows the terminal; `'auto'` shows it only
 * while a turn is executing).
 */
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

/**
 * The preferred default when the configured model catalog offers it,
 * otherwise the fallback, so a default never names a model this install
 * cannot run.
 */
export function resolveProviderAwareDefaultModel(
  preferred: ChatModel,
  fallback: ChatModel,
): ChatModel {
  return resolveKnownModel(preferred) ?? fallback;
}

/** Chat description default: GPT 6 Luna with Codex, otherwise Sonnet 5.5. */
export function defaultSummaryModel(): ChatModel {
  return resolveProviderAwareDefaultModel(
    DEFAULT_SUMMARY_MODEL,
    DEFAULT_SUMMARY_FALLBACK_MODEL,
  );
}

/** Local memory default: GPT 6.1 Sol with Codex, otherwise Opus 5.5. */
export function defaultLocalMemoryModel(): ChatModel {
  return resolveProviderAwareDefaultModel(
    DEFAULT_LOCAL_MEMORY_MODEL,
    DEFAULT_LOCAL_MEMORY_FALLBACK_MODEL,
  );
}

/** Return package-shaped gateway metadata for model-registry snapshots. */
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

/**
 * Return the thinking settings a model supports, in ascending order. Agent models
 * inherit their base model's support while available. Unconfigured or
 * unknown models fall back to their provider default; when the model itself
 * is unknown, `providerFallback` picks the default set (Claude when omitted).
 */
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

/** Whether a model supports a thinking level. */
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

// ---------------------------------------------------------------------------
// Ollama model helpers
// ---------------------------------------------------------------------------

/** Convert a raw Ollama model name (e.g. "llama3:8b") to a Canopy model ID. */
export function toOllamaModelId(rawModelId: string): string {
  return `${OLLAMA_MODEL_PREFIX}${rawModelId}`;
}

export function isSelectableOllamaModel(
  model?: string | null,
): model is string {
  return typeof model === 'string' && OLLAMA_MODELS.includes(model);
}

/**
 * Resolve the overall default model + thinking level for a set of
 * per-provider defaults and a selected "overall default" provider. If the
 * overall default provider is Ollama but no Ollama selection exists, fall
 * back to the Claude selection.
 */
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

/** Gateway chat provider metadata follows its selected runtime; Ollama keeps
 * its local source identity for the harness adapter and billing decisions.
 */
export function getProviderForChatModel(
  model: ChatModel,
  executionHarness?: ModelHarness,
): AgentProviderType | undefined {
  // A captured OpenCode choice stays OpenCode when catalog availability changes.
  // Admission revalidates its route; falling back would change funding/runtime.
  if (executionHarness === 'opencode') return 'opencode';
  if (
    (executionHarness === 'claude' || executionHarness === 'codex') &&
    getModelSource(model) === 'ai-gateway'
  )
    return executionHarness;
  return getProviderForModel(model);
}

/** Resolve the captured harness for a persisted tab, including legacy tabs. */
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
): ModelHarness {
  return (
    tab.executionHarness ??
    inferLegacyExecutionHarness({
      model: tab.model,
      providerType: tab.providerType,
      hasStarted:
        Boolean(tab.sdkSessionId) ||
        (tab.transcript?.messageCount ?? tab.messages.length) > 0,
    }) ??
    (tab.providerType === 'codex' ? 'codex' : 'claude')
  );
}

export function isClaudeModel(model: string): boolean {
  return CLAUDE_MODELS.includes(resolveModelAlias(model));
}

/**
 * Pin an inheriting Agent to the default of the chat it is instantiated in, so
 * a later Settings change cannot reroute that chat. Any other model, or a
 * missing or Agent default, is returned unchanged and fails provider checks.
 */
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

/** The picker row a model id selects: an Agent route id maps to its Agent. */
export function getAgentModelSelectionId(model: string): string {
  return parseAgentRouteModelId(model)?.agentId ?? model;
}

// ---------------------------------------------------------------------------
// Usage tracking
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Chat types
// ---------------------------------------------------------------------------

export interface WorktreeSelection {
  projectId: string;
  worktreeId: string;
}

/**
 * Canonical alias for the assistant runtime that should handle a chat turn.
 * Single source of truth shared by {@link ChatSendMessageRequest.assistantMode}
 * and the main-process session lifecycle / observability sites (which today
 * still inline the `'default' | 'app-advisor'` literal and can adopt this
 * alias).
 *
 * - `'default'` — the regular worktree / standalone chat runtime.
 * - `'app-advisor'` — the global App Advisor runtime.
 * - `'pipeline-editor'` — the embedded Pipeline-Editor chat drawer runtime.
 *
 * Routing for `'pipeline-editor'` is by **sentinel target**
 * ({@link PIPELINE_EDITOR_PROJECT_ID} / {@link PIPELINE_EDITOR_WORKTREE_ID}),
 * not by this field: the renderer never emits `'pipeline-editor'` here because
 * the drawer reuses `ChatContent` / `chatStore`, whose send path only forwards
 * an `assistantMode` when one is explicitly supplied (the App Advisor sets it
 * because it sends through its own store). The member still exists so the
 * backend can stamp the mode onto the session / turn and so the
 * `assistantMode === 'pipeline-editor'` comparison in `ipc/chat.ts` type-checks
 * against the widened union.
 */
export type { AssistantMode };

export const GLOBAL_INSTRUCTIONS_SNAPSHOT_EVENT_TYPE =
  'global_instructions_snapshot';

/**
 * A send the host refused BEFORE writing anything durable, and why (CAN-1814
 * PR 7).
 *
 * The refusal is data, not an error string. `ipcRenderer.invoke` rejects with
 * a `message` only, so a thrown refusal reaches the renderer as prose the user
 * cannot act on — which is how a send-time auth preflight ended up naming the
 * broken dependency while offering no way to reconnect it. Returning the same
 * `AuthDependencyFailure[]` the mid-turn path already publishes keeps ONE wire
 * encoding for "this dependency needs reconnecting" and lets the refused send
 * render the same `AuthRecoveryCard`.
 *
 * Shaped like `noDispatchableModel` on the Portal chat adapter's model/billing
 * preflight: an optional field whose presence IS the refusal, so a caller that
 * ignores it cannot mistake a refusal for a dispatch.
 */
export interface ChatSendAuthRefusal {
  /** Host-authored sentence naming the blocked dependencies. */
  message: string;
  /**
   * EVERY dependency this send is blocked on, in checklist order. A turn can
   * be blocked on several at once and the card renders a row per dependency,
   * so dropping the tail would silently hide work the user still has to do.
   */
  failures: AuthDependencyFailure[];
}

/**
 * A send the host refused before saving anything, for a stable reason the
 * composer can act on without reading the sentence (CAN-6701). The draft,
 * attachments and selections go back to the composer. A refusal after the
 * message is saved is a turn error instead, never this field.
 */
export interface ChatSendRefusal {
  /**
   * `model_gateway_refused`: an enforced organization gateway excludes the
   * model's route. `remote_provider_move_refused`: another device's send
   * would move a started chat to another provider (CAN-8169).
   * `workflow_chat_send_refused`: workflow admission refused the prompt.
   * `background_service_unavailable`: no background service admitted the
   * send's turn, so nothing was sent (CAN-6986).
   */
  code:
    | 'model_gateway_refused'
    | 'remote_provider_move_refused'
    | 'workflow_chat_send_refused'
    | 'background_service_unavailable';
  /** Host-authored sentence for the composer notice. */
  message: string;
}

/**
 * Result of `chat:send-message`.
 *
 * An empty object means the host accepted the send (dispatched it or enqueued
 * it). Anything the host refuses before persisting appears as an explicit
 * field, never as a rejection carrying a string.
 */
export interface ChatSendMessageResult {
  /** Present ONLY when a required dependency is known-unauthenticated. */
  refusedAuthDependencies?: ChatSendAuthRefusal;
  /** Present ONLY when the send was refused before anything was saved. */
  refusedSend?: ChatSendRefusal;
  /** Quiet, non-transcript Auto fallback/capability notice. */
  modelRoutingNotice?: string;
  /** Idempotent dispatch outcome when the caller needs replay bookkeeping. */
  disposition?: ChatSendMessageDisposition;
  /** Watcher delivery refused at ingress; main keeps its outbox held. */
  watcherDeliveryHeld?: ChatWatcherHeldOutcome;
}

export interface HostQueuedMessageView {
  id: string;
  /** Stable transcript identity retained across separate queue/message events. */
  supersedesUserMessageId?: string;
  /** Host-owned human/automated attribution, shared with the Portal projection. */
  promptSource?: 'human' | 'automated';
  autoResume?: AutoResumeMetadata;
  text: string;
  fileReferences?: FileReference[];
  attachmentPaths?: string[];
  attachmentPromptContexts?: ChatAttachmentPromptContext[];
  inputMode?: 'typed' | 'voice';
  origin: ChatQueueOrigin;
  enqueuedAtMs: number;
  /** The entry's revision (CAN-4112); send it back as the queue command's revision. */
  revision?: number;
  turnPhase?: ChatTurnPhase;
  editLocked?: boolean;
  /**
   * Transient: Run now is locked while edit and delete still work, as for a
   * row queued behind a turn its worktree's Git setup holds.
   */
  forceLocked?: true;
  /** Host-authoritative eligibility for moving this row into the active turn. */
  canSteer?: boolean;
  /** Steer must wait for the next turn to apply this message's tool selections. */
  steerBlockedByCapabilityChange?: boolean;
  /** Transient, like `turnPhase`: why main is holding this row. */
  waitingReason?: QueuedMessageWaitingReason;
  /**
   * Transient, with `waitingReason: 'remote_held'`: the name of the computer
   * that sent this held row, from this computer's pairing record. Display
   * only (CAN-7947).
   */
  heldRemoteSenderLabel?: string;
  /** Transient host-owned send restriction; never persisted with the queue. */
  retryBlockedReason?: QueuedMessageRetryBlockedReason;
  /** A held row still requires explicit Retry after funding is confirmed. */
  retryable?: boolean;
  /**
   * Transient: sending this row would restart the session with changed
   * settings and stop live native background work, so main holds it.
   */
  blockedByBackgroundWork?: true;
  /**
   * Transient: sending this row's saved request now would restart the session
   * and stop live native background work. Names the settings that differ.
   */
  restartHeldChanges?: readonly SettingsHeldChange[];
  /** Present when the queued message was generated by a fired Canopy watcher. */
  watcherFired?: ChatWatcherFiredInfo;
  /** Public captured sender labels only; no hidden context or owner evidence. */
  agentSent?: AgentSentInfo;
}

export interface ChatQueueTarget {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

export interface ChatQueueUpdatedEvent extends ChatQueueTarget {
  queue: HostQueuedMessageView[];
  /**
   * Delegations whose request to this chat is queued and not yet claimed, in
   * queue order. Carries ids only; internal rows never appear in `queue`.
   */
  waitingDelegationIds?: string[];
  /**
   * The chat's current settings would restart its session while native
   * background work is live, so a send would wait for that work to end.
   */
  restartHeldByBackgroundWork?: true;
}

export interface ChatQueueSnapshotRequest {
  projectId: string;
  worktreeId: string;
}

export interface ChatQueueEntryRequest extends ChatQueueTarget {
  entryId: string;
}

/** `chat:queue-force` (CAN-7947). */
export interface ChatQueueForceRequest extends ChatQueueEntryRequest {
  /**
   * A person's Run now in this computer's window, which alone may release a
   * held remote row, at {@link entryRevision}. A paired controller's request
   * carrying it is refused.
   */
  releaseHold?: true;
  /** The entry revision the person saw (CAN-4112). */
  entryRevision?: number;
}

export interface ChatQueueEditRequest extends ChatQueueEntryRequest {
  text: string;
  fileReferences?: FileReference[];
  attachmentPaths?: string[];
  attachmentPromptContexts?: ChatAttachmentPromptContext[];
  inputMode?: 'typed' | 'voice';
  /**
   * Host-only (CAN-8335): another computer wrote this text, so the edited
   * row's request carries {@link ChatSendMessageRequest.remoteInput}.
   */
  remoteInput?: true;
  /** Host-only; see {@link ChatSendMessageRequest.remoteSenderLabel}. */
  remoteSenderLabel?: string;
}

export interface ChatQueueSetEditLockRequest extends ChatQueueEntryRequest {
  locked: boolean;
}

export interface ChatUpdatePluginsRequest {
  projectId: string;
  worktreeId: string;
  chatId: string;
  pluginSelections: ChatTabPluginSelections;
  /**
   * Replacement tombstone set recording which inherited defaults (project or
   * global) this chat has explicitly turned off. Omitted means "leave the
   * persisted tombstones unchanged" (deferred reloads only update selections).
   */
  disabledGlobalPluginSelections?: PluginSelectionTombstones;
  /** Optional because deferred reloads update selections without changing permission. */
  deferredToolsAllowed?: boolean;
  /**
   * Direct Codex modal saves materialize and persist a replacement thread
   * before the renderer applies the returned patch. If a Codex turn is active,
   * the selections are staged and its session is recreated on the next turn.
   * Deferred reloads and empty/pre-send tabs retain the lightweight
   * session-invalidation path.
   */
  materializeCodexThread?: boolean;
  expectedCurrentThreadId?: string;
  selectedRepoId?: string;
}

export interface ChatUpdatePluginsResponse {
  pluginSelections: ChatTabPluginSelections;
  disabledGlobalPluginSelections?: PluginSelectionTombstones;
  deferredToolsAllowed?: boolean;
  sdkSessionId?: string;
}

/**
 * `chat:cancel`'s argument. With `expectedUserMessageId` (CAN-5985) the host
 * stops only that exact turn, running or still queued, and answers `outcome`;
 * without it, the Stop ends whatever turn runs, as before.
 */
export interface ChatCancelIpcRequest extends ChatCancelRequest {
  expectedUserMessageId?: string;
}

export interface ChatCancelResult {
  /** Present only when an active turn was stopped and can be resumed. */
  resumableTurn?: {
    userMessageId: string;
  };
  /**
   * Present only for an exact-turn stop (`expectedUserMessageId`):
   * `turn_not_active` when that turn neither runs nor waits any more.
   */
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
  > & {
    /** Original user-message anchor for the stopped turn. */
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
  /** Actionable display-safe failure text. Present only for `failed`. */
  error?: string;
  /** Failed dispatches retain the offer and may be attempted again. */
  retryable?: boolean;
}

export interface ChatResetToPointRequest {
  projectId: string;
  worktreeId: string;
  chatId: string;
  /** ID of the user message whose turn to roll back. Git state is restored to
   * the snapshot captured before this message was sent; the transcript is
   * preserved and a `revert_info` marker is appended at the revert point. */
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
  /** Files carried for inert delivery rows; source paths are remapping keys only. */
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
  /** Whether temporary import data remains available for cleanup or patch recovery. */
  stagingRetained: boolean;
}

export interface ChatSessionImportedEvent {
  projectId: string;
  worktreeId: string;
  chatId: string;
  tab: PersistedChatTab;
  activateTab: boolean;
}

/** Where a candidate was observed. One candidate can carry several surfaces. */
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
  /** Distinct confirmed repository candidates found within the scan scope. */
  count: number;
  /** False if discovery or identity resolution could not finish. */
  complete: boolean;
}

export type ExternalProjectCandidateStatus =
  | 'available'
  | 'already-tracked'
  | 'already-imported'
  | 'unavailable';

export interface ExternalProjectSessionSummary {
  /** Provider session id (Claude session id or Codex thread id). */
  id: string;
  provider: ExternalProjectProvider;
  title: string | null;
  startedAt: string | null;
  lastActivityAt: string | null;
  /**
   * Whether Canopy can continue the conversation after import, not only read
   * it. Claude sessions continue by forking the transcript; Codex threads
   * continue through a reconstruction seed built from the rollout.
   */
  continuable: boolean;
  /** Set when an earlier import already brought this session in. */
  importedChatId?: string;
  sizeBytes: number;
  /**
   * Provider whose transcript backs the session when `provider` is a host
   * that wraps another one (T3 Code threads run on Claude, Codex, or OpenCode).
   */
  backingProvider?: 'claude' | 'codex' | 'opencode';
  /** The source marks the session archived. */
  archived?: boolean;
  /**
   * `native` sessions carry a transcript Canopy can continue from; `history`
   * sessions import as read-only history.
   */
  tier?: 'native' | 'history';
}

export interface ExternalProjectCandidate {
  /** Stable id derived from the canonical root path. */
  id: string;
  /** Providers with evidence for this root; one root can be used by both. */
  providers: ExternalProjectProvider[];
  surfaces: ExternalProjectSurface[];
  displayName: string;
  /** Canonical (realpath) project root. */
  rootPath: string;
  kind: 'git' | 'folder';
  /** Advisory Git state of rootPath, not a linked sibling. Absent is unknown. */
  headUnborn?: boolean;
  status: ExternalProjectCandidateStatus;
  /** Human-readable reason for `unavailable`, `already-tracked`, or `already-imported`. */
  statusReason?: string;
  /** Existing project id when the candidate is already tracked or imported. */
  trackedWorkspaceId?: string;
  /** Other linked git worktree checkouts of the same repository. */
  linkedWorktreePaths: string[];
  lastActivityAt: string | null;
  /** Most recent sessions, bounded; `sessionCount` carries the full total. */
  sessions: ExternalProjectSessionSummary[];
  sessionCount: number;
  /** Sessions that no earlier import brought in. */
  importableSessionCount: number;
  /** Bounded scan summary for an explicitly picked plain folder. */
  nestedRepositories?: ExternalProjectNestedRepositories;
  /** Sorted discovery provenance, including families rooted outside a pick. */
  parentCandidateIds?: string[];
}

export interface ExternalProjectDiscoveryDiagnostic {
  source: string;
  message: string;
}

/** Provider plugin found installed locally but absent from the global plugin list. */
export interface ExternalProjectDetectedPlugin {
  marketplaceId: string;
  pluginName: string;
  displayName: string;
  providers: ExternalProjectProvider[];
}

/**
 * Folder-picker roots accepted per scan; each one costs a realpath and a git
 * probe. Main drops any beyond it, so a picker stops offering more at it.
 */
export const EXTERNAL_PROJECT_MAX_CUSTOM_ROOTS = 50;

export interface ExternalProjectDiscoverRequest {
  providers?: ExternalProjectProvider[];
  /**
   * Folders the user chose explicitly through the folder picker; at most
   * `EXTERNAL_PROJECT_MAX_CUSTOM_ROOTS` are scanned.
   */
  customRoots?: string[];
}

export interface ExternalProjectDiscoverResponse {
  /** Identifies the cached scan an import request must reference. */
  scanId: string;
  scannedAt: string;
  candidates: ExternalProjectCandidate[];
  diagnostics: ExternalProjectDiscoveryDiagnostic[];
  providersDetected: Record<ExternalProjectProvider, boolean>;
  detectedPlugins: ExternalProjectDetectedPlugin[];
  /**
   * For each folder in the request's `customRoots`, as sent, the candidate
   * it resolved to: the one whose root or linked worktree holds the folder's
   * real path most closely, so a folder picked through a symlink or inside a
   * repository still names its project. A folder no candidate holds is left
   * out. Absent from older hosts.
   */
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
  /** Chats that can be continued. */
  chatsImported: number;
  /** Chats imported as read-only history. */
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

/** Answer to "does this machine hold an external Claude or Codex store?". */
export interface ExternalProjectProviderPresence {
  providerStoresPresent: boolean;
  /**
   * Per-provider detail behind `providerStoresPresent`. Optional on the wire:
   * a host from before T3 Code and OpenCode support answers without it, and
   * consumers then name no tool rather than fail.
   */
  providers?: Record<ExternalProjectProvider, boolean>;
}

export interface ExternalProjectImportInviteState {
  /** Whether the one-time invite for existing installs should show now. */
  show: boolean;
  /**
   * Provider presence as observed while deciding the invite. `false` without
   * a probe once the invite is retired; gates that need presence on their
   * own ask {@link ExternalProjectsApi.readProviderPresence}.
   */
  providerStoresPresent: boolean;
}

/**
 * Preload bridge surface for the bulk project import flow (CAN-2439).
 * Mirrors the IPC channels declared under `IPC_CHANNELS.externalProjects*`.
 * Returned by `window.api.externalProjects`.
 */
export interface ExternalProjectsApi {
  discover(
    req: ExternalProjectDiscoverRequest,
  ): Promise<ExternalProjectDiscoverResponse>;
  importProjects(
    req: ExternalProjectImportRequest,
  ): Promise<ExternalProjectImportResponse>;
  /** Opens a folder picker; resolves `null` when the user cancels. */
  pickFolder(): Promise<string | null>;
  readInvite(): Promise<ExternalProjectImportInviteState>;
  acknowledgeInvite(): Promise<void>;
  /**
   * Memoized, bounded probe for the onboarding step and the Getting started
   * entry; never a full scan.
   */
  readProviderPresence(): Promise<ExternalProjectProviderPresence>;
  onImportProgress(
    cb: (event: ExternalProjectImportProgressEvent) => void,
  ): () => void;
}

export type { ChatEvent };

/**
 * Main-owned chat sends emit their user-prompt event before provider dispatch
 * so every renderer can open the turn immediately. This follow-up event is
 * emitted only after the provider accepts that prompt.
 */
export const CANOPY_USER_PROMPT_ACCEPTED_EVENT_TYPE =
  'canopy_user_prompt_accepted' as const;

export interface CanopyUserPromptAcceptedEventData {
  type: typeof CANOPY_USER_PROMPT_ACCEPTED_EVENT_TYPE;
  canopy_turn_user_message_id: string;
  canopy_consumed_pending_system_instruction_ids?: string[];
}

/**
 * Host-only acceptance fields, never sent to a renderer: the staged
 * `canopy_user_prompt` of a guarded send, written in the acceptance
 * transaction when its row is missing, and the claim of the one-time
 * chat-start marker by the send that commits.
 */
export const CANOPY_ACCEPTED_STAGED_PROMPT_FIELD =
  'canopy_staged_user_prompt' as const;
export const CANOPY_ACCEPTED_CLAIMS_CHAT_START_FIELD =
  'canopy_claims_chat_start' as const;

/**
 * Synthetic event carrying a structured authentication failure to the renderer
 * so it can attach to the block it explains (CAN-1814).
 *
 * The contract itself lives in `@canopy/protocol` because the same envelope
 * replays on the web Portal and is reduced by `@canopy/agent-transcript`, which
 * may not import this package. Re-exported here so desktop import sites keep
 * one canonical spelling.
 */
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
  /**
   * True only when the owning chat store will hydrate this snapshot and use
   * it as the merge base for later renderer persistence. Read-only consumers
   * must omit this so an unrelated listing cannot advance the merge base.
   */
  establishRendererMergeBase?: boolean;
}

/**
 * Force the main-owned chat state repository to journal-flush and checkpoint a
 * scope. Renderer flows call this before operations that consume the durable
 * snapshot externally (workspace combine, container capture); it replaces the
 * removed renderer snapshot flush — the renderer never serializes tabs.
 */
export interface ChatFlushScopeRequest {
  projectId: string;
  worktreeId: string;
}

/**
 * Fork every open tab of a source worktree into a newly created destination
 * worktree. Main clones the canonical source state (settling any streaming
 * transcript), forks Codex threads, carries Claude session continuity, and
 * commits the destination scope through the chat state service. Panel-layout
 * forking stays with the caller: the desktop renderer forks its live layout
 * itself, while the Portal path lets main fork the persisted layout.
 */
export interface ChatForkOpenWorktreeTabsRequest {
  projectId: string;
  sourceWorktreeId: string;
  destinationWorktreeId: string;
  /** Copy only this canonical chat into the supplied destination metadata. */
  selectedTab?: {
    sourceTabId: string;
    destinationTab: PersistedChatTab;
    throughMessageId?: string;
  };
}

/** Source tab id → forked destination tab identity (panel-layout forking). */
export interface ChatForkedTabBinding {
  destinationTabId: string;
  destinationFilePath?: string;
}

export interface ChatForkOpenWorktreeTabsResponse {
  tabBindings: Record<string, ChatForkedTabBinding>;
  /** Typed non-ambiguous rejection before destination state was published. */
  failureCode?: 'source_approval_changed';
  /** Canonical mode committed for a selected-tab branch. */
  selectedTabApprovalMode?: ApprovalMode;
}

/**
 * Migrate the canonical tabs of a source worktree into an ad-hoc multi-repo
 * workspace destination (`projectsStore.combineWorktreeWithWorkspace`). Main
 * clones chat tabs with `adhocMigrationSource` identity (idempotent across
 * retries), remaps `selectedRepoId`, rewrites file-tab paths, forks Codex
 * threads, merges into any existing destination tabs without clobbering them,
 * and commits the result through the chat state service.
 */
export interface ChatAdhocMigrateTabsRequest {
  sourceWorkspaceId: string;
  sourceWorktreeId: string;
  destinationWorkspaceId: string;
  destinationWorktreeId: string;
  /** Ordered longest-`fromRoot`-first, as produced by the combine backend. */
  filePathRewrites: Array<{ fromRoot: string; toRoot: string }>;
  selectedRepoIdRewrites: Record<string, string>;
  sourceRootRepoIdRewrite?: string;
}

export interface ChatAdhocMigrateTabsResponse {
  /** Destination ids of the tabs this migration appended (empty when none). */
  migratedTabIds: string[];
}

export interface GenerateHandoffSummaryRequest {
  projectId: string;
  worktreeId: string;
  conversationText: string;
  kind?: HandoffSummaryKind;
  chatId?: string;
  /**
   * Summarize with the built-in default model for this call only, after the
   * chosen model couldn't run. Main resolves the model, so a caller can't
   * name one, and the saved preference is unchanged.
   */
  useDefaultModel?: true;
}

export type HandoffSummaryKind =
  | 'continue-on-other-harness'
  | 'stale-session'
  | 'archived-chat';

/**
 * Why the handoff model can't run now. `local-unavailable`: a model on this
 * computer that isn't listed or reachable (Ollama may just be stopped).
 * `unavailable`: not in this computer's model list right now. `unsupported`:
 * its provider can't write handoff summaries.
 */
export type HandoffModelUnavailableReason =
  | 'local-unavailable'
  | 'unavailable'
  | 'unsupported';

export interface HandoffSummaryModelUnavailable {
  /** The model that couldn't run (the saved choice, or the default). */
  model: ChatModel;
  reason: HandoffModelUnavailableReason;
  /** Offered for this summary only; absent when it is `model` or can't run. */
  defaultModel?: ChatModel;
}

/** A handoff model that can't run is a result, so callers offer a repair. */
export type GenerateHandoffSummaryResponse =
  | { summary: string; modelUnavailable?: never }
  | { summary?: never; modelUnavailable: HandoffSummaryModelUnavailable };

/**
 * Archive a chat tab that has sent at least one message. Main resolves the
 * canonical tab by id, moves it into the archive in one committed revision,
 * and returns the **full updated summary list** (newest-first) so the renderer
 * can set its archive state directly without a follow-up `chatLoadArchives`.
 *
 * The archived snapshot's `sdkSessionId` is taken from canonical state —
 * restore depends on it resuming the same provider session.
 */
export interface ChatArchiveTabRequest {
  projectId: string;
  worktreeId: string;
  tabId: string;
  /**
   * Persist the chat as unread in the archive (the agent produced output the
   * user has not seen). Drives the unread color on the archive icon and rows.
   * Defaults to false (read).
   */
  unread?: boolean;
  /**
   * Keep the underlying provider session alive instead of tearing it down on
   * archive. Used by auto-archive so a resumed turn can still stream events
   * (which un-archive the chat). Manual close archives with this false so the
   * process is freed.
   */
  keepSession?: boolean;
}

/** Mark a single archived chat read (clears its unread flag). */
export interface ChatMarkArchiveReadRequest {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

/** Mark every archived chat in a worktree read. */
export interface ChatMarkAllArchivesReadRequest {
  projectId: string;
  worktreeId: string;
}

/** Load the archive summary list for a worktree (newest-first). */
export interface ChatLoadArchivesRequest {
  projectId: string;
  worktreeId: string;
}

/**
 * Read one archived chat **without** removing it from the archive file.
 * Defaults to the recent transcript page used by the viewer; consumers that
 * operate on complete history must explicitly request the full transcript.
 */
export interface ChatReadArchiveRequest {
  projectId: string;
  worktreeId: string;
  chatId: string;
  fullTranscript?: boolean;
}

/**
 * Restore a single archived chat: the backend returns the full tab snapshot and
 * **removes** the entry from the archive file.
 */
export interface ChatRestoreArchiveRequest {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

/**
 * Response for `chatReadArchive`. `tab.sdkSessionId` is byte-for-byte what was
 * archived — the transport layer never mutates it.
 */
export interface ChatReadArchiveResponse {
  tab: PersistedChatTab;
}

/**
 * Response for `chatRestoreArchive`. `tab.sdkSessionId` is byte-for-byte what
 * was archived — the transport layer never mutates it.
 */
export interface ChatRestoreArchiveResponse {
  tab: PersistedChatTab;
}

/**
 * Fork an existing Codex thread on disk into a new thread with the same
 * prior context. The returned `forkedThreadId` becomes the `sdkSessionId`
 * for the forked chat tab so the model sees the conversation history when
 * the next turn fires.
 */
export interface ForkCodexThreadRequest {
  projectId: string;
  worktreeId: string;
  /**
   * The forked chat tab's id. Used only to namespace the temporary
   * app-server session key for diagnostics — not as a thread identifier.
   */
  chatId: string;
  /**
   * Optional repo selection (multi-repo workspaces). Resolves to the
   * worktree cwd that the forked thread should run in.
   */
  selectedRepoId?: string;
  /** The threadId of the source chat that we are forking. */
  sourceThreadId: string;
  /** Legacy source scope retained for backward-compatible IPC payloads. */
  sourceProjectId?: string;
  sourceWorktreeId?: string;
  sourceChatId?: string;
  /** Plugin selections copied onto the forked tab. */
  pluginSelections?: ChatTabPluginSelections;
  modelConfig?: AgentModelConfig;
  /** @deprecated Use modelConfig.fastMode. */
  codexFastModeEnabled?: boolean;
}

export interface ForkCodexThreadResponse {
  forkedThreadId: string;
}

/** A non-destructive line annotation requested by an agent. */
export interface ShowFileAnnotation {
  /** 1-based raw-file line number. */
  startLine: number;
  /** Inclusive 1-based raw-file line number; defaults to startLine. */
  endLine?: number;
  /** Optional short annotation title. */
  title?: string;
  /** Optional agent comment. When present, this starts a comment thread. */
  comment?: string;
}

export interface ShowFileRequest {
  /** Absolute path, or a path relative to the target workspace root. */
  path: string;
  /** Rich preview when supported; otherwise raw. Defaults to rich. */
  view?: 'rich' | 'raw';
  /** 1-based raw-file line to reveal. */
  line?: number;
  annotations?: ShowFileAnnotation[];
}

export interface OpenTurnFileRequest {
  path: string;
  /** UI-only correlation token for returning keyboard focus across windows. */
  focusReturnId?: string;
  target: ShowFilesWorkspaceTarget;
  origin: ShowFilesChatOrigin;
  reuseBrowserId?: string;
}

export interface ShowFilesRendererRequest {
  intent?: 'user' | 'agent';
  presentation?: ShowFilesPresentation;
  reason?: ShowFilesPresentationReason;
  /** Identity used to recheck policy before an asynchronous presentation commits. */
  handoffId?: string;
  /** Present only for user-activated file tiles, never provider tool input. */
  focusReturnId?: string;
  files: ShowFileRequest[];
  target: ShowFilesWorkspaceTarget;
  origin: ShowFilesChatOrigin;
  /** Explicit identity from an earlier tile activation; not a provider input. */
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
  /** Set when an HTML page opened rendered in the in-app browser. */
  openedIn?: 'browser';
  /** Browser identity for explicit tile reuse and focus restoration on close. */
  browserId?: string;
  warning?: string;
  error?: string;
}

export interface ShowFilesRendererResult {
  /** Optional during the renderer rollout; absence never proves activation. */
  presentation?: ShowFilesPresentation;
  reason?: ShowFilesPresentationReason;
  activated?: boolean;
  deferred?: number;
  opened: number;
  failed: number;
  files: ShowFilesRendererFileResult[];
}

export interface FileAnnotationDocument {
  filePath: string;
  /**
   * Per-document revision from main: 0 before the first write, then +1 per
   * write. Absent from hosts that predate CAN-4104.
   */
  revision?: number;
  annotations: ReviewAnnotation[];
  commentThreads: ReviewCommentThread[];
}

export interface FileAnnotationsState {
  version: 1;
  files: FileAnnotationDocument[];
}

export interface FileAnnotationsScopeRequest {
  projectId: string;
  worktreeId: string;
}

export interface FileAnnotationsGetRequest extends FileAnnotationsScopeRequest {
  filePath: string;
}

export interface FileAnnotationsSaveRequest extends FileAnnotationsScopeRequest {
  document: FileAnnotationDocument;
  /**
   * Thread ids present in the renderer document used to derive this save.
   * The main process uses this base set to preserve threads appended
   * concurrently after that document was loaded while still honoring
   * intentional renderer deletions.
   */
  baseCommentThreadIds: string[];
  /**
   * The document revision this save was derived from. When set, main refuses
   * the save if another write landed first; omitted, it merges as before.
   */
  expectedRevision?: number;
}

/** A save's answer: the stored document, plus `outcome` when it isn't known. */
export interface FileAnnotationsSaveAnswer extends FileAnnotationDocument {
  /**
   * The save was installed but its folder flush failed, so it may not survive
   * a crash; the document is the one stored now. Absent when the save is done.
   */
  outcome?: 'unknown';
}

export interface FileAnnotationsAppendRequest extends FileAnnotationsScopeRequest {
  filePath: string;
  annotations: ReviewAnnotation[];
  commentThreads: ReviewCommentThread[];
}

export interface FileAnnotationsDismissRequest extends FileAnnotationsScopeRequest {
  filePath: string;
  annotationId: string;
}

export interface FileAnnotationsUpdatedEvent extends FileAnnotationsScopeRequest {
  document: FileAnnotationDocument;
}

export interface FileAnnotationsApi {
  get(request: FileAnnotationsGetRequest): Promise<FileAnnotationDocument>;
  save(request: FileAnnotationsSaveRequest): Promise<FileAnnotationsSaveAnswer>;
  append(
    request: FileAnnotationsAppendRequest,
  ): Promise<FileAnnotationDocument>;
  dismiss(
    request: FileAnnotationsDismissRequest,
  ): Promise<FileAnnotationDocument>;
  onUpdated(callback: (event: FileAnnotationsUpdatedEvent) => void): () => void;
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

/**
 * Renderer request for `IPC_CHANNELS.orgMemoryFeedbackSubmit`. At least one of
 * `rating`/`comment` must be present; `searchId` and `factId` come from the
 * injected occurrence (older persisted occurrences remain read-only).
 */
export interface OrgMemoryFeedbackRequest {
  /** The org the occurrence was searched in (`AppliedOrgMemoryTurn`). */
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
  /** The org the occurrence was searched in (`AppliedOrgMemoryTurn`). */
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

/**
 * Providers a started chat can switch between in place, carrying its history
 * as a seed and parking each provider's session (CAN-6445). Ollama stays
 * excluded (CAN-6449). OpenCode keeps its own harness and billing locks.
 */
export const IN_PLACE_SWITCH_PROVIDERS: readonly AgentProviderType[] = [
  'claude',
  'codex',
  'cursor',
  'copilot',
  'antigravity',
];

/** Whether a started chat may switch from one provider to the other in place. */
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

/** Renderer-adjustable tab metadata. Unknown keys are rejected at IPC. */
export interface ChatTabSettingsPatch {
  /** Omission preserves the user-owned name; null clears it. */
  customTitle?: string | null;
  /** Main-owned read state, used by atomic lifecycle transactions. */
  unread?: boolean;
  /** Main-generated chat summary shown on hover. */
  description?: string;
  /** Null clears the one-turn auto-archive marker. */
  autoArchive?: boolean | null;
  pinned?: boolean;
  /** Omission preserves the view mode; null removes it (raw fallback). */
  fileViewMode?: FileTabViewMode | null;
  fileDiffContext?: FileDiffContext;
  /**
   * File-tab-only: assigns a file into an empty file tab (or retargets the
   * tab). Rejected for chat tabs.
   */
  filePath?: string;
  /** File-tab-only: the display title accompanying a `filePath` assignment. */
  title?: string;
  providerType?: AgentProviderType;
  model?: ChatModel;
  /** Null returns a persisted Auto chat to manual mode. */
  modelSelectionMode?: 'auto' | null;
  modelExplicitlyChosen?: boolean;
  billingExplicitlyChosen?: boolean;
  thinkingLevelExplicit?: boolean;
  // Approval mode changes only through `chat.set_approval_mode`.
  /** Durable Claude resume id or Codex thread id; null clears continuity. */
  sdkSessionId?: string | null;
  /** Global Instructions block captured with the durable provider session. */
  globalInstructionsSnapshot?: string;
  modelConfig?: AgentModelConfig;
  thinkingLevel?: ThinkingLevel;
  codexFastModeEnabled?: boolean | null;
  planMode?: boolean;
  proposalMode?: 'optional' | 'required';
  pluginSelections?: ChatTabPluginSelections;
  deferredToolsAllowed?: boolean;
  interfaceMode?: ChatInterfaceMode | null;
  selectedRepoId?: string | null;
  /** Null clears a dismissal when a newer attention-worthy state arrives. */
  attentionDismissedAt?: number | null;
  aiCreditsRouting?: AiCreditsRoutingState | null;
  subscriptionBillingOverride?: boolean;
  /** Null revokes the persisted shared-run consent marker. */
  sharedRun?: SharedRunMetadata | null;
  scheduledSendDraft?: { runAt: string } | null;
  /** Null clears the one-shot reset-to-point attachment after consumption. */
  pendingRevertAttachmentPath?: string | null;
  /** Main-owned one-shot watcher transition fields. */
  newChatStartedWatcherPending?: boolean | null;
  newChatStartedWatcherFiredAt?: string | null;
  /** Opaque provider plan proposal; null explicitly clears restored approval. */
  pendingPlanExit?: Record<string, unknown> | null;
  pendingPlanExitRequestId?: string | null;
  /** Registration is atomic with send; settings may replay its identity or clear. */
  trackedPlanImplementation?: TrackedPlanImplementationInput | null;
  trackedPlanId?: string | null;
  trackedPlanSource?: TrackedPlanSource | null;
  trackedPlanReviewStatus?: TrackedPlanReviewStatus | null;
  hasOutstandingProposal?: boolean;
  latestRevisionNumber?: number | null;
  pendingSystemInstructions?: PendingSystemInstruction[] | null;
  /** Durable agent-run receipts keyed by the owning user turn. */
  agentArtifactCarryByTurn?: AgentArtifactCarryByTurn | null;
}

/**
 * Canonical metadata keys supported by compatibility snapshot compaction.
 * Compaction also carries `approvalMode`, which no settings patch accepts.
 */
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

export type RemoteControlChatSendReceiptProbe =
  | { outcome: 'missing' | 'conflict' }
  | { outcome: 'matched'; receipt: PersistedCommandReceipt };

export interface ChatCreateTabCommand {
  type: 'chat.create_tab';
  tabId: string;
  /**
   * Optional complete persisted seed for cross-scope operations such as
   * branching a chat into a newly created worktree. Main validates the seed
   * and commits it atomically instead of relying on removed renderer snapshot
   * persistence.
   */
  seedTab?: PersistedChatTab;
  /**
   * The empty chat a client adds because it saw the scope without one. Main
   * creates nothing when the scope already has a chat by then (another client
   * or a main-side send won the race) and reports that chat as `entityId`.
   */
  starter?: boolean;
  title?: string;
  providerType?: AgentProviderType;
  model?: ChatModel;
  /** Model seeded from the current default and safe to reconcile while pristine. */
  defaultStampModel?: ChatModel;
  modelConfig?: AgentModelConfig;
  planMode?: boolean;
  proposalMode?: 'optional' | 'required';
  pluginSelections?: ChatTabPluginSelections;
  deferredToolsAllowed?: boolean;
  interfaceMode?: ChatInterfaceMode;
  selectedRepoId?: string;
  approvalMode?: ApprovalMode;
  aiCreditsRouting?: AiCreditsRoutingState;
  subscriptionBillingOverride?: boolean;
}

export interface ChatCreateFileTabCommand {
  type: 'chat.create_file_tab';
  tabId: string;
  filePath: string;
  /** False creates the tab without changing the canonical active tab. */
  activate?: boolean;
  title?: string;
  viewMode?: FileTabViewMode;
  pinned?: boolean;
}

export interface ChatSendMessageCommand {
  /** Registered durably with admission, before any provider can run. */
  trackedPlanImplementation?: TrackedPlanImplementationInput;
  /** Checked and committed with the implementation message. */
  planReviewApproval?: ChatPlanReviewApproval;
  type: 'chat.send_message';
  chatId: string;
  userMessageId: string;
  text: string;
  model?: ChatModel;
  providerType?: ChatSendMessageRequest['providerType'];
  /** Captured with the accepted message so queued dispatch cannot change it. */
  modelSelectionMode?: 'auto';
  /** Optional send-time repository selection persisted before dispatch. */
  selectedRepoId?: string;
  /** Explicit composer settings committed with the message before dispatch. */
  modelConfig?: AgentModelConfig;
  planMode?: boolean;
  codexProposalMode?: 'optional' | 'required';
  inputMode?: 'typed' | 'voice';
  /** Absent means `queue`. Carried untouched; no host reads it yet (CAN-7349). */
  sendWhileRunning?: SendWhileRunning;
  steerTurnId?: string;
  fileReferences?: FileReference[];
  attachmentPaths?: string[];
  /** Attach-time prompt treatment cannot be reconstructed from paths. */
  attachmentPromptContexts?: ChatAttachmentPromptContext[];
  /**
   * Main-only trusted agent-send fields; see
   * {@link ChatSendMessageRequest.agentSent}. Renderer IPC, Portal commands and
   * public tool schemas must reject them.
   */
  agentSent?: ChatSendMessageRequest['agentSent'];
  /** Main-only; see {@link ChatSendMessageRequest.remoteInput}. */
  remoteInput?: ChatSendMessageRequest['remoteInput'];
  /** Main-only; see {@link ChatSendMessageRequest.remoteSenderLabel}. */
  remoteSenderLabel?: ChatSendMessageRequest['remoteSenderLabel'];
  agentSenderProvenance?: ChatSendMessageRequest['agentSenderProvenance'];
  hiddenContext?: ChatSendMessageRequest['hiddenContext'];
  agentSendSetup?: ChatSendMessageRequest['agentSendSetup'];
  /**
   * Main-only: a pipeline send's per-turn settings (D2), accepted only with
   * pipeline sender metadata. Renderer IPC, Portal commands and public tool
   * schemas must reject it.
   */
  turnOverride?: ChatSendTurnOverride;
  /**
   * Main-only: accepted only with an automation-only pipeline sender.
   * Renderer IPC, Portal commands and public tool schemas must reject it.
   */
  automationDispatch?: ChatSendAutomationDispatch;
}

/**
 * Records a prompt delivered directly to a Claude terminal, including an
 * initial CLI argument or a replay-safe watcher write. Unlike
 * chat.send_message, this command must not dispatch a second provider turn.
 */
export interface ChatCommitTerminalInitialPromptCommand {
  type: 'chat.commit_terminal_initial_prompt';
  chatId: string;
  userMessageId: string;
  turnTimerMessageId: string;
  text: string;
  inputMode?: 'typed' | 'voice';
  fileReferences?: FileReference[];
  attachmentPaths?: string[];
  attachmentPromptContexts?: ChatAttachmentPromptContext[];
  pendingSystemInstructionIds?: string[];
  /** Attribution persisted with watcher-generated terminal prompts. */
  watcherFired?: ChatWatcherFiredInfo;
}

export type ChatCommand =
  | ChatCreateTabCommand
  | ChatCreateFileTabCommand
  | { type: 'chat.activate_tab'; tabId: string }
  | { type: 'chat.reorder_tabs'; tabIds: string[] }
  | {
      type: 'chat.close_tab';
      tabId: string;
      /**
       * `archive` moves the tab into the worktree archive; `discard_empty`
       * removes only a deliberately blank starter (or file tab). `discard`
       * hard-removes a contentful chat and is accepted only for the synthetic
       * sentinel scopes whose closes never archive (plan explore, code
       * review, pipeline editor) — a real worktree/cowork chat can never be
       * silently deleted through it.
       */
      mode: 'archive' | 'discard_empty' | 'discard';
      /** Optional fresh starter created atomically when closing the last tab. */
      replacementTabId?: string;
      /** Fully resolved fresh starter persisted by the same close revision. */
      replacementTab?: ChatCreateTabCommand;
    }
  | {
      /** Close several tabs in one revision so one close cannot stale another. */
      type: 'chat.close_tabs';
      targets: Array<{
        tabId: string;
        mode: 'archive' | 'discard_empty' | 'discard';
      }>;
      /** Optional fresh starter created atomically when every tab is closed. */
      replacementTabId?: string;
      /** Fully resolved fresh starter persisted by the same close revision. */
      replacementTab?: ChatCreateTabCommand;
    }
  | {
      type: 'chat.patch_tab_settings';
      tabId: string;
      patch: ChatTabSettingsPatch;
      /** Rejects a stale plan-resolution patch aimed at an older proposal. */
      expectedPendingPlanExitRequestId?: string;
      /** Rejects an approval of a revision the chat no longer links (CAN-9448). */
      expectedTrackedPlanRevision?: { planId: string; revisionNumber: number };
      /**
       * Rejects a selection patch computed from selections that changed
       * since the caller read them, so the patch cannot drop a newer edit.
       */
      expectedPluginSelections?: ChatTabPluginSelections;
    }
  | {
      /** Main-owned atomic model/provider transition. */
      type: 'chat.set_model';
      /** Desired execution harness for a fresh chat, validated by main. */
      executionHarness?: ModelHarness;
      tabId: string;
      model: ChatModel;
      providerType: AgentProviderType;
      settings?: {
        thinkingLevel: ThinkingLevel;
        modelConfig: AgentModelConfig;
        codexFastModeEnabled: boolean;
        interfaceMode: ChatInterfaceMode | null;
      };
      /** Main-only Auto transitions update the model without exiting Auto. */
      preserveModelSelectionMode?: true;
      /** Main-only: the user message whose turn Auto routed to this model. */
      autoRoutedMessageId?: string;
      /** Optional system notice persisted atomically with an automatic change. */
      notice?: ChatModelChangeNotice;
    }
  | {
      /**
       * Main-only durable half of an approval-mode transition. Main orders it
       * against the live runtimes; chat command IPC rejects it.
       */
      type: 'chat.set_approval_mode';
      tabId: string;
      approvalMode: ApprovalMode;
    }
  | {
      type: 'chat.mark_read';
      chatId: string;
      /**
       * The chat's marker revision the acknowledgement saw
       * (`markerRevision`, CAN-7866). Required from another computer's
       * window; this computer's own windows omit it.
       */
      attentionVersion?: number;
      /** The chat's committed transcript revision it saw (CAN-7866). */
      transcriptRevision?: number;
    }
  | { type: 'chat.mark_unread'; chatId: string; manual?: true }
  | {
      type: 'chat.dismiss_attention';
      chatId: string;
      /** The chat's marker revision the acknowledgement saw (CAN-7866). */
      attentionVersion?: number;
      /** The chat's committed transcript revision it saw (CAN-7866). */
      transcriptRevision?: number;
    }
  | ChatSendMessageCommand
  | ChatCommitTerminalInitialPromptCommand
  | {
      /** Report refusal before an admitted plan implementation reaches its provider. */
      type: 'chat.reject_plan_implementation_delivery';
      chatId: string;
      userMessageId: string;
    }
  | {
      type: 'chat.edit_queued_message';
      chatId: string;
      queuedMessageId: string;
      text: string;
      inputMode?: 'typed' | 'voice';
      fileReferences?: FileReference[];
      attachmentPaths?: string[];
      attachmentPromptContexts?: ChatAttachmentPromptContext[];
      /** The entry revision the caller read (CAN-4112). */
      queuedMessageRevision?: number;
    }
  | {
      /** Places the queued entry before `beforeQueuedMessageId`; null moves it to the tail. */
      type: 'chat.move_queued_message';
      chatId: string;
      queuedMessageId: string;
      beforeQueuedMessageId: string | null;
      /** The entry revision the caller read (CAN-4112). */
      queuedMessageRevision?: number;
    }
  | {
      type: 'chat.cancel_queued_message';
      chatId: string;
      queuedMessageId: string;
      /** The entry revision the caller read (CAN-4112). */
      queuedMessageRevision?: number;
    }
  | {
      type: 'chat.force_queued_message';
      chatId: string;
      queuedMessageId: string;
      /** The entry revision the caller read (CAN-4112). */
      queuedMessageRevision?: number;
    }
  | {
      type: 'chat.steer_queued_message';
      chatId: string;
      queuedMessageId: string;
      /** Main-only: the steering agent; IPC and Portal never accept it. */
      agentSteeringActor?: ChatAgentSentInfo['sender'];
      /** The entry revision the caller read (CAN-4112). */
      queuedMessageRevision?: number;
    }
  | {
      /** Hold or release a queued message for editing (CAN-4112). */
      type: 'chat.set_queued_message_edit_lock';
      chatId: string;
      queuedMessageId: string;
      locked: boolean;
      /** The holder's acquisition; an unlock names the acquisition it releases. */
      acquisitionId?: string;
      /** The entry revision the caller read. */
      queuedMessageRevision?: number;
    }
  | {
      type: 'chat.input_delivery_action';
      chatId: string;
      rowId: string;
      rowRevision: number;
      action: ChatInputDeliveryAction;
      text?: string;
      /**
       * A controller's edit session (CAN-8815): minted at its Edit, sent with
       * that editor's draft, Save and Close. A UUID.
       */
      editToken?: string;
    }
  | {
      type: 'chat.answer_question';
      chatId: string;
      questionId: string;
      answers: McpQuestionAnswer[];
    }
  | { type: 'chat.dismiss_question'; chatId: string; questionId: string }
  | {
      type: 'chat.archive_tab';
      tabId: string;
      unread?: boolean;
      keepSession?: boolean;
    }
  | {
      type: 'chat.restore_archive';
      archiveEntryId: string;
      targetTabId?: string;
    }
  | {
      type: 'chat.mark_archive_read';
      archiveEntryId: string;
      unread: boolean;
    }
  | { type: 'chat.mark_all_archives_read' }
  | {
      type: 'chat.fork_tab';
      sourceTabId: string;
      targetTabId: string;
      atMessageId?: string;
      sourceSdkSessionId?: string;
      syncWarning?: string;
      cloneMode?: 'continuation';
      /** Empty target metadata combined with the canonical source transcript. */
      destinationTab?: PersistedChatTab;
    }
  | {
      type: 'chat.reset_to_point';
      chatId: string;
      userMessageId: string;
      blockId?: string;
    }
  | {
      type: 'chat.import_session';
      targetChatId: string;
      source:
        | { kind: 'session_export'; exportId: string }
        | {
            kind: 'transcript';
            providerType: AgentProviderType;
            content: string;
          };
    }
  | {
      type: 'chat.set_scheduled_send_draft';
      chatId: string;
      draft: { runAt: string } | null;
      clearPendingRevertAttachment?: boolean;
    };

export interface ChatCommandEnvelope<T extends ChatCommand = ChatCommand> {
  schemaVersion: 1;
  commandId: string;
  projectId: string;
  worktreeId: string;
  /** Host dispatch origin; omitted renderer commands default to desktop. */
  origin?: ChatQueueOrigin;
  expectedRevision?: number;
  expectedTabRevision?: number;
  command: T;
}

export interface ChatCommandResult {
  commandId: string;
  revision: number;
  outcome: ChatCommandOutcome;
  reason?: string;
  /** Set with `outcome: 'rejected'` when a Primary chat refused the command. */
  refusal?: PrimaryChatRefusal;
  entityId?: string;
  messageId?: string;
  /** The `archivedAt` of the archive entries an archiving command wrote. */
  archivedAt?: string;
}

export interface ChatStateSnapshot {
  schemaVersion: 1;
  projectId: string;
  worktreeId: string;
  revision: number;
  tabsFile: ChatTabsFile;
  archives: ArchivedChatSummary[];
  runtimeByChatId: Record<string, ChatRuntimeState>;
  queue: ChatQueueUpdatedEvent[];
  /** Non-destructive snapshot recovery warning surfaced by the renderer. */
  recoveryError?: string;
}

export interface ChatStateChangedEvent {
  schemaVersion: 1;
  /** Stable producer identity used for reconnect and duplicate-delivery dedupe. */
  eventId: string;
  occurredAt: string;
  projectId: string;
  worktreeId: string;
  baseRevision: number;
  revision: number;
  changes: ChatStateChange[];
}

/**
 * The chat scopes whose `chat:state-changed` events a window's renderer
 * needs: every scope, or exactly the listed ones. Main sends a declared
 * window only its scopes; a window that never declared receives every scope.
 * Declare a scope before reading its snapshot, and declare the union of
 * every state consumer in the window.
 */
export type ChatStateScopesDeclaration =
  | { kind: 'all' }
  | { kind: 'scopes'; scopes: ChatGetStateRequest[] };

/** A chat a window shows, or showed recently. */
export interface ChatInterestChatRef {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

/**
 * A delegate run whose card a window shows. Shaped like the unified
 * transcripts plan's delegation `TranscriptTarget`; recorded only, nothing
 * filters on it yet.
 */
export interface ChatInterestRunRef extends ChatInterestChatRef {
  delegationId: string;
  runGeneration: number;
}

/**
 * What a window's renderer shows, declared on `chat:set-interest`. Main
 * records it per window; a window that never declares, or whose declaration
 * was rejected, receives everything.
 */
export interface ChatInterestDeclaration {
  /** Chats visible in the window now. At most 32. */
  focused: ChatInterestChatRef[];
  /** Recently focused chats, most recent first, excluding focused. At most 16. */
  warm: ChatInterestChatRef[];
  /**
   * Delegate runs whose cards are expanded in a focused chat. At most 64.
   * Main sends live delegate detail frames only to windows that list the run.
   */
  focusedRuns?: ChatInterestRunRef[];
  /**
   * Whether the window shows audit entries or usage details. Main skips
   * `observability:event` entry updates for a window that sets it to false;
   * builds from before the field leave it out and receive every update.
   */
  observabilityEntries?: boolean;
  /**
   * The window handles `messages.omitted` and catches up stale chats. Main
   * omits message bodies only for windows that set it: builds from before the
   * marker (a remote controller on an older version) declare interest without
   * it and keep receiving every body.
   */
  acceptsMessagesOmitted?: true;
}

export interface ChatToolOutputCancelRequest {
  requestId: string;
}
/** A byte-range transcript result with optional run-level truncation evidence. */
export interface ChatTranscriptContentResponse extends ChatToolOutputResponse {
  /** Present only when the delegation run is known to have truncated output. */
  runTruncated?: true;
}
/** One raw byte range of a promoted chat visual; see `core.chat.visual.read`. */
export interface ChatVisualReadRequest extends ChatGetStateRequest {
  archivedContainerId?: string;
  standaloneHistory?: boolean;
  chatId: string;
  messageId: string;
  toolUseId: string;
  /** The full reference on the owning `tool_result` block. */
  reference: PersistedVisualReference;
  /** Raw byte offset, 0 to `reference.byteLength`. */
  offset: number;
  /** Raw bytes to read, 1 to 1,048,576. */
  limit: number;
}
/** IPC result: the `core.chat.visual.read` result with base64 `data`. */
export interface ChatVisualReadResult {
  data: string;
  offset: number;
  length: number;
  byteLength: number;
  sha256: string;
}

export type ChatCommandRequest = ChatCommandEnvelope<ChatCommand>;
export type ChatGetStateResponse = ChatStateSnapshot;
export type ChatCommandResponse = ChatCommandResult;

export type PreparedChatCreateTabResult =
  | {
      outcome: 'ready';
      command: Extract<ChatCommand, { type: 'chat.create_tab' }>;
      /** Host-only post-commit work, run only when the create applies. */
      onCommitted?: () => void;
    }
  | {
      outcome: 'rejected';
      reason: string;
    };

export interface ChatCommandExecutionOptions {
  canCommitCreate?: () => boolean;
  /**
   * Optional async guard re-run at the durable publication boundary for
   * `chat.create_tab` (for example verifying a remote one-window target is
   * still registered on the host). Returns a rejection reason to abort, or
   * null/undefined to allow commit.
   */
  verifyCanCommitCreate?: () => Promise<string | null | undefined>;
  canCommitSend?: () => boolean;
  /**
   * Host-only: a one-window controller's queue action acts only on a live
   * queued row, never a terminal's retained input (CAN-8532).
   */
  queueLiveRowsOnly?: true;
  /**
   * Host-only: a remote controller's pairing for a settings patch or model
   * change, checked again as the write publishes, so one that waited for
   * admission while the pairing went changes nothing (CAN-7868).
   */
  canCommitSettings?: () => boolean;
  /**
   * Host-only: the provider a remote caller's model change was decided on.
   * The change is refused if the saved chat moved to another provider
   * while it waited, so a confirmation never applies to a state it didn't
   * see, and a move to another provider waits for a running turn
   * (CAN-7868).
   */
  expectedProviderType?: AgentProviderType;
  /**
   * Host-only: a remote caller's model change that wasn't confirmed as a
   * provider switch. The write refuses it if the saved chat has started and
   * the change moves it to another provider, whatever the caller saw before
   * its wait for admission (CAN-7868).
   */
  requireProviderSwitchConfirmation?: true;
  /**
   * Host-only: resolves a new chat tab's host defaults for a fresh command ID
   * after receipt lookup, so retries replay the saved receipt without
   * re-seeding and refused creates write nothing before commit (CAN-7907).
   */
  prepareCreateTab?: (
    scope: { projectId: string; worktreeId: string },
    command: Extract<ChatCommand, { type: 'chat.create_tab' }>,
  ) => Promise<PreparedChatCreateTabResult>;
  portalSend?: RemoteControlChatSendIdentity;
  /**
   * Host-only: reports the queue's acceptance decision for a trusted agent
   * send, under the accepting command. Never on a portable receipt.
   */
  onAgentSendAccepted?: (acceptance: AgentSendAcceptanceFacts) => void;
  /**
   * Host-only: a trusted agent creation keeps the scope's active tab. The new
   * tab becomes active only when the scope has none.
   */
  preserveActiveTab?: true;
  /**
   * Host-only: a remote controller's bridge or a hosted controller sent this
   * command (CAN-7865). Its answer or dismissal of a secret or person-only
   * question is refused, and so is its Auto for a started chat Auto would
   * move to another provider (CAN-7868).
   */
  remoteController?: true;
  /**
   * Host-only: the remote controller is another desktop's one-window main
   * window (CAN-8569), not a separate window or web Remote Control.
   */
  oneWindowController?: true;
  /**
   * Host-only: this send or answer is another computer's input (CAN-8335).
   * The accepted message carries {@link ChatSendMessageRequest.remoteInput}.
   */
  remoteInput?: true;
  /** Host-only; see {@link ChatSendMessageRequest.remoteSenderLabel}. */
  remoteSenderLabel?: string;
  /**
   * Host-only (CAN-8548): the remote controller session that owns the queued
   * message edit holds this command takes. Another session can't edit or
   * release them, and they are released when the session ends.
   */
  remoteHoldOwner?: string;
  /**
   * Host-only (CAN-7947): a Run now pressed in this computer's window, the
   * only force that may release a held row. Set only by the
   * `chat:queue-force` handler for this computer's own window; no request,
   * command or core operation carries it.
   */
  releaseHold?: true;
}

/** Structural backend seam consumed by IPC and Portal transport adapters. */
export interface ChatStateCommandPort {
  getRemoteControlSendReceipt?(request: {
    projectId: string;
    worktreeId: string;
    commandId: string;
    identity: RemoteControlChatSendIdentity;
  }): Promise<RemoteControlChatSendReceiptProbe>;
  /** Read a durable command receipt without replaying the command's effects. */
  getCommandReceipt?(request: {
    projectId: string;
    worktreeId: string;
    commandId: string;
  }): Promise<PersistedCommandReceipt | null>;
  searchTranscript(
    request: ChatTranscriptSearchRequest,
    signal?: AbortSignal,
  ): Promise<ChatTranscriptSearchResult>;
  getState(request: ChatGetStateRequest): Promise<ChatStateSnapshot>;
  getTranscriptPage(
    request: ChatTranscriptPageRequest,
  ): Promise<TranscriptPage>;
  readToolOutput(
    request: ChatToolOutputRequest,
    signal?: AbortSignal,
  ): Promise<ChatToolOutputResponse>;
  /** A byte range of one stored body field; absent on hosts without it. */
  readTranscriptContent?(
    request: ChatTranscriptContentRequest,
    signal?: AbortSignal,
  ): Promise<ChatTranscriptContentResponse>;
  /** One page of a row's logical blocks; absent on hosts without it. */
  getTranscriptBlocks?(
    request: ChatTranscriptBlocksRequest,
    signal?: AbortSignal,
  ): Promise<ChatTranscriptBlocksPage>;
  readVisual(
    request: ChatVisualReadRequest,
    signal?: AbortSignal,
  ): Promise<ChatVisualReadResponse>;
  /**
   * The stored `attachmentPaths` of one committed user message of a live
   * chat (`attachmentPaths` absent when the scope has no such chat or
   * message), or `unavailable` when the scope is not loaded: the read never
   * loads, migrates or repairs a scope. Absent on hosts without it.
   */
  readMessageAttachmentPaths?(request: {
    projectId: string;
    worktreeId: string;
    chatId: string;
    messageId: string;
  }): Promise<
    | { readonly kind: 'read'; readonly attachmentPaths?: readonly string[] }
    | { readonly kind: 'unavailable' }
  >;
  command(
    request: ChatCommandRequest,
    options?: ChatCommandExecutionOptions,
  ): Promise<ChatCommandResult>;
  subscribe(listener: (event: ChatStateChangedEvent) => void): () => void;
}

/**
 * Measured on-disk footprint of one archived container. Computed in the
 * background after the archive commits (and lazily for archives that predate
 * the measurement), then persisted into the manifest so list reads never
 * walk the archive directory or run Git.
 */
export interface ArchivedContainerDiskUsage {
  /** Bytes of every file under the container directory. */
  filesBytes: number;
  /**
   * Bytes of Git objects reachable from the retained snapshot commits but not
   * from the archive-time comparison base (worktree archives only; `0` for
   * work entries). When one or more repositories cannot be measured, this is
   * the successfully measured lower bound and `gitBytesComplete` is false.
   */
  gitBytes: number;
  /**
   * Whether every repository's Git-object measurement succeeded. Absent on
   * older manifests and treated as incomplete for version-2 archives so the
   * background scheduler retries them.
   */
  gitBytesComplete?: boolean;
  /** `filesBytes + gitBytes`; a lower bound when Git measurement is incomplete. */
  totalBytes: number;
  computedAt: string;
}

/**
 * Versioned metadata persisted with an archived worktree or work entry.
 * Original snapshots and Git reconstruction state remain backend-only and are
 * deliberately omitted from {@link ArchivedContainerSummary} list responses.
 */
export interface ArchivedContainerManifestBase {
  id: string;
  projectId: string;
  name: string;
  /**
   * Explicit user-set worktree label, when one existed. Display rule matches
   * live worktree rows: `label` wins; otherwise `branchName` runs through the
   * branch display-name mapper.
   */
  label?: string;
  createdAt: string;
  archivedAt: string;
  retentionDays: number;
  expiresAt: string;
  /**
   * ISO timestamp of when the user archived the container. While set, the
   * container is an "Archived" item: the retention sweep never purges it and
   * `expiresAt` is ignored. Clearing it turns the container back into a
   * "Deleted" item and recomputes `expiresAt` from that moment, so the full
   * retention window restarts instead of resuming the original timer.
   */
  lockedAt?: string;
  chatCount: number;
  archivedChatCount: number;
  executionCount: number;
  /** A restored destination still has archived pipeline executions to import. */
  executionRestorePending?: boolean;
  branchName?: string;
  workspaceType?: 'single-repo' | 'multi-repo';
  /** Measured after commit; absent until the background measurement lands. */
  diskUsage?: ArchivedContainerDiskUsage;
  /**
   * Limits a retained multi-repository container to restoring only its
   * workspace-root checkout and captured root files. Absent for ordinary and
   * legacy containers, which restore the full configured repository set.
   */
  restoreScope?: 'workspace-root-only';
  originalWorktree?: WorktreeData;
  originalEntry?: CoworkWorkEntryData;
  restoredTo?: {
    kind: ArchivedContainerKind;
    id: string;
    restoredAt: string;
    /** Creation identity used to reject stale or reused restore destinations. */
    createdAt?: string;
  };
}

/** Legacy archive format retained for worktree and work-entry compatibility. */
export interface ArchivedContainerManifestV1 extends ArchivedContainerManifestBase {
  version: 1;
  kind: ArchivedContainerKind;
}

/** Backend-only Git snapshot metadata needed to reconstruct archived diffs. */
export interface ArchivedGitState {
  /** 2 when a repository carries an `attributePolicy` (CAN-6776). */
  version: 1 | 2;
  diffFormatVersion: 1;
  repositories: ArchivedGitRepositoryState[];
}

/**
 * Backend-only repository snapshot metadata. Absolute paths, snapshot object
 * ids, and refs in this shape must never be projected into renderer-facing
 * responses. The archive-time base tip is the sole object id intentionally
 * copied into the explicit renderer-safe base-branch summary.
 */
export interface ArchivedGitRepositoryState {
  repoId: string;
  repoName: string;
  relativePath: string;
  referenceRepoPath: string;
  branchName?: string;
  comparisonBaseBranch?: string;
  /**
   * Tip of `comparisonBaseBranch` at archive time. Unlike
   * `comparisonBaseCommit` (the merge base used for archive diffs), this
   * records the branch ancestry witness used to restore tracked-base state.
   */
  baseBranchCommit?: string;
  comparisonBaseCommit: string;
  headCommit: string;
  indexSnapshotCommit: string;
  worktreeSnapshotCommit: string;
  snapshotRef: string;
  /**
   * CAN-6776: the snapshots were captured with Git reading `.gitattributes`
   * from the empty tree, so every restore and verification must do the same.
   * Omitted: Git's normal attribute lookup (no transforming attribute applied).
   */
  attributePolicy?: ArchivedGitAttributePolicy;
}

export type ArchivedGitAttributePolicy = 'ignore-in-tree-attributes';

/** Renderer-safe base-branch identity captured for one archived repository. */
export type ArchivedGitBaseBranchSummary =
  | {
      repoId: string;
      repoName: string;
      status: 'complete';
      branchName: string;
      /** Branch tip at archive time; intentionally exposed for archive UI. */
      commit: string;
    }
  | {
      repoId: string;
      repoName: string;
      status: 'unavailable';
      /** Present when the configured base name was known but its tip was not. */
      branchName?: string;
    };

/** Renderer-safe aggregate statistics for one archived repository. */
export interface ArchivedGitRepoChangesSummary {
  repoId: string;
  repoName: string;
  fileCount: number;
  insertions: number;
  deletions: number;
}

/** Renderer-safe aggregate Git statistics captured with a version-2 archive. */
export type ArchivedGitChangesSummary =
  | {
      status: 'complete';
      capturedAt: string;
      fileCount: number;
      insertions: number;
      deletions: number;
      repositories: ArchivedGitRepoChangesSummary[];
    }
  | {
      status: 'unavailable';
      capturedAt: string;
    };

/** Immutable pull-request state captured when a worktree is archived. */
export type ArchivedPullRequestState = 'open' | 'draft' | 'closed' | 'merged';

/** Renderer-safe pull-request metadata captured at archive time. */
export interface ArchivedPullRequestMetadata {
  number: number;
  url: string;
  title: string;
  state: ArchivedPullRequestState;
  baseRefName?: string;
  updatedAt: string;
}

/**
 * Pull-request lookup result for one archived Git repository. An explicit
 * `null` distinguishes a confirmed absence from an unavailable lookup.
 */
export type ArchivedPullRequestRepositoryCapture =
  | {
      repoId: string;
      repoName: string;
      status: 'complete';
      pullRequest: ArchivedPullRequestMetadata | null;
    }
  | {
      repoId: string;
      repoName: string;
      status: 'unavailable';
    };

/** Immutable pull-request lookup results captured for every Git repository. */
export interface ArchivedPullRequestCapture {
  capturedAt: string;
  repositories: ArchivedPullRequestRepositoryCapture[];
}

/** Git-aware archive format. Version 2 is valid only for worktrees. */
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

/** Files retained when the original Git checkout cannot be reconstructed. */
export interface ArchivedContainerRecoveryManifest extends ArchivedContainerManifestBase {
  version: 3;
  kind: 'worktree';
  workspaceType: 'single-repo' | 'multi-repo';
  originalWorktree: WorktreeData;
  /** Durable destination identity recorded before files-only installation. */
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

/** Fields explicitly safe to expose in archived-container list/view data. */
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
  /**
   * The archived worktree's generated name, from its original row. Absent for
   * non-worktree containers; readers fall back to `id`.
   */
  worktreeName?: string;
  workspaceType?: 'single-repo' | 'multi-repo';
  diskUsage?: ArchivedContainerDiskUsage;
  /**
   * The entry's observed cost in US dollars, from its sealed cost copy.
   * Absent when no cost was recorded for it.
   */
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

/**
 * Renderer-safe, discriminated archive projection. This explicit union keeps
 * version-specific fields intact while excluding original snapshots and
 * backend-only Git reconstruction state.
 */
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

/** Default and hard bounds for archived changed-file paging. */
export const ARCHIVED_CONTAINER_CHANGES_DEFAULT_PAGE_SIZE = 250;
export const ARCHIVED_CONTAINER_CHANGES_MAX_PAGE_SIZE = 500;
export const ARCHIVED_CONTAINER_CHANGES_MAX_EXPLORABLE_RECORDS = 50_000;

export interface ArchivedContainerListChangesRequest extends ArchivedContainerIdentityRequest {
  /** Opaque cursor bound to the backend's immutable archive fingerprint. */
  cursor?: string;
  /** Defaults to 250 and may not exceed 500. */
  limit?: number;
}

export interface ArchivedContainerListChangesResponse {
  files: ChangedFileInfo[];
  /** Real changed-file count, even when only 50,000 records are explorable. */
  totalCount: number;
  nextCursor: string | null;
  /** True only when totalCount exceeds the 50,000-record exploration cap. */
  truncated: boolean;
}

export interface ArchivedContainerReadChangeDiffRequest extends ArchivedContainerIdentityRequest {
  repoId: string;
  filePath: string;
}

/** Archived file diffs always carry `source: 'combined'` at runtime. */
export type ArchivedContainerReadChangeDiffResponse = ActivityFileDiffResponse;

export type ArchivedContainerRefreshPullRequestsRequest =
  ArchivedContainerIdentityRequest;

/** Live pull-request lookup result for one archived repository. */
export interface ArchivedContainerPullRequestRepoStatus {
  repoId: string;
  repoName: string;
  /**
   * Current GitHub status for the archived branch, or `null` when no pull
   * request could be resolved (no remote, no GitHub remote, no matching PR,
   * or a failed lookup). Callers fall back to the immutable archive-time
   * capture rather than treating `null` as "this PR no longer exists".
   */
  status: PrStatusData | null;
}

/**
 * On-demand refresh of an archived worktree's pull-request state. Unlike the
 * immutable archive-time capture on the summary, this reflects GitHub *now*
 * and is only ever fetched when an archive is opened.
 */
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
  executions: ExecutionSummary[];
  /**
   * Full parsed state per execution id, keyed off `executions[].id`. Shipped
   * with the list so the Pipelines tab renders every row's DAG preview from
   * one IPC round trip instead of a `readExecution` call per row.
   */
  statesById: Record<string, ExecutionState>;
}

export interface ArchivedContainerReadExecutionRequest extends ArchivedContainerIdentityRequest {
  executionId: string;
}

export type ArchivedContainerReadExecutionResponse = ExecutionState;

/** Reuses the existing pipeline report selector with archive identity added. */
export interface ArchivedContainerReadExecutionReportRequest extends ArchivedContainerIdentityRequest {
  executionId: string;
  kind: 'text' | 'json';
}

export interface ArchivedContainerReadExecutionReportResponse {
  content: string;
  filePath: string;
}

/** Reuses the validated pipeline step-log selector with archive identity added. */
export interface ArchivedContainerReadExecutionStepLogRequest extends StepLogLocator {
  projectId: string;
  containerId: string;
}

export interface ArchivedContainerReadExecutionStepLogResponse {
  lines: string[];
}

export type ArchivedContainerListAttachmentsRequest =
  ArchivedContainerIdentityRequest;

export interface ArchivedContainerListAttachmentsResponse {
  /** `absolutePath` points into the archive capture, so preview/reveal work. */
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
  /** Skip the purge when the manifest is Archived by the time the lock is held. */
  onlyIfDeleted?: boolean;
}

export interface ArchivedContainerDeleteResponse {
  deleted: boolean;
}

export interface ArchivedContainerSetLockedRequest extends ArchivedContainerIdentityRequest {
  locked: boolean;
}

/** The updated summary after the lock mutation commits. */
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
  /** Omitted clears the local override; null explicitly disables source. */
  startPage?: ProjectStartPage | null;
}

export interface SetWorkspacePrivateMemoryRequest {
  workspaceId: string;
  /** Real cowork id when an older caller supplies the standalone sentinel. */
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

/** Main-process archive mutation notification. */
export interface ArchivedContainersChangedEvent {
  workspaceId: string;
}

/** Renderer-facing archive transport exposed on `window.api.archivedContainers`. */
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
  /** Chat IDs that have an active session running in the main process. */
  activeChatIds: string[];
  /**
   * Diagnostic details for matching main-process chat sessions.
   *
   * Typed as optional to preserve backward compatibility with the renderer's
   * existing defensive `sessions ?? []` handling, but the main-process
   * `activeSessions` IPC handler always populates this field with one entry
   * per live session registered with the session manager — including idle
   * (between-turn) sessions where `turnActive === false`. Renderer code
   * should treat `undefined` and `[]` as equivalent.
   */
  sessions?: ChatActiveSessionInfo[];
}

/**
 * When a live session applies a model or thinking-level change: at once
 * (`live`), or only from the next turn it starts (`next_turn`), so a running
 * turn keeps the settings it started with.
 */
export interface ChatSessionSettingApplication {
  model: 'live' | 'next_turn';
  thinkingLevel: 'live' | 'next_turn';
}

/** A model and thinking level a session turn runs with. */
export interface ChatSessionTurnSettings {
  model?: ChatModel;
  thinkingLevel?: ThinkingLevel;
}

export interface ChatActiveSessionInfo {
  chatId: string;
  /** Project ID parsed from the main-process session key. */
  projectId: string;
  /** Worktree ID parsed from the main-process session key. */
  worktreeId: string;
  providerType: AgentProviderType;
  executionHarness?: ModelHarness;
  model?: ChatModel;
  turnActive: boolean;
  createdAt: number;
  lastActivityAt: number;
  turnStartedAt?: number;
  /** Active processing time for the current turn, excluding input pauses. */
  turnElapsedMs?: number;
  turnCount: number;
  pendingMessageCount: number;
  activeBackgroundTaskCount?: number;
  lastEventType?: string;
  /** Declared by sessions whose setters do not apply at once; see the type. */
  settingApplication?: ChatSessionSettingApplication;
  /**
   * The settings the running turn applied, while a turn runs. With a
   * `next_turn` declaration, a chat whose selected model or thinking level
   * differs has that change pending until the next turn.
   */
  turnSettings?: ChatSessionTurnSettings;
}

export interface ChatApi {
  /** Read the main-owned canonical state for one project/worktree scope. */
  getState(req: ChatGetStateRequest): Promise<ChatStateSnapshot>;
  searchTranscript(
    req: ChatTranscriptSearchRequest,
  ): Promise<ChatTranscriptSearchResult>;
  cancelTranscriptSearch(requestId: string): Promise<void>;
  getTranscriptPage(req: ChatTranscriptPageRequest): Promise<TranscriptPage>;
  readToolOutput(req: ChatToolOutputRequest): Promise<ChatToolOutputResponse>;
  cancelToolOutput(req: ChatToolOutputCancelRequest): Promise<void>;
  /** Read one raw byte range of a promoted visual, base64 encoded. */
  readVisual(req: ChatVisualReadRequest): Promise<ChatVisualReadResult>;
  /** Submit one validated, idempotent user-intent command. */
  command(req: ChatCommandRequest): Promise<ChatCommandResult>;
  /** Subscribe to materialized committed revisions. */
  onStateChanged(cb: (event: ChatStateChangedEvent) => void): () => void;
  /** Replace this window's declaration of the scopes it tracks. */
  setStateScopes(declaration: ChatStateScopesDeclaration): Promise<void>;
  /** Replace this window's declaration of the chats it shows. */
  setInterest(declaration: ChatInterestDeclaration): Promise<void>;
  sendMessage(req: ChatSendMessageRequest): Promise<ChatSendMessageResult>;
  editQueuedMessage(req: ChatQueueEditRequest): Promise<void>;
  cancelQueuedMessage(req: ChatQueueEntryRequest): Promise<void>;
  forceQueuedMessage(req: ChatQueueForceRequest): Promise<void>;
  setQueuedMessageEditLock(req: ChatQueueSetEditLockRequest): Promise<void>;
  getChatQueueSnapshot(
    req: ChatQueueSnapshotRequest,
  ): Promise<ChatQueueUpdatedEvent[]>;
  onChatQueueUpdated(cb: (event: ChatQueueUpdatedEvent) => void): () => void;
  cancel(req: ChatCancelRequest): Promise<ChatCancelResult>;
  /** The live session's context-window breakdown; null without one. */
  getContextUsage(
    req: ChatContextUsageRequest,
  ): Promise<ChatContextUsageBreakdown | null>;
  resumeStoppedTurn(
    req: ChatResumeStoppedTurnRequest,
  ): Promise<ChatResumeStoppedTurnResult>;
  destroySession(req: ChatCancelRequest): Promise<void>;
  /**
   * Stop an in-flight transient-retry cycle for a chat. Dismissing the banner
   * cancels the auto-retry process (it does not merely hide the banner).
   */
  cancelTransientRetry(req: ChatCancelRequest): Promise<void>;
  /** Load retry cycles that were already active before this renderer loaded. */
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
  /** Journal-flush and checkpoint a scope's main-owned canonical state. */
  flushScope(req: ChatFlushScopeRequest): Promise<void>;
  /** Fork every open tab of a source worktree into a new destination. */
  forkOpenWorktreeTabs(
    req: ChatForkOpenWorktreeTabsRequest,
  ): Promise<ChatForkOpenWorktreeTabsResponse>;
  /** Migrate a worktree's canonical tabs into an ad-hoc workspace. */
  adhocMigrateTabs(
    req: ChatAdhocMigrateTabsRequest,
  ): Promise<ChatAdhocMigrateTabsResponse>;
  /**
   * Archive a chat tab. Returns the full updated summary list (newest-first) so
   * the renderer can set its archive state directly without a follow-up
   * `loadArchives`.
   */
  archiveTab(req: ChatArchiveTabRequest): Promise<ArchivedChatSummary[]>;
  /** Load the archive summary list for a worktree (newest-first). */
  loadArchives(req: ChatLoadArchivesRequest): Promise<ArchivedChatSummary[]>;
  /** Non-destructive read of an archived chat's full tab (Summarize flow). */
  readArchive(req: ChatReadArchiveRequest): Promise<ChatReadArchiveResponse>;
  /** Restore an archived chat: returns its full tab and removes the entry. */
  restoreArchive(
    req: ChatRestoreArchiveRequest,
  ): Promise<ChatRestoreArchiveResponse>;
  /** Mark a single archived chat read; returns the updated summary list. */
  markArchiveRead(
    req: ChatMarkArchiveReadRequest,
  ): Promise<ArchivedChatSummary[]>;
  /** Mark every archived chat in a worktree read; returns the updated list. */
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
  /** Local window only: never tunneled to remote control or hosted agents. */
  submitSecretRequest(
    req: SecretRequestSubmitRequest,
  ): Promise<SecretRequestSettleResponse>;
  declineSecretRequest(
    req: SecretRequestDeclineRequest,
  ): Promise<SecretRequestSettleResponse>;
  /** The Secrets chip: the chat's held secrets, metadata only. */
  listAgentSecrets(
    req: AgentSecretsChatScope,
  ): Promise<AgentSecretsListResponse>;
  /** The Secrets chip's Revoke. */
  revokeAgentSecret(
    req: AgentSecretRevokeRequest,
  ): Promise<AgentSecretsActionResponse>;
  /** Codex's Restart to apply. */
  restartForAgentSecrets(
    req: AgentSecretsChatScope,
  ): Promise<AgentSecretsActionResponse>;
  /** A chat's secrets or ambient status changed; refetch its list. */
  onAgentSecretsChanged(
    callback: (scope: AgentSecretsChatScope) => void,
  ): () => void;
  /** The paste guard's "Send as secret": keeps a pasted value for the chat. */
  storePastedAgentSecret(
    req: AgentSecretStorePastedRequest,
  ): Promise<AgentSecretsActionResponse>;
  onPlanExitRequest(cb: (event: PlanExitRequestEvent) => void): () => void;
  approvePlanExit(req: PlanExitApproveRequest): Promise<void>;
  denyPlanExit(req: PlanExitDenyRequest): Promise<void>;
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
  // -------------------------------------------------------------------------
  // Deferred-tools reload surface (SearchDeferredTools / LoadDeferredTools).
  //
  // Placement decision: `reloadWindow()` lives on the top-level `CanopyApi`,
  // but these calls are CHAT-SCOPED — every one carries a
  // `(projectId, worktreeId, chatId)` scope key plus the originating Load
  // tool-call id — so the whole reload surface lives here on `ChatApi` rather
  // than being split across two interfaces.
  // -------------------------------------------------------------------------
  /**
   * Begin the deferred-tools reload lifecycle after a Load returned
   * `success` / `partial_success`. Idempotent by `requestId`; a stale or
   * mismatched id is rejected without mutating another tab.
   */
  beginDeferredToolsReload(
    req: DeferredToolsReloadBeginRequest,
  ): Promise<DeferredToolsReloadAck>;
  /**
   * Finish the reload: hand the backend the resume settings (including the
   * pre-`updatePlugins` `sdkSessionId`) and the original user message id to
   * reuse for the hidden continuation. Idempotent by `requestId`.
   */
  finishDeferredToolsReload(
    req: DeferredToolsReloadFinishRequest,
  ): Promise<DeferredToolsReloadAck>;
  /** Cancel an in-flight reload. Idempotent by `requestId`. */
  cancelDeferredToolsReload(
    req: DeferredToolsReloadCancelRequest,
  ): Promise<DeferredToolsReloadAck>;
  /**
   * Subscribe to main → renderer reload lifecycle events. Follows the
   * `onChatEvent(...)` disposer pattern; returns an unsubscribe function.
   */
  onDeferredToolsReloadEvent(
    cb: (event: DeferredToolsReloadEvent) => void,
  ): () => void;
}

export type ChatSendMessageDisposition = 'dispatched' | 'already_accepted';

// ---------------------------------------------------------------------------
// Tool-approval prompt types
// ---------------------------------------------------------------------------

export {
  APPROVAL_FILE_CHANGE_MAX_CHARS,
  type ApprovalFileChange,
  type ApprovalPromptDecision,
  type ApprovalRequestDetails,
} from '@canopy/protocol/approvals';

/** This value is never part of ApprovalPromptDecision or any persisted event. */
export interface ApprovalSecretInputRequest {
  requestId: string;
  projectId: string;
  worktreeId: string;
  chatId: string;
  bindingId: string;
  secret: string;
  /**
   * The `policyRevision` of the card being answered (CAN-4129). A secret is
   * the card's allow, so it needs the current revision too.
   */
  policyRevision?: number;
}

export interface ApprovalRespondRequest {
  requestId: string;
  projectId: string;
  worktreeId: string;
  chatId: string;
  decision: ApprovalPromptDecision;
  /**
   * The `policyRevision` of the card being answered (CAN-4129). An allow
   * without the current revision is refused.
   */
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

/**
 * A pending approval prompt was resolved by the main process without the user
 * answering it, because they widened the chat's approval mode while the card
 * was on screen and the new mode would not have asked (CAN-3083).
 *
 * Deliberately *not* `approval:cancelled`: both producers of that event reject
 * the pending promise, so the provider is told the tool was denied. Reusing it
 * here would contradict what the provider was actually told.
 *
 * Carries the full chat identity so the renderer can place the resolution on
 * the right tab even if it has already dropped its own pending entry.
 *
 * A mode change may only ever *release* a pending prompt. It never auto-denies,
 * so there is no denying counterpart to this event.
 */
export interface ApprovalAutoResolvedEvent {
  requestId: string;
  projectId: string;
  worktreeId: string;
  chatId: string;
  reason: 'mode-change';
  mode: ApprovalMode;
  previousMode?: ApprovalMode;
  /**
   * The system message main already committed for this resolution. Main mints
   * the id, so grafting it is idempotent: a later hydrate that already carries
   * the message is a no-op. Absent when the batch committed no message.
   */
  resolutionMessage?: PersistedChatMessage;
}

export interface ApprovalModeSetRequest {
  projectId: string;
  worktreeId: string;
  chatId: string;
  mode: ApprovalMode;
  previousMode?: ApprovalMode;
}

/**
 * Requests the effective approval-mode default for a project/workspace,
 * resolved server-side through the same chain as
 * `resolveApprovalMode`/`surfaceForChat` minus the tab/hook tiers (those only
 * exist once a specific chat turn is being sent). Used by the renderer to
 * seed a new chat tab's `ApprovalModePicker` and as the send-time fallback
 * when a tab has no explicit `approvalMode` override.
 */
export interface ApprovalResolvedDefaultRequest {
  projectId: string;
  /**
   * Scope key for synthetic Code Review / Plan Explore chat projects. The
   * main process uses it to resolve the real owning workspace.
   */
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
  setMode(req: ApprovalModeSetRequest): Promise<void>;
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

/** The Cursor account the managed runtime is signed in as. */
export interface CursorAccount {
  /** Empty when the CLI reports no email, or one that is not a plain address. */
  email: string;
}
/**
 * What the panel showed when the user acted. `change` may sign the shared
 * credential store out; `sign-in` promises it will not, so the main process
 * refuses rather than signing out when the runtime disagrees.
 */
export type CursorAccountIntent = 'change' | 'sign-in';
/**
 * What the app calling Cursor Connect or Change account can do, sent after
 * the call's own arguments. `signInLink`: it shows the progress status's
 * `signInUrl`, so a computer it controls may sign in without opening its own
 * browser (CAN-6718). Older apps send nothing.
 */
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
  /** Pinned archive size in bytes, present when this platform has an artifact. */
  archiveBytes?: number;
  /**
   * Present only on results that probed the CLI (Connect, Change account);
   * the cheap status read never runs the runtime.
   */
  account?: CursorAccount | null;
  /**
   * The Cursor sign-in link, on `signing-in` progress of a sign-in another
   * computer started through Remote Control. That computer opens it in its
   * own browser; this computer's browser is not opened.
   */
  signInUrl?: string;
}
export interface CursorConnectionApi {
  listModels(): Promise<CursorModelEntry[]>;
  status(): Promise<CursorConnectionStatus>;
  connect(): Promise<CursorConnectionStatus>;
  cancel(): Promise<void>;
  disconnect(): Promise<void>;
  /** Verifies the installed runtime and reads its signed-in account, if any. */
  account(): Promise<CursorAccount | null>;
  /**
   * Runs the same browser sign-in as Connect. `change` signs the shared Cursor
   * credential store out first; `sign-in` — used after a cancelled change —
   * takes nothing away.
   */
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

/**
 * The metadata a settled secret request records as its answer, in the
 * answer's `freeformText` as JSON. Names and states only, never a value.
 */
export interface McpSecretRequestOutcome {
  action: 'provide' | 'decline';
  secrets: Array<{
    name: string;
    state: 'provided' | 'skipped';
    source?: 'entered' | 'chat';
  }>;
}

/** Renderer → main, local window only: the person's values for a request. */
export interface SecretRequestSubmitRequest {
  requestId: string;
  /** Entered values by name; each 1..16384 characters. */
  values: Record<string, string>;
  /** Held names the person chose to keep using. */
  useHeld: string[];
}

export interface SecretRequestDeclineRequest {
  requestId: string;
}

export interface SecretRequestSettleResponse {
  accepted: boolean;
  /** Why the submission was refused, safe to show. Never echoes a value. */
  error?: string;
  /** Set when the request can no longer take any answer. */
  reason?: 'ended' | 'answered';
}

/** One chat, for the Secrets chip's channels. */
export interface AgentSecretsChatScope {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

/** One held secret as the Secrets chip shows it. Never a value. */
export interface AgentSecretSummary {
  name: string;
  /** `chat` in v1; `project` with saved secrets (phase 2). */
  scope: 'chat' | 'project';
  createdAt: number;
  expiresAt: number;
  lastUsedAt?: number;
  /** `session` when the value stays in memory for this app session only. */
  storage: 'encrypted' | 'session';
}

/**
 * What the chat's own commands get in Full access:
 * - `live`: held secrets are in their environment now.
 * - `restart`: Codex started before the chat's current secrets; Restart to
 *   apply.
 * - `restart-pending`: a restart happens once the chat is idle, or at its
 *   next message.
 * - `off`: not in Full access; only the tools give secrets to commands.
 * - `none`: nothing to report (no provider process yet, or a provider with
 *   no live environment).
 */
export type AgentSecretsAmbientStatus =
  | 'live'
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
  /** Safe to show. */
  error?: string;
}

/**
 * The composer's paste guard "Send as secret": a pasted value kept as a
 * chat secret under `name`. Local window only, never tunneled.
 */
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
  /**
   * Optional deterministic correlation id used by providers that can supply
   * a `tool_use` id alongside the IPC event. When present, the renderer
   * copies this onto the stored `PendingQuestion` so it can match the card
   * to the eventual `tool_use` block by exact id. When set, it must equal
   * that block's id: a record with a different id never falls back to the
   * ordered-question-text match, so its card would not settle.
   *
   * Notes:
   *  - Codex paths (dynamic `canopy_ask_user_question` and built-in
   *    `request_user_input`) MUST set this to `codex-<callId>` /
   *    `codex-<itemId>` respectively.
   *  - Claude MCP path omits this because the Claude Agent SDK does not
   *    expose `tool_use_id` inside the `tool()` handler's `extra` arg.
   *  - The IPC `requestId` remains the authoritative lookup key; do not
   *    back-derive `toolUseId` from `requestId`.
   */
  toolUseId?: string;
}

export interface McpAnswerUserRequest {
  requestId: string;
  answers: McpQuestionAnswer[];
}

export interface McpAnswerUserResponse {
  accepted: boolean;
}

export interface McpDismissUserRequest {
  requestId: string;
}

export interface McpExpireAskUserEvent {
  requestId: string;
}

// ---------------------------------------------------------------------------
// Plan mode types
// ---------------------------------------------------------------------------

export interface PlanExitRequestEvent {
  /** Reject completions from a turn superseded by a later user message. */
  turnUserMessageId?: string;
  requestId: string;
  projectId: string;
  worktreeId: string;
  chatId: string;
  toolInput: Record<string, unknown>;
  source?: AgentProviderType;
  reviewMode?: 'manual' | 'proposal';
  planId?: string;
  revisionNumber?: number;
  pendingSystemInstructions?: PendingSystemInstruction[];
}

export interface PlanExitApproveRequest {
  requestId: string;
}

export interface PlanExitDenyRequest {
  requestId: string;
}

/**
 * Why a plan-file instruction is built: `authored-plan` for a plan the agent
 * itself prepared (ExitPlanMode, Codex plan tracking), `active-plan` for the
 * plan the user has open while chatting.
 */
export type PlanFileInstructionPurpose = 'authored-plan' | 'active-plan';

export interface PreparePlanFileSystemInstructionRequest {
  projectId: string;
  worktreeId: string;
  planId: string;
  /** Defaults to `authored-plan`. */
  purpose?: PlanFileInstructionPurpose;
  /** An older revision on screen (`active-plan` only). */
  viewedRevisionNumber?: number;
}

export interface PreparePlanFileSystemInstructionResponse {
  instruction?: PendingSystemInstruction;
}

export interface TrackedPlanRevisionData {
  /** Canonical proposal event identity, retained to reconcile projection retries. */
  proposalRequestId?: string;
  revisionNumber: number;
  content: string;
  source: TrackedPlanSource;
  reviewStatus: TrackedPlanReviewStatus;
  createdAt: string;
  approvedAt?: string;
  dismissedAt?: string;
}

/**
 * Sync lifecycle of a tracked plan's cloud copy. Local-only metadata; not part
 * of any shared-plan DTO.
 */
export type TrackedPlanShareSyncStatus =
  | 'pending'
  | 'syncing'
  | 'synced'
  | 'error';

/**
 * Link/sync metadata persisted on a local tracked plan so the local copy can
 * link to and keep its Canopy Cloud server copy revised. Stored locally only
 * (never sent as part of a shared-plan DTO).
 */
export interface TrackedPlanShareState {
  /** Canopy Cloud server id the plan was shared to. */
  serverId: string;
  /** Server-generated external id of the shared-plan copy. */
  remoteId: string;
  shareScope: 'private' | 'team' | 'organization';
  /** Team target id for team-owned shares, retained for 404 recreate recovery. */
  teamId?: string;
  /** Organization target id for organization-owned shares, retained for 404 recreate recovery. */
  organizationId?: string;
  syncStatus: TrackedPlanShareSyncStatus;
  lastSyncedAt?: string;
  lastSyncedLocalRevisionNumber?: number;
  lastSyncedRemoteRevisionNumber?: number;
  lastSyncedSnapshotHash?: string;
  lastSyncError?: string;
}

/**
 * `tracked-plans:list-with-skipped`: a worktree's plans, and how many stored
 * records weren't listed because they couldn't be read or typed (CAN-6666),
 * so the Plans view can tell the person.
 */
export interface TrackedPlanListWithSkippedResult {
  plans: TrackedPlanData[];
  /** Absent when every stored record was listed. */
  skipped?: number;
}

export interface TrackedPlanData {
  id: string;
  projectId: string;
  worktreeId: string;
  source: TrackedPlanSource;
  /** Canonical chat identity for recovering implicit Cursor proposal projection. */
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
  /** Generated, derived diagram artifacts keyed by source revision. */
  diagrams?: PlanDiagramArtifacts;
  /** Persistent comment threads on the plan document. */
  commentThreads?: PlanCommentThread[];
  /** Which actor produced the latest content. */
  lastEditSource?: PlanEditSource;
  /**
   * Repo-relative path of the originating file for `imported`/`detected`
   * plans. Absent for agent/pipeline plans. For `detected` plans this is half
   * of the dedup key (`sourceRepoId` + `sourceFilePath`).
   */
  sourceFilePath?: string;
  /**
   * Repo id the source file lives in (`WORKSPACE_ROOT_REPO_ID` for the
   * workspace-root repo). Absent for agent/pipeline plans.
   */
  sourceRepoId?: string;
  /**
   * Cloud share link/sync metadata. Absent until the plan is shared.
   * Backward-compatible optional data: plan JSON files written before this
   * field existed (and `TrackedPlansFile.version` 1) must still load.
   */
  share?: TrackedPlanShareState;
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
  /**
   * Optional source path for non-UI callers. Agent-facing callers must provide
   * a worktree-relative path; absolute paths are only accepted by the native
   * Browse dialog branch. When omitted, the desktop import handler opens the
   * native file picker.
   */
  filePath?: string;
  /**
   * Repo the source file lives in. `WORKSPACE_ROOT_REPO_ID` and the detection
   * sentinel `'__worktree__'` both resolve to the worktree root. Non-dialog
   * imports must provide this field. Absolute `filePath` values ignore it.
   */
  repoId?: string;
  initiationSource?: UsageInitiationSource;
  /** The host tells this chat on its next turn that the plan is tracked (CAN-9225). */
  originChatId?: string;
  /** The file is already tracked as this plan: only tell `originChatId`. */
  alreadyTrackedPlanId?: string;
}

export interface ImportTrackedPlanResponse {
  plan: TrackedPlanData | null;
  /**
   * Canopy-managed JSON file that persists tracked plans for the target
   * worktree.
   */
  trackedPlanFilePath: string;
}

export type DetectedPlanStatus = 'detected' | 'dismissed' | 'imported';

export interface DetectedPlanEntry {
  id: string;
  sourceRepoId: string;
  /** Repo-relative POSIX path. With sourceRepoId this is the dedup key. */
  sourceFilePath: string;
  status: DetectedPlanStatus;
  /** Banner acknowledgement, independent of status. */
  bannerSeen: boolean;
  /** Chat tab the detection originated in. */
  detectedInChatId: string;
  detectedAt: string;
  /** Set once imported; links to the created tracked plan. */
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

/**
 * Renderer ⇄ main request to pull a shared plan's latest comment threads from
 * Canopy Cloud and merge web-authored comments back into the local store
 * (CAN-393). Handled on `IPC_CHANNELS.trackedPlansRefreshComments`.
 */
export type RefreshTrackedPlanCommentsRequest = TrackedPlanGetRequest;

/**
 * Renderer → main lease telling the plan-file sync service that a plan view is
 * (or is no longer) visible, so the plan's working file is checked for agent
 * edits while someone looks at it. `consumerId` identifies one view within
 * the sending window. Handled on `IPC_CHANNELS.trackedPlansFileVisibility`.
 */
export interface TrackedPlanFileVisibilityRequest {
  projectId: string;
  worktreeId: string;
  planId: string;
  consumerId: string;
  visible: boolean;
}

/**
 * Renderer ⇄ main request to share a tracked plan to Canopy Cloud (and to
 * re-sync the cloud copy on subsequent calls). The handler that listens on
 * `IPC_CHANNELS.trackedPlansShare` is implemented in the Backend plan.
 */
export interface ShareTrackedPlanRequest extends TrackedPlanGetRequest {
  shareScope?: 'private' | 'team' | 'organization';
  teamId?: string;
  organizationId?: string;
}

/**
 * Renderer ⇄ main request to stop sharing a tracked plan (CAN-5904): delete
 * the cloud copy and clear the local `share`. Handled on
 * `IPC_CHANNELS.trackedPlansUnshare`; the answer is a
 * `ShareOperationResult<TrackedPlanData | null>` whose plan has no `share`.
 */
export type UnshareTrackedPlanRequest = TrackedPlanGetRequest;

export interface ShareTrackedPlanResponse {
  /** The updated local plan (now carrying `share` metadata), or null. */
  plan: TrackedPlanData | null;
}

/**
 * Renderer ⇄ main request to explicitly share a finished agent session as a
 * run to Canopy Cloud (CAN-395). Handled on `IPC_CHANNELS.runsShare`. The
 * explicit click is its own consent: sharing proceeds even when ambient
 * telemetry sync is Off, ingesting the referenced turns/plans on demand at
 * USER/owner scope first. Importable snapshot transfer uses session exports.
 */
export interface ShareRunRequest {
  projectId: string;
  worktreeId: string;
  chatId: string;
  shareScope?: RunShareScope;
  teamId?: string;
  organizationId?: string;
  /** Main-process background refreshes preserve the server-side audience. */
  preserveExistingOwner?: boolean;
}

/**
 * Why a session cannot be shared. Distinguishes an expected, permanent "there
 * is nothing to share" outcome from a transport/auth failure, so the UI can
 * explain it instead of showing a generic error the user can only retry.
 *
 * `no-activity` — the session has no finished audit entries. A run is assembled
 * from observability audit data, not from the persisted transcript, so a chat
 * whose entries have aged out of the `auditRetentionDays` window can no longer
 * be shared even though its messages are still on disk.
 *
 * `blocked-by-org-policy` — an organization the user belongs to prohibits the
 * data a shared run carries (`transcripts`, or the `metadata` envelope the run
 * rows need). Run sharing deliberately bypasses the ambient sharing gate, so
 * without this it would be a one-click bypass of an org's data-sharing policy.
 * Also permanent from the user's side: only an org admin can lift it.
 */
export type ShareRunBlockedReason =
  | 'no-activity'
  | 'blocked-by-org-policy'
  /**
   * The target org lost the `teams` capability (CAN-2311). Deliberately NOT
   * folded into `blocked-by-org-policy`: that reason renders "sharing that data
   * is blocked by {org}... only an organization admin can change this", which
   * is false here. The org has no data-sharing prohibition, its subscription
   * lapsed, and the remedy is to pay rather than to change a policy setting.
   */
  | 'blocked-by-org-billing';

/**
 * Result of a run share. `externalId` is the created `SharedRun.externalId`;
 * `null` when the session could not be shared, in which case `reason` says why.
 */
export interface ShareRunResponse {
  externalId: string | null;
  /** Set whenever `externalId` is `null`. */
  reason?: ShareRunBlockedReason;
  /** Retention window governing `no-activity`, for the explanation copy. */
  auditRetentionDays?: number;
  /**
   * Names of the organizations behind a `blocked-by-org-policy` or
   * `blocked-by-org-billing` reason, so the UI can say who blocked it instead
   * of showing an unattributable refusal.
   */
  blockedByOrganizationNames?: string[];
}

/**
 * Renderer ⇄ main request asking whether a session can be shared at all,
 * handled on `IPC_CHANNELS.runsShareEligibility`. The share modal probes this
 * on open so an unshareable session is explained up front rather than after the
 * user picks an audience and clicks Share.
 */
export interface ShareRunEligibilityRequest {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

/** Result of an eligibility probe. `reason` is set when `shareable` is false. */
export interface ShareRunEligibilityResponse {
  shareable: boolean;
  reason?: ShareRunBlockedReason;
  auditRetentionDays: number;
  /**
   * Names of the organizations behind a `blocked-by-org-policy` reason. Lets
   * the Share affordance render disabled with an explanation naming the org
   * rather than a generic "unavailable".
   */
  blockedByOrganizationNames?: string[];
}

/**
 * Renderer ⇄ main request to unshare (delete) a previously shared run
 * (CAN-395). Handled on `IPC_CHANNELS.runsUnshare`. Keyed by the session
 * identity so main recomputes the deterministic idempotency key rather than
 * trusting a locally-persisted `externalId` that may be stale.
 */
export interface UnshareRunRequest {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

/** Result of an unshare. `unshared` is true when the grant was removed. */
export interface UnshareRunResponse {
  unshared: boolean;
}

// ---------------------------------------------------------------------------
// Shared-run comments (CAN-397).
//
// Comments are server-authoritative: there is no desktop-local comment store
// and no merge algorithm. These channels project core.publication.comment.*
// (CAN-4169), which answers the comment state built from the server's run
// detail, without its transcript, messages, diff or plans.
// ---------------------------------------------------------------------------

/** Identifies the shared chat a comment operation targets. */
export interface RunCommentSessionRef {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

/** Request for `IPC_CHANNELS.runsCommentsList`. */
export type ListRunCommentsRequest = RunCommentSessionRef;

/**
 * Result of a comment read. `comments` is `null` when the chat is not shared
 * or the connected Canopy Cloud does not advertise `run-comments-v1`, which
 * degrade to "no comments" rather than an error, so an older server never
 * breaks the chat UI.
 */
export type ListRunCommentsResponse = PublicationCommentListResult;

/** Request for `IPC_CHANNELS.runsCommentsCreate`. */
export interface CreateRunCommentThreadRequest extends RunCommentSessionRef {
  body: string;
  /** Defaults to a whole-run thread when omitted. */
  anchor?: SharedRunCommentAnchor;
}

/** Request for `IPC_CHANNELS.runsCommentsReply`. */
export interface ReplyRunCommentThreadRequest extends RunCommentSessionRef {
  threadId: string;
  body: string;
}

/** Request for `IPC_CHANNELS.runsCommentsSetStatus`. */
export interface SetRunCommentThreadStatusRequest extends RunCommentSessionRef {
  threadId: string;
  status: SharedRunCommentThreadStatus;
}

/** Result of any comment mutation: the fresh server-authoritative comments. */
export type RunCommentMutationResponse = PublicationCommentMutationResult;

/** Request for `IPC_CHANNELS.runsCommentsMarkSeen`. */
export interface MarkRunCommentsSeenRequest extends RunCommentSessionRef {
  /** Revision the user has now seen; clamped to the last polled value. */
  commentRevision: number;
}

/** Result of marking comments seen: the cleared unread state. */
export interface MarkRunCommentsSeenResponse {
  lastSeenCommentRevision: number;
  unreadCommentCount: number;
}

/**
 * Payload of `IPC_CHANNELS.runsCommentsUpdated`, emitted by the main-process
 * poller when a shared run's `commentRevision` advances past the last-seen
 * value for that run.
 */
export interface RunCommentsUpdatedEvent extends RunCommentSessionRef {
  /** `SharedRun.externalId` of the run whose comments changed. */
  externalId: string;
  /** Server comment revision observed on this poll. */
  commentRevision: number;
  /** Revision the user had already seen before this poll. */
  lastSeenCommentRevision: number;
  /** Comments added since the last seen revision, for the unread badge. */
  unreadCommentCount: number;
  /**
   * Whether every new comment was authored by the signed-in user (e.g. a reply
   * the user just posted from the web). Consumers must not notify in that case.
   */
  ownCommentsOnly: boolean;
}

/** Preload API surface for sharing finished agent sessions as runs (CAN-395). */
export interface RunsApi {
  share(
    request: ShareRunRequest,
  ): Promise<ShareOperationResult<ShareRunResponse>>;
  unshare(request: UnshareRunRequest): Promise<UnshareRunResponse>;
  /** Whether this session has shareable activity, probed before sharing. */
  checkShareEligibility(
    request: ShareRunEligibilityRequest,
  ): Promise<ShareRunEligibilityResponse>;
  /** Read the server-authoritative comment threads for a shared chat. */
  listComments(
    request: ListRunCommentsRequest,
  ): Promise<ListRunCommentsResponse>;
  createCommentThread(
    request: CreateRunCommentThreadRequest,
  ): Promise<RunCommentMutationResponse>;
  replyToCommentThread(
    request: ReplyRunCommentThreadRequest,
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

/** Which invite audiences the current account can use for this container. */
export type SharedContainerAudienceAvailability = Record<
  SharedContainerInviteAudience,
  boolean
>;

export interface SharedContainerLinkAvailability {
  anyone: boolean;
  organization: boolean;
}

/** Why Public is offered but not usable for this container. */
export type SharedContainerPublicAudienceBlockedReason =
  | 'external-sharing-disabled'
  | 'feature-disabled';

export interface SharedContainerTargetRequest {
  projectId: string;
  worktreeId: string;
  /**
   * Organization the container belongs to. Absent means a personal container
   * (owned by the user, not an organization), which only Public can create.
   */
  organizationId?: string;
  containerType: SharedContainerType;
  /** Audience the author picked; decides personal vs org ownership. */
  audience?: SharedContainerInviteAudience;
}

export type SharedContainerEligibilityRequest = SharedContainerTargetRequest;

/**
 * Why a worktree's Git state cannot be made shareable by a safe, ordinary
 * push. Each value maps to one concise renderer explanation; none of them
 * offers the Push to GitHub recovery action.
 */
export type SharedContainerGithubBlockedReason =
  | 'no-repositories'
  | 'missing-origin'
  | 'non-github-origin'
  | 'no-branch'
  | 'no-head'
  | 'diverged'
  | 'unavailable';

/**
 * Classified GitHub readiness for a code worktree.
 *
 * `push-required` is the ONLY state that authorizes the one-click recovery:
 * a normal, non-force `git push` of the existing HEAD to the same-named
 * `origin` branch fixes it. Everything else is `blocked` and receives
 * guidance instead of a button.
 */
export type SharedContainerGithubReadiness =
  | { status: 'ready' }
  | { status: 'push-required' }
  | { status: 'blocked'; reason: SharedContainerGithubBlockedReason };

export type SharedContainerPrepareGithubRequest = SharedContainerTargetRequest;

/**
 * Result of the one-click recovery. `failed` is a bounded, retryable
 * transport/authentication outcome: raw Git output and remote credentials
 * never reach the renderer.
 */
export type SharedContainerPrepareGithubResponse =
  | { status: 'ready' }
  | {
      status: 'blocked';
      readiness: Extract<SharedContainerGithubReadiness, { status: 'blocked' }>;
    }
  | { status: 'failed' };

export interface SharedContainerEligibilityResponse {
  eligible: boolean;
  reason?: SharedContainerBlockedReason;
  blockedByOrganizationNames?: string[];
  /** Server `Worktree.externalId`; present only after metadata sync exists. */
  serverWorktreeExternalId?: string;
  /**
   * Structured detail accompanying `reason: 'github-not-ready'`. Optional so
   * older or partial responses stay valid; consumers must treat an absent
   * value as `blocked/unavailable` rather than assuming a push can help.
   */
  githubReadiness?: SharedContainerGithubReadiness;
  /**
   * Audiences the invite modal offers for this container. Unavailable ones are
   * rendered disabled, never hidden. Absent from older main processes, which
   * the renderer reads as "Team and Organization only".
   */
  audiences?: SharedContainerAudienceAvailability;
  /** Capability-link audiences available for this container. */
  link?: SharedContainerLinkAvailability;
  /** Set when `audiences.public` is false while external sharing is offered. */
  publicBlockedReason?: SharedContainerPublicAudienceBlockedReason;
  /**
   * Organization that owns (or will own) this container. Fixed by an
   * org-owned workspace or an existing anchor; absent for a personal
   * container. The renderer sends this back as `organizationId`.
   */
  ownerOrganizationId?: string;
  /**
   * True when ownership is already fixed (org-owned workspace or existing
   * sync anchor), so the modal must not offer an organization picker.
   */
  ownerFixed?: boolean;
}

export interface SharedContainerFileScope {
  /** Legacy Cowork allowlist. Ignored for code worktrees. */
  includedPaths: string[];
  /** File opt-outs. Presence switches Cowork scopes to default-included semantics. */
  excludedPaths?: string[];
  /** Preserves a legacy Cowork allowlist after its final path is removed. */
  legacyAllowlist?: boolean;
  /** Legacy note allowlist. Retained for persisted-schema compatibility only. */
  includedNoteIds?: string[];
  /** Notes are included unless their id appears here. */
  excludedNoteIds?: string[];
  /** Legacy prompt allowlist. Retained for persisted-schema compatibility only. */
  includedPromptIds?: string[];
  /** Prompts are included unless their id appears here. */
  excludedPromptIds?: string[];
  /** Legacy run-sharing opt-in. Retained for persisted-schema compatibility only. */
  runSharingEnabled?: boolean;
  /** Run sharing is on unless this is true. */
  runSharingDisabled?: boolean;
  /** Legacy run-script allowlist. Retained for persisted-schema compatibility only. */
  includedRunScripts?: string[];
  /** Run scripts are selected by default unless their name appears here. */
  excludedRunScripts?: string[];
  /**
   * The publisher's preferred layout, which receivers reset to on every open.
   * Absent means on and not pinned yet. `pinnedAt` is set once a layout is
   * pinned; the pinned snapshot itself never leaves the main process.
   */
  preferredLayout?: SharedContainerPreferredLayoutState;
}

export interface SharedContainerPreferredLayoutState {
  enabled: boolean;
  /** ISO timestamp of the pinned layout. Absent when off or not pinned yet. */
  pinnedAt?: string;
}

/**
 * What a scope save does to the preferred layout: `keep` leaves it unchanged,
 * `pin-current` turns it on and pins the publisher's current layout, and
 * `clear` turns it off and drops the pin.
 */
export type SharedContainerPreferredLayoutRequest =
  | 'keep'
  | 'pin-current'
  | 'clear';

export interface SharedContainerSharePreview {
  containerType: SharedContainerType;
  chatCount: number;
  planCount: number;
  attachmentCount: number;
  noteCount: number;
  promptCount: number;
  notes: Array<{ id: string; title: string }>;
  prompts: Array<{ id: string; title: string }>;
  startPage: {
    label: string;
    status: 'included' | 'withheld' | 'url';
  } | null;
  repository?: { remoteUrl: string; baseCommitSha: string };
  repositories?: Array<{
    repoId: string;
    repoName: string;
    remoteUrl: string;
    baseCommitSha: string;
  }>;
  dirtyFileCount: number;
  untrackedCandidates: string[];
  untrackedCandidateCount: number;
  /** Ranked candidates selected after exclusions and artifact-budget capping. */
  defaultIncludedFilePaths?: string[];
  approvedFileScope: SharedContainerFileScope;
  /**
   * Every script name the publisher may tick for run sharing, across the
   * disclosed repositories. Sourced from the same resolver that feeds their
   * own Scripts panel, so the picker offers what they can already see rather
   * than a hard-coded pair.
   */
  availableRunScripts?: string[];
  run?: SharedContainerRevisionRunConfig;
  artifactBudget: { used: number; limit: number };
  unpushedCommitCount?: number;
  snapshotRepositoryCount?: number;
  snapshotBytes?: number;
  snapshotRepositoryNames?: string[];
  undisclosedRepositoryCount?: number;
  withheldFileCount?: number;
  withheldFilePaths?: string[];
  withheldSymlinkPaths?: string[];
  /**
   * Finalized counts from a completed capability-package analysis for this
   * scope. Absent while analysis is cold, stale, failed or empty.
   */
  capabilityPackageCounts?: SharedContainerCapabilityPackageCounts;
}

export type SharedContainerPreviewRequest = SharedContainerTargetRequest;

export interface SaveSharedContainerFileScopeRequest {
  projectId: string;
  worktreeId: string;
  includedPaths: string[];
  excludedPaths?: string[];
  legacyAllowlist?: boolean;
  includedNoteIds?: string[];
  excludedNoteIds?: string[];
  includedPromptIds?: string[];
  excludedPromptIds?: string[];
  runSharingEnabled?: boolean;
  runSharingDisabled?: boolean;
  includedRunScripts?: string[];
  excludedRunScripts?: string[];
  /** Defaults to `keep`. */
  preferredLayout?: SharedContainerPreferredLayoutRequest;
}

export interface SaveSharedContainerFileScopeResponse {
  fileScope: SharedContainerFileScope;
}

export type SharedContainerPublicationStatus =
  | 'not-published'
  | 'publishing'
  | 'published'
  | 'error';

export type SharedContainerPublicationErrorReason =
  | 'unpushed-head'
  | 'git-lfs'
  | 'undisclosable-repository'
  | 'artifact-budget'
  | 'submodule'
  | 'symlink';

export interface SharedContainerPublicationState {
  projectId: string;
  worktreeId: string;
  /** Absent for a personal container. */
  organizationId?: string;
  containerId?: string;
  containerType?: SharedContainerType;
  status: SharedContainerPublicationStatus;
  revision?: number;
  error?: string;
  errorReason?: SharedContainerPublicationErrorReason;
  updatedAt: string;
}

export interface InviteSharedContainerRequest extends SharedContainerTargetRequest {
  /** An organization member (Team/Organization) or an email address (Public). */
  recipient: SharedContainerRecipientRequestWire;
  capabilities: SharedContainerCapability[];
}

export interface SharedContainerLinkOwnerRequest {
  containerId: string;
}

export type SetSharedContainerLinkIpcRequest =
  | (SharedContainerLinkOwnerRequest & {
      /** Null turns the capability link off. */
      audience: SharedContainerLinkAudience | null;
    })
  | (Omit<SharedContainerTargetRequest, 'audience'> & {
      /** The first enable creates the owner container without an invite. */
      containerId: null;
      audience: SharedContainerLinkAudience;
    });

export interface SetSharedContainerLinkIpcResponse {
  link: SharedContainerLink | null;
  /** Present when this mutation created the first owner container. */
  container?: SharedContainerSummary;
  publicationState?: SharedContainerPublicationState;
}

export interface SharedContainerLinkTokenRequest {
  token: string;
}

export type InviteSharedContainerResponse =
  | (CreateSharedContainerGrantResponse & {
      invited: true;
      publicationState: SharedContainerPublicationState;
    })
  | {
      invited: false;
      reason: SharedContainerBlockedReason;
      blockedByOrganizationNames?: string[];
    };

export interface SearchSharedContainerMembersRequest {
  organizationId: string;
  /** Narrows the search to one team of the organization (Team audience). */
  teamId?: string;
  query?: string;
  limit?: number;
}

export type SearchSharedContainerMembersResult =
  SearchSharedContainerMembersResponse;

export interface ListSharedContainerRecipientsRequest {
  containerId: string;
  /**
   * Ownership hint. The server locates the container by id alone and, when
   * this is present, requires it to match. Absent for personal containers.
   */
  organizationId?: string;
  cursor?: string;
  limit?: number;
}

export type ListSharedContainerRecipientsResult =
  ListSharedContainerRecipientsResponse;

export interface RevokeSharedContainerRecipientRequest {
  containerId: string;
  /**
   * The grant (or pending email invite) id from the recipients listing. Email
   * recipients expose no user id, so revocation is always by grant id.
   */
  grantId: string;
  /** Ownership hint; see the note on the recipients listing. */
  organizationId?: string;
}

export interface RevokeSharedContainerRecipientResponse {
  revoked: true;
}

export interface ListSharedContainersByMeRequest {
  /** Absent lists the caller's personal containers. */
  organizationId?: string;
  /** Local workspace/project id used to resolve the durable server anchor. */
  projectId: string;
  /** Local worktree or Work Entry id used to resolve the durable server anchor. */
  worktreeId: string;
  cursor?: string;
  limit?: number;
}

export type ListSharedContainersByMeResponse = ListSharedContainersResponse;

/**
 * One local worktree (or Work Entry) that owns a shared container in an
 * organization, produced by the org-wide owner listing (CAN-2551).
 *
 * This single listing serves both the sidebar "shared" badge and the publish
 * status reconciliation in the invite modal, so it carries `revision`: the
 * server is authoritative about whether a container was ever published, while
 * the local publication-state record is only ever a same-machine cache.
 */
export interface SharedContainerOwnedTarget {
  /** Local workspace/project id resolved from the server anchor map. */
  projectId: string;
  /** Local worktree or Work Entry id resolved from the server anchor map. */
  worktreeId: string;
  /** Absent for a personal container. */
  organizationId?: string;
  containerId: string;
  /**
   * Server revision count. `0` means the container exists but has never had a
   * revision committed; `>= 1` means it has been published at least once.
   */
  revision: number;
}

export interface ListSharedContainerOwnedTargetsRequest {
  /** Absent lists the caller's personal containers. */
  organizationId?: string;
  /** Server page size; the handler applies its own bound when omitted. */
  limit?: number;
  /**
   * Upper bound on pages fetched for this organization. Startup hydration fans
   * out over every org, so paging is deliberately bounded rather than
   * exhaustive.
   */
  maxPages?: number;
}

export interface ListSharedContainerOwnedTargetsResponse {
  targets: SharedContainerOwnedTarget[];
  /**
   * True when paging stopped at `maxPages` while the server still had more.
   * Callers must not read an absent target as "not shared" when this is set.
   */
  truncated: boolean;
}

export interface ListSharedContainersWithMeRequest {
  /**
   * Absent lists direct shares: containers shared with the caller by email or
   * from outside their organizations. Those are organization-independent.
   */
  organizationId?: string;
  cursor?: string;
  limit?: number;
}

/**
 * Desktop IPC response for the "shared with me" listing (CAN-2551).
 *
 * Widened past the bare protocol wire type so the main process can report a
 * BENIGN server refusal as data instead of as a rejection. A rejected IPC call
 * cannot carry this: `registerIpcHandler` rejects with a plain `Error` and
 * Electron's structured clone preserves only `message`/`stack`, so a billing
 * refusal would arrive at the renderer indistinguishable from an offline
 * failure and be rendered as "Could not load shared containers."
 *
 * Deliberately NOT added to `@canopy/protocol` — the server response is
 * unchanged and still a 403; the refusal is purely how the desktop main
 * process classifies it for its own renderer. Mirrors the established
 * `SharedContainerEligibilityResponse` typed-refusal pattern.
 */
export interface ListSharedContainersWithMeResponse extends ListSharedContainersResponse {
  /**
   * Set when main classified this organization's empty listing response. A
   * billing refusal is benign and non-retryable. A temporary-unavailability
   * refusal is retryable, and the renderer schedules the next listing attempt.
   */
  refusal?: 'blocked-by-org-billing' | 'temporarily-unavailable';
  /** Server-requested delay for a temporary-unavailability retry, when sent. */
  retryAfterMs?: number;
}

interface SharedContainerReplicaStateBase {
  containerId: string;
  /** Owning organization; absent for a personal container. */
  organizationId?: string;
  access?: SharedContainerAccess;
  containerType: SharedContainerType;
  updatedAt: string;
}

export type SharedContainerReplicaState =
  | (SharedContainerReplicaStateBase & { status: 'nothing-published' })
  | (SharedContainerReplicaStateBase & {
      status: 'available' | 'pinned';
      revisionId: string;
      revision: number;
      revisionCreatedAt: string;
      withheldFileCount?: number;
      withheldFileReasons?: SharedContainerWithheldFileReason[];
      /** Capability package bound to this exact revision; absent when none. */
      package?: SharedContainerRevisionPackage;
    })
  | (SharedContainerReplicaStateBase & {
      status: 'blocked';
      reason: SharedContainerAccessBlockReason;
      message: string;
      /**
       * Canonical GitHub owner/name for repository-access-missing; absent
       * from legacy entries and other block reasons.
       */
      repository?: string;
    });

/**
 * A replica broadcast that says "these bytes are gone", not "here is new state".
 *
 * The scope is an explicit discriminant rather than an optional `containerId`
 * on a nullable state, because an optional id fails *open*: a call site that
 * forgets it silently degrades to "purge everything", which is exactly the bug
 * that closed an unrelated recipient's open viewer. `purged: 'all'` has to be
 * spelled out.
 *
 * The purge *reason* is deliberately absent from the wire. The renderer's
 * teardown decision is scope plus container id and nothing else; a closed
 * reason union in the preload guard would mean a new main-side reason is
 * silently dropped, leaving decrypted plaintext on screen. The reason is a
 * main-process argument that feeds the session diagnostic instead.
 */
export type SharedContainerReplicaPurge =
  | { purged: 'container'; containerId: string }
  | { purged: 'all' };

/** Everything main can push over `shared-containers:replica-changed`. */
export type SharedContainerReplicaBroadcast =
  | SharedContainerReplicaState
  | SharedContainerReplicaPurge;

/**
 * Why a replica's plaintext was removed.
 *
 * Main-process only - this never crosses IPC (see
 * `SharedContainerReplicaPurge`). It exists so a teardown is attributable in
 * `agent-observability/diagnostics/session-events/` instead of reading as
 * "the viewer closed for no reason".
 */
export type SharedContainerReplicaPurgeReason =
  | 'dismissed'
  | 'access-denied'
  | 'organization-unauthorized'
  | 'account-changed'
  /**
   * The replica index could not account for every byte under the replica
   * root, so the manager self-healed with a whole-store purge. Distinct from
   * `account-changed` on purpose: nobody signed out, and a maintainer triaging
   * this record must not go looking for an account switch that never happened.
   */
  | 'replica-store-unrecoverable';

/**
 * A change to whether main keeps an open recipient viewer live (its realtime
 * subscription plus the fallback pull).
 *
 * Main-process only - this never crosses IPC. It exists so a viewer that stops
 * receiving the publisher's updates is attributable in
 * `agent-observability/diagnostics/session-events/`. Recorded at open/close
 * frequency, never per pull or per realtime signal. Each `released-*` value
 * names what released armed tracking, so a silent stretch can be told apart
 * from the recipient simply leaving.
 */
export type SharedContainerTrackingChange =
  /** An open finished and armed the subscription and the fallback pull. */
  | 'armed'
  /** The viewer session that owns the tracking closed, or a session-less close. */
  | 'released-viewer-closed'
  /** Opening a different share released this one. */
  | 'released-replaced-by-open'
  /** The same share was re-opened under a different access identity. */
  | 'released-identity-changed'
  /** An open finished after the viewer had moved on to another share or to none. */
  | 'released-open-abandoned'
  /** An open or retry of the tracked share failed. */
  | 'released-open-failed'
  /** The replica was purged; see `shared_container_replica_purged`. */
  | 'released-purged'
  /** A close from an earlier viewer session landed late and was ignored. */
  | 'stale-close-ignored'
  /** An open that arrived after the newest viewer session closed was not armed. */
  | 'open-not-armed';

/**
 * Coarse progress of a recipient replica sync (CAN-2551).
 *
 * These ids are internal. Never render them; map through
 * {@link SHARED_CONTAINER_SYNC_PHASE_LABELS} so the copy and the state machine
 * cannot drift, and so no implementation jargon ("sealing", "materializing",
 * "replica", "overlay") reaches the screen.
 */
export const SHARED_CONTAINER_SYNC_PHASES = [
  'checking-access',
  'downloading',
  'checking-out',
  'sealing',
] as const;
export type SharedContainerSyncPhase =
  (typeof SHARED_CONTAINER_SYNC_PHASES)[number];

/** Brand-neutral user-visible copy for each {@link SharedContainerSyncPhase}. */
export const SHARED_CONTAINER_SYNC_PHASE_LABELS: Record<
  SharedContainerSyncPhase,
  string
> = {
  'checking-access': 'Checking your access…',
  downloading: 'Downloading shared files…',
  'checking-out': 'Setting up the code…',
  sealing: 'Finishing up…',
};

export interface SharedContainerSyncPhaseEvent {
  containerId: string;
  phase: SharedContainerSyncPhase;
}

export interface SharedContainerInboxChangedEvent {
  /**
   * `local` is this device's own remove or restore: main emits it at once,
   * outside the realtime debounce, so every section re-lists what changed.
   */
  reason: 'realtime' | 'poll' | 'focus' | 'local';
}

export interface SharedContainerRecipientRequest {
  containerId: string;
  /** Optional bounded analytics hint from the listing; never authorization. */
  containerType?: SharedContainerType;
  /** Ownership hint; absent for a personal container shared directly. */
  organizationId?: string;
  access?: SharedContainerAccess;
}

/**
 * Per-device record that the recipient explicitly accepted a shared container.
 *
 * Acceptance is the gate on materialization: nothing is cloned, fetched, or
 * written for a container the recipient has not accepted. It is device-local on
 * purpose, because what it authorizes is use of *this* machine's disk and
 * network, which a decision made on another machine cannot speak for.
 */
export interface SharedContainerAcceptanceRecord {
  /** Absent for a personal container shared directly. */
  organizationId?: string;
  /** Absent on records written before external sharing; read as `organization`. */
  access?: SharedContainerAccess;
  acceptedAt: string;
  runAllowedAt?: string;
  runAllowedPublisherUserId?: string;
}

/** Persisted file backing recipient shared-container acceptance. */
export interface SharedContainerAcceptanceFile {
  version: 1;
  accepted: Record<string, SharedContainerAcceptanceRecord>;
}

/**
 * The identity a share was accepted under. It is written once per accept and
 * decides which workspace context lists the accepted share, independent of how
 * a later listing round classifies it.
 */
export type SharedContainerAcceptedIdentity = Pick<
  SharedContainerAcceptanceRecord,
  'organizationId' | 'access'
> & {
  /**
   * When this device accepted the share. Optional: identities the renderer
   * persisted before it was carried have none, and sort last.
   */
  acceptedAt?: string;
};

export interface ListAcceptedSharedContainersResponse {
  containerIds: string[];
  /**
   * Recorded identity per accepted container, keyed like `containerIds`.
   * Optional so a responder that predates it still satisfies the contract.
   */
  records?: Record<string, SharedContainerAcceptedIdentity>;
}

export interface AcceptSharedContainerResponse {
  accepted: true;
  /**
   * The identity the acceptance record holds after this accept: the one just
   * written, or the one a repeat accept kept. Optional so a responder that
   * predates it still satisfies the contract.
   */
  record?: SharedContainerAcceptedIdentity;
}

export interface SharedContainerRunConsentRequest {
  containerId: string;
  publisherUserId: string;
}

export interface SharedContainerRunStatusRequest {
  containerId: string;
  revisionId: string;
}

export interface SharedContainerRunEnvironmentRequest {
  containerId: string;
  /** New plaintext values, or stored-secret values to keep. */
  values: UserEnvironmentEntryView[];
}

export interface SharedContainerRunRefreshRequest extends SharedContainerRunStatusRequest {
  stopRunning?: boolean;
}

export interface SharedContainerRunStatus {
  allowed: boolean;
  allowedAt?: string;
  publisherUserId?: string;
  run?: SharedContainerRevisionRunConfig;
  /** Every non-empty value is a stored-secret value. */
  values: UserEnvironmentEntryView[];
  unsetRequiredEnv: string[];
  runCopySizeBytes: string;
  /** A committed copy exists for an older revision, or recovery is pending. */
  runCopyNeedsRefresh: boolean;
  /** Live PTYs or published-command runs currently own the run copy. */
  hasRunningProcesses: boolean;
}

export interface GetSharedContainerReplicaStateRequest {
  containerId: string;
}

/**
 * Opens (or retries) a recipient's viewer of a shared container.
 *
 * `viewerSessionId` identifies the renderer viewer mount this open belongs to.
 * Main keeps the newest session per container so that a close from an earlier
 * visit, which can land late, cannot release the live tracking of the visit
 * now on screen. A retry reuses the session of the viewer it retries. Absent
 * on legacy callers, whose closes stay unconditional.
 */
export interface OpenSharedContainerRequest extends SharedContainerRecipientRequest {
  viewerSessionId?: string;
}

/**
 * Closes a recipient's viewer. With a `viewerSessionId`, the close only
 * releases tracking and stops processes when that session is still the newest
 * one main has seen for the container; without one it is unconditional.
 */
export interface CloseSharedContainerRequest {
  containerId: string;
  viewerSessionId?: string;
}

export interface DismissSharedContainerResponse {
  dismissed: true;
}

export interface ListDismissedSharedContainersRequest {
  /** Absent lists removed direct shares, like the shared-with-me listing. */
  organizationId?: string;
  cursor?: string;
  limit?: number;
}

/**
 * Shares this recipient removed and may still restore. `unsupported` is data,
 * not a rejection: the connected server predates recoverable removal, so
 * the renderer keeps the irreversible-remove copy and offers no restore.
 */
export type ListDismissedSharedContainersResult =
  | ListDismissedSharedContainersResponse
  | { unsupported: true };

/**
 * Notices that a share ended because its owner left the organization.
 * `unsupported` means notices are unavailable on the server or to the current
 * credential. The renderer clears its cache on that result. A missing list
 * endpoint also carries a backoff when the calling preload opts in.
 */
export type ListSharedContainerOwnerDeparturesResult =
  | ListSharedContainerOwnerDeparturesResponse
  | { unsupported: true; retryAfterMs?: number };

export interface DismissSharedContainerOwnerDepartureRequest {
  noticeId: string;
}

/** A notice the server no longer has is already dismissed. Unavailable access clears the cache. */
export type DismissSharedContainerOwnerDepartureResult =
  | { dismissed: true }
  | { unsupported: true };

/**
 * `not-restorable` covers every server 404: the owner revoked the removed
 * share, or it is no longer shared with this account. The server does not say
 * which, and neither does this.
 */
export type RestoreSharedContainerResult =
  | { restored: true; container: SharedContainerSummary }
  | { restored: false; reason: 'not-restorable' | 'unsupported' };

export interface SharedContainerRevisionRequest {
  containerId: string;
  revisionId: string;
}

export interface SharedContainerContentListRequest extends SharedContainerRevisionRequest {
  cursor?: string;
  limit?: number;
}

export interface SharedContainerContentPage<T> {
  items: T[];
  nextCursor: string | null;
  truncated: boolean;
}

export interface SharedContainerChatSummary {
  chatId: string;
  title: string;
  createdAt: string;
  description?: string;
}

export interface SharedContainerPlanSummary {
  planId: string;
  title: string;
  updatedAt: string;
  reviewStatus: string;
}

export interface SharedContainerWorkspaceItemSummary {
  itemId: string;
  title: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface SharedContainerAttachmentSummary {
  attachmentId: string;
  displayName: string;
}

/**
 * Which half of the share a changed file belongs to (CAN-2551).
 *
 * `uncommitted` files are published as encrypted artifacts and materialized
 * into the replica overlay. `committed` files are metadata only; their content
 * resolves from the recipient's own checkout between the manifest's
 * `mergeBaseSha` and `baseCommitSha`.
 */
export const SHARED_CONTAINER_FILE_SOURCES = [
  'uncommitted',
  'committed',
] as const;
export type SharedContainerFileSource =
  (typeof SHARED_CONTAINER_FILE_SOURCES)[number];

export interface SharedContainerRepositoryTreeEntry {
  repoId: string;
  path: string;
  kind: 'file' | 'directory';
  sizeBytes?: string;
  /** Present on files only; directories are derived from their descendants. */
  status?: SharedContainerFileStatus;
  /** Present on files only. */
  source?: SharedContainerFileSource;
  /** Publisher-computed counts. Only committed files carry real numbers. */
  insertions?: number;
  deletions?: number;
}

export interface SharedContainerRepositorySummary {
  repoId: string;
  repoName: string;
  /**
   * Commit the publisher's working-tree changes were taken against (CAN-2551).
   *
   * Display metadata for the recipient, so a share with nothing in it can say
   * *which* point in history it is empty relative to instead of reading as a
   * bug. Absent for Cowork shares, which have no repository history.
   */
  baseCommitSha?: string;
  /**
   * Branch the publisher's commits were compared against. Optional: a revision
   * published before CAN-2551, or one whose base branch could not be resolved,
   * simply omits it.
   */
  baseBranch?: string;
}

/** Authenticated display metadata read from the materialized revision layout. */
export interface SharedContainerRevisionMetadata {
  title: string;
}

export interface ReadSharedContainerForkProvenanceRequest {
  projectId: string;
  worktreeId: string;
}

export interface ReadSharedContainerChatRequest extends SharedContainerRevisionRequest {
  chatId: string;
}

export interface ReadSharedContainerPlanRequest extends SharedContainerRevisionRequest {
  planId: string;
}

export interface ReadSharedContainerWorkspaceItemRequest extends SharedContainerRevisionRequest {
  itemId: string;
}

export interface ReadSharedContainerAttachmentRequest extends SharedContainerRevisionRequest {
  attachmentId: string;
}

export interface ListSharedContainerRepositoryTreeRequest extends SharedContainerContentListRequest {
  repoId: string;
}

export interface ReadSharedContainerOverlayDiffRequest extends SharedContainerRevisionRequest {
  repoId: string;
  path: string;
  /**
   * Defaults to `'uncommitted'` so a renderer that predates CAN-2551 keeps its
   * current artifact-backed behavior.
   */
  source?: SharedContainerFileSource;
}

export interface SharedContainerAttachmentContent {
  displayName: string;
  data: Uint8Array;
  sizeBytes: string;
  truncated: boolean;
}

export interface SharedContainerOverlayDiff {
  oldValue: string;
  newValue: string;
  truncated: boolean;
  binary: boolean;
  imagePreview?: FileDiffImagePreview;
}

export interface SharedContainersApi {
  checkEligibility(
    request: SharedContainerEligibilityRequest,
  ): Promise<SharedContainerEligibilityResponse>;
  prepareGithub(
    request: SharedContainerPrepareGithubRequest,
  ): Promise<SharedContainerPrepareGithubResponse>;
  preview(
    request: SharedContainerPreviewRequest,
  ): Promise<SharedContainerSharePreview>;
  saveFileScope(
    request: SaveSharedContainerFileScopeRequest,
  ): Promise<SaveSharedContainerFileScopeResponse>;
  invite(
    request: InviteSharedContainerRequest,
  ): Promise<InviteSharedContainerResponse>;
  getLink(
    request: SharedContainerLinkOwnerRequest,
  ): Promise<SharedContainerLink | null>;
  setLink(
    request: SetSharedContainerLinkIpcRequest,
  ): Promise<SetSharedContainerLinkIpcResponse>;
  resetLink(
    request: SharedContainerLinkOwnerRequest,
  ): Promise<SharedContainerLink>;
  resolveLink(
    request: SharedContainerLinkTokenRequest,
  ): Promise<SharedContainerLinkLanding>;
  claimLink(
    request: SharedContainerLinkTokenRequest,
  ): Promise<SharedContainerLinkClaimResult>;
  searchMembers(
    request: SearchSharedContainerMembersRequest,
  ): Promise<SearchSharedContainerMembersResult>;
  listRecipients(
    request: ListSharedContainerRecipientsRequest,
  ): Promise<ListSharedContainerRecipientsResult>;
  revokeRecipient(
    request: RevokeSharedContainerRecipientRequest,
  ): Promise<RevokeSharedContainerRecipientResponse>;
  listSharedByMe(
    request: ListSharedContainersByMeRequest,
  ): Promise<ListSharedContainersByMeResponse>;
  /**
   * Org-wide owner listing (CAN-2551): every container this user owns in the
   * organization, reverse-mapped to local `(projectId, worktreeId)` pairs.
   * Unlike {@link listSharedByMe} this is not scoped to one worktree, and it
   * fails soft - a listing error surfaces as no targets, never as a blocked
   * sidebar render.
   */
  listOwnedTargets(
    request: ListSharedContainerOwnedTargetsRequest,
  ): Promise<ListSharedContainerOwnedTargetsResponse>;
  /**
   * Recipient bridge (CAN-2549). Content is fetched on {@link open} only, never
   * on invitation; {@link close} releases the realtime subscription.
   */
  listSharedWithMe(
    request: ListSharedContainersWithMeRequest,
  ): Promise<ListSharedContainersWithMeResponse>;
  open(
    request: OpenSharedContainerRequest,
  ): Promise<SharedContainerReplicaState>;
  getReplicaState(
    request: GetSharedContainerReplicaStateRequest,
  ): Promise<SharedContainerReplicaState | null>;
  /** Container ids this device has accepted, and may therefore materialize. */
  listAccepted(): Promise<ListAcceptedSharedContainersResponse>;
  /**
   * Records recipient consent to materialize this container on this device.
   * `open` fails closed until this has been called.
   */
  accept(
    request: SharedContainerRecipientRequest,
  ): Promise<AcceptSharedContainerResponse>;
  /** Removes the share from this recipient's view without revoking the grant. */
  dismiss(
    request: SharedContainerRecipientRequest,
  ): Promise<DismissSharedContainerResponse>;
  /** Shares this recipient removed and may still restore (CAN-4052). */
  listDismissed(
    request: ListDismissedSharedContainersRequest,
  ): Promise<ListDismissedSharedContainersResult>;
  /** Notices that shares ended because their owners left (CAN-5120). */
  listOwnerDepartures(): Promise<ListSharedContainerOwnerDeparturesResult>;
  dismissOwnerDeparture(
    request: DismissSharedContainerOwnerDepartureRequest,
  ): Promise<DismissSharedContainerOwnerDepartureResult>;
  /** Returns a removed share to the inbox as a pending invitation. */
  restore(
    request: SharedContainerRecipientRequest,
  ): Promise<RestoreSharedContainerResult>;
  /** Re-runs the access gate for a blocked container. */
  retry(
    request: OpenSharedContainerRequest,
  ): Promise<SharedContainerReplicaState>;
  close(request: CloseSharedContainerRequest): Promise<void>;
  /**
   * Recipient run affordance (CAN-2831). Reports whether this device has
   * granted the share permission to run code, what the publisher published,
   * and which declared environment names are still unset.
   *
   * Fails closed in main: the request rejects when the run flag is off, the
   * platform is not macOS, or the device has not accepted the share. Renderers
   * therefore treat a rejection as "no run affordance", never as an error the
   * recipient has to act on.
   */
  runStatus(
    request: SharedContainerRunStatusRequest,
  ): Promise<SharedContainerRunStatus>;
  /**
   * Records this device's consent for the share to execute publisher-authored
   * code. One grant covers both the published commands and the terminal, and
   * it lasts until {@link revokeRun} or a dismiss.
   */
  allowRun(request: SharedContainerRunConsentRequest): Promise<void>;
  /**
   * Withdraws run consent. Main stops live terminals and script runs for the
   * container before clearing the grant, so revocation cannot leave a process
   * behind.
   */
  revokeRun(request: GetSharedContainerReplicaStateRequest): Promise<void>;
  /**
   * Persists the recipient's own values for the publisher-declared names.
   * Encrypted at rest and scoped to this container; main rejects any name the
   * revision did not declare. Resolves with the stored entries, each
   * non-empty value as a stored-secret value, which callers adopt rather than
   * keeping their own draft.
   */
  saveRunEnvironment(
    request: SharedContainerRunEnvironmentRequest,
  ): Promise<UserEnvironmentEntryView[]>;
  /**
   * Rebuilds the writable run copy from the sealed replica. Rejects while
   * terminals or script runs are live unless `stopRunning` is set, because the
   * publisher wins on refresh and overwriting under a running dev server is
   * incoherent.
   */
  refreshRunCopy(request: SharedContainerRunRefreshRequest): Promise<void>;
  /** Copies one accepted revision into an independent local container. */
  fork(request: SharedContainerForkRequest): Promise<SharedContainerForkResult>;
  readForkProvenance(
    request: ReadSharedContainerForkProvenanceRequest,
  ): Promise<SharedContainerForkProvenance | null>;
  readRevisionMetadata(
    request: SharedContainerRevisionRequest,
  ): Promise<SharedContainerRevisionMetadata>;
  listChats(
    request: SharedContainerContentListRequest,
  ): Promise<SharedContainerContentPage<SharedContainerChatSummary>>;
  readChat(
    request: ReadSharedContainerChatRequest,
  ): Promise<SharedContainerPublishedChat>;
  listPlans(
    request: SharedContainerContentListRequest,
  ): Promise<SharedContainerContentPage<SharedContainerPlanSummary>>;
  readPlan(
    request: ReadSharedContainerPlanRequest,
  ): Promise<SharedContainerPublishedPlan>;
  listNotes(
    request: SharedContainerContentListRequest,
  ): Promise<SharedContainerContentPage<SharedContainerWorkspaceItemSummary>>;
  readNote(request: ReadSharedContainerWorkspaceItemRequest): Promise<string>;
  listPrompts(
    request: SharedContainerContentListRequest,
  ): Promise<SharedContainerContentPage<SharedContainerWorkspaceItemSummary>>;
  readPrompt(request: ReadSharedContainerWorkspaceItemRequest): Promise<string>;
  listAttachments(
    request: SharedContainerContentListRequest,
  ): Promise<SharedContainerContentPage<SharedContainerAttachmentSummary>>;
  readAttachment(
    request: ReadSharedContainerAttachmentRequest,
  ): Promise<SharedContainerAttachmentContent>;
  listRepositories(
    request: SharedContainerRevisionRequest,
  ): Promise<SharedContainerRepositorySummary[]>;
  listRepositoryTree(
    request: ListSharedContainerRepositoryTreeRequest,
  ): Promise<SharedContainerContentPage<SharedContainerRepositoryTreeEntry>>;
  readOverlayDiff(
    request: ReadSharedContainerOverlayDiffRequest,
  ): Promise<SharedContainerOverlayDiff>;
  onReplicaChanged(
    callback: (event: SharedContainerReplicaBroadcast) => void,
  ): () => void;
  /** Coarse open/sync progress, so a multi-second checkout does not read as a hang. */
  onSyncPhase(
    callback: (event: SharedContainerSyncPhaseEvent) => void,
  ): () => void;
  onPublicationChanged(
    callback: (state: SharedContainerPublicationState) => void,
  ): () => void;
  onInboxChanged?(
    callback: (event: SharedContainerInboxChangedEvent) => void,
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
  /**
   * Legacy boolean command: true → Fast, false → Regular. When `speed` is
   * present it must equal `speed === 'fast'`.
   */
  enabled: boolean;
  /**
   * Exact requested Codex speed. Authoritative when present; main rejects an
   * invalid value or an `enabled` that contradicts it. Absent means the
   * legacy boolean command, which replaces the current speed.
   */
  speed?: CodexSpeed;
}

export interface ThinkingLevelToggleRequest {
  projectId: string;
  worktreeId: string;
  chatId: string;
  level: ThinkingLevel;
}

export interface ModelChangeRequest {
  /** Per-chat choice, independent of the conversation lock and saved default. */
  executionHarness?: ModelHarness;
  projectId: string;
  worktreeId: string;
  chatId: string;
  model: ChatModel;
  lockedProvider?: AgentProviderType;
  lockedHarness?: ModelHarness;
  /**
   * A remote caller's confirmed move of a started chat to another provider
   * (CAN-7868). A remote caller's `lockedHarness` is ignored: without this,
   * the host keeps a started chat on its saved harness.
   */
  providerSwitchConfirmed?: true;
  notice?: ChatModelChangeNotice;
}

export interface ChatModelChangeNotice {
  id: string;
  timestamp: number;
  text: string;
}

// ---------------------------------------------------------------------------
// Standalone chat types
// ---------------------------------------------------------------------------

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
  /** Set when this cowork session has been shared as an org-scoped run. */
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
  /** Set when this cowork session has been shared as an org-scoped run. */
  sharedRun?: SharedRunMetadata;
}

export interface StandaloneChatListResponse {
  chats: StandaloneChatMeta[];
}

export interface StandaloneChatReadSummaryRequest {
  chatId: string;
  projectId?: string;
}

export interface StandaloneChatReadSummaryResponse {
  summary: string;
}

// ---------------------------------------------------------------------------
// Cowork Work Entries
// ---------------------------------------------------------------------------

/**
 * Persisted registry row for one cowork Work Entry — a worktree-like
 * multi-chat container. Entries occupy the `worktreeId` slot everywhere a
 * code worktree does: chat tabs at `chats/{id}.json`, archives at
 * `chat-archives/{id}.json`, summaries at `summaries/{id}.json`, and runtime
 * state under `worktree-data/{id}/`. The backing working directory stays the
 * shared cowork root — entries are application-layer isolation only.
 */
export interface CoworkWorkEntryData {
  id: string;
  /** The Bot that created this Work Entry, when a Bot did (BOTS-21). */
  createdBy?: TaskCreator;
  /** User customization keeps an empty entry visible and prevents reuse. */
  hasUserChanges?: boolean;
  /** User pin within the owning cowork workspace's sidebar section. */
  pinned?: boolean;
  /** User rename override; display titles otherwise derive from the chats. */
  title?: string;
  createdAt: string;
  /** Durable activity watermark used by workspace Auto Delete. */
  lastTouchedAt?: string;
  /**
   * User-driven completion flag, mirroring `WorktreeData.status` for code
   * worktrees. Cowork has no PR-merge signal, so this is the only "finished"
   * marker an entry can carry; unset is equivalent to `'active'`.
   */
  status?: 'active' | 'done';
  /**
   * Compact projection of the entry's chat file. Main-side chat persistence
   * keeps this current so listing hundreds of entries never has to decode
   * every complete transcript. Absent on legacy rows and backfilled lazily.
   */
  summary?: CoworkWorkEntrySummary;
}

export interface CoworkWorkEntrySummary {
  version: 1;
  /** Nanosecond mtime of the chat-tabs file used to derive this projection. */
  sourceMtimeNs?: string;
  /** Derived title before applying the registry row's rename override. */
  title: string;
  lastMessageAt?: string;
  providerType?: AgentProviderType;
  chatCount: number;
  sharedRun?: SharedRunMetadata;
  unreadChats?: WorktreeChatBadgeChatRef[];
  /**
   * Compact per-chat projection used by desktop/Portal shell snapshots. This
   * deliberately excludes messages so startup never decodes every transcript.
   */
  chats: CoworkWorkEntryChatSummary[];
}

export interface CoworkWorkEntryChatSummary {
  claudeConnectorAvailability?: ClaudeConnectorAvailability;
  id: string;
  title: string;
  customTitle?: string;
  description?: string;
  createdAt: string;
  lastMessageAt: string;
  lastMessageRole?: 'user' | 'assistant';
  providerType?: AgentProviderType;
  executionHarness?: ModelHarness;
  model?: ChatModel;
  unread?: boolean;
  /**
   * The chat's normalized plugin selections, empty when nothing is selected.
   * Absent on summaries written before selections were projected.
   */
  pluginSelections?: ChatTabPluginSelections;
}

/** Versioned `workspaces/{workspaceId}/work-entries.json` shape. */
export interface CoworkWorkEntriesFile {
  version: 1;
  entries: CoworkWorkEntryData[];
  /** Durable first Task evidence for a custom Bot, even after row removal. */
  firstTaskCommitted?: true;
}

/**
 * Derived list shape for the sidebar / pickers: the registry row joined with
 * its compact chat summary. Returned in the registry's user-controlled
 * sidebar order.
 */
export interface CoworkWorkEntryMeta {
  id: string;
  /** User customization keeps an empty entry visible and prevents reuse. */
  hasUserChanges?: boolean;
  /** User pin within the owning cowork workspace's sidebar section. */
  pinned?: boolean;
  /** Rename override when set, else derived from the entry's latest chat. */
  title: string;
  createdAt: string;
  /** Durable activity watermark used by workspace Auto Delete. */
  lastTouchedAt?: string;
  /** User-driven completion flag; unset is equivalent to `'active'`. */
  status?: 'active' | 'done';
  /** Latest message timestamp across the entry's chats; unset = empty entry. */
  lastMessageAt?: string;
  /** Provider of the most recently active chat, for the row icon. */
  providerType?: AgentProviderType;
  chatCount: number;
  /** Set when any chat in this entry has been shared as an org-scoped run. */
  sharedRun?: SharedRunMetadata;
  /**
   * Chats currently flagged unread, for the sidebar amber badge + hover
   * preview. Unset/empty = no unread chats.
   */
  unreadChats?: WorktreeChatBadgeChatRef[];
  /**
   * True while any chat in this entry has an in-flight agent turn (or a
   * queued message awaiting one), for the sidebar thinking spinner. Derived
   * live from the main-process session registry at list time.
   */
  hasActiveChat?: boolean;
  /** BOTS-21: the Bot that created the entry, for the row's creator mark. */
  createdBy?: TaskCreator;
  /**
   * CAN-9004: the messaging channel whose conversations entry this is (the
   * Orchestrator's "Slack conversations", "Telegram conversations"), for the
   * row's channel mark. Derived when the Orchestrator's entries are listed;
   * never stored.
   */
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
  /** Optional explicit title; suppresses empty-entry reuse when provided. */
  title?: string;
}

export interface CoworkWorkEntryCreateResponse {
  entry: CoworkWorkEntryMeta;
  /**
   * True when an existing empty entry (no chat has messages) was returned
   * instead of creating a new row — the same anti-duplicate rule the old
   * "reuse the empty active chat" behavior had.
   */
  reusedExistingEmpty: boolean;
}

export interface CoworkWorkEntryUpdateRequest {
  projectId: string;
  entryId: string;
  /**
   * New title, or null to clear the rename override. Omitted (`undefined`)
   * leaves the existing title untouched, so a status-only update is possible.
   */
  title?: string | null;
  /** New completion state; omitted leaves the existing status untouched. */
  status?: 'active' | 'done';
  /** Pin or unpin this row within its workspace section. */
  pinned?: boolean;
}

export interface CoworkWorkEntryReorderRequest {
  projectId: string;
  /** Every active entry id, in the exact order the sidebar should display. */
  entryIds: string[];
}

export interface CoworkWorkEntryDeleteRequest {
  projectId: string;
  entryId: string;
  /**
   * Commit the retained container as an "Archived" item (locked, exempt from
   * the retention sweep) instead of a "Deleted" one.
   */
  lockAfterArchive?: boolean;
}

export interface CoworkWorkEntryDeleteResponse {
  /** Owner removal committed; a retired native store still needs disk cleanup. */
  browserCleanupPending: boolean;
}

export interface CoworkWorkEntryResolveChatRequest {
  projectId: string;
  chatId: string;
}

export interface CoworkWorkEntryResolveChatResponse {
  /** Entry whose live tabs contain the chat, else null. */
  entryId: string | null;
  /** Entry whose unified archive contains the chat, else null. */
  archivedInEntryId: string | null;
}

/** Preload surface for cowork Work Entry management. */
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

// ---------------------------------------------------------------------------
// Standalone project / workspace types
// ---------------------------------------------------------------------------

/**
 * Versioned settings persisted for the app-managed App Advisor workspace.
 * Model, thinking-level, and plugin defaults intentionally remain in
 * {@link PreferencesData}; this file contains workspace-local fields only.
 */
export interface AppAdvisorWorkspaceSettingsFile {
  version: 1;
  description?: string;
  archiveRetentionDays?: number | null;
  autoArchiveDays?: number | null;
}

/** Empty request sent on `app-advisor:settings-load`. */
export type AppAdvisorSettingsLoadRequest = undefined;
/** Normalized response returned by `app-advisor:settings-load`. */
export type AppAdvisorSettingsLoadResponse = AppAdvisorWorkspaceSettingsFile;

/**
 * Mutable App Advisor workspace settings accepted by
 * `app-advisor:settings-save`. The persisted `version` is deliberately not
 * caller-controlled.
 */
export interface AppAdvisorSettingsSaveRequest {
  description?: string;
  archiveRetentionDays?: number | null;
  autoArchiveDays?: number | null;
}

/** Normalized value returned after `app-advisor:settings-save`. */
export type AppAdvisorSettingsSaveResponse = AppAdvisorWorkspaceSettingsFile;

/** `app-advisor:settings-view`: the settings Portal's settings get serves. */
export type AppAdvisorSettingsViewResponse = RemoteControlAppAdvisorSettings;
/** `app-advisor:settings-patch`: a `RemoteControlAppAdvisorSettingsSavePayload`. */
export type AppAdvisorSettingsPatchRequest =
  RemoteControlAppAdvisorSettingsSavePayload;
/** Saved, or refused whole before any store was written. */
export type AppAdvisorSettingsPatchResponse =
  | { ok: true; instructionsRevision?: string }
  | {
      ok: false;
      code: 'invalid_payload' | 'instructions_changed';
      error: string;
    };

/** Empty request sent on `app-advisor:load-claude-md`. */
export type AppAdvisorClaudeMdLoadRequest = undefined;
/** Current instructions and their revision from the same observation. */
export type AppAdvisorClaudeMdLoadResponse = OrchestratorInstructionsDraft;
/** Replacement text and the revision loaded by this draft. */
export type AppAdvisorClaudeMdSaveRequest = OrchestratorInstructionsDraft;
/** The new revision after saving the replacement text. */
export type AppAdvisorClaudeMdSaveResponse = string;

/**
 * Sanitized state reported by the separate App Advisor renderer. Only stable
 * identifiers and booleans may cross this boundary; chat text, titles, paths,
 * and modal contents are intentionally excluded.
 */
export interface AppAdvisorWindowUiState {
  /** Metadata only; null when the local group editor is closed. */
  groupEditorId?: string | null;
  /**
   * The custom Bot the Bot renderer shows (BOTS-09), so the main window's
   * sidebar row and top bar follow it. `null` or absent while it shows the
   * default Bot.
   */
  botId?: string | null;
  activeWorkEntryId: string | null;
  activeChatId: string | null;
  navCollapsed: boolean;
  settingsModalOpen: boolean;
  archivedOverviewOpen: boolean;
  archivedOverviewWorkspaceId: string | null;
  emptyTrashConfirmationOpen: boolean;
  emptyTrashRunning: boolean;
  lastArchivedOverviewRequestId: string | null;
  lastArchivedOverviewConfirmationOpened: boolean | null;
  /**
   * Some App Advisor chat holds typed, unsent text. The main process keeps
   * the page (rather than remaking it) while it does. Absent reads as false.
   */
  hasUnsentDraft?: boolean;
  /**
   * The nav's bulk chat removal dialog while it is open; `null` or absent
   * when closed. Mode, count, and phase only, never the chats it names. The
   * main window reports it as `appAdvisor.batchRemovalDialog`.
   */
  batchRemovalDialog?: AppAdvisorWindowBatchRemovalDialog | null;
}

/** An open bulk removal dialog in the App Advisor popout's nav. */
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
  /**
   * Worktree-backed renderer surfaces provide both ids so the main process can
   * canonicalize the target against that worktree's allowed file roots.
   */
  projectId?: string;
  worktreeId?: string;
}

export interface OpenExternalFileRequest {
  absolutePath: string;
  projectId?: string;
  worktreeId?: string;
}

export interface FilePreviewRequest {
  absolutePath: string;
  workflowAttachment?: never;
  /**
   * For a video file, answer with an image: the operating system's thumbnail
   * of its first frame (Compact queue attachment tiles). Without it, or where
   * the OS has no thumbnail (Linux), a video stays `unsupported`.
   */
  videoFrame?: boolean;
}

export interface WorkflowAttachmentPreviewRequest {
  absolutePath: string;
  /** One sealed workflow attachment listed on a live user message. */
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

export interface FilePreviewResponse {
  kind: 'image' | 'text' | 'markdown' | 'html' | 'unsupported';
  content: string;
  filename: string;
  sizeBytes: number;
  truncated: boolean;
  /**
   * `fs.stat().mtimeMs` of the file at read time. Round-tripped by the
   * renderer back to the backend on save (`SaveFileContentRequest.expectedModifiedAtMs`)
   * so the backend can detect concurrent on-disk modifications and reject
   * the write rather than silently overwriting the newer state.
   */
  modifiedAtMs: number;
}

export interface FileDocumentBytesRequest {
  absolutePath: string;
  /** Required: reads are realpath-contained to the worktree roots. */
  workspaceTarget: ShowFilesWorkspaceTarget;
  /** Read the attachment named by a committed workflow archive message. */
  workflowArchiveAttachment?: { chatId: string; messageId: string };
}

export type FileDocumentBytesResponse =
  | {
      status: 'ready';
      bytes: Uint8Array;
      filename: string;
      sizeBytes: number;
      modifiedAtMs: number;
    }
  | { status: 'too-large'; maxBytes: number; sizeBytes: number }
  | { status: 'missing' };

/**
 * Request shape for `IPC_CHANNELS.fileReadContent`. Mirrors
 * `FilePreviewRequest` but the backing handler reads with a larger size cap
 * (`MAX_TEXT_BYTES_FULL = 5 * 1024 * 1024`) so file-tab consumers can render
 * full file contents rather than a small preview slice.
 */
/** A chat's saved image block, named by ids only; no path crosses (CAN-9186). */
export interface ChatImageBlockReadRequest {
  projectId: string;
  worktreeId: string;
  chatId: string;
  messageId: string;
  blockOrdinal: number;
}

export interface FileContentRequest {
  absolutePath: string;
  /**
   * Restricts provider-supplied generated-image paths to the canonical Codex
   * generated-images directory before the main process opens the file.
   */
  allowedRoot?: 'codex-generated-images';
  /**
   * When supplied, the main process resolves the candidate and workspace
   * roots through realpath and rejects reads outside those canonical roots.
   * Agent-driven ShowFiles reads must always supply this target.
   */
  workspaceTarget?: ShowFilesWorkspaceTarget;
  /**
   * The root identity of a scoped read (CAN-4099). With `workspaceTarget`,
   * main reads the file as `worker.filesystem.file.read` addresses it and
   * answers with `canonical`; `absolutePath` stays for hosts that predate it.
   */
  file?: FileContentReadIdentity;
}

export interface FileContentReadIdentity {
  fileRootId: string;
  /** Root-relative, `/`-separated, without `.` or `..` segments. */
  relativePath: string;
}

/**
 * The `worker.filesystem.file.read` result behind a scoped response, without
 * its content (CAN-4099). Present only when the request named `file`.
 */
export interface FileContentCanonicalRead {
  fileRootId: string;
  relativePath: string;
  /** The resolved file's name. */
  name: string;
  contentKind: 'text' | 'markdown' | 'html' | 'image' | 'unsupported';
  mediaType?: string;
  sizeBytes: number;
  returnedBytes: number;
  truncated: boolean;
  /** RFC 3339, millisecond precision. */
  modifiedAt: string;
  /** Opaque `size:round(mtimeMs)` save-conflict token. */
  version: string;
}

/**
 * Response shape for `IPC_CHANNELS.fileReadContent`.
 *
 * The `kind` union mirrors `FilePreviewResponse` for readable files, with an
 * additional `'missing'` kind for paths that no longer exist. CSV is **not** a
 * separate kind — it stays classified as `'text'`, and the renderer detects it
 * via `filename.toLowerCase().endsWith('.csv')`.
 *
 * Size cap: `MAX_TEXT_BYTES_FULL = 5 * 1024 * 1024` (5 MB). Image reads share
 * the same 5 MB cap as the existing preview handler. A null-byte sniff inside
 * the read slice promotes a candidate text file to `'unsupported'` even when
 * its extension is not on the binary list.
 */
export interface FileContentResponse {
  /**
   * Classification of the file's contents.
   *
   * - `'image'`      — `content` is a data URI (e.g. `data:image/png;base64,...`)
   * - `'text'`       — `content` is the raw UTF-8 file body
   * - `'markdown'`   — `content` is the raw UTF-8 file body
   * - `'html'`       — `content` is the raw UTF-8 file body; the renderer can
   *   sandbox-render it via an `<iframe srcDoc>` preview or open the file in
   *   the user's default browser.
   * - `'unsupported'` — `content` is the empty string; the renderer falls back
   *   to an "Open in Finder" affordance using `filename` + `sizeBytes`.
   * - `'missing'`     — the file does not exist on disk (read failed with
   *   `ENOENT`). `content` is the empty string and the renderer shows a clean
   *   "File does not exist" state instead of surfacing the raw IPC error.
   */
  kind: 'image' | 'text' | 'markdown' | 'html' | 'unsupported' | 'missing';
  /**
   * For `'image'`: data URI (e.g. `data:image/png;base64,...`).
   * For `'text'` / `'markdown'` / `'html'`: raw file contents (UTF-8).
   * For `'unsupported'` / `'missing'`: empty string.
   */
  content: string;
  /**
   * Basename of the file. Used by the renderer to detect e.g. CSV via
   * extension and to display context next to fallback affordances.
   */
  filename: string;
  /** File size in bytes from `fs.stat`. */
  sizeBytes: number;
  /** True if the response was clipped to `MAX_TEXT_BYTES_FULL`. */
  truncated: boolean;
  /**
   * `fs.stat().mtimeMs` of the file at read time. Round-tripped by the
   * renderer back to the backend on save (`SaveFileContentRequest.expectedModifiedAtMs`)
   * so the backend can detect concurrent on-disk modifications and reject
   * the write rather than silently overwriting the newer state.
   */
  modifiedAtMs: number;
  /** The canonical read, when the request named `file` (CAN-4099). */
  canonical?: FileContentCanonicalRead;
}

/**
 * Request shape for `IPC_CHANNELS.fileSaveContent`. The renderer sends the new
 * UTF-8 file body together with the `modifiedAtMs` it loaded the file with so
 * the backend can detect concurrent on-disk modifications and reject the save
 * rather than overwriting newer changes.
 *
 * Negotiated image saves instead supply `createOnly: true` and the advertised
 * format's encoding, without an edit version. PNG/base64 and SVG/UTF-8 are
 * bounded to 5 MiB, create a missing file exclusively, and return metadata.
 * Missing imageSaveSupport means this extension is unavailable.
 *
 * The default text editor path rejects the save in any of these cases:
 *
 * - `validateId` fails for `projectId` or `worktreeId`.
 * - `absolutePath` is relative or otherwise invalid.
 * - The file extension classifies as `'image'` or `'unsupported'`.
 * - UTF-8 byte length of `content` exceeds `MAX_EDIT_TEXT_BYTES` (5 MB).
 * - `content` contains a `\0` null byte.
 * - The real path of the file lies outside allowed worktree roots.
 * - The target is a standalone chat project.
 * - `realpath` of the file path returns `ENOENT` (file no longer exists; this
 *   surface only edits files that already exist).
 * - `expectedModifiedAtMs` is supplied and the current `stat().mtimeMs`
 *   differs by more than 1 ms (`Math.abs(currentMtimeMs - expectedModifiedAtMs) > 1`).
 */
export interface SaveFileContentRequest extends FileSaveOptions {
  projectId: string;
  worktreeId: string;
  absolutePath: string;
  content: string;
  /**
   * `modifiedAtMs` from the confirmed `readFileContent` / `readFilePreview`.
   * `file:save-content` rejects with `FileSaveConflictError` when the current
   * `stat().mtimeMs` differs by more than 1 ms. Electron invoke wraps that
   * error's name; the client adapter must restore the shared error identity.
   * Recovery writes must supply the freshly confirmed version, including
   * an explicit replacement of a newer version. For text edits, omission
   * retains the legacy unconditional-save behavior and must never bypass a
   * conflict. Negotiated create-only image saves must omit this edit version.
   */
  expectedModifiedAtMs?: number;
}

/**
 * Response shape for `IPC_CHANNELS.fileSaveContent`. Populated from the
 * post-write `fs.stat` so the renderer can use the returned `modifiedAtMs`
 * as the `expectedModifiedAtMs` for the next save without re-reading the
 * file.
 */
export interface SaveFileContentResponse {
  /** Basename of the saved file. */
  filename: string;
  /** Post-write `fs.stat().size`. */
  sizeBytes: number;
  /** Post-write `fs.stat().mtimeMs`. */
  modifiedAtMs: number;
}

export interface StandalonePromptSnippetMeta {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
}

// ---------------------------------------------------------------------------
// Standalone archive types
// ---------------------------------------------------------------------------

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
  /**
   * Work entry whose canonical chat scope receives the resumed tab. When set,
   * main installs the sanitized tab durably (replacing an empty starter tab
   * and making it active) before responding — the renderer never persists the
   * resumed snapshot itself.
   */
  destinationEntryId?: string;
}

export interface StandaloneArchiveResumeResponse {
  tab: PersistedChatTab;
}

// ---------------------------------------------------------------------------
// Standalone workspace snapshot types
// ---------------------------------------------------------------------------

export interface StandaloneWorkspaceSnapshotRequest {
  projectId: string;
}

export interface StandaloneWorkspaceSnapshotResponse {
  project: StandaloneProjectFile;
  archives: StandaloneArchiveListEntry[];
}

// ---------------------------------------------------------------------------
// Standalone workspace read types (shared with the workspace-items adapter)
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// Standalone project import / export types
// ---------------------------------------------------------------------------

export interface StandaloneProjectExportRequest {
  projectId: string;
  /** If omitted, the backend should prompt via a native directory picker. */
  destinationPath?: string;
}

export interface StandaloneProjectExportResponse {
  exportedPath: string;
}

export interface StandaloneProjectImportRequest {
  /** If omitted, the backend should prompt via a native file/folder picker. */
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

/**
 * Payload describing a hook chat that has been queued because another chat is
 * already active in the target worktree. The renderer uses this to render a
 * transient placeholder tab while the queued hook waits its turn.
 *
 * - `queueId` uniquely identifies the queued entry so the renderer can later
 *   cancel it via `chat:cancel-queued-hook-chat`.
 * - `text` is the queued prompt preview (typically the first line of the
 *   hook prompt) for display in the placeholder.
 * - `reason` is the human-readable explanation for why the hook is queued.
 *   For the wire protocol this is exactly:
 *   "Waiting for active chat sessions to finish."
 *   The renderer must render this verbatim.
 * - `hookInfo` identifies the hook that fired and when, so the placeholder can
 *   show the same "Chat initiated by … hook" banner the started chat carries.
 *   The started chat's `hook_info` block reuses this timestamp.
 */
export interface HookChatQueuedMessage {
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
  projectId: string;
  worktreeId: string;
  chatId: string;
  tab: PersistedChatTab;
  activateTab: boolean;
  /**
   * When present, the event represents a transient queued placeholder tab —
   * the hook chat has not yet started and is waiting for active chat sessions
   * in its target worktree to finish. The renderer should not persist the tab
   * in this case.
   *
   * When absent, the event represents a real start: either an immediate
   * launch when no concurrency conflict exists, or a previously-queued tab
   * transitioning from queued to running.
   */
  queuedMessage?: HookChatQueuedMessage;
}

/**
 * Request body for `chat:cancel-queued-hook-chat`.
 */
export interface CancelQueuedHookChatRequest {
  queueId: string;
}

/**
 * Response body for `chat:cancel-queued-hook-chat`.
 *
 * `cancelled: true` indicates the queued entry was found and removed.
 * `cancelled: false` indicates the entry was not found, already started,
 * or already finished.
 */
export interface CancelQueuedHookChatResponse {
  cancelled: boolean;
}

/**
 * Request body for `chat:force-queued-hook-chat`.
 */
export interface ForceQueuedHookChatRequest {
  queueId: string;
}

/**
 * Response body for `chat:force-queued-hook-chat`.
 *
 * `forced: true` indicates the queued entry was found and started.
 * `forced: false` indicates the entry was not found, already started,
 * cancelled, or already finished.
 */
export interface ForceQueuedHookChatResponse {
  forced: boolean;
}

/**
 * Request body for `chat:set-queued-hook-chat-interface-mode`.
 */
export interface SetQueuedHookChatInterfaceModeRequest {
  projectId: string;
  worktreeId: string;
  chatId: string;
  interfaceMode: ChatInterfaceMode;
}

/**
 * Response body for `chat:set-queued-hook-chat-interface-mode`.
 *
 * `updated: false` means no queued Claude hook chat matched: it already
 * started, was cancelled, or is not Claude-backed.
 */
export interface SetQueuedHookChatInterfaceModeResponse {
  updated: boolean;
}

export interface StandaloneChatMetaUpdatedEvent {
  projectId: string;
  /**
   * Absent for whole-tabs-file write nudges (badge/streaming refresh), which
   * have no single originating chat.
   */
  chatId?: string;
  description?: string;
  providerType?: AgentProviderType;
}

export interface StandaloneChatApi {
  init(projectId?: string): Promise<void>;
  list(projectId?: string): Promise<StandaloneChatListResponse>;
  readSummary(
    req: StandaloneChatReadSummaryRequest,
  ): Promise<StandaloneChatReadSummaryResponse>;
  readArchive(
    req: StandaloneArchiveReadRequest,
  ): Promise<StandaloneArchiveReadResponse>;
  resumeArchive(
    req: StandaloneArchiveResumeRequest,
  ): Promise<StandaloneArchiveResumeResponse>;
  loadWorkspace(
    req: StandaloneWorkspaceSnapshotRequest,
  ): Promise<StandaloneWorkspaceSnapshotResponse>;
  exportProject(
    req: StandaloneProjectExportRequest,
  ): Promise<StandaloneProjectExportResponse>;
  importProject(
    req: StandaloneProjectImportRequest,
  ): Promise<StandaloneProjectImportResponse>;
  onMetaUpdated(
    cb: (event: StandaloneChatMetaUpdatedEvent) => void,
  ): () => void;
}

/**
 * Cmd+K unified fuzzy search — transport contract (IPC).
 *
 * Only tiers 1 (chat titles) and 2 (transcript content) cross the process
 * boundary; the shapes below are the single source of truth shared by the
 * renderer palette and the main-process chat-search service.
 */

/**
 * Origin of a catalog/search doc. `live` is an active chat; the `*-archive`
 * variants are legacy archived transcripts (worktree chats vs. cowork/home
 * chats); `archived-container` is a transcript retained with its deleted
 * worktree/work entry; `plan` is a tracked plan document (title + markdown
 * content).
 */
export type ChatSearchSource =
  | 'live'
  | 'worktree-archive'
  | 'cowork-archive'
  | 'archived-container'
  | 'plan';

/** What a search document represents, independently of where it is stored. */
export type ChatSearchDocumentKind =
  | 'chat'
  | 'chat-child'
  | 'plan'
  | 'archived-container';

/** Locates a retained delegation transcript relative to its parent chat. */
export interface ChatSearchChildLocator {
  delegationId: string;
  runGeneration: number;
}

/**
 * A single document in the search catalog. Mirrors the backend
 * `chat_docs` columns **minus `body`**, keeping the palette-open payload lean.
 * The renderer joins workspace/branch display names from `projectsStore`
 * client-side — the catalog carries only ids, never resolved names.
 */
export interface ChatSearchCatalogEntry {
  /** Parent chat identity, or an escaped child tuple for `chat-child` docs. */
  docId: string;
  /** Workspace id | `APP_ADVISOR_PROJECT_ID`. */
  projectId: string;
  /** Worktree id | `'home'` (cowork) | `'global'` (advisor). */
  worktreeId: string;
  chatId: string;
  source: ChatSearchSource;
  /**
   * Defaults to `plan` for the legacy `plan` source and `chat` otherwise.
   * New index rows always populate this field; optionality keeps older
   * renderer fixtures and persisted derived-index rows forward compatible.
   */
  documentKind?: ChatSearchDocumentKind;
  /** Present only when the best content match is a retained child transcript. */
  childLocator?: ChatSearchChildLocator;
  title: string;
  /** Chat or archived-container summary description. */
  description?: string | null;
  providerType?: string | null;
  /** Epoch ms — last message ts (fallback createdAt/archivedAt). */
  updatedAt: number;
  /** null for live docs. */
  archivedAt?: number | null;
  /**
   * Retention deadline (epoch ms) for docs owned by a retained container.
   * `null` for live docs and for "Archived" (locked) containers, which never
   * expire; set for "Deleted" containers the sweep will remove.
   */
  expiresAt?: number | null;
  messageCount: number;
  /** Review status — set only for `plan` docs. */
  reviewStatus?: TrackedPlanReviewStatus | null;
}

/**
 * Catalog response — the most-recent ~2000 entries by `updatedAt`. Fetched
 * once per palette open.
 */
export interface ChatSearchCatalogResponse {
  entries: ChatSearchCatalogEntry[];
}

/**
 * Renderer-derived Personal checkout ids linked into the selected
 * organization's sidebar projection. Navigation context is not an
 * authorization boundary; main still combines this hint with its own current
 * context and persisted owner lookup before returning search rows.
 */
export interface ChatSearchScopeHint {
  linkedPersonalWorkspaceIds?: string[];
}

/**
 * Catalog request. With `chatIds` the catalog returns only those chats' rows
 * (live and archived copies) however old they are, instead of the newest page;
 * an empty list returns nothing. Visibility and scoping are unchanged.
 */
export interface ChatSearchCatalogRequest extends ChatSearchScopeHint {
  chatIds?: readonly string[];
}

/**
 * Query request — accepts a **raw user string**. Sanitizing the string into
 * safe FTS5 tokens (quoting, prefix-star) is a backend responsibility;
 * transport only guarantees an arbitrary user string is accepted without error.
 */
export interface ChatSearchQueryRequest extends ChatSearchScopeHint {
  query: string;
  /** Default ~20. */
  limit?: number;
  /**
   * Only this project's documents, before ranking (a Bot's history search,
   * CAN-7402). The project is the one the person searched from; agent
   * searches ignore it and keep their own trusted project filter.
   */
  projectId?: string;
}

/**
 * A single highlight range into a result `snippet`. Plain integer offsets
 * (MatchSegment-compatible) so the renderer can reuse its highlight component
 * without any knowledge of FTS internals.
 */
export interface ChatSearchMatchRange {
  start: number;
  end: number;
}

/**
 * A single FTS match — catalog-entry fields + `snippet` + `matchRanges`. The
 * backend produces `matchRanges` by parsing FTS5 `snippet()` sentinel
 * delimiters main-side; the wire format is plain integer ranges into `snippet`.
 */
export interface ChatSearchResult extends ChatSearchCatalogEntry {
  snippet: string;
  /** Ranges into `snippet`. */
  matchRanges: ChatSearchMatchRange[];
}

export interface ChatSearchQueryResponse {
  results: ChatSearchResult[];
}

/**
 * Renderer-facing bridge for the Cmd+K unified fuzzy chat search. Two
 * round-trips cross the process boundary, plus a payload-less refresh event:
 * - {@link catalog} — fetched once on palette open (tier 1).
 * - {@link query} — debounced per settled query (tier 2).
 * - {@link onUpdated} — subscribes to the `chatSearchUpdated` broadcast.
 */
export interface ChatSearchApi {
  catalog(
    request?: ChatSearchCatalogRequest,
  ): Promise<ChatSearchCatalogResponse>;
  query(req: ChatSearchQueryRequest): Promise<ChatSearchQueryResponse>;
  /**
   * Subscribe to the payload-less, main→renderer `chatSearchUpdated` broadcast
   * ("the index changed — re-read"). The backend emits it when the initial
   * lazy scan completes and after each incremental-reindex flush (coalesced).
   * On receipt the renderer re-fetches {@link catalog} and re-issues any active
   * tier-2 {@link query}. Returns an unsubscribe function; the palette
   * subscribes on mount and unsubscribes on close.
   */
  onUpdated(cb: () => void): () => void;
}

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

// ---------------------------------------------------------------------------
// Script lifecycle types
// ---------------------------------------------------------------------------

export type ScriptRunRequest =
  | {
      target: 'shared-container';
      scriptName: string;
      containerId: string;
    }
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

/**
 * Broadcast whenever a code-graph build for a worktree transitions between
 * running and not-running. Emitted from the single off-main build-runner
 * chokepoint (`runCodeGraphWorkerBuild` in
 * `apps/desktop-app/src/main/code-graph/build-runner.ts`), which both the
 * worktree-create scheduler and the agent-invoked `BuildOrUpdateCodeGraph`
 * tool route through, so this event covers both triggers uniformly. Drives
 * the gray hub "graph building" badge in the worktree row
 * (`packages/ui-shared/src/components/WorktreeRow.tsx`).
 */
export interface CodeGraphBuildStatusChangedEvent {
  projectId: string;
  worktreeId: string;
  status: 'building' | 'idle';
}

// ---------------------------------------------------------------------------
// Code Graph Controls — renderer↔main IPC transport contract.
//
// Shared wire shapes for the Experiments / Code Graph Controls feature: the
// worktree/workspace graph-status summary reads and builds, the generation-
// queue snapshot + reorder, and the structured error envelope every Code Graph
// IPC response is discriminated against. These are contracts only — the backend
// (`apps/desktop-app/src/main/ipc/code-graph.ts` + the build-runner) is the
// source of truth that produces them, and the frontend Code Graph Controls UI
// consumes them verbatim. Browser-safe (no Node-only imports) so the renderer
// imports them freely.
//
// Invariants both sides honor (enforced by backend, relied on by frontend):
// - No cross-boundary type ever carries local filesystem/shadow paths,
//   internal runner keys, priorities, ownership, or statuses supplied by the
//   renderer. `message`/`label` fields are safe, human-readable strings only.
// - All timestamps are epoch milliseconds (`number | null`).
// ---------------------------------------------------------------------------

/** Request for a single worktree's Code Graph summary read/build. */
export interface CodeGraphWorktreeSummaryRequest {
  workspaceId: string;
  worktreeId: string;
}

/** Request for a workspace (shadow) Code Graph summary read/build. */
export interface CodeGraphWorkspaceSummaryRequest {
  workspaceId: string;
}

/** Per-repository Code Graph summary as rendered by the Controls UI. */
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
  /** Epoch ms of the last build for this repository, or null if never built. */
  lastBuildAt: number | null;
  gitHead: string | null;
  /** Safe, human-readable message (never a raw filesystem/shadow path). */
  message?: string;
}

/**
 * Aggregate Code Graph summary for one read scope (a worktree or a
 * workspace shadow). `enabled` reflects effective workspace availability at
 * read time; when `enabled === false` the frontend renders the disabled
 * callout while still rendering any retained read-only summary the backend
 * returns. `state === 'partial'` is only valid at this aggregate level.
 */
export interface CodeGraphUiSummary {
  snapshotState?: CodeGraphSnapshotState;
  buildState?: CodeGraphBuildState;
  /** Present only for a read-error snapshot. */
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
  /** Epoch ms of the most recent build across the scope, or null. */
  lastBuildAt: number | null;
  /** Safe, human-readable message (never a raw filesystem/shadow path). */
  message?: string;
}

/** Scope of a generation-queue entry. */
export type CodeGraphQueueScope = 'worktree' | 'workspace-shadow';

/** Lifecycle status of a queue entry surfaced to the UI. */
export type CodeGraphQueueEntryStatus = 'queued' | 'running';

/**
 * One entry in the Code Graph generation queue. The backend build-runner is
 * the source of truth and produces this shape; the frontend consumes it
 * verbatim and never re-derives state from internal keys or paths.
 */
export interface CodeGraphQueueEntry {
  /** Stable opaque entry ID (NOT an internal runner key or path). */
  id: string;
  scope: CodeGraphQueueScope;
  /**
   * Owning workspace IDs. A shared shadow/base entry lists ALL workspace IDs
   * currently requiring it, and must not expose canonical repo or shadow paths.
   */
  workspaceIds: string[];
  /** Safe owning-workspace display label. Present for worktree scope. */
  workspaceLabel?: string;
  /** Present for worktree scope. */
  worktreeId?: string;
  repositoryId?: string;
  /** Safe display label (no filesystem/shadow paths). */
  label?: string;
  /** Why the build was requested. */
  trigger: string;
  /** Epoch ms when the entry was enqueued. */
  queuedAt: number;
  /** Epoch ms once running, else null. */
  startedAt: number | null;
  status: CodeGraphQueueEntryStatus;
  /** False for running entries. */
  reorderable: boolean;
}

/**
 * Authoritative snapshot of the Code Graph generation queue.
 *
 * Entries are returned in actual dispatch order — running entries listed
 * first, each with `reorderable === false`. `revision` increases
 * monotonically and changes on every snapshot mutation (enqueue, start,
 * completion, failure, cancellation, owner-set change, reorder); the renderer
 * uses it for optimistic reorder. When the feature flag is off, reads return
 * an empty/disabled snapshot (exact policy in the backend plan); the shape is
 * unchanged.
 */
export interface CodeGraphGenerationQueueSnapshot {
  revision: number;
  entries: CodeGraphQueueEntry[];
}

/**
 * Reorder request for the Code Graph generation queue.
 *
 * `orderedQueuedEntryIds` must be exactly the set of currently-queued entry
 * IDs (no running IDs, no additions, no removals), in the desired order.
 * Validation and rejection semantics are implemented by the backend; this
 * contract fixes the request shape only. On success the response is the
 * authoritative post-reorder {@link CodeGraphGenerationQueueSnapshot}; on a
 * revision conflict the response is a `conflict` {@link CodeGraphIpcError}
 * paired with the current authoritative snapshot.
 */
export interface CodeGraphReorderGenerationQueueRequest {
  /** The last snapshot revision the renderer observed. */
  revision: number;
  /** Complete, ordered list of CURRENTLY-QUEUED entry IDs. */
  orderedQueuedEntryIds: string[];
}

/**
 * Structured, discriminated error envelope for Code Graph IPC responses.
 *
 * Every Code Graph IPC method resolves to its typed success payload OR this
 * envelope, so the renderer distinguishes success from a safe error without
 * parsing free-form strings and without leaking internal paths. The `ok: false`
 * discriminant is applied consistently across all Code Graph IPC responses;
 * a `conflict` on reorder is paired with the authoritative snapshot (see
 * {@link CodeGraphReorderGenerationQueueResponse}).
 */
export interface CodeGraphIpcError {
  snapshotState?: CodeGraphSnapshotState;
  buildState?: CodeGraphBuildState;
  readFailure?: CodeGraphReadFailure;
  /** Retained freshness without fabricated measured counts. */
  lastBuildAt?: number | null;
  ok: false;
  code:
    | 'unavailable' // workspace not available (preference or flag)
    | 'invalid-request' // failed ID/membership validation
    | 'conflict' // stale reorder revision
    | 'internal'; // caught error; message is sanitized
  /** Safe, human-readable; never a raw filesystem/shadow path. */
  message: string;
  /**
   * Present only on a `'conflict'` from a reorder call: the current
   * authoritative snapshot the renderer should reload before retrying. Absent
   * for every other error code.
   */
  snapshot?: CodeGraphGenerationQueueSnapshot;
}

/**
 * Result of a Code Graph summary read or build: the typed success payload or a
 * safe error envelope.
 */
export type CodeGraphUiSummaryResponse = CodeGraphUiSummary | CodeGraphIpcError;

/**
 * Result of a Code Graph generation-queue reorder: the authoritative
 * post-reorder snapshot on success, or a `conflict`/`invalid-request` error
 * envelope (a `conflict` carries the current authoritative snapshot in
 * {@link CodeGraphIpcError.snapshot}).
 */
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

/** `script:read-run-log`: the latest run of one script, as its log tail. */
export interface ScriptRunLogRequest {
  projectId: string;
  worktreeId: string;
  scriptKey: string;
}

/** The run's log lines; none when the script has not run in the worktree. */
export interface ScriptRunLogResponse {
  lines: string[];
}

/** `worktree:activity-entities`: one worktree's panel rows. */
export interface WorktreeActivityEntitiesRequest {
  projectId: string;
  worktreeId: string;
}

/**
 * The plan, script, hook, pipeline and summary entities a Portal `worktree`
 * snapshot carries for the worktree, built by the same readers.
 */
export interface WorktreeActivityEntitiesResponse {
  entities: RemoteControlEntityEnvelope[];
}

export interface ScriptRunSnapshot extends ScriptStartedEvent {
  status: 'running' | 'success' | 'failed' | 'cancelled';
  outputLines: string[];
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  startedAt: string;
  completedAt?: string;
  /**
   * A run a restart left running whose process could not be proven its own
   * (CAN-6482): it reads `running`, and only a user's Stop ends it. `pid` is
   * the recorded process; `identity` says whether a Stop can prove it first.
   */
  orphan?: { pid?: number; identity: 'recorded' | 'unverifiable' };
  /** A lost run whose record names no process: it may still be running. */
  lostFrom?: 'unrecorded';
}

// ---------------------------------------------------------------------------
// Hook IPC types
// ---------------------------------------------------------------------------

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

/**
 * Request for `IPC_CHANNELS.worktreeSetLabel`. A trimmed-empty or omitted
 * `label` clears the custom label so the branch display name is used again.
 */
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
  /**
   * The per-worktree branch-grouping override to persist, or `null` to clear
   * the override and follow the global `groupChildBranchesWithBase` preference.
   */
  override: 'group' | 'ungroup' | null;
  /**
   * Full worktree ordering captured before changing the grouping relationship.
   * The main process persists it atomically with the override.
   */
  worktreeOrder?: string[];
}

export interface HookDescriptor {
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
  /** Zero-based index of the action producing this output. */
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

/**
 * `hook:change-pause`: pause or resume one listed hook (`hookKey`) or every
 * listed hook (`all: true`) of a worktree, applied to the latest worktree row.
 */
export type HookPauseChangeRequest = {
  projectId: string;
  worktreeId: string;
  kind: 'pause' | 'resume';
} & ({ hookKey: string; all?: never } | { all: true; hookKey?: never });

/** A definite refusal (unknown hook, invalid request) or the new paused set. */
export type HookPauseChangeResponse =
  | { ok: true; pausedHookKeys: string[] }
  | { ok: false; code: 'not_found' | 'invalid_payload'; error: string };

export interface HookRunSnapshot extends HookStartedEvent {
  status: 'running' | 'success' | 'failed' | 'cancelled';
  outputLines: string[];
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  startedAt: string;
  completedAt?: string;
  /** Zero-based action index when known for an active run. */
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

/**
 * Stable code carried by the chat error emitted when a turn has NO billing
 * source at all — no native provider login and no spendable AI Credits
 * (ECW-9091). The turn is aborted before any provider request rather than
 * spawning natively into a raw `Please run /login`.
 *
 * The user-facing remedy is `NoBillingSourceBanner`, which renders from the
 * same availability state and is already on screen when this fires. The code
 * exists so the abort is machine-identifiable — for E2E assertions and for a
 * future desktop transcript error surface, which does not exist today (only the
 * shared `packages/ui-app` transcript renders a chat error string, via
 * `chat-transcript-error`).
 */
export const NO_BILLING_SOURCE_ERROR_CODE = 'no_billing_source' as const;

/**
 * Build the user-visible message for a {@link NO_BILLING_SOURCE_ERROR_CODE}
 * abort. Both provider backstops (`claude-session.ts`, `codex-session.ts`) emit
 * an identical sentence differing only in the provider name, so the copy lives
 * here rather than being hand-duplicated per provider — the same reason
 * `resolveAiCreditsCoverage` / `openBillingPage` were extracted.
 *
 * `NoBillingSourceBanner` states the same thing but cannot share this string: it
 * renders the "Connect {provider}" and provider-choice remedies as interactive
 * elements rather than prose. Keep the two in step by hand; no test pins them.
 *
 * Recovery copy offers provider choice and never sells: credits are one
 * provider among peers (docs/ux-writing/labels.md#ai-credits-purchases).
 * Nothing matches this sentence by text — the abort is recognized by
 * {@link NO_BILLING_SOURCE_ERROR_CODE} — so transcripts persisted with the
 * earlier wording ("…or buy AI Credits to start chatting.") still render and
 * classify the same way.
 *
 * @param providerLabel User-facing provider name, e.g. `'Claude'` / `'Codex'`.
 */
export function buildNoBillingSourceError(providerLabel: string): string {
  return `You're not connected to ${providerLabel}. This chat needs a provider. Choose one to send your message.`;
}

/**
 * Build the user-visible message for a turn refused because its provider is
 * confirmed signed out while AI Credits routing is `off` and the chat has no
 * explicit credits choice (CAN-7062). Emitted with
 * {@link NO_BILLING_SOURCE_ERROR_CODE}, like {@link buildNoBillingSourceError}.
 *
 * Missing native auth is not consent to spend credits, so this fires whether or
 * not credits are spendable: credits are one way to pay, chosen in the No
 * billing source banner, never an automatic fallback. The Portal transcript
 * prints this sentence on its own, so it must read as a complete statement.
 *
 * The desktop picker's locked reason reuses this sentence. `NO_PROVIDER_COPY`
 * (`@canopy/ui-shared/components`, which may not import this package) is the
 * banner's title and message after the lead-in; keep them identical by hand.
 *
 * @param providerLabel User-facing provider name, e.g. `'Claude'` / `'Codex'`.
 */
export function buildSignedOutNoBillingSourceError(
  providerLabel: string,
): string {
  return `You're signed out of ${providerLabel}. This chat needs a provider. Choose one to send your message.`;
}

/**
 * Build the error for a turn aborted because its model runs only on AI
 * Credits and none are spendable. Shared by every provider backstop so chat
 * turn telemetry can recognize the abort, which carries no stable code on
 * every provider.
 *
 * @param brandName Injected brand display name; never hard-code a product name.
 */
export function buildAiCreditsRequiredError(brandName: string): string {
  return `This model is only available with ${brandName} credits. Make sure you have available credits or an active plan with spendable balance to use it.`;
}

/** Payload shape for the aborted-turn error carrying {@link NO_BILLING_SOURCE_ERROR_CODE}. */
export interface NoBillingSourceErrorEventData {
  type: 'error';
  error_code: typeof NO_BILLING_SOURCE_ERROR_CODE;
  error: string;
}

/**
 * Narrow an emitted session-event payload to the no-billing-source abort.
 *
 * The renderer uses this to drop its cached AI Credits reads, so the banner and
 * the model picker re-gate immediately instead of waiting out a 60s TTL that
 * main's 30s routing context has already moved past — otherwise the abort can
 * land while the banner is still hidden and the send looks like nothing at all.
 */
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

/** Stable code carried by chat errors when Ollama setup cannot reach a server. */
export const OLLAMA_SERVER_UNAVAILABLE_ERROR_CODE =
  'ollama_server_unavailable' as const;
export const OLLAMA_SERVER_UNAVAILABLE_ERROR_NAME =
  'OllamaServerUnavailableError' as const;

export type OllamaServerUnavailableErrorCode =
  typeof OLLAMA_SERVER_UNAVAILABLE_ERROR_CODE;

/**
 * Recognize the "Ollama isn't reachable" failure without importing the
 * Electron-main `OllamaServerUnavailableError` class.
 *
 * Callers that rewrite an Ollama failure into user-facing guidance must gate
 * that rewrite **positively** on this. Every other Ollama precheck failure —
 * unsupported platform, a non-Ollama model, a model that is not installed or
 * lacks the required capabilities, a server too old for the Responses API — is
 * raised by a server that is either already running or irrelevant, so telling
 * the user to start Ollama there names an action that cannot fix it and buries
 * the one that can.
 */
export function isOllamaServerUnavailableError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  if ('code' in error && error.code === OLLAMA_SERVER_UNAVAILABLE_ERROR_CODE) {
    return true;
  }
  return 'name' in error && error.name === OLLAMA_SERVER_UNAVAILABLE_ERROR_NAME;
}

export const MINIMUM_OLLAMA_SERVER_VERSION = '0.14.0';
/** Ollama added its non-stateful OpenAI Responses endpoint in v0.13.3. */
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

/**
 * Canonical Ollama installation status embedded in {@link OllamaState}. The
 * renderer consumes installation state exclusively through this shape; it never
 * reads preferences directly. Backend detection/install flows produce it.
 */
export interface OllamaInstallationStatus {
  /** Host platform the status was computed on. */
  platform: NodeJS.Platform;
  /** True when a validated Ollama executable is available for `managed` mode. */
  ready: boolean;
  /** Absolute path to the resolved executable, or `null` when unknown. */
  path: string | null;
  /** Reported Ollama version string, or `null` when unknown/unvalidated. */
  version: string | null;
  /** How {@link path} was resolved. */
  source: OllamaInstallationSource;
  /** ISO-8601 timestamp of when this status was computed. */
  checkedAt: string;
  /** True when an automated install is supported on this platform/build. */
  automaticInstallSupported: boolean;
  /** Human-readable error detail when detection/validation/install failed. */
  error?: string;
}

/**
 * Transient install-progress event streamed on the `ollama:install-progress`
 * broadcast channel while an install runs. Terminal `success`/`failure` phases
 * may carry the resolved {@link path}/{@link version} or an {@link error}.
 */
export interface OllamaInstallProgress {
  /** Current lifecycle phase of the install. */
  phase: OllamaInstallProgressPhase;
  /** Short human-readable status message for the current phase. */
  message: string;
  /** Bytes downloaded so far, when a download is in flight. */
  downloadedBytes?: number;
  /** Total bytes to download, when known. */
  totalBytes?: number;
  /** Resolved Ollama executable path once the install succeeds. */
  path?: string;
  /** Resolved Ollama version string once the install succeeds. */
  version?: string;
  /** Failure detail when {@link phase} is `failure`. */
  error?: string;
}

export interface OllamaConnectionTestOptions {
  /** Recovery checks must not record provider setup attempts or connections. */
  background?: boolean;
}

/**
 * Result of a read-only connection probe against `127.0.0.1:<port>`. Never
 * mutates state and never triggers an `onOllamaStatus` broadcast.
 */
export interface OllamaConnectionTestResult {
  /** True when the probe reached a responding Ollama server. */
  ok: boolean;
  /** Connections are localhost-only; the host is always the loopback address. */
  host: '127.0.0.1';
  /** Port the probe targeted. */
  port: number;
  /** ISO-8601 timestamp of when the probe ran. */
  checkedAt: string;
  /** Round-trip latency of the probe in milliseconds. */
  latencyMs: number;
  /** Reported server version string when the probe succeeded. */
  version?: string;
  /** Failure detail when {@link ok} is false. */
  error?: string;
}

/**
 * Renderer → main configuration update carried by the `ollama:set-configuration`
 * channel. Replaces the legacy single-port `setOllamaPort` request.
 */
export interface OllamaConfigurationUpdate {
  mode: OllamaConnectionMode;
  port: number;
}

export interface OllamaState {
  port: number;
  status: OllamaServerStatus;
  models: OllamaModelEntry[];
  /** Persisted connection mode surfaced to the renderer via `OllamaState`. */
  mode: OllamaConnectionMode;
  /** Embedded installation status; the sole renderer source of install state. */
  installation: OllamaInstallationStatus;
  /** Version reported by the reachable server, when known. */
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

/**
 * Download state of the AI Gateway model catalog in this desktop process.
 *
 * - `ready`: a catalog (cached or fetched) has been applied at least once.
 *   Later refresh failures never leave this state; the applied catalog stays
 *   usable.
 * - `loading`: no catalog applied yet and a fetch is in flight or about to
 *   start.
 * - `failed`: no catalog applied yet and the last fetch attempt failed.
 *   Automatic retries may still be scheduled.
 */
export type AiGatewayCatalogStatus = 'loading' | 'ready' | 'failed';

export const AI_GATEWAY_CATALOG_STATUSES: readonly AiGatewayCatalogStatus[] = [
  'loading',
  'ready',
  'failed',
];

export interface ModelRegistrySnapshot {
  antigravity?: AntigravityModelEntry[];
  /** What the native session reported, independent of model discovery. */
  antigravitySignIn?: 'connected' | 'required' | 'unknown';
  /** Whether the latest model discovery completed, even if its catalog was empty. */
  antigravityDiscovery?: 'ready' | 'inconclusive';
  /** Present only on the late rejection delivered to the originating Connect action. */
  antigravityConnectId?: string;
  /** Account catalogs are omitted before discovery; [] publishes an empty/revoked catalog. */
  cursor?: CursorModelEntry[];
  copilot?: CopilotModelEntry[];
  opencode?: OpenCodeModelEntry[];
  claude: ClaudeModelEntry[];
  codex: CodexModelEntry[];
  ollama: OllamaModelEntry[];
  /**
   * Custom Agent model overlay. Optional for backward compatibility: a missing
   * `agents` field is treated as `[]` by consumers (older payloads stay valid).
   */
  agents?: AgentModelRegistryEntry[];
  aliases: Record<string, string>;
  /** API-only gateway rows. Missing means an older preload snapshot. */
  aiGatewayModels?: AiGatewayModelEntry[];
  /** Route metadata for managed and API-only gateway rows. */
  gatewayRoutes?: GatewayRouteEntry[];
  /** Complete authoritative model-to-harness assignments. */
  harnessAssignments?: ModelHarnessAssignmentSnapshot;
  /**
   * AI Gateway catalog download state. Missing means an older snapshot or a
   * process with no catalog service (for example, no cloud configured), where
   * no fetch is ever attempted; consumers must not treat it as a failure.
   */
  aiGatewayCatalogStatus?: AiGatewayCatalogStatus;
}

// ---------------------------------------------------------------------------
// Resource monitor snapshot transport
//
// These types are shared between the main-process resource monitor service
// and the renderer resource monitor store. They are sent over
// `IPC_CHANNELS.resourceMonitorGetSnapshot` (renderer→main `invoke`) and
// pushed on `IPC_CHANNELS.resourceMonitorSnapshot` after every successful
// sample. CPU percentages are normalized to total logical CPU capacity, so
// 100 means the measured process/group is using all available CPU on the
// machine. Snapshot payloads must stay lean — no full command lines, no
// project/worktree/chat IDs at the top level — because they are emitted at
// the monitor's sampling cadence (default 2 s).
// ---------------------------------------------------------------------------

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
  /**
   * Optional one-shot sampling failure. Renderer code reading this field must
   * tolerate it being present alongside otherwise-valid snapshot data.
   */
  error?: string;
}

export interface WakeLockState {
  active: boolean;
  enabled: boolean;
  holderCount: number;
}

// ---------------------------------------------------------------------------
// Automations (triggered activities) — shared contracts
// ---------------------------------------------------------------------------
//
// Automations are user-authored triggered activities — currently a scheduled
// cron trigger or a one-time trigger paired with an action (App Advisor prompt,
// standalone chat prompt, worktree chat prompt, or a worktree pipeline run).
// These types are the transport contract between the renderer's automations
// store/UI and the main-process automations service. The shapes below MUST
// stay dependency-free and serializable so they can round-trip through
// Electron IPC and the `automations.json` persistence file.
// ---------------------------------------------------------------------------

/**
 * Discriminator for an {@link AutomationTrigger}.
 * - `cron`: fires repeatedly on a five-field cron expression interpreted in
 *   the host's local timezone. This is displayed as the Scheduled trigger.
 * - `one_time`: fires once at the given local-time `runAt` ISO timestamp.
 */
export type AutomationTriggerKind = 'cron' | 'one_time';

/**
 * Lifecycle status the renderer surfaces for a {@link ScheduledActivity}.
 * `running` is transient — the main-process scheduler stamps this while a
 * run is in flight so the UI can disable controls; persisted rows otherwise
 * carry `enabled` or `disabled`.
 */
export type AutomationActivityStatus = 'enabled' | 'disabled' | 'running';

/**
 * Terminal status reported by the main-process scheduler for a single
 * {@link ScheduledActivityRun}. `skipped` covers runs the scheduler dropped
 * intentionally (e.g. duplicate `${activity.id}:${scheduledFor}` keys after a
 * DST fall-back overlap, or activities the scheduler refused to dispatch).
 */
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

/** Structured reason for an intentional automation skip. */
export type { AutomationSkipReason } from '@canopy/protocol/agent-artifacts';
import type { AutomationSkipReason } from '@canopy/protocol/agent-artifacts';

/** Known cause of a failed automation run (CAN-9578). */
export type { AutomationFailureReason } from '@canopy/protocol/agent-artifacts';
import type { AutomationFailureReason } from '@canopy/protocol/agent-artifacts';

/** Scope used when comparing If Command idempotency keys. */
export type AutomationIfCommandIdempotencyScope = 'global' | 'self';

/** Parsed output and control markers from an automation If Command. */
export interface ParsedAutomationIfCommandOutput {
  output: string;
  idempotencyKey?: string;
  idempotencyScope: AutomationIfCommandIdempotencyScope;
}

/**
 * Discriminated union describing when an automation fires.
 *
 * Transport semantics:
 * - `timezone` is currently fixed to `'local'`. Both renderer and main MUST
 *   interpret times in the host's current local timezone with the DST
 *   behavior documented on `getNextAutomationTriggerRun`. The literal field is
 *   preserved so future variants (e.g. `'utc'`) can be added without
 *   breaking persisted rows.
 * - `cron.expression` must be a five-field expression accepted by
 *   `parseFiveFieldCron`. Named tokens (`@daily`, `@hourly`, …) are NOT
 *   accepted at this layer.
 * - `one_time.runAt` is an ISO 8601 timestamp; renderer and main both
 *   interpret it as local wall-clock time.
 */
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

/**
 * Closed union of action payloads an automation can dispatch when it fires.
 *
 * Notes per variant:
 *  - `app_advisor_prompt`: posts `prompt` into the App Advisor as a new
 *    chat. `prompt` must be non-empty after trimming. `workEntryId`, when
 *    present, opens that new chat inside the existing App Advisor Work Entry
 *    instead of creating a Work Entry for it; the run fails when the entry no
 *    longer exists.
 *  - `standalone_prompt`: creates a fresh chat in the standalone chat
 *    project identified by `chatProjectId` and sends `prompt` from that
 *    chat. `chatProjectId` must be a known standalone chat project id.
 *    `workEntryId`, when present, opens the new chat inside that existing
 *    Work Entry of the cowork project instead of creating a Work Entry for it;
 *    the run fails when the entry no longer exists.
 *    `approvalMode`, when present, pins the created chat's tool-approval
 *    mode (Home composer carry-forward); otherwise the standard resolution
 *    chain applies.
 *  - `worktree_prompt`: opens (or reuses) a worktree chat tab on the
 *    workspace identified by `workspaceId` and sends `prompt`.
 *    `baseWorktreeId`, when present, requests that a fresh worktree be
 *    branched off the supplied existing worktree. `baseBranch`, when present,
 *    requests that the fresh worktree's new branch start from the supplied
 *    local or remote branch. `existingBranch`, when present, requests that the
 *    new worktree check out that existing branch instead of creating one
 *    (rejecting branches already checked out elsewhere). `existingWorktreeId`,
 *    when present, opens the new chat on an already-existing worktree with no
 *    provisioning. All four source/target fields are mutually exclusive.
 *    `purpose` is optional UX metadata that does not affect execution
 *    (`scheduled_task` tags a Home-composer deferred-provisioning send).
 *    `workspaceName` is an informational display label only — execution
 *    always targets `workspaceId`. This action carries no attachment
 *    fields: scheduled sends that provision a new worktree/branch do not
 *    support attachments. `approvalMode`, when present, pins the created
 *    chat's tool-approval mode (Home composer carry-forward); otherwise the
 *    standard resolution chain applies.
 *  - `worktree_session_prompt`: sends `prompt` into an **existing** persisted
 *    chat session identified by `workspaceId`/`worktreeId`/`chatId` (Code,
 *    Cowork, or App Advisor). It never creates a new chat. The legacy
 *    discriminator name is retained for persistence compatibility. The action
 *    carries the full user-authored chat-input
 *    payload (`prompt` plus optional `fileReferences` / `attachmentPaths` /
 *    `attachmentPromptContexts` / `inputMode`) and optional composer settings.
 *    Session/runtime fields such as `sdkSessionId` are resolved from the live
 *    target tab at execution time. `purpose` is optional UX/idempotency metadata that does not
 *    affect execution, and the `workspaceName` / `worktreeName` / `chatTitle`
 *    display fields are informational only.
 *  - `worktree_pipeline`: dispatches the pipeline identified by
 *    `pipelineId`. `target` chooses the destination: `global` runs with no
 *    project in the automation owner's scratch directory (`workspaceId`, if
 *    present, is inert); `new_worktree` provisions a fresh worktree on a code
 *    project; `task` runs in an existing worktree or Work Entry; `project`
 *    runs directory-scoped in the project folder. With `target` absent, code
 *    workspaces get a fresh worktree (optionally from `baseWorktreeId`) and a
 *    cowork workspace runs directory-scoped at its root — no worktree is
 *    created, and `baseWorktreeId` / `repoId` must be omitted. `inputs` is a
 *    plain string→string record so it can serialize over IPC; both
 *    validator and consumer must reject non-string values.
 *
 * Display fields (`pipelineName`, etc.) are optional and informational —
 * canonical lookups still flow through `workspaceId` / `pipelineId`.
 */
export type AutomationAction =
  | {
      type: 'app_advisor_prompt';
      /**
       * The Bot that runs the prompt (BOTS-15). Absent means the default Bot
       * (`app_advisor`), so every record saved before Bots reads unchanged.
       * A converting alias: conversion carries it as the workflow's `bot_id`
       * input. A custom Bot runs only through that workflow; its native run
       * is refused rather than posting to the default Bot.
       */
      botId?: BotId;
      /**
       * Existing App Advisor Work Entry to open the new chat in. Absent
       * creates a new Work Entry for every run.
       */
      workEntryId?: string;
      /**
       * Sidebar group (by name) that each run's new App Advisor Work Entry
       * joins; created with a random, preferably unused color when no group
       * has this name. Ignored when `workEntryId` targets an existing entry.
       */
      sidebarGroupName?: string;
      prompt: string;
      promptReferences?: ConfiguredPromptReference[];
      planMode?: boolean;
      model?: ChatModel;
      modelConfig?: AgentModelConfig;
      /** @deprecated Use modelConfig.thinkingLevel. */
      thinking?: ThinkingLevel;
      /** Full local plugin selections used by runtime picker surfaces. */
      pluginSelections?: ChatTabPluginSelections;
      /**
       * The writes a run may make on its project's shared connections
       * (CAN-6252), tool names by connection id; reads are always allowed and
       * absent allows no writes.
       */
      sharedConnectionWrites?: Record<string, string[]>;
      /** @deprecated Portable recommendation refs retained for compatibility. */
      plugins?: ShareablePluginRef[];
      /**
       * Tool-approval mode pinned for the created App Advisor chat. Absent
       * falls back to the standard App Advisor resolution chain.
       */
      approvalMode?: ApprovalMode;
    }
  | {
      type: 'standalone_prompt';
      chatProjectId: string;
      /**
       * Existing Work Entry of the cowork project to open the new chat in.
       * Absent creates a new Work Entry for every run.
       */
      workEntryId?: string;
      /**
       * Sidebar group (by name) that each run's new Work Entry
       * joins; created with a random, preferably unused color when no group
       * has this name. Ignored when `workEntryId` targets an existing entry.
       */
      sidebarGroupName?: string;
      prompt: string;
      promptReferences?: ConfiguredPromptReference[];
      planMode?: boolean;
      model?: ChatModel;
      modelConfig?: AgentModelConfig;
      /** @deprecated Use modelConfig.thinkingLevel. */
      thinking?: ThinkingLevel;
      /** Full local plugin selections used by runtime picker surfaces. */
      pluginSelections?: ChatTabPluginSelections;
      /**
       * The writes a run may make on its project's shared connections
       * (CAN-6252), tool names by connection id; reads are always allowed and
       * absent allows no writes.
       */
      sharedConnectionWrites?: Record<string, string[]>;
      /** @deprecated Portable recommendation refs retained for compatibility. */
      plugins?: ShareablePluginRef[];
      /**
       * Tool-approval mode pinned for the created chat (Home composer
       * carry-forward). Absent falls back to the standard resolution chain
       * (`tabMode -> hookMode -> workspaceDefault -> canopyJsonDefault ->
       * surface default -> 'ask'`).
       */
      approvalMode?: ApprovalMode;
    }
  | {
      type: 'worktree_prompt';
      workspaceId: string;
      baseWorktreeId?: string;
      /** Create a new branch from this local or remote base branch. */
      baseBranch?: string;
      /**
       * Check out an existing local or remote branch for the new worktree
       * instead of creating one. Mutually exclusive with `baseWorktreeId`
       * and `baseBranch`.
       */
      existingBranch?: string;
      /**
       * Open the new chat on this already-existing worktree instead of
       * provisioning one. No worktree is created and no setup scripts run;
       * the run fails when the worktree does not exist in the target
       * workspace. Mutually exclusive with `baseWorktreeId`, `baseBranch`, and
       * `existingBranch`.
       */
      existingWorktreeId?: string;
      /**
       * Sidebar group (by name) that each run's new worktree joins; created
       * with a random, preferably unused color when no group has this name.
       * Ignored when `existingWorktreeId` targets an existing worktree or
       * `baseWorktreeId` stacks the new worktree under its base.
       */
      sidebarGroupName?: string;
      prompt: string;
      promptReferences?: ConfiguredPromptReference[];
      model?: ChatModel;
      modelConfig?: AgentModelConfig;
      /** @deprecated Use modelConfig.thinkingLevel. */
      thinking?: ThinkingLevel;
      /** Full local plugin selections used by runtime picker surfaces. */
      pluginSelections?: ChatTabPluginSelections;
      /**
       * The writes a run may make on its project's shared connections
       * (CAN-6252), tool names by connection id; reads are always allowed and
       * absent allows no writes.
       */
      sharedConnectionWrites?: Record<string, string[]>;
      /** @deprecated Portable recommendation refs retained for compatibility. */
      plugins?: ShareablePluginRef[];
      planMode?: boolean;
      /**
       * Tool-approval mode pinned for the created chat (Home composer
       * carry-forward). Absent falls back to the standard resolution chain.
       */
      approvalMode?: ApprovalMode;
      interfaceMode?: ChatInterfaceMode;
      /**
       * Optional metadata for UX purposes. Does not change execution:
       * `scheduled_task` tags a Home-composer deferred-provisioning
       * scheduled send.
       */
      purpose?: 'scheduled_task';
      /** Informational display label only — execution targets `workspaceId`. */
      workspaceName?: string;
    }
  | {
      type: 'worktree_session_prompt';
      /** Target workspace id of the existing worktree chat session. */
      workspaceId: string;
      /** Target worktree id of the existing worktree chat session. */
      worktreeId: string;
      /** Target chat/tab id of the existing worktree chat session. */
      chatId: string;
      /** User-authored chat input. Must be non-empty after trimming. */
      prompt: string;
      promptReferences?: ConfiguredPromptReference[];
      model?: ChatModel;
      modelConfig?: AgentModelConfig;
      planMode?: boolean;
      approvalMode?: ApprovalMode;
      pluginSelections?: ChatTabPluginSelections;
      /** As the other prompt actions (CAN-6252). */
      sharedConnectionWrites?: Record<string, string[]>;
      plugins?: ShareablePluginRef[];
      fileReferences?: FileReference[];
      attachmentPaths?: string[];
      attachmentPromptContexts?: ChatAttachmentPromptContext[];
      inputMode?: 'typed' | 'voice';
      /**
       * Optional metadata for UX/idempotency. Does not change execution:
       * `usage_limit_resume` tags the auto-generated "Schedule Resume" action
       * (so the banner can avoid creating a duplicate resume for the same
       * chat); `scheduled_send` tags a generic composer-scheduled send.
       */
      purpose?: 'usage_limit_resume' | 'scheduled_send';
      resumeWhen?: 'provider_usage_clear';
      usageResumeInterruption?: UsageLimitResumeInterruption;
      /** Informational display label only — execution targets `workspaceId`. */
      workspaceName?: string;
      /** Informational display label only — execution targets `worktreeId`. */
      worktreeName?: string;
      /** Informational display label only — execution targets `chatId`. */
      chatTitle?: string;
    }
  | {
      type: 'worktree_pipeline';
      /** Absent keeps the legacy destination; see {@link AutomationPipelineTarget}. */
      target?: AutomationPipelineTarget;
      /** Required unless `target.kind` is `global`, where it is inert. */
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
      /**
       * Persisted per-alias model preferences, keyed by alias id. Values are
       * `PipelineModelAliasPreference` (typed as `unknown` here to avoid a
       * circular import with `types/pipeline.ts`; validated/narrowed by the
       * backend automations layer). May carry `reset` markers so a saved
       * automation reproduces a reset choice on every run.
       */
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

/** Where a `worktree_pipeline` automation runs. Absent means today's behavior. */
export type AutomationPipelineTarget =
  | { kind: 'global' }
  | { kind: 'new_worktree' }
  | { kind: 'task'; taskId: string }
  | { kind: 'project' };

/**
 * Optional structured result captured by the scheduler when an automation
 * finishes. Each field corresponds to the entity the matching
 * {@link AutomationAction} variant produces; consumers must tolerate any
 * subset being populated because variants only emit the fields they own.
 */
export interface AutomationRunResult {
  appAdvisorChatId?: string;
  standaloneChatId?: string;
  projectId?: string;
  worktreeId?: string;
  chatId?: string;
  /**
   * The dispatched turn's user-message id, when the action sent a chat
   * message. Lets `automation_run` watcher correlations match the dispatched
   * turn specifically instead of any turn of the target chat (a run_now can
   * queue behind an already-active turn).
   */
  userMessageId?: string;
  pipelineExecutionId?: string;
}

/**
 * Canonical persisted record for a triggered activity. Stored by the
 * main-process automations service and broadcast verbatim to the renderer
 * via {@link AutomationsListResponse} and the
 * `automations:changed` broadcast.
 *
 * Transport invariants:
 *  - `version` is pinned to `1` so future migrations can be discriminated
 *    on read.
 *  - `createdAt` / `updatedAt` / `lastRunAt` / `nextRunAt` /
 *    `lastScheduledFor` / `lastResult.completedAt` are ISO 8601 strings.
 *  - `nextRunAt` is the scheduler's prediction for the next fire time and
 *    may lag behind the renderer's local calculation; renderer code MUST
 *    treat the cron helper's output as the source of truth for previews.
 *  - `failureCount` is the count of consecutive failures since the last
 *    successful run. Reset to zero on success.
 */
/**
 * A local automation's standing grant to republish one shared artifact
 * (CAN-8019, docs/shared-artifacts.md#scheduled-republish-can-8019). Written
 * only by main: a request never carries it, a share never copies it, and a
 * duplicate or install never inherits it, since a grant is bound to one
 * automation id. It holds ids and a title, never content; the grant id is not
 * a bearer secret (only its granter can use it).
 */
export interface AutomationArtifactRepublishBinding {
  version: 1;
  /** The cloud account that holds the grant (D8). */
  accountId: string;
  artifactId: string;
  grantId: string;
  /** For the editor only; main refreshes it at grant creation and on each run. */
  artifactTitle: string;
  /** Set when the server last refused this grant; the editor shows it. */
  refusedAt?: string;
  /** An interrupted grant replacement requires a fresh artifact selection. */
  reselectionRequired?: true;
  /**
   * CAN-8220: for a workflow automation, the `nativeGrantContentHash` digest
   * of the workflow's stored content when the person bound it. A run holds
   * the grant only for this content or the content the person last saved.
   */
  workflowContentHash?: string;
}

/**
 * The editor's request for {@link ScheduledActivity.artifactRepublish}: the
 * chosen artifact only. `null` turns it off; omitted preserves it. Accepted
 * only from a person's editor (A11): agents, Orchestrator tools, the CLI,
 * Remote Control and installs are refused.
 */
export interface AutomationArtifactRepublishRequest {
  artifactId: string;
}

/**
 * Why a save's grant call failed (CAN-8019): a protocol error kind and an
 * optional `core.sharedArtifact.*` code. The automation itself was saved.
 */
export interface AutomationArtifactRepublishFailure {
  kind: string;
  code?: string;
}

export interface ScheduledActivity {
  /**
   * CAN-8019: the standing republish grant, written only by main. Absent
   * means the automation updates no artifact.
   */
  artifactRepublish?: AutomationArtifactRepublishBinding;
  /** Declared restrictions; effective contexts are resolved for each write/run. */
  targetRequirement?: SharedAutomationTargetRequirement;
  /** Explicit local clearing takes precedence over a legacy remote declaration. */
  targetRequirementCleared?: true;
  /**
   * BOTS-27 (D6): why main turned this schedule off, shown with it: the Bot
   * it belongs to was deleted. Written only by main; removed when the
   * schedule is turned on again or the Bot is restored.
   */
  disabledReason?: string;
  /** Context captured by the host when enabled; never navigation at trigger time. */
  executionContext?: string;
  /**
   * Where the schedule fires (CAN-6183, decision P3): an
   * `AutomationExecutionLocation`. Absent or `local` fires on this desktop.
   * `cloud` marks a stub: the schedule is stored and fired server-side, as
   * `cloudSchedule` names it, and this desktop never fires it. A location
   * this desktop doesn't know is kept as written and never fired, so the
   * field is a string here.
   */
  executionLocation?: string;
  /** The server record a `cloud` stub stands for. */
  cloudSchedule?: AutomationCloudScheduleStub;
  /**
   * Renderer projection only, never stored (CAN-6183): the server record of
   * a `cloud` stub as main last read it. Its values are shown in place of
   * the stub's, so desktop and web show one schedule; absent while main has
   * not read it.
   */
  cloudRecord?: PipelineSchedule;
  version: 1;
  id: string;
  name: string;
  enabled: boolean;
  /**
   * Trigger configuration. The field name remains `schedule` for persisted
   * compatibility; new code should treat it as the automation trigger.
   */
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
  };
  /**
   * Set when a pinned shared pipeline changed remotely. The scheduler keeps
   * the activity enabled but blocks dispatch until the user reviews and
   * approves the current install pin.
   */
  sharedPipelineReview?: {
    detectedAt: string;
    remoteId: string;
    pipelineName?: string;
  };
  failureCount: number;
  /**
   * Optional shell command evaluated before the action runs. Exit 0 runs the
   * action; any non-zero exit skips it (run status `skipped`); a spawn error
   * or timeout is a failure. The command's trimmed stdout is exposed to
   * prompt-bearing action types as `{{CANOPY_AUTOMATION_IF_CMD_OUTPUT}}`.
   */
  ifCommand?: string;
  /**
   * Author-side share metadata: set when this local automation has been
   * shared to Canopy Cloud (CAN-1581), cleared on unshare. Mirrors the
   * shared-Agent remote-metadata pattern.
   */
  remote?: AutomationRemoteMetadata;
  /**
   * Recipient-side provenance: set when this local automation was installed
   * from a team/org or public share. Installed copies are independent; this
   * metadata powers the update-available badge, analytics dedupe, and the
   * origin used to authorize the copy.
   */
  installedFrom?: AutomationInstalledFromMetadata;
  /**
   * Workspace context in scope when a public share was installed, captured by
   * the host (never accepted from a caller). A public install belongs to this
   * context; absent means Personal.
   */
  publicInstallContext?: string;
  /**
   * The agent chat that last wrote this automation, recorded by main from a
   * trusted caller and never accepted from a request body. Never shared.
   */
  agentAuthor?: PipelineAgentAuthor;
  /** Main-only attribution for changes to this schedule. */
  workflowProvenance?: WorkflowProvenanceLog;
  /**
   * Main-only sender facts for a `projects.schedule_message` activity. Set
   * only by that trusted action; generic create/update and IPC never accept
   * it, and edits keep it. Top-level so older binaries keep it on edit.
   */
  agentScheduledSend?: AgentScheduledSend;
  /**
   * Renderer projection only, never stored (CAN-4551): the pipeline this
   * automation owns, as main validated its marker. While `chatEditable`,
   * `action` is the chat action the pipeline stands for, and a save of it
   * regenerates the pipeline; otherwise the pipeline was edited by hand.
   * `storedAction` is the action main stores and runs. Sharing uses it unless
   * the validated chat projection carries an Agent or an installed package.
   */
  ownedPipeline?: {
    pipelineId: string;
    chatEditable: boolean;
    storedAction: AutomationAction;
    /**
     * CAN-5782: the chat action the pipeline stands for, kept when
     * `chatEditable` is false because other schedules share the pipeline.
     * Chat surfaces read it to find the chat this schedule sends to.
     */
    chatAction?: AutomationAction;
    /** CAN-5782: an agent wrote the pipeline and main granted its runs. */
    agentGranted?: boolean;
  };
  /**
   * Renderer projection only, never stored (CAN-5782): this record is a
   * schedule of a workflow page. `owner` is the record that holds the owner
   * marker. `agentOrigin` means its runs act for an agent, as a run of it
   * would now (CAN-8149): false once a person's later save of the pipeline
   * took them over. `agentOriginScope` says what the agent wrote:
   * `'workflow'` when an agent wrote the pipeline last, `'schedule'` when
   * only the record's agent author holds the runs. A host older than
   * CAN-8149 omits it; read it through `workflowScheduleAgentNotice`.
   */
  workflowSchedule?: {
    pipelineId: string;
    owner: boolean;
    agentOrigin: boolean;
    agentOriginScope?: 'workflow' | 'schedule';
    /**
     * CAN-8150: why a fire of it on this computer would be skipped, by the
     * rule fires apply (`scheduleTriggerStop`): its workflow lacks the
     * Manual trigger its agent author needs, or has neither trigger.
     * Absent while it can run. Read it through `workflowScheduleStop`.
     */
    triggerStop?: 'manual_missing' | 'no_trigger';
  };
  /**
   * Renderer projection only, never stored (CAN-7409): who added a schedule
   * that runs no local user workflow (no `workflowSchedule`), for its "Added
   * by" line. Main reads it from the record's own history on the windows'
   * list; absent when the app itself added it or no maker is known. A
   * workflow's schedules read their Workflow page's History instead.
   */
  addedBy?: ScheduledActivityAddedBy;
  /**
   * Local pipelines this automation's prompt uses, chosen by the author and
   * carried into the capability package when the automation is shared.
   * Additive: older binaries ignore it.
   */
  dependencies?: AutomationDependencies;
  /**
   * Main-written (CAN-9022): the chat tab beside the Orchestrator's Primary
   * this automation's runs post to while the Bots experiment is on and it has
   * no chosen task. Reused while the tab is still open; a closed or archived
   * tab is replaced on the next run. Never reused when another automation's
   * record names the same tab.
   */
  primaryTabChatId?: string;
}

/**
 * Who added a schedule, as its "Added by" line names them (CAN-7409): the
 * person, a Bot, or an agent and the project its chat is in. The Workflow
 * Assistant and a web MCP client read as an agent. Nothing else of the
 * record's history reaches the window.
 */
export type ScheduledActivityAddedBy =
  | { kind: 'person' }
  | { kind: 'bot'; botId: string }
  | { kind: 'agent'; projectId?: string };

/**
 * A local pipeline an automation depends on. For `project`, `pipelineId` is
 * the project pipeline's path-derived identity the pipeline store uses.
 */
export interface AutomationPipelineDependency {
  pipelineId: string;
  source: 'user' | 'project';
}

export interface AutomationDependencies {
  pipelines: AutomationPipelineDependency[];
}

/**
 * Recipient-side record of one packaged prompt dependency pipeline: the local
 * pipeline materialized for the share's `key` and the hash of the bytes last
 * written to it.
 */
export interface AutomationInstalledPipelineDependency {
  key: string;
  localPipelineId: string;
  pipelineContentHash: string;
}

/**
 * Sender facts captured when an agent scheduled a message. Each run rebinds
 * them to that run's input ID and revalidates the owner rule before delivery.
 */
export interface AgentScheduledSend {
  version: 1;
  agentSent: ChatAgentSentInfo;
  provenance: AgentSenderProvenance;
}

/**
 * The server record a cloud schedule stub stands for (CAN-6183). The stub is
 * stored with `enabled: false`, so a desktop that predates
 * `executionLocation` never fires it; the server record holds on/off.
 */
export interface AutomationCloudScheduleStub {
  /** The server's `scheduleId`; absent while the move has not finished. */
  scheduleId?: string;
  /** The cloud account that owns it; another account's stub is never acted on. */
  accountId: string;
  movedAt: string;
  /** Whether the local record was on, restored if the move doesn't finish. */
  localEnabled: boolean;
  /**
   * The idempotency key of a move back that has not finished, kept so a
   * retry replays the server's answer instead of finding the record gone.
   */
  moveBackKey?: string;
  /**
   * The destination the record had here, when the move re-pointed it at a
   * cloud project or task (CAN-6917): a move back restores it, since a
   * cloud project's id names nothing on this computer.
   */
  localDestination?: AutomationCloudScheduleLocalDestination;
  /**
   * Set while the server record exists but is held off until the move
   * finishes its model check (CAN-6917); moving again resumes it.
   */
  enabling?: true;
}

/** A `worktree_pipeline` action's destination fields, as stored here. */
export interface AutomationCloudScheduleLocalDestination {
  target?: Extract<AutomationAction, { type: 'worktree_pipeline' }>['target'];
  workspaceId?: string;
  baseWorktreeId?: string;
  repoId?: string;
}

/** Where a schedule may run: this computer, or the cloud (CAN-6917). */
export type AutomationScheduleLocation = 'local' | 'cloud';

/** A cloud place a schedule's destination may be re-pointed at. */
export interface AutomationCloudDestinationCandidate {
  destination: PipelineScheduleDestination;
  /** The cloud project's name, and the task's when it names one. */
  label: string;
}

/** Moves a workflow schedule to the cloud or back (the Run in control). */
export interface AutomationScheduleMoveRequest {
  id: string;
  to: AutomationScheduleLocation;
  /** The cloud project or task the person picked, when the move asked. */
  destination?: PipelineScheduleDestination;
  /**
   * Replacements for model steps the cloud can't run, when the move asked,
   * with the preflight they were chosen for: a workflow or model policy
   * that changed since asks again.
   */
  models?: AutomationScheduleMoveModels;
}

/** Confirmed cloud models, bound to the preflight the person reviewed. */
export interface AutomationScheduleMoveModels {
  definitionHash: string;
  policyFingerprint: string;
  choices: CloudModelChoice[];
}

/**
 * A move's answer. Besides success and a refusal, a move to the cloud may
 * ask the person to pick a cloud destination (nothing moved yet), or
 * replacements for model steps the cloud can't run (the schedule is paused
 * here and held off in the cloud meanwhile; moving back undoes it). Either
 * way the move is sent again with the choice.
 */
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

/** Author-side link from a local automation to its Canopy Cloud share. */
export interface AutomationRemoteMetadata {
  /** Cloud account that owns this author-side remote link. */
  accountId?: string;
  /** Server-side shared resource UUID. */
  remoteId: string;
  /** Server-computed content hash at the last successful share/update. */
  contentHash: string;
  /**
   * SHA-256 of `automationShareContentKey` for the automation as main read
   * it when that share started (CAN-8242). The share panel compares it with
   * the automation it shows to say "Changes not published". Absent on links
   * written before it existed.
   */
  localContentHash?: string;
  shareScope: 'private' | 'team' | 'organization';
  sharedAt: string;
}

/** Recipient-side provenance for an installed shared automation. */
export interface AutomationInstalledFromMetadata {
  /** Server-side shared resource UUID of the source share. */
  remoteId: string;
  /** Content hash of the source document at install time. */
  contentHash: string;
  installedAt: string;
  /** Distinguishes anonymous public-share provenance from team/org shares. */
  sourceKind?: 'shared' | 'public' | 'curated';
  /** Local pipeline materialized from an inline shared definition. */
  bundledPipelineLocalId?: string;
  /** Hash of the inline pipeline bytes last written to that local pipeline. */
  bundledPipelineContentHash?: string;
  /**
   * Packaged prompt dependency pipelines materialized for this install, one
   * per share key. The `worktree_pipeline` action's own pipeline (key
   * `action`) stays in `bundledPipelineLocalId` / `bundledPipelineContentHash`.
   */
  pipelineDependencies?: AutomationInstalledPipelineDependency[];
  /** Capability package that must be present before this automation can run. */
  capabilityPackage?: PipelinePackageRef;
  /**
   * The shared run-condition command the recipient approved, as stored in
   * `ifCommand`. While the gate still matches it, a later revision that drops
   * the command clears the gate too.
   */
  approvedRunCondition?: string;
  /** Set when the source share was found revoked/unreachable. */
  staleAt?: string;
  /** Client-side dedupe stamps for the fire-and-forget analytics events. */
  firstEnableReportedAt?: string;
  firstSuccessReportedAt?: string;
}

/**
 * Per-run record emitted by the trigger scheduler when an activity fires.
 * `manual` marks runs triggered by `automations.runNow` so the UI can
 * distinguish trigger-fired vs. on-demand history rows. `scheduledFor` is the ISO timestamp
 * the run was *supposed* to fire at (used for dedupe across DST fall-back
 * overlaps); `startedAt` is the actual dispatch time.
 */
export interface ScheduledActivityRun {
  /** Immutable binding of this run, inherited by watcher follow-ups. */
  executionContext?: string;
  id: string;
  activityId: string;
  activityName: string;
  scheduledFor: string;
  manual: boolean;
  trigger?: AutomationRunTrigger;
  /** Absent means `local`; `cloud` runs come from a cloud schedule (CAN-6183). */
  executionLocation?: AutomationExecutionLocation;
  status: AutomationRunStatus;
  startedAt: string;
  completedAt?: string;
  durationMs?: number;
  recovered?: boolean;
  /** True only while the pre-dispatch If Command can still be aborted. */
  cancellable?: boolean;
  target?: AutomationRunTarget;
  ifCommandOutput?: string;
  ifCommandError?: string;
  omittedCount?: number;
  /** The omitted count is a lower bound because enumeration hit a safety cap. */
  missedOccurrencesTruncated?: boolean;
  error?: string;
  /** Set with `error` on a failed run whose cause is known. */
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

/**
 * Response to `automations.list`. Carries the full activity list plus a
 * bounded slice of recent runs so the UI can render history without a
 * second round trip. The main process is the source of truth for the
 * recent-runs window — renderer code must not trim/extend the array on
 * read.
 */
export interface AutomationsListResponse {
  activities: Array<ScheduledActivity & { target?: WorkflowTarget }>;
  recentRuns: ScheduledActivityRun[];
}

/**
 * Optional request for `automations.list`. `selected-context` narrows the
 * snapshot to the selected Personal or organization context, the same way
 * the main process scopes App Advisor tool calls (CAN-3448).
 */
export interface AutomationsListRequest {
  scope?: 'all' | 'selected-context';
  includeWorkflowTargets?: boolean;
}

/**
 * Request shape for `automations.create`. `enabled` defaults to `true` when
 * omitted — the backend is responsible for normalizing the default before
 * persisting.
 */
export interface AutomationCreateRequest {
  targetRequirement?: SharedAutomationTargetRequirement;
  name: string;
  /**
   * Trigger configuration. The request field remains `schedule` for IPC
   * compatibility with existing callers.
   */
  schedule: AutomationTrigger;
  action: AutomationAction;
  enabled?: boolean;
  /** Optional pre-action gate command. See {@link ScheduledActivity.ifCommand}. */
  ifCommand?: string;
  /**
   * Recipient-side provenance stamped when this activity is created by the
   * shared-Automation install wizard (CAN-1581). Never set for locally
   * authored activities.
   */
  installedFrom?: AutomationInstalledFromMetadata;
  /** Local pipelines the prompt uses. See {@link ScheduledActivity.dependencies}. */
  dependencies?: AutomationDependencies;
  /** CAN-8019: keep an artifact updated. Editor only; see the type. */
  artifactRepublish?: AutomationArtifactRepublishRequest | null;
  /**
   * Owner to bind the automation to (`personal` / `org:<uuid>`). Validated
   * against the account; absent binds the selected context. Only trusted host
   * callers may set it. Like a selected context, it follows the destination's
   * owner when they differ, and turning the automation on rebinds it.
   */
  executionContext?: string;
}

/**
 * Request shape for `automations.update`. Any field other than `id` is
 * treated as a patch — omitted fields preserve the persisted value. The
 * backend re-runs schedule/action validation when those fields are present.
 */
export interface AutomationUpdateRequest {
  /** Omission preserves the declaration; null clears it through a shared update. */
  targetRequirement?: SharedAutomationTargetRequirement | null;
  id: string;
  name?: string;
  /** Trigger patch; field name kept for IPC compatibility. */
  schedule?: AutomationTrigger;
  action?: AutomationAction;
  enabled?: boolean;
  /**
   * Pre-action gate command patch. An empty string clears the configured
   * command; a non-empty string sets it; `undefined` preserves the existing
   * value.
   */
  ifCommand?: string;
  /**
   * Provenance patch applied when the install wizard re-applies a remote
   * update to an installed copy (CAN-1581): refreshes the recorded source
   * contentHash. `undefined` preserves the existing value.
   */
  installedFrom?: AutomationInstalledFromMetadata;
  /**
   * Dependency patch: an object replaces the stored list, `null` clears it,
   * and `undefined` preserves the existing value.
   */
  dependencies?: AutomationDependencies | null;
  /**
   * CAN-8019: an artifact chooses (or, sent again while refused, retries)
   * the grant, `null` turns it off and revokes it, `undefined` preserves it.
   * Editor only; see {@link AutomationArtifactRepublishRequest}.
   */
  artifactRepublish?: AutomationArtifactRepublishRequest | null;
}

/** Request shape for `automations.delete`. */
export interface AutomationDeleteRequest {
  id: string;
  pendingUsageLimitResumeOnly?: boolean;
  /**
   * CAN-5782: when this is the last schedule of a workflow page, keep the
   * pipeline as a manual workflow with this schedule's run values, instead of
   * deleting it. Refused for an installed record or an agent-granted
   * pipeline. Another schedule on the pipeline always keeps it.
   */
  keepPipeline?: boolean;
  /**
   * CAN-5782: delete the whole workflow page this record schedules: every
   * schedule and the pipeline, in one write, refused while any schedule runs.
   * For a record that isn't a workflow schedule, deletes just the record.
   */
  workflow?: boolean;
}

/** Request shape for `automations.runNow`. */
export interface AutomationRunNowRequest {
  id: string;
}

/** Request shape for natural-language cron generation. */
export interface AutomationCronGenerateRequest {
  description: string;
}

export type AutomationCronGenerateResponse =
  | { ok: true; expression: string }
  | { ok: false; error: string };

/** Request shape for natural-language If Command generation. */
export interface AutomationIfCommandGenerateRequest {
  description: string;
  currentCommand?: string;
}

export type AutomationIfCommandGenerateResponse =
  | { ok: true; command: string }
  | { ok: false; error: string };

/**
 * Discriminated response shape for `automations.create`, `automations.update`,
 * `automations.delete`, `automations.runNow`, and `automations.cancelRun`.
 *
 * - `ok: true` carries the updated `activity` (for create/update/delete) and,
 *   for `runNow`, the freshly dispatched `run`.
 * - `ok: false` carries a human-readable `error` string. Callers must surface
 *   this directly — the backend does not localize error codes.
 */
export type AutomationMutationResponse =
  | {
      ok: true;
      activity?: ScheduledActivity;
      run?: ScheduledActivityRun;
      /** Create only: false when an existing activity satisfied the request. */
      created?: boolean;
      /**
       * CAN-8019: the automation saved, but its republish grant call failed;
       * the form shows this without closing.
       */
      artifactRepublishFailure?: AutomationArtifactRepublishFailure;
    }
  | { ok: false; error: string; coworkFolderMissing?: CoworkFolderMissing };

// ---------------------------------------------------------------------------
// Shared-Automation cloud CRUD (CAN-1581). Desktop-local request shapes,
// mirroring the shared-Agent rail: the wire DTOs in
// `@canopy/protocol/automations` carry a `serverId`, but the desktop talks to
// exactly one connected Canopy Cloud, so these IPC requests are serverId-free
// (the same convention as `types/agent-models.ts`). Create/update carry the
// local `activityId` because the portable document deliberately strips every
// local identifier — the main process needs it to write the author-side
// {@link AutomationRemoteMetadata} back onto the source activity.
// ---------------------------------------------------------------------------

/** Desktop-local request to list shared Automations (serverId-free). */
export interface ListSharedAutomationsIpcRequest {
  limit?: number;
  cursor?: string;
  query?: string;
  createdBy?: 'me' | 'anyone';
}

/** Desktop-local request to create a shared Automation (serverId-free). */
export interface CreateSharedAutomationIpcRequest {
  /** Local {@link ScheduledActivity.id} that receives the remote metadata. */
  activityId: string;
  automation: SharedAutomationDocument;
  shareScope?: AutomationShareScope;
  teamId?: string;
  organizationId?: string;
  committedPackageUploadId?: string;
  /** Fork lineage: the shared automation this copy was installed from. */
  savedFrom?: { remoteId: string; contentHash: string };
}

/** Desktop-local request to update a shared Automation (serverId-free). */
export interface UpdateSharedAutomationIpcRequest {
  /** Local {@link ScheduledActivity.id} that receives the remote metadata. */
  activityId: string;
  /** Server-side shared resource UUID. */
  automationId: string;
  automation: SharedAutomationDocument;
  expectedContentHash?: string;
  shareScope?: AutomationShareScope;
  teamId?: string;
  organizationId?: string;
  committedPackageUploadId?: string;
  revokePublicShare?: PublicShareVersion;
}

/** Desktop-local request to delete (unshare) a shared Automation. */
export interface DeleteSharedAutomationIpcRequest {
  /** Server-side shared resource UUID. */
  automationId: string;
}

export interface AnalyzeAutomationCapabilityPackageRequest {
  rawContent: string;
  activityId?: string;
  selections: ChatTabPluginSelections;
  /**
   * The automation action's prompt, scanned for invocation tokens the same way
   * a pipeline step prompt is. Omitted for actions that carry no prompt.
   */
  promptText?: string;
  worktree?: { projectId: string; worktreeId: string; repoId?: string };
  pipelineContent?: string;
  /** Tokens the author marked as not commands, echoed back by the analysis. */
  dismissedInvocations?: PipelinePackageInvocationDismissal[];
  /** The automation's stored `dependencies.pipelines` plus manual adds. */
  pipelineDependencies?: AutomationPipelineDependency[];
  /** Keys of the optional (name-matched) pipelines the author selected. */
  pipelineSelections?: string[];
  /** Share audience; some content (file assets) is not allowed for Public. */
  audience?: 'private' | 'team' | 'organization' | 'public';
  /** Pipeline references the author marked as not dependencies. */
  dismissedReferences?: PipelinePackageReferenceDismissal[];
  /**
   * False when the server can't publish v5 documents: the share keeps its
   * pre-v5 shape, with no pipeline detected or packaged.
   */
  packagePipelines?: boolean;
}

export type CommitAutomationCapabilityPackageRequest =
  | {
      analysisId: string;
      selectedOptionalResourceIds?: string[];
    }
  | {
      /** Re-upload the verified package already installed for this automation. */
      localAutomationId: string;
      packageRef: PipelinePackageRef;
      /**
       * Current hash of the content that determines the package identity, or
       * `null` when it can no longer be read.
       */
      expectedPackageContentHash?: string | null;
    }
  | {
      /**
       * Rebuild the package installed for this automation for the workflow it
       * runs, and upload that (CAN-6455): the same files, bound to the
       * workflow's send step and keyed to `reboundWorkflow`. For a packaged
       * install shared as its workflow.
       */
      localAutomationId: string;
      packageRef: PipelinePackageRef;
      /** Hash of the chat projection the install is pinned to. */
      expectedPackageContentHash: string;
      /**
       * The exact workflow YAML the shared document carries inline. Main
       * checks it against the automation's stored workflow.
       */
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
  /** @deprecated Use source: 'public'. */
  publicShare?: boolean;
}

/** A packaged pipeline already installed locally for this share key. */
export interface AutomationExistingPipelineInstall {
  key: string;
  localPipelineId: string;
  /** Hash the local pipeline must still have to be updated in place. */
  expectedContentHash: string;
}

/**
 * Stage A of an automation install: materialize the package's
 * `automation_pipeline` resources as local pipelines before the automation
 * exists. Idempotent; refuses before writing anything when a recorded local
 * pipeline was edited or a blob does not match its hash.
 */
export type InstallAutomationPipelinesRequest =
  AutomationCapabilityPackageRequest & {
    stage: 'pipelines';
    existingPipelines?: AutomationExistingPipelineInstall[];
  };

export interface InstallAutomationPipelinesResponse {
  pipelines: Array<{
    key: string;
    localPipelineId: string;
    pipelineContentHash: string;
    outcome: 'created' | 'reused' | 'kept';
  }>;
}

/**
 * The update review's read of Stage A: the same checks (a locally edited
 * recorded pipeline or a blob that does not match its hash refuses), and what
 * Stage A would do per key, without saving a pipeline, an install record or
 * a file. Only the package cache is filled, as Stage A would.
 */
export type PreviewAutomationPipelinesRequest =
  AutomationCapabilityPackageRequest & {
    stage: 'pipelines-preview';
    existingPipelines?: AutomationExistingPipelineInstall[];
  };

/** How installing changes the files one packaged asset put on this computer. */
export interface AutomationPipelineAssetChanges {
  assetId: string;
  installMode: PipelineAssetInstallMode;
  /** Missing here, so install writes them. Asset-relative paths. */
  added: string[];
  /** The share changed them and install overwrites them (`replace`). */
  updated: string[];
  /** Edited here since they were installed, and install overwrites them (`replace`). */
  overwritten: string[];
  /** Differ from the share and stay as they are here (`seed`). */
  kept: string[];
}

export interface PreviewAutomationPipelinesResponse {
  pipelines: Array<{
    key: string;
    /** The local pipeline Stage A would use; absent when it would create one. */
    localPipelineId?: string;
    pipelineContentHash: string;
    outcome: 'created' | 'reused' | 'kept';
    /** Whether Stage A would rewrite `localPipelineId` with the shared YAML. */
    rewrites: boolean;
    /** The shared YAML, for review. */
    rawPipeline: string;
    /** Per asset, only for a pipeline already on this computer. */
    assetChanges: AutomationPipelineAssetChanges[];
  }>;
}

/** Stage B (record the automation-owner install) or removal. */
export type InstallAutomationCapabilityPackageForAutomationRequest =
  | (AutomationCapabilityPackageRequest & {
      localAutomationId: string;
      /** Baseline hash of the installed, recipient-bound automation content. */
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

/**
 * CAN-8147: installs a shared automation, or applies its update to an
 * installed copy, in one main-owned step: the bundled workflow, the
 * schedule, its capability package and, for a fresh copy, turning it on.
 * Main reads the installed copy, saves the bundled workflow and builds the
 * schedule from the share and the person's choices; a failure puts every
 * part, and its history, back as it was.
 */
export interface InstallSharedAutomationRequest {
  /** The share as the dialog reviewed it. */
  share: SharedAutomationInstallSource;
  /**
   * The person's choices. Main sets the bundled workflow's local id itself
   * and ignores one sent here.
   */
  bindings: InstallSharedAutomationBindings;
  /** When the person confirmed the install. */
  installedAt: string;
  /** Where the share came from. */
  source: 'shared' | 'public' | 'curated';
  /** The installed copy whose update this applies; absent for a new copy. */
  existingAutomationId?: string;
  /** Leaves a new copy off instead of turning it on. */
  leaveDisabled?: boolean;
}

export type InstallSharedAutomationResponse =
  | { ok: true; automationId: string; outcome: 'installed' | 'updated' }
  | {
      ok: false;
      error: string;
      /** A fresh copy was refused when it was turned on; `error` says why. */
      enableRefused?: true;
      /** What the failed install's rollback could not put back. */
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
      /** Approval persisted, but the optional immediate run could not start. */
      runError?: string;
    }
  | { ok: false; error: string };

export interface ResolvedAutomationSharedPipelinePin {
  installPin: PipelineShareInstallPin;
  rawPipeline: string;
}

/**
 * Preload bridge surface for the renderer's automations store. Mirrors the
 * IPC channels declared under `IPC_CHANNELS.automations*`. Returned by
 * `window.api.automations`.
 */
export interface AutomationsApi {
  /** Snapshot the activity list plus recent runs; the full list unless scoped. */
  list(request?: AutomationsListRequest): Promise<AutomationsListResponse>;
  listArchiveImpact(
    target: ArchiveScheduleTarget,
  ): Promise<ArchiveScheduleImpact[]>;
  listRuns(
    request: AutomationRunHistoryRequest,
  ): Promise<AutomationRunHistoryResponse>;
  /** Create a new triggered activity. */
  create(request: AutomationCreateRequest): Promise<AutomationMutationResponse>;
  /** Patch an existing triggered activity by id. */
  update(request: AutomationUpdateRequest): Promise<AutomationMutationResponse>;
  /** Delete a triggered activity by id. */
  delete(request: AutomationDeleteRequest): Promise<AutomationMutationResponse>;
  /**
   * Dispatch an activity immediately, outside its normal schedule. Returns
   * the synthesized {@link ScheduledActivityRun} so the renderer can attach
   * it to the active history view without waiting for the next broadcast.
   */
  runNow(request: AutomationRunNowRequest): Promise<AutomationMutationResponse>;
  /**
   * Moves a workflow schedule to the cloud or back to this computer (the
   * Run in control, CAN-6917). A move to the cloud may ask for a cloud
   * destination or model replacements first.
   */
  moveSchedule(
    request: AutomationScheduleMoveRequest,
  ): Promise<AutomationScheduleMoveResponse>;
  cancelRun(
    request: AutomationCancelRunRequest,
  ): Promise<AutomationMutationResponse>;
  /** Generate a five-field cron expression from a natural-language schedule. */
  generateCron(
    request: AutomationCronGenerateRequest,
  ): Promise<AutomationCronGenerateResponse>;
  /** Generate an If Command shell snippet from a natural-language description. */
  generateIfCommand(
    request: AutomationIfCommandGenerateRequest,
  ): Promise<AutomationIfCommandGenerateResponse>;
  // ---- Shared-Automation cloud CRUD (CAN-1581) ---------------------------
  /** List shared Automations visible to the signed-in user. */
  listShared(
    request: ListSharedAutomationsIpcRequest,
  ): Promise<ListSharedAutomationsResponse>;
  /** Fetch one shared Automation with its full portable document. */
  getShared(automationId: string): Promise<SharedAutomationDetail>;
  // ---- Curated Automation catalog (Marketplace) --------------------------
  /** List one page of the curated Automation catalog. */
  listCurated(
    request?: ListCuratedAutomationsRequest,
  ): Promise<ListCuratedAutomationsResult>;
  /** Fetch one curated Automation with its full portable document. */
  getCurated(key: string): Promise<CuratedAutomationDetail>;
  /** Share an automation; writes remote metadata onto the source activity. */
  createShared(
    request: CreateSharedAutomationIpcRequest,
  ): Promise<ShareOperationResult<SharedAutomationDetail>>;
  /** Update a share; rewrites remote metadata onto the source activity. */
  updateShared(
    request: UpdateSharedAutomationIpcRequest,
  ): Promise<ShareOperationResult<SharedAutomationDetail>>;
  /** Unshare; clears remote metadata from every linked local activity. */
  deleteShared(request: DeleteSharedAutomationIpcRequest): Promise<void>;
  /** Publish (or re-pin) the public link for a shared automation. */
  publishPublicShare(
    automationId: string,
  ): Promise<SharedAutomationPublicShareInfo>;
  /** Revoke the public link; idempotent. */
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
  /** Stage A: materialize the package's pipelines before the automation exists. */
  installCapabilityPackage(
    request: InstallAutomationPipelinesRequest,
  ): Promise<InstallAutomationPipelinesResponse>;
  /** Stage A dry run for the update review; writes no pipeline or file. */
  installCapabilityPackage(
    request: PreviewAutomationPipelinesRequest,
  ): Promise<PreviewAutomationPipelinesResponse>;
  /** Stage B (after create) or removal. */
  installCapabilityPackage(
    request: InstallAutomationCapabilityPackageForAutomationRequest,
  ): Promise<void>;
  /** CAN-8147: the install dialog's one install or update step. */
  installShared(
    request: InstallSharedAutomationRequest,
  ): Promise<InstallSharedAutomationResponse>;
  verifySharedPipelineInstallPin(
    request: VerifyAutomationSharedPipelinePinRequest,
  ): Promise<PipelineShareInstallPin>;
  resolveSharedPipelineInstallPin(
    request: ResolveAutomationSharedPipelinePinRequest,
  ): Promise<ResolvedAutomationSharedPipelinePin>;
  /**
   * Approve the current version of a changed shared pipeline: re-pins the
   * automation to the previewed `installPin` and clears its pending review.
   */
  approveSharedPipelineReview(
    request: ApproveAutomationSharedPipelineReviewRequest,
  ): Promise<ApproveAutomationSharedPipelineReviewResponse>;
  /**
   * Subscribe to `automations:changed` broadcasts. The payload is a full
   * snapshot (same shape as {@link list}), not a delta. Returns an
   * unsubscribe function that detaches the underlying IPC listener.
   */
  onChanged(cb: (snapshot: AutomationsListResponse) => void): () => void;
}

/** A space whose notifications a user can tune: a code worktree, or a Cowork
 * Work Entry (which occupies the worktree slot of a Cowork workspace). */
export interface SpaceNotificationScope {
  projectId: string;
  worktreeId: string;
}

/** One space's saved choice as last acknowledged by the server. */
export interface SpaceNotificationSpaceState {
  /** Server notification space id, shared with web and mobile. */
  notificationSpaceId: string;
  revision: number;
  /** `null` is no override, which delivers All activity. */
  override: SpaceNotificationLevel | null;
  /** Transitions effective within the sync window, ascending by revision. */
  transitions: SpaceNotificationTransition[];
}

/**
 * Main-owned, read-only policy replica for the signed-in account (CAN-3615).
 * Persisted under app data so saved choices are enforced across restarts and
 * while offline; broadcast whole on every change.
 */
export interface SpaceNotificationPolicySnapshot {
  /** The account these choices belong to; `null` when signed out or a guest. */
  accountKey: string | null;
  /** The server accepts changes for this account. */
  writesEnabled: boolean;
  /** Server clock minus local clock, for ordering local occurrences. */
  serverOffsetMs: number;
  /** Last successful synchronization; `null` before the first. */
  syncedAt: string | null;
  /** Keyed by `spaceNotificationScopeKey`. Spaces without saved state are
   * absent and follow the default. */
  spaces: Record<string, SpaceNotificationSpaceState>;
}

export interface SpaceNotificationSetRequest extends SpaceNotificationScope {
  /** `null` is no override, which delivers All activity. */
  override: SpaceNotificationLevel | null;
  /** The revision the choice was made against. */
  expectedRevision: number;
}

/**
 * - `saved`: the server acknowledged the requested choice.
 * - `conflict`: another change landed first; the snapshot shows it.
 * - `unavailable`: signed out, a guest, or the space is not registered yet.
 * - `disabled`: the server is not accepting changes right now.
 * - `busy`: a notification for this space is being delivered; retry shortly.
 * - `failed`: not saved, or the outcome could not be confirmed.
 */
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

/** Preload bridge for per-space notification choices (CAN-3615). */
export interface SpaceNotificationsApi {
  getSnapshot(): Promise<SpaceNotificationPolicySnapshot>;
  /** Registers the space if needed and re-reads its saved choice. */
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

/**
 * Request shape for the watcher delete IPC. The renderer's
 * {@link AppAdvisorApi.deleteWatcher} continues to accept a plain string
 * watcher id for backwards compatibility — the preload normalizes the call
 * into this object before forwarding to `IPC_CHANNELS.appAdvisorWatcherDelete`.
 *
 * Semantics:
 *  - String input means `{ watcherId, notifySubscriber: false }`.
 *  - `notifySubscriber: true` instructs the backend to deliver a deletion
 *    notification to `watcher.destination` before removing the watcher. If
 *    delivery fails the watcher remains intact and the IPC resolves with
 *    `{ ok: false, error }`.
 *  - On success the backend deletes the watcher and broadcasts the updated
 *    snapshot on `IPC_CHANNELS.appAdvisorWatchersChanged`.
 */
export interface AppAdvisorWatcherDeleteRequest {
  watcherId: string;
  notifySubscriber?: boolean;
}

/**
 * Request shape for the renderer-initiated watcher create IPC
 * ({@link AppAdvisorApi.createWatcher} → `IPC_CHANNELS.appAdvisorWatcherCreate`).
 *
 * Unlike the provider `setup_watchers` tool — which deliberately omits any
 * destination so the model can never choose where a watcher posts — this IPC is
 * driven by a trusted user gesture in the desktop UI (the watcher modal's "Add"
 * action and the pipeline-run modal's recipient picker). The renderer therefore
 * supplies the destination explicitly. The backend still validates the
 * destination and target the same way it validates provider setup calls.
 */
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

/**
 * Request shape for the watcher follow-up-instruction update IPC
 * ({@link AppAdvisorApi.updateWatcher} → `IPC_CHANNELS.appAdvisorWatcherUpdate`).
 * An empty/whitespace `followUpInstruction` clears the stored instruction.
 */
export interface AppAdvisorWatcherUpdateRequest {
  watcherId: string;
  followUpInstruction?: string;
}

/**
 * Identifies a chat whose completion-watcher firing should be paused/resumed
 * while its watcher-management modal is open ({@link AppAdvisorApi.holdChatFiring}
 * / {@link AppAdvisorApi.releaseChatFiring}). While held, a chat-completion event
 * for this chat is recorded but not fired; the latest deferred completion is
 * replayed when firing is released so watchers the user adds mid-turn still fire.
 */
export interface AppAdvisorWatcherChatFiringHoldRequest {
  scope: 'worktree' | 'standalone';
  projectId: string;
  worktreeId: string;
  chatId: string;
}

// ---------------------------------------------------------------------------
// IPC API surface
// ---------------------------------------------------------------------------

/**
 * Lifecycle status of a Claude Worker terminal session, as rendered on the
 * Claude Workers page card. The worker session service is the single producer
 * of these values; `success`/`failure`/`cancelled`/`interrupted` are terminal
 * and the card is removed shortly after the corresponding settle event.
 */
export type WorkerStatus =
  | 'queued' // waiting on the concurrency cap
  | 'starting' // CLI launching
  | 'running' // turn in progress
  | 'success' // settled OK (card removed shortly after)
  | 'failure' // settled failed (card removed shortly after)
  | 'cancelled' // user cancelled
  | 'interrupted'; // PTY crash

/**
 * Renderer-facing snapshot of a single Claude Worker terminal session. This is
 * the locked transport contract between the main-process worker session service
 * (which emits exactly these fields) and the Workers page grid (which renders
 * exactly these fields). Keep it minimal — any addition is a contract change
 * that both the backend producer and the frontend consumer must re-ripple.
 */
export interface WorkerCardData {
  workerId: string;
  /** Worker kind, e.g. a background-helper kind or `'pipeline_agent_prompt'`. */
  kind: string;
  /** Display label / event-type shown on the card. */
  label: string;
  status: WorkerStatus;
  /** Identifier for the read-only xterm instance attached to the card. */
  terminalId: string;
  /** Epoch ms the worker started, for relative start-time display. */
  startedAt: number;
  // Identifiers — background-helper context OR pipeline context.
  projectId?: string;
  worktreeId?: string;
  chatId?: string;
  pipelineExecutionId?: string;
  stepId?: string;
  /** "Inspect" navigation target for the card. */
  linkTarget: AgentAuditLinkTarget;
}

/**
 * Pushed on `IPC_CHANNELS.workerStarted` when a worker session is created
 * (queued or launching). The renderer adds a card for the worker.
 */
export interface WorkerStartedEvent {
  worker: WorkerCardData;
}

/**
 * Pushed on `IPC_CHANNELS.workerUpdated` on status/field transitions. The
 * renderer merges `patch` into the existing card identified by `workerId`.
 */
export interface WorkerUpdatedEvent {
  workerId: string;
  patch: Partial<WorkerCardData>;
}

/**
 * Pushed on `IPC_CHANNELS.workerExited` when a worker settles. The renderer
 * removes the card for `workerId` on receipt.
 */
export interface WorkerExitedEvent {
  workerId: string;
  status: WorkerStatus;
}

/**
 * Renderer surface for the Claude Workers page. Hydrates the grid via
 * {@link WorkersApi.list}, drives per-card actions (cancel/retry), and
 * subscribes to the three lifecycle events. Backed by
 * `IPC_CHANNELS.workersList`/`workerCancel`/`workerRetry` (invoke) and
 * `IPC_CHANNELS.workerStarted`/`workerUpdated`/`workerExited` (push). The
 * handler/emitter implementations live in the main-process worker IPC module.
 */
export interface WorkersApi {
  /** Hydrate the grid with the current set of active worker cards. */
  list: () => Promise<WorkerCardData[]>;
  /** Request cancellation of a running/queued worker. */
  cancel: (workerId: string) => Promise<void>;
  /** Request a retry of a settled worker. */
  retry: (workerId: string) => Promise<void>;
  /** Subscribe to worker-started events. Returns an unsubscribe function. */
  onStarted: (cb: (event: WorkerStartedEvent) => void) => () => void;
  /** Subscribe to worker-updated events. Returns an unsubscribe function. */
  onUpdated: (cb: (event: WorkerUpdatedEvent) => void) => () => void;
  /** Subscribe to worker-exited events. Returns an unsubscribe function. */
  onExited: (cb: (event: WorkerExitedEvent) => void) => () => void;
}

/**
 * Payload pushed over `IPC_CHANNELS.deepLinkShareOpen` when the OS hands the
 * app a validated share deep link (`<scheme>://share/...`, CAN-2361). Only
 * this parsed shape crosses IPC — the raw URL never leaves the main process.
 * Aliased to the protocol contract so the shapes cannot drift.
 */
export type DeepLinkShareOpenEvent = DesktopShareDeepLink;

/**
 * Payload pushed over `IPC_CHANNELS.remoteControlDialogRequest` when an agent
 * asks this window to open (`true`) or close (`false`) its Remote Control
 * dialog (CAN-7298). One-way: main learns only that the request was sent.
 */
export interface RemoteControlDialogRequest {
  open: boolean;
}

/**
 * Request/response for `IPC_CHANNELS.deepLinkResolveShare`: the landing modal
 * resolving a deep-linked public share to its pinned snapshot (anonymous web
 * endpoint; works signed-out). Unavailable shares and malformed requests
 * collapse to `not-found`; missing credentials and account refusals retain
 * their recovery reasons. Transport failures become `cloud-unreachable`.
 */
export type DeepLinkResolveShareRequest = Pick<
  DeepLinkShareOpenEvent,
  | 'entity'
  | 'externalId'
  | 'audience'
  // Pipeline package pin (Phase 5): the landing forwards exactly what the
  // recipient reviewed on the web page so the resolve is rejected rather than
  // silently following a republished share.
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

/**
 * Renderer-reported legs of the CAN-2361 share-handoff funnel
 * (`IPC_CHANNELS.deepLinkReportHandoffEvent`, fire-and-forget). APP_OPENED is
 * reported by the main process at delivery time and is not part of this
 * union.
 */
export interface DeepLinkReportHandoffEventRequest {
  entity:
    | 'skill'
    | 'pipeline'
    | 'plugin'
    | 'agent'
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
  /** `null` clears the tracked base branch for the worktree (or repo). */
  baseBranch: string | null;
}

export interface LocalMemoryImportRequest {
  /** Current code workspace; omitted when no workspace is selected. */
  workspaceId?: string;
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
  /** Agent-armed removals only: whether the item was deleted or archived. */
  mode?: 'delete' | 'archive';
  workspaceId: string;
  workspaceName: string;
  targetId: string;
  targetName: string;
  surface: 'single-repo' | 'multi-repo' | 'cowork' | 'app-advisor';
  inactivityDays: number;
  status: 'success' | 'failure';
  error?: string;
  /** The typed failure behind `error`, redacted before crossing the bridge. */
  appError?: AppError;
  warnings?: string[];
}

/** Live managed delegation in one root chat (queued, starting or running). */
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

/** An isolated delegate in a worktree, and the starting revision its card
 * shows. */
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
  /** The run to read; the latest run when omitted. */
  runGeneration?: number;
  /** Return no items unless the run's revision is newer than this one. */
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

/**
 * A delegated run's child transcript from its parent chat's delegate log
 * (cards whose `transcriptStore` is `chat-log-v1`).
 */
export interface ManagedDelegationTranscriptRequest {
  projectId: string;
  worktreeId: string;
  chatId: string;
  delegationId: string;
  runGeneration: number;
  /** The chat is in a retained (archived) container. */
  archivedContainerId?: string;
  /** The chat is in standalone history. */
  standaloneHistory?: boolean;
}

export type ManagedDelegationTranscriptResult =
  | { ok: true; items: AgentDelegationTranscriptItem[] }
  | { ok: false; error: string };

/** User stop controls and live-delegate activity for root chats. */
export interface ManagedDelegationApi {
  message: (
    req: ManagedDelegationMessageRequest,
  ) => Promise<ManagedDelegationMessageResult>;
  tree: (
    req: ManagedDelegationTreeRequest,
  ) => Promise<ManagedDelegationTreeResult>;
  /** Reads a page of one retained run from the delegation's own record. */
  transcriptPage: (
    req: ManagedDelegationTranscriptPageRequest,
  ) => Promise<ManagedDelegationTranscriptPageResult>;
  roots: (
    req: ManagedDelegationRootsRequest,
  ) => Promise<ManagedDelegationRootsResult>;
  worktreeSummary: (
    req: ManagedDelegationWorktreeSummaryRequest,
  ) => Promise<ManagedDelegationWorktreeSummaryResult>;
  /** Settings catalog for Allowed models: configured models and their routes. */
  getModelPolicyCatalog: () => Promise<ManagedDelegationPolicyCatalogResult>;
  /** Local desktop observation only; does not initialize execution. */
  getLifetimeStatus: (
    req: ManagedDelegationLifetimeStatusRequest,
  ) => Promise<ManagedDelegationLifetimeStatus>;
  onLifetimeChanged: (
    cb: (event: ManagedDelegationLifetimeChangedEvent) => void,
  ) => () => void;
  /** User only: raises this worktree's lifetime delegate limit; never an agent action. */
  extendLifetimeLimit: (
    req: ManagedDelegationExtendLifetimeLimitRequest,
  ) => Promise<ManagedDelegationExtendLifetimeLimitResult>;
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
  /** Reads an isolated delegate's changes from its retained worktree. */
  changes: (
    req: ManagedDelegationChangesRequest,
  ) => Promise<ManagedDelegationChangesResult>;
  /** Reads a delegated run's child transcript from its chat's delegate log. */
  transcript: (
    req: ManagedDelegationTranscriptRequest,
  ) => Promise<ManagedDelegationTranscriptResult>;
}

/**
 * A shared artifact IPC answer (CAN-8018): the value, or the protocol error
 * kind and `core.sharedArtifact.*` code the renderer rebuilds into a
 * `SharedArtifactsClientError`. Never server text.
 *
 * A site folder refusal (CAN-8079) adds the local `detail` (a
 * `SHARED_ARTIFACT_SITE_REFUSAL_REASONS` constant) beside
 * `core.sharedArtifact.unsupportedContent`, and `page`, the site-relative
 * path of the page that failed when one did. Neither reaches the server; the
 * renderer validates both on receipt and drops what it doesn't recognize.
 */
export type SharedArtifactIpcResult<T> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      readonly kind: CanopyErrorKind;
      readonly code?: (typeof SHARED_ARTIFACT_ERROR_CODES)[keyof typeof SHARED_ARTIFACT_ERROR_CODES];
      readonly detail?: SharedArtifactSiteRefusalReason;
      readonly page?: string;
    };

/**
 * Shared artifacts over IPC (CAN-8018). Main owns the hosted calls, the
 * source reads, preparation, upload and the source index; the renderer sends
 * locators and idempotency keys, never bytes or host paths. Only the app's
 * main window may call it. There is no report or content read: desktop
 * mounts no viewer. Only a poster's bytes come back (CAN-8231).
 */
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
  /** The `<title>` of the page `source` shares, or null (CAN-8219). */
  pageTitle(
    source: SharedArtifactSource,
  ): Promise<SharedArtifactIpcResult<string | null>>;
  /**
   * The person finished an agent's share (CAN-8230): main posts its outcome
   * and link to the asking chat. Resolves whether a message was posted.
   */
  agentShareSettled(input: {
    readonly agentShareId: string;
  }): Promise<SharedArtifactIpcResult<boolean>>;
  /**
   * The source an artifact was last published from here (CAN-8227), or why
   * there is none (CAN-8323).
   */
  findSource(
    artifactId: string,
  ): Promise<SharedArtifactIpcResult<SharedArtifactSourceLookup>>;
  /**
   * The latest revision's poster for a gallery tile (CAN-8231), read by main
   * with the account's key under the content's authorization.
   */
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
  unshare(input: {
    readonly artifactId: string;
    readonly idempotencyKey: string;
  }): Promise<SharedArtifactIpcResult<{ readonly unshared: boolean }>>;
  takedown(input: {
    readonly artifactId: string;
    readonly action: SharedArtifactTakedownParams['action'];
    readonly idempotencyKey: string;
  }): Promise<SharedArtifactIpcResult<SharedArtifact>>;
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

/**
 * Needs you's Use here for one project (CAN-8460): adds the member's account
 * to that project's defaults unless one of their accounts of the server is
 * already selected, checked inside the write.
 */
export interface RecommendedConnectorsUseHereRequest {
  readonly accountKey: string;
  readonly projectId: string;
  readonly ref: { readonly serverId: string; readonly configId: string };
  /** The member's other accounts of the connector, dropped there (CAN-6229). */
  readonly replaceConfigIds: readonly string[];
  /** The organization project the recommendation was read for. */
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
      /**
       * `unchanged`: this exact account was already the one selected.
       * `excluded`: the project is no longer that organization project.
       * `unresolved`: an older account choice there couldn't be resolved, so
       * it was left alone.
       */
      readonly outcome:
        | 'added'
        | 'skipped'
        | 'unchanged'
        | 'excluded'
        | 'unresolved';
    }
  | RecommendedConnectorsIpcFailure;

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
  /**
   * True in a local-only build (docs/local-only-build.md). A static constant
   * evaluated once in preload, not an IPC call. Absent means a normal build;
   * the renderer reads it only through `lib/local-only-build.ts`.
   */
  readonly localOnlyBuild?: boolean;
  /**
   * True in a self-host build ("Self-host profile" in
   * docs/local-only-build.md). A static constant evaluated once in preload,
   * never true together with `localOnlyBuild`. Absent means another build,
   * including the Remote Control web shim; the renderer reads it only
   * through `lib/local-only-build.ts`.
   */
  readonly selfHostBuild?: boolean;
  /**
   * E2E builds only: true when the suite keeps guest mode off
   * (`CANOPY_E2E_GUEST_MODE=off`). Always false in production, where guest
   * mode follows the `cloudAccount` capability.
   */
  readonly e2eGuestModeOff?: boolean;
  reloadWindow: () => Promise<boolean>;
  restartApp: () => Promise<boolean>;
  /** Local window boot barrier; does not route through a paired computer. */
  waitForWorkspaceStartup: () => Promise<void>;
  /**
   * Shows the macOS dictionary for the selection in the focused window of
   * this renderer (its own page or a panel pull-out). Does nothing on other
   * platforms.
   */
  lookUpSelection: () => Promise<void>;
  notifyStartupUnlocked: () => Promise<void>;
  loadProjects: () => Promise<ProjectsLoadResult>;
  getDesktopSessionSnapshot: (
    args: DesktopSessionSnapshotArgs,
  ) => Promise<RemoteControlSessionShellState>;
  onDesktopSessionSnapshotStale: (cb: () => void) => () => void;
  /** Subscribe to validated share deep links. Returns an unsubscribe function. */
  onDeepLinkShareOpen: (
    cb: (event: DeepLinkShareOpenEvent) => void,
  ) => () => void;
  /** Subscribe to validated Remote Control navigation deep links. */
  onDeepLinkRemoteControlOpen: (cb: () => void) => () => void;
  /**
   * Subscribe to agent requests to open (`open: true`) or close this
   * window's Remote Control dialog. Payloads that are not exactly
   * `{ open: boolean }` are dropped.
   */
  onRemoteControlDialogRequest: (
    cb: (request: RemoteControlDialogRequest) => void,
  ) => () => void;
  /**
   * Subscribe to validated billing return links. The payload is a refresh
   * hint only: it never proves a payment and never selects a model.
   */
  onDeepLinkBillingUnlocked: (
    cb: (link: DesktopBillingDeepLink) => void,
  ) => () => void;
  /** Subscribe to main-window Settings destinations delivered by the host. */
  onDeepLinkSettingsOpen: (
    cb: (section: DesktopSettingsDeepLink['section'] | 'approvals') => void,
  ) => () => void;
  onDeepLinkOrgProjectOpen: (
    cb: (event: OrgProjectDeepLinkOpenEvent) => void,
  ) => () => void;
  /** Resolve a deep-linked public share to its pinned snapshot. */
  deepLinkResolveShare: (
    request: DeepLinkResolveShareRequest,
  ) => Promise<DeepLinkResolveShareResponse>;
  /** Fire-and-forget funnel reporting from the landing surface. */
  deepLinkReportHandoffEvent: (
    request: DeepLinkReportHandoffEventRequest,
  ) => Promise<void>;
  saveProjects: (
    items: SidebarItem[],
    options?: SidebarItemsSaveOptions,
  ) => Promise<SidebarItemsFile>;
  setTrackedBaseBranch: (request: SetTrackedBaseBranchRequest) => Promise<void>;
  /**
   * The live Electron zoom factor of this renderer's frame (1 = 100%). The
   * interface scale preference is applied as a uniform zoom by the main
   * process; the renderer reads the effective value here (synchronously,
   * via `webFrame`) to republish `--ui-zoom` and derive the one-device-pixel
   * `--border-hairline` whenever `devicePixelRatio` changes.
   */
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
  /**
   * Sets one messaging channel's listening value on this computer
   * (CAN-9039). Main merges it into the saved map inside the preferences
   * write queue, so a save from another window or a paired computer is
   * kept. Resolves with both listening keys as saved.
   */
  setMessagingChannelListening: (
    request: MessagingChannelListeningRequest,
  ) => Promise<MessagingChannelListeningPreferences>;
  /** Updates the master switch, category dismissals or corner display record (CAN-4343). */
  updateSuggestions: (update: SuggestionsUpdate) => Promise<SuggestionsState>;
  /**
   * Dismisses one onboarding tip or brings every tip back (CAN-4904), merged
   * inside the preferences write queue so a dismissal saved meanwhile from a
   * Portal session is kept. Resolves with the stored dismissals.
   */
  updateOnboardingTips: (
    update: OnboardingTipsUpdate,
  ) => Promise<OnboardingTipsState>;
  getClaudeMods: (args: ClaudeModsGetArgs) => Promise<ClaudeModsState>;
  updateClaudeMods: (
    update: ClaudeModsUpdate,
  ) => Promise<ClaudeModsUpdateResult>;
  /** A Claude Mod's toasts, status lines and log lines, as its chats get them. */
  onClaudeModSurfacePush: (
    cb: (event: ClaudeModSurfacePushEvent) => void,
  ) => () => void;
  /** What the person did on a chat's Mod surface, for its session to send. */
  sendClaudeModSurfaceCommand: (
    args: ClaudeModSurfaceCommandArgs,
  ) => Promise<void>;
  /**
   * Persists the one default permission mode new chats on every surface start
   * in (Settings, Permissions, 2026-11-23): `mode` becomes every surface's
   * default, whatever `surface` names. Merged inside the preferences write
   * queue. Settings must use this rather than `savePreferences` with a whole
   * `approvalDefaults` object: that path writes a snapshot taken at mount,
   * which, when `loadPreferences()` failed and the snapshot came from a
   * synthetic fallback, silently escalates the default (CAN-3055).
   */
  setApprovalDefaultPreference: (
    request: SetApprovalDefaultPreferenceRequest,
  ) => Promise<PreferencesData>;
  createPrimaryDataDir: () => Promise<ResolvedCanopyDataDir>;
  openMemoryDir: (workspaceId?: string) => Promise<void>;
  importClaudeMemory: (
    request: LocalMemoryImportRequest,
  ) => Promise<LocalMemoryImportResult>;
  onAutoArchiveCompleted: (
    cb: (event: AutoArchiveNotification) => void,
  ) => () => void;
  /**
   * Load the Environments-page configuration file (v2): the environment
   * tree, the global per-runtime assignments, and per-workspace overrides.
   * Surfaces whether the host OS has encryption available so the renderer
   * can warn users when saved values would not be encrypted at rest.
   */
  loadEnvironmentConfig: () => Promise<LoadEnvironmentConfigResponse>;
  /**
   * Persist the Environments-page configuration file (v2). Stored-secret
   * values keep the value they name. The backend normalizes and re-encrypts
   * variables before writing to disk, then returns the post-save view so the
   * renderer can refresh local state without re-loading from disk.
   */
  saveEnvironmentConfig: (
    data: EnvironmentConfigView,
  ) => Promise<SaveEnvironmentConfigResponse>;
  showOsNotification: (
    request: OsNotificationShowRequest,
  ) => Promise<OsNotificationShowResponse>;
  /**
   * Closes this window's banners shown with `closeOnTeardown`, by their ids,
   * so a paired computer's leave the OS notification center when its access
   * ends (CAN-8306). Takes at most OS_NOTIFICATION_CLOSE_MAX_IDS ids.
   */
  closeOsNotifications: (ids: readonly string[]) => Promise<void>;
  /**
   * Turns notifications on and posts a confirmation notification, which is
   * also what makes the OS show its permission prompt (CAN-2793). The result
   * distinguishes an OS refusal from a successful opt-in.
   */
  optInToOsNotifications: () => Promise<OsNotificationOptInResponse>;
  /** Opens the OS's own notification settings for this app. */
  openOsNotificationSettings: () => Promise<void>;
  onOsNotificationClicked: (
    cb: (event: OsNotificationClickEvent) => void,
  ) => () => void;
  /**
   * Navigation intent from an activation campaign notification click
   * (CAN-1967). Fires once per delivered click, possibly right after a cold
   * start, since campaigns routinely fire with no window open.
   */
  onActivationCampaignNavigate: (
    cb: (event: ActivationCampaignNavigateEvent) => void,
  ) => () => void;
  onOsNotificationClosed: (
    cb: (event: OsNotificationCloseEvent) => void,
  ) => () => void;
  /**
   * Subscribe to main-process preference mutations made outside the normal save
   * flow (e.g. applying org-enforced telemetry sync), so open Settings can
   * reload and re-render locked/forced values. Returns an unsubscribe function.
   */
  onPreferencesChanged: (cb: () => void) => () => void;
  /** Consume a tier-transition notice that fired before the renderer mounted. */
  enableDataSharingForFeature: (
    request: DataSharingOptInRequest,
  ) => Promise<DataSharingOptInResult>;
  dismissDataSharingOptInHint: (request: {
    feature: DataSharingOptInFeature;
  }) => Promise<DataSharingOptInDismissResult>;
  onDeepLinkPrivacyOptInOpen: (
    cb: (request: DataSharingOptInRequest) => void,
  ) => () => void;
  /**
   * Subscribe to the normalized preferences broadcast emitted on every normal
   * save. Secondary renderer windows use this to re-apply display settings
   * (theme, color mode, UI scale) in immediate lockstep with the main window.
   * Returns an unsubscribe function.
   */
  onPreferencesSynced: (
    cb: (preferences: PreferencesSaveResult) => void,
  ) => () => void;
  /**
   * Search-oriented index used by Cmd+P and `@` file mentions. Per-repo
   * grouping mirrors the file tree roots, but every entry includes an `isIgnored`
   * flag that the renderer should treat as styling metadata only — entries
   * must not be filtered out on the renderer side.
   */
  getFileIndex: (request: FileIndexRequest) => Promise<FileIndexResponse>;
  /**
   * Returns the top-level roots used by the lazy filesystem-backed explorer.
   * Combine with `getFileTreeDirectory` to expand a directory on demand.
   */
  getFileTreeRoots: (
    request: FileTreeRootsRequest,
  ) => Promise<FileTreeRootsResponse>;
  /**
   * Lists the immediate children of a directory under a repo root. Pass an
   * empty `relativeDir` to list the root itself. The backend applies index
   * exclusion rules and sets `isIndexExcluded` so the renderer can render
   * directories with mixed semantics consistently.
   */
  getFileTreeDirectory: (
    request: FileTreeDirectoryRequest,
  ) => Promise<FileTreeDirectoryResponse>;
  mutateFileTree: (
    request: FileTreeMutationRequest,
  ) => Promise<FileTreeMutationResponse>;
  /**
   * Native filesystem observation is opt-in so an unopened/hidden explorer has
   * no watcher, polling timer, or renderer invalidation work.
   */
  startFileTreeWatch: (request: FileTreeRootsRequest) => Promise<void>;
  stopFileTreeWatch: (request: FileTreeRootsRequest) => Promise<void>;
  onFileTreeChanged: (
    callback: (event: FileTreeChangeEvent) => void,
  ) => () => void;
  /**
   * Resolves a file reference (e.g. a markdown link href) to an absolute
   * path on disk. Returns null when the reference cannot be resolved within
   * the worktree (e.g. it points outside any repo root).
   */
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
  /** Advisory exact-path duplicate check; import remains authoritative. */
  checkAddWorkspaceFromFolder: (
    request: CheckAddWorkspaceFromFolderRequest,
  ) => Promise<AddWorkspaceFromFolderCheck>;
  addWorkspaceFromRemote: (
    request: AddWorkspaceFromRemoteRequest,
  ) => Promise<SidebarItem & ScriptActionsAddMetadata>;
  listCloneJobs: () => Promise<CloneJobSnapshot[]>;
  /** Returns false when the job already finished and cannot be backgrounded. */
  backgroundCloneJob: (jobId: string) => Promise<boolean>;
  /** Stops the clone and removes its partial checkout; resolves after cleanup. */
  cancelCloneJob: (jobId: string) => Promise<void>;
  /** Forgets a finished or failed background clone. */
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
  readCanopyJson: (
    request: CanopyJsonReadRequest,
  ) => Promise<CanopyJsonReadResponse>;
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
  /**
   * Resolve a cowork workspace's working directory (attached external folder,
   * or the managed home dir when none is attached). Used by the Home
   * surface's `task_ready` pipeline launcher to run pipelines immediately
   * against the cowork root (`directory` execution scope) without provisioning
   * a worktree.
   */
  homeGetCoworkRoot: (request: HomeGetCoworkRootRequest) => Promise<string>;
  /**
   * Target-aware file index for the Home composer's `@` mention typeahead
   * (Task F3). `worktree` targets delegate to the same `getFileIndex` walker
   * used elsewhere; `cowork` targets index the cowork root directly;
   * `baseline` targets (new-worktree / other-branch) index the workspace's
   * repo shadow checkout — see `resolveHomeDiscoveryCwd`'s doc comment for
   * the shared target-resolution rationale.
   */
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
    request: CreateNewWorkspaceRequest,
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
  /**
   * Combine an existing worktree with another workspace's repo set into an
   * adhoc multi-repo destination workspace. Returns the full migration
   * payload the renderer needs to remap chat tabs, file tabs, and selected
   * repos. See {@link AdhocMultiRepoCombineResponse} for the contract.
   */
  combineWorktreeWithWorkspace: (
    request: AdhocMultiRepoCombineRequest,
  ) => Promise<AdhocMultiRepoCombineResponse>;
  listAdhocMultiRepoJoinOptions: (
    request: AdhocMultiRepoJoinOptionsRequest,
  ) => Promise<AdhocMultiRepoJoinOptionsResponse>;
  /**
   * Joins an existing worktree from another workspace into a combined adhoc
   * worktree (or, in update mode, absorbs it into the source workspace). The
   * response extends the workspace-combine payload with `joinedWorktree`,
   * the consumed worktree's migration payload.
   */
  combineWorktreeWithExistingWorktree: (
    request: AdhocExistingWorktreeCombineRequest,
  ) => Promise<AdhocExistingWorktreeCombineResponse>;
  /**
   * Lists joinable existing worktrees grouped by workspace, with per-repo
   * overlap dirtiness so the renderer can disable conflicting candidates.
   */
  listExistingWorktreeJoinOptions: (
    request: ExistingWorktreeJoinOptionsRequest,
  ) => Promise<ExistingWorktreeJoinOptionsResponse>;
  /**
   * Promote a temporary multi-repo workspace into a permanent one. The
   * resolved sidebar item reflects the renamed, non-temporary workspace.
   */
  promoteTemporaryWorkspace: (
    request: PromoteTemporaryWorkspaceRequest,
  ) => Promise<MultiRepoSidebarItem>;
  /**
   * Preview the per-repo destinations and removal modes for splitting a
   * temporary multi-repo workspace worktree back into single-repo worktrees.
   */
  previewSplitTemporaryWorkspace: (
    request: SplitTemporaryWorkspacePreviewRequest,
  ) => Promise<SplitTemporaryWorkspacePreviewResponse>;
  /**
   * Create a short-lived, single-use destructive approval from an explicit
   * split-dialog confirmation. The token is scoped to the current preview.
   */
  approveSplitTemporaryWorkspaceDestructiveAction: (
    request: SplitTemporaryWorkspaceDestructiveApprovalRequest,
  ) => Promise<SplitTemporaryWorkspaceDestructiveApprovalResponse>;
  /**
   * Split a temporary multi-repo workspace worktree: kept repos move to new
   * worktrees in their single-repo workspaces; removed repos are archived or
   * hard-deleted per {@link SplitTemporaryWorkspaceRemovalMode}.
   */
  splitTemporaryWorkspace: (
    request: SplitTemporaryWorkspaceRequest,
  ) => Promise<SplitTemporaryWorkspaceResponse>;
  /**
   * Subscribe to background split completion events. See
   * {@link SplitTemporaryWorkspaceCompleteEvent}.
   */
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
  /** CAN-5335: unreadable destructive lifecycle journal entries. */
  inspectLifecycleJournal: () => Promise<LifecycleJournalInspection>;
  /** CAN-5335: user-only move of one confirmed entry to quarantine. */
  quarantineLifecycleJournalEntry: (
    request: LifecycleJournalQuarantineRequest,
  ) => Promise<LifecycleJournalQuarantineResult>;
  onWorkspaceReferenceRepoStatus: (
    cb: (event: WorkspaceReferenceRepoStatusEvent) => void,
  ) => () => void;
  onWorkspaceSourceChangesApplied: (
    cb: (event: WorkspaceSourceChangesAppliedEvent) => void,
  ) => () => void;
  onProjectSourceChangesApplied: (
    cb: (event: ProjectSourceChangesAppliedEvent) => void,
  ) => () => void;
  resolveWorkspaceReferenceRepoWarning: (
    request: WorkspaceResolveReferenceRepoWarningRequest,
  ) => Promise<void>;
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
  /** CAN-6933: each listed worktree's own scripts and hooks, on demand. */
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
  /** Cancel a worktree's automatic setup ahead of its removal. */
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
  // Code Graph Controls (Experiments) — each summary/build invoke resolves to
  // its typed success payload or a CodeGraphIpcError; reorder resolves to the
  // authoritative snapshot or a conflict/invalid-request error. Never accept
  // renderer-supplied filesystem paths, runner keys, priorities, ownership, or
  // statuses — the request types are the entire accepted surface.
  codeGraphGetWorktreeSummary: (
    request: CodeGraphWorktreeSummaryRequest,
  ) => Promise<CodeGraphUiSummaryResponse>;
  codeGraphBuildWorktree: (
    request: CodeGraphWorktreeSummaryRequest,
  ) => Promise<CodeGraphUiSummaryResponse>;
  /** E2E performance harness only; production builds reject this channel. */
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
  /**
   * Inspect `canopy.json.plugins` recommendations for a workspace and report
   * which entries are already installed/selected, which can be installed,
   * and which the user has previously opted out of via
   * `recommendedPluginOptOutKeys`.
   */
  inspectRecommendedPlugins: (
    request: InspectRecommendedPluginsRequest,
  ) => Promise<InspectRecommendedPluginsResponse>;
  /**
   * Apply the user's response to the recommendation prompt: install + select
   * `selectedKeys`, opt out of `optOutKeys`, and clear opt-outs for
   * `clearOptOutKeys`. Returns the updated default plugin selections plus
   * the canonical opt-out list so the renderer can refresh state without a
   * second round-trip.
   */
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
    /** A person explicitly retried. Share work in flight, skip completed probe results. */
    recheck?: boolean;
    /** Receive a late authentication rejection for this specific Connect action. */
    antigravityConnectId?: string;
  }) => Promise<ModelRegistrySnapshot>;
  onModelRegistryUpdated: (
    cb: (snapshot: ModelRegistrySnapshot) => void,
  ) => () => void;
  /**
   * Fetch the AI Gateway model catalog now, resetting the retry backoff.
   * Resolves when that attempt finishes; the outcome arrives through the
   * next model registry update (`aiGatewayCatalogStatus`).
   */
  retryAiGatewayModelCatalog: () => Promise<void>;
  /**
   * Request the latest resource-monitor snapshot. Resolves with the most
   * recent successful sample; the backend may return a snapshot whose
   * `error` field is populated when sampling failed but a partial value is
   * still meaningful.
   */
  getResourceMonitorSnapshot: () => Promise<ResourceMonitorSnapshot>;
  /**
   * Subscribe to live resource-monitor snapshots emitted on
   * `IPC_CHANNELS.resourceMonitorSnapshot`. Returns a cleanup function that
   * removes the listener.
   */
  onResourceMonitorSnapshot: (
    listener: (snapshot: ResourceMonitorSnapshot) => void,
  ) => () => void;
  memoryDiagnostics: {
    getStatus: () => Promise<MemoryDiagnosticsStatus>;
    createReport: () => Promise<CreateMemoryReportResult>;
    revealReport: (reportId: string) => Promise<boolean>;
  };
  slowActions: SlowActionApi;
  getWakeLockState: () => Promise<WakeLockState>;
  onWakeLockStateChanged: (
    listener: (state: WakeLockState) => void,
  ) => () => void;
  getOllamaState: () => Promise<OllamaState>;
  refreshOllamaModels: () => Promise<OllamaState>;
  pullOllamaModel: (req: { model: string }) => Promise<void>;
  deleteOllamaModel: (req: { model: string }) => Promise<OllamaDeleteResult>;
  /**
   * Persist a new Ollama connection configuration (mode + port) and resolve
   * with the authoritative post-operation {@link OllamaState}. Replaces the
   * legacy `setOllamaPort` single-port request.
   */
  setOllamaConfiguration: (
    update: OllamaConfigurationUpdate,
  ) => Promise<OllamaState>;
  /**
   * Read-only probe of `127.0.0.1:<port>` (defaults to the configured port).
   * Resolves with a {@link OllamaConnectionTestResult}; never mutates state.
   */
  testOllamaConnection: (
    port?: number,
    options?: OllamaConnectionTestOptions,
  ) => Promise<OllamaConnectionTestResult>;
  /** Force a fresh installation-detection pass and return the new state. */
  redetectOllamaInstallation: () => Promise<OllamaState>;
  /** Prompt the user to browse for an Ollama executable and validate it. */
  browseOllamaInstallation: () => Promise<OllamaState>;
  /** Run the automated Ollama install and resolve once detection completes. */
  installOllama: () => Promise<OllamaState>;
  onOllamaStatus: (cb: (state: OllamaState) => void) => () => void;
  onOllamaPullProgress: (
    cb: (progress: OllamaPullProgress) => void,
  ) => () => void;
  /**
   * Subscribe to transient Ollama install-progress events. Returns an
   * unsubscribe function that detaches the listener.
   */
  onOllamaInstallProgress: (
    cb: (progress: OllamaInstallProgress) => void,
  ) => () => void;
  /** Fetch the current Git executable detection/validation status. */
  getGitExecutableStatus: () => Promise<GitExecutableStatus>;
  /** Force a fresh Git executable detection pass and return the new status. */
  redetectGitExecutable: () => Promise<GitExecutableStatus>;
  /** Prompt the user to browse for a `git` executable and validate it. */
  browseGitExecutable: () => Promise<GitExecutableStatus>;
  /** Kick off a winget-driven Git install and resolve with the final status. */
  installGitWithWinget: () => Promise<GitExecutableStatus>;
  /** Ask macOS to open the Command Line Tools installer; completion is not installation proof. */
  installGitWithXcode: () => Promise<void>;
  /**
   * Subscribe to winget Git-install progress events. Returns an unsubscribe
   * function that detaches the listener.
   */
  onGitInstallProgress: (
    callback: (event: GitExecutableInstallProgress) => void,
  ) => () => void;
  getGitHubCliStatus: () => Promise<GitHubCliStatus>;
  /** Stars the product's source repository with the GitHub CLI's account. */
  starSourceRepository: () => Promise<StarSourceRepositoryResult>;
  getClaudeAuthStatus: (options?: {
    forceRefresh?: boolean;
  }) => Promise<AgentProviderAuthStatus>;
  getCodexAuthStatus: (options?: {
    forceRefresh?: boolean;
  }) => Promise<AgentProviderAuthStatus>;
  /** What a connected provider carries over from the user's own setup. */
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
  loadLinearToken: () => Promise<string | CredentialReadFailure>;
  saveLinearToken: (token: string) => Promise<CredentialSaveResult>;
  validateLinearToken: (token: string) => Promise<LinearStatus>;
  loadModelGatewayCredential: (
    organizationId: string,
    expectedBaseUrl?: string,
  ) => Promise<ModelGatewayCredentialState>;
  saveModelGatewayCredential: (
    input: ModelGatewayCredentialInput,
  ) => Promise<ModelGatewayCredentialValidation>;
  validateModelGatewayCredential: (
    input: ModelGatewayCredentialInput,
  ) => Promise<ModelGatewayCredentialValidation>;
  onModelGatewayCredentialChanged?: (
    cb: (organizationId: string) => void,
  ) => () => void;
  /** The device AI gateway, used while the account names no Personal org. */
  localModelGateway: {
    read: () => Promise<LocalModelGatewayState>;
    update: (
      input: PersonalAiGatewayUpdate,
    ) => Promise<LocalModelGatewayResult<PersonalAiGatewayConfig>>;
    connect: (
      input: LocalModelGatewayConnectInput,
    ) => Promise<LocalModelGatewayResult<AiGatewayConnectionResult>>;
    onChanged: (cb: () => void) => () => void;
    /** The account and this device name different gateways; fires once per revision. */
    onMigrationConflict: (cb: () => void) => () => void;
    /** The pending sign-in choice between the two, or null when none. */
    readMigrationChoice: () => Promise<
      LocalModelGatewayResult<LocalModelGatewayMigrationChoice | null>
    >;
    chooseMigration: (
      decision: LocalModelGatewayMigrationDecision,
      accountRevision: string,
    ) => Promise<LocalModelGatewayResult<null>>;
  };
  /** Personal AI gateways this computer opts out of (CAN-7644). */
  modelGatewayDeviceUse: {
    /** Personal organization ids whose account gateway this computer skips. */
    read: () => Promise<string[]>;
    set: (input: { organizationId: string; used: boolean }) => Promise<void>;
    onChanged: (cb: () => void) => () => void;
  };
  searchLinearIssues: (query: string) => Promise<LinearTicketSearchResult[]>;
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
  /**
   * Prepares a feedback bundle as a zip in the user's Downloads directory and
   * returns metadata describing the produced file. Rejects on any failure
   * (validation, filesystem, or zip write).
   */
  prepareFeedback: (
    request: FeedbackPrepareRequest,
  ) => Promise<FeedbackPrepareResponse>;
  /**
   * Submits a first-class feedback report: builds the diagnostics bundle (when
   * requested), files a Linear issue via the Canopy Cloud backend, uploads and
   * attaches the diagnostics zip, and resolves with the created issue's
   * identifier and URL. Rejects on any failure that prevents the issue from
   * being created.
   */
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
    /** The host accepts `source` on feedback report errors (CAN-6895). */
    errorSource?: boolean;
  }>;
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
  /** Replaces a memory file's body (and title); keeps front matter. */
  updateLocalMemoryFile: (
    request: LocalMemoryUpdateFileRequest,
  ) => Promise<LocalMemoryDocument>;
  /** Deletes a whole topic or inbox note at the revision the caller read. */
  deleteLocalMemoryFile: (
    request: LocalMemoryDeleteFileRequest,
  ) => Promise<void>;
  onLocalMemoryChanged: (
    callback: (scope: LocalMemoryScopeRequest) => void,
  ) => () => void;
  /**
   * Keeps a main-process filesystem watcher alive for the scope while the
   * explorer is mounted; changes arrive through {@link onLocalMemoryChanged}.
   */
  watchLocalMemory: (request: LocalMemoryScopeRequest) => Promise<void>;
  unwatchLocalMemory: (request: LocalMemoryScopeRequest) => Promise<void>;
  getLocalMemoryConsolidationStatus: (
    request: LocalMemoryScopeRequest,
  ) => Promise<LocalMemoryConsolidationStatus>;
  /** Runs consolidation for the scope now and resolves with the new status. */
  consolidateLocalMemory: (
    request: LocalMemoryScopeRequest,
  ) => Promise<LocalMemoryConsolidationStatus>;
  /**
   * Snapshots the scope, returns every archived note and import to the
   * pending queue, clears the consolidated index and topics, and
   * consolidates until nothing is pending.
   */
  rebuildLocalMemory: (
    request: LocalMemoryScopeRequest,
  ) => Promise<LocalMemoryRebuildResponse>;
  /** Snapshots of the scope's index and topics, newest first. */
  listLocalMemorySnapshots: (
    request: LocalMemoryScopeRequest,
  ) => Promise<LocalMemorySnapshotSummary[]>;
  /** Replaces the scope's index and topics with a snapshot. */
  restoreLocalMemorySnapshot: (
    request: LocalMemorySnapshotRestoreRequest,
  ) => Promise<LocalMemorySnapshotRestoreResponse>;
  /** Memory sync's state for the Memory settings and panel. */
  getMemorySyncState: () => Promise<MemorySyncState>;
  onMemorySyncChanged: (
    callback: (state: MemorySyncState) => void,
  ) => () => void;
  updateMemorySyncSettings: (
    patch: MemorySyncSettingsPatch,
  ) => Promise<MemorySyncControlResult>;
  /**
   * The first-enable review; changes nothing (design §17). `workspaceId`
   * reviews the cloud project that workspace is bound to instead of the
   * memories saved for every project (design §22).
   */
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
  resolveMemorySyncConflict: (request: {
    path: string;
    action: MemorySyncConflictAction;
  }) => Promise<MemorySyncControlResult>;
  listMemorySyncHistory: (request: {
    before: number | null;
  }) => Promise<MemorySyncHistoryResult>;
  restoreMemorySyncRevision: (request: {
    revision: number;
  }) => Promise<MemorySyncControlResult>;
  /** "Delete from the cloud": every cloud scope, and sync off. */
  deleteMemorySyncFromCloud: (request: {
    confirmed: true;
  }) => Promise<MemorySyncControlResult>;
  /**
   * "Keep memories on this computer" for the cloud project a workspace is
   * bound to: the account's choice, which every computer honors (design
   * §22). Refused as `not_bound`, `private_memory`, `not_syncing`,
   * `sync_disabled`, `off` or `failed`.
   */
  setMemorySyncProjectMemory: (request: {
    workspaceId: string;
    keepOnThisComputer: boolean;
  }) => Promise<MemorySyncControlResult>;
  /**
   * Submits like/dislike/comment feedback on one injected organization-memory
   * fact to Canopy Cloud. Resolves `{ recorded: false }` (never rejects) when
   * the account lacks the memory capability or the server declines the write.
   */
  submitOrgMemoryFeedback: (
    request: OrgMemoryFeedbackRequest,
  ) => Promise<OrgMemoryFeedbackResponse>;
  /** Retrieves feedback already submitted for one injected fact occurrence. */
  getOrgMemoryFeedback: (
    request: OrgMemoryFeedbackQuery,
  ) => Promise<OrgMemoryFeedbackQueryResponse>;
  /**
   * Records a thumbs up/down on one completed assistant turn. Resolves
   * `{ recorded: false, queued: true }` (never rejects) when the rating could
   * not reach Canopy Cloud and was queued in the local outbox instead.
   */
  rateTurnFeedback: (
    request: TurnFeedbackRateRequestIpc,
  ) => Promise<TurnFeedbackRateResponse>;
  /**
   * Amends an existing turn rating with the thumbs-down reason and optional
   * comment. Never rejects; skipping the dialog simply never calls this.
   */
  submitTurnFeedbackDetail: (
    request: TurnFeedbackDetailRequestIpc,
  ) => Promise<TurnFeedbackDetailResponse>;
  /**
   * Retracts a rating the user cleared by clicking the selected thumb again:
   * drops the queued outbox entry and, when the rating already reached the
   * server, deletes that row so rehydration cannot resurrect it. Never rejects.
   */
  clearTurnFeedback: (
    request: TurnFeedbackClearRequest,
  ) => Promise<TurnFeedbackClearResponse>;
  /**
   * Lists turn ratings for one chat, merging server rows with still-pending
   * outbox entries. Resolves with an empty list rather than rejecting.
   */
  listTurnFeedback: (
    request: TurnFeedbackListRequest,
  ) => Promise<TurnFeedbackListResponseIpc>;
  /**
   * Read the persisted Canopy Cloud account state from secure storage.
   *
   * Does NOT contact Canopy Cloud — the result is derived entirely from the
   * persisted entry (or an empty state when nothing is saved).
   */
  loadCanopyCloudAccount: () => Promise<CanopyCloudAccountPublicState>;
  /**
   * Follows account changes made in the main process, such as an App Advisor
   * key save or the shared browser sign-in (CAN-8160). Returns an unsubscribe.
   */
  onCanopyCloudAccountChanged: (callback: () => void) => () => void;
  /**
   * Resolve the Canopy Cloud / web base URL this build talks to (the endpoint
   * data syncs to): a localhost origin for local dev, the staging origin for
   * internal/staging builds, and the production web origin for releases. Used
   * to build first-run legal links (`/legal/terms`, `/legal/privacy`) that
   * point at the same environment. Returns `null` when the base URL is not
   * configured (e.g. an unconfigured local build) so callers can fall back to
   * plain text. Never throws.
   */
  getCanopyCloudBaseUrl: () => Promise<string | null>;
  /**
   * Open an apps/web page in the user's browser already signed in, by exchanging
   * the desktop cloud credential for a short-lived one-time code the browser
   * redeems for a real web session before redirecting to `path`. The raw token
   * never leaves the main process — the renderer passes only a same-origin
   * destination path (must start with `/`, may carry its own query string, e.g.
   * `/account/billing?plan=pro`). When there is no cloud token or the mint
   * fails, the main process falls back to opening the page unauthenticated so
   * the CTA still works.
   * Rejects only if the main handler is unavailable; callers should treat a
   * rejection as "open the plain URL instead". Never exposes the token.
   *
   * Resolves to whether a browser page was actually opened. Do NOT infer
   * success from "did not reject": the main process degrades every realistic
   * failure (no token, offline, mint rejected, unconfigured base
   * URL, a throwing external open) into a fallback that swallows its own
   * error, so a caller that shows a "finish this in your browser" state must
   * branch on this boolean or it will strand the user on a page that was
   * never opened.
   */
  openAuthenticatedCloudPage: {
    (path: string): Promise<boolean>;
    /** Main-bound authenticated opening; typed failure, no fallback or retry. */
    (
      request: AuthenticatedCloudPageRequest,
    ): Promise<AuthenticatedCloudPageResult>;
  };
  /**
   * Load the connected account's UD AI Credits subscription + balance from the
   * cloud (`/api/v1/ai-credits/subscription` + `/api/v1/ai-credits/balance`).
   * Returns a disconnected state when no cloud account is connected; never
   * throws for a
   * missing UD account (sets `noUdAccount`) or transient failure (sets
   * `error`). (CAN-771)
   */
  loadCanopyCloudAiCredits: (
    scope?: AiCreditsScopeRequest,
  ) => Promise<CanopyCloudAiCreditsState>;
  /**
   * Probe whether the connected cloud account holds the `data_sync_control`
   * capability via `GET /api/v1/entitlements` (CAN-1037 / T21). The
   * capability no longer gates sharing on the desktop; the result is a plain
   * projection (the subscription pill reads it). Never throws: a transient failure resolves
   * with `resolved: false` so the caller keeps last-known-good; an unlinked
   * account (404) resolves with `resolved: true, canDisableSharing: false`.
   */
  loadCanopyCloudEntitlements: (
    scope?: AiCreditsScopeRequest,
  ) => Promise<CanopyCloudEntitlementsState>;
  /** Watch this authorized owner's access invalidations; refetch before acting. */
  watchCanopyCloudModelLibrary?: (
    scope: AiCreditsScopeRequest | undefined,
    onChanged: (credentialsChanged?: boolean) => void,
  ) => () => void;
  /** Read published notes for a stable version through the connected account. */
  loadCloudReleaseNotes: (
    version: string,
  ) => Promise<readonly ReleaseNotesEntry[] | null>;
  /**
   * Read the connected cloud account's work-digest cadences from
   * `GET /api/v1/{brandNamespace}/account/digest-preferences`. Never throws:
   * no account or a 404 (digests flag off) resolves with `available: false`,
   * and a transient failure resolves with `resolved: false`.
   */
  loadCloudDigestPreferences: () => Promise<CloudDigestPreferencesState>;
  /**
   * Write the connected cloud account's work-digest preferences. All three
   * cadence booleans are required, so callers send the complete object and use
   * the returned (server-projected) preferences as the new state.
   *
   * The anchor fields are OPTIONAL on the wire even though this API sends them:
   * the route preserves a stored anchor the client omits rather than resetting
   * it to the default, which is what keeps an already-shipped desktop build
   * that PATCHes only the three booleans from clobbering an anchor the user
   * chose on the web.
   */
  saveCloudDigestPreferences: (
    preferences: CloudDigestPreferences,
  ) => Promise<CloudDigestPreferencesState>;
  /**
   * Read the connected account's "Updates to things I've installed" email
   * preference from `GET /api/v1/account/notification-preferences`. Rejects
   * when there is no real value (no or guest account, offline, malformed
   * response), so callers show a locked state instead of a default.
   */
  loadInstallUpdateEmailPreference: () => Promise<InstallUpdateEmailPreference>;
  /**
   * Write the preference with a partial PATCH and resolve with the value the
   * server returned. Rejects on any failure or an invalid payload.
   */
  saveInstallUpdateEmailPreference: (
    preference: InstallUpdateEmailPreference,
  ) => Promise<InstallUpdateEmailPreference>;
  /**
   * Read the connected account's "Artifacts shared with me" email preference
   * from `GET /api/v1/account/notification-preferences/artifact-share-emails`.
   * Resolves `{ available: false }` when the setting does not exist for the
   * account (no or guest account, local-only build, shared artifacts off, an
   * older server). Rejects on any other failure (offline, malformed
   * response), so callers show a locked state instead of a default.
   */
  loadArtifactShareEmailPreference: () => Promise<ArtifactShareEmailPreferenceState>;
  /**
   * Write the preference and resolve with the value the server returned.
   * Rejects on any failure, an unavailable setting included, or an invalid
   * payload.
   */
  saveArtifactShareEmailPreference: (
    preference: ArtifactShareEmailPreference,
  ) => Promise<ArtifactShareEmailPreference>;
  /**
   * Probe whether the connected account has activated the mobile app. Never
   * throws; transient failures resolve with `resolved: false`.
   */
  loadCanopyCloudMobileActivation: (
    options?: MobileActivationLoadOptions,
  ) => Promise<MobileActivationState>;
  /**
   * Load the consolidated native-billing availability signal for the
   * usage-exhausted CTA + model picker (CAN-1235): the source-agnostic personal
   * balance eligibility (native OR already-linked UD) plus per-org spendable
   * headroom, and the native pricing URL. Never throws — a disconnected account
   * or transient failure resolves to an all-false, uncovered payload.
   */
  loadNativeAiCreditsAvailability: (
    scope?: AiCreditsScopeRequest,
  ) => Promise<NativeAiCreditsAvailability>;
  /**
   * Re-probe the signed-in account against Canopy Cloud to refresh
   * `organizations` + `enforcedSettings`, persist the snapshot, apply any
   * org-enforced settings, then resolve with the refreshed public state.
   *
   * Unlike {@link loadCanopyCloudAccount} this DOES contact Canopy Cloud. It is
   * meant to be fired when a settings surface that shows enforcement opens, so
   * the user sees up-to-date locks without waiting for the periodic re-probe.
   * No-ops (returns the cached state) when signed out or offline.
   */
  refreshCanopyCloudEnforcedSettings: () => Promise<CanopyCloudAccountPublicState>;
  /** Local session invalidation; reread account state on assertion and removal. */
  onCanopyCloudSessionStatus: (cb: () => void) => () => void;
  /**
   * Read the persisted Canopy Cloud API key for the Accounts settings input.
   *
   * Does NOT contact Canopy Cloud. Returns an empty string when no key is saved
   * or secure storage is unavailable.
   */
  loadCanopyCloudApiKey: () => Promise<string>;
  /**
   * Re-check the OS credential store for a secure storage notice, so the
   * following reload sees its current state. `retry` is the person's Try
   * again; `shown` runs when a notice appears and is throttled in main.
   * Linux only; resolves `{ changed: false }` on macOS and Windows.
   */
  recheckSecureStorage: (
    request: SecureStorageRecheckRequest,
  ) => Promise<SecureStorageRecheckResult>;
  /**
   * Validate `apiKey` against the configured Canopy Cloud base URL and, on
   * success, persist the entry to secure storage. The handler:
   *
   * - Runs the same probe as {@link validateCanopyCloudApiKey} internally.
   * - Only writes to secure storage when the probe returns
   *   `authenticated === true`, `account` is non-null, and
   *   `missingCapabilities` is empty.
   * - On failure, leaves the previous saved entry (if any) untouched and
   *   returns the unchanged `CanopyCloudAccountPublicState` alongside the
   *   probe result so the renderer can render `status.error` /
   *   `status.missingCapabilities` without losing the prior credential.
   */
  saveCanopyCloudApiKey: (request: { apiKey: string }) => Promise<{
    status: CanopyServerStatus;
    account: CanopyCloudAccountPublicState;
  }>;
  /**
   * Delete the persisted Canopy Cloud entry and return the resulting
   * `CanopyCloudAccountPublicState` (`hasApiKey: false`, `capabilities: []`,
   * `account: undefined`).
   */
  clearCanopyCloudApiKey: () => Promise<CanopyCloudAccountPublicState>;
  /**
   * Start the browser-based OAuth authorization-code sign-in for Canopy Cloud.
   *
   * Opens the hosted `/desktop-auth` page in the system browser, runs the PKCE
   * loopback handshake, exchanges the authorization code for a desktop API key,
   * persists it, and resolves with the resulting probe `status` (with
   * `status.authenticated === true` on success) alongside the renderer-safe
   * `account` state. The raw token never crosses this boundary.
   */
  startCanopyCloudOAuthLogin: () => Promise<{
    status: CanopyServerStatus;
    account: CanopyCloudAccountPublicState;
    /**
     * Present only when the sign-in upgraded a guest session (CAN-934): `true`
     * when the guest's data was merged onto the real account, `false` when the
     * merge failed (sign-in still succeeded — fail open). Absent otherwise, so
     * the renderer can show a non-blocking "previous guest data not merged"
     * notice only when it is explicitly `false`.
     */
    guestDataMerged?: boolean;
  }>;
  /**
   * Record first-run guest consent and mint (or idempotently reuse) a
   * device-scoped guest session (CAN-934). The saved guest credential satisfies
   * the Cloud sign-in gate. When the mint cannot complete because the device is
   * offline, consent is still recorded and the returned state stays
   * unconnected (`hasApiKey === false`) so a later call can retry the mint.
   * Passing no `consent` retries a mint using previously-recorded consent.
   */
  startCanopyGuestSession: (
    consent?: CanopyGuestConsent,
  ) => Promise<CanopyCloudAccountPublicState>;
  /**
   * Cancel an in-progress OAuth sign-in started by
   * {@link startCanopyCloudOAuthLogin}, tearing down the loopback callback
   * server and any pending exchange. A no-op when no login is in progress.
   */
  cancelCanopyCloudOAuthLogin: () => Promise<void>;
  /**
   * Disconnect the saved Canopy Cloud account and return the resulting
   * `CanopyCloudAccountPublicState`. OAuth-created desktop keys are revoked
   * best-effort against the cloud; manual keys are only removed locally. This
   * supersedes {@link clearCanopyCloudApiKey}, which remains as an alias for
   * older callers.
   */
  disconnectCanopyCloudAccount: () => Promise<CanopyCloudAccountPublicState>;
  /** Backup and remove an authoritative cloud credential only while unreadable. */
  resetUnreadableCanopyCloudAccount: () => Promise<ResetUnreadableCanopyCloudAccountResult>;
  /**
   * Probe Canopy Cloud with a candidate (`request.apiKey`) or the saved entry
   * (when `request.apiKey` is empty/omitted) and report authentication,
   * advertised capabilities, missing required capabilities, and the resolved
   * account.
   *
   * This method is read-only: it MUST NEVER write to the secure store,
   * regardless of outcome. The renderer uses it for the Accounts tab's
   * "Validating…" preview and for re-checking an already saved key without
   * re-entering it.
   */
  validateCanopyCloudApiKey: (request: {
    apiKey?: string;
  }) => Promise<CanopyServerStatus>;
  cli: CliApi;
  detectApps: () => Promise<DetectedApp[]>;
  refreshDetectedApps: () => Promise<DetectedApp[]>;
  openInApp: (request: OpenInAppRequest) => Promise<void>;
  /**
   * The file's path on this computer, or `''` when it has none (a file built
   * in the browser, or any file in a window that shows another computer).
   */
  getPathForFile: (file: File) => string;
  /**
   * Paths the backend can open for dropped files. In a window that shows
   * another computer, the files are uploaded there first.
   */
  getPathsForFiles: (files: ReadonlyArray<File>) => Promise<string[]>;
  getWorktreePath: (request: GetWorktreePathRequest) => Promise<string>;
  listWorktreeRepoEntries: (
    request: ListWorktreeRepoEntriesRequest,
  ) => Promise<WorktreeRepoEntryData[]>;
  showInFinder: (request: ShowInFinderRequest) => Promise<void>;
  /**
   * Open a local file with the OS default handler (the user's default browser
   * for HTML, the default image viewer for images, etc.). Used by file tabs
   * that offer an "Open in browser" / "Open externally" affordance.
   */
  openExternalFile: (request: OpenExternalFileRequest) => Promise<void>;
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
  /** Optional so renderer tests and older preload stubs that omit them still typecheck. */
  cursorApprovalCheck?: CursorApprovalCheckApi;
  cursorConnection?: CursorConnectionApi;
  copilotConnection?: CopilotConnectionApi;
  opencodeConnection?: OpenCodeConnectionApi;
  antigravityRuntime?: AntigravityRuntimeApi;
  accountProxy?: AccountProxyApi;
  chatProject: ChatProjectApi;
  standaloneChat: StandaloneChatApi;
  /** Archived worktree/work-entry reads and mutations. */
  archivedContainers: ArchivedContainersApi;
  /**
   * Renderer surface for the Cmd+K unified fuzzy chat search. Mirrors the IPC
   * channels declared under `IPC_CHANNELS.chatSearch*` — see
   * {@link ChatSearchApi}.
   */
  chatSearch: ChatSearchApi;
  github: GitHubApi;
  update: UpdateApi;
  telemetrySync: TelemetrySyncApi;
  observability: ObservabilityApi;
  voice: VoiceApi;
  /** Desktop voice mode (development builds; older preloads lack it). */
  voiceCall?: VoiceCallApi;
  globalFocusShortcut: GlobalFocusShortcutApi;
  /** Unsaved-edit close and quit guard (CAN-4072). See {@link AppWindowApi}. */
  appWindow: AppWindowApi;
  /** Launch at sign-in (CAN-3449). See {@link LaunchAtLoginApi}. */
  launchAtLogin: LaunchAtLoginApi;
  /** Local background service health (CAN-5541). See {@link BackgroundServiceApi}. */
  backgroundService: BackgroundServiceApi;
  w5Recovery: W5RecoveryApi;
  /**
   * Shared artifacts (CAN-8018): main reads, prepares and publishes; the
   * renderer sends locators. Absent from Remote Control. See
   * {@link SharedArtifactsApi}.
   */
  sharedArtifacts: SharedArtifactsApi;
  /** Codex speed capability projection. See {@link CodexSpeedApi}. */
  codexSpeed: CodexSpeedApi;
  terminal: TerminalApi;
  /** This window's own daemon terminal connection (CAN-8069). */
  terminalWindow: TerminalWindowApi;
  /**
   * Share a finished agent session as a run to Canopy Cloud (CAN-395).
   * See {@link RunsApi}.
   */
  runs: RunsApi;
  /**
   * Invite and manage named org teammates on a code worktree or Cowork Work
   * Entry (CAN-2546). See {@link SharedContainersApi}.
   */
  sharedContainers: SharedContainersApi;
  /**
   * Per-worktree VS Code-style panel grid layout persistence (Phase 5).
   * Load/save/delete of `worktree-data/{worktreeId}/panel-layout.json` —
   * see {@link PanelLayoutApi}.
   */
  panelLayout: PanelLayoutApi;
  /** Device-to-device remote control: machine picker, pairing, remote windows. */
  remoteControl: RemoteControlApi;
  /**
   * A named paired computer, for the main window's one-window work
   * (CAN-7761). Absent in a window that shows another computer.
   */
  pairedComputers?: PairedComputersApi;
  /**
   * Workspace items — Notes/Prompts/Attachments shared activity cards for
   * Code and Cowork workspaces. See {@link WorkspaceItemsApi}.
   */
  workspaceItems: WorkspaceItemsApi;
  /** Personal/organization navigation context (CAN-2952). */
  /** Live managed delegates per root chat and user stop controls. */
  managedDelegation: ManagedDelegationApi;
  nativeSubagents: NativeSubagentsApi;
  foreignActivity: {
    get: () => Promise<ForeignActivityProjection>;
    stop: (request: ForeignActivityStopRequest) => Promise<void>;
    onChanged: (
      listener: (projection: ForeignActivityProjection) => void,
    ) => () => void;
  };
  workspaceContext: WorkspaceContextApi;
  referencePreview: ReferencePreviewApi;
  /** Organization project catalog per context (CAN-2955). */
  orgProjects: OrgProjectsApi;
  /** Cloud project identity of local workspaces (CAN-5190). */
  cloudProjects: CloudProjectsApi;
  /** Cloud cowork chats over the web core (CAN-4185). */
  cloudChats: CloudChatsApi;
  /** A desktop skill's or plugin's cloud copy (CAN-6176). */
  cloudCopy: CloudCopyApi;
  cloudReachBack: CloudReachBackApi;
  /** Personal organization promotion and project bring-along (CAN-3706). */
  personalOrganizationUpgrade: PersonalOrganizationUpgradeApi;
  /** Hosted account and organization settings through the main bridge. */
  accountOrganizationSettings: AccountOrganizationSettingsApi;
  recommendedConnectors?: RecommendedConnectorsApi;
  /** The Agent Ledger of a work scope, read for the Ledger panel. */
  ledger: LedgerApi;
  /** The observed cost of a work scope, read for the cost views. */
  cost: CostApi;
  workEntryAutoDelete: {
    list: () => Promise<WorkEntryAutoDeleteWorkspaceSnapshot[]>;
    /** False when no arm was left to remove. */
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
    create: (
      request: SidebarItemGroupCreateRequest,
    ) => Promise<SidebarItemGroup>;
    update: (request: SidebarItemGroupUpdateRequest) => Promise<void>;
    ungroup: (request: {
      scope: SidebarItemGroupScope;
      groupId: string;
    }) => Promise<void>;
    moveItem: (request: SidebarItemGroupMoveItemRequest) => Promise<void>;
    moveGroup: (request: SidebarItemGroupMoveRequest) => Promise<void>;
    onChanged: (listener: (scope: SidebarItemGroupScope) => void) => () => void;
  };
  /**
   * In-app browser IPC surface. Lifecycle, navigation, capture, recording,
   * and automation all flow through this namespace — see {@link BrowserApi}.
   * The preload bridge is implemented in `apps/desktop-app/src/preload` and
   * re-surfaced from its `index.d.ts`.
   */
  browser: BrowserApi;
  /**
   * Native overlay layers above the in-app browser views. See
   * {@link OverlayLayerApi}.
   */
  overlayLayer: OverlayLayerApi;
  /**
   * Managed Claude Code terminal IPC surface. Lifecycle (launch/cleanup),
   * state queries, and event subscriptions all flow through this namespace
   * so renderer code never has to talk to {@link terminal} directly for
   * Claude Code experience routing.
   */
  claudeTerminal: ClaudeTerminalApi;
  /**
   * Ephemeral auth-login terminal IPC surface. Used exclusively by the
   * Accounts settings modal to drive the bundled `claude` / `codex` login
   * commands inside an xterm instance. Lifecycle is modal-scoped.
   */
  authTerminal: AuthTerminalApi;
  codexLogin: CodexLoginApi;
  appAdvisor: AppAdvisorApi;
  /**
   * Renderer surface for the embedded pipeline-editor chat drawer's
   * renderer-tool round-trip. See {@link PipelineEditorApi}.
   */
  pipelineEditor: PipelineEditorApi;
  featureFlags: FeatureFlagsApi;
  experiments: LabsExperimentsApi;
  /** The Bot proposal card's route (CAN-8133); this computer's windows only. */
  botProposals: BotProposalsApi;
  /**
   * Bot registry change events (CAN-8304), the person's New Bot and Bot
   * settings (CAN-7405); this computer's windows only.
   */
  bots: BotsApi;
  /** A workspace's organization skills and plugins (CAN-6237). */
  organizationCapabilities: OrganizationCapabilitiesApi;
  /**
   * Renderer surface for the automations (triggered activities) feature.
   * Mirrors the IPC channels declared under `IPC_CHANNELS.automations*` —
   * see {@link AutomationsApi}.
   */
  automations: AutomationsApi;
  /** Per-space notification choices (CAN-3615); see {@link SpaceNotificationsApi}. */
  spaceNotifications: SpaceNotificationsApi;
  /**
   * Renderer surface for the bulk Claude/Codex project import flow
   * (CAN-2439). Mirrors the IPC channels declared under
   * `IPC_CHANNELS.externalProjects*` — see {@link ExternalProjectsApi}.
   */
  externalProjects: ExternalProjectsApi;
  scriptActions: ScriptActionsClient & {
    onChanged(listener: (context: ScriptActionsContext) => void): () => void;
    onFound(listener: (receipt: ScriptActionsAddReceipt) => void): () => void;
  };
  repoRules: {
    scan(request: RepoRulesScanRequest): Promise<RepoRulesScanResponse>;
    apply(request: RepoRulesApplyRequest): Promise<RepoRulesApplyResponse>;
    status(request: { workspaceId: string }): Promise<RepoRulesStatus>;
    check(request: { workspaceId: string }): Promise<RepoRulesCheckResponse>;
    preview(
      request: RepoRulesPreviewRequest,
    ): Promise<RepoRulesPreviewResponse>;
  };
  editorSetup: {
    presence(request: RepoRulesScanRequest): Promise<EditorSetupPresence>;
  };
  /**
   * Renderer surface for the Claude Workers page. Hydration, per-card actions,
   * and the three lifecycle event subscriptions all flow through this
   * namespace — see {@link WorkersApi}.
   */
  workers: WorkersApi;
  /**
   * Renderer surface for the full-takeover Code Review experience. Mirrors
   * the IPC channels declared under `IPC_CHANNELS.codeReview*` — see
   * {@link CodeReviewApi}.
   */
  codeReview: CodeReviewApi;
  /**
   * Persistent per-worktree annotations and comment threads attached to
   * ordinary file tabs.
   */
  fileAnnotations: FileAnnotationsApi;
  /**
   * Lists idle chats recorded in the usage-limited chats registry for the
   * given provider, grouped by workspace. Backs the account-change resume
   * modal shown after switching provider accounts.
   */
  listUsageLimitedIdleChats: (
    req: ListUsageLimitedIdleChatsRequest,
  ) => Promise<ListUsageLimitedIdleChatsResponse>;
  /**
   * Resumes the given usage-limited chats (e.g. after an account change
   * clears the provider's usage limit) and clears them from the registry.
   */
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
  /** Opt-in complete chat inventory; omitted requests keep the shell-only cost. */
  includeChatSummaries?: boolean;
  workspaceLocalId?: string;
  worktreeLocalId?: string;
  /**
   * Reads one standalone chat: the snapshot's standalone chats are that chat
   * only, with the turn end and questions read from its tabs file, as the
   * Portal `standalone_chat` snapshot reads them. Older hosts ignore it.
   */
  standaloneChatLocalId?: string;
  /**
   * Only the computer's own notices (CAN-7061), read without the workspace
   * discovery that fails while the background service is down. Every row
   * list is empty. Older hosts ignore it and build the full snapshot.
   */
  noticesOnly?: boolean;
}

/**
 * Authoritative main-process experiment snapshots and preferences.
 */
/**
 * Renderer bridge for a workspace's organization layer: the organization's
 * shared skills and plugins its chats inherit (CAN-6237). Main owns the
 * layer; the renderer reads it for the composer and the pickers.
 */
export interface OrganizationCapabilitiesApi {
  /** The layer of the chat's workspace; null outside an organization workspace or when none is known. */
  getLayer(
    projectId: string,
    worktreeId: string,
  ): Promise<OrganizationLayerView | null>;
  /** Called with a workspace whose layer changed; read it again. */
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

/** Renderer bridge for client-visible feature flags. */
export interface FeatureFlagsApi {
  getSnapshot: () => Promise<FeatureFlagSnapshot>;
  refreshContext: () => Promise<FeatureFlagSnapshot>;
  onSnapshotChanged: (
    cb: (snapshot: FeatureFlagSnapshot) => void,
  ) => () => void;
}

export type SlowActionKind =
  | 'ipc'
  | 'chat'
  | 'pipeline'
  | 'terminal'
  | 'resource-monitor'
  | 'portal'
  | 'unknown';

export interface SlowActionRecord {
  id: string;
  kind: SlowActionKind;
  label: string;
  startedAt: string;
  startedAtMs: number;
  thresholdMs: number;
  context?: {
    channel?: string;
    projectId?: string;
    worktreeId?: string;
    chatId?: string;
    pipelineExecutionId?: string;
    terminalId?: string;
  };
}

export interface SlowActionSnapshot {
  records: SlowActionRecord[];
}

export type SlowActionEvent =
  | {
      type: 'added';
      record: SlowActionRecord;
    }
  | {
      type: 'resolved';
      id: string;
    }
  | {
      type: 'evicted';
      id: string;
    }
  | {
      type: 'cleared';
    };

export interface SlowActionApi {
  loadSnapshot: () => Promise<SlowActionSnapshot>;
  clear: () => Promise<void>;
  onEvent: (listener: (event: SlowActionEvent) => void) => () => void;
}

/**
 * Identifies a single voice capture session. Generated by the renderer and
 * echoed on every event so races between sessions can be disambiguated.
 */
export interface VoiceStartRequest {
  sessionId: string;
}

export interface VoiceStartResponse {
  sessionId: string;
}

export interface VoicePushAudioRequest {
  sessionId: string;
  /** 16 kHz mono signed 16-bit little-endian PCM, chunked by the renderer. */
  pcm: ArrayBuffer;
}

export interface VoiceStopRequest {
  sessionId: string;
}

export interface VoiceCancelRequest {
  sessionId: string;
}

export interface VoiceOpenSettingsRequest {
  /**
   * macOS `x-apple.systempreferences:` deep-link. Only URLs with this scheme
   * are accepted by the main-process handler.
   */
  url: string;
}

export interface VoiceIsSupportedResponse {
  supported: boolean;
  reason?: string;
  /**
   * Linux only: why the helper can't run. `model-missing` means the speech
   * model isn't downloaded yet, which the composer explains on click instead
   * of hiding the microphone.
   */
  code?: 'model-missing' | 'cpu-unsupported';
}

/**
 * macOS microphone access status. Mirrors Electron's
 * `systemPreferences.getMediaAccessStatus('microphone')` return values, with
 * an added `'unavailable'` for platforms where the query is not supported
 * (e.g. Linux) or when the query itself fails.
 */
export type VoiceMicrophoneAccess =
  | 'granted'
  | 'denied'
  | 'not-determined'
  | 'restricted'
  | 'unknown'
  | 'unavailable';

/**
 * What dictation needs from the operating system: only the microphone. The
 * speech engine runs in the app, so there is no Speech Recognition
 * permission to ask for.
 */
export interface VoiceSystemAccessResponse {
  microphone: VoiceMicrophoneAccess;
}

export type VoiceEventPayload =
  | { type: 'interim'; sessionId: string; text: string }
  | { type: 'final'; sessionId: string; text: string }
  | { type: 'stopped'; sessionId: string }
  | { type: 'error'; sessionId: string; message: string };

/**
 * Desktop voice mode: talk with this computer through its own microphone
 * and speakers. `capabilities` says whether it can start; events use the
 * phone call's shapes. Only this computer's own windows reach it.
 */
export interface VoiceCallApi {
  capabilities(): Promise<VoiceCallCapabilities>;
  /** Voice mode in `target`'s composer; null on Home (CAN-8468). */
  start(target: VoiceChatTarget | null): Promise<VoiceLocalStartResult>;
  /** Moves voice mode to the chat Home's first turn opened. */
  retarget(callId: string, target: VoiceChatTarget): Promise<void>;
  /** How Home's send of its first spoken turn went (CAN-8638). */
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
  /** Media commands for the window that holds the call's audio. */
  onMediaCommand(callback: (command: VoiceMediaCommand) => void): () => void;
  reportMedia(event: VoiceMediaEvent): void;
}

export interface VoiceApi {
  isSupported: () => Promise<VoiceIsSupportedResponse>;
  /**
   * Checks support again. Used by the Dictation settings row when the
   * speech model was downloaded or removed while it showed.
   */
  recheckSupported: () => Promise<VoiceIsSupportedResponse>;
  /**
   * Query the current macOS microphone privacy status. Returns
   * `'unavailable'` on non-macOS platforms or when the query fails.
   */
  getMicrophoneAccess: () => Promise<VoiceMicrophoneAccess>;
  /**
   * Asks for microphone access while macOS has not decided yet, and returns
   * the microphone privacy status (always granted on Linux).
   */
  requestSystemAccess: () => Promise<VoiceSystemAccessResponse>;
  start: (request: VoiceStartRequest) => Promise<VoiceStartResponse>;
  pushAudio: (request: VoicePushAudioRequest) => Promise<void>;
  stop: (request: VoiceStopRequest) => Promise<void>;
  cancel: (request: VoiceCancelRequest) => Promise<void>;
  onEvent: (cb: (event: VoiceEventPayload) => void) => () => void;
  /**
   * Opens a macOS System Settings pane via `x-apple.systempreferences:` URL.
   * Used by the error-recovery modal to deep-link to the right privacy or
   * keyboard pane.
   */
  openSettings: (request: VoiceOpenSettingsRequest) => Promise<void>;
  /**
   * The speech model the Linux dictation helper needs, projected from
   * `core.dictation.*`. Other hosts report `unsupported`.
   */
  speechModel: {
    status: () => Promise<DictationModelStatus>;
    /** Starts downloading the model; resolves with the status once started. */
    install: () => Promise<DictationModelStatus>;
    /** Stops a download, keeping its partial files and any older model. */
    cancel: () => Promise<DictationModelStatus>;
    /** Stops a download and deletes every downloaded model. */
    remove: () => Promise<DictationModelStatus>;
  };
  /**
   * The voices read aloud speaks with, projected from `core.voice.*`
   * (CAN-8467). Reports `unsupported` while voice features are off.
   */
  voiceModel: {
    status: () => Promise<VoiceModelStatus>;
    /** Starts downloading the voices; resolves with the status once started. */
    install: () => Promise<VoiceModelStatus>;
    /** Stops a download, keeping its partial files. */
    cancel: () => Promise<VoiceModelStatus>;
    /** Stops a download and deletes the voices. */
    remove: () => Promise<VoiceModelStatus>;
  };
  /**
   * This window's read aloud sessions (CAN-8467). A session's audio port
   * reaches the page as a `READ_ALOUD_PORT_MESSAGE` window message, only
   * while the page listens for events.
   */
  readAloud: {
    start: (request: {
      readonly sessionId: string;
      readonly sentences: readonly string[];
    }) => Promise<void>;
    stop: (sessionId: string) => Promise<void>;
    /** The page played the session's last sentence. */
    played: (sessionId: string) => Promise<void>;
    onEvent: (cb: (event: ReadAloudEvent) => void) => () => void;
  };
}

export interface ChatProjectApi {
  rollbackUnstartedSend(req: CoworkUnstartedSend): Promise<void>;
  checkFolder(req: { projectId: string }): Promise<CoworkFolderStatus>;
  revealFolderLocation(req: { projectId: string }): Promise<void>;
  list(): Promise<ChatProjectListResponse>;
  /** Ensure the selected organization's bound default Chats workspace. */
  ensureOrgDefaultCoworkWorkspace(organizationId: string): Promise<void>;
  getOrgDefaultCoworkEligibility(
    organizationId: string,
  ): Promise<'eligible' | 'ineligible'>;
  listBlueprints(): Promise<DesktopBlueprintCatalogResponse>;
  refreshBlueprints(): Promise<DesktopBlueprintCatalogResponse>;
  listSharedTemplates(
    request?: ListWorkspaceTemplateSharesRequest,
  ): Promise<ListWorkspaceTemplateSharesResponse>;
  /** Create (or resume) a member-owned organization Cowork project (CAN-3453). */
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

/** Complete, stable runtime page vocabulary shared by schemas and discovery. */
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
    feed: 'feed',
    'header-states': 'header-states',
    'worktree-states': 'worktree-states',
    'activity-states': 'activity-states',
    'message-bubble-states': 'message-bubble-states',
    'change-review': 'change-review',
    'notice-states': 'notice-states',
    'mcp-account-connections': 'mcp-account-connections',
  };

/**
 * Canonical declaration of the Settings dialog's section keys. Lives in
 * shared types so the App Advisor action union can target settings sections
 * without duplicating the literal list. The renderer's `SettingsNav`
 * re-exports this alias so settings code keeps importing
 * `SettingsSection` from `@/components/settings/SettingsNav`.
 */
export type SettingsSection =
  | 'memory'
  | 'canopy'
  | 'performance'
  | 'shortcuts'
  | 'display'
  | 'notifications'
  | 'account'
  | 'privacy'
  /** Device-to-device remote access (pairing and controlling computers). */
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
  /** Read aloud, its voices and Dictation (CAN-8467), while voice is on. */
  | 'voice'
  | 'codex'
  | 'claude'
  | 'ollama'
  | 'account-proxy'
  | 'git'
  | 'applications'
  | 'mcp'
  | 'approvals'
  | 'code-graph'
  | 'experiments'
  /**
   * Settings → Environments: the editor for environments, their variables,
   * and their runtime assignments (CAN-4269). The {@link NavigationPage}
   * value `'environments'` is kept as an alias that opens this section.
   */
  | 'environment'
  | 'feedback'
  | 'legal';

/**
 * Legacy {@link SettingsSection} value retained for backwards compatibility
 * with persisted deep links / external openers that still use the
 * `'pipeline-advisor'` key. Renderer entry points must call
 * `resolveSettingsSection` to migrate this value to its modern equivalent
 * (`'app-advisor'`).
 */
export type LegacySettingsSection = 'pipeline-advisor';

/**
 * Serializable JSON-only value transported across the App Advisor IPC
 * boundary. The strict shape rules out classes, functions, dates, etc., so
 * the renderer and main process cannot accidentally exchange non-clonable
 * payloads.
 */
export type AppAdvisorJson = AgentJson;

/**
 * Closed union of actions the App Advisor (or the UI itself) can dispatch
 * against the renderer. Shared between the renderer dispatcher and the
 * main-process tool runtime so both sides agree on the payload of every
 * action without redeclaring the union.
 *
 * Renderer-internal narrowing predicates and handlers live in the renderer
 * (`lib/app-actions/types.ts`), but they re-export from this union rather
 * than redeclaring it.
 */
type PanelAddTabAction = {
  type: 'panel.add_tab';
  groupId?: string;
} & (
  | {
      /**
       * Kinds that bind an instance take their own branch below.
       * `pipeline-execution` and `subagent-chat` are deliberately absent from
       * every branch: a run panel opens from its run and a subagent chat panel
       * opens from its subagent, never as a blank tab.
       */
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
      >;
    }
  | { kind: 'chat'; chatTabId: string }
  /**
   * One pane a Claude Mod has open in a chat of the selected worktree. An
   * open panel for the pane is revealed where it is.
   */
  | { kind: 'mod-pane'; chatId: string; paneId: string }
  /**
   * One chat's Session breakdown. An open breakdown for the
   * chat is revealed where it is instead of being added again.
   */
  | { kind: 'session-breakdown'; chatId: string }
  | {
      /**
       * The selected worktree's Chat visuals panel, showing the visuals of
       * the chat whose tab is `chatTabId`. It opens beside that chat, and an
       * open panel is pointed at the chat and revealed where it is.
       */
      kind: 'chat-visuals';
      chatTabId: string;
    }
  | {
      /**
       * A tracked plan of the selected worktree: its document (`plan`) or
       * its diagram on its own (`plan-diagram`). An open panel for the plan
       * is revealed where it is instead of being added again.
       */
      kind: 'plan' | 'plan-diagram';
      planId: string;
    }
  | {
      kind: 'file-diff';
      /** Omit both bindings to create a new empty file tab. */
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
      /**
       * An agent sends an artifact target as `SharingArtifactAgentTarget`;
       * main resolves it with the calling chat's scope and presents the
       * window a `SharingArtifactResolvedTarget` (CAN-8018).
       */
      target:
        | ShareTarget
        | { kind: 'skill'; name: string; sourceId?: string }
        | SharingArtifactAgentTarget
        | SharingArtifactResolvedTarget;
    }
  | {
      type: 'navigation.go_to_page';
      page: NavigationPage;
      tab?: 'scheduled' | 'watchers' | 'shared';
    }
  | {
      type: 'navigation.open_chat_turn';
      projectId: string;
      worktreeId?: string;
      chatId: string;
      /** Focuses this user turn; omitted opens the chat without one. */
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
      /** A blank query closes the explorer search tray. */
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
      /** The revision preferences.get_global_plugin_selections answered (CAN-6002). */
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
  /**
   * Read the account proxy: connection, accounts, limits, and routing.
   * Read-only by design: connecting needs the management key, and turning
   * off or removing an account changes a shared server, so those stay with
   * the user in Settings > Multi-account proxy.
   */
  | { type: 'account_proxy.status'; refresh?: boolean }
  | {
      type: 'account_proxy.set_routing';
      claude?: boolean;
      codex?: boolean;
      keepChatOnOneAccount?: boolean;
    }
  | { type: 'settings.personalCatalog.set'; enabled: boolean }
  /** Paired computers and whether this one accepts control (no pairing codes). */
  | { type: 'remote_control.get_state' }
  /** Opens a paired computer's window; null focuses this computer. */
  | { type: 'remote_control.open_computer'; deviceId: string | null }
  | { type: 'remote_control.set_allow_incoming'; enabled: boolean }
  /**
   * Open the privacy opt-in confirmation (CAN-3383). Never saves: the user
   * reviews the disclosure and chooses Share or Cancel in the sheet.
   */
  | {
      type: 'settings.review_privacy_opt_in';
      feature: DataSharingOptInFeature;
      organizationId: string;
    }
  | { type: 'settings.set_local_memory_enabled'; enabled: boolean }
  | { type: 'settings.set_ledger_agent_recording_enabled'; enabled: boolean }
  /** Settings → Plugins → "Suggest skills for repeated requests" (CAN-385). */
  | { type: 'settings.set_skill_suggestions_enabled'; enabled: boolean }
  /**
   * Local memory model: the same model and thinking preferences as the Memory
   * model row on the Memory settings tab.
   */
  | { type: 'settings.get_local_memory_model' }
  | {
      type: 'settings.set_local_memory_model';
      /** Model id or alias offered by the Memory model row. */
      model: ChatModel;
      /** Defaults to the saved level, adjusted to what the model supports. */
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
  /**
   * Launch at sign-in (CAN-3449): registers or removes the app with the OS,
   * the same as the Startup toggle on the General settings tab.
   */
  | { type: 'settings.set_launch_at_login'; enabled: boolean }
  | {
      type: 'settings.set_managed_delegation_mode';
      mode: ManagedDelegationMode;
    }
  | {
      type: 'settings.set_managed_delegation_max_depth';
      maxDepth: number;
    }
  /**
   * Switch the Personal/organization navigation context (CAN-2952). The
   * organization must be one of the account's current memberships; the
   * dispatcher routes through the same main-owned service as the sidebar.
   */
  | { type: 'workspace_context.switch'; context: WorkspaceContext }
  /** `workspaceId` names the project read with the user's memory; never the selected one. */
  | { type: 'memory.import_external'; workspaceId?: string }
  /** Consolidates the user's memory, and the named project's when given. */
  | { type: 'memory.consolidate_now'; workspaceId?: string }
  /**
   * Destructive, so the target is explicit: a project rebuild names the
   * project whose memory it replaces (`workspaceId`, required exactly when
   * `scope` is `workspace`), and the dispatcher refuses a stale UI revision
   * instead of following whatever project is selected later.
   */
  | {
      type: 'memory.rebuild';
      scope: 'user' | 'workspace';
      workspaceId?: string;
    }
  /**
   * Read-only: lists one scope's memory snapshots, newest first.
   * `workspaceId` is required exactly when `scope` is `workspace`.
   */
  | {
      type: 'memory.list_snapshots';
      scope: 'user' | 'workspace';
      workspaceId?: string;
    }
  /**
   * Destructive, with the same explicit target and stale-revision guard as
   * `memory.rebuild`: replaces the scope's index and topics with
   * `snapshotId` after snapshotting the state it replaces.
   */
  | {
      type: 'memory.restore_snapshot';
      scope: 'user' | 'workspace';
      workspaceId?: string;
      snapshotId: string;
    }
  | {
      type: 'settings.set_profile_role';
      role: ProfileRoleId;
      /**
       * Free-text detail, honored only when `role` is 'other'. Omitted or
       * empty clears it; the main-process normalizer drops it for every other
       * role.
       */
      roleDetail?: string;
    }
  | { type: 'settings.open_memory_folder' }
  | { type: 'skills.open_manager' }
  /** Open repeat-task skill suggestions, without example requests (CAN-385). */
  | { type: 'skill_suggestions.list' }
  /** Open the Suggested skills window (CAN-385). */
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
      /** Supporting files to write beside SKILL.md (CAN-7498). */
      files?: CustomSkillActionFile[];
    }
  | {
      type: 'skills.update_custom';
      originalName: string;
      name?: string;
      description?: string;
      body?: string;
      extraMetadata?: Record<string, string>;
      /** Supporting files to add or replace; others are kept (CAN-7498). */
      files?: CustomSkillActionFile[];
      /** Supporting file paths to remove (CAN-7498). */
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
      /** Defaults to `installed` when omitted. */
      section?: PluginsManagementSectionId;
    }
  | {
      type: 'plugins.open_entry_detail';
      /** Unified entry id from the Plugins UI-state snapshot. */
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
      /** Create a fresh branch from this local or remote base branch. */
      baseBranch?: string;
      select?: boolean;
    }
  | {
      type: 'worktree.create_from_link';
      url: string;
      prompt?: string;
    }
  | {
      type: 'worktree.create_from';
      workspaceId: string;
      source: 'branch' | 'pr' | 'linear';
      reference: string;
      /**
       * Track this local or remote base while the resolved reference remains
       * authoritative for checkout and branch naming.
       */
      baseBranch?: string;
      select?: boolean;
    }
  | {
      type: 'worktree.set_base_branch';
      projectId: string;
      worktreeId: string;
      /** Required for multi-repository workspaces; omitted for single-repo. */
      repoId?: string;
      baseBranch: string;
    }
  | {
      /** Per-space notification choice (CAN-3615): a code worktree, or a
       * Cowork Work Entry id in the worktree slot. `default` resets it. */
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
      /** Per-repo selection keyed by repo id; missing repos default to split. */
      selections?: Record<string, SplitTemporaryWorkspaceSelection>;
      /** Root-tied items handling must be chosen explicitly. */
      rootAction: 'archive' | 'delete';
    }
  | {
      type: 'worktree.get_settings';
      projectId: string;
      worktreeId: string;
    }
  | {
      /** List the worktree's configured scripts with their run state. */
      type: 'worktree.list_scripts';
      projectId: string;
      worktreeId: string;
    }
  | {
      /** Run one configured worktree script, optionally waiting for it. */
      type: 'worktree.run_script';
      projectId: string;
      worktreeId: string;
      /** Script name or canonical script key. */
      scriptId: string;
      /** Multi-repo only: "workspace-root", a repo id, or a unique repo name. */
      repo?: string;
      /** Seconds to wait for the run to finish, 0–600. Defaults to 0. */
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
      /**
       * `merge-pr` merges the open pull request(s), or adds them to the merge
       * queue when the base branch requires one. The result lists merged PRs
       * in `mergedPrNumbers` and queued PRs in `enqueuedPrNumbers`.
       */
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
      /**
       * Only meaningful for the `merge-pr` action. Set true to merge a PR that
       * has unresolved review comments. Required when the PR is in the
       * unresolved-comments warning state; the dispatcher rejects the merge and
       * instructs the assistant to pass this flag only after the user has
       * confirmed they want to ignore the unresolved comments.
       */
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
      /** Optional repo id for the conflicted child repo in multi-repo workspaces. */
      repoId?: string;
      /** Optional display name for the chat marker banner. */
      repoName?: string;
      /** Optional branch name for the chat marker banner. */
      branchName?: string;
    }
  | {
      type: 'worktree.start_pr_comment_triage';
      projectId: string;
      worktreeId: string;
      /** Optional repo id for the child repo in multi-repo workspaces. */
      repoId?: string;
      /** Optional display name for the chat marker banner. */
      repoName?: string;
      /** Optional branch name for the chat marker banner. */
      branchName?: string;
    }
  | {
      type: 'worktree.start_ci_check_fix';
      projectId: string;
      worktreeId: string;
      /** Optional repo id for the child repo with failing CI in multi-repo workspaces. */
      repoId?: string;
      /** Optional display name for the chat marker banner. */
      repoName?: string;
      /** Optional branch name for the chat marker banner. */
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
      /**
       * Open the comments panel for a chat that has been shared as a run
       * (CAN-397). Comments are server-authoritative, so this only routes the
       * UI; the panel itself fetches through `runs:comments:*`.
       */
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
  /**
   * Stops one managed delegation, and the tasks it started, as the user
   * would from its card. `projectId`/`worktreeId`/`chatId` name the root
   * chat that owns the delegation tree (a Cowork Work Entry id in the
   * `worktreeId` slot).
   */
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
  /** Stops every live managed delegation in a chat, at any depth. */
  | {
      type: 'delegation.stop_all';
      projectId: string;
      worktreeId: string;
      chatId: string;
    }
  /**
   * Reads an isolated delegate's changes from its retained worktree, as the
   * card's Show changes does. `revision` is the delegate's starting commit
   * (`isolatedWorkspace.revision` in its Delegate task results).
   */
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
      /**
       * Accepted for compatibility. A send during worktree setup is held in
       * main and shown as sent whether or not this is set.
       */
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
      /**
       * Target chat-interface surface. `'canopy'` selects the legacy
       * Canopy-native chat; `'claude-code'` selects the managed terminal
       * experience. The renderer enforces idle-gating — switching while
       * either runtime is busy fails with a `chat_mode_busy` reason.
       */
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
      /** Exact Codex speed: standard (Regular), fast, or ultrafast. */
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
      /** Start a new App Advisor Work Entry whose only chat sends `text`. */
      type: 'advisor-chat.create_entry';
      title?: string;
      text: string;
    }
  | {
      /** Start another App Advisor chat inside an existing Work Entry. */
      type: 'advisor-chat.create_chat';
      workEntryId: string;
      text: string;
    }
  | {
      /** Send a user message to another existing App Advisor chat. */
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
    }
  | {
      type: 'archived.open_overview';
      workspaceId: string;
    }
  | {
      /** Opens the confirmation; only the user can authorize deletion. */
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
      containerId: string;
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
      /** @deprecated Ignored: sharing keeps the local pipeline. Use `pipeline.delete`. */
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
      /**
       * Optional owner hint (both or neither). The run's own recorded owner
       * decides where it opens; a hint that disagrees is refused.
       */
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
      /** `cloud` lists the account's cloud runs (CAN-6354). */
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
  // Panel-grid actions operate on the currently selected worktree's VS
  // Code-style panel layout. `groupId` fields default to the active group
  // when omitted; group/panel ids come from the `panels` slice of the
  // current UI state snapshot.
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
  /**
   * Agent Ledger (behind `canopy-ledger-enabled`). Each takes a scope: a
   * project and worktree (a Cowork or App Advisor Work Entry in the worktree
   * slot), or the selected one when both are omitted.
   */
  | {
      type: 'ledger.open';
      projectId?: string;
      worktreeId?: string;
      /** Selects this entry in the panel. */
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
      /** Records this entry as a correction of that one. */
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
      /** Inline `automation_run` watchers armed for the created automation. */
      watchers?: AppAdvisorInlineAutomationWatcherSetup[];
    }
  | {
      type: 'automation.update';
      id: string;
      patch: Omit<AutomationUpdateRequest, 'id'>;
    }
  | { type: 'automation.disable'; id: string }
  | { type: 'automation.delete'; id: string }
  | {
      type: 'automation.run_now';
      id: string;
      /**
       * Inline `automation_run` watchers, armed BEFORE the run is dispatched
       * — run_now completes the dispatched run before the action returns, so
       * a watcher armed afterwards would miss the run event.
       */
      watchers?: AppAdvisorInlineAutomationWatcherSetup[];
    }
  | {
      type: 'automation.share';
      /** Local triggered-activity id to share (or re-share). */
      id: string;
      /** Required for a first share; omitted on a re-share to preserve ownership. */
      shareScope?: Exclude<AutomationShareScope, 'private'>;
      teamId?: string;
      organizationId?: string;
      /**
       * Share description. When omitted on a re-share, the existing shared
       * description is preserved.
       */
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
      /**
       * Stop sharing a tracked plan (CAN-5904): delete the cloud copy and
       * clear the local share. Local content and comments are kept.
       */
      type: 'plan.unshare';
      projectId: string;
      worktreeId: string;
      planId: string;
    }
  | {
      /**
       * Explicitly share a finished agent session as a run to Canopy Cloud at
       * team or organization scope. The click is its own consent and
       * proceeds even when ambient telemetry sync is Off.
       */
      type: 'runs.share';
      projectId: string;
      worktreeId: string;
      chatId: string;
      shareScope: 'team' | 'organization';
      teamId?: string;
      organizationId?: string;
    }
  | {
      /**
       * Unshare (delete) a previously shared run for a finished agent session
       * (CAN-395). Keyed by the session identity; the target grant is resolved
       * server-side from the deterministic idempotency key.
       */
      type: 'runs.unshare';
      projectId: string;
      worktreeId: string;
      chatId: string;
    }
  | {
      /**
       * Open the "Invite a teammate" modal for a code worktree or a cowork
       * Work Entry (CAN-2546). Opening the modal is not itself a share: the
       * user still picks a recipient and confirms the disclosure inside it.
       */
      type: 'shared-containers.open_invite';
      projectId: string;
      worktreeId: string;
      containerType: SharedContainerType;
      /**
       * Audience to preselect: Team, Organization, or Public (by email). The
       * user still picks the recipient and confirms.
       */
      audience?: SharedContainerInviteAudience;
    }
  | {
      /**
       * Open a confirmation before revoking one recipient's access to a shared
       * container (CAN-2546). Dispatching does not mutate access by itself.
       */
      type: 'shared-containers.revoke_recipient';
      containerId: string;
      /**
       * A member recipient's Canopy Server *user* id, or the grant id of an
       * email recipient (which exposes no user id).
       */
      recipientId: string;
      /** Owning organization; absent for a personal container. */
      organizationId?: string;
    }
  | {
      /** Open a recipient share through the same capability-gated UI flow. */
      type: 'shared-containers.open_received';
      containerId: string;
      /** Owning organization; absent for a personal direct share. */
      organizationId?: string;
    }
  | {
      /** Retry the access gate for the currently open recipient share. */
      type: 'shared-containers.retry_received';
      containerId: string;
    };

/**
 * Closed enum of error codes returned from App Advisor action dispatches.
 * Consumers must use these exact strings — ad-hoc error code strings break
 * cross-layer recovery logic.
 */
export type AppAdvisorActionErrorCode =
  | 'cowork_folder_missing'
  | BrowserProfileErrorCode
  | AgentActionErrorCode;

/**
 * Why a browser read (`browser.inspect`, `browser.input_snapshot`) could not
 * resolve its target. A read has no receipt; its error has a receipt error's
 * shape, so `details.error.code` reads the same for reads and actions.
 */
export interface BrowserReadFailureDetails {
  error: BrowserActionError;
}

/**
 * Detailed error returned from a failed App Advisor action dispatch.
 */
export interface AppAdvisorActionError extends AgentActionError<AppAdvisorActionErrorCode> {
  details?: BrowserActionReceipt | BrowserReadFailureDetails;
}

// Captured by main from the live assistant before admitting a create request.
export interface AppAdvisorWorkflowAssistantRoute {
  ownerKey: string;
  selectionRevision: number;
  routeKey: string;
  displayedScopeId?: string;
  /** Stable tab ID assigned by the host for this creation attempt. */
  creationTabId?: string;
}

/**
 * Renderer → main request to dispatch a single {@link AppAdvisorAction}.
 * `expectedUiRevision` lets the caller require that the action be applied
 * against a known UI revision so stale plans don't act on a UI that has
 * moved on.
 */
export interface AppAdvisorActionRequest {
  requestId: string;
  action: AppAdvisorAction;
  expectedUiRevision?: number;
  expectedWorkflowAssistantRoute?: AppAdvisorWorkflowAssistantRoute;
  /** Chat panel to preserve beside UI opened by the action, when applicable. */
  originChatTabId?: string;
  /**
   * The App Advisor chat that made the tool call, for an action that asks
   * that chat's approval session, such as `browser.save_download`.
   */
  originChat?: { projectId: string; worktreeId: string; chatId: string };
  /**
   * Origin of the action. `assistant` actions come from a tool call; `ui`
   * actions come from the renderer (e.g. the assistant chat dialog itself).
   */
  source: 'assistant' | 'ui';
  /** Main-only: the one trusted host send the renderer still executes. */
  hostSend?: 'start_branched_agent';
}

/**
 * Main → renderer response to an {@link AppAdvisorActionRequest}.
 *
 * `uiState` carries the latest envelope when available so the caller can
 * advance its `expectedUiRevision` without a second round trip. Transport
 * consumers MUST populate this whenever the action succeeded — leaving it
 * unset is reserved for the early-error path where no UI mutation took
 * place.
 */
export interface AppAdvisorActionResponse extends AgentActionResponse<AppAdvisorActionErrorCode> {
  uiState?: AppAdvisorUiStateEnvelope;
}

/**
 * Question payload used by the `ask_user_question` renderer-tool variant.
 * Mirrors the shape of {@link McpQuestion} so the renderer can render the
 * App Advisor's question card with the same primitives as the MCP path.
 *
 * Transport-only — the backend prepares the question; the renderer answers
 * via {@link AppAdvisorRendererToolResponse}.
 */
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

/**
 * Answer payload returned for an `ask_user_question` renderer-tool variant.
 * Mirrors {@link McpQuestionAnswer} but is carried inside the App Advisor
 * tool envelope rather than the MCP IPC channels.
 */
export interface AppAdvisorAskUserAnswer {
  questionId?: string;
  question: string;
  selectedOptions: string[];
  freeformText?: string;
}

/**
 * Main → renderer renderer-tool request. The main-process tool runtime
 * forwards a request here when a tool needs the renderer to read live UI
 * state, dispatch an action, or ask the user a question.
 *
 * `ask_user_question` is implemented as a variant on this envelope rather
 * than as a separate IPC channel; this keeps lifecycle tracking centralized
 * in {@link AppAdvisorRendererToolResponse}.
 */
export type AppAdvisorRendererToolRequest =
  | {
      kind: 'get_current_ui_state';
      requestId: string;
      /** The App Advisor chat asking, when an agent turn asks. */
      originChatTabId?: string;
    }
  | {
      kind: 'dispatch_action';
      requestId: string;
      action: AppAdvisorAction;
      /**
       * Immutable App Advisor Work Entry that originated the running turn.
       * Renderer bridges use this runtime-owned value for unscoped browser
       * actions instead of consulting the mutable active Work Entry.
       */
      originWorktreeId: string;
      /** Project of the chat that made the call, when it is not App Advisor's. */
      originProjectId?: string;
      expectedUiRevision?: number;
      expectedWorkflowAssistantRoute?: AppAdvisorWorkflowAssistantRoute;
      originChatTabId?: string;
      hostSend?: 'start_branched_agent';
      /**
       * CAN-4133: set when the call arrived through the ui.app_advisor.present
       * interface tool. The renderer runs only presentation actions for it.
       */
      interfaceToolCall?: true;
    }
  | {
      kind: 'ask_user_question';
      requestId: string;
      question: AppAdvisorAskUserQuestion;
      /**
       * Originating App Advisor chat tab (CAN-2565). Lets the pending-request
       * registry attribute an awaiting question to its chat so remote portal
       * clients can answer/dismiss by `chatId` + `requestId`.
       */
      chatId?: string;
      /**
       * Project of the asking chat when it is a custom Bot's (BOTS-09), so
       * the Bot renderer shows that Bot to ask it.
       */
      originProjectId?: string;
    }
  | {
      kind: 'show_files';
      requestId: string;
      payload: ShowFilesRendererRequest;
    };

/**
 * The chat an App Advisor renderer-tool request came from, when it has one.
 * Request IDs are only unique within a chat, so main and the renderer bridge
 * key pending and cached round trips by this chat plus `requestId`.
 */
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

/**
 * Pending/completed key for an assistant renderer-tool round trip (App
 * Advisor and Pipeline Editor). A request without an origin chat only
 * matches responses that also carry none.
 */
export function getRendererToolRequestScopeKey(
  requestId: string,
  originChatId: string | undefined,
): string {
  return JSON.stringify([originChatId ?? null, requestId]);
}

/** Main → renderer cancellation for an in-flight renderer-tool request. */
export interface AppAdvisorRendererToolCancellation {
  requestId: string;
  /** The cancelled request's origin chat, scoping `requestId`. */
  originChatId?: string;
}

/**
 * Renderer → main response to an {@link AppAdvisorRendererToolRequest}.
 *
 * Transport contract:
 *  - `requestId` must echo the inbound request's id.
 *  - `uiState` should be populated with the latest envelope whenever the
 *    renderer has one available, regardless of `ok`.
 *  - Errors must use the {@link AppAdvisorActionErrorCode} enum.
 */
export interface AppAdvisorRendererToolResponse {
  requestId: string;
  ok: boolean;
  uiState?: AppAdvisorUiStateEnvelope;
  result?: AppAdvisorJson;
  /**
   * Populated when the renderer answers an `ask_user_question` variant.
   * Ignored for other variants.
   */
  answer?: AppAdvisorAskUserAnswer;
  error?: AppAdvisorActionError;
  /**
   * Echoes {@link getAppAdvisorRendererToolRequestOriginChatId} for the
   * inbound request, so main settles the request from that chat only.
   */
  originChatId?: string;
}

// ---------------------------------------------------------------------------
// Pipeline Editor renderer round-trip transport
// ---------------------------------------------------------------------------
//
// The embedded pipeline-editor chat drawer mirrors the App Advisor
// renderer-tool round-trip: the main-process round-trip service
// (`ipc/pipeline-editor.ts`, backend slice) sends a
// {@link PipelineEditorRendererToolRequest} to the renderer over
// `IPC_CHANNELS.pipelineEditorToolRequest`, the renderer applies it to the
// mounted pipeline editor, and replies with a
// {@link PipelineEditorRendererToolResponse} over
// `IPC_CHANNELS.pipelineEditorToolResponse`. These shapes are the agreed
// boundary: the backend tool-action definitions (the Zod `PipelineEditorAction`)
// and the frontend bridge handlers must both conform to them.

/**
 * Origin of a pipeline surfaced in the pipeline-editor `list` response.
 *
 * - `'user'` — a user-authored pipeline in the user pipelines directory.
 * - `'bundled'` — a built-in pipeline shipped with Canopy.
 * - `'project'` — a pipeline checked into a project/worktree.
 * - `'shared'` — a pipeline imported from a shared remote.
 */
export type PipelineEditorPipelineSource =
  | 'curated'
  | 'user'
  | 'bundled'
  | 'project'
  | 'shared';

/**
 * Source-aware locator for the pipeline-editor `open` request. Identifies the
 * pipeline to open across every source. The IPC field names map onto the
 * renderer-side pipeline model: `pipelineFilePath` → the pipeline's on-disk
 * `filePath`, `sharedRemoteId` → the pipeline's `remoteId`. `cwd` scopes
 * project-sourced lookups to the right checkout.
 */
export interface PipelineEditorOpenLocator {
  pipelineId?: string;
  cwd?: string;
  pipelineFilePath?: string;
  sharedRemoteId?: string;
}

/**
 * Element of the pipeline-editor `list` response `pipelines` array. A
 * source-aware row describing one selectable pipeline. The optional locator
 * fields (`cwd` / `pipelineFilePath` / `sharedRemoteId`) carry whatever the
 * row's {@link PipelineEditorPipelineSource source} needs so a follow-up
 * `open` can round-trip the same row back as a
 * {@link PipelineEditorOpenLocator}.
 */
export interface PipelineEditorRow {
  pipelineId: string;
  name: string;
  source: PipelineEditorPipelineSource;
  cwd?: string;
  pipelineFilePath?: string;
  sharedRemoteId?: string;
  readonly: boolean;
}

/**
 * A single validation finding for the draft pipeline, echoed back to the
 * assistant so it can react to errors/warnings it introduced. Mirrors the
 * renderer's draft-validation issue shape as a serializable transport type.
 */
export interface PipelineEditorValidationIssue {
  type: 'error' | 'warning';
  path: string;
  message: string;
}

/**
 * Main → renderer renderer-tool request for the embedded pipeline-editor chat
 * drawer. The main-process round-trip service forwards a request here when a
 * tool needs the renderer to read or mutate the mounted pipeline editor.
 *
 * - `list` — enumerate selectable pipelines (responds with
 *   {@link PipelineEditorRow}[] in `pipelines`).
 * - `get_current` — read the current pipeline YAML / dirty / validation state.
 * - `set_yaml` — replace the editor's YAML with `yaml`.
 * - `open` — load the pipeline identified by the
 *   {@link PipelineEditorOpenLocator}.
 * - `create` — create a new draft pipeline.
 * - `prepare_save` — read the draft to save and the revision the editor
 *   loaded ({@link PipelineEditorSaveSnapshot}). Main saves it through core.
 * - `adopt_saved` — report a save main ran: show what core saved as the
 *   editor's saved state, and free the save guard `prepare_save` took.
 * - `to_list` — return from the editor to the pipeline list.
 *
 * None of these persists a pipeline: core does (CAN-5822).
 */
// `originChatId` is the Pipeline Editor chat that issued the request. Request
// IDs are only unique within a chat, so round trips are keyed by this chat plus
// `requestId` ({@link getRendererToolRequestScopeKey}). Keep this a plain union
// of object literals: the native-capability census reads each `kind` from it.
/**
 * `originScopeId` names a workflow assistant turn's scope (phase 01f3): the
 * editor acts on it only while it is bound to that workflow. `originOwner`
 * is the turn's owner (`personal` or `org:<id>`): the editor reads, changes
 * or lists only while that owner is selected.
 */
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
      /** The {@link PipelineEditorSaveSnapshot.id} main tried to save. */
      snapshotId: string;
      /** What core saved; absent when the save failed. */
      saved?: PipelineEditorSavedRecord;
      /** Set when the save hit a promoted-draft reconciliation barrier (CAN-8244). */
      reconciliationRequired?: PipelinePromotedReconciliation;
    }
  | {
      kind: 'to_list';
      requestId: string;
      originChatId?: string;
      originScopeId?: string;
      originOwner?: string;
    };

/** Which pipeline the Pipeline Editor would save over (CAN-5822). */
export interface PipelineEditorSaveTarget {
  /** The saved pipeline's id; absent for a draft that was never saved. */
  persistedId?: string;
  /** Draft key for an unsaved workflow draft (CAN-8244). */
  draftKey?: string;
  /** The loaded row's source; absent for a new draft. */
  source?: PipelineInfo['source'];
  /** The revision the editor loaded: the save's precondition. */
  revision?: number;
  sharedRemoteId?: string;
}

/**
 * The draft a `prepare_save` reads from the Pipeline Editor. The editor keeps
 * it by `id` so `adopt_saved` can compare it with what the editor shows then.
 */
export interface PipelineEditorSaveSnapshot {
  id: string;
  target: PipelineEditorSaveTarget;
  pipeline: Pipeline;
}

/**
 * What core saved for a Pipeline Editor draft. A share's document stays in
 * main: the editor already holds the draft that was saved.
 */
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

/**
 * Renderer → main response to a {@link PipelineEditorRendererToolRequest}.
 *
 * Transport contract:
 *  - `requestId` must echo the inbound request's id.
 *  - `ok` reports whether the renderer applied the request.
 *  - `error` carries a human-readable diagnostic when `ok` is false.
 *  - `note` carries a human-readable consequence when a mutation succeeds.
 *  - `pipelineYaml` / `isDirty` / `validation` / `readonly` are populated for
 *    state-reading requests (`get_current`, and after mutations that report
 *    back the resulting editor state).
 *  - `pipelines` is populated for the `list` request.
 */
export interface PipelineEditorRendererToolResponse {
  requestId: string;
  /** Echoes the request's `originChatId`. */
  originChatId?: string;
  ok: boolean;
  error?: string;
  note?: string;
  pipelineYaml?: string;
  isDirty?: boolean;
  validation?: PipelineEditorValidationIssue[];
  readonly?: boolean;
  pipelines?: PipelineEditorRow[];
  /** Populated by `prepare_save`. */
  snapshot?: PipelineEditorSaveSnapshot;
}

/** A rectangle in the main window page's CSS px. */
export interface AppAdvisorDockRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * The main window's report of where the docked Orchestrator page goes: its
 * content area, or `null` once the page has left it.
 */
export interface AppAdvisorDockRequest {
  rect: AppAdvisorDockRect | null;
  /**
   * False while a main-window overlay (menu, dialog, palette) covers the
   * area: the native page would paint over it, so it is hidden meanwhile.
   */
  visible: boolean;
  /**
   * Return a still frame of the page (a PNG data URL) taken before this
   * request applies, for the main window to show while the page is hidden.
   */
  captureFrame?: boolean;
}

export interface AppAdvisorDockResult {
  state: AppAdvisorWindowState;
  /** The still frame, when one was asked for and could be taken. */
  frame?: string;
}

/**
 * Early access: the command-line switch that gives App Advisor's page the
 * layout to render first, before it can ask the main process, so its first
 * frame is already in the layout it opens in.
 */
export const APP_ADVISOR_INITIAL_LAYOUT_SWITCH = '--canopy-app-advisor-layout';

/** The {@link APP_ADVISOR_INITIAL_LAYOUT_SWITCH} argument for `layout`. */
export function appAdvisorInitialLayoutArgument(
  layout: AppAdvisorWindowLayout,
): string {
  return `${APP_ADVISOR_INITIAL_LAYOUT_SWITCH}=${layout}`;
}

/** The layout an {@link APP_ADVISOR_INITIAL_LAYOUT_SWITCH} in `argv` gives. */
export function readAppAdvisorInitialLayout(
  argv: readonly string[],
): AppAdvisorWindowLayout | undefined {
  for (const layout of ['floating', 'full', 'docked'] as const) {
    if (argv.includes(appAdvisorInitialLayoutArgument(layout))) return layout;
  }
  return undefined;
}

/**
 * The floating App Advisor panel's size at 100% interface scale, in CSS px.
 * The user resizes it from its top and left edges, within
 * {@link APP_ADVISOR_FLOATING_SIZE_LIMITS}.
 */
export interface AppAdvisorFloatingSize {
  width: number;
  height: number;
}

/** How small and how large the floating App Advisor panel can be dragged. */
export const APP_ADVISOR_FLOATING_SIZE_LIMITS = {
  minWidth: 360,
  minHeight: 400,
  maxWidth: 640,
  maxHeight: 960,
} as const;

/** The floating panel's size until the user resizes it. */
export const APP_ADVISOR_FLOATING_DEFAULT_SIZE: AppAdvisorFloatingSize = {
  width: 400,
  height: 640,
};

/** Clamps a requested floating panel size to the allowed range. */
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

/** A saved project named as a Bot message's context (BOTS-09, P2). */
export interface AppAdvisorBotContextProject {
  projectId: string;
  name: string;
}

export interface AppAdvisorWindowOpenRequest {
  /**
   * The Bot to show (BOTS-09: one renderer hosts every Bot). A custom Bot
   * opens on its Primary chat, or on the `chatId` or `workEntryId` of its
   * own workspace (CAN-8614); main refuses it while the Bot is unknown,
   * archived or deleted or the Bots Labs experiment is off, and refuses it
   * beside any other field below that names the default Bot's chats or
   * entries. Absent, `chatId` and `workEntryId` name the default Bot's
   * chats and entries and show the default Bot. With `openSettings`, it
   * names the Bot whose settings open and the window keeps the Bot it shows
   * (CAN-7405).
   */
  botId?: string;
  /**
   * The project row a custom Bot was opened from (BOTS-09, P2). Requires a
   * custom `botId`. The Bot's composer shows it as a removable project chip
   * that adds the project as hidden context to the next message only. Main
   * drops it when it does not name a saved project.
   */
  contextProjectId?: string;
  chatId?: string;
  /** Reveal this managed delegate beside its live parent chat. Requires chatId. */
  delegationId?: string;
  /**
   * Show the window in this layout (Expand asks for `full`). Absent keeps a
   * visible window's layout and opens a hidden one floating under early
   * access; without early access the window is always `full`.
   */
  layout?: AppAdvisorWindowLayout;
  /** Focus this user-authored turn after selecting `chatId`. */
  userMessageId?: string;
  /** Start a new Work Entry once the window is ready (the docked page's New chat). */
  newWorkEntry?: boolean;
  /**
   * Open a Bot's settings once the window is ready: those of `botId`, or of
   * the Bot the window shows when the request names none. Never changes
   * the Bot the window shows.
   */
  openSettings?: boolean;
  /**
   * Select this Work Entry once the window is ready (e.g. revealing the
   * destination of an archived-container restore initiated elsewhere).
   */
  workEntryId?: string;
  /**
   * Open the archived-container viewer in the App Advisor window. The
   * viewer's Zustand state lives in the popout renderer, so cross-window
   * entry points (Cmd+K, `archived.open`) must route through this request
   * instead of mutating their own store instance.
   */
  archivedContainer?: {
    containerId: string;
    tab?: ArchivedContainerViewerTab;
    chatId?: string;
    planId?: string;
  };
  /**
   * Open the App Advisor renderer's "Archived and deleted" overview. The
   * optional flag asks that renderer to load Deleted items and open the
   * user-owned Empty trash confirmation; it never confirms deletion.
   */
  archivedOverview?: {
    openEmptyTrashConfirmation?: boolean;
    /** Correlates a destructive-confirmation request with the popout result. */
    requestId?: string;
  };
  /**
   * Archive this Orchestrator Work Entry in the Bot renderer, whose store
   * owns its chats (CAN-9018): the main sidebar's Archive on an Orchestrator
   * chat row. Use with `ensureWindow`, which never shows the window. Main
   * refuses it for an entry not listed and beside a custom `botId`.
   */
  archiveWorkEntryId?: string;
  focusComposer?: boolean;
  focus?: boolean;
  /**
   * The open is driven by an agent or automation rather than a user action.
   * The window is made visible without taking OS focus (`showInactive()`),
   * and `focus` only raises it when one of this app's windows already has
   * OS focus, so background work never steals the foreground from another
   * application (CAN-1993).
   */
  background?: boolean;
  quickPrompt?: string;
  quickPromptFileReferences?: FileReference[];
  quickPromptPlanMode?: boolean;
  quickPromptTitle?: string;
  quickPromptChatId?: string;
  /**
   * Existing App Advisor Work Entry that receives the quick prompt's new chat.
   * Absent creates a Work Entry for the prompt.
   */
  quickPromptWorkEntryId?: string;
  /**
   * Sidebar group (by name) the quick prompt's newly created Work Entry joins;
   * reuses a same-named group or creates one. Ignored with
   * `quickPromptWorkEntryId`.
   */
  quickPromptSidebarGroupName?: string;
  /** Pre-assigned user turn id for callers that need an exact deep link. */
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
}

/**
 * Live lifecycle snapshot of the standalone App Advisor `BrowserWindow`.
 *
 * Both renderers must treat the main-process broadcast as the authoritative
 * source for "is the App Advisor visible to the user." Do not substitute
 * `document.hasFocus()` or DOM `visibilitychange` for these fields.
 */
export interface AppAdvisorWindowState {
  /**
   * True when the App Advisor BrowserWindow is visible to the user.
   * False means hidden or not created. A hidden window may still exist and
   * keep App Advisor renderer/session state alive.
   */
  open: boolean;
  focused: boolean;
  /** The window's current layout. Absent reads as `full`. */
  layout?: AppAdvisorWindowLayout;
  /** The floating panel's size. Absent reads as the default size. */
  floatingSize?: AppAdvisorFloatingSize;
  /**
   * Early access: the floating panel is minimized to its bubble in the main
   * window, which reopens it. Absent reads as false.
   */
  minimized?: boolean;
  /**
   * A main window exists with its page up. On macOS it can close while App
   * Advisor keeps running, and its page can crash or reload; then App Advisor
   * raises its own chat notifications, which the main window otherwise
   * mirrors. Absent reads as true.
   */
  mainWindowOpen?: boolean;
  /**
   * The Bot renderer's page has started and takes commands, so its chat
   * shows. False while the view is missing, created or reloading; the main
   * window shows a Bot as opening until then (CAN-8917). Absent reads as
   * true: a host that does not track it (a Remote Control surface) never
   * shows a Bot as opening.
   */
  rendererReady?: boolean;
}

/** How App Advisor closes. */
export interface AppAdvisorWindowCloseOptions {
  /**
   * Early access: minimize the floating panel to its bubble in the main
   * window instead of closing it outright.
   */
  readonly minimize?: boolean;
  /**
   * Close only while the page is docked in the main window (CAN-9059: Back).
   * Main checks its own placement at the close and otherwise does nothing,
   * so a stale renderer never hides a floating panel or separate window
   * opened meanwhile.
   */
  readonly onlyIfDocked?: boolean;
}

/** Main's reply to a close request. */
export interface AppAdvisorWindowCloseResult extends AppAdvisorWindowState {
  /**
   * Set only on the reply to `{ onlyIfDocked: true }` (CAN-9059: Back):
   * `closed` when this request hid the docked page, `refused` when main
   * changed nothing because the page was not docked (already hidden, or
   * showing as the floating panel or separate window).
   */
  readonly dockOnlyClose?: 'closed' | 'refused';
}

/** The kind of event an App Advisor watcher waits for; see `AgentWatcherTriggerType`. */
export type AppAdvisorWatcherTriggerType = AgentWatcherTriggerType;

/**
 * Lifecycle status of an App Advisor watcher, as observed by the main-process
 * scheduler. Renderer surfaces only display `active` and `delivery_failed`
 * rows; `firing` is a transient internal state captured while the scheduler
 * is mid-flight, and `fired` watchers remain persisted for diagnostics but
 * never appear in renderer snapshots.
 */
export type AppAdvisorWatcherStatus =
  | 'active'
  | 'firing'
  | 'fired'
  | 'delivery_failed';

/** Inline watcher metadata for automation runs, without pipeline-only filters. */
export type AppAdvisorInlineAutomationWatcherSetup = Omit<
  AppAdvisorInlineWatcherSetup,
  'terminalStatuses'
>;

/**
 * Closed union describing the resource an App Advisor watcher monitors. The
 * `kind` discriminator selects which other fields are required. Backend
 * code constructs watchers from {@link SetupAppAdvisorWatchersInput} payloads;
 * renderer code receives them embedded in {@link AppAdvisorWatcherSummary}.
 *
 * Notes on each variant:
 *  - `worktree_chat`: required `projectId`/`worktreeId`/`chatId` reference a
 *    worktree-scoped chat tab. Optional display fields are server-captured so
 *    renderer surfaces can avoid showing raw ids. Optional `turnUserMessageId`
 *    binds the watcher to the turn of that user message: a completion stamped
 *    with another turn's id does not fire it.
 *  - `standalone_chat`: required `projectId`/`chatId` reference a standalone
 *    chat under a standalone chat project. Optional display fields are
 *    server-captured so renderer surfaces can avoid showing raw ids. Optional
 *    `turnUserMessageId` binds it the same way.
 *  - `worktree_chat_scope`: required `projectId`/`worktreeId` reference a
 *    worktree whose future newly-started chats should be watched.
 *  - `standalone_chat_project`: required `projectId` references a standalone
 *    chat project whose future newly-started chats should be watched.
 *  - `worktree_pipeline`: pipeline-execution scope is optional — callers may
 *    pin a specific `executionId` (one-shot), narrow by `pipelineId`/`pipelineName`,
 *    or constrain the firing terminal status set via `terminalStatuses`.
 *    When `terminalStatuses` is omitted, backend matching defaults to firing
 *    on any terminal status. Pipeline pause notifications are also delivered
 *    and leave the watcher active. Optional display fields are server-captured
 *    so renderer surfaces can avoid showing raw ids.
 *  - `worktree_hook`: required `projectId`/`worktreeId` plus `triggerName`
 *    watch a worktree hook trigger. Optional `hookKey` or `scope`/`repoId`
 *    narrow matching to one configured hook entry. When omitted, any hook
 *    scope for that trigger in the worktree matches.
 *  - `automation`: required `automationId` references a scheduled activity.
 *    Automations are global to the user, so the target carries no
 *    project/worktree scope. `automationName` is server-captured for display.
 */
export type AppAdvisorWatcherTarget =
  | LocalWatcherTarget
  | {
      kind: 'worktree_chat';
      projectId: string;
      worktreeId: string;
      chatId: string;
      turnUserMessageId?: string;
      workspaceName?: string;
      worktreeBranchName?: string;
      chatTitle?: string;
      chatDescription?: string;
      providerType?: AgentProviderType;
      model?: ChatModel;
    }
  | {
      kind: 'standalone_chat';
      projectId: string;
      chatId: string;
      turnUserMessageId?: string;
      projectName?: string;
      chatTitle?: string;
      chatDescription?: string;
      providerType?: AgentProviderType;
      model?: ChatModel;
    }
  | {
      kind: 'worktree_chat_scope';
      projectId: string;
      worktreeId: string;
      workspaceName?: string;
      worktreeBranchName?: string;
    }
  | {
      kind: 'standalone_chat_project';
      projectId: string;
      projectName?: string;
    }
  | {
      kind: 'worktree_pipeline';
      projectId: string;
      worktreeId: string;
      executionId?: string;
      pipelineId?: string;
      /**
       * Cloud runs (CAN-6391): the cloud run `executionId` names, or the
       * cloud runs of the project's owner that start after the watcher is
       * armed. Omitted: runs on this computer, in this worktree.
       */
      runOn?: 'cloud';
      workspaceName?: string;
      worktreeBranchName?: string;
      pipelineName?: string;
      pipelineDescription?: string;
      executionStatus?: string;
      executionStartedAt?: string;
      terminalStatuses?: AppAdvisorPipelineTerminalStatus[];
    }
  | {
      kind: 'worktree_hook';
      projectId: string;
      worktreeId: string;
      triggerName: HookTriggerName;
      hookKey?: string;
      scope?: HookScope;
      repoId?: string;
      repoName?: string;
      workspaceName?: string;
      worktreeBranchName?: string;
      hookLabel?: string;
    }
  | {
      kind: 'automation';
      automationId: string;
      automationName?: string;
    }
  | {
      /**
       * A grouped GitHub Actions workflow-run watcher. Created exclusively via
       * the `WatchGitHubItems` tool (never `setup_watchers`). `notifyOn` is the
       * normalized filter (the `"any"` alias has been expanded to the complete
       * enum) and applies to every item.
       *
       * Contract constraints (enforced by the backend on write, relied on by
       * the frontend on read): `display.sample` persists at most five entries;
       * `display.repositories` is unique, sorted, and capped to the
       * repositories represented by the 20-item limit.
       */
      kind: 'github_workflow_runs';
      items: GitHubWatchItem[];
      notifyOn: {
        statuses: GitHubWorkflowRunIntermediateStatus[];
        conclusions: GitHubWorkflowRunConclusion[];
        jobConclusions: GitHubWorkflowJobConclusion[];
      };
      display: {
        repositories: string[];
        sample: Array<{
          repository: string;
          runId: string;
          runAttempt: number;
          workflowName?: string;
          runNumber?: number;
        }>;
      };
    }
  | {
      /**
       * A grouped pull request watcher created via `WatchGitHubItems`. Every
       * item notifies on merge, close without merging, and removal from the
       * merge queue; `notifyOn` adds queue entry and phase changes and is
       * written only when it differs from that default. Same `display`
       * bounds as `github_workflow_runs`.
       */
      kind: 'github_pull_requests';
      items: GitHubPullRequestTarget[];
      notifyOn?: GitHubPullRequestNotificationSelection;
      display: {
        repositories: string[];
        sample: Array<{
          repository: string;
          number: number;
          title?: string;
        }>;
      };
    };

/**
 * The managed delegate that created a watcher and receives its notifications.
 * `description` and `depth` are absent for watchers created before they were
 * recorded.
 */
export interface AppAdvisorWatcherOwnerDelegate {
  delegationId: string;
  description?: string;
  /** Direct children of the chat are depth 1. */
  depth?: number;
}

/**
 * Backend-only durable runtime state for an `automation_run` watcher. Records
 * the dispatched work of a successful automation run so the watcher can fire
 * on that work's completion. Persisting the correlation in the watchers file
 * lets it survive an app restart; on restart the service resolves stale
 * correlations by firing the watcher with an explicit notice instead of
 * silently stranding it.
 */
export type AppAdvisorAutomationRunRuntimeState = {
  kind: 'automation_run';
  pendingCorrelation: {
    runId: string;
    activityName: string;
    manual: boolean;
    recordedAt: string;
    /** Dispatched chat to correlate with a future chat terminal event. */
    chat?: {
      scope: 'worktree' | 'standalone';
      projectId: string;
      worktreeId?: string;
      chatId: string;
      /**
       * When set, only a terminal event whose payload carries this
       * `canopy_turn_user_message_id` matches — a run_now dispatch can queue
       * behind an already-active turn whose completion must not consume the
       * watcher. Events without the payload field fall back to chat-identity
       * matching so providers that do not stamp turn ids cannot strand it.
       */
      turnUserMessageId?: string;
    };
    /** Dispatched pipeline execution to correlate with its terminal event. */
    pipelineExecutionId?: string;
  };
};

/**
 * Backend-only durable runtime state for a `github_workflow_runs` watcher.
 *
 * **Contract rule (must-not-cross-the-boundary):** this type is declared here
 * but only the main process reads/writes it. It must **not** appear in
 * {@link AppAdvisorWatcherSummary}, renderer IPC, {@link SearchAppAdvisorWatchersResult},
 * {@link SetupAppAdvisorWatchersInput}, or any `WatchGitHubItems` response. The
 * observation/scheduling/delivery behavior that populates it lives in the
 * backend plan. The only renderer-visible derivative is the bounded
 * {@link AppAdvisorWatcherSummary.githubProgress} projection (last run
 * snapshot plus job cursors per item), which the same way `localProgress`
 * does for local watchers — never the queued events, outbox, or retry state.
 */
export type AppAdvisorGitHubWatcherRuntimeState = {
  kind: 'github_workflow_runs';
  items: Array<{
    key: string;
    runAttempt: number;
    last: GitHubWorkflowRunSnapshot;
    /**
     * Bounded job cursors for the pinned attempt. Read for every watcher so
     * the chat card can show per-job progress; absent only on rows persisted
     * before job observation became unconditional.
     */
    jobs?: GitHubWorkflowJobSnapshot[];
    /**
     * The run's declared job graph, read once from the workflow files pinned
     * by `last.definitionSource`. Best-effort: absent until a read succeeds.
     */
    definition?: GitHubWorkflowDefinitionGraph;
    settledAt?: string;
  }>;
  queuedEvents?: GitHubWorkflowWatcherEvent[];
  /** Retire after the final queued event batch is acknowledged. */
  consumeAfterQueuedDeliveries?: boolean;
  /**
   * When the desktop GitHub broker said it will read this watcher's runs
   * again after a rate limit or quota reserve held them back. Cleared by the
   * next successful read.
   */
  rateLimitedUntil?: string;
  pendingDelivery?: {
    eventId: string;
    observedAt: string;
    consumeAfterDelivery: boolean;
    attempts: number;
    nextAttemptAt: string;
  } & (
    | {
        events: GitHubWorkflowWatcherEvent[];
        transitions?: never;
      }
    | {
        /** Legacy pre-job-event outbox shape, normalized on read. */
        transitions: GitHubWorkflowRunTransition[];
        events?: never;
      }
  );
};

/**
 * Backend-only durable runtime state for a `github_pull_requests` watcher.
 * Same boundary rule as {@link AppAdvisorGitHubWatcherRuntimeState}. Items
 * settle independently; the watcher is consumed only after every item's
 * terminal event has been delivered.
 */
export type AppAdvisorGitHubPullRequestWatcherRuntimeState = {
  kind: 'github_pull_requests';
  items: Array<{
    /** `owner/repository#number`. */
    key: string;
    last: GitHubPullRequestSnapshot;
    settledAt?: string;
    settledAs?: 'merged' | 'closed';
    /** Merge queue timeline position already interpreted. */
    queueCursor?: PrMergeQueueCursor;
    /** A queue exit held for one more sample before it is reported. */
    queuePendingExit?: PrMergeQueuePendingExit;
    /** Set once an unrecoverable history gap was reported; cleared on recovery. */
    queueHistoryGapSince?: string;
  }>;
  queuedEvents?: GitHubPullRequestWatcherEvent[];
  consumeAfterQueuedDeliveries?: boolean;
  /** Same as {@link AppAdvisorGitHubWatcherRuntimeState.rateLimitedUntil}. */
  rateLimitedUntil?: string;
  /**
   * Set when a pull request became inaccessible in the same cycle that
   * siblings settled: their queued events are delivered first, then the
   * watcher fails with this source error instead of firing.
   */
  sourceFailure?: string;
  pendingDelivery?: {
    eventId: string;
    observedAt: string;
    consumeAfterDelivery: boolean;
    attempts: number;
    nextAttemptAt: string;
    events: GitHubPullRequestWatcherEvent[];
  };
};

/**
 * Union of all backend-only watcher runtime states, discriminated by `kind`.
 * See the contract rule on {@link AppAdvisorGitHubWatcherRuntimeState}: no
 * variant may cross the renderer IPC or provider boundary.
 */
export type AppAdvisorWatcherRuntimeState =
  | LocalWatcherRuntimeState
  | AppAdvisorGitHubWatcherRuntimeState
  | AppAdvisorGitHubPullRequestWatcherRuntimeState
  | AppAdvisorAutomationRunRuntimeState;

/**
 * Canonical persisted record for a single App Advisor watcher. The
 * main-process scheduler is the owner; renderer consumers receive a slimmer
 * {@link AppAdvisorWatcherSummary} via the IPC bridge.
 *
 * `dedupeKey` is computed deterministically by the backend from the watcher's
 * trigger + target. The renderer must treat it as opaque — never derive it
 * client-side. `createdByToolUseId` is never sent to providers or the
 * renderer. Its presence records agent-created provenance for the scoped
 * `DeleteWatchers` provider tool; the opaque value itself is diagnostic and
 * is not used as an ownership identity.
 *
 * `runtimeState` and `failureKind` are backend-only: they are declared here so
 * the persistence layer is typed, but never cross the IPC boundary.
 * `failureKind` surfaces to the UI only as a status label (frontend plan).
 * The watcher file/record `version` stays `1`; these GitHub target/runtime
 * fields are an additive change that keeps existing records readable.
 */
export interface AppAdvisorWatcher {
  /** Inherited from the source, never current navigation. */
  executionContext?: string;
  version: 1;
  id: string;
  trigger: AppAdvisorWatcherTriggerType;
  status: AppAdvisorWatcherStatus;
  label: string;
  target: AppAdvisorWatcherTarget;
  destination: AppAdvisorWatcherDestination;
  followUpInstruction?: string;
  createdAt: string;
  updatedAt: string;
  firedAt?: string;
  deliveryError?: string;
  dedupeKey: string;
  createdByToolUseId?: string;
  /** Backend-only durable local delivery, retried with the same id after restart. */
  pendingLocalDelivery?: {
    deliveryId: string;
    text: string;
    hiddenContextText: string;
    firedKind: string;
    consume: boolean;
    pipelineTransitionKey?: string;
    pipelineExecutionId?: string;
    /**
     * The owner a cloud run was recorded with when the queued notice was
     * observed (CAN-6391): its delivery is authorized as that owner's, not
     * as whoever owns the project when it is retried.
     */
    cloudRunOwner?: string;
    /**
     * Set when the queued message is an App Advisor prompt automation run, so
     * a retry stays gated by project-agent access even if the automation's
     * action changes before delivery.
     */
    appAdvisorPrompt?: true;
  };
  /** Last acknowledged pause per execution. Prevents startup from repeating it. */
  observedPipelinePauses?: Record<string, string>;
  /** Backend-only scope whose path and environment were approved to execute. */
  executionScope?: {
    projectId: string;
    worktreeId: string;
    /** Immutable persisted identity; prevents delete/recreate reuse. */
    createdAt: string;
  };
  /** Backend-only. Never serialized to the renderer or providers. */
  runtimeState?: AppAdvisorWatcherRuntimeState;
  /** Backend-only. Surfaces to the UI only as a status label. */
  failureKind?: 'delivery' | 'source';
}

/**
 * Renderer-facing projection of {@link AppAdvisorWatcher}. The summary omits
 * fields the renderer should not consume (e.g. `dedupeKey`, `updatedAt`,
 * `createdByToolUseId`) and is the payload of both
 * {@link AppAdvisorApi.listWatchers} and {@link AppAdvisorApi.onWatchersChanged}.
 *
 * Renderer code should treat the visible status set as `active | delivery_failed`;
 * the `firing` and `fired` variants of {@link AppAdvisorWatcherStatus} are
 * filtered out by the backend before broadcast.
 *
 * `failureKind` is the only piece of {@link AppAdvisorWatcher}'s backend-only
 * failure state that crosses to the renderer, and it surfaces solely as a
 * status label (see the frontend plan): `delivery` → `Delivery failed`,
 * `source` → `Source unavailable`. The runtime state (`runtimeState`) never
 * crosses this boundary.
 */
export type ChatWatcherAvailability =
  | 'owner_boundary'
  | 'advisor_access_disabled'
  | 'migration_required'
  | 'runtime_unavailable';

export type ChatWatcherHeldOutcome = {
  outcome: 'held';
  reason: ChatWatcherAvailability;
};

/** Public target kind of a canonical chat watcher (catalog and projections). */
export type PublicChatWatcherTargetKind =
  | 'project_task_chat'
  | 'project_chat_scope'
  | 'bot_task_chat'
  | 'bot_chat_scope';

export interface AppAdvisorWatcherSummary {
  /** Computed access availability; never stored in the watcher record. */
  availability?: ChatWatcherAvailability;
  /**
   * Canonical address of a chat watcher's target, for Advisor `watcher.list`
   * and `watcher.get`. Present only when the target is currently authorized;
   * omitted with any unavailable `availability`.
   */
  canonicalTarget?:
    | { projectId: string; taskId?: string; chatId?: string }
    | { botId: string; taskId?: string; chatId?: string };
  localProgress?: {
    attempts: number;
    nextAttemptAt: string;
    outcome?: 'success' | 'failure';
    reason?: string;
  };
  id: string;
  trigger: AppAdvisorWatcherTriggerType;
  status: AppAdvisorWatcherStatus;
  label: string;
  target: AppAdvisorWatcherTarget;
  destination: AppAdvisorWatcherDestination;
  /**
   * Set when a managed delegate created the watcher. `destination` still names
   * the delegate's root chat, which lists the watcher.
   */
  ownerDelegate?: AppAdvisorWatcherOwnerDelegate;
  followUpInstruction?: string;
  createdAt: string;
  /** Terminal transition time, present in completed-history projections. */
  completedAt?: string;
  firedAt?: string;
  deliveryError?: string;
  /**
   * Distinguishes a delivery failure (the watcher fired but the subscribing
   * chat could not be notified) from a source failure (the watched resource
   * became inaccessible). Populated by the main process for
   * `github_workflow_runs` watchers; surfaces to the UI only as a status
   * label. Absent for every watcher without a classified failure.
   */
  failureKind?: 'delivery' | 'source';
  /**
   * Bounded per-run progress for `github_workflow_runs` watchers: the last
   * observed run state and, when the watcher follows job completions, the job
   * cursors. Derived from the backend-only runtime state on every summary so
   * the chat Agent activity card mirrors the watcher's own polling without an
   * extra GitHub request. Absent for every other watcher kind.
   */
  githubProgress?: {
    runs: GitHubWorkflowRunWatchProgress[];
  };
  /**
   * Each watched pull request's last snapshot, for `github_pull_requests`
   * watchers: the background drawer lists them from this. Absent for every
   * other watcher kind.
   */
  githubPullRequestProgress?: {
    pullRequests: GitHubPullRequestWatchProgress[];
  };
  /**
   * Set while a GitHub watcher's reads are held back by a GitHub rate limit
   * or the desktop quota reserve: the ISO time polling resumes. The watcher
   * stays active; the next successful read clears it.
   */
  githubRateLimitedUntil?: string;
}

/**
 * Input for the `app_advisor_search_watchers` provider tool.
 *
 * Returned via the backend's tool runtime (never directly over IPC). The
 * caller-supplied `activeWatchers` argument lives outside this shape — see
 * {@link searchAppAdvisorWatchers} — because the active watcher list is
 * sourced server-side, not from the model.
 */
export interface SearchAppAdvisorWatchersInput {
  query?: string;
  trigger?: AppAdvisorWatcherTriggerType;
  includeActive?: boolean;
  limit?: number;
  /**
   * Selects how much per-row detail the catalog/active projection returns.
   * Defaults to `"minimal"`. `"standard"` adds usage guidance and hook-trigger
   * details. The projection *implementation* (which fields each level emits)
   * lives in the backend plan; this field is the contract.
   */
  detailLevel?: 'minimal' | 'standard';
  /**
   * Instance paging, independent of the catalog `limit`. 1–200, default 50.
   */
  activePageSize?: number;
  /** Opaque cursor from a previous `activeNextCursor` for the same filters. */
  activeCursor?: string;
  /** Searches visible instances by label, ID and target IDs. At most 500 characters. */
  activeQuery?: string;
  /** Instance target filters. A project filter and a bot filter cannot be combined. */
  targetProjectId?: string;
  targetBotId?: string;
  targetTaskId?: string;
  targetChatId?: string;
}

/**
 * Canonical identity of a pipeline or hook watcher's target in SearchWatchers
 * instance rows, returned only to the watcher's own recipient. Chat watchers
 * carry their canonical chat target instead. A cowork project pipeline has no
 * task.
 */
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

/** The provider tool a watcher trigger is created through; see `AgentWatcherSetupTool`. */
export type AppAdvisorWatcherSetupTool = AgentWatcherSetupTool;

export interface HookWatcherTriggerCatalogEntry {
  /** Value to pass as `target.triggerName` for a worktree_hook watcher. */
  triggerName: HookTriggerName;
  /** Human-readable hook trigger label. */
  title: string;
  /** Example configured hook keys for pause/resume actions. */
  hookKeyExamples: {
    project: string;
    workspaceRoot: string;
    workspaceRepoPattern: string;
  };
  /** Minimal target fragment that can be copied into setup_watchers. */
  setupTarget: {
    triggerName: HookTriggerName;
  };
  /** Search/discovery terms used to rank hook triggers for watcher queries. */
  keywords: string[];
}

/**
 * Input for the `app_advisor_setup_watchers` provider tool.
 *
 * Transport contract:
 *  - Deliberately omits destination/session/chat-id/request-id fields. The
 *    destination is captured by the main-process runtime when the tool call
 *    is dispatched, never from the model.
 *  - `allowDuplicate` opts a single watcher in to bypass the backend's
 *    dedupe-by-(trigger+target) guard. Defaults to `false`.
 *  - `armForNextCompletion` is setup-only and valid only for chat-completion
 *    triggers. It permits an idle chat target without changing the persisted
 *    one-shot watcher contract.
 *
 * Adding any destination/session/chat-id/request-id field to this interface
 * is a cannot-ship contract violation.
 */
export interface SetupAppAdvisorWatchersInput {
  watchers: Array<{
    trigger: AppAdvisorWatcherTriggerType;
    label?: string;
    target: AppAdvisorWatcherTarget;
    followUpInstruction?: string;
    allowDuplicate?: boolean;
    /** Allow an idle chat target and fire on its next completed turn. */
    armForNextCompletion?: boolean;
  }>;
}

/**
 * Response shape of the `app_advisor_search_watchers` provider tool. Returns
 * the catalog of supported watcher triggers (optionally scored against the
 * caller's query) plus, when `includeActive` is `true` or omitted, the
 * caller-supplied active watcher list verbatim.
 */
export interface SearchAppAdvisorWatchersResult {
  catalog: Array<{
    trigger: AppAdvisorWatcherTriggerType;
    title: string;
    targetKind: AppAdvisorWatcherTarget['kind'] | PublicChatWatcherTargetKind;
    /**
     * The tool this trigger is created through. Present on **every** catalog
     * result so discovery never implies `setup_watchers` accepts GitHub
     * targets.
     */
    setupTool: AppAdvisorWatcherSetupTool;
    requiredFields: string[];
    optionalFields: string[];
    /** Optional watcher-entry fields that are siblings of `target`. */
    optionalEntryFields: string[];
    /**
     * Only emitted at `detailLevel: "standard"`; omitted from the minimal
     * catalog projection (the projection implementation lives in the backend
     * plan).
     */
    usageGuidance?: string;
    hookTriggers?: HookWatcherTriggerCatalogEntry[];
    score: number;
  }>;
  activeWatchers: AppAdvisorWatcherSearchSummary[];
  /** Instance rows returned on this page. */
  activeReturned?: number;
  /** Visible instances matching the instance filters across all pages. */
  activeTotalMatches?: number;
  /** Cursor for the next instance page; absent on the last page. */
  activeNextCursor?: string;
}

/** Bounded provider projection used by SearchWatchers (never renderer IPC). */
export interface AppAdvisorWatcherSearchSummary {
  /** Computed access availability, retained in the bounded agent projection. */
  availability?: ChatWatcherAvailability;
  id: string;
  trigger: AppAdvisorWatcherTriggerType;
  status: AppAdvisorWatcherStatus;
  label: string;
  targetKind: AppAdvisorWatcherTarget['kind'];
  /** Pipeline and hook identity; see {@link WatcherSearchTarget}. */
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
  /**
   * ISO time a GitHub watcher resumes polling after a rate limit. Present
   * only while it is paused; the watcher stays active meanwhile.
   */
  rateLimitedUntil?: string;
}

/**
 * Response shape of the `app_advisor_setup_watchers` provider tool. On
 * success returns a per-input result entry; on failure returns the human
 * readable `error` plus the index of the offending watcher (when known) so
 * the caller can surface the error inline.
 */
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

/**
 * Input for the scoped `DeleteWatchers` provider tool. Destination and
 * ownership are captured by the backend; callers may provide watcher ids
 * only.
 */
export interface DeleteWatchersInput {
  watcherIds: string[];
}

export type DeleteWatcherStatus = 'deleted' | 'not_found' | 'busy';

/** Compact, input-ordered result for a `DeleteWatchers` call. */
export interface DeleteWatchersResult {
  ok: true;
  results: Array<{
    watcherId: string;
    status: DeleteWatcherStatus;
  }>;
}

/**
 * One-way main → renderer command nudges delivered to the App Advisor
 * renderer over `IPC_CHANNELS.appAdvisorWindowCommand`.
 *
 * `select_chat` and `focus_composer` are idempotent nudges. The
 * `send_quick_prompt` command is intentionally non-idempotent: every delivered
 * command should create/send exactly one prompt. The main process queues
 * commands in memory and flushes them after the App Advisor window's
 * `did-finish-load`; `select_chat` commands are coalesced so only the latest
 * selection is delivered, while prompt-send commands are not coalesced.
 *
 * A fired watcher is not a window command here: main delivers it straight
 * into the App Advisor chat's queue.
 */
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

/** Start a new Work Entry (the docked page's New chat). */
export interface AppAdvisorNewEntryCommand {
  type: 'new_entry';
}

export type AppAdvisorWindowCommand =
  | AppAdvisorSelectChatCommand
  | AppAdvisorSelectEntryCommand
  /** Show this Bot in the one Bot renderer (BOTS-09); main admitted it. */
  | {
      type: 'select_bot';
      botId: BotId;
      /** The project chip for the Bot's composer, resolved by main. */
      contextProject?: AppAdvisorBotContextProject;
      /**
       * A custom Bot's own chat or Task to open instead of its Primary
       * (CAN-8614), or a new Task of that Bot (CAN-8682). Main resolved a
       * chat or Task in that Bot's workspace. It rides on this command
       * because a newer selection replaces every held one.
       */
      select?:
        | AppAdvisorSelectChatCommand
        | AppAdvisorSelectEntryCommand
        | AppAdvisorNewEntryCommand;
    }
  | {
      type: 'open_archived_container';
      containerId: string;
      tab?: ArchivedContainerViewerTab;
      chatId?: string;
      planId?: string;
    }
  | {
      type: 'open_archived_overview';
      openEmptyTrashConfirmation?: boolean;
      requestId?: string;
    }
  | { type: 'focus_composer' }
  | AppAdvisorNewEntryCommand
  /**
   * Archive this Orchestrator chat in this renderer, the single writer of
   * its chats, so its open chat falls back like an archive from its own
   * page (CAN-9018). Main checked it is listed. Keeps the Bot shown.
   */
  | { type: 'archive_entry'; entryId: string }
  /**
   * Open a Bot's settings: those of `botId` (main admitted it), or of the
   * Bot the window shows when absent. The window keeps the Bot it shows.
   */
  | { type: 'open_settings'; botId?: BotId }
  | {
      type: 'send_quick_prompt';
      text: string;
      fileReferences?: FileReference[];
      planMode?: boolean;
      title?: string;
      chatId?: string;
      userMessageId?: string;
      /**
       * Work Entry that receives the prompt: one created by the main process
       * specifically for it, or an existing entry the caller targeted. Or,
       * with Bots on, the Orchestrator's Primary scope `home`, where the
       * prompt opens a new tab beside the Primary (CAN-9023).
       */
      entryId: string;
      /** Whether a failed send should remove that newly created entry. */
      removeEntryOnFailure: boolean;
      /** Replace the starter empty chat only when this command created its entry. */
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

/**
 * Main → renderer push telling the desktop chat store to apply a composer
 * control change that originated from a connected Portal browser
 * (`portal.chat.set_*`, CAN-1217). The renderer applies the SAME store action a
 * desktop click would (`setModel` / `setThinkingLevel` / `setFastMode` /
 * `setPluginSelections`, or a compare-then-`togglePlanMode`), so the desktop UI
 * updates live and the committed canonical change re-projects back to the
 * portal. Targets a worktree chat; standalone/cowork composers stay local.
 */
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
    // CAN-1233: create a new empty worktree chat tab with the given `chatId`
    // (the portal `+` tab button). Unlike the composer setters, the target tab
    // does NOT yet exist — the renderer appends it (see App.tsx).
    (| { kind: 'create' }
      // Close an existing worktree chat tab (the portal tab close button). The
      // renderer drives its own `closeTab` (honoring the streaming/queued/
      // pending-plan guard), and the subsequent persist emits a `chat_summary`
      // removal delta so the portal evicts the tab.
      | { kind: 'close' }
      // Fork a worktree chat into a NEW tab, carrying the transcript up to (and
      // including) `forkAfterUserMessageId`. The renderer drives its own
      // `forkTab`, so the portal inherits the desktop's fork semantics —
      // provider-normalized model config and clamped thinking level included —
      // rather than reimplementing them (CAN-2527).
      | { kind: 'fork'; forkAfterUserMessageId?: string }
      // Branch a worktree chat into a NEW worktree, carrying the transcript up to
      // (and including) `forkAfterUserMessageId`. The renderer drives its own
      // `branchTab`, so the portal inherits the desktop's branch semantics — the
      // cloned tab and plan-approval state included — rather than reimplementing
      // them (CAN-2528).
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
  /**
   * A fired watcher for a terminal-backed Claude chat, whose terminal the
   * renderer drives. Main delivers every other watcher message straight into
   * the chat queue and sends no command. Every delivered command must be
   * accepted in order.
   */
  type: 'send_watcher_message';
  projectId: string;
  worktreeId: string;
  chatId: string;
  watcherId: string;
  /** Correlates the renderer acknowledgement with this exact delivery. */
  deliveryId: string;
  /**
   * Hidden provider-only watcher payload/instructions. The visible `text`
   * should stay user-safe and free of internal watcher details.
   */
  hiddenContextText?: string;
  text: string;
  /**
   * Short human-readable description of the watcher that fired (trigger kind
   * plus basic target info). The renderer threads this onto the resulting
   * chat message so the transcript can render the watcher-fired treatment.
   */
  watcherFired?: ChatWatcherFiredInfo;
};

/** A new workflow draft targeted at one Bot (CAN-7371). */
export interface AppAdvisorWorkflowDraftRequest {
  botId: string;
}

/**
 * Preload bridge surface for the renderer. Mirrors the IPC channels
 * declared under `IPC_CHANNELS.appAdvisor*`.
 */
export interface AppAdvisorApi {
  /** Open this computer's Settings → Approvals in the main window. */
  openApprovalsSettings(): Promise<void>;

  /**
   * Open a new workflow draft for this Bot in the main window, from the
   * Orchestrator window's Workflows panel (CAN-7371).
   */
  openWorkflowDraft(request: AppAdvisorWorkflowDraftRequest): Promise<void>;
  /** Main window only: a draft the Orchestrator window asked to open. */
  onWorkflowDraftOpen(
    callback: (request: AppAdvisorWorkflowDraftRequest) => void,
  ): () => void;

  /** Retrieve the current UI state envelope. */
  getState(): Promise<AppAdvisorUiStateEnvelope>;

  /** Load normalized workspace-local App Advisor settings. */
  settingsLoad(): Promise<AppAdvisorSettingsLoadResponse>;
  /** Save only mutable workspace-local settings and return the normalized value. */
  settingsSave(
    settings: AppAdvisorSettingsSaveRequest,
  ): Promise<AppAdvisorSettingsSaveResponse>;
  /** Subscribe to settings persisted by either desktop renderer or Portal. */
  onSettingsChanged(
    cb: (settings: AppAdvisorSettingsLoadResponse) => void,
  ): () => void;
  /** Load the complete App Advisor CLAUDE.md contents. */
  loadClaudeMd(): Promise<AppAdvisorClaudeMdLoadResponse>;
  /** Replace the complete App Advisor CLAUDE.md contents. */
  saveClaudeMd(
    request: AppAdvisorClaudeMdSaveRequest,
  ): Promise<AppAdvisorClaudeMdSaveResponse>;
  /** Report the separate renderer's latest sanitized workspace UI state. */
  reportWindowUiState(state: AppAdvisorWindowUiState): Promise<void>;
  /**
   * Subscribe to the latest sanitized popout state forwarded by main. This is
   * consumed by the main renderer's current-UI-state reporter.
   */
  onWindowUiStateChanged(
    cb: (state: AppAdvisorWindowUiState) => void,
  ): () => void;

  /**
   * User-visible variant of opening the App Advisor window. Creates the
   * `BrowserWindow` if missing, then shows, focuses, and raises it
   * (`moveTop` when available). Repeated calls are idempotent against an
   * existing window. Use this for explicit user or assistant intent.
   */
  openWindow(
    request?: AppAdvisorWindowOpenRequest,
  ): Promise<AppAdvisorWindowState>;
  /**
   * Hidden-safe create-only variant. Creates the `BrowserWindow` if
   * absent so the App Advisor renderer can subscribe to chat events, but
   * never shows or focuses an existing hidden window and never preempts a
   * user-driven hide. Programmatic / ambient flows (chat send, ambient
   * routing) must use this API; only explicit user/assistant intent uses
   * {@link openWindow}.
   */
  ensureWindow(
    request?: AppAdvisorWindowOpenRequest,
  ): Promise<AppAdvisorWindowState>;
  /**
   * Hide (do not destroy) the App Advisor window. Sessions and pending
   * state are preserved by the main process.
   */
  closeWindow(
    options?: AppAdvisorWindowCloseOptions,
  ): Promise<AppAdvisorWindowCloseResult>;
  /**
   * Intentionally stateful and not idempotent: if visible the window is
   * hidden; if hidden or missing the window is opened with the supplied
   * request (mirroring {@link openWindow} semantics).
   */
  toggleWindow(
    request?: AppAdvisorWindowOpenRequest,
  ): Promise<AppAdvisorWindowState>;
  /**
   * Synchronous read of live `BrowserWindow` state computed at call time.
   */
  getWindowState(): Promise<AppAdvisorWindowState>;
  /**
   * Early access: the layout App Advisor's own page renders until the main
   * process reports one, given when its page was made. Absent elsewhere.
   */
  readonly initialLayout?: AppAdvisorWindowLayout;
  /**
   * Signal that the standalone App Advisor renderer has mounted its
   * `onWindowCommand` listener. Main uses this to flush queued window
   * commands only after the receiving surface is subscribed.
   */
  markWindowRendererReady(): Promise<AppAdvisorWindowState>;
  /**
   * Resizes the floating panel (early access), clamped to
   * `APP_ADVISOR_FLOATING_SIZE_LIMITS` and to the main window.
   */
  setFloatingSize(size: AppAdvisorFloatingSize): Promise<AppAdvisorWindowState>;
  /**
   * Main window only: where the docked Orchestrator page goes (the content
   * area beside the sidebar), whether it may show, and optionally a still
   * frame of it to stand in while an overlay covers it.
   */
  setDock(request: AppAdvisorDockRequest): Promise<AppAdvisorDockResult>;
  /**
   * Subscribe to broadcast window-state envelopes. The main process emits
   * on the BrowserWindow `show`, `hide`, `focus`, `blur`, `minimize`, and
   * `restore` events. Returns a disposer that detaches the underlying
   * listener.
   */
  onWindowStateChanged(cb: (state: AppAdvisorWindowState) => void): () => void;
  /**
   * Subscribe to one-way main → renderer commands. `select_chat` and
   * `focus_composer` are idempotent nudges; `send_quick_prompt` is
   * non-idempotent and subscribers must preserve each delivery. Returns a
   * disposer that detaches the underlying listener.
   */
  onWindowCommand(cb: (command: AppAdvisorWindowCommand) => void): () => void;

  /**
   * Ask the main window to open one allowlisted artifact destination. The
   * preload bridge validates and strips the payload before it crosses IPC.
   */
  openAgentArtifact(
    request: AgentArtifactNavigationRequest,
  ): Promise<AgentArtifactNavigationResponse>;

  /** Route an App Advisor file tile through the existing scoped ShowFiles flow. */
  openTurnFile(request: OpenTurnFileRequest): Promise<ShowFilesRendererResult>;
  notifyTurnFileClosed(focusReturnId: string): Promise<void>;
  onTurnFileClosed(callback: (focusReturnId: string) => void): () => void;

  /**
   * Subscribe to renderer-tool requests forwarded from the main-process
   * tool runtime. Returns a disposer that detaches the underlying IPC
   * listener.
   */
  onToolRequest(
    cb: (request: AppAdvisorRendererToolRequest) => void,
  ): () => void;
  /** Subscribe to cancellation of an in-flight renderer-tool request. */
  onToolRequestCancelled?(
    cb: (cancellation: AppAdvisorRendererToolCancellation) => void,
  ): () => void;
  /** Complete a renderer-tool request begun by {@link onToolRequest}. */
  completeToolRequest(response: AppAdvisorRendererToolResponse): Promise<void>;
  /** Subscribe to broadcast UI state envelopes. */
  onStateChanged(cb: (state: AppAdvisorUiStateEnvelope) => void): () => void;

  /**
   * Snapshot the visible watcher set. When `destination` is supplied the
   * result is filtered to watchers whose full destination matches it. The
   * legacy `destinationChatId` filter is kept for old App Advisor-only callers
   * and matches by chat id. When omitted the backend returns all visible
   * watchers across destinations (same status filter applies). The renderer
   * must not derive this list locally — the main-process watcher service is
   * the source of truth.
   */
  listWatchers(request?: {
    destinationChatId?: string;
    destination?: AppAdvisorWatcherDestination;
  }): Promise<AppAdvisorWatcherSummary[]>;
  /**
   * Snapshot recent watcher fires: watchers whose status is `fired` or
   * `delivery_failed`, plus `firing` ones whose message is still being
   * delivered, newest first and capped by the backend. These records are
   * excluded from {@link listWatchers} (which only returns armed/failed-visible
   * watchers); this list exists so history surfaces (e.g. the workspace
   * Automations panel's Completed section, which skips `firing`) and chat run
   * cards can read fires without widening the visible-list contract.
   */
  listCompletedWatchers(): Promise<AppAdvisorWatcherSummary[]>;
  /**
   * Delete a watcher by id. Resolves with `{ ok: false, error }` for known
   * failure paths (e.g. unknown id, watcher already firing) rather than
   * throwing, so the renderer can surface the error inline.
   *
   * Accepts either a plain string watcher id (preserves existing behavior —
   * semantically `{ watcherId, notifySubscriber: false }`) or an
   * {@link AppAdvisorWatcherDeleteRequest} object so callers can opt into
   * the new notify-subscriber flow. The preload bridge normalizes both
   * argument shapes into a single
   * `{ watcherId, notifySubscriber }` payload before forwarding to
   * `IPC_CHANNELS.appAdvisorWatcherDelete`.
   */
  deleteWatcher(
    watcherIdOrRequest: string | AppAdvisorWatcherDeleteRequest,
  ): Promise<{ ok: true } | { ok: false; error: string }>;
  /**
   * Create a single watcher from a trusted UI gesture (the watcher modal's
   * "Add" action or the pipeline-run modal's recipient picker). The renderer
   * supplies the destination explicitly; the backend validates the destination
   * and target exactly like a provider `setup_watchers` call and resolves with
   * the same {@link SetupAppAdvisorWatchersResult} shape (including dedupe).
   */
  createWatcher(
    request: AppAdvisorWatcherCreateRequest,
  ): Promise<SetupAppAdvisorWatchersResult>;
  /**
   * Edit a watcher's follow-up instruction. An empty/whitespace value clears it.
   * Resolves with `{ ok: false, error }` for known failure paths (unknown id,
   * watcher currently firing) rather than throwing.
   */
  updateWatcher(
    request: AppAdvisorWatcherUpdateRequest,
  ): Promise<{ ok: true } | { ok: false; error: string }>;
  /**
   * Pause completion-watcher firing for a chat while its watcher-management
   * modal is open. A completion that arrives while held is recorded and
   * replayed by {@link releaseChatFiring}, so watchers the user adds mid-turn
   * still fire once the modal closes.
   */
  holdChatFiring(
    request: AppAdvisorWatcherChatFiringHoldRequest,
  ): Promise<{ ok: true }>;
  /**
   * Resume completion-watcher firing for a chat and replay any completion that
   * was deferred while held.
   */
  releaseChatFiring(
    request: AppAdvisorWatcherChatFiringHoldRequest,
  ): Promise<{ ok: true }>;
  /**
   * Acknowledge a non-coalesced watcher-message command after the App Advisor
   * renderer has either queued the follow-up send or determined delivery cannot
   * happen. This lets the main-process watcher service retain failed deliveries
   * as `delivery_failed` instead of treating one-way IPC send as success.
   */
  acknowledgeWatcherMessageDelivery(
    request: WatcherMessageDeliveryAckRequest,
  ): Promise<{ ok: true }>;
  /**
   * Subscribe to watcher list changes. The payload is a full snapshot of the
   * visible watcher list (same filtering rules as {@link listWatchers}), not
   * a delta. Returns an unsubscribe function that detaches the underlying
   * IPC listener.
   */
  onWatchersChanged(
    cb: (watchers: AppAdvisorWatcherSummary[]) => void,
  ): () => void;
}

export interface WatcherMessageDeliveryAckRequest {
  watcherId: string;
  deliveryId: string;
  /** Receipt stops the short IPC timeout; completion confirms durable dispatch. */
  stage?: 'received' | 'completed';
  ok: boolean;
  error?: string;
}

/**
 * Preload bridge surface for the embedded pipeline-editor chat drawer. Mirrors
 * the App Advisor renderer-tool round-trip and the two
 * `IPC_CHANNELS.pipelineEditor*` channels. The main-process round-trip service
 * (`ipc/pipeline-editor.ts`, backend slice) is the other end of these channels.
 */
export interface PipelineEditorApi {
  /**
   * Subscribe to renderer-tool requests forwarded from the main-process
   * round-trip service over `IPC_CHANNELS.pipelineEditorToolRequest`. Returns
   * an unsubscribe function that detaches the underlying IPC listener.
   */
  onToolRequest(
    cb: (request: PipelineEditorRendererToolRequest) => void,
  ): () => void;
  /**
   * Complete a renderer-tool request begun by {@link onToolRequest} by sending
   * the response on `IPC_CHANNELS.pipelineEditorToolResponse`.
   */
  completeToolRequest(
    response: PipelineEditorRendererToolResponse,
  ): Promise<void>;
  /**
   * The workflow assistant chat scope (`wf-<uuid>`) of the open workflow or
   * draft for the owner selected now, created on first use, over
   * `IPC_CHANNELS.pipelineEditorResolveWorkflowChatScope` (phase 01g1).
   * Rejects when another owner is selected while it resolves.
   */
  resolveWorkflowChatScope(
    request: ResolveWorkflowChatScopeRequest,
  ): Promise<ResolveWorkflowChatScopeResult>;
  /**
   * Clears an interrupted-save conflict on a promoted workflow draft after
   * the editor reloads the live stored workflow (CAN-8244 phase 02a).
   */
  acknowledgeWorkflowDraftReconciliation(
    request: AcknowledgeWorkflowDraftReconciliationRequest,
  ): Promise<AcknowledgeWorkflowDraftReconciliationResult>;
}

/** Names the workflow, draft or existing archive whose chat scope to resolve. */
export interface ResolveWorkflowChatScopeRequest {
  locator:
    | WorkflowChatLocator
    | { kind: 'legacy_archive' }
    | { kind: 'chat'; chatId: string };
  /**
   * The owner the window asks for (`serializeWorkspaceContext`). Main refuses
   * the request when another owner is selected, so a request that waited
   * across a switch never binds anything for the new owner.
   */
  expectedOwner?: string;
}

export interface ResolveWorkflowChatScopeResult {
  /** Opaque scope ID, pinned to the owner selected when it resolved. */
  scopeId: string;
  /** An archive lookup finished successfully but this owner has no archive. */
  archiveMissing?: true;
  /** An existing archive is readable, but the latest Library copy failed. */
  archiveMigrationFailed?: true;
  /** Present when resolving a named chat to the workflow that owns it. */
  workflowLocator?: WorkflowChatLocator;
  /** Main's committed selection when it admitted the scope. */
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

// ---------------------------------------------------------------------------
// Claude Code terminal IPC transport
// ---------------------------------------------------------------------------
//
// These payloads describe the IPC contract used to launch, clean up, and
// observe the managed Claude Code terminal experience. The backend session
// service is the single producer for the runtime-state, transcript-sync, and
// error events; the renderer is the single consumer. Keeping the shapes here
// (rather than alongside the drawer-terminal types) makes the surface easier
// to delete if the experiment is rolled back.

export interface ClaudeTerminalLaunchRequest {
  projectId: string;
  worktreeId: string;
  chatId: string;
  /**
   * Identifies which assistant runtime owns this managed terminal. Defaults
   * to the regular worktree chat runtime. App Advisor launches use the
   * App Advisor system prompt, tool registry, and cwd routing.
   */
  assistantMode?: ChatSendMessageRequest['assistantMode'];
  /**
   * Optional prompt passed as the Claude CLI's initial positional prompt when
   * starting a fresh terminal session. Used when Canopy already has the first
   * user message before the managed terminal process exists.
   */
  initialPrompt?: string;
  /** Stable watcher key used to deduplicate initial-prompt route changes. */
  initialPromptIdempotencyKey?: string;
  /**
   * Renderer's current tab snapshot. Main uses this as a fallback when a
   * just-created tab has not reached the chat file before terminal launch.
   */
  tabSnapshot?: PersistedChatTab;
  /**
   * Optional multi-repo workspace repo whose checkout should become the
   * working directory of the managed PTY. Same semantics as
   * {@link TerminalSpawnRequest.selectedRepoId}.
   */
  selectedRepoId?: string;
  /**
   * Interface mode the owning tab is in. The backend persists this value on
   * the tab (instead of forcing `'claude-code'`) and uses it to decide
   * whether the auto-mode idle TTL applies to the launched terminal.
   * Defaults to `'claude-code'`.
   */
  interfaceMode?: ChatInterfaceMode;
  cols: number;
  rows: number;
}

export interface ClaudeTerminalLaunchResponse {
  /** Identifier of the PTY-backed terminal session that was created. */
  terminalId: string;
  /** Per-runtime session key used by the HTTP integration routes. */
  sessionKey: string;
  /**
   * Claude SDK session identifier captured for this launch. Echoed onto
   * subsequent {@link ClaudeTerminalRuntimeState} updates so the renderer
   * never has to derive it from PTY output.
   */
  sdkSessionId: string;
  /** Initial runtime-state snapshot for the freshly-launched terminal. */
  state: ClaudeTerminalRuntimeState;
  /**
   * True when this launch spawned a fresh CLI process that received
   * {@link ClaudeTerminalLaunchRequest.initialPrompt} as its positional
   * prompt argument. False when an existing terminal was reused (in which
   * case the caller must deliver the prompt itself).
   */
  initialPromptSubmitted?: boolean;
}

/**
 * Cleanup reasons accepted by the cleanup IPC. The backend is responsible
 * for releasing the PTY, deregistering the HTTP route, and persisting any
 * final state transition; the renderer supplies the originating cause so
 * telemetry / logs reflect why the runtime was torn down.
 */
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

/**
 * Result emitted by the backend transcript-sync pass after a Claude Code
 * `Stop` / `SessionEnd` / `PostCompact` hook has fired and the transcript
 * file has been imported into the Canopy-native chat history.
 */
export interface TranscriptSyncResult {
  /** Project/worktree scope for the chat whose transcript was synced. */
  projectId?: string;
  worktreeId?: string;
  chatId: string;
  /** Number of provider events imported into the chat transcript. */
  importedEventCount: number;
  /** Absolute path of the provider transcript that was imported, when known. */
  transcriptPath?: string;
  /**
   * True when this sync read the provider transcript from byte 0. The
   * renderer uses this to suppress echoed Canopy-native history that Claude
   * Code may replay with different provider IDs during the initial handoff.
   */
  replayedFromStart?: boolean;
  /**
   * True when a {@link CompactionInfoBlock} was appended as part of this
   * sync. The renderer uses this flag to render a single banner per
   * compaction instead of relying on transcript scanning.
   */
  compactionAppended?: boolean;
  /**
   * Terminal-initiated settings changes detected during this sync (`/model`
   * stdout, permission-mode entries) already persisted into the chat tab by
   * the importer; mirrored so live renderer tab state can follow.
   */
  settingsSync?: ClaudeTerminalSettingsSync;
  /**
   * Per-turn checkpoint diffs captured for terminal-driven turns during this
   * sync, keyed by the user message id they restore from.
   */
  turnDiffs?: Record<string, TurnDiffData>;
  /**
   * Non-fatal errors observed during the sync. Populated even when the
   * import otherwise succeeded so the renderer can surface a warning.
   */
  errors?: string[];
}

/**
 * Synthetic chat event emitted by the desktop backend after importing new
 * Claude Code transcript messages. This keeps the live renderer tab in sync
 * with the persisted import so later renderer saves cannot overwrite it.
 */
export interface ClaudeTerminalTranscriptSyncEventData {
  type: 'claude_terminal_transcript_sync';
  messages: PersistedChatMessage[];
  importedEventCount: number;
  transcriptPath?: string;
  replayedFromStart?: boolean;
  compactionAppended?: boolean;
  /**
   * Tab settings changed from inside the Claude Code TUI (`/model`,
   * permission-mode toggles) that the renderer must mirror into its tab
   * state so the Canopy pickers stay accurate.
   */
  settingsSync?: ClaudeTerminalSettingsSync;
  /**
   * Per-turn checkpoint diffs mirrored from the persisted sync so the live
   * renderer cannot later overwrite terminal-mode reset points.
   */
  turnDiffs?: Record<string, TurnDiffData>;
  errors?: string[];
}

export interface ClaudeTerminalSyncTranscriptResponse extends TranscriptSyncResult {
  /**
   * The exact chat event payload for the imported transcript, when the sync
   * produced messages/settings/diffs. The backend also emits this over the
   * normal chat-event channel; returning it lets renderer flows that must act
   * immediately, such as pre-fork sync, apply it before continuing.
   */
  event?: ClaudeTerminalTranscriptSyncEventData;
}

/** Terminal-initiated settings detected during transcript import. */
export interface ClaudeTerminalSettingsSync {
  model?: ChatModel;
  planMode?: boolean;
}

/**
 * Trusted scheduled or tool-sent prompt forwarded from the main process to
 * the renderer's terminal send path. Terminal-backed chats cannot run a
 * Canopy-native SDK turn — the renderer owns terminal delivery, including
 * queueing the prompt until the running turn returns to idle.
 */
export interface ClaudeTerminalScheduledPromptEvent {
  /** Canonically admitted plan delivery; refuse instead of parking in a local queue. */
  terminalPlanImplementation?: true;
  autoResume?: AutoResumeMetadata;
  projectId: string;
  worktreeId: string;
  chatId: string;
  /** Stable id persisted in automation run history for exact turn focus. */
  userMessageId: string;
  text: string;
  fileReferences?: FileReference[];
  attachmentPaths?: string[];
  attachmentPromptContexts?: ChatAttachmentPromptContext[];
  inputMode?: 'typed' | 'voice';
  automationName?: string;
  /** Main-retained input identity for queueing and terminal submission. */
  acceptedInputId?: string;
  /** Terminal scrollback exception only; never append this to stored text. */
  hiddenContext?: Extract<
    NonNullable<ChatSendMessageRequest['hiddenContext']>,
    { kind: 'agent-sender-context' }
  >;
  /** Captured display attribution; authority stays in main's accepted input. */
  agentSent?: AgentSentInfo;
}

/**
 * Error envelope pushed by the backend when the managed Claude Code
 * terminal hits an unrecoverable state outside of the normal cleanup flow.
 */
export interface ClaudeTerminalErrorEvent {
  chatId: string;
  message: string;
}

export type ClaudeTerminalLaunchErrorCode =
  | 'chat_not_found'
  | 'claude_not_authenticated'
  | 'unsupported_provider';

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
    (error.code === 'chat_not_found' ||
      error.code === 'claude_not_authenticated' ||
      error.code === 'unsupported_provider') &&
    typeof error.message === 'string'
  );
}

/**
 * Preload bridge surface for the renderer. Mirrors the IPC channels
 * declared under `IPC_CHANNELS.claudeTerminal*`. Returned by `window.api.claudeTerminal`.
 */
export interface ClaudeTerminalApi {
  /** Launch (or rehydrate) the managed Claude Code terminal for a chat. */
  launch(
    request: ClaudeTerminalLaunchRequest,
  ): Promise<ClaudeTerminalLaunchResponse>;
  /** Tear down the managed Claude Code terminal for a chat. */
  cleanup(request: ClaudeTerminalCleanupRequest): Promise<void>;
  /**
   * Fetch the current runtime-state snapshot for a chat, or `undefined`
   * when the chat has no managed terminal registered.
   */
  getState(
    projectId: string,
    worktreeId: string,
    chatId: string,
  ): Promise<ClaudeTerminalRuntimeState | undefined>;
  /**
   * Notify the backend that the user explicitly interrupted a running
   * terminal turn, so it can import the current Claude Code transcript and
   * settle the turn as interrupted.
   */
  interrupt(request: ClaudeTerminalInterruptRequest): Promise<void>;
  /** Import the latest Claude Code transcript for a live terminal chat. */
  syncTranscript(
    request: ClaudeTerminalSyncTranscriptRequest,
  ): Promise<ClaudeTerminalSyncTranscriptResponse>;
  /** Subscribe to runtime-state transitions for the active chats. */
  onStateChanged(
    listener: (state: ClaudeTerminalRuntimeState) => void,
  ): () => void;
  /** Subscribe to transcript-sync completion events. */
  onSyncCompleted(listener: (result: TranscriptSyncResult) => void): () => void;
  /** Subscribe to terminal error envelopes. */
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

/**
 * Preload bridge surface for the ephemeral auth-login terminal. Mirrors the
 * IPC channels declared under `IPC_CHANNELS.authTerminal*`. Returned by
 * `window.api.authTerminal`.
 */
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
  /**
   * The page where the device code is entered, while a `chatgptDeviceCode`
   * attempt waits. A computer controlling this one opens it in its own
   * browser. Never set for the browser method.
   */
  verificationUrl?: string;
  outcome?: 'success' | 'cancelled' | 'failed';
  account?: AgentProviderAuthStatus;
  error?: string;
  /**
   * Set only on a start's answer when nothing started: another window's
   * attempt is running, or is still being cancelled.
   */
  refusal?: 'already-running';
}
export interface CodexLoginStartRequest {
  confirmPause: boolean;
  method: 'chatgpt' | 'chatgptDeviceCode';
}
/**
 * `leaving`: the window is leaving the attempt (first-run onboarding's agents
 * step closing), not cancelling it. An attempt already checking its account,
 * or holding a failed check, is left as it is, so the check isn't abandoned;
 * anything earlier is cancelled as usual.
 */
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
  appWindowLookUpSelection: 'app-window:look-up-selection', // renderer → main invoke
  appWindowSetUnsavedChanges: 'app-window:set-unsaved-changes', // renderer → main invoke
  appWindowConfirmClose: 'app-window:confirm-close', // main → renderer event
  appWindowConfirmCloseResponse: 'app-window:confirm-close-response', // renderer → main invoke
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
  backgroundServiceStatus: 'background-service:status', // renderer → main invoke
  backgroundServiceRetry: 'background-service:retry', // renderer → main invoke
  backgroundServiceStatusChanged: 'background-service:status-changed', // main → renderer event
  codexSpeedRead: 'codex-speed:read', // renderer → main invoke
  codexSpeedReadRoute: 'codex-speed:read-route', // renderer → main invoke
  codexSpeedSetActive: 'codex-speed:set-active', // renderer → main invoke
  codexSpeedChanged: 'codex-speed:changed', // main → renderer event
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
  preferencesImportClaudeMemory: 'preferences:import-claude-memory',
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
  localMemoryRestoreSnapshot: 'local-memory:restore-snapshot',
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
  copilotConnectionUsage: 'copilot-connection:usage',
  copilotConnectionModels: 'copilot-connection:models',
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
  accountProxyRemoveAccount: 'account-proxy:remove-account',
  accountProxySetRoutingStrategy: 'account-proxy:set-routing-strategy',
  accountProxySetUpLocal: 'account-proxy:set-up-local',
  accountProxyControlLocal: 'account-proxy:control-local',
  accountProxySignIn: 'account-proxy:sign-in',
  /** Main → renderer push after any status change. */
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
  /**
   * Main → renderer broadcast emitted when the main process mutates preferences
   * outside the normal save flow (e.g. applying org-enforced telemetry sync), so
   * open Settings re-render the locked/forced values.
   */
  preferencesChanged: 'preferences:changed',
  telemetrySharingEnableForFeature: 'telemetry-sharing:enable-for-feature',
  telemetrySharingDismissOptInHint: 'telemetry-sharing:dismiss-opt-in-hint',
  deepLinkPrivacyOptInOpen: 'deep-link:privacy-opt-in-open',
  /**
   * Main → all-renderers broadcast emitted on every normal preference save,
   * carrying the freshly normalized {@link PreferencesData}. Lets secondary
   * renderer windows (e.g. the App Advisor window) re-apply display settings —
   * theme, color mode, UI scale — immediately, matching the main window's
   * live-update UX instead of only refreshing on the next show/reload.
   */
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
  // Two-way comments on a shared run (CAN-397). Every mutation is a
  // pass-through to Canopy Cloud; the desktop keeps no local comment store.
  runsCommentsList: 'runs:comments:list',
  runsCommentsCreate: 'runs:comments:create',
  runsCommentsReply: 'runs:comments:reply',
  runsCommentsSetStatus: 'runs:comments:setStatus',
  runsCommentsMarkSeen: 'runs:comments:markSeen',
  /** Main → renderer broadcast when a polled run's comment revision advances. */
  runsCommentsUpdated: 'runs:comments:updated',
  sharedContainersEligibility: 'shared-containers:eligibility',
  sharedContainersPrepareGithub: 'shared-containers:prepare-github',
  sharedContainersPreview: 'shared-containers:preview',
  sharedContainersSaveFileScope: 'shared-containers:save-file-scope',
  sharedContainersInvite: 'shared-containers:invite',
  sharedContainersGetLink: 'shared-containers:get-link',
  sharedContainersSetLink: 'shared-containers:set-link',
  sharedContainersResetLink: 'shared-containers:reset-link',
  sharedContainersResolveLink: 'shared-containers:resolve-link',
  sharedContainersClaimLink: 'shared-containers:claim-link',
  sharedContainersSearchMembers: 'shared-containers:search-members',
  sharedContainersListRecipients: 'shared-containers:list-recipients',
  sharedContainersRevokeRecipient: 'shared-containers:revoke-recipient',
  sharedContainersListByMe: 'shared-containers:list-by-me',
  sharedContainersListOwnedTargets: 'shared-containers:list-owned-targets',
  sharedContainersListWithMe: 'shared-containers:list-with-me',
  sharedContainersOpen: 'shared-containers:open',
  sharedContainersReplicaState: 'shared-containers:replica-state',
  sharedContainersListAccepted: 'shared-containers:list-accepted',
  sharedContainersAccept: 'shared-containers:accept',
  sharedContainersRunStatus: 'shared-containers:run-status',
  sharedContainersAllowRun: 'shared-containers:allow-run',
  sharedContainersRevokeRun: 'shared-containers:revoke-run',
  sharedContainersSaveRunEnvironment: 'shared-containers:save-run-environment',
  sharedContainersRefreshRunCopy: 'shared-containers:refresh-run-copy',
  sharedContainersFork: 'shared-containers:fork',
  sharedContainersReadForkProvenance: 'shared-containers:read-fork-provenance',
  sharedContainersDismiss: 'shared-containers:dismiss',
  sharedContainersListDismissed: 'shared-containers:list-dismissed',
  sharedContainersListOwnerDepartures:
    'shared-containers:list-owner-departures',
  sharedContainersDismissOwnerDeparture:
    'shared-containers:dismiss-owner-departure',
  sharedContainersRestore: 'shared-containers:restore',
  sharedContainersRetry: 'shared-containers:retry',
  sharedContainersClose: 'shared-containers:close',
  sharedContainersReadRevisionMetadata:
    'shared-containers:read-revision-metadata',
  sharedContainersListChats: 'shared-containers:list-chats',
  sharedContainersReadChat: 'shared-containers:read-chat',
  sharedContainersListPlans: 'shared-containers:list-plans',
  sharedContainersReadPlan: 'shared-containers:read-plan',
  sharedContainersListNotes: 'shared-containers:list-notes',
  sharedContainersReadNote: 'shared-containers:read-note',
  sharedContainersListPrompts: 'shared-containers:list-prompts',
  sharedContainersReadPrompt: 'shared-containers:read-prompt',
  sharedContainersListAttachments: 'shared-containers:list-attachments',
  sharedContainersReadAttachment: 'shared-containers:read-attachment',
  sharedContainersListRepositories: 'shared-containers:list-repositories',
  sharedContainersListRepositoryTree: 'shared-containers:list-repository-tree',
  sharedContainersReadOverlayDiff: 'shared-containers:read-overlay-diff',
  /** Main → renderer broadcast containing sanitized replica state only. */
  sharedContainersReplicaChanged: 'shared-containers:replica-changed',
  sharedContainersSyncPhase: 'shared-containers:sync-phase',
  /** Main → renderer broadcast when local publication state changes. */
  sharedContainersPublicationChanged: 'shared-containers:publication-changed',
  /** Main → renderer signal to re-list the account-wide recipient inbox. */
  sharedContainersInboxChanged: 'shared-containers:inbox-changed',
  worktreeSummaryLoad: 'worktree-summary:load',
  worktreeSummaryLoadBatch: 'worktree-summary:load-batch',
  worktreeSummaryRefresh: REMOTE_IPC_CHANNELS.worktreeSummaryRefresh,
  worktreeSummaryUpdated: REMOTE_IPC_CHANNELS.worktreeSummaryUpdated,
  worktreeSummaryGenerating: REMOTE_IPC_CHANNELS.worktreeSummaryGenerating,
  activityStopBgProcess: REMOTE_IPC_CHANNELS.activityStopBgProcess,
  activityStartOutputPolling: 'activity:start-output-polling',
  activityStopOutputPolling: 'activity:stop-output-polling',
  activityReadFullOutput: 'activity:read-full-output',
  /** A task's output by its ids only, from the host's record (CAN-8752). */
  activityReadTaskOutput: 'activity:read-task-output',
  activityListLiveBgTasks: 'activity:list-live-bg-tasks',
  /** Main → renderer: one chat's live provider task set changed. */
  activityLiveBgTasksChanged: 'activity:live-bg-tasks-changed',
  activityBgProcessOutput: 'activity:bg-process-output',
  activityReadWorkflowRun: 'activity:read-workflow-run',
  /** A chat's workflow run, named by ids only (CAN-8572). */
  activityReadChatWorkflowRun: 'activity:read-chat-workflow-run',
  /** A chat's workflow agent's transcript, named by ids only (CAN-9219). */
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
  canopyJsonRead: 'canopy-json:read',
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
  workspaceResolveReferenceRepoWarning:
    'workspace:resolve-reference-repo-warning',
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
  /** A chat's saved image, named by ids only (CAN-9186). */
  chatReadImageBlock: 'chat:read-image-block',
  chatCancelToolOutput: 'chat:cancel-tool-output',
  chatReadVisual: REMOTE_IPC_CHANNELS.chatReadVisual,
  // A paired phone's attachment pictures (PM 262): a compatibility
  // projection over `core.chat.attachmentPreview.read` for the native mobile
  // controller only. No portable CanopyClient method reaches it, so it stays
  // out of `REMOTE_IPC_CHANNELS`, the portable adapter's channel manifest.
  chatReadAttachmentPreview: 'chat:read-attachment-preview',
  // Delegate transcript reads for Remote Control controllers (CAN-7432). The
  // local renderer reads the same core operations through `canopy-core:relay`.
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
  chatDestroySession: 'chat:destroy-session',
  chatResetToPoint: 'chat:reset-to-point',
  chatTransientRetryCancel: 'chat:transient-retry-cancel',
  chatTransientRetryGetSnapshot: 'chat:transient-retry-get-snapshot',
  chatEvent: REMOTE_IPC_CHANNELS.chatEvent,
  /** A page's `chat:event` decoder starts over: send outputs in full. */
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
  // Deferred-tools reload lifecycle (SearchDeferredTools / LoadDeferredTools).
  // begin/finish/cancel are renderer → main invokes; the event channel is the
  // main → renderer lifecycle notification.
  chatDeferredToolsReloadBegin: 'chat:deferred-tools-reload-begin',
  chatDeferredToolsReloadFinish: 'chat:deferred-tools-reload-finish',
  chatDeferredToolsReloadCancel: 'chat:deferred-tools-reload-cancel',
  chatDeferredToolsReloadEvent: 'chat:deferred-tools-reload-event',
  codeReviewGet: 'code-review:get',
  codeReviewArm: 'code-review:arm',
  codeReviewGenerate: 'code-review:generate',
  codeReviewSaveComments: 'code-review:save-comments',
  codeReviewRegister: 'code-review:register',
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
  // Agent secret requests: local renderer → main only; never tunneled.
  secretRequestSubmit: 'secret-request:submit',
  secretRequestDecline: 'secret-request:decline',
  agentSecretsList: 'agent-secrets:list',
  agentSecretsRevoke: 'agent-secrets:revoke',
  agentSecretsRestart: 'agent-secrets:restart',
  agentSecretsChanged: 'agent-secrets:changed',
  agentSecretsStorePasted: 'agent-secrets:store-pasted',
  approvalRequest: 'approval:request', // main → renderer event
  approvalCancelled: 'approval:cancelled', // main → renderer event
  // main → renderer event. Distinct from `approval:cancelled`, which means
  // "the prompt is gone AND the tool was denied"; this one means the prompt
  // is gone because it was *approved* without a click (CAN-3083).
  approvalAutoResolved: 'approval:auto-resolved',
  approvalSecretInput: 'approval:secret-input', // local renderer → main only; never tunneled
  approvalRespond: 'approval:respond', // renderer → main invoke
  approvalDismiss: 'approval:dismiss', // renderer → main invoke (deny once, no message)
  approvalPendingRequests: 'approval:pending-requests', // renderer → main invoke
  approvalModeSet: 'approval:mode-set', // renderer → main invoke
  approvalResolvedDefault: 'approval:resolved-default', // renderer → main invoke
  approvalRuleAdded: 'approval:rule-added', // main → renderer event (session-scope persistence)
  approvalRulesList: 'approval:rules-list', // renderer → main invoke
  approvalRuleRemove: 'approval:rule-remove', // renderer → main invoke
  approvalRuleAdd: 'approval:rule-add', // renderer → main invoke (settings UI manual add)
  planExitRequest: 'plan:exit-request',
  planExitApprove: 'plan:exit-approve',
  planExitDeny: 'plan:exit-deny',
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
  chatSearchCatalog: 'chat-search:catalog', // renderer → main (invoke/handle)
  chatSearchQuery: 'chat-search:query', // renderer → main (invoke/handle)
  chatSearchUpdated: 'chat-search:updated', // main → renderer (broadcast, no payload)
  standaloneChatInit: 'standalone-chat:init',
  standaloneChatList: 'standalone-chat:list',
  standaloneChatReadSummary: 'standalone-chat:read-summary',
  standaloneChatReadArchive: 'standalone-chat:read-archive',
  standaloneChatResumeArchive: 'standalone-chat:resume-archive',
  standaloneChatLoadWorkspace: 'standalone-chat:load-workspace',
  standaloneChatExportProject: 'standalone-chat:export-project',
  standaloneChatImportProject: 'standalone-chat:import-project',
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
  settingsDisconnectCanopyCloudAccount:
    'settings:disconnect-canopy-cloud-account',
  settingsResetUnreadableCanopyCloudAccount:
    'settings:reset-unreadable-canopy-cloud-account',
  settingsStartCanopyGuestSession: 'settings:start-canopy-guest-session',
  settingsValidateCanopyCloudApiKey: 'settings:validate-canopy-cloud-api-key',
  settingsRefreshCanopyCloudEnforcedSettings:
    'settings:refresh-canopy-cloud-enforced-settings',
  settingsSearchLinearIssues: 'settings:search-linear-issues',
  feedbackDiagnosticsPrepare: 'feedback:diagnostics-prepare',
  feedbackDiagnosticsRead: 'feedback:diagnostics-read',
  feedbackDiagnosticsSave: 'feedback:diagnostics-save',
  feedbackDiagnosticsRelease: 'feedback:diagnostics-release',
  feedbackReportSubmit: 'feedback:report-submit',
  feedbackDiagnosticsCapabilities: 'feedback:diagnostics-capabilities',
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
  // Generic GitHub rate-limit event for primary/secondary throttling.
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
  // A worktree's pull request status for hosted controllers (CAN-5985); the
  // same value as HOSTED_IPC_CHANNELS.githubGetPrState.
  githubGetPrState: 'github:get-pr-state',
  worktreeDetectApps: 'worktree:detect-apps',
  worktreeRefreshDetectedApps: 'worktree:refresh-detected-apps',
  worktreeOpenIn: 'worktree:open-in',
  worktreeGetPath: REMOTE_IPC_CHANNELS.worktreeGetPath,
  worktreeListRepoEntries: REMOTE_IPC_CHANNELS.worktreeListRepoEntries,
  fileShowInFinder: 'file:show-in-finder',
  fileOpenExternal: 'file:open-external',
  fileReadPreview: 'file:read-preview',
  fileReadContent: REMOTE_IPC_CHANNELS.fileReadContent,
  fileReadDocumentBytes: 'file:read-document-bytes',
  fileSaveContent: REMOTE_IPC_CHANNELS.fileSaveContent,
  modelRegistryGet: REMOTE_IPC_CHANNELS.modelRegistryGet,
  // Hosted controller read; the portable renderer adapter does not expose it.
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
  memoryDiagnosticsCreateReport: 'memory-diagnostics:create-report',
  memoryDiagnosticsRevealReport: 'memory-diagnostics:reveal-report',
  slowActionSnapshot: 'slow-action:snapshot',
  slowActionEvent: 'slow-action:event',
  slowActionClear: 'slow-action:clear',
  wakeLockGetState: 'wake-lock:get-state',
  wakeLockStateChanged: 'wake-lock:state-changed',
  ollamaGetState: 'ollama:get-state',
  ollamaRefreshModels: 'ollama:refresh-models',
  ollamaPullModel: 'ollama:pull-model',
  ollamaDeleteModel: 'ollama:delete-model',
  // Connection-management contract. `ollamaSetConfiguration` replaces the legacy
  // `ollama:set-port` request. `redetect`/`browse`/`install` force detection and
  // resolve with the post-operation `OllamaState`; `testConnection` is a
  // read-only probe resolving with `OllamaConnectionTestResult`;
  // `ollamaInstallProgress` is a main → renderer push channel carrying
  // `OllamaInstallProgress` events during an install.
  ollamaSetConfiguration: 'ollama:set-configuration',
  ollamaTestConnection: 'ollama:test-connection',
  ollamaRedetectInstallation: 'ollama:redetect-installation',
  ollamaBrowseInstallation: 'ollama:browse-installation',
  ollamaInstall: 'ollama:install',
  ollamaInstallProgress: 'ollama:install-progress',
  ollamaStatus: 'ollama:status',
  ollamaPullProgress: 'ollama:pull-progress',
  // Git executable detection/validation/install flow (primarily Windows).
  //  - `gitExecutableStatus` / `gitExecutableRedetect` / `gitExecutableBrowse`
  //    / `gitExecutableInstallWinget` are renderer → main `invoke`/`handle`
  //    request channels, each resolving to a `GitExecutableStatus`.
  //  - `gitExecutableInstallProgress` is a main → renderer push channel
  //    carrying `GitExecutableInstallProgress` events during a winget install.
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
  /**
   * Navigation payload from an activation campaign notification click
   * (CAN-1967). Buffered main-side until a renderer exists, because a
   * campaign normally fires while the app has no visible window.
   */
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
  // Read aloud and the voices it speaks with (CAN-8467): the voices'
  // download for Settings, a window's read aloud sessions, and their events
  // and audio port. This computer's own windows only.
  voiceModel: 'voice:voice-model',
  voiceReadAloud: 'voice:read-aloud',
  voiceReadAloudEvent: 'voice:read-aloud-event',
  // Conversational voice calls from a paired phone (mobile controllers
  // only): the phone's signaling, and the host's events for that call.
  // Values match VOICE_CALL_*_CHANNEL in @canopy/protocol/remote-control.
  voiceCallSignal: 'voice-call:signal',
  voiceCallEvent: 'voice-call:event',
  // Desktop voice mode: the same conversation through this computer's own
  // microphone and speakers, from one of its windows. Never tunneled.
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
  // A task's own shells, for another computer's one-window view (CAN-7779).
  terminalTaskSpawn: 'terminal:task-spawn',
  terminalTaskWrite: 'terminal:task-write',
  terminalTaskResize: 'terminal:task-resize',
  terminalTaskKill: 'terminal:task-kill',
  terminalTaskList: 'terminal:task-list',
  terminalTaskReadOutput: 'terminal:task-read-output',
  terminalGetSettings: 'terminal:get-settings',
  terminalUpdateSettings: 'terminal:update-settings',
  // Daemon window admission for this app's own windows (CAN-8068).
  terminalWindowConnect: 'terminal:window-connect',
  terminalWindowRoute: 'terminal:window-route',
  // A window hands a routed terminal back to main's relay (CAN-8070).
  terminalWindowRelease: 'terminal:window-release',
  // Byte-free output position for a terminal the window reads itself (CAN-8070).
  terminalOutputProgress: 'terminal:output-progress',
  // Per-worktree VS Code-style panel grid layout persistence (Phase 5).
  // Request channels (renderer → main `invoke`); see `./types/panel-layout`.
  panelLayoutLoad: 'panel-layout:load',
  panelLayoutSave: 'panel-layout:save',
  panelLayoutDelete: 'panel-layout:delete',
  panelLayoutLoadMode: 'panel-layout:load-mode',
  panelLayoutInitializeMode: 'panel-layout:initialize-mode',
  panelLayoutSaveMode: 'panel-layout:save-mode',
  panelLayoutSaveDefault: 'panel-layout:save-default',
  panelLayoutLoadDefault: 'panel-layout:load-default',
  // Workspace items — Notes/Prompts/Attachments shared activity cards; see
  // `./types/workspace-items` for storage dispatch per workspace type.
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
  terminalOutput: REMOTE_IPC_CHANNELS.terminalOutput,
  terminalSpawned: 'terminal:spawned',
  terminalExit: REMOTE_IPC_CHANNELS.terminalExit,
  terminalRunningChanged: REMOTE_IPC_CHANNELS.terminalRunningChanged,
  // Claude Code terminal — invoke channels (renderer → main).
  claudeTerminalLaunch: 'claude-terminal:launch',
  claudeTerminalCleanup: 'claude-terminal:cleanup',
  claudeTerminalGetState: 'claude-terminal:get-state',
  claudeTerminalInterrupt: 'claude-terminal:interrupt',
  claudeTerminalSyncTranscript: 'claude-terminal:sync-transcript',
  // Claude Code terminal — event channels (main → renderer).
  claudeTerminalStateChanged: 'claude-terminal:state-changed',
  claudeTerminalScheduledPrompt: 'claude-terminal:scheduled-prompt',
  claudeTerminalSyncCompleted: 'claude-terminal:sync-completed',
  claudeTerminalError: 'claude-terminal:error',
  // Auth-login terminal — ephemeral PTY backing the Accounts settings login
  // modal. Only one session is live per app instance. Lifecycle is bound to
  // the modal: opening starts a session, closing stops it.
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
  // In-app browser — request channels (renderer → main `invoke`) plus the
  // single `browserEvent` push channel (main → renderer). See the browser
  // transport types in `./types/browser`.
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
  overlayLayerSetBounds: 'overlay-layer:set-bounds', // renderer → main invoke
  overlayLayerFocus: 'overlay-layer:focus', // renderer → main invoke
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
  recommendedConnectorsList: 'recommended-connectors:list',
  recommendedConnectorsDismiss: 'recommended-connectors:dismiss',
  recommendedConnectorsUseHere: 'recommended-connectors:use-here',
  // CAN-8133: the Bot proposal card. This computer's own app windows only.
  botProposalGet: 'bots:proposal-get',
  botProposalAnswer: 'bots:proposal-answer',
  // CAN-7400: the Bot registry read; Remote Control browsers use it.
  botsList: REMOTE_IPC_CHANNELS.botsList,
  // CAN-8299: Archive and Unarchive a custom Bot over Remote Control.
  botsArchive: REMOTE_IPC_CHANNELS.botsArchive,
  botsArchiveProgress: REMOTE_IPC_CHANNELS.botsArchiveProgress,
  botsUnarchive: REMOTE_IPC_CHANNELS.botsUnarchive,
  // CAN-8304: main -> renderer, the Bot registry committed a change.
  botsChanged: 'bots:changed',
  // CAN-7405: the person's New Bot dialog. This computer's own app windows only.
  botsCreate: 'bots:create',
  // CAN-9555: moves a legacy Orchestrator task into a new Bot. This
  // computer's own app windows only.
  botsMigrateLegacyTask: 'bots:migrate-legacy-task',
  // CAN-7405: Bot settings for a custom Bot. This computer's own app windows only.
  botsEdit: 'bots:edit',
  botsDelete: 'bots:delete',
  botsSettingsLoad: 'bots:settings:load',
  botsSettingsSave: 'bots:settings:save',
  // CAN-9525: Share a custom Bot. This computer's own app windows only.
  botsShareGetState: 'bots:share:get-state',
  botsSharePublish: 'bots:share:publish',
  botsShareStop: 'bots:share:stop',
  experimentsGetSnapshot: 'experiments:get-snapshot',
  experimentsSetChoice: 'experiments:set-choice',
  experimentsSnapshotChanged: 'experiments:snapshot-changed',
  featureFlagsGetSnapshot: 'feature-flags:get-snapshot',
  featureFlagsRefreshContext: 'feature-flags:refresh-context',
  featureFlagsSnapshotChanged: 'feature-flags:snapshot-changed',
  foreignActivityGet: 'foreign-activity:get',
  foreignActivityChanged: 'foreign-activity:changed',
  foreignActivityStop: 'foreign-activity:stop',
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
  accountOrganizationSettingsEvent: 'account-organization-settings:event', // main → renderer event
  accountOrganizationSettingsPaymentHandoff:
    'account-organization-settings:payment-handoff',
  accountOrganizationSettingsPaymentHandoffAvailability:
    'account-organization-settings:payment-handoff-availability',
  accountOrganizationSettingsOpen: 'account-organization-settings:open', // main → renderer event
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
  orgProjectsConvertWorkspace: 'org-projects:convert-workspace',
  orgProjectsMoveWorkspace: 'org-projects:move-workspace',
  cloudProjectsFindLink: 'cloud-projects:find-link',
  cloudProjectsLink: 'cloud-projects:link',
  cloudProjectsSetupCatalog: 'cloud-projects:setup-catalog',
  cloudProjectsSetupOptions: 'cloud-projects:setup-options',
  cloudProjectsStartSetup: 'cloud-projects:start-setup',
  cloudProjectsSetupProgress: 'cloud-projects:setup-progress',
  cloudChatsReconnect: 'cloud-chats:reconnect',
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
  sharedArtifactsUnshare: 'shared-artifacts:unshare',
  sharedArtifactsTakedown: 'shared-artifacts:takedown',
  cloudReachBackList: 'cloud-reach-back:list',
  cloudReachBackActivity: 'cloud-reach-back:activity',
  cloudReachBackAllow: 'cloud-reach-back:allow',
  cloudReachBackDisallow: 'cloud-reach-back:disallow',
  cloudChatsUploadAttachment: 'cloud-chats:upload-attachment',
  cloudChatsDownloadFile: 'cloud-chats:download-file',
  cloudChatsWakeFiles: 'cloud-chats:wake-files',
  cloudChatsUploadWorkspaceFile: 'cloud-chats:upload-workspace-file',
  cloudCopyAnalyze: 'cloud-copy:analyze',
  orgProjectsMoveBackToPersonal: 'org-projects:move-back-to-personal',
  orgProjectsOwnershipChanged: 'org-projects:ownership-changed',
  orgProjectsList: REMOTE_IPC_CHANNELS.orgProjectsList,
  orgProjectLinksList: 'org-projects:links-list',
  orgProjectLinksDecide: 'org-projects:links-decide',
  orgProjectsRefresh: REMOTE_IPC_CHANNELS.orgProjectsRefresh,
  orgProjectsSetPreference: REMOTE_IPC_CHANNELS.orgProjectsSetPreference,
  orgProjectsChanged: REMOTE_IPC_CHANNELS.orgProjectsChanged,
  // Agent Ledger panel reads and writes. Handlers route through the desktop
  // dispatcher to `core.ledger.*`; `ledgerEntriesChanged` carries IDs and
  // revisions only.
  ledgerSearchEntries: 'ledger:search-entries',
  ledgerGetEntry: 'ledger:get-entry',
  ledgerAddEntry: 'ledger:add-entry',
  ledgerUpdateEntry: 'ledger:update-entry',
  ledgerListOwners: 'ledger:list-owners',
  ledgerEntriesChanged: 'ledger:entries-changed',
  // The global Feed: this device's scopes through the dispatcher, merged
  // with the account's other devices and teammates read from the mirror.
  ledgerFeedSearch: 'ledger:feed-search',
  ledgerFeedGetEntry: 'ledger:feed-get-entry',
  ledgerFeedWork: 'ledger:feed-work',
  // Observed cost of a work scope. Handlers route through the desktop
  // dispatcher to `core.cost.*`; `costUpdated` carries scope refs and a
  // revision only. The watch channels are one-way sends from a window.
  costGetScope: 'cost:get-scope',
  costGetChat: 'cost:get-chat',
  costGetPipelineRun: 'cost:get-pipeline-run',
  costRefresh: 'cost:refresh',
  costWatchScope: 'cost:watch-scope',
  costUnwatchScope: 'cost:unwatch-scope',
  costUpdated: 'cost:updated',
  // App Advisor — main↔renderer transport for the local Canopy assistant.
  // Tool envelopes flow `main → renderer` on `appAdvisorToolRequest` and the
  // renderer responds via `appAdvisorToolResponse`. UI state is fetched on
  // demand via `appAdvisorGetState` and pushed via `appAdvisorStateChanged`.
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
  // Served by this computer's host session to a Slack session only
  // (CAN-7604): where one Slack message's Orchestrator turn stands. No
  // renderer or preload calls it.
  appAdvisorSlackTurnStatus: 'app-advisor:slack-turn-status',
  // Its channel-neutral twin (CAN-9004), served the same way to any
  // messaging channel's session, read in that channel's own conversations
  // entries.
  appAdvisorMessagingTurnStatus: 'app-advisor:messaging-turn-status',
  // Served by this computer's host session to a workflow webhook session
  // only (`webhook-workflow` first-party client): the binding authority's
  // six calls. No renderer or preload calls them.
  workflowWebhooksCatalog: 'workflow-webhooks:catalog',
  workflowWebhooksPublish: 'workflow-webhooks:publish',
  workflowWebhooksDisable: 'workflow-webhooks:disable',
  workflowWebhooksHealth: 'workflow-webhooks:health',
  workflowWebhooksStart: 'workflow-webhooks:start',
  workflowWebhooksStatus: 'workflow-webhooks:status',
  appAdvisorLoadClaudeMd: 'app-advisor:load-claude-md',
  appAdvisorSaveClaudeMd: 'app-advisor:save-claude-md',
  appAdvisorReportWindowUiState: 'app-advisor:report-window-ui-state',
  appAdvisorWindowUiStateChanged: 'app-advisor:window-ui-state-changed',
  // App Advisor window lifecycle channels. `openWindow` is the user-visible
  // verb (shows/focuses/raises) and `ensureWindow` is the hidden-safe
  // create-only variant. `appAdvisorWindowStateChanged` broadcasts the live
  // `{ open, focused }` snapshot whenever the BrowserWindow visibility,
  // focus, or minimize state changes. `appAdvisorWindowRendererReady` is the
  // App Advisor renderer's acknowledgement that its command listener is
  // mounted. `appAdvisorWindowCommand` is a one-way main → renderer nudge
  // channel (e.g. `select_chat`) queued in main memory and flushed after that
  // renderer-ready acknowledgement.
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
  appAdvisorOpenApprovalsSettings: 'app-advisor:open-approvals-settings',
  appAdvisorOpenWorkflowDraft: 'app-advisor:open-workflow-draft',
  appAdvisorWorkflowDraftOpen: 'app-advisor:workflow-draft-open',
  appAdvisorOpenTurnFile: 'app-advisor:open-turn-file',
  appAdvisorTurnFileClosed: 'app-advisor:turn-file-closed',
  // App Advisor watcher channels.
  //  - `appAdvisorWatchersList` (renderer → main `invoke`) returns the
  //    visible `AppAdvisorWatcherSummary[]` snapshot. Optional request
  //    payload `{ destinationChatId?: string }` narrows by destination chat.
  //  - `appAdvisorWatcherDelete` (renderer → main `invoke`) takes
  //    `{ watcherId: string }` and resolves with
  //    `{ ok: true } | { ok: false, error: string }` rather than throwing.
  //  - `appAdvisorWatchersChanged` (main → renderer broadcast) carries the
  //    full visible snapshot whenever the watcher set changes. Must be sent
  //    to both the main window and the App Advisor window so both renderers
  //    see consistent state.
  //  - `appAdvisorWatcherMessageDelivery` (renderer → main `invoke`) confirms
  //    that a one-way `send_watcher_message` command was accepted or failed.
  //    Main sends that command only for a terminal-backed Claude chat.
  //  - `appAdvisorWatcherCreate` (renderer → main `invoke`) creates a single
  //    watcher from a trusted UI gesture with an explicit destination, taking
  //    `AppAdvisorWatcherCreateRequest` and resolving with
  //    `SetupAppAdvisorWatchersResult`.
  //  - `appAdvisorWatcherUpdate` (renderer → main `invoke`) edits a watcher's
  //    follow-up instruction, taking `AppAdvisorWatcherUpdateRequest`.
  //  - `appAdvisorWatcherHoldFiring` / `appAdvisorWatcherReleaseFiring`
  //    (renderer → main `invoke`) pause/resume completion-watcher firing for a
  //    chat while its watcher modal is open, taking
  //    `AppAdvisorWatcherChatFiringHoldRequest`.
  //  - `appAdvisorWatchersCompletedList` (renderer → main `invoke`) returns
  //    recent watcher fires (`fired` / `delivery_failed`, plus `firing`
  //    while delivery is pending) sorted newest first and capped by the
  //    backend — the history complement to the visible snapshot.
  appAdvisorWatchersList: 'app-advisor:watchers-list',
  appAdvisorWatchersCompletedList: 'app-advisor:watchers-completed-list',
  appAdvisorWatcherDelete: REMOTE_IPC_CHANNELS.appAdvisorWatcherDelete,
  appAdvisorWatcherCreate: 'app-advisor:watcher-create',
  appAdvisorWatcherUpdate: 'app-advisor:watcher-update',
  appAdvisorWatcherHoldFiring: 'app-advisor:watcher-hold-firing',
  appAdvisorWatcherReleaseFiring: 'app-advisor:watcher-release-firing',
  appAdvisorWatchersChanged: 'app-advisor:watchers-changed',
  appAdvisorWatcherMessageDelivery: 'app-advisor:watcher-message-delivery',
  // Pipeline Editor — main↔renderer transport for the embedded pipeline-editor
  // chat drawer. Tool envelopes flow `main → renderer` on
  // `pipelineEditorToolRequest` (the main-process round-trip service asks the
  // mounted pipeline editor to read/apply state) and the renderer responds via
  // `pipelineEditorToolResponse`. Mirrors the App Advisor
  // `appAdvisorToolRequest` / `appAdvisorToolResponse` pair.
  pipelineEditorToolRequest: 'pipeline-editor:tool-request',
  pipelineEditorToolResponse: 'pipeline-editor:tool-response',
  // Phase 01g1: the open workflow's or draft's assistant chat scope.
  pipelineEditorResolveWorkflowChatScope:
    'pipeline-editor:resolve-workflow-chat-scope',
  // Phase 02a: acknowledge reconciled revision for a promoted workflow draft.
  pipelineEditorAcknowledgeWorkflowDraftReconciliation:
    'pipeline-editor:acknowledge-workflow-draft-reconciliation',
  // Automations (triggered activities).
  //  - `automationsList` (renderer → main `invoke`) returns the persisted
  //    {@link AutomationsListResponse} snapshot.
  //  - `automationsCreate` / `automationsUpdate` / `automationsDelete` /
  //    `automationsRunNow` / `automationsCancelRun` (renderer → main `invoke`)
  //    take the matching
  //    request payload and resolve with {@link AutomationMutationResponse}.
  //  - `automationsChanged` (main → renderer broadcast) carries the full
  //    snapshot whenever the persisted activity set or recent runs change.
  automationsList: 'automations:list',
  automationsListArchiveImpact: 'automations:list-archive-impact',
  automationsListRuns: 'automations:list-runs',
  automationsCreate: 'automations:create',
  automationsUpdate: 'automations:update',
  automationsDelete: 'automations:delete',
  automationsRunNow: 'automations:run-now',
  automationsCancelRun: 'automations:cancel-run',
  //  - `automationsMoveSchedule` (renderer → main `invoke`, CAN-6917): the
  //    Run in control moves a workflow schedule to the cloud or back; takes
  //    {@link AutomationScheduleMoveRequest} and resolves with
  //    {@link AutomationScheduleMoveResponse}.
  automationsMoveSchedule: 'automations:move-schedule',
  automationsGenerateCron: 'automations:generate-cron',
  automationsGenerateIfCommand: 'automations:generate-if-command',
  automationsChanged: 'automations:changed',
  //  - `automationsShared*` (renderer → main `invoke`) proxy the Canopy Cloud
  //    shared-Automation CRUD (CAN-1581). All are gated main-side on the
  //    `automations-crud-v1` server capability and reject when the connected
  //    server lacks it. Create/update additionally write the author-side
  //    {@link AutomationRemoteMetadata} onto the source activity; delete
  //    clears it on every activity linked to the removed share.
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
  // Per-space notification choices (CAN-3615) — see {@link SpaceNotificationsApi}.
  spaceNotificationsGetSnapshot: 'space-notifications:get-snapshot',
  spaceNotificationsRefresh: 'space-notifications:refresh',
  spaceNotificationsSet: 'space-notifications:set',
  spaceNotificationsChanged: 'space-notifications:changed',
  // External project import (CAN-2439) — see {@link ExternalProjectsApi}.
  externalProjectsDiscover: 'external-projects:discover',
  repoRulesScan: REMOTE_IPC_CHANNELS.repoRulesScan,
  repoRulesApply: REMOTE_IPC_CHANNELS.repoRulesApply,
  repoRulesStatus: REMOTE_IPC_CHANNELS.repoRulesStatus,
  repoRulesCheck: REMOTE_IPC_CHANNELS.repoRulesCheck,
  repoRulesPreview: REMOTE_IPC_CHANNELS.repoRulesPreview,
  editorSetupPresence: REMOTE_IPC_CHANNELS.editorSetupPresence,
  // Read-only composer menus and the plugin picker catalog for controllers
  // without Portal's executor (CAN-5985).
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
  // Claude Workers page — renderer↔main contract for the terminal-mode worker
  // grid. Request channels hydrate/drive cards; event channels push lifecycle
  // transitions from the main-process worker session service.
  workersList: 'workers:list',
  workerCancel: 'workers:cancel',
  workerRetry: 'workers:retry',
  workerStarted: 'workers:started',
  workerUpdated: 'workers:updated',
  workerExited: 'workers:exited',
  // Environments page (version 2): the source of truth for environment
  // configuration. Replies carry stored-secret values, never secret text.
  environmentConfigLoad: 'environment-config:load',
  environmentConfigSave: 'environment-config:save',
  // Code-graph build lifecycle — broadcast from the single off-main
  // build-runner chokepoint so the worktree row can show a "graph building"
  // indicator for both worktree-create builds and agent-invoked
  // BuildOrUpdateCodeGraph builds (see docs/code-graph.md).
  codeGraphBuildStatusChanged: 'code-graph:build-status-changed',
  // Code Graph Controls (Experiments) — renderer↔main contract for the
  // worktree/workspace graph-status summary reads + builds, the generation
  // queue snapshot + reorder, and the queue-changed broadcast. Wire shapes:
  // CodeGraph{Worktree,Workspace}SummaryRequest, CodeGraphUiSummary(Response),
  // CodeGraphGenerationQueueSnapshot, CodeGraphReorderGenerationQueueRequest,
  // CodeGraphIpcError. The existing preferencesSave channel is reused for
  // saving PreferencesData.codeGraph — no new preference channel is added.
  codeGraphGetWorktreeSummary: 'code-graph:get-worktree-summary',
  codeGraphBuildWorktree: 'code-graph:build-worktree',
  codeGraphSchedulePerformanceBuild: 'code-graph:schedule-performance-build',
  codeGraphGetWorkspaceSummary: 'code-graph:get-workspace-summary',
  codeGraphBuildWorkspace: 'code-graph:build-workspace',
  codeGraphGetGenerationQueue: 'code-graph:get-generation-queue',
  codeGraphReorderGenerationQueue: 'code-graph:reorder-generation-queue',
  codeGraphGenerationQueueChanged: 'code-graph:generation-queue-changed',
  // Device-to-device remote control. The renderer-facing channels run on the
  // machine the user is sitting at; `remoteControlListDirectory` is served by
  // the controlled machine for the remote path picker.
  remoteControlGetState: 'remote-control:get-state',
  remoteControlStateChanged: 'remote-control:state-changed',
  remoteControlOpenMachine: 'remote-control:open-machine',
  remoteControlSetAllowIncoming: 'remote-control:set-allow-incoming',
  remoteControlSetAllowRemoteUpdates: 'remote-control:set-allow-remote-updates',
  remoteControlSetAllowWebPreview: 'remote-control:set-allow-web-preview',
  remoteControlSetInventorySyncEnabled:
    'remote-control:set-inventory-sync-enabled',
  remoteControlStartPairing: 'remote-control:start-pairing',
  remoteControlCancelPairing: 'remote-control:cancel-pairing',
  remoteControlRespondToPairing: 'remote-control:respond-to-pairing',
  remoteControlForgetDevice: 'remote-control:forget-device',
  remoteControlDisconnectController: 'remote-control:disconnect-controller',
  // Updates a paired computer that runs an older protocol (CAN-5899).
  remoteControlUpdateHost: 'remote-control:update-host',
  remoteControlInvoke: 'remote-control:invoke',
  remoteControlSend: 'remote-control:send',
  remoteControlPush: 'remote-control:push',
  remoteControlUpload: 'remote-control:upload',
  remoteControlPathPickerRequest: 'remote-control:path-picker-request',
  remoteControlPathPickerResolve: 'remote-control:path-picker-resolve',
  remoteControlListDirectory: 'remote-control:list-directory',
  // The main window's per-computer API (CAN-7761): hold a paired computer's
  // windowless session, call and send on its one-window channels, read its
  // state. This computer's own windows only; main refuses bridges and
  // windows showing another computer.
  remoteControlComputerHold: 'remote-control:computer-hold',
  remoteControlComputerRelease: 'remote-control:computer-release',
  remoteControlComputerInvoke: 'remote-control:computer-invoke',
  remoteControlComputerSend: 'remote-control:computer-send',
  remoteControlComputerState: 'remote-control:computer-state',
  // Runs an update step on a held computer that needs an update before the
  // two can connect (CAN-7770); same windows only.
  remoteControlComputerUpdate: 'remote-control:computer-update',
  // This computer's own project facts for matching them with paired copies
  // (CAN-7766); a local read, never sent to another computer.
  remoteControlComputerProjectFacts: 'remote-control:computer-project-facts',
  // main → window: PairedComputerWindowEvent, only to windows holding it.
  remoteControlComputerEvent: 'remote-control:computer-event',
  // Opens (or replaces) the ten-minute, single-use pairing link window.
  remoteControlOpenPairingWindow: 'remote-control:open-pairing-window',
  remoteControlClosePairingWindow: 'remote-control:close-pairing-window',
  remoteControlPairingEvent: 'remote-control:pairing-event',
  // Agent request to open or close this window's Remote Control dialog
  // (CAN-7298). Payload: RemoteControlDialogRequest.
  remoteControlDialogRequest: 'remote-control:dialog-request', // main → renderer event
  // Served by the controlled machine: its stable install identifier, read
  // through the Portal state store's identity boundary.
  remoteControlInstallId: 'remote-control:install-id',
  // Connect Slack on this computer (CAN-7606): turns on Listen for Slack
  // mentions and Allow incoming, pairs this computer for agents with no
  // prompt when needed, and opens the browser to Slack's sign-in. Local only.
  slackConnectThisComputer: 'slack:connect-this-computer',
  // Sets this computer up for one messaging channel before that channel's
  // own step (Telegram's link, a webhook token): turns on its listening and
  // Allow incoming, pairs it for agents with no prompt when needed or
  // repairs it, and answers its agent remote id. The same setup Connect
  // Slack runs. Payload: a MessagingChannelId. Local only.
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
  InitializeWorktreeModeRequest,
  InitializeWorktreeModeResponse,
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

// ---------------------------------------------------------------------------
// Hook chat plugin dependency inspector (Phase T7)
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// Recommended plugins inspector (canopy.json.plugins)
//
// The renderer surfaces source-controlled plugin recommendations from
// `canopy.json.plugins` and lets the user accept (install + select) or
// dismiss (opt-out) each one. The shapes below mirror the hook chat
// dependency inspector intentionally so the same install codepaths used by
// `HookChatPluginInstallDialog` can be reused. Keep `installSpec` in sync
// with `HookChatPluginDependencyItem.installSpec`.
// ---------------------------------------------------------------------------

/**
 * Discriminated union describing how a recommended plugin can be installed.
 * Mirrors {@link HookChatPluginDependencyItem.installSpec} so the renderer's
 * existing install dialog works for both surfaces.
 */
export type RecommendedPluginInstallSpec =
  | { kind: 'skill'; repo: string; skillName: string }
  | { kind: 'plugin'; repo: string; pluginName: string };

export interface RecommendedPluginItem {
  /** Canonical {@link getShareablePluginRefKey} string for the ref. */
  key: string;
  kind: 'skill' | 'plugin' | 'claude_plugin' | 'codex_plugin';
  displayName: string;
  displaySource: string;
  ref: ShareablePluginRef;
  /** True when the ref already resolves to an installed catalog entry. */
  installed: boolean;
  /** True when the ref is currently in the workspace default plugin selections. */
  selectedByDefault: boolean;
  /** True when the ref's key is present in `recommendedPluginOptOutKeys`. */
  optedOut: boolean;
  /**
   * Installability classification:
   * - `installed` covers builtin skills and matched catalog entries.
   * - `installable` requires github source (skill) or github marketplace (plugin).
   * - `unavailable` covers refs that cannot be auto-installed (e.g. unknown source).
   */
  installState: 'installed' | 'installable' | 'unavailable';
  /**
   * Suggested action for the renderer:
   * - `none`        — ref is already installed and selected by default.
   * - `select`      — ref is installed but not selected; only selection changes.
   * - `install-and-select` — ref is installable and not yet installed/selected.
   */
  action: 'none' | 'select' | 'install-and-select';
  /** Present when {@link installState} is `installable`. */
  installSpec?: RecommendedPluginInstallSpec;
  /** Present when {@link installState} is `unavailable`. */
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
  /** All recommendations (installed, installable, opted-out, etc.). */
  items: RecommendedPluginItem[];
  /**
   * Subset of {@link items} that should drive the auto-prompt: not yet
   * installed/selected and not currently opted-out.
   */
  promptItems: RecommendedPluginItem[];
  /** Environment requirements declared alongside plugin recommendations. */
  requirements: PipelinePackageReadiness['requirements'];
}

export interface ApplyRecommendedPluginsRequest {
  workspaceId: string;
  worktreeId: string;
  repoId?: string;
  /**
   * Recommendations the user wants to install (if missing) and select by
   * default. These are also implicitly removed from opt-outs.
   */
  selectedKeys: string[];
  /** Recommendations to silence by adding to `recommendedPluginOptOutKeys`. */
  optOutKeys: string[];
  /**
   * Recommendations whose opt-out should be cleared without selecting them
   * (used by the settings panel `Suggest again` action). The apply service
   * removes only these keys from `recommendedPluginOptOutKeys`. Keys not in
   * any of the three arrays are left untouched.
   */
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
  AiCreditsRoutingState,
  AgentSenderProvenance,
  ClaudeTerminalRuntimeState,
  ChatSendMessageRequest,
  ChatQueueOrigin,
  ChatCancelRequest,
  ExternalProjectProvider,
  FileTabViewMode,
  ShowFilesWorkspaceTarget,
  ShowFilesChatOrigin,
  ShowFilesPresentation,
  ShowFilesPresentationReason,
  SharedRunMetadata,
  AppliedOrgMemoryTurn,
  PersistedChatTab,
  ChatTabsFile,
  ArchivedChatSummary,
  ChatRuntimeState,
  ChatCommandOutcome,
  PersistedCommandReceipt,
  RemoteControlChatSendIdentity,
  ChatSendTurnOverride,
  ChatSendAutomationDispatch,
  ChatStateChange,
  ChatGetStateRequest,
  ChatTranscriptPageRequest,
  ChatTranscriptSearchRequest,
  ChatTranscriptSearchResult,
  ChatToolOutputRequest,
  ChatTranscriptContentRequest,
  ChatTranscriptBlocksRequest,
  ChatTranscriptBlocksPage,
  ChatToolOutputResponse,
  ChatVisualReadResponse,
  ArchivedContainerKind,
  ArchivedContainerViewerTab,
  ApprovalRequestEvent,
  McpQuestion,
  McpQuestionAnswer,
  PendingSystemInstruction,
  SharedContainerBlockedReason,
  SharedContainerInviteAudience,
  SharedContainerAccessBlockReason,
  SharedContainerAccess,
  CodeGraphUiState,
  OllamaServerStatus,
  OllamaInstallationSource,
  OllamaInstallProgressPhase,
  NavigationPage,
  PluginsManagementSectionId,
  AppAdvisorUiStateEnvelope,
  AppAdvisorWindowLayout,
  AuthTerminalProvider,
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
  SharedContainerBlockedReason,
  SharedContainerInviteAudience,
  SharedContainerAccessBlockReason,
  SharedContainerAccess,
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
} from '@canopy/agent-transcript/chat-state/types';
export {
  TELEMETRY_SHARING_SCOPES,
  EXTERNAL_PROJECT_PROVIDERS,
  PLUGINS_MANAGEMENT_SECTIONS,
  APP_ADVISOR_REPO_RULES_MODAL_SOURCES,
} from '@canopy/agent-transcript/chat-state/types';
