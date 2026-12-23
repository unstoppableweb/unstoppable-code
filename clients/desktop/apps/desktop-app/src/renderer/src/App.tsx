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
import { WorktreeErrorNotice } from './components/worktree/WorktreeErrorNotice';
import { isDevPage } from './components/pages/dev-pages';
import { PipelineEditorRuntimeBridge } from './components/pipeline/PipelineEditorRuntimeBridge';
import { ReleaseHighlightsHost } from './components/release-highlights/ReleaseHighlightsHost';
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
import {
  orchestratorHasUnread,
  trackBotScopes,
} from './lib/bots/bot-chats-tracked';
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

const WorkflowsPage = lazy(() =>
  import('./components/pages/WorkflowsPage').then((m) => ({
    default: m.WorkflowsPage,
  })),
);

const PluginsPage = lazy(() =>
  import('./components/pages/PluginsPage').then((m) => ({
    default: m.PluginsPage,
  })),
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
const FeedPage = lazy(() =>
  import('./components/pages/FeedPage').then((m) => ({
    default: m.FeedPage,
  })),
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

// Bounded backoff for re-attempting a deferred (offline) guest mint while the
// app stays open. `online`/window `focus` cover the common "connectivity came
// back" cases immediately; the interval is a backstop for network recoveries
// that fire neither event (e.g. a server that was down comes back up).
const GUEST_MINT_RETRY_INTERVAL_MS = 30_000;

// Preference keys every navigation writes. Approval defaults never read them,
// so a broadcast that changes only these keeps the cached defaults: dropping
// them re-rendered the open composer three times after each switch.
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

/**
 * Publishes billing readiness from a leaf, so its account, Ollama, provider
 * and lane fact subscriptions re-render only this, not the whole `App`.
 */
function DesktopBillingReadinessSync(): null {
  useDesktopBillingReadinessSync();
  return null;
}

/**
 * Release highlights wait while the billing setup gate is up: the provider
 * list is the one thing a user with no way to run a model should see. Reads
 * the gate here, not in `App`, so a gate change re-renders only this host.
 */
function BillingGatedReleaseHighlightsHost({
  ready,
}: {
  ready: boolean;
}): JSX.Element {
  const billingGateShown = useDesktopBillingGate().gate.shown;
  return <ReleaseHighlightsHost ready={ready && !billingGateShown} />;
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
  // Declares the chats this window shows (and showed recently) to main.
  useChatInterestDeclaration('main');
  useStaleChatCatchUp(staleChatCatchUpHost);
  useChatPrefetch();
  // Local-only frame and delivery diagnostics for this renderer.
  useRendererDiagnostics();
  // Single app-wide mount: reports coarse human presence for the selected
  // worktree so the cloud stops pushing "your run finished" at someone who is
  // sitting there watching it finish (CAN-3195).
  usePresenceReporter();
  useStandaloneChatEventSubscriptions();
  useTerminalDrawerAttentionSubscriptions();
  useGlobalShortcuts();
  useUpdateBusyReporter();
  // Single app-wide mount: pushes live billing-lane availability into
  // `billingLaneRuntime` so the synchronous default resolver can see it, and
  // re-stamps pristine chat tabs once a provisional answer settles.
  useBillingLaneRuntimeSync();
  // Single app-wide mount: follows a browser checkout back into the app and
  // owns the one poll loop that confirms it (CAN-4028).
  useModelUnlockReturn();
  // Device-to-device remote access: pairing state, the machine picker, and
  // the being-controlled notice all read this one store.
  useRemoteControlSubscription();
  // Holds paired computers for the sidebar while the one-window switch is on (CAN-7766).
  usePairedComputersSidebarFollower();
  // Fold main's shared-run comment poll into the tab's SharedRunMetadata and
  // fire the OS notification (CAN-397). The poll, not SSE, is the delivery
  // mechanism in production until CAN-486.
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
  // A secondary page that covers the window (project settings) hides the
  // shell under it as Settings does.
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
  // The Remote Control dialog follows device Remote Control availability.
  // Unknown until main's first snapshot.
  const remoteControlAvailable = useRemoteControlStore(
    (s) => s.state.available,
  );
  const remoteControlHydrated = useRemoteControlStore((s) => s.hydrated);
  const cloudSignInRequired = useFeatureFlagsStore((s) =>
    s.isEnabled(CLIENT_FEATURE_FLAGS.canopyCloudSignInRequired.key),
  );
  // Sidebar and customization choices follow the page availability policy.
  const claudeTuiWorkersEnabled = useIsPageAvailable('workers');
  const ledgerEnabled = useIsPageAvailable('feed');
  // The page host renders `visiblePage`, never `activePage`: content for a
  // page that was just switched off is gone in the same render, before the
  // effect below moves to the fallback page.
  const activePageAvailable = useIsPageAvailable(activePage);
  const visiblePage = activePageAvailable
    ? activePage
    : NAVIGATION_FALLBACK_PAGE;
  // Guest mode mints a hosted guest account, so it follows the
  // `cloudAccount` capability: off in a local-only build. E2E suites may
  // also keep it off (`e2eGuestModeOff`, always false in production).
  const cloudAccountAvailable = useCloudAccountAvailable();
  const guestModeEnabled =
    cloudAccountAvailable && window.api?.e2eGuestModeOff !== true;
  // null = account state not yet loaded; keep showing the loading screen until
  // we know whether the gate should block the shell.
  const [cloudConnected, setCloudConnected] = useState<boolean | null>(null);
  // Once the required sign-in wall has been shown, an account-change event is
  // not enough to dismiss it: auth broadcasts before the one-time privacy
  // disclosure is handled. Only CloudSignInGate's explicit completion callback
  // releases the wall, keeping the disclosure mounted throughout the hand-off.
  const [
    cloudSignInWallAwaitingCompletion,
    setCloudSignInWallAwaitingCompletion,
  ] = useState(false);
  // null = preferences not yet loaded; tracks whether the user has already
  // recorded first-run guest consent (CAN-934). Once accepted, the shell opens
  // even while the guest session is still minting (offline first launch).
  const [guestConsentAccepted, setGuestConsentAccepted] = useState<
    boolean | null
  >(null);
  // null = preferences not yet loaded. Tracks the blocking first-run legal
  // acceptance (ToS/Privacy, CAN-934). Unlike the guest/cloud gate this is
  // required on every first run regardless of feature flags, so the shell (and
  // startup unlock / onboarding auto-launch) stays gated until it is `true`.
  const [legalConsentAccepted, setLegalConsentAccepted] = useState<
    boolean | null
  >(null);
  // First-run identity establishment:
  //   - guest mode on (wherever a cloud account is available) → silently mint
  //     an anonymous guest (the anon-usage path), independent of
  //     `cloud-sign-in-required`, so anon users get a synced identity without
  //     ever being forced to sign in.
  //   - guest mode off + sign-in required → the blocking sign-in wall. No
  //     production build reaches this; only the E2E guest-mode seam does.
  const cloudSignInWallActive = cloudSignInRequired && !guestModeEnabled;
  const firstRunIdentityGateActive = guestModeEnabled || cloudSignInWallActive;
  // When guest mode is on, recorded consent satisfies the gate even before the
  // guest session finishes minting, so downstream startup gates can proceed.
  const guestConsentSatisfiesGate =
    guestModeEnabled && guestConsentAccepted === true;
  const cloudSignInWallComplete =
    !cloudSignInWallActive || !cloudSignInWallAwaitingCompletion;
  const cloudGateSatisfied =
    !firstRunIdentityGateActive ||
    (cloudConnected === true && cloudSignInWallComplete) ||
    guestConsentSatisfiesGate;
  const startupUnlockSentRef = useRef(false);
  // Desktop Git startup gate. Unsupported builds resolve to `not-required`
  // synchronously and perform no IPC. When cloud sign-in is
  // required, keep the probe dormant until the account check is satisfied.
  const splitStepOnboarding = useSplitStepOnboardingEnabled();
  // The computer the app drives decides the Git step: in a window showing
  // another computer, a Linux or Windows host keeps its own Git screen.
  const splitStepGit = splitStepOnboarding && window.platform === 'darwin';
  // Split-step onboarding records the terms on its first step, on every
  // platform, in place of the consent screen. Git comes first everywhere:
  // as the flow's own Git step on macOS, and as the host's full-screen Git
  // screen on Windows and Linux, each only when Git is missing. Under the
  // sign-in wall the terms keep their screen before the wall, as without
  // the flag.
  const termsInOnboarding = splitStepOnboarding && !cloudSignInWallActive;
  // Once onboarding has been given the terms it keeps the shell for this run,
  // so recording them (and the guest mint that follows) never swaps the
  // shell, and the dialog in it, for the loading screen.
  const [onboardingHoldsTerms, setOnboardingHoldsTerms] = useState(false);
  if (
    termsInOnboarding &&
    legalConsentAccepted === false &&
    !onboardingHoldsTerms
  )
    setOnboardingHoldsTerms(true);
  // The Git check waits for the account, except while onboarding holds the
  // terms: then it runs from the start, as it does without guest mode, so it
  // never puts the loading screen over the dialog once the guest is minted.
  const gitGate = useWindowsGitRequirement({
    enabled: cloudGateSatisfied || onboardingHoldsTerms,
  });
  const appAdvisorOpen = useNavigationStore((s) => s.appAdvisorOpen);
  // The Orchestrator as a page in this window's content area (docked): its
  // own page draws the panel grid in the slot `AppAdvisorDockPage` reports.
  const appAdvisorDocked = useAppAdvisorStore(
    (s) => s.open && s.layout === 'docked',
  );
  // The New Bot setup stands in for every page, as the Orchestrator page
  // does (CAN-10611). Starting it closes a docked page; until main has, the
  // docked page wins.
  const newBotSetupShown = useNewBotSetupActive() && !appAdvisorDocked;
  // A Bot chat's Open shows its Work panel beside the Bot page here.
  useBotWorkPanelOpenRequests();
  // An open live share replaces the page in this window's content area, over
  // the Orchestrator page too (CAN-10474).
  const liveShareOpen = useLiveShareViewerStore((s) => s.openGrantId !== null);
  // Any navigation leaves the Orchestrator page and a live share: a page
  // request (even for the page already open), or another worktree or chat
  // chosen anywhere (palette, notification, agent action). The sidebar
  // closes them itself.
  useEffect(() => installMainContentCoverLeaveOnNavigation(), []);
  // While either shows, the page under it is hidden, so its chat is not in
  // view (unread, attention, OS notifications). Leaving it shows that chat
  // again, which counts as seeing it, as returning to the page does.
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
  // Entry-keyed read-only mirrors — populated by `hydrateForNavigation()`
  // (which lists App Advisor Work Entries and loads each entry's tab
  // metadata) and updated via the shared `useChatEventSubscriptions` stream.
  // The single-writer policy keeps the App Advisor renderer as the canonical
  // persistence owner for every `app-advisor/<entryId>` slice; these
  // main-window mirrors exist purely so the Sidebar can derive
  // thinking/unread status while the App Advisor window is hidden.
  const appAdvisorThinking = useChatSidebarStore((s) => {
    for (const [key, wc] of Object.entries(s.worktrees)) {
      // Default Bot only: the floating bubble reports Orchestrator activity.
      if (!key.startsWith(`${APP_ADVISOR_PROJECT_ID}/`)) continue;
      if (wc.tabs.some((tab) => tab.status === 'streaming')) return true;
    }
    return false;
  });
  // Default Bot only: the floating bubble reports Orchestrator activity. Its
  // Primary, which the sidebar reads for a waiting question (CAN-9517), is
  // left out while the page can't show it (Bots off, BOTS-20).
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
  // While onboarding holds the terms the shell is behind its dialog, and
  // nothing in it may be reached from the keyboard either: Settings, the
  // palettes, the quick prompt, the pull request picker and Remote Control
  // stay shut until the terms are accepted, so nothing is saved before them.
  const termsPending = onboardingHoldsTerms && legalConsentAccepted !== true;
  // The same holds while onboarding's Git step stands in for the Git screen
  // (macOS): the shell is behind it, but nothing that needs Git opens yet.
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
  // Stable signature of every `${projectId}/${worktreeId}` so the eager
  // chat-tab hydration effect re-runs only when the worktree set changes.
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

  // Follow the feature-flag store on mount: the IPC snapshot and its
  // broadcasts, core's flags through core.featureFlag (CAN-4181 F5) and the
  // `online` LaunchDarkly retry, so renderer reads always reflect the latest
  // main-process verdict. Errors are swallowed by the store and logged; this
  // effect must never block render. The stop in the cleanup keeps one
  // follower across React strict-mode remounts.
  useEffect(() => useFeatureFlagsStore.getState().follow(), []);

  // Tooltips, hover cards and resize handles marked to draw above in-app
  // browser pages are copied into a native layer over the live page.
  useEffect(() => installAboveBrowserMirror(document), []);

  // Same shape for the Personal/organization context (CAN-2952): hydrate once,
  // then mirror every main-process broadcast so all windows agree.
  useEffect(() => {
    const unsubscribe = followWorkspaceContext();
    // Selection follows the context (CAN-2954): clear on the way into a
    // context, restore that context's last selection on the way back.
    const unsubscribeSelection = installWorkspaceContextSelectionSync();
    return (): void => {
      unsubscribe();
      unsubscribeSelection();
    };
  }, []);

  // If Remote Control becomes unavailable while its dialog is open, close the
  // dialog. The conditional render below ALSO gates on availability so the
  // dialog never paints between snapshot broadcasts and this effect.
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

  // Per-chat managed delegation activity keeps a chat with live delegates
  // open and shown as working. The live provider background-task mirror keeps the
  // background-process cards current. App-lifetime, like the other
  // main-pushed mirrors.
  useEffect(() => {
    const disposeActivity = initializeDelegationActivityStore();
    const disposeLiveBackgroundTasks = initializeLiveBackgroundTaskStore();
    return (): void => {
      disposeLiveBackgroundTasks();
      disposeActivity();
    };
  }, []);
  useEffect(() => {
    void loadModelDefaults().catch(() => {
      // Defaults degrade gracefully to null
    });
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
    // Hydrate the file-tab UI store's autoSave preference before any file tab
    // opens. The store's `loadPreferences` is idempotent; the desktop session
    // runtime keeps the controller's autosave policy in sync with it.
    void useFileTabUiStore.getState().loadPreferences();
  }, []);

  useEffect(() => {
    // Single app-lifetime subscription so background archive expiry pushed by
    // the main process refreshes archived-container UI without interaction.
    ensureArchivedContainersSubscription();
  }, []);

  useEffect(() => {
    // Warm the terminal shell profiles before the first add-panel menu opens,
    // so its rows are complete on first paint instead of "Terminal (bash)"
    // popping in and shifting the list under the cursor.
    prefetchTerminalShellProfiles();
  }, []);

  useEffect(() => {
    ensureBrowserEventSubscription();
    startLinkBrowserTargetReporter();
    void useBrowserStore.getState().loadBrowserPreferences();
    if (typeof window.api.onPreferencesSynced !== 'function') {
      return undefined;
    }
    // Initial display hydration happens in the layout effect below. This
    // subscription separately keeps the renderer current when the main process
    // pushes a preference change after startup.
    let approvalPreferences: string | null = null;
    return window.api.onPreferencesSynced((preferences) => {
      applyChatWidth(preferences.chatWidth);
      // An answer or notifications turned on elsewhere clears a pending offer.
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
      // A save made in main, such as an App Advisor settings action
      // (CAN-6004), reaches this window only through this broadcast, so
      // announce it the way this window's own Settings save does.
      emitPreferencesUpdated(preferences);
      useAppAdvisorStore.getState().applyPreferences(preferences);
    });
  }, []);

  // Hydrate the Claude Workers store and subscribe to worker lifecycle events
  // at startup so worker cards stay current even before the Workers page is
  // first opened. `initialize` is idempotent (wires subscriptions once) and
  // self-heals: if it fails (e.g. the backend bridge isn't ready yet) the
  // store resets so the Workers page can retry on mount.
  useEffect(() => {
    void useWorkersStore
      .getState()
      .initialize()
      .catch(() => undefined);
  }, []);

  // Hydrate App Advisor entry tab metadata into the main renderer's
  // chat-store mirrors so Sidebar nav status (thinking/unread) renders
  // correctly even before the App Advisor window has been opened. Idempotent.
  useEffect(() => {
    void useAppAdvisorStore.getState().hydrateForNavigation();
  }, []);

  // Subscribe to the authoritative App Advisor window-state broadcast. The
  // initial fetch primes `useNavigationStore.appAdvisorOpen` before the
  // first nav-render; the live subscription keeps it in lockstep with
  // BrowserWindow `isVisible()` and focus state. Focus drives unread.
  useEffect(() => {
    void window.api.appAdvisor.getWindowState().then((state) => {
      useAppAdvisorStore.getState().syncWindowState(state);
      trackBotScopes(state.workingBotScopes ?? []);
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

  // Preferences choose the real startup page asynchronously. Starting history
  // before that restore would seed the store's invisible `home` default
  // and make Back available on every launch. WorktreeManager re-seeds once its
  // later worktree restore has also settled.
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
      // The retired plan-explore takeover's dedicated chat scope must never
      // start an invisible turn: refuse before any scope is loaded, exactly
      // like a missing/read-only destination tab.
      if (isRetiredPlanChatScope(command.projectId)) {
        throw new Error('Watcher destination chat is not available.');
      }
      const chatStore = useChatStore.getState();
      await chatStore.loadTabsForTarget(command.projectId, command.worktreeId);
      const key = `${command.projectId}/${command.worktreeId}`;
      // Startup may already own this scope's load, in which case the loader
      // returns early. Wait for that owner before resolving the destination.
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

    // Main delivers watcher messages directly for every chat except
    // Claude terminal-backed chats, whose terminal lives in this renderer.
    // This is the terminal presenter only; each delivery stays ordered per
    // chat and bounded by the scheduler's global limit and timeout.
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
      // Reuse the startup snapshot so plugin-default hydration cannot win the
      // preferences IPC race or issue a redundant startup read.
      void useGlobalPluginDefaultsStore.getState().hydrate(prefs);
      void useNavigationModeStore.getState().hydrate(prefs);
      applyDisplayPreferences(prefs);
      followClaudeModAdmissionPreferences(prefs);

      // Startup always lands on the Home composer. The MRU context
      // (`lastActiveContext` / legacy `lastSelectedWorktree*`) no longer
      // auto-navigates anywhere — once project hydration completes,
      // WorktreeManager's initialize pass turns it into a dismissible
      // "Resume" offer on the Home surface (see startupResumeStore).
      navigate('home');

      hydrateSidebarFromPreferences(prefs);
      // Populate the OS-notifications preference cache so the first toast
      // after app launch can respect the user's settings without a
      // round-trip on the hot path.
      refreshOsNotificationPrefs(prefs.osNotifications);
      refreshInAppNotificationPrefs(prefs.inAppNotifications);
      // Completions cannot arm the notification offer until this resolves.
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
      // Snapshot release-highlights eligibility from this first read, before
      // the legal gate or onboarding can change it. Profiles predating the
      // onboarding marker intentionally count as fresh once.
      useReleaseHighlightsStore.getState().captureInitialSnapshot({
        lastSeenVersion: prefs.releaseHighlightsLastSeenVersion ?? null,
        onboardingCompleted: (prefs.onboardingCompleted?.length ?? 0) > 0,
      });
      setLoadedPreferences(prefs);
      setPreferencesLoaded(true);
      if (__CANOPY_E2E__)
        window.__CANOPY_REACT_WORK__?.markStartup('appPreferencesAppliedAtMs');
    });
    // `navigate` is a stable zustand action reference; the startup
    // preference must only apply once at mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [addToast]);

  // Keep the unified sidebar's width/hidden/section-collapsed state in sync
  // with live preference updates broadcast from Settings (mirrors the old
  // Sidebar.tsx subscription).
  useEffect(() => {
    const unsubscribe = subscribePreferencesUpdated((prefs) => {
      applyChatWidth(prefs.chatWidth);
      // Use the sync variant so live Settings changes update the mounted
      // sidebar without re-running startup hydration.
      syncSidebarFromPreferences(prefs);
    });
    return unsubscribe;
  }, [syncSidebarFromPreferences]);

  // Watchdog: if preferences or project hydration never finish (e.g. IPC
  // failure), unblock the loading screen after 10s so the app stays usable.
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

  // Kick off the initial workspace hydration as soon as the app mounts so
  // `appReady` (which gates the shell render) can flip even before
  // WorktreeManager — the usual loader — has had a chance to mount. This
  // matters especially for fresh-user installs where onboarding might
  // suppress the main page from being the active tab.
  useEffect(() => {
    void useProjectsStore.getState().loadProjects();
    // The sidebar shows Projects and Chats together (it waits for the Chats
    // workspace so the list does not jump), so the chat workspaces load
    // beside the projects instead of after the sidebar's own code arrives.
    if (!useStandaloneChatStore.getState().chatProjectsLoaded) {
      void useStandaloneChatStore
        .getState()
        .loadChatProjects()
        .then(undefined, () => {
          // The sidebar's own load retries; the wait for Chats is capped.
        });
    }
  }, []);

  // Startup badge hydration without full transcripts: seed sidebar badges
  // (unread, review plan) from each worktree's persisted `chatBadges` summary
  // in worktrees.json, and eagerly hydrate ONLY the worktrees whose persisted
  // state needs a live runtime (scheduled sends, pending plan approvals,
  // pending ask-user questions) or that predate the badge summary (no
  // `chatBadges` yet — legacy behavior until main backfills them). Everything
  // else hydrates lazily on selection or when live chat events arrive.
  // Driven off the worktree-refs signature so it only re-runs when the set of
  // worktrees changes; `getState()` reads the latest snapshot when the effect
  // fires. A dedup ref keeps each worktree from being re-processed.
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
      );
    }
  }, [worktreeRefsSignature, loadAllWorktreeTabs]);

  const appReady =
    (preferencesLoaded && hasHydratedProjects) || appReadyWatchdogElapsed;
  const gateView = resolveStartupGateView(appReady, gitGate.state);
  // The split-step onboarding owns the macOS Git gate: a dialog over the app
  // instead of the full-screen gate, and a Check again in progress keeps the
  // dialog rather than falling back to the loading screen.
  // Each development replay mounts the flow anew, so it starts from its
  // first step with nothing kept from the last time through.
  const onboardingRound = useOnboardingReplayStore((state) => state.round);
  // A development replay shows the flow even with its flag off
  // (`onboardingReplay`); replays exist only in development and E2E builds.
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

  // A new install lands on the first-run import page (HomePage), then Home,
  // where `HomeOnboardingSuggestions` carries the remaining setup steps.

  // Track Canopy Cloud connection state for the blocking sign-in gate. We load
  // the account on mount and re-load whenever the account section broadcasts a
  // connect/disconnect, so the gate dismisses live without a restart. The gate
  // is the only consumer of `cloudConnected`, so when the flag is off we skip
  // the startup IPC call and the lifetime event listener entirely.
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

  // Silent guest identity (CAN-936): when guest mode is on and the user is
  // signed out after accepting the first-run legal terms, mint an anonymous
  // guest in the background — no interstitial screen. The already-accepted legal
  // consent is the basis. On success the account-changed broadcast flips
  // `cloudConnected` true and the shell opens; if the mint is deferred (offline)
  // consent is still recorded so the shell opens and the retry effect below
  // mints when connectivity returns.
  useEffect(() => {
    if (!guestModeEnabled) return;
    if (legalConsentAccepted !== true) return;
    // Only when signed out and not yet minted/attempted this run. `null` =
    // account state still loading; `true` = already connected (real or guest).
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
        // Offline / transient: consent is recorded, so open the shell; the
        // retry effect below mints when connectivity returns.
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

  // Retry a deferred (offline) guest mint using previously-recorded consent.
  // Fires when consent is accepted but no account is connected yet — e.g. the
  // first-run mint was deferred offline, or the user signed out from a real
  // account while connectivity was down (disconnect clears the real credential
  // and its guest-fallback mint failed, stranding the sidebar at "Not signed
  // in"). Besides the immediate attempt, re-attempt when connectivity is likely
  // restored (`online`/window `focus`) and on a bounded interval, so the
  // stranded state self-heals in-session without a restart. `startCanopyGuest-
  // Session` is idempotent (no-op once a credential exists), and a successful
  // mint broadcasts the account-changed event, which flips `cloudConnected`
  // true and tears these listeners down.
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
        .catch(() => {
          // Still offline; a later trigger retries.
        })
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

  // Notify startup consumers only after cloud auth, hydration, and Git
  // checks have cleared. Auto-onboarding uses the same readiness boundary.
  useEffect(() => {
    if (!startupUnlockReady || startupUnlockSentRef.current) return;
    startupUnlockSentRef.current = true;
    void window.api.notifyStartupUnlocked();
  }, [startupUnlockReady]);

  // OS share deep links (CAN-2361): the main process delivers validated
  // payloads only after startup unlock, so this mount-time subscription is
  // always attached before the first delivery. Parked in the navigation
  // store until the shared-entity landing surface consumes it.
  // Agent skill actions run in Electron main; re-announce them so open
  // skill inventories (the Plugins page among them) refresh.
  useEffect(() => {
    const skills = window.skills;
    if (typeof skills?.onChanged !== 'function') return undefined;
    return bridgeMainSkillsChanged((listener) => skills.onChanged(listener));
  }, []);

  useEffect(() => {
    return window.api.onDeepLinkShareOpen((event) => {
      // CAN-10074: the closed notice for a share kind newer than this build.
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

  // CAN-7298: agent requests from main to open or close this window's
  // Remote Control dialog.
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

  // CAN-7371: New workflow in the Orchestrator window's Workflows panel opens
  // its draft here, where the editor lives.
  useEffect(() => {
    return window.api.appAdvisor.onWorkflowDraftOpen(({ botId }) => {
      openOrchestratorWorkflowDraft(botId);
    });
  }, []);

  // CAN-10626: Set up on a chat's create proposal opens the New Bot setup
  // here, prefilled with what main checked.
  useEffect(() => {
    return window.api.appAdvisor.onNewBotSetupOpen(
      startNewBotDraftFromProposal,
    );
  }, []);

  // Privacy opt-in links (CAN-3383) open a confirmation sheet; receipt never
  // saves. Older links without parameters still arrive as a bare Settings open.
  useEffect(() => {
    return window.api.onDeepLinkPrivacyOptInOpen((request) => {
      useNavigationStore.getState().openPrivacyOptIn(request);
    });
  }, []);

  // Activation campaign notification click (CAN-1967). Main buffers the
  // payload until a renderer exists, so this can fire immediately after a
  // cold start that the click itself triggered.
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
          // Campaign account steps name what they are about, so they follow
          // that content to its hosted page when hosted settings are on.
          if (event.destination.section !== 'account') {
            navigation.openSettings(event.destination.section);
          } else if (event.destination.target === 'integrations') {
            // GitHub and Linear left Connections: GitHub is on Git.
            openGitHubSettings();
          } else {
            openCloudAccountSettings();
          }
          return;
        case 'plugins-discovery':
          // An explicit intent, not `navigate('plugins')`: the bare form
          // leaves a pending intent in place, so a stale app-only filter
          // would hide the skills and plugins this step points at.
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

  // CAN-2415 follow-up: running the pointer into the window's left edge
  // reveals the hidden sidebar, the same overlay the titlebar toggle's hover
  // opens. It is the edge-slam gesture rather than an aimed one, so the
  // sidebar can be consulted from anywhere in the window.
  //
  // Only mounted while the sidebar is actually hidden, and never while
  // Settings owns the window (it expects a static sidebar and releases any
  // live preview), so the listener does not exist in the states where it could
  // only no-op.
  useEffect((): (() => void) | undefined => {
    if (!shellInteractive || sidebarPageOpen || !sidebarHidden)
      return undefined;
    return startSidebarEdgeHoverWatch();
  }, [shellInteractive, sidebarPageOpen, sidebarHidden]);

  usePipelineCompletionToasts();
  useTerminalActivitySubscription();
  useTerminalCompletionToasts(navigate);

  // Early access: the sidebar and the top bar sit on the window, and the work
  // area below them is one inset card (see the inset layout in globals.css).

  // Before any worktree layout loads: under early access the Side Panel can
  // be emptied and narrows further, so it never runs past the window edge.
  useLayoutEffect(() => {
    setFixedSidePanelTabsClosable(true);
  }, []);

  if (!appReady) {
    return <AppLoadingScreen />;
  }

  // Blocking first-run legal gate, evaluated before every other gate and
  // independent of feature flags. `null` = preferences still loading (keep the
  // loading screen up so the shell never flashes before the decision is made);
  // `false` = not yet accepted, so block the shell entirely until the user
  // agrees to the Terms of Service / Privacy Policy.
  if (legalConsentAccepted === null) {
    return <AppLoadingScreen />;
  }
  // With split-step onboarding the terms are the foot of its first step, so
  // the app opens behind the dialog and the first step records acceptance;
  // the shell stays behind the dialog until then (`SplitStepOnboardingHost`).
  // Not under the sign-in wall: there the terms keep their own screen, before
  // the wall, as without the flag.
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
    // Keep the loading screen up until the account state resolves so the shell
    // never flashes before the gate decision is made.
    if (cloudConnected === null) {
      return <AppLoadingScreen />;
    }
    if (
      cloudSignInWallActive &&
      (cloudConnected === false || cloudSignInWallAwaitingCompletion)
    ) {
      // Account-change broadcasts happen before the privacy prompt completes,
      // so a connected account alone cannot release this wall.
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
        // A guest is minted silently (see the silent-mint effect above) — no
        // interstitial. Hold the loading screen until it connects, unless
        // consent is already recorded (offline-deferred), in which case open the
        // shell and let the retry effect finish minting in the background.
        // While split-step onboarding holds the terms, the shell carries it:
        // the guest is minted behind it once its first step records them.
        if (!guestConsentSatisfiesGate && !onboardingHoldsTerms) {
          return <AppLoadingScreen />;
        }
      }
    }
  }

  // The remote access host stays mounted behind the startup screens: in a
  // window showing another computer, the Git gate's Browse is answered with a
  // file picker from that computer, and only this host can show it.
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

  // The icon-only New Task control exists only to replace the sidebar's own
  // full-width New Task button while the sidebar is away. A hover preview
  // brings that button back on screen, so the titlebar stand-in fades out for
  // the duration rather than duplicating it. The corner's reserved width still
  // follows `sidebarHidden`, so nothing shifts as it fades.
  // Keyed on `previewing`, deliberately NOT on the presented state: the
  // control must come back the instant the preview is dismissed. Gating it on
  // the presentation release held it hidden for the whole slide-out, which
  // read as a lag. The brief overlap with the sidebar's own New Task while the
  // panel fades away is the accepted trade-off for a responsive control.
  const showCollapsedCreateTask = sidebarHidden && !sidebarPreviewing;
  // At a narrow sidebar the docked titlebar's last control (Resources, or the
  // activity bell) sits in New Task's seat. That control is only ever cut by
  // the sidebar's moving edge, so New Task is cut by the same edge from the
  // other side: the seat changes hands in the frame the edge crosses it, with
  // no frames where both icons are drawn or neither is. An opacity fade on
  // its own timer overlapped the two on hide and left the seat empty on show.
  // The edge is animated as a typed custom property on the aside's exact
  // lengths and curve; see `.titlebar-create-task-seat`.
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
  // Pages with a worktree or chat top bar keep that bar on the window and
  // card the panel grid under it. Every other page is one card that keeps the
  // same top bar row, empty, so it starts where a worktree's grid does. An
  // open live share is one card, whichever page it covers.
  const mainFrame = liveShareOpen
    ? 'card'
    : appAdvisorDocked ||
        newBotSetupShown ||
        visiblePage === 'main' ||
        visiblePage === 'chat'
      ? 'split'
      : visiblePage === 'home'
        ? 'card-below-bar'
        : 'card';

  // Outside the shell, so it keeps its place (and its step) when the shell
  // mounts behind it once the terms are accepted.
  const onboardingHost =
    splitStepOnboarding || onboardingReplaying ? (
      <SplitStepOnboardingHost
        key={onboardingRound}
        git={splitStepGit ? gitGate : null}
        preferences={loadedPreferences}
        acceptTerms={
          legalConsentAccepted === false
            ? async (patch: PreferencesSavePatch): Promise<void> => {
                // The terms and the data choices, in one save.
                await window.api.savePreferences(patch);
                setLegalConsentAccepted(true);
              }
            : null
        }
      />
    ) : null;
  // Until the terms are accepted the shell stays unmounted, as behind the
  // terms screen without the flag: nothing in it reads or writes the
  // person's data (workspaces, other agents' chats) before they agree. The
  // dialog sits over an empty window that can be dragged.
  if (termsPending)
    return (
      <>
        <div
          aria-hidden="true"
          className="app-window-material electron-drag h-screen w-[calc(100vw-var(--remote-preview-dock-width,0px))]"
          data-testid="onboarding-terms-backdrop"
        />
        {onboardingHost}
        {/* In a window showing another computer, the Git step's Browse is
            answered with a file picker from that computer: only this host
            can show it. */}
        <RemoteAccessHost />
      </>
    );

  // Signal from the first committed route or its visible fallback. The shell
  // can mount behind the cover only after all blocking gates above pass.
  const readySignal = startupPhase === 'waiting' && (
    <StartupReady onReady={revealShell} />
  );
  const showHome =
    !appAdvisorDocked && !newBotSetupShown && visiblePage === 'home';
  // A shortcut may replace the page during either part of the fade. Its
  // fallback takes over immediately, even if the previous page was ready.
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
        // With the sidebar hidden the cards' left edge is the window's: the
        // inset layout gives them the same 4px there as on the right and bottom.
        data-sidebar-hidden={sidebarHidden ? 'true' : undefined}
      >
        <div
          // Under a covering page the sidebar is hidden from the accessibility
          // tree here, and stops rendering once its fade ends
          // (`.app-sidebar-page` in globals.css). Not `inert`: setting it
          // restyled every element of the sidebar (15 to 20 ms) in the frame
          // Settings opens, and again when it closes. The covering page takes
          // the pointer, and its focus trap keeps the keyboard in it.
          aria-hidden={mainShellCovered || undefined}
          className="app-sidebar-page relative h-full shrink-0"
          data-page-active={mainShellCovered ? 'false' : 'true'}
          data-testid="app-sidebar-page"
        >
          <AppSidebar
            // On the Orchestrator page and the New Bot setup only their row
            // is selected.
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
            // The row opens the Orchestrator as a page here, in the normal
            // chat layout; ⌘L and agent requests keep the floating panel.
            onAppAdvisorClick={() => {
              // The row names the Orchestrator, whichever Bot the one Bot
              // renderer shows (BOTS-09).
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
          // Hidden under a covering page (Settings, project settings) by the
          // attribute alone, with `content-visibility: hidden`
          // (`[data-app-main-shell]` in globals.css): the page inside stops
          // rendering and takes no focus, pointer or accessibility tree entry,
          // and nothing inside it is restyled. `inert`, `visibility` or a
          // class added and removed here restyled every element of the page
          // (2,400 on a worktree page, about 20 ms) in the frame the page
          // opens and again when it closes. The dialog focus restore reads
          // `aria-hidden` to know this shell is still covered (DialogModal
          // `useModalFocusTrap`).
          aria-hidden={mainShellCovered || undefined}
          className="relative flex min-w-0 flex-1 flex-col"
          data-app-main-shell=""
          data-testid="app-main-shell"
        >
          {shellDrawsTitlebarDragRegion(localPlatform()) && (
            <div
              className="electron-drag absolute inset-x-0 top-0 h-10"
              data-testid="app-main-titlebar-drag-region"
            />
          )}
          <Suspense
            fallback={
              // The inset layout keeps the page's card while it loads.
              <main
                className="relative flex min-w-0 flex-1"
                data-main-frame={mainFrame}
                data-testid="app-main-loading"
              >
                {pagePlaceholder}
              </main>
            }
          >
            {/* Session replay: the active page's classification
              (`NAVIGATION_PAGE_REPLAY_PRIVACY`). This long-lived element
              toggles the block, which is safe only while every blocked page
              is one users never see here (the internal galleries, and the
              aliases `mcp-account-connections` and `environments`, which
              open another destination instead). A
              user-facing `blocked` page must carry the block on its own root,
              which mounts with its content. */}
            <main
              className={
                mainReplayBlockClass
                  ? `${mainReplayBlockClass} relative flex-1 min-w-0 overflow-auto`
                  : 'relative flex-1 min-w-0 overflow-auto'
              }
              data-main-frame={mainFrame}
            >
              {/* A worktree started, repaired, joined, archived or deleted
                from the sidebar can fail while another page shows: the
                failure is a card in the window's toast stack. */}
              <WorktreeErrorNotice />
              {/* An open live share stands in for every page, the
                Orchestrator page's included (CAN-10474). They stay mounted,
                hidden and inert, as under the Orchestrator page, so closing
                the share returns to them as they were, and nothing in them
                takes focus, the pointer or keystrokes meanwhile. */}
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
                {/* Keyed so a section returning to its root from the sidebar
                mounts fresh. Entering Customize from another page restores
                where it was left (CAN-4267); its root return clears that. */}
                {/* The Orchestrator page stands in for every other page while it
                shows. They stay mounted, hidden, so leaving it returns to
                them as they were, and no page's teardown (a Cowork chat
                restoring the previous selection) reads as navigation. */}
                <div
                  className={
                    appAdvisorDocked || newBotSetupShown ? 'hidden' : 'contents'
                  }
                  data-testid="app-pages"
                  // Hidden like the worktree page above: the inset frame rules
                  // skip what a hidden page holds (styles/globals.css).
                  data-main-page-hidden={
                    appAdvisorDocked || newBotSetupShown ? 'true' : undefined
                  }
                >
                  <Suspense
                    fallback={
                      // Home has a known layout. The other lazy routes do not.
                      <div
                        className="absolute inset-0 flex"
                        data-main-route-loading=""
                        data-testid="app-main-loading"
                      >
                        {pagePlaceholder}
                      </div>
                    }
                  >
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
                          <WorkflowsPage tab={visiblePage} />
                        )}
                      {visiblePage === 'plugins' && (
                        <PluginsPage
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
                      {visiblePage === 'feed' && <FeedPage />}
                      {visiblePage === 'hosted-page' && <HostedPage />}
                      {visiblePage === 'shared-artifacts' && (
                        <SharedArtifactsPage />
                      )}
                      {visiblePage === 'bots' && <BotsPage />}
                    </Fragment>
                  </Suspense>
                </div>
              </div>
            </main>
          </Suspense>
          {/* Floating overlay, not a flow row: this host exists only for small
            app-status chips (currently the wake-lock indicator), and reserving
            a full-width strip under the panel grid for them pushed the whole
            app up whenever one appeared. It sizes to its content (zero when
            idle) and `pointer-events` is re-enabled per child so the empty
            host never eats clicks meant for the panel chrome beneath it.
            Anchored to the shell's bottom-right corner like a quiet persistent
            toast, floating above whatever panel content is there: a centered
            placement visually sat inside the collapsed terminal tab strip and
            read as one of its controls. Nothing reserves space for it on
            purpose; it overlaps content the way a toast does, and the chip is
            small enough that the corner control it may cover (an Activity
            card action, or the composer's send button when chat is rightmost)
            stays reachable around it.
            `z-30` is the context-local top tier (the shell is the positioned
            ancestor), so the chip paints above panel content but under every
            viewport overlay (dialogs, menus, tooltips), which start at
            `z-sticky`. */}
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
        {/* After Settings, which a report started from Settings must cover. */}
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
        {/* Early access: the shadow under the floating App Advisor panel, and
          the bubble it folds into when minimized. */}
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
                // Route through the shared cloud connect gate (CAN-936, WS3). The
                // Portal modal stays mounted underneath, so once connected it
                // recomputes cloudReady on CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT and
                // advances to the Enable state — no Settings trip, no restart. We
                // re-open the Portal modal in `proceed` in case it was dismissed
                // meanwhile.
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
        {/*
        The one compatibility host for pipeline runs without a workspace
        owner; every owned run opens in its own pipeline-execution panel.
      */}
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
        {/*
        The App Advisor is no longer rendered as a top-most overlay in the
        main window. Its UI (transcript, composer, ask-user cards) lives
        in the standalone App Advisor BrowserWindow (see
        `AppAdvisorWindowApp` mounted via `?surface=app-advisor`). The
        main renderer keeps only the runtime bridge so UI-state and
        dispatch-action renderer-tool requests can be serviced here.
      */}
        <AppAdvisorMainRuntimeBridge />
        {/* Mounted at the App root (not inside the lazily/conditionally rendered
          PipelinesPage) so pipeline-editor renderer-tool requests are serviced
          even when the user navigates away mid-turn. Reads the page/editor
          controllers from the bridge store, and tool calls can bring the
          Pipelines page online when those controllers are not mounted yet. */}
        <PipelineEditorRuntimeBridge />
        {/* Shared cloud connect gate (CAN-936, WS3): a single modal instance that
          any contextual sign-in prompt drives via `useCloudConnectGateStore`, so
          prompts never stack their own sign-in modals. */}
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
        {/* `electron-no-drag` is load-bearing: a top corner overlaps the drag
          strip a page without a top bar draws at its top edge, and app-region
          hit testing ignores z-order, so without it a window drag would take
          clicks from the banners and toasts here (CAN-5711). The box is
          content-sized, so the hole only covers notifications on screen. */}
        <div
          className={`electron-no-drag ${getInAppNotificationContainerClasses(
            inAppNotificationPlacement,
            {
              // The notification stack starts top corners below the header.
              clearHeader: true,
            },
          )}`}
          data-testid="in-app-notification-corner"
          // The corner's own `z-toast` class must not freeze a Browser page
          // under it: each child below decides for itself (nearest marker wins).
          data-canopy-browser-native-overlay="false"
        >
          {/* Nudge and banner are mutually exclusive by gate (guest vs
            signed-in), so they never stack. Toasts render last, so with the
            bottom placements they sit nearest the screen edge as the
            transient layer; the container is `flex-col` for all four corners,
            so under the top placements they sit below the banner instead.
            The one suggestion corner (CAN-4343) shows at most one
            event-driven offer at a time: the notification offer, the
            repeated-task automation offer, or the skill-share nudge.

            The withheld-file count used to render here too. It only ever had a
            value while a share was mounted — the same moments the recipient
            surface shows its own disclosure — so it was a second, less
            informative copy of a message already on screen: it named a count
            but never the reasons (CAN-2551). */}
          {/* Hosts that draw nothing in this column: each raises toasts or
            suggestion offers, or portals its own dialog to the body. */}
          {/* Announces each device that starts controlling this computer as a
            toast; the account menu's Remote Control item then carries the
            connected dot and opens the dialog below. */}
          <RemoteControlConnectToasts />
          {/* Who is controlling this computer, with Disconnect. */}
          <RemoteControlSessionsDialog />
          {/* The top standing condition, as a pinned card in the toast stack
            until it recovers or is closed. */}
          <Suspense fallback={null}>
            <DesktopStandingConditions />
          </Suspense>
          {/* Read aloud's switch to the Standard voice, as a toast. */}
          <Suspense fallback={null}>
            <DesktopReadAloudNotices />
          </Suspense>
          <OsNotificationOfferProducer />
          <RepeatTaskOfferProducer />
          {/* These banners stay in this document and still freeze a Browser
            page they cover. The native layer is only the corner's size and is
            a separate view: the mobile app banner's QR popover and the skill
            share card's dialog open in the card's own document and would be
            cut off there, and the notification offer hides when this window
            loses focus, so focusing it in the layer would remove it.
            `empty:hidden` keeps the corner's gap unchanged while none
            shows. */}
          <div
            // The banners keep their state, out of sight, while onboarding is
            // open.
            hidden={onboardingActive}
            className="flex flex-col gap-2 empty:hidden"
            data-canopy-browser-native-overlay="true"
          >
            <SuggestionCorner />
          </div>
          {/* Over a live Browser page the other banners and the toasts move
            together into a native overlay layer above it, so the page keeps
            running under them and takes input everywhere else. */}
          <OverlayLayerSlot
            slot="notifications"
            placement={inAppNotificationPlacement}
          >
            <div className="flex flex-col gap-2">
              <div
                // The banners keep their state, out of sight, while onboarding
                // is open. `empty:hidden` keeps the column's gap unchanged
                // while none shows.
                hidden={onboardingActive}
                className="flex flex-col gap-2 empty:hidden"
              >
                <WorkspaceRecoveryNotice />
                <GuestUpgradeNudge />
                <DeviceAiGatewayConflictNotice />
              </div>
              {/* Onboarding is the one thing on screen while it is open:
                toasts, the standing alerts among them, wait until it closes,
                except those that must always be seen (another device taking
                control, with its Disconnect). */}
              <ToastContainer
                placement={inAppNotificationPlacement}
                urgentOnly={onboardingActive}
              />
            </div>
          </OverlayLayerSlot>
          <ScriptFailureOutputModal />
          {/* "Review Bot mode" from a workflow's toast, run or schedule. */}
          <DesktopBotModeReviewHost />
        </div>
        {/*
        Persistent titlebar corner: the ONE sidebar toggle, at constant window
        coordinates in both states, over a surface that keeps content from
        showing behind the macOS window controls while the sidebar changes
        state. The shell is pointer-transparent and explicitly `no-drag`: the
        titlebar beneath it already owns window dragging, while this later layer
        must not cover the adjacent New Chat control when the sidebar is
        collapsed. Only the corner's actual controls opt back into pointer
        events.
      */}
        {!sidebarPageOpen && (
          <div
            className={`sidebar-instant-interactions electron-no-drag pointer-events-none absolute left-0 top-0 flex h-10 items-center gap-1 overflow-visible ${
              // The revealed sidebar uses the shared sticky-chrome tier so page overlays cannot hide
              // it; the corner must out-rank that for as long as the panel is on
              // screen or the toggle is buried under the sidebar it controls.
              // Outside the preview it returns to its context-local z-30, leaving modal and
              // overlay stacking elsewhere exactly as it was.
              sidebarPreviewPresented ? 'z-sticky' : 'z-30'
            } ${
              // Same handover rule as the sidebar and the header spacer: pinning
              // a revealed preview commits the docked geometry in one frame, so
              // the corner must not animate its width alongside them.
              !sidebarHidden && sidebarPreviewSlidIn
                ? ''
                : 'sidebar-layout-transition transition-[width,background-color] duration-200 ease-in-out'
            } ${
              // Collapsed: transparent, so the page's own background (including
              // gradient surfaces like Home) shows through with no sidebar-tinted
              // box around the window controls. Expanded: a solid fallback outside
              // macOS, but transparent over the already-frosted sidebar on macOS so
              // the tint and blur are not applied twice.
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
              // The macOS window buttons are fixed-size OS chrome the page zoom
              // cannot reach, so the row that reads as one line with them holds
              // their physical centre instead of riding the zoom. The outer
              // `h-10` still zooms, so nothing below the titlebar moves.
              paddingTop: titlebarRowPaddingTopCss(
                reserveTitlebarTrafficLights,
              ),
              paddingBottom: titlebarRowPaddingBottomCss(
                reserveTitlebarTrafficLights,
              ),
            }}
            // Leave handling lives on the CORNER, not on the toggle alone: the
            // history arrows and New Task are separate pointer-events islands,
            // so a toggle-only handler returns early when the pointer lands on a
            // sibling and then never hears about the pointer leaving the corner
            // for good. `pointerout` bubbles from those children, so this fires
            // even though the corner shell itself is pointer-events-none.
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
              // CAN-2415: hovering or keyboard-focusing the collapsed-state
              // toggle temporarily previews the sidebar as an overlay; clicking
              // still pins it open (the store clears the preview on pin). Touch
              // pointers keep plain click behavior, and pointer *enter* (not
              // move) means a click-to-hide with a stationary pointer never
              // instantly re-opens the preview.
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
                // Same rule as the panel: focus leaving the toggle is only a
                // close signal when the pointer is not still on it or in the
                // revealed sidebar.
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
            {/* The seat clip and the preview fade live on this host span, not
              the button, so the button keeps the shared titlebar
              color/background transitions and the sidebar's
              instant-interaction scope cannot zero them. */}
            <span
              data-testid="titlebar-create-task-fade"
              className={`titlebar-create-task-seat inline-flex shrink-0 ${
                // Same handover rule as the sidebar: pinning a revealed preview
                // commits the docked geometry in one frame.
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
