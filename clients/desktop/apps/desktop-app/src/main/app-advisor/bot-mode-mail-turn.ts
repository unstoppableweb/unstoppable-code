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
export { isMailTurnNativeRead } from '@canopy/core-runtime/node/bots/tool-mode';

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
    // The person's work record: a turn an email started neither reads nor
    // writes it, as a restricted Slack turn gets none of it.
    track_work: false,
    list_work: false,
    suggest: false,
  });

/** Whether a Canopy tool's read stays a read in a mail turn. */
export function isMailTurnToolRead(key: AppAdvisorToolKey): boolean {
  return MAIL_TURN_TOOL_READS[key];
}
