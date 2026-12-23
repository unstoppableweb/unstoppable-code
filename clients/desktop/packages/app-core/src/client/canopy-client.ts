import type {
  ArchiveScheduleTarget,
  ArchiveScheduleImpact,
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
  LinearTeamKeysResult,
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

/**
 * Arguments for the `session.snapshot` query: scope the snapshot to a
 * workspace/worktree, or omit both for the top-level overview shell.
 */
export interface SessionSnapshotArgs {
  /** Request a complete, authorized chat inventory. Default is shell-only. */
  readonly includeChatSummaries?: boolean;
  readonly workspaceLocalId?: string;
  readonly worktreeLocalId?: string;
  /**
   * Read one standalone chat with its latest turn end and questions (the
   * desktop reads them from the chat's tabs file). Hosts that predate it
   * return every standalone chat without them.
   */
  readonly standaloneChatLocalId?: string;
  /**
   * Only the computer's notices, with every row list empty: they still read
   * while its workspace discovery fails (CAN-7061). Hosts that predate it
   * return the full snapshot.
   */
  readonly noticesOnly?: boolean;
  /**
   * Leave each chat row's model catalog, provider availability, plugin
   * details, Claude connector availability and input delivery out, for lists
   * that read none of them. Hosts that predate it send the full rows.
   */
  readonly compactChats?: boolean;
}

/** One composer attachment for `chat.attachments.upload`. */
export interface ChatAttachmentUploadArgs {
  /** The workspace the chat belongs to; routes the upload to its computer. */
  readonly workspaceLocalId: string;
  readonly worktreeLocalId?: string;
  readonly chatId: string;
  readonly fileName: string;
  readonly mediaType: string;
  readonly bytes: Uint8Array;
  /** Lowercase hex SHA-256 of `bytes`, for the composer's duplicate check. */
  readonly contentSha256: string;
  /** Cancels an in-flight upload where the host can; never sent over a wire. */
  readonly signal?: AbortSignal;
}

/**
 * A slash inventory for the composer's `/` menu. A project's read carries its
 * default selections, parsed (null when it has none); a chat's carries none.
 */
export interface CatalogInvocablesList {
  readonly rows: readonly CatalogInvocableRow[];
  readonly defaultPluginSelections?: RemoteControlChatTabPluginSelections | null;
}

/** One unsent composer attachment for `chat.attachments.delete`. */
export interface ChatAttachmentDeleteArgs {
  readonly workspaceLocalId: string;
  readonly chatId: string;
  readonly attachmentId: string;
}

/** One byte range of one chat visual (`chat.readVisual`). */
export interface ChatReadVisualArgs {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  /** The message holding the visual's `tool_result` block. */
  readonly messageId: string;
  readonly toolUseId: string;
  /**
   * The full reference on the owning `tool_result` block, as the transcript
   * holds it (read-only); the computer checks it against the visual.
   */
  readonly reference: Readonly<Omit<CoreChatVisualReference, 'heights'>> & {
    readonly heights?: ReadonlyArray<readonly [number, number]>;
  };
  /** Raw byte offset, 0 to `reference.byteLength`. */
  readonly offset: number;
  /** Raw bytes to read, 1 to 1,048,576. */
  readonly limit: number;
  /** An archived worktree chat; it names the scope's own worktree. */
  readonly archivedContainerId?: string;
}

/**
 * A person's answer to a paired computer's RequestSecrets form, for
 * `chat.secretRequest.settle`. The values go only to the computer's session
 * method; no client keeps, logs or queues them.
 */
export type ChatSecretRequestSettleArgs = SecretRequestSettleParams & {
  /** The workspace the chat belongs to; routes the answer to its computer. */
  readonly workspaceLocalId: string;
};

/** Optional project/worktree scope applied after the host lists live PTYs. */
export interface TerminalListArgs {
  readonly projectId?: string;
  readonly worktreeId?: string;
}

/** Interactive shell spawn arguments exposed through the shared client. */
export type TerminalShellSpawnArgs = Omit<
  TerminalSpawnRequest,
  'managedCommand'
>;

/**
 * Map of query name → `{ args; result }`. Queries are request/response reads
 * (`ipcRenderer.invoke` on desktop, `fetch` on web). Seeded with the session
 * snapshot; feature slices extend this map here.
 */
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
  /**
   * A cloud chat's or project's slash-invocable inventory
   * (`core.catalog.invocables.list`, CAN-6111), for the composer's `/` menu.
   * Served where capabilities report `chatInvocableCatalog`; a directly
   * controlled computer keeps `editor.slashCommands` / `editor.invocables`.
   */
  'catalog.invocables.list': {
    /** `workspaceLocalId` routes the read; `''` before a project is chosen. */
    args: {
      readonly workspaceLocalId: string;
      readonly params: CatalogInvocablesListParams;
    };
    result: CatalogInvocablesList;
  };
  /** Read the authoritative managed-delegation allowance for one worktree. */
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
  /** Read a file's contents (canonical `RemoteControlFilePreview` service response). */
  'file.read': {
    args: RemoteControlFileReadPayload;
    result: RemoteControlFilePreview;
  };
  /** Read a file (or combined) diff for a worktree. */
  'diff.read': {
    args: RemoteControlDiffReadPayload;
    result: RemoteControlDiffPayload;
  };
  /** List a worktree's file roots (repos / attachment roots) for the file tree. */
  'file.roots': {
    args: RemoteControlFileRootsPayload;
    result: RemoteControlFileRoot[];
  };
  /** List one directory's entries under a file root, for lazy tree expansion. */
  'file.directory': {
    args: RemoteControlFileDirectoryPayload;
    result: RemoteControlDirectoryListing;
  };
  /**
   * Lazily fetch one turn-aligned chunk of a chat's historical (synced)
   * transcript prefix for scrollback (hybrid data model, CAN-761). The live
   * tail arrives via the `chat.message` subscription, not this query. Contract
   * defined in TS-01; adapters wire the concrete mapping in TS-05.
   */
  'chat.history': {
    args: RemoteControlChatHistoryRequest;
    result: RemoteControlChatHistoryChunk;
  };
  /**
   * One raw byte range of a chat visual on the paired computer (CAN-7432),
   * checked there against the reference's hash, size and archive scope.
   * `data` is the base64 of exactly `length` bytes from `offset`. Served by
   * clients whose capabilities report `chatVisuals`.
   */
  'chat.readVisual': {
    args: ChatReadVisualArgs;
    result: CoreChatVisualReadResult;
  };
  /** Read one tracked plan's detail (Plans section, markdown viewer). */
  'plan.get': {
    args: RemoteControlPlanGetPayload;
    result: RemoteControlPlanDetail;
  };
  /**
   * Read a chat's persisted composer settings so the host can seed the shared
   * store on chat open (the counterpart of `chat.persistTabSettings`). `null`
   * when nothing has been persisted for the chat yet.
   */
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
  /**
   * The Orchestrator settings the desktop modal edits. `botId` names the
   * Bot; missing or `app_advisor` is the Orchestrator. Adapters refuse any
   * other Bot before the transport: no computer serves a custom Bot's
   * settings over Remote Control yet, and an older one would answer the
   * Orchestrator's (CAN-7400).
   */
  'appAdvisor.settings.get': {
    args: { readonly botId?: BotId };
    result: RemoteControlAppAdvisorSettings | null;
  };
  /**
   * The paired computer's Orchestrator chats, one row per tab in Work Entry
   * order, with each chat's open questions (CAN-5985). Served by clients
   * whose capabilities report `appAdvisorChats`; the Portal session carries
   * the same rows in its shell state instead. `botId` names the Bot whose
   * chats to list; missing or `app_advisor` is the Orchestrator, and adapters
   * refuse any other Bot until the paired computer serves Bots (CAN-7400).
   */
  'appAdvisor.chats': {
    args: { readonly botId?: BotId };
    result: {
      readonly chats: readonly RemoteControlAppAdvisorChatSummary[];
      /**
       * Every Work Entry, including those with no open chat (CAN-7604).
       * Older adapters omit it.
       */
      readonly workEntries?: readonly RemoteControlAppAdvisorWorkEntry[];
    };
  };
  /**
   * One worktree's plan, script, hook, pipeline and summary rows on the
   * paired computer: the entity envelopes Portal's worktree snapshot carries
   * for those panels (CAN-5985). Served by clients whose capabilities report
   * `worktreeActivityRows`; the Portal session carries the same rows in its
   * shell state instead.
   */
  'worktree.activity': {
    args: { readonly projectId: string; readonly worktreeId: string };
    result: { readonly entities: readonly RemoteControlEntityEnvelope[] };
  };
  /**
   * Turn-level thumbs up/down ratings for one chat (CAN-1521), keyed by the
   * renderer's per-turn `localMessageId`. Never carries the comment.
   */
  'turnFeedback.list': {
    args: { readonly clientChatId: string };
    result: TurnFeedbackListResponse;
  };
  /**
   * The account's "Updates to things I've installed" email preference
   * (CAN-2334). Rejects when the host has no real value (signed out, guest,
   * offline, malformed response) so callers show a locked state and never
   * persist a default. Gated by `CanopyCapabilities.installUpdateEmails`.
   */
  'account.installUpdateEmails.get': {
    args: Record<string, never>;
    result: InstallUpdateEmailPreference;
  };
  /**
   * The account's "Artifacts shared with me" email preference (CAN-8390).
   * Resolves `{ available: false }` when the setting does not exist for the
   * account (shared artifacts off, signed out, guest, local-only build, or a
   * server without the resource). Rejects on any other failure (offline,
   * malformed response) so callers show a locked state and never persist a
   * default. Gated by `CanopyCapabilities.artifactShareEmails`.
   */
  'account.artifactShareEmails.get': {
    args: Record<string, never>;
    result: ArtifactShareEmailPreferenceState;
  };
  /**
   * Organization projects (CAN-2944). The catalog for one workspace context
   * as the host caches it; `refresh` bypasses the host cache, and
   * `repositories` (with `refresh`) first asks the server to re-read the
   * organization's repositories from GitHub (CAN-3489). Hosts that have not
   * wired the catalog keep the `orgProjects` capability unset and reject.
   */
  'orgProjects.catalog': {
    args: {
      readonly context: WorkspaceContext;
      readonly refresh?: boolean;
      readonly repositories?: boolean;
    };
    result: OrgProjectCatalogSnapshot;
  };
  /**
   * The organization project that holds a repository, by its remote URL,
   * from the host's cached catalog (CAN-7433). `{ kind: 'none' }` when no
   * organization the host's account belongs to holds it. Takes no host path.
   */
  'orgProjects.findRepositoryOwner': {
    args: { readonly remoteUrl: string };
    result: OrgRepositoryOwnerLookup;
  };
  /**
   * The host's Add project clone jobs (CAN-7433), with no remote URL or host
   * path. Gated by `CanopyCapabilities.cloneJobs`.
   */
  'cloneJobs.list': {
    args: Record<string, never>;
    result: readonly PortableCloneJob[];
  };
  /**
   * The host's installed-item status snapshot (CAN-7442): installed plugins,
   * skills, collections and MCP servers with their status and removal
   * targets. Browser controllers can request an explicit workspace context.
   * Gated by `CanopyCapabilities.installedItemStatus`.
   */
  'installedItems.listStatus': {
    args: { readonly context?: ListInstalledItemStatusRequest['context'] };
    result: InstalledItemSnapshot;
  };
  /**
   * The host's curated provider quota projection (CAN-7433): plan usage with
   * no audit rows, credentials or raw provider responses. `workspaceLocalId`
   * only selects the host. Gated by `CanopyCapabilities.providerQuotas`.
   */
  'providerUsage.get': {
    args: { readonly workspaceLocalId?: string };
    result: RemoteControlProviderUsageProjection;
  };
  /**
   * Personal projects this host can bring into a team (CAN-3706). Gated by
   * `personalProjectConversion`; desktop reads its own workspaces, web asks
   * the directly controlled computer.
   */
  'personalOrganization.projects': {
    args: Record<string, never>;
    result: { readonly projects: readonly PersonalProject[] };
  };
  /** Durable status of one bring-along operation, or `null` when unknown. */
  'personalOrganization.operationStatus': {
    args: PersonalProjectStatusRequest;
    result: PersonalProjectOperation | null;
  };
  /** The host-owned workspace context (Personal or one organization). */
  'workspaceContext.get': {
    args: Record<string, never>;
    result: WorkspaceContextState;
  };
  /** Gated by `referencePreviews`. Local identity only; never a provider call. */
  'referencePreview.linearScope': {
    args: Record<string, never>;
    result: LinearPreviewScope;
  };
  /** Gated by `referencePreviews`. Complete accessible team-key catalog. */
  'referencePreview.linearTeams': {
    args: Record<string, never>;
    result: LinearTeamKeysResult;
  };
  /** Gated by `referencePreviews`. One exact issue; never a search. */
  'referencePreview.linearIssue': {
    args: LinearIssuePreviewRequest;
    result: LinearIssuePreviewResult;
  };
  /** Gated by `referencePreviews`. Local identity only; never a provider call. */
  'referencePreview.githubScope': {
    args: Record<string, never>;
    result: GitHubPreviewScope;
  };
  /** Gated by `referencePreviews`. The origin's single repository, from local remotes. */
  'referencePreview.githubOrigin': {
    args: GitHubReferenceOrigin;
    result: GitHubOriginRepository;
  };
  /** Gated by `referencePreviews`. One exact repository or item; never a search. */
  'referencePreview.github': {
    args: GitHubPreviewTarget;
    result: GitHubPreviewResult;
  };
}

/** Closed set of supported query names. */
export type QueryName = keyof QueryMap;

/**
 * Per-chat composer settings the shared store persists. Neutral by design — the
 * desktop adapter folds these into its `ChatTabsFile` JSON and the web adapter
 * into session-scoped browser storage; `@canopy/app-state` must not depend on
 * either persistence shape.
 */
export interface ChatTabSettings {
  /** Whether the tab is in plan mode. */
  readonly planMode: boolean;
  /** Whether a produced plan requires explicit approval before implementation. */
  readonly proposalMode: 'optional' | 'required';
  /** Composer thinking level (the wire union; `low` is hidden in the UI). */
  readonly thinkingLevel: RemoteControlChatThinkingLevel;
  /** Opaque provider tool-input carried across restart for a pending plan exit. */
  readonly pendingPlanExit?: Readonly<Record<string, unknown>>;
}

/**
 * Arguments for `chat.persistTabSettings`: the chat to persist plus the routing
 * context the host needs to address the right slice. The store captures the
 * scope/ids from `chat.message` events; they are optional so a settings change
 * made before any message can still persist.
 */
export interface PersistChatTabSettingsArgs {
  readonly chatId: string;
  readonly scope?: 'worktree' | 'standalone' | 'app_advisor';
  readonly workspaceLocalId?: string;
  readonly worktreeLocalId?: string;
  readonly settings: ChatTabSettings;
}

/** `workspace.setArchiveRetention`: one code project's deletion retention. */
export interface WorkspaceArchiveRetentionArgs {
  readonly workspaceId: string;
  /** Whole days a deleted Work Entry is kept before it is purged. */
  readonly archiveRetentionDays: number;
}

export type WorkspaceCreateResult =
  | {
      readonly status: 'completed';
      readonly workspaceId: string;
      /** Desktop add operation whose script scan receipt can be polled. */
      readonly scriptActionsOperationId?: string;
    }
  | { readonly status: 'pending'; readonly commandId?: string };

export type WorktreeCreateResult =
  | {
      readonly status: 'completed';
      readonly worktreeId: string;
      readonly branchName?: string;
      /** Git checkout readiness, when the host reports it. */
      readonly setupPhase?: 'git-pending' | 'git-ready';
    }
  | { readonly status: 'pending' };

/**
 * Options for a sidebar worktree create, sent only when the workspace
 * publishes `worktreeIdClaimPrefix`: `worktreeId` is a client-claimed UUID
 * and `worktreeName` a claimed checkout name. The host honors each when free
 * and otherwise picks its own, so the result's `worktreeId` is
 * authoritative.
 */
export interface WorktreeCreateOptions {
  readonly worktreeId?: string;
  readonly worktreeName?: string;
}

/**
 * Map of command name → `{ args; result }`. Commands are imperative mutations
 * (send message, stop turn, persist tabs, end session). Seeded with session
 * end; feature slices extend this map here.
 */
/** One native background task of a chat, addressed by its provider task id. */
export interface BackgroundTaskStopRequest {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly taskId: string;
}

/**
 * `stopped`: the provider accepted the stop, and the task ends with its own
 * notification. `already-finished` / `session-ended`: it had already ended,
 * and the host reports that end itself.
 */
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
  /** User-authorized extension of one worktree's managed-delegation allowance. */
  'delegation.extendLifetimeLimit': {
    args: { readonly projectId: string; readonly worktreeId: string };
    result: ManagedDelegationExtendLifetimeLimitResult;
  };
  /**
   * Re-check the selected computer's providers: it probes each one's runtime
   * and sign-in, then pushes its fresh model catalog and provider
   * availability (with each provider's setup state) to every surface. The
   * reply carries nothing; the projections update.
   */
  'models.refresh': {
    args: { readonly workspaceLocalId?: string };
    result: void;
  };
  /**
   * Refresh the current provider account on the explicitly selected host and
   * answer its fresh quota projection (CAN-7433).
   */
  'providerUsage.refresh': {
    args: RemoteControlProviderUsageRefreshPayload & {
      readonly workspaceLocalId?: string;
    };
    result: RemoteControlProviderUsageProjection;
  };
  /**
   * Cancel one running clone job: git stops and its partial checkout is
   * removed. A no-op for an unknown or finished job. Gated by `cloneJobs`.
   */
  'cloneJobs.cancel': {
    args: { readonly jobId: string };
    result: void;
  };
  /** Forget one finished clone job on the host. Gated by `cloneJobs`. */
  'cloneJobs.dismiss': {
    args: { readonly jobId: string };
    result: void;
  };
  /**
   * Set one installed item to active, available or disabled on the host
   * (CAN-7442). Resolves with the host's result, whose `errors` name any
   * part that failed. Gated by `installedItemStatus`.
   */
  'installedItems.setStatus': {
    args: SetInstalledItemStatusRequest;
    result: InstalledItemMutationResult;
  };
  /**
   * Uninstall one installed item on the host (CAN-7442); the caller confirms
   * first. Gated by `installedItemUninstall`.
   */
  'installedItems.uninstall': {
    args: UninstallInstalledItemRequest;
    result: InstalledItemMutationResult;
  };
  /**
   * Install a marketplace plugin from the source the host has stored for it
   * (CAN-7442). The caller names the marketplace and plugin only, never a
   * source URL. Rejects with the host's message when the host refuses or the
   * install fails. Gated by `marketplacePluginInstall`.
   */
  'plugins.install': {
    args: {
      readonly marketplaceId: string;
      readonly pluginName: string;
      /** Correlates this browser detail's refresh, never selects a source. */
      readonly installRefreshToken?: string;
    };
    result: RemoteInstalledPlugin;
  };
  /**
   * Install a built-in or curated plugin for the named providers (CAN-7442).
   * Resolves when at least one provider installed, with each provider's
   * outcome; rejects with the first provider's error when none did. Gated by
   * `marketplacePluginInstall`.
   */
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
  /** Inert until the selected host explicitly enables itemGrouping. */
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
  /** Gated on capabilities.fileSystemAccess === 'read-write' by the caller, like file.save. */
  'file.create': {
    args: RemoteControlFileCreatePayload;
    result: RemoteControlFileMutationResult;
  };
  /** Gated on capabilities.fileSystemAccess === 'read-write' by the caller, like file.save. */
  'file.mkdir': {
    args: RemoteControlFileMkdirPayload;
    result: RemoteControlFileMutationResult;
  };
  /** Gated on capabilities.fileSystemAccess === 'read-write' by the caller, like file.save. */
  'file.rename': {
    args: RemoteControlFileRenamePayload;
    result: RemoteControlFileMutationResult;
  };
  /** Gated on capabilities.fileSystemAccess === 'read-write' by the caller, like file.save. */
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
  /**
   * Write a file's contents. Gated on `capabilities.fileSystemAccess ===
   * 'read-write'` by the caller; returns the re-read `RemoteControlFilePreview` so the
   * store can refresh its version/mtime conflict cookie.
   * Rejects with `FileSaveConflictError` when the supplied version is stale.
   * Other permission, missing-file and execution failures remain distinct.
   */
  'file.save': {
    args: RemoteControlFileSavePayload;
    result: RemoteControlFilePreview;
  };
  /** Persist a workspace's activity-section order. */
  'activity.setSectionOrder': {
    args: RemoteControlSetSectionOrderPayload;
    result: void;
  };
  /** Stop one native background task; gated by `backgroundTaskStop`. */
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
  /**
   * Saves a code project's deletion retention days (CAN-7438). Gated by
   * `workspaceArchiveRetention`. Leaves the project's auto-archive settings
   * unchanged. A host refusal rejects with the host's message.
   */
  'workspace.setArchiveRetention': {
    args: WorkspaceArchiveRetentionArgs;
    result: void;
  };
  'workspace.delete': {
    args: RemoteControlWorkspaceDeletePayload;
    result: void;
  };
  /**
   * CAN-5335: the unreadable destructive lifecycle journal entries that make
   * deletion and archive refuse for every project. Gated by
   * `lifecycleJournalQuarantine`; a command because it writes the birth-order
   * probes that prove each entry's identity.
   */
  'lifecycleJournal.inspect': {
    args: Record<string, never>;
    result: LifecycleJournalInspection;
  };
  /** CAN-5335: user-only move of one confirmed entry to quarantine. */
  'lifecycleJournal.quarantine': {
    args: LifecycleJournalQuarantineRequest;
    result: LifecycleJournalQuarantineResult;
  };
  /**
   * CAN-5336: what a permanent discard of a worktree whose removal can't
   * finish would delete. Read-only; gated by `worktreeDiscard`.
   */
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
  /** CAN-7014: user-only; gated by `worktreeRecoverySetAside`. */
  'worktree.recovery.setAside': {
    args: WorktreeRecoverySetAsideParams;
    result: WorktreeRecoverySetAsideResult;
  };
  'worktree.discard.describe': {
    args: RemoteControlWorktreeDiscardDescribePayload;
    result: WorktreeDiscardDescription;
  };
  /** CAN-5336: user-only and permanent; binds to a description's token. */
  'worktree.discard': {
    args: RemoteControlWorktreeDiscardPayload;
    result: WorktreeDiscardResult;
  };
  /**
   * CAN-5337: what keeps a project's deletion from finishing that a person
   * can discard, item by item through `worktree.discard`. Read-only; gated
   * by `projectDeletionDiscard`.
   */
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
    /** Legacy callers retain raw answers; recovery callers require a settled outcome. */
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
  /**
   * Save a partial Orchestrator settings patch. `botId` as on
   * `appAdvisor.settings.get`: adapters refuse any other Bot before the
   * transport, so a custom Bot's save never writes the Orchestrator's
   * settings (CAN-7400).
   */
  'appAdvisor.settings.save': {
    args: RemoteControlAppAdvisorSettingsSavePayload & {
      readonly botId?: BotId;
    };
    result: string | undefined;
  };
  /**
   * Store one composer attachment before the send that carries it: on a
   * directly controlled computer (CAN-5985) or in a cloud chat's attachment
   * storage (CAN-5386). The reference goes in the send's `cloudAttachments`;
   * only the client that minted it can send it.
   */
  'chat.attachments.upload': {
    args: ChatAttachmentUploadArgs;
    result: RemoteControlChatCloudAttachmentRef;
  };
  /**
   * Drop an uploaded attachment the composer will not send. A host whose
   * stored copy expires on its own (a directly controlled computer) answers
   * without doing anything.
   */
  'chat.attachments.delete': {
    args: ChatAttachmentDeleteArgs;
    result: void;
  };
  /**
   * Answer a paired computer's RequestSecrets form (U7): the values, or a
   * decline, sent straight to the computer over the encrypted session
   * (`secret-request.settle`), never queued. Served by a directly controlled
   * computer's client; every other client refuses it.
   */
  'chat.secretRequest.settle': {
    args: ChatSecretRequestSettleArgs;
    result: SecretRequestSettleResult;
  };
  /**
   * Activity actions (Scripts / Hooks sections). Fire-and-forget mutations: the
   * run/cancel is queued and the resulting run status streams back via the
   * activity snapshot. Gated on `capabilities.localExecution` / `pipelines` by
   * the caller (the web relay queues them for the paired desktop to execute).
   */
  'script.run': { args: RemoteControlScriptRunPayload; result: void };
  'script.cancel': { args: RemoteControlScriptCancelPayload; result: void };
  'hook.run': { args: RemoteControlHookRunPayload; result: void };
  'hook.cancel': { args: RemoteControlHookCancelPayload; result: void };
  /**
   * Pipeline + PR actions (Pipelines / Pull Request sections). Fire-and-forget:
   * queued and the resulting run / PR state streams back via the activity
   * snapshot. `pr.action` is the discriminated git-action union
   * (commit_and_push / push / pull / update_base_branch / create).
   */
  'pipeline.run': { args: RemoteControlPipelineRunPayload; result: void };
  'pipeline.cancel': { args: RemoteControlPipelineCancelPayload; result: void };
  'pr.action': { args: RemoteControlPrActionPayload; result: void };
  'pr.create': { args: RemoteControlPrCreatePayload; result: void };
  'pr.refresh': { args: RemoteControlPrRefreshPayload; result: void };
  /**
   * Update a tracked plan (Plans section: review status, content edits,
   * approve/dismiss). Fire-and-forget; the updated plan streams back via the
   * activity snapshot.
   */
  'plan.update': { args: RemoteControlPlanUpdatePayload; result: void };
  /**
   * Stars the brand's source repository in app with the GitHub CLI's
   * account. Takes no args: the host resolves the repository. Gated by
   * `CanopyCapabilities.sourceRepositoryStar`; any `{ starred: false }`
   * result, or a rejection, falls back to opening the repository URL.
   */
  'sourceRepository.star': {
    args: Record<string, never>;
    result: StarSourceRepositoryResult;
  };
  /**
   * Turn-level thumbs up/down (CAN-1521). `rate` records the rating in one
   * click; `detail` amends that existing row with the thumbs-down reason and
   * optional comment, so skipping the dialog can never undo the rating.
   *
   * Gated by `CanopyCapabilities.turnFeedback` — a host that has not wired
   * these renders no control rather than throwing on dispatch.
   */
  'turnFeedback.rate': {
    /**
     * `clientChatId` is **required here even though `TurnFeedbackRateRequest`
     * leaves it optional**: it is optional on the wire (an older client may
     * omit it) but every host that implements this command needs it. The
     * desktop host rejects a rating without one — the `nextMsgId()` collision
     * guard depends on it — so an optional field here would let a shared caller
     * silently record nothing.
     */
    args: TurnFeedbackRateRequest & { readonly clientChatId: string };
    result: { readonly feedbackId?: string };
  };
  'turnFeedback.detail': {
    args: TurnFeedbackDetailRequest & {
      /** Correlation key of the rated turn; always known by the caller. */
      readonly clientUserMessageId: string;
      /**
       * Row id from the `turnFeedback.rate` result, when the caller has it.
       * Absent when the rating was queued offline and has no server row yet —
       * the host resolves it from `clientUserMessageId` in that case.
       */
      readonly feedbackId?: string;
    };
    result: void;
  };
  /**
   * Retracts a rating: the shared control passes `null` when the user clicks
   * the already-selected thumb. This is a distinct command rather than a
   * `rate` with a null rating because retraction has to reach the server —
   * `turnFeedback.list` rehydrates on chat open, so a clear that stayed local
   * would come back on the next fetch.
   */
  'turnFeedback.clear': {
    args: {
      readonly clientUserMessageId: string;
      /** Absent when the rating never reached the server. */
      readonly feedbackId?: string;
    };
    result: void;
  };
  /**
   * Save the "Updates to things I've installed" email preference (CAN-2334).
   * Resolves with the value the server stored, which callers render instead
   * of the requested value. Gated by `CanopyCapabilities.installUpdateEmails`.
   */
  'account.installUpdateEmails.set': {
    args: { readonly enabled: boolean };
    result: InstallUpdateEmailPreference;
  };
  /**
   * Save the "Artifacts shared with me" email preference (CAN-8390).
   * Resolves with the value the server stored, which callers render instead
   * of the requested value. Rejects on any failure, an unavailable setting
   * included. Gated by `CanopyCapabilities.artifactShareEmails`.
   */
  'account.artifactShareEmails.set': {
    args: { readonly enabled: boolean };
    result: ArtifactShareEmailPreference;
  };
  /** Per-user catalog preference for one project (CAN-2944). */
  'orgProjects.setPreference': {
    args: {
      readonly projectId: string;
      readonly preference: OrgProjectPreference;
    };
    result: void;
  };
  /**
   * Claim and materialize a project on this device. Resolves with the first
   * progress report; later reports arrive on `org-projects.setup-progress`.
   */
  'orgProjects.setupStart': {
    args: {
      readonly projectId: string;
      /** Omitted for repository-less (Cowork) projects, which clone nothing. */
      readonly destinationRoot?: string;
    };
    result: OrgProjectSetupProgress;
  };
  'orgProjects.setupCancel': {
    args: { readonly projectId: string };
    result: void;
  };
  /**
   * Promote the Personal organization into a team in place (CAN-3706). Keep
   * `operationId` across retries so a lost response never promotes twice.
   * Gated by `personalOrganizationUpgrade`.
   */
  'personalOrganization.upgrade': {
    args: UpgradePersonalOrganizationRequest;
    result: PersonalOrganizationPromotionOutcome;
  };
  /**
   * Bring explicitly selected Personal projects into the team. Resolves with
   * the durable operation; `pending` outcomes are reconciled through
   * `personalOrganization.operationStatus`, never by resubmitting.
   */
  'personalOrganization.convertProjects': {
    args: PersonalProjectConversionRequest;
    result: PersonalProjectOperation;
  };
  /** Invite someone into an organization. Gated by `organizationInvites`. */
  'organization.invite': {
    args: {
      readonly organizationId: string;
      readonly invite: SendOrganizationInviteRequest;
    };
    result: OrganizationInviteResult;
  };
  /**
   * Switch the host's workspace context. `expectedRevision` is the revision
   * the caller last saw; the host rejects a stale switch so two windows cannot
   * silently overwrite each other, and the resolved state is authoritative.
   */
  'workspaceContext.set': {
    args: {
      readonly context: WorkspaceContext;
      readonly expectedRevision: number;
    };
    result: WorkspaceContextState;
  };
}

/** Closed set of supported command names. */
export type CommandName = keyof CommandMap;

/**
 * The single data-access surface shared feature code depends on. Desktop
 * implements it over `window.api`/IPC; web implements it over the portal
 * REST + long-poll layer. Adapters dispatch each call through an exhaustive
 * typed handler registry (`{ [K in Name]: (args) => ... }`) keyed by the
 * discriminated maps, which keeps the generic method bodies sound without any
 * `as` casts so the public contract stays honest.
 */
export interface CanopyClient {
  /** Only present when this host can read schedule author dependencies. */
  readonly archiveScheduleImpact?: {
    supports(projectId: string): boolean;
    list(target: ArchiveScheduleTarget): Promise<ArchiveScheduleImpact[]>;
    openWorkflow?(schedule: ArchiveScheduleImpact): void;
  };
  /** Exact device-only evidence-preserving repair. Absent on unsupported peers. */
  readonly mcpRemoval?: {
    candidates(): Promise<McpRemovalCandidatesResult>;
    inspect(
      request: InspectMcpRemovalRequest,
    ): Promise<InspectMcpRemovalResult>;
    force(
      request: ForceMcpRemovalRequest,
    ): Promise<ForceMcpRemovalWindowResult>;
  };
  /** Workspace Workflows feed. Absent until the host implements it. */
  readonly workflowsPanel?: WorkflowsPanelClient;
  /**
   * Connectors the member's organizations recommend (CAN-8460). Absent on a
   * host without them; gate on `capabilities.recommendedConnectors`.
   */
  readonly recommendedConnectors?: RecommendedConnectorsClient;
  /** Independent reads and acknowledged writes for the local settings draft. */
  readonly orchestratorSettingsDraft?: OrchestratorSettingsDraftClient;
  /** Host-local, once-per-incident notification receipts; absent on unsupported hosts. */
  readonly autoDeleteAttentionReceipts?: {
    hasShown(incidentId: string): boolean;
    markShown(incidentId: string): void;
  };
  readonly feedback?: FeedbackReportClient;
  /** Open a web URL outside the app through the host's browser. */
  openExternalUrl?(url: string): void;
  readonly sharedMultiRepo?: SharedMultiRepoClient;
  /** Optional until the host wires source management and advertises its capability. */
  readonly marketplaceSources?: MarketplaceSourcesClient;
  /** Absent on hosts without inline checkout; all operations stay host-bound. */
  readonly billing?: BillingClient;
  /**
   * AI Credits purchases that open the owner's web billing page. Absent on
   * hosts with inline checkout and on hosts that cannot hand off.
   */
  readonly creditsHandoff?: CreditsHandoffClient;
  /**
   * Child stream pages and stored field bodies. Present only where the host
   * reads them, together with the `delegationTranscriptReads` capability.
   */
  readonly transcripts?: TranscriptReadClient;
  /**
   * A chat's workflow run by the chat's ids, for its workflow card. Present
   * only where the host reads it, together with the `chatWorkflowRuns`
   * capability.
   */
  readonly workflowRuns?: ChatWorkflowRunClient;
  /**
   * An agent's Slack interest terms on the computer it runs on, for its Slack
   * tab (CAN-9847). Present only where the host serves them, together with
   * the `slackInterestTerms` capability.
   */
  readonly slackInterestTerms?: SlackInterestTermsClient;
  /**
   * The External agents pages' operations. Absent on hosts that do not
   * offer those pages; shared UI renders nothing for them when absent.
   */
  readonly externalAgents?: ExternalAgentsClient;
  /**
   * Hosted account and organization settings. Present only when the host
   * reports `capabilities.accountOrganizationSettings`.
   */
  readonly settings?: AccountOrganizationSettingsClient;
  /**
   * Review approval readiness and the GitHub identity link. Present only
   * when the host reports `capabilities.reviewApprovalReadiness`.
   */
  readonly reviewApprovals?: ReviewApprovalsClient;
  /**
   * The person's own provider API keys for cloud chats. Present only when
   * the host reports `capabilities.providerApiKeys`.
   */
  readonly providerKeys?: ProviderKeysClient;
  /**
   * Shared artifact reads, sharing and reports. Present only when the host
   * reports `capabilities.sharedArtifacts`.
   */
  readonly sharedArtifacts?: SharedArtifactsClient;
  /**
   * The computer's agent harness setup: provider runtimes, sign-ins and
   * their progress (gap 1 of CAN-6718). Present only when the host reports
   * `capabilities.harnessSetup`.
   */
  readonly harnessSetup?: HarnessSetupClient;
  /**
   * Desktop voice features: read aloud and its voices (CAN-8467). Present
   * only when the host reports `capabilities.voiceFeatures`.
   */
  readonly voiceFeatures?: VoiceFeaturesClient;
  /**
   * Voice mode in the chat composers (CAN-8468, CAN-8620). Present only
   * when the host reports `capabilities.voiceMode`.
   */
  readonly voiceMode?: VoiceModeClient;
  /**
   * A paired computer's voice call signaling (CAN-8620). Present only on a
   * Remote Control client whose host reports `capabilities.voiceCalls`.
   */
  readonly voiceCalls?: VoiceCallChannelClient;
  /**
   * The Bot registry for the shared Bots surfaces. Present only when the
   * host reports `capabilities.bots`.
   */
  readonly bots?: BotsClient;
  /** Fixed capability set describing what this host can do. */
  readonly capabilities: CanopyCapabilities;

  /** Optional agent-armed removal metadata; absent on unsupported hosts. */
  listWorkEntryAutoDelete?(): Promise<WorkEntryAutoDeleteWorkspaceSnapshot[]>;
  subscribeWorkEntryAutoDelete?(
    listener: (snapshot: WorkEntryAutoDeleteWorkspaceSnapshot) => void,
  ): Unsubscribe;
  /**
   * User controls are gated by workEntryAutoDelete === 'manage'. Resolves
   * false when no arm was left to remove (a removal already finished).
   */
  disarmWorkEntryAutoDelete?(
    request: WorkEntryAutoDeleteDisarmRequest,
  ): Promise<boolean>;
  resolveWorkEntryAutoDeleteBranch?(
    request: WorkEntryAutoDeleteResolveBranchRequest,
  ): Promise<void>;

  /**
   * Notify synchronously after the host holding tip dismissals is replaced or
   * detached. Stable hosts omit this. Consumers invalidate pending replies
   * and reload through this client; no transport identity crosses the boundary.
   */
  subscribeOnboardingTipsSourceChange?(listener: () => void): Unsubscribe;
  /** Invalidates pending suggestions operations when the paired source changes. */
  subscribeSuggestionsSourceChange?(listener: () => void): Unsubscribe;

  /**
   * Capabilities for one workspace or worktree, addressed by any local id. A
   * client whose capabilities are uniform omits this; composite clients route
   * the id to the child that owns it.
   */
  capabilitiesFor?(localId: string): CanopyCapabilities;

  /** Notify the host whenever a chat becomes active, independently of settings reads. */
  activateChat?(chatId: string): void;

  /** Request/response read. */
  query<K extends QueryName>(
    name: K,
    args: QueryMap[K]['args'],
  ): Promise<QueryMap[K]['result']>;

  /** Imperative mutation. */
  command<K extends CommandName>(
    name: K,
    args: CommandMap[K]['args'],
  ): Promise<CommandMap[K]['result']>;

  /**
   * Subscribe to a normalized domain event. The adapter owns the underlying
   * transport (IPC push vs long-poll cursor/backoff/reconnect); the handler
   * only ever sees mapped {@link DomainEventMap} payloads.
   */
  subscribe<K extends DomainEventName>(
    name: K,
    handler: (event: DomainEventMap[K]) => void,
    filter?: SubscriptionFilter,
  ): Unsubscribe;
}

/**
 * A refused organization operation (CAN-3706) carrying the server's typed
 * code, so shared UI can explain it without parsing transport errors. Hosts
 * reconstruct it from the validated IPC refusal envelope.
 */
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
