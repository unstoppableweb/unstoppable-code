import {
  AUTOMATION_TURN_SCHEDULE_ERROR,
  refusesAutomationTurnScheduleMutation,
} from '../automations/schedule-mutation-policy';
import { createChatHistoryActionFamily } from '@canopy/agent-actions/families/chat-history';
import { desktopChatHistoryPort } from '../agent-actions/desktop-chat-history-port';
import { windowAgentInterfacePort } from '../agent-host-adapters/window-agent-interface-port';
import {
  isTranscriptReadActionType,
  dispatchAdvisorTranscriptRead,
} from './transcript-read-actions';
import type { AppAdvisorDispatchAction } from './definitions';
import { z, ZodError } from 'zod';
import {
  projectMessageControlActionSchema,
  chatSendActionSchema,
  type ChatSendAction,
} from '@canopy/desktop-shared/lib/chat-send-actions';
import {
  dispatchAgentChatSend,
  isAgentChatSendError,
} from '../agent-messaging/send-orchestration';
import { resolveWorkEntryForChat } from '../lib/cowork-work-entries';
import { resolveAuthorizedChatTarget } from '../project-discovery/chat-target';
import { DiscoveryError } from '../project-discovery/errors';
import type { ProjectDiscoveryCaller } from '../project-discovery';
import {
  canonicalProjectTaskId,
  canonicalWorktreeFields,
  type WorktreeFieldPair,
} from '../project-discovery/task-reference';
import { pageActiveWatchers } from '@canopy/desktop-shared/lib/app-advisor-watchers';
import {
  isCanonicalChatWatcherTrigger,
  type CanonicalChatWatcherProjection,
  type CanonicalChatWatcherSetupInput,
  type CanonicalChatWatcherSetupResult,
} from '@canopy/desktop-shared/lib/chat-watcher-contracts';
import {
  agentArtifactsForActionResult,
  withAgentArtifacts,
} from '@canopy/desktop-shared/lib/agent-artifacts';
import { BOT_SHARE_NEEDS_THIS_COMPUTER } from '@canopy/desktop-shared/lib/sharing-action-schema';
import { isDelegationReadAction } from './delegation-read-actions';
import { isAdvisorDelegationControlAction } from './advisor-delegation-control';
import { isAdvisorPipelineAction } from './advisor-pipeline-actions';
import { isAdvisorCatalogAction } from './advisor-catalog-actions';
import { isAdvisorSharingAction } from './advisor-sharing-actions';
import { isAdvisorAutomationSharingAction } from './advisor-automation-sharing-actions';
import { isAdvisorCollectionSharingAction } from './advisor-collection-sharing-actions';
import { isAdvisorFileTreeAction } from './advisor-file-tree-actions';
import { isAdvisorMemoryAction } from './advisor-memory-actions';
import { isAdvisorRecordsAction } from './advisor-records-actions';
import { isAdvisorSettingsAction } from './advisor-settings-actions';
import { isAdvisorCredentialAction } from './advisor-credential-actions';
import type { AppAdvisorCodeGraphAction } from '@canopy/desktop-shared/types/app-advisor-code-graph';
import type { CanopyInjectedToolKey } from '@canopy/execution-engine/lib/canopy-injected-tools';
import type { AppAdvisorBrowserAction } from '@canopy/desktop-shared/types';
import { randomUUID } from 'node:crypto';
import { getDataDir } from '../lib/paths';
import type { BrowserWindow } from 'electron';
import {
  APP_ADVISOR_PROJECT_ID,
  APP_ADVISOR_WORKTREE_ID,
  type AgentProviderType,
  type ApprovalMode,
  type ApprovalRule,
  type AppAdvisorAction,
  type AppAdvisorActionResponse,
  type AppAdvisorInlineWatcherSetup,
  type AppAdvisorJson,
  type AppAdvisorRendererToolRequest,
  type AppAdvisorWorkflowAssistantRoute,
  type AppAdvisorUiStateEnvelope,
  type AppAdvisorWatcherTarget,
  type AppAdvisorWatcherDestination,
  type AppAdvisorWindowOpenRequest,
  type AppAdvisorWindowState,
  type ChatTabPluginSelections,
  type McpQuestion,
  type McpQuestionAnswer,
  type OrgRepositoryOwnerLookup,
  type OrgRepositoryOwnerRequest,
  type SearchAppAdvisorWatchersInput,
  type SearchAppAdvisorWatchersResult,
  type SetupAppAdvisorWatchersInput,
  type SetupAppAdvisorWatchersResult,
  type WatchGitHubItemsInput,
  type WatchGitHubItemsResult,
  type ShowFileRequest,
  type ShowFilesRendererResult,
  type ShowFilesWorkspaceTarget,
} from '@canopy/desktop-shared/types';
import {
  botIdForProjectId,
  isBotProjectId,
} from '@canopy/protocol/chat-targets';

import { BRAND } from '@canopy/brand/current';
import {
  type CanopyInjectedToolRuntime,
  type GetScriptOutputInput,
  type ReadPipelineYamlInput,
} from '../canopy-tools/core';
import {
  loadWorktreePipelineYaml,
  loadWorktreeScriptOutput,
  getFileCommentsInSession,
  respondToFileCommentInSession,
} from '../canopy-tools/session-runtime';

function isAppAdvisorBrowserAction(
  action: AppAdvisorAction,
): action is AppAdvisorBrowserAction {
  return action.type.startsWith('browser.');
}
import type { ScriptOutputSnapshot } from '../mcp/script-output';
import type { PipelineYamlReadResult } from '../canopy-tools/pipeline-yaml-reader';
import {
  getCachedAppAdvisorUiStateForChat,
  requestAppAdvisorRendererTool,
  routeRendererToolRequest,
  takeAppAdvisorAnswerProvenance,
  takeAppAdvisorRemoteAnswer,
  requestCurrentAppAdvisorUiStateThroughLease,
  type AppAdvisorUiStateWithRouting,
} from '../ipc/app-advisor';
import { AskUserDismissedError } from '../lib/ask-user-outcomes';
import { isRecord } from '../lib/type-guards';
import {
  dispatchAdvisorWorktreeAction,
  isAdvisorWorktreeAction,
} from './advisor-worktree-actions';
import { applyAgentWorktreeTitle } from './agent-worktree-title';
import {
  dispatchAdvisorWorkspaceAction,
  isAdvisorWorkspaceAction,
} from './advisor-workspace-actions';
import {
  dispatchAdvisorChatRead,
  isAdvisorChatReadAction,
} from './advisor-chat-reads';
import {
  dispatchAdvisorChatSetting,
  isAdvisorChatSettingAction,
} from './advisor-chat-settings';
import { withAppAdvisorListUiEnvelope } from './list-ui-envelope';
import { getChatStateService } from '../services/chat-state-service';
import { getPipelineFailureDebugContext } from '../services/pipelines-service';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { getExecutionObservabilityIngest } from '../observability/ingest';
import { getAppAdvisorWatcherService } from './watchers';
import { resolveGitHubRepositoryCandidates } from '../lib/github-repository-context';
import type { InterfaceToolName } from '@canopy/protocol/canopy-core';
import {
  mainWindowOnlyToolSurfaces,
  requestShowFilesThroughInterfaceTool,
} from '../canopy-tools/show-files-runtime';
import {
  boundAppAdvisorInterfaceTools,
  presentAppAdvisorAction,
} from './presentation-tools';
import {
  backgroundTurnNeedsPersonResponse,
  botTurnMayMovePerson,
  isPresentationDeferred,
  presentationHeldBackNote,
  questionPresentationFields,
  rendererWritePresentationFields,
} from './presentation-held-back';
import { getAppAdvisorHomeDir, getBotHomeDirForProjectId } from '../lib/paths';
import { appAdvisorActionDisposition } from '@canopy/desktop-shared/lib/app-advisor-action-dispositions';
import { APP_ADVISOR_ACTION_TEXTS } from './action-router';
import { resolveWorktreeCwd } from '../lib/resolve-worktree';
import { createApprovalSession } from '../approvals/approval-service';
import {
  installedItemUninstallApproval,
  installedItemUninstallCheck,
} from '../installed-items/installed-item-approval';
import {
  advisorChatActionError,
  dispatchAdvisorChatAction,
  isAdvisorChatAction,
} from './advisor-chat-actions';

/**
 * App Advisor's calls run its own chats' turns: the Bot mode declaration
 * (CAN-10162 C4) of every session, fork and watcher row its runtime starts.
 */
const ADVISOR_CHAT_TURN = { chatTurn: true } as const;

// Only explicit code-worktree fields belong here. Process handles, bot Work
// Entries and omitted selection fallbacks retain their existing semantics.
const ACTION_WORKTREE_FIELDS: Partial<
  Record<AppAdvisorDispatchAction['type'], readonly WorktreeFieldPair[]>
> = {
  'code-graph.get_context': [['worktreeId', 'projectId']],
  'code-graph.build': [['worktreeId', 'projectId']],
  'code-graph.query': [['worktreeId', 'projectId']],
  'code-graph.search': [['worktreeId', 'projectId']],
  'code-graph.explain': [['worktreeId', 'projectId']],
  'code-graph.impact': [['worktreeId', 'projectId']],
  'code-graph.detect_changes': [['worktreeId', 'projectId']],
  'code-graph.compare_changes': [['worktreeId', 'projectId']],
  'code-graph.review': [['worktreeId', 'projectId']],
  'navigation.open_chat_turn': [['worktreeId', 'projectId']],
  'file-tree.set_search': [['worktreeId', 'projectId']],
  'file-tree.create_file': [['worktreeId', 'projectId']],
  'file-tree.create_directory': [['worktreeId', 'projectId']],
  'file-tree.copy': [['worktreeId', 'projectId']],
  'file-tree.move': [['worktreeId', 'projectId']],
  'file-tree.delete': [['worktreeId', 'projectId']],
  'workspace.list_join_options': [['sourceWorktreeId', 'sourceWorkspaceId']],
  'workspace.list_existing_worktree_join_options': [
    ['sourceWorktreeId', 'sourceWorkspaceId'],
  ],
  'worktree.select': [['worktreeId', 'projectId']],
  'worktree.create': [['baseWorktreeId', 'workspaceId']],
  'worktree.resolve_branch_from_confirmation': [['worktreeId', 'projectId']],
  'worktree.set_notification_level': [['worktreeId', 'projectId']],
  'worktree.set_base_branch': [['worktreeId', 'projectId']],
  'worktree.add_workspace': [['sourceWorktreeId', 'sourceWorkspaceId']],
  'worktree.add_existing_worktree': [
    ['sourceWorktreeId', 'sourceWorkspaceId'],
    ['joinWorktreeId', 'joinWorkspaceId'],
  ],
  'worktree.split_temporary_workspace': [['worktreeId', 'workspaceId']],
  'worktree.get_settings': [['worktreeId', 'projectId']],
  'worktree.list_scripts': [['worktreeId', 'projectId']],
  'worktree.run_script': [['worktreeId', 'projectId']],
  'worktree.update_settings': [['worktreeId', 'projectId']],
  'hook.pause': [['worktreeId', 'projectId']],
  'hook.resume': [['worktreeId', 'projectId']],
  'worktree.list_git_actions': [['worktreeId', 'projectId']],
  'worktree.run_git_action': [['worktreeId', 'projectId']],
  'worktree.cancel_git_action': [['worktreeId', 'projectId']],
  'worktree.start_merge_conflict_resolution': [['worktreeId', 'projectId']],
  'worktree.start_pr_comment_triage': [['worktreeId', 'projectId']],
  'worktree.start_ci_check_fix': [['worktreeId', 'projectId']],
  'github.resolve_base_branch_alignment': [['worktreeId', 'projectId']],
  'github.split_pr': [['worktreeId', 'projectId']],
  'code_review.open': [['worktreeId', 'projectId']],
  'runs.open_comments': [['worktreeId', 'projectId']],
  'workspace.get_settings': [['worktreeId', 'workspaceId']],
  'workspace.get_start_page': [['worktreeId', 'workspaceId']],
  'workspace.read_readiness': [['worktreeId', 'workspaceId']],
  'workspace.start_readiness_fix': [['worktreeId', 'workspaceId']],
  'workspace.apply_source_edits': [['worktreeId', 'workspaceId']],
  'worktree-chat.open_tab': [['worktreeId', 'projectId']],
  'worktree-chat.list_tabs': [['worktreeId', 'projectId']],
  'worktree-chat.list_background_processes': [['worktreeId', 'projectId']],
  'worktree-chat.stop_background_process': [['worktreeId', 'projectId']],
  'delegation.tree': [['worktreeId', 'projectId']],
  'delegation.roots': [['worktreeId', 'projectId']],
  'delegation.transcript': [['worktreeId', 'projectId']],
  'delegation.worktree_summary': [['worktreeId', 'projectId']],
  'delegation.stop': [['worktreeId', 'projectId']],
  'delegation.stop_all': [['worktreeId', 'projectId']],
  'delegation.read_changes': [['worktreeId', 'projectId']],
  'worktree-chat.retry_state_refresh': [['worktreeId', 'projectId']],
  'worktree-chat.dismiss_state_notice': [['worktreeId', 'projectId']],
  'worktree-chat.open_archives': [['worktreeId', 'projectId']],
  'worktree-chat.switch_tab': [['worktreeId', 'projectId']],
  'worktree-chat.run_chat_action': [['worktreeId', 'projectId']],
  'worktree-chat.send_message': [['worktreeId', 'projectId']],
  'worktree-chat.steer_queued_message': [['worktreeId', 'projectId']],
  'worktree-chat.schedule_message': [['worktreeId', 'projectId']],
  'worktree-chat.get_last_user_message': [['worktreeId', 'projectId']],
  'worktree-chat.get_last_agent_response': [['worktreeId', 'projectId']],
  'worktree-chat.read_history': [['worktreeId', 'projectId']],
  'worktree-chat.set_plan_mode': [['worktreeId', 'projectId']],
  'worktree-chat.set_fast_mode': [['worktreeId', 'projectId']],
  'worktree-chat.set_speed': [['worktreeId', 'projectId']],
  'worktree-chat.set_model': [['worktreeId', 'projectId']],
  'worktree-chat.set_thinking_level': [['worktreeId', 'projectId']],
  'worktree-chat.list_plugins': [['worktreeId', 'projectId']],
  'worktree-chat.update_plugin_selection': [['worktreeId', 'projectId']],
  'worktree-chat.set_plugin_selections': [['worktreeId', 'projectId']],
  'tracked-plan.list': [['worktreeId', 'projectId']],
  'tracked-plan.import': [['worktreeId', 'projectId']],
  'tracked-plan.get': [['worktreeId', 'projectId']],
  'tracked-plan.open_explore': [['worktreeId', 'projectId']],
  'tracked-plan.list_comment_threads': [['worktreeId', 'projectId']],
  'tracked-plan.get_comment_thread': [['worktreeId', 'projectId']],
  'pipeline.open_editor': [['worktreeId', 'projectId']],
  'pipeline.duplicate': [['worktreeId', 'projectId']],
  'pipeline.share': [['worktreeId', 'projectId']],
  'plan.share': [['worktreeId', 'projectId']],
  'runs.share': [['worktreeId', 'projectId']],
  'runs.unshare': [['worktreeId', 'projectId']],
  'pipeline.list': [['worktreeId', 'projectId']],
  'pipeline.get': [['worktreeId', 'projectId']],
  'pipeline.execution_list_for_worktree': [['worktreeId', 'projectId']],
  'pipeline.execution_list': [['worktreeId', 'projectId']],
  'file.open': [['worktreeId', 'projectId']],
  'terminal.open': [['worktreeId', 'projectId']],
  'ledger.open': [['worktreeId', 'projectId']],
  'ledger.search': [['worktreeId', 'projectId']],
  'ledger.add_entry': [['worktreeId', 'projectId']],
  'browser.focus': [['worktreeId', 'projectId']],
  'browser.wait_for': [['worktreeId', 'projectId']],
  'browser.hover': [['worktreeId', 'projectId']],
  'browser.scroll': [['worktreeId', 'projectId']],
  'browser.drag': [['worktreeId', 'projectId']],
  'browser.set_checked': [['worktreeId', 'projectId']],
  'browser.select_option': [['worktreeId', 'projectId']],
  'browser.upload_files': [['worktreeId', 'projectId']],
  'browser.request_files': [['worktreeId', 'projectId']],
  'browser.drop_files': [['worktreeId', 'projectId']],
  'browser.type': [['worktreeId', 'projectId']],
  'browser.profile.preview_clear': [['worktreeId', 'projectId']],
  'browser.profile.clear': [['worktreeId', 'projectId']],
  'browser.profile.job_get': [['worktreeId', 'projectId']],
  'browser.profile.job_cancel': [['worktreeId', 'projectId']],
  'browser.profile.list': [['worktreeId', 'projectId']],
  'browser.profile.get': [['worktreeId', 'projectId']],
  'browser.profile.switch': [['worktreeId', 'projectId']],
  'browser.list': [['worktreeId', 'projectId']],
  'browser.open': [['worktreeId', 'projectId']],
  'browser.navigate': [['worktreeId', 'projectId']],
  'browser.back': [['worktreeId', 'projectId']],
  'browser.forward': [['worktreeId', 'projectId']],
  'browser.reload': [['worktreeId', 'projectId']],
  'browser.stop': [['worktreeId', 'projectId']],
  'browser.get_dialog': [['worktreeId', 'projectId']],
  'browser.handle_dialog': [['worktreeId', 'projectId']],
  'browser.click': [['worktreeId', 'projectId']],
  'browser.fill': [['worktreeId', 'projectId']],
  'browser.press': [['worktreeId', 'projectId']],
  'browser.screenshot': [['worktreeId', 'projectId']],
  'browser.input_snapshot': [['worktreeId', 'projectId']],
  'browser.inspect': [['worktreeId', 'projectId']],
  'browser.get_console': [['worktreeId', 'projectId']],
  'browser.get_network': [['worktreeId', 'projectId']],
  'browser.start_recording': [['worktreeId', 'projectId']],
  'browser.stop_recording': [['worktreeId', 'projectId']],
  'browser.open_external': [['worktreeId', 'projectId']],
  'browser.list_transfers': [['worktreeId', 'projectId']],
  'browser.cancel_transfer': [['worktreeId', 'projectId']],
  'browser.save_download': [['worktreeId', 'projectId']],
  'browser.save_pdf': [['worktreeId', 'projectId']],
  'projects.list_task_chats': [['taskId', 'projectId']],
  'projects.get_last_user_message': [['taskId', 'projectId']],
  'projects.get_last_agent_response': [['taskId', 'projectId']],
  'projects.read_history': [['taskId', 'projectId']],
  'projects.send_message': [['taskId', 'projectId']],
  'projects.steer_queued_message': [['taskId', 'projectId']],
  'projects.schedule_message': [['taskId', 'projectId']],
  'projects.create_task_chat': [['taskId', 'projectId']],
};

// Sidebar items and anchors name worktrees in a code project's scope; a
// group ID never matches a worktree's name or UUID, so it stays unchanged.
const SIDEBAR_WORKTREE_FIELDS: Partial<
  Record<AppAdvisorDispatchAction['type'], readonly string[]>
> = {
  'sidebar.item_groups.set_item': ['itemId'],
  'sidebar.item_groups.create': ['itemId'],
  'sidebar.item_groups.move_item': ['itemId', 'before', 'after'],
  'sidebar.item_groups.move_group': ['before', 'after'],
};

async function canonicalSidebarWorktreeAction(
  action: AppAdvisorDispatchAction,
  caller: ProjectDiscoveryCaller,
): Promise<AppAdvisorDispatchAction> {
  const fields = SIDEBAR_WORKTREE_FIELDS[action.type];
  const scope: unknown = Reflect.get(action, 'scope');
  const projectId: unknown =
    typeof scope === 'object' && scope !== null
      ? Reflect.get(scope, 'workspaceLocalId')
      : undefined;
  if (!fields || typeof projectId !== 'string') return action;
  let result = action;
  for (const field of fields) {
    const value: unknown = Reflect.get(result, field);
    if (typeof value !== 'string') continue;
    const canonical = await canonicalProjectTaskId(projectId, value, caller);
    if (canonical !== value) result = { ...result, [field]: canonical };
  }
  return result;
}

const CODE_GRAPH_ACTION_TO_TOOL = {
  'code-graph.get_context': 'get_code_graph_context',
  'code-graph.build': 'build_or_update_code_graph',
  'code-graph.query': 'query_code_graph',
  'code-graph.search': 'search_code_graph',
  'code-graph.explain': 'explain_code_symbol',
  'code-graph.impact': 'get_impact_radius',
  'code-graph.detect_changes': 'detect_changed_symbols',
  'code-graph.compare_changes': 'compare_change_impact',
  'code-graph.review': 'get_review_context',
} satisfies Record<AppAdvisorCodeGraphAction['type'], CanopyInjectedToolKey>;

function isAppAdvisorCodeGraphAction(
  action: AppAdvisorAction,
): action is AppAdvisorCodeGraphAction {
  return Object.prototype.hasOwnProperty.call(
    CODE_GRAPH_ACTION_TO_TOOL,
    action.type,
  );
}

export interface AppAdvisorScriptOutputInput extends GetScriptOutputInput {
  projectId?: string;
  worktreeId?: string;
}

export interface AppAdvisorPipelineYamlInput extends ReadPipelineYamlInput {
  projectId?: string;
  worktreeId?: string;
}

export interface AppAdvisorToolRuntime extends CanopyInjectedToolRuntime {
  watcherDestination: AppAdvisorWatcherDestination;
  startForkedAgent?(
    followUpInstruction: string,
    signal?: AbortSignal,
  ): Promise<unknown>;
  requestUiState(signal?: AbortSignal): Promise<AppAdvisorUiStateWithRouting>;
  /**
   * CAN-4131: the GetCurrentUiState tool's own read, through the interface
   * lease. `bound` says whether the calling session or route bound the tool.
   */
  /** The window accessors this runtime was created with (CAN-4133). */
  readonly appAdvisorSurfaces: AppAdvisorToolRuntimeSurfaces;
  /**
   * CAN-4133: records the interface tools this runtime's session or route
   * bound, as each tool call reports them; SDK sessions and Claude terminal
   * routes both carry them in the call context.
   */
  rememberInterfaceTools(tools: readonly InterfaceToolName[]): void;
  /** The recorded bound tools, else the SDK session's. */
  boundInterfaceTools(): Promise<readonly InterfaceToolName[]>;
  requestUiStateForTool(options: {
    bound: boolean;
    signal?: AbortSignal;
  }): Promise<AppAdvisorUiStateWithRouting>;
  dispatchRendererAction(
    action: AppAdvisorDispatchAction,
    expectedUiRevision?: number,
    requestId?: string,
    signal?: AbortSignal,
    expectedWorkflowAssistantRoute?: AppAdvisorWorkflowAssistantRoute,
    onLateResponse?: (response: AppAdvisorActionResponse) => Promise<void>,
  ): Promise<AppAdvisorActionResponse>;
  getPipelineDebugContext(executionId: string): Promise<{
    prompt: string;
    failedStepCount: number;
    includedReportKinds: string[];
  }>;
  loadScriptOutput(
    request: AppAdvisorScriptOutputInput,
  ): Promise<ScriptOutputSnapshot>;
  loadPipelineYaml(
    request: AppAdvisorPipelineYamlInput,
  ): Promise<PipelineYamlReadResult>;
  showFiles(
    files: ShowFileRequest[],
    workspace?: ShowFilesWorkspaceTarget,
  ): Promise<ShowFilesRendererResult>;
  getScopedFileComments(request: {
    threadId?: string;
    workspace?: ShowFilesWorkspaceTarget;
  }): Promise<{ ok: boolean; text: string; error?: string }>;
  respondToScopedFileComment(request: {
    threadId: string;
    body: string;
    resolve: boolean;
    workspace?: ShowFilesWorkspaceTarget;
  }): Promise<{
    ok: boolean;
    resolved: boolean;
    error?: string;
    store?: 'file' | 'review' | 'plan';
  }>;
  searchWatchers(input: SearchAppAdvisorWatchersInput): Promise<
    | { ok: false; error: string }
    | (Omit<SearchAppAdvisorWatchersResult, 'activeWatchers'> & {
        activeWatchers: Array<
          | SearchAppAdvisorWatchersResult['activeWatchers'][number]
          | CanonicalChatWatcherProjection
        >;
      })
  >;
  setupCanonicalChatWatchers?(
    input: Pick<CanonicalChatWatcherSetupInput, 'watchers'>,
    context?: { toolUseId?: string },
  ): Promise<CanonicalChatWatcherSetupResult>;
  setupWatchers(
    input: SetupAppAdvisorWatchersInput,
    context?: { toolUseId?: string },
  ): Promise<SetupAppAdvisorWatchersResult>;
  watchGitHubItems(
    input: WatchGitHubItemsInput,
    context?: { toolUseId?: string },
  ): Promise<WatchGitHubItemsResult>;
  scheduleWakeup?(
    input: { delaySeconds: number; followUpInstruction?: string },
    context?: { toolUseId?: string },
  ): Promise<unknown>;
  watchCommand?(
    input: {
      command: string;
      intervalSeconds: number;
      maxAttempts: number;
      followUpInstruction?: string;
    },
    context?: { toolUseId?: string; signal?: AbortSignal },
  ): Promise<unknown>;
}

export interface AppAdvisorToolRuntimeSurfaces {
  getMainWindow: () => BrowserWindow | null;
  getAppAdvisorWindow: () => BrowserWindow | null;
  openAppAdvisorWindow: (
    request?: AppAdvisorWindowOpenRequest,
  ) => Promise<AppAdvisorWindowState>;
  ensureAppAdvisorWindow: (
    request?: AppAdvisorWindowOpenRequest,
  ) => Promise<AppAdvisorWindowState>;
}

function unavailableScriptOutput(message: string): ScriptOutputSnapshot {
  return {
    found: false,
    lines: [],
    error: `surface_unavailable: ${message}`,
  };
}

function unavailablePipelineYaml(message: string): PipelineYamlReadResult {
  return {
    ok: false,
    error: `surface_unavailable: ${message}`,
  };
}

function resolveSnapshotWorktree(
  state: AppAdvisorUiStateEnvelope,
): { projectId: string; worktreeId: string } | null {
  const selected = state.snapshot.selectedWorktree;
  if (!selected?.projectId || !selected.worktreeId) {
    return null;
  }
  return { projectId: selected.projectId, worktreeId: selected.worktreeId };
}

/**
 * WatchCommand's refusal when its chat has no folder to run the command in:
 * no worktree is selected, or the selection is a Bot, whose own folder runs
 * no command (CAN-9632). Fixed copy that never names the command (CAN-9797).
 */
export const NO_COMMAND_FOLDER_REFUSAL =
  'This chat has no project worktree to run the command in. Select a project worktree, then watch the command.';

async function resolveWorktreeToolTarget(
  projectId: string | undefined,
  worktreeId: string | undefined,
  runtime: Pick<AppAdvisorToolRuntime, 'requestUiState'>,
  chatId: string,
): Promise<
  | {
      projectId: string;
      worktreeId: string;
    }
  | { error: string }
> {
  let target: {
    projectId: string;
    worktreeId: string;
  } | null = null;

  if (projectId || worktreeId) {
    if (!projectId || !worktreeId) {
      return { error: 'projectId and worktreeId must be supplied together.' };
    }
    target = await canonicalWorktreeFields(
      { projectId, worktreeId },
      [['worktreeId', 'projectId']],
      { kind: 'app_advisor', chatId },
    );
  } else {
    const state = getCachedAppAdvisorUiStateForChat(chatId);
    target = state ? resolveSnapshotWorktree(state) : null;
    if (!target) {
      target = resolveSnapshotWorktree(await runtime.requestUiState());
    }
  }

  if (!target) {
    return {
      error: `No ${BRAND.displayName} worktree is currently selected; ask the user to open one or pass projectId/worktreeId explicitly.`,
    };
  }

  if (isBotProjectId(target.projectId)) {
    return {
      error: `App Advisor sentinel ids do not identify a real ${BRAND.displayName} worktree.`,
    };
  }

  return target;
}

function getInlineWatchers(
  action: AppAdvisorAction,
): AppAdvisorInlineWatcherSetup[] | null {
  if (
    action.type === 'automation.create' ||
    action.type === 'automation.run_now'
  ) {
    return action.watchers?.length ? action.watchers : null;
  }
  return null;
}

function stripInlineWatchers(action: AppAdvisorAction): AppAdvisorAction {
  if (
    action.type === 'automation.create' ||
    action.type === 'automation.run_now'
  ) {
    const rest = { ...action };
    delete rest.watchers;
    return rest;
  }
  return action;
}

function buildInlineWatcherTarget(
  action: AppAdvisorAction,
  result: unknown,
): AppAdvisorWatcherTarget | null {
  switch (action.type) {
    case 'worktree-chat.send_message':
      return {
        kind: 'worktree_chat',
        projectId: action.projectId,
        worktreeId: action.worktreeId,
        chatId: action.chatId,
      };
    case 'standalone-chat.send_message':
      return {
        kind: 'standalone_chat',
        projectId: action.projectId,
        chatId: action.chatId,
      };
    case 'automation.create': {
      const automationId = readCreatedAutomationId(result);
      return automationId ? { kind: 'automation', automationId } : null;
    }
    case 'automation.run_now':
      return { kind: 'automation', automationId: action.id };
    default:
      return null;
  }
}

function readCreatedAutomationId(result: unknown): string | null {
  if (!isRecord(result)) return null;
  const activity = result.activity;
  return isRecord(activity) &&
    typeof activity.id === 'string' &&
    activity.id.length > 0
    ? activity.id
    : null;
}

function triggerForInlineWatcherTarget(
  target: AppAdvisorWatcherTarget,
): SetupAppAdvisorWatchersInput['watchers'][number]['trigger'] {
  switch (target.kind) {
    case 'worktree_chat':
      return 'worktree_chat_completion';
    case 'standalone_chat':
      return 'standalone_chat_completion';
    case 'worktree_chat_scope':
      return 'worktree_new_chat_started';
    case 'standalone_chat_project':
      return 'standalone_new_chat_started';
    case 'worktree_pipeline':
      return 'worktree_pipeline_completion';
    case 'worktree_hook':
      return 'worktree_hook_triggered';
    case 'automation':
      return 'automation_run';
    case 'github_workflow_runs':
    case 'github_pull_requests':
    case 'scheduled_wakeup':
    case 'command_watch':
      throw new Error('This watcher type cannot be created inline.');
  }
}

export function createAppAdvisorToolRuntime(
  surfaces: AppAdvisorToolRuntimeSurfaces,
  destination: AppAdvisorWatcherDestination,
  context?: {
    providerType?: AgentProviderType;
    approvalMode?: ApprovalMode;
    sessionApprovalRules?: ApprovalRule[];
    pluginSelections?: ChatTabPluginSelections;
    deferredToolsAllowed?: boolean;
    /**
     * False for managed Claude terminal chats: an active terminal turn is not
     * in the canonical transcript yet, so a fork would start from stale
     * context. Such runtimes neither advertise nor run StartForkedAgent.
     */
    canFork?: boolean;
  },
): AppAdvisorToolRuntime {
  const caller: ProjectDiscoveryCaller = {
    kind: 'app_advisor',
    chatId: destination.chatId,
  };
  let rememberedInterfaceTools: readonly InterfaceToolName[] | undefined;
  const boundInterfaceTools = async (): Promise<readonly InterfaceToolName[]> =>
    rememberedInterfaceTools ??
    (await boundAppAdvisorInterfaceTools(destination));
  // The calling Bot's project: a custom Bot's own, else the default Bot's.
  const ownBotProjectId = isBotProjectId(destination.projectId)
    ? destination.projectId
    : APP_ADVISOR_PROJECT_ID;
  // File tools without an explicit project target the calling Bot's own
  // Work Entry (BOTS-09), never the Orchestrator's for a custom Bot.
  const ownFileTarget = (): ShowFilesWorkspaceTarget => ({
    projectId: ownBotProjectId,
    worktreeId: destination.worktreeId,
  });
  const runtime: AppAdvisorToolRuntime = {
    watcherDestination: destination,
    worktreeWatcherRuntime: { ...destination, ...ADVISOR_CHAT_TURN },
    // Hosted settings live in the main window, even when the Advisor runs in
    // its own window.
    settingsWindow: () => surfaces.getMainWindow(),
    appAdvisorPipelineWindow: surfaces.getMainWindow,
    // Approval cards a port asks for show where the Advisor's other cards
    // do: its own window when open, else the main window (CAN-7262).
    approvalWindow: () => {
      const window = surfaces.getAppAdvisorWindow() ?? surfaces.getMainWindow();
      return window && !window.isDestroyed() ? window : null;
    },
    autoArchiveChat: {
      projectId: destination.projectId,
      worktreeId: destination.worktreeId,
      chatId: destination.chatId,
    },
    ...(context?.canFork === false
      ? {}
      : {
          startForkedAgent: async (
            followUpInstruction: string,
            signal?: AbortSignal,
          ): Promise<unknown> => {
            if (
              !isBotProjectId(destination.projectId) ||
              // Default Bot only: the legacy global slot belongs to the Orchestrator.
              (destination.projectId === APP_ADVISOR_PROJECT_ID &&
                destination.worktreeId === APP_ADVISOR_WORKTREE_ID)
            ) {
              throw new Error(
                'Starting an Orchestrator fork requires a Work Entry chat.',
              );
            }
            // Deferred: the split-agent runtime pulls in worktree creation and
            // provider session code that ordinary Advisor turns never need.
            const { startSplitAgent } =
              await import('../canopy-tools/start-split-agent-runtime');
            return startSplitAgent(
              'start_forked_agent',
              { followUpInstruction },
              {
                projectId: destination.projectId,
                worktreeId: destination.worktreeId,
                chatId: destination.chatId,
                cwd: getBotHomeDirForProjectId(destination.projectId),
                executionScope: 'directory',
                getWindow: surfaces.getMainWindow,
                interfacePort: windowAgentInterfacePort(surfaces.getMainWindow),
                appAdvisorSurfaces: surfaces,
                ...(signal ? { signal } : {}),
              },
              ADVISOR_CHAT_TURN,
            );
          },
        }),
    deferredToolsRuntime: {
      scope: destination,
      providerType: context?.providerType,
      interfaceMode: 'canopy',
      assistantMode: 'app-advisor',
      pluginSelections: context?.pluginSelections,
      allowed: context?.deferredToolsAllowed !== false,
    },

    requestUserAnswers: async (
      questions: McpQuestion[],
      options?: { toolUseId?: string; signal?: AbortSignal },
    ) => {
      const answers: McpQuestionAnswer[] = [];
      // CAN-10533: read once, before any wait, from the turn that asks.
      const presentationFieldsAtAsk = questionPresentationFields(destination);
      for (const question of questions) {
        const requestId = randomUUID();
        // CAN-5827: the wait pauses the canonical turn, the one source of the
        // turn's duration. A question whose pause cannot be committed is not
        // asked, as a worktree question whose pending entry fails.
        const pause = {
          projectId: destination.projectId,
          worktreeId: destination.worktreeId,
          chatId: destination.chatId,
          ownerKind: 'question',
          ownerId: requestId,
        } as const;
        let response: Awaited<ReturnType<typeof requestAppAdvisorRendererTool>>;
        // The reducer sees the pause open even when its commit fails, so the
        // close runs whenever the open was attempted.
        try {
          try {
            await getChatStateService().commitTurnPause({
              ...pause,
              type: 'PauseOpened',
            });
          } catch {
            throw new Error('ask_user_persistence_failed');
          }
          // As for worktree chats, the audit keeps its own tally for the
          // shared fallback when the canonical record is late or unmatched.
          const ingest = getExecutionObservabilityIngest();
          ingest.pauseChatTurn(
            destination.projectId,
            destination.worktreeId,
            destination.chatId,
          );
          try {
            response = await requestAppAdvisorRendererTool(
              {
                kind: 'ask_user_question',
                requestId,
                question,
                // Chat attribution so the pending-request registry can surface
                // this question on the owning chat's portal summary (CAN-2565).
                chatId: destination.chatId,
                originWorktreeId: destination.worktreeId,
                // A custom Bot's question opens that Bot (BOTS-09).
                ...(isBotProjectId(destination.projectId)
                  ? { originProjectId: destination.projectId }
                  : {}),
                // CAN-10533: unless the person didn't start this turn.
                ...presentationFieldsAtAsk,
              },
              surfaces,
              options?.signal ? { signal: options.signal } : undefined,
            );
          } finally {
            ingest.resumeChatTurn(
              destination.projectId,
              destination.worktreeId,
              destination.chatId,
            );
          }
        } finally {
          await getChatStateService()
            .commitTurnPause({ ...pause, type: 'PauseClosed' })
            .catch((error: unknown) => {
              // The reducer ends an open pause with its turn.
              logMainProcessWarn(
                '[app-advisor] question pause could not be closed',
                error,
              );
            });
        }
        const answeredBy = takeAppAdvisorAnswerProvenance(requestId);
        // Another computer's answer makes the waiting turn that computer's
        // before the turn sees it; a failed write fails the question.
        if (takeAppAdvisorRemoteAnswer(requestId) && response.ok)
          await getChatStateService().recordRemoteAnswer(
            destination,
            requestId,
          );
        if (!response.ok || !response.answer) {
          if (response.error?.code === 'timeout') {
            throw new Error('ask_user_timeout');
          }
          // A window that could not show the question is not a dismissal.
          if (response.error?.code === 'surface_unavailable')
            throw new Error(response.error.message);
          throw new AskUserDismissedError(
            response.error?.message ?? 'User dismissed',
          );
        }
        answers.push({
          questionId: response.answer.questionId,
          question: response.answer.question,
          selectedOptions: response.answer.selectedOptions,
          freeformText: response.answer.freeformText,
          answeredBy,
        });
      }
      return answers;
    },

    appAdvisorSurfaces: surfaces,
    rememberInterfaceTools: (tools) => {
      rememberedInterfaceTools = tools;
    },
    boundInterfaceTools,
    requestUiState: async (signal) =>
      runtime.requestUiStateForTool({
        bound: (await boundInterfaceTools()).includes(
          'ui.get_current_ui_state',
        ),
        ...(signal ? { signal } : {}),
      }),
    requestUiStateForTool: ({ bound, signal }) =>
      requestCurrentAppAdvisorUiStateThroughLease({
        scope: {
          workspaceId: destination.projectId,
          worktreeId: destination.worktreeId,
          chatId: destination.chatId,
        },
        originChatTabId: destination.chatId,
        bound,
        ...(signal ? { signal } : {}),
      }),

    showFiles: async (files, workspace) => {
      const target = workspace
        ? await canonicalWorktreeFields(
            workspace,
            [['worktreeId', 'projectId']],
            caller,
          )
        : ownFileTarget();
      return requestShowFilesThroughInterfaceTool(
        isBotProjectId(target.projectId)
          ? 'ui.app_advisor.show_files'
          : 'ui.show_files',
        {
          files,
          target,
          // The calling chat, where its turn was recorded: a custom Bot's
          // chat is in its own project (BOTS-09).
          origin: {
            projectId: ownBotProjectId,
            worktreeId: destination.worktreeId,
            chatTabId: destination.chatId,
          },
          // The calling Bot's own Work Entry resolves paths in its home.
          ...(target.projectId === ownBotProjectId
            ? { cwd: getBotHomeDirForProjectId(ownBotProjectId) }
            : {}),
        },
      );
    },

    getScopedFileComments: async ({ threadId, workspace }) => {
      const target = workspace
        ? await canonicalWorktreeFields(
            workspace,
            [['worktreeId', 'projectId']],
            caller,
          )
        : ownFileTarget();
      return getFileCommentsInSession({
        ...target,
        ...(threadId !== undefined ? { threadId } : {}),
      });
    },

    respondToScopedFileComment: async ({
      threadId,
      body,
      resolve,
      workspace,
    }) => {
      const target = workspace
        ? await canonicalWorktreeFields(
            workspace,
            [['worktreeId', 'projectId']],
            caller,
          )
        : ownFileTarget();
      return respondToFileCommentInSession({
        ...target,
        threadId,
        body,
        resolve,
      });
    },

    dispatchRendererAction: async (
      inputAction: AppAdvisorDispatchAction,
      expectedUiRevision?: number,
      requestId = randomUUID(),
      signal?: AbortSignal,
      expectedWorkflowAssistantRoute?: AppAdvisorWorkflowAssistantRoute,
      onLateResponse?: (response: AppAdvisorActionResponse) => Promise<void>,
    ): Promise<AppAdvisorActionResponse> => {
      const pairs = ACTION_WORKTREE_FIELDS[inputAction.type];
      const targetedAction = pairs
        ? await canonicalWorktreeFields(inputAction, pairs, caller)
        : inputAction;
      const action = await canonicalSidebarWorktreeAction(
        targetedAction,
        caller,
      );
      if (
        action.type === 'chat.history.search' ||
        action.type === 'chat.history.excerpt'
      ) {
        // Its trusted root scope is the Orchestrator chat, outside a project.
        const family = createChatHistoryActionFamily(desktopChatHistoryPort);
        const parsed = family.parse(action);
        if (!parsed?.ok)
          return {
            requestId,
            ok: false,
            error: {
              code: 'invalid_payload',
              message: 'Check the chat history action fields.',
            },
          };
        const result = await parsed.dispatch({
          host: runtime,
          toolUseId: requestId,
          signal,
        });
        if ('text' in result)
          return {
            requestId,
            ok: false,
            error: {
              code: 'execution_failed',
              message: 'Chat history retrieval failed.',
            },
          };
        return {
          requestId,
          ok: result.ok,
          result: result.result,
          ...(result.error
            ? {
                error: {
                  code:
                    result.error.code === 'timeout'
                      ? 'timeout'
                      : 'execution_failed',
                  message: result.error.message,
                },
              }
            : {}),
        };
      }
      if (isTranscriptReadActionType(action)) {
        return dispatchAdvisorTranscriptRead(
          action,
          runtime,
          requestId,
          signal,
        );
      }
      if (isAppAdvisorCodeGraphAction(action)) {
        // Reuse the worktree tools' live feature gate, target guards, input
        // validation and worker-backed graph access. Never use Advisor's home.
        const { type, projectId, worktreeId, ...args } = action;
        const { executeCanopyInjectedTool } =
          await import('../canopy-tools/core');
        const result = await executeCanopyInjectedTool(
          CODE_GRAPH_ACTION_TO_TOOL[type],
          args,
          {
            ...runtime,
            codeGraphRuntime: { projectId, worktreeId },
          },
        );
        return result.isError
          ? {
              requestId,
              ok: false,
              error: { code: 'execution_failed', message: result.text },
            }
          : { requestId, ok: true, result: { text: result.text } };
      }
      if (isAppAdvisorBrowserAction(action)) {
        const browserAction = action;
        if (!!browserAction.projectId !== !!browserAction.worktreeId)
          return {
            requestId,
            ok: false,
            error: {
              code: 'invalid_target',
              message: 'Supply both browser task identifiers.',
            },
          };
        const projectId = browserAction.projectId ?? destination.projectId;
        const worktreeId = browserAction.worktreeId ?? destination.worktreeId;
        // Captured task identity is authoritative even if the sidebar focus moves.
        // Defer the broad worktree-action dispatcher until a browser action is
        // actually requested; non-browser App Advisor turns do not need it.
        const { dispatchScopedBrowserAction } =
          await import('../canopy-tools/worktree-actions');
        const result = await dispatchScopedBrowserAction(
          { action: browserAction },
          {
            projectId,
            worktreeId,
            presentationOrigin: {
              projectId: destination.projectId,
              worktreeId: destination.worktreeId,
              chatTabId: destination.chatId,
            },
            // CAN-10712: the system browser opens on the person's screen.
            mayOpenExternal: () => botTurnMayMovePerson(destination),
            chatId: destination.chatId,
            // The browser may be another task's; approvals go to this chat.
            approvalChat: {
              projectId: destination.projectId,
              worktreeId: destination.worktreeId,
              chatId: destination.chatId,
            },
            cwd: getBotHomeDirForProjectId(destination.projectId),
            executionScope: 'directory',
            getWindow: isBotProjectId(projectId)
              ? surfaces.getAppAdvisorWindow
              : surfaces.getMainWindow,
            interfacePort: windowAgentInterfacePort(
              isBotProjectId(projectId)
                ? surfaces.getAppAdvisorWindow
                : surfaces.getMainWindow,
            ),
          },
          signal,
        );
        return { ...result, requestId };
      }
      if (isDelegationReadAction(action)) {
        const { dispatchDelegationReadAction } =
          await import('./delegation-read-actions');
        return { ...(await dispatchDelegationReadAction(action)), requestId };
      }
      if (isAdvisorDelegationControlAction(action)) {
        // CAN-6000: a delegate's live run is stopped by core.operation.cancel
        // on its core.agent.subagent.run, never by an id from the action.
        const [
          { dispatchAdvisorDelegationControl },
          { mainAdvisorDelegationControlHost },
        ] = await Promise.all([
          import('./advisor-delegation-control'),
          import('./advisor-delegation-control-host'),
        ]);
        return {
          ...(await dispatchAdvisorDelegationControl(
            action,
            mainAdvisorDelegationControlHost({ chatId: destination.chatId }),
          )),
          requestId,
        };
      }
      if (isAdvisorAutomationSharingAction(action)) {
        // CAN-6003 part B: automation sharing on the window's owners, with
        // its readiness checks.
        const [
          { dispatchAdvisorAutomationSharingAction },
          { mainAdvisorAutomationSharingHost },
        ] = await Promise.all([
          import('./advisor-automation-sharing-actions'),
          import('./advisor-automation-sharing-actions-host'),
        ]);
        return {
          ...(await dispatchAdvisorAutomationSharingAction(
            action,
            mainAdvisorAutomationSharingHost(),
          )),
          requestId,
        };
      }
      if (isAdvisorCollectionSharingAction(action)) {
        // CAN-6003 part B: collection sharing on the window's owners; a
        // person confirms every import, which installs skills and plugins.
        const [
          { dispatchAdvisorCollectionSharingAction },
          { mainAdvisorCollectionSharingHost },
          { isRemoteTurn },
        ] = await Promise.all([
          import('./advisor-collection-sharing-actions'),
          import('./advisor-collection-sharing-actions-host'),
          import('../remote-control/host/remote-turn'),
        ]);
        return {
          ...(await dispatchAdvisorCollectionSharingAction(
            action,
            mainAdvisorCollectionSharingHost({
              // The calling turn decides its principal, read after each
              // confirmation (CAN-8335).
              resolveRemote: () => isRemoteTurn(destination),
              requestUserAnswers: (questions) =>
                runtime.requestUserAnswers(
                  questions,
                  signal ? { signal } : undefined,
                ),
            }),
          )),
          requestId,
        };
      }
      if (isAdvisorSharingAction(action)) {
        // CAN-6003: sharing on the window's hosted owners; a public agent
        // link only after a person confirms.
        const [
          { dispatchAdvisorSharingAction },
          { mainAdvisorSharingActionHost },
          { mainAdvisorChatReadHost },
        ] = await Promise.all([
          import('./advisor-sharing-actions'),
          import('./advisor-sharing-actions-host'),
          import('./advisor-chat-read-host'),
        ]);
        const reads = mainAdvisorChatReadHost({
          chatId: destination.chatId,
          readUiState: async () => {
            const envelope = await runtime.requestUiState();
            return envelope.revision === 0 ? null : envelope.snapshot;
          },
        });
        return {
          ...(await dispatchAdvisorSharingAction(
            action,
            mainAdvisorSharingActionHost({
              chatId: destination.chatId,
              idempotencyKey: `app-advisor-action:${destination.chatId}:${requestId}:sharing`,
              getWindow: surfaces.getMainWindow,
              readTabs: (projectId, worktreeId) =>
                reads.readTabs(projectId, worktreeId),
              requestUserAnswers: (questions) =>
                runtime.requestUserAnswers(
                  questions,
                  signal ? { signal } : undefined,
                ),
            }),
          )),
          requestId,
        };
      }
      if (isAdvisorCredentialAction(action)) {
        // CAN-10546: signing in opens the system browser on the person's
        // screen, so a turn they didn't start can't start it.
        if (
          action.type === 'canopy_cloud.start_oauth_login' &&
          !botTurnMayMovePerson(destination)
        )
          return backgroundTurnNeedsPersonResponse(requestId);
        // CAN-6008: the router let these through only with the main window's
        // lease bound; they run on the owners the Settings handlers call.
        const [
          { dispatchAdvisorCredentialAction },
          { mainAdvisorCredentialActionHost },
        ] = await Promise.all([
          import('./advisor-credential-actions'),
          import('./advisor-credential-actions-host'),
        ]);
        return {
          ...(await dispatchAdvisorCredentialAction(
            action,
            mainAdvisorCredentialActionHost({
              getMainWindow: surfaces.getMainWindow,
              // Best effort: held back for a turn the person didn't start
              // (CAN-10533), which then shows nothing.
              revealOllamaSettings: async () => {
                await presentAppAdvisorAction({
                  action: {
                    type: 'navigation.open_settings',
                    section: 'ollama',
                  },
                  requestId: `${requestId}:reveal`,
                  destination,
                  boundTools: await boundInterfaceTools(),
                });
              },
            }),
            signal,
          )),
          requestId,
        };
      }
      if (isAdvisorFileTreeAction(action)) {
        // CAN-6006: the explorer's mutation owners as the advisor chat, with
        // only worker.filesystem.write; a delete always goes to the Trash.
        const [
          { dispatchAdvisorFileTreeAction },
          { mainAdvisorFileTreeActionHost },
        ] = await Promise.all([
          import('./advisor-file-tree-actions'),
          import('./advisor-file-tree-actions-host'),
        ]);
        return {
          ...(await dispatchAdvisorFileTreeAction(
            action,
            mainAdvisorFileTreeActionHost({ chatId: destination.chatId }),
          )),
          requestId,
        };
      }
      if (isAdvisorMemoryAction(action)) {
        // CAN-6005: the core.memory maintenance operations as the advisor
        // chat; a rebuild, restore or import only after a person confirms.
        const [
          { dispatchAdvisorMemoryAction },
          { mainAdvisorMemoryActionHost },
        ] = await Promise.all([
          import('./advisor-memory-actions'),
          import('./advisor-memory-actions-host'),
        ]);
        return {
          ...(await dispatchAdvisorMemoryAction(
            action,
            mainAdvisorMemoryActionHost({
              chatId: destination.chatId,
              callKey: `${destination.chatId}:${requestId}`,
              requestUserAnswers: (questions) =>
                runtime.requestUserAnswers(
                  questions,
                  signal ? { signal } : undefined,
                ),
            }),
          )),
          requestId,
        };
      }
      if (isAdvisorRecordsAction(action)) {
        // CAN-6007: the Feed as the advisor chat, every watcher read-only,
        // and the archive through core.archive.*; another chat's watcher and
        // an archive unlock only after a person confirms.
        const [
          { dispatchAdvisorRecordsAction },
          { mainAdvisorRecordsActionHost },
        ] = await Promise.all([
          import('./advisor-records-actions'),
          import('./advisor-records-actions-host'),
        ]);
        return {
          ...(await dispatchAdvisorRecordsAction(
            action,
            mainAdvisorRecordsActionHost({
              destination,
              callKey: `${destination.chatId}:${requestId}`,
              requestUserAnswers: (questions) =>
                runtime.requestUserAnswers(
                  questions,
                  signal ? { signal } : undefined,
                ),
            }),
          )),
          requestId,
        };
      }
      if (isAdvisorSettingsAction(action)) {
        // CAN-6004: settings through core.config.*, as the advisor chat; a
        // person confirms before delegation widens, the proxy's routing
        // changes, or recording stops or archived chats are deleted sooner.
        const [
          { dispatchAdvisorSettingsAction },
          { mainAdvisorSettingsActionHost },
        ] = await Promise.all([
          import('./advisor-settings-actions'),
          import('./advisor-settings-actions-host'),
        ]);
        return {
          ...(await dispatchAdvisorSettingsAction(
            action,
            mainAdvisorSettingsActionHost({
              chatId: destination.chatId,
              callKey: `${destination.chatId}:${requestId}`,
              requestUserAnswers: (questions) =>
                runtime.requestUserAnswers(
                  questions,
                  signal ? { signal } : undefined,
                ),
            }),
          )),
          requestId,
        };
      }
      if (isAdvisorCatalogAction(action)) {
        // CAN-6002: agents and collections on the window's owners;
        // marketplace writes through core.catalog.source.*.
        const [
          { dispatchAdvisorCatalogAction },
          { mainAdvisorCatalogActionHost },
        ] = await Promise.all([
          import('./advisor-catalog-actions'),
          import('./advisor-catalog-actions-host'),
        ]);
        return {
          ...(await dispatchAdvisorCatalogAction(
            action,
            mainAdvisorCatalogActionHost({
              chatId: destination.chatId,
              idempotencyKey: `app-advisor-action:${destination.chatId}:${requestId}:catalog`,
              getWindow: surfaces.getMainWindow,
              requestUserAnswers: (questions) =>
                runtime.requestUserAnswers(
                  questions,
                  signal ? { signal } : undefined,
                ),
            }),
          )),
          requestId,
        };
      }
      if (isAdvisorPipelineAction(action)) {
        // CAN-6001: each reads only the execution main resolves; a send names
        // only the report or plan path main read for it.
        const [
          { dispatchAdvisorPipelineAction },
          { mainAdvisorPipelineActionHost },
          { mainAdvisorChatReadHost },
        ] = await Promise.all([
          import('./advisor-pipeline-actions'),
          import('./advisor-pipeline-actions-host'),
          import('./advisor-chat-read-host'),
        ]);
        const reads = mainAdvisorChatReadHost({
          chatId: destination.chatId,
          readUiState: async () => {
            const envelope = await runtime.requestUiState();
            return envelope.revision === 0 ? null : envelope.snapshot;
          },
        });
        const host = mainAdvisorPipelineActionHost({
          getWindow: surfaces.getMainWindow,
          readTabs: (projectId, worktreeId) =>
            reads.readTabs(projectId, worktreeId),
          sendToChat: async (target, text) => {
            // CAN-10128: the route-following target read; the send re-checks
            // admission at its commit.
            const authorized = await resolveAuthorizedChatTarget(
              {
                projectId: target.projectId,
                taskId: target.worktreeId,
                chatId: target.chatId,
              },
              { kind: 'app_advisor', chatId: destination.chatId },
            );
            if (!authorized.acceptsInput)
              throw new Error('This chat cannot receive messages.');
            await dispatchAgentChatSend(
              chatSendActionSchema.parse({
                type: 'projects.send_message',
                ...authorized.address,
                text,
              }),
              {
                caller: { kind: 'app_advisor', source: destination },
                watcherDestination: destination,
                watcherChatTurn: ADVISOR_CHAT_TURN.chatTurn,
                toolUseId: requestId,
                surfaces,
              },
            );
          },
          // Best effort: held back for a turn the person didn't start
          // (CAN-10533), which then shows nothing.
          revealChat: async (target) => {
            await presentAppAdvisorAction({
              action: {
                type: 'worktree-chat.open_tab',
                projectId: target.projectId,
                worktreeId: target.worktreeId,
                chatId: target.chatId,
              },
              requestId: `${requestId}:reveal`,
              destination,
              boundTools: await boundInterfaceTools(),
              ...(signal ? { signal } : {}),
            });
          },
          createAdvisorChat: async ({ title, text }) => {
            const created = await dispatchAdvisorChatAction(
              { type: 'advisor-chat.create_entry', title, text },
              destination,
              surfaces,
              requestId,
            );
            if (
              !created.ok ||
              !isRecord(created.result) ||
              typeof created.result.chatId !== 'string' ||
              typeof created.result.workEntryId !== 'string'
            )
              throw new Error(
                created.error?.message ?? "Couldn't create the debug chat.",
              );
            return {
              workEntryId: created.result.workEntryId,
              chatId: created.result.chatId,
            };
          },
        });
        return {
          ...(await dispatchAdvisorPipelineAction(action, host)),
          requestId,
        };
      }
      if (
        action.type === 'bots.list' ||
        action.type === 'bots.get' ||
        action.type === 'bots.list_tasks' ||
        action.type === 'bots.list_task_chats' ||
        action.type === 'bots.get_last_user_message' ||
        action.type === 'bots.get_last_agent_response' ||
        action.type === 'bots.read_history'
      ) {
        const { dispatchBotAction } = await import('../project-discovery/bots');
        const result = await dispatchBotAction(action, {
          kind: 'app_advisor',
          chatId: destination.chatId,
        });
        if (
          result.ok &&
          (action.type === 'bots.list' ||
            action.type === 'bots.list_tasks' ||
            action.type === 'bots.list_task_chats')
        ) {
          return {
            ...withAppAdvisorListUiEnvelope(
              action.type,
              result,
              getCachedAppAdvisorUiStateForChat(destination.chatId) ??
                undefined,
            ),
            requestId,
          };
        }
        return { ...result, requestId };
      }
      if (action.type === 'bots.propose') {
        const { dispatchBotProposeAction } =
          await import('../project-discovery/bots/propose');
        const result = await dispatchBotProposeAction(
          action,
          { kind: 'app_advisor', chatId: destination.chatId },
          {
            chat: {
              projectId: destination.projectId,
              worktreeId: destination.worktreeId,
              chatId: destination.chatId,
            },
            requestKey: requestId,
            ...(signal ? { signal } : {}),
          },
        );
        return { ...result, requestId };
      }
      if (
        action.type === 'bots.monitor.list' ||
        action.type === 'bots.monitor.start' ||
        action.type === 'bots.monitor.stop'
      ) {
        const { dispatchBotMonitorAction } =
          await import('../project-discovery/bots/monitor');
        const result = await dispatchBotMonitorAction(
          action,
          { kind: 'app_advisor', chatId: destination.chatId },
          { chat: { projectId: destination.projectId } },
        );
        return { ...result, requestId };
      }
      if (
        action.type === 'projects.get_last_user_message' ||
        action.type === 'projects.get_last_agent_response' ||
        action.type === 'projects.read_history'
      ) {
        const { dispatchProjectReadAction } =
          await import('../project-discovery/reads');
        const result = await dispatchProjectReadAction(action, {
          kind: 'app_advisor',
          chatId: destination.chatId,
        });
        return { ...result, requestId };
      }
      if (
        action.type === 'projects.list' ||
        action.type === 'projects.list_tasks' ||
        action.type === 'projects.list_task_chats'
      ) {
        const { dispatchProjectDiscoveryAction } =
          await import('../project-discovery');
        // The calling Bot's pinned projects lead its listing (BOTS-05 P3).
        const callingBotId = botIdForProjectId(destination.projectId);
        const pinnedProjectIds =
          action.type === 'projects.list' && callingBotId !== null
            ? await (
                await import('../bots/visibility')
              ).readBotPinnedProjectIds(callingBotId)
            : [];
        const result = await dispatchProjectDiscoveryAction(
          action,
          { kind: 'app_advisor', chatId: destination.chatId },
          { pinnedProjectIds },
        );
        return {
          ...(result.ok
            ? withAppAdvisorListUiEnvelope(
                action.type,
                result,
                getCachedAppAdvisorUiStateForChat(destination.chatId) ??
                  undefined,
              )
            : result),
          requestId,
        };
      }
      if (
        action.type === 'projects.steer_queued_message' ||
        action.type === 'projects.schedule_message' ||
        action.type === 'worktree-chat.steer_queued_message' ||
        action.type === 'worktree-chat.schedule_message'
      ) {
        const legacy =
          action.type === 'worktree-chat.steer_queued_message' ||
          action.type === 'worktree-chat.schedule_message';
        try {
          let control: z.output<typeof projectMessageControlActionSchema>;
          if (legacy) {
            const target = await resolveAuthorizedChatTarget(
              {
                projectId: action.projectId,
                taskId: action.worktreeId,
                chatId: action.chatId,
              },
              { kind: 'app_advisor', chatId: destination.chatId },
            );
            if (action.type === 'worktree-chat.steer_queued_message') {
              control = projectMessageControlActionSchema.parse({
                type: 'projects.steer_queued_message',
                ...target.address,
                queuedMessageId: action.queuedMessageId,
              });
            } else {
              const date = new Date(action.runAt);
              control = projectMessageControlActionSchema.parse({
                type: 'projects.schedule_message',
                ...target.address,
                text: action.text,
                runAt: Number.isFinite(date.getTime())
                  ? date.toISOString()
                  : action.runAt,
                ...(action.timezone !== undefined
                  ? { timezone: action.timezone }
                  : {}),
                ...(action.name?.trim() ? { name: action.name.trim() } : {}),
                ...(action.inputMode !== undefined
                  ? { inputMode: action.inputMode }
                  : {}),
                attachments: {
                  ...(action.fileReferences
                    ? {
                        fileReferences: action.fileReferences.map(
                          (reference: unknown) =>
                            z
                              .object({
                                displayPath: z.string(),
                                absolutePath: z.string(),
                                repoName: z.string().optional(),
                              })
                              .parse(reference),
                        ),
                      }
                    : {}),
                  ...(action.attachmentPaths
                    ? { attachmentPaths: action.attachmentPaths }
                    : {}),
                  ...(action.attachmentPromptContexts
                    ? {
                        attachmentPromptContexts:
                          action.attachmentPromptContexts,
                      }
                    : {}),
                },
              });
            }
          } else {
            control = projectMessageControlActionSchema.parse(action);
          }
          const context = {
            caller: { kind: 'app_advisor', source: destination },
          } as const;
          if (control.type === 'projects.steer_queued_message') {
            const { dispatchAgentChatSteer } =
              await import('../agent-messaging/steer-orchestration');
            const receipt = await dispatchAgentChatSteer(control, context);
            return {
              requestId,
              ok: true,
              result: legacy
                ? {
                    projectId: receipt.address.projectId,
                    worktreeId: receipt.address.taskId,
                    chatId: receipt.address.chatId,
                    queuedMessageId: receipt.queuedMessageId,
                  }
                : { ...receipt },
            };
          }
          const { dispatchAgentChatSchedule } =
            await import('../agent-messaging/schedule-orchestration');
          const { receipt, activity } = await dispatchAgentChatSchedule(
            control,
            {
              ...context,
              // A stopped turn schedules nothing.
              ...(signal ? { signal } : {}),
            },
          );
          return {
            requestId,
            ok: true,
            result: legacy
              ? {
                  activity: z
                    .json()
                    .parse(JSON.parse(JSON.stringify(activity))),
                }
              : { ...receipt },
          };
        } catch (cause) {
          if (isAgentChatSendError(cause)) {
            if (
              action.type === 'worktree-chat.steer_queued_message' &&
              (cause.code === 'missing_capability' ||
                cause.code === 'target_not_ready')
            )
              return {
                requestId,
                ok: false,
                error: {
                  code: 'execution_failed',
                  message:
                    'The queued message could not be steered. It remains in the queue.',
                },
              };
            return {
              requestId,
              ok: false,
              error: advisorChatActionError(cause),
            };
          }
          if (cause instanceof DiscoveryError)
            return {
              requestId,
              ok: false,
              error: { code: cause.code, message: cause.message },
            };
          return {
            requestId,
            ok: false,
            error: {
              code:
                cause instanceof ZodError
                  ? 'validation_failed'
                  : 'execution_failed',
              message: cause instanceof Error ? cause.message : String(cause),
            },
          };
        }
      }
      if (
        action.type === 'projects.send_message' ||
        action.type === 'bots.send_message' ||
        action.type === 'worktree-chat.send_message' ||
        action.type === 'standalone-chat.send_message'
      ) {
        try {
          const legacy =
            action.type === 'worktree-chat.send_message' ||
            action.type === 'standalone-chat.send_message';
          let sendAction: ChatSendAction;
          let legacySettings: AppAdvisorJson | undefined;
          // CAN-10533: a turn the person didn't start sends without opening
          // the chat, so no window reports its settings.
          let navigationHeldBack = false;
          if (legacy) {
            const owner =
              action.type === 'standalone-chat.send_message'
                ? await resolveWorkEntryForChat(action.projectId, action.chatId)
                : { entryId: action.worktreeId };
            if (!owner.entryId)
              return {
                requestId,
                ok: false,
                error: { code: 'not_found', message: 'Chat was not found.' },
              };
            const target = await resolveAuthorizedChatTarget(
              {
                projectId: action.projectId,
                taskId: owner.entryId,
                chatId: action.chatId,
              },
              { kind: 'app_advisor', chatId: destination.chatId },
            );
            if (!target.acceptsInput)
              return {
                requestId,
                ok: false,
                error: {
                  code: 'invalid_target',
                  message: 'This chat cannot receive messages.',
                },
              };
            sendAction = chatSendActionSchema.parse({
              type: 'projects.send_message',
              ...target.address,
              text: action.text,
              ...(action.type === 'worktree-chat.send_message' &&
              action.queueForSetup !== undefined
                ? { queueForSetup: action.queueForSetup }
                : {}),
              ...(action.watchers
                ? {
                    watchers: action.watchers.map(
                      ({ label, followUpInstruction, allowDuplicate }) => ({
                        ...(label !== undefined ? { label } : {}),
                        ...(followUpInstruction !== undefined
                          ? { followUpInstruction }
                          : {}),
                        ...(allowDuplicate !== undefined
                          ? { allowDuplicate }
                          : {}),
                      }),
                    ),
                  }
                : {}),
            });
            const navigation: AppAdvisorAction =
              action.type === 'worktree-chat.send_message'
                ? {
                    type: 'worktree-chat.open_tab',
                    projectId: target.address.projectId,
                    worktreeId: target.address.taskId,
                    chatId: target.address.chatId,
                  }
                : {
                    type: 'standalone-chat.switch_chat',
                    projectId: target.address.projectId,
                    chatId: target.address.chatId,
                  };
            const response = await presentAppAdvisorAction({
              action: navigation,
              requestId,
              destination,
              boundTools: await boundInterfaceTools(),
              ...(signal ? { signal } : {}),
            });
            if (!response.ok) return { ...response, requestId };
            navigationHeldBack = isPresentationDeferred(response);
            if (
              action.type === 'standalone-chat.send_message' &&
              !navigationHeldBack &&
              isRecord(response.result)
            )
              legacySettings = response.result.settings;
            if (
              action.type === 'standalone-chat.send_message' &&
              !navigationHeldBack &&
              !isRecord(legacySettings)
            )
              return {
                requestId,
                ok: false,
                error: {
                  code: 'execution_failed',
                  message:
                    'The selected chat settings could not be read; no message was sent.',
                },
              };
          } else {
            sendAction = chatSendActionSchema.parse(action);
          }
          const receipt = await dispatchAgentChatSend(sendAction, {
            caller: { kind: 'app_advisor', source: destination },
            watcherDestination: destination,
            watcherChatTurn: ADVISOR_CHAT_TURN.chatTurn,
            toolUseId: requestId,
            surfaces,
            // CAN-10290 R13: a first message into a held task is held.
            acceptsHeld: true,
          });
          if (!legacy) return { requestId, ok: true, result: { ...receipt } };
          // Legacy callers keep their old result plus inline watcher feedback;
          // a held message (never with watchers) says it was held.
          const legacyHeld: AppAdvisorJson | undefined =
            receipt.disposition === 'held' ? { ...receipt.held } : undefined;
          const inlineWatcherSetup: AppAdvisorJson | undefined =
            receipt.disposition !== 'held' && action.watchers?.length
              ? {
                  ok: true,
                  watcherReceipts: receipt.watcherReceipts.map((entry) => ({
                    ...entry,
                  })),
                }
              : undefined;
          const legacyResult = {
            ...(isRecord(legacySettings) ? legacySettings : {}),
            ...(inlineWatcherSetup ? { inlineWatcherSetup } : {}),
            ...(legacyHeld ? { held: legacyHeld } : {}),
            ...(navigationHeldBack ? presentationHeldBackNote() : {}),
          };
          return Object.keys(legacyResult).length > 0
            ? { requestId, ok: true, result: legacyResult }
            : { requestId, ok: true };
        } catch (cause) {
          if (isAgentChatSendError(cause))
            return {
              requestId,
              ok: false,
              error: advisorChatActionError(cause),
            };
          if (cause instanceof DiscoveryError)
            return {
              requestId,
              ok: false,
              error: { code: cause.code, message: cause.message },
            };
          return {
            requestId,
            ok: false,
            error: {
              code:
                cause instanceof ZodError
                  ? 'validation_failed'
                  : 'execution_failed',
              message: cause instanceof Error ? cause.message : String(cause),
            },
          };
        }
      }
      if (
        action.type === 'projects.create_task' ||
        action.type === 'projects.create_task_chat' ||
        action.type === 'bots.create_task' ||
        action.type === 'bots.create_task_chat'
      ) {
        try {
          const { dispatchAgentChatCreation } =
            await import('../agent-messaging/creation-orchestration');
          const receipt = await dispatchAgentChatCreation(action, {
            caller: { kind: 'app_advisor', source: destination },
            watcherDestination: destination,
            watcherChatTurn: ADVISOR_CHAT_TURN.chatTurn,
            toolUseId: requestId,
            surfaces,
            // CAN-9023: the canonical receipt names its scope, so the
            // Orchestrator's own Task may open beside its Primary.
            ownTaskPrimaryTab: true,
          });
          return { requestId, ok: true, result: { ...receipt } };
        } catch (cause) {
          if (isAgentChatSendError(cause))
            return {
              requestId,
              ok: false,
              error: advisorChatActionError(cause),
            };
          return {
            requestId,
            ok: false,
            error: {
              code:
                cause instanceof ZodError
                  ? 'validation_failed'
                  : 'execution_failed',
              message: cause instanceof Error ? cause.message : String(cause),
            },
          };
        }
      }
      if (
        action.type === 'standalone-chat.create_chat' ||
        (action.type === 'worktree-chat.open_tab' && !action.chatId)
      ) {
        const { dispatchLegacyChatCreation } =
          await import('./creation-adapters');
        return dispatchLegacyChatCreation(action, {
          destination,
          surfaces,
          boundTools: await boundInterfaceTools(),
          requestId,
          ...(expectedUiRevision !== undefined ? { expectedUiRevision } : {}),
          ...(signal ? { signal } : {}),
        });
      }
      if (isAdvisorChatAction(action)) {
        const result = await dispatchAdvisorChatAction(
          action,
          destination,
          surfaces,
          requestId,
        );
        return { ...result, requestId };
      }
      if (
        action.type === 'worktree.list_scripts' ||
        action.type === 'worktree.run_script'
      ) {
        // Script runs are main-process work: dispatch them with the requested
        // worktree through the same handler worktree chats use, rather than
        // through the renderer. The handler rejects Cowork and assistant
        // sentinel targets. Deferred like the browser dispatcher above.
        const { projectId, worktreeId, ...scriptAction } = action;
        const { dispatchWorktreeAction } =
          await import('../canopy-tools/worktree-actions');
        const result = await dispatchWorktreeAction(
          { action: scriptAction },
          {
            projectId,
            worktreeId,
            chatId: destination.chatId,
            // Script actions resolve paths from the target ids; cwd is unused.
            cwd: getAppAdvisorHomeDir(),
            executionScope: 'worktree',
            // The Scripts section that shows the run lives in the main window.
            getWindow: surfaces.getMainWindow,
            interfacePort: windowAgentInterfacePort(surfaces.getMainWindow),
            ...(signal ? { signal } : {}),
          },
        );
        return { ...result, requestId };
      }
      if (isAdvisorChatSettingAction(action)) {
        // CAN-5999 part 2: model, thinking, plan and speed changes through
        // core.chat.update. A change its guard sends to the window is
        // applied there through the main window's lease, never headless.
        const { mainAdvisorChatSettingsHost } =
          await import('./advisor-chat-settings-host');
        return dispatchAdvisorChatSetting(
          action,
          mainAdvisorChatSettingsHost({
            chatId: destination.chatId,
            readPipelineAssistantContext: async () =>
              (await runtime.requestUiState(signal)).pipelineAssistantContext,
            readUiState: async () => {
              const envelope = await runtime.requestUiState(signal);
              return envelope.revision === 0 ? null : envelope.snapshot;
            },
            ...(signal ? { signal } : {}),
            getMainWindow: surfaces.getMainWindow,
            hasPresentationLease: async () =>
              (await boundInterfaceTools()).includes('ui.app_advisor.present'),
            presentInMainWindow: async (settingAction) =>
              presentAppAdvisorAction({
                action: settingAction,
                requestId: `${requestId}:present`,
                destination,
                boundTools: await boundInterfaceTools(),
                guarded: true,
                ...(signal ? { signal } : {}),
              }),
          }),
          {
            requestId,
            idempotencyKey: `app-advisor-action:${destination.chatId}:${requestId}:settings`,
          },
        );
      }
      if (isAdvisorChatReadAction(action)) {
        // CAN-5999: chat history, tab, plugin, Cowork project and workspace
        // item reads in main. A target the action leaves out comes from the
        // main window's UI state through its lease, never a cached one.
        const { mainAdvisorChatReadHost } =
          await import('./advisor-chat-read-host');
        return dispatchAdvisorChatRead(
          action,
          mainAdvisorChatReadHost({
            chatId: destination.chatId,
            readPipelineAssistantContext: async () =>
              (await runtime.requestUiState(signal)).pipelineAssistantContext,
            readUiState: async () => {
              const envelope = await runtime.requestUiState(signal);
              // Revision 0 is the fallback state: no window answered.
              return envelope.revision === 0 ? null : envelope.snapshot;
            },
          }),
          requestId,
        );
      }
      if (isAdvisorWorkspaceAction(action)) {
        // CAN-5998: project, organization project, sidebar group and
        // tracked-plan reads and the sidebar group writes, from main's own
        // owners on the action's target.
        const { mainAdvisorWorkspaceActionHost } =
          await import('./advisor-workspace-action-host');
        return dispatchAdvisorWorkspaceAction(
          action,
          mainAdvisorWorkspaceActionHost({
            chatId: destination.chatId,
            projectId: destination.projectId,
          }),
          requestId,
        );
      }
      if (isAdvisorWorktreeAction(action)) {
        // CAN-5997: worktree settings, creation and fix-chat starts in main
        // on the action's target; selecting the worktree is a best-effort
        // presentation through the main window's lease.
        const { mainAdvisorWorktreeActionHost } =
          await import('./advisor-worktree-action-host');
        const host = mainAdvisorWorktreeActionHost({
          // CAN-8697: the trusted destination names the creating Bot.
          chatProjectId: destination.projectId,
          // CAN-10546: a fix chat a background turn starts is not activated.
          activateFixChatTab: () => botTurnMayMovePerson(destination),
          getMainWindow: surfaces.getMainWindow,
          selectWorktree: async (projectId, worktreeId) => {
            try {
              await presentAppAdvisorAction({
                action: { type: 'worktree.select', projectId, worktreeId },
                requestId: `${requestId}:select`,
                destination,
                boundTools: await boundInterfaceTools(),
                ...(signal ? { signal } : {}),
              });
            } catch {
              // Selecting is presentation (held back for a turn the person
              // didn't start, CAN-10533); the action's result never depends on it.
            }
          },
        });
        return dispatchAdvisorWorktreeAction(action, host, {
          requestId,
          keyFor: (step) =>
            `app-advisor-action:${destination.chatId}:${requestId}:${step}`,
        });
      }
      if (action.type === 'worktree.set_base_branch') {
        // CAN-6024: the main base-branch flow worktree chats' SetBaseBranch
        // uses, on the requested worktree; an open PR's choice is asked in
        // this chat unless it has Full access (CAN-7222).
        const { setWorktreeBaseBranchForAgent } =
          await import('../canopy-tools/set-base-branch-runtime');
        return setWorktreeBaseBranchForAgent({
          target: {
            projectId: action.projectId,
            worktreeId: action.worktreeId,
          },
          chatId: destination.chatId,
          approvalChat: {
            projectId: destination.projectId,
            worktreeId: destination.worktreeId,
            chatId: destination.chatId,
          },
          baseBranch: action.baseBranch,
          ...(action.repoId ? { repoId: action.repoId } : {}),
          requestUserAnswers: (questions) =>
            runtime.requestUserAnswers(
              questions,
              signal ? { signal } : undefined,
            ),
          toolUseId: requestId,
          ...(signal ? { signal } : {}),
        });
      }
      if (
        action.type === 'hook.pause' ||
        action.type === 'hook.resume' ||
        action.type === 'tracked-plan.import'
      ) {
        // CAN-5829: the main handlers worktree chats use, on the requested
        // worktree, instead of the renderer. Deferred like the dispatchers
        // above.
        const { projectId, worktreeId, ...worktreeAction } = action;
        const [{ isCoworkWorkspace }, { dispatchWorktreeAction }] =
          await Promise.all([
            import('../lib/workspace-registry'),
            import('../canopy-tools/worktree-actions'),
          ]);
        if (
          action.type !== 'tracked-plan.import' &&
          isCoworkWorkspace(projectId)
        )
          return {
            requestId,
            ok: false,
            error: {
              code: 'unsupported_action',
              message: `Project ${projectId} is a cowork project and has no git worktrees.`,
            },
          };
        try {
          const result = await dispatchWorktreeAction(
            { action: worktreeAction },
            {
              projectId,
              worktreeId,
              chatId: destination.chatId,
              cwd: getAppAdvisorHomeDir(),
              executionScope: 'worktree',
              planInitiationSource: 'app_advisor',
              getWindow: surfaces.getMainWindow,
              interfacePort: windowAgentInterfacePort(surfaces.getMainWindow),
              ...(signal ? { signal } : {}),
            },
          );
          return { ...result, requestId };
        } catch (cause) {
          return {
            requestId,
            ok: false,
            error: {
              code: 'execution_failed',
              message: cause instanceof Error ? cause.message : String(cause),
            },
          };
        }
      }
      if (action.type === 'workspace.find_repository_owner') {
        // The Add project dialog's create-time nudge, read-only, answered in
        // main (CAN-3592). The lookup itself answers `none` for no match,
        // ambiguity, a missing flag or capability, any error and its time
        // box; the try/catch only keeps a lookup bug (reject or throw) from
        // reaching the model as a tool error. Deferred like the dispatchers
        // above. The abort signal is unused: the lookup has its own time box.
        const request: OrgRepositoryOwnerRequest =
          action.path !== undefined
            ? { path: action.path }
            : { remoteUrl: action.remoteUrl };
        let result: OrgRepositoryOwnerLookup = { kind: 'none' };
        try {
          const { getOrgRepositoryOwnerLookup } =
            await import('../lib/org-repository-owner');
          result = await getOrgRepositoryOwnerLookup().find(request);
        } catch (error) {
          // Fail open; the model sees `none`, never the failure.
          logMainProcessWarn(
            '[app-advisor] Repository owner lookup failed',
            error,
          );
        }
        // Copy the protocol DTO into a plain JSON object for the tool result.
        return { requestId, ok: true, result: { ...result } };
      }
      const inlineWatchers = getInlineWatchers(action);
      let rendererAction = inlineWatchers
        ? stripInlineWatchers(action)
        : action;
      const createWithInlineWatchers =
        action.type === 'automation.create' && inlineWatchers?.length
          ? action
          : null;
      const requestedCreateEnabled =
        createWithInlineWatchers?.input.enabled !== false;
      if (createWithInlineWatchers) {
        rendererAction = {
          type: 'automation.create',
          input: { ...createWithInlineWatchers.input, enabled: false },
        };
      }
      // automation.run_now reports the run to watchers before the action
      // returns, so its inline watchers must be armed BEFORE the dispatch —
      // and the two must stay atomic: if arming fails, do not run the
      // automation unwatched. Watchers match the automation's next run, not
      // this specific run: a scheduled run completing inside the
      // arm→dispatch window can consume the watcher first (see
      // handleAutomationRunEvent).
      let preArmedRunNow: Extract<
        SetupAppAdvisorWatchersResult,
        { ok: true }
      > | null = null;
      if (inlineWatchers && action.type === 'automation.run_now') {
        if (await refusesAutomationTurnScheduleMutation(destination))
          return {
            requestId,
            ok: false,
            error: AUTOMATION_TURN_SCHEDULE_ERROR,
          };
        const setup = await runtime.setupWatchers(
          {
            watchers: inlineWatchers.map((watcher) => ({
              trigger: 'automation_run',
              target: { kind: 'automation', automationId: action.id },
              ...(watcher.label ? { label: watcher.label } : {}),
              ...(watcher.followUpInstruction
                ? { followUpInstruction: watcher.followUpInstruction }
                : {}),
              ...(watcher.allowDuplicate !== undefined
                ? { allowDuplicate: watcher.allowDuplicate }
                : {}),
            })),
          },
          { toolUseId: requestId },
        );
        if (!setup.ok) {
          return {
            requestId,
            ok: false,
            error: {
              code: 'execution_failed',
              message: `Inline watcher setup failed, so the schedule was not run: ${setup.error}`,
            },
          };
        }
        preArmedRunNow = setup;
      }
      // CAN-10162 C1c: a send the renderer makes for this call carries the
      // calling turn's Bots, read now from durable chat state.
      const botModeOrigins = await (
        await import('../bots/bot-mode-origins')
      ).routedSendBotModeOrigins(rendererAction, destination);
      const rendererRequest: AppAdvisorRendererToolRequest = {
        kind: 'dispatch_action',
        requestId,
        action: rendererAction,
        originWorktreeId: destination.worktreeId,
        originProjectId: destination.projectId,
        expectedUiRevision,
        ...(expectedWorkflowAssistantRoute
          ? { expectedWorkflowAssistantRoute }
          : {}),
        originChatTabId: destination.chatId,
        ...(botModeOrigins === undefined ? {} : { botModeOrigins }),
        // CAN-10546: a write from a turn the person didn't start keeps their
        // selection; the one place main marks it, never from the action.
        ...rendererWritePresentationFields(destination),
      };
      const actionSurfaces = mainWindowOnlyToolSurfaces(surfaces.getMainWindow);
      const dispatchAutomation = async (
        resourceAction: AppAdvisorAction,
        /** Host-only: this create's own enable after its inline watchers. */
        hostFollowUp = false,
      ): Promise<AppAdvisorActionResponse> => {
        const {
          appAdvisorAutomationRuntime,
          dispatchAgentResourceAction,
          isAgentResourceAction,
        } = await import('../canopy-tools/resource-actions');
        if (!isAgentResourceAction(resourceAction)) {
          if (appAdvisorActionDisposition(resourceAction.type)?.kind === 'core')
            return {
              requestId,
              ok: false,
              error: {
                code: 'unsupported_action',
                message: APP_ADVISOR_ACTION_TEXTS.coreReachedRenderer(
                  resourceAction.type,
                ),
              },
            };
          return requestAppAdvisorRendererTool(
            { ...rendererRequest, action: resourceAction },
            actionSurfaces,
            signal ? { signal } : undefined,
          );
        }
        return dispatchAgentResourceAction(resourceAction, {
          ...appAdvisorAutomationRuntime(destination, surfaces.getMainWindow),
          ...(signal ? { signal } : {}),
          ...(hostFollowUp
            ? { scheduleChange: { hostFollowUp: true as const } }
            : {}),
        });
      };
      // CAN-9548: a Bot's Share dialog opens only for the person at this
      // computer. An Orchestrator chat driven from another computer would
      // send it to that controller's window, which can't read or share this
      // computer's Bots.
      if (
        action.type === 'sharing.open_dialog' &&
        action.target.kind === 'bot' &&
        routeRendererToolRequest(rendererRequest) !== null
      )
        return {
          requestId,
          ok: false,
          error: {
            code: 'surface_unavailable',
            message: BOT_SHARE_NEEDS_THIS_COMPUTER,
          },
        };
      if (
        !action.type.startsWith('automation.') &&
        appAdvisorActionDisposition(action.type)?.kind === 'core' &&
        !(action.type === 'worktree-chat.open_tab' && action.chatId)
      )
        return {
          requestId,
          ok: false,
          error: {
            code: 'unsupported_action',
            message: APP_ADVISOR_ACTION_TEXTS.coreReachedRenderer(action.type),
          },
        };
      const relayedResponse = action.type.startsWith('automation.')
        ? await dispatchAutomation(rendererAction)
        : signal || onLateResponse
          ? await requestAppAdvisorRendererTool(
              rendererRequest,
              actionSurfaces,
              { signal, onLateResponse },
            )
          : await requestAppAdvisorRendererTool(
              rendererRequest,
              actionSurfaces,
            );
      // CAN-10391: the window creates the worktree; main names it, from its
      // own copy of the action, once the answer names the worktree.
      const rawResponse: typeof relayedResponse =
        (action.type === 'worktree.create_from' ||
          action.type === 'worktree.create_from_link') &&
        action.title !== undefined
          ? {
              ...relayedResponse,
              result: await applyAgentWorktreeTitle(
                action.title,
                relayedResponse.result,
                // Loaded inside the write, so a failure only skips the name.
                async (request) =>
                  (await import('./advisor-worktree-action-host'))
                    .mainAdvisorWorktreeActionHost({
                      getMainWindow: surfaces.getMainWindow,
                      // Naming never selects; selection stays the window's.
                      selectWorktree: async () => {},
                    })
                    .updateWorktree(request),
                `app-advisor-action:${destination.chatId}:${requestId}:title`,
              ),
            }
          : relayedResponse;
      const actionReceipts = rawResponse.ok
        ? agentArtifactsForActionResult(action, rawResponse.result)
        : [];
      const response =
        actionReceipts.length > 0 &&
        rawResponse.ok &&
        rawResponse.result &&
        typeof rawResponse.result === 'object' &&
        !Array.isArray(rawResponse.result)
          ? withAgentArtifacts(
              { ...rawResponse, ok: true as const, result: rawResponse.result },
              actionReceipts,
            )
          : rawResponse;
      const actionResponse = {
        requestId,
        ok: response.ok,
        result:
          action.type === 'sharing.open_dialog' && response.ok
            ? {
                message:
                  'Share dialog requested; the user confirms in the app.',
              }
            : response.result,
        error: response.error,
        uiState: response.uiState,
      };
      if (preArmedRunNow) {
        if (!response.ok) {
          // The run never dispatched; remove the pre-armed watchers so they
          // do not linger waiting on a future unrelated run. Best-effort —
          // a lingering automation watcher is inert until the automation
          // actually runs.
          const createdIds = preArmedRunNow.results.flatMap((entry) =>
            entry.status === 'created' ? [entry.watcher.id] : [],
          );
          if (createdIds.length > 0) {
            await getAppAdvisorWatcherService()
              .deleteAgentWatchers({ watcherIds: createdIds }, destination)
              .catch(() => undefined);
          }
          return actionResponse;
        }
        const inlineWatcherSetup: AppAdvisorJson = {
          ok: true,
          results: preArmedRunNow.results.map((entry) => ({
            status: entry.status,
            watcher: {
              id: entry.watcher.id,
              trigger: entry.watcher.trigger,
              status: entry.watcher.status,
              label: entry.watcher.label,
              targetKind: entry.watcher.target.kind,
            },
          })),
        };
        return {
          ...actionResponse,
          result: {
            ...(isRecord(actionResponse.result) ? actionResponse.result : {}),
            inlineWatcherSetup,
          } satisfies Record<string, AppAdvisorJson>,
        };
      }
      if (response.ok && inlineWatchers && inlineWatchers.length > 0) {
        const target = buildInlineWatcherTarget(action, response.result);
        const setup = target
          ? await runtime.setupWatchers(
              {
                watchers: inlineWatchers.map((watcher) => ({
                  trigger: triggerForInlineWatcherTarget(target),
                  target,
                  ...(watcher.label ? { label: watcher.label } : {}),
                  ...(watcher.followUpInstruction
                    ? { followUpInstruction: watcher.followUpInstruction }
                    : {}),
                  ...(watcher.allowDuplicate !== undefined
                    ? { allowDuplicate: watcher.allowDuplicate }
                    : {}),
                })),
              },
              { toolUseId: requestId },
            )
          : {
              ok: false as const,
              error: `The action completed, but ${BRAND.displayName} could not determine which target to watch.`,
            };
        let result = actionResponse.result;
        if (
          action.type === 'automation.create' &&
          target?.kind === 'automation' &&
          setup.ok &&
          requestedCreateEnabled
        ) {
          // The person allowed this create, turned on, before it was saved.
          const enableResponse = await dispatchAutomation(
            {
              type: 'automation.update',
              id: target.automationId,
              patch: { enabled: true },
            },
            true,
          );
          if (!enableResponse.ok) {
            return {
              requestId,
              ok: false,
              result: actionResponse.result,
              error:
                enableResponse.error ??
                ({
                  code: 'execution_failed',
                  message:
                    'Schedule watcher was armed, but the schedule could not be enabled.',
                } as const),
            };
          }
          result = enableResponse.result;
        }
        return {
          ...actionResponse,
          result: {
            ...(isRecord(result) ? result : {}),
            inlineWatcherSetup: setup as unknown as AppAdvisorJson,
          } satisfies Record<string, AppAdvisorJson>,
        };
      }
      return actionResponse;
    },

    async authorizeForcedMcpRemoval(request, toolContext) {
      const getWindow = (): BrowserWindow | null => {
        const window =
          surfaces.getAppAdvisorWindow() ?? surfaces.getMainWindow();
        return window && !window.isDestroyed() ? window : null;
      };
      if (!getWindow() || toolContext?.signal?.aborted) return false;
      const approval = createApprovalSession({
        sessionKey: `app-advisor-mcp-evidence-remove-${randomUUID()}`,
        projectId: destination.projectId,
        worktreeId: destination.worktreeId,
        chatId: destination.chatId,
        ...ADVISOR_CHAT_TURN,
        provider: context?.providerType ?? 'claude',
        workspaceRoot: getDataDir(),
        mode: 'ask',
        sessionRules: [],
        getWindow,
      });
      const cancel = (): void => approval.dispose();
      toolContext?.signal?.addEventListener('abort', cancel, { once: true });
      try {
        if (toolContext?.signal?.aborted) return false;
        const outcome = await approval.check(
          { kind: 'tool', toolName: 'installed_items.force_mcp_removal' },
          {
            title: 'Remove device MCP server and keep evidence',
            description: request.finishUninstall
              ? 'Resume this exact saved device removal and reconcile its saved workspace and chat references. Account connections are never removed.'
              : 'Preserve this exact device server as private evidence, clear its sign-ins and remove only its own index row. A damaged index remains unresolved.',
            details: {
              kind: 'tool',
              toolName: 'installed_items.force_mcp_removal',
              inputSummary: JSON.stringify(request),
            },
            toolUseId: toolContext?.toolUseId,
          },
        );
        return outcome.decision === 'allow' && !toolContext?.signal?.aborted;
      } catch {
        return false;
      } finally {
        toolContext?.signal?.removeEventListener('abort', cancel);
        approval.dispose();
      }
    },

    async authorizeInstalledItemUninstall(request, toolContext) {
      const approval = createApprovalSession({
        sessionKey: `app-advisor-uninstall-${randomUUID()}`,
        projectId: destination.projectId,
        worktreeId: destination.worktreeId,
        chatId: destination.chatId,
        ...ADVISOR_CHAT_TURN,
        provider: context?.providerType ?? 'claude',
        workspaceRoot: getDataDir(),
        mode: context?.approvalMode ?? 'ask',
        sessionRules: context?.sessionApprovalRules ?? [],
        getWindow: () =>
          surfaces.getAppAdvisorWindow() ?? surfaces.getMainWindow(),
      });
      const cancel = (): void => approval.dispose();
      toolContext?.signal?.addEventListener('abort', cancel, { once: true });
      try {
        if (toolContext?.signal?.aborted) return false;
        const outcome = await approval.check(
          installedItemUninstallCheck(request),
          installedItemUninstallApproval(request, toolContext?.toolUseId),
        );
        return outcome.decision === 'allow' && !toolContext?.signal?.aborted;
      } finally {
        toolContext?.signal?.removeEventListener('abort', cancel);
        approval.dispose();
      }
    },
    getPipelineDebugContext: (executionId: string) =>
      getPipelineFailureDebugContext(executionId),

    searchWatchers: async (input: SearchAppAdvisorWatchersInput) => {
      if (
        input.targetBotId === undefined &&
        typeof input.targetProjectId === 'string' &&
        typeof input.targetTaskId === 'string'
      ) {
        input = await canonicalWorktreeFields(
          input,
          [['targetTaskId', 'targetProjectId']],
          caller,
        );
      }
      const service = getAppAdvisorWatcherService();
      const result = await service.search(input, destination);
      if (input.includeActive === false)
        return {
          catalog: result.catalog,
          activeWatchers: [],
          activeReturned: 0,
          activeTotalMatches: 0,
        };
      const projected = await service.projectCanonicalChatWatchers({
        destination,
        recipient: { kind: 'root' },
      });
      // C projects both spellings with current access. Never publish the raw
      // chat rows (including target-derived labels) alongside that projection.
      const page = pageActiveWatchers(
        [
          ...result.activeWatchers.filter(
            (watcher) =>
              !isCanonicalChatWatcherTrigger(watcher.trigger) &&
              watcher.trigger !== 'worktree_chat_completion' &&
              watcher.trigger !== 'standalone_chat_completion' &&
              watcher.trigger !== 'worktree_new_chat_started' &&
              watcher.trigger !== 'standalone_new_chat_started',
          ),
          ...projected,
        ],
        input,
      );
      if (!page.ok) return page;
      return {
        catalog: result.catalog,
        activeWatchers: page.activeWatchers,
        activeReturned: page.activeReturned,
        activeTotalMatches: page.activeTotalMatches,
        ...(page.activeNextCursor
          ? { activeNextCursor: page.activeNextCursor }
          : {}),
      };
    },
    scheduleWakeup: (input, context) =>
      getAppAdvisorWatcherService().createLocalWatcher(
        {
          kind: 'scheduled_wakeup',
          delaySeconds: input.delaySeconds,
          scheduledFor: '',
        },
        destination,
        context?.toolUseId ?? randomUUID(),
        ADVISOR_CHAT_TURN,
        input.followUpInstruction,
      ),
    watchCommand: async (input, toolContext) => {
      const target = await resolveWorktreeToolTarget(
        undefined,
        undefined,
        runtime,
        destination.chatId,
      );
      if ('error' in target)
        throw new DiscoveryError(
          'unsupported_action',
          NO_COMMAND_FOLDER_REFUSAL,
        );
      const cwd = resolveWorktreeCwd(target.projectId, target.worktreeId);
      const executionScope =
        await getAppAdvisorWatcherService().captureLocalExecutionScope({
          projectId: target.projectId,
          worktreeId: target.worktreeId,
        });
      const approval = createApprovalSession({
        sessionKey: `app-advisor-watch-command-${randomUUID()}`,
        projectId: destination.projectId,
        policyProjectId: target.projectId,
        worktreeId: destination.worktreeId,
        chatId: destination.chatId,
        ...ADVISOR_CHAT_TURN,
        provider: context?.providerType ?? 'claude',
        workspaceRoot: cwd,
        mode: context?.approvalMode ?? 'ask',
        sessionRules: context?.sessionApprovalRules ?? [],
        getWindow: () =>
          surfaces.getAppAdvisorWindow() ?? surfaces.getMainWindow(),
      });
      const onAbort = (): void => approval.invalidatePending?.();
      toolContext?.signal?.throwIfAborted();
      toolContext?.signal?.addEventListener('abort', onAbort, { once: true });
      try {
        const outcome = await approval.check(
          { kind: 'command', command: input.command, cwd },
          {
            title: 'Watch this command?',
            description: `In ${cwd}; up to ${input.maxAttempts} attempts, ${input.intervalSeconds} seconds between attempts, 60-second timeout each.`,
            details: { kind: 'command', command: input.command },
            toolUseId: toolContext?.toolUseId,
          },
        );
        toolContext?.signal?.throwIfAborted();
        if (outcome.decision !== 'allow')
          throw new Error('WatchCommand registration was denied.');
      } finally {
        toolContext?.signal?.removeEventListener('abort', onAbort);
        approval.dispose();
      }
      return getAppAdvisorWatcherService().createLocalWatcher(
        {
          kind: 'command_watch',
          command: input.command,
          intervalSeconds: input.intervalSeconds,
          maxAttempts: input.maxAttempts,
          cwd,
        },
        destination,
        toolContext?.toolUseId ?? randomUUID(),
        ADVISOR_CHAT_TURN,
        input.followUpInstruction,
        executionScope,
      );
    },

    setupCanonicalChatWatchers: (input, context) =>
      getAppAdvisorWatcherService().setupCanonicalChatWatchers({
        watchers: input.watchers,
        destination,
        recipient: { kind: 'root' },
        ...(context?.toolUseId
          ? { createdByToolUseId: context.toolUseId }
          : {}),
        ...ADVISOR_CHAT_TURN,
      }),

    setupWatchers: (
      input: SetupAppAdvisorWatchersInput,
      context?: { toolUseId?: string },
    ) =>
      getAppAdvisorWatcherService().setup(input, destination, {
        ...context,
        armedByAgentTurn: ADVISOR_CHAT_TURN,
      }),

    watchGitHubItems: async (
      input: WatchGitHubItemsInput,
      context?: { toolUseId?: string },
    ) => {
      const cached = getCachedAppAdvisorUiStateForChat(destination.chatId);
      const selected =
        (cached ? resolveSnapshotWorktree(cached) : null) ??
        resolveSnapshotWorktree(await runtime.requestUiState());
      const repositoryCandidates =
        selected && !isBotProjectId(selected.projectId)
          ? await resolveGitHubRepositoryCandidates(selected)
          : [];
      return getAppAdvisorWatcherService().watchGitHubItems(
        input,
        destination,
        { ...context, ...ADVISOR_CHAT_TURN, repositoryCandidates },
      );
    },

    loadPipelineYaml: async ({
      projectId,
      worktreeId,
      ...request
    }: AppAdvisorPipelineYamlInput) => {
      const target = await resolveWorktreeToolTarget(
        projectId,
        worktreeId,
        runtime,
        destination.chatId,
      );
      if ('error' in target) {
        return unavailablePipelineYaml(target.error);
      }
      return loadWorktreePipelineYaml({
        projectId: target.projectId,
        worktreeId: target.worktreeId,
        ...request,
      });
    },

    loadScriptOutput: async ({
      projectId,
      worktreeId,
      scriptId,
      repo,
      maxLines,
    }: AppAdvisorScriptOutputInput) => {
      const target = await resolveWorktreeToolTarget(
        projectId,
        worktreeId,
        runtime,
        destination.chatId,
      );
      if ('error' in target) {
        return unavailableScriptOutput(target.error);
      }

      return loadWorktreeScriptOutput({
        projectId: target.projectId,
        worktreeId: target.worktreeId,
        scriptId,
        repo,
        maxLines,
      });
    },
  };

  return runtime;
}
