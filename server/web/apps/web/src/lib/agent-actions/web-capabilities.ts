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

export const WEB_PROJECT_WRITE_TYPES = [
  'projects.send_message',
  'projects.create_task',
  'projects.create_task_chat',
] as const satisfies readonly ProjectWriteAction['type'][];

export const WEB_AGENT_ACTION_CAPABILITIES: AgentActionHostCapabilities = {
  executionScope: 'worktree',
  botsRegistry: false,
  actionTypes: [
    'models.list',
    ...PULL_REQUEST_ACTION_TYPES,
    ...PULL_REQUEST_REVIEW_ACTION_TYPES,
    ...TRANSCRIPT_READ_ACTION_TYPES,
    ...PROJECT_DISCOVERY_TYPES,
    ...PROJECT_READ_TYPES,
    ...WEB_PROJECT_WRITE_TYPES,
    ...CHAT_CONTROL_ACTION_TYPES,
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
