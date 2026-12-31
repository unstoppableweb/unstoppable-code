import {
  CODE_GRAPH_INJECTED_TOOL_KEYS,
  type CanopyInjectedToolKey,
} from './canopy-injected-tools';

export type CanopyInjectedToolSurface =
  | 'native-sdk'
  | 'native-sdk-standalone'
  | 'native-sdk-ui'
  | 'claude-code-terminal'
  | 'claude-worker'
  | 'cursor-acp'
  | 'copilot-sdk'
  | 'opencode-acp'
  | 'antigravity-acp'
  | 'antigravity-acp-standalone'
  | 'opencode-acp-standalone'
  | 'copilot-sdk-standalone'
  | 'cursor-acp-standalone'
  | 'managed-delegate'
  | 'managed-delegate-cowork'
  | 'managed-delegate-app-advisor';

const ACP_STANDALONE_INJECTED_TOOL_KEYS: readonly CanopyInjectedToolKey[] = [
  'get_script_output',
  'watch_command',
  'schedule_wakeup',
  'delete_watchers',
  'save_memory',
  'search_memory',
  'search_chats',
  'read_chat_excerpt',
  'read_memory',
  'read_pipeline_yaml',
  'show_files',
  'show_capabilities',
  'show_visual',
  'preview_visual',
  'get_file_comments',
  'respond_to_file_comment',
  'search_actions',
  'dispatch_action',
  'search_watchers',
  'setup_watchers',
  'watch_github_items',
  'get_github_pull_request_status',
  'set_auto_archive',
  'set_work_entry_auto_delete',
];

const ACP_WORKTREE_INJECTED_TOOL_KEYS: readonly CanopyInjectedToolKey[] = [
  'get_script_output',
  'get_git_preferences',
  'save_memory',
  'search_memory',
  'search_chats',
  'read_chat_excerpt',
  'read_memory',
  'read_pipeline_yaml',
  'show_files',
  'show_capabilities',
  'show_visual',
  'preview_visual',
  'get_file_comments',
  'respond_to_file_comment',
  'search_actions',
  'dispatch_action',
  'search_watchers',
  'setup_watchers',
  'watch_github_items',
  'get_github_pull_request_status',
  'watch_command',
  'schedule_wakeup',
  'delete_watchers',
  'set_auto_archive',
  'set_work_entry_auto_delete',
  'set_base_branch',
  'add_ledger_entry',
  'search_ledger_entries',
  'update_ledger_entry',
];

const DIRECTORY_SCOPED_ACCOUNT_TOOLS = [
  'get_script_output',
  'watch_command',
  'schedule_wakeup',
  'delete_watchers',
  'save_memory',
  'search_memory',
  'search_chats',
  'read_chat_excerpt',
  'read_memory',
  'read_pipeline_yaml',
  'show_files',
  'show_capabilities',
  'get_file_comments',
  'respond_to_file_comment',
  'search_actions',
  'dispatch_action',
  'search_watchers',
  'setup_watchers',
  'watch_github_items',
  'get_github_pull_request_status',
  'set_auto_archive',
  'set_work_entry_auto_delete',
] as const satisfies readonly CanopyInjectedToolKey[];

export const CANOPY_INJECTED_TOOL_SURFACE_ALLOWLISTS: Readonly<
  Record<CanopyInjectedToolSurface, readonly CanopyInjectedToolKey[]>
> = {
  'native-sdk': [
    'get_script_output',
    'get_git_preferences',
    'save_memory',
    'search_memory',
    'search_chats',
    'read_chat_excerpt',
    'read_memory',
    'read_pipeline_yaml',
    'show_files',
    'show_capabilities',
    'show_visual',
    'preview_visual',
    'get_file_comments',
    'respond_to_file_comment',
    'search_actions',
    'dispatch_action',
    'search_watchers',
    'setup_watchers',
    'watch_github_items',
    'get_github_pull_request_status',
    'watch_command',
    'schedule_wakeup',
    'delete_watchers',
    'set_auto_archive',
    'set_work_entry_auto_delete',
    'set_base_branch',
    'start_forked_agent',
    'start_branched_agent',
    'get_code_graph_context',
    'build_or_update_code_graph',
    'query_code_graph',
    'search_code_graph',
    'explain_code_symbol',
    'get_impact_radius',
    'detect_changed_symbols',
    'compare_change_impact',
    'get_review_context',
    'search_deferred_tools',
    'load_deferred_tools',
    'add_ledger_entry',
    'search_ledger_entries',
    'update_ledger_entry',
    'run_with_secrets',
    'write_secrets_file',
  ],
  'native-sdk-standalone': [
    'get_script_output',
    'start_forked_agent',
    'watch_command',
    'schedule_wakeup',
    'delete_watchers',
    'save_memory',
    'search_memory',
    'search_chats',
    'read_chat_excerpt',
    'read_memory',
    'read_pipeline_yaml',
    'show_files',
    'show_capabilities',
    'show_visual',
    'preview_visual',
    'get_file_comments',
    'respond_to_file_comment',
    'search_actions',
    'dispatch_action',
    'search_watchers',
    'setup_watchers',
    'watch_github_items',
    'get_github_pull_request_status',
    'set_auto_archive',
    'set_work_entry_auto_delete',
    'search_deferred_tools',
    'load_deferred_tools',
    'add_ledger_entry',
    'search_ledger_entries',
    'update_ledger_entry',
    'run_with_secrets',
    'write_secrets_file',
  ],
  'native-sdk-ui': ['ask_user_question', 'request_secrets'],
  'claude-code-terminal': [
    'watch_command',
    'schedule_wakeup',
    'get_script_output',
    'get_git_preferences',
    'save_memory',
    'search_memory',
    'search_chats',
    'read_chat_excerpt',
    'read_memory',
    'read_pipeline_yaml',
    'show_files',
    'show_capabilities',
    'get_file_comments',
    'respond_to_file_comment',
    'search_actions',
    'dispatch_action',
    'search_watchers',
    'setup_watchers',
    'watch_github_items',
    'get_github_pull_request_status',
    'delete_watchers',
    'set_auto_archive',
    'set_work_entry_auto_delete',
    'set_base_branch',
    'get_code_graph_context',
    'build_or_update_code_graph',
    'query_code_graph',
    'search_code_graph',
    'explain_code_symbol',
    'get_impact_radius',
    'detect_changed_symbols',
    'compare_change_impact',
    'get_review_context',
    'search_deferred_tools',
    'load_deferred_tools',
    'add_ledger_entry',
    'search_ledger_entries',
    'update_ledger_entry',
  ],
  'claude-worker': [
    'save_memory',
    'search_memory',
    'search_chats',
    'read_chat_excerpt',
    'read_memory',
    'add_ledger_entry',
    'search_ledger_entries',
    'update_ledger_entry',
    'search_actions',
    'dispatch_action',
  ],
  'cursor-acp': [...ACP_WORKTREE_INJECTED_TOOL_KEYS, 'run_with_secrets'],
  'antigravity-acp': [
    ...ACP_WORKTREE_INJECTED_TOOL_KEYS,
    ...CODE_GRAPH_INJECTED_TOOL_KEYS,
    'search_deferred_tools',
    'load_deferred_tools',
  ],
  'antigravity-acp-standalone': [
    ...ACP_STANDALONE_INJECTED_TOOL_KEYS,
    'search_deferred_tools',
    'load_deferred_tools',
  ],
  'opencode-acp': [
    ...ACP_WORKTREE_INJECTED_TOOL_KEYS,
    ...CODE_GRAPH_INJECTED_TOOL_KEYS,
    'start_forked_agent',
    'start_branched_agent',
    'search_deferred_tools',
    'load_deferred_tools',
    'run_with_secrets',
  ],
  'copilot-sdk': [
    'start_forked_agent',
    'start_branched_agent',
    'search_deferred_tools',
    'load_deferred_tools',
    'get_script_output',
    'get_git_preferences',
    'save_memory',
    'search_memory',
    'search_chats',
    'read_chat_excerpt',
    'read_memory',
    'read_pipeline_yaml',
    'show_files',
    'show_capabilities',
    'get_file_comments',
    'respond_to_file_comment',
    'search_actions',
    'dispatch_action',
    'search_watchers',
    'setup_watchers',
    'watch_github_items',
    'get_github_pull_request_status',
    'watch_command',
    'schedule_wakeup',
    'delete_watchers',
    'set_auto_archive',
    'set_work_entry_auto_delete',
    'set_base_branch',
    'get_code_graph_context',
    'build_or_update_code_graph',
    'query_code_graph',
    'search_code_graph',
    'explain_code_symbol',
    'get_impact_radius',
    'detect_changed_symbols',
    'compare_change_impact',
    'get_review_context',
    'run_with_secrets',
  ],
  'cursor-acp-standalone': [
    ...ACP_STANDALONE_INJECTED_TOOL_KEYS,
    'run_with_secrets',
  ],
  'opencode-acp-standalone': [
    ...ACP_STANDALONE_INJECTED_TOOL_KEYS,
    'start_forked_agent',
    'search_deferred_tools',
    'load_deferred_tools',
    'run_with_secrets',
  ],
  'copilot-sdk-standalone': [
    'start_forked_agent',
    ...DIRECTORY_SCOPED_ACCOUNT_TOOLS,
    'search_deferred_tools',
    'load_deferred_tools',
    'run_with_secrets',
  ],
  'managed-delegate': [
    'get_script_output',
    'get_git_preferences',
    'save_memory',
    'search_memory',
    'search_chats',
    'read_chat_excerpt',
    'read_memory',
    'read_pipeline_yaml',
    'get_file_comments',
    'search_actions',
    'dispatch_action',
    'search_watchers',
    'setup_watchers',
    'watch_github_items',
    'get_github_pull_request_status',
    'watch_command',
    'schedule_wakeup',
    'delete_watchers',
    'get_code_graph_context',
    'build_or_update_code_graph',
    'query_code_graph',
    'search_code_graph',
    'explain_code_symbol',
    'get_impact_radius',
    'detect_changed_symbols',
    'compare_change_impact',
    'get_review_context',
    'search_deferred_tools',
    'load_deferred_tools',
  ],
  'managed-delegate-cowork': [
    'get_script_output',
    'save_memory',
    'search_memory',
    'read_memory',
    'read_pipeline_yaml',
    'get_file_comments',
    'search_watchers',
    'setup_watchers',
    'watch_command',
    'schedule_wakeup',
    'delete_watchers',
    'search_deferred_tools',
    'load_deferred_tools',
  ],
  'managed-delegate-app-advisor': [
    'get_script_output',
    'get_file_comments',
    'search_watchers',
    'setup_watchers',
    'watch_github_items',
    'watch_command',
    'schedule_wakeup',
    'delete_watchers',
    'search_deferred_tools',
    'load_deferred_tools',
  ],
};

export const ASK_USER_HTTP_TIMEOUT_MS = 3_600_000;

export const CODE_GRAPH_AGENT_BUILD_WAIT_TIMEOUT_MS = 600_000;

export const CANOPY_MCP_TOOL_TIMEOUT_MS =
  CODE_GRAPH_AGENT_BUILD_WAIT_TIMEOUT_MS + 60_000;

export const ASK_USER_TIMEOUT_MS = 3_540_000;

export const ASK_USER_TIMEOUT_ERROR = 'ask_user_timeout';

export const ASK_USER_TIMEOUT_MESSAGE =
  'This question timed out after 59 minutes with no response from the user. ' +
  'Do not call AskUserQuestion again for this question. Instead, ask your ' +
  'question(s) directly to the user as plain text in your reply and wait for ' +
  'their response.';

export const REPORT_STRUCTURED_RESULT_TOOL_NAME = 'ReportStructuredResult';

export const REPORT_STRUCTURED_RESULT_DESCRIPTION =
  'Report the final structured result for this worker task. Call this exactly once with arguments that match the provided JSON Schema, then stop.';

export type ReportStructuredResultOutcome =
  | { ok: true }
  | { ok: false; error?: string };

export function reportStructuredResultReply(result: {
  ok: boolean;
  error?: string;
}): { text: string; isError: boolean } {
  return result.ok
    ? { text: 'Structured result recorded. Stop now.', isError: false }
    : {
        text: `The ReportStructuredResult arguments did not match the required schema: ${result.error ?? 'validation failed'}. Fix the arguments and call ReportStructuredResult again before stopping.`,
        isError: true,
      };
}
