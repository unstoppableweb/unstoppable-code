import './lifecycle/user-default-owner';
import './lifecycle/build-storage-startup';
import './local-only/install-egress-guard';
import { startHeapGuard } from './lib/heap-guard';
import { startMemoryLog } from './memory-log';
import { getCrashReports } from './crash-reports';
import {
  isWorkflowScopedMessageBlocked,
  setWorkflowScopeSelectedOwnerReader,
  workflowScopePinnedOwner,
} from './pipeline-editor/workflow-scope-access';
import { setOutboundMessageGate } from './lib/web-contents-send';
import { prepareCanopySecureStorage } from '@canopy/desktop-shared/node/build-storage-startup';
import { startWorkEntryAutoDeleteScheduler } from './lib/work-entry-auto-delete';
import { windowAgentInterfacePort } from './agent-host-adapters/window-agent-interface-port';
import { reportStartupStepFailure, runStartupStep } from './lib/startup-step';
import {
  holdHookChatNotices,
  replayHookChatPlaceholders,
} from './lib/hook-chat-placeholders';
import { BRAND } from '@canopy/brand/current';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import type { TurnBinding } from '@canopy/protocol/canopy-core';
import type { LiveShareViewerEvent } from '@canopy/protocol/live-share';
import type { TurnLifecycleProvider } from '@canopy/core-runtime/node/agent/session';
import {
  deliverWatcherMessageToChat,
  type WatcherChatDelivery,
  type WatcherChatDeliveryOutcome,
} from './services/watcher-chat-delivery';
import type {
  AppAdvisorBrowserAction,
  AppAdvisorWatcherDestination,
} from '@canopy/desktop-shared/types';
import {
  APP_ADVISOR_BOT_ID,
  BOT_PRIMARY_SCOPE_ID,
  isBotProjectId,
  projectIdForBotId,
} from '@canopy/protocol/chat-targets';
import { electronApp, is } from '@electron-toolkit/utils';
import {
  BrowserWindow,
  WebContentsView,
  app,
  crashReporter,
  dialog,
  ipcMain,
  nativeTheme,
  powerMonitor,
  screen,
  shell,
  systemPreferences,
  webContents,
  type WebContents,
} from 'electron';
import { existsSync } from 'fs';
import { stat } from 'node:fs/promises';
import { COWORK_HOME_WORKTREE_ID } from '@canopy/desktop-shared/types';
import { randomUUID } from 'node:crypto';
import { dirname, join, resolve } from 'path';
import { advertiseWindowsDefaultBrowserCapabilities } from './browser/windows-default-browser-capabilities';
import { reportShareHandoffEvent } from './canopy-cloud/share-handoff-events';
import { hasChatCommandsInFlight } from './canopy-runtime/chat-commands-in-flight';
import { installCoreChatProjections } from './canopy-runtime/core-chat-projections';
import {
  allowsRendererClipboardWrite,
  isTrustedRendererPageRequest,
} from './lib/renderer-clipboard-permission';
import { deriveDesktopIpcCaller } from './canopy-runtime/desktop-ipc-caller';
import {
  isLocalAppWindowSender,
  registerBotProposalHandlers,
} from './ipc/bot-proposals';
import { isBotsExperimentEnabled } from './bots/gate';
import { isBotModesEnabled } from './bots/bot-modes-rollout';
import { isBotTriggersEnabled } from './bots/bot-triggers-rollout';
import { startBotTriggerDelivery } from './bots/bot-trigger-delivery';
import { startBotUsageEvents } from './bots/bot-usage-events-host';
import {
  checkGmailTriggersNow,
  readGmailTriggerStatus,
  startGmailTriggerPoller,
} from './bots/gmail-trigger-poller';
import {
  setRestartPendingTasks,
  startBotHeldStarts,
} from './bots/bot-work-limit';
import { startBotTriggerReplies } from './bots/bot-trigger-reply';
import { notifyShownChatsChanged } from './ipc/chat-interest-registry';
import { registerBotDecisionOverrideHandler } from './ipc/bot-decision-override';
import { registerBotApprovalHandlers } from './ipc/bot-approvals';
import { registerBotWorkHandlers } from './ipc/bot-work';
import { registerBotDecisionsHandlers } from './ipc/bot-decisions';
import {
  isBotDecisionsEnabled,
  isPhoneBotDecisionsEnabled,
} from './bots/bot-decisions-rollout';
import { registerBotWorkBrowserReadHandler } from './ipc/bot-work-browser-read';
import { registerBotSignInsHandlers } from './ipc/bot-sign-ins';
import { onBotSignInNeeded } from './bots/bot-sign-in-needed';
import { isBotWorkEnabled } from './bots/bot-work-rollout';
import {
  answerBotDecisionInDaemon,
  disposeDaemonBotsRoute,
  getBotModeInDaemon,
  getLegacyTaskMigrationInDaemon,
  listBotDecisionsInDaemon,
  listBotSignInsInDaemon,
  listBotWorkInDaemon,
  listLegacyTaskMigrationsInDaemon,
  notifyBotDeliveriesStartupUnlocked,
  readBotAlwaysAllow,
  readBotDecisionArtifactInDaemon,
  registerDaemonBotOwnerHandler,
  resolveBotSignInInDaemon,
  runLegacyTaskMigrationInDaemon,
  setBotAlwaysAllow,
} from './lib/daemon-bots-route';
import { registerDaemonLiveStateOwnerHandler } from './canopy-runtime/live-state-owner-responder';
import { registerBotCreateHandler } from './ipc/bot-create';
import { createBotTemplateRoutine } from './bots/bot-template-routines';
import { resolveCuratedBotTemplate } from './bots/curated-bot-template-source';
import { registerLegacyTaskMigrationHandler } from './ipc/bot-legacy-task-migration';
import { registerBotSettingsHandlers } from './ipc/bot-settings';
import { registerBotGmailStatusHandlers } from './ipc/bot-gmail-status';
import {
  readBotTriggersThrough,
  registerBotTriggersBrowserReadHandler,
} from './ipc/bot-triggers-browser-read';
import {
  computerTimeZone,
  listBotScheduleSources,
  registerBotSchedulesBrowserReadHandler,
} from './ipc/bot-schedules-browser-read';
import { registerBotModeBrowserReadHandler } from './ipc/bot-mode-browser-read';
import { createMainBotModeChangeRecorder } from './bots/bot-mode-change-row';
import { registerBotAvatarGenerationHandlers } from './ipc/bot-avatar-generation';
import { registerBotShareFixHandler } from './ipc/bot-share-fix';
import { registerBotJobSuggestionHandler } from './ipc/bot-job-suggestion';
import {
  registerBotShareHandlers,
  registerBotShareImportHandlers,
} from './ipc/bot-share-lazy';
import {
  admitBotWindowTarget,
  botWindowLayout,
  botWindowNewEntryPlacement,
  botWindowSelectionProjectId,
  createBotFirstPromptClaims,
  resolveBotWindowChat,
  showsCustomBotAfterRequest,
  takeBotFirstPrompt,
} from './bots/bot-window-target';
import { botWindowChatReads } from './bots/bot-window-chat-reads';
import {
  createDesktopRuntime,
  installDesktopAgentSessionRuntime,
  type DesktopCanopyDispatcher,
} from './canopy-runtime/desktop-runtime';
import { createDesktopW5CachedWorkspaceServices } from './canopy-runtime/w5-cached-workspace-services';
import {
  getDesktopCanopyRuntime,
  setDesktopCanopyRuntime,
} from './canopy-runtime/desktop-runtime-access';
import {
  disposeDesktopDaemonGitRoute,
  getDesktopDaemonGitRoute,
} from './canopy-runtime/electron-daemon-git-access';
import {
  abortLifecycleGitWrites,
  desktopGitWriteDispatcher,
  settleDaemonGitWrites,
} from './canopy-runtime/electron-daemon-git-write-access';
import {
  registerDesktopDaemonBranchRenameRoute,
  settleDaemonBranchRenames,
} from './canopy-runtime/electron-daemon-branch-rename-access';
import { registerDesktopDaemonOperationListRoute } from './canopy-runtime/electron-daemon-operation-access';
import { registerDesktopDaemonPullRequestWriteRoute } from './canopy-runtime/electron-daemon-pull-request-write-access';
import {
  disposeElectronDaemonFiles,
  getDesktopDaemonFilesRoute,
} from './canopy-runtime/electron-daemon-files-access';
import {
  getDesktopDaemonEntryRoute,
  isDesktopDaemonFilesRouteTarget,
} from './canopy-runtime/electron-daemon-files-routes';
import { resolveTrustedRelaySurface } from './canopy-runtime/renderer-relay/trusted-surface';
import { bindLedgerToolsDispatcher } from './canopy-tools/ledger-tools-runtime';
import {
  handleProtocolArgv,
  handleProtocolUrl,
  notifyDeepLinkStartupUnlocked,
  queueWorkflowDraftOpen,
  queueNewBotSetupOpen,
  setBillingReturnSender,
  setDeepLinkSender,
  setWebLinkSender,
} from './deep-link/deep-link-service';
import {
  flushPendingOrgProjectDeepLink,
  handleOrgProjectDeepLink,
  setOrgProjectDeepLinkSender,
} from './deep-link/org-project-deep-link-host';
import { resolveDeepLinkSchemes } from './deep-link/deep-link-schemes';
import { registerAllIpcHandlers } from './ipc';
import { installCopilotVaultConnection } from './copilot/connection';
import { setApprovalOwnerResolver } from './ipc/approvals';
import { RENDERER_RELAY_GRANTS } from './ipc/canopy-core-relay';
import { installChildViewFocusRestore } from './lib/child-view-focus-restore';
import { pinIsolateSandboxedIframes } from './lib/chromium-feature-switches';
import { runStartupCrashDumpSweepWithDeps } from './observability/startup-crash-dump-sweep';
import { bindConfiguredPromptFilesystemDispatcher } from './lib/configured-prompt-resolution';
import {
  attachEditableContextMenu,
  attachEditableContextMenuToContents,
} from './lib/editable-context-menu';
import {
  isRecord,
  getErrorCode,
  getErrorSyscall,
} from './lib/error-properties';
import {
  attachLinkContextMenu,
  attachLinkContextMenuToContents,
  setLinkBrowserTargetAvailable,
} from './lib/link-context-menu';
import {
  createLinkContextMenuDeps,
  type LinkContextMenuDeps,
} from './lib/link-context-menu-deps';
import {
  drainMainProcessLogging,
  drainMainProcessLoggingBestEffort,
  initializeMainProcessLogging,
  logMainProcessError,
  logMainProcessInfo,
  logMainProcessWarn,
} from './lib/main-process-logging';
import { getOrgProjectMaterialization } from './lib/org-project-materialization';
import {
  CHILD_TOOL_LIVENESS_STAMP,
  readChildToolLivenessStamp,
} from '@canopy/agent-transcript';
import {
  APP_ADVISOR_RENDERER_PAGE,
  APP_ADVISOR_RENDERER_SEARCH,
  MAIN_WINDOW_RENDERER_PAGE,
  appAdvisorDevServerUrl,
} from './lib/renderer-pages';
import { configureLinuxSecureStorage } from './lib/secure-storage-policy';
import { configureLinuxDesktopIdentity } from './lib/linux-desktop-identity';
import { resolveAppIconPath } from './lib/app-icon-path';
import { isAllowedMainWindowFrameNavigation } from './lib/subframe-navigation-guard';
import {
  getUiAutomationWindowWebPreferences,
  shouldShowUiAutomationWindow,
} from './lib/ui-automation-window';
import {
  attachInputGuardsToContents,
  attachWindowInputGuards,
  installApplicationMenu,
} from './menu';
import { notifyCampaignClickStartupUnlocked } from './notifications/campaigns/click-router';
import { recordActivity } from './notifications/campaigns/journey-state';
import {
  initializeActivationJourney,
  shutdownActivationJourney,
} from './notifications/campaigns/wiring';
import { broadcastPipelineExecutionEvent } from './pipelines/pipeline-execution-event-broadcaster';
import { pauseAllActivePipelineExecutions } from './pipelines/pipeline-execution-registry';
import { checkpointPipelinesThroughLocalWorker } from './pipelines/pipeline-worker-dispatch';
import { startPipelineTransientRetries } from './pipelines/transient-retry-startup';
import { getLiveShare, initializeLiveShare, stopLiveShare } from './live-share';
import {
  flushRemoteWebPreviewConsent,
  getRemoteControlRuntime,
  initializeRemoteControl,
  onRemoteControlStateChanged,
  onRemoteInventorySyncSettingChanged,
} from './remote-control/electron-remote-control';
import {
  remoteBridgeControllerKind,
  remoteBridgeOwnerDevice,
  resolveRemoteBridgeSender,
} from './remote-control/host/bridge-window';
import {
  createElectronOriginStorageBridge,
  registerElectronRendererSchemeHandler,
  registerLiveShareMediaSchemeHandler,
  registerRendererSchemePrivileges,
} from './renderer-origin/electron-renderer-origin';
import { setRendererCodeCacheSchemeStatusSource } from './renderer-origin/renderer-code-cache-scheme-status';
import {
  createRendererOriginController,
  type RendererOriginDiagnostic,
} from './renderer-origin/renderer-origin-controller';
import {
  RENDERER_ORIGIN_RECORD_FILE,
  createFileRendererOriginRecordStore,
  type RendererOriginRecordStore,
} from './renderer-origin/renderer-origin-migration';
import { shutdownCloneJobs } from './services/clone-jobs-host';
import { installSplitLockKeyResolver } from './services/split-lock-keys';
import { beginDaemonOwnerQuit } from './canopy-runtime/electron-daemon-owner';
import { installSplitLockFencePublisher } from './canopy-runtime/daemon-split-lock-fences';
import { getForeignActivityCarryoverService } from './services/foreign-activity-carryover-service';
import {
  disposeLabsExperimentsService,
  getLabsExperimentsService,
  initializeLabsExperimentsService,
} from './services/labs-experiments-runtime';
import { startPersonalOrganizationUpgradeRecovery } from './services/personal-organization-upgrade-host';
import {
  flushResumeQueue,
  startResumeQueue,
  stopResumeQueue,
} from './services/resume-queue-host';
import { initializeSidebarItemGroups } from './services/sidebar-item-groups-service';
import {
  capturePreviousMainCrashes,
  createMainCrashDeliveryReceipts,
  createForeignCrashDumpFilter,
  flushDesktopInstrumentation,
} from '@canopy/desktop-instrumentation/electron/main';
import { reportMainAppError } from '@canopy/desktop-instrumentation/node';
import { getCanopyDataDir } from '@canopy/execution-engine/canopy-paths';
import { isGuestAccount } from '@canopy/desktop-shared/lib/guest-account';
import {
  appAdvisorWindowButtonPosition,
  macWindowButtonPosition,
} from '@canopy/desktop-shared/lib/titlebar-geometry';
import { chatStorageCommitTotal } from '@canopy/desktop-shared/node/chat-storage-activity';
import { getCodeGraphWorktreeLifecycle } from '@canopy/desktop-shared/node/code-graph/lifecycle';
import { installDesktopCodeGraphResources } from '@canopy/desktop-shared/node/code-graph/resources';
import { installWorkCountersQuery } from '@canopy/desktop-shared/node/work-counters';
import {
  prewarmLoginShellPath,
  setLoginShellProbe,
} from '@canopy/execution-engine/pipelines/config-paths';
import { createPortLoginShellProbe } from '@canopy/desktop-shared/node/execution-host/login-shell-probe';
import {
  isOllamaSupportedOnPlatform,
  isVoiceDictationPlatform,
  isVoiceSystemAccessPlatform,
} from '@canopy/desktop-shared/platform-capabilities';
import {
  APP_ADVISOR_FLOATING_DEFAULT_SIZE,
  APP_ADVISOR_PROJECT_ID,
  APPROVAL_MODES,
  CLIENT_FEATURE_FLAGS,
  IPC_CHANNELS,
  appAdvisorInitialLayoutArgument,
  appAdvisorWindowCommandKeepsShownBot,
  clampAppAdvisorFloatingSize,
  type AppAdvisorDockResult,
  type AppAdvisorFloatingSize,
  type AppAdvisorSelectChatCommand,
  type AppAdvisorSelectEntryCommand,
  type AppAdvisorNewEntryCommand,
  type AppAdvisorOpenArchivedOverviewCommand,
  type AppAdvisorWindowCloseResult,
  type AppAdvisorWindowCommand,
  type AppAdvisorWindowLayout,
  type AppAdvisorWindowOpenRequest,
  type AppAdvisorWindowState,
  type AutoArchiveNotification,
  type ChatWindowCommand,
  type NewBotSetupRequest,
  type PersistedPendingQuestion,
  type PreferencesData,
} from '@canopy/desktop-shared/types';
import { saveWindowStateWithWriter } from './lib/window-state-persistence';
import { saveAppAdvisorWindowStateWithWriter } from './lib/app-advisor-window-state-persistence';
import {
  isPanelAuxWindowFrameName,
  ORCHESTRATOR_LABEL,
} from '@canopy/protocol';
import { startDesktopInstrumentation as startDesktopInstrumentationWithDeps } from './lib/desktop-instrumentation-lifecycle';
import { shutdownLocalAccountProxyAtQuit } from './account-proxy/local-shutdown';
import {
  clearAiCreditsRoutingContextCache,
  clearAiCreditsRoutingModeCache,
  prewarmAiCreditsAvailability,
  prewarmAiCreditsRoutingMode,
} from './agents/ai-credits-routing';
import { shutdownClaudeProcessHost } from './agents/claude-process-host-runner';
import { shutdownProviderProcessHost } from './agent-runs/provider-process-host';
import {
  enableClaudeProcessPidPersistence,
  reapStaleClaudeProcesses,
} from './agents/claude-process-registry';
import { recordReapedClaudeProcessDiagnostic } from './agents/claude-process-diagnostics';
import {
  getCodexGatewayProxyService,
  setCodexGatewayProxyDiagnosticSink,
} from './agents/codex-gateway-proxy-service';
import { shutdownDelegationLifecycle } from '@canopy/core-runtime/node/agent/session';
import { startNativeAccountChangeTracking } from './agents/native-account-change';
import { startProviderUsageLock } from './agents/provider-usage-lock';
import {
  recordBotRunCleanQuit,
  restartPendingTasks,
  startAppBotRunUsageResume,
} from './pipelines/bot-run-usage-resume';
import { getRoutedSessionPressureSnapshot } from '@canopy/core-runtime/node/agent/session';
import {
  agentSessionRuntime,
  applyE2eIngestedLiveBackgroundTaskEvent,
  destroyAllSessions,
  hasAgentSessionRuntime,
  getChatTurnConcurrencySnapshot,
  getChildToolLiveness,
  getTurnLifecycleProducer,
  updateClaudeSessionIdleTimeoutMinutes,
} from '@canopy/core-runtime/node/agent/session';

import { gatewayCatalogDaemonRoute } from './models/daemon-model-gateway-catalog-route';
import {
  createAiGatewayModelCatalogFollower,
  type AiGatewayModelCatalogFollower,
} from './ai-gateway-models/follower';
import {
  setAiGatewayCatalogRetryHandler,
  setAiGatewayCatalogStatus,
} from './ai-gateway-models/status';
import { AppAdvisorViewHost } from './app-advisor/advisor-host';
import {
  appAdvisorCloseLeavesBubble,
  appAdvisorDockOnlyCloseRefusal,
  isAppAdvisorDockOnlyClose,
  appAdvisorPaintProbe,
  appAdvisorRequestedLayout,
  floatingAppAdvisorBounds,
  placeAppAdvisorView,
  resolveAppAdvisorWindowLayout,
  shouldRemakeAppAdvisorWindow,
} from './app-advisor/floating-layout';
import {
  APP_ADVISOR_CHATS_WAIT_MS,
  mayRemakeAppAdvisorWindow,
} from './app-advisor/window-remake';
import { projectChatsWork } from './canopy-runtime/chats-working';
import { getAppAdvisorWatcherService } from './app-advisor/watchers';
import { decideMainWindowOpenAction } from './lib/main-window-open-policy';
import { whenInitiatedPresentationReady } from './app-advisor/initiated-presentation-registration';
import {
  clearLatestAppAdvisorWindowSelection,
  getLatestAppAdvisorWindowUiState,
} from './app-advisor/window-ui-state';
import {
  APP_ADVISOR_SELECTION_COMMAND_TYPES,
  createLatestWindowSelection,
} from './app-advisor/latest-window-selection';
import {
  commandForSender,
  isPromptSenderGone,
} from './app-advisor/prompt-sender';
import { shutdownArchiveIoRunner } from './archive/desktop-archive-io-runner';
import { shutdownSignInRuns } from './sign-in-runs/sign-in-runs';
import {
  prewarmProviderNativeAuthStatus,
  shouldPrewarmCodexNativeAuthAtStartup,
  subscribeConfirmedProviderAuth,
} from './auth/provider-auth-state';
import { migrateAutomationRunArchive } from './automations/run-archive-migration';
import { startChatAutomationMigration } from './automations/chat-automation-migration';
import { getAutomationsService } from './automations/service';
import {
  openLinkInBuiltInBrowser,
  routeAppLink,
  routeSafeNavigation,
} from './browser/app-link-router';
import { getBrowserProfileService } from './browser/browser-profile-service';
import {
  buildTrustedRendererPages,
  decideMainWindowPermissionRequest,
} from './lib/window-permission-policy';
import { attachMainWindowStateTracking } from './lib/window-state-tracking';
import {
  getBrowserService,
  type BrowserViewPlacement,
} from './browser/browser-service';
import {
  getDefaultBrowserRegistrationService,
  initializeDefaultBrowserRegistrationService,
} from './browser/default-browser-registration';
import { getCanopyCloudBaseUrl } from './canopy-cloud/config';
import { subscribeSharedItemSubscriptionFlush } from './canopy-cloud/shared-item-subscriptions';
import { installTurnStateAudit } from './observability/turn-state-audit';
import { followDaemonChatTurnAudits } from './canopy-runtime/daemon-chat-turn-audit-route';
import { installTurnStateInvariantGuard } from './observability/turn-state-invariant-guard';
import { killAllBuilds } from './code-graph/build-runner';
import { getDesktopGenerationQueue } from './code-graph/merged-generation-queue';
import { shutdownCodeGraphFingerprintWorkers } from './code-graph/fingerprint-runner';
import { shutdownCodeGraphReadWorkers } from './code-graph/read-runner';
import {
  enableCodexAppServerPidPersistence,
  reapStaleCodexAppServerProcesses,
  terminateAllCodexAppServerProcesses,
} from './codex/app-server-process-registry';
import { collectDesktopCodexCapabilityGarbage } from './codex/capability-store';
import { cleanupGatewayCompatibleCodexCatalog } from './codex/gateway-model-catalog';
import {
  getCodexRuntimeService,
  shutdownCodexRuntimeService,
} from './codex/runtime-service';
import {
  registerCostRetentionGuard,
  scheduleCostIndexStartup,
} from './cost-index/bootstrap';
import { subscribeConfirmedCursorAccount } from './cursor/connection';
import {
  buildRendererDidFailLoadDiagnostic,
  classifyRendererConsoleMessage,
  formatRendererDidFailLoadErrorMessage,
} from './lib/renderer-lifecycle-diagnostics';
import {
  buildRendererProcessGoneDiagnostic,
  buildRendererReloadDiagnostic,
  buildRendererResponsivenessDiagnostic,
} from './lib/renderer-recovery-diagnostics';
import {
  disposeFeatureFlagService,
  getFeatureFlagService,
  initializeFeatureFlagService,
  installFeatureFlagRecoveryTriggers,
} from './feature-flags';
import { getLastBuiltFeatureFlagIdentity } from './feature-flags/context';
import { installChatLearningFlagSource } from './memory/local/transcript-learning-gate';
import { installBotMemoryFolderCommit } from './memory/local/bot-memory-folder-commit';
import { installOrchestratorPrimaryProvisioning } from './bots/orchestrator-primary';
import { subscribeTurnFeedbackFlush } from './feedback/turn-feedback-client';
import { getClaudeTerminalSessionService } from './integration/claude-terminal-session-service';
import { redeliverPendingAppAdvisorAskUserRequests } from './ipc/app-advisor';
import {
  nudgeCoworkWorkEntrySidebar,
  projectChatTabsMaterialization,
} from './ipc/chat-persistence';
import { shutdownCopilotConnections } from './ipc/copilot-connection';
import { shutdownCursorApprovalChecks } from './ipc/cursor-approval-check';
import { shutdownCursorConnections } from './ipc/cursor-connection';
import { disposeDesktopSessionSnapshotHandlers } from './ipc/desktop-session-snapshot';
import { releaseIdleSplitLocksForRendererLifecycle } from './ipc/github';
import { setModelHarnessAssignmentController } from './ipc/model-harness-assignments';
import { installClaudeModAdmissionHost } from './agents/claude-mod-admission-launch';
import { deliverWebLink } from './deep-link/web-link-delivery';
import { shutdownOpenCodeConnections } from './ipc/opencode-connection';
import { shutdownAntigravityRuntimeInstalls } from './ipc/antigravity-runtime';
import {
  reprobeAndApplyCanopyCloudEnforcedSettings,
  startModelGatewayCustodyKeyChangeBroadcasts,
  stopSettingsWriteRefreshRetries,
} from './ipc/settings';
import { cancelAllDiscoveries } from './ipc/worktree-discovery';
import { startLedgerHostResponder } from './ledger/core-ledger-adapter';
import { whenLedgerLifecycleIdle } from './ledger/lifecycle';
import {
  enqueueDesktopPendingTitle,
  shutdownDesktopPendingTitleOrchestrator,
  startDesktopPendingTitleOrchestrator,
} from './ledger/pending-titles';
import { setLedgerPendingTitleScheduler } from './ledger/service';
import {
  ledgerStorageWorkersStarted,
  shutdownLedgerStorageHost,
} from './ledger/storage-host';
import {
  setLedgerSyncEnabled,
  setLedgerSyncProhibitionHandler,
  stopLedgerSync,
} from './ledger/sync-host';
import {
  attachMemorySync,
  detachMemorySync,
} from './lib/daemon-memory-sync-route';
import {
  refreshAgentModelsAndPublish,
  refreshAgentModelsAtStartup,
} from './lib/agent-models';
import { incrementGuestSessionCountOnLaunchWithDeps } from './canopy-cloud/guest-session-count';
import { migrateAppAdvisorChatsToWorkEntries } from './lib/app-advisor-work-entry-migration';
import {
  initializeAppAdvisorWorkspace,
  loadAppAdvisorWorkspaceSettings,
  readAppAdvisorClaudeMd,
  saveAppAdvisorClaudeMd,
  saveAppAdvisorWorkspaceSettings,
} from './lib/app-advisor-workspace';
import {
  getCanopyReleaseFlavor,
  getRuntimeAppName,
  getRuntimeAppUserModelId,
} from './lib/app-identity';
import { migrateAppManagedChatWorkspaces } from './lib/app-managed-workspaces';
import { startArchivedContainerRetentionScheduler } from './lib/archived-container-retention';
import {
  readArchivedContainerManifest,
  withArchivedWorkspaceOperationLock,
} from './lib/archived-containers';
import {
  setAutoArchiveResultListener,
  startAutoArchiveScheduler,
  touchActiveAutoArchiveTargets,
} from './lib/auto-archive';
import { shutdownBackgroundHelperQueue } from './lib/background-helper-queue';
import { stopAllOutputPolling } from './lib/bg-output-poller';
import { scheduleMissingBundledBinaryReport } from './lib/bundled-binary-report';
import { loadCanopyCloudAccount } from './lib/canopy-cloud-account-store';
import { syncWorktreeChatBadgesFromWrite } from './lib/chat-badge-sync';
import { startChatStorageActivityDiagnostics } from './lib/chat-storage-activity-diagnostics';
import { setCodeGraphPreferences } from './lib/code-graph-availability';
import { shutdownCodeGraphBaseMaintenance } from './code-graph/base-maintenance-runs';
import { migrateStandaloneChatToCowork } from './lib/cowork-migration';
import { loadCoworkMigrationMapCache } from './lib/cowork-migration-map';
import { setAppAdvisorProjectAgentAccess } from './lib/app-advisor-project-agent-access';
import {
  applyOneWindowChoice,
  isOneWindowEnabled,
  onOneWindowEnabledChanged,
} from './lib/one-window-switch';
import { applyHostAuthorityGates } from './lib/preference-commit-effects';
import { subscribeHostAuthority } from './lib/preference-host-authority';
import {
  listWorkEntries,
  syncWorkEntrySummaryFromWrite,
} from './lib/cowork-work-entries';
import { migrateCoworkChatsToWorkEntries } from './lib/cowork-work-entry-migration';
import { migrateDefaultCoworkWorkspaceName } from './lib/default-cowork-workspace-name-migration';
import { removeSharedContainerLeftovers } from './lib/shared-container-leftover-cleanup';
import { startProviderAccountConnectTelemetry } from './lib/desktop-telemetry';
import { getGitHubBroker } from './lib/github-broker';
import { holdHooksForShutdown } from './lib/hook-runner';
import {
  recoverInterruptedWorkAtStartup,
  sweepInterruptedPipelinesAtStartup,
} from './lib/interrupted-work-recovery';
import { sweepOrphanedMacosWorktreeDirectories } from './lib/macos-worktree-directory-cleanup';
import { startMainEventLoopMonitor } from './lib/main-event-loop-monitor';
import { buildMainEventLoopStallDiagnostic } from './lib/main-event-loop-stall-diagnostic';
import {
  focusMainWindow,
  focusWindow,
  cancelDeferredPresentation,
  hasDeferredPresentation,
  isAppFrontmost,
  presentMainWindowForAgent,
  presentWhenForegroundAllowed,
  setMainWindowResolver,
} from './lib/main-window-focus';
import { setBotWindowResolver } from './lib/chat-window';
import {
  loadModelsFromPackageJson,
  refreshModelsForFeatureFlags,
  updateAiGatewayModelCatalog,
} from './lib/model-config';
import {
  consumeExternalOpenLoopGuard,
  isOpenExternallyClick,
  openExternalGuarded,
} from './lib/open-external';
import { installOrgDefaultCoworkProvisioning } from './lib/org-cowork-binding-deps';
import { updatePerformanceLimitsFromPreferences } from './lib/performance-limits';
import { installPostHogOperationCaptureGate } from './lib/posthog-operation-capture-gate';
import {
  nativeCrashAnnotation,
  observeNativeCrashPolicy,
} from './lib/native-crash-policy';
import {
  attachUsageDataPolicyToWorkspaceContext,
  initializeStartupUsageDataPolicy,
  installUsageDataPolicyFeatureFlagRefresh,
} from './lib/usage-data-policy-host';
import {
  capturePreferenceMigrationSnapshots,
  migrateApprovalDefaultsToFullAccess,
  migrateChatSummaryModelSelection,
  migrateClaudeWorkerModesToCanopy,
  migrateLocalMemoryDefaultOn,
  migrateLocalMemoryModelFromSummary,
  migrateSidebarManualSortDefault,
  migrateOpenAppLinksInBuiltInBrowserDefault,
  migrateSidebarMorePagesToMain,
  migrateSidebarRemoteControlVisible,
} from './lib/preferences-migrations';
import {
  deliverBillingReturnDeepLink,
  deliverDeepLink,
  deliverOrgProjectDeepLink,
} from './deep-link/deep-link-delivery';
import {
  arePreferencesUnconfirmed,
  flushPreferencesWrites,
  readPreferencesFile,
  readPreferencesFileDetailed,
  startPreferencesGenerationStamp,
  stopPreferencesGenerationStamp,
  updatePreferencesFile,
  writePreferencesFile,
} from './lib/preferences-store';
import { recordRealisticStartupPerformanceEvent } from './lib/realistic-startup-performance';
import {
  hostRendererInView,
  rendererContentsOf,
  type RendererSurfaceWindow,
} from './lib/renderer-surface';
import {
  collectPanelLayoutFlushTargets,
  flushRendererPanelLayouts,
  settlePanelLayoutsBeforeLeaving,
} from './lib/panel-layout-quit-flush';
import { stopAllRunningShellScripts } from './lib/script-runner';
import { stopAllRunChecks } from './app-advisor/run-check-runner';
import { recordRendererOriginDiagnostic as recordRendererOriginDiagnosticWithRecorder } from './renderer-origin/renderer-origin-diagnostics';
import { discardStaleSessionImportArtifacts } from './lib/session-import-artifacts-cleanup';
import {
  initializeSharedPlanStartup,
  stopAllPlanRealtimeSubscriptions,
} from './lib/shared-plan-sync';
import {
  beginSplitTemporaryWorkspaceShutdown,
  drainSplitTemporaryWorkspaceBackgroundPhases,
} from './lib/split-temporary-workspace';
import {
  applyUiZoomToWindow,
  registerUiZoomContents,
  registerUiZoomMinimumSize,
  registerUiZoomWindowButtons,
  scaledMinimumSize,
  uiScaleToZoomFactor,
  uiZoomWebPreferences,
} from './lib/ui-zoom';
import { validateId } from './lib/validation';
import { runRequestedW5Recovery } from './lib/w5-recovery-startup';
import { admitDesktopW5Host } from './lib/w5-host-admission';
import {
  disposeDaemonStartDiagnostics,
  runRoleOffMigrationProbe,
} from './canopy-runtime/electron-daemon-host';
import {
  cancelPendingW5FlipHandoff,
  disposeW5FlipHandoff,
  startW5FlipHandoff,
} from './canopy-runtime/w5-flip-handoff';
import {
  noteUpdateInstallQuit,
  stopOwnDaemonBeforeUpdateInstall,
  stopOwnedDaemonIfCleanupDidNot,
} from './canopy-runtime/own-daemon-update-stop';
import {
  ipcWindowLabel,
  registerIpcSurface,
  sendToWebContents,
} from './lib/web-contents-send';
import { primaryWindowFocus } from './lib/window-focus-recency';
import {
  getMainWindowStartupBackgroundColor,
  getNativeThemeSource,
  trackAppWindowBackground,
} from './lib/window-material';
import { sendToAllWindows, sendToWindowDetailed } from './lib/window-send';
import { broadcastCanopyCloudAccountChanges } from './canopy-cloud/account-change-broadcast';
import { subscribeCanopyCloudSessionStatus } from './canopy-cloud/session-status';
import { validateWindowBounds } from './lib/window-state';
import {
  APP_ADVISOR_MIN_SIZE,
  APP_ADVISOR_PAINT_WAIT_MS,
  DEFAULT_WINDOW_WIDTH,
  MAIN_WINDOW_MIN_SIZE,
  WORKTREE_BRANCH_ENROLLMENT_FALLBACK_MS,
  resolveWorkAreaForBounds,
} from './lib/window-layout-constants';
import { getWindowTitleBarOptions } from './lib/window-title-bar';
import {
  flushWorkspaceTargetTouches,
  touchWorkspaceTarget,
  touchWorkspaceTargetAfterCommit,
} from './lib/workspace-activity';
import { stopWorkspaceApprovalsManifestWatchers } from './lib/workspace-approvals-manifest';
import { getWorkspaceContextService } from './lib/workspace-context-service';
import { createStartupWindowWait } from './lib/startup-window-wait';
import { workspaceStartup } from './lib/workspace-startup';
import { isWorkspaceTargetRuntimeStartReserved } from './lib/workspace-target-exclusion';
import {
  startWorktreeBranchEnrollment,
  startWorktreeBranchObserver,
  stopWorktreeBranchWatchers,
} from './lib/worktree-branch-watcher';
import { stopWorktreesFileWatchers } from './lib/worktrees-file-watcher';
import {
  resolveAppActivationTarget,
  resolveTrayOpenTarget,
} from './lifecycle/app-activation';
import {
  createAppActivationWindowHelpers,
  reportMainWindowRecreationFailure,
} from './lifecycle/app-activation-window-helpers';
import {
  destroyBackgroundTray,
  isActivationJourneyEnabled,
  isCloseToTrayEnabled,
  setCloseToTrayPreference,
  setTrayOptions,
  shouldQuitOnAllWindowsClosed,
  syncActivationTray,
} from './lifecycle/background-presence';
import {
  drainChatStateThenShutdown,
  settleQueuedChatCommands,
} from './lifecycle/chat-state-quit-drain';
import { QuitPreparation } from './lifecycle/quit-preparation';
import { maybeDiscloseCloseToTray } from './lifecycle/close-to-tray-disclosure';
import {
  disposeGlobalFocusShortcutService,
  getGlobalFocusShortcutService,
  initializeGlobalFocusShortcutService,
} from './lifecycle/global-focus-shortcut';
import { initializeLaunchAtLoginService } from './lifecycle/launch-at-login';
import { stopLinuxCrashpadHandlers } from './lifecycle/linux-crashpad-cleanup';
import { createMainWindowRecreation } from './lifecycle/main-window-recreation';
import {
  DrainedProcessExitGuard,
  handleRepeatedQuitEvent,
  RuntimeCleanupStages,
  settleBestEffortCleanup,
  type RuntimeCleanupDiagnostic,
} from './lifecycle/runtime-cleanup';
import { buildShutdownCleanupError } from './lifecycle/runtime-cleanup-errors';
import { createUnsavedCloseGuard } from './lifecycle/unsaved-close-guard';
import { exitWhenWindowsSessionEnds } from './lifecycle/windows-session-end';
import { getMcpHttpProxyService } from './mcp/http-proxy-service';
import { startCuratedMcpRefresh } from './mcp/refresh-scheduler';
import { flushPendingUsage as flushPendingLocalMemoryUsage } from './memory/local/usage';
import {
  broadcastModelRegistryUpdated,
  initializeModelHarnessRegistry,
  modelHarnessAssignmentController,
  refreshModelHarnessAssignments,
} from './models/model-registry';
import { requestActivationRecompute } from './notifications/campaigns/scheduler';
import {
  getObservabilityService,
  initializeObservabilityService,
} from './observability';
import { createCrashDumpClassificationRecorder } from './observability/crash-dump-filter-diagnostics';
import { sweepStartupCrashDumps } from './observability/crash-dump-sweep';
import { getExecutionObservabilityIngest } from './observability/ingest';
import { reportContainedFailure } from './observability/contained-failure-reporter';
import {
  formatUnknownError,
  recordMainProcessError,
} from './observability/main-process-errors';
import { getOllamaService } from './ollama';
import {
  decidePanelAuxWindowOpen,
  hardenPanelAuxWindow,
} from './panels/aux-window-service';
import {
  decideOverlayLayerWindowOpen,
  OverlayLayerHost,
} from './overlay-layer/overlay-layer-host';
import { panelLayoutPersistenceStore } from './panels/persistence';
import {
  registerExecutionHandlers,
  registerPipelineHandlers,
} from './pipelines';
import { getPipelineAdvisorService } from './pipelines/pipeline-advisor';
import { shutdownPipelineProcessHost } from './pipelines/process-host-runner';
import { getExecutionHostPort } from './execution-host/utility-process-host';
import { registerPluginHandlers } from './plugins';
import { shutdownCodexPluginMaterializationWorker } from './plugins/codex-plugin-materialization-runner';
import { startProviderPluginBackfill } from './plugins/provider-plugin-backfill';
import { startCloudReachBack } from './mcp/cloud-reach-back/start';
import { getWakeLockService } from './power/wake-lock-service';
import { installExecutionAccountingHost } from './execution-accounting';
import {
  configureMemoryDiagnostics,
  getMemoryDiagnosticsService,
} from './memory-diagnostics';
import { collectMemoryDiagnosticsRendererTargets } from './memory-diagnostics/app-renderer-targets';
import {
  disposeResourceMonitorService,
  initializeResourceMonitorService,
} from './resource-monitor';
import { getAttentionTracker } from './services/attention-tracker';
import { getBackgroundExecutionContextRebinder } from './services/background-execution-rebinding';
import {
  getAdmittedChatStateService,
  getChatStateService,
} from './services/chat-state-service';
import { getDesktopInventorySyncService } from './services/desktop-inventory-sync-service';
import { startOnboardingProfileSync } from './services/onboarding-profile-sync-service';
import {
  startLocalModelGatewayMigration,
  startLocalModelGatewayPolicySync,
} from './services/local-model-gateway-migration';
import {
  startOrgEnforcedSettingsSync,
  stopOrgEnforcedSettingsSync,
} from './services/org-enforced-settings';
import { startModelGatewayStaleKeyCleanup } from './lib/model-gateway-stale-key-cleanup';
import { startOrgProjectAutoConversion } from './services/org-project-auto-conversion-host';
import { getOrgProjectCatalogService } from './services/org-project-catalog-service';
import { buildChildProcessGoneDiagnostic } from './observability/child-process-gone-diagnostic';
import { installOrgProjectSnapshotInvalidation } from './services/org-project-snapshot-invalidation';
import {
  startPersonalCatalogSync,
  stopPersonalCatalogSync,
} from './services/personal-catalog-sync-host';
import {
  startCloudProjectBinding,
  stopCloudProjectBinding,
} from './cloud-projects/cloud-project-binding-host';
import {
  startCloudProjectSetupSweep,
  stopCloudProjectSetupSweep,
} from './cloud-projects/project-setup-host';
import { startProductionUsageAnalyticsOptOutPing } from './usage-analytics-optout/host';
import {
  disposeProductActivityReporter,
  initializeProductActivityReporter,
} from './services/product-activity-reporter';
import { getSharedRunAutoUpdater } from './services/shared-run-auto-updater';
import { getSharedRunCommentRelay } from './services/shared-run-comment-relay';
import {
  applyInventorySyncGate,
  applyInventorySyncSettingChange,
  inventorySyncDeleteHooks,
} from './services/inventory-sync-gate';
import {
  getTelemetrySyncService,
  initializeTelemetrySyncService,
  setTelemetryRelayDeviceIdSource,
  setTelemetryTurnWakeSource,
} from './services/telemetry-sync-service';
import { handleChatTabsWritten } from './services/worktree-runtime-status-service';
import {
  initializeSuggestionsGate,
  stopSuggestionsGateHydration,
} from './lib/suggestions-preferences';
import {
  startSkillSuggestions,
  stopSkillSuggestions,
} from './skill-suggestions';
import { registerSkillHandlers } from './skills';
import { scheduleDeferredStartupBackgroundTasks } from './startup-background-tasks';
import {
  terminalPersistenceStore,
  terminalWorktreeExists,
} from './terminal/persistence';
import { getElectronDaemonHealth } from './canopy-runtime/electron-daemon-health';
import { workerTerminal } from './terminal/worker-terminal';
import {
  startUpdater,
  stopUpdater,
  reportWorkflowDirtyState,
  installsUpdateOnQuit,
  isInstalledUpdateRelaunchReady,
} from './updater';
import { createInstalledUpdateNotifier } from './updater/installed-update-notification';
import { linuxUpdateCopy } from '@canopy/desktop-shared/lib/linux-update-copy';
import {
  closeOsNotification,
  showOsNotification,
} from './ipc/os-notifications';
import {
  createTerminalTransactionTracker,
  type TerminalTransactionTracker,
} from './updater/terminal-transactions';
import { getVoiceService } from './voice/service';
import {
  hasRegisteredSqliteStores,
  shutdownRegisteredStores,
} from '@canopy/core-runtime/node/sqlite-store/shutdown';
import { shutdownW5CommitLogHost } from './w5-commit-log/commit-log-host';
import { recordDesktopInstanceEvent } from './lifecycle/desktop-instance-diagnostics';
import {
  getAgentObservabilityAuditDir,
  getAgentObservabilitySnapshotPath,
  installDesktopWorktreeRowSource,
} from './lib/paths';
import type { W5StoreArmHandle } from './e2e-fixtures/w5-daemon-record-store-arm';
import {
  primeLocalOnlyEgressHostCaches,
  registerLocalOnlyEgressHostSources,
} from './local-only/egress-host-sources';
import { drainEgressLog } from './local-only/egress-log';
import {
  startTerminalBrowserRouting,
  stopTerminalBrowserRouting,
} from './terminal-browser';

registerLocalOnlyEgressHostSources();

const hasSingleInstanceLock = __CANOPY_E2E__ || app.requestSingleInstanceLock();
recordDesktopInstanceEvent({
  event: hasSingleInstanceLock ? 'owner-acquired' : 'contender-rejected',
});

if (hasSingleInstanceLock) {
  configureLinuxDesktopIdentity(app);
  initializeMainProcessLogging();
  installDesktopCodeGraphResources();
  installSplitLockKeyResolver();
  installSplitLockFencePublisher();

  installCoreChatProjections({
    touchTargetAfterCommit: (projectId, worktreeId) =>
      touchWorkspaceTargetAfterCommit(projectId, worktreeId),
    steps: {
      syncBadges: syncWorktreeChatBadgesFromWrite,
      syncWorkEntrySummary: syncWorkEntrySummaryFromWrite,
      logRetry: logMainProcessWarn,
      publishRuntimeStatus: handleChatTabsWritten,
      publishScope: (projectId, worktreeId, data, delta) =>
        projectChatTabsMaterialization(
          () => mainWindow,
          projectId,
          worktreeId,
          data,
          delta,
        ),
      nudgeSummary: (projectId) =>
        nudgeCoworkWorkEntrySidebar(() => mainWindow, projectId),
    },
  });

  registerCostRetentionGuard();
}

let mainWindow: BrowserWindow | null = null;
let mainWindowRendererReady = false;
let mainWindowPageDown = false;
let appAdvisorDockAwaitingReport = false;

function linkContextMenuDeps(contents: WebContents): LinkContextMenuDeps {
  return createLinkContextMenuDeps(contents, {
    getMainWindowContents: () => mainWindow?.webContents ?? null,
    isMainWindowRendererReady: () => mainWindowRendererReady,
    ipcWindowLabel,
    openLinkInBuiltInBrowser,
    openExternalGuarded,
  });
}
let pendingAutoArchiveNotifications: AutoArchiveNotification[] = [];
let appAdvisorWindow: BrowserWindow | null = null;
let appAdvisorViewContents: WebContents | null = null;
let appAdvisorView: WebContentsView | null = null;
let appAdvisorHost: AppAdvisorViewHost<WebContentsView, BrowserWindow> | null =
  null;
const overlayLayerHost = new OverlayLayerHost({
  routeAppLink: (url): Promise<unknown> =>
    routeSafeNavigation({
      url,
      sender: mainWindowRendererReady
        ? (mainWindow?.webContents ?? null)
        : null,
      source: 'app-link',
    }),
  onLayerAttached: (window): void => {
    appAdvisorHost?.raise(window);
  },
});
let appAdvisorPanelZoom = 1;
let appAdvisorFloatingSize: AppAdvisorFloatingSize =
  APP_ADVISOR_FLOATING_DEFAULT_SIZE;
let windowStateSaveTimeout: ReturnType<typeof setTimeout> | null = null;
let appAdvisorWindowStateSaveTimeout: ReturnType<typeof setTimeout> | null =
  null;
let pendingAppAdvisorWindowCommands: AppAdvisorWindowCommand[] = [];
let appAdvisorWindowCreating: Promise<BrowserWindow> | null = null;
let appAdvisorMinimized = false;
let appAdvisorWindowReady = false;
let rendererRecoveryReloadPending = false;
let appAdvisorRendererRecoveryReloadPending = false;

function workAreaForBounds(
  bounds: Electron.Rectangle | null,
): Electron.Rectangle {
  return resolveWorkAreaForBounds(bounds, screen);
}
let appIsQuitting = false;
const unsavedCloseGuard = createUnsavedCloseGuard({
  onDirtyChange: (): void => reportWorkflowDirtyState(),
  revealWindow: (): void => {
    focusMainWindow({ steal: true, moveTop: true });
  },
  sendRequest: (request): boolean => {
    const window = mainWindow;
    if (!window || window.isDestroyed() || window.webContents.isDestroyed()) {
      return false;
    }
    sendToWebContents(
      window.webContents,
      IPC_CHANNELS.appWindowConfirmClose,
      request,
    );
    return true;
  },
});
let stopLiveArtifactsOnQuit: (() => void) | null = null;
let runtimeCleanupPromise: Promise<void> | null = null;
let packageTransactionTracker: TerminalTransactionTracker | null = null;
let drainedProcessExitGuard: DrainedProcessExitGuard | null = null;
let desktopCanopyRuntime: DesktopCanopyDispatcher | null = null;
let closeChatStatePush: (() => void) | null = null;
let closeCanopyCloudSessionStatusPush: (() => void) | null = null;
let w5StoreArm: W5StoreArmHandle | null = null;
const DESKTOP_CANOPY_RUNTIME_SHUTDOWN_TIMEOUT_MS = 750;
const LEDGER_LIFECYCLE_DRAIN_TIMEOUT_MS = 2_000;
let signalExitStarted = false;
let installingUpdate = false;
let cancelStartupBackgroundTasks: (() => void) | null = null;
let stopMainEventLoopMonitor: (() => void) | null = null;
let stopChatStorageActivityDiagnostics:
  | ((options?: { flush?: boolean }) => void)
  | null = null;
let uninstallFeatureFlagRecoveryTriggers: (() => void) | null = null;
let stopDaemonChatTurnAudits: (() => void) | null = null;
let disposeTurnFeedbackFlush: (() => void) | null = null;
let disposeSharedItemSubscriptionFlush: (() => void) | null = null;
let stopArchivedContainerRetention: (() => void) | null = null;
let stopSlackInterestProfileSync: (() => void) | null = null;
let workEntryAutoDeleteScheduler: ReturnType<
  typeof startWorkEntryAutoDeleteScheduler
> | null = null;
let autoArchiveScheduler: ReturnType<typeof startAutoArchiveScheduler> | null =
  null;
let disposeCuratedMcpRefresh: (() => void) | null = null;
let disposeOnboardingProfileSync: (() => void) | null = null;
let disposeLocalModelGatewayPolicySync: (() => void) | null = null;
let disposeModelGatewayStaleKeyCleanup: (() => void) | null = null;
let disposeModelGatewayCustodyKeyChangeBroadcasts: (() => void) | null = null;
let disposeLocalModelGatewayMigration: (() => void) | null = null;
let usageAnalyticsOptOutPing: ReturnType<
  typeof startProductionUsageAnalyticsOptOutPing
> | null = null;
let childToolsSettlement: ReturnType<
  ReturnType<typeof agentSessionRuntime>['startChildToolsSettlement']
> | null = null;
let disposeProviderPluginBackfill: (() => void) | null = null;
let disposeCloudReachBack: (() => void) | null = null;
let disposeNativeAccountChangeTracking: (() => void) | null = null;
let disposeProviderUsageLock: (() => void) | null = null;
let disposeBotRunUsageResume: (() => void) | null = null;
let disposeBotTriggerDelivery: (() => void) | null = null;
let disposeBotUsageEvents: (() => void) | null = null;
let disposeGmailTriggerPoller: (() => void) | null = null;
let disposeBotHeldStarts: (() => void) | null = null;
let disposeBotTriggerReplies: (() => void) | null = null;
let disposeProviderAccountConnectTelemetry: (() => void) | null = null;
let aiGatewayModelCatalogService: AiGatewayModelCatalogFollower | null = null;
let startupUnlocked = false;
const recordCrashDumpClassification = createCrashDumpClassificationRecorder(
  (diagnostic): void =>
    getExecutionObservabilityIngest().recordAppDiagnostic(diagnostic),
);

const E2E_CHAT_EVENT_INGESTOR_KEY = '__CANOPY_E2E_INGEST_CHAT_EVENT__';
const E2E_PENDING_QUESTION_UPSERTER_KEY =
  '__CANOPY_E2E_UPSERT_PENDING_QUESTION__';
const E2E_CLAUDE_QUERY_PRELUDE_KEY = '__CANOPY_E2E_CLAUDE_QUERY_PRELUDE__';
const E2E_PROVIDER_EVENT_PRESSURE_CHANNEL =
  '__CANOPY_E2E_PROVIDER_EVENT_PRESSURE__';

interface E2eChatEventPayload {
  projectId: string;
  worktreeId: string;
  chatId: string;
  data: unknown;
  providerType?: 'claude' | 'codex' | 'ollama';
  turnUserMessageId?: string;
}

async function installE2eChatEventIngestor(): Promise<void> {
  if (!__CANOPY_E2E__) return;
  const {
    captureBrowserBoundary,
    observeBrowserCreate,
    observeProfileOperations,
  } = await import('./lib/e2e-profile-operation-diagnostics');
  const {
    addLedgerEntryForE2e,
    handBackLedgerEntryForE2e,
    pausePipelineAgentForE2e,
    resumePipelineExecutionForE2e,
    updateLedgerEntryForE2e,
  } = await import('./ledger/e2e-ledger-seeder');
  const {
    armE2eClaudeQueryPrelude,
    readE2eClaudeQueryPreludeState,
    resetE2eClaudeQueryPreludes,
  } = await import('./lib/e2e-claude-query-prelude');
  Object.defineProperty(globalThis, '__CANOPY_E2E_FLUSH_OBSERVABILITY__', {
    configurable: true,
    value: async (): Promise<Readonly<Record<string, string>>> => {
      await getObservabilityService().flush();
      return {
        audit: getAgentObservabilityAuditDir(),
        observability: dirname(getAgentObservabilitySnapshotPath()),
      };
    },
  });
  Object.defineProperty(globalThis, '__CANOPY_E2E_DELIVER_WATCHER_MESSAGE__', {
    configurable: true,
    value: (
      delivery: WatcherChatDelivery,
    ): Promise<WatcherChatDeliveryOutcome> =>
      deliverWatcherMessageToChat(delivery),
  });
  Object.defineProperty(globalThis, '__CANOPY_E2E_PREVIEW_VISUAL__', {
    configurable: true,
    value: async (input: {
      kind: 'preview' | 'measure' | 'count';
      html?: string;
      width?: number;
      widths?: number[];
      maxHeight?: number;
      appearance?: 'light' | 'dark';
      imageBudgetBytes?: number;
    }): Promise<unknown> => {
      const { getVisualPreviewService, getVisualPreviewWindowCount } =
        await import('./browser/visual-preview-service');
      if (input.kind === 'count')
        return { liveWindows: getVisualPreviewWindowCount() };
      const prepared = { html: input.html ?? '', unresolvedImagePaths: [] };
      if (input.kind === 'measure') {
        return getVisualPreviewService().measure({
          prepared,
          widths: input.widths ?? [360, 520, 720, 960],
          maxHeight: input.maxHeight ?? 2000,
          appearance: input.appearance,
          deadlineMs: 3000,
        });
      }
      const result = await getVisualPreviewService().preview({
        prepared,
        width: input.width ?? 720,
        appearance: input.appearance,
        imageBudgetBytes: input.imageBudgetBytes ?? 256 * 1024,
      });
      return { ...result, liveWindows: getVisualPreviewWindowCount() };
    },
  });
  ipcMain.removeHandler(E2E_PROVIDER_EVENT_PRESSURE_CHANNEL);
  ipcMain.handle(
    E2E_PROVIDER_EVENT_PRESSURE_CHANNEL,
    (
      _event,
      target: unknown,
    ): ReturnType<typeof getRoutedSessionPressureSnapshot> => {
      if (
        !target ||
        typeof target !== 'object' ||
        !('projectId' in target) ||
        typeof target.projectId !== 'string' ||
        !('worktreeId' in target) ||
        typeof target.worktreeId !== 'string' ||
        !('chatId' in target) ||
        typeof target.chatId !== 'string'
      ) {
        throw new Error('Invalid provider event pressure scope');
      }
      return getRoutedSessionPressureSnapshot({
        projectId: target.projectId,
        worktreeId: target.worktreeId,
        chatId: target.chatId,
      });
    },
  );
  ipcMain.removeHandler('canopy:e2e:liveness-ping');
  ipcMain.handle('canopy:e2e:liveness-ping', (): void => undefined);
  Object.defineProperty(globalThis, '__CANOPY_E2E_HOLD_CHAT_TURN__', {
    configurable: true,
    value: async (target: {
      projectId: string;
      worktreeId: string;
      chatId: string;
      turnUserMessageId: string;
    }): Promise<void> => {
      const { getChatQueueService, isMainChatQueueAdmitted } =
        await import('./services/chat-queue-service');
      if (!isMainChatQueueAdmitted()) return;
      const queue = getChatQueueService();
      queue.invalidatePendingInputOperations(target);
      queue.confirmTurnRevived(target, target.turnUserMessageId);
    },
  });
  Object.defineProperty(globalThis, '__CANOPY_E2E_PUBLISH_TURN_LIFECYCLE__', {
    configurable: true,
    value: async (input: {
      projectId: string;
      worktreeId: string;
      chatId: string;
      turnUserMessageId: string;
      phase: 'start' | 'end';
      outcome?: 'completed' | 'failed';
      atMs?: number;
      providerType?: TurnLifecycleProvider;
    }): Promise<void> => {
      const { setE2eInjectedTurnLive } =
        await import('./lib/e2e-injected-turns');
      setE2eInjectedTurnLive(input, input.phase === 'start');
      const producer = getTurnLifecycleProducer(
        input.providerType ?? 'claude',
        {
          projectId: input.projectId,
          worktreeId: input.worktreeId,
          chatId: input.chatId,
        },
      );
      const binding = {
        turnId: `e2e-turn:${input.turnUserMessageId}`,
        origin: 'user',
        binding: 'bound',
        submissionIds: [],
        userMessageIds: [input.turnUserMessageId],
        providerUserMessageUuids: [],
      } satisfies TurnBinding;
      if (input.phase === 'start')
        producer.turnStarted({
          ...binding,
          phase: 'start',
          startedAtMs: input.atMs ?? Date.now(),
        });
      else
        producer.turnEnded({
          ...binding,
          endedAtMs: input.atMs ?? Date.now(),
          outcome: input.outcome ?? 'completed',
          source: 'result',
        });
    },
  });
  Object.defineProperty(globalThis, '__CANOPY_E2E_INGEST_PIPELINE_EVENT__', {
    configurable: true,
    value: broadcastPipelineExecutionEvent,
  });
  const { AsyncResource } = process.getBuiltinModule('async_hooks');
  Object.defineProperty(globalThis, '__CANOPY_E2E_BROWSER_DOWNLOADS__', {
    configurable: true,
    value: () => getBrowserService()?.downloads.listActive() ?? [],
  });
  let createDiagnostics: ReturnType<typeof observeBrowserCreate> | undefined;
  let createDiagnosticToken: string | undefined;
  let createDiagnosticScope:
    | { projectId: string; worktreeId: string }
    | undefined;
  let operationDiagnostics:
    | ReturnType<typeof observeProfileOperations>
    | undefined;
  Object.defineProperty(
    globalThis,
    '__CANOPY_E2E_PROFILE_OPERATION_DIAGNOSTICS__',
    {
      configurable: true,
      value: (input: {
        kind:
          | 'arm'
          | 'snapshot'
          | 'release'
          | 'arm-create'
          | 'browser-snapshot'
          | 'release-create';
        scope?: {
          projectId: string;
          worktreeId: string;
          browserId?: string;
          url?: string;
        };
        deadline?: number;
        observerToken?: string;
        profileId: string;
        storageGeneration: number;
        clear?: boolean;
      }) => {
        if (
          input.kind === 'arm-create' ||
          input.kind === 'browser-snapshot' ||
          input.kind === 'release-create'
        ) {
          const scope = input.scope;
          if (
            !scope ||
            ![scope.projectId, scope.worktreeId].every((value) =>
              /^[a-z0-9-]{1,128}$/i.test(value),
            )
          )
            throw new Error('Captured synthetic scope required.');
          if (
            input.kind !== 'release-create' &&
            (typeof input.deadline !== 'number' ||
              !Number.isFinite(input.deadline) ||
              Date.now() > input.deadline)
          )
            return {
              status: 'unavailable',
              reason: 'expired-diagnostic-request',
            };
          if (input.kind === 'arm-create') {
            if (
              typeof input.observerToken !== 'string' ||
              !/^[0-9a-f-]{36}$/i.test(input.observerToken)
            )
              throw new Error(
                'A captured diagnostic observer token is required.',
              );
            if (
              createDiagnostics?.snapshot().active ||
              operationDiagnostics?.snapshot().active ||
              profileReviewFixture ||
              browserRestoreBarrier
            )
              throw new Error(
                'A conflicting profile fixture is already armed.',
              );
            const service = getBrowserService();
            if (!service) throw new Error('Browser service is unavailable.');
            createDiagnostics = observeBrowserCreate(service, scope);
            createDiagnosticToken = input.observerToken;
            createDiagnosticScope = {
              projectId: scope.projectId,
              worktreeId: scope.worktreeId,
            };
          }
          const matches =
            createDiagnosticToken !== undefined &&
            createDiagnosticToken === input.observerToken &&
            createDiagnosticScope?.projectId === scope.projectId &&
            createDiagnosticScope?.worktreeId === scope.worktreeId;
          if (input.kind === 'release-create') {
            if (!matches)
              return {
                status: 'unavailable',
                reason: 'observer-scope-mismatch',
              };
            createDiagnostics?.release();
            return createDiagnostics?.snapshot();
          }
          return {
            receipt: matches
              ? createDiagnostics?.snapshot()
              : { status: 'not-armed' },
            ...captureBrowserBoundary(
              getBrowserService(),
              BrowserWindow.getAllWindows(),
              scope,
            ),
          };
        }
        if (input.kind === 'arm') {
          if (
            operationDiagnostics?.snapshot().active ||
            profileReviewFixture ||
            browserRestoreBarrier
          )
            throw new Error('A conflicting profile fixture is already armed.');
          if (
            !/^[0-9a-f-]{36}$/i.test(input.profileId) ||
            !Number.isSafeInteger(input.storageGeneration) ||
            input.storageGeneration < 1
          )
            throw new Error(
              'A captured synthetic profile and generation are required.',
            );
          const service = getBrowserService();
          if (!service) throw new Error('Browser service is unavailable.');
          operationDiagnostics = observeProfileOperations(
            service.profileData,
            input.profileId,
            input.storageGeneration,
            input.clear === true,
          );
        } else if (input.kind !== 'snapshot' && input.kind !== 'release') {
          throw new Error('Invalid profile diagnostic operation.');
        }
        if (!operationDiagnostics) return { active: false, stage: 'not-armed' };
        const snapshot = operationDiagnostics.snapshot();
        if (
          snapshot.profileId !== input.profileId ||
          snapshot.storageGeneration !== input.storageGeneration
        )
          throw new Error(
            'The observer belongs to another profile generation.',
          );
        if (input.kind === 'release') operationDiagnostics.release();
        return operationDiagnostics.snapshot();
      },
    },
  );
  let profileReviewLastFailure: string | undefined;
  let profileReviewFixture:
    | { profileId: string; entered: boolean; release: () => void }
    | undefined;
  Object.defineProperty(globalThis, '__CANOPY_E2E_PROFILE_REVIEW_FIXTURE__', {
    configurable: true,
    value: (input: {
      kind: 'delay-preview' | 'fail-reset-rebind' | 'status' | 'release';
      profileId: string;
    }): { armed: boolean; entered: boolean } => {
      if (input.kind === 'status' || input.kind === 'release') {
        const fixture = profileReviewFixture;
        if (!fixture)
          return {
            armed: false,
            entered: profileReviewLastFailure === input.profileId,
          };
        if (fixture.profileId !== input.profileId)
          throw new Error(
            'The profile review fixture belongs to another profile.',
          );
        if (input.kind === 'release') fixture.release();
        return { armed: input.kind !== 'release', entered: fixture.entered };
      }
      if (input.kind !== 'delay-preview' && input.kind !== 'fail-reset-rebind')
        throw new Error('Invalid profile review fixture operation.');
      if (
        profileReviewFixture ||
        operationDiagnostics?.snapshot().active ||
        !input.profileId
      )
        throw new Error(
          'A single captured profile is required for the review fixture.',
        );
      const service = getBrowserService();
      if (!service) throw new Error('Browser service is unavailable.');
      const method =
        input.kind === 'delay-preview' ? 'profileUsage' : 'rebindProfileViews';
      const descriptor = Object.getOwnPropertyDescriptor(service, method);
      let unblock = (): void => undefined;
      const gate = new Promise<void>((resolve) => {
        unblock = resolve;
      });
      let released = false;
      const fixture = {
        profileId: input.profileId,
        entered: false,
        release: (): void => {
          if (released) return;
          released = true;
          clearTimeout(timer);
          if (descriptor) Object.defineProperty(service, method, descriptor);
          else Reflect.deleteProperty(service, method);
          if (profileReviewFixture === fixture)
            profileReviewFixture = undefined;
          unblock();
        },
      };
      profileReviewLastFailure = undefined;
      profileReviewFixture = fixture;
      const timer = setTimeout(fixture.release, 30_000);
      timer.unref();
      if (input.kind === 'delay-preview') {
        const original = service.profileUsage.bind(service);
        service.profileUsage = async (
          profileId,
        ): Promise<Awaited<ReturnType<typeof original>>> => {
          const result = await original(profileId);
          if (released || fixture.entered || profileId !== fixture.profileId)
            return result;
          fixture.entered = true;
          try {
            await gate;
            return result;
          } finally {
            fixture.release();
          }
        };
      } else {
        const original = service.rebindProfileViews.bind(service);
        service.rebindProfileViews = async (
          preview,
          generation,
        ): Promise<void> => {
          if (
            released ||
            preview.profileId !== fixture.profileId ||
            preview.operation.kind !== 'reset' ||
            generation !== preview.storageGeneration + 1
          )
            return original(preview, generation);
          fixture.entered = true;
          profileReviewLastFailure = fixture.profileId;
          fixture.release();
          throw new Error('Injected post-commit profile reset rebind failure');
        };
      }
      return { armed: true, entered: false };
    },
  });
  let browserRestoreBarrier:
    | { profileId: string; entered: boolean; release: () => void }
    | undefined;
  Object.defineProperty(globalThis, '__CANOPY_E2E_BROWSER_RESTORE_BARRIER__', {
    configurable: true,
    value: (input: {
      kind: 'arm' | 'status' | 'release';
      profileId: string;
    }): { armed: boolean; entered: boolean } => {
      if (input.kind === 'arm') {
        if (browserRestoreBarrier || operationDiagnostics?.snapshot().active)
          throw new Error('A browser restoration fixture is already armed.');
        if (!input.profileId)
          throw new Error('A browser restoration fixture profile is required.');
        const service = getBrowserService();
        if (!service) throw new Error('Browser service is unavailable.');
        const original = service.resumeProfileViews.bind(service);
        const descriptor = Object.getOwnPropertyDescriptor(
          service,
          'resumeProfileViews',
        );
        let unblock = (): void => undefined;
        const gate = new Promise<void>((resolve) => {
          unblock = resolve;
        });
        let released = false;
        const barrier = {
          profileId: input.profileId,
          entered: false,
          release: (): void => {
            if (released) return;
            released = true;
            try {
              if (descriptor)
                Object.defineProperty(
                  service,
                  'resumeProfileViews',
                  descriptor,
                );
              else Reflect.deleteProperty(service, 'resumeProfileViews');
            } finally {
              if (browserRestoreBarrier === barrier)
                browserRestoreBarrier = undefined;
              unblock();
            }
          },
        };
        browserRestoreBarrier = barrier;
        service.resumeProfileViews = async function (
          ...args: Parameters<typeof original>
        ): Promise<void> {
          if (
            !args[0].some(
              (tab) =>
                tab.snapshot.profile?.resolvedProfileId === barrier.profileId,
            )
          )
            return original(...args);
          barrier.entered = true;
          try {
            await gate;
            await original(...args);
          } finally {
            barrier.release();
          }
        };
        return { armed: true, entered: false };
      }
      const barrier = browserRestoreBarrier;
      if (!barrier) return { armed: false, entered: false };
      if (barrier.profileId !== input.profileId)
        throw new Error(
          'The browser restoration fixture belongs to another profile.',
        );
      if (input.kind === 'release') {
        barrier.release();
        return { armed: false, entered: barrier.entered };
      }
      if (input.kind !== 'status')
        throw new Error('Invalid browser restoration fixture operation.');
      return { armed: true, entered: barrier.entered };
    },
  });
  let browserCreateGate: { entered: number; release: () => void } | undefined;
  Object.defineProperty(globalThis, '__CANOPY_E2E_BROWSER_CREATE_GATE__', {
    configurable: true,
    value: (input: {
      kind: 'arm' | 'status' | 'release';
    }): { armed: boolean; entered: number } => {
      if (input.kind === 'arm') {
        if (browserCreateGate)
          throw new Error('The browser creation gate is already armed.');
        const service = getBrowserService();
        if (!service) throw new Error('Browser service is unavailable.');
        const original = service.create.bind(service);
        const descriptor = Object.getOwnPropertyDescriptor(service, 'create');
        let unblock = (): void => undefined;
        const gate = new Promise<void>((resolve) => {
          unblock = resolve;
        });
        let released = false;
        const armed = {
          entered: 0,
          release: (): void => {
            if (released) return;
            released = true;
            if (descriptor)
              Object.defineProperty(service, 'create', descriptor);
            else Reflect.deleteProperty(service, 'create');
            if (browserCreateGate === armed) browserCreateGate = undefined;
            unblock();
          },
        };
        browserCreateGate = armed;
        service.create = async function (
          ...args: Parameters<typeof original>
        ): Promise<Awaited<ReturnType<typeof original>>> {
          armed.entered += 1;
          await gate;
          return original(...args);
        };
        return { armed: true, entered: 0 };
      }
      const armed = browserCreateGate;
      if (!armed) return { armed: false, entered: 0 };
      if (input.kind === 'release') {
        const entered = armed.entered;
        armed.release();
        return { armed: false, entered };
      }
      if (input.kind !== 'status')
        throw new Error('Invalid browser creation gate operation.');
      return { armed: true, entered: armed.entered };
    },
  });
  const browserMcpFixtureSessions = new Set<string>();
  Object.defineProperty(globalThis, '__CANOPY_E2E_BROWSER_MCP_ROUTE__', {
    configurable: true,
    value: async (
      input:
        | {
            kind: 'create';
            mode?: 'app-advisor';
            owner?: 'worktree' | 'cowork' | 'advisor';
          }
        | { kind: 'delete'; sessionKey: string },
    ) => {
      const service = getMcpHttpProxyService();
      if (input.kind === 'delete') {
        const removed = browserMcpFixtureSessions.delete(input.sessionKey);
        if (removed)
          service.unregisterCanopyWorktreeSessionRoute(input.sessionKey);
        return { removed };
      }
      if (input.kind !== 'create')
        throw new Error('Invalid browser MCP fixture operation.');
      const fixtureOwner = input.owner ?? 'worktree';
      if (!['worktree', 'cowork', 'advisor'].includes(fixtureOwner))
        throw new Error('Invalid browser MCP fixture owner.');
      const destination =
        fixtureOwner === 'cowork'
          ? {
              projectId: 'profile-data-cowork',
              worktreeId: 'profile-cowork-entry',
            }
          : fixtureOwner === 'advisor'
            ? { projectId: 'app-advisor', worktreeId: 'profile-advisor-entry' }
            : { projectId: 'demo-ts-pnpm-vite', worktreeId: 'demo-main' };
      const sessionKey = `e2e-browser-profile-${randomUUID()}`;
      const authToken = randomUUID();
      const { createAppAdvisorToolRuntime } =
        await import('./app-advisor/runtime');
      await service.registerCanopyWorktreeSessionRoute({
        sessionKey,
        ...destination,
        chatId: 'seed-chat',
        chatTurn: false,
        cwd: app.getPath('userData'),
        sdkSessionId: sessionKey,
        authToken,
        createdAt: Date.now(),
        hookHandler: () => undefined,
        ...(input.mode === 'app-advisor'
          ? {
              assistantMode: 'app-advisor',
              appAdvisorRuntime: createAppAdvisorToolRuntime(
                {
                  getMainWindow: () => mainWindow,
                  getAppAdvisorWindow,
                  openAppAdvisorWindow,
                  ensureAppAdvisorWindow,
                },
                {
                  ...destination,
                  chatId: 'seed-chat',
                },
              ),
            }
          : {}),
      });
      browserMcpFixtureSessions.add(sessionKey);
      return {
        sessionKey,
        authToken,
        url: service.getCanopyWorktreeMcpUrl(sessionKey),
      };
    },
  });
  const approvalFixtureSessions = new Map<string, { dispose(): void }>();
  Object.defineProperty(globalThis, '__CANOPY_E2E_APPROVAL_SESSION__', {
    configurable: true,
    value: async (
      input:
        | {
            kind: 'create';
            projectId: string;
            worktreeId: string;
            chatId: string;
            mode: string;
            root: { projectId: string; worktreeId: string };
          }
        | { kind: 'dispose'; id: string },
    ) => {
      if (input.kind === 'dispose') {
        approvalFixtureSessions.get(input.id)?.dispose();
        return { disposed: approvalFixtureSessions.delete(input.id) };
      }
      if (input.kind !== 'create')
        throw new Error('Invalid approval fixture operation.');
      const mode = APPROVAL_MODES.find((candidate) => candidate === input.mode);
      if (!mode) throw new Error('Invalid approval fixture mode.');
      const [{ createApprovalSession }, { resolveWorktreeCwd }] =
        await Promise.all([
          import('./approvals/approval-service'),
          import('./lib/resolve-worktree'),
        ]);
      const workspaceRoot = resolveWorktreeCwd(
        input.root.projectId,
        input.root.worktreeId,
      );
      const id = randomUUID();
      approvalFixtureSessions.set(
        id,
        createApprovalSession({
          sessionKey: `e2e-approval-${id}`,
          projectId: input.projectId,
          worktreeId: input.worktreeId,
          chatId: input.chatId,
          chatTurn: false,
          provider: 'claude',
          workspaceRoot,
          mode,
          sessionRules: [],
          getWindow: () =>
            input.projectId === APP_ADVISOR_PROJECT_ID
              ? (getAppAdvisorWindow() ?? mainWindow)
              : mainWindow,
        }),
      );
      return { id, workspaceRoot };
    },
  });
  Object.defineProperty(globalThis, '__CANOPY_E2E_DISPATCH_BROWSER_ACTION__', {
    configurable: true,
    value: AsyncResource.bind(
      async (input: {
        action: AppAdvisorBrowserAction;
        destination: AppAdvisorWatcherDestination;
        path: 'scoped' | 'app-advisor';
      }) => {
        if (input.path === 'app-advisor') {
          const { createAppAdvisorToolRuntime } =
            await import('./app-advisor/runtime');
          const runtime = createAppAdvisorToolRuntime(
            {
              getMainWindow: () => mainWindow,
              getAppAdvisorWindow,
              openAppAdvisorWindow,
              ensureAppAdvisorWindow,
            },
            input.destination,
          );
          return runtime.dispatchRendererAction(input.action);
        }
        const { dispatchWorktreeAction } =
          await import('./canopy-tools/worktree-actions');
        const getWindow = isBotProjectId(input.destination.projectId)
          ? getAppAdvisorWindow
          : (): BrowserWindow | null => mainWindow;
        return dispatchWorktreeAction(
          { action: input.action },
          {
            ...input.destination,
            cwd: app.getPath('userData'),
            getWindow,
            interfacePort: windowAgentInterfacePort(getWindow),
          },
        );
      },
      'CanopyE2eBrowserDispatch',
    ),
  });
  Object.defineProperty(globalThis, '__CANOPY_E2E_WORKSPACE_ACTIVITY__', {
    configurable: true,
    value: {
      touchWorkspaceTarget,
      withArchivedWorkspaceOperationLock,
      getChatStateService,
      isWorkspaceTargetRuntimeStartReserved,
      getBrowserProfileService,
    },
  });
  Object.defineProperty(globalThis, '__CANOPY_E2E_RUN_CHAT_LEARNING__', {
    configurable: true,
    value: async (input: unknown): Promise<void> => {
      const { runChatLearningPassForE2e } =
        await import('./memory/local/transcript-learning-e2e');
      await runChatLearningPassForE2e(input);
    },
  });
  Object.defineProperty(globalThis, '__CANOPY_E2E_LEDGER__', {
    configurable: true,
    value: {
      addEntry: addLedgerEntryForE2e,
      updateEntry: updateLedgerEntryForE2e,
      handBackEntry: handBackLedgerEntryForE2e,
      pausePipelineAgent: pausePipelineAgentForE2e,
      resumePipelineExecution: resumePipelineExecutionForE2e,
      storageWorkersStarted: ledgerStorageWorkersStarted,
    },
  });
  Object.defineProperty(globalThis, E2E_CHAT_EVENT_INGESTOR_KEY, {
    configurable: true,
    value: async (event: E2eChatEventPayload): Promise<void> => {
      applyE2eIngestedLiveBackgroundTaskEvent(
        event.projectId,
        event.worktreeId,
        event.chatId,
        event.data,
      );
      const data =
        (event.providerType === undefined || event.providerType === 'claude') &&
        isRecord(event.data) &&
        (event.data.type === 'error' ||
          (event.data.type === 'result' &&
            event.data.canopy_session_continues !== true))
          ? {
              ...event.data,
              [CHILD_TOOL_LIVENESS_STAMP]:
                readChildToolLivenessStamp(event.data) ??
                getChildToolLiveness(
                  event.projectId,
                  event.worktreeId,
                  event.chatId,
                ),
            }
          : event.data;
      const outcome =
        await getChatStateService().ingestProviderEventWithOutcome({
          projectId: event.projectId,
          worktreeId: event.worktreeId,
          chatId: event.chatId,
          data,
          mutationId: `e2e-provider:${randomUUID()}`,
          ...(event.providerType ? { providerType: event.providerType } : {}),
          ...(event.turnUserMessageId
            ? { turnUserMessageId: event.turnUserMessageId }
            : {}),
        });
      if (outcome === 'not-applied') return;
      if (mainWindow)
        sendToWebContents(mainWindow.webContents, IPC_CHANNELS.chatEvent, {
          ...event,
          data,
        });
    },
  });
  Object.defineProperty(globalThis, E2E_PENDING_QUESTION_UPSERTER_KEY, {
    configurable: true,
    value: async (input: {
      projectId: string;
      worktreeId: string;
      question: PersistedPendingQuestion;
    }): Promise<void> => {
      await getChatStateService().upsertPendingQuestion(
        { projectId: input.projectId, worktreeId: input.worktreeId },
        input.question,
      );
    },
  });
  Object.defineProperty(globalThis, E2E_CLAUDE_QUERY_PRELUDE_KEY, {
    configurable: true,
    value: {
      arm: armE2eClaudeQueryPrelude,
      read: readE2eClaudeQueryPreludeState,
      reset: resetE2eClaudeQueryPreludes,
    },
  });
}

function startDesktopInstrumentation(): void {
  startDesktopInstrumentationWithDeps({
    isRunningUnderArm64Translation: () => app.runningUnderARM64Translation,
    broadcastEmailDomain: (domain) =>
      sendToAllWindows(
        IPC_CHANNELS.observabilityPostHogEmailDomainUpdate,
        domain,
      ),
  });
}

const crashDeliveryReceipts = createMainCrashDeliveryReceipts(() =>
  join(app.getPath('crashDumps'), 'canopy-crash-delivered'),
);
async function runStartupCrashDumpSweep(): Promise<void> {
  try {
    await runStartupCrashDumpSweepWithDeps({
      getHostOperatingSystem: hostOperatingSystem,
      getCrashDumpsDir: () => app.getPath('crashDumps'),
      getExePath: () => app.getPath('exe'),
      readPolicy: nativeCrashAnnotation.readPolicy,
      receipts: crashDeliveryReceipts,
      sweepStartupCrashDumps,
      capturePreviousMainCrashes,
      createForeignCrashDumpFilter,
      recordCrashDumpClassification,
      recordDiagnostic: (diagnostic) => {
        getObservabilityService().recordAppDiagnostic(diagnostic);
      },
    });
  } finally {
    await getCrashReports()
      .prime()
      .then((outcome) => {
        if (outcome === 'repaired')
          logMainProcessWarn(
            '[crash-reports] Replaced a damaged decisions file; crashes before now will not be offered',
          );
      })
      .catch((error: unknown) => {
        logMainProcessWarn(
          '[crash-reports] Could not prime crash reports',
          error,
        );
      });
  }
}

const W5_REFUSAL_FLUSH_TIMEOUT_MS = 1_000;

function exitForW5HostRefusal(message: string): void {
  if (!__CANOPY_E2E__)
    dialog.showErrorBox(`Couldn't open ${BRAND.displayName}`, message);
  let exited = false;
  const exit = (): void => {
    if (exited) return;
    exited = true;
    app.exit(1);
  };
  const flushTimeout = setTimeout(exit, W5_REFUSAL_FLUSH_TIMEOUT_MS);
  process.stderr.write(`${message}\n`, (): void => {
    clearTimeout(flushTimeout);
    exit();
  });
}

function movePackagedMacAppToApplicationsIfNeeded(): boolean {
  if (
    process.platform !== 'darwin' ||
    !app.isPackaged ||
    app.isInApplicationsFolder()
  ) {
    return false;
  }

  const response = dialog.showMessageBoxSync({
    type: 'question',
    buttons: ['Move to Applications', 'Continue Here'],
    defaultId: 0,
    cancelId: 1,
    noLink: true,
    message: `Move ${BRAND.displayName} to the Applications folder?`,
    detail: `Automatic updates require ${BRAND.displayName} to run from Applications. The app will relaunch after it moves.`,
  });

  if (response !== 0) {
    return false;
  }

  try {
    return app.moveToApplicationsFolder();
  } catch (error) {
    // eslint-disable-next-line no-console
    console.warn(`Failed to move ${BRAND.displayName} to Applications.`, error);
    return false;
  }
}

function getMainWindow(): BrowserWindow | null {
  return mainWindow;
}

setMainWindowResolver(getMainWindow);
setBotWindowResolver(getAppAdvisorWindow);

function unlockStartupWork(): void {
  if (startupUnlocked || appIsQuitting) return;
  startupUnlocked = true;

  recordRealisticStartupPerformanceEvent('startup:unlock');
  workEntryAutoDeleteScheduler ??= startWorkEntryAutoDeleteScheduler();

  recordRealisticStartupPerformanceEvent('startup:automations:requested');
  void getBackgroundExecutionContextRebinder()
    .repairRecordedOwnershipChanges()
    .catch((error: unknown): void => {
      logMainProcessError(
        'Failed to repair background execution bindings:',
        error,
      );
      reportStartupStepFailure('service.background_binding_repair', error);
    })
    .then((): Promise<void> => whenInitiatedPresentationReady())
    .then((): Promise<void> =>
      getAutomationsService()
        .start()
        .catch((error: unknown): Promise<void> => {
          reportStartupStepFailure('service.automations', error);
          return getAutomationsService().whenStarted();
        }),
    )
    .then((): void => {
      recordRealisticStartupPerformanceEvent('startup:automations:completed');
      if (!appIsQuitting)
        startChatAutomationMigration({ service: getAutomationsService() });
    })
    .catch((error: unknown): void => {
      recordRealisticStartupPerformanceEvent('startup:automations:failed');
      // eslint-disable-next-line no-console
      console.error('Failed to start automations service:', error);
      reportStartupStepFailure('service.automations', error);
    });
  recordRealisticStartupPerformanceEvent('startup:shared-plan:requested');
  void initializeSharedPlanStartup()
    .then((): void => {
      recordRealisticStartupPerformanceEvent('startup:shared-plan:completed');
    })
    .catch((error: unknown): void => {
      recordRealisticStartupPerformanceEvent('startup:shared-plan:failed');
      // eslint-disable-next-line no-console
      console.error('Failed to initialize shared plan startup:', error);
      reportStartupStepFailure('service.shared_plan', error);
    });
  initializeResourceMonitorService(() => mainWindow);
  recordRealisticStartupPerformanceEvent('startup:resource-monitor:started');
  stopMainEventLoopMonitor = startMainEventLoopMonitor({
    readCommitCount: chatStorageCommitTotal,
    onStall: (stall): void => {
      const queue = getDesktopGenerationQueue().knownItems();
      getObservabilityService().recordAppDiagnostic(
        buildMainEventLoopStallDiagnostic(stall, {
          timestamp: new Date().toISOString(),
          runningCodeGraphBuildCount: queue.filter(
            (item) => item.state === 'running',
          ).length,
          queuedCodeGraphBuildCount: queue.filter(
            (item) => item.state === 'queued',
          ).length,
          activeTurnCount: getChatTurnConcurrencySnapshot().activeTurns,
        }),
      );
    },
  });
  stopChatStorageActivityDiagnostics = startChatStorageActivityDiagnostics();
  recordRealisticStartupPerformanceEvent(
    'startup:codex-capability-gc:requested',
  );
  void collectDesktopCodexCapabilityGarbage()
    .then((): void => {
      recordRealisticStartupPerformanceEvent(
        'startup:codex-capability-gc:completed',
      );
    })
    .catch((error: unknown): void => {
      recordRealisticStartupPerformanceEvent(
        'startup:codex-capability-gc:failed',
      );
      getObservabilityService().recordAppDiagnostic({
        version: 1,
        timestamp: new Date().toISOString(),
        kind: 'startup_background_task_failed',
        reason: `codex_capability_gc: ${
          error instanceof Error ? error.message : String(error)
        }`,
      });
    });
  const installedUpdateNotifier = createInstalledUpdateNotifier({
    isAppFocused: isAppFrontmost,
    isRelaunchReady: isInstalledUpdateRelaunchReady,
    readOsNotificationsEnabled: async (): Promise<boolean> => {
      const read = await readPreferencesFileDetailed();
      if (read.authority === 'unreadable')
        throw new Error('OS notification preference authority is unreadable');
      return read.preferences.osNotifications.enabled;
    },
    show: (request, onFailed) =>
      showOsNotification(request, () => mainWindow, onFailed),
    close: closeOsNotification,
    log: (outcome, rawVersion): void => {
      logMainProcessInfo('Installed update notification', {
        outcome,
        rawVersion,
      });
      if (outcome === 'failed-read')
        logMainProcessWarn(
          'Installed update notification preference read failed',
          {
            rawVersion,
          },
        );
    },
    copy: linuxUpdateCopy(BRAND, getCanopyReleaseFlavor()).installed,
  });
  startUpdater(
    () => mainWindow,
    () => {
      installedUpdateNotifier.beginRelaunch();
      noteUpdateInstallQuit();
      installingUpdate = true;
      return cleanupRuntimeResources('app-quit')
        .catch((error: unknown) => {
          logMainProcessWarn(
            '[shutdown] Installing the update after a shutdown step failed',
            error,
          );
        })
        .then(async (): Promise<void> => {
          await stopOwnedDaemonIfCleanupDidNot();
        });
    },
    {
      installedUpdateNotifier,
      isWorkflowDirty: (): boolean => unsavedCloseGuard.isDirty(),
      isPackageTransactionRunning: (): boolean =>
        packageTransactionTracker?.isRunning() ?? false,
      startPackageTransactionTracking: (
        transactionProcessNames,
        onReadinessChange,
      ): (() => void) => {
        const tracker = createTerminalTransactionTracker({
          terminal: workerTerminal,
          transactionProcessNames,
          onIdle: onReadinessChange,
          onBusyChange: (busy): void => {
            if (busy) onReadinessChange();
          },
        });
        packageTransactionTracker = tracker;
        return (): void => {
          tracker.dispose();
          if (packageTransactionTracker === tracker)
            packageTransactionTracker = null;
        };
      },
    },
  );
  recordRealisticStartupPerformanceEvent('startup:updater:started');
  cancelStartupBackgroundTasks = scheduleDeferredStartupBackgroundTasks(
    getMainWindow,
    {
      runCrashDumpSweep: runStartupCrashDumpSweep,
      runMigrationProbe: runRoleOffMigrationProbe,
    },
  );
  disposeOnboardingProfileSync ??= startOnboardingProfileSync();
  disposeLocalModelGatewayMigration ??= startLocalModelGatewayMigration();
  disposeTurnFeedbackFlush ??= subscribeTurnFeedbackFlush();
  disposeSharedItemSubscriptionFlush ??= subscribeSharedItemSubscriptionFlush();
  disposeCuratedMcpRefresh = startCuratedMcpRefresh();
  disposeProviderPluginBackfill ??= startProviderPluginBackfill({
    subscribe: subscribeConfirmedProviderAuth,
  });
  disposeCloudReachBack ??= startCloudReachBack();
  disposeNativeAccountChangeTracking ??= startNativeAccountChangeTracking({
    subscribe: subscribeConfirmedProviderAuth,
    clearRoutingCaches: (): void => {
      clearAiCreditsRoutingContextCache();
      clearAiCreditsRoutingModeCache();
    },
  });
  disposeProviderUsageLock ??= startProviderUsageLock();
  disposeBotRunUsageResume ??= startAppBotRunUsageResume(getMainWindow);
  setRestartPendingTasks(restartPendingTasks);
  disposeBotTriggerDelivery ??= startBotTriggerDelivery();
  void import('./bots/bot-pause')
    .then(({ getBotPauseService }) => getBotPauseService().reconcile())
    .catch((error: unknown) =>
      logMainProcessWarn('[bots] Could not finish a Bot pause', error),
    );
  void import('./pipelines/browser-step-restart')
    .then(({ continueAnsweredBrowserSteps }) => continueAnsweredBrowserSteps())
    .catch((error: unknown) =>
      reportMainAppError(error, { source: 'workflow_browser_step_restart' }),
    );
  disposeGmailTriggerPoller ??= startGmailTriggerPoller(powerMonitor);
  disposeBotHeldStarts ??= startBotHeldStarts();
  disposeBotTriggerReplies ??= startBotTriggerReplies();
  disposeBotUsageEvents ??= startBotUsageEvents();
}

function getAppAdvisorWindow(): BrowserWindow | null {
  return appAdvisorWindow;
}

function getAppAdvisorRendererSurface(): RendererSurfaceWindow | null {
  const win = appAdvisorWindow;
  if (!win || win.isDestroyed()) return null;
  const renderer = rendererContentsOf(win.webContents);
  return renderer === win.webContents
    ? win
    : {
        isDestroyed: (): boolean => renderer.isDestroyed(),
        webContents: renderer,
      };
}

function isAppAdvisorVisible(): boolean {
  if (appAdvisorHost) return appAdvisorHost.isVisible();
  const win = appAdvisorWindow;
  return win !== null && !win.isDestroyed() && win.isVisible();
}

function isAppAdvisorOnScreen(): boolean {
  if (!isAppAdvisorVisible()) return false;
  const holder = appAdvisorInMainWindow() ? mainWindow : appAdvisorWindow;
  if (!holder || holder.isDestroyed()) return false;
  if (!holder.isVisible() || holder.isMinimized()) return false;
  return appAdvisorView === null || appAdvisorView.getVisible();
}

function isAppAdvisorFocused(): boolean {
  if (appAdvisorHost) return appAdvisorHost.isFocused();
  const win = appAdvisorWindow;
  return win !== null && !win.isDestroyed() && win.isFocused();
}

function currentAppAdvisorLayout(): AppAdvisorWindowLayout {
  return appAdvisorHost?.layout ?? 'full';
}

function flushPendingWindowState(): Promise<void> {
  if (mainWindow === null || mainWindow.isDestroyed()) {
    if (windowStateSaveTimeout !== null) {
      clearTimeout(windowStateSaveTimeout);
      windowStateSaveTimeout = null;
    }
    return Promise.resolve();
  }

  return cancelDebouncedSaveAndFlush(mainWindow);
}

function flushPendingAppAdvisorWindowState(): Promise<void> {
  if (appAdvisorWindow === null || appAdvisorWindow.isDestroyed()) {
    if (appAdvisorWindowStateSaveTimeout !== null) {
      clearTimeout(appAdvisorWindowStateSaveTimeout);
      appAdvisorWindowStateSaveTimeout = null;
    }
    return Promise.resolve();
  }

  return cancelDebouncedAppAdvisorWindowStateAndFlush(appAdvisorWindow);
}

async function drainLedgerLifecycle(): Promise<void> {
  let cancelTimeout = (): void => undefined;
  const timeout = new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, LEDGER_LIFECYCLE_DRAIN_TIMEOUT_MS);
    cancelTimeout = (): void => clearTimeout(timer);
  });
  try {
    await Promise.race([whenLedgerLifecycleIdle(), timeout]);
  } catch {
  } finally {
    cancelTimeout();
  }
}

let runtimeCleanupComplete = false;
let startupRecoveryPromise: Promise<void> | null = null;
let cancelStartupWindowWait: (() => void) | null = null;

const panelLayoutFlushedClosingWindows = new WeakSet<BrowserWindow>();
const panelLayoutSettlingClosingWindows = new WeakSet<BrowserWindow>();
let panelLayoutQuitCheckInFlight = false;

function getQuitPanelLayoutFlushTargets(): ReturnType<
  typeof collectPanelLayoutFlushTargets
> {
  return collectPanelLayoutFlushTargets(mainWindow, appAdvisorViewContents);
}

async function confirmLeavingWithUnsavedPanelLayouts(
  parentWindows: readonly (BrowserWindow | null)[],
  reason: 'close' | 'quit',
): Promise<boolean> {
  const parent = parentWindows.find(
    (win): win is BrowserWindow =>
      win !== null && !win.isDestroyed() && win.isVisible(),
  );
  const options: Electron.MessageBoxOptions = {
    type: 'warning',
    buttons: ['Try again', reason === 'quit' ? 'Quit anyway' : 'Close anyway'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
    message: "Couldn't save how your tabs are arranged",
    detail:
      reason === 'quit'
        ? 'Your chats and files are safe. If you quit now, your tabs reopen as they were before your last change.'
        : 'Your chats and files are safe. If you close now, your tabs reopen as they were before your last change.',
  };
  const { response } = parent
    ? await dialog.showMessageBox(parent, options)
    : await dialog.showMessageBox(options);
  if (response === 0) return false;

  logMainProcessWarn(
    "Leaving with an unsaved panel layout change at the user's request.",
    { reason },
  );
  return true;
}

async function cleanupRuntimeResources(
  reason: 'app-quit' | 'fatal-exit',
): Promise<void> {
  if (runtimeCleanupPromise !== null) {
    return runtimeCleanupPromise;
  }

  appIsQuitting = true;
  const preparation = new QuitPreparation((error): void =>
    logMainProcessWarn('[shutdown] Preparatory stage failed', error),
  );
  let diagnosticsOpen = true;
  const reportCleanup = (event: RuntimeCleanupDiagnostic): void => {
    logMainProcessInfo('[shutdown]', event);
    if (diagnosticsOpen) getObservabilityService().recordAppDiagnostic(event);
  };
  const stages = new RuntimeCleanupStages(reportCleanup, reason);
  preparation.step(
    () => disposeDaemonStartDiagnostics(),
    () => workspaceStartup.cancel(),
    () => stopPreferencesGenerationStamp(),
    () => stopSettingsWriteRefreshRetries(),
    () => {
      stopMainEventLoopMonitor?.();
      stopMainEventLoopMonitor = null;
    },
    () => stopPersonalCatalogSync(),
    () => stopCloudProjectBinding(),
    () => stopLiveArtifactsOnQuit?.(),
    () => stopLiveShare(),
    () => beginDaemonOwnerQuit(),
    () => stopCloudProjectSetupSweep(),
    () => stopResumeQueue(),
    () => beginSplitTemporaryWorkspaceShutdown(),
    () => cancelStartupWindowWait?.(),
    () =>
      preparation.settle(
        (async (): Promise<void> => {
          try {
            if (hasChatCommandsInFlight())
              await settleQueuedChatCommands(stages);
          } finally {
            cancelPendingW5FlipHandoff();
          }
        })(),
      ),
    () => getElectronDaemonHealth().endAutomaticRetry(),
  );
  preparation.step(() => abortLifecycleGitWrites());
  const exitGuard = new DrainedProcessExitGuard({
    exit: (): void => app.exit(0),
    report: reportCleanup,
    reason,
    continuesAfterTimeout: (): boolean => installingUpdate,
    settleAtLimit: (): Promise<void> => settleQueuedChatCommands(stages),
  });
  drainedProcessExitGuard = exitGuard;
  runtimeCleanupPromise = stages.run('runtime', async (): Promise<void> => {
    preparation.step(() => disposeGlobalFocusShortcutService());
    await settleBestEffortCleanup(
      stages.run('foreign-activity', () =>
        Promise.race([
          getForeignActivityCarryoverService().shutdown(),
          new Promise<void>((resolve) => setTimeout(resolve, 3_000)),
        ]),
      ),
    );
    preparation.step(
      () => stopSuggestionsGateHydration(),
      () => stopSkillSuggestions(),
    );
    await settleBestEffortCleanup(
      stages.run('local-memory-usage', flushPendingLocalMemoryUsage),
    );
    await settleBestEffortCleanup(
      stages.run('remote-web-preview-consent', flushRemoteWebPreviewConsent),
    );
    await preparation.settle(stages.run('resume-queue', flushResumeQueue));
    preparation.step(() => setLedgerPendingTitleScheduler(undefined));
    await preparation.settle(
      stages.run(
        'ledger-pending-titles',
        shutdownDesktopPendingTitleOrchestrator,
      ),
    );
    preparation.step(() => shutdownBackgroundHelperQueue());
    const windowStateFlush = preparation.settle(
      stages.run('window-state', flushPendingWindowState),
    );
    const appAdvisorWindowStateFlush = preparation.settle(
      stages.run('advisor-window-state', flushPendingAppAdvisorWindowState),
    );
    preparation.step(
      () => stopAllPlanRealtimeSubscriptions(),
      () => disposeDesktopSessionSnapshotHandlers(),
      () => stopOrgEnforcedSettingsSync(),
      () => {
        disposeOnboardingProfileSync?.();
        disposeOnboardingProfileSync = null;
      },
      () => {
        disposeLocalModelGatewayMigration?.();
        disposeLocalModelGatewayMigration = null;
      },
      () => {
        disposeLocalModelGatewayPolicySync?.();
        disposeLocalModelGatewayPolicySync = null;
      },
      () => {
        disposeModelGatewayStaleKeyCleanup?.();
        disposeModelGatewayStaleKeyCleanup = null;
      },
      () => {
        disposeModelGatewayCustodyKeyChangeBroadcasts?.();
        disposeModelGatewayCustodyKeyChangeBroadcasts = null;
      },
      () => {
        disposeCuratedMcpRefresh?.();
        disposeCuratedMcpRefresh = null;
      },
      () => {
        disposeProviderPluginBackfill?.();
        disposeProviderPluginBackfill = null;
      },
      () => {
        disposeCloudReachBack?.();
        disposeCloudReachBack = null;
      },
      () => {
        disposeNativeAccountChangeTracking?.();
        disposeNativeAccountChangeTracking = null;
      },
      () => {
        disposeBotRunUsageResume?.();
        disposeBotRunUsageResume = null;
      },
      () => {
        disposeGmailTriggerPoller?.();
        disposeGmailTriggerPoller = null;
      },
      () => {
        disposeBotTriggerDelivery?.();
        disposeBotTriggerDelivery = null;
      },
      () => {
        disposeBotHeldStarts?.();
        disposeBotHeldStarts = null;
      },
      () => {
        disposeBotTriggerReplies?.();
        disposeBotTriggerReplies = null;
      },
      () => {
        disposeBotUsageEvents?.();
        disposeBotUsageEvents = null;
      },
      () => {
        disposeProviderUsageLock?.();
        disposeProviderUsageLock = null;
      },
      () => {
        disposeProviderAccountConnectTelemetry?.();
        disposeProviderAccountConnectTelemetry = null;
      },
      () => setAiGatewayCatalogRetryHandler(undefined),
      () => {
        aiGatewayModelCatalogService?.dispose();
        aiGatewayModelCatalogService = null;
      },
      () => setCodexGatewayProxyDiagnosticSink(undefined),
    );
    const activeTargetTouchFlush = preparation.settle(
      stages.run('active-target-touch', touchActiveAutoArchiveTargets),
    );
    await preparation.settle(
      stages.run('work-entry-auto-delete', () =>
        workEntryAutoDeleteScheduler?.stop(),
      ),
    );
    await preparation.settle(
      stages.run('auto-archive', () => autoArchiveScheduler?.stopScheduling()),
    );
    preparation.step(() => {
      cancelStartupBackgroundTasks?.();
      cancelStartupBackgroundTasks = null;
    });
    preparation.step(
      () => getAutomationsService().stop(),
      () => getAppAdvisorWatcherService().shutdown(),
    );
    const localWatcherShutdown = settleBestEffortCleanup(
      stages.run('watcher-drain', () => getAppAdvisorWatcherService().drain()),
    );
    preparation.step(() => holdHooksForShutdown());
    if (startupRecoveryPromise)
      await preparation.settle(
        stages.run('startup-recovery', () => startupRecoveryPromise),
      );
    await stages.bestEffort('daemon-host-steps', async (): Promise<void> => {
      const owner = await import('./pipelines/daemon-pipeline-owner');
      owner.stopDaemonPipelineOwnerSettlement();
    });
    const pipelinePauseFrom = Date.now();
    const pipelinePause = stages.run('pipeline-recovery', () =>
      desktopCanopyRuntime
        ? checkpointPipelinesThroughLocalWorker()
        : pauseAllActivePipelineExecutions(),
    );
    const pipelinePauseTo = pipelinePause.then(
      () => Date.now(),
      () => undefined,
    );
    const splitBackgroundDrain = stages
      .run('split-background', drainSplitTemporaryWorkspaceBackgroundPhases)
      .catch(() => undefined);
    const cloneJobsShutdown = stages
      .run('clone-jobs', shutdownCloneJobs)
      .catch(() => undefined);
    preparation.step(() => getPipelineAdvisorService().shutdown(reason));
    await stages
      .run('delegation', shutdownDelegationLifecycle)
      .catch((error: unknown) => {
        logMainProcessWarn(
          '[delegation] Shutdown did not confirm every owned child stopped',
          error,
        );
      });
    const chatShutdown = stages.run('chat-recovery', () =>
      hasAgentSessionRuntime()
        ? destroyAllSessions({ recordInterrupted: true })
        : Promise.resolve(),
    );
    const claudeTerminalShutdown = stages.run('terminal-recovery', () =>
      getClaudeTerminalSessionService().shutdown({
        recordInterrupted: true,
      }),
    );
    const recoveryDrainResults = await Promise.allSettled([
      pipelinePause,
      localWatcherShutdown,
      chatShutdown,
      claudeTerminalShutdown,
    ]);
    let copilotShutdown: Promise<unknown> = Promise.resolve();
    preparation.step(() => {
      copilotShutdown = shutdownCopilotConnections();
    });
    preparation.step(() => stopAllOutputPolling());
    const recoveryDrainFailures = recoveryDrainResults.filter(
      (result) => result.status === 'rejected',
    );
    const cleanQuitTo = await pipelinePauseTo;
    if (reason === 'app-quit' && cleanQuitTo !== undefined)
      await stages.bestEffort('bot-run-restart-window', () =>
        recordBotRunCleanQuit([pipelinePauseFrom, cleanQuitTo]),
      );
    const codexRuntimeShutdown = stages
      .run('codex-runtime', shutdownCodexRuntimeService)
      .catch(() => undefined);
    const cursorShutdown = preparation.settle(
      stages.run('cursor-connections', () =>
        Promise.race([
          Promise.allSettled([
            shutdownCursorApprovalChecks(),
            shutdownCursorConnections(),
            copilotShutdown,
            shutdownOpenCodeConnections(),
            shutdownAntigravityRuntimeInstalls(),
          ]),
          new Promise<void>((resolve) => setTimeout(resolve, 3_000)),
        ]),
      ),
    );
    const codexProcessTermination = codexRuntimeShutdown.then(() =>
      stages
        .run('codex-processes', terminateAllCodexAppServerProcesses)
        .catch(() => undefined),
    );
    const pipelineProcessTermination = stages
      .run('pipeline-processes', shutdownPipelineProcessHost)
      .catch(() => undefined);
    const claudeProcessTermination = stages
      .run('claude-processes', shutdownClaudeProcessHost)
      .catch(() => undefined);
    const providerProcessTermination = stages
      .run('provider-processes', shutdownProviderProcessHost)
      .catch(() => undefined);
    const archiveIoTermination = stages
      .run('archive-io', shutdownArchiveIoRunner)
      .catch(() => undefined);
    preparation.step(
      () => cancelAllDiscoveries(),
      () => stopAllRunningShellScripts(),
      () => stopAllRunChecks(),
      () => {
        disposeTurnFeedbackFlush?.();
        disposeTurnFeedbackFlush = null;
      },
      () => {
        disposeSharedItemSubscriptionFlush?.();
        disposeSharedItemSubscriptionFlush = null;
      },
      () => {
        stopArchivedContainerRetention?.();
        stopArchivedContainerRetention = null;
      },
      () => {
        stopSlackInterestProfileSync?.();
        stopSlackInterestProfileSync = null;
      },
    );
    const codeGraphBaseTeardown = stages
      .run('code-graph-base', shutdownCodeGraphBaseMaintenance)
      .catch(() => undefined);
    const codeGraphWorkerTeardown = preparation.settle(
      codeGraphBaseTeardown.then(() =>
        stages.run('code-graph-builds', killAllBuilds),
      ),
    );
    const codeGraphReadTeardown = stages
      .run('code-graph-readers', shutdownCodeGraphReadWorkers)
      .catch(() => undefined);
    const codeGraphFingerprintTeardown = stages
      .run('code-graph-fingerprints', shutdownCodeGraphFingerprintWorkers)
      .catch(() => undefined);
    void (async (): Promise<void> => {
      try {
        const { cancelCanopyCloudOAuthLogin } =
          await import('./canopy-cloud/oauth-login');
        cancelCanopyCloudOAuthLogin();
      } catch {}
    })();
    preparation.step(
      () => getGitHubBroker().shutdown(),
      () => stopWorktreeBranchWatchers(),
      () => stopWorktreesFileWatchers(),
      () => stopWorkspaceApprovalsManifestWatchers(),
    );
    const browserShutdown = preparation.settle(
      stages.run('browser', () => getBrowserService()?.shutdown()),
    );
    preparation.step(() =>
      terminalPersistenceStore.markAllLiveTerminalsExited(
        reason === 'app-quit' ? 'app-quit' : 'fatal-exit',
      ),
    );
    if (reason === 'app-quit') {
      await stages.bestEffort('panel-layout-renderer-flush', () =>
        flushRendererPanelLayouts(getQuitPanelLayoutFlushTargets()),
      );
    }
    preparation.step(
      () => panelLayoutPersistenceStore.flushAllSync(),
      () => workerTerminal.killAll({ reason }),
    );
    const daemonTerminalsTeardown = stages
      .run('daemon-terminals', async () => {
        await terminalPersistenceStore.shutdownDaemonTerminals(
          reason === 'app-quit' ? 'app-quit' : 'fatal-exit',
        );
        await workerTerminal.daemonTerminals?.killAll({ reason });
      })
      .catch(() => undefined);
    preparation.step(
      () => getDesktopInventorySyncService().dispose(),
      () => {
        uninstallFeatureFlagRecoveryTriggers?.();
        uninstallFeatureFlagRecoveryTriggers = null;
      },
    );
    await preparation.settle(
      stages.run('labs-experiments', disposeLabsExperimentsService),
    );
    await preparation.settle(
      stages.run('feature-flags', disposeFeatureFlagService),
    );
    preparation.step(() => destroyBackgroundTray());
    await preparation.settle(
      stages.run('activation-journey', shutdownActivationJourney),
    );
    preparation.step(
      () => getVoiceService().shutdown(),
      () => shutdownSignInRuns(),
    );
    await preparation.settle(
      stages.run('ollama', () => getOllamaService().shutdown('app-quit')),
    );
    await preparation.settle(
      stages.run('account-proxy-local', shutdownLocalAccountProxyAtQuit),
    );
    await splitBackgroundDrain;
    await codexRuntimeShutdown;
    await pipelineProcessTermination;
    await claudeProcessTermination;
    await providerProcessTermination;
    await archiveIoTermination;
    await cursorShutdown;
    await cloneJobsShutdown;
    await stages
      .run('codex-plugin-worker', shutdownCodexPluginMaterializationWorker)
      .catch(() => undefined);
    await codexProcessTermination;
    await stages
      .run('codex-catalog', cleanupGatewayCompatibleCodexCatalog)
      .catch(() => undefined);
    await browserShutdown;
    preparation.step(() => childToolsSettlement?.stop());
    await preparation.settle(
      stages.run('child-tools-settlement', () => childToolsSettlement?.drain()),
    );
    childToolsSettlement = null;
    try {
      await drainChatStateThenShutdown(stages, async () => {
        closeChatStatePush?.();
        closeChatStatePush = null;
        closeCanopyCloudSessionStatusPush?.();
        closeCanopyCloudSessionStatusPush = null;
        await stages.run('core-runtime', () =>
          desktopCanopyRuntime?.shutdown(),
        );
      });
    } finally {
      exitGuard.markDrained();
    }
    desktopCanopyRuntime = null;
    setDesktopCanopyRuntime(null);
    await daemonTerminalsTeardown;
    await stages.bestEffort('daemon-git-writes', settleDaemonGitWrites);
    await stages.bestEffort('daemon-branch-renames', settleDaemonBranchRenames);
    await stages.bestEffort('daemon-panel-layout-saves', () =>
      panelLayoutPersistenceStore.drainPendingSaves(),
    );
    bindLedgerToolsDispatcher(null);
    await stages.run('ledger-sync', () => stopLedgerSync());
    await stages.run('ledger-lifecycle', () => drainLedgerLifecycle());
    await stages
      .run('ledger-storage', () => shutdownLedgerStorageHost())
      .catch(() => undefined);
    const attentionTracker = getAttentionTracker();
    attentionTracker.dispose();
    await stages
      .run('attention-tracker', () => attentionTracker.drain())
      .catch(() => undefined);
    await stages.bestEffort(
      'electron-daemon-connections',
      async (): Promise<void> => {
        await disposeDaemonBotsRoute();
        await import('./pipelines/daemon-pipeline-owner')
          .then((owner) => owner.disposeDaemonPipelineOwnerSettlement())
          .catch(() => undefined);
        await import('./lib/daemon-pipeline-execution-route')
          .then((r) => r.stopDaemonPipelineExecutionRoute())
          .catch(() => undefined);
        disposeDesktopDaemonGitRoute();
        await disposeElectronDaemonFiles();
      },
    );
    bindConfiguredPromptFilesystemDispatcher(null);
    stopChatStorageActivityDiagnostics?.({ flush: true });
    stopChatStorageActivityDiagnostics = null;
    await activeTargetTouchFlush;
    await stages.run('workspace-touches', flushWorkspaceTargetTouches);
    autoArchiveScheduler?.disposeActivitySubscriptions();
    autoArchiveScheduler = null;
    workEntryAutoDeleteScheduler = null;
    setAutoArchiveResultListener(null);
    await codeGraphWorkerTeardown;
    await codeGraphReadTeardown;
    await codeGraphFingerprintTeardown;
    await stages
      .run('code-graph-stores', () =>
        getCodeGraphWorktreeLifecycle().closeAll(),
      )
      .catch(() => undefined);
    await stages.run('memory-sync', () => detachMemorySync());
    const sqliteShutdown = shutdownRegisteredStores(stages);
    if (sqliteShutdown) {
      await sqliteShutdown.catch(() => undefined);
      exitGuard.markSqliteShutdownSettled();
    }
    if (__CANOPY_E2E__ && w5StoreArm) {
      const arm = w5StoreArm;
      await stages
        .run('w5-store-arm', () => arm.shutdown())
        .catch(() => undefined);
    }
    await stages
      .run('w5-commit-log', () => shutdownW5CommitLogHost())
      .catch(() => undefined);
    await stages.bestEffort('w5-daemon-handoff', disposeW5FlipHandoff);
    await stages.bestEffort(
      'own-daemon-update-stop',
      stopOwnDaemonBeforeUpdateInstall,
    );
    await stages.bestEffort('mcp-proxy', () =>
      getMcpHttpProxyService().shutdown(),
    );
    await stages.bestEffort('terminal-browser', stopTerminalBrowserRouting);
    await stages.bestEffort('gateway-proxy', () =>
      getCodexGatewayProxyService().shutdown(),
    );
    stopUpdater();
    disposeResourceMonitorService();
    getWakeLockService().shutdown();
    await stages.bestEffort('memory-diagnostics', () =>
      getMemoryDiagnosticsService().dispose(),
    );
    crashDeliveryReceipts.retryPending();
    await stages.bestEffort(
      'instrumentation-upload',
      flushDesktopInstrumentation,
    );
    await windowStateFlush;
    await appAdvisorWindowStateFlush;
    appAdvisorHost?.dispose();
    if (appAdvisorViewContents && !appAdvisorViewContents.isDestroyed()) {
      appAdvisorViewContents.close();
    }
    if (appAdvisorWindow && !appAdvisorWindow.isDestroyed()) {
      appAdvisorWindow.close();
    }
    await stages.run('preferences', flushPreferencesWrites);
    getSharedRunAutoUpdater().shutdown();
    getSharedRunCommentRelay().shutdown();
    disposeProductActivityReporter();
    await stages.bestEffort('usage-analytics-optout-ping', () =>
      usageAnalyticsOptOutPing?.stop(),
    );
    await stages
      .run('telemetry-outbox', () => getTelemetrySyncService().dispose())
      .catch(() => undefined);
    stopDaemonChatTurnAudits?.();
    await stages.run('observability', () => {
      diagnosticsOpen = false;
      return getObservabilityService().dispose();
    });
    const shutdownCleanupError = buildShutdownCleanupError(
      recoveryDrainFailures,
      preparation.failures,
      formatUnknownError,
    );
    if (shutdownCleanupError) throw shutdownCleanupError;
  });
  runtimeCleanupPromise = runtimeCleanupPromise.finally(
    async (): Promise<void> => {
      const hostOs = hostOperatingSystem();
      if (hostOs !== 'linux') return;
      await stages.bestEffort('linux-crashpad', () =>
        stopLinuxCrashpadHandlers({
          platform: hostOs,
          executablePath: process.execPath,
          crashDumpsPath: app.getPath('crashDumps'),
        }),
      );
    },
  );
  runtimeCleanupPromise = runtimeCleanupPromise.then(
    async (): Promise<void> => {
      await drainEgressLog();
      await drainMainProcessLogging();
    },
    async (error: unknown): Promise<never> => {
      // eslint-disable-next-line no-console
      console.error(
        'Application shutdown could not save interrupted work:',
        error,
      );
      await drainEgressLog();
      await drainMainProcessLoggingBestEffort(1000);
      throw error;
    },
  );
  runtimeCleanupPromise = exitGuard
    .settleCleanup(stages, runtimeCleanupPromise)
    .finally((): void => {
      runtimeCleanupComplete = true;
    });
  return runtimeCleanupPromise;
}

function settleQueuedChatCommandsBeforeExit(): Promise<void> {
  return settleQueuedChatCommands(
    new RuntimeCleanupStages((event): void => {
      logMainProcessInfo('[shutdown]', event);
    }, 'fatal-exit'),
  );
}

function exitAfterSignalCleanup(exitCode: number): void {
  if (signalExitStarted) {
    return;
  }

  signalExitStarted = true;
  void (async (): Promise<void> => {
    try {
      await Promise.all([
        settleQueuedChatCommandsBeforeExit(),
        Promise.race([
          cleanupRuntimeResources('fatal-exit').catch(() => undefined),
          new Promise<void>((resolve) => {
            setTimeout(resolve, 1000);
          }),
        ]),
      ]);
    } finally {
      process.exit(exitCode);
    }
  })();
}

if (hasSingleInstanceLock) {
  process.on('unhandledRejection', (reason: unknown): void => {
    // eslint-disable-next-line no-console
    console.error('Unhandled rejection in main process:', reason);
    recordMainProcessError(
      getObservabilityService(),
      'main_unhandled_rejection',
      reason,
    );
  });

  process.on('uncaughtException', (error: Error): void => {
    if (getErrorCode(error) === 'EPIPE' && getErrorSyscall(error) === 'write') {
      // eslint-disable-next-line no-console
      console.warn('Ignored EPIPE from dead subprocess pipe:', error.message);
      return;
    }

    // eslint-disable-next-line no-console
    console.error('Fatal uncaught exception in main process:', error);
    recordMainProcessError(
      getObservabilityService(),
      'main_uncaught_exception',
      error,
    );
    void (async (): Promise<void> => {
      try {
        await Promise.all([
          settleQueuedChatCommandsBeforeExit(),
          Promise.race([
            Promise.allSettled([
              cleanupRuntimeResources('fatal-exit'),
              flushDesktopInstrumentation(),
            ]),
            new Promise<void>((resolve) => {
              setTimeout(resolve, 1000);
            }),
          ]),
        ]);
      } finally {
        process.exit(1);
      }
    })();
  });

  process.on('SIGINT', (): void => {
    exitAfterSignalCleanup(130);
  });

  process.on('SIGTERM', (): void => {
    exitAfterSignalCleanup(143);
  });

  app.on('browser-window-created', (_event, window): void => {
    exitWhenWindowsSessionEnds(window, {
      hasChatCommandsInFlight,
      exit: () => exitAfterSignalCleanup(0),
    });
  });
}

function getIconPath(): string {
  return resolveAppIconPath({
    isDev: is.dev,
    platform: hostOperatingSystem(),
    resourcesPath: process.resourcesPath,
    baseDir: __dirname,
    pathExists: (candidate) => existsSync(candidate),
  });
}

function saveWindowState(win: BrowserWindow): Promise<void> {
  return saveWindowStateWithWriter(win, writePreferencesFile);
}

function debouncedSaveWindowState(win: BrowserWindow): void {
  if (windowStateSaveTimeout !== null) {
    clearTimeout(windowStateSaveTimeout);
  }
  windowStateSaveTimeout = setTimeout(() => {
    windowStateSaveTimeout = null;
    void saveWindowState(win);
  }, 500);
}

function cancelDebouncedSaveAndFlush(win: BrowserWindow): Promise<void> {
  if (windowStateSaveTimeout !== null) {
    clearTimeout(windowStateSaveTimeout);
    windowStateSaveTimeout = null;
  }
  return saveWindowState(win);
}

function saveAppAdvisorWindowState(win: BrowserWindow): Promise<void> {
  return saveAppAdvisorWindowStateWithWriter(win, writePreferencesFile);
}

function debouncedSaveAppAdvisorWindowState(win: BrowserWindow): void {
  if (appAdvisorWindowStateSaveTimeout !== null) {
    clearTimeout(appAdvisorWindowStateSaveTimeout);
  }
  appAdvisorWindowStateSaveTimeout = setTimeout(() => {
    appAdvisorWindowStateSaveTimeout = null;
    void saveAppAdvisorWindowState(win);
  }, 500);
}

function cancelDebouncedAppAdvisorWindowStateAndFlush(
  win: BrowserWindow,
): Promise<void> {
  if (appAdvisorWindowStateSaveTimeout !== null) {
    clearTimeout(appAdvisorWindowStateSaveTimeout);
    appAdvisorWindowStateSaveTimeout = null;
  }
  return saveAppAdvisorWindowState(win);
}

function getAppAdvisorWindowState(): AppAdvisorWindowState {
  const win = appAdvisorWindow;
  const mainWindowOpen =
    mainWindow !== null && !mainWindow.isDestroyed() && !mainWindowPageDown;
  if (!win || win.isDestroyed()) {
    return {
      open: false,
      onScreen: false,
      focused: false,
      layout: 'full',
      mainWindowOpen,
      rendererReady: false,
    };
  }
  return {
    open: isAppAdvisorVisible(),
    onScreen: isAppAdvisorOnScreen(),
    mainWindowOpen,
    focused: isAppAdvisorFocused(),
    layout: currentAppAdvisorLayout(),
    floatingSize: appAdvisorFloatingSize,
    rendererReady: appAdvisorWindowReady,
    ...(appAdvisorHost
      ? { minimized: appAdvisorMinimized && !isAppAdvisorVisible() }
      : {}),
  };
}

function setAppAdvisorFloatingSize(size: unknown): AppAdvisorWindowState {
  if (
    typeof size === 'object' &&
    size !== null &&
    'width' in size &&
    'height' in size &&
    typeof size.width === 'number' &&
    typeof size.height === 'number' &&
    Number.isFinite(size.width) &&
    Number.isFinite(size.height)
  ) {
    const next = clampAppAdvisorFloatingSize({
      width: size.width,
      height: size.height,
    });
    if (
      next.width !== appAdvisorFloatingSize.width ||
      next.height !== appAdvisorFloatingSize.height
    ) {
      appAdvisorFloatingSize = next;
      appAdvisorHost?.refit();
      broadcastAppAdvisorWindowState();
    }
  }
  return getAppAdvisorWindowState();
}

function appAdvisorInMainWindow(): boolean {
  const placement = appAdvisorHost?.placement;
  return placement === 'floating' || placement === 'docked';
}

let appAdvisorDockRequestSeq = 0;

function isFiniteDockNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

async function setAppAdvisorDock(
  sender: WebContents,
  request: unknown,
): Promise<AppAdvisorDockResult> {
  const main = mainWindow;
  const host = appAdvisorHost;
  if (
    !main ||
    main.isDestroyed() ||
    sender !== main.webContents ||
    !host ||
    typeof request !== 'object' ||
    request === null ||
    !('rect' in request) ||
    !('visible' in request) ||
    typeof request.visible !== 'boolean'
  ) {
    return { state: getAppAdvisorWindowState() };
  }
  const { rect, visible } = request;
  const seq = ++appAdvisorDockRequestSeq;
  let dipRect: Electron.Rectangle | null = null;
  if (rect !== null) {
    if (
      typeof rect !== 'object' ||
      !('x' in rect) ||
      !('y' in rect) ||
      !('width' in rect) ||
      !('height' in rect) ||
      !isFiniteDockNumber(rect.x) ||
      !isFiniteDockNumber(rect.y) ||
      !isFiniteDockNumber(rect.width) ||
      !isFiniteDockNumber(rect.height)
    ) {
      return { state: getAppAdvisorWindowState() };
    }
    const zoom = main.webContents.getZoomFactor();
    dipRect = {
      x: Math.round(rect.x * zoom),
      y: Math.round(rect.y * zoom),
      width: Math.max(0, Math.round(rect.width * zoom)),
      height: Math.max(0, Math.round(rect.height * zoom)),
    };
  }
  let frame: string | undefined;
  const contents = appAdvisorViewContents;
  if (
    'captureFrame' in request &&
    request.captureFrame === true &&
    host.placement === 'docked' &&
    contents &&
    !contents.isDestroyed()
  ) {
    try {
      const image = await contents.capturePage();
      if (!image.isEmpty()) frame = image.toDataURL();
    } catch {}
    if (seq !== appAdvisorDockRequestSeq) {
      return { state: getAppAdvisorWindowState() };
    }
  }
  const wasOnScreen = isAppAdvisorOnScreen();
  host.setDock(dipRect, visible);
  appAdvisorDockAwaitingReport = false;
  refreshAppAdvisorBrowserPlacement();
  if (isAppAdvisorOnScreen() !== wasOnScreen) broadcastAppAdvisorWindowState();
  return { state: getAppAdvisorWindowState(), ...(frame ? { frame } : {}) };
}

function markMainWindowPageDown(): void {
  mainWindowRendererReady = false;
  mainWindowPageDown = true;
  holdHookChatNotices();
  appAdvisorDockAwaitingReport = true;
  refreshAppAdvisorBrowserPlacement();
  broadcastAppAdvisorWindowState();
}

function appAdvisorBrowserViewPlacement(
  host: BrowserWindow,
): BrowserViewPlacement | null {
  if (host !== appAdvisorWindow) return null;
  const area = appAdvisorHost?.dockedArea();
  if (!area) return null;
  return {
    window: area.window,
    origin: { x: area.rect?.x ?? 0, y: area.rect?.y ?? 0 },
    visible: area.visible && !appAdvisorDockAwaitingReport,
  };
}

function refreshAppAdvisorBrowserPlacement(): void {
  const host = appAdvisorWindow;
  if (!host || host.isDestroyed()) return;
  getBrowserService()?.refreshViewPlacement(host);
}

function broadcastAppAdvisorWindowState(): void {
  notifyShownChatsChanged();
  const state = getAppAdvisorWindowState();
  sendToWindowDetailed(
    mainWindow,
    IPC_CHANNELS.appAdvisorWindowStateChanged,
    state,
  );
  sendToWindowDetailed(
    appAdvisorWindow,
    IPC_CHANNELS.appAdvisorWindowStateChanged,
    state,
  );
}

function sendAppAdvisorWindowCommand(requested: AppAdvisorWindowCommand): void {
  const command = commandForSender(requested, getWorkspaceContextService());
  if (command === null) return;
  if (
    appAdvisorWindow &&
    !appAdvisorWindow.isDestroyed() &&
    appAdvisorWindowReady
  ) {
    sendToWindowDetailed(
      appAdvisorWindow,
      IPC_CHANNELS.appAdvisorWindowCommand,
      command,
    );
    return;
  }

  if (APP_ADVISOR_SELECTION_COMMAND_TYPES.has(command.type)) {
    pendingAppAdvisorWindowCommands = pendingAppAdvisorWindowCommands.filter(
      (entry) => !APP_ADVISOR_SELECTION_COMMAND_TYPES.has(entry.type),
    );
  }
  pendingAppAdvisorWindowCommands.push(command);
}

const botFirstPromptClaims = createBotFirstPromptClaims();

const beginAppAdvisorWindowSelection = createLatestWindowSelection(
  sendAppAdvisorWindowCommand,
);

async function sendAppAdvisorWindowRequestCommands(
  request?: AppAdvisorWindowOpenRequest,
  sendCommand: (
    command: AppAdvisorWindowCommand,
  ) => void = sendAppAdvisorWindowCommand,
  pairedSender = false,
): Promise<{
  readonly archivedChat: boolean;
  readonly customBot: boolean;
}> {
  let archivedChat = false;
  const departed = (): boolean =>
    isPromptSenderGone(request, getWorkspaceContextService());
  if (departed()) return { archivedChat, customBot: false };
  let leavesShownBot = false;
  const send = (command: AppAdvisorWindowCommand): void => {
    if (!appAdvisorWindowCommandKeepsShownBot(command)) leavesShownBot = true;
    sendCommand(command);
  };
  const botTarget = await admitBotWindowTarget(
    request,
    {
      assertBotAvailable: async (projectId) => {
        const { assertBotTurnHomeAvailable } = await import('./bots/bot-home');
        return assertBotTurnHomeAvailable(projectId);
      },
      ensurePrimary: async (customBotId) => {
        const [{ ensureBotPrimaryReady }, { captureLocalBotEffectAdmission }] =
          await Promise.all([
            import('./bots/primary-provisioning'),
            import('./bots/bot-effect-admission'),
          ]);
        await ensureBotPrimaryReady(
          customBotId,
          captureLocalBotEffectAdmission(customBotId),
        );
      },
      readSavedProjectName: async (projectId) => {
        const { readSavedProjectName } = await import('./bots/identity-block');
        return readSavedProjectName(projectId);
      },
      readPrimaryChatId: async (customBotId) => {
        const { readPersonSendPrimaryChatId } =
          await import('./bots/bot-chat-scope');
        return readPersonSendPrimaryChatId(customBotId);
      },
      firstPromptHeld: async (customBotId, chatId, userMessageId) => {
        const { agentSendHeld } =
          await import('./agent-messaging/send-orchestration');
        return agentSendHeld(
          {
            projectId: projectIdForBotId(customBotId),
            worktreeId: BOT_PRIMARY_SCOPE_ID,
            chatId,
          },
          { commandId: `bot-first-prompt-${userMessageId}`, userMessageId },
        );
      },
    },
    pairedSender,
  );
  const selectionProjectId = botWindowSelectionProjectId(botTarget);
  const customBotSelection = selectionProjectId !== APP_ADVISOR_PROJECT_ID;
  if (request?.userMessageId && !request.chatId) {
    throw new Error('userMessageId requires chatId.');
  }
  if (request?.delegationId !== undefined && !request.chatId) {
    throw new Error('delegationId requires chatId.');
  }
  const selections: (
    | AppAdvisorSelectChatCommand
    | AppAdvisorSelectEntryCommand
    | AppAdvisorNewEntryCommand
    | AppAdvisorOpenArchivedOverviewCommand
  )[] = [];
  if (request?.chatId) {
    validateId(request.chatId, 'chatId');
    if (request.delegationId !== undefined) {
      validateId(request.delegationId, 'delegationId');
    }
    if (request.userMessageId) {
      validateId(request.userMessageId, 'userMessageId');
    }
    ({ archived: archivedChat } = await resolveBotWindowChat(
      selectionProjectId,
      request.chatId,
      botWindowChatReads(isBotsExperimentEnabled),
    ));
    selections.push({
      type: 'select_chat',
      chatId: request.chatId,
      ...(!archivedChat && request.delegationId !== undefined
        ? { delegationId: request.delegationId }
        : {}),
      ...(request.userMessageId
        ? { userMessageId: request.userMessageId }
        : {}),
    });
  }
  if (request?.workEntryId) {
    validateId(request.workEntryId, 'workEntryId');
    const entries = await listWorkEntries(selectionProjectId);
    if (!entries.some((entry) => entry.id === request.workEntryId)) {
      throw new Error(
        customBotSelection
          ? `Unknown Bot Task ${request.workEntryId}.`
          : `Unknown App Advisor work entry ${request.workEntryId}.`,
      );
    }
    selections.push({ type: 'select_entry', entryId: request.workEntryId });
  }
  const newEntryPlacement = botWindowNewEntryPlacement(request, botTarget);
  if (newEntryPlacement === 'select') {
    selections.push({ type: 'new_entry' });
  }
  if (customBotSelection && request?.archivedOverview !== undefined) {
    selections.push({ type: 'open_archived_overview' });
  }
  const opensSettings = request?.openSettings === true;
  const botSelection = customBotSelection
    ? selections[selections.length - 1]
    : undefined;
  if (botTarget !== null && !opensSettings)
    send({
      type: 'select_bot',
      botId: botTarget.botId,
      ...(botTarget.contextProject === undefined
        ? {}
        : { contextProject: botTarget.contextProject }),
      ...(request?.forBotWork === true ? { forBotWork: true } : {}),
      ...(botSelection === undefined ? {} : { select: botSelection }),
    });
  if (botSelection === undefined) {
    for (const command of selections) send(command);
  }
  if (departed()) return { archivedChat, customBot: customBotSelection };
  const taken = takeBotFirstPrompt(botTarget, botFirstPromptClaims);
  const firstPrompt =
    taken && commandForSender(taken, getWorkspaceContextService());
  if (firstPrompt !== null) send(firstPrompt);
  if (request?.archivedContainer) {
    const { containerId, tab, chatId, planId } = request.archivedContainer;
    validateId(containerId, 'containerId');
    if (chatId) validateId(chatId, 'chatId');
    if (planId) validateId(planId, 'planId');
    await readArchivedContainerManifest(APP_ADVISOR_PROJECT_ID, containerId);
    send({
      type: 'open_archived_container',
      containerId,
      ...(tab ? { tab } : {}),
      ...(chatId ? { chatId } : {}),
      ...(planId ? { planId } : {}),
    });
  }
  if (request?.archivedOverview && !customBotSelection) {
    if (request.archivedOverview.requestId) {
      validateId(request.archivedOverview.requestId, 'requestId');
    }
    send({
      type: 'open_archived_overview',
      ...(request.archivedOverview.openEmptyTrashConfirmation === true
        ? { openEmptyTrashConfirmation: true }
        : {}),
      ...(request.archivedOverview.requestId
        ? { requestId: request.archivedOverview.requestId }
        : {}),
    });
  }
  if (request?.archiveWorkEntryId !== undefined) {
    validateId(request.archiveWorkEntryId, 'archiveWorkEntryId');
    const entries = await listWorkEntries(APP_ADVISOR_PROJECT_ID);
    if (!entries.some((entry) => entry.id === request.archiveWorkEntryId)) {
      throw new Error(
        `Unknown App Advisor work entry ${request.archiveWorkEntryId}.`,
      );
    }
    send({ type: 'archive_entry', entryId: request.archiveWorkEntryId });
  }
  if (newEntryPlacement === 'command') {
    send({ type: 'new_entry' });
  }
  if (opensSettings) {
    send({
      type: 'open_settings',
      ...(botTarget === null ? {} : { botId: botTarget.botId }),
      ...(botTarget !== null &&
      botTarget.botId !== APP_ADVISOR_BOT_ID &&
      request?.settingsFocus === 'workAtOnce'
        ? { focus: 'workAtOnce' as const }
        : {}),
    });
  }
  if (request?.quickPrompt?.trim()) {
    const chatId = request.quickPromptChatId ?? randomUUID();
    const userMessageId = request.quickPromptUserMessageId ?? randomUUID();
    validateId(userMessageId, 'quickPromptUserMessageId');
    const { resolveQuickPromptTarget } =
      await import('./app-advisor/quick-prompt-target');
    if (departed()) return { archivedChat, customBot: customBotSelection };
    const { entryId, removeEntryOnFailure, replaceActiveEmpty } =
      await resolveQuickPromptTarget(request, chatId);
    const command = commandForSender(
      {
        type: 'send_quick_prompt',
        promptOwner: request.promptOwner,
        text: request.quickPromptFileReferences?.length
          ? request.quickPrompt
          : request.quickPrompt.trim(),
        ...(request.quickPromptFileReferences?.length
          ? { fileReferences: request.quickPromptFileReferences }
          : {}),
        ...(request.quickPromptPlanMode !== undefined
          ? { planMode: request.quickPromptPlanMode }
          : {}),
        entryId,
        removeEntryOnFailure,
        replaceActiveEmpty,
        ...(request.quickPromptTitle?.trim()
          ? { title: request.quickPromptTitle.trim() }
          : {}),
        chatId,
        userMessageId,
        ...(request.quickPromptModel
          ? { model: request.quickPromptModel }
          : {}),
        ...(request.quickPromptProviderType
          ? { providerType: request.quickPromptProviderType }
          : {}),
        ...(request.quickPromptModelConfig
          ? { modelConfig: request.quickPromptModelConfig }
          : {}),
        ...(request.quickPromptThinkingLevel
          ? { thinkingLevel: request.quickPromptThinkingLevel }
          : {}),
        ...(request.quickPromptPluginSelections
          ? { pluginSelections: request.quickPromptPluginSelections }
          : {}),
        ...(request.quickPromptPackageOverlay
          ? { packageOverlay: request.quickPromptPackageOverlay }
          : {}),
        ...(request.quickPromptApprovalMode
          ? { approvalMode: request.quickPromptApprovalMode }
          : {}),
        ...(request.quickPromptInitiationSource
          ? { initiationSource: request.quickPromptInitiationSource }
          : {}),
        ...(request.quickPromptAutomationName
          ? { automationName: request.quickPromptAutomationName }
          : {}),
      },
      getWorkspaceContextService(),
    );
    if (command === null)
      return { archivedChat, customBot: customBotSelection };
    send(command);
  }
  return {
    archivedChat,
    customBot: showsCustomBotAfterRequest(botTarget, {
      leavesShownBot,
      reportedBotId: getLatestAppAdvisorWindowUiState().botId,
    }),
  };
}

function sendChatWindowCommand(command: ChatWindowCommand): boolean {
  const delivery = sendToWindowDetailed(
    mainWindow,
    IPC_CHANNELS.chatWindowCommand,
    command,
  );
  return delivery.delivered;
}

function flushPendingAppAdvisorWindowCommands(): void {
  const commands = pendingAppAdvisorWindowCommands;
  pendingAppAdvisorWindowCommands = [];
  for (const command of commands) {
    sendAppAdvisorWindowCommand(command);
  }
}

function scheduleAppAdvisorAskUserRedelivery(win: BrowserWindow): void {
  setTimeout(() => {
    if (
      appAdvisorWindow !== win ||
      win.isDestroyed() ||
      !appAdvisorWindowReady
    ) {
      return;
    }
    redeliverPendingAppAdvisorAskUserRequests(getAppAdvisorWindow);
  }, 0);
}

function isAllowedRendererFrameNavigation(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'about:') {
      return true;
    }

    const devServerUrl = process.env['ELECTRON_RENDERER_URL'];
    if (is.dev && devServerUrl) {
      return parsed.origin === new URL(devServerUrl).origin;
    }
  } catch {}
  return false;
}

function markAppAdvisorWindowRendererReady(
  sender?: WebContents,
): AppAdvisorWindowState {
  const win = appAdvisorWindow;
  if (
    !win ||
    win.isDestroyed() ||
    sender !== rendererContentsOf(win.webContents)
  ) {
    return getAppAdvisorWindowState();
  }
  appAdvisorWindowReady = true;
  flushPendingAppAdvisorWindowCommands();
  scheduleAppAdvisorAskUserRedelivery(win);
  broadcastAppAdvisorWindowState();
  return getAppAdvisorWindowState();
}

function sendAutoArchiveNotification(
  window: RendererSurfaceWindow,
  notification: AutoArchiveNotification,
): void {
  if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
    sendToWebContents(
      window.webContents,
      IPC_CHANNELS.autoArchiveCompleted,
      notification,
    );
  }
}

function flushPendingAutoArchiveNotifications(): void {
  const win = mainWindow;
  if (
    !mainWindowRendererReady ||
    !win ||
    win.isDestroyed() ||
    win.webContents.isDestroyed()
  ) {
    return;
  }
  const notifications = pendingAutoArchiveNotifications;
  pendingAutoArchiveNotifications = [];
  for (const notification of notifications) {
    sendAutoArchiveNotification(win, notification);
  }
}

function publishAutoArchiveNotification(
  notification: AutoArchiveNotification,
): void {
  const win = mainWindow;
  if (
    !mainWindowRendererReady ||
    !win ||
    win.isDestroyed() ||
    win.webContents.isDestroyed()
  ) {
    pendingAutoArchiveNotifications.push(notification);
  } else {
    sendAutoArchiveNotification(win, notification);
  }
  const advisorWindow = appAdvisorWindow;
  if (appAdvisorWindowReady && advisorWindow) {
    sendAutoArchiveNotification(advisorWindow, notification);
  }
}

function configureSafeNavigation(
  win: RendererSurfaceWindow,
  overlayLayerWindow?: BrowserWindow,
): void {
  win.webContents.setWindowOpenHandler((details) => {
    if (overlayLayerWindow && !overlayLayerWindow.isDestroyed()) {
      const slot = decideOverlayLayerWindowOpen(
        details,
        win.webContents.id,
        win.webContents.id,
      );
      if (slot) {
        return overlayLayerHost.createWindowOpenResponse(
          overlayLayerWindow,
          slot,
          win.webContents,
        );
      }
    }
    const safeSchemes = new Set(['http:', 'https:', 'mailto:']);
    try {
      const parsed = new URL(details.url);
      if (safeSchemes.has(parsed.protocol)) {
        void (
          isOpenExternallyClick(details)
            ? openExternalGuarded(details.url)
            : routeSafeNavigation({
                url: details.url,
                sender: win.webContents,
                source: 'app-link',
              })
        ).catch(() => undefined);
      }
    } catch {}
    return { action: 'deny' };
  });

  win.webContents.on('will-navigate', (event, url): void => {
    const devServerUrl = process.env['ELECTRON_RENDERER_URL'];
    if (is.dev && devServerUrl) {
      try {
        if (new URL(url).origin === new URL(devServerUrl).origin) {
          return;
        }
      } catch {}
    }
    event.preventDefault();
    const safeSchemes = new Set(['http:', 'https:', 'mailto:']);
    try {
      const parsed = new URL(url);
      if (safeSchemes.has(parsed.protocol)) {
        void routeSafeNavigation({
          url,
          sender: win.webContents,
          source: 'app-link',
        }).catch(() => undefined);
      }
    } catch {}
  });

  win.webContents.on('will-frame-navigate', (details): void => {
    if (details.isMainFrame || isAllowedRendererFrameNavigation(details.url)) {
      return;
    }
    details.preventDefault();
  });
}

function destroyAppAdvisorWindow(win: BrowserWindow): Promise<void> {
  return new Promise((resolve) => {
    win.once('closed', () => resolve());
    win.destroy();
  });
}

function whenAppAdvisorPainted(
  contents: WebContents,
  layout: AppAdvisorWindowLayout,
  size: { width: number; height: number },
): Promise<void> {
  if (contents.isDestroyed()) return Promise.resolve();
  const probe = appAdvisorPaintProbe({
    layout,
    size,
    zoom: contents.getZoomFactor(),
    waitMs: APP_ADVISOR_PAINT_WAIT_MS,
  });
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, APP_ADVISOR_PAINT_WAIT_MS);
    contents
      .executeJavaScript(probe)
      .catch(() => undefined)
      .finally(() => {
        clearTimeout(timer);
        resolve();
      });
  });
}

async function createAppAdvisorWindowIfMissing(
  openLayout?: AppAdvisorWindowLayout,
): Promise<BrowserWindow> {
  const openWindow = (): BrowserWindow | null =>
    appAdvisorWindow && !appAdvisorWindow.isDestroyed()
      ? appAdvisorWindow
      : null;
  const remake = await mayRemakeAppAdvisorWindow(
    () =>
      openWindow() !== null &&
      shouldRemakeAppAdvisorWindow({
        hostsView: appAdvisorHost !== null,
        earlyAccess: true,
        visible: isAppAdvisorVisible(),
        unsentDraft: getLatestAppAdvisorWindowUiState().hasUnsentDraft === true,
      }),
    () => projectChatsWork(APP_ADVISOR_PROJECT_ID, APP_ADVISOR_CHATS_WAIT_MS),
  );
  const existing = openWindow();
  if (existing && !remake) {
    return existing;
  }
  if (appAdvisorWindowCreating) {
    return appAdvisorWindowCreating;
  }

  appAdvisorWindowCreating = (async (): Promise<BrowserWindow> => {
    if (existing && !existing.isDestroyed()) {
      await destroyAppAdvisorWindow(existing);
    }
    await initializeAppAdvisorWorkspace();
    const preferences = await readPreferencesFile();
    const minimum = scaledMinimumSize(
      APP_ADVISOR_MIN_SIZE,
      uiScaleToZoomFactor(preferences.uiScale),
      workAreaForBounds(preferences.appAdvisorDialogBounds),
    );
    const validatedBounds = validateWindowBounds(
      preferences.appAdvisorDialogBounds,
      { minWidth: minimum.width, minHeight: minimum.height },
    );
    const initialWidth =
      validatedBounds?.width ??
      Math.max(
        minimum.width,
        Math.min(
          DEFAULT_WINDOW_WIDTH,
          screen.getPrimaryDisplay().workArea.width,
        ),
      );
    const windowOptions: Electron.BrowserWindowConstructorOptions = {
      width: initialWidth,
      height: Math.max(validatedBounds?.height ?? 680, minimum.height),
      minWidth: minimum.width,
      minHeight: minimum.height,
      show: false,
      title: ORCHESTRATOR_LABEL,
      icon: getIconPath(),
      ...getWindowTitleBarOptions({
        titleBarStyle: 'hiddenInset',
        trafficLightPosition: appAdvisorWindowButtonPosition(
          uiScaleToZoomFactor(preferences.uiScale),
        ),
      }),
      autoHideMenuBar: true,
      webPreferences: {
        preload: join(__dirname, '../preload/index.js'),
        sandbox: false,
        contextIsolation: true,
        spellcheck: true,
        ...uiZoomWebPreferences(preferences.uiScale),
      },
    };

    if (validatedBounds) {
      windowOptions.x = validatedBounds.x;
      windowOptions.y = validatedBounds.y;
    }

    const win = new BrowserWindow(windowOptions);
    const initialLayout: AppAdvisorWindowLayout =
      openLayout === 'full' || !mainWindow || mainWindow.isDestroyed()
        ? 'full'
        : openLayout === 'docked'
          ? 'docked'
          : 'floating';
    const view = new WebContentsView({
      webPreferences: {
        ...windowOptions.webPreferences,
        additionalArguments: [appAdvisorInitialLayoutArgument(initialLayout)],
      },
    });
    const contents = view?.webContents ?? win.webContents;
    const rendererSurface: RendererSurfaceWindow = view
      ? {
          isDestroyed: (): boolean => contents.isDestroyed(),
          webContents: contents,
        }
      : win;
    view?.setBackgroundColor('#00000000');
    if (view) {
      attachInputGuardsToContents(contents);
      attachEditableContextMenuToContents(contents, () =>
        appAdvisorInMainWindow() ? mainWindow : win,
      );
      attachLinkContextMenuToContents(
        contents,
        () => (appAdvisorInMainWindow() ? mainWindow : win),
        linkContextMenuDeps(contents),
      );
    }
    appAdvisorViewContents = view ? contents : null;
    appAdvisorView = view ?? null;
    appAdvisorPanelZoom = uiScaleToZoomFactor(preferences.uiScale);
    const stopHostingRenderer = view
      ? hostRendererInView(win.webContents, () =>
          contents.isDestroyed() ? null : contents,
        )
      : null;
    if (view) {
      const host = new AppAdvisorViewHost<WebContentsView, BrowserWindow>({
        view,
        shell: win,
        getMainWindow: (): BrowserWindow | null => mainWindow,
        floatingBounds: (content): Electron.Rectangle =>
          floatingAppAdvisorBounds(
            content,
            appAdvisorPanelZoom,
            appAdvisorFloatingSize,
          ),
        onPlacementChange: (): void => {
          refreshAppAdvisorBrowserPlacement();
          broadcastAppAdvisorWindowState();
        },
        whenPainted: (layout, size): Promise<void> =>
          whenAppAdvisorPainted(contents, layout, size),
      });
      appAdvisorHost = host;
      if (initialLayout === 'full' || !host.park()) host.showFull();
      registerUiZoomContents(contents, (zoom): void => {
        appAdvisorPanelZoom = zoom;
        host.refit();
      });
      contents.on('focus', broadcastAppAdvisorWindowState);
      contents.on('blur', broadcastAppAdvisorWindowState);
    }
    registerIpcSurface(contents, 'app-advisor');
    registerUiZoomMinimumSize(win, APP_ADVISOR_MIN_SIZE);
    registerUiZoomWindowButtons(win, appAdvisorWindowButtonPosition);
    appAdvisorWindow = win;
    appAdvisorWindowReady = false;

    win.on('resize', () => {
      if (!win.isDestroyed()) debouncedSaveAppAdvisorWindowState(win);
    });
    win.on('move', () => {
      if (!win.isDestroyed()) debouncedSaveAppAdvisorWindowState(win);
    });
    win.on('show', broadcastAppAdvisorWindowState);
    win.on('hide', broadcastAppAdvisorWindowState);
    win.on('focus', broadcastAppAdvisorWindowState);
    win.on('blur', broadcastAppAdvisorWindowState);
    win.on('minimize', broadcastAppAdvisorWindowState);
    win.on('restore', broadcastAppAdvisorWindowState);
    win.on('hide', () => {
      void cancelDebouncedAppAdvisorWindowStateAndFlush(win);
    });
    win.on('close', (event) => {
      if (appIsQuitting) {
        return;
      }
      event.preventDefault();
      dropWaitingAppAdvisorPresentation(win);
      void cancelDebouncedAppAdvisorWindowStateAndFlush(win);
      win.hide();
      broadcastAppAdvisorWindowState();
    });
    win.on('closed', () => {
      dropWaitingAppAdvisorPresentation(win);
      if (appAdvisorWindow === win) {
        appAdvisorWindow = null;
        appAdvisorMinimized = false;
        appAdvisorHost?.dispose();
        appAdvisorHost = null;
        stopHostingRenderer?.();
        if (view && !contents.isDestroyed()) contents.close();
        appAdvisorViewContents = null;
        appAdvisorView = null;
        sendToWindowDetailed(
          mainWindow,
          IPC_CHANNELS.appAdvisorWindowUiStateChanged,
          clearLatestAppAdvisorWindowSelection(),
        );
      }
      if (appAdvisorWindowStateSaveTimeout !== null) {
        clearTimeout(appAdvisorWindowStateSaveTimeout);
        appAdvisorWindowStateSaveTimeout = null;
      }
      pendingAppAdvisorWindowCommands = [];
      appAdvisorWindowReady = false;
      broadcastAppAdvisorWindowState();
    });

    configureSafeNavigation(rendererSurface, view ? win : undefined);
    if (view) {
      overlayLayerHost.observeWindow(win);
      overlayLayerHost.observeOpener(contents);
    }

    contents.on('did-finish-load', (): void => {
      appAdvisorWindowReady = false;
      if (view) {
        reassertUiZoomAfterLoadForContents(contents);
      } else {
        reassertUiZoomAfterLoad(win);
      }
    });

    contents.on(
      'did-fail-load',
      (
        _event,
        errorCode,
        errorDescription,
        _validatedURL,
        isMainFrame,
      ): void => {
        if (!isMainFrame || errorCode === -3) return;
        getObservabilityService().recordAppDiagnostic({
          version: 1,
          timestamp: new Date().toISOString(),
          kind: 'renderer_did_fail_load',
          reason: `app_advisor_window:${errorDescription} (code ${String(
            errorCode,
          )})`,
        });
      },
    );

    contents.on('console-message', (details): void => {
      if (
        details.level !== 'error' &&
        details.level !== 'warning' &&
        !details.message.startsWith('[renderer]')
      ) {
        return;
      }
      if (details.level === 'error' || details.level === 'warning') {
        getObservabilityService().recordAppDiagnostic({
          version: 1,
          timestamp: new Date().toISOString(),
          kind:
            details.level === 'error'
              ? 'renderer_console_error'
              : 'renderer_console_warning',
          reason: `app_advisor_window:${details.message}`,
          ...(details.sourceId ? { sourceId: details.sourceId } : {}),
          ...(details.lineNumber > 0 ? { lineNumber: details.lineNumber } : {}),
        });
      }
    });

    contents.on('render-process-gone', (_event, details): void => {
      appAdvisorWindowReady = false;
      getExecutionObservabilityIngest().recordAppDiagnostic({
        version: 1,
        timestamp: new Date().toISOString(),
        kind: 'renderer_process_gone',
        reason: `app_advisor_window:${details.reason}`,
        exitCode: details.exitCode,
        rendererSurface: 'app_advisor_window',
      });

      if (
        details.reason === 'clean-exit' ||
        appIsQuitting ||
        appAdvisorRendererRecoveryReloadPending ||
        win.isDestroyed()
      ) {
        return;
      }

      appAdvisorRendererRecoveryReloadPending = true;
      getObservabilityService().recordAppDiagnostic({
        version: 1,
        timestamp: new Date().toISOString(),
        kind: 'renderer_reload_scheduled',
        reason: `app_advisor_window:${details.reason}`,
        exitCode: details.exitCode,
      });
      setTimeout((): void => {
        appAdvisorRendererRecoveryReloadPending = false;
        if (
          appIsQuitting ||
          win.isDestroyed() ||
          contents.isDestroyed() ||
          rendererOrigin.fallbackInProgress()
        ) {
          return;
        }
        contents.once('did-finish-load', (): void => {
          getObservabilityService().recordAppDiagnostic({
            version: 1,
            timestamp: new Date().toISOString(),
            kind: 'renderer_reload_finished',
            reason: 'app_advisor_window',
          });
        });
        getObservabilityService().recordAppDiagnostic({
          version: 1,
          timestamp: new Date().toISOString(),
          kind: 'renderer_reload_started',
          reason: 'app_advisor_window',
        });
        contents.reload();
      }, 250);
    });

    contents.on('unresponsive', (): void => {
      getObservabilityService().recordAppDiagnostic({
        version: 1,
        timestamp: new Date().toISOString(),
        kind: 'renderer_unresponsive',
        reason: 'app_advisor_window:unresponsive',
      });
    });

    contents.on('responsive', (): void => {
      getObservabilityService().recordAppDiagnostic({
        version: 1,
        timestamp: new Date().toISOString(),
        kind: 'renderer_responsive',
        reason: 'app_advisor_window:responsive',
      });
    });

    if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
      await (view ? contents : win).loadURL(
        appAdvisorDevServerUrl(process.env['ELECTRON_RENDERER_URL']),
      );
    } else {
      await rendererOrigin.loadWindow({
        surface: 'app-advisor',
        window: view
          ? {
              isDestroyed: (): boolean => contents.isDestroyed(),
              loadURL: (url: string): Promise<void> => contents.loadURL(url),
              loadFile: (
                filePath: string,
                options?: { search?: string },
              ): Promise<void> => contents.loadFile(filePath, options),
              webContents: contents,
            }
          : win,
      });
    }

    return win;
  })().finally(() => {
    appAdvisorWindowCreating = null;
  });

  return appAdvisorWindowCreating;
}

async function applyAppAdvisorWindowLayout(
  win: BrowserWindow,
  requested: AppAdvisorWindowLayout | undefined,
  stillWanted: () => boolean,
): Promise<AppAdvisorWindowLayout | 'superseded' | null> {
  const host = appAdvisorHost;
  if (!host) return null;
  const layout = resolveAppAdvisorWindowLayout({
    requested,
    current: currentAppAdvisorLayout(),
    visible: isAppAdvisorVisible(),
    earlyAccess: true,
  });
  return placeAppAdvisorView(host, layout, {
    hideFullWindow: async (): Promise<void> => {
      if (!win.isVisible()) return;
      await cancelDebouncedAppAdvisorWindowStateAndFlush(win);
      if (stillWanted()) win.hide();
    },
    stillWanted,
  });
}

let appAdvisorPresentationGeneration = 0;
let appAdvisorWaitingGeneration: number | null = null;

function isAppAdvisorOpenWaiting(): boolean {
  if (appAdvisorWaitingGeneration !== appAdvisorPresentationGeneration) {
    return false;
  }
  const win = appAdvisorWindow;
  const main = mainWindow;
  return (
    (win !== null && !win.isDestroyed() && hasDeferredPresentation(win)) ||
    (main !== null && !main.isDestroyed() && hasDeferredPresentation(main))
  );
}

function dropWaitingAppAdvisorPresentation(win: BrowserWindow): void {
  appAdvisorPresentationGeneration += 1;
  appAdvisorWaitingGeneration = null;
  cancelDeferredPresentation(win);
}

function presentAppAdvisorPanel(
  request: AppAdvisorWindowOpenRequest | undefined,
  stillWanted: () => boolean,
): 'presented' | 'waiting' | 'dropped' {
  const main = mainWindow;
  if (!main || main.isDestroyed() || !shouldShowUiAutomationWindow()) {
    return 'dropped';
  }
  return presentWhenForegroundAllowed(
    main,
    (): void => {
      if (main.isMinimized()) main.restore();
      if (!main.isVisible()) main.show();
      if (request?.focus !== false) {
        main.focus();
        appAdvisorHost?.focus();
      }
    },
    { stillWanted },
  );
}

function isDesktopBotWorkOn(): boolean {
  return isBotsExperimentEnabled() && isBotWorkEnabled();
}

async function openAppAdvisorWindow(
  request?: AppAdvisorWindowOpenRequest,
): Promise<AppAdvisorWindowState> {
  if (request?.forBotWork === true && !isDesktopBotWorkOn())
    return getAppAdvisorWindowState();
  appAdvisorPresentationGeneration += 1;
  const presentation = appAdvisorPresentationGeneration;
  const stillWanted = (): boolean =>
    presentation === appAdvisorPresentationGeneration;
  const selection = beginAppAdvisorWindowSelection(request, stillWanted);
  const win = await createAppAdvisorWindowIfMissing(
    appAdvisorRequestedLayout(request),
  );
  const { archivedChat, customBot } = await sendAppAdvisorWindowRequestCommands(
    request,
    selection.send,
  );
  if (!stillWanted()) return getAppAdvisorWindowState();
  appAdvisorMinimized = false;
  const layout = await applyAppAdvisorWindowLayout(
    win,
    botWindowLayout(
      appAdvisorRequestedLayout(request, {
        archivedChat,
        docked: appAdvisorHost?.placement === 'docked',
      }),
      customBot,
    ),
    stillWanted,
  );
  if (layout === 'floating' || layout === 'docked') {
    if (presentAppAdvisorPanel(request, stillWanted) === 'waiting') {
      appAdvisorWaitingGeneration = presentation;
      mainWindow?.once('show', broadcastAppAdvisorWindowState);
    }
  } else if (layout !== 'superseded' && shouldShowUiAutomationWindow()) {
    const outcome = presentWhenForegroundAllowed(
      win,
      (): void => {
        win.show();
        if (win.isMinimized()) {
          win.restore();
        }
        if (request?.focus !== false) {
          win.focus();
          if (typeof win.moveTop === 'function') {
            win.moveTop();
          }
          appAdvisorHost?.focus();
        }
      },
      { stillWanted },
    );
    if (outcome === 'waiting') appAdvisorWaitingGeneration = presentation;
  }
  if (request?.focusComposer === true && layout !== 'superseded') {
    sendAppAdvisorWindowCommand({ type: 'focus_composer' });
  }
  broadcastAppAdvisorWindowState();
  return getAppAdvisorWindowState();
}

async function ensureAppAdvisorWindow(
  request?: AppAdvisorWindowOpenRequest,
): Promise<AppAdvisorWindowState> {
  const selection = beginAppAdvisorWindowSelection(request);
  await createAppAdvisorWindowIfMissing();
  await sendAppAdvisorWindowRequestCommands(request, selection.send);
  return getAppAdvisorWindowState();
}

async function closeAppAdvisorWindow(
  options?: unknown,
): Promise<AppAdvisorWindowCloseResult> {
  const win = appAdvisorWindow;
  if (!win || win.isDestroyed()) {
    appAdvisorPresentationGeneration += 1;
    return { open: false, focused: false, layout: 'full' };
  }
  const refusal = appAdvisorDockOnlyCloseRefusal({
    options,
    placement: appAdvisorHost?.placement ?? 'full',
  });
  if (refusal !== null) {
    return { ...getAppAdvisorWindowState(), dockOnlyClose: refusal };
  }
  dropWaitingAppAdvisorPresentation(win);
  appAdvisorMinimized = appAdvisorCloseLeavesBubble({
    options,
    floating: appAdvisorHost?.placement === 'floating',
  });
  if (
    appAdvisorHost?.placement === 'floating' ||
    appAdvisorHost?.placement === 'docked'
  ) {
    appAdvisorHost.hide();
  } else {
    await cancelDebouncedAppAdvisorWindowStateAndFlush(win);
    win.hide();
  }
  broadcastAppAdvisorWindowState();
  const state = getAppAdvisorWindowState();
  return isAppAdvisorDockOnlyClose(options)
    ? { ...state, dockOnlyClose: 'closed' }
    : state;
}

async function toggleAppAdvisorWindow(
  request?: AppAdvisorWindowOpenRequest,
): Promise<AppAdvisorWindowState> {
  if (isAppAdvisorVisible()) {
    return closeAppAdvisorWindow();
  }
  if (isAppAdvisorOpenWaiting() && appAdvisorWindow?.isMinimized() !== true) {
    return closeAppAdvisorWindow();
  }
  return openAppAdvisorWindow({ ...request, focus: true });
}

function reassertUiZoomAfterLoad(win: BrowserWindow): void {
  void readPreferencesFile()
    .then((prefs) => {
      applyUiZoomToWindow(win, uiScaleToZoomFactor(prefs.uiScale));
    })
    .catch(() => undefined);
}

function reassertUiZoomAfterLoadForContents(contents: WebContents): void {
  void readPreferencesFile()
    .then((prefs) => {
      if (!contents.isDestroyed()) {
        contents.setZoomFactor(uiScaleToZoomFactor(prefs.uiScale));
      }
    })
    .catch(() => undefined);
}

function createWindowWithState(preferences: PreferencesData): void {
  const minimum = scaledMinimumSize(
    MAIN_WINDOW_MIN_SIZE,
    uiScaleToZoomFactor(preferences.uiScale),
    workAreaForBounds(preferences.windowBounds),
  );
  const validatedBounds = validateWindowBounds(preferences.windowBounds, {
    minWidth: minimum.width,
    minHeight: minimum.height,
  });

  const windowOptions: Electron.BrowserWindowConstructorOptions = {
    width: Math.max(
      validatedBounds?.width ?? DEFAULT_WINDOW_WIDTH,
      minimum.width,
    ),
    height: Math.max(validatedBounds?.height ?? 900, minimum.height),
    minWidth: minimum.width,
    minHeight: minimum.height,
    show: hostOperatingSystem() === 'linux' && shouldShowUiAutomationWindow(),
    backgroundColor: getMainWindowStartupBackgroundColor(
      preferences.theme,
      nativeTheme.shouldUseDarkColors,
    ),
    title: BRAND.displayName,
    icon: getIconPath(),
    ...getWindowTitleBarOptions({
      titleBarStyle: 'hiddenInset',
      trafficLightPosition: macWindowButtonPosition(
        uiScaleToZoomFactor(preferences.uiScale),
      ),
    }),
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false,
      contextIsolation: true,
      spellcheck: true,
      ...getUiAutomationWindowWebPreferences(),
      ...uiZoomWebPreferences(preferences.uiScale),
    },
  };

  if (validatedBounds) {
    windowOptions.x = validatedBounds.x;
    windowOptions.y = validatedBounds.y;
  }

  mainWindowRendererReady = false;
  mainWindow = new BrowserWindow(windowOptions);
  const createdWindow = mainWindow;
  trackAppWindowBackground(createdWindow, { primary: true });
  createdWindow.on('focus', (): void => {
    recordDesktopInstanceEvent({
      event: 'window-focused',
      windowId: createdWindow.id,
    });
  });
  primaryWindowFocus.track(mainWindow);
  registerIpcSurface(mainWindow.webContents, 'main');
  overlayLayerHost.observeWindow(mainWindow);
  overlayLayerHost.observeOpener(mainWindow.webContents);
  const releaseUnsavedCloseGuard = (): void => {
    unsavedCloseGuard.handleRendererGone();
  };
  mainWindow.webContents.on('render-process-gone', releaseUnsavedCloseGuard);
  mainWindow.webContents.on('did-navigate', releaseUnsavedCloseGuard);
  mainWindow.webContents.once('destroyed', releaseUnsavedCloseGuard);
  registerUiZoomMinimumSize(mainWindow, MAIN_WINDOW_MIN_SIZE);
  registerUiZoomWindowButtons(mainWindow, macWindowButtonPosition);

  if (preferences.windowMaximized) {
    mainWindow.maximize();
  }
  if (preferences.windowFullScreen) {
    mainWindow.setFullScreen(true);
  }

  attachMainWindowStateTracking(mainWindow, {
    getCurrentWindow: () => mainWindow,
    debouncedSaveWindowState,
    saveWindowState,
  });
  mainWindow.on('focus', () => {
    if (!isActivationJourneyEnabled()) return;
    void recordActivity(new Date().toISOString()).then((result) => {
      if (result.changed) requestActivationRecompute();
    });
  });

  mainWindow.on('minimize', broadcastAppAdvisorWindowState);
  mainWindow.on('restore', broadcastAppAdvisorWindowState);
  mainWindow.on('hide', broadcastAppAdvisorWindowState);
  mainWindow.on('show', broadcastAppAdvisorWindowState);

  mainWindow.once('ready-to-show', () => {
    if (hostOperatingSystem() === 'linux' || !shouldShowUiAutomationWindow()) {
      return;
    }
    mainWindow?.show();
  });

  mainWindow.on('close', (event) => {
    if (appIsQuitting) return;
    let closesToTray = true;
    if (process.platform === 'darwin') {
      closesToTray = false;
    } else if (
      shouldQuitOnAllWindowsClosed({
        platform: process.platform,
        closeToTray: isCloseToTrayEnabled(),
      })
    ) {
      closesToTray = false;
    }
    const closingWindow = mainWindow;
    if (
      unsavedCloseGuard.intercept(
        event,
        'close',
        { quitting: appIsQuitting, hidingToTray: closesToTray },
        (): void => {
          if (closingWindow && !closingWindow.isDestroyed()) {
            closingWindow.close();
          }
        },
      )
    ) {
      return;
    }
    if (mainWindow) void cancelDebouncedSaveAndFlush(mainWindow);
    if (!closesToTray) {
      if (
        closingWindow &&
        !closingWindow.isDestroyed() &&
        !panelLayoutFlushedClosingWindows.has(closingWindow)
      ) {
        event.preventDefault();
        if (panelLayoutSettlingClosingWindows.has(closingWindow)) return;
        panelLayoutSettlingClosingWindows.add(closingWindow);
        void settlePanelLayoutsBeforeLeaving(
          () =>
            collectPanelLayoutFlushTargets(
              closingWindow,
              !closingWindow.isDestroyed() &&
                appAdvisorView &&
                closingWindow.contentView.children.includes(appAdvisorView)
                ? appAdvisorViewContents
                : null,
            ),
          () => confirmLeavingWithUnsavedPanelLayouts([closingWindow], 'close'),
        )
          .catch((): void => undefined)
          .finally(() => {
            panelLayoutSettlingClosingWindows.delete(closingWindow);
            panelLayoutFlushedClosingWindows.add(closingWindow);
            if (!closingWindow.isDestroyed()) {
              closingWindow.close();
            }
          });
      }
      return;
    }
    event.preventDefault();
    mainWindow?.hide();
    maybeDiscloseCloseToTray();
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
    mainWindowRendererReady = false;
    holdHookChatNotices();
    if (appAdvisorHost?.layout === 'floating') appAdvisorHost.dispose();
    setLinkBrowserTargetAvailable(false);
    broadcastAppAdvisorWindowState();
    if (
      !appIsQuitting &&
      shouldQuitOnAllWindowsClosed({
        platform: process.platform,
        closeToTray: isCloseToTrayEnabled(),
      })
    ) {
      app.quit();
    }
  });

  const panelClipboardWriters = new WeakSet<WebContents>();
  mainWindow.webContents.session.setPermissionRequestHandler(
    (webContents, permission, callback, details) => {
      callback(
        decideMainWindowPermissionRequest(
          { webContents, permission, details },
          {
            getTrustedRendererPages: () =>
              buildTrustedRendererPages(
                rendererOrigin.trustedRendererPageUrls(),
                is.dev ? process.env['ELECTRON_RENDERER_URL'] : undefined,
              ),
            isPanelClipboardWriter: () =>
              panelClipboardWriters.has(webContents),
            allowsRendererClipboardWrite,
            isTrustedRendererPageRequest,
            getHostOperatingSystem: hostOperatingSystem,
            isVoiceDictationPlatform,
            isVoiceSystemAccessPlatform,
            isMicrophoneAccessGranted: () =>
              systemPreferences.getMediaAccessStatus('microphone') ===
              'granted',
          },
        ),
      );
    },
  );

  const layerOpenerWindow = mainWindow;
  mainWindow.webContents.setWindowOpenHandler((details) => {
    const decision = decideMainWindowOpenAction(details, {
      layerOpenerWindow,
      currentMainWindow: mainWindow,
      decideOverlayLayerWindowOpen,
      createOverlayLayerWindowOpenResponse: (openerWindow, slot) =>
        overlayLayerHost.createWindowOpenResponse(openerWindow, slot),
      decidePanelAuxWindowOpen,
      isOpenExternallyClick,
    });
    if (decision.externalNavigation) {
      void (
        decision.externalNavigation.kind === 'open-external'
          ? openExternalGuarded(decision.externalNavigation.url)
          : routeSafeNavigation({
              url: decision.externalNavigation.url,
              sender: mainWindowRendererReady
                ? (mainWindow?.webContents ?? null)
                : null,
              source: 'app-link',
            })
      ).catch(() => undefined);
    }
    return decision.response;
  });

  mainWindow.webContents.on('did-create-window', (childWindow, details) => {
    if (isPanelAuxWindowFrameName(details.frameName)) {
      registerIpcSurface(childWindow.webContents, 'aux');
      hardenPanelAuxWindow(childWindow, {
        routeAppLink: (url) =>
          routeSafeNavigation({
            url,
            sender: mainWindowRendererReady
              ? (mainWindow?.webContents ?? null)
              : null,
            source: 'app-link',
          }),
      });
      panelClipboardWriters.add(childWindow.webContents);
    }
  });

  mainWindow.webContents.on('did-finish-load', (): void => {
    if (mainWindow) reassertUiZoomAfterLoad(mainWindow);
  });
  mainWindow.webContents.once('did-finish-load', (): void => {
    setTimeout((): void => {
      void workspaceStartup.wait().then(
        () => {
          if (!appIsQuitting) startWorktreeBranchEnrollment();
        },
        () => undefined,
      );
    }, WORKTREE_BRANCH_ENROLLMENT_FALLBACK_MS).unref();
  });

  mainWindow.webContents.on('will-navigate', (event, url): void => {
    const devServerUrl = process.env['ELECTRON_RENDERER_URL'];
    if (is.dev && devServerUrl) {
      try {
        if (new URL(url).origin === new URL(devServerUrl).origin) {
          return;
        }
      } catch {}
    }
    event.preventDefault();
    const safeSchemes = new Set(['http:', 'https:', 'mailto:']);
    try {
      const parsed = new URL(url);
      if (safeSchemes.has(parsed.protocol)) {
        void routeSafeNavigation({
          url,
          sender: mainWindowRendererReady
            ? (mainWindow?.webContents ?? null)
            : null,
          source: 'app-link',
        }).catch(() => undefined);
      }
    } catch {}
  });

  mainWindow.webContents.on('will-frame-navigate', (details): void => {
    if (
      isAllowedMainWindowFrameNavigation(
        details,
        isAllowedRendererFrameNavigation,
      )
    ) {
      return;
    }
    details.preventDefault();
  });

  mainWindow.webContents.on(
    'did-fail-load',
    (_event, errorCode, errorDescription, _validatedURL, isMainFrame): void => {
      const diagnostic = buildRendererDidFailLoadDiagnostic(
        errorCode,
        errorDescription,
        isMainFrame,
      );
      if (!diagnostic) return;
      getObservabilityService().recordAppDiagnostic(diagnostic);
      // eslint-disable-next-line no-console
      console.error(
        formatRendererDidFailLoadErrorMessage(errorCode, errorDescription),
      );
    },
  );

  mainWindow.webContents.on('console-message', (details): void => {
    const result = classifyRendererConsoleMessage(details);
    if (!result) return;
    if (result.diagnostic) {
      getObservabilityService().recordAppDiagnostic(result.diagnostic);
    }
    if (result.logLevel === 'error') {
      // eslint-disable-next-line no-console
      console.error(result.logMessage);
      return;
    }

    // eslint-disable-next-line no-console
    console.warn(result.logMessage);
  });

  mainWindow.webContents.on('render-process-gone', (_event, details): void => {
    markMainWindowPageDown();
    releaseIdleSplitLocksForRendererLifecycle();

    getExecutionObservabilityIngest().recordAppDiagnostic(
      buildRendererProcessGoneDiagnostic(details, 'main_window'),
    );
    // eslint-disable-next-line no-console
    console.error('Renderer process gone', {
      reason: details.reason,
      exitCode: details.exitCode,
    });

    if (
      details.reason === 'clean-exit' ||
      appIsQuitting ||
      rendererRecoveryReloadPending ||
      !mainWindow ||
      mainWindow.isDestroyed()
    ) {
      return;
    }

    rendererRecoveryReloadPending = true;
    getObservabilityService().recordAppDiagnostic(
      buildRendererReloadDiagnostic('scheduled', details),
    );
    setTimeout((): void => {
      rendererRecoveryReloadPending = false;
      if (appIsQuitting || !mainWindow || mainWindow.isDestroyed()) {
        return;
      }
      if (rendererOrigin.fallbackInProgress()) return;
      if (mainWindow.webContents.isDestroyed()) {
        return;
      }
      mainWindow.webContents.once('did-finish-load', (): void => {
        getObservabilityService().recordAppDiagnostic(
          buildRendererReloadDiagnostic('finished'),
        );
      });
      getObservabilityService().recordAppDiagnostic(
        buildRendererReloadDiagnostic('started'),
      );
      mainWindow.webContents.reload();
    }, 250);
  });

  mainWindow.webContents.on('did-navigate', (): void => {
    releaseIdleSplitLocksForRendererLifecycle();
    setLinkBrowserTargetAvailable(false);
    markMainWindowPageDown();
  });

  mainWindow.on('unresponsive', (): void => {
    getObservabilityService().recordAppDiagnostic(
      buildRendererResponsivenessDiagnostic('unresponsive'),
    );
  });

  mainWindow.on('responsive', (): void => {
    getObservabilityService().recordAppDiagnostic(
      buildRendererResponsivenessDiagnostic('responsive'),
    );
  });

  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    void mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL']);
  } else {
    void rendererOrigin.loadWindow({ surface: 'main', window: mainWindow });
  }
}

const RENDERER_DIR = join(__dirname, '../renderer');

function rendererOriginRecordFile(): string {
  return join(app.getPath('sessionData'), RENDERER_ORIGIN_RECORD_FILE);
}
const rendererOriginRecordStore: RendererOriginRecordStore = {
  read: async () =>
    createFileRendererOriginRecordStore(rendererOriginRecordFile()).read(),
  write: async (record) =>
    createFileRendererOriginRecordStore(rendererOriginRecordFile()).write(
      record,
    ),
};

function recordRendererOriginDiagnostic(event: RendererOriginDiagnostic): void {
  recordRendererOriginDiagnosticWithRecorder(getObservabilityService(), event);
}

const rendererOrigin = createRendererOriginController({
  rendererDir: RENDERER_DIR,
  store: rendererOriginRecordStore,
  createBridge: () => createElectronOriginStorageBridge(RENDERER_DIR),
  registerSchemeHandler: registerElectronRendererSchemeHandler,
  loadFile: async (target) => {
    if (target.surface === 'main') {
      await target.window.loadFile(
        join(RENDERER_DIR, MAIN_WINDOW_RENDERER_PAGE),
      );
      return;
    }
    await target.window.loadFile(
      join(RENDERER_DIR, APP_ADVISOR_RENDERER_PAGE),
      {
        search: APP_ADVISOR_RENDERER_SEARCH,
      },
    );
  },
  disableSetting: async () => {
    await updatePreferencesFile(() => ({
      rendererCodeCacheSchemeEnabled: false,
    }));
  },
  reenableSetting: async () => {
    await updatePreferencesFile(() => ({
      rendererCodeCacheSchemeEnabled: true,
    }));
  },
  recordDiagnostic: recordRendererOriginDiagnostic,
});
setRendererCodeCacheSchemeStatusSource(() => rendererOrigin.status());

function incrementGuestSessionCountOnLaunch(): Promise<void> {
  return incrementGuestSessionCountOnLaunchWithDeps({
    loadAccount: loadCanopyCloudAccount,
    isGuestAccount,
    updatePreferences: updatePreferencesFile,
  });
}

const DEEP_LINK_SCHEMES: readonly string[] = resolveDeepLinkSchemes(
  BRAND.internalName,
  getCanopyReleaseFlavor(),
);

function focusMainWindowForDeepLink(): void {
  focusMainWindow();
  if (mainWindow?.isFocused()) {
    recordDesktopInstanceEvent({
      event: 'window-focused',
      windowId: mainWindow.id,
    });
  }
}

const mainWindowRecreation = createMainWindowRecreation<PreferencesData>({
  getMainWindow: (): BrowserWindow | null => mainWindow,
  readPreferences: readPreferencesFile,
  createWindow: (preferences): void => {
    updatePerformanceLimitsFromPreferences(preferences);
    createWindowWithState(preferences);
  },
  focusMainWindow: (): void => {
    focusMainWindow({ steal: true, moveTop: true });
  },
  shouldHandleTrigger: shouldShowUiAutomationWindow,
  onRecreationFailure: (error): void => {
    reportMainWindowRecreationFailure(error);
  },
});
const ensureMainWindowFromPreferences = mainWindowRecreation.ensureMainWindow;
const handleGlobalFocusShortcutTrigger =
  mainWindowRecreation.handleFocusShortcutTrigger;

async function openAppAdvisorWorkflowDraft(
  sender: WebContents,
  botId: string,
): Promise<void> {
  if (sender !== getAppAdvisorRendererSurface()?.webContents) {
    throw new Error('Unexpected Orchestrator workflow draft request sender');
  }
  queueWorkflowDraftOpen(botId);
  if (!mainWindow || mainWindow.isDestroyed()) {
    await ensureMainWindowFromPreferences();
  }
  if (appAdvisorHost?.placement === 'floating') {
    await closeAppAdvisorWindow({ minimize: true });
  }
}

async function openNewBotSetup(
  sender: WebContents,
  request: NewBotSetupRequest,
): Promise<void> {
  const mainContents =
    mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents : null;
  if (
    sender !== getAppAdvisorRendererSurface()?.webContents &&
    sender !== mainContents
  ) {
    throw new Error('Unexpected New Bot setup request sender');
  }
  if (!isBotsExperimentEnabled()) return;
  queueNewBotSetupOpen(request);
  if (!mainWindow || mainWindow.isDestroyed()) {
    await ensureMainWindowFromPreferences();
  }
  if (appAdvisorHost?.placement === 'floating') {
    await closeAppAdvisorWindow({ minimize: true });
  }
}

function showMainWindowFromRemoteWindow(): void {
  mainWindowRecreation.showMainWindow((): void => {
    focusMainWindow();
  });
}

const { appActivationWindows, bringAppWindowForward } =
  createAppActivationWindowHelpers<BrowserWindow>({
    getMainWindow: () => mainWindow,
    getRemoteWindows: () =>
      getRemoteControlRuntime()?.liveMachineWindows() ?? [],
    lastFocusedAt: (window) => primaryWindowFocus.lastFocusedAt(window),
    focusWindow,
    ensureMainWindow: ensureMainWindowFromPreferences,
  });

function registerDeepLinkProtocolClient(): void {
  if (__CANOPY_E2E__) return;
  if (process.platform === 'darwin' && !app.isPackaged) return;
  if (process.defaultApp) {
    const appPath = process.argv[1];
    if (typeof appPath === 'string' && appPath.length > 0) {
      for (const scheme of DEEP_LINK_SCHEMES) {
        app.setAsDefaultProtocolClient(scheme, process.execPath, [
          resolve(appPath),
        ]);
      }
    }
    return;
  }
  for (const scheme of DEEP_LINK_SCHEMES) {
    app.setAsDefaultProtocolClient(scheme);
  }
}

if (!hasSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', (_event, argv): void => {
    recordDesktopInstanceEvent({
      event: 'second-instance',
      windowId: mainWindow?.id ?? null,
    });
    focusMainWindowForDeepLink();
    handleProtocolArgv(argv, DEEP_LINK_SCHEMES);
  });

  app.on('will-finish-launching', (): void => {
    app.on('open-url', (event, url): void => {
      event.preventDefault();
      handleProtocolUrl(url, DEEP_LINK_SCHEMES);
    });
  });

  registerDeepLinkProtocolClient();
  handleProtocolArgv(process.argv, DEEP_LINK_SCHEMES);
  registerRendererSchemePrivileges();

  setOrgProjectDeepLinkSender((event): boolean =>
    deliverOrgProjectDeepLink(event, {
      getMainWindow: () => mainWindow,
      isMainWindowRendererReady: () => mainWindowRendererReady,
      sendOrgProjectOpen: (webContents, payload) =>
        sendToWebContents(
          webContents,
          IPC_CHANNELS.deepLinkOrgProjectOpen,
          payload,
        ),
    }),
  );

  setDeepLinkSender((link): boolean =>
    deliverDeepLink(link, {
      getMainWindow: () => mainWindow,
      isMainWindowRendererReady: () => mainWindowRendererReady,
      focusMainWindow: focusMainWindowForDeepLink,
      handleOrgProjectDeepLink,
      sendWorkflowDraftOpen: (webContents, payload) =>
        sendToWebContents(
          webContents,
          IPC_CHANNELS.appAdvisorWorkflowDraftOpen,
          payload,
        ),
      sendNewBotSetupOpen: (webContents, request) =>
        sendToWebContents(
          webContents,
          IPC_CHANNELS.appAdvisorNewBotSetupOpen,
          request,
        ),
      sendPrivacyOptInOpen: (webContents, payload) =>
        sendToWebContents(
          webContents,
          IPC_CHANNELS.deepLinkPrivacyOptInOpen,
          payload,
        ),
      sendSettingsOpen: (webContents, section) =>
        sendToWebContents(
          webContents,
          IPC_CHANNELS.deepLinkSettingsOpen,
          section,
        ),
      recordSettingsLinkDelivered: (windowId) =>
        recordDesktopInstanceEvent({
          event: 'link-delivered',
          windowId,
          destination: 'settings',
        }),
      sendRemoteControlOpen: (webContents) =>
        sendToWebContents(webContents, IPC_CHANNELS.deepLinkRemoteControlOpen),
      sendLiveCollaborationOpen: (webContents, shareId) => {
        sendToWebContents(webContents, IPC_CHANNELS.liveShareEvent, {
          type: 'openShare',
          shareId,
        } satisfies LiveShareViewerEvent);
        void getLiveShare()?.viewer.refreshSoon();
      },
      sendShareOpen: (webContents, payload) =>
        sendToWebContents(webContents, IPC_CHANNELS.deepLinkShareOpen, payload),
      reportShareHandoffEvent,
    }),
  );

  setBillingReturnSender((link): boolean =>
    deliverBillingReturnDeepLink(link, {
      getMainWindow: () => mainWindow,
      isMainWindowRendererReady: () => mainWindowRendererReady,
      focusMainWindow: focusMainWindowForDeepLink,
      sendBillingUnlocked: (webContents, payload) =>
        sendToWebContents(
          webContents,
          IPC_CHANNELS.deepLinkBillingUnlocked,
          payload,
        ),
    }),
  );

  setWebLinkSender((url) =>
    deliverWebLink(url, {
      consumeExternalOpenLoopGuard,
      getMainWindow: () => mainWindow,
      isMainWindowRendererReady: () => mainWindowRendererReady,
      focusMainWindow: focusMainWindowForDeepLink,
      routeAppLink,
    }),
  );
}

if (hasSingleInstanceLock) {
  pinIsolateSandboxedIframes(app.commandLine);
  configureLinuxSecureStorage(app.commandLine, {
    platform: hostOperatingSystem(),
    isTestHarness: __CANOPY_E2E__,
    passwordStoreOverride: __CANOPY_E2E__
      ? process.env.CANOPY_LINUX_PASSWORD_STORE
      : undefined,
  });
  if (__CANOPY_E2E__) {
    const e2eUserDataDir =
      process.env.CANOPY_DATA_DIR || process.env.CANOPY_E2E_USER_DATA_DIR;
    if (e2eUserDataDir && existsSync(e2eUserDataDir)) {
      app.setPath('userData', e2eUserDataDir);
    }
  }
  crashReporter.start({
    submitURL: '',
    uploadToServer: false,
    compress: false,
  });
}

async function terminalScopeExists(
  projectId: string,
  worktreeId: string,
): Promise<boolean | null> {
  const { resolveWorktreeTargetIds, resolveWorktreeCwd } =
    await import('./lib/resolve-worktree');
  const target = resolveWorktreeTargetIds(projectId, worktreeId);
  if (!target) return false;
  const exists = await terminalWorktreeExists(
    target.projectId,
    target.worktreeId,
  );
  if (exists !== false) return exists;
  const { isCoworkWorkspace } = await import('./lib/workspace-registry');
  if (
    !isBotProjectId(target.projectId) &&
    !(
      target.worktreeId === COWORK_HOME_WORKTREE_ID &&
      isCoworkWorkspace(target.projectId)
    )
  )
    return false;
  return (
    await stat(resolveWorktreeCwd(target.projectId, target.worktreeId))
  ).isDirectory();
}

void app.whenReady().then(async (): Promise<void> => {
  if (!hasSingleInstanceLock) return;
  registerLiveShareMediaSchemeHandler();
  installChildViewFocusRestore(app);
  try {
    await installDesktopAgentSessionRuntime();
  } catch (error) {
    exitForW5HostRefusal(
      `Agent runtimes failed to load: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return;
  }
  startHeapGuard();
  startMemoryLog();
  installBotMemoryFolderCommit();
  try {
    await prepareCanopySecureStorage();
  } catch (error) {
    exitForW5HostRefusal(
      error instanceof Error
        ? error.message
        : 'Secure storage maintenance failed.',
    );
    return;
  }
  void primeLocalOnlyEgressHostCaches();
  recordDesktopInstanceEvent({ event: 'app-ready' });
  installDesktopWorktreeRowSource();
  broadcastCanopyCloudAccountChanges();
  let recoveryRefusal: { kind: 'refused'; message: string } | undefined;
  try {
    if (!(await runRequestedW5Recovery(getCanopyDataDir()))) {
      app.exit(1);
      return;
    }
  } catch (error) {
    recoveryRefusal = {
      kind: 'refused',
      message:
        error instanceof Error
          ? error.message
          : 'Deletion recovery evidence is unavailable.',
    };
  }
  const w5Host =
    recoveryRefusal ??
    (await admitDesktopW5Host(getCanopyDataDir()).catch(
      (error: unknown): { kind: 'refused'; message: string } => ({
        kind: 'refused',
        message:
          error instanceof Error
            ? error.message
            : 'Deletion recovery evidence is unavailable.',
      }),
    ));
  if (w5Host.kind === 'refused') {
    exitForW5HostRefusal(w5Host.message);
    return;
  }
  const w5Handoff = startW5FlipHandoff({ admission: w5Host });
  installExecutionAccountingHost({
    wakeLock: getWakeLockService(),
    recordDiagnostic: (record): void => {
      getObservabilityService().recordAppDiagnostic(record);
    },
    reportSampleFailure: (error): void => {
      reportContainedFailure('execution_accounting.sample', error);
    },
  });
  if (__CANOPY_E2E__) {
    const w5StoreArmName = process.env.CANOPY_PERFORMANCE_W5_STORE;
    if (w5StoreArmName) {
      const { startW5StoreArm } =
        await import('./e2e-fixtures/w5-daemon-record-store-arm');
      const started = await startW5StoreArm(w5StoreArmName);
      if ('refusal' in started) {
        exitForW5HostRefusal(started.refusal);
        return;
      }
      w5StoreArm = started.handle;
    }
  }
  initializeSidebarItemGroups();
  if (__CANOPY_E2E__) {
    const { markE2eStartup } = await import('./lib/e2e-startup-marks');
    markE2eStartup('mainReady');
  }
  app.setName(getRuntimeAppName());
  electronApp.setAppUserModelId(getRuntimeAppUserModelId());
  await discardStaleSessionImportArtifacts().catch(() => undefined);
  if (__CANOPY_E2E__) {
    await installE2eChatEventIngestor();
    installWorkCountersQuery();
  }
  if (!(is.dev && process.env['ELECTRON_RENDERER_URL'])) {
    rendererOrigin.startRecordProbe();
  }
  installApplicationMenu();

  if (movePackagedMacAppToApplicationsIfNeeded()) {
    return;
  }

  let preferenceMigrationSnapshots:
    | Awaited<ReturnType<typeof capturePreferenceMigrationSnapshots>>
    | undefined;
  try {
    preferenceMigrationSnapshots = await capturePreferenceMigrationSnapshots();
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error('Failed to inspect stored preferences:', error);
  }
  const chatSummaryModelSelectionSnapshot =
    preferenceMigrationSnapshots?.chatSummaryModelSelection;
  const localMemoryModelSnapshot =
    preferenceMigrationSnapshots?.localMemoryModel;
  await initializeStartupUsageDataPolicy();
  observeNativeCrashPolicy();
  startDesktopInstrumentation();
  usageAnalyticsOptOutPing ??= startProductionUsageAnalyticsOptOutPing(
    () => appIsQuitting,
  );
  childToolsSettlement ??= agentSessionRuntime().startChildToolsSettlement();
  setCodexGatewayProxyDiagnosticSink((record) => {
    getObservabilityService().recordSessionDiagnostic(record);
  });
  setTelemetryRelayDeviceIdSource(
    (): string | null =>
      getRemoteControlRuntime()?.service.loadedDeviceId() ?? null,
  );
  setTelemetryTurnWakeSource(async (turn): Promise<boolean> => {
    const from = Date.parse(turn.startedAt);
    const to =
      turn.completedAt === undefined ? undefined : Date.parse(turn.completedAt);
    if (!Number.isFinite(from)) return false;
    const facts = await getAppAdvisorWatcherService().chatDestinationFacts(
      {
        projectId: turn.projectId,
        worktreeId: turn.worktreeId,
        chatId: turn.chatId,
      },
      to === undefined || !Number.isFinite(to) ? { from } : { from, to },
    );
    return facts.armedPendingThisTurn;
  });
  void initializeTelemetrySyncService().catch((error: unknown): void => {
    // eslint-disable-next-line no-console
    console.error('Failed to initialize telemetry sync service:', error);
  });
  initializeProductActivityReporter();
  getSharedRunAutoUpdater().start();
  getSharedRunCommentRelay().start();
  setLoginShellProbe(createPortLoginShellProbe(getExecutionHostPort()));
  const loginShellPathPrewarm = prewarmLoginShellPath();
  scheduleMissingBundledBinaryReport(loginShellPathPrewarm);
  recordDesktopInstanceEvent({
    event: 'provider-cleanup-started',
    provider: 'codex',
  });
  enableCodexAppServerPidPersistence();
  const staleCodexCleanup = reapStaleCodexAppServerProcesses().catch(
    (error: unknown): void => {
      // eslint-disable-next-line no-console
      console.warn('Failed to reap stale Codex app-server processes:', error);
    },
  );
  recordDesktopInstanceEvent({
    event: 'provider-cleanup-started',
    provider: 'claude',
  });
  enableClaudeProcessPidPersistence();
  void reapStaleClaudeProcesses()
    .then((reaped): void => {
      for (const record of reaped) recordReapedClaudeProcessDiagnostic(record);
    })
    .catch((error: unknown): void => {
      // eslint-disable-next-line no-console
      console.warn('Failed to reap stale Claude processes:', error);
    });
  void sweepOrphanedMacosWorktreeDirectories().catch((error: unknown): void => {
    // eslint-disable-next-line no-console
    console.warn('Failed to sweep orphaned macOS worktree directories.', {
      error,
    });
  });
  stopArchivedContainerRetention ??= startArchivedContainerRetentionScheduler();
  void import('./slack-interest/desktop-sync')
    .then(({ startSlackInterestProfileSync }) => {
      stopSlackInterestProfileSync ??= startSlackInterestProfileSync();
    })
    .catch((error: unknown): void => {
      // eslint-disable-next-line no-console
      console.warn('Failed to start the Slack interest profile sync.', {
        error,
      });
    });
  setAutoArchiveResultListener(publishAutoArchiveNotification);
  void initializeSuggestionsGate();
  startSkillSuggestions();
  prewarmAiCreditsRoutingMode();
  prewarmAiCreditsAvailability();
  prewarmProviderNativeAuthStatus();
  void readPreferencesFile()
    .then((preferences) => {
      if (shouldPrewarmCodexNativeAuthAtStartup(preferences)) {
        prewarmProviderNativeAuthStatus('codex');
      }
    })
    .catch(() => undefined);

  if (process.platform === 'darwin' && app.dock) {
    if (is.dev) {
      const iconPath = getIconPath();
      try {
        app.dock.setIcon(iconPath);
      } catch (error) {
        // eslint-disable-next-line no-console
        console.warn('Failed to set dock icon, falling back to bundle icon.', {
          iconPath,
          error,
        });
      }
    }
  }

  app.on('browser-window-created', (_, window) => {
    attachWindowInputGuards(window);
    attachEditableContextMenu(window);
    attachLinkContextMenu(window, linkContextMenuDeps(window.webContents));
  });

  await loadCanopyCloudAccount().catch((error: unknown): void => {
    logMainProcessWarn(
      '[labs-experiments] Startup account read failed.',
      error,
    );
  });
  getLabsExperimentsService();
  installChatLearningFlagSource({
    isEnabled: () =>
      getFeatureFlagService().isEnabled(
        CLIENT_FEATURE_FLAGS.canopyDesktopMemoryLearnFromChats.key,
      ),
    subscribe: (listener) =>
      getFeatureFlagService().onSnapshotChanged(listener),
  });
  const startupWindowWait = createStartupWindowWait();
  cancelStartupWindowWait = startupWindowWait.cancel;
  if (!(await startupWindowWait.hold(initializeFeatureFlagService())))
    getFeatureFlagService().assumeUnavailable();
  installClaudeModAdmissionHost();
  void initializeLabsExperimentsService();
  installPostHogOperationCaptureGate(getFeatureFlagService());
  installUsageDataPolicyFeatureFlagRefresh(
    () => getFeatureFlagService().refreshContext(),
    getLastBuiltFeatureFlagIdentity,
  );
  disposeProviderAccountConnectTelemetry ??=
    startProviderAccountConnectTelemetry({
      subscribeProviderAuth: subscribeConfirmedProviderAuth,
      subscribeCursorAccount: subscribeConfirmedCursorAccount,
    });
  uninstallFeatureFlagRecoveryTriggers = installFeatureFlagRecoveryTriggers(
    getFeatureFlagService(),
    { app, powerMonitor },
  );
  const retryBackgroundService = (): void =>
    getElectronDaemonHealth().retryNow();
  powerMonitor.on('resume', retryBackgroundService);
  powerMonitor.on('unlock-screen', retryBackgroundService);
  void initializeObservabilityService()
    .then((service): void => {
      stopDaemonChatTurnAudits = followDaemonChatTurnAudits(
        () => service,
        async (scopeId) => (await workflowScopePinnedOwner(scopeId)) !== null,
      );
    })
    .catch((error: unknown): void => {
      // eslint-disable-next-line no-console
      console.error('Failed to initialize observability service:', error);
      reportStartupStepFailure('service.observability', error);
    });
  scheduleCostIndexStartup();
  attachUsageDataPolicyToWorkspaceContext(getWorkspaceContextService());
  await startupWindowWait.hold(getWorkspaceContextService().initialize());
  nativeCrashAnnotation.refresh();
  const initialFeatureFlags = getFeatureFlagService().getSnapshot().values;
  loadModelsFromPackageJson(initialFeatureFlags);
  try {
    let initialCatalogHydrated = false;
    const service = createAiGatewayModelCatalogFollower({
      route: gatewayCatalogDaemonRoute,
      serverOrigin: getCanopyCloudBaseUrl(),
      brandApiNamespace: BRAND.web.apiNamespace,
      onCatalog: async (catalog): Promise<void> => {
        updateAiGatewayModelCatalog(catalog);
        refreshModelHarnessAssignments();
        if (initialCatalogHydrated)
          await refreshAgentModelsAndPublish(broadcastModelRegistryUpdated);
      },
      onStatus: (status): void => {
        if (setAiGatewayCatalogStatus(status) && initialCatalogHydrated) {
          broadcastModelRegistryUpdated();
        }
      },
    });
    aiGatewayModelCatalogService = service;
    setAiGatewayCatalogStatus(service.getStatus());
    setAiGatewayCatalogRetryHandler(() => service.retry());
    await service.hydrate();
    initialCatalogHydrated = true;
    service.start();
  } catch (error) {
    // eslint-disable-next-line no-console
    console.warn('Failed to initialize the AI Gateway model catalog.', error);
    aiGatewayModelCatalogService?.dispose();
    aiGatewayModelCatalogService = null;
    setAiGatewayCatalogStatus(undefined);
    setAiGatewayCatalogRetryHandler(undefined);
  }
  if (isOllamaSupportedOnPlatform()) {
    await startupWindowWait.hold(
      loginShellPathPrewarm.then(() => getOllamaService().initialize()),
    );
  }
  await startupWindowWait.hold(initializeModelHarnessRegistry());
  setModelHarnessAssignmentController(modelHarnessAssignmentController);
  await startupWindowWait.hold(
    refreshAgentModelsAtStartup(broadcastModelRegistryUpdated),
  );
  const preferences = await readPreferencesFile();
  const rendererOriginDecided: Promise<unknown> =
    is.dev && process.env['ELECTRON_RENDERER_URL']
      ? Promise.resolve()
      : rendererOrigin.prepare(
          preferences.rendererCodeCacheSchemeEnabled === true,
        );
  nativeTheme.themeSource = getNativeThemeSource(preferences.colorMode);
  setAppAdvisorProjectAgentAccess(preferences.appAdvisorProjectAgentAccess);
  applyOneWindowChoice(
    preferences.oneWindowEnabled,
    arePreferencesUnconfirmed(),
  );
  subscribeHostAuthority(applyHostAuthorityGates);
  applyHostAuthorityGates();
  setCodeGraphPreferences(preferences.codeGraph);
  const admittedChatState = getAdmittedChatStateService();
  if (admittedChatState) {
    installTurnStateAudit(getObservabilityService(), admittedChatState);
    installTurnStateInvariantGuard(
      (diagnostic) =>
        getObservabilityService().recordSessionDiagnostic(diagnostic),
      admittedChatState,
    );
  }
  getFeatureFlagService().onSnapshotChanged((snapshot) => {
    refreshModelsForFeatureFlags(snapshot.values);
    refreshModelHarnessAssignments();
    void refreshAgentModelsAndPublish(broadcastModelRegistryUpdated);

    setLedgerSyncEnabled(
      snapshot.values[CLIENT_FEATURE_FLAGS.canopyLedgerEnabled.key] === true,
    );
  });
  initializeGlobalFocusShortcutService({
    onTrigger: handleGlobalFocusShortcutTrigger,
    onStatusChanged: (status): void => {
      sendToAllWindows(IPC_CHANNELS.globalFocusShortcutStatusChanged, status);
    },
  });
  initializeLaunchAtLoginService({
    electronRegistrar: app,
    platform: process.platform,
    isPackaged: app.isPackaged,
    openExternal: openExternalGuarded,
    onStatusChanged: (status): void => {
      sendToAllWindows(IPC_CHANNELS.launchAtLoginStatusChanged, status);
    },
  });
  const defaultBrowserPlatform =
    process.platform === 'darwin' || process.platform === 'win32'
      ? process.platform
      : 'linux';
  const defaultAppEntry = process.argv[1];
  initializeDefaultBrowserRegistrationService({
    registrar: app,
    platform: defaultBrowserPlatform,
    isPackaged: app.isPackaged,
    isE2e: __CANOPY_E2E__,
    initialEnabled: preferences.useAsSystemDefaultBrowser === true,
    executablePath: process.execPath,
    advertiseWindowsCapabilities: () =>
      advertiseWindowsDefaultBrowserCapabilities({
        appId: getRuntimeAppUserModelId(),
        appName: getRuntimeAppName(),
        description: BRAND.description,
        executablePath: process.execPath,
      }),
    ...(process.defaultApp &&
    typeof defaultAppEntry === 'string' &&
    defaultAppEntry.length > 0
      ? {
          registrationPath: process.execPath,
          registrationArgs: [resolve(defaultAppEntry)],
        }
      : {}),
    openWindowsSettings: () => shell.openExternal('ms-settings:defaultapps'),
    onStatusChanged: (status): void => {
      sendToAllWindows(
        IPC_CHANNELS.browserDefaultRegistrationStatusChanged,
        status,
      );
    },
  });
  desktopCanopyRuntime = createDesktopRuntime({
    getChatStatePort: getAdmittedChatStateService,
    shutdownTimeoutMs: DESKTOP_CANOPY_RUNTIME_SHUTDOWN_TIMEOUT_MS,
    daemonFilesRoute: getDesktopDaemonFilesRoute,
    daemonEntryRoute: getDesktopDaemonEntryRoute,
    daemonFilesRouteTarget: isDesktopDaemonFilesRouteTarget,
    workspaceServices: createDesktopW5CachedWorkspaceServices(),
    chatAttachmentPreviewRoute: {
      tellAccount: async (): Promise<unknown> => {
        const { getWorkspaceContextInDaemon } =
          await import('./canopy-runtime/daemon-workspace-items-route');
        return getWorkspaceContextService().withSelectionLock(() =>
          getWorkspaceContextInDaemon(() =>
            Promise.reject(
              new Error('The selected account is only told to core-daemon.'),
            ),
          ),
        );
      },
    },
  });
  setDesktopCanopyRuntime(desktopCanopyRuntime);
  startLedgerHostResponder();
  registerDesktopDaemonBranchRenameRoute();
  registerDesktopDaemonOperationListRoute();
  registerDesktopDaemonPullRequestWriteRoute();
  setWorkflowScopeSelectedOwnerReader(
    () => getWorkspaceContextService().getState().context,
    () => getWorkspaceContextService().getState().revision,
    (run) => getWorkspaceContextService().withSelectionLock(run),
  );
  setOutboundMessageGate(isWorkflowScopedMessageBlocked);
  void import('./lib/script-run-startup-reap').then(
    ({ startDesktopScriptRunStartupReap }) =>
      startDesktopScriptRunStartupReap(),
    (error: unknown) =>
      logMainProcessWarn('[script-run] Start-up reap did not load', error),
  );
  if (__CANOPY_E2E__) {
    const { installE2eWindowsBoundaryDiagnostics } =
      await import('./lib/e2e-windows-boundary-diagnostics');
    const { captureBrowserBoundary, observeLoadedTaskReset } =
      await import('./lib/e2e-profile-operation-diagnostics');
    const firstProjectsLoadChannel = 'canopy:e2e:first-projects-load';
    const firstProjectsLoadStopChannel = 'canopy:e2e:first-projects-load-stop';
    const releaseFirstProjectsLoad = (window: BrowserWindow): void => {
      sendToWebContents(window.webContents, firstProjectsLoadStopChannel);
    };
    installE2eWindowsBoundaryDiagnostics({
      app,
      ipcMain,
      BrowserWindow,
      webContents,
      getMainWindow,
      getBrowserService,
      getBrowserProfileService,
      isRecord,
      captureBrowserBoundary,
      observeLoadedTaskReset,
      firstProjectsLoadChannel,
      listenFirstProjectsLoad: (listener) => {
        ipcMain.on(firstProjectsLoadChannel, listener);
      },
      sendFirstProjectsLoadStop: releaseFirstProjectsLoad,
    });
  }
  const {
    getChatQueueService: getStartupChatQueue,
    isMainChatQueueAdmitted: isStartupChatQueueAdmitted,
  } = await import('./services/chat-queue-service');
  const startupChatQueueAdmitted = isStartupChatQueueAdmitted();
  if (startupChatQueueAdmitted) getStartupChatQueue().holdDrainsForStartup();
  const activeDesktopCanopyRuntime = desktopCanopyRuntime;
  bindConfiguredPromptFilesystemDispatcher(activeDesktopCanopyRuntime);
  bindLedgerToolsDispatcher(activeDesktopCanopyRuntime);
  if (__CANOPY_E2E__ && process.env.CANOPY_E2E_SEED_LIFETIME_LIMIT_FIXTURE) {
    const { seedDelegationLifetimeLimitFixture } =
      await import('./e2e-fixtures/lifetime-limit-fixture');
    await seedDelegationLifetimeLimitFixture();
  }
  const startWorkflowRetries = (): void =>
    startPipelineTransientRetries(activeDesktopCanopyRuntime, getMainWindow);
  if (!startupWindowWait.overran()) startWorkflowRetries();
  closeCanopyCloudSessionStatusPush = subscribeCanopyCloudSessionStatus(
    (): void => {
      sendToAllWindows(IPC_CHANNELS.settingsCanopyCloudSessionStatusChanged);
    },
  );
  terminalPersistenceStore.start(terminalScopeExists);
  getElectronDaemonHealth().onStatusChanged((status) => {
    if (status.state === 'ok') void terminalPersistenceStore.drainAll(true);
  });
  installCopilotVaultConnection();
  closeChatStatePush = registerAllIpcHandlers(
    {
      getMainWindow,
      overlayLayerHost,
      isOverlayLayerOpener: (contents): boolean =>
        (mainWindow !== null &&
          !mainWindow.isDestroyed() &&
          contents === mainWindow.webContents) ||
        (appAdvisorViewContents !== null &&
          contents === appAdvisorViewContents),
      getAppAdvisorWindow,
      openAppAdvisorWorkflowDraft,
      openNewBotSetup,
      openAppAdvisorWindow,
      ensureAppAdvisorWindow,
      closeAppAdvisorWindow,
      toggleAppAdvisorWindow,
      getAppAdvisorWindowState,
      markAppAdvisorWindowRendererReady,
      setAppAdvisorFloatingSize,
      setAppAdvisorDock,
      sendAppAdvisorWindowCommand,
      sendChatWindowCommand,
      appAdvisorWorkspaceOperations: {
        settingsLoad: loadAppAdvisorWorkspaceSettings,
        settingsSave: saveAppAdvisorWorkspaceSettings,
        loadClaudeMd: readAppAdvisorClaudeMd,
        saveClaudeMd: saveAppAdvisorClaudeMd,
      },
      chatStatePort: getAdmittedChatStateService(),
      installScopePinProvider: (provider): (() => void) =>
        getAdmittedChatStateService()?.setScopePinProvider(provider) ??
        ((): void => undefined),
      isMainWindowRendererReady: (): boolean => mainWindowRendererReady,
      onBrowserViewAttached: (window: BrowserWindow): void => {
        overlayLayerHost.raise(window);
        appAdvisorHost?.raise(window);
      },
      resolveBrowserViewPlacement: appAdvisorBrowserViewPlacement,
      unsavedCloseGuard,
      notifyStartupUnlocked: (): void => {
        startResumeQueue();
        mainWindowRendererReady = true;
        mainWindowPageDown = false;
        broadcastAppAdvisorWindowState();
        sendToWindowDetailed(
          getMainWindow(),
          IPC_CHANNELS.appAdvisorWindowUiStateChanged,
          getLatestAppAdvisorWindowUiState(),
        );
        flushPendingAutoArchiveNotifications();
        unlockStartupWork();
        notifyBotDeliveriesStartupUnlocked();
        void getAppAdvisorWatcherService().reconcileAtStartup();
        void import('./bots/archive-host')
          .then(({ getBotArchiveService }) =>
            getBotArchiveService().recoverInterrupted(),
          )
          .catch((error: unknown) =>
            logMainProcessWarn(
              '[bots] Interrupted Bot archives could not be recovered.',
              error,
            ),
          );
        replayHookChatPlaceholders(getMainWindow());
        void getAppAdvisorWatcherService()
          .resumePresenterHeldDeliveries()
          .catch((error: unknown) =>
            logMainProcessWarn(
              '[watchers] Held watcher deliveries could not resume.',
              error,
            ),
          );
        notifyDeepLinkStartupUnlocked();
        flushPendingOrgProjectDeepLink();
        notifyCampaignClickStartupUnlocked();
      },
    },
    {
      dispatcher: activeDesktopCanopyRuntime,
      daemonGitRoute: getDesktopDaemonGitRoute,
      gitWriteDispatcher: (event) =>
        desktopGitWriteDispatcher(activeDesktopCanopyRuntime, {
          sender: event.sender,
        }),
      resolveRelaySurface: (event) => {
        const devUrl = is.dev
          ? process.env['ELECTRON_RENDERER_URL']
          : undefined;
        const packagedUrls = rendererOrigin.trustedRendererPageUrls();
        return resolveTrustedRelaySurface(
          event,
          [
            {
              surface: 'main',
              window: getMainWindow(),
              url: devUrl ?? packagedUrls[0] ?? '',
            },
            {
              surface: 'app-advisor',
              window: getAppAdvisorRendererSurface(),
              url: devUrl
                ? appAdvisorDevServerUrl(devUrl)
                : (packagedUrls[1] ?? ''),
            },
          ],
          RENDERER_RELAY_GRANTS,
        );
      },
      resolveCaller: (event) =>
        deriveDesktopIpcCaller(event, {
          getAppWindows: () => [
            getMainWindow(),
            getAppAdvisorRendererSurface(),
          ],
          resolveRemoteBridgeSender,
          packagedRendererUrls: rendererOrigin.trustedRendererPageUrls(),
          devServerUrl: is.dev
            ? process.env['ELECTRON_RENDERER_URL']
            : undefined,
        }),
    },
  );
  setApprovalOwnerResolver((sender) => {
    const win = getMainWindow();
    return win &&
      'id' in sender &&
      typeof sender.id === 'number' &&
      resolveRemoteBridgeSender({ id: sender.id }) !== null
      ? rendererContentsOf(win.webContents)
      : sender;
  });
  registerPipelineHandlers();
  registerExecutionHandlers(() => mainWindow);
  registerPluginHandlers();
  registerSkillHandlers();
  const isOwnAppWindowSender = (
    event: Parameters<typeof isLocalAppWindowSender>[0],
  ): boolean =>
    isLocalAppWindowSender(event, {
      getAppWindows: () => [getMainWindow(), getAppAdvisorRendererSurface()],
      resolveRemoteBridgeSender,
      packagedRendererUrls: rendererOrigin.trustedRendererPageUrls(),
      devServerUrl: is.dev ? process.env['ELECTRON_RENDERER_URL'] : undefined,
    });
  registerBotProposalHandlers({
    isTrustedSender: isOwnAppWindowSender,
    isEnabled: isBotsExperimentEnabled,
  });
  registerBotDecisionOverrideHandler({
    isTrustedSender: isOwnAppWindowSender,
    isEnabled: () => isBotsExperimentEnabled() && isBotModesEnabled(),
  });
  registerBotWorkHandlers({
    isTrustedSender: isOwnAppWindowSender,
    isEnabled: isDesktopBotWorkOn,
    showPanel: (request): void => {
      const pageShown =
        isAppAdvisorVisible() && currentAppAdvisorLayout() !== 'floating';
      if (mainWindow && !mainWindow.isDestroyed()) {
        if (request.entryPoint === 'agent_action') presentMainWindowForAgent();
        else focusMainWindow();
        sendToWebContents(
          mainWindow.webContents,
          IPC_CHANNELS.botWorkPanelOpen,
          request,
        );
      } else if (!pageShown) return;
      sendAppAdvisorWindowCommand({
        type: 'open_bot_work',
        botId: request.botId,
        itemId: request.itemId,
        keepSelection: request.entryPoint === 'agent_action',
        pageShown,
      });
    },
  });
  registerBotApprovalHandlers({
    isTrustedSender: isOwnAppWindowSender,
    isEnabled: () => isBotsExperimentEnabled() && isBotModesEnabled(),
  });
  registerBotDecisionsHandlers({
    isTrustedSender: isOwnAppWindowSender,
    ownerDevice: (event) => remoteBridgeOwnerDevice(event.sender),
    isEnabled: isBotDecisionsEnabled,
    isPhoneEnabled: isPhoneBotDecisionsEnabled,
    list: listBotDecisionsInDaemon,
    answer: answerBotDecisionInDaemon,
    readArtifact: readBotDecisionArtifactInDaemon,
  });
  registerDaemonBotOwnerHandler();
  void registerDaemonLiveStateOwnerHandler();
  registerBotCreateHandler({
    isTrustedSender: isOwnAppWindowSender,
    isEnabled: isBotsExperimentEnabled,
    runtime: getDesktopCanopyRuntime,
    createTemplateRoutine: createBotTemplateRoutine,
    resolveTemplate: resolveCuratedBotTemplate,
  });
  registerBotShareFixHandler({
    isTrustedSender: isOwnAppWindowSender,
    isEnabled: isBotsExperimentEnabled,
  });
  registerBotShareHandlers({ isTrustedSender: isOwnAppWindowSender });
  registerBotShareImportHandlers({
    isTrustedSender: isOwnAppWindowSender,
    onImportAnswered: () => {
      void import('./organization-capabilities/suggested-bots-host').then(
        ({ rebroadcastOrganizationSuggestedBots }) =>
          rebroadcastOrganizationSuggestedBots(),
      );
    },
  });
  registerLegacyTaskMigrationHandler({
    isTrustedSender: isOwnAppWindowSender,
    isEnabled: isBotsExperimentEnabled,
    migrate: (request) => runLegacyTaskMigrationInDaemon(request),
    readJournal: (taskId) => getLegacyTaskMigrationInDaemon(taskId),
    listJournals: () => listLegacyTaskMigrationsInDaemon(),
  });
  registerBotSettingsHandlers({
    isTrustedSender: isOwnAppWindowSender,
    isEnabled: isBotsExperimentEnabled,
    runtime: getDesktopCanopyRuntime,
    isTriggersEnabled: isBotTriggersEnabled,
    readAlwaysAllow: readBotAlwaysAllow,
    setAlwaysAllow: setBotAlwaysAllow,
    isBotModesEnabled,
    recordBotModeChange: createMainBotModeChangeRecorder(),
    orchestratorBotMode: {
      read: async () =>
        (await import('./bots/bot-mode')).readOrchestratorBotMode(),
      save: async (mode) =>
        (await import('./bots/orchestrator-bot-mode')).saveOrchestratorBotMode(
          mode,
        ),
    },
  });
  registerBotTriggersBrowserReadHandler({
    isBrowserBridge: (event) =>
      remoteBridgeControllerKind(event.sender) === 'browser',
    isBotsEnabled: isBotsExperimentEnabled,
    isTriggersEnabled: isBotTriggersEnabled,
    readSettings: readBotTriggersThrough(getDesktopCanopyRuntime),
    readGmailStatus: readGmailTriggerStatus,
  });
  registerBotGmailStatusHandlers({
    isTrustedSender: isOwnAppWindowSender,
    isBotsEnabled: isBotsExperimentEnabled,
    read: readGmailTriggerStatus,
    check: checkGmailTriggersNow,
  });
  registerBotSchedulesBrowserReadHandler({
    isBrowserBridge: (event) =>
      remoteBridgeControllerKind(event.sender) === 'browser',
    isBotsEnabled: isBotsExperimentEnabled,
    listSchedules: listBotScheduleSources,
    timeZone: computerTimeZone,
    now: () => new Date(),
  });
  registerBotWorkBrowserReadHandler({
    isBrowserBridge: (event) =>
      remoteBridgeControllerKind(event.sender) === 'browser',
    isEnabled: isDesktopBotWorkOn,
    list: (botId) => listBotWorkInDaemon({ botId, status: 'all' }),
  });
  registerBotModeBrowserReadHandler({
    isBrowserBridge: (event) =>
      remoteBridgeControllerKind(event.sender) === 'browser',
    isEnabled: () => isBotsExperimentEnabled() && isBotModesEnabled(),
    read: getBotModeInDaemon,
  });
  registerBotSignInsHandlers({
    isTrustedSender: isOwnAppWindowSender,
    isBrowserBridge: (event) =>
      remoteBridgeControllerKind(event.sender) === 'browser',
    isEnabled: isBotsExperimentEnabled,
    list: listBotSignInsInDaemon,
    resolve: resolveBotSignInInDaemon,
  });
  onBotSignInNeeded((event): void => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    sendToWebContents(
      mainWindow.webContents,
      IPC_CHANNELS.botSignInNeeded,
      event,
    );
  });
  registerBotAvatarGenerationHandlers({
    isTrustedSender: isOwnAppWindowSender,
    isEnabled: isBotsExperimentEnabled,
  });
  registerBotJobSuggestionHandler({
    isTrustedSender: isOwnAppWindowSender,
    isEnabled: isBotsExperimentEnabled,
  });

  getWakeLockService().setEnabled(preferences.keepSystemAwakeWhileAgentsActive);
  configureMemoryDiagnostics({
    getAppRenderers: () =>
      collectMemoryDiagnosticsRendererTargets(
        getMainWindow(),
        getAppAdvisorRendererSurface(),
      ),
  });
  getMemoryDiagnosticsService().setEnabled(
    preferences.memoryDiagnosticsEnabled,
  );
  getBrowserService()?.setLocalServersOnly(
    preferences.inAppBrowserLocalServersOnly === true,
  );
  updatePerformanceLimitsFromPreferences(preferences);
  setCloseToTrayPreference(preferences.closeToTray);
  getGlobalFocusShortcutService().apply({
    enabled: preferences.globalFocusShortcutEnabled,
    accelerator: preferences.globalFocusShortcut,
  });
  await getDefaultBrowserRegistrationService().refresh();
  void startTerminalBrowserRouting();
  setTrayOptions({
    icon: getIconPath(),
    appName: BRAND.displayName,
    onOpen: (): void => {
      bringAppWindowForward(resolveTrayOpenTarget(appActivationWindows()));
    },
    onQuit: (): void => {
      app.quit();
    },
  });
  if (!syncActivationTray()) {
    setCloseToTrayPreference(false);
  }
  getCodexRuntimeService()
    .admin()
    .updateIdleTimeoutMinutes(preferences.claudeSessionIdleTimeoutMinutes);
  updateClaudeSessionIdleTimeoutMinutes(
    preferences.claudeSessionIdleTimeoutMinutes,
  );
  await rendererOriginDecided;
  if (appIsQuitting) return;
  createWindowWithState(preferences);
  app.on('activate', () => {
    bringAppWindowForward(resolveAppActivationTarget(appActivationWindows()));
  });
  async function finishWorkspaceStartup(): Promise<void> {
    await w5Handoff;
    if (appIsQuitting) return;
    if (startupWindowWait.overran()) {
      await startupWindowWait.catchUp(() => {
        refreshModelsForFeatureFlags(
          getFeatureFlagService().getSnapshot().values,
        );
        refreshModelHarnessAssignments();
        return refreshAgentModelsAndPublish(broadcastModelRegistryUpdated);
      });
      if (appIsQuitting) return;
      startWorkflowRetries();
    }
    installOrgDefaultCoworkProvisioning();
    await getForeignActivityCarryoverService().initialize();
    if (appIsQuitting) return;
    await getOrgProjectCatalogService().initialize();
    if (appIsQuitting) return;
    startPersonalCatalogSync();
    startCloudProjectBinding();
    startCloudProjectSetupSweep();
    installOrgProjectSnapshotInvalidation();
    startOrgProjectAutoConversion();
    void getOrgProjectMaterialization()
      .sweepInterruptedSetups()
      .then(async (): Promise<void> => {
        if (appIsQuitting) return;
        startPersonalOrganizationUpgradeRecovery();
        const { resumeDesktopSharedMultiRepoCreations } =
          await import('./canopy-runtime/core-shared-multi-repo-host');
        if (!appIsQuitting) await resumeDesktopSharedMultiRepoCreations();
      })
      .catch((error: unknown): void => {
        getObservabilityService().recordAppDiagnostic({
          version: 1,
          timestamp: new Date().toISOString(),
          kind: 'startup_background_task_failed',
          reason: 'org_project_setup_recovery',
          error: error instanceof Error ? error.message : String(error),
        });
      });
    if (appIsQuitting) return;
    await runStartupStep('migration.approval_defaults', async () => {
      await migrateApprovalDefaultsToFullAccess(
        chatSummaryModelSelectionSnapshot?.hasPersistedPreferences,
      );
    });
    if (appIsQuitting) return;
    if (chatSummaryModelSelectionSnapshot) {
      await runStartupStep('migration.chat_summary_model', async () => {
        await migrateChatSummaryModelSelection(
          chatSummaryModelSelectionSnapshot,
        );
      });
    }
    if (appIsQuitting) return;
    if (localMemoryModelSnapshot) {
      await runStartupStep('migration.local_memory_model', async () => {
        await migrateLocalMemoryModelFromSummary(localMemoryModelSnapshot);
      });
    }
    if (appIsQuitting) return;
    disposeModelGatewayStaleKeyCleanup ??= startModelGatewayStaleKeyCleanup();
    disposeModelGatewayCustodyKeyChangeBroadcasts ??=
      startModelGatewayCustodyKeyChangeBroadcasts();
    startOrgEnforcedSettingsSync(
      async (): Promise<void> => {
        await reprobeAndApplyCanopyCloudEnforcedSettings();
      },
      { app, powerMonitor },
    );
    disposeLocalModelGatewayPolicySync ??= startLocalModelGatewayPolicySync();
    if (appIsQuitting) return;
    await runStartupStep('migration.app_managed_chats', async () => {
      await migrateAppManagedChatWorkspaces();
      if (appIsQuitting) return;
      await migrateAppAdvisorChatsToWorkEntries();
    });
    if (appIsQuitting) return;
    await runStartupStep('migration.standalone_chat_to_cowork', async () => {
      await migrateStandaloneChatToCowork();
    });
    if (appIsQuitting) return;
    await runStartupStep('migration.cowork_map_cache', async () => {
      await loadCoworkMigrationMapCache();
    });
    if (appIsQuitting) return;
    await runStartupStep('migration.cowork_work_entries', async () => {
      await migrateCoworkChatsToWorkEntries();
    });
    if (appIsQuitting) return;
    await runStartupStep('migration.default_cowork_name', async () => {
      await migrateDefaultCoworkWorkspaceName();
    });
    if (appIsQuitting) return;
    await runStartupStep('migration.automation_run_history', async () => {
      await migrateAutomationRunArchive();
    });
    if (appIsQuitting) return;
    await runStartupStep('migration.claude_worker_modes', async () => {
      await migrateClaudeWorkerModesToCanopy();
    });
    if (appIsQuitting) return;
    await runStartupStep('migration.sidebar_remote_control', async () => {
      await migrateSidebarRemoteControlVisible();
    });
    if (appIsQuitting) return;
    await runStartupStep('migration.sidebar_more_pages', async () => {
      await migrateSidebarMorePagesToMain();
    });
    if (appIsQuitting) return;
    await runStartupStep('migration.local_memory_default', async () => {
      await migrateLocalMemoryDefaultOn();
    });
    if (appIsQuitting) return;
    await runStartupStep('migration.sidebar_sort_default', async () => {
      await migrateSidebarManualSortDefault();
    });
    if (appIsQuitting) return;
    await runStartupStep('migration.built_in_browser_links', async () => {
      await migrateOpenAppLinksInBuiltInBrowserDefault();
    });
    void runStartupStep(
      'migration.shared_container_leftovers',
      removeSharedContainerLeftovers,
    );
    if (appIsQuitting) return;
    installOrchestratorPrimaryProvisioning();
    if (appIsQuitting) return;
    void startPreferencesGenerationStamp();
    if (appIsQuitting) return;
    try {
      await (await import('./copilot/connection')).recoverCopilotAtStartup();
    } catch (error) {
      logMainProcessWarn(
        '[copilot] Startup process recovery did not finish',
        error,
      );
      reportStartupStepFailure('service.copilot_recovery', error);
    }
    if (appIsQuitting) return;
    await (async (): Promise<void> => {
      await staleCodexCleanup;
      if (appIsQuitting) return;
      await recoverInterruptedWorkAtStartup();
    })().catch((error: unknown): void => {
      // eslint-disable-next-line no-console
      console.error('Failed to recover interrupted work at startup:', error);
      reportStartupStepFailure('service.interrupted_work_recovery', error);
    });
    if (appIsQuitting) return;
    const interruptedPipelineSweep = sweepInterruptedPipelinesAtStartup();
    if (interruptedPipelineSweep) {
      await interruptedPipelineSweep.catch((error: unknown): void => {
        // eslint-disable-next-line no-console
        console.error('Failed to recover interrupted workflow runs:', error);
        reportStartupStepFailure(
          'service.interrupted_pipeline_recovery',
          error,
        );
      });
      void getAutomationsService().reconcileWorkflowRuns();
    }
    if (appIsQuitting) return;
    void import('./pipelines/chat-resume-continues-run')
      .then(({ continueNotedRunsAtStartup }) =>
        continueNotedRunsAtStartup(getMainWindow),
      )
      .catch((error: unknown) =>
        reportMainAppError(error, { source: 'chat_resume_workflow_run' }),
      );
    if (appIsQuitting) return;
    if (startupChatQueueAdmitted)
      getStartupChatQueue().releaseStartupDrainHold();
    startWorktreeBranchObserver({
      dispatcher: activeDesktopCanopyRuntime,
      getWindow: getMainWindow,
    });
    if (appIsQuitting) return;
    try {
      const liveShare = initializeLiveShare({ getMainWindow });
      initializeRemoteControl({
        liveShare: liveShare.hosting,
        getMainWindow,
        showMainWindow: showMainWindowFromRemoteWindow,
        iconPath: getIconPath(),
        isAppQuitting: (): boolean => appIsQuitting,
        appAdvisorRequestCommands: sendAppAdvisorWindowRequestCommands,
        oneWindow: {
          isEnabled: isOneWindowEnabled,
          onChange: onOneWindowEnabledChanged,
        },
      });
    } catch (error) {
      logMainProcessError('Remote control failed to start', error);
      reportStartupStepFailure('service.remote_control', error);
    }
    if (!appIsQuitting) {
      void import('./lib/daemon-live-artifacts-route')
        .then((liveArtifacts): void => {
          if (appIsQuitting) return;
          stopLiveArtifactsOnQuit = liveArtifacts.stopLiveArtifacts;
          liveArtifacts.startLiveArtifacts();
          powerMonitor.on('resume', liveArtifacts.wakeLiveArtifacts);
        })
        .catch((error: unknown): void => {
          logMainProcessError('Live artifacts failed to start', error);
        });
    }
    if (!appIsQuitting) {
      workspaceStartup.complete();
      if (__CANOPY_E2E__) {
        const { markE2eStartup } = await import('./lib/e2e-startup-marks');
        markE2eStartup('workspaceBarrierReleased');
      }
    }
  }
  startupRecoveryPromise = finishWorkspaceStartup();
  try {
    await startupRecoveryPromise;
  } catch (error) {
    workspaceStartup.refuse(
      error instanceof Error ? error : new Error(String(error)),
    );
    throw error;
  }
  if (appIsQuitting) return;
  autoArchiveScheduler ??= startAutoArchiveScheduler();
  void incrementGuestSessionCountOnLaunch();
  void initializeActivationJourney({
    getMainWindow: () => mainWindow,
    createMainWindow: () => {
      void readPreferencesFile().then((prefs) => {
        if (mainWindow === null || mainWindow.isDestroyed()) {
          createWindowWithState(prefs);
        }
      });
    },
    focusMainWindow,
  }).catch(() => undefined);
  void import('./account-proxy/service')
    .then(({ initializeLocalAccountProxy }) => initializeLocalAccountProxy())
    .catch(() => undefined);
  wireDesktopInventorySync(getDesktopInventorySyncService());
  getDesktopInventorySyncService().start();
  setLedgerSyncProhibitionHandler((): void => {
    void reprobeAndApplyCanopyCloudEnforcedSettings().catch(() => undefined);
  });
  setLedgerSyncEnabled(
    getFeatureFlagService().isEnabled(
      CLIENT_FEATURE_FLAGS.canopyLedgerEnabled.key,
    ),
  );
  attachMemorySync(async (): Promise<void> => {
    const { serveChatLearningOwnerRequests } =
      await import('./lib/daemon-memory-chats-learn-route');
    serveChatLearningOwnerRequests();
  });
  setLedgerPendingTitleScheduler(enqueueDesktopPendingTitle);
  startDesktopPendingTitleOrchestrator({
    isEnabled: (): boolean =>
      getFeatureFlagService().isEnabled(
        CLIENT_FEATURE_FLAGS.canopyLedgerEnabled.key,
      ),
  });

  app.on('child-process-gone', (_event, details): void => {
    getExecutionObservabilityIngest().recordAppDiagnostic(
      buildChildProcessGoneDiagnostic(details),
    );
  });
});

if (hasSingleInstanceLock) {
  app.on('before-quit', (event): void => {
    if (appIsQuitting) {
      if (runtimeCleanupComplete) return;
      handleRepeatedQuitEvent(
        event,
        drainedProcessExitGuard,
        hasRegisteredSqliteStores,
      );
      return;
    }

    if (
      unsavedCloseGuard.intercept(
        event,
        'quit',
        { quitting: appIsQuitting, hidingToTray: false },
        (): void => {
          app.quit();
        },
      )
    ) {
      return;
    }

    event.preventDefault();
    if (panelLayoutQuitCheckInFlight) return;
    panelLayoutQuitCheckInFlight = true;
    void settlePanelLayoutsBeforeLeaving(getQuitPanelLayoutFlushTargets, () =>
      confirmLeavingWithUnsavedPanelLayouts(
        [mainWindow, appAdvisorWindow],
        'quit',
      ),
    )
      .catch((): void => undefined)
      .then((): Promise<void> => {
        panelLayoutQuitCheckInFlight = false;
        getObservabilityService().recordAppDiagnostic({
          version: 1,
          timestamp: new Date().toISOString(),
          kind: 'before_quit',
        });
        if (installsUpdateOnQuit()) {
          noteUpdateInstallQuit();
          installingUpdate = true;
        }
        return cleanupRuntimeResources('app-quit');
      })
      .finally(() => stopOwnedDaemonIfCleanupDidNot())
      .then((): void => {
        app.quit();
      })
      .catch(() => {
        app.exit(0);
      });
  });
}

if (hasSingleInstanceLock)
  app.on('window-all-closed', () => {
    if (
      shouldQuitOnAllWindowsClosed({
        platform: process.platform,
        closeToTray: isCloseToTrayEnabled(),
      })
    ) {
      app.quit();
      return;
    }
  });

function wireDesktopInventorySync(
  inventory: ReturnType<typeof getDesktopInventorySyncService>,
): void {
  inventory.setDeleteHooks(
    inventorySyncDeleteHooks(() => getRemoteControlRuntime()?.service ?? null),
  );
  onRemoteControlStateChanged((state): void => {
    applyInventorySyncGate(
      {
        allowIncoming: state.allowIncoming,
        inventorySyncEnabled: state.inventorySyncEnabled ?? true,
      },
      inventory,
    );
  });
  onRemoteInventorySyncSettingChanged((change): void => {
    applyInventorySyncSettingChange(change, inventory, logMainProcessError);
  });
}
