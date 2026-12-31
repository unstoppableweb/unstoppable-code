import type { AgentModelConfig } from '../agent-model-config';
import type { AgentProviderType, ChatInterfaceMode } from '../agent-providers';
import type { ApprovalDefaults, ApprovalRule } from '../approval-policy';
import type { BotMode } from '../bots/bot-mode';
import type { BrowserDrawerTabId } from '../browser';
import type { BrowserSharedProfilePreference } from '../browser-profiles';
import type { DataSharingOptInFeature } from '../canopy-server';
import type { ChatDetail } from '../chat-detail';
import type { CloudSpeechModelId } from '../canopy-core/core/voice/speech';
import type { ChatModel } from '../chat-models';
import type {
  ClaudeModAdmission,
  ClaudeProjectServerAdmission,
  ClaudeProjectServerRefusal,
} from '../claude-mods/admission';
import type { CopilotHostSelection } from '../copilot-selection';
import type { ManagedDelegationMode } from '../delegation/discovery';
import type { ManagedDelegationModelPolicy } from '../delegation/model-policy';
import type { FileIndexingPreferences } from '../file-indexing';
import type { GlobalInstructionsConfig } from '../global-instructions';
import type {
  InstalledItemRef,
  InstalledItemUninstallTarget,
} from '../installed-items';
import type { McpRemovalRecovery } from '../mcp-removal';
import type { McpHttpAuthHandler } from '../mcp-servers';
import type { MessagingChannelListening } from '../messaging-channels/index';
import type { PlanModeHintRecord } from '../onboarding';
import type { OnboardingTipDismissals } from '../onboarding-tips';
import type { GitHubStarPromptRecord } from '../onboarding/github-star-prompt';
import type { PlanDetectionRule } from '../plan-detection';
import type { SendWhileRunning } from '../remote-control/shell/input-delivery';
import type { ProfileRoleId } from '../plugin-catalog';
import type { ChatTabPluginSelections } from '../plugins/selections';
import type { ReferenceEnrichmentMode } from '../reference-previews';
import type {
  SidebarActivityCollapsed,
  SidebarNavLayout,
  SidebarPinnedChatOrder,
  SidebarSectionLayout,
} from '../sidebar';
import type { SuggestionsState } from '../suggestions';
import type { TelemetryShareScope } from '../telemetry';
import type { TerminalPreset, TerminalShellProfileId } from '../terminal';
import type { StandardThinkingLevel } from '../thinking';
import type { UsageDataPreferences } from '../usage-data';
import type { WorkspaceContext } from '../workspace-context';

export const NAVIGATION_MODES = ['code', 'work'] as const;
export type NavigationMode = (typeof NAVIGATION_MODES)[number];

export const WORKSPACE_LAYOUT_MODES = ['minimal', 'advanced'] as const;
export type WorkspaceLayoutMode = (typeof WORKSPACE_LAYOUT_MODES)[number];

export interface TerminalDrawerPreferences {
  terminalDrawerCollapsed: boolean;
  terminalDrawerHeight: number;
  terminalDrawerActiveTabId: BrowserDrawerTabId;
  disabledTerminalShellProfileIds: TerminalShellProfileId[];
  terminalPresets: TerminalPreset[];
  terminalSettingsRevision: number;
}

export type MergeQueueAgentHandling = 'always' | 'when_hook_absent' | 'never';

export interface CopilotAccount {
  host: string;
  login: string;
}

export type AccountProxyConnectionKind = 'server' | 'local' | 'device';

export interface AccountProxyConnection {
  readonly id: string;
  readonly kind: AccountProxyConnectionKind;
  readonly url: string;
}

export const ACCOUNT_PROXY_ROUTING_STRATEGIES = [
  'round-robin',
  'weighted-round-robin',
  'fill-first',
] as const;

export type AccountProxyRoutingStrategy =
  (typeof ACCOUNT_PROXY_ROUTING_STRATEGIES)[number];

export type BillingLane =
  | 'claude-native'
  | 'codex-native'
  | 'antigravity-native'
  | 'ai-credits'
  | 'ollama';

export type ProjectOwnerContext =
  | { kind: 'personal' }
  | { kind: 'organization'; organizationId: string };

export type BranchNamePrefixMode = 'github' | 'custom' | 'none';

export interface BranchDisplayMappingSettings {
  replaceHyphens: boolean;
  capitalize: boolean;
}

export interface BranchDisplayMapping {
  id: string;
  label: string;
  matcher: string;
  result: string;
  settings: BranchDisplayMappingSettings;
  enabled: boolean;
  builtin: boolean;
  examples: string[];
  readonlyExampleCount: number;
}

export type SidebarSortMode = 'last-updated' | 'manual';

export type PrInstructionMode = 'replace' | 'append';

export const THEME_NAMES = [
  'default',
  'unstoppable',
  'dusk',
  'lime',
  'ocean',
  'retro',
  'neo',
  'forest',
] as const;
export type ThemeName = (typeof THEME_NAMES)[number];

export const COLOR_MODES = ['light', 'dark', 'system'] as const;
export type ColorMode = (typeof COLOR_MODES)[number];

export const SIDEBAR_APPEARANCES = ['opaque', 'translucent'] as const;
export type SidebarAppearance = (typeof SIDEBAR_APPEARANCES)[number];

export const WORKTREE_DIFF_STATS_STYLES = ['short', 'complete'] as const;
export type WorktreeDiffStatsStyle =
  (typeof WORKTREE_DIFF_STATS_STYLES)[number];

export const SCROLLBAR_BEHAVIORS = [
  'system',
  'always',
  'scroll',
  'hover',
  'never',
] as const;
export type ScrollbarBehavior = (typeof SCROLLBAR_BEHAVIORS)[number];

export const CHAT_ENRICHMENT_MODES = ['replace', 'hover', 'off'] as const;
export type ChatEnrichmentMode = ReferenceEnrichmentMode;

export const ATTRIBUTION_SOURCES = [
  'search',
  'social-media',
  'youtube',
  'friend-coworker',
  'blog-article',
  'github',
  'work-team',
  'other',
] as const;
export type AttributionSourceId = (typeof ATTRIBUTION_SOURCES)[number];

export interface ActivationQuietHours {
  enabled: boolean;
  startHour: number;
  endHour: number;
}

export interface WindowBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export const OS_NOTIFICATION_MACOS_SOUNDS = [
  'Basso',
  'Blow',
  'Bottle',
  'Frog',
  'Funk',
  'Glass',
  'Hero',
  'Morse',
  'Ping',
  'Pop',
  'Purr',
  'Sosumi',
  'Submarine',
  'Tink',
] as const;

export const OS_NOTIFICATION_WINDOWS_SOUNDS = [
  'Mail',
  'Message',
  'Reminder',
  'SMS',
] as const;

export const OS_NOTIFICATION_TOP_LEVEL_SOUNDS = [
  'System',
  'None',
  ...OS_NOTIFICATION_MACOS_SOUNDS,
  ...OS_NOTIFICATION_WINDOWS_SOUNDS,
] as const;

export type OsNotificationTopLevelSound =
  (typeof OS_NOTIFICATION_TOP_LEVEL_SOUNDS)[number];

export const OS_NOTIFICATION_CATEGORY_SOUNDS = [
  'Default',
  ...OS_NOTIFICATION_TOP_LEVEL_SOUNDS,
] as const;

export type OsNotificationCategorySound =
  (typeof OS_NOTIFICATION_CATEGORY_SOUNDS)[number];

export interface OsNotificationCategorySoundMap {
  chat: OsNotificationCategorySound;
  script: OsNotificationCategorySound;
  hook: OsNotificationCategorySound;
  gitCommit: OsNotificationCategorySound;
  gitPush: OsNotificationCategorySound;
  prCreate: OsNotificationCategorySound;
  pipeline: OsNotificationCategorySound;
  terminal: OsNotificationCategorySound;
  runComment: OsNotificationCategorySound;
  botLogin: OsNotificationCategorySound;
  botDecision: OsNotificationCategorySound;
  activation: OsNotificationCategorySound;
}

export interface NotificationCategoryMap {
  chat: boolean;
  script: boolean;
  hook: boolean;
  gitCommit: boolean;
  gitPush: boolean;
  prCreate: boolean;
  pipeline: boolean;
  terminal: boolean;
  runComment: boolean;
  botLogin: boolean;
  botDecision: boolean;
  activation: boolean;
}

export const IN_APP_NOTIFICATION_PLACEMENTS = [
  'top-right',
  'bottom-right',
  'bottom-left',
  'top-left',
] as const;

export type InAppNotificationPlacement =
  (typeof IN_APP_NOTIFICATION_PLACEMENTS)[number];

export interface InAppNotificationPreferences {
  enabled: boolean;
  placement?: InAppNotificationPlacement;
  placementChosen?: true;
  categories: NotificationCategoryMap;
}

export interface OsNotificationPreferences {
  enabled: boolean;
  skipWhenFocused: boolean;
  defaultSound: OsNotificationTopLevelSound;
  categories: NotificationCategoryMap;
  categorySounds: OsNotificationCategorySoundMap;
}

export interface PromotionalNotificationPreferences {
  enabled: boolean;
  arbitrary: boolean;
}

export type PromotionalNotificationCategory = Exclude<
  keyof PromotionalNotificationPreferences,
  'enabled'
>;

interface DefaultModelConfig extends AgentModelConfig {
  thinkingLevel?: StandardThinkingLevel;
}

export interface ProviderModelSelection {
  model: ChatModel;
  thinkingLevel: StandardThinkingLevel;
  modelConfig?: DefaultModelConfig;
}

export interface ModelDefaultsByProvider {
  claude: ProviderModelSelection;
  codex: ProviderModelSelection;
  ollama: ProviderModelSelection | null;
  aiCredits?: ProviderModelSelection | null;
  cursor?: ProviderModelSelection | null;
  copilot?: ProviderModelSelection | null;
  antigravity?: ProviderModelSelection | null;
  opencode?: ProviderModelSelection | null;
}

export const SAME_AS_DEFAULT_TASK_MODEL = '@same-as-default';

export interface TaskModelChoices {
  smallTasks: ChatModel | null;
  codeReview: ChatModel | null;
  gitWriting: ChatModel | null;
  memory: ChatModel | null;
  orchestrator: ChatModel | null;
}

export function createDefaultTaskModelChoices(): TaskModelChoices {
  return {
    smallTasks: null,
    codeReview: null,
    gitWriting: null,
    memory: null,
    orchestrator: null,
  };
}

export type TelemetrySharingVisibility = 'off' | TelemetryShareScope;

export interface TelemetrySharingPreferences {
  transcripts: TelemetrySharingVisibility;
  plans: TelemetrySharingVisibility;
  metadata: TelemetrySharingVisibility;
  summaries: TelemetrySharingVisibility;
}

export interface DataSharingOptInHistoryEntry {
  enabledAt: string;
  sharing: TelemetrySharingPreferences;
}

export const AI_CREDITS_ROUTING_MODES = ['off', 'on-quota', 'on'] as const;
export type AiCreditsRoutingMode = (typeof AI_CREDITS_ROUTING_MODES)[number];

export const CHAT_BILLING_FRAMEWORKS = ['subscription', 'ai-credits'] as const;
export type ChatBillingFramework = (typeof CHAT_BILLING_FRAMEWORKS)[number];

export type LastActiveContext =
  | { kind: 'worktree'; workspaceId: string; worktreeId: string }
  | {
      kind: 'cowork';
      workspaceId: string;
      workEntryId?: string;
    };

export type CodeGraphPreferenceMode =
  | 'enabled'
  | 'disabled'
  | 'selected-workspaces';

export interface CodeGraphPreferences {
  mode: CodeGraphPreferenceMode;
  selectedWorkspaceIds: string[];
  generationTimeoutMinutes: number;
}

export type AppAdvisorProjectAgentAccessMode =
  | 'enabled'
  | 'selected-owners'
  | 'disabled';

export interface AppAdvisorProjectAgentAccess {
  mode: AppAdvisorProjectAgentAccessMode;
  selectedOwners: ProjectOwnerContext[];
}

export type NativeAccountProvider = 'claude' | 'codex';

export interface NativeProviderAccountRecord {
  accountKey: string;
  changedAt?: number;
  subscriptionRestoredAt?: number;
}

export interface BrowserSearchEngine {
  readonly id: string;
  readonly name: string;
  readonly urlTemplate: string;
}

export type PipelineAdvisorAutomaticRuns = 'all' | 'failed';

export interface PreferencesData extends TerminalDrawerPreferences {
  nativeProviderAccounts?: Partial<
    Record<NativeAccountProvider, NativeProviderAccountRecord>
  >;
  personalWorkspaceCatalogSync: 'off' | 'private';
  personalCatalogOfferSeen: boolean;
  personalCatalogNotice: 'collision' | 'removed' | 'full' | 'failed' | null;
  orgProjectDefaultDestinationRoot?: string;
  orgProjectCloneProtocol?: 'https' | 'ssh';
  cursorEnabled?: boolean;
  googleSubscriptionDisconnected?: boolean;
  copilotEnabled?: boolean;
  opencodeEnabled?: boolean;
  accountProxyEnabled?: boolean;
  accountProxyEnabledSetByUser?: boolean;
  oneWindowEnabled?: boolean;
  accountProxyConnection?: AccountProxyConnection | null;
  accountProxyKeepChatOnOneAccount?: boolean;
  accountProxyRouteClaude?: boolean;
  accountProxyRouteCodex?: boolean;
  accountProxyLocalStartWithApp?: boolean;
  accountProxyLocalRoutingStrategy?: AccountProxyRoutingStrategy;
  copilotAccount?: CopilotAccount;
  copilotVaultSelection?: CopilotHostSelection | null;
  cursorAgentPath?: string;
  workspaceDefaultLayoutMode: WorkspaceLayoutMode;
  chatWidth?: 'default' | 'full';
  navigationMode: NavigationMode;
  worktreePanelPercent: number;
  activityPanelExpanded: boolean;
  activityPanelWidthPercent: number;
  kanbanWorktreePanelPercent: number;
  kanbanActivityPanelExpanded: boolean;
  kanbanActivityPanelWidthPercent: number;
  kanbanChatPanelVisible: boolean;
  sidebarCollapsed: boolean;
  sidebarProjectSortMode?: SidebarSortMode;
  sidebarWidth: number;
  sidebarCodeSectionCollapsed: boolean;
  sidebarCoworkSectionCollapsed: boolean;
  sidebarOrchestratorCollapsed: boolean;
  sidebarActivityCollapsed?: SidebarActivityCollapsed;
  sidebarNavLayout: SidebarNavLayout;
  sidebarSectionLayout?: SidebarSectionLayout;
  sidebarPinnedChatOrder?: SidebarPinnedChatOrder;
  sidebarBotOrder?: string[];
  branchNamePrefixMode: BranchNamePrefixMode;
  branchNameCustomPrefix: string;
  deleteBranchOnArchive: boolean;
  archiveOnMerge: boolean;
  groupChildBranchesWithBase: boolean;
  defaultChatProvider: AgentProviderType;
  defaultChatModelByProvider: ModelDefaultsByProvider;
  defaultBotProvider?: AgentProviderType;
  defaultBotModelByProvider?: ModelDefaultsByProvider;
  defaultBotMode?: BotMode;
  appAdvisorBotMode?: BotMode;
  defaultWorktreeProvider: AgentProviderType;
  defaultWorktreeModelByProvider: ModelDefaultsByProvider;
  taskModels: TaskModelChoices;
  approvalDefaults: ApprovalDefaults;
  claudeModAdmissions: ClaudeModAdmission[];
  claudeModsDisabled: boolean;
  claudeProjectServerAdmissions?: ClaudeProjectServerAdmission[];
  claudeProjectServerRefusals?: ClaudeProjectServerRefusal[];
  globalApprovalRules: ApprovalRule[];
  onboardingTipsDismissed: OnboardingTipDismissals;
  suggestions: SuggestionsState;
  lastResolvedDefaultLane?: BillingLane;
  lastResolvedDefaultLaneByScope?: {
    chat?: BillingLane;
    worktree?: BillingLane;
  };
  summaryModel: ChatModel;
  summaryModelSetByUser?: boolean;
  summaryThinkingLevel: StandardThinkingLevel;
  handoffSummaryModel: ChatModel;
  handoffSummaryThinkingLevel: StandardThinkingLevel;
  worktreeSummaryEnabled: boolean;
  worktreeSummaryModel: ChatModel;
  worktreeSummaryThinkingLevel: StandardThinkingLevel;
  planDiagramModel: ChatModel;
  planDiagramThinkingLevel: StandardThinkingLevel;
  codeReviewModel: ChatModel;
  codeReviewThinkingLevel: StandardThinkingLevel;
  prGenerationModel: ChatModel;
  prGenerationThinkingLevel: StandardThinkingLevel;
  prInstructions: string;
  prInstructionMode: PrInstructionMode;
  commitGenerationModel: ChatModel;
  commitGenerationThinkingLevel: StandardThinkingLevel;
  commitInstructions: string;
  commitInstructionMode: PrInstructionMode;
  branchNamingModel: ChatModel;
  branchNamingThinkingLevel: StandardThinkingLevel;
  branchNamingInstructions: string;
  globalInstructions: GlobalInstructionsConfig;
  pipelineAdvisorEnabled: boolean;
  pipelineAdvisorAutomaticRuns: PipelineAdvisorAutomaticRuns;
  slackOrchestratorRequestsEnabled: boolean;
  messagingChannelRequestsEnabled: MessagingChannelListening;
  orgMemoryInjectionEnabled: boolean;
  localMemoryEnabled: boolean;
  localMemoryLearnFromChats: boolean;
  localMemoryEnabledSetByUser: boolean;
  localMemoryModel: ChatModel;
  localMemoryModelSetByUser?: boolean;
  localMemoryThinkingLevel: StandardThinkingLevel;
  pipelineAdvisorModel: ChatModel;
  pipelineAdvisorThinkingLevel: StandardThinkingLevel;
  disabledPipelineIds: string[];
  appAdvisorModel: ChatModel;
  appAdvisorThinkingLevel: StandardThinkingLevel;
  cronGenerationModel: ChatModel;
  cronGenerationThinkingLevel: StandardThinkingLevel;
  ifCommandGenerationModel: ChatModel;
  ifCommandGenerationThinkingLevel: StandardThinkingLevel;
  splitPrThresholdLines: number;
  splitPrEnabled: boolean;
  splitPrPlannerModel: ChatModel;
  splitPrPlannerThinkingLevel: StandardThinkingLevel;
  globalPluginSelections?: ChatTabPluginSelections;
  disabledInstalledItems?: string[];
  pendingInstalledItemUninstalls?: Array<{
    target: InstalledItemUninstallTarget;
    refs: InstalledItemRef[];
    context?: WorkspaceContext;
    harnessKeep?: 'all' | string[];
    mcpRemoval?: McpRemovalRecovery;
  }>;
  parkedCodexPlugins?: Array<{
    key: string;
    pluginId: string;
    pluginName: string;
    marketplacePath: string | null;
    remoteMarketplaceName: string | null;
    version?: string;
    state: 'parking' | 'parked' | 'restoring';
    sourceDigest?: string;
    marketplaceSourceDigest?: string;
  }>;
  initializedCuratedPluginDefaults?: string[];
  appAdvisorPluginSelections: ChatTabPluginSelections;
  pipelineChatPanelVisible?: boolean;
  pipelineChatPanelWidthPercent?: number;
  workflowEditChatWidthPercent?: number;
  pipelineEditorPluginSelections?: ChatTabPluginSelections;
  appAdvisorDialogBounds: {
    x: number;
    y: number;
    width: number;
    height: number;
  } | null;
  appAdvisorNavCollapsed?: boolean;
  codexMultiAgentAppAdvisorEnabled: boolean;
  providerModelConfigDefaults: Partial<
    Record<AgentProviderType, DefaultModelConfig>
  >;
  codexFastModeDefaultEnabled: boolean;
  branchDisplayMappings: BranchDisplayMapping[];
  reviewCommitMessage: boolean;
  rtkEnabled: boolean;
  autoRetryTransientErrorsChats: boolean;
  autoRetryTransientErrorsPipelines: boolean;
  agentRebaseResolutionEnabled: boolean;
  mergeQueueAgentHandling: MergeQueueAgentHandling;
  agentRebaseResolutionModel: ChatModel | null;
  agentRebaseResolutionThinkingLevel: StandardThinkingLevel | null;
  scriptTimeoutMinutes: number;
  codexAppServerIdleTimeoutMinutes: number;
  claudeSessionIdleTimeoutMinutes: number;
  defaultChatInterfaceMode: ChatInterfaceMode;
  defaultStandaloneChatInterfaceMode: ChatInterfaceMode;
  defaultAppAdvisorInterfaceMode: ChatInterfaceMode;
  preventClaudeNativeCaffeinate: boolean;
  claudeMaxTurns: number | null;
  maxActiveChatTurns: number | null;
  maxActivePipelineExecutions: number | null;
  canopyBackgroundProcessesMode: 'canopy' | 'terminal';
  pipelinesMode: 'canopy' | 'terminal';
  workerConcurrencyLimit: number;
  memoryHoldEnabled: boolean;
  bypassCodexAppServerIdleTimeoutUnderCriticalPressure: boolean;
  memoryPressureWarningThresholdBytes: number;
  memoryPressureCriticalThresholdBytes: number;
  keepSystemAwakeWhileAgentsActive: boolean;
  runInBackground?: boolean;
  managedDelegationMode?: ManagedDelegationMode;
  managedDelegationMaxConcurrent?: number;
  managedDelegationMaxDepth?: number;
  managedDelegationLifetimeLimit?: number;
  managedDelegationModelPolicy?: ManagedDelegationModelPolicy;
  codexMultiAgentWorktreeChatsEnabled: boolean;
  codexMultiAgentStandaloneChatsEnabled: boolean;
  codexMultiAgentPipelinesEnabled: boolean;
  codexMaxConcurrentSubagents?: number | null;
  deferredToolsWorktreeChatsEnabled?: boolean;
  deferredToolsStandaloneChatsEnabled?: boolean;
  deferredToolsAppAdvisorEnabled?: boolean;
  deferredToolsPipelineAssistantEnabled?: boolean;
  lastOpenApp: string;
  disabledOpenApps: string[];
  lastSelectedWorktreeProjectId: string;
  lastSelectedWorktreeId: string;
  lastActiveContext: LastActiveContext | null;
  executionDetailViewMode: 'list' | 'flow';
  worktreeViewMode: 'list' | 'kanban';
  worktreeFilterHiddenWorkspaceIds: string[];
  auditRetentionDays: number;
  automationRunRetentionDays?: number;
  aiCreditsRoutingMode?: AiCreditsRoutingMode;
  lastChatBillingFramework?: ChatBillingFramework;
  theme: ThemeName;
  colorMode: ColorMode;
  sidebarAppearance?: SidebarAppearance;
  worktreeDiffStatsStyle?: WorktreeDiffStatsStyle;
  scrollbarBehavior?: ScrollbarBehavior;
  singleDollarMath?: boolean;
  promptSuggestionsEnabled?: boolean;
  promptStashShortcut?: string | null;
  linearChatEnrichmentMode?: ChatEnrichmentMode;
  githubChatEnrichmentMode?: ChatEnrichmentMode;
  issueTrackerChatEnrichmentModes?: Readonly<
    Record<string, ChatEnrichmentMode>
  >;
  uiScale: number;
  ledgerAgentRecordingEnabled?: boolean;
  repeatTaskAutomationSuggestionsEnabled?: boolean;
  skillSuggestionsEnabled?: boolean;
  rendererCodeCacheSchemeEnabled?: boolean;
  chatDetail?: ChatDetail;
  sendWhileRunning?: SendWhileRunning;
  windowBounds: WindowBounds | null;
  windowMaximized: boolean;
  windowFullScreen: boolean;
  ollamaServerPort: number;
  ollamaConnectionMode: OllamaConnectionMode;
  ollamaExecutablePath: string;
  mcpProxyPort: number;
  hideAnthropicNav: boolean;
  inAppNotifications: InAppNotificationPreferences;
  osNotifications: OsNotificationPreferences;
  fileAutoSave: boolean;
  inAppBrowserLocalServersOnly?: boolean;
  inAppBrowserSearchEngineId?: string;
  inAppBrowserCustomSearchEngines?: BrowserSearchEngine[];
  openAppLinksInBuiltInBrowser?: boolean;
  useAsSystemDefaultBrowser?: boolean;
  browserSharedProfile?: BrowserSharedProfilePreference | null;
  voiceDictationEnabled: boolean;
  voiceReadAloudVoice?: string;
  voiceSpeakingSpeed?: number;
  voiceSpeechModel?: 'local' | CloudSpeechModelId;
  voiceCloudVoice?: string;
  voiceAgentModel?: ChatModel;
  voiceHandoffAsksFirst?: boolean;
  voiceMicrophoneDeviceId?: string;
  closeToTray: boolean;
  globalFocusShortcutEnabled: boolean;
  globalFocusShortcut: string;
  activationQuietHours: ActivationQuietHours;
  promotionalNotifications: PromotionalNotificationPreferences;
  closeToTrayDisclosedAt?: string;
  osNotificationsDeniedAt?: string;
  osNotificationOfferAnsweredAt?: string;
  branchNamingPluginSelections: ChatTabPluginSelections;
  commitGenerationPluginSelections: ChatTabPluginSelections;
  prGenerationPluginSelections: ChatTabPluginSelections;
  worktreeSummaryPluginSelections: ChatTabPluginSelections;
  codexCompatDisabledPlugins: string[];
  mcpHttpAuthDefaultHandler: McpHttpAuthHandler;
  fileIndexing: FileIndexingPreferences;
  planDetection: PlanDetectionPreferences;
  fileLabels: FileLabelBucket[];
  changedFilesHiddenLabelIds: string[];
  autoDownloadUpdates: boolean;
  automaticUpdateChecks: boolean;
  showDiagnosticsPill: boolean;
  memoryDiagnosticsEnabled: boolean;
  onboardingCompleted: string[];
  releaseHighlightsLastSeenVersion: string | null;
  attributionSource?: AttributionSourceId;
  attributionSourceDetail?: string;
  profileRole?: ProfileRoleId;
  profileRoles?: ProfileRoleId[];
  profileRoleDetail?: string;
  profileIntent?: string;
  guestConsentAcceptedAt?: string;
  guestConsentTosVersion?: string;
  guestSessionCount?: number;
  guestUpgradeNudgeLastShownSessionCount?: number;
  mobileInstallCueSnoozedUntil?: string;
  mobileInstallCueDismissed?: boolean;
  homeOnboardingSuggestions?: LegacyPlanModeChecklistInput;
  planModeHint?: PlanModeHintRecord;
  githubStarPrompt?: GitHubStarPromptRecord;
  legalConsentAcceptedAt?: string;
  legalConsentTosVersion?: string;
  dataChoicesConfirmedAt?: string;
  usageAnalyticsDeclinedAtOnboarding: boolean;
  orgSharingNoticesSeen?: Record<string, string>;
  dataSharingOptInHints?: Partial<
    Record<DataSharingOptInFeature, { dismissedAt: string }>
  >;
  dataSharingOptInHistory?: DataSharingOptInHistoryEntry[];
  usageData: UsageDataPreferences;
  telemetrySharing: TelemetrySharingPreferences;
  telemetrySharingTier?: 'free' | 'paid';
  telemetrySharingPromptSeen: boolean;
  gitExecutablePath: string;
  codeGraph?: CodeGraphPreferences;
  appAdvisorProjectAgentAccess?: AppAdvisorProjectAgentAccess;
}

export interface FileLabelMatcher {
  id: string;
  pattern: string;
  enabled: boolean;
  stopMatching: boolean;
  builtin: boolean;
}

export interface FileLabelBucket {
  id: string;
  name: string;
  enabled: boolean;
  stopFurtherLabels: boolean;
  builtin: boolean;
  matchers: FileLabelMatcher[];
}

export interface PlanDetectionPreferences {
  disabledBuiltinRuleIds: string[];
  customRules: PlanDetectionRule[];
}

export type OllamaConnectionMode = 'managed' | 'manual';

export interface LegacyPlanModeChecklistInput {
  startedAt: string;
  entries: {
    'plan-mode'?: {
      dismissedAt?: string;
      completedAt?: string;
    };
  };
}
