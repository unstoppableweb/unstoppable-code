/**
 * Setup for actions whose inputs are plain values (CAN-7836 phase 05): a
 * spec per action names each input a field edits and how, and this model
 * reads a step's inputs into the fields and writes one field's input at a
 * time. A field never writes a value its action would refuse, and an input
 * it can't show as it is (an expression, a value outside its choices)
 * stays as written, edited in More inputs. Pure: no host, no React.
 */
import {
  readRequestInputRows,
  REQUEST_INPUT_REFUSALS,
} from './request-input-setup';
import {
  readWorkflowInputs,
  RUN_WORKFLOW_REFUSALS,
  type WorkflowInputsState,
} from './run-workflow-setup';
import {
  isWorkflowInputExpression,
  setWorkflowStepInput,
  type AskAnAgentEdit,
  type WorkflowStepInputs,
  type WorkflowStepInputValue,
} from './ask-an-agent-setup';

export type ActionSetupEdit = AskAnAgentEdit;

export interface ActionSetupOption {
  readonly value: string;
  readonly label: string;
}

interface FieldBase {
  /** The `with` input the field edits. */
  readonly key: string;
  readonly label: string;
  readonly description?: string;
  /**
   * A blank value is an override, not the same as none (the action skips
   * the person's setting for it): a stored blank stays as written, in More
   * inputs, so the default label never claims it.
   */
  readonly blankOverrides?: boolean;
}

/**
 * How a field edits its input:
 * - `text` and `textarea`: as typed; `required` refuses a blank value and
 *   `check` any other the action refuses.
 * - `select`: one of `options`, or unset for `defaultLabel`; `normalize`
 *   reads a value as the action does (`post` is `POST`).
 * - `integer`: a whole number in `min`…`max`; blank unsets it.
 * - `slider`: a whole number in `min`…`max`, `defaultValue` when unset.
 * - `record`: a JSON object of strings, edited as rows of names and values.
 * - `model`: the host's model picker.
 * - `thinking`: one of `levels`, or unset for `defaultLabel`.
 * - `input-rows`: Ask for input's JSON array of fields, as rows.
 * - `workflow`: a workflow from the host's list, or one it doesn't list.
 * - `workflow-inputs`: a JSON object of the chosen workflow's inputs, one
 *   typed field per input it declares.
 */
export type ActionSetupField =
  | (FieldBase & {
      readonly kind: 'text' | 'textarea';
      readonly placeholder?: string;
      readonly mono?: boolean;
      readonly required?: boolean;
      readonly check?: (value: string) => string | null;
      /**
       * A blank value is written as it is (the action reads it), and
       * `unsetLabel` removes the input so the default applies.
       */
      readonly unsetLabel?: string;
    })
  | (FieldBase & {
      readonly kind: 'select';
      readonly options: readonly ActionSetupOption[];
      readonly defaultLabel: string;
      readonly normalize?: (value: string) => string;
    })
  | (FieldBase & {
      readonly kind: 'integer';
      readonly min: number;
      /** No maximum when unset. */
      readonly max?: number;
      readonly placeholder?: string;
    })
  | (FieldBase & {
      readonly kind: 'slider';
      readonly min: number;
      readonly max: number;
      readonly defaultValue: number;
      readonly unit?: string;
    })
  | (FieldBase & {
      readonly kind: 'record';
      readonly nameLabel: string;
      readonly valueLabel: string;
      /** Why the action would refuse this row, or null. */
      readonly checkRow?: (name: string, value: string) => string | null;
    })
  | (FieldBase & {
      readonly kind: 'model';
      /** The action runs only Claude models. */
      readonly claudeOnly?: boolean;
      readonly defaultLabel: string;
    })
  | (FieldBase & {
      readonly kind: 'thinking';
      readonly levels: readonly string[];
      readonly defaultLabel: string;
    })
  | (FieldBase & { readonly kind: 'input-rows' })
  | (FieldBase & {
      readonly kind: 'workflow';
      readonly defaultLabel: string;
      /** The host's workflows, or `loading` until it has them. */
      readonly workflows?: readonly ActionSetupOption[] | 'loading';
    })
  | (FieldBase & {
      readonly kind: 'workflow-inputs';
      /** What the host knows of the chosen workflow's inputs. */
      readonly declared?: WorkflowInputsState;
    });

export interface ActionSetupSpec {
  /** The bundled action (`builtinActionId`). */
  readonly action: string;
  readonly fields: readonly ActionSetupField[];
  /** Notes about inputs the fields don't edit (a file that wins). */
  readonly notes?: (inputs: WorkflowStepInputs) => readonly string[];
  /**
   * Why the action can't run these inputs together, or null: an edit that
   * brings such a combination about is refused.
   */
  readonly conflict?: (inputs: WorkflowStepInputs) => string | null;
}

/** What a field shows for its input. */
export type ActionSetupValue =
  | { readonly kind: 'unset' }
  | { readonly kind: 'value'; readonly text: string }
  /** As written, edited in More inputs: an expression, or a value the
   *  field can't show. */
  | { readonly kind: 'held'; readonly text: string };

export const ACTION_SETUP_REFUSALS = {
  required: (label: string): string => `Enter ${label.toLowerCase()}.`,
  integer: (label: string, min: number, max?: number): string =>
    max === undefined
      ? `${label} is a whole number, ${String(min)} or more.`
      : `${label} is a whole number from ${String(min)} to ${String(max)}.`,
  rowName: 'Each row needs a name.',
  rowDuplicate: (name: string): string =>
    `“${name}” is set twice. Each name can be set once.`,
  workflowExpression:
    'To choose the workflow when the step runs, set it from an expression in More inputs.',
  rowExpression:
    'A value filled in when the step runs could break these rows once it is. Set the whole input from an expression in More inputs instead.',
} as const;

function textOf(value: WorkflowStepInputValue | undefined): string | null {
  if (value === undefined) return null;
  const text = String(value);
  return text.trim() === '' ? null : text;
}

/** Whole number text, as `Number.isSafeInteger(Number(text))` reads it. */
function wholeNumber(text: string): number | null {
  if (!/^\s*\d+\s*$/.test(text)) return null;
  const parsed = Number(text);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

/**
 * A JSON object of string values that writes back to exactly this text:
 * only then are rows a faithful view of it.
 */
export function readActionSetupRecord(
  text: string,
): readonly (readonly [string, string])[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
    return null;
  const rows: [string, string][] = [];
  for (const [name, value] of Object.entries(parsed)) {
    if (typeof value !== 'string') return null;
    rows.push([name, value]);
  }
  return writeActionSetupRecord(rows) === text ? rows : null;
}

/** Rows as the record they write: unset when there are none. */
export function writeActionSetupRecord(
  rows: readonly (readonly [string, string])[],
): string | undefined {
  if (rows.length === 0) return undefined;
  return JSON.stringify(Object.fromEntries(rows));
}

/** Why rows can't be written, or null. */
export function actionSetupRecordProblem(
  rows: readonly (readonly [string, string])[],
  checkRow?: (name: string, value: string) => string | null,
): string | null {
  const seen = new Set<string>();
  for (const [name, value] of rows) {
    if (isWorkflowInputExpression(name) || isWorkflowInputExpression(value))
      return ACTION_SETUP_REFUSALS.rowExpression;
    const trimmed = name.trim();
    if (trimmed === '') return ACTION_SETUP_REFUSALS.rowName;
    if (seen.has(trimmed)) return ACTION_SETUP_REFUSALS.rowDuplicate(trimmed);
    seen.add(trimmed);
    const problem = checkRow?.(name, value) ?? null;
    if (problem !== null) return problem;
  }
  return null;
}

/** Whether the field can show this input's text as it is. */
function shows(field: ActionSetupField, text: string): boolean {
  switch (field.kind) {
    // A one-line box would drop a stored line break on the next edit.
    case 'text':
      return !/[\r\n]/.test(text);
    case 'textarea':
    case 'model':
      return true;
    case 'select': {
      const value = field.normalize?.(text) ?? text;
      return field.options.some((option) => option.value === value);
    }
    case 'thinking':
      return field.levels.includes(text.trim());
    case 'integer':
    case 'slider': {
      const value = wholeNumber(text);
      return (
        value !== null &&
        value >= field.min &&
        value <= (field.max ?? Number.MAX_SAFE_INTEGER)
      );
    }
    case 'record':
      return readActionSetupRecord(text) !== null;
    case 'input-rows':
      return readRequestInputRows(text) !== null;
    // Any workflow it names: one the host doesn't list is typed as a
    // reference, on one line.
    case 'workflow':
      return !/[\r\n]/.test(text);
    case 'workflow-inputs':
      return readWorkflowInputs(text) !== null;
  }
}

/** What each field shows for this step's inputs. */
export function readActionSetupValue(
  field: ActionSetupField,
  inputs: WorkflowStepInputs,
  held: ReadonlySet<string> = new Set(),
): ActionSetupValue {
  const raw = inputs[field.key];
  if (
    field.blankOverrides === true &&
    raw !== undefined &&
    String(raw).trim() === ''
  )
    return { kind: 'held', text: String(raw) };
  const text = textOf(raw);
  if (text === null) return { kind: 'unset' };
  // Text fields show an expression as the text it is; any other field
  // can't, so More inputs edits it. Rows can't either: an expression inside
  // their JSON could break it once filled in.
  const asText = field.kind === 'text' || field.kind === 'textarea';
  if (
    held.has(field.key) ||
    (!asText && isWorkflowInputExpression(text)) ||
    !shows(field, text)
  )
    return { kind: 'held', text };
  return { kind: 'value', text };
}

/**
 * The inputs this layout's fields edit for the step: each field's input,
 * unless it's one the field can't show, which More inputs edits instead.
 */
export function actionSetupEditedInputs(
  spec: ActionSetupSpec,
  inputs: WorkflowStepInputs,
): ReadonlySet<string> {
  return new Set(
    spec.fields
      .filter((field) => readActionSetupValue(field, inputs).kind !== 'held')
      .map((field) => field.key),
  );
}

/** Why the field can't take this text, or null. */
export function actionSetupFieldProblem(
  field: ActionSetupField,
  text: string,
): string | null {
  switch (field.kind) {
    case 'text':
    case 'textarea':
      if (text.trim() === '')
        return field.required === true
          ? ACTION_SETUP_REFUSALS.required(field.label)
          : null;
      // An expression is checked by the action once it's filled in.
      if (isWorkflowInputExpression(text)) return null;
      return field.check?.(text) ?? null;
    case 'integer': {
      if (text.trim() === '') return null;
      const value = wholeNumber(text);
      return value === null ||
        value < field.min ||
        value > (field.max ?? Number.MAX_SAFE_INTEGER)
        ? ACTION_SETUP_REFUSALS.integer(field.label, field.min, field.max)
        : null;
    }
    case 'slider': {
      const value = wholeNumber(text);
      return value === null || value < field.min || value > field.max
        ? ACTION_SETUP_REFUSALS.integer(field.label, field.min, field.max)
        : null;
    }
    case 'select':
      return text === '' ||
        field.options.some((option) => option.value === text)
        ? null
        : ACTION_SETUP_REFUSALS.required(field.label);
    case 'thinking':
      return text === '' || field.levels.includes(text)
        ? null
        : ACTION_SETUP_REFUSALS.required(field.label);
    case 'input-rows':
      return text.trim() === '' || readRequestInputRows(text) !== null
        ? null
        : REQUEST_INPUT_REFUSALS.refused;
    case 'workflow-inputs':
      return readWorkflowInputs(text) !== null
        ? null
        : RUN_WORKFLOW_REFUSALS.notObject;
    case 'workflow':
      return isWorkflowInputExpression(text)
        ? ACTION_SETUP_REFUSALS.workflowExpression
        : null;
    case 'record':
    case 'model':
      return null;
  }
}

/**
 * Writes one field's input: `undefined` (or blank, for a field that isn't
 * required) unsets it, so the action's default applies. Refused with the
 * reason when the action would refuse the value.
 */
export function setActionSetupField(
  field: ActionSetupField,
  inputs: WorkflowStepInputs,
  value: string | undefined,
): ActionSetupEdit {
  if (value !== undefined) {
    const problem = actionSetupFieldProblem(field, value);
    if (problem !== null) return { ok: false, reason: problem };
  }
  // Text is written as typed: the actions trim what they read, and trimming
  // here would drop a space while it's typed. Blank unsets the input.
  // A workflow reference too: a path may hold spaces, and the child
  // resolver trims only its ends.
  const typed =
    field.kind === 'text' ||
    field.kind === 'textarea' ||
    field.kind === 'model' ||
    field.kind === 'workflow';
  const keepsBlank =
    (field.kind === 'text' || field.kind === 'textarea') &&
    field.unsetLabel !== undefined;
  const written =
    value === undefined
      ? undefined
      : keepsBlank
        ? value
        : value.trim() === ''
          ? undefined
          : typed
            ? value
            : value.trim();
  // The same value as stored (`85` read as `'85'`) keeps the input as is.
  const current = inputs[field.key];
  if (
    written !== undefined &&
    current !== undefined &&
    String(current) === written
  )
    return { ok: true, inputs: { ...inputs } };
  return {
    ok: true,
    inputs: { ...setWorkflowStepInput(inputs, field.key, written) },
  };
}

/** The inputs a layout leaves to More inputs: every one it doesn't edit. */
export function actionSetupMoreInputs(
  inputs: WorkflowStepInputs,
  edited: ReadonlySet<string>,
): Record<string, WorkflowStepInputValue> {
  return Object.fromEntries(
    Object.entries(inputs).filter(([key]) => !edited.has(key)),
  );
}
