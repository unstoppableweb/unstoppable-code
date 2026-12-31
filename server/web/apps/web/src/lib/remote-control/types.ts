export { REMOTE_CONTROL_CAPABILITY_WORKTREE_BASE_BRANCH } from '@canopy/protocol/remote-control/shell';
export type {
  RemoteControlBranchEntry,
  RemoteControlWorktreeBranchesListPayload,
  RemoteControlWorktreeBranchesListResult,
  RemoteControlWorktreeCreatePayload,
} from '@canopy/protocol/remote-control/shell';
import type { OnboardingTipsUpdate } from '@canopy/protocol/onboarding-tips';
import {
  REMOTE_CONTROL_WORKTREE_CREATE_REFUSAL_REASONS,
  type RemoteControlWorktreeCreateRefusalReason,
} from '@canopy/protocol/remote-control/shell';
import type { BotId } from '@canopy/protocol/chat-targets';
import type { SuggestionsUpdate } from '@canopy/protocol/suggestions';
import type { SelectionRefOwner } from '@canopy/protocol/plugins';
import type { AgentExecutionHarness } from '@canopy/protocol/models';
import type {
  ScriptActionsListRequest,
  ScriptActionsContext,
  ScriptActionsReviewRequest,
  ScriptActionsShortcutRequest,
  ScriptActionsPinRequest,
  ScriptActionsReceiptRequest,
} from '@canopy/protocol/script-actions';
import type {
  RemoteControlChangedFilesGroup,
  RemoteControlChangedFilesGroupPage,
  RemoteControlChangedFilesNotice,
} from '@canopy/protocol/remote-control/shell';
export type {
  RemoteControlChangedFilesGroup,
  RemoteControlChangedFilesGroupPage,
  RemoteControlChangedFilesPageResult,
} from '@canopy/protocol/remote-control/shell';
import type {
  RemoteControlAppAdvisorChatEventPayload as ProtocolRemoteControlAppAdvisorChatEventPayload,
  RemoteControlBackgroundProcessEntity,
  RemoteControlAppAdvisorProjectAgentAccess as ProtocolRemoteControlAppAdvisorProjectAgentAccess,
  RemoteControlAppAdvisorProjectAgentAccessOwner as ProtocolRemoteControlAppAdvisorProjectAgentAccessOwner,
  RemoteControlAppAdvisorProjectAgentAccessOwnerOption as ProtocolRemoteControlAppAdvisorProjectAgentAccessOwnerOption,
  RemoteControlAppAdvisorSettingsSavePayload as ProtocolRemoteControlAppAdvisorSettingsSavePayload,
  RemoteControlAppAdvisorSetModelPayload as ProtocolRemoteControlAppAdvisorSetModelPayload,
  RemoteControlChatEventPayload as ProtocolRemoteControlChatEventPayload,
  RemoteControlChatMessageAttachment,
  RemoteControlPrActionPayload as ProtocolRemoteControlPrActionPayload,
  RemoteControlFileLinkResolvePayload as ProtocolRemoteControlFileLinkResolvePayload,
  RemoteControlFileLinkResolution as ProtocolRemoteControlFileLinkResolution,
  RemoteControlFileRoot as ProtocolRemoteControlFileRoot,
  RemoteControlChatUsageLimit,
  RemoteControlPipelineInputDefinition,
  RemoteControlPipelineMetadata,
  RemoteControlPipelineChatFollowUpPreparePayload,
  RemoteControlPipelineContentReadPayload,
  RemoteControlPipelineRunVariant,
  RemoteControlRowBackend,
  RemoteControlCommandPayloadMap as ProtocolRemoteControlCommandPayloadMap,
  RemoteControlConnectionStatus,
  RemoteControlWorktreeSetupFailure,
} from '@canopy/protocol/remote-control/shell';
import type { SidebarItemGroupCreationOptions } from '@canopy/protocol/sidebar';
import type { ThinkingLevel } from '@canopy/protocol/thinking';
import type { AgentSentInfo } from '@canopy/protocol/remote-control/shell/external-agent-sender';

export type {
  ProtocolRemoteControlAppAdvisorChatEventPayload as RemoteControlAppAdvisorChatEventPayload,
  ProtocolRemoteControlAppAdvisorProjectAgentAccess as RemoteControlAppAdvisorProjectAgentAccess,
  ProtocolRemoteControlAppAdvisorProjectAgentAccessOwner as RemoteControlAppAdvisorProjectAgentAccessOwner,
  ProtocolRemoteControlAppAdvisorProjectAgentAccessOwnerOption as RemoteControlAppAdvisorProjectAgentAccessOwnerOption,
  ProtocolRemoteControlChatEventPayload as RemoteControlChatEventPayload,
  RemoteControlPipelineInputDefinition,
  RemoteControlPipelineChatFollowUpPreparePayload,
  RemoteControlPipelineContentReadPayload,
  RemoteControlPipelineMetadata,
  RemoteControlPipelineRunVariant,
  RemoteControlWorktreeSetupFailure,
};

export type RemoteControlAppAdvisorSetModelPayload =
  ProtocolRemoteControlAppAdvisorSetModelPayload;

export type { RemoteControlCommandType } from '@canopy/protocol/remote-control/shell';
export {
  REMOTE_CONTROL_COMMAND_TYPES,
  REMOTE_CONTROL_COMMAND_TYPES_SET,
} from '@canopy/protocol/remote-control/shell';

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
  | 'app_advisor_item_groups'
  | 'app_advisor_chat'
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
  'app_advisor_item_groups',
  'app_advisor_chat',
  'provider_usage',
] as const satisfies readonly RemoteControlEntityType[];

export const REMOTE_CONTROL_ENTITY_TYPES_SET: ReadonlySet<string> = new Set(
  REMOTE_CONTROL_ENTITY_TYPES,
);

export interface RemoteControlEntityEnvelope<TPayload = unknown> {
  entityType: RemoteControlEntityType;
  localId: string;
  parentLocalId?: string;
  payload: TPayload;
}

export interface RemoteControlTarget {
  workspaceLocalId?: string;
  worktreeLocalId?: string;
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
  | { kind: 'standalone-chat'; standaloneChatLocalId: string };

export interface RemoteControlEventEnvelope<TPayload = unknown> {
  type: RemoteControlEventType;
  commandId?: string;
  eventId: string;
  cursor?: number;
  clientEventId?: string;
  occurredAt: string;
  payload: TPayload;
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

export interface RemoteControlStateRequestPayload {
  selectedChatOnly?: boolean;
  scope: RemoteControlStateScope;
  target?: RemoteControlTarget;
  changedFilesPage?: {
    group: RemoteControlChangedFilesGroup;
    cursor: string;
    limit?: number;
  };
  refresh?: boolean;
}

export interface RemoteControlStateSnapshotPayload {
  chatSummariesComplete?: true;
  selectedChatOnly?: boolean;
  scope: RemoteControlStateScope;
  target?: RemoteControlTarget;
  entities: RemoteControlEntityEnvelope[];
  chatMessages?: RemoteControlChatMessage[];
  chatMessagesTruncated?: boolean;
  generatedAt: string;
}

export interface RemoteControlEntityRemoval {
  entityType: RemoteControlEntityType;
  localId: string;
  parentLocalId?: string;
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
  absolutePath: string;
  repoName?: string;
  kind?: string;
  textStart?: number;
}

export interface RemoteControlChatTabPluginSelections {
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
  mcpHttpAuthPreferences?: unknown[];
}

export type RemoteControlChatThinkingLevel = ThinkingLevel;

export type RemoteControlChatModel = string;

export type RemoteControlChatAgentProviderType = 'claude' | 'codex' | 'ollama';

export interface RemoteControlAgentModelConfig {
  thinkingLevel?: RemoteControlChatThinkingLevel;
  fastMode?: boolean;
}

export interface RemoteControlChatSendPayload {
  projectId: string;
  worktreeId: string;
  chatId?: string;
  userMessageId?: string;
  text: string;
  fileReferences?: RemoteControlChatFileReference[];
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
}

export interface RemoteControlChatCancelPayload {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

export interface RemoteControlChatQueueEntryPayload extends RemoteControlChatCancelPayload {
  entryId: string;
}

export interface RemoteControlChatInputDeliveryPayload extends RemoteControlChatCancelPayload {
  rowId: string;
  rowRevision: number;
  action: import('@canopy/protocol/remote-control/shell').ChatInputDeliveryAction;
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
        model: string;
        executionHarness?: AgentExecutionHarness;
      }
    | { selectionMode: 'auto'; model?: never }
  );

export interface RemoteControlChatSetThinkingLevelPayload extends RemoteControlChatSetterTarget {
  thinkingLevel: RemoteControlChatThinkingLevel;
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

export interface RemoteControlChatSetPluginSelectionsPayload extends RemoteControlChatSetterTarget {
  selections: RemoteControlChatTabPluginSelections;
}

export interface RemoteControlChatListPluginCatalogPayload {
  projectId: string;
  worktreeId?: string;
  chatId?: string;
  providerType?: RemoteControlChatAgentProviderType;
}

export interface RemoteControlStandaloneChatSendPayload extends SidebarItemGroupCreationOptions {
  projectLocalId?: string;
  projectId?: string;
  chatId: string;
  message: string;
  model?: string;
  modelConfig?: RemoteControlAgentModelConfig;
  inputMode?: 'typed' | 'voice';
  thinkingLevel?: RemoteControlChatThinkingLevel;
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
}

export interface RemoteControlPlanCreatePayload extends RemoteControlPlanListPayload {
  source: string;
  content: string;
  title?: string;
  reviewStatus?: string;
  linkedExecutionId?: string;
}

export interface RemoteControlPlanUpdatePayload extends RemoteControlPlanGetPayload {
  content?: string;
  title?: string;
  source?: string;
  reviewStatus?: string;
  linkedExecutionId?: string;
  approvedAt?: string | null;
  dismissedAt?: string | null;
  hidden?: boolean;
}

export type RemoteControlPlanDeletePayload = RemoteControlPlanGetPayload;

export type RemoteControlPlanOpenPayload = RemoteControlPlanGetPayload;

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
  cwd?: string;
  inputs?: Record<string, string>;
  modelConfig?: RemoteControlAgentModelConfig;
  codexFastModeEnabled?: boolean;
  projectId?: string;
  worktreeId?: string;
  planId?: string;
  sharedPipeline?: { serverId: string; remoteId: string };
  eventName?: 'task_ready';
  eventData?: {
    task_ready: {
      task_text?: string;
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

export type RemoteControlPrActionPayload = ProtocolRemoteControlPrActionPayload;

export type RemoteControlPrAction =
  ProtocolRemoteControlPrActionPayload['action'];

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

export type RemoteControlFileLinkResolvePayload =
  ProtocolRemoteControlFileLinkResolvePayload;
export type RemoteControlFileLinkResolution =
  ProtocolRemoteControlFileLinkResolution;

export interface RemoteControlFileRootsPayload {
  projectId: string;
  worktreeId: string;
}

export interface RemoteControlFileDirectoryPayload {
  projectId: string;
  worktreeId: string;
  repoId: string;
  relativeDir: string;
}

export interface RemoteControlFileReadPayload {
  projectId: string;
  worktreeId: string;
  repoId?: string;
  fileRootLocalId?: string;
  relativePath: string;
}

export type RemoteControlFilePreviewPayload = RemoteControlFileReadPayload;

export interface RemoteControlFileSavePayload extends RemoteControlFileReadPayload {
  content: string;
  expectedVersion?: string;
  expectedModifiedAtMs?: number;
}

export interface RemoteControlAskUserQuestionAnswer {
  questionId?: string;
  question: string;
  selectedOptions: string[];
  freeformText?: string;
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
  botId?: BotId;
  chatId: string;
}

export type RemoteControlAppAdvisorCancelPayload =
  RemoteControlAppAdvisorChatTarget;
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

export type RemoteControlOnboardingTipsGetPayload = Record<string, never>;

export type RemoteControlAppAdvisorSettingsSavePayload =
  ProtocolRemoteControlAppAdvisorSettingsSavePayload;

export const REMOTE_CONTROL_CAPABILITY_APP_ADVISOR = 'app_advisor' as const;

export interface RemoteControlCommandPayloadMap {
  'portal.worktree.branches.list': ProtocolRemoteControlCommandPayloadMap['portal.worktree.branches.list'];
  'portal.worktree.create': ProtocolRemoteControlCommandPayloadMap['portal.worktree.create'];
  'portal.collections.save': ProtocolRemoteControlCommandPayloadMap['portal.collections.save'];
  'portal.collections.apply_update': ProtocolRemoteControlCommandPayloadMap['portal.collections.apply_update'];
  'portal.watcher.delete': import('@canopy/protocol/remote-control/shell').RemoteControlWatcherDeletePayload;
  'portal.personal_organization.projects.list': ProtocolRemoteControlCommandPayloadMap['portal.personal_organization.projects.list'];
  'portal.personal_organization.projects.convert': ProtocolRemoteControlCommandPayloadMap['portal.personal_organization.projects.convert'];
  'portal.personal_organization.projects.status': ProtocolRemoteControlCommandPayloadMap['portal.personal_organization.projects.status'];
  'portal.org_projects.shared_multi_repo': ProtocolRemoteControlCommandPayloadMap['portal.org_projects.shared_multi_repo'];
  'portal.org_projects.find_repository_owner': ProtocolRemoteControlCommandPayloadMap['portal.org_projects.find_repository_owner'];
  'portal.sidebar.item_groups.list': ProtocolRemoteControlCommandPayloadMap['portal.sidebar.item_groups.list'];
  'portal.sidebar.item_groups.create': ProtocolRemoteControlCommandPayloadMap['portal.sidebar.item_groups.create'];
  'portal.sidebar.item_groups.update': ProtocolRemoteControlCommandPayloadMap['portal.sidebar.item_groups.update'];
  'portal.sidebar.item_groups.ungroup': ProtocolRemoteControlCommandPayloadMap['portal.sidebar.item_groups.ungroup'];
  'portal.sidebar.item_groups.move_item': ProtocolRemoteControlCommandPayloadMap['portal.sidebar.item_groups.move_item'];
  'portal.sidebar.item_groups.move_group': ProtocolRemoteControlCommandPayloadMap['portal.sidebar.item_groups.move_group'];
  'portal.chat.mark_read': import('@canopy/protocol/remote-control/shell').RemoteControlChatMarkReadPayload;
  'portal.chat.set_unread': import('@canopy/protocol/remote-control/shell').RemoteControlChatSetUnreadPayload;
  'portal.state.request': RemoteControlStateRequestPayload;
  'portal.chat.send': RemoteControlChatSendPayload;
  'portal.chat.cancel': RemoteControlChatCancelPayload;
  'portal.chat.queue.cancel': RemoteControlChatQueueEntryPayload;
  'portal.chat.queue.edit': RemoteControlChatQueueEditPayload;
  'portal.chat.queue.force': RemoteControlChatQueueEntryPayload;
  'portal.chat.queue.steer': RemoteControlChatQueueEntryPayload;
  'portal.chat.input_delivery': RemoteControlChatInputDeliveryPayload;
  'portal.chat.queue.set_edit_lock': RemoteControlChatQueueSetEditLockPayload;
  'portal.chat.create_tab': RemoteControlChatCreateTabPayload;
  'portal.chat.close_tab': RemoteControlChatCloseTabPayload;
  'portal.standalone_chat.send': RemoteControlStandaloneChatSendPayload;
  'portal.standalone_chat.cancel': RemoteControlStandaloneChatCancelPayload;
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
  'portal.claude_mods.get': ProtocolRemoteControlCommandPayloadMap['portal.claude_mods.get'];
  'portal.claude_mods.update': ProtocolRemoteControlCommandPayloadMap['portal.claude_mods.update'];
  'portal.claude_mods.surface_command': ProtocolRemoteControlCommandPayloadMap['portal.claude_mods.surface_command'];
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
  'portal.provider_usage.limits.get': ProtocolRemoteControlCommandPayloadMap['portal.provider_usage.limits.get'];
  'portal.plan.create': RemoteControlPlanCreatePayload;
  'portal.plan.update': RemoteControlPlanUpdatePayload;
  'portal.plan.delete': RemoteControlPlanDeletePayload;
  'portal.plan.open': RemoteControlPlanOpenPayload;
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
  'portal.pipeline.chat_follow_up.prepare': RemoteControlPipelineChatFollowUpPreparePayload;
  'portal.pipeline.content.read': RemoteControlPipelineContentReadPayload;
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
  'portal.file.save': RemoteControlFileSavePayload;
}

export interface RemoteControlChatMessagePayload {
  scope: 'worktree' | 'standalone' | 'app_advisor';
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

export interface RemoteControlChatMessageView {
  continuesTurn?: boolean;
  scope: 'worktree' | 'standalone' | 'app_advisor';
  localChatId: string;
  localMessageId: string;
  presentationOrder?: number;
  workspaceLocalId?: string;
  worktreeLocalId?: string;
  role: string;
  status: string;
  content: string;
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
  generatedAt: string;
}

export interface RemoteControlCommandFailedPayload {
  response?: { code: string; message: string };
  commandId: string;
  sequenceNumber: number;
  error: { code: string; message: string };
  retryable?: boolean;
  generatedAt: string;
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
  page?: {
    revision: string;
    uncommitted: RemoteControlChangedFilesGroupPage;
    committed: RemoteControlChangedFilesGroupPage;
  };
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
  path: string;
  entries: Array<{
    name: string;
    path: string;
    type: 'file' | 'directory';
    size?: number;
    modifiedAt?: string;
  }>;
}

export interface RemoteControlFilePreview {
  workspaceLocalId: string;
  worktreeLocalId: string;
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
  status: 'modified' | 'added' | 'deleted' | 'renamed' | 'untracked' | string;
  renamedFrom?: string;
  staged?: boolean;
  repoId?: string;
  repoName?: string;
}

export interface RemoteControlDiffPayload {
  workspaceLocalId: string;
  worktreeLocalId: string;
  filePath?: string;
  files: RemoteControlChangedFile[];
  patch?: string;
}

export interface RemoteControlPullRequestState {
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
  status: RemoteControlRunStatus | string;
  startedAt?: string;
  finishedAt?: string;
  outputTail?: string;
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
  status: RemoteControlRunStatus | string;
  startedAt?: string;
  finishedAt?: string;
  outputTail?: string;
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
}

export interface RemoteControlPipelineSummary extends RemoteControlPipelineMetadata {
  workspaceLocalId: string;
  worktreeLocalId: string;
  pipelineId: string;
  name: string;
  stepCount?: number;
}

export interface RemoteControlPipelineRunStep {
  stepId: string;
  name: string;
  status: RemoteControlRunStatus | string;
  attempt?: number;
  iteration?: number;
  outputTail?: string;
}

export interface RemoteControlPipelineRunJob {
  jobId: string;
  name: string;
  status: RemoteControlRunStatus | string;
  steps: RemoteControlPipelineRunStep[];
  variants?: RemoteControlPipelineRunVariant[];
  expansion?: 'pending' | 'expanded' | 'failure';
  expansionError?: string;
}

export interface RemoteControlPipelineRun {
  localId: string;
  runId?: string;
  pipelineId: string;
  pipelineName?: string;
  workspaceLocalId: string;
  worktreeLocalId: string;
  status: RemoteControlRunStatus | string;
  startedAt?: string;
  finishedAt?: string;
  parentExecutionId?: string;
  hidden?: boolean;
  outputTail?: string;
  jobs?: RemoteControlPipelineRunJob[];
}

export interface RemoteControlStandaloneChatSummary {
  chatId: string;
  title: string;
  modelLabel?: string;
  modelSelectionMode?: 'auto';
  description?: string;
  lastMessageAt?: string;
}

export interface RemoteControlFileRoot {
  workspaceLocalId: string;
  worktreeLocalId: string;
  fileRootLocalId: string;
  label: string;
  rootKind?: ProtocolRemoteControlFileRoot['rootKind'];
  absolutePath: string;
}

export interface RemoteControlChatPart {
  kind: 'tool_use' | 'tool_result' | 'thinking' | 'attachment' | 'image';
  data?: unknown;
}

export interface RemoteControlChatMessage {
  messageId: string;
  chatId: string;
  role: 'user' | 'assistant' | 'system';
  status: 'streaming' | 'complete' | 'failed' | 'cancelled';
  text: string;
  agentSent?: AgentSentInfo;
  errorCode?: string;
  errorMessage?: string;
  parts?: RemoteControlChatPart[];
  createdAtMs: number;
  updatedAtMs?: number;
}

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
}
export interface RemoteControlScriptRunProjection {
  localId?: string;
  name: string;
  scriptKey: string;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | string;
  workspaceLocalId?: string;
  worktreeLocalId?: string;
  scriptName?: string;
  target?: string;
  repoId?: string;
  repoName?: string;
  startedAt?: string;
  finishedAt?: string;
  outputTail?: string;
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
  runDisabled?: boolean;
  runDisabledReason?: string;
}
export interface RemoteControlHookRunProjection {
  localId?: string;
  name: string;
  hookKey: string;
  triggerName: string;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | string;
  workspaceLocalId?: string;
  worktreeLocalId?: string;
  target?: string;
  repoId?: string;
  repoName?: string;
  startedAt?: string;
  finishedAt?: string;
  outputTail?: string;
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
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | string;
  workspaceLocalId?: string;
  worktreeLocalId?: string;
  startedAt?: string;
  finishedAt?: string;
  parentExecutionId?: string;
  hidden?: boolean;
  outputTail?: string;
}
export interface RemoteControlChangedFiles {
  revision?: string;
  localId?: string;
  workspaceLocalId?: string;
  worktreeLocalId: string;
  uncommitted: Array<{
    filePath: string;
    status: string;
    repoId?: string;
    repoName?: string;
  }>;
  committed: Array<{
    filePath: string;
    status: string;
    repoId?: string;
    repoName?: string;
  }>;
  notices?: RemoteControlChangedFilesNotice[];
  page?: {
    revision: string;
    uncommitted: RemoteControlChangedFilesGroupPage;
    committed: RemoteControlChangedFilesGroupPage;
  };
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
export interface RemoteControlPrStatus {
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
  checkDetails?: import('@canopy/protocol/remote-control/shell').RemoteControlPullRequestCheckDetail[];
  reviewStatus?: 'approved' | 'changes-requested' | 'pending' | 'none';
  hasConflicts?: boolean;
  commentCount?: number;
  updatedAt?: string;
  labels?: import('@canopy/protocol/remote-control/shell').RemoteControlPullRequestLabel[];
  mergeReady?: boolean;
  repos?: import('@canopy/protocol/remote-control/shell').RemoteControlPullRequestRepo[];
  creationProgress?: import('@canopy/protocol/remote-control/shell').RemoteControlPrCreationProgress;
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

export interface RemoteControlChatSummaryEntity {
  hasUnread?: boolean;
  localId: string;
  chatId: string;
  scope: 'worktree' | 'standalone' | 'app_advisor';
  queuedMessages?: import('@canopy/protocol/remote-control/shell').RemoteControlQueuedMessage[];
  inputDelivery?: import('@canopy/protocol/remote-control/shell').ChatInputDeliveryView[];
  steeringCapabilities?: import('@canopy/protocol/remote-control/shell').ChatSteeringCapabilities;
  workspaceLocalId?: string;
  worktreeLocalId?: string;
  title: string;
  description?: string;
  turnActive?: boolean;
  turnElapsedMs?: number;
  settingApplication?: import('@canopy/protocol/remote-control/shell').RemoteControlChatSettingApplication;
  turnSettings?: import('@canopy/protocol/remote-control/shell').RemoteControlChatTurnSettings;
  usageLimit?: RemoteControlChatUsageLimit;
  order?: number;
  createdAt?: string;
  lastMessageAt?: string;
  messageCount?: number;
  modelLabel?: string;
  modelSelectionMode?: 'auto';
  modelRoutingSupported?: true;
  providerType?: string;
  selectedRepoId?: string;
  active?: boolean;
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

export interface RemoteControlSessionShellState {
  autoDeleteAttention?: import('@canopy/protocol/remote-control/shell/auto-delete-attention').AutoDeleteAttention[];
  workspaces: Array<{
    localId: string;
    name: string;
    rootPath?: string;
    type: 'single-repo' | 'multi-repo' | 'cowork';
    backend?: RemoteControlRowBackend;
    archiveRetentionDays?: number;
    archivedContainerCount?: number;
    color?: string;
    temporary?: boolean;
    hidden?: boolean;
    alwaysShow?: boolean;
    order?: number;
  }>;
  worktrees: Array<{
    localId: string;
    workspaceLocalId: string;
    branch: string;
    label?: string;
    backend?: RemoteControlRowBackend;
    hidden?: boolean;
    order?: number;
    status?: string;
    busy?: boolean;
    createdAt?: string;
    scriptStatus?: 'running';
    hookStatus?: 'running';
  }>;
  chatProjects: Array<{ localId: string; name: string; createdAt?: string }>;
  standaloneChats: Array<{
    localId: string;
    projectLocalId: string;
    title: string;
    description?: string;
    modelLabel?: string;
    lastMessageAt?: string;
    hasActiveChat?: boolean;
    hasUnread?: boolean;
  }>;
  scriptDescriptors: RemoteControlScriptDescriptor[];
  scriptRuns: RemoteControlScriptRunProjection[];
  hookDescriptors: RemoteControlHookDescriptor[];
  hookRuns: RemoteControlHookRunProjection[];
  mcpServers: import('@canopy/protocol/remote-control/shell').RemoteControlMcpServerEntity[];
  plans: RemoteControlPlan[];
  pipelines: RemoteControlPipeline[];
  pipelineRuns: RemoteControlPipelineRunProjection[];
  chatMessages: RemoteControlChatMessageView[];
  chatSummaries: RemoteControlChatSummaryEntity[];
  todoLists?: RemoteControlChatTodoProjection[];
  backgroundProcesses?: RemoteControlBackgroundProcessEntity[];
  watchers?: import('@canopy/protocol/remote-control/shell').RemoteControlWatcherEntity[];
  terminalSessions: RemoteControlTerminalSessionEntity[];
  terminalBuffers: Record<string, string>;
  changedFiles: Record<string, RemoteControlChangedFiles>;
  diffSnapshots: Record<string, RemoteControlDiffSnapshot>;
  prStatuses: Record<string, RemoteControlPrStatus>;
  fileRoots: RemoteControlFileRootProjection[];
  fileTree: Record<string, RemoteControlFileTreeNode[]>;
  filePreviews: Record<string, RemoteControlFilePreviewProjection>;
  refreshing: boolean;
  connectionStatus: RemoteControlConnectionStatus;
}

export type RemoteControlShellState = RemoteControlSessionShellState;
