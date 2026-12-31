/**
 * The Setup layouts for actions whose inputs are plain values (CAN-7836
 * phase 05), each as the inputs its action reads: names, defaults and the
 * values its runner accepts.
 */
import { THINKING_LEVELS } from '@canopy/protocol/thinking';
import type { ActionSetupSpec } from './action-setup';
import type { WorkflowStepInputs } from './ask-an-agent-setup';

function isSet(inputs: WorkflowStepInputs, key: string): boolean {
  const value = inputs[key];
  return value !== undefined && String(value).trim() !== '';
}

/**
 * `expected_status` as the web request runner reads it: a comma list of
 * status codes and inclusive `start-end` ranges.
 */
export function expectedStatusProblem(text: string): string | null {
  for (const part of text.split(',')) {
    const trimmed = part.trim();
    if (trimmed === '') continue;
    const dash = trimmed.indexOf('-');
    if (dash > 0) {
      const start = Number(trimmed.slice(0, dash));
      const end = Number(trimmed.slice(dash + 1));
      if (
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) ||
        start > end
      )
        return `“${trimmed}” isn’t a range of status codes, like 200-299.`;
      continue;
    }
    if (!Number.isSafeInteger(Number(trimmed)))
      return `“${trimmed}” isn’t a status code, like 200.`;
  }
  return null;
}

/** Check quality (`builtin/quality-gate`). */
export const CHECK_QUALITY_SETUP: ActionSetupSpec = {
  action: 'quality-gate',
  fields: [
    {
      kind: 'textarea',
      key: 'text',
      label: 'Text',
      description: 'What the agent scores.',
      placeholder: '${{ steps.draft.outputs.result }}',
    },
    {
      kind: 'textarea',
      key: 'criteria',
      label: 'Criteria',
      description: 'What a passing text does.',
    },
    {
      kind: 'slider',
      key: 'threshold',
      label: 'Passing score',
      min: 0,
      max: 100,
      defaultValue: 80,
    },
    {
      kind: 'model',
      key: 'model',
      label: 'Model',
      claudeOnly: true,
      defaultLabel: 'Default model',
    },
  ],
  notes: (inputs) =>
    isSet(inputs, 'text_file')
      ? [
          'The step scores the file in text_file, which wins over the text here.',
        ]
      : [],
};

/** Create pull request (`builtin/github-create-pr`). */
export const CREATE_PULL_REQUEST_SETUP: ActionSetupSpec = {
  action: 'github-create-pr',
  fields: [
    {
      kind: 'model',
      key: 'pr_model',
      blankOverrides: true,
      label: 'Model',
      description: 'Writes the title and description.',
      defaultLabel: 'Your pull request model',
    },
    {
      kind: 'thinking',
      key: 'pr_thinking_level',
      blankOverrides: true,
      label: 'Thinking',
      levels: THINKING_LEVELS,
      defaultLabel: 'Your pull request setting',
    },
    {
      kind: 'textarea',
      key: 'pr_instructions',
      label: 'Instructions',
      description: 'How to write the title and description.',
      // Empty is an override of your instructions, not the same as none.
      unsetLabel: 'Use your pull request instructions',
    },
    {
      kind: 'select',
      key: 'pr_instruction_mode',
      blankOverrides: true,
      label: 'Instructions are',
      defaultLabel: 'Your pull request setting',
      // With the step's instructions, the action adds them to, or puts them
      // in place of, its own built-in instructions (not your saved ones).
      options: [
        { value: 'append', label: 'Added to the built-in instructions' },
        {
          value: 'replace',
          label: 'Used instead of the built-in instructions',
        },
      ],
    },
  ],
};

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];

/**
 * Why `fetch` would refuse this header, or null: a name is an HTTP token,
 * and a value is Latin-1 text with no line breaks or NUL.
 */
export function headerRowProblem(name: string, value: string): string | null {
  if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name))
    return `“${name}” isn’t a header name. Use letters, digits and - _ . with no spaces.`;
  if (/[\r\n\0]/.test(value))
    return `The value for “${name}” can’t have line breaks.`;
  // Sent as bytes: a character past U+00FF (an emoji) can't be.
  if (Array.from(value).some((char) => (char.codePointAt(0) ?? 0) > 0xff))
    return `The value for “${name}” has a character a header can’t send, like an emoji.`;
  return null;
}

/** Send web request (`builtin/http-request`). */
export const SEND_WEB_REQUEST_SETUP: ActionSetupSpec = {
  action: 'http-request',
  fields: [
    {
      kind: 'text',
      key: 'url',
      label: 'URL',
      placeholder: 'https://example.com/hook',
      mono: true,
      required: true,
    },
    {
      kind: 'select',
      key: 'method',
      label: 'Method',
      defaultLabel: 'GET',
      // The runner reads the method in any case.
      normalize: (value) => value.trim().toUpperCase(),
      options: METHODS.map((method) => ({ value: method, label: method })),
    },
    {
      kind: 'record',
      key: 'headers',
      label: 'Headers',
      nameLabel: 'Header',
      valueLabel: 'Value',
      checkRow: headerRowProblem,
    },
    {
      kind: 'textarea',
      key: 'body',
      label: 'Body',
      mono: true,
      // An empty body is still sent, with its content type.
      unsetLabel: 'Send no body',
    },
    {
      kind: 'text',
      key: 'content_type',
      label: 'Content type',
      placeholder: 'application/json',
      mono: true,
    },
    {
      kind: 'integer',
      key: 'timeout_seconds',
      label: 'Timeout in seconds',
      min: 0,
      placeholder: '30',
    },
    {
      kind: 'integer',
      key: 'retries',
      label: 'Retries',
      min: 0,
      placeholder: '0',
    },
    {
      kind: 'text',
      key: 'expected_status',
      label: 'Expected status',
      description: 'Codes and ranges, like 200, 201-204. Blank takes any.',
      placeholder: '200-299',
      mono: true,
      check: expectedStatusProblem,
    },
  ],
  notes: (inputs) =>
    isSet(inputs, 'body_file')
      ? ['The step sends the file in body_file, which wins over the body here.']
      : [],
  // Node refuses a GET or HEAD request with a body (an empty one included).
  conflict: (inputs) => {
    const method = String(inputs.method ?? '')
      .trim()
      .toUpperCase();
    const bodied = inputs.body !== undefined || isSet(inputs, 'body_file');
    return (method === '' || method === 'GET' || method === 'HEAD') && bodied
      ? 'A GET or HEAD request can’t send a body. Choose Send no body first, or another method.'
      : null;
  },
};

/** Ask for input (`builtin/request-input`). */
export const REQUEST_INPUT_SETUP: ActionSetupSpec = {
  action: 'request-input',
  fields: [
    { kind: 'text', key: 'title', label: 'Title' },
    {
      kind: 'textarea',
      key: 'message',
      label: 'Message',
      // The action sends the message as one line.
      description: 'Line breaks show as spaces.',
    },
    {
      kind: 'input-rows',
      key: 'fields',
      label: 'Inputs',
      description: 'What the run asks for before it goes on.',
    },
  ],
};

/**
 * Run another workflow (`builtin/run-pipeline`). The host fills in its
 * workflows and the chosen one's inputs.
 */
export const RUN_WORKFLOW_SETUP: ActionSetupSpec = {
  action: 'run-pipeline',
  fields: [
    {
      kind: 'workflow',
      key: 'pipeline',
      label: 'Workflow',
      description:
        'Your saved and bundled workflows. To run a project workflow, choose Another workflow and enter its file name.',
      defaultLabel: 'Choose a workflow',
    },
    { kind: 'workflow-inputs', key: 'inputs', label: 'Inputs' },
  ],
  notes: (inputs) =>
    isSet(inputs, 'pipeline_yaml')
      ? [
          isSet(inputs, 'pipeline')
            ? 'The workflow chosen here wins over pipeline_yaml.'
            : 'The step runs the workflow in pipeline_yaml, in More inputs.',
        ]
      : [],
};

/** Every action Setup spec, by the bundled action it edits. */
export const ACTION_SETUP_SPECS: readonly ActionSetupSpec[] = [
  CHECK_QUALITY_SETUP,
  CREATE_PULL_REQUEST_SETUP,
  SEND_WEB_REQUEST_SETUP,
  REQUEST_INPUT_SETUP,
  RUN_WORKFLOW_SETUP,
];

export function actionSetupSpec(action: string): ActionSetupSpec | null {
  return ACTION_SETUP_SPECS.find((spec) => spec.action === action) ?? null;
}
