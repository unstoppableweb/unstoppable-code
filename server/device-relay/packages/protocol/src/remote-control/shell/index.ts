import type { PullRequestActivity } from '../../pull-requests/activity';
import type {
  InspectMcpRemovalRequest,
  ForceMcpRemovalRequest,
} from '../../mcp-removal';
import type { HarnessCompatibility } from '../../plugins/harness-compatibility';
import type { WorkerPipelineSurvivalAssessment } from '../../canopy-core/pipeline-native-routing';
import type { ItemHarnessInstalls } from '../../plugins/harness-installs';
import type {
  ConfirmedRepositories,
  ProjectDeletionPendingRecovery,
} from './project-deletion-discard';
import type {
  WorktreeRecoveryListParams,
  WorktreeRecoveryResolveParams,
  WorktreeRecoveryFinishParams,
} from '../../canopy-core/core/worktree/recovery';
import type { AutoDeleteAttention } from './auto-delete-attention';
import type { WorktreeRecoveryRequest } from './worktree-recovery';
import type { CoworkFolderMissing } from '../../canopy-core/core/workspace/cowork-folder';
import type { BotId } from '../../chat-targets';
import { z } from 'zod';
import { classifyError } from '../../app-errors/classification';
import {
  pairToolResultOccurrences,
  remoteControlToolPartOccurrence,
} from './tool-part-occurrence';
import type { ClaudeConnectorAvailability } from './claude-connector-availability';
export * from './claude-connector-availability';
import type { UsageLimitsSnapshot } from '../../provider-usage';
export * from './w5-recovery';
import type { W5RecoveryStatus } from './w5-recovery';
export * from './background-service';
import type { SharedBackgroundServiceStatus } from './background-service';
import type {
  RemoteControlWatcherDeletePayload,
  RemoteControlWatcherEntity,
} from './watchers';
export * from './watchers';
export * from './shared-multi-repo';
export * from './lifecycle-journal';
import type { RemoteControlSharedMultiRepoCommand } from './shared-multi-repo';
import type { LifecycleJournalQuarantineRequest } from './lifecycle-journal';
import type { AutoResumeMetadata } from './transcript-metadata';
import type { ToolInterruption } from './transcript-metadata';
export * from './transcript-metadata';
export * from './transcript-origin-markers';
import type { RemoteControlChatOriginMarkerKind } from './transcript-origin-markers';
export * from './worktree-discard';
export * from './project-deletion-discard';
import type {
  RemoteControlWorktreeDiscardDescribePayload,
  RemoteControlWorktreeDiscardPayload,
} from './worktree-discard';
import type { RemoteControlProjectDeletionDiscardDescribePayload } from './project-deletion-discard';
import type { WorkerFilesystemRootsListResult } from '../../canopy-core/worker/filesystem';
import type { TurnFileRecord } from '../../turn-files';
import type { SelectionRefOwner } from '../../plugins/selection-ref-owner';
import type { SuggestionsUpdate } from '../../suggestions';
import type { OnboardingTipsUpdate } from '../../onboarding-tips';
import type { ClaudeModsGetArgs, ClaudeModsUpdate } from '../../claude-mods';
import type {
  ClaudeModSurfaceCommandArgs,
  ClaudeModSurfaceRelayEvent,
} from '../../extension-ui';
import type { ChatPlanReviewApproval } from '../../canopy-core/chat-plan-review';
export {
  TrackedPlanImplementationInputSchema,
  TrackedPlanImplementationSchema,
  ChatPlanReviewApprovalSchema,
} from '../../canopy-core/chat-plan-review';
export type {
  TrackedPlanImplementationInput,
  TrackedPlanImplementation,
  ChatPlanReviewApproval,
} from '../../canopy-core/chat-plan-review';
import type { OpenCodeReportedUsage } from './opencode-usage';
import type { ReportedTurnUsage } from './reported-turn-usage';
export {
  parseReportedTurnUsage,
  type ReportedTurnUsage,
} from './reported-turn-usage';
export {
  parseOpenCodeReportedUsage,
  type OpenCodeReportedUsage,
} from './opencode-usage';
import type { OpenCodeAccountSnapshot } from './opencode-accounts';
import type { AntigravityAccountSnapshot } from './antigravity-account';
export {
  ANTIGRAVITY_PLAN_LABEL_MAX_LENGTH,
  antigravityAccountSnapshotSchema,
  isAntigravityPlanLabel,
  type AntigravityAccountSnapshot,
} from './antigravity-account';
export {
  openCodeAccountMetadataSchema,
  openCodeAccountSnapshotSchema,
  type OpenCodeAccountSnapshot,
  type OpenCodeAccountMethod,
  type OpenCodeAccountUsage,
} from './opencode-accounts';
import type {
  ScriptActionsListRequest,
  ScriptActionsContext,
  ScriptActionsReviewRequest,
  ScriptActionsShortcutRequest,
  ScriptActionsPinRequest,
  ScriptActionsReceiptRequest,
} from '@canopy/protocol/script-actions';
import type {
  InstalledItemSnapshot,
  InstalledItemMutationResult,
  SetInstalledItemStatusRequest,
  UninstallInstalledItemRequest,
} from '../../installed-items';
import type { RemoteControlMcpServerStatus } from './mcp-management';
export * from './mcp-management';
export { pluginCatalogFromResult } from './plugin-catalog-result';
import { normalizeRepositoryCloneUrl } from './repository-clone';
import { normalizeGitHubRepositoryIdentity } from '../../portable-tasks/pull-request-reference';
export {
  normalizeRepositoryCloneUrl,
  repositoryCloneErrorMessage,
  REPOSITORY_CLONE_FAILURE_MESSAGE,
  REMOTE_CONTROL_REPOSITORY_CLONE_UNCONFIRMED_MESSAGE,
  remoteControlRepositoryCloneErrorMessage,
} from './repository-clone';
import type { AgentArtifactReceiptV1 } from '../../agent-artifacts';
import type { TryItCapability } from '../../try-it';
import type {
  PersonalProjectConversionRequest,
  PersonalProjectStatusRequest,
} from '../../organizations';
import type {
  AgentSentInfo,
  ExternalAgentSender,
} from './external-agent-sender';
import type {
  SidebarItemGroup,
  SidebarItemGroupCreationOptions,
  SidebarItemGroupScope,
  SidebarItemGroupColor,
  SidebarItemGroupCreateRequest,
  SidebarItemGroupUpdateRequest,
  SidebarItemGroupMoveItemRequest,
  SidebarItemGroupMoveRequest,
} from '../../sidebar';
import type {
  MarketplaceEntryShareResolution,
  ShareAudience,
  ShareFailure,
  ShareOrganizationAccess,
} from '../../sharing';
import type {
  ChatInputDeliveryAction,
  ChatInputDeliveryView,
  ChatSteeringCapabilities,
  SendWhileRunning,
} from './input-delivery';
import type {
  ChatTurnPhase,
  QueuedMessageQueueStall,
  QueuedMessageRetryBlockedReason,
  QueuedMessageSteerRefusal,
  QueuedMessageWaitingReason,
  SettingsHeldChange,
} from './turn-phase';
import type { OrgProjectPlaceholderState } from '../../org-projects';
import type { ModelCatalog } from '../../models';
export type * from './input-delivery';
export type {
  ChatTurnPhase,
  QueuedMessageQueueStall,
  QueuedMessageRetryBlockedReason,
  QueuedMessageStallReason,
  QueuedMessageSteerRefusal,
  QueuedMessageWaitingReason,
  SettingsHeldChange,
} from './turn-phase';
export {
  QUEUED_MESSAGE_STALL_REASONS,
  isQueuedMessageStallReason,
  queuedMessageStallAllowsStartNow,
  QUEUED_MESSAGE_STEER_REFUSALS,
  isQueuedMessageSteerRefusal,
  SETTINGS_HELD_CHANGES,
  orderedSettingsHeldChanges,
} from './turn-phase';
export {
  CHAT_STEER_BLOCKED_REASONS,
  SEND_WHILE_RUNNING_CHOICES,
  STEER_TURN_ID_MAX_LENGTH,
  isChatSteerBlockedReason,
  isSendWhileRunning,
  isSteerTurnId,
  isTypedSteerProvider,
  resolveSendWhileRunning,
  resolveSendWhileRunningPreference,
  parseInputDeliveryViews,
  parseChatWatcherFiredInfo,
  parseChatAgentSentInfo,
  parseSteeringCapabilities,
  isDeliveryEditToken,
  chatInputReasonText,
} from './input-delivery';
import {
  parseChatWatcherFiredInfo,
  type ChatWatcherFiredInfo,
} from './input-delivery';
import type { AgentExecutionHarness } from '../../models';
import type {
  StandardThinkingLevel,
  ThinkingLevel,
  ThinkingSetting,
} from '../../thinking/index';
import type { CodexSpeed } from '../../automations';
import {
  CLOUD_ATTACHMENT_FILENAME_MAX_BYTES,
  cloudAttachmentFilenameByteLength,
  CLOUD_ATTACHMENTS_MAX_PER_MESSAGE,
} from '../../cloud-attachments';
import type {
  MarketplaceInfo,
  MarketplaceProviderStatus,
  PluginDetails,
  PluginInfo,
  PluginProvider,
} from '../../plugins';
import type { InstalledSkillInfo, SkillRiskInfo } from '../../skills';
import type {
  McpHttpAuthHandler,
  McpServerIndexEntry,
  ProviderConnectorListResult,
  McpServerScope,
  McpServerType,
} from '../../mcp-servers';
import type {
  ApplyCollectionUpdateResult,
  CollectionConfig,
  CollectionIndexEntry,
  CollectionMcpRef,
  CollectionPluginRef,
  CollectionSkillRef,
} from '../../collections';
import type { CuratedMcpUrlOption } from '../../mcp-catalog';
import type { CapabilityUnavailable } from '../../capability-bundle';
import type { AgentTaskStopReason } from '../../cloud-session/agent-task';
import type {
  RemoteControlChatContentReadPayload,
  RemoteControlChatTranscriptBlocksPagePayload,
  RemoteControlChatTranscriptPagePayload,
} from './transcript-reads';
import type {
  UnifiedEntryKind,
  UnifiedEntryOrigin,
  UnifiedEntryRef,
  UnifiedEntryState,
} from '../../unified-entry/index';

export {
  sanitizeRemoteControlEventEnvelope,
  sanitizeStorableJson,
  sanitizeStorableString,
} from './event-sanitization';

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue =
  | JsonPrimitive
  | JsonValue[]
  | { [key: string]: JsonValue };

export type RemoteControlSessionStatus = 'pending_auth' | 'active' | 'inactive';

export type RemoteControlConnectionStatus =
  | 'pending'
  | 'active'
  | 'reconnecting'
  | 'inactive'
  | 'ended';

export const REMOTE_CONTROL_CAPABILITY_ITEM_GROUPING = 'sidebar_item_groups';
export const REMOTE_CONTROL_CAPABILITY_QUEUE_EDIT_LOCK_OWNERSHIP =
  'queue_edit_lock_ownership';

export type RemoteControlCommandType =
  | 'portal.sidebar.item_groups.list'
  | 'portal.sidebar.item_groups.create'
  | 'portal.sidebar.item_groups.update'
  | 'portal.sidebar.item_groups.ungroup'
  | 'portal.sidebar.item_groups.move_item'
  | 'portal.sidebar.item_groups.move_group'
  | 'portal.sidebar.item_groups.assign_named'
  | 'portal.state.request'
  | 'portal.org_projects.shared_multi_repo'
  | 'portal.org_projects.find_repository_owner'
  | 'portal.personal_organization.projects.list'
  | 'portal.personal_organization.projects.convert'
  | 'portal.personal_organization.projects.status'
  | 'portal.chat.send'
  | 'portal.chat.cancel'
  | 'portal.chat.cancel_turn'
  | 'portal.watcher.delete'
  | 'portal.chat.mark_read'
  | 'portal.chat.set_unread'
  | 'portal.chat.visual.read'
  | 'portal.chat.queue.cancel'
  | 'portal.chat.queue.edit'
  | 'portal.chat.queue.force'
  | 'portal.chat.queue.steer'
  | 'portal.chat.input_delivery'
  | 'portal.chat.queue.set_edit_lock'
  | 'portal.chat.set_model'
  | 'portal.chat.set_thinking_level'
  | 'portal.chat.set_plan_mode'
  | 'portal.chat.set_fast_mode'
  | 'portal.chat.set_plugin_selections'
  | 'portal.chat.list_plugin_catalog'
  | 'portal.chat.create_tab'
  | 'portal.chat.close_tab'
  | 'portal.chat.fork'
  | 'portal.chat.branch'
  | 'portal.chat.share'
  | 'portal.chat.answer_question'
  | 'portal.chat.dismiss_question'
  | 'portal.standalone_chat.send'
  | 'portal.standalone_chat.archive'
  | 'portal.workspace.archived_work_entries.list'
  | 'portal.standalone_chat.create'
  | 'portal.standalone_chat.cancel'
  | 'portal.standalone_chat.set_model'
  | 'portal.standalone_chat.set_plugin_selections'
  | 'portal.app_advisor.send'
  | 'portal.app_advisor.cancel'
  | 'portal.app_advisor.set_model'
  | 'portal.app_advisor.create_tab'
  | 'portal.app_advisor.close_tab'
  | 'portal.app_advisor.answer_question'
  | 'portal.app_advisor.dismiss_question'
  | 'portal.app_advisor.settings.get'
  | 'portal.app_advisor.settings.save'
  | 'portal.suggestions.get'
  | 'portal.suggestions.update'
  | 'portal.onboarding_tips.get'
  | 'portal.onboarding_tips.update'
  | 'portal.claude_mods.get'
  | 'portal.claude_mods.update'
  | 'portal.claude_mods.surface_command'
  | 'portal.script_actions.list'
  | 'portal.script_actions.rescan'
  | 'portal.script_actions.review'
  | 'portal.script_actions.set_shortcut'
  | 'portal.script_actions.set_pinned'
  | 'portal.script_actions.enable_shell_alias_scan'
  | 'portal.script_actions.receipt'
  | 'portal.terminal.open'
  | 'portal.terminal.write'
  | 'portal.terminal.resize'
  | 'portal.terminal.close'
  | 'portal.script.run'
  | 'portal.script.cancel'
  | 'portal.script.source_info'
  | 'portal.script.log_request'
  | 'portal.hook.run'
  | 'portal.hook.cancel'
  | 'portal.hook.pause'
  | 'portal.hook.resume'
  | 'portal.hook.source_info'
  | 'portal.plan.list'
  | 'portal.plan.get'
  | 'portal.plan.create'
  | 'portal.plan.update'
  | 'portal.plan.delete'
  | 'portal.plan.open'
  | 'portal.workspace_items.list_notes'
  | 'portal.workspace_items.read_note'
  | 'portal.workspace_items.list_prompts'
  | 'portal.workspace_items.read_prompt'
  | 'portal.workspace_items.list_attachments'
  | 'portal.pipeline.list'
  | 'portal.pipeline.get'
  | 'portal.pipeline.run'
  | 'portal.pipeline.cancel'
  | 'portal.pipeline.execution.get'
  | 'portal.pipeline.execution_list'
  | 'portal.pipeline.resume'
  | 'portal.pipeline.retry'
  | 'portal.pipeline.rerun'
  | 'portal.pipeline.log_request'
  | 'portal.pipeline.chat_follow_up.prepare'
  | 'portal.pipeline.content.read'
  | 'portal.diff.read'
  | 'portal.pr.action'
  | 'portal.pr.refresh'
  | 'portal.summary.refresh'
  | 'portal.pr.create'
  | 'portal.file.resolve_link'
  | 'portal.file.roots'
  | 'portal.file.directory'
  | 'portal.file.preview'
  | 'portal.file.read'
  | 'portal.file.asset.read'
  | 'portal.chat.asset.read'
  | 'portal.chat.transcript.page'
  | 'portal.chat.transcript.blocks.page'
  | 'portal.chat.content.read'
  | 'portal.file.save'
  | 'portal.editor.list_slash_commands'
  | 'portal.editor.list_file_mentions'
  | 'portal.editor.list_invocables'
  | 'portal.editor.resolve_invocable'
  | 'portal.session.set_view_mode'
  | 'portal.workspace.set_section_order'
  | 'portal.workspace.reorder'
  | 'portal.worktree.branches.list'
  | 'portal.worktree.create'
  | 'portal.worktree.archive'
  | 'portal.worktree.recovery.list'
  | 'portal.worktree.recovery.resolve'
  | 'portal.worktree.recovery.finish'
  | 'portal.worktree.discard.describe'
  | 'portal.worktree.discard'
  | 'portal.worktree.update'
  | 'portal.work_entry.update'
  | 'portal.work_entry.delete'
  | 'portal.task_refs.list'
  | 'portal.worktree.reorder'
  | 'portal.workspace.create'
  | 'portal.workspace.delete'
  | 'portal.workspace.delete.discard.describe'
  | 'portal.lifecycle_journal.inspect'
  | 'portal.lifecycle_journal.quarantine'
  | 'portal.workspace.update'
  | 'portal.workspace.claude_md.get'
  | 'portal.workspace.claude_md.save'
  | 'portal.workspace.scripts.get'
  | 'portal.workspace.scripts.save'
  | 'portal.plugins.list_marketplaces'
  | 'portal.plugins.get_plugin_detail'
  | 'portal.plugins.read_component_content'
  | 'portal.plugins.install_builtin'
  | 'portal.plugins.share_plugin'
  | 'portal.plugins.install_external'
  | 'portal.marketplace.add'
  | 'portal.marketplace.update'
  | 'portal.marketplace.remove'
  | 'portal.marketplace.refresh_all'
  | 'portal.skills.list'
  | 'portal.skills.read'
  | 'portal.skills.share_skill'
  | 'portal.sharing.account'
  | 'portal.sharing.existing_share'
  | 'portal.pipeline.share'
  | 'portal.pipeline.install_curated'
  | 'portal.collections.share'
  | 'portal.sharing.list_teams'
  | 'portal.sharing.list_organizations'
  | 'portal.mcp.list_servers'
  | 'portal.mcp.get_server'
  | 'portal.mcp.set_config_enabled'
  | 'portal.mcp.test_connection'
  | 'portal.mcp.removal_candidates'
  | 'portal.mcp.inspect_removal'
  | 'portal.mcp.force_removal'
  | 'portal.mcp.delete_server'
  | 'portal.collections.list'
  | 'portal.collections.get'
  | 'portal.collections.save'
  | 'portal.collections.apply_update'
  | 'portal.installed_items.list_status'
  | 'portal.installed_items.set_status'
  | 'portal.installed_items.uninstall'
  | 'portal.provider_usage.refresh'
  | 'portal.provider_usage.limits.get';

export const REMOTE_CONTROL_COMMAND_TYPES = [
  'portal.sidebar.item_groups.list',
  'portal.sidebar.item_groups.create',
  'portal.sidebar.item_groups.update',
  'portal.sidebar.item_groups.ungroup',
  'portal.sidebar.item_groups.move_item',
  'portal.sidebar.item_groups.move_group',
  'portal.sidebar.item_groups.assign_named',
  'portal.state.request',
  'portal.org_projects.shared_multi_repo',
  'portal.org_projects.find_repository_owner',
  'portal.personal_organization.projects.list',
  'portal.personal_organization.projects.convert',
  'portal.personal_organization.projects.status',
  'portal.chat.send',
  'portal.chat.cancel',
  'portal.chat.cancel_turn',
  'portal.watcher.delete',
  'portal.chat.mark_read',
  'portal.chat.set_unread',
  'portal.chat.visual.read',
  'portal.chat.queue.cancel',
  'portal.chat.queue.edit',
  'portal.chat.queue.force',
  'portal.chat.queue.steer',
  'portal.chat.input_delivery',
  'portal.chat.queue.set_edit_lock',
  'portal.chat.set_model',
  'portal.chat.set_thinking_level',
  'portal.chat.set_plan_mode',
  'portal.chat.set_fast_mode',
  'portal.chat.set_plugin_selections',
  'portal.chat.list_plugin_catalog',
  'portal.chat.create_tab',
  'portal.chat.close_tab',
  'portal.chat.fork',
  'portal.chat.branch',
  'portal.chat.share',
  'portal.chat.answer_question',
  'portal.chat.dismiss_question',
  'portal.standalone_chat.send',
  'portal.standalone_chat.archive',
  'portal.workspace.archived_work_entries.list',
  'portal.standalone_chat.create',
  'portal.standalone_chat.cancel',
  'portal.standalone_chat.set_model',
  'portal.standalone_chat.set_plugin_selections',
  'portal.app_advisor.send',
  'portal.app_advisor.cancel',
  'portal.app_advisor.set_model',
  'portal.app_advisor.create_tab',
  'portal.app_advisor.close_tab',
  'portal.app_advisor.answer_question',
  'portal.app_advisor.dismiss_question',
  'portal.app_advisor.settings.get',
  'portal.app_advisor.settings.save',
  'portal.suggestions.get',
  'portal.suggestions.update',
  'portal.onboarding_tips.get',
  'portal.onboarding_tips.update',
  'portal.claude_mods.get',
  'portal.claude_mods.update',
  'portal.claude_mods.surface_command',
  'portal.script_actions.list',
  'portal.script_actions.rescan',
  'portal.script_actions.review',
  'portal.script_actions.set_shortcut',
  'portal.script_actions.set_pinned',
  'portal.script_actions.enable_shell_alias_scan',
  'portal.script_actions.receipt',
  'portal.terminal.open',
  'portal.terminal.write',
  'portal.terminal.resize',
  'portal.terminal.close',
  'portal.script.run',
  'portal.script.cancel',
  'portal.script.source_info',
  'portal.script.log_request',
  'portal.hook.run',
  'portal.hook.cancel',
  'portal.hook.pause',
  'portal.hook.resume',
  'portal.hook.source_info',
  'portal.plan.list',
  'portal.plan.get',
  'portal.plan.create',
  'portal.plan.update',
  'portal.plan.delete',
  'portal.plan.open',
  'portal.workspace_items.list_notes',
  'portal.workspace_items.read_note',
  'portal.workspace_items.list_prompts',
  'portal.workspace_items.read_prompt',
  'portal.workspace_items.list_attachments',
  'portal.pipeline.list',
  'portal.pipeline.get',
  'portal.pipeline.run',
  'portal.pipeline.cancel',
  'portal.pipeline.execution.get',
  'portal.pipeline.execution_list',
  'portal.pipeline.resume',
  'portal.pipeline.retry',
  'portal.pipeline.rerun',
  'portal.pipeline.log_request',
  'portal.pipeline.chat_follow_up.prepare',
  'portal.pipeline.content.read',
  'portal.diff.read',
  'portal.pr.action',
  'portal.pr.refresh',
  'portal.summary.refresh',
  'portal.pr.create',
  'portal.file.resolve_link',
  'portal.file.roots',
  'portal.file.directory',
  'portal.file.preview',
  'portal.file.read',
  'portal.file.asset.read',
  'portal.chat.asset.read',
  'portal.chat.transcript.page',
  'portal.chat.transcript.blocks.page',
  'portal.chat.content.read',
  'portal.file.save',
  'portal.editor.list_slash_commands',
  'portal.editor.list_file_mentions',
  'portal.editor.list_invocables',
  'portal.editor.resolve_invocable',
  'portal.session.set_view_mode',
  'portal.workspace.set_section_order',
  'portal.workspace.reorder',
  'portal.worktree.branches.list',
  'portal.worktree.create',
  'portal.worktree.archive',
  'portal.worktree.recovery.list',
  'portal.worktree.recovery.resolve',
  'portal.worktree.recovery.finish',
  'portal.worktree.discard.describe',
  'portal.worktree.discard',
  'portal.worktree.update',
  'portal.work_entry.update',
  'portal.work_entry.delete',
  'portal.task_refs.list',
  'portal.worktree.reorder',
  'portal.workspace.create',
  'portal.workspace.delete',
  'portal.workspace.delete.discard.describe',
  'portal.lifecycle_journal.inspect',
  'portal.lifecycle_journal.quarantine',
  'portal.workspace.update',
  'portal.workspace.claude_md.get',
  'portal.workspace.claude_md.save',
  'portal.workspace.scripts.get',
  'portal.workspace.scripts.save',
  'portal.plugins.list_marketplaces',
  'portal.plugins.get_plugin_detail',
  'portal.plugins.read_component_content',
  'portal.plugins.install_builtin',
  'portal.plugins.share_plugin',
  'portal.plugins.install_external',
  'portal.marketplace.add',
  'portal.marketplace.update',
  'portal.marketplace.remove',
  'portal.marketplace.refresh_all',
  'portal.skills.list',
  'portal.skills.read',
  'portal.skills.share_skill',
  'portal.sharing.account',
  'portal.sharing.existing_share',
  'portal.pipeline.share',
  'portal.pipeline.install_curated',
  'portal.collections.share',
  'portal.sharing.list_teams',
  'portal.sharing.list_organizations',
  'portal.mcp.list_servers',
  'portal.mcp.get_server',
  'portal.mcp.set_config_enabled',
  'portal.mcp.test_connection',
  'portal.mcp.removal_candidates',
  'portal.mcp.inspect_removal',
  'portal.mcp.force_removal',
  'portal.mcp.delete_server',
  'portal.collections.list',
  'portal.collections.get',
  'portal.collections.save',
  'portal.collections.apply_update',
  'portal.installed_items.list_status',
  'portal.installed_items.set_status',
  'portal.installed_items.uninstall',
  'portal.provider_usage.refresh',
  'portal.provider_usage.limits.get',
] as const satisfies readonly RemoteControlCommandType[];

export const REMOTE_CONTROL_COMMAND_TYPES_SET: ReadonlySet<string> =
  /*#__PURE__*/ new Set(REMOTE_CONTROL_COMMAND_TYPES);

const REMOTE_CONTROL_TYPE_PREFIXES = ['portal.', 'remote_control.'] as const;

function remoteControlTypeSuffix(value: string): string | null {
  for (const prefix of REMOTE_CONTROL_TYPE_PREFIXES) {
    if (value.startsWith(prefix)) return value.slice(prefix.length);
  }
  return null;
}

export function parseRemoteControlCommandType(
  value: unknown,
): RemoteControlCommandType | null {
  if (typeof value !== 'string') return null;
  const suffix = remoteControlTypeSuffix(value);
  if (suffix === null || suffix.length === 0) return null;
  return (
    REMOTE_CONTROL_COMMAND_TYPES.find(
      (type) => remoteControlTypeSuffix(type) === suffix,
    ) ?? null
  );
}

export function remoteControlCommandTypeSpellings(
  type: RemoteControlCommandType,
): readonly string[] {
  const suffix = remoteControlTypeSuffix(type);
  if (suffix === null) return [type];
  return [
    type,
    ...REMOTE_CONTROL_TYPE_PREFIXES.map(
      (prefix) => `${prefix}${suffix}`,
    ).filter((spelling) => spelling !== type),
  ];
}

type RemoteControlCommandTypeMissingFromArray = Exclude<
  RemoteControlCommandType,
  (typeof REMOTE_CONTROL_COMMAND_TYPES)[number]
>;
type RemoteControlPayloadKeyMissingFromUnion = Exclude<
  keyof RemoteControlCommandPayloadMap,
  RemoteControlCommandType
>;
type RemoteControlCommandParityAssert<T extends true> = T;
export type RemoteControlCommandEnumParityGuards = [
  RemoteControlCommandParityAssert<
    RemoteControlCommandTypeMissingFromArray extends never ? true : false
  >,
  RemoteControlCommandParityAssert<
    RemoteControlPayloadKeyMissingFromUnion extends never ? true : false
  >,
];

export const REMOTE_CONTROL_DESTRUCTIVE_COMMAND_TYPES: ReadonlySet<RemoteControlCommandType> =
  new Set<RemoteControlCommandType>([
    'portal.worktree.recovery.resolve',
    'portal.worktree.recovery.finish',
    'portal.worktree.archive',
    'portal.standalone_chat.archive',
    'portal.worktree.discard',
    'portal.installed_items.uninstall',
    'portal.mcp.force_removal',
    'portal.work_entry.delete',
  ]);

export type RemoteControlEventType =
  | 'portal.state.snapshot'
  | 'portal.state.delta'
  | 'portal.command.completed'
  | 'portal.command.failed'
  | 'portal.chat.event'
  | 'portal.app_advisor.event'
  | 'portal.terminal.output'
  | 'portal.script.event'
  | 'portal.hook.event'
  | 'portal.plan.event'
  | 'portal.pipeline.event'
  | 'portal.diff.snapshot'
  | 'portal.file.snapshot'
  | 'portal.claude_mods.surface';

export const REMOTE_CONTROL_EVENT_TYPES = [
  'portal.state.snapshot',
  'portal.state.delta',
  'portal.command.completed',
  'portal.command.failed',
  'portal.chat.event',
  'portal.app_advisor.event',
  'portal.terminal.output',
  'portal.script.event',
  'portal.hook.event',
  'portal.plan.event',
  'portal.pipeline.event',
  'portal.diff.snapshot',
  'portal.file.snapshot',
  'portal.claude_mods.surface',
] as const satisfies readonly RemoteControlEventType[];

export type RemoteControlEntityType =
  | 'workspace'
  | 'worktree'
  | 'worktree_summary'
  | 'standalone_chat'
  | 'chat_project'
  | 'chat_summary'
  | 'chat_todo'
  | 'activity_summary'
  | 'terminal_session'
  | 'script_descriptor'
  | 'script_run'
  | 'hook_descriptor'
  | 'hook_run'
  | 'mcp_server'
  | 'watcher'
  | 'background_process'
  | 'plan'
  | 'pipeline'
  | 'pipeline_run'
  | 'changed_files'
  | 'diff_snapshot'
  | 'pr_status'
  | 'file_root'
  | 'file_tree'
  | 'file_preview'
  | 'app_advisor_chat'
  | 'app_advisor_item_groups'
  | 'provider_usage';

export const REMOTE_CONTROL_ENTITY_TYPES = [
  'workspace',
  'worktree',
  'worktree_summary',
  'standalone_chat',
  'chat_project',
  'chat_summary',
  'chat_todo',
  'activity_summary',
  'terminal_session',
  'script_descriptor',
  'script_run',
  'hook_descriptor',
  'hook_run',
  'mcp_server',
  'watcher',
  'background_process',
  'plan',
  'pipeline',
  'pipeline_run',
  'changed_files',
  'diff_snapshot',
  'pr_status',
  'file_root',
  'file_tree',
  'file_preview',
  'app_advisor_chat',
  'app_advisor_item_groups',
  'provider_usage',
] as const satisfies readonly RemoteControlEntityType[];

export const REMOTE_CONTROL_ENTITY_TYPES_SET: ReadonlySet<string> =
  /*#__PURE__*/ new Set(REMOTE_CONTROL_ENTITY_TYPES);

export function worktreeScopedParentLocalId(
  workspaceLocalId: string,
  worktreeLocalId: string,
): string {
  return `${workspaceLocalId}:${worktreeLocalId}`;
}

export function worktreeLocalIdFromParent(
  parentLocalId: string | null | undefined,
  workspaceLocalId?: string | null,
): string | undefined {
  if (!parentLocalId) return undefined;
  if (workspaceLocalId) {
    const prefix = `${workspaceLocalId}:`;
    if (parentLocalId.startsWith(prefix)) {
      return parentLocalId.slice(prefix.length);
    }
    return parentLocalId.includes(':') ? undefined : parentLocalId;
  }
  const separator = parentLocalId.indexOf(':');
  return separator >= 0 ? parentLocalId.slice(separator + 1) : parentLocalId;
}

export interface RemoteControlEntityEnvelope<TPayload = unknown> {
  entityType: RemoteControlEntityType;
  localId: string;
  parentLocalId?: string;
  payload: TPayload;
}

export interface RemoteControlTarget {
  workspaceLocalId?: string;
  worktreeLocalId?: string;
  projectLocalId?: string;
  standaloneChatLocalId?: string;
  terminalLocalId?: string;
  scriptLocalId?: string;
  hookLocalId?: string;
  planLocalId?: string;
  pipelineLocalId?: string;
  fileRootLocalId?: string;
  filePath?: string;
  chatLocalId?: string;
  previewPath?: string;
  diffPath?: string;
}

export const REMOTE_CONTROL_TARGET_KEYS = [
  'workspaceLocalId',
  'worktreeLocalId',
  'projectLocalId',
  'standaloneChatLocalId',
  'terminalLocalId',
  'scriptLocalId',
  'hookLocalId',
  'planLocalId',
  'pipelineLocalId',
  'fileRootLocalId',
  'filePath',
  'chatLocalId',
  'previewPath',
  'diffPath',
] as const satisfies readonly (keyof RemoteControlTarget)[];

export type RemoteControlTargetKey =
  (typeof REMOTE_CONTROL_TARGET_KEYS)[number];

export type RemoteControlSelectionTarget =
  | { kind: 'empty' }
  | { kind: 'workspace'; workspaceLocalId: string }
  | {
      kind: 'worktree';
      workspaceLocalId: string;
      worktreeLocalId: string;
    }
  | {
      kind: 'standalone-chat';
      standaloneChatLocalId: string;
      projectLocalId?: string;
    };

export interface RemoteControlCommandEnvelope<TPayload = unknown> {
  id: string;
  sequence: number;
  type: RemoteControlCommandType;
  target?: RemoteControlTarget;
  payload: TPayload;
  createdAt: string;
  expiresAt: string | null;
  origin?: ExternalAgentSender;
}

export interface RemoteControlEventEnvelope<TPayload = unknown> {
  type: RemoteControlEventType;
  commandId?: string;
  eventId: string;
  cursor?: number;
  clientEventId?: string;
  occurredAt: string;
  payload: TPayload;
}

export const REMOTE_CONTROL_EVENT_BATCH_MAX_BYTES = 1_048_576;

export const REMOTE_CONTROL_COMMAND_DEFAULT_EXPIRATION_MS = 60_000;

export function repositoryNameFromCloneUrl(remoteUrl: string): string {
  const trimmed = normalizeRepositoryCloneUrl(remoteUrl);
  let remotePath = trimmed;
  if (/^[a-z][a-z\d+.-]*:\/\//i.test(trimmed)) {
    try {
      remotePath = new URL(trimmed).pathname;
    } catch {
      return 'repository';
    }
  } else if (/^[^/\\]+@[^/\\]+:/.test(trimmed)) {
    remotePath = trimmed.slice(trimmed.indexOf(':') + 1);
  }
  const segment =
    remotePath
      .replace(/[/\\]+$/, '')
      .split(/[/\\]/)
      .pop() ?? '';
  return segment.replace(/\.git$/, '') || 'repository';
}

export interface SubmitBrowserRemoteControlCommandRequest<TPayload = unknown> {
  type: RemoteControlCommandType;
  target?: RemoteControlTarget;
  payload: TPayload;
}

export interface SubmitBrowserRemoteControlCommandResponse {
  commandId: string;
  archiveDeadlineRemainingMs?: number;
  queuedWhileReconnecting: boolean;
  ok?: boolean;
  chatId?: string;
  result?: Record<string, unknown>;
  error?: string;
  errorCode?: string;
  errorDetails?: unknown;
}

export type RemoteControlStateScope =
  | 'overview'
  | 'workspace'
  | 'worktree'
  | 'standalone_chat'
  | 'chat'
  | 'terminal'
  | 'scripts'
  | 'hooks'
  | 'plans'
  | 'pipelines'
  | 'worktree_actions'
  | 'worktree_chat_summaries'
  | 'diff'
  | 'pr'
  | 'files'
  | 'app_advisor';

export const REMOTE_CONTROL_CAPABILITY_FOREGROUND_WORKTREE_CHAT =
  'foreground_worktree_chat' as const;

export const REMOTE_CONTROL_CAPABILITY_CHAT_MARK_READ =
  'chat_mark_read' as const;

export type RemoteControlChatMarkReadPayload = {
  chatId: string;
  lastMessageId: string | null;
} & (
  | { scope: 'worktree'; projectId: string; worktreeId: string }
  | { scope: 'standalone'; projectLocalId: string }
);

export const REMOTE_CONTROL_CAPABILITY_CHAT_SET_UNREAD =
  'chat_set_unread' as const;

export type RemoteControlChatSetUnreadPayload = {
  chatId: string;
  unread: boolean;
} & (
  | { scope: 'worktree'; projectId: string; worktreeId: string }
  | { scope: 'standalone'; projectLocalId: string }
);

export const REMOTE_CONTROL_CAPABILITY_WORKTREE_ACTIONS_SCOPE =
  'worktree_actions_scope' as const;

export const REMOTE_CONTROL_CAPABILITY_WORKTREE_CHAT_SUMMARIES_SCOPE =
  'worktree_chat_summaries_scope' as const;

export const REMOTE_CONTROL_CAPABILITY_APP_ADVISOR = 'app_advisor' as const;

export const REMOTE_CONTROL_CAPABILITY_WORKTREE_RETENTION =
  'worktree_retention' as const;

export const REMOTE_CONTROL_CAPABILITY_PLUGIN_MUTATIONS =
  'plugin_mutations' as const;

export const REMOTE_CONTROL_CAPABILITY_PLUGIN_SHARE_PREFLIGHT =
  'plugin_share_preflight_v1' as const;
export const REMOTE_CONTROL_CAPABILITY_INSTALLED_ITEMS =
  'installed_items_v1' as const;
export const REMOTE_CONTROL_CAPABILITY_COLLECTION_MUTATIONS =
  'collection_mutations_v1' as const;
export const REMOTE_CONTROL_CAPABILITY_COLLECTION_UPDATES =
  'collection_updates_v1' as const;
export const REMOTE_CONTROL_CAPABILITY_WORKTREE_RECOVERY_RESOLUTION =
  'worktree_recovery_resolution_v1' as const;

export const REMOTE_CONTROL_CAPABILITY_WORKTREE_RECOVERY =
  'worktree_recovery_v1' as const;

export const REMOTE_CONTROL_CAPABILITY_WORKTREE_DISCARD =
  'worktree_discard_v1' as const;
export const REMOTE_CONTROL_CAPABILITY_PROJECT_DELETION_DISCARD =
  'project_deletion_discard_v1' as const;
export const REMOTE_CONTROL_CAPABILITY_MCP_REMOVAL = 'mcp_removal_v1' as const;

export const REMOTE_CONTROL_CAPABILITY_MCP_MANAGEMENT =
  'mcp_management' as const;

export const REMOTE_CONTROL_CAPABILITY_CURATED_PIPELINE_IMPORT =
  'curated_pipeline_import' as const;

export const REMOTE_CONTROL_CAPABILITY_WORKSPACE_ITEMS =
  'workspace_items' as const;

export const REMOTE_CONTROL_CAPABILITY_CHAT_ATTACHMENTS =
  'chat_attachments' as const;

export const REMOTE_CONTROL_CAPABILITY_CHAT_ASSETS = 'chat_assets_v1' as const;

export const REMOTE_CONTROL_CAPABILITY_STANDALONE_CHAT_CREATE =
  'standalone_chat_create' as const;

export const REMOTE_CONTROL_CAPABILITY_ARCHIVED_WORK_ENTRIES =
  'archived_work_entries_v1' as const;

export const REMOTE_CONTROL_CAPABILITY_STANDALONE_CHAT_ARCHIVE =
  'standalone_chat_archive' as const;

export const REMOTE_CONTROL_CAPABILITY_WORKTREE_CREATE_FROM =
  'worktree_create_from_v1' as const;

export const REMOTE_CONTROL_CAPABILITY_TASK_CREATE_EXACT_REFS =
  'task_create_exact_refs_v1' as const;

export const REMOTE_CONTROL_CAPABILITY_WORK_ENTRY_COMMANDS =
  'work_entry_commands_v1' as const;

export const REMOTE_CONTROL_CAPABILITY_SIDEBAR_ITEM_GROUP_NAMES =
  'sidebar_item_group_names_v1' as const;

export const REMOTE_CONTROL_CAPABILITY_TASK_REFS = 'task_refs_v1' as const;

export const REMOTE_CONTROL_CAPABILITY_PROJECT_REPOSITORY_IDENTITY =
  'project_repository_identity_v1' as const;

export interface RemoteControlRepositoryIdentity {
  owner: string;
  repo: string;
}

export function parseRemoteControlRepositoryIdentity(
  value: unknown,
): RemoteControlRepositoryIdentity | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  return (
    normalizeGitHubRepositoryIdentity(
      Reflect.get(value, 'owner'),
      Reflect.get(value, 'repo'),
    ) ?? undefined
  );
}

export const REMOTE_CONTROL_CAPABILITY_CHAT_CREATE_TAB_SETTINGS =
  'chat_create_tab_settings' as const;

export const REMOTE_CONTROL_CAPABILITY_CHAT_PLAN_REVIEW =
  'chat_plan_review_v1' as const;

export const REMOTE_CONTROL_PLAN_REVIEW_SOURCES = [
  'opencode',
  'claude',
  'codex',
  'ollama',
  'antigravity',
] as const;

export type RemoteControlPlanReviewSource =
  (typeof REMOTE_CONTROL_PLAN_REVIEW_SOURCES)[number];

export function isRemoteControlPlanReviewSource(
  value: unknown,
): value is RemoteControlPlanReviewSource {
  return REMOTE_CONTROL_PLAN_REVIEW_SOURCES.some((source) => source === value);
}

export interface RemoteControlChatPlanReview extends ChatPlanReviewApproval {
  source: RemoteControlPlanReviewSource;
}

export const REMOTE_CONTROL_CAPABILITY_COMMAND_ORIGIN =
  'command_origin' as const;

export const REMOTE_CONTROL_CAPABILITY_CHAT_CANCEL_TURN =
  'chat_cancel_turn' as const;

export const REMOTE_CONTROL_CAPABILITY_CHAT_SEND_STEER_INTENT =
  'chat_send_steer_intent_v1' as const;

export interface RemoteControlAssetReadRange {
  offset?: number;
  version?: string;
}

export interface RemoteControlChatAssetReadPayload extends RemoteControlAssetReadRange {
  projectId: string;
  worktreeId: string;
  chatId: string;
  assetId: string;
  scope?: 'worktree' | 'standalone';
  projectLocalId?: string;
}

export interface RemoteControlFileAssetReadPayload
  extends RemoteControlFileReadPayload, RemoteControlAssetReadRange {}

export interface RemoteControlAssetReadResult {
  assetId: string;
  filename: string;
  mediaType: string;
  size: number;
  version: string;
  offset: number;
  dataBase64: string;
  contentSha256: string;
  nextOffset: number | null;
}

export function remoteControlChatAssetId(
  messageId: string,
  kind: 'attachment' | 'image',
  index: number,
): string {
  return `asset-${encodeURIComponent(messageId)}-${kind}-${index}`;
}

export const REMOTE_CONTROL_CAPABILITY_CHAT_VISUALS = 'chat_visuals' as const;

export const REMOTE_CONTROL_CHAT_VISUAL_PAGE_BYTES = 384_000;

export interface RemoteControlChatVisualReference {
  version: 1;
  visualId: string;
  artifactId: string;
  byteLength: number;
  sha256: string;
  mediaType: 'text/html';
  title: string;
  maxHeight: number;
  heights?: ReadonlyArray<readonly [number, number]>;
}

export type RemoteControlChatVisualReadPayload = {
  chatId: string;
  messageId: string;
  toolUseId: string;
  reference: RemoteControlChatVisualReference;
  offset: number;
  limit: number;
  read: { id: string; pageCount: number };
} & (
  | { scope: 'worktree'; projectId: string; worktreeId: string }
  | { scope: 'standalone'; projectLocalId: string }
);

export interface RemoteControlChatVisualReadResult {
  kind: 'inline-page';
  data: string;
  offset: number;
  length: number;
  byteLength: number;
  sha256: string;
}

const REMOTE_CONTROL_VISUAL_ID_PATTERN =
  /^vis_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const REMOTE_CONTROL_VISUAL_SHA256_PATTERN = /^[0-9a-f]{64}$/;
const REMOTE_CONTROL_VISUAL_MAX_BYTES = 4 * 1024 * 1024;
const REMOTE_CONTROL_VISUAL_TITLE_MAX_LENGTH = 120;
const REMOTE_CONTROL_VISUAL_MIN_HEIGHT = 80;
const REMOTE_CONTROL_VISUAL_MAX_HEIGHT = 2000;
const REMOTE_CONTROL_VISUAL_HEIGHTS_MAX_ENTRIES = 32;
const REMOTE_CONTROL_VISUAL_REFERENCE_KEYS: ReadonlySet<string> = new Set([
  'version',
  'visualId',
  'artifactId',
  'byteLength',
  'sha256',
  'mediaType',
  'title',
  'maxHeight',
  'heights',
]);

function isRemoteControlVisualRecord(
  value: unknown,
): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isRemoteControlVisualHeightPair(
  value: unknown,
): value is readonly [number, number] {
  return (
    Array.isArray(value) &&
    value.length === 2 &&
    value.every(
      (item: unknown) =>
        typeof item === 'number' && Number.isFinite(item) && item > 0,
    )
  );
}

export function readRemoteControlChatPartVisual(
  part: RemoteControlChatPart,
): RemoteControlChatVisualReference | null {
  if (part.kind !== 'tool_result' || !isRemoteControlVisualRecord(part.data)) {
    return null;
  }
  const visual = part.data.visual;
  if (!isRemoteControlVisualRecord(visual)) return null;
  if (
    Object.keys(visual).some(
      (key) => !REMOTE_CONTROL_VISUAL_REFERENCE_KEYS.has(key),
    )
  )
    return null;
  const {
    version,
    visualId,
    artifactId,
    byteLength,
    sha256,
    mediaType,
    title,
    maxHeight,
    heights,
  } = visual;
  if (
    version !== 1 ||
    typeof visualId !== 'string' ||
    !REMOTE_CONTROL_VISUAL_ID_PATTERN.test(visualId) ||
    typeof artifactId !== 'string' ||
    artifactId.length === 0 ||
    typeof byteLength !== 'number' ||
    !Number.isSafeInteger(byteLength) ||
    byteLength < 0 ||
    byteLength > REMOTE_CONTROL_VISUAL_MAX_BYTES ||
    typeof sha256 !== 'string' ||
    !REMOTE_CONTROL_VISUAL_SHA256_PATTERN.test(sha256) ||
    mediaType !== 'text/html' ||
    typeof title !== 'string' ||
    title.length === 0 ||
    title.length > REMOTE_CONTROL_VISUAL_TITLE_MAX_LENGTH ||
    typeof maxHeight !== 'number' ||
    !Number.isInteger(maxHeight) ||
    maxHeight < REMOTE_CONTROL_VISUAL_MIN_HEIGHT ||
    maxHeight > REMOTE_CONTROL_VISUAL_MAX_HEIGHT
  ) {
    return null;
  }
  const reference: RemoteControlChatVisualReference = {
    version,
    visualId,
    artifactId,
    byteLength,
    sha256,
    mediaType,
    title,
    maxHeight,
  };
  if (heights === undefined) return reference;
  if (
    !Array.isArray(heights) ||
    heights.length > REMOTE_CONTROL_VISUAL_HEIGHTS_MAX_ENTRIES ||
    !heights.every(isRemoteControlVisualHeightPair)
  ) {
    return null;
  }
  return { ...reference, heights };
}

const isRecordPart = isRemoteControlVisualRecord;

function partKind(part: unknown): unknown {
  return isRecordPart(part) ? (part.kind ?? part.type) : undefined;
}

function partsOf(message: unknown): readonly unknown[] {
  return isRecordPart(message) && Array.isArray(message.parts)
    ? message.parts
    : [];
}

export function startsOwningRemoteControlTurn(message: unknown): boolean {
  if (
    !isRecordPart(message) ||
    message.role !== 'user' ||
    message.continuesTurn === true
  )
    return false;
  const parts = partsOf(message);
  if (
    parts.some(
      (part) =>
        isRecordPart(part) &&
        part.kind === 'steering' &&
        isRecordPart(part.data) &&
        part.data.startsTurn === false,
    )
  )
    return false;
  return !(
    parts.some((part) => partKind(part) === 'tool_result') &&
    parts.every(
      (part) =>
        partKind(part) === 'prompt_source' || partKind(part) === 'tool_result',
    )
  );
}

export function remoteControlToolResultOutput(
  result: Record<string, unknown>,
): string {
  return typeof result.output === 'string'
    ? result.output
    : typeof result.content === 'string'
      ? result.content
      : typeof result.text === 'string'
        ? result.text
        : '';
}

export function pairRemoteControlToolResults(messages: readonly unknown[]): {
  readonly occurrences: readonly { part: unknown; turn: number }[];
  readonly pairs: ReadonlyMap<number, number>;
} {
  let turn = 0;
  const occurrences = messages.flatMap((message) => {
    if (startsOwningRemoteControlTurn(message)) turn++;
    return partsOf(message).map((part) => ({ part, turn }));
  });
  const pairs = pairToolResultOccurrences(occurrences, ({ part, turn }) => {
    if (!isRecordPart(part)) return undefined;
    const kind = part.kind ?? part.type;
    if (kind !== 'tool_use' && kind !== 'tool_result') return undefined;
    const data = isRecordPart(part.data) ? part.data : part;
    if (kind === 'tool_use' && data.result !== undefined) return undefined;
    if (
      kind === 'tool_result' &&
      readRemoteControlChatPartVisual({ kind, data: part.data }) &&
      remoteControlToolResultOutput(data).length === 0
    )
      return undefined;
    const toolUseId =
      typeof data.toolUseId === 'string'
        ? data.toolUseId
        : typeof data.tool_use_id === 'string'
          ? data.tool_use_id
          : undefined;
    const occurrence = remoteControlToolPartOccurrence(part);
    return toolUseId
      ? {
          kind,
          toolUseId: JSON.stringify([turn, toolUseId]),
          ...(occurrence ? { occurrenceId: occurrence.id } : {}),
        }
      : undefined;
  });
  return { occurrences, pairs };
}

export const REMOTE_CONTROL_CAPABILITY_PIPELINE_DISPATCH =
  'pipeline_dispatch' as const;

export const REMOTE_CONTROL_CAPABILITY_PIPELINE_RUN_CHAT_LINKS =
  'pipeline_run_chat_links' as const;

export const REMOTE_CONTROL_CAPABILITY_PIPELINE_CHAT_FOLLOW_UP =
  'pipeline_chat_follow_up' as const;

export const REMOTE_CONTROL_CAPABILITY_PIPELINE_CONTENT =
  'pipeline_content' as const;

export const REMOTE_CONTROL_CAPABILITY_PROVIDER_USAGE =
  'provider_usage' as const;

export const REMOTE_CONTROL_CAPABILITY_PROVIDER_USAGE_LIMITS =
  'provider_usage_limits_v1' as const;

export const REMOTE_CONTROL_CAPABILITY_DEFERRED_PLUGIN_POLICY =
  'deferred_plugin_policy' as const;

export const REMOTE_CONTROL_CAPABILITY_INVOCABLE_INVENTORY =
  'invocable_inventory' as const;

export interface RemoteControlStateRequestPayload {
  includeChatSummaries?: boolean;
  selectedChatOnly?: boolean;
  changedFilesPage?: {
    group: RemoteControlChangedFilesGroup;
    cursor: string;
    limit?: number;
  };
  scope: RemoteControlStateScope;
  target?: RemoteControlTarget;
  refresh?: boolean;
}

export interface RemoteControlStateSnapshotPayload {
  chatSummariesComplete?: true;
  selectedChatOnly?: boolean;
  scope: RemoteControlStateScope;
  target?: RemoteControlTarget;
  entities: RemoteControlEntityEnvelope[];
  viewMode?: RemoteControlViewMode;
  chatMessages?: RemoteControlChatMessage[];
  chatMessagesTruncated?: boolean;
  generatedAt: string;
}

export interface RemoteControlEntityRemoval {
  entityType: RemoteControlEntityType;
  localId: string;
  parentLocalId?: string;
}

export interface RemoteControlWorktreeSetupFailure {
  workspaceLocalId: string;
  worktreeLocalId: string;
  error: string;
}

export interface RemoteControlStateDeltaPayload {
  scope: RemoteControlStateScope;
  target?: RemoteControlTarget;
  entities?: RemoteControlEntityEnvelope[];
  removed?: RemoteControlEntityRemoval[];
  worktreeSetupFailure?: RemoteControlWorktreeSetupFailure;
  generatedAt: string;
}

export interface RemoteControlChatFileReference {
  displayPath: string;
  referenceId: string;
  repoName?: string;
  kind?: string;
  textStart?: number;
}

export interface RemoteControlChatTabPluginSelections {
  unresolvedCapabilities?: TryItCapability[];
  collectionIds: string[];
  bundleIds?: string[];
  skillRefs: {
    sourceId: string;
    skillName: string;
    owner?: SelectionRefOwner;
  }[];
  pluginRefs: {
    marketplaceId: string;
    pluginName: string;
    owner?: SelectionRefOwner;
  }[];
  mcpServerRefs?: {
    serverId: string;
    configId: string;
    owner?: SelectionRefOwner;
  }[];
  mcpHttpAuthPreferences?: Array<{
    target:
      | { kind: 'standalone'; serverId: string; configId: string }
      | {
          kind: 'plugin';
          marketplaceId: string;
          pluginName: string;
          serverName: string;
        };
    handler: McpHttpAuthHandler;
  }>;
}

export type RemoteControlChatThinkingLevel = ThinkingLevel;

export type RemoteControlChatThinkingSetting = ThinkingSetting;

export type RemoteControlChatModel = string;

const REMOTE_CONTROL_CHAT_AGENT_PROVIDER_TYPES = [
  'claude',
  'codex',
  'ollama',
  'cursor',
  'opencode',
  'copilot',
  'antigravity',
] as const;

export type RemoteControlChatAgentProviderType =
  (typeof REMOTE_CONTROL_CHAT_AGENT_PROVIDER_TYPES)[number];

export function isRemoteControlChatAgentProviderType(
  value: unknown,
): value is RemoteControlChatAgentProviderType {
  return REMOTE_CONTROL_CHAT_AGENT_PROVIDER_TYPES.some(
    (provider) => provider === value,
  );
}

export interface RemoteControlAgentModelConfig {
  thinkingLevel?: RemoteControlChatThinkingLevel;
  speed?: CodexSpeed;
  fastMode?: boolean;
}

export interface RemoteControlChatCloudAttachmentRef {
  attachmentId: string;
  filename: string;
  mediaType: string;
  size: number;
  contentSha256: string;
  storageKind: 'blob';
  source: string;
}

export interface RemoteControlChatMessageAttachment {
  attachmentId: string;
  assetId?: string;
  filename: string;
  mediaType: string;
  size?: number;
}

function readMessageAttachment(
  value: unknown,
): RemoteControlChatMessageAttachment | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  if (!(
    'attachmentId' in value &&
    'filename' in value &&
    'mediaType' in value
  )) {
    return null;
  }
  const { attachmentId, filename, mediaType } = value;
  const size = 'size' in value ? value.size : undefined;
  const assetId =
    'assetId' in value &&
    typeof value.assetId === 'string' &&
    value.assetId.startsWith('asset-') &&
    value.assetId.length <= 1024
      ? value.assetId
      : undefined;
  if (
    typeof attachmentId !== 'string' ||
    attachmentId.trim().length === 0 ||
    typeof filename !== 'string' ||
    filename.trim().length === 0 ||
    cloudAttachmentFilenameByteLength(filename) >
      CLOUD_ATTACHMENT_FILENAME_MAX_BYTES ||
    typeof mediaType !== 'string' ||
    mediaType.trim().length === 0
  ) {
    return null;
  }
  if (size !== undefined) {
    if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) {
      return null;
    }
    return {
      attachmentId,
      filename,
      mediaType,
      size,
      ...(assetId ? { assetId } : {}),
    };
  }
  return { attachmentId, filename, mediaType, ...(assetId ? { assetId } : {}) };
}

export function readRemoteControlChatMessageAttachments(
  value: unknown,
): RemoteControlChatMessageAttachment[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const attachments: RemoteControlChatMessageAttachment[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (attachments.length >= CLOUD_ATTACHMENTS_MAX_PER_MESSAGE) break;
    const attachment = readMessageAttachment(item);
    if (attachment === null || seen.has(attachment.attachmentId)) continue;
    seen.add(attachment.attachmentId);
    attachments.push(attachment);
  }
  return attachments.length > 0 ? attachments : undefined;
}

export function remoteControlChatMessageAttachmentsFromRefs(
  refs: readonly RemoteControlChatCloudAttachmentRef[],
): RemoteControlChatMessageAttachment[] {
  return refs.map(({ attachmentId, filename, mediaType, size }) => ({
    attachmentId,
    filename,
    mediaType,
    size,
  }));
}

export interface RemoteControlChatSendPayload {
  planReviewApproval?: ChatPlanReviewApproval;
  projectId: string;
  worktreeId: string;
  chatId?: string;
  userMessageId?: string;
  text: string;
  fileReferences?: RemoteControlChatFileReference[];
  cloudAttachments?: RemoteControlChatCloudAttachmentRef[];
  attachmentPaths?: string[];
  planMode?: boolean;
  modelConfig?: RemoteControlAgentModelConfig;
  thinkingLevel?: RemoteControlChatThinkingLevel;
  model?: RemoteControlChatModel;
  sdkSessionId?: string;
  pluginSelections?: RemoteControlChatTabPluginSelections;
  providerType?: RemoteControlChatAgentProviderType;
  codexFastModeEnabled?: boolean;
  codexProposalMode?: 'optional' | 'required';
  inputMode?: 'typed' | 'voice';
  selectedRepoId?: string;
  modelSelectionMode?: 'auto';
  sendWhileRunning?: SendWhileRunning;
  steerTurnId?: string;
}

export interface RemoteControlChatCancelPayload {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

export interface RemoteControlChatCancelTurnPayload extends RemoteControlChatCancelPayload {
  turnId: string;
}

export interface RemoteControlChatCancelTurnResult {
  ok: true;
  outcome: 'stop_requested' | 'turn_not_active';
}

export interface RemoteControlChatQueueEntryPayload extends RemoteControlChatCancelPayload {
  entryId: string;
}

export interface RemoteControlChatQueueMovePayload extends RemoteControlChatQueueEntryPayload {
  beforeEntryId: string | null;
}

export interface RemoteControlChatInputDeliveryPayload extends RemoteControlChatCancelPayload {
  rowId: string;
  rowRevision: number;
  action: ChatInputDeliveryAction;
  text?: string;
  editToken?: string;
}

export interface RemoteControlChatQueueEditPayload extends RemoteControlChatQueueEntryPayload {
  text: string;
}

export interface RemoteControlChatQueueSetEditLockPayload extends RemoteControlChatQueueEntryPayload {
  locked: boolean;
  acquisitionId?: string;
  releaseAcquisitionId?: string;
}

export interface RemoteControlChatSetterTarget {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

export type RemoteControlChatSetModelPayload = RemoteControlChatSetterTarget &
  (
    | {
        selectionMode?: 'manual';
        model: RemoteControlChatModel;
        executionHarness?: AgentExecutionHarness;
      }
    | { selectionMode: 'auto'; model?: never }
  );

export interface RemoteControlChatSetThinkingLevelPayload extends RemoteControlChatSetterTarget {
  thinkingLevel: RemoteControlChatThinkingSetting;
}

export interface RemoteControlChatSetPlanModePayload extends RemoteControlChatSetterTarget {
  planMode: boolean;
}

export interface RemoteControlChatSetFastModePayload extends RemoteControlChatSetterTarget {
  fastMode: boolean;
}

export interface RemoteControlChatCreateTabPayload extends RemoteControlChatSetterTarget {
  creditRecoveryChatId?: string;
  model?: RemoteControlChatModel;
  providerType?: RemoteControlChatAgentProviderType;
  pluginSelections?: RemoteControlChatTabPluginSelections;
}

export type RemoteControlChatCloseTabPayload = RemoteControlChatSetterTarget;

export interface RemoteControlChatForkPayload extends RemoteControlChatSetterTarget {
  forkAfterUserMessageId?: string;
}

export interface RemoteControlChatBranchPayload extends RemoteControlChatSetterTarget {
  forkAfterUserMessageId?: string;
}

export interface RemoteControlChatSharePayload extends RemoteControlChatSetterTarget {
  shareScope: 'private' | 'team' | 'organization';
  teamId?: string;
  organizationId?: string;
}

export interface RemoteControlPluginSaveBase {
  pluginSelections: RemoteControlChatTabPluginSelections;
  deferredToolsAllowed?: boolean;
}

export interface RemoteControlChatSetPluginSelectionsPayload extends RemoteControlChatSetterTarget {
  selections: RemoteControlChatTabPluginSelections;
  basedOnChatPlugins?: RemoteControlPluginSaveBase;
  deferredToolsAllowed?: boolean;
  basedOnDefaultsRevision?: string;
}

export { validateQuestionControlAnswers } from './question-controls';

export interface RemoteControlQuestionControl {
  control?: 'buttons' | 'select' | 'text' | 'textarea' | 'number' | 'date';
  required?: boolean;
  placeholder?: string;
}

export interface RemoteControlAskUserQuestion extends RemoteControlQuestionControl {
  id?: string;
  header?: string;
  question: string;
  options: string[];
  multiSelect?: boolean;
  optionDescriptions?: string[];
  allowOther?: boolean;
  secret?: boolean;
  keepTextOnPick?: boolean;
  secretRequest?: RemoteControlSecretRequest;
}

export interface RemoteControlSecretRequestItem {
  readonly name: string;
  readonly label?: string;
  readonly description?: string;
  readonly kind?: 'password' | 'token' | 'multiline';
  readonly required?: boolean;
  readonly hint?: { readonly prefix?: string; readonly minLength?: number };
  readonly held?: boolean;
}

export interface RemoteControlSecretRequest {
  readonly reason: string;
  readonly agentName: string;
  readonly accessMode: 'ask' | 'full' | 'cloud';
  readonly storage: 'encrypted' | 'session';
  readonly secrets: readonly RemoteControlSecretRequestItem[];
}

export interface RemoteControlAskUserQuestionAnswer {
  questionId?: string;
  question: string;
  selectedOptions: string[];
  freeformText?: string;
}

export interface RemoteControlAskUserQuestionState {
  requestId: string;
  toolUseId?: string;
  questions: RemoteControlAskUserQuestion[];
  answered: boolean;
  answers?: RemoteControlAskUserQuestionAnswer[];
}

export interface RemoteControlChatAnswerQuestionPayload extends RemoteControlChatSetterTarget {
  requestId: string;
  answers: RemoteControlAskUserQuestionAnswer[];
}

export interface RemoteControlChatDismissQuestionPayload extends RemoteControlChatSetterTarget {
  requestId: string;
}

export interface RemoteControlAppAdvisorSendPayload {
  botId?: BotId;
  workEntryId?: string;
  chatId?: string;
  userMessageId?: string;
  text: string;
  fileReferences?: RemoteControlChatFileReference[];
  attachmentPaths?: string[];
  model?: RemoteControlChatModel;
  modelConfig?: RemoteControlAgentModelConfig;
  pluginSelections?: RemoteControlChatTabPluginSelections;
  providerType?: RemoteControlChatAgentProviderType;
  inputMode?: 'typed' | 'voice';
  contextProjectId?: string;
}

export interface RemoteControlAppAdvisorChatTarget {
  chatId: string;
  botId?: BotId;
}

export type RemoteControlAppAdvisorCancelPayload =
  RemoteControlAppAdvisorChatTarget;

export interface RemoteControlAppAdvisorSetModelPayload extends RemoteControlAppAdvisorChatTarget {
  model: RemoteControlChatModel;
  executionHarness?: AgentExecutionHarness;
}

export interface RemoteControlAppAdvisorCreateTabPayload
  extends RemoteControlAppAdvisorChatTarget, SidebarItemGroupCreationOptions {
  workEntryId?: string;
}

export type RemoteControlAppAdvisorCloseTabPayload =
  RemoteControlAppAdvisorChatTarget;

export interface RemoteControlAppAdvisorAnswerQuestionPayload extends RemoteControlAppAdvisorChatTarget {
  requestId: string;
  answers: RemoteControlAskUserQuestionAnswer[];
}

export interface RemoteControlAppAdvisorDismissQuestionPayload extends RemoteControlAppAdvisorChatTarget {
  requestId: string;
}

export type RemoteControlAppAdvisorSettingsGetPayload = Record<string, never>;

export type RemoteControlAppAdvisorProjectAgentAccessOwner =
  | { kind: 'personal' }
  | { kind: 'organization'; organizationId: string };

export interface RemoteControlAppAdvisorProjectAgentAccess {
  mode: 'enabled' | 'selected-owners' | 'disabled';
  selectedOwners: RemoteControlAppAdvisorProjectAgentAccessOwner[];
}

export interface RemoteControlAppAdvisorProjectAgentAccessOwnerOption {
  owner: RemoteControlAppAdvisorProjectAgentAccessOwner;
  label: string;
  unavailable?: boolean;
}

export class OrchestratorInstructionsConflictError extends Error {
  static readonly copy = {
    title: 'The instructions changed.',
    description: 'Copy your draft, then reopen settings.',
  };

  constructor(cause?: Error) {
    super(cause?.message ?? OrchestratorInstructionsConflictError.copy.title);
    Object.defineProperty(this, 'cause', {
      value: cause,
      configurable: true,
      writable: true,
    });
    classifyError(this, 'input.not_accepted', {
      copy: OrchestratorInstructionsConflictError.copy,
    });
  }
}

export interface OrchestratorInstructionsDraft {
  readonly content: string;
  readonly revision: string;
}

export interface RemoteControlAppAdvisorSettings {
  model: string;
  thinkingLevel: StandardThinkingLevel;
  pluginSelections: RemoteControlChatTabPluginSelections;
  instructions: string;
  instructionsRevision?: string;
  archiveRetentionDays: number | null;
  autoArchiveDays: number | null;
  availableModels: ModelCatalog;
  providerAvailability: RemoteControlChatProviderAvailability;
  pluginCatalog: RemoteControlPluginCatalog;
  projectAgentAccess?: RemoteControlAppAdvisorProjectAgentAccess;
  projectAgentAccessOwnerOptions?: RemoteControlAppAdvisorProjectAgentAccessOwnerOption[];
  modelFallback?: RemoteControlAppAdvisorModelFallback;
  modelScope?: 'default-bot';
}

export interface RemoteControlAppAdvisorModelFallback {
  storedModelLabel: string;
  inUseModelLabel: string | null;
  status: 'unavailable' | 'checking';
  localModel: boolean;
}

export interface RemoteControlAppAdvisorSettingsSavePayload {
  model?: string;
  thinkingLevel?: StandardThinkingLevel;
  pluginSelections?: RemoteControlChatTabPluginSelections;
  instructions?: OrchestratorInstructionsDraft;
  archiveRetentionDays?: number | null;
  autoArchiveDays?: number | null;
  projectAgentAccess?: RemoteControlAppAdvisorProjectAgentAccess;
}

export interface RemoteControlChatListPluginCatalogPayload {
  projectId: string;
  worktreeId?: string;
  chatId?: string;
  providerType?: RemoteControlChatAgentProviderType;
}

export interface RemoteControlPluginCatalogCollection {
  id: string;
  name: string;
  description: string;
  skillCount: number;
  pluginCount: number;
  mcpServerCount: number;
}

export interface RemoteControlPluginCatalogSkill {
  harnessCompatibility?: HarnessCompatibility;
  sourceId: string;
  skillName: string;
  name: string;
  description: string;
  source: string;
  builtIn?: boolean;
}

export interface RemoteControlPluginCatalogPlugin {
  harnessCompatibility?: HarnessCompatibility;
  marketplaceId: string;
  pluginName: string;
  name: string;
  description: string;
  marketplaceName: string;
  claudeSupported: boolean;
  codexSupported: boolean;
  sourceUrl?: string;
  license?: string;
  securityAudit?: SkillRiskInfo;
}

export interface RemoteControlMcpConnectionMetadata {
  authMode?: 'OAUTH' | 'BEARER' | 'NONE';
  connectionState?:
    | 'connected'
    | 'reauth_required'
    | 'not_connected'
    | 'desktop_only';
  connectionId?: string;
  enabledTools?: string[] | null;
  connectionRequiresAuth?: boolean;
  upstreamHost?: string;
  connectionEnabled?: boolean;
  accountIsDefault?: boolean;
  connectionKind?: 'CURATED' | 'CUSTOM' | 'DESKTOP';
}

export interface RemoteControlPluginCatalogMcpServer extends RemoteControlMcpConnectionMetadata {
  harnessCompatibility?: HarnessCompatibility;
  serverId: string;
  configId: string;
  serverName: string;
  configName: string;
  description: string;
  transport: 'command' | 'http';
  urlOptions?: CuratedMcpUrlOption[];
  servedBy?: RemoteControlMcpServedByDesktop;
}

export interface RemoteControlMcpServedByDesktop {
  kind: 'desktop';
  hostId: string;
  label: string;
  serving: 'ready' | 'unreachable' | 'unknown';
  cause?:
    | 'start_failed'
    | 'proxy_unavailable'
    | 'upstream_unreachable'
    | 'timed_out'
    | 'refused'
    | 'unknown';
  message?: string;
}

export interface RemoteControlPluginCatalogSkillMember {
  name: string;
  description: string;
  path: string;
  userInvocable?: boolean;
  disableModelInvocation?: boolean;
}

export interface RemoteControlPluginCatalogMarkdownMember {
  name: string;
  description: string;
  filePath: string;
  codexName?: string;
}

export interface RemoteControlPluginCatalogHookMember {
  event: string;
  matcher?: string;
  hookType: string;
  command?: string;
}

export interface RemoteControlPluginCatalogModMember {
  module: string;
  hooksFile: string;
}

export interface RemoteControlPluginCatalogMcpMember {
  name: string;
  type: 'command' | 'http';
  command?: string;
  args?: string[];
  url?: string;
}

export interface RemoteControlPluginCatalogLspMember {
  name: string;
  command: string;
  args?: string[];
  languages?: string[];
}

export interface RemoteControlPluginCatalogMemberInventory {
  skills: RemoteControlPluginCatalogSkillMember[];
  commands: RemoteControlPluginCatalogMarkdownMember[];
  agents: RemoteControlPluginCatalogMarkdownMember[];
  apps?: RemoteControlPluginCatalogMarkdownMember[];
  hooks: RemoteControlPluginCatalogHookMember[];
  mods?: RemoteControlPluginCatalogModMember[];
  mcpServers: RemoteControlPluginCatalogMcpMember[];
  lspServers: RemoteControlPluginCatalogLspMember[];
}

export interface RemoteControlPluginCatalogMemberSummary {
  skills: number;
  commands: number;
  agents: number;
  apps?: number;
  hooks: number;
  mcpServers: number;
  lspServers: number;
}

export interface RemoteControlPluginCatalogCloudCapabilities {
  hasSkills: boolean;
  hasCommands: boolean;
  hasAgents: boolean;
  mcpOnly: boolean;
  hooksStripped: boolean;
}

export interface RemoteControlPluginCatalogUnifiedEntry extends RemoteControlMcpConnectionMetadata {
  harnessCompatibility?: HarnessCompatibility;
  id: string;
  kind: UnifiedEntryKind;
  origin: UnifiedEntryOrigin;
  state: UnifiedEntryState;
  name: string;
  description: string;
  source: { id: string; label: string };
  providerSupport: { claude: boolean; codex: boolean };
  cloudCapabilities: RemoteControlPluginCatalogCloudCapabilities;
  lastUpdated: string;
  memberSummary: RemoteControlPluginCatalogMemberSummary;
  memberInventory?: RemoteControlPluginCatalogMemberInventory;
  mcpServerRefs?: { serverId: string; configId: string }[];
  syncError?: string;
  sourceUrl?: string;
  license?: string;
  securityAudit?: SkillRiskInfo;
  selectionRef: UnifiedEntryRef;
}

export interface RemoteControlPluginCatalog {
  collections: RemoteControlPluginCatalogCollection[];
  skills: RemoteControlPluginCatalogSkill[];
  plugins: RemoteControlPluginCatalogPlugin[];
  mcpServers: RemoteControlPluginCatalogMcpServer[];
  entries?: RemoteControlPluginCatalogUnifiedEntry[];
}

export const REMOTE_CONTROL_CATALOG_CONTENT_MAX_BYTES = 256 * 1024;

export const REMOTE_CONTROL_CATALOG_RESULT_MAX_BYTES = 700 * 1024;

export interface RemoteControlPluginsListMarketplacesPayload {
  projectId: string;
}

export interface RemoteControlPluginsGetPluginDetailPayload {
  projectId: string;
  marketplaceId: string;
  pluginName: string;
}

export interface RemoteControlPluginsSharePluginPayload {
  projectId: string;
  marketplaceId: string;
  pluginName: string;
  scope: RemoteControlShareScope;
  teamId?: string;
  organizationId?: string;
}

export interface RemoteControlPluginsSharePluginResult {
  sharePath: string;
  shareUrl?: string;
}

export type RemoteControlShareScope = ShareAudience;

export interface RemoteControlSkillsShareSkillPayload {
  projectId: string;
  sourceId: string;
  skillName: string;
  scope: RemoteControlShareScope;
  teamId?: string;
  organizationId?: string;
}

export interface RemoteControlShareResult {
  sharePath?: string;
  shareUrl?: string;
  message?: string;
  failure?: ShareFailure;
}

export interface RemoteControlSharingListTeamsPayload {
  projectId: string;
  query?: string;
}

export type RemoteControlSharingListOrganizationsPayload =
  RemoteControlSharingListTeamsPayload;

export interface RemoteControlSharingAccountPayload {
  projectId: string;
}

export interface RemoteControlSharingAccountResult {
  organizationOwnershipPolicy?: {
    enabled: boolean;
    personalOrganizationId: string | null;
  };
  connected: boolean;
  id?: string;
  capabilities: string[];
  hasOrganization?: boolean;
  hasTeam?: boolean;
  organizationAccess?: ShareOrganizationAccess[];
}

export type RemoteControlSharingExistingSharePayload = {
  projectId: string;
} & (
  | { resourceType: 'skill'; sourceId: string; skillName: string }
  | { resourceType: 'plugin'; marketplaceId: string; pluginName: string }
  | { resourceType: 'collection'; collectionId: string }
  | {
      resourceType: 'pipeline';
      pipelineId: string;
      worktreeId?: string;
    }
);

export interface RemoteControlSharingExistingShare {
  audience: ShareAudience;
  target?: RemoteControlShareTargetRow;
  targetAudience?: 'team' | 'organization';
  publicLinkStale?: boolean;
  linkUrl?: string;
  publicLinkPinnedAt?: string;
  publicUrl?: string;
}

export interface RemoteControlSharingExistingShareResult {
  existingShare: RemoteControlSharingExistingShare | null;
}

export interface RemoteControlCollectionsSharePayload {
  projectId: string;
  collectionId: string;
  scope: RemoteControlShareScope;
  teamId?: string;
  organizationId?: string;
}

export interface RemoteControlPipelineSharePayload {
  projectId: string;
  worktreeId?: string;
  pipelineId: string;
  scope: RemoteControlShareScope;
  teamId?: string;
  organizationId?: string;
}

export interface RemoteControlShareTargetRow {
  id: string;
  name: string;
  organizationId?: string;
  secondaryLabel?: string;
}

export interface RemoteControlSharingListTargetsResult {
  targets: RemoteControlShareTargetRow[];
}

export interface RemoteControlPluginsReadComponentContentPayload {
  projectId: string;
  marketplaceId: string;
  pluginName: string;
  componentType: string;
  componentFile: string;
}

export interface RemoteControlSkillsListPayload {
  projectId: string;
}

export interface RemoteControlSkillsReadPayload {
  projectId: string;
  sourceId: string;
  skillName: string;
}

export interface RemoteControlMcpListServersPayload {
  projectId: string;
}

export interface RemoteControlMcpGetServerPayload {
  projectId: string;
  serverId: string;
}

export interface RemoteControlCollectionsListPayload {
  projectId: string;
}

export interface RemoteControlCollectionsGetPayload {
  projectId: string;
  collectionId: string;
}

export interface RemoteControlCollectionsApplyUpdatePayload {
  projectId: string;
  collectionId: string;
  expectedRevision: string;
}

export type RemoteControlCollectionsApplyUpdateResult =
  | {
      success: true;
      update: ApplyCollectionUpdateResult;
    }
  | {
      success: false;
      code:
        | 'invalid_payload'
        | 'permission_denied'
        | 'not_found'
        | 'conflict'
        | 'execution_failed';
      message: string;
      partialResourceEffects: string[];
    };

export interface RemoteControlCollectionsSavePayload {
  projectId: string;
  collection: {
    id?: string;
    expectedRevision?: string;
    name: string;
    description: string;
    skills: CollectionSkillRef[];
    plugins: CollectionPluginRef[];
    mcpServers: CollectionMcpRef[];
  };
}

export interface RemoteControlCatalogMarkdownContent {
  frontmatter: Record<string, unknown>;
  body: string;
  truncated: boolean;
}

export interface RemoteControlMarketplacePluginMcpServer {
  name: string;
  type: 'command' | 'http';
  url?: string;
}

export interface RemoteControlMarketplacePluginSkill {
  name: string;
  description: string;
}

export interface RemoteControlPluginHarnessRow {
  readonly id: string;
  readonly name: string;
  readonly installation:
    | 'Installed'
    | 'Not installed'
    | 'Not supported'
    | 'Unknown until added';
  readonly note?: string;
  readonly failureDetail?: string;
}

export interface RemoteControlMarketplacePluginRow extends Pick<
  PluginInfo,
  | 'name'
  | 'displayName'
  | 'tryNowPrompt'
  | 'description'
  | 'version'
  | 'author'
  | 'category'
  | 'logoUrl'
  | 'marketplaceId'
  | 'builtIn'
  | 'curated'
  | 'recommended'
  | 'providerSupport'
> {
  harnessCompatibility?: HarnessCompatibility;
  harnessRows?: readonly RemoteControlPluginHarnessRow[];
  companionKeys?: readonly string[];
  installed: boolean;
  parked?: boolean;
  shareable?: boolean;
  sharing?: MarketplaceEntryShareResolution;
  foldedMcp?: { key: string; sharing: MarketplaceEntryShareResolution };
  shareSourceLabel?: string;
  externalSourceUrl?: string;
  marketplacePackageSourceUrl?: string;
  mcpServers?: RemoteControlMarketplacePluginMcpServer[];
  skills?: RemoteControlMarketplacePluginSkill[];
}

export type RemoteControlMarketplaceProviderStatusRow = Pick<
  MarketplaceProviderStatus,
  'provider' | 'state' | 'accepted' | 'pluginCount' | 'lastCheckedAt' | 'error'
>;

export interface RemoteControlMarketplaceRow extends Pick<
  MarketplaceInfo,
  | 'id'
  | 'name'
  | 'description'
  | 'sourceType'
  | 'sourceUrl'
  | 'builtIn'
  | 'curated'
  | 'removable'
  | 'lastUpdated'
  | 'pluginCount'
  | 'validProviders'
> {
  providerStatus: {
    claude: RemoteControlMarketplaceProviderStatusRow;
    codex: RemoteControlMarketplaceProviderStatusRow;
  };
  plugins: RemoteControlMarketplacePluginRow[];
}

export interface RemoteControlPluginsListMarketplacesResult {
  marketplaces: RemoteControlMarketplaceRow[];
  lastRefreshed: string;
  truncated?: boolean;
}

export interface RemoteControlPluginDetailResult {
  marketplaceId: string;
  marketplaceName: string;
  plugin: RemoteControlMarketplacePluginRow;
  homepage?: string;
  details: PluginDetails | null;
  readme: { body: string; truncated: boolean } | null;
  harnesses?: AgentExecutionHarness[];
  opencodeCommandHooks?: boolean;
  harnessInstallation?: { claude: boolean; codex: boolean };
  harnessInstalls?: ItemHarnessInstalls;
  codexCompatDisabled?: boolean;
  truncated?: boolean;
}

export type RemoteControlSkillRow = Pick<
  InstalledSkillInfo,
  | 'harnessCompatibility'
  | 'name'
  | 'sourceId'
  | 'description'
  | 'source'
  | 'installedAt'
  | 'updatedAt'
  | 'updateAvailable'
  | 'builtIn'
  | 'custom'
  | 'installedFromShare'
> & {
  shareable?: boolean;
  sharing?: MarketplaceEntryShareResolution;
  shareRemoteId?: string;
};

export interface RemoteControlSkillsListResult {
  skills: RemoteControlSkillRow[];
  truncated?: boolean;
}

export type RemoteControlMcpServerRow = McpServerIndexEntry & {
  status?: RemoteControlMcpServerStatus;
  sharing?: MarketplaceEntryShareResolution;
};

export interface RemoteControlMcpListServersResult {
  servers: RemoteControlMcpServerRow[];
  providerConnectors?: Array<{
    provider: ProviderConnectorListResult['provider'];
    connectors: Array<
      Pick<
        ProviderConnectorListResult['connectors'][number],
        'displayName' | 'connected'
      >
    >;
  }>;
  truncated?: boolean;
}

export interface RemoteControlMcpOAuthConfigSummary {
  hasClientId: boolean;
  hasClientSecret: boolean;
  authorizationUrl?: string;
  tokenUrl?: string;
  scopes?: string[];
  audience?: string;
}

export interface RemoteControlMcpCuratedMetadata {
  key: string;
  logoUrl?: string;
  docsUrl?: string;
  supportUrl?: string;
  privacyPolicyUrl?: string;
  authorName?: string;
  authorUrl?: string;
  requiresProviderAuth?: boolean;
}

export interface RemoteControlMcpServerConfigDetail {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  envVarNames: string[];
  extraArgCount: number;
  extraHeaderNames: string[];
  hasExtraHeaders?: boolean;
  hasAuthToken: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface RemoteControlMcpServerDetail {
  managementTarget?: { serverId: string; testConfigIds: string[] };
  status?: RemoteControlMcpServerStatus;
  sharing?: MarketplaceEntryShareResolution;
  id: string;
  name: string;
  description: string;
  type: McpServerType;
  scope?: McpServerScope;
  command?: string;
  argCount?: number;
  url?: string;
  headerNames?: string[];
  oauth?: RemoteControlMcpOAuthConfigSummary;
  curated?: RemoteControlMcpCuratedMetadata;
  httpAuthHandler?: McpHttpAuthHandler;
  createdAt?: string;
  updatedAt?: string;
  configs: RemoteControlMcpServerConfigDetail[];
  toolNames?: string[];
  toolsUnavailable?: true;
}

export const REMOTE_CONTROL_MCP_TOOL_NAMES_MAX = 200;
export const REMOTE_CONTROL_MCP_TOOL_NAME_MAX_LENGTH = 128;

export interface RemoteControlMcpGetServerResult {
  server: RemoteControlMcpServerDetail;
  truncated?: boolean;
}

export type RemoteControlCollectionRow = CollectionIndexEntry & {
  shareable?: boolean;
  hasExistingShare?: boolean;
  shareRemoteId?: string;
};

export interface RemoteControlCollectionsListResult {
  collections: RemoteControlCollectionRow[];
  truncated?: boolean;
}

export interface RemoteControlCollectionsSaveResult {
  collection: CollectionConfig;
}

export interface RemoteControlCollectionsGetResult {
  collection: CollectionConfig;
  truncated?: boolean;
}

export interface RemoteControlPluginsInstallBuiltinPayload {
  projectId: string;
  marketplaceId: string;
  pluginName: string;
  providers: PluginProvider[];
}

export interface RemoteControlPluginsInstallExternalPayload {
  projectId: string;
  marketplaceId: string;
  pluginName: string;
}

export interface RemoteControlPluginMutationResult {
  plugin: RemoteControlMarketplacePluginRow;
}

export interface RemoteControlMarketplaceAddPayload {
  projectId: string;
  repo: string;
}

export interface RemoteControlMarketplaceUpdatePayload {
  projectId: string;
  marketplaceId: string;
}

export interface RemoteControlMarketplaceRemovePayload {
  projectId: string;
  marketplaceId: string;
  providers?: PluginProvider[];
}

export interface RemoteControlMarketplaceRefreshAllPayload {
  projectId: string;
}

export interface RemoteControlMarketplaceMutationResult {
  marketplace: RemoteControlMarketplaceRow;
  truncated?: boolean;
}

export interface RemoteControlMarketplaceRemoveResult {
  removed: true;
  alreadyAbsent?: boolean;
}

export interface RemoteControlMcpSetConfigEnabledPayload {
  projectId: string;
  serverId: string;
  configId: string;
  enabled: boolean;
}

export interface RemoteControlMcpSetConfigEnabledResult {
  server: RemoteControlMcpServerDetail;
  truncated?: boolean;
}

export interface RemoteControlStandaloneChatCreatePayload {
  projectLocalId: string;
  chatId: string;
  sidebarItemGroupId?: string;
  workEntryId?: string;
  sidebarItemGroupName?: RemoteControlTaskSidebarItemGroupName;
  firstChat?: RemoteControlTaskFirstChat;
}

export interface RemoteControlStandaloneChatCreateResult {
  ok: true;
  chatId: string;
  projectLocalId: string;
  projectId: string;
  worktreeId: string;
  workEntryId: string;
  chat?: RemoteControlTaskFirstChatResult;
  chatError?: string;
  groupError?: string;
}

export interface RemoteControlStandaloneChatSendPayload extends SidebarItemGroupCreationOptions {
  projectLocalId?: string;
  projectId?: string;
  chatId: string;
  userMessageId?: string;
  fileReferences?: RemoteControlChatFileReference[];
  cloudAttachments?: RemoteControlChatCloudAttachmentRef[];
  message: string;
  model?: string;
  modelConfig?: RemoteControlAgentModelConfig;
  inputMode?: 'typed' | 'voice';
  sendWhileRunning?: SendWhileRunning;
  steerTurnId?: string;
  providerType?: RemoteControlChatAgentProviderType;
  thinkingLevel?: RemoteControlChatThinkingLevel;
}

export interface RemoteControlStandaloneChatArchivePayload {
  chatId: string;
  workEntryId: string;
  projectLocalId: string;
}

export interface RemoteControlStandaloneChatArchiveResult {
  ok: true;
  chatId: string;
  projectLocalId: string;
  workEntryId: string;
  alreadyArchived?: true;
}

export interface RemoteControlArchivedWorkEntriesListPayload {
  projectLocalId: string;
  offset?: number;
}

export interface RemoteControlArchivedWorkEntry {
  id: string;
  title: string;
  state: 'archived' | 'deleted';
  archivedAt: string;
  expiresAt?: string;
  legacyChat?: true;
}

export interface RemoteControlArchivedWorkEntriesListResult {
  items: RemoteControlArchivedWorkEntry[];
  nextOffset: null;
}

export interface RemoteControlStandaloneChatCancelPayload {
  projectLocalId?: string;
  projectId?: string;
  chatId: string;
}

export interface RemoteControlStandaloneChatSetModelPayload {
  projectLocalId?: string;
  projectId?: string;
  chatId: string;
  model: RemoteControlChatModel;
  executionHarness?: AgentExecutionHarness;
}

export interface RemoteControlStandaloneChatSetPluginSelectionsPayload {
  deferredToolsAllowed?: boolean;
  projectLocalId?: string;
  projectId?: string;
  chatId: string;
  selections: RemoteControlChatTabPluginSelections;
  basedOnChatPlugins?: RemoteControlPluginSaveBase;
}

export interface RemoteControlTerminalOpenPayload {
  relativeCwd?: string;
  projectId: string;
  worktreeId: string;
  selectedRepoId?: string;
  cols: number;
  rows: number;
}

export interface RemoteControlTerminalWritePayload {
  terminalId: string;
  data: string;
}

export interface RemoteControlTerminalResizePayload {
  terminalId: string;
  cols: number;
  rows: number;
}

export interface RemoteControlTerminalClosePayload {
  terminalId: string;
}

export interface RemoteControlScriptRunPayload {
  target: 'project' | 'workspace-repo' | 'workspace-root';
  scriptName: string;
  projectId?: string;
  worktreeId?: string;
  workspaceId?: string;
  repoId?: string;
}

export interface RemoteControlScriptCancelPayload {
  projectId: string;
  worktreeId: string;
  scriptKey: string;
}

export interface RemoteControlScriptSourceInfoPayload {
  target: 'project' | 'workspace-repo' | 'workspace-root';
  scriptName: string;
  projectId?: string;
  worktreeId?: string;
  workspaceId?: string;
  repoId?: string;
}

export interface RemoteControlScriptLogRequestPayload {
  scriptKey: string;
  projectId?: string;
  worktreeId?: string;
  afterLine?: number;
}

export interface RemoteControlHookRunPayload {
  target: 'project' | 'workspace-repo' | 'workspace-root';
  triggerName: string;
  projectId?: string;
  worktreeId?: string;
  workspaceId?: string;
  repoId?: string;
}

export interface RemoteControlHookCancelPayload {
  projectId: string;
  worktreeId: string;
  hookKey: string;
}

export interface RemoteControlHookPausePayload {
  projectId: string;
  worktreeId: string;
  hookKey?: string;
  all?: boolean;
}

export interface RemoteControlHookSourceInfoPayload {
  target: 'project' | 'workspace-repo' | 'workspace-root';
  triggerName: string;
  projectId?: string;
  worktreeId?: string;
  workspaceId?: string;
  repoId?: string;
}

export interface RemoteControlPlanListPayload {
  projectId: string;
  worktreeId: string;
}

export interface RemoteControlPlanGetPayload extends RemoteControlPlanListPayload {
  planId: string;
  revisionNumber?: number;
}

export interface RemoteControlPlanCreatePayload extends RemoteControlPlanListPayload {
  source: string;
  content: string;
  title?: string;
  reviewStatus?: string;
  linkedExecutionId?: string;
}

export interface RemoteControlPlanUpdatePayload extends Omit<
  RemoteControlPlanGetPayload,
  'revisionNumber'
> {
  content?: string;
  title?: string;
  source?: string;
  reviewStatus?: string;
  linkedExecutionId?: string;
  approvedAt?: string | null;
  dismissedAt?: string | null;
  hidden?: boolean;
  chatId?: string;
  initiationSource?: 'user';
}

export type RemoteControlPlanDeletePayload = Omit<
  RemoteControlPlanGetPayload,
  'revisionNumber'
>;

export type RemoteControlPlanOpenPayload = RemoteControlPlanGetPayload;

export interface RemoteControlWorkspaceItemsListNotesPayload {
  projectId: string;
}

export interface RemoteControlWorkspaceItemsReadNotePayload {
  projectId: string;
  noteId: string;
}

export interface RemoteControlWorkspaceItemsListPromptsPayload {
  projectId: string;
}

export interface RemoteControlWorkspaceItemsReadPromptPayload {
  projectId: string;
  promptId: string;
}

export interface RemoteControlWorkspaceItemsListAttachmentsPayload {
  projectId: string;
  worktreeId: string;
}

export interface RemoteControlWorkspaceItemOrigin {
  worktreeId: string;
  branchName: string;
  worktreeExists: boolean;
}

export interface RemoteControlWorkspaceNoteItem {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  origin?: RemoteControlWorkspaceItemOrigin;
}

export interface RemoteControlWorkspacePromptItem {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  origin?: RemoteControlWorkspaceItemOrigin;
}

export interface RemoteControlWorkspaceAttachmentItem {
  filename: string;
  sizeBytes: number;
  createdAt: string;
}

export interface RemoteControlWorkspaceItemsListNotesResult {
  ok: true;
  notes: RemoteControlWorkspaceNoteItem[];
  truncated?: boolean;
}

export interface RemoteControlWorkspaceItemsReadNoteResult {
  ok: true;
  meta: RemoteControlWorkspaceNoteItem;
  content: string;
  truncated: boolean;
}

export interface RemoteControlWorkspaceItemsListPromptsResult {
  ok: true;
  prompts: RemoteControlWorkspacePromptItem[];
  truncated?: boolean;
}

export interface RemoteControlWorkspaceItemsReadPromptResult {
  ok: true;
  meta: RemoteControlWorkspacePromptItem;
  content: string;
  truncated: boolean;
}

export interface RemoteControlWorkspaceItemsListAttachmentsResult {
  ok: true;
  attachments: RemoteControlWorkspaceAttachmentItem[];
  truncated?: boolean;
}

export interface RemoteControlPipelineInstallCuratedPayload {
  key: string;
  expectedContentHash: string;
}

export interface RemoteControlPipelineInstallCuratedResult {
  pipelineId: string;
}

export interface RemoteControlPipelineListPayload {
  projectId?: string;
  worktreeId?: string;
  limit?: number;
}

export interface RemoteControlPipelineGetPayload {
  pipelineId: string;
  projectId: string;
  worktreeId?: string;
}

export interface RemoteControlPipelineRunPayload {
  pipelineId: string;
  fileReferences?: RemoteControlChatFileReference[];
  cwd?: string;
  inputs?: Record<string, string>;
  modelConfig?: RemoteControlAgentModelConfig;
  codexFastModeEnabled?: boolean;
  projectId?: string;
  worktreeId?: string;
  planId?: string;
  sharedPipeline?: { serverId: string; remoteId: string };
  expectedRevision?: string;
  definitionWorktreeId?: string;
  targetId?: string;
  eventName?: 'task_ready' | 'plan_ready';
  eventData?: {
    task_ready?: {
      task_text?: string;
    };
    plan_ready?: {
      plan_text?: string;
      planId?: string;
    };
  };
}

export interface RemoteControlPipelineCancelPayload {
  executionId: string;
}

export interface RemoteControlPipelineExecutionGetPayload {
  executionId: string;
}

export interface RemoteControlPipelineExecutionListPayload {
  projectId?: string;
  worktreeId?: string;
  limit?: number;
}

export type RemoteControlPipelineChatFollowUpOutput = 'plan' | 'report';

export interface RemoteControlPipelineChatFollowUpPreparePayload {
  projectId: string;
  worktreeId: string;
  executionId: string;
  output: RemoteControlPipelineChatFollowUpOutput;
}

export interface RemoteControlPipelineChatFollowUpPrepareResult {
  executionId: string;
  projectId: string;
  worktreeId: string;
  output: RemoteControlPipelineChatFollowUpOutput;
  prompt: string;
  chatId?: string;
}

export interface RemoteControlPipelinePauseResponse {
  checkpointId: string;
  jobId: string;
  stepId: string;
  answers?: Record<string, string | number | boolean>;
}

export interface RemoteControlPipelineResumePayload {
  executionId: string;
  pauseResponses?: RemoteControlPipelinePauseResponse[];
}

export interface RemoteControlPipelineRetryPayload {
  executionId: string;
}

export interface RemoteControlPipelineRerunPayload {
  executionId: string;
}

export interface RemoteControlPipelineLogRequestPayload {
  executionId: string;
  jobId: string;
  stepId: string;
  attempt?: number;
  iteration?: number;
}

export type RemoteControlPipelineContentSource =
  | { kind: 'step_output'; jobId: string; stepId: string }
  | { kind: 'report' };

export const REMOTE_CONTROL_PIPELINE_CONTENT_PAGE_MAX_CHARS = 96 * 1024;

export interface RemoteControlPipelineContentReadPayload {
  projectId: string;
  worktreeId: string;
  executionId: string;
  source: RemoteControlPipelineContentSource;
  offset?: number;
  revision?: string;
}

export interface RemoteControlPipelineContentReadResult {
  format: 'markdown' | 'text';
  content: string;
  offset: number;
  nextOffset: number;
  length: number;
  revision: string;
}

export type RemoteControlDiffRequestPayload =
  | {
      kind: 'activity';
      projectId: string;
      worktreeId: string;
      filePath: string;
      source: 'uncommitted' | 'committed' | 'combined';
      repoId?: string;
    }
  | {
      kind: 'turn';
      projectId: string;
      worktreeId: string;
      filePath: string;
      startTree: string;
      endTree: string;
      repoId?: string;
    };

export interface RemoteControlDiffReadPayload {
  workspaceId: string;
  worktreeId: string;
  repoId?: string;
  path?: string;
  source?: 'uncommitted' | 'committed' | 'combined';
}

export const REMOTE_CONTROL_CAPABILITY_PR_WORKTREE_ACTIONS =
  'pr_worktree_actions' as const;

export const REMOTE_CONTROL_CAPABILITY_PR_STATUS_PUSH =
  'pr_status_push_v1' as const;

export type RemoteControlPrCreateBlockedReason =
  | 'pr_open'
  | 'pr_status_unavailable'
  | 'no_remote'
  | 'detached_head'
  | 'base_branch'
  | 'no_changes'
  | 'needs_pull'
  | 'worktree_asleep';

export type RemoteControlPrMergeBlockedReason =
  | 'no_pr'
  | 'draft'
  | 'conflicts'
  | 'checks_failing'
  | 'checks_pending'
  | 'review_pending'
  | 'local_changes'
  | 'other_repo_changes'
  | 'not_ready';

export interface RemoteControlWorktreePrActionsState {
  busy: boolean;
  repos: Array<
    RemoteControlPullRequestRepo & {
      baseBranch?: string;
      headBranch: string;
      canCreate: boolean;
      canMerge: boolean;
      mergeWarning: boolean;
      createBlockedReason?: RemoteControlPrCreateBlockedReason;
      mergeBlockedReason?: RemoteControlPrMergeBlockedReason;
      headSha?: string | null;
      prHeadSha?: string | null;
      dirty?: boolean;
      ahead?: number | null;
      behind?: number | null;
      published?: boolean;
      commitsAhead?: boolean;
    }
  >;
}

export interface RemoteControlPrActionBase {
  workspaceLocalId: string;
  worktreeLocalId: string;
  repoIds?: string[];
  expectedHeadSha?: string;
}

export type RemoteControlPrActionPayload =
  | (RemoteControlPrActionBase & { action: 'get_actions' })
  | (RemoteControlPrActionBase & {
      action: 'create_auto';
      expectedBaseBranch: string;
      expectedHeadBranch: string;
    })
  | (RemoteControlPrActionBase & {
      action: 'merge';
      expectedBaseBranch: string;
      expectedHeadBranch: string;
      expectedPrNumber: number;
      confirmUnresolvedComments?: boolean;
    })
  | (RemoteControlPrActionBase & {
      action: 'create';
      title: string;
      body: string;
      draft?: boolean;
    })
  | (RemoteControlPrActionBase & {
      action: 'commit_and_push';
      commitMessage: string;
    })
  | (RemoteControlPrActionBase & {
      action: 'commit';
      commitMessage?: string;
      push?: boolean;
      pullFirst?: boolean;
    })
  | (RemoteControlPrActionBase & {
      action: 'cancel';
    })
  | (RemoteControlPrActionBase & { action: 'push' })
  | (RemoteControlPrActionBase & { action: 'pull' })
  | (RemoteControlPrActionBase & {
      action: 'update_base_branch';
      baseBranch: string;
      rebaseOntoNewBase?: boolean;
    });

export type RemoteControlPrAction = RemoteControlPrActionPayload['action'];

export interface RemoteControlPrRefreshPayload {
  workspaceLocalId: string;
  worktreeLocalId: string;
}

export interface RemoteControlSummaryRefreshPayload {
  projectId: string;
  worktreeId: string;
}

export interface RemoteControlPrCreatePayload {
  workspaceLocalId: string;
  worktreeLocalId: string;
  title: string;
  body: string;
  draft?: boolean;
}

export interface RemoteControlFileLinkResolvePayload {
  projectId: string;
  worktreeId: string;
  href: string;
  chatId?: string;
}

export interface RemoteControlFileLinkResolution {
  fileRootLocalId: string;
  relativePath: string;
}

export interface RemoteControlFileRootsPayload {
  projectId: string;
  worktreeId: string;
}

export interface RemoteControlFileDirectoryPayload {
  projectId: string;
  worktreeId: string;
  repoId: string;
  relativeDir: string;
  wake?: boolean;
}

export interface RemoteControlFileReadPayload {
  projectId: string;
  worktreeId: string;
  repoId?: string;
  fileRootLocalId?: string;
  relativePath: string;
}

export type RemoteControlCodeViewerSelection =
  | {
      readonly kind: 'file';
      readonly title: string;
      readonly mediaType?: string;
      readonly reveal?: { readonly line: number; readonly lineEnd?: number };
      readonly request: RemoteControlFileReadPayload;
    }
  | {
      readonly kind: 'diff';
      readonly title: string;
      readonly request: RemoteControlDiffReadPayload & {
        readonly source: 'uncommitted' | 'committed';
      };
    };

export type RemoteControlFilePreviewPayload = RemoteControlFileReadPayload;

export interface RemoteControlFileSavePayload extends RemoteControlFileReadPayload {
  content: string;
  expectedVersion?: string;
  expectedModifiedAtMs?: number;
}

export interface RemoteControlFileMutationPayload {
  projectId: string;
  worktreeId: string;
  fileRootLocalId: string;
  relativePath: string;
}
export type RemoteControlFileCreatePayload = RemoteControlFileMutationPayload;
export type RemoteControlFileMkdirPayload = RemoteControlFileMutationPayload;
export interface RemoteControlFileRenamePayload extends RemoteControlFileMutationPayload {
  toRelativePath: string;
}
export interface RemoteControlFileDeletePayload extends RemoteControlFileMutationPayload {
  recursive?: boolean;
}
export interface RemoteControlFileMutationResult {
  fileRootLocalId: string;
  path: string;
  kind: 'create' | 'mkdir' | 'rename' | 'delete';
  fromPath?: string;
  modifiedAt?: string;
}
export interface RemoteControlFileIndexPayload {
  projectId: string;
  worktreeId: string;
  fileRootLocalId: string;
  q?: string;
  limit?: number;
  refresh?: boolean;
}
export interface RemoteControlFileIndex {
  fileRootLocalId: string;
  paths: string[];
  truncated: boolean;
}

export interface RemoteControlEditorListSlashCommandsPayload {
  projectId: string;
  worktreeId: string;
  providerType?: RemoteControlChatAgentProviderType;
}

export interface RemoteControlEditorSlashCommandOption {
  name: string;
  description?: string;
  displayName?: string;
  insertText?: string;
  category?: string;
}

export type RemoteControlInvocableChatTarget =
  | { kind: 'worktree'; projectId: string; worktreeId: string; chatId: string }
  | { kind: 'standalone'; projectLocalId: string; chatId: string };

export interface RemoteControlEditorListInvocablesPayload {
  target: RemoteControlInvocableChatTarget;
  providerType?: RemoteControlChatAgentProviderType;
}

export interface RemoteControlEditorInvocableOption extends RemoteControlEditorSlashCommandOption {
  pluginName?: string;
  memberName?: string;
  section: 'discovered' | 'available';
  entryId?: string;
  requiresResolution?: true;
}

export interface RemoteControlEditorListInvocablesResult {
  commands: RemoteControlEditorInvocableOption[];
  stale: boolean;
  rebuilding: boolean;
  builtAt?: string;
  truncated?: true;
  skippedMods?: RemoteControlEditorSkippedMod[];
}

export interface RemoteControlEditorSkippedMod {
  pluginId: string;
  reason: string;
}

export interface RemoteControlEditorResolveInvocablePayload {
  target: RemoteControlInvocableChatTarget;
  entryId: string;
  providerType?: RemoteControlChatAgentProviderType;
}

export interface RemoteControlEditorResolveInvocableResult {
  insertText: string;
  invocationKey: string;
  pluginSelections?: RemoteControlChatTabPluginSelections;
}

export interface RemoteControlEditorListFileMentionsPayload {
  projectId: string;
  worktreeId: string;
  query?: string;
  limit?: number;
  selector?: {
    repoId: string;
    relativePath: string;
    kind: 'file' | 'directory';
  };
  rebind?: {
    sourceProjectId: string;
    sourceWorktreeId: string;
    fileReferences: RemoteControlChatFileReference[];
  };
}

export interface RemoteControlEditorFileMentionOption {
  repoId: string;
  repoName: string;
  relativePath: string;
  filename: string;
  referenceId: string;
  kind?: 'file' | 'directory';
  isAttachment?: boolean;
}

export interface RemoteControlEditorFileMentionsResult {
  files: RemoteControlEditorFileMentionOption[];
  fileReferences?: RemoteControlChatFileReference[];
}

export interface RemoteControlSetViewModePayload {
  viewMode: RemoteControlViewMode;
}

export interface RemoteControlSetSectionOrderPayload {
  workspaceLocalId: string;
  order: string[];
}

export const REMOTE_CONTROL_CAPABILITY_WORKTREE_BASE_BRANCH =
  'worktree_base_branch_catalog_v1';
export const REMOTE_CONTROL_CAPABILITY_WORKTREE_BASE_BRANCH_V2 =
  'worktree_base_branch_v2';
export const REMOTE_CONTROL_WORKTREE_BASE_BRANCH_ENCODING = 'explicit-v2';

export function supportsRemoteControlWorktreeBaseBranch(
  capabilities: Readonly<Record<string, unknown>> | null | undefined,
): boolean {
  return (
    capabilities?.[REMOTE_CONTROL_CAPABILITY_WORKTREE_BASE_BRANCH_V2] === true
  );
}

export interface WorktreeBaseBranchTarget {
  branchName: string;
  isRemote: boolean;
}

export function isExplicitWorktreeBaseBranch(value: string): boolean {
  return value.startsWith('local:') || value.startsWith('remote:');
}

export function encodeWorktreeBaseBranch(
  target: WorktreeBaseBranchTarget,
): string {
  return `${target.isRemote ? 'remote' : 'local'}:${target.branchName}`;
}

export function decodeWorktreeBaseBranch(
  value: string,
): WorktreeBaseBranchTarget | null {
  const exactLocal = value.startsWith('local:');
  const exactRemote = value.startsWith('remote:');
  const branch = value;
  const isRemote = exactRemote || branch.startsWith('origin/');
  const branchName = exactLocal
    ? branch.slice('local:'.length)
    : exactRemote
      ? branch.slice('remote:'.length)
      : branch.startsWith('origin/')
        ? branch.slice('origin/'.length)
        : branch;
  if (
    !branchName ||
    branchName === 'HEAD' ||
    branchName.startsWith('-') ||
    /[~^:?*[\\]/.test(branchName) ||
    Array.from(branchName).some((character) => {
      const code = character.charCodeAt(0);
      return code <= 0x20 || code === 0x7f;
    })
  )
    return null;
  return { branchName, isRemote };
}

export interface RemoteControlBranchEntry {
  name: string;
  isRemote: boolean;
  isCurrent: boolean;
  isUsedByWorktree: boolean;
  hasLocalRef: boolean;
  hasRemoteRef: boolean;
}

export interface RemoteControlWorktreeBranchesListPayload {
  workspaceId: string;
  baseBranchEncoding?: typeof REMOTE_CONTROL_WORKTREE_BASE_BRANCH_ENCODING;
}

export interface RemoteControlWorktreeBranchesListResult {
  supported: boolean;
  branches: RemoteControlBranchEntry[];
  defaultBranch: string | null;
  truncated?: boolean;
}

export interface RemoteControlWorktreeCreatePayload extends SidebarItemGroupCreationOptions {
  workspaceId: string;
  model?: RemoteControlChatModel;
  modelSelectionMode?: 'auto';
  modelConfig?: RemoteControlAgentModelConfig;
  existingWorktreeIds?: string[];
  baseWorktreeId?: string;
  baseBranch?: string;
  baseBranchEncoding?: typeof REMOTE_CONTROL_WORKTREE_BASE_BRANCH_ENCODING;
  creditRecoveryIntent?: 'new-task';
  forkOpenTabs?: boolean;
  chatId?: string;
  worktreeId?: string;
  existingBranch?: string;
  existingBranchEncoding?: typeof REMOTE_CONTROL_WORKTREE_BASE_BRANCH_ENCODING;
  pullRequest?: {
    number: number;
    as: 'checkout' | 'base';
    repository?: RemoteControlRepositoryIdentity;
  };
  sidebarItemGroupName?: RemoteControlTaskSidebarItemGroupName;
  firstChat?: RemoteControlTaskFirstChat;
}

export interface RemoteControlTaskSidebarItemGroupName {
  name: string;
  color?: SidebarItemGroupColor;
}

export interface RemoteControlTaskFirstChat {
  chatId: string;
  userMessageId: string;
  text: string;
  planMode?: boolean;
  model?: RemoteControlChatModel;
  providerType?: RemoteControlChatAgentProviderType;
  modelConfig?: RemoteControlAgentModelConfig;
  pluginSelections?: RemoteControlChatTabPluginSelections;
}

export interface RemoteControlTaskFirstChatResult {
  chatId: string;
  userMessageId: string;
  delivery: 'started' | 'queued';
}

export interface RemoteControlWorktreeCreateResult {
  id: string;
  branchName: string;
  createdAt?: string;
  trackedBaseBranch?: string | null;
  setupPhase?: 'git-pending' | 'git-ready';
  chat?: RemoteControlTaskFirstChatResult;
  groupError?: string;
  chatError?: string;
}

export interface RemoteControlWorkEntryUpdatePayload {
  projectLocalId: string;
  entryId: string;
  title?: string | null;
}

export interface RemoteControlWorkEntryDeletePayload {
  projectLocalId: string;
  entryId: string;
  archive: boolean;
}

export interface RemoteControlSidebarItemGroupsAssignNamedPayload {
  scope: SidebarItemGroupScope;
  itemId: string;
  name: string;
  color?: SidebarItemGroupColor;
}

export interface RemoteControlSidebarItemGroupsAssignNamedResult {
  group: SidebarItemGroup;
  created: boolean;
}

export interface RemoteControlTaskRefsListPayload {
  workspaceId: string;
  kind?: 'branch' | 'pr';
  query?: string;
  limit: number;
  offset: number;
}

export type RemoteControlTaskRef =
  | {
      kind: 'branch';
      name: string;
      local: boolean;
      remote: boolean;
      isDefault: boolean;
      checkedOut?: true;
      checkedOutWorktreeId?: string;
    }
  | {
      kind: 'pr';
      number: number;
      title: string;
      headBranch: string;
      baseBranch: string;
      draft: boolean;
      updatedAt?: string;
      checkedOutWorktreeId?: string;
    };

export interface RemoteControlTaskRefsListResult {
  items: RemoteControlTaskRef[];
  nextOffset?: number;
  exactBranchTargets?: true;
}

export interface RemoteControlWorktreeArchivePayload {
  recovery?: WorktreeRecoveryRequest;
  expectedBranchName?: string;
  deleteBranch?: boolean;
  deleteWithoutRetentionIfMissing?: boolean;
  mode?: 'archive' | 'delete';
  workspaceId: string;
  worktreeId: string;
  expectedCreatedAt?: string;
  typedRefusal?: boolean;
}

export interface RemoteControlOrgProjectsFindRepositoryOwnerPayload {
  remoteUrl: string;
}

export interface RemoteControlWorkspaceReorderPayload {
  activeWorkspaceId: string;
  overWorkspaceId: string;
}

export interface RemoteControlWorktreeUpdatePayload {
  workspaceId: string;
  worktreeId: string;
  label?: string | null;
  hidden?: boolean;
  trackedBaseBranch?: string | null;
  trackedRepoBaseBranches?: Record<string, string | null>;
}

export interface RemoteControlWorktreeReorderPayload {
  workspaceId: string;
  activeWorktreeId: string;
  overWorktreeId: string;
}

export type RemoteControlWorkspaceCreatePayload = {
  kind: 'remote-clone';
  remoteUrl: string;
};

export interface RemoteControlWorkspaceDeletePayload {
  confirmedRepositories?: ConfirmedRepositories;
  discardPendingRecovery?: ProjectDeletionPendingRecovery[];
  mode?: 'archive' | 'delete';
  workspaceId: string;
  supersedeInterruptedDeletion?: string;
}

export interface RemoteControlWorkspaceUpdatePayload {
  workspaceId: string;
  name?: string;
  color?: string;
  collapsed?: boolean;
}

export interface RemoteControlWorkspaceClaudeMdGetPayload {
  workspaceId: string;
}

export interface RemoteControlWorkspaceClaudeMdSavePayload {
  workspaceId: string;
  content: string;
}

export interface RemoteControlWorkspaceScriptsGetPayload {
  workspaceId: string;
  worktreeId?: string;
}

export interface RemoteControlWorkspaceScriptsSavePayload {
  workspaceId: string;
  commands: Record<string, string>;
}

export interface RemoteControlCommandPayloadMap {
  'portal.personal_organization.projects.list': Record<string, never>;
  'portal.personal_organization.projects.convert': PersonalProjectConversionRequest;
  'portal.personal_organization.projects.status': PersonalProjectStatusRequest;
  'portal.org_projects.shared_multi_repo': RemoteControlSharedMultiRepoCommand;
  'portal.org_projects.find_repository_owner': RemoteControlOrgProjectsFindRepositoryOwnerPayload;
  'portal.sidebar.item_groups.list': { scope: SidebarItemGroupScope };
  'portal.sidebar.item_groups.create': SidebarItemGroupCreateRequest;
  'portal.sidebar.item_groups.update': SidebarItemGroupUpdateRequest;
  'portal.sidebar.item_groups.ungroup': {
    scope: SidebarItemGroupScope;
    groupId: string;
  };
  'portal.sidebar.item_groups.move_item': SidebarItemGroupMoveItemRequest;
  'portal.sidebar.item_groups.move_group': SidebarItemGroupMoveRequest;
  'portal.sidebar.item_groups.assign_named': RemoteControlSidebarItemGroupsAssignNamedPayload;
  'portal.state.request': RemoteControlStateRequestPayload;
  'portal.chat.send': RemoteControlChatSendPayload;
  'portal.chat.cancel': RemoteControlChatCancelPayload;
  'portal.chat.cancel_turn': RemoteControlChatCancelTurnPayload;
  'portal.watcher.delete': RemoteControlWatcherDeletePayload;
  'portal.chat.mark_read': RemoteControlChatMarkReadPayload;
  'portal.chat.set_unread': RemoteControlChatSetUnreadPayload;
  'portal.chat.visual.read': RemoteControlChatVisualReadPayload;
  'portal.chat.queue.cancel': RemoteControlChatQueueEntryPayload;
  'portal.chat.queue.edit': RemoteControlChatQueueEditPayload;
  'portal.chat.queue.force': RemoteControlChatQueueEntryPayload;
  'portal.chat.queue.steer': RemoteControlChatQueueEntryPayload;
  'portal.chat.input_delivery': RemoteControlChatInputDeliveryPayload;
  'portal.chat.queue.set_edit_lock': RemoteControlChatQueueSetEditLockPayload;
  'portal.chat.set_model': RemoteControlChatSetModelPayload;
  'portal.chat.set_thinking_level': RemoteControlChatSetThinkingLevelPayload;
  'portal.chat.set_plan_mode': RemoteControlChatSetPlanModePayload;
  'portal.chat.set_fast_mode': RemoteControlChatSetFastModePayload;
  'portal.chat.set_plugin_selections': RemoteControlChatSetPluginSelectionsPayload;
  'portal.chat.list_plugin_catalog': RemoteControlChatListPluginCatalogPayload;
  'portal.chat.create_tab': RemoteControlChatCreateTabPayload;
  'portal.chat.fork': RemoteControlChatForkPayload;
  'portal.chat.branch': RemoteControlChatBranchPayload;
  'portal.chat.share': RemoteControlChatSharePayload;
  'portal.chat.close_tab': RemoteControlChatCloseTabPayload;
  'portal.chat.answer_question': RemoteControlChatAnswerQuestionPayload;
  'portal.chat.dismiss_question': RemoteControlChatDismissQuestionPayload;
  'portal.standalone_chat.send': RemoteControlStandaloneChatSendPayload;
  'portal.standalone_chat.archive': RemoteControlStandaloneChatArchivePayload;
  'portal.workspace.archived_work_entries.list': RemoteControlArchivedWorkEntriesListPayload;
  'portal.standalone_chat.create': RemoteControlStandaloneChatCreatePayload;
  'portal.standalone_chat.cancel': RemoteControlStandaloneChatCancelPayload;
  'portal.standalone_chat.set_model': RemoteControlStandaloneChatSetModelPayload;
  'portal.standalone_chat.set_plugin_selections': RemoteControlStandaloneChatSetPluginSelectionsPayload;
  'portal.app_advisor.send': RemoteControlAppAdvisorSendPayload;
  'portal.app_advisor.cancel': RemoteControlAppAdvisorCancelPayload;
  'portal.app_advisor.set_model': RemoteControlAppAdvisorSetModelPayload;
  'portal.app_advisor.create_tab': RemoteControlAppAdvisorCreateTabPayload;
  'portal.app_advisor.close_tab': RemoteControlAppAdvisorCloseTabPayload;
  'portal.app_advisor.answer_question': RemoteControlAppAdvisorAnswerQuestionPayload;
  'portal.app_advisor.dismiss_question': RemoteControlAppAdvisorDismissQuestionPayload;
  'portal.app_advisor.settings.get': RemoteControlAppAdvisorSettingsGetPayload;
  'portal.app_advisor.settings.save': RemoteControlAppAdvisorSettingsSavePayload;
  'portal.suggestions.get': Record<string, never>;
  'portal.suggestions.update': SuggestionsUpdate;
  'portal.onboarding_tips.get': RemoteControlOnboardingTipsGetPayload;
  'portal.onboarding_tips.update': OnboardingTipsUpdate;
  'portal.claude_mods.get': ClaudeModsGetArgs;
  'portal.claude_mods.update': ClaudeModsUpdate;
  'portal.claude_mods.surface_command': ClaudeModSurfaceCommandArgs;
  'portal.script_actions.list': ScriptActionsListRequest;
  'portal.script_actions.rescan': ScriptActionsContext;
  'portal.script_actions.review': ScriptActionsReviewRequest;
  'portal.script_actions.set_shortcut': ScriptActionsShortcutRequest;
  'portal.script_actions.set_pinned': ScriptActionsPinRequest;
  'portal.script_actions.enable_shell_alias_scan': ScriptActionsContext;
  'portal.script_actions.receipt': ScriptActionsReceiptRequest;
  'portal.terminal.open': RemoteControlTerminalOpenPayload;
  'portal.terminal.write': RemoteControlTerminalWritePayload;
  'portal.terminal.resize': RemoteControlTerminalResizePayload;
  'portal.terminal.close': RemoteControlTerminalClosePayload;
  'portal.script.run': RemoteControlScriptRunPayload;
  'portal.script.cancel': RemoteControlScriptCancelPayload;
  'portal.script.source_info': RemoteControlScriptSourceInfoPayload;
  'portal.script.log_request': RemoteControlScriptLogRequestPayload;
  'portal.hook.run': RemoteControlHookRunPayload;
  'portal.hook.cancel': RemoteControlHookCancelPayload;
  'portal.hook.pause': RemoteControlHookPausePayload;
  'portal.hook.resume': RemoteControlHookPausePayload;
  'portal.hook.source_info': RemoteControlHookSourceInfoPayload;
  'portal.plan.list': RemoteControlPlanListPayload;
  'portal.plan.get': RemoteControlPlanGetPayload;
  'portal.plan.create': RemoteControlPlanCreatePayload;
  'portal.plan.update': RemoteControlPlanUpdatePayload;
  'portal.plan.delete': RemoteControlPlanDeletePayload;
  'portal.plan.open': RemoteControlPlanOpenPayload;
  'portal.workspace_items.list_notes': RemoteControlWorkspaceItemsListNotesPayload;
  'portal.workspace_items.read_note': RemoteControlWorkspaceItemsReadNotePayload;
  'portal.workspace_items.list_prompts': RemoteControlWorkspaceItemsListPromptsPayload;
  'portal.workspace_items.read_prompt': RemoteControlWorkspaceItemsReadPromptPayload;
  'portal.workspace_items.list_attachments': RemoteControlWorkspaceItemsListAttachmentsPayload;
  'portal.pipeline.list': RemoteControlPipelineListPayload;
  'portal.pipeline.get': RemoteControlPipelineGetPayload;
  'portal.pipeline.run': RemoteControlPipelineRunPayload;
  'portal.pipeline.cancel': RemoteControlPipelineCancelPayload;
  'portal.pipeline.execution.get': RemoteControlPipelineExecutionGetPayload;
  'portal.pipeline.execution_list': RemoteControlPipelineExecutionListPayload;
  'portal.pipeline.resume': RemoteControlPipelineResumePayload;
  'portal.pipeline.retry': RemoteControlPipelineRetryPayload;
  'portal.pipeline.rerun': RemoteControlPipelineRerunPayload;
  'portal.pipeline.log_request': RemoteControlPipelineLogRequestPayload;
  'portal.pipeline.content.read': RemoteControlPipelineContentReadPayload;
  'portal.pipeline.chat_follow_up.prepare': RemoteControlPipelineChatFollowUpPreparePayload;
  'portal.diff.read': RemoteControlDiffReadPayload;
  'portal.pr.action': RemoteControlPrActionPayload;
  'portal.pr.refresh': RemoteControlPrRefreshPayload;
  'portal.summary.refresh': RemoteControlSummaryRefreshPayload;
  'portal.pr.create': RemoteControlPrCreatePayload;
  'portal.file.resolve_link': RemoteControlFileLinkResolvePayload;
  'portal.file.roots': RemoteControlFileRootsPayload;
  'portal.file.directory': RemoteControlFileDirectoryPayload;
  'portal.file.preview': RemoteControlFilePreviewPayload;
  'portal.file.read': RemoteControlFileReadPayload;
  'portal.file.asset.read': RemoteControlFileAssetReadPayload;
  'portal.chat.asset.read': RemoteControlChatAssetReadPayload;
  'portal.chat.transcript.page': RemoteControlChatTranscriptPagePayload;
  'portal.chat.transcript.blocks.page': RemoteControlChatTranscriptBlocksPagePayload;
  'portal.chat.content.read': RemoteControlChatContentReadPayload;
  'portal.file.save': RemoteControlFileSavePayload;
  'portal.editor.list_slash_commands': RemoteControlEditorListSlashCommandsPayload;
  'portal.editor.list_file_mentions': RemoteControlEditorListFileMentionsPayload;
  'portal.editor.list_invocables': RemoteControlEditorListInvocablesPayload;
  'portal.editor.resolve_invocable': RemoteControlEditorResolveInvocablePayload;
  'portal.session.set_view_mode': RemoteControlSetViewModePayload;
  'portal.workspace.set_section_order': RemoteControlSetSectionOrderPayload;
  'portal.workspace.reorder': RemoteControlWorkspaceReorderPayload;
  'portal.worktree.branches.list': RemoteControlWorktreeBranchesListPayload;
  'portal.worktree.create': RemoteControlWorktreeCreatePayload;
  'portal.worktree.archive': RemoteControlWorktreeArchivePayload;
  'portal.worktree.recovery.list': WorktreeRecoveryListParams;
  'portal.worktree.recovery.resolve': WorktreeRecoveryResolveParams;
  'portal.worktree.recovery.finish': WorktreeRecoveryFinishParams;
  'portal.worktree.discard.describe': RemoteControlWorktreeDiscardDescribePayload;
  'portal.worktree.discard': RemoteControlWorktreeDiscardPayload;
  'portal.worktree.update': RemoteControlWorktreeUpdatePayload;
  'portal.work_entry.update': RemoteControlWorkEntryUpdatePayload;
  'portal.work_entry.delete': RemoteControlWorkEntryDeletePayload;
  'portal.task_refs.list': RemoteControlTaskRefsListPayload;
  'portal.worktree.reorder': RemoteControlWorktreeReorderPayload;
  'portal.workspace.create': RemoteControlWorkspaceCreatePayload;
  'portal.workspace.delete': RemoteControlWorkspaceDeletePayload;
  'portal.workspace.delete.discard.describe': RemoteControlProjectDeletionDiscardDescribePayload;
  'portal.lifecycle_journal.inspect': Record<string, never>;
  'portal.lifecycle_journal.quarantine': LifecycleJournalQuarantineRequest;
  'portal.workspace.update': RemoteControlWorkspaceUpdatePayload;
  'portal.workspace.claude_md.get': RemoteControlWorkspaceClaudeMdGetPayload;
  'portal.workspace.claude_md.save': RemoteControlWorkspaceClaudeMdSavePayload;
  'portal.workspace.scripts.get': RemoteControlWorkspaceScriptsGetPayload;
  'portal.workspace.scripts.save': RemoteControlWorkspaceScriptsSavePayload;
  'portal.plugins.list_marketplaces': RemoteControlPluginsListMarketplacesPayload;
  'portal.plugins.get_plugin_detail': RemoteControlPluginsGetPluginDetailPayload;
  'portal.plugins.read_component_content': RemoteControlPluginsReadComponentContentPayload;
  'portal.plugins.install_builtin': RemoteControlPluginsInstallBuiltinPayload;
  'portal.plugins.share_plugin': RemoteControlPluginsSharePluginPayload;
  'portal.plugins.install_external': RemoteControlPluginsInstallExternalPayload;
  'portal.marketplace.add': RemoteControlMarketplaceAddPayload;
  'portal.marketplace.update': RemoteControlMarketplaceUpdatePayload;
  'portal.marketplace.remove': RemoteControlMarketplaceRemovePayload;
  'portal.marketplace.refresh_all': RemoteControlMarketplaceRefreshAllPayload;
  'portal.skills.list': RemoteControlSkillsListPayload;
  'portal.skills.read': RemoteControlSkillsReadPayload;
  'portal.skills.share_skill': RemoteControlSkillsShareSkillPayload;
  'portal.sharing.account': RemoteControlSharingAccountPayload;
  'portal.sharing.existing_share': RemoteControlSharingExistingSharePayload;
  'portal.pipeline.share': RemoteControlPipelineSharePayload;
  'portal.pipeline.install_curated': RemoteControlPipelineInstallCuratedPayload;
  'portal.collections.share': RemoteControlCollectionsSharePayload;
  'portal.sharing.list_teams': RemoteControlSharingListTeamsPayload;
  'portal.sharing.list_organizations': RemoteControlSharingListOrganizationsPayload;
  'portal.mcp.list_servers': RemoteControlMcpListServersPayload;
  'portal.mcp.get_server': RemoteControlMcpGetServerPayload;
  'portal.mcp.set_config_enabled': RemoteControlMcpSetConfigEnabledPayload;
  'portal.mcp.test_connection': RemoteControlMcpGetServerPayload & {
    configId?: string;
  };
  'portal.mcp.removal_candidates': Record<string, never>;
  'portal.mcp.inspect_removal': InspectMcpRemovalRequest;
  'portal.mcp.force_removal': ForceMcpRemovalRequest;
  'portal.mcp.delete_server': RemoteControlMcpGetServerPayload;
  'portal.collections.list': RemoteControlCollectionsListPayload;
  'portal.collections.get': RemoteControlCollectionsGetPayload;
  'portal.collections.save': RemoteControlCollectionsSavePayload;
  'portal.collections.apply_update': RemoteControlCollectionsApplyUpdatePayload;
  'portal.installed_items.list_status': { projectId: string };
  'portal.installed_items.set_status': SetInstalledItemStatusRequest & {
    projectId: string;
  };
  'portal.installed_items.uninstall': UninstallInstalledItemRequest & {
    projectId: string;
  };
  'portal.provider_usage.refresh': RemoteControlProviderUsageRefreshPayload;
  'portal.provider_usage.limits.get': RemoteControlProviderUsageLimitsGetPayload;
}

export interface RemoteControlChatMessagePayload {
  scope: RemoteControlChatScope;
  localChatId: string;
  localMessageId: string;
  workspaceLocalId?: string;
  worktreeLocalId?: string;
  role: 'user' | 'assistant' | 'system' | 'tool';
  status: 'pending' | 'streaming' | 'complete' | 'failed' | 'cancelled';
  content: string;
  parts?: unknown;
  occurredAt: string;
}

export interface NormalizedRemoteControlChatMessage {
  continuesTurn?: boolean;
  scope: 'WORKTREE' | 'STANDALONE' | 'APP_ADVISOR';
  localChatId: string;
  localMessageId: string;
  workspaceLocalId?: string | null;
  worktreeLocalId?: string | null;
  role: 'user' | 'assistant' | 'system';
  status: 'streaming' | 'complete' | 'failed' | 'cancelled';
  content: string;
  parts?: JsonValue;
  occurredAt: Date;
  attachments?: RemoteControlChatMessageAttachment[];
  agentSent?: AgentSentInfo;
}

export interface RemoteControlChatMessageView {
  continuesTurn?: boolean;
  scope: RemoteControlChatScope;
  localChatId: string;
  localMessageId: string;
  presentationOrder?: number;
  workspaceLocalId?: string;
  worktreeLocalId?: string;
  role: string;
  status: string;
  content: string;
  clientRequestId?: string;
  author?: { userId: string; name: string; image?: string };
  parts?: unknown;
  sourceKey?: string;
  occurredAt: string;
  attachments?: RemoteControlChatMessageAttachment[];
  agentSent?: AgentSentInfo;
}

export interface RemoteControlTerminalOutputPayload {
  terminalLocalId: string;
  workspaceLocalId?: string;
  worktreeLocalId?: string;
  chunk: string;
  seq?: number;
}

export interface RemoteControlCommandResultPayload<TResponse = unknown> {
  commandId?: string;
  status: 'completed' | 'failed';
  response?: TResponse;
  error?: string;
}

export interface RemoteControlCommandCompletedPayload<TResult = unknown> {
  commandId: string;
  sequenceNumber: number;
  result?: TResult;
  errorCode?: string;
  errorDetails?: unknown;
  generatedAt: string;
}

export interface RemoteControlCommandFailedPayload {
  response?: { code: string; message: string; retryable?: boolean };
  commandId: string;
  sequenceNumber: number;
  error: {
    code: string;
    message: string;
    coworkFolderMissing?: CoworkFolderMissing;
  };
  refusal?: RemoteControlWorktreeCreateRefusal;
  retryable?: boolean;
  generatedAt: string;
}

export const REMOTE_CONTROL_WORKTREE_CREATE_REFUSAL_REASONS = [
  'branch_not_found',
  'branch_checked_out',
  'base_not_found',
  'branch_name_in_use',
  'checkout_in_use',
  'invalid_branch_name',
  'invalid_selection',
  'invalid_repository_selection',
  'unsupported_project',
  'read_only_project',
  'base_task_detached',
  'pr_not_found',
  'pr_not_in_repository',
] as const;

export type RemoteControlWorktreeCreateRefusalReason =
  (typeof REMOTE_CONTROL_WORKTREE_CREATE_REFUSAL_REASONS)[number];

export interface RemoteControlWorktreeCreateRefusal {
  reason: RemoteControlWorktreeCreateRefusalReason;
  existingWorktreeId?: string;
}

export type RemoteControlScriptEventPayload =
  | { kind: 'upsert'; entity: RemoteControlEntityEnvelope }
  | {
      kind: 'remove';
      entityType: RemoteControlEntityType;
      localId: string;
      parentLocalId?: string;
    };

export type RemoteControlHookEventPayload =
  | { kind: 'upsert'; entity: RemoteControlEntityEnvelope }
  | {
      kind: 'remove';
      entityType: RemoteControlEntityType;
      localId: string;
      parentLocalId?: string;
    };

export type RemoteControlPlanEventPayload =
  | { kind: 'upsert'; entity: RemoteControlEntityEnvelope }
  | {
      kind: 'remove';
      entityType: RemoteControlEntityType;
      localId: string;
      parentLocalId?: string;
    };

export type RemoteControlPipelineEventPayload =
  | { kind: 'upsert'; entity: RemoteControlEntityEnvelope }
  | {
      kind: 'remove';
      entityType: RemoteControlEntityType;
      localId: string;
      parentLocalId?: string;
    };

export const REMOTE_CONTROL_DIFF_COMBINED_FILE_PATH = '__combined__';

export interface RemoteControlFileSnapshotPayload {
  fileRootLocalId: string;
  workspaceLocalId: string;
  worktreeLocalId: string;
  filePath: string;
  contents?: string;
  truncated?: boolean;
  modifiedAtMs?: number;
  unsupported?: boolean;
  diffMode?: 'unchanged' | 'modified';
  tree?: Array<{ name: string; isDir: boolean }>;
}

export interface RemoteControlDiffSnapshotPayload {
  workspaceLocalId: string;
  worktreeLocalId: string;
  repoId?: string;
  filePath: string;
  files: RemoteControlChangedFile[];
  patch: string;
  rangeLabel?: string;
  truncated?: boolean;
}

export interface RemoteControlChangedFilesPayload {
  workspaceLocalId: string;
  worktreeLocalId: string;
  uncommitted: RemoteControlChangedFile[];
  committed: RemoteControlChangedFile[];
  notices?: RemoteControlChangedFilesNotice[];
  page?: RemoteControlChangedFilesPage;
}

export type RemoteControlAdapterFailureCode =
  | 'invalid_payload'
  | 'invalid_target'
  | 'not_found'
  | 'conflict'
  | 'permission_denied'
  | 'not_found_or_firing'
  | 'forbidden'
  | 'execution_failed'
  | 'github_not_connected'
  | 'unsupported_command'
  | RemoteControlWorktreeCreateRefusalReason;

export const REMOTE_CONTROL_ADAPTER_FAILURE_CODES = [
  'invalid_payload',
  'invalid_target',
  'not_found',
  'conflict',
  'permission_denied',
  'not_found_or_firing',
  'forbidden',
  'execution_failed',
  'github_not_connected',
  'unsupported_command',
  ...REMOTE_CONTROL_WORKTREE_CREATE_REFUSAL_REASONS,
] as const satisfies readonly RemoteControlAdapterFailureCode[];

export interface RemoteControlDirectoryListing {
  workspaceLocalId: string;
  worktreeLocalId: string;
  fileRootLocalId?: string;
  path: string;
  absolutePath?: string;
  entries: Array<{
    name: string;
    path: string;
    type: 'file' | 'directory';
    size?: number;
    modifiedAt?: string;
  }>;
  truncated?: boolean;
}

export interface RemoteControlFilePreview {
  workspaceLocalId: string;
  worktreeLocalId: string;
  fileRootLocalId?: string;
  path: string;
  content: string;
  language?: string;
  size: number;
  version: string;
  truncated: boolean;
  modifiedAt?: string;
}

export interface RemoteControlChangedFile {
  filePath: string;
  status: string;
  renamedFrom?: string;
  staged?: boolean;
  insertions?: number;
  deletions?: number;
  previousPath?: string;
  repoId?: string;
  repoName?: string;
  binary?: boolean;
}

export type RemoteControlChangedFilesGroup = 'uncommitted' | 'committed';

export interface RemoteControlChangedFilesGroupPage {
  readonly total: number;
  readonly nextCursor?: string;
}

export interface RemoteControlChangedFilesPage {
  revision: string;
  uncommitted: RemoteControlChangedFilesGroupPage;
  committed: RemoteControlChangedFilesGroupPage;
}

export type RemoteControlChangedFilesPageResult =
  | {
      changedFilesPage: {
        workspaceLocalId: string;
        worktreeLocalId: string;
        group: RemoteControlChangedFilesGroup;
        revision: string;
        files: RemoteControlChangedFile[];
        total: number;
        nextCursor?: string;
      };
    }
  | {
      changedFilesPage: {
        workspaceLocalId: string;
        worktreeLocalId: string;
        group: RemoteControlChangedFilesGroup;
        cursor: string;
        error: 'stale_cursor' | 'invalid_cursor';
      };
    };

export interface RemoteControlDiffPayload {
  workspaceLocalId: string;
  worktreeLocalId: string;
  filePath?: string;
  files: RemoteControlChangedFile[];
  patch?: string;
  rangeLabel?: string;
  truncated?: boolean;
  oversized?: boolean;
  binary?: boolean;
}

export interface RemoteControlPullRequestCheckDetail {
  name: string;
  status: 'success' | 'failure' | 'pending' | 'neutral';
  detailsUrl?: string | null;
  executionState?: RemoteControlPullRequestCheckExecutionState;
}

export const REMOTE_CONTROL_PR_MERGE_QUEUE_PHASES = [
  'queued',
  'awaiting_checks',
  'mergeable',
  'locked',
  'unmergeable',
  'unknown',
] as const;

export type RemoteControlPrMergeQueuePhase =
  (typeof REMOTE_CONTROL_PR_MERGE_QUEUE_PHASES)[number];

const REMOTE_CONTROL_PR_MERGE_QUEUE_PHASE_SET: ReadonlySet<string> =
  /*#__PURE__*/ new Set(REMOTE_CONTROL_PR_MERGE_QUEUE_PHASES);

export function readRemoteControlPrMergeQueuePhase(
  inQueue: boolean,
  value: unknown,
): RemoteControlPrMergeQueuePhase | undefined {
  if (!inQueue || typeof value !== 'string') return undefined;
  return isRemoteControlPrMergeQueuePhase(value) ? value : 'unknown';
}

export function isRemoteControlPrMergeQueuePhase(
  value: string,
): value is RemoteControlPrMergeQueuePhase {
  return REMOTE_CONTROL_PR_MERGE_QUEUE_PHASE_SET.has(value);
}

export const REMOTE_CONTROL_PULL_REQUEST_CHECK_EXECUTION_STATES = [
  'queued',
  'running',
  'success',
  'failure',
  'cancelled',
  'timed_out',
  'skipped',
  'action_required',
  'neutral',
] as const;

export type RemoteControlPullRequestCheckExecutionState =
  (typeof REMOTE_CONTROL_PULL_REQUEST_CHECK_EXECUTION_STATES)[number];

export interface RemoteControlPullRequestLabel {
  name: string;
  color: string;
  description: string | null;
}

export type RemoteControlPrCreationStepPhase =
  | 'gathering_changes'
  | 'summarizing'
  | 'pushing'
  | 'creating_pr'
  | 'skipped'
  | 'done'
  | 'error';

export interface RemoteControlPrCreationStep {
  phase: RemoteControlPrCreationStepPhase;
  repoName?: string;
  error?: string;
}

export interface RemoteControlPrCreationProgress {
  steps: RemoteControlPrCreationStep[];
  currentPhase: RemoteControlPrCreationStepPhase;
}

export type RemoteControlMergePrPhase =
  | 'queued'
  | 'checking_mergeability'
  | 'waiting_mergeability'
  | 'merging'
  | 'refreshing_pr_status'
  | 'done'
  | 'error';

export interface RemoteControlMergePrStep {
  phase: RemoteControlMergePrPhase;
  repoId?: string;
  repoName?: string;
  queuePosition?: number;
  queueLength?: number;
  retryDelayMs?: number;
  error?: string;
}

export interface RemoteControlMergePrProgress {
  generation?: number;
  steps: RemoteControlMergePrStep[];
  currentPhase: RemoteControlMergePrPhase;
}

export interface RemoteControlPullRequestRepoStatus extends PullRequestActivity {
  number?: number | null;
  url?: string | null;
  state?: string;
  baseRefName?: string;
  title?: string;
  checkStatus?: 'passing' | 'failing' | 'pending' | 'neutral' | 'none';
  checkDetails?: RemoteControlPullRequestCheckDetail[];
  reviewStatus?: 'approved' | 'changes-requested' | 'pending' | 'none';
  labels?: RemoteControlPullRequestLabel[];
  hasConflicts?: boolean;
  commentCount?: number;
  unresolvedReviewThreadCount?: number;
  updatedAt?: string;
  mergeReady?: boolean;
}

export interface RemoteControlPullRequestRepo {
  repoId: string;
  repoName: string;
  status?: RemoteControlPullRequestRepoStatus | null;
  prLookupAvailable?: boolean;
}

export type RemoteControlPrCreationPhase =
  | 'gathering'
  | 'summarizing'
  | 'pushing'
  | 'creating';

export interface RemoteControlPrRepoFailure {
  repoId?: string;
  repoName: string;
  error: string;
  status: 'failed';
  failureCode?: 'github_not_connected';
}

export interface RemoteControlPrMutationResult {
  repos: Array<{ repoId?: string; repoName: string }>;
  failedRepos: RemoteControlPrRepoFailure[];
}

export interface RemoteControlPullRequestState extends PullRequestActivity {
  mutationResult?: RemoteControlPrMutationResult;
  workspaceLocalId: string;
  worktreeLocalId: string;
  number?: number | null;
  url?: string | null;
  state?: string;
  baseBranch?: string;
  headBranch?: string;
  title?: string;
  body?: string;
  draft?: boolean;
  checkStatus?: 'passing' | 'failing' | 'pending' | 'neutral' | 'none';
  checkDetails?: RemoteControlPullRequestCheckDetail[];
  reviewStatus?: 'approved' | 'changes-requested' | 'pending' | 'none';
  hasConflicts?: boolean;
  commentCount?: number;
  updatedAt?: string;
  creationPhase?: RemoteControlPrCreationPhase | null;
  labels?: RemoteControlPullRequestLabel[];
  mergeReady?: boolean;
  repos?: RemoteControlPullRequestRepo[];
  creationProgress?: RemoteControlPrCreationProgress | null;
  mergeProgress?: RemoteControlMergePrProgress | null;
}

export interface RemoteControlScriptSummary {
  workspaceLocalId: string;
  worktreeLocalId: string;
  scriptId: string;
  scriptKey: string;
  scriptName: string;
  name: string;
  target: 'project' | 'workspace-root' | 'workspace-repo';
  repoId?: string;
  repoName?: string;
  description?: string;
  command?: string;
  source?: string;
  lifecycle?: 'before' | 'setup' | 'after' | 'teardown' | null;
}

export type RemoteControlRunStatus =
  | 'queued'
  | 'running'
  | 'success'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'timed_out';

export const REMOTE_CONTROL_RUN_STATUSES = [
  'queued',
  'running',
  'success',
  'completed',
  'failed',
  'cancelled',
  'timed_out',
] as const satisfies readonly RemoteControlRunStatus[];

export interface RemoteControlScriptRun {
  workspaceLocalId: string;
  worktreeLocalId: string;
  localId: string;
  runId?: string;
  scriptId: string;
  scriptKey: string;
  scriptName: string;
  name: string;
  target: 'project' | 'workspace-root' | 'workspace-repo';
  repoId?: string;
  repoName?: string;
  status: string;
  startedAt?: string;
  finishedAt?: string;
  outputTail?: string;
  durationMs?: number;
  exitCode?: number;
  lifecycle?: 'before' | 'setup' | 'after' | 'teardown' | null;
}

export interface RemoteControlHookSummary {
  workspaceLocalId: string;
  worktreeLocalId: string;
  hookId: string;
  hookKey: string;
  name: string;
  triggerName: string;
  target: 'project' | 'workspace-root' | 'workspace-repo';
  repoId?: string;
  repoName?: string;
  description?: string;
  source?: string;
  paused?: boolean;
  runDisabled?: boolean;
  runDisabledReason?: string;
}

export interface RemoteControlHookRun {
  workspaceLocalId: string;
  worktreeLocalId: string;
  localId: string;
  runId?: string;
  hookId: string;
  hookKey: string;
  name: string;
  triggerName: string;
  target: 'project' | 'workspace-root' | 'workspace-repo';
  repoId?: string;
  repoName?: string;
  status: string;
  startedAt?: string;
  finishedAt?: string;
  outputTail?: string;
  durationMs?: number;
  exitCode?: number;
  activeActionIndex?: number;
}

export interface RemoteControlPlanSummary {
  workspaceLocalId: string;
  worktreeLocalId: string;
  planId: string;
  title: string;
  status: string;
  source?: string;
  sourceFilePath?: string;
  updatedAt?: string;
}

export interface RemoteControlPlanDetail extends RemoteControlPlanSummary {
  content: string;
  body?: string;
  reviewStatus?: string;
  approvedAt?: string | null;
  dismissedAt?: string | null;
  hidden?: boolean;
  latestRevisionNumber?: number;
  revisionNumber?: number;
}

export interface RemoteControlPipelineInputDefinition {
  description?: string;
  required?: boolean;
  default?: string | number | boolean;
  type?: 'string' | 'boolean' | 'number' | 'choice';
  options?: string[];
  min?: number;
  max?: number;
  'hint-hide-ui-option'?: boolean;
  'hint-picker'?: RemoteControlPipelineInputPicker;
}

export type RemoteControlPipelineInputPicker =
  | 'project'
  | 'task'
  | 'chat'
  | 'bot';

export function isRemoteControlPipelineInputPicker(
  value: unknown,
): value is RemoteControlPipelineInputPicker {
  return (
    value === 'project' ||
    value === 'task' ||
    value === 'chat' ||
    value === 'bot'
  );
}

export type RemoteControlPipelineOrigin =
  | 'bundled'
  | 'user'
  | 'project'
  | 'shared';

export interface RemoteControlPipelineMetadata {
  description?: string;
  source?: string;
  origin?: RemoteControlPipelineOrigin;
  triggerTypes?: Array<'dispatch' | 'plan_ready' | 'task_ready'>;
  scopes?: Array<'global' | 'directory' | 'worktree'>;
  shareScope?: 'private' | 'team' | 'organization';
  taskReadyInputs?: Record<string, RemoteControlPipelineInputDefinition>;
  planReadyInputs?: Record<string, RemoteControlPipelineInputDefinition>;
  revision?: string;
}

function isRemoteControlMetadataRecord(
  value: unknown,
): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function projectRemoteControlPipelineInputs(
  value: unknown,
): Record<string, RemoteControlPipelineInputDefinition> {
  const inputEntries: Array<[string, RemoteControlPipelineInputDefinition]> =
    [];
  if (!isRemoteControlMetadataRecord(value)) {
    return {};
  }
  for (const [name, candidate] of Object.entries(value)) {
    if (name.length === 0 || !isRemoteControlMetadataRecord(candidate)) {
      continue;
    }
    const input = candidate;
    const type = input.type;
    const defaultValue = input.default;
    inputEntries.push([
      name,
      {
        ...(typeof input.description === 'string' &&
        input.description.length > 0
          ? { description: input.description }
          : {}),
        ...(typeof input.required === 'boolean'
          ? { required: input.required }
          : {}),
        ...(type === 'string' ||
        type === 'boolean' ||
        type === 'number' ||
        type === 'choice'
          ? { type }
          : {}),
        ...(Array.isArray(input.options)
          ? {
              options: input.options.filter(
                (option): option is string =>
                  typeof option === 'string' && option.length > 0,
              ),
            }
          : {}),
        ...(typeof input.min === 'number' && Number.isFinite(input.min)
          ? { min: input.min }
          : {}),
        ...(typeof input.max === 'number' && Number.isFinite(input.max)
          ? { max: input.max }
          : {}),
        ...(typeof input['hint-hide-ui-option'] === 'boolean'
          ? { 'hint-hide-ui-option': input['hint-hide-ui-option'] }
          : {}),
        ...((type === undefined || type === 'string') &&
        isRemoteControlPipelineInputPicker(input['hint-picker'])
          ? { 'hint-picker': input['hint-picker'] }
          : {}),
        ...(typeof defaultValue === 'string' ||
        typeof defaultValue === 'boolean' ||
        (typeof defaultValue === 'number' && Number.isFinite(defaultValue))
          ? { default: defaultValue }
          : {}),
      },
    ]);
  }
  return Object.fromEntries(inputEntries);
}

export type RemoteControlPipelineDispatchUnsupportedReason = 'json_input';

export function projectRemoteControlPipelineDispatchInputs(
  value: unknown,
): Pick<
  RemoteControlPipelineGetResult,
  'dispatchInputs' | 'dispatchUnsupportedReason'
> {
  if (!isRemoteControlMetadataRecord(value)) return {};
  const kept: Record<string, unknown> = {};
  let unsupported = false;
  for (const [name, candidate] of Object.entries(value)) {
    if (isRemoteControlMetadataRecord(candidate) && candidate.type === 'json') {
      if (candidate.required === true && candidate.default === undefined) {
        unsupported = true;
      }
      continue;
    }
    kept[name] = candidate;
  }
  const dispatchInputs = projectRemoteControlPipelineInputs(kept);
  return {
    ...(Object.keys(dispatchInputs).length > 0 ? { dispatchInputs } : {}),
    ...(unsupported ? { dispatchUnsupportedReason: 'json_input' } : {}),
  };
}

export function projectRemoteControlPipelineMetadata(
  value: unknown,
): RemoteControlPipelineMetadata {
  if (!isRemoteControlMetadataRecord(value)) {
    return {};
  }
  const raw = value;
  const description =
    typeof raw.description === 'string' && raw.description.length > 0
      ? raw.description
      : undefined;
  const source =
    typeof raw.source === 'string' && raw.source.length > 0
      ? raw.source
      : undefined;
  const origin =
    raw.origin === 'bundled' ||
    raw.origin === 'user' ||
    raw.origin === 'project' ||
    raw.origin === 'shared'
      ? raw.origin
      : undefined;
  const triggerTypes = Array.isArray(raw.triggerTypes)
    ? raw.triggerTypes.filter(
        (item): item is 'dispatch' | 'plan_ready' | 'task_ready' =>
          item === 'dispatch' || item === 'plan_ready' || item === 'task_ready',
      )
    : [];
  const scopes = Array.isArray(raw.scopes)
    ? raw.scopes.filter(
        (item): item is 'global' | 'directory' | 'worktree' =>
          item === 'global' || item === 'directory' || item === 'worktree',
      )
    : [];
  const shareScope =
    raw.shareScope === 'private' ||
    raw.shareScope === 'team' ||
    raw.shareScope === 'organization'
      ? raw.shareScope
      : undefined;
  const taskReadyInputs = projectRemoteControlPipelineInputs(
    raw.taskReadyInputs,
  );
  const planReadyInputs = projectRemoteControlPipelineInputs(
    raw.planReadyInputs,
  );
  const revision =
    typeof raw.revision === 'string' && raw.revision.length > 0
      ? raw.revision
      : undefined;
  return {
    ...(description ? { description } : {}),
    ...(source ? { source } : {}),
    ...(origin ? { origin } : {}),
    ...(triggerTypes.length > 0 ? { triggerTypes } : {}),
    ...(scopes.length > 0 ? { scopes } : {}),
    ...(shareScope ? { shareScope } : {}),
    ...(Object.keys(taskReadyInputs).length > 0 ? { taskReadyInputs } : {}),
    ...(Object.keys(planReadyInputs).length > 0 ? { planReadyInputs } : {}),
    ...(revision ? { revision } : {}),
  };
}

export interface RemoteControlPipelineSummary extends RemoteControlPipelineMetadata {
  workspaceLocalId: string;
  worktreeLocalId: string;
  pipelineId: string;
  name: string;
  stepCount?: number;
  hasRequiredInputs?: boolean;
  shareable?: boolean;
  shareRemoteId?: string;
  ownedByAutomation?: true;
  installedAt?: string;
}

export interface RemoteControlPipelineListResult {
  pipelines: RemoteControlPipelineSummary[];
  truncated?: boolean;
}

export interface RemoteControlPipelineExecutionListResult {
  runs: RemoteControlPipelineRun[];
  truncated?: boolean;
}

export interface RemoteControlPipelineDefinitionStep {
  id: string;
  name: string;
  kind: 'action' | 'script' | 'incomplete';
  usesSummary: string;
}

export interface RemoteControlPipelineDefinitionJob {
  id: string;
  name: string;
  dependencies: string[];
  steps: RemoteControlPipelineDefinitionStep[];
}

export interface RemoteControlPipelineDefinitionViewModel {
  name: string;
  description?: string;
  version?: string;
  icon?: string;
  triggerSummary: string;
  scopes: Array<'global' | 'directory' | 'worktree'>;
  jobs: RemoteControlPipelineDefinitionJob[];
  canonicalYaml?: string;
  canonicalYamlTruncated?: boolean;
}

export interface RemoteControlPipelineDefinitionWireViewModel extends Omit<
  RemoteControlPipelineDefinitionViewModel,
  'canonicalYaml' | 'canonicalYamlTruncated'
> {
  canonicalYaml?: never;
  canonicalYamlTruncated?: never;
}

export interface RemoteControlPipelineGetResult {
  definition: RemoteControlPipelineDefinitionWireViewModel;
  planReadyInputs?: Record<string, RemoteControlPipelineInputDefinition>;
  planReadyInputsOmitted?: boolean;
  dispatchInputs?: Record<string, RemoteControlPipelineInputDefinition>;
  dispatchInputsOmitted?: boolean;
  dispatchUnsupportedReason?: RemoteControlPipelineDispatchUnsupportedReason;
  truncated?: boolean;
}

export interface RemoteControlPipelineRunStep {
  stepId: string;
  name: string;
  status: string;
  attempt?: number;
  iteration?: number;
  outputTail?: string;
  billingRoute?: RemoteControlPipelineStepBillingRoute;
}

export type RemoteControlPipelineStepBillingRoute =
  | 'ai_credits'
  | 'model_gateway'
  | 'account_proxy';

export interface RemoteControlPipelineRunVariant {
  jobId: string;
  name: string;
  status: string;
  matrix: Record<string, JsonValue>;
  steps: RemoteControlPipelineRunStep[];
}

export interface RemoteControlPipelineRunStatusReason {
  id: string;
  kind: string;
  code: string;
  provider?: string;
  resetsAt?: string;
}

export type RemoteControlPipelinePauseInputType =
  | 'string'
  | 'boolean'
  | 'number'
  | 'choice';

export interface RemoteControlPipelinePauseInputField {
  key: string;
  label: string;
  type: RemoteControlPipelinePauseInputType;
  description?: string;
  required?: boolean;
  default?: string | number | boolean;
  options?: string[];
  min?: number;
  max?: number;
  multiline?: boolean;
}

export interface RemoteControlPipelinePauseInputRequest {
  title?: string;
  message?: string;
  fields: RemoteControlPipelinePauseInputField[];
}

export interface RemoteControlPipelinePauseCheckpoint {
  id: string;
  kind: 'input' | 'action';
  jobId: string;
  logicalJobId: string;
  stepId: string;
  requestUnavailableReason?: 'too_large';
  request?: RemoteControlPipelinePauseInputRequest;
}

export interface RemoteControlPipelineRunJob {
  jobId: string;
  name: string;
  status: string;
  needs?: string[];
  steps: RemoteControlPipelineRunStep[];
  variants?: RemoteControlPipelineRunVariant[];
  expansion?: 'pending' | 'expanded' | 'failure';
  expansionError?: string;
}

export type RemoteControlPipelineRunTriggerSource =
  | 'hook'
  | 'chat'
  | 'plan'
  | 'manual';

export interface RemoteControlPipelineRunChatTurn {
  chatId: string;
  userMessageId: string;
  relation: 'launched' | 'watching';
}

export interface RemoteControlPipelineRun {
  survival?: WorkerPipelineSurvivalAssessment;
  pausedAt?: string;
  ownerKind?: 'personal' | 'organization';
  localId: string;
  runId?: string;
  pipelineId: string;
  pipelineName?: string;
  workspaceLocalId: string;
  worktreeLocalId: string;
  status: string;
  startedAt?: string;
  finishedAt?: string;
  parentExecutionId?: string;
  hidden?: boolean;
  truncated?: boolean;
  outputTail?: string;
  triggerSource?: RemoteControlPipelineRunTriggerSource;
  progress?: { completedSteps: number; totalSteps: number };
  statusReasons?: RemoteControlPipelineRunStatusReason[];
  pendingPauses?: RemoteControlPipelinePauseCheckpoint[];
  jobs?: RemoteControlPipelineRunJob[];
  chatTurns?: RemoteControlPipelineRunChatTurn[];
  chatFollowUp?: RemoteControlPipelineRunChatFollowUp;
}

export interface RemoteControlPipelineRunChatFollowUp {
  planAvailable: boolean;
  reportAvailable: boolean;
}

export interface RemoteControlStandaloneWorkEntryFields {
  workEntryId?: string;
  workEntryTitle?: string;
  workEntryCreatedAt?: string;
  workEntryLastMessageAt?: string;
  workEntryLastTouchedAt?: string;
  workEntryOrder?: number;
  workEntryPinned?: boolean;
  workEntryStatus?: 'done';
  workEntryNotificationSpaceId?: string;
}

export interface RemoteControlStandaloneChatSummary extends RemoteControlStandaloneWorkEntryFields {
  usage?: RemoteControlChatUsage;
  projectLocalId: string;
  projectId: string;
  chatId: string;
  title: string;
  customTitle?: string;
  modelLabel?: string;
  modelSelectionMode?: 'auto';
  description?: string;
  lastMessageAt?: string;
  lastMessageRole?: 'user' | 'assistant';
  createdAt?: string;
  archived?: boolean;
  hasActiveChat?: boolean;
  backgroundTasks?: number;
  awaitingApproval?: boolean;
  scheduledMessages?: RemoteControlChatScheduledMessages;
  hasUnread?: boolean;
  providerType?: AgentExecutionHarness;
  executionHarness?: AgentExecutionHarness;
  modelHarnessLocked?: boolean;
  claudeConnectorAvailability?: ClaudeConnectorAvailability;
  model?: RemoteControlChatModel;
  availableModels?: ModelCatalog;
  providerAvailability?: RemoteControlChatProviderAvailability;
  pluginSelectionsDetail?: RemoteControlChatTabPluginSelections;
  deferredToolsAllowed?: boolean;
  queuedMessages?: RemoteControlQueuedMessage[];
  inputDelivery?: ChatInputDeliveryView[];
  waitingDelegationIds?: string[];
  steeringCapabilities?: ChatSteeringCapabilities;
  turnActive?: boolean;
  settingApplication?: RemoteControlChatSettingApplication;
  turnSettings?: RemoteControlChatTurnSettings;
  runningTurnId?: string;
  lastTurnEnd?: RemoteControlChatTurnEnd;
  pendingQuestions?: RemoteControlAskUserQuestionState[];
}

export interface RemoteControlFileRoot {
  workspaceLocalId: string;
  worktreeLocalId: string;
  fileRootLocalId: string;
  label: string;
  rootKind?: WorkerFilesystemRootsListResult['roots'][number]['kind'];
  absolutePath: string;
}

export type RemoteControlChatToolFamily =
  | 'read'
  | 'edit'
  | 'write'
  | 'plan'
  | 'bash'
  | 'grep'
  | 'glob'
  | 'todo'
  | 'web'
  | 'agent'
  | 'ask-user'
  | 'script-output'
  | 'skill'
  | 'monitor'
  | 'claude'
  | 'watcher'
  | 'canopy'
  | 'graph'
  | 'app-advisor'
  | 'pipeline-editor'
  | 'computer-use'
  | 'unknown';

export interface RemoteControlChatAgentBlockData {
  provider?: 'claude' | 'codex';
  toolUseId?: string;
  subagentType?: string;
  description?: string;
  runInBackground?: boolean;
  prompt?: string;
  result?: string;
  isRunning?: boolean;
  isError?: boolean;
  model?: string;
  reasoningEffort?: string;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    cacheReadInputTokens?: number;
    cacheCreationInputTokens?: number;
    toolUses?: number;
    apiCalls?: number;
    contextTokens?: number;
    contextWindow?: number;
    totalCostUsd?: number;
    durationMs?: number;
    model?: string;
  };
  subBlocks?: RemoteControlChatPart[];
  subBlocksTruncated?: boolean;
  omittedSubBlocks?: number;
  taskId?: string;
  taskStatus?: string;
  taskApprovalPending?: boolean;
  taskStopReason?: AgentTaskStopReason | null;
  taskStoppable?: boolean;
  taskErrorMessage?: string;
  createdAt?: number | null;
  startedAt?: number | null;
  completedAt?: number | null;
  modelLabel?: string;
  agentBlockId?: string;
  callId?: string;
  tool?: string;
  status?: string;
  senderThreadId?: string;
  receiverThreadIds?: string[];
  displayName?: string;
  agentsStates?: Record<string, { status: string; message?: string | null }>;
  receiverAgents?: Record<
    string,
    {
      nickname?: string;
      role?: string;
      agentPath?: string;
      model?: string;
      reasoningEffort?: string;
    }
  >;
  codexRootThreadId?: string;
  receiverTimes?: Record<string, { startedAt?: number; settledAt?: number }>;
  receiverSubBlocks?: Record<string, RemoteControlChatPart[]>;
}

export interface RemoteControlChatCompactionData {
  occurredAt: number;
  trigger?: string;
  summary?: string;
  provider?: string;
  interfaceMode?: string;
  tokensBefore?: number;
  tokensAfter?: number;
}

export interface RemoteControlChatAccountSwitchData {
  occurredAt: number;
  account: string;
  previousAccount?: string;
  previousAtLimit?: boolean;
}

export interface RemoteControlChatModsSkippedData {
  occurredAt: number;
  mods: { pluginId: string; reason: string }[];
}

export interface RemoteControlChatVoiceTurnData {
  speaker: 'user' | 'agent';
  text: string;
  occurredAt: number;
}

export function readRemoteControlChatVoiceTurn(
  data: unknown,
): RemoteControlChatVoiceTurnData | undefined {
  if (typeof data !== 'object' || data === null) return undefined;
  const speaker = 'speaker' in data ? data.speaker : undefined;
  const text = 'text' in data ? data.text : undefined;
  const occurredAt = 'occurredAt' in data ? data.occurredAt : undefined;
  if (
    (speaker !== 'user' && speaker !== 'agent') ||
    typeof text !== 'string' ||
    text.trim().length === 0
  ) {
    return undefined;
  }
  return {
    speaker,
    text,
    occurredAt: typeof occurredAt === 'number' ? occurredAt : 0,
  };
}

export interface RemoteControlTurnTimerAutoRoutedModel {
  autoRoutedModel: string;
  autoRoutedModelLabel?: string;
}

export type RemoteControlTurnTimerEndReason =
  | 'cancelled'
  | 'failed'
  | 'interrupted';

export function readTurnTimerAutoRoutedModelLabel(
  data: unknown,
): string | undefined {
  if (typeof data !== 'object' || data === null) return undefined;
  const model =
    'autoRoutedModel' in data && typeof data.autoRoutedModel === 'string'
      ? data.autoRoutedModel.trim()
      : '';
  if (model.length === 0) return undefined;
  const label =
    'autoRoutedModelLabel' in data &&
    typeof data.autoRoutedModelLabel === 'string'
      ? data.autoRoutedModelLabel.trim()
      : '';
  return label.length > 0 ? label : model;
}

export interface RemoteControlChatToolResultData {
  toolUseId?: string;
  output: string;
  isError: boolean;
  interruption?: ToolInterruption;
  agentArtifacts?: AgentArtifactReceiptV1[];
}

export interface RemoteControlChatPart {
  kind:
    | 'mcp_activation'
    | 'text'
    | 'tool_use'
    | 'tool_result'
    | 'thinking'
    | 'attachment'
    | 'image'
    | 'agent'
    | 'turn_timer'
    | 'steering'
    | 'prompt_source'
    | 'compaction'
    | 'account_switch'
    | 'mods_skipped'
    | 'voice_turn'
    | RemoteControlChatOriginMarkerKind;
  data?: unknown;
  followsText?: true;
  blockOrdinal?: number;
  outputLocator?: {
    messageId: string;
    blockOrdinal: number;
    field: 'output';
  };
  occurrence?: {
    id: string;
    revision: number;
  };
  toolFamily?: RemoteControlChatToolFamily;
}

export interface TurnOutcomeCounts {
  blocked: number;
  failed: number;
  interrupted: number;
}

export interface TurnOutcomeEvidence {
  settled: boolean;
  resultsComplete: boolean;
}

export function classifyTurnStepOutcome(
  result: { isError: boolean; interruption?: ToolInterruption } | undefined,
  blocked: boolean,
  evidence?: TurnOutcomeEvidence,
): keyof TurnOutcomeCounts | undefined {
  if (blocked) return 'blocked';
  if (result?.interruption) return 'interrupted';
  if (result?.isError) return 'failed';
  if (!result && evidence?.settled && evidence.resultsComplete)
    return 'interrupted';
  return undefined;
}

export function isTurnOutcomeCounts(
  value: unknown,
): value is TurnOutcomeCounts {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    'blocked' in value &&
    'failed' in value &&
    'interrupted' in value &&
    [value.blocked, value.failed, value.interrupted].every(
      (count) =>
        typeof count === 'number' && Number.isSafeInteger(count) && count >= 0,
    )
  );
}

export function readTurnOutcomeCounts(
  value: unknown,
): TurnOutcomeCounts | undefined {
  if (
    typeof value !== 'object' ||
    value === null ||
    Array.isArray(value) ||
    !('blocked' in value) ||
    !('failed' in value)
  )
    return undefined;
  const normalized = {
    blocked: value.blocked,
    failed: value.failed,
    interrupted: 'interrupted' in value ? value.interrupted : 0,
  };
  return isTurnOutcomeCounts(normalized) ? normalized : undefined;
}

export function turnStepKind(toolName: string, input: unknown): string {
  let parsed = input;
  if (typeof input === 'string') {
    try {
      parsed = JSON.parse(input);
    } catch {
      return toolName;
    }
  }
  const action =
    typeof parsed === 'object' && parsed !== null && 'action' in parsed
      ? parsed.action
      : undefined;
  const type =
    typeof action === 'object' && action !== null && 'type' in action
      ? action.type
      : undefined;
  return typeof type === 'string' ? `${toolName}\u0000${type}` : toolName;
}

export interface TurnRecoveryStep {
  kind: string;
  outcome: keyof TurnOutcomeCounts | undefined;
  answered: boolean;
}

export function countRecoveredTurnFailures(
  steps: Iterable<TurnRecoveryStep>,
): number {
  return findRecoveredTurnFailures(steps).size;
}

export function findRecoveredTurnFailures<T extends TurnRecoveryStep>(
  steps: Iterable<T>,
): Set<T> {
  const pending = new Map<string, T[]>();
  const recovered = new Set<T>();
  for (const step of steps) {
    if (step.outcome === 'failed') {
      const waiting = pending.get(step.kind);
      if (waiting) waiting.push(step);
      else pending.set(step.kind, [step]);
    } else if (step.outcome === undefined && step.answered) {
      for (const failed of pending.get(step.kind) ?? []) recovered.add(failed);
      pending.delete(step.kind);
    }
  }
  return recovered;
}

export function readRecoveredTurnFailures(
  value: unknown,
  outcomes: TurnOutcomeCounts | undefined,
): number | undefined {
  return typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    outcomes !== undefined &&
    value <= outcomes.failed
    ? value
    : undefined;
}

export interface TurnOutcomeStepDetail {
  toolUseId: string;
  outcome: keyof TurnOutcomeCounts;
  toolName: string;
  input: string;
  output?: string;
  interruption?: ToolInterruption;
  recovered?: boolean;
}

export interface RemoteControlChatTurnEnd {
  userMessageId: string;
  outcome: 'completed' | 'failed' | 'cancelled';
  endedAt: string;
}

export interface RemoteControlChatSettingApplication {
  model: 'live' | 'next_turn';
  thinkingLevel: 'live' | 'next_turn';
}

export interface RemoteControlChatTurnSettings {
  model?: string;
  thinkingLevel?: RemoteControlChatThinkingLevel;
}

export interface RemoteControlChatTurnGroup {
  files?: TurnFileRecord[];
  userMessageId: string;
  wake?: {
    taskLabel?: string;
    spawningUserMessageId?: string;
    spawningToolUseId?: string;
    event?: true;
    scheduled?: true;
    toolsLoaded?: true;
    peerMessage?: true;
  };
  intermediateMessageIds: string[];
  finalMessageIds: string[];
  expandedMessageIds?: string[];
  leadingMessageIds?: string[];
  complete?: boolean;
  revertedAt?: string;
  revertedPreview?: string;
  summary?: {
    thinkingCount?: number;
    messageCount?: number;
    bashCount?: number;
    readCount?: number;
    editCount?: number;
    writeCount?: number;
    planCount?: number;
    grepCount?: number;
    globCount?: number;
    todoCount?: number;
    webCount?: number;
    agentCount?: number;
    askUserCount?: number;
    scriptOutputCount?: number;
    claudeCount?: number;
    watcherCount?: number;
    canopyCount?: number;
    graphCount?: number;
    computerUseCount?: number;
    otherCount?: number;
  };
}

export interface RemoteControlChatMessage {
  messageId: string;
  promptSource?: 'human' | 'automated';
  autoResume?: AutoResumeMetadata;
  watcherFired?: ChatWatcherFiredInfo;
  presentationOrder?: number;
  clientRequestId?: string;
  author?: { userId: string; name: string; image?: string };
  sourceKey?: string;
  chatId: string;
  role: 'user' | 'assistant' | 'system';
  continuesTurn?: true;
  status: 'streaming' | 'complete' | 'failed' | 'cancelled';
  text: string;
  errorCode?: string;
  errorMessage?: string;
  parts?: RemoteControlChatPart[];
  hasAgentActivity?: true;
  createdAtMs: number;
  updatedAtMs?: number;
  attachments?: RemoteControlChatMessageAttachment[];
  agentSent?: AgentSentInfo;
  silent?: true;
  silentInput?: 'person' | 'background';
  contextProjectId?: string;
}

export function readChatPromptSource(
  message: Pick<RemoteControlChatMessage, 'promptSource' | 'parts'>,
): 'human' | 'automated' | undefined {
  if (message.promptSource === 'human' || message.promptSource === 'automated')
    return message.promptSource;
  for (const part of message.parts ?? []) {
    const data = part.data;
    if (
      part.kind !== 'prompt_source' ||
      typeof data !== 'object' ||
      data === null ||
      !('source' in data)
    )
      continue;
    if (data.source === 'human' || data.source === 'automated')
      return data.source;
  }
  return undefined;
}

export function readChatWatcherFired(
  message: Pick<RemoteControlChatMessage, 'watcherFired' | 'parts'>,
): ChatWatcherFiredInfo | undefined {
  const topLevel = parseChatWatcherFiredInfo(message.watcherFired);
  if (topLevel) return topLevel;
  for (const part of message.parts ?? []) {
    const data = part.data;
    if (
      part.kind !== 'prompt_source' ||
      typeof data !== 'object' ||
      data === null ||
      !('watcherFired' in data)
    )
      continue;
    const watcherFired = parseChatWatcherFiredInfo(data.watcherFired);
    if (watcherFired) return watcherFired;
  }
  return undefined;
}

export interface RemoteControlChatEventPayload {
  scope: RemoteControlChatScope;
  workspaceLocalId?: string;
  worktreeLocalId?: string;
  projectLocalId?: string;
  projectId?: string;
  workEntryId?: string;
  chatId: string;
  baseRevision?: number;
  revision?: number;
  message: RemoteControlChatMessage;
}

export interface RemoteControlAppAdvisorChatEventPayload {
  chatId: string;
  message: RemoteControlChatMessage;
}

export interface RemoteControlAppAdvisorWorkEntry {
  readonly id: string;
  readonly title?: string;
  readonly createdAt?: string;
  readonly lastMessageAt?: string;
  readonly order: number;
}

export interface RemoteControlAppAdvisorChatSummary extends Omit<
  RemoteControlChatSummaryEntity,
  'scope'
> {
  workEntryId?: string;
  workEntryTitle?: string;
  workEntryCreatedAt?: string;
  workEntryLastMessageAt?: string;
  workEntryOrder?: number;
  desktopCurrent?: boolean;
  role?: 'primary';
  armedWatcherCount?: number;
}

export type RemoteControlChatScope = 'worktree' | 'standalone' | 'app_advisor';

export type RemoteControlTranscriptCursor = string;

export interface RemoteControlChatTranscriptWindow {
  chatId: string;
  scope: RemoteControlChatScope;
  liveTailCursor: RemoteControlTranscriptCursor | null;
  historyCursor: RemoteControlTranscriptCursor | null;
}

export interface RemoteControlChatHistoryRequest {
  scope: RemoteControlChatScope;
  chatId: string;
  workspaceLocalId?: string;
  worktreeLocalId?: string;
  before: RemoteControlTranscriptCursor | null;
  limitTurns?: number;
}

export interface RemoteControlChatHistoryChunk {
  chatId: string;
  scope: RemoteControlChatScope;
  workspaceLocalId?: string;
  worktreeLocalId?: string;
  segment: 'historical';
  messages: RemoteControlChatMessage[];
  nextCursor: RemoteControlTranscriptCursor | null;
}

export const REMOTE_CONTROL_LIVE_TAIL_TURNS_DEFAULT = 20;

export const REMOTE_CONTROL_HISTORY_CHUNK_TURNS_DEFAULT = 20;

export const REMOTE_CONTROL_HISTORY_CHUNK_TURNS_MAX = 100;

export interface RemoteControlScriptDescriptor {
  localId?: string;
  name: string;
  scriptKey: string;
  source?: string;
  workspaceLocalId?: string;
  worktreeLocalId?: string;
  scriptName?: string;
  target?: string;
  repoId?: string;
  repoName?: string;
  command?: string;
  lifecycle?:
    | 'before'
    | 'setup'
    | 'after'
    | 'launch'
    | 'teardown'
    | 'custom'
    | null;
  runDisabled?: boolean;
}
export interface RemoteControlScriptRunProjection {
  localId?: string;
  name: string;
  scriptKey: string;
  status: string;
  workspaceLocalId?: string;
  worktreeLocalId?: string;
  scriptName?: string;
  target?: string;
  repoId?: string;
  repoName?: string;
  startedAt?: string;
  finishedAt?: string;
  outputTail?: string;
  command?: string;
  lifecycle?:
    | 'before'
    | 'setup'
    | 'after'
    | 'launch'
    | 'teardown'
    | 'custom'
    | null;
  durationMs?: number;
  exitCode?: number | null;
  timedOut?: boolean;
  cancelable?: boolean;
  startError?: string;
}
export interface RemoteControlHookDescriptor {
  localId?: string;
  name: string;
  hookKey: string;
  triggerName: string;
  source?: string;
  workspaceLocalId?: string;
  worktreeLocalId?: string;
  target?: string;
  repoId?: string;
  repoName?: string;
  paused?: boolean;
  runDisabled?: boolean;
  runDisabledReason?: string;
}
export interface RemoteControlHookRunProjection {
  localId?: string;
  name: string;
  hookKey: string;
  triggerName: string;
  status: string;
  workspaceLocalId?: string;
  worktreeLocalId?: string;
  target?: string;
  repoId?: string;
  repoName?: string;
  startedAt?: string;
  finishedAt?: string;
  outputTail?: string;
  activeActionIndex?: number;
}

export interface RemoteControlMcpServerEntity {
  localId: string;
  workspaceLocalId: string;
  worktreeLocalId: string;
  serverName: string;
  displayName: string;
  source: 'standalone' | 'collection' | 'bundle' | 'plugin';
  type: 'http' | 'command';
  enabled: boolean;
  authStatus:
    | 'not_configured'
    | 'not_connected'
    | 'connected'
    | 'expired'
    | 'error'
    | 'unsupported';
  authStatusLabel: string;
  canRefresh?: boolean;
  serverId?: string;
  configId?: string;
  configName?: string;
  collectionId?: string;
  bundleId?: string;
  marketplaceId?: string;
  pluginName?: string;
  pluginServerName?: string;
}

export interface RemoteControlBackgroundProcessEntity {
  localId: string;
  workspaceLocalId: string;
  worktreeLocalId: string;
  chatId: string;
  toolUseId: string;
  taskId?: string;
  kind: 'agent' | 'bash' | 'task' | 'workflow';
  description: string;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'stopped';
  startedAt: number;
  updatedAt: number;
  summary?: string;
  lastDescription?: string;
  canStop: boolean;
}

export interface RemoteControlPlan {
  localId?: string;
  title: string;
  status: string;
  source?: string;
  sourceFilePath?: string;
  content?: string;
  reviewStatus?: string;
  approvedAt?: string | null;
  dismissedAt?: string | null;
  hidden?: boolean;
  workspaceLocalId?: string;
  worktreeLocalId?: string;
  steps?: Array<{ id: string; label: string; status: string }>;
  latestRevisionNumber?: number;
  revisionNumber?: number;
}
export interface RemoteControlPipeline extends RemoteControlPipelineMetadata {
  localId?: string;
  pipelineId?: string;
  name: string;
  workspaceLocalId?: string;
  worktreeLocalId?: string;
}
export interface RemoteControlPipelineRunProjection {
  localId?: string;
  pipelineId?: string;
  pipelineLocalId?: string;
  pipelineName: string;
  status: string;
  workspaceLocalId?: string;
  worktreeLocalId?: string;
  startedAt?: string;
  finishedAt?: string;
  parentExecutionId?: string;
  hidden?: boolean;
  outputTail?: string;
}
export interface RemoteControlChangedFilesNotice {
  kind: 'truncated' | 'base_unavailable' | 'unavailable' | 'sleeping';
  repoId?: string;
  repoName?: string;
}

export interface RemoteControlChangedFiles {
  revision?: string;
  localId?: string;
  workspaceLocalId?: string;
  worktreeLocalId: string;
  uncommitted: RemoteControlChangedFile[];
  committed: RemoteControlChangedFile[];
  notices?: RemoteControlChangedFilesNotice[];
  page?: RemoteControlChangedFilesPage;
}
export interface RemoteControlDiffSnapshot {
  localId?: string;
  filePath: string;
  repoId?: string;
  patch: string;
  rangeLabel?: string;
  workspaceLocalId?: string;
  worktreeLocalId?: string;
}
export interface RemoteControlPrStatus extends PullRequestActivity {
  localId?: string;
  workspaceLocalId?: string;
  worktreeLocalId: string;
  number?: number | null;
  url?: string;
  state?: string;
  baseBranch?: string;
  headBranch?: string;
  title?: string;
  checkStatus?: 'passing' | 'failing' | 'pending' | 'neutral' | 'none';
  checkDetails?: RemoteControlPullRequestCheckDetail[];
  reviewStatus?: 'approved' | 'changes-requested' | 'pending' | 'none';
  hasConflicts?: boolean;
  commentCount?: number;
  updatedAt?: string;
  creationPhase?: RemoteControlPrCreationPhase | null;
  labels?: RemoteControlPullRequestLabel[];
  mergeReady?: boolean;
  repos?: RemoteControlPullRequestRepo[];
  creationProgress?: RemoteControlPrCreationProgress | null;
  refreshError?: string;
}
export interface RemoteControlFileRootProjection {
  localId?: string;
  workspaceLocalId?: string;
  worktreeLocalId: string;
  label: string;
  rootKind?: RemoteControlFileRoot['rootKind'];
  absolutePath: string;
}
export interface RemoteControlFileTreeNode {
  name: string;
  isDir: boolean;
  relativePath?: string;
  savedCopy?: true;
  currentSession?: true;
  secondaryLabel?: string;
}

export interface RemoteControlFilePreviewProjection {
  localId?: string;
  fileRootLocalId?: string;
  filePath: string;
  contents: string;
  truncated: boolean;
  modifiedAtMs?: number;
  unsupported?: boolean;
  diffMode?: 'unchanged' | 'modified';
}

export interface RemoteControlTerminalSessionEntity {
  localId: string;
  terminalLocalId: string;
  workspaceLocalId?: string;
  worktreeLocalId?: string;
  title?: string;
  cwd?: string;
  running?: boolean;
  exited?: boolean;
  exitCode?: number | null;
  signal?: string | null;
  buffer?: string;
}

export interface RemoteControlChatSummaryPluginSelections {
  collectionIds: string[];
  skillCount: number;
  pluginCount: number;
  mcpServerCount: number;
}

export interface RemoteControlChatProviderAvailability {
  claude?: boolean;
  codex?: boolean;
  ollama?: boolean;
  cursor?: boolean;
  copilot?: boolean;
  antigravity?: boolean;
  opencode?: boolean;
  setup?: RemoteControlProviderSetupStatuses;
}

export type RemoteControlManagedProvider =
  | 'antigravity'
  | 'cursor'
  | 'copilot'
  | 'opencode';

export const REMOTE_CONTROL_MANAGED_PROVIDERS = [
  'antigravity',
  'cursor',
  'copilot',
  'opencode',
] as const satisfies readonly RemoteControlManagedProvider[];

export type RemoteControlProviderSetupState =
  | 'ready'
  | 'unsupported_host'
  | 'not_installed'
  | 'disabled'
  | 'signed_out'
  | 'unavailable'
  | 'flag_off';

export const REMOTE_CONTROL_PROVIDER_SETUP_STATES = [
  'ready',
  'unsupported_host',
  'not_installed',
  'disabled',
  'signed_out',
  'unavailable',
  'flag_off',
] as const satisfies readonly RemoteControlProviderSetupState[];

export type RemoteControlProviderSetupStatuses = Partial<
  Record<RemoteControlManagedProvider, RemoteControlProviderSetupState>
>;

export function readRemoteControlProviderSetupStatuses(
  value: unknown,
): RemoteControlProviderSetupStatuses | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return undefined;
  const statuses: RemoteControlProviderSetupStatuses = {};
  for (const provider of REMOTE_CONTROL_MANAGED_PROVIDERS) {
    const state: unknown = Reflect.get(value, provider);
    const known = REMOTE_CONTROL_PROVIDER_SETUP_STATES.find(
      (candidate) => candidate === state,
    );
    if (known) statuses[provider] = known;
  }
  return statuses;
}

export type RemoteControlProviderUsageProvider = 'claude' | 'codex' | 'copilot';

export const REMOTE_CONTROL_PROVIDER_USAGE_PROVIDERS = [
  'claude',
  'codex',
  'copilot',
] as const satisfies readonly RemoteControlProviderUsageProvider[];

export function isRemoteControlProviderUsageProvider(
  value: unknown,
): value is RemoteControlProviderUsageProvider {
  return value === 'claude' || value === 'codex' || value === 'copilot';
}

export const REMOTE_CONTROL_PROVIDER_USAGE_LOCAL_ID = 'overview';

export type RemoteControlProviderUsageAuthState =
  | 'authenticated'
  | 'unauthenticated'
  | 'unknown'
  | 'error';

export type RemoteControlProviderUsageErrorKind =
  | 'auth'
  | 'network'
  | 'service'
  | 'unsupported'
  | 'unknown';

export interface RemoteControlProviderUsageError {
  kind: RemoteControlProviderUsageErrorKind;
  message: string;
}

export type RemoteControlProviderUsageCreditUnit = 'usd' | 'credits';

export interface RemoteControlProviderUsageCredits {
  unit: RemoteControlProviderUsageCreditUnit;
  spent?: number;
  remaining?: number;
  total?: number;
}

export interface RemoteControlProviderUsageSpend {
  currency?: string;
  used?: number;
  limit?: number | null;
  isEnabled?: boolean;
}

export interface RemoteControlProviderUsageWindow {
  id: string;
  label: string;
  unlimited?: boolean;
  usedPercent?: number;
  resetsAt?: string;
  windowDurationMs?: number;
  credits?: RemoteControlProviderUsageCredits;
  spend?: RemoteControlProviderUsageSpend;
}

export const REMOTE_CONTROL_PROVIDER_USAGE_MAX_ACCOUNTS = 50;

export const REMOTE_CONTROL_PROVIDER_USAGE_MAX_ACCOUNT_WINDOWS = 20;

export const REMOTE_CONTROL_PROVIDER_USAGE_MAX_ACCOUNT_LABEL_LENGTH = 320;

export type RemoteControlProviderUsageAccountStatus =
  | 'active'
  | 'cooling'
  | 'error'
  | 'disabled'
  | 'refreshing'
  | 'pending';

export type RemoteControlProviderUsageAccountSource = 'live' | 'passive';

export interface RemoteControlProviderUsageAccount {
  id: string;
  label?: string;
  planLabel?: string;
  status: RemoteControlProviderUsageAccountStatus;
  signInRequired?: true;
  availableAt?: string;
  usageSource?: RemoteControlProviderUsageAccountSource;
  lastUpdatedAt?: string;
  error?: RemoteControlProviderUsageError;
  retryAt?: string;
  windows: RemoteControlProviderUsageWindow[];
}

export interface RemoteControlProviderUsageEntry {
  provider: RemoteControlProviderUsageProvider;
  authState: RemoteControlProviderUsageAuthState;
  accountEmail?: string;
  accountLabel?: string;
  planLabel?: string;
  lastUpdatedAt?: string;
  error?: RemoteControlProviderUsageError;
  windows: RemoteControlProviderUsageWindow[];
  accounts?: RemoteControlProviderUsageAccount[];
}

export interface RemoteControlProviderUsageProjection {
  openCodeAccounts?: OpenCodeAccountSnapshot;
  antigravityAccount?: AntigravityAccountSnapshot;
  updatedAt: string;
  providers: RemoteControlProviderUsageEntry[];
}

export type RemoteControlProviderUsageRefreshProvider =
  | 'claude'
  | 'codex'
  | 'copilot'
  | 'opencode';

export function isRemoteControlProviderUsageRefreshProvider(
  value: unknown,
): value is RemoteControlProviderUsageRefreshProvider {
  return value === 'opencode' || isRemoteControlProviderUsageProvider(value);
}

export interface RemoteControlProviderUsageRefreshPayload {
  provider: RemoteControlProviderUsageRefreshProvider;
}

export interface RemoteControlProviderUsageRefreshResult {
  provider: RemoteControlProviderUsageRefreshProvider;
  accepted: true;
}

export const RemoteControlProviderUsageLimitsGetPayloadSchema = z.strictObject(
  {},
);
export type RemoteControlProviderUsageLimitsGetPayload = z.output<
  typeof RemoteControlProviderUsageLimitsGetPayloadSchema
>;
export type RemoteControlProviderUsageLimitsGetResult = UsageLimitsSnapshot;

export interface RemoteControlChatUsage {
  reportedTurnUsage?: ReportedTurnUsage | null;
  opencodeReportedUsage?: OpenCodeReportedUsage | null;
  contextTokens?: number;
  contextWindow?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  totalCostUsd?: number;
  numTurns?: number;
  durationMs?: number;
  model?: string;
}

export type RemoteControlChatStreamingStatus = 'compacting' | 'continuing';

export interface RemoteControlChatUsageLimit {
  provider: 'claude' | 'codex';
  message?: string;
  resetsAt?: number;
  dismissKey: string;
}

export interface RemoteControlQueuedMessage {
  id: string;
  promptSource?: 'human' | 'automated';
  autoResume?: AutoResumeMetadata;
  text: string;
  origin: 'desktop' | 'portal';
  enqueuedAtMs: number;
  turnPhase?: ChatTurnPhase;
  agentSent?: AgentSentInfo;
  watcherFired?: ChatWatcherFiredInfo;
  lastErrorMessage?: string;
  retryable?: boolean;
  retryBlockedReason?: QueuedMessageRetryBlockedReason;
  heldUntilRetry?: true;
  editLocked?: boolean;
  forceLocked?: boolean;
  hasAttachments?: boolean;
  attachmentEditsPreservePayload?: boolean;
  editLockAdvisory?: boolean;
  canSteer?: boolean;
  steerBlockedByCapabilityChange?: boolean;
  waitingReason?: QueuedMessageWaitingReason;
  heldRemoteSenderLabel?: string;
  steerRefusal?: QueuedMessageSteerRefusal;
  queueStall?: QueuedMessageQueueStall;
  restartHeldChanges?: readonly SettingsHeldChange[];
  supersedesUserMessageId?: string;
  delivering?: boolean;
}

export interface RemoteControlChatScheduledMessages {
  count: number;
  nextAt?: string;
}

export interface RemoteControlChatSummaryEntity {
  hasUnread?: boolean;
  localId: string;
  chatId: string;
  scope: RemoteControlChatScope;
  queuedMessages?: RemoteControlQueuedMessage[];
  inputDelivery?: ChatInputDeliveryView[];
  waitingDelegationIds?: string[];
  steeringCapabilities?: ChatSteeringCapabilities;
  workspaceLocalId?: string;
  worktreeLocalId?: string;
  title: string;
  customTitle?: string;
  description?: string;
  order?: number;
  createdAt?: string;
  lastMessageAt?: string;
  lastMessageRole?: 'user' | 'assistant';
  messageCount?: number;
  modelLabel?: string;
  modelSelectionMode?: 'auto';
  modelRoutingSupported?: true;
  providerType?: string;
  executionHarness?: AgentExecutionHarness;
  modelHarnessLocked?: boolean;
  claudeConnectorAvailability?: ClaudeConnectorAvailability;
  selectedRepoId?: string;
  active?: boolean;
  turnActive?: boolean;
  turnElapsedMs?: number;
  settingApplication?: RemoteControlChatSettingApplication;
  turnSettings?: RemoteControlChatTurnSettings;
  turnPhase?: ChatTurnPhase;
  backgroundTasks?: number;
  backgroundDelegations?: number;
  awaitingApproval?: boolean;
  scheduledMessages?: RemoteControlChatScheduledMessages;
  usageLimit?: RemoteControlChatUsageLimit;
  usage?: RemoteControlChatUsage;
  streamingStatus?: RemoteControlChatStreamingStatus;
  planMode?: boolean;
  planReview?: RemoteControlChatPlanReview | null;
  planExitPending?: boolean;
  forkContext?: 'fresh' | 'visible-transcript' | null;
  thinkingLevel?: RemoteControlChatThinkingLevel;
  fastMode?: boolean;
  speed?: CodexSpeed;
  model?: RemoteControlChatModel;
  pluginSelections?: RemoteControlChatSummaryPluginSelections;
  pluginSelectionsDetail?: RemoteControlChatTabPluginSelections;
  pluginSelectionsUnread?: true;
  deferredToolsAllowed?: boolean;
  capabilityBundles?: {
    activeDigest?: string;
    pendingDigest?: string;
    warnings?: string[];
    unavailable?: CapabilityUnavailable[];
  };
  providerAvailability?: RemoteControlChatProviderAvailability;
  availableModels?: ModelCatalog;
  codexPersistentAvailable?: true;
  chatTurnGroups?: RemoteControlChatTurnGroup[];
  lastTurnEnd?: RemoteControlChatTurnEnd;
  pendingQuestions?: RemoteControlAskUserQuestionState[];
}

export interface RemoteControlTodoItem {
  id: string;
  content: string;
  status: 'pending' | 'in_progress' | 'completed';
}

export interface RemoteControlChatTodoProjection {
  localId: string;
  workspaceLocalId: string;
  worktreeLocalId: string;
  chatId: string;
  items: RemoteControlTodoItem[];
}

export type RemoteControlWorktreePipelineStatus =
  | 'running'
  | 'unseen'
  | 'unseen-failure'
  | 'paused';

export type RemoteControlWorktreeTerminalStatus =
  | 'running'
  | 'unseen'
  | 'unseen-failure';

export type RemoteControlWorktreeScriptStatus = 'running';

export type RemoteControlWorktreeHookStatus = 'running';

export type RemoteControlWorktreeSplitPrStatus =
  | 'preparing'
  | 'running'
  | 'ready'
  | 'completed'
  | 'failed';

export type RemoteControlWorktreeSetupPhase =
  | 'idle'
  | 'git-pending'
  | 'running-setup'
  | 'running-teardown'
  | 'running-archive';

export type RemoteControlWorkspaceWarningState =
  | 'missing-scripts'
  | 'mismatch'
  | null;

export type RemoteControlViewMode = 'worktrees' | 'standalone-chats';

export type RemoteControlRowBackend = 'remote-control' | 'cloud' | 'desktop';

export type RemoteControlWorkspaceLayout = 'tree' | 'flat';

export function resolveWorkspaceLayout(workspace: {
  readonly type?: 'single-repo' | 'multi-repo' | 'cowork';
  readonly layout?: RemoteControlWorkspaceLayout;
}): RemoteControlWorkspaceLayout {
  if (workspace.layout !== undefined) return workspace.layout;
  return workspace.type === 'cowork' ? 'flat' : 'tree';
}

const GITHUB_AVATAR_HOSTS: ReadonlySet<string> = new Set([
  'github.com',
  'avatars.githubusercontent.com',
]);

export function readRemoteControlWorkspaceAvatarUrl(
  value: unknown,
): string | undefined {
  if (typeof value !== 'string' || value.length === 0) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && GITHUB_AVATAR_HOSTS.has(url.hostname)
      ? value
      : undefined;
  } catch {
    return undefined;
  }
}

export interface RemoteControlSessionShellState {
  w5Recovery?: W5RecoveryStatus;
  backgroundService?: SharedBackgroundServiceStatus;
  autoDeleteAttention?: AutoDeleteAttention[];
  providerUsage?: RemoteControlProviderUsageProjection;
  workspaces: Array<{
    placeholder?: { projectId: string; state: OrgProjectPlaceholderState };
    localId: string;
    name: string;
    rootPath?: string;
    type: 'single-repo' | 'multi-repo' | 'cowork';
    layout?: RemoteControlWorkspaceLayout;
    worktreeIdClaimPrefix?: string;
    backend?: RemoteControlRowBackend;
    color?: string;
    avatarUrl?: string;
    repositoryIdentity?: RemoteControlRepositoryIdentity;
    temporary?: boolean;
    hidden?: boolean;
    sharedFrom?: true;
    chatsHome?: true;
    owner?:
      | { type: 'personal' }
      | { type: 'organization'; organizationId: string; projectId: string }
      | { type: 'cloud-organization'; organizationId: string };
    alwaysShow?: boolean;
    order?: number;
    collapsed?: boolean;
    itemSortMode?: 'manual' | 'last-updated';
    itemGroups?: SidebarItemGroup[];
    activitySectionOrder?: string[];
    warningState?: RemoteControlWorkspaceWarningState;
    autoArchiveDays?: number | null;
    archiveRetentionDays?: number;
    archivedContainerCount?: number;
    repos?: Array<{ id: string; name: string; repoPath: string }>;
  }>;
  worktrees: Array<{
    localId: string;
    workspaceLocalId: string;
    branch: string;
    label?: string;
    displayName?: string;
    backend?: RemoteControlRowBackend;
    hidden?: boolean;
    pinned?: boolean;
    order?: number;
    branchGroupingParentWorktreeId?: string;
    trackedBaseBranch?: string | null;
    status?: string;
    busy?: boolean;
    createdAt?: string;
    pausedHookKeys?: string[];
    notificationSpaceId?: string;
    pipelineStatus?: RemoteControlWorktreePipelineStatus;
    terminalStatus?: RemoteControlWorktreeTerminalStatus;
    scriptStatus?: RemoteControlWorktreeScriptStatus;
    hookStatus?: RemoteControlWorktreeHookStatus;
    splitPrStatus?: RemoteControlWorktreeSplitPrStatus;
    splitPrStatusMessage?: string;
    splitPrLocked?: boolean;
    isStreaming?: boolean;
    backgroundTasks?: number;
    isRunningRun?: boolean;
    isDiscovering?: boolean;
    setupPhase?: RemoteControlWorktreeSetupPhase;
    awaitingApproval?: boolean;
    hasUnread?: boolean;
    healthIssue?: { status: 'broken' | 'mismatch'; reason?: string };
    lastActivityAt?: string;
    diffStats?: { insertions: number; deletions: number };
    mergingPr?: boolean;
    mergePrPhase?:
      | 'queued'
      | 'checking_mergeability'
      | 'waiting_mergeability'
      | 'merging'
      | 'refreshing_pr_status'
      | null;
    lastKnownPrStatus?: {
      repos: Array<{
        repoId: string;
        repoName: string;
        status: {
          prNumber: number;
          prUrl: string;
          state: 'open' | 'merged' | 'closed' | 'draft';
          title: string;
          checkStatus: 'passing' | 'failing' | 'pending' | 'neutral' | 'none';
          reviewStatus: 'approved' | 'changes_requested' | 'pending' | 'none';
          hasConflicts: boolean;
          commentCount: number;
          unresolvedReviewThreadCount?: number;
          mergeQueue?: {
            inQueue: boolean;
            position?: number | null;
            phase?: RemoteControlPrMergeQueuePhase;
          };
          updatedAt: string;
        } | null;
      }>;
      lastCheckedAt: string;
    } | null;
  }>;
  chatProjects: Array<{ localId: string; name: string; createdAt?: string }>;
  standaloneChats: Array<
    RemoteControlStandaloneWorkEntryFields & {
      usage?: RemoteControlChatUsage;
      queuedMessages?: RemoteControlQueuedMessage[];
      inputDelivery?: ChatInputDeliveryView[];
      waitingDelegationIds?: string[];
      steeringCapabilities?: ChatSteeringCapabilities;
      localId: string;
      projectLocalId: string;
      title: string;
      customTitle?: string;
      description?: string;
      modelLabel?: string;
      lastMessageAt?: string;
      lastMessageRole?: 'user' | 'assistant';
      createdAt?: string;
      archived?: boolean;
      hasActiveChat?: boolean;
      backgroundTasks?: number;
      awaitingApproval?: boolean;
      scheduledMessages?: RemoteControlChatScheduledMessages;
      hasUnread?: boolean;
      providerType?: AgentExecutionHarness;
      executionHarness?: AgentExecutionHarness;
      modelHarnessLocked?: boolean;
      claudeConnectorAvailability?: ClaudeConnectorAvailability;
      model?: RemoteControlChatModel;
      availableModels?: ModelCatalog;
      providerAvailability?: RemoteControlChatProviderAvailability;
      pluginSelectionsDetail?: RemoteControlChatTabPluginSelections;
      deferredToolsAllowed?: boolean;
      turnActive?: boolean;
      runningTurnId?: string;
      lastTurnEnd?: RemoteControlChatTurnEnd;
      pendingQuestions?: RemoteControlAskUserQuestionState[];
    }
  >;
  scriptDescriptors: RemoteControlScriptDescriptor[];
  scriptRuns: RemoteControlScriptRunProjection[];
  hookDescriptors: RemoteControlHookDescriptor[];
  hookRuns: RemoteControlHookRunProjection[];
  mcpServers?: RemoteControlMcpServerEntity[];
  plans: RemoteControlPlan[];
  pipelines: RemoteControlPipeline[];
  pipelineRuns: RemoteControlPipelineRunProjection[];
  chatMessages: RemoteControlChatMessageView[];
  chatTranscripts?: Record<string, RemoteControlChatTranscriptWindow>;
  chatSummaries: RemoteControlChatSummaryEntity[];
  appAdvisorChats?: RemoteControlAppAdvisorChatSummary[];
  appAdvisorWorkEntries?: RemoteControlAppAdvisorWorkEntry[];
  appAdvisorItemGroups?: SidebarItemGroup[];
  todoLists?: RemoteControlChatTodoProjection[];
  backgroundProcesses?: RemoteControlBackgroundProcessEntity[];
  watchers?: RemoteControlWatcherEntity[];
  terminalSessions: RemoteControlTerminalSessionEntity[];
  terminalBuffers: Record<string, string>;
  changedFiles: Record<string, RemoteControlChangedFiles>;
  diffSnapshots: Record<string, RemoteControlDiffSnapshot>;
  prStatuses: Record<string, RemoteControlPrStatus>;
  fileRoots: RemoteControlFileRootProjection[];
  fileTree: Record<string, RemoteControlFileTreeNode[]>;
  fileTreeTruncated?: Record<string, boolean>;
  fileTreeRevisionByRoot?: Record<string, number>;
  filePreviews: Record<string, RemoteControlFilePreviewProjection>;
  worktreeSummaries?: RemoteControlWorktreeSummaryEntity[];
  viewMode?: RemoteControlViewMode;
  availableModels?: ModelCatalog;
  providerAvailability?: RemoteControlChatProviderAvailability;
  refreshing: boolean;
  connectionStatus: RemoteControlConnectionStatus;
}

export interface RemoteControlWorktreeSummaryEntity {
  localId: string;
  workspaceLocalId?: string;
  worktreeLocalId: string;
  title: string;
  description: string;
  highlights?: string[];
  repos?: Array<{ name: string; description: string }>;
  generatedAt?: string;
  lastFullRefreshAt?: string;
  generating?: boolean;
}

export type RemoteControlShellState = RemoteControlSessionShellState;

export * from './sync-safe-pipeline-summary';
export * from './selected-mcp-servers';
export * from './catalog-entry-availability';
export * from './transcript-reads';
export * from './tool-part-occurrence';

export const REMOTE_CONTROL_CAPABILITY_SCRIPT_ACTIONS = 'script_actions_v1';

export const REMOTE_CONTROL_CAPABILITY_SUGGESTIONS = 'suggestions_v1';

export const REMOTE_CONTROL_CAPABILITY_ONBOARDING_TIPS = 'onboarding_tips_v1';

export const REMOTE_CONTROL_CAPABILITY_CLAUDE_MOD_ADMISSION =
  'claude_mod_admission_v1';

export const REMOTE_CONTROL_CAPABILITY_CLAUDE_MOD_SURFACE =
  'claude_mod_surface_v1';

export type RemoteControlClaudeModSurfaceEventPayload =
  ClaudeModSurfaceRelayEvent;

export type RemoteControlOnboardingTipsGetPayload = Record<string, never>;
export interface RemoteControlInstalledItemResults {
  list_status: InstalledItemSnapshot;
  set_status: InstalledItemMutationResult;
  uninstall: InstalledItemMutationResult;
}

export type {
  AgentSentInfo,
  ExternalAgentSender,
  ManagedDelegateSender,
  ToolMessageSender,
} from './external-agent-sender';
