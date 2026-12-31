import { isHistoricalDelegateWatchToolName } from '@canopy/execution-engine/lib/canopy-injected-tools';

import {
  getCanonicalAppAdvisorToolKey,
  isAppAdvisorLedgerToolKey,
  isAppAdvisorMemoryToolKey,
  isAppAdvisorToolName,
} from './app-advisor-tools';
import {
  getCanonicalCanopyToolKey,
  isCanopyAskUserToolName,
  isCanopyGetScriptOutputToolName,
  isCanopyImmediateTurnRestartToolName,
  isManagedDelegationAppToolKey,
} from '@canopy/execution-engine/lib/canopy-injected-tools';
import { getCanonicalPipelineEditorToolKey } from './pipeline-editor-tools';

const LEGACY_TOOL_NAMESPACE = ['cano', 'py'].join('');
const legacyMcpToolName = (name: string): string =>
  `mcp__${LEGACY_TOOL_NAMESPACE}__${name}`;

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

const COMPUTER_USE_TOOL_NAMES = new Set([
  'mcp__cua_repl__js',
  'mcp__cua_repl__js_reset',
]);

function isPlanToolName(name: string): boolean {
  return (
    /RespondToComment$/.test(name) ||
    /GetPlanComments$/.test(name) ||
    /GetReviewComments$/.test(name) ||
    /respond_to_comment$/.test(name) ||
    /get_plan_comments$/.test(name) ||
    /get_review_comments$/.test(name)
  );
}

const EXACT_FAMILY_MAP: Record<string, RemoteControlChatToolFamily> = {
  Read: 'read',
  ReadLines: 'read',
  Write: 'write',
  Edit: 'edit',
  file_change: 'edit',
  apply_patch: 'edit',
  Bash: 'bash',
  PowerShell: 'bash',
  command: 'bash',
  Grep: 'grep',
  Glob: 'glob',
  ToolSearch: 'glob',
  TodoWrite: 'todo',
  TaskCreate: 'todo',
  TaskUpdate: 'todo',
  TaskList: 'todo',
  TaskGet: 'todo',
  TaskStop: 'todo',
  WebFetch: 'web',
  WebSearch: 'web',
  web_search: 'web',
  Task: 'agent',
  Agent: 'agent',
  SendMessage: 'agent',
  Workflow: 'agent',
  TaskOutput: 'agent',
  ScheduleWakeup: 'monitor',
  CronCreate: 'monitor',
  CronDelete: 'monitor',
  CronList: 'monitor',
  Monitor: 'monitor',
  [legacyMcpToolName('Monitor')]: 'monitor',
  ExitPlanMode: 'plan',
  EnterPlanMode: 'plan',
  Skill: 'skill',
  ClaudeModelChange: 'claude',
  ListMcpResourcesTool: 'unknown',
};

export function getRemoteControlChatToolFamily(
  toolName: string | null | undefined,
): RemoteControlChatToolFamily {
  if (typeof toolName !== 'string' || toolName.length === 0) {
    return 'unknown';
  }
  if (isHistoricalDelegateWatchToolName(toolName)) return 'canopy';
  if (COMPUTER_USE_TOOL_NAMES.has(toolName)) {
    return 'computer-use';
  }
  if (isPlanToolName(toolName)) {
    return 'plan';
  }
  if (isCanopyImmediateTurnRestartToolName(toolName)) {
    return 'canopy';
  }
  const appAdvisorKey = getCanonicalAppAdvisorToolKey(toolName);
  if (
    appAdvisorKey === 'search_watchers' ||
    appAdvisorKey === 'watch_command' ||
    appAdvisorKey === 'schedule_wakeup' ||
    appAdvisorKey === 'setup_watchers' ||
    appAdvisorKey === 'watch_github_items'
  ) {
    return 'watcher';
  }
  if (
    appAdvisorKey !== null &&
    (isAppAdvisorLedgerToolKey(appAdvisorKey) ||
      isAppAdvisorMemoryToolKey(appAdvisorKey))
  ) {
    return 'canopy';
  }
  if (isAppAdvisorToolName(toolName)) return 'app-advisor';
  const pipelineEditorKey = getCanonicalPipelineEditorToolKey(toolName);
  if (pipelineEditorKey !== null && pipelineEditorKey !== 'ask_user_question') {
    return 'pipeline-editor';
  }
  if (isCanopyAskUserToolName(toolName)) return 'ask-user';
  if (isCanopyGetScriptOutputToolName(toolName)) return 'script-output';
  const canopyKey = getCanonicalCanopyToolKey(toolName);
  if (canopyKey === 'delegate_task') {
    return 'agent';
  }
  if (
    canopyKey === 'show_files' ||
    canopyKey === 'show_capabilities' ||
    canopyKey === 'show_visual' ||
    canopyKey === 'preview_visual' ||
    canopyKey === 'get_file_comments' ||
    canopyKey === 'respond_to_file_comment' ||
    canopyKey === 'search_actions' ||
    canopyKey === 'dispatch_action' ||
    canopyKey === 'get_git_preferences' ||
    canopyKey === 'get_github_pull_request_status' ||
    canopyKey === 'save_memory' ||
    canopyKey === 'search_memory' ||
    canopyKey === 'search_chats' ||
    canopyKey === 'read_chat_excerpt' ||
    canopyKey === 'read_memory' ||
    canopyKey === 'set_auto_archive' ||
    canopyKey === 'set_work_entry_auto_delete' ||
    canopyKey === 'start_forked_agent' ||
    canopyKey === 'start_branched_agent' ||
    canopyKey === 'set_base_branch' ||
    isManagedDelegationAppToolKey(canopyKey)
  ) {
    return 'canopy';
  }
  if (canopyKey === 'read_pipeline_yaml') {
    return 'canopy';
  }
  if (
    canopyKey === 'search_watchers' ||
    canopyKey === 'watch_command' ||
    canopyKey === 'schedule_wakeup' ||
    canopyKey === 'setup_watchers' ||
    canopyKey === 'watch_github_items' ||
    canopyKey === 'delete_watchers'
  ) {
    return 'watcher';
  }
  if (
    canopyKey === 'get_code_graph_context' ||
    canopyKey === 'build_or_update_code_graph' ||
    canopyKey === 'query_code_graph' ||
    canopyKey === 'search_code_graph' ||
    canopyKey === 'explain_code_symbol' ||
    canopyKey === 'get_impact_radius' ||
    canopyKey === 'detect_changed_symbols' ||
    canopyKey === 'compare_change_impact' ||
    canopyKey === 'get_review_context'
  ) {
    return 'graph';
  }
  if (
    canopyKey === 'search_deferred_tools' ||
    canopyKey === 'load_deferred_tools'
  ) {
    return 'canopy';
  }
  if (
    canopyKey === 'add_ledger_entry' ||
    canopyKey === 'search_ledger_entries' ||
    canopyKey === 'update_ledger_entry'
  ) {
    return 'canopy';
  }
  const exact = EXACT_FAMILY_MAP[toolName];
  if (exact) return exact;
  return 'unknown';
}
