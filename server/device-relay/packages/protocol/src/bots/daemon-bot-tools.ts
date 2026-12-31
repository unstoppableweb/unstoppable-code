import type { WorkerAgentBotDaemonTool } from '../canopy-core/worker/agent-host-requests';

export interface BotDaemonToolRule {
  readonly name: string;
  readonly actionClass: 'read' | 'local-change' | 'shell';
  readonly mailTurnRead: boolean;
}

const read = (name: string, mailTurnRead = true): BotDaemonToolRule =>
  Object.freeze({ name, actionClass: 'read', mailTurnRead });
const change = (name: string): BotDaemonToolRule =>
  Object.freeze({ name, actionClass: 'local-change', mailTurnRead: false });

export const BOT_DAEMON_TOOL_RULES: Readonly<
  Record<WorkerAgentBotDaemonTool, BotDaemonToolRule>
> = Object.freeze({
  get_script_output: read('GetScriptOutput'),
  show_files: read('ShowFiles'),
  get_file_comments: read('GetFileComments'),
  respond_to_file_comment: change('RespondToFileComment'),
  get_pipeline_debug_context: read('GetPipelineDebugContext'),
  add_ledger_entry: change('AddFeedEntry'),
  search_ledger_entries: read('SearchFeedEntries'),
  update_ledger_entry: change('UpdateFeedEntry'),
  record_decision: read('RecordDecision'),
  track_work: read('TrackWork', false),
  list_work: read('ListWork', false),
  suggest: read('Suggest', false),
  read_pipeline_yaml: read('ReadPipelineYaml'),
  search_watchers: read('SearchWatchers'),
  setup_watchers: change('SetupWatchers'),
  watch_github_items: read('WatchGitHubItems', false),
  schedule_wakeup: read('ScheduleWakeup', false),
  watch_command: Object.freeze({
    name: 'WatchCommand',
    actionClass: 'shell',
    mailTurnRead: false,
  }),
});
