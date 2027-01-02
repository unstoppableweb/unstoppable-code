import type { JsonValue } from '../node/codex-runtime/generated/serde_json/JsonValue';

export const PIPELINE_LIST_DESCRIPTION =
  'List the pipelines currently visible in the Pipelines page, including user, bundled, project, and currently loaded shared rows. Use the returned locator fields when opening a row.';

export const PIPELINE_OPEN_DESCRIPTION =
  'Open a pipeline from the visible pipeline list. Pass the source-aware locator returned by ListPipelines.';

export const PIPELINE_CREATE_DESCRIPTION =
  'Create a new draft pipeline in the live editor.';

export const PIPELINE_GET_CURRENT_DESCRIPTION =
  'Read the current live pipeline editor state, including YAML, dirty state, readonly status, and validation issues.';

export const PIPELINE_SET_YAML_DESCRIPTION =
  'Replace the live pipeline editor YAML and auto-save it to disk. Read the current state first, then submit the complete desired YAML.';

export const PIPELINE_SAVE_DESCRIPTION =
  'Save the current live pipeline draft to disk.';

export const NAVIGATION_TO_LIST_DESCRIPTION =
  'Navigate from the pipeline editor back to the pipeline list.';

export const WORKFLOW_ATTACHMENT_READ_DESCRIPTION =
  'Read a file the user attached to this chat, by the blobId the message lists. Returns text files as text and images as an image; other file types are described but not shown. Only files attached in this chat can be read.';
export const PIPELINE_GET_ACTION_DEFINITION_DESCRIPTION =
  'Return the raw action.yml definition (inputs, outputs, runtime) for a bundled builtin pipeline action used via "use: builtin/<name>". Accepts the name with or without the "builtin/" prefix (e.g. "agent-prompt" or "builtin/agent-prompt").';

const AUTOMATION_SCHEDULE_HELP =
  'schedule is { kind: "cron", expression: "<five cron fields>", timezone: "local" } for recurrence or { kind: "one_time", runAt: "<ISO timestamp>", timezone: "local" } for a single future run.';

const AUTOMATION_ACTION_HELP =
  'To run a workflow, action is { type: "worktree_pipeline", pipelineId, pipelineSource, inputs? }, with pipelineId and its source ("user", "bundled" or "curated") from ListPipelines. A shared workflow cannot be scheduled with this tool; ask the user to schedule it from the Workflows → Library tab. A workflow that declares scope: global uses target: { kind: "global" } and no workspaceId. Otherwise set workspaceId to the project id, which the user or an existing schedule from ListAutomations supplies, and optionally target: { kind: "new_worktree" | "project" | "task", taskId }. Chat prompt actions (worktree_prompt, standalone_prompt, app_advisor_prompt) are also accepted. Agents cannot set ifCommand.';

export const AUTOMATION_LIST_DESCRIPTION =
  'List the schedules (scheduled and triggered activities) in the selected owner, with their schedules, actions and, unless includeRuns is false, recent runs.';

export const AUTOMATION_GET_DESCRIPTION =
  'Read one schedule by id from ListAutomations, including its schedule, action and recent runs.';

export const AUTOMATION_CREATE_DESCRIPTION = `Create a schedule that runs a workflow or prompt. Use it when the user asks to schedule a workflow or create a schedule; do not write schedule YAML into a pipeline. input needs name, schedule and action; enabled defaults to true. ${AUTOMATION_SCHEDULE_HELP} ${AUTOMATION_ACTION_HELP} The result names the saved schedule, which the user can view and edit on the Workflows → Library tab.`;

export const AUTOMATION_UPDATE_DESCRIPTION = `Change an existing schedule by id. patch takes any of name, schedule, action and enabled; set enabled to false to pause it. Read it with GetAutomation first. ${AUTOMATION_SCHEDULE_HELP}`;

export const emptyArgsJsonSchema: JsonValue = {
  type: 'object',
  properties: {},
  additionalProperties: false,
};

export const pipelineOpenJsonSchema: JsonValue = {
  type: 'object',
  properties: {
    pipelineId: {
      type: 'string',
      description:
        'Pipeline id from ListPipelines for user, bundled, or project rows.',
    },
    cwd: {
      type: 'string',
      description: 'Project cwd for project-sourced rows, when provided.',
    },
    pipelineFilePath: {
      type: 'string',
      description: 'On-disk pipeline file path for user/bundled/project rows.',
    },
    sharedRemoteId: {
      type: 'string',
      description:
        'Remote id for shared pipeline rows. Shared rows can be opened with this field alone.',
    },
  },
  additionalProperties: false,
};

export const pipelineSetYamlJsonSchema: JsonValue = {
  type: 'object',
  required: ['yaml'],
  properties: {
    yaml: {
      type: 'string',
      description:
        'Complete replacement pipeline YAML to put in the live editor and auto-save.',
    },
  },
  additionalProperties: false,
};

export const workflowAttachmentReadJsonSchema: JsonValue = {
  type: 'object',
  required: ['blobId'],
  properties: {
    blobId: {
      type: 'string',
      description: 'The blobId of an attached file, as the message lists it.',
    },
  },
  additionalProperties: false,
};

export const pipelineGetActionDefinitionJsonSchema: JsonValue = {
  type: 'object',
  required: ['name'],
  properties: {
    name: {
      type: 'string',
      description:
        'Builtin action name, with or without the "builtin/" prefix (e.g. "agent-prompt" or "builtin/agent-prompt").',
    },
  },
  additionalProperties: false,
};

const automationScheduleJsonSchema: JsonValue = {
  type: 'object',
  description:
    '{ kind: "cron", expression, timezone: "local" } or { kind: "one_time", runAt, timezone: "local" }.',
};

const automationActionJsonSchema: JsonValue = {
  type: 'object',
  description:
    'What the schedule runs, with a type such as "worktree_pipeline" to run a workflow.',
};

export const automationListJsonSchema: JsonValue = {
  type: 'object',
  properties: {
    includeRuns: {
      type: 'boolean',
      description: 'Include recent runs. Defaults to true.',
    },
  },
  additionalProperties: false,
};

export const automationGetJsonSchema: JsonValue = {
  type: 'object',
  required: ['id'],
  properties: {
    id: { type: 'string', description: 'Schedule id from ListAutomations.' },
  },
  additionalProperties: false,
};

export const automationCreateJsonSchema: JsonValue = {
  type: 'object',
  required: ['input'],
  properties: {
    input: {
      type: 'object',
      required: ['name', 'schedule', 'action'],
      properties: {
        name: { type: 'string', description: 'Schedule name.' },
        schedule: automationScheduleJsonSchema,
        action: automationActionJsonSchema,
        enabled: {
          type: 'boolean',
          description: 'Whether it runs on its schedule. Defaults to true.',
        },
      },
      additionalProperties: false,
    },
  },
  additionalProperties: false,
};

export const automationUpdateJsonSchema: JsonValue = {
  type: 'object',
  required: ['id', 'patch'],
  properties: {
    id: { type: 'string', description: 'Schedule id from ListAutomations.' },
    patch: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        schedule: automationScheduleJsonSchema,
        action: automationActionJsonSchema,
        enabled: { type: 'boolean' },
      },
      additionalProperties: false,
    },
  },
  additionalProperties: false,
};
