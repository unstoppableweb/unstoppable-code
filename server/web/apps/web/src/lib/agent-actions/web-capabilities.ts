import {
  CHAT_CONTROL_ACTION_TYPES,
  CLOUD_PIPELINE_EXECUTION_TYPES,
  CLOUD_PIPELINE_TYPES,
  PROJECT_DISCOVERY_TYPES,
  PROJECT_READ_TYPES,
  PULL_REQUEST_ACTION_TYPES,
  PULL_REQUEST_REVIEW_ACTION_TYPES,
  SETTINGS_ACTION_TYPES,
  TRANSCRIPT_READ_ACTION_TYPES,
  type AgentActionHostCapabilities,
  type ProjectWriteAction,
} from '@canopy/agent-actions';

/** The project writes cloud chats offer (CAN-6308). */
export const WEB_PROJECT_WRITE_TYPES = [
  'projects.send_message',
  'projects.create_task',
  'projects.create_task_chat',
] as const satisfies readonly ProjectWriteAction['type'][];

/**
 * What a cloud chat's agent surface offers. A new worktree is a new task;
 * chat-completion watchers target chats in the current workspace, project
 * chat watchers (completion and new chats) the owner's cloud projects with
 * the calling chat's project's owner, and pipeline-completion watchers the
 * cloud runs the chat's task started; a poller delivers them all. Watcher
 * details and a fork's follow-up reach the
 * model as hidden context beside a visible notice. Transcript reads serve
 * the owner's chats in the current workspace. The projects family offers
 * discovery, reads, sends and task and chat creation in the owner's cloud
 * projects with the calling chat's project's owner; steering and scheduled
 * sends are not offered. `pipeline.run` starts every run in the cloud, with
 * no project, and the execution actions list, read and control the runs the
 * chat's task started. GetGitHubPullRequestStatus reads pull requests with
 * the owner's GitHub connection. ScheduleWakeup wakes the calling chat once
 * after a delay, through the same poller (CAN-6311). SaveMemory,
 * SearchMemory and ReadMemory reach the owner's synced user memory; a cloud
 * chat has no workspace memory (CAN-6314). The Feed tools record in the
 * owner's cloud Ledger as the calling chat, while the owner's rollout flag
 * is on. The managed delegation tools start and control the chat's
 * delegates through the web core, for a chat whose owner has the rollout flag
 * (CAN-6301). The settings actions (CAN-6315) answer `settings.open` with a
 * web settings link and read the owner's AI gateways, while the owner's
 * rollout flag is on (`webAgentActionCapabilities` drops them otherwise); a
 * gateway change is refused, since a cloud chat cannot show the confirmation
 * it needs.
 */
export const WEB_AGENT_ACTION_CAPABILITIES: AgentActionHostCapabilities = {
  executionScope: 'worktree',
  botsRegistry: false,
  actionTypes: [
    // The other environment actions are retired; projects.* replaces them.
    'models.list',
    ...PULL_REQUEST_ACTION_TYPES,
    ...PULL_REQUEST_REVIEW_ACTION_TYPES,
    ...TRANSCRIPT_READ_ACTION_TYPES,
    ...PROJECT_DISCOVERY_TYPES,
    ...PROJECT_READ_TYPES,
    ...WEB_PROJECT_WRITE_TYPES,
    ...CHAT_CONTROL_ACTION_TYPES,
    // A cloud chat has no local workflow history: no pipeline.history.
    ...CLOUD_PIPELINE_TYPES,
    ...CLOUD_PIPELINE_EXECUTION_TYPES,
    ...SETTINGS_ACTION_TYPES,
  ],
  chatCreatePlacements: ['current', 'new_worktree'],
  watcherTriggers: [
    'worktree_chat_completion',
    'worktree_pipeline_completion',
    'project_task_chat_completion',
    'project_new_chat_started',
    'scheduled_wakeup',
  ],
  watcherTargetScope: 'current_workspace',
  split: { forked: true, branched: false },
  hiddenInstructions: true,
  limits: true,
  pipelineRunLocations: ['cloud'],
  pullRequestStatus: true,
  scheduleWakeup: true,
  memory: 'synced_user',
  feed: true,
  managedDelegation: true,
};

const SETTINGS_TYPES: ReadonlySet<string> = new Set(SETTINGS_ACTION_TYPES);

/**
 * The cloud capabilities for one session: without the settings actions
 * while the owner's `canopy-cloud-agent-settings` flag is off. The settings
 * family stays registered either way, so the schema is still recognized.
 */
export function webAgentActionCapabilities(options: {
  readonly settings: boolean;
}): AgentActionHostCapabilities {
  return options.settings
    ? WEB_AGENT_ACTION_CAPABILITIES
    : {
        ...WEB_AGENT_ACTION_CAPABILITIES,
        actionTypes: WEB_AGENT_ACTION_CAPABILITIES.actionTypes.filter(
          (type) => !SETTINGS_TYPES.has(type),
        ),
      };
}
