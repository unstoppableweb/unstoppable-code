/**
 * The install gate for one shared Bot workflow routine (CAN-9550): whether a
 * routine can be created and run on the recipient's fresh Bot copy using
 * only what the share carries. The share carries the workflow's text and its
 * hash, plus the names of the inputs the creator set; their values never
 * travel. On the copy the routine runs with one provided input, `bot_id`,
 * set to the copy's own id, and every other input takes its default.
 *
 * The rules are an allow-list of carried content: a workflow may use only
 * the keys and steps listed here, and each step that names a Bot, task or
 * chat must name the copy's own. Anything else, such as a child workflow, a
 * file, a plugin collection or a model alias, would be resolved against
 * the recipient's computer, so it is refused. Where the desktop refuses the
 * same thing when a person creates a routine, the same message is used.
 * Refusals never quote the workflow or its inputs.
 *
 * This says the workflow text references only what the share carries. It
 * does not promise the run succeeds: the run still uses the recipient's
 * default model, Claude settings and environment, as a local routine does.
 */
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

// One bound for the document shape check and this gate (W0).
export { SHARED_BOT_MAX_WORKFLOW_INPUT_NAMES };

/** What a share carries for one workflow routine. */
export interface SharedBotWorkflowRoutineCandidate {
  rawPipeline: string;
  /** Lowercase hex SHA-256 of `rawPipeline`'s UTF-8 bytes. */
  pipelineContentHash: string;
  /** The inputs the creator set on the routine, by name only. */
  inputNames: readonly string[];
}

export type SharedBotWorkflowRoutineCheck =
  | { ok: true }
  | { ok: false; error: string };

/**
 * Stands in for the copy's id, which the installer sets as `bot_id`. A
 * valid custom Bot id that no Bot has (a ULID of time zero), so the check
 * never depends on the sharer's id.
 */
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

/** The steps a shared workflow may use, each with its closed `with` keys. */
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

/**
 * Whether a step output reference names `key` of an earlier Start chat step
 * of the same job.
 */
function namesStartChatOutput(
  value: unknown,
  key: 'task_id' | 'chat_id',
  startChatSteps: ReadonlySet<string>,
): boolean {
  if (typeof value !== 'string') return false;
  const match = START_CHAT_OUTPUT_REFERENCE.exec(value);
  return match !== null && match[2] === key && startChatSteps.has(match[1]);
}

/**
 * Whether any object or list is reached twice. A YAML alias parses to a
 * shared reference, so one line of text can stand for a large tree; this
 * single pass visits each node once, so the checks after it, and the
 * normalizer, only ever see as much as the text spells out.
 */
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

/** W3 to W5: the allow-list walk over every job and step. */
function carriedContentProblem(pipeline: Pipeline): string | null {
  // `parsePipelineText` checks only the top level, so everything below it
  // is read as unknown.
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
      // CAN-7401, before the key check so the person sees the local message:
      // the copy is always a custom Bot, and a grouped Start chat step never
      // runs in one.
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
      // W4: every Bot, task and chat a step names is the copy's own.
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

/** W6 to W10, on a workflow that passed the walk. */
function scheduleProblem(
  pipeline: Pipeline,
  inputNames: readonly string[],
): string | null {
  const event = scheduleRunEvent(getTriggerTypes(pipeline.on));
  if (event === 'unsupported') return SCHEDULE_TRIGGER_REQUIRED_MESSAGE;
  // A Workflow-only definition runs on a timed fire only after a person
  // approves the stored copy, which an installed copy doesn't have.
  if (event !== 'dispatch') return SHARED_BOT_WORKFLOW_MANUAL_MESSAGE;
  // A Bot's routine runs with no project, as the routine form saves it.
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
  // r4 #3: `bot_id` is free text, so a choice listing the sharer's id, or
  // any other type, can't bind to the copy. With no default, a run that
  // isn't given one never falls back to a Bot the text names.
  const botInput = has('bot_id') ? declared.bot_id : undefined;
  if (
    botInput === undefined ||
    (botInput.type !== undefined && botInput.type !== 'string') ||
    botInput.default !== undefined
  )
    return SHARED_BOT_WORKFLOW_BOT_INPUT_MESSAGE;
  if (inputNames.some((name) => name === 'bot_id' || !has(name)))
    return SHARED_BOT_WORKFLOW_INPUT_NAME_MESSAGE;
  // The executor's own rules, with the only value the copy provides.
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
    // The copy's pipeline store keeps no longer text (CAN-9550 slice 3), so
    // the install could never write it.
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

/**
 * Whether one shared workflow routine can be created and run on a fresh
 * copy using only what the share carries. Pure and deterministic; never
 * throws. Takes `unknown`, so a caller may pass an untrusted value; a valid
 * one is a {@link SharedBotWorkflowRoutineCandidate}.
 */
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
