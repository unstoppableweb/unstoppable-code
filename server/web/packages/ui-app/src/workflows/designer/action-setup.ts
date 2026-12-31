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
  readonly key: string;
  readonly label: string;
  readonly description?: string;
  readonly blankOverrides?: boolean;
}

export type ActionSetupField =
  | (FieldBase & {
      readonly kind: 'text' | 'textarea';
      readonly placeholder?: string;
      readonly mono?: boolean;
      readonly required?: boolean;
      readonly check?: (value: string) => string | null;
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
      readonly checkRow?: (name: string, value: string) => string | null;
    })
  | (FieldBase & {
      readonly kind: 'model';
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
      readonly workflows?: readonly ActionSetupOption[] | 'loading';
    })
  | (FieldBase & {
      readonly kind: 'workflow-inputs';
      readonly declared?: WorkflowInputsState;
    });

export interface ActionSetupSpec {
  readonly action: string;
  readonly fields: readonly ActionSetupField[];
  readonly notes?: (inputs: WorkflowStepInputs) => readonly string[];
  readonly conflict?: (inputs: WorkflowStepInputs) => string | null;
}

export type ActionSetupValue =
  | { readonly kind: 'unset' }
  | { readonly kind: 'value'; readonly text: string }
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
    'An expression in a row could break these rows when the step runs. Set the whole input from an expression in More inputs instead.',
} as const;

function textOf(value: WorkflowStepInputValue | undefined): string | null {
  if (value === undefined) return null;
  const text = String(value);
  return text.trim() === '' ? null : text;
}

function wholeNumber(text: string): number | null {
  if (!/^\s*\d+\s*$/.test(text)) return null;
  const parsed = Number(text);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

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

export function writeActionSetupRecord(
  rows: readonly (readonly [string, string])[],
): string | undefined {
  if (rows.length === 0) return undefined;
  return JSON.stringify(Object.fromEntries(rows));
}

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

function shows(field: ActionSetupField, text: string): boolean {
  switch (field.kind) {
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
    case 'workflow':
      return !/[\r\n]/.test(text);
    case 'workflow-inputs':
      return readWorkflowInputs(text) !== null;
  }
}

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
  const asText = field.kind === 'text' || field.kind === 'textarea';
  if (
    held.has(field.key) ||
    (!asText && isWorkflowInputExpression(text)) ||
    !shows(field, text)
  )
    return { kind: 'held', text };
  return { kind: 'value', text };
}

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

export function setActionSetupField(
  field: ActionSetupField,
  inputs: WorkflowStepInputs,
  value: string | undefined,
): ActionSetupEdit {
  if (value !== undefined) {
    const problem = actionSetupFieldProblem(field, value);
    if (problem !== null) return { ok: false, reason: problem };
  }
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

export function actionSetupMoreInputs(
  inputs: WorkflowStepInputs,
  edited: ReadonlySet<string>,
): Record<string, WorkflowStepInputValue> {
  return Object.fromEntries(
    Object.entries(inputs).filter(([key]) => !edited.has(key)),
  );
}
