/**
 * Live advertising policy for the Canopy-injected tools: which canonical keys
 * each transport surface exposes, and the per-tool timeouts. The registry in
 * `./canopy-injected-tools` stays the single source of truth for keys and
 * provider names; this module only selects from it.
 */

import {
  CANOPY_INJECTED_TOOL_ENTRIES,
  CODE_GRAPH_INJECTED_TOOL_KEYS,
  getProviderToolName,
  type CanopyInjectedToolExposure,
  type CanopyInjectedToolKey,
  type CanopyInjectedToolProvider,
} from './canopy-injected-tools';

// ---------------------------------------------------------------------------
// Surface allowlists
// ---------------------------------------------------------------------------
//
// Different transports expose different subsets of the canonical registry.
// Centralizing the allowlists here means the backend HTTP MCP surface, the
// Claude Agent SDK MCP server, and any renderer documentation read from the
// same source of truth.

/**
 * Tool surface identifiers for the Canopy-injected MCP exposures.
 *
 * - `native-sdk` — the main Claude Agent SDK / Codex dynamic tool surface used
 *   by the Canopy-native chat. Exposes the non-UI canonical capability set.
 * - `native-sdk-standalone` — the Cowork (formerly standalone-chat) main
 *   surface. Exposes the directory-safe action/watcher/archive set: pipeline
 *   and browser actions run against the cowork workspace folder
 *   (directory-scoped — the action runtime's `executionScope: 'directory'`
 *   filters worktree-only actions and hook watcher triggers), plus GitHub
 *   watchers, the cached GitHub pull request status read,
 *   `read_pipeline_yaml`, and `set_auto_archive`. Git, tracked-plan,
 *   and code-graph tools stay worktree-only.
 * - `native-sdk-ui` — the dedicated long-timeout UI tool surface. Exposes
 *   `AskUserQuestion` only.
 * - `claude-code-terminal` — the managed Claude Code terminal HTTP MCP route
 *   at `/canopy/mcp/worktree-session/<sessionKey>`. Exposes worktree-scoped
 *   action and watcher tools, but intentionally excludes `AskUserQuestion`
 *   because the terminal experience handles user prompts directly in the PTY.
 * - `cursor-acp` — the local Cursor chat's HTTP MCP route, supplied to the
 *   pinned Cursor CLI as an ACP `mcpServers` entry (plus the `_ui` server for
 *   `AskUserQuestion`). Exposes the worktree action, watcher, and memory set.
 *   Code-graph tools stay off until Cursor sessions advertise graph
 *   capabilities, split-agent tools until the fork runtime supports the
 *   Cursor harness, and deferred-tool loading until a Cursor turn can reload
 *   its process mid-turn (each turn currently owns one CLI process).
 * - `opencode-acp` — the OpenCode worktree HTTP MCP route. Adds Code Graph
 *   and deferred loading plus independent forks to the Cursor worktree surface;
 *   the session gates advertisement.
 * - `opencode-acp-standalone` — the OpenCode Cowork route adds deferred loading
 *   and same-workspace independent forks to the Cursor standalone set.
 * - `antigravity-acp` — the Antigravity worktree HTTP MCP route. Adds Code
 *   Graph and deferred loading to the Cursor worktree set. Each turn owns one
 *   native process, so a Load restarts the turn through the shared reload
 *   host. The session gates Feed, graph and deferred advertisement.
 * - `antigravity-acp-standalone` — the Antigravity Cowork route adds deferred
 *   loading to the Cursor standalone set.
 * - `copilot-sdk` — the Copilot worktree HTTP MCP route. Adds Code Graph to
 *   the Cursor worktree set and allows deferred loading when the host permits
 *   it, plus host-managed independent forks. Copilot Cowork uses its own
 *   `copilot-sdk-standalone` surface with the same directory restrictions.
 * - `cursor-acp-standalone` — the local Cursor chat's HTTP MCP route for a
 *   Cowork workspace: the `native-sdk-standalone` set minus the deferred-tool
 *   loaders (a Cursor turn owns one CLI process and cannot reload mid-turn).
 *   Directory-scoped like the Claude Cowork surface; git, base-branch,
 *   tracked-plan, split-agent, and code-graph tools stay off it
 *   (`get_script_output` stays, for WatchCommand watcher output). Same server
 *   names as `cursor-acp`, so remembered approval rules are shared with Claude
 *   Cowork chats.
 * - `managed-delegate` — managed delegation children (Claude in-process MCP
 *   server, Codex dynamic tools). Exposes read-mostly worktree tools, local
 *   memory, the code graph, worktree script actions through a restricted
 *   `DispatchAction`, and the watcher and wakeup tools. A watcher a delegate
 *   creates notifies that delegate (a host message that steers its active run
 *   or starts a follow-up run), never the root chat. Tools that prompt the
 *   user, change the user's UI, or split the chat stay with the parent. Every
 *   call passes the parent's live approval policy. Search/Load Deferred Tools
 *   are included only when the child's live capability-discovery grant allows
 *   them; after Load enables at least one item, the run pauses briefly and
 *   continues automatically with those items available.
 * - `claude-worker` — the shared worker route. It carries pipeline agents and
 *   background helpers, and a pipeline agent action's own Ledger route. Only a
 *   pipeline agent's session carries Ledger tools; helper roles are excluded
 *   by purpose, not by transport label, so a helper's route never lists them.
 *   `SearchActions` and `DispatchAction` are listed only when the route's
 *   host set `pipelineAgentActions` after its own exposure check (a
 *   `dangerous_all` Claude or Codex step in a real project), restricted to
 *   `pull_request.review.publish` (CAN-7742). Every other worker route
 *   neither lists nor dispatches them.
 * - `managed-delegate-cowork` — managed Cowork children. Exposes the shared
 *   directory/chat tools, memory, pipeline YAML, and non-Git watcher tools.
 * - `managed-delegate-app-advisor` — managed App Advisor children. Exposes
 *   only profile-safe chat, watcher, and file-comment tools.
 *
 * The Agent Ledger tools (`LEDGER_INJECTED_TOOL_KEYS`) are allowlisted on the
 * interactive chat surfaces (`native-sdk`, `native-sdk-standalone`,
 * `claude-code-terminal` and `cursor-acp`) and on `claude-worker`, but a
 * route advertises and runs them only when its session passed the Ledger
 * exposure gate at start. Cursor Cowork chats (`cursor-acp-standalone`) do
 * not list them.
 */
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

/**
 * Canonical allowlist keyed by transport surface.
 *
 * Treat as frozen / read-only — the arrays drive both backend tool
 * registration and renderer documentation.
 */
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
    // A route lists these only when its session offers secret requests
    // (`secretRequests`): root local Claude chats with the flag on.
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
    // A route lists these only when its session offers secret requests
    // (`secretRequests`): root local Claude chats with the flag on.
    'run_with_secrets',
    'write_secrets_file',
  ],
  // RequestSecrets waits on the person like AskUserQuestion. A route lists it
  // only when its session offers secret requests (`secretRequests`), so other
  // providers' UI servers, delegates and pipelines never see it.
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
    // Listed only on a pipeline agent route whose host set
    // `pipelineAgentActions` (CAN-7742), restricted to publishing a review.
    'search_actions',
    'dispatch_action',
  ],
  'cursor-acp': [
    ...ACP_WORKTREE_INJECTED_TOOL_KEYS,
    // A route lists it only when its session offers secret requests
    // (`secretRequests`): root local chats with the flag on.
    'run_with_secrets',
  ],
  // The session gates Feed, graph and deferred advertisement per route.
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
    // A route lists it only when its session offers secret requests
    // (`secretRequests`): root local chats with the flag on.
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
    // A route lists it only when its session offers secret requests
    // (`secretRequests`): root local chats with the flag on.
    'run_with_secrets',
  ],
  'cursor-acp-standalone': [
    ...ACP_STANDALONE_INJECTED_TOOL_KEYS,
    // A route lists it only when its session offers secret requests
    // (`secretRequests`): root local chats with the flag on.
    'run_with_secrets',
  ],
  'opencode-acp-standalone': [
    ...ACP_STANDALONE_INJECTED_TOOL_KEYS,
    'start_forked_agent',
    'search_deferred_tools',
    'load_deferred_tools',
    // A route lists it only when its session offers secret requests
    // (`secretRequests`): root local chats with the flag on.
    'run_with_secrets',
  ],
  'copilot-sdk-standalone': [
    'start_forked_agent',
    ...DIRECTORY_SCOPED_ACCOUNT_TOOLS,
    'search_deferred_tools',
    'load_deferred_tools',
    // A route lists it only when its session offers secret requests
    // (`secretRequests`): root local chats with the flag on.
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

/**
 * Returns the ordered exposures permitted on a given transport surface. The
 * order matches {@link CANOPY_INJECTED_TOOL_ENTRIES} so callers can rely on a
 * stable advertise-order between surfaces.
 */
export function getCanopyInjectedToolsForSurface(
  surface: CanopyInjectedToolSurface,
): readonly CanopyInjectedToolExposure[] {
  const allowedKeys = CANOPY_INJECTED_TOOL_SURFACE_ALLOWLISTS[surface];
  return CANOPY_INJECTED_TOOL_ENTRIES.filter((entry) =>
    allowedKeys.includes(entry.canonicalKey),
  );
}

/**
 * Returns the provider-accurate raw tool names that a given surface should
 * advertise. Used by transport code that needs to emit the wire names without
 * touching the rest of the exposure metadata.
 */
export function getCanopyInjectedToolNamesForSurface(
  surface: CanopyInjectedToolSurface,
  provider: CanopyInjectedToolProvider,
): readonly string[] {
  return getCanopyInjectedToolsForSurface(surface).map((entry) =>
    getProviderToolName(entry.canonicalKey, provider),
  );
}

/**
 * Hard wall-clock timeout (ms) applied to the dedicated `<ns>_ui` Claude MCP
 * HTTP server that hosts AskUserQuestion. The question blocks on the user, so
 * this is intentionally long (1 hour).
 */
export const ASK_USER_HTTP_TIMEOUT_MS = 3_600_000;

/** Agent-facing wait limit for BuildOrUpdateCodeGraph. Generation continues. */
export const CODE_GRAPH_AGENT_BUILD_WAIT_TIMEOUT_MS = 600_000;

/**
 * Explicit per-server timeout (ms) for the non-UI Claude MCP HTTP servers.
 * Replaces the SDK's 60s default and leaves one minute of transport headroom
 * for BuildOrUpdateCodeGraph to return its graceful 10-minute timeout error.
 */
export const CANOPY_MCP_TOOL_TIMEOUT_MS =
  CODE_GRAPH_AGENT_BUILD_WAIT_TIMEOUT_MS + 60_000;

/**
 * Graceful in-tool timeout (ms) for AskUserQuestion. Fires just before the
 * 1-hour HTTP wall-clock so the agent receives a useful instruction instead of
 * a transport error.
 */
export const ASK_USER_TIMEOUT_MS = 3_540_000;

/** Error message thrown when {@link ASK_USER_TIMEOUT_MS} elapses. */
export const ASK_USER_TIMEOUT_ERROR = 'ask_user_timeout';

/** Agent-facing result text when an AskUserQuestion call times out. */
export const ASK_USER_TIMEOUT_MESSAGE =
  'This question timed out after 59 minutes with no response from the user. ' +
  'Do not call AskUserQuestion again for this question. Instead, ask your ' +
  'question(s) directly to the user as plain text in your reply and wait for ' +
  'their response.';

/*
 * The worker's ReportStructuredResult tool (CAN-9909 B1): one source for its
 * name, description and replies, shared by Electron main's integration server
 * and core-daemon's Canopy tool server so a worker sees the same tool on both.
 */

export const REPORT_STRUCTURED_RESULT_TOOL_NAME = 'ReportStructuredResult';

export const REPORT_STRUCTURED_RESULT_DESCRIPTION =
  'Report the final structured result for this worker task. Call this exactly once with arguments that match the provided JSON Schema, then stop.';

/** What the route's host decided about the reported arguments. */
export type ReportStructuredResultOutcome =
  | { ok: true }
  | { ok: false; error?: string };

/** The tool result text the worker reads back. */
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
