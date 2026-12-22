// Must stay first: files created before it get the wrong owner (CAN-10357).
import './lifecycle/user-default-owner';
import './lifecycle/build-storage-startup';
// Must stay before every import that can open a connection (local-only
// builds only; docs/local-only-build.md).
import './local-only/install-egress-guard';
import { startHeapGuard } from './lib/heap-guard';
import {
  isWorkflowScopedMessageBlocked,
  setWorkflowScopeSelectedOwnerReader,
} from './pipeline-editor/workflow-scope-access';
import { setChatRunningTurnReader } from './pipeline-editor/editor-turns';
import { setOutboundMessageGate } from './lib/web-contents-send';
import { prepareCanopySecureStorage } from '@canopy/desktop-shared/node/build-storage-startup';
import { startWorkEntryAutoDeleteScheduler } from './lib/work-entry-auto-delete';
import { windowAgentInterfacePort } from './agent-host-adapters/window-agent-interface-port';
import { reportStartupStepFailure, runStartupStep } from './lib/startup-step';
import { replayHookChatPlaceholders } from './lib/hook-chat-placeholders';
import { BRAND } from '@canopy/brand/current';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import type { TurnBinding } from '@canopy/protocol/canopy-core';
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
import { registerBotDecisionOverrideHandler } from './ipc/bot-decision-override';
import { registerBotApprovalHandlers } from './ipc/bot-approvals';
import { registerBotWorkHandlers } from './ipc/bot-work';
import { registerBotWorkBrowserReadHandler } from './ipc/bot-work-browser-read';
import { isBotWorkEnabled } from './bots/bot-work-rollout';
import {
  disposeDaemonBotsRoute,
  getLegacyTaskMigrationInDaemon,
  listBotWorkInDaemon,
  listLegacyTaskMigrationsInDaemon,
  notifyBotDeliveriesStartupUnlocked,
  readBotAlwaysAllow,
  registerDaemonBotOwnerHandler,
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
  registerDesktopDaemonHookPauseRoute,
  settleDaemonHookPauses,
} from './canopy-runtime/electron-daemon-hook-pause-access';
import {
  registerDesktopDaemonBranchRenameRoute,
  settleDaemonBranchRenames,
} from './canopy-runtime/electron-daemon-branch-rename-access';
import {
  registerDesktopDaemonHookSettingsRoute,
  settleDaemonHookSettingsSaves,
} from './canopy-runtime/electron-daemon-hook-settings-access';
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
import { setApprovalOwnerResolver } from './ipc/approvals';
import { RENDERER_RELAY_GRANTS } from './ipc/canopy-core-relay';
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
import { initializeLiveShare } from './live-share';
import {
  flushRemoteWebPreviewConsent,
  getRemoteControlRuntime,
  initializeRemoteControl,
  onRemoteControlStateChanged,
  onRemoteInventorySyncSettingChanged,
} from './remote-control/electron-remote-control';
import {
  remoteBridgeControllerKind,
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
// Imported directly (not via the ./ipc barrel) so the module cycle
// index → ipc barrel → snapshot handler cannot leave this binding
// undefined when the before-quit cleanup path runs.
import {
  capturePreviousMainCrashes,
  createMainCrashDeliveryReceipts,
  createForeignCrashDumpFilter,
  flushDesktopInstrumentation,
} from '@canopy/desktop-instrumentation/electron/main';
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
  getProviderTurnUserMessageId,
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
import { shutdownArchiveIoRunner } from './archive/archive-io-runner';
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
import {
  closeChatSearchService,
  getChatSearchService,
} from './chat-search/service';
import { installTurnStateAudit } from './observability/turn-state-audit';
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
import { getClaudeWorkerSessionService } from './integration/claude-worker-session-service';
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
  refreshAgentModelsAtStartup,
  refreshAgentModelsFromStore,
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
import { readChatArchivesFile } from './lib/chat-archives';
import { readChatTabsFile } from './lib/chat-tabs-reader';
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
  resolveWorkEntryForChat,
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
  presentWhenForegroundAllowed,
  setMainWindowResolver,
} from './lib/main-window-focus';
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
import { stopAllRunningShellScripts } from './lib/script-runner';
import { stopAllRunChecks } from './app-advisor/run-check-runner';
import { recordRendererOriginDiagnostic as recordRendererOriginDiagnosticWithRecorder } from './renderer-origin/renderer-origin-diagnostics';
import {
  discardAllStagedSessionImports,
  discardStaleSessionImportArtifacts,
} from './lib/session-transfer';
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
import { drainChatStateThenShutdown } from './lifecycle/chat-state-quit-drain';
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
  RuntimeCleanupStages,
  settleBestEffortCleanup,
  type RuntimeCleanupDiagnostic,
} from './lifecycle/runtime-cleanup';
import { buildShutdownCleanupError } from './lifecycle/runtime-cleanup-errors';
import { createUnsavedCloseGuard } from './lifecycle/unsaved-close-guard';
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
import {
  scheduleDeferredStartupBackgroundTasks,
  shutdownDeferredStartupStreamRepair,
} from './startup-background-tasks';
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

registerLocalOnlyEgressHostSources();

// Electron's Linux singleton implementation forwards the launcher activation
// token natively and installs it before `second-instance`. Electron has already
// removed XDG_ACTIVATION_TOKEN from the environment before this JS runs; an
// additionalData relay of process.env would lose the token (CAN-5820).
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
    search: () => getChatSearchService(),
    // The daemon's chat host owns child search dirtiness once it hosts chats.
    subscribeChildSearchDirty: (listener) =>
      getAdmittedChatStateService()?.subscribeChildSearchDirty(listener) ??
      ((): void => undefined),
    // A canonical chat command holds the target reservation until this durable
    // watermark completes, so Auto Delete cannot enter between the journal
    // commit and its activity update.
    touchTargetAfterCommit: (projectId, worktreeId) =>
      touchWorkspaceTargetAfterCommit(projectId, worktreeId),
    steps: {
      // Keep the worktree's persisted chat badge summary current so sidebar
      // badges render at startup without hydrating full transcripts.
      syncBadges: syncWorktreeChatBadgesFromWrite,
      syncWorkEntrySummary: syncWorkEntrySummaryFromWrite,
      logRetry: logMainProcessWarn,
      publishRuntimeStatus: handleChatTabsWritten,
      // Portal chat-summary/todo/MCP projections and the cowork sidebar nudge
      // follow every canonical materialization (throttled per scope) now that
      // the renderer-driven save choke point is gone.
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

  // Observability's first initialization prunes audit days; install its reader first.
  registerCostRetentionGuard();
}

let mainWindow: BrowserWindow | null = null;
let mainWindowRendererReady = false;
/**
 * The main window's page crashed or a main-frame reload committed, and its
 * renderer has not come back up. App Advisor raises its own chat
 * notifications meanwhile. Sub-frame loads (an HTML file preview's iframe)
 * leave it, and `mainWindowRendererReady`, alone.
 */
let mainWindowPageDown = false;
/**
 * Set when the main window's page goes down, cleared by the next page's first
 * dock report: until then the dock rectangle is the old page's, so App
 * Advisor's docked browser panels stay hidden.
 */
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
/**
 * The full App Advisor window. Without early access its own page is the App
 * Advisor renderer. Under early access the renderer is a view's page
 * (`appAdvisorViewContents`), which `appAdvisorHost` moves between this
 * window and a floating panel in the main window (see `advisor-host.ts`);
 * sends addressed to this window still reach the renderer
 * (`hostRendererInView`).
 */
let appAdvisorWindow: BrowserWindow | null = null;
/**
 * Read once, when the view is made: a view's `webContents` reads `undefined`
 * once its page is destroyed, which at quit happens before the window's
 * `closed`.
 */
let appAdvisorViewContents: WebContents | null = null;
/** The Bot page's view while it is hosted in one (CAN-9868 on-screen). */
let appAdvisorView: WebContentsView | null = null;
let appAdvisorHost: AppAdvisorViewHost<WebContentsView, BrowserWindow> | null =
  null;
/** Transparent native surfaces, each owned by the renderer that opened it. */
const overlayLayerHost = new OverlayLayerHost({
  routeAppLink: (url): Promise<unknown> =>
    routeSafeNavigation({
      url,
      sender: mainWindowRendererReady
        ? (mainWindow?.webContents ?? null)
        : null,
      source: 'app-link',
    }),
  // Layers join lazily; an already-floating Advisor must still stay above.
  onLayerAttached: (window): void => {
    appAdvisorHost?.raise(window);
  },
});
/** The interface zoom the floating panel is sized for. */
let appAdvisorPanelZoom = 1;
/** The floating panel's size (CSS px at 100%), as the user last left it. */
let appAdvisorFloatingSize: AppAdvisorFloatingSize =
  APP_ADVISOR_FLOATING_DEFAULT_SIZE;
let windowStateSaveTimeout: ReturnType<typeof setTimeout> | null = null;
let appAdvisorWindowStateSaveTimeout: ReturnType<typeof setTimeout> | null =
  null;
let pendingAppAdvisorWindowCommands: AppAdvisorWindowCommand[] = [];
let appAdvisorWindowCreating: Promise<BrowserWindow> | null = null;
/** Early access: the floating panel is minimized to its bubble. */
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
// Asks the main-window renderer before a close or quit drops unsaved workflow
// edits (CAN-4072). Inert until the renderer reports dirty state.
const unsavedCloseGuard = createUnsavedCloseGuard({
  onDirtyChange: (): void => reportWorkflowDirtyState(),
  revealWindow: (): void => {
    // The user just asked to close or quit, so bringing the window forward
    // is theirs to expect; a hidden window would hold an invisible prompt.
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
let runtimeCleanupPromise: Promise<void> | null = null;
let packageTransactionTracker: TerminalTransactionTracker | null = null;
let drainedProcessExitGuard: DrainedProcessExitGuard | null = null;
let desktopCanopyRuntime: DesktopCanopyDispatcher | null = null;
let closeChatStatePush: (() => void) | null = null;
let closeCanopyCloudSessionStatusPush: (() => void) | null = null;
/** E2E builds only: the daemon-backed W5 store arm a performance launch chose. */
let w5StoreArm: W5StoreArmHandle | null = null;
const DESKTOP_CANOPY_RUNTIME_SHUTDOWN_TIMEOUT_MS = 750;
/** How long quit waits for queued Ledger lifecycle steps before storage stops. */
const LEDGER_LIFECYCLE_DRAIN_TIMEOUT_MS = 2_000;
let signalExitStarted = false;
let cancelStartupBackgroundTasks: (() => void) | null = null;
let stopMainEventLoopMonitor: (() => void) | null = null;
let stopChatStorageActivityDiagnostics:
  | ((options?: { flush?: boolean }) => void)
  | null = null;
let uninstallFeatureFlagRecoveryTriggers: (() => void) | null = null;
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

/**
 * Give deterministic Electron specs the same commit-before-broadcast ingress
 * as real providers. The build-time gate removes this seam from production.
 */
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
  // Scalar-only route diagnostics for held-sink Electron checks. The handler
  // is absent from release builds and never exposes provider event payloads.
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
  // The performance harness times this round trip to judge main's
  // responsiveness (CAN-6935). It does no app work and, registered outside
  // registerIpcHandler, records no work counter.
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
      // A daemon-owned chat queue has no main queue to hold (CAN-9199 CQ-1).
      if (!isMainChatQueueAdmitted()) return;
      const queue = getChatQueueService();
      // Model the host gate held by a dispatched turn, without a live provider.
      // Normal completion and Stop release it through the production queue.
      queue.invalidatePendingInputOperations(target);
      queue.confirmTurnRevived(target, target.turnUserMessageId);
    },
  });
  // Canonical root turns start and end only from lifecycle receipts (turn-state
  // phase 35c5d), which injected chat events lack. Publish a provider
  // session's receipts for an injected turn through the production producer.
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
      // The injected turn stands in for a provider session's live host.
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
  // Exercise the real scoped and App Advisor main dispatch paths with captured
  // fixture identities; the build-time gate removes this seam from production.
  Object.defineProperty(globalThis, '__CANOPY_E2E_BROWSER_DOWNLOADS__', {
    configurable: true,
    value: () => getBrowserService()?.downloads.listActive() ?? [],
  });
  // Final-review fixtures retain the actual service/IPC path and are removed
  // from production by the enclosing build-time gate. Only one captured
  // profile may be armed; every wrapper restores itself within 30 seconds.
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
  // Hold one fixture profile's restoration without changing maintenance
  // admission or exposing the BrowserService instance to the test runner.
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
          // captureProfileViews returns { snapshot, bounds, visible } records.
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
  // Hold every browser session creation so UI automation can observe a tab
  // that is placed and loading before its backend session exists.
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
  // The browser context regression needs an actual authenticated HTTP ingress.
  // Expose only a synthetic seeded route, never the service or arbitrary owners.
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
  // A Canopy action that asks for approval needs a live session for the chat
  // that called it. Specs run no provider session, so they register a real
  // one for a chat, with a mode, here.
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
            /** The worktree whose root Auto treats as the workspace. */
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
          // As the fixture's route declares (CAN-10162 C4).
          chatTurn: false,
          provider: 'claude',
          workspaceRoot,
          mode,
          sessionRules: [],
          getWindow: () =>
            // Default Bot only: E2E App Advisor fixtures attach to its window.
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
    // Inspector calls can arrive inside another browser command's ALS scope.
    // Capture the clean startup boundary once, while preserving each command's
    // own runtime-generation checks inside the real dispatchers.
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
  // Ledger panel specs seed entries through the desktop dispatcher.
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
      // Injected events stand in for a provider session, so feed main's own
      // live background-task reducer the same way a real session does.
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
function runStartupCrashDumpSweep(): Promise<void> {
  return runStartupCrashDumpSweepWithDeps({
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
}

const W5_REFUSAL_FLUSH_TIMEOUT_MS = 1_000;

/**
 * TRANSITIONAL (CAN-3797 Q3): startup refuses while data maintenance holds the
 * data folder. Final copy waits until maintenance is user-facing (CAN-4498);
 * remove with the W5 host cohort. Nothing has started yet, so exit directly.
 */
function exitForW5HostRefusal(message: string): void {
  // A modal alert would block headless E2E launches, which assert the exit.
  if (!__CANOPY_E2E__)
    dialog.showErrorBox(`Couldn't open ${BRAND.displayName}`, message);
  let exited = false;
  const exit = (): void => {
    if (exited) return;
    exited = true;
    app.exit(1);
  };
  // Exit once stderr flushes: pipe writes are asynchronous on macOS, and
  // app.exit() drops a pending one. The timer bounds a stalled stderr.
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

function unlockStartupWork(): void {
  if (startupUnlocked || appIsQuitting) return;
  startupUnlocked = true;

  recordRealisticStartupPerformanceEvent('startup:unlock');
  // Persisted auto-delete arms wait for startup recovery: the resume queue
  // starts just before this, so interrupted turns count as busy first.
  workEntryAutoDeleteScheduler ??= startWorkEntryAutoDeleteScheduler();

  recordRealisticStartupPerformanceEvent('startup:automations:requested');
  // Rebind items of projects moved before rebinding existed, before the
  // first scheduled run; a failed sweep never holds back the schedules.
  void getBackgroundExecutionContextRebinder()
    .repairRecordedOwnershipChanges()
    .catch((error: unknown): void => {
      logMainProcessError(
        'Failed to repair background execution bindings:',
        error,
      );
      reportStartupStepFailure('service.background_binding_repair', error);
    })
    // CAN-4174: the window reaction listens before the first run is sent.
    .then((): Promise<void> => whenInitiatedPresentationReady())
    .then(
      (): Promise<void> =>
        getAutomationsService()
          .start()
          .catch((error: unknown): Promise<void> => {
            // The scheduler retries on its own (the daemon may still be
            // starting); conversion waits for the start that succeeds.
            reportStartupStepFailure('service.automations', error);
            return getAutomationsService().whenStarted();
          }),
    )
    .then((): void => {
      recordRealisticStartupPerformanceEvent('startup:automations:completed');
      // CAN-5479: converts the remaining chat automations once released.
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
  // Chat search schema 11 (CAN-8244): the index earlier builds wrote, at its
  // old path, can hold workflow assistant chat text. Delete it every launch;
  // the live index has its own path, so this opens nothing and races nothing.
  const chatSearch = getChatSearchService();
  void chatSearch.purgeStaleStorage().catch((error: unknown): void => {
    logMainProcessError('Failed to purge an old chat search index:', error);
  });
  initializeResourceMonitorService(() => mainWindow);
  recordRealisticStartupPerformanceEvent('startup:resource-monitor:started');
  // Beachballs are main-thread stalls that process CPU averages cannot show.
  // Record each window with a long stall or sustained jank in app-events, with
  // what main was doing: its utilization, thread-pool probe latency, chat
  // commits, running turns, and background code-graph generation.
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
  // About once a minute while chat storage is active: per-scope summaries in
  // session-events and an aggregate without identifiers in app-events.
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
      // CAN-8315: only this quit stops this build's daemon (see cleanup).
      noteUpdateInstallQuit();
      return cleanupRuntimeResources('app-quit').catch(() => {
        // Cleanup has crossed irreversible process-lifetime gates. The app
        // cannot safely remain open or retry the memoized cleanup promise.
        app.exit(0);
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
            // Idle gets its own callback. A busy edge must also withdraw an
            // existing timer, even when the transaction ends before it fires.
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
  // A device AI gateway set up while signed out moves to the account that
  // signs in, when that account has none.
  disposeLocalModelGatewayMigration ??= startLocalModelGatewayMigration();
  // Flush turn ratings queued while signed out (CAN-1521). Sign-in is the
  // trigger that makes rate-as-guest → sign in work.
  disposeTurnFeedbackFlush ??= subscribeTurnFeedbackFlush();
  // Upload install subscriptions when a non-guest account signs in or
  // switches (CAN-2334).
  disposeSharedItemSubscriptionFlush ??= subscribeSharedItemSubscriptionFlush();
  disposeCuratedMcpRefresh = startCuratedMcpRefresh();
  // Plugins installed before a provider was connected reach it once its
  // sign-in is confirmed (CAN-3639). Deferred with the other background work;
  // a provider the startup prewarm already confirmed is replayed on subscribe.
  disposeProviderPluginBackfill ??= startProviderPluginBackfill({
    subscribe: subscribeConfirmedProviderAuth,
  });
  // Cloud chats reach this computer's allowed MCP servers (CAN-6176); it
  // holds nothing until a server is allowed.
  disposeCloudReachBack ??= startCloudReachBack();
  // A sign-in to a different Claude or Codex account ends session-scoped AI
  // Credits routing (CAN-4200). Startup replay covers a switch made while the
  // app was closed.
  disposeNativeAccountChangeTracking ??= startNativeAccountChangeTracking({
    subscribe: subscribeConfirmedProviderAuth,
    clearRoutingCaches: (): void => {
      clearAiCreditsRoutingContextCache();
      clearAiCreditsRoutingModeCache();
    },
  });
  // One app-wide usage-limit lock per provider with one check every five
  // minutes while a limit is on (CAN-9814). It resumes a saved schedule.
  disposeProviderUsageLock ??= startProviderUsageLock();
  // A Bot workflow run paused on a usage limit resumes once its provider
  // clears (CAN-9815). Attached right after the lock starts, before any
  // release can happen.
  disposeBotRunUsageResume ??= startAppBotRunUsageResume(getMainWindow);
  // CAN-10390 R6: a restarting Bot task keeps its slot in the held pump.
  setRestartPendingTasks(restartPendingTasks);
  // Bot trigger events waiting on a usage limit or a restart are sent once
  // it clears and once the lock has started (CAN-10217).
  disposeBotTriggerDelivery ??= startBotTriggerDelivery();
  // CAN-10682: a Bot pause or resume a restart interrupted is finished.
  void import('./bots/bot-pause')
    .then(({ getBotPauseService }) => getBotPauseService().reconcile())
    .catch((error: unknown) =>
      logMainProcessWarn('[bots] Could not finish a Bot pause', error),
    );
  // New Gmail mail for Bots with a Gmail trigger: every 10 minutes, at start
  // and on resume, while the release and Bot modes switches are on
  // (CAN-10505).
  disposeGmailTriggerPoller ??= startGmailTriggerPoller(powerMonitor);
  // Bot tasks whose first message waits for a free slot (CAN-10290).
  disposeBotHeldStarts ??= startBotHeldStarts();
  // Linear answers still to post back after a restart (CAN-10221).
  disposeBotTriggerReplies ??= startBotTriggerReplies();
  // Anonymous Bot usage events and the daily inventory, only while Usage
  // analytics is on (CAN-10679).
  disposeBotUsageEvents ??= startBotUsageEvents();
}

function getAppAdvisorWindow(): BrowserWindow | null {
  return appAdvisorWindow;
}

/**
 * App Advisor's renderer page as a window-like surface: the window itself,
 * or under early access the view it hosts. For code that matches a renderer
 * by identity (IPC callers) rather than sending to it.
 */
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

/**
 * CAN-9868: the Bot page is drawn on screen: open, its view drawn (a docked
 * page the main window has left or covered is set invisible), and the window
 * holding it shown and not minimised. Keyboard focus plays no part.
 */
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

/**
 * The early access layout, from where the host has the renderer: hidden, the
 * layout it last showed, which its page keeps rendering.
 */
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

/**
 * Lets queued Ledger lifecycle steps finish before Ledger storage shuts down,
 * which would otherwise reject them. Bounded, and it never fails quit: the
 * next startup pass settles whatever is left. Resolves at once when no
 * lifecycle step ever ran.
 */
async function drainLedgerLifecycle(): Promise<void> {
  let cancelTimeout = (): void => undefined;
  const timeout = new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, LEDGER_LIFECYCLE_DRAIN_TIMEOUT_MS);
    cancelTimeout = (): void => clearTimeout(timer);
  });
  try {
    await Promise.race([whenLedgerLifecycleIdle(), timeout]);
  } catch {
    // Best effort: an unexpected lifecycle rejection must not fail quit.
  } finally {
    cancelTimeout();
  }
}

let runtimeCleanupComplete = false;
let startupRecoveryPromise: Promise<void> | null = null;

const panelLayoutFlushedClosingWindows = new WeakSet<BrowserWindow>();
/** Windows whose close waits on the panel-layout flush or its prompt. */
const panelLayoutSettlingClosingWindows = new WeakSet<BrowserWindow>();
let panelLayoutQuitCheckInFlight = false;

/**
 * The page that renders a window's panel layouts. The Orchestrator's window
 * keeps its own page blank, so it never loads and never answers a script, and
 * renders in `appAdvisorViewContents` instead (CAN-10658). A crashed page
 * would not answer either, and holds no layout left to save.
 */
function panelLayoutRendererContents(
  win: BrowserWindow | null,
): WebContents | null {
  if (win === null || win.isDestroyed()) return null;
  const contents =
    win === appAdvisorWindow && appAdvisorViewContents !== null
      ? appAdvisorViewContents
      : win.webContents;
  return contents.isDestroyed() || contents.isCrashed() ? null : contents;
}

/**
 * Flushes every live renderer's dirty panel layouts to core-daemon. Resolves
 * `committed` only when each renderer confirmed every save; a rejected save,
 * a renderer that could not be asked, or a daemon that did not answer within
 * `timeoutMs` is `uncommitted` (CAN-9905).
 */
async function flushRendererPanelLayouts(
  windows: readonly (BrowserWindow | null)[],
  timeoutMs = 2_000,
): Promise<'committed' | 'uncommitted'> {
  const renderers = windows
    .map(panelLayoutRendererContents)
    .filter((contents): contents is WebContents => contents !== null);
  if (renderers.length === 0) return 'committed';
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<'uncommitted'>((resolve) => {
    timer = setTimeout(() => resolve('uncommitted'), timeoutMs);
  });
  const flushed = Promise.all(
    renderers.map(async (contents): Promise<boolean> => {
      try {
        const outcome: unknown = await contents.executeJavaScript(
          'typeof window.__canopyFlushPanelLayoutsBeforeQuit === "function" ? window.__canopyFlushPanelLayoutsBeforeQuit() : undefined',
        );
        // A renderer without the bridge holds no layout to lose.
        return (
          outcome === undefined ||
          (typeof outcome === 'object' &&
            outcome !== null &&
            'committed' in outcome &&
            outcome.committed === true)
        );
      } catch {
        return false;
      }
    }),
  ).then((committed) =>
    committed.every(Boolean) ? 'committed' : ('uncommitted' as const),
  );
  try {
    return await Promise.race([flushed, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Before a window close or a quit: flushes the renderers' panel layouts and,
 * while core-daemon has not confirmed the last change, keeps the window and
 * asks the user to try again or leave without it, so a stalled daemon never
 * drops the last layout edit silently (CAN-9905). Resolves once the layouts
 * are saved or the user chose to leave.
 */
async function settlePanelLayoutsBeforeLeaving(
  windows: readonly (BrowserWindow | null)[],
  reason: 'close' | 'quit',
): Promise<void> {
  for (;;) {
    if ((await flushRendererPanelLayouts(windows)) === 'committed') return;
    const parent = windows.find(
      (win): win is BrowserWindow =>
        win !== null && !win.isDestroyed() && win.isVisible(),
    );
    const options: Electron.MessageBoxOptions = {
      type: 'warning',
      buttons: [
        'Try again',
        reason === 'quit' ? 'Quit anyway' : 'Close anyway',
      ],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
      // A person only asked to leave: say what they lose (the tab
      // arrangement) and what they keep, without the storage mechanism.
      message: "Couldn't save how your tabs are arranged",
      // Chats and files persist apart from the layout, so only the
      // arrangement is at stake.
      detail:
        reason === 'quit'
          ? 'Your chats and files are safe. If you quit now, your tabs reopen as they were before your last change.'
          : 'Your chats and files are safe. If you close now, your tabs reopen as they were before your last change.',
    };
    const { response } = parent
      ? await dialog.showMessageBox(parent, options)
      : await dialog.showMessageBox(options);
    if (response !== 0) {
      logMainProcessWarn(
        "Leaving with an unsaved panel layout change at the user's request.",
        { reason },
      );
      return;
    }
  }
}

async function cleanupRuntimeResources(
  reason: 'app-quit' | 'fatal-exit',
): Promise<void> {
  if (runtimeCleanupPromise !== null) {
    return runtimeCleanupPromise;
  }

  // Set before any await: the usage-analytics opt-out ping reads it before
  // every step, so no new request starts once quit begins.
  appIsQuitting = true;
  disposeDaemonStartDiagnostics();
  workspaceStartup.cancel();
  stopPreferencesGenerationStamp();
  stopSettingsWriteRefreshRetries();
  stopMainEventLoopMonitor?.();
  stopMainEventLoopMonitor = null;
  stopPersonalCatalogSync();
  stopCloudProjectBinding();
  beginDaemonOwnerQuit();
  stopCloudProjectSetupSweep();
  stopResumeQueue();
  beginSplitTemporaryWorkspaceShutdown();
  cancelPendingW5FlipHandoff();
  // CAN-10106: no automatic background service retry starts a new setup
  // during the drains; existing sessions keep serving them.
  getElectronDaemonHealth().endAutomaticRetry();
  let diagnosticsOpen = true;
  abortLifecycleGitWrites();
  const reportCleanup = (event: RuntimeCleanupDiagnostic): void => {
    // The file sink survives observability disposal and the updater's direct
    // cleanup path (which runs before Electron emits before-quit).
    logMainProcessInfo('[shutdown]', event);
    if (diagnosticsOpen) getObservabilityService().recordAppDiagnostic(event);
  };
  const stages = new RuntimeCleanupStages(reportCleanup, reason);
  const exitGuard = new DrainedProcessExitGuard({
    exit: (): void => app.exit(0),
    report: reportCleanup,
    reason,
  });
  drainedProcessExitGuard = exitGuard;
  runtimeCleanupPromise = stages.run('runtime', async (): Promise<void> => {
    // A failed preparatory stage must not skip the recovery drains or the
    // provider stops below; it fails the runtime stage once teardown finishes.
    const preparationFailures: unknown[] = [];
    const deferPreparationFailure = (stage: Promise<unknown>): Promise<void> =>
      stage.then(
        () => undefined,
        (error: unknown): void => {
          logMainProcessWarn('[shutdown] Preparatory stage failed', error);
          preparationFailures.push(error);
        },
      );
    // Release the OS-level chord first: nothing below depends on it and a
    // registration must never outlive the process that owns the callback.
    disposeGlobalFocusShortcutService();
    await settleBestEffortCleanup(
      stages.run('foreign-activity', () =>
        Promise.race([
          getForeignActivityCarryoverService().shutdown(),
          new Promise<void>((resolve) => setTimeout(resolve, 3_000)),
        ]),
      ),
    );
    stopSuggestionsGateHydration();
    stopSkillSuggestions();
    await settleBestEffortCleanup(
      stages.run('local-memory-usage', flushPendingLocalMemoryUsage),
    );
    await settleBestEffortCleanup(
      stages.run('remote-web-preview-consent', flushRemoteWebPreviewConsent),
    );
    await deferPreparationFailure(stages.run('resume-queue', flushResumeQueue));
    setLedgerPendingTitleScheduler(undefined);
    await deferPreparationFailure(
      stages.run(
        'ledger-pending-titles',
        shutdownDesktopPendingTitleOrchestrator,
      ),
    );
    shutdownBackgroundHelperQueue();
    const windowStateFlush = stages.run(
      'window-state',
      flushPendingWindowState,
    );
    const appAdvisorWindowStateFlush = stages.run(
      'advisor-window-state',
      flushPendingAppAdvisorWindowState,
    );
    stopAllPlanRealtimeSubscriptions();
    disposeDesktopSessionSnapshotHandlers();
    stopOrgEnforcedSettingsSync();
    disposeOnboardingProfileSync?.();
    disposeOnboardingProfileSync = null;
    disposeLocalModelGatewayMigration?.();
    disposeLocalModelGatewayMigration = null;
    disposeLocalModelGatewayPolicySync?.();
    disposeLocalModelGatewayPolicySync = null;
    disposeModelGatewayStaleKeyCleanup?.();
    disposeModelGatewayStaleKeyCleanup = null;
    disposeCuratedMcpRefresh?.();
    disposeCuratedMcpRefresh = null;
    disposeProviderPluginBackfill?.();
    disposeProviderPluginBackfill = null;
    disposeCloudReachBack?.();
    disposeCloudReachBack = null;
    disposeNativeAccountChangeTracking?.();
    disposeNativeAccountChangeTracking = null;
    disposeBotRunUsageResume?.();
    disposeBotRunUsageResume = null;
    disposeGmailTriggerPoller?.();
    disposeGmailTriggerPoller = null;
    disposeBotTriggerDelivery?.();
    disposeBotTriggerDelivery = null;
    disposeBotHeldStarts?.();
    disposeBotHeldStarts = null;
    disposeBotTriggerReplies?.();
    disposeBotTriggerReplies = null;
    disposeBotUsageEvents?.();
    disposeBotUsageEvents = null;
    disposeProviderUsageLock?.();
    disposeProviderUsageLock = null;
    disposeProviderAccountConnectTelemetry?.();
    disposeProviderAccountConnectTelemetry = null;
    setAiGatewayCatalogRetryHandler(undefined);
    aiGatewayModelCatalogService?.dispose();
    aiGatewayModelCatalogService = null;
    // Detach the module-scope proxy diagnostic sink before the observability
    // service is disposed; otherwise a late in-flight proxy failure keeps
    // pushing records into a torn-down service during shutdown.
    setCodexGatewayProxyDiagnosticSink(undefined);
    // Snapshot every active target before producer teardown. Hook/script/PTY
    // stop APIs can return before their asynchronous exit notifications, so
    // this final watermark must be initiated while their registries are intact.
    const activeTargetTouchFlush = stages.run(
      'active-target-touch',
      touchActiveAutoArchiveTargets,
    );
    // Disarm the scheduler and drain any active sweep before services used by
    // Auto Delete begins shutting down. Activity subscriptions stay attached
    // until producers have emitted their final inactivity watermarks below.
    await deferPreparationFailure(
      stages.run('work-entry-auto-delete', () =>
        workEntryAutoDeleteScheduler?.stop(),
      ),
    );
    await deferPreparationFailure(
      stages.run('auto-archive', () => autoArchiveScheduler?.stopScheduling()),
    );
    // Stream repair owns the same durable ports as live delegation actors.
    // Disarm the gate and drain its current scope before watcher/chat teardown.
    cancelStartupBackgroundTasks?.();
    cancelStartupBackgroundTasks = null;
    await deferPreparationFailure(
      stages.run(
        'delegation-startup-repair',
        shutdownDeferredStartupStreamRepair,
      ),
    );
    // Stop schedulers before closing admission and checkpointing active work.
    getAutomationsService().stop();
    getAppAdvisorWatcherService().shutdown();
    const localWatcherShutdown = settleBestEffortCleanup(
      stages.run('watcher-drain', () => getAppAdvisorWatcherService().drain()),
    );
    holdHooksForShutdown();
    if (startupRecoveryPromise)
      await deferPreparationFailure(
        stages.run('startup-recovery', () => startupRecoveryPromise),
      );
    // Before chat and runtime teardown can end or fail a daemon host step in
    // flight, such as an agent-reply wait: its run should pause, not settle
    // on a quit (CAN-6033).
    await stages.bestEffort('daemon-host-steps', async (): Promise<void> => {
      const owner = await import('./pipelines/daemon-pipeline-owner');
      owner.stopDaemonPipelineOwnerSettlement();
    });
    // The checkpoint goes through core while its runtime still runs; with
    // none, nothing could have started a run, so only admission closes.
    const pipelinePauseFrom = Date.now();
    const pipelinePause = stages.run('pipeline-recovery', () =>
      desktopCanopyRuntime
        ? checkpointPipelinesThroughLocalWorker()
        : pauseAllActivePipelineExecutions(),
    );
    // CAN-10055 R3: only a checkpoint that completed opens a clean-quit
    // window, whose Bot run pauses the next launch may resume.
    const pipelinePauseTo = pipelinePause.then(
      () => Date.now(),
      () => undefined,
    );
    const splitBackgroundDrain = stages
      .run('split-background', drainSplitTemporaryWorkspaceBackgroundPhases)
      .catch(() => undefined);
    // Stop in-flight Add project clones so git's helpers do not outlive the
    // app. Clone jobs remove their partial checkouts; clones without a job
    // keep theirs, reserved for launch recovery.
    const cloneJobsShutdown = stages
      .run('clone-jobs', shutdownCloneJobs)
      .catch(() => undefined);
    const stagedSessionImportCleanup = stages
      .run('session-imports', discardAllStagedSessionImports)
      .catch(() => undefined);
    getPipelineAdvisorService().shutdown(reason);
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
    // Provider event routes and runtime transports must survive both drains.
    const recoveryDrainResults = await Promise.allSettled([
      pipelinePause,
      localWatcherShutdown,
      chatShutdown,
      claudeTerminalShutdown,
    ]);
    // First provider stop: Copilot closes admission and revokes runtimes, then
    // drains rotations alongside the other provider stops in the stage below.
    const copilotShutdown = shutdownCopilotConnections();
    // Session teardown performs the bounded final output drain. Clear any
    // orphan pollers only after that drain has had access to their state.
    stopAllOutputPolling();
    const recoveryDrainFailures = recoveryDrainResults.filter(
      (result) => result.status === 'rejected',
    );
    // A fatal exit's cleanup is no clean quit: its pauses stay offered.
    const cleanQuitTo = await pipelinePauseTo;
    if (reason === 'app-quit' && cleanQuitTo !== undefined)
      await stages.bestEffort('bot-run-restart-window', () =>
        recordBotRunCleanQuit([pipelinePauseFrom, cleanQuitTo]),
      );
    // Stop every Codex app-server (pooled and one-shot) with a bounded,
    // awaited SIGTERM → SIGKILL escalation. The pool's own force-kill timers
    // are unref'd and die with the main process, and the app-servers are
    // spawned detached — without this sweep a slow-to-exit app-server
    // survives quit as an orphan holding the shared Codex state DB, wedging
    // every Codex session and marketplace call in the next app launch.
    const codexRuntimeShutdown = stages
      .run('codex-runtime', shutdownCodexRuntimeService)
      .catch(() => undefined);
    // Bounded: a Connect that is mid-extraction or a running approval check
    // stops on abort, but quit must never wait on either indefinitely.
    const cursorShutdown = stages.run('cursor-connections', () =>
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
    cancelAllDiscoveries();
    stopAllRunningShellScripts();
    stopAllRunChecks();
    disposeTurnFeedbackFlush?.();
    disposeTurnFeedbackFlush = null;
    disposeSharedItemSubscriptionFlush?.();
    disposeSharedItemSubscriptionFlush = null;
    stopArchivedContainerRetention?.();
    stopArchivedContainerRetention = null;
    stopSlackInterestProfileSync?.();
    stopSlackInterestProfileSync = null;
    // Kill any in-flight/queued off-main code-graph build workers so quitting
    // Canopy can never leave a `code-graph-build` utilityProcess orphaned or
    // still writing to a worktree's graph.db after the app exits. Kills are
    // issued synchronously here; the returned promise (killed workers have
    // exited, with a bounded per-worker fallthrough — it never rejects) is
    // awaited just before `getCodeGraphWorktreeLifecycle().closeAll()` below so
    // no worker is left racing that close.
    const codeGraphBaseTeardown = stages
      .run('code-graph-base', shutdownCodeGraphBaseMaintenance)
      .catch(() => undefined);
    const codeGraphWorkerTeardown = codeGraphBaseTeardown.then(() =>
      stages.run('code-graph-builds', killAllBuilds),
    );
    const codeGraphReadTeardown = stages
      .run('code-graph-readers', shutdownCodeGraphReadWorkers)
      .catch(() => undefined);
    const codeGraphFingerprintTeardown = stages
      .run('code-graph-fingerprints', shutdownCodeGraphFingerprintWorkers)
      .catch(() => undefined);
    // Cancel any in-progress OAuth connect/login flows so their loopback
    // servers and 10-minute timeouts don't outlive shutdown. Dynamic import
    // mirrors the ipc/settings.ts pattern and keeps these modules off
    // index.ts's static graph; best-effort so a failed import can't block quit.
    void (async (): Promise<void> => {
      try {
        const { cancelCanopyCloudOAuthLogin } =
          await import('./canopy-cloud/oauth-login');
        cancelCanopyCloudOAuthLogin();
      } catch {
        // best-effort: never block shutdown on a cancel failure
      }
    })();
    getGitHubBroker().shutdown();
    stopWorktreeBranchWatchers();
    stopWorktreesFileWatchers();
    stopWorkspaceApprovalsManifestWatchers();
    const browserShutdown = stages.run('browser', () =>
      getBrowserService()?.shutdown(),
    );
    const claudeWorkerShutdown = stages.run('claude-worker-sessions', () =>
      getClaudeWorkerSessionService().shutdown(),
    );
    terminalPersistenceStore.markAllLiveTerminalsExited(
      reason === 'app-quit' ? 'app-quit' : 'fatal-exit',
    );
    // Flush any renderer-debounced panel-layout snapshots before teardown so
    // the last grid mutation reaches main and core-daemon before windows unload
    // and daemon sessions close (CAN-9905).
    if (reason === 'app-quit') {
      await stages.bestEffort('panel-layout-renderer-flush', () =>
        flushRendererPanelLayouts([mainWindow, appAdvisorWindow]),
      );
    }
    panelLayoutPersistenceStore.flushAllSync();
    workerTerminal.killAll({ reason });
    // D4: daemon terminals end before this app's daemon session closes.
    // The daemon's record stamps its live terminals with the quit first
    // (bounded), so none reads as lost next launch (CAN-7051).
    const daemonTerminalsTeardown = stages
      .run('daemon-terminals', async () => {
        await terminalPersistenceStore.shutdownDaemonTerminals(
          reason === 'app-quit' ? 'app-quit' : 'fatal-exit',
        );
        await workerTerminal.daemonTerminals?.killAll({ reason });
      })
      .catch(() => undefined);
    getDesktopInventorySyncService().dispose();
    uninstallFeatureFlagRecoveryTriggers?.();
    uninstallFeatureFlagRecoveryTriggers = null;
    await stages.run('labs-experiments', disposeLabsExperimentsService);
    await stages.run('feature-flags', disposeFeatureFlagService);
    destroyBackgroundTray();
    await stages.run('activation-journey', shutdownActivationJourney);
    getVoiceService().shutdown();
    shutdownSignInRuns();
    await stages.run('ollama', () => getOllamaService().shutdown('app-quit'));
    await stages.run('account-proxy-local', shutdownLocalAccountProxyAtQuit);
    await splitBackgroundDrain;
    await codexRuntimeShutdown;
    await pipelineProcessTermination;
    await claudeProcessTermination;
    await providerProcessTermination;
    await archiveIoTermination;
    await cursorShutdown;
    await stagedSessionImportCleanup;
    await cloneJobsShutdown;
    await stages
      .run('codex-plugin-worker', shutdownCodexPluginMaterializationWorker)
      .catch(() => undefined);
    await codexProcessTermination;
    await stages
      .run('codex-catalog', cleanupGatewayCompatibleCodexCatalog)
      .catch(() => undefined);
    await browserShutdown;
    await claudeWorkerShutdown;
    childToolsSettlement?.stop();
    await stages.run('child-tools-settlement', () =>
      childToolsSettlement?.drain(),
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
    // CAN-4731: a routed Git write settles before its daemon session closes.
    await stages.bestEffort('daemon-git-writes', settleDaemonGitWrites);
    // CAN-8885: so does a routed hook pause.
    await stages.bestEffort('daemon-hook-pauses', settleDaemonHookPauses);
    // CAN-3820: so does a routed branch rename.
    await stages.bestEffort('daemon-branch-renames', settleDaemonBranchRenames);
    // CAN-4413: so does a routed hook settings save.
    await stages.bestEffort(
      'daemon-hook-settings',
      settleDaemonHookSettingsSaves,
    );
    // CAN-9905: drain accepted panel-layout saves before daemon sessions close.
    await stages.bestEffort('daemon-panel-layout-saves', () =>
      panelLayoutPersistenceStore.drainPendingSaves(),
    );
    // The Agent Ledger store and journals live on the daemon (CAN-9905
    // LG-2a), so the Ledger stops before its daemon session closes below.
    // Ledger tools depend on the Ledger storage, so they unbind before the
    // Ledger stages: a tool call made during quit gets the typed
    // ledger_runtime_unavailable refusal.
    // Sync next, so a purge waiting at quit does not wait on the network.
    bindLedgerToolsDispatcher(null);
    await stages.run('ledger-sync', () => stopLedgerSync());
    await stages.run('ledger-lifecycle', () => drainLedgerLifecycle());
    await stages
      .run('ledger-storage', () => shutdownLedgerStorageHost())
      .catch(() => undefined);
    // A resolved blocker queues a clear and flushes immediately. Drain the
    // attention tracker before telemetry closes ingress and daemon connections
    // close so pending clears are not skipped or dropped.
    const attentionTracker = getAttentionTracker();
    attentionTracker.dispose();
    await stages
      .run('attention-tracker', () => attentionTracker.drain())
      .catch(() => undefined);
    await stages.bestEffort(
      'electron-daemon-connections',
      async (): Promise<void> => {
        // Stop Bot event reconnects, Labs gate mirroring, and fallback drain
        // before closing the owner session (CAN-9910).
        await disposeDaemonBotsRoute();
        // The owner subscription closes before the shared sessions (CAN-5771).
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
    // The last chat-storage summary counts the commits made while chat state
    // drained, and is recorded before observability is disposed below.
    stopChatStorageActivityDiagnostics?.({ flush: true });
    stopChatStorageActivityDiagnostics = null;
    // Keep activity subscriptions alive until every producer has stopped so
    // terminal/session teardown can publish its final inactivity watermark.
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
    await stages
      .run('chat-search', closeChatSearchService)
      .catch(() => undefined);
    await stages.run('memory-sync', () => detachMemorySync());
    // After every W5 writer above (including the workspace touch flush), so
    // no commit is refused or cut off at quit.
    if (__CANOPY_E2E__ && w5StoreArm) {
      const arm = w5StoreArm;
      await stages
        .run('w5-store-arm', () => arm.shutdown())
        .catch(() => undefined);
    }
    await stages
      .run('w5-commit-log', () => shutdownW5CommitLogHost())
      .catch(() => undefined);
    // A flip build's W5 sessions outlive the Files route until here.
    await stages.bestEffort('w5-daemon-handoff', disposeW5FlipHandoff);
    // CAN-8315: after every daemon session closed, so its stop starts no
    // reconnect or respawn, and before the main log closes. A no-op unless
    // the updater's install hook began this quit.
    await stages.bestEffort(
      'own-daemon-update-stop',
      stopOwnDaemonBeforeUpdateInstall,
    );
    // Also closes the desktop integration server, which aliases this service.
    await stages.bestEffort('mcp-proxy', () =>
      getMcpHttpProxyService().shutdown(),
    );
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
    // Stop auto-reshares before observability disposes (it unsubscribes from
    // the observability event stream and clears pending debounce timers).
    getSharedRunAutoUpdater().shutdown();
    // Stop relaying shared-run comment updates and focus polls (CAN-10301 A2).
    getSharedRunCommentRelay().shutdown();
    // Unsubscribes from observability and cancels pending signal retries.
    disposeProductActivityReporter();
    // Scheduling halted when quit began (`appIsQuitting`); this waits for a
    // request already sent and the marker write after its 2xx, so a relaunch
    // the same UTC day doesn't count again.
    await stages.bestEffort('usage-analytics-optout-ping', () =>
      usageAnalyticsOptOutPing?.stop(),
    );
    // Drain pending telemetry before observability disposes its sidecars.
    await stages
      .run('telemetry-outbox', () => getTelemetrySyncService().dispose())
      .catch(() => undefined);
    await stages.run('observability', () => {
      diagnosticsOpen = false;
      return getObservabilityService().dispose();
    });
    const shutdownCleanupError = buildShutdownCleanupError(
      recoveryDrainFailures,
      preparationFailures,
      formatUnknownError,
    );
    if (shutdownCleanupError) throw shutdownCleanupError;
  });
  // Datadog starts Electron's Crashpad handler. On Linux it can outlive all
  // windows and app-owned children. Stop it last, on success or cleanup failure,
  // while the single-instance lock still protects this crash database.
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
      // The OUTER runtime stage has emitted completed, including after observability.
      // A local-only build's blocked-egress lines land before quit (never rejects).
      await drainEgressLog();
      await drainMainProcessLogging();
      runtimeCleanupComplete = true;
      exitGuard.markCleanupComplete();
    },
    async (error: unknown): Promise<never> => {
      // Include the outer failed diagnostic and the final error before closing ingress.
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
  return runtimeCleanupPromise;
}

function exitAfterSignalCleanup(exitCode: number): void {
  if (signalExitStarted) {
    return;
  }

  signalExitStarted = true;
  void (async (): Promise<void> => {
    try {
      await Promise.race([
        cleanupRuntimeResources('fatal-exit').catch(() => undefined),
        new Promise<void>((resolve) => {
          setTimeout(resolve, 1000);
        }),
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
    // EPIPE occurs when the Claude CLI subprocess dies and the SDK tries to write
    // to its closed stdin pipe. This is safe to continue after — the session's
    // normal error handling will detect the dead subprocess and clean up.
    if (getErrorCode(error) === 'EPIPE' && getErrorSyscall(error) === 'write') {
      // eslint-disable-next-line no-console
      console.warn('Ignored EPIPE from dead subprocess pipe:', error.message);
      return;
    }

    // For all other uncaught exceptions, log and crash (default Node.js behavior).
    // Once an uncaughtException handler is registered, Node.js no longer terminates
    // automatically — we must call process.exit for truly fatal errors.
    // eslint-disable-next-line no-console
    console.error('Fatal uncaught exception in main process:', error);
    recordMainProcessError(
      getObservabilityService(),
      'main_uncaught_exception',
      error,
    );
    void (async (): Promise<void> => {
      try {
        await Promise.race([
          Promise.allSettled([
            cleanupRuntimeResources('fatal-exit'),
            // The error above is already queued for PostHog; start its flush
            // now rather than after the earlier cleanup stages, so it can
            // finish inside the exit deadline. Idempotent with the stage's.
            flushDesktopInstrumentation(),
          ]),
          new Promise<void>((resolve) => {
            setTimeout(resolve, 1000);
          }),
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

/**
 * Resizes the floating panel from its own drag handles (early access). The
 * size is untrusted renderer input, so anything but finite numbers is
 * ignored; the rest is clamped to the allowed range, and the bounds cap it
 * to the main window.
 */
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

/** Whether App Advisor's page shows in the main window (panel or page). */
function appAdvisorInMainWindow(): boolean {
  const placement = appAdvisorHost?.placement;
  return placement === 'floating' || placement === 'docked';
}

/** Counts dock requests, so a capture that resolves late never wins. */
let appAdvisorDockRequestSeq = 0;

function isFiniteDockNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * The main window's page reports where the docked Orchestrator page goes (its
 * content area, in the page's CSS px) and whether it may show. `request` is
 * untrusted renderer input, accepted only from the main window's page.
 * Before hiding the page for an overlay, the page asks for a still frame of
 * it to show in its place.
 */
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
    // The page reports CSS px; the view is placed in window DIPs, which
    // differ under the interface scale's zoom.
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
    } catch {
      // No frame: the page shows its background meanwhile.
    }
    // A newer request (a closed page's teardown, a reopened page) arrived
    // during the capture: its state stands.
    if (seq !== appAdvisorDockRequestSeq) {
      return { state: getAppAdvisorWindowState() };
    }
  }
  const wasOnScreen = isAppAdvisorOnScreen();
  host.setDock(dipRect, visible);
  appAdvisorDockAwaitingReport = false;
  refreshAppAdvisorBrowserPlacement();
  // Leaving or covering the docked page changes whether it is on screen.
  if (isAppAdvisorOnScreen() !== wasOnScreen) broadcastAppAdvisorWindowState();
  return { state: getAppAdvisorWindowState(), ...(frame ? { frame } : {}) };
}

/**
 * The main page crashed or a main-frame reload committed. Main waits for the
 * new renderer before it delivers app links or notifications to it, and App
 * Advisor raises its own chat notifications until the page is back. Not on
 * `did-start-loading`: sub-frame loads (agent visuals, HTML previews) fire it
 * too, and treating them as a reload sent every later chat link to the system
 * browser.
 */
function markMainWindowPageDown(): void {
  mainWindowRendererReady = false;
  mainWindowPageDown = true;
  // Docked browser panels sit over the main page, which no longer draws the
  // Orchestrator page under them; they show again once the next page reports
  // where the docked page goes.
  appAdvisorDockAwaitingReport = true;
  refreshAppAdvisorBrowserPlacement();
  broadcastAppAdvisorWindowState();
}

/**
 * Where App Advisor's browser panels go: docked, the page is a view in the
 * main window, so its panels join it there, offset to its place and hidden
 * while it is (or while a reloaded main page has not reported the dock yet).
 * Everywhere else they stay in App Advisor's own window, whose page fills it
 * (the floating panel shows no browser panels).
 */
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

/** Moves App Advisor's browser panels after its page moved or resized. */
function refreshAppAdvisorBrowserPlacement(): void {
  const host = appAdvisorWindow;
  if (!host || host.isDestroyed()) return;
  getBrowserService()?.refreshViewPlacement(host);
}

function broadcastAppAdvisorWindowState(): void {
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

function sendAppAdvisorWindowCommand(command: AppAdvisorWindowCommand): void {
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

  // Selection intents are mutually exclusive — a newer one supersedes any
  // pending selection of every kind, not just its own type.
  if (APP_ADVISOR_SELECTION_COMMAND_TYPES.has(command.type)) {
    pendingAppAdvisorWindowCommands = pendingAppAdvisorWindowCommands.filter(
      (entry) => !APP_ADVISOR_SELECTION_COMMAND_TYPES.has(entry.type),
    );
  }
  pendingAppAdvisorWindowCommands.push(command);
}

// The custom Bot first prompts this process handed to a Bot window, so a
// double or retried open sends each once (CAN-10624).
const botFirstPromptClaims = createBotFirstPromptClaims();

// The latest open request's selection wins in this computer's Bot window,
// also when an older request resolves its Bot last (CAN-8917).
const beginAppAdvisorWindowSelection = createLatestWindowSelection(
  sendAppAdvisorWindowCommand,
);

/**
 * Sends the renderer what an open request selects. Resolves to whether it
 * selects an archived chat, which only the full window shows.
 */
async function sendAppAdvisorWindowRequestCommands(
  request?: AppAdvisorWindowOpenRequest,
  sendCommand: (
    command: AppAdvisorWindowCommand,
  ) => void = sendAppAdvisorWindowCommand,
): Promise<{
  readonly archivedChat: boolean;
  readonly customBot: boolean;
}> {
  let archivedChat = false;
  // Whether a command moves the renderer off the Bot it shows, to the
  // default Bot (CAN-9934).
  let leavesShownBot = false;
  const send = (command: AppAdvisorWindowCommand): void => {
    if (!appAdvisorWindowCommandKeepsShownBot(command)) leavesShownBot = true;
    sendCommand(command);
  };
  // BOTS-09: one renderer hosts every Bot. A named Bot is admitted first
  // (fail closed) and shown before anything else the request selects.
  const botTarget = await admitBotWindowTarget(request, {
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
      // A command ID no chat command has: no receipt answers for it, so the
      // check reads the chat's queue and transcript.
      return agentSendHeld(
        {
          projectId: projectIdForBotId(customBotId),
          worktreeId: BOT_PRIMARY_SCOPE_ID,
          chatId,
        },
        { commandId: `bot-first-prompt-${userMessageId}`, userMessageId },
      );
    },
  });
  // A chat or Task the request names lives in the workspace of the Bot it
  // names, the default Bot's when it names none (CAN-8614).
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
      {
        resolveWorkEntryForChat,
        readLiveChatIds: async (projectId, scopeId) =>
          (await readChatTabsFile(projectId, scopeId)).tabs
            .filter((tab) => tab.kind !== 'file')
            .map((tab) => tab.id),
        readArchivedChatIds: async (projectId, scopeId) =>
          (await readChatArchivesFile(projectId, scopeId)).archived.map(
            (entry) => entry.tab.id,
          ),
        orchestratorPrimaryScope: isBotsExperimentEnabled,
      },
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
  // A custom Bot's new Task rides on its `select_bot` too, so the renderer
  // makes it in that Bot's workspace rather than showing the Orchestrator
  // first, as a bare `new_entry` does (CAN-8682).
  const newEntryPlacement = botWindowNewEntryPlacement(request, botTarget);
  if (newEntryPlacement === 'select') {
    selections.push({ type: 'new_entry' });
  }
  // A custom Bot's own Archived and deleted overview rides on its
  // `select_bot` too; admission refused it beside anything else (CAN-9797).
  if (customBotSelection && request?.archivedOverview !== undefined) {
    selections.push({ type: 'open_archived_overview' });
  }
  // Settings name their Bot on `open_settings` instead: selecting it would
  // move the window off the chat it shows (CAN-7405).
  const opensSettings = request?.openSettings === true;
  // A custom Bot's chat or Task rides on its `select_bot`, which shows the
  // Bot on it instead of its Primary: a newer held selection replaces every
  // held one, so separate commands could lose the Bot (CAN-8614).
  // Admission refuses a custom Bot's chat or Task beside `openSettings`.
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
      ...(botSelection === undefined ? {} : { select: botSelection }),
    });
  if (botSelection === undefined) {
    for (const command of selections) send(command);
  }
  // After the Bot shows on its Primary. Claimed at this send, never earlier.
  const firstPrompt = takeBotFirstPrompt(botTarget, botFirstPromptClaims);
  if (firstPrompt !== null) send(firstPrompt);
  if (request?.archivedContainer) {
    const { containerId, tab, chatId, planId } = request.archivedContainer;
    validateId(containerId, 'containerId');
    if (chatId) validateId(chatId, 'chatId');
    if (planId) validateId(planId, 'planId');
    // Throws on an unknown/uncommitted container, mirroring the chatId path.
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
    // The Bot renderer's store owns the Orchestrator's chats, so it runs the
    // archive and moves its open chat off it (CAN-9018). A custom `botId`
    // beside it was refused above.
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
      // CAN-10290: one allowed control, for a custom Bot's settings only.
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
    // A targeted Work Entry, a new tab beside the Orchestrator's Primary
    // while Bots are on (CAN-9023), or a Work Entry created for the prompt.
    const { resolveQuickPromptTarget } =
      await import('./app-advisor/quick-prompt-target');
    const { entryId, removeEntryOnFailure, replaceActiveEmpty } =
      await resolveQuickPromptTarget(request, chatId);
    send({
      type: 'send_quick_prompt',
      // Resolved file-reference offsets belong to the untrimmed prompt.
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
      ...(request.quickPromptModel ? { model: request.quickPromptModel } : {}),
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
    });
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
  } catch {
    // Malformed URL — fall through to block
  }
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
  // The main window shows a Bot as opening until its page is up (CAN-8917).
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
    // A page that hosts Browser views in `overlayLayerWindow` may open its
    // own recognized same-origin layers there, as the main renderer does.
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
    } catch {
      // Malformed URL — do not open
    }
    return { action: 'deny' };
  });

  win.webContents.on('will-navigate', (event, url): void => {
    const devServerUrl = process.env['ELECTRON_RENDERER_URL'];
    if (is.dev && devServerUrl) {
      try {
        if (new URL(url).origin === new URL(devServerUrl).origin) {
          return;
        }
      } catch {
        // Malformed URL — fall through to block
      }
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
    } catch {
      // Malformed URL — do not open
    }
  });

  win.webContents.on('will-frame-navigate', (details): void => {
    if (details.isMainFrame || isAllowedRendererFrameNavigation(details.url)) {
      return;
    }
    details.preventDefault();
  });
}

/**
 * Destroys the App Advisor window and waits for its `closed` cleanup, so a
 * replacement starts from no window.
 */
function destroyAppAdvisorWindow(win: BrowserWindow): Promise<void> {
  return new Promise((resolve) => {
    win.once('closed', () => resolve());
    win.destroy();
  });
}

/**
 * Early access: resolves once App Advisor's page has painted `layout` at
 * `size` (DIP), or after {@link APP_ADVISOR_PAINT_WAIT_MS}.
 */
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
  const existing =
    appAdvisorWindow && !appAdvisorWindow.isDestroyed()
      ? appAdvisorWindow
      : null;
  // The early access switch changed since the window was made: a hidden,
  // idle window is remade in the current mode, either way.
  const remake =
    existing !== null &&
    shouldRemakeAppAdvisorWindow({
      hostsView: appAdvisorHost !== null,
      earlyAccess: true,
      visible: isAppAdvisorVisible(),
      turnsActive: agentSessionRuntime().hasActiveChatTurnsForProject(
        APP_ADVISOR_PROJECT_ID,
      ),
      unsentDraft: getLatestAppAdvisorWindowUiState().hasUnsentDraft === true,
    });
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
        // Interface scale as a uniform zoom, in effect before the first paint.
        ...uiZoomWebPreferences(preferences.uiScale),
      },
    };

    if (validatedBounds) {
      windowOptions.x = validatedBounds.x;
      windowOptions.y = validatedBounds.y;
    }

    const win = new BrowserWindow(windowOptions);
    // The renderer is a view that `appAdvisorHost` moves
    // between this window and a floating panel in the main window, so the
    // page (and its chats) survives every move. This window's own page stays
    // blank and hosts App Advisor's browser panels.
    // Its page renders the layout it opens in from its first frame: floating
    // unless asked for the full window, or without a main window to float
    // in.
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
    // The only read of the view's page (see `appAdvisorViewContents`).
    const contents = view?.webContents ?? win.webContents;
    const rendererSurface: RendererSurfaceWindow = view
      ? {
          isDestroyed: (): boolean => contents.isDestroyed(),
          webContents: contents,
        }
      : win;
    // Transparent behind the page: the floating panel rounds its own corners
    // in CSS, so they match the shadow the main window draws behind it (a
    // native corner clip uses a different curve). The full layout's page
    // paints its own background.
    view?.setBackgroundColor('#00000000');
    if (view) {
      // The page lives in the view, which no `browser-window-created` hook
      // reaches: give it the windows' input guards and text-field menu, the
      // menu over whichever window holds the page when it opens.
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
      // Hidden until opened, where it opens: at the floating panel's place
      // in the main window, else in the hidden full window like the page it
      // replaces.
      if (initialLayout === 'full' || !host.park()) host.showFull();
      registerUiZoomContents(contents, (zoom): void => {
        appAdvisorPanelZoom = zoom;
        host.refit();
      });
      // The panel's focus follows its page, not the main window's.
      contents.on('focus', broadcastAppAdvisorWindowState);
      contents.on('blur', broadcastAppAdvisorWindowState);
    }
    registerIpcSurface(contents, 'app-advisor');
    // Later interface-scale changes rescale the minimum from its 100% value.
    registerUiZoomMinimumSize(win, APP_ADVISOR_MIN_SIZE);
    // The header row zooms as a whole, so the lights follow its centre line.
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
        // CAN-9868: the next Bot page starts with no selection.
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

    // The full Orchestrator page sits under its own Browser views, so its
    // toasts lift into a notifications layer above them, as the main
    // window's do. The layer lives in this window: the page has Browser
    // views only here.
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
          // The renderer-scheme fail-safe is reloading this window.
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
      // The page loads in the panel's view under early access, else in the
      // window itself, as before.
      await (view ? contents : win).loadURL(
        appAdvisorDevServerUrl(process.env['ELECTRON_RENDERER_URL']),
      );
    } else {
      // Today's file:// page, or the renderer scheme behind Settings →
      // Labs → "Open windows faster". Either way the load waits for
      // any storage copy between the two origins to finish.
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

/**
 * Early access: puts the App Advisor renderer where an open request leaves it
 * (see `resolveAppAdvisorWindowLayout` and `placeAppAdvisorView`). Returns
 * the layout, `superseded` when a newer open or a close replaced this open,
 * so the caller shows nothing, or null when the window was made without
 * early access (the window is the renderer, always full).
 */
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
    // The live switch: turned off since this window was made, and it was
    // not remade (it was showing or running a turn), App Advisor goes back
    // to its full window.
    earlyAccess: true,
  });
  return placeAppAdvisorView(host, layout, {
    hideFullWindow: async (): Promise<void> => {
      if (!win.isVisible()) return;
      await cancelDebouncedAppAdvisorWindowStateAndFlush(win);
      // A newer open may have shown the full window meanwhile.
      if (stillWanted()) win.hide();
    },
    stillWanted,
  });
}

/**
 * Counts App Advisor opens and closes. A presentation waiting for the person
 * to come back is dropped when a newer open or a close has happened since,
 * so a stale request never shows an emptied or closed window.
 */
let appAdvisorPresentationGeneration = 0;
/** The generation of the latest App Advisor show that had to wait. */
let appAdvisorWaitingGeneration: number | null = null;

/** Whether the latest App Advisor open is still waiting for the person. */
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

/**
 * Every close of App Advisor (its close button, a close request, the window
 * going away) wins over an open still waiting for the person to come back,
 * in the separate window or in the main window's panel.
 */
function dropWaitingAppAdvisorPresentation(win: BrowserWindow): void {
  appAdvisorPresentationGeneration += 1;
  appAdvisorWaitingGeneration = null;
  cancelDeferredPresentation(win);
}

/**
 * Shows the main window for the floating panel inside it, without taking OS
 * focus from another app for a background request (CAN-1993).
 */
function presentAppAdvisorPanel(
  request: AppAdvisorWindowOpenRequest | undefined,
  stillWanted: () => boolean,
): 'presented' | 'waiting' | 'dropped' {
  const main = mainWindow;
  if (!main || main.isDestroyed() || !shouldShowUiAutomationWindow()) {
    return 'dropped';
  }
  // A request that arrives while the person is in another app did not come
  // from their own input here, whether or not it says `background`. It
  // waits for them to come back: restoring or showing the window now, even
  // inactive, would put it in front of the app they are using.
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

async function openAppAdvisorWindow(
  request?: AppAdvisorWindowOpenRequest,
): Promise<AppAdvisorWindowState> {
  // Taken before any await: from here on, a presentation an older open
  // left waiting is stale, whichever window it targets.
  appAdvisorPresentationGeneration += 1;
  const presentation = appAdvisorPresentationGeneration;
  const stillWanted = (): boolean =>
    presentation === appAdvisorPresentationGeneration;
  // Once a newer open or a close replaced this one, it sends no selection,
  // the same check that skips its placement below (CAN-9542).
  const selection = beginAppAdvisorWindowSelection(request, stillWanted);
  const win = await createAppAdvisorWindowIfMissing(
    appAdvisorRequestedLayout(request),
  );
  const { archivedChat, customBot } = await sendAppAdvisorWindowRequestCommands(
    request,
    selection.send,
  );
  // A newer open of any kind, or a close, decided what shows, and this
  // one sent no selection once it was replaced (CAN-9542). A newer ensure only drops this
  // one's selection; this open still places the window (CAN-8917).
  if (!stillWanted()) return getAppAdvisorWindowState();
  appAdvisorMinimized = false;
  // A custom Bot opens only on the docked page, never in the floating panel
  // or the separate window (CAN-8614, CAN-9934).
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
  if (layout === 'superseded') {
    // A close (or another open) replaced this one before it showed the
    // view; that move decided what shows.
  } else if (layout === 'floating' || layout === 'docked') {
    if (presentAppAdvisorPanel(request, stillWanted) === 'waiting') {
      appAdvisorWaitingGeneration = presentation;
      // The waiting show reveals the main window without this open's own
      // callback; its panel's state goes out when that happens.
      mainWindow?.once('show', broadcastAppAdvisorWindowState);
    }
  } else if (shouldShowUiAutomationWindow()) {
    // Keep UI-automation windows hidden/unfocused (still scriptable) so both
    // E2E and unpackaged release-like suites stay headless by default.
    // CAN-1993: an agent or automation that asks for the window while the
    // user is in another application, whether or not it says `background`,
    // waits for them to come back. `show()` is `activateIgnoringOtherApps:YES`
    // on macOS, and `restore()` or `showInactive()` would still put the
    // window in front of their app.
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
  // An ensure drops an older request's stale selection but never cancels a
  // pending open's placement: it does not show the window (CAN-8917).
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
    // An open still making the window is replaced too (CAN-9542).
    appAdvisorPresentationGeneration += 1;
    return { open: false, focused: false, layout: 'full' };
  }
  // CAN-9059: Back's close checks placement here, synchronously with the
  // hide below, so it never hides a panel or window that replaced the dock.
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
  // An open still waiting for the person counts as open: toggling again
  // closes it, through the same path as any close, instead of queueing
  // another. The waiting entry leaves once it runs.
  // A minimized one is not waiting on the toggle: this toggle comes from the
  // person, so it opens (restores) it.
  if (isAppAdvisorOpenWaiting() && appAdvisorWindow?.isMinimized() !== true) {
    return closeAppAdvisorWindow();
  }
  return openAppAdvisorWindow({ ...request, focus: true });
}

/**
 * Re-asserts the persisted interface scale as the window's zoom after a
 * (re)load. `webPreferences.zoomFactor` already zooms the first navigation,
 * but Chromium also remembers a per-origin zoom level from earlier sessions
 * and prefers it at navigation time, so an externally edited or restored
 * `preferences.json` would otherwise not take effect until the next save.
 */
function reassertUiZoomAfterLoad(win: BrowserWindow): void {
  void readPreferencesFile()
    .then((prefs) => {
      applyUiZoomToWindow(win, uiScaleToZoomFactor(prefs.uiScale));
    })
    .catch(() => undefined);
}

/** {@link reassertUiZoomAfterLoad} for a page hosted in a view. */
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
    // A hidden native Wayland surface may never receive the frame that emits
    // ready-to-show. Map Linux windows on creation so cold activation can paint.
    show: hostOperatingSystem() === 'linux' && shouldShowUiAutomationWindow(),
    // The window is opaque with no native material. Its native background is
    // what shows before first paint and in the strip a live resize grows into
    // before the next frame, so it starts on the selected theme rather than
    // Chromium's white canvas; `trackAppWindowBackground` keeps it there.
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
      // Interface scale as a uniform zoom, in effect before the first paint.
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
  // A crashed, reloaded or destroyed renderer holds no edits and cannot answer
  // a pending unsaved-changes prompt, so the guard lets close and quit through.
  const releaseUnsavedCloseGuard = (): void => {
    unsavedCloseGuard.handleRendererGone();
  };
  mainWindow.webContents.on('render-process-gone', releaseUnsavedCloseGuard);
  // A full navigation (a reload) replaces the renderer and its edits, so a
  // pending prompt resolves as proceed. `did-navigate-in-page` keeps the
  // renderer, and with it the edits and the guard, so it is not listened to.
  mainWindow.webContents.on('did-navigate', releaseUnsavedCloseGuard);
  mainWindow.webContents.once('destroyed', releaseUnsavedCloseGuard);
  // Later interface-scale changes rescale the minimum from its 100% value.
  registerUiZoomMinimumSize(mainWindow, MAIN_WINDOW_MIN_SIZE);
  // Outside the zoom band where the titlebar row can hold the lights' fixed
  // centre, the row gives way and the lights move onto it instead.
  registerUiZoomWindowButtons(mainWindow, macWindowButtonPosition);

  if (preferences.windowMaximized) {
    mainWindow.maximize();
  }
  if (preferences.windowFullScreen) {
    mainWindow.setFullScreen(true);
  }

  // Window state tracking
  attachMainWindowStateTracking(mainWindow, {
    getCurrentWindow: () => mainWindow,
    debouncedSaveWindowState,
    saveWindowState,
  });
  // Abandonment anchor for the activation journey (CAN-1967). Focus is the
  // cheapest reliable "user is here" signal; the mutator is monotonic so a
  // burst of focus events costs one write at most.
  mainWindow.on('focus', () => {
    // Skip entirely while the journey is dark (a local-only build). The
    // write is throttled to once a minute but it is now fsynced, and paying
    // that on every install for a feature that cannot fire is not worth an
    // anchor nobody reads.
    if (!isActivationJourneyEnabled()) return;
    // A changed anchor can make an abandonment campaign schedulable for the
    // first time, so the journey has to re-derive -- the first focus of a
    // fresh install lands after the journey's initial evaluation.
    void recordActivity(new Date().toISOString()).then((result) => {
      if (result.changed) requestActivationRecompute();
    });
  });

  // The docked page and floating panel are on screen only while the main
  // window is (CAN-9868).
  mainWindow.on('minimize', broadcastAppAdvisorWindowState);
  mainWindow.on('restore', broadcastAppAdvisorWindowState);
  mainWindow.on('hide', broadcastAppAdvisorWindowState);
  mainWindow.on('show', broadcastAppAdvisorWindowState);

  // Once: Electron also emits `ready-to-show` on this window for the first
  // paint of every page in a view attached to it (Browser tabs, the floating
  // Orchestrator, overlay layers). Showing again then is
  // `activateIgnoringOtherApps:YES` on macOS, which pulled the app in front
  // of the one the person was using whenever an agent loaded a page.
  mainWindow.once('ready-to-show', () => {
    // Linux is already mapped; do not undo a user's hide during startup.
    // Under UI automation, keep the window hidden so the suite runs truly
    // headless. Hidden Linux automation uses an offscreen compositor so
    // animation frames continue without a mapped X11 window.
    //
    // CANOPY_E2E_SHOW_WINDOW=1 opts a single run back into a visible window so a
    // seeded scenario can be looked at and clicked by hand. Only reachable from
    // an E2E or unpackaged release-like launch, and off unless explicitly set.
    if (hostOperatingSystem() === 'linux' || !shouldShowUiAutomationWindow()) {
      return;
    }
    mainWindow?.show();
  });

  // Close-to-tray must intercept `close`, not `closed`. Electron fires the
  // window's `closed` before the app's `window-all-closed`, so the quit below
  // used to run first and made the tray branch in `window-all-closed`
  // unreachable -- the app quit on Windows regardless of the preference, after
  // showing a balloon promising it had not. Hiding instead of destroying also
  // keeps `mainWindow` non-null, which is what `focusMainWindow()`, the
  // `second-instance` handler, and the tray's open action all assume.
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
    // Hiding to the tray keeps the renderer and its edits, so only a real
    // close asks about unsaved changes.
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
        !closingWindow.webContents.isDestroyed() &&
        !panelLayoutFlushedClosingWindows.has(closingWindow)
      ) {
        event.preventDefault();
        // A second close while the flush or its prompt is pending waits for
        // the same answer instead of slipping past it.
        if (panelLayoutSettlingClosingWindows.has(closingWindow)) return;
        panelLayoutSettlingClosingWindows.add(closingWindow);
        void settlePanelLayoutsBeforeLeaving([closingWindow], 'close')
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
    // This listener runs before the floating host's own closed listener.
    if (appAdvisorHost?.layout === 'floating') appAdvisorHost.dispose();
    // No renderer is left to place a link (CAN-2632).
    setLinkBrowserTargetAvailable(false);
    // App Advisor now raises its own chat notifications.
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

  // Harden every panel aux window the allow-path above creates: deny-all
  // nested window.open, pin navigation to about:blank, validate bounds.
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
  // Branch enrollment's fallback when no projects:load follows first paint.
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
    // Allow dev server reloads in development
    const devServerUrl = process.env['ELECTRON_RENDERER_URL'];
    if (is.dev && devServerUrl) {
      try {
        if (new URL(url).origin === new URL(devServerUrl).origin) {
          return;
        }
      } catch {
        // Malformed URL — fall through to block
      }
    }
    // Block all other navigations — open safe external URLs in the system browser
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
    } catch {
      // Malformed URL — do not open
    }
  });

  mainWindow.webContents.on('will-frame-navigate', (details): void => {
    // Opaque and srcdoc frames (agent visuals, HTML previews) may only load
    // their srcdoc; see subframe-navigation-guard.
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
    // A crashed renderer leaves any split lock held in the plan-review phase
    // with an empty renderer mirror and no UI to clear it. Release every idle
    // split lock (locks with a main-side execute in flight are kept — that run
    // survives the crash and its approve settle releases them).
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
      // The renderer-scheme fail-safe is reloading this window on file://.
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
      // A gone renderer leaves the window blank; reloading mirrors the manual
      // Cmd+R recovery while preserving the main process and worktree sessions.
      mainWindow.webContents.reload();
    }, 250);
  });

  mainWindow.webContents.on('did-navigate', (): void => {
    // `did-navigate` only fires once a main-frame, cross-document navigation
    // has actually COMMITTED (manual Cmd+R, recovery reload, or dev-server
    // HMR full reload) — same-document (in-page) navigations, subframe
    // navigations, and navigations that get prevented/cancelled never emit
    // it, so unlike `did-start-navigation` there is no `isMainFrame`/
    // `isSameDocument` payload to check here; the event itself already
    // encodes that guard. This is the more precise seam: it is immune to a
    // navigation that starts but is prevented (e.g. by a will-navigate
    // handler) from ever releasing a lock a still-live renderer still holds.
    // The renderer's mirrored split-lock set is reset by a committed reload,
    // so release every idle split lock here to keep lock state truthful.
    // Locks with a main-side execute in flight are kept (that run survives
    // the reload; approve's settle releases them).
    releaseIdleSplitLocksForRendererLifecycle();
    // The reloaded renderer republishes its link target once it starts. Not
    // on `did-start-loading`, which sub-frame loads also fire (CAN-2632).
    setLinkBrowserTargetAvailable(false);
    // Also clears renderer readiness until the new page reports startup.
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
    // Today's file:// page, or the renderer scheme behind Settings →
    // Labs → "Open windows faster". Either way the load waits for any
    // storage copy between the two origins to finish, so a window the tray
    // or the global shortcut opens during startup loads on the final origin.
    void rendererOrigin.loadWindow({ surface: 'main', window: mainWindow });
  }
}

/** The renderer output directory both windows load from. */
const RENDERER_DIR = join(__dirname, '../renderer');

/**
 * Per-installation record of the renderer origin, kept beside the storage it
 * describes: Chromium's origin-keyed storage lives in Electron's
 * `sessionData` (the `userData` directory at ready; E2E's later `userData`
 * redirect does not move it). App metadata, never a worktree checkout.
 */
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

/**
 * The renderer's origin for this launch: today's `file://`, or the
 * privileged code-cache scheme when Settings → Labs → "Open windows
 * faster" is on. See `renderer-origin/renderer-origin-controller.ts`.
 */
const rendererOrigin = createRendererOriginController({
  rendererDir: RENDERER_DIR,
  store: rendererOriginRecordStore,
  createBridge: () => createElectronOriginStorageBridge(RENDERER_DIR),
  registerSchemeHandler: registerElectronRendererSchemeHandler,
  // Each window's existing file:// load, unchanged.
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

// --- Share deep links (CAN-2361) -----------------------------------------
// Wired before `whenReady`: macOS can emit `open-url` before ready resolves,
// and the Windows/Linux cold-start URL arrives in this process's argv. The
// scheme is the brand's internalName (same token as the mobile OAuth
// callback scheme); parsing/validation live in
// `@canopy/protocol/share-deep-link` and buffering in
// `./deep-link/deep-link-service`.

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

/**
 * Recreate the main window from saved preferences when none exists (macOS
 * keeps the app alive windowless), and bring it to the front on the OS focus
 * shortcut (CAN-1963). The single-flight creation and the focus-after-create
 * rules live in `lifecycle/main-window-recreation.ts` (see its tests for the
 * duplicate-window race); this only binds them to process-level window
 * state. `steal` is deliberate for the shortcut — the user just pressed a
 * chord that means "switch to this app now". The E2E build keeps its window
 * hidden, so it records the trigger without showing anything unless the run
 * opted into a visible window.
 */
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

/**
 * The Orchestrator window's Workflows panel opens a new workflow draft for
 * its Bot in the main window, where the editor lives (CAN-7371). Queue before
 * yielding so newer navigation wins during window transitions.
 */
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
  // A floating view sits above the main renderer.
  if (appAdvisorHost?.placement === 'floating') {
    await closeAppAdvisorWindow({ minimize: true });
  }
}

/**
 * A Bot proposal card's Set up opens the New Bot setup in the main window,
 * where it lives (CAN-10626). The card shows in a Bot's view or, docked, over
 * the main window; the request comes checked from the IPC handler. Queued
 * before yielding, as a workflow draft is, so newer navigation wins.
 */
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
  // A floating view sits above the main renderer.
  if (appAdvisorHost?.placement === 'floating') {
    await closeAppAdvisorWindow({ minimize: true });
  }
}

/**
 * A paired computer's window switching back to this computer. No `steal`: the
 * user is already in this app.
 */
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
  // E2E launches must not mutate the developer machine's OS handler
  // registrations, and dev on macOS must not point LaunchServices at the
  // generic Electron binary (which would steal the scheme from an installed
  // packaged build).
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

// Single-instance lock: Windows/Linux deliver deep links to a *second*
// process's argv, which must forward to the running instance instead of
// booting a parallel app. Skipped for E2E builds — the lock keys on the
// userData dir, which E2E only redirects per-run *after* ready (see the
// `__CANOPY_E2E__` block inside whenReady), so parallel harness instances
// would collide on the default OS profile here.

if (!hasSingleInstanceLock) {
  // Losing the lock means another instance owns this profile: quit without
  // running any further module-scope setup (protocol registration, argv
  // handling, whenReady work) — `quit()` is asynchronous, so everything
  // below stays gated on `hasSingleInstanceLock`.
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
  // Must precede ready. Registers privileges only; the scheme serves
  // nothing until a launch that uses it registers the handler.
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
      sendShareOpen: (webContents, payload) =>
        sendToWebContents(webContents, IPC_CHANNELS.deepLinkShareOpen, payload),
      reportShareHandoffEvent,
    }),
  );

  // Returning from browser checkout (CAN-4028). The link is a refresh hint:
  // the renderer re-reads access from the server and decides everything from
  // that answer. Nothing here grants access or names a model to select.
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

// -------------------------------------------------------------------------

// Before ready: agent visuals run in their own process, not the app's.
if (hasSingleInstanceLock) {
  pinIsolateSandboxedIframes(app.commandLine);
  configureLinuxSecureStorage(app.commandLine, {
    platform: hostOperatingSystem(),
    isTestHarness: __CANOPY_E2E__,
    passwordStoreOverride: __CANOPY_E2E__
      ? process.env.CANOPY_LINUX_PASSWORD_STORE
      : undefined,
  });
  // E2E test isolation: redirect Electron's `userData` root at the per-run
  // `CANOPY_DATA_DIR`. `app.getPath('userData')`-based state — notably
  // `portal-state.json`, which persists the portal `viewMode` — otherwise
  // lives in the shared `~/Library/Application Support/<name>` directory and
  // leaks across test runs (a spec that switches to chats mode poisons
  // `viewMode: 'standalone-chats'` for every later portal spec, hiding the
  // workspace rail). Gated on the E2E build so production/dev keep the default
  // OS userData location; the harness always launches with a fresh
  // `CANOPY_DATA_DIR`, so each test starts from clean state.
  // It must run before ready: the network service starts with the userData
  // seen then, and on macOS its sandbox cannot write a root assigned later
  // (only the system temp directory), so cookies never reached disk.
  if (__CANOPY_E2E__) {
    // `CANOPY_E2E_USER_DATA_DIR` is the fallback for specs that must blank
    // `CANOPY_DATA_DIR` to exercise real brand-candidate data-dir resolution
    // (CAN-2271): without it those launches would share the default OS
    // profile directory with concurrently running E2E instances.
    const e2eUserDataDir =
      process.env.CANOPY_DATA_DIR || process.env.CANOPY_E2E_USER_DATA_DIR;
    if (e2eUserDataDir && existsSync(e2eUserDataDir)) {
      app.setPath('userData', e2eUserDataDir);
    }
  }
  // After the final `userData` (which `crashDumps` derives from) and before
  // any renderer or utility process. Dumps stay local; feedback bundles can
  // include them. The system crash handler stays on (the retired Datadog SDK
  // turned it off) so macOS DiagnosticReports keeps its `.ips` files.
  // Add the version marker only after this launch has read an allow policy.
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
  // These scopes have no canonical worktree row. Their host projection must exist.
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
  // Before any window loads, so its frames know the scheme (CAN-10565).
  registerLiveShareMediaSchemeHandler();
  try {
    await installDesktopAgentSessionRuntime();
  } catch (error) {
    // Without the agent runtimes no session can run; fail visibly instead of
    // leaving startup stalled with no window. The refusal also writes the
    // message to stderr for diagnostics.
    exitForW5HostRefusal(
      `Agent runtimes failed to load: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return;
  }
  startHeapGuard();
  // Before any memory work starts, so no Bot memory commit runs by path.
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
  // Local-only egress guard: read the gateway and GitHub caches now that the
  // secure folder is in place. A no-op in a normal build.
  void primeLocalOnlyEgressHostCaches();
  recordDesktopInstanceEvent({ event: 'app-ready' });
  // Before W5 recovery and every service that builds worktree paths.
  installDesktopWorktreeRowSource();
  // Windows hear about account changes made here, too (CAN-8160).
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
  // Permanent desktop/delete and root presence precede ordinary daemon-backed W5 I/O.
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
  // TRANSITIONAL (CAN-5543): a flip build hands W5 to the daemon on every
  // launch; W5 calls wait for it, the rest of startup does not. A no-op with
  // legacy rows. Remove at W15.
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
    // CAN-5532: validate either explicit arm, including on flip builds.
    // An unset selection loads no module.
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
    // The performance harness's J1 journey reads when main became ready.
    const { markE2eStartup } = await import('./lib/e2e-startup-marks');
    markE2eStartup('mainReady');
  }
  app.setName(getRuntimeAppName());
  electronApp.setAppUserModelId(getRuntimeAppUserModelId());
  await discardStaleSessionImportArtifacts().catch(() => undefined);
  if (__CANOPY_E2E__) {
    await installE2eChatEventIngestor();
    // The performance harness reads and resets the work counters here.
    installWorkCountersQuery();
  }
  // Read the renderer origin record now, off the critical path, so the
  // origin decision before the first window costs nothing extra.
  if (!(is.dev && process.env['ELECTRON_RENDERER_URL'])) {
    rendererOrigin.startRecordProbe();
  }
  // Custom menu without a plain CmdOrCtrl+R reload accelerator so Ctrl+R
  // reaches the integrated terminal (CAN-338).
  installApplicationMenu();

  if (movePackagedMacAppToApplicationsIfNeeded()) {
    return;
  }

  // Classify a profile as fresh or existing before any startup service can
  // create preferences.json as a side effect (notably Ollama detection).
  // Capture before any migration writes the fully normalized preference
  // object; apply preference-writing migrations only after model registries
  // are ready to validate legacy selections accurately.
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
  // Before any gated flow starts: an unreadable stored account fails closed.
  await initializeStartupUsageDataPolicy();
  observeNativeCrashPolicy();
  startDesktopInstrumentation();
  // Waits for the policy to settle on the selected context, then sends at
  // most one anonymous ping per UTC day while Usage analytics is off.
  usageAnalyticsOptOutPing ??= startProductionUsageAnalyticsOptOutPing(
    () => appIsQuitting,
  );
  childToolsSettlement ??= agentSessionRuntime().startChildToolsSettlement();
  setCodexGatewayProxyDiagnosticSink((record) => {
    getObservabilityService().recordSessionDiagnostic(record);
  });
  // Lets a push tap open the chat on this computer (CAN-7218). Never loads
  // the relay key; null until remote control has started.
  setTelemetryRelayDeviceIdSource(
    (): string | null =>
      getRemoteControlRuntime()?.service.loadedDeviceId() ?? null,
  );
  // A turn that armed a watcher or wakeup for its own chat, still waiting to
  // fire or deliver, is not the end of its work, so its completion sends no
  // push. One that already fired into the same turn leaves nothing to wait on.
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
  // Counts chat-turn starts as basic usage (CAN-3561). Gated by the member's
  // Active use count choice and the selected organization's usage-data
  // policy, not by activity sharing: it is analytics and sends no content.
  initializeProductActivityReporter();
  // Keep already-shared chats' runs current: re-share (idempotent) as new
  // conversation turns finish, so shared sessions stay live without a manual
  // re-share. Subscribes to observability turn completions — independent of the
  // telemetry-sharing opt-in, since sharing carries its own consent.
  getSharedRunAutoUpdater().start();
  // Learn about comments teammates leave on already-shared runs (CAN-397):
  // core-daemon polls them (CAN-10301 A2); main relays its updates to the
  // windows and asks for an early poll on window focus.
  getSharedRunCommentRelay().start();
  // Resolve the user's login-shell PATH in the background now so the first
  // terminal/agent spawn never blocks on (or falls back around) the
  // multi-second interactive shell init. Lookups launch through the
  // execution host port, like the pipeline and code-graph hosts.
  setLoginShellProbe(createPortLoginShellProbe(getExecutionHostPort()));
  const loginShellPathPrewarm = prewarmLoginShellPath();
  // Log any promised bundle member that is not staged, once the PATH used for
  // the macOS development fallback is known.
  scheduleMissingBundledBinaryReport(loginShellPathPrewarm);
  // Reap Codex app-server orphans left by a previous run of this instance.
  // A leftover app-server holds the shared Codex state DB and wedges every
  // app-server this run spawns (chat sessions and marketplace calls alike).
  // PIDs are verified to still be Codex app-servers before being killed.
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
  // Reap Claude CLIs a crashed run left behind (they run detached). Each PID
  // must still match its recorded start time and executable before a kill.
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
  // The Slack interest profile (CAN-9803): shared only while Slack listening
  // is on; the first sync waits a minute. Loaded off the startup path.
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
  // Repeat-task skill suggestions (CAN-385): recording taps, idle scans and
  // the live kill switch. Nothing scans at startup.
  void initializeSuggestionsGate();
  startSkillSuggestions();
  // Warm the AI Credits routing-mode cache so the first session spawn reflects
  // the persisted always-on/on-quota mode without a blocking disk read.
  prewarmAiCreditsRoutingMode();
  prewarmAiCreditsAvailability();
  // Warm the Claude native-auth cache (Codex stays lazy — see the function's
  // doc comment). Since a confirmed missing native login decides between AI
  // Credits routing (any mode except `off`) and a `no_billing_source` refusal
  // (`off`, CAN-7062), every Claude spawn awaits an auth probe;
  // prewarming keeps a cold probe off the first message.
  prewarmProviderNativeAuthStatus();
  // Codex prewarm is opt-in on POSITIVE evidence only. `!== 'claude-native'`
  // also matched `undefined` — every first-ever launch — so a brand-new
  // install, and every credits-only/Ollama user, spawned a Codex app-server at
  // startup for a probe they may never need.
  void readPreferencesFile()
    .then((preferences) => {
      if (shouldPrewarmCodexNativeAuthAtStartup(preferences)) {
        prewarmProviderNativeAuthStatus('codex');
      }
    })
    .catch(() => undefined);

  // Set the dev Dock icon on macOS. Packaged builds keep the bundle icon:
  // a static setIcon would replace the system-rendered Icon Composer icon
  // (light, dark, and tinted) for the life of the process.
  if (process.platform === 'darwin' && app.dock) {
    if (is.dev) {
      const iconPath = getIconPath();
      try {
        app.dock.setIcon(iconPath);
      } catch (error) {
        // Icon loading is non-critical; the .app bundle icon is used by default
        // eslint-disable-next-line no-console
        console.warn('Failed to set dock icon, falling back to bundle icon.', {
          iconPath,
          error,
        });
      }
    }
  }

  app.on('browser-window-created', (_, window) => {
    // Replaces optimizer.watchWindowShortcuts, whose packaged-build handler
    // preventDefault()ed Ctrl/Cmd+R before xterm could see it (CAN-338).
    attachWindowInputGuards(window);
    // Cut/Copy/Paste/Select All on right-click in text fields (CAN-3378).
    attachEditableContextMenu(window);
    // Copy link / Open in browser / Open in external browser (CAN-2632).
    attachLinkContextMenu(window, linkContextMenuDeps(window.webContents));
  });

  // Core-daemon runs the one feature flag evaluator (CAN-9905): a failed or
  // timed-out LaunchDarkly start leaves every flag on its
  // enabled-but-unavailable fallback, and the daemon retries with backoff and
  // logs the outage. Focus and power resume ask it to retry early (CAN-3511).
  // Main mirrors its state; consumers below react through snapshot
  // broadcasts.
  await loadCanopyCloudAccount().catch((error: unknown): void => {
    // Account storage is optional for startup; Labs uses the cached account
    // until the existing account recovery path publishes a newer snapshot.
    logMainProcessWarn(
      '[labs-experiments] Startup account read failed.',
      error,
    );
  });
  // Seed the durable account/local state before Early access consumers start.
  getLabsExperimentsService();
  installChatLearningFlagSource({
    isEnabled: () =>
      getFeatureFlagService().isEnabled(
        CLIENT_FEATURE_FLAGS.canopyDesktopMemoryLearnFromChats.key,
      ),
    subscribe: (listener) =>
      getFeatureFlagService().onSnapshotChanged(listener),
  });
  await initializeFeatureFlagService();
  installClaudeModAdmissionHost();
  void initializeLabsExperimentsService();
  installPostHogOperationCaptureGate(getFeatureFlagService());
  installUsageDataPolicyFeatureFlagRefresh(
    () => getFeatureFlagService().refreshContext(),
    getLastBuiltFeatureFlagIdentity,
  );
  // Subscribed once the capture flag is known: the auth feed replays a
  // sign-in the startup prewarm already confirmed (CAN-4015).
  disposeProviderAccountConnectTelemetry ??=
    startProviderAccountConnectTelemetry({
      subscribeProviderAuth: subscribeConfirmedProviderAuth,
      subscribeCursorAccount: subscribeConfirmedCursorAccount,
    });
  uninstallFeatureFlagRecoveryTriggers = installFeatureFlagRecoveryTriggers(
    getFeatureFlagService(),
    { app, powerMonitor },
  );
  // Provider usage can read native credentials. Resolve rollout flags first,
  // then keep those optional reads off the first-window critical path.
  void initializeObservabilityService().catch((error: unknown): void => {
    // eslint-disable-next-line no-console
    console.error('Failed to initialize observability service:', error);
    reportStartupStepFailure('service.observability', error);
  });
  scheduleCostIndexStartup();
  // The Personal/organization context must be restored before the first
  // renderer read; it only touches the account store and one small JSON file.
  // Usage-data prohibitions apply by the selected context from here on.
  attachUsageDataPolicyToWorkspaceContext(getWorkspaceContextService());
  await getWorkspaceContextService().initialize();
  // Context resolution may leave the effective booleans unchanged.
  nativeCrashAnnotation.refresh();
  const initialFeatureFlags = getFeatureFlagService().getSnapshot().values;
  loadModelsFromPackageJson(initialFeatureFlags);
  try {
    let initialCatalogHydrated = false;
    // CAN-9909: core-daemon owns the catalog refresh and its cache; main
    // reads the cache once, then applies what the daemon publishes.
    const service = createAiGatewayModelCatalogFollower({
      route: gatewayCatalogDaemonRoute,
      serverOrigin: getCanopyCloudBaseUrl(),
      brandApiNamespace: BRAND.web.apiNamespace,
      onCatalog: async (catalog): Promise<void> => {
        updateAiGatewayModelCatalog(catalog);
        refreshModelHarnessAssignments();
        if (initialCatalogHydrated) {
          await refreshAgentModelsFromStore();
          broadcastModelRegistryUpdated();
        }
      },
      onStatus: (status): void => {
        // Before hydration completes the first registry read carries the
        // status; afterwards the renderer learns of changes by broadcast.
        if (setAiGatewayCatalogStatus(status) && initialCatalogHydrated) {
          broadcastModelRegistryUpdated();
        }
      },
    });
    aiGatewayModelCatalogService = service;
    setAiGatewayCatalogStatus(service.getStatus());
    setAiGatewayCatalogRetryHandler(() => service.retry());
    // Await one small asynchronous disk read before persisted model
    // preferences are validated. Following the daemon begins only after it.
    await service.hydrate();
    initialCatalogHydrated = true;
    service.start();
  } catch (error) {
    // Native package-owned models remain available when cloud configuration or
    // cached catalog hydration is unavailable.
    // eslint-disable-next-line no-console
    console.warn('Failed to initialize the AI Gateway model catalog.', error);
    aiGatewayModelCatalogService?.dispose();
    aiGatewayModelCatalogService = null;
    // No service means no fetch is ever attempted (for example, a build with
    // no cloud origin). Report no status rather than a failure.
    setAiGatewayCatalogStatus(undefined);
    setAiGatewayCatalogRetryHandler(undefined);
  }
  if (isOllamaSupportedOnPlatform()) {
    // Ollama performs a single installation-detection pass during
    // initialization. Wait for the already-started prewarm at this boundary
    // so Finder-launched macOS apps see login-shell-only installations.
    await loginShellPathPrewarm;
    await getOllamaService().initialize();
  }
  await initializeModelHarnessRegistry();
  setModelHarnessAssignmentController(modelHarnessAssignmentController);
  // A daemon outage must not keep the main window from opening (CAN-9909).
  await refreshAgentModelsAtStartup(broadcastModelRegistryUpdated);
  const preferences = await readPreferencesFile();
  // Decide this launch's renderer origin now, moving origin-keyed storage
  // first when the experiment changed since the last launch (off and never
  // used: no work). Every app window waits for this decision, including one
  // the tray or the global shortcut opens, so it starts before the startup
  // steps below and cannot be stranded by one of them.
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
  // Under a daemon-owned row the host authority drives the switch and the
  // suggestions gate, not only commits (CAN-8593).
  subscribeHostAuthority(applyHostAuthorityGates);
  applyHostAuthorityGates();
  setCodeGraphPreferences(preferences.codeGraph);
  const admittedChatState = getAdmittedChatStateService();
  if (admittedChatState) {
    // Canonical turn state decides the audit entries of turns no dispatcher started.
    installTurnStateAudit(getObservabilityService(), admittedChatState);
    // Committed turn state and its timer rows must agree (turn-state phase 43c).
    installTurnStateInvariantGuard(
      (diagnostic) =>
        getObservabilityService().recordSessionDiagnostic(diagnostic),
      admittedChatState,
    );
  }
  getFeatureFlagService().onSnapshotChanged((snapshot) => {
    refreshModelsForFeatureFlags(snapshot.values);
    refreshModelHarnessAssignments();
    void refreshAgentModelsFromStore().then(() =>
      broadcastModelRegistryUpdated(),
    );

    setLedgerSyncEnabled(
      snapshot.values[CLIENT_FEATURE_FLAGS.canopyLedgerEnabled.key] === true,
    );
  });
  // Before the IPC handlers, which read the service through its throwing
  // getter as soon as a renderer asks for the status.
  initializeGlobalFocusShortcutService({
    onTrigger: handleGlobalFocusShortcutTrigger,
    onStatusChanged: (status): void => {
      sendToAllWindows(IPC_CHANNELS.globalFocusShortcutStatusChanged, status);
    },
  });
  // Launch at sign-in (CAN-3449) only reads or writes the OS on request, so
  // constructing it here adds no startup work. Unpackaged builds report it
  // unsupported rather than registering the bare Electron binary.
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
    // CAN-7646 enables CAN-7155 Seam A cached reads on flip builds outside Windows.
    workspaceServices: createDesktopW5CachedWorkspaceServices(),
  });
  setDesktopCanopyRuntime(desktopCanopyRuntime);
  // CAN-9905 LG-3a: answer the daemon's Ledger host requests and relay its
  // changes; the streams reattach on their own until quit.
  startLedgerHostResponder();
  // CAN-8885: main's unwired hook pauses go to the daemon where selected.
  registerDesktopDaemonHookPauseRoute();
  // CAN-3820: main's unwired branch renames go to the daemon where selected.
  registerDesktopDaemonBranchRenameRoute();
  // CAN-4413: the local window's own hook saves go to the daemon where selected.
  registerDesktopDaemonHookSettingsRoute();
  // CAN-9238: the transient-retry readers list operations on the daemon where
  // it holds the operation ledger.
  registerDesktopDaemonOperationListRoute();
  // CAN-9827: a window's pull request create and base update go to the
  // daemon where selected; merge stays in process.
  registerDesktopDaemonPullRequestWriteRoute();
  // CAN-8244 phase 01f2: a workflow assistant scope's chat data leaves main
  // only toward its pinned owner, decided on every outbound message.
  setWorkflowScopeSelectedOwnerReader(
    () => getWorkspaceContextService().getState().context,
    // The renderer receives this same revision even in the Personal projection.
    () => getWorkspaceContextService().getState().revision,
    (run) => getWorkspaceContextService().withSelectionLock(run),
  );
  setOutboundMessageGate(isWorkflowScopedMessageBlocked);
  // Phase 01f3b: a question a Pipeline Editor turn asks is its owner's.
  setChatRunningTurnReader((chat) =>
    getProviderTurnUserMessageId(chat.projectId, chat.worktreeId, chat.chatId),
  );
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
  // Once core-daemon owns chats, main builds no queue (CAN-9199 CQ-1).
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
  startPipelineTransientRetries(activeDesktopCanopyRuntime, getMainWindow);
  closeCanopyCloudSessionStatusPush = subscribeCanopyCloudSessionStatus(
    (): void => {
      sendToAllWindows(IPC_CHANNELS.settingsCanopyCloudSessionStatusChanged);
    },
  );
  // In-process terminal record writes earlier runs left queued drain once the
  // daemon's record authority is reachable, and on every reconnect (CAN-7051).
  terminalPersistenceStore.start(terminalScopeExists);
  getElectronDaemonHealth().onStatusChanged((status) => {
    if (status.state === 'ok') void terminalPersistenceStore.drainAll(true);
  });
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
      // Browser views < overlay layers < floating App Advisor.
      onBrowserViewAttached: (window: BrowserWindow): void => {
        overlayLayerHost.raise(window);
        appAdvisorHost?.raise(window);
      },
      resolveBrowserViewPlacement: appAdvisorBrowserViewPlacement,
      unsavedCloseGuard,
      // Deep-link unlock is intentionally outside unlockStartupWork's
      // idempotence guard: every fresh renderer process sends this IPC once,
      // so a link buffered while the app sat windowless is retried when a new
      // window's renderer comes up.
      notifyStartupUnlocked: (): void => {
        startResumeQueue();
        mainWindowRendererReady = true;
        mainWindowPageDown = false;
        // The main window mirrors App Advisor's notifications again.
        broadcastAppAdvisorWindowState();
        // A fresh main window page gets the Bot page's last report, since it
        // reports only on a change (CAN-9868).
        sendToWindowDetailed(
          getMainWindow(),
          IPC_CHANNELS.appAdvisorWindowUiStateChanged,
          getLatestAppAdvisorWindowUiState(),
        );
        flushPendingAutoArchiveNotifications();
        unlockStartupWork();
        notifyBotDeliveriesStartupUnlocked();
        void getAppAdvisorWatcherService().reconcileAtStartup();
        // BOTS-56: a Bot left archiving by a quit or crash is active again.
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
        // Same retry rationale as deep links: a campaign click buffered while
        // the app sat windowless is delivered once a renderer comes up.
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
          // Exactly the two window pages, on this launch's origin.
          packagedRendererUrls: rendererOrigin.trustedRendererPageUrls(),
          devServerUrl: is.dev
            ? process.env['ELECTRON_RENDERER_URL']
            : undefined,
        }),
    },
  );
  // A paired computer mirrors the main window, so its bridge answers the
  // approval prompts that window shows. App Advisor prompts stay local.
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
  // CAN-8133: the Bot proposal card answers only from this computer's own
  // app windows: the same admission as the desktop caller, minus bridges.
  // Every Bot route below shares this one check.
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
  // A Bot's Work panel: its work record and the person's changes.
  registerBotWorkHandlers({
    isTrustedSender: isOwnAppWindowSender,
    isEnabled: () => isBotsExperimentEnabled() && isBotWorkEnabled(),
    // The panel sits beside the Bot page in the main window, which docks
    // the Bot's page when it shows elsewhere.
    showPanel: (request): void => {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      focusMainWindow();
      sendToWebContents(
        mainWindow.webContents,
        IPC_CHANNELS.botWorkPanelOpen,
        request,
      );
    },
  });
  // CAN-10159: a Bot chat's "Waiting for you" rows.
  registerBotApprovalHandlers({
    isTrustedSender: isOwnAppWindowSender,
    isEnabled: () => isBotsExperimentEnabled() && isBotModesEnabled(),
  });
  registerDaemonBotOwnerHandler();
  // CAN-9912 D3-2: the daemon's live-state fence, drain, release and commit.
  void registerDaemonLiveStateOwnerHandler();
  registerBotCreateHandler({
    isTrustedSender: isOwnAppWindowSender,
    isEnabled: isBotsExperimentEnabled,
    runtime: getDesktopCanopyRuntime,
    createTemplateRoutine: createBotTemplateRoutine,
    resolveTemplate: resolveCuratedBotTemplate,
  });
  // CAN-10030: Fix flagged Bot instruction lines before a share.
  registerBotShareFixHandler({
    isTrustedSender: isOwnAppWindowSender,
    isEnabled: isBotsExperimentEnabled,
  });
  // CAN-9910: Share, Publish update, Stop sharing and Add shared Bot are core-daemon's.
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
    // CAN-10204: a mode save leaves its row in the Bot's Primary chat.
    isBotModesEnabled,
    recordBotModeChange: createMainBotModeChangeRecorder(),
    // CAN-10427: the Orchestrator's own mode, in preferences.
    orchestratorBotMode: {
      read: async () =>
        (await import('./bots/bot-mode')).readOrchestratorBotMode(),
      save: async (mode) =>
        (await import('./bots/orchestrator-bot-mode')).saveOrchestratorBotMode(
          mode,
        ),
    },
  });
  // CAN-10466: a custom Bot's triggers for web Remote Control's read-only
  // Bot settings.
  registerBotTriggersBrowserReadHandler({
    isBrowserBridge: (event) =>
      remoteBridgeControllerKind(event.sender) === 'browser',
    isBotsEnabled: isBotsExperimentEnabled,
    isTriggersEnabled: isBotTriggersEnabled,
    readSettings: readBotTriggersThrough(getDesktopCanopyRuntime),
    // CAN-10506: the Gmail poller's status, read only.
    readGmailStatus: readGmailTriggerStatus,
  });
  // CAN-10506: the Gmail poller's status and check now for this computer's
  // own windows.
  registerBotGmailStatusHandlers({
    isTrustedSender: isOwnAppWindowSender,
    isBotsEnabled: isBotsExperimentEnabled,
    read: readGmailTriggerStatus,
    check: checkGmailTriggersNow,
  });
  // CAN-10512: a custom Bot's schedules for web Remote Control's read-only
  // Bot settings.
  registerBotSchedulesBrowserReadHandler({
    isBrowserBridge: (event) =>
      remoteBridgeControllerKind(event.sender) === 'browser',
    isBotsEnabled: isBotsExperimentEnabled,
    listSchedules: listBotScheduleSources,
    timeZone: computerTimeZone,
    now: () => new Date(),
  });
  // A Bot's work record for web Remote Control's read-only Work panel.
  registerBotWorkBrowserReadHandler({
    isBrowserBridge: (event) =>
      remoteBridgeControllerKind(event.sender) === 'browser',
    isEnabled: () => isBotsExperimentEnabled() && isBotWorkEnabled(),
    list: (botId) => listBotWorkInDaemon({ botId, status: 'all' }),
  });
  registerBotAvatarGenerationHandlers({
    isTrustedSender: isOwnAppWindowSender,
    isEnabled: isBotsExperimentEnabled,
  });
  // CAN-10625: describe a typed New Bot job; nothing is written.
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
  // Register how to build the tray unconditionally, so enabling close-to-tray
  // later in Settings can create one without restarting the app.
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
  // Without a tray there is no way back to a windowless app, so fall back to
  // quit-on-close rather than stranding the user in a running-but-invisible
  // process.
  if (!syncActivationTray()) {
    setCloseToTrayPreference(false);
  }
  // Seed the codex app-server pool with the persisted idle timeout. Preference
  // side effects only run on save, so without this the pool (and every
  // connection created this launch) would run on the built-in default until
  // the user next touched preferences. Claude and Codex share one idle
  // timeout, stored under claudeSessionIdleTimeoutMinutes (the value
  // agentProcessIdleTimeoutMinutes reads, agent-idle-timeout.ts).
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
  // Keep workspace reads, migrations and recovered execution behind the handoff,
  // not the first window. Renderers wait for this entire sequence before mounting.
  async function finishWorkspaceStartup(): Promise<void> {
    await w5Handoff;
    if (appIsQuitting) return;
    installOrgDefaultCoworkProvisioning();
    await getForeignActivityCarryoverService().initialize();
    if (appIsQuitting) return;
    // The catalog follows the context service: it refreshes on every switch.
    await getOrgProjectCatalogService().initialize();
    if (appIsQuitting) return;
    startPersonalCatalogSync();
    startCloudProjectBinding();
    startCloudProjectSetupSweep();
    // The shared session snapshot projects catalog placeholder rows, so catalog,
    // context, and flag changes must mark it stale like local mutations do.
    installOrgProjectSnapshotInvalidation();
    // Subscribes and schedules only: the first run is debounced well past first
    // paint, runs in the background, and nothing is scheduled with the flag off.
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
    // Every preference update normalizes the complete merged object, including
    // persisted model ids. Run preference-writing migrations only after the
    // package, gateway, Ollama, harness, and Agent model registries are ready so
    // an upgrade cannot mistake valid saved selections for unknown models and
    // replace them with provider defaults.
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
    // Before the first re-probe, so its baseline is the stored account and a
    // gateway removed while the app was closed is seen at that refresh.
    disposeModelGatewayStaleKeyCleanup ??= startModelGatewayStaleKeyCleanup();
    // Preference normalization validates persisted model ids against the model
    // registries above. The org-enforced sync can perform a partial preference
    // write during its immediate startup pass, so it must not start while those
    // registries are still empty or a valid saved model will be replaced by the
    // hard-coded provider fallback.
    // The background sync only needs the side effect; its boolean return (did the
    // per-org billing state actually refresh?) is for callers that delete data on
    // a lapse verdict.
    startOrgEnforcedSettingsSync(
      async (): Promise<void> => {
        await reprobeAndApplyCanopyCloudEnforcedSettings();
      },
      { app, powerMonitor },
    );
    // Signed out the re-probe never applies, so the device AI gateway reaches
    // the catalog through its own pass, after the model registries above.
    disposeLocalModelGatewayPolicySync ??= startLocalModelGatewayPolicySync();
    if (appIsQuitting) return;
    await runStartupStep('migration.app_managed_chats', async () => {
      await migrateAppManagedChatWorkspaces();
      if (appIsQuitting) return;
      // App-managed path migration must land first so the legacy global chat
      // file is split from its final app-workspaces location.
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
      // After the cowork migration + map cache: splits each cowork workspace's
      // flat chats/home.json into per-entry tab files.
      await migrateCoworkChatsToWorkEntries();
    });
    if (appIsQuitting) return;
    await runStartupStep('migration.default_cowork_name', async () => {
      // After the cowork migrations, so the default workspace exists in the
      // index before its name is reconciled with the sidebar's Chats section.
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
    // Must follow the Remote Control migration: it upgrades a legacy default
    // layout to the current default, whose More pages this one then moves.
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
    // CAN-10121: replicas can be large, so their removal never holds startup.
    void runStartupStep(
      'migration.shared_container_leftovers',
      removeSharedContainerLeftovers,
    );
    if (appIsQuitting) return;
    // BOTS-20 (CAN-7420): after the Orchestrator's chat migrations above, so
    // its Primary scope is written only once its Work Entries are in place.
    // Does nothing while Bots are off; never blocks startup.
    installOrchestratorPrimaryProvisioning();
    if (appIsQuitting) return;
    // CAN-5154: a profile without a generation record gets one in the background.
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
    // Re-check after the reaper: quit may already be past its startup-recovery stage.
    if (appIsQuitting) return;
    await (async (): Promise<void> => {
      await staleCodexCleanup;
      if (appIsQuitting) return;
      await recoverInterruptedWorkAtStartup();
    })().catch((error: unknown): void => {
      // Keep unreadable items intact so opening them or a later startup can retry.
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
      // The sweep reports no event for a workflow it finds ended (CAN-9951).
      void getAutomationsService().reconcileWorkflowRuns();
    }
    if (appIsQuitting) return;
    // Queued chats recovered at startup drain once core accepts turns and the
    // chat dispatch hooks (Auto model routing among them) are installed
    // (CAN-4112); no window is needed.
    if (appIsQuitting) return;
    if (startupChatQueueAdmitted)
      getStartupChatQueue().releaseStartupDrainHold();
    // Git HEAD observation runs in main, independent of the renderer. Every
    // build, E2E included, enrolls at the first projects:load or the
    // first-paint fallback, so perf measures the production trigger (CAN-4899).
    startWorktreeBranchObserver({
      dispatcher: activeDesktopCanopyRuntime,
      getWindow: getMainWindow,
    });
    // Device-to-device remote control: idle until the user allows incoming
    // control or pairs a computer to control. A failure here must not block
    // startup.
    if (appIsQuitting) return;
    try {
      // Live share (CAN-10120) rides Remote Control's relay; compose it
      // first so the relay can carry it.
      const liveShare = initializeLiveShare({ getMainWindow });
      initializeRemoteControl({
        liveShare: liveShare.hosting,
        getMainWindow,
        showMainWindow: showMainWindowFromRemoteWindow,
        iconPath: getIconPath(),
        isAppQuitting: (): boolean => appIsQuitting,
        // A controller's App Advisor window opens on the same data as this
        // computer's: the commands resolve here and run in its window.
        appAdvisorRequestCommands: sendAppAdvisorWindowRequestCommands,
        // The main window's API for paired computers (CAN-7761) holds
        // windowless sessions only while the one-window switch is on.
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
  // The scheduler runs its first sweep immediately. Start it only after the
  // initial renderer exists so completion and failure notifications cannot be
  // discarded during startup.
  autoArchiveScheduler ??= startAutoArchiveScheduler();
  // Count this launch toward the guest-upgrade nudge threshold when the saved
  // credential is a guest credential (CAN-936, WS3). Fire-and-forget so it never
  // delays window creation; main-process placement avoids renderer double-count.
  void incrementGuestSessionCountOnLaunch();
  // Activation notification journey (CAN-1967). Fire-and-forget so scheduling
  // never delays window creation; the scheduler re-derives everything from
  // persisted wall-clock, so a late start costs nothing.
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
  // The proxy on this device starts in the background when it is the
  // connection and set to start with the app; nothing here waits on it.
  // After the first window, where it used to start once its rollout flag
  // arrived.
  void import('./account-proxy/service')
    .then(({ initializeLocalAccountProxy }) => initializeLocalAccountProxy())
    .catch(() => undefined);
  // Cloud inventory sync (CAN-2830) follows Allow incoming and this device's
  // inventory sync switch (CAN-5986). The gate stays closed until Remote
  // Control's first settings read reports both, and re-applies on every
  // state broadcast. Both listeners replay the latest value to a late
  // subscriber and live for the process: after dispose the service ignores
  // them.
  wireDesktopInventorySync(getDesktopInventorySyncService());
  getDesktopInventorySyncService().start();
  // Agent Ledger sync (LD01, LD02): a scheduled check only; it reads nothing
  // until then, and nothing at all before the Ledger database exists.
  setLedgerSyncProhibitionHandler((): void => {
    void reprobeAndApplyCanopyCloudEnforcedSettings().catch(() => undefined);
  });
  setLedgerSyncEnabled(
    getFeatureFlagService().isEnabled(
      CLIENT_FEATURE_FLAGS.canopyLedgerEnabled.key,
    ),
  );
  // Cloud memory sync (CAN-5185): runs only for an account carrying
  // memory-sync-v1, and waits out the launch quiet period before any request.
  attachMemorySync();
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
      if (drainedProcessExitGuard?.handleRepeatedQuit()) return;
      if (!runtimeCleanupComplete) event.preventDefault();
      return;
    }

    // Before cleanup crosses its one-way gates, give unsaved workflow edits a
    // chance. The updater's quit-and-install and fatal exits run cleanup first,
    // so they arrive here already quitting and are never held.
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
    // Before cleanup's one-way gates: a layout change core-daemon has not
    // confirmed keeps the app open until it saves or the user quits anyway
    // (CAN-9905). A repeated quit while asking waits for that answer.
    if (panelLayoutQuitCheckInFlight) return;
    panelLayoutQuitCheckInFlight = true;
    void settlePanelLayoutsBeforeLeaving([mainWindow, appAdvisorWindow], 'quit')
      .catch((): void => undefined)
      .then((): Promise<void> => {
        panelLayoutQuitCheckInFlight = false;
        getObservabilityService().recordAppDiagnostic({
          version: 1,
          timestamp: new Date().toISOString(),
          kind: 'before_quit',
        });
        return cleanupRuntimeResources('app-quit');
      })
      .then((): void => {
        app.quit();
      })
      .catch(() => {
        // Cleanup closes one-way admission gates and tears down process-lifetime
        // services. Continuing to run would leave a permanently wedged window.
        app.exit(0);
      });
  });
}

if (hasSingleInstanceLock)
  app.on('window-all-closed', () => {
    // Windows historically quit here, which meant a closed window ended every
    // scheduled campaign and background task. Close-to-tray keeps the app
    // resident; macOS is unchanged and never quits on this event.
    if (
      shouldQuitOnAllWindowsClosed({
        platform: process.platform,
        closeToTray: isCloseToTrayEnabled(),
      })
    ) {
      app.quit();
      return;
    }
    // No disclosure here: whenever close-to-tray is active the window's `close`
    // handler prevents the close, so this event never fires in that state. Every
    // other non-darwin case quit above.
  });

/**
 * Drives desktop inventory sync from Remote Control (CAN-5986): the gate
 * from the state, the restored or user-confirmed opt-out from the setting,
 * and the delete marker and status back into Remote Control.
 */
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
