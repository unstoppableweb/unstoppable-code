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
import {
  type CanonicalChatWatcherProjection,
  type CanonicalChatWatcherSetupInput,
  type CanonicalChatWatcherSetupResult,
} from '@canopy/desktop-shared/lib/chat-watcher-contracts';
import {
  agentArtifactsForActionResult,
  withAgentArtifacts,
} from '@canopy/desktop-shared/lib/agent-artifacts';
import { BOT_SHARE_NEEDS_THIS_COMPUTER } from '@canopy/desktop-shared/lib/sharing-action-schema';
import { isDelegationReadAction } from './delegation-read-action';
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
  type ResumeBotWork,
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
import { chatStateConstructionRefusal } from '../services/chat-state-construction-gate';
import {
  commitChatTurnPause,
  type ChatTurnPause,
} from '../canopy-runtime/daemon-chat-ingest-route';
import { recordRemoteChatAnswer } from '../canopy-runtime/daemon-chat-remote-answer-route';
import { getPipelineFailureDebugContext } from '../services/pipelines-service';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { getExecutionObservabilityIngest } from '../observability/ingest';
import { searchAdvisorWatchers } from './advisor-watcher-tools';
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
import { hideQuestionsForDaemonTurn } from '../approvals/daemon-turn-requests';
import {
  installedItemUninstallApproval,
  installedItemUninstallCheck,
} from '../installed-items/installed-item-approval';
import {
  advisorChatActionError,
  dispatchAdvisorChatAction,
  isAdvisorChatAction,
} from './advisor-chat-actions';

const ADVISOR_CHAT_TURN = { chatTurn: true } as const;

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
  'browser.read_elements': [['worktreeId', 'projectId']],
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
  requestUserAnswers(
    questions: McpQuestion[],
    options?: { toolUseId?: string; signal?: AbortSignal },
    resumeWork?: ResumeBotWork,
  ): Promise<McpQuestionAnswer[]>;
  watcherDestination: AppAdvisorWatcherDestination;
  startForkedAgent?(
    followUpInstruction: string,
    signal?: AbortSignal,
  ): Promise<unknown>;
  requestUiState(signal?: AbortSignal): Promise<AppAdvisorUiStateWithRouting>;
  readonly appAdvisorSurfaces: AppAdvisorToolRuntimeSurfaces;
  rememberInterfaceTools(tools: readonly InterfaceToolName[]): void;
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

const refuseMainChatWrite = (): Promise<never> =>
  Promise.reject(chatStateConstructionRefusal());

const commitQuestionPause = (pause: ChatTurnPause): Promise<void> =>
  commitChatTurnPause(pause, refuseMainChatWrite);

export function createAppAdvisorToolRuntime(
  surfaces: AppAdvisorToolRuntimeSurfaces,
  destination: AppAdvisorWatcherDestination,
  context?: {
    providerType?: AgentProviderType;
    approvalMode?: ApprovalMode;
    sessionApprovalRules?: ApprovalRule[];
    pluginSelections?: ChatTabPluginSelections;
    deferredToolsAllowed?: boolean;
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
  const ownBotProjectId = isBotProjectId(destination.projectId)
    ? destination.projectId
    : APP_ADVISOR_PROJECT_ID;
  const ownFileTarget = (): ShowFilesWorkspaceTarget => ({
    projectId: ownBotProjectId,
    worktreeId: destination.worktreeId,
  });
  const runtime: AppAdvisorToolRuntime = {
    watcherDestination: destination,
    worktreeWatcherRuntime: { ...destination, ...ADVISOR_CHAT_TURN },
    settingsWindow: () => surfaces.getMainWindow(),
    appAdvisorPipelineWindow: surfaces.getMainWindow,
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
              (destination.projectId === APP_ADVISOR_PROJECT_ID &&
                destination.worktreeId === APP_ADVISOR_WORKTREE_ID)
            ) {
              throw new Error(
                'Starting an Orchestrator fork requires a Work Entry chat.',
              );
            }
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

    requestUserAnswers: async (asked, options, resumeWork) => {
      const { questions, answered } = await hideQuestionsForDaemonTurn(
        destination,
        asked,
      );
      const answers: McpQuestionAnswer[] = [];
      const presentationFieldsAtAsk = questionPresentationFields(destination);
      for (const question of questions) {
        const requestId = randomUUID();
        const pause = {
          projectId: destination.projectId,
          worktreeId: destination.worktreeId,
          chatId: destination.chatId,
          ownerKind: 'question',
          ownerId: requestId,
        } as const;
        let response: Awaited<ReturnType<typeof requestAppAdvisorRendererTool>>;
        try {
          try {
            await commitQuestionPause({ ...pause, type: 'PauseOpened' });
          } catch {
            throw new Error('ask_user_persistence_failed');
          }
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
                chatId: destination.chatId,
                originWorktreeId: destination.worktreeId,
                ...(isBotProjectId(destination.projectId)
                  ? { originProjectId: destination.projectId }
                  : {}),
                ...presentationFieldsAtAsk,
              },
              surfaces,
              {
                ...(options?.signal ? { signal: options.signal } : {}),
                ...(resumeWork ? { resumeWork } : {}),
              },
            );
          } finally {
            ingest.resumeChatTurn(
              destination.projectId,
              destination.worktreeId,
              destination.chatId,
            );
          }
        } finally {
          await commitQuestionPause({ ...pause, type: 'PauseClosed' }).catch(
            (error: unknown) => {
              logMainProcessWarn(
                '[app-advisor] question pause could not be closed',
                error,
              );
            },
          );
        }
        const answeredBy = takeAppAdvisorAnswerProvenance(requestId);
        if (takeAppAdvisorRemoteAnswer(requestId) && response.ok)
          await recordRemoteChatAnswer(
            destination,
            requestId,
            refuseMainChatWrite,
          );
        if (!response.ok || !response.answer) {
          if (response.error?.code === 'timeout') {
            throw new Error('ask_user_timeout');
          }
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
      return answered(answers);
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
          origin: {
            projectId: ownBotProjectId,
            worktreeId: destination.worktreeId,
            chatTabId: destination.chatId,
          },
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
        action.type === 'pipeline.execution_resume' ||
        action.type === 'pipeline.execution_retry' ||
        action.type === 'pipeline.execution_retry_matrix_job'
      ) {
        const { noteTurnContinuesRun } =
          await import('../pipelines/browser-step-remote-runs');
        await noteTurnContinuesRun(action.executionId, destination);
      }
      if (
        action.type === 'chat.history.search' ||
        action.type === 'chat.history.excerpt'
      ) {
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
            mayOpenExternal: () => botTurnMayMovePerson(destination),
            chatId: destination.chatId,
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
        if (
          action.type === 'canopy_cloud.start_oauth_login' &&
          !botTurnMayMovePerson(destination)
        )
          return backgroundTurnNeedsPersonResponse(requestId);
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
          turnChat: destination,
          readTabs: (projectId, worktreeId) =>
            reads.readTabs(projectId, worktreeId),
          sendToChat: async (target, text) => {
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
        const result = await dispatchBotAction(
          action,
          { kind: 'app_advisor', chatId: destination.chatId },
          destination,
        );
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
        action.type === 'bots.decision.list' ||
        action.type === 'bots.decision.open' ||
        action.type === 'bots.decision.update' ||
        action.type === 'bots.decision.withdraw' ||
        action.type === 'bots.decision.replace'
      ) {
        const { dispatchBotDecisionAction } =
          await import('../project-discovery/bots/decisions');
        const result = await dispatchBotDecisionAction(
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
        action.type === 'projects.get_last_user_message' ||
        action.type === 'projects.get_last_agent_response' ||
        action.type === 'projects.read_history'
      ) {
        const { dispatchProjectReadAction } =
          await import('../project-discovery/reads');
        const result = await dispatchProjectReadAction(
          action,
          { kind: 'app_advisor', chatId: destination.chatId },
          destination,
        );
        return { ...result, requestId };
      }
      if (
        action.type === 'projects.list' ||
        action.type === 'projects.list_tasks' ||
        action.type === 'projects.list_task_chats'
      ) {
        const { dispatchProjectDiscoveryAction } =
          await import('../project-discovery');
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
                    cause.code === 'missing_capability'
                      ? 'The queued message could not be steered. It remains in the queue.'
                      : cause.message,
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
            acceptsHeld: true,
          });
          if (!legacy) return { requestId, ok: true, result: { ...receipt } };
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
        const { projectId, worktreeId, ...scriptAction } = action;
        const { dispatchWorktreeAction } =
          await import('../canopy-tools/worktree-actions');
        const result = await dispatchWorktreeAction(
          { action: scriptAction },
          {
            projectId,
            worktreeId,
            chatId: destination.chatId,
            cwd: getAppAdvisorHomeDir(),
            executionScope: 'worktree',
            getWindow: surfaces.getMainWindow,
            interfacePort: windowAgentInterfacePort(surfaces.getMainWindow),
            ...(signal ? { signal } : {}),
          },
        );
        return { ...result, requestId };
      }
      if (isAdvisorChatSettingAction(action)) {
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
              return envelope.revision === 0 ? null : envelope.snapshot;
            },
          }),
          requestId,
        );
      }
      if (isAdvisorWorkspaceAction(action)) {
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
        const { mainAdvisorWorktreeActionHost } =
          await import('./advisor-worktree-action-host');
        const host = mainAdvisorWorktreeActionHost({
          chatProjectId: destination.projectId,
          turnMayMovePerson: () => botTurnMayMovePerson(destination),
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
            } catch {}
          },
        });
        return dispatchAdvisorWorktreeAction(action, host, {
          requestId,
          keyFor: (step) =>
            `app-advisor-action:${destination.chatId}:${requestId}:${step}`,
        });
      }
      if (action.type === 'worktree.set_base_branch') {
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
          logMainProcessWarn(
            '[app-advisor] Repository owner lookup failed',
            error,
          );
        }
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
        ...rendererWritePresentationFields(destination),
      };
      const actionSurfaces = mainWindowOnlyToolSurfaces(surfaces.getMainWindow);
      const dispatchAutomation = async (
        resourceAction: AppAdvisorAction,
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
      const rawResponse: typeof relayedResponse =
        (action.type === 'worktree.create_from' ||
          action.type === 'worktree.create_from_link') &&
        action.title !== undefined
          ? {
              ...relayedResponse,
              result: await applyAgentWorktreeTitle(
                action.title,
                relayedResponse.result,
                async (request) =>
                  (await import('./advisor-worktree-action-host'))
                    .mainAdvisorWorktreeActionHost({
                      getMainWindow: surfaces.getMainWindow,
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
        if (outcome.decision !== 'allow' && outcome.stopTurn)
          await toolContext?.stopTurn?.();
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
        if (outcome.decision !== 'allow' && outcome.stopTurn)
          await toolContext?.stopTurn?.();
        return outcome.decision === 'allow' && !toolContext?.signal?.aborted;
      } finally {
        toolContext?.signal?.removeEventListener('abort', cancel);
        approval.dispose();
      }
    },
    getPipelineDebugContext: (executionId: string) =>
      getPipelineFailureDebugContext(executionId),

    searchWatchers: (input: SearchAppAdvisorWatchersInput) =>
      searchAdvisorWatchers(input, destination),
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
