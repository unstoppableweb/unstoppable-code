/**
 * Remote-control disposition of every renderer IPC channel.
 *
 * When this computer controls another one, the window showing the other
 * computer runs the normal renderer and preload. The preload routes each IPC
 * call and subscription by the channel's disposition:
 *
 * - `tunnel`: forwarded to the controlled computer's main process; its push
 *   events are forwarded back. Handlers there that raise a file dialog ask
 *   the controlling computer to show a picker instead.
 * - `local`: handled by this computer's main process (window chrome, updates,
 *   notifications, voice, the remote-control feature itself).
 * - `blocked`: unavailable while controlling another computer. Invokes reject
 *   and pushes are not forwarded.
 *
 * Every catalog table is a mapped type over its channel catalog, so adding a
 * channel without classifying it fails type checking. Unknown channels are
 * blocked at runtime.
 *
 * Tunneled channels form the contract between two releases: changing one can
 * require bumping the remote-control protocol version, and
 * `pnpm run check:remote-control-contract` fails until the change is recorded.
 * See docs/remote-control-protocol.md.
 *
 * Design: docs/planning/2026-10-05-device-remote-control/README.md
 */
import { IPC_CHANNELS } from '../types';
import { PIPELINE_CHANNELS } from '../constants/ipc-channels';
import { MCP_SERVER_CHANNELS } from '../constants/mcp-server-channels';
import { SKILLS_CHANNELS } from '../constants/skill-channels';
import { PLUGINS_CHANNELS } from '../constants/plugin-channels';
import { COLLECTIONS_CHANNELS } from '../constants/collection-channels';
import { INVOCABLE_INVENTORY_CHANNELS } from '../constants/invocable-inventory-channels';
import { INSTALLED_ITEM_CHANNELS } from '../types/installed-items';
import { SKILL_SHARE_NUDGE_CHANNELS } from '../lib/skill-share-nudge';
import { SKILL_SUGGESTION_CHANNELS } from '../lib/skill-suggestions';

export type RemoteChannelDisposition = 'tunnel' | 'local' | 'blocked';

type RemoteDispositions<Catalog extends Record<string, string>> = {
  readonly [Key in keyof Catalog]: RemoteChannelDisposition;
};

export const IPC_REMOTE_DISPOSITIONS: RemoteDispositions<typeof IPC_CHANNELS> =
  {
    // The generic relay admits only tracked local renderer surfaces. Remote
    // calls use compatibility IPC, so a controlling window reads its feature
    // flags over the tunneled feature-flags:* channels (CAN-4181 F5).
    canopyCoreRelay: 'blocked',
    // A controlling desktop gets each worktree's scripts and hooks in the
    // tunneled projects:load (CAN-6933); this on-demand read stays local.
    worktreeEffectiveGet: 'blocked',
    scriptActionsList: 'tunnel',
    scriptActionsRescan: 'tunnel',
    scriptActionsReview: 'tunnel',
    scriptActionsSetShortcut: 'tunnel',
    scriptActionsSetPinned: 'tunnel',
    scriptActionsEnableShellAliasScan: 'tunnel',
    scriptActionsReceipt: 'tunnel',
    scriptActionsChanged: 'tunnel',
    scriptActionsFound: 'tunnel',

    // The account proxy routes the controlled computer's provider calls, so
    // it is that computer's setting, like the provider connections around it.
    accountProxyStatus: 'tunnel',
    accountProxyChanged: 'tunnel',
    accountProxyConnect: 'tunnel',
    accountProxyDisconnect: 'tunnel',
    accountProxySessionAccounts: 'tunnel',
    // A chat's pinned account is the controlled computer's, like its route.
    accountProxyChatPin: 'tunnel',
    accountProxySetChatPin: 'tunnel',
    accountProxySetAccountDisabled: 'tunnel',
    accountProxyRemoveAccount: 'tunnel',
    accountProxySetRoutingStrategy: 'tunnel',
    accountProxySetUpLocal: 'tunnel',
    accountProxyControlLocal: 'tunnel',
    accountProxySignIn: 'tunnel',
    // Model access belongs to the controlled computer's account and work owner.
    modelLibraryWatch: 'tunnel',
    modelLibraryUnwatch: 'tunnel',
    modelLibraryChanged: 'tunnel',
    opencodeConnectionModels: 'tunnel',
    opencodeConnectionStatus: 'tunnel',
    opencodeConnectionConnect: 'tunnel',
    opencodeConnectionCancel: 'tunnel',
    opencodeConnectionDisconnect: 'tunnel',
    opencodeConnectionProgress: 'tunnel',
    // The managed Antigravity CLI runs on the controlled computer, so its
    // install, cancel and progress go there too, like the Cursor, Copilot and
    // OpenCode connects that download their runtimes.
    antigravityRuntimeStatus: 'tunnel',
    // Whether the controlled computer pins a CLI, so the controller's picker
    // and Settings rows follow that computer.
    antigravityRuntimeHostSupport: 'tunnel',
    antigravityRuntimeInstall: 'tunnel',
    antigravityRuntimeCancel: 'tunnel',
    antigravityRuntimeProgress: 'tunnel',
    managedDelegationMessage: 'tunnel',
    managedDelegationTree: 'tunnel',
    managedDelegationTranscriptPage: 'tunnel',
    managedDelegationRoots: 'tunnel',
    managedDelegationModelPolicyCatalog: 'tunnel',
    managedDelegationWorktreeSummary: 'tunnel',
    managedDelegationExtendLifetimeLimit: 'tunnel',
    managedDelegationLifetimeStatus: 'tunnel',
    managedDelegationLifetimeChanged: 'tunnel',
    nativeSubagentInterrupt: 'tunnel',
    personalOrganizationUpgradePromote: 'tunnel',
    personalOrganizationUpgradeInvite: 'tunnel',
    personalOrganizationUpgradeList: 'tunnel',
    personalOrganizationUpgradeConvert: 'tunnel',
    personalOrganizationUpgradeStatus: 'tunnel',
    personalOrganizationUpgradeInviteStatus: 'tunnel',
    // Hosted settings stream to the calling window and open payment pages in
    // the browser of the computer that runs them, so they are not offered
    // while controlling another computer.
    accountOrganizationSettingsRead: 'blocked',
    accountOrganizationSettingsWrite: 'blocked',
    accountOrganizationSettingsSubscribe: 'blocked',
    accountOrganizationSettingsUnsubscribe: 'blocked',
    accountOrganizationSettingsEvent: 'blocked',
    accountOrganizationSettingsPaymentHandoff: 'blocked',
    accountOrganizationSettingsPaymentHandoffAvailability: 'blocked',
    accountOrganizationSettingsOpen: 'blocked',
    // A save dialog and a write on the local person's computer, with the
    // local account's credential; other people's transcripts never tunnel.
    accountOrganizationSettingsDownloadTranscript: 'blocked',
    referencePreviewGitHubScope: 'tunnel',
    referencePreviewGitHubOrigin: 'tunnel',
    referencePreviewGitHub: 'tunnel',
    // The App Advisor window that shows another computer has no floating
    // panel and no docked page.
    appAdvisorWindowSetFloatingSize: 'blocked',
    appAdvisorWindowSetDock: 'blocked',
    // reloads the physical window
    appWindowReload: 'local',
    // relaunches this machine's app
    appWindowRestart: 'local',
    // the dictionary for a selection in this machine's window
    appWindowLookUpSelection: 'local',
    appWindowAlignmentFeedback: 'local',
    // unsaved-edit report for this machine's main window
    appWindowSetUnsavedChanges: 'local',
    // asks this machine's main window before close or quit
    appWindowConfirmClose: 'local',
    // this machine's main window answers its close or quit prompt
    appWindowConfirmCloseResponse: 'local',
    // app startup lifecycle signal of this machine
    appStartupUnlocked: 'local',
    appWorkspaceStartupWait: 'local',
    // global focus shortcut is OS-level on this machine
    globalFocusShortcutGetStatus: 'local',
    // global focus shortcut is OS-level on this machine
    globalFocusShortcutUpdate: 'local',
    // global focus shortcut status push for this window
    globalFocusShortcutStatusChanged: 'local',
    launchAtLoginGetStatus: 'tunnel',
    // changes B OS login item
    launchAtLoginSetEnabled: 'blocked',
    // opens B OS settings on its screen
    launchAtLoginOpenSystemSettings: 'blocked',
    launchAtLoginStatusChanged: 'tunnel',
    // This computer's own daemon health; a window showing another computer
    // reads Files through the bridge, never a daemon (CAN-5541).
    w5RecoveryStatus: 'blocked',
    w5RecoveryPrepare: 'blocked',
    backgroundServiceStatus: 'blocked',
    backgroundServiceRetry: 'blocked',
    // This computer's paths and signing identity, for its own IT.
    backgroundServiceItDetails: 'blocked',
    backgroundServiceStatusChanged: 'blocked',
    codexSpeedRead: 'tunnel',
    codexSpeedReadRoute: 'tunnel',
    codexSpeedSetActive: 'tunnel',
    codexSpeedChanged: 'tunnel',
    projectsLoad: 'tunnel',
    projectsSave: 'tunnel',
    preferencesLoad: 'tunnel',
    preferencesLoadOnboardingTips: 'tunnel',
    preferencesLoadSuggestions: 'tunnel',
    preferencesAcknowledgeLoadError: 'tunnel',
    preferencesSave: 'tunnel',
    preferencesSetPipelineDisabled: 'tunnel',
    // A controlling desktop's Turn on for a messaging channel (CAN-9039).
    // An older host refuses it; the window then falls back to the
    // read-and-save it used before.
    preferencesSetMessagingChannelListening: 'tunnel',
    preferencesUpdateSuggestions: 'tunnel',
    preferencesUpdateOnboardingTips: 'tunnel',
    // The controlled computer's Mod admission preferences.
    claudeModsGet: 'tunnel',
    claudeModsUpdate: 'tunnel',
    // A chat's Mod surface (CAN-7436). The host withholds composer requests
    // and withdrawals from every controller and refuses `composer-answer`
    // and `composer-use` commands, so a Mod's composer reads stay on the
    // host's own window.
    claudeModSurfacePush: 'tunnel',
    claudeModSurfaceCommand: 'tunnel',
    preferencesSetApprovalDefault: 'tunnel',
    // creates B install data dir and adoption marker; install-level
    preferencesCreatePrimaryDataDir: 'blocked',
    // shell.openPath on B (preferences.ts:511)
    preferencesOpenMemoryDir: 'blocked',
    localMemoryList: 'tunnel',
    localMemoryRead: 'tunnel',
    localMemoryUpdateItem: 'tunnel',
    localMemoryDeleteItem: 'tunnel',
    localMemoryUpdateFile: 'tunnel',
    localMemoryDeleteFile: 'tunnel',
    localMemoryChanged: 'tunnel',
    localMemoryWatch: 'tunnel',
    localMemoryUnwatch: 'tunnel',
    localMemoryConsolidationStatus: 'tunnel',
    localMemoryConsolidate: 'tunnel',
    copilotConnectionModels: 'tunnel',
    copilotConnectionStatus: 'tunnel',
    copilotConnectionConnect: 'tunnel',
    copilotConnectionCancel: 'tunnel',
    copilotConnectionDisconnect: 'tunnel',
    copilotConnectionAccount: 'tunnel',
    copilotConnectionChangeAccount: 'tunnel',
    copilotConnectionProgress: 'tunnel',
    cursorConnectionModels: 'tunnel',
    cursorConnectionStatus: 'tunnel',
    cursorConnectionConnect: 'tunnel',
    cursorConnectionCancel: 'tunnel',
    cursorConnectionDisconnect: 'tunnel',
    cursorConnectionAccount: 'tunnel',
    cursorConnectionChangeAccount: 'tunnel',
    cursorConnectionProgress: 'tunnel',
    cursorApprovalCheckAvailable: 'tunnel',
    cursorApprovalCheckRun: 'tunnel',
    cursorApprovalCheckCancel: 'tunnel',
    preferencesChanged: 'tunnel',
    telemetrySharingEnableForFeature: 'tunnel',
    preferencesSynced: 'tunnel',
    activityChangedFiles: 'tunnel',
    activityRevertFile: 'tunnel',
    activityFileDiff: 'tunnel',
    activityTurnFileDiff: 'tunnel',
    trackedPlansList: 'tunnel',
    trackedPlansListWithSkipped: 'tunnel',
    trackedPlansGet: 'tunnel',
    trackedPlansCreate: 'tunnel',
    trackedPlansUpdate: 'tunnel',
    trackedPlansDelete: 'tunnel',
    trackedPlansSaveComments: 'tunnel',
    trackedPlansGenerateDiagrams: 'tunnel',
    trackedPlansShare: 'tunnel',
    // CAN-5904: stopping sharing is not tunneled yet, so the remote-control
    // contract and its protocol version are unchanged.
    trackedPlansUnshare: 'blocked',
    trackedPlansImport: 'tunnel',
    detectedPlansScan: 'tunnel',
    detectedPlansList: 'tunnel',
    detectedPlansUpdate: 'tunnel',
    detectedPlansUpdated: 'tunnel',
    trackedPlansRefreshComments: 'tunnel',
    trackedPlansUpdated: 'tunnel',
    trackedPlansFileVisibility: 'tunnel',
    runsShare: 'tunnel',
    runsShareEligibility: 'tunnel',
    runsUnshare: 'tunnel',
    runsCommentsList: 'tunnel',
    runsCommentsCreate: 'tunnel',
    runsCommentsReply: 'tunnel',
    runsCommentsSetStatus: 'tunnel',
    runsCommentsMarkSeen: 'tunnel',
    runsCommentsUpdated: 'tunnel',
    worktreeSummaryLoad: 'tunnel',
    worktreeSummaryLoadBatch: 'tunnel',
    worktreeSummaryRefresh: 'tunnel',
    worktreeSummaryUpdated: 'tunnel',
    worktreeSummaryGenerating: 'tunnel',
    activityStopBgProcess: 'tunnel',
    activityStartOutputPolling: 'tunnel',
    activityStopOutputPolling: 'tunnel',
    activityReadFullOutput: 'tunnel',
    // By task id from the host's own record, so the separate Remote Control
    // window reads it (CAN-8752); a path read is refused there (CAN-9010).
    activityReadTaskOutput: 'tunnel',
    activityListLiveBgTasks: 'tunnel',
    activityLiveBgTasksChanged: 'tunnel',
    activityBgProcessOutput: 'tunnel',
    activityReadWorkflowRun: 'tunnel',
    activityReadChatWorkflowRun: 'tunnel',
    activityReadChatWorkflowAgentTranscript: 'tunnel',
    activityReadWorkflowAgentTranscript: 'tunnel',
    repoBrowse: 'tunnel',
    repoDefaultCloneDir: 'tunnel',
    repoListDefaultRepos: 'tunnel',
    repoProbeCloneDestination: 'tunnel',
    repoAddLocal: 'tunnel',
    repoAddRemote: 'tunnel',
    repoInitLocal: 'tunnel',
    repoGetRemoteUrl: 'tunnel',
    repoLinkRemote: 'tunnel',
    repoBrowseDir: 'tunnel',
    worktreeCreate: 'tunnel',
    worktreeArchive: 'tunnel',
    // A worktree's plan, script, hook, pipeline and summary rows: the
    // entities Portal's worktree snapshot carries (CAN-5985).
    worktreeActivityEntities: 'tunnel',
    worktreeCheckRemovalAdmission: 'tunnel',
    // CAN-7439: the list is a read under the bridge's `core.worktree.read`.
    // CAN-7444, CAN-7014: Resolve, Finish and Set aside admit the local user and a bridge caller
    // as archive recovery reviewers; the controller profile lists keep them
    // to browser and desktop controllers.
    worktreeRecoveryList: 'tunnel',
    worktreeRecoveryResolve: 'tunnel',
    worktreeRecoveryFinish: 'tunnel',
    worktreeRecoverySetAside: 'tunnel',
    worktreeDiscardDescribe: 'tunnel',
    worktreeDiscard: 'tunnel',
    workspaceDeleteDiscardDescribe: 'tunnel',
    worktreeDiffStats: 'tunnel',
    worktreeDiffStatsBatch: 'tunnel',
    worktreeHealthCheck: 'tunnel',
    worktreeRenameBranch: 'tunnel',
    worktreeSetTrackedBaseBranch: 'tunnel',
    worktreeScheduleTaskBranchNaming: 'tunnel',
    worktreeListBranches: 'tunnel',
    homeListBranchTargets: 'tunnel',
    homeDiscoverEnvironment: 'tunnel',
    configurationComposerAdvisorEnvironment: 'tunnel',
    homeGetCoworkRoot: 'tunnel',
    homeFileIndex: 'tunnel',
    worktreeSwitchBranch: 'tunnel',
    worktreeCreateBranch: 'tunnel',
    worktreeDiscover: 'tunnel',
    worktreeDiscoveryEvent: 'tunnel',
    worktreeGitReady: 'tunnel',
    worktreeGitFailed: 'tunnel',
    worktreeNeedsRepair: 'tunnel',
    worktreeBranchChanged: 'tunnel',
    worktreesFileChanged: 'tunnel',
    workspaceWorktreesUpdated: 'tunnel',
    fileIndexGet: 'tunnel',
    fileTreeRoots: 'tunnel',
    fileTreeDirectory: 'tunnel',
    fileTreeMutate: 'tunnel',
    fileTreeWatchStart: 'tunnel',
    fileTreeWatchStop: 'tunnel',
    fileTreeChanged: 'tunnel',
    fileReferenceResolve: 'tunnel',
    worktreeImportAttachments: 'tunnel',
    workspaceAddFromFolder: 'tunnel',
    workspaceAddFromRemote: 'tunnel',
    cloneJobsList: 'tunnel',
    cloneJobsBackground: 'tunnel',
    cloneJobsCancel: 'tunnel',
    cloneJobsDismiss: 'tunnel',
    cloneJobsChanged: 'tunnel',
    workspaceCreateNew: 'tunnel',
    workspaceConvertType: 'tunnel',
    workspaceReadDriftSummary: 'tunnel',
    workspaceCreate: 'tunnel',
    workspaceCreateTemporaryFromRepos: 'tunnel',
    workspaceCreateTemporaryWorktreeFromRepos: 'tunnel',
    workspaceCreateTemporaryWorktreeFromWorkspaces: 'tunnel',
    workspaceAddRepo: 'tunnel',
    workspaceRemoveRepo: 'tunnel',
    workspaceInitGit: 'tunnel',
    workspaceAttachOrigin: 'tunnel',
    workspaceImportFromRepo: 'tunnel',
    workspaceCombineWorktreeWithWorkspace: 'tunnel',
    workspaceListAdhocMultiRepoJoinOptions: 'tunnel',
    workspaceCombineWorktreeWithExistingWorktree: 'tunnel',
    workspaceListExistingWorktreeJoinOptions: 'tunnel',
    workspacePromoteTemporary: 'tunnel',
    workspaceSplitTemporaryPreview: 'tunnel',
    workspaceSplitTemporaryApproveDestructive: 'tunnel',
    workspaceSplitTemporary: 'tunnel',
    workspaceSplitTemporaryComplete: 'tunnel',
    workspaceReadSettingsData: 'tunnel',
    workspaceReadReadiness: 'tunnel',
    workspaceSetArchiveRetention: 'tunnel',
    workspaceSetStartPage: 'tunnel',
    workspaceSetPrivateMemory: 'tunnel',
    workspacePrivateMemoryChanged: 'tunnel',
    startPageResolve: 'tunnel',
    archivedContainersList: 'tunnel',
    archivedContainersListChanges: 'tunnel',
    archivedContainersReadChangeDiff: 'tunnel',
    archivedContainersRefreshPullRequests: 'tunnel',
    archivedContainersListChats: 'tunnel',
    archivedContainersReadChat: 'tunnel',
    archivedContainersListExecutions: 'tunnel',
    archivedContainersListAttachments: 'tunnel',
    archivedContainersListPlans: 'tunnel',
    archivedContainersReadExecution: 'tunnel',
    archivedContainersReadExecutionReport: 'tunnel',
    archivedContainersReadExecutionStepLog: 'tunnel',
    archivedContainersRestore: 'tunnel',
    archivedContainersDelete: 'tunnel',
    archivedContainersSetLocked: 'tunnel',
    archivedContainersChanged: 'tunnel',
    autoArchiveCompleted: 'tunnel',
    workspaceCreateWorktree: 'tunnel',
    workspaceRepairWorktree: 'tunnel',
    workspaceArchiveWorktree: 'tunnel',
    workspaceDelete: 'tunnel',
    lifecycleJournalInspect: 'tunnel',
    lifecycleJournalQuarantine: 'tunnel',
    workspaceAddRepoToWorktree: 'tunnel',
    workspaceRemoveRepoFromWorktree: 'tunnel',
    workspaceReferenceRepoStatusEvent: 'tunnel',
    workspaceSourceChangesApplied: 'tunnel',
    workspaceRequestReferenceRepoRefresh: 'tunnel',
    workspaceApplySourceChanges: 'tunnel',
    projectSourceChangesApplied: 'tunnel',
    projectApplySourceChanges: 'tunnel',
    workspaceLoadClaudeMd: 'tunnel',
    workspaceSaveClaudeMd: 'tunnel',
    projectDelete: 'tunnel',
    projectSaveScripts: 'tunnel',
    projectSaveDefaultPlugins: 'tunnel',
    desktopSessionSnapshot: 'tunnel',
    desktopSessionSnapshotStale: 'tunnel',
    desktopSessionSnapshotInvalidate: 'tunnel',
    // OS deep link delivered to this machine window
    deepLinkShareOpen: 'local',
    // remote-control deep link, feature itself
    deepLinkRemoteControlOpen: 'local',
    // OS deep link delivered to this machine window
    deepLinkSettingsOpen: 'local',
    deepLinkBillingUnlocked: 'local',
    deepLinkPrivacyOptInOpen: 'local',
    // OS deep link delivered to this machine window
    deepLinkOrgProjectOpen: 'local',
    // resolves share link opened on this machine
    deepLinkResolveShare: 'local',
    // handoff telemetry for deep link on this machine
    deepLinkReportHandoffEvent: 'local',
    workspaceUpdateMetadata: 'tunnel',
    workspaceReorder: 'tunnel',
    worktreeReorder: 'tunnel',
    workspaceReadScripts: 'tunnel',
    workspaceMergeScripts: 'tunnel',
    workspaceSaveDefaultPlugins: 'tunnel',
    workspaceSaveScripts: 'tunnel',
    workspaceSavePlanDetection: 'tunnel',
    workspaceSaveRepoScripts: 'tunnel',
    scriptRun: 'tunnel',
    scriptStarted: 'tunnel',
    scriptStop: 'tunnel',
    scriptCancelWorktreeSetup: 'tunnel',
    scriptLoadWorktreeRuns: 'tunnel',
    // One run's log tail for browser controllers, the read Portal's log
    // request runs (CAN-5985).
    scriptReadRunLog: 'tunnel',
    scriptOutput: 'tunnel',
    scriptComplete: 'tunnel',
    scriptSourceInfo: 'tunnel',
    projectSaveHooks: 'tunnel',
    workspaceSaveHooks: 'tunnel',
    workspaceSaveRepoHooks: 'tunnel',
    hookRun: 'tunnel',
    hookStarted: 'tunnel',
    hookStop: 'tunnel',
    hookLoadWorktreeRuns: 'tunnel',
    // Pause or resume hooks on the latest worktree row, as Portal's
    // hook pause applies it (CAN-5985).
    hookChangePause: 'tunnel',
    hookOutput: 'tunnel',
    hookComplete: 'tunnel',
    hookSourceInfo: 'tunnel',
    hookChatPluginDependenciesInspect: 'tunnel',
    recommendedPluginsInspect: 'tunnel',
    recommendedPluginsApply: 'tunnel',
    hookSkippedPaused: 'tunnel',
    worktreeSetPausedHooks: 'tunnel',
    worktreeSetHidden: 'tunnel',
    worktreeSetLabel: 'tunnel',
    worktreeSetPinned: 'tunnel',
    worktreeSetBranchGrouping: 'tunnel',
    chatSendMessage: 'tunnel',
    chatGetContextUsage: 'tunnel',
    chatGetState: 'tunnel',
    chatSearchTranscript: 'tunnel',
    chatCancelTranscriptSearch: 'tunnel',
    chatGetTranscriptPage: 'tunnel',
    chatReadToolOutput: 'tunnel',
    chatReadImageBlock: 'tunnel',
    chatCancelToolOutput: 'tunnel',
    chatReadVisual: 'tunnel',
    // A paired phone's attachment pictures (PM 262): a compatibility
    // projection over `core.chat.attachmentPreview.read`, served only for a
    // file the named message lists. The local renderer never calls it.
    chatReadAttachmentPreview: 'tunnel',
    // Delegate transcript reads that exist for controllers (CAN-7432): a
    // compatibility projection over `core.chat.transcript.page`,
    // `core.chat.content.read` and `core.chat.transcript.blocks.page`,
    // narrowed to delegation targets. The local renderer reads through
    // `canopy-core:relay` and never calls them.
    chatReadDelegationPage: 'tunnel',
    chatReadDelegationContent: 'tunnel',
    chatReadDelegationBlocks: 'tunnel',
    chatCommand: 'tunnel',
    chatStateChanged: 'tunnel',
    chatQueueUpdated: 'tunnel',
    chatQueueEdit: 'tunnel',
    chatQueueCancel: 'tunnel',
    chatQueueForce: 'tunnel',
    chatQueueSetEditLock: 'tunnel',
    chatQueueGetSnapshot: 'tunnel',
    chatCancel: 'tunnel',
    chatResumeStoppedTurn: 'tunnel',
    chatResetToPoint: 'tunnel',
    chatTransientRetryCancel: 'tunnel',
    chatTransientRetryGetSnapshot: 'tunnel',
    chatEvent: 'tunnel',
    // B renderer executes it; forwarding would apply twice
    chatWindowCommand: 'blocked',
    chatLoadTabs: 'tunnel',
    chatFlushScope: 'tunnel',
    chatForkOpenWorktreeTabs: 'tunnel',
    chatAdhocMigrateTabs: 'tunnel',
    chatArchiveTab: 'tunnel',
    chatLoadArchives: 'tunnel',
    chatReadArchive: 'tunnel',
    chatRestoreArchive: 'tunnel',
    chatMarkArchiveRead: 'tunnel',
    chatMarkAllArchivesRead: 'tunnel',
    chatActiveSessions: 'tunnel',
    chatGenerateHandoffSummary: 'tunnel',
    chatForkCodexThread: 'tunnel',
    chatSessionExport: 'tunnel',
    chatSessionCloudExportList: 'tunnel',
    chatSessionCloudExportDelete: 'tunnel',
    chatSessionImportInspect: 'tunnel',
    chatSessionImport: 'tunnel',
    chatSessionImportDiscard: 'tunnel',
    chatSessionImported: 'tunnel',
    chatUpdatePlugins: 'tunnel',
    chatHookTabStarted: 'tunnel',
    chatHookQueueRemoved: 'tunnel',
    chatTabDescriptionUpdated: 'tunnel',
    chatCancelQueuedHookChat: 'tunnel',
    chatForceQueuedHookChat: 'tunnel',
    chatSetQueuedHookChatInterfaceMode: 'tunnel',
    chatPreparePlanFileSystemInstruction: 'tunnel',
    chatDeferredToolsReloadCancel: 'tunnel',
    chatDeferredToolsReloadEvent: 'tunnel',
    codeReviewGet: 'tunnel',
    codeReviewArm: 'tunnel',
    codeReviewGenerate: 'tunnel',
    codeReviewSaveComments: 'tunnel',
    codeReviewModalOpen: 'tunnel',
    codeReviewUpdated: 'tunnel',
    fileAnnotationsGet: 'tunnel',
    fileAnnotationsSave: 'tunnel',
    fileAnnotationsAppend: 'tunnel',
    fileAnnotationsDismiss: 'tunnel',
    fileAnnotationsUpdated: 'tunnel',
    mcpAskUser: 'tunnel',
    mcpAnswerUser: 'tunnel',
    mcpDismissUser: 'tunnel',
    mcpExpireAskUser: 'tunnel',
    // Values go only from the local window to this computer's store. A
    // paired browser or phone answers with the `secret-request.settle`
    // session method instead (U7), never through a tunneled channel.
    secretRequestSubmit: 'blocked',
    secretRequestDecline: 'blocked',
    // Only the local window lists, revokes or restarts: the Secrets chip on
    // paired devices is a follow-up.
    agentSecretsList: 'blocked',
    agentSecretsRevoke: 'blocked',
    agentSecretsRestart: 'blocked',
    agentSecretsChanged: 'blocked',
    // A pasted value goes only from the local window to this computer's
    // store.
    agentSecretsStorePasted: 'blocked',
    approvalRequest: 'tunnel',
    approvalCancelled: 'tunnel',
    approvalAutoResolved: 'tunnel',
    approvalSecretInput: 'blocked',
    approvalRespond: 'tunnel',
    approvalDismiss: 'tunnel',
    approvalPendingRequests: 'tunnel',
    approvalModeSet: 'tunnel',
    approvalResolvedDefault: 'tunnel',
    approvalRuleAdded: 'tunnel',
    approvalRulesList: 'tunnel',
    approvalRuleRemove: 'tunnel',
    approvalRuleAdd: 'tunnel',
    planExitRequest: 'tunnel',
    planExitApprove: 'tunnel',
    planExitDeny: 'tunnel',
    planModeToggle: 'tunnel',
    chatCodexFastModeToggle: 'tunnel',
    thinkingLevelToggle: 'tunnel',
    chatModelChange: 'tunnel',
    listUsageLimitedIdleChats: 'tunnel',
    resumeUsageLimitedChats: 'tunnel',
    listUsageLimitedIdleSessions: 'tunnel',
    getResumeQueue: 'tunnel',
    enqueueResumeQueue: 'tunnel',
    controlResumeQueue: 'tunnel',
    resumeQueueChanged: 'tunnel',
    resumeUsageLimitedSessions: 'tunnel',
    chatProjectList: 'tunnel',
    chatProjectEnsureOrgDefaultCowork: 'tunnel',
    chatProjectGetOrgDefaultCoworkEligibility: 'tunnel',
    chatProjectBlueprintsList: 'tunnel',
    chatProjectBlueprintsRefresh: 'tunnel',
    chatProjectSharedTemplatesList: 'tunnel',
    chatProjectCreateOrgCowork: 'tunnel',
    chatProjectCreate: 'tunnel',
    chatProjectCreateFromTemplate: 'tunnel',
    chatProjectTemplateBuild: 'tunnel',
    chatProjectTemplateShareGet: 'tunnel',
    chatProjectTemplateSharePublish: 'tunnel',
    chatProjectTemplatePackageAnalyze: 'tunnel',
    chatProjectTemplatePackageCancelAnalysis: 'tunnel',
    chatProjectTemplatePackageCommit: 'tunnel',
    chatProjectTemplatePackageReadiness: 'tunnel',
    chatProjectTemplateShareRevoke: 'tunnel',
    chatProjectUpdate: 'tunnel',
    chatProjectDelete: 'tunnel',
    chatProjectCheckFolder: 'tunnel',
    chatProjectRollbackUnstartedSend: 'tunnel',
    chatProjectRevealFolderLocation: 'blocked',
    chatProjectLoadClaudeMd: 'tunnel',
    chatProjectSaveClaudeMd: 'tunnel',
    chatSearchCatalog: 'tunnel',
    chatSearchQuery: 'tunnel',
    chatSearchUpdated: 'tunnel',
    standaloneChatInit: 'tunnel',
    standaloneChatList: 'tunnel',
    standaloneChatReadArchive: 'tunnel',
    standaloneChatResumeArchive: 'tunnel',
    standaloneChatMetaUpdated: 'tunnel',
    // Agent Ledger: the controlled computer's entries.
    ledgerSearchEntries: 'tunnel',
    ledgerGetEntry: 'tunnel',
    ledgerAddEntry: 'tunnel',
    ledgerUpdateEntry: 'tunnel',
    ledgerListOwners: 'tunnel',
    ledgerEntriesChanged: 'tunnel',
    ledgerFeedSearch: 'tunnel',
    ledgerFeedGetEntry: 'tunnel',
    ledgerFeedWork: 'tunnel',
    workEntriesList: 'tunnel',
    // A cowork project's archived and deleted Work Entries, read only: the
    // overview Portal's archived list served (CAN-5986).
    workEntriesListArchived: 'tunnel',
    workEntriesCreate: 'tunnel',
    workEntriesUpdate: 'tunnel',
    workEntriesReorder: 'tunnel',
    workEntriesDelete: 'tunnel',
    workEntriesResolveChat: 'tunnel',
    // Agent-armed auto-delete is not in the remote-control contract yet; a
    // controlling window shows no armed badges until these are tunneled.
    workEntryAutoDeleteList: 'blocked',
    workEntryAutoDeleteDisarm: 'blocked',
    workEntryAutoDeleteResolveBranch: 'blocked',
    workEntryAutoDeleteChanged: 'blocked',
    settingsClaudeAuthStatus: 'tunnel',
    settingsProviderCarryover: 'tunnel',
    settingsCodexAuthStatus: 'tunnel',
    settingsGitHubCliStatus: 'tunnel',
    // the star is a personal action of the person at the keyboard: it runs
    // with the controlling computer's gh account, never the controlled one's
    settingsStarSourceRepository: 'local',
    settingsGitHubPermissions: 'tunnel',
    // returns raw secret/API key to caller
    settingsLoadGitHubPat: 'blocked',
    settingsSaveGitHubPat: 'tunnel',
    settingsRefreshGitHubCredentials: 'tunnel',
    // returns raw secret/API key to caller
    settingsLoadLinearToken: 'blocked',
    settingsSaveLinearToken: 'tunnel',
    settingsValidateLinearToken: 'tunnel',
    // returns raw secret/API key to caller
    modelGatewayLoadCredential: 'blocked',
    // The device AI gateway's config belongs to this computer: a controller
    // never reads or edits it. Key save and validate below tunnel as for any
    // gateway the host routes, so a paired controller can set the key for the
    // host's active Personal gateway, device or account, but never read it.
    localModelGatewayRead: 'blocked',
    localModelGatewayUpdate: 'blocked',
    localModelGatewayConnect: 'blocked',
    localModelGatewayChanged: 'blocked',
    localModelGatewayMigrationConflict: 'blocked',
    localModelGatewayMigrationChoiceRead: 'blocked',
    localModelGatewayMigrationChoose: 'blocked',
    // "Use on this computer" is the host's own choice (CAN-7644); a controller
    // has no device row for it, so it never reads or changes it.
    modelGatewayDeviceUseRead: 'blocked',
    modelGatewayDeviceUseSet: 'blocked',
    modelGatewayDeviceUseChanged: 'blocked',
    modelGatewaySaveCredential: 'tunnel',
    modelGatewayValidateCredential: 'tunnel',
    modelGatewayCredentialChanged: 'tunnel',
    settingsLoadCanopyCloudAccount: 'tunnel',
    canopyCloudAccountChanged: 'local',
    // Local invalidation cannot accompany an account read tunneled to another host.
    settingsCanopyCloudSessionStatusChanged: 'blocked',
    settingsGetCanopyCloudBaseUrl: 'tunnel',
    // opens authenticated URL in system browser on A
    settingsOpenAuthenticatedCloudPage: 'local',
    settingsLoadCanopyCloudAiCredits: 'tunnel',
    settingsLoadCanopyCloudEntitlements: 'tunnel',
    settingsLoadCloudReleaseNotes: 'tunnel',
    settingsLoadCloudDigestPreferences: 'tunnel',
    settingsSaveCloudDigestPreferences: 'tunnel',
    settingsLoadInstallUpdateEmailPreference: 'tunnel',
    settingsSaveInstallUpdateEmailPreference: 'tunnel',
    settingsLoadArtifactShareEmailPreference: 'tunnel',
    settingsSaveArtifactShareEmailPreference: 'tunnel',
    canopyCloudMobileActivationLoad: 'tunnel',
    settingsLoadNativeAiCreditsAvailability: 'tunnel',
    // returns raw secret/API key to caller
    settingsLoadCanopyCloudApiKey: 'blocked',
    // Re-checks this computer's credential store; never another host's.
    secureStorageRecheck: 'local',
    settingsSaveCanopyCloudApiKey: 'tunnel',
    // would sever B's cloud identity, breaking the remote session
    settingsClearCanopyCloudApiKey: 'blocked',
    // OAuth browser/callback happens on B's machine
    settingsStartCanopyCloudOAuthLogin: 'blocked',
    // OAuth browser/callback happens on B's machine
    settingsCancelCanopyCloudOAuthLogin: 'blocked',
    // B's sign-in methods; only B's own account screen asks
    settingsCanopyCloudSignInMethods: 'blocked',
    // signs B in to another account, or carries B's password or second factor
    settingsCanopyCloudSignInStep: 'blocked',
    // would sever B's cloud identity, breaking the remote session
    settingsDisconnectCanopyCloudAccount: 'blocked',
    // would sever B's cloud identity, breaking the remote session
    settingsResetUnreadableCanopyCloudAccount: 'blocked',
    settingsStartCanopyGuestSession: 'tunnel',
    settingsValidateCanopyCloudApiKey: 'tunnel',
    settingsRefreshCanopyCloudEnforcedSettings: 'tunnel',
    settingsSearchLinearIssues: 'tunnel',
    referencePreviewLinearScope: 'tunnel',
    referencePreviewLinearIssue: 'tunnel',
    referencePreviewLinearTeams: 'tunnel',
    feedbackDiagnosticsPrepare: 'tunnel',
    feedbackDiagnosticsRead: 'tunnel',
    feedbackDiagnosticsSave: 'tunnel',
    feedbackDiagnosticsRelease: 'tunnel',
    feedbackReportSubmit: 'tunnel',
    feedbackDiagnosticsCapabilities: 'tunnel',
    feedbackPrepare: 'tunnel',
    feedbackSubmit: 'tunnel',
    turnFeedbackRate: 'tunnel',
    turnFeedbackDetail: 'tunnel',
    turnFeedbackClear: 'tunnel',
    turnFeedbackList: 'tunnel',
    orgMemoryFeedbackSubmit: 'tunnel',
    orgMemoryFeedbackGet: 'tunnel',
    // installs/inspects app CLI on PATH of user's own machine
    cliGetStatus: 'local',
    // installs/inspects app CLI on PATH of user's own machine
    cliInstallToPath: 'local',
    // installs/inspects app CLI on PATH of user's own machine
    cliUninstallFromPath: 'local',
    // app updater/version of machine in use
    updateCheck: 'local',
    // app updater/version of machine in use
    updateCheckVersion: 'local',
    // app updater/version of machine in use
    updateListVersions: 'local',
    // app updater/version of machine in use
    updateDownload: 'local',
    // app updater/version of machine in use
    updateInstall: 'local',
    // app updater/version of machine in use
    updateSchedule: 'local',
    // app updater/version of machine in use
    updateCancelScheduled: 'local',
    // Software Updater opens on the computer in use, never the remote host.
    updateOpenSystemUpdater: 'local',
    updateGetLinuxPackageStatus: 'local',
    // app updater/version of machine in use
    updateReportBusy: 'local',
    // app updater/version of machine in use
    updateGetVersion: 'local',
    // app updater/version of machine in use
    updateGetDependencyVersions: 'local',
    // app updater/version of machine in use
    updateGetState: 'local',
    // app updater/version of machine in use
    updateEvent: 'local',
    telemetrySyncGetStatus: 'tunnel',
    // The sync being retried is the controlled computer's, like its status.
    telemetrySyncSyncNow: 'tunnel',
    telemetrySyncRecordActivity: 'tunnel',
    telemetrySyncStatusEvent: 'tunnel',
    observabilityLoadSnapshot: 'tunnel',
    observabilityLoadHistory: 'tunnel',
    observabilityLoadTranscript: 'tunnel',
    observabilityLoadUsageTimeseries: 'tunnel',
    observabilityLoadUsageMetrics: 'tunnel',
    observabilityLoadUsageMetricsView: 'tunnel',
    observabilityLoadUsageTabSummary: 'tunnel',
    observabilityRefreshUsage: 'tunnel',
    // renderer PostHog/diagnostics identity of this window
    observabilityRecordDesktopInstrumentationInitFailure: 'local',
    // A remote window's renderer diagnostics stay on the controlling computer.
    observabilityRecordRendererSummary: 'local',
    // renderer PostHog/diagnostics identity of this window
    observabilityGetPostHogAnonymousId: 'local',
    // renderer PostHog/diagnostics identity of this window
    observabilityGetPostHogEmailDomain: 'local',
    // renderer PostHog/diagnostics identity of this window
    observabilityPostHogEmailDomainUpdate: 'local',
    // renderer PostHog/diagnostics identity of this window
    observabilityGetPostHogSession: 'local',
    // renderer PostHog/diagnostics identity of this window
    observabilityReportPostHogSessionRotation: 'local',
    // renderer PostHog/diagnostics identity of this window
    observabilityPostHogSessionUpdate: 'local',
    // this computer's effective usage-data policy for its own telemetry
    observabilityGetUsageDataPolicy: 'local',
    // this computer's effective usage-data policy for its own telemetry
    observabilityUsageDataPolicyChanged: 'local',
    observabilityEvent: 'tunnel',
    githubCreatePr: 'tunnel',
    githubRequestRefresh: 'tunnel',
    githubRequestFastRefresh: 'tunnel',
    githubRequestKnownPrFastRefresh: 'tunnel',
    githubSetForegroundWorktree: 'tunnel',
    githubPrStatusEvent: 'tunnel',
    githubDependentBaseBranchesUpdated: 'tunnel',
    githubRateLimitEvent: 'tunnel',
    githubPrCreationProgress: 'tunnel',
    githubGenerateCommitMessages: 'tunnel',
    githubCancelGitAction: 'tunnel',
    githubCommitAndPush: 'tunnel',
    githubCommitPushProgress: 'tunnel',
    githubPushOnly: 'tunnel',
    githubPull: 'tunnel',
    githubMergeLocalBranches: 'tunnel',
    githubMergePr: 'tunnel',
    githubMergePrProgress: 'tunnel',
    githubStartMergeConflictResolution: 'tunnel',
    githubStartPrCommentTriage: 'tunnel',
    githubStartCiCheckFix: 'tunnel',
    githubUpdatePrBaseBranch: 'tunnel',
    githubClosePr: 'tunnel',
    githubReopenPr: 'tunnel',
    githubReplacePrLabels: 'tunnel',
    githubRequestPrReviewers: 'tunnel',
    githubListUserRepos: 'tunnel',
    githubResolvePullRequest: 'tunnel',
    githubListPullRequests: 'tunnel',
    githubSearchPullRequests: 'tunnel',
    githubGetRepoSlug: 'tunnel',
    githubSplitPrPlan: 'tunnel',
    githubSplitPrCancel: 'tunnel',
    githubSplitPrDiscard: 'tunnel',
    githubSplitPrProgress: 'tunnel',
    githubSplitPrGetMap: 'tunnel',
    githubSplitWorkflowStart: 'tunnel',
    githubSplitWorkflowApprove: 'tunnel',
    githubSplitWorkflowExit: 'tunnel',
    githubSplitLockEvent: 'tunnel',
    githubSplitLockState: 'tunnel',
    githubGetMergeQueue: 'tunnel',
    githubGetPrState: 'tunnel',
    // lists B's apps for open-in, which is blocked
    worktreeDetectApps: 'blocked',
    // lists B's apps for open-in, which is blocked
    worktreeRefreshDetectedApps: 'blocked',
    // opens path in external app on B's screen
    worktreeOpenIn: 'blocked',
    worktreeGetPath: 'tunnel',
    worktreeListRepoEntries: 'tunnel',
    // opens path in external app on B's screen
    fileShowInFinder: 'blocked',
    // opens path in external app on B's screen; the controller copies the
    // file with `file.read` and opens it itself (RemoteControlService)
    fileOpenExternal: 'blocked',
    // CAN-10318: launches an app on this computer from a click in its own
    // window; a controller never asks for that.
    chatLinkOpenInDefaultApp: 'blocked',
    fileReadPreview: 'tunnel',
    fileReadContent: 'tunnel',
    fileReadDocumentBytes: 'tunnel',
    // A paired phone's file downloads, one byte range at a time over
    // `worker.filesystem.documentBytes.read`. The local renderer never calls it.
    fileReadRange: 'tunnel',
    fileSaveContent: 'tunnel',
    modelRegistryGet: 'tunnel',
    providerUsageLimitsGet: 'tunnel',
    // The curated quota projection and its refresh (CAN-7433).
    providerUsageLoad: 'tunnel',
    providerUsageRefresh: 'tunnel',
    modelRegistryUpdated: 'tunnel',
    aiGatewayModelCatalogRetry: 'tunnel',
    harnessAssignmentsLoad: 'tunnel',
    harnessAssignmentsSet: 'tunnel',
    harnessAssignmentsReset: 'tunnel',
    agentsList: 'tunnel',
    agentsGet: 'tunnel',
    agentsSave: 'tunnel',
    agentsDelete: 'tunnel',
    agentsImportShared: 'tunnel',
    agentsImportReadiness: 'tunnel',
    agentsPublicImportReadiness: 'tunnel',
    agentsPackageAnalyze: 'tunnel',
    agentsPackageCancelAnalysis: 'tunnel',
    agentsPackageCommit: 'tunnel',
    agentsDetectPublic: 'tunnel',
    agentsImportPublic: 'tunnel',
    agentsUninstallPublic: 'tunnel',
    agentsSharedList: 'tunnel',
    agentsSharedGet: 'tunnel',
    agentsSharedCreate: 'tunnel',
    agentsSharedUpdate: 'tunnel',
    agentsSharedDelete: 'tunnel',
    agentsPublicSharePublish: 'tunnel',
    agentsPublicShareRevoke: 'tunnel',
    agentsChanged: 'tunnel',
    // Cost views read the controlled computer's chats and pipeline runs.
    costGetScope: 'tunnel',
    costGetChat: 'tunnel',
    costGetPipelineRun: 'tunnel',
    costRefresh: 'tunnel',
    costWatchScope: 'tunnel',
    costUnwatchScope: 'tunnel',
    costUpdated: 'tunnel',
    resourceMonitorGetSnapshot: 'tunnel',
    resourceMonitorSnapshot: 'tunnel',
    memoryDiagnosticsGetStatus: 'blocked',
    memoryDiagnosticsCreateReport: 'blocked',
    memoryDiagnosticsRevealReport: 'blocked',
    wakeLockGetState: 'tunnel',
    wakeLockStateChanged: 'tunnel',
    ollamaGetState: 'tunnel',
    ollamaRefreshModels: 'tunnel',
    ollamaPullModel: 'tunnel',
    ollamaDeleteModel: 'tunnel',
    ollamaSetConfiguration: 'tunnel',
    ollamaTestConnection: 'tunnel',
    ollamaRedetectInstallation: 'tunnel',
    ollamaBrowseInstallation: 'tunnel',
    ollamaInstall: 'tunnel',
    ollamaInstallProgress: 'tunnel',
    ollamaStatus: 'tunnel',
    ollamaPullProgress: 'tunnel',
    gitExecutableStatus: 'tunnel',
    gitExecutableRedetect: 'tunnel',
    gitExecutableBrowse: 'tunnel',
    gitExecutableInstallWinget: 'tunnel',
    gitExecutableInstallXcode: 'tunnel',
    gitExecutableInstallProgress: 'tunnel',
    // OS notification display/permission on this machine
    osNotificationShow: 'local',
    // OS notification display/permission on this machine
    osNotificationOptIn: 'local',
    // OS notification display/permission on this machine
    osNotificationOpenSystemSettings: 'local',
    // OS notification display/permission on this machine
    osNotificationClicked: 'local',
    // OS notification display/permission on this machine
    osNotificationClosed: 'local',
    // Closes banners this machine showed (CAN-8306)
    osNotificationClose: 'local',
    // OS notification click navigation push to main window
    activationCampaignNavigate: 'local',
    // voice dictation/microphone on this machine
    voiceIsSupported: 'local',
    // voice dictation/microphone on this machine
    voiceResetSupport: 'local',
    // voice dictation/microphone on this machine
    voiceGetMicrophoneAccess: 'local',
    // voice dictation/microphone on this machine
    voiceRequestSystemAccess: 'local',
    // voice dictation/microphone on this machine
    voiceStart: 'local',
    // voice dictation/microphone on this machine
    voicePushAudio: 'local',
    // voice dictation/microphone on this machine
    voiceStop: 'local',
    // voice dictation/microphone on this machine
    voiceCancel: 'local',
    // voice dictation/microphone on this machine
    voiceEvent: 'local',
    // voice dictation/microphone on this machine
    voiceOpenSettings: 'local',
    // speech model download and removal on this machine
    voiceSpeechModelStatus: 'local',
    // speech model download and removal on this machine
    voiceSpeechModelInstall: 'local',
    // speech model download and removal on this machine
    voiceSpeechModelCancel: 'local',
    // speech model download and removal on this machine
    voiceSpeechModelRemove: 'local',
    // the voices' download and removal on this machine
    voiceModel: 'local',
    // read aloud plays on this machine's speakers
    voiceReadAloud: 'local',
    // read aloud plays on this machine's speakers
    voiceReadAloudEvent: 'local',
    // whether this machine's speech can use the paid cloud voice (its Voice
    // tab; remote calls hear it through the call's audio)
    // A paired phone's voice call (mobile controllers only): signaling in,
    // that call's events out. controllerInvokeDecision refuses other kinds
    // and main refuses this computer's own windows.
    voiceCallSignal: 'tunnel',
    voiceCallEvent: 'tunnel',
    // Desktop voice mode uses this computer's own microphone and speakers.
    voiceCallLocal: 'local',
    // Desktop voice mode uses this computer's own microphone and speakers.
    voiceCallLocalEvent: 'local',
    // Desktop voice mode uses this computer's own microphone and speakers.
    voiceCallLocalMedia: 'local',
    // Desktop voice mode uses this computer's own microphone and speakers.
    voiceCallLocalMediaEvent: 'local',
    terminalSpawn: 'tunnel',
    terminalRestore: 'tunnel',
    terminalAttach: 'tunnel',
    terminalWrite: 'tunnel',
    terminalResize: 'tunnel',
    terminalKill: 'tunnel',
    terminalLoadWorktreeState: 'tunnel',
    terminalSaveWorktreeState: 'tunnel',
    terminalList: 'tunnel',
    terminalListProfiles: 'tunnel',
    // A task's own shells; a one-window controller reaches them only under
    // `terminal` (CAN-7779).
    terminalTaskSpawn: 'tunnel',
    terminalTaskWrite: 'tunnel',
    terminalTaskResize: 'tunnel',
    terminalTaskKill: 'tunnel',
    terminalTaskList: 'tunnel',
    terminalTaskReadOutput: 'tunnel',
    terminalGetSettings: 'tunnel',
    terminalUpdateSettings: 'tunnel',
    // daemon window admission for this machine's own windows (CAN-8068)
    terminalWindowConnect: 'local',
    // daemon window admission for this machine's own windows (CAN-8068)
    terminalWindowRoute: 'local',
    // daemon window admission for this machine's own windows (CAN-8070)
    terminalWindowRelease: 'local',
    // byte-free output position for this machine's own admitted windows (CAN-8070)
    terminalOutputProgress: 'local',
    panelLayoutLoad: 'tunnel',
    panelLayoutSave: 'tunnel',
    panelLayoutDelete: 'tunnel',
    panelLayoutLoadMode: 'tunnel',
    panelLayoutInitializeMode: 'tunnel',
    panelLayoutSaveMode: 'tunnel',
    panelLayoutSaveDefault: 'tunnel',
    panelLayoutLoadDefault: 'tunnel',
    workspaceNotesList: 'tunnel',
    workspaceNotesRead: 'tunnel',
    workspaceNotesSave: 'tunnel',
    workspaceNotesDelete: 'tunnel',
    workspacePromptsList: 'tunnel',
    workspacePromptsRead: 'tunnel',
    workspacePromptsReadByPath: 'tunnel',
    workspacePromptsSave: 'tunnel',
    workspacePromptsDelete: 'tunnel',
    workspaceAttachmentsList: 'tunnel',
    workspaceAttachmentsImport: 'tunnel',
    workspaceAttachmentsDelete: 'tunnel',
    workspaceAttachmentsDiscardDraft: 'blocked',
    workspaceAttachmentsRollbackPromoted: 'blocked',
    terminalOutput: 'tunnel',
    terminalSpawned: 'tunnel',
    terminalExit: 'tunnel',
    terminalRunningChanged: 'tunnel',
    claudeTerminalLaunch: 'tunnel',
    claudeTerminalCleanup: 'tunnel',
    claudeTerminalGetState: 'tunnel',
    claudeTerminalInterrupt: 'tunnel',
    claudeTerminalSyncTranscript: 'tunnel',
    claudeTerminalStateChanged: 'tunnel',
    claudeTerminalScheduledPrompt: 'tunnel',
    claudeTerminalSyncCompleted: 'tunnel',
    claudeTerminalError: 'tunnel',
    // Each sign-in attempt belongs to the window that started it
    // (ipc/codex-login.ts). A remote window may start only the device-code
    // method, then show the code and open the page on its own computer.
    // Opening the controlled computer's browser stays blocked.
    codexLoginStart: 'tunnel',
    codexLoginCancel: 'tunnel',
    codexLoginRetryVerification: 'tunnel',
    codexLoginOpenBrowser: 'blocked',
    codexLoginState: 'tunnel',
    authTerminalStart: 'tunnel',
    authTerminalWrite: 'tunnel',
    authTerminalResize: 'tunnel',
    authTerminalStop: 'tunnel',
    authTerminalOutput: 'tunnel',
    authTerminalExit: 'tunnel',
    // in-app browser native view not available remotely
    browserProfiles: 'blocked',
    // in-app browser native view not available remotely
    browserSwitchProfile: 'blocked',
    // in-app browser native view not available remotely
    browserCreate: 'blocked',
    // a paired computer's preview tab in this computer's dock (CAN-8744);
    // main allows only that computer's preview tabs (ipc/browser.ts)
    browserDestroy: 'local',
    // a paired computer's preview tab in this computer's dock (CAN-8744);
    // main allows only that computer's preview tabs (ipc/browser.ts)
    browserDisposeLiveView: 'local',
    // in-app browser native view not available remotely
    browserLoadWorktreeState: 'blocked',
    // in-app browser native view not available remotely
    browserSaveWorktreeState: 'blocked',
    // a paired computer's preview tab in this computer's dock (CAN-8744);
    // main allows only that computer's preview tabs (ipc/browser.ts)
    browserSetActive: 'local',
    // a paired computer's preview tab in this computer's dock (CAN-8744);
    // main allows only that computer's preview tabs (ipc/browser.ts)
    browserSetBounds: 'local',
    // a paired computer's preview tab in this computer's dock (CAN-8744);
    // main allows only that computer's preview tabs (ipc/browser.ts)
    browserSetVisible: 'local',
    // native overlay layer views are local window presentation
    overlayLayerSetBounds: 'blocked',
    // native overlay layer views are local window presentation
    overlayLayerFocus: 'blocked',
    // a paired computer's preview tab in this computer's dock (CAN-8744);
    // main allows only that computer's preview tabs (ipc/browser.ts)
    browserNavigate: 'local',
    // a paired computer's preview tab in this computer's dock (CAN-8744);
    // main allows only that computer's preview tabs (ipc/browser.ts)
    browserBack: 'local',
    // a paired computer's preview tab in this computer's dock (CAN-8744);
    // main allows only that computer's preview tabs (ipc/browser.ts)
    browserForward: 'local',
    // a paired computer's preview tab in this computer's dock (CAN-8744);
    // main allows only that computer's preview tabs (ipc/browser.ts)
    browserReload: 'local',
    // a paired computer's preview tab in this computer's dock (CAN-8744);
    // main allows only that computer's preview tabs (ipc/browser.ts)
    browserStop: 'local',
    // a paired computer's preview tab in this computer's dock (CAN-8744);
    // main allows only that computer's preview tabs (ipc/browser.ts)
    browserSetTheme: 'local',
    // in-app browser native view not available remotely
    browserSetPickMode: 'blocked',
    // in-app browser native view not available remotely
    browserOpenLink: 'blocked',
    // in-app browser native view not available remotely
    browserReportLinkBrowserTarget: 'blocked',
    // in-app browser native view not available remotely
    browserResolveOpenLinkRequest: 'blocked',
    // in-app browser native view not available remotely
    browserGetDefaultRegistrationStatus: 'blocked',
    // in-app browser native view not available remotely
    browserDefaultRegistrationStatusChanged: 'blocked',
    // in-app browser native view not available remotely
    browserOpenExternal: 'blocked',
    // in-app browser native view not available remotely
    browserGetConsole: 'blocked',
    // in-app browser native view not available remotely
    browserGetNetwork: 'blocked',
    // a paired computer's preview tab in this computer's dock (CAN-8744);
    // main allows only that computer's preview tabs (ipc/browser.ts)
    browserScreenshot: 'local',
    // in-app browser native view not available remotely
    browserInputSnapshot: 'blocked',
    // in-app browser native view not available remotely
    browserInspect: 'blocked',
    // a paired computer's preview tab in this computer's dock (CAN-8744);
    // main allows only that computer's preview tabs (ipc/browser.ts)
    browserGetDialog: 'local',
    // a paired computer's preview tab in this computer's dock (CAN-8744);
    // main allows only that computer's preview tabs (ipc/browser.ts)
    browserHandleDialog: 'local',
    // in-app browser native view not available remotely
    browserAutomation: 'blocked',
    // in-app browser native view not available remotely
    browserStartRecording: 'blocked',
    // in-app browser native view not available remotely
    browserStopRecording: 'blocked',
    // a paired computer's preview tab in this computer's dock (CAN-8744);
    // main allows only that computer's preview tabs (ipc/browser.ts)
    browserFindInPage: 'local',
    // a paired computer's preview tab in this computer's dock (CAN-8744);
    // main allows only that computer's preview tabs (ipc/browser.ts)
    browserStopFindInPage: 'local',
    // in-app browser native view not available remotely
    browserClearRecording: 'blocked',
    // in-app browser native view not available remotely
    browserGetRecording: 'blocked',
    // in-app browser native view not available remotely
    browserListTransfers: 'blocked',
    // in-app browser native view not available remotely
    browserTransferCommand: 'blocked',
    // in-app browser native view not available remotely
    browserSaveDownload: 'blocked',
    // a paired computer's preview tab in this computer's dock (CAN-8744);
    // main allows only that computer's preview tabs (ipc/browser.ts)
    browserAnswerFileChooser: 'local',
    // a paired computer's preview tab in this computer's dock (CAN-8744);
    // main allows only that computer's preview tabs (ipc/browser.ts)
    browserGetFileChooser: 'local',
    // in-app browser native view not available remotely
    browserSavePdf: 'blocked',
    // a paired computer's preview tab in this computer's dock (CAN-8744);
    // main allows only that computer's preview tabs (ipc/browser.ts)
    browserGetPrintRequest: 'local',
    // a paired computer's preview tab in this computer's dock (CAN-8744);
    // main allows only that computer's preview tabs (ipc/browser.ts)
    browserAnswerPrintRequest: 'local',
    // a paired computer's preview tab in this computer's dock (CAN-8744);
    // main allows only that computer's preview tabs (ipc/browser.ts)
    browserGetAuthRequest: 'local',
    // a paired computer's preview tab in this computer's dock (CAN-8744);
    // main allows only that computer's preview tabs (ipc/browser.ts)
    browserAnswerAuthRequest: 'local',
    // a paired computer's certificate prompt in this computer's dock
    // (CAN-8745); main takes it only from that computer's main window
    browserAnswerCertificateRequest: 'local',
    // a paired computer's preview tab in this computer's dock (CAN-8744);
    // main allows only that computer's preview tabs (ipc/browser.ts)
    browserEvent: 'local',
    // The organization layer a remote-controlled renderer's pickers show (CAN-6237).
    organizationCapabilitiesGetLayer: 'tunnel',
    organizationCapabilitiesLayerChanged: 'tunnel',
    recommendedConnectorsList: 'local',
    recommendedConnectorsDismiss: 'local',
    // The organization's suggested Bots that aren't added on this computer
    // (CAN-9817), for web Remote Control's Bots list (CAN-9877). A browser
    // gets ids and names and an empty cue; every other controller is refused
    // both (`controller-profile.ts`).
    organizationSuggestedBotsList: 'tunnel',
    organizationSuggestedBotsChanged: 'tunnel',
    // Use here writes this computer's project defaults for the signed-in
    // account's Needs you (CAN-8460); a paired browser's Use here is 04c.
    recommendedConnectorsUseHere: 'local',
    // CAN-8133: answering a Bot proposal acts as this computer's person, so
    // only this computer's own windows reach it; main refuses bridges too.
    botProposalGet: 'blocked',
    botProposalAnswer: 'blocked',
    // CAN-10156: an Override is the person's own click on this computer.
    botDecisionOverride: 'blocked',
    // CAN-10159: answering an approval acts as this computer's person, and
    // the rows hold the Bot's stored calls.
    botApprovalsList: 'blocked',
    botApprovalsAnswer: 'blocked',
    botApprovalsChanged: 'blocked',
    // A Bot's Work panel on this computer, with the person's changes; the web
    // reads the record through bots:work:read and changes nothing.
    botWorkList: 'blocked',
    botWorkApply: 'blocked',
    // A local Bot chat's Open shows the panel in this computer's own main
    // window.
    botWorkOpenPanel: 'blocked',
    botWorkPanelOpen: 'local',
    // CAN-7400: the visible Bots, read as the controller's own principal
    // with only the Bots read grant.
    botsList: 'tunnel',
    // CAN-8299: Archive, Unarchive and the running archive of a custom Bot,
    // as the controller's own principal with only the Bots archive grant.
    botsArchive: 'tunnel',
    botsArchiveProgress: 'tunnel',
    botsUnarchive: 'tunnel',
    // CAN-10466: a custom Bot's triggers for web Remote Control's read-only
    // Bot settings: stored events and label, and only whether the webhook
    // has a URL. Browsers only (`controller-profile.ts`); main serves only
    // the bridge.
    botsTriggersRead: 'tunnel',
    // CAN-10512: a custom Bot's schedules for web Remote Control's read-only
    // Bot settings: names, when they run, status and last result, never a
    // prompt, run message or inputs. Browsers only (`controller-profile.ts`);
    // main serves only the bridge.
    botsSchedulesRead: 'tunnel',
    // Bot work: a Bot's work record for web Remote Control's read-only Work
    // panel. Browsers only (`controller-profile.ts`); main serves only the
    // bridge.
    botWorkRead: 'tunnel',
    // CAN-9847: the controlled computer's agents' Slack interest terms are
    // that computer's, as is the block list a removal writes.
    slackInterestListTerms: 'tunnel',
    slackInterestRemoveTerm: 'tunnel',
    // CAN-8304: re-reads this computer's own Bot list after a registry commit.
    // CAN-10020: a phone reads the Orchestrator's name and avatar again from
    // `bots:list` on it, and the host also sends it to a phone when a Bot
    // picture's upload finishes or the sign-in changes. A payloadless cue,
    // for phones only (`controller-profile.ts`).
    botsChanged: 'tunnel',
    // CAN-7405: the New Bot dialog creates a Bot as this computer's person,
    // so only this computer's own windows reach it; main refuses bridges too.
    // A browser create route is a separate decision (parity registry).
    botsCreate: 'blocked',
    // CAN-9555: migrating a legacy Orchestrator task creates a Bot and
    // archives the task as this computer's person, as `botsCreate` does.
    botsMigrateLegacyTask: 'blocked',
    botsLegacyTaskMigrationState: 'blocked',
    botsLegacyTaskMigrations: 'blocked',
    // CAN-7405: Bot settings edit, delete and read a custom Bot as this
    // computer's person, so only this computer's own windows reach them; main
    // refuses bridges too. The web shows Bot settings read-only.
    botsEdit: 'blocked',
    botsDelete: 'blocked',
    botsSettingsLoad: 'blocked',
    botsSettingsSave: 'blocked',
    // CAN-10506: the Gmail poller's status and check now are this computer's
    // own; a check now runs a paid poll. The web reads the status, never
    // checks, through `botsTriggersRead`.
    botsGmailStatusRead: 'blocked',
    botsGmailStatusCheck: 'blocked',
    // CAN-9946: an avatar is generated on this computer's helper model for
    // its own Bot settings and New Bot; the web edits no Bot identity.
    botsGenerateAvatar: 'blocked',
    botsGenerateAvatarCancel: 'blocked',
    // CAN-9525: sharing a Bot publishes it as this computer's person, so only
    // this computer's own windows reach it; main refuses bridges too.
    botsShareGetState: 'blocked',
    botsSharePublish: 'blocked',
    botsShareStop: 'blocked',
    // CAN-10030: fixing sends Bot instruction lines to this computer's
    // helper model; only this computer's own windows reach it.
    botsShareFixLines: 'blocked',
    // CAN-10625: describing a typed job sends it to this computer's helper
    // model; only this computer's own windows reach it.
    botsSuggestJob: 'blocked',
    // CAN-9527: adding a shared Bot writes a Bot and installs plugins.
    botsShareInspectImport: 'blocked',
    botsShareImport: 'blocked',
    experimentsGetSnapshot: 'tunnel',
    experimentsSetChoice: 'tunnel',
    experimentsSnapshotChanged: 'tunnel',
    featureFlagsGetSnapshot: 'tunnel',
    featureFlagsRefreshContext: 'tunnel',
    featureFlagsSnapshotChanged: 'tunnel',
    foreignActivityGet: 'tunnel',
    foreignActivityChanged: 'tunnel',
    managedDelegationActivityChanged: 'tunnel',
    managedDelegationActivityList: 'tunnel',
    managedDelegationStop: 'tunnel',
    managedDelegationStopAll: 'tunnel',
    managedDelegationChanges: 'tunnel',
    managedDelegationTranscript: 'tunnel',
    workspaceContextGet: 'tunnel',
    workspaceContextSet: 'tunnel',
    workspaceContextChanged: 'tunnel',
    orgProjectsSharedMultiRepoPrepare: 'blocked',
    orgProjectsSharedMultiRepoCreate: 'blocked',
    orgProjectsSharedMultiRepoGetCreation: 'blocked',
    orgProjectsSharedMultiRepoListCreations: 'blocked',
    orgProjectsSetupStart: 'tunnel',
    orgProjectsSetupFromFolder: 'tunnel',
    orgProjectsMemberCodeEligibility: 'tunnel',
    orgProjectsInspectFolder: 'tunnel',
    orgProjectsFindRepositoryOwner: 'tunnel',
    orgProjectsCreateMemberCodeProject: 'tunnel',
    orgProjectsCreateMemberMultiRepoProject: 'tunnel',
    orgProjectsCheckRepositories: 'tunnel',
    orgProjectsSetupCancel: 'tunnel',
    orgProjectsSetupProgress: 'tunnel',
    orgProjectsMoveWorkspace: 'tunnel',
    // Linking a workspace to its cloud project (CAN-5190) stays on the
    // computer whose checkout it is, until a controlled link is designed.
    cloudProjectsFindLink: 'blocked',
    cloudProjectsLink: 'blocked',
    // Setting a cloud project up clones onto this computer with its own Git
    // credentials (CAN-5192); a remote controller cannot start it.
    cloudProjectsSetupCatalog: 'blocked',
    cloudProjectsSetupOptions: 'blocked',
    cloudProjectsStartSetup: 'blocked',
    cloudProjectsSetupProgress: 'blocked',
    // A cloud session remint is the local person's action (CAN-4185).
    cloudChatsReconnect: 'blocked',
    // Shared artifacts publish this computer's files and visuals under its
    // own account (CAN-8018); a window showing another computer never does.
    // Live share (CAN-10120) is its own session over the relay, admitted by
    // grant; a window showing another computer never shares or views here.
    liveShareOwner: 'blocked',
    liveShareViewer: 'blocked',
    liveShareEvent: 'blocked',
    sharedArtifactsGet: 'blocked',
    sharedArtifactsList: 'blocked',
    sharedArtifactsCreate: 'blocked',
    sharedArtifactsRevise: 'blocked',
    sharedArtifactsFindBySource: 'blocked',
    sharedArtifactsPageTitle: 'blocked',
    sharedArtifactsAgentShareSettled: 'blocked',
    sharedArtifactsFindSource: 'blocked',
    sharedArtifactsReadPoster: 'blocked',
    sharedArtifactsUpdateAudience: 'blocked',
    sharedArtifactsSetPublic: 'blocked',
    sharedArtifactsUnshare: 'blocked',
    sharedArtifactsTakedown: 'blocked',
    cloudReachBackList: 'blocked',
    cloudReachBackActivity: 'blocked',
    cloudReachBackAllow: 'blocked',
    cloudReachBackDisallow: 'blocked',
    // Bytes from the local person's own file pick (CAN-5972).
    cloudChatsUploadAttachment: 'blocked',
    // A save dialog and a write on the local person's computer (CAN-6587).
    cloudChatsDownloadFile: 'blocked',
    // Wakes, and bills, a cloud chat this window has open (CAN-6724).
    cloudChatsWakeFiles: 'blocked',
    // Adds to a cloud project's shared files from the local person's own
    // file pick (CAN-7008).
    cloudChatsUploadWorkspaceFile: 'blocked',
    cloudCopyAnalyze: 'blocked',
    orgProjectsOwnershipChanged: 'tunnel',
    orgProjectsList: 'tunnel',
    orgProjectLinksList: 'tunnel',
    orgProjectLinksDecide: 'tunnel',
    orgProjectsRefresh: 'tunnel',
    orgProjectsSetPreference: 'tunnel',
    orgProjectsChanged: 'tunnel',
    // The controlled computer addresses each request to one window: its own,
    // or the controller's window for a chat driven from there.
    appAdvisorToolRequest: 'tunnel',
    appAdvisorToolRequestCancelled: 'tunnel',
    appAdvisorToolResponse: 'tunnel',
    appAdvisorGetState: 'tunnel',
    appAdvisorStateChanged: 'tunnel',
    appAdvisorSettingsLoad: 'tunnel',
    appAdvisorSettingsSave: 'tunnel',
    // The Orchestrator settings Portal's settings get and save serve
    // (CAN-5985).
    appAdvisorSettingsView: 'tunnel',
    appAdvisorSettingsPatch: 'tunnel',
    appAdvisorSettingsChanged: 'tunnel',
    appAdvisorLoadClaudeMd: 'tunnel',
    appAdvisorSaveClaudeMd: 'tunnel',
    appAdvisorReportWindowUiState: 'tunnel',
    appAdvisorWindowUiStateChanged: 'tunnel',
    // The controlled computer keeps an App Advisor window per controller and
    // asks the controller to show it.
    appAdvisorWindowOpen: 'tunnel',
    appAdvisorWindowEnsure: 'tunnel',
    appAdvisorWindowClose: 'tunnel',
    appAdvisorWindowToggle: 'tunnel',
    appAdvisorWindowGetState: 'tunnel',
    appAdvisorWindowStateChanged: 'tunnel',
    appAdvisorWindowRendererReady: 'tunnel',
    appAdvisorWindowCommand: 'tunnel',
    appAdvisorOpenAgentArtifact: 'tunnel',
    // CAN-7371: a local Orchestrator window opens a draft in this
    // computer's own main window.
    appAdvisorOpenWorkflowDraft: 'blocked',
    appAdvisorWorkflowDraftOpen: 'local',
    // CAN-10626: a local Bot proposal card opens the New Bot setup in this
    // computer's own main window.
    appAdvisorOpenNewBotSetup: 'blocked',
    appAdvisorNewBotSetupOpen: 'local',
    appAdvisorOpenTurnFile: 'tunnel',
    appAdvisorTurnFileClosed: 'tunnel',
    appAdvisorWatchersList: 'tunnel',
    appAdvisorWatchersCompletedList: 'tunnel',
    appAdvisorWatcherDelete: 'tunnel',
    appAdvisorWatcherCreate: 'tunnel',
    appAdvisorWatcherUpdate: 'tunnel',
    appAdvisorWatcherHoldFiring: 'tunnel',
    appAdvisorWatcherReleaseFiring: 'tunnel',
    appAdvisorWatchersChanged: 'tunnel',
    appAdvisorWatcherMessageDelivery: 'tunnel',
    // Main asks one renderer to edit its open pipeline; a controller's
    // renderer would edit and save its own.
    pipelineEditorToolRequest: 'blocked',
    pipelineEditorToolResponse: 'blocked',
    // A workflow chat scope is created in this computer's sealed registry for
    // the owner selected here; a controller's editor resolves its own.
    pipelineEditorResolveWorkflowChatScope: 'blocked',
    // Promoted draft reconciliation checks this computer's sealed registry and
    // local workflow store for the owner selected here.
    pipelineEditorAcknowledgeWorkflowDraftReconciliation: 'blocked',
    automationsList: 'tunnel',
    // A paired desktop controller already reads every schedule through
    // `automationsList`; this narrower projection adds nothing it can't see.
    // Browsers get it only by the hello feature and an exact-shape policy.
    automationsListArchiveImpact: 'tunnel',
    automationsListRuns: 'tunnel',
    automationsCreate: 'tunnel',
    automationsUpdate: 'tunnel',
    automationsDelete: 'tunnel',
    automationsRunNow: 'tunnel',
    // A schedule moves to the cloud from this computer's own Trigger tab,
    // which reads its projects and signed-in account (CAN-6917).
    automationsMoveSchedule: 'blocked',
    automationsCancelRun: 'tunnel',
    automationsGenerateCron: 'tunnel',
    automationsGenerateIfCommand: 'tunnel',
    automationsChanged: 'tunnel',
    automationsSharedList: 'tunnel',
    automationsSharedGet: 'tunnel',
    automationsCuratedList: 'tunnel',
    automationsCuratedGet: 'tunnel',
    automationsSharedCreate: 'tunnel',
    automationsSharedUpdate: 'tunnel',
    automationsSharedDelete: 'tunnel',
    automationsPublicSharePublish: 'tunnel',
    automationsPublicShareRevoke: 'tunnel',
    automationsCapabilityPackageAnalyze: 'tunnel',
    automationsCapabilityPackageCancel: 'tunnel',
    automationsCapabilityPackageCommit: 'tunnel',
    automationsCapabilityPackageReadiness: 'tunnel',
    automationsCapabilityPackageInstall: 'tunnel',
    automationsInstallShared: 'tunnel',
    automationsSharedPipelinePinVerify: 'tunnel',
    automationsSharedPipelinePinResolve: 'tunnel',
    automationsSharedPipelineReviewApprove: 'tunnel',
    externalProjectsDiscover: 'tunnel',
    // Local consent authorizes ongoing rule reads, not remote filesystem access.
    repoRulesScan: 'blocked',
    repoRulesApply: 'blocked',
    repoRulesStatus: 'blocked',
    repoRulesCheck: 'blocked',
    repoRulesPreview: 'blocked',
    editorSetupPresence: 'blocked',
    // Read-only menus and the picker catalog Portal's executor serves; the
    // invocable resolve writes nothing (CAN-5985).
    editorListSlashCommands: 'tunnel',
    editorListInvocables: 'tunnel',
    editorResolveInvocable: 'tunnel',
    pluginCatalogList: 'tunnel',
    externalProjectsImport: 'tunnel',
    externalProjectsPickFolder: 'tunnel',
    externalProjectsReadInvite: 'tunnel',
    externalProjectsAcknowledgeInvite: 'tunnel',
    externalProjectsProviderPresence: 'tunnel',
    externalProjectsImportProgress: 'tunnel',
    workersList: 'tunnel',
    workerCancel: 'tunnel',
    workerRetry: 'tunnel',
    workerStarted: 'tunnel',
    workerUpdated: 'tunnel',
    workerExited: 'tunnel',
    environmentConfigLoad: 'tunnel',
    environmentConfigSave: 'tunnel',
    codeGraphBuildStatusChanged: 'tunnel',
    codeGraphGetWorktreeSummary: 'tunnel',
    codeGraphBuildWorktree: 'tunnel',
    codeGraphSchedulePerformanceBuild: 'tunnel',
    codeGraphGetWorkspaceSummary: 'tunnel',
    codeGraphBuildWorkspace: 'tunnel',
    codeGraphGetGenerationQueue: 'tunnel',
    codeGraphReorderGenerationQueue: 'tunnel',
    codeGraphGenerationQueueChanged: 'tunnel',
    localMemoryRebuild: 'tunnel',
    localMemoryListSnapshots: 'tunnel',
    // Memory sync is the account's consent and a computer's own cloud
    // binding: it is turned on, merged and deleted on that computer, not
    // from another one controlling it (CAN-5188).
    memorySyncGetState: 'blocked',
    memorySyncChanged: 'blocked',
    memorySyncUpdateSettings: 'blocked',
    memorySyncPreviewMerge: 'blocked',
    memorySyncApplyMerge: 'blocked',
    memorySyncReadConflict: 'blocked',
    memorySyncResolveConflict: 'blocked',
    memorySyncListHistory: 'blocked',
    memorySyncRestore: 'blocked',
    memorySyncDeleteFromCloud: 'blocked',
    memorySyncSetProjectMemory: 'blocked',
    workspaceCheckAddFromFolder: 'tunnel',
    chatSetStateScopes: 'tunnel',
    // A remote window's interest reaches the host that publishes to it.
    chatSetInterest: 'tunnel',
    // This computer encodes the `chat:event` pushes it forwards to each
    // window, so a window's reset request resets this computer's encoder.
    chatEventOutputReset: 'local',
    spaceNotificationsGetSnapshot: 'tunnel',
    spaceNotificationsRefresh: 'tunnel',
    spaceNotificationsSet: 'tunnel',
    spaceNotificationsChanged: 'tunnel',
    sidebarItemGroupsList: 'tunnel',
    sidebarItemGroupsCreate: 'tunnel',
    sidebarItemGroupsUpdate: 'tunnel',
    sidebarItemGroupsUngroup: 'tunnel',
    sidebarItemGroupsMoveItem: 'tunnel',
    sidebarItemGroupsMoveGroup: 'tunnel',
    sidebarItemGroupsChanged: 'tunnel',
    // Remote-control plumbing and machine management run on the controller.
    remoteControlGetState: 'local',
    remoteControlStateChanged: 'local',
    remoteControlOpenMachine: 'local',
    remoteControlSetAllowIncoming: 'local',
    remoteControlSetAllowRemoteUpdates: 'local',
    // Consent to web preview is the host user's choice, like updates.
    remoteControlSetAllowWebPreview: 'local',
    // Data sharing is the host user's choice: a controller never changes it.
    remoteControlSetInventorySyncEnabled: 'local',
    remoteControlStartPairing: 'local',
    remoteControlCancelPairing: 'local',
    remoteControlRespondToPairing: 'local',
    remoteControlForgetDevice: 'local',
    remoteControlDisconnectController: 'local',
    remoteControlUpdateHost: 'local',
    remoteControlInvoke: 'local',
    remoteControlSend: 'local',
    remoteControlPush: 'local',
    remoteControlUpload: 'local',
    remoteControlPathPickerRequest: 'local',
    remoteControlPathPickerResolve: 'local',
    remoteControlListDirectory: 'tunnel',
    // The main window's per-computer API (CAN-7761) reaches paired computers
    // from this computer only. Never tunnelled, so a paired computer acting
    // here can't use this computer to reach a third one; main also refuses
    // bridge senders and windows showing another computer.
    remoteControlComputerHold: 'local',
    remoteControlComputerRelease: 'local',
    remoteControlComputerInvoke: 'local',
    remoteControlComputerSend: 'local',
    remoteControlComputerState: 'local',
    remoteControlComputerUpdate: 'local',
    remoteControlComputerProjectFacts: 'local',
    remoteControlComputerEvent: 'local',
    // The pairing window is this computer's own opt-in surface.
    remoteControlOpenPairingWindow: 'local',
    remoteControlClosePairingWindow: 'local',
    remoteControlPairingEvent: 'local',
    // An agent's request to show this computer's own Remote Control dialog.
    remoteControlDialogRequest: 'local',
    // The controlled computer's stable install identifier; controllers
    // (hosted MCP pairing) read it after authorization.
    remoteControlInstallId: 'tunnel',
    // Connect Slack pairs and links this computer as the person sitting at
    // it (CAN-7606); never reachable from a controller or hosted session.
    slackConnectThisComputer: 'local',
    // Its channel-neutral setup, the same way: only the person at this
    // computer sets it up for a channel, never a controller or an agent.
    messagingPrepareThisComputer: 'local',
    // Served by the host session itself to a Slack session (CAN-7604), never
    // through the bridge window; every other controller is refused it.
    appAdvisorSlackTurnStatus: 'tunnel',
    // Its channel-neutral twin (CAN-9004), the same way, to any messaging
    // channel's session.
    appAdvisorMessagingTurnStatus: 'tunnel',
    // A Slack session's relevance check (CAN-9803), the same way: served by
    // the host session itself, Slack sessions only.
    appAdvisorSlackRelevance: 'tunnel',
    // The workflow webhook binding authority's calls, served by the host
    // session itself to a `webhook-workflow` session only, never through the
    // bridge window; every other controller is refused them.
    workflowWebhooksCatalog: 'tunnel',
    workflowWebhooksPublish: 'tunnel',
    workflowWebhooksDisable: 'tunnel',
    workflowWebhooksHealth: 'tunnel',
    workflowWebhooksStart: 'tunnel',
    workflowWebhooksStatus: 'tunnel',
    // The cloud's Bot trigger events (CAN-10221), served by the host session
    // itself to a `bot-triggers` session only, never through the bridge
    // window; every other controller is refused it.
    botTriggersDeliver: 'tunnel',
  };

export const PIPELINE_REMOTE_DISPOSITIONS: RemoteDispositions<
  typeof PIPELINE_CHANNELS
> = {
  LIST: 'tunnel',
  CURATED_LIST: 'tunnel',
  CURATED_GET: 'tunnel',
  CURATED_IMPORT: 'tunnel',
  DISCOVER_PROJECT: 'tunnel',
  GET: 'tunnel',
  // CAN-7409: only the desktop Workflow page shows a workflow's History; no
  // controller shows it yet, so it stays off the remote-control contract.
  HISTORY: 'blocked',
  SAVE: 'tunnel',
  // CAN-5782: no controller shows the Approve for schedules button yet, so
  // the approval stays off the remote-control contract until one does.
  APPROVE_FOR_SCHEDULES: 'blocked',
  DELETE: 'tunnel',
  DUPLICATE: 'tunnel',
  RESOLVE_ACTION: 'tunnel',
  LIST_ACTIONS: 'tunnel',
  EXECUTE: 'tunnel',
  // The controlled computer starts a cloud run, so its web core decides.
  CLOUD_RUNS_AVAILABILITY: 'tunnel',
  RESUME: 'tunnel',
  RESUME_AUTOMATION: 'tunnel',
  RETRY_EXECUTION: 'tunnel',
  RERUN_EXECUTION: 'tunnel',
  CANCEL_EXECUTION: 'tunnel',
  RETRY_MATRIX_JOB: 'tunnel',
  CANCEL_MATRIX_VARIANT: 'tunnel',
  GET_EXECUTION: 'tunnel',
  LIST_EXECUTIONS: 'tunnel',
  LIST_FOR_WORKTREE: 'tunnel',
  LIST_WORKTREE_EXECUTIONS: 'tunnel',
  GET_WORKTREE_EXECUTION: 'tunnel',
  GET_FOR_WORKTREE: 'tunnel',
  SET_EXECUTION_HIDDEN: 'tunnel',
  EXECUTION_EVENT: 'tunnel',
  STEP_OUTPUT_EVENT: 'tunnel',
  READ_STEP_LOG: 'tunnel',
  READ_REPORT_FILE: 'tunnel',
  RESOLVE_PLUGIN_COLLECTIONS: 'tunnel',
  LIST_CAPABILITY_REFS: 'tunnel',
  SAVE_PLUGIN_COLLECTION_PREFERENCES: 'tunnel',
  LOAD_MODEL_ALIAS_PREFERENCES: 'tunnel',
  SAVE_MODEL_ALIAS_PREFERENCES: 'tunnel',
  SHARED_LIST: 'tunnel',
  SHARED_GET: 'tunnel',
  SHARED_CREATE: 'tunnel',
  ANALYZE_PACKAGE: 'tunnel',
  CANCEL_PACKAGE_ANALYSIS: 'tunnel',
  SHARED_CREATE_PACKAGED: 'tunnel',
  PACKAGE_PROGRESS: 'tunnel',
  PACKAGE_READINESS: 'tunnel',
  PACKAGE_INSTALLS_LIST: 'tunnel',
  INSTALL_PACKAGE_SHARE: 'tunnel',
  SHARED_UPDATE_IMPACT: 'tunnel',
  SHARED_UPDATE: 'tunnel',
  SHARED_DELETE: 'tunnel',
  SHARED_PUBLIC_PUBLISH: 'tunnel',
  SHARED_PUBLIC_REVOKE: 'tunnel',
  SHARED_ORGANIZATIONS_LIST: 'tunnel',
  SHARED_TEAMS_LIST: 'tunnel',
  PIPELINE_QUEUE_EVENT: 'tunnel',
  LIST_QUEUED_EXECUTIONS: 'tunnel',
  CANCEL_QUEUED_EXECUTION: 'tunnel',
  RUN_ADVISOR: 'tunnel',
  GET_ADVISOR: 'tunnel',
  LIST_ADVISORS: 'tunnel',
  ADVISOR_EVENT: 'tunnel',
};

export const MCP_SERVER_REMOTE_DISPOSITIONS: RemoteDispositions<
  typeof MCP_SERVER_CHANNELS
> = {
  LIST_ACCOUNT_CONNECTIONS: 'tunnel',
  START_ACCOUNT: 'tunnel',
  GET_ACCOUNT: 'tunnel',
  UPDATE_ACCOUNT: 'tunnel',
  REMOVE_ACCOUNT: 'tunnel',
  REWRITE_REFS: 'tunnel',
  DISCONNECT_ACCOUNT: 'tunnel',
  SET_ACCOUNT_TOOLS: 'tunnel',
  LIST_ACCOUNT_UPSTREAM_TOOLS: 'tunnel',
  AWAIT_ACCOUNT: 'tunnel',
  // "All projects" saves its claim over the relay, which a controlling window
  // can't use: its Projects editor offers no "All projects" (CAN-8553).
  READ_SCOPE_PROJECTS: 'blocked',
  EXCLUDE_SCOPE_CLAIM_PROJECTS: 'blocked',
  LOAD_INDEX: 'tunnel',
  LOAD_SERVER: 'tunnel',
  SAVE_SERVER: 'tunnel',
  DELETE_SERVER: 'tunnel',
  // No desktop-to-desktop negotiation for stronger repair semantics.
  REMOVAL_CANDIDATES: 'blocked',
  INSPECT_REMOVAL: 'blocked',
  FORCE_REMOVAL: 'blocked',
  CHECK_HEALTH: 'tunnel',
  TEST_CONNECTION: 'tunnel',
  LIST_DETECTED: 'tunnel',
  CANCEL_OAUTH_LOGIN: 'tunnel',
  // CAN-7788: a desktop window's sign-in opens in A's browser, and A sends
  // the redirect back over the session; B keeps the verifier and the tokens.
  // A host without `features.mcpSignIn` is never sent it.
  START_OAUTH_LOGIN: 'tunnel',
  CLEAR_OAUTH_TOKEN: 'tunnel',
  GET_PROXY_STATE: 'tunnel',
  APPLY_PROXY_PORT: 'tunnel',
  PROXY_STATUS: 'tunnel',
  AUTH_CHANGED: 'tunnel',
  LIST_PROVIDER_CONNECTORS: 'tunnel',
  // opens https URL in system browser (mcp-servers.ts:1879)
  OPEN_PROVIDER_CONNECTOR_SETTINGS: 'local',
  LIST_CURATED: 'tunnel',
  REFRESH_CURATED: 'tunnel',
  RESOLVE_REMOTE_IMAGE: 'tunnel',
  LIST_STATUS: 'tunnel',
  GET_TOOLS: 'tunnel',
  // One Add for every harness (CAN-6815); older hosts refuse them.
  INSTALL_FOR_HARNESSES: 'tunnel',
  RETRY_HARNESS_INSTALL: 'tunnel',
};

export const SKILLS_REMOTE_DISPOSITIONS: RemoteDispositions<
  typeof SKILLS_CHANNELS
> = {
  MARKETPLACE_LIST: 'tunnel',
  LOAD: 'tunnel',
  FETCH_AVAILABLE: 'tunnel',
  INSTALL: 'tunnel',
  REMOVE: 'tunnel',
  UPDATE: 'tunnel',
  CHECK_UPDATES: 'tunnel',
  UPDATE_PROGRESS: 'tunnel',
  CHANGED: 'tunnel',
  READ_CONTENT: 'tunnel',
  LIST_FILES: 'tunnel',
  READ_FILE: 'tunnel',
  SAVE_CUSTOM: 'tunnel',
  READ_RAW: 'tunnel',
  WRITE_RAW: 'tunnel',
  SHARED_LIST: 'tunnel',
  SHARED_GET: 'tunnel',
  SHARED_CREATE: 'tunnel',
  SHARED_UPDATE: 'tunnel',
  SHARED_DELETE: 'tunnel',
  SHARED_PUBLISH_PUBLIC: 'tunnel',
  SHARED_REVOKE_PUBLIC: 'tunnel',
  PACKAGE_ANALYZE: 'tunnel',
  PACKAGE_CANCEL_ANALYSIS: 'tunnel',
  PACKAGE_COMMIT: 'tunnel',
  PACKAGE_INSTALL: 'tunnel',
  RECORD_SHARE_ORIGIN: 'tunnel',
  DEPENDENCY_READINESS: 'tunnel',
};

export const PLUGINS_REMOTE_DISPOSITIONS: RemoteDispositions<
  typeof PLUGINS_CHANNELS
> = {
  LOAD: 'tunnel',
  LOAD_CACHE_ONLY: 'tunnel',
  RESOLVE_PORTABLE_REFS: 'tunnel',
  RESOLVE_PORTABLE_ENABLE_REF: 'tunnel',
  REFRESH: 'tunnel',
  ADD: 'tunnel',
  UPDATE: 'tunnel',
  REMOVE: 'tunnel',
  OPERATION_PROGRESS: 'tunnel',
  READ_COMPONENT: 'tunnel',
  PREVIEW_MANIFEST: 'blocked',
  INSTALL_PLUGIN: 'tunnel',
  INSTALL_BUILT_IN_PLUGIN: 'tunnel',
  PREPARE_CODEX_COMPATIBILITY: 'tunnel',
  SET_CODEX_COMPAT_DISABLED: 'tunnel',
  // One Add for every harness (CAN-6816); older hosts refuse them.
  INSTALL_FOR_HARNESSES: 'tunnel',
  RETRY_HARNESS_INSTALL: 'tunnel',
  SHARED_LIST: 'tunnel',
  SHARED_GET: 'tunnel',
  SHARED_CREATE: 'tunnel',
  SHARED_UPDATE: 'tunnel',
  SHARED_DELETE: 'tunnel',
  SHARED_PUBLIC_PUBLISH: 'tunnel',
  SHARED_PUBLIC_REVOKE: 'tunnel',
  SHARED_REFERENCE_ANALYZE: 'tunnel',
};

export const COLLECTIONS_REMOTE_DISPOSITIONS: RemoteDispositions<
  typeof COLLECTIONS_CHANNELS
> = {
  LOAD_INDEX: 'tunnel',
  LOAD_COLLECTION: 'tunnel',
  SAVE_COLLECTION: 'tunnel',
  DUPLICATE_COLLECTION: 'tunnel',
  APPLY_SHARED_UPDATE: 'tunnel',
  DELETE_COLLECTION: 'tunnel',
  SHARED_LIST: 'tunnel',
  SHARED_GET: 'tunnel',
  SHARED_CREATE: 'tunnel',
  SHARED_UPDATE: 'tunnel',
  SHARED_DELETE: 'tunnel',
  SHARED_PUBLIC_PUBLISH: 'tunnel',
  SHARED_PUBLIC_REVOKE: 'tunnel',
  PACKAGE_ANALYZE: 'tunnel',
  PACKAGE_CANCEL_ANALYSIS: 'tunnel',
  PACKAGE_COMMIT: 'tunnel',
  IMPORT_READINESS: 'tunnel',
  PACKAGE_INSTALL: 'tunnel',
};

export const INVOCABLE_INVENTORY_REMOTE_DISPOSITIONS: RemoteDispositions<
  typeof INVOCABLE_INVENTORY_CHANNELS
> = {
  LOAD: 'tunnel',
  REFRESH: 'tunnel',
  RESOLVE: 'tunnel',
  CHANGED: 'tunnel',
};

export const INSTALLED_ITEM_REMOTE_DISPOSITIONS: RemoteDispositions<
  typeof INSTALLED_ITEM_CHANNELS
> = {
  LIST_STATUS: 'tunnel',
  SET_STATUS: 'tunnel',
  UNINSTALL: 'tunnel',
  CHANGED: 'tunnel',
};

export const SKILL_SHARE_NUDGE_REMOTE_DISPOSITIONS: RemoteDispositions<
  typeof SKILL_SHARE_NUDGE_CHANNELS
> = {
  getPending: 'tunnel',
  resolve: 'tunnel',
  changed: 'tunnel',
};

// Repeat-task skill suggestions (CAN-385) are desktop-only for now: the
// banner and modal are not mounted on Remote Control, and blocking keeps
// prompt excerpts off the tunnel.
export const SKILL_SUGGESTION_REMOTE_DISPOSITIONS: RemoteDispositions<
  typeof SKILL_SUGGESTION_CHANNELS
> = {
  getPending: 'blocked',
  list: 'blocked',
  resolve: 'blocked',
  changed: 'blocked',
};

function addCatalog<Catalog extends Record<string, string>>(
  target: Map<string, RemoteChannelDisposition>,
  catalog: Catalog,
  dispositions: RemoteDispositions<Catalog>,
): void {
  for (const key of Object.keys(catalog)) {
    const channel = catalog[key];
    const disposition = dispositions[key];
    if (channel === undefined || disposition === undefined) continue;
    target.set(channel, disposition);
  }
}

function buildChannelDispositions(): ReadonlyMap<
  string,
  RemoteChannelDisposition
> {
  const map = new Map<string, RemoteChannelDisposition>();
  addCatalog(map, IPC_CHANNELS, IPC_REMOTE_DISPOSITIONS);
  addCatalog(map, PIPELINE_CHANNELS, PIPELINE_REMOTE_DISPOSITIONS);
  addCatalog(map, MCP_SERVER_CHANNELS, MCP_SERVER_REMOTE_DISPOSITIONS);
  addCatalog(map, SKILLS_CHANNELS, SKILLS_REMOTE_DISPOSITIONS);
  addCatalog(map, PLUGINS_CHANNELS, PLUGINS_REMOTE_DISPOSITIONS);
  addCatalog(map, COLLECTIONS_CHANNELS, COLLECTIONS_REMOTE_DISPOSITIONS);
  addCatalog(
    map,
    INVOCABLE_INVENTORY_CHANNELS,
    INVOCABLE_INVENTORY_REMOTE_DISPOSITIONS,
  );
  addCatalog(map, INSTALLED_ITEM_CHANNELS, INSTALLED_ITEM_REMOTE_DISPOSITIONS);
  addCatalog(
    map,
    SKILL_SHARE_NUDGE_CHANNELS,
    SKILL_SHARE_NUDGE_REMOTE_DISPOSITIONS,
  );
  addCatalog(
    map,
    SKILL_SUGGESTION_CHANNELS,
    SKILL_SUGGESTION_REMOTE_DISPOSITIONS,
  );
  return map;
}

let channelDispositions: ReadonlyMap<string, RemoteChannelDisposition> | null =
  null;

/** Every classified channel and its disposition. */
export function getRemoteChannelDispositions(): ReadonlyMap<
  string,
  RemoteChannelDisposition
> {
  channelDispositions ??= buildChannelDispositions();
  return channelDispositions;
}

/** Disposition for a channel; unclassified channels are blocked. */
export function getRemoteChannelDisposition(
  channel: string,
): RemoteChannelDisposition {
  return getRemoteChannelDispositions().get(channel) ?? 'blocked';
}
