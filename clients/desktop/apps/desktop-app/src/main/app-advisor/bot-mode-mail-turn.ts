import type { AppAdvisorToolKey } from '@canopy/desktop-shared/lib/app-advisor-tools';
export { isMailTurnNativeRead } from '@canopy/core-runtime/node/bots/tool-mode';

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
    track_work: false,
    list_work: false,
    suggest: false,
  });

export function isMailTurnToolRead(key: AppAdvisorToolKey): boolean {
  return MAIL_TURN_TOOL_READS[key];
}
