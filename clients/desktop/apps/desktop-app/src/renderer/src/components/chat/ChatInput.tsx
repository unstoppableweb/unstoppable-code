import { leftoverHarnessOf } from '@canopy/agent-transcript/lib/leftover-harness';
import type { ThinkingLevel } from '@canopy/protocol/thinking';
import { ComposerPlaceholderContext } from './composerPlaceholderContext';
import {
  LiveShareMentionMenu,
  LiveShareQuoteReference,
  LiveShareRoomAttachments,
} from '@canopy/ui-app/sharing';
import { withLiveShareMarkers } from '@canopy/protocol/untrusted-quote';
import { POSTHOG_REPLAY_BLOCK_CLASS } from '@canopy/desktop-instrumentation/posthog-replay-privacy';
import { useLiveShareRoomComposerState } from '@/live-share/useLiveShareRoomComposerState';
import { RoomRecipientControl } from '@/live-share/RoomRecipientControl';
import {
  useLiveShareQuoteStore,
  type LiveShareAttachedQuote,
} from '@/live-share/live-share-comments';
import { saveChatPluginSelections } from '@/lib/chatPluginSelectionSave';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { isPlanProposal } from '@canopy/desktop-shared/plan-review';
import { mintFenceTokenFor } from '@/stores/chat/paired-computer/dispatch-fence';
import { activeChatSelection } from '@/stores/chat/active-chat-selection';
import { holdChatSend } from '@/stores/chat/chat-sends-in-flight';
import { createPairedChat } from '@/stores/chat/paired-create-chat';
import { resumeFailureUserIndex } from '@canopy/protocol/session-recovery';
import {
  DictationComposerRow,
  SessionResumeNotice,
} from '@canopy/ui-shared/components';
import { chatModelRecoveryTarget } from '@/lib/composerModelRecoveryTarget';
import { OrgProjectConnectorsNoticeHost } from './OrgProjectConnectorsNoticeHost';
import type { ModelRecoveryFreshness } from '@/lib/modelRecoveryLease';
import { creditNoticeVisibility } from '@canopy/ui-shared/lib';
import { useSuggestionsClaimApi } from '@canopy/ui-app/suggestions';
import { isShortcutEvent } from '@canopy/ui-app/find';
import { importedChatNoticeTitle } from '@/components/import-projects/importProjectsCopy';
import { useDesktopFilesGuestGate } from '@/hooks/useDesktopFilesGuestGate';
import {
  isPlanModeReadOnly,
  isGenuinePlanModeUse,
} from '@canopy/ui-shared/lib/plan-mode-suggestion';
import {
  GitHubStarPrompt,
  PlanModeHint,
  useGitHubStarPrompt,
  usePlanModeSuggestion,
  useComposerHintActivity,
  ClaudeModsComposerNotice,
  ClaudeProjectServersNotice,
  type ComposerMenuCommandOutcome,
  type ComposerMenuPick,
} from '@canopy/ui-app';
import { getPlanModeHintStore } from '@/lib/planModeHint';
import { reportRendererConsoleError } from '@/lib/renderer-error-logging';
import {
  subscribePlanWorkflowRequests,
  takePlanWorkflowRequest,
} from '@/lib/chat/plan-workflow-request';
import { trackPlanModeHintAction } from '@/lib/planModeHintTelemetry';
import { getGitHubStarPromptStore } from '@/lib/githubStarPrompt';
import { trackGitHubStarPromptAction } from '@/lib/githubStarPromptTelemetry';
import { useGitHubStarPromptLogin } from '@/hooks/useGitHubStarPromptLogin';
import {
  COMPACT_CHIPS_BREAKPOINT_REM,
  CHAT_COMPOSER_MIN_TEXT_WIDTH_PX,
  ComposerStatusRow,
  expandedComposerEditorContainerClassName,
  ONE_LINE_COMPOSER_CLASS_NAMES,
  TERMINAL_MODE_ERROR_SHELL_CLASS,
  TERMINAL_MODE_SHELL_CLASS,
  TerminalModeLabel,
  useAnimatedComposerBox,
  useComposerWidthCompact,
  useOneLineComposer,
  offeredPromptSuggestion,
  promptSuggestionKeyAction,
  PromptSuggestionKeyHint,
} from '@canopy/ui-shared';
import { usePromptSuggestionsEnabled } from '@/lib/prompt-suggestions-preference';
import {
  usePromptSuggestionEntry,
  usePromptSuggestionStore,
} from '@/stores/promptSuggestionStore';
import { isClaudeTurnLimitMessage } from '@canopy/agent-transcript';
import {
  pairedModelWriteInFlight,
  pairedPickerAutoOption,
} from './paired-model-picker';
import {
  ClaudeModStatusDrawer,
  ComposerWorkDrawer,
  LifetimeLimitNotice,
  RemoteControlModelPicker,
  useClaudeModBandKinds,
  readChatSelection,
  useClaudeModComposerAnswerer,
  useClaudeModSurfaceToasts,
  type ClaudeModComposerAnswerer,
} from '@canopy/ui-app';
import { deriveChatWorkflowCapabilities } from '@canopy/app-core';
import { ClaudeConnectorNotice } from '@canopy/ui-app/chat-panel';
import {
  ComposerTipArbiterProvider,
  UnresolvedCapabilitySelection,
  FieldError,
} from '@canopy/ui-shared/components';
import { pickProvider } from '@/lib/pickProvider';
import { useComposerMenu } from '@/hooks/useComposerMenu';
import {
  buildComposerCommands,
  getComposerAction,
} from '@/lib/composerCommands';
import { requestModelPickerOpen } from '@/lib/composerShortcutRequests';
import {
  consumeChatPanelReveal,
  subscribeChatPanelReveal,
} from '@/lib/chatPanelReveal';
import {
  lazy,
  memo,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ClipboardEvent,
  type JSX,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import {
  QuestionPrompt,
  QuestionSkipButton,
} from '@canopy/ui-shared/components/chat/QuestionPrompt';
import { questionPromptPlaceholder } from '@canopy/ui-shared/components/chat/useQuestionPrompt';
import {
  setQuestionPromptClosed,
  useQuestionPromptClosed,
} from '@canopy/ui-shared/components/chat/question-prompt-progress';
import { isTypingOutside } from './ComposerPrompt';
import { useRefocusAfterPromptClose } from '@canopy/ui-shared/components/chat/useRefocusAfterPromptClose';
import {
  selectComposerQuestion,
  useComposerQuestionPrompt,
  type ComposerPendingQuestion,
  type ComposerQuestionDelivery,
} from './useComposerQuestionPrompt';
import { SecretRequestComposerPrompt } from './SecretRequestComposerPrompt';
import { placeClaudeModFill } from './claude-mod-fill-take-back';
import {
  AgentSecretsComposerControl,
  AgentSecretsComposerRestartNotice,
} from './AgentSecretsComposerControls';
import { useChatAgentSecrets } from '@/hooks/useChatAgentSecrets';
import { useWebCoreChatSecrets } from '@/hooks/useWebCoreChatSecrets';
import { usePastedSecretGuard } from './usePastedSecretGuard';
import { useActivityStore } from '@/stores/activityStore';
import {
  pendingQuestionForComposer,
  useAppAdvisorStore,
} from '@/stores/appAdvisorStore';
import { useComposerQuestions } from './useComposerQuestions';
import {
  Editor,
  Element as SlateElement,
  Node as SlateNode,
  type Descendant,
  Transforms,
} from 'slate';
import { ReactEditor } from 'slate-react';
import {
  clearResumedChatUsageLimitBanner,
  resolveLaneForTarget,
  resolveProviderDefaults,
  resolveTabDefaults,
  ownSubmittedInputs,
  useChatStore as useLiveChatStore,
  useChatTabRenderState,
  type ChatRenderTarget,
  type ChatTab,
  type PendingPlanExit,
} from '@/stores/chatStore';
import { isScopeRevisionedLive } from '@/stores/chat/slices/revisioned';
import type { QueuedWithoutDispatchLocation } from '@/stores/chat/types';
import {
  useChatSurfaceScope,
  useChatSurfaceStore,
} from '@/stores/chat/surface-store';
import {
  approvalDefaultCacheKey,
  getApprovalDefaultsGeneration,
  subscribeApprovalDefaultsGeneration,
} from '@/stores/chat/approval-defaults';
import {
  hasOpenModalDialogAbove,
  useCancelRunningChatShortcut,
  useCancelShortcutConfirmationStore,
} from './useCancelRunningChatShortcut';
import { useFeatureFlagsStore } from '@/stores/featureFlagsStore';
import {
  chatFailurePlace,
  failureDetails,
  raiseActionFailure,
  type ActionFailureInput,
} from '@/stores/actionFailureStore';
import { useGitHubStore } from '@/stores/githubStore';
import { useProjectsStore } from '@/stores/projectsStore';
import { useResourceMonitorStore } from '@/stores/resourceMonitorStore';
import { useNavigationStore } from '@/stores/navigationStore';
import { useModelCatalogStore } from '@/stores/modelCatalogStore';
import {
  getRendererBillingLaneFactsVersion,
  subscribeRendererBillingLaneFacts,
} from '@/stores/billingLaneRuntime';
import {
  getRendererModelFactsVersion,
  getRendererModelPolicy,
  subscribeRendererModelFacts,
} from '@/stores/modelPolicyRuntime';
import { useGlobalPluginDefaultsStore } from '@/stores/globalPluginDefaultsStore';
import {
  useOrganizationLayer,
  useOrganizationLayerStore,
} from '@/stores/organizationLayerStore';
import {
  allowedOrganizationItemsOf,
  organizationSkillDisplayName,
  withOnlyAllowedOrganizationRefs,
  type OrganizationLayerView,
} from '@canopy/desktop-shared/lib/organization-capabilities';
import {
  OrganizationItemsLeftOutNotice,
  type OrganizationItemLeftOut,
  PluginsPickerDefaultsChangedError,
  RecommendedConnectorsHintHost,
  useRecommendedConnectorCues,
} from '@canopy/ui-app/capability';
import { useDesktopInstalledItemStatuses } from '@/hooks/useDesktopInstalledItemStatuses';
import {
  recommendedToolsOffItems,
  type CollectionMcpRefs,
} from './recommended-tools-off';
import { recommendedConnectorsHintSeen } from '@/lib/recommendedConnectorsHint';
import { bringMainWindowForward } from '@/lib/panels/main-window-focus';
import { usePanelOwnerDocument } from '@/lib/panels/panel-owner-document';
import { usePanelVisible } from '@canopy/ui-app/panel-contexts';
import {
  editChatPlugins,
  saveMenuPluginSelections,
} from '@/lib/chatPluginEditing';
import {
  chatInheritsProjectDefaults,
  chatSurfaceUsesGlobalPluginDefaults,
  effectiveChatPluginSelections,
  globalConnectorsLeftOut,
  organizationLayersFor,
  splitChosenChatPluginSelections,
  subtractPluginSelections,
  unionPluginSelections,
  type InheritedPluginLayers,
} from '@canopy/desktop-shared/lib/effective-plugin-selections';
import { normalizePluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import { queueDesktopTryItSelectionUpdate } from '@/lib/tryItContinuationRunner';
import {
  chatTabHasConversationContent,
  connectorScopeForOwner,
  connectorScopeWorkspaceId,
  getProjectConnectorScope,
  getProjectPluginDefaults,
  getProjectPluginTombstones,
  usesStampedChatDefault,
} from '@/stores/chat/tab-utils';
import { NewChatModelReplacedNotice } from './NewChatModelReplacedNotice';
import { useNewChatModelReplacement } from './useNewChatModelReplacement';
import { inheritedDefaultLayers } from '@/lib/chatPluginEditing';
import { brandText, getBrandSourceRepository } from '@/lib/brand';
import { isCoworkChatTarget } from '@/lib/cowork';
import { isPairedComputerTask } from '@/lib/panels/paired-computer-support';
import { canRetryChatAntigravityDefault } from '@/stores/chat/context';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import {
  localComposerPluginControls,
  holdsQueuedInput,
  pairedPlanCard,
  readOnlyPlanHoldsComposer,
} from '@/lib/paired-computer-scope-capabilities';
import { isWebCoreScope, webCoreLocalId } from '@/lib/chat-authority';
import {
  readPairedAvailabilityAgain,
  registerPairedAvailabilityTarget,
} from '@/paired-computers/paired-computers-sidebar-store';
import { pairedComputerAddress } from '@/stores/remoteControlStore';
import { usePairedApprovalModeDefault } from './usePairedApprovalModeDefault';
import { composerEffortControl } from './composerEffortControl';
import {
  pairedComputerModelLabel,
  pairedChatThinkingLevels,
  pairedChatHasPersistent,
  pairedComputerPickerModels,
  pairedCatalogNotice,
  pairedComputerProviderAvailability,
  pairedPickedRoute,
  pairedPickerLockedHarness,
  pairedTaskCatalog,
  usePairedComputerModelCatalogStore,
} from '@/stores/chat/paired-computer/model-catalog';
import { CloudChatPluginsPicker } from '@/cloud-chats/CloudChatPluginsPicker';
import { PairedChatPluginsPicker } from '@/paired-computers/PairedChatPluginsPicker';
import { CloudTaskCreationNotice } from '@/cloud-chats/CloudTaskCreationNotice';
import {
  CloudChatDeletedNotice,
  CloudChatFilesNotAttachedNotice,
} from '@/cloud-chats/CloudChatDeletedNotice';
import { useCloudChatDeleted } from '@/stores/chat/web-core/task-deletions';
import { WebCoreModelCatalogNotice } from '@/cloud-chats/WebCoreModelCatalogNotice';
import { presentedCloudStop } from '@/stores/chat/cloud-stop';
import { liveReplyKey } from '@/stores/chat/web-core/live-replies';
import { useCloudSandboxState } from '@/stores/chat/web-core/sandbox-states';
import { useWebCoreStartingTurnStore } from '@/stores/chat/web-core/starting-turns';
import {
  loadWebCoreModels,
  reloadWebCoreModels,
  webCoreChatId,
} from '@/stores/chat/web-core';
import { useWebCoreFastModeStore } from '@/stores/chat/web-core/fast-mode';
import type { CodexSpeed } from '@canopy/protocol/automations';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import {
  useWebCoreModelCatalogStore,
  webCoreModelLabel,
  webCoreModelList,
  webCoreLockedAccess,
  webCoreModelOption,
  webCorePickerModels,
  webCoreThinkingLevels,
} from '@/stores/chat/web-core/model-catalog';
import {
  CONTACT_ORG_ADMIN_COPY,
  useUnlockModelsAction,
} from '@/lib/openBillingPage';
import { settingsActionErrorCopy } from '@canopy/ui-app/settings/errors';
import { resolveComposerWorkflowGates } from './composer-workflow-gates';
import { composerHasSendableContent } from '@canopy/ui-app/code/composer/composer-send-content';
import {
  isChatAttachmentShortcutTarget,
  OPEN_CHAT_ATTACHMENTS_EVENT,
} from '@/lib/chatAttachmentShortcut';
import { useComposerActions } from '@/hooks/useComposerActions';
import { useComposerShortcutRequests } from '@/hooks/useComposerShortcutRequests';
import { DICTATION_SHORTCUT_LABEL } from '@/lib/keyboardShortcuts';
import {
  PROMPT_STASH_EVENT,
  type ComposerShortcutScope,
} from '@/lib/composerShortcutRequests';
import {
  useCanopyClient,
  useOnboardingTipsStore,
  onboardingTipTranscript,
} from '@canopy/app-state';
import { useTerminalComposerMode } from '@canopy/ui-app/code/composer/terminal-mode';
import {
  OnboardingTipSlot,
  useFirstSteerNoteArming,
  type OnboardingTipContext,
} from '@canopy/ui-app/onboarding-tips';
import type { OnboardingTipId } from '@canopy/protocol/onboarding-tips';
import { runCommandInTerminal } from '@canopy/ui-app/script-actions/run-command-in-terminal';
import {
  caretOnFirstLine,
  ScriptTypeaheadMenu,
  useScriptTypeahead,
} from '@canopy/ui-app/script-actions/typeahead';
import { desktopTerminalRunHost } from '@/lib/script-actions-terminal-host';
import { usePanelPlacement } from '@/lib/panels/panel-placement-context';
import {
  getWorktreeCacheKey,
  isFileIndexStale,
  useFileListStore,
  useRetainFileIndex,
  withRetainedFileIndex,
} from '@/stores/fileListStore';
import { useScopeCapabilities } from '@/hooks/useScopeCapabilities';
import { useStore } from 'zustand';
import { useShallow } from 'zustand/react/shallow';
import { cloudCoworkStore } from '@/cloud-chats/cloud-cowork-store';
import {
  cloudWorkspaceOwner,
  navigationOwnsCloudWorkspace,
} from '@/cloud-chats/cloud-unlock-owner';
import {
  localSendOwner,
  ownsLocalSend,
  watchLocalSendOwner,
} from '@/stores/chat/local-send-owner';
import {
  hasOwnedDraft,
  usePendingReturns,
  detachSentMessage,
  dropWhenSent,
  holdDisplacedReturn,
  holdSentDraft,
  followsLocalSend,
  holdSentMessage,
  holdLeavingSend,
  keepSentFiles,
  holdReturnedId,
  releasePressedDraft,
  returnedIdToSend,
  holdSubmittingChat,
  sentDraftOutcome,
  settleSentDraft,
  dropWaitingReturn,
  returnDisplacedSend,
  takeDisplacedSend,
  type OwnedDraft,
  ownPressedDraft,
  isPrivateReturn,
  isSentDraft,
  messagesForRecall,
  returnedMessageId,
  rememberReturnedDraft,
  rememberReturnedInputs,
} from '@/stores/chat/local-refusal';
import {
  resolveSendIdentity,
  useWorkspaceContextStore,
} from '@/stores/workspaceContextStore';
import {
  DEFAULT_APPROVAL_DEFAULTS,
  DEFAULT_MODEL,
  DEFAULT_TERMINAL_DRAWER_HEIGHT,
  type ApprovalMode,
  APP_ADVISOR_PROJECT_ID,
  APP_ADVISOR_WORKTREE_ID,
  CODE_REVIEW_CHAT_PROJECT_ID,
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  type AgentProviderType,
  type AttachmentMeta,
  type AgentModelConfig,
  type ChatAttachmentPromptContext,
  type HandoffSummaryModelUnavailable,
  type ChatModel,
  type ModelHarness,
  type ChatTabPluginSelections,
  type FileIndexResponse,
  type FileReference,
  type RepoFileIndex,
  type ScheduledActivity,
  type SlashCommandData,
  canSwitchProviderInPlace,
  clampThinkingLevelForModel,
  getAgentModelSelectionId,
  getEffectiveSupportedThinkingLevelsForModel,
  getExecutionHarnessForModel,
  getProviderForModel,
  modelConfigForProviderSupportsFastMode,
  resolveOverallDefault,
  getModelDisplayName,
  isChatAttachmentPromptKind,
  DEFAULT_CREDITS_CODEX_MODEL,
  isAgentModel,
  isTerminalBackedInterfaceMode,
} from '@canopy/desktop-shared/types';
import { computeUsageLimitResumePrompt } from '@canopy/execution-engine/lib/usage-limit-resume-prompt';
import { normalizeEpochMs } from '@canopy/desktop-shared/ai-credits-routing-state';
import { helperNoBillingSourceMessage } from '@canopy/desktop-shared/helper-no-billing-source-message';
import {
  EMPTY_COMPLETION_RESUME_PROMPT,
  buildEmptyCompletionRetryPrompt,
  type EmptyCompletionRecoveryView,
} from '@/stores/chat/empty-completion';
import { EmptyCompletionRecoveryNotice } from './EmptyCompletionRecoveryNotice';
import { StoppedTurnResumeNotice } from './StoppedTurnResumeNotice';
import { EarlierSendNotice } from './EarlierSendNotice';
import {
  clearStopFailedNotice,
  sendIdentityLoaded,
} from './composer-press-notices';
import { ReturnedMessageNotice } from './ReturnedMessageNotice';
import { HandoffModelRepairNotice } from './HandoffModelRepairNotice';
import {
  HandoffModelUnavailableError,
  handoffModelRepairOffersRetry,
} from '@/lib/handoff-model-repair';
import { InterruptedTurnResumeNotice } from './InterruptedTurnResumeNotice';
import {
  dismissInterruptedTurnResume,
  interruptedTurnResumeKey,
  resumeInterruptedTurn,
  shouldShowInterruptedTurnResume,
  shouldShowStoppedTurnResume,
  useInterruptedTurnResumeStore,
} from '@/stores/chat/interrupted-turn-resume';
import type {
  PipelineData,
  PipelineModelAliasPreference,
  PipelinePluginCollectionPreference,
  PipelinePreferenceLocator,
} from '@canopy/execution-engine/types/pipeline';
import {
  resolveEffectiveProviderType,
  selectDiscoverySlashCommands,
} from '@/lib/chatDiscovery';
import { resolveDiscoveryProviderType } from '@/stores/chat/discovery';
import { ChatPluginsModal } from './ChatPluginsModal';
import { PlanDetectionBanner } from './PlanDetectionBanner';
import { SkillShareNudgeBanner } from './SkillShareNudgeBanner';
import { SkillSuggestionBannerHost } from './SkillSuggestionBannerHost';
import {
  AiCreditsRoutingStatusBanner,
  SubscriptionAvailabilityNotice,
} from './AiCreditsRoutingStatusBanner';
import { useSubscriptionSwitch } from './useSubscriptionSwitch';
import { useEffectiveAiCreditsRouting } from '@/hooks/useEffectiveAiCreditsRouting';
import { useSessionCreditsRoutingResetLookup } from '@/hooks/useSessionCreditsRoutingResetLookup';
import { useAiCreditsUsage } from '@/hooks/useAiCreditsUsage';
import { useResumeInterruptedTurnOnAiCredits } from '@/hooks/useResumeInterruptedTurnOnAiCredits';
import { ModelUnlockConfirmedBanner } from './ModelUnlockConfirmedBanner';
import { ModelUnlockPendingBanner } from './ModelUnlockPendingBanner';
import { ModelGatewayKeyBanner } from './ModelGatewayKeyBanner';
import { ToolApprovalDock } from './ToolApprovalDock';
import {
  canApprovalTakeFocus,
  typedRecently,
} from '@canopy/ui-shared/lib/approval-focus-policy';
import { hasPendingApprovalForChat } from '@/stores/chat/pending-approvals';
import { ChatBackgroundTray } from './ChatBackgroundTray';
import { useComposerWorkDrawerLink } from './composer-work-drawer-context';
import { AiCreditsUsageLimitBanner } from './AiCreditsUsageLimitBanner';
import {
  formatUsageLimitCheckTimeLabel,
  formatUsageLimitTimeLabel,
} from '@/lib/usage-limit-time-label';
import { NoBillingSourceBanner } from './NoBillingSourceBanner';
import { useUnbillableModelSwitch } from '@/lib/unbillableModel';
import {
  strandedSwitchTarget,
  useStrandedGatewayModel,
} from '@/lib/strandedGatewayModel';
import { useLocalModelUnavailable } from '@/lib/localModelAvailability';
import { FirstSendFailedSlot } from './FirstSendFailedSlot';
import { keepNoticesOffComposer } from '@/lib/composerClearance';
import { usePanelHostState } from '@/lib/panels/panel-host-context';
import { TransientRetryBanner } from './TransientRetryBanner';
import { GatewayTurnFailedSlot } from './GatewayTurnFailedSlot';
import {
  latestGatewayTurnId,
  useGatewayTurnFailure,
} from '@/stores/gatewayTurnFailureStore';
import { openClaudeModPluginDetails } from './open-claude-mod-plugin-details';
import { SendRefusalNotice } from './CopilotRefusalNotice';
import { ScheduledAutomationsNotice } from './ScheduledAutomationsNotice';
import { TryItSignInBanner } from './TryItSignInBanner';
import {
  chatBannerKey,
  useAiCreditsBannerStore,
  useAiCreditsRoutingActive,
  useVisibleUsageLimitBanner,
  type ChatBannerTarget,
} from '@/stores/aiCreditsBannerStore';
import {
  canRestoreComposerDraft,
  applyComposerRecovery,
  decideComposerRecovery,
} from '@canopy/ui-app/composer-recovery';
import {
  composerRecoveryHead,
  composerRecoveryKey,
  composerRecoveryStore,
  composerRecoveryTranscript,
  handOffComposerRecoveryToQueue,
  restoreRejectedComposerInputs,
  settleAcceptedComposerRecovery,
} from '@/stores/composerRecoveryStore';
import { draftHasContent } from '@/lib/chat-draft-content';
import { useHeldQueueComposerRecovery } from '@/hooks/useHeldQueueComposerRecovery';
import { useCatchingUpLag } from '@/stores/ingestionLagStore';
import {
  isGatewayOnlyModel,
  isOrgGatewayRoute,
  resolveGatewayModelEntry,
  parseOrgGatewayModelId,
  resolveOrgGatewayAiGatewayId,
  resolveOrgGatewayOrganizationId,
} from '@canopy/execution-engine/lib/gateway-model-availability';
import {
  nativeSendableModels,
  personalGatewaySendableModels,
  personalGatewaySwitch,
} from '@/stores/chat/defaults';
import { findEquivalentModel } from '@canopy/desktop-shared/lib/model-identity';
import { useDesktopAiGatewayEntry } from '@/components/aiGateway/DesktopAiGatewayEntry';
import { openPendingPlanExit } from '@/lib/plans/open-tracked-plan';
import { PlanReadyPipelineModal } from './PlanReadyPipelineModal';
import { usePipelineRunWatcher } from '@/components/activity/usePipelineRunWatcher';
import { ModelPicker } from './ModelPicker';
import {
  chatMessageSendSurfaceForProject,
  trackChatComposerSend,
} from '@/lib/chatMessageSendTelemetry';
import { notifyAcceptedWorktreeTurn } from '@/components/onboarding-tips/homeSendEvents';
import {
  resolveAiCreditsDuration,
  hasConfirmedPayer,
  resolveChatBillingFramework,
  resolveCreditsModelRoutability,
  shownPayer,
  type AiCreditsDuration,
  type ChatBillingResolution,
  type BillingFramework,
} from '@/lib/chatBillingFramework';
import {
  pressBilling,
  showBillingSource,
  shownBillingSource,
} from '@/lib/pressedBilling';
import {
  useAccountProxyRoutes,
  useAccountProxyStatus,
} from '@/stores/accountProxyStore';
import { useChatUsesClaudeLogin, useProxyChatPin } from './useProxyChatPin';
import type { ProviderSourceId } from '@canopy/app-state/provider-choice';
import {
  accountUsageLimits,
  buildDesktopAccountSources,
  buildDesktopGatewaySource,
  type DesktopChoiceModel,
  type DesktopProviderChoiceContext,
} from './providerChoice/providerChoiceFacts';
import {
  continueOnCreditsModel,
  type CreditsModelSwitchResult,
  type CreditsModelSwitchTarget,
} from '@/lib/creditsModelSwitch';
import { useAiCreditsAvailability } from '@/hooks/useAiCreditsAvailability';
import { useProviderAvailabilityForCredits } from '@/hooks/useProviderAvailability';
import { useThinkingHarness } from './useThinkingHarness';
import { DirectoryPicker } from './DirectoryPicker';
import { UsageIndicator } from './UsageIndicator';
import { getSlashCommandInsertText } from '@/hooks/useSlashCommands';
import { useInvocableInventory } from '@/hooks/useInvocableInventory';
import {
  buildSlashInventoryCommands,
  flattenCollectionRefs,
  runInventorySelection,
  type CollectionEnabledRefs,
  inventoryRowNeedsResolution,
} from '@/lib/slashInvocableInventory';
import { createEmptySelections } from '@/lib/pluginSelections';
import {
  mergeAgentChatPluginSelections,
  stripAgentOnlyChatPluginSelections,
} from '@/lib/chatPluginSelections';
import { useComposerTurnActivity } from '@/hooks/useComposerTurnActivity';
import { useStuckAgentTimer } from '@/hooks/useStuckAgentTimer';
import {
  ComposerEditor,
  type ComposerDensity,
  buildEditorValueFromMessage,
  createChatEditor,
  focusEditor,
  readEditorDraft,
  resetEditor,
  restoreEditorContent,
  serializeEditorValue,
  createEmptyValue,
} from '@canopy/ui-rich/editor';
import type {
  FileReferenceElement,
  SerializedFileReference,
} from '@canopy/ui-rich/types';
import { VoiceInputButton } from '../shared/VoiceInputButton';
import { VoiceDictationErrorModal } from '../shared/VoiceDictationErrorModal';
import {
  useDictationSend,
  useVoiceTranscription,
} from '@/hooks/useVoiceTranscription';
import { useHoldToDictate } from '@/hooks/useHoldToDictate';
import { useSpeechModelPrompt } from '@/hooks/useSpeechModelPrompt';
import { useDictationKeys } from '@/hooks/useDictationKeys';
import { useVoiceDictationGate } from '@/hooks/useVoiceDictationGate';
import { createSlateVoiceTarget } from '@/lib/voice/insert-into-slate';
import { shouldMarkFinalTranscriptAsVoiceInput } from './dictation-input-mode';
import { shouldMaterializeCodexThread } from './codex-thread-materialization';
import {
  getCwdFromFileIndex,
  rewriteFileReferencesForCwd,
} from '@/lib/file-reference-paths';
import {
  EMPTY_ATTACHMENT_ITEMS,
  EMPTY_NOTE_ITEMS,
  EMPTY_PROMPT_ITEMS,
  searchWorkspaceItemMentions,
  searchFileMentions,
  type WorkspaceItemMentionSources,
} from '@/lib/fileMentionSearch';
import { missingMentionedPluginRefs } from '@canopy/desktop-shared/lib/plugin-mention';
import {
  expandPromptMentions,
  mergePromptAwareFileReferences,
} from '@/lib/promptMentionExpansion';
import { useWorkspaceItemsStore } from '@/stores/workspaceItemsStore';
import { usePromptMentionProblem } from './usePromptMentionProblem';
import { useUnreadAccountNotice } from './useUnreadAccountNotice';
import { AttachmentPillCarousel } from './AttachmentPillCarousel';
import { ScheduledSendControl } from './ScheduledSendChip';
import { ApprovalModePicker } from './ApprovalModePicker';
import {
  PLAN_APPROVAL_BOX_CLASS,
  PLAN_APPROVAL_EDITOR_CONTAINER_CLASS,
  type PlanApprovalOption,
} from './PlanApprovalPrompt';
import {
  PlanApprovalPromptWithComments,
  type PlanApprovalCommentsTarget,
} from './PlanApprovalUnsentComments';
import { resolveComposerPendingPlanExit } from './resolveComposerPendingPlanExit';
import { ChatDropOverlay } from './ChatDropOverlay';
import { useChatFileDrop } from './useChatFileDrop';
import {
  ComposerVoiceModeButton,
  ComposerVoiceModeFailure,
  ComposerVoiceModeSurface,
  useComposerVoiceMode,
} from '@canopy/ui-app/voice';
import {
  type ComposerActionHandlers,
  runComposerAction,
  buildPlanReadyChip,
  buildChatComposerPlusItems,
} from './ComposerLayout';
import {
  getEffectiveClaudeChatInterfaceMode,
  useClaudeTuiChatsEnabled,
} from '@/lib/claude-tui-chats';
import { useRestoredUsageLimitNotice } from './useRestoredUsageLimitNotice';
import {
  resolveChatInterfaceModeOptions,
  type ChatInterfaceModeControl,
} from './chatInterfaceModes';
import { SelectionContextChips } from './SelectionContextChips';
import { BotContextProjectChip } from '@canopy/ui-shared/components';
import {
  customBotIdForProject,
  isCustomBotPrimaryChat,
} from '@/lib/bots/bot-workspace';
import { useBotComposerContextStore } from '@/stores/bots/botComposerContextStore';
import {
  appendSelectionContextBlocks,
  INSERT_CHAT_TEXT_EVENT,
  isChatComposerFocusRequest,
  REVEAL_EDITOR_RANGE_EVENT,
  shouldHandleChatTextInsertion,
  stashPendingEditorRangeReveal,
  type EditorSelectionContext,
  type RevealEditorRangeDetail,
  type SelectionFreshness,
} from '@/lib/editorSelectionContext';
import type { ActiveComposerView } from './types';
import { computeColsRowsForPixels } from '@/lib/terminal-dimensions';
import {
  DISCARD_CHAT_DRAFT_EVENT,
  SAVE_CHAT_DRAFTS_EVENT,
  saveDraftForExistingTab,
  saveOpenChatDrafts,
  TAKE_SENT_CHAT_DRAFT_EVENT,
  takeSentChatDraft,
  type TakeSentChatDraftDetail,
} from '@/lib/chatDrafts';
import {
  chatDraftRevision,
  noteChatDraftChanged,
} from '@/lib/chatDraftRevision';
import {
  claimDraftSend,
  earlierChatSend,
  isDraftSending,
  noteChatSend,
  waitForEarlierSend,
} from '@/lib/chatSendsWaiting';
import { pressedWebCorePrincipal } from '@/stores/chat/web-core/send-binding';
import { skipEarlierCloudSends } from '@/stores/chat/web-core/send-order';
import { whenMessageRuns } from '@/stores/chat/runtime-runs-turn';
import { readTryItDraft, saveTryItDraft } from '@/lib/tryItDraftStorage';
import {
  cancelChatDraftWrite,
  installChatDraftQuitFlush,
  isSameChatDraft,
  preserveOrdinaryDraft,
} from '@/lib/chatDraftStorage';
import {
  resumePrivateReturn,
  returnRefusedText,
  receiveChatDraftTexts,
  saveAdoptedDraft,
  saveInsertedDraftText,
  type DraftInsertion,
  useWaitingChatDrafts,
} from '@/lib/chatDraftInbox';
import {
  dropReturnedRetry,
  holdReturnedSends,
  isDraftLeaving,
  keepRefusedSend,
} from '@/lib/stoppedSendCopies';
import {
  DRAFT_HANDOFF_WAITING_MESSAGE,
  DRAFT_HANDOFF_WAITING_RETRY,
  DRAFT_HANDOFF_WAITING_TITLE,
  DRAFT_NOTICE_DISMISS_LABEL,
  DRAFT_RESTORE_FAILED_MESSAGE,
  DRAFT_RESTORE_FAILED_TITLE,
  DRAFT_SAVE_FAILED_TITLE,
  draftSaveFailedMessage,
} from './chatDraftNoticeCopy';
import { appendDraftText } from '@canopy/ui-rich/editor/append-draft-text';
import {
  findComposerDensityPanel,
  resolveComposerDensity,
} from '@/lib/composer-density';
import { extractIpcErrorMessage } from '@/lib/errors';
import {
  isEditorSelectionAtBoundary,
  type HistoryBoundary,
  type MessageHistoryNavigationState,
} from './message-history';
import {
  ChatComposerToolbar,
  PICKER_GAP,
  Notice,
  NoticeButton,
  StuckAgentNotice,
  MemoryHoldNotice,
  CatchingUpNotice,
  SettingsNextTurnNotice,
  ConfirmDialog,
  ThinkingLevelPanelPicker,
  offersThinkingLevelChoice,
  NoticeShapeProvider,
  ChatComposerShell,
  ComposerAccessUsage,
  nextCodexSpeed,
  buildPlanModeChip,
  buildQuestionReadyChip,
  ComposerSendButton,
  ComposerSuggestionMenu,
  defaultChatPlaceholder,
  runningTurnPlaceholder,
  planCopyStateFromMarkdown,
  type PlanCopyState,
} from '@canopy/ui-shared';
import {
  ComposerDrawer,
  ComposerNoticeClaimed,
  ComposerNoticeOverlayBoundary,
  ComposerNoticeRank,
  ComposerNoticeScope,
  ComposerNoticeStack,
  MessageEditCancelSave,
  ModelUnavailableNotice,
  PendingTurnSettingsHint,
  Chip,
  PromptStashMenu,
  useCompactQueue,
  useComposerNoticeSuspended,
} from '@canopy/ui-shared/components';
import { PROMPT_STASH_EXPERIMENT_ID } from '@canopy/desktop-shared/lib/labs-experiments';
import { CardStackIcon } from '@canopy/ui-shared/icons/AppIcons';
import {
  deletePromptStashEntry,
  promptStashPreview,
  promptStashScope,
  readPromptStash,
  stashPrompt,
  takePromptStashEntry,
  usePromptStash,
  type PromptStashResult,
} from '@/lib/promptStashStorage';
import {
  isPromptStashShortcutEvent,
  usePromptStashShortcut,
} from '@/lib/promptStashShortcut';
import { formatAcceleratorForDisplay } from '@canopy/protocol/shortcuts';
import { rendererShortcutPlatform } from '@/lib/globalFocusShortcut';
import {
  canContinueOnOtherHarness,
  canSwitchChatProvider,
  describeLockedProviderReason,
  type ContinuableTabLike,
} from '@/lib/chatProviderLock';
import { isContinuableHarnessPair } from '@canopy/desktop-shared/lib/chat-continuation';
import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import {
  formatShortcut,
  matchesShortcut,
} from '@canopy/ui-shared/lib/shortcuts';
import {
  composerSteerIntent,
  decideDesktopRunningTurnSend,
  desktopRunningTurnSendWays,
  type RunningTurnSendWay,
  useRunningTurnSendChoice,
} from '@/stores/chat/running-turn-send';
import {
  useLabsExperimentEnabled,
  useLabsExperimentKnownOff,
} from '@/stores/labsExperimentsStore';
import { newComposerMessageId, nextMsgId } from '@/stores/chat/ids';
import { ChatStateNotices } from './ChatStateNotices';
import { hasPendingQuestionForChat } from '@/stores/chat/pending-questions';
import type { CodexSpeedRouteContext } from '@canopy/execution-engine/types/codex-speed-capabilities';
import { isTabAiCreditsRouted } from '@/stores/chat/tab-utils';
import { tabRequestedCodexSpeed } from '@/stores/chat/codex-speed';
import { usePendingTurnSettings } from './usePendingTurnSettings';
import { useContextualCodexSpeedControl } from '@/hooks/useContextualCodexSpeedControl';
import { useCodexSpeedDowngrade } from '@/hooks/useCodexSpeedDowngrade';
import { getDocument } from '@canopy/ui-shared/panels';
import { useAutoModelRoutingAvailability } from '@/hooks/useAutoModelRouting';
import { chatAiCreditsScope } from '@/lib/aiCreditsScope';
import { useAutomationsStore } from '@/stores/automationsStore';
import { captureActivePlanContext } from '@/stores/activePlanStore';
import { useObservabilityStore } from '@/stores/observabilityStore';
import { getWorkspaceDisplayName } from '@/lib/workspaceDisplayName';
import { ScheduleMessageModal } from './ScheduleMessageModal';
import {
  reportClientAppError,
  resolveClientAppError,
} from '@canopy/desktop-instrumentation/client';
import { toAppError } from '@canopy/protocol/app-errors';
import {
  ATTACHMENT_IMPORT_ERROR_MESSAGE,
  addPendingAttachmentsAndRefreshIndex,
  createClipboardAttachments,
  importChatAttachments,
  importWebCoreChatFiles,
  useCloudChatUploading,
} from '@/lib/chatAttachments';
import { stageIssueAttachment } from '@/lib/issueAttachmentStaging';
import type { IssueTrackerIssueSummary } from '@canopy/protocol/issue-trackers';
import {
  addStagedDraftAttachments,
  captureDraftAttachmentTarget,
  discardRemovedDraftAttachment,
  isDraftAttachmentStagingTarget,
  reserveDraftAttachmentSubmission,
  stageDraftAttachments,
  type DraftAttachmentChatTarget,
  type DraftAttachmentSubmission,
} from '@/lib/draftAttachmentStaging';
import { ComposerPlusMenu } from '@/components/shared/ComposerPlusMenu';
import { dispatchBrowserViewBoundsInvalidated } from '@/lib/browserViewBounds';
import {
  findPendingUsageLimitResume,
  findStoppedUsageLimitCheck,
  isUsageLimitResumeCheck,
} from '@/lib/scheduledUsageLimitResume';
import {
  planUsageLimitResume,
  readUsageLimitResumeInterruption,
  readUsageLimitResumeRecord,
  usageLimitResumeClickReply,
  usageLimitResumeScheduleRequest,
  isSameUsageLimitClickDecision,
  useUsageLimitClickMount,
  isSameUsageLimitNotice,
  keepsShownUsageLimitInterruption,
  usageLimitNoticeResume,
  sendUsageLimitResume,
  usageLimitResumeQueuesBehindTurn,
  usageLimitResumeReadReply,
  type UsageLimitNoticeIdentity,
} from '@/lib/usageLimitResumePlan';
import {
  USAGE_LIMIT_RESUME_COPY,
  resumeAtLabel,
} from '@canopy/ui-shared/components';
import { USAGE_RESUME_NOT_PENDING } from '@canopy/desktop-shared/lib/usage-limit-resume-outlook';
import type { UsageLimitResumeInterruption } from '@canopy/desktop-shared/types';
import type { BillingLane } from '@canopy/desktop-shared/lib/default-model-lane';
import type { StuckAgentCheckResult } from '@canopy/ui-shared/components';
import { checkChatStatus } from './check-chat-status';
import { useCanopyOrgProjectsEnabled } from '@/hooks/useCanopyOrgProjectsEnabled';
import { isRemoteWindow } from '@/client/relay-call';

interface PipelinePluginCollectionContext {
  preferences: Record<string, PipelinePluginCollectionPreference>;
  modelAliasPreferences?: Record<string, PipelineModelAliasPreference>;
  pipelinePreferenceLocator?: PipelinePreferenceLocator;
  modelConfig?: AgentModelConfig;
}

const WORKTREE_CHAT_TIPS: readonly OnboardingTipId[] = ['worktree-chat'];
const NO_TIPS: readonly OnboardingTipId[] = [];

const COMPACT_TOOLBAR_BREAKPOINT_REM = 40;
const COMPOSER_COMPACT_BREAKPOINTS_REM: readonly number[] = [
  COMPACT_TOOLBAR_BREAKPOINT_REM,
  COMPACT_CHIPS_BREAKPOINT_REM,
];

const DEFAULT_TERMINAL_SPAWN_COLS = 80;
const DEFAULT_TERMINAL_SPAWN_ROWS = 24;

const NO_PENDING_SELECTIONS: readonly EditorSelectionContext[] = [];

const NO_COLLECTION_REFS: CollectionEnabledRefs = {
  skillRefs: [],
  pluginRefs: [],
};
const NO_COLLECTION_MCP_REFS: CollectionMcpRefs = { key: '', byId: new Map() };
const NO_RECOMMENDED_ITEMS: ReturnType<typeof recommendedToolsOffItems> = [];
const NO_ATTACHMENT_PROBLEMS: readonly string[] = [];

function keepSameEditorValue(
  next: Descendant[],
): (previous: Descendant[]) => Descendant[] {
  return (previous) =>
    JSON.stringify(previous) !== JSON.stringify(next) ? next : previous;
}

const IssueAttachPicker = lazy(() =>
  import('@/components/shared/issue-trackers/IssueAttachPicker').then((m) => ({
    default: m.IssueAttachPicker,
  })),
);

function runningTurnSendLabel(mode: 'steer' | 'queue'): string {
  return mode === 'steer' ? 'Steer' : 'Queue';
}

function getPendingPlanText(pendingExit: PendingPlanExit): string {
  const input = pendingExit.toolInput;
  return typeof input.plan === 'string'
    ? input.plan
    : JSON.stringify(input, null, 2);
}

export interface ChatInputEditingState {
  autoFocus?: boolean;
  initialText: string;
  initialFileReferences: FileReference[];
  attachments: AttachmentMeta[];
  onAddAttachments: (attachments: AttachmentMeta[]) => void;
  onRemoveAttachment: (absolutePath: string) => void;
  onCancel: () => void;
  onSave: (
    text: string,
    fileReferences: FileReference[],
    attachmentPaths: string[],
    attachmentPromptContexts: ChatAttachmentPromptContext[] | undefined,
    inputMode: 'typed' | 'voice',
    scheduledSendDraft: { runAt: string } | undefined,
    localAccountEpoch?: number,
  ) => void;
  scheduledSendDraft?: { runAt: string };
  scheduleEnabled?: boolean;
  pickersEnabled?: boolean;
  onUnmount?: (text: string, fileReferences: FileReference[]) => void;
}

export interface ComposerFileIndexOptions {
  fileListKey: string | null;
  projectId: string | undefined;
  worktreeId: string | undefined;
  menuOpen: boolean;
  draftHasFileReferences: boolean;
}

export interface ComposerFileIndexState {
  fileRepos: RepoFileIndex[];
  fileIndexEntry: { data: FileIndexResponse; fetchedAt: number } | undefined;
  fileIndexLoading: boolean;
  resolveSubmissionFileRepos: (
    hasFileReferences: boolean,
  ) => Promise<RepoFileIndex[]>;
}

export function composerValueHasFileReferences(
  value: readonly Descendant[],
): boolean {
  for (const block of value) {
    if (!SlateElement.isElement(block) || block.type !== 'paragraph') continue;
    for (const child of block.children) {
      if (SlateElement.isElement(child) && child.type === 'file-reference') {
        return true;
      }
    }
  }
  return false;
}

export function useComposerFileIndex({
  fileListKey,
  projectId,
  worktreeId,
  menuOpen,
  draftHasFileReferences,
}: ComposerFileIndexOptions): ComposerFileIndexState {
  useRetainFileIndex(fileListKey);

  const { fileIndexEntry, fileIndexError, fileIndexLoading, fetchFileIndex } =
    useFileListStore(
      useShallow((state) => ({
        fileIndexEntry:
          fileListKey === null ? undefined : state.indexCache[fileListKey],
        fileIndexError:
          fileListKey === null ? undefined : state.indexErrors[fileListKey],
        fileIndexLoading:
          fileListKey === null ? false : state.indexLoading.has(fileListKey),
        fetchFileIndex: state.fetchFileIndex,
      })),
    );

  const fileRepos = useMemo(
    () => fileIndexEntry?.data.repos ?? [],
    [fileIndexEntry],
  );

  useEffect(() => {
    if (
      fileListKey === null ||
      projectId === undefined ||
      worktreeId === undefined ||
      !menuOpen
    ) {
      return;
    }
    if (isFileIndexStale(fileIndexEntry)) {
      void fetchFileIndex(projectId, worktreeId);
    }
  }, [
    fetchFileIndex,
    fileIndexEntry,
    fileListKey,
    menuOpen,
    projectId,
    worktreeId,
  ]);

  useEffect(() => {
    if (
      fileListKey === null ||
      projectId === undefined ||
      worktreeId === undefined ||
      menuOpen ||
      !draftHasFileReferences ||
      fileIndexEntry !== undefined ||
      fileIndexLoading ||
      fileIndexError !== undefined
    ) {
      return;
    }
    void fetchFileIndex(projectId, worktreeId);
  }, [
    draftHasFileReferences,
    fetchFileIndex,
    fileIndexEntry,
    fileIndexError,
    fileIndexLoading,
    fileListKey,
    menuOpen,
    projectId,
    worktreeId,
  ]);

  const resolveSubmissionFileRepos = useCallback(
    async (hasFileReferences: boolean): Promise<RepoFileIndex[]> => {
      if (fileListKey === null) return [];
      const cached = useFileListStore.getState().indexCache[fileListKey];
      if (
        cached !== undefined ||
        !hasFileReferences ||
        projectId === undefined ||
        worktreeId === undefined
      ) {
        return cached?.data.repos ?? [];
      }
      return withRetainedFileIndex(
        fileListKey,
        async (): Promise<RepoFileIndex[]> => {
          await useFileListStore
            .getState()
            .fetchFileIndex(projectId, worktreeId);
          return (
            useFileListStore.getState().indexCache[fileListKey]?.data.repos ??
            []
          );
        },
      );
    },
    [fileListKey, projectId, worktreeId],
  );

  return {
    fileRepos,
    fileIndexEntry,
    fileIndexLoading,
    resolveSubmissionFileRepos,
  };
}

interface ChatInputProps {
  tab: ActiveComposerView | null;
  userMessageHistory?: readonly string[];
  beforeComposer?: ReactNode;
  interfaceModeControl?: ChatInterfaceModeControl;
  extraFileReferences?: FileReference[];
  editingState?: ChatInputEditingState;
  targetOverride?: { projectId: string; worktreeId: string; chatId: string };
  nativeSessionComposer?: boolean;
  allowCursor?: boolean;
  composerShortcutsEnabled?: boolean;
  cancelShortcutOwnerDocument?: Document;
  cancelShortcutTargetRootRef?: RefObject<HTMLElement | null>;
  hidePlanMode?: boolean;
  hideDirectoryPicker?: boolean;
  disableTerminalMode?: boolean;
  disableFileTypeahead?: boolean;
  lockedSkillRefs?: { sourceId: string; skillName: string }[];
  offerNewChatRemoval?: boolean;
  onSendMessage?: (
    text: string,
    fileReferences?: FileReference[],
    inputMode?: 'typed' | 'voice',
    attachmentPaths?: string[],
    attachmentPromptContexts?: ChatAttachmentPromptContext[],
  ) => Promise<void>;
}

function attachmentPromptContextsFromMeta(
  attachments: readonly AttachmentMeta[],
): ChatAttachmentPromptContext[] | undefined {
  const contexts = attachments
    .filter(
      (
        attachment,
      ): attachment is AttachmentMeta & {
        promptKind: NonNullable<AttachmentMeta['promptKind']>;
      } => isChatAttachmentPromptKind(attachment.promptKind),
    )
    .map((attachment) => ({
      attachmentPath: attachment.absolutePath,
      promptKind: attachment.promptKind,
    }));
  return contexts.length > 0 ? contexts : undefined;
}

const APP_ADVISOR_QUESTION_DELIVERY: ComposerQuestionDelivery = {
  answer: (requestId, answers): Promise<void> => {
    const store = useAppAdvisorStore.getState();
    const [answer] = answers;
    if (answer) return store.answerQuestion(requestId, answer);
    store.dismissQuestion(requestId);
    return Promise.resolve();
  },
  dismiss: (requestId): Promise<void> => {
    useAppAdvisorStore.getState().dismissQuestion(requestId);
    return Promise.resolve();
  },
};

function chatDefaultModel(
  projectId: string | undefined,
  modelDefaults: Parameters<typeof resolveTabDefaults>[1],
): ChatModel | undefined {
  return projectId
    ? resolveTabDefaults(projectId, modelDefaults).model
    : undefined;
}

export const ChatInput = memo(function ChatInput(
  props: ChatInputProps,
): JSX.Element {
  return (
    <ComposerNoticeScope
      scopeKey={props.tab?.id ?? props.targetOverride?.chatId ?? 'chat-input'}
    >
      <ComposerTipArbiterProvider>
        <ChatInputContent {...props} />
      </ComposerTipArbiterProvider>
    </ComposerNoticeScope>
  );
});

const STASH_QUOTE_REFUSAL =
  'Remove the quoted message to stash or restore a draft.';
const STASH_DICTATION_REFUSAL = 'Stop dictation to stash or restore a draft.';
const STASH_LIVE_SHARE_REFUSAL =
  "Stashing isn't available while others are in this chat.";

function liveShareQuoteBlockedReason(
  scheduled: boolean,
  text: string,
): string | null {
  if (scheduled)
    return "A quoted message can't be scheduled. Remove it, or send now.";
  if (text.startsWith('/'))
    return "A quoted message can't go with a command. Remove it to run the command.";
  return null;
}

function liveShareRoomBlockedReason(
  scheduled: boolean,
  text: string,
): string | null {
  if (scheduled)
    return "Attached room messages can't be scheduled. Remove them, or send now.";
  if (text.startsWith('/'))
    return "Attached room messages can't go with a command. Remove them to run the command.";
  return null;
}

function ChatInputContent({
  tab,
  userMessageHistory = [],
  beforeComposer,
  interfaceModeControl,
  extraFileReferences = [],
  editingState,
  targetOverride,
  nativeSessionComposer = false,
  allowCursor = false,
  composerShortcutsEnabled = true,
  cancelShortcutOwnerDocument,
  cancelShortcutTargetRootRef,
  hidePlanMode = false,
  hideDirectoryPicker = false,
  disableTerminalMode = false,
  disableFileTypeahead = false,
  lockedSkillRefs,
  offerNewChatRemoval = false,
  onSendMessage,
}: ChatInputProps): JSX.Element {
  const useChatStore = useChatSurfaceStore(useLiveChatStore);
  const sandbox = useChatSurfaceScope()?.mode === 'sandbox';
  const isEditingQueued = editingState !== undefined;
  const compactQueue = useCompactQueue();
  const composerWorkDrawerLink = useComposerWorkDrawerLink();
  const [hintDraftSession, setHintDraftSession] = useState(0);
  const editor = useMemo(() => createChatEditor(), []);
  const initialEditorValue = useMemo<Descendant[]>(
    () =>
      editingState
        ? buildEditorValueFromMessage(
            editingState.initialText,
            editingState.initialFileReferences,
          )
        : createEmptyValue(),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );
  const [value, setValue] = useState<Descendant[]>(() =>
    structuredClone(initialEditorValue),
  );
  const editUnmountRef = useRef(editingState?.onUnmount);
  editUnmountRef.current = editingState?.onUnmount;
  useEffect(
    () => (): void => {
      const { text, fileReferences } = serializeEditorValue(editor.children);
      editUnmountRef.current?.(text, fileReferences);
    },
    [editor],
  );
  const [, setSelectionRevision] = useState(0);
  const tabId = tab?.id;
  const shownTabIdRef = useRef(tabId);
  shownTabIdRef.current = tabId;
  const messageHistoryNavigationRef =
    useRef<MessageHistoryNavigationState | null>(null);
  const historyNavigationProgrammaticChangeRef = useRef(false);
  const composerRootRef = useRef<HTMLDivElement | null>(null);
  const [composerRoot, setComposerRoot] = useState<HTMLDivElement | null>(null);
  const attachComposerRoot = useCallback(
    (element: HTMLDivElement | null): void => {
      composerRootRef.current = element;
      setComposerRoot(element);
    },
    [],
  );

  useLayoutEffect(() => {
    if (!composerRoot || isEditingQueued) return undefined;
    if (typeof ResizeObserver === 'undefined') return undefined;
    return keepNoticesOffComposer(composerRoot);
  }, [composerRoot, isEditingQueued]);

  const getDraftForSave = useCallback(
    (draftTabId: string | null, fallbackDraft: Descendant[]): Descendant[] => {
      const navigationState = messageHistoryNavigationRef.current;
      if (draftTabId !== null && navigationState?.tabId === draftTabId) {
        return navigationState.draft;
      }
      return fallbackDraft;
    },
    [],
  );

  const installingDraft = useRef(false);
  const loadedDraft = useRef<Descendant[] | undefined>(undefined);
  const installDraft = useCallback(
    (draft?: Descendant[]): void => {
      installingDraft.current = true;
      const shown = shownTabIdRef.current;
      loadedDraft.current = shown && !hasOwnedDraft(shown) ? draft : undefined;
      try {
        if (draft?.length) restoreEditorContent(editor, draft);
        else resetEditor(editor);
        setValue([...editor.children]);
      } finally {
        installingDraft.current = false;
      }
    },
    [editor],
  );

  const markHistoryNavigationProgrammaticChange = useCallback((): void => {
    historyNavigationProgrammaticChangeRef.current = true;
    window.setTimeout((): void => {
      historyNavigationProgrammaticChangeRef.current = false;
    }, 0);
  }, []);

  useEffect(() => {
    messageHistoryNavigationRef.current = null;
  }, [tabId]);

  const prevTabIdRef = useRef<string | null>(null);
  const composerMountedRef = useRef(false);
  useLayoutEffect(() => {
    composerMountedRef.current = true;
    return (): void => {
      composerMountedRef.current = false;
    };
  }, []);
  useLayoutEffect(() => {
    if (isEditingQueued) {
      restoreEditorContent(editor, initialEditorValue);
      setValue(keepSameEditorValue(structuredClone(editor.children)));
      prevTabIdRef.current = tab?.id ?? null;
      return;
    }

    const state = useChatStore.getState();
    const currentTabId = tab?.id ?? null;

    if (
      prevTabIdRef.current !== null &&
      prevTabIdRef.current !== currentTabId
    ) {
      saveDraftForExistingTab(
        state,
        prevTabIdRef.current,
        getDraftForSave(prevTabIdRef.current, editor.children),
      );
    }

    if (currentTabId !== null) {
      const draft = state.getTabDraft(currentTabId);
      if (draft && draft.length > 0) {
        installDraft(draft);
      } else if (
        prevTabIdRef.current !== null &&
        prevTabIdRef.current !== currentTabId
      ) {
        installDraft();
      }
    } else {
      installDraft();
    }

    prevTabIdRef.current = currentTabId;
  }, [
    tab?.id,
    editor,
    getDraftForSave,
    installDraft,
    isEditingQueued,
    initialEditorValue,
    useChatStore,
  ]);

  const discardTabId = tab?.id ?? null;
  useEffect(() => {
    if (isEditingQueued || discardTabId === null) return undefined;
    const handler = (event: Event): void => {
      if (!(event instanceof CustomEvent)) return;
      const detail: unknown = event.detail;
      if (typeof detail !== 'object' || detail === null) return;
      if (Reflect.get(detail, 'tabId') !== discardTabId) return;
      messageHistoryNavigationRef.current = null;
      resetEditor(editor);
      setValue(createEmptyValue());
    };
    document.addEventListener(DISCARD_CHAT_DRAFT_EVENT, handler);
    return (): void => {
      document.removeEventListener(DISCARD_CHAT_DRAFT_EVENT, handler);
    };
  }, [discardTabId, editor, isEditingQueued]);

  useLayoutEffect(() => {
    if (isEditingQueued || tabId === undefined) return undefined;
    const handler = (event: Event): void => {
      const detail = (event as CustomEvent<TakeSentChatDraftDetail>).detail;
      if (detail.tabId !== tabId) return;
      const stashed = messageHistoryNavigationRef.current;
      if (stashed?.tabId === tabId) {
        if (isSameChatDraft(stashed.draft, detail.sent))
          messageHistoryNavigationRef.current = {
            ...stashed,
            draft: detail.prior ?? createEmptyValue(),
          };
        return;
      }
      if (
        !draftHasContent(editor.children) ||
        !isSameChatDraft(editor.children, detail.sent)
      )
        return;
      installDraft(detail.prior);
    };
    document.addEventListener(TAKE_SENT_CHAT_DRAFT_EVENT, handler);
    return (): void => {
      document.removeEventListener(TAKE_SENT_CHAT_DRAFT_EVENT, handler);
    };
  }, [editor, installDraft, isEditingQueued, tabId]);

  useEffect(() => {
    if (!isEditingQueued) installChatDraftQuitFlush(saveOpenChatDrafts);
  }, [isEditingQueued]);

  useLayoutEffect(() => {
    if (isEditingQueued) return undefined;
    const saveDraft = (): void => {
      saveDraftForExistingTab(
        useChatStore.getState(),
        prevTabIdRef.current,
        getDraftForSave(prevTabIdRef.current, editor.children),
      );
    };
    document.addEventListener(SAVE_CHAT_DRAFTS_EVENT, saveDraft);
    return (): void => {
      document.removeEventListener(SAVE_CHAT_DRAFTS_EVENT, saveDraft);
      saveDraft();
    };
  }, [editor, getDraftForSave, isEditingQueued, useChatStore]);

  useEffect(() => {
    const node = composerRootRef.current;
    if (!node || typeof ResizeObserver === 'undefined') {
      return undefined;
    }
    dispatchBrowserViewBoundsInvalidated();
    const observer = new ResizeObserver(() => {
      dispatchBrowserViewBoundsInvalidated();
    });
    observer.observe(node);
    return (): void => {
      observer.disconnect();
      dispatchBrowserViewBoundsInvalidated();
    };
  }, []);

  useEffect(() => {
    dictationInputModeRef.current = 'typed';
  }, [tab?.id]);

  const isComposerVisible = useCallback((): boolean => {
    const node = composerRootRef.current;
    return node !== null && node.getClientRects().length > 0;
  }, []);
  const panelOwnerDocument = usePanelOwnerDocument();
  const hostVisible = usePanelHostState().visible !== false;
  const panelVisible = usePanelVisible();

  const sendMessage = useChatStore((s) => s.sendMessage);
  const dismissSendRefusal = useChatStore((s) => s.dismissSendRefusal);
  const draftRestoreFailed = useChatStore(
    (s) => tabId !== undefined && s.tabDraftRestoreFailures[tabId] === true,
  );
  const draftSaveFailed = useChatStore(
    (s) => tabId !== undefined && s.tabDraftSaveFailure === tabId,
  );
  const waitingForOwner = useWaitingChatDrafts(
    (s) => tabId !== undefined && s.waitingForOwner?.includes(tabId),
  );
  const privateReturnWaiting = usePendingReturns((state) =>
    state.entries.some((entry) => entry.tabId === tabId),
  );
  const draftHandoffWaiting = useWaitingChatDrafts(
    (s) => tabId !== undefined && s.chatIds.includes(tabId),
  );
  const cancelSession = useChatStore((s) => s.cancelSession);
  const resumeStoppedTurn = useChatStore((s) => s.resumeStoppedTurn);
  const cancelShortcutChatKey = useChatStore((s) => {
    if (targetOverride) {
      return `${targetOverride.projectId}/${targetOverride.worktreeId}/${targetOverride.chatId}`;
    }
    if (!tab || !s.selectedWorktree) return null;
    return `${s.selectedWorktree.projectId}/${s.selectedWorktree.worktreeId}/${tab.id}`;
  });
  const cancelShortcutArmed = useCancelShortcutConfirmationStore(
    (s) => s.armedChatKey !== null && s.armedChatKey === cancelShortcutChatKey,
  );
  const verifyStreamingTabs = useChatStore((s) => s.verifyStreamingTabs);
  const togglePlanMode = useChatStore((s) => s.togglePlanMode);
  const setSpeed = useChatStore((s) => s.setSpeed);
  const cycleThinkingLevel = useChatStore((s) => s.cycleThinkingLevel);
  const setThinkingLevel = useChatStore((s) => s.setThinkingLevel);
  const approvePlanExit = useChatStore((s) => s.approvePlanExit);
  const dismissPlanForPipeline = useChatStore((s) => s.dismissPlanForPipeline);
  const handleStaleSessionStartNew = useChatStore(
    (s) => s.handleStaleSessionStartNew,
  );
  const handleStaleSessionHandOff = useChatStore(
    (s) => s.handleStaleSessionHandOff,
  );
  const pendingPlanExits = useChatStore((s) => s.pendingPlanExits);
  const setModel = useChatStore((s) => s.setModel);
  const setModelSelectionMode = useChatStore((s) => s.setModelSelectionMode);
  const setTabApprovalMode = useChatStore((s) => s.setTabApprovalMode);
  const setModelAndWait = useChatStore((s) => s.setModelAndWait);
  const createTab = useChatStore((s) => s.createTab);
  const continueTabOnProvider = useChatStore((s) => s.continueTabOnProvider);
  const setSelectedRepoId = useChatStore((s) => s.setSelectedRepoId);
  const selectedWorktree = useChatStore((s) => s.selectedWorktree);
  const attachmentScopeProjectId = (targetOverride ?? selectedWorktree)
    ?.projectId;
  const attachmentScopeWorktreeId = (targetOverride ?? selectedWorktree)
    ?.worktreeId;
  const attachmentViewerTargetFor = useCallback(
    (): { projectId: string; worktreeId: string } | undefined =>
      attachmentScopeProjectId !== undefined &&
      attachmentScopeWorktreeId !== undefined
        ? {
            projectId: attachmentScopeProjectId,
            worktreeId: attachmentScopeWorktreeId,
          }
        : undefined,
    [attachmentScopeProjectId, attachmentScopeWorktreeId],
  );
  const scopeCapabilities = useScopeCapabilities({
    projectId: targetOverride?.projectId ?? selectedWorktree?.projectId ?? '',
  });
  const pickersEnabled = editingState?.pickersEnabled !== false;
  const canChangePluginSelections =
    scopeCapabilities.chatPluginSelections === true && pickersEnabled;
  const canAttachFiles =
    scopeCapabilities.chatAttachments === true && pickersEnabled;
  const modelChangeKey = ((): string | undefined => {
    const selection = targetOverride ?? selectedWorktree;
    const chatId = targetOverride?.chatId ?? tab?.id;
    return selection && chatId
      ? `${selection.projectId}/${selection.worktreeId}/${chatId}`
      : undefined;
  })();
  const pendingModelChange = useChatStore(
    useShallow((s) =>
      modelChangeKey ? s.pendingModelChanges[modelChangeKey] : undefined,
    ),
  );
  const pairedWriteInFlight = useChatStore((s) =>
    pairedModelWriteInFlight(s, modelChangeKey),
  );
  const panelPlacement = usePanelPlacement();
  const openSettings = useNavigationStore((s) => s.openSettings);
  const addToast = useGitHubStore((s) => s.addToast);
  const enableAiCreditsRouting = useChatStore((s) => s.enableAiCreditsRouting);
  const selectBillingFramework = useChatStore((s) => s.selectBillingFramework);
  const setScheduledSendDraft = useChatStore((s) => s.setScheduledSendDraft);
  const automationsActivities = useAutomationsStore((s) => s.activities);
  const createAutomationActivity = useAutomationsStore((s) => s.createActivity);
  const deleteAutomationActivity = useAutomationsStore((s) => s.deleteActivity);
  const setUsageLimitBanner = useAiCreditsBannerStore((s) => s.setUsageLimit);
  const refreshProviderUsageSnapshot = useObservabilityStore(
    (s) => s.refreshProviderUsageSnapshot,
  );
  const slashCommandTarget = useMemo(() => {
    if (targetOverride) {
      return {
        projectId: targetOverride.projectId,
        worktreeId: targetOverride.worktreeId,
      };
    }
    return selectedWorktree;
  }, [selectedWorktree, targetOverride]);
  const watcherDestination = useMemo(() => {
    if (!tabId) return null;
    if (targetOverride) return targetOverride;
    if (!selectedWorktree) return null;
    if (
      isCoworkChatTarget(selectedWorktree.projectId) &&
      !isBotProjectId(selectedWorktree.projectId)
    ) {
      return null;
    }
    const worktreeChat =
      useChatStore.getState().worktreeChats[
        `${selectedWorktree.projectId}/${selectedWorktree.worktreeId}`
      ];
    if (!worktreeChat?.tabs.some((candidate) => candidate.id === tabId)) {
      return null;
    }
    return {
      projectId: selectedWorktree.projectId,
      worktreeId: selectedWorktree.worktreeId,
      chatId: tabId,
    };
  }, [selectedWorktree, tabId, targetOverride, useChatStore]);

  useEffect(() => {
    const store = useAutomationsStore.getState();
    const unsubscribe = store.subscribeBridge();
    if (!store.hydrated && !store.loading) {
      void store.hydrate();
    }
    return unsubscribe;
  }, []);

  const focusComposerIfUnobstructed = useCallback(():
    | 'focused'
    | 'modal-blocked'
    | 'not-ready' => {
    const root = composerRootRef.current;
    if (!root || !isComposerVisible()) return 'not-ready';
    if (hasOpenModalDialogAbove(root.ownerDocument, root)) {
      return 'modal-blocked';
    }
    focusEditor(editor);
    return 'focused';
  }, [editor, isComposerVisible]);

  const worktreeKey = selectedWorktree
    ? `${selectedWorktree.projectId}/${selectedWorktree.worktreeId}`
    : null;
  useEffect(() => {
    if (!worktreeKey) {
      return;
    }

    const animationFrameId = requestAnimationFrame(() => {
      const doc = composerRootRef.current?.ownerDocument;
      if (
        !doc ||
        editingState?.autoFocus === false ||
        doc.activeElement?.closest('[data-testid="tool-approval-dock"]') !=
          null ||
        isTypingOutside(composerRootRef.current)
      ) {
        return;
      }
      focusComposerIfUnobstructed();
    });

    return (): void => {
      cancelAnimationFrame(animationFrameId);
    };
  }, [
    worktreeKey,
    tab?.id,
    focusComposerIfUnobstructed,
    editingState?.autoFocus,
  ]);

  useEffect(() => {
    const handler = (event: Event): void => {
      const detail: unknown =
        event instanceof CustomEvent ? event.detail : undefined;
      if (isChatComposerFocusRequest(detail)) {
        if (detail.targetTabId === tabId) {
          const result = focusComposerIfUnobstructed();
          if (result !== 'not-ready') detail.markHandled(result);
        }
        return;
      }
      if (!isComposerVisible()) return;
      requestAnimationFrame(() => {
        focusComposerIfUnobstructed();
      });
    };
    document.addEventListener('canopy:focus-chat-input', handler);
    return (): void => {
      document.removeEventListener('canopy:focus-chat-input', handler);
    };
  }, [focusComposerIfUnobstructed, isComposerVisible, tabId]);

  useEffect(() => {
    const handler = (e: Event): void => {
      const detail = (
        e as CustomEvent<{
          displayPath: string;
          absolutePath: string;
          repoName?: string;
          kind?: string;
        }>
      ).detail;
      if (!detail?.displayPath) return;
      if (!isComposerVisible()) return;

      const end = Editor.end(editor, []);
      Transforms.select(editor, end);

      const node: FileReferenceElement = {
        type: 'file-reference',
        displayPath: detail.displayPath,
        absolutePath: detail.absolutePath,
        ...(detail.repoName ? { repoName: detail.repoName } : {}),
        ...(detail.kind ? { kind: detail.kind } : {}),
        children: [{ text: '' }],
      };
      Transforms.insertNodes(editor, node);
      Transforms.move(editor);
      Transforms.insertText(editor, ' ');

      setValue([...editor.children]);
      focusEditor(editor);
    };
    document.addEventListener('canopy:insert-file-reference', handler);
    return (): void => {
      document.removeEventListener('canopy:insert-file-reference', handler);
    };
  }, [editor, isComposerVisible]);

  useEffect(() => {
    const handler = (e: Event): void => {
      const detail = (e as CustomEvent<DraftInsertion>).detail;
      const text = detail?.text;
      if (
        !text &&
        !detail?.files?.length &&
        !detail?.fileReferences?.length &&
        !detail?.adopt
      )
        return;
      const composerVisible = isComposerVisible();
      if (
        !shouldHandleChatTextInsertion(
          detail,
          tabId,
          composerVisible,
          isEditingQueued,
        )
      ) {
        return;
      }

      if (detail.persist === true && tabId) {
        const current = getDraftForSave(tabId, editor.children);
        const next = detail.adopt
          ? saveAdoptedDraft(tabId, current, detail.adopt)
          : saveInsertedDraftText(
              tabId,
              current,
              text,
              detail.files,
              detail.compact,
              detail.fileReferences,
              detail.owned,
            );
        if (next === null) {
          detail.markFailed?.(new Error('The draft was not stored.'));
          return;
        }
        messageHistoryNavigationRef.current = null;
        installDraft(next);
        detail.markHandled?.();
        if (composerVisible) focusEditor(editor);
        return;
      }
      if (detail.stagingId && tabId) {
        if (isPrivateReturn(tabId, getDraftForSave(tabId, editor.children))) {
          detail.markFailed?.(new Error('Finish the current draft first.'));
          return;
        }
        if (readTryItDraft(tabId)?.stagingIds.includes(detail.stagingId)) {
          detail.markHandled?.();
          return;
        }
        const next = appendDraftText(
          getDraftForSave(tabId, editor.children),
          text,
        );
        try {
          saveTryItDraft(tabId, next, detail.stagingId);
        } catch (error: unknown) {
          detail.markFailed?.(error);
          return;
        }
        messageHistoryNavigationRef.current = null;
        restoreEditorContent(editor, next);
        noteChatDraftChanged(tabId);
        useChatStore.getState().saveTabDraft(tabId, next);
        setValue([...editor.children]);
        detail.markHandled?.();
        if (composerVisible) focusEditor(editor);
        return;
      }
      const end = Editor.end(editor, []);
      Transforms.select(editor, end);

      const hasContent = SlateNode.string(editor).trim().length > 0;
      const prefix = hasContent ? '\n\n' : '';
      Transforms.insertText(editor, `${prefix}${text}`);

      setValue([...editor.children]);
      detail.markHandled?.();
      if (composerVisible) {
        focusEditor(editor);
      }

      if (!composerVisible) return;
      requestAnimationFrame(() => {
        const editable = document.querySelector('[data-chat-textarea]');
        let scroller = editable?.parentElement ?? null;
        while (scroller && scroller !== document.body) {
          const style = window.getComputedStyle(scroller);
          if (
            (style.overflowY === 'auto' || style.overflowY === 'scroll') &&
            scroller.scrollHeight > scroller.clientHeight
          ) {
            scroller.scrollTop = scroller.scrollHeight;
            return;
          }
          scroller = scroller.parentElement;
        }
      });
    };
    document.addEventListener(INSERT_CHAT_TEXT_EVENT, handler);
    return (): void => {
      document.removeEventListener(INSERT_CHAT_TEXT_EVENT, handler);
    };
  }, [
    editor,
    getDraftForSave,
    installDraft,
    isComposerVisible,
    isEditingQueued,
    tabId,
  ]);

  const canUsePlanMode = Boolean(
    !hidePlanMode &&
    selectedWorktree &&
    !isCoworkChatTarget(selectedWorktree.projectId) &&
    scopeCapabilities.chatWorkflows?.planMode === true,
  );
  const planMode = canUsePlanMode ? (tab?.planMode ?? false) : false;
  const approvalModeTarget = useMemo(() => {
    if (targetOverride) return targetOverride;
    if (!selectedWorktree || !tabId) return undefined;
    return {
      projectId: selectedWorktree.projectId,
      worktreeId: selectedWorktree.worktreeId,
      chatId: tabId,
    };
  }, [selectedWorktree, tabId, targetOverride]);
  const composerRecoveryTargetKey = approvalModeTarget
    ? composerRecoveryKey(approvalModeTarget)
    : undefined;
  const approvalDefaultForProject = useChatStore((s) => {
    const projectId =
      approvalModeTarget?.projectId ?? selectedWorktree?.projectId;
    const worktreeId =
      approvalModeTarget?.worktreeId ?? selectedWorktree?.worktreeId;
    return projectId
      ? s.approvalDefaultsCache[approvalDefaultCacheKey(projectId, worktreeId)]
      : undefined;
  });
  const approvalDefaultsGeneration = useSyncExternalStore(
    subscribeApprovalDefaultsGeneration,
    getApprovalDefaultsGeneration,
    getApprovalDefaultsGeneration,
  );
  const [approvalDefaultLookupResult, setApprovalDefaultLookupResult] =
    useState<{
      cacheKey: string;
      generation: number;
      mode: ApprovalMode;
    } | null>(null);
  const approvalDefaultTargetKey = approvalModeTarget
    ? approvalDefaultCacheKey(
        approvalModeTarget.projectId,
        approvalModeTarget.worktreeId,
      )
    : undefined;
  const settledApprovalDefault =
    approvalDefaultLookupResult?.cacheKey === approvalDefaultTargetKey &&
    approvalDefaultLookupResult?.generation === approvalDefaultsGeneration
      ? approvalDefaultLookupResult?.mode
      : undefined;

  const pairedApprovalDefault = usePairedApprovalModeDefault(
    approvalModeTarget,
    tab?.approvalMode,
  );

  useEffect(() => {
    if (
      !approvalModeTarget ||
      pairedApprovalDefault.isPaired ||
      tab?.approvalMode !== undefined
    ) {
      return;
    }
    const cacheKey = approvalDefaultCacheKey(
      approvalModeTarget.projectId,
      approvalModeTarget.worktreeId,
    );
    if (cacheKey in useChatStore.getState().approvalDefaultsCache) return;
    let active = true;
    void useChatStore
      .getState()
      .fetchApprovalDefault(
        approvalModeTarget.projectId,
        approvalModeTarget.worktreeId,
      )
      .then((mode): void => {
        if (
          !active ||
          approvalDefaultsGeneration !== getApprovalDefaultsGeneration()
        ) {
          return;
        }
        setApprovalDefaultLookupResult({
          cacheKey,
          generation: approvalDefaultsGeneration,
          mode,
        });
      });
    return (): void => {
      active = false;
    };
  }, [
    approvalDefaultForProject,
    approvalDefaultsGeneration,
    approvalModeTarget,
    pairedApprovalDefault.isPaired,
    tab?.approvalMode,
  ]);
  const approvalMode: ApprovalMode = pairedApprovalDefault.isPaired
    ? (tab?.approvalMode ??
      pairedApprovalDefault.mode ??
      DEFAULT_APPROVAL_DEFAULTS.worktree)
    : (tab?.approvalMode ??
      approvalDefaultForProject ??
      settledApprovalDefault ??
      DEFAULT_APPROVAL_DEFAULTS.worktree);
  const raiseChatFailure = useCallback(
    (failure: ActionFailureInput): void => {
      if (approvalModeTarget === undefined) return;
      raiseActionFailure(chatFailurePlace(approvalModeTarget), failure);
    },
    [approvalModeTarget],
  );
  const changeApprovalMode = useCallback(
    (mode: ApprovalMode): Promise<void> =>
      setTabApprovalMode(approvalModeTarget, mode).catch((error: unknown) => {
        raiseChatFailure({
          source: 'chat-approval-mode',
          message: "Couldn't change this chat's access.",
          caught: error,
          retry: () => changeApprovalMode(mode),
        });
      }),
    [approvalModeTarget, raiseChatFailure, setTabApprovalMode],
  );
  const thinkingLevel = tab?.thinkingLevel ?? 'high';
  const model = tab?.model;
  const fallbackModel = useChatStore(
    useShallow((s) => {
      if (tab?.model) {
        return tab.model;
      }

      const selection = targetOverride
        ? {
            projectId: targetOverride.projectId,
            worktreeId: targetOverride.worktreeId,
          }
        : s.selectedWorktree;
      if (!selection || !s.modelDefaults) {
        return DEFAULT_MODEL;
      }
      if (isBotProjectId(selection.projectId))
        return (
          resolveTabDefaults(selection.projectId, s.modelDefaults).model ??
          DEFAULT_MODEL
        );

      const isStandalone = isCoworkChatTarget(selection.projectId);
      const resolved = isStandalone
        ? resolveOverallDefault(
            s.modelDefaults.chatModelByProvider,
            s.modelDefaults.chatProvider,
          )
        : resolveOverallDefault(
            s.modelDefaults.worktreeModelByProvider,
            s.modelDefaults.worktreeProvider,
          );
      return resolved.model ?? DEFAULT_MODEL;
    }),
  );
  const selectedGatewayOrganizationId =
    resolveOrgGatewayOrganizationId(model ?? fallbackModel) ??
    parseOrgGatewayModelId(model ?? fallbackModel)?.organizationId;
  const selectedAiGatewayId = resolveOrgGatewayAiGatewayId(
    model ?? fallbackModel,
  );
  const providerType = tab?.providerType;
  const readOnly = tab?.readOnly ?? false;
  const filesGuestGate = useDesktopFilesGuestGate(
    `${(targetOverride ?? selectedWorktree)?.projectId}/${(targetOverride ?? selectedWorktree)?.worktreeId}/${targetOverride?.chatId ?? tabId}/${readOnly}`,
    {
      requireAccount: isWebCoreScope(
        (targetOverride ?? selectedWorktree)?.projectId ?? '',
      ),
    },
  );
  const staleSessionDetected = tab?.staleSessionDetected;
  const pluginSelections = tab?.pluginSelections;
  const tabDisabledGlobalPluginSelections = tab?.disabledGlobalPluginSelections;
  const tabInheritsProjectDefaults = chatInheritsProjectDefaults(
    tab ?? undefined,
  );
  const overlayProjectId =
    targetOverride?.projectId ?? selectedWorktree?.projectId;
  const overlayWorktreeId =
    targetOverride?.worktreeId ?? selectedWorktree?.worktreeId;
  const globalOverlayEligible =
    overlayProjectId !== undefined &&
    chatSurfaceUsesGlobalPluginDefaults(overlayProjectId);
  const globalPluginDefaults = useGlobalPluginDefaultsStore((state) =>
    globalOverlayEligible && state.hydrated ? state.selections : undefined,
  );
  const scopedProjectPluginDefaults = useChatStore((state) =>
    globalOverlayEligible && overlayWorktreeId !== undefined
      ? state.worktreeDefaultPlugins[`${overlayProjectId}/${overlayWorktreeId}`]
      : undefined,
  );
  const workspaceProjectPluginDefaults = useProjectsStore((state) =>
    globalOverlayEligible
      ? state.projects.find((project) => project.id === overlayProjectId)
          ?.defaultPluginSelections
      : undefined,
  );
  const projectPluginTombstones = useProjectsStore((state) =>
    globalOverlayEligible
      ? state.projects.find((project) => project.id === overlayProjectId)
          ?.disabledGlobalPluginSelections
      : undefined,
  );
  const connectorScopeWorkspace =
    overlayProjectId !== undefined && overlayWorktreeId !== undefined
      ? connectorScopeWorkspaceId(overlayProjectId, overlayWorktreeId)
      : undefined;
  const connectorScopeOwner = useProjectsStore((state) =>
    connectorScopeWorkspace === undefined
      ? undefined
      : state.projects.find((project) => project.id === connectorScopeWorkspace)
          ?.owner,
  );
  const connectorScope = useMemo(
    () => connectorScopeForOwner(connectorScopeOwner),
    [connectorScopeOwner],
  );
  const organizationLayer = useOrganizationLayer(
    globalOverlayEligible ? overlayProjectId : undefined,
    overlayWorktreeId,
  );
  const organizationLayers = useMemo(
    () => organizationLayersFor(organizationLayer, tabInheritsProjectDefaults),
    [organizationLayer, tabInheritsProjectDefaults],
  );
  const organizationPicksLeftOut = useMemo((): OrganizationItemLeftOut[] => {
    if (organizationLayer === undefined || !pluginSelections) return [];
    const { dropped } = withOnlyAllowedOrganizationRefs(
      normalizePluginSelections(pluginSelections),
      organizationLayer
        ? allowedOrganizationItemsOf(organizationLayer)
        : undefined,
    );
    return [
      ...dropped.skillRefs.map((ref) => ({
        key: `skill:${ref.sourceId}/${ref.skillName}`,
        name: organizationSkillDisplayName(ref.skillName),
      })),
      ...dropped.pluginRefs.map((ref) => ({
        key: `plugin:${ref.marketplaceId}/${ref.pluginName}`,
        name: ref.pluginName,
      })),
    ];
  }, [organizationLayer, pluginSelections]);
  const projectPluginDefaults = useMemo(() => {
    const layer = tabInheritsProjectDefaults
      ? (scopedProjectPluginDefaults ?? workspaceProjectPluginDefaults)
      : undefined;
    return layer ? normalizePluginSelections(layer) : undefined;
  }, [
    scopedProjectPluginDefaults,
    tabInheritsProjectDefaults,
    workspaceProjectPluginDefaults,
  ]);
  const workspaceDefaultsForNotice = useMemo(() => {
    const layer = scopedProjectPluginDefaults ?? workspaceProjectPluginDefaults;
    return layer ? normalizePluginSelections(layer) : undefined;
  }, [scopedProjectPluginDefaults, workspaceProjectPluginDefaults]);
  const orgProjectConnectorsLeftOut = useMemo(
    () =>
      globalConnectorsLeftOut({
        global: globalPluginDefaults,
        scope: connectorScope,
        ...(pluginSelections ? { local: pluginSelections } : {}),
        ...(tabDisabledGlobalPluginSelections
          ? { chatTombstones: tabDisabledGlobalPluginSelections }
          : {}),
        ...(workspaceDefaultsForNotice
          ? { projectDefaults: workspaceDefaultsForNotice }
          : {}),
        ...(projectPluginTombstones
          ? { projectTombstones: projectPluginTombstones }
          : {}),
      }),
    [
      connectorScope,
      globalPluginDefaults,
      pluginSelections,
      workspaceDefaultsForNotice,
      projectPluginTombstones,
      tabDisabledGlobalPluginSelections,
    ],
  );
  const agentPluginSelections = useModelCatalogStore(
    useShallow((state) =>
      model
        ? state.snapshot?.agents?.find(
            (entry) => entry.id === getAgentModelSelectionId(model),
          )?.pluginSelections
        : undefined,
    ),
  );
  const previousAgentPluginSelectionsRef = useRef(agentPluginSelections);
  const displayedPluginSelections = useMemo(
    () =>
      globalPluginDefaults || projectPluginDefaults || organizationLayer
        ? effectiveChatPluginSelections({
            local: pluginSelections,
            projectDefaults: projectPluginDefaults,
            global: globalPluginDefaults,
            projectTombstones: projectPluginTombstones,
            chatTombstones: tabDisabledGlobalPluginSelections,
            connectorScope,
            ...organizationLayers,
          })
        : pluginSelections,
    [
      connectorScope,
      globalPluginDefaults,
      organizationLayer,
      organizationLayers,
      pluginSelections,
      projectPluginDefaults,
      projectPluginTombstones,
      tabDisabledGlobalPluginSelections,
    ],
  );
  const effectivePluginSelections = useMemo(
    () =>
      mergeAgentChatPluginSelections(
        displayedPluginSelections,
        agentPluginSelections,
      ),
    [agentPluginSelections, displayedPluginSelections],
  );
  const tabUsage = tab?.usage;
  const tabDiscovery = tab?.discovery;
  const trackedPlanId = tab?.trackedPlanId;
  const composerScope = targetOverride ?? selectedWorktree;
  const composerChatTarget: ChatRenderTarget | null =
    composerScope && tab
      ? {
          projectId: composerScope.projectId,
          worktreeId: composerScope.worktreeId,
          chatId: tab.id,
        }
      : null;
  const hasComposerChatId = !!tab?.id;
  const trackedPlanReviewStatus = useChatTabRenderState(
    composerChatTarget,
    ({ tab: storeTab }) =>
      hasComposerChatId ? storeTab?.trackedPlanReviewStatus : undefined,
  );
  const lockedProvider = tab?.lockedProvider;
  const lockedHarness = tab?.lockedHarness;
  const draftExecutionHarness = useChatTabRenderState(
    composerChatTarget,
    ({ tab: storeTab }) =>
      hasComposerChatId ? storeTab?.executionHarness : undefined,
  );
  const composerProjectId =
    targetOverride?.projectId ?? selectedWorktree?.projectId;
  const composerWorktreeId =
    targetOverride?.worktreeId ?? selectedWorktree?.worktreeId;
  const { questions: composerQuestions, onDeliveryChange } =
    useComposerQuestions(
      tab?.id,
      composerProjectId,
      composerWorktreeId,
      !isEditingQueued && !readOnly,
    );
  const hasUnansweredQuestion = useChatStore((s) =>
    tab?.id === undefined ||
    composerProjectId === undefined ||
    composerWorktreeId === undefined
      ? false
      : hasPendingQuestionForChat(
          s.pendingQuestions,
          composerProjectId,
          composerWorktreeId,
          tab.id,
        ),
  );
  const switchProbeProvider: AgentProviderType =
    lockedProvider === 'claude' ? 'codex' : 'claude';
  const continueTargetProvider: AgentProviderType | undefined =
    lockedProvider !== undefined &&
    canSwitchProviderInPlace(lockedProvider, switchProbeProvider)
      ? switchProbeProvider
      : undefined;
  const continueSourceView = useMemo(
    (): ContinuableTabLike => ({
      messages: { length: 1 },
      queuedMessages: { length: tab?.queuedMessageCount ?? 0 },
      providerType: lockedProvider,
      ...(tab?.readOnly ? { readOnly: true } : {}),
      ...(tab?.status ? { status: tab.status } : {}),
      ...(tab?.interfaceMode ? { interfaceMode: tab.interfaceMode } : {}),
      ...(tab?.pendingPlanExit ? { pendingPlanExit: tab.pendingPlanExit } : {}),
      ...(hasUnansweredQuestion ? { hasUnansweredQuestion: true } : {}),
    }),
    [
      hasUnansweredQuestion,
      lockedProvider,
      tab?.interfaceMode,
      tab?.pendingPlanExit,
      tab?.queuedMessageCount,
      tab?.readOnly,
      tab?.status,
    ],
  );
  const continueEligibility = useMemo(() => {
    if (!continueTargetProvider) return undefined;
    return canSwitchChatProvider(
      continueSourceView,
      continueTargetProvider,
      composerProjectId,
    );
  }, [composerProjectId, continueSourceView, continueTargetProvider]);
  const botsEnabled = useLabsExperimentEnabled(BOTS_EXPERIMENT_ID);
  const composerTabIsPrimary = useChatTabRenderState(
    composerChatTarget,
    ({ tab: storeTab }) => hasComposerChatId && storeTab?.role === 'primary',
  );
  const composerContextProject = useBotComposerContextStore((state) =>
    composerTabIsPrimary === true &&
    botsEnabled &&
    composerProjectId !== undefined &&
    customBotIdForProject(composerProjectId) !== null
      ? state.contexts[composerProjectId]
      : undefined,
  );
  const newChatContinueEligibility = useMemo(() => {
    if (
      (composerTabIsPrimary !== true &&
        composerProjectId !== APP_ADVISOR_PROJECT_ID) ||
      continueTargetProvider === undefined ||
      !isContinuableHarnessPair(lockedProvider, continueTargetProvider)
    )
      return undefined;
    const source: ContinuableTabLike =
      composerTabIsPrimary === true
        ? { ...continueSourceView, role: 'primary' }
        : continueSourceView;
    return canContinueOnOtherHarness(
      source,
      continueTargetProvider,
      composerProjectId,
      { worktreeId: composerWorktreeId, botsEnabled },
    );
  }, [
    botsEnabled,
    composerProjectId,
    composerTabIsPrimary,
    composerWorktreeId,
    continueSourceView,
    continueTargetProvider,
    lockedProvider,
  ]);
  const opensProviderChangeDialog = useCallback(
    (picked: AgentProviderType): boolean =>
      lockedProvider !== undefined &&
      ((continueEligibility?.ok === true &&
        canSwitchProviderInPlace(lockedProvider, picked)) ||
        (newChatContinueEligibility?.ok === true &&
          isContinuableHarnessPair(lockedProvider, picked))),
    [continueEligibility, lockedProvider, newChatContinueEligibility],
  );
  const providerChangeEligibility =
    newChatContinueEligibility ?? continueEligibility;
  const providerChangeBlock =
    providerChangeEligibility?.ok === false &&
    providerChangeEligibility.code !== 'not-continuable'
      ? providerChangeEligibility.reason
      : undefined;
  const continuesInNewChatOnly = newChatContinueEligibility !== undefined;
  const [continuePick, setContinuePick] = useState<
    | {
        tabId: string;
        model: ChatModel;
        provider: AgentProviderType;
        executionHarness?: ModelHarness;
        billingFramework?: BillingFramework;
        isStillWanted?: ModelRecoveryFreshness;
        releaseRecovery?: () => void;
        recoveryTarget?: {
          projectId: string;
          worktreeId: string;
          chatId: string;
        };
      }
    | undefined
  >(undefined);
  useEffect(() => {
    return continuePick?.releaseRecovery;
  }, [continuePick]);
  const [continueBusy, setContinueBusy] = useState(false);
  const [continueError, setContinueError] = useState<string | null>(null);
  const [continueErrorUnrecorded, setContinueErrorUnrecorded] = useState(false);
  const [continueRepairState, setContinueRepair] = useState<{
    readonly pick: NonNullable<typeof continuePick>;
    readonly unavailable: HandoffSummaryModelUnavailable;
  } | null>(null);
  const [continueAction, setContinueAction] = useState<'switch' | 'fork'>(
    'switch',
  );

  const continueTargetModel =
    continuePick !== undefined && continuePick.tabId === tab?.id
      ? continuePick.model
      : undefined;
  const continueRepair =
    continueRepairState !== null && continueRepairState.pick === continuePick
      ? continueRepairState.unavailable
      : null;

  const creditsProjectId =
    targetOverride?.projectId ?? selectedWorktree?.projectId;
  const creditsWorktreeId =
    targetOverride?.worktreeId ?? selectedWorktree?.worktreeId;
  const creditsChatId = targetOverride?.chatId ?? tabId;
  const creditsScope = useMemo(
    () =>
      chatAiCreditsScope(creditsProjectId, creditsWorktreeId, creditsChatId),
    [creditsProjectId, creditsWorktreeId, creditsChatId],
  );
  const autoRouting = useAutoModelRoutingAvailability(creditsScope);
  const autoRoutingProjectId =
    targetOverride?.projectId ?? selectedWorktree?.projectId;
  const autoRoutingSurfaceEligible =
    autoRouting.offered &&
    tab !== null &&
    autoRoutingProjectId !== undefined &&
    !isBotProjectId(autoRoutingProjectId) &&
    autoRoutingProjectId !== PIPELINE_EDITOR_PROJECT_ID &&
    autoRoutingProjectId !== PLAN_EXPLORE_CHAT_PROJECT_ID &&
    autoRoutingProjectId !== CODE_REVIEW_CHAT_PROJECT_ID;
  const hasLeftoverHarness =
    tab != null && leftoverHarnessOf(tab) !== undefined;
  const autoSelected = tab?.modelSelectionMode === 'auto';
  const handleSelectAuto = useCallback((): void => {
    void setModelSelectionMode('auto', targetOverride);
  }, [setModelSelectionMode, targetOverride]);
  const autoPickerOption = useMemo(() => {
    if (!autoRoutingSurfaceEligible) return undefined;
    return {
      selected: autoSelected,
      onSelect: handleSelectAuto,
      ...(autoRouting.unavailableReason
        ? { unavailableReason: autoRouting.unavailableReason }
        : {}),
      ...(autoRouting.unavailableAction
        ? { unavailableAction: autoRouting.unavailableAction }
        : {}),
    };
  }, [
    autoRouting.unavailableAction,
    autoRouting.unavailableReason,
    autoRoutingSurfaceEligible,
    autoSelected,
    handleSelectAuto,
  ]);

  const pairedAutoOption = pairedPickerAutoOption({
    canChangeModel: scopeCapabilities.chatModelChange === true,
    hostAutoOn: autoSelected,
    available: autoPickerOption,
    onSelect: handleSelectAuto,
  });

  const handleModelChange = useCallback(
    (
      nextModel: ChatModel,
      billingFramework?: BillingFramework,
      executionHarness?: ModelHarness,
    ): void => {
      const sourceTabId = tab?.id;
      const pickedProvider =
        executionHarness ??
        pickProvider(
          nextModel,
          chatDefaultModel(
            (targetOverride ?? selectedWorktree)?.projectId,
            useChatStore.getState().modelDefaults,
          ),
        );
      if (
        sourceTabId &&
        pickedProvider !== undefined &&
        opensProviderChangeDialog(pickedProvider)
      ) {
        setContinueError(null);
        setContinuePick({
          tabId: sourceTabId,
          model: nextModel,
          provider: pickedProvider,
          ...(executionHarness ? { executionHarness } : {}),
          ...(billingFramework ? { billingFramework } : {}),
        });
        return;
      }
      if (!hasLeftoverHarness || pickedProvider !== 'codex')
        void setModelSelectionMode('manual', targetOverride);
      if (billingFramework || executionHarness) {
        void setModelAndWait(
          nextModel,
          targetOverride,
          executionHarness,
          billingFramework,
        );
      } else {
        setModel(nextModel, targetOverride);
      }
    },
    [
      hasLeftoverHarness,
      opensProviderChangeDialog,
      setModel,
      setModelAndWait,
      setModelSelectionMode,
      tab?.id,
      targetOverride,
      selectedWorktree,
      useChatStore,
    ],
  );

  const recoverySourceTarget = ((): typeof targetOverride => {
    const sourceId = tab?.id;
    const scope = targetOverride ?? selectedWorktree;
    if (!sourceId || !scope) return undefined;
    if (targetOverride && targetOverride.chatId !== sourceId) return undefined;
    return useChatStore
      .getState()
      .worktreeChats[`${scope.projectId}/${scope.worktreeId}`]?.tabs.some(
        (candidate) => candidate.id === sourceId && candidate.kind !== 'file',
      )
      ? {
          projectId: scope.projectId,
          worktreeId: scope.worktreeId,
          chatId: sourceId,
        }
      : undefined;
  })();
  const recoveryTarget = chatModelRecoveryTarget(
    recoverySourceTarget,
    useChatStore.getState,
  );

  const handleRecoveryCommit = useCallback(
    async (
      nextModel: ChatModel,
      billingFramework?: BillingFramework,
      executionHarness?: ModelHarness,
      isStillWanted?: ModelRecoveryFreshness,
      retainContinuation?: () => () => void,
    ): Promise<boolean> => {
      if (!recoverySourceTarget || isStillWanted?.() === false) return false;
      const sourceTabId = tab?.id;
      const pickedProvider = pickProvider(
        nextModel,
        chatDefaultModel(
          (targetOverride ?? selectedWorktree)?.projectId,
          useChatStore.getState().modelDefaults,
        ),
      );
      if (
        sourceTabId &&
        executionHarness !== 'opencode' &&
        pickedProvider !== undefined &&
        opensProviderChangeDialog(pickedProvider)
      ) {
        setContinueError(null);
        setContinuePick({
          tabId: sourceTabId,
          model: nextModel,
          provider: pickedProvider,
          isStillWanted,
          releaseRecovery: retainContinuation?.(),
          recoveryTarget: recoverySourceTarget,
          ...(executionHarness ? { executionHarness } : {}),
          ...(billingFramework ? { billingFramework } : {}),
        });
        return true;
      }
      return setModelAndWait(
        nextModel,
        recoverySourceTarget,
        executionHarness,
        billingFramework,
        { isStillWanted },
      );
    },
    [
      recoverySourceTarget,
      opensProviderChangeDialog,
      selectedWorktree,
      setModelAndWait,
      tab?.id,
      targetOverride,
      useChatStore,
    ],
  );

  const handleStartNewChatWithModel = useCallback(
    (nextModel: ChatModel, billingFramework?: BillingFramework): void => {
      const target = targetOverride
        ? {
            projectId: targetOverride.projectId,
            worktreeId: targetOverride.worktreeId,
          }
        : selectedWorktree;
      if (!target) return;
      if (billingFramework)
        useChatStore.getState().rememberBillingFramework(billingFramework);
      createTab({ ...target, model: nextModel, modelExplicitlyChosen: true });
    },
    [createTab, selectedWorktree, targetOverride],
  );
  const canStartNewChatWithModel = Boolean(targetOverride ?? selectedWorktree);
  const closeContinueDialog = useCallback((): void => {
    setContinuePick(undefined);
    setContinueError(null);
    setContinueRepair(null);
  }, []);

  const continueRunIdRef = useRef(0);

  const activeComposerTabId = tab?.id;
  const lastComposerTabIdRef = useRef(activeComposerTabId);
  useEffect(() => {
    if (lastComposerTabIdRef.current === activeComposerTabId) return;
    lastComposerTabIdRef.current = activeComposerTabId;
    continueRunIdRef.current += 1;
    setContinuePick(undefined);
    setContinueError(null);
    setContinueRepair(null);
    setContinueBusy(false);
  }, [activeComposerTabId]);

  const runContinueOnProvider = useCallback(
    (useDefault: boolean): void => {
      if (continueBusy || continuePick === undefined) return;
      if (
        continuePick.tabId !== tab?.id ||
        continuePick.isStillWanted?.() === false
      ) {
        setContinuePick(undefined);
        setContinueError(null);
        setContinueRepair(null);
        return;
      }
      const { tabId, model, billingFramework } = continuePick;
      const runId = continueRunIdRef.current + 1;
      continueRunIdRef.current = runId;
      setContinueAction('fork');
      setContinueBusy(true);
      setContinueError(null);
      setContinueErrorUnrecorded(false);
      void (async (): Promise<void> => {
        try {
          const result = await continueTabOnProvider(
            tabId,
            model,
            continuePick.recoveryTarget ?? targetOverride,
            billingFramework,
            continuePick.isStillWanted,
            useDefault ? { useDefaultModel: true } : undefined,
          );
          if (result.status === 'created' && billingFramework) {
            useChatStore.getState().rememberBillingFramework(billingFramework);
          }
          if (continueRunIdRef.current !== runId) return;
          if (result.status === 'handoff-model-unavailable') {
            setContinueRepair({
              pick: continuePick,
              unavailable: result.unavailable,
            });
            return;
          }
          setContinueRepair(null);
          if (result.status === 'failed' || result.status === 'refused') {
            setContinueErrorUnrecorded(
              result.status === 'refused' || result.recorded,
            );
            setContinueError(result.message);
            return;
          }
          setContinuePick(undefined);
        } catch (error: unknown) {
          if (continueRunIdRef.current !== runId) return;
          setContinueErrorUnrecorded(
            toAppError(resolveClientAppError(error))?.recordedBy !== undefined,
          );
          setContinueError(extractIpcErrorMessage(error));
        } finally {
          if (continueRunIdRef.current === runId) setContinueBusy(false);
        }
      })();
    },
    [
      continueBusy,
      continuePick,
      continueTabOnProvider,
      tab?.id,
      targetOverride,
    ],
  );

  const handleConfirmContinue = useCallback(
    (): void => runContinueOnProvider(false),
    [runContinueOnProvider],
  );
  const handleContinueWithDefaultHandoffModel = useCallback(
    (): void => runContinueOnProvider(true),
    [runContinueOnProvider],
  );

  const handleConfirmSwitch = useCallback((): void => {
    if (continueBusy || continuePick === undefined) return;
    setContinueRepair(null);
    if (
      continuePick.tabId !== tab?.id ||
      continuePick.isStillWanted?.() === false
    ) {
      setContinuePick(undefined);
      setContinueError(null);
      return;
    }
    if (!continueEligibility || !continueEligibility.ok) {
      setContinueErrorUnrecorded(true);
      setContinueError(
        continueEligibility
          ? continueEligibility.reason
          : "This chat can't switch right now.",
      );
      return;
    }
    const { model, executionHarness, billingFramework } = continuePick;
    const modelName = getModelDisplayName(model);
    const runId = continueRunIdRef.current + 1;
    continueRunIdRef.current = runId;
    setContinueAction('switch');
    setContinueBusy(true);
    setContinueError(null);
    setContinueErrorUnrecorded(false);
    void (async (): Promise<void> => {
      try {
        const switchTarget = continuePick.recoveryTarget ?? targetOverride;
        if (
          !continuePick.isStillWanted &&
          (!hasLeftoverHarness || continuePick.provider !== 'codex') &&
          (composerProjectId === undefined ||
            !isPairedComputerId(composerProjectId))
        )
          void setModelSelectionMode('manual', switchTarget);
        const timedOut = { unconfirmed: false };
        const switched = await setModelAndWait(
          model,
          switchTarget,
          executionHarness,
          billingFramework,
          {
            isStillWanted: continuePick.isStillWanted,
            onUnconfirmed: () => {
              timedOut.unconfirmed = true;
            },
            switchesProvider: true,
            notice: {
              id: nextMsgId(),
              timestamp: Date.now(),
              text: `This chat switched to ${modelName}, which picks up the conversation so far.`,
            },
          },
        );
        if (continueRunIdRef.current !== runId) return;
        if (timedOut.unconfirmed) {
          setContinuePick(undefined);
          return;
        }
        if (!switched) {
          setContinueErrorUnrecorded(true);
          setContinueError(
            `This chat couldn't switch to ${modelName}. Try again.`,
          );
          return;
        }
        if (billingFramework)
          useChatStore.getState().rememberBillingFramework(billingFramework);
        setContinuePick(undefined);
      } catch (error: unknown) {
        reportClientAppError(error);
        if (continueRunIdRef.current !== runId) return;
        setContinueErrorUnrecorded(true);
        setContinueError(
          `This chat couldn't switch to ${modelName}. Try again.`,
        );
      } finally {
        if (continueRunIdRef.current === runId) setContinueBusy(false);
      }
    })();
  }, [
    composerProjectId,
    continueBusy,
    continueEligibility,
    continuePick,
    hasLeftoverHarness,
    setModelAndWait,
    setModelSelectionMode,
    tab?.id,
    targetOverride,
  ]);
  const creditsAvailability = useAiCreditsAvailability(creditsScope);
  const providerAvailability =
    useProviderAvailabilityForCredits(creditsAvailability);
  const selectedRepoId = tab?.selectedRepoId;
  const hasStartedSession = tab?.hasStartedSession ?? false;

  const livePendingAttachments = useChatTabRenderState(
    composerChatTarget,
    useShallow(
      ({ tab: currentTab }): AttachmentMeta[] =>
        currentTab?.pendingAttachments ?? [],
    ),
  );
  const pendingAttachments: AttachmentMeta[] = editingState
    ? editingState.attachments
    : livePendingAttachments;

  const livePendingSelections = useChatStore((s) =>
    tabId !== undefined ? s.pendingEditorSelections[tabId] : undefined,
  );
  const pendingSelections = isEditingQueued
    ? NO_PENDING_SELECTIONS
    : (livePendingSelections ?? NO_PENDING_SELECTIONS);
  const liveAttachedQuote = useLiveShareQuoteStore((s) =>
    tabId !== undefined ? s.byChat[tabId] : undefined,
  );
  const attachedQuote = isEditingQueued ? undefined : liveAttachedQuote;
  const selectionFreshnessRef = useRef<Record<string, SelectionFreshness>>({});
  const handleSelectionFreshnessChange = useCallback(
    (freshness: Record<string, SelectionFreshness>): void => {
      selectionFreshnessRef.current = freshness;
    },
    [],
  );

  const handleRevealSelection = useCallback(
    (selection: EditorSelectionContext): void => {
      const detail: RevealEditorRangeDetail = {
        absolutePath: selection.absolutePath,
        startLine: selection.startLine,
        startColumn: selection.startColumn,
        endLine: selection.endLine,
        endColumn: selection.endColumn,
      };
      document.dispatchEvent(
        new CustomEvent(REVEAL_EDITOR_RANGE_EVENT, { detail }),
      );
    },
    [],
  );

  const handleOpenSelection = useCallback(
    (selection: EditorSelectionContext): void => {
      const detail: RevealEditorRangeDetail = {
        absolutePath: selection.absolutePath,
        startLine: selection.startLine,
        startColumn: selection.startColumn,
        endLine: selection.endLine,
        endColumn: selection.endColumn,
      };
      stashPendingEditorRangeReveal(detail);
      document.dispatchEvent(
        new CustomEvent(REVEAL_EDITOR_RANGE_EVENT, { detail }),
      );
      useChatStore.getState().openFileTab({
        absolutePath: selection.absolutePath,
        filename:
          selection.displayPath.split('/').pop() ?? selection.displayPath,
      });
    },
    [useChatStore],
  );

  const handleRemoveSelection = useCallback(
    (selectionId: string): void => {
      if (tabId === undefined) return;
      useChatStore.getState().removePendingEditorSelection(tabId, selectionId);
    },
    [tabId, useChatStore],
  );

  const effectiveProviderType = useMemo(
    () => resolveEffectiveProviderType(model, providerType),
    [model, providerType],
  );
  const discoveryProviderType = resolveDiscoveryProviderType({
    model,
    providerType: effectiveProviderType,
    executionHarness: lockedHarness ?? draftExecutionHarness,
  });
  const isAccountHarness = isPlanModeReadOnly(effectiveProviderType);
  const storedSpeed = tab ? tabRequestedCodexSpeed(tab) : 'standard';
  const webCoreProjectId =
    composerProjectId !== undefined && isWebCoreScope(composerProjectId)
      ? composerProjectId
      : undefined;
  const pairedComputerProjectId =
    composerProjectId !== undefined && isPairedComputerId(composerProjectId)
      ? composerProjectId
      : undefined;
  const nonLocalProject =
    webCoreProjectId !== undefined || pairedComputerProjectId !== undefined;
  const localPluginControls = localComposerPluginControls({
    canChangePluginSelections,
    cloud: webCoreProjectId !== undefined,
    paired: pairedComputerProjectId !== undefined,
  });
  const localAgentSecrets = useChatAgentSecrets(
    !nonLocalProject ? approvalModeTarget : undefined,
  );
  const agentSecretsAgentName =
    effectiveProviderType === 'codex'
      ? 'Codex'
      : effectiveProviderType === 'cursor'
        ? 'Cursor'
        : effectiveProviderType === 'opencode'
          ? 'OpenCode'
          : effectiveProviderType === 'copilot'
            ? 'Copilot'
            : 'Claude';
  const syncPastedText = useCallback((): void => {
    setValue([...editor.children]);
  }, [editor]);
  const { interceptPaste: interceptSecretPaste, notice: pastedSecretNotice } =
    usePastedSecretGuard({
      editor,
      scope:
        !nonLocalProject &&
        !(composerProjectId !== undefined && isBotProjectId(composerProjectId))
          ? approvalModeTarget
          : undefined,
      readOnly,
      onInserted: syncPastedText,
    });
  const unbillableModelCandidate = useUnbillableModelSwitch(
    !nonLocalProject
      ? (pendingModelChange?.model ?? model ?? fallbackModel)
      : undefined,
  );
  const unbillableModelSwitch =
    unbillableModelCandidate &&
    (lockedProvider === undefined ||
      getProviderForModel(unbillableModelCandidate.switchModel) ===
        lockedProvider) &&
    (lockedHarness === undefined ||
      getExecutionHarnessForModel(unbillableModelCandidate.switchModel) ===
        lockedHarness)
      ? unbillableModelCandidate
      : null;
  const strandedGatewayModel = useStrandedGatewayModel(
    !nonLocalProject ? model : undefined,
  );
  const strandedSwitchModel = useChatStore((s) =>
    strandedGatewayModel
      ? chatDefaultModel(
          (targetOverride ?? s.selectedWorktree)?.projectId,
          s.modelDefaults,
        )
      : undefined,
  );
  const strandedGatewaySwitchModel = strandedSwitchTarget(
    tab ?? undefined,
    strandedSwitchModel,
  );
  const savedLocalModelUnavailable = useLocalModelUnavailable(
    !nonLocalProject && !readOnly && !isEditingQueued ? model : undefined,
  );
  const localModelUnavailable =
    pendingModelChange === undefined || pendingModelChange.model === model
      ? savedLocalModelUnavailable
      : null;
  const sendRefusalTarget = useMemo(
    () =>
      webCoreProjectId !== undefined &&
      composerWorktreeId !== undefined &&
      tabId
        ? {
            projectId: webCoreProjectId,
            worktreeId: composerWorktreeId,
            chatId: tabId,
          }
        : null,
    [composerWorktreeId, tabId, webCoreProjectId],
  );
  const composerRefusalTarget = useMemo(
    () =>
      sendRefusalTarget ??
      (composerProjectId !== undefined &&
      composerWorktreeId !== undefined &&
      tabId
        ? {
            projectId: composerProjectId,
            worktreeId: composerWorktreeId,
            chatId: tabId,
          }
        : null),
    [composerProjectId, composerWorktreeId, sendRefusalTarget, tabId],
  );
  const sendRefusal = useChatStore((s) =>
    composerRefusalTarget === null
      ? undefined
      : s.worktreeChats[
          `${composerRefusalTarget.projectId}/${composerRefusalTarget.worktreeId}`
        ]?.tabs.find((entry) => entry.id === composerRefusalTarget.chatId)
          ?.sendRefusal,
  );
  const cloudStop = useChatStore((s) =>
    sendRefusalTarget === null
      ? undefined
      : presentedCloudStop(
          s.worktreeChats[
            `${sendRefusalTarget.projectId}/${sendRefusalTarget.worktreeId}`
          ]?.tabs.find((entry) => entry.id === sendRefusalTarget.chatId),
        ),
  );
  const cloudTabId = webCoreProjectId === undefined ? undefined : tab?.id;
  const cloudChatId =
    cloudTabId === undefined ? null : webCoreChatId(cloudTabId);
  const pairedPluginsTarget = useMemo(
    () =>
      pairedComputerProjectId !== undefined &&
      composerWorktreeId !== undefined &&
      tab?.id !== undefined &&
      canChangePluginSelections
        ? {
            projectId: pairedComputerProjectId,
            worktreeId: composerWorktreeId,
            chatId: tab.id,
          }
        : null,
    [
      canChangePluginSelections,
      composerWorktreeId,
      pairedComputerProjectId,
      tab?.id,
    ],
  );
  const cloudPluginsTarget = useMemo(() => {
    if (webCoreProjectId === undefined || cloudTabId === undefined) return null;
    const workspaceId = webCoreLocalId(webCoreProjectId);
    const worktreeId =
      composerWorktreeId === undefined
        ? null
        : webCoreLocalId(composerWorktreeId);
    return workspaceId === null || worktreeId === null || cloudChatId === null
      ? null
      : { key: cloudTabId, workspaceId, worktreeId, chatId: cloudChatId };
  }, [cloudChatId, cloudTabId, composerWorktreeId, webCoreProjectId]);
  useEffect(() => {
    if (webCoreProjectId !== undefined)
      void loadWebCoreModels(webCoreProjectId);
  }, [webCoreProjectId]);
  const webCoreOwner = useStore(cloudCoworkStore, (state) =>
    webCoreProjectId === undefined
      ? undefined
      : cloudWorkspaceOwner(state.projects, webCoreProjectId),
  );
  const navigationContext = useWorkspaceContextStore((state) =>
    state.hydrated ? state.state.context : undefined,
  );
  const webCoreUnlockable = navigationOwnsCloudWorkspace(
    webCoreOwner,
    navigationContext,
  );
  const webCoreModels = useWebCoreModelCatalogStore(
    useShallow((state) =>
      webCoreProjectId === undefined
        ? undefined
        : webCoreModelList(state, webCoreProjectId, webCoreUnlockable),
    ),
  );
  const webCorePickerRows = useMemo(
    () =>
      webCoreModels === undefined
        ? undefined
        : webCorePickerModels(webCoreModels, model),
    [model, webCoreModels],
  );
  const webCoreUnlockAccess = useWebCoreModelCatalogStore((state) =>
    webCoreProjectId === undefined || !webCoreUnlockable
      ? undefined
      : webCoreLockedAccess(state, webCoreProjectId),
  );
  const unlockModels = useUnlockModelsAction(creditsScope);
  const [cloudUnlockFailure, setCloudUnlockFailure] = useState<
    'failed' | 'contact-admin' | null
  >(null);
  const webCoreModelLibrary = useMemo(
    () =>
      webCoreUnlockAccess === undefined || webCoreProjectId === undefined
        ? undefined
        : {
            access: webCoreUnlockAccess,
            onUnlock: (): void => {
              setCloudUnlockFailure(null);
              void unlockModels({ source: 'desktop' }).then(
                (result) => {
                  if (
                    result.outcome === 'failed' ||
                    result.outcome === 'contact-admin'
                  )
                    setCloudUnlockFailure(result.outcome);
                  else if (result.outcome === 'unlocked')
                    void reloadWebCoreModels(webCoreProjectId);
                },
                () => setCloudUnlockFailure('failed'),
              );
            },
          },
    [unlockModels, webCoreProjectId, webCoreUnlockAccess],
  );
  const webCoreLabel = useWebCoreModelCatalogStore((state) =>
    webCoreProjectId === undefined
      ? undefined
      : webCoreModelLabel(state, webCoreProjectId, model),
  );
  const webCoreLevels = useWebCoreModelCatalogStore(
    useShallow((state) =>
      webCoreProjectId === undefined
        ? undefined
        : webCoreThinkingLevels(state, webCoreProjectId, model),
    ),
  );
  const webCoreModelRunsFast = useWebCoreModelCatalogStore((state) =>
    webCoreProjectId === undefined
      ? false
      : webCoreModelOption(state, webCoreProjectId, model)?.supportsFastMode ===
        true,
  );
  const webCoreFastMode = useWebCoreFastModeStore((state) =>
    tab ? state.byChat[tab.id] === true : false,
  );
  const supportsFastMode =
    scopeCapabilities.chatFastMode === true &&
    (webCoreProjectId !== undefined
      ? webCoreModelRunsFast
      : effectiveProviderType
        ? modelConfigForProviderSupportsFastMode(effectiveProviderType)
        : false);
  useEffect(() => {
    const project =
      pairedComputerProjectId === undefined
        ? null
        : pairedComputerAddress(pairedComputerProjectId);
    const worktree =
      composerWorktreeId === undefined
        ? null
        : pairedComputerAddress(composerWorktreeId);
    if (project === null || worktree?.deviceId !== project.deviceId)
      return undefined;
    return registerPairedAvailabilityTarget(project.deviceId, {
      workspaceLocalId: project.localId,
      worktreeLocalId: worktree.localId,
    });
  }, [composerWorktreeId, pairedComputerProjectId]);
  const pairedProviderAvailability = usePairedComputerModelCatalogStore(
    (state) =>
      pairedComputerProjectId === undefined
        ? undefined
        : pairedComputerProviderAvailability(state, pairedComputerProjectId),
  );
  const pairedTask = usePairedComputerModelCatalogStore((state) =>
    pairedComputerProjectId === undefined
      ? undefined
      : pairedTaskCatalog(state, pairedComputerProjectId, composerWorktreeId),
  );
  const pairedComputerModels = Array.isArray(pairedTask)
    ? pairedTask
    : undefined;
  const pairedPersistent = usePairedComputerModelCatalogStore((state) =>
    pairedComputerProjectId && composerWorktreeId && tab && model
      ? pairedChatHasPersistent(
          state,
          pairedComputerProjectId,
          composerWorktreeId,
          tab.id,
          model,
        )
      : false,
  );
  const pairedCatalogState = useMemo(
    () =>
      pairedComputerProjectId === undefined
        ? undefined
        : pairedCatalogNotice(pairedTask, (): void => {
            const device = pairedComputerAddress(pairedComputerProjectId);
            if (device !== null) readPairedAvailabilityAgain(device.deviceId);
          }),
    [pairedComputerProjectId, pairedTask],
  );
  const pairedComputerPickerRows = useMemo(
    () =>
      pairedComputerProjectId === undefined
        ? undefined
        : pairedComputerPickerModels(pairedComputerModels, model),
    [model, pairedComputerModels, pairedComputerProjectId],
  );
  const handlePairedModelChange = useCallback(
    (modelId: ChatModel, harness?: ModelHarness): void => {
      if (scopeCapabilities.chatModelChange !== true) return;
      const { provider: pickedProvider, harness: routedHarness } =
        pairedPickedRoute(pairedComputerModels, modelId, harness);
      if (
        tab?.id !== undefined &&
        pickedProvider !== undefined &&
        opensProviderChangeDialog(pickedProvider)
      ) {
        setContinueError(null);
        setContinuePick({
          tabId: tab.id,
          model: modelId,
          provider: pickedProvider,
          ...(routedHarness ? { executionHarness: routedHarness } : {}),
        });
        return;
      }
      void setModelAndWait(modelId, targetOverride, routedHarness);
    },
    [
      opensProviderChangeDialog,
      pairedComputerModels,
      scopeCapabilities.chatModelChange,
      setModelAndWait,
      tab?.id,
      targetOverride,
    ],
  );
  const pairedLockedHarness =
    pairedComputerProjectId === undefined
      ? undefined
      : pairedPickerLockedHarness({
          capturedHarness: tab?.capturedHarness,
          executionHarness: tab?.executionHarness,
          providerType: tab?.providerType,
        });
  const pairedComputerLabel =
    pairedComputerProjectId === undefined
      ? undefined
      : pairedComputerModelLabel(pairedComputerModels, model);
  const pairedChatLevels = useMemo(
    () =>
      pairedComputerProjectId === undefined
        ? undefined
        : pairedChatThinkingLevels(pairedComputerModels, {
            model,
            capturedHarness: tab?.capturedHarness,
            executionHarness: tab?.executionHarness,
            providerType: tab?.providerType,
          }),
    [
      model,
      pairedComputerModels,
      pairedComputerProjectId,
      tab?.capturedHarness,
      tab?.executionHarness,
      tab?.providerType,
    ],
  );
  const localSpeedControl = supportsFastMode && !nonLocalProject;
  const thinkingHarness = useThinkingHarness({
    lockedHarness,
    executionHarness: draftExecutionHarness,
    model,
    effectiveProviderType,
  });
  const isCodex = thinkingHarness === 'codex';
  const aiCreditsRouted = tab ? isTabAiCreditsRouted(tab) : false;
  const codexRouteContext: CodexSpeedRouteContext | null =
    tab && composerProjectId && composerWorktreeId
      ? {
          kind: 'chat',
          projectId: composerProjectId,
          worktreeId: composerWorktreeId,
          chatId: tab.id,
          billing: {
            aiCreditsRouting: tab.aiCreditsRouting,
            subscriptionBillingOverride: tab.subscriptionBillingOverride,
          },
        }
      : null;
  const speedControl = useContextualCodexSpeedControl({
    enabled: localSpeedControl || (!nonLocalProject && isCodex),
    context: codexRouteContext,
    revalidationKey: lockedHarness ?? draftExecutionHarness,
    route: {
      model,
      auto: autoSelected,
      capturedHarness: lockedHarness ?? draftExecutionHarness,
      aiCreditsRouted,
    },
  });
  const declaredThinkingLevels =
    webCoreLevels ??
    pairedChatLevels ??
    getEffectiveSupportedThinkingLevelsForModel(
      model,
      aiCreditsRouted,
      effectiveProviderType ?? 'claude',
      thinkingHarness,
    );
  const supportedThinkingLevels: readonly ThinkingLevel[] =
    !autoSelected &&
    isCodex &&
    !aiCreditsRouted &&
    (speedControl.persistentAvailable || pairedPersistent) &&
    declaredThinkingLevels.length > 0
      ? [...declaredThinkingLevels, 'persistent']
      : declaredThinkingLevels;
  const effortVisible =
    offersThinkingLevelChoice(supportedThinkingLevels) &&
    scopeCapabilities.chatThinkingLevel === true;
  const effortControl = composerEffortControl({
    effortVisible,
    supportsFastMode,
    runsElsewhere: nonLocalProject,
    singleLevel: supportedThinkingLevels.length === 1,
  });
  const displayThinkingLevel =
    thinkingLevel === 'persistent'
      ? thinkingLevel
      : clampThinkingLevelForModel(
          thinkingLevel,
          model,
          thinkingHarness,
          aiCreditsRouted,
          supportedThinkingLevels,
        );
  const localRequestedSpeed = useCodexSpeedDowngrade({
    enabled: localSpeedControl,
    speed: storedSpeed,
    control: speedControl,
    apply: (next): void => void setSpeed(next, targetOverride),
  });
  const requestedSpeed: CodexSpeed =
    webCoreProjectId === undefined
      ? localRequestedSpeed
      : webCoreFastMode
        ? 'fast'
        : 'standard';
  const nextSpeed: CodexSpeed =
    webCoreProjectId === undefined && pairedComputerProjectId === undefined
      ? nextCodexSpeed(requestedSpeed, speedControl.states)
      : requestedSpeed === 'fast'
        ? 'standard'
        : 'fast';
  const cycleSpeed = useCallback((): void => {
    void setSpeed(nextSpeed, targetOverride);
  }, [setSpeed, nextSpeed, targetOverride]);
  const ultraFastNote = speedControl.ultraFastNote;
  const cycleSpeedFromMenu = useCallback((): void => {
    cycleSpeed();
    if (requestedSpeed === 'fast' && ultraFastNote !== null)
      addToast(ultraFastNote, 'info');
  }, [cycleSpeed, addToast, requestedSpeed, ultraFastNote]);
  const composerTurn = useComposerTurnActivity(composerChatTarget, tab?.status);
  const planReviewHere = scopeCapabilities.chatWorkflows?.planReview === true;
  const pairedQueuedInput = useChatTabRenderState(
    composerChatTarget,
    ({ runtime }) => holdsQueuedInput(runtime),
  );
  const resolvedExit: PendingPlanExit | null = useMemo(() => {
    if (!planReviewHere && pairedComputerProjectId === undefined) return null;
    return resolveComposerPendingPlanExit(tab, composerScope, pendingPlanExits);
  }, [
    pendingPlanExits,
    composerScope,
    planReviewHere,
    pairedComputerProjectId,
    tab,
  ]);
  const pairedPlan = pairedPlanCard({
    paired: pairedComputerProjectId !== undefined,
    queuedInput: pairedQueuedInput,
    planReview: planReviewHere,
    revisionRequiresProposal:
      scopeCapabilities.chatWorkflows?.revisionRequiresProposal === true,
    antigravityPlanApproval:
      scopeCapabilities.chatWorkflows?.antigravityPlanApproval === true,
    source: resolvedExit?.source,
    tab,
    turnActive: composerTurn.activity !== 'idle',
  });
  const pendingExit = pairedPlan.hidden ? null : resolvedExit;
  const planReadOnlyHint = pairedPlan.readOnlyHint;
  const planExitRequestId = pendingExit?.requestId;
  const displayedExitIsProposal = isPlanProposal({
    reviewMode: pendingExit?.toolInput.reviewMode,
    source: pendingExit?.source,
  });
  const proposalTracksAfterExit =
    displayedExitIsProposal &&
    (pendingExit?.source === 'codex' ||
      pendingExit?.source === 'cursor' ||
      pendingExit?.source === 'antigravity');
  const tabRevisionNumber = tab?.latestRevisionNumber;
  const hasTrackedProposalRevision = useActivityStore((state) => {
    if (
      !proposalTracksAfterExit ||
      !planExitRequestId ||
      !composerProjectId ||
      !composerWorktreeId
    )
      return false;
    const plan = state.trackedPlans[
      `${composerProjectId}/${composerWorktreeId}`
    ]?.find((entry) => entry.id === trackedPlanId);
    if (!plan) return false;
    return pairedComputerProjectId !== undefined
      ? plan.latestRevisionNumber === tabRevisionNumber &&
          plan.latestProposalRequestId === planExitRequestId
      : plan.revisions.some(
          (revision) =>
            revision.revisionNumber === tabRevisionNumber &&
            revision.proposalRequestId === planExitRequestId,
        );
  });
  useEffect(() => {
    if (
      !proposalTracksAfterExit ||
      !planExitRequestId ||
      !trackedPlanId ||
      !composerProjectId ||
      !composerWorktreeId
    )
      return;
    const activity = useActivityStore.getState();
    const read =
      pairedComputerProjectId !== undefined
        ? activity.loadTrackedPlans(composerProjectId, composerWorktreeId)
        : activity.ensureTrackedPlanLoaded(
            composerProjectId,
            composerWorktreeId,
            trackedPlanId,
          );
    void read.catch((error: unknown) => {
      reportClientAppError(error);
    });
  }, [
    proposalTracksAfterExit,
    planExitRequestId,
    trackedPlanId,
    composerProjectId,
    composerWorktreeId,
    pairedComputerProjectId,
  ]);
  const planRevisionNumber =
    displayedExitIsProposal &&
    trackedPlanId &&
    planExitRequestId &&
    planExitRequestId === tab?.pendingPlanExitRequestId &&
    (pendingExit?.source === 'opencode' || hasTrackedProposalRevision)
      ? tabRevisionNumber
      : undefined;

  const pendingExitProjectId = pendingExit?.projectId;
  const pendingExitWorktreeId = pendingExit?.worktreeId;
  const pendingExitChatId = pendingExit?.chatId;
  const planCommentsTarget = useMemo((): PlanApprovalCommentsTarget | null => {
    if (
      !trackedPlanId ||
      !pendingExitChatId ||
      !composerProjectId ||
      !composerWorktreeId ||
      pendingExitProjectId !== composerProjectId ||
      pendingExitWorktreeId !== composerWorktreeId
    ) {
      return null;
    }
    return {
      projectId: composerProjectId,
      worktreeId: composerWorktreeId,
      planId: trackedPlanId,
      chatId: pendingExitChatId,
    };
  }, [
    trackedPlanId,
    pendingExitChatId,
    pendingExitProjectId,
    pendingExitWorktreeId,
    composerProjectId,
    composerWorktreeId,
  ]);
  const pendingPlanCopy = useMemo((): PlanCopyState | undefined => {
    if (pendingExit === null) return undefined;
    const plan = pendingExit.toolInput.plan;
    return planCopyStateFromMarkdown(typeof plan === 'string' ? plan : null);
  }, [pendingExit]);

  const planRequestKey =
    pendingExit === null
      ? null
      : `${pendingExit.chatId}:${pendingExit.requestId}`;
  const [closedPlanRequestKey, setClosedPlanRequestKey] = useState<
    string | null
  >(null);
  const planWaiting =
    !hidePlanMode && !isEditingQueued && planRequestKey !== null;
  const planCardOpen = planWaiting && closedPlanRequestKey !== planRequestKey;
  const planReady = planWaiting && !planCardOpen;

  const isAppAdvisorComposer =
    composerProjectId !== undefined && isBotProjectId(composerProjectId);
  const appAdvisorEntryTabIds = useChatStore(
    useShallow((s): string[] =>
      isAppAdvisorComposer
        ? (s.worktreeChats[
            `${composerProjectId}/${composerWorktreeId ?? ''}`
          ]?.tabs.map((entry) => entry.id) ?? [])
        : [],
    ),
  );
  const botsKnownOff = useLabsExperimentKnownOff(BOTS_EXPERIMENT_ID);
  const startsOnStampedDefault = useChatStore((s) => {
    const selection = targetOverride ?? s.selectedWorktree;
    const chatId = targetOverride?.chatId ?? tab?.id;
    if (!selection || !chatId) return false;
    const chat = s.worktreeChats[
      `${selection.projectId}/${selection.worktreeId}`
    ]?.tabs.find((entry) => entry.id === chatId);
    return (
      chat !== undefined &&
      !chatTabHasConversationContent(chat) &&
      usesStampedChatDefault(chat)
    );
  });
  const replacedDefaultStartingModel =
    !nonLocalProject &&
    startsOnStampedDefault &&
    !isEditingQueued &&
    !readOnly &&
    pendingModelChange === undefined
      ? (model ?? fallbackModel)
      : undefined;
  const modelReplacement = useNewChatModelReplacement(
    replacedDefaultStartingModel,
    !isAppAdvisorComposer
      ? 'defaultModel'
      : botsEnabled
        ? 'defaultBot'
        : 'orchestrator',
  );
  const appAdvisorQuestion = useAppAdvisorStore((s) =>
    isAppAdvisorComposer && !isEditingQueued && !readOnly
      ? pendingQuestionForComposer(s.pendingQuestions, {
          projectId: composerProjectId,
          worktreeId: composerWorktreeId,
          chatId: tab?.id,
          entryTabIds: appAdvisorEntryTabIds,
          primaryShown: !botsKnownOff,
        })
      : undefined,
  );
  const appAdvisorPending = useMemo(
    (): ComposerPendingQuestion | undefined =>
      appAdvisorQuestion
        ? {
            requestId: appAdvisorQuestion.requestId,
            questions: [appAdvisorQuestion.question],
          }
        : undefined,
    [appAdvisorQuestion],
  );
  const { pending: activeQuestion, delivery: activeQuestionDelivery } =
    selectComposerQuestion(
      appAdvisorPending,
      APP_ADVISOR_QUESTION_DELIVERY,
      composerQuestions[0],
    );
  const activeSecretRequest = appAdvisorPending
    ? undefined
    : composerQuestions[0]?.questions[0]?.secretRequest;
  const liveQuestionIds = useMemo(
    (): ReadonlySet<string> =>
      new Set([
        ...composerQuestions.map((entry) => entry.requestId),
        ...(appAdvisorPending ? [appAdvisorPending.requestId] : []),
      ]),
    [appAdvisorPending, composerQuestions],
  );
  const questionPrompt = useComposerQuestionPrompt(
    activeQuestion,
    onDeliveryChange,
    activeQuestionDelivery,
    liveQuestionIds,
    composerProjectId,
    scopeCapabilities,
  );
  const questionPromptClosed = useQuestionPromptClosed(
    activeQuestion?.requestId,
  );
  const questionPromptOpen =
    activeQuestion !== undefined && !questionPromptClosed;
  const questionReady = activeQuestion !== undefined && !questionPromptOpen;
  const promptOpen = questionPromptOpen || planCardOpen;
  const readOnlyPlanHolds = readOnlyPlanHoldsComposer({
    planCardOpen,
    questionPromptOpen,
    planReadOnlyHint,
  });
  const questionPlaceholder = questionPromptPlaceholder(
    questionPrompt.prompt.question,
  );

  const cloudTurnStarting = useWebCoreStartingTurnStore(
    (s) =>
      sendRefusalTarget !== null &&
      s.byChat[liveReplyKey(sendRefusalTarget)] === true,
  );
  const isStreaming =
    (composerTurn.activity !== 'idle' || cloudTurnStarting) && !pendingExit;
  const sessionSettingsChanged = useChatTabRenderState(
    composerChatTarget,
    ({ runtime }) =>
      runtime?.steeringCapabilities?.steerBlockedReason === 'settings_change',
  );
  const showSettingsNextTurn =
    isStreaming &&
    sessionSettingsChanged &&
    pairedComputerProjectId === undefined;
  const cloudAgentSecrets = useWebCoreChatSecrets(
    webCoreProjectId === undefined ? undefined : approvalModeTarget?.chatId,
    `${
      activeSecretRequest === undefined
        ? ''
        : (composerQuestions[0]?.requestId ?? '')
    }:${composerTurn.activity === 'idle' ? 'idle' : 'busy'}`,
  );
  const agentSecrets =
    webCoreProjectId === undefined ? localAgentSecrets : cloudAgentSecrets;
  const cloudSandboxState = useCloudSandboxState(
    sendRefusalTarget === null ? null : liveReplyKey(sendRefusalTarget),
  );
  const cloudTurnWaitsForWake =
    cloudTurnStarting &&
    (cloudSandboxState === 'asleep' || cloudSandboxState === 'waking');
  const cloudStopWaitsForWake =
    isStreaming &&
    pendingModelChange === undefined &&
    (cloudStop === 'stopping' || cloudStop === 'retryable') &&
    cloudTurnWaitsForWake;
  const pendingTurnSettingsState = usePendingTurnSettings({
    projectId: targetOverride?.projectId ?? selectedWorktree?.projectId,
    worktreeId: targetOverride?.worktreeId ?? selectedWorktree?.worktreeId,
    chatId: tab?.id,
    turnActive: isStreaming,
    model,
    thinkingLevel,
    supportedThinkingLevels,
  });
  const chatSendDisabled = scopeCapabilities.chatSend === false;
  const runningTurnId = useChatTabRenderState(
    composerChatTarget,
    ({ runtime }) => runtime?.activeTurn?.userMessageId ?? null,
  );
  const stopRequested = useChatTabRenderState(
    composerChatTarget,
    ({ tab: storeTab }) => storeTab?.cancelRequestedByUser === true,
  );
  const [stopPressedForTurn, setStopPressedForTurn] = useState<
    string | null | undefined
  >(undefined);
  useEffect(() => {
    if (!isStreaming) setStopPressedForTurn(undefined);
  }, [isStreaming]);
  const stopPressedHere =
    stopPressedForTurn !== undefined && stopPressedForTurn === runningTurnId;
  const [unconfirmedStop, setUnconfirmedStop] = useState<
    string | null | undefined
  >();
  const [stopFailedDismissed, setStopFailedDismissed] = useState(false);
  const stopAttempt = useRef(0);
  const failedPress = useRef<string | undefined>(undefined);
  useEffect(() => {
    stopAttempt.current += 1;
    failedPress.current = undefined;
    setUnconfirmedStop(undefined);
  }, [cancelShortcutChatKey, runningTurnId, isStreaming]);
  const handleCancelRunningChat = useCallback((): void => {
    if (chatSendDisabled) return;
    setStopPressedForTurn(runningTurnId);
    setUnconfirmedStop(undefined);
    const attempt = ++stopAttempt.current;
    const press = failedPress.current ?? crypto.randomUUID();
    failedPress.current = press;
    void cancelSession(targetOverride, press)
      .then(() => {
        if (attempt === stopAttempt.current) failedPress.current = undefined;
      })
      .catch((error: unknown) => {
        reportClientAppError(error);
        if (attempt !== stopAttempt.current || !composerMountedRef.current)
          return;
        if (composerRefusalTarget)
          clearStopFailedNotice(useChatStore, composerRefusalTarget);
        setStopFailedDismissed(false);
        setUnconfirmedStop(runningTurnId);
      });
  }, [
    cancelSession,
    chatSendDisabled,
    composerRefusalTarget,
    runningTurnId,
    targetOverride,
    useChatStore,
  ]);
  useCancelRunningChatShortcut({
    enabled: isStreaming && !chatSendDisabled && cloudStop !== 'stopping',
    active: composerShortcutsEnabled && !isEditingQueued,
    onCancel: handleCancelRunningChat,
    chatKey: cancelShortcutChatKey,
    ownerDocument: cancelShortcutOwnerDocument,
    targetRootRef: cancelShortcutTargetRootRef,
  });

  const memoryHeldCount = tab?.queuedMemoryHeldCount;
  const memoryHeldOldestIndex = tab?.queuedMemoryHeldOldestIndex;
  const stuckMinutes = useStuckAgentTimer(
    composerTurn.activity === 'active' &&
      !pendingExit &&
      tab?.hasActiveAgentStep !== true &&
      memoryHeldCount === undefined,
    composerChatTarget,
    composerTurn.confirmStuckTurn,
  );
  const stuck = stuckMinutes !== null;
  const [stuckDismissed, setStuckDismissed] = useState(false);
  useEffect((): void => {
    setStuckDismissed(false);
  }, [stuck, tab?.id]);
  useEffect((): void => {
    setStopFailedDismissed(false);
  }, [cloudStop]);

  const localResourceGuardBlock = useResourceMonitorStore(
    useShallow((s) => {
      const snapshot = s.snapshot;
      if (!snapshot || snapshot.guards.chatTurns.blocked !== true) {
        return null;
      }
      return {
        maxConcurrentTurns: snapshot.guards.chatTurns.maxConcurrentTurns,
      };
    }),
  );
  const resourceGuardBlock =
    pairedComputerProjectId !== undefined ? null : localResourceGuardBlock;
  const isResourceGuardBlocked = resourceGuardBlock !== null;
  const resourceGuardMessage: string | null = resourceGuardBlock
    ? resourceGuardBlock.maxConcurrentTurns !== null
      ? `${brandText.appName} is at its limit of ${String(resourceGuardBlock.maxConcurrentTurns)} concurrent chat turn${resourceGuardBlock.maxConcurrentTurns === 1 ? '' : 's'}, so wait for one to finish before sending another.`
      : 'Sends resume when active work finishes.'
    : null;

  const [pluginsModalOpen, setPluginsModalOpen] = useState(false);
  const [pluginsModalInheritedLayers, setPluginsModalInheritedLayers] =
    useState<InheritedPluginLayers | null>(null);
  const [pluginsModalOrganization, setPluginsModalOrganization] = useState<
    OrganizationLayerView | undefined
  >(undefined);
  const [pluginsModalProjectBase, setPluginsModalProjectBase] = useState<
    ChatTabPluginSelections | null | undefined
  >(undefined);
  const openPluginsModal = useCallback(async (): Promise<void> => {
    if (webCoreProjectId !== undefined) {
      if (cloudPluginsTarget !== null) setPluginsModalOpen(true);
      return;
    }
    if (pairedPluginsTarget !== null) {
      setPluginsModalOpen(true);
      return;
    }
    if (!localPluginControls.modal) return;
    const hydrated = await useGlobalPluginDefaultsStore.getState().hydrate();
    const defaultsStore = useGlobalPluginDefaultsStore.getState();
    if (globalOverlayEligible && (!hydrated || !defaultsStore.hydrated)) {
      raiseChatFailure({
        source: 'chat-plugin-defaults',
        message: "Couldn't load your default plugins.",
        retry: openPluginsModal,
      });
      return;
    }
    const projectDefaults =
      overlayProjectId !== undefined &&
      overlayWorktreeId !== undefined &&
      tabInheritsProjectDefaults
        ? getProjectPluginDefaults(
            overlayProjectId,
            overlayWorktreeId,
            useChatStore.getState().worktreeDefaultPlugins,
          )
        : undefined;
    const projectTombstones =
      overlayProjectId !== undefined
        ? getProjectPluginTombstones(overlayProjectId)
        : undefined;
    let organizationView: OrganizationLayerView | null | undefined;
    if (
      globalOverlayEligible &&
      overlayProjectId !== undefined &&
      overlayWorktreeId !== undefined
    ) {
      const organizationStore = useOrganizationLayerStore.getState();
      await organizationStore.load(overlayProjectId, overlayWorktreeId);
      organizationView =
        useOrganizationLayerStore.getState().views[
          `${overlayProjectId}/${overlayWorktreeId}`
        ];
    }
    setPluginsModalOrganization(organizationView ?? undefined);
    setPluginsModalProjectBase(
      globalOverlayEligible &&
        overlayProjectId !== undefined &&
        overlayWorktreeId !== undefined &&
        tabInheritsProjectDefaults
        ? projectDefaults
          ? normalizePluginSelections(projectDefaults)
          : null
        : undefined,
    );
    setPluginsModalInheritedLayers(
      globalOverlayEligible
        ? {
            ...(projectDefaults
              ? { projectDefaults: normalizePluginSelections(projectDefaults) }
              : {}),
            ...(defaultsStore.hydrated
              ? { global: defaultsStore.selections }
              : {}),
            ...(projectTombstones ? { projectTombstones } : {}),
            ...(overlayProjectId !== undefined &&
            overlayWorktreeId !== undefined
              ? {
                  connectorScope: getProjectConnectorScope(
                    overlayProjectId,
                    overlayWorktreeId,
                  ),
                }
              : {}),
            ...organizationLayersFor(
              organizationView,
              tabInheritsProjectDefaults,
            ),
          }
        : null,
    );
    setPluginsModalOpen(true);
  }, [
    raiseChatFailure,
    cloudPluginsTarget,
    globalOverlayEligible,
    overlayProjectId,
    overlayWorktreeId,
    localPluginControls.modal,
    pairedPluginsTarget,
    tabInheritsProjectDefaults,
    webCoreProjectId,
  ]);
  const [issuePickerOpen, setIssuePickerOpen] = useState(false);
  const [pipelineModalOpen, setPipelineModalOpen] = useState(false);
  const [pipelineRunning, setPipelineRunning] = useState(false);
  const [pipelineRunError, setPipelineRunError] = useState<string | null>(null);
  const [handoffLoading, setHandoffLoading] = useState(false);
  const [handoffError, setHandoffError] = useState<string | null>(null);
  const [handoffRepairState, setHandoffRepair] = useState<{
    readonly tabId: string | undefined;
    readonly unavailable: HandoffSummaryModelUnavailable;
  } | null>(null);
  const handoffRepair =
    handoffRepairState !== null && handoffRepairState.tabId === tabId
      ? handoffRepairState.unavailable
      : null;
  const [handoffUsingDefault, setHandoffUsingDefault] = useState(false);

  const setPluginSelections = useChatStore((s) => s.setPluginSelections);

  const lockedSkillKeys = useMemo(
    () =>
      new Set(
        (lockedSkillRefs ?? []).map(
          (ref) => `${ref.sourceId}/${ref.skillName}`,
        ),
      ),
    [lockedSkillRefs],
  );
  const trackedProjectId = useProjectsStore((state) => {
    const owner = state.projects.find(
      (project) => project.id === composerScope?.projectId,
    )?.owner;
    return owner?.type === 'organization' ? owner.projectId : undefined;
  });
  const recommendations = useRecommendedConnectorCues(
    trackedProjectId ? { projectId: trackedProjectId } : null,
  );
  const hasPluginSelections =
    (effectivePluginSelections?.collectionIds?.length ?? 0) > 0 ||
    (effectivePluginSelections?.bundleIds?.length ?? 0) > 0 ||
    (effectivePluginSelections?.skillRefs ?? []).some(
      (ref) => !lockedSkillKeys.has(`${ref.sourceId}/${ref.skillName}`),
    ) ||
    (effectivePluginSelections?.pluginRefs?.length ?? 0) > 0 ||
    (effectivePluginSelections?.mcpServerRefs?.length ?? 0) > 0;

  const composerPopupAnchorRef = useRef<HTMLSpanElement>(null);
  const plusTriggerRef = useRef<HTMLButtonElement>(null);

  const tabDiscoveryLoading = useChatStore((s) => s.tabDiscoveryLoading);
  const refreshWorktreeTabDiscoveries = useChatStore(
    (s) => s.refreshWorktreeTabDiscoveries,
  );
  useEffect(() => {
    const previousAgentPluginSelections =
      previousAgentPluginSelectionsRef.current;
    if (previousAgentPluginSelections === agentPluginSelections) return;
    if (!slashCommandTarget || !tab) return;
    previousAgentPluginSelectionsRef.current = agentPluginSelections;

    refreshWorktreeTabDiscoveries(
      slashCommandTarget.projectId,
      slashCommandTarget.worktreeId,
    );
  }, [
    agentPluginSelections,
    refreshWorktreeTabDiscoveries,
    slashCommandTarget,
    tab,
  ]);
  const projects = useProjectsStore((s) => s.projects);
  const discoveryLoading = useProjectsStore((s) => s.discoveryLoading);

  const childRepos = useMemo(() => {
    if (!selectedWorktree) return [];
    const project = projects.find((p) => p.id === selectedWorktree.projectId);
    if (!project || project.type !== 'multi-repo') return [];
    return project.repos.map((repo) => ({ id: repo.id, name: repo.name }));
  }, [projects, selectedWorktree]);
  const isMultiRepo = childRepos.length > 0;

  const { allCommands, isRefreshing } = useMemo(() => {
    if (!slashCommandTarget || isAccountHarness)
      return { allCommands: [], isRefreshing: false };

    const project = projects.find((p) => p.id === slashCommandTarget.projectId);
    const worktree =
      project && project.type !== 'cowork'
        ? project.worktrees.find(
            (w) => w.uuid === slashCommandTarget.worktreeId,
          )
        : undefined;
    const slashCommands = selectDiscoverySlashCommands({
      providerType: discoveryProviderType,
      tabDiscovery,
      worktreeDiscovery: worktree?.discovery,
    });

    const commands = [...(slashCommands ?? [])].sort((a, b) =>
      a.name.localeCompare(b.name),
    );

    const tabLoading = tab ? tabDiscoveryLoading.has(tab.id) : false;
    const wtKey = `${slashCommandTarget.projectId}/${slashCommandTarget.worktreeId}`;
    const refreshing = tabLoading || discoveryLoading.has(wtKey);

    return {
      allCommands: commands,
      isRefreshing: refreshing,
    };
  }, [
    slashCommandTarget,
    tab,
    tabDiscovery,
    projects,
    discoveryProviderType,
    isAccountHarness,
    tabDiscoveryLoading,
    discoveryLoading,
  ]);

  const inventoryProviderType = thinkingHarness;
  const invocableInventory = useInvocableInventory(inventoryProviderType);

  const collectionIdsKey = (
    effectivePluginSelections?.collectionIds ?? []
  ).join('\n');
  const [collectionEnabledRefs, setCollectionEnabledRefs] =
    useState<CollectionEnabledRefs>(NO_COLLECTION_REFS);
  const [collectionMcpRefs, setCollectionMcpRefs] = useState<CollectionMcpRefs>(
    NO_COLLECTION_MCP_REFS,
  );
  const collectionStatus = useDesktopInstalledItemStatuses(
    collectionIdsKey !== '',
  );
  useEffect(() => {
    const ids = collectionIdsKey ? collectionIdsKey.split('\n') : [];
    if (ids.length === 0) {
      setCollectionEnabledRefs(NO_COLLECTION_REFS);
      setCollectionMcpRefs(NO_COLLECTION_MCP_REFS);
      return;
    }
    let cancelled = false;
    void (async (): Promise<void> => {
      try {
        const configs = await Promise.all(
          ids.map((id) =>
            window.collections.loadCollection(id).catch(() => null),
          ),
        );
        if (cancelled) return;
        setCollectionEnabledRefs(flattenCollectionRefs(configs));
        setCollectionMcpRefs({
          key: collectionIdsKey,
          byId: new Map(
            ids.map((id, index) => [
              id,
              (configs[index]?.mcpServers ?? []).map((ref) => ({
                serverId: ref.serverId,
              })),
            ]),
          ),
        });
      } catch {
        if (!cancelled) {
          setCollectionEnabledRefs(NO_COLLECTION_REFS);
          setCollectionMcpRefs({ key: collectionIdsKey, byId: new Map() });
        }
      }
    })();
    return (): void => {
      cancelled = true;
    };
  }, [collectionIdsKey]);
  const recommendedOffItems = useMemo(
    () =>
      recommendations === null
        ? NO_RECOMMENDED_ITEMS
        : recommendedToolsOffItems(
            recommendations,
            effectivePluginSelections,
            collectionIdsKey,
            collectionMcpRefs,
            collectionStatus.state,
          ),
    [
      recommendations,
      effectivePluginSelections,
      collectionIdsKey,
      collectionMcpRefs,
      collectionStatus.state,
    ],
  );
  const recommendedOff = recommendedOffItems.length;
  const recommendedToConnect = useMemo(
    () => recommendedOffItems.filter((item) => !item.hasUsableAccount),
    [recommendedOffItems],
  );

  const { typeaheadCommands } = useMemo(() => {
    const {
      discoveredCommands,
      promotedInventoryCommands,
      availableInventoryCommands,
    } = buildSlashInventoryCommands({
      entries: invocableInventory.entries,
      discoveredCommands: allCommands,
      selections: effectivePluginSelections,
      collectionRefs: collectionEnabledRefs,
      isDiscovering: isRefreshing,
    });
    const typeahead: SlashCommandData[] = [
      ...discoveredCommands,
      ...promotedInventoryCommands,
      ...availableInventoryCommands,
    ];
    return {
      typeaheadCommands: typeahead,
    };
  }, [
    invocableInventory.entries,
    allCommands,
    effectivePluginSelections,
    collectionEnabledRefs,
    isRefreshing,
  ]);

  const serializedDraft = useMemo(() => serializeEditorValue(value), [value]);
  const quoteBlockedReason =
    attachedQuote === undefined
      ? null
      : liveShareQuoteBlockedReason(
          tab?.scheduledSendDraft?.runAt !== undefined,
          serializedDraft.text.trim(),
        );
  const readComposerText = useCallback(
    (): string => serializeEditorValue(editor.children).text.trim(),
    [editor],
  );
  const mergedFileReferences = useMemo(
    () =>
      mergePromptAwareFileReferences(
        serializedDraft.fileReferences,
        extraFileReferences,
      ),
    [extraFileReferences, serializedDraft.fileReferences],
  );

  const terminalModeEnabled =
    !disableTerminalMode &&
    scopeCapabilities.terminalPty === true &&
    selectedWorktree !== null &&
    selectedWorktree !== undefined &&
    !isCoworkChatTarget(selectedWorktree.projectId) &&
    !isPairedComputerTask(composerProjectId) &&
    !readOnly;
  const runTerminalCommandRef = useRef<(command: string) => Promise<void>>(() =>
    Promise.reject(new Error('Terminal mode is not ready')),
  );
  const terminalCommandSentRef = useRef<() => void>(() => undefined);
  const runInTerminal = useCallback(
    (command: string): Promise<void> => runTerminalCommandRef.current(command),
    [],
  );
  const handleTerminalCommandSent = useCallback(
    (): void => terminalCommandSentRef.current(),
    [],
  );
  const terminalMode = useTerminalComposerMode({
    draftText: serializedDraft.text,
    enabled: terminalModeEnabled,
    runInTerminal,
    onSent: handleTerminalCommandSent,
  });
  const isTerminalMode = terminalMode.active;
  const roomComposer = useLiveShareRoomComposerState({
    editor,
    chatId: tabId,
    draftText: serializedDraft.text,
    enabled: !isEditingQueued && !isTerminalMode && !readOnly,
    scheduled: tab?.scheduledSendDraft?.runAt !== undefined,
    sync: () => setValue(structuredClone(editor.children)),
  });
  const roomMode = roomComposer?.mode === 'room';
  const [roomPostError, setRoomPostError] = useState<string | null>(null);
  const {
    message: promptMentionProblem,
    report: reportPromptMentionProblem,
    clear: clearPromptMentionProblem,
    noteDraftChange: notePromptMentionDraftChange,
  } = usePromptMentionProblem(tabId, mergedFileReferences);
  const {
    message: unreadAccountNotice,
    startPress: startSendPress,
    clear: clearUnreadAccountNotice,
  } = useUnreadAccountNotice(
    JSON.stringify([
      composerProjectId,
      composerWorktreeId,
      tabId,
      isEditingQueued,
    ]),
  );
  const roomBlockedReason =
    roomComposer !== null &&
    roomComposer.recipient === 'agent' &&
    roomComposer.attachments.length > 0
      ? liveShareRoomBlockedReason(
          tab?.scheduledSendDraft?.runAt !== undefined,
          serializedDraft.text.trim(),
        )
      : null;
  const roomHasRowsAboveEditor =
    roomComposer !== null &&
    (roomComposer.attachments.length > 0 ||
      roomBlockedReason !== null ||
      roomPostError !== null);
  const roomSendTone =
    roomMode && roomComposer?.recipient === 'everyone' ? 'neutral' : 'accent';
  const runningTurnSendChoice = useRunningTurnSendChoice();
  const noteSteeredSend = useFirstSteerNoteArming();
  const runningTurnSendMode = useChatTabRenderState(
    composerChatTarget,
    (entry) =>
      composerChatTarget === null || onSendMessage || isTerminalMode
        ? 'queue'
        : decideDesktopRunningTurnSend(
            composerChatTarget.projectId,
            entry,
            runningTurnSendChoice,
          ).mode,
  );
  const runningTurnOtherWay = useChatTabRenderState(
    composerChatTarget,
    (entry) =>
      composerChatTarget === null || onSendMessage || isTerminalMode
        ? null
        : desktopRunningTurnSendWays(
            composerChatTarget.projectId,
            entry,
            runningTurnSendChoice,
          ).otherWay,
  );
  const terminalCommand = terminalMode.command;
  const composerCommands = useMemo(
    () =>
      buildComposerCommands(typeaheadCommands, {
        home: false,
        fast: supportsFastMode,
      }),
    [typeaheadCommands, supportsFastMode],
  );
  const slashTypeaheadEnabled = composerCommands.length > 0 || isRefreshing;

  const composerMenu = useComposerMenu(editor, {
    enabled: !isTerminalMode && !readOnly && pickersEnabled,
    at: !roomMode,
    dollar: isCodex,
    scopeKey: `${slashCommandTarget?.projectId}/${slashCommandTarget?.worktreeId}/${tab?.id}`,
    onChange: () => setValue(structuredClone(editor.children)),
  });

  const fileTypeaheadEnabled =
    Boolean(selectedWorktree) &&
    !disableFileTypeahead &&
    scopeCapabilities.chatFileMentions === true;
  const fileListKey =
    fileTypeaheadEnabled && selectedWorktree
      ? getWorktreeCacheKey(
          selectedWorktree.projectId,
          selectedWorktree.worktreeId,
        )
      : null;
  const draftHasFileReferences = useMemo(
    () =>
      composerValueHasFileReferences(value) || extraFileReferences.length > 0,
    [extraFileReferences.length, value],
  );
  const { fileIndexLoading, fileRepos, resolveSubmissionFileRepos } =
    useComposerFileIndex({
      fileListKey,
      projectId: selectedWorktree?.projectId,
      worktreeId: selectedWorktree?.worktreeId,
      menuOpen: composerMenu.open,
      draftHasFileReferences,
    });

  const replaceTerminalDraft = useCallback(
    (text: string): void => {
      messageHistoryNavigationRef.current = null;
      restoreEditorContent(editor, buildEditorValueFromMessage(text, []));
      setValue(structuredClone(editor.children));
      focusEditor(editor);
    },
    [editor],
  );
  const scriptTypeahead = useScriptTypeahead({
    available: terminalModeEnabled,
    terminalMode: isTerminalMode,
    projectId: slashCommandTarget?.projectId,
    worktreeId: slashCommandTarget?.worktreeId,
    selectedRepoId,
    multiRepo: fileRepos.length > 1,
    draftText: serializedDraft.text,
    caretOnFirstLine: caretOnFirstLine(editor.selection),
    replaceDraft: replaceTerminalDraft,
  });
  const mentionProjectId =
    targetOverride?.projectId ?? selectedWorktree?.projectId ?? null;
  const mentionWorktreeId =
    targetOverride?.worktreeId ?? selectedWorktree?.worktreeId ?? null;
  useEffect(() => {
    if (!fileTypeaheadEnabled || !mentionProjectId || !mentionWorktreeId) {
      return;
    }
    const store = useWorkspaceItemsStore.getState();
    void store.loadNotes(mentionProjectId);
    void store.loadPrompts(mentionProjectId);
    if (filesGuestGate.status === 'signed-in')
      void store.loadAttachments(
        mentionProjectId,
        mentionWorktreeId,
        filesGuestGate.captureAccess(),
      );
  }, [
    fileTypeaheadEnabled,
    mentionProjectId,
    mentionWorktreeId,
    filesGuestGate,
  ]);
  const workspaceItemSources = useWorkspaceItemsStore(
    useShallow((s): WorkspaceItemMentionSources => {
      const attachmentsKey =
        mentionProjectId && mentionWorktreeId
          ? `${mentionProjectId}/${mentionWorktreeId}`
          : null;
      return {
        notes: mentionProjectId
          ? (s.notes[mentionProjectId] ?? EMPTY_NOTE_ITEMS)
          : EMPTY_NOTE_ITEMS,
        prompts: mentionProjectId
          ? (s.prompts[mentionProjectId] ?? EMPTY_PROMPT_ITEMS)
          : EMPTY_PROMPT_ITEMS,
        attachments:
          filesGuestGate.status === 'signed-in' && attachmentsKey
            ? (s.attachments[attachmentsKey] ?? EMPTY_ATTACHMENT_ITEMS)
            : EMPTY_ATTACHMENT_ITEMS,
      };
    }),
  );
  const workspaceItemSearch = useCallback(
    (query: string) => searchWorkspaceItemMentions(query, workspaceItemSources),
    [workspaceItemSources],
  );
  const composerMenuOpen = composerMenu.open;
  const reloadInvocableInventory = invocableInventory.reload;
  useEffect(() => {
    if (composerMenuOpen) void reloadInvocableInventory();
  }, [composerMenuOpen, reloadInvocableInventory]);
  const searchComposerFiles = useCallback(
    (query: string) =>
      fileTypeaheadEnabled
        ? [
            ...searchFileMentions(query, fileRepos, 50),
            ...workspaceItemSearch(query),
          ]
        : [],
    [fileTypeaheadEnabled, fileRepos, workspaceItemSearch],
  );
  const hostPlaceholder = useContext(ComposerPlaceholderContext);
  const chatPlaceholder = useMemo(
    () => defaultChatPlaceholder(slashTypeaheadEnabled, fileTypeaheadEnabled),
    [fileTypeaheadEnabled, slashTypeaheadEnabled],
  );

  const sessionChatTarget = useMemo<{
    projectId: string;
    worktreeId: string;
    chatId: string;
  } | null>(() => {
    if (editingState) return null;
    if (onSendMessage && !nativeSessionComposer) return null;
    if (targetOverride && !nativeSessionComposer) return null;
    const target = targetOverride
      ? targetOverride
      : tabId && selectedWorktree
        ? {
            projectId: selectedWorktree.projectId,
            worktreeId: selectedWorktree.worktreeId,
            chatId: tabId,
          }
        : null;
    if (!target) return null;
    const key = `${target.projectId}/${target.worktreeId}`;
    const wc = useChatStore.getState().worktreeChats[key];
    if (!wc?.tabs.some((candidate) => candidate.id === target.chatId)) {
      return null;
    }
    return target;
  }, [
    editingState,
    onSendMessage,
    targetOverride,
    nativeSessionComposer,
    tabId,
    selectedWorktree,
    useChatStore,
  ]);

  const claudeModsComposerContext = useMemo(
    () =>
      sessionChatTarget
        ? {
            ...sessionChatTarget,
            ...(selectedRepoId !== undefined ? { repoId: selectedRepoId } : {}),
          }
        : null,
    [sessionChatTarget, selectedRepoId],
  );

  const worktreeChatTarget = useMemo(() => {
    if (!sessionChatTarget) return null;
    if (
      sessionChatTarget.projectId === APP_ADVISOR_PROJECT_ID &&
      sessionChatTarget.worktreeId === APP_ADVISOR_WORKTREE_ID
    ) {
      return null;
    }
    return isCoworkChatTarget(sessionChatTarget.projectId)
      ? null
      : sessionChatTarget;
  }, [sessionChatTarget]);
  const modSurfaceChat =
    sessionChatTarget !== null &&
    !isWebCoreScope(sessionChatTarget.projectId) &&
    !isPairedComputerId(sessionChatTarget.projectId)
      ? sessionChatTarget
      : null;
  useClaudeModSurfaceToasts(modSurfaceChat, (toast) =>
    addToast(toast.text, 'info', undefined, {
      title: toast.plugin,
      blockMessageFromReplay: true,
      ...(sessionChatTarget ?? {}),
    }),
  );
  const claudeModComposer = useMemo<ClaudeModComposerAnswerer>(
    () => ({
      read: (): { text: string; cursor: number } => readEditorDraft(editor),
      fill: (fill): (() => boolean) | null => {
        const root = composerRootRef.current;
        if (
          root === null ||
          !isComposerVisible() ||
          (messageHistoryNavigationRef.current?.tabId ===
            prevTabIdRef.current &&
            draftHasContent(messageHistoryNavigationRef.current.draft)) ||
          root.ownerDocument.querySelector(
            '[role="dialog"][aria-modal="true"]',
          ) !== null
        ) {
          return null;
        }
        const takeBack = placeClaudeModFill(
          {
            editor,
            recall: {
              read: () => messageHistoryNavigationRef.current,
              write: (state) => {
                messageHistoryNavigationRef.current = state;
              },
              currentTabId: () => prevTabIdRef.current,
              markOwnChange: markHistoryNavigationProgrammaticChange,
            },
            isMounted: () => composerMountedRef.current,
            saveTabDraft: (tabId, draft) =>
              saveDraftForExistingTab(useChatStore.getState(), tabId, draft),
            draftForSave: getDraftForSave,
          },
          fill,
        );
        setValue(structuredClone(editor.children));
        return (): boolean => {
          if (!takeBack()) return false;
          setValue(structuredClone(editor.children));
          return true;
        };
      },
      selection: (): string | null =>
        readChatSelection(composerRootRef.current),
    }),
    [
      editor,
      getDraftForSave,
      isComposerVisible,
      markHistoryNavigationProgrammaticChange,
      useChatStore,
    ],
  );
  const claudeModsOn = useFeatureFlagsStore(
    (s) =>
      s.isEnabled(CLIENT_FEATURE_FLAGS.canopyDesktopClaudeModSurface.key) &&
      s.isEnabled(CLIENT_FEATURE_FLAGS.canopyDesktopClaudeModAdmission.key),
  );
  useClaudeModComposerAnswerer(
    claudeModsOn ? modSurfaceChat : null,
    claudeModComposer,
    composerRoot,
  );
  const modBandKinds = useClaudeModBandKinds(modSurfaceChat);

  const modelDefaults = useChatStore((s) => s.modelDefaults);
  const laneFactsVersion = useSyncExternalStore(
    subscribeRendererBillingLaneFacts,
    getRendererBillingLaneFactsVersion,
    getRendererBillingLaneFactsVersion,
  );
  const modelFactsVersion = useSyncExternalStore(
    subscribeRendererModelFacts,
    getRendererModelFactsVersion,
    getRendererModelFactsVersion,
  );
  const noDispatchableModel = useMemo<{
    missing: 'billing-lane' | 'policy-allowance' | 'both';
    lanesNeeded: readonly BillingLane[];
    policyRestricted: boolean;
    hasPolicyAllowedLane: boolean;
  } | null>(() => {
    const projectId = targetOverride?.projectId ?? selectedWorktree?.projectId;
    if (!projectId) return null;
    const resolution = resolveLaneForTarget(
      projectId,
      useChatStore.getState().modelDefaults,
    );
    return resolution?.outcome === 'no-dispatchable-model'
      ? {
          missing: resolution.missing,
          lanesNeeded: resolution.lanesNeeded,
          hasPolicyAllowedLane: resolution.hasPolicyAllowedLane,
          policyRestricted: getRendererModelPolicy().size > 0,
        }
      : null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    targetOverride,
    selectedWorktree,
    providerAvailability,
    modelDefaults,
    laneFactsVersion,
    modelFactsVersion,
  ]);
  const inheritedDefaultModel = useMemo((): ChatModel | undefined => {
    const projectId = targetOverride?.projectId ?? selectedWorktree?.projectId;
    return projectId
      ? resolveTabDefaults(projectId, modelDefaults).model
      : undefined;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    targetOverride,
    selectedWorktree,
    modelDefaults,
    laneFactsVersion,
    modelFactsVersion,
  ]);

  const bannerTarget = useMemo<ChatBannerTarget | null>(() => {
    if (editingState || (onSendMessage && !nativeSessionComposer)) return null;
    if (targetOverride) return targetOverride;
    if (!tabId || !selectedWorktree) return null;
    return {
      projectId: selectedWorktree.projectId,
      worktreeId: selectedWorktree.worktreeId,
      chatId: tabId,
    };
  }, [
    editingState,
    nativeSessionComposer,
    onSendMessage,
    targetOverride,
    tabId,
    selectedWorktree,
  ]);

  const approvalPending = useChatStore(
    (s): boolean =>
      !isEditingQueued &&
      bannerTarget !== null &&
      hasPendingApprovalForChat(
        s.pendingApprovals,
        bannerTarget.projectId,
        bannerTarget.worktreeId,
        bannerTarget.chatId,
      ),
  );
  const promptSuggestionsEnabled = usePromptSuggestionsEnabled();
  const promptSuggestionTarget = promptSuggestionsEnabled
    ? sessionChatTarget
    : null;
  const promptSuggestionEntry = usePromptSuggestionEntry(
    promptSuggestionTarget,
  );
  const latestUserMessageId = useChatStore((s): string | undefined => {
    if (!promptSuggestionTarget || !promptSuggestionEntry) return undefined;
    const messages = s.worktreeChats[
      `${promptSuggestionTarget.projectId}/${promptSuggestionTarget.worktreeId}`
    ]?.tabs.find(
      (candidate) => candidate.id === promptSuggestionTarget.chatId,
    )?.messages;
    if (!messages) return undefined;
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      if (messages[index].role === 'user') return messages[index].id;
    }
    return undefined;
  });
  const canApprovalTakeComposerFocus = useCallback((): boolean => {
    if (!isComposerVisible()) return false;
    const root = composerRootRef.current;
    const doc = getDocument(root);
    return canApprovalTakeFocus({
      activeElement: doc.activeElement,
      body: doc.body,
      composerRoot: root?.querySelector('[data-chat-textarea]') ?? null,
      composerDraftText: SlateNode.string(editor),
      composing: ReactEditor.isComposing(editor),
      modalOpen:
        doc.querySelector('[aria-modal="true"]') !== null ||
        doc.body.dataset.sidebarMenuOpen === 'true',
      typedRecently: typedRecently(doc),
    });
  }, [editor, isComposerVisible]);
  const focusComposerAfterApproval = useCallback((): void => {
    if (!isComposerVisible()) return;
    focusEditor(editor);
  }, [editor, isComposerVisible]);

  const catchingUpLag = useCatchingUpLag(bannerTarget);

  const billingRoutingActiveForChat = useAiCreditsRoutingActive(bannerTarget);
  const modelGatewayEnforced = useModelCatalogStore(
    (state) => state.modelGatewayEnforced,
  );
  const modelForBilling = model ?? fallbackModel;
  const billingProvider =
    getProviderForModel(modelForBilling) ?? effectiveProviderType ?? 'claude';
  const creditsModelRoutability = useMemo(
    () => resolveCreditsModelRoutability(modelForBilling),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [modelForBilling, modelFactsVersion],
  );
  const creditsTargetRoutable = useMemo(
    () =>
      resolveCreditsModelRoutability(DEFAULT_CREDITS_CODEX_MODEL) ===
      'routable',
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [modelFactsVersion],
  );
  const {
    inEffect: aiCreditsRoutingInEffect,
    accountChangedAt: billingAccountChangedAt,
  } = useEffectiveAiCreditsRouting(
    tab?.aiCreditsRouting,
    billingProvider === 'claude' || billingProvider === 'codex'
      ? billingProvider
      : undefined,
    bannerTarget,
    creditsModelRoutability,
  );
  const { routingMode: aiCreditsRoutingMode } = useAiCreditsUsage();
  const localProxyRoutes = useAccountProxyRoutes({
    providerType: billingProvider,
    model: modelForBilling,
  });
  const accountProxyRoutes =
    webCoreProjectId === undefined && pairedComputerProjectId === undefined
      ? localProxyRoutes
      : false;
  const claudeLoginChat =
    accountProxyRoutes === true && billingProvider === 'claude' && bannerTarget
      ? bannerTarget
      : undefined;
  const accountProxyReadAt = useAccountProxyStatus()?.refreshedAt;
  useProxyChatPin({
    chat: claudeLoginChat,
    harness: 'claude',
    model: modelForBilling,
    refreshedAt: accountProxyReadAt,
    turnActive: isStreaming,
  });
  const claudeLoginRead = useChatUsesClaudeLogin(claudeLoginChat);
  const usesClaudeLogin = claudeLoginChat ? claudeLoginRead : false;
  const billingResolution = useMemo<ChatBillingResolution>(
    () =>
      resolveChatBillingFramework({
        model: modelForBilling,
        provider: billingProvider,
        availability: providerAvailability[billingProvider],
        aiCreditsRoutingActive: aiCreditsRoutingInEffect,
        subscriptionBillingOverride: tab?.subscriptionBillingOverride ?? false,
        routingActiveForChat: billingRoutingActiveForChat,
        modelGatewayEnforced,
        aiCreditsRoutingMode,
        accountProxyRoutes,
        usesClaudeLogin,
      }),
    [
      modelForBilling,
      billingProvider,
      providerAvailability,
      aiCreditsRoutingInEffect,
      tab?.subscriptionBillingOverride,
      billingRoutingActiveForChat,
      modelGatewayEnforced,
      aiCreditsRoutingMode,
      accountProxyRoutes,
      usesClaudeLogin,
    ],
  );
  const shownSource = billingResolution.source;
  useLayoutEffect(
    () =>
      bannerTarget ? showBillingSource(bannerTarget, shownSource) : undefined,
    [bannerTarget, shownSource],
  );
  const aiCreditsRoutingScope = aiCreditsRoutingInEffect
    ? tab?.aiCreditsRouting?.scope
    : undefined;
  const aiCreditsRoutingRawResetsAt =
    aiCreditsRoutingScope === 'session'
      ? tab?.aiCreditsRouting?.resetsAt
      : undefined;
  const aiCreditsDuration = useMemo<AiCreditsDuration | undefined>(
    () =>
      resolveAiCreditsDuration({
        framework: billingResolution.framework,
        routingInEffect: aiCreditsRoutingInEffect,
        routingScope: aiCreditsRoutingScope,
        routingResetsAt:
          aiCreditsRoutingRawResetsAt !== undefined
            ? normalizeEpochMs(aiCreditsRoutingRawResetsAt)
            : undefined,
        aiCreditsRoutingMode,
      }),
    [
      billingResolution.framework,
      aiCreditsRoutingInEffect,
      aiCreditsRoutingScope,
      aiCreditsRoutingRawResetsAt,
      aiCreditsRoutingMode,
    ],
  );
  const creditNotice = creditNoticeVisibility({
    creditHeld: tab?.queuedCreditHeld === true,
    noBillingSource:
      billingResolution.lockKind === 'no-billing-source' ||
      tab?.aiCreditsNoBillingSource !== undefined,
    aiCreditsBannerVisible: billingResolution.aiCreditsBannerVisible,
  });
  const refusedSignedOut =
    sendRefusal !== undefined &&
    (billingProvider === 'claude' || billingProvider === 'codex') &&
    sendRefusal === helperNoBillingSourceMessage(billingProvider);
  const billingBannerSaysSignedOut =
    refusedSignedOut &&
    billingResolution.lockKind === 'no-billing-source' &&
    pairedComputerProjectId === undefined &&
    !isOrgGatewayRoute(modelForBilling) &&
    !unbillableModelSwitch;
  const signedOutRefusalSettled =
    !refusedSignedOut ||
    hasConfirmedPayer(
      billingResolution,
      providerAvailability[billingProvider],
      accountProxyRoutes,
    );
  const refusalOnBillingBanner = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    if (sendRefusal === undefined || composerRefusalTarget === null) {
      refusalOnBillingBanner.current = undefined;
      return;
    }
    const { projectId, worktreeId, chatId } = composerRefusalTarget;
    const chat = `${projectId}/${worktreeId}/${chatId}`;
    if (billingBannerSaysSignedOut) {
      refusalOnBillingBanner.current = chat;
    } else if (
      signedOutRefusalSettled &&
      refusalOnBillingBanner.current === chat
    ) {
      refusalOnBillingBanner.current = undefined;
      dismissSendRefusal(composerRefusalTarget);
    }
  }, [
    billingBannerSaysSignedOut,
    composerRefusalTarget,
    dismissSendRefusal,
    sendRefusal,
    signedOutRefusalSettled,
  ]);
  const billingModelProvider = getProviderForModel(modelForBilling);
  const canRetryDefault = useChatStore((s) =>
    canRetryChatAntigravityDefault(s, targetOverride),
  );
  const billingSendBlocked =
    !canRetryDefault &&
    webCoreProjectId === undefined &&
    (billingModelProvider === 'claude' || billingModelProvider === 'codex') &&
    !isOrgGatewayRoute(modelForBilling) &&
    !unbillableModelSwitch &&
    ((billingResolution.lockKind === 'no-billing-source' &&
      providerAvailability[billingProvider].creditsEligible !== true) ||
      noDispatchableModel !== null);
  const [billingRecoveryRequest, setBillingRecoveryRequest] = useState(0);
  const fundedBillingResolution = useMemo((): ChatBillingResolution => {
    const availability = providerAvailability[billingProvider];
    if (!availability || availability.creditsEligible) {
      return billingResolution;
    }
    return resolveChatBillingFramework({
      model: modelForBilling,
      provider: billingProvider,
      availability: { ...availability, creditsEligible: true },
      aiCreditsRoutingActive: aiCreditsRoutingInEffect,
      subscriptionBillingOverride: tab?.subscriptionBillingOverride ?? false,
      routingActiveForChat: billingRoutingActiveForChat,
      modelGatewayEnforced,
      aiCreditsRoutingMode,
    });
  }, [
    billingResolution,
    modelForBilling,
    billingProvider,
    providerAvailability,
    aiCreditsRoutingInEffect,
    tab?.subscriptionBillingOverride,
    billingRoutingActiveForChat,
    modelGatewayEnforced,
    aiCreditsRoutingMode,
  ]);
  const signedOutNoSourceWhenFunded =
    fundedBillingResolution.lockKind === 'no-billing-source';
  const aiCreditsCardExpectedWhenFunded = useMemo((): boolean => {
    if (!signedOutNoSourceWhenFunded) {
      return fundedBillingResolution.aiCreditsBannerVisible;
    }
    const availability = providerAvailability[billingProvider];
    return resolveChatBillingFramework({
      model: modelForBilling,
      provider: billingProvider,
      availability: availability
        ? { ...availability, creditsEligible: true }
        : undefined,
      aiCreditsRoutingActive: true,
      subscriptionBillingOverride: tab?.subscriptionBillingOverride ?? false,
      routingActiveForChat: billingRoutingActiveForChat,
      modelGatewayEnforced,
      aiCreditsRoutingMode,
    }).aiCreditsBannerVisible;
  }, [
    signedOutNoSourceWhenFunded,
    fundedBillingResolution.aiCreditsBannerVisible,
    modelForBilling,
    billingProvider,
    providerAvailability,
    tab?.subscriptionBillingOverride,
    billingRoutingActiveForChat,
    modelGatewayEnforced,
    aiCreditsRoutingMode,
  ]);
  const aiCreditsCardExpected = creditNoticeVisibility({
    creditHeld: tab?.queuedCreditHeld === true,
    noBillingSource: tab?.aiCreditsNoBillingSource !== undefined,
    aiCreditsBannerVisible: aiCreditsCardExpectedWhenFunded,
  }).aiCreditsBannerVisible;
  const billingControl = useMemo<
    | {
        value: 'subscription' | 'ai-credits';
        onChange: (framework: 'subscription' | 'ai-credits') => void;
        allowUnverifiedSubscription?: boolean;
        disabled?: boolean;
        lockedReason?: string;
        lockKind?: ChatBillingResolution['lockKind'];
        provider: AgentProviderType;
        duration?: AiCreditsDuration;
      }
    | undefined
  >(() => {
    if (!bannerTarget) return undefined;
    const { framework, toggleVisible, toggleDisabled, lockedReason, lockKind } =
      billingResolution;
    if (!toggleVisible) return undefined;
    if (!framework && lockKind !== 'no-billing-source') return undefined;
    const autoLaneLocked = autoSelected && hasStartedSession;
    return {
      value: shownPayer(billingResolution, billingProvider).framework,
      allowUnverifiedSubscription: tab?.subscriptionBillingOverride === true,
      disabled: toggleDisabled || autoLaneLocked,
      provider: billingProvider,
      ...(autoLaneLocked
        ? { lockedReason: 'Start a new chat to change billing.' }
        : lockedReason
          ? { lockedReason }
          : {}),
      ...(lockKind && !autoLaneLocked ? { lockKind } : {}),
      ...(aiCreditsDuration ? { duration: aiCreditsDuration } : {}),
      onChange: (nextFramework): void => {
        selectBillingFramework(nextFramework, bannerTarget);
      },
    };
  }, [
    aiCreditsDuration,
    autoSelected,
    bannerTarget,
    billingProvider,
    billingResolution,
    hasStartedSession,
    selectBillingFramework,
    tab?.subscriptionBillingOverride,
  ]);

  const canUseCreditsForThisChat =
    worktreeChatTarget === null &&
    billingControl !== undefined &&
    billingControl.disabled !== true;
  const routeCreditsContinuation = useChatStore(
    (s) => s.routeCreditsContinuation,
  );
  const handleUseCreditsForThisChat = useCallback(
    (owner?: number): void | Promise<boolean> => {
      if (!bannerTarget || creditsModelRoutability !== 'routable')
        return Promise.resolve(false);
      if (owner !== undefined)
        return routeCreditsContinuation(owner, bannerTarget, 'persistent').then(
          (at) => at !== undefined,
        );
      selectBillingFramework('ai-credits', bannerTarget);
    },
    [
      creditsModelRoutability,
      selectBillingFramework,
      bannerTarget,
      routeCreditsContinuation,
    ],
  );

  const selectSubscriptionBilling = useCallback(
    (target: ChatBannerTarget): void => {
      selectBillingFramework('subscription', target);
    },
    [selectBillingFramework],
  );
  const focusComposerAfterSwitch = useCallback((): void => {
    if (!isComposerVisible()) return;
    if (
      composerRootRef.current?.querySelector(
        '[data-chat-textarea][contenteditable="true"]',
      )
    ) {
      focusEditor(editor);
    } else {
      composerRootRef.current
        ?.querySelector<HTMLElement>(
          '[data-testid="chat-input-usage-limit-banner"], [data-testid="chat-input-subscription-availability-notice"]',
        )
        ?.focus();
    }
  }, [editor, isComposerVisible]);
  const {
    switchToSubscription,
    availabilityNoticeProvider: subscriptionAvailabilityNoticeProvider,
    dismissAvailabilityNotice: dismissSubscriptionAvailabilityNotice,
  } = useSubscriptionSwitch({
    target: pairedComputerProjectId !== undefined ? null : bannerTarget,
    provider:
      billingProvider === 'claude' || billingProvider === 'codex'
        ? billingProvider
        : undefined,
    framework: billingResolution.framework,
    turnActive: isStreaming,
    selectSubscription: selectSubscriptionBilling,
    focusComposer: focusComposerAfterSwitch,
  });
  const handleSwitchToSubscription =
    bannerTarget &&
    billingResolution.toggleVisible &&
    !billingResolution.toggleDisabled
      ? switchToSubscription
      : undefined;

  const onOrgGatewayRoute = isOrgGatewayRoute(model ?? fallbackModel);
  useRestoredUsageLimitNotice(
    bannerTarget,
    tab,
    onOrgGatewayRoute || pairedComputerProjectId !== undefined,
  );

  const usesCommittedChatState = useChatStore(
    (state) =>
      bannerTarget !== null &&
      isScopeRevisionedLive(
        state,
        bannerTarget.projectId,
        bannerTarget.worktreeId,
      ),
  );
  const { rememberLimitProvider } = useSessionCreditsRoutingResetLookup({
    routing:
      pairedComputerProjectId !== undefined ? undefined : tab?.aiCreditsRouting,
    inEffect: pairedComputerProjectId === undefined && aiCreditsRoutingInEffect,
    subscriptionUsable:
      pairedComputerProjectId === undefined &&
      handleSwitchToSubscription !== undefined,
    bannerProvider:
      pairedComputerProjectId !== undefined
        ? undefined
        : tab?.llmProviderUsageLimitBanner?.provider,
    billedProvider:
      billingProvider === 'claude' || billingProvider === 'codex'
        ? billingProvider
        : undefined,
    model: modelForBilling,
    target: pairedComputerProjectId !== undefined ? null : bannerTarget,
    live: pairedComputerProjectId === undefined && usesCommittedChatState,
  });
  const creditRefusal =
    pairedComputerProjectId !== undefined
      ? null
      : (tab?.aiCreditsNoBillingSource ??
        (usesCommittedChatState ? null : undefined));

  const workflowGateProjectId = (
    sessionChatTarget ??
    targetOverride ??
    selectedWorktree
  )?.projectId;
  const workflowGates = useMemo(
    () =>
      resolveComposerWorkflowGates({
        providerType: effectiveProviderType,
        interfaceMode: tab?.interfaceMode ?? 'canopy',
        projectId: workflowGateProjectId,
        capabilities: scopeCapabilities,
      }),
    [
      effectiveProviderType,
      scopeCapabilities,
      tab?.interfaceMode,
      workflowGateProjectId,
    ],
  );
  const supportsScheduledSends = workflowGates.scheduledSends;

  const worktreeSessionNames = useMemo(() => {
    if (!sessionChatTarget) return null;
    const project = projects.find((p) => p.id === sessionChatTarget.projectId);
    const worktree =
      project && project.type !== 'cowork'
        ? project.worktrees.find((w) => w.uuid === sessionChatTarget.worktreeId)
        : undefined;
    return {
      workspaceName: project ? getWorkspaceDisplayName(project) : undefined,
      worktreeName: worktree?.branchName,
      chatTitle: tab?.title,
    };
  }, [projects, sessionChatTarget, tab?.title]);

  const worktreeTipContext = useMemo<OnboardingTipContext>(() => {
    if (!worktreeChatTarget) return {};
    const project = projects.find(
      (candidate) => candidate.id === worktreeChatTarget.projectId,
    );
    const worktree =
      project && project.type !== 'cowork'
        ? project.worktrees.find(
            (candidate) => candidate.uuid === worktreeChatTarget.worktreeId,
          )
        : undefined;
    const worktreeName = worktree?.label ?? worktree?.branchName;
    return {
      ...(project ? { projectName: getWorkspaceDisplayName(project) } : {}),
      ...(worktreeName ? { worktreeName } : {}),
    };
  }, [projects, worktreeChatTarget]);

  const worktreeTipTranscript = useChatStore(
    (state): 'loading' | 'empty' | 'used' | undefined => {
      if (!worktreeChatTarget) return undefined;
      const chat = state.worktreeChats[
        `${worktreeChatTarget.projectId}/${worktreeChatTarget.worktreeId}`
      ]?.tabs.find((candidate) => candidate.id === worktreeChatTarget.chatId);
      const pendingMessages = chat?.pendingUserMessages;
      const messages = pendingMessages?.length
        ? chat?.messages.filter(
            (message) =>
              !pendingMessages.some((pending) => pending.id === message.id),
          )
        : chat?.messages;
      return onboardingTipTranscript(
        messages,
        chat !== undefined &&
          !chat.transcriptStale &&
          chat.transcriptLoaded !== false,
      );
    },
  );
  const noteOnboardingTurnSent = useOnboardingTipsStore(
    (state) => state.noteTurnSent,
  );

  const buildWorktreeSessionDisplayFields = useCallback(
    (): {
      workspaceName?: string;
      worktreeName?: string;
      chatTitle?: string;
    } => ({
      ...(worktreeSessionNames?.workspaceName
        ? { workspaceName: worktreeSessionNames.workspaceName }
        : {}),
      ...(worktreeSessionNames?.worktreeName
        ? { worktreeName: worktreeSessionNames.worktreeName }
        : {}),
      ...(worktreeSessionNames?.chatTitle
        ? { chatTitle: worktreeSessionNames.chatTitle }
        : {}),
    }),
    [worktreeSessionNames],
  );

  const storedUsageLimitBanner = useVisibleUsageLimitBanner(bannerTarget);
  const showUsageLimitForProvider =
    billingProvider !== 'antigravity' ||
    storedUsageLimitBanner?.provider === 'antigravity';
  const usageLimitBanner = showUsageLimitForProvider
    ? storedUsageLimitBanner
    : null;
  const gatewayFailure = useGatewayTurnFailure(bannerTarget);
  const currentGatewayTurnId = useChatStore((state) => {
    if (gatewayFailure === null || bannerTarget === null) return undefined;
    const gatewayTab = state.worktreeChats[
      `${bannerTarget.projectId}/${bannerTarget.worktreeId}`
    ]?.tabs.find((candidate) => candidate.id === bannerTarget.chatId);
    return latestGatewayTurnId(gatewayTab?.messages);
  });
  const currentGatewayFailure =
    gatewayFailure !== null &&
    gatewayFailure.gatewayOrganizationId === selectedGatewayOrganizationId &&
    gatewayFailure.turnUserMessageId === currentGatewayTurnId
      ? gatewayFailure
      : null;
  const gatewayFailureSupersedesLimit =
    currentGatewayFailure !== null &&
    usageLimitBanner?.provider === 'claude' &&
    usageLimitBanner.interruptedTurnId !==
      currentGatewayFailure.turnUserMessageId;
  const gatewayResumeResetAt =
    gatewayFailureSupersedesLimit && usageLimitBanner?.resetsAt !== undefined
      ? normalizeEpochMs(usageLimitBanner.resetsAt)
      : undefined;
  const [expiredGatewayResumeReset, setExpiredGatewayResumeReset] = useState<
    number | undefined
  >();
  useEffect(() => {
    if (gatewayResumeResetAt === undefined) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const checkReset = (): void => {
      const remaining = gatewayResumeResetAt - Date.now();
      if (remaining <= 0) {
        setExpiredGatewayResumeReset(gatewayResumeResetAt);
      } else {
        timer = setTimeout(checkReset, Math.min(remaining, 2_147_483_647));
      }
    };
    checkReset();
    return (): void => clearTimeout(timer);
  }, [gatewayResumeResetAt]);
  const interruptedTurnResumeUserMessageId =
    tab?.interruptedTurnResumeUserMessageId;
  const interruptedTurnResumeSessionKey =
    sessionChatTarget !== null &&
    interruptedTurnResumeUserMessageId !== undefined
      ? interruptedTurnResumeKey(
          sessionChatTarget,
          interruptedTurnResumeUserMessageId,
        )
      : null;
  const interruptedTurnResumeSession = useInterruptedTurnResumeStore((s) =>
    interruptedTurnResumeSessionKey === null
      ? undefined
      : s.sessions[interruptedTurnResumeSessionKey],
  );
  const showInterruptedTurnResume =
    !isEditingQueued &&
    shouldShowInterruptedTurnResume({
      capabilities: scopeCapabilities,
      target: sessionChatTarget,
      userMessageId: interruptedTurnResumeUserMessageId,
      session: interruptedTurnResumeSession,
      usageLimitBannerVisible: usageLimitBanner !== null,
    });
  const usageLimitNoticeOffer =
    usageLimitBanner !== null && sessionChatTarget !== null
      ? usageLimitNoticeResume({
          target: sessionChatTarget,
          terminalBacked: isTerminalBackedInterfaceMode(
            getEffectiveClaudeChatInterfaceMode(tab?.interfaceMode),
          ),
          scheduledSends: supportsScheduledSends,
          readOnly,
        })
      : null;
  const canScheduleUsageLimitResume = usageLimitNoticeOffer?.resume === true;
  const usageLimitNoticeOfferRef = useRef(usageLimitNoticeOffer);
  usageLimitNoticeOfferRef.current = usageLimitNoticeOffer;
  const usageLimitClickMountRef = useUsageLimitClickMount();

  const findResumeAutomation = useCallback(
    (activities: readonly ScheduledActivity[]): ScheduledActivity | undefined =>
      sessionChatTarget === null
        ? undefined
        : findPendingUsageLimitResume(
            activities,
            {
              workspaceId: sessionChatTarget.projectId,
              worktreeId: sessionChatTarget.worktreeId,
              chatId: sessionChatTarget.chatId,
            },
            Date.now(),
          ),
    [sessionChatTarget],
  );

  const existingResumeAutomation = useMemo(
    () => findResumeAutomation(automationsActivities),
    [automationsActivities, findResumeAutomation],
  );

  const [scheduleResumeInFlight, setScheduleResumeInFlight] = useState(false);
  const [scheduleResumeError, setScheduleResumeError] = useState<string | null>(
    null,
  );
  const [scheduleResumeStatus, setScheduleResumeStatus] = useState<
    string | null
  >(null);
  const scheduleResumeInFlightRef = useRef(false);
  const usageLimitResumeIdentity =
    sessionChatTarget !== null && usageLimitBanner !== null
      ? `${sessionChatTarget.projectId}/${sessionChatTarget.worktreeId}/${sessionChatTarget.chatId}#${usageLimitBanner.provider}`
      : null;
  const usageLimitResumeIdentityRef = useRef(usageLimitResumeIdentity);
  usageLimitResumeIdentityRef.current = usageLimitResumeIdentity;
  const usageLimitNoticeKey =
    usageLimitResumeIdentity !== null && usageLimitBanner !== null
      ? `${usageLimitResumeIdentity}#${usageLimitBanner.dismissKey}#${
          usageLimitBanner.interruptedTurnId ?? ''
        }`
      : null;
  const usageLimitBannerRef = useRef(usageLimitBanner);
  usageLimitBannerRef.current = usageLimitBanner;
  const [usageLimitResumeInterruption, setUsageLimitResumeInterruption] =
    useState<UsageLimitResumeInterruption | undefined>(undefined);
  const usageLimitResumeInterruptionRef = useRef(usageLimitResumeInterruption);
  usageLimitResumeInterruptionRef.current = usageLimitResumeInterruption;
  const [
    usageLimitResumeInterruptionReading,
    setUsageLimitResumeInterruptionReading,
  ] = useState(false);
  const usageLimitResumeInterruptionReadingRef = useRef(
    usageLimitResumeInterruptionReading,
  );
  usageLimitResumeInterruptionReadingRef.current =
    usageLimitResumeInterruptionReading;
  const usageLimitShownReadRef = useRef<{
    chatKey: string;
    provider: string;
    notice: UsageLimitNoticeIdentity | undefined;
  } | null>(null);
  const usageLimitTurnIdle = composerTurn.activity === 'idle';
  const usageLimitTurnIdleRef = useRef(usageLimitTurnIdle);
  usageLimitTurnIdleRef.current = usageLimitTurnIdle;
  useEffect(() => {
    const provider = usageLimitBanner?.provider;
    if (
      sessionChatTarget !== null &&
      provider !== undefined &&
      keepsShownUsageLimitInterruption({
        queuesBehindTurn: usageLimitResumeQueuesBehindTurn(
          sessionChatTarget,
          usageLimitNoticeOfferRef.current,
        ),
        turnIdle: usageLimitTurnIdle,
        chatKey: chatBannerKey(sessionChatTarget),
        provider,
        notice:
          bannerTarget === null
            ? undefined
            : useAiCreditsBannerStore.getState().usageLimitByChat[
                chatBannerKey(bannerTarget)
              ],
        lastRead: usageLimitShownReadRef.current,
      })
    ) {
      return;
    }
    usageLimitShownReadRef.current = null;
    setScheduleResumeError(null);
    setScheduleResumeStatus(null);
    setUsageLimitResumeInterruption(undefined);
    setUsageLimitResumeInterruptionReading(false);
    if (
      !canScheduleUsageLimitResume ||
      sessionChatTarget === null ||
      (provider !== 'claude' && provider !== 'codex')
    ) {
      return;
    }
    let cancelled = false;
    const readForNotice =
      bannerTarget === null
        ? undefined
        : useAiCreditsBannerStore.getState().usageLimitByChat[
            chatBannerKey(bannerTarget)
          ];
    usageLimitResumeInterruptionReadingRef.current = true;
    setUsageLimitResumeInterruptionReading(true);
    void readUsageLimitResumeRecord(provider, sessionChatTarget)
      .then((record) => {
        if (cancelled) return;
        setUsageLimitResumeInterruptionReading(false);
        setUsageLimitResumeInterruption(record?.interruption);
        usageLimitShownReadRef.current = {
          chatKey: chatBannerKey(sessionChatTarget),
          provider,
          notice: readForNotice,
        };
        const resetsAt =
          record?.resetsAt === undefined
            ? undefined
            : normalizeEpochMs(record.resetsAt);
        const shownNotice =
          bannerTarget === null
            ? undefined
            : useAiCreditsBannerStore.getState().usageLimitByChat[
                chatBannerKey(bannerTarget)
              ];
        if (
          bannerTarget !== null &&
          resetsAt !== undefined &&
          resetsAt > Date.now() &&
          shownNotice !== undefined &&
          typeof shownNotice.resetsAt !== 'number' &&
          isSameUsageLimitNotice(shownNotice, readForNotice)
        ) {
          setUsageLimitBanner(bannerTarget, {
            provider,
            resetsAt,
            ...(shownNotice.interruptedTurnId !== undefined
              ? { interruptedTurnId: shownNotice.interruptedTurnId }
              : {}),
            ...(shownNotice.detectedAt !== undefined
              ? { detectedAt: shownNotice.detectedAt }
              : {}),
          });
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) setUsageLimitResumeInterruptionReading(false);
        reportClientAppError(error);
      });
    return (): void => {
      cancelled = true;
    };
  }, [
    bannerTarget,
    canScheduleUsageLimitResume,
    sessionChatTarget,
    setUsageLimitBanner,
    usageLimitBanner?.provider,
    usageLimitNoticeKey,
    usageLimitTurnIdle,
  ]);
  const stoppedUsageLimitCheck = useMemo(
    () =>
      sessionChatTarget === null || usageLimitResumeInterruption === undefined
        ? null
        : findStoppedUsageLimitCheck(
            automationsActivities,
            {
              workspaceId: sessionChatTarget.projectId,
              worktreeId: sessionChatTarget.worktreeId,
              chatId: sessionChatTarget.chatId,
            },
            usageLimitResumeInterruption,
          ),
    [automationsActivities, sessionChatTarget, usageLimitResumeInterruption],
  );
  const [scheduleModalOpen, setScheduleModalOpen] = useState(false);
  const [scheduleSendError, setScheduleSendError] = useState<string | null>(
    null,
  );
  const [editingScheduledSendDraft, setEditingScheduledSendDraft] = useState<{
    runAt: string;
  } | null>(() => editingState?.scheduledSendDraft ?? null);

  const enableSessionCreditsRouting = useCallback(
    (target: CreditsModelSwitchTarget): boolean => {
      const resetsAt =
        typeof usageLimitBanner?.resetsAt === 'number'
          ? normalizeEpochMs(usageLimitBanner.resetsAt)
          : undefined;
      const activatedAt = enableAiCreditsRouting(
        {
          scope: 'session',
          ...(typeof resetsAt === 'number' ? { resetsAt } : {}),
        },
        target,
      );
      if (activatedAt === undefined) return false;
      if (typeof resetsAt !== 'number') {
        rememberLimitProvider(
          target.chatId,
          activatedAt,
          usageLimitBanner?.provider,
        );
      }
      return true;
    },
    [
      enableAiCreditsRouting,
      rememberLimitProvider,
      usageLimitBanner?.provider,
      usageLimitBanner?.resetsAt,
    ],
  );
  const chooseCreditsForThisChat = useCallback((): boolean => {
    if (worktreeChatTarget) {
      return enableSessionCreditsRouting(worktreeChatTarget);
    }
    if (!bannerTarget) return false;
    selectBillingFramework('ai-credits', bannerTarget);
    return true;
  }, [
    bannerTarget,
    enableSessionCreditsRouting,
    selectBillingFramework,
    worktreeChatTarget,
  ]);
  const handleSignedOutCreditsArrived = useCallback((): boolean => {
    if (aiCreditsRoutingInEffect) return true;
    if (creditsModelRoutability !== 'routable') return false;
    return chooseCreditsForThisChat();
  }, [
    aiCreditsRoutingInEffect,
    chooseCreditsForThisChat,
    creditsModelRoutability,
  ]);
  const handleUseAiCreditsJustThisTime = useCallback(
    (owner?: number): void | Promise<boolean> => {
      if (!worktreeChatTarget || creditsModelRoutability !== 'routable')
        return Promise.resolve(false);
      if (owner !== undefined) {
        const reset = usageLimitBanner?.resetsAt;
        const resetsAt =
          typeof reset === 'number' ? normalizeEpochMs(reset) : undefined;
        return routeCreditsContinuation(
          owner,
          worktreeChatTarget,
          'session',
          resetsAt,
        ).then((at) => {
          if (at === undefined || !ownsLocalSend(owner)) return false;
          if (resetsAt === undefined)
            rememberLimitProvider(
              worktreeChatTarget.chatId,
              at,
              usageLimitBanner?.provider,
            );
          return true;
        });
      }
      enableSessionCreditsRouting(worktreeChatTarget);
    },
    [
      rememberLimitProvider,
      routeCreditsContinuation,
      usageLimitBanner?.resetsAt,
      usageLimitBanner?.provider,
      creditsModelRoutability,
      enableSessionCreditsRouting,
      worktreeChatTarget,
    ],
  );

  const pendingCardFocusRef = useRef(false);
  const handleContinueOnCreditsModel =
    useCallback(async (): Promise<CreditsModelSwitchResult> => {
      if (!worktreeChatTarget || !creditsTargetRoutable) return 'switch-failed';
      pendingCardFocusRef.current = true;
      const result = await continueOnCreditsModel({
        target: worktreeChatTarget,
        creditsModel: DEFAULT_CREDITS_CODEX_MODEL,
        setModelAndWait: (nextModel, target) =>
          setModelAndWait(nextModel, target),
        enableSessionCreditsRouting,
      });
      if (result !== 'switched') pendingCardFocusRef.current = false;
      return result;
    }, [
      creditsTargetRoutable,
      enableSessionCreditsRouting,
      setModelAndWait,
      worktreeChatTarget,
    ]);
  const aiCreditsCardVisible = creditNotice.aiCreditsBannerVisible;
  useEffect(() => {
    if (!aiCreditsCardVisible || !pendingCardFocusRef.current) return;
    pendingCardFocusRef.current = false;
    composerRootRef.current
      ?.querySelector<HTMLElement>(
        '[data-testid="chat-input-ai-credits-active"]',
      )
      ?.focus();
  }, [aiCreditsCardVisible]);
  const worktreeChatTargetKey = worktreeChatTarget
    ? `${worktreeChatTarget.projectId}/${worktreeChatTarget.worktreeId}/${worktreeChatTarget.chatId}`
    : null;
  const usageLimitShown = usageLimitBanner !== null;
  useEffect(() => {
    if (!usageLimitShown) pendingCardFocusRef.current = false;
  }, [usageLimitShown]);
  useEffect(() => {
    pendingCardFocusRef.current = false;
  }, [worktreeChatTargetKey]);

  const emptyCompletionTurnId = tab?.emptyCompletionTurnUserMessageId;
  const stoppedTurnResumeUserMessageId = tab?.stoppedTurnResumeUserMessageId;
  const [turnLimitResumeBusy, setTurnLimitResumeBusy] = useState(false);
  const turnLimitResumeInFlight = useRef(false);
  const [turnLimitResumeError, setTurnLimitResumeError] = useState<
    string | null
  >(null);
  const [turnLimitDismissed, setTurnLimitDismissed] = useState(false);
  useEffect((): void => {
    setTurnLimitResumeError(null);
    setTurnLimitDismissed(false);
  }, [tab?.id, tab?.error]);
  const resumeTurnLimit = useCallback(async (): Promise<void> => {
    if (!sessionChatTarget || turnLimitResumeInFlight.current) return;
    turnLimitResumeInFlight.current = true;
    setTurnLimitResumeBusy(true);
    setTurnLimitResumeError(null);
    try {
      const rejected = (): void => {
        setTurnLimitResumeError("Couldn't resume this chat.");
      };
      const pairedFence = mintFenceTokenFor(sessionChatTarget.projectId);
      await sendMessage('Continue', undefined, sessionChatTarget, 'typed', {
        ...(pairedFence ? { pairedFence } : {}),
        composerAttachmentsReserved: true,
        onDispatchRejected: rejected,
        onPreDispatchRejected: rejected,
      });
    } catch {
      setTurnLimitResumeError("Couldn't resume this chat.");
    } finally {
      turnLimitResumeInFlight.current = false;
      setTurnLimitResumeBusy(false);
    }
  }, [sendMessage, sessionChatTarget]);

  const {
    resume: resumeInterruptedTurnOnAiCredits,
    busy: continueOnAiCreditsBusy,
    error: continueOnAiCreditsError,
    pending: interruptedTurnPending,
  } = useResumeInterruptedTurnOnAiCredits(sessionChatTarget);
  const handleContinueOnAiCredits = useCallback(
    (owner?: number): void => {
      void resumeInterruptedTurnOnAiCredits(owner);
    },
    [resumeInterruptedTurnOnAiCredits],
  );

  const providerChoiceModelDefaults = useChatStore((s) => s.modelDefaults);
  const providerChoiceProjectId = (targetOverride ?? selectedWorktree)
    ?.projectId;
  const usageLimitProvider = usageLimitBanner?.provider;
  const usageLimitResetsAt = usageLimitBanner?.resetsAt;
  const hasBannerTarget = bannerTarget !== null;
  const antigravityRecoveryAvailable =
    allowCursor &&
    !nonLocalProject &&
    !isAppAdvisorComposer &&
    providerAvailability.antigravity.nativeAuth;
  const recoveryWorkOwner = creditsAvailability.workOwner;
  const orgProjectsEnabled = useCanopyOrgProjectsEnabled();
  const antigravityRecoveryModel = useMemo((): ChatModel | undefined => {
    if (!hasBannerTarget || !antigravityRecoveryAvailable) return undefined;
    const models = nativeSendableModels('antigravity', {
      owner: recoveryWorkOwner,
      useAccountPolicy: !orgProjectsEnabled,
    });
    const configured = providerChoiceProjectId
      ? resolveProviderDefaults(
          providerChoiceProjectId,
          providerChoiceModelDefaults,
          'antigravity',
        ).model
      : undefined;
    return (
      models.find((id) => id === configured) ??
      models.find((id) => id === 'antigravity:gemini-4-neon') ??
      models[0]
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    antigravityRecoveryAvailable,
    hasBannerTarget,
    modelFactsVersion,
    orgProjectsEnabled,
    providerChoiceModelDefaults,
    providerChoiceProjectId,
    recoveryWorkOwner,
  ]);
  const usageLimitByChat = useAiCreditsBannerStore((s) => s.usageLimitByChat);
  const providerChoiceGateway = useDesktopAiGatewayEntry();
  const providerChoiceGatewaySwitch = useMemo(
    () => personalGatewaySwitch(),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [modelFactsVersion, laneFactsVersion],
  );
  const providerChoiceEquivalents = useMemo((): {
    readonly gateway?: ChatModel;
    readonly native: Partial<Record<'claude' | 'codex', ChatModel>>;
  } => {
    if (!hasBannerTarget || !modelForBilling || isAgentModel(modelForBilling)) {
      return { native: {} };
    }
    const toCandidate = (id: ChatModel): { readonly id: ChatModel } => ({ id });
    const gateway = findEquivalentModel(
      modelForBilling,
      personalGatewaySendableModels().map(toCandidate),
    )?.id;
    const onGatewayRoute =
      isGatewayOnlyModel(modelForBilling) ||
      resolveGatewayModelEntry(modelForBilling)?.origin === 'org-gateway';
    const native: Partial<Record<'claude' | 'codex', ChatModel>> = {};
    if (onGatewayRoute) {
      for (const provider of ['claude', 'codex'] as const) {
        const match = findEquivalentModel(
          modelForBilling,
          nativeSendableModels(provider).map(toCandidate),
        )?.id;
        if (match !== undefined) native[provider] = match;
      }
    }
    return { ...(gateway !== undefined ? { gateway } : {}), native };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasBannerTarget, modelForBilling, modelFactsVersion, laneFactsVersion]);
  const providerChoiceContext = useMemo<
    DesktopProviderChoiceContext | undefined
  >(() => {
    if (!bannerTarget) return undefined;
    const toChoiceModel = (id: ChatModel): DesktopChoiceModel => ({
      id,
      label: getModelDisplayName(id),
    });
    const current: ProviderSourceId | null = shownPayer(
      { framework: billingResolution.framework },
      billingProvider,
    ).current;
    const providerSwitchBlockedReason = (
      provider: AgentProviderType,
    ): string | undefined => {
      if (lockedProvider === undefined || provider === lockedProvider) {
        return undefined;
      }
      if (canSwitchProviderInPlace(lockedProvider, provider)) {
        return continueEligibility?.ok === true
          ? undefined
          : (continueEligibility?.reason ??
              describeLockedProviderReason(lockedProvider, provider));
      }
      return describeLockedProviderReason(lockedProvider, provider);
    };
    const creditsSwitchOffered =
      creditsTargetRoutable &&
      !isAgentModel(modelForBilling) &&
      (worktreeChatTarget !== null
        ? billingProvider === 'codex'
        : providerSwitchBlockedReason(
            getProviderForModel(DEFAULT_CREDITS_CODEX_MODEL) ?? 'codex',
          ) === undefined);
    const creditsUseBlockedReason =
      worktreeChatTarget === null &&
      billingControl?.disabled === true &&
      billingResolution.lockKind !== 'no-billing-source'
        ? (billingControl.lockedReason ?? 'Start a new chat to change billing.')
        : undefined;
    const gatewayEntry = resolveGatewayModelEntry(modelForBilling);
    const chatOnGateway =
      providerChoiceGateway !== null &&
      gatewayEntry?.origin === 'org-gateway' &&
      gatewayEntry.organizationId === providerChoiceGateway.organizationId;
    const providerChoiceGatewayModel = providerChoiceGatewaySwitch.model;
    const gatewaySwitchProvider =
      providerChoiceGatewayModel !== undefined
        ? getProviderForModel(providerChoiceGatewayModel)
        : undefined;
    const gatewayEquivalentCandidate = chatOnGateway
      ? undefined
      : providerChoiceEquivalents.gateway;
    const gatewayEquivalentProvider =
      gatewayEquivalentCandidate !== undefined
        ? getProviderForModel(gatewayEquivalentCandidate)
        : undefined;
    const gatewayEquivalent =
      gatewayEquivalentCandidate !== undefined &&
      (gatewayEquivalentProvider === undefined ||
        providerSwitchBlockedReason(gatewayEquivalentProvider) === undefined)
        ? gatewayEquivalentCandidate
        : undefined;
    const gatewayBlockedReason =
      gatewayEquivalent !== undefined
        ? undefined
        : gatewaySwitchProvider !== undefined
          ? providerSwitchBlockedReason(gatewaySwitchProvider)
          : providerChoiceGatewaySwitch.unavailableReason;
    const gatewaySources =
      providerChoiceGateway === null
        ? []
        : [
            buildDesktopGatewaySource({
              configured: providerChoiceGateway.summary !== null,
              keyHeld: providerChoiceGatewaySwitch.keyHeld,
              ...(providerChoiceGatewayModel !== undefined
                ? { switchModel: toChoiceModel(providerChoiceGatewayModel) }
                : {}),
              chatOnGateway,
              ...(gatewayEquivalent !== undefined
                ? { equivalentModel: toChoiceModel(gatewayEquivalent) }
                : {}),
              ...(gatewayBlockedReason !== undefined
                ? { blockedReason: gatewayBlockedReason }
                : {}),
            }),
          ];
    return {
      chatKey: chatBannerKey(bannerTarget),
      current: chatOnGateway ? 'gateway' : current,
      ...(modelForBilling
        ? { currentModel: toChoiceModel(modelForBilling) }
        : {}),
      ...(providerChoiceGateway?.summary
        ? { gatewayName: providerChoiceGateway.summary.name }
        : {}),
      accountSources: [
        ...buildDesktopAccountSources({
          modelProvider: billingProvider,
          modelRunsNatively: !isGatewayOnlyModel(modelForBilling),
          availability: providerAvailability,
          ...(antigravityRecoveryModel !== undefined
            ? { antigravityModel: toChoiceModel(antigravityRecoveryModel) }
            : {}),
          blockedReasonFor: providerSwitchBlockedReason,
          equivalentModelFor: (provider) => {
            const equivalent = providerChoiceEquivalents.native[provider];
            return equivalent !== undefined
              ? toChoiceModel(equivalent)
              : undefined;
          },
          limited: accountUsageLimits(
            Object.values(usageLimitByChat),
            usageLimitProvider !== undefined
              ? { provider: usageLimitProvider, resetsAt: usageLimitResetsAt }
              : null,
            Date.now(),
          ),
          defaultModelFor: (provider) => {
            if (!providerChoiceProjectId) return undefined;
            const { model: providerDefault } = resolveProviderDefaults(
              providerChoiceProjectId,
              providerChoiceModelDefaults,
              provider,
            );
            return providerDefault !== undefined
              ? toChoiceModel(providerDefault)
              : undefined;
          },
        }),
        ...gatewaySources,
      ],
      credits: {
        runsTargetModel: creditsModelRoutability === 'routable',
        ...(creditsSwitchOffered
          ? { defaultModel: toChoiceModel(DEFAULT_CREDITS_CODEX_MODEL) }
          : {}),
        ...(creditsUseBlockedReason !== undefined
          ? { useBlockedReason: creditsUseBlockedReason }
          : {}),
      },
      formatResetsAt: (resetsAt): string =>
        formatUsageLimitTimeLabel(resetsAt) ?? '',
      onUse: async (row): Promise<boolean> => {
        if (row.source === 'credits') {
          if (row.outcome.kind === 'switch-model') {
            if (worktreeChatTarget) {
              return (await handleContinueOnCreditsModel()) === 'switched';
            }
            return handleRecoveryCommit(row.outcome.target.id, 'ai-credits');
          }
          if (!chooseCreditsForThisChat()) return false;
          if (sessionChatTarget !== null && interruptedTurnPending) {
            handleContinueOnAiCredits();
          }
          return true;
        }
        if (row.source === 'gateway') {
          if (row.outcome.kind === 'switch-model') {
            return handleRecoveryCommit(row.outcome.target.id);
          }
          if (row.outcome.kind === 'same-model') {
            return row.outcome.route !== undefined
              ? handleRecoveryCommit(row.outcome.route.id)
              : true;
          }
          return false;
        }
        if (row.outcome.kind === 'switch-model') {
          return handleRecoveryCommit(
            row.outcome.target.id,
            row.source === 'antigravity' ? undefined : 'subscription',
          );
        }
        if (
          row.outcome.kind === 'same-model' &&
          row.outcome.route !== undefined
        ) {
          return handleRecoveryCommit(row.outcome.route.id, 'subscription');
        }
        if (row.outcome.kind === 'same-model') {
          selectBillingFramework('subscription', bannerTarget);
          return true;
        }
        return false;
      },
    };
  }, [
    antigravityRecoveryModel,
    bannerTarget,
    billingControl,
    billingProvider,
    billingResolution.framework,
    billingResolution.lockKind,
    chooseCreditsForThisChat,
    continueEligibility,
    creditsModelRoutability,
    creditsTargetRoutable,
    handleContinueOnAiCredits,
    handleContinueOnCreditsModel,
    handleRecoveryCommit,
    interruptedTurnPending,
    lockedProvider,
    modelForBilling,
    providerAvailability,
    providerChoiceEquivalents,
    providerChoiceGateway,
    providerChoiceGatewaySwitch,
    providerChoiceModelDefaults,
    providerChoiceProjectId,
    selectBillingFramework,
    sessionChatTarget,
    usageLimitByChat,
    usageLimitProvider,
    usageLimitResetsAt,
    worktreeChatTarget,
  ]);

  const emptyCompletionRepeatsToolActivity =
    tab?.emptyCompletionRepeatsToolActivity === true;
  const emptyCompletionCanRetryPrompt =
    tab?.emptyCompletionCanRetryPrompt === true;
  const emptyCompletionRecovery = useMemo<
    EmptyCompletionRecoveryView | undefined
  >(
    () =>
      pairedComputerProjectId === undefined && emptyCompletionTurnId
        ? {
            turnUserMessageId: emptyCompletionTurnId,
            repeatsToolActivity: emptyCompletionRepeatsToolActivity,
            canRetryPrompt: emptyCompletionCanRetryPrompt,
          }
        : undefined,
    [
      emptyCompletionCanRetryPrompt,
      emptyCompletionRepeatsToolActivity,
      emptyCompletionTurnId,
      pairedComputerProjectId,
    ],
  );
  const [emptyCompletionBusy, setEmptyCompletionBusy] = useState(false);
  const [dismissedEmptyCompletionTurnId, setDismissedEmptyCompletionTurnId] =
    useState<string | null>(null);
  const [emptyCompletionError, setEmptyCompletionError] = useState<
    string | null
  >(null);

  useEffect(() => {
    setEmptyCompletionError(null);
  }, [emptyCompletionTurnId]);

  const dispatchEmptyCompletionRecovery = useCallback(
    async (mode: 'resume' | 'retry'): Promise<void> => {
      if (!sessionChatTarget || !emptyCompletionTurnId) return;
      if (mode === 'retry' && emptyCompletionRepeatsToolActivity) {
        setEmptyCompletionError(
          'Trying again is unavailable because it may repeat work that already ran. Try Resume.',
        );
        return;
      }
      setEmptyCompletionBusy(true);
      setEmptyCompletionError(null);
      const pairedFence = mintFenceTokenFor(sessionChatTarget.projectId);
      try {
        if (mode === 'resume') {
          await sendMessage(
            EMPTY_COMPLETION_RESUME_PROMPT,
            undefined,
            sessionChatTarget,
            'typed',
            pairedFence ? { pairedFence } : undefined,
          );
          return;
        }
        const key = `${sessionChatTarget.projectId}/${sessionChatTarget.worktreeId}`;
        const recoveryTab = useChatStore
          .getState()
          .worktreeChats[key]?.tabs.find(
            (candidate) => candidate.id === sessionChatTarget.chatId,
          );
        const prompt = buildEmptyCompletionRetryPrompt(
          recoveryTab?.messages ?? [],
          emptyCompletionTurnId,
        );
        if (!prompt) {
          setEmptyCompletionError(
            'That message is no longer available to send again. Try Resume.',
          );
          return;
        }
        await sendMessage(
          prompt.text,
          prompt.fileReferences,
          sessionChatTarget,
          prompt.inputMode ?? 'typed',
          {
            ...(pairedFence ? { pairedFence } : {}),
            ...(prompt.attachmentPaths?.length
              ? { attachmentPaths: prompt.attachmentPaths }
              : {}),
            ...(prompt.attachmentPromptContexts?.length
              ? {
                  attachmentPromptContexts: prompt.attachmentPromptContexts,
                }
              : {}),
          },
        );
      } catch {
        setEmptyCompletionError(
          mode === 'resume'
            ? 'Could not resume this chat.'
            : 'Could not send that message again.',
        );
      } finally {
        setEmptyCompletionBusy(false);
      }
    },
    [
      emptyCompletionRepeatsToolActivity,
      emptyCompletionTurnId,
      sendMessage,
      sessionChatTarget,
    ],
  );

  const handleScheduleResume = useCallback(async (): Promise<void> => {
    if (!sessionChatTarget || !usageLimitBanner) return;
    if (scheduleResumeInFlightRef.current) return;
    if (usageLimitResumeInterruptionReadingRef.current) return;
    const provider = usageLimitBanner.provider;
    if (provider !== 'claude' && provider !== 'codex') return;
    const owner = localSendOwner(sessionChatTarget.projectId);
    const identity = usageLimitResumeIdentityRef.current;
    const bannerKey = chatBannerKey(sessionChatTarget);
    const clickedNotice: UsageLimitNoticeIdentity | undefined =
      useAiCreditsBannerStore.getState().usageLimitByChat[bannerKey];
    const clickedOffer = usageLimitNoticeOfferRef.current;
    const clickedMount = usageLimitClickMountRef.current;
    const stillCurrent = (): boolean =>
      ownsLocalSend(owner) &&
      identity !== null &&
      usageLimitResumeIdentityRef.current === identity &&
      isSameUsageLimitClickDecision(
        {
          notice:
            useAiCreditsBannerStore.getState().usageLimitByChat[bannerKey],
          offer: usageLimitNoticeOfferRef.current,
          mount: usageLimitClickMountRef.current,
        },
        { notice: clickedNotice, offer: clickedOffer, mount: clickedMount },
      );
    const shown = usageLimitResumeInterruptionRef.current;
    scheduleResumeInFlightRef.current = true;
    setScheduleResumeInFlight(true);
    setScheduleResumeError(null);
    setScheduleResumeStatus(null);
    const providerName = provider === 'codex' ? 'Codex' : 'Claude';
    const target = {
      projectId: sessionChatTarget.projectId,
      worktreeId: sessionChatTarget.worktreeId,
      chatId: sessionChatTarget.chatId,
    };
    let creating = false;
    const queuesBehindTurn = usageLimitResumeQueuesBehindTurn(
      target,
      clickedOffer,
    );
    const readStillShown = (
      read: UsageLimitResumeInterruption | undefined,
    ): boolean => {
      const reply = usageLimitResumeReadReply(
        shown,
        read,
        !usageLimitTurnIdleRef.current,
        queuesBehindTurn,
        clickedNotice,
      );
      if (reply === 'current') return true;
      if (reply === 'busy')
        setScheduleResumeStatus(USAGE_LIMIT_RESUME_COPY.busy);
      else {
        setUsageLimitResumeInterruption(read);
        setScheduleResumeError(USAGE_LIMIT_RESUME_COPY.scheduleFailed);
      }
      return false;
    };
    try {
      const read = await readUsageLimitResumeInterruption(provider, target);
      if (!stillCurrent()) return;
      if (!readStillShown(read)) return;
      const interruption = read ?? shown;
      const usage = await refreshProviderUsageSnapshot(provider).catch(
        (error: unknown) => {
          reportClientAppError(error);
          return undefined;
        },
      );
      const refreshFailed = usage === undefined;
      if (!stillCurrent()) return;
      const confirmed = interruption
        ? await readUsageLimitResumeInterruption(provider, target)
        : undefined;
      if (!stillCurrent()) return;
      if (interruption !== undefined && !readStillShown(confirmed)) return;
      const plan = planUsageLimitResume({
        interruption,
        usage,
        refreshFailed,
        bannerResetAt: (usageLimitBannerRef.current ?? usageLimitBanner)
          .resetsAt,
        now: Date.now(),
      });
      const reply = usageLimitResumeClickReply(
        target,
        plan,
        (usageLimitBannerRef.current ?? usageLimitBanner).resetsAt,
        Date.now(),
        clickedOffer?.needsSend === true,
      );
      if (reply) {
        const resetLabel =
          reply.kind === 'reset_ahead'
            ? formatUsageLimitTimeLabel(reply.resetAt)
            : null;
        setScheduleResumeStatus(
          reply.kind === 'unreadable'
            ? USAGE_LIMIT_RESUME_COPY.unreadable(providerName)
            : reply.kind === 'reset_passed'
              ? USAGE_LIMIT_RESUME_COPY.resetPassed
              : resetLabel
                ? USAGE_LIMIT_RESUME_COPY.sendAfterReset(resetLabel)
                : USAGE_LIMIT_RESUME_COPY.resetUnconfirmed,
        );
        return;
      }
      if (plan.kind === 'explain') return;
      if (findResumeAutomation(useAutomationsStore.getState().activities)) {
        return;
      }
      if (plan.kind === 'resume') {
        if (!interruption) return;
        const sent = await sendUsageLimitResume({
          target,
          interruption,
          resume: (request) => window.api.resumeUsageLimitedChats(request),
          clearPressedNotice: () =>
            clearResumedChatUsageLimitBanner(target, clickedNotice),
          stillCurrent,
        });
        if (sent.kind === 'refused') {
          if (sent.reply.kind === 'status')
            setScheduleResumeStatus(sent.reply.text);
          else setScheduleResumeError(sent.reply.text);
        }
        return;
      }
      const key = `${target.projectId}/${target.worktreeId}`;
      const resumeTab = useChatStore
        .getState()
        .worktreeChats[key]?.tabs.find(
          (candidate) => candidate.id === target.chatId,
        );
      if (!interruption) return;
      creating = true;
      const composerOwner =
        owner === undefined ? undefined : await resolveSendIdentity(owner);
      if (!stillCurrent()) return;
      if (composerOwner === null) {
        setScheduleResumeError(USAGE_LIMIT_RESUME_COPY.scheduleFailed);
        return;
      }
      const response = await createAutomationActivity({
        composerOwner,
        ...usageLimitResumeScheduleRequest({
          target,
          plan,
          interruption,
          providerName,
          prompt: computeUsageLimitResumePrompt(
            messagesForRecall(
              resumeTab?.messages ?? [],
              resumeTab?.pendingUserMessages,
            ),
          ),
          displayFields: buildWorktreeSessionDisplayFields(),
        }),
      });
      if (!response.ok && stillCurrent()) {
        setScheduleResumeError(USAGE_LIMIT_RESUME_COPY.scheduleFailed);
      }
    } catch {
      if (stillCurrent()) {
        setScheduleResumeError(
          creating
            ? USAGE_LIMIT_RESUME_COPY.scheduleFailed
            : USAGE_LIMIT_RESUME_COPY.resumeFailed,
        );
      }
    } finally {
      scheduleResumeInFlightRef.current = false;
      setScheduleResumeInFlight(false);
    }
  }, [
    buildWorktreeSessionDisplayFields,
    createAutomationActivity,
    findResumeAutomation,
    refreshProviderUsageSnapshot,
    usageLimitBanner,
    usageLimitClickMountRef,
    sessionChatTarget,
    useChatStore,
  ]);

  const handleCancelResume = useCallback(async (): Promise<void> => {
    if (scheduleResumeInFlightRef.current) return;
    const pending = findResumeAutomation(
      useAutomationsStore.getState().activities,
    );
    if (!pending) return;
    const identity = usageLimitResumeIdentityRef.current;
    scheduleResumeInFlightRef.current = true;
    setScheduleResumeInFlight(true);
    setScheduleResumeError(null);
    setScheduleResumeStatus(null);
    try {
      const response = await deleteAutomationActivity(pending.id, {
        pendingUsageLimitResumeOnly: true,
      });
      if (!response.ok && response.error === USAGE_RESUME_NOT_PENDING) {
        await useAutomationsStore.getState().hydrate();
        if (usageLimitResumeIdentityRef.current === identity) {
          setScheduleResumeStatus(USAGE_LIMIT_RESUME_COPY.noLongerPending);
        }
        return;
      }
      if (usageLimitResumeIdentityRef.current !== identity) return;
      if (!response.ok) {
        setScheduleResumeError(USAGE_LIMIT_RESUME_COPY.cancelFailed);
        return;
      }
      setScheduleResumeStatus(USAGE_LIMIT_RESUME_COPY.canceled);
    } catch (error: unknown) {
      reportClientAppError(error);
      if (usageLimitResumeIdentityRef.current === identity) {
        setScheduleResumeError(USAGE_LIMIT_RESUME_COPY.cancelFailed);
      }
    } finally {
      scheduleResumeInFlightRef.current = false;
      setScheduleResumeInFlight(false);
    }
  }, [deleteAutomationActivity, findResumeAutomation]);

  const showScheduleControls =
    supportsScheduledSends &&
    !isTerminalMode &&
    (isEditingQueued
      ? editingState.scheduleEnabled === true
      : sessionChatTarget !== null);
  const showScheduledSendDraft =
    showScheduleControls || (nativeSessionComposer && isAccountHarness);
  const scheduledSendDraft = isEditingQueued
    ? editingScheduledSendDraft
    : (tab?.scheduledSendDraft ?? null);
  const sendSchedules =
    !isEditingQueued &&
    tab?.scheduledSendDraft?.runAt !== undefined &&
    sessionChatTarget !== null;

  const handleClearScheduledSend = useCallback((): void => {
    setScheduleSendError(null);
    if (isEditingQueued) {
      setEditingScheduledSendDraft(null);
      return;
    }
    void setScheduledSendDraft(null, sessionChatTarget ?? undefined);
  }, [isEditingQueued, sessionChatTarget, setScheduledSendDraft]);

  const handleSaveSchedule = useCallback(
    (runAtIso: string): void => {
      setScheduleSendError(null);
      if (isEditingQueued) {
        setEditingScheduledSendDraft({ runAt: runAtIso });
        setScheduleModalOpen(false);
        return;
      }
      void setScheduledSendDraft(
        { runAt: runAtIso },
        sessionChatTarget ?? undefined,
      );
      setScheduleModalOpen(false);
    },
    [isEditingQueued, sessionChatTarget, setScheduledSendDraft],
  );

  const [attachmentProblems, setAttachmentProblems] = useState<
    readonly string[]
  >(NO_ATTACHMENT_PROBLEMS);
  useEffect(() => {
    setAttachmentProblems(NO_ATTACHMENT_PROBLEMS);
  }, [tabId]);
  const showDraftPromotionProblem = useCallback((): void => {
    setAttachmentProblems((current) => [
      ...new Set([...current, ATTACHMENT_IMPORT_ERROR_MESSAGE]),
    ]);
  }, []);

  const handleScheduledSend = useCallback(
    async (
      trimmedText: string,
      outboundReferences: SerializedFileReference[],
      runAtIso: string,
      stagedSelectionIds: readonly string[],
      draftSubmission: DraftAttachmentSubmission | null,
      submittedRevision: number,
      liveRevertAttachment: string | undefined,
      localAccountEpoch: number | undefined,
      submittedDraft: Descendant[] | undefined,
      markDispatched: () => void,
      takeDisplaced: () => void,
    ): Promise<void> => {
      if (!sessionChatTarget) return;
      const current = (): boolean => ownsLocalSend(localAccountEpoch);
      const composerOwner =
        localAccountEpoch === undefined
          ? undefined
          : useWorkspaceContextStore.getState().identityGeneration;
      if (!current() || composerOwner === null) return;
      const scheduleTargetKey = composerRecoveryKey(sessionChatTarget);
      const showingSubmittedChat = (): boolean =>
        current() &&
        recoveryContextRef.current.key === scheduleTargetKey &&
        draftSubmission?.isCurrentDraft() !== false;
      const restoreTiles = (tiles: readonly AttachmentMeta[] | null): void => {
        if (current() && tiles && tiles.length > 0) {
          rememberReturnedInputs(localAccountEpoch, tiles);
          useChatStore
            .getState()
            .addPendingAttachments([...tiles], sessionChatTarget);
        }
      };
      const restoreBeforeSchedule = async (): Promise<void> => {
        if (draftSubmission)
          restoreTiles(await draftSubmission.settlePreDispatchFailure());
      };
      if (!supportsScheduledSends) {
        await restoreBeforeSchedule();
        setScheduleSendError(
          'This harness does not support scheduled messages. Choose another model or clear the schedule.',
        );
        return;
      }
      const inputMode = dictationInputModeRef.current;
      let scheduledAttachments: readonly AttachmentMeta[] = pendingAttachments;
      let rewritten: ReturnType<typeof rewriteFileReferencesForCwd>;
      try {
        const cwd = getCwdFromFileIndex(
          await resolveSubmissionFileRepos(outboundReferences.length > 0),
          selectedRepoId,
        );
        rewritten = rewriteFileReferencesForCwd(
          trimmedText,
          outboundReferences,
          cwd,
        );
      } catch (error) {
        await restoreBeforeSchedule();
        throw error;
      }
      if (draftSubmission) {
        if (
          modelChangeKey &&
          useChatStore.getState().pendingModelChanges[modelChangeKey]
        ) {
          await restoreBeforeSchedule();
          return;
        }
        try {
          if (!current()) return;
          scheduledAttachments = await draftSubmission.promote();
          if (!current()) return;
        } catch (error) {
          reportClientAppError(error, {
            source: 'chat_input.draft_attachment_promote',
          });
          await restoreBeforeSchedule();
          if (showingSubmittedChat()) {
            setScheduleSendError('Could not schedule message.');
            showDraftPromotionProblem();
          }
          return;
        }
        if (
          modelChangeKey &&
          useChatStore.getState().pendingModelChanges[modelChangeKey]
        ) {
          await restoreBeforeSchedule();
          return;
        }
      }
      const userAttachmentPaths = scheduledAttachments.map(
        (attachment) => attachment.absolutePath,
      );
      const revertAttachmentPath = draftSubmission
        ? liveRevertAttachment
        : tab?.pendingRevertAttachmentPath;
      const combinedAttachmentPaths = revertAttachmentPath
        ? [revertAttachmentPath, ...userAttachmentPaths]
        : userAttachmentPaths;
      const attachmentPromptContexts = attachmentPromptContextsFromMeta([
        ...scheduledAttachments,
      ]);
      if (!draftSubmission || showingSubmittedChat())
        setScheduleSendError(null);
      let response: Awaited<ReturnType<typeof createAutomationActivity>>;
      let scheduleInvoked = false;
      try {
        if (!current()) return;
        const request: Parameters<typeof createAutomationActivity>[0] = {
          composerOwner,
          name: 'Scheduled message',
          schedule: { kind: 'one_time', runAt: runAtIso, timezone: 'local' },
          action: {
            type: 'worktree_session_prompt',
            workspaceId: sessionChatTarget.projectId,
            worktreeId: sessionChatTarget.worktreeId,
            chatId: sessionChatTarget.chatId,
            prompt: rewritten.text,
            ...(rewritten.fileReferences.length > 0
              ? { fileReferences: rewritten.fileReferences }
              : {}),
            ...(combinedAttachmentPaths.length > 0
              ? { attachmentPaths: combinedAttachmentPaths }
              : {}),
            ...(attachmentPromptContexts ? { attachmentPromptContexts } : {}),
            inputMode,
            purpose: 'scheduled_send',
            ...buildWorktreeSessionDisplayFields(),
          },
        };
        scheduleInvoked = true;
        markDispatched();
        response = await createAutomationActivity(request);
        if (!current()) return;
      } catch (error) {
        if (!current()) return;
        if (scheduleInvoked) {
          if (draftSubmission) restoreTiles(draftSubmission.settleAmbiguous());
        } else {
          await restoreBeforeSchedule();
        }
        throw error;
      }
      if (!response.ok) {
        if (draftSubmission) restoreTiles(draftSubmission.settleAmbiguous());
        if (!draftSubmission || showingSubmittedChat())
          setScheduleSendError('Could not schedule message.');
        return;
      }
      draftSubmission?.settleAccepted();
      takeDisplaced();
      if (draftSubmission?.isCurrentDraft() === false) return;
      if (
        showingSubmittedChat() &&
        draftRevisionRef.current === submittedRevision
      ) {
        const recalled = messageHistoryNavigationRef.current;
        dictationInputModeRef.current = recalled?.draftInputMode ?? 'typed';
        messageHistoryNavigationRef.current = null;
        installDraft(recalled?.draft);
        if (tabId && !recalled) useChatStore.getState().clearTabDraft(tabId);
      } else if (submittedDraft) {
        takeSentChatDraft({
          tabId: sessionChatTarget.chatId,
          sent: submittedDraft,
        });
      }
      const chatStore = useChatStore.getState();
      if (draftSubmission) {
        const liveTab = chatStore.worktreeChats[
          `${sessionChatTarget.projectId}/${sessionChatTarget.worktreeId}`
        ]?.tabs.find((candidate) => candidate.id === sessionChatTarget.chatId);
        if (
          liveRevertAttachment &&
          liveTab?.pendingRevertAttachmentPath === liveRevertAttachment
        )
          chatStore.reservePendingRevertAttachment(sessionChatTarget);
        if (liveTab?.scheduledSendDraft?.runAt === runAtIso)
          void chatStore.setScheduledSendDraft(null, sessionChatTarget);
      } else {
        chatStore.clearScheduledSendComposerState(sessionChatTarget, {
          attachments: pendingAttachments,
          revertAttachmentPath,
        });
      }
      for (const selectionId of stagedSelectionIds) {
        chatStore.removePendingEditorSelection(
          sessionChatTarget.chatId,
          selectionId,
        );
      }
    },
    [
      buildWorktreeSessionDisplayFields,
      showDraftPromotionProblem,
      createAutomationActivity,
      installDraft,
      modelChangeKey,
      pendingAttachments,
      resolveSubmissionFileRepos,
      selectedRepoId,
      tab?.pendingRevertAttachmentPath,
      tabId,
      sessionChatTarget,
      supportsScheduledSends,
      useChatStore,
    ],
  );

  useEffect(() => {
    useChatStore
      .getState()
      .setScheduledSendModalOpen(scheduleModalOpen && showScheduleControls);
    return (): void => {
      useChatStore.getState().setScheduledSendModalOpen(false);
    };
  }, [scheduleModalOpen, showScheduleControls, useChatStore]);

  const syncEditorValue = useCallback(() => {
    setValue(structuredClone(editor.children));
  }, [editor]);

  const composerSignalTabId = tab?.id ?? null;
  const hadComposerTextRef = useRef(false);
  useEffect(() => {
    if (composerSignalTabId === null) return;
    const serialized = serializeEditorValue(editor.children);
    const hasText =
      serialized.text.trim().length > 0 || serialized.fileReferences.length > 0;
    if (hasText !== hadComposerTextRef.current) {
      hadComposerTextRef.current = hasText;
      useChatStore
        .getState()
        .setComposerTextPresent(composerSignalTabId, hasText);
    }
  }, [value, composerSignalTabId, editor, useChatStore]);
  useEffect(() => {
    if (composerSignalTabId === null) return;
    return (): void => {
      hadComposerTextRef.current = false;
      useChatStore
        .getState()
        .setComposerTextPresent(composerSignalTabId, false);
    };
  }, [composerSignalTabId, useChatStore]);

  useEffect(() => {
    if (!staleSessionDetected) {
      setHandoffLoading(false);
      setHandoffError(null);
      setHandoffRepair(null);
    }
  }, [staleSessionDetected]);

  const selectHistoryBoundary = useCallback(
    (boundary: HistoryBoundary): void => {
      const point =
        boundary === 'start'
          ? Editor.start(editor, [])
          : Editor.end(editor, []);
      Transforms.select(editor, point);
    },
    [editor],
  );

  const replaceEditorTextFromHistory = useCallback(
    (nextText: string, boundary: HistoryBoundary): void => {
      setHintDraftSession((current) => current + 1);
      markHistoryNavigationProgrammaticChange();
      resetEditor(editor);
      if (nextText) {
        Transforms.insertText(editor, nextText);
      }
      selectHistoryBoundary(boundary);
      syncEditorValue();
      focusEditor(editor);
    },
    [
      editor,
      markHistoryNavigationProgrammaticChange,
      selectHistoryBoundary,
      syncEditorValue,
    ],
  );

  const restoreHistoryDraft = useCallback(
    (draft: Descendant[]): void => {
      setHintDraftSession((current) => current + 1);
      markHistoryNavigationProgrammaticChange();
      restoreEditorContent(editor, draft);
      selectHistoryBoundary('end');
      syncEditorValue();
      focusEditor(editor);
    },
    [
      editor,
      markHistoryNavigationProgrammaticChange,
      selectHistoryBoundary,
      syncEditorValue,
    ],
  );

  useLayoutEffect(
    () =>
      useWorkspaceContextStore.subscribe((next, previous) => {
        if (next.accountEpoch === previous.accountEpoch) return;
        const history = messageHistoryNavigationRef.current;
        if (!history || history.tabId !== tabId) return;
        messageHistoryNavigationRef.current = null;
        installDraft(history.draft);
      }),
    [tabId, installDraft],
  );

  const handleMessageHistoryKeyDown = useCallback(
    (e: KeyboardEvent<HTMLDivElement>): boolean => {
      if (
        !tabId ||
        userMessageHistory.length === 0 ||
        e.altKey ||
        e.ctrlKey ||
        e.metaKey ||
        e.shiftKey
      ) {
        return false;
      }

      if (e.key === 'ArrowUp') {
        if (!isEditorSelectionAtBoundary(editor, 'start')) {
          return false;
        }

        const activeState =
          messageHistoryNavigationRef.current?.tabId === tabId
            ? messageHistoryNavigationRef.current
            : null;
        const currentIndex =
          activeState !== null
            ? Math.min(activeState.index, userMessageHistory.length)
            : userMessageHistory.length;
        const nextIndex = Math.max(0, currentIndex - 1);
        const nextMessage = userMessageHistory[nextIndex];
        if (nextMessage === undefined) {
          return false;
        }

        e.preventDefault();
        messageHistoryNavigationRef.current = {
          tabId,
          index: nextIndex,
          draft: activeState?.draft ?? structuredClone(editor.children),
          draftInputMode:
            activeState?.draftInputMode ?? dictationInputModeRef.current,
        };
        dictationInputModeRef.current = 'typed';
        replaceEditorTextFromHistory(nextMessage, 'start');
        return true;
      }

      if (e.key === 'ArrowDown') {
        const activeState =
          messageHistoryNavigationRef.current?.tabId === tabId
            ? messageHistoryNavigationRef.current
            : null;
        if (activeState === null) {
          return false;
        }

        const isSelectionAtHistoryBoundary =
          isEditorSelectionAtBoundary(editor, 'end') ||
          isEditorSelectionAtBoundary(editor, 'start');
        if (!isSelectionAtHistoryBoundary) {
          return false;
        }

        const nextIndex = activeState.index + 1;
        if (nextIndex >= userMessageHistory.length) {
          e.preventDefault();
          messageHistoryNavigationRef.current = null;
          dictationInputModeRef.current = activeState.draftInputMode;
          restoreHistoryDraft(activeState.draft);
          return true;
        }

        const nextMessage = userMessageHistory[nextIndex];
        if (nextMessage === undefined) {
          return false;
        }

        e.preventDefault();
        messageHistoryNavigationRef.current = {
          ...activeState,
          index: nextIndex,
        };
        dictationInputModeRef.current = 'typed';
        replaceEditorTextFromHistory(nextMessage, 'end');
        return true;
      }

      return false;
    },
    [
      editor,
      replaceEditorTextFromHistory,
      restoreHistoryDraft,
      tabId,
      userMessageHistory,
    ],
  );

  const { voiceSupported, voiceEnabledPref } = useVoiceDictationGate();

  const dictationInputModeRef = useRef<'typed' | 'voice'>('typed');
  const voiceTarget = useMemo(() => {
    const target = createSlateVoiceTarget(editor);
    return {
      ...target,
      commitFinal(text: string): void {
        const shown = structuredClone(editor.children);
        target.commitFinal(text);
        if (!tabId || isEditingQueued) return;
        const owner = localSendOwner(
          targetOverride?.projectId ?? selectedWorktree?.projectId ?? '',
        );
        if (owner === undefined) return;
        const recalled = messageHistoryNavigationRef.current;
        const stash = recalled?.tabId === tabId ? recalled.draft : undefined;
        if (stash) {
          holdDisplacedReturn(tabId, stash);
          messageHistoryNavigationRef.current = null;
        }
        const typed = stash === undefined && draftHasContent(shown);
        const kept =
          typed && !hasOwnedDraft(tabId)
            ? preserveOrdinaryDraft(
                tabId,
                shown,
                useChatStore.getState().tabDrafts[tabId],
              )
            : 'kept';
        const saved = rememberReturnedDraft(tabId, owner, editor.children, {
          prior: stash ?? shown,
          includesPrior: typed,
        });
        if (kept !== 'kept' && saved === 'saved') cancelChatDraftWrite(tabId);
        useChatStore
          .getState()
          .saveTabDraft(tabId, structuredClone(editor.children));
      },
    };
  }, [
    editor,
    tabId,
    isEditingQueued,
    targetOverride?.projectId,
    selectedWorktree?.projectId,
    useChatStore,
  ]);
  const voiceTelemetryProjectId = onSendMessage
    ? undefined
    : (targetOverride?.projectId ?? selectedWorktree?.projectId);
  const voice = useVoiceTranscription({
    target: voiceTarget,
    destinationKey: cancelShortcutChatKey,
    telemetrySurface: voiceTelemetryProjectId
      ? chatMessageSendSurfaceForProject(voiceTelemetryProjectId)
      : null,
    ...(cancelShortcutChatKey === null
      ? {}
      : { speechModelOffer: { destinationKey: cancelShortcutChatKey } }),
    onFinalCommitted: (transcribed): void => {
      if (shouldMarkFinalTranscriptAsVoiceInput(transcribed)) {
        dictationInputModeRef.current = 'voice';
      }
      setValue(structuredClone(editor.children));
      focusEditor(editor);
    },
  });
  const voiceAvailable = voiceSupported && voiceEnabledPref;
  const speechModelPrompt = useSpeechModelPrompt({
    voice,
    enabled: voiceAvailable && !isTerminalMode && !sandbox && !readOnly,
    resetKey: cancelShortcutChatKey,
  });

  const terminalModeError = terminalMode.error;

  const estimateTerminalSpawnSize = useCallback((): {
    cols: number;
    rows: number;
  } => {
    const composerRect = dropContainerRef.current?.getBoundingClientRect();
    const computed =
      composerRect !== undefined
        ? computeColsRowsForPixels(
            Math.max(0, composerRect.width),
            DEFAULT_TERMINAL_DRAWER_HEIGHT,
          )
        : null;
    return (
      computed ?? {
        cols: DEFAULT_TERMINAL_SPAWN_COLS,
        rows: DEFAULT_TERMINAL_SPAWN_ROWS,
      }
    );
  }, []);

  const canopyClient = useCanopyClient();
  runTerminalCommandRef.current = async (command: string): Promise<void> => {
    if (!slashCommandTarget) {
      throw new Error('Terminal mode needs a worktree');
    }
    const { projectId, worktreeId } = slashCommandTarget;
    const submission = await scriptTypeahead.resolveSubmission();
    const repoId =
      submission.kind === 'script' ? submission.selectedRepoId : selectedRepoId;
    const { cols, rows } = estimateTerminalSpawnSize();
    const host = desktopTerminalRunHost({
      projectId,
      worktreeId,
      panelPlacement,
      ownerDocument: dropContainerRef.current?.ownerDocument ?? document,
    });
    await runCommandInTerminal({
      client: canopyClient,
      spawn: {
        projectId,
        worktreeId,
        ...(repoId ? { selectedRepoId: repoId } : {}),
        ...(submission.kind === 'script' && submission.relativeCwd
          ? { relativeCwd: submission.relativeCwd }
          : {}),
        cols,
        rows,
      },
      command: submission.kind === 'script' ? submission.command : command,
      hydrate: host.hydrate,
      reveal: host.reveal,
    });
  };
  terminalCommandSentRef.current = (): void => {
    messageHistoryNavigationRef.current = null;
    resetEditor(editor);
    setValue(createEmptyValue());
    if (tabId) {
      useChatStore.getState().clearTabDraft(tabId);
    }
    dictationInputModeRef.current = 'typed';
    scriptTypeahead.reset();
    focusEditor(editor);
  };
  const sendTerminalCommand = terminalMode.send;
  const handleSendTerminalCommand = useCallback(async (): Promise<void> => {
    await sendTerminalCommand();
  }, [sendTerminalCommand]);

  const submittingDraftRevisionsRef = useRef(new Set<number>());
  const pendingSendRef = useRef<Promise<void>>(Promise.resolve());
  const draftRevisionRef = useRef(0);
  const recoveryOperationsRef = useRef(
    new WeakSet<(typeof editor.operations)[number]>(),
  );

  const enablePluginsForChat = useCallback(
    async (refs: ChatTabPluginSelections['pluginRefs']): Promise<boolean> => {
      if (refs.length === 0) return true;
      const destination =
        targetOverride ??
        (selectedWorktree && tabId
          ? {
              projectId: selectedWorktree.projectId,
              worktreeId: selectedWorktree.worktreeId,
              chatId: tabId,
            }
          : null);
      if (!destination) return false;
      if (isWebCoreScope(destination.projectId)) return true;
      return queueDesktopTryItSelectionUpdate(
        destination,
        async (): Promise<boolean> => {
          const currentTab = useChatStore
            .getState()
            .worktreeChats[
              `${destination.projectId}/${destination.worktreeId}`
            ]?.tabs.find((candidate) => candidate.id === destination.chatId);
          if (
            !currentTab ||
            currentTab.readOnly ||
            currentTab.pendingInitialCreation
          )
            return false;
          const next = unionPluginSelections(
            currentTab.pluginSelections ?? createEmptySelections(),
            {
              ...createEmptySelections(),
              pluginRefs: refs,
            },
          );
          try {
            const save = (
              pluginSelections: ChatTabPluginSelections,
            ): ReturnType<typeof saveChatPluginSelections> => {
              const liveTab = useChatStore
                .getState()
                .worktreeChats[
                  `${destination.projectId}/${destination.worktreeId}`
                ]?.tabs.find(
                  (candidate) => candidate.id === destination.chatId,
                );
              return saveChatPluginSelections({
                ...destination,
                pluginSelections,
                materializeCodexThread: shouldMaterializeCodexThread({
                  providerType: effectiveProviderType,
                  executionHarness:
                    liveTab?.executionHarness ?? thinkingHarness,
                  sdkSessionId: liveTab?.sdkSessionId,
                }),
                expectedCurrentThreadId: liveTab?.sdkSessionId,
                ...(selectedRepoId ? { selectedRepoId } : {}),
              });
            };
            const response = await save(next);
            setPluginSelections(
              response.pluginSelections,
              destination,
              response.deferredToolsAllowed,
              {
                runtimeAlreadyUpdated: true,
                ...(response.sdkSessionId
                  ? { sdkSessionId: response.sdkSessionId }
                  : {}),
              },
            );
            return true;
          } catch (error) {
            raiseActionFailure(chatFailurePlace(destination), {
              source: 'chat-enable-plugin',
              message: "Couldn't turn on this plugin. Try again.",
              caught: error,
            });
            return false;
          }
        },
      );
    },
    [
      targetOverride,
      selectedWorktree,
      tabId,
      effectiveProviderType,
      thinkingHarness,
      selectedRepoId,
      setPluginSelections,
    ],
  );

  const [cloudUploadsByTab, setCloudUploadsByTab] = useState<
    Readonly<Record<string, number>>
  >({});
  const sharedCloudUploading = useCloudChatUploading(
    webCoreProjectId !== undefined &&
      composerWorktreeId !== undefined &&
      tabId !== undefined
      ? {
          projectId: webCoreProjectId,
          worktreeId: composerWorktreeId,
          chatId: tabId,
        }
      : null,
  );
  const cloudUploading =
    sharedCloudUploading ||
    (tabId !== undefined && (cloudUploadsByTab[tabId] ?? 0) > 0);
  const draftHasSendableContent = composerHasSendableContent({
    text: serializedDraft.text,
    attachmentCount: pendingAttachments.length,
    attachmentsCarried:
      !isEditingQueued && !isTerminalMode && !tab?.scheduledSendDraft?.runAt,
  });
  const cloudChatDeleted = useCloudChatDeleted(
    webCoreProjectId,
    composerWorktreeId,
    tabId,
  );

  const nextSendWayRef = useRef<RunningTurnSendWay>('enter');
  const ownPress = useCallback(
    (owner: number, waiting: boolean): (() => boolean) | undefined => {
      if (!tabId || editingState || sandbox) return undefined;
      const selection =
        targetOverride ?? activeChatSelection(useChatStore.getState());
      if (!selection) return undefined;
      const target = { ...selection, chatId: tabId };
      const current = ownSubmittedInputs(
        target,
        owner,
        composerTabIsPrimary === true &&
          botsEnabled &&
          customBotIdForProject(target.projectId) !== null,
      );
      if (
        !messageHistoryNavigationRef.current &&
        draftHasContent(editor.children)
      ) {
        const content = structuredClone(editor.children);
        ownPressedDraft(tabId, owner, content, waiting, loadedDraft.current);
        loadedDraft.current = undefined;
        if (waiting) useChatStore.getState().saveTabDraft(tabId, content);
        else
          useChatStore.setState((state) => ({
            tabDrafts: { ...state.tabDrafts, [tabId]: content },
          }));
      }
      return current;
    },
    [
      tabId,
      editingState,
      sandbox,
      targetOverride,
      useChatStore,
      composerTabIsPrimary,
      botsEnabled,
      editor,
    ],
  );

  const sendHydrated = useCallback(() => {
    const way = nextSendWayRef.current;
    nextSendWayRef.current = 'enter';
    if (!editingState && tab?.firstSendPreparing) return;
    if (cloudUploading || cloudChatDeleted) return;
    setRoomPostError(null);
    const projectAtPress =
      targetOverride?.projectId ??
      activeChatSelection(useChatStore.getState())?.projectId ??
      '';
    const pairedFence = mintFenceTokenFor(projectAtPress);
    const localAccountEpoch =
      editingState || !isTerminalMode
        ? localSendOwner(projectAtPress)
        : undefined;
    const cloudAccountEpoch = isWebCoreScope(projectAtPress)
      ? useWorkspaceContextStore.getState().accountEpoch
      : undefined;
    const cloudPrincipalId =
      cloudAccountEpoch === undefined ? undefined : pressedWebCorePrincipal();
    const pressOwner = localAccountEpoch ?? cloudAccountEpoch;
    const ownsSubmission = (): boolean => ownsLocalSend(pressOwner);
    const pressScope = targetOverride ?? selectedWorktree;
    const pressChatId = targetOverride?.chatId ?? tabId;
    const pressedTab =
      pressScope && pressChatId
        ? useChatStore
            .getState()
            .worktreeChats[
              `${pressScope.projectId}/${pressScope.worktreeId}`
            ]?.tabs.find((candidate) => candidate.id === pressChatId)
        : undefined;
    const pressedBilling =
      pressScope && pressedTab
        ? pressBilling(
            pressedTab,
            shownBillingSource({
              projectId: pressScope.projectId,
              worktreeId: pressScope.worktreeId,
              chatId: pressedTab.id,
            }),
          )
        : undefined;
    const currentDraft = editingState
      ? serializeEditorValue(editor.children)
      : serializedDraft;
    const { text } = currentDraft;
    const currentFileReferences = editingState
      ? mergePromptAwareFileReferences(
          currentDraft.fileReferences,
          extraFileReferences,
        )
      : mergedFileReferences;
    const trimmed = text.trim();
    if (chatSendDisabled && !editingState) return;
    if (readOnlyPlanHolds && !editingState) return;
    if (questionPromptOpen && !editingState) {
      if (questionPrompt.readOnlyHint !== undefined) return;
      if (questionPrompt.prompt.sendAnswers(text)) {
        if (
          !questionPrompt.prompt.canSend(text) ||
          questionPrompt.busy !== null ||
          questionPrompt.disconnected
        )
          return;
        questionPrompt.prompt.send(text);
        resetEditor(editor);
        setValue(createEmptyValue());
        if (tabId) {
          useChatStore.getState().clearTabDraft(tabId);
        }
        return;
      }
    }
    const attachmentTarget =
      targetOverride ??
      (selectedWorktree && tabId
        ? { ...selectedWorktree, chatId: tabId }
        : undefined);
    const scheduledRunAt = tab?.scheduledSendDraft?.runAt;
    const scheduledTarget =
      scheduledRunAt && sessionChatTarget ? sessionChatTarget : undefined;
    const snapshotTarget = scheduledTarget ?? attachmentTarget;
    const liveTab = snapshotTarget
      ? useChatStore
          .getState()
          .worktreeChats[
            `${snapshotTarget.projectId}/${snapshotTarget.worktreeId}`
          ]?.tabs.find((candidate) => candidate.id === snapshotTarget.chatId)
      : undefined;
    const submittedAttachments =
      !editingState && !isTerminalMode && !tab?.scheduledSendDraft?.runAt
        ? attachmentTarget
          ? (liveTab?.pendingAttachments ?? [])
          : pendingAttachments
        : [];
    if (
      !composerHasSendableContent({
        text: trimmed,
        attachmentCount: submittedAttachments.length,
      })
    )
      return;
    if (
      modelChangeKey &&
      useChatStore.getState().pendingModelChanges[modelChangeKey] &&
      !editingState &&
      !isTerminalMode
    )
      return;

    if (isResourceGuardBlocked && !editingState && !isTerminalMode) {
      return;
    }
    if (
      roomComposer !== null &&
      roomComposer.mode === 'room' &&
      roomComposer.recipient === 'everyone' &&
      !editingState &&
      !isTerminalMode &&
      scheduledRunAt === undefined &&
      !trimmed.startsWith('/')
    ) {
      if (submittedAttachments.length > 0) {
        setRoomPostError(
          'Files go to the agent. Add @agent to send them, or remove them.',
        );
        return;
      }
      const posted = structuredClone(editor.children);
      const postId = crypto.randomUUID();
      if (tabId) holdSentDraft(tabId, postId, posted);
      const wasPrivate = isSentDraft(postId);
      resetEditor(editor);
      setValue(createEmptyValue());
      if (tabId) useChatStore.getState().clearTabDraft(tabId);
      setRoomPostError(null);
      void roomComposer.room.post(trimmed).then((result) => {
        if (result.ok) settleSentDraft(postId);
        if (result.ok || !ownsSubmission()) return;
        setRoomPostError(result.message);
        if (tabId && wasPrivate) {
          rememberReturnedDraft(tabId, localAccountEpoch, posted, {
            sentId: postId,
          });
          useChatStore.getState().saveTabDraft(tabId, posted);
        }
        restoreEditorContent(editor, posted);
        setValue(structuredClone(editor.children));
      });
      return;
    }
    if (
      !editingState &&
      !isTerminalMode &&
      roomComposer !== null &&
      roomComposer.recipient === 'agent' &&
      roomComposer.attachments.length > 0 &&
      liveShareRoomBlockedReason(scheduledRunAt !== undefined, trimmed) !== null
    )
      return;
    if (billingSendBlocked && !editingState && !isTerminalMode) {
      setBillingRecoveryRequest((request) => request + 1);
      return;
    }
    if (
      !editingState &&
      !isTerminalMode &&
      tabId !== undefined &&
      useLiveShareQuoteStore.getState().byChat[tabId] !== undefined &&
      liveShareQuoteBlockedReason(scheduledRunAt !== undefined, trimmed) !==
        null
    )
      return;
    const submittedPlanMode = isGenuinePlanModeUse({
      planMode,
      planAvailable: canUsePlanMode,
      planReadOnly: isAccountHarness,
      pipelineMode: isTerminalMode,
    });
    const submittedDraftRevision = draftRevisionRef.current;
    if (submittingDraftRevisionsRef.current.has(submittedDraftRevision)) return;
    const submittedChatRevision =
      tabId === undefined ? undefined : chatDraftRevision(tabId);
    const submittedEditorValue = structuredClone(editor.children);
    const recalled = messageHistoryNavigationRef.current;
    const chatOfSend = editingState || isTerminalMode ? undefined : tabId;
    const draftOfSend =
      chatOfSend !== undefined &&
      submittedChatRevision !== undefined &&
      !recalled &&
      draftHasContent(submittedEditorValue)
        ? { chatId: chatOfSend, revision: submittedChatRevision }
        : undefined;
    if (draftOfSend && isDraftSending(draftOfSend.chatId, draftOfSend.revision))
      return;
    const attachedAtSend =
      submittedAttachments.length > 0 ||
      liveTab?.pendingRevertAttachmentPath !== undefined ||
      (roomComposer?.attachments.length ?? 0) > 0 ||
      (attachmentTarget !== undefined &&
        useBotComposerContextStore.getState().contexts[
          attachmentTarget.projectId
        ] !== undefined) ||
      (tabId !== undefined &&
        ((useChatStore.getState().pendingEditorSelections[tabId]?.length ?? 0) >
          0 ||
          useLiveShareQuoteStore.getState().byChat[tabId] !== undefined));
    const returnedId =
      tabId && !editingState && !recalled
        ? returnedIdToSend(tabId, submittedEditorValue, attachedAtSend, (id) =>
            dropReturnedRetry(tabId, id),
          )
        : undefined;
    const retryOwner = returnedId
      ? useWorkspaceContextStore.getState().messageOwner
      : undefined;
    const submissionId =
      returnedId ?? newComposerMessageId(crypto.randomUUID());
    const accountAtSend =
      pressOwner ?? useWorkspaceContextStore.getState().accountEpoch;
    const waitingAtSend = usePendingReturns.getState().entries;
    let displaced: OwnedDraft | undefined;
    const takeDisplaced = (sentId?: string): void => {
      if (!tabId || recalled) return;
      displaced = takeDisplacedSend(
        tabId,
        submittedEditorValue,
        waitingAtSend,
        returnedId,
        sentId,
      );
      if (returnedId)
        dropWhenSent(returnedId, () => dropReturnedRetry(tabId, returnedId));
    };
    const returnDisplaced = (): boolean =>
      tabId !== undefined &&
      displaced !== undefined &&
      returnDisplacedSend(tabId, submissionId, displaced);
    if (pressOwner !== undefined)
      ownPress(pressOwner, Boolean(scheduledTarget));
    const stagedSelections =
      !editingState && !isTerminalMode && tabId !== undefined
        ? (useChatStore.getState().pendingEditorSelections[tabId] ??
          NO_PENDING_SELECTIONS)
        : NO_PENDING_SELECTIONS;
    const stagedSelectionIds = stagedSelections.map(
      (selection) => selection.id,
    );
    const stagedQuote =
      !editingState && !isTerminalMode && tabId !== undefined
        ? useLiveShareQuoteStore.getState().byChat[tabId]
        : undefined;
    const stagedRoomIds =
      !editingState &&
      !isTerminalMode &&
      !tab?.scheduledSendDraft?.runAt &&
      roomComposer !== null &&
      roomComposer.recipient === 'agent'
        ? roomComposer.attachments.map((message) => message.commentId)
        : [];
    const activePlan = captureActivePlanContext(
      targetOverride ?? selectedWorktree,
    );
    const reserveComposerInputs =
      !editingState && !isTerminalMode && !tab?.scheduledSendDraft?.runAt;
    const submittedContextProject =
      reserveComposerInputs &&
      attachmentTarget !== undefined &&
      isCustomBotPrimaryChat(
        attachmentTarget.projectId,
        useChatStore
          .getState()
          .worktreeChats[
            `${attachmentTarget.projectId}/${attachmentTarget.worktreeId}`
          ]?.tabs.find((candidate) => candidate.id === attachmentTarget.chatId)
          ?.role,
        botsEnabled,
      )
        ? useBotComposerContextStore.getState().take(attachmentTarget.projectId)
        : undefined;
    let submittedRevertAttachmentPath: string | undefined;
    const snapshot = scheduledTarget
      ? (liveTab?.pendingAttachments ?? [])
      : submittedAttachments;
    const draftSubmission =
      reserveComposerInputs || scheduledTarget
        ? reserveDraftAttachmentSubmission(
            snapshotTarget,
            snapshot,
            ownsSubmission,
          )
        : null;
    if (draftSubmission === false) {
      showDraftPromotionProblem();
      return;
    }
    if (reserveComposerInputs) {
      const chatStore = useChatStore.getState();
      submittedRevertAttachmentPath =
        chatStore.reservePendingRevertAttachment(attachmentTarget);
      for (const selectionId of stagedSelectionIds) {
        if (tabId) chatStore.removePendingEditorSelection(tabId, selectionId);
      }
      if (tabId && stagedQuote) useLiveShareQuoteStore.getState().clear(tabId);
      if (stagedRoomIds.length > 0) roomComposer?.sent();
    }
    if (reserveComposerInputs || draftSubmission) {
      const chatStore = useChatStore.getState();
      for (const attachment of snapshot) {
        chatStore.removePendingAttachment(
          attachment.absolutePath,
          snapshotTarget,
        );
      }
    }
    clearPromptMentionProblem();
    let dispatchInvoked = false;
    const recoveryKey =
      !editingState && !isTerminalMode && attachmentTarget
        ? composerRecoveryKey(attachmentTarget)
        : undefined;
    const recoverySubmissionGeneration = recoveryKey
      ? composerRecoveryStore.beginSubmission(recoveryKey)
      : undefined;
    let reservedInputsSettled = false;
    const onOwnerChanged = (): void => {
      if (reservedInputsSettled) return;
      reservedInputsSettled = true;
      draftSubmission?.settleOwnerChanged(dispatchInvoked);
      if (
        !dispatchInvoked &&
        (reserveComposerInputs || draftSubmission) &&
        snapshot.length > 0 &&
        localAccountEpoch !== undefined &&
        followsLocalSend(localAccountEpoch)
      )
        useGitHubStore
          .getState()
          .addToast(
            "Files didn't come back with your message. Attach them again before you send.",
            'info',
            undefined,
            snapshotTarget,
          );
    };
    let stopWatchingOwner: (() => void) | undefined;
    const ownerLeft = new Promise<void>((resolve) => {
      stopWatchingOwner = watchLocalSendOwner(pressOwner, () => {
        onOwnerChanged();
        resolve();
      });
    });
    const restoreReservedInputs = (dispatchMayHaveRun = false): void => {
      if (
        !ownsSubmission() ||
        (!reserveComposerInputs && !draftSubmission) ||
        reservedInputsSettled
      )
        return;
      reservedInputsSettled = true;
      const chatStore = useChatStore.getState();
      const restoreOtherInputs =
        reserveComposerInputs && draftSubmission?.isCurrentDraft() !== false;
      if (tabId && restoreOtherInputs) {
        for (const selection of stagedSelections)
          chatStore.addPendingEditorSelection(
            tabId,
            selection,
            localAccountEpoch,
          );
        restoreQuote(tabId, stagedQuote, localAccountEpoch);
      }
      if (draftSubmission && dispatchMayHaveRun) {
        const restorable = draftSubmission.settleAmbiguous();
        if (restorable && restorable.length > 0) {
          rememberReturnedInputs(localAccountEpoch, restorable);
          chatStore.addPendingAttachments(restorable, snapshotTarget);
        }
      } else if (draftSubmission) {
        void draftSubmission.settlePreDispatchFailure().then((restorable) => {
          if (ownsSubmission() && restorable && restorable.length > 0) {
            rememberReturnedInputs(localAccountEpoch, restorable);
            useChatStore
              .getState()
              .addPendingAttachments(restorable, snapshotTarget);
          }
        });
      } else if (submittedAttachments.length > 0) {
        rememberReturnedInputs(localAccountEpoch, submittedAttachments);
        chatStore.addPendingAttachments(submittedAttachments, attachmentTarget);
      }
      if (restoreOtherInputs && submittedRevertAttachmentPath) {
        chatStore.restorePendingRevertAttachment(
          submittedRevertAttachmentPath,
          attachmentTarget,
          localAccountEpoch,
        );
      }
      if (
        restoreOtherInputs &&
        submittedContextProject !== undefined &&
        attachmentTarget
      ) {
        useBotComposerContextStore
          .getState()
          .restore(
            attachmentTarget.projectId,
            submittedContextProject,
            localAccountEpoch,
          );
      }
    };

    const steerIntent =
      !onSendMessage && !editingState && !isTerminalMode && attachmentTarget
        ? composerSteerIntent(useChatStore.getState(), attachmentTarget, way)
        : undefined;
    const steersByDefault = steerIntent !== undefined && way === 'enter';

    const releaseId =
      returnedId && !scheduledTarget
        ? holdReturnedId(returnedId, submittedEditorValue, attachedAtSend)
        : undefined;
    const holdLeaving = (
      message: Pick<
        Parameters<typeof holdLeavingSend>[0],
        'text' | 'fileReferences' | 'whileInDraft'
      >,
    ): (() => void) | undefined =>
      attachmentTarget && localAccountEpoch !== undefined && !onSendMessage
        ? holdLeavingSend({
            projectId: attachmentTarget.projectId,
            worktreeId: attachmentTarget.worktreeId,
            chatId: attachmentTarget.chatId,
            owner: localAccountEpoch,
            userMessageId: submissionId,
            ...message,
          })
        : undefined;
    let releaseLeaving = reserveComposerInputs
      ? holdLeaving({
          text: trimmed,
          fileReferences: currentFileReferences,
          whileInDraft: true,
        })
      : undefined;
    const letReturnedSendsIn =
      tabId && !editingState && !isTerminalMode
        ? holdReturnedSends(tabId)
        : undefined;
    const releaseTab =
      tabId && localAccountEpoch !== undefined && !editingState
        ? holdSubmittingChat(tabId)
        : undefined;
    const releaseSend =
      tabId && !editingState ? holdChatSend(tabId) : undefined;
    submittingDraftRevisionsRef.current.add(submittedDraftRevision);
    const releaseDraftSend =
      draftOfSend && claimDraftSend(draftOfSend.chatId, draftOfSend.revision);
    const lastSendHere = pendingSendRef.current;
    const earlierInChat =
      chatOfSend === undefined ? undefined : earlierChatSend(chatOfSend);
    const earlierSends = Promise.all([lastSendHere, earlierInChat?.ended]);
    const otherSend =
      lastSendHere === earlierInChat?.send ? Promise.resolve() : lastSendHere;
    const wait =
      chatOfSend === undefined
        ? undefined
        : waitForEarlierSend(
            earlierSends,
            {
              chatId: chatOfSend,
              accountEpoch: accountAtSend,
              scheduled: scheduledTarget !== undefined,
            },
            () => {
              if (
                attachmentTarget &&
                isWebCoreScope(attachmentTarget.projectId)
              )
                skipEarlierCloudSends(attachmentTarget);
            },
            earlierInChat && localAccountEpoch !== undefined && !scheduledTarget
              ? (goOn): (() => void) =>
                  whenMessageRuns(
                    useChatStore,
                    chatOfSend,
                    earlierInChat.messageId,
                    () => void otherSend.then(goOn),
                  )
              : undefined,
          );
    const turn: Promise<unknown> = wait?.turn ?? earlierSends;
    const submission = turn.then(async (): Promise<void> => {
      if (
        !ownsSubmission() ||
        (pairedFence !== undefined && !pairedFence.isCurrent())
      )
        return;
      const expandedResult = mentionProjectId
        ? await expandPromptMentions(
            mentionProjectId,
            text,
            currentFileReferences,
          ).catch(reportPromptMentionProblem)
        : { text, fileReferences: [...currentFileReferences] };
      if (!ownsSubmission()) return;
      const expanded = {
        ...expandedResult,
        text: expandedResult.text.trim(),
      };

      if (
        modelChangeKey &&
        useChatStore.getState().pendingModelChanges[modelChangeKey] &&
        !editingState &&
        !isTerminalMode
      ) {
        restoreReservedInputs();
        return;
      }

      expanded.text = appendSelectionContextBlocks(
        expanded.text,
        stagedSelections.map((selection) => ({
          selection,
          freshness: selectionFreshnessRef.current[selection.id] ?? 'checking',
        })),
      );
      if (reserveComposerInputs)
        expanded.text = withLiveShareMarkers(expanded.text, {
          quotedCommentId: stagedQuote?.commentId ?? null,
          roomCommentIds: stagedRoomIds,
        });

      if (editingState) {
        const inputMode = dictationInputModeRef.current;
        dictationInputModeRef.current = 'typed';
        const cwd = getCwdFromFileIndex(
          await resolveSubmissionFileRepos(expanded.fileReferences.length > 0),
          selectedRepoId,
        );
        const rewritten = rewriteFileReferencesForCwd(
          expanded.text,
          expanded.fileReferences,
          cwd,
        );
        const attachmentPaths = editingState.attachments.map(
          (attachment) => attachment.absolutePath,
        );
        const attachmentPromptContexts = attachmentPromptContextsFromMeta(
          editingState.attachments,
        );
        if (!ownsSubmission()) return;
        editingState.onSave(
          rewritten.text,
          rewritten.fileReferences,
          attachmentPaths,
          attachmentPromptContexts,
          inputMode,
          editingScheduledSendDraft ?? undefined,
          localAccountEpoch,
        );
        return;
      }

      if (isTerminalMode) {
        if (!terminalCommand) return;
        void handleSendTerminalCommand();
        return;
      }

      if (scheduledRunAt && scheduledTarget) {
        await handleScheduledSend(
          expanded.text,
          expanded.fileReferences,
          scheduledRunAt,
          stagedSelectionIds,
          draftSubmission,
          submittedDraftRevision,
          liveTab?.pendingRevertAttachmentPath,
          localAccountEpoch,
          recalled ? undefined : submittedEditorValue,
          () => {
            dispatchInvoked = true;
          },
          takeDisplaced,
        );
        return;
      }

      if (!onSendMessage) {
        trackChatComposerSend({
          target: attachmentTarget,
          provider: effectiveProviderType ?? billingProvider,
          model: modelForBilling,
          isAutoModel: autoSelected,
          isAiCreditsBilled: billingResolution.framework === 'ai-credits',
          isPlanMode: planMode,
        });
      }

      const inputMode = dictationInputModeRef.current;
      dictationInputModeRef.current = 'typed';
      let clearedDraftRevision: number | undefined;
      let draftTaken = false;
      if (
        !ownsSubmission() ||
        (pairedFence !== undefined && !pairedFence.isCurrent())
      )
        return;
      const ownsChatDraft =
        tabId !== undefined &&
        chatDraftRevision(tabId) === submittedChatRevision;
      const composerHoldsDraft =
        composerMountedRef.current &&
        draftRevisionRef.current === submittedDraftRevision;
      const stash = messageHistoryNavigationRef.current;
      if (
        tabId &&
        !recalled &&
        !ownsChatDraft &&
        stash?.tabId === tabId &&
        hasOwnedDraft(tabId) &&
        isSameChatDraft(stash.draft, submittedEditorValue) &&
        isSameChatDraft(
          useChatStore.getState().getTabDraft(tabId),
          submittedEditorValue,
        )
      ) {
        holdDisplacedReturn(tabId, stash.draft);
        takeSentChatDraft({ tabId, sent: submittedEditorValue });
      }
      const messageOwner = onSendMessage ? undefined : localAccountEpoch;
      if (tabId && !recalled) {
        if (composerHoldsDraft || ownsChatDraft) {
          holdSentDraft(
            tabId,
            submissionId,
            submittedEditorValue,
            messageOwner,
          );
          if (returnedId) {
            dropWaitingReturn(tabId, returnedId);
            dropWhenSent(returnedId, () =>
              dropReturnedRetry(tabId, returnedId),
            );
          }
        } else if (returnedId && returnedMessageId(tabId) === returnedId) {
          detachSentMessage(tabId, returnedId);
          dropWhenSent(returnedId, () => dropReturnedRetry(tabId, returnedId));
        } else takeDisplaced(submissionId);
      }
      if (tabId && messageOwner !== undefined)
        holdSentMessage(
          tabId,
          submissionId,
          submittedEditorValue,
          messageOwner,
        );
      if (composerHoldsDraft) {
        messageHistoryNavigationRef.current = null;
        installDraft(recalled?.draft);
        if (recalled) dictationInputModeRef.current = recalled.draftInputMode;
        if (!recalled || !draftHasContent(recalled.draft))
          clearedDraftRevision = draftRevisionRef.current;
        draftTaken = true;
        if (tabId && !recalled) {
          useChatStore.getState().clearTabDraft(tabId);
        }
      }
      if (tabId && ownsChatDraft && !recalled) {
        takeSentChatDraft({ tabId, sent: submittedEditorValue });
        draftTaken = true;
      }
      letReturnedSendsIn?.();
      releaseLeaving = holdLeaving({
        text: expanded.text,
        fileReferences: expanded.fileReferences,
      });

      const cwd = getCwdFromFileIndex(
        await resolveSubmissionFileRepos(expanded.fileReferences.length > 0),
        selectedRepoId,
      );
      if (!ownsSubmission()) return;
      const rewritten = rewriteFileReferencesForCwd(
        expanded.text,
        expanded.fileReferences,
        cwd,
      );

      const outboundFileReferences =
        rewritten.fileReferences.length > 0
          ? rewritten.fileReferences
          : undefined;
      const removeStagedSelections = (): void => {
        if (
          reserveComposerInputs ||
          stagedSelectionIds.length === 0 ||
          tabId === undefined
        )
          return;
        const chatStore = useChatStore.getState();
        for (const selectionId of stagedSelectionIds) {
          chatStore.removePendingEditorSelection(tabId, selectionId);
        }
      };
      const composerShowsChat = (): boolean =>
        composerMountedRef.current &&
        recoveryContextRef.current.key === recoveryKey;
      const canRestoreRejectedDraft = (): boolean =>
        composerShowsChat() &&
        draftSubmission?.isCurrentDraft() !== false &&
        canRestoreComposerDraft({
          submittedTarget: recoveryKey,
          currentTarget: recoveryContextRef.current.key,
          submittedRevision: clearedDraftRevision,
          currentRevision: draftRevisionRef.current,
        });
      const restoreRejectedDraft = (): boolean => {
        if (!ownsSubmission()) return false;
        restoreReservedInputs();
        if (returnDisplaced()) return true;
        if (!composerShowsChat())
          return (
            tabId !== undefined &&
            draftTaken &&
            draftSubmission?.isCurrentDraft() !== false &&
            returnRefusedText(
              tabId,
              text,
              localAccountEpoch,
              currentFileReferences,
              undefined,
              returnedId,
              { sentId: submissionId },
            )
          );
        if (!canRestoreRejectedDraft()) return false;
        installDraft(submittedEditorValue);
        const restoredValue = structuredClone(editor.children);
        if (tabId) {
          noteChatDraftChanged(tabId);
          rememberReturnedDraft(tabId, localAccountEpoch, restoredValue, {
            userMessageId: returnedId,
            sentId: submissionId,
          });
          useChatStore.getState().saveTabDraft(tabId, restoredValue);
        }
        focusEditor(editor);
        return true;
      };
      await enablePluginsForChat(
        missingMentionedPluginRefs(
          rewritten.fileReferences,
          effectivePluginSelections?.pluginRefs ?? [],
        ),
      );
      if (!ownsSubmission()) return;
      if (
        draftSubmission &&
        (!draftSubmission.isCurrentDraft() ||
          (modelChangeKey &&
            useChatStore.getState().pendingModelChanges[modelChangeKey]))
      ) {
        restoreRejectedDraft();
        return;
      }
      let sentAttachments = submittedAttachments;
      if (draftSubmission) {
        try {
          sentAttachments = await draftSubmission.promote();
          if (!ownsSubmission()) return;
        } catch (error) {
          if (!ownsSubmission()) return;
          reportClientAppError(error, {
            source: 'chat_input.draft_attachment_promote',
          });
          restoreRejectedDraft();
          if (
            draftSubmission.isCurrentDraft() &&
            recoveryContextRef.current.key === recoveryKey
          )
            showDraftPromotionProblem();
          return;
        }
        if (
          modelChangeKey &&
          useChatStore.getState().pendingModelChanges[modelChangeKey]
        ) {
          restoreRejectedDraft();
          return;
        }
      }
      const attachmentPaths =
        sentAttachments.length > 0 || submittedRevertAttachmentPath
          ? [
              ...(submittedRevertAttachmentPath
                ? [submittedRevertAttachmentPath]
                : []),
              ...sentAttachments.map((attachment) => attachment.absolutePath),
            ]
          : undefined;
      const attachmentPromptContexts =
        attachmentPromptContextsFromMeta(sentAttachments);
      const acceptSend = (): void => {
        setHintDraftSession((current) => current + 1);
        reservedInputsSettled = true;
        removeStagedSelections();
        noteOnboardingTurnSent({
          worktreeChat: worktreeChatTarget !== null,
        });
        if (!isAppAdvisorComposer && !isTerminalMode)
          void getGitHubStarPromptStore()?.getState().noteTurnSent();
      };
      if (onSendMessage) {
        dispatchInvoked = true;
        await onSendMessage(
          rewritten.text,
          outboundFileReferences,
          inputMode,
          attachmentPaths,
          attachmentPromptContexts,
        );
        settleSentDraft(submissionId);
        if (!ownsSubmission()) return;
        draftSubmission?.settleAccepted();
        if (draftSubmission?.isCurrentDraft() !== false) acceptSend();
      } else {
        const recoveryUserMessageId = submissionId;
        keepSentFiles(submissionId, attachmentPaths ?? [], projectAtPress);
        if (steersByDefault) noteSteeredSend(recoveryUserMessageId);
        const recoveryGeneration =
          recoveryKey && attachmentTarget
            ? composerRecoveryStore.record(
                recoveryKey,
                {
                  editorValue: submittedEditorValue,
                  reservedInputs: {
                    attachments: sentAttachments,
                    localAccountEpoch,
                    selections: stagedSelections,
                    quote: stagedQuote,
                    contextProject: submittedContextProject,
                    revertAttachmentPath: submittedRevertAttachmentPath,
                  },
                  outboundText: rewritten.text,
                  userMessageId: recoveryUserMessageId,
                  priorLastUserMessageId: composerRecoveryHead(
                    useChatStore
                      .getState()
                      .worktreeChats[
                        `${attachmentTarget.projectId}/${attachmentTarget.worktreeId}`
                      ]?.tabs.find(
                        (candidate) => candidate.id === attachmentTarget.chatId,
                      )?.messages ?? [],
                  ).lastUserMessageId,
                  composerCleared:
                    clearedDraftRevision !== undefined &&
                    draftRevisionRef.current === clearedDraftRevision,
                },
                recoverySubmissionGeneration,
              )
            : undefined;
        const releaseRecovery = (): void => {
          if (recoveryKey && recoveryGeneration !== undefined) {
            composerRecoveryStore.release(recoveryKey, recoveryGeneration);
          }
        };
        const isCurrentRecovery = (): boolean =>
          !recoveryKey ||
          recoveryGeneration === undefined ||
          composerRecoveryStore.isCurrentSubmission(
            recoveryKey,
            recoveryGeneration,
          );
        const sentDraft = sentDraftOutcome(submissionId);
        const acceptNativeSend = (): void => {
          sentDraft.accepted();
          if (!ownsSubmission()) return onOwnerChanged();
          if (draftSubmission) {
            if (!draftSubmission.settleAccepted()) return;
            reservedInputsSettled = true;
          }
          if (
            !isCurrentRecovery() ||
            draftSubmission?.isCurrentDraft() === false
          )
            return;
          acceptSend();
          if (submittedPlanMode)
            void getPlanModeHintStore().getState().markTried();
          if (worktreeChatTarget !== null) {
            notifyAcceptedWorktreeTurn({
              retry: Boolean(tab?.failedFirstSend),
            });
          }
          settleAcceptedComposerRecovery(recoveryKey, recoveryGeneration);
        };
        const queueNativeSend = (
          location: QueuedWithoutDispatchLocation,
        ): void => {
          sentDraft.queued(location);
          if (!ownsSubmission()) return onOwnerChanged();
          handOffComposerRecoveryToQueue(
            recoveryKey,
            recoveryGeneration,
            location,
          );
        };
        const acceptTerminalQueue = draftSubmission
          ? (): void => {
              if (!ownsSubmission()) return onOwnerChanged();
              acceptNativeSend();
              sentDraft.queued('renderer');
              releaseRecovery();
            }
          : undefined;
        const keepUnconfirmedSend = (): void => {
          if (!ownsSubmission()) return onOwnerChanged();
          reservedInputsSettled = true;
          draftSubmission?.settleAmbiguous();
          releaseRecovery();
        };
        const rejectNativeDispatch = (): void => {
          if (!ownsSubmission()) return onOwnerChanged();
          if (recoveryKey && recoveryGeneration !== undefined) {
            restoreRejectedComposerInputs(recoveryKey, recoveryGeneration, () =>
              restoreReservedInputs(true),
            );
          } else {
            restoreReservedInputs(true);
          }
          draftSubmission?.settleAmbiguous();
        };
        const keepRefusedMessage = (reason?: string): boolean => {
          if (
            !attachmentTarget ||
            reservedInputsSettled ||
            draftSubmission?.isCurrentDraft() === false ||
            (pairedFence !== undefined && !pairedFence.isCurrent())
          )
            return false;
          const { projectId, worktreeId, chatId } = attachmentTarget;
          let kept =
            (!returnedId || reason !== undefined) &&
            keepRefusedSend(
              {
                projectId,
                worktreeId,
                chatId,
                userMessageId: recoveryUserMessageId,
                text: rewritten.text,
                ...(attachmentPaths ? { attachmentPaths } : {}),
              },
              reason,
              returnedId
                ? { owner: retryOwner, references: outboundFileReferences }
                : undefined,
            );
          if (kept) {
            settleSentDraft(submissionId, true);
            if (returnedId) receiveChatDraftTexts();
          } else if (returnedId || reason === undefined) {
            const cloud = isWebCoreScope(projectId);
            const attachAgain = (): void => {
              const chatStore = useChatStore.getState();
              chatStore.addPendingAttachments(
                sentAttachments,
                attachmentTarget,
              );
              if (submittedRevertAttachmentPath)
                chatStore.restorePendingRevertAttachment(
                  submittedRevertAttachmentPath,
                  attachmentTarget,
                  localAccountEpoch,
                );
            };
            const filesAlone =
              cloud && !rewritten.text.trim() && !outboundFileReferences;
            if (filesAlone && !isDraftLeaving(chatId)) {
              kept = ownsLocalSend(accountAtSend);
              if (kept) attachAgain();
            } else
              kept = returnRefusedText(
                chatId,
                rewritten.text,
                accountAtSend,
                outboundFileReferences,
                cloud ? undefined : attachmentPaths,
                returnedId,
                {
                  sentId: submissionId,
                  ...(cloud && { onReturned: attachAgain }),
                },
              );
          }
          if (!kept) return false;
          reservedInputsSettled = true;
          draftSubmission?.settleAmbiguous();
          if (submittedContextProject !== undefined)
            useBotComposerContextStore
              .getState()
              .restore(projectId, submittedContextProject, localAccountEpoch);
          return true;
        };
        const rejectNativePreDispatch = (refusal?: {
          readonly message: string;
        }): boolean => {
          if (!ownsSubmission()) {
            onOwnerChanged();
            return false;
          }
          if (!refusal && returnDisplaced()) {
            restoreReservedInputs();
            releaseRecovery();
            return true;
          }
          if (
            !(isCurrentRecovery() && canRestoreRejectedDraft()) &&
            keepRefusedMessage(refusal?.message)
          ) {
            releaseRecovery();
            return true;
          }
          restoreReservedInputs();
          if (!isCurrentRecovery()) return returnDisplaced();
          releaseRecovery();
          return restoreRejectedDraft();
        };
        try {
          dispatchInvoked = true;
          await sendMessage(
            rewritten.text,
            outboundFileReferences,
            draftSubmission ? attachmentTarget : targetOverride,
            inputMode,
            {
              ...(attachmentPaths ? { attachmentPaths } : {}),
              ...(attachmentPromptContexts ? { attachmentPromptContexts } : {}),
              ...(activePlan ? { activePlan } : {}),
              ...(submittedContextProject
                ? { contextProjectId: submittedContextProject.projectId }
                : {}),
              ...(pairedFence ? { pairedFence } : {}),
              ...(pressedBilling ? { pressedBilling } : {}),
              ...(localAccountEpoch !== undefined
                ? {
                    localAccountEpoch,
                    onOwnerChanged,
                    personalPrompt: true as const,
                  }
                : {}),
              ...(cloudAccountEpoch !== undefined
                ? {
                    onOwnerChanged,
                    webCoreAccountEpoch: cloudAccountEpoch,
                    ...(cloudPrincipalId === undefined
                      ? {}
                      : { webCorePrincipalId: cloudPrincipalId }),
                  }
                : {}),
              replaceFailedFirstSend: tab?.failedFirstSend,
              composerAttachmentsReserved: reserveComposerInputs,
              reservedRevertAttachmentPath: submittedRevertAttachmentPath,
              userMessageId: recoveryUserMessageId,
              onDispatchAccepted: acceptNativeSend,
              onTerminalQueueAccepted: acceptTerminalQueue,
              onQueuedWithoutDispatch: queueNativeSend,
              onDispatchRejected: rejectNativeDispatch,
              onDispatchUncertain: keepUnconfirmedSend,
              onPreDispatchRejected: rejectNativePreDispatch,
              ...(steerIntent ? { steerIntent } : {}),
            },
          );
        } catch (error) {
          if (!ownsSubmission()) return onOwnerChanged();
          releaseRecovery();
          throw error;
        }
      }
    });
    const completion = Promise.race([submission, ownerLeft]);
    pendingSendRef.current = completion.catch(() => {
      restoreReservedInputs(dispatchInvoked);
    });
    if (chatOfSend !== undefined)
      noteChatSend(chatOfSend, submissionId, pendingSendRef.current);
    const submissionEnded = (): void => {
      wait?.end();
      releaseDraftSend?.();
      releaseLeaving?.();
      releaseId?.();
      releaseTab?.();
      releaseSend?.();
      stopWatchingOwner?.();
      submittingDraftRevisionsRef.current.delete(submittedDraftRevision);
      letReturnedSendsIn?.();
      if (!tabId || !ownsSubmission()) return;
      if (!dispatchInvoked) returnDisplaced();
      resumePrivateReturn(tabId);
    };
    void completion.then(submissionEnded, submissionEnded);
  }, [
    ownPress,
    roomComposer,
    showDraftPromotionProblem,
    reportPromptMentionProblem,
    clearPromptMentionProblem,
    noteSteeredSend,
    botsEnabled,
    billingSendBlocked,
    cloudUploading,
    cloudChatDeleted,
    chatSendDisabled,
    questionPrompt.readOnlyHint,
    questionPromptOpen,
    readOnlyPlanHolds,
    questionPrompt.busy,
    questionPrompt.disconnected,
    questionPrompt.prompt,
    autoSelected,
    billingProvider,
    billingResolution.framework,
    modelForBilling,
    effectiveProviderType,
    enablePluginsForChat,
    effectivePluginSelections,
    editingState,
    editingScheduledSendDraft,
    editor,
    extraFileReferences,
    handleScheduledSend,
    installDraft,
    handleSendTerminalCommand,
    isResourceGuardBlocked,
    isTerminalMode,
    planMode,
    canUsePlanMode,
    isAccountHarness,
    mentionProjectId,
    mergedFileReferences,
    pendingAttachments,
    resolveSubmissionFileRepos,
    selectedWorktree,
    modelChangeKey,
    selectedRepoId,
    sendMessage,
    serializedDraft,
    tab?.scheduledSendDraft?.runAt,
    tab?.firstSendPreparing,
    tab?.failedFirstSend,
    tabId,
    targetOverride,
    terminalCommand,
    sessionChatTarget,
    noteOnboardingTurnSent,
    isAppAdvisorComposer,
    worktreeChatTarget,
    onSendMessage,
    useChatStore,
  ]);
  const handleSend = useCallback((): void => {
    const reportInComposer = startSendPress();
    const context = useWorkspaceContextStore.getState();
    if (context.identityGeneration !== null || isTerminalMode)
      return sendHydrated();
    const project =
      targetOverride?.projectId ??
      activeChatSelection(useChatStore.getState())?.projectId ??
      '';
    const owner = localSendOwner(project);
    if (owner === undefined) return sendHydrated();
    const ownedBefore = tabId === undefined || hasOwnedDraft(tabId);
    const inputsCurrent = ownPress(owner, true);
    const revision = draftRevisionRef.current;
    const way = nextSendWayRef.current;
    nextSendWayRef.current = 'enter';
    const releasePress = (): void => {
      const released =
        tabId === undefined || ownedBefore
          ? undefined
          : releasePressedDraft(tabId, owner);
      if (tabId !== undefined && released)
        useChatStore.getState().saveTabDraft(tabId, released);
    };
    void sendIdentityLoaded(
      useChatStore,
      owner,
      isEditingQueued ? null : composerRefusalTarget,
      releasePress,
      reportInComposer,
    ).then((loaded) => {
      if (
        loaded &&
        composerMountedRef.current &&
        revision === draftRevisionRef.current &&
        inputsCurrent?.() !== false
      ) {
        nextSendWayRef.current = way;
        sendHydrated();
      }
    });
  }, [
    composerRefusalTarget,
    isEditingQueued,
    isTerminalMode,
    targetOverride,
    useChatStore,
    sendHydrated,
    ownPress,
    startSendPress,
    tabId,
  ]);
  const handleSendOtherWay = useCallback((): void => {
    nextSendWayRef.current = 'other-way';
    handleSend();
  }, [handleSend]);

  const recoveryContextRef = useRef({
    key: composerRecoveryTargetKey,
    target: approvalModeTarget,
    terminal: isTerminalMode,
  });
  recoveryContextRef.current = {
    key: composerRecoveryTargetKey,
    target: approvalModeTarget,
    terminal: isTerminalMode,
  };
  const runComposerRecovery = useCallback((): void => {
    const { key, target, terminal } = recoveryContextRef.current;
    if (!key || !target) return;
    const entry = composerRecoveryStore.get(key);
    if (!entry) return;
    const state = useChatStore.getState();
    const liveTab = state.worktreeChats[
      `${target.projectId}/${target.worktreeId}`
    ]?.tabs.find((candidate) => candidate.id === target.chatId);
    const decision = decideComposerRecovery(entry, {
      composerHydrated: prevTabIdRef.current === target.chatId,
      transcript: liveTab ? composerRecoveryTranscript(liveTab.messages) : null,
      occupancy: {
        editorContent: draftHasContent(editor.children),
        attachments: (liveTab?.pendingAttachments?.length ?? 0) > 0,
        selections:
          (state.pendingEditorSelections[target.chatId]?.length ?? 0) > 0,
        revertAttachment: Boolean(liveTab?.pendingRevertAttachmentPath),
        savedDraft: draftHasContent(state.getTabDraft(target.chatId) ?? []),
      },
      mode: terminal ? 'terminal' : 'compose',
    });
    if (decision.kind === 'wait') return;
    if (decision.kind === 'skip') {
      composerRecoveryStore.release(key, entry.generation);
      return;
    }
    const editorBefore = structuredClone(editor.children);
    const draftBefore = state.getTabDraft(target.chatId);
    const operationsBefore = new Set(editor.operations);
    const applied = applyComposerRecovery(
      composerRecoveryStore,
      key,
      decision.generation,
      () => {
        restoreEditorContent(
          editor,
          structuredClone(entry.submission.editorValue),
        );
        const restoredValue = structuredClone(editor.children);
        setValue(restoredValue);
        if (decision.restoreReservedInputs) {
          const {
            attachments,
            selections,
            revertAttachmentPath,
            quote,
            contextProject,
            localAccountEpoch,
          } = entry.submission.reservedInputs;
          restoreQuote(target.chatId, quote, localAccountEpoch);
          if (contextProject)
            useBotComposerContextStore
              .getState()
              .restore(target.projectId, contextProject, localAccountEpoch);
          for (const selection of selections) {
            state.addPendingEditorSelection(
              target.chatId,
              selection,
              localAccountEpoch,
            );
          }
          if (attachments.length > 0) {
            state.addPendingAttachments([...attachments], target);
          }
          if (revertAttachmentPath) {
            state.restorePendingRevertAttachment(
              revertAttachmentPath,
              target,
              localAccountEpoch,
            );
          }
        }
        const returned = entry.submission.reservedInputs;
        rememberReturnedDraft(
          target.chatId,
          returned.localAccountEpoch,
          restoredValue,
          { sentId: entry.submission.userMessageId },
        );
        rememberReturnedInputs(
          returned.localAccountEpoch,
          returned.attachments,
        );
        state.saveTabDraft(target.chatId, restoredValue);
      },
      () => {
        useChatStore.setState((current) => {
          const worktreeKey = `${target.projectId}/${target.worktreeId}`;
          const worktree = current.worktreeChats[worktreeKey];
          return {
            worktreeChats: worktree
              ? {
                  ...current.worktreeChats,
                  [worktreeKey]: {
                    ...worktree,
                    tabs: worktree.tabs.map((candidate) =>
                      candidate.id === target.chatId
                        ? {
                            ...candidate,
                            pendingAttachments: liveTab?.pendingAttachments,
                            pendingRevertAttachmentPath:
                              liveTab?.pendingRevertAttachmentPath,
                          }
                        : candidate,
                    ),
                  },
                }
              : current.worktreeChats,
            pendingEditorSelections: {
              ...current.pendingEditorSelections,
              [target.chatId]:
                state.pendingEditorSelections[target.chatId] ?? [],
            },
          };
        });
        restoreEditorContent(editor, editorBefore);
        setValue(editorBefore);
        if (draftBefore) state.saveTabDraft(target.chatId, draftBefore);
        else state.clearTabDraft(target.chatId);
      },
    );
    for (const operation of editor.operations) {
      if (!operationsBefore.has(operation))
        recoveryOperationsRef.current.add(operation);
    }
    if (!applied) return;
    setHintDraftSession((current) => current + 1);
    const focused = document.activeElement;
    if (
      isComposerVisible() &&
      (focused === null ||
        focused === document.body ||
        composerRootRef.current?.contains(focused) === true)
    ) {
      focusEditor(editor);
    }
  }, [editor, isComposerVisible, useChatStore]);
  useEffect(() => {
    if (!composerRecoveryTargetKey) return undefined;
    if (isEditingQueued) {
      composerRecoveryStore.release(composerRecoveryTargetKey);
      return undefined;
    }
    composerRecoveryStore.retryApplication(composerRecoveryTargetKey);
    runComposerRecovery();
    const unsubscribeRecovery =
      composerRecoveryStore.subscribe(runComposerRecovery);
    const unsubscribeChat = useChatStore.subscribe(runComposerRecovery);
    return (): void => {
      unsubscribeRecovery();
      unsubscribeChat();
    };
  }, [
    composerRecoveryTargetKey,
    isEditingQueued,
    isTerminalMode,
    runComposerRecovery,
    tabId,
    useChatStore,
  ]);

  const heldQueueEditingRef = useRef(isEditingQueued);
  heldQueueEditingRef.current = isEditingQueued;
  const heldQueueTab = (): ChatTab | undefined => {
    const target = recoveryContextRef.current.target;
    if (!target) return undefined;
    return useChatStore
      .getState()
      .worktreeChats[`${target.projectId}/${target.worktreeId}`]?.tabs.find(
        (candidate) => candidate.id === target.chatId,
      );
  };
  useHeldQueueComposerRecovery(composerRecoveryTargetKey, {
    subscribe: useChatStore.subscribe,
    readQueue: () => {
      const { key, target } = recoveryContextRef.current;
      if (!key || !target) return undefined;
      const sync =
        useChatStore.getState().chatStateSync[
          `${target.projectId}/${target.worktreeId}`
        ];
      if (sync && sync.phase !== 'live') return undefined;
      const liveTab = heldQueueTab();
      return liveTab ? { key, rows: liveTab.queuedMessages } : undefined;
    },
    readDraft: () => {
      const { key, target, terminal } = recoveryContextRef.current;
      if (!target || prevTabIdRef.current !== target.chatId) return undefined;
      const liveTab = heldQueueTab();
      if (!liveTab) return undefined;
      const state = useChatStore.getState();
      const draft = serializeEditorValue(editor.children);
      return {
        key,
        text: draft.text,
        occupancy: {
          attachments: (liveTab.pendingAttachments?.length ?? 0) > 0,
          selections:
            (state.pendingEditorSelections[target.chatId]?.length ?? 0) > 0,
          revertAttachment: Boolean(liveTab.pendingRevertAttachmentPath),
          fileReferences: draft.fileReferences.length > 0,
          scheduledSend: Boolean(liveTab.scheduledSendDraft),
          queuedEdit: heldQueueEditingRef.current,
          terminal,
          stashedDraft: draftHasContent(
            messageHistoryNavigationRef.current?.draft ?? [],
          ),
        },
      };
    },
    clearDraft: () => {
      const target = recoveryContextRef.current.target;
      if (!target) return;
      resetEditor(editor);
      setValue(createEmptyValue());
      useChatStore.getState().clearTabDraft(target.chatId);
    },
  });

  const voiceRecording =
    voice.state === 'connecting' || voice.state === 'listening';
  const voiceMode = useComposerVoiceMode(
    sessionChatTarget,
    sessionChatTarget !== null &&
      !readOnly &&
      !isPairedComputerId(sessionChatTarget.projectId) &&
      webCoreProjectId === undefined,
  );
  const voiceModeActive = voiceMode?.active === true && !voiceRecording;
  const dictationRowShown = voiceRecording || speechModelPrompt.downloading;
  const cancelDictation = useCallback((): void => {
    if (speechModelPrompt.downloading) {
      speechModelPrompt.cancel();
      return;
    }
    dictationInputModeRef.current = 'typed';
    void voice.cancel();
  }, [speechModelPrompt.downloading, speechModelPrompt.cancel, voice]);
  const sendDictation = useDictationSend(
    voice,
    cancelShortcutChatKey,
    handleSend,
  );
  useDictationKeys({
    editor,
    active: dictationRowShown,
    recording: voiceRecording,
    menuOpen: composerMenu.open,
    onCancel: cancelDictation,
    onSend: sendDictation,
  });

  const handleSelectionChange = useCallback((): void => {
    setSelectionRevision((current) => current + 1);
  }, []);

  const handleEditorChange = useCallback(
    (newValue: Descendant[]): void => {
      const shownTabId = shownTabIdRef.current;
      const contentChanged =
        editor.operations.length === 0 ||
        editor.operations.some(
          (operation) => operation.type !== 'set_selection',
        );
      if (contentChanged) draftRevisionRef.current += 1;
      if (installingDraft.current) return;
      if (contentChanged) clearUnreadAccountNotice();
      if (
        shownTabId &&
        !isEditingQueued &&
        !historyNavigationProgrammaticChangeRef.current &&
        editor.operations.some(
          (operation) => operation.type !== 'set_selection',
        )
      )
        noteChatDraftChanged(shownTabId);
      if (
        !isEditingQueued &&
        composerRecoveryTargetKey &&
        editor.operations.some(
          (operation) =>
            operation.type !== 'set_selection' &&
            !recoveryOperationsRef.current.has(operation),
        )
      ) {
        composerRecoveryStore.noteUserInput(composerRecoveryTargetKey);
      }
      if (
        contentChanged &&
        !historyNavigationProgrammaticChangeRef.current &&
        messageHistoryNavigationRef.current?.tabId === shownTabId
      ) {
        const history = messageHistoryNavigationRef.current;
        if (shownTabId && history && !isEditingQueued) {
          holdDisplacedReturn(shownTabId, history.draft);
          rememberReturnedDraft(
            shownTabId,
            useWorkspaceContextStore.getState().accountEpoch,
            newValue,
            { prior: history.draft },
          );
        }
        messageHistoryNavigationRef.current = null;
      }
      if (messageHistoryNavigationRef.current === null)
        notePromptMentionDraftChange(
          shownTabId,
          () => serializeEditorValue(newValue).fileReferences,
        );
      setValue([...newValue]);
      if (shownTabId && !isEditingQueued) {
        const returnWaits = usePendingReturns
          .getState()
          .entries.some((entry) => entry.tabId === shownTabId);
        if (
          contentChanged &&
          (hasOwnedDraft(shownTabId) || returnWaits) &&
          !draftHasContent(getDraftForSave(shownTabId, newValue))
        ) {
          if (hasOwnedDraft(shownTabId))
            editor.history = { undos: [], redos: [] };
          if (returnWaits && !messageHistoryNavigationRef.current)
            queueMicrotask(() => resumePrivateReturn(shownTabId));
        }
        if (readTryItDraft(shownTabId))
          useChatStore
            .getState()
            .saveTabDraft(shownTabId, getDraftForSave(shownTabId, newValue));
        else if (contentChanged)
          useChatStore
            .getState()
            .scheduleTabDraftWrite(
              shownTabId,
              getDraftForSave(shownTabId, newValue),
            );
      }
    },
    [
      editor,
      isEditingQueued,
      getDraftForSave,
      composerRecoveryTargetKey,
      notePromptMentionDraftChange,
      clearUnreadAccountNotice,
    ],
  );

  const editingAddAttachmentsRef = useRef(editingState?.onAddAttachments);
  editingAddAttachmentsRef.current = editingState?.onAddAttachments;

  const attachWebCoreFiles = useCallback(
    (
      target: { projectId: string; worktreeId: string },
      files: readonly File[] | null,
      isCurrent: () => boolean,
    ): void => {
      if (!tabId) return;
      const chatTarget = { ...target, chatId: tabId };
      setAttachmentProblems([]);
      const countUpload = (by: number): void =>
        setCloudUploadsByTab((current) => ({
          ...current,
          [tabId]: (current[tabId] ?? 0) + by,
        }));
      countUpload(1);
      void importWebCoreChatFiles(chatTarget, files, isCurrent)
        .then(({ attachments, problems }) => {
          if (!isCurrent()) return;
          if (problems.length > 0)
            setAttachmentProblems((current) => [
              ...new Set([...current, ...problems]),
            ]);
          addPendingAttachmentsAndRefreshIndex(
            target,
            attachments,
            editingAddAttachmentsRef.current,
            chatTarget,
          );
        })
        .catch((error: unknown) => {
          reportClientAppError(error, {
            source: 'chat_input.web_core_attachments',
          });
          if (isCurrent())
            setAttachmentProblems((current) => [
              ...new Set([...current, ATTACHMENT_IMPORT_ERROR_MESSAGE]),
            ]);
        })
        .finally(() => countUpload(-1));
    },
    [tabId],
  );

  const draftStagingTargetFor = useCallback(
    (
      target: { projectId: string; worktreeId: string } | null | undefined,
    ): DraftAttachmentChatTarget | null => {
      const chatId = targetOverride?.chatId ?? tabId;
      if (!target || chatId === undefined) return null;
      const candidate = {
        projectId: target.projectId,
        worktreeId: target.worktreeId,
        chatId,
      };
      return isDraftAttachmentStagingTarget(candidate, {
        terminalMode: isTerminalMode,
        editing: editingState !== undefined,
      })
        ? candidate
        : null;
    },
    [editingState, isTerminalMode, tabId, targetOverride],
  );

  const handleImportAttachments = useCallback(async () => {
    if (filesGuestGate.interceptAttachment() || readOnly) return;
    const isCurrent = filesGuestGate.captureAccess();
    const attachmentTarget = targetOverride ?? selectedWorktree;
    if (!attachmentTarget) return;
    if (isWebCoreScope(attachmentTarget.projectId)) {
      attachWebCoreFiles(attachmentTarget, null, isCurrent);
      return;
    }
    const stagingTarget = draftStagingTargetFor(attachmentTarget);
    if (stagingTarget) {
      const canStage = captureDraftAttachmentTarget(stagingTarget, isCurrent);
      try {
        const staged = await stageDraftAttachments(
          stagingTarget,
          [],
          undefined,
          canStage,
        );
        addStagedDraftAttachments(stagingTarget, staged, canStage);
      } catch (error) {
        reportClientAppError(error, {
          source: 'chat_input.browse_attachments',
        });
        if (canStage()) showDraftPromotionProblem();
      }
      return;
    }
    const attachments = await importChatAttachments(
      attachmentTarget,
      [],
      undefined,
      isCurrent,
    );
    if (!isCurrent()) return;
    addPendingAttachmentsAndRefreshIndex(
      attachmentTarget,
      attachments,
      editingAddAttachmentsRef.current,
      targetOverride,
    );
  }, [
    attachWebCoreFiles,
    draftStagingTargetFor,
    filesGuestGate,
    readOnly,
    showDraftPromotionProblem,
    selectedWorktree,
    targetOverride,
  ]);

  useEffect(() => {
    const attachmentTarget =
      targetOverride ??
      (selectedWorktree && tabId
        ? {
            projectId: selectedWorktree.projectId,
            worktreeId: selectedWorktree.worktreeId,
            chatId: tabId,
          }
        : null);
    if (attachmentTarget === null) return undefined;

    const handler = (event: Event): void => {
      const detail: unknown = 'detail' in event ? event.detail : null;
      if (
        !canAttachFiles ||
        !isComposerVisible() ||
        !isChatAttachmentShortcutTarget(detail, attachmentTarget)
      ) {
        return;
      }
      void handleImportAttachments();
    };
    document.addEventListener(OPEN_CHAT_ATTACHMENTS_EVENT, handler);
    return (): void => {
      document.removeEventListener(OPEN_CHAT_ATTACHMENTS_EVENT, handler);
    };
  }, [
    canAttachFiles,
    handleImportAttachments,
    isComposerVisible,
    selectedWorktree,
    tabId,
    targetOverride,
  ]);

  const composerShortcutTarget = useMemo((): ComposerShortcutScope | null => {
    const scopeTarget = targetOverride ?? selectedWorktree;
    if (!scopeTarget || !tabId) {
      return null;
    }
    return {
      scope: 'chat',
      projectId: scopeTarget.projectId,
      worktreeId: scopeTarget.worktreeId,
      chatId: tabId,
    };
  }, [selectedWorktree, tabId, targetOverride]);
  const openModelPicker = useCallback((): void => {
    if (composerShortcutTarget) requestModelPickerOpen(composerShortcutTarget);
  }, [composerShortcutTarget]);

  useComposerActions(
    composerShortcutTarget,
    canChangePluginSelections
      ? { plugins: (): void => void openPluginsModal() }
      : {},
    !readOnly && editingState === undefined,
  );

  const holdToDictate = useHoldToDictate(voice, {
    blocked: speechModelPrompt.preparing,
    interceptStart: speechModelPrompt.interceptStart,
  });

  const handleCycleThinkingLevel = useCallback((): void => {
    cycleThinkingLevel(targetOverride);
  }, [cycleThinkingLevel, targetOverride]);

  const modelPickerOpenSignal = useComposerShortcutRequests({
    target: composerShortcutTarget,
    onCycleEffort: handleCycleThinkingLevel,
    ...(voiceSupported && voiceEnabledPref ? holdToDictate : {}),
    enabled:
      composerShortcutsEnabled &&
      !isTerminalMode &&
      !readOnly &&
      editingState === undefined,
  });

  const handleSelectIssue = useCallback(
    async (issue: IssueTrackerIssueSummary) => {
      const attachmentTarget = targetOverride ?? selectedWorktree;
      if (!attachmentTarget) return;
      await stageIssueAttachment(attachmentTarget, issue, (attachments) =>
        addPendingAttachmentsAndRefreshIndex(
          attachmentTarget,
          attachments,
          editingAddAttachmentsRef.current,
          targetOverride,
        ),
      );
    },
    [selectedWorktree, targetOverride],
  );

  const handlePaste = useCallback(
    (event: ClipboardEvent<HTMLDivElement>) => {
      if (interceptSecretPaste(event)) return;
      const items = event.clipboardData?.items;
      if (!items || !Array.from(items).some((item) => item.kind === 'file'))
        return;
      if (!canAttachFiles) {
        event.preventDefault();
        return;
      }
      if (filesGuestGate.interceptAttachment()) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (readOnly) return;
      const isCurrent = filesGuestGate.captureAccess();
      const attachmentTarget = targetOverride ?? selectedWorktree;
      if (!attachmentTarget) return;
      if (isWebCoreScope(attachmentTarget.projectId)) {
        event.preventDefault();
        attachWebCoreFiles(
          attachmentTarget,
          Array.from(items).flatMap((item) => item.getAsFile() ?? []),
          isCurrent,
        );
        return;
      }

      const filePaths: string[] = [];
      const blobFiles: File[] = [];
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (item.kind === 'file') {
          const file = item.getAsFile();
          if (!file) continue;
          if ('path' in file && typeof file.path === 'string' && file.path) {
            filePaths.push(file.path);
          } else {
            blobFiles.push(file);
          }
        }
      }
      if (filePaths.length === 0 && blobFiles.length === 0) return;

      event.preventDefault();

      const stagingTarget = draftStagingTargetFor(attachmentTarget);
      const canStage = stagingTarget
        ? captureDraftAttachmentTarget(stagingTarget, isCurrent)
        : isCurrent;
      void createClipboardAttachments(blobFiles, 'clipboard-image')
        .then((clipboardItems) =>
          !canStage()
            ? []
            : stagingTarget
              ? stageDraftAttachments(
                  stagingTarget,
                  filePaths,
                  clipboardItems,
                  canStage,
                )
              : importChatAttachments(
                  attachmentTarget,
                  filePaths,
                  clipboardItems,
                  isCurrent,
                ),
        )
        .then((attachments) => {
          if (stagingTarget) {
            addStagedDraftAttachments(stagingTarget, attachments, canStage);
            return;
          }
          if (!isCurrent()) return;
          addPendingAttachmentsAndRefreshIndex(
            attachmentTarget,
            attachments,
            editingAddAttachmentsRef.current,
            targetOverride,
          );
        })
        .catch((error: unknown) => {
          const reported = reportClientAppError(error, {
            source: 'chat_input.paste_attachments',
          });
          if (!canStage()) return;
          raiseChatFailure({
            source: 'chat-paste-attachments',
            message: ATTACHMENT_IMPORT_ERROR_MESSAGE,
            ...(reported === undefined ? {} : { caught: reported.error }),
          });
        });
    },
    [
      attachWebCoreFiles,
      draftStagingTargetFor,
      filesGuestGate,
      interceptSecretPaste,
      readOnly,
      raiseChatFailure,
      selectedWorktree,
      targetOverride,
    ],
  );

  const dropContainerRef = useRef<HTMLDivElement>(null);
  const selectedWorktreeRef = useRef(selectedWorktree);
  selectedWorktreeRef.current = selectedWorktree;
  const targetOverrideRef = useRef(targetOverride);
  targetOverrideRef.current = targetOverride;

  const fileDrop = useChatFileDrop({
    boxRef: dropContainerRef,
    rootRef: composerRootRef,
    enabled:
      canAttachFiles && (filesGuestGate.status !== 'signed-in' || !readOnly),
    ownBoxOnly: isEditingQueued,
    onDropFiles: (files): void => {
      if (filesGuestGate.interceptAttachment() || readOnly) return;
      const isCurrent = filesGuestGate.captureAccess();
      const wt = targetOverrideRef.current ?? selectedWorktreeRef.current;
      if (!wt) return;
      if (isWebCoreScope(wt.projectId)) {
        attachWebCoreFiles(wt, files, isCurrent);
        return;
      }

      const filePaths: string[] = [];
      const blobFiles: File[] = [];
      for (const file of files) {
        if ('path' in file && typeof file.path === 'string' && file.path) {
          filePaths.push(file.path);
        } else {
          blobFiles.push(file);
        }
      }

      const stagingTarget = draftStagingTargetFor(wt);
      const canStage = stagingTarget
        ? captureDraftAttachmentTarget(stagingTarget, isCurrent)
        : isCurrent;
      void createClipboardAttachments(blobFiles, 'dropped-file')
        .then((clipboardItems) =>
          !canStage()
            ? []
            : stagingTarget
              ? stageDraftAttachments(
                  stagingTarget,
                  filePaths,
                  clipboardItems,
                  canStage,
                )
              : importChatAttachments(wt, filePaths, clipboardItems, isCurrent),
        )
        .then((attachments) => {
          if (stagingTarget) {
            addStagedDraftAttachments(stagingTarget, attachments, canStage);
            return;
          }
          if (!isCurrent()) return;
          addPendingAttachmentsAndRefreshIndex(
            wt,
            attachments,
            editingAddAttachmentsRef.current,
            targetOverrideRef.current,
          );
        })
        .catch((error: unknown) => {
          const reported = reportClientAppError(error, {
            source: 'chat_input.drop_attachments',
          });
          if (!canStage()) return;
          raiseChatFailure({
            source: 'chat-drop-attachments',
            message: ATTACHMENT_IMPORT_ERROR_MESSAGE,
            ...(reported === undefined ? {} : { caught: reported.error }),
          });
        });
    },
  });

  const bottomRowRef = useRef<HTMLDivElement>(null);
  const [isCompact = false, chipsCompact = false] = useComposerWidthCompact(
    dropContainerRef,
    COMPOSER_COMPACT_BREAKPOINTS_REM,
    `${readOnly}:${tab?.id ?? ''}`,
  );

  const composerSideContentKey = [
    planReady ? 'plan-ready' : planMode ? 'plan' : '',
    showScheduledSendDraft && scheduledSendDraft
      ? `scheduled:${scheduledSendDraft.runAt}:${scheduleSendError ?? ''}`
      : '',
    isTerminalMode
      ? `terminal:${terminalModeError ?? ''}:${scriptTypeahead.hint ?? ''}`
      : '',
    chipsCompact ? 'compact' : '',
    roomMode
      ? `room:${roomComposer?.recipient ?? ''}:${
          roomComposer?.room.people.filter((person) => person.where === 'here')
            .length ?? 0
        }`
      : '',
  ].join('|');
  const composerHasSideChips =
    planMode ||
    planReady ||
    (showScheduledSendDraft && scheduledSendDraft !== null) ||
    isTerminalMode ||
    roomMode;
  const composerHoldsOneRow =
    !isEditingQueued &&
    !promptOpen &&
    pendingSelections.length === 0 &&
    pendingAttachments.length === 0 &&
    !effectivePluginSelections?.unresolvedCapabilities?.length;
  const composerInline = useOneLineComposer({
    boxRef: dropContainerRef,
    hasDraftText: serializedDraft.text.length > 0,
    allowed: composerHoldsOneRow && !voiceModeActive && !roomHasRowsAboveEditor,
    draftRevision: value,
    minTextWidth: composerHasSideChips
      ? CHAT_COMPOSER_MIN_TEXT_WIDTH_PX
      : undefined,
    sideContentKey: composerSideContentKey,
  });
  const statusRowRef = useRef<HTMLDivElement>(null);
  const claudeTuiChatsEnabled = useClaudeTuiChatsEnabled();
  const interfaceModeOptions =
    interfaceModeControl?.providerIsClaude && claudeTuiChatsEnabled
      ? resolveChatInterfaceModeOptions(interfaceModeControl)
      : undefined;
  useAnimatedComposerBox(
    dropContainerRef,
    `${String(readOnly)}:${tab?.id ?? ''}`,
  );

  const [composerDensity, setComposerDensity] =
    useState<ComposerDensity>('comfortable');
  useLayoutEffect(() => {
    const node = composerRootRef.current;
    const panel = findComposerDensityPanel(node);
    if (!panel || typeof ResizeObserver === 'undefined') {
      return undefined;
    }
    const applyHeight = (height: number): void => {
      setComposerDensity((prev) => resolveComposerDensity(height, prev));
    };
    applyHeight(panel.getBoundingClientRect().height);
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      applyHeight(entry.contentRect.height);
    });
    observer.observe(panel);
    return (): void => {
      observer.disconnect();
    };
  }, [readOnly, tab?.id]);

  const handleApprove = useCallback(() => {
    if (pendingExit && planReadOnlyHint === undefined) {
      void approvePlanExit(
        pendingExit.requestId,
        pairedComputerProjectId === undefined
          ? undefined
          : {
              projectId: pendingExit.projectId,
              worktreeId: pendingExit.worktreeId,
              chatId: pendingExit.chatId,
            },
      );
    }
  }, [pendingExit, approvePlanExit, planReadOnlyHint, pairedComputerProjectId]);

  const handleExplorePlan = useCallback(async (): Promise<void> => {
    if (
      !pendingExit ||
      !pendingExit.projectId ||
      !pendingExit.worktreeId ||
      !trackedPlanId
    ) {
      return;
    }
    const { projectId, worktreeId } = pendingExit;
    try {
      await openPendingPlanExit(
        {
          projectId,
          worktreeId,
          chatId: pendingExit.chatId,
          source: pendingExit.source,
          content: getPendingPlanText(pendingExit),
        },
        trackedPlanId,
      );
    } catch (error: unknown) {
      raiseActionFailure(
        chatFailurePlace({
          projectId,
          worktreeId,
          chatId: pendingExit.chatId,
        }),
        {
          source: 'chat-open-plan',
          message: "Couldn't open the plan.",
          ...failureDetails(error),
          retry: handleExplorePlan,
        },
      );
    }
  }, [pendingExit, trackedPlanId]);

  const focusEditorAfterPlanCardRef = useRef(false);
  const closePlanCard = useCallback((): void => {
    focusEditorAfterPlanCardRef.current = true;
    setClosedPlanRequestKey(planRequestKey);
  }, [planRequestKey]);
  const reopenPlanCard = useCallback((): void => {
    focusEditorAfterPlanCardRef.current = true;
    setClosedPlanRequestKey(null);
  }, []);
  const closeQuestionPrompt = useCallback((): void => {
    focusEditorAfterPlanCardRef.current = true;
    if (activeQuestion) setQuestionPromptClosed(activeQuestion.requestId, true);
  }, [activeQuestion]);
  const reopenQuestionPrompt = useCallback((): void => {
    focusEditorAfterPlanCardRef.current = true;
    if (activeQuestion)
      setQuestionPromptClosed(activeQuestion.requestId, false);
  }, [activeQuestion]);
  const takeQuestionText = useCallback((): string => {
    const { text } = serializeEditorValue(editor.children);
    if (!text.trim()) return '';
    resetEditor(editor);
    setValue(createEmptyValue());
    if (tabId) useChatStore.getState().clearTabDraft(tabId);
    return text;
  }, [editor, tabId]);
  useEffect(() => {
    const chatId = tab?.id;
    if (!composerProjectId || !composerWorktreeId || !chatId) return undefined;
    const revealTarget = {
      projectId: composerProjectId,
      worktreeId: composerWorktreeId,
      chatId,
    };
    const reveal = (): void => {
      reopenQuestionPrompt();
      reopenPlanCard();
    };
    if (activeQuestion && consumeChatPanelReveal(revealTarget)) reveal();
    return subscribeChatPanelReveal((target): void => {
      if (
        target.projectId !== revealTarget.projectId ||
        target.worktreeId !== revealTarget.worktreeId ||
        target.chatId !== revealTarget.chatId
      )
        return;
      consumeChatPanelReveal(target);
      reveal();
    });
  }, [
    composerProjectId,
    composerWorktreeId,
    tab?.id,
    activeQuestion,
    reopenQuestionPrompt,
    reopenPlanCard,
  ]);
  useEffect(() => {
    if (!focusEditorAfterPlanCardRef.current) return;
    focusEditorAfterPlanCardRef.current = false;
    focusEditor(editor);
  }, [planCardOpen, questionPromptOpen, editor]);
  useRefocusAfterPromptClose(planCardOpen || questionPromptOpen, {
    rootRef: composerRootRef,
    focusEditor: (): void => focusEditor(editor),
    canFocus: isComposerVisible,
  });

  const promptFocusKey = questionPromptOpen
    ? `question:${activeQuestion?.requestId ?? ''}:${questionPrompt.prompt.step}`
    : planCardOpen
      ? `plan:${planRequestKey ?? ''}`
      : null;
  const promptFocusesEditor =
    !questionPromptOpen || questionPrompt.prompt.kind !== 'field';
  useEffect(() => {
    if (promptFocusKey === null || !promptFocusesEditor) return;
    const frame = requestAnimationFrame(() => {
      if (!isComposerVisible()) return;
      if (!isTypingOutside(composerRootRef.current)) focusEditor(editor);
    });
    return (): void => cancelAnimationFrame(frame);
  }, [promptFocusKey, promptFocusesEditor, editor, isComposerVisible]);

  const planReviewClosed =
    trackedPlanReviewStatus !== undefined &&
    trackedPlanReviewStatus !== 'pending';
  const {
    planImplementation: planImplementationAllowed,
    planPipeline: planPipelineAllowed,
  } = deriveChatWorkflowCapabilities({
    resolvedProvider:
      pendingExit?.source ??
      (typeof pendingExit?.toolInput.source === 'string'
        ? pendingExit.toolInput.source
        : 'claude'),
    interfaceMode: tab?.interfaceMode ?? 'canopy',
    target: 'worktree',
    capabilities: scopeCapabilities,
  });
  const planImplementEnabled = !planReviewClosed && planImplementationAllowed;
  const planApprovalOptions: readonly PlanApprovalOption[] = [
    {
      label: planImplementationAllowed
        ? 'Yes, implement this plan'
        : 'Implementation unavailable',
      onSelect: handleApprove,
      disabled: !planImplementEnabled,
      testId: 'chat-plan-implement',
    },
    ...(planPipelineAllowed
      ? [
          {
            label: 'Run it as a workflow',
            onSelect: (): void => setPipelineModalOpen(true),
            disabled: planReviewClosed,
            testId: 'chat-plan-pipeline',
          },
        ]
      : []),
  ];

  const planPipelineWatcher = usePipelineRunWatcher(
    pendingExit?.projectId && pendingExit?.worktreeId
      ? {
          projectId: pendingExit.projectId,
          worktreeId: pendingExit.worktreeId,
        }
      : null,
  );

  const planWorkflowChatId = pendingExitChatId ?? tabId;
  useEffect(() => {
    if (
      !planPipelineAllowed ||
      !pendingExitProjectId ||
      !pendingExitWorktreeId ||
      !planWorkflowChatId
    ) {
      return undefined;
    }
    const target = {
      projectId: pendingExitProjectId,
      worktreeId: pendingExitWorktreeId,
      chatId: planWorkflowChatId,
    };
    const take = (): void => {
      if (takePlanWorkflowRequest(target)) setPipelineModalOpen(true);
    };
    take();
    return subscribePlanWorkflowRequests(take);
  }, [
    planPipelineAllowed,
    pendingExitProjectId,
    pendingExitWorktreeId,
    planWorkflowChatId,
  ]);

  const handlePipelineRun = useCallback(
    async (
      _pipelineId: string,
      pipeline: PipelineData,
      inputs: Record<string, string> | undefined,
      selectedRepoId: string | undefined,
      pluginCollectionContext: PipelinePluginCollectionContext,
    ): Promise<void> => {
      if (!pendingExit || !planPipelineAllowed) return;

      const planText = getPendingPlanText(pendingExit);

      let cwd = '';
      if (pendingExit.projectId && pendingExit.worktreeId) {
        cwd = await window.api.getWorktreePath({
          projectId: pendingExit.projectId,
          worktreeId: pendingExit.worktreeId,
          repoId: selectedRepoId,
        });
      }

      setPipelineRunning(true);
      setPipelineRunError(null);

      let result: { success: boolean; error?: string; data?: { id?: string } };
      try {
        const appAdvisorPipelineWatchers =
          planPipelineWatcher.appAdvisorPipelineWatchers();
        result = await window.pipelines.execute(pipeline.content, {
          cwd,
          pipelineId: pipeline.info.id,
          pipelineFilePath:
            pipeline.info.source === 'project'
              ? pipeline.info.filePath
              : undefined,
          repoPath: pipeline.info.source === 'project' && cwd ? cwd : undefined,
          projectId: pendingExit.projectId,
          worktreeId: pendingExit.worktreeId,
          chatId: pendingExit.chatId,
          planId: trackedPlanId,
          eventName: 'plan_ready',
          eventData: {
            plan_ready: { plan_text: planText },
          },
          ...(inputs && Object.keys(inputs).length > 0 ? { inputs } : {}),
          pluginCollectionPreferences: pluginCollectionContext.preferences,
          ...(pluginCollectionContext.modelAliasPreferences
            ? {
                modelAliasPreferences:
                  pluginCollectionContext.modelAliasPreferences,
              }
            : {}),
          modelConfig: pluginCollectionContext.modelConfig,
          ...(appAdvisorPipelineWatchers ? { appAdvisorPipelineWatchers } : {}),
          ...(pluginCollectionContext.pipelinePreferenceLocator
            ? {
                pipelinePreferenceLocator:
                  pluginCollectionContext.pipelinePreferenceLocator,
              }
            : {}),
          ...(pipeline.info.source === 'shared' &&
          pipeline.info.serverId &&
          pipeline.info.remoteId
            ? {
                sharedPipeline: {
                  serverId: pipeline.info.serverId,
                  remoteId: pipeline.info.remoteId,
                },
              }
            : {}),
        });
      } catch (err: unknown) {
        setPipelineRunning(false);
        setPipelineRunError(extractIpcErrorMessage(err));
        return;
      }

      if (!result.success) {
        setPipelineRunning(false);
        setPipelineRunError(result.error ?? 'Workflow execution failed');
        return;
      }

      planPipelineWatcher.reset();
      try {
        await dismissPlanForPipeline(pendingExit.requestId);
      } finally {
        setPipelineModalOpen(false);
        setPipelineRunning(false);
      }
    },
    [
      pendingExit,
      trackedPlanId,
      dismissPlanForPipeline,
      planPipelineWatcher,
      planPipelineAllowed,
    ],
  );

  const handleSelectCommand = useCallback(
    (
      cmd: SlashCommandData,
      pick?: ComposerMenuPick,
    ): Promise<ComposerMenuCommandOutcome> | undefined => {
      const insertSelection = (selected: typeof cmd): boolean => {
        if (!composerMenu.consumeTrigger()) return false;
        Transforms.insertText(editor, getSlashCommandInsertText(selected));
        return true;
      };
      if (
        ('disabledReason' in cmd && cmd.disabledReason !== undefined) ||
        readOnly
      )
        return undefined;
      const action = getComposerAction(cmd);
      if (action) {
        const handlers: ComposerActionHandlers = {
          ...(canChangePluginSelections
            ? {
                plugins: (): void => {
                  void openPluginsModal();
                },
              }
            : {}),
          ...(canAttachFiles
            ? {
                attach: (): void => {
                  void handleImportAttachments();
                },
              }
            : {}),
          model: openModelPicker,
          ...(scopeCapabilities.chatThinkingLevel === true
            ? { thinking: handleCycleThinkingLevel }
            : {}),
          ...(pendingExit && planPipelineAllowed
            ? { pipeline: () => setPipelineModalOpen(true) }
            : {}),
          ...(canUsePlanMode
            ? { plan: () => togglePlanMode(targetOverride) }
            : {}),
          ...(supportsFastMode ? { fast: cycleSpeedFromMenu } : {}),
          ...(showScheduleControls
            ? { schedule: () => setScheduleModalOpen(true) }
            : {}),
        };
        runComposerAction(action, {
          controller: composerMenu,
          handlers,
          syncDraft: syncEditorValue,
          onUnavailable: () =>
            raiseChatFailure({
              source: 'chat-composer-action',
              message: "This action isn't available in this chat.",
            }),
        });
        return undefined;
      }
      const insertDiscovered = (): void => {
        insertSelection(cmd);
        syncEditorValue();
        focusEditor(editor);
      };

      if (!inventoryRowNeedsResolution(cmd)) {
        insertDiscovered();
        return undefined;
      }

      const entry = cmd.inventoryEntry;
      const reportEnableFailure = (status: string): void =>
        reportRendererConsoleError('Composer menu could not enable a command', {
          status,
          menuDismissed: pick?.signal.aborted ?? false,
          ...(entry ? { entryId: entry.id } : {}),
          ...(slashCommandTarget
            ? {
                projectId: slashCommandTarget.projectId,
                worktreeId: slashCommandTarget.worktreeId,
              }
            : {}),
          ...(tab ? { chatId: tab.id } : {}),
        });
      if (!entry || !slashCommandTarget || !tab || !inventoryProviderType) {
        reportEnableFailure('unavailable');
        return Promise.resolve('unavailable');
      }
      const target = slashCommandTarget;
      const providerType = inventoryProviderType;

      let inserted = false;
      const enableAndInsert = async (): Promise<ComposerMenuCommandOutcome> => {
        const projectPath = await window.api
          .getWorktreePath({
            projectId: target.projectId,
            worktreeId: target.worktreeId,
            repoId: selectedRepoId,
          })
          .catch((): string => '');
        const outcome = await runInventorySelection({
          entry,
          providerType,
          currentSelections:
            effectivePluginSelections ?? createEmptySelections(),
          ...(tabDisabledGlobalPluginSelections
            ? { chatTombstones: tabDisabledGlobalPluginSelections }
            : {}),
          ...(projectPath ? { projectPath } : {}),
          deps: {
            prepareCodexCompatibilityPlugin: (marketplaceId, pluginName) =>
              window.plugins.prepareCodexCompatibilityPlugin(
                marketplaceId,
                pluginName,
              ),
            resolveSelection: (request) =>
              window.invocableInventory.resolveSelection(request),
            applySelections: (next) =>
              saveMenuPluginSelections(
                useChatStore.getState,
                {
                  projectId: target.projectId,
                  worktreeId: target.worktreeId,
                  chatId: tab.id,
                },
                stripAgentOnlyChatPluginSelections(
                  next,
                  agentPluginSelections,
                  pluginSelections,
                ),
              ),
            insertResolvedText: (insertText) => {
              if (pick?.signal.aborted) return;
              if (!insertSelection({ ...cmd, insertText })) return;
              inserted = true;
              syncEditorValue();
              focusEditor(editor);
            },
            onError: () => undefined,
            refreshInventory: () => {
              void invocableInventory.refresh();
            },
          },
        });
        if (outcome !== 'inserted') {
          if (outcome !== 'save-failed') reportEnableFailure(outcome);
          return 'failed';
        }
        return inserted ? 'done' : 'skipped';
      };
      return enableAndInsert();
    },
    [
      readOnly,
      composerMenu,
      openPluginsModal,
      handleImportAttachments,
      openModelPicker,
      handleCycleThinkingLevel,
      canUsePlanMode,
      togglePlanMode,
      supportsFastMode,
      cycleSpeedFromMenu,
      showScheduleControls,
      planPipelineAllowed,
      pendingExit,
      raiseChatFailure,
      editor,
      inventoryProviderType,
      effectivePluginSelections,
      invocableInventory,
      agentPluginSelections,
      pluginSelections,
      slashCommandTarget,
      syncEditorValue,
      selectedRepoId,
      tabDisabledGlobalPluginSelections,
      tab,
      targetOverride,
    ],
  );

  const handleCommandSelect = useCallback(
    (
      cmd: SlashCommandData,
      pick: ComposerMenuPick,
    ): Promise<ComposerMenuCommandOutcome> | undefined =>
      handleSelectCommand(cmd, pick),
    [handleSelectCommand],
  );

  const confirmComposerTurn = composerTurn.confirmTurn;
  const handleCheckStatus = useCallback(
    (): Promise<StuckAgentCheckResult> =>
      checkChatStatus({
        confirmTurn: confirmComposerTurn,
        verifyStreamingTabs,
      }),
    [confirmComposerTurn, verifyStreamingTabs],
  );

  const defaultPlaceholder = isAccountHarness
    ? 'Send a message'
    : (hostPlaceholder ?? chatPlaceholder);
  const promptSuggestion = offeredPromptSuggestion({
    suggestion: promptSuggestionEntry?.suggestion,
    dismissed: promptSuggestionEntry?.dismissed ?? false,
    latestUserMessageId,
    draftEmpty:
      serializedDraft.text.length === 0 &&
      serializedDraft.fileReferences.length === 0 &&
      pendingAttachments.length === 0,
    showsDefaultPlaceholder:
      !voiceRecording &&
      voice.state === 'idle' &&
      !questionPromptOpen &&
      !planCardOpen &&
      !isEditingQueued &&
      !isTerminalMode &&
      !pendingExit &&
      !approvalPending &&
      !roomMode &&
      !isStreaming &&
      !readOnly &&
      !sandbox,
    hasQueuedMessages: (tab?.queuedMessageCount ?? 0) > 0,
  });

  const promptStashOn = useLabsExperimentEnabled(PROMPT_STASH_EXPERIMENT_ID);
  const stashCloudChat =
    tabId !== undefined &&
    (isWebCoreScope(tabId) ||
      isWebCoreScope((targetOverride ?? selectedWorktree)?.projectId ?? ''));
  const stashAssistantChat =
    autoRoutingProjectId === APP_ADVISOR_PROJECT_ID ||
    autoRoutingProjectId === PIPELINE_EDITOR_PROJECT_ID ||
    autoRoutingProjectId === PLAN_EXPLORE_CHAT_PROJECT_ID ||
    autoRoutingProjectId === CODE_REVIEW_CHAT_PROJECT_ID;
  const stashChatId =
    promptStashOn &&
    !isEditingQueued &&
    !readOnly &&
    !isTerminalMode &&
    !stashCloudChat &&
    !stashAssistantChat &&
    !sandbox
      ? tabId
      : undefined;
  const stashChord = usePromptStashShortcut();
  const stashChordLabel =
    stashChord === null
      ? null
      : formatAcceleratorForDisplay(stashChord, rendererShortcutPlatform());
  const storedStashEntries = usePromptStash(stashChatId);
  const [stashMenuOpen, setStashMenuOpen] = useState(false);
  const [stashNotice, setStashNotice] = useState<
    | { readonly kind: 'saved' | 'failed'; readonly text: string }
    | { readonly kind: 'deleted'; readonly entryId: string }
    | null
  >(null);
  const pendingStashDelete =
    stashNotice?.kind === 'deleted' ? stashNotice.entryId : null;
  const stashEntries = useMemo(
    () =>
      pendingStashDelete === null
        ? storedStashEntries
        : storedStashEntries.filter((entry) => entry.id !== pendingStashDelete),
    [storedStashEntries, pendingStashDelete],
  );
  const stashDeleteUndoneRef = useRef<string | null>(null);
  useEffect(() => {
    if (stashNotice?.kind !== 'deleted' || stashChatId === undefined)
      return undefined;
    const { entryId } = stashNotice;
    const chatId = stashChatId;
    return (): void => {
      if (stashDeleteUndoneRef.current === entryId) {
        stashDeleteUndoneRef.current = null;
        return;
      }
      deletePromptStashEntry(chatId, entryId);
    };
  }, [stashNotice, stashChatId]);
  const stashMenuShown = stashMenuOpen && stashEntries.length > 0;
  const stashMenuEntries = useMemo(
    () =>
      stashMenuShown
        ? stashEntries.map((entry) => ({
            id: entry.id,
            preview: promptStashPreview(entry),
            savedAt: entry.savedAt,
          }))
        : [],
    [stashMenuShown, stashEntries],
  );
  useEffect(() => {
    setStashMenuOpen(false);
    setStashNotice(null);
  }, [stashChatId]);
  const composerHasText = serializedDraft.text.trim().length > 0;
  useEffect(() => {
    if (composerHasText)
      setStashNotice((current) =>
        current !== null && current.kind !== 'failed' ? null : current,
      );
  }, [composerHasText]);
  const roomActive = roomComposer !== null;
  useEffect(() => {
    if (roomActive) setStashMenuOpen(false);
  }, [roomActive]);
  useEffect(() => {
    if (stashEntries.length === 0) setStashMenuOpen(false);
  }, [stashEntries.length]);
  const stashTarget =
    targetOverride ??
    (selectedWorktree && tabId
      ? { ...selectedWorktree, chatId: tabId }
      : undefined);

  const stashChatStateRefusal = (): string | null => {
    if (messageHistoryNavigationRef.current?.tabId === stashChatId)
      return 'Return to your draft to stash or restore one.';
    if (voiceRecording) return STASH_DICTATION_REFUSAL;
    if (questionPromptOpen)
      return 'Answer or dismiss the question to stash or restore a draft.';
    if (roomComposer !== null) return STASH_LIVE_SHARE_REFUSAL;
    if (attachedQuote !== undefined) return STASH_QUOTE_REFUSAL;
    if (composerContextProject !== undefined)
      return 'Remove the project context to stash or restore a draft.';
    if (tab?.scheduledSendDraft !== undefined)
      return 'Clear the scheduled send to stash or restore a draft.';
    if (tab?.pendingRevertAttachmentPath !== undefined)
      return 'Send or remove the revert summary to stash or restore a draft.';
    return null;
  };

  const stashRowShown =
    stashChatId !== undefined &&
    (!composerMenu.open ||
      (composerMenu.origin === 'toolbar' && composerMenu.query === ''));
  const stashRowContent =
    serializedDraft.text.trim().length > 0 ||
    serializedDraft.fileReferences.length > 0
      ? 'draft'
      : pendingAttachments.length > 0 || pendingSelections.length > 0
        ? 'other'
        : 'empty';

  const composerIsEmpty = (): boolean => {
    const { text, fileReferences } = serializeEditorValue(editor.children);
    return (
      text.trim().length === 0 &&
      fileReferences.length === 0 &&
      pendingAttachments.length === 0 &&
      pendingSelections.length === 0
    );
  };

  const restoreStashedDraft = (entryId: string): void => {
    if (stashChatId === undefined) return;
    const refusal = stashChatStateRefusal();
    if (refusal !== null) {
      setStashMenuOpen(false);
      setStashNotice({ kind: 'failed', text: refusal });
      return;
    }
    if (!composerIsEmpty()) {
      setStashMenuOpen(false);
      setStashNotice({
        kind: 'failed',
        text: 'Clear the composer to restore a stashed draft.',
      });
      return;
    }
    const entry = readPromptStash(stashChatId).find(
      (candidate) => candidate.id === entryId,
    );
    if (!entry) return;
    if (putDraftInComposer(stashChatId, entry.content))
      takePromptStashEntry(stashChatId, entryId);
    else
      setStashNotice({
        kind: 'failed',
        text: "The draft is back in the composer and still stashed: it couldn't be saved as this chat's draft.",
      });
  };

  const putDraftInComposer = (
    chatId: string,
    content: readonly Descendant[],
  ): boolean => {
    const state = useChatStore.getState();
    restoreEditorContent(editor, structuredClone([...content]));
    const restored = structuredClone(editor.children);
    setValue(restored);
    const stored = isRemoteWindow() || state.commitTabDraft(chatId, restored);
    if (stored) loadedDraft.current = restored;
    Transforms.select(editor, Editor.end(editor, []));
    focusEditor(editor);
    return stored;
  };

  const stashFailureCopy: Record<
    Exclude<PromptStashResult, 'stashed' | 'empty'>,
    string
  > = {
    full: 'This chat has 50 stashed drafts. Delete one to stash another.',
    'too-large':
      'This draft is too large to stash. It is still in the composer.',
    failed: "Couldn't stash the draft. It is still in the composer.",
  };

  const restoreFromStash = (): void => {
    const refusal = stashChatStateRefusal();
    if (refusal !== null) {
      setStashNotice({ kind: 'failed', text: refusal });
      return;
    }
    const [only] = stashEntries;
    setStashNotice(null);
    if (stashEntries.length === 1 && only) restoreStashedDraft(only.id);
    else if (stashEntries.length > 1) setStashMenuOpen(true);
  };

  const stashDraft = (): void => {
    if (stashChatId === undefined) return;
    const refusal = stashChatStateRefusal();
    if (refusal !== null) {
      setStashNotice({ kind: 'failed', text: refusal });
      return;
    }
    if (hasOwnedDraft(stashChatId)) {
      setStashNotice({
        kind: 'failed',
        text: "A dictated, sent or returned message can't be stashed. Send it or clear it first.",
      });
      return;
    }
    if (pendingAttachments.length > 0 || pendingSelections.length > 0) {
      setStashNotice({
        kind: 'failed',
        text: 'Stashing keeps text and @ mentions only. Send or remove the attached files and code selections first.',
      });
      return;
    }
    if (pendingStashDelete !== null)
      deletePromptStashEntry(stashChatId, pendingStashDelete);
    const result = stashPrompt(
      stashChatId,
      structuredClone(editor.children),
      stashTarget
        ? promptStashScope(stashTarget.projectId, stashTarget.worktreeId)
        : undefined,
    );
    if (result === 'empty') return;
    if (result !== 'stashed') {
      setStashNotice({ kind: 'failed', text: stashFailureCopy[result] });
      return;
    }
    setStashNotice({
      kind: 'saved',
      text:
        stashChordLabel === null
          ? 'Draft stashed.'
          : `Draft stashed. Press ${stashChordLabel} in an empty composer to bring it back.`,
    });
    const state = useChatStore.getState();
    resetEditor(editor);
    setValue(createEmptyValue());
    state.clearTabDraft(stashChatId);
    focusEditor(editor);
  };

  const handleStashShortcut = (): void => {
    if (composerIsEmpty()) restoreFromStash();
    else stashDraft();
  };

  const handleStashShortcutRef = useRef(handleStashShortcut);
  handleStashShortcutRef.current = handleStashShortcut;
  useEffect(() => {
    if (stashChatId === undefined) return undefined;
    const handler = (event: Event): void => {
      const detail: unknown =
        event instanceof CustomEvent ? event.detail : null;
      if (
        event.defaultPrevented ||
        typeof detail !== 'object' ||
        detail === null ||
        !('chatId' in detail) ||
        detail.chatId !== stashChatId ||
        !isComposerVisible()
      )
        return;
      event.preventDefault();
      window.setTimeout(() => {
        if (isComposerVisible()) handleStashShortcutRef.current();
      }, 0);
    };
    document.addEventListener(PROMPT_STASH_EVENT, handler);
    return (): void => {
      document.removeEventListener(PROMPT_STASH_EVENT, handler);
    };
  }, [isComposerVisible, stashChatId]);

  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (
      e.key === 'Enter' &&
      e.repeat &&
      !e.nativeEvent.isComposing &&
      (!e.shiftKey || e.metaKey || e.ctrlKey)
    ) {
      e.preventDefault();
      return;
    }
    if (roomComposer?.mention.onKeyDown(e)) return;
    if (scriptTypeahead.handleKeyDown(e)) return;
    if (composerMenu.handleKeyDown(e)) return;
    const suggestionAction = promptSuggestionKeyAction(
      {
        key: e.key,
        shiftKey: e.shiftKey,
        altKey: e.altKey,
        metaKey: e.metaKey,
        ctrlKey: e.ctrlKey,
        isComposing: e.nativeEvent.isComposing,
      },
      promptSuggestion !== null && promptSuggestionTarget !== null,
    );
    if (suggestionAction === 'accept' && promptSuggestion !== null) {
      e.preventDefault();
      dictationInputModeRef.current = 'typed';
      Transforms.insertText(editor, promptSuggestion);
      return;
    }
    if (suggestionAction === 'dismiss' && promptSuggestionTarget !== null) {
      e.preventDefault();
      usePromptSuggestionStore.getState().dismiss(promptSuggestionTarget);
      return;
    }
    if (e.key === 'Escape' && voice.state !== 'idle') {
      e.preventDefault();
      dictationInputModeRef.current = 'typed';
      void voice.cancel();
      return;
    }
    if (e.key.length === 1 || e.key === 'Backspace' || e.key === 'Delete') {
      dictationInputModeRef.current = 'typed';
    }

    if (
      stashChatId !== undefined &&
      isPromptStashShortcutEvent(
        {
          code: e.code,
          key: e.key,
          metaKey: e.metaKey,
          ctrlKey: e.ctrlKey,
          altKey: e.altKey,
          shiftKey: e.shiftKey,
          isComposing: e.nativeEvent.isComposing,
          altGraph: e.getModifierState('AltGraph'),
        },
        stashChord,
        rendererShortcutPlatform(),
      )
    ) {
      e.preventDefault();
      if (e.repeat) return;
      if (composerMenu.open) composerMenu.onOpenChange(false);
      handleStashShortcut();
      return;
    }

    if (!isEditingQueued && handleMessageHistoryKeyDown(e)) return;

    if (
      isStreaming &&
      !isEditingQueued &&
      !sendSchedules &&
      runningTurnOtherWay !== null &&
      matchesShortcut(
        {
          key: e.key,
          shiftKey: e.shiftKey,
          altKey: e.altKey,
          metaKey: e.metaKey,
          ctrlKey: e.ctrlKey,
          isComposing: e.nativeEvent.isComposing,
        },
        'send-message-other-way',
      )
    ) {
      e.preventDefault();
      handleSendOtherWay();
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.metaKey) {
      e.preventDefault();
      handleSend();
    }
    if (
      !isEditingQueued &&
      pendingExit &&
      planImplementEnabled &&
      isShortcutEvent(
        {
          key: e.key,
          shiftKey: e.shiftKey,
          altKey: e.altKey,
          metaKey: e.metaKey,
          ctrlKey: e.ctrlKey,
          isComposing: e.nativeEvent.isComposing,
        },
        'Enter',
        { shift: true },
      )
    ) {
      e.preventDefault();
      handleApprove();
    }
  };

  const handleStartNewSession = useCallback((): void => {
    setHandoffError(null);
    setHandoffRepair(null);
    void handleStaleSessionStartNew().catch((err: unknown) => {
      setHandoffError(
        err instanceof Error ? err.message : 'Failed to start new session',
      );
    });
  }, [handleStaleSessionStartNew]);

  const runHandOffSession = useCallback(
    (useDefaultModel: boolean): void => {
      if (handoffLoading) {
        return;
      }

      setHandoffLoading(true);
      setHandoffUsingDefault(useDefaultModel);
      setHandoffError(null);
      void handleStaleSessionHandOff(
        useDefaultModel ? { useDefaultModel: true } : undefined,
      )
        .then(() => {
          setHandoffRepair(null);
        })
        .catch((err: unknown) => {
          if (err instanceof HandoffModelUnavailableError) {
            setHandoffRepair({ tabId, unavailable: err.unavailable });
            return;
          }
          setHandoffRepair(null);
          setHandoffError(
            err instanceof Error
              ? err.message
              : 'Failed to create handoff summary',
          );
        })
        .finally(() => {
          setHandoffLoading(false);
        });
    },
    [handoffLoading, handleStaleSessionHandOff, tabId],
  );
  const handleHandOffSession = useCallback(
    (): void => runHandOffSession(false),
    [runHandOffSession],
  );
  const handleHandOffSessionWithDefault = useCallback(
    (): void => runHandOffSession(true),
    [runHandOffSession],
  );
  const clearHandoffRepair = useCallback((): void => {
    setHandoffRepair(null);
  }, []);

  const expandedEditorContainerClassName =
    expandedComposerEditorContainerClassName(composerDensity);
  const slateContainerClassName = expandedEditorContainerClassName;

  const renderVoiceModeButton = (primary: boolean): JSX.Element | null =>
    voiceMode !== null ? (
      <ComposerVoiceModeButton
        voiceMode={voiceMode}
        disabled={isTerminalMode || sandbox}
        primary={primary}
      />
    ) : null;
  const renderVoiceButton = (): JSX.Element | null =>
    voiceAvailable || voiceMode !== null ? (
      <div className="flex shrink-0 items-center">
        {renderDictationButton()}
        {renderVoiceModeButton(false)}
      </div>
    ) : null;
  const renderDictationButton = (): JSX.Element | null =>
    voiceAvailable ? (
      <VoiceInputButton
        state={voice.state}
        error={voice.error}
        onStart={(): void => {
          if (!speechModelPrompt.interceptStart()) void voice.start();
        }}
        onStop={(): void => void voice.stop()}
        disabled={isTerminalMode || sandbox}
        shortcut={DICTATION_SHORTCUT_LABEL}
        preparing={speechModelPrompt.preparing}
      />
    ) : null;

  /* eslint-disable shadcn/require-static-classes -- Preserve the existing terminal and prompt recipes in the shared shell. */
  const shellDecoration = isTerminalMode
    ? terminalModeError === null
      ? TERMINAL_MODE_SHELL_CLASS
      : TERMINAL_MODE_ERROR_SHELL_CLASS
    : '';
  const containerClasses = promptOpen
    ? `${shellDecoration}${shellDecoration ? ' ' : ''}${PLAN_APPROVAL_BOX_CLASS}`
    : shellDecoration;
  /* eslint-enable shadcn/require-static-classes */

  const resumeFailedMessage = useChatStore((state) => {
    if (!sessionChatTarget || effectiveProviderType !== 'antigravity')
      return undefined;
    const messages = state.worktreeChats[
      `${sessionChatTarget.projectId}/${sessionChatTarget.worktreeId}`
    ]?.tabs.find(
      (candidate) => candidate.id === sessionChatTarget.chatId,
    )?.messages;
    if (!messages) return undefined;
    const index = resumeFailureUserIndex(messages, (message) =>
      message.blocks.flatMap((block) =>
        block.type === 'text' ? [block.sessionResumeFailure] : [],
      ),
    );
    return index === undefined ? undefined : messages[index];
  });
  const createResumeRecoveryChat = (): void => {
    const target = targetOverride ?? selectedWorktree;
    if (!target || !tab || !resumeFailedMessage || isStreaming) return;
    const text = resumeFailedMessage.blocks
      .flatMap((block) => (block.type === 'text' ? [block.text] : []))
      .join('\n');
    const saveDraft = (chatId: string): void =>
      useChatStore
        .getState()
        .saveTabDraft(chatId, [{ type: 'paragraph', children: [{ text }] }]);
    if (isPairedComputerId(target.projectId)) {
      void createPairedChat(target, (arrived) => saveDraft(arrived.id));
      return;
    }
    const id = crypto.randomUUID();
    createTab({
      ...target,
      id,
      model: tab.model,
      modelExplicitlyChosen: true,
      thinkingLevel: tab.thinkingLevel,
      modelConfig: tab.modelConfig,
      pluginSelections: tab.pluginSelections,
      selectedRepoId: tab.selectedRepoId,
    });
    saveDraft(id);
  };

  const startNewSessionButton = (
    <NoticeButton
      data-testid="read-only-start-new-session"
      onClick={handleStartNewSession}
      disabled={handoffLoading}
    >
      Start new session
    </NoticeButton>
  );
  const handOffSessionButton = (
    <NoticeButton
      data-testid="read-only-hand-off-session"
      onClick={handleHandOffSession}
      disabled={handoffLoading}
    >
      {handoffLoading && !handoffUsingDefault
        ? 'Handing off…'
        : 'Hand off session'}
    </NoticeButton>
  );
  const readOnlySessionActions = (
    <>
      {startNewSessionButton}
      {handOffSessionButton}
    </>
  );

  const hintActivity = useComposerHintActivity(
    composerRootRef,
    composerShortcutsEnabled && !isEditingQueued && !readOnly,
  );
  const hint = usePlanModeSuggestion({
    suggestionsClaimApi: useSuggestionsClaimApi(),
    text: serializedDraft.text,
    draftKey: `chat:${composerProjectId}:${composerWorktreeId}:${tabId}:${hintDraftSession}`,
    activationKey: effectiveProviderType,
    planMode,
    planAvailable: canUsePlanMode && !readOnly && !promptOpen,
    planReadOnly: isAccountHarness,
    pipelineMode: isTerminalMode,
    ...hintActivity,
    store: getPlanModeHintStore(),
    onEnablePlanMode: () => {
      if (!tabId) return false;
      const current = useChatStore.getState();
      const currentTab = current.worktreeChats[
        `${composerProjectId}/${composerWorktreeId}`
      ]?.tabs.find((candidate) => candidate.id === tabId);
      if (
        !currentTab ||
        resolveEffectiveProviderType(
          currentTab.model,
          currentTab.providerType,
        ) !== effectiveProviderType
      )
        return false;
      if (currentTab.planMode) return true;
      if (!composerProjectId || !composerWorktreeId) return false;
      return new Promise<boolean>((resolve) =>
        current.togglePlanMode(
          {
            projectId: composerProjectId,
            worktreeId: composerWorktreeId,
            chatId: tabId,
          },
          resolve,
        ),
      );
    },
    focusComposer: () => focusEditor(editor),
    onShown: () => trackPlanModeHintAction('shown', 'chat'),
    onAccepted: () => trackPlanModeHintAction('accepted', 'chat'),
    onDismissed: () => trackPlanModeHintAction('dismissed', 'chat'),
  });
  const starPromptStore = isAppAdvisorComposer
    ? null
    : getGitHubStarPromptStore();
  const starLogin = useGitHubStarPromptLogin(starPromptStore);
  const starPrompt = useGitHubStarPrompt({
    store: starPromptStore,
    repository: getBrandSourceRepository(),
    starLogin,
    active: hintActivity.active && !isTerminalMode,
    turnActive: isStreaming,
    focusComposer: () => focusEditor(editor),
    onShown: () => trackGitHubStarPromptAction('shown'),
    onStarred: () => trackGitHubStarPromptAction('starred'),
    onOpened: ({ fallback }) =>
      trackGitHubStarPromptAction('opened', { fallback }),
    onDismissed: () => trackGitHubStarPromptAction('dismissed'),
  });
  const composerSuspended = useComposerNoticeSuspended();
  const chatStateTarget = targetOverride ?? selectedWorktree;
  const chatStateNotices =
    !composerSuspended && chatStateTarget ? (
      <ChatStateNotices
        projectId={chatStateTarget.projectId}
        worktreeId={chatStateTarget.worktreeId}
        {...(tabId !== undefined ? { chatId: tabId } : {})}
      />
    ) : null;
  if (readOnly) {
    return (
      <div
        ref={attachComposerRoot}
        data-chat-composer-root
        data-chat-composer-tab-id={tabId}
        className="relative z-30 mx-auto w-full max-w-[var(--chat-composer-shell-width)] chat-width-transition shrink-0 px-4 pb-4 pt-2"
      >
        <ComposerNoticeStack data-testid="chat-input-notices">
          {chatStateNotices}
        </ComposerNoticeStack>
        <NoticeShapeProvider shape="composer">
          {pairedComputerProjectId !== undefined ? (
            <Notice
              intent="neutral"
              role="none"
              title="This session is read-only"
              data-testid="paired-read-only-notice"
            >
              Messages are read-only on the paired computer.
            </Notice>
          ) : handoffRepair !== null ? (
            <HandoffModelRepairNotice
              unavailable={handoffRepair}
              kind="stale-session"
              busy={handoffLoading && handoffUsingDefault}
              disabled={handoffLoading}
              onUseDefault={handleHandOffSessionWithDefault}
              onChooseModel={clearHandoffRepair}
              leadingActions={startNewSessionButton}
              retryAction={handOffSessionButton}
            />
          ) : staleSessionDetected ? (
            <Notice
              intent="attention"
              title="This session can no longer be resumed"
              {...(handoffError ? { detail: handoffError } : {})}
              actions={readOnlySessionActions}
            >
              Your last message was not delivered.
            </Notice>
          ) : tab?.importedFrom !== undefined ? (
            <Notice
              intent="neutral"
              role="none"
              title={importedChatNoticeTitle(tab.importedFrom)}
              {...(handoffError ? { detail: handoffError } : {})}
              actions={readOnlySessionActions}
              data-testid="read-only-imported-notice"
            >
              Messages are read-only. Hand off to keep working from here.
            </Notice>
          ) : (
            <Notice
              intent="neutral"
              role="none"
              title="This session has been archived"
              {...(handoffError ? { detail: handoffError } : {})}
              actions={readOnlySessionActions}
            >
              Messages are read-only.
            </Notice>
          )}
        </NoticeShapeProvider>
      </div>
    );
  }

  const composerEditor = (
    <ComposerEditor
      editor={editor}
      value={value}
      onChange={handleEditorChange}
      onSelectionChange={handleSelectionChange}
      onKeyDown={handleKeyDown}
      onPaste={handlePaste}
      monospace={isTerminalMode}
      density="minimal"
      typeToFocus
      className={
        composerInline || promptOpen
          ? ONE_LINE_COMPOSER_CLASS_NAMES.editor
          : undefined
      }
      containerClassName={
        promptOpen
          ? PLAN_APPROVAL_EDITOR_CONTAINER_CLASS
          : composerInline
            ? ONE_LINE_COMPOSER_CLASS_NAMES.editorContainer
            : slateContainerClassName
      }
      placeholder={
        voiceRecording
          ? 'Start talking…'
          : questionPromptOpen
            ? questionPlaceholder
            : planCardOpen
              ? 'No, explain what to do differently'
              : isEditingQueued
                ? 'Edit queued message…'
                : isTerminalMode
                  ? '! shell command…'
                  : pendingExit
                    ? 'Enter your plan adjustments here…'
                    : approvalPending
                      ? 'Answer the approval above first'
                      : roomMode
                        ? 'Message everyone, or type @agent'
                        : isStreaming
                          ? runningTurnPlaceholder(runningTurnSendMode)
                          : (promptSuggestion ?? defaultPlaceholder)
      }
      label={promptSuggestion !== null ? defaultPlaceholder : undefined}
      placeholderSuffix={
        promptSuggestion !== null ? <PromptSuggestionKeyHint /> : undefined
      }
    />
  );
  const roomRecipient =
    roomMode && roomComposer !== null && !promptOpen ? (
      <RoomRecipientControl roomComposer={roomComposer} />
    ) : null;
  const composerControls =
    voiceModeActive && voiceMode !== null ? (
      <ComposerVoiceModeSurface
        voiceMode={voiceMode}
        promptKey={
          approvalPending
            ? 'approval'
            : questionPromptOpen && activeQuestion !== undefined
              ? `question:${activeQuestion.requestId}`
              : planCardOpen
                ? `plan:${planRequestKey ?? ''}`
                : null
        }
      />
    ) : dictationRowShown ? (
      <DictationComposerRow
        phase={
          speechModelPrompt.downloading
            ? 'preparing'
            : voice.finishing
              ? 'finishing'
              : voice.state === 'listening'
                ? 'listening'
                : 'starting'
        }
        percent={speechModelPrompt.percent}
        readLevel={voice.readLevel}
        inline={composerInline}
        onCancel={cancelDictation}
        onAccept={(): void => void voice.stop()}
      />
    ) : (
      <ChatComposerToolbar
        dataTestId="chat-input-controls-row"
        capsuleLayout
        compact={isCompact}
        inline={composerInline || promptOpen}
        rowRef={bottomRowRef}
        leadingSlot={
          <>
            <div
              className={
                promptOpen
                  ? 'sr-only'
                  : composerInline
                    ? `relative shrink-0 ${ONE_LINE_COMPOSER_CLASS_NAMES.leading}`
                    : 'relative shrink-0'
              }
              inert={promptOpen}
              data-chat-cancel-shortcut-ignore={
                composerMenu.open ? 'true' : undefined
              }
            >
              <span
                ref={composerPopupAnchorRef}
                aria-hidden="true"
                className="pointer-events-none absolute inset-0"
              />
              <ComposerPlusMenu
                key={modelChangeKey}
                {...(canAttachFiles
                  ? {
                      onPickAttachment: (): void =>
                        void handleImportAttachments(),
                    }
                  : {})}
                {...(scopeCapabilities.chatInterfaceModes === true &&
                pickersEnabled
                  ? {
                      onPickIssue: (): void => setIssuePickerOpen(true),
                      issueProjectId: attachmentScopeProjectId ?? null,
                    }
                  : {})}
                disabled={isTerminalMode || sandbox}
                dataTestIdPrefix="chat-input"
                gap={PICKER_GAP}
                triggerRef={plusTriggerRef}
                capsuleTrigger
                hideTriggerWhenEmpty
                controller={composerMenu}
                {...(fileTypeaheadEnabled
                  ? {
                      searchFiles: searchComposerFiles,
                      onSelectFile: (
                        file: Parameters<typeof composerMenu.insertFile>[0],
                      ): void =>
                        composerMenu.insertFile(file, fileRepos.length),
                    }
                  : {})}
                multiRepo={fileRepos.length > 1}
                commands={composerCommands}
                pluginSelections={effectivePluginSelections}
                providerScope={effectiveProviderType ?? 'mixed'}
                {...(localPluginControls.inlinePick
                  ? {
                      onSelectPlugin: (
                        ref: { marketplaceId: string; pluginName: string },
                        { label, enabled }: { label: string; enabled: boolean },
                      ): void => {
                        composerMenu.insertPlugin({ ...ref, label });
                        syncEditorValue();
                        if (!enabled) void enablePluginsForChat([ref]);
                      },
                    }
                  : {})}
                onSelectCommand={handleCommandSelect}
                isRefreshing={isRefreshing || fileIndexLoading}
                additionalItems={buildChatComposerPlusItems({
                  ...(canChangePluginSelections
                    ? { onOpenPlugins: (): void => void openPluginsModal() }
                    : {}),
                  hasPluginSelections,
                  recommendedOff,
                  ...(canUsePlanMode
                    ? {
                        plan: {
                          on: planMode,
                          readOnly: workflowGates.planModeReadOnly,
                          disabled:
                            isTerminalMode || (isAccountHarness && isStreaming),
                          onToggle: (): void => togglePlanMode(targetOverride),
                        },
                      }
                    : {}),
                  ...(showScheduleControls
                    ? { onSchedule: (): void => setScheduleModalOpen(true) }
                    : {}),
                  ...(stashRowShown
                    ? {
                        stash: {
                          content: stashRowContent,
                          stashedCount: stashEntries.length,
                          shortcut: stashChordLabel,
                          onStash: stashDraft,
                          onRestore: restoreFromStash,
                        },
                      }
                    : {}),
                  ...(interfaceModeOptions && interfaceModeControl
                    ? {
                        interfaceModes: {
                          options: interfaceModeOptions,
                          onSelect: interfaceModeControl.onChange,
                        },
                      }
                    : {}),
                })}
              />
            </div>
          </>
        }
        planMode={
          promptOpen
            ? undefined
            : questionReady
              ? buildQuestionReadyChip({
                  compact: chipsCompact,
                  onOpen: reopenQuestionPrompt,
                })
              : planReady
                ? buildPlanReadyChip({
                    compact: chipsCompact,
                    onOpen: reopenPlanCard,
                  })
                : planMode
                  ? buildPlanModeChip({
                      readOnly: workflowGates.planModeReadOnly,
                      compact: chipsCompact,
                      disabled:
                        isTerminalMode || (isAccountHarness && isStreaming),
                      onDisable: (): void => {
                        togglePlanMode(targetOverride);
                        focusEditor(editor);
                      },
                    })
                  : undefined
        }
        scheduledSendSlot={
          !promptOpen && showScheduledSendDraft && scheduledSendDraft ? (
            <ScheduledSendControl
              runAt={scheduledSendDraft.runAt}
              error={scheduleSendError}
              editable={supportsScheduledSends}
              compact={chipsCompact}
              onEdit={(): void => setScheduleModalOpen(true)}
              onClear={handleClearScheduledSend}
            />
          ) : null
        }
        terminalLabelSlot={
          isTerminalMode ? (
            <TerminalModeLabel
              error={terminalModeError}
              hint={scriptTypeahead.hint}
            />
          ) : null
        }
        trailingSlot={
          <>
            {roomRecipient}
            {isEditingQueued && editingState ? (
              <MessageEditCancelSave
                onCancel={editingState.onCancel}
                onSave={handleSend}
                saveDisabled={!serializedDraft.text.trim()}
              />
            ) : isTerminalMode ? (
              <ComposerSendButton
                kind="terminal"
                onRun={handleSend}
                disabled={!terminalCommand}
                failed={terminalModeError !== null}
              />
            ) : (questionPromptOpen &&
                questionPrompt.readOnlyHint !== undefined) ||
              readOnlyPlanHolds ? null : questionPromptOpen &&
              (questionPrompt.prompt.skips(serializedDraft.text) ||
                questionPrompt.prompt.sendAnswers(serializedDraft.text)) ? (
              <>
                {renderVoiceButton()}
                {questionPrompt.prompt.skips(serializedDraft.text) &&
                scopeCapabilities.chatQuestionDismiss === true ? (
                  <QuestionSkipButton
                    busy={questionPrompt.busy}
                    disabled={questionPrompt.disconnected}
                    onSkip={questionPrompt.skip}
                  />
                ) : (
                  <ComposerSendButton
                    kind="send"
                    onSend={handleSend}
                    disabled={
                      !questionPrompt.prompt.canSend(serializedDraft.text) ||
                      questionPrompt.busy !== null ||
                      questionPrompt.disconnected
                    }
                    pending={false}
                    dataTestId="chat-question-send"
                  />
                )}
              </>
            ) : isStreaming && chatSendDisabled ? (
              <ComposerSendButton
                kind="send"
                onSend={handleSend}
                disabled
                pending={false}
                blockedReason="Sending is not enabled on this paired computer"
              />
            ) : isStreaming &&
              draftHasSendableContent &&
              composerShortcutsEnabled &&
              !cancelShortcutArmed &&
              !stopPressedHere &&
              cloudStop === undefined ? (
              <>
                {renderDictationButton()}
                <ComposerSendButton
                  kind="send"
                  onSend={handleSend}
                  disabled={
                    isResourceGuardBlocked ||
                    tab?.firstSendPreparing === true ||
                    cloudUploading ||
                    cloudChatDeleted
                  }
                  pending={pendingModelChange !== undefined}
                  actionLabel={
                    sendSchedules
                      ? 'Schedule'
                      : runningTurnSendLabel(runningTurnSendMode)
                  }
                  {...(runningTurnOtherWay === null || sendSchedules
                    ? {}
                    : {
                        moreShortcuts: [
                          {
                            label: runningTurnSendLabel(runningTurnOtherWay),
                            shortcut: formatShortcut('send-message-other-way'),
                          },
                        ],
                        onSendOtherWay: handleSendOtherWay,
                      })}
                  {...(isResourceGuardBlocked
                    ? { blockedReason: resourceGuardMessage ?? 'Send message' }
                    : cloudUploading
                      ? { blockedReason: 'Attachments are uploading' }
                      : cloudChatDeleted
                        ? { blockedReason: 'This chat was deleted' }
                        : {})}
                  tone={roomSendTone}
                  dataTestId="chat-running-turn-send"
                />
              </>
            ) : isStreaming ? (
              <>
                {renderDictationButton()}
                <ComposerSendButton
                  kind="stop"
                  onStop={handleCancelRunningChat}
                  pending={pendingModelChange !== undefined}
                  stopping={
                    cloudStop === 'stopping' || cloudStop === 'retryable'
                  }
                  stopRetryable={cloudStop === 'retryable'}
                  stopSent={
                    cloudStop === undefined && stopPressedHere && stopRequested
                  }
                  stopWaitsForWake={cloudTurnWaitsForWake}
                  armed={cancelShortcutArmed}
                  shortcutReady={composerShortcutsEnabled}
                  dataTestId="chat-stop-generation"
                />
              </>
            ) : voiceMode !== null &&
              !roomMode &&
              !draftHasSendableContent &&
              pendingModelChange === undefined ? (
              <>
                {renderDictationButton()}
                {renderVoiceModeButton(true)}
              </>
            ) : (
              <>
                {voiceMode !== null
                  ? renderDictationButton()
                  : renderVoiceButton()}
                <ComposerSendButton
                  kind="send"
                  onSend={handleSend}
                  disabled={
                    chatSendDisabled ||
                    !draftHasSendableContent ||
                    isResourceGuardBlocked ||
                    tab?.firstSendPreparing === true ||
                    cloudUploading ||
                    cloudChatDeleted
                  }
                  pending={pendingModelChange !== undefined}
                  tone={roomSendTone}
                  {...(roomSendTone === 'neutral' && {
                    actionLabel: 'Send to everyone',
                  })}
                  {...(chatSendDisabled
                    ? {
                        blockedReason:
                          'Sending is not enabled on this paired computer',
                      }
                    : isResourceGuardBlocked
                      ? {
                          blockedReason: resourceGuardMessage ?? 'Send message',
                        }
                      : cloudUploading
                        ? { blockedReason: 'Attachments are uploading' }
                        : cloudChatDeleted
                          ? { blockedReason: 'This chat was deleted' }
                          : {})}
                />
              </>
            )}
          </>
        }
      />
    );

  const promptTextRow = voiceRecording ? (
    <div className="flex min-w-0 flex-1 flex-col">
      {composerEditor}
      {composerControls}
    </div>
  ) : (
    <>
      {composerEditor}
      {composerControls}
    </>
  );

  return (
    <div
      ref={attachComposerRoot}
      data-chat-composer-root
      data-chat-composer-tab-id={tabId}
      data-testid={isEditingQueued ? 'queued-message-editor' : undefined}
      data-composer-motion-scope
      data-composer-density={composerDensity}
      data-question-prompt={questionPromptOpen}
      className="relative z-30 mx-auto w-full max-w-[var(--chat-composer-shell-width)] chat-width-transition shrink-0 px-4 pt-2 pb-2"
    >
      <VoiceDictationErrorModal
        guidance={voice.errorGuidance}
        onDismiss={voice.dismissError}
      />
      <ComposerNoticeStack data-testid="chat-input-notices">
        {chatStateNotices}
        {isEditingQueued ? null : (
          <ComposerVoiceModeFailure voiceMode={voiceMode} />
        )}
        <ComposerNoticeRank kind="model-unavailable">
          {unbillableModelSwitch ? (
            <ModelUnavailableNotice
              testId="chat-input-model-unavailable"
              modelLabel={unbillableModelSwitch.modelLabel}
              reason={unbillableModelSwitch.reason}
              onChooseModel={openModelPicker}
            />
          ) : null}
          {!unbillableModelSwitch && strandedGatewayModel ? (
            strandedGatewaySwitchModel ? (
              <ModelUnavailableNotice
                testId="chat-input-gateway-model-unavailable"
                modelLabel={strandedGatewayModel.modelLabel}
                reason={strandedGatewayModel.reason}
                onChooseModel={openModelPicker}
              />
            ) : (
              <Notice
                intent="attention"
                title={`Can’t use ${strandedGatewayModel.modelLabel}`}
                data-testid="chat-input-gateway-model-unavailable"
              >
                {`${strandedGatewayModel.reason} Start a new chat to use another model.`}
              </Notice>
            )
          ) : null}
          {!unbillableModelSwitch &&
          !strandedGatewayModel &&
          !isEditingQueued &&
          localModelUnavailable ? (
            <ModelUnavailableNotice
              testId="chat-input-local-model-unavailable"
              modelLabel={localModelUnavailable.modelLabel}
              reason={localModelUnavailable.reason}
              primaryAction={
                localModelUnavailable.actionable
                  ? {
                      label: 'Open settings',
                      onClick: (): void => openSettings('ollama'),
                      testId: 'chat-input-local-model-unavailable-settings',
                    }
                  : undefined
              }
              {...(lockedProvider === undefined
                ? { onChooseModel: openModelPicker }
                : {})}
            />
          ) : null}
        </ComposerNoticeRank>
        {!unbillableModelSwitch &&
        !strandedGatewayModel &&
        !localModelUnavailable &&
        modelReplacement ? (
          <ComposerNoticeRank kind="model-replaced">
            <NewChatModelReplacedNotice
              replacement={modelReplacement}
              onChooseModel={openModelPicker}
              testId="chat-input-model-replaced"
            />
          </ComposerNoticeRank>
        ) : null}
        {webCoreProjectId !== undefined && composerWorktreeId !== undefined ? (
          <ComposerNoticeRank kind="cloud-task-creation">
            <CloudTaskCreationNotice
              projectId={webCoreProjectId}
              worktreeId={composerWorktreeId}
              draftText={isEditingQueued ? '' : serializedDraft.text.trim()}
              readDraftText={readComposerText}
            />
          </ComposerNoticeRank>
        ) : null}
        {webCoreProjectId !== undefined && composerWorktreeId !== undefined ? (
          <ComposerNoticeRank kind="cloud-chat-deleted">
            <CloudChatDeletedNotice
              projectId={webCoreProjectId}
              worktreeId={composerWorktreeId}
              tabId={tabId}
              composerHasText={
                !isEditingQueued && serializedDraft.text.trim() !== ''
              }
            />
          </ComposerNoticeRank>
        ) : null}
        {webCoreProjectId !== undefined ? (
          <ComposerNoticeRank kind="files-not-attached">
            <CloudChatFilesNotAttachedNotice tabId={tabId} />
          </ComposerNoticeRank>
        ) : null}
        {webCoreProjectId !== undefined ? (
          <ComposerNoticeRank kind="model-catalog">
            <WebCoreModelCatalogNotice projectId={webCoreProjectId} />
          </ComposerNoticeRank>
        ) : null}
        {!isEditingQueued &&
        composerRefusalTarget !== null &&
        sendRefusal !== undefined &&
        !billingBannerSaysSignedOut ? (
          <SendRefusalNotice
            key={composerRefusalTarget.chatId}
            reason={sendRefusal}
            repairable={!nonLocalProject}
            onDismiss={(): void => dismissSendRefusal(composerRefusalTarget)}
          />
        ) : null}
        {roomComposer !== null && roomComposer.notice !== null ? (
          <Notice
            composerRank="live-share-joined"
            intent="neutral"
            data-testid="live-share-room-strip-label"
          >
            <span className={POSTHOG_REPLAY_BLOCK_CLASS}>
              {roomComposer.notice}
            </span>
          </Notice>
        ) : null}
        {!isEditingQueued &&
        webCoreProjectId !== undefined &&
        cloudUnlockFailure !== null ? (
          <Notice
            errorSource="chat-input-unlock-failed"
            composerRank="unlock-failed"
            intent="destructive"
            data-testid="chat-input-unlock-failed"
            onDismiss={(): void => setCloudUnlockFailure(null)}
            dismissLabel="Dismiss"
          >
            {cloudUnlockFailure === 'contact-admin'
              ? CONTACT_ORG_ADMIN_COPY
              : settingsActionErrorCopy(null, {
                  action: 'open this payment page',
                })}
          </Notice>
        ) : null}
        {!isEditingQueued &&
        isStreaming &&
        (cloudStop === 'not_stopped' || unconfirmedStop === runningTurnId) &&
        !stopFailedDismissed ? (
          <Notice
            errorSource="chat-input-stop-failed"
            composerRank="stop-failed"
            intent="destructive"
            data-testid="chat-input-stop-failed"
            onDismiss={(): void => {
              failedPress.current = undefined;
              setStopFailedDismissed(true);
            }}
            dismissLabel="Dismiss"
          >
            {unconfirmedStop === runningTurnId
              ? "Couldn't confirm that the reply stopped. Select Stop to try again."
              : "Couldn't stop the reply yet. Select Stop to try again."}
          </Notice>
        ) : null}
        {!isEditingQueued &&
        resumeFailedMessage &&
        (targetOverride ?? selectedWorktree) ? (
          <ComposerNoticeRank kind="resume-failed">
            <SessionResumeNotice
              onCreateChat={createResumeRecoveryChat}
              disabled={isStreaming}
            />
          </ComposerNoticeRank>
        ) : null}
        {stashChatId !== undefined && stashNotice?.kind === 'saved' ? (
          <Notice
            intent="neutral"
            composerRank="prompt-stash-saved"
            data-testid="chat-input-prompt-stash-saved"
            onDismiss={(): void => setStashNotice(null)}
            dismissLabel="Dismiss"
          >
            {stashNotice.text}
          </Notice>
        ) : null}
        {stashChatId !== undefined && stashNotice?.kind === 'deleted' ? (
          <Notice
            intent="neutral"
            composerRank="prompt-stash-saved"
            data-testid="chat-input-prompt-stash-deleted"
            onDismiss={(): void => setStashNotice(null)}
            dismissLabel="Dismiss"
            actions={
              <NoticeButton
                variant="primary"
                onClick={(): void => {
                  stashDeleteUndoneRef.current = stashNotice.entryId;
                  setStashNotice(null);
                }}
              >
                Undo
              </NoticeButton>
            }
          >
            Stashed draft deleted.
          </Notice>
        ) : null}
        {stashChatId !== undefined && stashNotice?.kind === 'failed' ? (
          <Notice
            intent="attention"
            composerRank="prompt-stash-failed"
            data-testid="chat-input-prompt-stash-failed"
            onDismiss={(): void => setStashNotice(null)}
            dismissLabel="Dismiss"
          >
            {stashNotice.text}
          </Notice>
        ) : null}
        {!isEditingQueued && attachmentProblems.length > 0 ? (
          <Notice
            intent="attention"
            composerRank="attachment-problems"
            data-testid="chat-input-attachment-problems"
            onDismiss={(): void => setAttachmentProblems([])}
            dismissLabel="Dismiss"
          >
            {attachmentProblems.map((problem) => (
              <span key={problem} className="block">
                {problem}
              </span>
            ))}
          </Notice>
        ) : null}
        {!isEditingQueued && tabId !== undefined && draftRestoreFailed ? (
          <Notice
            intent="attention"
            composerRank="draft-restore-failed"
            data-testid="chat-input-draft-restore-failed"
            title={DRAFT_RESTORE_FAILED_TITLE}
            onDismiss={(): void =>
              useChatStore.getState().dismissTabDraftRestoreFailure(tabId)
            }
            dismissLabel={DRAFT_NOTICE_DISMISS_LABEL}
          >
            {DRAFT_RESTORE_FAILED_MESSAGE}
          </Notice>
        ) : null}
        {!isEditingQueued && draftSaveFailed ? (
          <Notice
            intent="attention"
            composerRank="draft-save-failed"
            data-testid="chat-input-draft-save-failed"
            title={DRAFT_SAVE_FAILED_TITLE}
            onDismiss={(): void =>
              useChatStore.getState().dismissTabDraftSaveFailure()
            }
            dismissLabel={DRAFT_NOTICE_DISMISS_LABEL}
          >
            {draftSaveFailedMessage()}
          </Notice>
        ) : null}
        {!isEditingQueued ? <ReturnedMessageNotice chatId={tabId} /> : null}
        {!isEditingQueued ? <EarlierSendNotice chatId={tabId} /> : null}
        {!isEditingQueued &&
        (draftHandoffWaiting || privateReturnWaiting) &&
        !(
          tabId !== undefined &&
          !draftHasContent(value) &&
          isDraftLeaving(tabId)
        ) ? (
          <Notice
            intent="attention"
            composerRank="draft-handoff-waiting"
            data-testid="chat-input-draft-handoff-waiting"
            title={DRAFT_HANDOFF_WAITING_TITLE}
            actions={
              <NoticeButton
                variant="primary"
                onClick={(): void => {
                  if (privateReturnWaiting && tabId) resumePrivateReturn(tabId);
                  else receiveChatDraftTexts();
                }}
              >
                {DRAFT_HANDOFF_WAITING_RETRY}
              </NoticeButton>
            }
          >
            {privateReturnWaiting
              ? 'Finish this draft to get your next unsent message.'
              : waitingForOwner
                ? 'Waiting for your account to load before returning your message.'
                : DRAFT_HANDOFF_WAITING_MESSAGE}
          </Notice>
        ) : null}
        {!isEditingQueued && sessionChatTarget && tab?.failedFirstSend ? (
          <ComposerNoticeRank kind="first-send-failed">
            <FirstSendFailedSlot
              target={sessionChatTarget}
              failure={tab.failedFirstSend}
              active={composerShortcutsEnabled && hostVisible}
            />
          </ComposerNoticeRank>
        ) : null}
        {slashCommandTarget &&
        !isCoworkChatTarget(slashCommandTarget.projectId) &&
        tabId ? (
          <ComposerNoticeRank kind="lifetime-limit">
            <LifetimeLimitNotice
              projectId={slashCommandTarget.projectId}
              worktreeId={slashCommandTarget.worktreeId}
              placement="chat"
              chatId={tabId}
            />
          </ComposerNoticeRank>
        ) : null}
        {!isEditingQueued && memoryHeldCount !== undefined && (
          <ComposerNoticeRank kind="memory-hold">
            <MemoryHoldNotice
              count={memoryHeldCount}
              {...(sessionChatTarget === null ||
              memoryHeldOldestIndex === undefined
                ? {}
                : {
                    onStartNow: (): void => {
                      useChatStore
                        .getState()
                        .forceQueuedMessage(
                          memoryHeldOldestIndex,
                          sessionChatTarget,
                        );
                    },
                  })}
              {...(pairedComputerProjectId === undefined
                ? { onOpenSettings: (): void => openSettings('performance') }
                : {})}
            />
          </ComposerNoticeRank>
        )}
        {!isEditingQueued && resourceGuardMessage && (
          <Notice
            intent="attention"
            title="Sending paused"
            composerRank="resource-guard"
            data-testid="chat-input-resource-guard-warning"
            actions={
              <NoticeButton
                variant="secondary"
                onClick={(): void => openSettings('performance')}
                data-testid="chat-input-resource-guard-settings-link"
              >
                Open performance settings
              </NoticeButton>
            }
          >
            {resourceGuardMessage}
          </Notice>
        )}

        {!isEditingQueued &&
          sessionChatTarget !== null &&
          emptyCompletionRecovery !== undefined &&
          emptyCompletionRecovery.turnUserMessageId !==
            dismissedEmptyCompletionTurnId && (
            <ComposerNoticeRank kind="empty-completion">
              <EmptyCompletionRecoveryNotice
                recovery={emptyCompletionRecovery}
                onDismiss={(): void =>
                  setDismissedEmptyCompletionTurnId(
                    emptyCompletionRecovery.turnUserMessageId,
                  )
                }
                busy={emptyCompletionBusy}
                error={emptyCompletionError}
                onResume={(): void => {
                  void dispatchEmptyCompletionRecovery('resume');
                }}
                onRetry={(): void => {
                  void dispatchEmptyCompletionRecovery('retry');
                }}
              />
            </ComposerNoticeRank>
          )}

        {!isEditingQueued &&
          sessionChatTarget !== null &&
          effectiveProviderType === 'claude' &&
          tab?.status === 'error' &&
          isClaudeTurnLimitMessage(tab.error) &&
          !turnLimitDismissed && (
            <Notice
              errorSource="claude-turn-limit-notice"
              intent="destructive"
              title="Claude turn limit reached"
              composerRank="turn-limit"
              data-testid="claude-turn-limit-notice"
              onDismiss={(): void => setTurnLimitDismissed(true)}
              dismissLabel="Dismiss"
              {...(turnLimitResumeError
                ? { detail: turnLimitResumeError }
                : {})}
              actions={
                <>
                  <NoticeButton onClick={(): void => openSettings('claude')}>
                    Claude settings
                  </NoticeButton>
                  <NoticeButton
                    variant="primary"
                    disabled={turnLimitResumeBusy}
                    onClick={(): void => {
                      void resumeTurnLimit();
                    }}
                    data-testid="claude-turn-limit-resume"
                  >
                    Resume
                  </NoticeButton>
                </>
              }
            >
              Resume to continue where Claude left off.
            </Notice>
          )}

        {showInterruptedTurnResume &&
          sessionChatTarget !== null &&
          interruptedTurnResumeUserMessageId !== undefined && (
            <ComposerNoticeRank kind="interrupted-resume">
              <InterruptedTurnResumeNotice
                {...(tab?.interruptedTurnResumePromptKind
                  ? { promptKind: tab.interruptedTurnResumePromptKind }
                  : {})}
                resumesAutomaticMessage={
                  tab?.interruptedTurnResumesAutomaticMessage
                }
                busy={interruptedTurnResumeSession?.phase === 'resuming'}
                {...(interruptedTurnResumeSession?.error
                  ? { error: interruptedTurnResumeSession.error }
                  : {})}
                onResume={(): void => {
                  void resumeInterruptedTurn(
                    sessionChatTarget,
                    interruptedTurnResumeUserMessageId,
                    scopeCapabilities,
                  );
                }}
                onDismiss={(): void => {
                  dismissInterruptedTurnResume(
                    sessionChatTarget,
                    interruptedTurnResumeUserMessageId,
                  );
                }}
              />
            </ComposerNoticeRank>
          )}

        {!isEditingQueued &&
          shouldShowStoppedTurnResume({
            stoppedUserMessageId: stoppedTurnResumeUserMessageId,
            interruptedUserMessageId: interruptedTurnResumeUserMessageId,
            interruptedSession: interruptedTurnResumeSession,
            interruptedNoticeVisible: showInterruptedTurnResume,
            usageLimitBannerVisible: usageLimitBanner !== null,
          }) &&
          sessionChatTarget !== null &&
          stoppedTurnResumeUserMessageId !== undefined && (
            <ComposerNoticeRank kind="stopped-resume">
              <StoppedTurnResumeNotice
                {...(tab?.stoppedTurnResumeError
                  ? { error: tab.stoppedTurnResumeError }
                  : {})}
                onResume={(): void => {
                  void resumeStoppedTurn(sessionChatTarget);
                }}
              />
            </ComposerNoticeRank>
          )}

        {!isEditingQueued && catchingUpLag !== null && (
          <ComposerNoticeRank kind="catching-up">
            <CatchingUpNotice lagMs={catchingUpLag.lagMs} />
          </ComposerNoticeRank>
        )}

        {!isEditingQueued && showSettingsNextTurn && (
          <ComposerNoticeRank kind="settings-next-turn">
            <SettingsNextTurnNotice />
          </ComposerNoticeRank>
        )}

        {!isEditingQueued &&
          stuckMinutes !== null &&
          !stuckDismissed &&
          catchingUpLag === null && (
            <ComposerNoticeRank key={tab?.id} kind="stuck-agent">
              <StuckAgentNotice
                minutes={stuckMinutes}
                onCheckStatus={handleCheckStatus}
                onDismiss={(): void => setStuckDismissed(true)}
              />
            </ComposerNoticeRank>
          )}

        {!isEditingQueued && pairedComputerProjectId === undefined && (
          <>
            <ComposerNoticeRank kind="usage-limit">
              <AiCreditsUsageLimitBanner
                target={
                  showUsageLimitForProvider && !gatewayFailureSupersedesLimit
                    ? bannerTarget
                    : null
                }
                providerChoice={providerChoiceContext}
                {...(billingResolution.framework !== null
                  ? {
                      billsToAiCredits:
                        billingResolution.framework === 'ai-credits',
                    }
                  : {})}
                aiCreditsCardVisible={aiCreditsCardVisible}
                modelRoutability={creditsModelRoutability}
                sendToContinue={usageLimitNoticeOffer?.sendToContinue === true}
                {...(worktreeChatTarget
                  ? { onUseJustThisTime: handleUseAiCreditsJustThisTime }
                  : {})}
                {...(canUseCreditsForThisChat
                  ? { onUseCreditsForThisChat: handleUseCreditsForThisChat }
                  : {})}
                {...(sessionChatTarget !== null
                  ? { onContinueAfterUsingCredits: handleContinueOnAiCredits }
                  : {})}
                {...(canScheduleUsageLimitResume
                  ? {
                      scheduleResume: {
                        onSchedule: (): void => {
                          void handleScheduleResume();
                        },
                        onCancel: (): void => {
                          void handleCancelResume();
                        },
                        inFlight: scheduleResumeInFlight,
                        disabled: usageLimitResumeInterruptionReading,
                        error: scheduleResumeError,
                        status: existingResumeAutomation
                          ? null
                          : (scheduleResumeStatus ??
                            (stoppedUsageLimitCheck === 'expired'
                              ? USAGE_LIMIT_RESUME_COPY.expired(
                                  usageLimitBanner?.provider === 'codex'
                                    ? 'Codex'
                                    : 'Claude',
                                )
                              : stoppedUsageLimitCheck === 'unreadable'
                                ? USAGE_LIMIT_RESUME_COPY.unreadable(
                                    usageLimitBanner?.provider === 'codex'
                                      ? 'Codex'
                                      : 'Claude',
                                  )
                                : stoppedUsageLimitCheck === 'refused'
                                  ? USAGE_LIMIT_RESUME_COPY.refused
                                  : null)),
                        scheduledForLabel: formatUsageLimitTimeLabel(
                          existingResumeAutomation?.nextRunAt,
                        ),
                        pendingKind: existingResumeAutomation
                          ? isUsageLimitResumeCheck(existingResumeAutomation)
                            ? 'check'
                            : 'reset'
                          : null,
                        checkAtLabel: formatUsageLimitCheckTimeLabel(
                          existingResumeAutomation?.nextRunAt,
                        ),
                      },
                    }
                  : {})}
              />
            </ComposerNoticeRank>
            <ComposerNoticeRank kind="transient-retry">
              <TransientRetryBanner target={bannerTarget} />
            </ComposerNoticeRank>
            <ComposerNoticeRank kind="gateway-turn-failed">
              <GatewayTurnFailedSlot
                target={bannerTarget}
                failure={currentGatewayFailure}
                providerChoice={providerChoiceContext}
                sourceKey={`${billingProvider}\u0000${modelForBilling}\u0000${billingResolution.framework ?? ''}\u0000${selectedGatewayOrganizationId ?? ''}`}
                {...(gatewayFailureSupersedesLimit &&
                usageLimitBanner !== null &&
                (gatewayResumeResetAt === undefined ||
                  gatewayResumeResetAt !== expiredGatewayResumeReset) &&
                canScheduleUsageLimitResume &&
                !existingResumeAutomation
                  ? {
                      resume: {
                        label: resumeAtLabel(
                          formatUsageLimitTimeLabel(
                            usageLimitBanner.resetsAt,
                          ) ?? undefined,
                        ),
                        onResume: (): void => {
                          void handleScheduleResume();
                        },
                        inFlight: scheduleResumeInFlight,
                        disabled: usageLimitResumeInterruptionReading,
                      },
                    }
                  : {})}
              />
            </ComposerNoticeRank>
            {sessionChatTarget !== null &&
              effectiveProviderType === 'claude' &&
              !isEditingQueued && (
                <ComposerNoticeRank kind="connector-problem">
                  <ClaudeConnectorNotice
                    chatKey={JSON.stringify([
                      sessionChatTarget.projectId,
                      sessionChatTarget.worktreeId,
                      sessionChatTarget.chatId,
                    ])}
                    availability={tab?.claudeConnectorAvailability}
                    appName={brandText.appName}
                    onManageConnections={(): void =>
                      useNavigationStore
                        .getState()
                        .navigate('mcp-account-connections')
                    }
                  />
                </ComposerNoticeRank>
              )}
            <ComposerNoticeRank
              kind={
                usageLimitBanner !== null && aiCreditsCardVisible
                  ? 'usage-limit'
                  : 'credits-routing'
              }
            >
              <AiCreditsRoutingStatusBanner
                persistedRefusal={creditRefusal}
                target={bannerTarget}
                model={modelForBilling}
                active={aiCreditsCardVisible}
                turnActive={isStreaming}
                {...(billingProvider === 'claude' || billingProvider === 'codex'
                  ? { provider: billingProvider }
                  : {})}
                {...(handleSwitchToSubscription
                  ? { onSwitchToSubscription: handleSwitchToSubscription }
                  : {})}
                {...(billingAccountChangedAt !== undefined
                  ? { accountChangedAt: billingAccountChangedAt }
                  : {})}
                {...(aiCreditsDuration !== undefined
                  ? { duration: aiCreditsDuration }
                  : {})}
                {...(aiCreditsCardVisible &&
                interruptedTurnPending &&
                sessionChatTarget !== null
                  ? {
                      continueInterruptedTurn: {
                        onContinue: () => handleContinueOnAiCredits(),
                        busy: continueOnAiCreditsBusy,
                        error: continueOnAiCreditsError,
                      },
                    }
                  : {})}
              />
            </ComposerNoticeRank>
            {subscriptionAvailabilityNoticeProvider ? (
              <ComposerNoticeRank kind="subscription-availability">
                <SubscriptionAvailabilityNotice
                  provider={subscriptionAvailabilityNoticeProvider}
                  onDismiss={dismissSubscriptionAvailabilityNotice}
                />
              </ComposerNoticeRank>
            ) : null}
            <ComposerNoticeRank kind="unlock-confirmed">
              <ModelUnlockConfirmedBanner
                target={tab ? bannerTarget : null}
                model={model}
              />
            </ComposerNoticeRank>
            {pairedComputerProjectId === undefined ? (
              <ComposerNoticeRank kind="gateway-key">
                <ModelGatewayKeyBanner
                  selectedGatewayOrganizationId={selectedGatewayOrganizationId}
                  selectedAiGatewayId={selectedAiGatewayId}
                />
              </ComposerNoticeRank>
            ) : null}
            <ComposerNoticeRank kind="secrets-restart">
              <AgentSecretsComposerRestartNotice
                secrets={agentSecrets}
                agentName={agentSecretsAgentName}
              />
            </ComposerNoticeRank>
            {pairedComputerProjectId !== undefined ||
            isOrgGatewayRoute(modelForBilling) ||
            unbillableModelSwitch ? null : (
              <ComposerNoticeRank kind="no-billing-source">
                <NoBillingSourceBanner
                  provider={billingProvider}
                  {...(providerChoiceContext !== undefined
                    ? { providerChoice: providerChoiceContext }
                    : {})}
                  availability={providerAvailability[billingProvider]}
                  target={bannerTarget}
                  queuedCreditHeld={creditNotice.queuedCreditNoticeVisible}
                  queuedHeldUntilRetry={tab?.queuedHeldUntilRetry === true}
                  persistedRefusal={creditRefusal}
                  interruptedTurn={tab?.aiCreditsRefusalInterrupted === true}
                  hasSendableDraft={draftHasSendableContent}
                  gatewayOnlyModel={isGatewayOnlyModel(modelForBilling)}
                  effectiveBillingFramework={
                    billingResolution.framework ?? null
                  }
                  noDispatchableModel={noDispatchableModel}
                  turnActive={isStreaming}
                  aiCreditsCardVisible={aiCreditsCardVisible}
                  aiCreditsCardExpected={aiCreditsCardExpected}
                  signedOutNoSource={
                    billingResolution.lockKind === 'no-billing-source' &&
                    (tab?.aiCreditsRefusalInterrupted !== true ||
                      signedOutNoSourceWhenFunded)
                  }
                  signedOutSendRefused={billingBannerSaysSignedOut}
                  {...(signedOutNoSourceWhenFunded
                    ? { onCreditsArrived: handleSignedOutCreditsArrived }
                    : {})}
                  recoveryRequest={billingRecoveryRequest}
                />
              </ComposerNoticeRank>
            )}
          </>
        )}
        <ComposerNoticeRank kind="unlock-pending">
          <ModelUnlockPendingBanner chatId={tabId} />
        </ComposerNoticeRank>

        {!isEditingQueued && worktreeChatTarget && (
          <ComposerNoticeRank kind="plan-detection">
            <PlanDetectionBanner
              projectId={worktreeChatTarget.projectId}
              worktreeId={worktreeChatTarget.worktreeId}
              chatId={worktreeChatTarget.chatId}
            />
          </ComposerNoticeRank>
        )}

        {!isEditingQueued && sessionChatTarget && (
          <ComposerNoticeOverlayBoundary>
            <SkillShareNudgeBanner
              projectId={sessionChatTarget.projectId}
              worktreeId={sessionChatTarget.worktreeId}
              chatId={sessionChatTarget.chatId}
              streaming={isStreaming}
              isComposerVisible={isComposerVisible}
            />
          </ComposerNoticeOverlayBoundary>
        )}

        {!isEditingQueued &&
        sessionChatTarget &&
        pairedComputerProjectId === undefined ? (
          <ComposerNoticeRank kind="try-it-sign-in">
            <TryItSignInBanner
              target={sessionChatTarget}
              unresolvedCapabilities={
                effectivePluginSelections?.unresolvedCapabilities ?? []
              }
            />
          </ComposerNoticeRank>
        ) : null}

        {!isEditingQueued && sessionChatTarget && (
          <ComposerNoticeRank kind="skill-suggestion">
            <SkillSuggestionBannerHost
              projectId={sessionChatTarget.projectId}
              worktreeId={sessionChatTarget.worktreeId}
              chatId={sessionChatTarget.chatId}
              streaming={isStreaming}
              isComposerVisible={isComposerVisible}
            />
          </ComposerNoticeRank>
        )}

        {!isEditingQueued && (
          <ComposerNoticeRank kind="scheduled-automations">
            <ScheduledAutomationsNotice target={sessionChatTarget} />
          </ComposerNoticeRank>
        )}

        {sessionChatTarget !== null && organizationPicksLeftOut.length > 0 ? (
          <ComposerNoticeRank kind="organization-items-left-out">
            <OrganizationItemsLeftOutNotice
              items={organizationPicksLeftOut}
              onRemove={(): Promise<void> =>
                editChatPlugins(
                  useChatStore.getState,
                  sessionChatTarget,
                  (current) => current,
                )
              }
            />
          </ComposerNoticeRank>
        ) : null}
        {connectorScopeWorkspace !== undefined &&
        orgProjectConnectorsLeftOut.length > 0 ? (
          <ComposerNoticeRank kind="connectors-left-out">
            <OrgProjectConnectorsNoticeHost
              workspaceId={connectorScopeWorkspace}
              refs={orgProjectConnectorsLeftOut}
            />
          </ComposerNoticeRank>
        ) : null}
        {!isEditingQueued &&
        claudeModsComposerContext &&
        tabDiscovery?.skippedMods &&
        tabDiscovery.providerType === discoveryProviderType ? (
          <ComposerNoticeRank
            key={claudeModsComposerContext.chatId}
            kind="mods-skipped"
          >
            <ClaudeModsComposerNotice
              context={claudeModsComposerContext}
              mods={tabDiscovery.skippedMods}
              onOpenDetails={openClaudeModPluginDetails}
            />
          </ComposerNoticeRank>
        ) : null}
        {!isEditingQueued &&
        !nonLocalProject &&
        claudeModsComposerContext &&
        discoveryProviderType === 'claude' ? (
          <ComposerNoticeRank
            key={`servers:${claudeModsComposerContext.chatId}`}
            kind="mods-skipped"
          >
            <ClaudeProjectServersNotice context={claudeModsComposerContext} />
          </ComposerNoticeRank>
        ) : null}
        {!isEditingQueued && trackedProjectId !== undefined ? (
          <ComposerNoticeRank kind="recommended-connectors-hint">
            <RecommendedConnectorsHintHost
              projectId={trackedProjectId}
              items={recommendedToConnect}
              seenStore={recommendedConnectorsHintSeen()}
              onReview={(): void => {
                bringMainWindowForward(
                  panelOwnerDocument ?? composerRootRef.current?.ownerDocument,
                );
                useNavigationStore.getState().openPluginsTab('mcp');
              }}
              isComposerVisible={isComposerVisible}
              visible={hostVisible && panelVisible}
              ownerDocument={panelOwnerDocument}
            />
          </ComposerNoticeRank>
        ) : null}
      </ComposerNoticeStack>

      {!isEditingQueued && bannerTarget && (
        <ToolApprovalDock
          projectId={bannerTarget.projectId}
          worktreeId={bannerTarget.worktreeId}
          chatId={bannerTarget.chatId}
          canTakeFocus={canApprovalTakeComposerFocus}
          focusComposer={focusComposerAfterApproval}
        />
      )}

      {beforeComposer}

      {compactQueue && (
        <>
          {!isEditingQueued && (
            <ComposerNoticeStack>
              <ComposerNoticeClaimed>
                <PlanModeHint hint={hint} appearance="notice" />
                <GitHubStarPrompt
                  prompt={starPrompt}
                  appName={brandText.appName}
                  starLogin={starLogin}
                  appearance="notice"
                />
                <OnboardingTipSlot
                  placement="composer"
                  appearance="notice"
                  composerRank="onboarding-tip"
                  eligible={worktreeChatTarget ? WORKTREE_CHAT_TIPS : NO_TIPS}
                  arrivalKey={worktreeChatTarget?.chatId ?? ''}
                  {...(worktreeChatTarget && worktreeTipTranscript
                    ? {
                        worktreeChat: {
                          chatId: worktreeChatTarget.chatId,
                          workspaceLocalId: worktreeChatTarget.projectId,
                          worktreeLocalId: worktreeChatTarget.worktreeId,
                          transcript: worktreeTipTranscript,
                        },
                      }
                    : {})}
                  context={worktreeTipContext}
                  data-testid="chat-input-onboarding-tip"
                />
              </ComposerNoticeClaimed>
            </ComposerNoticeStack>
          )}
          {!isEditingQueued && bannerTarget ? (
            <ChatBackgroundTray target={bannerTarget}>
              {(tray, counts, sections): JSX.Element => (
                <ComposerWorkDrawer
                  queuedCount={composerWorkDrawerLink?.queuedCount ?? 0}
                  queuedWaitingForBackgroundWork={
                    composerWorkDrawerLink?.queuedWaitingForBackgroundWork
                  }
                  queuedPanelRef={composerWorkDrawerLink?.queuedPanelRef}
                  extraKinds={modBandKinds}
                  background={{
                    count: counts.items,
                    needsYou: counts.needsYou,
                    running: counts.running,
                    panel: tray,
                    sections,
                    watching: counts.watching,
                    pullRequests: counts.pullRequests,
                  }}
                />
              )}
            </ChatBackgroundTray>
          ) : (
            <ComposerWorkDrawer
              queuedCount={composerWorkDrawerLink?.queuedCount ?? 0}
              queuedWaitingForBackgroundWork={
                composerWorkDrawerLink?.queuedWaitingForBackgroundWork
              }
              {...(isEditingQueued ? {} : { extraKinds: modBandKinds })}
              queuedPanelRef={
                isEditingQueued
                  ? composerWorkDrawerLink?.queuedEditorPanelRef
                  : composerWorkDrawerLink?.queuedPanelRef
              }
            />
          )}
        </>
      )}

      {!compactQueue && !isEditingQueued && (
        <ComposerDrawer edge="top" data-testid="chat-input-composer-drawer">
          <PlanModeHint hint={hint} />
          <GitHubStarPrompt
            prompt={starPrompt}
            appName={brandText.appName}
            starLogin={starLogin}
          />
          <OnboardingTipSlot
            placement="composer"
            composerRank="onboarding-tip"
            eligible={worktreeChatTarget ? WORKTREE_CHAT_TIPS : NO_TIPS}
            arrivalKey={worktreeChatTarget?.chatId ?? ''}
            {...(worktreeChatTarget && worktreeTipTranscript
              ? {
                  worktreeChat: {
                    chatId: worktreeChatTarget.chatId,
                    workspaceLocalId: worktreeChatTarget.projectId,
                    worktreeLocalId: worktreeChatTarget.worktreeId,
                    transcript: worktreeTipTranscript,
                  },
                }
              : {})}
            context={worktreeTipContext}
            data-testid="chat-input-onboarding-tip"
          />
          {bannerTarget && <ChatBackgroundTray target={bannerTarget} />}
        </ComposerDrawer>
      )}

      <ChatComposerShell
        shellRef={dropContainerRef}
        voiceOnly={voiceModeActive && composerHoldsOneRow}
        layout={
          questionPromptOpen
            ? 'question'
            : planCardOpen
              ? 'plan-approval'
              : composerInline
                ? 'one-line'
                : 'full'
        }
        className={containerClasses}
        data-chat-cancel-shortcut-ignore={
          scriptTypeahead.open ? 'true' : undefined
        }
      >
        <span
          ref={composerMenu.anchorRef}
          aria-hidden
          className="pointer-events-none absolute inset-0"
        />
        {scriptTypeahead.enabled ? (
          <ScriptTypeaheadMenu
            typeahead={scriptTypeahead}
            anchorRef={composerMenu.anchorRef}
            boundaryRef={composerMenu.editorRef}
            composerRef={dropContainerRef}
            returnFocusRef={composerMenu.editorRef}
            dataTestIdPrefix="chat-input-scripts"
          />
        ) : null}
        {stashChatId !== undefined ? (
          <PromptStashMenu
            open={stashMenuShown}
            entries={stashMenuEntries}
            anchorRef={composerMenu.anchorRef}
            returnFocusRef={composerMenu.editorRef}
            onRestore={(entryId): void => {
              setStashNotice(null);
              restoreStashedDraft(entryId);
            }}
            onDelete={(entryId): void => {
              setStashNotice({ kind: 'deleted', entryId });
              setStashMenuOpen(false);
              focusEditor(editor);
            }}
            onDismiss={(): void => setStashMenuOpen(false)}
          />
        ) : null}
        {filesGuestGate.status === 'signed-in' &&
          fileDrop.dragging &&
          fileDrop.zone &&
          createPortal(<ChatDropOverlay />, fileDrop.zone)}
        <UnresolvedCapabilitySelection
          capabilities={effectivePluginSelections?.unresolvedCapabilities}
        />
        {composerContextProject !== undefined &&
          composerProjectId !== undefined && (
            <div
              className="flex min-w-0 px-2 pt-2"
              data-testid="bot-context-project-chip"
            >
              <BotContextProjectChip
                name={composerContextProject.name}
                onRemove={(): void =>
                  useBotComposerContextStore.getState().clear(composerProjectId)
                }
              />
            </div>
          )}
        {promptMentionProblem !== null && (
          <div className="flex min-w-0 px-2 pt-2">
            <FieldError
              id="chat-input-prompt-mention-problem"
              data-testid="chat-input-prompt-mention-problem"
            >
              {promptMentionProblem}
            </FieldError>
          </div>
        )}
        {unreadAccountNotice !== null && (
          <div className="flex min-w-0 px-2 pt-2">
            <FieldError
              id="chat-input-unread-account"
              data-testid="chat-input-unread-account"
            >
              {unreadAccountNotice}
            </FieldError>
          </div>
        )}
        {roomHasRowsAboveEditor && roomComposer !== null && (
          <div className="flex min-w-0 flex-col px-2 pt-2">
            <LiveShareRoomAttachments
              messages={roomComposer.attachments}
              onRemove={roomComposer.removeAttachment}
            />
            {roomBlockedReason !== null && (
              <FieldError
                id="live-share-room-blocked"
                data-testid="live-share-room-blocked"
              >
                {roomBlockedReason}
              </FieldError>
            )}
            {roomPostError !== null && (
              <FieldError
                id="live-share-room-post-error"
                data-testid="live-share-room-post-error"
              >
                {roomPostError}
              </FieldError>
            )}
          </div>
        )}
        {roomComposer !== null && (
          <ComposerSuggestionMenu
            open={roomComposer.mention.open}
            onDismiss={roomComposer.mention.dismiss}
            anchorRef={composerMenu.anchorRef}
            boundaryRef={composerMenu.editorRef}
            composerRef={dropContainerRef}
            returnFocusRef={composerMenu.editorRef}
            aria-label="Mention"
            data-testid="live-share-mention-typeahead"
          >
            <LiveShareMentionMenu
              people={roomComposer.mention.people}
              activeIndex={roomComposer.mention.activeIndex}
              absenceKnown
              onPickAgent={roomComposer.mention.pickAgent}
              onPickPerson={roomComposer.mention.pickPerson}
            />
          </ComposerSuggestionMenu>
        )}
        {attachedQuote !== undefined && tabId !== undefined && (
          <div className="flex min-w-0 px-2 pt-2">
            <LiveShareQuoteReference
              authorName={attachedQuote.authorName}
              onRemove={(): void =>
                useLiveShareQuoteStore.getState().clear(tabId)
              }
            />
            {quoteBlockedReason !== null && (
              <FieldError
                id="live-share-quote-blocked"
                data-testid="live-share-quote-blocked"
              >
                {quoteBlockedReason}
              </FieldError>
            )}
          </div>
        )}
        {(pendingAttachments.length > 0 || pendingSelections.length > 0) && (
          <AttachmentPillCarousel
            leading={
              pendingSelections.length > 0 ? (
                <SelectionContextChips
                  selections={pendingSelections}
                  onReveal={handleRevealSelection}
                  onOpen={handleOpenSelection}
                  onRemove={handleRemoveSelection}
                  onFreshnessChange={handleSelectionFreshnessChange}
                />
              ) : undefined
            }
            attachments={pendingAttachments}
            viewerTargetFor={attachmentViewerTargetFor}
            onRemove={(absolutePath): void => {
              if (editingState) {
                editingState.onRemoveAttachment(absolutePath);
              } else {
                useChatStore
                  .getState()
                  .removePendingAttachment(absolutePath, targetOverride);
                discardRemovedDraftAttachment(absolutePath);
              }
            }}
          />
        )}

        {pastedSecretNotice}

        {questionPromptOpen &&
        activeQuestion !== undefined &&
        activeSecretRequest !== undefined ? (
          <SecretRequestComposerPrompt
            key={activeQuestion.requestId}
            requestId={activeQuestion.requestId}
            request={activeSecretRequest}
            chatId={composerQuestions[0]?.chatId ?? ''}
            projectId={composerQuestions[0]?.projectId ?? ''}
            onDeliveryChange={onDeliveryChange}
            onClose={closeQuestionPrompt}
            {...(scopeCapabilities.chatSecretAnswers !== true
              ? { readOnlyHint: 'Answer on the paired computer.' }
              : {})}
          />
        ) : questionPromptOpen ? (
          <QuestionPrompt
            prompt={questionPrompt.prompt}
            busy={questionPrompt.busy}
            errorKind={questionPrompt.errorKind}
            errorReason={questionPrompt.errorReason}
            disconnected={questionPrompt.disconnected}
            onRetry={questionPrompt.retry}
            onClose={closeQuestionPrompt}
            takeText={takeQuestionText}
            plainTextQuestion={questionPrompt.plainTextQuestion}
            {...(questionPrompt.readOnlyHint !== undefined
              ? { readOnlyHint: questionPrompt.readOnlyHint }
              : {})}
          >
            {promptTextRow}
          </QuestionPrompt>
        ) : planCardOpen ? (
          <PlanApprovalPromptWithComments
            target={
              pairedComputerProjectId === undefined ? planCommentsTarget : null
            }
            options={planReadOnlyHint === undefined ? planApprovalOptions : []}
            {...(planRevisionNumber === undefined
              ? {}
              : { revisionNumber: planRevisionNumber })}
            {...(planReadOnlyHint === undefined
              ? {}
              : { readOnlyHint: planReadOnlyHint })}
            {...(trackedPlanId && pairedPlan.openPlan
              ? { onOpenPlan: (): void => void handleExplorePlan() }
              : {})}
            {...(pendingPlanCopy ? { planCopy: pendingPlanCopy } : {})}
            onClose={closePlanCard}
          >
            {promptTextRow}
          </PlanApprovalPromptWithComments>
        ) : (
          <>
            {voiceModeActive ? null : composerEditor}
            {composerControls}
          </>
        )}
      </ChatComposerShell>
      <ClaudeModStatusDrawer chat={modSurfaceChat} />

      {!isEditingQueued && (
        <ComposerStatusRow
          rowRef={statusRowRef}
          stopWaitsForWake={cloudStopWaitsForWake}
          fill="start"
          start={
            <>
              <div
                className="flex min-w-0 items-center"
                aria-busy={
                  pendingModelChange !== undefined || pairedWriteInFlight
                }
              >
                {pairedComputerPickerRows !== undefined ? (
                  <RemoteControlModelPicker
                    statusRow
                    brandDisplayName={brandText.appName}
                    catalog={pairedComputerPickerRows}
                    {...(pairedProviderAvailability === undefined
                      ? {}
                      : { providerAvailability: pairedProviderAvailability })}
                    {...(model === undefined ? {} : { currentModel: model })}
                    {...(pairedComputerLabel === undefined
                      ? {}
                      : { currentModelLabel: pairedComputerLabel })}
                    menuAlignRef={dropContainerRef}
                    triggerTooltip={null}
                    disabled={
                      isTerminalMode ||
                      tab?.firstSendPreparing === true ||
                      pairedWriteInFlight
                    }
                    {...(scopeCapabilities.chatModelChange === false
                      ? {
                          readOnlyReason:
                            'Change model on the paired computer.',
                        }
                      : {})}
                    {...(pairedAutoOption === undefined
                      ? {}
                      : { autoOption: pairedAutoOption })}
                    {...(pairedCatalogState === undefined
                      ? {}
                      : { emptyCatalog: pairedCatalogState })}
                    {...(pairedLockedHarness === undefined
                      ? {}
                      : { capturedHarness: pairedLockedHarness })}
                    openSignal={modelPickerOpenSignal}
                    onSelect={handlePairedModelChange}
                  />
                ) : webCorePickerRows !== undefined ? (
                  <RemoteControlModelPicker
                    hideAgents
                    statusRow
                    brandDisplayName={brandText.appName}
                    catalog={webCorePickerRows}
                    {...(webCoreModelLibrary === undefined
                      ? {}
                      : { modelLibrary: webCoreModelLibrary })}
                    {...(model === undefined ? {} : { currentModel: model })}
                    {...(webCoreLabel === undefined
                      ? {}
                      : { currentModelLabel: webCoreLabel })}
                    {...(tab?.capturedHarness === undefined
                      ? {}
                      : {
                          selectedHarness: tab.capturedHarness,
                          capturedHarness: tab.capturedHarness,
                        })}
                    menuAlignRef={dropContainerRef}
                    triggerTooltip={null}
                    disabled={
                      isTerminalMode || tab?.firstSendPreparing === true
                    }
                    openSignal={modelPickerOpenSignal}
                    onSelect={(modelId): void => {
                      void setModelAndWait(modelId, targetOverride);
                    }}
                  />
                ) : (
                  <ModelPicker
                    browserLayout="harnesses"
                    currentModel={
                      pendingModelChange?.model ?? model ?? fallbackModel
                    }
                    localModelUnavailableReason={localModelUnavailable?.reason}
                    executionHarness={draftExecutionHarness}
                    onModelChange={handleModelChange}
                    {...(inheritedDefaultModel
                      ? { inheritedDefaultModel }
                      : {})}
                    allowCursor={allowCursor}
                    allowAntigravity={allowCursor && !isAppAdvisorComposer}
                    allowCopilot={allowCursor}
                    allowOpenCode={allowCursor}
                    {...(tab?.id ? { recoveryChatKey: tab.id } : {})}
                    recoveryTarget={recoveryTarget}
                    onRecoveryCommit={handleRecoveryCommit}
                    {...(creditsScope ? { aiCreditsScope: creditsScope } : {})}
                    lockedProvider={lockedProvider}
                    lockedHarness={lockedHarness}
                    leftoverHarness={tab?.leftoverHarness}
                    executionHarnessExplicitlyChosen={
                      tab?.executionHarnessExplicitlyChosen
                    }
                    lockedProviderBehavior={
                      continueEligibility?.ok === true
                        ? 'continue'
                        : newChatContinueEligibility?.ok === true
                          ? 'continue-new-chat'
                          : 'disabled'
                    }
                    {...(providerChangeBlock !== undefined
                      ? { lockedProviderReason: providerChangeBlock }
                      : {})}
                    providerAvailability={providerAvailability}
                    aiCreditsRoutingMode={aiCreditsRoutingMode}
                    {...(autoPickerOption ? { auto: autoPickerOption } : {})}
                    {...(canStartNewChatWithModel
                      ? { onStartNewChat: handleStartNewChatWithModel }
                      : {})}
                    {...(billingControl ? { billing: billingControl } : {})}
                    capsule
                    allowTriggerShrink
                    foldTriggerIconWhenTight
                    foldTriggerIconOnTruncate
                    hideTriggerChevron
                    menuAlignRef={dropContainerRef}
                    menuAlignEdge="left"
                    triggerTooltip={null}
                    disabled={
                      isTerminalMode || tab?.firstSendPreparing === true
                    }
                    repairPending={
                      pendingModelChange?.repair === true ||
                      (hasLeftoverHarness && pendingModelChange !== undefined)
                    }
                    openSignal={modelPickerOpenSignal}
                    onRestoreFocus={(): void => {
                      requestAnimationFrame(() => focusEditor(editor));
                    }}
                  />
                )}
              </div>
              {effortControl !== 'none' ? (
                <ThinkingLevelPanelPicker
                  testId="chat-input-thinking-level-button"
                  selectionKey={JSON.stringify([
                    composerProjectId,
                    composerWorktreeId,
                    tab?.id,
                    model,
                  ])}
                  speedOnly={effortControl === 'speed-only'}
                  value={
                    supportedThinkingLevels.includes(thinkingLevel)
                      ? thinkingLevel
                      : displayThinkingLevel
                  }
                  supportedLevels={supportedThinkingLevels}
                  includeLow
                  onChange={(next): void => {
                    if (next !== undefined) {
                      void setThinkingLevel(next, targetOverride);
                    }
                  }}
                  disabled={isTerminalMode}
                  allowTriggerShrink
                  hideTriggerChevron
                  menuAlignEdge="left"
                  menuAlignOffset={-8}
                  {...(supportsFastMode
                    ? {
                        fastMode: {
                          on: requestedSpeed !== 'standard',
                          ultra: requestedSpeed === 'ultrafast',
                          disabled: isTerminalMode,
                          ...(speedControl.ultraFastNote === null
                            ? {}
                            : {
                                note: {
                                  text: speedControl.ultraFastNote,
                                  checking: speedControl.refreshing,
                                  onCheckAgain: speedControl.refresh,
                                },
                              }),
                          onToggle: cycleSpeed,
                        },
                      }
                    : {})}
                />
              ) : null}
              {pendingTurnSettingsState ? (
                <span className="flex shrink-0 pl-2">
                  <PendingTurnSettingsHint pending={pendingTurnSettingsState} />
                </span>
              ) : null}
              {isMultiRepo && !hideDirectoryPicker ? (
                <DirectoryPicker
                  currentRepoId={selectedRepoId}
                  childRepos={childRepos}
                  disabled={hasStartedSession || readOnly || isTerminalMode}
                  sessionLocked={hasStartedSession}
                  statusRow
                  onSelect={setSelectedRepoId}
                />
              ) : null}
            </>
          }
          end={
            <>
              {stashChatId !== undefined && stashEntries.length > 0 ? (
                <Chip
                  icon={CardStackIcon}
                  aria-haspopup="menu"
                  aria-expanded={stashMenuShown}
                  onClick={(): void => setStashMenuOpen(true)}
                  actionTestId="prompt-stash-chip"
                >
                  {stashEntries.length === 1
                    ? '1 stashed draft'
                    : `${stashEntries.length} stashed drafts`}
                </Chip>
              ) : null}
              <AgentSecretsComposerControl
                key={approvalModeTarget?.chatId ?? ''}
                secrets={agentSecrets}
                agentName={agentSecretsAgentName}
              />
              <ComposerAccessUsage
                access={
                  scopeCapabilities.chatApprovalMode === true ||
                  scopeCapabilities.chatApprovalModeReadOnly === true ? (
                    pairedApprovalDefault.isUnresolved ? (
                      <span
                        data-testid="paired-approval-mode-unresolved"
                        className="px-1.5 text-s fg-secondary"
                      >
                        Approval mode unavailable
                      </span>
                    ) : (
                      <ApprovalModePicker
                        mode={approvalMode}
                        onChange={changeApprovalMode}
                        disabled={
                          isTerminalMode ||
                          scopeCapabilities.chatApprovalMode !== true
                        }
                        hideTriggerIcon
                        hideTriggerChevron
                        menuAlignRef={dropContainerRef}
                        menuAlignEdge="right"
                      />
                    )
                  ) : null
                }
                usage={
                  scopeCapabilities.chatContextUsage === true &&
                  (webCoreProjectId === undefined || tabUsage !== undefined) ? (
                    <UsageIndicator
                      usage={tabUsage}
                      isCodex={isCodex}
                      isCursor={effectiveProviderType === 'cursor'}
                      executionHarness={
                        lockedHarness ??
                        draftExecutionHarness ??
                        (effectiveProviderType === 'opencode'
                          ? 'opencode'
                          : undefined)
                      }
                      model={model}
                      {...(effectiveProviderType
                        ? { providerType: effectiveProviderType }
                        : {})}
                      aiCreditsRouted={
                        webCoreProjectId !== undefined || aiCreditsRouted
                      }
                      aiCreditsBilled={
                        webCoreProjectId !== undefined ||
                        billingResolution.framework === 'ai-credits'
                      }
                      hideCost={webCoreProjectId !== undefined}
                      subscriptionBillingOverride={
                        tab?.subscriptionBillingOverride === true
                      }
                      accountProxyRouted={tab?.accountProxyRouted}
                      alignRef={dropContainerRef}
                      {...(tab
                        ? {
                            creditTarget: {
                              ...(composerProjectId !== undefined
                                ? { projectId: composerProjectId }
                                : {}),
                              ...(composerWorktreeId !== undefined
                                ? { worktreeId: composerWorktreeId }
                                : {}),
                              chatId: tab.id,
                            },
                          }
                        : {})}
                      turnActive={isStreaming}
                      {...(tab?.modelConfig?.contextWindow !== undefined
                        ? {
                            contextWindowSetting: tab.modelConfig.contextWindow,
                          }
                        : {})}
                      {...(composerProjectId &&
                      composerWorktreeId &&
                      tab &&
                      webCoreProjectId === undefined
                        ? {
                            contextTarget: {
                              projectId: composerProjectId,
                              worktreeId: composerWorktreeId,
                              chatId: tab.id,
                            },
                            codexRouteRequest: codexRouteContext && {
                              context: codexRouteContext,
                              model: model ?? null,
                              modelSelection: autoSelected
                                ? 'auto'
                                : 'explicit',
                            },
                          }
                        : {})}
                    />
                  ) : null
                }
              />
            </>
          }
        />
      )}

      {scheduleModalOpen && showScheduleControls && (
        <ScheduleMessageModal
          initialRunAt={scheduledSendDraft?.runAt}
          onCancel={(): void => setScheduleModalOpen(false)}
          onSave={handleSaveSchedule}
          ownerDocument={getDocument(composerRootRef.current)}
        />
      )}

      {pluginsModalOpen && cloudPluginsTarget !== null && (
        <CloudChatPluginsPicker
          target={cloudPluginsTarget}
          onClose={(): void => setPluginsModalOpen(false)}
          returnFocusRef={plusTriggerRef}
          ownerDocument={getDocument(composerRootRef.current)}
        />
      )}

      {pluginsModalOpen && pairedPluginsTarget !== null && (
        <PairedChatPluginsPicker
          target={pairedPluginsTarget}
          {...(effectiveProviderType === undefined
            ? {}
            : { providerType: effectiveProviderType })}
          onClose={(): void => setPluginsModalOpen(false)}
          returnFocusRef={plusTriggerRef}
          ownerDocument={getDocument(composerRootRef.current)}
        />
      )}

      {pluginsModalOpen && localPluginControls.modal && (
        <ChatPluginsModal
          restoreFocusRef={plusTriggerRef}
          recommendedOff={recommendedOff}
          initial={
            pluginsModalInheritedLayers
              ? effectiveChatPluginSelections({
                  local: pluginSelections,
                  ...pluginsModalInheritedLayers,
                  chatTombstones: tabDisabledGlobalPluginSelections,
                })
              : (pluginSelections ?? {
                  collectionIds: [],
                  skillRefs: [],
                  pluginRefs: [],
                  mcpServerRefs: [],
                })
          }
          inheritedDefaults={
            pluginsModalInheritedLayers
              ? inheritedDefaultLayers(pluginsModalInheritedLayers)
              : undefined
          }
          {...(pluginsModalOrganization
            ? { organization: pluginsModalOrganization }
            : {})}
          onSave={async (
            selections: ChatTabPluginSelections,
            deferredToolsAllowed: boolean,
            appliedProjectDefaults?: ChatTabPluginSelections,
          ) => {
            const nextSelections = stripAgentOnlyChatPluginSelections(
              selections,
              agentPluginSelections,
              pluginSelections,
            );
            if (!watcherDestination) {
              throw new Error('Chat target is unavailable');
            }
            const currentChatTab = useChatStore
              .getState()
              .worktreeChats[
                `${watcherDestination.projectId}/${watcherDestination.worktreeId}`
              ]?.tabs.find(
                (candidate) => candidate.id === watcherDestination.chatId,
              );
            const inheritedLayers =
              pluginsModalInheritedLayers && appliedProjectDefaults
                ? {
                    ...pluginsModalInheritedLayers,
                    projectDefaults: appliedProjectDefaults,
                  }
                : (pluginsModalInheritedLayers ?? {});
            const { localSelections } = splitChosenChatPluginSelections({
              chosen: nextSelections,
              ...inheritedLayers,
              previousLocal: pluginSelections,
              previousTombstones: tabDisabledGlobalPluginSelections,
            });
            const { tombstones } = splitChosenChatPluginSelections({
              chosen: selections,
              ...inheritedLayers,
              previousLocal: pluginSelections,
              previousTombstones: tabDisabledGlobalPluginSelections,
            });
            const before =
              currentChatTab?.pluginSelections ?? createEmptySelections();
            const removed = subtractPluginSelections(before, localSelections);
            const added = subtractPluginSelections(localSelections, before);
            await queueDesktopTryItSelectionUpdate(
              watcherDestination,
              async () => {
                const liveTab = useChatStore
                  .getState()
                  .worktreeChats[
                    `${watcherDestination.projectId}/${watcherDestination.worktreeId}`
                  ]?.tabs.find(
                    (candidate) => candidate.id === watcherDestination.chatId,
                  );
                if (
                  !liveTab ||
                  liveTab.readOnly ||
                  liveTab.pendingInitialCreation
                )
                  throw new Error('Chat target is unavailable');
                const pluginSelections = unionPluginSelections(
                  subtractPluginSelections(
                    liveTab.pluginSelections ?? createEmptySelections(),
                    removed,
                  ),
                  added,
                );
                const response = await saveChatPluginSelections({
                  ...watcherDestination,
                  pluginSelections,
                  ...(pluginsModalInheritedLayers
                    ? { disabledGlobalPluginSelections: tombstones }
                    : {}),
                  ...(appliedProjectDefaults
                    ? { basedOnProjectDefaults: appliedProjectDefaults }
                    : pluginsModalProjectBase !== undefined
                      ? { basedOnProjectDefaults: pluginsModalProjectBase }
                      : {}),
                  deferredToolsAllowed,
                  materializeCodexThread: shouldMaterializeCodexThread({
                    providerType: effectiveProviderType,
                    executionHarness:
                      liveTab.executionHarness ?? thinkingHarness,
                    sdkSessionId: liveTab.sdkSessionId,
                  }),
                  expectedCurrentThreadId: liveTab.sdkSessionId,
                  ...(selectedRepoId ? { selectedRepoId } : {}),
                });
                const { defaultsChanged } = response;
                if (defaultsChanged) {
                  const stored = normalizePluginSelections(
                    defaultsChanged.projectDefaults,
                  );
                  setPluginsModalProjectBase(stored);
                  setPluginsModalInheritedLayers((layers) =>
                    layers ? { ...layers, projectDefaults: stored } : layers,
                  );
                  throw new PluginsPickerDefaultsChangedError();
                }
                setPluginSelections(
                  response.pluginSelections,
                  watcherDestination,
                  response.deferredToolsAllowed,
                  {
                    runtimeAlreadyUpdated: true,
                    ...(pluginsModalInheritedLayers
                      ? {
                          disabledGlobalPluginSelections:
                            response.disabledGlobalPluginSelections ??
                            tombstones,
                        }
                      : {}),
                    ...(response.sdkSessionId
                      ? { sdkSessionId: response.sdkSessionId }
                      : {}),
                  },
                );
                setPluginsModalOpen(false);
              },
            );
          }}
          onClose={() => setPluginsModalOpen(false)}
          projectId={
            selectedWorktree && !isCoworkChatTarget(selectedWorktree.projectId)
              ? selectedWorktree.projectId
              : undefined
          }
          worktreeId={
            selectedWorktree && !isCoworkChatTarget(selectedWorktree.projectId)
              ? selectedWorktree.worktreeId
              : undefined
          }
          repoId={selectedRepoId ?? undefined}
          effectiveProviderType={effectiveProviderType}
          lockedSkillRefs={lockedSkillRefs}
          {...(offerNewChatRemoval ? { offerNewChatRemoval } : {})}
          lockedSelections={agentPluginSelections}
          showDeferredToolsToggle={
            !isAccountHarness ||
            effectiveProviderType === 'copilot' ||
            effectiveProviderType === 'opencode'
          }
          deferredToolsAllowed={tab?.deferredToolsAllowed !== false}
          ownerDocument={getDocument(composerRootRef.current)}
        />
      )}

      {issuePickerOpen && (
        <Suspense fallback={null}>
          <IssueAttachPicker
            projectId={attachmentScopeProjectId ?? null}
            onSelect={(issue): void => void handleSelectIssue(issue)}
            onClose={() => setIssuePickerOpen(false)}
            ownerDocument={getDocument(composerRootRef.current)}
          />
        </Suspense>
      )}

      {pipelineModalOpen && planPipelineAllowed && pendingExit && (
        <PlanReadyPipelineModal
          projectId={pendingExit.projectId}
          worktreeId={pendingExit.worktreeId}
          onClose={() => {
            setPipelineModalOpen(false);
            setPipelineRunError(null);
            planPipelineWatcher.reset();
          }}
          onRun={handlePipelineRun}
          isRunning={pipelineRunning}
          runError={pipelineRunError}
          watcherRecipientGroups={planPipelineWatcher.recipientGroups}
          onWatcherSelectionChange={
            planPipelineWatcher.onWatcherSelectionChange
          }
          ownerDocument={getDocument(composerRootRef.current)}
        />
      )}

      {continueTargetModel !== undefined &&
        continuePick !== undefined &&
        lockedProvider !== undefined && (
          <ConfirmDialog
            dataTestId="switch-chat-provider-dialog"
            confirmTestId="switch-chat-provider-confirm"
            title={`Switch this chat to ${getModelDisplayName(continueTargetModel)}?`}
            message={
              <span className="flex flex-col gap-2">
                <span>
                  {`${getModelDisplayName(continueTargetModel)} picks up this chat with the conversation so far.`}
                </span>
                <span>Your files aren't changed.</span>
              </span>
            }
            {...(continuesInNewChatOnly
              ? {
                  confirmLabel: 'Start new chat',
                  confirmTestId: 'continue-on-provider-confirm',
                  onConfirm: handleConfirmContinue,
                }
              : {
                  confirmLabel: 'Switch chat',
                  onConfirm: handleConfirmSwitch,
                })}
            busy={continueBusy}
            busyLabel={continueAction === 'fork' ? 'Setting up…' : 'Switching…'}
            errorMessage={continueError}
            {...(continueErrorUnrecorded
              ? { errorRecordingDisabled: true as const }
              : { errorSource: 'chat-input-continue-draft' })}
            onCancel={closeContinueDialog}
            {...(!continuesInNewChatOnly &&
            pairedComputerProjectId === undefined &&
            (continueRepair === null ||
              handoffModelRepairOffersRetry(continueRepair.reason)) &&
            isContinuableHarnessPair(lockedProvider, continuePick.provider)
              ? {
                  secondaryAction: {
                    label: 'Start new chat',
                    onSelect: handleConfirmContinue,
                    testId: 'continue-on-provider-confirm',
                  },
                }
              : {})}
            ownerDocument={getDocument(composerRootRef.current)}
          >
            {continueRepair !== null ? (
              <HandoffModelRepairNotice
                unavailable={continueRepair}
                kind="continue-on-other-harness"
                disabled={continueBusy}
                inDialog
                onUseDefault={handleContinueWithDefaultHandoffModel}
                onChooseModel={closeContinueDialog}
              />
            ) : null}
          </ConfirmDialog>
        )}
    </div>
  );
}

function restoreQuote(
  chatId: string,
  quote: LiveShareAttachedQuote | undefined,
  owner: number | undefined,
): void {
  const store = useLiveShareQuoteStore.getState();
  if (!quote || store.byChat[chatId]) return;
  const restored = { ...quote };
  rememberReturnedInputs(owner, [restored]);
  store.attach(chatId, restored);
}
