import type {
  ArchiveScheduleTarget,
  ArchiveScheduleImpact,
  ArchiveScheduleMakeYoursResult,
} from '@canopy/protocol/automations';
import type {
  McpRemovalCandidatesResult,
  InspectMcpRemovalRequest,
  InspectMcpRemovalResult,
  ForceMcpRemovalRequest,
  ForceMcpRemovalWindowResult,
} from '@canopy/protocol/mcp-removal';
import type {
  SecretRequestSettleParams,
  SecretRequestSettleResult,
} from '@canopy/protocol/remote-control';
import type { BotsClient } from './bots-client';
import type { ChatWorkflowRunClient } from './workflow-runs-client';
import type { SlackInterestTermsClient } from './slack-interest-terms-client';
import type { RecommendedConnectorsClient } from './recommended-connectors-client';
import type { WorkflowsPanelClient } from './workflows-panel-client';
import type { OrchestratorSettingsDraftClient } from './orchestrator-settings';
import type {
  WorktreeRecoveryListParams,
  WorktreeRecoveryListResult,
  WorktreeRecoveryResolveParams,
  WorktreeRecoveryResolveResult,
  WorktreeRecoveryFinishParams,
  WorktreeRecoveryFinishResult,
  WorktreeRecoverySetAsideParams,
  WorktreeRecoverySetAsideResult,
  CatalogInvocableRow,
  CatalogInvocablesListParams,
  CoreChatVisualReadResult,
  CoreChatVisualReference,
} from '@canopy/protocol/canopy-core';
import type {
  WorkEntryAutoDeleteWorkspaceSnapshot,
  WorkEntryAutoDeleteDisarmRequest,
  WorkEntryAutoDeleteResolveBranchRequest,
} from '@canopy/protocol';
import type { FeedbackReportClient } from '@canopy/protocol/feedback-report';
import type { ProviderKeysClient } from './provider-keys-client';
import type { SharedArtifactsClient } from './shared-artifacts-client';
import type { HarnessSetupClient } from './harness-setup-client';
import type {
  VoiceCallChannelClient,
  VoiceFeaturesClient,
  VoiceModeClient,
} from './voice-features-client';
import type { SharedMultiRepoClient } from './shared-multi-repo-client';
import type {
  OnboardingTipsCommandMap,
  OnboardingTipsQueryMap,
} from '@canopy/protocol/onboarding-tips';
import type {
  SuggestionsCommandMap,
  SuggestionsQueryMap,
} from '@canopy/protocol/suggestions';
import type {
  ClaudeModsCommandMap,
  ClaudeModsQueryMap,
} from '@canopy/protocol/claude-mods';
import type {
  RepoRulesScanRequest,
  RepoRulesScanResponse,
  RepoRulesApplyRequest,
  RepoRulesApplyResponse,
  RepoRulesCheckResponse,
  RepoRulesStatus,
  RepoRulesPreviewRequest,
  RepoRulesPreviewResponse,
  EditorSetupPresence,
} from '@canopy/protocol/repo-rules';
import type {
  SidebarItemGroup,
  SidebarItemGroupScope,
  SidebarItemGroupCreateRequest,
  SidebarItemGroupUpdateRequest,
  SidebarItemGroupMoveItemRequest,
  SidebarItemGroupMoveRequest,
} from '@canopy/protocol/sidebar';
import type {
  RemoteControlChatTabPluginSelections,
  RemoteControlWorktreeBranchesListPayload,
  RemoteControlWorktreeBranchesListResult,
  RemoteControlChatInputDeliveryPayload,
  RemoteControlChatQueueMovePayload,
  RemoteControlProviderUsageProjection,
  RemoteControlProviderUsageRefreshPayload,
} from '@canopy/protocol/remote-control/shell';
import type {
  LifecycleJournalInspection,
  LifecycleJournalQuarantineRequest,
  LifecycleJournalQuarantineResult,
} from '@canopy/protocol/remote-control/shell/lifecycle-journal';
import type {
  RemoteControlProjectDeletionDiscardDescribePayload,
  ProjectDeletionDiscardDescription,
} from '@canopy/protocol/remote-control/shell/project-deletion-discard';
import type {
  RemoteControlWorktreeDiscardDescribePayload,
  RemoteControlWorktreeDiscardPayload,
  WorktreeDiscardDescription,
  WorktreeDiscardResult,
  WorktreeArchiveResult,
  WorktreeRemovalOutcome,
} from '@canopy/protocol/remote-control/shell/worktree-discard';
import type {
  ManagedDelegationExtendLifetimeLimitResult,
  ManagedDelegationLifetimeStatus,
} from '@canopy/protocol/delegation';
import type {
  LoadWorktreeTerminalStateRequest,
  LoadWorktreeTerminalStateResponse,
  SaveWorktreeTerminalStateRequest,
  TerminalAttachRequest,
  TerminalAttachResponse,
  TerminalKillRequest,
  TerminalResizeRequest,
  TerminalRestoreRequest,
  TerminalSession,
  TerminalSpawnRequest,
  TerminalWriteDisposition,
  TerminalWriteRequest,
} from '@canopy/protocol/terminal';
import type {
  OrgProjectCatalogSnapshot,
  OrgProjectPreference,
  OrgProjectSetupProgress,
  OrgRepositoryOwnerLookup,
} from '@canopy/protocol/org-projects';
import type { PortableCloneJob } from '@canopy/protocol/clone-jobs';
import type {
  InstalledItemMutationResult,
  InstalledItemSnapshot,
  ListInstalledItemStatusRequest,
  SetInstalledItemStatusRequest,
  UninstallInstalledItemRequest,
} from '@canopy/protocol/installed-items';
import type {
  RemoteInstalledPlugin,
  RemotePluginInstallProvider,
  RemotePluginProviderOutcomes,
} from '@canopy/protocol/plugins/remote-install';
import type {
  WorkspaceContext,
  WorkspaceContextState,
} from '@canopy/protocol/workspace-context';
import type {
  OrganizationInviteResult,
  OrganizationInviteStatus,
  PersonalOrganizationPromotionOutcome,
  PersonalProject,
  PersonalProjectConversionRequest,
  PersonalProjectStatusRequest,
  PersonalProjectOperation,
  SendOrganizationInviteRequest,
  UpgradePersonalOrganizationRequest,
} from '@canopy/protocol/organizations';
import type {
  TurnFeedbackDetailRequest,
  TurnFeedbackListResponse,
  TurnFeedbackRateRequest,
} from '@canopy/protocol/turn-feedback';
import type {
  ArtifactShareEmailPreference,
  ArtifactShareEmailPreferenceState,
  InstallUpdateEmailPreference,
} from '@canopy/protocol/account-notifications';
import type { BotId } from '@canopy/protocol/chat-targets';
import type { StarSourceRepositoryResult } from '@canopy/protocol/onboarding';
import type {
  GitHubOriginRepository,
  GitHubPreviewResult,
  GitHubPreviewScope,
  GitHubPreviewTarget,
  GitHubReferenceOrigin,
  LinearIssuePreviewRequest,
  LinearIssuePreviewResult,
  LinearPreviewScope,
  IssueKeyPrefixesRequest,
  IssueKeyPrefixesResult,
  IssuePreviewResult,
  LinearTeamKeysResult,
  TrackerIssueReferenceRequest,
} from '@canopy/protocol/reference-previews';
import type {
  RemoteControlChatHistoryChunk,
  RemoteControlChatHistoryRequest,
  RemoteControlAppAdvisorChatSummary,
  RemoteControlAppAdvisorWorkEntry,
  RemoteControlEntityEnvelope,
  RemoteControlChatCloudAttachmentRef,
  RemoteControlAppAdvisorSettings,
  RemoteControlAppAdvisorSettingsSavePayload,
  RemoteControlChatThinkingLevel,
  RemoteControlChatQueueEntryPayload,
  RemoteControlChatQueueEditPayload,
  RemoteControlChatQueueSetEditLockPayload,
  RemoteControlDiffPayload,
  RemoteControlDiffReadPayload,
  RemoteControlDirectoryListing,
  RemoteControlFileDirectoryPayload,
  RemoteControlFileLinkResolvePayload,
  RemoteControlFileLinkResolution,
  RemoteControlFilePreview,
  RemoteControlFileReadPayload,
  RemoteControlFileRoot,
  RemoteControlFileRootsPayload,
  RemoteControlFileSavePayload,
  RemoteControlFileIndexPayload,
  RemoteControlFileIndex,
  RemoteControlFileCreatePayload,
  RemoteControlFileMkdirPayload,
  RemoteControlFileRenamePayload,
  RemoteControlFileDeletePayload,
  RemoteControlFileMutationResult,
  RemoteControlHookCancelPayload,
  RemoteControlHookRunPayload,
  RemoteControlPipelineCancelPayload,
  RemoteControlPipelineRunPayload,
  RemoteControlPlanDetail,
  RemoteControlPlanGetPayload,
  RemoteControlPlanUpdatePayload,
  RemoteControlPrActionPayload,
  RemoteControlPrCreatePayload,
  RemoteControlPrRefreshPayload,
  RemoteControlScriptCancelPayload,
  RemoteControlScriptRunPayload,
  RemoteControlSetSectionOrderPayload,
  RemoteControlWorkspaceClaudeMdGetPayload,
  RemoteControlWorkspaceClaudeMdSavePayload,
  RemoteControlWorkspaceCreatePayload,
  RemoteControlWorkspaceDeletePayload,
  RemoteControlWorkspaceReorderPayload,
  RemoteControlWorkspaceScriptsGetPayload,
  RemoteControlWorkspaceScriptsSavePayload,
  RemoteControlWorkspaceUpdatePayload,
  RemoteControlWorktreeArchivePayload,
  RemoteControlWorktreeCreatePayload,
  RemoteControlWorktreeReorderPayload,
  RemoteControlWorktreeUpdatePayload,
} from '@canopy/protocol/remote-control/shell';
import type {
  ScriptActionsCommandMap,
  ScriptActionsQueryMap,
} from '@canopy/protocol/script-actions';
import type {
  ChatRecoveryCommandMap,
  ChatRecoveryQueryMap,
} from './chat-recovery-client';
import type {
  DomainEventMap,
  DomainEventName,
  SubscriptionFilter,
  Unsubscribe,
} from '../events/domain-events';
import type { SessionViewModel } from '../view-model';
import type { CanopyCapabilities } from './capabilities';
import type { BillingClient, CreditsHandoffClient } from './billing-client';
import type { ReviewApprovalsClient } from './review-approvals-client';
import type { TranscriptReadClient } from '../transcripts';
import type { ExternalAgentsClient } from './external-agents-client';
import type { MarketplaceSourcesClient } from './marketplace-sources-client';
import type { AccountOrganizationSettingsClient } from '../settings/settings-client';
import type { ShellCommandMap, ShellQueryMap } from './shell-commands';

export type { StarSourceRepositoryResult };

export interface SessionSnapshotArgs {
  readonly includeChatSummaries?: boolean;
  readonly workspaceLocalId?: string;
  readonly worktreeLocalId?: string;
  readonly standaloneChatLocalId?: string;
  readonly noticesOnly?: boolean;
  readonly compactChats?: boolean;
}

export interface ChatAttachmentUploadArgs {
  readonly workspaceLocalId: string;
  readonly worktreeLocalId?: string;
  readonly chatId: string;
  readonly fileName: string;
  readonly mediaType: string;
  readonly bytes: Uint8Array;
  readonly contentSha256: string;
  readonly signal?: AbortSignal;
}

export interface CatalogInvocablesList {
  readonly rows: readonly CatalogInvocableRow[];
  readonly defaultPluginSelections?: RemoteControlChatTabPluginSelections | null;
}

export interface ChatAttachmentDeleteArgs {
  readonly workspaceLocalId: string;
  readonly chatId: string;
  readonly attachmentId: string;
}

export interface ChatReadVisualArgs {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly messageId: string;
  readonly toolUseId: string;
  readonly reference: Readonly<Omit<CoreChatVisualReference, 'heights'>> & {
    readonly heights?: ReadonlyArray<readonly [number, number]>;
  };
  readonly offset: number;
  readonly limit: number;
  readonly archivedContainerId?: string;
}

export type ChatSecretRequestSettleArgs = SecretRequestSettleParams & {
  readonly workspaceLocalId: string;
};

export interface TerminalListArgs {
  readonly projectId?: string;
  readonly worktreeId?: string;
}

export type TerminalShellSpawnArgs = Omit<
  TerminalSpawnRequest,
  'managedCommand'
>;

export interface QueryMap
  extends
    ChatRecoveryQueryMap,
    ScriptActionsQueryMap,
    OnboardingTipsQueryMap,
    SuggestionsQueryMap,
    ClaudeModsQueryMap,
    ShellQueryMap {
  'worktree.baseBranches': {
    args: RemoteControlWorktreeBranchesListPayload;
    result: RemoteControlWorktreeBranchesListResult;
  };
  'catalog.invocables.list': {
    args: {
      readonly workspaceLocalId: string;
      readonly params: CatalogInvocablesListParams;
    };
    result: CatalogInvocablesList;
  };
  'delegation.lifetimeStatus': {
    args: { readonly projectId: string; readonly worktreeId: string };
    result: ManagedDelegationLifetimeStatus;
  };
  'repoRules.scan': {
    args: RepoRulesScanRequest;
    result: RepoRulesScanResponse;
  };
  'repoRules.status': {
    args: { workspaceId: string };
    result: RepoRulesStatus;
  };
  'repoRules.check': {
    args: { workspaceId: string };
    result: RepoRulesCheckResponse;
  };
  'repoRules.preview': {
    args: RepoRulesPreviewRequest;
    result: RepoRulesPreviewResponse;
  };
  'editorSetup.presence': {
    args: RepoRulesScanRequest;
    result: EditorSetupPresence;
  };
  'organization.inviteStatus': {
    args: { readonly organizationId: string; readonly email: string };
    result: OrganizationInviteStatus;
  };
  'terminal.list': { args: TerminalListArgs; result: TerminalSession[] };
  'terminal.worktreeState.get': {
    args: LoadWorktreeTerminalStateRequest;
    result: LoadWorktreeTerminalStateResponse;
  };
  'file.index': {
    args: RemoteControlFileIndexPayload;
    result: RemoteControlFileIndex;
  };
  'file.resolveLink': {
    args: RemoteControlFileLinkResolvePayload;
    result: RemoteControlFileLinkResolution | null;
  };
  'session.snapshot': { args: SessionSnapshotArgs; result: SessionViewModel };
  'file.read': {
    args: RemoteControlFileReadPayload;
    result: RemoteControlFilePreview;
  };
  'diff.read': {
    args: RemoteControlDiffReadPayload;
    result: RemoteControlDiffPayload;
  };
  'file.roots': {
    args: RemoteControlFileRootsPayload;
    result: RemoteControlFileRoot[];
  };
  'file.directory': {
    args: RemoteControlFileDirectoryPayload;
    result: RemoteControlDirectoryListing;
  };
  'chat.history': {
    args: RemoteControlChatHistoryRequest;
    result: RemoteControlChatHistoryChunk;
  };
  'chat.readVisual': {
    args: ChatReadVisualArgs;
    result: CoreChatVisualReadResult;
  };
  'plan.get': {
    args: RemoteControlPlanGetPayload;
    result: RemoteControlPlanDetail;
  };
  'chat.getTabSettings': {
    args: { readonly chatId: string };
    result: ChatTabSettings | null;
  };
  'workspace.claudeMd.get': {
    args: RemoteControlWorkspaceClaudeMdGetPayload;
    result: string | null;
  };
  'workspace.scripts.get': {
    args: RemoteControlWorkspaceScriptsGetPayload;
    result: Readonly<Record<string, string>> | null;
  };
  'appAdvisor.settings.get': {
    args: { readonly botId?: BotId };
    result: RemoteControlAppAdvisorSettings | null;
  };
  'appAdvisor.chats': {
    args: { readonly botId?: BotId };
    result: {
      readonly chats: readonly RemoteControlAppAdvisorChatSummary[];
      readonly workEntries?: readonly RemoteControlAppAdvisorWorkEntry[];
    };
  };
  'worktree.activity': {
    args: { readonly projectId: string; readonly worktreeId: string };
    result: { readonly entities: readonly RemoteControlEntityEnvelope[] };
  };
  'turnFeedback.list': {
    args: { readonly clientChatId: string };
    result: TurnFeedbackListResponse;
  };
  'account.installUpdateEmails.get': {
    args: Record<string, never>;
    result: InstallUpdateEmailPreference;
  };
  'account.artifactShareEmails.get': {
    args: Record<string, never>;
    result: ArtifactShareEmailPreferenceState;
  };
  'orgProjects.catalog': {
    args: {
      readonly context: WorkspaceContext;
      readonly refresh?: boolean;
      readonly repositories?: boolean;
    };
    result: OrgProjectCatalogSnapshot;
  };
  'orgProjects.findRepositoryOwner': {
    args: { readonly remoteUrl: string };
    result: OrgRepositoryOwnerLookup;
  };
  'cloneJobs.list': {
    args: Record<string, never>;
    result: readonly PortableCloneJob[];
  };
  'installedItems.listStatus': {
    args: { readonly context?: ListInstalledItemStatusRequest['context'] };
    result: InstalledItemSnapshot;
  };
  'providerUsage.get': {
    args: { readonly workspaceLocalId?: string };
    result: RemoteControlProviderUsageProjection;
  };
  'personalOrganization.projects': {
    args: Record<string, never>;
    result: { readonly projects: readonly PersonalProject[] };
  };
  'personalOrganization.operationStatus': {
    args: PersonalProjectStatusRequest;
    result: PersonalProjectOperation | null;
  };
  'workspaceContext.get': {
    args: Record<string, never>;
    result: WorkspaceContextState;
  };
  'referencePreview.linearScope': {
    args: Record<string, never>;
    result: LinearPreviewScope;
  };
  'referencePreview.linearTeams': {
    args: Record<string, never>;
    result: LinearTeamKeysResult;
  };
  'referencePreview.linearIssue': {
    args: LinearIssuePreviewRequest;
    result: LinearIssuePreviewResult;
  };
  'referencePreview.issue': {
    args: TrackerIssueReferenceRequest;
    result: IssuePreviewResult;
  };
  'referencePreview.issueKeys': {
    args: IssueKeyPrefixesRequest;
    result: IssueKeyPrefixesResult;
  };
  'referencePreview.githubScope': {
    args: Record<string, never>;
    result: GitHubPreviewScope;
  };
  'referencePreview.githubOrigin': {
    args: GitHubReferenceOrigin;
    result: GitHubOriginRepository;
  };
  'referencePreview.github': {
    args: GitHubPreviewTarget;
    result: GitHubPreviewResult;
  };
}

export type QueryName = keyof QueryMap;

export interface ChatTabSettings {
  readonly planMode: boolean;
  readonly proposalMode: 'optional' | 'required';
  readonly thinkingLevel: RemoteControlChatThinkingLevel;
  readonly pendingPlanExit?: Readonly<Record<string, unknown>>;
}

export interface PersistChatTabSettingsArgs {
  readonly chatId: string;
  readonly scope?: 'worktree' | 'standalone' | 'app_advisor';
  readonly workspaceLocalId?: string;
  readonly worktreeLocalId?: string;
  readonly settings: ChatTabSettings;
}

export interface WorkspaceArchiveRetentionArgs {
  readonly workspaceId: string;
  readonly archiveRetentionDays: number;
}

export type WorkspaceCreateResult =
  | {
      readonly status: 'completed';
      readonly workspaceId: string;
      readonly scriptActionsOperationId?: string;
    }
  | { readonly status: 'pending'; readonly commandId?: string };

export type WorktreeCreateResult =
  | {
      readonly status: 'completed';
      readonly worktreeId: string;
      readonly branchName?: string;
      readonly setupPhase?: 'git-pending' | 'git-ready';
    }
  | { readonly status: 'pending' };

export interface WorktreeCreateOptions {
  readonly worktreeId?: string;
  readonly worktreeName?: string;
}

export interface BackgroundTaskStopRequest {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly taskId: string;
}

export type BackgroundTaskStopOutcome =
  | 'stopped'
  | 'already-finished'
  | 'session-ended';

export interface CommandMap
  extends
    ChatRecoveryCommandMap,
    ScriptActionsCommandMap,
    OnboardingTipsCommandMap,
    SuggestionsCommandMap,
    ClaudeModsCommandMap,
    ShellCommandMap {
  'delegation.extendLifetimeLimit': {
    args: { readonly projectId: string; readonly worktreeId: string };
    result: ManagedDelegationExtendLifetimeLimitResult;
  };
  'models.refresh': {
    args: { readonly workspaceLocalId?: string };
    result: void;
  };
  'providerUsage.refresh': {
    args: RemoteControlProviderUsageRefreshPayload & {
      readonly workspaceLocalId?: string;
    };
    result: RemoteControlProviderUsageProjection;
  };
  'cloneJobs.cancel': {
    args: { readonly jobId: string };
    result: void;
  };
  'cloneJobs.dismiss': {
    args: { readonly jobId: string };
    result: void;
  };
  'installedItems.setStatus': {
    args: SetInstalledItemStatusRequest;
    result: InstalledItemMutationResult;
  };
  'installedItems.uninstall': {
    args: UninstallInstalledItemRequest;
    result: InstalledItemMutationResult;
  };
  'plugins.install': {
    args: {
      readonly marketplaceId: string;
      readonly pluginName: string;
      readonly installRefreshToken?: string;
    };
    result: RemoteInstalledPlugin;
  };
  'plugins.installBuiltIn': {
    args: {
      readonly marketplaceId: string;
      readonly pluginName: string;
      readonly providers: readonly RemotePluginInstallProvider[];
    };
    result: {
      readonly plugin: RemoteInstalledPlugin;
      readonly providerOutcomes: RemotePluginProviderOutcomes;
    };
  };
  'repoRules.apply': {
    args: RepoRulesApplyRequest;
    result: RepoRulesApplyResponse;
  };
  'sidebar.itemGroups.create': {
    args: SidebarItemGroupCreateRequest;
    result: SidebarItemGroup;
  };
  'sidebar.itemGroups.update': {
    args: SidebarItemGroupUpdateRequest;
    result: void;
  };
  'sidebar.itemGroups.ungroup': {
    args: { scope: SidebarItemGroupScope; groupId: string };
    result: void;
  };
  'sidebar.itemGroups.moveItem': {
    args: SidebarItemGroupMoveItemRequest;
    result: void;
  };
  'sidebar.itemGroups.moveGroup': {
    args: SidebarItemGroupMoveRequest;
    result: void;
  };
  'terminal.spawn': {
    args: TerminalShellSpawnArgs;
    result: TerminalSession;
  };
  'terminal.attach': {
    args: TerminalAttachRequest;
    result: TerminalAttachResponse;
  };
  'terminal.write': {
    args: TerminalWriteRequest;
    result: TerminalWriteDisposition;
  };
  'terminal.resize': { args: TerminalResizeRequest; result: void };
  'terminal.kill': { args: TerminalKillRequest; result: void };
  'terminal.restore': {
    args: TerminalRestoreRequest;
    result: TerminalSession;
  };
  'terminal.worktreeState.save': {
    args: SaveWorktreeTerminalStateRequest;
    result: void;
  };
  'file.create': {
    args: RemoteControlFileCreatePayload;
    result: RemoteControlFileMutationResult;
  };
  'file.mkdir': {
    args: RemoteControlFileMkdirPayload;
    result: RemoteControlFileMutationResult;
  };
  'file.rename': {
    args: RemoteControlFileRenamePayload;
    result: RemoteControlFileMutationResult;
  };
  'file.delete': {
    args: RemoteControlFileDeletePayload;
    result: RemoteControlFileMutationResult;
  };

  'session.end': { args: Record<string, never>; result: void };
  'chat.persistTabSettings': {
    args: PersistChatTabSettingsArgs;
    result: void;
  };
  'chat.queue.cancel': {
    args: RemoteControlChatQueueEntryPayload;
    result: void;
  };
  'chat.queue.edit': { args: RemoteControlChatQueueEditPayload; result: void };
  'chat.queue.force': {
    args: RemoteControlChatQueueEntryPayload;
    result: void;
  };
  'chat.queue.move': {
    args: RemoteControlChatQueueMovePayload;
    result: void;
  };
  'chat.queue.steer': {
    args: RemoteControlChatQueueEntryPayload;
    result: void;
  };
  'chat.inputDelivery': {
    args: RemoteControlChatInputDeliveryPayload;
    result: void;
  };
  'chat.queue.set_edit_lock': {
    args: RemoteControlChatQueueSetEditLockPayload;
    result: void;
  };
  'file.save': {
    args: RemoteControlFileSavePayload;
    result: RemoteControlFilePreview;
  };
  'activity.setSectionOrder': {
    args: RemoteControlSetSectionOrderPayload;
    result: void;
  };
  'activity.stopBackgroundTask': {
    args: BackgroundTaskStopRequest;
    result: BackgroundTaskStopOutcome;
  };
  'workspace.create': {
    args: RemoteControlWorkspaceCreatePayload;
    result: WorkspaceCreateResult;
  };
  'workspace.update': {
    args: RemoteControlWorkspaceUpdatePayload;
    result: void;
  };
  'workspace.setArchiveRetention': {
    args: WorkspaceArchiveRetentionArgs;
    result: void;
  };
  'workspace.delete': {
    args: RemoteControlWorkspaceDeletePayload;
    result: void;
  };
  'lifecycleJournal.inspect': {
    args: Record<string, never>;
    result: LifecycleJournalInspection;
  };
  'lifecycleJournal.quarantine': {
    args: LifecycleJournalQuarantineRequest;
    result: LifecycleJournalQuarantineResult;
  };
  'worktree.recovery.list': {
    args: WorktreeRecoveryListParams;
    result: WorktreeRecoveryListResult;
  };
  'worktree.recovery.resolve': {
    args: WorktreeRecoveryResolveParams;
    result: WorktreeRecoveryResolveResult;
  };
  'worktree.recovery.finish': {
    args: WorktreeRecoveryFinishParams;
    result: WorktreeRecoveryFinishResult;
  };
  'worktree.recovery.setAside': {
    args: WorktreeRecoverySetAsideParams;
    result: WorktreeRecoverySetAsideResult;
  };
  'worktree.discard.describe': {
    args: RemoteControlWorktreeDiscardDescribePayload;
    result: WorktreeDiscardDescription;
  };
  'worktree.discard': {
    args: RemoteControlWorktreeDiscardPayload;
    result: WorktreeDiscardResult;
  };
  'workspace.delete.discard.describe': {
    args: RemoteControlProjectDeletionDiscardDescribePayload;
    result: ProjectDeletionDiscardDescription;
  };
  'workspace.reorder': {
    args: RemoteControlWorkspaceReorderPayload;
    result: void;
  };
  'worktree.create': {
    args: RemoteControlWorktreeCreatePayload;
    result: WorktreeCreateResult;
  };
  'worktree.update': {
    args: RemoteControlWorktreeUpdatePayload;
    result: void;
  };
  'worktree.archive': {
    args: RemoteControlWorktreeArchivePayload;
    result: WorktreeArchiveResult | WorktreeRemovalOutcome;
  };
  'worktree.reorder': {
    args: RemoteControlWorktreeReorderPayload;
    result: void;
  };
  'workspace.claudeMd.save': {
    args: RemoteControlWorkspaceClaudeMdSavePayload;
    result: void;
  };
  'workspace.scripts.save': {
    args: RemoteControlWorkspaceScriptsSavePayload;
    result: void;
  };
  'appAdvisor.settings.save': {
    args: RemoteControlAppAdvisorSettingsSavePayload & {
      readonly botId?: BotId;
    };
    result: string | undefined;
  };
  'chat.attachments.upload': {
    args: ChatAttachmentUploadArgs;
    result: RemoteControlChatCloudAttachmentRef;
  };
  'chat.attachments.delete': {
    args: ChatAttachmentDeleteArgs;
    result: void;
  };
  'chat.secretRequest.settle': {
    args: ChatSecretRequestSettleArgs;
    result: SecretRequestSettleResult;
  };
  'script.run': { args: RemoteControlScriptRunPayload; result: void };
  'script.cancel': { args: RemoteControlScriptCancelPayload; result: void };
  'hook.run': { args: RemoteControlHookRunPayload; result: void };
  'hook.cancel': { args: RemoteControlHookCancelPayload; result: void };
  'pipeline.run': { args: RemoteControlPipelineRunPayload; result: void };
  'pipeline.cancel': { args: RemoteControlPipelineCancelPayload; result: void };
  'pr.action': { args: RemoteControlPrActionPayload; result: void };
  'pr.create': { args: RemoteControlPrCreatePayload; result: void };
  'pr.refresh': { args: RemoteControlPrRefreshPayload; result: void };
  'plan.update': { args: RemoteControlPlanUpdatePayload; result: void };
  'sourceRepository.star': {
    args: Record<string, never>;
    result: StarSourceRepositoryResult;
  };
  'turnFeedback.rate': {
    args: TurnFeedbackRateRequest & { readonly clientChatId: string };
    result: { readonly feedbackId?: string };
  };
  'turnFeedback.detail': {
    args: TurnFeedbackDetailRequest & {
      readonly clientUserMessageId: string;
      readonly feedbackId?: string;
    };
    result: void;
  };
  'turnFeedback.clear': {
    args: {
      readonly clientUserMessageId: string;
      readonly feedbackId?: string;
    };
    result: void;
  };
  'account.installUpdateEmails.set': {
    args: { readonly enabled: boolean };
    result: InstallUpdateEmailPreference;
  };
  'account.artifactShareEmails.set': {
    args: { readonly enabled: boolean };
    result: ArtifactShareEmailPreference;
  };
  'orgProjects.setPreference': {
    args: {
      readonly projectId: string;
      readonly preference: OrgProjectPreference;
    };
    result: void;
  };
  'orgProjects.setupStart': {
    args: {
      readonly projectId: string;
      readonly destinationRoot?: string;
    };
    result: OrgProjectSetupProgress;
  };
  'orgProjects.setupCancel': {
    args: { readonly projectId: string };
    result: void;
  };
  'personalOrganization.upgrade': {
    args: UpgradePersonalOrganizationRequest;
    result: PersonalOrganizationPromotionOutcome;
  };
  'personalOrganization.convertProjects': {
    args: PersonalProjectConversionRequest;
    result: PersonalProjectOperation;
  };
  'organization.invite': {
    args: {
      readonly organizationId: string;
      readonly invite: SendOrganizationInviteRequest;
    };
    result: OrganizationInviteResult;
  };
  'workspaceContext.set': {
    args: {
      readonly context: WorkspaceContext;
      readonly expectedRevision: number;
    };
    result: WorkspaceContextState;
  };
}

export type CommandName = keyof CommandMap;

export interface CanopyClient {
  readonly archiveScheduleImpact?: {
    supports(projectId: string): boolean;
    list(target: ArchiveScheduleTarget): Promise<ArchiveScheduleImpact[]>;
    openWorkflow?(schedule: ArchiveScheduleImpact): void;
    makeYours?(
      schedules: readonly ArchiveScheduleImpact[],
      target: ArchiveScheduleTarget,
    ): Promise<ArchiveScheduleMakeYoursResult>;
  };
  readonly mcpRemoval?: {
    candidates(): Promise<McpRemovalCandidatesResult>;
    inspect(
      request: InspectMcpRemovalRequest,
    ): Promise<InspectMcpRemovalResult>;
    force(
      request: ForceMcpRemovalRequest,
    ): Promise<ForceMcpRemovalWindowResult>;
  };
  readonly workflowsPanel?: WorkflowsPanelClient;
  readonly recommendedConnectors?: RecommendedConnectorsClient;
  readonly orchestratorSettingsDraft?: OrchestratorSettingsDraftClient;
  readonly autoDeleteAttentionReceipts?: {
    hasShown(incidentId: string): boolean;
    markShown(incidentId: string): void;
  };
  readonly feedback?: FeedbackReportClient;
  openExternalUrl?(url: string): void;
  readonly sharedMultiRepo?: SharedMultiRepoClient;
  readonly marketplaceSources?: MarketplaceSourcesClient;
  readonly billing?: BillingClient;
  readonly creditsHandoff?: CreditsHandoffClient;
  readonly transcripts?: TranscriptReadClient;
  readonly workflowRuns?: ChatWorkflowRunClient;
  readonly slackInterestTerms?: SlackInterestTermsClient;
  readonly externalAgents?: ExternalAgentsClient;
  readonly settings?: AccountOrganizationSettingsClient;
  readonly reviewApprovals?: ReviewApprovalsClient;
  readonly providerKeys?: ProviderKeysClient;
  readonly sharedArtifacts?: SharedArtifactsClient;
  readonly harnessSetup?: HarnessSetupClient;
  readonly voiceFeatures?: VoiceFeaturesClient;
  readonly voiceMode?: VoiceModeClient;
  readonly voiceCalls?: VoiceCallChannelClient;
  readonly bots?: BotsClient;
  readonly capabilities: CanopyCapabilities;

  listWorkEntryAutoDelete?(): Promise<WorkEntryAutoDeleteWorkspaceSnapshot[]>;
  subscribeWorkEntryAutoDelete?(
    listener: (snapshot: WorkEntryAutoDeleteWorkspaceSnapshot) => void,
  ): Unsubscribe;
  disarmWorkEntryAutoDelete?(
    request: WorkEntryAutoDeleteDisarmRequest,
  ): Promise<boolean>;
  resolveWorkEntryAutoDeleteBranch?(
    request: WorkEntryAutoDeleteResolveBranchRequest,
  ): Promise<void>;

  subscribeOnboardingTipsSourceChange?(listener: () => void): Unsubscribe;
  subscribeSuggestionsSourceChange?(listener: () => void): Unsubscribe;

  capabilitiesFor?(localId: string): CanopyCapabilities;

  activateChat?(chatId: string): void;

  query<K extends QueryName>(
    name: K,
    args: QueryMap[K]['args'],
  ): Promise<QueryMap[K]['result']>;

  command<K extends CommandName>(
    name: K,
    args: CommandMap[K]['args'],
  ): Promise<CommandMap[K]['result']>;

  subscribe<K extends DomainEventName>(
    name: K,
    handler: (event: DomainEventMap[K]) => void,
    filter?: SubscriptionFilter,
  ): Unsubscribe;
}

export class OrganizationOperationFailure extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'OrganizationOperationFailure';
  }
}
