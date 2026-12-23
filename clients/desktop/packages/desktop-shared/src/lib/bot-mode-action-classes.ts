/*
 * CAN-10154 (Bot modes S3a): the closed class of every action a Bot can
 * take, for the Bot-mode gate (S3b) to decide by mode. Data only: nothing
 * reads it at runtime yet.
 *
 * Classes match the rows of the mode table: Read; Local changes; Push, open
 * a PR, run CI (`external`); Merge or queue; Send messages; Share, settings,
 * delete; and `shell` for actions that run arbitrary commands. The lookup
 * answers `unclassified` for anything this file does not name, so a new
 * action type is never guessed into a class.
 */
import { appAdvisorActionDisposition } from './app-advisor-action-dispositions';
import type { AppAdvisorToolKey } from './app-advisor-tools';
import type { AppAdvisorAction } from '../types';
import type { WorkerPipelineBotModeStep } from '@canopy/protocol/canopy-core';

// CAN-9199 L2-2: the class ids live in @canopy/protocol/bot-decisions,
// shared with the daemon chat host.
import type { BotActionClass } from '@canopy/protocol/bot-decisions';
export {
  BOT_ACTION_CLASS_IDS,
  type BotActionClass,
} from '@canopy/protocol/bot-decisions';
export type BotActionClassification = BotActionClass | 'unclassified';

const READ = 'read';
const LOCAL = 'local-change';
const EXTERNAL = 'external';
const SHARE = 'share-settings-delete';
const SHELL = 'shell';
/** Classified from the action's arguments; see `classifyBotAction`. */
const BY_ARGUMENT = 'by-argument';
/** Classified from the plan the call would run; see `classifyBotAction`. */
const BY_PLAN = 'by-plan';

type BotActionRow = BotActionClass | typeof BY_ARGUMENT;

/**
 * One row for every dispatchable type the disposition table does not
 * already mark as a read (`kind: 'core' | 'legacy'` with `access: 'read'`).
 * Presentation types have rows too, because some of them change state in
 * the window (`pipeline.save`, `file.save_active`). The browser types in
 * `BOT_ACTION_READ_OVERRIDE_REASONS` are the only other exception. The
 * census in the Bot proposals golden keeps this table and the disposition
 * table in step.
 */
export const BOT_ACTION_CLASSES: Readonly<Record<string, BotActionRow>> =
  Object.freeze({
    // read (75): presentation types that only open or move UI
    'agents.open_manager': READ,
    'app_advisor.close': READ,
    'app_advisor.open': READ,
    'app_advisor.toggle': READ,
    'archived.open': READ,
    'archived.open_overview': READ,
    'automation.open_editor': READ,
    'automation.open_shared_pipeline_review': READ,
    'chat.open_import_session_modal': READ,
    'cloud_chats.list': READ,
    'cloud_chats.open': READ,
    'code_review.open': READ,
    'collections.open_manager': READ,
    'file-tree.set_search': READ,
    'file.open': READ,
    'file.preview_search_close': READ,
    'file.preview_search_open': READ,
    'ledger.open': READ,
    'navigation.close_settings': READ,
    'navigation.go_back': READ,
    'navigation.go_forward': READ,
    'navigation.go_to_page': READ,
    'navigation.open_chat_turn': READ,
    'navigation.open_code_graph': READ,
    'navigation.open_command_palette': READ,
    'navigation.open_customize_sidebar': READ,
    'navigation.open_editor_setup': READ,
    'navigation.open_file_search': READ,
    'navigation.open_import_projects': READ,
    'navigation.open_pr_picker': READ,
    'navigation.open_settings': READ,
    'navigation.open_workspace_settings': READ,
    'panel.add_tab': READ,
    'panel.arrange': READ,
    'panel.close': READ,
    'panel.focus': READ,
    'panel.maximize': READ,
    'panel.move': READ,
    'panel.reset_layout': READ,
    'panel.set_layout_mode': READ,
    'panel.split': READ,
    'pipeline-assistant-chat.switch_tab': READ,
    'pipeline.open_curated_preview': READ,
    'pipeline.open_editor': READ,
    'pipeline.open_run': READ,
    'plugins.open_entry_detail': READ,
    'plugins.open_management': READ,
    'plugins.open_marketplaces': READ,
    'plugins.open_mcp_browse': READ,
    'remote_control.close_dialog': READ,
    'remote_control.open_computer': READ,
    'remote_control.open_dialog': READ,
    'runs.open_comments': READ,
    'script_actions.open_review': READ,
    'settings.open': READ,
    'settings.open_memory_folder': READ,
    'sharing.open_dialog': READ,
    'skill_suggestions.open': READ,
    'skills.open_manager': READ,
    'skills.open_shared_viewer': READ,
    'skills.open_viewer': READ,
    'standalone-chat.switch_chat': READ,
    'standalone-chat.switch_project': READ,
    'tracked-plan.open_explore': READ,
    'usage.open_resume_modal': READ,
    'usage.open_resume_queue': READ,
    'workspace.open_add_dialog': READ,
    'workspace.open_clone_progress': READ,
    'worktree-chat.dismiss_state_notice': READ,
    'worktree-chat.open_archives': READ,
    'worktree-chat.retry_state_refresh': READ,
    'worktree-chat.switch_tab': READ,
    'worktree.select': READ,
    // local-change (120)
    'advisor-chat.create_chat': LOCAL,
    'advisor-chat.create_entry': LOCAL,
    'advisor-chat.send_message': LOCAL,
    'agents.create': LOCAL,
    'agents.import_shared': LOCAL,
    'agents.update': LOCAL,
    'archived.restore': LOCAL,
    'automation.create': LOCAL,
    'automation.disable': LOCAL,
    'automation.update': LOCAL,
    'bots.create_task': LOCAL,
    'bots.create_task_chat': LOCAL,
    'bots.monitor.start': LOCAL,
    'bots.monitor.stop': LOCAL,
    'bots.propose': LOCAL,
    'bots.send_message': LOCAL,
    'browser.cancel_transfer': LOCAL,
    'browser.profile.job_cancel': LOCAL,
    'browser.profile.switch': LOCAL,
    'browser.save_download': LOCAL,
    'browser.save_pdf': LOCAL,
    'browser.start_recording': LOCAL,
    'browser.stop_recording': LOCAL,
    'chat.set_harness': LOCAL,
    'code-graph.build': LOCAL,
    'collections.create': LOCAL,
    'collections.import_shared': LOCAL,
    'collections.update': LOCAL,
    'delegation.stop': LOCAL,
    'delegation.stop_all': LOCAL,
    'file-tree.copy': LOCAL,
    'file-tree.create_directory': LOCAL,
    'file-tree.create_file': LOCAL,
    'file-tree.move': LOCAL,
    'file.save_active': LOCAL,
    'file.send_selection_to_chat': LOCAL,
    'home.set_execution_harness': LOCAL,
    'ledger.add_entry': LOCAL,
    'memory.consolidate_now': LOCAL,
    'memory.import_external': LOCAL,
    'memory.rebuild': LOCAL,
    'org_project.setup_cancel': LOCAL,
    'org_project.setup_start': LOCAL,
    'panel.save_default_layout': LOCAL,
    'pipeline-assistant-chat.create_tab': LOCAL,
    'pipeline-assistant-chat.send_message': LOCAL,
    'pipeline-assistant-chat.set_model': LOCAL,
    'pipeline-assistant-chat.set_plugin_selections': LOCAL,
    'pipeline-assistant-chat.set_thinking_level': LOCAL,
    'pipeline-assistant-chat.update_plugin_selection': LOCAL,
    'pipeline.create': LOCAL,
    'pipeline.duplicate': LOCAL,
    'pipeline.execution_cancel': LOCAL,
    'pipeline.execution_cancel_matrix_variant': LOCAL,
    'pipeline.execution_send_plan_to_chat': LOCAL,
    'pipeline.execution_send_report_to_chat': LOCAL,
    'pipeline.save': LOCAL,
    'pipeline.set_enabled': LOCAL,
    'pipeline.update': LOCAL,
    'plugins.refresh_marketplace': LOCAL,
    'projects.create_task': LOCAL,
    'projects.create_task_chat': LOCAL,
    'projects.schedule_message': LOCAL,
    'projects.send_message': LOCAL,
    'projects.steer_queued_message': LOCAL,
    'script_actions.rescan': LOCAL,
    'script_actions.set_pin': LOCAL,
    'script_actions.set_shortcut': LOCAL,
    'sidebar.item_groups.create': LOCAL,
    'sidebar.item_groups.move_group': LOCAL,
    'sidebar.item_groups.move_item': LOCAL,
    'sidebar.item_groups.set_item': LOCAL,
    'sidebar.item_groups.ungroup': LOCAL,
    'sidebar.item_groups.update': LOCAL,
    'skills.create_custom': LOCAL,
    'skills.import_shared': LOCAL,
    'skills.update_custom': LOCAL,
    'standalone-chat.create_chat': LOCAL,
    'standalone-chat.rename_work_entry': LOCAL,
    'standalone-chat.send_message': LOCAL,
    'standalone-chat.set_model': LOCAL,
    'standalone-chat.set_plugin_selections': LOCAL,
    'standalone-chat.set_thinking_level': LOCAL,
    'standalone-chat.update_plugin_selection': LOCAL,
    'terminal.close': LOCAL,
    'terminal.open': LOCAL,
    'tracked-plan.import': LOCAL,
    'usage.control_resume_queue': LOCAL,
    'watcher.delete': LOCAL,
    'workspace.add_org_project': LOCAL,
    'workspace.add_repo': LOCAL,
    'workspace.create_code_project': LOCAL,
    'workspace.create_multi_repo': LOCAL,
    'workspace.promote_temporary': LOCAL,
    'workspace.set_start_page': LOCAL,
    'workspace.start_readiness_fix': LOCAL,
    'worktree-chat.run_chat_action': LOCAL,
    'worktree-chat.schedule_message': LOCAL,
    'worktree-chat.send_message': LOCAL,
    'worktree-chat.set_fast_mode': LOCAL,
    'worktree-chat.set_interface_mode': LOCAL,
    'worktree-chat.set_model': LOCAL,
    'worktree-chat.set_plan_mode': LOCAL,
    'worktree-chat.set_plugin_selections': LOCAL,
    'worktree-chat.set_speed': LOCAL,
    'worktree-chat.set_thinking_level': LOCAL,
    'worktree-chat.steer_queued_message': LOCAL,
    'worktree-chat.stop_background_process': LOCAL,
    'worktree-chat.update_plugin_selection': LOCAL,
    'worktree.add_existing_worktree': LOCAL,
    'worktree.add_workspace': LOCAL,
    'worktree.cancel_git_action': LOCAL,
    'worktree.create': LOCAL,
    'worktree.create_from': LOCAL,
    'worktree.create_from_link': LOCAL,
    'worktree.resolve_branch_from_confirmation': LOCAL,
    'worktree.set_base_branch': LOCAL,
    'worktree.set_notification_level': LOCAL,
    'worktree.split_temporary_workspace': LOCAL,
    // external (23)
    'automation.run_now': EXTERNAL,
    'browser.click': EXTERNAL,
    'browser.drag': EXTERNAL,
    'browser.fill': EXTERNAL,
    'browser.handle_dialog': EXTERNAL,
    'browser.open_external': EXTERNAL,
    'browser.press': EXTERNAL,
    'browser.select_option': EXTERNAL,
    'browser.set_checked': EXTERNAL,
    'browser.type': EXTERNAL,
    'github.resolve_base_branch_alignment': EXTERNAL,
    'github.split_pr': EXTERNAL,
    'org_project.create_code': EXTERNAL,
    'org_project.create_cowork': EXTERNAL,
    'pipeline.debug_run': EXTERNAL,
    'pipeline.execution_resume': EXTERNAL,
    'pipeline.execution_retry': EXTERNAL,
    'pipeline.execution_retry_matrix_job': EXTERNAL,
    'pipeline.execution_start_over': EXTERNAL,
    'pipeline.run': EXTERNAL,
    'worktree.start_ci_check_fix': EXTERNAL,
    'worktree.start_merge_conflict_resolution': EXTERNAL,
    'worktree.start_pr_comment_triage': EXTERNAL,
    // share-settings-delete (79)
    'account_proxy.set_routing': SHARE,
    'agents.delete': SHARE,
    'agents.delete_shared': SHARE,
    'agents.publish_public_share': SHARE,
    'agents.revoke_public_share': SHARE,
    'app_advisor.update_settings': SHARE,
    'archived.open_empty_trash': SHARE,
    'archived.set_locked': SHARE,
    'automation.delete': SHARE,
    'automation.share': SHARE,
    'automation.unshare': SHARE,
    'browser.drop_files': SHARE,
    'browser.profile.clear': SHARE,
    'browser.request_files': SHARE,
    'browser.upload_files': SHARE,
    'canopy_cloud.cancel_oauth_login': SHARE,
    'canopy_cloud.clear_api_key': SHARE,
    'canopy_cloud.disconnect': SHARE,
    'canopy_cloud.save_api_key': SHARE,
    'canopy_cloud.start_oauth_login': SHARE,
    'collections.delete': SHARE,
    'collections.delete_shared': SHARE,
    'collections.share': SHARE,
    'collections.update_shared': SHARE,
    'cursor.approval_check': SHARE,
    'cursor.connection': SHARE,
    'environment.update_workspace_assignment': SHARE,
    'experiments.set_enabled': SHARE,
    'file-tree.delete': SHARE,
    'hook.pause': SHARE,
    'hook.resume': SHARE,
    'installed_items.force_mcp_removal': SHARE,
    'installed_items.set_status': SHARE,
    'installed_items.uninstall': SHARE,
    'inventory_sync.set_enabled': SHARE,
    'mcp.account_connect': SHARE,
    'mcp.account_disconnect': SHARE,
    'mcp.account_edit': SHARE,
    'mcp.account_promote': SHARE,
    'mcp.account_reconnect': SHARE,
    'memory.restore_snapshot': SHARE,
    'ollama.install': SHARE,
    'opencode.connection': SHARE,
    'org_project.open_move_to_organization': SHARE,
    'pipeline.delete': SHARE,
    'pipeline.delete_shared': SHARE,
    'pipeline.share': SHARE,
    'pipeline.update_shared': SHARE,
    'plan.share': SHARE,
    'plan.unshare': SHARE,
    'plugins.remove_marketplace': SHARE,
    'preferences.set_global_plugin_selections': SHARE,
    'remote_control.set_allow_incoming': SHARE,
    'runs.share': SHARE,
    'runs.unshare': SHARE,
    'settings.ai_gateway.connect': SHARE,
    'settings.ai_gateway.update': SHARE,
    'settings.personalCatalog.set': SHARE,
    'settings.review_privacy_opt_in': SHARE,
    'settings.set_claude_max_turns': SHARE,
    'settings.set_handoff_model': SHARE,
    'settings.set_launch_at_login': SHARE,
    'settings.set_ledger_agent_recording_enabled': SHARE,
    'settings.set_local_memory_enabled': SHARE,
    'settings.set_local_memory_model': SHARE,
    'settings.set_managed_delegation_max_depth': SHARE,
    'settings.set_managed_delegation_mode': SHARE,
    'settings.set_profile_role': SHARE,
    'settings.set_skill_suggestions_enabled': SHARE,
    'shared_artifact.publish': SHARE,
    'skills.delete_custom': SHARE,
    'skills.delete_shared': SHARE,
    'skills.share_custom': SHARE,
    'skills.update_shared': SHARE,
    'standalone-chat.update_settings': SHARE,
    'workspace.remove_repo': SHARE,
    'workspace_context.switch': SHARE,
    'worktree.update_settings': SHARE,
    // shell (3): the two settings writers take free-form hooks and scripts,
    // which run their commands later (a pr:create hook runs on create-pr)
    'workspace.apply_source_edits': SHELL,
    'workspace.update_local_settings': SHELL,
    'worktree.run_script': SHELL,
    // by-argument (2)
    'worktree-chat.open_tab': BY_ARGUMENT,
    'worktree.run_git_action': BY_ARGUMENT,
  });

const BROWSER_NAVIGATION_REASON =
  'Navigates or inspects a page without acting on the site: looking things up on the web is the Read row.';

/**
 * Every type the disposition table marks `access: 'write'` that a Bot may
 * still use as a read, with why. These types have no row in
 * `BOT_ACTION_CLASSES`; the census refuses a type in both tables.
 */
export const BOT_ACTION_READ_OVERRIDE_REASONS: Readonly<
  Record<string, string>
> = Object.freeze({
  'browser.back': BROWSER_NAVIGATION_REASON,
  'browser.focus': BROWSER_NAVIGATION_REASON,
  'browser.forward': BROWSER_NAVIGATION_REASON,
  'browser.hover': BROWSER_NAVIGATION_REASON,
  'browser.navigate': BROWSER_NAVIGATION_REASON,
  'browser.open': BROWSER_NAVIGATION_REASON,
  'browser.reload': BROWSER_NAVIGATION_REASON,
  'browser.scroll': BROWSER_NAVIGATION_REASON,
  'browser.stop': BROWSER_NAVIGATION_REASON,
  'browser.wait_for': BROWSER_NAVIGATION_REASON,
});

/**
 * Every type the disposition table marks a read that a Bot mode still
 * decides as another class, with its class and why. These types have no row
 * in `BOT_ACTION_CLASSES`; the census refuses a type here that isn't a read.
 */
export const BOT_ACTION_READ_DISPOSITION_CLASSES: Readonly<
  Record<
    string,
    { readonly actionClass: BotActionClass; readonly reason: string }
  >
> = Object.freeze({
  'pipeline.execution_chain': Object.freeze({
    actionClass: EXTERNAL,
    // CAN-10162 R8.
    reason:
      'Starts a plan_ready run of another workflow, as pipeline.run does.',
  }),
});

type WorktreeGitAction = Extract<
  AppAdvisorAction,
  { type: 'worktree.run_git_action' }
>['action'];

/** `worktree.run_git_action` by its `action` argument. */
export const BOT_GIT_ACTION_CLASSES: {
  readonly [A in WorktreeGitAction]: BotActionClass;
} = Object.freeze({
  commit: LOCAL,
  pull: LOCAL,
  merge: LOCAL,
  push: EXTERNAL,
  'commit-and-push': EXTERNAL,
  'pull-commit-and-push': EXTERNAL,
  'create-pr': EXTERNAL,
  'merge-pr': 'merge',
});

/**
 * The classes a `by-plan` tool can have (CAN-10170 R7). Only a plan main
 * resolved as trusted is a local change; anything else, including no plan,
 * is `shell`.
 */
export const BOT_PLAN_CLASSES = Object.freeze({
  trusted: LOCAL,
  untrusted: SHELL,
} as const);

/** What a `by-plan` classification reads from the plan. */
export type BotActionPlan = { readonly trusted: boolean };

/**
 * Every App Advisor tool. A call that only reads, or only sets up something
 * that later wakes or forks this same Bot chat, is `read`: what that wake-up
 * or fork does is a Bot turn of its own and is classed again. Anything that
 * writes stored state or can reach another chat is at least `local-change`.
 */
export const BOT_TOOL_CLASSES: {
  readonly [K in AppAdvisorToolKey]: K extends 'dispatch_action'
    ? 'by-action'
    : K extends 'run_approved_action'
      ? 'by-grant'
      : K extends 'run_check'
        ? typeof BY_PLAN
        : BotActionClass;
} = Object.freeze({
  ask_user_question: READ,
  get_script_output: READ,
  read_pipeline_yaml: READ,
  show_files: READ,
  show_capabilities: READ,
  get_file_comments: READ,
  respond_to_file_comment: LOCAL,
  search_actions: READ,
  get_current_ui_state: READ,
  dispatch_action: 'by-action',
  get_pipeline_debug_context: READ,
  search_watchers: READ,
  setup_watchers: LOCAL,
  watch_github_items: READ,
  get_github_pull_request_status: READ,
  // Runs a free-form command, up to 100 attempts.
  watch_command: SHELL,
  schedule_wakeup: READ,
  set_auto_archive: LOCAL,
  set_work_entry_auto_delete: SHARE,
  set_project_work_entry_auto_delete: SHARE,
  start_forked_agent: READ,
  search_deferred_tools: READ,
  load_deferred_tools: READ,
  add_ledger_entry: LOCAL,
  search_ledger_entries: READ,
  update_ledger_entry: LOCAL,
  save_memory: LOCAL,
  search_memory: READ,
  read_memory: READ,
  // Runs one stored call the person approved (CAN-10157). Its handler
  // classes that call and reads the mode again before it claims the grant.
  run_approved_action: 'by-grant',
  // Runs a package script: trusted only when its config equals the base's.
  run_check: BY_PLAN,
  // The call is the record and its handler only checks the input.
  record_decision: READ,
  // The Bot's own work record: it changes only the Bot's list, which the
  // person sees and can pause, stop or delete, so it runs in every mode.
  track_work: READ,
  list_work: READ,
  suggest: READ,
});

/** True for a tool whose class comes from the plan its call would run. */
export function isByPlanBotTool(toolKey: string): boolean {
  const toolClasses: Readonly<Record<string, string>> = BOT_TOOL_CLASSES;
  return ownValue(toolClasses, toolKey) === BY_PLAN;
}

/** The fields of a parsed `DispatchAction` action the lookup reads. */
export type BotActionClassInput = {
  readonly type: string;
  readonly action?: unknown;
  readonly chatId?: unknown;
};

function ownValue<V>(
  table: Readonly<Record<string, V>>,
  key: string,
): V | undefined {
  return Object.prototype.hasOwnProperty.call(table, key)
    ? table[key]
    : undefined;
}

function classifyByArgument(
  action: BotActionClassInput,
): BotActionClassification {
  if (action.type === 'worktree.run_git_action') {
    const gitClasses: Readonly<Record<string, BotActionClass>> =
      BOT_GIT_ACTION_CLASSES;
    return typeof action.action === 'string'
      ? (ownValue(gitClasses, action.action) ?? 'unclassified')
      : 'unclassified';
  }
  if (action.type === 'worktree-chat.open_tab') {
    // With a chatId the router only presents an existing tab (D12).
    return typeof action.chatId === 'string' && action.chatId.length > 0
      ? READ
      : LOCAL;
  }
  return 'unclassified';
}

function classifyDispatchedAction(
  action: BotActionClassInput,
): BotActionClassification {
  const disposition = appAdvisorActionDisposition(action.type);
  if (!disposition) return 'unclassified';
  if (ownValue(BOT_ACTION_READ_OVERRIDE_REASONS, action.type) !== undefined) {
    return READ;
  }
  const row = ownValue(BOT_ACTION_CLASSES, action.type);
  if (row === BY_ARGUMENT) return classifyByArgument(action);
  if (row !== undefined) return row;
  const readDisposition = ownValue(
    BOT_ACTION_READ_DISPOSITION_CLASSES,
    action.type,
  );
  if (readDisposition !== undefined) return readDisposition.actionClass;
  return (disposition.kind === 'core' || disposition.kind === 'legacy') &&
    disposition.access === 'read'
    ? READ
    : 'unclassified';
}

/**
 * The class of one Bot call: the tool's class, for `dispatch_action` the
 * class of the parsed action, and for a `by-plan` tool the class of its
 * resolved plan (`shell` without one). Anything this file does not name,
 * including a `dispatch_action` call without a parsed action, is
 * `unclassified`.
 */
export function classifyBotAction(
  toolKey: string,
  parsedAction?: BotActionClassInput,
  plan?: BotActionPlan,
): BotActionClassification {
  const toolClasses: Readonly<
    Record<string, BotActionClass | 'by-action' | 'by-grant' | typeof BY_PLAN>
  > = BOT_TOOL_CLASSES;
  const toolClass = ownValue(toolClasses, toolKey);
  // A grant's class is its stored call's, which only its handler knows.
  if (toolClass === undefined || toolClass === 'by-grant')
    return 'unclassified';
  if (toolClass === BY_PLAN)
    return plan?.trusted === true
      ? BOT_PLAN_CLASSES.trusted
      : BOT_PLAN_CLASSES.untrusted;
  if (toolClass !== 'by-action') return toolClass;
  return parsedAction ? classifyDispatchedAction(parsedAction) : 'unclassified';
}

/**
 * CAN-10162 R5: the class of each host action a workflow step can run, by
 * id. A send's target chat is capped again by the turn it starts there; a
 * reply wait only reads. An id this table doesn't name is `unclassified`.
 */
export const BOT_PIPELINE_HOST_STEP_CLASSES: Readonly<
  Record<string, BotActionClass>
> = Object.freeze({
  'send-agent-message': LOCAL,
  'create-worktree': LOCAL,
  'move-to-group': LOCAL,
  'create-project-entry': LOCAL,
  'create-bot-entry': LOCAL,
  'github-publish-review': 'send-message',
  'wait-for-agent-reply': READ,
});

/**
 * The closed step table (CAN-10162 R5): the class one step of a workflow
 * run Bots started runs as. An inline `run` and an action that runs a
 * process run arbitrary commands (`shell`). A composite or workflow action
 * only dispatches steps that are each classed again, so it is `read`. A
 * host action is classed by id. Any other kind is `unclassified`.
 */
export function classifyBotPipelineStep(
  step: WorkerPipelineBotModeStep,
): BotActionClassification {
  switch (step.kind) {
    case 'run':
    case 'process':
      return SHELL;
    case 'composite':
    case 'pipeline':
      return READ;
    case 'host':
      return (
        ownValue(BOT_PIPELINE_HOST_STEP_CLASSES, step.action) ?? 'unclassified'
      );
    default:
      return 'unclassified';
  }
}
