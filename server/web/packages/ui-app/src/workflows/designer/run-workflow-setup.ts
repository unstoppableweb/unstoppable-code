/**
 * Run another workflow's `inputs` (CAN-7836 phase 05b): the JSON object of
 * the child workflow's inputs `builtin/run-pipeline` passes on, edited as one
 * typed field per input the chosen workflow declares. Inputs it doesn't
 * declare stay in the object as they are. Pure: no host, no React.
 */
import { isWorkflowInputExpression } from './ask-an-agent-setup';

export type WorkflowInputType =
  | 'string'
  | 'number'
  | 'boolean'
  | 'choice'
  | 'json';

/** An input the chosen workflow declares, as the host reads it. */
export interface WorkflowInputSpec {
  readonly name: string;
  readonly type: WorkflowInputType;
  readonly description?: string;
  readonly required?: boolean;
  /** The workflow's own default, as text, for a placeholder. */
  readonly defaultText?: string;
  readonly options?: readonly string[];
  readonly min?: number;
  readonly max?: number;
  /**
   * A choice as the executor reads it before matching the options (the
   * `model` input's aliases, such as `$cheap`, name a model the options
   * hold), as the host resolves it.
   */
  readonly resolveChoice?: (text: string) => string;
}

/** What the host knows of the chosen workflow's inputs. */
export type WorkflowInputsState =
  | { readonly kind: 'none' }
  | { readonly kind: 'loading' }
  | { readonly kind: 'error'; readonly message: string }
  | { readonly kind: 'ready'; readonly inputs: readonly WorkflowInputSpec[] };

/** A value the action passes on (it reads each as text). */
export type WorkflowInputValue = string | number | boolean;

export const RUN_WORKFLOW_REFUSALS = {
  number: (name: string): string => `${name} is a number, like 3 or 2.5.`,
  between: (name: string, min?: number, max?: number): string =>
    min !== undefined && max !== undefined
      ? `${name} is a number from ${String(min)} to ${String(max)}.`
      : min !== undefined
        ? `${name} is a number, ${String(min)} or more.`
        : `${name} is a number, ${String(max)} or less.`,
  choice: (name: string): string => `Choose one of ${name}’s choices.`,
  json: (name: string): string => `${name} is JSON, like {"a": 1}.`,
  unsafeNumber: (name: string): string =>
    `${name} is too large to store exactly. Use a whole number up to 9007199254740991.`,
  notObject:
    'The inputs are a JSON object of text, numbers and true or false, like {"branch": "main"}.',
  expression:
    'A value filled in when the step runs could break these inputs once it is. Set the whole input from an expression in More inputs instead.',
} as const;

/**
 * The inputs object a stored value holds, or null when fields can't show
 * it: not a JSON object of strings, numbers and true or false, or an
 * expression inside it. Unset or blank is no inputs.
 */
export function readWorkflowInputs(
  stored: string | undefined,
): Readonly<Record<string, WorkflowInputValue>> | null {
  if (stored === undefined || stored.trim() === '') return {};
  if (isWorkflowInputExpression(stored)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(stored);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
    return null;
  // Kept as entries and built with `Object.fromEntries`, so an input named
  // `__proto__` stays an input rather than reaching the object's prototype.
  const entries: [string, WorkflowInputValue][] = [];
  for (const [name, value] of Object.entries(parsed)) {
    if (
      typeof value !== 'string' &&
      typeof value !== 'number' &&
      typeof value !== 'boolean'
    )
      return null;
    // A number JSON can't write back as it read (`1e400` is Infinity, written
    // as null; a whole number past 2^53 loses digits) stays as written.
    if (
      typeof value === 'number' &&
      (!Number.isFinite(value) ||
        (Number.isInteger(value) && !Number.isSafeInteger(value)))
    )
      return null;
    // An escaped marker (`\u0024{{`) is literal text here, but written back
    // it would be filled in: the whole object stays in More inputs.
    if (
      isWorkflowInputExpression(name) ||
      (typeof value === 'string' && isWorkflowInputExpression(value))
    )
      return null;
    entries.push([name, value]);
  }
  return Object.fromEntries(entries);
}

/**
 * Whether stored inputs hold text whose field can't keep it (a carriage
 * return, which a text box writes as \n): the inputs are then edited as
 * JSON, which keeps it as `\r`.
 */
export function workflowInputsNeedJson(stored: string | undefined): boolean {
  const values = readWorkflowInputs(stored);
  return (
    values !== null &&
    Object.values(values).some(
      (value) => typeof value === 'string' && value.includes('\r'),
    )
  );
}

/** The inputs object as the step stores it: unset when it's empty. */
export function writeWorkflowInputs(
  values: Readonly<Record<string, WorkflowInputValue>>,
): string | undefined {
  return Object.keys(values).length === 0 ? undefined : JSON.stringify(values);
}

// The limits `isPipelineJsonValue` (@canopy/pipeline-interop/json-values)
// applies, which this package can't import.
const MAX_JSON_DEPTH = 256;
const MAX_JSON_CONTAINERS = 10_000;
const MAX_JSON_ENTRIES = 100_000;

/**
 * Whether a parsed JSON value is one the executor takes for a JSON input:
 * finite numbers, nesting and size within its limits. Walked without
 * recursion, so no depth can overflow the stack.
 */
export function isJsonInputValue(value: unknown): boolean {
  const stack: { readonly value: unknown; readonly depth: number }[] = [
    { value, depth: 0 },
  ];
  let containers = 0;
  let entries = 0;
  for (let frame = stack.pop(); frame !== undefined; frame = stack.pop()) {
    const current = frame.value;
    if (
      current === null ||
      typeof current === 'string' ||
      typeof current === 'boolean'
    )
      continue;
    if (typeof current === 'number') {
      if (!Number.isFinite(current)) return false;
      continue;
    }
    if (typeof current !== 'object') return false;
    containers += 1;
    if (frame.depth + 1 > MAX_JSON_DEPTH || containers > MAX_JSON_CONTAINERS)
      return false;
    const children: readonly unknown[] = Array.isArray(current)
      ? current
      : Object.values(current);
    entries += children.length;
    if (entries > MAX_JSON_ENTRIES) return false;
    for (const child of children)
      stack.push({ value: child, depth: frame.depth + 1 });
  }
  return true;
}

/**
 * Whether a stored value is one the input's field shows: one the executor
 * takes for that input. The child gets each value as its text and parses it
 * by the input's type (`parsePipelineInputValue`), so a stored `"true"` or
 * `"3"` is as good as `true` or `3`. It stays as stored until the field is
 * edited.
 */
export function workflowInputValueFits(
  input: WorkflowInputSpec,
  value: WorkflowInputValue,
): boolean {
  const text = String(value);
  switch (input.type) {
    // A carriage return can't be edited without losing it (a text box
    // writes line breaks as \n).
    case 'string':
      return !text.includes('\r');
    // One of the options, as resolved: a stored empty choice is no option
    // (the child refuses it rather than applying the default).
    case 'choice':
      return (input.options ?? []).includes(
        input.resolveChoice?.(text) ?? text,
      );
    // Blank JSON doesn't parse: the executor refuses it, not the default.
    case 'json':
    case 'number':
      return text.trim() !== '' && workflowInputProblem(input, text) === null;
    case 'boolean': {
      const normalized = text.trim().toLowerCase();
      return normalized === 'true' || normalized === 'false';
    }
  }
}

/** The text a field shows for a stored value. */
export function workflowInputText(
  value: WorkflowInputValue | undefined,
): string {
  return value === undefined ? '' : String(value);
}

/**
 * The text an input's field shows for a stored value: true or false as the
 * executor reads it (`"TRUE"` is true), anything else as its text.
 */
export function workflowInputShown(
  input: WorkflowInputSpec,
  value: WorkflowInputValue | undefined,
): string {
  const text = workflowInputText(value);
  if (input.type === 'boolean') return text.trim().toLowerCase();
  // An alias shows as the choice it names; it's kept as written.
  if (input.type === 'choice') return input.resolveChoice?.(text) ?? text;
  return text;
}

/**
 * Whether a stored value is empty text the child gets instead of its
 * default: `resolvePipelineInputs` uses any value given, an empty one
 * included, before a default, and a text input takes it as it is.
 */
export function workflowInputEmptyOverride(
  input: WorkflowInputSpec,
  value: WorkflowInputValue | undefined,
): boolean {
  return input.type === 'string' && value === '';
}

/** The value an object holds under its own `name`, never an inherited one. */
export function ownInput<T>(
  record: Readonly<Record<string, T>>,
  name: string,
): T | undefined {
  return Object.prototype.hasOwnProperty.call(record, name)
    ? record[name]
    : undefined;
}

/** Why the input can't take this text, or null. */
export function workflowInputProblem(
  input: WorkflowInputSpec,
  text: string,
): string | null {
  if (isWorkflowInputExpression(text)) return RUN_WORKFLOW_REFUSALS.expression;
  if (workflowInputBlank(input, text)) return null;
  switch (input.type) {
    case 'string':
    case 'boolean':
      return null;
    case 'number': {
      // As the executor reads a number (`parsePipelineInputValue`): any
      // finite `Number(text)`, so `2.50`, `1e3` and `+3` all count; `1e`
      // isn't one yet. The child reads the stored number's text, which
      // `Number` parses back to the same value.
      const value = Number(text.trim());
      if (!Number.isFinite(value))
        return RUN_WORKFLOW_REFUSALS.number(input.name);
      // Past 2^53 a whole number isn't stored exactly, and the inputs
      // couldn't be read back.
      if (Number.isInteger(value) && !Number.isSafeInteger(value))
        return RUN_WORKFLOW_REFUSALS.unsafeNumber(input.name);
      if (
        (input.min !== undefined && value < input.min) ||
        (input.max !== undefined && value > input.max)
      )
        return RUN_WORKFLOW_REFUSALS.between(input.name, input.min, input.max);
      return null;
    }
    case 'choice':
      return (input.options ?? []).includes(input.resolveChoice?.(text) ?? text)
        ? null
        : RUN_WORKFLOW_REFUSALS.choice(input.name);
    // As the executor reads a JSON input (`parsePipelineInputValue`):
    // valid JSON that `isPipelineInputValue` takes.
    case 'json': {
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        return RUN_WORKFLOW_REFUSALS.json(input.name);
      }
      return isJsonInputValue(parsed)
        ? null
        : RUN_WORKFLOW_REFUSALS.json(input.name);
    }
  }
}

/**
 * The inputs object with one declared input set from its field's text, in
 * its place: blank removes it, so the child's default applies. Null when
 * the text is refused (see `workflowInputProblem`).
 */
export function setWorkflowInputValue(
  values: Readonly<Record<string, WorkflowInputValue>>,
  input: WorkflowInputSpec,
  text: string,
): Readonly<Record<string, WorkflowInputValue>> | null {
  if (workflowInputProblem(input, text) !== null) return null;
  // Edited as entries, in place, so no name (`__proto__` included) is lost.
  const entries = Object.entries(values);
  if (workflowInputBlank(input, text))
    return Object.fromEntries(entries.filter(([name]) => name !== input.name));
  const value: WorkflowInputValue =
    input.type === 'number'
      ? Number(text.trim())
      : input.type === 'boolean'
        ? text === 'true'
        : text;
  const at = entries.findIndex(([name]) => name === input.name);
  if (at < 0) entries.push([input.name, value]);
  else entries[at] = [input.name, value];
  return Object.fromEntries(entries);
}

/** The inputs object without one input. */
export function removeWorkflowInput(
  values: Readonly<Record<string, WorkflowInputValue>>,
  name: string,
): Readonly<Record<string, WorkflowInputValue>> {
  return Object.fromEntries(
    Object.entries(values).filter(([other]) => other !== name),
  );
}

/**
 * Whether a field's text leaves the input out. Text, a choice and true or
 * false are blank only when empty: a choice may itself be spaces. A number
 * or JSON is blank once trimmed.
 */
function workflowInputBlank(input: WorkflowInputSpec, text: string): boolean {
  return input.type === 'number' || input.type === 'json'
    ? text.trim() === ''
    : text === '';
}

/** The names in the inputs object the chosen workflow doesn't declare. */
export function undeclaredWorkflowInputs(
  values: Readonly<Record<string, WorkflowInputValue>>,
  declared: readonly WorkflowInputSpec[],
): readonly string[] {
  return Object.keys(values).filter(
    (name) => !declared.some((input) => input.name === name),
  );
}
