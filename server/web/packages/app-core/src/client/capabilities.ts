export type FileSystemAccessLevel = 'none' | 'read' | 'read-write';

export type SettingsScope = 'full' | 'api-keys-only';

export type PipelineCapability = 'execute' | 'crud-only' | 'read-only';

export type RoutingMode = 'in-memory' | 'url';

export type WorkspaceCreationCapability = false | 'remote-clone' | 'full';

export type WorkspaceSettingsCapability = false | 'details' | 'full';

export type WorktreeRemovalCapability = false | 'archive' | 'delete';

export interface CanopyCapabilities {
  readonly mcpRemoval?: boolean;
  readonly mcpRemovalForce?: boolean;
  readonly workflowsPanel?: boolean;
  readonly recommendedConnectors?: boolean;
  readonly standaloneChatArchive?: boolean;
  readonly workEntryAutoDelete?: 'manage';
  readonly feedbackReports?: boolean;
  readonly feedbackDiagnostics?: boolean;
  readonly workspaceRecovery?: boolean;
  readonly sharedMultiRepo?: boolean;
  readonly marketplaceSources?: boolean;
  readonly marketplaceSourceAdd?: boolean;
  readonly marketplaceSourcePluginInstall?: boolean;
  readonly cloudCapabilityLinks?: boolean;
  readonly cloudReachBack?: boolean;
  readonly embeddedOAuthBrowser?: boolean;
  readonly inAppBrowserPanel?: boolean;
  readonly providerQuotas?: boolean;
  readonly harnessSetup?: boolean;
  readonly cloneJobs?: boolean;
  readonly installedItemStatus?: boolean;
  readonly installedItemUninstall?: boolean;
  readonly marketplacePluginInstall?: boolean;
  readonly officialCodexPluginAdd?: boolean;
  readonly subscriptionProviders?: boolean;
  readonly providerApiKeys?: boolean;
  readonly repoRulesImport?: boolean;
  readonly scriptActions?: boolean;
  readonly scriptActionsShellAliases?: boolean;
  readonly onboardingTips?: boolean;
  readonly suggestions?: boolean;
  readonly claudeModAdmission?: boolean;
  readonly claudeModSurface?: boolean;
  readonly chatWorkflows?: {
    readonly planMode?: boolean;
    readonly planReview?: boolean;
    readonly atomicPlanApproval?: boolean;
    readonly revisionRequiresProposal?: boolean;
    readonly antigravityPlanApproval?: boolean;
    readonly deferredCapabilities?: boolean;
    readonly independentFork?: boolean;
    readonly interruptedTurnResume?: boolean;
  };
  readonly sidebarActivityMode?: boolean;
  readonly searchPalette?: {
    readonly actions?: boolean;
    readonly workflows?: boolean;
    readonly content?: boolean;
  };
  readonly chatDrafts?: boolean;
  readonly chatApprovalMode?: boolean;
  readonly chatApprovalModeReadOnly?: boolean;
  readonly chatApprovalRespond?: boolean;
  readonly chatQuestionAnswer?: boolean;
  readonly chatQuestionDismiss?: boolean;
  readonly chatSecretAnswers?: boolean;
  readonly chatModelChange?: boolean;
  readonly chatSend?: boolean;
  readonly chatTabCreation?: boolean;
  readonly chatTabManagement?: boolean;
  readonly chatQueueCancel?: boolean;
  readonly chatThinkingLevel?: boolean;
  readonly chatFastMode?: boolean;
  readonly chatTabFork?: boolean;
  readonly chatTaskFork?: boolean;
  readonly chatRootTabLifecycle?: boolean;
  readonly chatPluginSelections?: boolean;
  readonly chatQueueEdits?: boolean;
  readonly chatQueueRunNow?: boolean;
  readonly chatQueueSteerAndMove?: boolean;
  readonly chatDeliveryActions?: boolean;
  readonly chatDeliveryEditTokens?: boolean;
  readonly chatResetToPoint?: boolean;
  readonly chatFileMentions?: boolean;
  readonly chatInvocableCatalog?: boolean;
  readonly chatInterfaceModes?: boolean;
  readonly chatContextUsage?: boolean;
  readonly chatSessionTransfer?: boolean;
  readonly chatTranscriptSearch?: boolean;
  readonly chatReadState?: boolean;
  readonly chatArchives?: boolean;
  readonly taskSummary?: boolean;
  readonly githubConnection?: boolean;
  readonly inlineCheckout?: boolean;
  readonly desktopDownload?: boolean;
  readonly planProposalReview?: boolean;
  readonly chatFailureRetry?: boolean;
  readonly externalAgents?: boolean;
  readonly accountOrganizationSettings?: boolean;
  readonly reviewApprovalReadiness?: boolean;
  readonly localExecution: boolean;
  readonly terminalPty: boolean;
  readonly terminalRename?: boolean;
  readonly terminalHistoryRefresh?: boolean;
  readonly fileSystemAccess: FileSystemAccessLevel;
  readonly voice: boolean;
  readonly voiceFeatures?: boolean;
  readonly voiceMode?: boolean;
  readonly voiceCalls?: boolean;
  readonly settingsScope: SettingsScope;
  readonly pipelines: PipelineCapability;
  readonly pipelineCloudRuns?: boolean;
  readonly routing: RoutingMode;
  readonly overviewNotifications: boolean;
  readonly panelLayoutControls?: boolean;
  readonly chatAttachments?: boolean;
  readonly appAdvisorChats?: boolean;
  readonly bots?: boolean;
  readonly worktreeActivityRows?: boolean;
  readonly archivedWorkEntries?: boolean;
  readonly standaloneChatCreate?: boolean;
  readonly chatCreateTabSettings?: boolean;
  readonly deferredPluginPolicy?: boolean;
  readonly chatDeliverables?: boolean;
  readonly cloudWorkspaceFileWrite?: boolean;
  readonly chatVisuals?: boolean;
  readonly watchedGitHubItems?: boolean;
  readonly chatWatchers?: boolean;
  readonly imageClipboard?: boolean;
  readonly nativeWorktreeOpen?: boolean;
  readonly marketplaceOwnedAutomationShares?: boolean;
  readonly marketplaceOwnedShares?: boolean;
  readonly marketplaceSharedCollectionEdit?: boolean;
  readonly customSkillEdit?: boolean;
  readonly automations?: boolean;
  readonly watchers?: boolean;
  readonly workflowManagement?: boolean;
  readonly workspaceCreation?: WorkspaceCreationCapability;
  readonly workspaceReordering?: boolean;
  readonly worktreeReordering?: boolean;
  readonly worktreeCreation?: boolean;
  readonly worktreeBranching?: boolean;
  readonly worktreeBaseBranch?: boolean;
  readonly worktreeMetadata?: boolean;
  readonly worktreeIdPresentation?: 'id-and-branch' | 'branch';
  readonly activitySectionIds?: readonly string[];
  readonly wholeWorktreeDiff?: boolean;
  readonly worktreePinning?: boolean;
  readonly workspaceMoveToOrganization?: boolean;
  readonly itemGrouping?: boolean;
  readonly workspaceContents?: false;
  readonly workspaceSettings?: WorkspaceSettingsCapability;
  readonly workspaceRemoval?: false | 'archive' | 'delete';
  readonly worktreeRemoval?: WorktreeRemovalCapability;
  readonly worktreeRetention?: 'archive-or-delete';
  readonly workspaceArchiveRetention?: boolean;
  readonly worktreeRemovalCopy?: 'saved-changes';
  readonly workspaceRetention?: 'archive-or-delete';
  readonly turnFeedback?: boolean;
  readonly sourceRepositoryStar?: boolean;
  readonly installUpdateEmails?: boolean;
  readonly artifactShareEmails?: boolean;
  readonly worktreeSplitPr?: boolean;
  readonly liveShareOwner?: boolean;
  readonly worktreePrAgentHelpers?: boolean;
  readonly worktreeBranchGrouping?: boolean;
  readonly worktreeRepositoryAttachment?: boolean;
  readonly orgProjects?: boolean;
  readonly delegationStop?: boolean;
  readonly delegationMessaging?: boolean;
  readonly delegationWorktreeDetails?: boolean;
  readonly delegationTranscriptReads?: boolean;
  readonly chatWorkflowRuns?: boolean;
  readonly slackInterestTerms?: boolean;
  readonly chatWorkflowAgentTranscripts?: boolean;
  readonly subagentPanels?: boolean;
  readonly delegationBlockReads?: boolean;
  readonly delegationLifetimeStatusReads?: boolean;
  readonly delegationLifetimeLimitExtension?: boolean;
  readonly delegationLifetimeStatusGated?: boolean;
  readonly primaryContentReads?: boolean;
  readonly nativeSubagentInterrupt?: boolean;
  readonly ledger?: boolean;
  readonly ledgerLiveAgentStates?: boolean;
  readonly ledgerFeed?: boolean;
  readonly ledgerLocal?: boolean;
  readonly costInsights?: boolean;
  readonly sessionBreakdown?: boolean;
  readonly referencePreviews?: boolean;
  readonly backgroundTaskStop?: boolean;
  readonly lifecycleJournalQuarantine?: boolean;
  readonly worktreeDiscard?: boolean;
  readonly worktreeRecovery?: boolean;
  readonly worktreeRecoveryResolution?: boolean;
  readonly worktreeRecoverySetAside?: boolean;
  readonly worktreeRecoveryReads?: boolean;
  readonly projectDeletionDiscard?: boolean;
  readonly personalOrganizationUpgrade?: boolean;
  readonly organizationInvites?: boolean;
  readonly personalProjectConversion?: boolean;
  readonly skillSuggestions?: boolean;
  readonly remoteImages?: boolean;
  readonly agentVisualRemoteAssets?: boolean;
  readonly cloudAccount?: boolean;
  readonly telemetrySharing?: boolean;
  readonly sharedArtifacts?: {
    readonly create: boolean;
    readonly view: boolean;
    readonly live?: boolean;
    readonly rename?: boolean;
  };
}

export function allowsRemoteImages(
  capabilities: Pick<CanopyCapabilities, 'remoteImages'>,
): boolean {
  return capabilities.remoteImages !== false;
}

export function allowsAgentVisualRemoteAssets(
  capabilities: Pick<CanopyCapabilities, 'agentVisualRemoteAssets'>,
): boolean {
  return capabilities.agentVisualRemoteAssets !== false;
}

export function allowsTelemetrySharing(
  capabilities: Pick<CanopyCapabilities, 'telemetrySharing'>,
): boolean {
  return capabilities.telemetrySharing !== false;
}

export function offersQueuedRunNow(
  capabilities: Pick<CanopyCapabilities, 'chatQueueEdits' | 'chatQueueRunNow'>,
): boolean {
  return (capabilities.chatQueueRunNow ?? capabilities.chatQueueEdits) === true;
}

export function allowsCloudAccount(
  capabilities: Pick<CanopyCapabilities, 'cloudAccount'>,
): boolean {
  return capabilities.cloudAccount !== false;
}
