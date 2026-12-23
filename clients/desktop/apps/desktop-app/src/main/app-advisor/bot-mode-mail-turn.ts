/**
 * CAN-10502: what a Bot may still read in a turn a Gmail event's tab holds
 * at the Read-only floor with egress held. Anyone can send email, so such a
 * turn reads only local things: no web fetch or search, sub-agents,
 * connector or MCP tools, Canopy actions, or work started elsewhere (a
 * started wake-up or fork would carry the plain floor, without the hold).
 * Closed lists: a name not here is held, and every Canopy tool declares
 * itself. The gate (`decideBotClass`) decides a held read as `external`.
 * Pure: no I/O.
 */
import type { AppAdvisorToolKey } from '@canopy/desktop-shared/lib/app-advisor-tools';
import { BOT_MODE_REQUEST_TOOL } from '@canopy/desktop-shared/node/approvals/bot-mode-call';

/**
 * Native tools that stay reads. ToolSearch only loads the schema of a tool
 * already enabled, which is gated again when called; CronList only lists.
 * Bash is a read only for the gate's closed read-only command list.
 */
const MAIL_TURN_NATIVE_READS: ReadonlySet<string> = new Set([
  'Read',
  'Grep',
  'Glob',
  'LS',
  'NotebookRead',
  'TodoWrite',
  'TaskCreate',
  'TaskList',
  'TaskGet',
  'TaskUpdate',
  'ToolSearch',
  'AskUserQuestion',
  'BashOutput',
  'TaskOutput',
  'ExitPlanMode',
  'EnterPlanMode',
  'CronList',
  'Bash',
]);

function field(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null
    ? Reflect.get(value, key)
    : undefined;
}

/**
 * Whether a native or MCP read stays a read in a mail turn. Bash only in the
 * foreground: background work outlives the turn. A provider request with
 * several effects only when every op does.
 */
export function isMailTurnNativeRead(
  toolName: string,
  toolInput: unknown,
): boolean {
  if (toolName === BOT_MODE_REQUEST_TOOL) {
    const ops = field(toolInput, 'ops');
    return (
      Array.isArray(ops) &&
      ops.length > 0 &&
      ops.every((op: unknown) => {
        const tool = field(op, 'tool');
        return (
          typeof tool === 'string' &&
          tool !== BOT_MODE_REQUEST_TOOL &&
          isMailTurnNativeRead(tool, field(op, 'input'))
        );
      })
    );
  }
  if (!MAIL_TURN_NATIVE_READS.has(toolName)) return false;
  if (toolName !== 'Bash') return true;
  const background = field(toolInput, 'run_in_background');
  return background === undefined || background === false;
}

/**
 * Every Canopy tool: true when its read stays a read in a mail turn. False
 * for every tool that is not a read, and for reads that reach the network
 * (GitHub lookups, capability links), turn on connectors, start work
 * elsewhere (a wake-up, a fork, a watch), or dispatch an action: some
 * actions the disposition table reads call connectors or the cloud.
 */
const MAIL_TURN_TOOL_READS: { readonly [K in AppAdvisorToolKey]: boolean } =
  Object.freeze({
    ask_user_question: true,
    get_script_output: true,
    read_pipeline_yaml: true,
    show_files: true,
    show_capabilities: false,
    get_file_comments: true,
    respond_to_file_comment: false,
    search_actions: true,
    get_current_ui_state: true,
    dispatch_action: false,
    get_pipeline_debug_context: true,
    search_watchers: true,
    setup_watchers: false,
    watch_github_items: false,
    get_github_pull_request_status: false,
    watch_command: false,
    schedule_wakeup: false,
    set_auto_archive: false,
    set_work_entry_auto_delete: false,
    set_project_work_entry_auto_delete: false,
    start_forked_agent: false,
    search_deferred_tools: true,
    load_deferred_tools: false,
    add_ledger_entry: false,
    search_ledger_entries: true,
    update_ledger_entry: false,
    save_memory: false,
    search_memory: true,
    read_memory: true,
    run_approved_action: false,
    run_check: false,
    record_decision: true,
  });

/** Whether a Canopy tool's read stays a read in a mail turn. */
export function isMailTurnToolRead(key: AppAdvisorToolKey): boolean {
  return MAIL_TURN_TOOL_READS[key];
}
