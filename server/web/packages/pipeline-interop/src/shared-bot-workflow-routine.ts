import { SHARED_BOT_MAX_WORKFLOW_INPUT_NAMES } from '@canopy/protocol/bots';
import { sha256Hex } from '@canopy/protocol/capability-files';
import { PIPELINE_DEFINITION_DOCUMENT_MAX_LENGTH } from '@canopy/protocol/canopy-core';
import { PIPELINE_PACKAGE_MAX_FILE_BYTES } from '@canopy/protocol/pipelines';
import {
  PIPELINE_TARGET_NO_PROJECT_SCOPE_ERROR,
  resolveAutomationTargetRequirement,
} from './automation-target';
import { getTriggerTypes, type Pipeline } from './document';
import { normalizePipeline } from './normalize-pipeline';
import { parsePipelineText } from './parse-pipeline';
import {
  getNormalizedTriggerInputDefs,
  resolvePipelineInputs,
} from './pipeline-inputs';
import {
  SCHEDULE_BOT_GROUP_MESSAGE,
  SCHEDULE_TRIGGER_REQUIRED_MESSAGE,
  scheduleRunEvent,
} from './schedule-run-event';

export { SHARED_BOT_MAX_WORKFLOW_INPUT_NAMES };

export interface SharedBotWorkflowRoutineCandidate {
  rawPipeline: string;
  pipelineContentHash: string;
  inputNames: readonly string[];
}

export type SharedBotWorkflowRoutineCheck =
  | { ok: true }
  | { ok: false; error: string };

export const SHARED_BOT_COPY_ID_PLACEHOLDER = `bot_${'0'.repeat(26)}`;

export const SHARED_BOT_WORKFLOW_UNREADABLE_MESSAGE =
  "This workflow couldn't be read. Fix it on its page, then share the Bot again.";
export const SHARED_BOT_WORKFLOW_HASH_MESSAGE =
  'This workflow changed after it was shared. Share the Bot again.';
export const SHARED_BOT_WORKFLOW_STEP_MESSAGE =
  "This workflow uses a step or setting a shared Bot can't carry. A shared routine can start a chat in its Bot, send that chat a message and run an agent prompt.";
export const SHARED_BOT_WORKFLOW_BINDING_MESSAGE =
  "Each step that names a Bot must use the routine's bot_id input, and each Send message step must use the task and chat a Start chat step created.";
export const SHARED_BOT_WORKFLOW_MANUAL_MESSAGE =
  "This workflow has no Manual trigger, which a shared Bot's routine needs.";
export const SHARED_BOT_WORKFLOW_BOT_INPUT_MESSAGE =
  "This workflow needs a text input named bot_id with no default, which a shared Bot's routine sets to its copy of the Bot.";
export const SHARED_BOT_WORKFLOW_INPUT_NAME_MESSAGE =
  "This routine sets an input its workflow's Manual trigger doesn't have. Remove it from the routine, then share the Bot again.";
export const SHARED_BOT_WORKFLOW_INPUTS_MESSAGE =
  "This workflow has a required input with no default. A shared Bot doesn't carry input values, so give the input a default.";

const START_CHAT_STEP = 'builtin/create-bot-entry';

export const SHARED_BOT_WORKFLOW_STEPS: Readonly<
  Record<
    string,
    {
      readonly required: readonly string[];
      readonly optional: readonly string[];
    }
  >
> = {
  [START_CHAT_STEP]: { required: ['bot_id'], optional: ['title'] },
  'builtin/send-agent-message': {
    required: ['bot_id', 'task_id', 'text'],
    optional: [
      'chat_id',
      'new_chat',
      'literal_text',
      'thinking_effort',
      'fast_mode',
      'plan_mode',
    ],
  },
  'builtin/agent-prompt': {
    required: ['prompt'],
    optional: [
      'system_prompt',
      'thinking_effort',
      'fast_mode',
      'max_turns',
      'structured_output_schema',
    ],
  },
};

const PIPELINE_KEYS: ReadonlySet<string> = new Set([
  'name',
  'description',
  'icon',
  'version',
  'scope',
  'on',
  'jobs',
]);
const JOB_KEYS: ReadonlySet<string> = new Set([
  'name',
  'needs',
  'if',
  'outputs',
  'timeout_minutes',
  'continue_on_error',
  'steps',
]);
const STEP_KEYS: ReadonlySet<string> = new Set([
  'id',
  'name',
  'if',
  'uses',
  'with',
  'continue_on_error',
  'timeout_minutes',
]);

const BOT_INPUT_REFERENCE = /^\$\{\{\s*inputs\.bot_id\s*\}\}$/;
const START_CHAT_OUTPUT_REFERENCE =
  /^\$\{\{\s*steps\.([A-Za-z0-9_-]+)\.outputs\.(task_id|chat_id)\s*\}\}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isScalar(value: unknown): boolean {
  return (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  );
}

function onlyKeys(
  value: Record<string, unknown>,
  allowed: ReadonlySet<string>,
): boolean {
  return Object.keys(value).every((key) => allowed.has(key));
}

function namesStartChatOutput(
  value: unknown,
  key: 'task_id' | 'chat_id',
  startChatSteps: ReadonlySet<string>,
): boolean {
  if (typeof value !== 'string') return false;
  const match = START_CHAT_OUTPUT_REFERENCE.exec(value);
  return match !== null && match[2] === key && startChatSteps.has(match[1]);
}

function sharesANode(root: unknown): boolean {
  const seen = new WeakSet<object>();
  const pending: unknown[] = [root];
  while (pending.length > 0) {
    const node = pending.pop();
    if (typeof node !== 'object' || node === null) continue;
    if (seen.has(node)) return true;
    seen.add(node);
    const children: unknown[] = Object.values(node);
    for (const child of children) pending.push(child);
  }
  return false;
}

function carriedContentProblem(pipeline: Pipeline): string | null {
  const document: Record<string, unknown> = { ...pipeline };
  if (!onlyKeys(document, PIPELINE_KEYS))
    return SHARED_BOT_WORKFLOW_STEP_MESSAGE;
  const jobs: unknown = pipeline.jobs;
  if (!isRecord(jobs)) return SHARED_BOT_WORKFLOW_UNREADABLE_MESSAGE;
  for (const job of Object.values(jobs)) {
    if (!isRecord(job) || !onlyKeys(job, JOB_KEYS))
      return SHARED_BOT_WORKFLOW_STEP_MESSAGE;
    if (!Array.isArray(job.steps))
      return SHARED_BOT_WORKFLOW_UNREADABLE_MESSAGE;
    const steps: readonly unknown[] = job.steps;
    const startChatSteps = new Set<string>();
    for (const step of steps) {
      if (!isRecord(step) || !onlyKeys(step, STEP_KEYS))
        return SHARED_BOT_WORKFLOW_STEP_MESSAGE;
      const uses = step.uses;
      const contract =
        typeof uses === 'string' &&
        Object.prototype.hasOwnProperty.call(SHARED_BOT_WORKFLOW_STEPS, uses)
          ? SHARED_BOT_WORKFLOW_STEPS[uses]
          : undefined;
      if (contract === undefined) return SHARED_BOT_WORKFLOW_STEP_MESSAGE;
      const inputs: unknown = step.with ?? {};
      if (!isRecord(inputs)) return SHARED_BOT_WORKFLOW_STEP_MESSAGE;
      if (uses === START_CHAT_STEP && 'group' in inputs)
        return SCHEDULE_BOT_GROUP_MESSAGE;
      const keys = Object.keys(inputs);
      if (
        keys.some(
          (key) =>
            !contract.required.includes(key) &&
            !contract.optional.includes(key),
        ) ||
        contract.required.some((key) => !keys.includes(key)) ||
        keys.some((key) => !isScalar(inputs[key]))
      )
        return SHARED_BOT_WORKFLOW_STEP_MESSAGE;
      if (
        'bot_id' in inputs &&
        !(
          typeof inputs.bot_id === 'string' &&
          BOT_INPUT_REFERENCE.test(inputs.bot_id)
        )
      )
        return SHARED_BOT_WORKFLOW_BINDING_MESSAGE;
      if (
        ('task_id' in inputs &&
          !namesStartChatOutput(inputs.task_id, 'task_id', startChatSteps)) ||
        ('chat_id' in inputs &&
          !namesStartChatOutput(inputs.chat_id, 'chat_id', startChatSteps))
      )
        return SHARED_BOT_WORKFLOW_BINDING_MESSAGE;
      if (uses === START_CHAT_STEP && typeof step.id === 'string')
        startChatSteps.add(step.id);
    }
  }
  return null;
}

function scheduleProblem(
  pipeline: Pipeline,
  inputNames: readonly string[],
): string | null {
  const event = scheduleRunEvent(getTriggerTypes(pipeline.on));
  if (event === 'unsupported') return SCHEDULE_TRIGGER_REQUIRED_MESSAGE;
  if (event !== 'dispatch') return SHARED_BOT_WORKFLOW_MANUAL_MESSAGE;
  const target = resolveAutomationTargetRequirement(
    'worktree_pipeline',
    undefined,
    { status: 'resolved', scopes: pipeline.scope },
    'global',
  );
  if (target.status !== 'resolved')
    return target.status === 'error' &&
      target.error === PIPELINE_TARGET_NO_PROJECT_SCOPE_ERROR
      ? PIPELINE_TARGET_NO_PROJECT_SCOPE_ERROR
      : SHARED_BOT_WORKFLOW_UNREADABLE_MESSAGE;
  const declared =
    getNormalizedTriggerInputDefs(normalizePipeline(pipeline), event) ?? {};
  const has = (name: string): boolean =>
    Object.prototype.hasOwnProperty.call(declared, name);
  const botInput = has('bot_id') ? declared.bot_id : undefined;
  if (
    botInput === undefined ||
    (botInput.type !== undefined && botInput.type !== 'string') ||
    botInput.default !== undefined
  )
    return SHARED_BOT_WORKFLOW_BOT_INPUT_MESSAGE;
  if (inputNames.some((name) => name === 'bot_id' || !has(name)))
    return SHARED_BOT_WORKFLOW_INPUT_NAME_MESSAGE;
  try {
    resolvePipelineInputs(declared, { bot_id: SHARED_BOT_COPY_ID_PLACEHOLDER });
  } catch {
    return SHARED_BOT_WORKFLOW_INPUTS_MESSAGE;
  }
  return null;
}

async function routineProblem(raw: unknown): Promise<string | null> {
  if (!isRecord(raw)) return SHARED_BOT_WORKFLOW_UNREADABLE_MESSAGE;
  const { rawPipeline, pipelineContentHash, inputNames } = raw;
  if (
    typeof rawPipeline !== 'string' ||
    typeof pipelineContentHash !== 'string' ||
    !Array.isArray(inputNames)
  )
    return SHARED_BOT_WORKFLOW_UNREADABLE_MESSAGE;
  const names: readonly unknown[] = inputNames;
  const bytes = new TextEncoder().encode(rawPipeline);
  if (
    bytes.length > PIPELINE_PACKAGE_MAX_FILE_BYTES ||
    rawPipeline.length > PIPELINE_DEFINITION_DOCUMENT_MAX_LENGTH ||
    names.length > SHARED_BOT_MAX_WORKFLOW_INPUT_NAMES ||
    !names.every((name): name is string => typeof name === 'string')
  )
    return SHARED_BOT_WORKFLOW_UNREADABLE_MESSAGE;
  if ((await sha256Hex(bytes)) !== pipelineContentHash)
    return SHARED_BOT_WORKFLOW_HASH_MESSAGE;
  let pipeline: Pipeline;
  try {
    pipeline = parsePipelineText(rawPipeline);
  } catch {
    return SHARED_BOT_WORKFLOW_UNREADABLE_MESSAGE;
  }
  if (sharesANode(pipeline)) return SHARED_BOT_WORKFLOW_UNREADABLE_MESSAGE;
  return carriedContentProblem(pipeline) ?? scheduleProblem(pipeline, names);
}

export async function checkSharedBotWorkflowRoutine(
  candidate: unknown,
): Promise<SharedBotWorkflowRoutineCheck> {
  let problem: string | null;
  try {
    problem = await routineProblem(candidate);
  } catch {
    problem = SHARED_BOT_WORKFLOW_UNREADABLE_MESSAGE;
  }
  return problem === null ? { ok: true } : { ok: false, error: problem };
}
