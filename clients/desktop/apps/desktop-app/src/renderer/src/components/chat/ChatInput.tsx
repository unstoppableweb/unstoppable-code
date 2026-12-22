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
import { useLiveShareQuoteStore } from '@/live-share/live-share-comments';
import { saveChatPluginSelections } from '@/lib/chatPluginSelectionSave';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { isPlanProposal } from '@canopy/desktop-shared/plan-review';
import { mintFenceTokenFor } from '@/stores/chat/paired-computer/dispatch-fence';
import { activeChatSelection } from '@/stores/chat/active-chat-selection';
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
  COMPACT_CHIPS_HYSTERESIS_REM,
  CHAT_COMPOSER_MIN_TEXT_WIDTH_PX,
  ComposerStatusRow,
  expandedComposerEditorContainerClassName,
  ONE_LINE_COMPOSER_CLASS_NAMES,
  TERMINAL_MODE_ERROR_SHELL_CLASS,
  TERMINAL_MODE_SHELL_CLASS,
  TerminalModeLabel,
  useAnimatedComposerBox,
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
import { editChatPlugins } from '@/lib/chatPluginEditing';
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
import type { ComposerShortcutScope } from '@/lib/composerShortcutRequests';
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
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';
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
  type LinearTicketSearchResult,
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
import {
  EMPTY_COMPLETION_RESUME_PROMPT,
  buildEmptyCompletionRetryPrompt,
  type EmptyCompletionRecoveryView,
} from '@/stores/chat/empty-completion';
import { EmptyCompletionRecoveryNotice } from './EmptyCompletionRecoveryNotice';
import { StoppedTurnResumeNotice } from './StoppedTurnResumeNotice';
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
import { usePanelHostState } from '@/lib/panels/panel-host-context';
import { TransientRetryBanner } from './TransientRetryBanner';
import { GatewayTurnFailedSlot } from './GatewayTurnFailedSlot';
import {
  latestGatewayTurnId,
  useGatewayTurnFailure,
} from '@/stores/gatewayTurnFailureStore';
import { openClaudeModPluginDetails } from './open-claude-mod-plugin-details';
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
  composerRefusalNotice,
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
  resolveChatBillingFramework,
  resolveCreditsModelRoutability,
  type AiCreditsDuration,
  type ChatBillingResolution,
  type BillingFramework,
} from '@/lib/chatBillingFramework';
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
import { useVoiceTranscription } from '@/hooks/useVoiceTranscription';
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
  type InsertChatTextDetail,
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
} from '@/lib/chatDrafts';
import { readTryItDraft, saveTryItDraft } from '@/lib/tryItDraftStorage';
import { installChatDraftQuitFlush } from '@/lib/chatDraftStorage';
import {
  receiveChatDraftTexts,
  saveInsertedDraftText,
  useWaitingChatDrafts,
} from '@/lib/chatDraftInbox';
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
  useCompactQueue,
  useComposerNoticeSuspended,
} from '@canopy/ui-shared/components';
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
import { nextMsgId } from '@/stores/chat/ids';
import { ChatStateNotices } from './ChatStateNotices';
import { hasPendingQuestionForChat } from '@/stores/chat/pending-questions';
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
import { stageLinearTicketAttachment } from '@/lib/linearTicketStaging';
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

interface PipelinePluginCollectionContext {
  preferences: Record<string, PipelinePluginCollectionPreference>;
  modelAliasPreferences?: Record<string, PipelineModelAliasPreference>;
  pipelinePreferenceLocator?: PipelinePreferenceLocator;
  modelConfig?: AgentModelConfig;
}

const WORKTREE_CHAT_TIPS: readonly OnboardingTipId[] = ['worktree-chat'];
const NO_TIPS: readonly OnboardingTipId[] = [];

const COMPACT_TOOLBAR_BREAKPOINT_REM = 40;
const COMPACT_TOOLBAR_HYSTERESIS_REM = COMPACT_CHIPS_HYSTERESIS_REM;

const DEFAULT_TERMINAL_SPAWN_COLS = 80;
const DEFAULT_TERMINAL_SPAWN_ROWS = 24;

// Stable empty list so tabs without staged editor selections do not re-render
// the composer on unrelated store updates.
const NO_PENDING_SELECTIONS: readonly EditorSelectionContext[] = [];

// Writes that only repeat what the composer already holds return the held
// value, so mounting it on a switch does not render it a second time in the
// switch's first frame.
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

// Lazy-loaded so the Linear ticket picker (and its debounced-search UI) only
// enters the chat chunk once a user actually opens the `+` menu's Linear row,
// following the same named-export lazy pattern App.tsx uses for its pages.
const LinearTicketPickerModal = lazy(() =>
  import('@/components/shared/linear/LinearTicketPickerModal').then((m) => ({
    default: m.LinearTicketPickerModal,
  })),
);

/** Send's tooltip while a turn runs: what the key does with the message. */
function runningTurnSendLabel(mode: 'steer' | 'queue'): string {
  return mode === 'steer' ? 'Steer' : 'Queue';
}

function getPendingPlanText(pendingExit: PendingPlanExit): string {
  const input = pendingExit.toolInput;
  return typeof input.plan === 'string'
    ? input.plan
    : JSON.stringify(input, null, 2);
}

/**
 * Inline-editing contract for a queued message. When provided, ChatInput
 * renders as an in-place editor instead of the live composer:
 *  - editor content is seeded from `initialText` + `initialFileReferences`,
 *  - tab drafts are not saved or restored,
 *  - attachments use the caller-managed local list rather than the tab's
 *    `pendingAttachments`,
 *  - the streaming/idle send button is hidden in favor of a Cancel/Save row
 *    rendered just outside the rounded composer container,
 *  - banners that only apply to the live composer (stuck-agent, plan-exit,
 *    stale session) are suppressed.
 */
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
  ) => void;
  scheduledSendDraft?: { runAt: string };
  scheduleEnabled?: boolean;
  pickersEnabled?: boolean;
  /**
   * The editor's text when it unmounts, whatever closed it; the host keeps
   * text an edit closed without Save or Cancel would lose (CAN-6799).
   */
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
  /**
   * Repos to rewrite a submission's file references with. A missing index is
   * fetched under a lease first, so a send during its reload still rewrites.
   */
  resolveSubmissionFileRepos: (
    hasFileReferences: boolean,
  ) => Promise<RepoFileIndex[]>;
}

/**
 * Detect file-reference pills in the Slate paragraph values used by the
 * composer. The tree walk is linear and allocates nothing.
 */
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

/**
 * Keeps the current worktree's full index resident for the mounted composer
 * and loads it on demand for an open file menu or a draft containing file
 * references. Plain empty composers do not load the index until the menu opens.
 */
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
  /**
   * A Claude chat's interface modes (the app's chat, Auto, Claude Code),
   * offered under View in the + menu. Supplied by worktree chat panels in the
   * Canopy display surface; the terminal surface floats its own toggle.
   */
  interfaceModeControl?: ChatInterfaceModeControl;
  extraFileReferences?: FileReference[];
  editingState?: ChatInputEditingState;
  targetOverride?: { projectId: string; worktreeId: string; chatId: string };
  /**
   * Marks a `targetOverride` composer as a live persisted chat session rather
   * than a mirror/embedded surface. Code worktree, Cowork, and App Advisor
   * composers opt in so scheduled sends and usage-limit resume target their
   * existing chat; pipeline/plan/archive mirrors leave this disabled.
   */
  nativeSessionComposer?: boolean;
  /** Opt in only for the ordinary Code/worktree chat surface. */
  allowCursor?: boolean;
  /** Whether this mounted composer owns global composer shortcut requests. */
  composerShortcutsEnabled?: boolean;
  /** Owning document for shortcuts when rendered in a popped-out panel. */
  cancelShortcutOwnerDocument?: Document;
  /** Active chat-panel root used to reject Escape from sibling surfaces. */
  cancelShortcutTargetRootRef?: RefObject<HTMLElement | null>;
  hidePlanMode?: boolean;
  hideDirectoryPicker?: boolean;
  disableTerminalMode?: boolean;
  disableFileTypeahead?: boolean;
  /**
   * Skills forced on for this surface that the user cannot remove. Forwarded to
   * the plugins modal so matching rows render as locked. Used by the embedded
   * pipeline-editor chat drawer for its required brand-specific
   * pipeline-writing skill.
   */
  lockedSkillRefs?: { sourceId: string; skillName: string }[];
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

/**
 * App Advisor's questions answer and skip through its own store, which
 * resolves the waiting tool call at once.
 */
const APP_ADVISOR_QUESTION_DELIVERY: ComposerQuestionDelivery = {
  answer: (requestId, answers): Promise<void> => {
    const store = useAppAdvisorStore.getState();
    const [answer] = answers;
    if (answer) store.answerQuestion(requestId, answer);
    else store.dismissQuestion(requestId);
    return Promise.resolve();
  },
  dismiss: (requestId): Promise<void> => {
    useAppAdvisorStore.getState().dismissQuestion(requestId);
    return Promise.resolve();
  },
};

/** The default a new chat in `projectId` starts on, read when a pick lands. */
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
  // One composer notice at a time for this chat. A host that already
  // scoped the chat (`ChatContent`, `WorktreeChatSurface`) passes the same
  // key, so this reuses its slot.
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

/**
 * Why an attached live share message can't go with this send, or null: a
 * scheduled send or a command would drop the quote (CAN-10119).
 */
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

/**
 * Why room messages `@agent` attached can't go with this send (CAN-10563),
 * as for a quote: a scheduled send or a command would drop them silently.
 */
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
    // Only the initial render snapshot matters — re-mount the editor (via
    // ChatMessageList's keyed wrapper) to seed a different message.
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
  // The tab the editor shows now, for the change handler. A tab switch
  // restores the incoming draft in a layout effect, before Slate installs
  // this render's handler, so a handler's own `tabId` can be the outgoing
  // tab's (its draft would get the incoming text).
  const shownTabIdRef = useRef(tabId);
  shownTabIdRef.current = tabId;
  const messageHistoryNavigationRef =
    useRef<MessageHistoryNavigationState | null>(null);
  const historyNavigationProgrammaticChangeRef = useRef(false);
  const composerRootRef = useRef<HTMLDivElement | null>(null);
  // The same element as state, for a hook that must follow the read-only
  // and editable layouts swapping it.
  const [composerRoot, setComposerRoot] = useState<HTMLDivElement | null>(null);
  const attachComposerRoot = useCallback(
    (element: HTMLDivElement | null): void => {
      composerRootRef.current = element;
      setComposerRoot(element);
    },
    [],
  );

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

  const markHistoryNavigationProgrammaticChange = useCallback((): void => {
    historyNavigationProgrammaticChangeRef.current = true;
    window.setTimeout((): void => {
      historyNavigationProgrammaticChangeRef.current = false;
    }, 0);
  }, []);

  useEffect(() => {
    messageHistoryNavigationRef.current = null;
  }, [tabId]);

  // Save outgoing tab's draft and restore incoming tab's draft on tab switch.
  // Uses useLayoutEffect to prevent a flash of stale content before the swap.
  // A separate cleanup below saves the current draft when the composer
  // unmounts, such as when a file tab becomes active.
  const prevTabIdRef = useRef<string | null>(null);
  // Whether this composer is mounted: a Mod fill's take-back may undo in
  // this editor only while it is.
  const composerMountedRef = useRef(false);
  useEffect(() => {
    composerMountedRef.current = true;
    return (): void => {
      composerMountedRef.current = false;
    };
  }, []);
  useLayoutEffect(() => {
    if (isEditingQueued) {
      // Edit-mode editor is seeded from `editingState.initialText`; drafts
      // are intentionally untouched so the live composer below keeps its own.
      restoreEditorContent(editor, initialEditorValue);
      setValue(keepSameEditorValue(structuredClone(editor.children)));
      prevTabIdRef.current = tab?.id ?? null;
      return;
    }

    const state = useChatStore.getState();
    const currentTabId = tab?.id ?? null;

    // Save outgoing tab's draft — but only if the tab still exists (it may
    // have been closed, in which case closeTab already cleared its draft).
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

    // Restore incoming tab's draft or reset
    if (currentTabId !== null) {
      const draft = state.getTabDraft(currentTabId);
      if (draft && draft.length > 0) {
        restoreEditorContent(editor, draft);
        setValue(keepSameEditorValue(structuredClone(editor.children)));
      } else if (
        prevTabIdRef.current !== null &&
        prevTabIdRef.current !== currentTabId
      ) {
        resetEditor(editor);
        setValue(createEmptyValue());
      }
    } else {
      resetEditor(editor);
      setValue(createEmptyValue());
    }

    prevTabIdRef.current = currentTabId;
  }, [
    tab?.id,
    editor,
    getDraftForSave,
    isEditingQueued,
    initialEditorValue,
    useChatStore,
  ]);

  // Discard in an unsaved-changes prompt that counted this tab's draft (the
  // Pipeline Assistant's): empty the composer, so leaving saves nothing.
  const discardTabId = tab?.id ?? null;
  useEffect(() => {
    if (isEditingQueued || discardTabId === null) return undefined;
    const handler = (event: Event): void => {
      if (!(event instanceof CustomEvent)) return;
      const detail: unknown = event.detail;
      if (typeof detail !== 'object' || detail === null) return;
      if (Reflect.get(detail, 'tabId') !== discardTabId) return;
      // A draft stashed while browsing sent messages is discarded too, or
      // leaving would save it back.
      messageHistoryNavigationRef.current = null;
      resetEditor(editor);
      setValue(createEmptyValue());
    };
    document.addEventListener(DISCARD_CHAT_DRAFT_EVENT, handler);
    return (): void => {
      document.removeEventListener(DISCARD_CHAT_DRAFT_EVENT, handler);
    };
  }, [discardTabId, editor, isEditingQueued]);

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

  // Reset dictation mode whenever the user switches tabs so a voice-marked
  // draft does not accidentally follow the user into a different chat.
  useEffect(() => {
    dictationInputModeRef.current = 'typed';
  }, [tab?.id]);

  // Several composers can be mounted at once (split chat panels and MainPage
  // behind other pages). Document-level insert/focus events must only act on a
  // composer the user can actually see, otherwise one event would fan out into
  // every mounted editor.
  const isComposerVisible = useCallback((): boolean => {
    const node = composerRootRef.current;
    return node !== null && node.getClientRects().length > 0;
  }, []);
  // The document of the window currently showing this panel: updates when a
  // chat panel pops out to an auxiliary window or merges back.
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
  const draftHandoffWaiting = useWaitingChatDrafts(
    (s) => tabId !== undefined && s.chatIds.includes(tabId),
  );
  const cancelSession = useChatStore((s) => s.cancelSession);
  const resumeStoppedTurn = useChatStore((s) => s.resumeStoppedTurn);
  // Escape-to-cancel confirmation (ECW-8986): the arming hook may live in a
  // separate tree (ChatContent with hideComposer), so the pending state is
  // read from the shared store, matched on this composer's chat identity.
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
  // The scope this composer imports into, which its strip's videos are read
  // through: a pulled-out chat's own worktree, not the main window's pick.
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
  // What this chat's scope serves (CAN-6175 D4): a cloud tab hides the
  // controls its web core refuses.
  const scopeCapabilities = useScopeCapabilities({
    projectId: targetOverride?.projectId ?? selectedWorktree?.projectId ?? '',
  });
  // A paired computer's queued row is edited as text only (CAN-8586).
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
  // A paired computer's model change or Auto patch on its way (CAN-8345).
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
    // Cowork chats have no watcher destination — EXCEPT App Advisor, whose
    // entry-keyed chats are the primary watcher recipients.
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

  // Own the automations store from the chat surface so the usage-limit banner's
  // idempotency check and scheduled-message rows work without ever opening the
  // Automations page. `subscribeBridge` is safe to mount from multiple
  // components; the hydrated/loading guard avoids a duplicate initial list().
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
    // Check when focus is about to move: a dialog can open after scheduling.
    if (hasOpenModalDialogAbove(root.ownerDocument, root)) {
      return 'modal-blocked';
    }
    focusEditor(editor);
    return 'focused';
  }, [editor, isComposerVisible]);

  // Focus the editor whenever the selected worktree or active tab changes so
  // the user can start typing immediately after clicking a worktree in the
  // sidebar or creating/switching tabs. A copy that just opened keeps the
  // focus it was given (CAN-4782). A composer that mounts while the person
  // types in another field (a second chat's composer, a terminal) leaves
  // their focus alone.
  const worktreeKey = selectedWorktree
    ? `${selectedWorktree.projectId}/${selectedWorktree.worktreeId}`
    : null;
  useEffect(() => {
    if (!worktreeKey) {
      return;
    }

    // Defer focus until after Slate has rendered its DOM nodes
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

  // Listen for external file-reference insertion requests (e.g. @ mentions
  // from the workspace-item activity cards). The event carries
  // `detail.{displayPath, absolutePath, repoName?, kind?}` which are used to
  // insert a FileReferenceElement pill at the end of the current editor
  // content. `kind` tags note/prompt/attachment mentions for send-time
  // handling (prompt expansion).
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

  // Listen for external plain-text insertion requests (for example file and
  // terminal selection toolbars). Targeted file requests route by chat tab;
  // untargeted terminal requests retain visible-composer-only behavior. Text
  // is appended with a blank line so selection blocks remain readable.
  useEffect(() => {
    const handler = (e: Event): void => {
      const detail = (e as CustomEvent<InsertChatTextDetail>).detail;
      const text = detail?.text;
      if (!text) return;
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

      // A handoff (CAN-9556 Rules D2, D3): merged into the draft this
      // composer would save, its stash while it shows a recalled message,
      // and stored before it is acknowledged. One that doesn't fit, or isn't
      // stored, leaves the composer and the stored draft as they were.
      if (detail.persist === true && tabId) {
        const next = saveInsertedDraftText(
          tabId,
          getDraftForSave(tabId, editor.children),
          text,
        );
        if (next === null) {
          detail.markFailed?.(new Error('The draft was not stored.'));
          return;
        }
        messageHistoryNavigationRef.current = null;
        restoreEditorContent(editor, next);
        setValue([...editor.children]);
        detail.markHandled?.();
        if (composerVisible) focusEditor(editor);
        return;
      }
      if (detail.stagingId && tabId) {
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

      // The composer is `max-h-[200px] overflow-y-auto`; after appending a
      // chunk longer than that, the new text lives below the fold. Scroll
      // its scrollable ancestor to the bottom on the next frame so the user
      // can immediately see what was added.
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
  }, [editor, getDraftForSave, isComposerVisible, isEditingQueued, tabId]);

  const canUsePlanMode = Boolean(
    !hidePlanMode &&
    selectedWorktree &&
    !isCoworkChatTarget(selectedWorktree.projectId) &&
    scopeCapabilities.chatWorkflows?.planMode === true,
  );
  const planMode = canUsePlanMode ? (tab?.planMode ?? false) : false;
  // Unlike plan mode, the approval-mode picker is available on every chat
  // surface, including cowork — Codex/Claude tool-approval prompts apply
  // there too.
  const approvalModeTarget = useMemo(() => {
    if (targetOverride) return targetOverride;
    if (!selectedWorktree || !tabId) return undefined;
    return {
      projectId: selectedWorktree.projectId,
      worktreeId: selectedWorktree.worktreeId,
      chatId: tabId,
    };
  }, [selectedWorktree, tabId, targetOverride]);
  // Same target the send reserves inputs for and refusal events carry.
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
  // Display-only fallback for the brief window before the tab's stamped mode
  // or the cached surface default resolves. Derived from the single shared
  // product default so it cannot drift.
  //
  // It tracks the PRODUCT default, not what main will necessarily enforce: on
  // a degraded preferences read main fails closed to Ask while this still
  // shows Full Access, so the capsule can briefly read more permissive than
  // reality. That direction is deliberate — the send itself always goes
  // through main's fail-closed resolver, and flashing a stricter mode on every
  // normal open would be the more misleading of the two (CAN-3055).
  const approvalMode: ApprovalMode = pairedApprovalDefault.isPaired
    ? (tab?.approvalMode ??
      pairedApprovalDefault.mode ??
      DEFAULT_APPROVAL_DEFAULTS.worktree)
    : (tab?.approvalMode ??
      approvalDefaultForProject ??
      settledApprovalDefault ??
      DEFAULT_APPROVAL_DEFAULTS.worktree);
  const handleApprovalModeChange = useCallback(
    (mode: ApprovalMode): void => {
      void setTabApprovalMode(approvalModeTarget, mode).catch(
        (error: unknown) => {
          addToast('Failed to change approval mode.', 'error', undefined, {
            caught: error,
          });
        },
      );
    },
    [addToast, approvalModeTarget, setTabApprovalMode],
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
  // A gateway row that is gone still names its organization, so the key
  // banner can speak for it.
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
    // Only a cloud chat's files live in Canopy Cloud and need an account.
    {
      requireAccount: isWebCoreScope(
        (targetOverride ?? selectedWorktree)?.projectId ?? '',
      ),
    },
  );
  const staleSessionDetected = tab?.staleSessionDetected;
  const pluginSelections = tab?.pluginSelections;
  const tabDisabledGlobalPluginSelections = tab?.disabledGlobalPluginSelections;
  // A chat written before project defaults were live keeps its own selection
  // and inherits no project layer until main normalizes it.
  const tabInheritsProjectDefaults = chatInheritsProjectDefaults(
    tab ?? undefined,
  );
  // Worktree and cowork chats inherit project and global default plugins;
  // purpose-built surfaces keep only their explicit selections.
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
  // In an organization's workspace a person's global connectors stay out
  // (CAN-6230); the owner binding keeps its identity until that row changes.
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
  // The organization's shared skills and plugins this workspace's chats
  // inherit, as the turn resolves them (CAN-6237).
  const organizationLayer = useOrganizationLayer(
    globalOverlayEligible ? overlayProjectId : undefined,
    overlayWorktreeId,
  );
  const organizationLayers = useMemo(
    () => organizationLayersFor(organizationLayer, tabInheritsProjectDefaults),
    [organizationLayer, tabInheritsProjectDefaults],
  );
  // The chat's own organization picks its project no longer shares, which
  // the turn leaves out (CAN-6240). Only once the layer has been read, so a
  // pick never shows as left out while it loads.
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
  // The global connectors this organization project leaves out (CAN-6230),
  // for the one-time notice; empty in Personal workspaces.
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
        // The workspace's own defaults, inherited or not: a connector already
        // there is one Add can't bring back, so it is not listed.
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
  const lastEventAt = tab?.lastEventAt;
  const tabDiscovery = tab?.discovery;
  const trackedPlanId = tab?.trackedPlanId;
  // This composer's chat in the composer's worktree. Its selectors run only
  // when this chat's tab changes, never for another chat's commit.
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
  // An unanswered ask-user card leaves the tab at `'idle'` with a paused timer,
  // so the row-enable decision cannot see it from tab state alone. Subscribed
  // as a boolean rather than the map so the composer only re-renders when the
  // answer actually lands.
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
  // A started chat switches provider in place (CAN-6445) to any provider in
  // the in-place set. The transient blockers (busy, queued, a pending plan)
  // don't depend on which one, so one probe target answers them for every
  // switchable row.
  const switchProbeProvider: AgentProviderType =
    lockedProvider === 'claude' ? 'codex' : 'claude';
  const continueTargetProvider: AgentProviderType | undefined =
    lockedProvider !== undefined &&
    canSwitchProviderInPlace(lockedProvider, switchProbeProvider)
      ? switchProbeProvider
      : undefined;
  // `lockedProvider` already encodes "this tab has conversation state", which
  // is the only thing `getLockedProvider` reads `messages` for.
  const continueSourceView = useMemo(
    (): ContinuableTabLike => ({
      messages: { length: 1 },
      // The existing active-composer selector projects only the count. This
      // keeps queued turns live without adding another store subscription and
      // tab scan to every mounted composer.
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
  // A custom Bot's Primary and an Orchestrator chat never switch in place: on
  // Claude and Codex they continue in a new chat. For the Primary that is its
  // handoff, which main makes the Primary (CAN-7402). Undefined for every other
  // chat.
  const botsEnabled = useLabsExperimentEnabled(BOTS_EXPERIMENT_ID);
  const composerTabIsPrimary = useChatTabRenderState(
    composerChatTarget,
    ({ tab: storeTab }) => hasComposerChatId && storeTab?.role === 'primary',
  );
  // The project chip a custom Bot's Primary composer offers (BOTS-09).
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
  // Whether a pick of `picked` opens the switch dialog: an in-place switch,
  // or a continue in a new chat (Claude and Codex only).
  const opensProviderChangeDialog = useCallback(
    (picked: AgentProviderType): boolean =>
      lockedProvider !== undefined &&
      ((continueEligibility?.ok === true &&
        canSwitchProviderInPlace(lockedProvider, picked)) ||
        (newChatContinueEligibility?.ok === true &&
          isContinuableHarnessPair(lockedProvider, picked))),
    [continueEligibility, lockedProvider, newChatContinueEligibility],
  );
  // A transient block (busy, queued, a pending plan) explains the locked rows;
  // a chat that only continues in a new chat reads that check's.
  const providerChangeEligibility =
    newChatContinueEligibility ?? continueEligibility;
  const providerChangeBlock =
    providerChangeEligibility?.ok === false &&
    providerChangeEligibility.code !== 'not-continuable'
      ? providerChangeEligibility.reason
      : undefined;
  // The dialog of a Bot Primary or an Orchestrator chat offers only a new
  // chat, never a switch.
  const continuesInNewChatOnly = newChatContinueEligibility !== undefined;
  // Bind the pending continue to the chat it was opened FOR, not to whatever
  // chat happens to be active at confirm time. Not every surface remounts the
  // composer on a chat switch: Plan Explore and Pipeline Assistant render a
  // clickable `ChatTabBar` above a single unkeyed `ChatContent`, so switching
  // there is a prop change and this component (and its state) survives it.
  const [continuePick, setContinuePick] = useState<
    | {
        tabId: string;
        model: ChatModel;
        /** The provider the pick runs on; the chat switches to it in place. */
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
  // The shown text is a precondition, or a failure already recorded where it
  // was caught, so the dialog must not record it again.
  const [continueErrorUnrecorded, setContinueErrorUnrecorded] = useState(false);
  // The summary model couldn't run for this pick: the dialog offers its
  // repair. Keyed to the pick, so a new pick never shows an old repair.
  const [continueRepairState, setContinueRepair] = useState<{
    readonly pick: NonNullable<typeof continuePick>;
    readonly unavailable: HandoffSummaryModelUnavailable;
  } | null>(null);
  // Which answer the dialog is running, for its busy label.
  const [continueAction, setContinueAction] = useState<'switch' | 'fork'>(
    'switch',
  );

  // Only honor the pending pick while its own chat is still the active one.
  const continueTargetModel =
    continuePick !== undefined && continuePick.tabId === tab?.id
      ? continuePick.model
      : undefined;
  const continueRepair =
    continueRepairState !== null && continueRepairState.pick === continuePick
      ? continueRepairState.unavailable
      : null;

  // Owner of the work this composer bills (CAN-3463). AI Credits spill only
  // onto that owner's organization pool, so every credits read on this surface
  // (picker gating, Auto, banners, recovery) asks about this chat, not about
  // whichever org happens to be funded.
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
  /**
   * Auto covers interactive chats only. The App Advisor, Pipeline Editor,
   * plan-explore, and code-review surfaces are Canopy-owned assistants with
   * their own model contracts — routing them per turn is explicitly out of
   * scope for V1, and main refuses to route them regardless.
   */
  const autoRoutingSurfaceEligible =
    autoRouting.offered &&
    tab !== null &&
    autoRoutingProjectId !== undefined &&
    !isBotProjectId(autoRoutingProjectId) &&
    autoRoutingProjectId !== PIPELINE_EDITOR_PROJECT_ID &&
    autoRoutingProjectId !== PLAN_EXPLORE_CHAT_PROJECT_ID &&
    autoRoutingProjectId !== CODE_REVIEW_CHAT_PROJECT_ID;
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

  // The paired picker's Auto row: shown while the paired computer has Auto
  // on, offered for turning on only as this window's Auto allows (CAN-8345).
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
      // A pick from another provider in a started chat opens the switch
      // dialog: switch this chat in place (CAN-6445) or, for Claude and Codex,
      // continue in a new chat. Only pairs main switches in place open it;
      // every other provider change takes the ordinary path below.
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
      // Picking a concrete model IS the exit from Auto (plan Key Decisions).
      // Cleared here as well as in main so the chip stops reading `Auto`
      // on the same frame as the pick rather than after the canonical patch
      // round-trips.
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

  /**
   * `handleModelChange`, but it reports whether the change actually LANDED.
   *
   * Used only by the recovery flow, which closes a modal on the strength of
   * this call. `setModel` is fire-and-forget and main refuses a cross-provider
   * change on a locked chat, so the ordinary path cannot tell a landed change
   * from a dropped one — and closing the modal over a dropped one is the exact
   * silent dead end CAN-2349 exists to remove. `setModelAndWait` surfaces
   * main's `accepted` answer, which is authoritative for the ORIGINATING chat
   * regardless of which chat the picker is rendering by then.
   *
   * Opening the continue dialog counts as landed: the user gets a visible
   * surface that carries the pick forward, which is the opposite of a silent
   * drop even though no model changed on THIS chat.
   */
  const recoverySourceTarget = ((): typeof targetOverride => {
    const sourceId = tab?.id;
    const scope = targetOverride ?? selectedWorktree;
    if (!sourceId || !scope) return undefined;
    if (targetOverride && targetOverride.chatId !== sourceId) return undefined;
    return useChatStore
      .getState()
      .worktreeChats[
        `${scope.projectId}/${scope.worktreeId}`
      ]?.tabs.some((candidate) => candidate.id === sourceId && candidate.kind !== 'file')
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

  /**
   * CAN-2349 case H — a cross-harness row that can NEVER be continued (an
   * Ollama pair). There is no transient state to wait out, so the picker offers
   * a fresh chat instead of refusing. Seed the model through `createTab`'s
   * `CreateTabTarget`: `setModel(nextModel, targetOverride)` captures the OLD
   * `chatId` on panel-targeted composers, and an async change-model IPC would
   * therefore update the source tab (or no-op) rather than the tab just made.
   *
   * Deliberately does NOT touch the current chat's model — that is the whole
   * difference between this and an ordinary pick, and the reason the picker
   * cannot just call `onModelChange`.
   */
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
  /**
   * Whether case H can actually deliver a new chat.
   *
   * `ModelPicker` derives `canStartNewChat` from `onStartNewChat !== undefined`
   * and clears its pending recovery BEFORE invoking the handler, so offering
   * the affordance without a resolvable target would close the modal and do
   * nothing — a dead click, on the one recovery branch with no async surface to
   * report the failure through. Withholding the prop instead lets the gate fall
   * back to the hard-disabled reason, which at least explains itself.
   */
  const canStartNewChatWithModel = Boolean(targetOverride ?? selectedWorktree);
  const closeContinueDialog = useCallback((): void => {
    setContinuePick(undefined);
    setContinueError(null);
    setContinueRepair(null);
  }, []);

  // Identifies the continue operation currently allowed to own the dialog's
  // state. A run whose token has been retired must not touch `continuePick`,
  // `continueError` or `continueBusy` on its way out, because by then those
  // belong to a different chat.
  const continueRunIdRef = useRef(0);

  // Hiding the pick on a chat switch is not enough on a surface that preserves
  // this component across the switch (Plan Explore and Pipeline Assistant): the
  // pick would still be sitting there, so switching BACK would resurrect the
  // dialog — with a stale error attached — long after the user moved on. Drop
  // it instead.
  //
  // Retiring the in-flight run matters just as much, and clearing the pick
  // alone does not do it. `continueBusy` and the pending callback outlive the
  // switch, so a dialog opened on the next chat would render already-busy
  // (Confirm dead, Cancel disabled) and then be closed, or shown the previous
  // chat's error, whenever the old request finally settled.
  //
  // Keyed off an actual change in tab identity rather than a dependency list:
  // putting `continueBusy` in deps would re-run this when the spinner clears
  // and wipe the very `continueError` the dialog just set.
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
      // Re-check at confirm time: if the active chat moved on, the dialog is
      // already hidden and confirming must not continue the newly-selected chat.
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
          // A retired run still created (or failed to create) its chat in the
          // store — that part is done and correct. It just no longer owns this
          // dialog, so it reports nothing rather than reporting to the wrong one.
          if (continueRunIdRef.current !== runId) return;
          if (result.status === 'handoff-model-unavailable') {
            // An expected precondition with its own repair, not a failure.
            setContinueRepair({
              pick: continuePick,
              unavailable: result.unavailable,
            });
            return;
          }
          setContinueRepair(null);
          if (result.status === 'failed' || result.status === 'refused') {
            // Keep the dialog open so the user sees why nothing happened. The
            // store creates no tab on failure, so there is nothing to roll back.
            // A refusal is an expected precondition, and a failure main already
            // recorded is not recorded again, so the dialog records neither.
            setContinueErrorUnrecorded(
              result.status === 'refused' || result.recorded,
            );
            setContinueError(result.message);
            return;
          }
          setContinuePick(undefined);
        } catch (error: unknown) {
          // `continueTabOnProvider` converts expected failures into a `failed`
          // result, so reaching here means something unexpected threw. Without
          // this the dialog would just stop spinning and silently do nothing.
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

  // Switch this chat to the picked provider in place (CAN-6445). Main parks
  // the current provider's session, and the next turn carries the
  // conversation to the new one; the notice says so in the transcript.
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
    // A turn, queued message, plan or question that arrived while the
    // dialog was open (from another window or the Portal) blocks the switch.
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
        // A paired computer turns Auto off only when it takes the switch.
        if (
          !continuePick.isStillWanted &&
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
        // A paired computer that didn't answer in time may have switched:
        // the chat's notice says so, and its re-read shows the model.
        if (timedOut.unconfirmed) {
          setContinuePick(undefined);
          return;
        }
        if (!switched) {
          // `setModelAndWait` answers false for a refusal, not a failure.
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
        // `setModelAndWait` reports refusals as false, so a throw here is
        // unexpected: record it, and keep the dialog's own explanation.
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

  // Editor selections staged on this tab (CAN-1250). Queued-message editing
  // has no selection chips — chips belong to the live composer only.
  const livePendingSelections = useChatStore((s) =>
    tabId !== undefined ? s.pendingEditorSelections[tabId] : undefined,
  );
  const pendingSelections = isEditingQueued
    ? NO_PENDING_SELECTIONS
    : (livePendingSelections ?? NO_PENDING_SELECTIONS);
  // A live share message the owner attached (CAN-10119): a removable chip;
  // attaching or removing never sends. The live composer only.
  const liveAttachedQuote = useLiveShareQuoteStore((s) =>
    tabId !== undefined ? s.byChat[tabId] : undefined,
  );
  const attachedQuote = isEditingQueued ? undefined : liveAttachedQuote;
  // The chips row owns the (provider-bound) freshness subscription and reports
  // the latest map here for send-time serialization.
  const selectionFreshnessRef = useRef<Record<string, SelectionFreshness>>({});
  const handleSelectionFreshnessChange = useCallback(
    (freshness: Record<string, SelectionFreshness>): void => {
      selectionFreshnessRef.current = freshness;
    },
    [],
  );

  const handleRevealSelection = useCallback(
    (selection: EditorSelectionContext): void => {
      // Passive reveal (chip focused): highlight the range in any editor that
      // currently shows the file, without opening tabs or stealing panels.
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
      // Full open (chip activated): stash the reveal so a newly mounted or
      // still-loading editor picks it up, then open/activate the file tab.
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
  // Match the provider key used by discovery requests. Ollama on Claude
  // retains its local endpoint even though its execution harness is Claude.
  const discoveryProviderType = resolveDiscoveryProviderType({
    model,
    providerType: effectiveProviderType,
    executionHarness: lockedHarness ?? draftExecutionHarness,
  });
  const isAccountHarness = isPlanModeReadOnly(effectiveProviderType);
  // The exact speed requested for this chat's next turn (never a claim about
  // the turn in flight); the legacy boolean never outranks it.
  const storedSpeed = tab ? tabRequestedCodexSpeed(tab) : 'standard';
  // A cloud chat's model is listed by its web core catalog, not the desktop
  // model registry: its thinking levels come from there (CAN-6175 R5).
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
  // The local chat's held agent secrets (U3): the Secrets chip and Codex's
  // Restart to apply. Cloud chats list theirs through the web core (U5).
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
  // The paste guard (U6): a local chat's pasted secret is held out of the
  // editor and its draft until the person sends it anyway or as a secret.
  const syncPastedText = useCallback((): void => {
    setValue([...editor.children]);
  }, [editor]);
  const { interceptPaste: interceptSecretPaste, notice: pastedSecretNotice } =
    usePastedSecretGuard({
      editor,
      // Only chats whose agents can use a chat secret: not cloud chats (their
      // secrets live in the cloud) and not App Advisor, which has no secret
      // tools.
      scope:
        !nonLocalProject &&
        !(composerProjectId !== undefined && isBotProjectId(composerProjectId))
          ? approvalModeTarget
          : undefined,
      readOnly,
      onInserted: syncPastedText,
    });
  // CAN-6444 — this local chat's model can't run for this account; offer the
  // user's own gateway model before send. Cloud chats bill in the web core.
  const unbillableModelCandidate = useUnbillableModelSwitch(
    !nonLocalProject
      ? (pendingModelChange?.model ?? model ?? fallbackModel)
      : undefined,
  );
  // A chat with conversation state is locked to its provider and harness; the
  // one-click switch is offered only when the gateway model keeps both, so it
  // never needs a cross-harness continue the picker would gate.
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
  // A chat whose AI gateway is off or removed keeps its model and says so,
  // offering the default a new chat would start on. It never moves on its
  // own, so it can't start billing a hosted model behind the user's back.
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
  // The default can itself be unavailable, or out of this chat's harness;
  // the notice still explains why.
  const strandedGatewaySwitchModel = strandedSwitchTarget(
    tab ?? undefined,
    strandedSwitchModel,
  );
  // CAN-8293 — this local chat's Ollama model can't run right now. The chat
  // keeps it, and sending still fails locally; this says why before typing.
  // Local projects only: a paired computer's Ollama isn't readable here.
  const savedLocalModelUnavailable = useLocalModelUnavailable(
    !nonLocalProject && !readOnly && !isEditingQueued ? model : undefined,
  );
  const localModelUnavailable =
    pendingModelChange === undefined || pendingModelChange.model === model
      ? savedLocalModelUnavailable
      : null;
  // Why the web core refused this cloud chat's last send (CAN-6364).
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
  // Why the host refused this chat's last send before saving it: the web
  // core for a cloud chat, or main for a local one (CAN-6701, an enforced
  // organization gateway). Either way the draft is back in the composer.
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
  // A cloud chat's Stop: Stopping… until its turn ends, or why it couldn't
  // stop yet (CAN-6592).
  const cloudStop = useChatStore((s) =>
    sendRefusalTarget === null
      ? undefined
      : presentedCloudStop(
          s.worktreeChats[
            `${sendRefusalTarget.projectId}/${sendRefusalTarget.worktreeId}`
          ]?.tabs.find((entry) => entry.id === sendRefusalTarget.chatId),
        ),
  );
  // A cloud chat's skills, plugins and MCP servers are its web core
  // catalog's, in the picker the web's cloud chats use (CAN-6175 R5).
  // A tab this window created keeps the id it minted, which the web core
  // backend maps to the chat's own once it sends the creation: read on every
  // render, since the tab itself doesn't change when that happens.
  const cloudTabId = webCoreProjectId === undefined ? undefined : tab?.id;
  const cloudChatId =
    cloudTabId === undefined ? null : webCoreChatId(cloudTabId);
  // A paired chat picks from that computer's catalog (CAN-8379), where that
  // computer announces both `settings` and `pluginCatalog`.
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
  // The unlock bills the navigation context, so a cloud chat lists its
  // owner's locked models only when that context is the owner (CAN-6937).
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
  // A cloud chat the web core names no model for reads Model (CAN-6365).
  const webCorePickerRows = useMemo(
    () =>
      webCoreModels === undefined
        ? undefined
        : webCorePickerModels(webCoreModels, model),
    [model, webCoreModels],
  );
  // A model the owner's library keeps locked is listed locked, as on the web,
  // and its action starts the same unlock a local chat's locked row does. It
  // names no model, so nothing is selected or sent with one (CAN-6937).
  const webCoreUnlockAccess = useWebCoreModelCatalogStore((state) =>
    webCoreProjectId === undefined || !webCoreUnlockable
      ? undefined
      : webCoreLockedAccess(state, webCoreProjectId),
  );
  const unlockModels = useUnlockModelsAction(creditsScope);
  // An unlock that couldn't open says so here, in the composer that started
  // it, never as a toast.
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
                  // Already unlocked: list the models as they now are.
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
  // A cloud chat's fast mode runs where its model's catalog says so, and is
  // the window's choice for its sends (CAN-6322).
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
  // Which providers the paired computer can run for this task, so its
  // Cursor, Copilot, Antigravity and OpenCode rows open when ready there
  // (CAN-8351): the sidebar store reads that computer's snapshot for this
  // task while this chat is open. Its release drops this composer's task only.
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
  // The open task's catalog, from that computer's own snapshot for it
  // (CAN-8352): undefined while its read is out, 'failed' when it failed.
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
  // A paired computer's chat takes the pick on that computer (CAN-8345). A
  // pick from another provider in a started chat opens the same switch
  // dialog, and only its Switch chat sends the move as confirmed.
  const handlePairedModelChange = useCallback(
    (modelId: ChatModel, harness?: ModelHarness): void => {
      if (scopeCapabilities.chatModelChange !== true) return;
      // The route the paired computer runs the pick on (CAN-8352).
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
      // No separate Auto-off write: the paired computer turns Auto off only
      // when it takes the model, so a refused pick leaves Auto as it was.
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
  // A paired computer's chat offers the levels from its one source
  // (CAN-8142): what that computer lists for the model, else the defaults
  // of the harness that runs the chat, else none.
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
  // The Codex speed route is this computer's: non-local chats never read it.
  const localSpeedControl = supportsFastMode && !nonLocalProject;
  // Thinking controls follow the captured (locked) or effective execution
  // harness — a Codex-harnessed gateway/Ollama model shows Codex effort
  // semantics — while billing, fast-mode, and source-specific affordances
  // keep following the model's source provider.
  const thinkingHarness = useThinkingHarness({
    lockedHarness,
    executionHarness: draftExecutionHarness,
    model,
    effectiveProviderType,
  });
  const isCodex = thinkingHarness === 'codex';
  // Capability lookups must follow the billing route the session executes
  // on: an AI-Credits-routed chat displays and cycles the gateway-advertised
  // set, not the model's native tiers.
  const aiCreditsRouted = tab ? isTabAiCreditsRouted(tab) : false;
  // Speed availability follows this chat's actual route: its model, Auto
  // routing, captured harness, and billing lane. Only Codex chats read it.
  const speedControl = useContextualCodexSpeedControl({
    enabled: localSpeedControl || (!nonLocalProject && isCodex),
    context:
      tab && composerProjectId && composerWorktreeId
        ? {
            kind: 'chat',
            projectId: composerProjectId,
            worktreeId: composerWorktreeId,
            chatId: tab.id,
          }
        : null,
    revalidationKey: JSON.stringify([
      lockedHarness ?? draftExecutionHarness,
      tab?.aiCreditsRouting,
      tab?.subscriptionBillingOverride,
    ]),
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
  // A cloud or paired model that runs fast mode without effort levels gets
  // the speed-only panel, as does any fast-mode model with a single level.
  const effortControl = composerEffortControl({
    effortVisible,
    supportsFastMode,
    runsElsewhere: nonLocalProject,
    singleLevel: supportedThinkingLevels.length === 1,
  });
  // Tiers the model does not support display as the nearest lower supported
  // tier (e.g. `ultra` on non-Ultra models) while the canonical stored value
  // is preserved until the user cycles. Gateway-advertised supported levels
  // are honored through the hydrated model registry.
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
  // A model that cannot run Ultra fast steps the chat down to Fast (or
  // Regular) rather than holding a choice its next turn would be refused.
  const localRequestedSpeed = useCodexSpeedDowngrade({
    enabled: localSpeedControl,
    speed: storedSpeed,
    control: speedControl,
    apply: (next): void => void setSpeed(next, targetOverride),
  });
  // A cloud chat offers Regular and Fast.
  const requestedSpeed: CodexSpeed =
    webCoreProjectId === undefined
      ? localRequestedSpeed
      : webCoreFastMode
        ? 'fast'
        : 'standard';
  // A cloud chat, and a paired computer's (CAN-8142), switch between Regular
  // and Fast; the route that offers Ultra fast is the running computer's.
  const nextSpeed: CodexSpeed =
    webCoreProjectId === undefined && pairedComputerProjectId === undefined
      ? nextCodexSpeed(requestedSpeed, speedControl.states)
      : requestedSpeed === 'fast'
        ? 'standard'
        : 'fast';
  // Speed applies to the next turn; an active turn is never interrupted.
  // Regular → Fast → Ultra fast, where the route offers it.
  const cycleSpeed = useCallback((): void => {
    void setSpeed(nextSpeed, targetOverride);
  }, [setSpeed, nextSpeed, targetOverride]);
  // Live session pending exit (from global store) or restored from persistence
  // A paired chat's plan shows on its card wherever it runs: read-only from
  // a computer that doesn't serve its approval here (CAN-8569).
  // Canonical runtime decides whether a turn is running (a pending sending
  // lease counts until main acknowledges it), never the tab's local status.
  // Awaiting plan approval is treated as turn-ended (no cancel button, no
  // spinner).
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
  // A paired chat's revise turn leaves the exit on the tab until it commits:
  // the card waits, so Stop stays (CAN-8569).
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

  // The waiting plan whose unsent comments the prompt warns about. The exit
  // must be in this composer's own scope; identifiers from another scope
  // (a persisted exit read against a different selected worktree) are never
  // combined, so the notice is simply absent.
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
  // Copy plan copies this proposal's own Markdown, never the serialized tool
  // input `getPendingPlanText` falls back to (CAN-5354).
  const pendingPlanCopy = useMemo((): PlanCopyState | undefined => {
    if (pendingExit === null) return undefined;
    const plan = pendingExit.toolInput.plan;
    return planCopyStateFromMarkdown(typeof plan === 'string' ? plan : null);
  }, [pendingExit]);

  // A waiting plan turns the composer into the plan-approval prompt.
  // Closing it (x, Escape) keeps the plan waiting: Plan's chip beside
  // + then reads "Plan ready" and reopens it. The choice is per plan request,
  // so the next plan asks again.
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

  // A waiting question turns the composer into the question prompt, as a
  // plan does. Closing it (x, Escape) keeps the question waiting: the
  // "Question" chip beside + then reopens it. A question asks before a plan.
  // App Advisor asks through its own store rather than the chat's MCP
  // questions: its composer takes the question its chat asked, and one whose
  // chat is not in this Work Entry (or names none), so a question is never
  // out of sight. It never takes another Bot's question (CAN-9867), nor an
  // Orchestrator question another Work Entry asked (CAN-9517), except a
  // custom Bot's or the Primary's while the page can't show those; it
  // answers through that store.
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
  // The page leaves the Orchestrator's Primary and every custom Bot once Labs
  // reports Bots off (`BotWriteAdmissionSync`, BOTS-20).
  const botsKnownOff = useLabsExperimentKnownOff(BOTS_EXPERIMENT_ID);
  // CAN-8111: a new local chat that starts on a replacement for the saved
  // default says so. A chat with messages, or whose model someone picked,
  // does not.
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
  // A RequestSecrets call: its own form, never the question's answers.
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
  /** The composer box is asking something: a question or a plan. */
  const promptOpen = questionPromptOpen || planCardOpen;
  const readOnlyPlanHolds = readOnlyPlanHoldsComposer({
    planCardOpen,
    questionPromptOpen,
    planReadOnlyHint,
  });
  const questionPlaceholder = questionPromptPlaceholder(
    questionPrompt.prompt.question,
  );

  // A cloud chat's sent turn runs before Core names it: Stop stays in place
  // from Send until the turn ends, and cancels it by its receipt (CAN-6592).
  const cloudTurnStarting = useWebCoreStartingTurnStore(
    (s) =>
      sendRefusalTarget !== null &&
      s.byChat[liveReplyKey(sendRefusalTarget)] === true,
  );
  const isStreaming =
    (composerTurn.activity !== 'idle' || cloudTurnStarting) && !pendingExit;
  // The running reply keeps the settings it started with (CAN-7356), so say
  // before sending that a new message will queue. A paired chat follows its
  // host's own rule, which an older host may still gate on Labs, so this
  // computer doesn't speak for it.
  const sessionSettingsChanged = useChatTabRenderState(
    composerChatTarget,
    ({ runtime }) =>
      runtime?.steeringCapabilities?.steerBlockedReason === 'settings_change',
  );
  const showSettingsNextTurn =
    isStreaming &&
    sessionSettingsChanged &&
    pairedComputerProjectId === undefined;
  // Read again when a secret request appears or settles here, and when a
  // turn ends: a request answered elsewhere (the web) before this window saw
  // it still adds secrets.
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
  // The chat's sandbox as the web core reports it (CAN-6766): null for a
  // local chat, or before the web core has said.
  const cloudSandboxState = useCloudSandboxState(
    sendRefusalTarget === null ? null : liveReplyKey(sendRefusalTarget),
  );
  // A turn still starting on a project that is asleep or waking ends only
  // once the project wakes. On an awake project, or one whose state is
  // unknown, Stop reads plain Stopping… (CAN-6759, CAN-6766).
  const cloudTurnWaitsForWake =
    cloudTurnStarting &&
    (cloudSandboxState === 'asleep' || cloudSandboxState === 'waking');
  // A sent cloud Stop on such a turn: Stop's tooltip says what it waits for,
  // and the status row shows it (CAN-6721).
  const cloudStopWaitsForWake =
    isStreaming &&
    pendingModelChange === undefined &&
    (cloudStop === 'stopping' || cloudStop === 'retryable') &&
    cloudTurnWaitsForWake;
  // A model or thinking-level change made mid-turn on a session that applies
  // setters only from its next turn (OpenCode) shows as pending beside the
  // controls until that turn ends.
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
  // The turn a Stop was pressed for, so Stop keeps its slot until that turn
  // ends even if the person types (a local cancel has no pending state of
  // its own). Null once nothing runs.
  const runningTurnId = useChatTabRenderState(
    composerChatTarget,
    ({ runtime }) => runtime?.activeTurn?.userMessageId ?? null,
  );
  const [stopPressedForTurn, setStopPressedForTurn] = useState<
    string | null | undefined
  >(undefined);
  useEffect(() => {
    if (!isStreaming) setStopPressedForTurn(undefined);
  }, [isStreaming]);
  const stopPressedHere =
    stopPressedForTurn !== undefined && stopPressedForTurn === runningTurnId;
  const handleCancelRunningChat = useCallback((): void => {
    if (chatSendDisabled) return;
    setStopPressedForTurn(runningTurnId);
    void cancelSession(targetOverride);
  }, [cancelSession, chatSendDisabled, runningTurnId, targetOverride]);
  useCancelRunningChatShortcut({
    // A cloud Stop already sent waits for its turn to end.
    enabled: isStreaming && !chatSendDisabled && cloudStop !== 'stopping',
    // Only the active panel owns document-level composer shortcuts. Keeping
    // this separate from `enabled` prevents panel-focus handoffs from
    // disarming a still-running chat's confirmation.
    active: composerShortcutsEnabled && !isEditingQueued,
    onCancel: handleCancelRunningChat,
    chatKey: cancelShortcutChatKey,
    ownerDocument: cancelShortcutOwnerDocument,
    targetRootRef: cancelShortcutTargetRootRef,
  });

  // Only a turn main runs qualifies, never an unacknowledged send, and the
  // warning waits for a fresh read to confirm that same turn.
  const stuckMinutes = useStuckAgentTimer(
    composerTurn.activity === 'active' &&
      !pendingExit &&
      tab?.hasActiveAgentStep !== true,
    lastEventAt,
    tab?.id,
    composerTurn.confirmStuckTurn,
  );
  // A closed stuck warning returns when the turn stalls again or the tab
  // changes.
  const stuck = stuckMinutes !== null;
  const [stuckDismissed, setStuckDismissed] = useState(false);
  useEffect((): void => {
    setStuckDismissed(false);
  }, [stuck, tab?.id]);
  // A closed Stop failure returns after the next Stop attempt fails.
  const [stopFailedDismissed, setStopFailedDismissed] = useState(false);
  useEffect((): void => {
    setStopFailedDismissed(false);
  }, [cloudStop]);

  const localResourceGuardBlock = useResourceMonitorStore(
    useShallow((s) => {
      const snapshot = s.snapshot;
      if (!snapshot || snapshot.guards.chatTurns.blocked !== true) {
        return null;
      }
      const { chatTurns } = snapshot.guards;
      const memoryCritical = snapshot.pressure.level === 'critical';
      return {
        reason: memoryCritical ? 'memory' : 'concurrency',
        maxConcurrentTurns: chatTurns.maxConcurrentTurns,
      };
    }),
  );
  // Local memory and concurrency pressure apply to turns running on this
  // computer, not turns dispatched to a paired computer.
  const resourceGuardBlock =
    pairedComputerProjectId !== undefined ? null : localResourceGuardBlock;
  const isResourceGuardBlocked = resourceGuardBlock !== null;
  // Follows the "Sending paused" title on the same line: the cause, then
  // what lifts it.
  const resourceGuardMessage: string | null = resourceGuardBlock
    ? resourceGuardBlock.reason === 'memory'
      ? 'Memory pressure is high, so sends resume when active work finishes.'
      : resourceGuardBlock.maxConcurrentTurns !== null
        ? `${brandText.appName} is at its limit of ${String(resourceGuardBlock.maxConcurrentTurns)} concurrent chat turn${resourceGuardBlock.maxConcurrentTurns === 1 ? '' : 's'}, so wait for one to finish before sending another.`
        : 'Sends resume when active work finishes.'
    : null;

  const [pluginsModalOpen, setPluginsModalOpen] = useState(false);
  // Inherited default layers (project, global, and the globals the project
  // turned off) frozen when the plugins modal opens: display and the
  // save-time split must use the same snapshot, or a defaults change landing
  // mid-modal would misclassify entries (an added default would look turned
  // off, a removed one would get pinned as local). `null` = the chat does not
  // inherit defaults.
  const [pluginsModalInheritedLayers, setPluginsModalInheritedLayers] =
    useState<InheritedPluginLayers | null>(null);
  const [pluginsModalOrganization, setPluginsModalOrganization] = useState<
    OrganizationLayerView | undefined
  >(undefined);
  // The project layer the modal's save is split against, when the chat
  // inherits one (null: the project has none), which main checks the stored
  // defaults against (CAN-9977). Undefined: the chat inherits no project layer.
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
    // Retries a failed startup hydration and waits before mounting the picker.
    // Opening against an unhydrated empty overlay would render globally
    // supplied plugins unchecked and make unchecking them a silent no-op.
    const hydrated = await useGlobalPluginDefaultsStore.getState().hydrate();
    const defaultsStore = useGlobalPluginDefaultsStore.getState();
    if (globalOverlayEligible && (!hydrated || !defaultsStore.hydrated)) {
      addToast(
        'Could not load global plugin defaults. Try opening Plugins again.',
        'error',
      );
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
    // The organization layer is read before the picker opens, so it shows
    // the shared items and a save keeps their owners (CAN-6237).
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
    addToast,
    cloudPluginsTarget,
    globalOverlayEligible,
    overlayProjectId,
    overlayWorktreeId,
    localPluginControls.modal,
    pairedPluginsTarget,
    tabInheritsProjectDefaults,
    webCoreProjectId,
  ]);
  const [linearPickerOpen, setLinearPickerOpen] = useState(false);
  const [pipelineModalOpen, setPipelineModalOpen] = useState(false);
  const [pipelineRunning, setPipelineRunning] = useState(false);
  const [pipelineRunError, setPipelineRunError] = useState<string | null>(null);
  const [handoffLoading, setHandoffLoading] = useState(false);
  const [handoffError, setHandoffError] = useState<string | null>(null);
  // The summary model couldn't run: the read-only notice offers its repair.
  // Keyed to the tab that handed off, since this composer outlives tab
  // switches and Hand off acts on whichever tab is active.
  const [handoffRepairState, setHandoffRepair] = useState<{
    readonly tabId: string | undefined;
    readonly unavailable: HandoffSummaryModelUnavailable;
  } | null>(null);
  const handoffRepair =
    handoffRepairState !== null && handoffRepairState.tabId === tabId
      ? handoffRepairState.unavailable
      : null;
  // Which hand off is running, so only its own button shows busy.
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
  // Recommendations this chat's effective selections don't turn on yet
  // (CAN-8460 phase 05a): the Plugins row says how many.
  // The list filters by the organization's tracked project, not this
  // computer's workspace: only a workspace bound to one has its cues.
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

    // Check per-tab loading first, then worktree-level loading.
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

  // Prebuilt invocable-inventory cache for the execution harness. Read-only;
  // the menu never scans skill/plugin folders on open.
  const inventoryProviderType = thinkingHarness;
  const invocableInventory = useInvocableInventory(inventoryProviderType);

  // Flatten the tab's selected Collections into their enabled skill/plugin refs
  // so already-enabled (via a Collection) inventory rows can be excluded. Loaded
  // through the renderer-accessible collection configs; no file parsing here.
  const collectionIdsKey = (
    effectivePluginSelections?.collectionIds ?? []
  ).join('\n');
  const [collectionEnabledRefs, setCollectionEnabledRefs] =
    useState<CollectionEnabledRefs>(NO_COLLECTION_REFS);
  // Each selected Collection's MCP refs, for the ids they were loaded for:
  // the recommendation cue credits the tools a Collection turns on and
  // waits for them (CAN-8460).
  const [collectionMcpRefs, setCollectionMcpRefs] = useState<CollectionMcpRefs>(
    NO_COLLECTION_MCP_REFS,
  );
  // Whether a selected Collection is disabled, read only while some are
  // selected: the status enumeration isn't free.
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
  // The hint asks the member to connect: only tools with no usable account
  // (the cue above also counts connected tools the chat doesn't turn on).
  const recommendedToConnect = useMemo(
    () => recommendedOffItems.filter((item) => !item.hasUsableAccount),
    [recommendedOffItems],
  );

  // Merge discovered and cached inventory rows for every composer entry point.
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
  // The composer's text as the editor holds it now (CAN-6614 Copy draft).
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

  // Terminal mode: when the first non-whitespace character of the draft is `!`,
  // the composer switches into a "send the rest of the line as a shell command"
  // mode. Standalone-chat projects have no worktree-scoped terminal drawer to
  // send the command into, so the mode is gated on a real worktree. The shared
  // hook parses the command and owns the send's error/reset behavior; the run
  // itself is wired below, once the terminal target is known.
  const terminalModeEnabled =
    !disableTerminalMode &&
    scopeCapabilities.terminalPty === true &&
    selectedWorktree !== null &&
    selectedWorktree !== undefined &&
    !isCoworkChatTarget(selectedWorktree.projectId) &&
    // A paired task's shell isn't this computer's terminal drawer.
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
  // Live share room mode (CAN-10563): while someone else is in this chat,
  // an empty composer's messages go to everyone and the agent acts only on
  // `@agent`. Null where room mode doesn't apply; the composer is unchanged.
  const roomComposer = useLiveShareRoomComposerState({
    editor,
    chatId: tabId,
    draftText: serializedDraft.text,
    enabled: !isEditingQueued && !isTerminalMode && !readOnly,
    scheduled: tab?.scheduledSendDraft?.runAt !== undefined,
    sync: () => setValue(structuredClone(editor.children)),
  });
  const roomMode = roomComposer?.mode === 'room';
  // Why the last room message didn't go; its draft came back.
  const [roomPostError, setRoomPostError] = useState<string | null>(null);
  // Why the attached room messages can't go with this send.
  const roomBlockedReason =
    roomComposer !== null &&
    roomComposer.recipient === 'agent' &&
    roomComposer.attachments.length > 0
      ? liveShareRoomBlockedReason(
          tab?.scheduledSendDraft?.runAt !== undefined,
          serializedDraft.text.trim(),
        )
      : null;
  // Something drawn above the editor inside the box in room mode: the
  // attached room messages or why a room send can't go.
  const roomHasRowsAboveEditor =
    roomComposer !== null &&
    (roomComposer.attachments.length > 0 ||
      roomBlockedReason !== null ||
      roomPostError !== null);
  // A room message to everyone starts no turn: send takes the room send.
  const roomSendTone =
    roomMode && roomComposer?.recipient === 'everyone' ? 'neutral' : 'accent';
  // Whether a send now asks to steer the running turn or waits in the queue
  // (CAN-7353). Only this composer's own native send carries the request.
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
  // What ⌘↵ sends instead while a turn runs; null when it would queue too.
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
    // A text-only editor offers no `/`, `$` or `@` picker: each lists this
    // computer's skills, plugins or files (CAN-8586).
    enabled: !isTerminalMode && !readOnly && pickersEnabled,
    // In room mode `@` mentions Agent or a person (CAN-10563).
    at: !roomMode,
    dollar: isCodex,
    // The scope is the composer's target only. A harness or provider switch
    // commits in main after the picker already reads the new model, so a `/`
    // typed in that window has Claude's rows open when the switch lands; the
    // rows re-project from `commands` for the new harness, whereas a scope
    // reset would dismiss the typed trigger and the menu would not return.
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

  // The `!` typeahead: approved repository scripts for the terminal-mode
  // draft. Selecting one only fills the box; the next Enter runs it.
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
  // Workspace items (notes/prompts/attachments) as extra `@` candidates.
  // Lazy-loaded per selection; prompt mentions expand at send time.
  // Scope to the composer's actual target: a `targetOverride` panel (cowork
  // work-entry chats and other embedded surfaces) may not match the globally
  // selected worktree, so prefer it just like `slashCommandTarget`. Without
  // this, cowork prompt @-mentions never expanded — the send-time
  // `expandPromptMentions` call keys off `mentionProjectId`, which was null/
  // mismatched for cowork panels and left the raw prompt path in the message.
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
      // Fallbacks must be the stable module-level empties: a fresh `[]` per
      // snapshot makes useShallow always see a change and loops the
      // useSyncExternalStore subscription (React max-update-depth crash).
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
  // The menu opened: list the inventory cache again so the backend can
  // re-check the inherited Cursor folders (home skills, the Cursor app's
  // plugin cache), which no Canopy mutation marks stale. Answered from the
  // cache; a change arrives as the usual inventory push.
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
  // A host's hint for this composer (the New Bot setup's steps); null
  // elsewhere, so the composer keeps its own placeholder.
  const hostPlaceholder = useContext(ComposerPlaceholderContext);
  const chatPlaceholder = useMemo(
    () => defaultChatPlaceholder(slashTypeaheadEnabled, fileTypeaheadEnabled),
    [fileTypeaheadEnabled, slashTypeaheadEnabled],
  );

  // -------------------------------------------------------------------------
  // Existing-session scheduled send + usage-limit resume
  // -------------------------------------------------------------------------

  // Genuine native persisted-chat target. Code worktree, Cowork, and App
  // Advisor composers all opt in explicitly when they render through a
  // `targetOverride`; embedded mirrors (pipeline editor, plan-explore, archived
  // transcripts) stay excluded. `workspaceId` in the automation action maps to
  // projectId for every supported context.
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

  // The chat a Mod allow applies to: its repository finds a skills folder.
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

  // Code-worktree-only actions remain scoped to real worktrees. Cowork and App
  // Advisor share scheduling, but do not gain worktree-specific plan detection
  // or the per-worktree "Just this time" routing override as a side effect.
  const worktreeChatTarget = useMemo(() => {
    if (!sessionChatTarget) return null;
    if (
      // Default Bot only: `global` is the legacy Orchestrator slot.
      sessionChatTarget.projectId === APP_ADVISOR_PROJECT_ID &&
      sessionChatTarget.worktreeId === APP_ADVISOR_WORKTREE_ID
    ) {
      return null;
    }
    return isCoworkChatTarget(sessionChatTarget.projectId)
      ? null
      : sessionChatTarget;
  }, [sessionChatTarget]);
  // A cloud chat runs in the web core, which draws no Mod surface: it never
  // asks this computer's main process about one.
  const modSurfaceChat =
    sessionChatTarget !== null &&
    !isWebCoreScope(sessionChatTarget.projectId) &&
    !isPairedComputerId(sessionChatTarget.projectId)
      ? sessionChatTarget
      : null;
  // A Claude Mod's toasts show as the app's own, under the Mod's name, in
  // every native Claude chat (worktree, Cowork and App Advisor).
  useClaudeModSurfaceToasts(modSurfaceChat, (toast) =>
    addToast(toast.text, 'info', undefined, {
      title: toast.plugin,
      // A Mod's text can hold conversation content, as its status lines can.
      blockMessageFromReplay: true,
      ...(sessionChatTarget ?? {}),
    }),
  );
  // A Claude Mod reads and fills this chat's draft, and reads the person's
  // selection in its transcript, only through this composer (site group M3).
  const claudeModComposer = useMemo<ClaudeModComposerAnswerer>(
    () => ({
      read: (): { text: string; cursor: number } => readEditorDraft(editor),
      fill: (fill): (() => boolean) | null => {
        const root = composerRootRef.current;
        // A fill is a change the person sees: never into a hidden composer,
        // nor while a dialog holds the keys.
        if (
          root === null ||
          !isComposerVisible() ||
          root.ownerDocument.querySelector(
            '[role="dialog"][aria-modal="true"]',
          ) !== null
        ) {
          return null;
        }
        // The fill, and its take-back for main's withdrawal.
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
  // No Mod composer state while a Mod flag is off: the composer answers
  // nothing and reports no use.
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

  // General chat target valid on EVERY surface (worktree, standalone, App
  // Advisor, pipeline editor, plan-explore). Unlike `worktreeChatTarget` this is
  // populated for `targetOverride` surfaces too, so shared banners keyed by
  // target (e.g. the AI Credits routing status) render everywhere (CAN-838).
  const modelDefaults = useChatStore((s) => s.modelDefaults);
  // CAN-1929 dead end: no (lane, model) pair is both payable and allowed by
  // org policy. Recomputed against `providerAvailability` because that is what
  // changes when the underlying lane facts settle — `resolveLaneForTarget`
  // itself reads the module-level runtime, not props.
  //
  // `resolveLaneForTarget` also reads module-level runtimes React cannot see —
  // the billing-lane availability written from an app-root effect, the policy
  // snapshot, and the model-registry/gateway-catalog hydration flags. None of
  // those move `providerAvailability` or `modelDefaults`, so the memo is
  // subscribed to their version counters as well; otherwise the banner stayed
  // stale through exactly the hydration that would have cleared it.
  //
  // The third argument is the same getter: these are module-level renderer
  // singletons with no server counterpart, and the static-markup render path
  // used by the component health tests requires it to be present.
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
          // Whether an org model policy is ACTUALLY in force (CAN-2436).
          //
          // `missing` / `lanesNeeded` cannot answer this. The resolver derives
          // `lanesNeeded` from `policyAllowedLanes`, and a lane drops out of
          // that set either because policy blocked its candidates OR simply
          // because no candidate is runnable on it — a gateway-only default
          // leaves `['ai-credits']` with no org involved at all. The banner
          // uses that same shape to say "your organization only allows…", so
          // without this flag it invents an organization the user may not have.
          //
          // An empty policy set means no restriction: `isModelBlocked` tests
          // membership, so nothing is blocked and the dead end is about
          // billing, not allowance.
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
  // What an Agent that inherits the default would run on in this chat.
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

  // The approval dock shows above this composer whenever its chat has a
  // pending approval and no queued message is being edited (CAN-4997).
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
  // Next prompt suggestions (a setting, on by default): only a native
  // session composer, whose chat main sends them for, offers one.
  const promptSuggestionsEnabled = usePromptSuggestionsEnabled();
  const promptSuggestionTarget = promptSuggestionsEnabled
    ? sessionChatTarget
    : null;
  const promptSuggestionEntry = usePromptSuggestionEntry(
    promptSuggestionTarget,
  );
  // A suggestion follows the turn it came from; a later send makes it stale.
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
  // A newly displayed approval card takes focus only from the body or this
  // composer with no draft (`approval-focus-policy.ts`), evaluated now.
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
      // Timed by useRefocusAfterPromptClose below, which follows the
      // composer into a popped-out window's document.
      typedRecently: typedRecently(doc),
    });
  }, [editor, isComposerVisible]);
  // After the last approval that owned focus is answered, focus returns to
  // the composer with its draft intact; a hidden composer declines.
  const focusComposerAfterApproval = useCallback((): void => {
    if (!isComposerVisible()) return;
    focusEditor(editor);
  }, [editor, isComposerVisible]);

  // Main reports that it is behind the agent (phase 15c). While it is, the
  // composer says so instead of warning that the agent might be stuck.
  const catchingUpLag = useCatchingUpLag(bannerTarget);

  // Per-chat billing framework toggle for the model picker. Shown only when the
  // current model's provider has BOTH a native login and an AI Credits balance
  // (`nativeAuth && creditsEligible`); otherwise the single available framework
  // is chosen implicitly, exactly as before. The derived `value` prefers the
  // explicit per-tab bits, then falls back to the live routing-active signal so
  // the default is truthful when a global routing mode is silently routing.
  const billingRoutingActiveForChat = useAiCreditsRoutingActive(bannerTarget);
  const modelGatewayEnforced = useModelCatalogStore(
    (state) => state.modelGatewayEnforced,
  );
  const modelForBilling = model ?? fallbackModel;
  // A persisted model can disappear from the registry between launches. Keep
  // the composer renderable and prefer its persisted provider when available.
  const billingProvider =
    getProviderForModel(modelForBilling) ?? effectiveProviderType ?? 'claude';
  // Whether this chat's model, and the default credits model, can bill to AI
  // Credits (CAN-4900). The usage-limit banner, the provider list's credits
  // row and its switch to the credits model, and stale-routing cleanup all
  // read these. The answer
  // depends on the gateway catalog, so it re-derives when model facts change.
  const creditsModelRoutability = useMemo(
    () => resolveCreditsModelRoutability(modelForBilling),
    // Re-derive when the gateway catalog hydrates; React cannot see it.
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
  // Stored "just this time" routing stops after its reset time or a native
  // account change; main ignores it from then on, so the composer does too
  // (CAN-4200).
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
  // Single pure resolver drives BOTH the picker toggle and the AI Credits
  // banner, so they can never disagree. It locks the toggle (with a reason)
  // when only one billing framework is possible for this model + account, and
  // reports the effective framework plus `aiCreditsBannerVisible` — the
  // banner's own gate, deliberately narrower than `framework === 'ai-credits'`
  // for gateway-only models. Native-capable models keep the switch while auth
  // is inconclusive; a confirmed sign-out with available credits and no
  // explicit subscription override locks to credits, so the card offers no
  // switch (CAN-5349), unless routing mode is `off` and the chat has no
  // explicit credits choice: then nothing bills, no card shows, and the No
  // billing source banner offers the choice (CAN-7062). Applies streaming or
  // idle.
  //
  // The routing mode comes from the unscoped AI Credits usage cache, which the
  // composer's UsageIndicator already subscribes to (`useChatAccountSource`),
  // so this read adds no IPC and re-renders only when that snapshot changes.
  // `null` until loaded keeps the CAN-5349 lock rather than flashing the banner.
  const { routingMode: aiCreditsRoutingMode } = useAiCreditsUsage();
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
    ],
  );
  // How long this chat stays on AI Credits (CAN-7484, CAN-8724). One answer
  // feeds both the card and the picker's chat-wide switch: the resolved
  // framework first, then this chat's effective routing, then the account
  // mode. A reset on an inactive or persistent record is ignored.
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
  // One owner for the credit notice slot: a held message, then the No
  // billing source notice, then the "Using AI Credits" card.
  // Only a presented credits-held queue row is a held message (CAN-8894). A
  // pending refusal still suppresses the card, as a no-billing-source state.
  const creditNotice = creditNoticeVisibility({
    creditHeld: tab?.queuedCreditHeld === true,
    noBillingSource:
      billingResolution.lockKind === 'no-billing-source' ||
      tab?.aiCreditsNoBillingSource !== undefined,
    aiCreditsBannerVisible: billingResolution.aiCreditsBannerVisible,
  });
  // Nothing can pay for the next turn (billing setup gate, 2026-11-25): the
  // billing resolver's No billing source lock, or a confirmed lane dead end.
  // Only Claude and Codex models are judged, and only where the No billing
  // source notice renders, so a blocked send always has a notice to point at.
  // The send control stays enabled: Send and Enter reach `handleSend`, which
  // keeps the draft and asks the notice for its provider list (a policy dead
  // end only focuses the notice, which already says to contact an admin).
  // Entries that bypass this composer (Remote Control, automations, the
  // queue) rely on main's typed refusal.
  //
  // The CAN-7062 lock shares `lockKind: 'no-billing-source'` but is a consent
  // state, not a dead end: credits CAN pay, nobody chose them. That send keeps
  // reaching main, whose typed refusal ("You're signed out of …") returns the
  // prompt to the composer; only spendable-credits-free locks block here.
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
  // Whether the "Using AI Credits" card will show once this chat can spend
  // credits. Credits bought from the No billing source banner are confirmed
  // in that card, and the CTA learns of a purchase before this composer's
  // eligibility read does; the banner waits for the card instead of flashing
  // its own notice first (CAN-5160).
  //
  // In the signed-out `off` state (CAN-7062) a funded chat resolves to the
  // No billing source lock, and a purchase from this chat counts as choosing
  // credits for it (`onCreditsArrived`), so the expected outcome is the
  // consented credits lock and its card, not the banner again. Judged on the
  // funded resolution: a buyer starts with no credits, where the current lock
  // is `'no-credits'`.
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
    // The signed-out `off` lock (CAN-7062) bills nothing, but the picker still
    // shows the toggle off and locked, with the shared reason and sign-in
    // remedy.
    if (!toggleVisible) return undefined;
    if (!framework && lockKind !== 'no-billing-source') return undefined;
    const autoLaneLocked = autoSelected && hasStartedSession;
    return {
      value: framework ?? 'subscription',
      allowUnverifiedSubscription: tab?.subscriptionBillingOverride === true,
      disabled: toggleDisabled || autoLaneLocked,
      provider: billingProvider,
      ...(autoLaneLocked
        ? { lockedReason: 'Start a new chat to change billing.' }
        : lockedReason
          ? { lockedReason }
          : {}),
      // A started Auto lane lock cannot offer the probe-recovery action.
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

  // Credits bought from a non-worktree chat's usage-limit banner route that
  // chat through the picker's own per-chat choice (CAN-5159). A hidden or
  // locked toggle leaves the banner without it.
  const canUseCreditsForThisChat =
    worktreeChatTarget === null &&
    billingControl !== undefined &&
    billingControl.disabled !== true;
  const handleUseCreditsForThisChat = useCallback((): void => {
    // The banner offers nothing for a model that can't run on credits; the
    // catalog can still change between render and click (CAN-4900).
    if (!bannerTarget || creditsModelRoutability !== 'routable') return;
    selectBillingFramework('ai-credits', bannerTarget);
  }, [creditsModelRoutability, selectBillingFramework, bannerTarget]);

  // The routing card's "Switch to subscription" acts exactly like the picker's
  // subscription choice. Unlike the picker it ignores the Auto lane lock: a
  // started Auto chat's next turn runs on the subscription with its pinned
  // harness (CAN-4200). A still-limited subscription is confirmed in the card
  // first, and the switch then restores the usage-limit warning (CAN-4759).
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
  // A locked toggle, including a confirmed sign-out's `no-native-login` lock,
  // leaves the card without a switch; the picker carries the sign-in remedy.
  const handleSwitchToSubscription =
    bannerTarget &&
    billingResolution.toggleVisible &&
    !billingResolution.toggleDisabled
      ? switchToSubscription
      : undefined;

  // A 429 from the user's own AI gateway is the gateway's rate limit or
  // balance, not a Claude or Codex usage limit, and AI Credits are no remedy:
  // the turn's own error carries the gateway's message instead.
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
  // "Just this chat" routing that started without a reset time keeps looking
  // one up, after the provider's Retry-After, so the auto-revert can end it
  // when the plan resets (CAN-7484). It runs only while a subscription could
  // pay; a locked toggle (e.g. a confirmed sign-out) leaves no switch back.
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

  // Scheduled send + resume run through the Canopy composer: available for
  // native chats and `auto` terminal chats (the scheduled prompt is routed
  // into the managed terminal once its turn is idle). Hidden only for the
  // always-on `claude-code` terminal surface, which has no Canopy composer.
  // Account harnesses follow the shared workflow decision for their target.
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

  // The worktree chat tip (CAN-4904) names the project and the worktree as
  // the sidebar does: its label, else its branch (a new worktree's branch is
  // its own name).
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

  // The worktree tip shows only to a first-time worktree user (CAN-5005), so
  // it needs this chat's own history. A tab the store does not hold yet, or
  // one whose rows may be old, is still loading rather than empty.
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

  // Usage-limit banner is served by the shared target-keyed store, fed
  // authoritatively by the main process for every chat surface (CAN-838).
  // Existing-session Schedule Resume is wired here; the rest of the banner
  // lives in the shared AiCreditsUsageLimitBanner component.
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
  // In-chat resume for a turn an app close interrupted (CAN-5177). The
  // banner above, when visible, already offers Resume and takes precedence.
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
  // What the notice offers, decided once for its Resume and its copy
  // (CAN-8555); the legacy Orchestrator slot is read-only and offers none,
  // and a read-only tab never says to send.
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
  // A Resume click acts only from the composer it was pressed in (CAN-8555
  // I3): the refs above keep their last values after an unmount.
  const usageLimitClickMountRef = useUsageLimitClickMount();

  const findResumeAutomation = useCallback(
    (
      activities: readonly ScheduledActivity[],
    ): ScheduledActivity | undefined =>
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

  // Select the first pending automation, evaluating the whole list at one time.
  const existingResumeAutomation = useMemo(
    () => findResumeAutomation(automationsActivities),
    [automationsActivities, findResumeAutomation],
  );

  const [scheduleResumeInFlight, setScheduleResumeInFlight] = useState(false);
  const [scheduleResumeError, setScheduleResumeError] = useState<string | null>(
    null,
  );
  // Confirmed outcomes announced in the notice (CAN-7483): "Resume
  // canceled." or why a resume couldn't wait for usage.
  const [scheduleResumeStatus, setScheduleResumeStatus] = useState<
    string | null
  >(null);
  // Guards double clicks synchronously; the state above only drives the UI.
  const scheduleResumeInFlightRef = useRef(false);
  // The chat and provider limit a click started on, checked again after each
  // await. It leaves out the reset time, which the record read below may fill
  // in while a click waits (CAN-8413); a later limit is caught by the click's
  // second interruption read instead.
  const usageLimitResumeIdentity =
    sessionChatTarget !== null && usageLimitBanner !== null
      ? `${sessionChatTarget.projectId}/${sessionChatTarget.worktreeId}/${sessionChatTarget.chatId}#${usageLimitBanner.provider}`
      : null;
  const usageLimitResumeIdentityRef = useRef(usageLimitResumeIdentity);
  usageLimitResumeIdentityRef.current = usageLimitResumeIdentity;
  // Which limit the notice shows, reset included: a new one is read again.
  const usageLimitNoticeKey =
    usageLimitResumeIdentity !== null && usageLimitBanner !== null
      ? `${usageLimitResumeIdentity}#${usageLimitBanner.dismissKey}#${
          usageLimitBanner.interruptedTurnId ?? ''
        }`
      : null;
  // The latest notice, so a click plans with a reset filled in meanwhile.
  const usageLimitBannerRef = useRef(usageLimitBanner);
  usageLimitBannerRef.current = usageLimitBanner;
  // The interruption main recorded for this limit, read while the notice can
  // schedule, so a stopped usage check for it can say why.
  const [usageLimitResumeInterruption, setUsageLimitResumeInterruption] =
    useState<UsageLimitResumeInterruption | undefined>(undefined);
  // The interruption the notice shows, so a click binds to it (CAN-8413).
  const usageLimitResumeInterruptionRef = useRef(usageLimitResumeInterruption);
  usageLimitResumeInterruptionRef.current = usageLimitResumeInterruption;
  // Resume waits while the notice reads its interruption (CAN-8413): until
  // then the notice shows none, so a click would be refused as stale.
  const [
    usageLimitResumeInterruptionReading,
    setUsageLimitResumeInterruptionReading,
  ] = useState(false);
  const usageLimitResumeInterruptionReadingRef = useRef(
    usageLimitResumeInterruptionReading,
  );
  usageLimitResumeInterruptionReadingRef.current =
    usageLimitResumeInterruptionReading;
  // The chat, provider and notice the shown interruption was read for, so a
  // running turn keeps it where Resume queues behind the turn (CAN-8555).
  const usageLimitShownReadRef = useRef<{
    chatKey: string;
    provider: string;
    notice: UsageLimitNoticeIdentity | undefined;
  } | null>(null);
  // Read again when the chat's turn ends (CAN-8413): the notice can show
  // before main records its interruption, which main does before the turn
  // that hit the limit ends.
  const usageLimitTurnIdle = composerTurn.activity === 'idle';
  const usageLimitTurnIdleRef = useRef(usageLimitTurnIdle);
  usageLimitTurnIdleRef.current = usageLimitTurnIdle;
  useEffect(() => {
    const provider = usageLimitBanner?.provider;
    // While an Orchestrator or Bot chat's turn runs, main's read leaves its
    // record out, but its Resume still sends, queued behind the turn: the
    // notice keeps the interruption its read showed for this same notice,
    // and main checks it again at the send (CAN-8555).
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
    // The notice this read is for (CAN-8555 I3): its reset fills in only
    // that notice, never a newer interruption's shown meanwhile.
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
        // The notice learns its reset from main's live event, which a
        // composer mounted later or after a restart never saw (CAN-8413).
        // Main's record keeps it, so show a reset still ahead.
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
          // The same notice, so it keeps its interrupted turn (CAN-8555).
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

  // Worktree-only "just this time" routing: enable a per-session override so the
  // next turn on this worktree chat routes through AI Credits without changing
  // the persistent mode. Other surfaces route a chat through the picker's
  // per-chat billing choice once credits bought from its banner arrive, and
  // otherwise rely on the banner's "Always use credits". Global on/on-quota
  // auto-routing now lives in the main process, so the old renderer
  // auto-enable effects were removed as redundant (CAN-838).
  const enableSessionCreditsRouting = useCallback(
    (target: CreditsModelSwitchTarget): boolean => {
      // The Codex transcript banner carries the app-server's epoch seconds.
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
      // Without a reset time the routing would only end on an account switch or
      // restored allowance, so the reset lookup hook keeps reading the limited
      // provider's usage until one appears (CAN-4200, CAN-7484). Remember that
      // provider now: the banner clears on the next message.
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
  // Choosing AI Credits for this chat on its current model: "Just this chat"
  // routing on worktree chats, the per-chat billing choice elsewhere. Shared by
  // the provider list's credits row and by credits bought from this chat's No
  // billing source banner while it is signed out (CAN-7062). Safe to call
  // twice: both writes set the same choice again.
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
  // A purchase from this chat's signed-out banner is an explicit credits
  // choice for this chat. The banner calls this once per arrival record; a
  // chat that already routes to credits needs nothing more. Returns `false`
  // while the choice cannot be applied yet, so the banner retries it.
  const handleSignedOutCreditsArrived = useCallback((): boolean => {
    if (aiCreditsRoutingInEffect) return true;
    if (creditsModelRoutability !== 'routable') return false;
    return chooseCreditsForThisChat();
  }, [
    aiCreditsRoutingInEffect,
    chooseCreditsForThisChat,
    creditsModelRoutability,
  ]);
  const handleUseAiCreditsJustThisTime = useCallback((): void => {
    // Saved routing must match what the banner shows (CAN-4900).
    if (!worktreeChatTarget || creditsModelRoutability !== 'routable') return;
    enableSessionCreditsRouting(worktreeChatTarget);
  }, [
    creditsModelRoutability,
    enableSessionCreditsRouting,
    worktreeChatTarget,
  ]);

  // The provider list's credits row on a worktree chat whose model has no
  // gateway route (CAN-4900, CAN-6860): the chat moves onto the default
  // credits model, then routes this session
  // through AI Credits until the limit resets. Once the "Using AI Credits"
  // card replaces the notice, focus follows it so it is not lost with the
  // notice. The flag is set before the switch because the card can render
  // before the switch's promise settles. The tab takes the new model before
  // the store's settings write settles, so for that one round trip the notice
  // can show its provider choice for the now-routable model; routing is
  // written as soon as the switch resolves and the card replaces it.
  const pendingCardFocusRef = useRef(false);
  const handleContinueOnCreditsModel =
    useCallback(async (): Promise<CreditsModelSwitchResult> => {
      // The catalog can change between render and click (CAN-4900).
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
  // A later card for another chat, or after the limit is dismissed, must not
  // take focus.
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

  // Empty-completion recovery (CAN-2307). Main flags a turn the provider
  // reported as complete while producing no visible output, and clears the
  // flag itself once late output reconciles the same turn or a new turn
  // starts — so neither action below has to retire the notice, and nothing
  // here ever fires without a click.
  // Reassembled from the composer view's three flat fields — see the note on
  // `ActiveComposerView.emptyCompletionTurnUserMessageId` for why they travel
  // flat and are only made into an object here.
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

  // Choosing AI Credits from the usage-limit banner continues the interrupted
  // turn (CAN-4756). The "Using AI Credits" card offers the same send as
  // Continue while the interruption is unanswered: after credits arrive from
  // Buy AI Credits (routing only) or after a failed send.
  const {
    resume: resumeInterruptedTurnOnAiCredits,
    busy: continueOnAiCreditsBusy,
    error: continueOnAiCreditsError,
    pending: interruptedTurnPending,
  } = useResumeInterruptedTurnOnAiCredits(sessionChatTarget);
  const handleContinueOnAiCredits = useCallback((): void => {
    void resumeInterruptedTurnOnAiCredits();
  }, [resumeInterruptedTurnOnAiCredits]);

  // Provider choice (CAN-6860): what the recovery notices offer in place of a
  // purchase. One context for both composer notices; each adds the credits
  // purchase facts from its own coverage read.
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
    // The native catalog and policy are read through the model facts version.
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
  // A usage limit is the account's, not the chat's: a limit another chat
  // reached, or one this chat's banner no longer shows, still holds until it
  // resets, so the list never offers a provider that is still limited.
  const usageLimitByChat = useAiCreditsBannerStore((s) => s.usageLimitByChat);
  // The AI gateway row: present when gateway setup is available here, ready
  // once this computer holds the key and the gateway has a sendable model.
  const providerChoiceGateway = useDesktopAiGatewayEntry();
  const providerChoiceGatewaySwitch = useMemo(
    () => personalGatewaySwitch(),
    // Re-derive when the gateway catalog or lane facts change; React can't
    // see either.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [modelFactsVersion, laneFactsVersion],
  );
  // Each source's own route for this chat's model under another spelling (a
  // gateway slug for a native model, or a native id for a gateway slug), so
  // its row can stay on the chat's model and dispatch that route. Its own
  // memo, keyed on everything it reads, so nothing runs per render or
  // keystroke; the gateway's model list is built only here. An Agent chat
  // never matches: a plain route would drop the Agent's instructions, the
  // same guard the credits switch has.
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
    // A native model already runs on its own login (`runsTargetModel`);
    // only a chat on a gateway route looks for a native equivalent.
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
    // Re-derive when the catalogs, policy or lane facts change; React can't
    // see them.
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
    // The chat's selected provider is its current source. The No billing
    // source notice clears it: nothing pays for that chat, so its list names
    // no current row and the notice reads "Choose provider".
    const current: ProviderSourceId | null =
      billingResolution.framework === 'ai-credits'
        ? 'credits'
        : billingProvider === 'claude' ||
            billingProvider === 'codex' ||
            billingProvider === 'antigravity'
          ? billingProvider
          : null;
    // A started chat changes provider only in place, where main allows the
    // pair and nothing blocks the hand-over (`canSwitchChatProvider`).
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
    // The switch onto the default credits model keeps the guards the earlier
    // "Continue on <credits model>" had: an Agent is never switched (the plain
    // credits model would drop its instructions), and a worktree chat's
    // switch writes Codex session routing without the switch dialog, so it
    // needs a Codex chat. Elsewhere the switch dialog applies, so it needs a
    // provider change the chat allows.
    const creditsSwitchOffered =
      creditsTargetRoutable &&
      !isAgentModel(modelForBilling) &&
      (worktreeChatTarget !== null
        ? billingProvider === 'codex'
        : providerSwitchBlockedReason(
            getProviderForModel(DEFAULT_CREDITS_CODEX_MODEL) ?? 'codex',
          ) === undefined);
    // Outside worktree chats, moving onto credits is the per-chat billing
    // choice, so it honors the billing toggle's lock.
    // The signed-out `off` lock (CAN-7062) is the one lock whose remedy is
    // choosing credits here, so it never blocks the credits row.
    const creditsUseBlockedReason =
      worktreeChatTarget === null &&
      billingControl?.disabled === true &&
      billingResolution.lockKind !== 'no-billing-source'
        ? (billingControl.lockedReason ?? 'Start a new chat to change billing.')
        : undefined;
    // A chat on a Personal gateway model bills that gateway, not a
    // subscription or credits.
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
    // The gateway's route for this chat's model, judged for the provider
    // that route runs on: a blocked one is dropped, and the row falls back
    // to the default model with that model's blocked reason, as before.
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
            // Routing is written only once the model change is accepted
            // (`continueOnCreditsModel`); a cancelled switch writes nothing.
            if (worktreeChatTarget) {
              return (await handleContinueOnCreditsModel()) === 'switched';
            }
            return handleRecoveryCommit(row.outcome.target.id, 'ai-credits');
          }
          // Same model: today's "Just this chat" on worktree chats, the
          // per-chat billing choice elsewhere, then resend what stopped.
          if (!chooseCreditsForThisChat()) return false;
          if (sessionChatTarget !== null && interruptedTurnPending) {
            handleContinueOnAiCredits();
          }
          return true;
        }
        if (row.source === 'gateway') {
          // The gateway pays for its own models: the switch carries no
          // billing choice, exactly as picking the model in the picker does.
          // A same-model row with a `route` runs the gateway's own id for
          // the chat's model; the resolver sets `route` on every matched
          // gateway row, even one under the chat's own id. Without a route
          // the chat already runs on the gateway, so there is nothing to do.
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
  // Closed per empty turn: the next empty turn has a new id and shows again.
  const [dismissedEmptyCompletionTurnId, setDismissedEmptyCompletionTurnId] =
    useState<string | null>(null);
  const [emptyCompletionError, setEmptyCompletionError] = useState<
    string | null
  >(null);

  // A new empty turn is a new problem; carrying the previous attempt's failure
  // line onto it would describe something that did not happen.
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
      // The press is the intent: a paired chat's resend carries its fence.
      const pairedFence = mintFenceTokenFor(sessionChatTarget.projectId);
      try {
        if (mode === 'resume') {
          // The same session, nudged. The agent reads its own history first,
          // so whatever already ran is not issued a second time.
          await sendMessage(
            EMPTY_COMPLETION_RESUME_PROMPT,
            undefined,
            sessionChatTarget,
            'typed',
            pairedFence ? { pairedFence } : undefined,
          );
          return;
        }
        // Read the prompt off the live store rather than the composer view:
        // the transcript may have grown since this render, and the turn's own
        // user message is the only correct source for a re-send.
        const key = `${sessionChatTarget.projectId}/${sessionChatTarget.worktreeId}`;
        const recoveryTab = useChatStore
          .getState()
          .worktreeChats[
            key
          ]?.tabs.find((candidate) => candidate.id === sessionChatTarget.chatId);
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

  // The notice's Resume click (CAN-7483). The interrupted account's usage,
  // never the prompt, decides: a missing reset is not proof the limit
  // cleared, so the click sends only when a fresh read for this interruption
  // shows usage clear, and otherwise schedules a usage check or explains why
  // it can't wait.
  const handleScheduleResume = useCallback(async (): Promise<void> => {
    if (!sessionChatTarget || !usageLimitBanner) return;
    if (scheduleResumeInFlightRef.current) return;
    if (usageLimitResumeInterruptionReadingRef.current) return;
    const provider = usageLimitBanner.provider;
    if (provider !== 'claude' && provider !== 'codex') return;
    const identity = usageLimitResumeIdentityRef.current;
    const bannerKey = chatBannerKey(sessionChatTarget);
    // The notice this click acts on, by its interrupted turn, and what it
    // offered when pressed (CAN-8555 I3).
    const clickedNotice: UsageLimitNoticeIdentity | undefined =
      useAiCreditsBannerStore.getState().usageLimitByChat[bannerKey];
    const clickedOffer = usageLimitNoticeOfferRef.current;
    const clickedMount = usageLimitClickMountRef.current;
    // Checked after every await: this composer is still mounted and still
    // shows this chat's notice with the same offer, so a late reply never
    // clears or speaks for a newer interruption, a mode or provider change
    // never turns a click that offered guidance into a send, and an unmounted
    // composer sends and sets nothing (CAN-8555 I3).
    const stillCurrent = (): boolean =>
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
    // The click acts only on the interruption the notice showed when it was
    // pressed (CAN-8413). Both record reads must still find that one; a
    // newer interruption, even on the same provider and reset, is refused.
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
    // An Orchestrator or Bot chat's Resume queues behind a running turn
    // (CAN-8555), so a running turn, which hides the record from the read,
    // doesn't stop it: it sends the interruption the notice showed, and main
    // decides to start, queue or refuse it, or creates the usage check bound
    // to it (CAN-8505).
    const queuesBehindTurn = usageLimitResumeQueuesBehindTurn(
      target,
      clickedOffer,
    );
    // False once a read stops the click: busy while a worktree chat's turn
    // runs, which hides the record, or replaced by a newer interruption.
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
        // Show the current one, so a deliberate second click acts on it
        // once its own notice shows; under this notice it stays stale.
        setUsageLimitResumeInterruption(read);
        setScheduleResumeError(USAGE_LIMIT_RESUME_COPY.scheduleFailed);
      }
      return false;
    };
    try {
      const read = await readUsageLimitResumeInterruption(provider, target);
      if (!stillCurrent()) return;
      if (!readStillShown(read)) return;
      // The read hid a running chat's record only where the click queues
      // behind the turn, so the shown interruption stands for it.
      const interruption = read ?? shown;
      // A failed read is not evidence of anything, so it never stands in
      // for the cached usage.
      const usage = await refreshProviderUsageSnapshot(provider).catch(
        (error: unknown) => {
          reportClientAppError(error);
          return undefined;
        },
      );
      const refreshFailed = usage === undefined;
      if (!stillCurrent()) return;
      // The interruption must not have moved on while usage was read.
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
      // An Orchestrator or Bot chat goes on to the send below with usage read
      // clear (CAN-8555), or to its usage check otherwise (CAN-8505). When
      // usage can't be checked it sends and schedules nothing and says only
      // what the app confirmed: a known reset is still ahead, or it couldn't
      // confirm the reset. A terminal-interface chat takes its prompt in the
      // terminal, so its Resume only asks for a message (CAN-8555).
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
      // Narrows the plan: `explain` always has a reply above.
      if (plan.kind === 'explain') return;
      // Re-find a pending resume against the freshest store snapshot before
      // sending or creating, so a second surface can't double it.
      if (findResumeAutomation(useAutomationsStore.getState().activities)) {
        return;
      }
      if (plan.kind === 'resume') {
        if (!interruption) return;
        // The trusted resume entry derives the prompt, records it as sent
        // automatically, and checks usage again before it sends. It is an
        // ordinary send: it starts now or queues behind a running turn, and
        // only the notice this click answered clears (CAN-8555).
        const sent = await sendUsageLimitResume({
          target,
          interruption,
          resume: (request) => window.api.resumeUsageLimitedChats(request),
          clearPressedNotice: () =>
            clearResumedChatUsageLimitBanner(target, clickedNotice),
          stillCurrent,
        });
        if (sent.kind === 'refused') {
          // Nothing was sent, and the notice stays with its guidance.
          if (sent.reply.kind === 'status')
            setScheduleResumeStatus(sent.reply.text);
          else setScheduleResumeError(sent.reply.text);
        }
        return;
      }
      // If the last turn was just the user's message hitting the usage limit
      // before the agent did anything, resume by re-sending that message;
      // otherwise fall back to the plain "Continue" nudge.
      const key = `${target.projectId}/${target.worktreeId}`;
      const resumeTab = useChatStore
        .getState()
        .worktreeChats[
          key
        ]?.tabs.find((candidate) => candidate.id === target.chatId);
      if (!interruption) return;
      creating = true;
      // An Orchestrator or Bot chat gets the usage check bound to its
      // interruption, at a known reset too (CAN-8505).
      const response = await createAutomationActivity(
        usageLimitResumeScheduleRequest({
          target,
          plan,
          interruption,
          providerName,
          prompt: computeUsageLimitResumePrompt(resumeTab?.messages ?? []),
          displayFields: buildWorktreeSessionDisplayFields(),
        }),
      );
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

  // Cancel resume, for a timed resume and a usage check alike. Deleting the
  // schedule is the only cancellation; dismissing the notice is not.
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

  // Schedule button + pill are offered on live persisted-session composers and
  // on queued-message inline editors when the parent chat surface enables it.
  const showScheduleControls =
    supportsScheduledSends &&
    !isTerminalMode &&
    (isEditingQueued
      ? editingState.scheduleEnabled === true
      : sessionChatTarget !== null);
  // Unsupported account-harness drafts remain clearable without exposing
  // schedule editing.
  const showScheduledSendDraft =
    showScheduleControls || (nativeSessionComposer && isAccountHarness);
  const scheduledSendDraft = isEditingQueued
    ? editingScheduledSendDraft
    : (tab?.scheduledSendDraft ?? null);
  // Send creates a one-time schedule instead of sending now, as handleSend
  // decides: a staged schedule on a live chat, outside queued-message edits.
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

  // A cloud chat's files upload to this composer's chat as they are attached
  // (CAN-6175 R6); nothing reads them from a path. Files left out say why
  // beside the composer, as the web composer does. A staged Cowork file that
  // could not be published at submit says so here too (CAN-9371).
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
    ): Promise<void> => {
      if (!sessionChatTarget) return;
      const scheduleTargetKey = composerRecoveryKey(sessionChatTarget);
      const showingSubmittedChat = (): boolean =>
        recoveryContextRef.current.key === scheduleTargetKey &&
        draftSubmission?.isCurrentDraft() !== false;
      const restoreTiles = (tiles: readonly AttachmentMeta[] | null): void => {
        if (tiles && tiles.length > 0)
          useChatStore
            .getState()
            .addPendingAttachments([...tiles], sessionChatTarget);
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
          scheduledAttachments = await draftSubmission.promote();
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
        const request: Parameters<typeof createAutomationActivity>[0] = {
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
        response = await createAutomationActivity(request);
      } catch (error) {
        if (scheduleInvoked) {
          if (draftSubmission) restoreTiles(draftSubmission.settleAmbiguous());
        } else {
          await restoreBeforeSchedule();
        }
        throw error;
      }
      if (!response.ok) {
        // Keep editor content, attachments, and schedule intact on failure.
        if (draftSubmission) restoreTiles(draftSubmission.settleAmbiguous());
        if (!draftSubmission || showingSubmittedChat())
          setScheduleSendError('Could not schedule message.');
        return;
      }
      draftSubmission?.settleAccepted();
      // Success: clear editor draft, attachments, the synthetic revert
      // attachment, and the staged schedule — never sending immediately.
      if (draftSubmission?.isCurrentDraft() === false) return;
      if (
        !draftSubmission ||
        (showingSubmittedChat() &&
          draftRevisionRef.current === submittedRevision)
      ) {
        dictationInputModeRef.current = 'typed';
        messageHistoryNavigationRef.current = null;
        resetEditor(editor);
        setValue(createEmptyValue());
        if (tabId) useChatStore.getState().clearTabDraft(tabId);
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
        chatStore.clearScheduledSendComposerState(sessionChatTarget);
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
      editor,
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

  // Mirror the schedule-modal open state into the store so the App Advisor
  // current-UI snapshot can report it on the active chat. Cleared on unmount.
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

  // Live composer-content signal (CAN-1809): report emptiness flips so
  // empty-state affordances (suggested prompts) hide while a draft is in
  // progress. Cleared on unmount / tab change so stale tabs never read as
  // "has text".
  const composerSignalTabId = tab?.id ?? null;
  const hadComposerTextRef = useRef(false);
  useEffect(() => {
    if (composerSignalTabId === null) return;
    // Serialized emptiness: a draft holding only file-reference pills has no
    // plain text but is still content the user typed into the composer.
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

  // `dictationInputMode` tracks whether the next send was authored by the mic —
  // flips to 'voice' when the provider commits a final transcript, and back to
  // 'typed' on any keyboard input or after a send.
  const dictationInputModeRef = useRef<'typed' | 'voice'>('typed');
  const voiceTarget = useMemo(() => createSlateVoiceTarget(editor), [editor]);
  // Reported like `chat:message_send` (see `trackChatComposerSend`): workspace
  // chat, standalone chat or App Advisor. Nothing for the Pipeline Editor, or
  // for a composer with its own send handler (dev pages and previews).
  const voiceTelemetryProjectId = onSendMessage
    ? undefined
    : (targetOverride?.projectId ?? selectedWorktree?.projectId);
  const voice = useVoiceTranscription({
    target: voiceTarget,
    destinationKey: cancelShortcutChatKey,
    telemetrySurface: voiceTelemetryProjectId
      ? chatMessageSendSurfaceForProject(voiceTelemetryProjectId)
      : null,
    // With no chat to return to, the error modal explains the download.
    ...(cancelShortcutChatKey === null
      ? {}
      : { speechModelOffer: { destinationKey: cancelShortcutChatKey } }),
    onFinalCommitted: (transcribed): void => {
      if (shouldMarkFinalTranscriptAsVoiceInput(transcribed)) {
        dictationInputModeRef.current = 'voice';
      }
      // Final transcript changes the editor content — sync our local value.
      setValue(structuredClone(editor.children));
      focusEditor(editor);
    },
  });
  const voiceAvailable = voiceSupported && voiceEnabledPref;
  // With no speech model, the mic downloads it in the recording row, then
  // starts the take (CAN-7341). The mic's own disabled conditions end what
  // it started, and so does a chat that turns read-only, which hides the mic
  // and the recording row.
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

  // Terminal mode bypasses the chat queue: it spawns a fresh PTY and writes
  // the command directly, regardless of whether the agent is currently
  // streaming. After the editor resets, `isTerminalMode` flips back to false,
  // so the composer naturally returns to the streaming-aware UI (queue button
  // / queue placeholder if still streaming, normal send otherwise). A script
  // picked from the `!` typeahead runs its full body in its own repository and
  // package directory; a raw command runs its first line where the composer
  // points. Composer sends always start a new terminal.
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
    // Surface the terminal in the panel grid: expand it if collapsed, or
    // create a terminal panel (lower drawer) when none is open, so the
    // spawned command is actually visible.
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
    // A failure keeps the command in the box with the error in the mode
    // label's place; nothing is retried.
    await sendTerminalCommand();
  }, [sendTerminalCommand]);

  // Distinct drafts may be submitted while the previous send is awaiting
  // main-process admission. Keep their order without letting a repeated Enter
  // submit the same draft twice.
  const submittingDraftRevisionsRef = useRef(new Set<number>());
  const pendingSendRef = useRef<Promise<void>>(Promise.resolve());
  const draftRevisionRef = useRef(0);
  const recoveryOperationsRef = useRef(
    new WeakSet<(typeof editor.operations)[number]>(),
  );

  /**
   * Enable plugins for this chat the way the Plugins picker does: persist the
   * merged selections through `chat:update-plugins` (materializing a Codex
   * thread when needed) and mirror the response into the store. Shared by the
   * composer menu's plugin rows and by send, which re-enables any mentioned
   * plugin the user removed after dropping its pill. Resolves `false` on
   * failure after surfacing a toast; callers decide whether to continue.
   */
  const enablePluginsForChat = useCallback(
    async (refs: ChatTabPluginSelections['pluginRefs']): Promise<boolean> => {
      if (refs.length === 0) return true;
      // Not `watcherDestination`: that one is null for cowork chats by
      // design (they receive no watchers), but they do carry plugin
      // selections and must enable mentions like any other chat.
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
      // The local core holds no cloud chat's selection; its catalog does.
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
          // Merge into the tab's LIVE selections, not a render-time snapshot: a
          // second pick while the first round-trip is in flight must not drop
          // the first plugin.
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
                ]?.tabs.find((candidate) => candidate.id === destination.chatId);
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
            addToast(
              'Could not enable this plugin. Please try again.',
              'error',
              undefined,
              { caught: error },
            );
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
      addToast,
    ],
  );

  // A cloud chat's attachments upload before they join the message, so it
  // waits for them, as the web composer does (CAN-6175 R6).
  const [cloudUploadsByTab, setCloudUploadsByTab] = useState<
    Readonly<Record<string, number>>
  >({});
  // Also uploads this composer didn't start, such as a deleted chat's files
  // attaching again to a new one (CAN-6614).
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
  // Send is offered for typed text or, from the live composer, attached
  // files alone; handleSend applies the same rule to the live store.
  const draftHasSendableContent = composerHasSendableContent({
    text: serializedDraft.text,
    attachmentCount: pendingAttachments.length,
    attachmentsCarried:
      !isEditingQueued && !isTerminalMode && !tab?.scheduledSendDraft?.runAt,
  });
  // A cloud task deleted on another device takes no message; its notice
  // offers a new chat with the draft instead (CAN-6614).
  const cloudChatDeleted = useCloudChatDeleted(
    webCoreProjectId,
    composerWorktreeId,
    tabId,
  );

  // Which key sent this press: Enter (and Send) the way the person's setting
  // says while a turn runs, ⌘↵ the other way. Read once, then reset.
  const nextSendWayRef = useRef<RunningTurnSendWay>('enter');
  const handleSend = useCallback(() => {
    const way = nextSendWayRef.current;
    nextSendWayRef.current = 'enter';
    if (!editingState && tab?.firstSendPreparing) return;
    if (cloudUploading || cloudChatDeleted) return;
    // A new send replaces why the last room message didn't go.
    setRoomPostError(null);
    // A paired computer's send carries the fence of this press, before the
    // submission waits behind earlier ones (CAN-8042).
    const pairedFence = mintFenceTokenFor(
      targetOverride?.projectId ??
        activeChatSelection(useChatStore.getState())?.projectId ??
        '',
    );
    // Slate mutates the editor tree before React commits the corresponding
    // `value` update. A queued-message Save can therefore run in the same
    // interaction window as the final edit and must read the live tree rather
    // than the previous render's memoized serialization.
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
    // A read-only plan card takes no note either (CAN-8569).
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
        // Empty when this send cannot carry attachments (see above).
        attachmentCount: submittedAttachments.length,
      })
    )
      return;
    // Read the live intent as well as disabling the button: a keyboard send
    // can arrive in the same task as a model click, before React repaints.
    if (
      modelChangeKey &&
      useChatStore.getState().pendingModelChanges[modelChangeKey] &&
      !editingState &&
      !isTerminalMode
    )
      return;

    if (isResourceGuardBlocked && !editingState && !isTerminalMode) {
      // Banner above the composer explains why; bail silently so we never
      // surface the raw ResourceGuardError IPC text in the transcript.
      return;
    }
    // Live share room mode (CAN-10563): without `@agent` the message goes
    // to everyone in the chat and starts no turn. It's the owner's room
    // message, kept beside viewers' and never sent to the agent.
    // A scheduled send and a command are the agent's: they go on as usual.
    if (
      roomComposer !== null &&
      roomComposer.mode === 'room' &&
      roomComposer.recipient === 'everyone' &&
      !editingState &&
      !isTerminalMode &&
      scheduledRunAt === undefined &&
      !trimmed.startsWith('/')
    ) {
      // A room message is text only; files go to the agent.
      if (submittedAttachments.length > 0) {
        setRoomPostError(
          'Files go to the agent. Add @agent to send them, or remove them.',
        );
        return;
      }
      const posted = structuredClone(editor.children);
      resetEditor(editor);
      setValue(createEmptyValue());
      if (tabId) useChatStore.getState().clearTabDraft(tabId);
      setRoomPostError(null);
      void roomComposer.room.post(trimmed).then((result) => {
        if (result.ok) return;
        setRoomPostError(result.message);
        restoreEditorContent(editor, posted);
        setValue(structuredClone(editor.children));
      });
      return;
    }
    // Attached room messages ride an ordinary send only; the strip says why.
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
      // Keep the draft and open the No billing source notice's provider list
      // instead of sending a turn main would refuse.
      setBillingRecoveryRequest((request) => request + 1);
      return;
    }
    // An attached live share message rides an ordinary send only
    // (CAN-10119): a scheduled send or a command would drop it silently.
    // The chip says why (`quoteBlockedReason`); the send doesn't go.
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
    submittingDraftRevisionsRef.current.add(submittedDraftRevision);
    const submittedEditorValue = structuredClone(editor.children);
    // Snapshot selections before prompt expansion or scheduled-send creation
    // yields. Anything staged afterward belongs to the next message.
    const stagedSelections =
      !editingState && !isTerminalMode && tabId !== undefined
        ? (useChatStore.getState().pendingEditorSelections[tabId] ??
          NO_PENDING_SELECTIONS)
        : NO_PENDING_SELECTIONS;
    const stagedSelectionIds = stagedSelections.map(
      (selection) => selection.id,
    );
    // The attached quote, snapshot like the selections: Send carries only
    // its comment id, as the message's quote marker (CAN-10119).
    const stagedQuote =
      !editingState && !isTerminalMode && tabId !== undefined
        ? useLiveShareQuoteStore.getState().byChat[tabId]
        : undefined;
    // The room messages `@agent` attaches (CAN-10563), as the chips show
    // them at Send: a chip the owner removed is left out of the turn.
    const stagedRoomIds =
      !editingState &&
      !isTerminalMode &&
      !tab?.scheduledSendDraft?.runAt &&
      roomComposer !== null &&
      roomComposer.recipient === 'agent'
        ? roomComposer.attachments.map((message) => message.commentId)
        : [];
    // The target worktree's active plan, read at submit before anything
    // yields: a plan focused while this send waits belongs to the next one.
    const activePlan = captureActivePlanContext(
      targetOverride ?? selectedWorktree,
    );
    const reserveComposerInputs =
      !editingState && !isTerminalMode && !tab?.scheduledSendDraft?.runAt;
    // A custom Bot's project chip goes with this message only, as its hidden
    // context project (BOTS-09); a refused send gives it back below.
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
    // CAN-9371: staged tiles in this snapshot are reserved for this send and
    // published into the project just before dispatch. Settled exactly once.
    const snapshot = scheduledTarget
      ? (liveTab?.pendingAttachments ?? [])
      : submittedAttachments;
    const draftSubmission =
      reserveComposerInputs || scheduledTarget
        ? reserveDraftAttachmentSubmission(snapshotTarget, snapshot)
        : null;
    if (draftSubmission === false) {
      submittingDraftRevisionsRef.current.delete(submittedDraftRevision);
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
    // Set just before the send call: a throw after it may have reached main.
    let dispatchInvoked = false;
    const recoveryKey =
      !editingState && !isTerminalMode && attachmentTarget
        ? composerRecoveryKey(attachmentTarget)
        : undefined;
    // A newer send supersedes a refused submission still waiting to return.
    const recoverySubmissionGeneration = recoveryKey
      ? composerRecoveryStore.beginSubmission(recoveryKey)
      : undefined;
    let reservedInputsSettled = false;
    /**
     * `dispatchMayHaveRun` marks a refusal after the send call was made: its
     * published copies stay, and only those return as ordinary tiles.
     */
    const restoreReservedInputs = (dispatchMayHaveRun = false): void => {
      if ((!reserveComposerInputs && !draftSubmission) || reservedInputsSettled)
        return;
      reservedInputsSettled = true;
      const chatStore = useChatStore.getState();
      const restoreOtherInputs =
        reserveComposerInputs && draftSubmission?.isCurrentDraft() !== false;
      if (tabId && restoreOtherInputs) {
        for (const selection of stagedSelections) {
          chatStore.addPendingEditorSelection(tabId, selection);
        }
        if (stagedQuote && reserveComposerInputs)
          useLiveShareQuoteStore.getState().attach(tabId, stagedQuote);
      }
      if (draftSubmission && dispatchMayHaveRun) {
        const restorable = draftSubmission.settleAmbiguous();
        if (restorable && restorable.length > 0)
          chatStore.addPendingAttachments(restorable, snapshotTarget);
      } else if (draftSubmission) {
        // Rolls back this attempt's copies first; a retired draft gets none.
        void draftSubmission.settlePreDispatchFailure().then((restorable) => {
          if (restorable && restorable.length > 0)
            useChatStore
              .getState()
              .addPendingAttachments(restorable, snapshotTarget);
        });
      } else if (submittedAttachments.length > 0) {
        chatStore.addPendingAttachments(submittedAttachments, attachmentTarget);
      }
      if (restoreOtherInputs && submittedRevertAttachmentPath) {
        chatStore.restorePendingRevertAttachment(
          submittedRevertAttachmentPath,
          attachmentTarget,
        );
      }
      if (
        restoreOtherInputs &&
        submittedContextProject !== undefined &&
        attachmentTarget
      ) {
        useBotComposerContextStore
          .getState()
          .restore(attachmentTarget.projectId, submittedContextProject);
      }
    };

    // Only a person's send from this composer asks to steer the running turn
    // (CAN-7353). Decided here, when Send is pressed and before anything
    // yields, for the chat the send goes to, so it names the turn the person
    // saw running. `messaging.ts` drops it if that turn is no longer running.
    const steerIntent =
      !onSendMessage && !editingState && !isTerminalMode && attachmentTarget
        ? composerSteerIntent(useChatStore.getState(), attachmentTarget, way)
        : undefined;
    // Only Enter follows the person's choice, so only its steer is "steered
    // by default" and may carry the first-steer note (CAN-10306).
    const steersByDefault = steerIntent !== undefined && way === 'enter';

    const submission = pendingSendRef.current.then(async (): Promise<void> => {
      // A paired send pressed before an account switch or an unpair touches
      // nothing once it is let through (CAN-8042): no draft of the chat as
      // reopened since is cleared, and nothing is sent.
      if (pairedFence !== undefined && !pairedFence.isCurrent()) return;
      // Prompt @-mentions expand into the outgoing text before anything else
      // (path rewriting, scheduling, send); note/attachment mentions pass
      // through as pills. Skipped when no workspace scope is known.
      const expandedResult = mentionProjectId
        ? await expandPromptMentions(
            mentionProjectId,
            text,
            currentFileReferences,
          )
        : { text, fileReferences: [...currentFileReferences] };
      const expanded = {
        ...expandedResult,
        text: expandedResult.text.trim(),
      };

      // The model picker remains interactive while prompt mentions expand.
      // Re-read the live intent after that await so an in-flight send cannot
      // overtake a newer model selection.
      if (
        modelChangeKey &&
        useChatStore.getState().pendingModelChanges[modelChangeKey] &&
        !editingState &&
        !isTerminalMode
      ) {
        restoreReservedInputs();
        return;
      }

      // Staged editor selections (CAN-1250) ride the outgoing text as
      // structured blocks, tagged with their freshness at the moment of send.
      // Queued-message edits and terminal commands never carry them.
      expanded.text = appendSelectionContextBlocks(
        expanded.text,
        stagedSelections.map((selection) => ({
          selection,
          freshness: selectionFreshnessRef.current[selection.id] ?? 'checking',
        })),
      );
      // The attached quote's reference leads the visible text, then the
      // attached room messages'; main resolves each from core's store at
      // send (CAN-10119, CAN-10563).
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
        editingState.onSave(
          rewritten.text,
          rewritten.fileReferences,
          attachmentPaths,
          attachmentPromptContexts,
          inputMode,
          editingScheduledSendDraft ?? undefined,
        );
        return;
      }

      if (isTerminalMode) {
        if (!terminalCommand) return;
        void handleSendTerminalCommand();
        return;
      }

      // Scheduled send: when a one-time schedule is staged on a supported live
      // chat, create a `worktree_session_prompt` automation instead of sending
      // now. The handler owns editor/attachment cleanup (only on success).
      if (scheduledRunAt && scheduledTarget) {
        await handleScheduledSend(
          expanded.text,
          expanded.fileReferences,
          scheduledRunAt,
          stagedSelectionIds,
          draftSubmission,
          submittedDraftRevision,
          liveTab?.pendingRevertAttachmentPath,
        );
        return;
      }

      // Recorded at submit, before dispatch, so a send that fails before its
      // turn starts is still counted (CAN-4630).
      if (!onSendMessage) {
        trackChatComposerSend({
          target: attachmentTarget,
          provider: effectiveProviderType ?? billingProvider,
          model: modelForBilling,
          isAutoModel: autoSelected,
          isAiCreditsBilled: billingResolution.framework === 'ai-credits',
          // The availability-gated composer state (CAN-5382), not hint
          // retirement's `submittedPlanMode`, which drops read-only harnesses.
          isPlanMode: planMode,
        });
      }

      const inputMode = dictationInputModeRef.current;
      dictationInputModeRef.current = 'typed';
      messageHistoryNavigationRef.current = null;
      let clearedDraftRevision: number | undefined;
      // Prompt expansion is asynchronous while the composer remains editable.
      // Preserve any newer draft the user created while this send was waiting.
      if (pairedFence !== undefined && !pairedFence.isCurrent()) return;
      if (draftRevisionRef.current === submittedDraftRevision) {
        resetEditor(editor);
        setValue(createEmptyValue());
        clearedDraftRevision = draftRevisionRef.current;
        if (tabId) {
          useChatStore.getState().clearTabDraft(tabId);
        }
      }

      const cwd = getCwdFromFileIndex(
        await resolveSubmissionFileRepos(expanded.fileReferences.length > 0),
        selectedRepoId,
      );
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
      /** Puts the submitted draft back; `false` when the composer moved on. */
      const restoreRejectedDraft = (): boolean => {
        restoreReservedInputs();
        if (draftSubmission?.isCurrentDraft() === false) return false;
        if (
          !canRestoreComposerDraft({
            submittedTarget: recoveryKey,
            currentTarget: recoveryContextRef.current.key,
            submittedRevision: clearedDraftRevision,
            currentRevision: draftRevisionRef.current,
          })
        ) {
          return false;
        }
        restoreEditorContent(editor, submittedEditorValue);
        const restoredValue = structuredClone(editor.children);
        setValue(restoredValue);
        if (tabId) {
          useChatStore.getState().saveTabDraft(tabId, restoredValue);
        }
        focusEditor(editor);
        return true;
      };
      const clearAcceptedSavedDraft = (): void => {
        if (!tabId) return;
        const chatStore = useChatStore.getState();
        const savedDraft = chatStore.getTabDraft(tabId);
        // A tab switch can save this already-submitted editor value while the
        // send waits behind an earlier one. Clear only that exact snapshot;
        // any newer draft in the same tab belongs to the next message.
        if (
          savedDraft &&
          JSON.stringify(savedDraft) === JSON.stringify(submittedEditorValue)
        ) {
          chatStore.clearTabDraft(tabId);
        }
      };
      // Mentioning a plugin means "use it": re-enable any `@plugin` pill whose
      // plugin was removed after the pill was dropped, before the turn starts,
      // so the agent is never told about a plugin it cannot load. A failed
      // re-enable is surfaced by toast and does not block the send.
      await enablePluginsForChat(
        missingMentionedPluginRefs(
          rewritten.fileReferences,
          effectivePluginSelections?.pluginRefs ?? [],
        ),
      );
      if (
        draftSubmission &&
        (!draftSubmission.isCurrentDraft() ||
          (modelChangeKey &&
            useChatStore.getState().pendingModelChanges[modelChangeKey]))
      ) {
        restoreRejectedDraft();
        return;
      }
      // Staged tiles become project copies here, one file at a time and in
      // tile order. No private path reaches dispatch, recovery or history.
      let sentAttachments = submittedAttachments;
      if (draftSubmission) {
        try {
          sentAttachments = await draftSubmission.promote();
        } catch (error) {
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
        clearAcceptedSavedDraft();
        // An accepted new turn lifts a What's new hold on tips, and in a
        // worktree chat retires the beginner worktree tip (CAN-5005).
        noteOnboardingTurnSent({ worktreeChat: worktreeChatTarget !== null });
        // App Advisor and terminal/pipeline sends do not count toward the
        // GitHub star prompt (CAN-5604); a brand without one has no store.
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
        draftSubmission?.settleAccepted();
        if (draftSubmission?.isCurrentDraft() !== false) acceptSend();
      } else {
        // Recorded with the final outbound text, before dispatch can emit a
        // refusal, so a no-billing abort can hand this submission back
        // (CAN-5348). The newest user message now predates this turn.
        const recoveryUserMessageId = crypto.randomUUID();
        if (steersByDefault) noteSteeredSend(recoveryUserMessageId);
        const recoveryGeneration =
          recoveryKey && attachmentTarget
            ? composerRecoveryStore.record(
                recoveryKey,
                {
                  editorValue: submittedEditorValue,
                  reservedInputs: {
                    attachments: sentAttachments,
                    selections: stagedSelections,
                    revertAttachmentPath: submittedRevertAttachmentPath,
                  },
                  outboundText: rewritten.text,
                  userMessageId: recoveryUserMessageId,
                  priorLastUserMessageId: composerRecoveryHead(
                    useChatStore
                      .getState()
                      .worktreeChats[
                        `${attachmentTarget.projectId}/${attachmentTarget.worktreeId}`
                      ]?.tabs.find((candidate) => candidate.id === attachmentTarget.chatId)
                      ?.messages ?? [],
                  ).lastUserMessageId,
                  // Input typed while plugins were enabling is the user's own.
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
        const acceptNativeSend = (): void => {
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
          // Host queue acceptance hands recovery to the queue in the same
          // tick. Settling first would let a refusal processed before this
          // acknowledgement restore the queued prompt (CAN-5618).
          settleAcceptedComposerRecovery(recoveryKey, recoveryGeneration);
        };
        const queueNativeSend = (
          location: QueuedWithoutDispatchLocation,
        ): void => {
          handOffComposerRecoveryToQueue(
            recoveryKey,
            recoveryGeneration,
            location,
          );
        };
        const acceptTerminalQueue = draftSubmission
          ? (): void => {
              acceptNativeSend();
              releaseRecovery();
            }
          : undefined;
        const rejectNativeDispatch = (): void => {
          // Returning the send's own reservations is not a new user edit.
          // Dispatch may have reached main, so published copies stay.
          if (recoveryKey && recoveryGeneration !== undefined) {
            restoreRejectedComposerInputs(recoveryKey, recoveryGeneration, () =>
              restoreReservedInputs(true),
            );
          } else {
            restoreReservedInputs(true);
          }
          // Recovery may own the restore; the staged originals still retire.
          draftSubmission?.settleAmbiguous();
        };
        const rejectNativePreDispatch = (): boolean => {
          // A newer send only supersedes editor recovery, never ownership of
          // the rejected send's already-reserved attachments and selections.
          restoreReservedInputs();
          if (!isCurrentRecovery()) return false;
          // The existing rejection path restores the whole draft itself.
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
            attachmentPaths || attachmentPromptContexts
              ? {
                  ...(attachmentPaths ? { attachmentPaths } : {}),
                  ...(attachmentPromptContexts
                    ? { attachmentPromptContexts }
                    : {}),
                  ...(activePlan ? { activePlan } : {}),
                  ...(submittedContextProject
                    ? { contextProjectId: submittedContextProject.projectId }
                    : {}),
                  ...(pairedFence ? { pairedFence } : {}),
                  replaceFailedFirstSend: tab?.failedFirstSend,
                  composerAttachmentsReserved: reserveComposerInputs,
                  reservedRevertAttachmentPath: submittedRevertAttachmentPath,
                  userMessageId: recoveryUserMessageId,
                  onDispatchAccepted: acceptNativeSend,
                  onTerminalQueueAccepted: acceptTerminalQueue,
                  onQueuedWithoutDispatch: queueNativeSend,
                  onDispatchRejected: rejectNativeDispatch,
                  onPreDispatchRejected: rejectNativePreDispatch,
                  ...(steerIntent ? { steerIntent } : {}),
                }
              : {
                  ...(activePlan ? { activePlan } : {}),
                  ...(submittedContextProject
                    ? { contextProjectId: submittedContextProject.projectId }
                    : {}),
                  ...(pairedFence ? { pairedFence } : {}),
                  replaceFailedFirstSend: tab?.failedFirstSend,
                  composerAttachmentsReserved: reserveComposerInputs,
                  reservedRevertAttachmentPath: submittedRevertAttachmentPath,
                  userMessageId: recoveryUserMessageId,
                  onDispatchAccepted: acceptNativeSend,
                  onQueuedWithoutDispatch: queueNativeSend,
                  onDispatchRejected: rejectNativeDispatch,
                  onPreDispatchRejected: rejectNativePreDispatch,
                  ...(steerIntent ? { steerIntent } : {}),
                },
          );
        } catch (error) {
          releaseRecovery();
          throw error;
        }
      }
    });
    // A later draft must reach the host after this one, including when prompt
    // expansion or plugin activation took longer than the next key press.
    pendingSendRef.current = submission.catch(() => {
      restoreReservedInputs(dispatchInvoked);
    });
    void submission.then(
      () => submittingDraftRevisionsRef.current.delete(submittedDraftRevision),
      () => submittingDraftRevisionsRef.current.delete(submittedDraftRevision),
    );
  }, [
    roomComposer,
    showDraftPromotionProblem,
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
  const handleSendOtherWay = useCallback((): void => {
    nextSendWayRef.current = 'other-way';
    handleSend();
  }, [handleSend]);

  // CAN-5348: a no-billing refusal before any agent work hands the refused
  // submission back to this composer once send cleanup and the tab's draft
  // load are done, so the user can press Send again after recovering credits.
  // Runs imperatively from store notifications to keep streaming re-renders
  // out of the composer; most notifications return before any work.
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
        // Save the restored tree itself, not the stale pre-update React value.
        const restoredValue = structuredClone(editor.children);
        setValue(restoredValue);
        if (decision.restoreReservedInputs) {
          const { attachments, selections, revertAttachmentPath } =
            entry.submission.reservedInputs;
          for (const selection of selections) {
            state.addPendingEditorSelection(target.chatId, selection);
          }
          if (attachments.length > 0) {
            state.addPendingAttachments([...attachments], target);
          }
          if (revertAttachmentPath) {
            state.restorePendingRevertAttachment(revertAttachmentPath, target);
          }
        }
        state.saveTabDraft(target.chatId, restoredValue);
      },
      () => {
        // Restore only this composer's fields; preserve unrelated transcript/state.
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
    // Never pull focus from billing UI, another field, or another tab.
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
    // `tabId` and terminal mode re-run the check after a tab's draft loads.
  }, [
    composerRecoveryTargetKey,
    isEditingQueued,
    isTerminalMode,
    runComposerRecovery,
    tabId,
    useChatStore,
  ]);

  // CAN-5618 backstop: a credit-held queue row is that prompt's only recovery
  // copy. When a known held row leaves the queue (retried, sent after funding,
  // or deleted), clear a composer draft that is exactly its text so a stale
  // restored copy cannot send it again. Text alone cannot tell a restored
  // draft from identical typed text; both are cleared. A skipped release is
  // still consumed, never applied later.
  const heldQueueEditingRef = useRef(isEditingQueued);
  heldQueueEditingRef.current = isEditingQueued;
  const heldQueueTab = (): ChatTab | undefined => {
    const target = recoveryContextRef.current.target;
    if (!target) return undefined;
    return useChatStore
      .getState()
      .worktreeChats[
        `${target.projectId}/${target.worktreeId}`
      ]?.tabs.find((candidate) => candidate.id === target.chatId);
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
          // Message-history browsing can stash an independent draft that
          // unmount would otherwise save back after this editor was cleared.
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

  // Dictation's controls take the toolbar's place while it runs, and its
  // words show at the caret (see DictationComposerRow).
  const voiceRecording =
    voice.state === 'connecting' || voice.state === 'listening';
  // Voice mode (CAN-8468): in this computer's own writable chats only, never
  // a paired computer's, a cloud chat or a read-only one. While it runs it
  // owns the box: its bar replaces the editor and the toolbar, or its view
  // covers the chat pane (`VoiceModeViewHost`) when the pane is narrow.
  const voiceMode = useComposerVoiceMode(
    sessionChatTarget,
    sessionChatTarget !== null &&
      !readOnly &&
      !isPairedComputerId(sessionChatTarget.projectId) &&
      webCoreProjectId === undefined,
  );
  const voiceModeActive = voiceMode?.active === true && !voiceRecording;
  // The recording row also shows the speech model download a first take
  // waits for.
  const dictationRowShown = voiceRecording || speechModelPrompt.downloading;
  const cancelDictation = useCallback((): void => {
    if (speechModelPrompt.downloading) {
      speechModelPrompt.cancel();
      return;
    }
    dictationInputModeRef.current = 'typed';
    void voice.cancel();
  }, [speechModelPrompt.downloading, speechModelPrompt.cancel, voice]);
  // Enter while dictating: stop the take, and send once its words have
  // landed in the draft (the session reports idle after committing them).
  const sendAfterVoiceRef = useRef(false);
  useEffect(() => {
    // A take discarded on a chat switch must not send the incoming draft.
    sendAfterVoiceRef.current = false;
  }, [cancelShortcutChatKey]);
  const sendDictation = useCallback((): void => {
    sendAfterVoiceRef.current = true;
    void voice.stop({ send: true });
  }, [voice]);
  useEffect(() => {
    if (!sendAfterVoiceRef.current) return;
    if (voice.state === 'error') {
      sendAfterVoiceRef.current = false;
      return;
    }
    if (voice.state !== 'idle') return;
    sendAfterVoiceRef.current = false;
    handleSend();
  }, [voice.state, handleSend]);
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
      // Caret movement has only set_selection operations. Programmatic
      // restore/reset swaps children directly and calls onChange with none.
      const contentChanged =
        editor.operations.length === 0 ||
        editor.operations.some(
          (operation) => operation.type !== 'set_selection',
        );
      if (contentChanged) {
        draftRevisionRef.current += 1;
      }
      // A user edit, even one deleted again, makes the cleared composer theirs:
      // a refused submission must not reappear over it (CAN-5348).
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
        !historyNavigationProgrammaticChangeRef.current &&
        messageHistoryNavigationRef.current?.tabId === shownTabId
      ) {
        messageHistoryNavigationRef.current = null;
      }
      setValue([...newValue]);
      if (shownTabId && !isEditingQueued) {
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
    [editor, isEditingQueued, getDraftForSave, composerRecoveryTargetKey],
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
          // A slower earlier batch adds to a later one's reasons.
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

  // CAN-9371: a new message in a local Cowork project stages its pasted,
  // dropped and browsed files privately until Send. Eligibility picks the
  // import route only; a staged tile stays staged if the mode changes.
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

  // ⌘/Ctrl+U (ECW-7984): the global shortcut handler identifies the active
  // chat explicitly so a split layout with multiple visible composers opens
  // exactly one attachment picker.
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

  // ⌥M / ⌥T (ECW-7984 follow-up). Unlike the ⌘U path above, which gates on
  // layout visibility, these match on the full chat identity the global
  // handler resolved from the store's ACTIVE tab — so exactly one composer
  // reacts even when several split panels are visible at once.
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

  // Hold ⌃M to dictate (a tap leaves the take running hands-free).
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

  // Mirrors `handleImportAttachments`'s target resolution and pending-sink
  // wiring exactly (including the editing-state override) so a staged Linear
  // ticket lands in the same place a picked file attachment would.
  const handleSelectLinearTicket = useCallback(
    async (ticket: LinearTicketSearchResult) => {
      const attachmentTarget = targetOverride ?? selectedWorktree;
      if (!attachmentTarget) return;
      await stageLinearTicketAttachment(
        attachmentTarget,
        ticket,
        (attachments) =>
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
          // The report's own error, so the toast links it instead of
          // recording the same failure a second time.
          addToast(ATTACHMENT_IMPORT_ERROR_MESSAGE, 'error', undefined, {
            category: 'Chat',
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
      addToast,
      selectedWorktree,
      targetOverride,
    ],
  );

  const dropContainerRef = useRef<HTMLDivElement>(null);
  const selectedWorktreeRef = useRef(selectedWorktree);
  selectedWorktreeRef.current = selectedWorktree;
  const targetOverrideRef = useRef(targetOverride);
  targetOverrideRef.current = targetOverride;

  // Files dropped anywhere on the chat attach to this composer; the chat
  // dims while they are dragged over it. The queued-message editor keeps
  // drops on its own box for the message it edits.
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
          // The report's own error, so the toast links it instead of
          // recording the same failure a second time.
          addToast(ATTACHMENT_IMPORT_ERROR_MESSAGE, 'error', undefined, {
            category: 'Chat',
            ...(reported === undefined ? {} : { caught: reported.error }),
          });
        });
    },
  });

  const bottomRowRef = useRef<HTMLDivElement>(null);
  const [isCompact, setIsCompact] = useState(false);
  // A narrow box draws its chips small: Plan and watchers as icons, a
  // scheduled send as its time.
  const [chipsCompact, setChipsCompact] = useState(false);
  useLayoutEffect(() => {
    // Measure the composer box: on one line the toolbar row has no box of
    // its own (`display: contents`), so it cannot be observed.
    const el = dropContainerRef.current;
    if (!el) return;
    const updateCompactState = (width: number): void => {
      if (width <= 0) return;
      const rootFontSize = Number.parseFloat(
        getComputedStyle(document.documentElement).fontSize,
      );
      const compactBreakpoint = COMPACT_TOOLBAR_BREAKPOINT_REM * rootFontSize;
      const compactHysteresis = COMPACT_TOOLBAR_HYSTERESIS_REM * rootFontSize;
      setIsCompact((prev) =>
        prev
          ? width < compactBreakpoint + compactHysteresis
          : width < compactBreakpoint,
      );
      const chipsBreakpoint = COMPACT_CHIPS_BREAKPOINT_REM * rootFontSize;
      setChipsCompact((prev) =>
        prev
          ? width < chipsBreakpoint + compactHysteresis
          : width < chipsBreakpoint,
      );
    };
    updateCompactState(el.getBoundingClientRect().width);
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      updateCompactState(entry.contentRect.width);
    });
    observer.observe(el);
    const scaleObserver = new MutationObserver(() => {
      updateCompactState(el.getBoundingClientRect().width);
    });
    scaleObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-ui-scale'],
    });
    return (): void => {
      observer.disconnect();
      scaleObserver.disconnect();
    };
  }, [readOnly, tab?.id]);

  // One line by default; anything else that lives in the box (attachments,
  // selections) needs the full layout. Chips beside + (Plan, a scheduled
  // send) and the terminal mode label share the one line until
  // they leave the text too little room; then they take the row under it.
  const composerSideContentKey = [
    planReady ? 'plan-ready' : planMode ? 'plan' : '',
    showScheduledSendDraft && scheduledSendDraft
      ? `scheduled:${scheduledSendDraft.runAt}:${scheduleSendError ?? ''}`
      : '',
    isTerminalMode
      ? `terminal:${terminalModeError ?? ''}:${scriptTypeahead.hint ?? ''}`
      : '',
    chipsCompact ? 'compact' : '',
    // The recipient chip widens with the people here; a change retries the
    // one line, so it unfolds again when they leave.
    roomMode
      ? `room:${roomComposer?.recipient ?? ''}:${
          roomComposer?.room.people.filter((person) => person.where === 'here')
            .length ?? 0
        }`
      : '',
  ].join('|');
  // Only chips can crowd the text. With none beside it, the one line keeps
  // its text slot however narrow it gets (the placeholder truncates), so a
  // panel still widening as it opens never flips the layout under typing.
  const composerHasSideChips =
    planMode ||
    planReady ||
    (showScheduledSendDraft && scheduledSendDraft !== null) ||
    isTerminalMode ||
    roomMode;
  // Nothing but the text line (or voice mode's row in its place) fills the
  // box: no prompt, chips row or attachments.
  const composerHoldsOneRow =
    !isEditingQueued &&
    // A prompt lays out its own rows.
    !promptOpen &&
    pendingSelections.length === 0 &&
    pendingAttachments.length === 0 &&
    // Catalog selections awaiting setup get their own row above the text.
    !effectivePluginSelections?.unresolvedCapabilities?.length;
  const composerInline = useOneLineComposer({
    boxRef: dropContainerRef,
    hasDraftText: serializedDraft.text.length > 0,
    // Voice mode's row spans the box and its live words wrap; the shell
    // keeps it a pill on its own (`voiceOnly`).
    // Room mode keeps the one line (its recipient chip sits beside send)
    // unless it draws a row above the editor inside the box: attached room
    // messages or a room send's error (CAN-10563, CAN-10560).
    allowed: composerHoldsOneRow && !voiceModeActive && !roomHasRowsAboveEditor,
    draftRevision: value,
    minTextWidth: composerHasSideChips
      ? CHAT_COMPOSER_MIN_TEXT_WIDTH_PX
      : undefined,
    sideContentKey: composerSideContentKey,
  });
  // The selectors under the box keep their labels until that row runs out
  // of room, independently of the box's own narrow layout.
  const statusRowRef = useRef<HTMLDivElement>(null);
  // A Claude chat's interface modes, offered in the + menu under View.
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
    // The composer and the transcript column are siblings inside the
    // height-constrained `flex flex-col` wrapper that each ChatContent
    // caller provides (through ChatContent's `display: contents` root), so
    // that wrapper's height is the panel/surface height and does not change
    // when the composer shrinks — no measure→shrink→remeasure feedback loop.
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
      // A paired chat's card approves only its own chat (CAN-8569).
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

  // Open the pending plan's Plan panel beside this chat. The plan is created
  // from the pending text when its tracked id was never persisted (seeded tab
  // state), so the panel always has a plan to show.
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
      addToast(
        error instanceof Error ? error.message : 'Failed to open plan',
        'error',
        undefined,
        { category: 'Chat', projectId, worktreeId, caught: error },
      );
    }
  }, [pendingExit, trackedPlanId, addToast]);

  // The plan prompt moves the editor into its text row and back, so focus
  // follows it once the box has re-rendered.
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
  // A picked answer takes the typed text with it, as a send would.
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
    // Explicit navigation to pending attention also reopens a prompt the
    // reader previously collapsed to its composer chip. Neither action
    // resolves the pending question or plan. A reveal fired before this
    // composer mounted (another worktree's chat) waits until its question is
    // here, so a question that loads just after mount still opens.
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
  // A prompt that closes on its own also moves the editor out of its row;
  // focus goes back if that dropped it mid-typing.
  useRefocusAfterPromptClose(planCardOpen || questionPromptOpen, {
    rootRef: composerRootRef,
    focusEditor: (): void => focusEditor(editor),
    canFocus: isComposerVisible,
  });

  // A prompt that shows (a question, its next step, or a waiting plan) puts
  // the cursor in the composer's input, ready for a typed answer or note. It
  // never takes focus from another field or terminal the user is typing in.
  const promptFocusKey = questionPromptOpen
    ? `question:${activeQuestion?.requestId ?? ''}:${questionPrompt.prompt.step}`
    : planCardOpen
      ? `plan:${planRequestKey ?? ''}`
      : null;
  // A question step with its own field focuses that field instead
  // (QuestionPrompt).
  const promptFocusesEditor =
    !questionPromptOpen || questionPrompt.prompt.kind !== 'field';
  useEffect(() => {
    if (promptFocusKey === null || !promptFocusesEditor) return;
    // The prompt moves the editor into its text row: wait for Slate to
    // render it there before focusing.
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
  // Implement and its keyboard shortcut share one check, so the shortcut
  // never approves a plan the button can't, such as a Cursor plan (CAN-9377).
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

  // The Feed's Run it as a workflow opens this chat and asks for the same
  // picker this prompt's answer opens.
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

      // Execute the pipeline and only dismiss plan approval on success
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

  // A row that must be enabled first returns its outcome to the composer
  // menu, which shows the row enabling and reports a failure in place.
  // Dismissing the menu aborts `pick.signal`: the enable still runs to its
  // end, but inserts nothing.
  const handleSelectCommand = useCallback(
    (
      cmd: SlashCommandData,
      pick?: ComposerMenuPick,
    ): Promise<ComposerMenuCommandOutcome> | undefined => {
      // Replaces the trigger the command was picked from; while the menu
      // holds an enabling pick, an edited trigger inserts nothing and this
      // reports `false`.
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
          ...(supportsFastMode ? { fast: cycleSpeed } : {}),
          ...(showScheduleControls
            ? { schedule: () => setScheduleModalOpen(true) }
            : {}),
        };
        runComposerAction(action, {
          controller: composerMenu,
          handlers,
          syncDraft: syncEditorValue,
          onUnavailable: () =>
            addToast('This action is unavailable in this composer.', 'error'),
        });
        return undefined;
      }
      const insertDiscovered = (): void => {
        insertSelection(cmd);
        syncEditorValue();
        focusEditor(editor);
      };

      // Available-to-enable rows: enable the underlying skill/plugin for this
      // chat (like the plugin picker), validate it live, then insert the
      // RESOLVED invocation text. Inherited rows take the same path for the
      // resolved id alone. Other discovered rows fall straight through.
      if (!inventoryRowNeedsResolution(cmd)) {
        insertDiscovered();
        return undefined;
      }

      const entry = cmd.inventoryEntry;
      // Every enable failure is logged into the app diagnostics
      // (`app-events`) with the chat, project and worktree the removed toast
      // carried. The open menu shows it in place, and its banner records the
      // surfaced error; a pick the person dismissed shows nothing, since a
      // failed on-screen action does not toast (feedback.md, legacy error
      // ratchet).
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
        // Nothing to enable here, so the menu offers no Try again.
        reportEnableFailure('unavailable');
        return Promise.resolve('unavailable');
      }
      const target = slashCommandTarget;
      const providerType = inventoryProviderType;

      let inserted = false;
      const enableAndInsert = async (): Promise<ComposerMenuCommandOutcome> => {
        // The chat's checkout: Claude Code plugins installed for one
        // repository are inherited (and numbered) only there.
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
              setPluginSelections(
                stripAgentOnlyChatPluginSelections(
                  next,
                  agentPluginSelections,
                  pluginSelections,
                ),
                targetOverride,
              ),
            insertResolvedText: (insertText) => {
              // The person dismissed the menu: the enable stands, but the
              // command is not inserted.
              if (pick?.signal.aborted) return;
              // Reuse the trigger-range replacement with the resolved value.
              if (!insertSelection({ ...cmd, insertText })) return;
              inserted = true;
              syncEditorValue();
              focusEditor(editor);
            },
            // The outcome below reports a failure.
            onError: () => undefined,
            refreshInventory: () => {
              void invocableInventory.refresh();
            },
          },
        });
        if (outcome !== 'inserted') {
          reportEnableFailure(outcome);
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
      cycleSpeed,
      showScheduleControls,
      planPipelineAllowed,
      pendingExit,
      addToast,
      editor,
      inventoryProviderType,
      effectivePluginSelections,
      invocableInventory,
      agentPluginSelections,
      pluginSelections,
      setPluginSelections,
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

  // Offered only where the default placeholder would show, so it never hides
  // a question, plan, approval or other prompt the composer is waiting on.
  const promptSuggestion = offeredPromptSuggestion({
    suggestion: promptSuggestionEntry?.suggestion,
    dismissed: promptSuggestionEntry?.dismissed ?? false,
    latestUserMessageId,
    // Untrimmed: Slate hides the placeholder for any text, whitespace too, and
    // Tab must not insert a suggestion the person can no longer see.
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
      !isStreaming &&
      !isAccountHarness &&
      !readOnly &&
      !sandbox,
  });

  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    // The room's `@` menu (CAN-10563) takes its keys first while open.
    if (roomComposer?.mention.onKeyDown(e)) return;
    // The `!` typeahead runs before send: Enter/Tab pick a script while it is
    // open, and an unmatched draft still sends raw.
    if (scriptTypeahead.handleKeyDown(e)) return;
    if (composerMenu.handleKeyDown(e)) return;
    // Menus had the key first, so their Tab and Escape still work. With no
    // suggestion offered, Tab keeps moving focus.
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
    // Cancel an active dictation session when the user hits Escape, and keep
    // any keystroke from staying marked as voice input.
    if (e.key === 'Escape' && voice.state !== 'idle') {
      e.preventDefault();
      dictationInputModeRef.current = 'typed';
      void voice.cancel();
      return;
    }
    if (e.key.length === 1 || e.key === 'Backspace' || e.key === 'Delete') {
      dictationInputModeRef.current = 'typed';
    }

    if (!isEditingQueued && handleMessageHistoryKeyDown(e)) return;

    // ⌘/Ctrl+Enter while a turn runs: send the way Enter doesn't.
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
    // ⌘/Ctrl+Shift+Enter → approve plan exit (suppressed in edit-queued mode
    // since the plan-exit bar is hidden and Cancel/Save own the action row).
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
      // The repair stays up while its own button runs, then settles.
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

  // Expanded, the editor sizes to its text like the one-line composer;
  // the density step only caps its height on short panels.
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
  // The dictation microphone, then the voice mode button beside it. The
  // microphone is the secondary action: it keeps its place and its quiet
  // look whether or not there is a draft.
  const renderVoiceButton = (): JSX.Element | null =>
    voiceAvailable || voiceMode !== null ? (
      // No gap inside the pair: two quiet buttons carry their own padding,
      // so their icons sit as far apart as the second is from the filled
      // button after it.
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
        capsule
        shortcut={DICTATION_SHORTCUT_LABEL}
        preparing={speechModelPrompt.preparing}
      />
    ) : null;

  // Terminal mode keeps the default box and adds its dashed warning edge,
  // red while the last command could not be sent.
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
      // That computer creates the chat with its own defaults, as its New chat
      // does (CAN-8567); the draft lands once the chat arrives (CAN-9186).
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
      const currentTab = Object.values(current.worktreeChats)
        .flatMap((state) => state.tabs)
        .find((candidate) => candidate.id === tabId);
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
  // App Advisor never shows the star prompt; a brand without a source
  // repository has no store, so nothing counts or shows there either.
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
  // The chat-state notices (refresh, paired connection, refused changes)
  // ride the stack of whichever composer shows: the chat's main composer,
  // or the queued-message editor while the main one is hidden behind it.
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
        {/* A refresh error or paired-computer notice still shows on a
            read-only chat, in the composer's stack. */}
        <ComposerNoticeStack data-testid="chat-input-notices">
          {chatStateNotices}
        </ComposerNoticeStack>
        {/* The banners above the composer, in place of the box. */}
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
            // In place of the notice whose Hand off stopped: one problem,
            // one notice. Choose a model brings that notice back.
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
            // A chat imported as history: say where it came from, not that
            // it was archived.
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

  // The editor and the controls around it, laid out by the box below: in
  // the box itself, or in the plan-approval prompt's text row.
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
                          : isAccountHarness
                            ? 'Send a message'
                            : (promptSuggestion ??
                              hostPlaceholder ??
                              chatPlaceholder)
      }
      placeholderSuffix={
        promptSuggestion !== null ? <PromptSuggestionKeyHint /> : undefined
      }
    />
  );
  // Room mode's recipient chip, first on the trailing side, beside the send
  // it scopes (CAN-10560).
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
        // In the plan prompt's text row the controls sit on its one line, as
        // on the one-line composer.
        inline={composerInline || promptOpen}
        rowRef={bottomRowRef}
        leadingSlot={
          <>
            <div
              // The prompt shows no +, but + stays mounted out of view: its menu
              // is the popup @, / and $ open over the box, there as here.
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
              {/* Non-interactive anchor for composer submenus. `Menu` attaches an
                  ArrowDown/ArrowUp open listener to its anchor, so anchoring the
                  popup on the wrapper that CONTAINS the `+` button gave ArrowDown a
                  second meaning: the button's keydown bubbled to the wrapper and
                  opened both surfaces. This span shares the wrapper's box (so
                  placement is unchanged) without containing the trigger. */}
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
                  ? { onPickLinear: (): void => setLinearPickerOpen(true) }
                  : {})}
                disabled={isTerminalMode || sandbox}
                dataTestIdPrefix="chat-input"
                // The pickers' spacing: clear of the composer, like the
                // model and approval menus.
                gap={PICKER_GAP}
                triggerRef={plusTriggerRef}
                capsuleTrigger
                // A chat scope that serves no attachments, plugins, files or
                // composer actions shows no `+`; each key a backend turns on
                // brings its row, and the `+`, back.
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
                // The inline pick lists this computer's marketplaces and writes
                // the local core's selection: a cloud or paired chat picks from
                // its own catalog.
                {...(localPluginControls.inlinePick
                  ? {
                      onSelectPlugin: (
                        ref: { marketplaceId: string; pluginName: string },
                        { label, enabled }: { label: string; enabled: boolean },
                      ): void => {
                        // The mention pill lands regardless of enablement state
                        // so an already-enabled plugin can still be called out
                        // inline.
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
          // Editing a queued message, Cancel and Save take send's place,
          // as capsules at send's height. Otherwise (the plan prompt's text
          // row too) the microphone keeps its place beside the trailing
          // action, and with an empty draft voice mode takes Send's slot,
          // so nothing moves or changes weight as the person types.
          // A shell command is typed, not dictated: no microphone.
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
              // An open question owns the trailing action, even mid-turn: stop
              // returns once the question is closed (x or Esc).
              // Until something is answered, Skip takes send's place.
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
              // Typed while a turn runs: Send takes Stop's place and names what
              // Enter does, and ⌘↵ when this chat can steer. Esc still stops.
              // A Stop already pressed, armed or refused keeps its slot, and so
              // does a pane that doesn't own Esc (an inactive split pane).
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
              // Beside Stop only the microphone: voice mode waits for the turn.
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
                  // A turn still starting on a sleeping project ends only once
                  // it wakes: the stop says what it waits for (CAN-6721).
                  stopWaitsForWake={cloudTurnWaitsForWake}
                  armed={cancelShortcutArmed}
                  shortcutReady={composerShortcutsEnabled}
                  dataTestId="chat-stop-generation"
                />
              </>
            ) : voiceMode !== null &&
              // In room mode the room send keeps its slot (CAN-10563).
              !roomMode &&
              !draftHasSendableContent &&
              pendingModelChange === undefined ? (
              // Nothing to send: voice mode is the primary action, in Send's
              // slot and Send's look. Typing swaps only the icon in that
              // slot, so nothing beside it moves or changes weight.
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

  // A prompt's text row: the composer's own editor, microphone, and send.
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
      // Under the controls row the panel edge sits as far from the controls
      // as the composer box does above them (8px each side).
      className="relative z-30 mx-auto w-full max-w-[var(--chat-composer-shell-width)] chat-width-transition shrink-0 px-4 pt-2 pb-2"
    >
      {/*
        Guidance and its dismissal are owned by the hook, which resets them on
        every attempt. Keying dismissal on the error message here used to
        silence this modal permanently: a denied microphone reports the same
        string on every retry.
      */}
      <VoiceDictationErrorModal
        guidance={voice.errorGuidance}
        onDismiss={voice.dismissError}
      />
      {/* Composer notices: the shared stack owns their spacing and composer
          corners, and collapses when none render. Every notice is the shared
          `Notice` primitive. */}
      <ComposerNoticeStack data-testid="chat-input-notices">
        {/* One notice shows at a time: each member's rank is in
            `COMPOSER_NOTICE_ORDER`, set on the notice or around its
            wrapper here. Outside the queued-edit guards: the editor
            renders them while it hides the main composer, so a refresh
            error never hides during a queued edit. */}
        {chatStateNotices}
        {/* Why voice mode ended early here, with Try again. */}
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
              // A chat with conversation is locked to its provider, so the
              // picker can't move it; an empty one can still choose.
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
        {/* A cloud task the web core refused to create says why first, with
            Try again (CAN-6098). */}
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
        {/* A cloud task deleted on another device keeps its draft and
            attachments, and offers a new chat with them (CAN-6614). */}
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
        {/* A cloud chat whose models could not be read says so, with Try
            again, instead of a raw model id and a disabled Send (CAN-6615). */}
        {webCoreProjectId !== undefined ? (
          <ComposerNoticeRank kind="model-catalog">
            <WebCoreModelCatalogNotice projectId={webCoreProjectId} />
          </ComposerNoticeRank>
        ) : null}
        {/* A send refused before it was saved: the draft is back above, and
            this says why (CAN-6364 cloud, CAN-6701 local gateway refusal), as
            the cloud chat page does. */}
        {!isEditingQueued &&
        composerRefusalTarget !== null &&
        sendRefusal !== undefined ? (
          <Notice
            errorSource="chat-input-send-refused"
            composerRank="send-refused"
            intent="destructive"
            data-testid="chat-input-send-refused"
            onDismiss={(): void => dismissSendRefusal(composerRefusalTarget)}
            dismissLabel="Dismiss"
          >
            {composerRefusalNotice(sendRefusal)}
          </Notice>
        ) : null}
        {/* People arrived under a prompt to the agent: it still goes to
            the agent (CAN-10563), said above the box so it doesn't move. */}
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
        {/* A locked model's unlock that couldn't open (CAN-6937). */}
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
        {/* A cloud Stop that couldn't name its turn: the turn may still run,
            and Stop stays to try again (CAN-6592). It says "select" rather
            than "click" so it reads for Esc and touch too. */}
        {!isEditingQueued &&
        isStreaming &&
        cloudStop === 'not_stopped' &&
        !stopFailedDismissed ? (
          <Notice
            errorSource="chat-input-stop-failed"
            composerRank="stop-failed"
            intent="destructive"
            data-testid="chat-input-stop-failed"
            onDismiss={(): void => setStopFailedDismissed(true)}
            dismissLabel="Dismiss"
          >
            {"Couldn't stop the reply yet. Select Stop to try again."}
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
        {!isEditingQueued && draftHandoffWaiting ? (
          <Notice
            intent="attention"
            composerRank="draft-handoff-waiting"
            data-testid="chat-input-draft-handoff-waiting"
            title={DRAFT_HANDOFF_WAITING_TITLE}
            actions={
              <NoticeButton
                variant="primary"
                onClick={(): void => receiveChatDraftTexts()}
              >
                {DRAFT_HANDOFF_WAITING_RETRY}
              </NoticeButton>
            }
          >
            {DRAFT_HANDOFF_WAITING_MESSAGE}
          </Notice>
        ) : null}
        {/* A Home first send whose model was refused (CAN-5021). First in
            the stack: it says why the prompt above never sent. Only the
            chat the user is looking at takes focus. */}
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
        {/* Resource-guard warning (chat send blocked by memory pressure or concurrency cap) */}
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

        {/* Completed turn that produced nothing (CAN-2307). Sits above the
              stuck-agent warning: this one describes a turn that is already
              over, so it names the state the user is actually in. */}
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

        {/* Resume a turn the app closed on, in place (CAN-5177). */}
        {showInterruptedTurnResume &&
          sessionChatTarget !== null &&
          interruptedTurnResumeUserMessageId !== undefined && (
            <ComposerNoticeRank kind="interrupted-resume">
              <InterruptedTurnResumeNotice
                {...(tab?.interruptedTurnResumePromptKind
                  ? { promptKind: tab.interruptedTurnResumePromptKind }
                  : {})}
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

        {/* Explicit Resume for a turn the user stopped (CAN-3137). One resume
            offer at a time: the app-closed one above wins. */}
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

        {/* Catching up: main is behind the agent, so a quiet transcript is
            not a stuck agent. It replaces the stuck warning and offers no
            action that touches the turn; Stop stays. */}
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

        {/* Stuck agent warning */}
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

        {/* Shared, universal AI Credits usage-limit + routing-status banners.
            Driven by the target-keyed store (fed authoritatively by the main
            process), so they render on every chat surface. Existing-session
            scheduling and code-worktree-only actions are passed independently.
            The usage-limit notice yields to the routing-status card whenever
            that card shows, so the two never offer and confirm credits at
            once (CAN-4757). */}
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
            {/* A failed gateway-routed Claude turn (CAN-9268). Ranks above
                the connector notice, so that can't displace its Try again. */}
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
            {/* While the usage-limit notice yields to this card, the card
                stands in for it and takes its rank, so "This chat needs a
                provider" can't take the slot from it. */}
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
                        onContinue: handleContinueOnAiCredits,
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
            {/* A confirmed advanced-model unlock, in the chat it started in
                (CAN-5027). Hidden, not dismissed, while a queued message is
                being edited. */}
            <ComposerNoticeRank kind="unlock-confirmed">
              <ModelUnlockConfirmedBanner
                target={tab ? bannerTarget : null}
                model={model}
              />
            </ComposerNoticeRank>
            {/* An org gateway the member has no working key for. Reads its own
                state rather than the target-keyed store: nothing has failed at
                runtime yet — the point is to catch it BEFORE the first turn. */}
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
            {/* Neither a native login nor spendable credits: nothing can pay for
                the next turn, and the raw provider `Please run /login` names only
                one of the two remedies. Surfaces both up front (ECW-9091). */}
            {/* `target` feeds the runtime path: a turn that already died on an
                empty credit balance shows the banner even when the derived
                pre-flight condition says the user is fine (CAN-2413).
                `gatewayOnlyModel` uses the same helper as the billing toggle's
                `lockKind: 'gateway-only-model'`, so the banner and the toggle
                never disagree about whether a native login is a remedy. */}
            {/* An AI gateway model bills to the member's own gateway key, so
                neither a Claude sign-in nor AI Credits is its remedy; a key
                problem has its own gateway key banner. And while the
                model-unavailable notice above offers the user's own gateway
                model, it is the one notice for this dead end; the locked rows'
                recovery still offers sign-in and credits (CAN-6444). */}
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
                  {...(signedOutNoSourceWhenFunded
                    ? { onCreditsArrived: handleSignedOutCreditsArrived }
                    : {})}
                  recoveryRequest={billingRecoveryRequest}
                />
              </ComposerNoticeRank>
            )}
          </>
        )}
        {/* An advanced-model purchase still finishing in the browser
            (CAN-5030). Beside the billing notices but outside their
            queued-edit guard: while the purchase is pending, this is the only
            cue that it is still being followed, so it never hides. */}
        <ComposerNoticeRank kind="unlock-pending">
          <ModelUnlockPendingBanner chatId={tabId} />
        </ComposerNoticeRank>

        {/* Plan detection banner */}
        {!isEditingQueued && worktreeChatTarget && (
          <ComposerNoticeRank kind="plan-detection">
            <PlanDetectionBanner
              projectId={worktreeChatTarget.projectId}
              worktreeId={worktreeChatTarget.worktreeId}
              chatId={worktreeChatTarget.chatId}
            />
          </ComposerNoticeRank>
        )}

        {/* Suggests sharing a skill or plugin this chat keeps using, in the
              shared suggestion corner (renders nothing here). Session
              target so Cowork chats are covered too. */}
        {!isEditingQueued && sessionChatTarget && (
          // Offers into the suggestion corner, not this stack, so it takes
          // no part in the composer's slot.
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

        {/* A guest Try it chat whose capability needs an account. A paired
            computer's chat has no Try it here: its plugins aren't edited
            from this window (CAN-8379). */}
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

        {/* Offers to turn a request the user keeps repeating into a skill. */}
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

        {/* Recurring automations that target this chat. Session target, not
              the worktree target: Cowork and App Advisor chats schedule too. */}
        {!isEditingQueued && (
          <ComposerNoticeRank kind="scheduled-automations">
            <ScheduledAutomationsNotice target={sessionChatTarget} />
          </ComposerNoticeRank>
        )}

        {/* Mods of plugins this chat turned on that its next message won't
            load, from discovery for the provider the chat uses now. */}
        {sessionChatTarget !== null && organizationPicksLeftOut.length > 0 ? (
          <ComposerNoticeRank kind="organization-items-left-out">
            <OrganizationItemsLeftOutNotice
              items={organizationPicksLeftOut}
              // Any save of the chat's plugins resolves them against the
              // project, which leaves these out.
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
        {/* The project's recommended tools this chat doesn't turn on, once
            per project for each it hasn't shown (CAN-8460). Mounted while
            the list rereads too, so an unanswered hint survives a refresh. */}
        {!isEditingQueued && trackedProjectId !== undefined ? (
          <ComposerNoticeRank kind="recommended-connectors-hint">
            <RecommendedConnectorsHintHost
              projectId={trackedProjectId}
              items={recommendedToConnect}
              seenStore={recommendedConnectorsHintSeen()}
              onReview={(): void => {
                // Customize opens in the main window: bring it in front of
                // a popped-out chat.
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

      {/* Docked tool-approval prompt(s) — replaces the previous in-transcript
          card mount. Renders above the composer for the active chat only;
          see `ToolApprovalDock.tsx` for the multi-approval navigation
          contract. */}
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

      {/* Compact queue: the tip is a banner of its own, as wide as
          the drawer, and the drawer's tabs hold the queue and the chat's
          background work, one list open at a time. The queue stays while a
          queued message is open in the editor. */}
      {compactQueue && (
        <>
          {!isEditingQueued && (
            <ComposerNoticeStack>
              {/* Each tip holds its own place in the chat's one-notice
                  slot (its tip claim or `composerRank`), so it records an
                  impression or claims the shared suggestion slot only while
                  it shows. */}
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

      {/* The composer's top drawer, under the notices and approvals: the
          tip (CAN-4904) first, then the chat's background work (D11). It
          draws nothing while neither shows. */}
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
        // Esc dismisses the `!` typeahead rather than stopping the turn.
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
        {/* The chat area dims while files are dragged over it. */}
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
        {/* Attachments lead the box, above the text: code selections first,
            then files, in one strip. */}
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
                // Only a registered, unreserved staged tile has a private
                // copy to discard; ordinary tiles never touch the disk.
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
            // Its send state belongs to one request: a new one starts clean.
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
            // Unsent comments and Open plan read this computer's plans
            // (CAN-8569).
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
      {/* A Claude Mod's status lines hang from the composer's bottom edge. */}
      <ClaudeModStatusDrawer chat={modSurfaceChat} />

      {/* The queued-message editor edits text only and omits the row. */}
      {!isEditingQueued && (
        <ComposerStatusRow
          rowRef={statusRowRef}
          // While a cloud Stop waits for its project to wake, the row says
          // so in text under Stop (CAN-6721).
          stopWaitsForWake={cloudStopWaitsForWake}
          // The model and its effort lead the row and take its free width,
          // truncating as it narrows; the permission level and the usage
          // meter trail it at their own width.
          fill="start"
          start={
            <>
              <div
                // Nothing on the row collapses: the model name truncates as
                // the row narrows, its icon folding away at the first ellipsis.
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
                    // An Auto patch on its way: the chip keeps the paired
                    // computer's value until it answers (CAN-8345).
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
                    // The paired computer keeps an OpenCode chat on OpenCode.
                    {...(pairedLockedHarness === undefined
                      ? {}
                      : { capturedHarness: pairedLockedHarness })}
                    openSignal={modelPickerOpenSignal}
                    onSelect={handlePairedModelChange}
                  />
                ) : webCorePickerRows !== undefined ? (
                  // A cloud chat lists its web core catalog in the shared
                  // picker the web's cloud chats use (CAN-6175 R5), with the
                  // brand name the web passes for rows no vendor claims
                  // (CAN-6753).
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
                    // The harness the chat runs on, passed as the web
                    // passes it: a model on another one can't be picked
                    // (CAN-6761). None known restricts nothing.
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
                    // The menu sits over the row, left-aligned to the box.
                    allowTriggerShrink
                    foldTriggerIconWhenTight
                    foldTriggerIconOnTruncate
                    hideTriggerChevron
                    menuAlignRef={dropContainerRef}
                    menuAlignEdge="left"
                    // The composer already makes the chip's job plain.
                    triggerTooltip={null}
                    disabled={
                      isTerminalMode || tab?.firstSendPreparing === true
                    }
                    openSignal={modelPickerOpenSignal}
                    onRestoreFocus={(): void => {
                      requestAnimationFrame(() => focusEditor(editor));
                    }}
                  />
                )}
              </div>
              {/* Tri-state contract: a model that declares an explicit empty
              supported set does not think at all, and one with a single
              level leaves nothing to pick, so the control is hidden
              entirely (matching the web composer's gating). An absent
              declaration already resolved to the provider fallback above. */}
              {effortControl !== 'none' ? (
                <ThinkingLevelPanelPicker
                  testId="chat-input-thinking-level-button"
                  selectionKey={JSON.stringify([
                    composerProjectId,
                    composerWorktreeId,
                    tab?.id,
                    model,
                  ])}
                  // A cloud model may run fast mode without effort levels,
                  // as on the web (CAN-6322).
                  speedOnly={effortControl === 'speed-only'}
                  // Every level the model declares, None and Low included;
                  // a stored level it lacks shows as its nearest lower one.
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
                  // Opens over its own trigger, 8px left of its edge.
                  menuAlignEdge="left"
                  menuAlignOffset={-8}
                  // Fast mode rides in the effort panel, for models that
                  // offer it; Ultra fast is its third, purple state.
                  {...(supportsFastMode
                    ? {
                        fastMode: {
                          on: requestedSpeed !== 'standard',
                          ultra: requestedSpeed === 'ultrafast',
                          disabled: isTerminalMode,
                          onToggle: cycleSpeed,
                        },
                      }
                    : {})}
                />
              ) : null}
              {pendingTurnSettingsState ? (
                // The row's own gap is zero (each control pads itself), so
                // the cue carries its lead-in on a wrapper, never the badge.
                <span className="flex shrink-0 pl-2">
                  <PendingTurnSettingsHint pending={pendingTurnSettingsState} />
                </span>
              ) : null}
              {/* Multi-repo projects: the folder the chat runs in, beside
                  effort. Its name truncates with the model's as the row
                  narrows. */}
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
              <AgentSecretsComposerControl
                // Its pending revokes, notice and open list belong to one chat.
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
                        onChange={handleApprovalModeChange}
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
                  // A cloud chat's meter is folded from its answers' meters
                  // only: with none, no meter, never a zero (CAN-6755).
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
                      // Every cloud turn bills to AI Credits, so a cloud chat's
                      // meter shows no USD and no plan limits (CAN-5028).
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
                      // Only this computer's own sessions answer what fills
                      // their window or what they cost; never a cloud chat.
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
            // The modal displayed the effective set (local ∪ surviving
            // inherited defaults) computed from the layers frozen at modal
            // open. Split the chosen set back into tab-local selections and
            // tombstones against that same snapshot: unchecked inherited
            // entries become durable chat-level rejections, entries the tab
            // already owned locally stay local, and tombstones derive from
            // the pre-strip chosen set so agent-locked stripping cannot
            // reject a default the user left checked.
            const currentChatTab = useChatStore
              .getState()
              .worktreeChats[
                `${watcherDestination.projectId}/${watcherDestination.worktreeId}`
              ]?.tabs.find((candidate) => candidate.id === watcherDestination.chatId);
            // A recommendation applied in the modal replaced the project
            // layer; its new defaults are inherited, not the chat's own.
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
                  ]?.tabs.find((candidate) => candidate.id === watcherDestination.chatId);
                if (
                  !liveTab ||
                  liveTab.readOnly ||
                  liveTab.pendingInitialCreation
                )
                  throw new Error('Chat target is unavailable');
                // Apply only this picker's intent after any pending authorization;
                // its older snapshot must not remove the newly resolved capability.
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
                  // The layer this save was split against (CAN-9977).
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
                  // Nothing was saved. The picker shows the chat against the
                  // project's stored defaults, with the person's edits, and
                  // its next save is split against them.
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
          lockedSelections={agentPluginSelections}
          // Managed account turns cannot reload their CLI mid-turn, so the
          // deferred-tools setting has no effect there.
          showDeferredToolsToggle={
            !isAccountHarness ||
            effectiveProviderType === 'copilot' ||
            effectiveProviderType === 'opencode'
          }
          deferredToolsAllowed={tab?.deferredToolsAllowed !== false}
          ownerDocument={getDocument(composerRootRef.current)}
        />
      )}

      {linearPickerOpen && (
        <Suspense fallback={null}>
          <LinearTicketPickerModal
            onSelect={(ticket): void => void handleSelectLinearTicket(ticket)}
            onClose={() => setLinearPickerOpen(false)}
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

      {/* Cross-provider switch confirmation (CAN-6445): switch this chat in
          place, or for Claude and Codex continue in a new chat. Hosted here rather than inside
          ModelPicker because the picker is shared with pipelines, hooks,
          automations, the Agent base-model modal and the Home composer, none of
          which have a chat to continue. Opened in the composer's own document
          so a popped-out composer shows it, and takes its Escape, there.

          The copy names the MODEL and nothing else. "Claude", "Codex" and
          "harness" are internal vocabulary; the model the user just clicked is
          the only name they have any reason to recognize, so the dialog is
          written entirely in terms of it. Keep provider labels out of here. */}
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
                  // A Bot Primary (CAN-7402) or an Orchestrator chat only continues
                  // in a new chat.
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
            // A paired computer's chat switches in place only: the new
            // chat's summary would run on this computer (CAN-8345).
            pairedComputerProjectId === undefined &&
            (continueRepair === null ||
              handoffModelRepairOffersRetry(continueRepair.reason)) &&
            isContinuableHarnessPair(lockedProvider, continuePick.provider)
              ? {
                  // The explicit fork: a new chat that starts from a summary.
                  // After a local model's refusal it is also the retry.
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
              // Start new chat steps aside unless the model is local (start
              // Ollama, then retry); otherwise it would stop the same way.
              // Switch chat doesn't use the handoff model. The dialog's own
              // spinner reports the one-time default run.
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
