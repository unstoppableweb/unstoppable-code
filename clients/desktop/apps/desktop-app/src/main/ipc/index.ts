import { registerWorkEntryAutoDeleteHandlers } from './work-entry-auto-delete';
import { registerScriptActionsHandlers } from './script-actions';
import { registerLabsExperimentsHandlers } from './labs-experiments';
import { registerOrganizationCapabilitiesHandlers } from './organization-capabilities';
import { registerSidebarItemGroupHandlers } from './sidebar-item-groups';
import { registerRepoRulesHandlers } from './repo-rules';
import { registerCanopyCoreRelayHandlers } from './canopy-core-relay';
import type {
  RendererRelayEvent,
  RendererRelaySurfaceResolution,
} from '../canopy-runtime/renderer-relay/relay';
import { registerSkillShareNudgeHandlers } from './skill-share-nudge';
import { registerSkillSuggestionHandlers } from './skill-suggestions';
import { registerForeignActivityHandlers } from './foreign-activity';
import { registerSpaceNotificationHandlers } from './space-notifications';
import { registerManagedDelegationHandlers } from './managed-delegation';
import { registerNativeSubagentHandlers } from './native-subagents';
import { registerLocalMemoryHandlers } from './local-memory';
import { registerMemorySyncHandlers } from './memory-sync';
import type { BrowserWindow, IpcMainInvokeEvent, WebContents } from 'electron';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import type {
  AppAdvisorWindowCommand,
  AppAdvisorWindowOpenRequest,
  AppAdvisorDockResult,
  AppAdvisorWindowState,
  ChatWindowCommand,
  ChatStateCommandPort,
  NewBotSetupRequest,
} from '@canopy/desktop-shared/types';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { isOllamaSupportedOnPlatform } from '@canopy/desktop-shared/platform-capabilities';
import { registerPreferenceHandlers } from './preferences';
import { electronPreferenceNativeEffects } from '../lib/preference-native-effects';
import { registerClaudeModsHandlers } from './claude-mods';
import { registerInstalledItemHandlers } from './installed-items';
import { registerProjectHandlers } from './projects';
import { registerRepoHandlers } from './repos';
import { registerCloneJobHandlers } from './clone-jobs';
import { registerWorktreeHandlers } from './worktrees';
import type { DaemonGitRoute } from '../canopy-runtime/daemon-git-route';
import type { DesktopGitWriteDispatcher } from '../canopy-runtime/daemon-git-write-route';
import { registerWorktreeDiscardHandlers } from './worktree-discard';
import { registerWorktreeDiscoveryHandlers } from './worktree-discovery';
import { registerHomeSurfaceHandlers } from './home-surface';
import { registerFileTreeHandlers } from './file-tree';
import { registerLedgerHandlers } from './ledger';
import { registerBotRegistryHandlers } from './bots-registry';
import { registerSlackInterestTermsHandlers } from './slack-interest-terms';
import { registerCostHandlers } from './cost';
import { registerWorkspaceHandlers } from './workspaces';
import { registerLifecycleJournalHandlers } from './lifecycle-journal';
import { registerCollectionHandlers } from '../collections/collection-handlers';
import { registerChatHandlers } from './chat';
import { connectAgentSendRoute } from '../services/agent-send-route';
import { registerChatProjectHandlers } from './chat-projects';
import { registerChatSearchHandlers } from './chat-search';
import { registerChatPersistenceHandlers } from './chat-persistence';
import { registerWindowChatState } from './register-window-chat-state';
import { startTerminalPlans } from '../terminal/terminal-plan-connection';
import { remoteBridgeWindows } from '../remote-control/host/bridge-window';
import { registerChatEventOutputHandlers } from './chat-event-output';
import { registerSessionTransferHandlers } from './session-transfer';
import { registerSettingsHandlers } from './settings';
import { registerStandaloneChatHandlers } from './standalone-chat';
import { registerWorkEntryHandlers } from './work-entries';
import { registerArchivedWorkEntryHandlers } from './work-entries-archived';
import { registerActivityPanelHandlers } from './activity-panel';
import { registerPlansHandlers } from './plans';
import { registerRunsHandlers } from './runs';
import { registerDetectedPlansHandlers } from './detected-plans';
import { registerCodeReviewHandlers } from './code-review';
import { registerPlanFileVisibilityHandlers } from './plan-file-visibility';
import { registerApprovalHandlers } from './approvals';
import { registerSecretRequestHandlers } from './secret-requests';
import { registerCopilotConnectionHandlers } from './copilot-connection';
import { registerOpenCodeConnectionHandlers } from './opencode-connection';
import { registerAntigravityRuntimeHandlers } from './antigravity-runtime';
import { registerAccountProxyHandlers } from './account-proxy';
import { registerLocalModelGatewayHandlers } from './local-model-gateway';
import { registerModelGatewayDeviceUseHandlers } from './model-gateway-device-use';
import { registerCursorConnectionHandlers } from './cursor-connection';
import { registerCursorApprovalCheckHandlers } from './cursor-approval-check';
import { registerFileAnnotationsHandlers } from './file-annotations';
import {
  addPlanDiagramArtifactChangeListener,
  addPlanShareChangeListener,
} from '../lib/plan-persistence';
import { followPlanContentChanges } from '../canopy-runtime/plan-diagram-host';
import {
  initializeSharedPlanSync,
  queueSharedPlanSync,
  syncPlanRealtimeSubscription,
} from '../lib/shared-plan-sync';
import { getPlanFileSyncService } from '../lib/plan-file-sync';
import { registerWorktreeSummaryHandlers } from './worktree-summary';
import { registerGitHubHandlers } from './github';
import { registerHookHandlers } from './hooks';
import { registerEditorMenuHandlers } from './editor-menus';
import { registerWorktreeActivityHandlers } from './worktree-activity';
import { registerMcpServerHandlers } from './mcp-servers';
import { registerScriptHandlers } from './scripts';
import { registerOpenInHandlers } from './open-in';
import { registerUpdateHandlers } from './update';
import { registerCliHandlers } from './cli';
import { registerObservabilityHandlers } from './observability';
import { registerTelemetrySyncHandlers } from './telemetry-sync';
import { registerWorktreeAttachmentHandlers } from './worktree-attachments';
import { registerWorkspaceItemHandlers } from './workspace-items';
import {
  registerModelRegistryHandlers,
  registerOllamaHandlers,
} from './ollama';
import { registerModelHarnessAssignmentHandlers } from './model-harness-assignments';
import { registerProviderUsageHandlers } from './provider-usage';
import { registerProviderUsageLimitsHandlers } from './provider-usage-limits';
import { registerGitExecutableHandlers } from './git-executable';
import { registerDeepLinkHandlers } from './deep-link';
import { registerFilePreviewHandlers } from './file-preview';
import { registerOsNotificationHandlers } from './os-notifications';
import { registerVoiceHandlers } from '../voice/preload-bridge';
import { registerVoiceCallHandlers } from './voice-call';
import { registerReadAloudHandlers } from './voice-read-aloud';
import {
  registerSpeechModelHandlers,
  scheduleSpeechModelLaunchPrefetch,
} from './voice-speech-model';
import { registerTerminalHandlers } from './terminal';
import { registerTerminalTaskHandlers } from './terminal-task';
import { registerPanelLayoutHandlers } from './panel-layout';
import { panelLayoutModePersistenceStore } from '../panels/layout-mode-persistence';
import { registerCodexLoginHandlers } from './codex-login';
import { registerCodexSpeedHandlers } from './codex-speed';
import {
  registerOverlayLayerHandlers,
  type OverlayLayerHandlerAccessors,
} from './overlay-layer';
import { registerAuthTerminalHandlers } from './auth-terminal';
import { registerFeedbackHandlers } from './feedback';
import { registerTurnFeedbackHandlers } from './turn-feedback';
import { registerOrgMemoryHandlers } from './org-memory';
import { registerResourceMonitorHandlers } from './resource-monitor';
import { registerTerminalSettingsHandlers } from './terminal-settings';
import { registerMemoryDiagnosticsHandlers } from './memory-diagnostics';
import { registerCrashReportHandlers } from './crash-reports';
import { registerRecommendedPluginHandlers } from './recommended-plugins';
import { registerRecommendedConnectorsHandlers } from './recommended-connectors';
import { registerOrganizationSuggestedBotsHandlers } from './organization-suggested-bots';
import { registerInvocableInventoryHandlers } from './invocable-inventory';
import { setDesktopChatWaitPresence } from '../chat-waits/desktop-chat-waits';
import { getRemoteControlRuntime } from '../remote-control/electron-remote-control';
import { registerFeatureFlagHandlers } from './feature-flags';
import { registerCodeGraphBuildStatusBroadcast } from './code-graph-build-status';
import { registerCodeGraphHandlers } from './code-graph';
import { registerUserEnvironmentHandlers } from './user-environment';
import { registerWakeLockHandlers } from './wake-lock';
import {
  registerAppAdvisorHandlers,
  type AppAdvisorWorkspaceOperations,
} from './app-advisor';
import { registerAppAdvisorWatcherHandlers } from './app-advisor-watchers';
import { registerInitiatedPresentation } from '../app-advisor/initiated-presentation-registration';
import { provideDaemonBotToolSurfaces } from '../canopy-runtime/daemon-bot-tools';
import { provideDaemonBotTurnOwner } from '../lib/daemon-bots-route';
import { registerPipelineEditorHandlers } from './pipeline-editor';
import { registerAutomationsHandlers } from './automations';
import { registerAppWindowHandlers } from './app-window';
import type { UnsavedCloseGuard } from '../lifecycle/unsaved-close-guard';
import { registerBrowserHandlers } from './browser';
import { registerWorkerHandlers } from './workers';
import { registerAgentModelHandlers } from './agent-models';
import { registerUsageLimitedChatsHandlers } from './usage-limited-chats';
import { registerWorkspaceContextHandlers } from './workspace-context';
import { registerSharedMultiRepoHandlers } from './org-shared-multi-repo';
import { registerOrgProjectsHandlers } from './org-projects';
import { registerCloudProjectsHandlers } from './cloud-projects';
import { registerLiveShareHandlers } from './live-share';
import { registerSharedArtifactsHandlers } from './shared-artifacts';
import { registerCloudChatsHandlers } from './cloud-chats';
import { registerCloudCopyHandlers } from './cloud-copy';
import { registerCloudReachBackHandlers } from './cloud-reach-back';
import { registerAccountOrganizationSettingsHandlers } from './account-organization-settings';
import { registerGlobalFocusShortcutHandlers } from './global-focus-shortcut';
import { registerLaunchAtLoginHandlers } from './launch-at-login';
import { registerW5RecoveryHandlers } from './w5-recovery';
import { registerBackgroundServiceHandlers } from './background-service';
import { registerExternalProjectHandlers } from './external-projects';
import {
  disposeDesktopSessionSnapshotHandlers,
  registerDesktopSessionSnapshotHandlers,
} from './desktop-session-snapshot';
import { registerArchivedContainerHandlers } from './archived-containers';
import { initTransientErrorRetryService } from '../lib/transient-error-retry-service';
import { registerIssueTrackerConnectionHandlers } from './issue-tracker-connections';
import { registerReferencePreviewHandlers } from './reference-previews';
import {
  getBrowserService,
  setBrowserService,
  type BrowserViewPlacement,
} from '../browser/browser-service';
import type { DesktopCanopyDispatcher } from '../canopy-runtime/desktop-runtime';
import type { ChatScopeKey } from '../services/chat-state-contracts';

export interface WindowAccessors {
  getMainWindow: () => BrowserWindow | null;
  overlayLayerHost?: OverlayLayerHandlerAccessors['overlayLayerHost'];
  isOverlayLayerOpener?: OverlayLayerHandlerAccessors['isOverlayLayerOpener'];
  getAppAdvisorWindow: () => BrowserWindow | null;
  openAppAdvisorWorkflowDraft: (
    sender: WebContents,
    botId: string,
  ) => Promise<void>;
  openNewBotSetup: (
    sender: WebContents,
    request: NewBotSetupRequest,
  ) => Promise<void>;
  openAppAdvisorWindow: (
    request?: AppAdvisorWindowOpenRequest,
  ) => Promise<AppAdvisorWindowState>;
  ensureAppAdvisorWindow: (
    request?: AppAdvisorWindowOpenRequest,
  ) => Promise<AppAdvisorWindowState>;
  closeAppAdvisorWindow: (options?: unknown) => Promise<AppAdvisorWindowState>;
  toggleAppAdvisorWindow: (
    request?: AppAdvisorWindowOpenRequest,
  ) => Promise<AppAdvisorWindowState>;
  getAppAdvisorWindowState: () => AppAdvisorWindowState;
  markAppAdvisorWindowRendererReady: (
    sender?: WebContents,
  ) => AppAdvisorWindowState;
  setAppAdvisorFloatingSize: (size: unknown) => AppAdvisorWindowState;
  setAppAdvisorDock: (
    sender: WebContents,
    request: unknown,
  ) => Promise<AppAdvisorDockResult>;
  sendAppAdvisorWindowCommand: (command: AppAdvisorWindowCommand) => void;
  sendChatWindowCommand: (command: ChatWindowCommand) => boolean;
  appAdvisorWorkspaceOperations?: AppAdvisorWorkspaceOperations;
  chatStatePort?: ChatStateCommandPort | null;
  installScopePinProvider?: (
    provider: (scope: ChatScopeKey) => boolean,
  ) => () => void;
  isMainWindowRendererReady?: () => boolean;
  notifyStartupUnlocked: () => void;
  unsavedCloseGuard?: UnsavedCloseGuard;
  onBrowserViewAttached?: (window: BrowserWindow) => void;
  resolveBrowserViewPlacement?: (
    host: BrowserWindow,
  ) => BrowserViewPlacement | null;
}

export interface DesktopCanopyRuntimeAccessors {
  dispatcher: DesktopCanopyDispatcher;
  daemonGitRoute?: () => DaemonGitRoute;
  gitWriteDispatcher?: (event: IpcMainInvokeEvent) => DesktopGitWriteDispatcher;
  resolveCaller: (
    event: Pick<IpcMainInvokeEvent, 'sender' | 'senderFrame'>,
  ) => CanopyCallerDescriptor;
  resolveRelaySurface: (
    event: RendererRelayEvent,
  ) => RendererRelaySurfaceResolution;
}

export function registerAllIpcHandlers(
  accessors: WindowAccessors,
  canopyRuntime: DesktopCanopyRuntimeAccessors,
): () => void {
  const getMainWindow = accessors.getMainWindow;
  registerRepoRulesHandlers(
    canopyRuntime.dispatcher,
    canopyRuntime.resolveCaller,
  );
  const rendererRelay = registerCanopyCoreRelayHandlers(
    canopyRuntime.dispatcher,
    canopyRuntime.resolveRelaySurface,
  );
  let relayBridgeClosed = false;
  let uninstallRelayBridgeLifecycle: (() => void) | null = null;
  void import('../canopy-cloud/settings-session')
    .then(({ installSettingsBridgeLifecycle }) => {
      if (!relayBridgeClosed)
        uninstallRelayBridgeLifecycle = installSettingsBridgeLifecycle();
    })
    .catch(() => undefined);
  const closeSkillShareNudge = registerSkillShareNudgeHandlers(
    canopyRuntime.resolveCaller,
  );
  const closeSkillSuggestions = registerSkillSuggestionHandlers(
    canopyRuntime.resolveCaller,
  );
  let closeChatStatePush: () => void = () => undefined;
  let stopInitiatedPresentation: () => void = () => undefined;

  initTransientErrorRetryService(getMainWindow);

  registerProjectHandlers(
    getMainWindow,
    canopyRuntime.dispatcher,
    canopyRuntime.resolveCaller,
  );
  registerDesktopSessionSnapshotHandlers(getMainWindow);
  const unsavedCloseGuard = accessors.unsavedCloseGuard;
  registerAppWindowHandlers(
    accessors.notifyStartupUnlocked,
    unsavedCloseGuard
      ? {
          guard: unsavedCloseGuard,
          isMainWindowSender: (sender): boolean => {
            const mainWindow = getMainWindow();
            return (
              mainWindow !== null &&
              !mainWindow.isDestroyed() &&
              mainWindow.webContents === sender
            );
          },
        }
      : undefined,
  );
  registerPreferenceHandlers(electronPreferenceNativeEffects);
  registerClaudeModsHandlers();
  registerUserEnvironmentHandlers();
  registerActivityPanelHandlers(getMainWindow, canopyRuntime);
  registerPlansHandlers(
    getMainWindow,
    canopyRuntime.dispatcher,
    canopyRuntime.resolveCaller,
  );
  registerRunsHandlers(canopyRuntime.dispatcher, canopyRuntime.resolveCaller);
  registerDetectedPlansHandlers(
    getMainWindow,
    canopyRuntime.dispatcher,
    canopyRuntime.resolveCaller,
  );
  registerCodeReviewHandlers(
    getMainWindow,
    canopyRuntime.dispatcher,
    canopyRuntime.resolveCaller,
  );
  registerPlanFileVisibilityHandlers();
  registerApprovalHandlers();
  registerSecretRequestHandlers(getMainWindow);
  registerCursorApprovalCheckHandlers();
  registerCursorConnectionHandlers();
  registerCopilotConnectionHandlers();
  registerOpenCodeConnectionHandlers();
  registerAntigravityRuntimeHandlers(canopyRuntime);
  registerAccountProxyHandlers();
  registerLocalModelGatewayHandlers();
  registerModelGatewayDeviceUseHandlers();
  registerFileAnnotationsHandlers(
    () => [accessors.getMainWindow(), accessors.getAppAdvisorWindow()],
    canopyRuntime.dispatcher,
    canopyRuntime.resolveCaller,
  );
  initializeSharedPlanSync({ getWindow: getMainWindow });
  getPlanFileSyncService().configure({ getWindow: getMainWindow });
  followPlanContentChanges(getMainWindow);
  addPlanShareChangeListener((plan) => {
    queueSharedPlanSync(plan, 'plan');
    syncPlanRealtimeSubscription(plan);
  });
  addPlanDiagramArtifactChangeListener((plan) =>
    queueSharedPlanSync(plan, 'diagram'),
  );
  registerWorktreeSummaryHandlers(getMainWindow);
  registerCollectionHandlers();
  registerRepoHandlers(canopyRuntime);
  registerCloneJobHandlers();
  registerSlackInterestTermsHandlers();
  registerWorktreeHandlers(getMainWindow, canopyRuntime);
  registerWorktreeDiscardHandlers(canopyRuntime);
  registerWorktreeDiscoveryHandlers(getMainWindow);
  registerHomeSurfaceHandlers(canopyRuntime);
  registerFileTreeHandlers(
    canopyRuntime.dispatcher,
    canopyRuntime.resolveCaller,
  );
  registerLedgerHandlers(canopyRuntime.dispatcher, canopyRuntime.resolveCaller);
  registerBotRegistryHandlers(
    canopyRuntime.dispatcher,
    canopyRuntime.resolveCaller,
  );
  const closeScriptActions = registerScriptActionsHandlers(
    canopyRuntime.dispatcher,
    canopyRuntime.resolveCaller,
  );
  const closeCostHandlers = registerCostHandlers(
    canopyRuntime.dispatcher,
    canopyRuntime.resolveCaller,
  );
  registerWorktreeAttachmentHandlers(canopyRuntime);
  registerWorkspaceItemHandlers(canopyRuntime);
  registerWorkspaceHandlers(getMainWindow, canopyRuntime);
  registerLifecycleJournalHandlers();
  registerChatEventOutputHandlers();
  registerChatHandlers(accessors, canopyRuntime);
  const disconnectAgentSendRoute = connectAgentSendRoute();
  registerChatProjectHandlers(canopyRuntime);
  registerChatSearchHandlers();
  registerAgentModelHandlers(getMainWindow);
  registerChatPersistenceHandlers(getMainWindow, canopyRuntime);
  closeChatStatePush = registerWindowChatState(
    accessors.chatStatePort,
    () => [
      accessors.getMainWindow(),
      accessors.getAppAdvisorWindow(),
      ...remoteBridgeWindows(),
    ],
    {
      dispatcher: canopyRuntime.dispatcher,
      resolveCaller: canopyRuntime.resolveCaller,
      installScopePinProvider: accessors.installScopePinProvider,
      startTerminalPlans,
      getShownWindows: () => [
        accessors.getMainWindow(),
        accessors.getAppAdvisorWindowState().open
          ? accessors.getAppAdvisorWindow()
          : null,
        ...remoteBridgeWindows(),
      ],
    },
  );
  provideDaemonBotToolSurfaces({
    getMainWindow: accessors.getMainWindow,
    getAppAdvisorWindow: accessors.getAppAdvisorWindow,
    openAppAdvisorWindow: accessors.openAppAdvisorWindow,
    ensureAppAdvisorWindow: accessors.ensureAppAdvisorWindow,
  });
  provideDaemonBotTurnOwner({
    context: async (turn) =>
      (await import('../bots/turn-context')).botTurnContextForDaemon(turn),
    join: async (turn) =>
      (await import('../bots/turn-context')).botTurnJoinForDaemon(turn),
    session: async (chat) =>
      (await import('../bots/memory-session')).bindBotChatMemorySession(chat),
    checkTool: async (request) =>
      (
        await import('../canopy-runtime/daemon-turn-tool-check')
      ).checkToolForDaemonTurn(request),
    checkHarness: async (request) =>
      (
        await import('../canopy-runtime/daemon-turn-tool-check')
      ).checkHarnessForDaemonTurn(request),
  });
  const initiatedPresentation = registerInitiatedPresentation({
    dispatcher: canopyRuntime.dispatcher,
    surfaces: { ensureAppAdvisorWindow: accessors.ensureAppAdvisorWindow },
  });
  stopInitiatedPresentation = (): void => initiatedPresentation.stop();
  registerSessionTransferHandlers(getMainWindow);
  registerSettingsHandlers(canopyRuntime);
  registerReferencePreviewHandlers();
  registerIssueTrackerConnectionHandlers();
  registerGitExecutableHandlers(getMainWindow, canopyRuntime);
  registerDeepLinkHandlers();
  registerStandaloneChatHandlers();
  registerWorkEntryHandlers();
  registerArchivedWorkEntryHandlers();
  registerWorkEntryAutoDeleteHandlers();
  registerSidebarItemGroupHandlers();
  registerGitHubHandlers(getMainWindow, canopyRuntime);
  registerCliHandlers();
  registerObservabilityHandlers(
    getMainWindow,
    canopyRuntime.dispatcher,
    canopyRuntime.resolveCaller,
    accessors.getAppAdvisorWindow,
  );
  registerTelemetrySyncHandlers(getMainWindow);
  registerMcpServerHandlers(getMainWindow);
  registerScriptHandlers(canopyRuntime, accessors);
  registerHookHandlers(getMainWindow, canopyRuntime);
  registerEditorMenuHandlers(canopyRuntime);
  registerWorktreeActivityHandlers();
  registerOpenInHandlers();
  registerFilePreviewHandlers(
    canopyRuntime.dispatcher,
    canopyRuntime.resolveCaller,
    () => [accessors.getMainWindow(), accessors.getAppAdvisorWindow()],
  );
  registerUpdateHandlers(canopyRuntime.dispatcher, canopyRuntime.resolveCaller);
  registerModelRegistryHandlers(getMainWindow, canopyRuntime);
  registerProviderUsageLimitsHandlers(canopyRuntime);
  registerProviderUsageHandlers();
  registerModelHarnessAssignmentHandlers();
  if (isOllamaSupportedOnPlatform()) {
    registerOllamaHandlers(getMainWindow);
  }
  registerOsNotificationHandlers(getMainWindow);
  registerVoiceHandlers();
  registerVoiceCallHandlers();
  registerSpeechModelHandlers(
    canopyRuntime.dispatcher,
    canopyRuntime.resolveCaller,
  );
  scheduleSpeechModelLaunchPrefetch(canopyRuntime.dispatcher);
  registerReadAloudHandlers(
    canopyRuntime.dispatcher,
    canopyRuntime.resolveCaller,
  );
  registerTerminalHandlers(accessors);
  registerTerminalTaskHandlers(canopyRuntime);
  registerPanelLayoutHandlers(panelLayoutModePersistenceStore);
  setBrowserService(
    registerBrowserHandlers(
      getMainWindow,
      getBrowserService() ?? undefined,
      (projectId) =>
        isBotProjectId(projectId)
          ? accessors.getAppAdvisorWindow()
          : getMainWindow(),
      accessors.onBrowserViewAttached,
      accessors.resolveBrowserViewPlacement,
    ),
  );
  registerFeatureFlagHandlers(getMainWindow);
  registerLabsExperimentsHandlers();
  registerOrganizationCapabilitiesHandlers();
  registerCodeGraphBuildStatusBroadcast();
  registerCodeGraphHandlers(canopyRuntime, accessors);
  registerAuthTerminalHandlers(getMainWindow);
  registerCodexLoginHandlers(getMainWindow);
  registerCodexSpeedHandlers();
  const isLocalAppSurface =
    accessors.isOverlayLayerOpener ??
    ((contents: WebContents): boolean =>
      contents === getMainWindow()?.webContents);
  if (accessors.overlayLayerHost) {
    registerOverlayLayerHandlers({
      isOverlayLayerOpener: isLocalAppSurface,
      overlayLayerHost: accessors.overlayLayerHost,
    });
  }
  setDesktopChatWaitPresence({
    getMainWindow,
    remoteControllerAttached: (): boolean =>
      getRemoteControlRuntime()?.service.hasConnectedController() === true,
  });
  registerAppAdvisorHandlers(
    accessors,
    accessors.appAdvisorWorkspaceOperations,
  );
  registerAppAdvisorWatcherHandlers(accessors);
  registerPipelineEditorHandlers();
  registerAutomationsHandlers(accessors);
  registerFeedbackHandlers();
  registerTurnFeedbackHandlers(canopyRuntime.dispatcher);
  registerOrgMemoryHandlers(canopyRuntime.dispatcher);
  registerResourceMonitorHandlers(
    canopyRuntime.dispatcher,
    canopyRuntime.resolveCaller,
  );

  registerTerminalSettingsHandlers(
    canopyRuntime.dispatcher,
    canopyRuntime.resolveCaller,
  );
  registerMemoryDiagnosticsHandlers();
  registerCrashReportHandlers();
  registerWorkerHandlers(accessors);
  registerWakeLockHandlers(getMainWindow);
  registerRecommendedPluginHandlers(canopyRuntime);
  registerInvocableInventoryHandlers();
  const closeInstalledItems = registerInstalledItemHandlers();
  registerUsageLimitedChatsHandlers(
    getMainWindow,
    accessors.isMainWindowRendererReady,
  );
  registerWorkspaceContextHandlers();
  registerForeignActivityHandlers();
  registerManagedDelegationHandlers(canopyRuntime.resolveCaller);
  registerNativeSubagentHandlers();
  registerOrgProjectsHandlers();
  registerCloudProjectsHandlers();
  registerCloudChatsHandlers(
    canopyRuntime.resolveRelaySurface,
    rendererRelay.followsCloudChat,
  );
  registerCloudCopyHandlers(canopyRuntime.resolveRelaySurface);
  registerSharedArtifactsHandlers(canopyRuntime.resolveRelaySurface);
  registerLiveShareHandlers(canopyRuntime.resolveRelaySurface);
  registerCloudReachBackHandlers(canopyRuntime.resolveRelaySurface);
  registerSharedMultiRepoHandlers(canopyRuntime);
  const closeAccountOrganizationSettings =
    registerAccountOrganizationSettingsHandlers();
  registerRecommendedConnectorsHandlers(canopyRuntime);
  registerOrganizationSuggestedBotsHandlers();
  registerSpaceNotificationHandlers();
  registerGlobalFocusShortcutHandlers();
  registerLaunchAtLoginHandlers();
  registerW5RecoveryHandlers(
    canopyRuntime.resolveCaller,
    () => accessors.unsavedCloseGuard?.isDirty() === true,
  );
  const closeBackgroundService = registerBackgroundServiceHandlers(
    canopyRuntime.resolveCaller,
  );
  registerExternalProjectHandlers();
  registerArchivedContainerHandlers(canopyRuntime);
  const closeLocalMemory = registerLocalMemoryHandlers(isLocalAppSurface);
  registerMemorySyncHandlers();
  return () => {
    rendererRelay.close();
    relayBridgeClosed = true;
    uninstallRelayBridgeLifecycle?.();
    closeSkillShareNudge();
    closeSkillSuggestions();
    closeChatStatePush();
    closeInstalledItems();
    stopInitiatedPresentation();
    disconnectAgentSendRoute();
    closeCostHandlers();
    void closeScriptActions();
    closeAccountOrganizationSettings();
    closeBackgroundService();
    closeLocalMemory();
  };
}

export { disposeDesktopSessionSnapshotHandlers };
