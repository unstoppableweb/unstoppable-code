import { ArchiveScheduleWarningHost } from '@/components/chat/ArchiveScheduleWarningHost';
import { NewBotSetupHost } from '@/components/bots/NewBotSetupHost';
import {
  startNewBotDraftFromProposal,
  useNewBotSetupActive,
} from '@/stores/newBotSetupStore';
import { DesktopLiveShareViewer } from '@/live-share/DesktopLiveShare';
import { useLiveShareViewerStore } from '@/live-share/live-share-viewer-store';
import { HomeLoading } from '@/components/home/HomeLoading';
import {
  AppLoadingScreen,
  StartupReady,
} from '@/components/onboarding/AppLoadingScreen';
import { WindowsGitRequiredScreen } from '@/components/startup/WindowsGitRequiredScreen';
import { DesktopProviderSignInHost } from '@/components/auth/DesktopProviderSignInHost';
import { ResumeQueueModal } from '@/components/usage-limit/ResumeQueueModal';
import { CloneProgressModal } from '@/components/worktree/CloneProgressModal';
import {
  resolveStartupGateView,
  useWindowsGitRequirement,
} from '@/hooks/useWindowsGitRequirement';
import { isCanopyCloudConnected } from '@/lib/canopy-cloud';
import { useShellReadiness, type ShellInputs } from '@/hooks/useShellReadiness';
import {
  preloadablePalette,
  schedulePalettePreload,
} from '@/lib/preloadable-palette';
import { loadOnOpen } from '@/lib/load-on-open';
import {
  localPlatform,
  shellDrawsTitlebarDragRegion,
} from '@/lib/local-platform';
import {
  openAccountSettingsFromRemoteControl,
  requestRemoteControlDialogOpen,
} from '@/lib/navigation/remote-control-dialog';
import { bridgeMainSkillsChanged } from '@/lib/skillsChanged';
import {
  openCloudAccountSettings,
  openGitHubSettings,
  openSettingsDeepLink,
} from '@/lib/navigation/settings-destinations';
import { initializeDelegationActivityStore } from '@/stores/delegationActivityStore';
import { initializeLiveBackgroundTaskStore } from '@/stores/liveBackgroundTaskStore';
import {
  NAVIGATION_PAGE_REPLAY_PRIVACY,
  replayBlockClassFor,
} from '@canopy/desktop-instrumentation/posthog-replay-surfaces';
import { CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT } from '@canopy/desktop-shared/constants/canopy-cloud';
import {
  CONSENT_TOS_VERSION,
  type CanopyGuestConsent,
} from '@canopy/desktop-shared/constants/consent';
import { isGuestAccount } from '@canopy/desktop-shared/lib/guest-account';
import { INSTALLED_UPDATE_NOTIFICATION_ID_PREFIX } from '@canopy/desktop-shared/lib/linux-update-copy';
import {
  APP_ADVISOR_PROJECT_ID,
  type AppAdvisorAction,
  type ChatWindowCommand,
  type PreferencesLoadResult,
  type PreferencesSavePatch,
  type WorktreeChatBadgesSummary,
} from '@canopy/desktop-shared/types';
import { REMOTE_CONTROL_LABEL } from '@canopy/protocol';
import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { SurfaceFindHost } from '@canopy/ui-app/find';
import {
  getInAppNotificationContainerClasses,
  TitlebarIconButton,
} from '@canopy/ui-shared';
import { EditBigIcon } from '@canopy/ui-shared/icons/AppIcons';
import {
  Fragment,
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type JSX,
} from 'react';
import { ImportPlanModalHost } from './components/activity/ImportPlanModal';
import { AppAdvisorDockPage } from './components/app-advisor/AppAdvisorDockPage';
import { useBotWorkPanelOpenRequests } from './components/bots/DesktopBotWork';
import { useBotSignInNotifications } from '@/components/bots/useBotSignInNotifications';
import { useBotDecisionEntryPoints } from '@/components/bots/useBotDecisionEntryPoints';
import { AppAdvisorMinimizedBubble } from './components/app-advisor/AppAdvisorMinimizedBubble';
import { AppAdvisorPanelShadow } from './components/app-advisor/AppAdvisorPanelShadow';
import { AppAdvisorMainRuntimeBridge } from './components/app-advisor/AppAdvisorRuntimeBridge';
import { AutomationInstallContinuationHost } from './components/automations/AutomationInstallContinuationHost';
import { CommitMessageReviewModalHost } from './components/github/CommitMessageReviewModal';
import { GitHubConnectOfferHost } from './components/github/GitHubConnectOfferHost';
import { ImportProjectsInvite } from './components/import-projects/ImportProjectsInvite';
import { ImportProjectsModalHost } from './components/import-projects/ImportProjectsModalHost';
import { useOnboardingActiveStore } from './components/onboarding/split-steps/onboardingActive';
import { SplitStepOnboardingHost } from './components/onboarding/split-steps/SplitStepOnboardingHost';
import { useSplitStepOnboardingEnabled } from './components/onboarding/split-steps/onboardingActive';
import { useOnboardingReplayStore } from './components/onboarding/split-steps/onboardingReplay';
import { DevPagesShell } from './components/pages/DevPagesShell';
import { MainPage } from './components/pages/MainPage';
import { StandaloneChatPage } from './components/pages/StandaloneChatPage';
import { ActionFailureCards } from './components/shared/ActionFailureCards';
import { WorktreeErrorNotice } from './components/worktree/WorktreeErrorNotice';
import { isDevPage } from './components/pages/dev-pages';
import { PipelineEditorRuntimeBridge } from './components/pipeline/PipelineEditorRuntimeBridge';
import { ReleaseHighlightsHost } from './components/release-highlights/ReleaseHighlightsHost';
import { CrashReportPromptHost } from './components/crash-reports/CrashReportPromptHost';
import { RemoteControlConnectToasts } from './components/remote-access/RemoteControlConnectToasts';
import { RemoteControlSessionsDialog } from './components/remote-access/RemoteControlSessionsDialog';
import { WorkspaceRecoveryNotice } from './components/background-service/WorkspaceRecoveryNotice';
import { RemoteAccessHost } from './components/remote-access/RemoteAccessHost';
import { RepoRulesModalHost } from './components/repo-rules/RepoRulesModalHost';
import { ScriptActionsDesktopHost } from './components/script-actions/ScriptActionsDesktopHost';
import { DataSharingOptInSheetHost } from './components/settings/DataSharingOptInSheetHost';
import { OrgSharingRequirementNoticeHost } from './components/settings/OrgSharingRequirementNoticeHost';
import { ChatShareHost } from './components/share/ChatShareHost';
import { CloudReachBackApprovalHost } from './components/mcp/CloudReachBackApprovalHost';
import { PublicShareDispatchHost } from './components/share/PublicShareDispatchHost';
import { ShareInstallModalHost } from './components/share/ShareInstallModal';
import { CloudConnectGate } from './components/shared/CloudConnectGate';
import { GuestUpgradeNudge } from './components/shared/GuestUpgradeNudge';
import { SuggestionCorner } from '@canopy/ui-app/suggestions';
import { OsNotificationOfferProducer } from './components/suggestions/OsNotificationOfferProducer';
import { DeviceAiGatewayConflictNotice } from './components/settings/DeviceAiGatewayConflictNotice';
import { RepeatTaskOfferProducer } from './components/suggestions/RepeatTaskOfferProducer';
import { RunCommentsModalHost } from './components/shared/RunCommentsModal';
import { ShareSessionStatusModal } from './components/shared/ShareSessionStatusModal';
import {
  Surface,
  CenteredLoadingSpinner,
  DelayedLoadingPlaceholder,
  LoadingHandoff,
} from '@canopy/ui-shared/components';
import { ToastContainer } from './components/shared/ToastContainer';
import { DesktopBotModeReviewHost } from './components/bots/DesktopBotModeReviewHost';
import { ScriptFailureOutputModal } from './components/activity/ScriptFailureOutputModal';
import { OverlayLayerSlot } from './components/overlay-layer/OverlayLayerSlot';
import { installAboveBrowserMirror } from './components/above-browser/aboveBrowserMirror';
import {
  shouldReserveSidebarTrafficLightRegion,
  sidebarDockedEdgeCss,
  titlebarCornerWidthCss,
  titlebarCreateTaskLeftCss,
  titlebarRowPaddingBottomCss,
  titlebarRowPaddingTopCss,
  titlebarToggleLeadingCss,
} from './components/sidebar-layout';
import { AppSidebar } from './components/sidebar/AppSidebar';
import { NavigationHistoryButtons } from './components/sidebar/NavigationHistoryButtons';
import { SidebarToggleButton } from './components/sidebar/SidebarToggleButton';
import { SkillSuggestionsModal } from './components/skills/SkillSuggestionsModal';
import { UsageLimitResumeModal } from './components/usage-limit/UsageLimitResumeModal';
import { WatcherModalHost } from './components/watchers/WatcherModalHost';
import { AddWorkspaceModalHost } from './components/worktree/AddRepoModal';
import { BaseBranchChangeConfirmationModalHost } from './components/worktree/BaseBranchChangeConfirmationModal';
import { BranchFromConfirmationModalHost } from './components/worktree/BranchFromConfirmationModal';
import { ImportSessionModalHost } from './components/worktree/ImportSessionModalHost';
import { APP_BOTTOM_STATUS_HOST_ID } from './hooks/useAppBottomStatusHost';
import { useAutoArchiveNotifications } from './hooks/useAutoArchiveNotifications';
import { useBillingLaneRuntimeSync } from './hooks/useBillingLaneRuntimeSync';
import {
  useDesktopBillingGate,
  useDesktopBillingReadinessSync,
} from './hooks/useDesktopBillingReadiness';
import { useChatEventSubscriptions } from './hooks/useChatEventSubscriptions';
import { useDetectedPlansSubscription } from './hooks/useDetectedPlansSubscription';
import { useGlobalShortcuts } from './hooks/useGlobalShortcuts';
import { useModelUnlockReturn } from './hooks/useModelUnlockReturn';
import { usePipelineCompletionToasts } from './hooks/usePipelineCompletionToasts';
import { usePresenceReporter } from './hooks/usePresenceReporter';
import { useRemoteControlSubscription } from './hooks/useRemoteControlSubscription';
import { usePairedComputersSidebarFollower } from './paired-computers/usePairedComputersSidebar';
import { useRunCommentUpdates } from './hooks/useRunCommentUpdates';
import { useStandaloneChatEventSubscriptions } from './hooks/useStandaloneChatEventSubscriptions';
import { useTerminalActivitySubscription } from './hooks/useTerminalActivitySubscription';
import { useTerminalCompletionToasts } from './hooks/useTerminalCompletionToasts';
import { useTerminalDrawerAttentionSubscriptions } from './hooks/useTerminalDrawerAttentionSubscriptions';
import { useUpdateBusyReporter } from './hooks/useUpdateBusyReporter';
import { dispatchAppAction } from './lib/app-actions/dispatcher';
import { brandText } from './lib/brand';
import {
  flushChatInterest,
  getChatInterest,
  subscribeChatInterest,
  useChatInterestDeclaration,
} from './lib/chat-interest';
import { initCurrentUiStateTracking } from './lib/current-ui-state/initCurrentUiStateTracking';
import {
  NAVIGATION_FALLBACK_PAGE,
  useIsPageAvailable,
} from './lib/navigation/page-availability';
import { isWorkflowsTabId } from './lib/navigation/workflows-navigation';
import { applyOsNotificationOfferPreferences } from './lib/osNotificationOffer';
import {
  refreshInAppNotificationPrefs,
  refreshOsNotificationPrefs,
  setOsNotificationNavigationHandler,
} from './lib/osNotifications';
import {
  emitPreferencesUpdated,
  subscribePreferencesUpdated,
} from './lib/preferences-events';
import { useRendererDiagnostics } from './lib/renderer-diagnostics';
import {
  requestSidebarPreviewClose,
  requestSidebarPreviewOpen,
  requestSidebarPreviewOpenFromFocus,
  startSidebarEdgeHoverWatch,
} from './lib/sidebar-preview-controller';
import { prefetchTerminalShellProfiles } from './lib/terminalShellProfiles';
import { applyChatWidth, applyDisplayPreferences } from './lib/theme';
import { useInAppNotificationPlacement } from './lib/useInAppNotificationPlacement';
import { WatcherDeliveryDeduplicator } from './lib/watcherDeliveryDeduplicator';
import { WatcherDeliveryScheduler } from './lib/watcherDeliveryScheduler';
import { installWorkspaceContextSelectionSync } from './lib/workspaceContextSelection';
import { followWorkspaceContext } from './lib/followWorkspaceContext';
import { canNavigateToWorktreeFromSidebarItems } from './lib/worktreeNavigation';
import { useAppAdvisorStore } from './stores/appAdvisorStore';
import { setMainContentCover } from './stores/mainContentCover';
import { installMainContentCoverLeaveOnNavigation } from './lib/mainContentCoverLeave';
import { ensureArchivedContainersSubscription } from './stores/archivedContainersStore';
import { useBranchDisplayStore } from './stores/branchDisplayStore';
import { useBranchGroupingPreferenceStore } from './stores/branchGroupingPreferenceStore';
import { ensureBrowserEventSubscription } from './stores/browserEventSubscription';
import { useBrowserStore } from './stores/browserStore';
import { invalidateApprovalDefaults } from './stores/chat/approval-defaults';
import { followClaudeModAdmissionPreferences } from './stores/chat/claude-mod-discovery';
import { useChatPrefetch } from './stores/chat/chat-prefetch';
import { waitForWorktreeHydration } from './stores/chat/hydration';
import { isRetiredPlanChatScope } from './stores/chat/plan-explore-registry';
import {
  isClaudeTerminalBackedChatTab,
  WATCHER_TERMINAL_ONLY_MESSAGE,
} from './stores/chat/tab-utils';
import {
  useStaleChatCatchUp,
  type StaleChatCatchUpHost,
} from './stores/chat/stale-catch-up';
import { useChatSidebarStore } from './stores/chatSidebarStore';
import { useLabsExperimentKnownOff } from './stores/labsExperimentsStore';
import { orchestratorHasUnread } from './lib/bots/bot-chats-tracked';
import {
  initializeClaudeTerminalChatSync,
  acknowledgeWorktreeChatPageEntry,
  initializeVisibleContextSync,
  useChatStore,
} from './stores/chatStore';
import { useCloudConnectGateStore } from './stores/cloudConnectGateStore';
import { useFeatureFlagsStore } from './stores/featureFlagsStore';
import { useRemoteControlStore } from './stores/remoteControlStore';
import { useCloudAccountAvailable } from './lib/cloud-account';
import { openOrchestratorWorkflowDraft } from './lib/workflows/orchestrator-workflow-draft';
import { useFileLabelsStore } from './stores/fileLabelsStore';
import { useFileTabUiStore } from './stores/fileTabUiStore';
import { useGitHubStore } from './stores/githubStore';
import { useGlobalPluginDefaultsStore } from './stores/globalPluginDefaultsStore';
import { startLinkBrowserTargetReporter } from './stores/linkBrowserTargetReporter';
import { initNavigationHistoryTracking } from './stores/navigationHistoryStore';
import { useNavigationModeStore } from './stores/navigationModeStore';
import { useNavigationStore } from './stores/navigationStore';
import { setFixedSidePanelTabsClosable } from './stores/panelLayoutStore';
import { usePipelineCompatDetailStore } from './stores/pipelineCompatDetailStore';
import { useProjectsStore } from './stores/projectsStore';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';
import { useReleaseHighlightsStore } from './stores/releaseHighlightsStore';
import { useSidebarPageHandoffStore } from './stores/sidebarPageHandoffStore';
import { useSidebarStore } from './stores/sidebarStore';
import { isWorkerUnsettled, useWorkersStore } from './stores/workersStore';
import { useMemoryReportStore } from './stores/memoryReportStore';

const staleChatCatchUpHost: StaleChatCatchUpHost = {
  current: getChatInterest,
  subscribe: subscribeChatInterest,
  flush: flushChatInterest,
};

const SettingsOverlay = lazy(() =>
  import('./components/settings/SettingsOverlay').then((module) => ({
    default: module.SettingsOverlay,
  })),
);

const MemoryReportOverlay = lazy(() =>
  import('./components/resource-diagnostics/MemoryReportOverlay').then(
    (module) => ({ default: module.MemoryReportOverlay }),
  ),
);

const HomePage = lazy(() => {
  if (__CANOPY_E2E__)
    window.__CANOPY_REACT_WORK__?.markStartup('homePageImportStartAtMs');
  return import('./components/pages/HomePage').then((module) => {
    if (__CANOPY_E2E__)
      window.__CANOPY_REACT_WORK__?.markStartup('homePageImportDoneAtMs');
    return { default: module.HomePage };
  });
});

const WorkflowsPage = loadOnOpen(() =>
  import('./components/pages/WorkflowsPage').then((m) => m.WorkflowsPage),
);

const PluginsPage = loadOnOpen(() =>
  import('./components/pages/PluginsPage').then((m) => m.PluginsPage),
);

const DesktopReadAloudNotices = lazy(() =>
  import('./components/voice/DesktopReadAloudNotices').then((m) => ({
    default: m.DesktopReadAloudNotices,
  })),
);
const DesktopStandingConditions = lazy(() =>
  import('./components/standing-conditions/DesktopStandingConditions').then(
    (m) => ({
      default: m.DesktopStandingConditions,
    }),
  ),
);

const HeaderStateGalleryPage = lazy(() =>
  import('./components/pages/HeaderStateGalleryPage').then((m) => ({
    default: m.HeaderStateGalleryPage,
  })),
);

const NoticeStateGalleryPage = lazy(() =>
  import('./components/pages/NoticeStateGalleryPage').then((m) => ({
    default: m.NoticeStateGalleryPage,
  })),
);

const HostedPage = lazy(() =>
  import('./components/pages/HostedPage').then((m) => ({
    default: m.HostedPage,
  })),
);
const SharedArtifactsPage = lazy(() =>
  import('./components/pages/SharedArtifactsPage').then((m) => ({
    default: m.SharedArtifactsPage,
  })),
);
const BotsPage = lazy(() =>
  import('./components/pages/BotsPage').then((m) => ({
    default: m.BotsPage,
  })),
);
const DecisionsPage = lazy(() =>
  import('./components/pages/DecisionsPage').then((m) => ({
    default: m.DecisionsPage,
  })),
);
const FeedPage = loadOnOpen(() =>
  import('./components/pages/FeedPage').then((m) => m.FeedPage),
);
const AuditTrailPage = lazy(() =>
  import('./components/pages/AuditTrailPage').then((m) => ({
    default: m.AuditTrailPage,
  })),
);

const StatisticsPage = lazy(() =>
  import('./components/pages/StatisticsPage').then((m) => ({
    default: m.StatisticsPage,
  })),
);

const WorktreeStateGalleryPage = lazy(() =>
  import('./components/pages/WorktreeStateGalleryPage').then((m) => ({
    default: m.WorktreeStateGalleryPage,
  })),
);

const ActivityStateGalleryPage = lazy(() =>
  import('./components/pages/ActivityStateGalleryPage').then((m) => ({
    default: m.ActivityStateGalleryPage,
  })),
);

const MessageBubbleStateGalleryPage = lazy(() =>
  import('./components/pages/MessageBubbleStateGalleryPage').then((m) => ({
    default: m.MessageBubbleStateGalleryPage,
  })),
);

const ChangeReviewPage = lazy(() =>
  import('./components/pages/ChangeReviewPage').then((m) => ({
    default: m.ChangeReviewPage,
  })),
);

const UsagePage = lazy(() =>
  import('./components/pages/UsagePage').then((m) => ({
    default: m.UsagePage,
  })),
);

const WorkersPage = lazy(() =>
  import('./components/pages/WorkersPage').then((m) => ({
    default: m.WorkersPage,
  })),
);

const RemoteControlModal = lazy(() =>
  import('./components/remote-control/RemoteControlModal').then((m) => ({
    default: m.RemoteControlModal,
  })),
);

const CloudSignInGate = lazy(() =>
  import('./components/onboarding/CloudSignInGate').then((m) => ({
    default: m.CloudSignInGate,
  })),
);

const LegalConsentGate = lazy(() =>
  import('./components/onboarding/LegalConsentGate').then((m) => ({
    default: m.LegalConsentGate,
  })),
);

const CommandPalette = preloadablePalette(
  () =>
    import('./components/command-palette/CommandPalette').then((m) => ({
      default: m.CommandPalette,
    })),
  () =>
    import('./components/command-palette/CommandPalette?palette-retry').then(
      (m) => ({ default: m.CommandPalette }),
    ),
  (props) => props.historyProjectId ?? '',
);

const AppAdvisorQuickPromptModal = lazy(() =>
  import('./components/app-advisor/AppAdvisorQuickPromptModal').then((m) => ({
    default: m.AppAdvisorQuickPromptModal,
  })),
);

const FileSearchPalette = preloadablePalette(
  () =>
    import('./components/file-search-palette/FileSearchPalette').then((m) => ({
      default: m.FileSearchPalette,
    })),
  () =>
    import('./components/file-search-palette/FileSearchPalette?palette-retry').then(
      (m) => ({ default: m.FileSearchPalette }),
    ),
);

const PrPicker = lazy(() =>
  import('./components/pr-picker/PrPicker').then((m) => ({
    default: m.PrPicker,
  })),
);

const FileTabCloseGuard = lazy(() =>
  import('./components/chat/FileTabCloseGuard').then((m) => ({
    default: m.FileTabCloseGuard,
  })),
);

const PipelineExecutionCompatHost = lazy(() =>
  import('./components/activity/PipelineExecutionCompatHost').then((m) => ({
    default: m.PipelineExecutionCompatHost,
  })),
);
const SplitPreflightModalHost = lazy(() =>
  import('./components/activity/SplitPreflightModal').then((m) => ({
    default: m.SplitPreflightModalHost,
  })),
);

const GUEST_MINT_RETRY_INTERVAL_MS = 30_000;

const NAVIGATION_PREFERENCE_KEYS: ReadonlySet<string> = new Set([
  'lastSelectedWorktreeProjectId',
  'lastSelectedWorktreeId',
  'lastActiveContext',
]);

function preferencesWithoutNavigation(preferences: object): string {
  return JSON.stringify(
    Object.entries(preferences).filter(
      ([key]) => !NAVIGATION_PREFERENCE_KEYS.has(key),
    ),
  );
}

function DesktopBillingReadinessSync(): null {
  useDesktopBillingReadinessSync();
  return null;
}

function BillingGatedReleaseHighlightsHost({
  ready,
}: {
  ready: boolean;
}): JSX.Element {
  const billingGateShown = useDesktopBillingGate().gate.shown;
  return (
    <>
      <ReleaseHighlightsHost ready={ready && !billingGateShown} />
      <CrashReportPromptHost ready={ready && !billingGateShown} />
    </>
  );
}

function ShellIdleWork(inputs: ShellInputs): null {
  const readiness = useShellReadiness(inputs);
  useLayoutEffect(() => {
    if (readiness !== 'ready') return undefined;
    return schedulePalettePreload(
      CommandPalette.preload,
      FileSearchPalette.preload,
    );
  }, [readiness]);
  return null;
}

function App(): JSX.Element {
  useChatEventSubscriptions();
  useDetectedPlansSubscription();
  useChatInterestDeclaration('main');
  useStaleChatCatchUp(staleChatCatchUpHost);
  useChatPrefetch();
  useRendererDiagnostics();
  usePresenceReporter();
  useStandaloneChatEventSubscriptions();
  useTerminalDrawerAttentionSubscriptions();
  useGlobalShortcuts();
  useUpdateBusyReporter();
  useBillingLaneRuntimeSync();
  useModelUnlockReturn();
  useRemoteControlSubscription();
  usePairedComputersSidebarFollower();
  useRunCommentUpdates();
  useAutoArchiveNotifications();

  const loadBranchDisplayMappings = useBranchDisplayStore(
    (s) => s.loadMappings,
  );
  const loadFileLabels = useFileLabelsStore((s) => s.loadFileLabels);
  const loadBranchGroupingPreference = useBranchGroupingPreferenceStore(
    (s) => s.loadEnabled,
  );
  const loadModelDefaults = useChatStore((s) => s.loadModelDefaults);
  const activePage = useNavigationStore((s) => s.activePage);
  const mainReplayBlockClass = replayBlockClassFor(
    NAVIGATION_PAGE_REPLAY_PRIVACY[activePage],
  );
  const settingsOpen = useNavigationStore((s) => s.settingsOpen);
  const memoryReportActive = useMemoryReportStore(
    (s) => s.flow.phase !== 'idle',
  );
  const secondarySidebarPageOpen = useSidebarPageHandoffStore(
    (state) => state.active,
  );
  const sidebarPageOpen = settingsOpen || secondarySidebarPageOpen;
  const secondaryPageCoversShell = useSidebarPageHandoffStore(
    (state) => state.coversMainShell,
  );
  const mainShellCovered = settingsOpen || secondaryPageCoversShell;
  const settingsInitialSection = useNavigationStore(
    (s) => s.settingsInitialSection,
  );
  const commandPaletteOpen = useNavigationStore((s) => s.commandPaletteOpen);
  const commandPaletteInitialQuery = useNavigationStore(
    (s) => s.commandPaletteInitialQuery,
  );
  const commandPaletteHistoryProjectId = useNavigationStore(
    (s) => s.commandPaletteHistoryProjectId,
  );
  const appAdvisorQuickPromptOpen = useNavigationStore(
    (s) => s.appAdvisorQuickPromptOpen,
  );
  const fileSearchPaletteOpen = useNavigationStore(
    (s) => s.fileSearchPaletteOpen,
  );
  const fileSearchPaletteInitialQuery = useNavigationStore(
    (s) => s.fileSearchPaletteInitialQuery,
  );
  const prPickerOpen = useNavigationStore((s) => s.prPickerOpen);
  const prPickerOptions = useNavigationStore((s) => s.prPickerOptions);
  const remoteControlDialogOpen = useNavigationStore(
    (s) => s.remoteControlDialogOpen,
  );
  const remoteControlAvailable = useRemoteControlStore(
    (s) => s.state.available,
  );
  const remoteControlHydrated = useRemoteControlStore((s) => s.hydrated);
  const cloudSignInRequired = useFeatureFlagsStore((s) =>
    s.isEnabled(CLIENT_FEATURE_FLAGS.canopyCloudSignInRequired.key),
  );
  const claudeTuiWorkersEnabled = useIsPageAvailable('workers');
  const ledgerEnabled = useIsPageAvailable('feed');
  const activePageAvailable = useIsPageAvailable(activePage);
  const visiblePage = activePageAvailable
    ? activePage
    : NAVIGATION_FALLBACK_PAGE;
  const cloudAccountAvailable = useCloudAccountAvailable();
  const guestModeEnabled =
    cloudAccountAvailable && window.api?.e2eGuestModeOff !== true;
  const [cloudConnected, setCloudConnected] = useState<boolean | null>(null);
  const [
    cloudSignInWallAwaitingCompletion,
    setCloudSignInWallAwaitingCompletion,
  ] = useState(false);
  const [guestConsentAccepted, setGuestConsentAccepted] = useState<
    boolean | null
  >(null);
  const [legalConsentAccepted, setLegalConsentAccepted] = useState<
    boolean | null
  >(null);
  const cloudSignInWallActive = cloudSignInRequired && !guestModeEnabled;
  const firstRunIdentityGateActive = guestModeEnabled || cloudSignInWallActive;
  const guestConsentSatisfiesGate =
    guestModeEnabled && guestConsentAccepted === true;
  const cloudSignInWallComplete =
    !cloudSignInWallActive || !cloudSignInWallAwaitingCompletion;
  const cloudGateSatisfied =
    !firstRunIdentityGateActive ||
    (cloudConnected === true && cloudSignInWallComplete) ||
    guestConsentSatisfiesGate;
  const startupUnlockSentRef = useRef(false);
  const splitStepOnboarding = useSplitStepOnboardingEnabled();
  const splitStepGit = splitStepOnboarding && window.platform === 'darwin';
  const termsInOnboarding = splitStepOnboarding && !cloudSignInWallActive;
  const [onboardingHoldsTerms, setOnboardingHoldsTerms] = useState(false);
  if (
    termsInOnboarding &&
    legalConsentAccepted === false &&
    !onboardingHoldsTerms
  )
    setOnboardingHoldsTerms(true);
  const gitGate = useWindowsGitRequirement({
    enabled: cloudGateSatisfied || onboardingHoldsTerms,
  });
  const appAdvisorOpen = useNavigationStore((s) => s.appAdvisorOpen);
  const appAdvisorDocked = useAppAdvisorStore(
    (s) => s.open && s.layout === 'docked',
  );
  const newBotSetupShown = useNewBotSetupActive() && !appAdvisorDocked;
  useBotWorkPanelOpenRequests();
  useBotSignInNotifications();
  useBotDecisionEntryPoints();
  const liveShareOpen = useLiveShareViewerStore((s) => s.openGrantId !== null);
  useEffect(() => installMainContentCoverLeaveOnNavigation(), []);
  const mainContentWasCoveredRef = useRef(false);
  useLayoutEffect(() => {
    setMainContentCover({
      appAdvisorDock: appAdvisorDocked,
      liveShare: liveShareOpen,
      newBotSetup: newBotSetupShown,
    });
    const covered = appAdvisorDocked || liveShareOpen || newBotSetupShown;
    if (mainContentWasCoveredRef.current && !covered) {
      useChatStore.getState().acknowledgeSelectedWorktreeAttention();
    }
    mainContentWasCoveredRef.current = covered;
  }, [appAdvisorDocked, liveShareOpen, newBotSetupShown]);
  const appAdvisorThinking = useChatSidebarStore((s) => {
    for (const [key, wc] of Object.entries(s.worktrees)) {
      if (!key.startsWith(`${APP_ADVISOR_PROJECT_ID}/`)) continue;
      if (wc.tabs.some((tab) => tab.status === 'streaming')) return true;
    }
    return false;
  });
  const botsKnownOff = useLabsExperimentKnownOff(BOTS_EXPERIMENT_ID);
  const appAdvisorHasUnread = useChatSidebarStore((s) =>
    orchestratorHasUnread(s.worktrees, !botsKnownOff),
  );
  const workersActive = useWorkersStore((s) =>
    Array.from(s.workers.values()).some((worker) =>
      isWorkerUnsettled(worker.status),
    ),
  );
  const navigate = useNavigationStore((s) => s.navigate);
  const returnToSectionRoot = useNavigationStore((s) => s.returnToSectionRoot);
  const sectionRootRequest = useNavigationStore((s) => s.sectionRootRequest);
  const sidebarHidden = useSidebarStore((s) => s.hidden);
  const sidebarPreviewing = useSidebarStore((s) => s.previewing);
  const sidebarPreviewPresented = useSidebarStore((s) => s.previewPresented);
  const sidebarPreviewSlidIn = useSidebarStore((s) => s.previewSlidIn);
  const sidebarWidth = useSidebarStore((s) => s.width);
  const toggleSidebarHidden = useSidebarStore((s) => s.toggleHidden);
  const hydrateSidebarFromPreferences = useSidebarStore(
    (s) => s.hydrateFromPreferences,
  );
  const syncSidebarFromPreferences = useSidebarStore(
    (s) => s.syncFromPreferences,
  );
  const addToast = useGitHubStore((s) => s.addToast);
  const closeSettings = useNavigationStore((s) => s.closeSettings);
  const closeCommandPalette = useNavigationStore((s) => s.closeCommandPalette);
  const closeAppAdvisorQuickPrompt = useNavigationStore(
    (s) => s.closeAppAdvisorQuickPrompt,
  );
  const closeFileSearchPalette = useNavigationStore(
    (s) => s.closeFileSearchPalette,
  );
  const closePrPicker = useNavigationStore((s) => s.closePrPicker);
  const closeRemoteControlDialog = useNavigationStore(
    (s) => s.closeRemoteControlDialog,
  );
  const termsPending = onboardingHoldsTerms && legalConsentAccepted !== true;
  const gitPending =
    splitStepGit &&
    (gitGate.state.kind === 'checking' ||
      gitGate.state.kind === 'required' ||
      gitGate.state.kind === 'installing' ||
      gitGate.state.kind === 'error');
  const shellLocked = termsPending || gitPending;
  useEffect(() => {
    if (!shellLocked) return;
    if (settingsOpen) closeSettings();
    if (commandPaletteOpen) closeCommandPalette();
    if (fileSearchPaletteOpen) closeFileSearchPalette();
    if (appAdvisorQuickPromptOpen) closeAppAdvisorQuickPrompt();
    if (prPickerOpen) closePrPicker();
    if (remoteControlDialogOpen) closeRemoteControlDialog();
  }, [
    shellLocked,
    settingsOpen,
    commandPaletteOpen,
    fileSearchPaletteOpen,
    appAdvisorQuickPromptOpen,
    prPickerOpen,
    remoteControlDialogOpen,
    closeSettings,
    closeCommandPalette,
    closeFileSearchPalette,
    closeAppAdvisorQuickPrompt,
    closePrPicker,
    closeRemoteControlDialog,
  ]);
  const previousActivePageRef = useRef(activePage);
  const watcherDeliverySchedulerRef = useRef(new WatcherDeliveryScheduler());
  const watcherDeliveryDeduplicatorRef = useRef(
    new WatcherDeliveryDeduplicator((request) =>
      window.api.appAdvisor.acknowledgeWatcherMessageDelivery(request),
    ),
  );
  const dispatchUiAction = useCallback((action: AppAdvisorAction): void => {
    void dispatchAppAction({
      requestId: `ui-${action.type}-${Date.now()}-${Math.random()
        .toString(36)
        .slice(2)}`,
      source: 'ui',
      action,
    });
  }, []);

  const inAppNotificationPlacement = useInAppNotificationPlacement();

  const [preferencesLoaded, setPreferencesLoaded] = useState(false);
  const [loadedPreferences, setLoadedPreferences] =
    useState<PreferencesLoadResult | null>(null);
  const [appReadyWatchdogElapsed, setAppReadyWatchdogElapsed] = useState(false);

  const hasHydratedProjects = useProjectsStore((s) => s.hasHydratedProjects);
  const loadAllWorktreeTabs = useChatStore((s) => s.loadAllWorktreeTabs);
  const worktreeRefsSignature = useProjectsStore((s) =>
    s.projects
      .flatMap((p) =>
        p.type === 'cowork' ? [] : p.worktrees.map((w) => `${p.id}/${w.uuid}`),
      )
      .join('|'),
  );
  const eagerlyHydratedWorktreeKeysRef = useRef<Set<string>>(new Set());
  const pipelineCompatDetailOpen = usePipelineCompatDetailStore(
    (s) => s.request !== null,
  );

  useEffect(() => useFeatureFlagsStore.getState().follow(), []);

  useEffect(() => installAboveBrowserMirror(document), []);

  useEffect(() => {
    const unsubscribe = followWorkspaceContext();
    const unsubscribeSelection = installWorkspaceContextSelectionSync();
    return (): void => {
      unsubscribe();
      unsubscribeSelection();
    };
  }, []);

  useEffect(() => {
    if (
      remoteControlHydrated &&
      !remoteControlAvailable &&
      remoteControlDialogOpen
    ) {
      closeRemoteControlDialog();
    }
  }, [
    remoteControlHydrated,
    remoteControlAvailable,
    remoteControlDialogOpen,
    closeRemoteControlDialog,
  ]);

  useEffect(() => {
    if (!activePageAvailable) {
      navigate(NAVIGATION_FALLBACK_PAGE);
    }
  }, [activePage, activePageAvailable, navigate]);

  useEffect(() => {
    const disposeActivity = initializeDelegationActivityStore();
    const disposeLiveBackgroundTasks = initializeLiveBackgroundTaskStore();
    return (): void => {
      disposeLiveBackgroundTasks();
      disposeActivity();
    };
  }, []);
  useEffect(() => {
    void loadModelDefaults().catch(() => {});
  }, [loadModelDefaults]);

  useEffect(() => {
    void loadBranchDisplayMappings();
  }, [loadBranchDisplayMappings]);

  useEffect(() => {
    void loadFileLabels();
  }, [loadFileLabels]);

  useEffect(() => {
    void loadBranchGroupingPreference();
  }, [loadBranchGroupingPreference]);

  useEffect(() => {
    void useFileTabUiStore.getState().loadPreferences();
  }, []);

  useEffect(() => {
    ensureArchivedContainersSubscription();
  }, []);

  useEffect(() => {
    prefetchTerminalShellProfiles();
  }, []);

  useEffect(() => {
    ensureBrowserEventSubscription();
    startLinkBrowserTargetReporter();
    void useBrowserStore.getState().loadBrowserPreferences();
    if (typeof window.api.onPreferencesSynced !== 'function') {
      return undefined;
    }
    let approvalPreferences: string | null = null;
    return window.api.onPreferencesSynced((preferences) => {
      applyChatWidth(preferences.chatWidth);
      applyOsNotificationOfferPreferences(preferences);
      const nextApprovalPreferences = preferencesWithoutNavigation(preferences);
      if (nextApprovalPreferences !== approvalPreferences) {
        approvalPreferences = nextApprovalPreferences;
        invalidateApprovalDefaults();
        useChatStore.setState({ approvalDefaultsCache: {} });
      }
      useBrowserStore
        .getState()
        .setLocalServersOnly(preferences.inAppBrowserLocalServersOnly === true);
      useBrowserStore
        .getState()
        .setOpenAppLinksInBuiltInBrowser(
          preferences.openAppLinksInBuiltInBrowser === true,
        );
      useBrowserStore.getState().applySearchPreferences(preferences);
      followClaudeModAdmissionPreferences(preferences);
      emitPreferencesUpdated(preferences);
      useAppAdvisorStore.getState().applyPreferences(preferences);
    });
  }, []);

  useEffect(() => {
    void useWorkersStore
      .getState()
      .initialize()
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    void useAppAdvisorStore.getState().hydrateForNavigation();
  }, []);

  useEffect(() => {
    void window.api.appAdvisor.getWindowState().then((state) => {
      useAppAdvisorStore.getState().syncWindowState(state);
    });
    return window.api.appAdvisor.onWindowStateChanged((state) => {
      useAppAdvisorStore.getState().syncWindowState(state);
    });
  }, []);

  useEffect(() => {
    setOsNotificationNavigationHandler((target) => {
      if (
        !canNavigateToWorktreeFromSidebarItems(
          useProjectsStore.getState().projects,
          target.projectId,
          target.worktreeId,
          useProjectsStore.getState().hasHydratedProjects,
        )
      ) {
        return;
      }

      useNavigationStore.getState().navigate('main');
      useChatStore
        .getState()
        .selectWorktree(target.projectId, target.worktreeId);
      if (target.chatId) {
        useChatStore.getState().switchTab(target.chatId);
      }
    });

    return (): void => {
      setOsNotificationNavigationHandler(null);
    };
  }, []);

  useEffect(() => {
    return window.api.onOsNotificationClicked(async ({ id }): Promise<void> => {
      if (!id.startsWith(INSTALLED_UPDATE_NOTIFICATION_ID_PREFIX)) return;
      const state = await window.api.update.getState();
      if (
        state.phase === 'downloaded' &&
        state.info?.installedByPackageManager === true
      ) {
        useNavigationStore.getState().openSettings('legal', {
          scrollTo: 'settings-update-ready',
        });
      }
    });
  }, []);

  useEffect(() => {
    const disposeClaudeTerminalChatSync = initializeClaudeTerminalChatSync();
    const disposeVisibleContextSync = initializeVisibleContextSync();
    const disposeCurrentUiState = initCurrentUiStateTracking();

    return (): void => {
      disposeClaudeTerminalChatSync();
      disposeVisibleContextSync();
      disposeCurrentUiState();
    };
  }, []);

  useEffect(() => {
    if (!loadedPreferences) {
      return undefined;
    }
    return initNavigationHistoryTracking();
  }, [loadedPreferences]);

  useEffect(() => {
    const deliverWatcherCommand = async (
      command: ChatWindowCommand,
    ): Promise<void> => {
      if (isRetiredPlanChatScope(command.projectId)) {
        throw new Error('Watcher destination chat is not available.');
      }
      const chatStore = useChatStore.getState();
      await chatStore.loadTabsForTarget(command.projectId, command.worktreeId);
      const key = `${command.projectId}/${command.worktreeId}`;
      await waitForWorktreeHydration(key);
      const chatState = useChatStore.getState().worktreeChats[key];
      const tab = chatState?.tabs.find((entry) => entry.id === command.chatId);
      if (!tab || tab.kind === 'file' || tab.readOnly === true) {
        throw new Error('Watcher destination chat is not available.');
      }
      if (!isClaudeTerminalBackedChatTab(tab)) {
        throw new Error(WATCHER_TERMINAL_ONLY_MESSAGE);
      }
      await useChatStore.getState().sendMessage(
        command.text,
        undefined,
        {
          projectId: command.projectId,
          worktreeId: command.worktreeId,
          chatId: command.chatId,
        },
        undefined,
        {
          ...(command.hiddenContextText
            ? {
                hiddenContext: {
                  kind: 'canopy-watcher-event',
                  text: command.hiddenContextText,
                },
              }
            : {}),
          ...(command.watcherFired
            ? { watcherFired: command.watcherFired }
            : {}),
          watcherDeliveryId: command.deliveryId,
          throwOnDispatchFailure: true,
        },
      );
    };

    return window.api.chat.onWindowCommand((command) => {
      const deduplicator = watcherDeliveryDeduplicatorRef.current;
      if (!deduplicator.begin(command)) return;
      void watcherDeliverySchedulerRef.current
        .schedule(
          `${command.projectId}/${command.worktreeId}/${command.chatId}`,
          () => deliverWatcherCommand(command),
        )
        .then(
          () => {
            deduplicator.complete(command, { ok: true });
          },
          (error: unknown) => {
            deduplicator.complete(command, {
              ok: false,
              error:
                error instanceof Error
                  ? error.message
                  : 'Watcher message delivery failed.',
            });
          },
        );
    });
  }, []);

  useEffect(() => {
    const previousActivePage = previousActivePageRef.current;
    previousActivePageRef.current = activePage;
    acknowledgeWorktreeChatPageEntry(previousActivePage, activePage);
  }, [activePage]);

  useLayoutEffect(() => {
    void window.api.loadPreferences().then((prefs) => {
      void useGlobalPluginDefaultsStore.getState().hydrate(prefs);
      void useNavigationModeStore.getState().hydrate(prefs);
      applyDisplayPreferences(prefs);
      followClaudeModAdmissionPreferences(prefs);

      navigate('home');

      hydrateSidebarFromPreferences(prefs);
      refreshOsNotificationPrefs(prefs.osNotifications);
      refreshInAppNotificationPrefs(prefs.inAppNotifications);
      applyOsNotificationOfferPreferences(prefs);
      if (prefs.__error) {
        const backupMessage = prefs.__error.backupPath
          ? ` A backup was created at ${prefs.__error.backupPath}.`
          : '';
        const restoredMessage = prefs.__error.restoredFromPath
          ? `Preferences failed to load, so the last saved preferences were restored from ${prefs.__error.restoredFromPath}.${backupMessage}`
          : `Preferences failed to load, so defaults were restored.${backupMessage}`;
        addToast(restoredMessage, 'error');
        void window.api.acknowledgePreferencesLoadError?.();
      }
      setGuestConsentAccepted(Boolean(prefs.guestConsentAcceptedAt));
      setLegalConsentAccepted(Boolean(prefs.legalConsentAcceptedAt));
      useReleaseHighlightsStore.getState().captureInitialSnapshot({
        lastSeenVersion: prefs.releaseHighlightsLastSeenVersion ?? null,
        onboardingCompleted: (prefs.onboardingCompleted?.length ?? 0) > 0,
      });
      setLoadedPreferences(prefs);
      setPreferencesLoaded(true);
      if (__CANOPY_E2E__)
        window.__CANOPY_REACT_WORK__?.markStartup('appPreferencesAppliedAtMs');
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [addToast]);

  useEffect(() => {
    const unsubscribe = subscribePreferencesUpdated((prefs) => {
      applyChatWidth(prefs.chatWidth);
      syncSidebarFromPreferences(prefs);
    });
    return unsubscribe;
  }, [syncSidebarFromPreferences]);

  useEffect(() => {
    if (preferencesLoaded && hasHydratedProjects) return undefined;
    const timer = window.setTimeout(() => {
      // eslint-disable-next-line no-console
      console.warn('[canopy] app_loading_screen_stuck');
      setAppReadyWatchdogElapsed(true);
      setPreferencesLoaded(true);
    }, 10_000);
    return (): void => {
      window.clearTimeout(timer);
    };
  }, [preferencesLoaded, hasHydratedProjects]);

  useEffect(() => {
    void useProjectsStore.getState().loadProjects();
    if (!useStandaloneChatStore.getState().chatProjectsLoaded) {
      void useStandaloneChatStore
        .getState()
        .loadChatProjects()
        .then(undefined, () => {});
    }
  }, []);

  useEffect(() => {
    const badgeSeed: Record<string, WorktreeChatBadgesSummary> = {};
    const allWorktrees = useProjectsStore.getState().projects.flatMap((p) => {
      if (p.type === 'cowork') {
        return [];
      }
      return p.worktrees.map((wt) => {
        const key = `${p.id}/${wt.uuid}`;
        if (wt.chatBadges) {
          badgeSeed[key] = wt.chatBadges;
        }
        return {
          projectId: p.id,
          worktreeId: wt.uuid,
          needsEagerHydration:
            wt.chatBadges === undefined || wt.chatBadges.needsHydration,
        };
      });
    });
    const currentKeys = new Set(
      allWorktrees.map(
        (worktree) => `${worktree.projectId}/${worktree.worktreeId}`,
      ),
    );
    for (const key of Array.from(eagerlyHydratedWorktreeKeysRef.current)) {
      if (!currentKeys.has(key)) {
        eagerlyHydratedWorktreeKeysRef.current.delete(key);
      }
    }

    useChatStore.getState().seedPersistedWorktreeBadges(badgeSeed);

    const newlySeenWorktrees = allWorktrees.filter((worktree) => {
      const key = `${worktree.projectId}/${worktree.worktreeId}`;
      if (eagerlyHydratedWorktreeKeysRef.current.has(key)) {
        return false;
      }
      eagerlyHydratedWorktreeKeysRef.current.add(key);
      return worktree.needsEagerHydration;
    });

    if (newlySeenWorktrees.length > 0) {
      void loadAllWorktreeTabs(
        newlySeenWorktrees.map(({ projectId, worktreeId }) => ({
          projectId,
          worktreeId,
        })),
        { forBadges: true },
      );
    }
  }, [worktreeRefsSignature, loadAllWorktreeTabs]);

  const appReady =
    (preferencesLoaded && hasHydratedProjects) || appReadyWatchdogElapsed;
  const gateView = resolveStartupGateView(appReady, gitGate.state);
  const onboardingRound = useOnboardingReplayStore((state) => state.round);
  const onboardingReplaying = useOnboardingReplayStore(
    (state) => state.replaying,
  );
  const onboardingActive = useOnboardingActiveStore((state) => state.active);
  const [gitGateSeen, setGitGateSeen] = useState(false);
  if (gateView === 'git-gate' && !gitGateSeen) setGitGateSeen(true);
  const startupView =
    splitStepGit &&
    (gateView === 'git-gate' ||
      (gateView === 'loading' &&
        appReady &&
        gitGateSeen &&
        gitGate.state.kind === 'checking'))
      ? 'app'
      : gateView;
  const startupUnlockReady =
    legalConsentAccepted === true &&
    cloudGateSatisfied &&
    appReady &&
    gitGate.state.kind === 'not-required';

  useEffect(() => {
    if (!firstRunIdentityGateActive) {
      setCloudSignInWallAwaitingCompletion(false);
      return;
    }
    let cancelled = false;
    const refresh = (): void => {
      void window.api
        .loadCanopyCloudAccount()
        .then((account) => {
          if (cancelled) return;
          const connected =
            isCanopyCloudConnected(account) &&
            (!cloudSignInWallActive || !isGuestAccount(account));
          setCloudConnected(connected);
          if (cloudSignInWallActive && !connected) {
            setCloudSignInWallAwaitingCompletion(true);
          }
        })
        .catch(() => {
          if (cancelled) return;
          setCloudConnected(false);
          if (cloudSignInWallActive) {
            setCloudSignInWallAwaitingCompletion(true);
          }
        });
    };
    refresh();
    window.addEventListener(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT, refresh);
    return (): void => {
      cancelled = true;
      window.removeEventListener(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT, refresh);
    };
  }, [cloudSignInWallActive, firstRunIdentityGateActive]);

  useEffect(() => {
    if (!guestModeEnabled) return;
    if (legalConsentAccepted !== true) return;
    if (cloudConnected !== false || guestConsentAccepted === true) return;
    let cancelled = false;
    const consent: CanopyGuestConsent = {
      acceptedAt: new Date().toISOString(),
      tosVersion: CONSENT_TOS_VERSION,
    };
    void window.api
      .startCanopyGuestSession(consent)
      .then(() => {
        if (cancelled) return;
        setGuestConsentAccepted(true);
        window.dispatchEvent(new Event(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT));
      })
      .catch(() => {
        if (!cancelled) setGuestConsentAccepted(true);
      });
    return (): void => {
      cancelled = true;
    };
  }, [
    guestModeEnabled,
    legalConsentAccepted,
    cloudConnected,
    guestConsentAccepted,
  ]);

  useEffect(() => {
    if (!guestModeEnabled) return;
    if (guestConsentAccepted !== true || cloudConnected !== false) return;
    let cancelled = false;
    let inFlight = false;
    const attempt = (): void => {
      if (cancelled || inFlight) return;
      inFlight = true;
      void window.api
        .startCanopyGuestSession()
        .then((account) => {
          if (cancelled) return;
          if (account.hasApiKey) {
            window.dispatchEvent(new Event(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT));
          }
        })
        .catch(() => {})
        .finally(() => {
          inFlight = false;
        });
    };
    attempt();
    window.addEventListener('online', attempt);
    window.addEventListener('focus', attempt);
    const intervalId = window.setInterval(
      attempt,
      GUEST_MINT_RETRY_INTERVAL_MS,
    );
    return (): void => {
      cancelled = true;
      window.removeEventListener('online', attempt);
      window.removeEventListener('focus', attempt);
      window.clearInterval(intervalId);
    };
  }, [guestModeEnabled, guestConsentAccepted, cloudConnected]);

  useEffect(() => {
    if (!startupUnlockReady || startupUnlockSentRef.current) return;
    startupUnlockSentRef.current = true;
    void window.api.notifyStartupUnlocked();
  }, [startupUnlockReady]);

  useEffect(() => {
    const skills = window.skills;
    if (typeof skills?.onChanged !== 'function') return undefined;
    return bridgeMainSkillsChanged((listener) => skills.onChanged(listener));
  }, []);

  useEffect(() => {
    return window.api.onDeepLinkShareOpen((event) => {
      if ('destination' in event) {
        useNavigationStore.getState().openShareUpdateNotice();
        return;
      }
      useNavigationStore.getState().openShareInstall(event, 'deep-link');
    });
  }, []);

  useEffect(() => {
    return window.api.onDeepLinkRemoteControlOpen(() => {
      useNavigationStore.getState().openRemoteControlDialog();
    });
  }, []);

  useEffect(() => {
    return window.api.onRemoteControlDialogRequest((request) => {
      if (request.open) {
        requestRemoteControlDialogOpen();
        return;
      }
      useNavigationStore.getState().closeRemoteControlDialog();
    });
  }, []);

  useEffect(() => {
    return window.api.onDeepLinkSettingsOpen(openSettingsDeepLink);
  }, []);

  useEffect(() => {
    return window.api.appAdvisor.onWorkflowDraftOpen(({ botId }) => {
      openOrchestratorWorkflowDraft(botId);
    });
  }, []);

  useEffect(() => {
    return window.api.appAdvisor.onNewBotSetupOpen(
      startNewBotDraftFromProposal,
    );
  }, []);

  useEffect(() => {
    return window.api.onDeepLinkPrivacyOptInOpen((request) => {
      useNavigationStore.getState().openPrivacyOptIn(request);
    });
  }, []);

  useEffect(() => {
    return window.api.onActivationCampaignNavigate((event) => {
      const navigation = useNavigationStore.getState();
      switch (event.destination.kind) {
        case 'canopy-portal':
          navigation.openRemoteControlDialog();
          return;
        case 'add-workspace':
          navigation.openAddWorkspaceModal();
          return;
        case 'settings':
          if (event.destination.section !== 'account') {
            navigation.openSettings(event.destination.section);
          } else if (event.destination.target === 'integrations') {
            openGitHubSettings();
          } else {
            openCloudAccountSettings();
          }
          return;
        case 'plugins-discovery':
          navigation.openPluginsNavigation({ kind: 'discovery' });
          return;
        case 'page':
          navigation.navigate(event.destination.page);
          return;
      }
    });
  }, []);

  const [startupPhase, setStartupPhase] = useState<
    'waiting' | 'leaving' | 'revealing' | 'revealed'
  >('waiting');
  const shellInteractive =
    startupPhase === 'revealing' || startupPhase === 'revealed';
  const revealShell = useCallback((): void => {
    setStartupPhase((phase) => (phase === 'waiting' ? 'leaving' : phase));
  }, []);

  useEffect((): (() => void) | undefined => {
    if (!shellInteractive || sidebarPageOpen || !sidebarHidden)
      return undefined;
    return startSidebarEdgeHoverWatch();
  }, [shellInteractive, sidebarPageOpen, sidebarHidden]);

  usePipelineCompletionToasts();
  useTerminalActivitySubscription();
  useTerminalCompletionToasts(navigate);

  useLayoutEffect(() => {
    setFixedSidePanelTabsClosable(true);
  }, []);

  if (!appReady) {
    return <AppLoadingScreen />;
  }

  if (legalConsentAccepted === null) {
    return <AppLoadingScreen />;
  }
  if (!legalConsentAccepted && !termsInOnboarding) {
    return (
      <Suspense fallback={<AppLoadingScreen />}>
        <LegalConsentGate
          preferences={loadedPreferences}
          onAccepted={(): void => setLegalConsentAccepted(true)}
        />
      </Suspense>
    );
  }

  if (firstRunIdentityGateActive) {
    if (cloudConnected === null) {
      return <AppLoadingScreen />;
    }
    if (
      cloudSignInWallActive &&
      (cloudConnected === false || cloudSignInWallAwaitingCompletion)
    ) {
      return (
        <Suspense fallback={<AppLoadingScreen />}>
          <CloudSignInGate
            onConnected={() => {
              setCloudSignInWallAwaitingCompletion(false);
              setCloudConnected(true);
            }}
          />
        </Suspense>
      );
    }
    if (cloudConnected === false) {
      if (guestModeEnabled) {
        if (!guestConsentSatisfiesGate && !onboardingHoldsTerms) {
          return <AppLoadingScreen />;
        }
      }
    }
  }

  if (startupView === 'loading') {
    return (
      <>
        <AppLoadingScreen />
        <RemoteAccessHost />
      </>
    );
  }
  if (startupView === 'git-gate' || startupView === 'service-unavailable') {
    return (
      <>
        <WindowsGitRequiredScreen
          state={gitGate.state}
          onRecheck={gitGate.recheck}
          onBrowse={gitGate.browse}
          onAutoInstall={gitGate.autoInstall}
          onContinue={gitGate.dismiss}
          onCancelInstall={gitGate.cancelInstall}
        />
        <RemoteAccessHost />
      </>
    );
  }

  const reserveTitlebarTrafficLights =
    shouldReserveSidebarTrafficLightRegion(localPlatform());

  const showCollapsedCreateTask = sidebarHidden && !sidebarPreviewing;
  const createTaskSeatStyle: CSSProperties &
    Record<'--titlebar-seat-edge' | '--titlebar-seat-left', string> = {
    '--titlebar-seat-edge': sidebarDockedEdgeCss(
      reserveTitlebarTrafficLights,
      sidebarHidden,
      sidebarWidth,
    ),
    '--titlebar-seat-left': titlebarCreateTaskLeftCss(
      reserveTitlebarTrafficLights,
    ),
  };
  const mainFrame = liveShareOpen
    ? 'card'
    : appAdvisorDocked ||
        newBotSetupShown ||
        visiblePage === 'main' ||
        visiblePage === 'chat'
      ? 'split'
      : 'card';

  const onboardingHost =
    splitStepOnboarding || onboardingReplaying ? (
      <SplitStepOnboardingHost
        key={onboardingRound}
        git={splitStepGit ? gitGate : null}
        preferences={loadedPreferences}
        acceptTerms={
          legalConsentAccepted === false
            ? async (patch: PreferencesSavePatch): Promise<void> => {
                await window.api.savePreferences(patch);
                setLegalConsentAccepted(true);
              }
            : null
        }
      />
    ) : null;
  if (termsPending)
    return (
      <>
        <div
          aria-hidden="true"
          className="app-window-material electron-drag h-screen w-[calc(100vw-var(--remote-preview-dock-width,0px))]"
          data-testid="onboarding-terms-backdrop"
        />
        {onboardingHost}
        <RemoteAccessHost />
      </>
    );

  const readySignal = startupPhase === 'waiting' && (
    <StartupReady onReady={revealShell} />
  );
  const showHome =
    !appAdvisorDocked && !newBotSetupShown && visiblePage === 'home';
  const pagePlaceholder = (
    <LoadingHandoff
      active={startupPhase === 'leaving' || startupPhase === 'revealing'}
    >
      <DelayedLoadingPlaceholder className="flex-1">
        {showHome ? <HomeLoading /> : <CenteredLoadingSpinner />}
        {readySignal}
      </DelayedLoadingPlaceholder>
    </LoadingHandoff>
  );
  const routeLoading = (
    <div
      className="absolute inset-0 flex"
      data-main-route-loading=""
      data-testid="app-main-loading"
    >
      {pagePlaceholder}
    </div>
  );

  return (
    <>
      <AppLoadingScreen
        handoff={startupPhase === 'waiting' ? 'waiting' : 'leaving'}
        onReveal={setStartupPhase}
      />
      <ShellIdleWork
        startupUnlockReady={startupUnlockReady}
        hasHydratedProjects={hasHydratedProjects}
        shellLocked={shellLocked}
        git={gitGate.state.kind}
        revealed={startupPhase === 'revealed'}
        home={visiblePage === 'home'}
        split={splitStepOnboarding}
        replaying={onboardingReplaying}
      />
      <div
        inert={!shellInteractive}
        className="app-window-material relative flex h-screen w-[calc(100vw-var(--remote-preview-dock-width,0px))] overflow-hidden fg-primary"
        data-window-layout={'inset'}
        data-sidebar-hidden={sidebarHidden ? 'true' : undefined}
      >
        <div
          aria-hidden={mainShellCovered || undefined}
          className="app-sidebar-page relative h-full shrink-0"
          data-page-active={mainShellCovered ? 'false' : 'true'}
          data-testid="app-sidebar-page"
        >
          <AppSidebar
            activePage={
              appAdvisorDocked || newBotSetupShown ? 'main' : activePage
            }
            onNavigate={(page) => {
              if (appAdvisorDocked) useAppAdvisorStore.getState().closeDialog();
              dispatchUiAction({ type: 'navigation.go_to_page', page });
            }}
            onReturnToSectionRoot={returnToSectionRoot}
            onSettingsClick={() =>
              dispatchUiAction({ type: 'navigation.open_settings' })
            }
            settingsOpen={sidebarPageOpen}
            onRemoteControlClick={() => {
              requestRemoteControlDialogOpen();
            }}
            ledgerEnabled={ledgerEnabled}
            claudeTuiWorkersEnabled={claudeTuiWorkersEnabled}
            onAppAdvisorClick={() => {
              useAppAdvisorStore
                .getState()
                .openDocked({ botId: APP_ADVISOR_BOT_ID });
            }}
            appAdvisorOpen={appAdvisorOpen}
            appAdvisorThinking={appAdvisorThinking}
            appAdvisorUnread={appAdvisorHasUnread}
            workersActive={workersActive}
          />
        </div>
        <Surface
          variant="pane"
          aria-hidden={mainShellCovered || undefined}
          className="relative flex min-w-0 flex-1 flex-col"
          data-app-main-shell=""
          data-testid="app-main-shell"
        >
          {shellDrawsTitlebarDragRegion(localPlatform()) && (
            <div
              className="electron-drag absolute inset-x-0 top-0 h-[var(--inset-card-gap)]"
              data-testid="app-main-titlebar-drag-region"
            />
          )}
          <Suspense
            fallback={
              <main
                className="relative flex min-w-0 flex-1"
                data-main-frame={mainFrame}
                data-testid="app-main-loading"
              >
                {pagePlaceholder}
              </main>
            }
          >
            <main
              className={
                mainReplayBlockClass
                  ? `${mainReplayBlockClass} relative flex-1 min-w-0 overflow-auto`
                  : 'relative flex-1 min-w-0 overflow-auto'
              }
              data-main-frame={mainFrame}
            >
              <WorktreeErrorNotice />
              <ActionFailureCards />
              <DesktopLiveShareViewer />
              <div
                className={liveShareOpen ? 'hidden' : 'contents'}
                inert={liveShareOpen}
                data-testid="app-pages-under-live-share"
                data-main-page-hidden={liveShareOpen ? 'true' : undefined}
              >
                <div
                  className={
                    !appAdvisorDocked &&
                    !newBotSetupShown &&
                    visiblePage === 'main'
                      ? 'h-full w-full'
                      : 'hidden'
                  }
                  data-main-page-hidden={
                    !appAdvisorDocked &&
                    !newBotSetupShown &&
                    visiblePage === 'main'
                      ? undefined
                      : 'true'
                  }
                >
                  <MainPage />
                </div>
                {appAdvisorDocked && <AppAdvisorDockPage />}
                <NewBotSetupHost docked={appAdvisorDocked} />
                <div
                  className={
                    appAdvisorDocked || newBotSetupShown ? 'hidden' : 'contents'
                  }
                  data-testid="app-pages"
                  data-main-page-hidden={
                    appAdvisorDocked || newBotSetupShown ? 'true' : undefined
                  }
                >
                  <Suspense fallback={routeLoading}>
                    {!showHome && readySignal}
                    <Fragment key={sectionRootRequest}>
                      {visiblePage === 'home' && (
                        <HomePage
                          fallback={pagePlaceholder}
                          interactive={shellInteractive}
                          readySignal={showHome && readySignal}
                        />
                      )}
                      {visiblePage === 'chat' && <StandaloneChatPage />}
                      {visiblePage !== null &&
                        isWorkflowsTabId(visiblePage) && (
                          <WorkflowsPage
                            tab={visiblePage}
                            fallback={routeLoading}
                          />
                        )}
                      {visiblePage === 'plugins' && (
                        <PluginsPage
                          fallback={routeLoading}
                          onOpenAccountSettings={
                            openAccountSettingsFromRemoteControl
                          }
                        />
                      )}
                      {visiblePage === 'audit' && <AuditTrailPage />}
                      {visiblePage !== null && isDevPage(visiblePage) && (
                        <DevPagesShell
                          page={visiblePage}
                          onNavigate={(page) =>
                            dispatchUiAction({
                              type: 'navigation.go_to_page',
                              page,
                            })
                          }
                        >
                          {visiblePage === 'notice-states' && (
                            <NoticeStateGalleryPage />
                          )}
                          {visiblePage === 'header-states' && (
                            <HeaderStateGalleryPage />
                          )}
                          {visiblePage === 'worktree-states' && (
                            <WorktreeStateGalleryPage />
                          )}
                          {visiblePage === 'activity-states' && (
                            <ActivityStateGalleryPage />
                          )}
                          {visiblePage === 'message-bubble-states' && (
                            <MessageBubbleStateGalleryPage />
                          )}
                          {visiblePage === 'change-review' && (
                            <ChangeReviewPage />
                          )}
                        </DevPagesShell>
                      )}
                      {visiblePage === 'statistics' && <StatisticsPage />}
                      {visiblePage === 'usage' && <UsagePage />}
                      {visiblePage === 'workers' && <WorkersPage />}
                      {visiblePage === 'feed' && (
                        <FeedPage fallback={routeLoading} />
                      )}
                      {visiblePage === 'hosted-page' && <HostedPage />}
                      {visiblePage === 'shared-artifacts' && (
                        <SharedArtifactsPage />
                      )}
                      {visiblePage === 'bots' && <BotsPage />}
                      {visiblePage === 'decisions' && <DecisionsPage />}
                    </Fragment>
                  </Suspense>
                </div>
              </div>
            </main>
          </Suspense>
          <div
            id={APP_BOTTOM_STATUS_HOST_ID}
            hidden={onboardingActive}
            className="electron-no-drag pointer-events-none absolute right-3 bottom-3 z-30 flex items-center justify-end gap-3 [&>*]:pointer-events-auto"
            data-testid="app-bottom-status"
          />
        </Surface>
        <Suspense fallback={null}>
          <SettingsOverlay
            open={settingsOpen && !shellLocked}
            onClose={closeSettings}
            initialSection={settingsInitialSection}
          />
        </Suspense>
        {memoryReportActive && (
          <Suspense fallback={null}>
            <MemoryReportOverlay />
          </Suspense>
        )}
        {commandPaletteOpen && !shellLocked && (
          <CommandPalette
            initialQuery={commandPaletteInitialQuery}
            historyProjectId={commandPaletteHistoryProjectId}
            onClose={closeCommandPalette}
          />
        )}
        {appAdvisorQuickPromptOpen && !shellLocked && (
          <Suspense fallback={null}>
            <AppAdvisorQuickPromptModal onClose={closeAppAdvisorQuickPrompt} />
          </Suspense>
        )}
        <SurfaceFindHost />
        <AppAdvisorPanelShadow />
        <AppAdvisorMinimizedBubble running={appAdvisorThinking} />
        {fileSearchPaletteOpen && !shellLocked && (
          <FileSearchPalette
            initialQuery={fileSearchPaletteInitialQuery}
            onClose={closeFileSearchPalette}
          />
        )}
        {prPickerOpen && !shellLocked && (
          <Suspense fallback={null}>
            <PrPicker options={prPickerOptions} onClose={closePrPicker} />
          </Suspense>
        )}
        {remoteControlDialogOpen && remoteControlAvailable && !shellLocked && (
          <Suspense fallback={null}>
            <RemoteControlModal
              onClose={closeRemoteControlDialog}
              onOpenAccountSettings={openAccountSettingsFromRemoteControl}
              onRequestSignIn={() => {
                useCloudConnectGateStore.getState().requestConnect(
                  {
                    title: REMOTE_CONTROL_LABEL,
                    subtitle: `Log in to ${brandText.appName} Cloud to enable ${REMOTE_CONTROL_LABEL}.`,
                    toastMessage: `You're signed in. You can now turn on ${REMOTE_CONTROL_LABEL}.`,
                  },
                  () => {
                    useNavigationStore.getState().openRemoteControlDialog();
                  },
                );
              }}
            />
          </Suspense>
        )}
        {pipelineCompatDetailOpen && (
          <Suspense fallback={null}>
            <PipelineExecutionCompatHost />
          </Suspense>
        )}
        <ImportPlanModalHost />
        <ChatShareHost />
        <CloudReachBackApprovalHost />
        <SkillSuggestionsModal />
        <WatcherModalHost />
        <AddWorkspaceModalHost />
        <AutomationInstallContinuationHost />
        <UsageLimitResumeModal />
        <ResumeQueueModal />
        <DesktopProviderSignInHost />
        <CloneProgressModal />
        <ShareSessionStatusModal />
        <RunCommentsModalHost />
        <ImportSessionModalHost />
        <ImportProjectsModalHost />
        <ImportProjectsInvite />
        <RepoRulesModalHost />
        <ScriptActionsDesktopHost />
        <Suspense fallback={null}>
          <SplitPreflightModalHost />
        </Suspense>
        <Suspense fallback={null}>
          <FileTabCloseGuard />
          <ArchiveScheduleWarningHost />
        </Suspense>
        <AppAdvisorMainRuntimeBridge />
        <PipelineEditorRuntimeBridge />
        <CloudConnectGate />
        <ShareInstallModalHost />
        <DataSharingOptInSheetHost />
        <OrgSharingRequirementNoticeHost />
        <PublicShareDispatchHost />
        <BranchFromConfirmationModalHost />
        <BaseBranchChangeConfirmationModalHost />
        <CommitMessageReviewModalHost />
        <GitHubConnectOfferHost />
        <DesktopBillingReadinessSync />
        <BillingGatedReleaseHighlightsHost ready={startupUnlockReady} />
        <RemoteAccessHost />
        <div
          className={`electron-no-drag ${getInAppNotificationContainerClasses(
            inAppNotificationPlacement,
            {
              clearHeader: true,
            },
          )}`}
          data-testid="in-app-notification-corner"
          data-canopy-browser-native-overlay="false"
        >
          <RemoteControlConnectToasts />
          <RemoteControlSessionsDialog />
          <Suspense fallback={null}>
            <DesktopStandingConditions />
          </Suspense>
          <Suspense fallback={null}>
            <DesktopReadAloudNotices />
          </Suspense>
          <OsNotificationOfferProducer />
          <RepeatTaskOfferProducer />
          <div
            hidden={onboardingActive}
            className="flex flex-col gap-2 empty:hidden"
            data-canopy-browser-native-overlay="true"
          >
            <SuggestionCorner />
          </div>
          <OverlayLayerSlot
            slot="notifications"
            placement={inAppNotificationPlacement}
          >
            <div className="flex flex-col gap-2">
              <div
                hidden={onboardingActive}
                className="flex flex-col gap-2 empty:hidden"
              >
                <GuestUpgradeNudge />
                <DeviceAiGatewayConflictNotice />
              </div>
              <ToastContainer
                placement={inAppNotificationPlacement}
                urgentOnly={onboardingActive}
                notices={<WorkspaceRecoveryNotice />}
              />
            </div>
          </OverlayLayerSlot>
          <ScriptFailureOutputModal />
          <DesktopBotModeReviewHost />
        </div>
        {!sidebarPageOpen && (
          <div
            className={`sidebar-instant-interactions electron-no-drag pointer-events-none absolute left-0 top-0 flex h-10 items-center gap-1 overflow-visible ${
              sidebarPreviewPresented ? 'z-sticky' : 'z-30'
            } ${
              !sidebarHidden && sidebarPreviewSlidIn
                ? ''
                : 'sidebar-layout-transition transition-[width,background-color] duration-200 ease-in-out'
            } ${
              sidebarHidden ? 'bg-transparent' : 'app-sidebar-titlebar-surface'
            }`}
            style={{
              width: titlebarCornerWidthCss(
                reserveTitlebarTrafficLights,
                sidebarHidden,
              ),
              paddingLeft: titlebarToggleLeadingCss(
                reserveTitlebarTrafficLights,
              ),
              paddingTop: titlebarRowPaddingTopCss(
                reserveTitlebarTrafficLights,
              ),
              paddingBottom: titlebarRowPaddingBottomCss(
                reserveTitlebarTrafficLights,
              ),
            }}
            onPointerOut={(event): void => {
              const next = event.relatedTarget;
              if (
                next instanceof Element &&
                next.closest(
                  '[data-testid="app-sidebar"], [data-testid="app-titlebar-corner"]',
                ) !== null
              ) {
                return;
              }
              requestSidebarPreviewClose({
                unknownDestination: next === null,
                pointer: { x: event.clientX, y: event.clientY },
              });
            }}
            data-testid="app-titlebar-corner"
          >
            <span
              className="pointer-events-auto inline-flex shrink-0"
              onPointerEnter={(event): void => {
                if (event.pointerType === 'touch') return;
                requestSidebarPreviewOpen({ immediate: true });
              }}
              onFocus={(event): void => {
                if (
                  event.target instanceof Element &&
                  event.target.matches(':focus-visible')
                ) {
                  requestSidebarPreviewOpenFromFocus();
                }
              }}
              onBlur={(event): void => {
                if (event.currentTarget.matches(':hover')) return;
                const next = event.relatedTarget;
                if (
                  next instanceof Element &&
                  next.closest('[data-testid="app-sidebar"]') !== null
                ) {
                  return;
                }
                requestSidebarPreviewClose();
              }}
            >
              <SidebarToggleButton
                hidden={sidebarHidden}
                onToggle={toggleSidebarHidden}
              />
            </span>
            <NavigationHistoryButtons />
            <span
              data-testid="titlebar-create-task-fade"
              className={`titlebar-create-task-seat inline-flex shrink-0 ${
                !sidebarHidden && sidebarPreviewSlidIn
                  ? 'titlebar-create-task-seat-instant'
                  : ''
              } ${sidebarPreviewing ? 'opacity-0' : 'opacity-100'} ${
                showCollapsedCreateTask
                  ? 'pointer-events-auto'
                  : 'pointer-events-none'
              }`}
              style={createTaskSeatStyle}
            >
              <TitlebarIconButton
                onClick={() =>
                  dispatchUiAction({
                    type: 'navigation.go_to_page',
                    page: 'home',
                  })
                }
                icon={EditBigIcon}
                aria-label="New task"
                tooltipLabel="New task"
                aria-hidden={!showCollapsedCreateTask}
                tabIndex={showCollapsedCreateTask ? 0 : -1}
                data-testid="titlebar-create-task"
              />
            </span>
          </div>
        )}
      </div>
      {onboardingHost}
    </>
  );
}

export default App;
