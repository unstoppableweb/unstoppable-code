/**
 * A step card's detail and warning lines (CAN-7836 phase 08). The detail
 * names the fields that matter, read by the same readers the Setup panels
 * use, so a card says what its panel shows. A warning words a draft
 * validation issue for the card; it adds no rule. Pure: no host, no React.
 */

import { isThinkingLevel } from '@canopy/protocol/thinking';
import { thinkingLevelLabel } from '@canopy/ui-shared/lib/chat-thinking';
import {
  ASK_AN_AGENT_TOOLS_LABELS,
  readAskAnAgentSetup,
  type WorkflowStepInputs,
} from './ask-an-agent-setup';
import {
  readActionSetupValue,
  type ActionSetupField,
  type ActionSetupSpec,
} from './action-setup';
import { actionSetupSpec } from './action-setup-specs';
import { readRequestInputRows } from './request-input-setup';
import { workflowSetupLayout } from './setup-layouts';
import { builtinActionId } from './step-catalog';
import { readStartChatSetup } from './start-chat-setup';

/** A card's detail line, and whether it holds authored text. */
export interface WorkflowCardDetail {
  readonly text: string;
  /** Shown in mono, as a script's line or an action ref is. */
  readonly mono: boolean;
}

/** The lines a step card shows beside its task and title. */
export interface WorkflowDesignerCardLines {
  readonly detail?: WorkflowCardDetail;
  readonly warning?: string;
}

/** What the host knows that the lines name: a model as the picker shows it. */
export interface WorkflowCardLineContext {
  /** A model's name as the host's picker shows it; the ID as written otherwise. */
  readonly modelLabel: (model: string) => string;
  /**
   * A workflow's name as Run another workflow's picker shows it, or null
   * for a reference it doesn't list (the reference is shown as written).
   */
  readonly workflowLabel?: (reference: string) => string | null;
}

/** A step, as the card's lines read it. */
/**
 * A step, as the card's lines read it: each field as the YAML holds it,
 * whatever its type, since draft validation lets a malformed one through
 * (`uses: 42`). A field of the wrong type is read as unknown, never trusted.
 */
export interface WorkflowCardStep {
  readonly uses?: unknown;
  readonly run?: unknown;
  readonly shell?: unknown;
  readonly working_directory?: unknown;
  readonly with?: unknown;
}

/**
 * A step's `with` as the readers take it: only the scalar values, which the
 * executor passes as their text. A value of another kind (a map, a list,
 * null) isn't one any field shows, so it's left out, as if unset.
 */
function scalarInputs(value: unknown): WorkflowStepInputs {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return {};
  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, string | number | boolean] =>
        typeof entry[1] === 'string' ||
        typeof entry[1] === 'number' ||
        typeof entry[1] === 'boolean',
    ),
  );
}

const SEPARATOR = ' · ';

/** The fields that matter on an action form's card, by its action. */
const CARD_FIELDS: Readonly<Record<string, readonly string[]>> = {
  'quality-gate': ['threshold', 'model'],
  'github-create-pr': ['pr_model', 'pr_thinking_level'],
  'http-request': ['method', 'url'],
  'request-input': ['title', 'fields'],
  'run-pipeline': ['pipeline'],
};

function thinkingPart(level: string): string | null {
  return isThinkingLevel(level) ? thinkingLevelLabel(level, true) : null;
}

function joined(parts: readonly (string | null)[]): string | null {
  const shown = parts.filter(
    (part): part is string => part !== null && part !== '',
  );
  return shown.length > 0 ? shown.join(SEPARATOR) : null;
}

function askAnAgentLine(
  inputs: WorkflowStepInputs,
  context: WorkflowCardLineContext,
): string | null {
  const setup = readAskAnAgentSetup(inputs);
  // A model set by an expression (`other`) is decided when the step runs:
  // left out, as is anything the step leaves to its default.
  return joined([
    setup.model.kind === 'value' ? context.modelLabel(setup.model.value) : null,
    setup.thinking.kind === 'value' ? thinkingPart(setup.thinking.value) : null,
    setup.tools.kind === 'value'
      ? ASK_AN_AGENT_TOOLS_LABELS[setup.tools.value]
      : null,
  ]);
}

function startChatLine(
  inputs: WorkflowStepInputs,
  context: WorkflowCardLineContext,
): string | null {
  const setup = readStartChatSetup(inputs);
  return joined([
    setup.runIn.kind === 'new'
      ? 'New chat each run'
      : setup.runIn.kind === 'existing'
        ? 'Existing chat'
        : null,
    setup.model.kind === 'value' ? context.modelLabel(setup.model.value) : null,
    setup.thinking.kind === 'value' ? thinkingPart(setup.thinking.value) : null,
    // As the action parses it: trimmed, any case.
    setup.planMode.kind === 'value' &&
    setup.planMode.value.toLowerCase() === 'true'
      ? 'Plan mode'
      : null,
  ]);
}

function fieldPart(
  field: ActionSetupField,
  inputs: WorkflowStepInputs,
  context: WorkflowCardLineContext,
): string | null {
  const value = readActionSetupValue(field, inputs);
  switch (field.kind) {
    case 'select':
      // The default the action takes is named, as the field names it.
      if (value.kind === 'unset') return field.defaultLabel;
      if (value.kind !== 'value') return null;
      return (
        field.options.find(
          (option) =>
            option.value ===
            (field.normalize ? field.normalize(value.text) : value.text),
        )?.label ?? null
      );
    case 'slider':
      return value.kind === 'held'
        ? null
        : `${field.label} ${value.kind === 'value' ? value.text.trim() : String(field.defaultValue)}${field.unit ?? ''}`;
    case 'model':
      return value.kind === 'value' ? context.modelLabel(value.text) : null;
    case 'thinking':
      return value.kind === 'value' ? thinkingPart(value.text.trim()) : null;
    case 'input-rows': {
      if (value.kind !== 'value') return null;
      const rows = readRequestInputRows(value.text);
      if (rows === null) return null;
      return rows.length === 1 ? '1 input' : `${String(rows.length)} inputs`;
    }
    case 'text':
    case 'textarea':
      return value.kind === 'value' ? value.text.trim() : null;
    case 'workflow': {
      if (value.kind !== 'value') return null;
      const reference = value.text.trim();
      return context.workflowLabel?.(reference) ?? reference;
    }
    default:
      return null;
  }
}

function actionFormLine(
  spec: ActionSetupSpec,
  inputs: WorkflowStepInputs,
  context: WorkflowCardLineContext,
): string | null {
  const keys = CARD_FIELDS[spec.action] ?? [];
  return joined(
    keys.map((key) => {
      const field = spec.fields.find((candidate) => candidate.key === key);
      return field === undefined ? null : fieldPart(field, inputs, context);
    }),
  );
}

/**
 * A script's shell and working directory, as its Setup shows them: the
 * script itself is the card's title's to name, and its first line (often an
 * import) says little.
 */
function scriptLine(step: WorkflowCardStep): string | null {
  const shell = typeof step.shell === 'string' ? step.shell.trim() : '';
  const directory =
    typeof step.working_directory === 'string'
      ? step.working_directory.trim()
      : '';
  return joined([shell, directory === '' ? null : `in ${directory}`]);
}

/**
 * A step card's detail line: the fields that matter, for a step with a
 * Setup layout, or null for one without (its card keeps its action ref).
 */
export function workflowStepCardDetail(
  step: WorkflowCardStep,
  context: WorkflowCardLineContext,
): WorkflowCardDetail | null {
  if (step.run !== undefined && step.uses === undefined) {
    const line = scriptLine(step);
    return line === null ? null : { text: line, mono: true };
  }
  // A `uses` that isn't text names no action: the card has no detail, and
  // draft validation's warning, if any, shows.
  if (typeof step.uses !== 'string') return null;
  const inputs = scalarInputs(step.with);
  const layout = workflowSetupLayout(step.uses);
  if (layout === null) return null;
  const action = builtinActionId(step.uses);
  const line =
    layout === 'ask-an-agent'
      ? askAnAgentLine(inputs, context)
      : layout === 'start-chat'
        ? startChatLine(inputs, context)
        : ((): string | null => {
            const spec = action === null ? null : actionSetupSpec(action);
            return spec === null ? null : actionFormLine(spec, inputs, context);
          })();
  return line === null ? null : { text: line, mono: false };
}

/**
 * A draft validation issue on a step, worded for its card. The rule behind
 * it is unchanged: an issue the wording doesn't know shows as it reads.
 */
export function workflowStepCardWarning(message: string): string {
  const quoted = (pattern: RegExp): string | null =>
    pattern.exec(message)?.[1] ?? null;
  if (message === 'Step has neither "run" nor "uses"')
    return 'Choose what this step does.';
  if (message === 'Step cannot have both "run" and "uses"')
    return 'It runs a script and an action. Keep one.';
  if (message === 'Step cannot define "log_format_hint" when using "run"')
    return 'A script step can’t set a log format.';
  if (message === 'Absolute working_directory paths are not recommended')
    return 'Its working directory is an absolute path.';
  const invalidId = quoted(/^Invalid step ID "(.*)" — /);
  if (invalidId !== null)
    return `Its ID “${invalidId}” can’t be used. Use letters, digits and _, starting with a letter or _.`;
  const duplicateId = quoted(/^Duplicate step ID "(.*)" within job /);
  if (duplicateId !== null)
    return `Its ID “${duplicateId}” is used twice in this job.`;
  const unknownModel = quoted(/^Step model "(.*)" matches no defined model/);
  if (unknownModel !== null)
    return `“${unknownModel}” isn’t a model or model alias this workflow knows.`;
  return message;
}

/** The path draft validation reports a step's issues under. */
export function workflowStepIssuePath(
  jobId: string,
  stepIndex: number,
): string {
  return `jobs.${jobId}.steps[${String(stepIndex)}]`;
}

/** The card a step's lines belong to (its stack key). */
export function workflowStepCardKey(jobId: string, stepIndex: number): string {
  return `step:${jobId}:${String(stepIndex)}`;
}
